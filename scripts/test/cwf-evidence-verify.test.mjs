// cwf-evidence-verify.mjs 测试：§8.3 九项校验，合成证据链正例 + 九项各一负例
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyEvidenceChain } from '../cwf-evidence-verify.mjs'

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

const BASE_ACCEPTANCE = ['验收标准A', '验收标准B']
const HEAD = 'head-final'
const BRANCH = 'dev-cwf-test-01'

function makeRunDir(mutate) {
  const root = mkdtempSync(join(tmpdir(), 'cwf-ev-'))
  const runDir = join(root, '.agent-runs', 'cwf-ev-01')
  mkdirSync(runDir, { recursive: true })
  const run = {
    run_id: 'cwf-ev-01', issue_or_task_identity: '#999', workspace_id: 'wt-ev',
    repository: 'r', base_ref: 'main', base_commit: HEAD, work_branch: BRANCH,
    current_head: HEAD, stage: 'human_acceptance', attempt: 1,
  }
  const env = (record_type, stage, produced_by, payload) => ({
    record_type, record_version: 'v0.1.8', created_at: '2026-08-31T00:00:00Z',
    produced_by, run: { ...run, stage }, payload,
  })
  const records = {
    'requirements_baseline.json': env('requirements_baseline', 'requirements', 'dsh:dev', {
      goal: 'g', scope: { include: ['a'], exclude: ['b'] }, acceptance: BASE_ACCEPTANCE,
      gaps: [], status: 'confirmed', outcome: 'baseline_ready',
      baseline_revision: 'v1', human_confirmation: { confirmed_by: 'human', confirmed_at: '2026-08-31T00:00:00Z' },
    }),
    'design_package.json': env('design_package', 'design', 'dsh:dev', {
      summary: 's', outcome: 'package_ready', decision_required: false,
    }),
    'dev_handoff.json': env('dev_handoff', 'dev', 'dsh:dev', {
      summary: 's', outcome: 'handoff_ready', changes: [], self_check: [{ check: 'c', result: 'pass' }],
    }),
    'review_proof.a1.json': env('review_proof', 'review', 'ext:reviewer', {
      verdict: 'approve', findings: [], verified_branch: BRANCH, verified_head: HEAD, independent_session: true,
    }),
    'test_proof.a1.json': env('test_proof', 'test', 'ext:tester', {
      verdict: 'pass',
      acceptance_mapping: BASE_ACCEPTANCE.map(a => ({ acceptance_item: a, result: 'pass' })),
      findings: [], verified_branch: BRANCH, verified_head: HEAD, independent_session: true,
    }),
  }
  const assembled = {
    requirements_baseline_ref: 'requirements_baseline.json',
    design_package_ref: 'design_package.json',
    dev_handoff_ref: 'dev_handoff.json',
    review_proof_ref: 'review_proof.a1.json',
    test_proof_ref: 'test_proof.a1.json',
    integration_checkpoint: { target_ref: 'main', target_head_at_check: HEAD, target_advanced: false, proofs_state: 'still_valid' },
  }
  records['acceptance_package.a1.json'] = env('acceptance_package', 'human_acceptance', 'dsh:dev', {
    status: 'awaiting_decision', assembled,
  })
  if (mutate) mutate(records, run)
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(run, null, 2))
  writeFileSync(join(runDir, 'index.json'), JSON.stringify({
    acceptance_package: 'acceptance_package.a1.json',
  }, null, 2))
  for (const [f, rec] of Object.entries(records)) {
    writeFileSync(join(runDir, f), JSON.stringify(rec, null, 2))
  }
  return runDir
}

function checkOk(result, id) {
  const c = result.checks.find(c => c.id === id)
  return c ? c.ok : null
}

test('正例：完整合法证据链全部十二项通过', () => {
  const result = verifyEvidenceChain(makeRunDir(), { live: { head: HEAD, branch: BRANCH, targetHead: HEAD } })
  assert.equal(result.ok, true, JSON.stringify(result.checks, null, 1))
  // 原九项 + CHORE-110 的 ⑩ 配对 / ⑪ 知情批准 / ⑫ 签署凭据 + FIX-220 的 ⑬ 时间序 / ⑭ conditional_pass 磁盘复核
  assert.equal(result.checks.length, 14)
  assert.deepEqual(result.checks.map(c => c.id),
    ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧', '⑨', '⑩', '⑪', '⑫', '⑬', '⑭'])
  // 五类齐全属正式路线：不得声明缺失，⑩/⑪/⑫ 明确落 N/A 而非静默通过
  assert.equal(result.checks.find(c => c.id === '⑩').detail, '五类引用齐全，不得声明缺失')
  assert.equal(result.checks.find(c => c.id === '⑪').detail, '无缺失声明')
  assert.equal(result.checks.find(c => c.id === '⑫').detail, 'N/A（无缺失声明或尚未签收）')
})

test('① record_type 与 Stage 映射错配被拒', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    rs['review_proof.a1.json'].run.stage = 'dev'
  }))
  assert.equal(checkOk(r, '①'), false)
  assert.equal(r.ok, false)
})

test('② review 非 approve 被拒', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    rs['review_proof.a1.json'].payload.verdict = 'request_changes'
    rs['review_proof.a1.json'].payload.findings = [{ finding: 'f', root_cause: 'dev' }]
  }))
  assert.equal(checkOk(r, '②'), false)
})

test('③ lineage 断裂被拒', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    rs['test_proof.a1.json'].run.run_id = 'other-run'
  }))
  assert.equal(checkOk(r, '③'), false)
})

test('④ Proof HEAD 不一致被拒', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    rs['test_proof.a1.json'].payload.verified_head = 'old-head'
  }))
  assert.equal(checkOk(r, '④'), false)
})

test('⑤ baseline 未 confirmed 被拒', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    rs['requirements_baseline.json'].payload.status = 'draft'
  }))
  assert.equal(checkOk(r, '⑤'), false)
})

test('⑥ design 命中门未决被拒；chosen 不在呈递候选集被拒', () => {
  const pending = verifyEvidenceChain(makeRunDir(rs => {
    rs['design_package.json'].payload.outcome = 'decision_required'
  }))
  assert.equal(checkOk(pending, '⑥'), false)
  const badChoice = verifyEvidenceChain(makeRunDir(rs => {
    const p = rs['design_package.json'].payload
    p.outcome = 'package_ready'
    p.decision_required = true
    p.decision_required_reasons = ['r']
    p.decision_request = { question: 'q', options: [{ name: 'A', tradeoffs: 't' }], recommendation: 'A' }
    p.decision = { question: 'q', options: [{ name: 'A', tradeoffs: 't' }], chosen: 'B', rationale: 'r', decided_by: 'x', decided_at: '2026-08-31T00:00:00Z' }
  }))
  assert.equal(checkOk(badChoice, '⑥'), false)
})

test('⑦ dev 非 handoff_ready 被拒', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    rs['dev_handoff.json'].payload.outcome = 'blocked'
  }))
  assert.equal(checkOk(r, '⑦'), false)
})

test('⑧ 验收映射缺失基线条目被拒；重复被拒', () => {
  const missing = verifyEvidenceChain(makeRunDir(rs => {
    rs['test_proof.a1.json'].payload.acceptance_mapping = [{ acceptance_item: '验收标准A', result: 'pass' }]
  }))
  assert.equal(checkOk(missing, '⑧'), false)
  const dup = verifyEvidenceChain(makeRunDir(rs => {
    rs['test_proof.a1.json'].payload.acceptance_mapping = [
      { acceptance_item: '验收标准A', result: 'pass' },
      { acceptance_item: '验收标准A', result: 'pass' },
      { acceptance_item: '验收标准B', result: 'pass' },
    ]
  }))
  assert.equal(checkOk(dup, '⑧'), false)
})

test('② fail 证据链不得呈递（含有条件通过路径）', () => {
  const dir = makeRunDir(rs => {
    rs['test_proof.a1.json'].payload.verdict = 'fail'
    rs['test_proof.a1.json'].payload.findings = [{ finding: 'f', root_cause: 'dev' }]
    rs['test_proof.a1.json'].payload.acceptance_mapping[1].result = 'fail'
  })
  const strict = verifyEvidenceChain(dir)
  assert.equal(strict.ok, false) // M2：不再提供 user_accepted 放宽通道
  assert.equal(checkOk(strict, '②'), false)
})

