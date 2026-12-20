#!/usr/bin/env node
// 建设交接包记录写入与校验
// 用法：
//   node scripts/cwf-record.mjs write <runDir> <record_type> <payload.json> [--produced-by X] [--stage S] [--attempt N]
//       —— 组装信封 + schema 校验 + 落盘 <runDir>/<record_type>.json，同时回写 run.json 的 stage/attempt
//   node scripts/cwf-record.mjs check <record.json> [...]
//       —— 只校验（schema 取自 runDir 上层仓库 docs/design/construction-workflow/handoff.schema.json）
//   node scripts/cwf-record.mjs rollback <runDir> <root_cause>
//       —— 记录一次自动回退（root_cause ∈ dev/design/requirements）；超额度打印升级提示并 exit 1

import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { validateRecord, deepEqual } from './cwf-validate.mjs'
import { parseBudget } from './cwf-run-init.mjs'
import { generateEvidenceSummary } from './workspace-evidence-summary.mjs'
import { mainCheckout, worktreePathFor } from './workspace-paths.mjs'
import { resolveSchemaForRun } from './handoff-schema-source.mjs'
import { verifyEvidenceChain } from './cwf-evidence-verify.mjs'

const RECORD_TYPES = [
  'requirements_baseline',
  'design_package',
  'dev_handoff',
  'review_proof',
  'test_proof',
  'acceptance_package',
  'closeout_summary',
]

function repoRoot(runDir) {
  // runDir = <repo>/.agent-runs/<run_id> 或 <worktree>/.agent-runs/<run_id>
  return resolve(runDir, '..', '..')
}

/**
 * 解析本 Run 应使用的 handoff schema（WFM-79）。
 *
 * 顺序：run 私有副本（冻结）→ 插件资产（本仓内须与 docs 哈希一致）→ 仓库 docs 真源
 * → fail closed。旧实现的「优先共享 `.agent-runs/schema/`」已移除：那是跨 Run 覆盖的
 * 影子副本，会让校验依据取决于「谁最后初始化」。
 */
function loadSchemaResolution(runDir) {
  const resolution = resolveSchemaForRun(runDir, { repoRoot: repoRoot(runDir) })
  for (const warning of resolution.warnings) console.error(`[warn] ${warning}`)
  if (!resolution.buffer) {
    console.error(resolution.failReason || 'handoff schema 真源不可用，已拒绝继续（fail closed）')
    process.exit(1)
  }
  return { schema: JSON.parse(resolution.buffer.toString('utf-8')), resolution }
}

function loadRun(runDir) {
  return JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf-8'))
}

function saveRun(runDir, run) {
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(run, null, 2) + '\n')
}

// 整链校验的调用封装（WFM-73）。引擎抛错 = 无法评估，按失败关闭处理：
// 不得把「校验跑不起来」当成「校验通过」（规格 V3 E-6）。
function runEvidenceChain(runDir, run, { acceptancePackage, timepoint }) {
  try {
    return verifyEvidenceChain(runDir, { acceptancePackage, runState: run, timepoint })
  } catch (e) {
    console.error(`证据链校验无法执行（${e.message}）——按失败关闭处理，拒绝写入`)
    process.exit(1)
  }
}

