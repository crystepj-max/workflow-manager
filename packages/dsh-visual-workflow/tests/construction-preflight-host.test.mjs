import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadHost } from './helpers/load-host.mjs'
import { DSH_HOME, makeFs, makeIsolatedSubprocess } from './helpers/fake-services.mjs'

const definition = {
  id: 'wf-construction-full-feature', name: '资格门', entry: 'preflight',
  nodes: [{ id: 'preflight', profile: 'requirements', mechanical: 'construction-preflight', goal: '核实资格' }],
  edges: [{ from: 'preflight', to: '$end', on: 'success' }],
}
const COMMIT = '1'.repeat(40)
const ADVANCED = '2'.repeat(40)
const REPOSITORY = '/fixture/checkout'
const LOGICAL_FILE = DSH_HOME + '/visual-workflow/logical-runs/construction-pin.json'
const refArg = argv => argv[argv.indexOf('--base-ref') + 1]
const resolveRef = spec => spec.argv[1] === '-e' && spec.argv[2].includes('rev-parse')

test('wf_run 不接受调用方伪造资格；以 Multica 契约运行并保存 BLOCKED 报告', async () => {
  const fs = makeFs({})
  const gateCalls = [], reports = []
  const subprocess = makeIsolatedSubprocess({
    fs,
    spawnHandler(spec) {
      if (resolveRef(spec)) return { stdout: COMMIT + '\n' }
      if (!spec.argv[1].endsWith('/construction-preflight-gate.mjs')) return
      gateCalls.push(spec.argv)
      return { stdout: JSON.stringify({ route: 'BLOCKED', summary: '不符合开工条件', blockers: '依赖未完成', baseline_version: '', reasons: [{ code: 'DEPENDENCY' }], report_markdown: '# 资格检查\n依赖未完成\n' }) }
    },
    nodeIsolationHost(command, input) {
      if (command === 'writeConstructionPreflight') {
        reports.push(input)
        return { ok: true, sha256: 'a'.repeat(64) }
      }
      assert.fail('不应走其他隔离操作：' + command)
    },
  })
  const { definedTools } = loadHost({
    fs, subprocess,
    workflowEngine: { start() { assert.fail('资格未通过不应启动引擎') } },
    agents: { requireInitiator: () => ({}), currentInitiator: () => null },
  })
  const result = await definedTools.find(t => t.name === 'wf_run').execute({
    taskId: 'construction-q', dsl: definition, entry: 'impl',
    multicaTaskId: 'WFM-TEST', multicaProfile: 'fixture', multicaWorkspaceId: 'workspace-id',
    results: { preflight: { mechanical: true, route: 'PASS' } },
  })
  const out = JSON.parse(result)
  assert.equal(out.stage, 'preflight_qualification')
  assert.equal(out.route, 'BLOCKED')
  assert.deepEqual(gateCalls[0].slice(2, 9), ['--host-json', '--multica-task-id', 'WFM-TEST', '--multica-profile', 'fixture', '--multica-workspace-id', 'workspace-id'])
  assert.equal(reports[0].markdown, '# 资格检查\n依赖未完成\n')
  assert.equal(subprocess._calls.some(argv => argv.includes('allocate')), false)
})

function pinnedFixture({ legacyWithoutCommit = false, workspaceCommit, hasPriorRun = Boolean(workspaceCommit), replyCommit, branchCommit = COMMIT } = {}) {
  const calls = { resolve: [], gate: [], allocate: [], reports: [], starts: [] }
  const workspaceOf = (base_commit, repository_path = REPOSITORY) => ({
    workspace_id: 'test-workspace', workspace_path: '/tmp/test-workspace', source_path: '/tmp/test-source',
    records_path: '/tmp/test-workspace/records', workspace_mode: 'ISOLATED_WRITE',
    repository_path, base_ref: 'main', base_commit,
  })
  let workspace = workspaceCommit ? workspaceOf(workspaceCommit) : null
  const fs = makeFs(hasPriorRun ? {
    [LOGICAL_FILE]: JSON.stringify({
      logical_run_id: 'construction-pin', task_id: 'construction-pin', template_id: definition.id,
      lifecycle: { state: 'WAITING_HUMAN' }, segments: [{ run_id: 'prior', status: 'AWAITING_HUMAN_preflight' }],
      construction_preflight: {
        result: { route: 'PASS', summary: '资格通过', blockers: '', baseline_version: 'V1' },
        report_sha256: 'a'.repeat(64), cwd: REPOSITORY, run_dir: null, base_branch: 'main',
        ...(!legacyWithoutCommit ? { base_commit: COMMIT } : {}),
      },
    }),
  } : {})
  const subprocess = makeIsolatedSubprocess({
    fs,
    spawnHandler(spec) {
      if (resolveRef(spec)) {
        calls.resolve.push(spec)
        return { stdout: branchCommit + '\n' }
      }
      if (!spec.argv[1].endsWith('/construction-preflight-gate.mjs')) return
      calls.gate.push(spec.argv)
      branchCommit = ADVANCED
      return { stdout: JSON.stringify({ route: 'PASS', summary: '资格通过', blockers: '', baseline_version: 'V1', reasons: [], report_markdown: '# 资格检查\n通过\n' }) }
    },
    wsHost(command, input) {
      if (command === 'context') return { ok: true, workspace, events: [] }
      if (command === 'allocate') {
        calls.allocate.push(input)
        workspace ||= workspaceOf(replyCommit || input.base_commit || branchCommit, input.repository_path)
        return { ok: true, workspace }
      }
      return { ok: true, workspace }
    },
    nodeIsolationHost(command, input) {
      if (command === 'writeConstructionPreflight') {
        calls.reports.push(input)
        return { ok: true, sha256: 'a'.repeat(64) }
      }
      return { ok: true, guarantee: 'enforced', backend: 'test' }
    },
  })
  const { definedTools } = loadHost({
    fs, subprocess,
    workflowEngine: {
      start(request) {
        calls.starts.push(request)
        return { id: 'pinned-engine', result: Promise.resolve({ stopReason: 'completed', value: { status: 'DONE' } }) }
      },
    },
    agents: { requireInitiator: () => ({}), currentInitiator: () => ({ session: { header: { cwd: REPOSITORY } } }) },
  })
  const run = (args = {}) => definedTools.find(t => t.name === 'wf_run').execute({
    taskId: 'construction-pin', dsl: definition,
    multicaTaskId: 'WFM-TEST', multicaProfile: 'fixture', multicaWorkspaceId: 'workspace-id', ...args,
  })
  return { calls, fs, run }
}

