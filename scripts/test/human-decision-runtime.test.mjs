import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { compileBlueprint } from '../generate.mjs'
import { runGeneratedScript, makeAgentScript } from './helpers/runtime-harness.mjs'
import validatorCore from '../validate-core.cjs'

const {
  validateBlueprint,
  HD_PACKAGE_REQUIRED,
  HD_PACKAGE_OPTIONAL_UNKNOWN,
  HD_EVENT_FIELDS,
  HD_CONTROL_RESULTS,
} = validatorCore

const here = path.dirname(fileURLToPath(import.meta.url))
const hd = JSON.parse(readFileSync(path.join(here, 'fixtures/human-decision-blueprint.json'), 'utf8'))
const mini = JSON.parse(readFileSync(path.join(here, 'fixtures/hello-blueprint.json'), 'utf8'))
const outcomeHd = JSON.parse(readFileSync(path.join(here, 'fixtures/outcome-evaluate-mini.json'), 'utf8'))

const runHd = (table, args = {}, bp = hd) => {
  const { script } = compileBlueprint(bp)
  return runGeneratedScript(script, { args: { taskId: 'hd-task', ...args }, agent: makeAgentScript(table) })
}

const workOk = {
  status: 'confirm',
  why: '需要人决定是否交付',
  current_state: '实现已完成，待拍板',
}

test('#118 夹具卫生：HD 蓝图通过校验', () => {
  assert.equal(validateBlueprint(hd).ok, true, JSON.stringify(validateBlueprint(hd).errors))
})

test('#118 命中 $human-decision 翻译为 WAITING_HUMAN，带可渲染 Package 与控制面事件', async () => {
  const { result } = await runHd({ 执行: workOk })
  assert.equal(result.status, 'WAITING_HUMAN')
  assert.equal(result.reason, 'ESCALATED_DECISION')
  assert.equal(result.node, 'work')
  assert.equal(typeof result.decision_id, 'string')
  assert.ok(result.decision_id.length > 0)
  assert.deepEqual(result.results.work.status, 'confirm', '原 Node Outcome 只读快照保留')
  for (const key of HD_PACKAGE_REQUIRED) {
    assert.ok(result.decision_package && result.decision_package[key], 'Package 缺 ' + key)
  }
  assert.ok(result.decision_package.options.some((o) => o.id === 'SHIP'))
  assert.equal(result.decision_package.subsequent_effects.SHIP.length > 0, true)
  for (const key of HD_PACKAGE_OPTIONAL_UNKNOWN) {
    assert.equal(result.decision_package[key], 'UNKNOWN')
  }
  const ev = result.control_event
  assert.ok(ev, '应有控制面事件')
  for (const key of HD_EVENT_FIELDS) assert.ok(key in ev, '事件缺 ' + key)
  assert.equal(ev.record_kind, 'DECISION')
  assert.equal(ev.trigger, 'SYSTEM_REQUEST')
  assert.equal(ev.lifecycle_at_request, 'WAITING_HUMAN')
  assert.equal(ev.decision_id, result.decision_id)
  assert.equal(ev.user_choice, null)
  assert.equal(result.resume.decision_id, result.decision_id)
})

test('#118 Package 缺硬必填不得挂起；显式 UNKNOWN 仍可挂起', async () => {
  const missing = await runHd({ 执行: workOk }, {
    injectHalt: { node: 'work', decision_package: { why: '只有原因' } },
  })
  assert.notEqual(missing.result.status, 'WAITING_HUMAN')
  assert.ok(String(missing.result.detail || missing.result.status).includes('Package') || missing.result.status === 'ERROR')

  const { result } = await runHd({ 执行: workOk })
  assert.equal(result.status, 'WAITING_HUMAN')
  assert.equal(result.decision_package.cost, 'UNKNOWN')
  assert.equal(result.decision_package.benefit, 'UNKNOWN')
  assert.equal(result.decision_package.risk, 'UNKNOWN')
  assert.equal(result.decision_package.recommendation, 'UNKNOWN')
})

