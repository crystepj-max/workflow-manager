import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compileBlueprint } from '../generate.mjs'
import { runConstructionPreflightGate } from '../construction-preflight-gate.mjs'
import validate from '../validate-core.cjs'
import { makeAgentScript, runGeneratedScript } from './helpers/runtime-harness.mjs'

const blueprint = () => JSON.parse(readFileSync(new URL('../../templates/wf-construction-full-feature.json', import.meta.url), 'utf8'))
const gate = fileURLToPath(new URL('../construction-preflight-gate.mjs', import.meta.url))
const { projectToBlueprint, projectToVwf, validateBlueprint } = validate

const pass = { route: 'PASS', summary: 'Multica 已通过', blockers: '', baseline_version: 'V1' }
const blocked = { route: 'BLOCKED', summary: 'Multica 未通过', blockers: '依赖未完成', baseline_version: '' }

test('建设机械门不使用模型，双向投影不丢机械标记或节点隔离约束', () => {
  const source = blueprint()
  assert.equal(Object.hasOwn(source.bindings.models, 'preflight'), false)
  const dsl = projectToVwf(source)
  assert.equal(dsl.nodes.find(n => n.id === 'preflight').mechanical, 'construction-preflight')
  assert.equal(dsl.nodes.find(n => n.id === 'preflight').model, undefined)
  const roundTrip = projectToBlueprint(dsl)
  assert.equal(roundTrip.nodes.find(n => n.id === 'preflight').mechanical, 'construction-preflight')
  assert.deepEqual(roundTrip.nodes.find(n => n.id === 'dev').node_capabilities,
    source.nodes.find(n => n.id === 'dev').node_capabilities)
  assert.equal(Object.hasOwn(roundTrip.bindings.models, 'preflight'), false)
  const result = validateBlueprint(roundTrip, { requireModels: true })
  assert.equal(result.ok, true, JSON.stringify(result.errors))
})

test('机械声明只允许 worker，不能被 fanout 分支吞掉', () => {
  const source = blueprint()
  source.nodes.find(n => n.id === 'preflight').kind = 'fanout'
  const result = validateBlueprint(source)
  assert.ok(result.errors.some(({ at }) => at === '$.nodes[preflight].mechanical'))
  assert.throws(() => compileBlueprint(source), /mechanical/)
})

test('从 VWF 投影冻结的脚本不以公开 results 假 PASS 覆盖机械阻断', async () => {
  const { script } = compileBlueprint(projectToBlueprint(projectToVwf(blueprint())))
  const agent = makeAgentScript({ '/.*/': null })
  const run = await runGeneratedScript(script, {
    args: { results: { preflight: { ...pass, mechanical: true } }, mechanical_results: { preflight: blocked } },
    agent,
    mechanical: () => { throw new Error('宿主已经给出了资格结论') },
  })
  assert.equal(run.result.status, 'BLOCKED')
  assert.deepEqual(run.result.results.preflight, blocked)
  assert.deepEqual(run.agentCalls, [])
  assert.deepEqual(run.mechanicalCalls, [])
})

test('跳到开发的恢复段只从受信 mechanical_results 装载资格结果', async () => {
  const { script } = compileBlueprint(projectToBlueprint(projectToVwf(blueprint())))
  const agent = makeAgentScript({ '/开发/': { route: 'BLOCKED', summary: '停止排练', blockers: '沙盒演练', self_check: 'ok' } })
  const allowed = await runGeneratedScript(script, { args: { entry: 'dev', mechanical_results: { preflight: pass } }, agent })
  assert.equal(allowed.result.results.preflight.baseline_version, 'V1')
  assert.equal(allowed.agentCalls[0].label, '开发')
  assert.deepEqual(allowed.mechanicalCalls, [])
  const denied = await runGeneratedScript(script, { args: { entry: 'dev', results: { preflight: { ...pass, mechanical: true } } } })
  assert.equal(denied.result.reason, 'INPUT_RESOLUTION_FAILED')
  assert.deepEqual(denied.agentCalls, [])
})

test('CLI 区分供宿主消费的业务 BLOCKED、普通命令阻断和参数故障', () => {
  function cmd(flags) {
    const child = spawnSync(process.execPath, [gate, ...flags], { encoding: 'utf8' })
    assert.ifError(child.error)
    return child
  }
  const host = cmd(['--host-json'])
  assert.equal(host.status, 0, host.stderr)
  const body = JSON.parse(host.stdout)
  assert.equal(body.route, 'BLOCKED')
  assert.ok(body.reasons.some(reason => reason.code === 'MULTICA_TASK_ID_REQUIRED'))
  assert.match(body.report_markdown, /BLOCKED/)
  assert.match(body.report_markdown, /MULTICA_TASK_ID_REQUIRED/)
  const interactive = cmd([])
  assert.equal(interactive.status, 1)
  assert.deepEqual(JSON.parse(interactive.stdout), body)
  const bad = cmd(['--host-json', '--multica-task-id'])
  assert.notEqual(bad.status, 0)
  assert.equal(bad.stdout, '')
})

