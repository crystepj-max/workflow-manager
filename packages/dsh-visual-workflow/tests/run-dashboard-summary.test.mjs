// #75 S-4：运行看板只读摘要投影与行展示格式化纯函数单测
// 覆盖设计 T-S4 的宿主可判定负向项：预算缺失 ≠ 0、不跨段累加、旧检查点不覆盖、
// 快照 0/多 active 不取最大、Outcome 排序稳定且排除无效时间、无事件不用
// updated_at 伪造、旧记录全 null、输入不可变；以及客户端 Lifecycle/事件/预算映射。
// WFM-465：运行中当前节点（phase 有值但节点为空）、暂停额度可信/缺失/降级与多段歧义。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

const here = dirname(fileURLToPath(import.meta.url))
const { dashboardProjectionOf, reworkSummaryOf, logicalSummaryOf } = require(join(here, '../../../scripts/dashboard-projection.cjs'))
const { extractCheckpointFromLogs } = require(join(here, '../../../scripts/state-recovery-core.cjs'))
assert.equal(typeof dashboardProjectionOf, 'function', '内核导出 dashboardProjectionOf 纯函数')
assert.equal(typeof reworkSummaryOf, 'function', '内核导出 reworkSummaryOf 纯函数')
assert.equal(typeof extractCheckpointFromLogs, 'function', '检查点归一化内核可核对')

const deep = (x) => JSON.parse(JSON.stringify(x))
const field = (plan, key) => plan.summary_fields.find(([k]) => k === key)?.[1]

const lrBase = () => ({
  logical_run_id: 't1',
  lifecycle: { state: 'RUNNING', reason: null },
  terminal: false,
  completion: null,
  segments: [{ index: 1, run_id: 'run-1', active: true }],
  snapshots: [{ revision: 1, active: true }],
  node_attempts: [],
  business_outcomes: {},
  control_events: [],
  pause_resume: null,
})

test('完整投影：活跃段预算 / 唯一 active 快照 / 最近结果 / 最近事件', () => {
  const lr = lrBase()
  lr.business_outcomes = {
    evaluate: { outcome: 'OPTIMIZE', path: '$.route', segment: 1, snapshot_revision: 1, at: 1000 },
    closeout: { outcome: 'PASS', path: '$.verdict', segment: 1, snapshot_revision: 1, at: 2000 },
  }
  lr.control_events = [{ type: 'paused', at: 1500 }, { type: 'guidance', at: 2500 }]
  const run = { budgetUsed: 1, maxRounds: 3 }
  const plan = dashboardProjectionOf(lr, (rid) => (rid === 'run-1' ? run : null))
  assert.equal(plan.lifecycle, 'RUNNING')
  assert.equal(plan.snapshot_revision, 1)
  assert.deepEqual(plan.budget_used, 1)
  assert.deepEqual(plan.budget_limit, 3)
  assert.deepEqual(plan.last_outcome, { node: 'closeout', outcome: 'PASS', at: 2000 })
  assert.deepEqual(plan.last_event, { source: 'control', type: 'guidance', at: 2500 })
})

test('多活跃段属异常记录：预算保守降级为 null（不取最大 index 猜测）', () => {
  const lr = lrBase()
  lr.segments = [
    { index: 1, run_id: 'run-1', active: true },
    { index: 2, run_id: 'run-2', active: true },
  ]
  const runs = { 'run-1': { budgetUsed: 2, maxRounds: 3 }, 'run-2': { budgetUsed: 0, maxRounds: 3 } }
  const plan = dashboardProjectionOf(lr, (rid) => runs[rid])
  assert.equal(plan.budget_used, null)
  assert.equal(plan.budget_limit, null)
  // 快照与生命周期判定不受影响
  assert.equal(plan.lifecycle, 'RUNNING')
})

test('T-S4-04 跨段：预算取活跃段最新值，不跨段累加；快照取唯一 active', () => {
  const lr = lrBase()
  lr.segments = [
    { index: 1, run_id: 'run-1', active: false },
    { index: 2, run_id: 'run-2', active: true },
  ]
  lr.snapshots = [{ revision: 1, active: false }, { revision: 2, active: true }]
  const runs = { 'run-1': { budgetUsed: 2, maxRounds: 3 }, 'run-2': { budgetUsed: 2, maxRounds: 3 } }
  const plan = dashboardProjectionOf(lr, (rid) => runs[rid])
  assert.deepEqual(plan.budget_used, 2)
  assert.deepEqual(plan.budget_limit, 3)
  assert.equal(plan.snapshot_revision, 2)
})

test('T-S4-08/T-S4-09 预算缺失 ≠ 0：字段缺失为 null，旧检查点不参与', () => {
  const lr = lrBase()
  lr.pause_resume = { budgetUsed: 2, maxRounds: 3 }
  const plan = dashboardProjectionOf(lr, () => ({}))
  assert.equal(plan.budget_used, null, '引擎记录无字段 → null，不转 0')
  assert.equal(plan.budget_limit, null)
  assert.ok(!('budget' in plan) || plan.budget_used !== plan.pause_resume, '恢复检查点不进入投影')
})

test('T-S4-09 反例：新段预算缺失时不得继承旧段数值', () => {
  const lr = lrBase()
  lr.segments = [
    { index: 1, run_id: 'run-1', active: false },
    { index: 2, run_id: 'run-2', active: true },
  ]
  const runs = { 'run-1': { budgetUsed: 2, maxRounds: 3 }, 'run-2': {} }
  const plan = dashboardProjectionOf(lr, (rid) => runs[rid])
  assert.equal(plan.budget_used, null)
  assert.equal(plan.budget_limit, null)
})

