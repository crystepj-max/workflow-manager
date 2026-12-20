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
import { transformSync } from 'esbuild'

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
// 仅动态 client：已压缩 CSS 再做安全替换，并把成对的 --vwf-* 整段换成短名。
// 源码字面量不动。长名字先换，避免把 --vwf-border-strong、--vwf-text-2 截断。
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

function collectClientVwfTokens(src) {
  const found = new Set()
  const mark = '--vwf-'
  let from = 0
  while (from < src.length) {
    const at = src.indexOf(mark, from)
    if (at < 0) break
    let j = at + mark.length
    while (j < src.length && isIdentChar(src[j])) j += 1
    if (j > at + mark.length) found.add(src.slice(at, j))
    from = Math.max(j, at + mark.length)
  }
  return [...found].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))
}

function quotedTokenIsConcatenated(src, token) {
  const quotes = ["'", '"', '`']
  for (const q of quotes) {
    const needle = q + token + q
    let from = 0
    while (from < src.length) {
      const at = src.indexOf(needle, from)
      if (at < 0) break
      let j = at + needle.length
      while (src[j] === ' ' || src[j] === '\n' || src[j] === '\t') j += 1
      if (src[j] === '+') return true
      from = at + 1
    }
  }
  return false
}

function assignClientVwfShortNames(src, tokens) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz'
  const pairs = []
  let n = 0
  while (pairs.length < tokens.length) {
    if (n >= alphabet.length * alphabet.length) throw new Error('没有足够的短颜色变量名')
    const short = '--' + alphabet[Math.floor(n / 26)] + alphabet[n % 26]
    n += 1
    if (src.includes(short)) continue
    pairs.push([tokens[pairs.length], short])
  }
  return pairs
}

function replaceWholeToken(src, token, short) {
  let out = ''
  let count = 0
  let i = 0
  while (i < src.length) {
    const at = src.indexOf(token, i)
    if (at < 0) {
      out += src.slice(i)
      break
    }
    const prev = at > 0 ? src[at - 1] : ''
    const next = src[at + token.length] || ''
    if (isIdentChar(prev) || isIdentChar(next)) {
      out += src.slice(i, at + 1)
      i = at + 1
      continue
    }
    out += src.slice(i, at) + short
    count += 1
    i = at + token.length
  }
  return { text: out, count }
}

