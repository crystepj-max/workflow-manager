import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { Duplex, PassThrough } from 'node:stream'
import { createWorkerModelCarrier } from '../../packages/dsh-visual-workflow/src/node-provider-bridge-protocol.mjs'

const require = createRequire(import.meta.url)
const { createNodeIsolationHostClient, isolationFieldsOf, recordIsolation } = require('../node-isolation-host-client.cjs')

test('WFM-81 metadata keeps missing history unknown and mirrors node-specific proof decisions', async () => {
  assert.deepEqual(isolationFieldsOf(), { isolation_guarantee: 'unknown', isolation_probe: null, independent_proof_eligible: null, independent_proof_block_reason: null })
  const { canIssueIndependentProof, resolveNodeCapabilities } = await import('../node-isolation.mjs')
  const rec = {}
  const probe = { guarantee: 'enforced', backend: 'fixture', evidence: { outsideBlocked: true } }
  const calls = []
  const dsl = { nodes: [{ id: 'dev', profile: 'dev' }, { id: 'review', profile: 'review' }, { id: 'mechanical', mechanical: true }] }
  await recordIsolation(rec, probe, dsl, async (command, input) => {
    calls.push(command)
    return { ok: true, decision: canIssueIndependentProof(input.isolation_guarantee, resolveNodeCapabilities(input.profile, input.node_capabilities)) }
  })
  assert.deepEqual(calls, ['canIssueProof', 'canIssueProof'])
  assert.equal(rec.node_isolation.review.independent_proof_eligible, true)
  assert.equal(rec.node_isolation.dev.independent_proof_eligible, false)
  assert.match(rec.node_isolation.dev.independent_proof_block_reason, /independent_proof/)
  assert.equal(rec.node_isolation.mechanical, undefined)
  probe.evidence.outsideBlocked = false
  await recordIsolation(rec, { guarantee: 'unavailable', evidence: { reason: 'probe failed' } }, dsl, async () => { throw new Error('gate unavailable') })
  assert.equal(rec.isolation_guarantee, 'unavailable')
  assert.equal(rec.node_isolation.review.independent_proof_eligible, null, '查询失败不能猜成允许')
  assert.equal(rec.node_isolation.review.independent_proof_block_reason, 'independent_proof_eligibility_unknown')
  assert.equal(rec.isolation_history.length, 2)
  assert.equal(rec.isolation_history[0].isolation_probe.evidence.outsideBlocked, true, '后续 Probe 不改历史快照')
})

test('WFM-81 isolation preparation commits current only after an actual new segment starts', async () => {
  const rec = { segments: [] }
  const dsl = { nodes: [{ id: 'review', profile: 'review' }] }
  const hostCall = async () => ({ ok: true, decision: { ok: true } })
  const firstCommit = await recordIsolation(rec, { guarantee: 'enforced', evidence: { marker: 'first' } }, dsl, hostCall)
  assert.equal(rec.isolation_guarantee, 'enforced', '首次未执行的准备仍可观测')
  assert.equal(typeof firstCommit, 'function', '准备回执提供显式提交边界')
  firstCommit()
  rec.segments.push({ run_id: 'engine-1' })
  const previous = JSON.parse(JSON.stringify({ isolation_guarantee: rec.isolation_guarantee, isolation_probe: rec.isolation_probe, node_isolation: rec.node_isolation }))
  const nextCommit = await recordIsolation(rec, { guarantee: 'unavailable', evidence: { marker: 'failed' } }, dsl, async () => ({ ok: true, decision: { ok: false, reason: 'unavailable' } }))
  for (const key of Object.keys(previous)) assert.deepEqual(rec[key], previous[key], '尚未创建新段不能覆盖 ' + key)
  assert.equal(rec.isolation_history.length, 2)
  assert.equal(rec.isolation_history[1].isolation_guarantee, 'unavailable')
  assert.equal(rec.isolation_history[1].node_isolation.review.independent_proof_eligible, false)
  nextCommit()
  assert.equal(rec.isolation_guarantee, 'unavailable', '只在调用者确认新段建立后提交')
  assert.equal(rec.node_isolation.review.independent_proof_eligible, false)
  assert.equal(rec.isolation_history.length, 2, '提交不重复写入历史')
  assert.equal(rec.isolation_history[0].isolation_probe.evidence.marker, 'first')
})