function cmdWrite(runDir, recordType, payloadPath, flags) {
  const producer = flags.producedBy || process.env.DSH_SESSION_ID
  if (!producer) {
    console.error('必须提供 --produced-by（或环境变量 DSH_SESSION_ID）：无归属记录会破坏证据链 §8.3 ⑨ 的异源判定')
    process.exit(2)
  }
  if (!RECORD_TYPES.includes(recordType)) {
    console.error(`未知 record_type: ${recordType}（合法值: ${RECORD_TYPES.join(' / ')}）`)
    process.exit(2)
  }
  const run = loadRun(runDir)
  // 整链校验用的 run 视图必须保留**落盘值**：本次 write 会用工作区真实 HEAD 刷新内存中的
  // run.current_head，而独立 CLI 看到的是盘上值。若把刷新后的值交给引擎，「run.json current_head
  // 落后于实况——先 reverify」这一条就会被掩盖，自动门禁反而比人工 CLI 更宽松（违反 WFM-73 R-7，
  // PR #401 审查 A-1）。故校验用落盘快照，写入用刷新值。
  const runForChainCheck = JSON.parse(JSON.stringify(run))
  const { schema, resolution } = loadSchemaResolution(runDir)
  // 历史 Run（建副本机制之前建立）没有私有副本，按回落来源校验并如实标注。
  // 不在这里补造副本：当时代的规则已不可追溯，事后写一份等于伪造溯源（规格 R-5）。
  if (!resolution.frozen) {
    console.error(
      `[提示] 非冻结校验：本 Run 无私有 schema 副本，按「${resolution.sourceLabel}」校验。`
      + ' 该结论不能作为「按当时代规则通过」的合规依据。',
    )
  }
  if (flags.stage) run.stage = flags.stage
  if (flags.attempt !== undefined) {
    // attempt 只许前进：过期覆盖会毁掉旧 attempt 的 proof（§8.5 保留纪律）
    if (flags.attempt < run.attempt) {
      console.error(`拒绝过期 attempt 覆盖：--attempt ${flags.attempt} < 当前 ${run.attempt}（契约 §8.5）`)
      process.exit(1)
    }
    run.attempt = flags.attempt
  }
  // lineage 不变量（§7.2）：每次写入都要求 work_branch 存在一致的实际检出，并从该
  // 检出取真实 HEAD（P2 主检出锚定配套口径，见 deliveryWorkspace）；不得静默复用旧值伪造 Proof 绑定
  const ws = assertRunBranch(runDir, run)
  try {
    run.current_head = currentHeadAt(ws)
  } catch (e) {
    console.error(`无法读取当前工作区真实 HEAD（${e.message}）：write 中止，Proof 不得绑定未观察的修订`)
    process.exit(1)
  }

  const record = {
    record_type: recordType,
    record_version: schema.properties.record_version.const,
    created_at: new Date().toISOString(),
    produced_by: producer,
    run: {
      run_id: run.run_id,
      issue_or_task_identity: run.issue_or_task_identity,
      workspace_id: run.workspace_id,
      repository: run.repository,
      base_ref: run.base_ref,
      base_commit: run.base_commit,
      work_branch: run.work_branch,
      current_head: run.current_head,
      stage: run.stage,
      attempt: run.attempt,
    },
    payload: JSON.parse(readFileSync(payloadPath, 'utf-8')),
  }

  const errors = validateRecord(schema, record)
  if (errors.length > 0) {
    console.error(`${recordType} 校验失败：`)
    for (const e of errors) console.error(`  ${e}`)
    process.exit(1)
  }

  // Proof 绑定校验（§7.3）：payload 的 verified_* 必须与真实工作区一致，而非仅非空
  const actualBranch = run.work_branch
  if (record.payload && (record.payload.verified_head !== undefined || record.payload.verified_branch !== undefined)) {
    const mismatches = []
    if (record.payload.verified_head !== run.current_head) {
      mismatches.push(`verified_head(${record.payload.verified_head}) ≠ 当前 HEAD(${run.current_head})`)
    }
    if (record.payload.verified_branch !== actualBranch) {
      mismatches.push(`verified_branch(${record.payload.verified_branch}) ≠ 当前分支(${actualBranch})`)
    }
    if (mismatches.length > 0) {
      console.error(`${recordType} Proof 绑定与工作区不符，拒绝写入（契约 §7.3）：`)
      for (const m of mismatches) console.error(`  ${m}`)
      process.exit(1)
    }
  }

  // 已终结记录不可覆盖（§8.5 保留 + 不可覆盖 Decision Record §5）：
  // 同 attempt 内仅允许「未终结成熟刷新」（baseline draft→confirmed、acceptance awaiting→decided）
  const outPath = join(runDir, `${recordType}.a${run.attempt}.json`)
  if (existsSync(outPath)) {
    const existing = JSON.parse(readFileSync(outPath, 'utf-8'))
    if (isFinalized(existing)) {
      console.error(`${outPath} 已是终结态记录，不可覆盖——请推进 attempt（rollback）或 reverify 后重写（契约 §8.5/§5）`)
      process.exit(1)
    }
    // awaiting→decided 成熟刷新：呈递给人工的 assembled 证据包不得被改写（签收对呈递版本，§3.6）
    if (recordType === 'acceptance_package'
        && existing.payload?.status === 'awaiting_decision'
        && record.payload?.status === 'decided'
        && !deepEqual(existing.payload.assembled, record.payload.assembled)) {
      console.error('awaiting→decided 刷新不得改写已呈递的 assembled 证据包（契约 §3.6：签收对象即呈递版本）')
      process.exit(1)
    }
    // design 门成熟刷新：人工答的那份问题与候选集不得被换掉（§3.6/§5.3）
    if (recordType === 'design_package'
        && existing.payload?.decision_request
        && record.payload?.decision_request
        && !deepEqual(existing.payload.decision_request, record.payload.decision_request)) {
      console.error('design 门成熟刷新不得替换已呈递的 decision_request（契约 §3.6/§5.3：人工裁决对象即呈递那份，换问题/换候选集等同伪造过门）')
      process.exit(1)
    }
    // baseline 冻结：draft→confirmed 不得改动呈递给人工确认的三要素（§3.6/§5.1）。
    // 确需变更走前进 attempt——旧修订按 §8.5 原样保留，即事后无需新增 supersedes 字段也可追溯
    if (recordType === 'requirements_baseline'
        && existing.payload?.status === 'draft'
        && record.payload?.status === 'confirmed') {
      const presented = { goal: existing.payload.goal, scope: existing.payload.scope, acceptance: existing.payload.acceptance }
      const freezing = { goal: record.payload.goal, scope: record.payload.scope, acceptance: record.payload.acceptance }
      if (!deepEqual(presented, freezing)) {
        console.error('baseline draft→confirmed 不得改动已呈递的基线三要素 goal/scope/acceptance（契约 §3.6：人工确认对象即呈递那份）——确需变更请前进 attempt 保留旧修订')
        process.exit(1)
      }
    }
  }

  // 写入前整链校验（WFM-73 / 契约 §8.3）：签收与收口这两个「必须校验」的时刻不再依赖人工跑 CLI。
  // 触发面严格限定为 acceptance_package(decided) 与 closeout_summary；awaiting_decision 不触发
  // （呈递时刻 proof 未必齐，跑了只会产生必然失败的噪声，裁定见规格 V3 §6）。
  let evidenceChain = null
  // closeout 收口双重校验（契约 §8.3）：所引验收包必须已 decided、非 reject、
  // 且 decision 与 acceptance_outcome 一致——不得归档无效或错配的完结
  if (recordType === 'closeout_summary') {
    const ref = record.payload.acceptance_package_ref
    const apPath = join(runDir, ref)
    if (!existsSync(apPath)) {
      console.error(`closeout 引用的验收包不存在: ${ref}`)
      process.exit(1)
    }
    const ap = JSON.parse(readFileSync(apPath, 'utf-8'))
    const problems = []
    if (ap.record_type !== 'acceptance_package') problems.push(`引用类型错误: ${ap.record_type}`)
    if (ap.payload?.status !== 'decided') problems.push(`验收包未决: status=${ap.payload?.status}`)
    if (ap.payload?.decision === 'reject') problems.push('验收包为 reject——不得收口')
    if (ap.payload?.decision && ap.payload.decision !== record.payload.acceptance_outcome) {
      problems.push(`acceptance_outcome(${record.payload.acceptance_outcome}) ≠ 引用包 decision(${ap.payload.decision})`)
    }
    if (ap.run?.run_id !== run.run_id) problems.push(`引用包不属于本 Run（${ap.run?.run_id}）`)
    if (problems.length > 0) {
      console.error('closeout 引用校验失败（契约 §8.3）：')
      for (const p2 of problems) console.error(`  ${p2}`)
      process.exit(1)
    }
    // 收口引用的是盘上已签记录：按签收时点快照口径判，并把被引用包作为评估对象（E-4）
    evidenceChain = { acceptancePackage: ap, timepoint: 'snapshot' }
  } else if (recordType === 'acceptance_package' && record.payload?.status === 'decided') {
    // 签收动作：评估对象是本轮待写 payload（尚未落盘），且必须按实况判——
    // 注入 decided 会被引擎的自动分流当成「已签收」而转快照口径，那样签收会比实况校验更宽松
    // （规格 V3 §17）。故这里显式指定 timepoint=live。
    evidenceChain = { acceptancePackage: record, timepoint: 'live' }
  }

  if (evidenceChain) {
    const result = runEvidenceChain(runDir, runForChainCheck, evidenceChain)
    const failed = result.checks.filter((c) => !c.ok)
    if (!result.ok) {
      console.error(`${recordType} 写入前整链校验未通过，拒绝写入（契约 §8.3）：`)
      for (const c of failed) console.error(`  [${c.id}] ${c.name}：${c.detail}`)
      // 与独立 CLI 同构的机器可解析输出（V-7）
      console.log(JSON.stringify(result, null, 2))
      process.exit(1)
    }
    console.log(`整链校验通过（${result.checks.length} 项）`)
  }

  // attempt 戳文件名 + index 索引：回退重跑的旧记录不得被覆盖（契约 §8.5）
  const fileName = `${recordType}.a${run.attempt}.json`
  const out = join(runDir, fileName)
  // 索引必须在**任何写入之前**读取并验证：索引损坏时若先写记录再解析，会留下一条已终结态、
  // 索引却未更新的记录，重试又被终结态保护拦住，人只能手工清理（违反 E-6/E-7，PR #401 审查 A-2）。
  const indexPath = join(runDir, 'index.json')
  let index = {}
  if (existsSync(indexPath)) {
    let parsed
    try {
      parsed = JSON.parse(readFileSync(indexPath, 'utf-8'))
    } catch (e) {
      console.error(`index.json 无法解析（${e.message}）——拒绝写入，记录与运行态均保持不变`)
      process.exit(1)
    }
    // 结构必须是「非 null 的普通对象」：数组/标量能通过 JSON.parse，但 `index[recordType] = x`
    // 在数组上只是挂了一个非索引属性，JSON.stringify 会把它丢掉——记录照样落盘，索引却丢了这个
    // 入口，同一 attempt 重试又被终结态保护拦住（PR #401 审查第 3 轮阻断项）。
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const kind = parsed === null ? 'null' : Array.isArray(parsed) ? '数组' : typeof parsed
      console.error(`index.json 结构非法（实际为 ${kind}，须为非 null 的 JSON 对象）——拒绝写入，记录与运行态均保持不变`)
      process.exit(1)
    }
    index = parsed
  }
  index[recordType] = fileName
  writeFileSync(out, JSON.stringify(record, null, 2) + '\n')
  writeFileSync(indexPath, JSON.stringify(index, null, 2) + '\n')
  saveRun(runDir, run)
  console.log(`${out} valid（stage=${run.stage} attempt=${run.attempt}）`)

  // 签收即刷新永久层摘要（CHORE-110）：摘要在收口时生成，若签收发生在其后，
  // 归档摘要会永远停在 awaiting_decision/null——而 .agent-runs/ 按 7 天保留期清理，
  // 摘要一过期，真实的签署人与时间就永久取不回来了（CHORE-36 实测）。
  if (recordType === 'acceptance_package' && record.payload?.status === 'decided') {
    refreshArchivedSummary(runDir, run)
  }
}