test('T-S4-10 快照 0 个或多个 active：不任意取最大 revision', () => {
  const lr0 = lrBase()
  lr0.snapshots = []
  assert.equal(dashboardProjectionOf(lr0, () => ({})).snapshot_revision, null)
  const lr2 = lrBase()
  lr2.snapshots = [{ revision: 1, active: true }, { revision: 3, active: true }]
  assert.equal(dashboardProjectionOf(lr2, () => ({})).snapshot_revision, null)
})

test('T-S4-11 Outcome 排序：at 降序、无效时间排除、同刻按段与节点稳定排序', () => {
  const lr = lrBase()
  lr.business_outcomes = {
    a_node: { outcome: 'PASS', at: 2000 },
    b_node: { outcome: 'PASS', at: 'bad' },
    c_node: { outcome: 'OPTIMIZE', at: 3000, segment: 2 },
    d_node: { outcome: 'CONFIRM', at: 3000, segment: 1 },
  }
  const plan = dashboardProjectionOf(lr, () => ({}))
  assert.equal(plan.last_outcome.node, 'c_node')
  assert.equal(plan.last_outcome.outcome, 'OPTIMIZE')
})

test('T-S4-12 无 control_events：不用 updated_at 伪造；带时间的业务结果可作为最近事件', () => {
  const lr = lrBase()
  lr.updated_at = 9999
  const plan = dashboardProjectionOf(lr, () => ({}))
  assert.equal(plan.last_event, null)
  lr.business_outcomes = { evaluate: { outcome: 'PASS', at: 5000 } }
  const plan2 = dashboardProjectionOf(lr, () => ({}))
  assert.equal(plan2.last_event.source, 'node_outcome')
  assert.equal(plan2.last_event.at, 5000)
})

test('T-S4-06 旧记录 / T-S4-07 详情缺失：lr 缺失全 null，输入不可变', () => {
  const plan = dashboardProjectionOf(null, () => null)
  assert.deepEqual(plan, { lifecycle: null, lifecycle_key: null, lifecycle_hint_key: null, lifecycle_terminal: false, budget_used: null, budget_limit: null, snapshot_revision: null, last_outcome: null, last_event: null, summary_fields: [] })
  const lr = lrBase()
  lr.business_outcomes = { e: { outcome: 'PASS', at: 1 } }
  lr.control_events = [{ type: 'paused', at: 2 }]
  const snapshot = deep(lr)
  dashboardProjectionOf(lr, () => null)
  assert.deepEqual(lr, snapshot, '输入逻辑运行记录不可变')
})

// ── 展示字段映射在 dist 外的纯投影中完成，动态客户端只做通用字段渲染 ──
test('Lifecycle / Completion Type 保持独立；终态不伪造当前节点', () => {
  const lr = lrBase()
  lr.lifecycle.state = 'WAITING_HUMAN'
  lr.completion = { type: 'EVALUATION_PASSED' }
  const plan = dashboardProjectionOf(lr, () => ({ node: 'review', status: 'DONE' }))
  assert.equal(plan.lifecycle, 'WAITING_HUMAN')
  assert.equal(plan.lifecycle_key, 'dashLifecycleWaitingHuman')
  assert.equal(plan.lifecycle_hint_key, 'dashNeedDecision')
  assert.equal(plan.lifecycle_terminal, false)
  assert.deepEqual(field(plan, 'dashLifecycleLabel'), { key: 'dashLifecycleWaitingHuman', hint: 'dashNeedDecision' })
  assert.equal(field(plan, 'dashCurrentNode'), 'review')
  assert.equal(field(plan, 'dashStateDesync'), '')

  lr.lifecycle.state = 'COMPLETED'
  const ended = dashboardProjectionOf(lr, () => ({ node: 'closeout' }))
  assert.equal(ended.lifecycle_terminal, true)
  assert.equal(field(ended, 'dashCurrentNodeEnded'), '')
  assert.equal(ended.lifecycle_key, 'dashLifecycleCompleted')
})

test('事件类型映射：已知生产者归类，未知类型保留原始标识', () => {
  for (const [type, key] of [
    ['paused', 'dashEventPause'], ['pause_requested', 'dashEventPause'],
    ['interrupt_requested', 'dashEventInterrupt'], ['interrupted', 'dashEventInterrupt'],
    ['guidance', 'dashEventGuidance'], ['human_decision_recorded', 'dashEventHumanDecision'],
    ['something_new', 'something_new'],
  ]) {
    const lr = lrBase()
    lr.control_events = [{ type, at: 2000 }]
    assert.deepEqual(field(dashboardProjectionOf(lr, () => ({})), 'dashLastEvent'), { key, at: 2000 })
  }
  const lr = lrBase()
  lr.business_outcomes = { review: { outcome: 'PASS', at: 3000 } }
  assert.deepEqual(field(dashboardProjectionOf(lr, () => ({})), 'dashLastEvent'), { key: 'dashEventNodeOutcome', at: 3000 })
})

