// WFM-67：界面续跑边界。身份仅取原 Run 的冻结配置；执行复用宿主 wf_run。
// 不启动模型、不签发 Proof、不猜测或创建 Agent。每个插件加载实例有自己的提交锁。
'use strict'

const pending = new Map()
const foreground = new Map()
const fail = message => ({ ok: false, errors: [{ at: '$', message }] })
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const MODEL_REQUIRED_CODES = new Set(['PROBE_FAILED', 'MODEL_UNAVAILABLE'])
const UNSTARTED_BLOCKED_CODES = new Set(['PROBE_FAILED', 'PREFLIGHT_BLOCKED', 'PREFLIGHT_GATE_FAILED', 'LEGACY_MECHANICAL_SNAPSHOT'])
const UNRESUMABLE_CODES = {
  NEEDS_REDEFINE: 'NEEDS_REDEFINE：须重定义基线，不能从原运行恢复。',
  EVALUATION_BASELINE_RESUME_LOST: '评价基线已冻结，但缺少可核验的恢复入口，请在原会话确认后恢复。',
  LEGACY_MECHANICAL_SNAPSHOT: '冻结定义缺少机械资格节点，请用当前建设模板另起运行。',
}
const messageOf = value => {
  if (typeof value === 'string') return value
  return value && (value.error || (value.errors || []).map(e => e.message).join(';')) || '续跑未启动，请刷新后重试。'
}

// 唯一事实源：判定 BLOCKED 运行的可恢复性、是否必改模型与权威入口节点（零猜测、fail-closed）。
function resolveRecovery(rec, parked) {
  if (!rec || !rec.lifecycle || rec.lifecycle.state !== 'BLOCKED' || rec.terminal) return null
  const code = String(rec.lifecycle.reason && rec.lifecycle.reason.code || '')
  const first = (rec.snapshots || []).find(s => s && s.revision === 1)
  const dsl = first && first.workflow && object(first.workflow.dsl) ? first.workflow.dsl : null
  const nodeIds = new Set(((dsl && dsl.nodes) || []).map(n => n && n.id).filter(Boolean))
  const hasNode = id => typeof id === 'string' && id.length > 0 && nodeIds.has(id)
  const seed = parked && object(parked.recovery_seed) ? parked.recovery_seed : null
  const parkedNode = hasNode(seed && seed.entry) ? seed.entry : (hasNode(parked && parked.node) ? parked.node : null)
  const requiresModel = MODEL_REQUIRED_CODES.has(code)
  const blocked = (reason, entry = null) => ({
    plan: {
      resumable: false,
      requires_model_override: false,
      allow_model_override: false,
      entry_node: entry,
      reason_code: code,
      blocked_reason: reason,
    },
    pendingDecision: null,
    needEntry: false,
  })
  if (!dsl) return blocked('原运行缺少冻结工作流，无法续跑。')
  if (Object.hasOwn(UNRESUMABLE_CODES, code)) return blocked(UNRESUMABLE_CODES[code])
  // 探针失败可能出现在人工决定续跑前；沿用已核验的 UI 选择，不补造选择。
  if (parked && parked.decision_id) {
    const previous = [...(rec.control_events || [])].reverse().find(e => e.type === 'ui_resume_requested' && e.action === 'decision' && e.decision_id === parked.decision_id)
    if (!previous) return blocked('该运行仍有未完成的人工决定，请在原会话携原 decision_id 与选择恢复。', parkedNode)
    return {
      plan: {
        resumable: true,
        requires_model_override: requiresModel,
        allow_model_override: true,
        entry_node: parkedNode,
        reason_code: code,
        blocked_reason: null,
      },
      pendingDecision: previous,
      needEntry: false,
    }
  }
  if (code === 'PROBE_FAILED') {
    return {
      plan: {
        resumable: true,
        requires_model_override: true,
        allow_model_override: true,
        entry_node: parkedNode,
        reason_code: code,
        blocked_reason: null,
      },
      pendingDecision: null,
      needEntry: Boolean(parkedNode),
    }
  }
  let entry = null
  if (code === 'EVALUATION_BASELINE_RESUME_START_FAILED' || code === 'EVALUATION_BASELINE_RESUME_FAILED') {
    entry = parkedNode
  } else if (/^EVALUATION_BASELINE_/.test(code)) {
    const producer = dsl.evaluationBaseline && dsl.evaluationBaseline.producerNode
    entry = hasNode(producer) ? producer : parkedNode
  } else if (code === 'GATE_SYNC_DIRTY') {
    entry = takeoverEntry(dsl)
    if (!entry || !object(seed?.results)) return blocked('缺少接管续跑现场，不能跳过审核和测试。', entry)
  } else if (/^GATE_/.test(code)) {
    entry = parkedNode || (hasNode('uat') ? 'uat' : null)
  } else if (code === 'PREFLIGHT_BLOCKED' || code === 'PREFLIGHT_GATE_FAILED') {
    entry = parkedNode || (hasNode('preflight') ? 'preflight' : null)
  } else {
    entry = parkedNode
  }
  if (!entry) return blocked('缺少可核验的恢复入口，请在原会话确认后恢复。')
  return {
    plan: {
      resumable: true,
      requires_model_override: requiresModel,
      allow_model_override: true,
      entry_node: entry,
      reason_code: code,
      blocked_reason: null,
    },
    pendingDecision: null,
    needEntry: true,
  }
}

