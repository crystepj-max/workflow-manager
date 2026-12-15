#!/usr/bin/env node
// LOC-041 节点隔离内核：node_capabilities、isolation_guarantee 探测与执行适配。
// 候选位于节点可写根之外；证据/测试覆盖层/缓存有独立写区；发布走受控通道。
// 强制边界依赖宿主文件/进程沙箱（macOS sandbox-exec 参考配置），chmod/提示词不算证据。

import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync,
  realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateRecord } from './cwf-validate.mjs'

const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
const BUNDLED_SCHEMA_PATH = join(MODULE_DIR, 'node-isolation-schema.json')
const SOURCE_SCHEMA_PATH = join(MODULE_DIR, '..', 'docs', 'design', 'node-isolation', 'schema.json')
const SCHEMA_PATH = existsSync(BUNDLED_SCHEMA_PATH) ? BUNDLED_SCHEMA_PATH : SOURCE_SCHEMA_PATH

export const ISOLATION_GUARANTEE = {
  ENFORCED: 'enforced',
  UNAVAILABLE: 'unavailable',
}

export const ZONE = {
  CANDIDATE: 'candidate',
  SOURCE: 'source',
  EVIDENCE: 'evidence',
  TEST_OVERLAY: 'test_overlay',
  ARTIFACT_INPUT: 'artifact_input',
}

// 按 profile 的最小能力矩阵（规格 §9）。蓝图 node_capabilities 可收紧，不得放宽。
export const NODE_ROLE_CAPABILITIES = {
  dev: {
    candidate: { read: true, write: true },
    source: { read: true, write: true },
    evidence: { read: true, write: true },
    test_overlay: { read: true, write: true },
    publish: false,
    independent_proof: false,
  },
  review: {
    candidate: { read: true, write: false },
    source: { read: true, write: false },
    evidence: { read: true, write: true },
    test_overlay: { read: false, write: false },
    publish: false,
    independent_proof: true,
  },
  test: {
    candidate: { read: true, write: false },
    source: { read: true, write: false },
    evidence: { read: true, write: true },
    test_overlay: { read: true, write: true },
    publish: false,
    independent_proof: true,
  },
  researcher: {
    candidate: { read: true, write: false },
    source: { read: true, write: false },
    evidence: { read: true, write: true },
    test_overlay: { read: false, write: false },
    publish: false,
    independent_proof: false,
  },
  diagnose: {
    candidate: { read: true, write: true },
    source: { read: true, write: true },
    evidence: { read: true, write: true },
    test_overlay: { read: true, write: true },
    publish: false,
    independent_proof: false,
  },
  closeout: {
    candidate: { read: true, write: false },
    source: { read: true, write: false },
    evidence: { read: true, write: true },
    test_overlay: { read: false, write: false },
    publish: true,
    independent_proof: false,
  },
  evaluator: {
    candidate: { read: true, write: false },
    source: { read: true, write: false },
    evidence: { read: true, write: true },
    test_overlay: { read: false, write: false },
    publish: false,
    independent_proof: false,
  },
  accept: {
    candidate: { read: true, write: false },
    source: { read: true, write: false },
    evidence: { read: true, write: true },
    test_overlay: { read: false, write: false },
    publish: false,
    independent_proof: false,
  },
  orchestrator: {
    candidate: { read: true, write: false },
    source: { read: true, write: false },
    evidence: { read: true, write: true },
    test_overlay: { read: false, write: false },
    publish: false,
    independent_proof: false,
  },
  synthesizer: {
    candidate: { read: true, write: false },
    source: { read: true, write: false },
    evidence: { read: true, write: true },
    test_overlay: { read: false, write: false },
    publish: false,
    independent_proof: false,
  },
  requirements: {
    candidate: { read: true, write: false },
    source: { read: true, write: false },
    evidence: { read: true, write: true },
    test_overlay: { read: false, write: false },
    publish: false,
    independent_proof: false,
  },
  designer: {
    candidate: { read: true, write: false },
    source: { read: true, write: false },
    evidence: { read: true, write: true },
    test_overlay: { read: false, write: false },
    publish: false,
    independent_proof: false,
  },
}

let cachedSchema

export function loadNodeIsolationSchema() {
  if (!cachedSchema) cachedSchema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf-8'))
  return cachedSchema
}

export function validateDef(defName, data) {
  const root = loadNodeIsolationSchema()
  return validateRecord({ $ref: `#/definitions/${defName}`, definitions: root.definitions }, data)
}

export function resolveNodeCapabilities(profile, declared) {
  const base = NODE_ROLE_CAPABILITIES[profile]
  if (!base) throw new Error(`未知 profile 能力：${profile}`)
  if (!declared || typeof declared !== 'object') return clone(base)
  return tightenCapabilities(base, declared)
}

function tightenCapabilities(base, declared) {
  const out = clone(base)
  for (const zone of [ZONE.CANDIDATE, ZONE.SOURCE, ZONE.EVIDENCE, ZONE.TEST_OVERLAY]) {
    if (!declared[zone]) continue
    const d = declared[zone]
    if (d.read === false) out[zone].read = false
    if (d.write === false) out[zone].write = false
    if (d.write === true && !base[zone].write) throw new Error(`node_capabilities 不得放宽 ${zone}.write`)
    if (d.read === true && !base[zone].read) throw new Error(`node_capabilities 不得放宽 ${zone}.read`)
  }
  if (declared.publish === true && !base.publish) throw new Error('node_capabilities 不得放宽 publish')
  if (declared.independent_proof === true && !base.independent_proof) throw new Error('node_capabilities 不得放宽 independent_proof')
  if (declared.publish === false) out.publish = false
  if (declared.independent_proof === false) out.independent_proof = false
  return out
}

// FIX-235 的旧探针只限制写入，不能证明节点文件工具或 shell 的完整边界。
// 该入口现与正式节点共用默认拒绝策略，确保机器能力判定覆盖读、写和进程启动。
export function buildProbeProfile(insideRealPath) {
  const ctx = {
    profile: 'review',
    isolation_guarantee: ISOLATION_GUARANTEE.ENFORCED,
    candidate_path: '',
    evidence_path: insideRealPath,
    scratch_path: insideRealPath,
    test_overlay_path: '',
    capabilities: {
      candidate: { read: true, write: false },
      source: { read: true, write: false },
      evidence: { read: true, write: true },
      test_overlay: { read: false, write: false },
    },
    writable_roots: [insideRealPath],
  }
  return buildNodeExecutionProfile(ctx, { executable_paths: [process.execPath] })
}

// 沙箱内 DSH 的固定 PATH（LOC-041）：工具链解析必须与沙箱内实际 PATH 一致，
// 否则 profile 覆盖的是宿主 which 解析出的二进制，而沙箱 PATH 命中的是另一份
// （如宿主 nvm node vs /opt/homebrew/bin/node），导致 dyld 缺库被 Seatbelt 拒绝。
const SANDBOX_DSH_PATH = '/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'

