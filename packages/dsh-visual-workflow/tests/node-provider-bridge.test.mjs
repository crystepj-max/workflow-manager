import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { Duplex, PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'
import { buildIsolatedNodeProfilePatch } from '../src/node-provider-worker.mjs'
import { createNodeModelLoopback } from '../src/node-provider-loopback-proxy.mjs'
import { createWorkerModelCarrier } from '../src/node-provider-bridge-protocol.mjs'
import { extractStructuredOutput } from '../src/structured-output.mjs'

const require = createRequire(import.meta.url)
const { createNodeIsolationHostClient } = require('../../../scripts/node-isolation-host-client.cjs')
const modulePath = name => fileURLToPath(new URL(`../src/${name}`, import.meta.url))

test('真实 SDK 以宿主订阅模型桥启动，结构化工具与模型控制参数无需 API key', { timeout: 30000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'vwf-host-bridge-sdk-'))
  let sdk, modelPort, owned
  t.after(async () => {
    try { await sdk?.close() } finally {
      try { await modelPort?.close(); await owned?.dispose() }
      finally { rmSync(root, { force: true, recursive: true }) }
    }
  })
  const dshHome = join(root, 'dsh-home')
  mkdirSync(dshHome)
  const evidence = join(root, 'evidence.txt')
  writeFileSync(evidence, 'bridge fixture – tool result')
  const sessionId = 'vwf-node-bridge-test'
  const route = { isolationGuarantee: 'enforced', logicalRunId: 'bridge-test', nodeId: 'review', profile: 'review', provider: 'fixture-subscription', model: 'fixture-model' }
  const outputSchema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }
  const payload = {
    sessionId, route, outputSchema,
    context: { node_id: route.nodeId, profile: route.profile, isolation_guarantee: 'enforced', agent_cwd: root, scratch_path: root, writable_roots: [root], capabilities: {} },
    prompt: [{ type: 'text', text: 'Call structured_output with {"ok":true}.' }],
  }
  const hostToWorker = new PassThrough()
  const workerToHost = new PassThrough()
  const hostControl = Duplex.from({ readable: workerToHost, writable: hostToWorker })
  const carrier = createWorkerModelCarrier(Duplex.from({ readable: hostToWorker, writable: workerToHost }))
  const stdout = new PassThrough()
  let finishWorker
  const done = new Promise(resolve => { finishWorker = resolve })
  const observed = []
  let disposed = false
  const client = createNodeIsolationHostClient({
    workerPath: '/fixture/worker', resolveNode: async () => process.execPath,
    subprocess: { spawn() { return { stdout, control: hostControl, done, terminate() { finishWorker({ exitCode: 78 }) }, async waitForExit() { return true } } } },
    async openModelBridge() {
      return {
        async resolveModel() {
          return { provider: route.provider, id: route.model, name: route.model,
            reasoning: { efforts: [{ id: 'high', name: 'High' }] } }
        },
        async *stream(request, signal) {
          observed.push({ request, signal })
          const first = observed.length === 1
          const block = first
            ? { type: 'tool-call', id: 'read-1', name: 'read', arguments: JSON.stringify({ file_path: evidence }) }
            : { type: 'tool-call', id: 'structured-1', name: 'structured_output', arguments: '{"ok":true}' }
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
          yield { type: 'block-end', index: 0, block }
          yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 4 } }
          yield { type: 'finish', reason: { kind: 'tool-calls' }, replayState: { response: { opaque: 'never enters SDK' } } }
        },
        dispose() { disposed = true },
      }
    },
  })
  owned = await client('spawnProviderWorker', payload)
  modelPort = await createNodeModelLoopback(route, carrier)
  const patch = join(root, 'isolated.yml')
  writeFileSync(patch, buildIsolatedNodeProfilePatch(payload, modulePath('structured-output.mjs'), { ...modelPort, modulePath: modulePath('node-provider-bridge-adapter.mjs') }))
  // 本测试跑真实固定版本 SDK 和生产 adapter 补丁；Seatbelt 进程继承由独立 shell 测试覆盖。
  sdk = new DeepSeekHarness({
    dshHome, processCwd: root, cwd: root, profile: 'sdk', patches: [patch],
    provider: route.provider, model: route.model, reasoningEffort: 'high', maxTokens: 73,
    initializeTimeoutMs: 25000,
    env: { DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '' },
  })
  let accepted = false
  const run = await sdk.session(sessionId).run(payload.prompt, { onNotification() {
    if (!accepted) stdout.write('{"type":"accepted"}\n')
    accepted = true
  } })
  await owned.accepted
  assert.deepEqual(extractStructuredOutput(run.events, outputSchema), { ok: true })
  assert.ok(!JSON.stringify(run.events).includes('never enters SDK'))
  assert.equal(observed.length, 2, 'SDK 执行一次普通工具并回喂后再次访问同一模型')
  assert.equal(observed[0].request.reasoningEffort, 'high')
  assert.equal(observed[0].request.maxTokens, 73)
  assert.equal(observed[0].request.sessionId, sessionId)
  assert.ok(observed[0].request.tools.some(tool => tool.name === 'structured_output'))
  assert.ok(observed[1].request.messages.some(message => message.role === 'tool' && message.toolCallId === 'read-1'
    && JSON.stringify(message.content).includes('bridge fixture – tool result')))
  assert.ok(observed[1].request.messages.some(message => message.role === 'assistant' && message.source.replayState?.response?.opaque === 'never enters SDK'),
    'adapter 专用回放状态只经本次调用的宿主内存恢复')
  assert.equal(observed[0].signal.aborted, false, '正常模型流终态不得误取消该调用')
  stdout.write('{"type":"result","result":{"output":[],"stopReason":"completed"}}\n')
  finishWorker({ exitCode: 0, signal: null })
  assert.equal((await owned.result).stopReason, 'completed')
  assert.equal(disposed, true)
})