test('④ checkpoint 条件不变量：target 已前进但未重跑被拒', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    rs['acceptance_package.a1.json'].payload.assembled.integration_checkpoint = {
      target_ref: 'main', target_head_at_check: HEAD, target_advanced: true, proofs_state: 'still_valid',
    }
  }))
  assert.equal(checkOk(r, '④'), false)
})

test('④ 实况 HEAD 为准：proof 绑定滞后 run.json 被拒，run.json 缓存滞后实况被拒', () => {
  // 新增提交后实况 HEAD 前进，proof 还绑旧 HEAD → 拒
  const staleProof = verifyEvidenceChain(makeRunDir(), { live: { head: 'head-new', branch: BRANCH, targetHead: HEAD } })
  assert.equal(checkOk(staleProof, '④'), false)
  // run.json current_head 落后于实况 → 拒（先 reverify）
  const staleRun = verifyEvidenceChain(makeRunDir((_rs, run) => { run.current_head = 'older' }), { live: { head: HEAD, branch: BRANCH, targetHead: HEAD } })
  assert.equal(checkOk(staleRun, '④'), false)
})

test('③ 全部记录同写错误 workspace_id（与 run.json 不符）被拒', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    for (const rec of Object.values(rs)) rec.run.workspace_id = 'ws-wrong'
  }))
  assert.equal(checkOk(r, '③'), false)
})

test('⑥ 命中门但缺 decision_request 被拒（呈递候选集丢失）', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    const p = rs['design_package.json'].payload
    p.outcome = 'package_ready'
    p.decision_required = true
    p.decision_required_reasons = ['r']
    p.decision = { question: 'q', options: [{ name: 'A', tradeoffs: 't' }], chosen: 'A', rationale: 'r', decided_by: 'x', decided_at: '2026-08-31T00:00:00Z' }
    // 注意：无 decision_request
  }))
  assert.equal(checkOk(r, '⑥'), false)
})

test('④ checkpoint 实况复核：记录后 target 再前进被拒；称未前进但实况已前进被拒', () => {
  // 记录后 target 前进 → 拒
  const moved = verifyEvidenceChain(makeRunDir(), { live: { head: HEAD, branch: BRANCH, targetHead: 'newer' } })
  assert.equal(checkOk(moved, '④'), false)
  // 记录称未前进但实况已前进 → 拒
  const lied = verifyEvidenceChain(makeRunDir(rs => {
    rs['acceptance_package.a1.json'].payload.assembled.integration_checkpoint.target_advanced = false
  }), { live: { head: HEAD, branch: BRANCH, targetHead: 'not-base' } })
  assert.equal(checkOk(lied, '④'), false)
})

test('④ 归档态回退 run.json（实况分支 ≠ run.work_branch 时不拿主检出比对）', () => {
  const r = verifyEvidenceChain(makeRunDir(), { live: null })
  assert.equal(checkOk(r, '④'), true) // 无 git → run.json 历史值，全过
})

test('⑨ 独立会话标志缺失/为假被拒（即使 produced_by 异源）', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    delete rs['test_proof.a1.json'].payload.independent_session
  }), { live: { head: HEAD, branch: BRANCH, targetHead: HEAD } })
  assert.equal(checkOk(r, '⑨'), false)
})

test('⑨ review/test 与 dev 同源被拒', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    rs['review_proof.a1.json'].produced_by = 'dsh:dev'
  }))
  assert.equal(checkOk(r, '⑨'), false)
})

// ── FIX-220：呈递一致性与有条件通过的磁盘复核 ──────────────────────────────
const decidedWith = (extra) => (rs) => {
  const p = rs['acceptance_package.a1.json'].payload
  Object.assign(p, { status: 'decided', decision: 'conditional_pass', decided_by: 'human', decided_at: '2026-09-01T00:00:00Z', verified_branch: BRANCH, verified_head: HEAD, ...extra })
}

test('⑭ conditional_pass 缺 feedback（绕过 cwf-record 直接落盘）被拒', () => {
  const r = verifyEvidenceChain(makeRunDir(decidedWith({})), { live: { head: HEAD, branch: BRANCH, targetHead: HEAD } })
  assert.equal(checkOk(r, '⑭'), false)
  assert.equal(r.ok, false)
})

test('⑭ conditional_pass 带 feedback 放行；accept 不要求 feedback', () => {
  const withFb = verifyEvidenceChain(makeRunDir(decidedWith({ feedback: '下一轮补批量清除' })), { live: { head: HEAD, branch: BRANCH, targetHead: HEAD } })
  assert.equal(checkOk(withFb, '⑭'), true)
  assert.equal(withFb.ok, true, JSON.stringify(withFb.checks, null, 1))
  const plainAccept = verifyEvidenceChain(makeRunDir(decidedWith({ decision: 'accept' })), { live: { head: HEAD, branch: BRANCH, targetHead: HEAD } })
  assert.equal(checkOk(plainAccept, '⑭'), true)
})

test('⑥ 已决 design 的 decision.question 与呈递问题不一致被拒（防事后换问题）', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    const p = rs['design_package.json'].payload
    p.outcome = 'package_ready'
    p.decision_required = true
    p.decision_required_reasons = ['r']
    p.decision_request = { question: '该选哪个方案？', options: [{ name: 'A', tradeoffs: 't' }], recommendation: 'A' }
    p.decision = { question: '换成另一个问题？', options: [{ name: 'A', tradeoffs: 't' }], chosen: 'A', rationale: 'r', decided_by: 'x', decided_at: '2026-08-31T00:00:00Z' }
  }))
  assert.equal(checkOk(r, '⑥'), false)
  assert.match(r.checks.find(c => c.id === '⑥').detail, /question/)
})

// ── FIX-220 ⑬：签收时刻不得早于所验提交（D-1/D-2/D-4）─────────────────────
const L = { head: HEAD, branch: BRANCH, targetHead: HEAD }
const decidedOn = (at) => (rs) => {
  const p = rs['acceptance_package.a1.json'].payload
  Object.assign(p, { status: 'decided', decision: 'accept', decided_by: 'human', decided_at: at, feedback: 'x', verified_branch: BRANCH, verified_head: HEAD })
}

test('⑬-b 签收早于所验提交 → 判失败，detail 给出倒挂分钟数与两个时间戳', () => {
  const r = verifyEvidenceChain(makeRunDir(decidedOn('2026-09-10T09:30:00Z')), { live: { ...L, commitDate: '2026-09-10T14:18:32Z' } })
  assert.equal(checkOk(r, '⑬'), false)
  assert.match(r.checks.find(c => c.id === '⑬').detail, /倒挂 288 分钟|倒挂 289 分钟/)
  assert.equal(r.ok, false)
})

test('⑬-b 提交早于签收 → 放行（零容差只在真倒挂时生效）', () => {
  const r = verifyEvidenceChain(makeRunDir(decidedOn('2026-09-10T09:30:00Z')), { live: { ...L, commitDate: '2026-09-10T08:00:00Z' } })
  assert.equal(checkOk(r, '⑬'), true)
  assert.equal(r.ok, true, JSON.stringify(r.checks, null, 1))
})

test('⑬-b 分钟级倒挂同样失败（D-2 不设阈值）', () => {
  const r = verifyEvidenceChain(makeRunDir(decidedOn('2026-09-08T00:42:24Z')), { live: { ...L, commitDate: '2026-09-08T00:55:19Z' } })
  assert.equal(checkOk(r, '⑬'), false)
})

test('⑬-b 提交本地不可达 → 显式报「未评估」但不阻断（D-4）', () => {
  const r = verifyEvidenceChain(makeRunDir(decidedOn('2026-09-10T09:30:00Z')))
  const c = r.checks.find(c => c.id === '⑬')
  assert.equal(c.ok, true)
  assert.match(c.detail, /未评估/)
})

