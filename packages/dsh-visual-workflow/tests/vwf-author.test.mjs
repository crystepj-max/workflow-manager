// WFM-1330 切片 1 + WFM-1331 切片 2：vwf_author 受控构建工具单测与集成测试
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadHost } from './helpers/load-host.mjs'
import { REPO, DSH_HOME, USER_DIR, SKILL_ROOT, asModelOnlyLlm, makeFs, makeSubprocess, sandboxPolicy } from './helpers/fake-services.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const validatorCoreSrc = readFileSync(join(here, '..', '..', '..', 'scripts', 'validate-core.cjs'), 'utf8')
const schemaProtocolCoreSrc = readFileSync(join(here, '..', '..', '..', 'scripts', 'schema-protocol-core.cjs'), 'utf8')
const projectionCoreSrc = readFileSync(join(here, '..', '..', '..', 'scripts', 'projection-core.cjs'), 'utf8')
const outcomePresetsSrc = readFileSync(join(here, '..', 'dist', 'outcome-presets.json'), 'utf8')

const OFFICIAL_BUILTIN = JSON.stringify({
  id: 'official-builtin',
  name: '正式内置样例',
  description: '内置只读工作流',
  entry: 'dev',
  control: { maxRounds: 3 },
  heteroCheck: 'weak',
  nodes: [
    {
      id: 'dev',
      profile: 'dev',
      label: '实现',
      goal: '实现目标',
      model: { provider: 'vendor-http', model: 'model-a' },
      output: {
        outcomePath: '$.route',
        schema: {
          type: 'object',
          properties: { route: { type: 'string', enum: ['READY', 'BLOCKED'] } },
          required: ['route'],
          additionalProperties: false,
        },
      },
    },
    {
      id: 'review',
      profile: 'review',
      label: '评审',
      goal: '评审目标',
      model: { provider: 'vendor-http', model: 'model-b' },
      output: {
        outcomePath: '$.route',
        schema: {
          type: 'object',
          properties: { route: { type: 'string', enum: ['APPROVE', 'RETURN_DEV'] } },
          required: ['route'],
          additionalProperties: false,
        },
      },
    },
  ],
  edges: [
    { from: 'dev', to: 'review', outcome: 'READY' },
    { from: 'dev', to: '$end', outcome: 'BLOCKED' },
    { from: 'review', to: '$end', outcome: 'APPROVE' },
    { from: 'review', to: 'dev', outcome: 'RETURN_DEV', countRound: true },
  ],
}, null, 2) + '\n'

function makeLlm({ fail = {}, noStream = false, internalError = false } = {}) {
  const streams = []
  const llm = asModelOnlyLlm({
    listProviders: () => {
      return ['vendor-http', 'compatible'].map((id) => ({ id }))
    },
    async listModels(provider) {
      return provider === 'vendor-http'
        ? [{ id: 'model-a' }, { id: 'model-b' }]
        : [{ id: 'compat-1' }]
    },
    stream(opts) {
      streams.push(opts)
      if (noStream) return { not: 'iterable' }
      if (internalError) {
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'content.some is not a function', code: 'UNKNOWN' } } }
        })()
      }
      const key = opts.provider + '\u0000' + opts.model
      const f = fail[key]
      if (f) {
        return (async function* () {
          yield { type: 'finish', reason: { kind: f.kind || 'error', failure: { message: f.message || 'probe fail', code: f.code, status: f.status } } }
        })()
      }
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  })
  llm._streams = streams
  return llm
}

function setup({ failPattern, withLlm = true, llmOpts = {}, withFs = true, withSubprocess = true, withAgents = true, extraFiles = {}, subOpts = {}, sessionCwd = null, repoRoot = undefined } = {}) {
  const seed = {
    [REPO + '/.generated/official-builtin/vwf-dsl.json']: OFFICIAL_BUILTIN,
    [REPO + '/scripts/validate-core.cjs']: validatorCoreSrc,
    [REPO + '/scripts/schema-protocol-core.cjs']: schemaProtocolCoreSrc,
    [REPO + '/scripts/projection-core.cjs']: projectionCoreSrc,
    [REPO + '/packages/dsh-visual-workflow/dist/outcome-presets.json']: outcomePresetsSrc,
    ...extraFiles,
  }
  const fs = withFs ? makeFs(seed) : undefined
  const sub = withSubprocess ? makeSubprocess({ failPattern, fs, ...subOpts }) : undefined
  const llm = withLlm ? makeLlm(llmOpts) : undefined
  const initiator = sessionCwd ? { session: { header: { cwd: sessionCwd } } } : null
  const loaded = loadHost({
    fs,
    subprocess: sub,
    sandboxPolicy,
    ...(repoRoot === undefined ? {} : { repoRoot }),
    agents: withAgents ? { currentInitiator: () => initiator, requireInitiator: () => (initiator || {}) } : undefined,
    ...(llm ? { llm } : {}),
  })
  const tool = loaded.definedTools.find((t) => t.name === 'vwf_author')
  const invoke = async (args) => JSON.parse(await tool.execute(args))
  return { ...loaded, fs, sub, llm, tool, invoke }
}

function blueprintSample(overrides = {}) {
  return {
    id: 'my-dev-review',
    displayName: '对话开发审核流',
    description: '实现后评审，不通过打回重做',
    entry: 'dev',
    control: { maxRounds: 3 },
    heteroCheck: 'weak',
    nodes: [
      {
        id: 'dev',
        profile: 'dev',
        label: '代码实现',
        goal: '完成实现并自测',
        output: {
          outcomePath: '$.route',
          schema: {
            type: 'object',
            properties: {
              route: { type: 'string', enum: ['READY', 'BLOCKED'] },
              summary: { type: 'string' },
            },
            required: ['route', 'summary'],
            additionalProperties: false,
          },
        },
      },
      {
        id: 'review',
        profile: 'review',
        label: '代码审核',
        goal: '独立审核实现并给结论',
        output: {
          outcomePath: '$.route',
          schema: {
            type: 'object',
            properties: {
              route: { type: 'string', enum: ['APPROVE', 'RETURN_DEV'] },
              feedback: { type: 'string' },
            },
            required: ['route', 'feedback'],
            additionalProperties: false,
          },
        },
      },
    ],
    edges: [
      { from: 'dev', to: 'review', outcome: 'READY' },
      { from: 'dev', to: '$end', outcome: 'BLOCKED' },
      { from: 'review', to: '$end', outcome: 'APPROVE' },
      { from: 'review', to: 'dev', outcome: 'RETURN_DEV', countRound: true },
    ],
    bindings: {
      models: {
        dev: { provider: 'vendor-http', model: 'model-a' },
        review: { provider: 'vendor-http', model: 'model-b' },
      },
    },
    ...overrides,
  }
}

test('WFM-1330/WFM-1331：agents 存在时注册 vwf_author（含切片 1+2 全部 op），缺失时不注册；未知 op 均被拒绝', async () => {
  const withoutAgents = setup({ withAgents: false })
  assert.equal(withoutAgents.tool, undefined, '无 agents 时不注册 vwf_author')

  const { tool, invoke } = setup()
  assert.ok(tool, 'agents 存在时应注册 vwf_author')
  for (const expectedOp of [
    'list_workflows', 'models', 'outcome_presets', 'list_roles', 'get_role',
    'validate_role', 'role_usage', 'create_role', 'update_role', 'remove_role',
    'validate', 'save_workflow', 'remove_workflow',
    'get_model_override', 'save_model_override', 'clear_model_override', 'probe',
  ]) {
    assert.ok(tool.parameters.op.description.includes(expectedOp), '工具 schema 须暴露 op=' + expectedOp)
  }
  for (const badOp of ['', 'unknown_op', 'delete_all', '__proto__', 'constructor']) {
    const res = await invoke({ op: badOp })
    assert.equal(res.ok, false, 'op=' + badOp + ' 必须拒绝')
    assert.equal(res.errors[0].at, '$.op')
  }
})