function refreshArchivedSummary(runDir, run) {
  const taskId = String(run.issue_or_task_identity || '').replace(/^#/, '').trim()
  if (!taskId) return
  const main = (() => {
    try { return mainCheckout(repoRoot(runDir)) } catch { return null }
  })()
  if (!main) return
  const summaryPath = join(main, 'docs/tasks/archive', taskId, 'evidence-summary.json')
  if (!existsSync(summaryPath)) return // 尚未归档时不自动创建历史任务目录；由明确的证据归档流程决定。
  try {
    generateEvidenceSummary({ root: main, taskId, runId: run.run_id })
    console.log(`已刷新归档摘要：docs/tasks/archive/${taskId}/evidence-summary.json（签收人已落值）`)
  } catch (e) {
    console.error(`⚠️ 归档摘要刷新失败（验收记录已写入，但永久层仍为旧快照，须手工重跑 workspace-evidence-summary.mjs ${taskId}）：${e.message}`)
  }
}

// 交付工作区解析（P2「产物锚定主检出」的配套口径，loc-014-r1 实测补齐）：
// run 目录锚定主检出，而交付分支检出在相邻容器 worktree —— lineage/HEAD 一律从
// run.work_branch 的实际检出解析，禁止把主检出（main）的分支/HEAD 误绑进 Proof：
//   ① repoRoot(runDir) 本身就在交付分支上（run 目录内联 worktree 的 DSH 场景）→ 直接用；
//   ② 否则按 workspace-paths 派生 work_branch 的 worktree 并核验分支一致；
//   ③ 都取不到 → null（fail closed，调用方中止）。
function deliveryWorkspace(runDir, run) {
  const root = repoRoot(runDir)
  const branchOf = (dir) => {
    try { return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, encoding: 'utf-8' }).trim() } catch (e) { return null }
  }
  if (branchOf(root) === run.work_branch) return root
  try {
    const wt = worktreePathFor(mainCheckout(root), run.work_branch)
    if (wt && wt !== root && branchOf(wt) === run.work_branch) return wt
  } catch (e) { /* 派生失败走 fail closed */ }
  return null
}