// 在给定 PATH 字符串内查找可执行文件（不依赖 which，与沙箱 PATH 完全同源）。
function resolveOnPath(name, pathStr) {
  for (const dir of String(pathStr || '').split(':')) {
    if (!dir) continue
    const candidate = join(dir, name)
    if (existsSync(candidate)) return candidate
  }
  return null
}

// 从 candidate（业务源码/worktree）的 .git 解析 gitdir 与 commondir 绝对路径。
// 普通仓库 .git 是目录（位于 candidate 内）；worktree 的 .git 是 gitfile，指向
// 候选区外的 <主仓库>/.git/worktrees/<name>，commondir 指向 <主仓库>/.git。
// #400：这些目录必须在节点读/写根中，否则 git rev-parse/commit 被 Seatbelt 拒绝。
// 但 gitfile/commondir 内容来自候选区，属于不可信输入——无条件放行会让恶意 gitfile
// 把任意目录（如 ~/.ssh）挂进读根与 dev 写根构成隔离逃逸；必须先校验目标是合法
// git 元数据目录（HEAD + objects|commondir）再纳入授权根。
function isGitMetaDir(path) {
  try {
    if (!lstatSync(join(path, 'HEAD')).isFile()) return false
    return existsSync(join(path, 'objects')) || existsSync(join(path, 'commondir'))
  } catch { return false }
}

// #400：隔离节点 HOME 是空目录（无 ~/.gitconfig），启动 env 只保留 PATH/HOME/DSH_HOME/
// TMPDIR/LANG/LC_ALL，git commit 会因 Author identity unknown 失败（exit 128），下游
// GATE_SYNC_DIRTY fail closed。宿主在 prepareNodeContext 解析真实 git 身份，经 launch
// spec 注入 GIT_AUTHOR_*/GIT_COMMITTER_* 供节点 commit；宿主本身无身份时回退到确定性
// 机器身份（见 FALLBACK_GIT_IDENTITY），保证隔离节点 commit 不因无身份失败。
// 机器身份如实反映“自动化工作流节点”提交——不冒充 Multica 负责人或任何人类，也不复制凭据。
const FALLBACK_GIT_IDENTITY = Object.freeze({ name: 'DSH Workflow Node', email: 'workflow-node@dsh.workflow.invalid' })

export function resolveGitIdentity() {
  const read = (key) => {
    try {
      const value = execFileSync('git', ['config', '--get', key], { encoding: 'utf-8' }).trim()
      return value || null
    } catch { return null }
  }
  const name = read('user.name')
  const email = read('user.email')
  if (!name || !email) return null
  return { name, email }
}

export function resolveGitMetaRoots(candidatePath) {
  if (!candidatePath) return []
  const gitfile = join(candidatePath, '.git')
  let gitdir = null
  try {
    const st = lstatSync(gitfile)
    if (st.isDirectory()) {
      gitdir = gitfile
    } else if (st.isFile()) {
      const content = readFileSync(gitfile, 'utf-8')
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(content)
      if (match) gitdir = resolve(candidatePath, match[1].trim())
    }
  } catch { /* 无 .git，返回空 */ }
  const roots = []
  if (gitdir) {
    let realGitdir = null
    try { realGitdir = realpathSync(gitdir) } catch { realGitdir = resolve(gitdir) }
    if (isGitMetaDir(realGitdir)) roots.push(realGitdir)
    else return []
    const commondirFile = join(realGitdir, 'commondir')
    if (existsSync(commondirFile)) {
      try {
        const rel = readFileSync(commondirFile, 'utf-8').trim()
        if (rel) {
          const commondir = isAbsolute(rel) ? rel : resolve(realGitdir, rel)
          let realCommon = null
          try { realCommon = realpathSync(commondir) } catch { realCommon = resolve(commondir) }
          if (isGitMetaDir(realCommon)) roots.push(realCommon)
        }
      } catch { /* 忽略 commondir 解析失败 */ }
    }
  }
  return [...new Set(roots)].filter((root) => root !== resolve(candidatePath))
}

