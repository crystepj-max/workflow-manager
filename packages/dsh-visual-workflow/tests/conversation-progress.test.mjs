import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DSH_HOME, makeFs } from './helpers/fake-services.mjs'
import { loadHost, loadStaticHost } from './helpers/load-host.mjs'

const logical = (id, owner, runId) => ({
  logical_run_id: id, title: '工作流', task_id: id,
  lifecycle: { state: 'RUNNING' },
  segments: [{ index: 1, run_id: runId, active: true }],
  snapshots: [{ revision: 1, config: { execution_session_id: owner }, workflow: { dsl: { nodes: [
    { id: 'dev', label: '实施' }, { id: 'review', label: '审核' },
  ] } } }],
})

const seed = () => makeFs({
  [DSH_HOME + '/visual-workflow/logical-runs/owned.json']: JSON.stringify(logical('owned', 'main', 'segment')),
  [DSH_HOME + '/visual-workflow/logical-runs/not-mine.json']: JSON.stringify(logical('not-mine', 'other', 'another')),
  [DSH_HOME + '/visual-workflow/runs/segment.json']: JSON.stringify({
    id: 'segment', status: 'running',
    agents: [{ seq: 1, nodeId: 'dev', childId: 'child', outcome: 'running' }],
    nodeSessions: [{ id: 'vwf-node-abc', nodeId: 'review', attempt: 8, outcome: 'completed', executionRecord: true, safeSummary: '审核完成的摘要' }],
  }),
})
const subagents = { async listChildren(sessionId) {
  return sessionId === 'main' ? [{ id: 'child', mode: 'one-shot' }, { id: 'vwf-node-abc', mode: 'external' }] : []
} }

const request = (handler, payload, peer) => new Promise(resolve => {
  const req = new EventEmitter()
  req.method = 'POST'
  let status
  handler(req, {
    writeHead(value) { status = value },
    end(text) { resolve({ status, result: text && JSON.parse(text).result }) },
  }, peer)
  req.emit('data', JSON.stringify({ method: 'vwf.conversation.runs', payload }))
  req.emit('end')
})

test('会话进度从宿主回载，匹配当前会话、实时事件与原生子会话目录', async () => {
  const { handlers, events } = loadHost({ fs: seed(), subagents })
  const get = sessionId => handlers.get('vwf.conversation.runs')({ sessionId })
  assert.deepEqual((await get('main')).runs.map(x => x.id), ['owned'])
  assert.deepEqual((await get('other')).runs.map(x => x.id), ['not-mine'])
  assert.deepEqual(await get('random'), { runs: [] })
  assert.deepEqual(await get('child'), { runs: [], parentSessionId: 'main' })
  const run = { id: 'segment' }
  events.get('workflow/log')(run, '[vwf-attempt]' + JSON.stringify({ a: 's', k: 8, n: 'review', t: 'call', q: '不应进入状态索引' }))
  const [dev, review] = (await get('main')).runs[0].nodes
  assert.deepEqual(dev.attempts[0].target, { kind: 'session', sessionId: 'child', parentSessionId: 'main', mode: 'unknown' })
  assert.equal(review.attempts.length, 1, '控制器尝试与隔离执行共用真实调用键')
  assert.deepEqual(review.attempts[0].target, { kind: 'record', recordKind: 'isolated' })
  assert.equal(review.attempts[0].detail, undefined, '动态通道不回传节点摘要')
  events.get('workflow/log')(run, '[vwf-attempt]' + JSON.stringify({ a: 'e', k: 8, n: 'review', t: 'call', s: 'failed' }))
  assert.equal((await get('main')).runs[0].nodes[1].status, 'failed', '节点结果失败优先于工作进程结束')
  const { state } = await handlers.get('vwf.state')({ runId: 'segment' })
  assert.equal(state.nodeSessions, undefined)
  assert.equal(state.agents[0].childId, undefined)
})

test('正式 HTTP 通道只向宿主所有者返回节点摘要', async () => {
  const { registered } = loadStaticHost({ fs: seed(), subagents })
  const { handler } = registered[0].route
  const owner = await request(handler, { sessionId: 'main' }, { principal: { kind: 'owner' } })
  assert.equal(owner.status, 200)
  assert.equal(owner.result.runs[0].nodes[1].attempts[0].detail, '审核完成的摘要')
  const guest = await request(handler, { sessionId: 'main' }, { principal: { kind: 'guest' } })
  assert.equal(guest.status, 403)
  const noPeer = await request(handler, { sessionId: 'main' })
  assert.doesNotMatch(JSON.stringify(noPeer), /审核完成的摘要/)
})