function assertRunBranch(runDir, run) {
  // lineage 不变量（§7.2）：任何 run 状态变更前都要求 work_branch 存在一致的实际检出
  const ws = deliveryWorkspace(runDir, run)
  if (!ws) {
    console.error(`无法解析 run.work_branch(${run.work_branch}) 的实际检出（主检出与相邻容器 worktree 均不一致）：拒绝变更 run 状态（契约 §7.2 lineage）`)
    process.exit(1)
  }
  const actual = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: ws, encoding: 'utf-8' }).trim()
  if (actual !== run.work_branch) {
    console.error(`当前分支(${actual}) 与 run.work_branch(${run.work_branch}) 不一致，拒绝变更 run 状态（契约 §7.2 lineage）`)
    process.exit(1)
  }
  return ws
}

function currentHeadAt(dir) {
  // 指定 git 工作区的 HEAD（交付 worktree 场景 = 该 worktree 分支 HEAD）；失败即抛错（fail closed）
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf-8' }).trim()
}

function isFinalized(existing) {
  const p = existing && existing.payload
  if (!p) return false
  switch (existing.record_type) {
    case 'acceptance_package': return p.status === 'decided'          // 人工签收即终结
    case 'design_package': return p.decision !== undefined            // 含已决 Decision Record 即终结
    case 'requirements_baseline': return p.status === 'confirmed'     // 冻结基线即终结（变动走新 Revision/attempt）
    case 'review_proof':
    case 'test_proof':
    case 'closeout_summary': return true                              // proof/收口一次写入即终结
    case 'dev_handoff': return p.outcome === 'handoff_ready'          // 交接就绪即终结（3891543026）；blocked 等可恢复态允许刷新
    default: return false
  }
}

