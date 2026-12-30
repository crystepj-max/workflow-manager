// issue-33 / T2+T4：dist 与源码一致性 + dsh-tools 与宿主同源对齐
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = join(here, '..')
const HOST = join(pkgRoot, 'src', 'host.js')
const CLIENT = join(pkgRoot, 'src', 'client.js')
const ROLE_LIBRARY = join(pkgRoot, '..', '..', 'scripts', 'role-library.cjs')
const PROJECTION_CORE = join(pkgRoot, '..', '..', 'scripts', 'projection-core.cjs')
const STATE_RECOVERY_CORE = join(pkgRoot, '..', '..', 'scripts', 'state-recovery-core.cjs')
const ROLE_MANIFEST = join(pkgRoot, '..', '..', 'dsh', 'roles', 'builtin-roles.json')
// #75 S-2b：内置 Outcome Preset 源数据与 dist 产物一致性
const OUTCOME_PRESETS_SRC = join(pkgRoot, '..', '..', 'docs', 'design', 'outcome-presets.json')
const OUTCOME_PRESETS_DIST = join(pkgRoot, 'dist', 'outcome-presets.json')
// #75 S-4：看板只读投影内核
const DASH_PROJECTION_SRC = join(pkgRoot, '..', '..', 'scripts', 'dashboard-projection.cjs')
const DASH_PROJECTION_DIST = join(pkgRoot, 'dist', 'dashboard-projection.cjs')
const STAMP = join(pkgRoot, 'dist', '.src-stamp.json')
const DIST_HOST = join(pkgRoot, 'dist', 'host-entry.mjs')
const PKG = join(pkgRoot, 'package.json')
const REPO_ROOT = join(pkgRoot, '..', '..')

const resolveDshTools = () => createRequire(DIST_HOST).resolve('@deepseek-ai/dsh-tools')

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

test('T2：dist/.src-stamp.json 与 src/host.js + src/client.js + 共享内核/清单哈希一致', () => {
  assert.ok(existsSync(STAMP), '缺少 dist/.src-stamp.json：请运行 npm run build')
  const stamp = JSON.parse(readFileSync(STAMP, 'utf8'))
  assert.equal(stamp.host, sha256(HOST), 'host.js 已变更但 dist 未重建')
  assert.equal(stamp.client, sha256(CLIENT), 'client.js 已变更但 dist 未重建')
  assert.equal(stamp.roleLibrary, sha256(ROLE_LIBRARY), 'scripts/role-library.cjs 已变更但 dist 未重建')
  assert.equal(stamp.projectionCore, sha256(PROJECTION_CORE), 'scripts/projection-core.cjs 已变更但 dist 未重建')
  assert.equal(stamp.stateRecoveryCore, sha256(STATE_RECOVERY_CORE), 'scripts/state-recovery-core.cjs 已变更但 dist 未重建')
  assert.equal(stamp.roleManifest, sha256(ROLE_MANIFEST), 'dsh/roles/builtin-roles.json 已变更但 dist 未重建')
})

test('T2：outcome-presets 源数据纳入 stamp，且 dist 产物与源文件逐字节一致', () => {
  assert.ok(existsSync(STAMP), '缺少 dist/.src-stamp.json：请运行 npm run build')
  const stamp = JSON.parse(readFileSync(STAMP, 'utf8'))
  assert.ok(stamp.outcomePresets, 'stamp 缺少 outcomePresets 摘要：请运行 npm run build')
  assert.equal(stamp.outcomePresets, sha256(OUTCOME_PRESETS_SRC), 'docs/design/outcome-presets.json 已变更但 dist 未重建')
  assert.ok(existsSync(OUTCOME_PRESETS_DIST), '缺少 dist/outcome-presets.json：请运行 npm run build')
  assert.equal(
    readFileSync(OUTCOME_PRESETS_DIST, 'utf8'),
    readFileSync(OUTCOME_PRESETS_SRC, 'utf8'),
    'dist/outcome-presets.json 与源文件内容不一致',
  )
})

test('T2：dashboard-projection 内核纳入 stamp，且 dist 产物与源文件逐字节一致', () => {
  assert.ok(existsSync(STAMP), '缺少 dist/.src-stamp.json：请运行 npm run build')
  const stamp = JSON.parse(readFileSync(STAMP, 'utf8'))
  assert.ok(stamp.dashboardProjection, 'stamp 缺少 dashboardProjection 摘要：请运行 npm run build')
  assert.equal(stamp.dashboardProjection, sha256(DASH_PROJECTION_SRC), 'scripts/dashboard-projection.cjs 已变更但 dist 未重建')
  assert.ok(existsSync(DASH_PROJECTION_DIST), '缺少 dist/dashboard-projection.cjs：请运行 npm run build')
  assert.equal(
    readFileSync(DASH_PROJECTION_DIST, 'utf8'),
    readFileSync(DASH_PROJECTION_SRC, 'utf8'),
    'dist/dashboard-projection.cjs 与源文件内容不一致',
  )
})

test('WFM-524：探索交接内核与固定 builtin 语义随正式包分发且逐字节一致', async () => {
  const stamp = JSON.parse(readFileSync(STAMP, 'utf8'))
  for (const [key, source, target] of [
    ['exploreHandoff', join(REPO_ROOT, 'scripts/explore-handoff.mjs'), 'explore-handoff.mjs'],
    ['exploreHandoffTemplate', join(REPO_ROOT, 'templates/wf-explore.json'), 'explore-handoff-template.json'],
  ]) {
    const file = join(pkgRoot, 'dist', target)
    assert.equal(stamp[key], sha256(source))
    assert.equal(sha256(file), sha256(source))
  }
  const kernel = await import(pathToFileURL(join(pkgRoot, 'dist/explore-handoff.mjs')).href)
  const frozen = JSON.parse(readFileSync(join(pkgRoot, 'dist/explore-handoff-template.json')))
  assert.equal(kernel.exploreHandoffContract(frozen).version, 'wf-explore/1')
  frozen.nodes.find(node => node.id === 'synthesize').goal = '自定义读取'
  assert.throws(() => kernel.exploreHandoffContract(frozen), /内置.*语义/)
})

