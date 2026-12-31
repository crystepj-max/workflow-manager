// ── #75 S-4：运行看板只读摘要投影内核（§6 八项中宿主可判定的部分）─────────────
// 纯函数：lr（逻辑运行记录）与引擎记录经参数注入，输入不可变；数据不可确定时
// 返回 null，不猜测。dist 侧分发（构建复制），不占动态载荷预算。
//
// 预算权威口径（设计 s4-run-dashboard-001 §3）：当前活跃段引擎记录的
// budgetUsed/maxRounds（无活跃段取最新段）；缺失即 null（缺失 ≠ 0），
// 不读当前模板 control.maxRounds 兜底（冻结快照 config 不含该字段，已核实）。
// 快照 revision 仅在唯一 active 时可信；最近事件只取真实入档记录
// （control_events 与带有效时间的业务结果），不用 updated_at 伪造。
const lifecycleMeta = {
  RUNNING: ['dashLifecycleRunning', null, false],
  WAITING_HUMAN: ['dashLifecycleWaitingHuman', 'dashNeedDecision', false],
  BLOCKED: ['dashLifecycleBlocked', 'dashNeedUnblock', false],
  PAUSED: ['dashLifecyclePaused', 'dashPausedResumable', false],
  COMPLETED: ['dashLifecycleCompleted', null, true],
  FAILED: ['dashLifecycleFailed', null, true],
  STOPPED: ['dashLifecycleStopped', null, true],
}
const eventMeta = {
  pause_requested: 'dashEventPause', paused: 'dashEventPause',
  interrupt_requested: 'dashEventInterrupt', interrupted: 'dashEventInterrupt',
  guidance: 'dashEventGuidance', human_decision_recorded: 'dashEventHumanDecision',
  // 只归类明确的冻结请求、冻结成功与基线修订；失败、恢复和未知类型保留原标识。
  evaluation_baseline_freeze_requested: 'dashEventBaseline',
  evaluation_baseline_frozen: 'dashEventBaseline', baseline_change: 'dashEventBaseline',
}
const eventKey = (type) => Object.hasOwn(eventMeta, type) ? eventMeta[type] : type

function dashboardProjectionOf(lr, getRun) {
  const missing = { lifecycle: null, lifecycle_key: null, lifecycle_hint_key: null, lifecycle_terminal: false, budget_used: null, budget_limit: null, snapshot_revision: null, last_outcome: null, last_event: null, summary_fields: [] }
  if (!lr || typeof lr !== 'object') return { ...missing }
  const out = { ...missing }
  out.lifecycle = (lr.lifecycle && typeof lr.lifecycle.state === 'string' && lr.lifecycle.state) ? lr.lifecycle.state : null
  const meta = lifecycleMeta[out.lifecycle]
  if (meta) [out.lifecycle_key, out.lifecycle_hint_key, out.lifecycle_terminal] = meta
  const active = (lr.snapshots || []).filter((s) => s && s.active === true)
  out.snapshot_revision = active.length === 1 && Number.isFinite(active[0].revision) ? active[0].revision : null
  const segs = (lr.segments || []).filter((s) => s && s.run_id != null)
  const actSegs = segs.filter((s) => s.active === true)
  // 预算权威段必须唯一可确定：多活跃段属异常记录，保守降级为未记录（不取最大 index 猜测）
  const seg = actSegs.length === 1 ? actSegs[0] : (actSegs.length === 0 && segs.length ? segs[segs.length - 1] : null)
  const run = seg ? getRun(seg.run_id) : null
  if (run && typeof run === 'object') {
    if (Number.isFinite(run.budgetUsed)) out.budget_used = run.budgetUsed
    if (Number.isFinite(run.maxRounds)) out.budget_limit = run.maxRounds
  }
  const outs = []
  for (const nodeId of Object.keys(lr.business_outcomes || {})) {
    const v = lr.business_outcomes[nodeId]
    if (!v || v.outcome === undefined || v.outcome === null || !Number.isFinite(v.at)) continue
    outs.push({ node: String(nodeId), outcome: v.outcome, at: v.at, segment: Number.isFinite(v.segment) ? v.segment : -1 })
  }
  if (outs.length) {
    outs.sort((a, b) => (b.at - a.at) || (b.segment - a.segment) || (a.node < b.node ? -1 : (a.node > b.node ? 1 : 0)))
    out.last_outcome = { node: outs[0].node, outcome: outs[0].outcome, at: outs[0].at }
  }
  const evs = []
  for (const e of lr.control_events || []) {
    if (e && typeof e.type === 'string' && e.type && Number.isFinite(e.at)) evs.push({ source: 'control', type: e.type, at: e.at })
  }
  if (out.last_outcome) evs.push({ source: 'node_outcome', type: null, at: out.last_outcome.at })
  if (evs.length) {
    evs.sort((a, b) => (b.at - a.at) || (a.source === b.source ? 0 : (a.source === 'control' ? -1 : 1)))
    out.last_event = { source: evs[0].source, type: evs[0].type, at: evs[0].at }
  }
  const ended = out.lifecycle_terminal
  const budget = out.budget_used === null && out.budget_limit === null
    ? null
    : `${out.budget_used === null ? '—' : out.budget_used} / ${out.budget_limit === null ? '—' : out.budget_limit}`
  const lastEvent = out.last_event && {
    key: out.last_event.source === 'node_outcome' ? 'dashEventNodeOutcome' : eventKey(out.last_event.type),
    at: out.last_event.at,
  }
  const lifecycleValue = out.lifecycle_key
    ? { key: out.lifecycle_key, hint: out.lifecycle_hint_key }
    : out.lifecycle
  out.summary_fields = [
    ['dashLifecycleLabel', lifecycleValue],
    ...(run && run.status === 'DONE' && out.lifecycle && !ended ? [['dashStateDesync', '']] : []),
    [ended ? 'dashCurrentNodeEnded' : 'dashCurrentNode', ended ? '' : (run && run.node ? String(run.node) : null)],
    ['dashLastOutcome', out.last_outcome ? `${out.last_outcome.node} · ${out.last_outcome.outcome}` : null],
    ['dashBudget', budget],
    ['dashSnapshot', Number.isFinite(out.snapshot_revision) ? `Rev ${out.snapshot_revision}` : null],
    ['dashLastEvent', lastEvent],
  ]
  return out
}

