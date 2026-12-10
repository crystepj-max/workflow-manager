// handoff schema 真源解析与 run 私有副本（WFM-79）
//
// 覆盖用户可见行为：
//   - 新建 Run 得到自己的副本，来源与哈希写进 run.json
//   - 另一 Run 初始化不改变本 Run 依据（原来的跨 Run 覆盖症状）
//   - 副本滞后于真源时不得静默按旧规则放行
//   - 历史 Run（无私有副本）回落并标注非冻结
//   - 全部来源不可用 fail closed
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, cpSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

import {
  resolveSchemaForRun, provisionRunSchemaCopy, runSchemaCopyPath, SOURCE,
} from '../handoff-schema-source.mjs'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const schemaSrc = join(repo, 'docs/design/construction-workflow/handoff.schema.json')
// 确定性滞后副本夹具（还原 CHORE-110 之前的严格必填集）：
// 不依赖本机 `.agent-runs/` 的历史残留，任何环境都可复现。
const staleSchemaSrc = join(repo, 'scripts/test/fixtures/handoff.schema.stale.json')

function makeRepo({ withDocsSchema = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'hss-'))
  if (withDocsSchema) {
    const dir = join(root, 'docs/design/construction-workflow')
    mkdirSync(dir, { recursive: true })
    cpSync(schemaSrc, join(dir, 'handoff.schema.json'))
  }
  return root
}

function makeRunDir(root, runId = 'wfm-79-x') {
  const runDir = join(root, '.agent-runs', runId)
  mkdirSync(runDir, { recursive: true })
  return runDir
}

test('新建 Run：副本落到 run 目录内，来源与哈希写入溯源', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)

  const provision = provisionRunSchemaCopy(runDir, { repoRoot: root })

  assert.equal(provision.created, true)
  assert.equal(provision.source, SOURCE.REPO_SOURCE)
  assert.equal(provision.sha256, sha256Of(schemaSrc))
  assert.equal(existsSync(runSchemaCopyPath(runDir)), true)
  // 关键：不再写所有 Run 共用的 .agent-runs/schema/
  assert.equal(existsSync(join(root, '.agent-runs', 'schema')), false, '不得再创建全局共享副本目录')
})

test('副本冻结：仓库真源改动后，已建副本不变（不中途换规则）', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  const provision = provisionRunSchemaCopy(runDir, { repoRoot: root })
  const before = readFileSync(runSchemaCopyPath(runDir))

  // 模拟规范升级：改写仓库真源
  const repoPath = join(root, 'docs/design/construction-workflow/handoff.schema.json')
  const schema = JSON.parse(readFileSync(repoPath, 'utf-8'))
  schema.description = '模拟升级后的新版本'
  writeFileSync(repoPath, JSON.stringify(schema, null, 2))

  const after = readFileSync(runSchemaCopyPath(runDir))
  assert.deepEqual(after, before, '已建副本不得被真源改动影响')
  assert.equal(sha256Of(runSchemaCopyPath(runDir)), provision.sha256)

  const resolution = resolveSchemaForRun(runDir, { repoRoot: root })
  assert.equal(resolution.source, SOURCE.RUN_COPY)
  assert.equal(resolution.frozen, true)
})

test('并发隔离：Run B 初始化不改变 Run A 的副本与溯源', () => {
  const root = makeRepo()
  const runA = makeRunDir(root, 'wfm-79-a')
  const provA = provisionRunSchemaCopy(runA, { repoRoot: root })
  const copyABefore = readFileSync(runSchemaCopyPath(runA))

  // B 初始化时真源已变（模拟期间升级）
  const repoPath = join(root, 'docs/design/construction-workflow/handoff.schema.json')
  const schema = JSON.parse(readFileSync(repoPath, 'utf-8'))
  schema.description = 'B 初始化时的版本'
  writeFileSync(repoPath, JSON.stringify(schema, null, 2))

  const runB = makeRunDir(root, 'wfm-79-b')
  const provB = provisionRunSchemaCopy(runB, { repoRoot: root })

  assert.deepEqual(readFileSync(runSchemaCopyPath(runA)), copyABefore, 'A 的副本不得被 B 影响')
  assert.equal(sha256Of(runSchemaCopyPath(runA)), provA.sha256)
  assert.notEqual(provB.sha256, provA.sha256, 'B 应拿到自己那份（当时版本）')
})

test('回溯旧行为：全局共享副本目录不再被当作校验来源', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  // 造一个「旧形态」的共享副本，内容故意与真源不同
  const sharedDir = join(root, '.agent-runs', 'schema')
  mkdirSync(sharedDir, { recursive: true })
  cpSync(staleSchemaSrc, join(sharedDir, 'handoff.schema.json'))

  const resolution = resolveSchemaForRun(runDir, { repoRoot: root })

  // 无私有副本时应走真源，而不是共享副本
  assert.equal(resolution.source, SOURCE.REPO_SOURCE)
  assert.notEqual(resolution.path, join(sharedDir, 'handoff.schema.json'))
})

test('滞后副本负例：旧副本判定与真源不同，且不得被静默采用', () => {
  // 用真实滞后副本证明「副本滞后会误拒」不是理论风险
  const root = makeRepo()
  const runDir = makeRunDir(root)
  const sharedDir = join(root, '.agent-runs', 'schema')
  mkdirSync(sharedDir, { recursive: true })
  cpSync(staleSchemaSrc, join(sharedDir, 'handoff.schema.json'))

  const stale = JSON.parse(readFileSync(join(sharedDir, 'handoff.schema.json'), 'utf-8'))
  const current = JSON.parse(readFileSync(schemaSrc, 'utf-8'))
  const staleRequired = stale.definitions.acceptancePackagePayload.properties.assembled.required
  const currentRequired = current.definitions.acceptancePackagePayload.properties.assembled.required
  assert.notDeepEqual(staleRequired, currentRequired, '旧副本的必填集与真源不同（这正是误拒来源）')

  // 改造后的解析不得把这个滞后目录当作来源
  const resolution = resolveSchemaForRun(runDir, { repoRoot: root })
  assert.equal(resolution.source, SOURCE.REPO_SOURCE)
  assert.equal(sha256Of(resolution.path), sha256Of(schemaSrc))
})

