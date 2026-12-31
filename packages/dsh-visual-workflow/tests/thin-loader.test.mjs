// T4：联合哈希校验薄加载器的行为与负向闸门。
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sha256Hex } from '../scripts/sha256-pure.mjs'
import { DIST_KERNEL_SEED } from './helpers/load-host.mjs'
import { makeFs, makeSubprocess, sandboxPolicy } from './helpers/fake-services.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const dist = join(here, '..', 'dist')
const hostLoaderCode = readFileSync(join(dist, 'dynamic', 'host.js'), 'utf8')
const clientLoaderCode = readFileSync(join(dist, 'dynamic', 'client.js'), 'utf8')
const hostRuntimeCode = readFileSync(join(dist, 'host-runtime.js'), 'utf8')
const clientRuntimeCode = readFileSync(join(dist, 'client-runtime.js'), 'utf8')
const stamp = JSON.parse(readFileSync(join(dist, '.src-stamp.json'), 'utf8'))

function loaderConstant(code, name) {
  const match = code.match(new RegExp('const ' + name + ' = ("(?:\\\\.|[^"])*");'))
  assert.ok(match, '薄加载器缺少常量：' + name)
  return JSON.parse(match[1])
}

const HOST_RUNTIME_PATH = loaderConstant(hostLoaderCode, 'HOST_RUNTIME_PATH')
const CLIENT_RUNTIME_PATH = loaderConstant(hostLoaderCode, 'CLIENT_RUNTIME_PATH')

function quietConsole() {
  return { error() {}, warn() {}, log() {} }
}

async function loadThinPlugin(code, globals = {}) {
  const sandbox = {
    console: quietConsole(),
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    ...globals,
  }
  vm.createContext(sandbox)
  return await vm.runInContext('(async () => {\n' + code + '\n})()', sandbox, { filename: 'thin-loader.js' })
}

function makeSlots() {
  const registerCalls = []
  return {
    registerCalls,
    inject(name, fn) {
      assert.ok(['settings.section', 'conversation.session.panel.section'].includes(name))
      fn()
    },
    register(meta, component) {
      registerCalls.push({ meta, component })
      return () => {}
    },
  }
}

function makeHostEnvironment({ hostCode = hostRuntimeCode, clientCode = clientRuntimeCode } = {}) {
  const seed = { ...DIST_KERNEL_SEED }
  seed[HOST_RUNTIME_PATH] = hostCode
  seed[CLIENT_RUNTIME_PATH] = clientCode
  const fs = makeFs(seed)
  const handlers = new Map()
  const events = new Map()
  const providers = new Map()
  const services = {
    fs,
    subprocess: makeSubprocess({ fs }),
    sandboxPolicy,
    subagents: {
      providers,
      registerProvider(provider) {
        providers.set(provider.name, provider)
        return () => providers.delete(provider.name)
      },
    },
    agents: { currentInitiator: () => null, requireInitiator: () => ({}) },
    credentials: { resolve() { return undefined } },
  }
  const ctx = {
    get(name) { return services[name] },
    on(name, fn) { events.set(name, fn); return () => events.delete(name) },
  }
  const harness = {
    handle(method, fn) { handlers.set(method, fn); return () => handlers.delete(method) },
    defineTool(tool) { return tool },
    registerTool() {},
  }
  return { fs, handlers, events, ctx, harness, services }
}

test('纯 JS SHA-256 与 node:crypto 对空串 / ASCII / 中文 / 长输入一致', () => {
  for (const input of ['', 'abc', '中文编码测试', 'x'.repeat(1000), 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64)]) {
    const expected = createHash('sha256').update(input, 'utf8').digest('hex')
    assert.equal(sha256Hex(input), expected, 'SHA-256 向量不一致：len=' + input.length)
  }
})