function logicalRunPayload(rec) {
  return {
    logical_run_id: rec.logical_run_id,
    isolation_guarantee: ['enforced', 'unavailable'].includes(rec.isolation_guarantee) ? rec.isolation_guarantee : 'unknown',
    isolation_probe: rec.isolation_probe || null,
    node_isolation: rec.node_isolation || {},
    isolation_history: rec.isolation_history || [],
    schema: 1,
    task_id: rec.task_id,
    template_id: rec.template_id,
    title: rec.title,
    derived_from: rec.derived_from,
    created_at: rec.created_at,
    updated_at: rec.updated_at,
    lifecycle: { state: rec.lifecycle.state, reason: rec.lifecycle.reason },
    terminal: rec.terminal === true,
    completion: rec.completion || null,
    segments: rec.segments.map((s) => {
      const out = { index: s.index, run_id: s.run_id, trigger: s.trigger, started_at: s.started_at, ended_at: s.ended_at, status: s.status, active: s.active === true }
      if (s.decision_id) out.decision_id = s.decision_id
      if (s.initiator) out.initiator = s.initiator
      return out
    }),
    snapshots: rec.snapshots,
    node_attempts: rec.node_attempts,
    business_outcomes: rec.business_outcomes,
    artifact_manifests: rec.artifact_manifests || {},
    guidance: rec.guidance || [],
    control_events: rec.control_events || [],
    baseline_revisions: rec.baseline_revisions || [],
    baseline_applied_upto: rec.baseline_applied_upto || 0,
    last_engine_error: rec.last_engine_error || null,
    pause_state: rec.pause_state || null,
    pause_resume: rec.pause_resume || null,
    ...(rec.construction_preflight ? { construction_preflight: rec.construction_preflight } : {}),
    // LOC-027：活动评价基线引用与历史版本（不可变副本审计链）
    evaluation_baseline: rec.evaluation_baseline || null,
    evaluation_baselines: rec.evaluation_baselines || [],
    formal_records: rec.formal_records || null,
    workspace: rec.workspace || null,
    human_decisions: rec.human_decisions || [],
    consumed_decisions: rec.consumed_decisions || {},
    human_waits: rec.human_waits || [],
  }
}

// T2d：runs.list 行级逻辑摘要（约 180B/行），让客户端不必每行再调 vwf.logicalRuns.get 预取。
// 字段严格覆盖看板列表行所需：workspace 精简 4 字段 / updated_at / completion_type /
// outcomes / isolation_guarantee / title / rework 2 字段。纯函数，不修改入参。
function logicalSummaryOf(rec) {
  if (!rec || typeof rec !== 'object') return null
  const ws = rec.workspace && typeof rec.workspace === 'object' ? rec.workspace : null
  const bo = rec.business_outcomes && typeof rec.business_outcomes === 'object' ? rec.business_outcomes : {}
  const outcomes = []
  for (const k of Object.keys(bo)) {
    const v = bo[k] && bo[k].outcome
    if (v === undefined || v === null) continue
    const s = String(v)
    if (outcomes.indexOf(s) < 0) outcomes.push(s)
  }
  outcomes.sort()
  let maxAttempts = 0
  let segmentScan = false
  const counts = new Map()
  for (const a of rec.node_attempts || []) {
    if (!a) continue
    if (a.evidence_source === 'segment_scan') { segmentScan = true; break }
    if (!a.node) continue
    const n = (counts.get(a.node) || 0) + 1
    counts.set(a.node, n)
    if (n > maxAttempts) maxAttempts = n
  }
  return {
    title: rec.title || '',
    updated_at: rec.updated_at || null,
    lifecycle_state: rec.lifecycle && rec.lifecycle.state ? String(rec.lifecycle.state) : '',
    completion_type: rec.completion && rec.completion.type ? String(rec.completion.type) : '',
    outcomes,
    isolation_guarantee: rec.isolation_guarantee || 'unknown',
    workspace: ws ? {
      workspace_id: ws.workspace_id || null,
      workspace_path: ws.workspace_path || null,
      source_path: ws.source_path || null,
      mode: ws.mode || ws.workspace_mode || null,
    } : null,
    rework: { max_attempts: maxAttempts, segment_scan: segmentScan },
  }
}

// 隔离路由建立前已失败的 Logical Run 仍可被用户查到；无引擎段、无节点执行。
function unstartedIsolationRuns(records) {
  return Array.from(records).filter((r) => !r.segments.length && r.isolation_guarantee === 'unavailable').map((r) => ({
    id: 'logical:' + r.logical_run_id, logical_run_id: r.logical_run_id,
    taskId: r.task_id, workflowId: r.template_id, name: r.title,
    status: r.lifecycle.state, logical_state: r.lifecycle.state,
    startedAt: r.created_at, segment: null, segment_count: 0, execution_not_started: true,
    isolation_guarantee: r.isolation_guarantee, isolation_probe: r.isolation_probe,
    logical_summary: logicalSummaryOf(r),
  }))
}

function runFromDisk(data, rec) {
  for (const k of Object.keys(rec)) if (data[k] !== undefined && data[k] !== null) rec[k] = data[k]
  rec.meta = { name: String((data.meta && data.meta.name) || ''), description: String((data.meta && data.meta.description) || '') }
  rec.status = typeof data.status === 'string' && data.status ? data.status : 'unknown'
  rec.logs = Array.isArray(rec.logs) ? rec.logs.map(String).slice(-50) : []
  rec.agents = Array.isArray(rec.agents) ? rec.agents.filter((a) => a && typeof a === 'object') : []
  rec.formalRecords = Array.isArray(rec.formalRecords) ? rec.formalRecords : []
  if (!['enforced', 'unavailable'].includes(rec.isolation_guarantee)) rec.isolation_guarantee = 'unknown'
  return rec
}

const LIFECYCLE_STATES = ['READY', 'RUNNING', 'WAITING_HUMAN', 'PAUSED', 'BLOCKED', 'COMPLETED', 'STOPPED', 'FAILED']
const LIFECYCLE_TERMINAL = ['COMPLETED', 'STOPPED', 'FAILED']
const asStr = (v, d) => (typeof v === 'string' ? v : d)
const asNum = (v, d) => (typeof v === 'number' ? v : d)
const asObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null)
const asArr = (v, f) => (Array.isArray(v) ? v.filter(f || ((x) => x && typeof x === 'object')) : [])

