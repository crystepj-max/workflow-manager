// WFM-67：真实 AgentRegistry API + 假引擎/文件边界；不将夹具当作产品 E2E。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { loadHost } from './helpers/load-host.mjs'
import { REPO, DSH_HOME, USER_DIR, SKILL_ROOT, asModelOnlyLlm, makeFs, makeIsolatedSubprocess, sandboxPolicy } from './helpers/fake-services.mjs'
import { recordsAttempt, recordsList, recordsCommit, recordsGet } from '../../../scripts/records-host.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const recordsHostSrc = readFileSync(join(here, '..', '..', '..', 'scripts', 'records-host.mjs'), 'utf8')
const RECORDS_COMMANDS = { commit: recordsCommit, list: recordsList, get: recordsGet, attempt: recordsAttempt }

const require = createRequire(new URL('../package.json', import.meta.url))
const { logicalSummaryOf } = require('../../scripts/dashboard-projection.cjs')
const { AgentRegistry } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-agent')))
const { Context } = await import(pathToFileURL(require.resolve('@deepseek-ai/cordis')))
const BLUEPRINT = {
  id: 'ui-resume-spec', displayName: '界面续跑规格图', entry: 'review', control: { maxRounds: 2 },
  bindings: { models: { review: { provider: 'p', model: 'm1' }, closeout: { provider: 'p', model: 'm1' } } },
  nodes: [
    { id: 'review', profile: 'review', goal: 'review', output: { schema: { type: 'object', properties: { verdict: { type: 'string', enum: ['CONFIRM'] } }, required: ['verdict'] }, outcomePath: '$.verdict' } },
    { id: 'closeout', profile: 'closeout', goal: 'closeout', output: { schema: { type: 'object', properties: { completion_type: { type: 'string' } }, required: ['completion_type'] }, completionPath: '$.completion_type' } },
  ],
  edges: [{ from: 'review', to: 'closeout', outcome: 'CONFIRM' }, { from: 'closeout', to: '$end', on: 'success' }],
}
const waitValue = { status: 'WAITING_HUMAN', node: 'review', reason: 'ESCALATED_DECISION', decision_id: 'd1', decision_package: { why: '请确认', options: [{ id: 'USER_ACCEPTED' }, { id: 'STOP' }], subsequent_effects: {} }, results: { review: { verdict: 'CONFIRM' } } }
const doneValue = { status: 'DONE', results: { review: { verdict: 'CONFIRM' }, closeout: { completion_type: 'USER_ACCEPTED' } }, completion: { type: 'USER_ACCEPTED', node: 'closeout', path: '$.completion_type' } }
const drain = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)) }
async function until(fn) { for (let i = 0; i < 800; i++) { if (fn()) return; await new Promise(r => setTimeout(r, 5)) } throw Error('未收到启动回执') }

