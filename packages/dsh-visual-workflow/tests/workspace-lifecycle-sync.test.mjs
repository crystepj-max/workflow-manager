// WFM-654 回归：工作区摘要生命周期与权威注册表一致性
// 覆盖：有状态注册表下终态（COMPLETED / STOPPED / FAILED）、WAITING_HUMAN、PAUSED、
// BLOCKED（续跑探针失败 / 崩溃残留）、同步异常如实保留不伪造、清理归档后以权威事件为准、
// 重启回载一致，以及历史记录只读零改写兼容。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { loadHost } from './helpers/load-host.mjs'
import { REPO, DSH_HOME, asModelOnlyLlm, makeFs, makeIsolatedSubprocess, sandboxPolicy, USER_DIR, SKILL_ROOT } from './helpers/fake-services.mjs'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const projCore = require(join(here, '..', '..', '..', 'scripts', 'dashboard-projection.cjs'))
const LOGICAL_DIR = DSH_HOME + '/visual-workflow/logical-runs'
const validatorCoreSrc = readFileSync(join(here, '..', '..', '..', 'scripts', 'validate-core.cjs'), 'utf8')

const SPEC_BLUEPRINT = {
  id: 'wfm654-spec', displayName: '工作区同步规格图', description: '', entry: 'explore',
  control: { maxRounds: 9 },
  bindings: { models: { explore: { provider: 'p1', model: 'm1' }, closeout: { provider: 'p1', model: 'm1' } } },
  nodes: [
    { id: 'explore', profile: 'researcher', label: '探索', goal: 'g', output: { schema: { type: 'object', properties: { verdict: { type: 'string', enum: ['PASS'] } }, required: ['verdict'] }, outcomePath: '$.verdict' } },
    { id: 'closeout', profile: 'closeout', label: '收口', goal: 'g', output: { schema: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'] }, completionPath: '$.result' } },
  ],
  edges: [
    { from: 'explore', to: 'closeout', outcome: 'PASS' },
    { from: 'closeout', to: '$end', on: 'success' },
  ],
}

const call = async (handlers, method, args) => handlers.get(method)(args)
const drain = async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r)) }
const readLogical = (fs, id) => {
  const key = LOGICAL_DIR + '/' + encodeURIComponent(id) + '.json'
  const raw = fs._files.get(key)
  assert.ok(raw, '逻辑运行摘要应已落盘：' + key)
  return JSON.parse(raw)
}
async function until(pred, label, ms = 1500) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (pred()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('等待超时：' + label)
}

function makeEngine(idPrefix = 'run-') {
  const pending = []
  return {
    starts: [],
    start(req) {
      this.starts.push(req)
      const id = idPrefix + this.starts.length
      let release = () => {}
      let rejectRun = () => {}
      const result = new Promise((res, rej) => { release = res; rejectRun = rej })
      if (req && req.signal) {
        req.signal.addEventListener('abort', () => {
          release({ stopReason: 'cancelled', value: null, agentsStarted: 0 })
        }, { once: true })
      }
      pending.push({ id, release, rejectRun, req })
      return { id, result }
    },
    end(id, stopReason, value) {
      const p = pending.find((x) => x.id === id)
      if (p) p.release({ stopReason, value: value === undefined ? null : value, agentsStarted: 0 })
    },
    fail(id, err) {
      const p = pending.find((x) => x.id === id)
      if (p) p.rejectRun(err instanceof Error ? err : new Error(String(err)))
    },
  }
}