test('WFM-1330：只读查询覆盖模板列表、真实可用模型、结果预设与角色目录/正文', async () => {
  const { invoke } = setup()

  const list = await invoke({ op: 'list_workflows' })
  assert.ok(Array.isArray(list))
  const builtin = list.find((w) => w.id === 'official-builtin')
  assert.ok(builtin && builtin.builtin === true && builtin.dsl.entry === 'dev')

  const models = await invoke({ op: 'models' })
  // vwf.models 现为每个模型附带推理等级目录（efforts；resolveModelInfo 无等级时为空数组）
  assert.deepEqual(models.providers, [
    { id: 'vendor-http', models: [{ id: 'model-a', efforts: [] }, { id: 'model-b', efforts: [] }] },
    { id: 'compatible', models: [{ id: 'compat-1', efforts: [] }] },
  ])

  const presets = await invoke({ op: 'outcome_presets' })
  assert.equal(presets.ok, true, JSON.stringify(presets))
  assert.ok(Array.isArray(presets.presets) && presets.presets.length > 0)

  const roles = await invoke({ op: 'list_roles' })
  assert.ok(Array.isArray(roles.roles) && roles.roles.some((r) => r.id === 'dev'))
  assert.equal(roles.roles.find((r) => r.id === 'dev').content, undefined, '列表不携带正文')

  const devRole = await invoke({ op: 'get_role', id: 'dev' })
  assert.equal(devRole.ok, true, JSON.stringify(devRole))
  assert.equal(devRole.role.id, 'dev')
  assert.ok(typeof devRole.role.content === 'string' && devRole.role.content.length > 0)

  const missingRole = await invoke({ op: 'get_role', id: 'no-such-role' })
  assert.equal(missingRole.ok, false)

  // 无 llm 服务时如实返回空 providers，不伪造模型
  const noLlm = setup({ withLlm: false })
  const emptyModels = await noLlm.invoke({ op: 'models' })
  assert.deepEqual(emptyModels, { providers: [] })
})

test('WFM-1330：validate 同时支持蓝图形态与 DSL 形态，并拦截缺模型、异源冲突、无出口环与越界轮次', async () => {
  const { invoke } = setup()

  const goodBp = await invoke({ op: 'validate', dsl: blueprintSample() })
  assert.equal(goodBp.ok, true, JSON.stringify(goodBp.errors))
  assert.equal(goodBp.sanitized.name, '对话开发审核流')
  assert.equal(goodBp.sanitized.nodes.find((n) => n.id === 'dev').model.model, 'model-a')

  // 缺模型（requireModels: true）
  const noModel = await invoke({
    op: 'validate',
    dsl: blueprintSample({ bindings: { models: { dev: { provider: 'vendor-http', model: 'model-a' } } } }),
  })
  assert.equal(noModel.ok, false)
  assert.ok(noModel.errors.some((e) => e.nodeId === 'review' || String(e.at).includes('review')), JSON.stringify(noModel.errors))

  // dev/review 同模型触发 heteroCheck=weak 拦截
  const sameModel = await invoke({
    op: 'validate',
    dsl: blueprintSample({
      bindings: {
        models: {
          dev: { provider: 'vendor-http', model: 'model-a' },
          review: { provider: 'vendor-http', model: 'model-a' },
        },
      },
    }),
  })
  assert.equal(sameModel.ok, false)
  assert.ok(sameModel.errors.some((e) => e.at === '$.bindings.models'), JSON.stringify(sameModel.errors))

  // maxRounds 越界
  const badRounds = await invoke({ op: 'validate', dsl: blueprintSample({ control: { maxRounds: 12 } }) })
  assert.equal(badRounds.ok, false)
  assert.ok(badRounds.errors.some((e) => e.at === '$.control.maxRounds'), JSON.stringify(badRounds.errors))

  // 环路无出口
  const trapLoop = await invoke({
    op: 'validate',
    dsl: blueprintSample({
      edges: [
        { from: 'dev', to: 'review', outcome: 'READY' },
        { from: 'dev', to: 'review', outcome: 'BLOCKED' },
        { from: 'review', to: 'dev', outcome: 'APPROVE' },
        { from: 'review', to: 'dev', outcome: 'RETURN_DEV', countRound: true },
      ],
    }),
  })
  assert.equal(trapLoop.ok, false)
  assert.ok(trapLoop.errors.some((e) => e.message.includes('出口')), JSON.stringify(trapLoop.errors))
})

test('WFM-1330：save_workflow 新建、防撞名、更新、内置只读与 Fork、UI 同源可见及 remove_workflow 清理', async () => {
  const { invoke, handlers, fs, sub } = setup()

  // 1. 内置模板只读拒绝覆写
  const overwriteBuiltin = await invoke({ op: 'save_workflow', dsl: blueprintSample({ id: 'official-builtin' }), currentId: 'official-builtin' })
  assert.equal(overwriteBuiltin.ok, false)
  assert.equal(overwriteBuiltin.errors[0].at, '$.id')
  assert.match(overwriteBuiltin.errors[0].message, /内置模板只读/)

  // 2. Fork 内置模板为新 ID 保存成功
  const created = await invoke({ op: 'save_workflow', dsl: blueprintSample({ id: 'official-builtin-fork', displayName: '内置改造版' }) })
  assert.equal(created.ok, true, JSON.stringify(created.errors))
  assert.equal(created.id, 'official-builtin-fork')
  assert.ok(fs._files.has(USER_DIR + '/official-builtin-fork.json'), '写入用户模板 JSON')
  assert.ok(sub._calls.some((argv) => argv.join(' ').includes('generate.mjs') && argv.includes('user') && argv.includes(SKILL_ROOT)), '触发 generate.mjs user 生成 Skill')

  // UI 同源 RPC 立即可见
  const uiList = await handlers.get('vwf.workflows.list')({})
  const found = uiList.find((w) => w.id === 'official-builtin-fork')
  assert.ok(found && found.builtin === false && found.name === '内置改造版')

  // 3. 新建同名撞名拒绝（未传 currentId 或传不同 currentId）
  const clash1 = await invoke({ op: 'save_workflow', dsl: blueprintSample({ id: 'official-builtin-fork' }) })
  assert.equal(clash1.ok, false)
  assert.equal(clash1.errors[0].at, '$.id')

  const clash2 = await invoke({ op: 'save_workflow', dsl: blueprintSample({ id: 'official-builtin-fork' }), currentId: 'other-id' })
  assert.equal(clash2.ok, false)
  assert.equal(clash2.errors[0].at, '$.id')

  // 4. 传匹配 currentId 原地更新成功
  const updated = await invoke({
    op: 'save_workflow',
    dsl: blueprintSample({ id: 'official-builtin-fork', displayName: '内置改造版 V2', description: '已更新描述' }),
    currentId: 'official-builtin-fork',
  })
  assert.equal(updated.ok, true, JSON.stringify(updated.errors))
  const diskBp = JSON.parse(fs._files.get(USER_DIR + '/official-builtin-fork.json'))
  assert.equal(diskBp.displayName, '内置改造版 V2')
  assert.equal(diskBp.description, '已更新描述')

  // 5. remove_workflow 拒绝内置模板、非法路径穿越 ID 与不存在 ID
  const rmBuiltin = await invoke({ op: 'remove_workflow', id: 'official-builtin' })
  assert.equal(rmBuiltin.ok, false)
  assert.match(rmBuiltin.errors[0].message, /内置模板只读/)

  const rmTraversal = await invoke({ op: 'remove_workflow', id: '../escape' })
  assert.equal(rmTraversal.ok, false)
  assert.equal(rmTraversal.errors[0].at, '$.id')
  assert.match(rmTraversal.errors[0].message, /非法模板 id/)

  const rmMissing = await invoke({ op: 'remove_workflow', id: 'does-not-exist' })
  assert.equal(rmMissing.ok, false)

  // 6. 删除自定义模板，清理 JSON 与 Skill 目录并从清单消失
  fs._files.set(SKILL_ROOT + '/official-builtin-fork/SKILL.md', '# fork\n')
  fs._files.set(SKILL_ROOT + '/official-builtin-fork/script.mjs', '// fork\n')
  fs._files.set(SKILL_ROOT + '/official-builtin-fork/meta.json', JSON.stringify({ managedBy: 'dsh-visual-workflow', templateId: 'official-builtin-fork', name: 'vwf-official-builtin-fork' }))
  const rmOk = await invoke({ op: 'remove_workflow', id: 'official-builtin-fork' })
  assert.equal(rmOk.ok, true, JSON.stringify(rmOk.errors))
  assert.ok(!fs._files.has(USER_DIR + '/official-builtin-fork.json'))
  const cliCalls = sub._calls.map((argv) => argv.join(' '))
  assert.ok(cliCalls.some((s) => s.includes('detach-user') && s.includes(SKILL_ROOT + '/official-builtin-fork')), '受管技能经 detach-user 原子摘下')
  assert.ok(cliCalls.some((s) => s.includes('purge-user')), '提交后经 purge-user 清理隔离目录')
  const afterList = await invoke({ op: 'list_workflows' })
  assert.equal(afterList.some((w) => w.id === 'official-builtin-fork'), false)
})