// 会话内进度只投影冻结定义、执行状态和已核验的链接，不复用含提示词/工作区的看板载荷。
const conversationId = (value) => typeof value === 'string' && value.length <= 256 && /^[^\s\x00-\x1f\x7f]+$/.test(value) ? value : null
const conversationText = (value, limit) => typeof value === 'string' ? value.trim().slice(0, limit) : ''
const conversationTime = (value) => Number.isFinite(value) ? value : 0
const positiveInt = (value) => Number.isSafeInteger(value) && value > 0

function conversationStatus(status) {
  switch (status) {
    case 'running': case 'completed': case 'failed': case 'interrupted': case 'waiting_human': return status
    case 'cancelled': case 'aborted': return 'interrupted'
    case 'rejected': case 'error': return 'failed'
    default: return null
  }
}

function conversationDetail(value, summaryOnly = false) {
  const result = asObj(value)
  if (!result) return ''
  for (const key of summaryOnly ? ['safeSummary'] : ['summary', 'why', 'verdict_reason']) {
    if (!Object.hasOwn(result, key) || typeof result[key] !== 'string') continue
    const text = result[key].trim().slice(0, 2048)
      .replace(/\b(?:cap-[a-z0-9-]+|vwf-node-isolated:[^\s,;]+|[a-f0-9]{64})\b/gi, '[已隐藏]')
      .replace(/\b(authorization|api[_-]?key|token|workspace_capability)(\s*[:=]\s*)(?:Bearer\s+)?[^\s,;}]+/gi, '$1$2[已隐藏]')
      .replace(/(?:\b[a-z]:[\\/]|\/(?:Users|home|private|var|tmp|Volumes)\/)[^\s,;)'"\]]*/gi, '[路径已隐藏]')
      .slice(0, 500)
    if (text) return text
  }
  return ''
}

function conversationTarget(agent, segment, owner, canOpenChild) {
  const sessionId = conversationId(agent.childId)
  if (!sessionId || sessionId === owner || sessionId.startsWith('vwf-node-') || agent.executionRecord === true || agent.childMode === 'external' || typeof canOpenChild !== 'function') return null
  const parentSessionId = conversationId(agent.parentSessionId) || conversationId(segment.initiator?.execution_session_id) || owner
  if (sessionId === parentSessionId) return null
  const mode = ['one-shot', 'continuable'].includes(agent.childMode) ? agent.childMode : 'unknown'
  try {
    if (canOpenChild(sessionId, owner, agent) === true) return { kind: 'session', sessionId, parentSessionId, mode }
  } catch (e) { /* 无法核验不展示入口 */ }
  return null
}

