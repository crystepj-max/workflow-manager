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
import { spawnSync, execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, cpSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

import {
  resolveSchemaForRun, provisionRunSchemaCopy, runSchemaCopyPath,
  runSchemaProvenancePath, locatePluginSchema, SOURCE,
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
  // 来源如实报「当初从哪级建立的」，而不是笼统的 run_copy；
  // 关键是 frozen=true：校验走的是冻结副本，不再与真源比对。
  assert.equal(resolution.source, SOURCE.REPO_SOURCE)
  assert.equal(resolution.frozen, true)
  assert.equal(resolution.path, runSchemaCopyPath(runDir), '使用的必须是 run 私有副本')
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

function runRecord(args, { cwd, env } = {}) {
  const script = join(repo, 'scripts/cwf-record.mjs')
  // 成功路径的提示走 stderr，必须一并收集——只取 stdout 会漏掉「非冻结校验」标注
  const r = spawnSync('node', [script, ...args], { encoding: 'utf-8', cwd: cwd || repo, env: env || process.env })
  return { code: r.status ?? 1, out: `${r.stdout || ''}${r.stderr || ''}` }
}

/**
 * 构造一个「插件资产确实不可得」的隔离环境。
 *
 * 子进程默认继承真实 DSH 配置，本机装了插件时它仍能走成功分支——那样断言就随
 * 机器而变（审查建议项）。这里把插件搜索根全部指向空目录，并用 CWF_PLUGIN_SCHEMA
 * 之外的方式保证 fail closed 路径确定可达。
 */
function isolatedNoPluginEnv() {
  const emptyHome = mkdtempSync(join(tmpdir(), 'no-plugin-home-'))
  return {
    ...process.env,
    DSH_HOME: emptyHome,
    HOME: emptyHome,
    USERPROFILE: emptyHome,
    // 显式指向不存在的资产：确保即便本机有插件也不会被选中
    CWF_PLUGIN_SCHEMA: join(emptyHome, 'definitely-not-here', 'handoff.schema.json'),
  }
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

  // 隔离插件搜索根，使「资产不可得」成为确定前提，而不是取决于本机是否装了插件
  const r = runRecord(['check', runDir, recordFile], { cwd: root, env: isolatedNoPluginEnv() })

  assert.equal(r.code, 1, `必须拒绝而不是静默通过：${r.out}`)
  assert.match(r.out, /无法定位 handoff schema 真源/, '诊断须指明真源不可用')
  assert.match(r.out, /插件已正确安装/, '诊断须给出可操作的排查方向')
  assert.doesNotMatch(r.out, /valid/, '不得输出 valid 结论')
})

function sha256Of(file) {
  // 与模块内实现同源：这里只用于测试断言
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

// ── 审查阻断项 1：版本必须与「实际选中的资产」同源 ─────────────────────────

/** 造一个只含指定 profile 的插件安装根；profile 名可控以便固定扫描顺序。 */
function makePluginHome(entries) {
  const home = mkdtempSync(join(tmpdir(), 'plugin-home-'))
  const schema = readFileSync(schemaSrc)
  for (const { profile, version, withSchema } of entries) {
    const pkg = join(home, 'profiles', profile, 'node_modules', 'dsh-visual-workflow')
    mkdirSync(join(pkg, 'dist'), { recursive: true })
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'dsh-visual-workflow', version }))
    if (withSchema) writeFileSync(join(pkg, 'dist', 'handoff.schema.json'), schema)
  }
  return home
}

test('阻断项1：资产与版本同源——旧包无资产时不把版本归给别的包', () => {
  // 旧包 0.1.0 无 schema 且目录序在前；新包 0.2.0 才提供资产
  const home = makePluginHome([
    { profile: 'aaa-old', version: '0.1.0', withSchema: false },
    { profile: 'zzz-new', version: '0.2.0', withSchema: true },
  ])
  const runDir = makeRunDir(mkdtempSync(join(tmpdir(), 'repo-')))

  const provision = provisionRunSchemaCopy(runDir, {
    repoRoot: join(tmpdir(), 'no-such-repo'),
    pluginLocator: () => locatePluginSchema({ repoRoot: join(tmpdir(), 'no-such-repo'), env: { DSH_HOME: home } }),
    now: () => new Date('2026-12-11T00:00:00Z'),
  })

  assert.equal(provision.source, SOURCE.PLUGIN_ASSET)
  assert.equal(provision.plugin_version, '0.2.0', '版本必须来自实际提供资产的包，而不是第一个有版本的包')
})