test('PASS 报告写出受检 Task、已核实依赖与基线，不需要模型补写', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'vwf-mechanical-gate-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'spec.md'), '# 规格 V2\n\n版本：V2\n\n未决产品事项：0\n')
  writeFileSync(join(dir, 'definition-check.md'), '# Definition Check\n\n| 未决产品事项 | 0 |\n\n- [x] 全部通过\n')
  const context = { workspace_id: 'w1', project_id: 'p1' }
  const tasks = {
    task: { ...context, id: 'task', identifier: 'WFM-TASK', status: 'todo', status_category: 'todo',
      metadata: { 'dev-flow.definition.v1': JSON.stringify({ definition_status: 'defined', baseline_version: 'V2', unattended: true, pending_product_decisions: 0, env_group: 'g1', env_role: 'independent', spec_ref: 'spec.md' }), 'dev-flow.dependencies.v1': '["dep"]' } },
    dep: { ...context, id: 'dep', identifier: 'WFM-DEPENDENCY', status: 'done', status_category: 'done' },
  }
  const out = await runConstructionPreflightGate({
    repo: dir, multicaTaskId: 'task', multicaWorkspaceId: 'w1', multicaProfile: 'offline-test', runBaseline: 'V2',
    execFileSync(command, argv) {
      assert.equal(command, 'multica')
      assert.deepEqual(argv.slice(0, 6), ['--profile', 'offline-test', '--workspace-id', 'w1', 'issue', 'get'])
      return JSON.stringify(tasks[argv[6]])
    },
  })
  assert.equal(out.route, 'PASS', out.blockers)
  assert.equal(out.baseline_version, 'V2')
  assert.deepEqual(out.reasons, [])
  assert.match(out.report_markdown, /WFM-TASK/)
  assert.match(out.report_markdown, /WFM-DEPENDENCY.*done/)
  assert.match(out.report_markdown, /V2/)
  assert.match(out.report_markdown, /仓库规格：spec\.md/)
  assert.ok(!out.report_markdown.includes(dir), '报告中的规格路径应能在隔离 worktree 使用，不泄漏宿主绝对路径')
})


test('P1：工作区缺规格时按 --base-ref 从目标分支回读，不改写工作区', async () => {
  const { execFileSync } = await import('node:child_process')
  const { mkdtempSync, mkdirSync, existsSync, readFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join, dirname } = await import('node:path')
  const { fileURLToPath, pathToFileURL } = await import('node:url')
  const here = dirname(fileURLToPath(import.meta.url))
  const repo = mkdtempSync(join(tmpdir(), 'mech-baseref-'))
  const run = (cmd, opts = {}) => execFileSync('git', ['-C', repo, ...cmd], { encoding: 'utf8', ...opts })
  run(['init', '-b', 'main'])
  run(['config', 'user.email', 't@t']); run(['config', 'user.name', 't'])
  mkdirSync(join(repo, 'docs'), { recursive: true })
  writeFileSync(join(repo, 'docs', 'spec.md'), '# 规格版本 V1\n未决产品事项：0\n')
  writeFileSync(join(repo, 'docs', 'definition-check.md'), 'definition check: 通过\n')
  run(['add', '.']); run(['commit', '-m', 'spec'])
  const baseHead = run(['rev-parse', 'HEAD']).trim()
  // 工作区删掉规格（模拟规格只在任务分支上）
  rmSync(join(repo, 'docs'), { recursive: true, force: true })

  const { runConstructionPreflightGate } = await import(pathToFileURL(join(here, '..', 'construction-preflight-gate.mjs')).href)
  const stub = (file, argv) => {
    assert.ok(Array.isArray(argv), 'execFileSync 收到 argv')
    const definition = {definition_status:'defined',baseline_version:'V1',unattended:true,pending_product_decisions:0,env_group:'g',env_role:'independent',spec_ref:'docs/spec.md'}
    const dependencies = []
    return JSON.stringify({ id: 'u1', identifier: 'WFM-T1', project_id: 'p1', status: 'todo', status_category: 'in_progress', assignee_id: null, assignee_type: null, priority: null, workspace_id: 'ws-1', metadata: { 'dev-flow.definition.v1': { value: definition }, 'dev-flow.dependencies.v1': { value: dependencies } } })
  }
  const result = await runConstructionPreflightGate({
    multicaTaskId: 'WFM-T1', repo, baseRef: baseHead,
    multicaProfile: 'test-profile', multicaWorkspaceId: 'ws-1',
    execFileSync: (file, argv) => file === 'git' ? execFileSync('git', argv, { encoding: 'utf8', cwd: repo }) : stub(file, argv),
  })
  assert.equal(result.route, 'PASS', JSON.stringify(result.reasons || result))
  assert.equal(result.baseline_version, 'V1')
  assert.equal(existsSync(join(repo, 'docs', 'spec.md')), false, '规格回读不得改写工作区')
})