// 真实有状态 workspace 注册表替身：精确记录调用顺序（setLifecycle vs context）与真实生命周期推进
function makeStatefulWorkspaceRegistry({ failSetLifecycleOn = null, failContextOn = null } = {}) {
  const active = new Map()
  const archived = new Map()
  const eventsByRun = new Map()
  const calls = []
  let seq = 0

  const getEvents = (id) => {
    if (!eventsByRun.has(id)) eventsByRun.set(id, [])
    return eventsByRun.get(id)
  }

  function handle(cmd, payload) {
    const id = String((payload && payload.logical_run_id) || '')
    calls.push({ cmd, id, lifecycle: payload && payload.lifecycle, at: ++seq })
    if (cmd === 'allocate') {
      const existing = active.get(id)
      if (existing) return { ok: true, workspace: { ...existing } }
      const ws = {
        workspace_id: 'ws-' + id,
        workspace_mode: 'ISOLATED_WRITE',
        workspace_path: '/home/workspaces/ws-' + id,
        source_path: '/home/workspaces/ws-' + id + '/source',
        source_revision: 'rev0001',
        work_branch: 'wf/' + id,
        current_head: 'head0001',
        base_commit: 'base0001',
        lifecycle: 'READY',
        created_at: 1000,
      }
      active.set(id, ws)
      getEvents(id).push({ at: 't' + seq, type: 'workspace_allocated', logical_run_id: id, workspace_id: ws.workspace_id })
      return { ok: true, workspace: { ...ws } }
    }
    if (cmd === 'setLifecycle') {
      const lc = String(payload.lifecycle || '')
      if (failSetLifecycleOn && failSetLifecycleOn(id, lc, calls)) {
        return { ok: false, error: 'injected setLifecycle error: ' + lc }
      }
      const ws = active.get(id)
      if (!ws) return { ok: false, error: 'unknown workspace: ' + id }
      ws.lifecycle = lc
      getEvents(id).push({ at: 't' + seq, type: 'lifecycle', logical_run_id: id, lifecycle: lc })
      return { ok: true, workspace: { ...ws } }
    }
    if (cmd === 'recordSourceSync') {
      const ws = active.get(id)
      if (!ws) return { ok: false, error: 'unknown workspace: ' + id }
      ws.current_head = 'head0002'
      getEvents(id).push({ at: 't' + seq, type: 'source_sync', logical_run_id: id, head: ws.current_head })
      return { ok: true, workspace: { ...ws } }
    }
    if (cmd === 'context') {
      if (failContextOn && failContextOn(id, calls)) {
        return { ok: false, error: 'injected context error' }
      }
      const ws = active.get(id) || null
      const arch = archived.get(id) || null
      return {
        ok: true,
        workspace: ws ? { ...ws } : null,
        events: getEvents(id).map((e) => ({ ...e })),
        cleanup: arch ? { ...arch } : null,
      }
    }
    if (cmd === 'cleanup') {
      const ws = active.get(id)
      if (!ws) return { ok: false, error: 'unknown workspace: ' + id }
      active.delete(id)
      const audit = { logical_run_id: id, workspace_id: ws.workspace_id, at: 't' + seq, artifacts: 'removed', records: 'retained' }
      archived.set(id, audit)
      return { ok: true, audit }
    }
    return { ok: true, workspace: active.get(id) ? { ...active.get(id) } : null }
  }

  return { active, archived, eventsByRun, calls, handle }
}

function setupEnv({ eng, registry, seed = {}, extra = {}, fs: suppliedFs = null } = {}) {
  const baseSeed = {
    [REPO + '/scripts/validate-core.cjs']: validatorCoreSrc,
    [REPO + '/scripts/workspace-isolation-host.mjs']: '//wrapper-stub',
    [USER_DIR + '/wfm654-spec.json']: JSON.stringify(SPEC_BLUEPRINT, null, 2) + '\n',
    [SKILL_ROOT + '/wfm654-spec/script.mjs']: '//MOCK-SCRIPT',
    ...seed,
  }
  const fs = suppliedFs || makeFs(baseSeed)
  const sub = makeIsolatedSubprocess({ fs, compileScript: '//MOCK-SCRIPT' })
  const origSpawn = sub.spawn.bind(sub)
  const reader = (text) => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
  const reply = (body) => ({
    pid: 1,
    done: Promise.resolve({ exitCode: 0, signal: null }),
    collected: { stdout: reader(JSON.stringify(body)), stderr: reader('') },
    terminate() {},
    waitForExit: async () => true,
  })
  sub.spawn = (spec) => {
    const a = spec.argv || []
    if (a.some((x) => String(x).includes('workspace-isolation-host.mjs'))) {
      const cmd = a[2]
      let payload = {}
      try { payload = a[3] ? JSON.parse(String(a[3])) : {} } catch (e) { payload = {} }
      return reply(registry.handle(cmd, payload))
    }
    return origSpawn(spec)
  }
  const host = loadHost({
    fs, subprocess: sub, sandboxPolicy,
    workflowEngine: eng,
    agents: { requireInitiator: () => ({}), currentInitiator: () => null },
    ...extra,
  })
  return { ...host, fs, sub, registry }
}