function recoveryPlan(rec, parked) {
  const resolved = resolveRecovery(rec, parked)
  return resolved ? resolved.plan : null
}

function recoverySource(parked, checkpoint, entry) {
  const seed = parked && object(parked.recovery_seed) ? parked.recovery_seed : null
  const ck = checkpoint && object(checkpoint) && !checkpoint.degraded && typeof checkpoint.entry === 'string' && checkpoint.entry ? checkpoint : null
  const matchCk = ck && (!entry || ck.entry === entry) ? ck : null
  const pickObj = (...vals) => vals.find(v => object(v)) || null
  const pickArr = (...vals) => vals.find(v => Array.isArray(v)) || null
  const pickNum = (k, ...vals) => {
    for (const v of vals) if (v && typeof v[k] === 'number') return v[k]
    return undefined
  }
  const pickStr = (k, ...vals) => {
    for (const v of vals) if (v && typeof v[k] === 'string' && v[k]) return v[k]
    return undefined
  }
  return {
    results: pickObj(seed && seed.results, parked && parked.results, matchCk && matchCk.results),
    history: pickArr(seed && seed.history, parked && parked.history, matchCk && matchCk.history),
    round: pickNum('round', seed, parked, matchCk),
    budgetUsed: pickNum('budgetUsed', seed, parked, matchCk),
    maxRounds: pickNum('maxRounds', seed, parked, matchCk),
    decisionSeq: pickNum('decisionSeq', seed, parked, matchCk),
    feedback: pickStr('feedback', seed, parked, matchCk),
    technical_budget: pickObj(seed && seed.technical_budget, parked && parked.technical_budget, checkpoint && checkpoint.technical_budget),
  }
}