test('WFM-1330：save_workflow 生成器失败原子回滚零残留，且 fs 不可用时 fail-closed', async () => {
  const { invoke, fs, sub } = setup({ failPattern: /generate\.mjs.*user/ })
  const bad = await invoke({ op: 'save_workflow', dsl: blueprintSample({ id: 'rollback-case' }) })
  assert.equal(bad.ok, false)
  assert.match(bad.errors[0].message, /已回滚/)
  assert.ok(!fs._files.has(USER_DIR + '/rollback-case.json'), '失败必须原子回滚，不得残留 JSON')
  assert.ok(sub._calls.some((argv) => argv.join(' ').includes('rmSync')), '回滚应调用子进程删除')

  // fs 服务不可用时 save / remove 均清晰报错
  const noFs = setup({ withFs: false })
  const saveNoFs = await noFs.invoke({ op: 'save_workflow', dsl: blueprintSample() })
  assert.equal(saveNoFs.ok, false)
  const rmNoFs = await noFs.invoke({ op: 'remove_workflow', id: 'my-dev-review' })
  assert.equal(rmNoFs.ok, false)
  assert.match(rmNoFs.errors[0].message, /文件能力不可用/)
})

test('WFM-1331：自定义角色校验、创建、引用检查（含未保存蓝图草稿）、全局正文更新、重命名保护、内置只读与安全删除', async () => {
  const { invoke, handlers, fs } = setup()

  // 1. 名称校验：合法名通过；内置名拒绝；非法名拒绝
  const okName = await invoke({ op: 'validate_role', name: 'sec-audit' })
  assert.equal(okName.ok, true, JSON.stringify(okName))
  const clashBuiltin = await invoke({ op: 'validate_role', name: 'dev' })
  assert.equal(clashBuiltin.ok, false)
  const badName = await invoke({ op: 'validate_role', name: '../bad' })
  assert.equal(badName.ok, false)

  // 2. 创建自定义角色并验证 UI 同源列表立即可见
  const created = await invoke({
    op: 'create_role',
    name: 'sec-audit',
    content: '# 安全审计员\n\n审查代码变更中的权限边界与注入风险，仅输出结构化结论。',
  })
  assert.equal(created.ok, true, JSON.stringify(created))
  assert.equal(created.role.id, 'sec-audit')
  assert.equal(created.role.builtin, false)
  assert.ok(fs._files.has(REPO + '/dsh/roles/sec-audit.md'), '角色文件应落盘到 dsh/roles/')

  const uiRoles = await handlers.get('vwf.roles')({})
  assert.ok(uiRoles.roles.some((r) => r.id === 'sec-audit' && r.builtin === false), 'UI 角色列表实时可见')

  // excludeId 用于重命名自检放行
  const selfOk = await invoke({ op: 'validate_role', name: 'sec-audit', excludeId: 'sec-audit' })
  assert.equal(selfOk.ok, true)
  const dupReject = await invoke({ op: 'validate_role', name: 'sec-audit' })
  assert.equal(dupReject.ok, false)

  // 3. 仅在未保存蓝图草稿（displayName）中引用该角色时，usage / 重命名 / 删除均须检出并拦截
  const draftBp = blueprintSample({
    id: 'sec-flow-draft',
    displayName: '安全审计草稿流',
    nodes: [
      {
        id: 'audit',
        profile: 'sec-audit',
        label: '安全审计',
        goal: '执行安全审计',
        output: {
          outcomePath: '$.route',
          schema: {
            type: 'object',
            properties: { route: { type: 'string', enum: ['PASS', 'BLOCKED'] } },
            required: ['route'],
            additionalProperties: false,
          },
        },
      },
    ],
    edges: [
      { from: 'audit', to: '$end', outcome: 'PASS' },
      { from: 'audit', to: '$end', outcome: 'BLOCKED' },
    ],
    bindings: { models: { audit: { provider: 'vendor-http', model: 'model-a' } } },
  })
  const draftUsage = await invoke({ op: 'role_usage', id: 'sec-audit', draftDsl: draftBp })
  assert.equal(draftUsage.ok, true, JSON.stringify(draftUsage))
  assert.equal(draftUsage.count, 1)
  assert.equal(draftUsage.refs[0].draft, true)
  assert.equal(draftUsage.refs[0].workflowName, '安全审计草稿流')

  const renameBlockedByDraft = await invoke({
    op: 'update_role',
    id: 'sec-audit',
    name: 'sec-audit-v2',
    content: '# 安全审计员 V2\n\n更新正文',
    draftDsl: draftBp,
  })
  assert.equal(renameBlockedByDraft.ok, false)
  assert.match(renameBlockedByDraft.errors[0].message, /使用|引用/)

  const removeBlockedByDraft = await invoke({ op: 'remove_role', id: 'sec-audit', draftDsl: draftBp })
  assert.equal(removeBlockedByDraft.ok, false)
  assert.equal(removeBlockedByDraft.usage.count, 1)
  assert.equal(removeBlockedByDraft.usage.refs[0].draft, true)

  // 4. 保存工作流绑定该角色后，持久化引用同样阻断重命名与删除，但允许按 ID 全局修改正文
  const savedWf = await invoke({ op: 'save_workflow', dsl: draftBp })
  assert.equal(savedWf.ok, true, JSON.stringify(savedWf.errors))

  const persistedUsage = await invoke({ op: 'role_usage', id: 'sec-audit' })
  assert.equal(persistedUsage.ok, true)
  assert.equal(persistedUsage.count, 1)
  assert.equal(persistedUsage.refs[0].workflowId, 'sec-flow-draft')

  const contentUpdated = await invoke({
    op: 'update_role',
    id: 'sec-audit',
    name: 'sec-audit',
    content: '# 安全审计员（修订）\n\n新增供应链与依赖审计规则。',
  })
  assert.equal(contentUpdated.ok, true, JSON.stringify(contentUpdated))
  assert.match(contentUpdated.role.content, /供应链与依赖审计/)

  const removeBlockedByWf = await invoke({ op: 'remove_role', id: 'sec-audit' })
  assert.equal(removeBlockedByWf.ok, false)
  assert.equal(removeBlockedByWf.usage.refs[0].workflowId, 'sec-flow-draft')

  // 5. 内置角色严格只读：拒绝更新、重命名与删除
  const updateBuiltin = await invoke({ op: 'update_role', id: 'dev', name: 'dev', content: '# 覆盖内置' })
  assert.equal(updateBuiltin.ok, false)
  assert.match(updateBuiltin.errors[0].message, /内置角色只读/)

  const removeBuiltin = await invoke({ op: 'remove_role', id: 'dev' })
  assert.equal(removeBuiltin.ok, false)
  assert.match(removeBuiltin.errors[0].message, /内置角色只读/)

  // 6. 删除引用工作流后：零引用重命名放行，再零引用删除成功且 UI 列表消失
  const rmWf = await invoke({ op: 'remove_workflow', id: 'sec-flow-draft' })
  assert.equal(rmWf.ok, true)

  const renamed = await invoke({
    op: 'update_role',
    id: 'sec-audit',
    name: 'sec-auditor',
    content: '# 安全审计员（更名后）\n\n零引用重命名成功。',
  })
  assert.equal(renamed.ok, true, JSON.stringify(renamed))
  assert.equal(renamed.role.id, 'sec-auditor')
  assert.ok(!fs._files.has(REPO + '/dsh/roles/sec-audit.md'), '旧角色文件已删除')
  assert.ok(fs._files.has(REPO + '/dsh/roles/sec-auditor.md'), '新角色文件已写入')

  const removed = await invoke({ op: 'remove_role', id: 'sec-auditor' })
  assert.equal(removed.ok, true, JSON.stringify(removed))
  assert.ok(!fs._files.has(REPO + '/dsh/roles/sec-auditor.md'))
  const rolesAfter = await handlers.get('vwf.roles')({})
  assert.equal(rolesAfter.roles.some((r) => r.id === 'sec-auditor'), false)

  // 7. fs 或 subprocess 不可用时删除角色 fail-closed，不伪造成功
  const noFs = setup({ withFs: false })
  const rmRoleNoFs = await noFs.invoke({ op: 'remove_role', id: 'sec-auditor' })
  assert.equal(rmRoleNoFs.ok, false)
  assert.match(rmRoleNoFs.errors[0].message, /文件能力不可用/)

  const noSub = setup({ withSubprocess: false })
  const rmRoleNoSub = await noSub.invoke({ op: 'remove_role', id: 'sec-auditor' })
  assert.equal(rmRoleNoSub.ok, false)
  assert.match(rmRoleNoSub.errors[0].message, /文件能力不可用/)
})