function cmdCheck(runDir, files) {
  const { schema, resolution } = loadSchemaResolution(runDir)
  // 历史 Run 无私有副本时按回落来源校验，必须如实标注为非冻结校验（规格 R-5）：
  // 当时代的规则已不可追溯，该结论不得作为合规放行依据。
  if (!resolution.frozen) {
    console.error(
      `[提示] 非冻结校验：本 Run 无私有 schema 副本，按「${resolution.sourceLabel}」校验（${resolution.path}）。`
      + ' 该结论不能作为「按当时代规则通过」的合规依据。',
    )
  }
  let allOk = true
  for (const f of files) {
    const errors = validateRecord(schema, JSON.parse(readFileSync(f, 'utf-8')))
    if (errors.length === 0) console.log(`${f} valid`)
    else {
      console.log(`${f} invalid`)
      for (const e of errors) console.error(`  ${e}`)
      allOk = false
    }
  }
  process.exit(allOk ? 0 : 1)
}

function cmdRollback(runDir, rootCause, flags) {
  if (!['dev', 'design', 'requirements'].includes(rootCause)) {
    console.error(`非法根因: ${rootCause}（合法值: dev / design / requirements）`)
    process.exit(2)
  }
  if (flags.by !== undefined && flags.by !== 'human') {
    console.error(`非法 --by 值: ${flags.by}（仅支持 human；拼写错误会静默落到自动路径）`)
    process.exit(2)
  }
  const byHuman = flags.by === 'human'
  if (byHuman && !flags.decidedBy) {
    console.error('人工触发回退必须携带 --decided-by（建议同时 --reason）：无归属的人工记录等于绕过额度与验收门（契约 §4.2/§5.3）')
    process.exit(2)
  }
  const run = loadRun(runDir)
  assertRunBranch(runDir, run)
  const budget = run.rollback_budget ?? 3
  // 持久化所选回退边（§4.1 一次一条边；历史供升级/重放审计）
  const entry = {
    at: new Date().toISOString(),
    source_stage: run.stage,
    root_cause: rootCause,
    target_stage: rootCause,
    attempt: run.attempt,
  }
  run.rollback_history = [...(run.rollback_history || []), entry]
  if (byHuman) {
    // 人工触发的回退不消耗也不检查自动额度（§4.2：Decision/Acceptance 打回显式记录但不耗额度）
    entry.human_triggered = true
    entry.decided_by = flags.decidedBy
    if (flags.reason) entry.reason = flags.reason
    entry.counter = 'human'
  } else if (run.rollback_used >= budget) {
    // 先查容量：被拒边不递增，但持久化生命周期迁移（§4.3：WAITING_HUMAN + MAX_ROUNDS_REACHED）
    entry.rejected = true
    entry.reason = 'MAX_ROUNDS_REACHED'
    run.lifecycle = 'WAITING_HUMAN'
    run.lifecycle_reason = 'MAX_ROUNDS_REACHED'
    saveRun(runDir, run)
    console.error(`自动回退额度耗尽（${run.rollback_used}/${budget}）：按契约 §4.3 保留原 Outcome，升级人工（MAX_ROUNDS_REACHED，已持久化到 run.json）`)
    process.exit(1)
  } else {
    run.rollback_used += 1
    entry.counter = `${run.rollback_used}/${budget}`
  }
  // 回退被接受 ⇒ 持久化目标 Stage 迁移并推进 attempt（下一次写入使用新 attempt 文件名，不覆盖触发回退的 proof）；
  // 成功迁移清除挂起态（人工追加额度后的恢复由此生效）
  run.stage = rootCause
  run.attempt += 1
  entry.attempt_after = run.attempt
  delete run.lifecycle
  delete run.lifecycle_reason
  saveRun(runDir, run)
  const tag = byHuman ? '（人工触发，不耗自动额度）' : `，额度 ${run.rollback_used}/${budget}`
  console.log(`回退已记录：根因=${rootCause}（stage→${rootCause}，attempt→${run.attempt}）${tag}`)
}