test('阻断项1：locatePluginSchema 的版本与所选资产路径属同一包', () => {
  const home = makePluginHome([
    { profile: 'aaa-old', version: '9.9.9', withSchema: false },
    { profile: 'zzz-new', version: '0.2.0', withSchema: true },
  ])
  const found = locatePluginSchema({ repoRoot: join(tmpdir(), 'no-such-repo'), env: { DSH_HOME: home } })
  assert.ok(found, '应找到资产')
  assert.match(found.path, /zzz-new/, '资产应来自提供 schema 的那个 profile')
  assert.equal(found.plugin_version, '0.2.0', '版本应来自同一包，而不是 aaa-old 的 9.9.9')
})

// ── 审查阻断项 2：孤立副本不得丢失/失真溯源 ────────────────────────────────

test('阻断项2：副本与溯源同步落盘，重试时如实复用当时来源', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)

  const first = provisionRunSchemaCopy(runDir, { repoRoot: root, now: () => new Date('2026-12-11T00:00:00Z') })
  assert.equal(first.created, true)
  assert.equal(first.frozen_at, '2026-12-11T00:00:00.000Z')

  // 期间规范升级，再走一次（幂等复用）：来源与时间必须保持首次记录，不重算
  const repoPath = join(root, 'docs/design/construction-workflow/handoff.schema.json')
  writeFileSync(repoPath, JSON.stringify({ upgraded: true }))
  const second = provisionRunSchemaCopy(runDir, { repoRoot: root })

  assert.equal(second.created, false)
  assert.equal(second.source, SOURCE.REPO_SOURCE, '复用时来源不得退化成 run_copy')
  assert.equal(second.plugin_version, first.plugin_version)
  assert.equal(second.frozen_at, first.frozen_at, '冻结时间不得被重试清空')
  assert.equal(second.sha256, first.sha256, '副本字节保持不变')
})

test('阻断项2：孤立副本（有副本无溯源）报可恢复错误，不静默产出失真记录', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  provisionRunSchemaCopy(runDir, { repoRoot: root })
  // 模拟「写完副本、写溯源前中断」：删除旁车溯源
  rmSync(runSchemaProvenancePath(runDir))

  assert.throws(
    () => provisionRunSchemaCopy(runDir, { repoRoot: root }),
    (e) => /孤立的 schema 副本/.test(e.message)
      && /adopt-orphan-schema/.test(e.message)
      && /重新执行 cwf-run-init/.test(e.message),
    '须给出可恢复路径而非静默接受',
  )
})

test('阻断项2：显式领养保留副本字节并如实标出真源层级', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  const first = provisionRunSchemaCopy(runDir, { repoRoot: root })
  rmSync(runSchemaProvenancePath(runDir))

  const adopted = provisionRunSchemaCopy(runDir, { repoRoot: root, adoptOrphan: true })

  assert.equal(adopted.created, false)
  assert.equal(adopted.sha256, first.sha256, '副本字节沿用中断前内容，不得被改写')
  assert.equal(adopted.source, SOURCE.REPO_SOURCE, '领养记录须标出重建时依据的真源层级')
  assert.equal(adopted.warnings.length, 1)
  assert.match(adopted.warnings[0], /领养/)
})

