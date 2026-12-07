// WFM-1330 切片 1 + WFM-1331 切片 2：vwf_author 受控构建工具单测与集成测试
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadHost } from './helpers/load-host.mjs'
import { REPO, DSH_HOME, USER_DIR, SKILL_ROOT, makeFs, makeSubprocess, sandboxPolicy } from './helpers/fake-services.mjs'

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
  const llm = {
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
  }
  llm._streams = streams
  return llm
}

function setup({ failPattern, withLlm = true, llmOpts = {}, withFs = true, withSubprocess = true, withAgents = true, extraFiles = {} } = {}) {
  const seed = {
    [REPO + '/.generated/official-builtin/vwf-dsl.json']: OFFICIAL_BUILTIN,
    [REPO + '/scripts/validate-core.cjs']: validatorCoreSrc,
    [REPO + '/scripts/schema-protocol-core.cjs']: schemaProtocolCoreSrc,
    [REPO + '/scripts/projection-core.cjs']: projectionCoreSrc,
    [REPO + '/packages/dsh-visual-workflow/dist/outcome-presets.json']: outcomePresetsSrc,
    ...extraFiles,
  }
  const fs = withFs ? makeFs(seed) : undefined
  const sub = withSubprocess ? makeSubprocess({ failPattern, fs }) : undefined
  const llm = withLlm ? makeLlm(llmOpts) : undefined
  const loaded = loadHost({
    fs,
    subprocess: sub,
    sandboxPolicy,
    agents: withAgents ? { currentInitiator: () => null, requireInitiator: () => ({}) } : undefined,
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
  assert.deepEqual(models.providers, [
    { id: 'vendor-http', models: ['model-a', 'model-b'] },
    { id: 'compatible', models: ['compat-1'] },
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
  const rmOk = await invoke({ op: 'remove_workflow', id: 'official-builtin-fork' })
  assert.equal(rmOk.ok, true, JSON.stringify(rmOk.errors))
  assert.ok(!fs._files.has(USER_DIR + '/official-builtin-fork.json'))
  assert.ok(sub._calls.some((argv) => argv.join(' ').includes(SKILL_ROOT + '/official-builtin-fork')), '应同步清理 Skill 目录')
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

  // 4. 探针降级（probe_degraded）与探针内部错误（probe_internal_error）均如实上报
  {
    const degradedEnv = setup({ llmOpts: { noStream: true } })
    const deg = await degradedEnv.invoke({ op: 'probe', dsl: blueprintSample(), force: true })
    assert.equal(deg.ok, false)
    assert.equal(deg.stage, 'probe')
    assert.ok(deg.results.every((r) => r.status === 'probe_degraded' && r.code === 'PROBE_DEGRADED'), JSON.stringify(deg.results))

    const internalEnv = setup({ llmOpts: { internalError: true } })
    const ie = await internalEnv.invoke({ op: 'probe', dsl: blueprintSample(), force: true })
    assert.equal(ie.ok, false)
    assert.equal(ie.stage, 'probe')
    assert.ok(ie.results.every((r) => r.status === 'probe_internal_error' && r.code === 'UNKNOWN'), JSON.stringify(ie.results))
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
