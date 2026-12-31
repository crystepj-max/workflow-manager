import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { createProviderRoutes } from '../node-provider-routes.mjs'

const require = createRequire(import.meta.url)
const { createRouteRegistry, issueRun, start, clearRun, injectCandidateProof } = require('../node-provider-core.cjs')
const tokenA = 'a'.repeat(64)
const tokenB = 'b'.repeat(64)

function issued(expiresAt = 5000) {
  const common = {
    logicalRunId: 'run-1', workRoot: '/tmp/workspaces', profile: 'researcher',
    nodeCapabilities: null, provider: 'deepseek-official', model: 'deepseek-v4-pro',
    isolationGuarantee: 'enforced',
  }
  return {
    ok: true,
    expiresAt,
    tokens: { nodes: { worker: tokenA }, attribution: { worker: tokenA } },
    routes: [
      { ...common, token: tokenA, nodeId: 'worker', nodeFolderId: 'route-' + tokenA.slice(0, 24), attributionFolderId: 'route-' + tokenA.slice(0, 24) + '-attribution' },
    ],
  }
}

test('node-provider core resolves signed route metadata without exposing the token', () => {
  const registry = createRouteRegistry({ now: () => 1000 })
  registry.registerRun('run-1', issued())
  const base = registry.resolve('vwf-node-isolated:' + tokenA, 'deepseek-v4-pro')
  assert.equal(base.route.nodeId, 'worker')
  assert.equal(base.route.model, 'deepseek-v4-pro')
  assert.equal(Object.hasOwn(base.route, 'token'), false)
  assert.equal(base.kind, 'node')

  const item = registry.resolve('vwf-node-isolated:' + tokenA + ':item:1000', 'deepseek-v4-pro')
  assert.equal(item.kind, 'item')
  assert.equal(item.itemNo, 1000)
  assert.equal(item.folderId, 'route-' + tokenA.slice(0, 24) + '-item-1000')

  const attribution = registry.resolve('vwf-node-isolated:' + tokenA + ':attribution', 'deepseek-v4-pro')
  assert.equal(attribution.kind, 'attribution')
  assert.equal(attribution.folderId, 'route-' + tokenA.slice(0, 24) + '-attribution')
})

test('node-provider core rejects unknown, malformed, wrong-model, and non-isolated routes', () => {
  const registry = createRouteRegistry({ now: () => 1000 })
  registry.registerRun('run-1', issued())
  for (const provider of [
    'deepseek-official',
    'vwf-node-isolated:' + tokenB,
    'vwf-node-isolated:' + tokenA + ':item:1001',
    'vwf-node-isolated:' + tokenA + ':unexpected',
  ]) assert.throws(() => registry.resolve(provider, 'deepseek-v4-pro'), /route rejected/)
  assert.throws(() => registry.resolve('vwf-node-isolated:' + tokenA, 'deepseek-flash'), /route rejected/)
  assert.throws(() => registry.registerRun('other-run', issued()), /not bound to this isolated run/)
})

test('node-provider core expires and clears routes at the run lease boundary', () => {
  let now = 1000
  const registry = createRouteRegistry({ now: () => now })
  registry.registerRun('run-1', issued(2000))
  assert.equal(registry.resolve('vwf-node-isolated:' + tokenA, 'deepseek-v4-pro').kind, 'node')
  now = 2000
  assert.throws(() => registry.resolve('vwf-node-isolated:' + tokenA, 'deepseek-v4-pro'), /route rejected/)
})

test('node-provider core releases expired runtime references and safely repeats prune and clear', () => {
  let now = 1000
  const registry = createRouteRegistry({ now: () => now })
  const runtime = { prepareNode() {}, startWorker() {} }
  registry.registerRun('run-1', issued(2000), runtime)
  const { route } = registry.resolve('vwf-node-isolated:' + tokenA, 'deepseek-v4-pro')
  assert.equal(registry.runtimeFor(route), runtime)

  now = 1999
  registry.pruneExpired()
  assert.equal(registry.runtimeFor(route), runtime, '租约到期前保留 runtime')

  now = 2000
  registry.pruneExpired()
  assert.equal(registry.runtimeFor(route), undefined, '到期清理后不能再取得 runtime')
  assert.equal(registry.clearRun('run-1'), false, 'prune 已清理 run 记录')
  assert.equal(registry.clearRun('run-1'), false, '重复 clear 安全')
  registry.pruneExpired()
  assert.equal(registry.runtimeFor(route), undefined)
  for (const suffix of ['', ':item:1', ':attribution']) {
    assert.throws(() => registry.resolve('vwf-node-isolated:' + tokenA + suffix, 'deepseek-v4-pro'), /route rejected/)
  }

  now = 1000
  assert.throws(() => registry.resolve('vwf-node-isolated:' + tokenA, 'deepseek-v4-pro'), /route rejected/, '时钟回退也不能恢复已删除的路由')
})