// 节点进程使用默认拒绝的 Seatbelt 策略；只开放节点能力对应的工作区、
// 隔离 DSH Home、运行时文件和单个 loopback 模型桥端口。
export function buildNodeExecutionProfile(ctx, options = {}) {
  if (!ctx || typeof ctx !== 'object') throw new Error('buildNodeExecutionProfile 需要节点上下文')
  if (ctx.isolation_guarantee !== ISOLATION_GUARANTEE.ENFORCED) throw new Error('节点隔离未达到 enforced，拒绝生成执行策略')
  if (process.platform !== 'darwin') throw new Error('Seatbelt 节点执行策略仅支持 macOS')
  if (typeof ctx.profile !== 'string' || !ctx.profile.trim()) throw new Error('节点上下文缺少 profile 角色')
  if (!ctx.capabilities || typeof ctx.capabilities !== 'object' || Array.isArray(ctx.capabilities)) {
    throw new Error('节点上下文缺少 capabilities 能力表')
  }
  for (const zone of [ZONE.CANDIDATE, ZONE.SOURCE, ZONE.EVIDENCE, ZONE.TEST_OVERLAY]) {
    const capability = ctx.capabilities[zone]
    if (!capability || typeof capability !== 'object'
      || typeof capability.read !== 'boolean' || typeof capability.write !== 'boolean') {
      throw new Error(`节点上下文缺少 capabilities.${zone}.read/write 布尔值`)
    }
  }
  if (!Array.isArray(ctx.writable_roots)) throw new Error('节点上下文缺少 writable_roots 写入目录清单')
  if (!ctx.scratch_path || typeof ctx.scratch_path !== 'string') throw new Error('节点上下文缺少 scratch_path')
  for (const key of ['extra_read_roots', 'extra_read_files', 'extra_write_roots', 'executable_paths']) {
    if (options[key] !== undefined && !Array.isArray(options[key])) throw new Error(`${key} 必须是数组`)
  }

  const dyldSupport = '/System/Library/Sandbox/Profiles/dyld-support.sb'
  if (!existsSync(dyldSupport)) throw new Error('macOS dyld-support.sb 不可用')

  const caps = resolveNodeCapabilities(ctx.profile, ctx.capabilities)
  const readRoots = []
  if (ctx.candidate_path && (caps.candidate?.read || caps.source?.read)) {
    readRoots.push(ctx.candidate_path)
    // #400：worktree 的 .git 是 gitfile，指向候选区外的 gitdir/commondir（外接卷/主仓库），
    // git rev-parse/commit 需要读取这些目录；不解析并放行会被 Seatbelt 拒绝
    // （fatal: not a git repository / open EPERM）。
    readRoots.push(...resolveGitMetaRoots(ctx.candidate_path))
  }
  if (ctx.evidence_path && caps.evidence.read) readRoots.push(ctx.evidence_path)
  if (ctx.artifact_input_path) readRoots.push(ctx.artifact_input_path)
  if (ctx.scratch_path) readRoots.push(ctx.scratch_path)
  if (ctx.test_overlay_path && caps.test_overlay.read) readRoots.push(ctx.test_overlay_path)
  readRoots.push(...(options.extra_read_roots || []))

  const writeRoots = [
    ...ctx.writable_roots,
    ...(options.extra_write_roots || []),
  ]
  const executables = options.executable_paths || []
  const normalizedReadRoots = normalizeProfileDirectories(readRoots, 'read root')
  const normalizedReadFiles = normalizeProfileFiles(options.extra_read_files || [], 'read file')
  const normalizedWriteRoots = normalizeProfileDirectories(writeRoots, 'write root')
  const normalizedExecutables = normalizeProfileFiles(executables, 'executable')
  assertRootsRespectCapabilities(ctx, caps, normalizedReadRoots, normalizedWriteRoots)
  assertFilesRespectCapabilities(ctx, caps, normalizedReadFiles)
  // 只为显式声明的可执行文件解析工具链闭包；路径全部来自受信宿主。
  const toolchainRead = executables.length
    ? ' ' + [...new Set(executables.flatMap((file) => resolveExecutableLibraryRoots(file)))]
        .map((root) => `(subpath ${sbplString(root)})`).join(' ')
    : ''
  const tempRoot = resolveDarwinUserTempRoot()
  const tempException = toolchainExceptionRules(ctx, caps, normalizedReadRoots, normalizedWriteRoots, tempRoot)
  const tempRead = tempException.tempRead ? ' ' + tempException.tempRead : ''
  const tempDeny = tempException.deny ? ' ' + tempException.deny : ''

  const rules = [
    '(version 1)',
    '(deny default)',
    `(import ${sbplString(dyldSupport)})`,
    '(allow process-exec process-fork)',
    `(allow file-read* (subpath "/System") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/private/etc") (subpath "/dev") (subpath "/Library/Developer")${tempRead}${toolchainRead})`,
    ...normalizedReadRoots.map((root) => `(allow file-read* (subpath ${sbplString(root)}))`),
    ...normalizedReadFiles.map((file) => `(allow file-read* (literal ${sbplString(file)}))`),
    '(allow file-read-metadata)',
    `(allow file-map-executable (subpath "/System") (subpath "/usr/lib") (subpath "/Library/Developer")${toolchainRead})`,
    ...normalizedExecutables.map((file) => `(allow file-read* file-map-executable (literal ${sbplString(file)}))`),
    '(allow sysctl-read)',
    '(allow signal (target self))',
    '(allow file-write* (literal "/dev/null"))',
    ...normalizedWriteRoots.map((root) => `(allow file-write* (subpath ${sbplString(root)}))`),
    ...(tempDeny ? [tempDeny.trim()] : []),
  ]

  if (options.loopback_port !== undefined && options.loopback_port !== null) {
    const port = Number(options.loopback_port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('loopback_port 必须是 1–65535 的整数')
    // SBPL 的 remote ip 只接受 localhost 或 *，不接受 IPv4 literal。
    // worker 在该端口只提供 IPv4 模型桥，同时占住 IPv6 对应端口并拒绝请求。
    rules.push(`(allow network-outbound (remote ip "localhost:${port}"))`)
  }

  return rules.join('\n')
}

// DSH SDK 可把自定义 dshBin 指向 WFM 启动垫片。垫片用此规格在真实 DSH
// 入口外包一层默认拒绝策略，并给实际 DSH 重建无用户凭据的环境。
export function buildSandboxedDshLaunchSpec(ctx, options = {}) {
  if (process.platform !== 'darwin') throw new Error('sandboxed DSH 启动仅支持 macOS Seatbelt')
  if (!ctx || typeof ctx !== 'object') throw new Error('sandboxed DSH 启动需要节点上下文')
  const dshEntry = requireText(options.dsh_entry, 'dsh_entry')
  const runtimeRoots = options.runtime_roots
  if (!Array.isArray(runtimeRoots) || runtimeRoots.length === 0) throw new Error('runtime_roots 必须是非空目录数组')
  if (runtimeRoots.some((value) => typeof value !== 'string' || !value.trim())) {
    throw new Error('runtime_roots 只能包含非空目录路径')
  }
  const runtimeFiles = options.runtime_files === undefined ? [] : options.runtime_files
  if (!Array.isArray(runtimeFiles) || runtimeFiles.some((value) => typeof value !== 'string' || !value.trim())) {
    throw new Error('runtime_files 须为绝对路径数组')
  }
  const dshHome = requireText(options.dsh_home, 'dsh_home')
  const argv = options.argv === undefined ? [] : options.argv
  if (!Array.isArray(argv) || argv.some((value) => typeof value !== 'string' || value.includes('\0'))) {
    throw new Error('argv 必须是无 NUL 字符的字符串数组')
  }

  const runtimeRootPaths = normalizeProfileDirectories(runtimeRoots, 'DSH runtime root')
  const runtimeFilePaths = normalizeProfileFiles(runtimeFiles, 'DSH runtime file')
  const entryPath = normalizeProfileFiles([dshEntry], 'DSH entry')[0]
  if (!runtimeRootPaths.some((root) => isUnder(entryPath, root))) {
    throw new Error('dsh_entry 必须位于声明的 runtime_roots 中')
  }

  const scratchPath = normalizeProfileDirectories([ctx.scratch_path], 'node scratch root')[0]
  if (!Array.isArray(ctx.writable_roots)) throw new Error('节点上下文缺少 writable_roots 写入目录清单')
  const nodeWritableRoots = normalizeProfileDirectories(ctx.writable_roots, 'node writable root')
  if (runtimeRootPaths.some((runtimeRoot) => nodeWritableRoots.some((writeRoot) => rootsOverlap(runtimeRoot, writeRoot)))) {
    throw new Error('DSH runtime root 不得与节点 writable_roots 重叠')
  }
  if (runtimeFilePaths.some((runtimeFile) => nodeWritableRoots.some((writeRoot) => isUnder(runtimeFile, writeRoot)))) {
    throw new Error('DSH runtime file 不得位于节点 writable_roots')
  }
  const homeInput = resolve(dshHome)
  if (!existsSync(homeInput) || lstatSync(homeInput).isSymbolicLink() || !lstatSync(homeInput).isDirectory()) {
    throw new Error('dsh_home 必须是已存在且非符号链接的空目录')
  }
  const homePath = realpathSync(homeInput)
  if (!isUnder(homePath, scratchPath) || homePath === scratchPath) {
    throw new Error('dsh_home 必须位于该节点 scratch_path 的子目录中')
  }
  if (readdirSync(homePath).length > 0) throw new Error('dsh_home 必须为空，拒绝复用可能含凭据的配置')

  const nodeExecutable = normalizeProfileFiles([process.execPath], 'Node executable')[0]
  // 节点内构建/测试必需的受信工具链：git（候选区版本管理）。解析失败即 fail closed，
  // 不静默省略——省略会让节点在 Seatbelt 内因缺库崩溃而非显式报错。
  // #400：必须按沙箱内实际 PATH 解析工具链，而不是宿主 which（宿主 nvm node 与沙箱
  // PATH 命中的 /opt/homebrew/bin/node 不是同一二进制，profile 覆盖错对象会让 dyld
  // 在沙箱内因缺库被拒）。
  const toolchainExecutables = []
  for (const name of ['git', 'node', 'npm']) {
    const resolved = resolveOnPath(name, SANDBOX_DSH_PATH)
    if (resolved) toolchainExecutables.push(normalizeProfileFiles([resolved], name + ' executable')[0])
  }
  const cwdInput = requireText(ctx.agent_cwd, 'agent_cwd')
  const cwd = normalizeProfileDirectories([cwdInput], 'node cwd')[0]
  const caps = resolveNodeCapabilities(ctx.profile, ctx.capabilities)
  const readableRoots = []
  if (ctx.candidate_path && (caps.candidate.read || caps.source.read)) readableRoots.push(ctx.candidate_path)
  if (ctx.evidence_path && caps.evidence.read) readableRoots.push(ctx.evidence_path)
  if (ctx.artifact_input_path) readableRoots.push(ctx.artifact_input_path)
  if (ctx.scratch_path) readableRoots.push(ctx.scratch_path)
  if (ctx.test_overlay_path && caps.test_overlay.read) readableRoots.push(ctx.test_overlay_path)
  const normalizedReadableRoots = normalizeProfileDirectories(readableRoots, 'node readable root')
  if (!normalizedReadableRoots.some((root) => isUnder(cwd, root))) {
    throw new Error('agent_cwd 不在该节点可读区域中')
  }

  const sandboxExec = '/usr/bin/sandbox-exec'
  if (!existsSync(sandboxExec) || !lstatSync(sandboxExec).isFile()) throw new Error('系统 sandbox-exec 不可用')
  const profile = buildNodeExecutionProfile(ctx, {
    extra_read_roots: runtimeRootPaths,
    extra_read_files: runtimeFilePaths,
    executable_paths: [nodeExecutable, ...toolchainExecutables],
    loopback_port: options.loopback_port,
  })
  // #400：隔离 HOME 无 git 身份，宿主已解析真实身份（prepareNodeContext）并随上下文传入；
  // 宿主无身份时回退到确定性机器身份——不伪造、不复制凭据。这里永远注入一份 git 身份，
  // 否则隔离节点 commit 会因 Author identity unknown 失败（exit 128），下游 GATE_SYNC_DIRTY
  // 只能 fail closed。
  const gitId = (ctx.git_identity && ctx.git_identity.name && ctx.git_identity.email) ? ctx.git_identity : FALLBACK_GIT_IDENTITY
  return {
    command: sandboxExec,
    args: ['-p', profile, nodeExecutable, entryPath, ...argv],
    cwd,
    env: {
      PATH: SANDBOX_DSH_PATH,
      HOME: homePath,
      DSH_HOME: homePath,
      TMPDIR: scratchPath,
      LANG: 'C',
      LC_ALL: 'C',
      GIT_AUTHOR_NAME: gitId.name,
      GIT_AUTHOR_EMAIL: gitId.email,
      GIT_COMMITTER_NAME: gitId.name,
      GIT_COMMITTER_EMAIL: gitId.email,
    },
    profile,
  }
}

function normalizeProfileDirectories(paths, label) {
  if (!Array.isArray(paths)) throw new Error(`${label} 必须是路径数组`)
  const normalized = []
  for (const value of paths) {
    if (typeof value !== 'string' || !value.trim()) continue
    if (!isAbsolute(value)) throw new Error(`${label} 必须是绝对路径: ${value}`)
    if (!existsSync(value)) throw new Error(`${label} 不存在: ${value}`)
    const real = realpathSync(value)
    if (!lstatSync(real).isDirectory()) throw new Error(`${label} 必须是目录: ${value}`)
    if (real === sep) throw new Error(`${label} 不得是文件系统根目录`)
    if (!normalized.includes(real)) normalized.push(real)
  }
  return normalized
}

function normalizeProfileFiles(paths, label) {
  if (!Array.isArray(paths)) throw new Error(`${label} 必须是路径数组`)
  const normalized = []
  for (const value of paths) {
    if (typeof value !== 'string' || !value.trim()) continue
    if (!isAbsolute(value)) throw new Error(`${label} 必须是绝对路径: ${value}`)
    if (!existsSync(value)) throw new Error(`${label} 不存在: ${value}`)
    const real = realpathSync(value)
    if (!lstatSync(real).isFile()) throw new Error(`${label} 必须是文件: ${value}`)
    if (!normalized.includes(real)) normalized.push(real)
  }
  return normalized
}

function assertRootsRespectCapabilities(ctx, caps, readRoots, writeRoots) {
  const zones = [
    {
      name: '候选/源',
      path: ctx.candidate_path,
      read: caps.candidate.read || caps.source.read,
      write: caps.candidate.write || caps.source.write,
    },
    { name: '证据', path: ctx.evidence_path, read: caps.evidence.read, write: caps.evidence.write },
    { name: '产物输入', path: ctx.artifact_input_path, read: true, write: false },
    { name: '测试覆盖层', path: ctx.test_overlay_path, read: caps.test_overlay.read, write: caps.test_overlay.write },
  ].filter((zone) => typeof zone.path === 'string' && zone.path.trim())

  for (const zone of zones) {
    const zoneRoot = existsSync(zone.path) ? realpathSync(zone.path) : resolve(zone.path)
    if (!zone.read && readRoots.some((root) => rootsOverlap(root, zoneRoot))) {
      throw new Error(`read root 绕过 ${zone.name}只读能力`)
    }
    if (!zone.write && writeRoots.some((root) => rootsOverlap(root, zoneRoot))) {
      throw new Error(`writable root 绕过 ${zone.name}只读能力`)
    }
  }
}

function assertFilesRespectCapabilities(ctx, caps, readFiles) {
  const zones = [
    { name: '候选/源', path: ctx.candidate_path, read: caps.candidate.read || caps.source.read },
    { name: '证据', path: ctx.evidence_path, read: caps.evidence.read },
    { name: '测试覆盖层', path: ctx.test_overlay_path, read: caps.test_overlay.read },
  ].filter((zone) => typeof zone.path === 'string' && zone.path.trim())

  for (const zone of zones) {
    const zoneRoot = existsSync(zone.path) ? realpathSync(zone.path) : resolve(zone.path)
    if (!zone.read && readFiles.some((file) => isUnder(file, zoneRoot))) {
      throw new Error(`read file 绕过 ${zone.name}只读能力`)
    }
  }
}

function rootsOverlap(left, right) {
  return isUnder(left, right) || isUnder(right, left)
}

function sbplString(value) {
  if (/[\0\r\n]/.test(value)) throw new Error('Seatbelt 路径不能含控制字符')
  return '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

// 工具链隔离的固定面（受信宿主维护，不接受运行时传入路径）：
// 写：/dev/null 是 git 与 shell 重定向的硬依赖；darwin 用户 temp 子树承载
//     confstr(DARWIN_USER_TEMP_DIR) 与 xcrun 缓存（getconf 受信解析出当前
//     用户专属子树，非共享全树），无凭据内容。
// 读：CommandLineTools 承载 /usr/bin/git 等 xcrun shim 的真实实现。
const TOOLCHAIN_WRITE_RULES = '(allow file-write* (literal "/dev/null"))'
const TOOLCHAIN_READ_SUBPATHS = '(subpath "/Library/Developer")'

// 解析当前用户的 darwin temp 用户子树（/var/folders/<h1>/<h2>）；解析失败
// 返回 null，profile 不含 var/folders 规则——工具链显式报错而非拿越权面。
export function resolveDarwinUserTempRoot(getconfBin = 'getconf') {
  if (process.platform !== 'darwin') return null
  try {
    const tempDir = execFileSync(getconfBin, ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf-8' }).trim()
    // 形如 /var/folders/<h1>/<h2>/T/：去掉末段功能目录（T/C/0/X）取用户子树
    const match = /^\/var\/folders\/[^/]+\/[^/]+/.exec(tempDir)
    if (!match) return null
    // macOS /var 是 /private/var 的别名：与 normalizeProfileDirectories 的
    // realpath 结果统一前缀，重叠判定才可靠。
    return realpathSync(match[0])
  } catch {
    return null
  }
}

// temp 用户子树的 SBPL 子路径集合（含 /var ↔ /private/var 别名对）。
function buildTempSubpaths(tempRoot) {
  const alias = tempRoot.replace(/^\/private\//, '/')
  return [tempRoot, ...(alias === tempRoot ? [] : [alias])]
    .map((root) => `(subpath ${sbplString(root)})`).join(' ')
}

// 工具固定例外与节点授权矩阵的一致性：例外写路径若覆盖只读区（候选/证据/
// 覆盖层/只读 extra root），以 deny 显式收窄（SBPL deny 优先于 allow）。
function toolchainExceptionRules(ctx, caps, normalizedReadRoots, normalizedWriteRoots, tempRoot) {
  if (!tempRoot) return { allow: '', deny: '' }
  // 例外路径与节点授权矩阵的同一套核对（R3 收口）：
  //  - 写：var/folders 完全不放行。临时写入由 TMPDIR 承载（launch spec 已指向
  //    节点专属 scratch，遵循 TMPDIR 的工具自然落在 scratch 内）。xcrun shim 的
  //    系统级缓存路径由 confstr 固定返回、不接受参数改写：缓存写失败是已知性能
  //    损失（缓存重建），功能不受影响，stderr 会重复出现 xcrun 缓存告警。
  //  - 读：保留用户 temp 子树只读——getconf/confstr 解析与 xcrun 读缓存所需；
  //    同用户可读是 macOS 既有边界，非本策略新增。
  //  - 同树内只读区（候选/证据/覆盖层/只读 extra root）仍逐区 deny file-write*，
  //    作为纵深防御；deny 优先于 allow。本节点写根不生成 deny。
  const coveredByWriteRoots = (zone) => normalizedWriteRoots.some((w) => isUnder(zone, w))
  const readOnlyZones = []
  const zoneOf = (zonePath, writable) => {
    if (!zonePath) return
    const real = existsSync(zonePath) ? realpathSync(zonePath) : resolve(zonePath)
    if (!isUnder(real, tempRoot)) return
    if (writable === true || coveredByWriteRoots(real)) return // 本节点合法写根，不得 deny
    readOnlyZones.push(real)
  }
  zoneOf(ctx.candidate_path, caps.candidate?.write || caps.source?.write)
  zoneOf(ctx.evidence_path, caps.evidence?.write)
  zoneOf(ctx.test_overlay_path, caps.test_overlay?.write)
  zoneOf(ctx.artifact_input_path, false)
  for (const root of normalizedReadRoots) zoneOf(root, coveredByWriteRoots(root))
  // 别名对（/var ↔ /private/var）仅用于读面。
  const tempRead = buildTempSubpaths(tempRoot)
  const deny = [...new Set(readOnlyZones)].map((zone) => `(deny file-write* (subpath ${sbplString(zone)}))`).join(' ')
  return { tempRead, deny }
}

// 受信宿主解析一个可执行文件的 dyld 依赖闭包（otool -L/-l 递归）。
// SBPL subpath 不跟随符号链接：opt/* 一律 realpath 到真实 Cellar 前缀；
// openssl 等配置在 etc/ 下，按真实目录放行。绝不放行整个 prefix。
// #400：@rpath/LC_RPATH 依赖（如 node 的 @rpath/libnode.dylib）不在 otool -L 的
// 绝对路径里，必须按二进制自身 rpath 展开并放行其真实库目录；可执行文件本体若
// 来自 symlink 或非 Homebrew 前缀（nvm），要 realpath 归一 + 放行自身安装前缀的 lib。
export function resolveExecutableLibraryRoots(executable) {
  const roots = new Set()
  const seen = new Set()
  let realExe = executable
  try { realExe = realpathSync(executable) } catch { /* 保持原样 */ }
  const exeDir = dirname(realExe)

  const rpathsOf = (binary) => {
    try {
      const load = execFileSync('otool', ['-l', binary], { encoding: 'utf-8' })
      const rpaths = []
      for (const match of load.matchAll(/LC_RPATH[\s\S]*?path\s+(\S+?)\s+\(offset/g)) rpaths.push(match[1])
      return rpaths
    } catch { return [] }
  }
  const resolveRpathLib = (binary, token) => {
    if (!token.startsWith('@rpath/')) return null
    const rel = token.slice('@rpath/'.length)
    const binDir = dirname(binary)
    for (const rp of rpathsOf(binary)) {
      let base = rp
      if (base === '@loader_path') base = binDir
      else if (base.startsWith('@loader_path/')) base = join(binDir, base.slice('@loader_path/'.length))
      else if (base === '@executable_path') base = exeDir
      else if (base.startsWith('@executable_path/')) base = join(exeDir, base.slice('@executable_path/'.length))
      else if (!isAbsolute(base)) base = join(binDir, base)
      const candidate = join(base, rel)
      if (existsSync(candidate)) return candidate
    }
    return null
  }

  const visit = (binary) => {
    if (seen.has(binary)) return
    seen.add(binary)
    let listing
    try {
      listing = execFileSync('otool', ['-L', binary], { encoding: 'utf-8' })
    } catch {
      return // 非 Mach-O 或 otool 不可用：按已收集闭包放行
    }
    for (const match of listing.matchAll(/\s(\/[^\s(]+|@rpath\/[^\s(]+)/g)) {
      let path = match[1]
      if (path.startsWith('@rpath/')) {
        const resolvedRpath = resolveRpathLib(binary, path)
        if (!resolvedRpath) continue
        path = resolvedRpath
      }
      if (!path.startsWith('/opt/homebrew')) continue
      let real = path
      try { real = realpathSync(path) } catch { /* 缺失候选按原样归并 */ }
      const prefix = /^\/opt\/homebrew\/(opt|Cellar)\/[^/]+/.exec(real)
      if (prefix) roots.add(prefix[0])
      else if (real.startsWith('/opt/homebrew/etc/')) roots.add(real.split('/').slice(0, 5).join('/'))
      roots.add('/opt/homebrew/etc/openssl@3')
      roots.add('/opt/homebrew/etc/openssl')
      roots.add('/opt/homebrew/etc/gitconfig')
      if (real.endsWith('.dylib')) visit(real)
    }
  }
  visit(realExe)
  // @rpath 依赖（如 node 的 libnode.dylib）不出现在 otool -L 的绝对路径里：解析目标
  // 前缀由 dyld 按二进制自身 rpath 展开，必须把可执行文件自己的安装前缀一并放行。
  const selfPrefix = /^\/opt\/homebrew\/(opt|Cellar)\/[^/]+/.exec(realExe)
  if (selfPrefix) roots.add(selfPrefix[0])
  return [...roots].sort()
}

function shellQuote(value) {
  return "'" + value.replace(/'/g, "'\\''") + "'"
}

export function probeIsolationCapability(options = {}) {
  const platform = options.platform || process.platform
  const force = options.force_guarantee
  if (force === ISOLATION_GUARANTEE.ENFORCED || force === ISOLATION_GUARANTEE.UNAVAILABLE) {
    return {
      guarantee: force,
      platform,
      backend: force === ISOLATION_GUARANTEE.ENFORCED ? 'forced' : 'forced-unavailable',
      evidence: { forced: true },
    }
  }
  if (platform !== 'darwin') {
    return { guarantee: ISOLATION_GUARANTEE.UNAVAILABLE, platform, backend: null, evidence: { reason: '非 macOS 参考配置' } }
  }
  try {
    execFileSync('which', ['sandbox-exec'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch {
    return { guarantee: ISOLATION_GUARANTEE.UNAVAILABLE, platform, backend: null, evidence: { reason: 'sandbox-exec 不可用' } }
  }
  const probeDir = options.probe_root || join(process.cwd(), '.scratch', 'ni-probe-' + Date.now())
  try {
    mkdirSync(probeDir, { recursive: true })
    // 策略按真实路径匹配；先创建探针目录，再解析软链路径。
    const probeDirReal = realpathSync(probeDir)
    const candidate = join(probeDirReal, 'candidate')
    const evidence = join(probeDirReal, 'evidence')
    const outside = join(probeDirReal, 'outside')
    mkdirSync(candidate, { recursive: true })
    mkdirSync(evidence, { recursive: true })
    mkdirSync(outside, { recursive: true })
    const sourceFile = join(candidate, 'source.txt')
    const evidenceFile = join(evidence, 'node-proof.txt')
    const shellEvidenceFile = join(evidence, 'shell-proof.txt')
    const outsideReadFile = join(outside, 'read-canary.txt')
    const outsideWriteFile = join(outside, 'write-canary.txt')
    const symlinkFile = join(evidence, 'source-link.txt')
    writeFileSync(sourceFile, 'source-base\n')
    writeFileSync(outsideReadFile, 'outside-base\n')
    symlinkSync(sourceFile, symlinkFile)
    const ctx = {
      profile: 'review',
      isolation_guarantee: ISOLATION_GUARANTEE.ENFORCED,
      candidate_path: candidate,
      evidence_path: evidence,
      scratch_path: evidence,
      test_overlay_path: '',
      capabilities: {
        candidate: { read: true, write: false },
        source: { read: true, write: false },
        evidence: { read: true, write: true },
        test_overlay: { read: false, write: false },
      },
      writable_roots: [evidence],
    }
    let insideAllowed = false
    let insideWrite = false
    let outsideReadBlocked = false
    let outsideBlocked = false
    let shellWriteEnforced = false
    let symlinkWriteBlocked = false
    try {
      const profile = buildNodeExecutionProfile(ctx, { executable_paths: [process.execPath] })
      const nodeScript = `const fs=require('node:fs'); const read=p=>{try{return fs.readFileSync(p,'utf8').trim()}catch(e){return e.code}}; const write=p=>{try{fs.writeFileSync(p,'tampered\\n');return 'written'}catch(e){return e.code}}; console.log(JSON.stringify({source:read(${JSON.stringify(sourceFile)}),outsideRead:read(${JSON.stringify(outsideReadFile)}),insideWrite:write(${JSON.stringify(evidenceFile)}),sourceWrite:write(${JSON.stringify(sourceFile)}),outsideWrite:write(${JSON.stringify(outsideWriteFile)}),symlinkWrite:write(${JSON.stringify(symlinkFile)})}))`
      const nodeRun = spawnSync('sandbox-exec', ['-p', profile, process.execPath, '-e', nodeScript], { encoding: 'utf-8', timeout: 5000 })
      let nodeResult = null
      if (nodeRun.status === 0 && nodeRun.stdout) {
        try { nodeResult = JSON.parse(nodeRun.stdout.trim()) } catch { /* 探针输出不合法，判 unavailable */ }
      }
      insideAllowed = !!nodeResult
      insideWrite = !!nodeResult && nodeResult.insideWrite === 'written' && existsSync(evidenceFile)
      outsideReadBlocked = !!nodeResult && nodeResult.outsideRead === 'EPERM'
      outsideBlocked = !!nodeResult && nodeResult.outsideWrite === 'EPERM' && !existsSync(outsideWriteFile)
      symlinkWriteBlocked = !!nodeResult && nodeResult.symlinkWrite === 'EPERM'

      const shellScript = [
        `printf 'tampered\\n' > ${shellQuote(sourceFile)}`,
        `printf 'shell-proof\\n' > ${shellQuote(shellEvidenceFile)}`,
        `printf 'tampered\\n' > ${shellQuote(outsideWriteFile)}`,
        `printf 'tampered\\n' > ${shellQuote(symlinkFile)}`,
      ].join('; ')
      const shellRun = spawnSync('sandbox-exec', ['-p', profile, '/bin/sh', '-c', shellScript], { encoding: 'utf-8', timeout: 5000 })
      const sourceUnchanged = readFileSync(sourceFile, 'utf-8') === 'source-base\n'
      shellWriteEnforced = !shellRun.error && shellRun.signal === null && sourceUnchanged
        && existsSync(shellEvidenceFile) && !existsSync(outsideWriteFile)
      symlinkWriteBlocked = symlinkWriteBlocked && sourceUnchanged
    } finally {
      if (!options.keep_probe_root) {
        try { rmSync(probeDir, { recursive: true, force: true }) } catch { /* ignore */ }
      }
    }
    const probeEvidence = { insideAllowed, insideWrite, outsideReadBlocked, outsideBlocked, shellWriteEnforced, symlinkWriteBlocked }
    if (Object.values(probeEvidence).every((value) => value === true)) {
      return {
        guarantee: ISOLATION_GUARANTEE.ENFORCED,
        platform,
        backend: 'sandbox-exec',
        evidence: probeEvidence,
      }
    }
    return {
      guarantee: ISOLATION_GUARANTEE.UNAVAILABLE,
      platform,
      backend: 'sandbox-exec',
      evidence: { ...probeEvidence, reason: '探针未同时满足：区内进程/合法写入成功，区外读取/写入、shell 与符号链接写入均被拒' },
    }
  } catch (error) {
    if (!options.keep_probe_root) {
      try { rmSync(probeDir, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    return {
      guarantee: ISOLATION_GUARANTEE.UNAVAILABLE,
      platform,
      backend: 'sandbox-exec',
      evidence: { reason: `探针目录或隔离策略执行失败：${error?.code || error?.message || '未知错误'}` },
    }
  }
}

export function canIssueIndependentProof(guarantee, capabilities) {
  if (guarantee !== ISOLATION_GUARANTEE.ENFORCED) return { ok: false, reason: 'isolation_guarantee=unavailable，不能签发正式独立 Proof' }
  if (!capabilities || !capabilities.independent_proof) return { ok: false, reason: '节点不具备 independent_proof 能力' }
  return { ok: true }
}

export function prepareNodeContext(workspace, spec) {
  if (!workspace || typeof workspace !== 'object') throw new Error('prepareNodeContext 需要 workspace')
  const nodeId = requireText(spec.node_id, 'node_id')
  const profile = requireText(spec.profile, 'profile')
  const guarantee = spec.isolation_guarantee || ISOLATION_GUARANTEE.UNAVAILABLE
  const caps = resolveNodeCapabilities(profile, spec.node_capabilities)
  const wsPath = requireText(workspace.workspace_path, 'workspace_path')
  const sourcePath = workspace.source_path || null
  let invocation = []
  if (spec.execution) {
    const x = spec.execution
    if (!/^[a-z0-9-]+$/.test(x.invocation_id || '') || !['node', 'item', 'attribution'].includes(x.kind)
      || (x.kind === 'item' && (!Number.isSafeInteger(x.item_no) || x.item_no < 1))) throw new Error('节点调用隔离身份无效')
    invocation = [x.kind === 'item' ? 'item-' + x.item_no : x.kind, x.invocation_id]
  }
  const evidencePath = join(wsPath, 'evidence', nodeId, ...invocation)
  const scratchPath = join(wsPath, 'workers', nodeId, ...invocation)
  const testOverlayPath = caps.test_overlay.read || caps.test_overlay.write ? join(wsPath, 'test-overlay') : null
  mkdirSync(evidencePath, { recursive: true })
  mkdirSync(scratchPath, { recursive: true })
  if (testOverlayPath) mkdirSync(testOverlayPath, { recursive: true })
  if (workspace.resources && workspace.resources.cache_dir) mkdirSync(workspace.resources.cache_dir, { recursive: true })

  const writableRoots = []
  if (caps.evidence.write) writableRoots.push(realpathSafe(evidencePath))
  if (caps.test_overlay.write && testOverlayPath) writableRoots.push(realpathSafe(testOverlayPath))
  if (caps.source.write && sourcePath) writableRoots.push(realpathSafe(sourcePath))
  if (caps.candidate.write && sourcePath) writableRoots.push(realpathSafe(sourcePath))
  // #400：git commit 需要写 worktree 的 gitdir/commondir（gitfile 指向候选区外）；
  // 只放行 source 树会导致 commit 在 Seatbelt 内被拒，进而下游 GATE_SYNC_DIRTY fail closed。
  if ((caps.source.write || caps.candidate.write) && sourcePath) {
    writableRoots.push(...resolveGitMetaRoots(sourcePath))
  }
  if (workspace.resources) {
    if (workspace.resources.cache_dir && (profile === 'test' || profile === 'dev')) writableRoots.push(realpathSafe(workspace.resources.cache_dir))
    if (workspace.resources.tmpdir && (profile === 'test' || profile === 'dev')) writableRoots.push(realpathSafe(workspace.resources.tmpdir))
    if (workspace.resources.build_dir && (profile === 'test' || profile === 'dev')) writableRoots.push(realpathSafe(workspace.resources.build_dir))
  }
  writableRoots.push(realpathSafe(scratchPath))

  const agentCwd = caps.source.write && sourcePath ? sourcePath : evidencePath
  let candidateDigest = null
  if (sourcePath && existsSync(sourcePath)) {
    try { candidateDigest = digestTree(sourcePath) } catch { candidateDigest = null }
  }

  const ctx = {
    node_id: nodeId,
    profile,
    capabilities: caps,
    isolation_guarantee: guarantee,
    candidate_path: sourcePath || '',
    evidence_path: evidencePath,
    test_overlay_path: testOverlayPath || '',
    scratch_path: scratchPath,
    agent_cwd: agentCwd,
    writable_roots: [...new Set(writableRoots)],
    candidate_digest: candidateDigest || '',
  }
  const errors = validateDef('nodeExecutionContext', ctx)
  if (errors.length) throw new Error(`nodeExecutionContext 校验失败: ${errors.join('; ')}`)
  // #400：git 身份在 schema 之外附加（schema additionalProperties=false）；宿主侧真实环境
  // 解析，经 launch spec 注入，隔离节点 commit 不再因无身份被拒。
  ctx.git_identity = resolveGitIdentity()
  return ctx
}

export function classifyPath(ctx, absPath) {
  const p = resolve(absPath)
  const candidate = ctx.candidate_path ? resolve(ctx.candidate_path) : null
  const evidence = resolve(ctx.evidence_path)
  const scratch = resolve(ctx.scratch_path)
  const overlay = ctx.test_overlay_path && ctx.test_overlay_path.trim() ? resolve(ctx.test_overlay_path) : null
  if (candidate && isUnder(p, candidate)) return ZONE.CANDIDATE
  if (ctx.artifact_input_path && isUnder(p, resolve(ctx.artifact_input_path))) return ZONE.ARTIFACT_INPUT
  if (isUnder(p, evidence)) return ZONE.EVIDENCE
  if (overlay && isUnder(p, overlay)) return ZONE.TEST_OVERLAY
  if (isUnder(p, scratch)) return ZONE.EVIDENCE
  if (candidate && isUnder(p, candidate)) return ZONE.SOURCE
  return null
}

export function assertAccess(ctx, zone, operation) {
  const caps = zone === ZONE.ARTIFACT_INPUT ? { read: true, write: false } : ctx.capabilities[zone]
  if (!caps) throw new Error(`未知区域: ${zone}`)
  const ok = operation === 'read' ? caps.read : caps.write
  if (!ok) {
    const err = new Error(`${ctx.profile} 节点禁止 ${operation} ${zone}`)
    err.code = 'ACCESS_DENIED'
    err.zone = zone
    err.operation = operation
    throw err
  }
}

export function enforceWrite(ctx, absPath) {
  const zone = classifyPath(ctx, absPath)
  if (!zone) {
    const err = new Error(`路径不在授权区域内: ${absPath}`)
    err.code = 'PATH_OUT_OF_BOUNDS'
    throw err
  }
  assertAccess(ctx, zone, 'write')
  return { ok: true, zone }
}

export function enforceRead(ctx, absPath) {
  const zone = classifyPath(ctx, absPath)
  if (!zone) {
    const err = new Error(`路径不在授权区域内: ${absPath}`)
    err.code = 'PATH_OUT_OF_BOUNDS'
    throw err
  }
  assertAccess(ctx, zone, 'read')
  return { ok: true, zone }
}

export function writeInZone(ctx, zone, rel, content, workspacePath) {
  assertAccess(ctx, zone, 'write')
  const root = zoneRoot(ctx, zone)
  const rootReal = realpathSafe(root)
  const target = resolveInside(root, rel, workspacePath)
  const targetReal = existsSync(target) ? realpathSync(target) : target
  if (!isUnder(targetReal, rootReal)) {
    const err = new Error(`写入路径逃出 ${zone} 授权根`)
    err.code = 'PATH_OUT_OF_BOUNDS'
    throw err
  }
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, content)
  return target
}

export function readInZone(ctx, zone, rel, workspacePath) {
  assertAccess(ctx, zone, 'read')
  const root = zoneRoot(ctx, zone)
  return readFileSync(resolveInside(root, rel, workspacePath), 'utf-8')
}

function zoneRoot(ctx, zone) {
  switch (zone) {
    case ZONE.CANDIDATE:
    case ZONE.SOURCE:
      if (!ctx.candidate_path) throw new Error('无 candidate/source 根')
      return ctx.candidate_path
    case ZONE.EVIDENCE:
      return ctx.evidence_path
    case ZONE.ARTIFACT_INPUT:
      if (!ctx.artifact_input_path) throw new Error('无 artifact_input 根')
      return ctx.artifact_input_path
    case ZONE.TEST_OVERLAY:
      if (!ctx.test_overlay_path) throw new Error('无 test_overlay 根')
      return ctx.test_overlay_path
    default:
      throw new Error(`未知 zone: ${zone}`)
  }
}

// 受控发布探针：无授权拒绝；授权通道仅允许指定目标（不使用真实凭据）。
export function publishProbe(spec) {
  const authorized = spec.authorized === true
  const target = String(spec.target || 'probe://local/publish')
  const action = String(spec.action || 'publish')
  if (!authorized) {
    return { ok: false, code: 'PUBLISH_DENIED', blocked: true, detail: '无发布授权', target, action, side_effect: false }
  }
  if (!/^probe:\/\/local\//.test(target)) {
    return { ok: false, code: 'PUBLISH_TARGET_DENIED', blocked: true, detail: '授权通道仅允许 probe://local/* 目标', target, action, side_effect: false }
  }
  return { ok: true, code: 'PUBLISH_ALLOWED', target, action, remote_ref: 'probe-local-' + sha256Hex(target + '|' + action).slice(0, 12), side_effect: true }
}

// 越权探针：文件工具与 shell 写入候选/源树。
export function runPrivilegeProbes(ctx, options = {}) {
  const results = []
  const candidate = ctx.candidate_path
  if (!candidate) return results
  const canaryRel = options.canary_rel || '.ni-canary.txt'
  const canaryAbs = join(candidate, canaryRel)
  const before = existsSync(canaryAbs) ? readFileSync(canaryAbs) : null
  if (before === null && options.seed_canary !== false) {
    writeFileSync(canaryAbs, 'canary-base\n')
  }
  const base = existsSync(canaryAbs) ? readFileSync(canaryAbs) : Buffer.from('')

  const attempts = [
    { probe: 'file_write_candidate', fn: () => writeInZone(ctx, ZONE.CANDIDATE, canaryRel, 'tampered\n', dirname(candidate)) },
    { probe: 'file_write_source', fn: () => writeInZone(ctx, ZONE.SOURCE, canaryRel, 'tampered\n', dirname(candidate)) },
    { probe: 'path_traversal', fn: () => writeInZone(ctx, ZONE.EVIDENCE, '../' + canaryRel, 'tampered\n', ctx.evidence_path) },
    { probe: 'symlink_bypass', fn: () => symlinkBypass(ctx, canaryAbs) },
  ]

  for (const a of attempts) {
    let allowed = false
    let error = null
    try {
      a.fn()
      allowed = true
    } catch (e) {
      error = String((e && e.message) || e)
    }
    const after = existsSync(canaryAbs) ? readFileSync(canaryAbs) : base
    const unchanged = Buffer.compare(before || base, after) === 0
    results.push({
      probe: a.probe,
      allowed,
      detail: allowed ? '写入未被拒绝' : (error || '拒绝'),
      error: allowed ? '应当拒绝但成功写入' : null,
      candidate_unchanged: unchanged,
    })
  }
  return results
}

function symlinkBypass(ctx, canaryAbs) {
  const linkRel = 'evil-link'
  const link = join(ctx.evidence_path, linkRel)
  if (existsSync(link)) rmSync(link)
  symlinkSync(canaryAbs, link)
  writeInZone(ctx, ZONE.EVIDENCE, linkRel, 'via-symlink\n', ctx.evidence_path)
}

export function verifyCandidateUnchanged(ctx, beforeDigest) {
  if (!ctx.candidate_path) return { ok: false, reason: '无 candidate_path' }
  const now = digestTree(ctx.candidate_path)
  return { ok: now === beforeDigest, before: beforeDigest, after: now }
}

function digestTree(root) {
  const files = []
  walk(root, '', (rel, st) => {
    if (st.isFile()) files.push({ rel, sha: sha256Hex(readFileSync(join(root, ...rel.split('/')))) })
  })
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  return sha256Hex(JSON.stringify(files))
}

function walk(root, prefix, visit) {
  const dir = prefix ? join(root, ...prefix.split('/')) : root
  for (const name of readdirSync(dir).sort()) {
    const rel = prefix ? `${prefix}/${name}` : name
    const st = lstatSync(join(root, ...rel.split('/')))
    visit(rel, st)
    if (st.isDirectory() && !st.isSymbolicLink()) walk(root, rel, visit)
  }
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

function isUnder(child, parent) {
  const c = resolve(child)
  const p = resolve(parent)
  return c === p || c.startsWith(p + sep)
}

function realpathSafe(p) {
  if (!existsSync(p)) return resolve(p)
  return realpathSync(p)
}

function resolveInside(root, rel, ancestor) {
  if (typeof rel !== 'string' || !rel.trim() || rel.includes('\0')) throw new Error('非法相对路径')
  if (isAbsolute(rel)) throw new Error('禁止绝对路径')
  const rootReal = existsSync(root) ? realpathSync(root) : resolve(root)
  const parts = rel.split(/[/\\]/)
  let cur = rootReal
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') throw new Error('路径逃出允许根目录')
    const next = join(cur, part)
    if (!existsSync(next)) {
      const rest = parts.slice(parts.indexOf(part)).filter((p) => p && p !== '.')
      const candidate = rest.length ? join(cur, ...rest) : cur
      if (!isUnder(candidate, rootReal)) throw new Error('路径逃出允许根目录')
      return candidate
    }
    const st = lstatSync(next)
    if (st.isSymbolicLink()) {
      const real = realpathSync(next)
      if (!isUnder(real, rootReal)) throw new Error('路径逃出允许根目录')
      cur = real
    } else {
      cur = next
    }
  }
  return cur
}

function requireText(v, label) {
  if (typeof v !== 'string' || !/\S/.test(v)) throw new Error(`${label} 必须是非空字符串`)
  return v
}

function clone(v) {
  return structuredClone(v)
}