// WFM-463：白名单对应宿主真实生产者；恢复事件的 terminal 不保证成功，
// 冻结失败 / 摘要不符 / 核验冲突 / 闸门阻断均不得被归成成功冻结文案。
for (const [type, data, key] of [
  ['evaluation_baseline_freeze_requested', { version: 1, claimed_digest: 'claimed' }, 'dashEventBaseline'],
  ['evaluation_baseline_frozen', { version: 1, digest: 'verified', artifact_path: 'v1/contract.md' }, 'dashEventBaseline'],
  ['baseline_change', { revision: 2, guidance_seq: 1 }, 'dashEventBaseline'],
  ['baseline_rebase', { revision: 2, entry: 'confirm' }, 'baseline_rebase'],
  ['evaluation_baseline_resumed', { version: 1, terminal: 'FAILED' }, 'evaluation_baseline_resumed'],
  ['evaluation_baseline_freeze_failed', { version: 1, code: 'FILE_MISSING' }, 'evaluation_baseline_freeze_failed'],
  ['evaluation_baseline_digest_mismatch', { version: 1, code: 'FROZEN', claimed: 'claimed', actual: 'verified' }, 'evaluation_baseline_digest_mismatch'],
  ['evaluation_baseline_conflict', { version: 1, code: 'SOURCE_REWRITTEN' }, 'evaluation_baseline_conflict'],
  ['evaluation_baseline_gate', { decision: 'blocked', code: 'EVALUATION_BASELINE_RESUME_LOST', version: 1 }, 'evaluation_baseline_gate'],
]) {
  test(`WFM-463 实际评价基线事件投影：${type}（与 Lifecycle / Completion 独立）`, () => {
    for (const state of ['RUNNING', 'BLOCKED', 'FAILED', 'COMPLETED']) {
      const lr = lrBase()
      lr.lifecycle.state = state
      lr.completion = { type: 'EVALUATION_PASSED' }
      lr.control_events = [{ type, at: 2000, ...data }]
      const plan = dashboardProjectionOf(lr, () => ({}))
      assert.deepEqual(plan.last_event, { source: 'control', type, at: 2000 })
      assert.deepEqual(field(plan, 'dashLastEvent'), { key, at: 2000 })
      assert.equal(plan.lifecycle, state)
    }
  })
}

test('WFM-463 未识别评价基线事件和原型名称保留原类型，不按前缀推断成功', () => {
  for (const type of [
    'evaluation_baseline', 'evaluation_baseline_unknown', 'evaluation_baseline_frozen_extra',
    'evaluation_baseline_freeze_requested_v2', 'baseline_change_failed',
    'constructor', 'toString', '__proto__',
  ]) {
    const lr = lrBase()
    lr.control_events = [{ type, at: 2000 }]
    const plan = dashboardProjectionOf(lr, () => ({}))
    assert.deepEqual(field(plan, 'dashLastEvent'), { key: type, at: 2000 })
  }
})

test('摘要预算格式：缺失 ≠ 0，单边缺失保留另一边', () => {
  const lr = lrBase()
  assert.equal(field(dashboardProjectionOf(lr, () => ({})), 'dashBudget'), null)
  assert.equal(field(dashboardProjectionOf(lr, () => ({ budgetUsed: 1 })), 'dashBudget'), '1 / —')
  assert.equal(field(dashboardProjectionOf(lr, () => ({ budgetUsed: 0, maxRounds: 3 })), 'dashBudget'), '0 / 3')
})

// ── WFM-465：运行中当前节点与暂停态额度的数据来源 / 缺失 / 多段歧义边界 ──────────
const wfm465PausedLr = () => {
  const lr = lrBase()
  lr.lifecycle = { state: 'PAUSED', reason: { code: 'USER_PAUSE' } }
  lr.segments = [{ index: 1, run_id: 'run-paused', active: false, status: 'CANCELLED_PAUSE' }]
  lr.pause_resume = { entry: 'closeout', results: {}, history: [], round: 0, feedback: '', budgetUsed: 0, maxRounds: 0, decisionSeq: 0, degraded: true }
  return lr
}
const checkpointLine = (obj) => '[pw-ckpt]' + JSON.stringify(obj)

test('WFM-465 AC-02 运行中节点为空但 phase 有值：当前节点维持未记录，投影不读取 phase', () => {
  const lr = lrBase()
  lr.lifecycle = { state: 'RUNNING', reason: null }
  lr.segments = [{ index: 1, run_id: 'run-live', active: true }]
  const run = {
    id: 'run-live', status: 'running', node: '', phase: '开发',
    round: 1, budgetUsed: null, maxRounds: null,
  }
  const lrBefore = deep(lr)
  const runBefore = deep(run)
  const plan = dashboardProjectionOf(lr, (rid) => (rid === 'run-live' ? run : null))
  assert.equal(field(plan, 'dashCurrentNode'), null, 'run.node 为空 → 未记录')
  assert.equal(plan.summary_fields.find(([k]) => k === 'dashCurrentNode')[1], null)
  assert.ok(!JSON.stringify(plan.summary_fields).includes('开发'), 'phase 不得回流为当前节点')
  assert.equal(plan.budget_used, null)
  assert.equal(plan.budget_limit, null)
  assert.equal(field(plan, 'dashBudget'), null, '运行中未持久化额度 → 未记录')
  assert.deepEqual(lr, lrBefore, '只读投影不修改逻辑运行')
  assert.deepEqual(run, runBefore, '只读投影不修改引擎记录')
})

test('WFM-465 AC-03 暂停额度可信：唯一绑定段的引擎记录含已持久化数值时原样展示', () => {
  const lr = wfm465PausedLr()
  const run = { id: 'run-paused', status: 'PAUSED', reason: 'USER_PAUSE', node: '', budgetUsed: 2, maxRounds: 3 }
  const lrBefore = deep(lr)
  const runBefore = deep(run)
  const plan = dashboardProjectionOf(lr, (rid) => (rid === 'run-paused' ? run : null))
  assert.equal(plan.budget_used, 2)
  assert.equal(plan.budget_limit, 3)
  assert.equal(field(plan, 'dashBudget'), '2 / 3', '引擎记录的已持久化数值原样展示；检查点 0/0 不覆盖')
  assert.equal(field(plan, 'dashCurrentNode'), null, '暂停现场 entry 不作为当前节点')
  assert.deepEqual(lr, lrBefore)
  assert.deepEqual(run, runBefore)
})

