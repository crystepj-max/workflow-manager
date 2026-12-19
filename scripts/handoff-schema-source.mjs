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
  /**
   * 来源不可核实。
   *
   * 用于「副本字节保留、但已无法说清它来自哪一版规则」的情形（例如领养时发现
   * 字节与当前真源不一致）。存在的意义是**不要编造归属**：宁可记 unknown，
   * 也不能把旧内容冒充成当前插件版本（审查第 2 轮阻断项 1）。
   */
  UNKNOWN: 'unknown',
}

const LEVEL_LABEL = {
  [SOURCE.RUN_COPY]: 'Run 私有副本（已冻结）',
  [SOURCE.PLUGIN_ASSET]: '插件分发资产',
  [SOURCE.REPO_SOURCE]: '仓库 docs 真源',
  [SOURCE.UNKNOWN]: '来源不可核实（副本字节与当前真源不一致）',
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
    // 副本的溯源以旁车记录为准（冻结态，不重算）。
    // 区分「旁车缺失」与「旁车存在但无效」：前者只是历史形态（建副本机制之前建立），
    // 后者意味着记录坏了或被改过，必须告警而不是悄悄折叠成无旁车（审查第 3 轮建议项）。
    const inspected = inspectRunSchemaProvenance(runDir)
    const prior = inspected.status === 'ok' ? inspected.record : null
    let source = prior?.source || SOURCE.RUN_COPY
    const sha256 = sha256Of(runCopyBuf)
    if (inspected.status === 'invalid') {
      warnings.push(
        `${RUN_SCHEMA_PROVENANCE_FILENAME} 不可采信（${inspected.reason}）：`
        + '来源与插件版本不再可核对，已按「来源不可核实」处理。请确认该副本是否在冻结后被改动过。',
      )
      source = SOURCE.UNKNOWN
    }
    // 旁车记录的哈希与副本不一致 ⇒ 记录不再代表这份副本，来源按不可核实处理并告警，
    // 不沿用旧版本号（否则会把当前内容冒充成旧版规则）。
    if (prior && prior.sha256 !== sha256) {
      warnings.push(
        `Run 私有 schema 副本与来源记录的哈希不一致（记录 ${prior.sha256.slice(0, 12)}… / 实际 ${sha256.slice(0, 12)}…）：`
        + '来源与插件版本不再可核对，已按「来源不可核实」处理。请确认该副本是否被改动过。',
      )
      source = SOURCE.UNKNOWN
    }
    if (source === SOURCE.UNKNOWN) {
      warnings.push(
        '本 Run 的 schema 副本来源不可核实：校验仍按该副本内容执行，但结论不附带「依据某版插件规范」的归属。',
      )
    }
    return {
      path: runCopy,
      source,
      sourceLabel: schemaSourceLabel(source),
      buffer: runCopyBuf,
      plugin_version: source === SOURCE.UNKNOWN ? null : (prior?.plugin_version ?? null),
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

/** 溯源里必须存在的字段：缺任一即视为不可用，不得当作有效冻结记录。 */
const REQUIRED_PROVENANCE_FIELDS = ['source', 'frozen_at', 'sha256']

/**
 * 读取并**校验**已落盘的副本溯源。
 *
 * 「读得到」不等于「可采信」：空对象、缺字段、非法 JSON 都会被 `?? null` 静默补成
 * 一份看起来合法的记录，从而绕过孤立副本保护（审查第 2 轮阻断项 2）。因此这里区分：
 *   - 文件不存在           → `{ status: 'missing' }`
 *   - 文件在但不可采信     → `{ status: 'invalid', reason }`
 *   - 字段齐全             → `{ status: 'ok', record }`
 *
 * 副本字节与记录的哈希一致性需由调用方结合副本内容校验（见 `provisionRunSchemaCopy`）。
 *
 * @returns {{ status: 'missing'|'invalid'|'ok', reason?: string, record?: {
 *   source: string, plugin_version: string|null, frozen_at: string,
 *   sha256: string, adopted_orphan?: boolean, note?: string } }}
 */
export function inspectRunSchemaProvenance(runDir) {
  const file = runSchemaProvenancePath(runDir)
  const buf = readIfExists(file)
  if (!buf) return { status: 'missing' }

  let rec
  try {
    rec = JSON.parse(buf.toString('utf-8'))
  } catch {
    return { status: 'invalid', reason: '来源记录不是合法 JSON' }
  }
  if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
    return { status: 'invalid', reason: '来源记录不是对象' }
  }
  const missing = REQUIRED_PROVENANCE_FIELDS.filter((k) => {
    const v = rec[k]
    return typeof v !== 'string' || v.trim() === ''
  })
  if (missing.length) {
    return { status: 'invalid', reason: `来源记录缺少必需字段：${missing.join(', ')}` }
  }

  return {
    status: 'ok',
    record: {
      source: rec.source,
      plugin_version: rec.plugin_version ?? null,
      frozen_at: rec.frozen_at,
      sha256: rec.sha256,
      adopted_orphan: rec.adopted_orphan === true,
      note: typeof rec.note === 'string' ? rec.note : null,
    },
  }
}

/**
 * 读取副本溯源（兼容旧签名）。仅当记录可采信时返回记录，否则返回 null。
 */
export function readRunSchemaProvenance(runDir) {
  const inspected = inspectRunSchemaProvenance(runDir)
  return inspected.status === 'ok' ? inspected.record : null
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
    const actualSha = existing ? sha256Of(existing) : null
    const inspected = inspectRunSchemaProvenance(runDir)

    // 复用前必须同时满足：记录可采信 + 记录的哈希与当前副本字节一致。
    // 只校验「文件存在」会让空对象或篡改后的副本沿用旧版本与冻结时间（审查第 2 轮阻断项 2）。
    if (inspected.status === 'ok') {
      if (actualSha && inspected.record.sha256 !== actualSha) {
        // 哈希不符 = 记录不再代表这份副本。此时同样是「来源不可核实」，
        // 必须与孤立副本走同一条恢复通道：否则提示让人加 --adopt-orphan-schema，
        // 加了却在读到该开关之前就抛错，操作员按指令无法恢复（审查第 3 轮阻断项）。
        if (!opts.adoptOrphan) {
          throw new Error(
            `schema 副本与来源记录的哈希不一致（${dest}）。\n`
            + `  副本当前 sha256：${actualSha}\n`
            + `  记录里 sha256：   ${inspected.record.sha256}\n`
            + '副本在冻结后被动过（或来源记录写错了），该记录不再能代表它的内容。\n'
            + '恢复方式（二选一）：\n'
            + '  1) 确认以当前副本为准并重建：删除该 run 目录后重新执行 cwf-run-init；\n'
            + '  2) 确认保留这份副本：加 --adopt-orphan-schema 重新执行（副本字节不变，'
            + '来源按能否核实分别标注，领养事实会写入 run.json）。',
          )
        }
        // 落到下方统一的领养逻辑：保留字节，按与当前真源的字节比对决定归属
        return adoptExistingCopy(runDir, dest, existing, {
          ...opts,
          adoptReason: 'hash_mismatch',
          supersededSha256: inspected.record.sha256,
          supersededSource: inspected.record.source,
        })
      }
      return {
        created: false,
        path: dest,
        source: inspected.record.source,
        sha256: actualSha ?? inspected.record.sha256,
        plugin_version: inspected.record.plugin_version,
        frozen_at: inspected.record.frozen_at,
        adopted_orphan: inspected.record.adopted_orphan === true,
        warnings: [],
      }
    }

    const why = inspected.status === 'invalid'
      ? `来源记录不可采信（${inspected.reason}）`
      : `没有配套的来源记录（${RUN_SCHEMA_PROVENANCE_FILENAME}）`
    if (!opts.adoptOrphan) {
      throw new Error(
        `检测到孤立的 schema 副本（${dest}，sha256 ${(actualSha || '未知').slice(0, 12)}…），${why}。\n`
        + '这通常意味着上一次初始化在建分支/写 run.json 之前中断，该副本「按哪一版规则冻结」已无法核实。\n'
        + '恢复方式（二选一）：\n'
        + '  1) 确认可重建：删除该 run 目录后重新执行 cwf-run-init；\n'
        + '  2) 确认保留这份副本：加 --adopt-orphan-schema 重新执行（副本字节不变，来源按能否核实分别标注）。',
      )
    }

    // 显式领养：保留副本字节不变（详见 adoptExistingCopy）
    return adoptExistingCopy(runDir, dest, existing, opts)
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
 * 显式领养既有的 schema 副本：保留字节不变，只重写来源记录。
 *
 * 归属规则的关键是：**只有字节确实等于当前真源时**，才能把来源归到当前插件版本
 * 或仓库真源；否则那只是「旧内容套上新标签」（审查第 2 轮阻断项 1）。
 *
 * 这条路径同时承担两种入口，二者都必须能走通——否则诊断给出的恢复指令失效
 * （审查第 3 轮阻断项）：
 *   - 孤立副本：有字节、无（或不完整的）来源记录；
 *   - 哈希不符：来源记录齐全但与副本字节对不上。
 *
 * @param {string} runDir
 * @param {string} dest            副本路径
 * @param {Buffer|null} existing   副本字节（保留原样）
 * @param {object} opts            透传的 provision 选项；`adoptReason` 区分入口
 */
function adoptExistingCopy(runDir, dest, existing, opts = {}) {
  const now = opts.now ? opts.now() : new Date()
  const actualSha = existing ? sha256Of(existing) : null
  const origin = pickSourceForProvision(runDir, opts)
  const bytesMatchCurrent = actualSha !== null && sha256Of(origin.buffer) === actualSha
  const hashMismatch = opts.adoptReason === 'hash_mismatch'

  const baseNote = hashMismatch
    ? `领养前来源记录与副本哈希不符（记录中为 ${String(opts.supersededSha256).slice(0, 12)}…，`
      + `归属曾记为 ${opts.supersededSource ?? '未知'}），该记录已作废。`
    : ''

  const provenance = bytesMatchCurrent
    ? {
        source: origin.source,
        plugin_version: origin.plugin_version,
        sha256: actualSha,
        frozen_at: now.toISOString(),
        adopted_orphan: true,
        note: baseNote + '领养时副本字节与当前真源一致，来源可如实归到当前真源层级。',
      }
    : {
        // 字节与当前真源不同：来源不可核实，如实标 unknown，绝不冒充当前版本
        source: SOURCE.UNKNOWN,
        plugin_version: null,
        sha256: actualSha,
        frozen_at: now.toISOString(),
        adopted_orphan: true,
        note: baseNote
          + '领养时副本字节与当前真源不一致：该副本的原来源已不可核实，故来源记为 unknown；'
          + '内容沿用中断前版本，审计时以 sha256 为准。',
      }
  writeRunSchemaProvenance(runDir, provenance)

  const what = hashMismatch ? '哈希不符的副本' : '孤立副本'
  return {
    created: false,
    path: dest,
    source: provenance.source,
    sha256: actualSha,
    plugin_version: provenance.plugin_version,
    frozen_at: provenance.frozen_at,
    adopted_orphan: true,
    warnings: [
      bytesMatchCurrent
        ? `已按 --adopt-orphan-schema 领养${what}：副本字节与当前真源一致，来源如实记为当前真源层级。`
        : `已按 --adopt-orphan-schema 领养${what}：副本字节与当前真源**不一致**，来源无法核实，已记为 unknown；`
          + '该副本按旧内容冻结，审计时以 sha256 为准。',
    ],
  }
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