test('阻断项2：run-init 遇孤立副本时以非零退出并指名恢复参数', () => {
  const root = makeRepo()
  // 造 git 仓库供 run-init 走完前置步骤
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root })
  execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/org/proj.git'], { cwd: root })

  const runId = 'wfm-79-orphan'
  const runDir = join(root, '.agent-runs', runId)
  mkdirSync(runDir, { recursive: true })
  cpSync(schemaSrc, join(runDir, 'handoff.schema.json')) // 只有副本，没有溯源

  const r = spawnSync('node', [join(repo, 'scripts/cwf-run-init.mjs'), 'T-1', runId, '--local-base'], {
    cwd: root, encoding: 'utf-8',
  })
  const out = `${r.stdout || ''}${r.stderr || ''}`

  assert.notEqual(r.status, 0, '孤立副本必须阻断初始化')
  assert.match(out, /孤立的 schema 副本/)
  assert.match(out, /--adopt-orphan-schema/)
  // 不得留下半成品：run.json 不应被写入
  assert.equal(existsSync(join(runDir, 'run.json')), false)
})

// ── 第 2 轮阻断项 1：领养不得把旧副本归到当前插件版本 ──────────────────────

test('第2轮阻断项1：领养时字节与当前真源不一致 → 来源记 unknown，不冒充当前版本', () => {
  const home = makePluginHome([{ profile: 'web', version: '0.2.0', withSchema: true }])
  const root = makeRepo()
  const runDir = makeRunDir(root)

  // 造一份「旧世代」副本：只有字节，没有溯源
  const staleBytes = readFileSync(staleSchemaSrc)
  writeFileSync(join(runDir, 'handoff.schema.json'), staleBytes)

  const adopted = provisionRunSchemaCopy(runDir, {
    repoRoot: root,
    adoptOrphan: true,
    pluginLocator: () => locatePluginSchema({ repoRoot: root, env: { DSH_HOME: home } }),
  })

  assert.equal(adopted.source, SOURCE.UNKNOWN, '字节与当前真源不同时不得归到当前来源层级')
  assert.equal(adopted.plugin_version, null, '不得把旧内容标记成当前插件版本')
  assert.equal(adopted.adopted_orphan, true)
  assert.equal(adopted.sha256, sha256Of(join(runDir, 'handoff.schema.json')), '副本字节必须保持原样')
  assert.deepEqual(readFileSync(join(runDir, 'handoff.schema.json')), staleBytes, '领养不得改写副本内容')
})

test('第2轮阻断项1：领养时字节与当前真源一致 → 如实归到当前来源层级', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  // 副本字节恰好等于当前仓库真源
  cpSync(schemaSrc, join(runDir, 'handoff.schema.json'))

  const adopted = provisionRunSchemaCopy(runDir, { repoRoot: root, adoptOrphan: true })

  assert.equal(adopted.source, SOURCE.REPO_SOURCE, '字节一致时可以如实归属')
  assert.equal(adopted.adopted_orphan, true)
})

test('第2轮阻断项1：run.json 持久保留领养标记与来源不可核实状态', () => {
  const root = makeRepo()
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root })
  execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/org/proj.git'], { cwd: root })

  const runId = 'wfm-79-adopt'
  const runDir = join(root, '.agent-runs', runId)
  mkdirSync(runDir, { recursive: true })
  writeFileSync(join(runDir, 'handoff.schema.json'), readFileSync(staleSchemaSrc)) // 孤立且字节不同

  const r = spawnSync('node', [join(repo, 'scripts/cwf-run-init.mjs'), 'T-1', runId, '--local-base', '--adopt-orphan-schema'], {
    cwd: root, encoding: 'utf-8',
  })
  assert.equal(r.status, 0, `领养应成功：${r.stderr}`)

  const run = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf-8'))
  assert.equal(run.handoff_schema.adopted_orphan, true, '领养事实必须持久化到 run.json')
  assert.equal(run.handoff_schema.source, SOURCE.UNKNOWN)
  assert.equal(run.handoff_schema.source_verified, false, '来源不可核实须显式记录')
})

// ── 第 2 轮阻断项 2：复用前必须校验旁车有效性与哈希一致性 ──────────────────

test('第2轮阻断项2：空对象旁车不被当成有效溯源（绕过保护回归）', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  writeFileSync(join(runDir, 'handoff.schema.json'), readFileSync(schemaSrc))
  writeFileSync(runSchemaProvenancePath(runDir), '{}')

  assert.throws(
    () => provisionRunSchemaCopy(runDir, { repoRoot: root }),
    (e) => /来源记录不可采信/.test(e.message) && /缺少必需字段/.test(e.message),
    '空对象必须被识别为不可采信，而不是当成 run_copy 放行',
  )
})