test('WFM-81 legacy attempts without segments still prevent a failed preparation from rewriting unknown current', async () => {
  const rec = { isolation_guarantee: 'unknown', isolation_probe: null, node_isolation: {}, node_attempts: [{ node: 'review' }] }
  await recordIsolation(rec, { guarantee: 'enforced', evidence: { marker: 'new' } }, { nodes: [{ id: 'review', profile: 'review' }] }, async () => ({ ok: true, decision: { ok: true } }))
  assert.equal(rec.isolation_guarantee, 'unknown')
  assert.equal(rec.isolation_probe, null)
  assert.deepEqual(rec.node_isolation, {})
  assert.deepEqual(rec.node_attempts, [{ node: 'review' }])
  assert.equal(rec.isolation_history[0].isolation_guarantee, 'enforced')
})

function subprocessHandle() {
  const stdout = new EventEmitter()
  const control = Object.assign(new EventEmitter(), { setEncoding() {}, write() {}, destroy() {} })
  let resolveDone
  let rejectDone
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject })
  let terminated = false
  let waited = false
  const handle = {
    stdout,
    control,
    done,
    terminate() { terminated = true },
    async waitForExit() { waited = true; return true },
  }
  return { handle, resolveDone, rejectDone, state: () => ({ terminated, waited }) }
}

const route = { provider: 'configured-subscription', model: 'selected' }
const openModelBridge = async () => ({ resolveModel() {}, stream() {} })

test('node isolation host client preserves the one-shot isolation host call contract', async () => {
  let invocation
  const client = createNodeIsolationHostClient({
    scriptPath: '/repo/scripts/node-isolation-host.mjs',
    workerPath: '/plugin/dist/node-provider-worker.mjs',
    readTextIfExists: async () => 'present',
    runNode: async (args, options) => {
      invocation = { args, options }
      return { ok: true, stdout: '{"ok":true,"guarantee":"enforced"}' }
    },
  })
  const result = await client('probe', { platform: 'darwin' }, { graceMs: 1200 })
  assert.deepEqual(result, { ok: true, guarantee: 'enforced' })
  assert.deepEqual(invocation.args, ['/repo/scripts/node-isolation-host.mjs', 'probe', '{"platform":"darwin"}'])
  assert.equal(invocation.options.graceMs, 1200)
})

test('third-party worker starts using a trusted bridge without a DeepSeek credential', async () => {
  const spawned = subprocessHandle()
  spawned.handle.control = Object.assign(new EventEmitter(), { setEncoding() {}, write() {}, destroy() {} })
  let spec
  let opened
  let disposed = 0
  const payload = { sessionId: 'vwf-node-test', route: { provider: 'subscription', model: 'selected' }, context: { agent_cwd: '/workspace' } }
  const client = createNodeIsolationHostClient({
    workerPath: '/plugin/dist/node-provider-worker.mjs',
    resolveNode: async () => '/runtime/node',
    credentials: { resolve() { assert.fail('must not resolve any credential in worker launcher') } },
    subprocess: { spawn(value) { spec = value; return spawned.handle } },
    async openModelBridge(value) {
      opened = value
      return { resolveModel() {}, stream() {}, dispose() { disposed++ } }
    },
  })
  const worker = await client('spawnProviderWorker', payload)
  assert.deepEqual(opened, payload)
  assert.equal(spec.stdio.control, 'pipe')
  assert.equal(spec.env.DEEPSEEK_API_KEY, undefined)
  assert.equal(spec.env.OPENAI_API_KEY, undefined)
  spawned.resolveDone({ exitCode: 78, signal: null })
  await assert.rejects(worker.accepted, /before prompt acceptance/)
  await worker.dispose()
  assert.equal(disposed, 1)
})