test('WFM-654 终态收尾：有状态注册表先写 COMPLETED 再刷摘要，摘要与权威一致且重启回载保持一致', async () => {
  const eng = makeEngine()
  const registry = makeStatefulWorkspaceRegistry()
  const { events, definedTools, handlers, fs } = setupEnv({ eng, registry })
  const wfRun = definedTools.find((t) => t.name === 'wf_run')

  const p = wfRun.execute({ templateId: 'wfm654-spec', taskId: 'wfm654-done' })
  await until(() => eng.starts.length >= 1, '启动')
  events.get('workflow/start')({ id: 'run-1', meta: { name: '工作区同步规格图' } })
  eng.end('run-1', 'completed', { status: 'DONE', results: { explore: { verdict: 'PASS' }, closeout: { result: 'ok' } } })
  events.get('workflow/end')({ id: 'run-1' }, { stopReason: 'completed' })
  await p
  await drain()

  // 1. 权威注册表与落盘摘要一致，不存在“运行 COMPLETED 但摘要停在 RUNNING”
  assert.equal(registry.active.get('wfm654-done').lifecycle, 'COMPLETED')
  const rec = readLogical(fs, 'wfm654-done')
  assert.equal(rec.lifecycle.state, 'COMPLETED')
  assert.equal(rec.workspace.lifecycle, 'COMPLETED', '落盘摘要 workspace.lifecycle 必须与权威注册表一致')
  assert.equal(rec.workspace.sync_error, undefined, '正常同步不留 sync_error')
  const lcEvents = rec.workspace.events.filter((e) => e.type === 'lifecycle').map((e) => e.lifecycle)
  assert.deepEqual(lcEvents, ['RUNNING', 'COMPLETED'], '摘要内事件序列含 RUNNING → COMPLETED')

  // 2. 严格时序断言：setLifecycle(COMPLETED) 必先于最后一次 context 读取
  const setIdx = registry.calls.findIndex((c) => c.cmd === 'setLifecycle' && c.id === 'wfm654-done' && c.lifecycle === 'COMPLETED')
  const lastCtxIdx = registry.calls.map((c, i) => (c.cmd === 'context' && c.id === 'wfm654-done' ? i : -1)).filter((i) => i >= 0).pop()
  assert.ok(setIdx >= 0 && lastCtxIdx > setIdx, '必须在写入 COMPLETED 之后刷新 context（setIdx=' + setIdx + ', lastCtxIdx=' + lastCtxIdx + '）')

  // 3. vwf.logicalRuns.get 在当前实例与重启回载后均保持一致
  const gotLive = await call(handlers, 'vwf.logicalRuns.get', { logical_run_id: 'wfm654-done' })
  assert.equal(gotLive.record.workspace.lifecycle, 'COMPLETED')

  const restarted = setupEnv({ eng: makeEngine('re-'), registry, fs })
  await drain()
  const gotReloaded = await call(restarted.handlers, 'vwf.logicalRuns.get', { logical_run_id: 'wfm654-done' })
  assert.equal(gotReloaded.found, true)
  assert.equal(gotReloaded.record.lifecycle.state, 'COMPLETED')
  assert.equal(gotReloaded.record.workspace.lifecycle, 'COMPLETED', '重启回载后工作区摘要生命周期保持 COMPLETED')
  assert.deepEqual(gotReloaded.record.workspace.events.filter((e) => e.type === 'lifecycle').map((e) => e.lifecycle), ['RUNNING', 'COMPLETED'])
})

test('WFM-654 等待 / 停止 / 失败三类出口：工作区摘要与权威注册表严格同步', async () => {
  for (const [taskId, scriptStatus, expected] of [
    ['wfm654-wait', 'WAITING_HUMAN', 'WAITING_HUMAN'],
    ['wfm654-stop', 'STOPPED', 'STOPPED'],
    ['wfm654-fail', 'TECHNICAL_FAILURE', 'FAILED'],
  ]) {
    const eng = makeEngine()
    const registry = makeStatefulWorkspaceRegistry()
    const { events, definedTools, fs } = setupEnv({ eng, registry })
    const wfRun = definedTools.find((t) => t.name === 'wf_run')

    const p = wfRun.execute({ templateId: 'wfm654-spec', taskId })
    await until(() => eng.starts.length >= 1, '启动 ' + taskId)
    events.get('workflow/start')({ id: 'run-1', meta: { name: '工作区同步规格图' } })
    const payload = scriptStatus === 'WAITING_HUMAN'
      ? { status: 'WAITING_HUMAN', decision_id: 'd1', decision_package: { node: 'explore', options: ['USER_ACCEPTED'] }, results: { explore: { verdict: 'PASS' } } }
      : { status: scriptStatus, results: {} }
    eng.end('run-1', 'completed', payload)
    events.get('workflow/end')({ id: 'run-1' }, { stopReason: 'completed' })
    await p
    await drain()

    assert.equal(registry.active.get(taskId).lifecycle, expected, taskId + ' 注册表应为 ' + expected)
    const rec = readLogical(fs, taskId)
    assert.equal(rec.lifecycle.state, expected)
    assert.equal(rec.workspace.lifecycle, expected, taskId + ' 摘要应为 ' + expected)
  }
})

test('WFM-654 引擎执行异常 FAILED：注册表与摘要同步为 FAILED', async () => {
  const eng = makeEngine()
  const registry = makeStatefulWorkspaceRegistry()
  const { events, definedTools, fs } = setupEnv({ eng, registry })
  const wfRun = definedTools.find((t) => t.name === 'wf_run')

  const p = wfRun.execute({ templateId: 'wfm654-spec', taskId: 'wfm654-err' })
  await until(() => eng.starts.length >= 1, '启动')
  events.get('workflow/start')({ id: 'run-1', meta: { name: '工作区同步规格图' } })
  eng.fail('run-1', new Error('engine crash'))
  await p
  await drain()

  assert.equal(registry.active.get('wfm654-err').lifecycle, 'FAILED')
  const rec = readLogical(fs, 'wfm654-err')
  assert.equal(rec.lifecycle.state, 'FAILED')
  assert.equal(rec.workspace.lifecycle, 'FAILED')
})

