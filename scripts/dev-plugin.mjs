#!/usr/bin/env node
// 开发 DSH 单实例管理（约定 §决策六：唯一实例 + 固定端口 + 任务命名隔离）。
//
// 与 #185 时代的区别：不再为每个 Run 分配独占 Home。开发 DSH 只有一个、端口固定；
// 任务之间靠「插件注册名带任务命名空间」+「同一时刻只允许一个任务激活插件」隔离。
//
// 命令：
//   status [--task <命名空间>]      查看固定地址、运行状态、当前激活任务与插件注册名
//   start  --task <命名空间>        确保开发 DSH 在固定端口上运行，并把本任务登记为当前激活任务
//                                  （若上一个任务仍激活 → 重启开发环境清空其动态插件并提示）
//   stop   --task <命名空间> [--unresolved <原因>]   登记本任务插件「已停用注销」（收口回收的前置）
//   stop   --all                   停止开发 DSH 进程
//
// 命名空间 = run_id（与分支 dev-<run_id>、工作树、产物目录同源，由 workspace-paths.mjs 出口）。
// 裸名（无命名空间前缀）在结构上被禁止：见 pluginNamespaceFor。

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  DEV_DSH_PORT, pluginNamespaceFor, pluginNameFor,
  readActiveTask, writeActiveTask, releaseFor,
} from './workspace-paths.mjs'
import { computeJointHash } from './vwf-build-stamp.mjs'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const pluginRoot = join(repoRoot, 'packages', 'dsh-visual-workflow')
const defaultDevHome = join(homedir(), '.dsh-workflow-dev')
const defaultProductHome = join(homedir(), '.dsh')
const devHome = resolve(process.env.VWF_DEV_DSH_HOME || defaultDevHome)
const configuredHome = process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : null
const productHome = resolve(process.env.VWF_PRODUCT_DSH_HOME || defaultProductHome)
const dshBin = process.env.VWF_DEV_DSH_BIN || 'dsh'
const lsofBin = process.env.VWF_DEV_LSOF_BIN || (existsSync('/usr/sbin/lsof') ? '/usr/sbin/lsof' : 'lsof')
const runsDir = resolve(process.env.VWF_RUNS_DIR || join(repoRoot, '.agent-runs'))
const webProfile = join(devHome, 'profiles', 'web')
const profilePackage = join(webProfile, 'package.json')
const pidFile = join(devHome, '.vwf-dev-dsh.pid')

/** 开发 DSH 固定端口（实例唯一 ⇒ 端口不漂移）。测试可用 VWF_DEV_DSH_PORT 改道。 */
function devPort() {
  const raw = process.env.VWF_DEV_DSH_PORT
  if (raw === undefined || raw === '') return DEV_DSH_PORT
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0 || n > 65535) fail(`非法 VWF_DEV_DSH_PORT: ${raw}`)
  return n
}

function comparisonPath(path) {
  return existsSync(path) ? realpathSync(path) : path
}

function fail(message) {
  console.error(`❌ ${message}`)
  process.exit(1)
}

function readJson(path) {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    fail(`无法读取 ${path}：${error.message}`)
  }
}

function hasFormalBundle(pkg) {
  if (!pkg) return false
  const dependencies = {
    ...pkg.dependencies,
    ...pkg.devDependencies,
    ...pkg.optionalDependencies,
  }
  return Object.entries(dependencies).some(
    ([name, source]) =>
      name === 'dsh-visual-workflow' ||
      String(source).includes('/dsh-visual-workflow'),
  )
}

/**
 * 读取各 Run 登记的插件命名空间（决策六后 run.json.env_resources 的新语义）。
 * 只用于提示与唯一性推导，不改变任何默认；run.json 损坏不阻断开发状态检查。
 */
export function registeredTaskNamespaces(root = runsDir) {
  if (!existsSync(root)) return []
  const out = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const runPath = join(root, entry.name, 'run.json')
    if (!existsSync(runPath)) continue
    try {
      const run = JSON.parse(readFileSync(runPath, 'utf8'))
      const ns = run?.env_resources?.plugin_namespace
      if (ns) out.push({ run_id: run.run_id || entry.name, plugin_namespace: ns })
    } catch {
      // 提示性扫描：忽略不可解析的 run.json
    }
  }
  return out
}