function conversationRunOf(lr, dsl, segments, owner, canOpenChild) {
  const id = conversationId(lr.logical_run_id)
  const status = LIFECYCLE_STATES.includes(lr.lifecycle?.state) ? lr.lifecycle.state : 'unknown'
  const byNode = new Map()
  const mechanicalNodes = new Set()
  for (const n of asArr(dsl?.nodes)) {
    const nodeId = conversationId(n.id)
    if (!nodeId || byNode.has(nodeId)) continue
    byNode.set(nodeId, { id: nodeId, label: conversationText(n.label, 160) || nodeId, attempts: [], status: 'pending' })
    if (n.mechanical) mechanicalNodes.add(nodeId)
  }
  const entriesBySegment = new Map()
  for (const a of asArr(lr.node_attempts)) {
    if (!byNode.has(a.node) || !positiveInt(a.segment) || !conversationId(a.attempt_id)) continue
    if (!entriesBySegment.has(a.segment)) entriesBySegment.set(a.segment, [])
    entriesBySegment.get(a.segment).push(a)
  }
  // 运行中事件与段收尾索引以 attempt 键合并；没有精确键的子会话只作独立执行项，绝不按标题、顺序或时间猜配。
  const lastSegment = segments.at(-1)
  const activeSegments = segments.filter(({ segment }) => segment.active === true)
  const activeSegment = status === 'RUNNING' && activeSegments.length === 1 ? activeSegments[0] : null
  for (const item of segments) {
    const { segment, run } = item
    const entries = new Map()
    const keyOf = (value) => positiveInt(value) ? `a${segment.index}k${value}` : conversationId(value)
    const put = (nodeId, attemptId, rawStatus, opts = {}) => {
      if (!byNode.has(nodeId) || !attemptId) return
      const key = nodeId + '\0' + attemptId
      const prior = entries.get(key)
      let next = conversationStatus(rawStatus) || prior?.status || null
      if (!next) return
      if (next === 'running' && item !== activeSegment) next = 'interrupted'
      // Agent 的成功表示工作进程结束，不覆盖已经核验的失败或中断（例如结果 schema 校验）。
      if (opts.fromAgent && prior && prior.status !== 'running') next = prior.status
      entries.set(key, {
        nodeId, attemptId, status: next, kind: opts.kind || prior?.kind,
        itemNo: opts.itemNo || prior?.itemNo,
        detail: opts.detail || prior?.detail,
        target: opts.target || prior?.target || null, at: opts.at || prior?.at || 0,
      })
    }
    for (const p of asArr(run?.nodeProgress)) put(p.nodeId, keyOf(p.attempt), p.status, { kind: p.kind, itemNo: positiveInt(p.itemNo) ? p.itemNo : null, detail: conversationDetail(p, true), at: conversationTime(p.at) })
    for (const a of sortAttemptsChrono(entriesBySegment.get(segment.index) || [])) put(a.node, a.attempt_id, a.status, { kind: a.kind, itemNo: positiveInt(a.item_no) ? a.item_no : null, at: attemptTs(a) })
    const externalById = new Map()
    for (const local of asArr(run?.nodeSessions)) {
      if (local.executionRecord !== true || !conversationId(local.id) || !byNode.has(local.nodeId) || mechanicalNodes.has(local.nodeId)) continue
      externalById.set(local.id, local)
    }
    // 同一并发子项可能被重试；编排结论归到该尝试的最后一个 worker，前次执行单列。
    const lastRecordByAttempt = new Map()
    const recordKey = record => positiveInt(record.attempt) ? JSON.stringify([record.nodeId, record.attempt]) : null
    for (const record of externalById.values()) if (recordKey(record)) lastRecordByAttempt.set(recordKey(record), record.id)
    for (const agent of asArr(run?.agents).sort((a, b) => conversationTime(a.seq) - conversationTime(b.seq))) {
      if (!byNode.has(agent.nodeId) || mechanicalNodes.has(agent.nodeId) || !positiveInt(agent.seq)) continue
      if (externalById.has(agent.childId)) continue
      const attemptId = keyOf(agent.attempt) || `agent-${agent.seq}`
      put(agent.nodeId, attemptId, agent.outcome, {
        kind: positiveInt(agent.itemNo) ? 'item' : 'call', itemNo: positiveInt(agent.itemNo) ? agent.itemNo : null,
        target: conversationTarget(agent, segment, owner, canOpenChild), fromAgent: true, detail: conversationDetail(agent, true), at: conversationTime(agent.startedAt),
      })
    }
    let recordOrdinal = 0
    for (const record of externalById.values()) {
      recordOrdinal++
      const linked = lastRecordByAttempt.get(recordKey(record)) === record.id
      put(record.nodeId, (linked && keyOf(record.attempt)) || `record-${recordOrdinal}`, record.outcome, {
        kind: positiveInt(record.itemNo) ? 'item' : 'call', itemNo: positiveInt(record.itemNo) ? record.itemNo : null,
        fromAgent: true, detail: conversationDetail(record, true), at: conversationTime(record.startedAt),
        target: { kind: 'record', recordKind: 'isolated' },
      })
    }
    // 旧段有终态结果但未写逐次账本时，只投影能按节点键证明的结果，不补会话身份。
    // 摘要只给对应段最后一次确认成功的总体执行项，不分派给历史重试或并发子项。
    const latestByNode = new Map()
    const latestOverall = new Map()
    const itemStates = new Map()
    const ordered = Array.from(entries.values())
    // 老记录没有可靠时间：保留既有顺序，避免比较器对缺失时间猜测先后。
    if (ordered.every(entry => entry.at > 0)) ordered.sort((a, b) => a.at - b.at)
    for (const entry of ordered) {
      latestByNode.set(entry.nodeId, entry)
      const prior = latestOverall.get(entry.nodeId)
      if (entry.kind === 'item') {
        if (!itemStates.has(entry.nodeId)) itemStates.set(entry.nodeId, new Set())
        itemStates.get(entry.nodeId).add(entry.status)
        continue
      }
      // provider 接收/结算行和编排尝试没有共同键时，运行结论只服从编排账本。
      if (entry.attemptId.startsWith('record-') || entry.attemptId.startsWith('agent-')) {
        if (prior && !/^(record|agent)-/.test(prior.attemptId)) continue
      }
      latestOverall.set(entry.nodeId, entry)
    }
    const terminalResults = item !== activeSegment && asObj(run?.results)
    if (terminalResults) for (const nodeId of byNode.keys()) {
      const result = Object.hasOwn(terminalResults, nodeId) && asObj(terminalResults[nodeId])
      if (!result) continue
      const overall = latestOverall.get(nodeId)
      if (overall?.status === 'completed') overall.detail = overall.detail || conversationDetail(result)
      else if (!latestByNode.has(nodeId) && byNode.get(nodeId).status === 'pending') {
        put(nodeId, 'result', 'completed', { detail: conversationDetail(result) })
        const entry = entries.get(nodeId + '\0result')
        latestByNode.set(nodeId, entry)
        ordered.push(entry)
      }
    }
    const runningNodes = new Set()
    for (const entry of ordered) {
      const node = byNode.get(entry.nodeId)
      const target = entry.target || (entry.detail ? { kind: 'record', recordKind: 'summary' } : null)
      node.attempts.push({ id: `${segment.index}:${entry.attemptId}`, label: node.label + (entry.itemNo ? ' #' + entry.itemNo : ''), status: entry.status,
        target, ...(entry.detail ? { detail: entry.detail } : {}) })
      if (entry.status === 'running') runningNodes.add(entry.nodeId)
    }
    for (const [nodeId, latest] of latestByNode) {
      const overall = latestOverall.get(nodeId)
      const node = byNode.get(nodeId)
      if (runningNodes.has(nodeId)) node.status = 'running'
      else if (overall) node.status = overall.status
      else {
        // 没有 fanout 归约结果时不能把 item 的成功当成整个节点完成。
        const items = itemStates.get(nodeId)
        node.status = items?.size === 1 && items.has('interrupted') ? 'interrupted' : 'unknown'
      }
    }
  }
  const waitingAt = status === 'WAITING_HUMAN' ? lastSegment?.run?.node : null
  if (byNode.has(waitingAt)) byNode.get(waitingAt).status = 'waiting_human'
  // 机械 preflight 可在引擎尚未启动时已完成，这一事实不产生子会话。
  const preflight = Array.from(byNode.values()).find(n => n.id === 'preflight')
  if (preflight?.status === 'pending' && asArr(dsl?.nodes).some(n => n.id === 'preflight' && n.mechanical === 'construction-preflight')) {
    const passed = asObj(lr.construction_preflight?.result)
    const failed = lr.lifecycle?.reason?.code === 'PREFLIGHT_BLOCKED'
    if (passed || failed) {
      preflight.status = failed ? 'failed' : 'completed'
      const detail = conversationDetail(passed)
      preflight.attempts.push({ id: 'preflight', label: preflight.label, status: preflight.status,
        target: detail ? { kind: 'record', recordKind: 'summary' } : null, ...(detail ? { detail } : {}) })
    }
  }
  return { id, title: conversationText(lr.title, 160) || conversationText(dsl?.name, 160) || id,
    taskId: conversationText(lr.task_id, 160), status, nodes: Array.from(byNode.values()) }
}