function submit(a, h) {
  const rec = h.rec
  const state = rec.lifecycle.state
  const taskId = rec.task_id
  if (pending.has(taskId)) return fail('该运行已有界面提交正在处理，请等待状态更新，勿重复提交。')
  if (foreground.has(taskId)) return fail('上一执行段仍在整理结果或核验门禁，请稍后刷新重试。')
  if (h.latest !== rec || rec.terminal || (a.action === 'decision' ? state !== 'WAITING_HUMAN' : state !== 'BLOCKED')) return fail('运行状态已前进或不适用此操作（' + state + '），请刷新后重试。')
  const lastSeg = rec.segments.at(-1)
  const snapshot = rec.snapshots.find(s => s.active) || rec.snapshots.at(-1)
  if (!snapshot || Number(a.snapshot_revision) !== snapshot.revision || String(a.run_id || '') !== String(lastSeg && lastSeg.run_id || '')) return fail('运行版本或执行段已变化，请刷新后重试。')
  const first = rec.snapshots.find(s => s.revision === 1)
  const config = first && first.config || {}
  const ownerId = config.execution_session_id
  const registry = h.agents
  if (!ownerId || !registry || typeof registry.get !== 'function' || typeof registry.withInitiator !== 'function') return fail('原运行缺少可核验的执行会话归属，无法从界面续跑；请在原会话中恢复。旧记录不会被改写。')
  const owner = registry.get(ownerId)
  if (!owner || !owner.session || owner.session.id !== ownerId || owner.id !== ownerId) return fail('原执行会话当前未加载或已退出，请先打开原会话，再重试；不会改用其他会话。')
  if (!first.workflow || !object(first.workflow.dsl)) return fail('原运行缺少冻结工作流，无法续跑。')
  const args = { ...config, dsl: JSON.parse(JSON.stringify(first.workflow.dsl)), taskId }
  // 当前段恢复种子与最终结果预算优先；无结果时沿用暂停恢复的检查点预算。
  const seedBudget = h.parked && object(h.parked.recovery_seed) && object(h.parked.recovery_seed.technical_budget) ? h.parked.recovery_seed.technical_budget : null
  const budget = seedBudget || (h.parked && h.parked.technical_budget) || (h.checkpoint && h.checkpoint.technical_budget)
  if (budget) args.technical_budget = budget
  delete args.execution_session_id
  let decision = a
  if (a.action === 'recover') {
    const resolved = resolveRecovery(rec, h.parked)
    if (!resolved || !resolved.plan.resumable) return fail((resolved && resolved.plan.blocked_reason) || '该受阻状态不可直接恢复。')
    const hasRawOverrides = a.model_overrides !== undefined && a.model_overrides !== null
    if (hasRawOverrides && !object(a.model_overrides)) return fail('模型覆盖参数格式无效。')
    const rawEntries = hasRawOverrides ? Object.entries(a.model_overrides) : []
    if (resolved.plan.requires_model_override && !rawEntries.length) return fail('请先选择要更换的服务商 / 模型。')
    if (rawEntries.length) {
      // 不从浏览器透传额外参数；仅允许非空的模型绑定变更。
      const overrides = {}
      const nodeIds = new Set((first.workflow.dsl.nodes || []).map(n => n.id))
      for (const [node, binding] of rawEntries) {
        if (node !== '$default' && !nodeIds.has(node)) return fail('未知模型覆盖节点：' + node)
        if (!object(binding) || (!binding.provider && !binding.model) || Object.keys(binding).some(k => !['provider', 'model'].includes(k) || typeof binding[k] !== 'string')) return fail('模型覆盖参数不完整：' + node)
        overrides[node] = { ...binding }
      }
      args.model_overrides = overrides
    }
    if (resolved.pendingDecision) {
      decision = resolved.pendingDecision
    } else if (resolved.needEntry) {
      args.entry = resolved.plan.entry_node
      const src = recoverySource(h.parked, h.checkpoint, args.entry)
      if (src.results) {
        const seeded = JSON.parse(JSON.stringify(src.results))
        delete seeded[args.entry]
        if (Object.keys(seeded).length) args.results = seeded
      }
      if (src.history) args.history = JSON.parse(JSON.stringify(src.history))
      if (src.feedback !== undefined) args.feedback = src.feedback
      if (src.technical_budget) args.technical_budget = JSON.parse(JSON.stringify(src.technical_budget))
      for (const k of ['round', 'budgetUsed', 'maxRounds', 'decisionSeq']) {
        const argKey = k === 'round' ? 'startRound' : k
        if (typeof src[k] === 'number') args[argKey] = src[k]
      }
    }
  }
  if (a.action === 'decision' || decision !== a) {
    const parked = h.parked
    if (!parked || !parked.decision_id || String(decision.decision_id) !== parked.decision_id) return fail('decision_id 已变化或无可提交的决策包，请刷新后重试。')
    const options = (parked.decision_package && parked.decision_package.options) || []
    if (!options.some(o => o && o.id === decision.user_choice)) return fail('请选择当前决策包中的有效选项。')
    args.decision_id = parked.decision_id
    args.user_choice = decision.user_choice
    args.feedback = typeof decision.reason === 'string' ? decision.reason.trim() : ''
  }
  const initiator = { source: 'ui', execution_session_id: ownerId }
  const event = { action: a.action, decision_id: args.decision_id || null, user_choice: args.user_choice || null, reason: args.feedback || '', initiator, snapshot_revision: snapshot.revision }
  const before = { lifecycle: rec.lifecycle, terminal: rec.terminal, segments: rec.segments.length }
  const restoreUnstarted = () => {
    const code = rec.lifecycle.reason && rec.lifecycle.reason.code
    if (rec.segments.length === before.segments && rec.lifecycle.state === 'FAILED' && ['WORKSPACE_ALLOCATE_FAILED', 'NODE_ISOLATION_UNAVAILABLE', 'ENGINE_START_FAILED'].includes(code)) { rec.lifecycle = before.lifecycle; rec.terminal = before.terminal }
  }
  pending.set(taskId, event)
  h.event('ui_resume_requested', event)
  return new Promise(resolve => {
    let started = false
    const ui = {
      initiator,
      onStarted(runId) { started = true; resolve({ ok: true, action: a.action, logical_run_id: rec.logical_run_id, run_id: runId, state: 'RUNNING' }) },
    }
    let running
    try { running = registry.withInitiator(owner, () => h.execute(args, ui)) } catch (error) { running = Promise.reject(error) }
    Promise.resolve(running).then(value => {
      if (!started) {
        let result = value
        try { if (typeof value === 'string') result = JSON.parse(value) } catch (_) { /* 保留原错误 */ }
        restoreUnstarted()
        const details = result && result.failures && result.failures.map(f => f.provider + '/' + f.model + ': ' + (f.message || f.code)).join('; ')
        const blockerText = result && (result.detail || (Array.isArray(result.blockers) ? result.blockers.join('; ') : result.blockers) || (Array.isArray(result.reasons) ? result.reasons.join('; ') : result.reasons))
        const message = result && result.blocked ? details || (blockerText ? String(blockerText) : '') || '模型探针或恢复条件未通过，请修改后重试。' : messageOf(result)
        h.event('ui_resume_failed', { ...event, message })
        resolve(fail(message))
      }
    }, error => {
      const message = String(error && error.message || error)
      if (!started) restoreUnstarted()
      h.event('ui_resume_failed', { ...event, message })
      if (!started) resolve(fail(message))
    }).finally(() => { if (pending.get(taskId) === event) pending.delete(taskId) })
  })
}