test('node-provider core explicitly clears run routes and runtime references', () => {
  const registry = createRouteRegistry({ now: () => 1000 })
  const runtime = { prepareNode() {}, startWorker() {} }
  registry.registerRun('run-1', issued(), runtime)
  const { route } = registry.resolve('vwf-node-isolated:' + tokenA, 'deepseek-v4-pro')
  assert.equal(registry.runtimeFor(route), runtime)
  assert.equal(registry.clearRun('run-1'), true)
  assert.equal(registry.runtimeFor(route), undefined)
  assert.equal(registry.clearRun('run-1'), false)
  assert.throws(() => registry.resolve('vwf-node-isolated:' + tokenA, 'deepseek-v4-pro'), /route rejected/)
})

test('node-provider core clears run routes when the workflow engine rejects synchronously', () => {
  const registry = createRouteRegistry({ now: () => 1000 })
  const routes = issued(5000)
  registry.registerRun('run-1', routes)
  assert.throws(() => registry.startWorkflow({ start() { throw new Error('engine unavailable') } }, {}, 'run-1'), /engine unavailable/)
  assert.throws(() => registry.resolve('vwf-node-isolated:' + tokenA, 'deepseek-v4-pro'), /isolated node route rejected/)
})

test('node-provider core refuses non-mechanical nodes when workspace isolation is unavailable', async () => {
  let called = false
  const dsl = { nodes: [{ id: 'worker', profile: 'researcher' }] }
  await assert.rejects(
    issueRun('run-1', dsl, undefined, null, null, async () => ({}), async () => { called = true }),
    /隔离.*不可用|workspace.*isolation/i,
  )
  await assert.rejects(
    issueRun('run-1', dsl, undefined, { workspace_id: 'ws' }, { guarantee: 'unavailable' }, async () => ({}), async () => { called = true }),
    /隔离.*不可用|workspace.*isolation/i,
  )
  assert.equal(called, false)

  assert.equal(await issueRun('run-mechanical', { nodes: [{ id: 'gate', mechanical: 'preflight' }] }, undefined, null, null, async () => ({}), async () => { called = true }), null)
  assert.equal(called, false, '机械节点不需要模型路由')

  const tokens = await issueRun(
    'run-1', dsl, undefined, { workspace_id: 'ws' }, { guarantee: 'enforced' },
    async () => ({ workspaces: '/tmp/workspaces' }),
    async (command, input) => {
      called = command === 'createProviderRoutes' && input.logical_run_id === 'run-1'
      return issued(Date.now() + 10_000)
    },
  )
  assert.equal(called, true)
  assert.equal(tokens.nodes.worker, tokenA)
  clearRun('run-1')
})

test('node-provider core refuses incomplete route tables instead of allowing direct-provider fallback', async () => {
  const dsl = { nodes: [{ id: 'worker', profile: 'researcher' }] }
  await assert.rejects(
    issueRun(
      'run-incomplete', dsl, undefined, { workspace_id: 'ws' }, { guarantee: 'enforced' },
      async () => ({ workspaces: '/tmp/workspaces' }),
      async () => ({ ok: true, tokens: { nodes: {}, attribution: {} }, routes: [], expiresAt: Date.now() + 10_000 }),
    ),
    /隔离节点路由签发失败：route issue incomplete/,
  )
  await assert.rejects(
    issueRun(
      'run-secret', dsl, undefined, { workspace_id: 'ws' }, { guarantee: 'enforced' },
      async () => ({ workspaces: '/tmp/workspaces' }),
      async () => { throw new Error('provider token=secret-' + tokenA) },
    ),
    (error) => {
      assert.match(error.message, /provider token=\[redacted\]/)
      assert.equal(error.message.includes(tokenA), false, '隔离错误保留原因但必须隐藏令牌')
      return true
    },
  )
})

