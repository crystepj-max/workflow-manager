import { createProviderRoutes } from '../../../../scripts/node-provider-routes.mjs'
import { Duplex, PassThrough } from 'node:stream'
import { createWorkerModelCarrier } from '../../src/node-provider-bridge-protocol.mjs'

// 共享假服务（候选一 T-IMP-12：host.test.mjs 与统一编译器验收套件共用）
// 与宿主 fs/subprocess/sandboxPolicy 服务同形；makeSubprocess 支持
// compileScript 分支（模拟 generate.mjs compile 子命令输出）。
export const REPO = '/repo'
export const SESSION_REPO = '/session/workspace'
export const HOME = '/Users/tester'
export const DSH_HOME = HOME + '/.dsh'
export const USER_DIR = DSH_HOME + '/visual-workflow/templates'
export const SKILL_ROOT = DSH_HOME + '/skills'

// 流及退出由假 SDK 消费，宿主的真实 worker 握手、准入和流通道仍被执行。
function fakeModelProbe(payload) {
  const toHost = new PassThrough(), toChild = new PassThrough(), stdout = new PassThrough()
  const control = Duplex.from({ readable: toHost, writable: toChild })
  const fakeSdk = createWorkerModelCarrier(Duplex.from({ readable: toChild, writable: toHost }))
  let end
  const done = new Promise(resolve => { end = resolve })
  const terminate = () => { fakeSdk.close(); end({ exitCode: 1, signal: null }) }
  const send = value => stdout.write(JSON.stringify(value) + '\n')
  queueMicrotask(async () => {
    send({ type: 'accepted' })
    let text = '', tail
    try {
      for await (const _ of fakeSdk.call('resolve')) { /* SDK 先验证路由元数据 */ }
      for await (const c of fakeSdk.call('stream', {
        messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
        maxTokens: 2048, ...payload.agentOptions,
      })) {
        if (c.type === 'text-delta') text += c.text
        if (c.type === 'finish') tail = c.reason
      }
    } catch (error) { tail = { kind: 'error', failure: error.failure } }
    send({ type: 'result', result: {
      output: text ? [{ type: 'text', text }] : [],
      stopReason: tail?.kind === 'stop' ? 'completed' : tail?.kind === 'max-tokens' ? 'max-tokens' : 'error',
      code: tail?.failure?.code, diagnostic: tail?.failure?.message, failure: tail?.failure,
    } })
    stdout.end()
    end({ exitCode: 0, signal: null })
  })
  return { stdout, control, done, terminate, waitForExit: async () => { await done; return true } }
}

export function asModelOnlyLlm(llm) {
  return Object.assign(llm, {
    async listConfigurableProviders() {
      return (await llm.listProviders()).map(({ id: provider }) => ({ provider, settingsNs: 'llm-pi-ai' }))
    },
    async resolveModelInfo(provider, model) { return { provider, id: model, name: model } },
    async prepareCall(config) { return { config, stream: opts => llm.stream(opts) } },
  })
}