test('WFM-654 PAUSED 与恢复完成：暂停时摘要同步 PAUSED，恢复完成后同步 COMPLETED', async () => {
  const eng = makeEngine()
  const registry = makeStatefulWorkspaceRegistry()
  const { events, definedTools, handlers, fs } = setupEnv({ eng, registry })
  const wfRun = definedTools.find((t) => t.name === 'wf_run')

  const p1 = wfRun.execute({ templateId: 'wfm654-spec', taskId: 'wfm654-pause' })
  await until(() => eng.starts.length >= 1, '启动1')
  events.get('workflow/start')({ id: 'run-1', meta: { name: '工作区同步规格图' } })
  // 发送检查点日志后触发安全暂停
  events.get('workflow/log')({ id: 'run-1' }, '[pw-ckpt]' + JSON.stringify({ c: 'closeout', r: { explore: { verdict: 'PASS' } }, h: [], rd: 1, fb: '', bu: 0, mr: 9, ds: 0 }))
  const ctrl = await call(handlers, 'vwf.run.control', { logical_run_id: 'wfm654-pause', action: 'pause' })
  assert.equal(ctrl.ok, true)
  // 下一次节点边界检查点触发 abort 收束
  events.get('workflow/log')({ id: 'run-1' }, '[pw-ckpt]' + JSON.stringify({ c: 'closeout', r: { explore: { verdict: 'PASS' } }, h: [], rd: 1, fb: '', bu: 0, mr: 9, ds: 0 }))
  await p1
  await drain()

  assert.equal(registry.active.get('wfm654-pause').lifecycle, 'PAUSED')
  const pausedRec = readLogical(fs, 'wfm654-pause')
  assert.equal(pausedRec.lifecycle.state, 'PAUSED')
  assert.equal(pausedRec.workspace.lifecycle, 'PAUSED', 'PAUSED 时摘要必须与权威注册表一致')

  // 恢复同一逻辑运行到 COMPLETED
  const p2 = wfRun.execute({ templateId: 'wfm654-spec', taskId: 'wfm654-pause', resume_paused: true })
  await until(() => eng.starts.length >= 2, '启动2')
  events.get('workflow/start')({ id: 'run-2', meta: { name: '工作区同步规格图' } })
  eng.end('run-2', 'completed', { status: 'DONE', results: { explore: { verdict: 'PASS' }, closeout: { result: 'ok' } } })
  events.get('workflow/end')({ id: 'run-2' }, { stopReason: 'completed' })
  await p2
  await drain()

  assert.equal(registry.active.get('wfm654-pause').lifecycle, 'COMPLETED')
  const doneRec = readLogical(fs, 'wfm654-pause')
  assert.equal(doneRec.lifecycle.state, 'COMPLETED')
  assert.equal(doneRec.workspace.lifecycle, 'COMPLETED')
})

test('WFM-654 续跑探针失败进入 BLOCKED：已有 workspace 同步推进为 BLOCKED 且与摘要一致', async () => {
  const eng = makeEngine()
  const registry = makeStatefulWorkspaceRegistry()
  let failProbe = false
  const fakeLlm = asModelOnlyLlm({
    listProviders() {
      return [{ id: 'p1', name: 'p1' }]
    },
    async listModels(id) {
      return id === 'p1' ? [{ id: 'm1', name: 'm1' }] : []
    },
    async *stream() {
      if (failProbe) {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'insufficient_quota', message: 'quota exceeded' } } }
        return
      }
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  })
  const { events, definedTools, fs } = setupEnv({ eng, registry, extra: { llm: fakeLlm } })
  const wfRun = definedTools.find((t) => t.name === 'wf_run')

  // 第 1 段进入 WAITING_HUMAN（已分配 workspace）
  const p1 = wfRun.execute({ templateId: 'wfm654-spec', taskId: 'wfm654-blk' })
  await until(() => eng.starts.length >= 1, '启动1')
  events.get('workflow/start')({ id: 'run-1', meta: { name: '工作区同步规格图' } })
  eng.end('run-1', 'completed', { status: 'WAITING_HUMAN', decision_id: 'd1', decision_package: { node: 'explore', options: ['USER_ACCEPTED'] }, results: { explore: { verdict: 'PASS' } } })
  events.get('workflow/end')({ id: 'run-1' }, { stopReason: 'completed' })
  await p1
  await drain()
  assert.equal(readLogical(fs, 'wfm654-blk').workspace.lifecycle, 'WAITING_HUMAN')

  // 续跑前模型额度耗尽：preflight_probe 失败进入 BLOCKED
  failProbe = true
  const r2 = JSON.parse(await wfRun.execute({ templateId: 'wfm654-spec', taskId: 'wfm654-blk', decision_id: 'd1', user_choice: 'USER_ACCEPTED' }))
  assert.equal(r2.blocked, true)
  await drain()

  assert.equal(registry.active.get('wfm654-blk').lifecycle, 'BLOCKED', '权威工作区注册表同步为 BLOCKED')
  const blockedRec = readLogical(fs, 'wfm654-blk')
  assert.equal(blockedRec.lifecycle.state, 'BLOCKED')
  assert.equal(blockedRec.workspace.lifecycle, 'BLOCKED', '摘要与权威注册表同为 BLOCKED')
})

