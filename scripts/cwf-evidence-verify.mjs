#!/usr/bin/env node
// 证据链机器校验引擎（契约 §8.3 九项呈递/签收前校验 + ⑩ 时间序 + ⑪ feedback 磁盘复核；M2 验收三态）
// 用法：node scripts/cwf-evidence-verify.mjs <runDir>
//   编程调用：verifyEvidenceChain(runDir, { live, timepoint, acceptancePackage, runState })
//     timepoint        —— 强制 ④ 的判定时点：'live'（签收前，比实况）| 'snapshot'（签收后，比签收快照）
//                         缺省按验收包自身 status 自动判定（既有行为）
//     acceptancePackage—— 注入本轮待写的验收包（尚未落盘）
//     runState         —— 注入本轮待写的 run（内存已刷新，尚未落盘）
//   accept / conditional_pass 均要求 review approve + test pass（有条件通过 ≠ 知情接受未达标）
// 输出逐项 JSON 判定；exit 0 全部通过，exit 1 任一失败

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, posix } from 'node:path'
import { pathToFileURL } from 'node:url'

const STAGE_MAP = {
  requirements_baseline: 'requirements',
  design_package: 'design',
  dev_handoff: 'dev',
  review_proof: 'review',
  test_proof: 'test',
}

// 存在性分层（CHORE-110 / 契约 §8.3）：这四类前置引用允许缺失，缺失须在
// assembled.evidence_gaps 声明并经人工知情批准；dev_handoff 与 checkpoint 恒必填。
const MISSABLE = {
  requirements_baseline: 'requirements_baseline_ref',
  design_package: 'design_package_ref',
  review_proof: 'review_proof_ref',
  test_proof: 'test_proof_ref',
}

function liveState(runDir, run) {
  // Proof 绑定比对的实况源：不信任 run.json 可变缓存（§7.3）。
  // 归档态检测（PR #132 Review）：run 已归档到主检出时实况分支 ≠ run.work_branch，
  // 不得拿主检出的 HEAD/分支去比对开发期 proof——回退 run.json 历史值
  const wt = join(runDir, '..', '..')
  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: wt, encoding: 'utf-8' }).trim()
    if (branch !== run.work_branch) return null
    return {
      head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: wt, encoding: 'utf-8' }).trim(),
      branch,
    }
  } catch {
    return null
  }
}

function liveTarget(runDir, run) {
  // 实况 target HEAD（防 checkpoint 过期：自记录后 target 再前进须拦截）
  const wt = join(runDir, '..', '..')
  try {
    execFileSync('git', ['fetch', 'origin', run.base_ref], { cwd: wt, stdio: 'pipe' })
    return execFileSync('git', ['rev-parse', `origin/${run.base_ref}`], { cwd: wt, encoding: 'utf-8' }).trim()
  } catch {
    return null // 离线/归档态：跳过实况比对
  }
}

const isRevisionLike = (sha) => typeof sha === 'string' && /^[0-9a-fA-F]{4,40}$/.test(sha)