test('首次资格检查后分支前进也不会改变工作区基线', async () => {
  const { calls, fs, run } = pinnedFixture()
  await run()
  assert.equal(refArg(calls.gate[0]), COMMIT)
  assert.equal(calls.resolve.length, 1)
  assert.equal(calls.resolve[0].cwd, REPOSITORY)
  assert.equal(calls.gate[0][calls.gate[0].indexOf('--repo') + 1], REPOSITORY)
  assert.equal(calls.allocate[0].repository_path, REPOSITORY)
  assert.equal(calls.allocate[0].base_ref, 'main')
  assert.equal(calls.allocate[0].base_commit, COMMIT)
  assert.equal(calls.starts.length, 1)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(JSON.parse(fs._files.get(LOGICAL_FILE)).construction_preflight.base_commit, COMMIT)
})

test('续跑复用既有工作区和已固定资格，不重新解析前进后的分支', async () => {
  const { calls, run } = pinnedFixture({ workspaceCommit: COMMIT, branchCommit: ADVANCED })
  await run({ entry: 'preflight' })
  assert.equal(calls.resolve.length, 0)
  assert.equal(calls.gate.length, 0)
  assert.equal(calls.reports[0].expected_sha256, 'a'.repeat(64))
  assert.equal(calls.allocate[0].base_commit, COMMIT)
  assert.equal(calls.starts.length, 1)
})

test('旧资格续跑在既有工作区提交重新核验，不采用前进后的分支', async () => {
  const { calls, fs, run } = pinnedFixture({ legacyWithoutCommit: true, workspaceCommit: COMMIT, branchCommit: ADVANCED })
  await run({ entry: 'preflight' })
  assert.equal(calls.resolve.length, 0)
  assert.equal(refArg(calls.gate[0]), COMMIT)
  assert.equal(calls.allocate[0].base_commit, COMMIT)
  assert.equal(calls.starts.length, 1)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(JSON.parse(fs._files.get(LOGICAL_FILE)).construction_preflight.base_commit, COMMIT)
})

test('既有工作区提交不匹配资格时阻断，不重新签发或启动', async () => {
  const { calls, run } = pinnedFixture({ workspaceCommit: ADVANCED })
  const out = JSON.parse(await run({ entry: 'preflight' }))
  assert.equal(out.code, 'PREFLIGHT_GATE_FAILED')
  assert.equal(calls.gate.length, 0)
  assert.equal(calls.allocate.length, 0)
  assert.equal(calls.starts.length, 0)
})

test('旧运行已有执行段却无工作区时，不以当前分支创建替代现场', async () => {
  const { calls, run } = pinnedFixture({ legacyWithoutCommit: true, hasPriorRun: true })
  const out = JSON.parse(await run({ entry: 'preflight' }))
  assert.equal(out.code, 'PREFLIGHT_GATE_FAILED')
  assert.equal(calls.resolve.length, 0)
  assert.equal(calls.allocate.length, 0)
  assert.equal(calls.starts.length, 0)
})

test('分配结果偏离签发提交时不得启动工作流', async () => {
  const { calls, run } = pinnedFixture({ replyCommit: ADVANCED })
  assert.match(await run(), /Run Workspace 分配失败/)
  assert.equal(calls.allocate[0].base_commit, COMMIT)
  assert.equal(calls.starts.length, 0)
})