test('node isolation host client streams an isolated provider worker and waits for quiescence', async () => {
  const spawned = subprocessHandle()
  const signal = new AbortController().signal
  const payload = { sessionId: 'vwf-node-test', route, context: { agent_cwd: '/workspace/evidence' }, prompt: [{ type: 'text', text: '审查。' }] }
  let spec
  const client = createNodeIsolationHostClient({
    scriptPath: '/repo/scripts/node-isolation-host.mjs',
    workerPath: '/plugin/dist/node-provider-worker.mjs',
    resolveNode: async () => '/runtime/node',
    openModelBridge,
    subprocess: { spawn(value) { spec = value; return spawned.handle } },
  })
  const worker = await client('spawnProviderWorker', payload, { signal })
  assert.deepEqual(spec.argv, ['/runtime/node', '/plugin/dist/node-provider-worker.mjs'])
  assert.equal(spec.cwd, '/workspace/evidence')
  assert.equal(spec.signal, signal)
  assert.equal(spec.stdio.stdin.data, JSON.stringify(payload))
  assert.equal(spec.stdio.stdout, 'pipe')
  assert.equal(spec.env.NODE_OPTIONS, undefined)
  assert.equal(spec.env.DSH_HOME, undefined)
  assert.equal(spec.env.DEEPSEEK_API_KEY, undefined, '模型凭据不能传给 worker')
  assert.equal(spec.env.OPENAI_API_KEY, undefined, '不得转发无关 provider 凭据')
  assert.equal(spec.stdio.control, 'pipe')

  spawned.handle.stdout.emit('data', '{"type":"accepted"}\n')
  await worker.accepted
  spawned.handle.stdout.emit('data', '{"type":"result","result":{"output":[{"type":"text","text":"完成"}],"stopReason":"completed"}}\n')
  spawned.resolveDone({ exitCode: 0, signal: null })
  assert.deepEqual(await worker.result, { output: [{ type: 'text', text: '完成' }], stopReason: 'completed' })
  await worker.dispose()
  assert.deepEqual(spawned.state(), { terminated: false, waited: true })
})

test('node isolation host client rejects a worker that exits before acceptance and reaps it', async () => {
  const spawned = subprocessHandle()
  const client = createNodeIsolationHostClient({
    scriptPath: '/repo/scripts/node-isolation-host.mjs',
    workerPath: '/plugin/dist/node-provider-worker.mjs',
    resolveNode: async () => '/runtime/node',
    openModelBridge,
    subprocess: { spawn() { return spawned.handle } },
  })
  const worker = await client('spawnProviderWorker', { sessionId: 'vwf-node-test', route, context: { agent_cwd: '/workspace' } })
  spawned.resolveDone({ exitCode: 78, signal: null })
  await assert.rejects(worker.accepted, /worker exited before prompt acceptance/)
  await assert.rejects(worker.result, /worker exited before prompt acceptance/)
  await worker.dispose()
  assert.deepEqual(spawned.state(), { terminated: false, waited: true })
})

test('node isolation host client reports a nonzero exit after prompt acceptance', async () => {
  const spawned = subprocessHandle()
  const client = createNodeIsolationHostClient({
    scriptPath: '/repo/scripts/node-isolation-host.mjs',
    workerPath: '/plugin/dist/node-provider-worker.mjs',
    resolveNode: async () => '/runtime/node',
    openModelBridge,
    subprocess: { spawn() { return spawned.handle } },
  })
  const worker = await client('spawnProviderWorker', { sessionId: 'vwf-node-test', route, context: { agent_cwd: '/workspace' } })
  spawned.handle.stdout.emit('data', '{"type":"accepted"}\n')
  await worker.accepted
  spawned.resolveDone({ exitCode: 78, signal: null })
  await assert.rejects(worker.result, /exit 78/)
  await worker.dispose()
  assert.deepEqual(spawned.state(), { terminated: false, waited: true })
})

