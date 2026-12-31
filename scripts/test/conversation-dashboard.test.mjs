import assert from 'node:assert/strict'
import { test } from 'node:test'
import projection from '../dashboard-projection.cjs'

const { conversationRunsOf, logicalRunPayload, logicalRunFromDisk } = projection
const nodes = [
  { id: 'preflight', label: '资格检查', mechanical: 'construction-preflight' },
  { id: 'fan', label: '并行调研' },
  { id: 'verify', label: '审核' },
  { id: 'close', label: '收口' },
]

function logical({ id = 'logical-1', owner = 'owner-1', state = 'RUNNING', segments = [], attempts = [], ...other } = {}) {
  return {
    logical_run_id: id, title: '冻结工作流', task_id: 'work-item', updated_at: 20,
    lifecycle: { state, reason: null }, segments, node_attempts: attempts,
    snapshots: [{ revision: 1, workflow: { dsl: { nodes } }, config: { execution_session_id: owner, requirement: 'PRIVATE_PROMPT' } }],
    ...other,
  }
}

const segment = (index, run_id, active = false) => ({ index, run_id, active })
const from = (records) => id => records[id]

test('并发子项重试保留各次实际执行，只将控制器条目归并到最后一次实际执行', () => {
  const run = logical({ segments: [segment(1, 'stage', true)] })
  const view = conversationRunsOf([run], from({ stage: {
    nodeProgress: [{ nodeId: 'fan', attempt: 1, itemNo: 1, kind: 'item', status: 'completed', at: 3 }],
    nodeSessions: [
      { id: 'worker-1', nodeId: 'fan', attempt: 1, itemNo: 1, startedAt: 1, outcome: 'failed', executionRecord: true },
      { id: 'worker-2', nodeId: 'fan', attempt: 1, itemNo: 1, startedAt: 2, outcome: 'completed', executionRecord: true },
    ],
  } }), 'owner-1')
  assert.deepEqual(view.runs[0].nodes[1].attempts.map(a => [a.status, a.target.recordKind]), [
    ['failed', 'isolated'], ['completed', 'isolated'],
  ])
})

test('只出现当前会话发起的运行；归属取冻结 Rev1 且可重启回读，不以活动快照或段发起人代替', () => {
  const rev2 = { revision: 2, active: true, config: { execution_session_id: 'other' }, workflow: { dsl: { nodes: [{ id: 'mutable' }] } } }
  const run = logical({ segments: [{ ...segment(1, 'segment-1', true), initiator: { execution_session_id: 'other' } }] })
  run.snapshots.push(rev2)
  const persisted = logicalRunFromDisk(JSON.parse(JSON.stringify(logicalRunPayload(run))))
  const old = logical({ id: 'b', snapshots: [rev2] })
  const contested = logical({ id: 'c', snapshots: [run.snapshots[0], run.snapshots[0]] })
  const newer = logical({ id: 'newer', updated_at: 30 })
  const bad = logical({ id: 'bad', owner: 'other', segments: [{}], snapshots: [null] })
  const view = conversationRunsOf(new Map([['a', persisted], ['b', old], ['c', contested], ['d', newer], ['e', bad]]), null, 'owner-1')
  assert.deepEqual(view.runs.map(item => item.id), ['newer', 'logical-1'])
  assert.deepEqual(view.runs[1].nodes.map(item => item.id), nodes.map(node => node.id))
  assert.deepEqual(conversationRunsOf([run, old, contested], null, 'other'), { runs: [] })
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE_PROMPT|requirement|workspace/)
})