test('host 薄加载器：校验通过后注册业务 RPC，clientBundle 返回钉死代码并拒绝错哈希入参', async () => {
  const env = makeHostEnvironment()
  const plugin = await loadThinPlugin(hostLoaderCode, { harness: env.harness })
  await plugin.apply(env.ctx)
  assert.equal(env.handlers.has('vwf.workflows.list'), true, 'host runtime 业务 RPC 应已注册')
  assert.equal(env.handlers.has('vwf.dev.clientBundle'), true, 'clientBundle 拉取端点应已注册')
  const bundle = env.handlers.get('vwf.dev.clientBundle')({
    jointHash: stamp.jointHash,
    expectedHash: stamp.clientRuntimeSha256,
  })
  assert.equal(bundle.jointHash, stamp.jointHash)
  assert.equal(bundle.sha256, stamp.clientRuntimeSha256)
  assert.equal(bundle.code, clientRuntimeCode)
  assert.throws(
    () => env.handlers.get('vwf.dev.clientBundle')({ jointHash: 'wrong', expectedHash: stamp.clientRuntimeSha256 }),
    /jointHash\/expectedHash/,
  )
  // 宿主激活后改盘 client-runtime：内存钉死的旧校验版本仍被返回，不被磁盘新内容替换。
  const tampered = 'x' + clientRuntimeCode.slice(1)
  env.fs._files.set(CLIENT_RUNTIME_PATH, tampered)
  const pinned = env.handlers.get('vwf.dev.clientBundle')({
    jointHash: stamp.jointHash,
    expectedHash: stamp.clientRuntimeSha256,
  })
  assert.equal(pinned.code, clientRuntimeCode, 'clientBundle 必须返回激活时钉死内存的代码')
  assert.equal(sha256Hex(pinned.code), stamp.clientRuntimeSha256)
})

test('host 薄加载器：host-runtime 或 client-runtime 篡改 1 字节即 fail-closed，不注册任何业务 RPC', async () => {
  for (const [label, options] of [
    ['host-runtime', { hostCode: ' ' + hostRuntimeCode.slice(1) }],
    ['client-runtime', { clientCode: ' ' + clientRuntimeCode.slice(1) }],
  ]) {
    const env = makeHostEnvironment(options)
    const plugin = await loadThinPlugin(hostLoaderCode, { harness: env.harness })
    await assert.rejects(() => plugin.apply(env.ctx), new RegExp(label + ' SHA-256 不匹配'))
    assert.equal(env.handlers.size, 0, label + ' 篡改后不得注册任何 RPC/工具端点')
  }
})

test('host 薄加载器：fs 缺失或运行时文件缺失时明确拒绝加载', async () => {
  const env = makeHostEnvironment()
  const plugin = await loadThinPlugin(hostLoaderCode, { harness: env.harness })
  await assert.rejects(
    () => plugin.apply({ get() { return undefined }, on() {} }),
    /fs 服务不可用/,
  )
  env.fs._files.delete(CLIENT_RUNTIME_PATH)
  await assert.rejects(() => plugin.apply(env.ctx), /读取运行时文件失败/)
  assert.equal(env.handlers.size, 0)
})

test('host 薄加载器：读盘挂起期间 dispose，释放后不得注册 RPC 或挂载插件', async () => {
  const env = makeHostEnvironment()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const originalReadText = env.fs.readText.bind(env.fs)
  let reads = 0
  env.fs.readText = async (target) => {
    if (reads === 0) {
      reads += 1
      await gate
    }
    return originalReadText(target)
  }
  const plugin = await loadThinPlugin(hostLoaderCode, { harness: env.harness })
  const pending = plugin.apply(env.ctx)
  assert.equal(env.events.has('dispose'), true, 'host 薄加载器必须在首次异步读盘前登记 dispose')
  env.events.get('dispose')()
  release()
  await pending
  assert.equal(reads, 1)
  assert.equal(env.handlers.size, 0, 'dispose 后到达的读盘结果不得注册任何 RPC')
})

test('host 薄加载器：dispose 监听注册失败时记录错误并 fail-closed', async () => {
  const errors = []
  const env = makeHostEnvironment()
  const brokenCtx = {
    ...env.ctx,
    on() { throw new Error('listener rejected') },
  }
  const plugin = await loadThinPlugin(hostLoaderCode, {
    harness: env.harness,
    console: { error(...args) { errors.push(args.join(' ')) }, warn() {}, log() {} },
  })
  await assert.rejects(() => plugin.apply(brokenCtx), /注册 dispose 监听失败/)
  assert.equal(env.handlers.size, 0)
  assert.ok(errors.some((line) => line.includes('注册 dispose 监听失败')), '异常必须写入 console.error')
})