test('WFM-654 异常保留与如实呈现：setLifecycle 失败绝不伪造终态；context 失败保留权威回执与异常标记', async () => {
  // 场景 A：setLifecycle(COMPLETED) 失败 → 权威注册表仍为 RUNNING，摘要如实保留 RUNNING 并记 sync_error
  {
    const eng = makeEngine()
    const registry = makeStatefulWorkspaceRegistry({ failSetLifecycleOn: (_id, lc) => lc === 'COMPLETED' })
    const { events, definedTools, fs } = setupEnv({ eng, registry })
    const wfRun = definedTools.find((t) => t.name === 'wf_run')

    const p = wfRun.execute({ templateId: 'wfm654-spec', taskId: 'wfm654-sync-fail' })
    await until(() => eng.starts.length >= 1, '启动')
    events.get('workflow/start')({ id: 'run-1', meta: { name: '工作区同步规格图' } })
    eng.end('run-1', 'completed', { status: 'DONE', results: { explore: { verdict: 'PASS' } } })
    events.get('workflow/end')({ id: 'run-1' }, { stopReason: 'completed' })
    await p
    await drain()

    assert.equal(registry.active.get('wfm654-sync-fail').lifecycle, 'RUNNING', '权威注册表未写入 COMPLETED')
    const rec = readLogical(fs, 'wfm654-sync-fail')
    assert.equal(rec.lifecycle.state, 'COMPLETED')
    assert.equal(rec.workspace.lifecycle, 'RUNNING', '写入失败时绝不伪造 COMPLETED，如实保留权威 RUNNING')
    assert.equal(rec.workspace.sync_error.code, 'WORKSPACE_LIFECYCLE_SYNC_FAILED')
    assert.equal(rec.workspace.sync_error.target, 'COMPLETED')
  }

  // 场景 B：setLifecycle(COMPLETED) 成功但随后 context 读取失败 → 采用已写入的权威回执 COMPLETED 并记刷新异常
  {
    const eng = makeEngine()
    const registry = makeStatefulWorkspaceRegistry({
      failContextOn: (_id, calls) => calls.some((c) => c.cmd === 'setLifecycle' && c.lifecycle === 'COMPLETED'),
    })
    const { events, definedTools, fs } = setupEnv({ eng, registry })
    const wfRun = definedTools.find((t) => t.name === 'wf_run')

    const p = wfRun.execute({ templateId: 'wfm654-spec', taskId: 'wfm654-ctx-fail' })
    await until(() => eng.starts.length >= 1, '启动')
    events.get('workflow/start')({ id: 'run-1', meta: { name: '工作区同步规格图' } })
    eng.end('run-1', 'completed', { status: 'DONE', results: { explore: { verdict: 'PASS' } } })
    events.get('workflow/end')({ id: 'run-1' }, { stopReason: 'completed' })
    await p
    await drain()

    assert.equal(registry.active.get('wfm654-ctx-fail').lifecycle, 'COMPLETED')
    const rec = readLogical(fs, 'wfm654-ctx-fail')
    assert.equal(rec.workspace.lifecycle, 'COMPLETED', '权威 setLifecycle 已成功：回退采用其返回的权威快照')
    assert.equal(rec.workspace.sync_error.code, 'WORKSPACE_CONTEXT_REFRESH_FAILED')
  }
})

test('WFM-654 清理归档快照合并：ws 为 null 时优先使用权威事件流最新 lifecycle，不倒退回旧 RUNNING', () => {
  const prev = { workspace_id: 'ws-old', lifecycle: 'RUNNING', events: [] }
  const merged = projCore.mergeWorkspaceSnapshot(prev, null, {
    events: [
      { at: 't1', type: 'lifecycle', lifecycle: 'RUNNING' },
      { at: 't2', type: 'lifecycle', lifecycle: 'COMPLETED' },
    ],
    cleanup: { at: 't3', artifacts: 'removed', records: 'retained' },
  })
  assert.equal(merged.lifecycle, 'COMPLETED')
  assert.equal(merged.workspace_id, 'ws-old')
  assert.equal(merged.cleanup.records, 'retained')
})