function cmdBudget(runDir, target, flags) {
  let n
  try {
    n = parseBudget(target)
  } catch (e) {
    console.error(e.message)
    process.exit(2)
  }
  if (!flags.decidedBy) {
    console.error('人工调整额度必须携带 --decided-by（契约 §4.2：额度变化显式记录，不得隐式恢复）')
    process.exit(2)
  }
  const run = loadRun(runDir)
  assertRunBranch(runDir, run)
  const from = run.rollback_budget ?? 3
  run.budget_adjustments = [...(run.budget_adjustments || []), {
    at: new Date().toISOString(),
    from, to: n,
    reason: flags.reason || '',
    decided_by: flags.decidedBy,
  }]
  run.rollback_budget = n
  // 只有新额度确实能容纳下一次自动回退时才恢复挂起态；无扩容则保持 WAITING_HUMAN
  if (run.lifecycle_reason === 'MAX_ROUNDS_REACHED' && n > (run.rollback_used || 0)) {
    delete run.lifecycle
    delete run.lifecycle_reason
    console.log('额度扩容生效，Run 恢复运行')
  } else if (run.lifecycle_reason === 'MAX_ROUNDS_REACHED') {
    console.log(`额度未扩容（${n} <= 已用 ${run.rollback_used}），Run 保持 WAITING_HUMAN`)
  }
  saveRun(runDir, run)
  console.log(`回退额度调整：${from} → ${n}（decided_by=${flags.decidedBy}，已入账 budget_adjustments）`)
}

function cmdArchive(runDir) {
  // 收口前归档：worktree 是一次性的（git worktree remove 会连同 .agent-runs 删除），
  // run 证据必须复制到主检出的 .agent-runs/（随主检出存续，不落库）
  const run = loadRun(runDir)
  const wt = repoRoot(runDir)
  let mainRoot
  try {
    // 主检出 = worktree list 的首个条目：与 gitdir 布局无关（--separate-git-dir 也正确）
    const list = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: wt, encoding: 'utf-8' })
    const first = list.split('\n').find(l => l.startsWith('worktree '))
    if (!first) throw new Error('worktree list 为空')
    mainRoot = first.slice('worktree '.length).trim()
  } catch (e) {
    console.error(`无法定位主检出（${e.message}），归档中止`)
    process.exit(1)
  }
  const dest = join(mainRoot, '.agent-runs', run.run_id)
  mkdirSync(dest, { recursive: true })
  // `cpSync(runDir, dest)` 已连同 run 目录内的私有 schema 副本一起归档，
  // 归档后仍可按冻结副本复核（WFM-79）。旧实现另外把共享 `.agent-runs/schema/`
  // 复制回主检出，那会把跨 Run 覆盖的影子副本继续沿用，故不再连带归档。
  cpSync(runDir, dest, { recursive: true })
  console.log(`已归档 ${runDir} -> ${dest}（worktree 可安全移除，证据随主检出保留）`)
}