test('T2：重建后的 dist 含双模式守卫，不再无条件调用 harness.handle', () => {
  assert.ok(existsSync(DIST_HOST), '缺少 dist/host-entry.mjs')
  const body = readFileSync(DIST_HOST, 'utf8')
  assert.match(body, /typeof harness !== 'undefined'/, 'bundle 必须保留 typeof harness 守卫')
  assert.match(body, /webServer/, 'bundle 必须含静态 webServer 路由')
  assert.match(body, /const isDynamicHost = typeof harness !== 'undefined'/, 'harness.handle 仅允许出现在 isDynamicHost 守卫之后')
})

test('T4：dsh-tools 依赖声明可移植，且与宿主同源（调度器符号未错位）', async () => {
  const pkg = JSON.parse(readFileSync(PKG, 'utf8'))
  const spec = pkg.dependencies['@deepseek-ai/dsh-tools']
  const sdkClientSpec = pkg.dependencies['@deepseek-ai/dsh-sdk-client']

  // 事故护栏（2026-09-20）：受管依赖写本机路径 → 换机 / CI 上安装成悬空链接。
  // 本机同源属开发环境步骤（node_modules 软链 / npm link），不写进仓库文件。
  assert.doesNotMatch(
    spec,
    /^file:(\/|~)|^[A-Za-z]:[\\/]/,
    '依赖声明不得含本机绝对路径或家目录：本机同源走开发环境软链，不要写进受管 package.json',
  )

  if (spec.startsWith('file:')) {
    // 仓库内相对链接：目标须真实存在，且解析结果与所链接文件一致
    const linked = join(pkgRoot, spec.slice('file:'.length), 'lib', 'index.js')
    assert.ok(existsSync(linked), `file: 链接目标缺少构建产物：${linked}`)
    assert.equal(resolveDshTools(), linked, 'file: 声明必须解析到所链接的文件')
    return
  }

  // 发布态：SDK client / dsh-tools 与宿主发行版使用同一精确版本线。
  assert.equal(sdkClientSpec, '0.2.0-rc.2', 'SDK client 必须与当前宿主 DSH 版本精确对齐')
  assert.equal(spec, sdkClientSpec, '插件 dsh-tools 必须与 SDK client / 宿主发行版对齐')

  const npmLock = JSON.parse(readFileSync(join(pkgRoot, 'package-lock.json'), 'utf8'))
  assert.equal(npmLock.packages[''].dependencies['@deepseek-ai/dsh-sdk-client'], sdkClientSpec, 'npm lock 根依赖须与 manifest 对齐')
  assert.equal(npmLock.packages[''].dependencies['@deepseek-ai/dsh-tools'], spec, 'npm lock 根依赖须与 manifest 对齐')
  assert.equal(npmLock.packages['node_modules/@deepseek-ai/dsh-sdk-client'].version, sdkClientSpec, 'npm lock SDK 解析版本须与 manifest 对齐')
  assert.equal(npmLock.packages['node_modules/@deepseek-ai/dsh-tools'].version, spec, 'npm lock dsh-tools 解析版本须与 manifest 对齐')

  const pnpmLock = readFileSync(join(pkgRoot, 'pnpm-lock.yaml'), 'utf8')
  const importer = pnpmLock.match(/importers:\n\n  \.:[\s\S]*?\n\npackages:/)?.[0] || ''
  assert.match(importer, /'@deepseek-ai\/dsh-sdk-client':\n\s+specifier: 0\.2\.0-rc\.2\n\s+version: 0\.2\.0-rc\.2\(/, 'pnpm lock SDK importer 须与 manifest 对齐')
  assert.match(importer, /'@deepseek-ai\/dsh-tools':\n\s+specifier: 0\.2\.0-rc\.2\n\s+version: 0\.2\.0-rc\.2\(/, 'pnpm lock dsh-tools importer 须与 manifest 对齐')

  // 插件锁定的 rc.2 线上，SDK agent-loop 依赖 TOOL_RUNTIME_SCHEDULER 跨模块查找；
  // 副本缺失该导出即与运行时不同源，工具执行会报 `Cannot read properties of
  // undefined (reading 'prepare')`（WFM-474 事故面）。（宿主 0.2.3-alpha.4 起
  // 调度器改为 execute 内部私有 pipeline，不再跨实例查 Symbol；旧的 Symbol.for
  // 断言针对本机补丁线（b38a0803ec，注明发行版修复后删除），npm rc.2 副本从不
  // 满足，属过期断言——版本线一致由上方精确 pin 断言保证。）
  const resolved = resolveDshTools()
  if (resolved.startsWith(REPO_ROOT)) return
  const host = await import(pathToFileURL(resolved).href)
  assert.equal(
    typeof host.TOOL_RUNTIME_SCHEDULER,
    'symbol',
    '锁定的 dsh-tools 副本必须导出调度器符号，否则与 SDK agent-loop 不同源',
  )
})


test('WFM-67 界面续跑内核随 dist 分发，输入与产物均受新鲜度约束', () => {
  const source = join(REPO_ROOT, 'scripts', 'ui-resume.cjs')
  const copied = join(pkgRoot, 'dist', 'ui-resume.cjs')
  const stamp = JSON.parse(readFileSync(STAMP, 'utf8'))
  assert.equal(stamp.uiResume, sha256(source))
  assert.equal(sha256(copied), sha256(source))
})
