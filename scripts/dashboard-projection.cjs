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

module.exports = {
  dashboardProjectionOf, logicalRunPayload, logicalSummaryOf, unstartedIsolationRuns, runFromDisk, logicalRunFromDisk,
  mergeWorkspaceSnapshot, refreshWorkspaceContext, markWorkspaceLifecycle, syncWorkspaceLifecycle,
  wsFailSuffix, resolveFinalWorkspaceLifecycle,
}