function conversationRunsOf(logicalRuns, getRun, sessionId, canOpenChild) {
  const out = { runs: [] }
  if (!conversationId(sessionId) || !logicalRuns?.[Symbol.iterator]) return out
  const owned = []
  const parents = new Set()
  const visited = new Set()
  for (const value of logicalRuns instanceof Map ? logicalRuns.values() : logicalRuns) {
    const lr = asObj(value)
    if (!lr) continue
    const id = conversationId(lr.logical_run_id)
    if (!id || visited.has(id)) continue
    const rev1 = asArr(lr.snapshots).filter(s => s.revision === 1)
    const owner = rev1.length === 1 ? conversationId(rev1[0].config?.execution_session_id) : null
    if (!owner || (owner !== sessionId && typeof canOpenChild !== 'function')) continue
    visited.add(id)
    const seenSegments = new Set()
    const segments = asArr(lr.segments).filter(s => positiveInt(s.index) && conversationId(s.run_id)).sort((a, b) => a.index - b.index).flatMap(segment => {
      if (seenSegments.has(segment.index)) return []
      seenSegments.add(segment.index)
      let run = null
      try { run = typeof getRun === 'function' ? asObj(getRun(segment.run_id)) : null } catch (e) { /* 旧/损坏段不能阻断其余运行 */ }
      return [{ segment, run }]
    })
    const dsl = asObj(rev1[0].workflow?.dsl)
    if (owner === sessionId) owned.push({ lr, run: conversationRunOf(lr, dsl, segments, owner, canOpenChild) })
    else if (segments.some(({ segment, run }) => !asArr(run?.nodeSessions).some(r => r.executionRecord === true && r.id === sessionId)
      && asArr(run?.agents).some(a => a.childId === sessionId && positiveInt(a.seq) && conversationTarget(a, segment, owner, canOpenChild)))) {
      // 兼容引擎只知道子 Session 属于这个段时，子会话仍能回到发起会话；不推断它对应哪一节点。
      parents.add(owner)
    }
  }
  const timestamp = (lr) => conversationTime(lr.updated_at) || conversationTime(lr.created_at)
  owned.sort((a, b) => timestamp(b.lr) - timestamp(a.lr) || a.run.id.localeCompare(b.run.id))
  out.runs = owned.map(row => row.run)
  if (parents.size === 1) out.parentSessionId = parents.values().next().value
  return out
}

function logicalRunFromDisk(data) {
  if (!data || typeof data !== 'object') return null
  const id = typeof data.logical_run_id === 'string' && data.logical_run_id ? data.logical_run_id : null
  if (!id) return null
  const lc = data.lifecycle && LIFECYCLE_STATES.indexOf(data.lifecycle.state) >= 0
    ? { state: data.lifecycle.state, reason: data.lifecycle.reason || null }
    : { state: 'FAILED', reason: { code: 'RECORD_CORRUPTED', message: 'lifecycle 缺失或非法' } }
  return {
    logical_run_id: id,
    isolation_guarantee: asStr(data.isolation_guarantee, 'unknown'),
    isolation_probe: asObj(data.isolation_probe),
    node_isolation: asObj(data.node_isolation) || {},
    isolation_history: asArr(data.isolation_history),
    schema: asNum(data.schema, 1),
    task_id: asStr(data.task_id, ''),
    template_id: asStr(data.template_id, ''),
    title: asStr(data.title, ''),
    derived_from: asStr(data.derived_from, null),
    created_at: asNum(data.created_at, null),
    updated_at: asNum(data.updated_at, null),
    lifecycle: lc,
    terminal: data.terminal === true || LIFECYCLE_TERMINAL.indexOf(lc.state) >= 0,
    completion: asObj(data.completion),
    segments: asArr(data.segments, (s) => s && typeof s === 'object' && typeof s.run_id === 'string' && s.run_id),
    snapshots: asArr(data.snapshots),
    node_attempts: asArr(data.node_attempts),
    business_outcomes: asObj(data.business_outcomes) || {},
    artifact_manifests: asObj(data.artifact_manifests) || {},
    guidance: asArr(data.guidance),
    control_events: asArr(data.control_events),
    baseline_revisions: asArr(data.baseline_revisions),
    baseline_applied_upto: Number(data.baseline_applied_upto) || 0,
    last_engine_error: asStr(data.last_engine_error, null),
    pause_state: asObj(data.pause_state),
    pause_resume: asObj(data.pause_resume),
    construction_preflight: asObj(data.construction_preflight),
    evaluation_baseline: asObj(data.evaluation_baseline),
    evaluation_baselines: asArr(data.evaluation_baselines),
    formal_records: asObj(data.formal_records),
    workspace: asObj(data.workspace),
    human_decisions: asArr(data.human_decisions),
    consumed_decisions: asObj(data.consumed_decisions) || {},
    human_waits: asArr(data.human_waits),
  }
}

function lastLifecycleFromEvents(events) {
  if (!Array.isArray(events)) return null
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev && ev.type === 'lifecycle' && typeof ev.lifecycle === 'string' && ev.lifecycle) return ev.lifecycle
  }
  return null
}

function mergeWorkspaceSnapshot(prev, ws, opts) {
  const o = opts && typeof opts === 'object' ? opts : {}
  const rawEvents = Array.isArray(o.events) ? o.events : null
  const prevEvents = prev && Array.isArray(prev.events) ? prev.events : []
  const events = rawEvents ? (rawEvents.length || !prevEvents.length ? rawEvents : prevEvents) : prevEvents
  const evLifecycle = lastLifecycleFromEvents(events)
  const next = {
    workspace_id: ws ? ws.workspace_id : (prev && prev.workspace_id) || null,
    mode: ws ? ws.workspace_mode : (prev && prev.mode) || null,
    workspace_path: ws ? ws.workspace_path : (prev && prev.workspace_path) || null,
    source_path: ws ? ws.source_path : (prev && prev.source_path) || null,
    source_revision: ws ? ws.source_revision : (prev && prev.source_revision) || null,
    work_branch: ws ? ws.work_branch : (prev && prev.work_branch) || null,
    current_head: ws ? ws.current_head : (prev && prev.current_head) || null,
    base_commit: ws ? ws.base_commit : (prev && prev.base_commit) || null,
    lifecycle: ws ? ws.lifecycle : (evLifecycle || (prev && prev.lifecycle) || null),
    allocated_at: ws ? ws.created_at : (prev && prev.allocated_at) || null,
    events,
    resource_locks: rawEvents
      ? events.filter((e) => e && (e.type === 'lock_acquired' || e.type === 'lock_released'))
      : ((prev && Array.isArray(prev.resource_locks)) ? prev.resource_locks : []),
    integration_checkpoints: rawEvents
      ? events.filter((e) => e && e.type === 'integration_checkpoint')
      : ((prev && Array.isArray(prev.integration_checkpoints)) ? prev.integration_checkpoints : []),
    cleanup: (o.cleanup !== undefined ? o.cleanup : null) || (prev && prev.cleanup) || null,
    refreshed_at: Date.now(),
  }
  if (o.syncError) {
    next.sync_error = o.syncError
  } else if (!o.clearSyncError && prev && prev.sync_error && prev.sync_error.code === 'WORKSPACE_LIFECYCLE_SYNC_FAILED') {
    if (!prev.sync_error.target || next.lifecycle !== prev.sync_error.target) next.sync_error = prev.sync_error
  }
  return next
}