test('第2轮阻断项2：缺字段的旁车同样被拒绝', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  writeFileSync(join(runDir, 'handoff.schema.json'), readFileSync(schemaSrc))
  writeFileSync(runSchemaProvenancePath(runDir), JSON.stringify({ source: 'repo_source' }))

  assert.throws(
    () => provisionRunSchemaCopy(runDir, { repoRoot: root }),
    /来源记录不可采信.*frozen_at/s,
  )
})

test('第2轮阻断项2：旁车哈希与副本不一致时报可恢复错误，不沿用旧版本', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  writeFileSync(join(runDir, 'handoff.schema.json'), JSON.stringify({ tampered: true }))
  writeFileSync(runSchemaProvenancePath(runDir), JSON.stringify({
    source: SOURCE.REPO_SOURCE, plugin_version: null,
    frozen_at: '2026-01-01T00:00:00.000Z',
    sha256: 'deadbeef'.repeat(8),
  }))

  assert.throws(
    () => provisionRunSchemaCopy(runDir, { repoRoot: root }),
    (e) => /哈希不一致/.test(e.message)
      && /副本当前 sha256/.test(e.message)
      && /记录里 sha256/.test(e.message),
  )
})

test('第2轮阻断项2：解析链对哈希不一致的副本降级为来源不可核实并告警', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  writeFileSync(join(runDir, 'handoff.schema.json'), readFileSync(schemaSrc))
  writeFileSync(runSchemaProvenancePath(runDir), JSON.stringify({
    source: SOURCE.PLUGIN_ASSET, plugin_version: '0.2.0',
    frozen_at: '2026-01-01T00:00:00.000Z',
    sha256: 'deadbeef'.repeat(8),
  }))

  const r = resolveSchemaForRun(runDir, { repoRoot: root })
  assert.equal(r.source, SOURCE.UNKNOWN, '哈希不符时不得沿用旧来源归属')
  assert.equal(r.plugin_version, null)
  assert.equal(r.frozen, true, '仍按该副本内容校验，但明确不带来源归属')
  assert.ok(r.warnings.some((w) => /哈希不一致/.test(w)))
})

// ── 第 3 轮阻断项：哈希不符时提示的恢复指令必须真的能走通 ─────────────────

/** 造一个「旁车完整但哈希与副本不符」的现场。 */
function makeHashMismatchRun(root, runId = 'wfm-79-x') {
  const runDir = makeRunDir(root, runId)
  writeFileSync(join(runDir, 'handoff.schema.json'), JSON.stringify({ preserved: 'content' }))
  writeFileSync(runSchemaProvenancePath(runDir), JSON.stringify({
    source: SOURCE.REPO_SOURCE,
    plugin_version: null,
    frozen_at: '2026-01-01T00:00:00.000Z',
    sha256: 'deadbeef'.repeat(8),
  }))
  return runDir
}

test('第3轮阻断项：哈希不符时按提示加领养开关可以真正恢复', () => {
  const root = makeRepo()
  const runDir = makeHashMismatchRun(root)
  const before = readFileSync(join(runDir, 'handoff.schema.json'))

  // 1) 不带领养：报错，且诊断里给出的正是 --adopt-orphan-schema
  let message = ''
  assert.throws(
    () => provisionRunSchemaCopy(runDir, { repoRoot: root }),
    (e) => { message = e.message; return /哈希不一致/.test(e.message) },
  )
  assert.match(message, /--adopt-orphan-schema/, '诊断必须指向实际可用的恢复参数')

  // 2) 按提示加开关重试：必须成功，而不是再报同一个错
  const adopted = provisionRunSchemaCopy(runDir, { repoRoot: root, adoptOrphan: true })

  assert.equal(adopted.created, false)
  assert.equal(adopted.adopted_orphan, true)
  assert.deepEqual(readFileSync(join(runDir, 'handoff.schema.json')), before, '领养不得改写副本字节')

  // 3) 恢复后再次复用应当顺畅通过（不再是不可采信状态）
  const reused = provisionRunSchemaCopy(runDir, { repoRoot: root })
  assert.equal(reused.created, false)
  assert.equal(reused.sha256, adopted.sha256)
})