test('WFM-654 历史记录只读兼容：旧落盘摘要回载可读、磁盘字节零改写且不触发工作区写入或清理', async () => {
  const legacyKey = LOGICAL_DIR + '/' + encodeURIComponent('uat-legacy-20261028') + '.json'
  const legacyRaw = JSON.stringify({
    logical_run_id: 'uat-legacy-20261028',
    schema: 1,
    task_id: 'uat-legacy-20261028',
    template_id: 'wfm654-spec',
    title: '历史运行',
    derived_from: null,
    created_at: 100,
    updated_at: 200,
    lifecycle: { state: 'COMPLETED', reason: null },
    terminal: true,
    completion: { type: 'NORMAL_DONE', at: 200 },
    segments: [{ index: 1, run_id: 'old-r1', trigger: 'start', started_at: 100, ended_at: 200, status: 'DONE', active: false }],
    snapshots: [],
    node_attempts: [],
    business_outcomes: {},
    workspace: {
      workspace_id: 'ws-legacy',
      mode: 'ISOLATED_WRITE',
      lifecycle: 'RUNNING',
      events: [{ at: 't1', type: 'lifecycle', lifecycle: 'RUNNING' }],
      resource_locks: [],
      integration_checkpoints: [],
      cleanup: null,
      refreshed_at: 199,
    },
  }, null, 2) + '\n'

  const eng = makeEngine()
  const registry = makeStatefulWorkspaceRegistry()
  const { handlers, fs } = setupEnv({ eng, registry, seed: { [legacyKey]: legacyRaw } })
  await drain()

  const got = await call(handlers, 'vwf.logicalRuns.get', { logical_run_id: 'uat-legacy-20261028' })
  assert.equal(got.found, true)
  assert.equal(got.record.lifecycle.state, 'COMPLETED')
  assert.equal(got.record.workspace.workspace_id, 'ws-legacy')
  assert.equal(got.record.workspace.lifecycle, 'RUNNING', '只读回载原样保留历史摘要，不篡改原记录')
  assert.equal(fs._files.get(legacyKey), legacyRaw, '磁盘上的历史逻辑运行文件零改写')
  assert.equal(registry.calls.length, 0, '只读查看历史记录不得触发 setLifecycle 或 cleanup')
})

test('WFM-654 缺少完成证据降级 BLOCKED：注册表与摘要均保持 BLOCKED，不得写成可清理的 COMPLETED', async () => {
  const eng = makeEngine()
  const registry = makeStatefulWorkspaceRegistry()
  const { events, definedTools, fs } = setupEnv({ eng, registry })
  const wfRun = definedTools.find((t) => t.name === 'wf_run')

  const p = wfRun.execute({ templateId: 'wfm654-spec', taskId: 'wfm654-comp-missing' })
  await until(() => eng.starts.length >= 1, '启动')
  events.get('workflow/start')({ id: 'run-1', meta: { name: '工作区同步规格图' } })
  eng.end('run-1', 'completed', {
    status: 'DONE',
    termination: { lifecycle: 'COMPLETED', business_outcome: 'done', reason_code: 'DONE', resume_node: 'closeout' },
    results: { explore: { verdict: 'PASS' } },
  })
  events.get('workflow/end')({ id: 'run-1' }, { stopReason: 'completed' })
  await p
  await drain()

  assert.equal(registry.active.get('wfm654-comp-missing').lifecycle, 'BLOCKED', '缺少完成证据时权威注册表必须保持 BLOCKED')
  const rec = readLogical(fs, 'wfm654-comp-missing')
  assert.equal(rec.lifecycle.state, 'BLOCKED')
  assert.equal(rec.lifecycle.reason && rec.lifecycle.reason.code, 'COMPLETION_MISSING')
  assert.equal(rec.workspace.lifecycle, 'BLOCKED', '落盘摘要也必须保持 BLOCKED')
})