test('WFM-465 AC-03 暂停额度缺失/降级：归一化 0 与检查点值不进入摘要，维持未记录', () => {
  // 最危险情形：检查点行缺 bu/mr，归一化后是 0/0 且 degraded=false（无法单凭 degraded 区分缺失）
  const ckMissing = extractCheckpointFromLogs([checkpointLine({ c: 'closeout', r: {}, h: [], rd: 0, fb: '', ds: 0 })])
  assert.equal(ckMissing.budgetUsed, 0)
  assert.equal(ckMissing.maxRounds, 0)
  assert.equal(ckMissing.degraded, false, '缺字段被写成 0 时仍标 degraded=false')
  const lrMissing = wfm465PausedLr()
  lrMissing.pause_resume = ckMissing
  const runMissing = { id: 'run-paused', status: 'PAUSED', node: '', budgetUsed: null, maxRounds: null }
  const beforeMissing = deep(lrMissing)
  const planMissing = dashboardProjectionOf(lrMissing, () => runMissing)
  assert.equal(planMissing.budget_used, null)
  assert.equal(planMissing.budget_limit, null)
  assert.equal(field(planMissing, 'dashBudget'), null, '不得显示 0 / 0')
  assert.ok(!JSON.stringify(planMissing.summary_fields).includes('0 / 0'))
  assert.deepEqual(lrMissing, beforeMissing)

  // 降级现场（无可用检查点行）同样不得把归一化的 0 当额度
  const ckDegraded = extractCheckpointFromLogs([])
  assert.equal(ckDegraded.degraded, true)
  assert.equal(ckDegraded.budgetUsed, 0)
  assert.equal(ckDegraded.maxRounds, 0)
  const lrDegraded = wfm465PausedLr()
  lrDegraded.pause_resume = ckDegraded
  const planDegraded = dashboardProjectionOf(lrDegraded, () => ({ id: 'run-paused', status: 'PAUSED' }))
  assert.equal(planDegraded.budget_used, null)
  assert.equal(planDegraded.budget_limit, null)
  assert.equal(field(planDegraded, 'dashBudget'), null)
})

test('WFM-465 AC-04 多段/绑定歧义：唯一活跃段可读；多活跃、新段缺失、暂停现场歧义均维持未记录', () => {
  // ① 唯一活跃段 + 旧非活跃段：只读取唯一活跃段自己的节点与额度
  const lr1 = lrBase()
  lr1.segments = [
    { index: 1, run_id: 'run-old', active: false },
    { index: 2, run_id: 'run-new', active: true },
  ]
  const runs1 = {
    'run-old': { node: 'old-node', budgetUsed: 1, maxRounds: 2 },
    'run-new': { node: 'new-node', budgetUsed: 2, maxRounds: 3 },
  }
  const snap1 = deep(lr1)
  const snapRuns1 = deep(runs1)
  const p1 = dashboardProjectionOf(lr1, (rid) => runs1[rid])
  assert.equal(field(p1, 'dashCurrentNode'), 'new-node')
  assert.equal(p1.budget_used, 2)
  assert.equal(p1.budget_limit, 3)
  assert.deepEqual(lr1, snap1)
  assert.deepEqual(runs1, snapRuns1)

  // ② 多个活跃段：节点与额度都保守降级，不取最大 index
  const lr2 = lrBase()
  lr2.segments = [
    { index: 1, run_id: 'run-a', active: true },
    { index: 2, run_id: 'run-b', active: true },
  ]
  const runs2 = {
    'run-a': { node: 'a', budgetUsed: 1, maxRounds: 3 },
    'run-b': { node: 'b', budgetUsed: 2, maxRounds: 3 },
  }
  const p2 = dashboardProjectionOf(lr2, (rid) => runs2[rid])
  assert.equal(field(p2, 'dashCurrentNode'), null)
  assert.equal(p2.budget_used, null)
  assert.equal(p2.budget_limit, null)
  assert.equal(field(p2, 'dashBudget'), null)

  // ③ 新活跃段额度缺失但旧非活跃段有值：不继承旧段
  const lr3 = lrBase()
  lr3.segments = [
    { index: 1, run_id: 'run-old', active: false },
    { index: 2, run_id: 'run-new', active: true },
  ]
  const runs3 = {
    'run-old': { node: 'old-node', budgetUsed: 2, maxRounds: 3 },
    'run-new': { node: '', budgetUsed: null, maxRounds: null },
  }
  const p3 = dashboardProjectionOf(lr3, (rid) => runs3[rid])
  assert.equal(field(p3, 'dashCurrentNode'), null)
  assert.equal(p3.budget_used, null)
  assert.equal(p3.budget_limit, null)
  assert.equal(field(p3, 'dashBudget'), null)

  // ④ 暂停现场与执行段无法唯一对应：最新段无字段，旧段与检查点有值也不采用
  const lr4 = wfm465PausedLr()
  lr4.segments = [
    { index: 1, run_id: 'run-old', active: false },
    { index: 2, run_id: 'run-latest', active: false, status: 'CANCELLED_PAUSE' },
  ]
  lr4.pause_resume = { entry: 'closeout', results: {}, history: [], round: 0, feedback: '', budgetUsed: 1, maxRounds: 3, decisionSeq: 0, degraded: false }
  const runs4 = {
    'run-old': { node: 'old-node', budgetUsed: 1, maxRounds: 3 },
    'run-latest': { node: '', budgetUsed: null, maxRounds: null },
  }
  const p4 = dashboardProjectionOf(lr4, (rid) => runs4[rid])
  assert.equal(field(p4, 'dashCurrentNode'), null, '不采用旧段或检查点 entry 充当当前节点')
  assert.equal(p4.budget_used, null, '不采用旧段或检查点的额度')
  assert.equal(p4.budget_limit, null)
  assert.equal(field(p4, 'dashBudget'), null)
})

