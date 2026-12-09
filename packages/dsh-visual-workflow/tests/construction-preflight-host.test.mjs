import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadHost } from './helpers/load-host.mjs'
import { makeFs, makeIsolatedSubprocess } from './helpers/fake-services.mjs'

const definition = {
  id: 'wf-construction-full-feature', name: '资格门', entry: 'preflight',
  nodes: [{ id: 'preflight', profile: 'requirements', mechanical: 'construction-preflight', goal: '核实资格' }],
  edges: [{ from: 'preflight', to: '$end', on: 'success' }],
}

test('wf_run 不接受调用方伪造资格；以 Multica 契约运行并保存 BLOCKED 报告', async () => {
  const fs = makeFs({})
  const gateCalls = [], reports = []
  const subprocess = makeIsolatedSubprocess({
    fs,
    spawnHandler(spec) {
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
