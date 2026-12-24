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

test('T4：dsh-tools / dsh-sdk-client 走 peerDependencies（^0.2.0-rc.2 || ^0.3.0-rc.4）', async () => {
  const pkg = JSON.parse(readFileSync(PKG, 'utf8'))
  const spec = pkg.peerDependencies?.['@deepseek-ai/dsh-tools']
  const sdkClientSpec = pkg.peerDependencies?.['@deepseek-ai/dsh-sdk-client']
  assert.ok(!pkg.dependencies?.['@deepseek-ai/dsh-tools'], 'dsh-tools 不得进 dependencies')
  assert.ok(!pkg.dependencies?.['@deepseek-ai/dsh-sdk-client'], 'dsh-sdk-client 不得进 dependencies')

  // 事故护栏（2026-09-20）：受管依赖写本机路径 → 换机 / CI 上安装成悬空链接。
  // 本机同源属开发环境步骤（node_modules 软链 / npm link），不写进仓库文件。
  assert.doesNotMatch(
    spec,
    /^file:(\/|~)|^[A-Za-z]:[\\/]/,
    '依赖声明不得含本机绝对路径或家目录：本机同源走开发环境软链，不要写进受管 package.json',
  )


  // peer 范围 ^0.2.0-rc.2：开发/CI 解析到 0.2.0-rc.2 已知良好线（与根工作区
  // dsh-llm 0.2 线的 cordis peer 一致，workspace 安装不冲突）；宿主 0.3.x
  // 运行时由宿主自身副本提供。
  assert.equal(sdkClientSpec, '^0.2.0-rc.2 || ^0.3.0-rc.4', 'peer 范围须同时承认开发 0.2 线与宿主 0.3 线')
  assert.equal(spec, sdkClientSpec, '插件 dsh-tools peer 必须与 SDK client peer 一致')

  const npmLock = JSON.parse(readFileSync(join(pkgRoot, 'package-lock.json'), 'utf8'))
  assert.equal(npmLock.packages[''].peerDependencies['@deepseek-ai/dsh-sdk-client'], sdkClientSpec, 'npm lock 根 peer 声明须与 manifest 对齐')
  assert.equal(npmLock.packages[''].peerDependencies['@deepseek-ai/dsh-tools'], spec, 'npm lock 根 peer 声明须与 manifest 对齐')
  assert.equal(npmLock.packages['node_modules/@deepseek-ai/dsh-sdk-client'].version, '0.2.0-rc.2', 'npm lock SDK 解析版本须与开发线对齐')
  assert.equal(npmLock.packages['node_modules/@deepseek-ai/dsh-tools'].version, '0.2.0-rc.2', 'npm lock dsh-tools 解析版本须与开发线对齐')

  const pnpmLock = readFileSync(join(pkgRoot, 'pnpm-lock.yaml'), 'utf8')
  const importer = pnpmLock.match(/importers:\n\n  \.:[\s\S]*?\n\npackages:/)?.[0] || ''
  assert.match(importer, /'@deepseek-ai\/dsh-sdk-client':\n\s+specifier: \^0\.2\.0-rc\.2 \|\| \^0\.3\.0-rc\.4\n\s+version: 0\.2\.0-rc\.2\(/, 'pnpm lock SDK importer 须与 manifest 对齐')
  assert.match(importer, /'@deepseek-ai\/dsh-tools':\n\s+specifier: \^0\.2\.0-rc\.2 \|\| \^0\.3\.0-rc\.4\n\s+version: 0\.2\.0-rc\.2\(/, 'pnpm lock dsh-tools importer 须与 manifest 对齐')

  // 同源哨兵（WFM-474 事故面收口）：解析到的 dsh-tools 必须为开发线锁定版本，
  // 防止过期私有副本遮蔽解析。0.3.x 起 TOOL_RUNTIME_SCHEDULER 随线移除
  // （调度器内置 execute 私有 pipeline），同源由 peer 声明、lockfile 对齐
  // 与本断言共同保证。
  const resolved = resolveDshTools()
  if (resolved.startsWith(REPO_ROOT)) return
  const host = await import(pathToFileURL(resolved).href)
  const resolvedPkg = createRequire(resolved).resolve('@deepseek-ai/dsh-tools/package.json')
  assert.equal(JSON.parse(readFileSync(resolvedPkg, 'utf8')).version, '0.2.0-rc.2', '解析到的 dsh-tools 须为开发线 pin')
  assert.equal(typeof host.defineTool, 'function', 'dsh-tools 须导出 defineTool')
})


test('WFM-67 界面续跑内核随 dist 分发，输入与产物均受新鲜度约束', () => {
  const source = join(REPO_ROOT, 'scripts', 'ui-resume.cjs')
  const copied = join(pkgRoot, 'dist', 'ui-resume.cjs')
  const stamp = JSON.parse(readFileSync(STAMP, 'utf8'))
  assert.equal(stamp.uiResume, sha256(source))
  assert.equal(sha256(copied), sha256(source))
})