// ── WFM-595：并行探索补研次数、技术重试与执行索引分类 ──────────────────────────
const exploreDslFixture = () => ({
  id: 'wf-explore',
  nodes: [
    { id: 'plan', type: 'agent' },
    { id: 'research', type: 'fanout' },
    { id: 'synthesize', type: 'agent' },
    { id: 'evaluate', type: 'agent' },
  ],
  edges: [
    { from: 'plan', to: 'research' },
    { from: 'research', to: 'synthesize' },
    { from: 'synthesize', to: 'evaluate' },
    { from: 'evaluate', to: 'plan', outcome: 'NEEDS_RESEARCH', countRound: true },
  ],
})

// 真实 WFM-524 候选快照（uat-wfm524-handoff-budget-r3-20261024）同形夹具：
// budgetUsed/maxRounds = 2/2，三阶段原始 NEEDS_RESEARCH，第 3 次 halted MAX_ROUNDS_REACHED；
// node_attempts 共 17 条：research 8 条（5 item + 1 call + 2 logical），plan/synthesize/evaluate 各 3 call。
function wfm524RealSnapshotFixture() {
  const mk = (k, node, kind, round, outcome = null, extra = {}) => ({
    attempt_id: 'a1k' + k, node, kind, round, segment: 1, status: 'completed',
    outcome, completed_at: 1000 + k * 10, ...extra,
  })
  const node_attempts = [
    // 第 1 阶段（首轮）
    mk(1, 'plan', 'call', 1, null),
    mk(2, 'research', 'item', 1, null),
    mk(3, 'research', 'item', 1, null),
    mk(4, 'research', 'call', 1, null),
    mk(5, 'synthesize', 'call', 1, null),
    mk(6, 'evaluate', 'call', 1, 'NEEDS_RESEARCH'),
    // 第 2 阶段（补研 1）
    mk(7, 'plan', 'call', 2, null),
    mk(8, 'research', 'item', 2, null),
    mk(9, 'research', 'item', 2, null),
    mk(10, 'research', 'logical', 2, null),
    mk(11, 'synthesize', 'call', 2, null),
    mk(12, 'evaluate', 'call', 2, 'NEEDS_RESEARCH'),
    // 第 3 阶段（补研 2，评估仍为 NEEDS_RESEARCH 但被 MAX_ROUNDS_REACHED 拦停，无第 4 阶段）
    mk(13, 'plan', 'call', 3, null),
    mk(14, 'research', 'item', 3, null),
    mk(15, 'research', 'logical', 3, null),
    mk(16, 'synthesize', 'call', 3, null),
    mk(17, 'evaluate', 'call', 3, 'NEEDS_RESEARCH'),
  ]
  const lr = {
    logical_run_id: 'f6568c72-9717-42ce-8f00-74aaef115442',
    task_id: 'uat-wfm524-handoff-budget-r3-20261024',
    template_id: 'wf-explore',
    lifecycle: { state: 'COMPLETED', reason: null },
    terminal: true,
    completion: { type: 'INSUFFICIENT' },
    segments: [{ index: 1, run_id: 'run-524', active: false, status: 'DONE' }],
    snapshots: [{ revision: 1, active: true, workflow: { dsl: exploreDslFixture() } }],
    node_attempts,
    business_outcomes: { evaluate: { outcome: 'NEEDS_RESEARCH', at: 1170 } },
    control_events: [],
  }
  const run = {
    id: 'run-524',
    status: 'DONE',
    budgetUsed: 2,
    maxRounds: 2,
    history: [
      { round: 1, stage: 'plan', from: 'plan', to: 'research', countRound: false },
      { round: 1, stage: 'evaluate', from: 'evaluate', to: 'plan', outcome: 'NEEDS_RESEARCH', countRound: true },
      { round: 2, stage: 'evaluate', from: 'evaluate', to: 'plan', outcome: 'NEEDS_RESEARCH', countRound: true },
      { round: 3, stage: 'evaluate', from: 'evaluate', to: 'plan', outcome: 'NEEDS_RESEARCH', countRound: true, halted: true, reason: 'MAX_ROUNDS_REACHED' },
    ],
  }
  return { lr, run }
}

test('WFM-595 真实 WFM-524 快照回放：显示 2 次补研、保留 17 条索引分类、输入不可变', () => {
  const { lr, run } = wfm524RealSnapshotFixture()
  const lrSnap = deep(lr)
  const runSnap = deep(run)
  const rw = reworkSummaryOf(lr, (rid) => (rid === 'run-524' ? run : null))
  assert.equal(rw.rework_count, 2, '不得按 research 8 条索引算 max-1=7，也不得计入 halted 的第 3 次')
  assert.equal(rw.rework_source, 'history')
  assert.equal(rw.is_supplement, true)
  assert.equal(rw.technical_retry_count, 0)
  assert.equal(rw.index_total, 17, '必须完整保留全部 17 条索引记录')
  assert.equal(rw.item_count, 5)
  assert.equal(rw.call_count, 10)
  assert.equal(rw.logical_count, 2)
  assert.equal(rw.mechanical_count, 0)
  assert.equal(rw.scan_count, 0)
  assert.equal(rw.other_count, 0)
  assert.deepEqual(rw.summary_parts, [
    ['dashSupplementCount', { n: 2 }],
    ['dashExpertItemCount', { n: 5 }],
  ])
  assert.deepEqual(rw.index_parts, [
    ['rdIndexItem', { n: 5 }],
    ['rdIndexCall', { n: 10 }],
    ['rdIndexLogical', { n: 2 }],
  ])
  assert.deepEqual(lr, lrSnap, '只读投影不得修改原始逻辑运行档案')
  assert.deepEqual(run, runSnap, '只读投影不得修改原始引擎记录')
})