async function refreshWorkspaceContext(rec, taskId, deps, opts) {
  if (!rec || !deps || typeof deps.call !== 'function') return
  const o = opts && typeof opts === 'object' ? opts : {}
  const syncErr = o.syncError
    ? { code: 'WORKSPACE_LIFECYCLE_SYNC_FAILED', target: o.targetLifecycle || null, error: String(o.syncError), at: Date.now() }
    : null
  let r = null
  let ctxErr = null
  try { r = await deps.call('context', { logical_run_id: String(taskId || '') }) } catch (e) { ctxErr = deps.errMsg ? deps.errMsg(e) : String(e) }
  if (r && r.ok) {
    const evs = Array.isArray(r.events) ? r.events : []
    if (!r.workspace && !rec.workspace && !evs.length && !r.cleanup && !syncErr) return
    rec.workspace = mergeWorkspaceSnapshot(rec.workspace, r.workspace || null, {
      events: evs,
      cleanup: r.cleanup || null,
      syncError: syncErr,
      clearSyncError: !!o.clearSyncError,
    })
    rec.updated_at = Date.now()
    return
  }
  if (r && r.notFound && !o.fallbackWs && !rec.workspace && !syncErr) return
  const detail = ctxErr || (r && r.error) || 'workspace context 读取失败'
  if (deps.log) deps.log('workspace context 刷新失败（' + String(taskId || '') + '）：' + detail)
  const prevErr = rec.workspace && rec.workspace.sync_error
  const prevLcErr = !o.clearSyncError && prevErr && prevErr.code === 'WORKSPACE_LIFECYCLE_SYNC_FAILED'
    && (!prevErr.target || !(o.fallbackWs && o.fallbackWs.lifecycle === prevErr.target))
    ? prevErr
    : null
  const ctxSyncErr = syncErr || prevLcErr || { code: 'WORKSPACE_CONTEXT_REFRESH_FAILED', target: o.targetLifecycle || (o.fallbackWs && o.fallbackWs.lifecycle) || null, error: String(detail), at: Date.now() }
  if (o.fallbackWs) {
    rec.workspace = mergeWorkspaceSnapshot(rec.workspace, o.fallbackWs, { syncError: ctxSyncErr, clearSyncError: !!o.clearSyncError })
    rec.updated_at = Date.now()
  } else if (rec.workspace) {
    rec.workspace = Object.assign({}, rec.workspace, { sync_error: ctxSyncErr })
    rec.updated_at = Date.now()
  }
}

async function markWorkspaceLifecycle(taskId, lifecycle, deps, extra, rec) {
  if (!taskId || !lifecycle || !deps || typeof deps.call !== 'function') return { ok: false, skipped: true }
  const payload = { logical_run_id: String(taskId), lifecycle }
  if (extra && typeof extra === 'object') payload.extra = extra
  try {
    const r = await deps.call('setLifecycle', payload)
    if (!r || !r.ok) {
      if (deps.log) deps.log('workspace setLifecycle 失败（' + String(taskId) + ' → ' + String(lifecycle) + '）：' + String((r && r.error) || '未知错误'))
      return { ok: false, notFound: !!(r && r.notFound), error: String((r && r.error) || 'workspace setLifecycle 失败') }
    }
    if (rec && r.workspace) {
      rec.workspace = mergeWorkspaceSnapshot(rec.workspace, r.workspace, { clearSyncError: true })
      rec.updated_at = Date.now()
    }
    return { ok: true, workspace: r.workspace || null }
  } catch (e) {
    const msg = deps.errMsg ? deps.errMsg(e) : String(e)
    if (deps.log) deps.log('workspace setLifecycle 异常（' + String(taskId) + ' → ' + String(lifecycle) + '）：' + msg)
    return { ok: false, error: msg }
  }
}

async function syncWorkspaceLifecycle(rec, taskId, lifecycle, hasWs, deps) {
  let mark = null
  if (hasWs === 'if_started') {
    if (!rec || (!rec.workspace && !(Array.isArray(rec.segments) && rec.segments.length))) return null
    hasWs = 'if_present'
  }
  let shouldMark = !!hasWs
  if (hasWs === 'if_present' && deps && typeof deps.call === 'function') {
    try {
      const probe = await deps.call('context', { logical_run_id: String(taskId || '') })
      shouldMark = !!(probe && probe.ok ? probe.workspace : (!(probe && probe.notFound) && rec && rec.workspace))
    } catch (e) { shouldMark = !!(rec && rec.workspace) }
  }
  if (shouldMark && lifecycle) mark = await markWorkspaceLifecycle(taskId, lifecycle, deps)
  if (!rec) return mark
  const opts = mark && mark.ok
    ? { fallbackWs: mark.workspace || undefined, clearSyncError: true, targetLifecycle: lifecycle }
    : (mark && !mark.ok && !mark.notFound && !mark.skipped
        ? { syncError: mark.error || 'workspace setLifecycle 失败', targetLifecycle: lifecycle }
        : undefined)
  await refreshWorkspaceContext(rec, taskId, deps, opts)
  return mark
}

function wsFailSuffix(hasWs, mark) {
  if (!hasWs || (mark && mark.skipped)) return ''
  return mark && mark.ok ? '，workspace 已标 FAILED' : '，workspace 同步 FAILED 失败（' + ((mark && mark.error) || '未知') + '）'
}

function resolveFinalWorkspaceLifecycle(rec, gateOutcome, evidenceFailed, canon, stopReason, lifecycleFor) {
  if (gateOutcome && gateOutcome.blocked) return 'BLOCKED'
  if (evidenceFailed || (gateOutcome && gateOutcome.rerun_failed)) return 'FAILED'
  const st = rec && rec.lifecycle && rec.lifecycle.state
  if (st && st !== 'RUNNING' && st !== 'READY') return st
  return lifecycleFor(
    gateOutcome && gateOutcome.finalCanon !== undefined ? gateOutcome.finalCanon : canon,
    (gateOutcome && gateOutcome.finalStopReason) || stopReason,
  )
}

function attOrderK(id) {
  const m = /^a\d+k(\d+)$/.exec(String(id || ''))
  return m ? Number(m[1]) : null
}

function nonNegInt(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && Math.trunc(v) === v ? v : null
}

