// 审查 R1 A2/B 回归：node-model-policy 探针错误归一与状态分类
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const policyPath = join(here, '..', 'node-model-policy.cjs')

function makePolicy(probeWorker) {
  const mod = require(policyPath)
  return mod.create({ readPolicy: async () => null, findSubagent: () => undefined, probeWorker })
}

const fakeLlm = {
  listProviders: () => [{ id: 'p' }],
  listConfigurableProviders: () => [{ provider: 'p', settingsNs: 'llm-pi-ai' }],
  listModels: async () => [{ id: 'm' }],
}

test('A2：worker 启动抛普通 Error → 该绑定 MODEL_BRIDGE_UNAVAILABLE，探测不崩', async () => {
  const policy = makePolicy(async () => { throw new Error('节点模型桥缺少受信控制管道') })
  const r = await policy.probeBindings(fakeLlm, [{ key: 'p\u0000m', provider: 'p', model: 'm', nodes: ['a'] }])
  assert.equal(r.ok, false)
  assert.equal(r.results[0].code, 'MODEL_BRIDGE_UNAVAILABLE')
  assert.equal(r.results[0].status, 'isolation_unavailable')
  assert.doesNotMatch(r.results[0].message, /errMsg/i)
})

test('B：worker 顶层 status 403 + AUTH → permission_denied（非 auth_failed）', async () => {
  const policy = makePolicy(async () => ({ ok: true, result: { stopReason: 'error', code: 'AUTH', diagnostic: '节点模型调用失败（AUTH）', status: 403 } }))
  const r = await policy.probeBindings(fakeLlm, [{ key: 'p\u0000m', provider: 'p', model: 'm', nodes: ['a'] }])
  assert.equal(r.results[0].status, 'permission_denied', JSON.stringify(r.results[0]))
})