test('WFM-1331：内置模板模型覆盖读取、保存、UI 同源生效、边界拒绝与清除恢复默认', async () => {
  const { invoke, handlers, fs } = setup()
  const OV_FILE = DSH_HOME + '/visual-workflow/model-overrides/official-builtin.json'

  // 1. 初始读取返回空覆盖
  const init = await invoke({ op: 'get_model_override', id: 'official-builtin' })
  assert.equal(init.ok, true, JSON.stringify(init))
  assert.deepEqual(init.overrides, {})

  // 路径穿越 ID 拒绝
  const badId = await invoke({ op: 'get_model_override', id: '../escape' })
  assert.equal(badId.ok, false)
  assert.equal(badId.errors[0].at, '$.id')

  // 2. 空覆盖保存拒绝并引导改用清除
  const emptySave = await invoke({ op: 'save_model_override', id: 'official-builtin', overrides: {} })
  assert.equal(emptySave.ok, false)
  assert.equal(emptySave.errors[0].at, '$.overrides')
  assert.match(emptySave.errors[0].message, /清除覆盖/)

  // 3. 保存节点级与 $default 覆盖，内置身份不变且 UI / list_workflows 立即生效
  const saved = await invoke({
    op: 'save_model_override',
    id: 'official-builtin',
    overrides: {
      dev: { provider: 'compatible', model: 'compat-1' },
      $default: { provider: 'vendor-http', model: 'model-b' },
    },
  })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.ok(fs._files.has(OV_FILE), '覆盖 JSON 应落盘')

  const afterSave = await invoke({ op: 'get_model_override', id: 'official-builtin' })
  assert.deepEqual(afterSave.overrides, {
    dev: { provider: 'compatible', model: 'compat-1' },
    $default: { provider: 'vendor-http', model: 'model-b' },
  })

  const uiList = await handlers.get('vwf.workflows.list')({})
  const builtinEntry = uiList.find((w) => w.id === 'official-builtin')
  assert.equal(builtinEntry.builtin, true, '保持内置身份不 Fork')
  assert.equal(builtinEntry.modelOverridden, true)
  assert.equal(builtinEntry.dsl.nodes.find((n) => n.id === 'dev').model.model, 'compat-1')
  assert.equal(builtinEntry.dsl.nodes.find((n) => n.id === 'review').model.model, 'model-b')

  // 4. 对自定义模板尝试保存模型覆盖必须拒绝并引导直接编辑绑定
  const customSaved = await invoke({ op: 'save_workflow', dsl: blueprintSample({ id: 'custom-no-override' }) })
  assert.equal(customSaved.ok, true)
  const customOverride = await invoke({
    op: 'save_model_override',
    id: 'custom-no-override',
    overrides: { dev: { provider: 'compatible', model: 'compat-1' } },
  })
  assert.equal(customOverride.ok, false)
  assert.equal(customOverride.errors[0].at, '$.id')
  assert.match(customOverride.errors[0].message, /仅内置模板支持模型覆盖/)

  // 5. 清除内置模板覆盖后恢复默认且磁盘无残留
  const cleared = await invoke({ op: 'clear_model_override', id: 'official-builtin' })
  assert.equal(cleared.ok, true, JSON.stringify(cleared))
  assert.ok(!fs._files.has(OV_FILE), '覆盖文件应被清除')
  const afterClear = await invoke({ op: 'get_model_override', id: 'official-builtin' })
  assert.deepEqual(afterClear.overrides, {})
  const listAfterClear = await invoke({ op: 'list_workflows' })
  const restored = listAfterClear.find((w) => w.id === 'official-builtin')
  assert.equal(restored.dsl.nodes.find((n) => n.id === 'dev').model.model, 'model-a')

  // 6. fs 或 subprocess 不可用时 fail-closed
  const noFs = setup({ withFs: false })
  const ovNoFs = await noFs.invoke({ op: 'save_model_override', id: 'official-builtin', overrides: { dev: { provider: 'vendor-http', model: 'model-a' } } })
  assert.equal(ovNoFs.ok, false)
  assert.match(ovNoFs.errors[0].message, /文件能力不可用/)

  const noSub = setup({ withSubprocess: false })
  const clrNoSub = await noSub.invoke({ op: 'clear_model_override', id: 'official-builtin' })
  assert.equal(clrNoSub.ok, false)
  assert.match(clrNoSub.errors[0].message, /清除失败/)
})

