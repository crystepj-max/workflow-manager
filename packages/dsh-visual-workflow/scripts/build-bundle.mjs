#!/usr/bin/env node
// 把 src/ 的动态插件闭包体（return {name, inject?, apply}）编译为 bundle 安装产物：
//   dist/host-entry.mjs — ESM 入口（cordis.patch.yml 的 name 经包 main/exports 解析）
//   dist/client.js      — 自包含经典脚本（向 DSH ModuleLoader 注册 factory），供浏览器 /plugins/<id>/client.js 加载
//   dist/dynamic/*.js   — esbuild 压缩后的闭包体，供开发态 cordis_define 粘贴（不要粘 src/）
//   dist/locales / dist/roles — 语言资源与内置角色正文
//   dist/.src-stamp.json — 源码哈希戳：既供 check-dist-fresh 校验「源码变更后必须重建」，
//   也用于源码未变时跳过重建（#179）
// 单一事实源仍是 src/*.js；本脚本只做形态包装与压缩，不做逻辑转换。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync, statSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { transformSync } from 'esbuild'
import { computeJointHash } from '../../../scripts/vwf-build-stamp.mjs'

// 动态闭包必须保持 `return { name, inject?, apply }` 形态。包一层 IIFE 让 esbuild
// 能缩短局部标识符，再抽出压缩后的函数体。
function minifyCssInStylesInsert(src) {
  return src.replace(/styles\.insert\(`([\s\S]*?)`\)/, (_, css) => {
    const min = String(css)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\s+/g, ' ')
      .replace(/\s*([{}:;,>+~])\s*/g, '$1')
      .replace(/;}/g, '}')
      .trim()
    return 'styles.insert(`' + min + '`)'
  })
}
// 仅静态/动态 client：已压缩 CSS 再做安全替换，保留 --vwf-* 颜色变量原名。
// 源码字面量不动。
function isCssValuePrefix(ch) {
  return ch === ':' || ch === ' ' || ch === ',' || ch === '('
}

function isIdentChar(ch) {
  return !!ch && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch === '_' || ch === '-')
}