test('WFM-654 来源同步保留未解决的生命周期告警，直到权威状态确认已同步才清除', async () => {
  const eng = makeEngine()
  let denyFailed = true
  const registry = makeStatefulWorkspaceRegistry({
    failSetLifecycleOn: (_id, lc) => denyFailed && lc === 'FAILED',
  })
  const { events, definedTools, handlers, fs } = setupEnv({ eng, registry })
  const wfRun = definedTools.find((t) => t.name === 'wf_run')

  const p = wfRun.execute({ templateId: 'wfm654-spec', taskId: 'wfm654-sync-keep' })
  await until(() => eng.starts.length >= 1, '启动')
  const cap = eng.starts[0].args.workspace_capability
  assert.ok(cap, '应已注入 workspace_capability')
  events.get('workflow/start')({ id: 'run-1', meta: { name: '工作区同步规格图' } })
  eng.fail('run-1', new Error('engine boom'))
  const errReply = await p
  await drain()

  // 引擎异常回执：写入 FAILED 失败时绝不宣称 workspace 已标 FAILED，且保留原引擎错误
  assert.ok(String(errReply).includes('engine boom'), '必须保留原引擎错误：' + errReply)
  assert.ok(!String(errReply).includes('workspace 已标 FAILED'), '写入失败时不得宣称已标 FAILED：' + errReply)
  assert.ok(String(errReply).includes('同步 FAILED 失败'), '应如实说明工作区同步异常：' + errReply)

  const afterErr = readLogical(fs, 'wfm654-sync-keep')
  assert.equal(afterErr.workspace.lifecycle, 'RUNNING')
  assert.equal(afterErr.workspace.sync_error.code, 'WORKSPACE_LIFECYCLE_SYNC_FAILED')
  assert.equal(afterErr.workspace.sync_error.target, 'FAILED')

  // 调用成功的 recordSourceSync：摘要刷新 current_head，但仍为 RUNNING，且未解决的 sync_error 必须保留
  const syncRes = await call(handlers, 'vwf.workspace.recordSourceSync', { logical_run_id: 'wfm654-sync-keep', capability: cap })
  assert.equal(syncRes.ok, true)
  await drain()
  const afterSync = readLogical(fs, 'wfm654-sync-keep')
  assert.equal(afterSync.workspace.lifecycle, 'RUNNING')
  assert.equal(afterSync.workspace.current_head, 'head0002')
  assert.equal(afterSync.workspace.sync_error && afterSync.workspace.sync_error.code, 'WORKSPACE_LIFECYCLE_SYNC_FAILED', '来源同步不得清除未解决的生命周期同步告警')
  assert.equal(afterSync.workspace.sync_error && afterSync.workspace.sync_error.target, 'FAILED')

  // 通过通用 RPC 写入其他非目标状态（RUNNING / PAUSED）：RPC 成功但逻辑运行仍为 FAILED，未解决的 sync_error 必须保留
  for (const otherLc of ['RUNNING', 'PAUSED']) {
    const otherRes = await call(handlers, 'vwf.workspace.setLifecycle', { logical_run_id: 'wfm654-sync-keep', capability: cap, lifecycle: otherLc })
    assert.equal(otherRes.ok, true)
    await drain()
    const afterOther = readLogical(fs, 'wfm654-sync-keep')
    assert.equal(afterOther.lifecycle.state, 'FAILED', '逻辑运行仍处于 FAILED')
    assert.equal(afterOther.workspace.lifecycle, otherLc, '摘要如实反映注册表当前状态：' + otherLc)
    assert.equal(afterOther.workspace.sync_error && afterOther.workspace.sync_error.code, 'WORKSPACE_LIFECYCLE_SYNC_FAILED', '写入非目标状态 ' + otherLc + ' 不得清除未解决的生命周期告警')
    assert.equal(afterOther.workspace.sync_error && afterOther.workspace.sync_error.target, 'FAILED')
  }

  // 权威 setLifecycle(FAILED) 成功后：摘要同步为 FAILED 且清除告警
  denyFailed = false
  const fixRes = await call(handlers, 'vwf.workspace.setLifecycle', { logical_run_id: 'wfm654-sync-keep', capability: cap, lifecycle: 'FAILED' })
  assert.equal(fixRes.ok, true)
  await drain()
  const afterFix = readLogical(fs, 'wfm654-sync-keep')
  assert.equal(afterFix.workspace.lifecycle, 'FAILED')
  assert.equal(afterFix.workspace.sync_error, undefined, '权威状态确认同步后清除告警')
})

test('WFM-654 引擎启动异常同步失败时不虚报已标 FAILED，同步成功时如实报告', async () => {
  for (const [deny, taskId] of [[true, 'wfm654-start-deny'], [false, 'wfm654-start-ok']]) {
    const eng = {
      start() { throw new Error('start explode') },
    }
    const registry = makeStatefulWorkspaceRegistry({
      failSetLifecycleOn: (_id, lc) => deny && lc === 'FAILED',
    })
    const { definedTools, fs } = setupEnv({ eng, registry })
    const wfRun = definedTools.find((t) => t.name === 'wf_run')
    const out = await wfRun.execute({ templateId: 'wfm654-spec', taskId })
    await drain()

    assert.ok(String(out).includes('start explode'), '保留原启动错误')
    if (deny) {
      assert.ok(!String(out).includes('workspace 已标 FAILED'), '启动异常且同步失败时不得虚报已标 FAILED：' + out)
      assert.ok(String(out).includes('同步 FAILED 失败'), '应说明工作区同步失败：' + out)
      assert.equal(registry.active.get(taskId).lifecycle, 'RUNNING')
      const rec = readLogical(fs, taskId)
      assert.equal(rec.workspace.lifecycle, 'RUNNING')
      assert.equal(rec.workspace.sync_error.code, 'WORKSPACE_LIFECYCLE_SYNC_FAILED')
    } else {
      assert.ok(String(out).includes('workspace 已标 FAILED'), '启动异常且同步成功时如实报告：' + out)
      assert.equal(registry.active.get(taskId).lifecycle, 'FAILED')
      assert.equal(readLogical(fs, taskId).workspace.lifecycle, 'FAILED')
    }
  }
})