test('node-provider core starts a configured isolated worker without forwarding the route token', async () => {
  const registry = createRouteRegistry({ now: () => 1000 })
  registry.registerRun('run-1', issued())
  const context = {
    node_id: 'worker', profile: 'researcher', isolation_guarantee: 'enforced',
    candidate_path: '/tmp/candidate', evidence_path: '/tmp/evidence', scratch_path: '/tmp/scratch',
    test_overlay_path: '', agent_cwd: '/tmp/evidence', writable_roots: ['/tmp/evidence', '/tmp/scratch'],
    capabilities: { candidate: { read: true, write: false }, source: { read: true, write: false },
      evidence: { read: true, write: true }, test_overlay: { read: false, write: false } },
  }
  const prompt = [{ type: 'text', text: 'Review the candidate.' }]
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }
  const workerResult = { output: [{ type: 'text', text: 'done' }], structured: { ok: true }, stopReason: 'completed' }
  const observations = []
  let workerPayload
  let disposed = false

  const run = await start({
    prompt,
    signal: new AbortController().signal,
    outputSchema: schema,
    agentOptions: {
      provider: 'vwf-node-isolated:' + tokenA + ':round:0:call:5',
      model: 'deepseek-v4-pro',
      reasoningEffort: 'high',
      apiKey: 'must-not-cross-the-worker-boundary',
    },
  }, {
    routes: registry,
    prepareNode: async (route) => {
      assert.equal(route.nodeId, 'worker')
      return context
    },
    startWorker: async (payload) => {
      workerPayload = payload
      return {
        accepted: Promise.resolve(),
        result: Promise.resolve(workerResult),
        dispose: async () => { disposed = true },
      }
    },
    observeNode(event) { observations.push(event) },
  })

  assert.equal(run.localAgent, undefined)
  assert.equal(run.result instanceof Promise, true)
  assert.equal(run.id, workerPayload.sessionId)
  assert.deepEqual(await run.result, workerResult)
  assert.deepEqual(observations.map(({ nodeId, attempt, outcome }) => ({ nodeId, attempt, outcome })), [
    { nodeId: 'worker', attempt: 5, outcome: 'running' },
    { nodeId: 'worker', attempt: 5, outcome: 'completed' },
  ])
  assert.ok(observations.every(event => event.id === run.id && !('output' in event) && !('prompt' in event)))
  assert.equal(workerPayload.route.provider, 'deepseek-official')
  assert.equal(workerPayload.route.model, 'deepseek-v4-pro')
  assert.equal(Object.hasOwn(workerPayload, 'loopbackPort'), false)
  assert.deepEqual(workerPayload.prompt, prompt)
  assert.deepEqual(workerPayload.outputSchema, schema)
  assert.equal(workerPayload.agentOptions.reasoningEffort, 'high')
  assert.equal(Object.hasOwn(workerPayload.agentOptions, 'apiKey'), false)
  assert.equal(JSON.stringify(workerPayload).includes(tokenA), false)
  assert.deepEqual(workerPayload.context, context)
  await run.dispose()
  assert.equal(disposed, true)
})

test('请求未带推理等级时，路由上的非空字符串会进入运行参数；模型覆盖仍保留该字段，空值不写入', async () => {
  const registry = createRouteRegistry({ now: () => 1000 })
  const saved = issued()
  saved.routes = [{ ...saved.routes[0], reasoningEffort: 'xhigh' }]
  registry.registerRun('run-1', saved)
  let workerPayload
  const context = { node_id: 'worker', profile: 'researcher', isolation_guarantee: 'enforced' }
  const run = await start({
    prompt: [{ type: 'text', text: 'Review.' }],
    agentOptions: { provider: 'vwf-node-isolated:' + tokenA, model: 'deepseek-v4-pro' },
  }, {
    routes: registry,
    prepareNode: async () => context,
    startWorker: async (payload) => {
      workerPayload = payload
      return {
        accepted: Promise.resolve(),
        result: Promise.resolve({ output: [], stopReason: 'completed' }),
        dispose: async () => {},
      }
    },
  })
  assert.equal(workerPayload.agentOptions.reasoningEffort, 'xhigh')
  assert.deepEqual(await run.result, { output: [], stopReason: 'completed' })
  await run.dispose()

  const issuedRoutes = createProviderRoutes({
    logical_run_id: 'run-1',
    work_root: '/tmp/workspaces',
    isolation_guarantee: 'enforced',
    dsl: {
      nodes: [
        { id: 'worker', profile: 'researcher', model: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'xhigh' } },
        { id: 'blank', profile: 'researcher', model: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: '' } },
        { id: 'override-only', profile: 'researcher', model: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } },
      ],
    },
    model_overrides: {
      worker: { provider: 'override-provider', model: 'override-model' },
      'override-only': { provider: 'override-provider', model: 'override-model', reasoningEffort: 'from-override' },
    },
  })
  const worker = issuedRoutes.routes.find((route) => route.nodeId === 'worker')
  const blank = issuedRoutes.routes.find((route) => route.nodeId === 'blank')
  const overrideOnly = issuedRoutes.routes.find((route) => route.nodeId === 'override-only')
  assert.equal(worker.provider, 'override-provider')
  assert.equal(worker.model, 'override-model')
  assert.equal(Object.hasOwn(worker, 'reasoningEffort'), false, '换模型后不携带旧模型的推理等级')
  assert.equal(Object.hasOwn(blank, 'reasoningEffort'), false)
  assert.equal(overrideOnly.reasoningEffort, 'from-override', '换模型时使用这次选择自带的推理等级')
})

