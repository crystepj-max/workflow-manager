// issue-33 / T3：无 harness 全局的静态 Host / bundle 场景
// 断言 apply() 不抛 ReferenceError，并走 webServer 前缀路由（而非 harness.handle）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadStaticHost, loadHost } from './helpers/load-host.mjs'
import { REPO, makeFs, makeSubprocess, sandboxPolicy } from './helpers/fake-services.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const distEntry = join(here, '..', 'dist', 'host-entry.mjs')
const distClient = join(here, '..', 'dist', 'client.js')
const distHostRuntime = join(here, '..', 'dist', 'host-runtime.js')
const distClientRuntime = join(here, '..', 'dist', 'client-runtime.js')

function invokeStaticRpc(route, method, payload = {}) {
  return new Promise((resolve, reject) => {
    const listeners = {}
    const req = { method: 'POST', on(name, fn) { listeners[name] = fn } }
    const res = {
      writeHead() {},
      end(text) {
        try { resolve(JSON.parse(text).result) } catch (e) { reject(e) }
      },
    }
    route.handler(req, res)
    if (listeners.data) listeners.data(JSON.stringify({ type: 'client-request', rpcId: 'test-rpc', method, payload }))
    if (listeners.end) listeners.end()
  })
}

async function withNewFunctionCounter(fn) {
  const OriginalFunction = globalThis.Function
  let count = 0
  globalThis.Function = new Proxy(OriginalFunction, {
    construct(target, args, newTarget) { count += 1; return Reflect.construct(target, args, newTarget) },
    apply(target, thisArg, args) { count += 1; return Reflect.apply(target, thisArg, args) },
  })
  try {
    const result = await fn()
    return { result, count }
  } finally {
    globalThis.Function = OriginalFunction
  }
}

test('T3：静态 bundle dist 含 formal-artifacts.cjs（#69 正式安装路径）', () => {
  const formalDist = join(here, '..', 'dist', 'formal-artifacts.cjs')
  assert.ok(existsSync(formalDist), 'dist/formal-artifacts.cjs 必须存在（build 时从 scripts/ 复制）')
})

test('静态 bundle dist 含 validate-core.cjs（浏览器保存无仓库 cwd 时的内核副本）', () => {
  const kernelDist = join(here, '..', 'dist', 'validate-core.cjs')
  assert.ok(existsSync(kernelDist), 'dist/validate-core.cjs 必须存在（build 时从 scripts/ 复制）')
})

test('静态 bundle dist 含 schema-protocol-core.cjs（validate-core 同目录引用）', () => {
  const coreDist = join(here, '..', 'dist', 'schema-protocol-core.cjs')
  assert.ok(existsSync(coreDist), 'dist/schema-protocol-core.cjs 必须存在（build 时从 scripts/ 复制）')
})

test('静态 bundle dist 含 projection-core.cjs 且两个投影入口可加载', () => {
  const coreDist = join(here, '..', 'dist', 'projection-core.cjs')
  assert.ok(existsSync(coreDist), 'dist/projection-core.cjs 必须存在（build 时从 scripts/ 复制）')
  const module = { exports: {} }
  new Function('module', 'exports', readFileSync(coreDist, 'utf8'))(module, module.exports)
  assert.equal(typeof module.exports.projectToVwf, 'function', 'dist 投影内核必须导出 projectToVwf')
  assert.equal(typeof module.exports.projectToBlueprint, 'function', 'dist 投影内核必须导出 projectToBlueprint')
})

test('静态 bundle dist 含 state-recovery-core.cjs 且状态/恢复内核可加载', () => {
  const coreDist = join(here, '..', 'dist', 'state-recovery-core.cjs')
  assert.ok(existsSync(coreDist), 'dist/state-recovery-core.cjs 必须存在（build 时从 scripts/ 复制）')
  const module = { exports: {} }
  new Function('module', 'exports', readFileSync(coreDist, 'utf8'))(module, module.exports)
  assert.equal(typeof module.exports.extractCheckpointFromLogs, 'function')
  assert.equal(typeof module.exports.canonicalStopFromResult, 'function')
})

test('静态 bundle dist 含 route.cjs 且可创建运行期路由登记表', () => {
  const coreDist = join(here, '..', 'dist', 'route.cjs')
  assert.ok(existsSync(coreDist), 'dist/route.cjs 必须存在（build 时从 scripts/ 复制）')
  const module = { exports: {} }
  new Function('module', 'exports', readFileSync(coreDist, 'utf8'))(module, module.exports)
  assert.equal(typeof module.exports.createRouteRegistry, 'function')
})