test('WFM-654 context 返回 notFound 时：已有权威回执或已知工作区走兜底分支并标记刷新异常', async () => {
  // 1. 已有权威写入回执 COMPLETED，随后宿主不可用返回 notFound → 采用回执并记 WORKSPACE_CONTEXT_REFRESH_FAILED
  const recWithFallback = {
    workspace: { workspace_id: 'ws-nf1', mode: 'ISOLATED_WRITE', lifecycle: 'RUNNING', events: [] },
    updated_at: 1,
  }
  await projCore.refreshWorkspaceContext(
    recWithFallback,
    'run-nf1',
    { call: async () => ({ ok: false, notFound: true, error: 'workspace-isolation-host.mjs missing' }) },
    { fallbackWs: { workspace_id: 'ws-nf1', workspace_mode: 'ISOLATED_WRITE', lifecycle: 'COMPLETED' }, clearSyncError: true, targetLifecycle: 'COMPLETED' },
  )
  assert.equal(recWithFallback.workspace.lifecycle, 'COMPLETED', 'notFound 时必须采用已有权威回执')
  assert.equal(recWithFallback.workspace.sync_error.code, 'WORKSPACE_CONTEXT_REFRESH_FAILED')

  // 2. 已有已知工作区但无回执，context 返回 notFound → 保留工作区并标记刷新异常
  const recKnown = {
    workspace: { workspace_id: 'ws-nf2', mode: 'ISOLATED_WRITE', lifecycle: 'RUNNING', events: [] },
    updated_at: 1,
  }
  await projCore.refreshWorkspaceContext(
    recKnown,
    'run-nf2',
    { call: async () => ({ ok: false, notFound: true, error: 'workspace-isolation-host.mjs missing' }) },
  )
  assert.equal(recKnown.workspace.lifecycle, 'RUNNING')
  assert.equal(recKnown.workspace.sync_error.code, 'WORKSPACE_CONTEXT_REFRESH_FAILED')

  // 3. 无已知工作区且无回执/无写入异常时，notFound 仍静默跳过（兼容未部署环境）
  const recEmpty = { workspace: null, updated_at: 1 }
  await projCore.refreshWorkspaceContext(
    recEmpty,
    'run-nf3',
    { call: async () => ({ ok: false, notFound: true, error: 'workspace-isolation-host.mjs missing' }) },
  )
  assert.equal(recEmpty.workspace, null)
  assert.equal(recEmpty.updated_at, 1)

  // 4. context 刷新失败且带 fallbackWs 时：非目标状态保留原 LIFECYCLE_SYNC_FAILED；匹配目标则转为 CONTEXT_REFRESH_FAILED
  const recMismatch = {
    workspace: {
      workspace_id: 'ws-nf4', mode: 'ISOLATED_WRITE', lifecycle: 'RUNNING', events: [],
      sync_error: { code: 'WORKSPACE_LIFECYCLE_SYNC_FAILED', target: 'FAILED', error: 'locked', at: 10 },
    },
    updated_at: 1,
  }
  await projCore.refreshWorkspaceContext(
    recMismatch,
    'run-nf4',
    { call: async () => ({ ok: false, error: 'ctx down' }) },
    { fallbackWs: { workspace_id: 'ws-nf4', workspace_mode: 'ISOLATED_WRITE', lifecycle: 'PAUSED' } },
  )
  assert.equal(recMismatch.workspace.lifecycle, 'PAUSED')
  assert.equal(recMismatch.workspace.sync_error.code, 'WORKSPACE_LIFECYCLE_SYNC_FAILED', '回执与原告警目标不匹配时保留原生命周期告警')
  assert.equal(recMismatch.workspace.sync_error.target, 'FAILED')

  await projCore.refreshWorkspaceContext(
    recMismatch,
    'run-nf4',
    { call: async () => ({ ok: false, error: 'ctx down' }) },
    { fallbackWs: { workspace_id: 'ws-nf4', workspace_mode: 'ISOLATED_WRITE', lifecycle: 'FAILED' } },
  )
  assert.equal(recMismatch.workspace.lifecycle, 'FAILED')
  assert.equal(recMismatch.workspace.sync_error.code, 'WORKSPACE_CONTEXT_REFRESH_FAILED', '回执匹配原目标时解除旧同步告警并记录上下文刷新异常')
})