function existsAtRevision(cwd, revision, file) {
  try {
    execFileSync('git', ['cat-file', '-e', `${revision}:${file}`], { cwd, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

function isTreeAtRevision(cwd, revision, path) {
  try {
    return execFileSync('git', ['cat-file', '-t', `${revision}:${path}`], {
      cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() === 'tree'
  } catch {
    return false
  }
}

// 交付范围的分隔符：dev_handoff.changes[].area 常写成「a.mjs、b.mjs」「x.json + y.json」这类并列形态
const AREA_SEPARATORS = /[、,，;；+＋]|\sand\s/

// 行内说明的括号：**只认紧跟分隔符/串尾的那一段**（行尾说明），不碰路径自带的括号。
// 必须在切分隔符**之前**剥：说明文字里本身可能含「+」「、」「,」等分隔符
// （真实样本：`client.js（合并 + 收敛）`）。先切后剥会把真路径切碎。
function stripTrailingNote(text) {
  // 用带 lookahead 的循环逐步剥「行尾说明」，允许一句里跟多条（如 `a.mjs（x）（y）`）
  const sepTail = String.raw`[、,，;；+＋]|\sand\s`
  const re = new RegExp(String.raw`[（(][^（()）]*[)）]\s*(?=$|${sepTail})`, 'g')
  let out = text
  for (let i = 0; i < 8; i++) {
    const next = out.replace(re, ' ')
    if (next === out) break
    out = next
  }
  return out
}

// 从 area 文本解析候选路径：剥行尾说明 → 拆并列分隔符 → 去反引号与空白
export function parseAreaPaths(area) {
  const pieces = stripTrailingNote(String(area ?? ''))
    .split(AREA_SEPARATORS)
    .map(part => part.trim().replace(/^`+|`+$/g, '').trim())
    .filter(Boolean)
  // 并列写法常把同目录下的文件简写成裸文件名（如 `a/b.mjs、c.mjs`）。
  // 裸名本身在仓库根不存在，若不补前缀就会漏掉真实交付文件——按前一个片段所在目录
  // 展开为候选，交由「快照上是否存在」这一步去伪（同名文件多处存在时都会成为候选，
  // 这是刻意的宽进：宁可多认，也不能把真交付物漏掉而不报删除）。
  const out = []
  let lastDir = ''
  for (const piece of pieces) {
    if (piece.includes('/')) {
      out.push(piece)
      lastDir = piece.slice(0, piece.lastIndexOf('/'))
      continue
    }
    if (!lastDir) { out.push(piece); continue }
    // Git 对象树路径恒用正斜杠；Windows 上 path.join 会产生反斜杠，git cat-file 找不到，
    // 导致同目录简写的第二个文件在删除检测里被漏报（PR #399 审查 B-1）。
    out.push(posix.join(lastDir, piece), piece)
  }
  return out
}

// WFM-80 实质变化判据：本任务**声明的**交付文件在当前 target 上是否已被删除。
// 交付范围取自 dev_handoff.payload.changes[].area 声明，不用 git diff 推导——
// diff 只回答「这条分支碰过哪些文件」，「谁碰过算谁交付」会把历史提交顺手扫到的无关文件
// 当成交付物（实测会误伤 cwf-74-r1 / loc-023-r1）。声明里解析出、且在签收快照上真实存在的
// 路径才算交付物；只有「被删除」算实质变化，内容漂移不算（本仓主干持续演进，那属常态）。
export function deliveredFilesDeletedByTarget(runDir, snapshotHead, targetHead, devHandoff) {
  if (!isRevisionLike(snapshotHead)) return { ok: false, reason: '签收快照 verified_head 不可用' }
  if (!isRevisionLike(targetHead)) return { ok: false, reason: '当前 target 不可得' }
  const changes = devHandoff?.payload?.changes
  if (!Array.isArray(changes) || changes.length === 0) {
    return { ok: false, reason: 'dev_handoff 未声明 changes（无法确定交付范围）' }
  }
  const cwd = join(runDir, '..', '..')
  // 先确认两个 revision 在本仓可达：否则每个路径都会判「不存在」，
  // 把「快照/目标不可达」误报成「交付范围解析不出文件」，误导排障方向。
  const revExists = (rev) => {
    try {
      execFileSync('git', ['cat-file', '-e', `${rev}^{commit}`], { cwd, stdio: 'ignore' })
      return true
    } catch { return false }
  }
  if (!revExists(snapshotHead)) return { ok: false, reason: '签收快照在本仓不可达（无法比对交付物）' }
  if (!revExists(targetHead)) return { ok: false, reason: '当前 target 在本仓不可达（无法比对交付物）' }
  const declared = [...new Set(changes.flatMap(c => parseAreaPaths(c?.area)))]
  // 声明文本里含描述性片段（如「修复（审查 R1）」）与目录形态（如 `scripts/test`）：
  // 只保留签收快照上真实存在的**文件**路径。目录不展开——它多表示「本任务涉及这一带」而非
  // 交付物本身，展开会把目录内他人新增/删除的文件算成本任务交付（实测 chore-110 的
  // `scripts/test` 会因此多报 1 个删除）。
  const delivered = declared.filter(f => existsAtRevision(cwd, snapshotHead, f) && !isTreeAtRevision(cwd, snapshotHead, f))
  if (delivered.length === 0) {
    return { ok: false, reason: 'dev_handoff 声明的 changes 未解析出可核对的交付文件' }
  }
  // 原交付文件被同名目录替换时，git cat-file -e 对目录也返回成功，若只看「存在」会漏报删除
  // （PR #399 审查 B-2）。target 侧同样排除 tree，才算真正的文件删除。
  const deleted = delivered.filter(f => !existsAtRevision(cwd, targetHead, f) || isTreeAtRevision(cwd, targetHead, f))
  // 解析不出真实文件的**声明条目**必须可数：否则「声明了 6 条、实际只核对 3 条」看不出来。
  // 计的是 changes 条目而非候选路径——裸名前缀补全会产生派生候选（`zh.json + en.json` 会多出
  // 裸名 `en.json`），按候选计会把噪声算成「未解析的声明」，数字既会虚高也会与文案单位不符。
  const resolvedPerEntry = (c) => parseAreaPaths(c?.area)
    .some(f => existsAtRevision(cwd, snapshotHead, f) && !isTreeAtRevision(cwd, snapshotHead, f))
  const unresolvedEntries = changes.filter(c => !resolvedPerEntry(c)).length
  return { ok: true, deleted, total: delivered.length, unresolved: unresolvedEntries, declaredEntries: changes.length }
}

function commitDateOf(runDir, sha) {
  // 取 git 自证的 author 日期（rebase/amend 只改 committer，author 更抗改写）。
  // 非十六进制直接拒查：避免把记录里的字符串当 revision 表达式传给 git。取不到返回 NaN，由 ⑩ 显式报「未评估」
  if (typeof sha !== 'string' || !/^[0-9a-fA-F]{4,40}$/.test(sha)) return NaN
  try {
    const out = execFileSync('git', ['show', '-s', '--format=%aI', sha], {
      cwd: join(runDir, '..', '..'), encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    return Date.parse(out)
  } catch {
    return NaN
  }
}

function loadJson(p) {
  return JSON.parse(readFileSync(p, 'utf-8'))
}

// TIME_POINTS：④ 的判定时点。null/undefined = 按验收包自身 status 自动判定（既有行为）。
//   live     —— 强制按「签收前」判：Proof 必须绑定**实况** HEAD/target。签收动作本身要用这一档。
//   snapshot —— 强制按「签收后」判：Proof 必须绑定**签收快照**，并做交付物删除检测（收口用）。
// 由调用方显式指定的理由：WFM-73 的写入路径要把「本轮待写 payload」注入引擎（否则 ⑫⑬⑭ 以
// decided 为前提的判定会退化成 N/A），但注入 decided 会让自动分流误判为「已签收」，
// 使签收那一刻失去实况校验（WFM-73 §17）。故时点必须能被调用方显式覆盖。
export const TIME_POINTS = ['live', 'snapshot']

export function verifyEvidenceChain(runDir, {
  live = null,
  timepoint = null,
  acceptancePackage = null,
  runState = null,
} = {}) {
  // live：实况 HEAD/branch 注入（测试）或缺省从 git 读取——Proof 绑定比对以实况为准，不信任 run.json 缓存
  // timepoint：强制 ④ 的判定时点（见 TIME_POINTS）；缺省按验收包 status 自动判定
  // acceptancePackage：注入本轮待写的验收包（尚未落盘）；缺省读 index.json 指向的盘上记录
  // runState：注入本轮待写的 run 状态（内存已刷新 current_head/stage/attempt，尚未落盘）
  const checks = []
  const check = (id, name, ok, detail) => checks.push({ id, name, ok, detail })

  if (timepoint !== null && !TIME_POINTS.includes(timepoint)) {
    check('chain', '时点参数合法', false, `未知 timepoint=${JSON.stringify(timepoint)}（合法值：${TIME_POINTS.join(' / ')}）`)
    return { ok: false, checks }
  }

  const run = runState || loadJson(join(runDir, 'run.json'))
  let ap
  if (acceptancePackage) {
    ap = acceptancePackage
  } else {
    const index = loadJson(join(runDir, 'index.json'))
    const apFile = index.acceptance_package
    if (!apFile || !existsSync(join(runDir, apFile))) {
      check('chain', '验收包存在', false, 'index.json 无 acceptance_package 指向')
      return { ok: false, checks }
    }
    ap = loadJson(join(runDir, apFile))
  }
  const refs = ap.payload?.assembled || {}
  const records = {}
  for (const [field, ref] of Object.entries(refs)) {
    if (field === 'integration_checkpoint' || field === 'evidence_gaps') continue
    const rt = field.replace(/_ref$/, '')
    records[rt] = existsSync(join(runDir, ref)) ? loadJson(join(runDir, ref)) : null
  }

  // 存在性分层（CHORE-110）：缺失集合取自引用有无（盘上事实，不由会话声明路线），
  // 与 evidence_gaps 键集合必须精确相等；已声明缺失的记录使对应校验转 N/A，
  // 但已存在的记录一律照原九项校验，不得借分层绕过。
  const gapDecl = refs.evidence_gaps && typeof refs.evidence_gaps === 'object' ? refs.evidence_gaps : null
  const missingRefs = Object.entries(MISSABLE).filter(([, refField]) => !refs[refField]).map(([rt]) => rt)
  const declared = gapDecl ? Object.keys(gapDecl) : []
  const na = (rt) => missingRefs.includes(rt) && declared.includes(rt)

  // ① record_type 与产生 Stage 映射正确（§8.1）
  const badMap = Object.entries(records)
    .filter(([rt, r]) => r && (r.record_type !== rt || r.run?.stage !== STAGE_MAP[rt]))
    .map(([rt, r]) => `${rt}(实际 ${r.record_type}/${r.run?.stage})`)
  check('①', 'record_type 与 Stage 映射', badMap.length === 0, badMap.join('; ') || 'ok')

  const review = records.review_proof, test = records.test_proof
  const dev = records.dev_handoff, design = records.design_package
  const baseline = records.requirements_baseline

  // ② review approve + test pass（M2：conditional_pass 同样要求）；
  // 已声明缺失的一侧转 N/A，其责任由 ⑪ 的人工知情批准承担（CHORE-110）
  {
    const okR = na('review_proof') || review?.payload?.verdict === 'approve'
    const okT = na('test_proof') || test?.payload?.verdict === 'pass'
    const ok = okR && okT
    const naNote = [na('review_proof') && 'review 已声明缺失', na('test_proof') && 'test 已声明缺失'].filter(Boolean).join(' + ')
    check('②', 'review approve 且 test pass（缺失侧转 N/A）', ok,
      ok ? (naNote ? `N/A：${naNote}` : 'ok') : `review=${review?.payload?.verdict} test=${test?.payload?.verdict}`)
  }

  // ③ 同 Run / 同 workspace lineage
  const all = [baseline, design, dev, review, test, ap].filter(Boolean)
  const runIds = new Set(all.map(r => r.run?.run_id))
  const workspaces = new Set(all.map(r => r.run?.workspace_id))
  const branches = new Set(all.map(r => r.run?.work_branch))
  const okLineage = runIds.size === 1 && workspaces.size === 1 && branches.size === 1
    && [...runIds][0] === run.run_id && [...branches][0] === run.work_branch
    && [...workspaces][0] === run.workspace_id
  check('③', '同 Run/workspace lineage', okLineage, okLineage ? 'ok' : `run_id=${[...runIds]} ws=${[...workspaces]} br=${[...branches]}`)

  // ④ Proof 绑定与 Integration Checkpoint（§7.3）。WFM-80：按**签收时点**分流判定——
  // 签收后已签证据就是裁决对象，主干后续正常前进不得使一份已完成签收凭空失效（契约 §3.6）。
  const liveNow = live || liveState(runDir, run)
  // 时点：调用方显式指定时以其为准；否则沿用「按验收包自身 status」的自动分流。
  const signedOff = timepoint === 'live'
    ? false
    : timepoint === 'snapshot'
      ? true
      : ap.payload?.status === 'decided'
  // 签收后比签收快照；签收前比实况 HEAD（签收前不放松）
  const snapHead = ap.payload?.verified_head
  const snapBranch = ap.payload?.verified_branch
  const snapUsable = Boolean(String(snapHead ?? '').trim() && String(snapBranch ?? '').trim())
  const refHead = signedOff ? snapHead : (liveNow ? liveNow.head : run.current_head)
  const refBranch = signedOff ? snapBranch : (liveNow ? liveNow.branch : run.work_branch)
  const notes = []
  const badHead = []
  // 签收后若快照本身缺失（绕过 schema 手改、或记录残缺），比对会退化成 undefined === undefined
  // 而「通过」——那是没做核对却报绿，与 R-4「不可得不得判绿」直接冲突。此时显式记为未核对项。
  if (signedOff && !snapUsable) {
    badHead.push('验收包缺 verified_head/verified_branch，无法核对 Proof 与签收快照是否一致（不得视为已核对）')
  } else {
    for (const [rt, r] of [['review_proof', review], ['test_proof', test]]) {
      if (r && (r.payload?.verified_head !== refHead || r.payload?.verified_branch !== refBranch)) {
        badHead.push(signedOff
          ? `${rt}(head=${r.payload?.verified_head} ≠ 签收快照 ${refHead})——记录与人工签署的版本不一致`
          : `${rt}(head=${r.payload?.verified_head} ≠ 实况 ${refHead})`)
      }
    }
  }
  // 签收后工作分支可继续推进，不构成证据失效；签收前仍须与实况一致
  if (!signedOff && liveNow && run.current_head !== liveNow.head) {
    badHead.push(`run.json current_head(${run.current_head}) 落后于实况——先 reverify`)
  }
  // Integration Checkpoint 条件不变量恒验；实况复核按签收时点分流
  const ckpt = refs.integration_checkpoint
  if (!ckpt || typeof ckpt !== 'object') {
    badHead.push('integration_checkpoint 缺失')
  } else {
    if (ckpt.target_advanced === true && ckpt.proofs_state !== 'rerun_completed') {
      badHead.push('checkpoint target 已前进但 proofs_state≠rerun_completed（受影响 Proof 未重跑）')
    }
    const liveT = live && 'targetHead' in live ? live.targetHead : liveTarget(runDir, run)
    if (signedOff) {
      // 签收后：不再要求 checkpoint 与实时 target 相等（那是死锁来源），
      // 改判「交付物是否已被后续 target 删除」——实质变化才要求新 attempt 重签。
      if (!liveT) {
        notes.push('未评估实质变化：当前 target 不可得（签收结论按签收时点快照成立）')
      } else {
        const drift = deliveredFilesDeletedByTarget(runDir, ap.payload?.verified_head, liveT, dev)
        if (!drift.ok) {
          notes.push(`未评估实质变化：${drift.reason}（签收结论按签收时点快照成立）`)
        } else if (drift.deleted.length > 0) {
          badHead.push(`交付物已被目标分支删除（${drift.deleted.join('、')}）——须新开 attempt 重跑并重新签收；若不补证，如实勾选并移入独立任务跟进`)
        } else {
          const unresolvedNote = drift.unresolved > 0
            ? `，另有 ${drift.unresolved} 条声明未解析出快照文件（共 ${drift.declaredEntries} 条，未参与核对）`
            : ''
          notes.push(`按签收时点快照判定（声明的 ${drift.total} 个交付文件仍在目标分支${unresolvedNote}）`)
        }
      }
    } else if (liveT) {
      if (ckpt.target_head_at_check !== liveT) {
        badHead.push(`checkpoint 过期：target 自记录（${ckpt.target_head_at_check}）后又前进（现 ${liveT}）——重新执行 checkpoint`)
      } else if (ckpt.target_advanced === false && liveT !== run.base_commit) {
        badHead.push('checkpoint 称未前进但实况 target 已前进')
      }
    } else {
      // 时点判定不可得时不得静默当通过（WFM-80）：沿用 ⑬ 项「未评估」先例，只报出不阻断
      notes.push(`未评估：实况 target 不可得（base_ref=${run.base_ref}）——本次未做实时比对`)
    }
  }
  const detail4 = [...badHead, ...notes].filter(Boolean).join('; ')
  check('④', signedOff
    ? 'Proof 绑定签收快照且 checkpoint 不变量成立（签收后按快照判定）'
    : 'Proof 绑定实况 HEAD/branch 且 checkpoint 条件不变量成立',
  badHead.length === 0, detail4 || 'ok')

  // ⑤ baseline confirmed 且无残留 gaps（已声明缺失 ⇒ N/A）
  {
    const ok5 = na('requirements_baseline')
      || (baseline?.payload?.status === 'confirmed' && (baseline.payload.gaps || []).length === 0)
    check('⑤', 'baseline confirmed 且无残留 gaps（缺失转 N/A）', ok5,
      ok5 ? (na('requirements_baseline') ? 'N/A：baseline 已声明缺失' : 'ok')
        : `status=${baseline?.payload?.status} gaps=${(baseline?.payload?.gaps || []).length}`)
  }

  // ⑥ design package_ready；过门必带 Decision Record 且 chosen ∈ 呈递候选集（已声明缺失 ⇒ N/A）
  let ok6 = na('design_package') || design?.payload?.outcome === 'package_ready'
  let detail6 = na('design_package') ? 'N/A：design 已声明缺失' : (ok6 ? 'ok' : `outcome=${design?.payload?.outcome}`)
  if (ok6 && design?.payload?.decision_required) {
    if (!design.payload.decision) {
      ok6 = false; detail6 = '命中条件门但无 Decision Record'
    } else if (!design.payload.decision_request) {
      ok6 = false; detail6 = '命中条件门但缺 decision_request（呈递候选集丢失）'
    } else {
      const names = design.payload.decision_request.options.map(o => o.name)
      if (!names.includes(design.payload.decision.chosen)) {
        ok6 = false; detail6 = `chosen(${design.payload.decision.chosen}) 不在呈递候选集 ${names}`
      } else if (design.payload.decision.question !== design.payload.decision_request.question) {
        ok6 = false; detail6 = `decision.question 与呈递的 decision_request.question 不一致（人工答的那份被事后替换）`
      }
    }
  }
  check('⑥', 'design package_ready 且过门已决（缺失转 N/A）', ok6, detail6)

  // ⑦ dev handoff_ready
  const ok7 = dev?.payload?.outcome === 'handoff_ready'
  check('⑦', 'dev handoff_ready', ok7, ok7 ? 'ok' : `outcome=${dev?.payload?.outcome}`)

  // ⑧ 验收映射与基线验收标准逐条完整无重复对应（test 或 baseline 已声明缺失 ⇒ N/A）
  if (na('test_proof') || na('requirements_baseline')) {
    const naSide = [na('test_proof') && 'test', na('requirements_baseline') && 'baseline'].filter(Boolean).join('/')
    check('⑧', '验收映射完整无重复（缺失转 N/A）', true, `N/A：${naSide} 已声明缺失`)
  } else if (!test || !baseline) {
    // 引用缺失但未在 evidence_gaps 声明：判失败而非崩在此处——否则 ⑩ 的「漏报」永远没机会报
    const undeclared = [['test_proof', test], ['requirements_baseline', baseline]].filter(([, r]) => !r).map(([rt]) => rt)
    check('⑧', '验收映射完整无重复（accept/conditional_pass 场景全 pass）', false,
      `记录不可解析且未声明缺失：${undeclared.join('/')}（⑩ 将同时判失败）`)
  } else {
    const want = baseline?.payload?.acceptance || []
    const mapping = (test?.payload?.acceptance_mapping || []).map(m => m.acceptance_item)
    const dup = mapping.filter((m, i) => mapping.indexOf(m) !== i)
    const missing = want.filter(w => !mapping.includes(w))
    const extra = mapping.filter(m => !want.includes(m))
    let ok8 = missing.length === 0 && extra.length === 0 && dup.length === 0
    let detail8 = ok8 ? 'ok' : `missing=${missing.length} extra=${extra.length} dup=${dup.length}`
    if (ok8) {
      const notPass = (test.payload.acceptance_mapping || []).filter(m => m.result !== 'pass')
      ok8 = notPass.length === 0
      if (!ok8) detail8 = `非 pass 结果 ${notPass.length} 项`
    }
    check('⑧', '验收映射完整无重复（accept/conditional_pass 场景全 pass）', ok8, detail8)
  }

  // ⑨ review/test 产生者异于 dev 且独立会话标志为真（异源自证禁令 + 自声明缺一不可）；
  // 只对本 Run 实际存在的 proof 生效——已声明缺失的一侧由 ⑪ 的人工知情批准担责
  {
    const present = [['review_proof', review], ['test_proof', test]].filter(([, r]) => r)
    const bad9 = []
    for (const [rt, r] of present) {
      if (!dev) { bad9.push(`${rt} 无法比对：dev_handoff 缺失`); continue }
      if (r.produced_by === dev.produced_by) bad9.push(`${rt} 与 dev 同源（${r.produced_by}）`)
      if (r.payload?.independent_session !== true) bad9.push(`${rt} independent_session≠true`)
    }
    check('⑨', '现存 review/test 与 dev 异源且独立会话标志为真', bad9.length === 0,
      bad9.length ? bad9.join('; ') : (present.length === 0 ? 'N/A：无独立评审/测试记录（须见 ⑪ 知情批准）' : 'ok'))
  }

  // ⑩ 缺失引用与 evidence_gaps 精确配对（CHORE-110：多报＝谎称缺失，漏报＝静默绕过）
  {
    const undeclared = missingRefs.filter(rt => !declared.includes(rt))
    const phantom = declared.filter(rt => !missingRefs.includes(rt))
    const illegal = declared.filter(rt => !(rt in MISSABLE))
    const ok10 = undeclared.length === 0 && phantom.length === 0 && illegal.length === 0
    check('⑩', '缺失引用与 evidence_gaps 精确配对', ok10, ok10
      ? (missingRefs.length ? `已声明缺失 ${missingRefs.join('/')}` : '五类引用齐全，不得声明缺失')
      : `未声明缺失=${undeclared.join('/') || '-'} 多报=${phantom.join('/') || '-'} 非法键=${illegal.join('/') || '-'}`)
  }

  // ⑪ 每条缺失声明须经人工知情批准，且批准人不得是产生本验收记录的会话（契约 §5 禁 AI 代签）
  {
    const bad11 = []
    for (const rt of declared) {
      const g = gapDecl[rt] || {}
      if (!String(g.reason || '').trim()) bad11.push(`${rt} 缺 reason`)
      if (!String(g.acknowledged_by || '').trim()) bad11.push(`${rt} 缺 acknowledged_by`)
      else if (g.acknowledged_by === ap.produced_by) bad11.push(`${rt} acknowledged_by=本记录 produced_by（${ap.produced_by}）——代签`)
      if (!g.acknowledged_at) bad11.push(`${rt} 缺 acknowledged_at`)
    }
    check('⑪', '缺失声明均经人工知情批准（禁代签）', bad11.length === 0,
      bad11.length ? bad11.join('; ') : (declared.length ? 'ok' : '无缺失声明'))
  }

  // ⑫ 轻量档已签收时，签署须有可核对来源（否则 decided_by 只是不可核对的断言）
  {
    const decided = ap.payload?.status === 'decided'
    const needs = declared.length > 0 && decided
    const ok12 = !needs || Boolean(String(ap.payload?.decided_by_evidence || '').trim())
    check('⑫', '轻量档签署带可核对来源', ok12, ok12
      ? (needs ? 'ok' : 'N/A（无缺失声明或尚未签收）')
      : `evidence_gaps 非空且 status=decided，但缺 decided_by_evidence（decided_by=${ap.payload?.decided_by}）`)
  }

  // ⑬ 时间序：人不可能签收一个当时还不存在的提交
  {
    const decidedRaw = ap.payload?.decided_at
    const decidedAt = Date.parse(decidedRaw ?? '')
    const sha = ap.payload?.verified_head
    const cd = live && 'commitDate' in live
      ? Date.parse(live.commitDate)
      : (Number.isFinite(decidedAt) ? commitDateOf(runDir, sha) : NaN)
    let ok10 = true
    let detail10
    if (!Number.isFinite(decidedAt)) {
      detail10 = '未评估：无 decided_at（awaiting_decision 形态本无签收时刻）'
    } else if (!Number.isFinite(cd)) {
      // D-4：不可达只显式报出、不阻断——否则归档/离线态整链永远红（实测 56/88 条不可评估）
      detail10 = `未评估：verified_head(${String(sha).slice(0, 12)}) 提交时刻本地不可达`
    } else if (cd > decidedAt) {
      ok10 = false
      detail10 = `倒挂 ${Math.floor((cd - decidedAt) / 60000)} 分钟：签收 ${decidedRaw} 早于所验提交 ${new Date(cd).toISOString()}（D-2 零容差，分钟级同样判失败）`
    } else {
      detail10 = `ok（提交早于签收 ${Math.floor((decidedAt - cd) / 60000)} 分钟）`
    }
    // ⑬-a 反向软判（D-1）：记录不得早于它所记载的签收——只提示，不参与整链结论
    const recCreated = Date.parse(ap.created_at ?? '')
    if (Number.isFinite(decidedAt) && Number.isFinite(recCreated) && recCreated < decidedAt) {
      detail10 += `；提示：记录 created_at(${ap.created_at}) 早于所载签收 ${decidedRaw}，偏离 ${Math.round((decidedAt - recCreated) / 60000)} 分钟（跨机时钟偏差与回填皆可能，不阻断）`
    }
    check('⑬', '时间序：签收不得早于所验提交', ok10, detail10)
  }

  // ⑭ conditional_pass 必须带非空 feedback（契约 §8.3 ②）。schema 已约束经 cwf-record 的写入，
  // 此处复核磁盘记录本身——直接改文件或手搓记录会绕过 schema，只有整链校验能兜住
  {
    const d = ap.payload?.decision
    let ok11 = true
    let detail11 = d === 'conditional_pass' ? 'ok' : `decision=${d}——不要求 feedback`
    if (d === 'conditional_pass') {
      const fb = ap.payload?.feedback
      if (typeof fb !== 'string' || !/\S/.test(fb)) {
        ok11 = false; detail11 = 'conditional_pass 缺 feedback：优化意见未落记录，等同把有条件通过洗成普通通过（契约 §8.3 ②）'
      }
    }
    check('⑭', 'conditional_pass 附非空 feedback', ok11, detail11)
  }

  return { ok: checks.every(c => c.ok), checks }
}

function main() {
  const args = process.argv.slice(2)
  const runDir = args[0]
  if (!runDir) {
    console.error('用法: node scripts/cwf-evidence-verify.mjs <runDir>')
    process.exit(2)
  }
  if (args.includes('--decision') && args[args.indexOf('--decision') + 1] === 'user_accepted') {
    console.error('M2：已废弃 --decision user_accepted。有条件通过请用 conditional_pass（仍要求审查通过+测试通过，并在 feedback 记录优化意见）。')
    process.exit(2)
  }
  const result = verifyEvidenceChain(runDir)
  console.log(JSON.stringify(result, null, 2))
  process.exit(result.ok ? 0 : 1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
