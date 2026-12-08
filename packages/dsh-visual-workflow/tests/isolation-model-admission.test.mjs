import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadHost } from './helpers/load-host.mjs'
import { DSH_HOME, makeFs, makeIsolatedSubprocess } from './helpers/fake-services.mjs'

const model = 'model-1'
function dsl(provider) {
  return {
    id: 'admission', name: '隔离模型准入', entry: 'work', control: { maxRounds: 3 },
    nodes: [{ id: 'work', profile: 'dev', goal: 'check', model: { provider, model } }],
    edges: [{ from: 'work', to: '$end', on: 'success' }],
  }
}

test('隔离目录不把 ACP 或未审核的执行器当作可选模型，运行前不发模型请求', async () => {
  const fs = makeFs({
    [DSH_HOME + '/visual-workflow/isolated-model-providers.json']: JSON.stringify({
      modelOnly: ['vendor-http', 'antigravity-acp'],
    }),
  })
  const lists = []
  let streams = 0
  const subprocess = makeIsolatedSubprocess({ fs })
  const { handlers, definedTools } = loadHost({
    fs, subprocess,
    llm: {
      listProviders: () => ['vendor-http', 'compatible', 'agent-looking', 'antigravity-acp'].map(id => ({ id })),
      listConfigurableProviders: () => [{ provider: 'compatible', settingsNs: 'llm-pi-ai' }],
      async listModels(provider) { lists.push(provider); return [{ id: model }] },
      async prepareCall() { streams++; throw new Error('不得直接调用') },
      async *stream() { streams++; yield { type: 'finish', reason: { kind: 'stop' } } },
    },
    workflowEngine: { start() { assert.fail('不支持的节点不得进入引擎') } },
    agents: { requireInitiator: () => ({}), currentInitiator: () => null },
  })
  const catalog = await handlers.get('vwf.models')({})
  assert.deepEqual(catalog.providers.map(p => p.id), ['vendor-http', 'compatible'])
  assert.deepEqual(lists, ['vendor-http', 'compatible'], '查询被阻断的目录也可能启动外部 Agent')
  assert.equal(catalog.unavailable.find(p => p.id === 'antigravity-acp').code, 'EXTERNAL_AGENT_ISOLATION_REQUIRED')
  assert.equal(catalog.unavailable.find(p => p.id === 'agent-looking').code, 'ISOLATED_PROVIDER_NOT_APPROVED')

  const preview = await handlers.get('vwf.probe')({ dsl: dsl('antigravity-acp') })
  assert.equal(preview.ok, false)
  assert.equal(preview.results[0].code, 'EXTERNAL_AGENT_ISOLATION_REQUIRED')
  const out = JSON.parse(await definedTools.find(tool => tool.name === 'wf_run').execute({
    dsl: dsl('antigravity-acp'), taskId: 'admission-acp',
  }))
  assert.equal(out.stage, 'preflight_probe')
  assert.equal(out.failures[0].code, preview.results[0].code)
  assert.equal(streams, 0)
  assert.equal(subprocess._calls.some(argv => argv.includes('allocate')), false)
})