test('node isolation host client refuses to start when the trusted bridge is missing', async () => {
  let spawned = false
  const client = createNodeIsolationHostClient({
    workerPath: '/plugin/dist/node-provider-worker.mjs',
    resolveNode: async () => '/runtime/node',
    subprocess: { spawn() { spawned = true; throw new Error('must not spawn') } },
  })
  await assert.rejects(
    client('spawnProviderWorker', { sessionId: 'vwf-node-test', route, context: { agent_cwd: '/workspace' } }),
    /隔离节点模型桥不可用/,
  )
  assert.equal(spawned, false, '桥不可用时不得启动 worker 或模型请求')
})

function controlPair() {
  const fromHost = new PassThrough()
  const fromWorker = new PassThrough()
  return [Duplex.from({ readable: fromWorker, writable: fromHost }), createWorkerModelCarrier(Duplex.from({ readable: fromHost, writable: fromWorker }))]
}

test('model bridge refuses foreign authority and attachment IDs, sanitizes quota and detects a missing finish', async (t) => {
  const spawned = subprocessHandle()
  const [control, carrier] = controlPair()
  spawned.handle.control = control
  const calls = []
  const client = createNodeIsolationHostClient({
    workerPath: '/plugin/dist/node-provider-worker.mjs', resolveNode: async () => '/runtime/node',
    subprocess: { spawn: () => spawned.handle },
    async openModelBridge() {
      return { async resolveModel() { return { provider: route.provider, id: route.model, name: route.model, inputModalities: ['image', 'text'] } },
        async *stream(request) {
          calls.push(request)
          if (calls.length === 1) yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'Insufficient quota: fixture-secret' } } }
          else yield { type: 'text-delta', index: 0, text: 'unterminated' }
        } }
    },
  })
  const worker = await client('spawnProviderWorker', { sessionId: 'vwf-node-test', route, context: { agent_cwd: '/workspace' } })
  t.after(async () => { spawned.resolveDone({ exitCode: 78, signal: null }); await worker.dispose() })
  const results = async (op, request) => { const found = []; for await (const item of carrier.call(op, request)) found.push(item); return found }
  const [metadata] = await results('resolve')
  assert.deepEqual(metadata.inputModalities, ['text'])
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'local' }] }]
  await assert.rejects(results('stream', { messages, sessionId: 'host-other-session' }))
  await assert.rejects(results('stream', { messages: [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'host-secret' } }] }] }),
    { failure: { code: 'BRIDGE_CONTENT_UNSUPPORTED', message: '节点模型调用失败（BRIDGE_CONTENT_UNSUPPORTED）' } })
  assert.equal(calls.length, 0)
  const [quota] = await results('stream', { messages, maxTokens: 27 })
  assert.deepEqual(quota.reason.failure, { code: 'QUOTA', message: '节点模型调用失败（QUOTA）', status: 429 })
  assert.equal(calls[0].maxTokens, 27)
  assert.equal(calls[0].sessionId, 'vwf-node-test')
  await assert.rejects(results('stream', { messages }), { failure: { code: 'STREAM_CLOSED', message: '节点模型调用失败（STREAM_CLOSED）' } })
})

