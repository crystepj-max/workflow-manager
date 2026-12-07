#!/usr/bin/env node
/**
 * LOC-038：建设模板 preflight 机械节点适配器。
 * 三入口（Bootstrap CLI / wf_run mechanical 钩子 / 测试 harness）共用 runPreflight。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { runMulticaTaskPreflight } from './multica-task-preflight.mjs'

const MECHANICAL_ID = 'construction-preflight'

function markdownText(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u0020\u007f]+/g, ' ')
    .replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])
    .replace(/[\\`*\[\]()]/g, '\\$&')
}

function renderPreflightReport(result, facts, reasons, repo) {
  const lines = ['# 建设实施前检查', '', `- 结论：**${result.route}**`, `- 摘要：${markdownText(result.summary)}`]
  if (facts) {
    const details = [
      ['Multica Task', facts.identifier], ['任务 ID', facts.task_id], ['项目 ID', facts.project_id],
      ['任务状态', `${facts.status} / ${facts.status_category}`],
      ['负责人', facts.assignee_id ? `${facts.assignee_type || 'assignee'}:${facts.assignee_id}` : '未分派'],
      ['需求基线', facts.baseline], ['环境组 / 角色', `${facts.workspace_env} / ${facts.workspace_role}`],
    ]
    for (const [label, value] of details) lines.push(`- ${label}：${markdownText(value)}`)
    if (repo && facts.spec_path) {
      const specRef = path.relative(repo, facts.spec_path)
      if (specRef && specRef !== '..' && !specRef.startsWith(`..${path.sep}`) && !path.isAbsolute(specRef)) {
        lines.push(`- 仓库规格：${markdownText(specRef.split(path.sep).join('/'))}`)
      }
    }
    lines.push('- 定义、无人值守许可、本地规格与 Definition Check：已核验。', '', '## 依赖核验', '')
    const deps = facts.dependency_statuses || []
    if (!deps.length) lines.push('Multica 明确声明无前置依赖。')
    for (const dep of deps) lines.push(`- ${markdownText(dep.identifier)}：${markdownText(dep.status)} / ${markdownText(dep.status_category)}`)
  } else {
    lines.push('', '## 阻断原因', '')
    for (const reason of reasons) lines.push(`- ${markdownText(reason.code)}：${markdownText(reason.message)}`)
    if (!reasons.length && result.blockers) lines.push(`- ${markdownText(result.blockers)}`)
  }
  return lines.join('\n') + '\n'
}

/**
 * 返回宿主/CLI 信封：业务结果字段与诊断、报告分开消费。
 * @param {Awaited<ReturnType<typeof runMulticaTaskPreflight>>} pr
 * @param {string} [repo]
 */
export function mapPreflightNodeOutput(pr, repo) {
  let result
  if (pr.ok) {
    const baseline = pr.fields.baseline
    const assignee = pr.fields?.assignee_id
      ? `${pr.fields.assignee_type || 'assignee'}:${pr.fields.assignee_id}`
      : '未分派'
    result = {
      route: 'PASS',
      summary: `Multica Task ${pr.fields.identifier} 状态=${pr.fields.status}，项目=${pr.fields.project_id}，负责人=${assignee}；基线 ${baseline}，依赖已核验。`,
      blockers: '',
      baseline_version: baseline,
    }
  } else {
    result = {
      route: 'BLOCKED',
      summary: 'Multica Task 权威来源检查未通过；未回退读取本地登记册。',
      blockers: (pr.failures || []).join('；'),
      baseline_version: '',
    }
  }
  const reasons = pr.reasons || []
  return {
    ...result,
    reasons,
    report_markdown: renderPreflightReport(result, pr.ok ? pr.fields : null, reasons, repo),
  }
}

/**
 * @param {object} ctx
 * @param {string} [ctx.multicaTaskId]
 * @param {string} [ctx.multicaProfile]
 * @param {string} [ctx.multicaWorkspaceId]
 * @param {string} [ctx.repo]
 * @param {string} [ctx.runBaseline]
 */