test('⑬-a 记录 created_at 早于所载签收 → 只出提示，不改整链结论', () => {
  // 信封 created_at 固定 2026-08-31T00:00:00Z；把签收放在其后
  const r = verifyEvidenceChain(makeRunDir(decidedOn('2026-09-01T00:00:00Z')), { live: { ...L, commitDate: '2026-08-30T00:00:00Z' } })
  assert.equal(checkOk(r, '⑬'), true)
  assert.match(r.checks.find(c => c.id === '⑬').detail, /提示.*created_at/)
})

test('⑬ awaiting_decision 无 decided_at → 未评估不失败', () => {
  const r = verifyEvidenceChain(makeRunDir(), { live: L })
  assert.equal(checkOk(r, '⑬'), true)
  assert.equal(r.ok, true, JSON.stringify(r.checks, null, 1))
})
// —— CHORE-110 存在性分层：轻量档的引擎行为（规格 §7.2）——

const GAP_HUMAN = (who = 'human:song') => ({
  review_proof: { reason: '轻量路线未设独立评审节点', acknowledged_by: who, acknowledged_at: '2026-08-31T00:00:00Z' },
  test_proof: { reason: '轻量路线未设独立测试节点', acknowledged_by: who, acknowledged_at: '2026-08-31T00:00:00Z' },
})

// 把夹具改成轻量档：撤掉 review/test 引用（夹具里对应记录仍在盘上，用于验「谎称缺失」），
// 默认落到已签收态并带可核对签署来源。
function toLight(rs, { gaps = GAP_HUMAN(), signed = true, evidence = 'closeout.md §验收' } = {}) {
  const p = rs['acceptance_package.a1.json'].payload
  delete p.assembled.review_proof_ref
  delete p.assembled.test_proof_ref
  if (gaps) p.assembled.evidence_gaps = gaps
  if (signed) {
    p.status = 'decided'
    p.decision = 'accept'
    p.decided_by = 'human:song'
    p.decided_at = '2026-08-31T01:00:00Z'
    p.verified_branch = BRANCH
    p.verified_head = HEAD
    if (evidence) p.decided_by_evidence = evidence
  }
}

const LIVE = { live: { head: HEAD, branch: BRANCH, targetHead: HEAD } }

test('轻量档正例：缺 review/test 且已人工知情批准 → 全项通过', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => toLight(rs)), LIVE)
  assert.equal(r.ok, true, JSON.stringify(r.checks, null, 1))
  assert.match(checkOk(r, '②') && r.checks.find(c => c.id === '②').detail, /N\/A/)
  assert.equal(r.checks.find(c => c.id === '⑨').detail, 'N/A：无独立评审/测试记录（须见 ⑪ 知情批准）')
  assert.equal(r.checks.find(c => c.id === '⑩').detail, '已声明缺失 review_proof/test_proof')
  assert.equal(checkOk(r, '⑪'), true)
  assert.equal(checkOk(r, '⑫'), true)
})

test('轻量档负例：撤掉引用却未声明 evidence_gaps → ⑩ 拒（不许静默绕过评审）', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => toLight(rs, { gaps: null })), LIVE)
  assert.equal(checkOk(r, '⑩'), false)
  assert.match(r.checks.find(c => c.id === '⑩').detail, /未声明缺失=review_proof\/test_proof/)
  assert.equal(r.ok, false)
})

test('轻量档负例：引用其实在却声明缺失（谎称没评审）→ ⑩ 拒', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    toLight(rs)
    rs['acceptance_package.a1.json'].payload.assembled.review_proof_ref = 'review_proof.a1.json'
  }), LIVE)
  assert.equal(checkOk(r, '⑩'), false)
  assert.match(r.checks.find(c => c.id === '⑩').detail, /多报=review_proof/)
})

test('轻量档负例：知情批准人就是产生验收记录的会话 → ⑪ 拒（AI 代签）', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => toLight(rs, { gaps: GAP_HUMAN('dsh:dev') })), LIVE)
  assert.equal(checkOk(r, '⑪'), false)
  assert.match(r.checks.find(c => c.id === '⑪').detail, /代签/)
})

test('轻量档负例：已签收但无签署凭据 → ⑫ 拒', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => toLight(rs, { evidence: null })), LIVE)
  assert.equal(checkOk(r, '⑫'), false)
  assert.match(r.checks.find(c => c.id === '⑫').detail, /缺 decided_by_evidence/)
})

test('轻量档边界：尚未签收时 ⑫ 记 N/A，不因缺签署报错', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => toLight(rs, { signed: false })), LIVE)
  assert.equal(checkOk(r, '⑫'), true)
  assert.equal(r.checks.find(c => c.id === '⑫').detail, 'N/A（无缺失声明或尚未签收）')
})

test('PR Review 回归：缺引用又未声明时不得崩在 ⑧（Cursor Round 1 A 类）', () => {
  // 复现：撤掉 test_proof_ref + requirements_baseline_ref，但 evidence_gaps 只声明 design_package
  // → 缺失未被声明，na() 为假；修复前 ⑧ 走 else 分支读 test.payload 抛 TypeError，
  //   校验器整体崩溃，⑩ 的「漏报」判定根本没机会执行。
  const r = verifyEvidenceChain(makeRunDir(rs => {
    const a = rs['acceptance_package.a1.json'].payload.assembled
    delete a.test_proof_ref
    delete a.requirements_baseline_ref
    a.evidence_gaps = { design_package: GAP_HUMAN().review_proof }
  }), LIVE)
  assert.equal(checkOk(r, '⑧'), false, '⑧ 须判失败而不是抛异常')
  assert.match(r.checks.find(c => c.id === '⑧').detail, /未声明缺失/)
  assert.equal(checkOk(r, '⑩'), false, '⑩ 须同时报未声明与多报')
  assert.match(r.checks.find(c => c.id === '⑩').detail, /未声明缺失/)
  assert.match(r.checks.find(c => c.id === '⑩').detail, /多报=design_package/)
  assert.equal(r.ok, false)
})

test('轻量档边界：只缺一侧时另一侧仍按原口径校验（现存 test 非 pass 被拒）', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    toLight(rs)
    const p = rs['acceptance_package.a1.json'].payload
    p.assembled.test_proof_ref = 'test_proof.a1.json'
    p.assembled.evidence_gaps = { review_proof: GAP_HUMAN().review_proof }
    rs['test_proof.a1.json'].payload.verdict = 'fail'
    rs['test_proof.a1.json'].payload.findings = [{ finding: 'f', root_cause: 'dev' }]
  }), LIVE)
  assert.equal(checkOk(r, '②'), false)
  assert.equal(r.ok, false)
})

// ── WFM-80：签收后 target 前进按签收时点快照判定 ────────────────────────────
// 交付物删除检测需要真实 git 仓库（cat-file 判定路径在某一 revision 上是否存在），
// 故这一组用例建真实临时仓库，而不是只注入 live。
import { execFileSync } from 'node:child_process'
import { parseAreaPaths, deliveredFilesDeletedByTarget } from '../cwf-evidence-verify.mjs'

function gitIn(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeGitRepo() {
  const root = mkdtempSync(join(tmpdir(), 'cwf-ev-git-'))
  gitIn(root, ['init', '-q', '-b', 'main', '--template='])
  gitIn(root, ['config', 'user.email', 't@t'])
  gitIn(root, ['config', 'user.name', 't'])
  return root
}

function commitFiles(root, files, message) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  gitIn(root, ['add', '-A'])
  gitIn(root, ['commit', '-q', '-m', message])
  return gitIn(root, ['rev-parse', 'HEAD'])
}

test('parseAreaPaths：area 的并列写法拆成候选路径，描述性尾巴被剥离', () => {
  assert.deepEqual(parseAreaPaths('scripts/a.mjs、scripts/b.mjs'), ['scripts/a.mjs', 'scripts/b.mjs'])
  assert.deepEqual(parseAreaPaths('docs/x.json + docs/y.json'), ['docs/x.json', 'docs/y.json'])
  assert.deepEqual(parseAreaPaths('`scripts/a.mjs`'), ['scripts/a.mjs'])
  // 行内说明尾巴（全角/半角括号）不算路径的一部分
  assert.deepEqual(parseAreaPaths('scripts/a.mjs（新增守卫）'), ['scripts/a.mjs'])
  assert.deepEqual(parseAreaPaths('scripts/a.mjs (guard)'), ['scripts/a.mjs'])
  // 纯描述性文字照常返回，由「快照上是否存在」这一步过滤掉
  assert.deepEqual(parseAreaPaths('修复（审查 R1）'), ['修复'])
  assert.deepEqual(parseAreaPaths(''), [])
})