test('第3轮阻断项：哈希不符领养后来源按字节比对决定，并作废旧记录', () => {
  const root = makeRepo()
  const runDir = makeHashMismatchRun(root)

  const adopted = provisionRunSchemaCopy(runDir, { repoRoot: root, adoptOrphan: true })
  // 副本是伪造内容，与当前仓库真源不同 → 来源不可核实
  assert.equal(adopted.source, SOURCE.UNKNOWN)
  assert.equal(adopted.plugin_version, null)

  const prov = JSON.parse(readFileSync(runSchemaProvenancePath(runDir), 'utf-8'))
  assert.equal(prov.adopted_orphan, true)
  assert.match(prov.note, /记录已作废/, '须说明旧的失真记录已作废')
  assert.equal(prov.source, SOURCE.UNKNOWN)
})

test('第3轮阻断项：CLI 按提示加 --adopt-orphan-schema 能完成初始化', () => {
  const root = makeRepo()
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root })
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: root })
  execFileSync('git', ['remote', 'add', 'origin', 'https://example.com/org/proj.git'], { cwd: root })

  const runId = 'wfm-79-hm'
  makeHashMismatchRun(root, runId)

  // 第一次：报错并提示恢复参数
  const first = spawnSync('node', [join(repo, 'scripts/cwf-run-init.mjs'), 'T-1', runId, '--local-base'], {
    cwd: root, encoding: 'utf-8',
  })
  const firstOut = `${first.stdout || ''}${first.stderr || ''}`
  assert.notEqual(first.status, 0)
  assert.match(firstOut, /哈希不一致/)
  assert.match(firstOut, /--adopt-orphan-schema/)

  // 第二次：照做就能完成（正是审查指出的失效点）
  const second = spawnSync('node', [join(repo, 'scripts/cwf-run-init.mjs'), 'T-1', runId, '--local-base', '--adopt-orphan-schema'], {
    cwd: root, encoding: 'utf-8',
  })
  assert.equal(second.status, 0, `按提示重试应成功：${second.stderr}`)

  const run = JSON.parse(readFileSync(join(root, '.agent-runs', runId, 'run.json'), 'utf-8'))
  assert.equal(run.handoff_schema.adopted_orphan, true)
  assert.equal(run.handoff_schema.source_verified, false)
})

// ── 第 3 轮建议项：解析链区分「旁车缺失」与「旁车无效」 ────────────────────

test('第3轮建议项：无效旁车不被折叠成无旁车，须显式告警', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  writeFileSync(join(runDir, 'handoff.schema.json'), readFileSync(schemaSrc))
  writeFileSync(runSchemaProvenancePath(runDir), '{}') // 存在但无效

  const r = resolveSchemaForRun(runDir, { repoRoot: root })

  assert.equal(r.source, SOURCE.UNKNOWN, '无效旁车不得退化成 run_copy')
  assert.equal(r.plugin_version, null)
  assert.ok(
    r.warnings.some((w) => /不可采信/.test(w)),
    '必须告警说明来源记录坏了，而不是静默当作无旁车',
  )
  // 仍按副本内容校验（日常校验不阻断），但结论不附带来源归属
  assert.equal(r.frozen, true)
  assert.ok(r.buffer)
})

test('第3轮建议项：旁车缺失（历史形态）不产生「不可采信」告警', () => {
  const root = makeRepo()
  const runDir = makeRunDir(root)
  writeFileSync(join(runDir, 'handoff.schema.json'), readFileSync(schemaSrc))
  // 没有旁车：建副本机制之前的历史 Run 形态

  const r = resolveSchemaForRun(runDir, { repoRoot: root })
  assert.equal(r.frozen, true)
  assert.equal(r.warnings.filter((w) => /不可采信/.test(w)).length, 0)
})
