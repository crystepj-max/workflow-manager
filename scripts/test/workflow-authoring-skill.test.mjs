// WFM-1330 切片 1：workflow-authoring Skill 自包含契约与安装脚本测试
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import validatorCore from '../validate-core.cjs'

const { validateBlueprint } = validatorCore
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..')
const SKILL_DIR = path.join(REPO_ROOT, 'dsh', 'skills', 'workflow-authoring')
const SKILL_MD = path.join(SKILL_DIR, 'SKILL.md')
const CONTRACT_MD = path.join(SKILL_DIR, 'references', 'blueprint-contract.md')
const INSTALLER = path.join(REPO_ROOT, 'dsh', 'install-workflow-authoring.sh')

test('WFM-1330：workflow-authoring SKILL.md 结构、自包含性与硬规则完整', () => {
  assert.ok(fs.existsSync(SKILL_MD), 'SKILL.md 必须存在')
  assert.ok(fs.existsSync(CONTRACT_MD), 'references/blueprint-contract.md 必须存在')
  const md = fs.readFileSync(SKILL_MD, 'utf8')

  // Frontmatter
  assert.match(md, /^---\n[\s\S]*?name:\s*workflow-authoring\n[\s\S]*?description:\s*".+"\n---/)

  // 覆盖所有 17 个切片 1 + 切片 2 op，且不包含仓库相对路径依赖
  for (const op of [
    'list_workflows', 'models', 'outcome_presets', 'list_roles', 'get_role',
    'validate_role', 'role_usage', 'create_role', 'update_role', 'remove_role',
    'validate', 'save_workflow', 'remove_workflow',
    'get_model_override', 'save_model_override', 'clear_model_override', 'probe',
  ]) {
    assert.ok(md.includes(op), 'SKILL.md 须声明 vwf_author op: ' + op)
  }
  assert.ok(md.includes('vwf_author'), 'SKILL.md 须使用 vwf_author 工具')
  assert.ok(!/(?:^|[\s`"'(])(?:scripts|templates)\//.test(md), 'SKILL.md 不得依赖仓库 scripts/ 或 templates/ 相对路径')

  // 核心硬规则与门禁条款（切片 1 + 切片 2）
  assert.match(md, /heteroCheck/)
  assert.match(md, /3\s*轮/)
  assert.match(md, /整图总览/)
  assert.match(md, /二次确认/)
  assert.match(md, /wf_run/)
  assert.match(md, /currentId/)
  assert.match(md, /references\/blueprint-contract\.md/)
  assert.match(md, /内置角色.*只读/)
  assert.match(md, /全局共享/)
  assert.match(md, /draftDsl/)
  assert.match(md, /模型覆盖/)
  assert.match(md, /force/)
  assert.match(md, /stage:\s*"static"/)
  assert.match(md, /LLM_SERVICE_UNAVAILABLE/)
  assert.match(md, /probe_degraded/)
  assert.match(md, /probe_internal_error/)
})

test('WFM-1330/WFM-1331：references/blueprint-contract.md 覆盖关键契约且内嵌最小蓝图样例可通过权威校验', () => {
  const ref = fs.readFileSync(CONTRACT_MD, 'utf8')
  for (const keyword of [
    'displayName', 'outcomePath', 'countRound', 'maxRounds', '$human-decision',
    'fanout', 'heteroCheck', 'workspace', '$end', 'bindings',
    'validate_role', 'save_model_override', 'clear_model_override', 'probe', 'LLM_SERVICE_UNAVAILABLE',
  ]) {
    assert.ok(ref.includes(keyword), 'blueprint-contract.md 须包含 ' + keyword)
  }
  const match = ref.match(/```json\n([\s\S]*?)\n```/)
  assert.ok(match, 'blueprint-contract.md 须包含最小合法蓝图 JSON 示例')
  const bp = JSON.parse(match[1])
  bp.bindings.models.dev = { provider: 'deepseek-official', model: 'deepseek-flash' }
  bp.bindings.models.review = { provider: 'deepseek-official', model: 'deepseek-v4-pro' }
  const v = validateBlueprint(bp, { requireModels: true })
  assert.equal(v.ok, true, '示例蓝图须通过 validateBlueprint(requireModels:true): ' + JSON.stringify(v.errors))
})

test('WFM-1330：install-workflow-authoring.sh 默认安装、幂等备份切换、软链与安全边界', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-author-install-'))
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }))

  const fakeHome = path.join(tmp, 'home')
  const agentsSkills = path.join(fakeHome, '.agents', 'skills')
  const backupRoot = path.join(tmp, 'backups')
  fs.mkdirSync(agentsSkills, { recursive: true })

  const runInstaller = (args = [], extraEnv = {}) => spawnSync('bash', [INSTALLER, ...args], {
    env: {
      PATH: process.env.PATH,
      HOME: fakeHome,
      WORKFLOW_AUTHORING_BACKUP_ROOT: backupRoot,
      ...extraEnv,
    },
    encoding: 'utf8',
  })

  // 1. 默认安装 -> ~/.dsh/skills/workflow-authoring，并软链 ~/.agents/skills/workflow-authoring
  const r1 = runInstaller()
  assert.equal(r1.status, 0, r1.stderr)
  const defaultDest = path.join(fakeHome, '.dsh', 'skills', 'workflow-authoring')
  const agentsLink = path.join(agentsSkills, 'workflow-authoring')
  assert.ok(fs.existsSync(path.join(defaultDest, 'SKILL.md')))
  assert.ok(fs.existsSync(path.join(defaultDest, 'references', 'blueprint-contract.md')))
  assert.ok(fs.lstatSync(agentsLink).isSymbolicLink(), '默认安装应建立共享池软链')
  assert.equal(fs.readlinkSync(agentsLink), defaultDest)

  // 2. 修改已安装内容后再次运行：先备份旧目录，再原子切换，无残留 .stage/.old
  const sentinel = path.join(defaultDest, 'OLD_MARKER.txt')
  fs.writeFileSync(sentinel, 'previous-version\n')
  const r2 = runInstaller()
  assert.equal(r2.status, 0, r2.stderr)
  assert.match(r2.stdout, /backup ->/)
  assert.equal(fs.existsSync(sentinel), false, '新版本覆盖后旧文件不应残留')
  const backups = fs.readdirSync(backupRoot)
  assert.equal(backups.length, 1, '应生成 1 份备份')
  assert.equal(fs.readFileSync(path.join(backupRoot, backups[0], 'OLD_MARKER.txt'), 'utf8'), 'previous-version\n')
  const parentEntries = fs.readdirSync(path.dirname(defaultDest))
  assert.equal(parentEntries.some((n) => n.includes('.stage.') || n.includes('.old.')), false, '不得残留 stage/old 临时目录')

  // 3. 若 ~/.agents/skills/workflow-authoring 是实体目录，不覆盖
  fs.unlinkSync(agentsLink)
  fs.mkdirSync(agentsLink, { recursive: true })
  fs.writeFileSync(path.join(agentsLink, 'KEEP.txt'), 'keep\n')
  const r3 = runInstaller()
  assert.equal(r3.status, 0, r3.stderr)
  assert.match(r3.stderr, /已存在实体目录，未覆盖/)
  assert.equal(fs.lstatSync(agentsLink).isSymbolicLink(), false)
  assert.equal(fs.readFileSync(path.join(agentsLink, 'KEEP.txt'), 'utf8'), 'keep\n')

  // 4. 自定义 DSH_HOME 只安装该 DSH_HOME，不碰 ~/.agents/skills
  fs.rmSync(agentsLink, { recursive: true, force: true })
  const customDsh = path.join(tmp, 'dev-dsh')
  const r4 = runInstaller([], { DSH_HOME: customDsh })
  assert.equal(r4.status, 0, r4.stderr)
  assert.ok(fs.existsSync(path.join(customDsh, 'skills', 'workflow-authoring', 'SKILL.md')))
  assert.equal(fs.existsSync(agentsLink), false, '自定义 DSH_HOME 不应修改 ~/.agents/skills')

  // 5. 显式目标路径只装这一处
  const explicit = path.join(tmp, 'custom-target', 'workflow-authoring')
  const r5 = runInstaller([explicit])
  assert.equal(r5.status, 0, r5.stderr)
  assert.ok(fs.existsSync(path.join(explicit, 'SKILL.md')))
  assert.equal(fs.existsSync(agentsLink), false, '显式目标路径不应触碰共享池')

  // 6. 目标在真源目录内必须拒绝
  const r6 = runInstaller([path.join(SKILL_DIR, 'nested')])
  assert.notEqual(r6.status, 0)
  assert.match(r6.stderr, /不能位于技能真源内/)
})