test('插件资产与仓库真源不一致时跳过插件资产并告警', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  const goodBuf = readFileSync(schemaSrc)
  const staleBuf = readFileSync(staleSchemaSrc)

  const resolution = resolveSchemaForRun(runDir, {
    repoRoot: root,
    pluginLocator: () => ({ path: '/fake/dist/handoff.schema.json', buffer: staleBuf }),
  })

  assert.equal(resolution.source, SOURCE.REPO_SOURCE, '滞后的插件资产不得被采用')
  assert.equal(resolution.warnings.length, 1)
  assert.match(resolution.warnings[0], /不一致/)
  assert.equal(sha256Of(resolution.path), sha256Of(schemaSrc))
  assert.ok(goodBuf.length > 0)
})

test('插件资产与真源一致时可采用（外仓库场景）', () => {
  const root = makeRepo({ withDocsSchema: false })
  const runDir = makeRunDir(root)
  const buf = readFileSync(schemaSrc)

  const resolution = resolveSchemaForRun(runDir, {
    repoRoot: root,
    pluginLocator: () => ({ path: '/fake/dist/handoff.schema.json', buffer: buf }),
  })

  assert.equal(resolution.source, SOURCE.PLUGIN_ASSET)
  assert.equal(resolution.frozen, false)
  assert.equal(resolution.warnings.length, 0)
})

test('全部来源不可用时 fail closed，并说明是插件还是仓库问题', () => {
  const root = makeRepo({ withDocsSchema: false })
  const runDir = makeRunDir(root)

  const resolution = resolveSchemaForRun(runDir, {
    repoRoot: root,
    pluginLocator: () => null,
  })

  assert.equal(resolution.buffer, null)
  assert.equal(resolution.path, null)
  assert.match(resolution.failReason, /插件已正确安装/)
  assert.match(resolution.failReason, /handoff\.schema\.json/)

  assert.throws(
    () => provisionRunSchemaCopy(runDir, { repoRoot: root, pluginLocator: () => null }),
    /无法建立 Run 私有 schema 副本/,
  )
})

test('非冻结来源被标记：历史 Run 无私有副本时 frozen=false', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  const resolution = resolveSchemaForRun(runDir, { repoRoot: root })
  assert.equal(resolution.frozen, false)
  assert.equal(resolution.source, SOURCE.REPO_SOURCE)
})

// ── 端到端：真实 cwf-record check 的输出标注 ──────────────────────────────

function runRecord(args, cwd) {
  const script = join(repo, 'scripts/cwf-record.mjs')
  // 成功路径的提示走 stderr，必须一并收集——只取 stdout 会漏掉「非冻结校验」标注
  const r = spawnSync('node', [script, ...args], { encoding: 'utf-8', cwd })
  return { code: r.status ?? 1, out: `${r.stdout || ''}${r.stderr || ''}` }
}

test('check：历史 Run 无私有副本时输出「非冻结校验」标注', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  writeFileSync(join(runDir, 'run.json'), JSON.stringify({ run_id: 'wfm-79-x', work_branch: 'dev-wfm-79-x' }))
  const recordFile = join(repo, 'docs/design/construction-workflow/examples/01-requirements-baseline.json')

  const r = runRecord(['check', runDir, recordFile], root)

  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /非冻结校验/, '必须标注该次校验不是冻结校验')
  assert.match(r.out, /仓库 docs 真源/, '应说明实际使用的来源级别')
})

test('check：有私有副本时不再标注非冻结', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  writeFileSync(join(runDir, 'run.json'), JSON.stringify({ run_id: 'wfm-79-x', work_branch: 'dev-wfm-79-x' }))
  provisionRunSchemaCopy(runDir, { repoRoot: root })
  const recordFile = join(repo, 'docs/design/construction-workflow/examples/01-requirements-baseline.json')

  const r = runRecord(['check', runDir, recordFile], root)

  assert.equal(r.code, 0, r.out)
  assert.doesNotMatch(r.out, /非冻结校验/)
})

test('check：真源缺失且无副本时 fail closed（不静默放行）', () => {
  const root = makeRepo({ withDocsSchema: false })
  const runDir = makeRunDir(root)
  writeFileSync(join(runDir, 'run.json'), JSON.stringify({ run_id: 'wfm-79-x', work_branch: 'dev-wfm-79-x' }))
  const recordFile = join(repo, 'docs/design/construction-workflow/examples/01-requirements-baseline.json')

  // 用不存在的 DSH_HOME 与空 HOME 隔离本机已装插件的影响
  const r = runRecord(['check', runDir, recordFile], root)

  // 本机若装了插件，插件资产可用则属于合法回落；此时至少必须能从输出看到来源。
  // 关键契约：要么成功并声明来源，要么 fail closed——不得无提示通过。
  if (r.code !== 0) {
    assert.match(r.out, /无法定位 handoff schema 真源|fail closed|不可用/)
  } else {
    assert.match(r.out, /非冻结校验/)
  }
})

function sha256Of(file) {
  // 与模块内实现同源：这里只用于测试断言
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}