function makeClientHost({ mode = 'ok', pending = false } = {}) {
  const calls = []
  let resolveCall
  let rejectCall
  const host = {
    calls,
    call(method, args) {
      calls.push({ method, args })
      if (pending) {
        return new Promise((resolve, reject) => { resolveCall = resolve; rejectCall = reject })
      }
      if (mode === 'reject') return Promise.reject(new Error('host down'))
      if (mode === 'tampered') {
        return Promise.resolve({
          jointHash: stamp.jointHash,
          sha256: stamp.clientRuntimeSha256,
          code: ' ' + clientRuntimeCode.slice(1),
        })
      }
      return Promise.resolve({
        jointHash: stamp.jointHash,
        sha256: stamp.clientRuntimeSha256,
        code: clientRuntimeCode,
      })
    },
  }
  return {
    host,
    resolveWith(res) { resolveCall(res) },
    rejectWith(err) { rejectCall(err) },
  }
}

function makeClientContext() {
  const slots = makeSlots()
  const events = new Map()
  const insertedStyles = []
  const ctx = {
    get(name) { return name === 'slots' ? slots : undefined },
    on(name, fn) { events.set(name, fn); return () => events.delete(name) },
  }
  const styles = { insert(css) { insertedStyles.push(css) } }
  const React = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
  }
  return { ctx, slots, events, insertedStyles, styles, React }
}

test('client 薄加载器：拉取并二次校验 client-runtime 后挂载真实客户端插件', async () => {
  const fake = makeClientHost()
  const ui = makeClientContext()
  const plugin = await loadThinPlugin(clientLoaderCode, {
    host: fake.host,
    styles: ui.styles,
    React: ui.React,
  })
  await plugin.apply(ui.ctx)
  assert.equal(fake.host.calls.length, 1)
  assert.equal(fake.host.calls[0].method, 'vwf.dev.clientBundle')
  assert.equal(fake.host.calls[0].args.jointHash, stamp.jointHash)
  assert.equal(fake.host.calls[0].args.expectedHash, stamp.clientRuntimeSha256)
  assert.deepEqual(Object.keys(fake.host.calls[0].args).sort(), ['expectedHash', 'jointHash'])
  assert.deepEqual(Object.fromEntries(ui.slots.registerCalls.map(({ meta }) => [meta.name, meta.id])), {
    'settings.section': 'workflow-visual', 'conversation.session.panel.section': 'vwf-conversation-progress',
  }, '校验通过后挂载设置页和会话侧栏扩展')
  assert.equal(ui.insertedStyles.length, 1)
  assert.ok(ui.insertedStyles[0].includes('--vwf-'))
})

test('client 薄加载器：RPC 返回体篡改 1 字节时拒绝求值并渲染红框错误卡片（含期望/实际短哈希）', async () => {
  const fake = makeClientHost({ mode: 'tampered' })
  const ui = makeClientContext()
  const plugin = await loadThinPlugin(clientLoaderCode, {
    host: fake.host,
    styles: ui.styles,
    React: ui.React,
  })
  await plugin.apply(ui.ctx)
  const actualShort = sha256Hex(' ' + clientRuntimeCode.slice(1)).slice(0, 12)
  assert.equal(ui.insertedStyles.length, 0, '未通过校验时不得执行 client-runtime 或插入样式')
  assert.equal(ui.slots.registerCalls.length, 1, '必须注册错误卡片而不是业务界面')
  const registration = ui.slots.registerCalls[0]
  assert.equal(registration.meta.id, 'workflow-visual-loader-error')
  const rendered = registration.component()
  const json = JSON.stringify(rendered)
  assert.ok(json.includes('data-vwf-loader-error'), '错误卡片须带明确标识')
  assert.ok(rendered.props.style.border.includes('#c62828'), '错误卡片须为红框')
  assert.ok(json.includes(stamp.clientRuntimeSha256.slice(0, 12)), '错误卡片须展示期望短哈希')
  assert.ok(json.includes(actualShort), '错误卡片须展示实际短哈希')
})