test('WFM-595 无引擎 run 降级到冻结蓝图 countRound 边回放：不因第 3 次 halted 误算为 3 或 7', () => {
  const { lr } = wfm524RealSnapshotFixture()
  const rw = reworkSummaryOf(lr, () => null)
  assert.equal(rw.rework_count, 2)
  assert.equal(rw.rework_source, 'blueprint_trace')
  assert.equal(rw.is_supplement, true)
  assert.equal(rw.index_total, 17)
  assert.equal(rw.item_count, 5)
})

test('WFM-595 技术重试与业务返工分账：图级 on=technical 与节点内 retry_kind=technical_retry 均不混入返工次数', () => {
  const lr = lrBase()
  lr.template_id = 'wf-fix'
  lr.snapshots = [{
    revision: 1,
    active: true,
    workflow: {
      dsl: {
        id: 'wf-fix',
        edges: [
          { from: 'implement', to: 'review' },
          { from: 'review', to: 'implement', outcome: 'REJECTED', countRound: true },
        ],
      },
    },
  }]
  lr.node_attempts = [
    { attempt_id: 'a1k1', node: 'implement', kind: 'call', segment: 1, status: 'failed', retry_kind: 'normal' },
    { attempt_id: 'a1k2', node: 'implement', kind: 'call', segment: 1, status: 'completed', retry_kind: 'technical_retry' },
    { attempt_id: 'a1k3', node: 'review', kind: 'call', segment: 1, status: 'completed', outcome: 'REJECTED', retry_kind: 'normal' },
    { attempt_id: 'a1k4', node: 'implement', kind: 'call', segment: 1, status: 'completed', retry_kind: 'business_rework' },
    { attempt_id: 'a1k5', node: 'review', kind: 'mechanical', segment: 1, status: 'completed', outcome: 'APPROVED', retry_kind: 'normal' },
  ]
  const run = {
    budgetUsed: 1,
    maxRounds: 3,
    history: [
      { round: 1, stage: 'implement', from: 'implement', to: 'implement', on: 'technical', countRound: false },
      { round: 1, stage: 'review', from: 'review', to: 'implement', outcome: 'REJECTED', countRound: true },
    ],
  }
  const rw = reworkSummaryOf(lr, () => run)
  assert.equal(rw.rework_count, 1)
  assert.equal(rw.is_supplement, false)
  assert.equal(rw.technical_retry_count, 2, '1 次图级 technical + 1 次节点内 technical_retry')
  assert.equal(rw.call_count, 4)
  assert.equal(rw.mechanical_count, 1)
  assert.equal(rw.item_count, 0)
  assert.deepEqual(rw.summary_parts, [
    ['dashReworkCount', { n: 1 }],
    ['dashTechRetryCount', { n: 2 }],
  ])
})

test('WFM-595 逐次 Store 按 attempt_id 只读补齐升级前索引缺失的 technical_retry（重启回载同口径）', () => {
  const lr = lrBase()
  lr.template_id = 'wf-fix'
  lr.node_attempts = [
    // 升级前已持久化的索引：无 retry_kind 字段
    { attempt_id: 'a1k1', node: 'implement', kind: 'call', segment: 1, status: 'failed' },
    { attempt_id: 'a1k2', node: 'implement', kind: 'call', segment: 1, status: 'completed' },
    { attempt_id: 'a1k3', node: 'review', kind: 'call', segment: 1, status: 'completed', outcome: 'APPROVED' },
  ]
  const lrNoStore = reworkSummaryOf(lr, () => ({ budgetUsed: 0, history: [] }))
  assert.equal(lrNoStore.technical_retry_count, 0, '仅索引时无 retry_kind 证据，不猜测')

  // 同一组失败后重试记录在逐次 Store 中带权威 retry_kind
  const records = [
    { record_id: 'attempt:a1k1', record_revision: 1, body: { value: { attempt_id: 'a1k1', node: 'implement', kind: 'call', segment: 1, status: 'failed', retry_kind: 'technical_retry' } } },
    { record_id: 'attempt:a1k2', record_revision: 1, body: { value: { attempt_id: 'a1k2', node: 'implement', kind: 'call', segment: 1, status: 'completed', retry_kind: 'normal' } } },
    { record_id: 'attempt:a1k3', record_revision: 1, body: { value: { attempt_id: 'a1k3', node: 'review', kind: 'call', segment: 1, status: 'completed', outcome: 'APPROVED', retry_kind: 'normal' } } },
  ]
  const rw = reworkSummaryOf(lr, () => ({ budgetUsed: 0, history: [] }), { records })
  assert.equal(rw.technical_retry_count, 1, 'Store 补齐后按 attempt_id 计 1 次技术重试')
  assert.equal(rw.rework_count, 0)
  assert.equal(rw.call_count, 3)
})