function latestStoreAttempts(records) {
  if (!records) return []
  const list = Array.isArray(records) ? records : (Array.isArray(records.records) ? records.records : [])
  const byId = new Map()
  for (const r of list) {
    if (!r || typeof r !== 'object') continue
    const rid = String(r.record_id || '')
    const v = rid.indexOf('attempt:') === 0 ? (r.body && r.body.value) : (r.attempt_id && r.node ? r : null)
    if (!v || !v.attempt_id) continue
    const key = String(v.attempt_id)
    const rev = Number(r.record_revision || 0)
    const cur = byId.get(key)
    if (!cur || rev >= cur.rev) byId.set(key, { rev, v })
  }
  return Array.from(byId.values(), (x) => x.v)
}

function attemptTs(a) {
  if (!a || typeof a !== 'object') return 0
  const s = a.ended_at || a.started_at
  if (typeof s === 'string' && s) {
    const p = Date.parse(s)
    if (Number.isFinite(p)) return p
  }
  return Number.isFinite(Number(a.completed_at)) ? Number(a.completed_at) : 0
}

function sortAttemptsChrono(list) {
  return list.map((a, idx) => ({ a, idx })).sort((x, y) => {
    const sa = Number(x.a && x.a.segment) || 0
    const sb = Number(y.a && y.a.segment) || 0
    if (sa !== sb) return sa - sb
    const ka = attOrderK(x.a && x.a.attempt_id)
    const kb = attOrderK(y.a && y.a.attempt_id)
    if (ka !== null && kb !== null && ka !== kb) return ka - kb
    const ta = attemptTs(x.a)
    const tb = attemptTs(y.a)
    if (ta !== tb) return ta - tb
    return x.idx - y.idx
  }).map((x) => x.a)
}

function attachReworkDisplay(out) {
  const sp = []
  if (out.rework_source === 'segment_scan') sp.push(['rdSegmentScan'])
  else if (out.rework_count === null) sp.push(['dashReworkUnknown'])
  else if (out.rework_count > 0) sp.push([out.is_supplement ? 'dashSupplementCount' : 'dashReworkCount', { n: out.rework_count }])
  else sp.push(['dashFirstRun'])
  if (out.technical_retry_count > 0) sp.push(['dashTechRetryCount', { n: out.technical_retry_count }])
  if (out.item_count > 0) sp.push(['dashExpertItemCount', { n: out.item_count }])
  const ip = []
  if (out.item_count > 0) ip.push(['rdIndexItem', { n: out.item_count }])
  if (out.call_count > 0) ip.push(['rdIndexCall', { n: out.call_count }])
  if (out.logical_count > 0) ip.push(['rdIndexLogical', { n: out.logical_count }])
  if (out.mechanical_count > 0) ip.push(['rdIndexMechanical', { n: out.mechanical_count }])
  if (out.scan_count > 0) ip.push(['rdIndexScan', { n: out.scan_count }])
  if (out.other_count > 0) ip.push(['rdIndexOther', { n: out.other_count }])
  out.summary_parts = sp
  out.index_parts = ip
  return out
}

