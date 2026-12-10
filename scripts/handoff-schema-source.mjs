// handoff schema 真源解析与 run 私有副本管理（WFM-79）
//
// 背景：旧实现把 schema 预置副本写到「所有 Run 共用」的 `.agent-runs/schema/`，
// 每次 `cwf-run-init` 都用当时的仓库快照覆盖写一次。于是校验依据的规则版本取决于
// 「谁最后初始化了 Run」，而不是该任务自己的规范版本——跨 Run 互相污染、跑到一半
// 被换规则、归档后复核失真。
//
// 本模块落实 WFM-79 裁定：真源跟着插件走；任务启动时复制一份**只属于自己**的副本并
// 全程冻结；真源只负责副本的合法来源与升级入口，不参与运行期实时比对。
//
// 解析顺序（逐级尝试，采用第一条**来源可验证**的）：
//   1. run 私有副本          — 存在即用；冻结是设计意图，不再与真源比对
//   2. 插件 dist 资产        — 本仓内若 docs 真源同时存在，须哈希一致才采用；
//                              不一致则跳过本级并告警（否则只是把影子从
//                              `.agent-runs/schema/` 挪到 dist，缺陷换位置没消除）
//   3. 仓库 docs 真源        — 本仓权威；也是外仓库无插件资产时的兜底
//   4. 全部不可用            — fail closed，不降级、不猜测
//
// 历史 Run（无私有副本）按第 2/3 级回落校验，并**标注为非冻结校验**：当时代的规则
// 已不可追溯，补造副本等于伪造溯源（规格 R-5）。
//
// 溯源只写 `run.json`，不改 schema 信封，因此不影响 `record_version`（规格 R-6）。

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** 私有副本文件名（位于 run 目录内，随归档一起保留）。 */
export const RUN_SCHEMA_FILENAME = 'handoff.schema.json'

/** 仓库 docs 中 schema 的相对路径（本仓权威真源位置）。 */
export const REPO_SCHEMA_RELPATH = 'docs/design/construction-workflow/handoff.schema.json'

/** 来源级别标识。写入 run.json 供事后核对。 */
export const SOURCE = {
  /** 本 Run 私有副本；冻结态，可信度最高。 */
  RUN_COPY: 'run_copy',
  /** 插件分发资产。 */
  PLUGIN_ASSET: 'plugin_asset',
  /** 仓库 docs 真源。 */
  REPO_SOURCE: 'repo_source',
}

const LEVEL_LABEL = {
  [SOURCE.RUN_COPY]: 'Run 私有副本（已冻结）',
  [SOURCE.PLUGIN_ASSET]: '插件分发资产',
  [SOURCE.REPO_SOURCE]: '仓库 docs 真源',
}

export function schemaSourceLabel(level) {
  return LEVEL_LABEL[level] || String(level || '未知来源')
}