test('#118 Package 畸形 options / subsequent_effects 不得挂起', async () => {
  const emptyOpt = await runHd({ 执行: workOk }, {
    injectHalt: {
      node: 'work',
      decision_package: {
        why: '需要人决定',
        current_state: '待拍板',
        options: [{}],
        subsequent_effects: { SHIP: '沿出边继续' },
      },
    },
  })
  assert.notEqual(emptyOpt.result.status, 'WAITING_HUMAN')
  assert.ok(String(emptyOpt.result.detail || emptyOpt.result.status).includes('Package') || emptyOpt.result.status === 'ERROR')

  const nullFx = await runHd({ 执行: workOk }, {
    injectHalt: {
      node: 'work',
      decision_package: {
        why: '需要人决定',
        current_state: '待拍板',
        options: [{ id: 'SHIP' }],
        subsequent_effects: { SHIP: null },
      },
    },
  })
  assert.notEqual(nullFx.result.status, 'WAITING_HUMAN')
  assert.ok(String(nullFx.result.detail || nullFx.result.status).includes('Package') || nullFx.result.status === 'ERROR')
})

test('#118 无蓝图声明时运行时拒绝自行升级；残留 manualCheck 仍发 AWAITING_HUMAN_<id>', async () => {
  const undeclared = await runHd({ 执行: workOk, 收口: { done: true } }, {
    injectHalt: { node: 'finish', reason: 'ESCALATED_DECISION' },
  })
  assert.notEqual(undeclared.result.status, 'WAITING_HUMAN')
  assert.ok(String(undeclared.result.detail || '').includes('声明') || undeclared.result.status === 'ERROR')

  const leftover = await runHd({
    dispatch: { complete: true },
    work: { status: 'completed' },
    gate: { verdict: 'ok' },
  }, { taskId: 'left' }, mini)
  assert.equal(leftover.result.status, 'AWAITING_HUMAN_gate')
})

test('#118 测试注入 ROUTE_HALTED 同样翻译为 WAITING_HUMAN', async () => {
  const { result } = await runHd({ 执行: workOk }, {
    injectHalt: { status: 'ROUTE_HALTED', node: 'work', reason: 'HUMAN_DECISION' },
  })
  assert.equal(result.status, 'WAITING_HUMAN')
  assert.equal(result.reason, 'ESCALATED_DECISION')
  assert.equal(result.node, 'work')
})

test('#118 新模式 outcomePath 命中 $human-decision 翻译为 WAITING_HUMAN（不靠 injectHalt）', async () => {
  const { result } = await runHd({
    intake: { go: 'NEXT' },
    execute: { status: 'DONE' },
    evaluate: { verdict: 'CONFIRM', completion_type: 'pending' },
  }, { taskId: 'hd-outcome' }, outcomeHd)
  assert.equal(result.status, 'WAITING_HUMAN')
  assert.equal(result.reason, 'ESCALATED_DECISION')
  assert.equal(result.node, 'evaluate')
  assert.equal(result.results.evaluate.verdict, 'CONFIRM')
  for (const key of HD_PACKAGE_REQUIRED) {
    assert.ok(result.decision_package && result.decision_package[key], 'Package 缺 ' + key)
  }
  assert.ok(result.decision_package.options.some((o) => o.id === 'CONFIRM_PROCEED'))
  assert.ok(!result.decision_package.options.some((o) => o.id === 'USER_ACCEPTED'), '业务出边蓝图不得混入通用 USER_ACCEPTED 控制项')
  assert.equal(result.control_event.record_kind, 'DECISION')
  assert.equal(result.control_event.user_choice, null)
  assert.equal(result.control_event.triggering_node_outcome.verdict, 'CONFIRM')
})

test('#119 选择写入追加控制面事件且不改原 decision_id', async () => {
  const halt = await runHd({ 执行: workOk })
  const requestId = halt.result.decision_id
  assert.equal(halt.result.control_event.user_choice, null)
  const r2 = await runHd({ 收口: { done: true } }, {
    decision_id: requestId,
    user_choice: 'STOP',
    results: halt.result.results,
  })
  assert.equal(r2.result.status, 'STOPPED')
  const ev = r2.result.control_event
  assert.ok(ev, '续跑须追加选择事件')
  for (const key of HD_EVENT_FIELDS) assert.ok(key in ev, '选择事件缺 ' + key)
  assert.equal(ev.record_kind, 'DECISION')
  assert.equal(ev.decision_id, requestId, 'decision_id 不可覆盖')
  assert.equal(ev.user_choice, 'STOP')
  assert.ok(ev.impact)
  assert.equal(ev.subsequent_path, 'STOP')
  assert.equal(halt.result.control_event.user_choice, null, '请求事件不得被改写')
  assert.equal(halt.result.control_event.decision_id, requestId)
})