test('parseAreaPaths：并列写法里的裸文件名补上前面片段的目录前缀', () => {
  // 少写目录前缀是常见写法；不补前缀会漏掉真实交付文件，进而在删除检测里漏报
  assert.deepEqual(parseAreaPaths('packages/x/src/client.js、host.js'), [
    'packages/x/src/client.js', 'packages/x/src/host.js', 'host.js',
  ])
  assert.deepEqual(parseAreaPaths('dsh/roles/dev.md、test.md、review.md'), [
    'dsh/roles/dev.md', 'dsh/roles/test.md', 'test.md', 'dsh/roles/review.md', 'review.md',
  ])
  // 首个片段无目录前缀时无从推导，保持原样（后续由「快照上是否存在」过滤）
  assert.deepEqual(parseAreaPaths('a.mjs、b.mjs'), ['a.mjs', 'b.mjs'])
})

test('deliveredFilesDeletedByTarget：只认声明范围，且只认「被删除」', () => {
  const root = makeGitRepo()
  commitFiles(root, { 'a.mjs': '1', 'b.mjs': '1', 'c.mjs': '1' }, 'snap')
  const snap2 = commitFiles(root, { 'd.mjs': '1' }, 'snap2')
  // target 上 a 被删、b 被改、c 未动；d 未动
  gitIn(root, ['rm', '-q', 'a.mjs'])
  writeFileSync(join(root, 'b.mjs'), '2')
  const target = commitFiles(root, { 'b.mjs': '2' }, 'target')
  const runDir = join(root, '.agent-runs', 'r1')
  mkdirSync(runDir, { recursive: true })

  // 声明 a、b、c、d：只有 a 被删 → 命中 a
  const declared = { payload: { changes: [{ area: 'a.mjs、b.mjs' }, { area: 'c.mjs + d.mjs' }] } }
  const hit = deliveredFilesDeletedByTarget(runDir, snap2, target, declared)
  assert.equal(hit.ok, true)
  assert.deepEqual(hit.deleted, ['a.mjs'])
  assert.equal(hit.total, 4)

  // 只声明 b（内容漂移）→ 不判删除
  const driftOnly = deliveredFilesDeletedByTarget(runDir, snap2, target, { payload: { changes: [{ area: 'b.mjs' }] } })
  assert.equal(driftOnly.ok, true)
  assert.deepEqual(driftOnly.deleted, [])

  // 声明里含描述性文字与非路径 → 被忽略，不报错
  const mixed = deliveredFilesDeletedByTarget(runDir, snap2, target, { payload: { changes: [{ area: '修复（审查 R1）' }, { area: 'c.mjs' }] } })
  assert.equal(mixed.ok, true)
  assert.equal(mixed.total, 1)
  assert.deepEqual(mixed.deleted, [])

  // 声明全部解析不出真实文件 → 未评估（不判绿为「无实质变化」）
  const none = deliveredFilesDeletedByTarget(runDir, snap2, target, { payload: { changes: [{ area: '不存在的路径' }] } })
  assert.equal(none.ok, false)
  assert.match(none.reason, /未解析出可核对的交付文件/)

  // 缺 changes → 未评估
  const noChanges = deliveredFilesDeletedByTarget(runDir, snap2, target, { payload: {} })
  assert.equal(noChanges.ok, false)
  assert.match(noChanges.reason, /未声明 changes/)

  // 快照不可达 → 未评估，而不是当成没有删除
  const badSnap = deliveredFilesDeletedByTarget(runDir, 'deadbeef', target, declared)
  assert.equal(badSnap.ok, false)
  assert.match(badSnap.reason, /签收快照/)
})

test('④ 签收后：主干前进不再判红（死锁解除），detail 说明按快照判定', () => {
  const root = makeGitRepo()
  const base = commitFiles(root, { 'pkg/a.mjs': 'a0' }, 'base')
  const head = commitFiles(root, { 'pkg/a.mjs': 'a1' }, 'dev work')
  const target = commitFiles(root, { 'other.mjs': 'x' }, 'unrelated main advance')
  const runDir = join(root, '.agent-runs', 'r1')
  mkdirSync(runDir, { recursive: true })
  const run = {
    run_id: 'r1', issue_or_task_identity: '#1', workspace_id: 'w', repository: 'r',
    base_ref: 'main', base_commit: base, work_branch: 'dev-r1', current_head: head,
    stage: 'human_acceptance', attempt: 1,
  }
  // ⑨ 要求 review/test 与 dev 异源：produced_by 不能相同
  const env = (t, stage, payload, producedBy = 'x') => ({ record_type: t, record_version: 'v0.1.8', created_at: '2026-08-31T00:00:00Z', produced_by: producedBy, run: { ...run, stage }, payload })
  const records = {
    'requirements_baseline.json': env('requirements_baseline', 'requirements', {
      goal: 'g', scope: { include: [], exclude: [] }, acceptance: ['A'], gaps: [], status: 'confirmed',
      outcome: 'baseline_ready', baseline_revision: 'v1', human_confirmation: { confirmed_by: 'h', confirmed_at: '2026-08-31T00:00:00Z' },
    }),
    'design_package.json': env('design_package', 'design', { summary: 's', outcome: 'package_ready', decision_required: false }),
    'dev_handoff.json': env('dev_handoff', 'dev', {
      summary: 's', outcome: 'handoff_ready', changes: [{ area: 'pkg/a.mjs' }], self_check: [{ check: 'c', result: 'pass' }],
    }),
    'review_proof.a1.json': env('review_proof', 'review', { verdict: 'approve', findings: [], verified_branch: 'dev-r1', verified_head: head, independent_session: true }),
    'test_proof.a1.json': env('test_proof', 'test', {
      verdict: 'pass', acceptance_mapping: [{ acceptance_item: 'A', result: 'pass' }],
      findings: [], verified_branch: 'dev-r1', verified_head: head, independent_session: true,
    }),
  }
  records['acceptance_package.a1.json'] = env('acceptance_package', 'human_acceptance', {
    status: 'decided', decision: 'accept', decided_by: 'human', decided_at: '2026-09-01T00:00:00Z',
    verified_branch: 'dev-r1', verified_head: head,
    assembled: {
      requirements_baseline_ref: 'requirements_baseline.json',
      design_package_ref: 'design_package.json',
      dev_handoff_ref: 'dev_handoff.json',
      review_proof_ref: 'review_proof.a1.json',
      test_proof_ref: 'test_proof.a1.json',
      integration_checkpoint: { target_ref: 'main', target_head_at_check: base, target_advanced: true, proofs_state: 'rerun_completed' },
    },
  })
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(run, null, 2))
  writeFileSync(join(runDir, 'index.json'), JSON.stringify({ acceptance_package: 'acceptance_package.a1.json' }, null, 2))
  for (const [f, rec] of Object.entries(records)) writeFileSync(join(runDir, f), JSON.stringify(rec, null, 2))

  // 签收后：target 前进（base → target）但交付文件仍在 → 不判红
  const after = verifyEvidenceChain(runDir, { live: { head, branch: 'dev-r1', targetHead: target } })
  assert.equal(checkOk(after, '④'), true, JSON.stringify(after.checks.find(c => c.id === '④')))
  assert.match(after.checks.find(c => c.id === '④').detail, /按签收时点快照判定/)

  // 同一包改成未签收 → 仍按实况严格比对，target 前进判红（不放松）
  const pending = JSON.parse(JSON.stringify(records))
  const pp = pending['acceptance_package.a1.json'].payload
  for (const k of ['decision', 'decided_by', 'decided_at', 'verified_branch', 'verified_head']) delete pp[k]
  pp.status = 'awaiting_decision'
  writeFileSync(join(runDir, 'acceptance_package.a1.json'), JSON.stringify(pending['acceptance_package.a1.json'], null, 2))
  const before = verifyEvidenceChain(runDir, { live: { head, branch: 'dev-r1', targetHead: target } })
  assert.equal(checkOk(before, '④'), false)
  assert.match(before.checks.find(c => c.id === '④').detail, /checkpoint 过期/)
})