test('node-provider core rejects mismatched node context before starting a worker', async () => {
  const registry = createRouteRegistry({ now: () => 1000 })
  registry.registerRun('run-1', issued())
  let started = false
  await assert.rejects(start({
    prompt: [{ type: 'text', text: 'Review.' }],
    agentOptions: { provider: 'vwf-node-isolated:' + tokenA, model: 'deepseek-v4-pro' },
  }, {
    routes: registry,
    prepareNode: async () => ({ node_id: 'other-node', profile: 'researcher', isolation_guarantee: 'enforced' }),
    startWorker: async () => { started = true },
  }), /上下文与签发路由不匹配/)
  assert.equal(started, false)
})

test('隔离 worker 完成后，必须等宿主发布声明产物才返回节点结果', async () => {
  const registry = createRouteRegistry({ now: () => 1000 })
  registry.registerRun('run-1', issued())
  const events = []
  let releasePublish
  const publishDone = new Promise(resolve => { releasePublish = resolve })
  const context = { node_id: 'worker', profile: 'researcher', isolation_guarantee: 'enforced' }
  const run = await start({ prompt: [{ type: 'text', text: '原提示' }], agentOptions: { provider: 'vwf-node-isolated:' + tokenA, model: 'deepseek-v4-pro' } }, {
    routes: registry,
    prepareNode: async () => context,
    preparePrompt: async (_context, prompt) => [...prompt, { type: 'text', text: '宿主产物目录' }],
    publishNodeArtifacts: async (_context, route) => {
      assert.equal(route.nodeId, 'worker')
      events.push('publish-start')
      await publishDone
      events.push('publish-end')
    },
    startWorker: async payload => {
      assert.equal(payload.prompt.at(-1).text, '宿主产物目录')
      return { accepted: Promise.resolve(), result: Promise.resolve({ output: [], stopReason: 'completed' }), dispose: async () => {} }
    },
  })
  let finished = false
  run.result.then(() => { finished = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['publish-start'])
  assert.equal(finished, false)
  releasePublish()
  assert.equal((await run.result).stopReason, 'completed')
  assert.deepEqual(events, ['publish-start', 'publish-end'])
})

test('node-provider core reaps a worker that fails before prompt acceptance', async () => {
  const registry = createRouteRegistry({ now: () => 1000 })
  registry.registerRun('run-1', issued())
  let disposed = false
  await assert.rejects(start({
    prompt: [{ type: 'text', text: 'Review.' }],
    agentOptions: { provider: 'vwf-node-isolated:' + tokenA, model: 'deepseek-v4-pro' },
  }, {
    routes: registry,
    prepareNode: async () => ({ node_id: 'worker', profile: 'researcher', isolation_guarantee: 'enforced' }),
    startWorker: async () => ({
      accepted: Promise.reject(new Error('handshake failed')),
      result: new Promise(() => {}),
      dispose: async () => { disposed = true },
    }),
  }), /未能确认 prompt 入队/)
  assert.equal(disposed, true)
})

test('node-provider core maps post-acceptance worker failure to an error result', async () => {
  const registry = createRouteRegistry({ now: () => 1000 })
  registry.registerRun('run-1', issued())
  const run = await start({
    prompt: [{ type: 'text', text: 'Review.' }],
    signal: new AbortController().signal,
    agentOptions: { provider: 'vwf-node-isolated:' + tokenA, model: 'deepseek-v4-pro' },
  }, {
    routes: registry,
    prepareNode: async () => ({ node_id: 'worker', profile: 'researcher', isolation_guarantee: 'enforced' }),
    startWorker: async () => ({
      accepted: Promise.resolve(),
      result: Promise.reject(new Error('transport token=secret-' + tokenA)),
      dispose: async () => {},
    }),
  })
  assert.deepEqual(await run.result, { output: [], diagnostic: 'transport token=[redacted]', stopReason: 'error' })
})

test('#400 宿主机械注入候选证明：candidate_sha256 存在时追加提示，缺失时 fail closed 不注入', () => {
  const prompt = [{ type: 'text', text: 'Review the candidate.' }]
  const sha = 'a'.repeat(64)
  const injected = injectCandidateProof(prompt, sha)
  assert.equal(injected.length, 2)
  assert.equal(injected[0], prompt[0], '原提示片段保留')
  assert.ok(injected[1].text.includes('candidate_sha256 = ' + sha), '提示携带宿主机械捕获的候选摘要')
  assert.ok(injected[1].text.includes('禁止自行编造'), '提示明确禁止模型自报/编造候选摘要')

  // 捕获失败（未注入）：提示原样返回，不注入虚假证明（fail closed，由 claimError 拒绝）
  assert.deepEqual(injectCandidateProof(prompt, undefined), prompt)
  assert.deepEqual(injectCandidateProof(prompt, ''), prompt)
  assert.deepEqual(injectCandidateProof(prompt, null), prompt)
})

test('A2 宿主绝对路径守卫（routes + issueRun）：POSIX 拒绝盘符路径，Windows 接受完整盘符路径并拒绝盘符相对路径', async () => {
  const dsl = { nodes: [{ id: 'worker', profile: 'researcher', model: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } }] }
  // createProviderRoutes
  for (const bad of ['C:\\workspaces', 'C:/workspaces', 'C:workspaces', 'relative/ws']) {
    assert.throws(() => createProviderRoutes({ logical_run_id: 'r1', work_root: bad, isolation_guarantee: 'enforced', dsl }, { platform: 'linux' }), /work_root must be absolute/)
  }
  assert.equal(createProviderRoutes({ logical_run_id: 'r1', work_root: '/tmp/workspaces', isolation_guarantee: 'enforced', dsl }, { platform: 'linux' }).ok, true)
  for (const good of ['C:\\workspaces', 'C:/workspaces', '\\\\srv\\share\\workspaces', '//srv/share/workspaces']) {
    assert.equal(createProviderRoutes({ logical_run_id: 'r1', work_root: good, isolation_guarantee: 'enforced', dsl }, { platform: 'win32' }).ok, true)
  }
  for (const bad of ['C:workspaces', 'C:foo\\bar', 'C:foo/bar', 'relative/ws', '\\root-only', '\\\\onlyhost', '//onlyhost']) {
    assert.throws(() => createProviderRoutes({ logical_run_id: 'r1', work_root: bad, isolation_guarantee: 'enforced', dsl }, { platform: 'win32' }), /work_root must be absolute/)
  }

  // issueRun
  const ws = { workspace_id: 'ws-1' }
  const iso = { guarantee: 'enforced' }
  for (const bad of ['C:\\workspaces', 'C:/workspaces', 'relative/ws']) {
    await assert.rejects(
      issueRun('run-a2-posix', dsl, null, ws, iso, async () => ({ workspaces: bad }), async () => ({ ok: true }), null, { platform: 'linux' }),
      /workspace root unavailable/,
    )
  }
  for (const bad of ['C:workspaces', 'C:ws/sub', 'relative/ws', '\\\\onlyhost', '//onlyhost']) {
    await assert.rejects(
      issueRun('run-a2-win-bad', dsl, null, ws, iso, async () => ({ workspaces: bad }), async () => ({ ok: true }), null, { platform: 'win32' }),
      /workspace root unavailable/,
    )
  }
  const okTokens = await issueRun(
    'run-a2-win-ok', dsl, null, ws, iso,
    async () => ({ workspaces: 'C:\\workspaces' }),
    async (_cmd, input) => createProviderRoutes(input, { platform: 'win32' }),
    null,
    { platform: 'win32' },
  )
  assert.ok(okTokens.nodes.worker)
  clearRun('run-a2-win-ok')
})