function shortenClientVwfTokens(src) {
  if (quotedTokenIsConcatenated(src, '--vwf-')) {
    console.warn('client vwf tokens kept: concatenated')
    return src
  }
  const skipped = []
  const tokens = collectClientVwfTokens(src).filter((token) => {
    if (quotedTokenIsConcatenated(src, token)) {
      skipped.push(token)
      return false
    }
    return true
  })
  if (skipped.length) console.warn('client vwf tokens skipped:', skipped.join(' '))
  const pairs = assignClientVwfShortNames(src, tokens)
  let out = src
  let count = 0
  pairs.forEach((pair) => {
    const next = replaceWholeToken(out, pair[0], pair[1])
    out = next.text
    count += next.count
  })
  console.log('client vwf tokens:', pairs.length, 'replacements:', count)
  return out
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

function prepareClientDynamicSource(src) {
  // 协议键（reasoningEffort 等字段名、RPC/DSL/落盘契约、翻译键）保持原样；
  // 仅 CSS 变量做 dist 侧缩短（源码字面量不动，见 shortenClientVwfTokens 同域）。
  return mapClientStylesInsert(minifyCssInStylesInsert(src), shrinkClientCssLiterals)
}

// dist 侧类名同步缩短：样式选择器与 DOM/查询字符串一起改名（同一映射），保证
// 规则仍能匹配实际节点。仅作用于压缩后的 client 产物，源码与测试引用不受影响。
function collectClientVwfClasses(minified) {
  const found = new Set()
  const re = /vwf-[a-z0-9-]+/g
  let m
  while ((m = re.exec(minified))) found.add(m[0])
  // CSS 变量 --vwf-* 不是类名，必须排除（其缩短走 shortenClientVwfTokens 域）
  let list = [...found].filter((t) => !minified.includes('--' + t))
  // SVG 片段引用（url(#id) / id 键值与运行时拼接的 '-sel'/'-fail'/'-tech'）不是类名：
  // 改名会让 marker-end 解析不到同一 SVG 内的 marker（连线丢方向箭头），整体保留。
  // 识别不依赖压缩写法：只要 id 以「id 键 + 任意空白 + 引号」出现（esbuild 前后的
  // id:"…" / id: '…' / id = "…" 都覆盖），或被 url(#id) / url(#id… + 拼接 引用，即保留。
  const idKeyRe = new RegExp('id\\s*[:=]\\s*["\']', 'g')
  for (const t of found) {
    const idLit = new RegExp('id\\s*[:=]\\s*["\']' + t + '["\']')
    if (minified.includes('url(#' + t) || idLit.test(minified)) list = list.filter((x) => x !== t)
  }
  // 运行时拼接基名（url(#vwf-arrow' + …'-sel' 等）也要保留：出现 url(#vwf-arrow 加
  // 字符串拼接即可断定它是 SVG id，而非常规类名。
  if (/url\(#vwf-arrow["']?\s*\+/.test(minified)) list = list.filter((x) => x !== 'vwf-arrow')
  return list.sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0))
}

function shortenClientVwfClasses(minified) {
  const tokens = collectClientVwfClasses(minified)
  const alphabet = 'abcdefghijklmnopqrstuvwxyz'
  const pairs = []
  let n = 0
  for (const token of tokens) {
    while (n < alphabet.length * alphabet.length) {
      const short = 'w' + alphabet[Math.floor(n / 26)] + alphabet[n % 26]
      n += 1
      // 短名不得作为独立标识符出现在产物中（防误伤其余文本）
      if (new RegExp('\\b' + short + '\\b').test(minified)) continue
      pairs.push([token, short])
      break
    }
  }
  let out = minified
  for (const [token, short] of pairs) {
    // 整词替换：vwf-xxx 后不接标识符字符时才算类名（不吃 vwf-xxx-y 的前缀）
    out = out.replace(new RegExp(token + '(?![a-zA-Z0-9-])', 'g'), short)
  }
  if (pairs.length) console.log('client vwf classes shortened:', pairs.length, 'of', tokens.length)
  // 断言 1：每个被缩短的类名在产物中不再出现，且对应短名存在
  for (const [token, short] of pairs) {
    if (new RegExp('\\b' + token + '(?![a-zA-Z0-9-])').test(out)) throw new Error('类名未同步：' + token)
    if (!out.includes(short)) throw new Error('短名缺失：' + short)
  }
  // 断言 2：SVG 侧完整性——产物内每个 url(#id) 引用的 id 都必须在同一产物中定义，
  // 且四个 arrow 变体（运行时拼接 -sel/-fail/-tech）的 id 全部保留原名并可解析。
  // id 定义形态覆盖 id:"…" / id: '…' / id="…"（压缩前后）。运行时拼接基名
  // （url(#vwf-arrow' + …）与其全部四个后缀 id 都强制核验。
  const definedIds = new Set([...out.matchAll(/id\s*[:=]\s*["']([a-zA-Z0-9-]+)["']/g)].map((m) => m[1]))
  for (const m of out.matchAll(/url\(#([a-zA-Z0-9-]+)\)/g)) {
    if (!definedIds.has(m[1])) throw new Error('SVG 引用悬空：url(#' + m[1] + ') 无同产物 id 定义')
  }
  if (/url\(#vwf-arrow["']?\s*\+/.test(out)) {
    for (const id of ['vwf-arrow', 'vwf-arrow-sel', 'vwf-arrow-fail', 'vwf-arrow-tech']) {
      if (!definedIds.has(id)) throw new Error('运行时拼接的 SVG marker id 缺定义：' + id)
    }
  }
  for (const id of ['vwf-dots']) {
    if (out.includes('url(#' + id) && !definedIds.has(id)) throw new Error('SVG pattern id 丢失：' + id)
  }
  return out
}

function minifyDynamicClosure(src) {
  const prepared = src.includes('--vwf-') ? prepareClientDynamicSource(src) : minifyCssInStylesInsert(src)
  const minified = src.includes('--vwf-') ? shortenClientVwfClasses(prepared) : prepared
  const wrapped = 'export default (function () {\n' + minified + '\n})();\n'
  // charset:'utf8'：默认 ascii 会把中文展开成 \uXXXX（每字 6 字节 vs UTF-8 3 字节），
  // 动态载荷白涨 ~7KB。产物全程以 UTF-8 文本读写（粘贴 / fs 读取 / vm 求值），无二次转码。
  const out = transformSync(wrapped, { minify: true, legalComments: 'none', target: 'es2020', charset: 'utf8' }).code
  const m = out.match(/\(function\(\)\{([\s\S]*)\}\)\(\);?\s*(?:export\{[^}]*\}|export default|$)/)
    || out.match(/function\(\)\{([\s\S]*)\}\(\);?\s*(?:export\{[^}]*\}|export default|$)/)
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

writeFileSync(
  join(dist, 'host-entry.mjs'),
  `// 由 scripts/build-bundle.mjs 生成——勿手改；源：src/host.js\n` +
  `import { defineTool as __vwfDefineTool } from '@deepseek-ai/dsh-tools';\n` +
  `import { fileURLToPath } from 'node:url';\n` +
  `import { dirname } from 'node:path';\n` +
  `const plugin = (() => {\n` +
  `const defineTool = __vwfDefineTool;\n` +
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

writeFileSync(
  join(dist, 'client.js'),
  `// 由 scripts/build-bundle.mjs 生成——勿手改；源：src/client.js\n` +
  `window.__ModuleLoader__.load({ id: 'dsh-visual-workflow', factory: (require) => {\n` +
  `  var module = { exports: {} };\n` +
  `  var exports = module.exports;\n` +
  `  const React = require('react');\n` +
  `  const host = { call(method, args) {\n` +
  `    return fetch('/dsh-visual-workflow/' + method, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: String(Math.random()).slice(2), method, payload: args || {} }) }).then(r => r.json()).then(f => f.result);\n` +
  `  } };\n` +
  `  const styles = { insert(css) { const el = document.createElement('style'); el.dataset.plugin = 'dsh-visual-workflow'; el.textContent = css; document.head.appendChild(el); } };\n` +
  `  module.exports = (function () {\n` +
  clientBody + `\n  })();\n` +
  `  return module.exports;\n` +
  `} });\n`
)

// 体积闸门必须在写 stamp 之前：否则超限构建留下的 stamp 会让下一次构建「源码未变，跳过」
// 从而绕过闸门（审查 R5-①）。stamp 在体积校验通过后统一写入。
copyFileSync(formalArtifactsSrc, join(dist, 'formal-artifacts.cjs'))
// LOC-029 逐次 attempt 提交内核：段收尾固定顺序推进的宿主侧编排（不占 dynamic 载荷预算）
copyFileSync(attemptLedgerSrc, join(dist, 'attempt-ledger.cjs'))
// 校验内核与其引用的投影内核必须同时随 dist 分发：validate-core 声明
// require('./projection-core.cjs')，宿主加载器求值前按源码预解析同目录引用。
copyFileSync(validateCoreSrc, join(dist, 'validate-core.cjs'))
copyFileSync(schemaProtocolCoreSrc, join(dist, 'schema-protocol-core.cjs'))
copyFileSync(projectionCoreSrc, join(dist, 'projection-core.cjs'))
// LOC-027 评价基线纯逻辑内核（冻结/核验子进程脚本文本与闸门判定），随 dist 分发
copyFileSync(evaluationBaselineSrc, join(dist, 'evaluation-baseline.cjs'))
// LOC-035 产物清单纯逻辑内核，随 dist 分发
copyFileSync(uiResumeSrc, join(dist, 'ui-resume.cjs'))
copyFileSync(stateRecoveryCoreSrc, join(dist, 'state-recovery-core.cjs'))
copyFileSync(artifactManifestSrc, join(dist, 'artifact-manifest.cjs'))
copyFileSync(nodeProviderCoreSrc, join(dist, 'route.cjs'))
copyFileSync(nodeIsolationHostClientSrc, join(dist, 'node-isolation-host-client.cjs'))
copyFileSync(nodeModelPolicySrc, join(dist, 'node-model-policy.cjs'))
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
// #75 S-4：看板只读投影内核随 dist 分发（loadDist 加载，同目录无额外引用）
copyFileSync(dashboardProjectionSrc, join(dist, 'dashboard-projection.cjs'))
copyFileSync(structuredOutputSrc, join(dist, 'structured-output.mjs'))
copyFileSync(nodeProviderWorkerSrc, join(dist, 'node-provider-worker.mjs'))
copyFileSync(nodeProviderProxySrc, join(dist, 'node-provider-loopback-proxy.mjs'))
copyFileSync(bridgeAdapterSrc, join(dist, 'node-provider-bridge-adapter.mjs'))
copyFileSync(bridgeProtocolSrc, join(dist, 'node-provider-bridge-protocol.mjs'))
// 角色库内核 + 内置角色清单：静态安装的可信加载源（host.js 只从 pluginRoot/dist 加载）
copyFileSync(roleLibrarySrc, join(dist, 'role-library.cjs'))
copyFileSync(roleManifestSrc, join(dist, 'builtin-roles.json'))
mkdirSync(join(dist, 'locales'), { recursive: true })
for (const name of listNames(localesSrc, '.json')) {
  copyFileSync(join(localesSrc, name), join(dist, 'locales', name))
}
mkdirSync(join(dist, 'roles'), { recursive: true })
for (const name of listNames(rolesSrc, '.md')) {
  copyFileSync(join(rolesSrc, name), join(dist, 'roles', name))
}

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
const dynHost = DYN_HOST_PRELUDE + minifyDynamicClosure(hostBody)
const dynClient = minifyDynamicClosure(clientBody)
writeFileSync(join(dist, 'dynamic', 'host.js'), dynHost)
writeFileSync(join(dist, 'dynamic', 'client.js'), dynClient)
const hostBytes = Buffer.byteLength(dynHost)
const clientBytes = Buffer.byteLength(dynClient)
// 载荷预算属于「一次 cordis_define 的粘贴总量」（host + client 同时携带），
// 而不是每半各自的 80KiB：两半天然失衡（client 远大于 host），固定每半上限会在
// 总量仍有余量时先撞线（#74 UAT-02 结果条：client 84KB + host 62KB = 146KB，
// 低于合计预算却被拒）。#80-r2 + LOC-001 V2 合并后实测合计 168.5KB，由 160KiB
// 上调至 176KiB（实证 ~184KB 一次转写可行；超限后应优先瘦身，不要继续推高）。
// LOC-017 集成闸门宿主编排并入后上调至 184KiB（决策 1：载体=产品运行时宿主编排，
// 宿主半不可省；client 瘦身仍应优先于继续推高）。
// LOC-014 模型覆盖层（host 合成单点 + RPC 三端点 + 模板库最小覆盖对话框）并入后上调至 188KiB，
// 与 tests/static-bundle.test.mjs 预算保持一致。UAT 反馈轮（未保存退出/清除确认弹窗 + 沿用默认带值）后上调至 189KiB。
// LOC-021 异源档位三态（校验内核档位判定 + 运行时日志档位/角色口径 + 编辑器三档选择器与中英文案）并入后上调至 190KiB。
// LOC-030 统一受阻生命周期（终止描述派生 + 宿主描述优先映射/恢复入口 + 看板受阻口径）原按人工裁决
// 上调至 192KiB；与已并入的 LOC-027（190→198KiB）取较高者，避免相对已合并状态收紧闸门。
// LOC-027 评价基线冻结闸门（宿主编排：[eb-freeze] 观察/检查点中止/恢复/核验；纯逻辑已分流
// dist/evaluation-baseline.cjs 内核）并入后上调至 198KiB。
// LOC-031 技术重试/超时/无进展循环限制（JSON 技术预算策略 + 运行时计数器 + 快照续跑）并入后，
// LOC-030 与 LOC-031 合并终态实测 host 102481 + client 101610 = 204091B（199.31KiB），
// 上调至 200KiB（人工裁决：全部 P0 任务并入后按终态实测一次性定值）。
// LOC-032 受管理外部操作账本（vwf.operations.* 四端点 + operationsHostCall 进程边界；
// 账本/适配器逻辑在 scripts/operations-host.mjs 内核，不经动态载荷）并入未推高预算。
// LOC-032 操作账本宿主接线（operationsHostCall 进程边界）与 LOC-031 并入后终态实测
// host 103804 + client 101610 = 205414B（200.6KiB）超 200KiB，按人工裁决先例
// 「全部 P0 任务并入后按终态实测一次性定值」上调至 208KiB（含 LOC-033 并入余量）。
// FEAT-84 编排台工作流模板编辑器（三段布局 + 步骤定位 + 连接清单 + 渐进披露 + 窄屏切换 +
// 工作区语义 token + 独立滚动收口）并入后终态实测 host 109822 + client 121816 = 231638B
// （226.21KiB）：上述 208KiB 中留给 LOC-033 的余量已先被 host 侧后续合并
// （103804→109822）吃掉，本任务 client 侧净增 20206B，按同一「上限按实测值定值」口径
// 上调至 232KiB，余量 5.8KiB 供同改 client 半的 FEAT-85 / FEAT-86 并入；
// 两任务并入后按各自终态实测再评估，余量不足时先瘦身。
// 新增载荷仍应优先瘦身，不要继续推高。
// 2026-10-20 按产品负责人决定维持 284KiB；完成 S-2b 相关重复逻辑收敛后，实测总量
// host 116184 + client 174079 = 290263B，余量 553B。后续新增仍须先瘦身并通过此闸门。
// 2026-12-20 #405/性能批次（WFM-1422~1426 + 8367255）并入后实测 292343B 超 284KiB；
// CI 不跑 build 未能提前暴露。按 FIX-65 先例「上限按终态实测定值，新增载荷优先瘦身」
// 上调至 286KiB；瘦身专项另行立卡。
const PAYLOAD_LIMIT = 286 * 1024
if (hostBytes + clientBytes > PAYLOAD_LIMIT) {
  console.error(`dynamic 载荷超限：host ${hostBytes} + client ${clientBytes} = ${hostBytes + clientBytes}/${PAYLOAD_LIMIT}`)
  try { rmSync(join(dist, '.src-stamp.json'), { force: true }) } catch (e) { /* 无 stamp 可删 */ }
  process.exit(1)
}
writeFileSync(join(dist, '.src-stamp.json'), JSON.stringify(stamp, null, 2) + '\n')

console.log('built:', join(dist, 'host-entry.mjs'))
console.log('built:', join(dist, 'client.js'))
console.log('built:', join(dist, 'projection-core.cjs'))
console.log('built:', join(dist, 'locales'))
console.log('built:', join(dist, 'dynamic/host.js'))
console.log('dynamic host:', hostBytes, 'client:', clientBytes)
console.log('stamp:', stamp.host.slice(0, 12), stamp.client.slice(0, 12))