test('#119 STOP 后本 Run 不再执行；不派生新 Run', async () => {
  const halt = await runHd({ 执行: workOk })
  const r2 = await runHd({ 收口: { done: true } }, {
    entry: halt.result.node,
    decision_id: halt.result.decision_id,
    user_choice: 'STOP',
    results: halt.result.results,
  })
  assert.equal(r2.result.status, 'STOPPED')
  assert.equal(r2.result.taskId, halt.result.taskId)
  assert.equal(r2.result.decision_id, halt.result.decision_id)
  assert.deepEqual(r2.result.results.work.status, 'confirm')
  assert.equal(r2.result.spawned_run, undefined)
  assert.equal(r2.result.new_run_id, undefined)
  assert.ok(!r2.agentCalls.some((c) => c.label === '收口'), 'STOP 不得续跑下游')
})

test('#119 业务出边蓝图拒绝通用 USER_ACCEPTED 控制项（LOC-028）', async () => {
  const halt = await runHd({ 执行: workOk })
  const r2 = await runHd({ 收口: { done: true } }, {
    entry: halt.result.node,
    decision_id: halt.result.decision_id,
    user_choice: 'USER_ACCEPTED',
    results: halt.result.results,
  })
  assert.equal(r2.result.status, 'WAITING_HUMAN')
  assert.equal(r2.result.rejected_choice, 'USER_ACCEPTED')
  assert.deepEqual(r2.result.results.work, halt.result.results.work)
  assert.equal(r2.result.results.work.status, 'confirm')
  assert.ok(!r2.agentCalls.some((c) => c.label === '收口'))
})

test('#119 ADD_BUDGET 保留原 Outcome 并从被拦边续跑', async () => {
  const halt = await runHd({ 执行: workOk }, {
    injectHalt: {
      node: 'work',
      reason: 'MAX_ROUNDS_REACHED',
      blocked_edge: { from: 'work', to: 'finish', on: 'success' },
    },
  })
  assert.equal(halt.result.status, 'WAITING_HUMAN')
  assert.equal(halt.result.reason, 'MAX_ROUNDS_REACHED')
  assert.equal(halt.result.results.work.status, 'confirm')
  assert.ok(HD_CONTROL_RESULTS.every((id) => halt.result.decision_package.options.some((o) => o.id === id)))
  const r2 = await runHd({ 收口: { done: true } }, {
    entry: 'work',
    decision_id: halt.result.decision_id,
    user_choice: 'ADD_BUDGET',
    results: halt.result.results,
    blocked_edge: halt.result.blocked_edge,
  })
  assert.equal(r2.result.status, 'DONE')
  assert.equal(r2.result.results.work.status, 'confirm')
  assert.deepEqual(r2.agentCalls.map((c) => c.label), ['收口'])
  assert.equal(r2.result.control_event.user_choice, 'ADD_BUDGET')
  assert.equal(r2.result.control_event.subsequent_path, 'finish')
  assert.equal(r2.result.control_event.decision_id, halt.result.decision_id)
})

test('#400 ADD_BUDGET 按文档形状 { from, to, on }（无 outcome）续跑：history 不得含 undefined', async () => {
  const halt = await runHd({ 执行: workOk }, {
    injectHalt: {
      node: 'work',
      reason: 'MAX_ROUNDS_REACHED',
      blocked_edge: { from: 'work', to: 'finish', on: 'success' },
    },
  })
  assert.equal(halt.result.status, 'WAITING_HUMAN')
  const r2 = await runHd({ 收口: { done: true } }, {
    entry: 'work',
    decision_id: halt.result.decision_id,
    user_choice: 'ADD_BUDGET',
    results: halt.result.results,
    // 模拟用户按工具说明重建的 blocked_edge：无 outcome 字段
    blocked_edge: { from: 'work', to: 'finish', on: 'success' },
  })
  assert.equal(r2.result.status, 'DONE')
  assert.equal(JSON.stringify(r2.result).includes('undefined'), false, '结果对象不得含 undefined（引擎 plain-JSON 检查会拒绝）')
  const addBudgetEntry = r2.result.history.find((h) => h.via === 'ADD_BUDGET')
  assert.ok(addBudgetEntry, 'history 须含 ADD_BUDGET 条目')
  assert.equal(Object.hasOwn(addBudgetEntry, 'outcome'), false, '文档形状无 outcome 时不得写入 outcome 字段')
  // 文档形状 { from, to, on } 未声明 countRound，countsBudget 派生为 false；
  // countRound 仍是确定布尔值（非 undefined），引擎 plain-JSON 检查不会拒绝。
  assert.equal(addBudgetEntry.countRound, false)
})