// 只跟踪原工具的完整前台生命周期，不改变工具之间的既有启动裁决。
// UI 必须等 Proof / baseline / integration 等后处理全部收束，不能抢过暂写的等待状态。
function execute(run, args, ui) {
  const taskId = String(args && args.taskId || '')
  if (ui) return run(args, ui)
  if (pending.has(taskId)) return Promise.resolve('错误：界面续跑正在处理，请等待。')
  const active = foreground.get(taskId) || new Set()
  const token = {}
  active.add(token); foreground.set(taskId, active)
  const release = () => { active.delete(token); if (!active.size && foreground.get(taskId) === active) foreground.delete(taskId) }
  try { return Promise.resolve(run(args)).finally(release) } catch (error) { release(); throw error }
}

function config(args, parent, roleDir) {
  const value = { roleDir: args.roleDir || roleDir, execution_session_id: parent.session && parent.session.id }
  for (const key of ['runDir', 'baseBranch', 'issueRef', 'issueTitle', 'issueBody', 'issueComments', 'requirement', 'resource_kind', 'issuePath', 'specPath', 'technical_budget', 'retry_policy_overrides', 'run_baseline', 'env_store', 'multicaTaskId', 'multicaProfile', 'multicaWorkspaceId']) if (args[key] !== undefined && args[key] !== null && args[key] !== '') value[key] = args[key]
  for (const [key, alias] of [['run_baseline', 'runBaseline'], ['env_store', 'envStore']]) if (args[key] || args[alias]) value[key] = args[key] || args[alias]
  return JSON.parse(JSON.stringify(value))
}