test('④ 签收后：交付文件被目标分支删除 → 判红并指出文件', () => {
  const root = makeGitRepo()
  const base = commitFiles(root, { 'keep.mjs': 'k', 'doomed.mjs': 'd' }, 'base')
  const head = commitFiles(root, { 'keep.mjs': 'k2' }, 'dev work')
  const target = (() => {
    gitIn(root, ['rm', '-q', 'doomed.mjs'])
    return commitFiles(root, { 'unrelated.mjs': 'u' }, 'main deletes deliverable')
  })()
  const runDir = join(root, '.agent-runs', 'r1')
  mkdirSync(runDir, { recursive: true })
  const run = {
    run_id: 'r1', issue_or_task_identity: '#1', workspace_id: 'w', repository: 'r',
    base_ref: 'main', base_commit: base, work_branch: 'dev-r1', current_head: head,
    stage: 'human_acceptance', attempt: 1,
  }
  const env = (t, stage, payload) => ({ record_type: t, record_version: 'v0.1.8', created_at: '2026-08-31T00:00:00Z', produced_by: 'x', run: { ...run, stage }, payload })
  const records = {
    'requirements_baseline.json': env('requirements_baseline', 'requirements', {
      goal: 'g', scope: { include: [], exclude: [] }, acceptance: ['A'], gaps: [], status: 'confirmed',
      outcome: 'baseline_ready', baseline_revision: 'v1', human_confirmation: { confirmed_by: 'h', confirmed_at: '2026-08-31T00:00:00Z' },
    }),
    'design_package.json': env('design_package', 'design', { summary: 's', outcome: 'package_ready', decision_required: false }),
    'dev_handoff.json': env('dev_handoff', 'dev', {
      summary: 's', outcome: 'handoff_ready', changes: [{ area: 'keep.mjs、doomed.mjs' }], self_check: [{ check: 'c', result: 'pass' }],
    }),
    'review_proof.a1.json': env('review_proof', 'review', { verdict: 'approve', findings: [], verified_branch: 'dev-r1', verified_head: head, independent_session: true }),
    'test_proof.a1.json': env('test_proof', 'test', {
      verdict: 'pass', acceptance_mapping: [{ acceptance_item: 'A', result: 'pass' }],
      findings: [], verified_branch: 'dev-r1', verified_head: head, independent_session: true,
    }),
  }
  records['acceptance_package.a1.json'] = env('acceptance_package', 'human_acceptance', {
    status: 'decided', decision: 'accept', decided_by: 'human', decided_at: '2026-09-01T00:00:00Z',
    verified_branch: 'dev-r1', verified_head: head,
    assembled: {
      requirements_baseline_ref: 'requirements_baseline.json',
      design_package_ref: 'design_package.json',
      dev_handoff_ref: 'dev_handoff.json',
      review_proof_ref: 'review_proof.a1.json',
      test_proof_ref: 'test_proof.a1.json',
      integration_checkpoint: { target_ref: 'main', target_head_at_check: base, target_advanced: true, proofs_state: 'rerun_completed' },
    },
  })
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(run, null, 2))
  writeFileSync(join(runDir, 'index.json'), JSON.stringify({ acceptance_package: 'acceptance_package.a1.json' }, null, 2))
  for (const [f, rec] of Object.entries(records)) writeFileSync(join(runDir, f), JSON.stringify(rec, null, 2))

  const r = verifyEvidenceChain(runDir, { live: { head, branch: 'dev-r1', targetHead: target } })
  const c4 = r.checks.find(c => c.id === '④')
  assert.equal(c4.ok, false)
  assert.match(c4.detail, /交付物已被目标分支删除/)
  assert.match(c4.detail, /doomed\.mjs/)
  assert.equal(r.ok, false)
})

test('④ 签收后：引用 Proof 与签收快照不一致仍判红（记录自身矛盾，不洗绿）', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    const p = rs['acceptance_package.a1.json'].payload
    Object.assign(p, {
      status: 'decided', decision: 'accept', decided_by: 'human', decided_at: '2026-09-01T00:00:00Z',
      verified_branch: BRANCH, verified_head: HEAD,
    })
    // 引用 Proof 指向另一个 head —— 签收快照与证据记录的版本对不上
    rs['review_proof.a1.json'].payload.verified_head = 'other-head'
  }), { live: { head: HEAD, branch: BRANCH, targetHead: HEAD } })
  const c4 = r.checks.find(c => c.id === '④')
  assert.equal(c4.ok, false)
  assert.match(c4.detail, /签收快照/)
})

test('④ 未签收且实况 target 不可得 → 显式「未评估」，不静默当通过', () => {
  // targetHead 传 null 模拟 fetch 失败（base_ref 指向不可达远端）
  const r = verifyEvidenceChain(makeRunDir(), { live: { head: HEAD, branch: BRANCH, targetHead: null } })
  const c4 = r.checks.find(c => c.id === '④')
  assert.equal(c4.ok, true, '不可得不阻断')
  assert.match(c4.detail, /未评估/)
  assert.doesNotMatch(c4.detail, /^ok$/, '不得呈现为裸 ok')
})

// ── WFM-80 审查轮（Review R1）：B-1/B-2 缺陷回归 + 变异体覆盖缺口 ──────────────
test('parseAreaPaths：括号内含分隔符时不得切断真路径（Review B-1）', () => {
  // 行内说明本身含「+」「、」等分隔符时，必须先剥说明再切分
  assert.deepEqual(
    parseAreaPaths('packages/dsh-visual-workflow/src/client.js（合并 + 收敛）'),
    ['packages/dsh-visual-workflow/src/client.js'],
  )
  assert.deepEqual(
    parseAreaPaths('docs/tasks/registry.json + BOARD.md（第二次同步）'),
    ['docs/tasks/registry.json', 'docs/tasks/BOARD.md', 'BOARD.md'],
  )
  // 真实在盘样本同形（loc-016-r1 的 dev_handoff.a11）
  assert.deepEqual(
    parseAreaPaths('packages/dsh-visual-workflow/src/client.js（F1 修复）'),
    ['packages/dsh-visual-workflow/src/client.js'],
  )
})

test('deliveredFilesDeletedByTarget：括号含分隔符时仍能检出被删交付物（Review B-1 端到端）', () => {
  const root = makeGitRepo()
  const snap = commitFiles(root, { 'src/client.js': 'c', 'docs/a.md': 'a' }, 'snap')
  gitIn(root, ['rm', '-q', 'src/client.js'])
  const target = commitFiles(root, { 'docs/a.md': 'a2' }, 'target deletes client.js')
  const runDir = join(root, '.agent-runs', 'r1')
  mkdirSync(runDir, { recursive: true })
  const declared = { payload: { changes: [{ area: 'src/client.js（合并 + 收敛）' }, { area: 'docs/a.md' }] } }
  const r = deliveredFilesDeletedByTarget(runDir, snap, target, declared)
  assert.equal(r.ok, true)
  assert.deepEqual(r.deleted, ['src/client.js'], '真删除不得因括号说明被漏报')
})

test('④ 签收后缺 verified_head/verified_branch → 不得判绿（Review B-2）', () => {
  // 绕过 schema 手改或残缺记录：比对会退化成 undefined === undefined，
  // 若不拦就会「没核对却报绿」，与 R-4 冲突
  const r = verifyEvidenceChain(makeRunDir(rs => {
    const p = rs['acceptance_package.a1.json'].payload
    Object.assign(p, {
      status: 'decided', decision: 'accept', decided_by: 'human', decided_at: '2026-09-01T00:00:00Z',
      // 故意不写 verified_branch / verified_head
    })
    // Proof 也缺 verified_*，制造 undefined === undefined
    delete rs['review_proof.a1.json'].payload.verified_head
    delete rs['review_proof.a1.json'].payload.verified_branch
    delete rs['test_proof.a1.json'].payload.verified_head
    delete rs['test_proof.a1.json'].payload.verified_branch
  }), { live: { head: HEAD, branch: BRANCH, targetHead: HEAD } })
  const c4 = r.checks.find(c => c.id === '④')
  assert.equal(c4.ok, false, '快照缺失不得视为已核对')
  assert.match(c4.detail, /无法核对 Proof 与签收快照/)
  assert.equal(r.ok, false)
})