test('#400 ADD_BUDGET blocked_edge 缺 from：history 不得写 from:undefined（同类 plain-JSON 拒绝）', async () => {
  const halt = await runHd({ 执行: workOk }, {
    injectHalt: {
      node: 'work',
      reason: 'MAX_ROUNDS_REACHED',
      blocked_edge: { from: 'work', to: 'finish', on: 'success' },
    },
  })
  assert.equal(halt.result.status, 'WAITING_HUMAN')
  const r2 = await runHd({ 收口: { done: true } }, {
    entry: 'work',
    decision_id: halt.result.decision_id,
    user_choice: 'ADD_BUDGET',
    results: halt.result.results,
    // 文档形状 { from, to, on } 允许省略 from（宿主会从停机记录自动回填 from/to）——
    // 显式缺 from 时脚本不得把 from:undefined 写入 history。
    blocked_edge: { to: 'finish', on: 'success' },
  })
  assert.equal(r2.result.status, 'DONE')
  assert.equal(JSON.stringify(r2.result).includes('undefined'), false, '结果对象不得含 undefined（引擎 plain-JSON 检查会拒绝）')
  const addBudgetEntry = r2.result.history.find((h) => h.via === 'ADD_BUDGET')
  assert.ok(addBudgetEntry, 'history 须含 ADD_BUDGET 条目')
  assert.equal(Object.hasOwn(addBudgetEntry, 'from'), false, '缺 from 时不得写入 from 字段')
  assert.equal(Object.hasOwn(addBudgetEntry, 'outcome'), false, '缺 outcome 时不得写入 outcome 字段')
  assert.equal(addBudgetEntry.to, 'finish', 'to 保留被拦边目标')
  assert.equal(typeof addBudgetEntry.stage, 'string', 'stage 必须是字符串（from 缺失时回退 current）')
})

test('#400 ADD_BUDGET 缺 blocked_edge：回到 WAITING_HUMAN 保持可恢复，不落 ERROR 终态', async () => {
  const halt = await runHd({ 执行: workOk }, {
    injectHalt: {
      node: 'work',
      reason: 'MAX_ROUNDS_REACHED',
      blocked_edge: { from: 'work', to: 'finish', on: 'success' },
    },
  })
  assert.equal(halt.result.status, 'WAITING_HUMAN')
  const r2 = await runHd({ 收口: { done: true } }, {
    entry: 'work',
    decision_id: halt.result.decision_id,
    user_choice: 'ADD_BUDGET',
    results: halt.result.results,
    // 缺 blocked_edge（等价于用户显式传 null 被宿主按“未提供”处理）
  })
  assert.equal(r2.result.status, 'WAITING_HUMAN', '缺 blocked_edge 不得返回 ERROR（会映射为 FAILED 终态）')
  assert.equal(r2.result.decision_id, halt.result.decision_id, '复用同一 decision_id，保持可恢复')
  assert.equal(r2.result.rejected_choice, 'ADD_BUDGET')
  assert.equal(JSON.stringify(r2.result).includes('undefined'), false)
})

test('#119 运行时禁止把默认控制选项删光', async () => {
  const emptyCfg = JSON.parse(JSON.stringify(hd))
  emptyCfg.humanDecision = { maxRoundsReachedOptions: [] }
  const compiled = await runHd({ 执行: workOk }, {
    injectHalt: {
      node: 'work',
      reason: 'MAX_ROUNDS_REACHED',
      blocked_edge: { from: 'work', to: 'finish', on: 'success' },
    },
  }, emptyCfg)
  assert.notEqual(compiled.result.status, 'WAITING_HUMAN')
  assert.equal(compiled.result.status, 'ERROR')
  assert.match(String(compiled.result.detail || ''), /删光/)

  const emptyPkg = await runHd({ 执行: workOk }, {
    injectHalt: {
      node: 'work',
      reason: 'MAX_ROUNDS_REACHED',
      blocked_edge: { from: 'work', to: 'finish', on: 'success' },
      decision_package: {
        why: '额度耗尽',
        current_state: '待决策',
        options: [],
        subsequent_effects: {},
      },
    },
  })
  assert.notEqual(emptyPkg.result.status, 'WAITING_HUMAN')
  assert.equal(emptyPkg.result.status, 'ERROR')
  assert.match(String(emptyPkg.result.detail || ''), /删光/)
})