// 与 WFM-81 的 isolation=unavailable 行互斥；展示未开段但可查/可恢复的启动前受阻运行（模型探针 / 机械资格门禁）。
// T2d：逻辑摘要投影由宿主按需传入；投影内核缺失/加载失败时仍返回未起段行，只是不携带摘要字段，
// 不在模块顶层强依赖 dashboard-projection.cjs（避免可选投影损坏拖垮 runs.list/history）。
function unstartedRuns(records, summaryOf) {
  const summaryFn = typeof summaryOf === 'function' ? summaryOf : null
  return Array.from(records).filter(r => !r.segments.length && r.lifecycle.state === 'BLOCKED' && r.lifecycle.reason && UNSTARTED_BLOCKED_CODES.has(r.lifecycle.reason.code) && r.isolation_guarantee !== 'unavailable').map(r => {
    const row = {
      id: 'logical:' + r.logical_run_id, logical_run_id: r.logical_run_id, taskId: r.task_id,
      workflowId: r.template_id, name: r.title, status: 'BLOCKED', logical_state: 'BLOCKED',
      reason: r.lifecycle.reason.code, startedAt: r.created_at, segment: null, segment_count: 0, execution_not_started: true,
    }
    if (summaryFn) row.logical_summary = summaryFn(r)
    return row
  })
}

const cloneJson = v => JSON.parse(JSON.stringify(v))

function seedFromCheckpoint(ck) {
  if (!ck || ck.degraded || !ck.entry) return null
  return {
    entry: String(ck.entry),
    results: object(ck.results) ? cloneJson(ck.results) : {},
    history: Array.isArray(ck.history) ? cloneJson(ck.history) : [],
    round: typeof ck.round === 'number' ? ck.round : 0,
    feedback: typeof ck.feedback === 'string' ? ck.feedback : '',
    budgetUsed: typeof ck.budgetUsed === 'number' ? ck.budgetUsed : 0,
    maxRounds: typeof ck.maxRounds === 'number' ? ck.maxRounds : 0,
    decisionSeq: typeof ck.decisionSeq === 'number' ? ck.decisionSeq : 0,
    ...(ck.technical_budget ? { technical_budget: cloneJson(ck.technical_budget) } : {}),
  }
}

function takeoverEntry(dsl) {
  return (dsl?.nodes || []).find(n => n?.verifyBranch)?.id || null
}

function takeoverSeed(dsl, seed, waitNode) {
  const entry = takeoverEntry(dsl)
  if (!entry || !object(seed?.results)) return null
  const results = cloneJson(seed.results)
  for (const n of dsl.nodes) if (n?.verifyBranch) delete results[n.id]
  for (const e of dsl.edges || []) if (e?.to === '$human-decision') delete results[e.from]
  if (waitNode) delete results[waitNode]
  return { ...seed, entry, results }
}

function seedFromGate(entry, src, value, resultsNow) {
  const num = k => (typeof (src && src[k]) === 'number' ? src[k] : (typeof (value && value[k]) === 'number' ? value[k] : null))
  return {
    entry: entry || null,
    results: object(src && src.results) ? cloneJson(src.results) : (object(resultsNow) ? cloneJson(resultsNow) : null),
    history: Array.isArray(src && src.history) ? cloneJson(src.history) : (Array.isArray(value && value.history) ? cloneJson(value.history) : null),
    round: num('round'),
    budgetUsed: num('budgetUsed'),
    maxRounds: num('maxRounds'),
    decisionSeq: num('decisionSeq'),
    technical_budget: (src && src.technical_budget) ? cloneJson(src.technical_budget) : ((value && value.technical_budget) ? cloneJson(value.technical_budget) : null),
  }
}

module.exports = { submit, execute, config, unstartedRuns, recoveryPlan, seedFromCheckpoint, seedFromGate, takeoverEntry, takeoverSeed }