async function env(t, { seed = {} } = {}) {
  // T6：结果、Proof 与业务结果由逐次 [vwf-attempt] 事件落入真实 Records Store（临时目录）
  const recordsDir = mkdtempSync(join(tmpdir(), 'vwf-ui-resume-records-'))
  t.after(() => { try { rmSync(recordsDir, { recursive: true, force: true }) } catch { /* ignore */ } })
  const testRecordsHost = (cmd, input) => RECORDS_COMMANDS[cmd]({ ...input, records_dir: recordsDir })
  const ctx = new Context()
  const fiber = await ctx.plugin(AgentRegistry)
  let owner = { id: 'original-session', ctx, session: { id: 'original-session', header: { cwd: REPO } } }
  let detach = ctx.agents.enter(owner, undefined)
  const pending = new Map()
  let startError = null
  const engine = { starts: [], start(req) { if (startError) { const error = startError; startError = null; throw error }; this.starts.push(req); const id = 'ui-run-' + this.starts.length; const result = new Promise(resolve => pending.set(id, resolve)); return { id, result } } }
  const fs = makeFs({ [USER_DIR + '/ui-resume-spec.json']: JSON.stringify(BLUEPRINT), [SKILL_ROOT + '/ui-resume-spec/script.mjs']: '//FROZEN-UI-SCRIPT', [REPO + '/scripts/records-host.mjs']: recordsHostSrc, [REPO + '/packages/dsh-visual-workflow/dist/attempt-ledger.cjs']: readFileSync(join(here, '..', '..', '..', 'scripts', 'attempt-ledger.cjs'), 'utf8'), ...seed })
  const streamModels = []
  let failModel = ''
  const llm = asModelOnlyLlm({ listProviders: () => [{ id: 'p' }], listModels: () => [{ id: 'm1' }, { id: 'm2' }], stream(opts) { streamModels.push(opts.model); return (async function* () { if (opts.model === failModel) yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MODEL_NOT_FOUND', message: 'model unavailable' } } }; else { yield { type: 'text-delta', index: 0, text: 'ok' }; yield { type: 'finish', reason: { kind: 'stop' } } } })() } })
  const sub = makeIsolatedSubprocess({ fs, compileScript: '//FROZEN-UI-SCRIPT', recordsHost: testRecordsHost })
  let holdContext = false
  const heldContexts = []
  const spawn = sub.spawn.bind(sub)
  sub.spawn = spec => {
    const handle = spawn(spec)
    if (holdContext && spec.argv[2] === 'context') {
      const done = handle.done
      handle.done = new Promise(resolve => heldContexts.push(() => resolve(done)))
    }
    return handle
  }
  const releaseContexts = () => { holdContext = false; heldContexts.splice(0).forEach(release => release()) }
  const services = { fs, subprocess: sub, sandboxPolicy, agents: ctx.agents, agentPresets: { serviceFor(agent, name) { assert.equal(agent, owner, '只能使用服务器解析的原 Agent'); return name === 'workflowEngine' ? engine : undefined } }, llm }
  let host = loadHost(services)
  const read = (id = 'task-ui') => JSON.parse(fs._files.get(DSH_HOME + '/visual-workflow/logical-runs/' + encodeURIComponent(id) + '.json'))
  const settle = (id, value) => {
    const resolve = pending.get(id); if (!resolve) return; pending.delete(id)
    // T6：结果与业务结果唯一来源是逐次 [vwf-attempt] 事件；假引擎在结束前按真实脚本格式输出。
    if (value && value.results && typeof value.results === 'object') {
      let k = 0
      for (const [n, res] of Object.entries(value.results)) {
        if (!res || typeof res !== 'object') continue
        k += 1
        host.events.get('workflow/log')({ id }, '[vwf-attempt]' + JSON.stringify({ a: 's', k, n, r: 0, t: 'call' }))
        const ev = { a: 'e', k, n, r: 0, t: 'call', s: 'completed', q: res }
        const node = BLUEPRINT.nodes.find(x => x.id === n)
        const path = node && node.output && (node.output.outcomePath || node.output.completionPath)
        if (path) { const raw = path.indexOf('$.') === 0 ? path.slice(2) : path; let cur = res; for (const key of raw.split('.')) cur = cur && typeof cur === 'object' ? cur[key] : undefined; if (cur !== undefined) { ev.o = cur; ev.u = path } }
        host.events.get('workflow/log')({ id }, '[vwf-attempt]' + JSON.stringify(ev))
      }
    }
    // 让宿主异步加载的逐次账本先消费完事件，再推进到段收尾（与真实引擎日志先于 end 一致）
    setImmediate(() => { resolve({ stopReason: 'completed', value, agentsStarted: 0 }); host.events.get('workflow/end')({ id }, { stopReason: 'completed' }) })
  }
  t.after(async () => { releaseContexts(); for (const id of [...pending.keys()]) settle(id, doneValue); await drain(); detach(); await fiber.dispose() })
  return { fs, engine, owner, registry: ctx.agents, read, settle, streamModels, setFail: m => { failModel = m }, failStartOnce: message => { startError = Error(message) },
    async start(value = waitValue, checkpoints = [], args = {}) { const run = host.definedTools.find(t => t.name === 'wf_run'); const p = ctx.agents.withInitiator(owner, () => run.execute({ templateId: 'ui-resume-spec', taskId: 'task-ui', baseBranch: 'frozen-base', ...args })); await until(() => engine.starts.length === 1); for (const checkpoint of checkpoints) host.events.get('workflow/log')({ id: 'ui-run-1' }, '[pw-ckpt]' + JSON.stringify(checkpoint)); settle('ui-run-1', value); await p; await drain(); return read() },
    checkpoint: (id, tb) => host.events.get('workflow/log')({ id }, '[pw-ckpt]' + JSON.stringify({ c: 'review', tb })),
    holdContext: () => { holdContext = true }, contextHeld: () => heldContexts.length > 0, releaseContexts,
    snapshot: async () => (await host.handlers.get('vwf.logicalRuns.get')({ logical_run_id: 'task-ui' })).record,
    list: () => host.handlers.get('vwf.runs.list')({}),
    call: a => host.handlers.get('vwf.run.control')({ logical_run_id: 'task-ui', run_id: 'ui-run-1', snapshot_revision: 1, ...a }),
    tool: (a, context) => ctx.agents.withInitiator(owner, () => host.definedTools.find(t => t.name === 'wf_run').execute(a, context)),
    coldOwner() { detach(); owner = { ...owner, session: { ...owner.session, header: { ...owner.session.header } } }; detach = ctx.agents.enter(owner, undefined); return owner },
    detachOwner() { detach(); detach = () => {} }, restoreOwner() { detach = ctx.agents.enter(owner, undefined) },
    restart() { host = loadHost(services) },
  }
}

test('WFM-67 界面决定：无 ambient Agent，解析真实原会话；启动回执后同 Run 追加段并保存理由来源', async t => {
  const h = await env(t); const before = await h.start()
  assert.equal(h.registry.currentInitiator(), undefined)
  const out = await h.call({ action: 'decision', decision_id: 'd1', user_choice: 'USER_ACCEPTED', reason: '材料清楚，接受' })
  assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(out.logical_run_id, 'task-ui'); assert.equal(out.run_id, 'ui-run-2')
  assert.equal(h.engine.starts.length, 2); const req = h.engine.starts[1]
  assert.equal(req.parent, h.owner); assert.equal(req.script, '//FROZEN-UI-SCRIPT'); assert.equal(req.args.baseBranch, 'frozen-base')
  assert.equal(req.args.decision_id, 'd1'); assert.equal(req.args.feedback, '材料清楚，接受'); assert.equal(req.args.requireIsolatedNodes, true)
  assert.ok(req.args.routes); assert.equal(req.args.results.review.verdict, 'CONFIRM')
  await drain(); const running = h.read(); assert.equal(running.logical_run_id, before.logical_run_id); assert.equal(running.segments.length, 2)
  assert.equal(running.segments[1].initiator.source, 'ui'); assert.equal(running.segments[1].initiator.execution_session_id, 'original-session')
  assert.deepEqual((await h.snapshot()).segments[1].initiator, running.segments[1].initiator, 'WFM-81 RPC 投影须保留 WFM-67 UI 来源')
  assert.equal(running.human_decisions.at(-1).reason, '材料清楚，接受'); assert.equal(running.human_decisions.at(-1).initiator.source, 'ui')
  h.settle('ui-run-2', doneValue); await drain(); assert.equal(h.read().lifecycle.state, 'COMPLETED'); assert.equal(h.read().business_outcomes.review.outcome, 'CONFIRM')
})

test('WFM-67/70 公开工具第二参数不能伪造 UI 来源或启动回执', async t => {
  const h = await env(t)
  let started = 0
  const pending = h.tool({ templateId: 'ui-resume-spec', taskId: 'task-ui' }, {
    initiator: { source: 'ui', execution_session_id: 'invented' }, onStarted() { started++ },
  })
  await until(() => h.engine.starts.length === 1)
  h.settle('ui-run-1', doneValue); await pending; await drain()
  assert.equal(started, 0)
  assert.equal(h.read().segments[0].initiator, undefined)
  assert.equal(h.read().snapshots[0].config.execution_session_id, 'original-session')
})

test('WFM-67 BLOCKED 改模型：追加修订 → 真探针 → 原 Logical Run 执行', async t => {
  const h = await env(t); h.setFail('m1')
  const run = h.tool({ templateId: 'ui-resume-spec', taskId: 'task-ui' }); await run; await drain()
  assert.equal(h.read().lifecycle.state, 'BLOCKED'); assert.equal(h.engine.starts.length, 0)
  const rows = (await h.list()).runs; assert.equal(rows.length, 1); assert.equal(rows[0].id, 'logical:task-ui'); assert.equal(rows[0].execution_not_started, true); assert.equal(rows[0].segment_count, 0)
  h.setFail(''); const out = await h.call({ action: 'recover', run_id: '', model_overrides: { $default: { provider: 'p', model: 'm2' } } })
  assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(h.engine.starts.length, 1)
  assert.equal((await h.list()).runs.length, 1, '新段出现后不再重复展示尚未启动行')
  assert.ok(h.streamModels.includes('m2')); const req = h.engine.starts[0]
  assert.equal(req.args.model_overrides.review.model, 'm2'); assert.equal(req.parent, h.owner)
  await drain(); assert.equal(h.read().snapshots.length, 2); assert.equal(h.read().snapshots[0].provider_model.review.model, 'm1')
  assert.equal(h.read().segments[0].trigger, 'model_recovery'); assert.equal(h.read().segments[0].initiator.source, 'ui')
  h.settle('ui-run-1', doneValue); await drain()
})

test('WFM-67 失败：精确原 Agent 退出保持现场；原 Agent 返回后可重试', async t => {
  const h = await env(t); await h.start(); h.detachOwner(); const before = h.read()
  const bad = await h.call({ action: 'decision', decision_id: 'd1', user_choice: 'STOP', initiator: { source: 'session', agent_id: 'invented' } })
  assert.equal(bad.ok, false); assert.equal(h.engine.starts.length, 1); assert.deepEqual(h.read(), before)
  h.restoreOwner(); const out = await h.call({ action: 'decision', decision_id: 'd1', user_choice: 'STOP' }); assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(h.engine.starts.length, 2)
  h.settle('ui-run-2', { status: 'STOPPED' }); await drain()
})

test('WFM-67 状态/decision_id/选项/快照过期拒绝，不产生修订或执行段', async t => {
  const h = await env(t); await h.start(); const before = h.read()
  for (const input of [
    { decision_id: 'old', user_choice: 'STOP' }, { decision_id: 'd1', user_choice: 'invented' },
    { decision_id: 'd1', user_choice: 'STOP', snapshot_revision: 99 }, { decision_id: 'd1', user_choice: 'STOP', run_id: 'old' },
    { action: 'recover', model_overrides: { $default: { model: 'm2' } } },
  ]) { const out = await h.call({ action: 'decision', ...input }); assert.equal(out.ok, false, JSON.stringify(out)) }
  assert.equal(h.engine.starts.length, 1); assert.deepEqual(h.read(), before)
})

test('WFM-67 并发/重复提交：同一次 UI 决定仅新建一个段；推进后再次提交明确拒绝', async t => {
  const h = await env(t); await h.start()
  const args = { action: 'decision', decision_id: 'd1', user_choice: 'STOP' }
  const out = await Promise.all([h.call(args), h.call(args)])
  assert.equal(out.filter(r => r.ok).length, 1, JSON.stringify(out)); assert.equal(h.engine.starts.length, 2)
  assert.equal((await h.call(args)).ok, false); h.settle('ui-run-2', { status: 'STOPPED' }); await drain()
  assert.equal((await h.call(args)).ok, false); assert.equal(h.engine.starts.length, 2)
})

test('WFM-67 宿主重载：保留冻结执行会话 ID，重新解析真实 live Agent', async t => {
  const h = await env(t); await h.start(); h.restart()
  const out = await h.call({ action: 'decision', decision_id: 'd1', user_choice: 'STOP' }); assert.equal(out.ok, true, JSON.stringify(out))
  h.settle('ui-run-2', { status: 'STOPPED' }); await drain()
})


test('WFM-67 引擎未启动失败：保留人工等待与失败事实，解除锁后原 Run 可重试', async t => {
  const h = await env(t); await h.start(); h.failStartOnce('模拟启动通道失败')
  const input = { action: 'decision', decision_id: 'd1', user_choice: 'STOP' }
  const failed = await h.call(input); assert.equal(failed.ok, false); assert.match(failed.errors[0].message, /模拟启动通道失败/)
  await drain(); const record = h.read(); assert.equal(record.lifecycle.state, 'WAITING_HUMAN'); assert.equal(record.segments.length, 1)
  assert.ok(record.control_events.some(e => e.type === 'ui_resume_failed' && /模拟启动通道失败/.test(e.message)))
  assert.equal(Object.keys(record.consumed_decisions).length, 0)
  const retry = await h.call(input); assert.equal(retry.ok, true, JSON.stringify(retry)); assert.equal(h.engine.starts.length, 2)
  h.settle('ui-run-2', { status: 'STOPPED' }); await drain()
})

test('WFM-67 旧记录缺会话归属：不猜测、无修订、不派生；仅返回明确兼容限制', async t => {
  const h = await env(t); await h.start(); const path = DSH_HOME + '/visual-workflow/logical-runs/task-ui.json'
  const old = h.read(); delete old.snapshots[0].config.execution_session_id; h.fs._files.set(path, JSON.stringify(old)); h.restart()
  const before = JSON.stringify(old)
  const result = await h.call({ action: 'decision', decision_id: 'd1', user_choice: 'STOP', execution_session_id: 'original-session' })
  assert.equal(result.ok, false); assert.match(result.errors[0].message, /缺少.*会话归属/); assert.equal(h.engine.starts.length, 1)
  assert.equal(JSON.stringify(h.read()), before)
})

test('WFM-67 UI 决定续跑探针失败：不消费决定，改模型恢复保留真实选择和理由', async t => {
  const h = await env(t); await h.start(); h.setFail('m1')
  const failed = await h.call({ action: 'decision', decision_id: 'd1', user_choice: 'USER_ACCEPTED', reason: '接受当前成果' })
  assert.equal(failed.ok, false); assert.match(failed.errors[0].message, /MODEL_NOT_FOUND/); await drain()
  assert.equal(h.read().lifecycle.state, 'BLOCKED'); assert.equal(h.read().segments.length, 1); assert.equal(h.engine.starts.length, 1)
  h.setFail('')
  const result = await h.call({ action: 'recover', model_overrides: { $default: { provider: 'p', model: 'm2' } } })
  assert.equal(result.ok, true, JSON.stringify(result)); const req = h.engine.starts[1]
  assert.equal(req.args.decision_id, 'd1'); assert.equal(req.args.user_choice, 'USER_ACCEPTED'); assert.equal(req.args.feedback, '接受当前成果')
  assert.equal(req.args.model_overrides.review.model, 'm2'); h.settle('ui-run-2', doneValue); await drain()
})


test('WFM-67 原会话冷恢复后的新 Agent 实例：按冻结 ID 精确解析，不复用已退出 parent', async t => {
  const h = await env(t); await h.start(); const original = h.owner; const reloaded = h.coldOwner(); h.restart()
  assert.notEqual(reloaded, original); assert.equal(reloaded.session.id, original.session.id)
  const result = await h.call({ action: 'decision', decision_id: 'd1', user_choice: 'STOP' }); assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(h.engine.starts[1].parent, reloaded); assert.notEqual(h.engine.starts[1].parent, original)
  h.settle('ui-run-2', { status: 'STOPPED' }); await drain()
})

test('WFM-67 工具调用不能通过入参伪装为界面来源', async t => {
  const h = await env(t); await h.start()
  const p = h.tool({ templateId: 'ui-resume-spec', taskId: 'task-ui', decision_id: 'd1', user_choice: 'STOP', initiator: { source: 'ui' }, ui: { source: 'ui' } })
  await until(() => h.engine.starts.length === 2)
  await drain(); assert.equal(h.read().segments[1].initiator, undefined)
  assert.ok(!h.read().control_events.some(e => e.type === 'ui_resume_requested'))
  h.settle('ui-run-2', { status: 'STOPPED' }); await p; await drain()
})


test('WFM-67 原任务的派生 Run 仍保留业务 taskId；引擎拿到真实 Logical Run 身份', async t => {
  const h = await env(t); await h.start(doneValue)
  const p = h.tool({ templateId: 'ui-resume-spec', taskId: 'task-ui' })
  await until(() => h.engine.starts.length === 2); h.settle('ui-run-2', waitValue); await p; await drain()
  const rec = h.read('task-ui#2'); assert.equal(rec.derived_from, 'task-ui')
  const out = await h.call({ logical_run_id: 'task-ui#2', run_id: 'ui-run-2', action: 'decision', decision_id: 'd1', user_choice: 'STOP' })
  assert.equal(out.ok, true, JSON.stringify(out)); assert.equal(out.logical_run_id, 'task-ui#2')
  assert.equal(h.engine.starts[2].args.taskId, 'task-ui'); assert.equal(h.engine.starts[2].args.logical_run_id, 'task-ui#2')
  assert.equal(h.engine.starts[2].args.decision_ref.logical_run_id, 'task-ui#2')
  h.settle('ui-run-3', { status: 'STOPPED' }); await drain()
})


test('WFM-67 原段后处理未收束：即使暂见 WAITING_HUMAN，也不能从 UI 抢先续跑', async t => {
  const h = await env(t)
  const p = h.tool({ templateId: 'ui-resume-spec', taskId: 'task-ui' })
  await until(() => h.engine.starts.length === 1)
  h.holdContext(); h.settle('ui-run-1', waitValue)
  await until(() => h.contextHeld())
  assert.equal((await h.snapshot()).lifecycle.state, 'WAITING_HUMAN')
  const input = { action: 'decision', decision_id: 'd1', user_choice: 'STOP' }
  const premature = await h.call(input)
  assert.equal(premature.ok, false, '必须等原段完整后处理，而非只看过早的等待状态')
  assert.equal(h.engine.starts.length, 1)
  h.releaseContexts(); await p; await drain()
  const retry = await h.call(input); assert.equal(retry.ok, true, JSON.stringify(retry)); assert.equal(h.engine.starts.length, 2)
  h.settle('ui-run-2', { status: 'STOPPED' }); await drain()
})


test('WFM-67 模型恢复参数与不可原样恢复状态拒绝；不通过字段夹带更改归属或入口', async t => {
  const h = await env(t)
  await h.start({ status: 'BLOCKED', node: 'review', results: { review: { verdict: 'CONFIRM' } }, termination: { business_outcome: 'CONFIRM', lifecycle: 'BLOCKED', reason_code: 'NEEDS_REDEFINE', resume_node: 'review', resumable: false } })
  const before = h.read()
  for (const model_overrides of [{}, { unknown: { model: 'm2' } }, { review: { model: 123 } }, { review: { model: 'm2', script: 'invented' } }, { review: { model: 'm2' } }]) {
    const result = await h.call({ action: 'recover', model_overrides, entry: 'closeout', execution_session_id: 'another' })
    assert.equal(result.ok, false, JSON.stringify(result))
  }
  assert.equal(h.engine.starts.length, 1); assert.deepEqual(h.read(), before)
})

test('WFM-67 运行创建后的模板删除不改变冻结续跑；UI 正在执行时工具不能插入另一段', async t => {
  const h = await env(t); await h.start()
  h.fs._files.delete(USER_DIR + '/ui-resume-spec.json')
  const result = await h.call({ action: 'decision', decision_id: 'd1', user_choice: 'STOP' })
  assert.equal(result.ok, true, JSON.stringify(result))
  const concurrent = await h.tool({ dsl: BLUEPRINT, taskId: 'task-ui', decision_id: 'd1', user_choice: 'STOP' })
  assert.match(concurrent, /界面续跑正在处理/); assert.equal(h.engine.starts.length, 2)
  assert.equal(h.engine.starts[1].script, '//FROZEN-UI-SCRIPT')
  h.settle('ui-run-2', { status: 'STOPPED' }); await drain()
})

test('WFM-67 未起段模型受阻投影与 WFM-81 unavailable 投影互斥，不伪造段', () => {
  const { unstartedRuns } = require('../../scripts/ui-resume.cjs')
  const base = { logical_run_id: 'model-only', task_id: 'task', template_id: 't', title: '模型受阻', created_at: 10, segments: [], lifecycle: { state: 'BLOCKED', reason: { code: 'PROBE_FAILED' } } }
  const rows = unstartedRuns([base, { ...base, logical_run_id: 'isolation', isolation_guarantee: 'unavailable' }, { ...base, logical_run_id: 'started', segments: [{ run_id: 'r1' }] }])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, 'logical:model-only'); assert.equal(rows[0].segment_count, 0); assert.equal(rows[0].execution_not_started, true)
  assert.equal(base.segments.length, 0)
})

test('WFM-67/81 同时展示模型受阻与隔离不可用的未起段运行，各一行且无伪造段', async t => {
  const isolation = { logical_run_id: 'other-isolation', task_id: 'other', title: '隔离不可用', isolation_guarantee: 'unavailable', lifecycle: { state: 'BLOCKED', reason: { code: 'PROBE_FAILED' } }, segments: [], snapshots: [], node_attempts: [] }
  const raw = JSON.stringify(isolation)
  const path = DSH_HOME + '/visual-workflow/logical-runs/other-isolation.json'
  const h = await env(t, { seed: { [path]: raw } }); h.setFail('m1')
  await h.tool({ templateId: 'ui-resume-spec', taskId: 'task-ui' }); await drain()
  const rows = (await h.list()).runs
  assert.deepEqual(rows.map(r => r.id).sort(), ['logical:other-isolation', 'logical:task-ui'])
  assert.equal(rows.find(r => r.id === 'logical:other-isolation').isolation_guarantee, 'unavailable')
  for (const row of rows) { assert.equal(row.segment, null); assert.equal(row.segment_count, 0); assert.equal(row.execution_not_started, true) }
  assert.equal(h.engine.starts.length, 0)
  assert.deepEqual(h.read().segments, [])
  assert.equal(h.fs._files.get(path), raw, '只读投影不得改写旧记录')
})

// A1 回归：真实 UI → wf_run → engine 参数链必须继承最新检查点的已耗预算。
test('WFM-67 A1 UI decision preserves latest checkpoint technical budget', async t => {
  const h = await env(t)
  const earlier = { activations: { review: 1 }, auto_ms: 100 }
  const latest = { activations: { review: 3 }, auto_ms: 900 }
  const checkpoint = tb => ({ c: 'review', r: waitValue.results, h: [], rd: 1, bu: 1, mr: 2, ds: 1, tb })
  await h.start({ ...waitValue, technical_budget: latest }, [checkpoint(earlier), checkpoint(latest)])
  const out = await h.call({ action: 'decision', decision_id: 'd1', user_choice: 'USER_ACCEPTED' })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.deepEqual(h.engine.starts[1].args.technical_budget, latest, '续跑必须携带最新已耗预算，不能清零或退回较早检查点')
})

test('WFM-67 A2 engine start failure must not record an effective human decision', async t => {
  const h = await env(t)
  const budget = { activations: { review: 5 }, auto_ms: 1500 }
  await h.start({ ...waitValue, technical_budget: budget }, [{ c: 'review', tb: budget }]); h.failStartOnce('A2 start channel unavailable')
  const input = { action: 'decision', decision_id: 'd1', user_choice: 'STOP' }
  const failed = await h.call(input)
  assert.equal(failed.ok, false)
  await drain()
  const afterFailure = h.read()
  const retry = await h.call(input)
  assert.equal(retry.ok, true, JSON.stringify(retry))
  h.settle('ui-run-2', { status: 'STOPPED' }); await drain()
  const afterRetry = h.read()
  assert.deepEqual(h.engine.starts[1].args.technical_budget, budget, '启动失败重试不得重置预算')
  const decisions = rec => (rec.human_decisions || []).filter(d => d.decision_id === 'd1').length
  const recorded = rec => rec.control_events.filter(e => e.type === 'human_decision_recorded' && e.decision_id === 'd1').length
  const actual = {
    failedState: afterFailure.lifecycle.state, failedSegments: afterFailure.segments.length,
    failedConsumed: Object.keys(afterFailure.consumed_decisions).length,
    failedDecisions: decisions(afterFailure), failedRecordedEvents: recorded(afterFailure),
    retrySegments: afterRetry.segments.length, retryDecisions: decisions(afterRetry), retryRecordedEvents: recorded(afterRetry),
  }
  assert.deepEqual(actual, {
    failedState: 'WAITING_HUMAN', failedSegments: 1, failedConsumed: 0,
    failedDecisions: 0, failedRecordedEvents: 0,
    retrySegments: 2, retryDecisions: 1, retryRecordedEvents: 1,
  }, '未开段的失败只能留下提交/失败事实，不能留下生效决定；重试只能记录一次决定')
})

for (const code of ['MODEL_UNAVAILABLE', 'PROBE_FAILED']) test('WFM-67 A1 latest budget recover ' + code, async t => {
  const h = await env(t)
  const latest = { activations: { review: 4 }, auto_ms: 1200 }
  const ck = tb => ({ c: 'review', r: {}, h: [], rd: 1, tb })
  await h.start({ status: 'BLOCKED', node: 'review', termination: { business_outcome: 'CONFIRM', lifecycle: 'BLOCKED', reason_code: code, resume_node: 'review' } }, [ck({ auto_ms: 10 }), ck(latest)])
  const out = await h.call({ action: 'recover', model_overrides: { review: { model: 'm2' } } })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.deepEqual(h.engine.starts[1].args.technical_budget, latest)
})

test('WFM-67 A1 frozen config aliases and nested values', () => {
  const { config } = require('../../scripts/ui-resume.cjs')
  const args = { retry_policy_overrides: { review: { timeout_ms: 3000 } }, runBaseline: { revision: 2 }, envStore: { key: { value: 'frozen' } } }
  const frozen = config(args, { session: { id: 'owner' } }, 'roles')
  args.retry_policy_overrides.review.timeout_ms = 1
  args.runBaseline.revision = 3; args.envStore.key.value = 'mutated'
  assert.deepEqual(frozen.retry_policy_overrides, { review: { timeout_ms: 3000 } })
  assert.deepEqual(frozen.run_baseline, { revision: 2 })
  assert.deepEqual(frozen.env_store, { key: { value: 'frozen' } })
})

test('WFM-67 frozen tool context survives caller mutation through UI engine chain', async t => {
  const h = await env(t)
  const args = { retry_policy_overrides: { review: { timeout_ms: 3000 } }, runBaseline: { revision: 2 }, envStore: { key: { value: 'frozen' } } }
  await h.start(waitValue, [], args)
  args.retry_policy_overrides.review.timeout_ms = 1; args.runBaseline.revision = 9; args.envStore.key.value = 'changed'
  const out = await h.call({ action: 'decision', decision_id: 'd1', user_choice: 'STOP' })
  assert.equal(out.ok, true, JSON.stringify(out))
  const actual = h.engine.starts[1].args
  assert.deepEqual(actual.retry_policy_overrides, { review: { timeout_ms: 3000 } })
  assert.deepEqual(actual.run_baseline, { revision: 2 })
  assert.deepEqual(actual.env_store, { key: { value: 'frozen' } })
})

test('WFM-67 consecutive UI segments use their own latest budget checkpoints', async t => {
  const h = await env(t)
  const first = { activations: { review: 2 }, auto_ms: 500 }
  const second = { activations: { review: 6 }, auto_ms: 1800 }
  await h.start({ ...waitValue, technical_budget: first }, [{ c: 'review', tb: first }])
  assert.equal((await h.call({ action: 'decision', decision_id: 'd1', user_choice: 'STOP' })).ok, true)
  assert.deepEqual(h.engine.starts[1].args.technical_budget, first)
  h.checkpoint('ui-run-2', second)
  h.settle('ui-run-2', { ...waitValue, decision_id: 'd2', technical_budget: second }); await drain()
  const out = await h.call({ run_id: 'ui-run-2', action: 'decision', decision_id: 'd2', user_choice: 'STOP' })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.deepEqual(h.engine.starts[2].args.technical_budget, second)
  await drain(); assert.equal(h.read().segments.length, 3)
})

test('WFM-67 real generated HD halt budget survives without checkpoint and reload', async t => {
  const { compileBlueprint } = await import('../../../scripts/generate.mjs')
  const { runGeneratedScript, makeAgentScript } = await import('../../../scripts/test/helpers/runtime-harness.mjs')
  const { readFileSync } = await import('node:fs')
  const bp = JSON.parse(readFileSync(new URL('../../../scripts/test/fixtures/outcome-evaluate-mini.json', import.meta.url)))
  const { result } = await runGeneratedScript(compileBlueprint(bp).script, { agent: makeAgentScript({ intake: { go: 'NEXT' }, '/^execute/': { status: 'DONE' }, '/^evaluate/': () => null }) })
  assert.equal(result.status, 'WAITING_HUMAN')
  assert.ok(Object.values(result.technical_budget.activations).some(n => n > 0))
  const h = await env(t); await h.start(result); h.restart(); await drain()
  const out = await h.call({ action: 'decision', decision_id: result.decision_id, user_choice: result.decision_package.options[0].id })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.deepEqual(h.engine.starts[1].args.technical_budget, result.technical_budget)
})

test('WFM-67 final halt budget outranks older checkpoint through failed probe recovery', async t => {
  const h = await env(t)
  const latest = { activations: { review: 7 }, auto_ms: 2200 }
  await h.start({ ...waitValue, technical_budget: latest }, [{ c: 'review', tb: { auto_ms: 50 } }])
  h.setFail('m1')
  const failed = await h.call({ action: 'decision', decision_id: 'd1', user_choice: 'STOP', reason: '保留选择' })
  assert.equal(failed.ok, false)
  h.setFail('')
  const out = await h.call({ action: 'recover', model_overrides: { review: { model: 'm2' } } })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.deepEqual(h.engine.starts[1].args.technical_budget, latest)
  assert.equal(h.engine.starts[1].args.feedback, '保留选择')
})

test('WFM-67 real generated legacy halt carries final budget', async t => {
  const { compileBlueprint } = await import('../../../scripts/generate.mjs')
  const { runGeneratedScript, makeAgentScript } = await import('../../../scripts/test/helpers/runtime-harness.mjs')
  const { readFileSync } = await import('node:fs')
  const bp = JSON.parse(readFileSync(new URL('../../../scripts/test/fixtures/hello-blueprint.json', import.meta.url)))
  const { result } = await runGeneratedScript(compileBlueprint(bp).script, { agent: makeAgentScript({ dispatch: { complete: true }, work: { status: 'completed' }, gate: { verdict: 'PASS' } }) })
  assert.match(result.status, /^AWAITING_HUMAN_/)
  assert.ok(result.technical_budget)
  const h = await env(t); await h.start(result)
  const disk = JSON.parse(h.fs._files.get(DSH_HOME + '/visual-workflow/runs/ui-run-1.json'))
  assert.deepEqual(disk.technical_budget, result.technical_budget)
  const { runFromDisk } = require('../../scripts/dashboard-projection.cjs')
  assert.deepEqual(runFromDisk(disk, { technical_budget: null }).technical_budget, result.technical_budget)
  h.restart(); await drain(); const before = h.read()
  const out = await h.call({ action: 'recover', model_overrides: { review: { model: 'm2' } } })
  assert.equal(out.ok, false, 'legacy 人工等待保持原 UI 状态契约')
  assert.deepEqual(h.read(), before); assert.equal(h.engine.starts.length, 1)
})

test('非模型 BLOCKED（BUSINESS_BLOCKED / AUTO_REWORK_EXHAUSTED）可直接无 model_overrides 恢复并继承上游 results', async t => {
  const h = await env(t)
  await h.start({
    status: 'BLOCKED', node: 'closeout', round: 2, budgetUsed: 1, maxRounds: 2, decisionSeq: 3,
    results: { review: { verdict: 'CONFIRM' }, closeout: { completion_type: 'PARTIAL' } },
    history: [{ round: 1, node: 'review' }],
    termination: { business_outcome: 'BLOCKED', lifecycle: 'BLOCKED', reason_code: 'BUSINESS_BLOCKED', resume_node: 'closeout', resumable: true },
  })
  h.restart(); await drain()
  const snap = await h.snapshot()
  assert.deepEqual(snap.recovery, {
    resumable: true, requires_model_override: false, allow_model_override: true,
    entry_node: 'closeout', reason_code: 'BUSINESS_BLOCKED', blocked_reason: null,
  })
  const out = await h.call({ action: 'recover' })
  assert.equal(out.ok, true, JSON.stringify(out))
  const req = h.engine.starts[1]
  assert.equal(req.args.entry, 'closeout')
  assert.deepEqual(req.args.results, { review: { verdict: 'CONFIRM' } }, '保留上游结果并排除重跑入口自身')
  assert.deepEqual(req.args.history, [{ round: 1, node: 'review' }])
  assert.equal(req.args.startRound, 2)
  assert.equal(req.args.budgetUsed, 1)
  assert.equal(req.args.decisionSeq, 3)
  await drain()
  assert.equal(h.read().snapshots.length, 1, '未改模型不新增快照修订')
  h.settle('ui-run-2', doneValue); await drain()
  assert.equal(h.read().lifecycle.state, 'COMPLETED')
})

test('非模型 BLOCKED 可选附带 model_overrides：生成新版本存档并从权威入口恢复', async t => {
  const h = await env(t)
  await h.start({
    status: 'BLOCKED', node: 'closeout',
    results: { review: { verdict: 'CONFIRM' } },
    termination: { business_outcome: 'EXHAUSTED', lifecycle: 'BLOCKED', reason_code: 'AUTO_REWORK_EXHAUSTED', resume_node: 'closeout', resumable: true },
  })
  const out = await h.call({ action: 'recover', model_overrides: { closeout: { model: 'm2' } } })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(h.engine.starts[1].args.entry, 'closeout')
  assert.equal(h.engine.starts[1].args.model_overrides.closeout.model, 'm2')
  await drain()
  assert.equal(h.read().snapshots.length, 2, '可选变更模型时生成 Rev 2')
})

test('模型类 BLOCKED（MODEL_UNAVAILABLE / PROBE_FAILED）仍强约束必须变更模型', async t => {
  const h = await env(t)
  await h.start({
    status: 'BLOCKED', node: 'review',
    termination: { business_outcome: 'ERR', lifecycle: 'BLOCKED', reason_code: 'MODEL_UNAVAILABLE', resume_node: 'review', resumable: true },
  })
  const snap = await h.snapshot()
  assert.equal(snap.recovery.resumable, true)
  assert.equal(snap.recovery.requires_model_override, true)
  assert.equal(snap.recovery.entry_node, 'review')
  const rejected = await h.call({ action: 'recover' })
  assert.equal(rejected.ok, false)
  assert.match(rejected.errors[0].message, /服务商 \/ 模型/)
  assert.equal(h.engine.starts.length, 1)
  const ok = await h.call({ action: 'recover', model_overrides: { review: { model: 'm2' } } })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.equal(h.engine.starts[1].args.entry, 'review')
})

test('不可恢复与缺入口 BLOCKED（NEEDS_REDEFINE / EVALUATION_BASELINE_RESUME_LOST / COMPLETION_MISSING 无入口）fail-closed 投影并拒绝', async t => {
  const { recoveryPlan, unstartedRuns } = require('../../scripts/ui-resume.cjs')
  const mkRec = (code, extraDsl = {}) => ({
    logical_run_id: 'lr-x', task_id: 't-x', template_id: 'spec', title: 'x', created_at: 1,
    lifecycle: { state: 'BLOCKED', reason: { code } }, terminal: false, segments: [],
    snapshots: [{ revision: 1, active: true, workflow: { dsl: { nodes: [{ id: 'preflight' }, { id: 'confirm' }, { id: 'uat' }], ...extraDsl } } }],
    control_events: [],
  })
  assert.equal(recoveryPlan(mkRec('NEEDS_REDEFINE'), { node: 'confirm' }).resumable, false)
  assert.equal(recoveryPlan(mkRec('EVALUATION_BASELINE_RESUME_LOST'), { node: 'confirm' }).resumable, false)
  assert.equal(recoveryPlan(mkRec('COMPLETION_MISSING'), { node: '' }).resumable, false)
  assert.deepEqual(recoveryPlan(mkRec('EVALUATION_BASELINE_CONFLICT', { evaluationBaseline: { producerNode: 'confirm' } }), { node: '' }), {
    resumable: true, requires_model_override: false, allow_model_override: true,
    entry_node: 'confirm', reason_code: 'EVALUATION_BASELINE_CONFLICT', blocked_reason: null,
  })
  assert.deepEqual(recoveryPlan(mkRec('GATE_LOCK_BUSY'), { node: '' }), {
    resumable: true, requires_model_override: false, allow_model_override: true,
    entry_node: 'uat', reason_code: 'GATE_LOCK_BUSY', blocked_reason: null,
  })
  assert.deepEqual(recoveryPlan(mkRec('PREFLIGHT_BLOCKED'), null), {
    resumable: true, requires_model_override: false, allow_model_override: true,
    entry_node: 'preflight', reason_code: 'PREFLIGHT_BLOCKED', blocked_reason: null,
  })
  const unstarted = unstartedRuns([mkRec('PREFLIGHT_BLOCKED'), mkRec('PREFLIGHT_GATE_FAILED'), mkRec('NEEDS_REDEFINE')], logicalSummaryOf)
  assert.equal(unstarted.length, 2, '仅启动前可查受阻（含 PREFLIGHT_*）进入 unstartedRuns')
  assert.ok(unstarted.every((r) => r.logical_summary && r.logical_summary.lifecycle_state === 'BLOCKED'), 'T2d：未开段行同样携带 logical_summary')
  // 宿主端对 NEEDS_REDEFINE 的 recovery 投影与拒绝
  const h = await env(t)
  await h.start({ status: 'BLOCKED', node: 'review', termination: { business_outcome: 'REDEF', lifecycle: 'BLOCKED', reason_code: 'NEEDS_REDEFINE', resume_node: 'review', resumable: false } })
  const snap = await h.snapshot()
  assert.equal(snap.recovery.resumable, false)
  assert.match(snap.recovery.blocked_reason, /NEEDS_REDEFINE/)
  const rej = await h.call({ action: 'recover' })
  assert.equal(rej.ok, false)
  assert.equal(h.engine.starts.length, 1)
})

test('ui-resume recovery_seed：门禁清空顶层 results 时仍沿 recovery_seed 保留上游结果与预算，检查点作为回退源', async () => {
  const { recoveryPlan, submit } = require('../../scripts/ui-resume.cjs')
  const owner = { id: 'sess-seed', session: { id: 'sess-seed' } }
  const agents = { get: (id) => (id === owner.id ? owner : null), withInitiator: (_a, fn) => fn() }
  const mkRec = (code, tid = 't-seed') => ({
    logical_run_id: 'lr-' + tid, task_id: tid, template_id: 'spec', title: 'seed', created_at: 1,
    lifecycle: { state: 'BLOCKED', reason: { code } }, terminal: false,
    segments: [{ index: 1, run_id: 'run-1', trigger: 'start', status: 'BLOCKED', active: false }],
    snapshots: [{
      revision: 1, active: true,
      workflow: { dsl: { nodes: [{ id: 'confirm' }, { id: 'execute' }, { id: 'test' }, { id: 'uat' }] } },
      config: { taskId: tid, templateId: 'spec', runDir: '.agent-runs/' + tid, execution_session_id: owner.id },
      provider_model: {},
    }],
    control_events: [],
  })
  // 1. 集成门禁受阻：顶层 results 已清空，但 recovery_seed 保留上游 test.result/test.evidence
  const gateParked = {
    id: 'run-1', status: 'BLOCKED', reason: 'GATE_LOCK_BUSY', node: 'uat',
    decision_id: '', decision_package: null, results: null,
    recovery_seed: {
      entry: 'uat',
      results: { test: { result: 'PASS', evidence: 'ok' }, uat: { status: 'READY_FOR_HUMAN' } },
      history: [{ round: 1, stage: 'test' }],
      round: 2, budgetUsed: 1, maxRounds: 3, decisionSeq: 1,
      technical_budget: { retryUsed: 1 },
    },
  }
  const gateRec = mkRec('GATE_LOCK_BUSY', 't-seed-1')
  assert.equal(recoveryPlan(gateRec, gateParked).entry_node, 'uat')
  let captured = null
  const r1 = await submit(
    { action: 'recover', logical_run_id: 'lr-t-seed-1', run_id: 'run-1', snapshot_revision: 1 },
    {
      rec: gateRec, latest: gateRec, parked: gateParked, checkpoint: null, agents,
      event: () => {},
      execute: (args, ui) => { captured = args; ui.onStarted('run-2'); return Promise.resolve('{"runId":"run-2"}') },
    },
  )
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.equal(captured.entry, 'uat')
  assert.deepEqual(captured.results, { test: { result: 'PASS', evidence: 'ok' } })
  assert.deepEqual(captured.history, [{ round: 1, stage: 'test' }])
  assert.equal(captured.startRound, 2)
  assert.deepEqual(captured.technical_budget, { retryUsed: 1 })

  // 2. 无 recovery_seed 时，若 checkpoint 入口匹配也作为回退恢复源
  const ebRec = mkRec('EVALUATION_BASELINE_RESUME_START_FAILED', 't-seed-2')
  const ebParked = { id: 'run-1', status: 'BLOCKED', reason: 'EVALUATION_BASELINE_RESUME_START_FAILED', node: 'execute', results: null }
  const ck = { entry: 'execute', degraded: false, results: { confirm: { contract_digest: 'd1' }, execute: { stale: true } }, history: [{ round: 1 }], round: 1, feedback: 'keep', budgetUsed: 0, maxRounds: 3, decisionSeq: 0 }
  captured = null
  const r2 = await submit(
    { action: 'recover', logical_run_id: 'lr-t-seed-2', run_id: 'run-1', snapshot_revision: 1 },
    {
      rec: ebRec, latest: ebRec, parked: ebParked, checkpoint: ck, agents,
      event: () => {},
      execute: (args, ui) => { captured = args; ui.onStarted('run-2'); return Promise.resolve('{"runId":"run-2"}') },
    },
  )
  assert.equal(r2.ok, true, JSON.stringify(r2))
  assert.equal(captured.entry, 'execute')
  assert.deepEqual(captured.results, { confirm: { contract_digest: 'd1' } })
  assert.equal(captured.feedback, 'keep')
})