test('只给核验过的本地子会话建入口；旧 label 不用于推断节点，机械节点不链接会话', () => {
  const run = logical({ segments: [segment(1, 'segment-1', true)] })
  const getRun = from({ 'segment-1': { agents: [
    { seq: 2, childId: 'known-unmapped', label: '审核', outcome: 'running' },
    { seq: 3, nodeId: 'verify', childId: 'native-child', childMode: 'continuable', parentSessionId: 'actual-parent', label: 'PRIVATE_PROMPT', outcome: 'running' },
    { seq: 4, nodeId: 'verify', childId: 'different', childMode: 'one-shot', outcome: 'running' },
    { seq: 5, nodeId: 'missing', childId: 'outside', outcome: 'running' },
    { seq: 6, nodeId: 'preflight', childId: 'incorrect-mechanical', outcome: 'running' },
  ] } })
  const open = (child, owner) => child === 'native-child' && owner === 'owner-1'
  const [verify] = conversationRunsOf([run], getRun, 'owner-1', open).runs[0].nodes.filter(n => n.id === 'verify')
  assert.equal(verify.status, 'running')
  assert.deepEqual(verify.attempts.map(a => a.target), [
    { kind: 'session', sessionId: 'native-child', parentSessionId: 'actual-parent', mode: 'continuable' }, null,
  ])
  assert.doesNotMatch(JSON.stringify(verify), /PRIVATE_PROMPT|different/)
  assert.deepEqual(conversationRunsOf([run], getRun, 'native-child', open), { runs: [], parentSessionId: 'owner-1' })
  assert.deepEqual(conversationRunsOf([run], getRun, 'different', open), { runs: [] })
  assert.deepEqual(conversationRunsOf([run], getRun, 'known-unmapped', open), { runs: [] })
  assert.deepEqual(conversationRunsOf([run], getRun, 'known-unmapped', id => id === 'known-unmapped'), { runs: [], parentSessionId: 'owner-1' })
  assert.deepEqual(conversationRunsOf([run], getRun, 'owner-1', () => true).runs[0].nodes[0].attempts, [])
  assert.equal(conversationRunsOf([run], getRun, 'owner-1', () => { throw Error('read failed') }).runs[0].nodes[2].attempts[0].target, null)
  assert.deepEqual(conversationRunsOf([run], getRun, 'native-child', () => Promise.resolve(true)), { runs: [] })
})

test('并发隔离记录按精确身份合并，未拿到摘要仍显示真实进度，绝不当作宿主子会话', () => {
  const run = logical({ segments: [segment(1, 'segment-1', true)] })
  const stage = {
    agents: [
      { seq: 1, nodeId: 'fan', itemNo: 1, childId: 'vwf-node-1', outcome: 'running' },
      { seq: 2, nodeId: 'fan', itemNo: 2, childId: 'vwf-node-2', outcome: 'running' },
    ],
    nodeSessions: [
      { id: 'vwf-node-2', nodeId: 'fan', itemNo: 2, outcome: 'completed', startedAt: 2, executionRecord: true, safeSummary: '完成核对 token=raw-token，详见 /Users/private/stuff。' },
      { id: 'vwf-node-1', nodeId: 'fan', itemNo: 1, outcome: 'running', startedAt: 1, executionRecord: true, summary: 'UNTRUSTED' },
    ],
  }
  const getRun = from({ 'segment-1': stage })
  const [fan] = conversationRunsOf([run], getRun, 'owner-1', () => assert.fail('隔离记录不得送去会话核验')).runs[0].nodes.filter(n => n.id === 'fan')
  assert.equal(fan.status, 'running')
  assert.deepEqual(fan.attempts.map(a => [a.label, a.status, a.target.kind]), [
    ['并行调研 #1', 'running', 'record'], ['并行调研 #2', 'completed', 'record'],
  ])
  assert.deepEqual(fan.attempts.map(a => a.target.recordKind), ['isolated', 'isolated'])
  assert.equal(fan.attempts[0].detail, undefined)
  assert.doesNotMatch(JSON.stringify(fan), /vwf-node-/)
  assert.match(fan.attempts[1].detail, /完成核对/)
  assert.doesNotMatch(fan.attempts[1].detail, /raw-token|\/Users/)
  assert.deepEqual(conversationRunsOf([run], getRun, 'vwf-node-1', () => true), { runs: [] })
  stage.nodeSessions[1].outcome = 'completed'
  assert.equal(conversationRunsOf([run], getRun, 'owner-1').runs[0].nodes[1].status, 'unknown', '未收到归约前，子项完成不等于整个节点完成')
  stage.nodeSessions[0].outcome = 'failed'
  assert.equal(conversationRunsOf([run], getRun, 'owner-1').runs[0].nodes[1].status, 'unknown', '单项失败也不能决定整体，需等待 fanout 归约策略')
  stage.nodeProgress = [{ nodeId: 'fan', status: 'completed', kind: 'logical', attempt: 3, at: 3 }]
  const reducedFan = conversationRunsOf([run], getRun, 'owner-1').runs[0].nodes[1]
  assert.equal(reducedFan.status, 'completed')
  assert.equal(reducedFan.attempts.at(-1).target, null, '纯编排归约不提供空记录入口')
})