function readPid() {
  if (!existsSync(pidFile)) return null
  try {
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

/** 登记「这个实例属于本开发 Home」——发现接管与 spawn 后都要写，收口停机依赖它。 */
function writePidFile(pid) {
  mkdirSync(devHome, { recursive: true })
  writeFileSync(pidFile, `${pid}\n`)
}

function isRunning(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

const DEFAULT_WIN_PATHEXT = ['.com', '.exe', '.bat', '.cmd']
const NODE_BIN_NAME_RE = /^node(?:[\d.-]*)(?:\.(?:exe|com))?$/i
const NON_DIRECT_SCRIPT_EXT_RE = /\.(?:cmd|bat|ps1|vbs|vbe|js|jse|mjs|cjs|wsf|wsh|msc)$/i
const SAFE_NODE_FLAG_RE = /^--?[A-Za-z0-9][A-Za-z0-9_.-]*(?:=[A-Za-z0-9_.,:/+-]+)?$/

function isExistingFile(filePath) {
  if (!filePath) return false
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function getEnvValue(env, name) {
  if (!env) return undefined
  const target = name.toLowerCase()
  let found
  let hasMatch = false
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === target) {
      found = env[key]
      hasMatch = true
    }
  }
  return hasMatch ? found : env[name]
}

function hasNoDefaultCurrentDirectoryInExePath(env = process.env) {
  return getEnvValue(env, 'NoDefaultCurrentDirectoryInExePath') !== undefined
}

function readWindowsPathExts(env = process.env) {
  const raw = getEnvValue(env, 'PATHEXT')
  const list = String(raw || '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => /^\.[a-z0-9]+$/i.test(ext))
  return list.length > 0 ? [...new Set(list)] : DEFAULT_WIN_PATHEXT
}

function readWindowsPathDirs(env = process.env) {
  const raw = getEnvValue(env, 'PATH')
  if (!raw) return []
  return String(raw)
    .split(';')
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean)
}

function candidateWithExt(base, ext) {
  const lower = base + ext
  if (isExistingFile(lower)) return lower
  if (process.platform !== 'win32') {
    const upper = base + ext.toUpperCase()
    if (upper !== lower && isExistingFile(upper)) return upper
  }
  return null
}

/**
 * 严格按从左到右解析 Windows PATH 中的单个目录项：
 * - 完整绝对路径（`C:\...`、`C:/...`、有效 UNC `\\server\share...`，以及非 Windows 宿主机测试用的 POSIX `/...`）→ 直接使用；
 * - 盘符相对（`C:runtime`）或根相对（`\runtime`、`\\onlyhost`、Windows 上的 `/runtime`）→ 视为不可安全等价（ambiguous），
 *   必须 fail closed，绝不跳过继续查后续条目；
 * - 普通相对目录（`runtime`、`.\runtime`、`.` 等）→ 未提供 `cwd` 时 fail closed；提供 `cwd` 时锚定到子进程 `cwd`。
 */
function resolveWindowsPathDirEntry(entry, cwd) {
  if (/^[A-Za-z]:[\\/]/.test(entry)) return { status: 'ok', dir: entry }
  if (/^\\\\[^\\/]+[\\/][^\\/]+/.test(entry)) return { status: 'ok', dir: entry }
  if (process.platform !== 'win32' && entry.startsWith('/')) return { status: 'ok', dir: entry }
  if (/^[A-Za-z]:/.test(entry) || /^[\\/]/.test(entry)) return { status: 'ambiguous', dir: null }
  if (!cwd) return { status: 'ambiguous', dir: null }
  const anchored =
    process.platform === 'win32'
      ? win32.resolve(cwd, entry)
      : resolve(cwd, entry.replace(/\\/g, '/'))
  return { status: 'ok', dir: anchored }
}

function findFirstBareWindowsMatch(raw, dirs, exts, hasExplicitExt, { cwd } = {}) {
  const lowerRaw = raw.toLowerCase()
  for (const dirEntry of dirs) {
    const resolvedDir = resolveWindowsPathDirEntry(dirEntry, cwd)
    if (resolvedDir.status !== 'ok') return { status: 'ambiguous', path: null }
    const dir = resolvedDir.dir
    if (hasExplicitExt) {
      const candidate = join(dir, raw)
      if (isExistingFile(candidate)) return { status: 'hit', path: candidate }
      if (process.platform !== 'win32') {
        const lowerCandidate = join(dir, lowerRaw)
        if (lowerCandidate !== candidate && isExistingFile(lowerCandidate)) {
          return { status: 'hit', path: lowerCandidate }
        }
      }
    } else {
      for (const ext of exts) {
        const hit = candidateWithExt(join(dir, raw), ext)
        if (hit) return { status: 'hit', path: hit }
      }
    }
  }
  return { status: 'miss', path: null }
}

/**
 * 按 Windows PATHEXT / cwd / PATH 语义解析可执行命令：
 * - 无 PATHEXT 后缀时，即便同名无扩展文件（如 npm 同目录生成的 POSIX `dsh` shell 脚本）存在，
 *   仍优先按 PATHEXT 顺序匹配真实文件（跳过目录），避免误命中 POSIX 脚本绕过 `.cmd`；
 * - 裸名查找时，若未设置 `NoDefaultCurrentDirectoryInExePath` 且提供 `cwd`，按 `[cwd, ...PATH]` 顺序搜索，
 *   若已设置 `NoDefaultCurrentDirectoryInExePath`（存在即生效，无论值是否为空）则跳过 `cwd` 仅搜 `PATH`；
 * - `PATH` 中的相对目录严格按子进程 `cwd` 锚定，遇到缺 `cwd` 或盘符相对/根相对条目时立即停止不跳过。
 */
export function resolveWindowsCommand(command, { env = process.env, cwd } = {}) {
  const raw = String(command ?? '')
  if (!raw) return raw
  const exts = readWindowsPathExts(env)
  const lowerRaw = raw.toLowerCase()
  const hasPathExt = exts.some((ext) => lowerRaw.endsWith(ext))

  if (/[\\/]/.test(raw)) {
    const base = cwd && !isAbsolute(raw) ? resolve(cwd, raw) : raw
    if (hasPathExt) return base
    for (const ext of exts) {
      const hit = candidateWithExt(base, ext)
      if (hit) return hit
    }
    return base
  }

  const pathDirs = readWindowsPathDirs(env)
  const dirs = cwd && !hasNoDefaultCurrentDirectoryInExePath(env) ? [cwd, ...pathDirs] : pathDirs
  const match = findFirstBareWindowsMatch(raw, dirs, exts, hasPathExt, { cwd })
  return match.status === 'hit' ? match.path : raw
}

function tokenizeBatchArgs(input) {
  const tokens = []
  let current = ''
  let inQuotes = false
  let tokenStarted = false

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (inQuotes) {
      if (ch === '"') {
        inQuotes = false
      } else {
        current += ch
      }
      continue
    }
    if (ch === '"') {
      inQuotes = true
      tokenStarted = true
      continue
    }
    if (/\s/.test(ch)) {
      if (tokenStarted) {
        tokens.push(current)
        current = ''
        tokenStarted = false
      }
      continue
    }
    if (/[&|<>^()]/.test(ch)) return null
    current += ch
    tokenStarted = true
  }
  if (inQuotes) return null
  if (tokenStarted) tokens.push(current)
  return tokens
}

function expandShimPath(rawPath, shimDir) {
  if (!rawPath) return null
  const dp0Match = rawPath.match(/^%(?:~dp0|dp0%)(?:[\\/]+)?(.*)$/i)
  if (dp0Match) {
    const rest = dp0Match[1]
    if (/[%!]/.test(rest)) return null
    const normalizedRest = process.platform === 'win32' ? rest : rest.replace(/\\/g, '/')
    return resolve(shimDir, normalizedRest)
  }
  if (/[%!]/.test(rawPath)) return null
  const normalized =
    process.platform === 'win32'
      ? rawPath
      : rawPath.startsWith('/')
        ? rawPath
        : rawPath.replace(/\\/g, '/')
  return resolve(shimDir, normalized)
}

/**
 * 精确模拟 Windows `cmd.exe` 的 `set PATHEXT=%PATHEXT:;.JS;=;%`：
 * 大小写不敏感地把 `;.JS;` 替换为 `;`；未命中或原 env 未定义 `PATHEXT` 时原样返回。
 */
function applyPathextJsStrip(env) {
  const raw = getEnvValue(env, 'PATHEXT')
  if (raw === undefined || raw === null) return env
  const rawStr = String(raw)
  const stripped = rawStr.replace(/;\.js;/gi, ';')
  if (stripped === rawStr) return env
  const next = { ...env }
  let preservedKey = 'PATHEXT'
  for (const key of Object.keys(next)) {
    if (key.toLowerCase() === 'pathext') {
      preservedKey = key
      delete next[key]
    }
  }
  next[preservedKey] = stripped
  return next
}

/**
 * 严格按 Windows `cmd.exe` 的 `NeedCurrentDirectoryForExePath` 规则解析裸 `node`：
 * - 未设 `NoDefaultCurrentDirectoryInExePath` 且未提供 `cwd` 时无法证明等价 → 返回 `null`（fail closed）；
 * - 未设 `NoDefaultCurrentDirectoryInExePath` 且提供 `cwd` 时按 `[cwd, ...PATH]` 搜索；
 * - 已设 `NoDefaultCurrentDirectoryInExePath`（存在即生效）时跳过 `cwd` 仅搜 `PATH`；
 * - 每个目录按当前有效 `PATHEXT` 顺序命中**第一个存在文件即停**：仅当该首命中为 `.exe`/`.com` 时返回，
 *   若首命中为 `.cmd`/`.bat`/`.js` 等非直接可执行文件则返回 `null`（回退 `cmd.exe`，绝不跳过）。
 */
function resolveNodeFromCwdAndPath(rawProg, { env = process.env, cwd } = {}) {
  if (!/^node(?:\.(?:exe|com))?$/i.test(rawProg)) return null
  const pathDirs = readWindowsPathDirs(env)
  const hasNoDefaultCwd = hasNoDefaultCurrentDirectoryInExePath(env)
  if (!hasNoDefaultCwd && !cwd) return null
  const dirs = hasNoDefaultCwd ? pathDirs : [cwd, ...pathDirs]
  const exts = readWindowsPathExts(env)
  const hasExplicitExt = /\.(?:exe|com)$/i.test(rawProg)
  const match = findFirstBareWindowsMatch(rawProg, dirs, exts, hasExplicitExt, { cwd })
  if (match.status !== 'hit') return null
  if (!/\.(?:exe|com)$/i.test(match.path)) return null
  return isExistingFile(match.path) ? match.path : null
}

function resolveExplicitNodeProg(rawProg, shimDir, { env = process.env, cwd } = {}) {
  if (/^node(?:\.(?:exe|com))?$/i.test(rawProg)) {
    return resolveNodeFromCwdAndPath(rawProg, { env, cwd })
  }
  if (!/[\\/]|%(?:~dp0|dp0%)/i.test(rawProg)) return null
  const expanded = expandShimPath(rawProg, shimDir)
  if (!expanded) return null
  const resolved = resolveWindowsCommand(expanded, { env })
  if (!isExistingFile(resolved)) return null
  if (NON_DIRECT_SCRIPT_EXT_RE.test(resolved)) return null
  const baseName = resolved.split(/[\\/]/).pop() || ''
  return NODE_BIN_NAME_RE.test(baseName) ? resolved : null
}

function parseFlagsAndTarget(tokens, shimDir) {
  if (!tokens || tokens.length === 0) return null
  const rawTarget = tokens[tokens.length - 1]
  const nodeFlags = tokens.slice(0, -1)
  if (!nodeFlags.every((flag) => SAFE_NODE_FLAG_RE.test(flag))) return null
  const entryPath = expandShimPath(rawTarget, shimDir)
  if (!entryPath || !isExistingFile(entryPath)) return null
  return { nodeFlags, entryPath }
}

function parseSetAssignment(line) {
  const m = line.match(/^@?set\s+(?:"([^"=]+)=([^"]*)"|([A-Za-z0-9_]+)=([^&|<>^()]*))$/i)
  if (!m) return null
  return { name: (m[1] ?? m[3]).trim(), value: (m[2] ?? m[4]).trim() }
}

function isPathextJsStrip(line) {
  return /^@?set\s+"?pathext=%pathext:;\.js;=;%"?$/i.test(line)
}

function parseNpmCmdShim(lines, shimDir, { env = process.env, cwd } = {}) {
  const headerPatterns = [
    /^@?echo\s+off$/i,
    /^@?goto\s+start$/i,
    /^:find_dp0$/i,
    /^@?set\s+(?:"dp0=%~dp0"|dp0=%~dp0)$/i,
    /^@?exit\s+\/b$/i,
    /^:start$/i,
    /^@?setlocal$/i,
    /^@?call\s+:find_dp0$/i,
  ]
  if (
    lines.length >= headerPatterns.length + 2 &&
    headerPatterns.every((re, idx) => re.test(lines[idx]))
  ) {
    const execLine = lines[lines.length - 1]
    // 兼容 cmd-shim@8.x（endLocal 后直接 "%_prog%"）与 cmd-shim@9.0.2（endLocal 后先精确执行
    // `set PATHEXT=%PATHEXT:;.JS;=;%` 再执行 "%_prog%"）；拒绝任意其他 SET/命令。
    const execMatch = execLine.match(
      /^endlocal\s*&\s*goto\s+#_undefined_#\s+2>nul\s*\|\|\s*title\s+%comspec%\s*&\s*(?:(set\s+"?pathext=%pathext:;\.js;=;%"?)\s*&\s*)?"%_prog%"\s+(.+)\s+%\*$/i,
    )
    if (!execMatch) return null
    const stripsPathextAfterEndlocal = Boolean(execMatch[1])
    const tokens = tokenizeBatchArgs(execMatch[2])
    const parsedTarget = parseFlagsAndTarget(tokens, shimDir)
    if (!parsedTarget) return null

    // cmd-shim@9.0.2 的 `set PATHEXT=%PATHEXT:;.JS;=;%` 在 endLocal 之后执行，
    // 同时作用于裸 `node` 查找与子进程继承环境；cmd-shim@8.x 的 SET PATHEXT 在 SETLOCAL 内，
    // endLocal 已恢复调用方 PATHEXT，故按调用方原 PATHEXT 查找且不改动子进程环境。
    const effectiveEnv = stripsPathextAfterEndlocal ? applyPathextJsStrip(env) : env
    const childEnv = effectiveEnv !== env ? effectiveEnv : undefined

    const middle = lines.slice(headerPatterns.length, -1)
    let runtime = null

    if (/^@?if\s+exist\s+"%(?:~dp0|dp0%)[\\/]node\.exe"\s*\($/i.test(middle[0] || '')) {
      const elseIdx = middle.findIndex((l) => /^\)\s*else\s*\($/i.test(l))
      if (elseIdx < 2 || middle[middle.length - 1] !== ')') return null
      const ifBody = middle.slice(1, elseIdx)
      const elseBody = middle.slice(elseIdx + 1, -1)
      if (ifBody.length !== 1) return null
      const ifSet = parseSetAssignment(ifBody[0])
      if (!ifSet || ifSet.name.toLowerCase() !== '_prog' || !/^%(?:~dp0|dp0%)[\\/]node\.exe$/i.test(ifSet.value)) {
        return null
      }
      const elseNonPathext = elseBody.filter((l) => !isPathextJsStrip(l))
      if (elseNonPathext.length !== 1) return null
      const elseSet = parseSetAssignment(elseNonPathext[0])
      if (!elseSet || elseSet.name.toLowerCase() !== '_prog') return null

      const siblingNode = join(shimDir, 'node.exe')
      runtime = isExistingFile(siblingNode)
        ? siblingNode
        : resolveExplicitNodeProg(elseSet.value, shimDir, { env: effectiveEnv, cwd })
    } else {
      const nonPathext = middle.filter((l) => !isPathextJsStrip(l))
      if (nonPathext.length !== 1) return null
      const progSet = parseSetAssignment(nonPathext[0])
      if (!progSet || progSet.name.toLowerCase() !== '_prog') return null
      runtime = resolveExplicitNodeProg(progSet.value, shimDir, { env: effectiveEnv, cwd })
    }

    if (!runtime) return null
    return {
      command: runtime,
      args: [...parsedTarget.nodeFlags, parsedTarget.entryPath],
      ...(childEnv ? { env: childEnv } : {}),
    }
  }

  if (
    /^@?if\s+exist\s+"%~dp0[\\/]node\.exe"\s*\($/i.test(lines[0] || '') &&
    lines[lines.length - 1] === ')'
  ) {
    const elseIdx = lines.findIndex((l) => /^\)\s*else\s*\($/i.test(l))
    if (elseIdx < 2) return null
    const ifBody = lines.slice(1, elseIdx)
    const elseBody = lines.slice(elseIdx + 1, -1)
    if (ifBody.length !== 1) return null
    const ifMatch = ifBody[0].match(/^@?"%~dp0[\\/]node\.exe"\s+(.+)\s+%\*$/i)
    if (!ifMatch) return null
    const elseStripsPathext = elseBody.some((l) => isPathextJsStrip(l))
    const elseLaunchLines = elseBody.filter(
      (l) => !/^@?setlocal$/i.test(l) && !isPathextJsStrip(l),
    )
    if (elseLaunchLines.length !== 1) return null
    const elseMatch = elseLaunchLines[0].match(/^@?(node(?:\.exe)?)\s+(.+)\s+%\*$/i)
    if (!elseMatch) return null

    const ifParsed = parseFlagsAndTarget(tokenizeBatchArgs(ifMatch[1]), shimDir)
    const elseParsed = parseFlagsAndTarget(tokenizeBatchArgs(elseMatch[2]), shimDir)
    if (!ifParsed || !elseParsed) return null
    if (
      ifParsed.entryPath !== elseParsed.entryPath ||
      ifParsed.nodeFlags.join('\0') !== elseParsed.nodeFlags.join('\0')
    ) {
      return null
    }

    const siblingNode = join(shimDir, 'node.exe')
    if (isExistingFile(siblingNode)) {
      return { command: siblingNode, args: [...ifParsed.nodeFlags, ifParsed.entryPath] }
    }
    const effectiveEnv = elseStripsPathext ? applyPathextJsStrip(env) : env
    const childEnv = effectiveEnv !== env ? effectiveEnv : undefined
    const runtime = resolveNodeFromCwdAndPath(elseMatch[1], { env: effectiveEnv, cwd })
    if (!runtime) return null
    return {
      command: runtime,
      args: [...ifParsed.nodeFlags, ifParsed.entryPath],
      ...(childEnv ? { env: childEnv } : {}),
    }
  }

  return null
}

function parseMinimalNodeCmdShim(lines, shimDir, { env = process.env, cwd } = {}) {
  let launchLine = null
  let sawEndlocal = false
  for (const line of lines) {
    if (/^@?echo\s+off$/i.test(line)) {
      if (launchLine) return null
      continue
    }
    if (/^@?setlocal$/i.test(line)) {
      if (launchLine) return null
      continue
    }
    if (/^@?endlocal$/i.test(line)) {
      if (!launchLine || sawEndlocal) return null
      sawEndlocal = true
      continue
    }
    if (launchLine || sawEndlocal) return null
    launchLine = line
  }
  if (!launchLine) return null
  const launchMatch = launchLine.replace(/^@/, '').match(/^(.+)\s+%\*$/)
  if (!launchMatch) return null
  const tokens = tokenizeBatchArgs(launchMatch[1])
  if (!tokens || tokens.length < 2) return null
  const [rawProg, ...restTokens] = tokens
  const parsedTarget = parseFlagsAndTarget(restTokens, shimDir)
  if (!parsedTarget) return null
  const runtime = resolveExplicitNodeProg(rawProg, shimDir, { env, cwd })
  if (!runtime) return null
  return { command: runtime, args: [...parsedTarget.nodeFlags, parsedTarget.entryPath] }
}

/**
 * 解析严格保持启动语义的 Windows npm / 极简 Node `.cmd` 垫片，返回 `{ command, args, env? }`：
 * - 严格保持运行时选择顺序（`<shimDir>\node.exe` → `[cwd?, ...env.PATH]` 中的 `node`，绝不静默代换调用方 `process.execPath`）；
 * - 含自定义 `SET`/目录切换/多命令/重定向、未传 `cwd` 且未设 `NoDefaultCurrentDirectoryInExePath`、
 *   或运行时不可解析时返回 `null`，交由带完整引用的 `cmd.exe` 执行以保留原批处理语义。
 */
export function resolveWindowsNodeShim(cmdPath, { env = process.env, cwd } = {}) {
  if (!isExistingFile(cmdPath)) return null
  let text
  try {
    text = readFileSync(cmdPath, 'utf8')
  } catch {
    return null
  }
  const lines = text
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^rem(?:\s|$)/i.test(line) && !line.startsWith('::'))
  if (lines.length === 0) return null
  const shimDir = dirname(resolve(cmdPath))
  return (
    parseNpmCmdShim(lines, shimDir, { env, cwd }) ||
    parseMinimalNodeCmdShim(lines, shimDir, { env, cwd })
  )
}

/**
 * Windows 批处理执行边界：
 * 1. 能严格保持语义解包的 Node `.cmd/.bat` 垫片 → 直接启动解析出的真实 Node 可执行文件（`child.pid` 即真实 DSH 进程）；
 * 2. 其他 `.cmd/.bat` → 显式经 `cmd.exe /d /s /c` + `windowsVerbatimArguments` 正确引用路径与参数，
 *    禁止裸传 `shell: true` 导致含空格路径被拆断。
 */
export function prepareSpawn(
  command,
  args,
  { platform = process.platform, env = process.env, cwd } = {},
) {
  if (platform !== 'win32') return { command, args, options: {} }
  const raw = String(command ?? '')
  const bareWithoutCwd =
    raw && !/[\\/]/.test(raw) && !hasNoDefaultCurrentDirectoryInExePath(env) && !cwd
  const resolved = resolveWindowsCommand(raw, { env, cwd })
  if (/\.(cmd|bat)$/i.test(resolved)) {
    if (!bareWithoutCwd) {
      const shim = resolveWindowsNodeShim(resolved, { env, cwd })
      if (shim) {
        return {
          command: shim.command,
          args: [...shim.args, ...args],
          options: shim.env ? { env: shim.env } : {},
        }
      }
    }
    const quoteWin = (s) => '"' + String(s).replace(/"/g, '""') + '"'
    const targetForCmd = bareWithoutCwd ? raw : resolved
    const cmdLine = '"' + [quoteWin(targetForCmd), ...args.map(quoteWin)].join(' ') + '"'
    return {
      command: getEnvValue(env, 'ComSpec') || 'cmd.exe',
      args: ['/d', '/s', '/c', cmdLine],
      options: { windowsVerbatimArguments: true },
    }
  }
  return { command: resolved, args, options: {} }
}

function terminateProcess(pid, signal = 'SIGTERM') {
  if (process.platform === 'win32') {
    const tk = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
    if (!tk.error && tk.status === 0) return
    try { process.kill(pid, signal) } catch { /* 已退出 */ }
    return
  }
  try {
    process.kill(-pid, signal)
  } catch {
    try { process.kill(pid, signal) } catch { /* 已退出 */ }
  }
}

function inspect(command, args) {
  const cwd = process.cwd()
  const env = process.env
  const spec = prepareSpawn(command, args, { env, cwd })
  const result = spawnSync(spec.command, spec.args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    ...spec.options,
  })
  if (result.error || result.status !== 0) return null
  return result.stdout
}

function processNames(pid) {
  const output = inspect(lsofBin, ['-nP', '-p', String(pid), '-Fn'])
  if (output === null) return null
  return output
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => line.startsWith('n'))
    .map((line) => line.slice(1))
}

function listeningProcesses() {
  const output = inspect(lsofBin, ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn'])
  if (output === null) return null
  const processes = []
  let current = null
  for (const line of output.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('p')) {
      current = { pid: Number(line.slice(1)), command: '', names: [] }
      processes.push(current)
    } else if (current && line.startsWith('c')) {
      current.command = line.slice(1)
    } else if (current && line.startsWith('n')) {
      current.names.push(line.slice(1))
    }
  }
  return processes
}

function loopbackUrls(names) {
  return names.flatMap((name) => {
    const match = name.match(/^(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)$/)
    return match ? [`http://127.0.0.1:${match[1]}/`] : []
  })
}

/** 占用指定端口的进程（支撑「端口被占用即报错，不自动改端口」）。 */
export function portOccupants(port, procs = listeningProcesses()) {
  if (procs === null) return null
  return procs
    .filter((p) => p.names.some((n) => n.endsWith(`:${port}`)))
    .map((p) => ({ pid: p.pid, command: p.command }))
}

function discoverDevDsh() {
  const candidates = listeningProcesses()
  if (candidates === null) return { available: false, matches: [] }
  const home = comparisonPath(devHome)
  const profileMarkers = [
    join(home, 'profiles', 'web', 'cordis.yml'),
    join(home, 'profiles', 'web', 'package.json'),
  ]
  const matches = []
  for (const candidate of candidates) {
    if (candidate.command !== 'node' || !isRunning(candidate.pid)) continue
    const names = processNames(candidate.pid)
    if (names === null) {
      return { available: false, matches: [] }
    }
    const belongsToHome = profileMarkers.every((marker) =>
      names.some((name) => name === marker || name.startsWith(`${marker} `)),
    )
    const urls = loopbackUrls(candidate.names)
    if (belongsToHome && urls.length > 0) {
      matches.push({ pid: candidate.pid, urls })
    }
  }
  return { available: true, matches }
}

function sourceVersion() {
  const stampPath = join(pluginRoot, 'dist', '.src-stamp.json')
  if (!existsSync(stampPath)) {
    fail('缺少 dist/.src-stamp.json：请先重建产物（npm run dev:plugin 会自动构建）')
  }
  let stamp
  try {
    stamp = JSON.parse(readFileSync(stampPath, 'utf8'))
  } catch (error) {
    fail(`dist/.src-stamp.json 无法解析：${error.message}；请重新构建产物`)
  }
  if (typeof stamp.jointHash !== 'string' || !/^[0-9a-f]{12}$/.test(stamp.jointHash)) {
    fail('dist/.src-stamp.json 缺少合法的 jointHash：请重新构建产物')
  }
  const expected = computeJointHash(stamp)
  if (expected !== stamp.jointHash) {
    fail(`dist 联合哈希已过期或与源码清单不一致（expected ${expected} / actual ${stamp.jointHash}）：请重新构建产物`)
  }
  // 动态薄加载器内嵌的 EXPECTED_JOINT_HASH 必须与当前产物一致，否则 cordis 版本标识会错配。
  for (const rel of ['dist/dynamic/host.js', 'dist/dynamic/client.js']) {
    const file = join(pluginRoot, rel)
    if (!existsSync(file) || !readFileSync(file, 'utf8').includes(stamp.jointHash)) {
      fail(`${rel} 未内嵌当前 jointHash（${stamp.jointHash}）：请重新构建产物`)
    }
  }
  return `vwf-${stamp.jointHash}`
}

function argValue(argv, name) {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

/**
 * 解析任务命名空间：显式 --task > VWF_TASK_NAMESPACE > .agent-runs 下唯一登记的 Run。
 * 三者都不可得时报错——**不接受裸名**（插件注册名必须带任务命名空间前缀）。
 */
export function resolveTaskNamespace({ explicit, env = {}, registered = [] } = {}) {
  const raw = explicit || env.VWF_TASK_NAMESPACE
  if (raw) return pluginNamespaceFor(raw)
  const unique = [...new Set(registered.map((r) => r.plugin_namespace))]
  if (unique.length === 1) return pluginNamespaceFor(unique[0])
  if (unique.length === 0) {
    throw new Error(
      '未提供任务命名空间，且 .agent-runs/ 下没有登记过任何 Run。' +
        '插件注册名禁止裸名：请显式传 --task <命名空间>（= run_id），或先执行 cwf-run-init.mjs。',
    )
  }
  throw new Error(
    `.agent-runs/ 下有多个 Run（${unique.join('、')}），无法推断当前任务。` +
      '请显式传 --task <命名空间>，避免插件注册名张冠李戴。',
  )
}

function printSyncGuide(namespace, pluginName) {
  const ns = namespace ?? '<命名空间>'
  const name = pluginName ?? '<命名空间>-vwf-<哈希>'
  console.log(`
下一步：
1. 启动或保持开发 DSH：npm run dev:plugin -- start --task ${ns}
2. 在该 DSH 会话中进入 Cordis 动态插件开发能力。
3. 用 cordis_define 定义 ${name}；同一次定义的 code 必须同时包含双端薄加载器（不要粘 src/，也不要粘 dist/host-runtime.js 或 dist/client-runtime.js）：
   - host：packages/dsh-visual-workflow/dist/dynamic/host.js
   - client：packages/dsh-visual-workflow/dist/dynamic/client.js
   两个薄加载器内嵌当前 jointHash 与运行时 SHA-256，激活后从 dist/host-runtime.js / dist/client-runtime.js 读取并校验；
   任何文件或返回体被篡改都会拒载，host 不注册业务 RPC，client 在设置页显示红框错误卡片。
4. 用 cordis_run 将这个完整 Package 作为一次更新激活；不得单独更新任一半。
5. 用 cordis_inspect_self 核对当前 Package 为 ${name}，再查看界面或宿主行为。
6. 下次修改后重新运行 npm run dev:plugin 重建并核对新的联合版本，重复步骤 3–5（薄加载器内嵌哈希会随重建更新）。
7. 结束开发态时：先 cordis_stop、再 cordis_undefine，然后
   npm run dev:plugin -- stop --task ${ns}    # 登记「已停用注销」，收口回收据此放行

纪律：同一时刻只允许一个任务激活插件；注册名必须带任务命名空间前缀（禁止裸名）。
开发 DSH 重启后动态插件消失属于正常行为。不要在产品 DSH 中执行以上同步。`)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/**
 * 停掉开发 DSH 并确认其真正退出。
 * 必须用**异步**轮询：同步忙等（Atomics.wait）会阻塞事件循环，导致子进程退出后无法被
 * 回收（僵尸态），`kill(pid,0)` 仍返回成功 → 误判为「未退出」。
 */
async function stopDevDsh({ signal = 'SIGTERM', waitMs = 5000 } = {}) {
  const target = readPid()
  if (!target || !isRunning(target)) {
    return { stopped: false, pid: target, reason: target ? 'pid 已不存活' : '无 pid 登记' }
  }
  terminateProcess(target, signal)
  const deadline = Date.now() + waitMs
  while (isRunning(target) && Date.now() < deadline) {
    await sleep(50)
  }
  const stopped = !isRunning(target)
  if (stopped && readPid() === target) rmSync(pidFile, { force: true })
  return { stopped, pid: target }
}

function spawnDevDsh(port) {
  mkdirSync(devHome, { recursive: true })
  const env = { ...process.env, DSH_HOME: devHome }
  const spec = prepareSpawn(dshBin, ['web', '--port', String(port)], { env, cwd: repoRoot })
  const child = spawn(spec.command, spec.args, {
    cwd: repoRoot,
    env,
    stdio: 'inherit',
    detached: true,
    windowsHide: true,
    ...spec.options,
  })
  if (!Number.isSafeInteger(child.pid)) {
    fail('开发 DSH 进程未能创建。')
  }
  try {
    writePidFile(child.pid)
  } catch (error) {
    terminateProcess(child.pid, 'SIGTERM')
    fail(`无法记录开发 DSH PID：${error.message}；已终止本次启动。`)
  }
  return child
}

/** 本进程启动了子进程时才挂载信号转发（沿用既有交互：start 会保持前台）。 */
function attachToChild(child) {
  let shuttingDown = false
  const forwardSignal = (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    terminateProcess(child.pid, signal)
  }
  const onSigint = () => forwardSignal('SIGINT')
  const onSigterm = () => forwardSignal('SIGTERM')
  process.once('SIGINT', onSigint)
  process.once('SIGTERM', onSigterm)

  const cleanup = () => {
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
    if (readPid() === child.pid) rmSync(pidFile, { force: true })
  }
  child.once('error', (error) => {
    cleanup()
    fail(`开发 DSH 启动失败：${error.message}`)
  })
  child.once('exit', (code, signal) => {
    cleanup()
    if (signal) {
      console.error(`开发 DSH 被信号 ${signal} 终止。`)
      process.exit(1)
    }
    process.exit(code ?? 1)
  })
}

/** 重建开发态动态产物（内核只信插件 dist，不向开发 Home 复制）。status 也会重建，沿用既有行为。 */
function syncDevKernelAssets() {
  const build = join(pluginRoot, 'scripts', 'build-bundle.mjs')
  const result = spawnSync(process.execPath, [build], { cwd: pluginRoot, stdio: 'inherit' })
  if (result.status !== 0) fail('插件构建失败：请先修复 packages/dsh-visual-workflow 后重试')
}

async function main() {
  if (comparisonPath(devHome) === comparisonPath(productHome)) {
    fail(`开发 DSH Home 与产品 Home 相同：${devHome}`)
  }
  if (configuredHome && comparisonPath(configuredHome) !== comparisonPath(devHome)) {
    fail(
      `当前 DSH_HOME 指向 ${configuredHome}，不是开发 Home ${devHome}。` +
        '请取消该变量，或将其明确设为开发 Home 后重试。',
    )
  }

  const profile = readJson(profilePackage)
  const formalBundleInstalled = hasFormalBundle(profile)
  const recordedPid = readPid()
  const discovery = discoverDevDsh()
  if (recordedPid && isRunning(recordedPid) && !discovery.available) {
    fail(`无法核验 PID ${recordedPid} 是否属于开发 DSH；已停止，避免复用错误进程。`)
  }
  if (discovery.matches.length > 1) {
    fail(
      `检测到多个使用开发 Home 的 DSH：${discovery.matches
        .map((item) => `${item.pid} (${item.urls.join(', ')})`)
        .join('、')}。单实例布局下不应出现；请先人工确认，不会继续启动。`,
    )
  }
  const active = discovery.matches[0] || null
  const pid = active?.pid || null
  const running = Boolean(active)
  const port = devPort()
  const activeTask = readActiveTask(devHome)

  const command = process.argv[2] || 'status'
  const argv = process.argv.slice(3)
  const explicitNamespace = argValue(argv, '--task')
  if (!['status', 'start', 'stop'].includes(command)) {
    fail(`未知命令 ${command}；可用命令：status、start、stop`)
  }

  function resolveNamespace({ optional = false } = {}) {
    try {
      return resolveTaskNamespace({
        explicit: explicitNamespace,
        env: process.env,
        registered: registeredTaskNamespaces(),
      })
    } catch (error) {
      if (optional) return null
      fail(error.message)
    }
  }

  /** 端口冲突判定：本实例已占用则复用；被别的进程占用则报错（不改端口）。 */
  function resolvePortState() {
    const occupants = portOccupants(port)
    if (occupants === null) fail(`无法核验端口 ${port} 占用情况；已停止，避免误判。`)
    if (occupants.length > 0) {
      if (active && occupants.some((o) => o.pid === active.pid)) return { reuse: active }
      fail(
        `端口 ${port} 已被占用：${occupants
          .map((o) => `PID ${o.pid}（${o.command || '未知'}）`)
          .join('、')}。` +
          '固定端口是「地址可预测」的前提，脚本不会自动改用其他端口；请人工处置占用进程后重试。',
      )
    }
    // 端口空着但已存在开发 Home 的实例 → 它不在固定端口上（如本改造前启动的实例）。
    // 此时若继续启动就会出现第二个实例，直接破坏单实例与单激活纪律，故拒绝并给出处置命令。
    if (active) {
      fail(
        `检测到开发 DSH 未运行在固定端口 ${port}（PID ${active.pid} 监听 ${active.urls.join(', ')}）。` +
          `单实例布局要求开发 DSH 固定在 127.0.0.1:${port}；请先执行 ` +
          'npm run dev:plugin -- stop --all（或人工停掉该进程）后重试。',
      )
    }
    return { reuse: null }
  }

  // —— stop ——
  // 停机与注销登记必须先于构建/版本校验：清理不得被缺失的 stamp 或正式包冲突阻断。
  if (command === 'stop') {
    if (argv.includes('--all')) {
      const result = await stopDevDsh()
      writeActiveTask(devHome, { current: null, releases: activeTask.releases })
      console.log(
        result.stopped
          ? `✅ 开发 DSH 已停止（PID ${result.pid}）；动态插件随进程退出全部清空。`
          : `ℹ️ 未停止：${result.reason}。`,
      )
      process.exit(0)
    }
    const namespace = resolveNamespace()
    const existingRelease = activeTask.releases.find((r) => r.namespace === namespace)
    const existingPluginName =
      activeTask.current?.namespace === namespace
        ? activeTask.current.plugin_name
        : existingRelease?.plugin_name || null
    // 有现成登记时保留原名称；只有全新命名空间才派生版本，并沿用原来的自动构建流程。
    let pluginName = existingPluginName
    if (!pluginName) {
      if (!formalBundleInstalled) syncDevKernelAssets()
      pluginName = pluginNameFor(namespace, sourceVersion())
    }
    const unresolved = argValue(argv, '--unresolved')
    const releases = activeTask.releases.filter((r) => r.namespace !== namespace)
    releases.push({
      namespace,
      plugin_name: pluginName,
      released_at: new Date().toISOString(),
      unresolved: unresolved || null,
    })
    writeActiveTask(devHome, {
      current: activeTask.current?.namespace === namespace ? null : activeTask.current,
      releases,
    })
    console.log(
      unresolved
        ? `⚠️ 已登记 ${namespace} 的插件为「停用未完成」：${unresolved}\n   收口回收会把该原因如实写入遗留事项，不会认定为已回收。`
        : `✅ 已登记 ${namespace} 的插件为「已停用并注销」；收口回收将据此放行。`,
    )
    process.exit(0)
  }

  // 正式组合包存在时不重建产物：沿用既有 fail-fast 语义（各命令自行报错并退出）
  if (!formalBundleInstalled) syncDevKernelAssets()
  const version = sourceVersion()

  // —— status ——
  if (command === 'status') {
    const namespace = resolveNamespace({ optional: true })
    const pluginName = namespace ? pluginNameFor(namespace, version) : null
    const ledgerNs = activeTask.current?.namespace ?? null
    console.log('VWF 开发模式（单实例 · 动态插件，不是发布证据）')
    console.log(`- 开发 DSH Home：${devHome}`)
    console.log(`- 固定端口：${port}（唯一开发入口；不自动漂移）`)
    console.log(`- web Profile：${profile ? '已初始化' : '未初始化（首次 start 时由 DSH 默认模板创建）'}`)
    console.log(`- 正式 VWF 组合包：${formalBundleInstalled ? '已安装（冲突）' : '未安装'}`)
    console.log(`- 开发 DSH：${running ? `运行中（PID ${pid}，${active.urls.join(', ')})` : '未运行'}`)
    console.log(`- 当前联合版本：${version}（由 dist/.src-stamp.json 的 jointHash 派生；含 host/client 及全部分发运行内核）`)
    console.log(`- 本任务命名空间：${namespace ?? '未指定（请传 --task，或让 .agent-runs/ 下只留一个 Run）'}`)
    if (pluginName) console.log(`- 本任务插件注册名：${pluginName}`)
    console.log(`- 登记表中当前激活的任务：${ledgerNs ?? '（无）'}`)
    if (namespace) {
      const release = releaseFor(activeTask, namespace)
      console.log(
        `- 本任务插件停用登记：${
          release
            ? release.unresolved
              ? `未完成（${release.unresolved}）`
              : `已登记停用注销（${release.released_at}）`
            : '未登记'
        }`,
      )
    }
    if (ledgerNs && namespace && ledgerNs !== namespace) {
      console.log(`  ⚠️ 登记表中激活的是 ${ledgerNs}；start --task ${namespace} 会重启开发环境以清空它的插件。`)
    }
    if (formalBundleInstalled) {
      fail(
        `开发 web Profile 中检测到正式 dsh-visual-workflow 组合包。` +
          `请先通过公开命令清理开发 Profile；脚本不会自动修改 ${profilePackage}。`,
      )
    }
    printSyncGuide(namespace, pluginName)
    process.exit(0)
  }

  // —— start ——
  const namespace = resolveNamespace()
  const pluginName = pluginNameFor(namespace, version)
  if (formalBundleInstalled) {
    fail(
      `开发 web Profile 中检测到正式 dsh-visual-workflow 组合包。` +
        `请先通过公开命令清理开发 Profile；脚本不会自动修改 ${profilePackage}。`,
    )
  }

  const portState = resolvePortState()
  const currentNamespace = activeTask.current?.namespace ?? null
  const switching = Boolean(currentNamespace) && currentNamespace !== namespace

  function recordActivation(pidValue) {
    writeActiveTask(devHome, {
      current: {
        namespace,
        plugin_name: pluginName,
        pid: pidValue,
        port,
        activated_at: new Date().toISOString(),
      },
      releases: activeTask.releases.filter((r) => r.namespace !== namespace),
    })
  }

  if (portState.reuse) {
    // 端口上已是我们的开发实例
    if (switching) {
      // 单激活纪律的实现：DSH 重启会清空全部动态插件（官方行为），
      // 故「停掉上一个任务的插件」= 重启这唯一的开发实例。这是 shell 侧唯一可靠手段
      // ——动态包绑定定义它的会话，本脚本无权停用他人会话的包。
      const stopped = await stopDevDsh()
      if (!stopped.stopped) {
        fail(
          `无法停掉上一个任务（${currentNamespace}）的插件：开发 DSH（PID ${stopped.pid}）未能在超时内退出（${stopped.reason || '仍在运行'}）。` +
            '请人工处置后重试；不会在旧插件仍激活的情况下启动新任务。',
        )
      }
      const child = spawnDevDsh(port)
      recordActivation(child.pid)
      console.log(
        `✅ 已停掉上一个任务（${currentNamespace}）的插件，并切换到 ${namespace}。\n` +
          `   停用方式：重启开发环境（DSH 重启会清空全部动态插件）。\n` +
          `   现在 127.0.0.1:${port} 上没有任何插件在激活；请用 ${pluginName} 定义并激活本任务的包。`,
      )
      printSyncGuide(namespace, pluginName)
      attachToChild(child)
    } else {
      // 复用：原「PID 缺失时发现并接管同一开发 Home 的实例」语义——pidFile 是收口停机
      // 与单激活切换（stopDevDsh）的唯一寻址依据，缺了会导致 stop --all 失效。
      try {
        writePidFile(portState.reuse.pid)
      } catch (error) {
        fail(`无法登记开发 DSH PID：${error.message}；已停止，避免后续无法停机。`)
      }
      recordActivation(portState.reuse.pid)
      console.log(`✅ 开发 DSH 已在 127.0.0.1:${port} 运行（PID ${portState.reuse.pid}），无需重复启动。`)
      console.log(`   本任务（${namespace}）已登记为当前激活任务。`)
      printSyncGuide(namespace, pluginName)
      process.exit(0)
    }
  } else {
    const child = spawnDevDsh(port)
    recordActivation(child.pid)
    console.log(`已启动开发 DSH（固定端口 ${port}，DSH PID ${child.pid}）。`)
    console.log(`本任务（${namespace}）已登记为当前激活任务；插件注册名请用 ${pluginName}。`)
    printSyncGuide(namespace, pluginName)
    attachToChild(child)
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false
  const self = comparisonPath(fileURLToPath(import.meta.url))
  const entry = comparisonPath(resolve(process.argv[1]))
  return process.platform === 'win32'
    ? self.toLowerCase() === entry.toLowerCase()
    : self === entry
}

if (isDirectRun()) {
  await main()
}