function isHexChar(ch) {
  return !!ch && ((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F'))
}

function replaceCssWord(css, word, replacement) {
  let out = ''
  let i = 0
  while (i < css.length) {
    const at = css.indexOf(word, i)
    if (at < 0) {
      out += css.slice(i)
      break
    }
    const prev = at > 0 ? css[at - 1] : ''
    const next = css[at + word.length] || ''
    if (isCssValuePrefix(prev) && !isIdentChar(next)) {
      out += css.slice(i, at) + replacement
    } else {
      out += css.slice(i, at + word.length)
    }
    i = at + word.length
  }
  return out
}

function shortenCssHex(css) {
  let out = ''
  let i = 0
  while (i < css.length) {
    const prev = i > 0 ? css[i - 1] : ''
    if (css[i] === '#' && isCssValuePrefix(prev)) {
      let hex = ''
      let j = i + 1
      while (hex.length < 8 && isHexChar(css[j])) {
        hex += css[j]
        j += 1
      }
      if (hex.length === 6 && hex[0] === hex[1] && hex[2] === hex[3] && hex[4] === hex[5] && !isHexChar(css[j])) {
        out += '#' + (hex[0] + hex[2] + hex[4]).toLowerCase()
        i = j
        continue
      }
    }
    out += css[i]
    i += 1
  }
  return out
}

function shortenCssDecimals(css) {
  let out = ''
  let i = 0
  while (i < css.length) {
    const prev = i > 0 ? css[i - 1] : ''
    const digit = css[i + 2]
    if (css[i] === '0' && css[i + 1] === '.' && isCssValuePrefix(prev) && digit >= '0' && digit <= '9') {
      out += '.'
      i += 2
      continue
    }
    out += css[i]
    i += 1
  }
  return out
}

function shrinkClientCssLiterals(css) {
  const named = replaceCssWord(replaceCssWord(String(css), 'transparent', '#0000'), 'white', '#fff')
  return shortenCssDecimals(shortenCssHex(named))
}

function mapClientStylesInsert(src, transform) {
  const startMark = 'styles.insert(`'
  const start = src.indexOf(startMark)
  if (start < 0) return src
  const cssStart = start + startMark.length
  const end = src.indexOf('`)', cssStart)
  if (end < 0) return src
  return src.slice(0, cssStart) + transform(src.slice(cssStart, end)) + src.slice(end)
}

function minifyDynamicClosure(src) {
  const prepared = minifyCssInStylesInsert(src)
  const wrapped = 'export default (function () {\n' + prepared + '\n})();\n'
  // charset:'utf8'：默认 ascii 会把中文展开成 \uXXXX（每字 6 字节 vs UTF-8 3 字节）。
  // 产物全程以 UTF-8 文本读写（粘贴 / fs 读取 / vm 求值），无二次转码。
  const out = transformSync(wrapped, { minify: true, legalComments: 'none', target: 'es2020', charset: 'utf8' }).code
  const m = out.match(/\(function\(\)\{([\s\S]*)\}\)\(\);?\s*(?:export\{[^}]*\}|export default|$)/)
    || out.match(/function\(\)\{([\s\S]*)\}\)\(\);?\s*(?:export\{[^}]*\}|export default|$)/)
  if (!m) throw new Error('esbuild 压缩结果无法抽出动态闭包体')
  const body = m[1].trim()
  if (!/^return\{/.test(body) && !/^return\s+\{/.test(body)) {
    throw new Error('压缩后闭包体不是 return {...}：' + body.slice(0, 60))
  }
  return body + '\n'
}

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const repoRoot = dirname(dirname(root))
const dist = join(root, 'dist')
const selfPath = fileURLToPath(import.meta.url)
const force = process.argv.includes('--force')

const hostPath = join(root, 'src', 'host.js')
const clientPath = join(root, 'src', 'client.js')
const formalArtifactsSrc = join(root, '..', '..', 'scripts', 'formal-artifacts.cjs')
const attemptLedgerSrc = join(root, '..', '..', 'scripts', 'attempt-ledger.cjs')
const roleLibrarySrc = join(root, '..', '..', 'scripts', 'role-library.cjs')
const projectionCoreSrc = join(root, '..', '..', 'scripts', 'projection-core.cjs')
const validateCoreSrc = join(root, '..', '..', 'scripts', 'validate-core.cjs')
const schemaProtocolCoreSrc = join(root, '..', '..', 'scripts', 'schema-protocol-core.cjs')
const evaluationBaselineSrc = join(root, '..', '..', 'scripts', 'evaluation-baseline.cjs')
const uiResumeSrc = join(root, '..', '..', 'scripts', 'ui-resume.cjs')
const stateRecoveryCoreSrc = join(root, '..', '..', 'scripts', 'state-recovery-core.cjs')
const artifactManifestSrc = join(root, '..', '..', 'scripts', 'artifact-manifest.cjs')
const nodeProviderCoreSrc = join(root, '..', '..', 'scripts', 'node-provider-core.cjs')
const nodeIsolationHostClientSrc = join(root, '..', '..', 'scripts', 'node-isolation-host-client.cjs')
const nodeModelPolicySrc = join(repoRoot, 'scripts', 'node-model-policy.cjs')
const nodeIsolationSrc = join(root, '..', '..', 'scripts', 'node-isolation.mjs')
const nodeArtifactsSrc = join(root, '..', '..', 'scripts', 'node-artifacts.mjs')
const exploreHandoffSrc = join(repoRoot, 'scripts', 'explore-handoff.mjs')
const exploreHandoffTemplateSrc = join(repoRoot, 'templates', 'wf-explore.json')
const nodeIsolationLauncherSrc = join(root, '..', '..', 'scripts', 'node-isolation-launcher.mjs')
const cwfValidateSrc = join(root, '..', '..', 'scripts', 'cwf-validate.mjs')
const nodeIsolationSchemaSrc = join(root, '..', '..', 'docs', 'design', 'node-isolation', 'schema.json')
// WFM-79：handoff 交接包 schema 是建设证据的判定规范，随插件分发（真源跟着插件走）。
// 任务启动时由 cwf-run-init 从本资产复制一份 run 私有副本并冻结。
const handoffSchemaSrc = join(root, '..', '..', 'docs', 'design', 'construction-workflow', 'handoff.schema.json')
const structuredOutputSrc = join(root, 'src', 'structured-output.mjs')
const nodeProviderWorkerSrc = join(root, 'src', 'node-provider-worker.mjs')
const nodeProviderProxySrc = join(root, 'src', 'node-provider-loopback-proxy.mjs')
const bridgeAdapterSrc = join(root, 'src', 'node-provider-bridge-adapter.mjs')
const bridgeProtocolSrc = join(root, 'src', 'node-provider-bridge-protocol.mjs')
const roleManifestSrc = join(root, '..', '..', 'dsh', 'roles', 'builtin-roles.json')
// #75 S-2b：内置 Outcome Preset 数据随 dist 分发（宿主只读下发，客户端不内嵌副本）
const outcomePresetsSrc = join(root, '..', '..', 'docs', 'design', 'outcome-presets.json')
// #75 S-4：运行看板只读投影内核（dist 侧分发，不占动态载荷预算）
const dashboardProjectionSrc = join(root, '..', '..', 'scripts', 'dashboard-projection.cjs')
const localesSrc = join(root, 'locales')
const rolesSrc = join(root, '..', '..', 'dsh', 'roles')
const pluginPackageJsonSrc = join(root, 'package.json')
const nodeProviderRoutesSrc = join(repoRoot, 'scripts', 'node-provider-routes.mjs')
const nodeIsolationHostSrc = join(repoRoot, 'scripts', 'node-isolation-host.mjs')
const workspaceIsolationSrc = join(repoRoot, 'scripts', 'workspace-isolation.mjs')
const workspaceIsolationHostHelpersSrc = join(repoRoot, 'scripts', 'workspace-isolation-host-helpers.mjs')
const sha256PureSrc = join(root, 'scripts', 'sha256-pure.mjs')

// 静态 bundle 的 14 个 .cjs 内核：同一张表同时驱动 dist 复制与 host-entry
// __VWF_KERNELS__ 的静态 require 注入，避免清单与产物漂移。JSON/MD 资产不走内核。
const KERNEL_ARTIFACTS = [
  [formalArtifactsSrc, 'formal-artifacts.cjs'],
  [attemptLedgerSrc, 'attempt-ledger.cjs'],
  [validateCoreSrc, 'validate-core.cjs'],
  [schemaProtocolCoreSrc, 'schema-protocol-core.cjs'],
  [projectionCoreSrc, 'projection-core.cjs'],
  [evaluationBaselineSrc, 'evaluation-baseline.cjs'],
  [uiResumeSrc, 'ui-resume.cjs'],
  [stateRecoveryCoreSrc, 'state-recovery-core.cjs'],
  [artifactManifestSrc, 'artifact-manifest.cjs'],
  [nodeProviderCoreSrc, 'route.cjs'],
  [nodeIsolationHostClientSrc, 'node-isolation-host-client.cjs'],
  [nodeModelPolicySrc, 'node-model-policy.cjs'],
  [dashboardProjectionSrc, 'dashboard-projection.cjs'],
  [roleLibrarySrc, 'role-library.cjs'],
]

const hostBody = readFileSync(hostPath, 'utf8')
const clientBody = readFileSync(clientPath, 'utf8')
const roleLibraryBody = readFileSync(roleLibrarySrc, 'utf8')
const projectionCoreBody = readFileSync(projectionCoreSrc, 'utf8')
const roleManifestBody = readFileSync(roleManifestSrc, 'utf8')
const formalArtifactsBody = readFileSync(formalArtifactsSrc, 'utf8')
const attemptLedgerBody = readFileSync(attemptLedgerSrc, 'utf8')
const validateCoreBody = readFileSync(validateCoreSrc, 'utf8')
const schemaProtocolCoreBody = readFileSync(schemaProtocolCoreSrc, 'utf8')
const evaluationBaselineBody = readFileSync(evaluationBaselineSrc, 'utf8')
const uiResumeBody = readFileSync(uiResumeSrc, 'utf8')
const stateRecoveryCoreBody = readFileSync(stateRecoveryCoreSrc, 'utf8')
const artifactManifestBody = readFileSync(artifactManifestSrc, 'utf8')
const nodeProviderCoreBody = readFileSync(nodeProviderCoreSrc, 'utf8')
const nodeIsolationHostClientBody = readFileSync(nodeIsolationHostClientSrc, 'utf8')
const nodeIsolationBody = readFileSync(nodeIsolationSrc, 'utf8')
const nodeArtifactsBody = readFileSync(nodeArtifactsSrc, 'utf8')
const exploreHandoffBody = readFileSync(exploreHandoffSrc, 'utf8')
const exploreHandoffTemplateBody = readFileSync(exploreHandoffTemplateSrc, 'utf8')
const nodeIsolationLauncherBody = readFileSync(nodeIsolationLauncherSrc, 'utf8')
const cwfValidateBody = readFileSync(cwfValidateSrc, 'utf8')
const nodeIsolationSchemaBody = readFileSync(nodeIsolationSchemaSrc, 'utf8')
const handoffSchemaBody = readFileSync(handoffSchemaSrc, 'utf8')
const outcomePresetsBody = readFileSync(outcomePresetsSrc, 'utf8')
const dashboardProjectionBody = readFileSync(dashboardProjectionSrc, 'utf8')
const structuredOutputBody = readFileSync(structuredOutputSrc, 'utf8')
const nodeProviderWorkerBody = readFileSync(nodeProviderWorkerSrc, 'utf8')
const nodeProviderProxyBody = readFileSync(nodeProviderProxySrc, 'utf8')
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const listNames = (dir, ext) => readdirSync(dir).filter((n) => n.endsWith(ext)).sort()
// 目录级输入按「文件名 + 大小 + 修改时间」聚合：改名、增删文件、改内容都能被捕获。
// 这里刻意不读文件内容（#179）：本机实测逐个 readFileSync 这些小文件要 1.6 秒
// （每个 open 约 0.1 秒），而 statSync 几乎零成本；文件一旦被改写，mtime 必然变化。
// 万一遇到「内容改了但 mtime 未变」的极端情况，可用 --force 强制重建兜底。
const dirStamp = (dir, ext) =>
  sha256(
    listNames(dir, ext)
      .map((n) => {
        const st = statSync(join(dir, n))
        return `${n}:${st.size}:${st.mtimeMs}`
      })
      .join('|'),
  )
const stamp = {
  repoRoot: sha256(repoRoot),
  host: sha256(hostBody),
  client: sha256(clientBody),
  roleLibrary: sha256(roleLibraryBody),
  projectionCore: sha256(projectionCoreBody),
  roleManifest: sha256(roleManifestBody),
  formalArtifacts: sha256(formalArtifactsBody),
  attemptLedger: sha256(attemptLedgerBody),
  validateCore: sha256(validateCoreBody),
  schemaProtocolCore: sha256(schemaProtocolCoreBody),
  evaluationBaseline: sha256(evaluationBaselineBody),
  uiResume: sha256(uiResumeBody),
  stateRecoveryCore: sha256(stateRecoveryCoreBody),
  artifactManifest: sha256(artifactManifestBody),
  nodeProviderCore: sha256(nodeProviderCoreBody),
  nodeIsolationHostClient: sha256(nodeIsolationHostClientBody),
  nodeModelPolicy: sha256(readFileSync(nodeModelPolicySrc)),
  nodeIsolation: sha256(nodeIsolationBody),
  nodeArtifacts: sha256(nodeArtifactsBody),
  exploreHandoff: sha256(exploreHandoffBody),
  exploreHandoffTemplate: sha256(exploreHandoffTemplateBody),
  nodeIsolationLauncher: sha256(nodeIsolationLauncherBody),
  cwfValidate: sha256(cwfValidateBody),
  nodeIsolationSchema: sha256(nodeIsolationSchemaBody),
  handoffSchema: sha256(handoffSchemaBody),
  structuredOutput: sha256(structuredOutputBody),
  outcomePresets: sha256(outcomePresetsBody),
  dashboardProjection: sha256(dashboardProjectionBody),
  nodeProviderWorker: sha256(nodeProviderWorkerBody),
  nodeProviderProxy: sha256(nodeProviderProxyBody),
  nodeProviderBridgeAdapter: sha256(readFileSync(bridgeAdapterSrc)),
  nodeProviderBridgeProtocol: sha256(readFileSync(bridgeProtocolSrc)),
  packageJson: sha256(readFileSync(pluginPackageJsonSrc)),
  nodeProviderRoutes: sha256(readFileSync(nodeProviderRoutesSrc)),
  nodeIsolationHost: sha256(readFileSync(nodeIsolationHostSrc)),
  workspaceIsolation: sha256(readFileSync(workspaceIsolationSrc)),
  workspaceIsolationHostHelpers: sha256(readFileSync(workspaceIsolationHostHelpersSrc)),
  sha256Pure: sha256(readFileSync(sha256PureSrc)),
  locales: dirStamp(localesSrc, '.json'),
  roles: dirStamp(rolesSrc, '.md'),
  // 打包脚本自身也计入：改了包装/压缩逻辑后产物必须重建
  builder: sha256(readFileSync(selfPath, 'utf8')),
  builtAt: new Date().toISOString(),
}

// 源码未变则跳过重建（#179）：发布/校验与开发启动器都会调用本脚本，
// 无条件重建会让 dev:plugin 每次多花约 1.5s。判据是「全部产物齐全 + 源码戳逐项一致」；
// builtAt 不参与比较，否则永远不可能命中。
const requiredArtifacts = [
  join(dist, 'host-entry.mjs'),
  join(dist, 'client.js'),
  join(dist, 'host-runtime.js'),
  join(dist, 'client-runtime.js'),
  join(dist, 'formal-artifacts.cjs'),
  join(dist, 'attempt-ledger.cjs'),
  join(dist, 'validate-core.cjs'),
  join(dist, 'schema-protocol-core.cjs'),
  join(dist, 'evaluation-baseline.cjs'),
  join(dist, 'ui-resume.cjs'),
  join(dist, 'state-recovery-core.cjs'),
  join(dist, 'artifact-manifest.cjs'),
  join(dist, 'route.cjs'),
  join(dist, 'node-isolation-host-client.cjs'),
  join(dist, 'node-model-policy.cjs'),
  join(dist, 'node-isolation.mjs'),
  join(dist, 'node-artifacts.mjs'),
  join(dist, 'explore-handoff.mjs'),
  join(dist, 'explore-handoff-template.json'),
  join(dist, 'node-isolation-launcher.mjs'),
  join(dist, 'cwf-validate.mjs'),
  join(dist, 'node-isolation-schema.json'),
  join(dist, 'handoff.schema.json'),
  join(dist, 'outcome-presets.json'),
  join(dist, 'dashboard-projection.cjs'),
  join(dist, 'structured-output.mjs'),
  join(dist, 'node-provider-worker.mjs'),
  join(dist, 'node-provider-loopback-proxy.mjs'),
  join(dist, 'node-provider-bridge-adapter.mjs'),
  join(dist, 'node-provider-bridge-protocol.mjs'),
  join(dist, 'projection-core.cjs'),
  join(dist, 'role-library.cjs'),
  join(dist, 'builtin-roles.json'),
  join(dist, 'dynamic', 'host.js'),
  join(dist, 'dynamic', 'client.js'),
  ...listNames(localesSrc, '.json').map((n) => join(dist, 'locales', n)),
  ...listNames(rolesSrc, '.md').map((n) => join(dist, 'roles', n)),
]

function distUpToDate() {
  const stampPath = join(dist, '.src-stamp.json')
  if (!existsSync(stampPath)) return false
  if (!requiredArtifacts.every(existsSync)) return false
  let prev = null
  try {
    prev = JSON.parse(readFileSync(stampPath, 'utf8'))
  } catch (e) {
    return false
  }
  for (const [key, value] of Object.entries(stamp)) {
    if (key === 'builtAt') continue
    if (prev[key] !== value) return false
  }
  return true
}

if (!force && distUpToDate()) {
  console.log('up-to-date: 源码未变，跳过构建（强制重建：node scripts/build-bundle.mjs --force）')
  process.exit(0)
}

mkdirSync(dist, { recursive: true })
rmSync(join(dist, '.src-stamp.json'), { force: true })

// 先完成全部复制（尤其 14 个 .cjs 内核），再写生成的入口与压缩产物；
// .src-stamp.json 最后落盘，确保 stamp 只在全部产物就绪后才出现。
for (const [srcPath, distName] of KERNEL_ARTIFACTS) {
  copyFileSync(srcPath, join(dist, distName))
}
copyFileSync(nodeIsolationSrc, join(dist, 'node-isolation.mjs'))
copyFileSync(nodeArtifactsSrc, join(dist, 'node-artifacts.mjs'))
copyFileSync(exploreHandoffSrc, join(dist, 'explore-handoff.mjs'))
copyFileSync(exploreHandoffTemplateSrc, join(dist, 'explore-handoff-template.json'))
copyFileSync(nodeIsolationLauncherSrc, join(dist, 'node-isolation-launcher.mjs'))
copyFileSync(cwfValidateSrc, join(dist, 'cwf-validate.mjs'))
copyFileSync(nodeIsolationSchemaSrc, join(dist, 'node-isolation-schema.json'))
// WFM-79：handoff schema 随插件分发；cwf-run-init 据此建立 run 私有冻结副本
copyFileSync(handoffSchemaSrc, join(dist, 'handoff.schema.json'))
copyFileSync(outcomePresetsSrc, join(dist, 'outcome-presets.json'))
copyFileSync(structuredOutputSrc, join(dist, 'structured-output.mjs'))
copyFileSync(nodeProviderWorkerSrc, join(dist, 'node-provider-worker.mjs'))
copyFileSync(nodeProviderProxySrc, join(dist, 'node-provider-loopback-proxy.mjs'))
copyFileSync(bridgeAdapterSrc, join(dist, 'node-provider-bridge-adapter.mjs'))
copyFileSync(bridgeProtocolSrc, join(dist, 'node-provider-bridge-protocol.mjs'))
// 内置角色清单：静态安装的可信加载源（host.js 只从 pluginRoot/dist 加载）
copyFileSync(roleManifestSrc, join(dist, 'builtin-roles.json'))
mkdirSync(join(dist, 'locales'), { recursive: true })
for (const name of listNames(localesSrc, '.json')) {
  copyFileSync(join(localesSrc, name), join(dist, 'locales', name))
}
mkdirSync(join(dist, 'roles'), { recursive: true })
for (const name of listNames(rolesSrc, '.md')) {
  copyFileSync(join(rolesSrc, name), join(dist, 'roles', name))
}

const kernelEntries = KERNEL_ARTIFACTS
  .map(([, distName]) => `  ${JSON.stringify(distName)}: __vwfRequire('./${distName}'),`)
  .join('\n')
writeFileSync(
  join(dist, 'host-entry.mjs'),
  `// 由 scripts/build-bundle.mjs 生成——勿手改；源：src/host.js\n` +
  `import { defineTool as __vwfDefineTool } from '@deepseek-ai/dsh-tools';\n` +
  `import { fileURLToPath } from 'node:url';\n` +
  `import { dirname } from 'node:path';\n` +
  `import { createRequire } from 'node:module';\n` +
  `const plugin = (() => {\n` +
  `const defineTool = __vwfDefineTool;\n` +
  `const __vwfRequire = createRequire(import.meta.url);\n` +
  `const __VWF_KERNELS__ = Object.freeze(Object.assign(Object.create(null), {\n` +
  `${kernelEntries}\n` +
  `}));\n` +
  `// 运行时从 bundle 自身位置推导仓库根（import.meta.url），不硬编码构建期路径：\n` +
  `// bundle 位于 <repo>/packages/dsh-visual-workflow/dist/host-entry.mjs，向上 4 层即仓库根。\n` +
  `// 动态模式（cordis_define）无此常量，宿主代码 typeof 检查自动回落到 repoRoot()。\n` +
  `const __VWF_REPO_ROOT__ = (() => { try { return dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url))))) } catch (e) { return null } })();\n` +
  `const __VWF_PLUGIN_ROOT__ = (() => { try { return dirname(dirname(fileURLToPath(import.meta.url))) } catch (e) { return null } })();\n` +
  `${hostBody}\n})();\n` +
  `export const name = plugin.name;\n` +
  // 静态组合包行级激活必须等 webServer 与 tools 就绪：无 inject 的行会在
  // 这些服务激活前 apply，导致 RPC 路由或工具注册永久错过。
  // #122: subprocess 必须加入 inject——否则 apply 时 ctx.get('subprocess') 返回 undefined，
  // 导致删除模板/子进程调用等操作失败（子进程服务不可用）。
  `export const inject = ['webServer', 'tools', 'subprocess', 'subagents'];\n` +
  `export function apply(ctx) { return plugin.apply(ctx); }\n`
)

const staticClientShell =
  `window.__ModuleLoader__.load({ id: 'dsh-visual-workflow', factory: (require) => {\n` +
  `  var module = { exports: {} };\n` +
  `  var exports = module.exports;\n` +
  `  const React = require('react');\n` +
  `  const host = { call(method, args) {\n` +
  `    return fetch('/dsh-visual-workflow/' + method, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: String(Math.random()).slice(2), method, payload: args || {} }) }).then(r => r.json()).then(f => f.result);\n` +
  `  } };\n` +
  `  const styles = { insert(css) { const el = document.createElement('style'); el.dataset.plugin = 'dsh-visual-workflow'; el.textContent = css; document.head.appendChild(el); } };\n` +
  `  module.exports = (function () {\n` +
  mapClientStylesInsert(minifyCssInStylesInsert(clientBody), shrinkClientCssLiterals) + `\n  })();\n` +
  `  return module.exports;\n` +
  `} });\n`
const minifiedClientShell = transformSync(staticClientShell, {
  minifyWhitespace: true,
  minifySyntax: true,
  minifyIdentifiers: false,
  legalComments: 'none',
  target: 'es2020',
  charset: 'utf8',
}).code.trimEnd()
const runtimeStartMark = 'return module.exports=(function(){'
const runtimeEndMark = '})(),module.exports}});'
const runtimeStart = minifiedClientShell.indexOf(runtimeStartMark)
const runtimeEnd = minifiedClientShell.lastIndexOf(runtimeEndMark)
if (runtimeStart < 0 || runtimeEnd <= runtimeStart) {
  throw new Error('静态 client 产物中未找到可抽取的客户端运行时闭包')
}
const clientRuntimeBody = minifiedClientShell.slice(runtimeStart + runtimeStartMark.length, runtimeEnd) + '\n'
if (!/^return\{/.test(clientRuntimeBody)) {
  throw new Error('客户端运行时闭包不是 return {...}：' + clientRuntimeBody.slice(0, 60))
}
writeFileSync(
  join(dist, 'client.js'),
  `// 由 scripts/build-bundle.mjs 生成——勿手改；源：src/client.js\n` + minifiedClientShell + '\n'
)
writeFileSync(join(dist, 'client-runtime.js'), clientRuntimeBody)

mkdirSync(join(dist, 'dynamic'), { recursive: true })
// 动态产物头部注入（backlog dev-plugin-sync-gap 方案 A）：cordis 动态沙箱不注入
// __VWF_PLUGIN_ROOT__/__VWF_REPO_ROOT__，也不提供 Buffer（dist/validate-core.cjs 的
// 输入尺寸检查会调用 Buffer.byteLength）——静态 bundle 靠构建期常量与 Node 全局，
// 动态闭包体必须自带。常量指向宿主构建时的真实路径（开发 DSH 单机部署场景成立），
// 两个根共享的仓库路径只注入一次，再派生插件路径，避免重复占用动态载荷预算。
// Buffer 用沙箱已有的 TextEncoder 实现最小垫片（host.js 只用 byteLength 等静态方法）。
const DYN_HOST_PRELUDE = [
  `const __VWF_REPO_ROOT__ = ${JSON.stringify(repoRoot)};`,
  `const __VWF_PLUGIN_ROOT__ = __VWF_REPO_ROOT__ + ${JSON.stringify(root.slice(repoRoot.length))};`,
  'if (typeof globalThis.Buffer === "undefined") { const enc = new TextEncoder(); globalThis.Buffer = { from(s, e) { if (e === "base64" && typeof atob === "function") { const bin = atob(s); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); return u8; } return enc.encode(String(s)); }, byteLength(s) { return enc.encode(String(s)).length; }, isBuffer() { return false; }, alloc(n) { return new Uint8Array(n); }, concat(list) { const out = []; for (const a of list) out.push(...a); return new Uint8Array(out); } }; }',
  // cordis 动态沙箱同样没有 structuredClone（续跑路径 host.js 会对快照 provider_model
  // 做深拷贝）；被拷贝对象均为 JSON 安全结构，用 JSON 往返兜底即可。产品 Node 运行时
  // 有原生实现，此垫片不会生效（UAT-loc017 真机实证：HD/entry 续跑在沙箱内报
  // structuredClone is not defined，与 LOC-015 交付中的沙箱守卫同一问题域）。
  'if (typeof globalThis.structuredClone === "undefined") { globalThis.structuredClone = function structuredClone(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }; }',
].join('\n') + '\n'
const hostRuntime = DYN_HOST_PRELUDE + minifyDynamicClosure(hostBody)
writeFileSync(join(dist, 'host-runtime.js'), hostRuntime)

const jointHash = computeJointHash(stamp)
const hostRuntimeSha256 = sha256(hostRuntime)
const clientRuntimeSha256 = sha256(clientRuntimeBody)
const hostRuntimePath = join(dist, 'host-runtime.js')
const clientRuntimePath = join(dist, 'client-runtime.js')
const sha256PureBody = readFileSync(sha256PureSrc, 'utf8')
  .replace(/^\/\/.*(?:\r?\n|$)/gm, '')
  .replace(/^export\s+/gm, '')
  .trim()

function buildThinHostLoader() {
  return [
    `const EXPECTED_JOINT_HASH = ${JSON.stringify(jointHash)};`,
    `const HOST_RUNTIME_SHA256 = ${JSON.stringify(hostRuntimeSha256)};`,
    `const CLIENT_RUNTIME_SHA256 = ${JSON.stringify(clientRuntimeSha256)};`,
    `const HOST_RUNTIME_PATH = ${JSON.stringify(hostRuntimePath)};`,
    `const CLIENT_RUNTIME_PATH = ${JSON.stringify(clientRuntimePath)};`,
    sha256PureBody,
    `const __vwfReadRuntime = async (fs, path) => {`,
    `  if (!fs) throw new Error("vwf thin loader: fs 服务不可用");`,
    `  const target = typeof fs.resolve === "function" ? await fs.resolve(path) : path;`,
    `  return fs.readText(target);`,
    `};`,
    `return {`,
    `  name: "visual-workflow-host",`,
    `  inject: ["fs", "subagents"],`,
    `  async apply(ctx) {`,
    `    const fs = ctx && typeof ctx.get === "function" ? ctx.get("fs") : undefined;`,
    `    if (!fs) throw new Error("vwf thin loader: fs 服务不可用，拒绝加载宿主运行时");`,
    `    let hostCode, clientCode;`,
    `    try {`,
    `      hostCode = await __vwfReadRuntime(fs, HOST_RUNTIME_PATH);`,
    `      clientCode = await __vwfReadRuntime(fs, CLIENT_RUNTIME_PATH);`,
    `    } catch (error) {`,
    `      throw new Error("vwf thin loader: 读取运行时文件失败：" + (error && error.message ? error.message : String(error)));`,
    `    }`,
    `    if (typeof hostCode !== "string" || typeof clientCode !== "string") throw new Error("vwf thin loader: 运行时文件内容不是文本");`,
    `    const hostActual = sha256Hex(hostCode);`,
    `    if (hostActual !== HOST_RUNTIME_SHA256) throw new Error("vwf thin loader: host-runtime SHA-256 不匹配 expected=" + HOST_RUNTIME_SHA256.slice(0, 12) + " actual=" + hostActual.slice(0, 12));`,
    `    const clientActual = sha256Hex(clientCode);`,
    `    if (clientActual !== CLIENT_RUNTIME_SHA256) throw new Error("vwf thin loader: client-runtime SHA-256 不匹配 expected=" + CLIENT_RUNTIME_SHA256.slice(0, 12) + " actual=" + clientActual.slice(0, 12));`,
    `    const pinnedClientCode = clientCode;`,
    `    const pinnedClientSha256 = clientActual;`,
    `    if (!harness || typeof harness.handle !== "function") throw new Error("vwf thin loader: harness.handle 不可用");`,
    `    harness.handle("vwf.dev.clientBundle", (args) => {`,
    `      if (!args || args.jointHash !== EXPECTED_JOINT_HASH || args.expectedHash !== CLIENT_RUNTIME_SHA256) {`,
    `        throw new Error("vwf.dev.clientBundle: jointHash/expectedHash 不匹配，拒绝返回客户端运行时");`,
    `      }`,
    `      return { jointHash: EXPECTED_JOINT_HASH, sha256: pinnedClientSha256, code: pinnedClientCode };`,
    `    });`,
    `    const factory = new Function("ctx", "harness", "__VWF_PLUGIN_ROOT__", "__VWF_REPO_ROOT__", "process", "return (() => {\\n" + hostCode + "\\n})();");`,
    `    const plugin = factory(ctx, harness, undefined, undefined, typeof process === "undefined" ? undefined : process);`,
    `    if (!plugin || typeof plugin.apply !== "function") throw new Error("vwf thin loader: host-runtime 未返回可挂载插件");`,
    `    return await plugin.apply(ctx);`,
    `  }`,
    `};`,
  ].join('\n') + '\n'
}

function buildThinClientLoader() {
  return [
    `const EXPECTED_JOINT_HASH = ${JSON.stringify(jointHash)};`,
    `const CLIENT_RUNTIME_SHA256 = ${JSON.stringify(clientRuntimeSha256)};`,
    sha256PureBody,
    `return {`,
    `  name: "visual-workflow-client",`,
    `  inject: ["slots", "timer"],`,
    `  apply(ctx) {`,
    `    let disposed = false;`,
    `    if (ctx && typeof ctx.on === "function") {`,
    `      try { ctx.on("dispose", () => { disposed = true; }); } catch (e) {}`,
    `    }`,
    `    const showError = (message, expectedShort, actualShort) => {`,
    `      if (disposed) return;`,
    `      const expected = expectedShort || CLIENT_RUNTIME_SHA256.slice(0, 12);`,
    `      const actual = actualShort || "无";`,
    `      const text = "工作流插件加载失败：完整性校验未通过。期望 " + expected + "，实际 " + actual + "。";`,
    `      const detail = message ? " " + message : "";`,
    `      if (typeof console !== "undefined" && console.error) console.error("[vwf thin loader] " + text + detail);`,
    `      if (typeof React === "undefined") return;`,
    `      const Card = () => React.createElement("div", { "data-vwf-loader-error": "true", style: { margin: "16px", padding: "14px 16px", border: "2px solid #c62828", borderRadius: "8px", background: "#fff5f5", color: "#8b0000", font: "14px/1.5 system-ui, sans-serif" } }, React.createElement("div", { style: { fontWeight: 700, marginBottom: "6px" } }, "工作流插件加载失败（完整性校验未通过）"), React.createElement("div", null, text), detail ? React.createElement("div", { style: { marginTop: "6px", wordBreak: "break-all" } }, detail) : null);`,
    `      const slots = ctx && typeof ctx.get === "function" ? ctx.get("slots") : undefined;`,
    `      if (slots && typeof slots.register === "function") {`,
    `        try {`,
    `          const register = () => slots.register({ name: "settings.section", id: "workflow-visual-loader-error", order: 25, label: "工作流" }, Card);`,
    `          if (typeof slots.inject === "function") slots.inject("settings.section", register);`,
    `          else register();`,
    `        } catch (e) {}`,
    `      }`,
    `    };`,
    `    if (disposed) return;`,
    `    if (typeof host === "undefined" || !host || typeof host.call !== "function") {`,
    `      showError("host.call 不可用", CLIENT_RUNTIME_SHA256.slice(0, 12), "无");`,
    `      return;`,
    `    }`,
    `    let pending;`,
    `    try {`,
    `      pending = host.call("vwf.dev.clientBundle", { jointHash: EXPECTED_JOINT_HASH, expectedHash: CLIENT_RUNTIME_SHA256 });`,
    `    } catch (error) {`,
    `      showError("host.call 失败：" + (error && error.message ? error.message : String(error)), CLIENT_RUNTIME_SHA256.slice(0, 12), "无");`,
    `      return;`,
    `    }`,
    `    return Promise.resolve(pending).then((res) => {`,
    `      if (disposed) return;`,
    `      if (!res || typeof res !== "object") { showError("宿主返回为空", CLIENT_RUNTIME_SHA256.slice(0, 12), "无"); return; }`,
    `      if (res.jointHash !== EXPECTED_JOINT_HASH) { showError("jointHash 不匹配", EXPECTED_JOINT_HASH, String(res.jointHash || "无")); return; }`,
    `      if (typeof res.code !== "string") { showError("宿主未返回客户端运行时代码", CLIENT_RUNTIME_SHA256.slice(0, 12), "无"); return; }`,
    `      const actual = sha256Hex(res.code);`,
    `      if (actual !== CLIENT_RUNTIME_SHA256) { showError("client-runtime SHA-256 不匹配", CLIENT_RUNTIME_SHA256.slice(0, 12), actual.slice(0, 12)); return; }`,
    `      if (res.sha256 !== undefined && res.sha256 !== actual) { showError("宿主返回哈希字段不一致", CLIENT_RUNTIME_SHA256.slice(0, 12), actual.slice(0, 12)); return; }`,
    `      if (disposed) return;`,
    `      let plugin;`,
    `      try {`,
    `        const factory = new Function("React", "console", "styles", "host", "process", "Buffer", res.code);`,
    `        plugin = factory(React, console, styles, host, typeof process === "undefined" ? undefined : process, typeof Buffer === "undefined" ? undefined : Buffer);`,
    `      } catch (error) {`,
    `        showError("client-runtime 求值失败：" + (error && error.message ? error.message : String(error)), CLIENT_RUNTIME_SHA256.slice(0, 12), actual.slice(0, 12));`,
    `        return;`,
    `      }`,
    `      if (!plugin || typeof plugin.apply !== "function") { showError("client-runtime 未返回可挂载插件", CLIENT_RUNTIME_SHA256.slice(0, 12), actual.slice(0, 12)); return; }`,
    `      if (disposed) return;`,
    `      try { return plugin.apply(ctx); } catch (error) { showError("client-runtime apply 失败：" + (error && error.message ? error.message : String(error)), CLIENT_RUNTIME_SHA256.slice(0, 12), actual.slice(0, 12)); }`,
    `    }, (error) => {`,
    `      if (!disposed) showError("host.call 失败：" + (error && error.message ? error.message : String(error)), CLIENT_RUNTIME_SHA256.slice(0, 12), "无");`,
    `    });`,
    `  }`,
    `};`,
  ].join('\n') + '\n'
}

const dynHost = buildThinHostLoader()
const dynClient = buildThinClientLoader()
writeFileSync(join(dist, 'dynamic', 'host.js'), dynHost)
writeFileSync(join(dist, 'dynamic', 'client.js'), dynClient)
const hostBytes = Buffer.byteLength(dynHost)
const clientBytes = Buffer.byteLength(dynClient)
// 薄加载器硬预算：动态载荷只包含校验加载器与内嵌纯 JS SHA-256。
const THIN_LOADER_LIMIT = 16 * 1024
if (hostBytes + clientBytes > THIN_LOADER_LIMIT) {
  console.error(`dynamic 载荷超限：host ${hostBytes} + client ${clientBytes} = ${hostBytes + clientBytes}/${THIN_LOADER_LIMIT}`)
  try { rmSync(join(dist, '.src-stamp.json'), { force: true }) } catch (e) { /* 无 stamp 可删 */ }
  process.exit(1)
}
// 体积闸门必须在写 stamp 之前：否则超限构建留下的 stamp 会让下一次构建「源码未变，跳过」
// 从而绕过闸门（审查 R5-①）。stamp 在体积校验通过后统一写入。
const finalStamp = {
  ...stamp,
  jointHash,
  hostRuntimeSha256,
  clientRuntimeSha256,
}
writeFileSync(join(dist, '.src-stamp.json'), JSON.stringify(finalStamp, null, 2) + '\n')

console.log('built:', join(dist, 'host-entry.mjs'))
console.log('built:', join(dist, 'client.js'))
console.log('built:', join(dist, 'host-runtime.js'))
console.log('built:', join(dist, 'client-runtime.js'))
console.log('built:', join(dist, 'projection-core.cjs'))
console.log('built:', join(dist, 'locales'))
console.log('built:', join(dist, 'dynamic/host.js'))
console.log('dynamic host:', hostBytes, 'client:', clientBytes, 'total:', hostBytes + clientBytes, '/', THIN_LOADER_LIMIT)
console.log('jointHash:', jointHash)
console.log('stamp:', stamp.host.slice(0, 12), stamp.client.slice(0, 12))