test('WFM-1331：实时模型 Probe 静态短路、全可用去重与强刷、失败诊断不越权保存、降级/内部错误与 llm 不可用', async () => {
  // 1. 静态非法短路：llm.stream 零调用
  {
    const { invoke, llm } = setup()
    const bad = await invoke({
      op: 'probe',
      dsl: blueprintSample({ bindings: { models: { dev: { provider: 'vendor-http', model: 'model-a' } } } }),
    })
    assert.equal(bad.ok, false)
    assert.equal(bad.stage, 'static')
    assert.equal(llm._streams.length, 0, '静态失败不得发起外部 LLM 探针调用')
  }

  // 2. 全可用 + 同模型去重 + 5s 短时缓存命中 + force=true 强刷
  {
    const { invoke, llm } = setup()
    const sharedModelBp = blueprintSample({
      heteroCheck: 'off',
      bindings: {
        models: {
          dev: { provider: 'vendor-http', model: 'model-a' },
          review: { provider: 'vendor-http', model: 'model-a' },
        },
      },
    })
    const r1 = await invoke({ op: 'probe', dsl: sharedModelBp })
    assert.equal(r1.ok, true, JSON.stringify(r1))
    assert.equal(r1.stage, 'probe')
    assert.equal(r1.cached, false)
    assert.equal(r1.results.length, 1, '两节点共享同模型须去重为 1 次探针')
    assert.deepEqual(r1.results[0].nodes, ['dev', 'review'])
    assert.equal(r1.results[0].status, 'available')
    assert.equal(llm._streams.length, 1)

    const r2 = await invoke({ op: 'probe', dsl: sharedModelBp })
    assert.equal(r2.ok, true)
    assert.equal(r2.cached, true, '短时窗口应命中缓存')
    assert.equal(llm._streams.length, 1, '命中缓存不得重复请求')

    const r3 = await invoke({ op: 'probe', dsl: sharedModelBp, force: true })
    assert.equal(r3.ok, true)
    assert.equal(r3.cached, false, 'force=true 必须跳过缓存强刷')
    assert.equal(llm._streams.length, 2)
  }

  // 3. 单模型探测失败 → 标出原因与受影响节点；静态合法蓝图仍允许用户确认保存；替换模型后复测通过
  {
    const { invoke } = setup({
      llmOpts: {
        fail: {
          'vendor-http\u0000model-b': { code: 'QUOTA_EXCEEDED', status: 402, message: '余额不足' },
        },
      },
    })
    const bp = blueprintSample({ id: 'probe-replace-case' })
    const failed = await invoke({ op: 'probe', dsl: bp })
    assert.equal(failed.ok, false)
    assert.equal(failed.stage, 'probe')
    const badRes = failed.results.find((x) => x.model === 'model-b')
    assert.ok(badRes && badRes.status === 'quota', JSON.stringify(failed.results))
    assert.deepEqual(badRes.nodes, ['review'])

    // 诊断不越权：静态合法蓝图在 Probe 失败时仍允许经用户确认保存
    const savedAnyway = await invoke({ op: 'save_workflow', dsl: bp })
    assert.equal(savedAnyway.ok, true, 'Probe 失败不得硬阻断静态合法蓝图保存')

    // 替换失败节点模型为 compatible/compat-1 后强刷复测通过
    const fixedBp = blueprintSample({
      id: 'probe-replace-case',
      bindings: {
        models: {
          dev: { provider: 'vendor-http', model: 'model-a' },
          review: { provider: 'compatible', model: 'compat-1' },
        },
      },
    })
    const retried = await invoke({ op: 'probe', dsl: fixedBp, force: true })
    assert.equal(retried.ok, true, JSON.stringify(retried))
    assert.ok(retried.results.every((x) => x.status === 'available'))
  }

  // 4. 隔离桥失败（noStream → MODEL_BRIDGE_FAILED）与探针内部错误（probe_internal_error / PROBE_INTERNAL_ERROR）均如实上报
  {
    const degradedEnv = setup({ llmOpts: { noStream: true } })
    const deg = await degradedEnv.invoke({ op: 'probe', dsl: blueprintSample(), force: true })
    assert.equal(deg.ok, false)
    assert.equal(deg.stage, 'probe')
    assert.ok(deg.results.every((r) => r.status === 'provider_error' && r.code === 'MODEL_BRIDGE_FAILED'), JSON.stringify(deg.results))

    const internalEnv = setup({ llmOpts: { internalError: true } })
    const ie = await internalEnv.invoke({ op: 'probe', dsl: blueprintSample(), force: true })
    assert.equal(ie.ok, false)
    assert.equal(ie.stage, 'probe')
    assert.ok(ie.results.every((r) => r.status === 'probe_internal_error' && r.code === 'PROBE_INTERNAL_ERROR'), JSON.stringify(ie.results))
  }

  // 5. llm 服务不可用 → 返回 LLM_SERVICE_UNAVAILABLE 与受影响节点清单
  {
    const noLlm = setup({ withLlm: false })
    const unavail = await noLlm.invoke({ op: 'probe', dsl: blueprintSample() })
    assert.equal(unavail.ok, false)
    assert.equal(unavail.stage, 'probe')
    assert.equal(unavail.code, 'LLM_SERVICE_UNAVAILABLE')
    assert.equal(unavail.results.length, 2)
    assert.ok(unavail.results.every((r) => r.code === 'LLM_SERVICE_UNAVAILABLE'))
  }
})