test('④ 签收后再无 target 前进时不写「checkpoint 过期」（变异体覆盖）', () => {
  // 覆盖「签收后不再比实时 target」这条语义：即便 target 与 checkpoint 记录不同也不报过期
  const r = verifyEvidenceChain(makeRunDir(rs => {
    const p = rs['acceptance_package.a1.json'].payload
    Object.assign(p, {
      status: 'decided', decision: 'accept', decided_by: 'human', decided_at: '2026-09-01T00:00:00Z',
      verified_branch: BRANCH, verified_head: HEAD,
    })
  }), { live: { head: HEAD, branch: BRANCH, targetHead: 'a-different-later-head' } })
  const c4 = r.checks.find(c => c.id === '④')
  assert.equal(c4.ok, true, '签收后主干前进不判红：' + c4.detail)
  assert.doesNotMatch(c4.detail, /checkpoint 过期/)
})

test('④ 签收后工作分支继续推进（run.current_head 落后实况）不判红（变异体覆盖）', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    const p = rs['acceptance_package.a1.json'].payload
    Object.assign(p, {
      status: 'decided', decision: 'accept', decided_by: 'human', decided_at: '2026-09-01T00:00:00Z',
      verified_branch: BRANCH, verified_head: HEAD,
    })
    // 签收快照仍是 HEAD，但工作分支已前进到 head-later
    rs['review_proof.a1.json'].payload.verified_head = HEAD
    rs['test_proof.a1.json'].payload.verified_head = HEAD
  }), { live: { head: 'head-later', branch: BRANCH, targetHead: HEAD } })
  const c4 = r.checks.find(c => c.id === '④')
  assert.equal(c4.ok, true, '签收后分支继续推进不判红：' + c4.detail)
  assert.doesNotMatch(c4.detail, /落后于实况/)
})

test('deliveredFilesDeletedByTarget：目录形态声明不贡献交付文件（变异体覆盖）', () => {
  // 目录表示「涉及这一带」而非交付物本身；展开会把目录内他人改动算作本任务交付
  const root = makeGitRepo()
  const snap = commitFiles(root, { 'scripts/test/a.test.mjs': '1', 'scripts/x.mjs': 'x' }, 'snap')
  gitIn(root, ['rm', '-q', 'scripts/test/a.test.mjs'])
  const target = commitFiles(root, { 'scripts/x.mjs': 'x2' }, 'target')
  const runDir = join(root, '.agent-runs', 'r1')
  mkdirSync(runDir, { recursive: true })
  const r = deliveredFilesDeletedByTarget(runDir, snap, target, {
    payload: { changes: [{ area: 'scripts/test' }, { area: 'scripts/x.mjs' }] },
  })
  assert.equal(r.ok, true)
  assert.deepEqual(r.deleted, [], '目录声明不得把目录内的删除算成本任务交付物被删')
  assert.equal(r.total, 1, '只计入 scripts/x.mjs')
})

test('④ 签收后 target 不可得 → 显式未评估（变异体覆盖）', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    const p = rs['acceptance_package.a1.json'].payload
    Object.assign(p, {
      status: 'decided', decision: 'accept', decided_by: 'human', decided_at: '2026-09-01T00:00:00Z',
      verified_branch: BRANCH, verified_head: HEAD,
    })
  }), { live: { head: HEAD, branch: BRANCH, targetHead: null } })
  const c4 = r.checks.find(c => c.id === '④')
  assert.equal(c4.ok, true)
  assert.match(c4.detail, /未评估实质变化/)
})

// ── WFM-80 审查轮 R2：剥括号改为行尾锚定 + 残留声明可数 ───────────────────────
test('parseAreaPaths：路径自带的括号不得被当作说明剥掉（R2 回归）', () => {
  // 上一版「剥掉一切括号内容」会把真实文件名切坏——真实仓库目前无此类文件，
  // 但这属于把「真实路径形态」从支持改为不支持，必须锁住
  assert.deepEqual(parseAreaPaths('scripts/foo(bar).mjs'), ['scripts/foo(bar).mjs'])
  assert.deepEqual(parseAreaPaths('scripts/foo（bar）.mjs'), ['scripts/foo（bar）.mjs'])
  assert.deepEqual(parseAreaPaths('a/b(c)/d.mjs、e.mjs'), ['a/b(c)/d.mjs', 'a/b(c)/e.mjs', 'e.mjs'])
})

test('parseAreaPaths：行尾说明才剥，句中括号保留（R2 定位口径）', () => {
  // 说明紧跟分隔符/串尾 → 剥
  assert.deepEqual(parseAreaPaths('scripts/a.mjs (guard)'), ['scripts/a.mjs'])
  assert.deepEqual(parseAreaPaths('a.mjs（x）、b.mjs'), ['a.mjs', 'b.mjs'])
  assert.deepEqual(parseAreaPaths('a.mjs（x）（y）'), ['a.mjs'])
  // 括号在路径中间/未闭合 → 无法确认是说明，保持原样（后续按存在性过滤）
  assert.deepEqual(parseAreaPaths('src/client.js（未闭合'), ['src/client.js（未闭合'])
  assert.deepEqual(parseAreaPaths('src/client.js（含 (默认) 处理）'), ['src/client.js（含 (默认) 处理）'])
})

test('deliveredFilesDeletedByTarget：未解析出的声明条数须可数，不得静默吞掉', () => {
  const root = makeGitRepo()
  const snap = commitFiles(root, { 'src/client.js': 'c', 'docs/a.md': 'a' }, 'snap')
  const target = commitFiles(root, { 'docs/a.md': 'a2' }, 'target')
  const runDir = join(root, '.agent-runs', 'r1')
  mkdirSync(runDir, { recursive: true })
  // 4 条声明：2 条能解析到真实文件，2 条是描述性/未闭合括号
  const r = deliveredFilesDeletedByTarget(runDir, snap, target, {
    payload: { changes: [{ area: 'src/client.js' }, { area: 'docs/a.md' }, { area: '修复（审查 R1）' }, { area: '未知（未闭合' }] },
  })
  assert.equal(r.ok, true)
  assert.equal(r.total, 2, '只有 2 条解析到真实文件')
  assert.equal(r.unresolved, 2, '未解析出的条数必须如实报出')
  assert.deepEqual(r.deleted, [])
})

test('deliveredFilesDeletedByTarget：unresolved 按声明条目计，不被裸名派生候选虚增（Review R3）', () => {
  const root = makeGitRepo()
  const snap = commitFiles(root, {
    'pkg/locales/zh.json': 'z', 'pkg/locales/en.json': 'e', 'pkg/a.mjs': 'a',
  }, 'snap')
  const target = commitFiles(root, { 'pkg/a.mjs': 'a2' }, 'target')
  const runDir = join(root, '.agent-runs', 'r1')
  mkdirSync(runDir, { recursive: true })
  // 5 条声明：3 条能解析到真实文件，2 条不能（描述性文字 + 目录）
  const r = deliveredFilesDeletedByTarget(runDir, snap, target, {
    payload: {
      changes: [
        { area: 'pkg/a.mjs' },
        { area: 'pkg/locales/zh.json + en.json' }, // 裸名派生 en.json，但本条目已能被解析
        { area: '修复（审查 R1）' },                 // 解析不出
        { area: 'pkg/locales' },                      // 目录，不贡献
      ],
    },
  })
  assert.equal(r.ok, true)
  assert.equal(r.declaredEntries, 4)
  assert.equal(r.unresolved, 2, '只有「描述性文字」与「目录」两条算未解析，裸名派生噪声不得虚增')
  // 裸名 en.json 补前缀后成为 pkg/locales/en.json，是真实交付文件，应计入
  assert.equal(r.total, 3, 'a.mjs、zh.json、en.json 三个真实文件计入')
})