test('静态 bundle dist 含节点隔离 Host client 适配器', () => {
  const clientDist = join(here, '..', 'dist', 'node-isolation-host-client.cjs')
  assert.ok(existsSync(clientDist), 'dist/node-isolation-host-client.cjs 必须存在（build 时从 scripts/ 复制）')
  const module = { exports: {} }
  new Function('module', 'exports', readFileSync(clientDist, 'utf8'))(module, module.exports)
  assert.equal(typeof module.exports.createNodeIsolationHostClient, 'function')
})

test('静态 bundle dist 含 DSH SDK 结构化输出插件', () => {
  assert.ok(existsSync(join(here, '..', 'dist', 'structured-output.mjs')))
})

test('静态 bundle dist 含节点隔离 worker 的完整运行文件', async () => {
  const dist = join(here, '..', 'dist')
  for (const name of [
    'node-provider-worker.mjs',
    'node-provider-loopback-proxy.mjs',
    'node-isolation-launcher.mjs',
    'node-isolation.mjs',
    'cwf-validate.mjs',
    'node-isolation-schema.json',
  ]) {
    assert.ok(existsSync(join(dist, name)), `dist/${name} 必须存在`)
  }
  const isolation = await import(pathToFileURL(join(dist, 'node-isolation.mjs')).href + '?static-bundle-test')
  assert.equal(isolation.loadNodeIsolationSchema().$schema, 'http://json-schema.org/draft-07/schema#')
})


test('静态 Host：正式 pluginRoot/dist 的投影内核可驱动校验链路', async () => {
  const pluginRoot = '/plugin/static'
  const validatorSrc = readFileSync(join(here, '..', '..', '..', 'scripts', 'validate-core.cjs'), 'utf8')
  const schemaProtocolSrc = readFileSync(join(here, '..', '..', '..', 'scripts', 'schema-protocol-core.cjs'), 'utf8')
  const projectionSrc = readFileSync(join(here, '..', '..', '..', 'scripts', 'projection-core.cjs'), 'utf8')
  const fs = makeFs({
    [REPO + '/scripts/validate-core.cjs']: validatorSrc,
    [pluginRoot + '/dist/validate-core.cjs']: validatorSrc,
    [pluginRoot + '/dist/schema-protocol-core.cjs']: schemaProtocolSrc,
    [pluginRoot + '/dist/projection-core.cjs']: projectionSrc,
  })
  const loaded = loadStaticHost({
    fs,
    subprocess: makeSubprocess({ fs }),
    pluginRoot,
    projectionCoreSeed: false,
    roleCoreSeed: false,
    distKernelSeed: false,
    sandboxPolicy,
  })
  const result = await invokeStaticRpc(loaded.registered[0].route, 'vwf.validate', {
    dsl: {
      id: 'static-projection',
      name: '静态投影',
      entry: 'n1',
      control: { maxRounds: 3 },
      nodes: [{ id: 'n1', profile: 'dev', label: '节点', goal: 'g', model: { provider: 'p', model: 'm' } }],
      edges: [{ from: 'n1', to: '$end', on: 'success' }],
    },
  })
  assert.equal(result.ok, true, JSON.stringify(result.errors))
})

test('静态 bundle dist 含语言资源与内置角色正文', () => {
  assert.ok(existsSync(join(here, '..', 'dist', 'locales', 'zh.json')), 'dist/locales/zh.json 必须存在')
  assert.ok(existsSync(join(here, '..', 'dist', 'locales', 'en.json')), 'dist/locales/en.json 必须存在')
  assert.ok(existsSync(join(here, '..', 'dist', 'roles', 'dev.md')), 'dist/roles/dev.md 必须存在')
  assert.ok(existsSync(join(here, '..', 'dist', 'dynamic', 'host.js')), 'dist/dynamic/host.js 必须存在')
  assert.ok(existsSync(join(here, '..', 'dist', 'dynamic', 'client.js')), 'dist/dynamic/client.js 必须存在')
})