// WFM-595：业务回退/补研次数与执行索引分类的权威只读投影（不改写输入与落盘档案）。
// 口径优先级：segment_scan 保持未知 → 多活跃段歧义保持未知 → 权威引擎控制流 history
// → 权威预算 budgetUsed / dashboard.budget_used → 冻结蓝图 countRound 已执行边回放
// → 显式 retry_kind 标记 → 未知（绝不按索引总行数 max-1 或盲滤 kind 猜测）。
function reworkSummaryOf(lr, getRun, opts) {
  const empty = {
    rework_count: null, rework_source: 'unknown', is_supplement: false,
    technical_retry_count: 0, index_total: 0,
    call_count: 0, item_count: 0, logical_count: 0, mechanical_count: 0, scan_count: 0, other_count: 0,
  }
  if (!lr || typeof lr !== 'object') return attachReworkDisplay({ ...empty })
  const o = opts && typeof opts === 'object' ? opts : {}
  const segs = (lr.segments || []).filter((s) => s && s.run_id != null)
  const actSegs = segs.filter((s) => s.active === true)
  const ambiguousActive = actSegs.length > 1
  const seg = actSegs.length === 1 ? actSegs[0] : (actSegs.length === 0 && segs.length ? segs[segs.length - 1] : null)
  const run = ambiguousActive ? null : (typeof getRun === 'function' ? (seg ? getRun(seg.run_id) : null) : (getRun && typeof getRun === 'object' ? getRun : null))

  const rawAttempts = Array.isArray(lr.node_attempts) ? lr.node_attempts : []
  const storeAttempts = latestStoreAttempts(o.records)
  const storeById = new Map()
  for (const a of storeAttempts) if (a && a.attempt_id) storeById.set(String(a.attempt_id), a)
  const indexList = rawAttempts.length ? rawAttempts : storeAttempts
  const out = { ...empty, index_total: indexList.length }
  for (const a of indexList) {
    if (!a || typeof a !== 'object') { out.other_count++; continue }
    if (a.evidence_source === 'segment_scan') { out.scan_count++; continue }
    const k = a.kind || (a.attempt_id && storeById.get(String(a.attempt_id)) && storeById.get(String(a.attempt_id)).kind) || ''
    if (k === 'item') out.item_count++
    else if (k === 'logical') out.logical_count++
    else if (k === 'call') out.call_count++
    else if (k === 'mechanical') out.mechanical_count++
    else out.other_count++
  }

  const histTech = run && Array.isArray(run.history)
    ? run.history.filter((h) => h && typeof h === 'object' && h.on === 'technical').length
    : 0
  const rkSource = storeAttempts.length ? storeAttempts : rawAttempts
  const seenAtt = new Set()
  let attTech = 0
  for (const a of rkSource) {
    if (!a || typeof a !== 'object') continue
    const aid = a.attempt_id ? String(a.attempt_id) : ''
    if (aid) { if (seenAtt.has(aid)) continue; seenAtt.add(aid) }
    if (a.retry_kind === 'technical_retry') attTech++
  }
  out.technical_retry_count = histTech + attTech

  const snaps = Array.isArray(lr.snapshots) ? lr.snapshots : []
  const activeSnaps = snaps.filter((s) => s && s.active === true)
  const snap = activeSnaps.length === 1 ? activeSnaps[0] : (snaps.length ? snaps[snaps.length - 1] : null)
  const dsl = o.dsl || (snap && snap.workflow && snap.workflow.dsl) || null
  const edges = dsl && Array.isArray(dsl.edges) ? dsl.edges : null
  const crEdges = edges
    ? edges.filter((e) => e && e.countRound === true && e.from && e.to && e.outcome !== undefined && e.outcome !== null)
    : []
  const hasFailureEdge = !!(edges && edges.some((e) => e && e.on === 'failure'))
  out.is_supplement = String(lr.template_id || '') === 'wf-explore'
    || !!(dsl && String(dsl.id || '') === 'wf-explore')
    || (crEdges.length > 0 && crEdges.every((e) => String(e.outcome) === 'NEEDS_RESEARCH'))

  if (out.scan_count > 0) {
    out.rework_count = null
    out.rework_source = 'segment_scan'
    return attachReworkDisplay(out)
  }
  if (ambiguousActive) {
    out.rework_count = null
    out.rework_source = 'unknown'
    return attachReworkDisplay(out)
  }

  const runBu = nonNegInt(run && run.budgetUsed)
  const dashBu = nonNegInt(o.dashboard && o.dashboard.budget_used)
  const hist = run && Array.isArray(run.history) ? run.history : null
  const legacyRejects = hist ? hist.filter((h) => h && typeof h === 'object' && h.verdict === 'REJECTED').length : 0
  if (!crEdges.length && hasFailureEdge && legacyRejects > 0) {
    out.rework_count = legacyRejects
    out.rework_source = 'history'
    return attachReworkDisplay(out)
  }
  const hasHistFlow = !!(hist && (
    hist.some((h) => h && typeof h === 'object' && typeof h.countRound === 'boolean')
    || (hist.length === 0 && runBu === 0)
  ))
  if (hasHistFlow) {
    const hc = hist.filter((h) => h && typeof h === 'object' && h.countRound === true && h.halted !== true).length
    out.rework_count = runBu !== null && runBu > hc ? runBu : hc
    out.rework_source = 'history'
    return attachReworkDisplay(out)
  }
  if (runBu !== null && !(hasFailureEdge && !crEdges.length)) {
    out.rework_count = runBu
    out.rework_source = 'budget'
    return attachReworkDisplay(out)
  }
  if (dashBu !== null && !(hasFailureEdge && !crEdges.length)) {
    out.rework_count = dashBu
    out.rework_source = 'budget'
    return attachReworkDisplay(out)
  }
  if (edges) {
    if (!crEdges.length) {
      if (hasFailureEdge) {
        const nodeCounts = new Map()
        let maxN = 0
        for (const a of indexList) {
          if (!a || !a.node || a.kind === 'item') continue
          const c = (nodeCounts.get(a.node) || 0) + 1
          nodeCounts.set(a.node, c)
          if (c > maxN) maxN = c
        }
        if (maxN <= 1) {
          out.rework_count = 0
          out.rework_source = 'blueprint_trace'
          return attachReworkDisplay(out)
        }
      } else {
        out.rework_count = 0
        out.rework_source = 'blueprint_trace'
        return attachReworkDisplay(out)
      }
    } else {
      const crMap = new Map()
      for (const e of crEdges) {
        const k = String(e.from) + '\0' + String(e.outcome)
        let targets = crMap.get(k)
        if (!targets) { targets = new Set(); crMap.set(k, targets) }
        targets.add(String(e.to))
      }
      const tracePool = (storeAttempts.length ? storeAttempts : rawAttempts).filter((a) => a && typeof a === 'object' && a.node && a.kind !== 'item')
      const ordered = sortAttemptsChrono(tracePool)
      const usedTargets = new Set()
      let count = 0
      let pendingRework = false
      for (let i = 0; i < ordered.length; i++) {
        const a = ordered[i]
        const st = a.status ? String(a.status) : ''
        if (st === 'running' || st === 'failed' || st === 'rejected' || st === 'interrupted') continue
        if (a.outcome === undefined || a.outcome === null) continue
        const targets = crMap.get(String(a.node) + '\0' + String(a.outcome))
        if (!targets) continue
        // WFM-595 审查 R1-④：退回类 outcome 落地后必须找到真实执行的目标节点。
        // 退回行之后还有未消费的后续行但目标从未出现 = 证据不足（如实显示未知，不把
        // 无关节点当已执行返工）；之后没有任何后续行 = 回合在该退回处终止（如
        // MAX_ROUNDS_REACHED halted），是合法收束，不计次也不算证据不足。
        let matched = false
        for (let j = i + 1; j < ordered.length; j++) {
          if (!usedTargets.has(j) && targets.has(String(ordered[j].node))) {
            usedTargets.add(j)
            count++
            matched = true
            break
          }
        }
        if (matched) continue
        if (i === ordered.length - 1) continue
        if (!ordered.some((x, j) => j > i && !usedTargets.has(j))) continue
        pendingRework = true
      }
      if (pendingRework) {
        out.rework_count = null
        out.rework_source = 'unknown'
        return attachReworkDisplay(out)
      }
      out.rework_count = count
      out.rework_source = 'blueprint_trace'
      return attachReworkDisplay(out)
    }
  }
  const nonItemRk = rkSource.filter((a) => a && typeof a === 'object' && a.kind !== 'item')
  if (nonItemRk.some((a) => a.retry_kind === 'normal' || a.retry_kind === 'business_rework' || a.retry_kind === 'technical_retry')) {
    out.rework_count = nonItemRk.filter((a) => a.retry_kind === 'business_rework').length
    out.rework_source = 'retry_kind'
    return attachReworkDisplay(out)
  }
  return attachReworkDisplay(out)
}



// WFM-595 审查 R4/R5：逐次 Store 证据按页读取，末页成功才返回；任一分页失败即整体
// 放弃（返回 null），宿主保留原索引证据，不把已读前缀当作完整归档。
async function collectAttemptEvidence(fetchPage, runId) {
  const rows = []
  for (let off = 0; ;) {
    let r
    try { r = await fetchPage({ logical_run_id: runId, attempts_only: true, offset: off }) } catch (e) { return null }
    if (!r || !r.ok) return null
    rows.push(...(r.attempts || []))
    if (r.next_offset == null) return { records: rows }
    off = r.next_offset
  }
}

module.exports = {
  collectAttemptEvidence,
  conversationRunsOf,
  reworkSummaryOf,
  dashboardProjectionOf, logicalRunPayload, logicalSummaryOf, unstartedIsolationRuns, runFromDisk, logicalRunFromDisk,
  mergeWorkspaceSnapshot, refreshWorkspaceContext, markWorkspaceLifecycle, syncWorkspaceLifecycle,
  wsFailSuffix, resolveFinalWorkspaceLifecycle,
}