export function makeFixtureLlm() {
  const providers = ['p', 'p1', 'p2', 'p3', 'pu', 'deepseek-official', 'kimi-coding', 'openai', 'demo-provider', 'test-provider']
  return {
    listProviders: () => providers.map(id => ({ id })),
    listConfigurableProviders: () => providers.map(provider => ({ provider, settingsNs: 'llm-pi-ai' })),
    async listModels(provider) {
      // 固定清单路由未观测目录（按未知处理）；夹具私有路由目录含其绑定模型。
      if (!providers.includes(provider)) return [{ id: provider + '-model', name: provider + '-model' }]
      return provider === 'test-provider' ? [{ id: 'test-model' }] : []
    },
    async resolveModelInfo(provider, model) { return { provider, id: model, name: model } },
    async prepareCall(config) {
      return { config, async *stream() {
        yield { type: 'text-delta', index: 0, text: 'pong' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    },
  }
}

// 假 fs：内存 Map（与宿主 fs 服务同形）
export function makeFs(seed = {}) {
  const files = new Map(Object.entries(seed))
  const target = (path) => ({ targetKey: path, displayPath: path })
  const fs = {
    async resolve(path) { return target(path) },
    async stat(t) {
      const p = t.displayPath || t.targetKey
      if (files.has(p)) return { version: 'v' + files.get(p).length, type: 'file' }
      for (const k of files.keys()) if (k.startsWith(p + '/')) return { version: 'd', type: 'directory' }
      return undefined
    },
    async readText(t) {
      const p = t.displayPath || t.targetKey
      if (!files.has(p)) throw new Error('ENOENT ' + p)
      return files.get(p)
    },
    async writeText(t, content) {
      const p = t.displayPath || t.targetKey
      files.set(p, content)
      return { version: 'v' + content.length }
    },
    async listDir(t) {
      const p = t.displayPath || t.targetKey
      const kids = new Map()
      for (const k of files.keys()) {
        if (!k.startsWith(p + '/')) continue
        const first = k.slice(p.length + 1).split('/')[0]
        if (!kids.has(first)) {
          kids.set(first, { name: first, type: files.has(p + '/' + first) ? 'file' : 'directory', target: target(p + '/' + first) })
        }
      }
      return [...kids.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    },
    _files: files,
  }
  return fs
}

// failPattern：argv 字符串匹配则模拟生成器失败（exit 1 + 蓝图校验错误）
// fs：传入时模拟 rmSync 真实删除（remove/回滚/临时蓝图清理路径）
// compileScript：generate.mjs compile 子命令的模拟输出（统一编译器管道）
// recordsHost / wsHost / operationsHost / deliveryCloseoutHost：records-host.mjs /
// workspace-isolation-host.mjs / operations-host.mjs（LOC-032）/ delivery-closeout-host.mjs
//（LOC-037）的进程边界替身——宿主侧接线测试可借此驱动真实包装脚本逻辑（仅伪造进程边界，不伪造内核）。
// spawnHandler：可选自定义进程边界（spec => { stdout, exitCode, stderr } | undefined），
// 返回 undefined 走默认分支；LOC-027 基线冻结/核验用真实 node 子进程验证字节语义。
export function makeSubprocess({ failPattern = null, fs = null, compileScript = '//MOCK-SCRIPT', recordsHost = null, wsHost = null, nodeIsolationHost = null, operationsHost = null, deliveryCloseoutHost = null, spawnHandler = null } = {}) {
  const calls = []
  const specs = []
  const reader = (text) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
  const hostCall = (fn, spec) => {
    const cmd = spec.argv[spec.argv.length - 2]
    let input = {}
    try { input = JSON.parse(spec.argv[spec.argv.length - 1]) } catch (e) { /* 空输入 */ }
    // 真实 wrapper 契约：业务结果（含 ok:false）一律 exit 0 + stdout 整包；只有
    // 命令内部抛异常才是 exit 1（stderr 承载错误）。宿主侧按 parsed.ok 分流。
    try {
      const out = fn(cmd, input, spec)
      if (out === undefined) return { stdout: '', exitCode: 0 }
      return { stdout: JSON.stringify(out), exitCode: 0 }
    } catch (e) {
      return { stdout: '', exitCode: 1, stderr: String((e && e.message) || e) }
    }
  }
  const sub = {
    async resolveExecutable(command) { return '/usr/bin/node' },
    spawn(spec) {
      calls.push(spec.argv)
      specs.push(spec)
      if (spec.argv[1]?.endsWith('/node-provider-worker.mjs') && spec.stdio.stdin?.data) {
        const payload = JSON.parse(spec.stdio.stdin.data)
        if (payload.probeOnly === true) return fakeModelProbe(payload)
      }
      if (spawnHandler) {
        const handled = spawnHandler(spec)
        if (handled) return {
          pid: 1,
          done: Promise.resolve({ exitCode: handled.exitCode === undefined ? 0 : handled.exitCode, signal: null }),
          collected: { stdout: reader(handled.stdout || ''), stderr: reader(handled.stderr || '') },
          terminate() {},
          waitForExit: async () => true,
        }
      }
      const argvStr = spec.argv.join(' ')
      let exitCode = 0
      let stdout = ''
      let stderr = ''
      if (argvStr.includes('validate-core.cjs') && fs) {
        const key = [...fs._files.keys()].find((k) => k.endsWith('/validate-core.cjs'))
        if (key) stdout = fs._files.get(key)
        else exitCode = 2
      } else if (argvStr.includes('.homedir')) {
        stdout = DSH_HOME
      } else if (argvStr.includes('generate.mjs') && argvStr.includes(' compile ')) {
        stdout = JSON.stringify({ ok: true, script: compileScript, meta: { name: 'mock', description: 'mock', phases: [] } })
      } else if (argvStr.includes('records-host.mjs') && recordsHost) {
        ;({ stdout, exitCode } = hostCall(recordsHost, spec))
      } else if (argvStr.includes('operations-host.mjs') && operationsHost) {
        ;({ stdout, exitCode } = hostCall(operationsHost, spec))
      } else if (argvStr.includes('delivery-closeout-host.mjs') && deliveryCloseoutHost) {
        ;({ stdout, exitCode } = hostCall(deliveryCloseoutHost, spec))
      } else if (argvStr.includes('workspace-isolation-host.mjs') && wsHost) {
        ;({ stdout, exitCode } = hostCall(wsHost, spec))
      } else if (argvStr.includes('node-isolation-host.mjs') && nodeIsolationHost) {
        ;({ stdout, exitCode } = hostCall(nodeIsolationHost, spec))
      } else if (argvStr.includes('rmSync')) {
        if (fs) fs._files.delete(spec.argv[spec.argv.length - 1])
      } else if (argvStr.includes('generate.mjs') && spec.argv.includes('detach-user')) {
        // A7/A8 两阶段协议：detach 只做原子摘下（不删除内容），真实 CLI 返回 JSON 契约
        const toIdx = spec.argv.indexOf('--to')
        const trash = toIdx >= 0 ? spec.argv[toIdx + 1] : null
        const idIdx = spec.argv.indexOf('detach-user') + 1
        const dir = spec.argv[idIdx]
        if (fs) {
          const prefix = dir + '/'
          const moved = [...fs._files.keys()].filter((k) => k === dir || k.startsWith(prefix))
          if (prefix && trash && moved.length) {
            for (const k of moved) {
              const rel = k.slice(prefix.length)
              fs._files.set(rel ? trash + '/' + rel : (trash + '/' + String(dir).split('/').pop()), fs._files.get(k))
              fs._files.delete(k)
            }
            stdout = JSON.stringify({ ok: true, detached: true, dir, trash })
          } else {
            stdout = JSON.stringify({ ok: true, detached: false, reason: 'missing', dir })
          }
        } else {
          stdout = JSON.stringify({ ok: true, detached: false, reason: 'missing', dir })
        }
      } else if (argvStr.includes('generate.mjs') && spec.argv.includes('purge-user')) {
        const dir = spec.argv[spec.argv.indexOf('purge-user') + 1]
        if (fs && dir) {
          const prefix = dir + '/'
          for (const k of [...fs._files.keys()]) if (k === dir || k.startsWith(prefix)) fs._files.delete(k)
        }
        stdout = JSON.stringify({ ok: true, purged: true, dir })
      } else if (argvStr.includes('generate.mjs') && spec.argv.includes('restore-user')) {
        // A1/A7 回滚：把隔离备份原样换回正式技能目录
        const i = spec.argv.indexOf('restore-user')
        const dir = spec.argv[i + 1]
        const id = spec.argv[i + 2]
        const trash = spec.argv[i + 3]
        let restored = false
        if (fs && dir && trash) {
          const prefix = trash + '/'
          const moved = [...fs._files.keys()].filter((k) => k === trash || k.startsWith(prefix))
          for (const k of moved) {
            const rel = k.slice(prefix.length)
            const base = String(dir).split('/').pop()
            fs._files.set(rel ? dir + '/' + rel : (dir + '/' + base), fs._files.get(k))
            fs._files.delete(k)
            restored = true
          }
        }
        stdout = JSON.stringify({ ok: true, restored, dir, id })
      } else if (failPattern && failPattern.test(argvStr)) {
        exitCode = 1
        stderr = '❌ 蓝图校验失败：$.id 测试错误'
      }
      return {
        pid: 1,
        done: Promise.resolve({ exitCode, signal: null }),
        collected: { stdout: reader(stdout), stderr: reader(stderr) },
        terminate() {},
        waitForExit: async () => true,
      }
    },
    _calls: calls,
    _specs: specs,
  }
  return sub
}

// 给会启动模型节点的宿主测试提供真实形态的隔离路由服务。
// 单测不启动模型 worker，但 wf_run 必须在 engine.start 前证明隔离与路由已建立。
export function makeIsolatedSubprocess({ fs, workspace = {}, wsHost = null, nodeIsolationHost = null, ...options } = {}) {
  const baseWorkspace = {
    workspace_id: 'test-workspace', workspace_path: '/tmp/test-workspace',
    source_path: '/tmp/test-source', records_path: '/tmp/test-workspace/records',
    work_branch: 'codex/test', source_revision: 'test', workspace_mode: 'ISOLATED_READ',
    ...workspace,
  }
  const isolatedWsHost = wsHost || ((command, input) => {
    if (command === 'allocate') {
      const suffix = String(input.logical_run_id || 'run').replace(/[^a-zA-Z0-9_-]/g, '-')
      return { ok: true, workspace: { ...baseWorkspace, workspace_id: 'test-' + suffix } }
    }
    if (command === 'context') return { ok: true, workspace: null, events: [] }
    if (command === 'captureCandidate') return { ok: true, candidate: null }
    return { ok: true }
  })
  const isolatedNodeHost = nodeIsolationHost || ((command, input) => {
    if (command === 'probe') return { ok: true, guarantee: 'enforced', backend: 'test' }
    if (command === 'createProviderRoutes') return createProviderRoutes(input)
    return { ok: false, error: 'unexpected test command' }
  })
  if (fs && fs._files) {
    fs._files.set(REPO + '/scripts/workspace-isolation-host.mjs', '// isolated test wrapper')
    fs._files.set(REPO + '/scripts/node-isolation-host.mjs', '// isolated test wrapper')
  }
  return makeSubprocess({ ...options, fs, wsHost: isolatedWsHost, nodeIsolationHost: isolatedNodeHost })
}

export const sandboxPolicy = { workspaceRoot: REPO, resolve: () => ({ mode: 'danger-full-access', workspaceRoot: REPO }) }