test('T4：动态薄加载器合计 ≤16KiB，只内嵌校验逻辑并钉住运行时哈希', () => {
  const host = readFileSync(join(here, '..', 'dist', 'dynamic', 'host.js'))
  const client = readFileSync(join(here, '..', 'dist', 'dynamic', 'client.js'))
  const hostRuntime = readFileSync(distHostRuntime)
  const clientRuntime = readFileSync(distClientRuntime)
  const stamp = JSON.parse(readFileSync(join(here, '..', 'dist', '.src-stamp.json'), 'utf8'))
  const limit = 16 * 1024
  assert.ok(host.byteLength + client.byteLength <= limit, `host ${host.byteLength} + client ${client.byteLength} > ${limit}`)
  const hostText = host.toString('utf8')
  const clientText = client.toString('utf8')
  assert.match(hostText, /\nreturn\s*\{\s*name:\s*"visual-workflow-host"/, 'host 薄加载器必须返回 visual-workflow-host 插件')
  assert.match(clientText, /\nreturn\s*\{\s*name:\s*"visual-workflow-client"/, 'client 薄加载器必须返回 visual-workflow-client 插件')
  for (const key of ['EXPECTED_JOINT_HASH', 'HOST_RUNTIME_SHA256', 'CLIENT_RUNTIME_SHA256', 'HOST_RUNTIME_PATH', 'CLIENT_RUNTIME_PATH']) {
    assert.ok(hostText.includes('const ' + key + ' ='), 'host 薄加载器必须内嵌 ' + key)
  }
  for (const key of ['EXPECTED_JOINT_HASH', 'CLIENT_RUNTIME_SHA256']) {
    assert.ok(clientText.includes('const ' + key + ' ='), 'client 薄加载器必须内嵌 ' + key)
  }
  for (const token of [stamp.jointHash, stamp.hostRuntimeSha256, stamp.clientRuntimeSha256]) {
    assert.ok(hostText.includes(token), 'host 薄加载器必须钉住当前哈希：' + token.slice(0, 12))
  }
  for (const token of [stamp.jointHash, stamp.clientRuntimeSha256]) {
    assert.ok(clientText.includes(token), 'client 薄加载器必须钉住当前哈希：' + token.slice(0, 12))
  }
  const hostRuntimeText = hostRuntime.toString('utf8')
  for (const marker of ['const __VWF_REPO_ROOT__ = "', 'const __VWF_PLUGIN_ROOT__ = __VWF_REPO_ROOT__ + ', 'globalThis.Buffer', 'typeof structuredClone', 'return{name:"visual-workflow-host"']) {
    assert.ok(hostRuntimeText.includes(marker), 'host-runtime.js 必须保留：' + marker)
  }
  const clientRuntimeText = clientRuntime.toString('utf8')
  assert.ok(clientRuntimeText.includes('.vwf-'), 'client-runtime.js 必须保留 .vwf-* 原名')
  assert.ok(clientRuntimeText.includes('--vwf-'), 'client-runtime.js 必须保留 --vwf-* 原名')
  assert.ok(host.byteLength + client.byteLength < hostRuntime.byteLength + clientRuntime.byteLength, '双端薄加载器必须显著小于运行时本体')
})

test('静态 bundle dist 含 role-library.cjs + builtin-roles.json 且内核可加载（角色库正式安装路径）', () => {
  const coreDist = join(here, '..', 'dist', 'role-library.cjs')
  const manifestDist = join(here, '..', 'dist', 'builtin-roles.json')
  assert.ok(existsSync(coreDist), 'dist/role-library.cjs 必须存在（build 时从 scripts/ 复制）')
  assert.ok(existsSync(manifestDist), 'dist/builtin-roles.json 必须存在（build 时从 dsh/roles/ 复制）')
  // 从 dist 路径真实加载内核（与 host.js 静态候选根 __VWF_PLUGIN_ROOT__/dist 同形态）
  const module = { exports: {} }
  new Function('module', 'exports', readFileSync(coreDist, 'utf8'))(module, module.exports)
  assert.equal(typeof module.exports.createRoleLibrary, 'function', 'dist 内核必须导出 createRoleLibrary')
  const lib = module.exports.createRoleLibrary(JSON.parse(readFileSync(manifestDist, 'utf8')))
  assert.equal(lib.describe().builtinIds.length, 12, 'dist 清单必须含 12 个内置角色')
})

test('T3：静态客户端 bundle 注册 dsh-visual-workflow 到网页模块加载器', () => {
  assert.ok(existsSync(distClient), 'dist/client.js 必须存在（源码变更后须重新 build）')
  const registrations = []
  const context = vm.createContext({
    window: {
      __ModuleLoader__: {
        load(registration) { registrations.push(registration) },
      },
    },
  })
  vm.runInContext(readFileSync(distClient, 'utf8'), context, { filename: distClient })
  assert.equal(registrations.length, 1, '客户端 bundle 必须注册一次')
  assert.equal(registrations[0].id, 'dsh-visual-workflow')
  const plugin = registrations[0].factory((specifier) => {
    assert.equal(specifier, 'react')
    return {}
  })
  assert.equal(typeof plugin.apply, 'function')
})

test('T3：源码静态 Host 无 harness 时 apply() 不抛 ReferenceError，并注册 webServer 路由', async () => {
  assert.equal(typeof globalThis.harness, 'undefined', '测试进程不得预置 harness 全局')
  let plugin
  assert.doesNotThrow(() => { plugin = loadStaticHost() })
  const routes = plugin.registered.map((r) => r.route)
  assert.equal(routes.length, 1, '静态模式应注册恰好一条 webServer 路由')
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/dsh-visual-workflow')
  assert.equal(typeof routes[0].handler, 'function')
})

test('T3：动态 Host 仍走 harness.handle（回归：双模式互不抢占）', async () => {
  const { handlers, registered } = (() => {
    const loaded = loadHost()
    return { handlers: loaded.handlers, registered: loaded.registered }
  })()
  assert.ok(handlers.has('vwf.workflows.list'), '动态模式 RPC 仍经 harness.handle 注册')
  assert.equal(registered, undefined, '动态加载器不暴露 webServer 注册面')
})

test('角色库 core 加载：正式静态模式优先可信 pluginRoot/dist，不读取 repo 旧清单', async () => {
  const repoRoot = join(here, '..', '..', '..')
  const coreSrc = readFileSync(join(repoRoot, 'scripts', 'role-library.cjs'), 'utf8')
  const base = JSON.parse(readFileSync(join(repoRoot, 'dsh', 'roles', 'builtin-roles.json'), 'utf8'))
  const trusted = JSON.parse(JSON.stringify(base))
  trusted.builtins.find((r) => r.id === 'dev').name = 'DIST 可信开发名'
  const untrusted = JSON.parse(JSON.stringify(base))
  untrusted.builtins.find((r) => r.id === 'dev').name = 'REPO 旧开发名'
  const pluginRoot = '/pkg'
  const fs = makeFs({
    [pluginRoot + '/dist/role-library.cjs']: coreSrc,
    [pluginRoot + '/dist/builtin-roles.json']: JSON.stringify(trusted),
    [REPO + '/scripts/role-library.cjs']: coreSrc,
    [REPO + '/dsh/roles/builtin-roles.json']: JSON.stringify(untrusted),
  })
  const loaded = loadStaticHost({ fs, subprocess: makeSubprocess({ fs }), sandboxPolicy, pluginRoot })
  const result = await invokeStaticRpc(loaded.registered[0].route, 'vwf.roles')
  assert.equal(result.roles.find((r) => r.id === 'dev').name, 'DIST 可信开发名', '静态模式必须优先可信 dist')
})

test('T3：静态 bundle dist/host-entry.mjs 在无 harness 时 apply() 走 webServer', async (t) => {
  assert.ok(existsSync(distEntry), 'dist/host-entry.mjs 必须存在（源码变更后须重新 build）')
  try {
    await import('@deepseek-ai/dsh-tools')
  } catch {
    t.skip('未安装 @deepseek-ai/dsh-tools，跳过真实 ESM 加载（源码静态 Host 用例仍覆盖无 harness 路径）')
    return
  }
  const { apply } = await import(pathToFileURL(distEntry).href + '?t=' + Date.now())
  const registered = []
  const ctx = {
    get(name) {
      if (name === 'webServer') {
        return { register(route) { registered.push(route) } }
      }
      if (name === 'fs') return makeFs({})
      if (name === 'subprocess') return makeSubprocess({})
      if (name === 'sandboxPolicy') return sandboxPolicy
      return undefined
    },
    on() {},
    effect(fn) { fn(); return () => {} },
  }
  assert.equal(typeof globalThis.harness, 'undefined')
  assert.doesNotThrow(() => apply(ctx))
  assert.equal(registered.length, 1)
  assert.equal(registered[0].kind, 'prefix')
  assert.equal(registered[0].path, '/dsh-visual-workflow')
})

test('T3：静态 bundle dist 导出 webServer/tools/subprocess/subagents 依赖——行级激活等待必需服务就绪', async (t) => {
  // 回归：host 行无完整 inject 时会在 webServer/tools/subprocess 激活前 apply，
  // 导致 RPC 路由或工具注册永久错过；#122：缺少 subprocess 会让删除/保存模板报
  // 「子进程服务不可用（node 解析失败）」。
  assert.ok(existsSync(distEntry), 'dist/host-entry.mjs 必须存在')
  try {
    await import('@deepseek-ai/dsh-tools')
  } catch {
    t.skip('未安装 @deepseek-ai/dsh-tools，跳过真实 ESM 加载')
    return
  }
  const mod = await import(pathToFileURL(distEntry).href + '?t=' + Date.now())
  assert.deepEqual(mod.inject, ['webServer', 'tools', 'subprocess', 'subagents'], '静态 host 出口必须声明运行所需的宿主服务')
})

test('T3：webServer 晚于 apply 激活时经 ctx.inject 延迟注册路由（无 inject 旧安装位兜底）', () => {
  const src = readFileSync(join(here, '..', 'src', 'host.js'), 'utf8')
  const registered = []
  const lazyCtx = {
    get(name) {
      if (name === 'webServer') return undefined
      if (name === 'fs') return makeFs({})
      if (name === 'subprocess') return makeSubprocess({})
      if (name === 'sandboxPolicy') return sandboxPolicy
      return undefined
    },
    on() {},
    effect(fn) { fn(); return () => {} },
    inject(deps, cb) {
      assert.deepEqual(deps, ['webServer'], '延迟注册等待 webServer 依赖')
      let done = false
      cb({
        get(name) { return name === 'webServer' ? { register(route) { registered.push(route) } } : undefined },
        effect(fn) { if (!done) { done = true; fn() } return () => {} },
      })
    },
  }
  const fn = new Function('ctx', src)
  const plugin = fn(lazyCtx)
  assert.doesNotThrow(() => plugin.apply(lazyCtx))
  assert.equal(registered.length, 1, 'webServer 就绪后路由已注册')
  assert.equal(registered[0].path, '/dsh-visual-workflow')
})

test('Issue #37：消费者先进入 Cordis，webServer/tools 后出现时才一次性激活并支持重载', async (t) => {
  let cordisEntry
  try {
    const toolsPackage = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-tools/package.json')
    cordisEntry = createRequire(toolsPackage).resolve('@deepseek-ai/cordis')
  } catch {
    t.skip('未安装 @deepseek-ai/cordis，跳过真实 Cordis 生命周期测试')
    return
  }
  const { Context } = await import(pathToFileURL(cordisEntry).href)
  const mod = await import(pathToFileURL(distEntry).href + '?issue37=' + Date.now())
  const activeRoutes = new Map()
  const routeCalls = []
  const activeTools = new Map()
  const toolCalls = []
  const webServer = {
    register(route) {
      if (activeRoutes.has(route.path)) throw new Error('duplicate route: ' + route.path)
      activeRoutes.set(route.path, route)
      routeCalls.push(route)
      return () => { activeRoutes.delete(route.path) }
    },
  }
  const tools = {
    register(tool) {
      if (activeTools.has(tool.name)) throw new Error('duplicate tool: ' + tool.name)
      activeTools.set(tool.name, tool)
      toolCalls.push(tool)
      return () => { activeTools.delete(tool.name) }
    },
  }
  const ctx = new Context()
  const serviceDisposers = [
    ctx.provide('agents', { currentInitiator: () => null, requireInitiator: () => ({}) }),
    ctx.provide('fs', makeFs({})),
    ctx.provide('subprocess', makeSubprocess({})),
    ctx.provide('sandboxPolicy', sandboxPolicy),
    ctx.provide('subagents', { registerProvider() { return () => {} } }),
    ctx.provide('credentials', { resolve() { return undefined } }),
  ]
  const fiber = ctx.plugin(mod)

  assert.equal(activeRoutes.size, 0, '两个必需服务都未就绪时不能注册 RPC')
  assert.equal(activeTools.size, 0, '两个必需服务都未就绪时不能注册工具')

  const disposeWebServer = ctx.provide('webServer', webServer)
  await Promise.resolve()
  assert.equal(activeRoutes.size, 0, '仅 webServer 就绪时仍不能提前激活')
  assert.equal(activeTools.size, 0, '仅 webServer 就绪时不能提前注册工具')

  const disposeTools = ctx.provide('tools', tools)
  await fiber
  assert.deepEqual(mod.inject, ['webServer', 'tools', 'subprocess', 'subagents'], '静态 bundle 必须声明四个宿主依赖')
  assert.deepEqual([...activeRoutes.keys()], ['/dsh-visual-workflow'])
  assert.deepEqual([...activeTools.keys()].sort(), ['vwf_author', 'vwf_debug', 'vwf_workspace', 'wf_control', 'wf_run'])
  assert.equal(routeCalls.length, 1, 'RPC 路由首次只注册一次')
  assert.equal(toolCalls.length, 5, '五个工具首次各注册一次')

  await disposeTools()
  assert.equal(activeRoutes.size, 0, 'tools 卸载时静态 Host 的 RPC 路由应随插件卸载')
  assert.equal(activeTools.size, 0, 'tools 卸载时旧工具应随插件卸载')

  const disposeToolsAgain = ctx.provide('tools', tools)
  await fiber
  assert.equal(activeRoutes.size, 1, 'tools 重现后只能保留一条活动 RPC 路由')
  assert.deepEqual([...activeTools.keys()].sort(), ['vwf_author', 'vwf_debug', 'vwf_workspace', 'wf_control', 'wf_run'], 'tools 重现后只能保留五个活动工具')
  assert.equal(routeCalls.length, 2, '重载后是先卸载再重新注册，不发生重复占用')
  assert.equal(toolCalls.length, 10, '重载后是先卸载再重新注册，不发生重复占用')

  await disposeToolsAgain()
  await disposeWebServer()
  await Promise.all(serviceDisposers.map((dispose) => dispose()))
})

test('T3 Option 1：dist/client.js 整段压缩体积达标、可注册并保留 CSS 契约与可读标识符', () => {
  assert.ok(existsSync(distClient), 'dist/client.js 必须存在（源码变更后须重新 build）')
  const distText = readFileSync(distClient, 'utf8')
  const rawClient = readFileSync(join(here, '..', 'src', 'client.js'), 'utf8')
  assert.ok(
    Buffer.byteLength(distText) < Buffer.byteLength(rawClient) * 0.75,
    `dist/client.js 体积必须小于源码 75%：${Buffer.byteLength(distText)} / ${Buffer.byteLength(rawClient)}`,
  )
  assert.ok(distText.startsWith('// 由 scripts/build-bundle.mjs 生成——勿手改；源：src/client.js\n'), '必须保留生成头部注释')
  for (const name of ['layoutGraph', 'computeEdgeRoutes', 'canReachInAdj', 'Field', 'HelpDot', 'roleSummaryOf', 'ingestEditorJson', 'applyRoutingWrite']) {
    assert.match(distText, new RegExp('\\b' + name + '\\b'), 'minifyIdentifiers=false 必须保留可读标识符：' + name)
  }
  assert.doesNotMatch(distText, /\b(?:waa|wab)\b/, '不得出现短随机压缩标识符痕迹')
  assert.ok(distText.includes('url(#vwf-dots)'), 'SVG url(#vwf-dots) 必须保持原样')
  assert.ok(distText.includes('url(#vwf-arrow'), 'SVG url(#vwf-arrow...) 必须保持原样')

  const registrations = []
  const insertedStyles = []
  const context = vm.createContext({
    window: {
      __ModuleLoader__: {
        load(registration) { registrations.push(registration) },
      },
    },
    document: {
      createElement(tag) {
        assert.equal(tag, 'style')
        return { dataset: {}, textContent: '' }
      },
      head: {
        appendChild(el) { insertedStyles.push(el.textContent) },
      },
    },
  })
  vm.runInContext(distText, context, { filename: distClient })
  assert.equal(registrations.length, 1, '压缩后的客户端 bundle 必须注册一次')
  assert.equal(registrations[0].id, 'dsh-visual-workflow')
  const plugin = registrations[0].factory((specifier) => {
    assert.equal(specifier, 'react')
    return {}
  })
  assert.equal(typeof plugin.apply, 'function')

  const registeredSlots = new Map()
  const slots = {
    inject(name, fn) {
      assert.ok(['settings.section', 'conversation.session.panel.section'].includes(name))
      return fn()
    },
    register(meta, component) {
      registeredSlots.set(meta.name, meta.id)
      assert.equal(typeof component, 'function')
      return () => {}
    },
  }
  const ctx = { get(name) { return name === 'slots' ? slots : undefined } }
  assert.doesNotThrow(() => plugin.apply(ctx))
  assert.deepEqual(Object.fromEntries(registeredSlots), {
    'settings.section': 'workflow-visual', 'conversation.session.panel.section': 'vwf-conversation-progress',
  }, '压缩后保留设置页和会话侧栏扩展')
  assert.equal(insertedStyles.length, 1, '压缩后 apply() 仍须向宿主插入样式')
  const css = insertedStyles[0]
  assert.ok(css.length > 5000, 'styles.insert CSS 必须非空且完整')
  assert.ok(css.includes('--vwf-'), 'CSS 变量 --vwf-* 必须保留原名')
  assert.ok(css.includes('.vwf-'), '组件类名 .vwf-* 必须保留原名')
})

test('T3 内核清单：__VWF_KERNELS__ 覆盖 14 个 .cjs 一一对应，原型安全且不含 JSON/MD 资产', () => {
  const hostSrc = readFileSync(distEntry, 'utf8')
  assert.ok(hostSrc.includes("import { createRequire } from 'node:module';"), '必须使用 createRequire 静态 require')
  assert.ok(hostSrc.includes('const __vwfRequire = createRequire(import.meta.url);'))
  assert.ok(hostSrc.includes('const __VWF_KERNELS__ = Object.freeze(Object.assign(Object.create(null), {'), '必须冻结并采用 null 原型')
  assert.ok(hostSrc.includes("const isDynamicHost = typeof harness !== 'undefined'"), 'host-entry 不得被压缩，须保留原判定行')
  const block = hostSrc.match(/const __VWF_KERNELS__ = Object\.freeze\(Object\.assign\(Object\.create\(null\), \{([\s\S]*?)\n\}\)\);/)
  assert.ok(block, '必须能定位 __VWF_KERNELS__ 注入块')
  assert.doesNotMatch(block[1], /\.(?:json|md)\b/i, '__VWF_KERNELS__ 严禁混入 .json/.md 资产')
  const entries = [...block[1].matchAll(/"([^"]+)": __vwfRequire\('\.\/([^']+)'\),/g)]
  const expected = [
    'formal-artifacts.cjs', 'attempt-ledger.cjs', 'validate-core.cjs', 'schema-protocol-core.cjs',
    'projection-core.cjs', 'evaluation-baseline.cjs', 'ui-resume.cjs', 'state-recovery-core.cjs',
    'artifact-manifest.cjs', 'route.cjs', 'node-isolation-host-client.cjs', 'node-model-policy.cjs',
    'dashboard-projection.cjs', 'role-library.cjs',
  ]
  assert.equal(entries.length, 14, '__VWF_KERNELS__ 必须恰好注入 14 个内核')
  assert.deepEqual(entries.map((m) => m[1]).sort(), [...expected].sort(), '内核键名必须与 14 个 dist .cjs 一一对应')
  for (const match of entries) {
    assert.equal(match[1], match[2], '键名与 require 文件必须一致：' + match[1])
    assert.ok(match[1].endsWith('.cjs'), '只允许注入 .cjs：' + match[1])
    assert.ok(existsSync(join(here, '..', 'dist', match[1])), 'dist 必须实际存在内核：' + match[1])
  }
  assert.ok(!entries.some((m) => m[1] === 'node-provider-core.cjs'), 'scripts/node-provider-core.cjs 的 dist 键名必须是 route.cjs')
})

test('T4 死代码清理：退役动态专用压缩函数与 286KiB 预算墙，保留 minifyDynamicClosure', () => {
  const builderSrc = readFileSync(join(here, '..', 'scripts', 'build-bundle.mjs'), 'utf8')
  for (const name of ['shortenClientVwfTokens', 'shortenDynamicCssTokens', 'collectClientVwfClasses', 'shortenClientVwfClasses', 'quotedDynamicTokenIsConcatenated', 'prepareClientDynamicSource']) {
    assert.doesNotMatch(builderSrc, new RegExp('function\\s+' + name + '\\b'), '动态专用压缩函数必须删除：' + name)
  }
  assert.doesNotMatch(builderSrc, /\bPAYLOAD_LIMIT\b/, '286KiB 的 PAYLOAD_LIMIT 预算墙必须退役')
  assert.doesNotMatch(builderSrc, /\b286\s*\*\s*1024\b/, '不得保留 286KiB 预算常量')
  assert.match(builderSrc, /function\s+isIdentChar\s*\(/, '活跃函数 isIdentChar 必须保留')
  assert.match(builderSrc, /function\s+minifyDynamicClosure\s*\(/, '静态/运行时 CSS 压缩入口必须保留')
  assert.match(builderSrc, /const THIN_LOADER_LIMIT = 16 \* 1024/, '薄加载器硬闸门必须为 16KiB')
})

test('T3 实证：真实 dist/host-entry.mjs 注入 14 内核后 RPC 零 .cjs 读盘、零 new Function', async (t) => {
  assert.ok(existsSync(distEntry), 'dist/host-entry.mjs 必须存在')
  try {
    await import('@deepseek-ai/dsh-tools')
  } catch {
    t.skip('未安装 @deepseek-ai/dsh-tools，跳过真实 ESM 加载')
    return
  }
  const pluginRoot = join(here, '..')
  const manifestKey = pluginRoot + '/dist/builtin-roles.json'
  const fs = makeFs({ [manifestKey]: readFileSync(join(pluginRoot, 'dist', 'builtin-roles.json'), 'utf8') })
  const reads = []
  const baseReadText = fs.readText.bind(fs)
  fs.readText = async (target) => {
    reads.push(String(target && (target.displayPath || target.targetKey)))
    return baseReadText(target)
  }
  const mod = await import(pathToFileURL(distEntry).href + '?kernels=' + Date.now() + Math.random())
  const registered = []
  const ctx = {
    get(name) {
      if (name === 'webServer') return { register(route) { registered.push(route) } }
      if (name === 'fs') return fs
      if (name === 'subprocess') return makeSubprocess({ fs })
      if (name === 'sandboxPolicy') return sandboxPolicy
      if (name === 'subagents') return { registerProvider() { return () => {} } }
      if (name === 'agents') return { currentInitiator: () => null, requireInitiator: () => ({}) }
      if (name === 'credentials') return { resolve() { return undefined } }
      return undefined
    },
    on() {},
    effect(fn) { fn(); return () => {} },
  }
  const { count } = await withNewFunctionCounter(async () => {
    mod.apply(ctx)
    assert.equal(registered.length, 1)
    const route = registered[0]
    const validate = await invokeStaticRpc(route, 'vwf.validate', {
      dsl: {
        id: 'kernel-injected',
        name: '注入内核校验',
        entry: 'n1',
        control: { maxRounds: 3 },
        nodes: [{ id: 'n1', profile: 'dev', label: '节点', goal: 'g', model: { provider: 'p', model: 'm' } }],
        edges: [{ from: 'n1', to: '$end', on: 'success' }],
      },
    })
    assert.equal(validate.ok, true, JSON.stringify(validate.errors))
    const runs = await invokeStaticRpc(route, 'vwf.runs.list', {})
    assert.ok(Array.isArray(runs.runs), 'vwf.runs.list 必须返回 runs 数组')
    const roles = await invokeStaticRpc(route, 'vwf.roles', {})
    assert.ok(Array.isArray(roles.roles), 'vwf.roles 必须返回 roles 数组')
    assert.ok(roles.roles.length >= 12, '内置角色必须经注入内核与 fs 角色清单成功列出')
  })
  assert.equal(count, 0, '静态注入后不得再经 new Function 求值内核')
  assert.equal(reads.some((p) => p.endsWith('.cjs')), false, '不得通过 fs.readText 读取任何 .cjs 内核：' + reads.join(', '))
  assert.ok(reads.some((p) => p.endsWith('builtin-roles.json')), '非 .cjs 资产仍须经 fs.readText 读取')
})

test('T4 同源同产物：生产 dist/client.js 内层与开发 dist/client-runtime.js 逐字符一致且保留原名', () => {
  const staticClient = readFileSync(distClient, 'utf8')
  const clientRuntime = readFileSync(distClientRuntime, 'utf8')
  assert.equal(staticClient.includes(clientRuntime.trimEnd()), true, 'dist/client.js 必须内嵌同源同产物的 client-runtime.js 闭包')
  assert.match(clientRuntime, /^return\{name:"visual-workflow-client"/, 'client-runtime.js 必须是标准 return {...} 闭包')
  assert.ok(clientRuntime.includes('--vwf-'), '客户端运行时必须保留 --vwf-* 原名')
  assert.ok(clientRuntime.includes('.vwf-'), '客户端运行时必须保留 .vwf-* 原名')
  assert.ok(staticClient.includes('--vwf-'), '静态 dist/client.js 必须保留 --vwf-* 原名')
  assert.ok(staticClient.includes('.vwf-'), '静态 dist/client.js 必须保留 .vwf-* 原名')
})

test('T4 回归：空 makeFs 注入真实 dist/host-entry.mjs，RPC 零 .cjs 读盘且零 new Function', async (t) => {
  assert.ok(existsSync(distEntry), 'dist/host-entry.mjs 必须存在')
  try {
    await import('@deepseek-ai/dsh-tools')
  } catch {
    t.skip('未安装 @deepseek-ai/dsh-tools，跳过真实 ESM 加载')
    return
  }
  const fs = makeFs({})
  const reads = []
  const baseReadText = fs.readText.bind(fs)
  fs.readText = async (target) => {
    reads.push(String(target && (target.displayPath || target.targetKey)))
    return baseReadText(target)
  }
  const mod = await import(pathToFileURL(distEntry).href + '?empty-fs=' + Date.now() + Math.random())
  const registered = []
  const ctx = {
    get(name) {
      if (name === 'webServer') return { register(route) { registered.push(route) } }
      if (name === 'fs') return fs
      if (name === 'subprocess') return makeSubprocess({ fs })
      if (name === 'sandboxPolicy') return sandboxPolicy
      if (name === 'subagents') return { registerProvider() { return () => {} } }
      if (name === 'agents') return { currentInitiator: () => null, requireInitiator: () => ({}) }
      if (name === 'credentials') return { resolve() { return undefined } }
      return undefined
    },
    on() {},
    effect(fn) { fn(); return () => {} },
  }
  const { count } = await withNewFunctionCounter(async () => {
    mod.apply(ctx)
    assert.equal(registered.length, 1)
    const route = registered[0]
    const validate = await invokeStaticRpc(route, 'vwf.validate', {
      dsl: {
        id: 'empty-fs-kernel',
        name: '空 fs 内核校验',
        entry: 'n1',
        control: { maxRounds: 3 },
        nodes: [{ id: 'n1', profile: 'dev', label: '节点', goal: 'g', model: { provider: 'p', model: 'm' } }],
        edges: [{ from: 'n1', to: '$end', on: 'success' }],
      },
    })
    assert.equal(validate.ok, true, JSON.stringify(validate.errors))
    const runs = await invokeStaticRpc(route, 'vwf.runs.list', {})
    assert.ok(Array.isArray(runs.runs), '空 fs 下 vwf.runs.list 仍应返回 runs 数组')
  })
  assert.equal(count, 0, '真实 dist/host-entry.mjs 注入后不得经 new Function 求值内核')
  assert.equal(reads.some((p) => p.endsWith('.cjs')), false, '空 makeFs 不得读取任何 .cjs 内核：' + reads.join(', '))
})