function sha256Of(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function readIfExists(file) {
  try {
    if (!existsSync(file)) return null
    return readFileSync(file)
  } catch {
    return null
  }
}

/** run 目录内的私有副本路径。 */
export function runSchemaCopyPath(runDir) {
  return join(runDir, RUN_SCHEMA_FILENAME)
}

/**
 * 定位插件分发的 schema 资产。
 *
 * 解析依据（按优先级）：
 *   - `CWF_PLUGIN_SCHEMA` 显式指定（测试与运维排障用，不写进产品默认路径）
 *   - `<仓库>/packages/dsh-visual-workflow/dist/handoff.schema.json`（本仓开发/自用）
 *   - 已安装插件目录：`$DSH_HOME`、`~/.dsh`、`~/.dsh-workflow-dev` 下的
 *     `profiles/<name>/node_modules/dsh-visual-workflow/dist/`
 *
 * 找不到返回 null（由调用方决定回落或 fail closed）。
 */
export function locatePluginSchema({ repoRoot = null, env = process.env } = {}) {
  const explicit = env.CWF_PLUGIN_SCHEMA
  if (explicit) {
    const buf = readIfExists(resolve(explicit))
    if (buf) return { path: resolve(explicit), buffer: buf }
  }

  const candidates = []
  if (repoRoot) candidates.push(join(repoRoot, 'packages', 'dsh-visual-workflow', 'dist', RUN_SCHEMA_FILENAME))

  const homes = [env.DSH_HOME, join(homedirSafe(), '.dsh'), join(homedirSafe(), '.dsh-workflow-dev')]
    .filter(Boolean)
    .map((h) => resolve(h))
  for (const home of new Set(homes)) {
    const profilesDir = join(home, 'profiles')
    if (!existsSync(profilesDir)) continue
    for (const name of readdirSafe(profilesDir)) {
      candidates.push(join(profilesDir, name, 'node_modules', 'dsh-visual-workflow', 'dist', RUN_SCHEMA_FILENAME))
    }
  }

  for (const candidate of candidates) {
    const buf = readIfExists(candidate)
    if (buf) return { path: candidate, buffer: buf }
  }
  return null
}

function homedirSafe() {
  try {
    return homedir()
  } catch {
    return process.env.HOME || '.'
  }
}

function readdirSafe(dir) {
  // 与 readIfExists 同风格：目录不可读时返回空，由上层回落
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

/** 插件版本（读已安装包的 package.json；不可得时返回 null，不编造）。 */
export function locatePluginVersion({ repoRoot = null, env = process.env } = {}) {
  const candidates = []
  if (repoRoot) candidates.push(join(repoRoot, 'packages', 'dsh-visual-workflow', 'package.json'))
  const homes = [env.DSH_HOME, join(homedirSafe(), '.dsh'), join(homedirSafe(), '.dsh-workflow-dev')]
    .filter(Boolean)
    .map((h) => resolve(h))
  for (const home of new Set(homes)) {
    const profilesDir = join(home, 'profiles')
    if (!existsSync(profilesDir)) continue
    for (const name of readdirSafe(profilesDir)) {
      candidates.push(join(profilesDir, name, 'node_modules', 'dsh-visual-workflow', 'package.json'))
    }
  }
  for (const file of candidates) {
    const buf = readIfExists(file)
    if (!buf) continue
    try {
      const pkg = JSON.parse(buf.toString('utf-8'))
      if (pkg && pkg.version) return String(pkg.version)
    } catch {
      // 坏文件继续找下一个
    }
  }
  return null
}

/**
 * 解析本次校验应当使用的 schema。
 *
 * @param {string} runDir  run 产物目录（`<主检出>/.agent-runs/<run_id>`）
 * @param {{ pluginLocator?: Function, repoRoot?: string|null }} [opts]
 * @returns {{
 *   path: string|null, source: string|null, sourceLabel: string, buffer: Buffer|null,
 *   frozen: boolean, warnings: string[], failReason: string|null
 * }}
 */
export function resolveSchemaForRun(runDir, opts = {}) {
  const warnings = []
  const repo = opts.repoRoot !== undefined ? opts.repoRoot : resolve(runDir, '..', '..')

  // 1. run 私有副本：存在即用（冻结是设计意图，不与真源比对）
  const runCopy = runSchemaCopyPath(runDir)
  const runCopyBuf = readIfExists(runCopy)
  if (runCopyBuf) {
    return {
      path: runCopy,
      source: SOURCE.RUN_COPY,
      sourceLabel: schemaSourceLabel(SOURCE.RUN_COPY),
      buffer: runCopyBuf,
      frozen: true,
      warnings,
      failReason: null,
    }
  }

  // 2. 插件资产；本仓内须与 docs 真源哈希一致
  const locate = opts.pluginLocator || locatePluginSchema
  const plugin = locate({ repoRoot: repo })
  const repoBuf = readIfExists(join(repo, REPO_SCHEMA_RELPATH))
  if (plugin && plugin.buffer) {
    if (repoBuf && sha256Of(plugin.buffer) !== sha256Of(repoBuf)) {
      warnings.push(
        '插件分发的 schema 与仓库 docs 真源不一致（插件资产可能滞后）：已跳过插件资产，按仓库真源校验。'
        + '请重新构建插件（npm run build）后再试。',
      )
    } else {
      return {
        path: plugin.path,
        source: SOURCE.PLUGIN_ASSET,
        sourceLabel: schemaSourceLabel(SOURCE.PLUGIN_ASSET),
        buffer: plugin.buffer,
        frozen: false,
        warnings,
        failReason: null,
      }
    }
  }

  // 3. 仓库 docs 真源
  if (repoBuf) {
    return {
      path: join(repo, REPO_SCHEMA_RELPATH),
      source: SOURCE.REPO_SOURCE,
      sourceLabel: schemaSourceLabel(SOURCE.REPO_SOURCE),
      buffer: repoBuf,
      frozen: false,
      warnings,
      failReason: null,
    }
  }

  // 4. fail closed
  return {
    path: null,
    source: null,
    sourceLabel: '不可用',
    buffer: null,
    frozen: false,
    warnings,
    failReason:
      '无法定位 handoff schema 真源：未找到 Run 私有副本、插件分发资产或仓库 docs 真源。'
      + '请确认插件已正确安装（dist 内含 handoff.schema.json），或当前仓库含 '
      + REPO_SCHEMA_RELPATH + '。',
  }
}

/**
 * 建立 run 私有副本（仅在不存在时写入；已存在绝不覆盖——冻结）。
 * 返回写入情况与溯源信息，供 `cwf-run-init` 写进 run.json。
 *
 * @param {string} runDir
 * @param {{ repoRoot?: string, pluginLocator?: Function, now?: () => Date }} [opts]
 */
export function provisionRunSchemaCopy(runDir, opts = {}) {
  const dest = runSchemaCopyPath(runDir)
  if (existsSync(dest)) {
    // 幂等复用：已有副本一律不动（冻结）
    const existing = readIfExists(dest)
    return {
      created: false,
      path: dest,
      source: SOURCE.RUN_COPY,
      sha256: existing ? sha256Of(existing) : null,
      plugin_version: null,
      frozen_at: null,
      warnings: [],
    }
  }

  const now = opts.now ? opts.now() : new Date()
  const repo = opts.repoRoot !== undefined ? opts.repoRoot : resolve(runDir, '..', '..')
  const locate = opts.pluginLocator || locatePluginSchema
  const plugin = locate({ repoRoot: repo })
  const repoBuf = readIfExists(join(repo, REPO_SCHEMA_RELPATH))
  const warnings = []

  let chosen = null
  let source = null
  if (plugin && plugin.buffer) {
    if (repoBuf && sha256Of(plugin.buffer) !== sha256Of(repoBuf)) {
      warnings.push(
        '插件分发的 schema 与仓库 docs 真源不一致（插件资产可能滞后）：建立副本时改用仓库真源。'
        + '请重新构建插件（npm run build）后再试。',
      )
      chosen = repoBuf
      source = SOURCE.REPO_SOURCE
    } else {
      chosen = plugin.buffer
      source = SOURCE.PLUGIN_ASSET
    }
  } else if (repoBuf) {
    chosen = repoBuf
    source = SOURCE.REPO_SOURCE
  }

  if (!chosen) {
    throw new Error(
      '无法建立 Run 私有 schema 副本：未找到插件分发资产或仓库 docs 真源。'
      + '请确认插件已正确安装，或当前仓库含 ' + REPO_SCHEMA_RELPATH + '。',
    )
  }

  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, chosen)

  return {
    created: true,
    path: dest,
    source,
    sha256: sha256Of(chosen),
    plugin_version: source === SOURCE.PLUGIN_ASSET ? locatePluginVersion({ repoRoot: repo }) : null,
    frozen_at: now.toISOString(),
    warnings,
  }
}