test('续跑保留旧尝试、中断不冒充运行中，最新人工等待不投影决定内容或原始节点结果', () => {
  const run = logical({ state: 'WAITING_HUMAN', segments: [segment(2, 'resume'), segment(1, 'first')], attempts: [
    { node: 'verify', segment: 1, attempt_id: 'a1k1', kind: 'call', status: 'failed' },
    { node: 'verify', segment: 2, attempt_id: 'a2k1', kind: 'call', status: 'completed' },
  ], construction_preflight: { result: { summary: '检查通过', workspace_capability: 'SECRET' } } })
  const first = { nodeProgress: [
    { nodeId: 'fan', status: 'running', kind: 'item', attempt: 2, itemNo: 1, at: 2 },
    { nodeId: 'verify', status: 'running', kind: 'call', attempt: 1, at: 1 },
  ] }
  const resume = { node: 'verify', nodeProgress: [
    { nodeId: 'verify', status: 'running', kind: 'call', attempt: 1, at: 2 },
  ], results: { verify: { verdict_reason: '可信的待核验摘要', prompt: 'SECRET', resultRaw: 'SECRET' } }, decision_package: { evidence: 'SECRET' } }
  const out = conversationRunsOf([run], from({ first, resume }), 'owner-1')
  const [mech, fan, verify, close] = out.runs[0].nodes
  assert.equal(out.runs[0].status, 'WAITING_HUMAN')
  assert.equal(mech.status, 'completed')
  assert.deepEqual(mech.attempts[0].target, { kind: 'record', recordKind: 'summary' })
  assert.equal(fan.status, 'interrupted')
  assert.equal(verify.status, 'waiting_human')
  assert.deepEqual(verify.attempts.map(a => [a.id, a.status, a.detail]), [
    ['1:a1k1', 'failed', undefined], ['2:a2k1', 'completed', '可信的待核验摘要'],
  ])
  assert.deepEqual(verify.attempts.map(a => a.target), [null, { kind: 'record', recordKind: 'summary' }])
  assert.equal(close.status, 'pending')
  assert.doesNotMatch(JSON.stringify(out), /SECRET|decision_package/)
})

test('旧段已淘汰或损坏时仍投影逻辑尝试和冻结节点，不因扫描失败屏蔽后续记录', () => {
  const run = logical({ state: 'COMPLETED', segments: [segment(1, 'gone'), segment(2, 'bad')], attempts: [
    { node: 'preflight', segment: 1, attempt_id: 'a1k1', kind: 'mechanical', status: 'completed' },
  ] })
  const [out] = conversationRunsOf([null, {}, logical({ id: 'bad', snapshots: 'not-a-list' }), run], id => {
    if (id === 'bad') throw Error('broken storage')
    return null
  }, 'owner-1').runs
  assert.equal(out.nodes[0].status, 'completed')
  assert.equal(out.nodes[0].attempts[0].target, null)
  assert.equal(out.nodes[1].status, 'pending')
})

test('隔离记录以可信尝试键合并但不覆盖编排失败，未通过摘要门的控制节点无入口', () => {
  const run = logical({ state: 'WAITING_HUMAN', segments: [segment(1, 'segment')], attempts: [
    { node: 'verify', segment: 1, attempt_id: 'a1k1', kind: 'call', status: 'failed' },
    { node: 'close', segment: 1, attempt_id: 'a1k2', kind: 'logical', status: 'completed' },
  ] })
  const getRun = from({ segment: {
    node: 'close', decision_package: { summary: '不可展示的决定内容' },
    nodeSessions: [{ id: 'vwf-node-k1', nodeId: 'verify', attempt: 1, executionRecord: true, outcome: 'completed' }],
  } })
  const [, , verify, close] = conversationRunsOf([run], getRun, 'owner-1').runs[0].nodes
  assert.equal(verify.attempts.length, 1)
  assert.equal(verify.attempts[0].status, 'failed')
  assert.deepEqual(verify.attempts[0].target, { kind: 'record', recordKind: 'isolated' })
  assert.equal(close.status, 'waiting_human')
  assert.equal(close.attempts[0].target, null)
  assert.equal(close.attempts[0].detail, undefined)
})