test('#121 业务 Result 沿蓝图 $human-decision 出边续跑且不改写原 Outcome', async () => {
  const halt = await runHd({ 执行: workOk })
  assert.equal(halt.result.status, 'WAITING_HUMAN')
  const requestEvent = halt.result.control_event
  const r2 = await runHd({ 收口: { done: true } }, {
    entry: halt.result.node,
    decision_id: halt.result.decision_id,
    user_choice: 'SHIP',
    results: halt.result.results,
  })
  assert.equal(r2.result.status, 'DONE')
  assert.equal(r2.result.decision_id, halt.result.decision_id)
  assert.equal(r2.result.user_choice, 'SHIP')
  assert.equal(r2.result.results.work.status, 'confirm', '触发时 Node Outcome 不得改写')
  assert.notEqual(r2.result.results.work.status, 'PASS')
  assert.equal(r2.result.results.finish.done, true)
  assert.deepEqual(r2.agentCalls.map((c) => c.label), ['收口'], '不得重跑触发节点')
  const ev = r2.result.control_event
  assert.ok(ev, '须追加选择事件')
  assert.equal(ev.decision_id, halt.result.decision_id)
  assert.equal(ev.user_choice, 'SHIP')
  assert.equal(ev.subsequent_path, 'finish')
  assert.equal(requestEvent.user_choice, null, '原请求事件不得覆盖')
})

test('#121 无对应出边的业务选择被拒绝并保持等待', async () => {
  const halt = await runHd({ 执行: workOk })
  const r2 = await runHd({ 收口: { done: true } }, {
    entry: halt.result.node,
    decision_id: halt.result.decision_id,
    user_choice: 'HOLD',
    results: halt.result.results,
  })
  assert.equal(r2.result.status, 'WAITING_HUMAN', '无出边须保持等待')
  assert.equal(r2.result.decision_id, halt.result.decision_id, 'decision_id 不可覆盖')
  assert.equal(r2.result.results.work.status, 'confirm')
  assert.ok(!r2.agentCalls.some((c) => c.label === '收口'), '拒绝选择不得续跑下游')
  assert.equal(r2.result.control_event.user_choice, null)
  assert.equal(r2.result.rejected_choice, 'HOLD')
})

test('#121 无 results 快照时拒绝非法选项仍可序列化', async () => {
  const halt = await runHd({ 执行: workOk })
  const r2 = await runHd({ 收口: { done: true } }, {
    entry: halt.result.node,
    decision_id: halt.result.decision_id,
    user_choice: 'LAUNCH',
  })
  assert.equal(r2.result.status, 'WAITING_HUMAN')
  assert.equal(r2.result.rejected_choice, 'LAUNCH')
  assert.equal(r2.result.result, null)
  assert.equal(JSON.stringify(r2.result).includes('undefined'), false)
})

test('#149 新模式 outcome 出边业务选择可续跑', async () => {
  const bp = JSON.parse(JSON.stringify(hd))
  const hdOut = bp.edges.find((e) => e.from === '$human-decision')
  delete hdOut.result
  hdOut.outcome = 'SHIP'
  const halt = await runHd({ 执行: workOk }, {}, bp)
  assert.equal(halt.result.status, 'WAITING_HUMAN')
  assert.ok(halt.result.decision_package.options.some((o) => o.id === 'SHIP'))
  const r2 = await runHd({ 收口: { done: true } }, {
    entry: halt.result.node,
    decision_id: halt.result.decision_id,
    user_choice: 'SHIP',
    results: halt.result.results,
  }, bp)
  assert.equal(r2.result.status, 'DONE')
  assert.equal(r2.result.user_choice, 'SHIP')
  assert.equal(r2.result.results.finish.done, true)
  assert.deepEqual(r2.agentCalls.map((c) => c.label), ['收口'])
})

test('#149 outcome 出边无匹配选择仍保持等待', async () => {
  const bp = JSON.parse(JSON.stringify(hd))
  const hdOut = bp.edges.find((e) => e.from === '$human-decision')
  delete hdOut.result
  hdOut.outcome = 'SHIP'
  const halt = await runHd({ 执行: workOk }, {}, bp)
  const r2 = await runHd({ 收口: { done: true } }, {
    entry: halt.result.node,
    decision_id: halt.result.decision_id,
    user_choice: 'HOLD',
    results: halt.result.results,
  }, bp)
  assert.equal(r2.result.status, 'WAITING_HUMAN')
  assert.equal(r2.result.rejected_choice, 'HOLD')
  assert.ok(!r2.agentCalls.some((c) => c.label === '收口'))
})