test('④ 签收后：detail 的披露数字必须精确（数字变化要被发现）', () => {
  const root = makeGitRepo()
  const base = commitFiles(root, { 'a.mjs': '1' }, 'base')
  const head = commitFiles(root, { 'a.mjs': '2', 'b.mjs': '1' }, 'dev')
  const target = commitFiles(root, { 'c.mjs': '1' }, 'target')
  const runDir = join(root, '.agent-runs', 'r1')
  mkdirSync(runDir, { recursive: true })
  const run = {
    run_id: 'r1', issue_or_task_identity: '#1', workspace_id: 'w', repository: 'r',
    base_ref: 'main', base_commit: base, work_branch: 'dev-r1', current_head: head,
    stage: 'human_acceptance', attempt: 1,
  }
  const env = (t, stage, payload) => ({ record_type: t, record_version: 'v0.1.8', created_at: '2026-08-31T00:00:00Z', produced_by: 'x', run: { ...run, stage }, payload })
  const records = {
    'requirements_baseline.json': env('requirements_baseline', 'requirements', {
      goal: 'g', scope: { include: [], exclude: [] }, acceptance: ['A'], gaps: [], status: 'confirmed',
      outcome: 'baseline_ready', baseline_revision: 'v1', human_confirmation: { confirmed_by: 'h', confirmed_at: '2026-08-31T00:00:00Z' },
    }),
    'design_package.json': env('design_package', 'design', { summary: 's', outcome: 'package_ready', decision_required: false }),
    'dev_handoff.json': env('dev_handoff', 'dev', {
      summary: 's', outcome: 'handoff_ready',
      // 3 条声明：2 条有效、1 条是描述性文字
      changes: [{ area: 'a.mjs' }, { area: 'b.mjs' }, { area: '修复（审查 R1）' }],
      self_check: [{ check: 'c', result: 'pass' }],
    }),
    'review_proof.a1.json': env('review_proof', 'review', { verdict: 'approve', findings: [], verified_branch: 'dev-r1', verified_head: head, independent_session: true }),
    'test_proof.a1.json': env('test_proof', 'test', {
      verdict: 'pass', acceptance_mapping: [{ acceptance_item: 'A', result: 'pass' }],
      findings: [], verified_branch: 'dev-r1', verified_head: head, independent_session: true,
    }),
  }
  records['acceptance_package.a1.json'] = env('acceptance_package', 'human_acceptance', {
    status: 'decided', decision: 'accept', decided_by: 'human', decided_at: '2026-09-01T00:00:00Z',
    verified_branch: 'dev-r1', verified_head: head,
    assembled: {
      requirements_baseline_ref: 'requirements_baseline.json',
      design_package_ref: 'design_package.json',
      dev_handoff_ref: 'dev_handoff.json',
      review_proof_ref: 'review_proof.a1.json',
      test_proof_ref: 'test_proof.a1.json',
      integration_checkpoint: { target_ref: 'main', target_head_at_check: base, target_advanced: true, proofs_state: 'rerun_completed' },
    },
  })
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(run, null, 2))
  writeFileSync(join(runDir, 'index.json'), JSON.stringify({ acceptance_package: 'acceptance_package.a1.json' }, null, 2))
  for (const [f, rec] of Object.entries(records)) writeFileSync(join(runDir, f), JSON.stringify(rec, null, 2))

  const r = verifyEvidenceChain(runDir, { live: { head, branch: 'dev-r1', targetHead: target } })
  const c4 = r.checks.find(c => c.id === '④')
  assert.equal(c4.ok, true, c4.detail)
  // 精确断言：2 个交付文件 + 1 条未解析（共 3 条）——数字被改就会失败
  assert.match(c4.detail, /声明的 2 个交付文件仍在目标分支/)
  assert.match(c4.detail, /另有 1 条声明未解析出快照文件（共 3 条，未参与核对）/)
})

test('④ 签收后：detail 披露未解析出的声明条数（防读者误以为全覆盖）', () => {
  const r = verifyEvidenceChain(makeRunDir(rs => {
    const p = rs['acceptance_package.a1.json'].payload
    Object.assign(p, {
      status: 'decided', decision: 'accept', decided_by: 'human', decided_at: '2026-09-01T00:00:00Z',
      verified_branch: BRANCH, verified_head: HEAD,
    })
    // 夹具里没有真实 git 仓库，快照不可达 → 落到未评估；此处只验未评估措辞不冒进
    rs['dev_handoff.json'].payload.changes = [{ area: '修复（审查 R1）' }]
  }), { live: { head: HEAD, branch: BRANCH, targetHead: HEAD } })
  const c4 = r.checks.find(c => c.id === '④')
  // 无真实仓库：交付集不可计算，必须显式未评估而非裸 ok
  assert.equal(c4.ok, true)
  assert.match(c4.detail, /未评估|未解析出/)
  assert.notEqual(c4.detail, 'ok')
})

// ── PR #399 审查：Windows 路径分隔符 + 同名目录掩盖删除 ──────────────────────
test('parseAreaPaths：裸名补前缀恒用 Git 正斜杠，Windows 下也不产生反斜杠（PR #399 B-1）', () => {
  // Git 对象树路径恒为 `/`；Windows 上 path.join 会生成 `scripts\\b.mjs`，
  // git cat-file 找不到，导致同目录简写的第二个文件被漏报删除。
  // Unix 上 join 与 posix.join 行为相同，需额外做源码级守护，防止有人改回平台相关的 join。
  const wrong = win32.join('scripts', 'b.mjs')
  assert.match(wrong, /\\/, '反证：Windows join 确实产生反斜杠')
  const srcPath = fileURLToPath(new URL('../cwf-evidence-verify.mjs', import.meta.url))
  const src = readFileSync(srcPath, 'utf-8')
  assert.match(src, /import\s*\{[^}]*posix[^}]*\}\s*from\s*['"]node:path['"]/, '必须导入 posix')
  assert.match(src, /out\.push\(posix\.join\(lastDir, piece\)/, '裸名补前缀必须用 posix.join')

  const parsed = parseAreaPaths('scripts/a.mjs、b.mjs')
  assert.ok(parsed.includes('scripts/b.mjs'), '补前缀必须是正斜杠 Git 路径')
  assert.ok(!parsed.some(p => p.includes('\\')), '不得出现任何反斜杠路径')
  assert.deepEqual(parsed, ['scripts/a.mjs', 'scripts/b.mjs', 'b.mjs'])
})

test('deliveredFilesDeletedByTarget：Windows 风格路径不得漏报同目录简写文件删除（PR #399 B-1 端到端）', () => {
  const root = makeGitRepo()
  const snap = commitFiles(root, { 'scripts/a.mjs': 'a', 'scripts/b.mjs': 'b' }, 'snap')
  // target 保留 a.mjs、删除 b.mjs
  gitIn(root, ['rm', '-q', 'scripts/b.mjs'])
  const target = commitFiles(root, { 'scripts/a.mjs': 'a2' }, 'target deletes b.mjs')
  const runDir = join(root, '.agent-runs', 'r1')
  mkdirSync(runDir, { recursive: true })

  // 声明用同目录简写；补前缀必须产出 Git 可用的正斜杠路径，才能抓到 b.mjs 被删
  const r = deliveredFilesDeletedByTarget(runDir, snap, target, {
    payload: { changes: [{ area: 'scripts/a.mjs、b.mjs' }] },
  })
  assert.equal(r.ok, true)
  assert.ok(r.deleted.includes('scripts/b.mjs'), '同目录简写的 b.mjs 被删必须被检出')
})

test('deliveredFilesDeletedByTarget：交付文件被同名目录替换 → 判为删除（PR #399 B-2）', () => {
  const root = makeGitRepo()
  // 签收快照：docs/guide 是一个文件
  const snap = commitFiles(root, { 'docs/guide': 'file content' }, 'snap: guide is a file')
  // target：删掉该文件，新增同名目录 docs/guide/index.md
  gitIn(root, ['rm', '-q', 'docs/guide'])
  const target = (() => {
    const abs = join(root, 'docs', 'guide', 'index.md')
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, 'now a directory')
    gitIn(root, ['add', '-A'])
    gitIn(root, ['commit', '-q', '-m', 'target: guide becomes directory'])
    return gitIn(root, ['rev-parse', 'HEAD'])
  })()
  const runDir = join(root, '.agent-runs', 'r1')
  mkdirSync(runDir, { recursive: true })

  //  sanity: git cat-file -e 对目录也返回成功，这正是 B-2 的根因
  assert.equal(existsAtRevisionForTest(root, target, 'docs/guide'), true)
  assert.equal(isTreeAtRevisionForTest(root, target, 'docs/guide'), true)

  const r = deliveredFilesDeletedByTarget(runDir, snap, target, {
    payload: { changes: [{ area: 'docs/guide' }] },
  })
  assert.equal(r.ok, true)
  assert.deepEqual(r.deleted, ['docs/guide'], '文件被同名目录替换必须判为删除')
})

