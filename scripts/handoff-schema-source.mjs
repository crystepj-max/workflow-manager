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

/** 副本溯源旁车文件名（与副本同步落盘，避免孤立副本丢失来源）。 */
export const RUN_SCHEMA_PROVENANCE_FILENAME = 'handoff.schema.provenance.json'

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
 * 副本的溯源旁车文件路径。
 *
 * 溯源必须与副本**同步落盘**：若只写进 `run.json`，一旦初始化在「写完副本、尚未写
 * run.json」之间中断，重试就会把这份孤立副本当成已冻结，却再也说不出它来自哪版规则
 * （审查阻断项 2）。旁车与副本同目录同级，随归档一起保留。
 */
export function runSchemaProvenancePath(runDir) {
  return join(runDir, RUN_SCHEMA_PROVENANCE_FILENAME)
}

/**
 * 列出插件分发的 schema 资产候选（按确定性顺序）。
 *
 * 解析依据（按优先级）：
 *   - `CWF_PLUGIN_SCHEMA` 显式指定（测试与运维排障用，不写进产品默认路径）
 *   - `<仓库>/packages/dsh-visual-workflow/dist/handoff.schema.json`（本仓开发/自用）
 *   - 已安装插件目录：`$DSH_HOME`、`~/.dsh`、`~/.dsh-workflow-dev` 下的
 *     `profiles/<name>/node_modules/dsh-visual-workflow/dist/`（profile 名排序，保证可复现）
 *
 * 返回候选的绝对路径列表；调用方逐个读取并判定是否可用。
 */
export function pluginSchemaCandidates({ repoRoot = null, env = process.env } = {}) {
  const candidates = []
  const explicit = env.CWF_PLUGIN_SCHEMA
  if (explicit) candidates.push(resolve(explicit))
  if (repoRoot) candidates.push(join(repoRoot, 'packages', 'dsh-visual-workflow', 'dist', RUN_SCHEMA_FILENAME))

  const homes = [env.DSH_HOME, join(homedirSafe(), '.dsh'), join(homedirSafe(), '.dsh-workflow-dev')]
    .filter(Boolean)
    .map((h) => resolve(h))
  for (const home of new Set(homes)) {
    const profilesDir = join(home, 'profiles')
    if (!existsSync(profilesDir)) continue
    // 排序：readdir 顺序随文件系统而变，而版本必须与「实际选中的资产」同源，
    // 因此候选顺序也须确定性，避免同一环境两次解析拿到不同来源。
    for (const name of readdirSafe(profilesDir).sort()) {
      candidates.push(join(profilesDir, name, 'node_modules', 'dsh-visual-workflow', 'dist', RUN_SCHEMA_FILENAME))
    }
  }
  return candidates
}

/**
 * 读取某个资产路径所属插件包的版本。
 *
 * **版本必须与资产同源**：从资产路径 `<pkg>/dist/handoff.schema.json` 回到 `<pkg>/package.json`，
 * 而不是独立扫描「第一个有 version 的包」——后者在多个 profile 安装了不同版本时，
 * 会把资产哈希归到错误版本（审查阻断项 1）。
 *
 * @returns {string|null} 读不到或不合法时返回 null，不编造
 */
export function pluginVersionForAsset(assetPath) {
  if (!assetPath) return null
  const pkgPath = join(dirname(assetPath), '..', 'package.json')
  const buf = readIfExists(pkgPath)
  if (!buf) return null
  try {
    const pkg = JSON.parse(buf.toString('utf-8'))
    return pkg && pkg.version ? String(pkg.version) : null
  } catch {
    return null
  }
}

/**
 * 定位插件分发的 schema 资产。
 *
 * 返回的 `plugin_version` 与 `path` **同源**（来自同一个插件包）。
 * 找不到返回 null（由调用方决定回落或 fail closed）。
 */