test('PR#393 审查回归 A1/A2/A3/A4/A5/B2：原地更新回滚、独立技能归属守卫、UI 刷新信号、草稿不遮落盘引用、项目自定义角色透传与严格模型覆盖键校验', async () => {
  // A1：原地更新生成器失败时，原模板 JSON 完整保留且无暂存残留
  {
    let shouldFail = false
    const { invoke, fs, handlers } = setup({
      subOpts: {
        spawnHandler: (spec) => {
          if (shouldFail && spec.argv.join(' ').includes('generate.mjs') && spec.argv.includes('user')) {
            return { exitCode: 1, stdout: '', stderr: 'simulated skill gen failure' }
          }
          return undefined
        },
      },
    })
    const v1 = await invoke({ op: 'save_workflow', dsl: blueprintSample({ id: 'inplace-safe', displayName: '原版 V1' }) })
    assert.equal(v1.ok, true, JSON.stringify(v1))
    const revBefore = await handlers.get('vwf.catalog.version')({})

    shouldFail = true
    const badUpd = await invoke({
      op: 'save_workflow',
      dsl: blueprintSample({ id: 'inplace-safe', displayName: '失败更新 V2' }),
      currentId: 'inplace-safe',
    })
    assert.equal(badUpd.ok, false)
    assert.match(badUpd.errors[0].message, /已回滚/)
    const kept = JSON.parse(fs._files.get(USER_DIR + '/inplace-safe.json'))
    assert.equal(kept.displayName, '原版 V1', '更新失败不得删除或覆盖原有模板 JSON')
    const leftovers = [...fs._files.keys()].filter((k) => k.includes('.stage-'))
    assert.deepEqual(leftovers, [], '失败后不得残留暂存文件')
    const revAfterFail = await handlers.get('vwf.catalog.version')({})
    assert.equal(revAfterFail.workflows, revBefore.workflows, '失败写入不得推进修订号')
  }

  // A2：新建遇到同名独立技能拒绝覆盖；删除模板时不误删同名独立技能
  {
    const { invoke, fs, sub } = setup({
      extraFiles: {
        [SKILL_ROOT + '/workflow-authoring/SKILL.md']: '# 独立构建技能\n',
        [USER_DIR + '/orphan-foreign.json']: JSON.stringify(blueprintSample({ id: 'orphan-foreign' }), null, 2),
        [SKILL_ROOT + '/orphan-foreign/SKILL.md']: '# 同名独立技能\n',
      },
    })
    const clashForeign = await invoke({ op: 'save_workflow', dsl: blueprintSample({ id: 'workflow-authoring' }) })
    assert.equal(clashForeign.ok, false)
    assert.equal(clashForeign.errors[0].at, '$.id')
    assert.match(clashForeign.errors[0].message, /非当前工作流受管技能/)
    assert.equal(fs._files.has(USER_DIR + '/workflow-authoring.json'), false, '拒绝后不得落盘模板 JSON')
    assert.equal(fs._files.get(SKILL_ROOT + '/workflow-authoring/SKILL.md'), '# 独立构建技能\n', '独立技能正文不得被改写')

    const rmRes = await invoke({ op: 'remove_workflow', id: 'orphan-foreign' })
    assert.equal(rmRes.ok, true, JSON.stringify(rmRes))
    assert.equal(fs._files.has(USER_DIR + '/orphan-foreign.json'), false)
    assert.equal(fs._files.get(SKILL_ROOT + '/orphan-foreign/SKILL.md'), '# 同名独立技能\n', '删除工作流不得误删同名独立技能')
    assert.equal(sub._calls.some((c) => c.join(' ').includes('remove-user') && c.join(' ').includes('orphan-foreign')), false, 'host 判定为独立技能时不应触发技能目录删除')
  }

  // A3：对话侧写入推进 vwf.catalog.version（模板 / 模型覆盖 / 角色各自独立递增）
  {
    const { invoke, handlers } = setup()
    const r0 = await handlers.get('vwf.catalog.version')({})
    assert.deepEqual(r0, { workflows: 0, roles: 0 })

    assert.equal((await invoke({ op: 'save_workflow', dsl: blueprintSample({ id: 'rev-wf' }) })).ok, true)
    const r1 = await handlers.get('vwf.catalog.version')({})
    assert.equal(r1.workflows, 1)
    assert.equal(r1.roles, 0)

    assert.equal((await invoke({ op: 'save_model_override', id: 'official-builtin', overrides: { dev: { provider: 'compatible', model: 'compat-1' } } })).ok, true)
    const r2 = await handlers.get('vwf.catalog.version')({})
    assert.equal(r2.workflows, 2)

    assert.equal((await invoke({ op: 'clear_model_override', id: 'official-builtin' })).ok, true)
    const r3 = await handlers.get('vwf.catalog.version')({})
    assert.equal(r3.workflows, 3)

    assert.equal((await invoke({ op: 'remove_workflow', id: 'rev-wf' })).ok, true)
    const r4 = await handlers.get('vwf.catalog.version')({})
    assert.equal(r4.workflows, 4)

    assert.equal((await invoke({ op: 'create_role', name: 'rev-role', content: '# 修订角色\n\n职责说明。' })).ok, true)
    const r5 = await handlers.get('vwf.catalog.version')({})
    assert.equal(r5.roles, 1)

    assert.equal((await invoke({ op: 'update_role', id: 'rev-role', name: 'rev-role', content: '# 修订角色\n\n更新后职责说明。' })).ok, true)
    const r6 = await handlers.get('vwf.catalog.version')({})
    assert.equal(r6.roles, 2)

    assert.equal((await invoke({ op: 'remove_role', id: 'rev-role' })).ok, true)
    const r7 = await handlers.get('vwf.catalog.version')({})
    assert.equal(r7.roles, 3)
  }

  // A4：未保存草稿移除角色引用时，落盘模板引用仍须保留，重命名与删除均须拦截
  {
    const { invoke } = setup()
    assert.equal((await invoke({ op: 'create_role', name: 'guard-role', content: '# 守卫角色\n\n用于验证草稿不遮蔽落盘引用。' })).ok, true)
    const persistedBp = blueprintSample({ id: 'persisted-uses-guard' })
    persistedBp.nodes[0].profile = 'guard-role'
    const savedGuard = await invoke({ op: 'save_workflow', dsl: persistedBp })
    assert.equal(savedGuard.ok, true, JSON.stringify(savedGuard))
    const draftRemovedRef = blueprintSample({ id: 'persisted-uses-guard' }) // dev 改回内置 dev
    const usage = await invoke({ op: 'role_usage', id: 'guard-role', draftDsl: draftRemovedRef })
    assert.equal(usage.ok, true)
    assert.equal(usage.count, 1, '未保存草稿移除引用不得遮蔽落盘模板引用')
    assert.equal(usage.refs[0].workflowId, 'persisted-uses-guard')
    const rmBlocked = await invoke({ op: 'remove_role', id: 'guard-role', draftDsl: draftRemovedRef })
    assert.equal(rmBlocked.ok, false, '落盘模板仍在引用时必须拒绝删除角色')
    const renameBlocked = await invoke({ op: 'update_role', id: 'guard-role', name: 'guard-role-v2', content: '# 守卫\n\n改名', draftDsl: draftRemovedRef })
    assert.equal(renameBlocked.ok, false, '落盘模板仍在引用时必须拒绝重命名角色')
  }

  // A5：会话项目创建自定义角色后保存工作流，生成器必须收到会话项目的 --custom-roles-dir
  {
    const { invoke, sub } = setup({ sessionCwd: '/session/independent-app' })
    assert.equal((await invoke({ op: 'create_role', name: 'app-auditor', content: '# 独立项目审计员\n\n检查接口契约。' })).ok, true)
    const appBp = blueprintSample({ id: 'app-audit-flow' })
    appBp.nodes[0].profile = 'app-auditor'
    const saved = await invoke({ op: 'save_workflow', dsl: appBp })
    assert.equal(saved.ok, true, JSON.stringify(saved))
    const genCall = sub._calls.find((c) => c.join(' ').includes('generate.mjs') && c.includes('user'))
    assert.ok(genCall, '应调用 generate.mjs user')
    const idx = genCall.indexOf('--custom-roles-dir')
    assert.ok(idx >= 0 && genCall[idx + 1] === '/session/independent-app/dsh/roles', '必须透传会话项目角色目录给生成器: ' + JSON.stringify(genCall))
  }

  // B2：save_model_override 拒绝未知节点键与缺字段项（即便调用方尝试传 strict:false）
  {
    const { invoke } = setup()
    const badNode = await invoke({
      op: 'save_model_override',
      id: 'official-builtin',
      strict: false,
      overrides: {
        dev: { provider: 'compatible', model: 'compat-1' },
        nonexistent_node: { provider: 'vendor-http', model: 'model-a' },
      },
    })
    assert.equal(badNode.ok, false, '不存在的节点键必须被拒绝')
    assert.equal(badNode.errors[0].at, '$.overrides')
    assert.match(badNode.errors[0].message, /不存在的节点.*nonexistent_node/)

    const badVal = await invoke({
      op: 'save_model_override',
      id: 'official-builtin',
      overrides: {
        dev: { provider: 'compatible', model: 'compat-1' },
        review: { provider: 'vendor-http', model: '' },
      },
    })
    assert.equal(badVal.ok, false, '缺少 provider 或 model 的节点键必须被拒绝')
    assert.equal(badVal.errors[0].at, '$.overrides')
    assert.match(badVal.errors[0].message, /缺少有效 provider 或 model.*review/)
  }
})