export async function runConstructionPreflightGate(ctx = {}) {
  const repo = path.resolve(ctx.repo || process.cwd())
  const multicaTaskId = ctx.multicaTaskId
  if (!multicaTaskId) {
    return mapPreflightNodeOutput({
      ok: false,
      failures: ['缺少 multicaTaskId；建设流程必须绑定 Multica Task，不能以本地 taskId 或任务卡代替。'],
      reasons: [{ code: 'MULTICA_TASK_ID_REQUIRED', field: 'multicaTaskId', source: 'entry', message: '正式入口缺少 Multica Task ID' }],
      fields: null,
    })
  }

  const pr = await runMulticaTaskPreflight(multicaTaskId, {
    runBaseline: ctx.runBaseline ?? null,
    repo,
    baseRef: ctx.baseRef ?? null,
    profile: ctx.multicaProfile,
    workspaceId: ctx.multicaWorkspaceId,
    execFileSync: ctx.execFileSync,
  })
  return mapPreflightNodeOutput(pr, repo)
}

/** 生成脚本受控 mechanical 钩子：只返回节点 schema 对应的业务字段。 */
export async function mechanicalConstructionPreflight(id, ctx = {}) {
  if (id !== MECHANICAL_ID) throw new Error('未知机械节点：' + id)
  const args = ctx.args || {}
  const { route, summary, blockers, baseline_version } = await runConstructionPreflightGate({
    multicaTaskId: args.multicaTaskId || args.multica_task_id || ctx.multicaTaskId,
    multicaProfile: args.multicaProfile || args.multica_profile || ctx.multicaProfile,
    multicaWorkspaceId: args.multicaWorkspaceId || args.multica_workspace_id || ctx.multicaWorkspaceId,
    repo: args.repo_path || args.repo || ctx.repo,
    baseRef: args.baseBranch || args.base_ref || ctx.baseRef,
    runBaseline: args.run_baseline || args.runBaseline,
    execFileSync: ctx.execFileSync,
  })
  return { route, summary, blockers, baseline_version }
}

export function buildMechanicalPreamble(repoRoot) {
  const gatePath = path.join(repoRoot, 'scripts', 'construction-preflight-gate.mjs')
  return [
    'async function mechanical(id, ctx) {',
    '  if (String(id) !== ' + JSON.stringify(MECHANICAL_ID) + ') throw new Error(\'未知机械节点：\' + id)',
    '  const { mechanicalConstructionPreflight } = await import(' + JSON.stringify(gatePath) + ')',
    '  return mechanicalConstructionPreflight(id, Object.assign({}, ctx || {}, { repo: ' + JSON.stringify(repoRoot) + ' }))',
    '}',
    '',
  ].join('\n')
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isCli) {
  try {
    const argv = process.argv.slice(2)
    const flags = new Map([
      ['--multica-task-id', 'multicaTaskId'], ['--multica-profile', 'multicaProfile'],
      ['--multica-workspace-id', 'multicaWorkspaceId'], ['--repo', 'repo'], ['--run-baseline', 'runBaseline'],
      ['--base-ref', 'baseRef'],
    ])
    const context = {}
    let hostJson = false
    for (let i = 0; i < argv.length; i++) {
      const flag = argv[i]
      if (flag === '--host-json') { hostJson = true; continue }
      const key = flags.get(flag)
      if (!key) throw new Error('未知的机械门禁参数')
      const value = argv[++i]
      if (value === undefined || value.startsWith('--') || !value.trim() || Object.hasOwn(context, key)) {
        throw new Error(`机械门禁参数 ${flag} 缺少单一非空值`)
      }
      context[key] = value
    }
    const out = await runConstructionPreflightGate(context)
    console.log(JSON.stringify(out, null, 2))
    // 脚本入口保留失败退出码，Host 入口则由已解析的 route 判定资格。
    process.exitCode = hostJson || out.route === 'PASS' ? 0 : 1
  } catch (error) {
    console.error(String(error?.message || error))
    process.exitCode = 2
  }
}