test('WFM-595 蓝图回放必须核实实际后继：退回 outcome 后目标节点未执行 → 次数未知而非误报', () => {
  const lr = lrBase()
  lr.template_id = 'wf-review-dev'
  lr.snapshots = [{
    revision: 1, active: true,
    workflow: {
      dsl: {
        id: 'wf-review-dev',
        edges: [
          { from: 'review', to: 'dev', outcome: 'RETURN_DEV', countRound: true },
          { from: 'review', to: '$end', outcome: 'APPROVED' },
          { from: 'dev', to: 'review' },
        ],
      },
    },
  }]
  // review 产出 RETURN_DEV，但之后只出现无关节点（未执行 dev）——证据不足
  lr.node_attempts = [
    { attempt_id: 'a1k1', node: 'review', kind: 'call', segment: 1, status: 'completed', outcome: 'RETURN_DEV' },
    { attempt_id: 'a1k2', node: 'audit', kind: 'call', segment: 1, status: 'completed', outcome: 'OK' },
  ]
  const rw = reworkSummaryOf(lr, () => null)
  assert.equal(rw.rework_count, null)
  assert.equal(rw.rework_source, 'unknown')
  assert.deepEqual(rw.summary_parts, [['dashReworkUnknown']])
})

test('WFM-595 旧 segment_scan 保持次数未知，不被 budgetUsed=0 冒充首次处理', () => {
  const lr = lrBase()
  lr.node_attempts = [
    { attempt_id: 'a1s1', node: 'dev', segment: 1, evidence_source: 'segment_scan', status: 'completed' },
    { attempt_id: 'a1s2', node: 'review', segment: 1, evidence_source: 'segment_scan', status: 'completed' },
  ]
  const rw = reworkSummaryOf(lr, () => ({ budgetUsed: 0, history: [] }))
  assert.equal(rw.rework_count, null)
  assert.equal(rw.rework_source, 'segment_scan')
  assert.equal(rw.scan_count, 2)
  assert.deepEqual(rw.summary_parts, [['rdSegmentScan']])
  assert.deepEqual(rw.index_parts, [['rdIndexScan', { n: 2 }]])
})

test('WFM-595 非并行模板与边界不回归：首次处理、旧 failure 边、REJECT_RESET 与多活跃段歧义', () => {
  // 1) 非并行模板首次处理
  const lrFirst = lrBase()
  lrFirst.template_id = 'wf-fix'
  lrFirst.node_attempts = [
    { attempt_id: 'a1k1', node: 'implement', kind: 'call', segment: 1, status: 'completed' },
    { attempt_id: 'a1k2', node: 'review', kind: 'call', segment: 1, status: 'completed', outcome: 'APPROVED' },
  ]
  const rwFirst = reworkSummaryOf(lrFirst, () => ({ budgetUsed: 0, history: [] }))
  assert.equal(rwFirst.rework_count, 0)
  assert.equal(rwFirst.is_supplement, false)
  assert.deepEqual(rwFirst.summary_parts, [['dashFirstRun']])

  // 2) 旧版 on=failure 模板：从 history verdict=REJECTED 还原，不被 budgetUsed=0 误判为 0
  const lrLegacy = lrBase()
  lrLegacy.snapshots = [{
    revision: 1, active: true,
    workflow: { dsl: { id: 'legacy-review', edges: [{ from: 'review', to: 'dev', on: 'failure' }] } },
  }]
  const rwLegacy = reworkSummaryOf(lrLegacy, () => ({ budgetUsed: 0, history: [{ stage: 'review', verdict: 'REJECTED' }] }))
  assert.equal(rwLegacy.rework_count, 1)
  assert.equal(rwLegacy.rework_source, 'history')

  // 3) REJECT_RESET 将 budgetUsed 重置为 0 时，不丢失历史实际返工次数
  const lrReset = lrBase()
  const rwReset = reworkSummaryOf(lrReset, () => ({
    budgetUsed: 0,
    history: [
      { round: 1, countRound: true },
      { round: 2, countRound: true },
      { round: 2, countRound: false, via: 'REJECT_RESET' },
    ],
  }))
  assert.equal(rwReset.rework_count, 2)
  assert.equal(rwReset.rework_source, 'history')

  // 4) 多活跃段歧义：保守降级为未知，不猜测
  const lrAmb = lrBase()
  lrAmb.segments = [
    { index: 1, run_id: 'r1', active: true },
    { index: 2, run_id: 'r2', active: true },
  ]
  const rwAmb = reworkSummaryOf(lrAmb, () => ({ budgetUsed: 1, history: [{ countRound: true }] }))
  assert.equal(rwAmb.rework_count, null)
  assert.equal(rwAmb.rework_source, 'unknown')
  assert.deepEqual(rwAmb.summary_parts, [['dashReworkUnknown']])
})

test('WFM-595 R5-②：分页证据读全才采用，任一分页失败整体放弃（保留原索引口径）', async () => {
  const { collectAttemptEvidence } = require(join(here, '../../../scripts/dashboard-projection.cjs'))
  const pages = [
    { ok: true, attempts: [{ attempt_id: 'a1k1', retry_kind: 'normal' }], next_offset: 1000 },
    { ok: true, attempts: [{ attempt_id: 'a9k9', retry_kind: 'technical_retry' }], next_offset: null },
  ]
  const seen = []
  const ok = await collectAttemptEvidence(async (q) => { seen.push(q.offset); return pages[seen.length - 1] }, 'lr-x')
  assert.deepEqual(seen, [0, 1000], '按 next_offset 逐页推进')
  assert.deepEqual(ok, { records: [{ attempt_id: 'a1k1', retry_kind: 'normal' }, { attempt_id: 'a9k9', retry_kind: 'technical_retry' }] })

  const failed = await collectAttemptEvidence(async (q) => (q.offset === 0 ? pages[0] : { ok: false, error: 'boom' }), 'lr-x')
  assert.equal(failed, null, '后续页失败不得把已读前缀当作完整证据')

  const noKernelPage = await collectAttemptEvidence(async () => ({ ok: true, attempts: [], next_offset: null }), 'lr-x')
  assert.deepEqual(noKernelPage, { records: [] }, '空归档读全返回空证据而非 null')

  const thrown = await collectAttemptEvidence(async (q) => { if (q.offset === 0) return pages[0]; throw new Error('injected page failure') }, 'lr-x')
  assert.equal(thrown, null, '后续页抛异常同样整体放弃，不外抛、不采用前缀')
})

