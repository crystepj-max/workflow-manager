import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

// 联合哈希（jointHash）计算：对 stamp 做稳定键名排序后取 SHA-256 前 12 位。
// 构建期写入 dist/.src-stamp.json，dev-plugin 与薄加载器使用同一口径。
// builtAt 与由它派生的字段不参与，避免重建时间或运行时产物哈希形成循环。
export const JOINT_HASH_DERIVED_KEYS = new Set([
  'builtAt',
  'jointHash',
  'hostRuntimeSha256',
  'clientRuntimeSha256',
])

export function canonicalStampExclBuiltAt(stamp) {
  const canonical = {}
  for (const key of Object.keys(stamp).filter((k) => !JOINT_HASH_DERIVED_KEYS.has(k)).sort()) {
    canonical[key] = stamp[key]
  }
  return canonical
}

export function computeJointHash(stamp) {
  return createHash('sha256')
    .update(JSON.stringify(canonicalStampExclBuiltAt(stamp)))
    .digest('hex')
    .slice(0, 12)
}

export const sha256Hex = (data) => createHash('sha256').update(data).digest('hex')
export const sha256File = (file) => sha256Hex(readFileSync(file))

function toPosix(rel) {
  return rel.split(sep).join('/')
}

function listRelativeFiles(dir, ext) {
  const out = []
  const walk = (abs, prefix) => {
    const entries = readdirSync(abs, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(join(abs, entry.name), rel)
      else if (entry.isFile() && entry.name.endsWith(ext)) out.push(rel)
    }
  }
  walk(dir, '')
  return out.sort()
}

// 目录输入按「排序后的相对路径 + 文件内容摘要」聚合：
// 等长内容改写、增删/改名都会被捕获；只触碰 mtime 不改变戳。
export function hashDirectoryContents(dir, ext) {
  const entries = listRelativeFiles(dir, ext).map((rel) => {
    const file = join(dir, ...rel.split('/'))
    return `${rel}:${sha256File(file)}`
  })
  return sha256Hex(entries.join('|'))
}

// 宿主/隔离运行链的仓库内入口；相对路径以仓库根为基准。
// 入口本身及其通过相对 import/import()/require() 可达的传递依赖都计入联合哈希。
export const RUNTIME_DEP_ROOTS = [
  'packages/dsh-visual-workflow/src/host.js',
  'packages/dsh-visual-workflow/src/client.js',
  'packages/dsh-visual-workflow/src/structured-output.mjs',
  'packages/dsh-visual-workflow/src/node-provider-worker.mjs',
  'packages/dsh-visual-workflow/src/node-provider-loopback-proxy.mjs',
  'packages/dsh-visual-workflow/src/node-provider-bridge-adapter.mjs',
  'packages/dsh-visual-workflow/src/node-provider-bridge-protocol.mjs',
  'scripts/formal-artifacts.cjs',
  'scripts/attempt-ledger.cjs',
  'scripts/role-library.cjs',
  'scripts/projection-core.cjs',
  'scripts/validate-core.cjs',
  'scripts/schema-protocol-core.cjs',
  'scripts/evaluation-baseline.cjs',
  'scripts/ui-resume.cjs',
  'scripts/state-recovery-core.cjs',
  'scripts/artifact-manifest.cjs',
  'scripts/node-provider-core.cjs',
  'scripts/node-isolation-host-client.cjs',
  'scripts/node-model-policy.cjs',
  'scripts/dashboard-projection.cjs',
  'scripts/node-isolation.mjs',
  'scripts/node-artifacts.mjs',
  'scripts/explore-handoff.mjs',
  'scripts/node-isolation-launcher.mjs',
  'scripts/cwf-validate.mjs',
  'scripts/node-provider-routes.mjs',
  'scripts/node-isolation-host.mjs',
  'scripts/workspace-isolation.mjs',
  'scripts/workspace-isolation-host.mjs',
  'scripts/workspace-isolation-host-helpers.mjs',
  'scripts/records-host.mjs',
  'scripts/construction-preflight-gate.mjs',
  'scripts/run-quality-cost.mjs',
  'scripts/operations-host.mjs',
  'scripts/delivery-closeout-host.mjs',
  'scripts/generate.mjs',
  'docs/design/workspace-isolation/schema.json',
]