test('worker control cancellation reaches upstream but does not cancel a node-scoped lease', async (t) => {
  const spawned = subprocessHandle()
  const [control, carrier] = controlPair()
  spawned.handle.control = control
  let cancelObserved
  const cancelled = new Promise(resolve => { cancelObserved = resolve })
  let disposed = false
  const client = createNodeIsolationHostClient({
    workerPath: '/plugin/dist/node-provider-worker.mjs', resolveNode: async () => '/runtime/node',
    subprocess: { spawn: () => spawned.handle },
    async openModelBridge() {
      return {
        async resolveModel() { return { provider: route.provider, id: route.model, name: route.model } },
        async *stream(_request, signal) {
          signal.addEventListener('abort', cancelObserved, { once: true })
          yield { type: 'text-delta', index: 0, text: 'first' }
          await cancelled
        },
        dispose() { disposed = true },
      }
    },
  })
  const worker = await client('spawnProviderWorker', { sessionId: 'vwf-node-test', route, context: { agent_cwd: '/workspace' } })
  t.after(async () => { spawned.resolveDone({ exitCode: 78, signal: null }); await worker.dispose() })
  const ctl = new AbortController()
  const stream = carrier.call('stream', { messages: [{ role: 'user', content: [{ type: 'text', text: 'local' }] }] }, ctl.signal)
  assert.deepEqual((await stream.next()).value, { type: 'text-delta', index: 0, text: 'first' })
  ctl.abort()
  await assert.rejects(stream.next(), { name: 'AbortError' })
  await cancelled
  const model = []
  for await (const item of carrier.call('resolve')) model.push(item)
  assert.equal(model[0].id, route.model)
  assert.equal(disposed, false)
})

test('A2 宿主绝对路径守卫：POSIX 拒绝盘符路径，Windows 接受完整盘符路径并拒绝盘符相对路径', async () => {
  const mkClient = ({ platform, workerPath, nodePath }) => createNodeIsolationHostClient({
    platform,
    workerPath,
    resolveNode: async () => nodePath,
    subprocess: { spawn: () => subprocessHandle().handle },
    openModelBridge,
  })
  // POSIX 语义：拒绝被 POSIX 视为相对路径的盘符路径（C:\... / C:/...）与相对路径
  for (const bad of ['C:\\node.exe', 'C:/node.exe', 'C:node.exe', 'relative/node']) {
    await assert.rejects(
      mkClient({ platform: 'linux', workerPath: '/w.mjs', nodePath: bad })('spawnProviderWorker', { sessionId: 'vwf-node-a2', route, context: { agent_cwd: '/ws' } }),
      /启动路径无效/,
    )
    await assert.rejects(
      mkClient({ platform: 'darwin', workerPath: bad, nodePath: '/node' })('spawnProviderWorker', { sessionId: 'vwf-node-a2', route, context: { agent_cwd: '/ws' } }),
      /启动路径无效/,
    )
    await assert.rejects(
      mkClient({ platform: 'linux', workerPath: '/w.mjs', nodePath: '/node' })('spawnProviderWorker', { sessionId: 'vwf-node-a2', route, context: { agent_cwd: bad } }),
      /启动路径无效/,
    )
  }
  // Windows 语义：接受完整盘符路径（\ 或 /）与 UNC 路径，拒绝盘符相对路径与相对路径
  for (const [nodePath, workerPath, cwd] of [
    ['C:\\Program Files\\nodejs\\node.exe', 'C:\\repo\\worker.mjs', 'D:\\ws\\run'],
    ['C:/nodejs/node.exe', 'C:/repo/worker.mjs', '\\\\server\\share\\run'],
  ]) {
    const spawned = subprocessHandle()
    const client = createNodeIsolationHostClient({
      platform: 'win32',
      workerPath,
      resolveNode: async () => nodePath,
      subprocess: { spawn: () => spawned.handle },
      openModelBridge,
    })
    const w = await client('spawnProviderWorker', { sessionId: 'vwf-node-a2w', route, context: { agent_cwd: cwd } })
    spawned.resolveDone({ exitCode: 0, signal: null })
    await w.dispose()
  }
  for (const bad of ['C:relative', 'C:dir\\file', 'C:dir/file', 'relative/path', '\\only-backslash', '\\\\onlyhost', '//onlyhost']) {
    await assert.rejects(
      mkClient({ platform: 'win32', workerPath: 'C:\\w.mjs', nodePath: 'C:\\node.exe' })('spawnProviderWorker', { sessionId: 'vwf-node-a2r', route, context: { agent_cwd: bad } }),
      /启动路径无效/,
    )
  }
})