// Issue #159（方案 B）：HD 出边归一化冲突（typed outcome vs 同名字符串、result vs outcome
// 同名）不存在"校验通过但运行期静默不可达"的路径——冲突蓝图必须在校验期被拒，不得进入
// 运行时。此处断言校验拒绝（运行时行为不测：该蓝图根本不具备合法运行前提）。
test('#159 归一化冲突蓝图无法通过校验进入运行时（无静默态）', () => {
  const colliding = JSON.parse(JSON.stringify(hd))
  const hdOuts = colliding.edges.filter((e) => e.from === '$human-decision')
  // 同一 HD 声明 outcome:false 与 outcome:"false" 两条出边（运行期均坍缩为 choice id "false"）
  hdOuts[0].result = undefined
  hdOuts[0].outcome = false
  colliding.edges.push({ from: '$human-decision', to: 'finish', outcome: 'false' })
  const v = validateBlueprint(colliding)
  assert.equal(v.ok, false, '归一化冲突蓝图不得通过校验（否则第二条出边运行期静默不可达）')
  const hit = v.errors.filter((e) => String(e.message).includes('归一化') && String(e.message).includes('choice id "false"'))
  assert.ok(hit.length >= 1, '应报归一化冲突并带 choice id "false"，实际 ' + JSON.stringify(v.errors))

  // 跨形态：result "SHIP" 与 outcome "SHIP" 同名同样必须在校验期拒绝
  const cross = JSON.parse(JSON.stringify(hd))
  cross.edges.push({ from: '$human-decision', to: 'finish', outcome: 'SHIP' })
  const v2 = validateBlueprint(cross)
  assert.equal(v2.ok, false, 'result/outcome 同名蓝图不得通过校验')
  assert.ok(v2.errors.some((e) => String(e.message).includes('归一化') && String(e.message).includes('choice id "SHIP"')), JSON.stringify(v2.errors))
})

// Issue #159（A1/A2 复核）：原型键与混合字段出边同样不得携带静默不可达路径进入运行时。
// A1：单条 outcome "toString" 在运行期画卡装配的普通对象 subsequent_effects 中判重伪命中、
// 选项被静默丢弃（出边不可达），校验期须以"运行时保留键"契约错误拒绝且不伪报归一化冲突；
// A2：outcome 与空白 result " " 同边混合字段会让校验端与运行期对同一边取不同 choice id
// 身份（旧校验按 A/B 判不冲突、运行期两条边都坍缩为空白 result），校验期须以互斥错误拒绝。
test('#159 A1/A2 原型键与混合字段出边无法通过校验进入运行时（无静默态）', () => {
  // A1：单条合法字符串 outcome "toString" —— 不得伪报归一化冲突，但须因运行时保留键被拒
  const proto = JSON.parse(JSON.stringify(hd))
  const protoOut = proto.edges.filter((e) => e.from === '$human-decision')[0]
  delete protoOut.result
  protoOut.outcome = 'toString'
  const v1 = validateBlueprint(proto)
  assert.equal(v1.ok, false, '原型键 outcome 不得通过校验（运行期会静默丢弃该出边）')
  assert.equal(
    v1.errors.filter((e) => String(e.message).includes('归一化冲突')).length,
    0,
    '不得伪报归一化冲突：' + JSON.stringify(v1.errors),
  )
  assert.ok(v1.errors.some((e) => String(e.message).includes('保留键')), JSON.stringify(v1.errors))

  // A2：两条 outcome 边各带空白 result " "（truthy，运行期优先于 outcome）
  const mixed = JSON.parse(JSON.stringify(hd))
  mixed.edges = mixed.edges.filter((e) => !(e && e.from === '$human-decision'))
  mixed.edges.push({ from: '$human-decision', to: 'finish', outcome: 'A', result: ' ' })
  mixed.edges.push({ from: '$human-decision', to: 'finish', outcome: 'B', result: ' ' })
  const v2 = validateBlueprint(mixed)
  assert.equal(v2.ok, false, '混合字段蓝图不得通过校验（运行期两条边将坍缩为同一空白 result）')
  assert.ok(v2.errors.some((e) => String(e.message).includes('互斥')), JSON.stringify(v2.errors))
})