function resolveRelativeImport(fromFile, specifier) {
  const clean = String(specifier).split(/[?#]/)[0]
  const base = resolve(dirname(fromFile), clean)
  const candidates = [base, base + '.mjs', base + '.cjs', base + '.js', base + '.json', join(base, 'index.mjs'), join(base, 'index.cjs'), join(base, 'index.js')]
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate
  }
  return null
}

export function collectRuntimeDependencyFiles(repoRoot, roots = RUNTIME_DEP_ROOTS) {
  const seen = new Set()
  const visit = (abs) => {
    if (seen.has(abs)) return
    seen.add(abs)
    let source
    try {
      source = readFileSync(abs, 'utf8')
    } catch {
      return
    }
    const re = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"]([^'"]+)['"]/g
    let match
    while ((match = re.exec(source))) {
      const specifier = match[1]
      if (!specifier.startsWith('.')) continue
      const target = resolveRelativeImport(abs, specifier)
      if (target) visit(target)
    }
  }
  for (const rel of roots) {
    const abs = join(repoRoot, ...rel.split('/'))
    if (existsSync(abs)) visit(abs)
  }
  return [...seen].map((abs) => toPosix(relative(repoRoot, abs))).sort()
}

export function computeRuntimeDependencyHashes(repoRoot, roots = RUNTIME_DEP_ROOTS) {
  const out = {}
  for (const rel of collectRuntimeDependencyFiles(repoRoot, roots)) {
    out[rel] = sha256File(join(repoRoot, ...rel.split('/')))
  }
  return out
}

// 构建与独立新鲜度检查共用的源码输入清单：任一项变化都改变 jointHash。
export function computeSourceStamp({ repoRoot, pluginRoot, builderPath }) {
  const pkg = pluginRoot || join(repoRoot, 'packages', 'dsh-visual-workflow')
  const builder = builderPath || join(pkg, 'scripts', 'build-bundle.mjs')
  const file = (rel) => sha256File(join(repoRoot, ...rel.split('/')))
  return {
    repoRoot: sha256Hex(repoRoot),
    host: file('packages/dsh-visual-workflow/src/host.js'),
    client: file('packages/dsh-visual-workflow/src/client.js'),
    roleLibrary: file('scripts/role-library.cjs'),
    projectionCore: file('scripts/projection-core.cjs'),
    roleManifest: file('dsh/roles/builtin-roles.json'),
    formalArtifacts: file('scripts/formal-artifacts.cjs'),
    attemptLedger: file('scripts/attempt-ledger.cjs'),
    validateCore: file('scripts/validate-core.cjs'),
    schemaProtocolCore: file('scripts/schema-protocol-core.cjs'),
    evaluationBaseline: file('scripts/evaluation-baseline.cjs'),
    uiResume: file('scripts/ui-resume.cjs'),
    stateRecoveryCore: file('scripts/state-recovery-core.cjs'),
    artifactManifest: file('scripts/artifact-manifest.cjs'),
    nodeProviderCore: file('scripts/node-provider-core.cjs'),
    nodeIsolationHostClient: file('scripts/node-isolation-host-client.cjs'),
    nodeModelPolicy: file('scripts/node-model-policy.cjs'),
    nodeIsolation: file('scripts/node-isolation.mjs'),
    nodeArtifacts: file('scripts/node-artifacts.mjs'),
    exploreHandoff: file('scripts/explore-handoff.mjs'),
    exploreHandoffTemplate: file('templates/wf-explore.json'),
    nodeIsolationLauncher: file('scripts/node-isolation-launcher.mjs'),
    cwfValidate: file('scripts/cwf-validate.mjs'),
    nodeIsolationSchema: file('docs/design/node-isolation/schema.json'),
    handoffSchema: file('docs/design/construction-workflow/handoff.schema.json'),
    structuredOutput: file('packages/dsh-visual-workflow/src/structured-output.mjs'),
    outcomePresets: file('docs/design/outcome-presets.json'),
    dashboardProjection: file('scripts/dashboard-projection.cjs'),
    nodeProviderWorker: file('packages/dsh-visual-workflow/src/node-provider-worker.mjs'),
    nodeProviderProxy: file('packages/dsh-visual-workflow/src/node-provider-loopback-proxy.mjs'),
    nodeProviderBridgeAdapter: file('packages/dsh-visual-workflow/src/node-provider-bridge-adapter.mjs'),
    nodeProviderBridgeProtocol: file('packages/dsh-visual-workflow/src/node-provider-bridge-protocol.mjs'),
    packageJson: file('packages/dsh-visual-workflow/package.json'),
    nodeProviderRoutes: file('scripts/node-provider-routes.mjs'),
    nodeIsolationHost: file('scripts/node-isolation-host.mjs'),
    workspaceIsolation: file('scripts/workspace-isolation.mjs'),
    workspaceIsolationHostHelpers: file('scripts/workspace-isolation-host-helpers.mjs'),
    sha256Pure: file('packages/dsh-visual-workflow/scripts/sha256-pure.mjs'),
    locales: hashDirectoryContents(join(pkg, 'locales'), '.json'),
    roles: hashDirectoryContents(join(repoRoot, 'dsh', 'roles'), '.md'),
    // 打包脚本自身也计入：改了包装/压缩逻辑后产物必须重建
    builder: sha256File(builder),
    runtimeDeps: computeRuntimeDependencyHashes(repoRoot),
  }
}