function existsAtRevisionForTest(cwd, rev, file) {
  try { execFileSync('git', ['cat-file', '-e', `${rev}:${file}`], { cwd, stdio: 'ignore' }); return true } catch { return false }
}
function isTreeAtRevisionForTest(cwd, rev, path) {
  try {
    return execFileSync('git', ['cat-file', '-t', `${rev}:${path}`], { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() === 'tree'
  } catch { return false }
}

// —— WFM-73：调用方显式指定时点（timepoint）与注入待写记录 ——
// 背景：写入路径必须注入「本轮待写 decided payload」才能让 ⑫⑬⑭ 生效；但注入 decided 会被
// 自动分流当成「已签收」→ ④ 转快照口径 → 签收那一刻失去实况校验。故引擎须允许调用方指定时点。
function buildSignoffFixture() {
  const root = makeGitRepo()
  const base = commitFiles(root, { 'keep.mjs': 'k' }, 'base')
  const head = commitFiles(root, { 'keep.mjs': 'k2' }, 'dev work')
  // target 前进到另一个提交（与 base 不同）：签收前口径必须判红，签收后口径不因普通前进判红
  const target = commitFiles(root, { 'unrelated.mjs': 'u' }, 'main moves on')
  const runDir = join(root, '.agent-runs', 'r1')
  mkdirSync(runDir, { recursive: true })
  const run = {
    run_id: 'r1', issue_or_task_identity: '#1', workspace_id: 'w', repository: 'r',
    base_ref: 'main', base_commit: base, work_branch: 'dev-r1', current_head: head,
    stage: 'human_acceptance', attempt: 1,
  }
  // ⑨ 要求 review/test 与 dev 异源：produced_by 不能相同
  const env = (t, stage, payload, producedBy = 'x') => ({ record_type: t, record_version: 'v0.1.8', created_at: '2026-08-31T00:00:00Z', produced_by: producedBy, run: { ...run, stage }, payload })
  const records = {
    'requirements_baseline.json': env('requirements_baseline', 'requirements', {
      goal: 'g', scope: { include: [], exclude: [] }, acceptance: ['A'], gaps: [], status: 'confirmed',
      outcome: 'baseline_ready', baseline_revision: 'v1', human_confirmation: { confirmed_by: 'h', confirmed_at: '2026-08-31T00:00:00Z' },
    }),
    'design_package.json': env('design_package', 'design', { summary: 's', outcome: 'package_ready', decision_required: false }),
    'dev_handoff.json': env('dev_handoff', 'dev', {
      summary: 's', outcome: 'handoff_ready', changes: [{ area: 'keep.mjs' }], self_check: [{ check: 'c', result: 'pass' }],
    }, 'dev:1'),
    'review_proof.a1.json': env('review_proof', 'review', { verdict: 'approve', findings: [], verified_branch: 'dev-r1', verified_head: head, independent_session: true }, 'review:1'),
    'test_proof.a1.json': env('test_proof', 'test', {
      verdict: 'pass', acceptance_mapping: [{ acceptance_item: 'A', result: 'pass' }],
      findings: [], verified_branch: 'dev-r1', verified_head: head, independent_session: true,
    }, 'test:1'),
  }
  const assembled = {
    requirements_baseline_ref: 'requirements_baseline.json',
    design_package_ref: 'design_package.json',
    dev_handoff_ref: 'dev_handoff.json',
    review_proof_ref: 'review_proof.a1.json',
    test_proof_ref: 'test_proof.a1.json',
    integration_checkpoint: { target_ref: 'main', target_head_at_check: base, target_advanced: false, proofs_state: 'still_valid' },
  }
  // 盘上留 awaiting_decision（签收动作发生前磁盘的常态）
  records['acceptance_package.a1.json'] = env('acceptance_package', 'human_acceptance', { status: 'awaiting_decision', assembled })
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(run, null, 2))
  writeFileSync(join(runDir, 'index.json'), JSON.stringify({ acceptance_package: 'acceptance_package.a1.json' }, null, 2))
  for (const [f, rec] of Object.entries(records)) writeFileSync(join(runDir, f), JSON.stringify(rec, null, 2))
  // 本轮待写的 decided 验收包（尚未落盘）
  const pending = env('acceptance_package', 'human_acceptance', {
    status: 'decided', decision: 'accept', decided_by: 'human:u', decided_at: '2099-01-01T00:00:00Z',
    verified_branch: 'dev-r1', verified_head: head, assembled,
  })
  return { root, runDir, run, head, target, base, pending, records }
}

test('WFM-73：注入待写 decided + timepoint=live → 仍按实况判（checkpoint 过期判红）', () => {
  const { runDir, head, target, pending } = buildSignoffFixture()
  const live = { head, branch: 'dev-r1', targetHead: target }
  // 自动分流（既有默认）会因 status=decided 走快照 → 本条不判红（这就是必须显式指定时点的原因）
  const auto = verifyEvidenceChain(runDir, { live, acceptancePackage: pending })
  assert.equal(auto.ok, true, '默认自动分流对注入的 decided 包按快照判定')

  // 调用方显式要 live → 必须按实况判，target 已前进即判红
  const forced = verifyEvidenceChain(runDir, { live, acceptancePackage: pending, timepoint: 'live' })
  const c4 = forced.checks.find(c => c.id === '④')
  assert.equal(c4.ok, false)
  assert.match(c4.detail, /checkpoint 过期/)
  assert.equal(forced.ok, false)
})

test('WFM-73：注入 decided + timepoint=snapshot → 收口口径（普通前进不判红）', () => {
  const { runDir, head, target, pending } = buildSignoffFixture()
  const r = verifyEvidenceChain(runDir, { live: { head, branch: 'dev-r1', targetHead: target }, acceptancePackage: pending, timepoint: 'snapshot' })
  const c4 = r.checks.find(c => c.id === '④')
  assert.equal(c4.ok, true, JSON.stringify(c4))
  assert.match(c4.detail, /按签收时点快照判定/)
})

test('WFM-73：注入 runState 后不再因盘上 run.json 落后而误报', () => {
  const { runDir, run, head, target, pending } = buildSignoffFixture()
  // 盘上 run.json 的 current_head 仍是 head；注入一份「已刷新到实况」的 run
  const moved = commitFiles(join(runDir, '..', '..'), { 'keep.mjs': 'k3' }, 'work after last record')
  const refreshed = { ...run, current_head: moved }
  const stale = verifyEvidenceChain(runDir, { live: { head: moved, branch: 'dev-r1', targetHead: target }, acceptancePackage: pending, timepoint: 'live', runState: run })
  assert.match(stale.checks.find(c => c.id === '④').detail, /run\.json current_head/)
  // runState 注入后，落后判定以注入值为准（proof 仍绑旧 head，④ 仍红，但理由不再是 run.json 落后）
  const injected = verifyEvidenceChain(runDir, { live: { head: moved, branch: 'dev-r1', targetHead: target }, acceptancePackage: pending, timepoint: 'live', runState: refreshed })
  const detail = injected.checks.find(c => c.id === '④').detail
  assert.doesNotMatch(detail, /run\.json current_head/)
  assert.match(detail, /≠ 实况/)
})

test('WFM-73：timepoint 非法值 → 显式失败，不静默按默认判', () => {
  const { runDir } = buildSignoffFixture()
  const r = verifyEvidenceChain(runDir, { timepoint: 'whenever' })
  assert.equal(r.ok, false)
  assert.equal(r.checks[0].id, 'chain')
  assert.match(r.checks[0].detail, /未知 timepoint/)
})