export function locatePluginSchema({ repoRoot = null, env = process.env } = {}) {
  for (const candidate of pluginSchemaCandidates({ repoRoot, env })) {
    const buf = readIfExists(candidate)
    if (buf) return { path: candidate, buffer: buf, plugin_version: pluginVersionForAsset(candidate) }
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

/**
 * 解析本次校验应当使用的 schema。
 *
 * @param {string} runDir  run 产物目录（`<主检出>/.agent-runs/<run_id>`）
 * @param {{ pluginLocator?: Function, repoRoot?: string|null }} [opts]
 * @returns {{
 *   path: string|null, source: string|null, sourceLabel: string, buffer: Buffer|null,
 *   plugin_version: string|null, frozen: boolean, warnings: string[], failReason: string|null
 * }}
 */
export function resolveSchemaForRun(runDir, opts = {}) {
  const warnings = []
  const repo = opts.repoRoot !== undefined ? opts.repoRoot : resolve(runDir, '..', '..')

  // 1. run 私有副本：存在即用（冻结是设计意图，不与真源比对）
  const runCopy = runSchemaCopyPath(runDir)
  const runCopyBuf = readIfExists(runCopy)
  if (runCopyBuf) {
    // 副本的溯源以旁车记录为准（冻结态，不重算）
    const prior = readRunSchemaProvenance(runDir)
    return {
      path: runCopy,
      source: prior?.source || SOURCE.RUN_COPY,
      sourceLabel: schemaSourceLabel(SOURCE.RUN_COPY),
      buffer: runCopyBuf,
      plugin_version: prior?.plugin_version ?? null,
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
        plugin_version: plugin.plugin_version ?? pluginVersionForAsset(plugin.path),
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
 * 读取已落盘的副本溯源。
 * @returns {null | { source: string, plugin_version: string|null, frozen_at: string|null, sha256: string|null }}
 */
export function readRunSchemaProvenance(runDir) {
  const buf = readIfExists(runSchemaProvenancePath(runDir))
  if (!buf) return null
  try {
    const rec = JSON.parse(buf.toString('utf-8'))
    if (!rec || typeof rec !== 'object') return null
    return {
      source: rec.source ?? null,
      plugin_version: rec.plugin_version ?? null,
      frozen_at: rec.frozen_at ?? null,
      sha256: rec.sha256 ?? null,
    }
  } catch {
    return null
  }
}

/**
 * 建立 run 私有副本（仅在不存在时写入；已存在绝不覆盖——冻结）。
 *
 * 溯源与副本**同步落盘**（旁车文件）。已存在副本时：
 *   - 有旁车溯源 → 幂等复用，如实返回当时的来源（冻结态，不重算）；
 *   - 无旁车溯源 → 这是「写完副本、还没写溯源就中断」的孤立副本，其来源已不可追溯。
 *     抛可恢复错误并要求人工确认，而不是静默返回一份来源失真的记录（审查阻断项 2）。
 *
 * @param {string} runDir
 * @param {{ repoRoot?: string, pluginLocator?: Function, now?: () => Date, adoptOrphan?: boolean }} [opts]
 */
export function provisionRunSchemaCopy(runDir, opts = {}) {
  const dest = runSchemaCopyPath(runDir)
  if (existsSync(dest)) {
    const existing = readIfExists(dest)
    const prior = readRunSchemaProvenance(runDir)
    if (prior) {
      return {
        created: false,
        path: dest,
        source: prior.source || SOURCE.RUN_COPY,
        sha256: existing ? sha256Of(existing) : prior.sha256,
        plugin_version: prior.plugin_version,
        frozen_at: prior.frozen_at,
        warnings: [],
      }
    }
    if (!opts.adoptOrphan) {
      const actual = existing ? sha256Of(existing).slice(0, 12) : '未知'
      throw new Error(
        `检测到孤立的 schema 副本（${dest}，sha256 ${actual}…），但没有配套的来源记录`
        + `（${RUN_SCHEMA_PROVENANCE_FILENAME}）。这通常意味着上一次初始化在建分支/写 run.json 之前中断，`
        + '该副本「按哪一版规则冻结」已无法核实。\n'
        + '恢复方式（二选一）：\n'
        + '  1) 确认可重建：删除该 run 目录后重新执行 cwf-run-init；\n'
        + '  2) 确认保留这份副本：加 --adopt-orphan-schema 重新执行，将按当前真源重新记录来源并保留副本字节不变。',
      )
    }
    // 显式领养：保留副本字节不变，用当前真源补记来源。
    // 这里不能复用 resolveSchemaForRun —— 它会因副本已存在而短路成 run_copy，
    // 把「重建时依据的是什么」抹掉。领养记录的价值就在于如实标出真源层级。
    const now = opts.now ? opts.now() : new Date()
    const origin = pickSourceForProvision(runDir, opts)
    const orphanSha = existing ? sha256Of(existing) : null
    writeRunSchemaProvenance(runDir, {
      source: origin.source,
      plugin_version: origin.plugin_version,
      sha256: orphanSha,
      frozen_at: now.toISOString(),
      adopted_orphan: true,
      note: '来源为领养时按当前真源补记；副本字节沿用中断前的旧内容，可能与当前真源不一致。',
    })
    return {
      created: false,
      path: dest,
      source: origin.source,
      sha256: orphanSha,
      plugin_version: origin.plugin_version,
      frozen_at: now.toISOString(),
      warnings: [
        '已按 --adopt-orphan-schema 领养孤立副本：副本字节未变，来源按当前真源补记为重建记录；'
        + '该副本内容沿用中断前版本，审计时以 sha256 为准。',
      ],
    }
  }

  const now = opts.now ? opts.now() : new Date()
  const picked = pickSourceForProvision(runDir, opts)
  const { buffer: chosen, source, plugin_version: pluginVersion, warnings } = picked

  const sha256 = sha256Of(chosen)
  const frozenAt = now.toISOString()
  mkdirSync(dirname(dest), { recursive: true })
  // 先写副本、再写溯源：即便在两步之间中断，缺失的也是溯源（可被识别为孤立副本），
  // 而不是「有溯源但没有副本」这种会误导成已冻结的记录。
  writeFileSync(dest, chosen)
  writeRunSchemaProvenance(runDir, {
    source,
    plugin_version: pluginVersion,
    sha256,
    frozen_at: frozenAt,
  })

  return {
    created: true,
    path: dest,
    source,
    sha256,
    plugin_version: pluginVersion,
    frozen_at: frozenAt,
    warnings,
  }
}

function writeRunSchemaProvenance(runDir, record) {
  writeFileSync(
    runSchemaProvenancePath(runDir),
    JSON.stringify({ ...record, recorded_at: new Date().toISOString() }, null, 2) + '\n',
  )
}

/**
 * 按真源优先级选出「用于建立副本」的那一份，并给出与之同源的版本。
 *
 * 顺序与 `resolveSchemaForRun` 的第 2/3 级一致：插件资产（本仓内须与 docs 哈希一致）
 * → 仓库 docs → 抛错。**版本必须跟随实际选中的资产**，不能另找「第一个有版本的包」。
 */
function pickSourceForProvision(runDir, opts = {}) {
  const repo = opts.repoRoot !== undefined ? opts.repoRoot : resolve(runDir, '..', '..')
  const locate = opts.pluginLocator || locatePluginSchema
  const plugin = locate({ repoRoot: repo })
  const repoBuf = readIfExists(join(repo, REPO_SCHEMA_RELPATH))
  const warnings = []

  if (plugin && plugin.buffer) {
    if (repoBuf && sha256Of(plugin.buffer) !== sha256Of(repoBuf)) {
      warnings.push(
        '插件分发的 schema 与仓库 docs 真源不一致（插件资产可能滞后）：建立副本时改用仓库真源。'
        + '请重新构建插件（npm run build）后再试。',
      )
    } else {
      return {
        buffer: plugin.buffer,
        source: SOURCE.PLUGIN_ASSET,
        // 版本与资产同源：取自实际选中资产所属的插件包
        plugin_version: plugin.plugin_version ?? pluginVersionForAsset(plugin.path),
        warnings,
      }
    }
  }

  if (repoBuf) {
    return { buffer: repoBuf, source: SOURCE.REPO_SOURCE, plugin_version: null, warnings }
  }

  throw new Error(
    '无法建立 Run 私有 schema 副本：未找到插件分发资产或仓库 docs 真源。'
    + '请确认插件已正确安装，或当前仓库含 ' + REPO_SCHEMA_RELPATH + '。',
  )
}