test('PR#393 R2 审查回归 A1/A7：最终模板写盘失败按原始备份逐字节恢复、回滚失败如实报错、删除受管技能失败恢复模板并报错', async (t) => {
  // A1：真实文件系统 + 真实 generate.mjs 故障注入：
  // 1) 最终模板覆盖失败时，旧技能从原始备份逐字节恢复（即使旧自定义角色已从项目删除）
  // 2) 最终模板覆盖失败且旧技能恢复亦失败时，绝不谎称「已回滚」
  {
    const tmp = mkdtempSync(join(tmpdir(), 'vwf-r2-a1-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const realHome = join(tmp, 'dsh-home')
    const realUserDir = join(realHome, 'visual-workflow', 'templates')
    const realSkillRoot = join(realHome, 'skills')
    const realProj = join(tmp, 'proj')
    const realProjRoles = join(realProj, 'dsh', 'roles')
    mkdirSync(realUserDir, { recursive: true })
    mkdirSync(realSkillRoot, { recursive: true })
    mkdirSync(realProjRoles, { recursive: true })
    const legacyRoleBody = '# R2 历史角色\n\n项目删除后仍须随旧技能备份原样恢复。\n'
    writeFileSync(join(realProjRoles, 'r2-legacy.md'), legacyRoleBody, 'utf8')

    const realGen = join(here, '..', '..', '..', 'scripts', 'generate.mjs')
    const virtualSeed = new Map([
      [REPO + '/.generated/official-builtin/vwf-dsl.json', OFFICIAL_BUILTIN],
      [REPO + '/scripts/validate-core.cjs', validatorCoreSrc],
      [REPO + '/scripts/schema-protocol-core.cjs', schemaProtocolCoreSrc],
      [REPO + '/scripts/projection-core.cjs', projectionCoreSrc],
      [REPO + '/packages/dsh-visual-workflow/dist/outcome-presets.json', outcomePresetsSrc],
    ])
    let failWritePath = null
    let failRestoreUser = false
    const hybridFs = {
      async resolve(p) { return { targetKey: p, displayPath: p } },
      async stat(t) {
        const p = t.displayPath || t.targetKey
        if (virtualSeed.has(p)) return { version: 'v1', type: 'file' }
        for (const k of virtualSeed.keys()) if (k.startsWith(p + '/')) return { version: 'd', type: 'directory' }
        if (!existsSync(p)) return undefined
        const st = statSync(p)
        return { version: String(st.mtimeMs), type: st.isDirectory() ? 'directory' : 'file' }
      },
      async readText(t) {
        const p = t.displayPath || t.targetKey
        if (virtualSeed.has(p)) return virtualSeed.get(p)
        return readFileSync(p, 'utf8')
      },
      async writeText(t, content) {
        const p = t.displayPath || t.targetKey
        if (failWritePath && resolve(p) === resolve(failWritePath)) throw new Error('simulated final template EIO')
        mkdirSync(dirname(p), { recursive: true })
        writeFileSync(p, content, 'utf8')
        return { version: 'v' + content.length }
      },
      async listDir(t) {
        const p = t.displayPath || t.targetKey
        const kids = new Map()
        for (const k of virtualSeed.keys()) {
          if (!k.startsWith(p + '/')) continue
          const first = k.slice(p.length + 1).split('/')[0]
          if (!kids.has(first)) kids.set(first, { name: first, type: virtualSeed.has(p + '/' + first) ? 'file' : 'directory', target: { targetKey: p + '/' + first, displayPath: p + '/' + first } })
        }
        if (existsSync(p) && statSync(p).isDirectory()) {
          for (const name of readdirSync(p)) {
            const full = join(p, name)
            const st = statSync(full)
            kids.set(name, { name, type: st.isDirectory() ? 'directory' : 'file', target: { targetKey: full, displayPath: full } })
          }
        }
        return [...kids.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
      },
      _files: virtualSeed,
    }
    const sub = makeSubprocess({
      spawnHandler: (spec) => {
        const argvStr = spec.argv.join(' ')
        if (argvStr.includes('.homedir')) return { exitCode: 0, stdout: realHome, stderr: '' }
        if (argvStr.includes('generate.mjs')) {
          if (failRestoreUser && spec.argv.includes('restore-user')) {
            return { exitCode: 1, stdout: '', stderr: 'simulated restore-user EIO' }
          }
          const realArgv = spec.argv.slice(1).map((x) => (x.endsWith('/scripts/generate.mjs') ? realGen : x))
          const res = spawnSync(process.execPath, realArgv, { encoding: 'utf8' })
          return { exitCode: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '' }
        }
        if (argvStr.includes('rmSync')) {
          const res = spawnSync(process.execPath, spec.argv.slice(1), { encoding: 'utf8' })
          return { exitCode: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '' }
        }
        return undefined
      },
    })
    const initiator = { session: { header: { cwd: realProj } } }
    const loaded = loadHost({
      fs: hybridFs,
      subprocess: sub,
      sandboxPolicy,
      processValue: { env: { DSH_HOME: realHome, HOME: tmp }, cwd: () => realProj },
      agents: { currentInitiator: () => initiator, requireInitiator: () => initiator },
      llm: makeLlm(),
    })
    const tool = loaded.definedTools.find((x) => x.name === 'vwf_author')
    const invoke = async (args) => JSON.parse(await tool.execute(args))

    const v1Dsl = blueprintSample({
      id: 'r2-atomic-wf',
      displayName: '原子性 V1',
      nodes: [
        { ...blueprintSample().nodes[0], profile: 'r2-legacy' },
        blueprintSample().nodes[1],
      ],
    })
    const savedV1 = await invoke({ op: 'save_workflow', dsl: v1Dsl })
    assert.equal(savedV1.ok, true, JSON.stringify(savedV1))

    const tplPath = join(realUserDir, 'r2-atomic-wf.json')
    const skillPath = join(realSkillRoot, 'r2-atomic-wf')
    const v1TplBytes = readFileSync(tplPath, 'utf8')
    const v1SkillBytes = {
      skill: readFileSync(join(skillPath, 'SKILL.md'), 'utf8'),
      script: readFileSync(join(skillPath, 'script.mjs'), 'utf8'),
      meta: readFileSync(join(skillPath, 'meta.json'), 'utf8'),
      role: readFileSync(join(skillPath, 'roles', 'r2-legacy.md'), 'utf8'),
    }
    assert.equal(v1SkillBytes.role, legacyRoleBody)

    // 删除项目中的旧角色文件，模拟重新编译无法还原 V1 字节的场景
    unlinkSync(join(realProjRoles, 'r2-legacy.md'))

    const v2Dsl = blueprintSample({ id: 'r2-atomic-wf', displayName: '原子性 V2' })
    const revBefore = await loaded.handlers.get('vwf.catalog.version')({})

    // 1a) 最终模板写入失败，restore-user 成功 → 两份资产逐字节还原为 V1，无残留备份/暂存
    failWritePath = tplPath
    const fail1 = await invoke({ op: 'save_workflow', dsl: v2Dsl, currentId: 'r2-atomic-wf' })
    assert.equal(fail1.ok, false)
    assert.match(fail1.errors[0].message, /save 已回滚/)
    assert.equal(readFileSync(tplPath, 'utf8'), v1TplBytes, '模板 JSON 必须保持 V1 原始字节')
    assert.equal(readFileSync(join(skillPath, 'SKILL.md'), 'utf8'), v1SkillBytes.skill)
    assert.equal(readFileSync(join(skillPath, 'script.mjs'), 'utf8'), v1SkillBytes.script)
    assert.equal(readFileSync(join(skillPath, 'meta.json'), 'utf8'), v1SkillBytes.meta)
    assert.equal(readFileSync(join(skillPath, 'roles', 'r2-legacy.md'), 'utf8'), v1SkillBytes.role, '旧技能中已从项目删除的角色必须原样字节恢复')
    assert.deepEqual(readdirSync(realSkillRoot), ['r2-atomic-wf'], '不得残留 .bak- 或 .rb- 目录')
    assert.deepEqual(readdirSync(realUserDir), ['r2-atomic-wf.json'], '不得残留 .stage- 文件')
    assert.equal((await loaded.handlers.get('vwf.catalog.version')({})).workflows, revBefore.workflows)

    // 1b) 最终模板写入失败且 restore-user 亦失败 → 必须如实报错，绝不声称「已回滚」
    failRestoreUser = true
    const fail2 = await invoke({ op: 'save_workflow', dsl: v2Dsl, currentId: 'r2-atomic-wf' })
    assert.equal(fail2.ok, false)
    assert.doesNotMatch(fail2.errors[0].message, /已回滚/, '回滚失败时绝不可谎称已回滚')
    assert.match(fail2.errors[0].message, /回滚未完成.*旧技能恢复失败/)
    assert.equal((await loaded.handlers.get('vwf.catalog.version')({})).workflows, revBefore.workflows)
  }

  // A7：删除采用「先原子摘下完整技能 → 删模板 → 提交后清理隔离目录」
  //   2a) 摘下失败 → 模板未动，返回失败，修订号不变
  //   2b) 模板删除失败 → 用完整备份原样换回技能，返回失败并如实说明
  //   2c) 清理失败 → 删除已提交（ok:true + warnings 指明残件路径），不把残件移回正式路径
  {
    let detachFail = false
    let tplDeleteFail = false
    let purgeFail = false
    const { invoke, fs, handlers, sub } = setup({
      subOpts: {
        spawnHandler: (spec) => {
          const argv = spec.argv.join(' ')
          if (!argv.includes('generate.mjs')) return undefined
          if (detachFail && spec.argv.includes('detach-user')) return { exitCode: 1, stdout: '', stderr: 'simulated detach failed' }
          if (purgeFail && spec.argv.includes('purge-user')) return { exitCode: 1, stdout: '', stderr: 'simulated purge failed' }
          return undefined
        },
      },
    })
    const origRm = sub.spawn.bind(sub)
    sub.spawn = (spec) => {
      if (tplDeleteFail && spec.argv.join(' ').includes('rmSync') && spec.argv.join(' ').includes('/rm-atomic.json')) {
        return { pid: 1, done: Promise.resolve({ exitCode: 1, signal: null }), collected: { stdout: { readFrom: () => ({ text: '', nextOffset: 0, lossy: false }) }, stderr: { readFrom: () => ({ text: 'simulated rm EACCES', nextOffset: 0, lossy: false }) } }, terminate() {}, waitForExit: async () => true }
      }
      return origRm(spec)
    }

    const created = await invoke({ op: 'save_workflow', dsl: blueprintSample({ id: 'rm-atomic', displayName: '删除原子性测试' }) })
    assert.equal(created.ok, true, JSON.stringify(created))
    fs._files.set(SKILL_ROOT + '/rm-atomic/SKILL.md', '# managed\n')
    fs._files.set(SKILL_ROOT + '/rm-atomic/script.mjs', '// managed\n')
    fs._files.set(SKILL_ROOT + '/rm-atomic/meta.json', JSON.stringify({ managedBy: 'dsh-visual-workflow', templateId: 'rm-atomic', name: 'vwf-rm-atomic' }))
    const tplBefore = fs._files.get(USER_DIR + '/rm-atomic.json')
    const revBefore = await handlers.get('vwf.catalog.version')({})

    // 2a) 摘下失败：模板与技能都保持原样
    detachFail = true
    const rmFail0 = await invoke({ op: 'remove_workflow', id: 'rm-atomic' })
    assert.equal(rmFail0.ok, false)
    assert.match(rmFail0.errors[0].message, /技能摘除失败（模板未改动）/)
    assert.equal(fs._files.get(USER_DIR + '/rm-atomic.json'), tplBefore, '摘下失败不得删除模板')
    assert.equal(fs._files.has(SKILL_ROOT + '/rm-atomic/SKILL.md'), true, '摘下失败不得影响技能')
    assert.equal((await handlers.get('vwf.catalog.version')({})).workflows, revBefore.workflows)
    detachFail = false

    // 2b) 模板删除失败 → 从完整备份恢复技能，返回失败，修订号不变
    tplDeleteFail = true
    const rmFail1 = await invoke({ op: 'remove_workflow', id: 'rm-atomic' })
    assert.equal(rmFail1.ok, false)
    assert.match(rmFail1.errors[0].message, /模板删除失败/)
    assert.equal(fs._files.has(SKILL_ROOT + '/rm-atomic/SKILL.md'), true, '模板删除失败时技能必须恢复')
    assert.ok(sub._calls.some((c) => c.join(' ').includes('restore-user')), '模板删除失败应经 restore-user 从完整备份恢复')
    assert.equal((await handlers.get('vwf.catalog.version')({})).workflows, revBefore.workflows)
    tplDeleteFail = false

    // 2a-bis) A8：生成器未配置时，删除必须在任何写入之前被拒绝。
    //   GENERATOR 由 CODE_ROOT 派生且 loadHost 不支持置空，这里直接对宿主源码做守卫断言，
    //   并用「删除路径不含任何裸递归删除技能」的结构性检查防止回退。
    {
      const hostSrc = readFileSync(join(here, '..', 'src', 'host.js'), 'utf8')
      const guard = hostSrc.slice(hostSrc.indexOf("registerRpc('vwf.workflows.remove'"))
      assert.match(guard, /own === 'managed' && !GENERATOR/, '受管技能删除前必须校验生成器可用')
      assert.match(guard, /技能生成器不可用[\s\S]{0,80}模板保持原样/, '拒绝时必须说明模板未改动')
      assert.doesNotMatch(guard, /: await rm\(skillDir\)/, '不得保留「无生成器时直接递归删技能」的裸回退')
      assert.match(guard, /cliOk\(detRaw\)/, '摘下结果必须经统一解析校验，不得把空 stdout 当已摘除')
      assert.match(hostSrc, /const cliOk = \(r\) => \{[\s\S]{0,260}p\.ok === true/, '解析器必须要求 stdout JSON ok:true 才算成功')
      // 守卫必须位于任何写入动作之前：否则仍会先删技能、再删模板失败而无从恢复
      const guardAt = guard.indexOf("own === 'managed' && !GENERATOR")
      const firstWriteAt = Math.min(
        ...['detach-user', 'restore-user', 'purge-user'].map((s) => { const i = guard.indexOf(s); return i < 0 ? Infinity : i }),
        guard.indexOf('await rm(file)'),
      )
      assert.ok(guardAt >= 0 && guardAt < firstWriteAt, '生成器守卫必须先于摘除/删除/清理动作')
    }

    // 2c) 清理失败 → 删除已提交，返回 ok:true + 明确 warnings，残件留在隔离路径
    purgeFail = true
    const rmOk = await invoke({ op: 'remove_workflow', id: 'rm-atomic' })
    assert.equal(rmOk.ok, true, JSON.stringify(rmOk))
    assert.ok(Array.isArray(rmOk.warnings) && rmOk.warnings.length === 1, '清理未完成必须以 warnings 如实告知')
    assert.match(rmOk.warnings[0], /隔离残件待重试/)
    assert.equal(fs._files.has(USER_DIR + '/rm-atomic.json'), false, '模板已删除')
    assert.ok(sub._calls.some((c) => c.join(' ').includes('purge-user')), '提交后应调用 purge-user 清理隔离目录')
    assert.equal((await handlers.get('vwf.catalog.version')({})).workflows, revBefore.workflows + 1, '成功删除推进修订号')
  }
})