test('WFM-595 R3：纯前向图确定零次；扇出 item 条目天然无 retry_kind 不触发补齐口径', () => {
  // 1) 纯前向图（review → finish 前向边，无 countRound 回边）：无投影无预算 → 0 次首次处理
  const lrFwd = lrBase()
  lrFwd.template_id = 'wf-forward'
  lrFwd.snapshots = [{ revision: 1, active: true, workflow: { dsl: { id: 'wf-forward', edges: [{ from: 'review', to: 'finish' }] } } }]
  lrFwd.node_attempts = [
    { attempt_id: 'a1k1', node: 'review', kind: 'call', segment: 1, status: 'completed', outcome: 'APPROVED' },
    { attempt_id: 'a1k2', node: 'finish', kind: 'call', segment: 1, status: 'completed', outcome: 'OK' },
  ]
  const rwFwd = reworkSummaryOf(lrFwd, () => null)
  assert.equal(rwFwd.rework_count, 0)
  assert.equal(rwFwd.rework_source, 'blueprint_trace')
  assert.deepEqual(rwFwd.summary_parts, [['dashFirstRun']])

  // 2) 扇出 item 条目（天然无 retry_kind）+ 已带齐标记的调用行：不因 item 缺标记被判歧义
  const lrFan = lrBase()
  lrFan.template_id = 'wf-explore'
  lrFan.node_attempts = [
    { attempt_id: 'a1k1', node: 'research', kind: 'call', segment: 1, status: 'completed', outcome: 'SYNTHESIS_READY', retry_kind: 'normal' },
    { attempt_id: 'a1i1', node: 'research', kind: 'item', segment: 1, status: 'completed', outcome: 'DONE' },
  ]
  const rwFan = reworkSummaryOf(lrFan, () => ({ budgetUsed: 0, history: [] }))
  assert.equal(rwFan.rework_count, 0)
  assert.equal(rwFan.rework_source, 'history', '空 history + budgetUsed 0 属权威控制流，item 缺 retry_kind 不触发补齐')
  assert.equal(rwFan.item_count, 1, 'item 条目照常进入索引分类')
  assert.deepEqual(rwFan.summary_parts, [['dashFirstRun'], ['dashExpertItemCount', { n: 1 }]])
})

test('T2d logicalSummaryOf：行级摘要覆盖看板列表字段且不修改入参', () => {
  const lr = lrBase()
  lr.title = '看板摘要测试'
  lr.updated_at = '2026-12-17T01:02:03Z'
  lr.completion = { type: 'DONE' }
  lr.isolation_guarantee = 'unavailable'
  lr.workspace = { workspace_id: 'w1', workspace_path: '/repo/app', source_path: '/src/app', mode: 'worktree', extra: 'ignored' }
  lr.business_outcomes = {
    evaluate: { outcome: 'OPTIMIZE' },
    closeout: { outcome: 'PASS' },
    duplicate: { outcome: 'OPTIMIZE' },
    empty: {},
  }
  lr.node_attempts = [
    { node: 'implement', attempt: 1 },
    { node: 'check', attempt: 1 },
    { node: 'implement', attempt: 2 },
    { node: 'check', attempt: 2 },
    { node: 'implement', attempt: 3 },
  ]
  const before = deep(lr)
  const s = logicalSummaryOf(lr)
  assert.deepEqual(lr, before, '不修改入参')
  assert.equal(s.title, '看板摘要测试')
  assert.equal(s.updated_at, '2026-12-17T01:02:03Z')
  assert.equal(s.lifecycle_state, 'RUNNING')
  assert.equal(s.completion_type, 'DONE')
  assert.deepEqual(s.outcomes, ['OPTIMIZE', 'PASS'], 'outcomes 去重并排序')
  assert.equal(s.isolation_guarantee, 'unavailable')
  assert.deepEqual(s.workspace, { workspace_id: 'w1', workspace_path: '/repo/app', source_path: '/src/app', mode: 'worktree' }, 'workspace 仅透出 4 个字段')
  assert.deepEqual(s.rework, { max_attempts: 3, segment_scan: false }, '按节点最大尝试次数计算返工')
  assert.ok(JSON.stringify(s).length < 400, '单行摘要保持轻量：' + JSON.stringify(s).length)
  assert.equal(logicalSummaryOf(null), null, '空记录返回 null')
})

test('T2d logicalSummaryOf：segment_scan 证据优先标记、缺省隔离级别 unknown', () => {
  const lr = lrBase()
  lr.node_attempts = [
    { node: 'implement', attempt: 1 },
    { node: 'implement', attempt: 2 },
    { evidence_source: 'segment_scan' },
  ]
  const s = logicalSummaryOf(lr)
  assert.deepEqual(s.rework, { max_attempts: 2, segment_scan: true })
  assert.equal(s.isolation_guarantee, 'unknown')
  assert.equal(s.workspace, null)
  const wsMode = lrBase()
  wsMode.workspace = { workspace_id: 'w2', workspace_mode: 'shared' }
  assert.equal(logicalSummaryOf(wsMode).workspace.mode, 'shared', '兼容 workspace_mode 字段')
})