function cmdReverify(runDir, flags) {
  // Integration Checkpoint sync 后的 Proof 重跑（§7.3）：推进 attempt 产生新修订文件，
  // 保留原 HEAD 绑定的旧 proof（§8.5）；不是回退，不耗额度
  const run = loadRun(runDir)
  const ws = assertRunBranch(runDir, run)
  // 同步刷新身份锚点：sync 后 run.current_head 必须反映实际工作区（§7.1）
  run.current_head = currentHeadAt(ws)
  run.attempt += 1
  run.rollback_history = [...(run.rollback_history || []), {
    at: new Date().toISOString(),
    source_stage: run.stage,
    kind: 'reverify',
    attempt_after: run.attempt,
    ...(flags.reason ? { reason: flags.reason } : {}),
  }]
  saveRun(runDir, run)
  console.log(`Proof 重跑修订推进：attempt→${run.attempt}（新修订文件，不耗回退额度）`)
}

function takeValue(args, i, name) {
  // 值选项缺值（结尾或后跟另一选项）即拒绝，不得静默存 undefined
  const v = args[i + 1]
  if (v === undefined || v.startsWith('--')) {
    console.error(`选项 ${name} 缺值`)
    process.exit(2)
  }
  return v
}

function parseFlags(args) {
  const flags = {}
  const rest = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--produced-by') { flags.producedBy = takeValue(args, i, args[i]); i++ }
    else if (args[i] === '--stage') { flags.stage = takeValue(args, i, args[i]); i++ }
    else if (args[i] === '--attempt') {
      const raw = takeValue(args, i, args[i]); i++
      if (!/^[1-9]\d*$/.test(raw)) {
        console.error(`非法 --attempt 值: ${raw}（须为正整数）`)
        process.exit(2)
      }
      const parsed = parseInt(raw, 10)
      if (!Number.isSafeInteger(parsed)) {
        console.error(`非法 --attempt 值: ${raw}（超出安全整数范围）`)
        process.exit(2)
      }
      flags.attempt = parsed
    }
    else if (args[i] === '--by') { flags.by = takeValue(args, i, args[i]); i++ }
    else if (args[i] === '--reason') { flags.reason = takeValue(args, i, args[i]); i++ }
    else if (args[i] === '--decided-by') { flags.decidedBy = takeValue(args, i, args[i]); i++ }
    else if (args[i].startsWith('--')) {
      console.error(`未知选项: ${args[i]}（拼写错误会静默污染 provenance，拒绝执行）`)
      process.exit(2)
    }
    else rest.push(args[i])
  }
  return { flags, rest }
}

function main() {
  const [cmd, ...args] = process.argv.slice(2)
  const { flags, rest } = parseFlags(args)
  if (cmd === 'write') {
    if (rest.length !== 3) {
      console.error('用法: write <runDir> <record_type> <payload.json> [--produced-by X] [--stage S] [--attempt N]（位置参数须恰好 3 个）')
      process.exit(2)
    }
    const [runDir, recordType, payloadPath] = rest
    cmdWrite(runDir, recordType, payloadPath, flags)
  } else if (cmd === 'check') {
    if (rest.length < 2) {
      console.error('用法: check <runDir> <record.json> [...]')
      process.exit(2)
    }
    cmdCheck(rest[0], rest.slice(1))
  } else if (cmd === 'rollback') {
    if (rest.length !== 2) {
      console.error('用法: rollback <runDir> <root_cause> [--by human]')
      process.exit(2)
    }
    cmdRollback(rest[0], rest[1], flags)
  } else if (cmd === 'archive') {
    if (rest.length !== 1) {
      console.error('用法: archive <runDir>')
      process.exit(2)
    }
    cmdArchive(rest[0])
  } else if (cmd === 'reverify') {
    if (rest.length !== 1) {
      console.error('用法: reverify <runDir> [--reason <text>]')
      process.exit(2)
    }
    cmdReverify(rest[0], flags)
  } else if (cmd === 'budget') {
    if (rest.length !== 2) {
      console.error('用法: budget <runDir> <n> --decided-by <who> [--reason <text>]')
      process.exit(2)
    }
    cmdBudget(rest[0], rest[1], flags)
  } else {
    console.error('未知子命令:', cmd)
    process.exit(2)
  }
}

main()