test('client 薄加载器：host.call 失败 / 缺 code / 过期 jointHash 均拒绝求值并显示错误卡片', async () => {
  {
    const fake = makeClientHost({ mode: 'reject' })
    const ui = makeClientContext()
    const plugin = await loadThinPlugin(clientLoaderCode, { host: fake.host, styles: ui.styles, React: ui.React })
    await plugin.apply(ui.ctx)
    assert.equal(ui.insertedStyles.length, 0)
    assert.equal(ui.slots.registerCalls.length, 1)
    assert.equal(ui.slots.registerCalls[0].meta.id, 'workflow-visual-loader-error')
  }
  for (const [name, response] of [
    ['missing-code', { jointHash: stamp.jointHash, sha256: stamp.clientRuntimeSha256 }],
    ['wrong-jointHash', { jointHash: '000000000000', sha256: stamp.clientRuntimeSha256, code: clientRuntimeCode }],
  ]) {
    const ui = makeClientContext()
    const host = {
      calls: [],
      call() { return Promise.resolve(response) },
    }
    const plugin = await loadThinPlugin(clientLoaderCode, { host, styles: ui.styles, React: ui.React })
    await plugin.apply(ui.ctx)
    assert.equal(ui.insertedStyles.length, 0, name + ' 不得执行 client-runtime')
    assert.equal(ui.slots.registerCalls.length, 1, name + ' 必须渲染错误卡片')
    assert.equal(ui.slots.registerCalls[0].meta.id, 'workflow-visual-loader-error')
  }
})

test('client 薄加载器：clientBundle 挂起期间 dispose，promise 返回后不得调用 apply 或注册界面', async () => {
  const fake = makeClientHost({ pending: true })
  const ui = makeClientContext()
  const plugin = await loadThinPlugin(clientLoaderCode, {
    host: fake.host,
    styles: ui.styles,
    React: ui.React,
  })
  const pending = plugin.apply(ui.ctx)
  assert.equal(ui.events.has('dispose'), true, 'client 薄加载器必须监听 dispose')
  ui.events.get('dispose')()
  fake.resolveWith({
    jointHash: stamp.jointHash,
    sha256: stamp.clientRuntimeSha256,
    code: clientRuntimeCode,
  })
  await pending
  assert.equal(ui.slots.registerCalls.length, 0, 'dispose 后不得注册任何界面（包括错误卡片）')
  assert.equal(ui.insertedStyles.length, 0, 'dispose 后不得求值或插入样式')
})

test('client 薄加载器：dispose 监听注册失败时记录错误、不拉取也不求值；错误卡片注册异常同样留痕', async () => {
  const errors = []
  const fake = makeClientHost()
  const ui = makeClientContext()
  ui.ctx.on = () => { throw new Error('listener rejected') }
  const plugin = await loadThinPlugin(clientLoaderCode, {
    host: fake.host,
    styles: ui.styles,
    React: ui.React,
    console: { error(...args) { errors.push(args.map(String).join(' ')) }, warn() {}, log() {} },
  })
  await plugin.apply(ui.ctx)
  assert.equal(fake.host.calls.length, 0, 'dispose 监听失败不得继续拉取或求值运行时')
  assert.equal(ui.insertedStyles.length, 0)
  assert.equal(ui.slots.registerCalls[0]?.meta.id, 'workflow-visual-loader-error')
  assert.ok(errors.some((line) => line.includes('注册 dispose 监听失败')), 'dispose 监听异常必须写入 console.error')

  const errors2 = []
  const tampered = makeClientHost({ mode: 'tampered' })
  const ui2 = makeClientContext()
  ui2.slots.register = () => { throw new Error('slot registry unavailable') }
  const plugin2 = await loadThinPlugin(clientLoaderCode, {
    host: tampered.host,
    styles: ui2.styles,
    React: ui2.React,
    console: { error(...args) { errors2.push(args.map(String).join(' ')) }, warn() {}, log() {} },
  })
  await plugin2.apply(ui2.ctx)
  assert.ok(errors2.some((line) => line.includes('注册错误卡片失败')), '错误卡片注册异常必须写入 console.error')
})
