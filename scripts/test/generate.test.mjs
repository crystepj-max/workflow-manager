import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readFileSync, writeFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { compileBlueprint, generateAll, generateUserSkill, projectToVwf, skillWrap, writeUserSkill, restoreUserSkill, collectBuiltinRoles, loadBuiltinRoleIds, loadBuiltinRoleDefs } from '../generate.mjs';
import { generateBaseline, generateInTemp, loadBaseline, makeFixtureRolesDir } from './helpers/baseline-harness.mjs';
import { runGeneratedScript } from './helpers/runtime-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const tplDir = path.join(here, '../../templates');
const bp = loadBaseline();
const fanoutBp = JSON.parse(readFileSync(path.join(here, 'fixtures/fanout-blueprint.json'), 'utf8'));

test('R10：生成的节点与 fanout 模型调用携带宿主签发的路由令牌', async () => {
  const singleNode = {
    id: 'r10-route-token', displayName: 'R10 路由令牌', entry: 'work',
    control: { maxRounds: 2 },
    nodes: [{
      id: 'work', profile: 'dev', label: '工作节点', goal: '完成任务',
      output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }, successCondition: '$.ok == true' },
    }],
    edges: [
      { from: 'work', to: '$end', on: 'success' },
      { from: 'work', to: '$end', on: 'failure' },
    ],
    bindings: { models: { work: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } } },
  };
  const single = compileBlueprint(singleNode);
  const calls = [];
  await runGeneratedScript(single.script, {
    args: { taskId: 'r10-route-token', routes: { nodes: { work: 'opaque-work-token' }, attribution: {} } },
    agent: async (_prompt, opts) => { calls.push(opts); return { ok: true }; },
  });
  assert.equal(calls[0].provider, 'vwf-node-isolated:opaque-work-token:round:0:call:1');
  assert.equal(calls[0].model, 'deepseek-v4-pro', '模型名继续使用蓝图绑定');

  const fan = compileBlueprint(fanoutBp);
  const fanCalls = [];
  await runGeneratedScript(fan.script, {
    args: { taskId: 'r10-fanout-route', items: ['a', 'b'], routes: { nodes: { fan: 'opaque-fan-token', finish: 'opaque-finish-token' }, attribution: {} } },
    agent: async (_prompt, opts) => { fanCalls.push(opts); return { value: 'ok' }; },
  });
  assert.deepEqual(fanCalls.slice(0, 2).map((opts) => opts.provider), [
    'vwf-node-isolated:opaque-fan-token:item:1:round:0:call:1',
    'vwf-node-isolated:opaque-fan-token:item:2:round:0:call:2',
  ], '扇出子项按序号绑定路由');
  assert.equal(fanCalls[0].model, 'deepseek-v4-pro');
});

test('R10：宿主要求隔离时，缺少路由令牌不能退回蓝图模型直连', async () => {
  const blueprint = {
    id: 'r10-required-route', displayName: 'R10 必需路由', entry: 'work',
    control: { maxRounds: 1 },
    nodes: [{
      id: 'work', profile: 'dev', label: '工作节点', goal: '完成任务',
      output: { schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false }, successCondition: '$.ok == true' },
    }],
    edges: [
      { from: 'work', to: '$end', on: 'success' },
      { from: 'work', to: '$end', on: 'failure' },
    ],
    bindings: { models: { work: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } } },
  };
  const compiled = compileBlueprint(blueprint);
  const calls = [];
  await assert.rejects(runGeneratedScript(compiled.script, {
    args: { taskId: 'r10-required-route', routes: { nodes: {}, attribution: {} } },
    agent: async (_prompt, opts) => { calls.push(opts); return { ok: true }; },
  }), /缺少宿主签发的隔离路由/);
  assert.deepEqual(calls, [], '路由令牌缺失时不得调用 agent');
  assert.doesNotMatch(compiled.script, /else if \(model\.provider\) opts\.provider/,
    '编译产物不得保留直接 Provider 回退');
});

test('R10：模型工作流的 Skill 禁止用内置 workflow 工具绕过宿主隔离', () => {
  const skill = skillWrap(bp);
  assert.match(skill, /不得改用内置 `workflow` 工具直接执行编译产物/);
  assert.match(skill, /模型节点必须使用 `wf_run`/);
  assert.match(skill, /0\. 启动前能力预检：只依据当前会话实际工具清单/);
  assert.match(skill, /不得按本 skill 文案、安装状态或历史会话推断工具能力/);
  assert.match(skill, /启动前预检确认当前工具清单缺少 `wf_run` 且尚未调用任何执行工具，才可判定正式路径不可用并停在启动前准备/);
  assert.match(skill, /若调用 `wf_run` 后超时、报错或未返回创建结果\/Run 状态，按文末“启动结果\/Run 状态未确认”边界处理/);
  assert.doesNotMatch(skill, /若 `wf_run` 不可用，按上述启动前准备分支继续/,
    '模型引擎调用后的未知状态不能转入启动前准备分支');
  assert.match(skill, /不得转入启动前准备或改用内置 `workflow`/,
    '模型引擎调用后的未知状态只能进入只读未确认处理');
  assert.match(skill, /不得归入“执行未启动”或重发启动/);
  assert.match(skill, /启动结果\/Run 状态未确认/);
  assert.match(skill, /不得重发启动、伪造状态/);
  assert.match(skill, /不得推断 Run 不存在、UAT 尚未到达/);
  assert.match(skill, /只有确认未创建 Run 时，才可说明 `UAT` 尚未到达/);
  assert.match(skill, /不得改写成 `BLOCKED` 或 `WAITING_HUMAN`/);

  const mechanicalOnly = {
    id: 'mechanical-only', displayName: '机械检查', entry: 'check',
    nodes: [{ id: 'check', mechanical: 'construction-preflight', profile: 'evaluator' }],
    edges: [],
  };
  const mechanicalSkill = skillWrap(mechanicalOnly);
  assert.match(mechanicalSkill, /当前工具清单确认 `workflow` 可调用时/);
  assert.match(mechanicalSkill, /启动前检查确认当前工具清单中没有 `wf_run`、尚未调用任何执行工具/,
    '纯机械回退必须发生在能力预检阶段，且此前没有执行工具调用');
  assert.match(mechanicalSkill, /执行工具已调用后遇到错误、超时或结果未知时，只查询只读状态；不得改用内置 `workflow`/,
    '执行结果不明时只能查询状态，不得切换引擎重试');
  assert.doesNotMatch(mechanicalSkill, /或错误提示无法访问 workflowEngine/,
    'workflowEngine 报错不能作为切换到 workflow 的依据');
  assert.match(mechanicalSkill, /改用内置 `workflow` 工具执行编译产物/,
    '纯机械工作流仍可使用无模型调用的轻量回退');

  const constructionRunbook = readFileSync(path.join(here, '../../docs/runbooks/construction-dsh/runbook.md'), 'utf8');
  assert.match(constructionRunbook, /仅纯机械工作流且启动前检查确认当前工具清单中没有 `wf_run`、尚未调用任何执行工具且 `workflow` 可调用时/,
    'runbook 的纯机械回退条件必须与生成 Skill 一致');
  assert.match(constructionRunbook, /执行工具已调用但超时、报错或未返回创建结果\/Run 状态时.*不得重发启动/s,
    'runbook 对执行调用后的未知状态必须明确禁止重启');
});

test('R10：README 启动说明保持模型隔离、机械降级与未知状态边界', async (t) => {
  const readme = readFileSync(path.join(here, '../../dsh/README.md'), 'utf8');
  const startup = readme.split('### 2. ')[1]?.split('### 3. ')[0] || '';
  const paragraphs = startup.split(/\n\s*\n/).map((text) => text.replace(/\s+/g, ' '));

  await t.test('四个正式模板均按模型工作流执行，不得降级到 workflow', () => {
    for (const id of ['wf-construction-full-feature', 'wf-diagnose', 'wf-explore', 'wf-optimize']) {
      const template = JSON.parse(readFileSync(path.join(tplDir, id + '.json'), 'utf8'));
      assert.ok(template.nodes.some((node) => !node.mechanical), id + ' 含模型节点，不能按纯机械模板降级');
      assert.match(skillWrap(template), /模型节点必须使用 `wf_run`/);
      assert.ok(readme.includes('`' + id + '`'), 'README 应列出正式模板 ' + id);
    }
    const isolation = paragraphs.find((text) => text.startsWith('建设、诊断、探索、优化')) || '';
    assert.match(isolation, /四个正式内置模板均含模型节点.*正式执行必须通过 `wf_run`/);
    assert.match(isolation, /每个执行段签发隔离路由.*不得改用内置 `workflow` 工具直接执行编译产物/);
  });

  await t.test('纯机械降级同时受启动前、工具缺失、零执行调用及可用替代工具约束', () => {
    const fallback = paragraphs.find((text) => text.startsWith('仅纯机械工作流')) || '';
    assert.match(fallback, /不含模型节点/);
    assert.match(fallback, /启动前检查确认当前工具清单中没有 `wf_run`、尚未调用任何执行工具且 `workflow` 可调用时，才可使用内置 `workflow`/);
    assert.match(fallback, /单段、无完成类型.*不可从看板续跑/);
  });

  await t.test('调用后结果未知只读查询，不得重发启动或换引擎', () => {
    const unknown = paragraphs.find((text) => text.startsWith('**执行工具调用后的边界：**')) || '';
    assert.match(unknown, /执行工具已调用但超时、报错或未返回创建结果\/Run 状态/);
    assert.match(unknown, /启动结果\/Run 状态未确认.*保留已知 Run ID/);
    assert.match(unknown, /只读状态查询能力，则查询真实状态/);
    assert.match(unknown, /不得重发启动、换引擎或伪造状态/);
    assert.match(unknown, /不得推断 Run 不存在/);
    assert.match(readme, /仅当有效引擎返回实际 Run 状态时，才按下表驱动/);
  });

  await t.test('明确未创建 Run 时，不得编造任何正式运行记录', () => {
    const notCreated = paragraphs.find((text) => text.includes('确认未创建 Run 时，不得创建或声称')) || '';
    assert.match(notCreated, /确认未创建 Run 时，不得创建或声称 Logical Run ID、Run 状态、\s*节点结果、生命周期状态、UAT 签收或正式 Run 预算记录/);
    assert.match(notCreated, /不得改写为 `BLOCKED` 或 `WAITING_HUMAN`/);
  });

  await t.test('三处曾出现的工具缺失或报错即换引擎指引不得重新出现', () => {
    const text = readme.replace(/\s+/g, ' ');
    assert.equal(/回退（仅当 `wf_run` 不可用、报错无法访问 workflowEngine）/.test(text), false,
      'README 不得恢复工具不可用或报错就回退的指引');
    assert.equal(/`wf_run` 不可用时才回退内置 `workflow`/.test(text), false,
      'README 不得省略纯机械与启动前条件');
    assert.equal(/才回退到内置 `workflow` 工具执行编译产物/.test(text), false,
      'README 不得恢复 workflowEngine 解析失败就换引擎的指引');
  });
});

test('S2 生成器：内置模板产物四件套齐全', () => {
  const { files, report } = generateAll(tplDir);
  const ids = report.map((r) => r.id).sort();
  assert.deepEqual(ids, ['wf-construction-full-feature', 'wf-diagnose', 'wf-explore', 'wf-optimize'], '正式内置模板应全部产出');
  for (const id of ids) {
    for (const rel of ['script.mjs', 'vwf-dsl.json', 'SKILL.md', 'meta.json']) {
      assert.ok(files.has(id + '/' + rel), '缺产物：' + id + '/' + rel);
    }
  }
  assert.ok(report.every((r) => r.ok), '全部蓝图生成成功');
});

test('S2 生成器：route 折叠识别（FOLDS 注入）', () => {
  const { files, report } = generateBaseline();
  const seeded = report.find((r) => r.id === 'legacy-baseline');
  assert.ok(seeded, '历史种子 legacy-baseline 在报告中');
  assert.deepEqual(seeded.folds, ['route']);
  const script = files.get('legacy-baseline/script.mjs');
  assert.ok(script.includes('"route"'), '脚本应内嵌 FOLDS 含 route');
});

test('S2 生成器：vwf-dsl 注入模型绑定（bindings 编译期固化）', () => {
  const { files } = generateBaseline();
  const dsl = JSON.parse(files.get('legacy-baseline/vwf-dsl.json'));
  const dev = dsl.nodes.find((n) => n.id === 'dev');
  assert.equal(dev.model.model, 'deepseek-v4-pro');
  const accept = dsl.nodes.find((n) => n.id === 'accept');
  assert.equal(accept.manualCheck, true);
});

test('S2 生成器：业务规则字段进 vwf DSL（候选二 Q7 修订），节点级 verifyBranch 随 DSL 往返', () => {
  const { files } = generateBaseline();
  const dsl = JSON.parse(files.get('legacy-baseline/vwf-dsl.json'));
  const bp = loadBaseline();
  const gated = bp.nodes.filter((n) => n.verifyBranch).map((n) => n.id);
  assert.ok(gated.length >= 1, '夹具须含 verifyBranch 节点');
  assert.deepEqual(dsl.nodes.filter((n) => n.verifyBranch).map((n) => n.id), gated,
    'verifyBranch 必须进 DSL：否则内置模板在编辑器另存后可信度闸门静默丢失');
  assert.equal(dsl.onMaxRounds, 'auto-reschedule', 'onMaxRounds 业务规则进 DSL（前端可配置）');
  assert.equal(dsl.heteroCheck, 'weak', 'heteroCheck 业务规则进 DSL（前端可配置）；异源档位三态（LOC-021）：旧布尔 true 投影归一为弱档');
  assert.equal(dsl.control.maxRounds, 9);
});

test('S2 生成器：bundleRoles 蓝图角色自包含分发', () => {
  const { files, report } = generateInTemp({ 'legacy-baseline.json': { ...bp, bundleRoles: true } }, { withRoles: true });
  const rep = report.find((r) => r.id === 'legacy-baseline');
  assert.ok(rep && rep.ok, 'legacy-baseline 生成成功');
  assert.ok(files.has('legacy-baseline/roles/legacy-role.md'), '角色包随模板分发：legacy-role.md');
  assert.ok(files.has('legacy-baseline/roles/review.md'), '角色包随模板分发：review.md');
  const dsl = JSON.parse(files.get('legacy-baseline/vwf-dsl.json'));
  assert.equal(dsl.bundleRoles, true, 'DSL 投影携带 bundleRoles 标记');
  assert.ok(files.get('legacy-baseline/SKILL.md').includes('测试基座（旧式边）'), 'SKILL.md 触发词含 displayName');
});

test('S2 生成器：SKILL.md 触发词含 displayName 与 id', () => {
  const { files } = generateBaseline();
  const skill = files.get('legacy-baseline/SKILL.md');
  assert.ok(skill.includes('name: legacy-baseline'));
  assert.ok(skill.includes('测试基座（旧式边）'));
});

test('S2 生成器：幂等（两次调用产物完全一致）', () => {
  const a = generateBaseline();
  const b = generateBaseline();
  assert.deepEqual([...a.files.keys()].sort(), [...b.files.keys()].sort());
  for (const [rel, content] of a.files) {
    assert.equal(content, b.files.get(rel), '产物不一致：' + rel);
  }
});

test('fanout 编译使用 pipeline、白名单 agent opts，并保持投影字段', () => {
  const { script } = compileBlueprint(fanoutBp);
  assert.ok(script.includes('pipeline('), 'fanout 产物应调用 pipeline');
  assert.ok(script.includes('const ITEM_CAP = 4096'));
  assert.ok(script.includes('const AGENT_CAP = 1000'));
  assert.ok(!/\b(?:require|process|fetch|setTimeout)\b/.test(script), '脚本不得使用沙箱外全局');
  assert.ok(!/\b(?:effort|isolation|agentType)\s*:/.test(script), 'agent opts 不得含非白名单字段');
  const dsl = projectToVwf(fanoutBp);
  const fan = dsl.nodes.find((n) => n.id === 'fan');
  assert.equal(fan.kind, 'fanout');
  assert.equal(fan.items, '$.args.items');
  assert.equal(fan.failOn, 'all');
});

// —— LOC-021 异源档位三态：运行时日志口径 ——
test('LOC-021 运行时日志：诊断模板按角色识别（开发节点 id=fix、profile=dev）日志恢复触发', () => {
  const diagnose = JSON.parse(readFileSync(path.join(tplDir, 'wf-diagnose.json'), 'utf8'));
  assert.equal(diagnose.nodes.find((n) => n.profile === 'dev').id, 'fix', '诊断模板开发节点 id 应为 fix');
  const { script } = compileBlueprint(diagnose);
  assert.ok(script.includes('异源'), '弱档应注入异源日志');
  assert.ok(script.includes('const MODE = "weak"'), '日志应输出当前档位 weak');
  assert.ok(script.includes('const DEV = "fix"'), '识别口径应按角色解析出 fix 而非写死 dev');
  assert.ok(script.includes('const REVIEW = "review"'), '审核节点应解析出 review');
  assert.ok(script.includes('异源检查通过'), '异源通过分支日志保留');
  assert.ok(script.includes('弱异源'), '弱异源警告分支日志保留');
});

test('LOC-021 运行时日志：关档不注入异源日志；缺失/旧值 true 按弱档注入', () => {
  const diagnose = JSON.parse(readFileSync(path.join(tplDir, 'wf-diagnose.json'), 'utf8'));
  const off = compileBlueprint({ ...diagnose, heteroCheck: 'off' }).script;
  assert.ok(!off.includes('异源检查通过') && !off.includes('弱异源'), '关档不得注入异源日志');
  const legacyFalse = compileBlueprint({ ...diagnose, heteroCheck: false }).script;
  assert.ok(!legacyFalse.includes('异源检查通过'), '旧布尔 false 归一为关档，不注入日志');
  const legacyTrue = compileBlueprint({ ...diagnose, heteroCheck: true }).script;
  assert.ok(legacyTrue.includes('const MODE = "weak"'), '旧布尔 true 归一为弱档注入日志');
  const missing = compileBlueprint({ ...diagnose, heteroCheck: undefined }).script;
  assert.ok(missing.includes('const MODE = "weak"'), '缺失档位按弱档注入日志');
});

test('LOC-021 运行时日志：强档弱异源提示带档位与强档说明', () => {
  const diagnose = JSON.parse(readFileSync(path.join(tplDir, 'wf-diagnose.json'), 'utf8'));
  const strong = compileBlueprint({ ...diagnose, heteroCheck: 'strong' }).script;
  assert.ok(strong.includes('const MODE = "strong"'), '强档日志应输出 strong');
  assert.ok(strong.includes('强档要求不同 provider'), '强档弱异源提示需说明强档语义');
});

test('#116 投影：humanDecision 与 HD 出边 result 进入 DSL', () => {
  const hd = JSON.parse(readFileSync(path.join(here, 'fixtures/human-decision-blueprint.json'), 'utf8'));
  hd.humanDecision = { maxRoundsReachedOptions: ['STOP', 'ADD_BUDGET'] };
  const dsl = projectToVwf(hd);
  assert.deepEqual(dsl.humanDecision, { maxRoundsReachedOptions: ['STOP', 'ADD_BUDGET'] });
  const out = dsl.edges.find((e) => e.from === '$human-decision');
  assert.equal(out.result, 'SHIP');
});

test('#128 投影：outcome / countRound / completionPath 透传，业务边不伪造 on', () => {
  const bp = JSON.parse(readFileSync(path.join(here, 'fixtures/outcome-evaluate-mini.json'), 'utf8'));
  const dsl = projectToVwf(bp);
  const ev = dsl.nodes.find((n) => n.id === 'evaluate');
  assert.equal(ev.output.outcomePath, '$.verdict');
  assert.equal(ev.output.completionPath, '$.completion_type');
  const opt = dsl.edges.find((e) => e.outcome === 'OPTIMIZE');
  assert.equal(opt.to, 'execute');
  assert.equal(opt.countRound, true);
  assert.equal(Object.prototype.hasOwnProperty.call(opt, 'on'), false);
  const tech = dsl.edges.find((e) => e.on === 'technical');
  assert.equal(tech.from, 'evaluate');
  assert.equal(Object.prototype.hasOwnProperty.call(tech, 'outcome'), false);
  const hdOut = dsl.edges.find((e) => e.from === '$human-decision');
  assert.equal(hdOut.outcome, 'CONFIRM_PROCEED');
  assert.equal(Object.prototype.hasOwnProperty.call(hdOut, 'on'), false);
});

test('fanout 编译与 skill 包装幂等，runbook 覆盖 cap 终态', () => {
  assert.equal(compileBlueprint(fanoutBp).script, compileBlueprint(fanoutBp).script);
  const skill = skillWrap(fanoutBp);
  assert.ok(skill.includes('FAILED_ITEM_CAP'));
  assert.ok(skill.includes('FAILED_AGENT_CAP'));
});

test('S2 生成器：非法蓝图编译失败并报错（不产出）', () => {
  const badDir = path.join(here, 'fixtures/bad-blueprint');
  const { files, report } = generateAll(badDir);
  assert.equal(report[0].ok, false);
  assert.equal(files.size, 0);
});

test('S2 generateUserSkill：用户模板 → 自包含 skill 三件套（T-03 save 即闭环）', () => {
  const files = generateUserSkill(bp);
  for (const rel of ['SKILL.md', 'script.mjs', 'meta.json']) {
    assert.ok(files.has(rel), '缺产物：' + rel);
  }
  const skill = files.get('SKILL.md');
  assert.ok(skill.includes('name: legacy-baseline'), 'skill frontmatter name');
  assert.ok(skill.includes('测试基座（旧式边）'), 'skill 触发词（displayName）');
  const script = files.get('script.mjs');
  assert.ok(script.includes('AWAITING_HUMAN_'), 'script 含人工门禁语义');
  assert.ok(script.includes('超限归因'), 'script 含超限归因（auto-reschedule）');
  const meta = JSON.parse(files.get('meta.json'));
  assert.equal(meta.name, 'vwf-legacy-baseline');
});

test('#117 生成 skill 不再写死不通过去开发或不经门禁去收口', () => {
  const skill = skillWrap(bp);
  assert.equal(skill.includes('entry=dev'), false, '不得写死 entry=dev');
  assert.equal(skill.includes('entry=closeout'), false, '不得写死 entry=closeout');
  assert.equal(/不通过\s*→\s*entry=dev/.test(skill), false);
});

test('#119 coerceStructured 仅对 object/array schema 解析 JSON 字符串', () => {
  const { script } = compileBlueprint(bp);
  assert.equal(script.includes("if (root !== 'object' && root !== 'array') return v"), true);
});

test('#117 主会话 README 不再写死不通过去开发或不经门禁去收口', () => {
  const readme = readFileSync(path.join(here, '../../dsh/README.md'), 'utf8');
  // 允许 JSONC `"approved":` 与裸 `approved:`；80 字符窗口覆盖同一续跑示例行
  const staleApprovedWithReject = /approved"?\s*:\s*true[\s\S]{0,80}不通过/;
  assert.equal(
    staleApprovedWithReject.test('"approved": true, "startRound": 3, "feedback": "人工验收不通过意见"'),
    true,
    '断言须能抓到带引号的 JSONC 键名',
  );
  assert.equal(readme.includes('entry=closeout'), false, 'README 不得写死通过 → entry=closeout');
  assert.equal(readme.includes('entry=dev'), false, 'README 不得写死不通过 → entry=dev');
  assert.equal(/打回起点\s*[（(]dev[）)]/.test(readme), false, '不得用自然语言写打回起点（dev）');
  assert.equal(staleApprovedWithReject.test(readme), false, '不得把 approved:true 与不通过意见写进同一续跑示例');
});

// ── 候选四 T-IMP-14 · 原子写盘（失败零残留） ──
const makeTmp = () => mkdtempSync(path.join(tmpdir(), 'vwf-skill-'))
const rmTmp = (dir) => { try { execFileSync('/bin/rm', ['-rf', dir]) } catch (e) {} }
const realIo = {
  mkdirSync: (p, o) => fs.mkdirSync(p, o),
  writeFileSync: (p, c) => fs.writeFileSync(p, c),
  renameSync: (a, b) => fs.renameSync(a, b),
  readdirSync: (p) => fs.readdirSync(p),
  statSync: (p) => fs.statSync(p),
  unlinkSync: (p) => fs.unlinkSync(p),
  rmdirSync: (p) => fs.rmdirSync(p),
  // issue-81：collectBuiltinRoles 读角色源用
  readFileSync: (p, o) => fs.readFileSync(p, o),
}

test('C4 原子写盘-成功：三件套落盘且与 generateUserSkill 内容一致，无暂存残留', () => {
  const tmp = makeTmp()
  try {
    const r = writeUserSkill(bp, tmp, realIo)
    assert.equal(r.ok, true, r.error)
    for (const rel of ['SKILL.md', 'script.mjs', 'meta.json']) {
      assert.equal(readFileSync(path.join(r.dir, rel), 'utf8'), generateUserSkill(bp).get(rel), rel + ' 内容一致')
    }
    const kids = fs.readdirSync(tmp)
    assert.deepEqual(kids, ['legacy-baseline'], '无暂存目录残留')
  } finally { rmTmp(tmp) }
})

test('C4 原子写盘-中途失败：暂存与已写文件零残留（注入第 2 个文件写失败）', () => {
  const tmp = makeTmp()
  try {
    let writes = 0
    const failingIo = {
      ...realIo,
      writeFileSync: (p, c) => { writes++; if (writes === 2) throw new Error('磁盘满（模拟）'); return fs.writeFileSync(p, c) },
    }
    const r = writeUserSkill(bp, tmp, failingIo)
    assert.equal(r.ok, false)
    assert.ok(r.error.includes('磁盘满'))
    assert.deepEqual(fs.readdirSync(tmp), [], '失败后目录零残留（含暂存区）')
  } finally { rmTmp(tmp) }
})

test('C4 原子写盘-更新失败：旧版本目录不受影响（换入未发生）', () => {
  const tmp = makeTmp()
  try {
    const finalDir = path.join(tmp, 'legacy-baseline')
    fs.mkdirSync(finalDir, { recursive: true })
    fs.writeFileSync(path.join(finalDir, 'OLD.md'), '旧版本')
    let writes = 0
    const failingIo = {
      ...realIo,
      writeFileSync: (p, c) => { writes++; if (writes === 2) throw new Error('磁盘满（模拟）'); return fs.writeFileSync(p, c) },
    }
    const r = writeUserSkill(bp, tmp, failingIo)
    assert.equal(r.ok, false)
    assert.equal(readFileSync(path.join(finalDir, 'OLD.md'), 'utf8'), '旧版本', '更新失败时旧版本完整保留')
  } finally { rmTmp(tmp) }
})

// ── Codex PR#124 第三轮 P1（评论 3889725489）：用户 skill 捆绑内置角色定义 ──
// 产品工作区通常没有 dsh/roles/ 树，generateUserSkill 只产出三件套，运行时找不到
// 新内置角色定义。writeUserSkill 在 save 闭环时把蓝图引用的角色文件随 skill 一起
// 写到 roles/ 子目录，compileViaPipeline 命中即带出 roleDir，运行时自包含。
test('S3 用户 skill 捆绑蓝图引用的内置角色定义（issue-81，产品工作区无 dsh/roles/ 时自定义工作流可运行）', () => {
  const tmp = makeTmp()
  try {
    // 角色源 = 内置角色 + 测试专用自定义角色（基座节点引用了后者）
    const rolesSrc = makeFixtureRolesDir()
    const r = writeUserSkill(bp, tmp, realIo, rolesSrc)
    assert.equal(r.ok, true, r.error)
    // 蓝图引用了哪些角色就从蓝图取，新增节点或角色时无需再来此处补名单
    const rolesDir = path.join(r.dir, 'roles')
    const roleFiles = fs.readdirSync(rolesDir).sort()
    const referenced = [...new Set((bp.nodes || []).map((n) => n.profile).filter(Boolean))].sort()
    assert.ok(referenced.length > 0, '测试用蓝图应至少引用一个角色')
    for (const id of referenced) {
      assert.ok(roleFiles.includes(id + '.md'), '角色已捆绑：' + id)
    }
    // 内容与源一致（逐个引用的角色都比，而不是只抽查某一个）
    for (const id of referenced) {
      assert.equal(
        readFileSync(path.join(r.dir, 'roles', id + '.md'), 'utf8'),
        readFileSync(path.join(rolesSrc, id + '.md'), 'utf8'),
        id + ' 内容与源一致'
      )
    }
    // 三件套仍在
    for (const rel of ['SKILL.md', 'script.mjs', 'meta.json']) {
      assert.ok(fs.existsSync(path.join(r.dir, rel)), '三件套仍在：' + rel)
    }
  } finally { rmTmp(tmp) }
})

// ── Codex PR#124 第三轮 P1（评论 3889725481）：roleRef 工作区优先 + 打包兜底 ──
test('S4 roleRef：内置角色以打包快照优先，自定义角色以工作区优先（Codex 第四轮 P1）', () => {
  // 回归：第三轮把「工作区优先」套用到所有角色，导致项目里一份旧版 dsh/roles/dev.md
  // 会静默覆盖模板自带的版本化内置角色定义（内置角色本应只读且随模板版本分发）。
  const ids = ['dev', 'closeout']
  const { script } = compileBlueprint(bp, { builtinRoleIds: ids })
  assert.ok(script.includes('const BUILTIN_ROLE_IDS = ["dev","closeout"]'), '注入内置角色清单')
  assert.ok(script.includes('BUILTIN_ROLE_IDS.indexOf(name) >= 0'), '按内置/自定义分流')
  assert.ok(script.includes('_b ? [_bundle, _ws] : [_ws, _bundle]'), '内置先打包、自定义先工作区')
  assert.ok(script.includes("A.roleDir || 'dsh/roles'"), '保留 A.roleDir 打包兜底链路')
  assert.ok(script.includes("'dsh/roles/' + name + '.md'"), '保留工作区路径')
})

// ── #129 遗留项 2：临时/未保存图编译自包含（内置角色正文编译期内联 ROLE_DEFS）──
test('S5 内置角色正文编译期内联：ROLE_DEFS 注入 + roleRef 优先内联 + stale 产物安全回退', () => {
  const devContent = readFileSync(path.join(here, '..', '..', 'dsh', 'roles', 'dev.md'), 'utf8')
  assert.ok(devContent.includes('你是开发 Agent'), '夹具卫生：dev.md 存在且非空')
  const { script } = compileBlueprint(bp, { builtinRoleIds: ['dev'] })
  assert.ok(script.includes('const ROLE_DEFS = '), '编译脚本应注入 ROLE_DEFS')
  assert.ok(script.includes(JSON.stringify(devContent)), '内置角色 dev 正文应内联进 ROLE_DEFS（临时编译自包含，不依赖 dsh/roles 存在）')
  assert.ok(script.includes("typeof ROLE_DEFS === 'undefined' ? undefined : ROLE_DEFS[name]"), 'roleRef 应优先读内联定义；stale 产物缺 ROLE_DEFS 声明时 typeof 三元守卫显式回退 undefined（评论 3900312838）')
  assert.ok(script.includes("BUILTIN_ROLE_IDS.indexOf(name) >= 0 ? '内置角色，编译期内联，与打包快照同源'"), '内联分支应有明确标识（内置身份）')
  // 注入覆盖：测试/宿主可显式传 builtinRoleDefs（不依赖磁盘角色源）
  const { script: s2 } = compileBlueprint(bp, { builtinRoleIds: ['dev'], builtinRoleDefs: { dev: '内联测试正文\n' } })
  assert.ok(s2.includes(JSON.stringify('内联测试正文\n')), 'opts.builtinRoleDefs 可注入覆盖磁盘读取')
})

// ── Codex PR#130 P1（评论 3900290054）：内联仅限蓝图引用角色，避免临时编译 stdout 超限 ──
// 口径 64KB→128KB：LOC-031 技术预算运行时并入后最小图实测 78424B（cnb/main 基线既有超限），
// 按 LOC-031 施工报告已声明的口径更新补齐；宿主编译捕获路径实际 maxBytes 为 1MB（host.js GENERATOR compile 调用）。
test('S6 内联仅限蓝图引用内置角色：最小图产物 < 128KB 体积卫生上限，且 12 角色均可加载', () => {
  const mini = JSON.parse(readFileSync(path.join(here, 'fixtures', 'hello-blueprint.json'), 'utf8'))
  const devContent = readFileSync(path.join(here, '..', '..', 'dsh', 'roles', 'dev.md'), 'utf8')
  const orchContent = readFileSync(path.join(here, '..', '..', 'dsh', 'roles', 'orchestrator.md'), 'utf8')
  const { script } = compileBlueprint(mini)
  assert.ok(script.includes(JSON.stringify(devContent)), '引用到的内置角色（dev）内联')
  assert.ok(!script.includes(JSON.stringify(orchContent)), '未引用内置角色（orchestrator）不内联——避免全量内联撑爆 stdout')
  assert.ok(Buffer.byteLength(script, 'utf8') < 128 * 1024, '最小图编译产物 < 128KB（体积卫生口径；宿主编译捕获实际 maxBytes 1MB）')
  // 覆盖验收：12 个内置角色均可被内联加载（按引用过滤只影响单图体积，不影响能力面）
  const all = loadBuiltinRoleDefs(loadBuiltinRoleIds())
  assert.equal(Object.keys(all).length, 12, '12 个内置角色均可加载内联')
  // 全 12 内置角色各一节点的合法图（Codex PR#130 第二轮 P1，评论 3900291469）：JSON 响应
  // 必须 < 编译路径捕获上限（host.js runNode maxBytes: 1MB）——引用过滤不足以兜住该最坏情况。
  const ids = loadBuiltinRoleIds()
  const twelve = { id: 't12', control: { maxRounds: 3 }, nodes: [], edges: [] }
  for (const [i, rid] of ids.entries()) {
    twelve.nodes.push({ id: 'n' + i, profile: rid, label: rid, goal: 'g' })
    if (i > 0) twelve.edges.push({ from: 'n' + (i - 1), to: 'n' + i, on: 'success' })
  }
  const { script: s12 } = compileBlueprint(twelve)
  const resp12 = JSON.stringify({ ok: true, script: s12, meta: {} })
  assert.ok(Buffer.byteLength(resp12, 'utf8') < 1024 * 1024, '12 角色全用图的 JSON 响应 < 编译路径 1MB 捕获上限（host.js runNode maxBytes）')
})

// ── FIX-226（决策 3=A）：自定义角色正文编译期内联 —— 冻结单位是内容，不是路径 ──
// 现状证据：自定义角色（builtin:false，当前即 legacy-role）此前只把路径写进快照、运行期
// 「工作区优先」读文件；等待期间改 dsh/roles/<id>.md 会让已存在的运行中途换规矩。
// 本切片把「本图实际引用到的全部角色」一并编译期内联，并在产物超尺寸闸门时显式降级。
const FIXTURE_ROLES = path.join(here, 'fixtures', 'roles')
function makeRolesDir({ legacyRole } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'vwf-roles-'))
  const src = path.join(here, '..', '..', 'dsh', 'roles')
  for (const f of readdirSync(src)) {
    if (f.endsWith('.md')) writeFileSync(path.join(dir, f), readFileSync(path.join(src, f), 'utf8'), 'utf8')
  }
  // 测试专用自定义角色（非内置）
  for (const f of readdirSync(FIXTURE_ROLES)) {
    writeFileSync(path.join(dir, f), readFileSync(path.join(FIXTURE_ROLES, f), 'utf8'), 'utf8')
  }
  if (legacyRole !== undefined) writeFileSync(path.join(dir, 'legacy-role.md'), legacyRole, 'utf8')
  return dir
}

test('S7 自定义角色正文编译期内联：legacy-role（builtin:false）随图内联，等待期间改文件不影响已编译产物', () => {
  const original = readFileSync(path.join(FIXTURE_ROLES, 'legacy-role.md'), 'utf8')
  const dir = makeRolesDir({ legacyRole: original })
  try {
    const { script, roles } = compileBlueprint(bp, { rolesDir: dir })
    assert.ok(script.includes(JSON.stringify(original)), '自定义角色 legacy-role 正文应内联进 ROLE_DEFS')
    const disp = roles.find((r) => r.id === 'legacy-role')
    assert.ok(disp, '角色元信息应含 legacy-role')
    assert.equal(disp.builtin, false, 'legacy-role 身份仍为自定义（身份切分不变）')
    assert.equal(disp.inlined, true, 'legacy-role 应已内联')
    assert.equal(disp.bytes, Buffer.byteLength(original, 'utf8'), '字节数为内联正文的实况字节')
    assert.equal(disp.digest, createHash('sha256').update(original, 'utf8').digest('hex'), '摘要与内联正文同源')
    // 等待期间改写角色文件：已编译产物不受影响（冻结），再编译则读到新内容（AC-03）
    writeFileSync(path.join(dir, 'legacy-role.md'), original + '\n【已改版】\n', 'utf8')
    assert.ok(script.includes(JSON.stringify(original)), '已编译产物仍持原正文（冻结）')
    assert.ok(!script.includes('【已改版】'), '已编译产物不含改写后的内容')
    const { script: fresh, roles: freshRoles } = compileBlueprint(bp, { rolesDir: dir })
    assert.ok(fresh.includes('【已改版】'), '重新编译读到改写后的角色正文（新运行不受影响）')
    assert.notEqual(freshRoles.find((r) => r.id === 'legacy-role').digest, disp.digest, '新编译的角色摘要随内容变化')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('S8 内联尺寸闸门：产物超限即拒绝内联自定义角色并显式降级（inlined:false + reason），不静默截断', () => {
  const original = readFileSync(path.join(FIXTURE_ROLES, 'legacy-role.md'), 'utf8')
  const dir = makeRolesDir({})
  try {
    // 闸门压到极小值以稳定命中「超尺寸」分支（真实默认 960KB，见 INLINE_ROLE_DEFS_OUTPUT_LIMIT_BYTES）
    const { script, roles } = compileBlueprint(bp, { rolesDir: dir, inlineOutputLimitBytes: 1024 })
    const disp = roles.find((r) => r.id === 'legacy-role')
    assert.equal(disp.inlined, false, '超尺寸闸门命中：自定义角色不内联')
    assert.equal(disp.reason, 'over_size_gate', '降级原因如实标注为超尺寸闸门')
    assert.equal(disp.digest, null, '未内联则无内容摘要（不得编造）')
    assert.ok(!script.includes(JSON.stringify(original)), '降级后脚本不含自定义角色正文')
    // 降级只作用于自定义角色：内置角色内联维持既有行为
    for (const id of ['dev', 'review', 'test', 'accept', 'closeout']) {
      assert.equal(roles.find((r) => r.id === id).inlined, true, '内置角色 ' + id + ' 内联不受闸门影响')
    }
    assert.ok(script.includes('dsh/roles/') || script.includes("'dsh/roles/'"), '降级后仍保留读文件路径兜底')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('S9 角色文件读不到：该角色记 inlined:false/unreadable，其余角色正常内联，编译不失败', () => {
  const dir = makeRolesDir({})
  try {
    rmSync(path.join(dir, 'legacy-role.md'), { force: true })
    const { script, roles } = compileBlueprint(bp, { rolesDir: dir })
    const disp = roles.find((r) => r.id === 'legacy-role')
    assert.equal(disp.inlined, false, '读不到的角色不得标记为已内联')
    assert.equal(disp.reason, 'unreadable', '降级原因如实标注为文件读不到')
    assert.equal(disp.digest, null, '无正文则无摘要')
    assert.ok(script.includes('const ROLE_DEFS = '), '编译仍成功并保留 ROLE_DEFS')
    assert.ok(roles.find((r) => r.id === 'dev').inlined, '其余角色不受影响')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('S4 内置角色清单：单一事实源为 manifest（dsh/roles/builtin-roles.json），解析失败 loud-fail', () => {
  const ids = loadBuiltinRoleIds()
  assert.ok(ids.length >= 12, `内置角色不少于 12 个（实际 ${ids.length}）`)
  assert.ok(ids.includes('requirements') && ids.includes('synthesizer'), '含新增角色')
  assert.ok(!ids.includes('legacy-role'), '自定义角色（测试夹具）不得进入内置清单')
  // 来源证明：不再反向解析 host.js 源码——传入任何字符串都被当作 manifest 路径处理
  assert.throws(() => loadBuiltinRoleIds('const BUILTIN_ROLES = []'), /解析失败/, '非路径输入按 manifest 读取失败报错')
  assert.throws(() => loadBuiltinRoleIds(''), /解析失败/, '空路径报错')
  // 损坏 manifest loud-fail（写入临时文件验证 fail-closed，不退化为空清单）
  const tmp = path.join(tmpdir(), 'vwf-bad-manifest-' + process.pid + '.json')
  fs.writeFileSync(tmp, '{"schemaVersion":1,"builtins":[]}', 'utf8')
  try {
    assert.throws(() => loadBuiltinRoleIds(tmp), /解析失败/, '空清单 manifest 应报错')
  } finally {
    fs.unlinkSync(tmp)
  }
})

test('compile --inline：从参数读取蓝图并输出 JSON 译文', () => {
  const mini = {
    id: 'inline-mini', displayName: '内联编译', entry: 'n1',
    nodes: [{ id: 'n1', profile: 'dev', label: '开发', goal: 'g' }],
    edges: [{ from: 'n1', to: '$end', on: 'success' }],
  }
  const out = execFileSync(process.execPath, [path.join(here, '../generate.mjs'), 'compile', '--inline', JSON.stringify(mini)], { encoding: 'utf8' })
  const parsed = JSON.parse(out)
  assert.equal(parsed.ok, true)
  assert.ok(typeof parsed.script === 'string' && parsed.script.includes('n1'), '内联编译产出脚本')
  assert.equal(parsed.meta.name, 'vwf-inline-mini')
})

test('S7 #93：编译脚本注入 workspace 默认 args 与 SOURCE cwd', () => {
  const { script } = compileBlueprint(bp)
  assert.ok(script.includes('const __VWF_WS_DEFAULTS__ = {}'), '宿主可替换的 workspace 默认 args 桩')
  assert.ok(script.includes("const A = Object.assign({}, __VWF_WS_DEFAULTS__, args || {})"), 'args 覆盖注入的默认 workspace 字段')
  assert.ok(!script.includes('opts.cwd = SOURCE'), 'callNode/fanout 不再逐节点传 cwd（新引擎白名单拒 cwd，工作区由 run 级 startReq.cwd 承载）')
  assert.ok(script.includes('【本节点应产出 Formal Artifact】'), '与 #69 Formal Artifact 提示并存')
  assert.ok(script.includes('业务源码读写目录'), 'SOURCE 存在时提示隔离现场')
})

test('S4 捆绑角色：profile 含路径穿越被拒绝（Codex 第四轮 P1）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'roles-'))
  fs.writeFileSync(path.join(dir, 'dev.md'), '内置角色正文\n')
  const traversal = { nodes: [{ id: 'n1', profile: '../../AGENTS' }, { id: 'n2', profile: 'a/b' }, { id: 'n3', profile: 'dev' }] }
  const out = collectBuiltinRoles(traversal, dir)
  assert.deepEqual([...out.keys()], ['roles/dev.md'], '仅安全标识被捆绑')
})

test('PR#393 A1：writeUserSkill 换入重命名失败时恢复旧受管技能且零残留', () => {
  const tmp = makeTmp()
  try {
    const first = writeUserSkill(bp, tmp, realIo)
    assert.equal(first.ok, true, first.error)
    const sentinel = path.join(first.dir, 'SKILL.md')
    const prevSkillMd = readFileSync(sentinel, 'utf8')

    let renameCount = 0
    const failingRenameIo = {
      ...realIo,
      lstatSync: (p) => fs.lstatSync(p),
      renameSync: (from, to) => {
        renameCount++
        if (renameCount === 2) throw new Error('模拟换入失败 EIO')
        return fs.renameSync(from, to)
      },
    }
    const updatedBp = { ...bp, displayName: '更新失败版' }
    const r = writeUserSkill(updatedBp, tmp, failingRenameIo)
    assert.equal(r.ok, false)
    assert.equal(readFileSync(sentinel, 'utf8'), prevSkillMd, '换入失败时旧受管技能必须完整恢复')
    const kids = fs.readdirSync(tmp)
    assert.deepEqual(kids, [bp.id], '不得残留 .tmp- 或 .bak- 目录')
  } finally { rmTmp(tmp) }
})

test('PR#393 A2：writeUserSkill 与 CLI remove-user 归属守卫拒绝覆盖或误删独立技能与软链', () => {
  const tmp = makeTmp()
  try {
    const genCli = path.join(here, '..', 'generate.mjs')
    // 1. 独立技能目录（无 meta.json）
    const foreignDir = path.join(tmp, bp.id)
    fs.mkdirSync(foreignDir, { recursive: true })
    fs.writeFileSync(path.join(foreignDir, 'SKILL.md'), '# 独立技能\n')
    const r1 = writeUserSkill(bp, tmp, realIo)
    assert.equal(r1.ok, false)
    assert.equal(r1.code, 'SKILL_CONFLICT')
    assert.equal(readFileSync(path.join(foreignDir, 'SKILL.md'), 'utf8'), '# 独立技能\n')

    const rmForeign = JSON.parse(execFileSync(process.execPath, [genCli, 'remove-user', foreignDir, bp.id], { encoding: 'utf8' }))
    assert.equal(rmForeign.removed, false)
    assert.equal(rmForeign.reason, 'foreign')
    assert.ok(fs.existsSync(path.join(foreignDir, 'SKILL.md')), 'remove-user 不得误删独立技能')
    rmSync(foreignDir, { recursive: true, force: true })

    // 2. 符号链接技能
    const linkTarget = path.join(tmp, '_real-foreign')
    fs.mkdirSync(linkTarget, { recursive: true })
    fs.writeFileSync(path.join(linkTarget, 'SKILL.md'), '# 外部目标\n')
    fs.symlinkSync(linkTarget, foreignDir)
    const r2 = writeUserSkill(bp, tmp, realIo)
    assert.equal(r2.ok, false)
    assert.equal(r2.code, 'SKILL_CONFLICT')
    const rmLink = JSON.parse(execFileSync(process.execPath, [genCli, 'remove-user', foreignDir, bp.id], { encoding: 'utf8' }))
    assert.equal(rmLink.removed, false)
    assert.equal(rmLink.reason, 'foreign')
    assert.ok(fs.lstatSync(foreignDir).isSymbolicLink(), 'remove-user 不得删软链')
    fs.unlinkSync(foreignDir)

    // 3. 正常受管技能创建 → --new 撞名拒绝 → 更新放行 → remove-user 正常清理
    const okNew = writeUserSkill(bp, tmp, realIo, undefined, { isNew: true })
    assert.equal(okNew.ok, true, okNew.error)
    const meta = JSON.parse(readFileSync(path.join(okNew.dir, 'meta.json'), 'utf8'))
    assert.equal(meta.managedBy, 'dsh-visual-workflow')
    assert.equal(meta.templateId, bp.id)
    const rejectSecondNew = writeUserSkill(bp, tmp, realIo, undefined, { isNew: true })
    assert.equal(rejectSecondNew.ok, false)
    assert.equal(rejectSecondNew.code, 'SKILL_CONFLICT')
    const rmManaged = JSON.parse(execFileSync(process.execPath, [genCli, 'remove-user', okNew.dir, bp.id], { encoding: 'utf8' }))
    assert.equal(rmManaged.removed, true)
    assert.equal(fs.existsSync(okNew.dir), false)
  } finally { rmTmp(tmp) }
})

test('PR#393 A5：真实 CLI generate.mjs user 打包并内联独立项目的自定义角色，同时内置角色坚持权威快照', () => {
  const tmp = makeTmp()
  try {
    const projectRoles = path.join(tmp, 'proj', 'dsh', 'roles')
    const skillOut = path.join(tmp, 'skills')
    fs.mkdirSync(projectRoles, { recursive: true })
    fs.mkdirSync(skillOut, { recursive: true })
    const customBody = '# 项目安全审计员\n\n仅审查独立项目自定义安全边界。\n'
    fs.writeFileSync(path.join(projectRoles, 'proj-sec.md'), customBody, 'utf8')
    fs.writeFileSync(path.join(projectRoles, 'dev.md'), '# 伪造的内置开发角色\n', 'utf8')

    const customBp = {
      id: 'proj-sec-flow',
      displayName: '项目安全流程',
      entry: 'dev',
      control: { maxRounds: 3 },
      bindings: {
        models: {
          dev: { provider: 'deepseek-official', model: 'deepseek-flash' },
          audit: { provider: 'deepseek-official', model: 'deepseek-v4-pro' },
        },
      },
      nodes: [
        { id: 'dev', profile: 'dev', label: '开发', goal: '实现变更' },
        { id: 'audit', profile: 'proj-sec', label: '安全审计', goal: '审计变更' },
      ],
      edges: [
        { from: 'dev', to: 'audit', on: 'success' },
        { from: 'dev', to: '$end', on: 'failure' },
        { from: 'audit', to: '$end', on: 'success' },
        { from: 'audit', to: 'dev', on: 'failure' },
      ],
    }
    const bpFile = path.join(tmp, 'proj-sec-flow.json')
    fs.writeFileSync(bpFile, JSON.stringify(customBp, null, 2), 'utf8')

    const genCli = path.join(here, '..', 'generate.mjs')
    execFileSync(process.execPath, [genCli, 'user', bpFile, skillOut, '--custom-roles-dir', projectRoles, '--new'], { encoding: 'utf8' })

    const outDir = path.join(skillOut, 'proj-sec-flow')
    const bundledCustom = readFileSync(path.join(outDir, 'roles', 'proj-sec.md'), 'utf8')
    assert.equal(bundledCustom, customBody, '独立项目的自定义角色必须打包进 roles/proj-sec.md')
    const script = readFileSync(path.join(outDir, 'script.mjs'), 'utf8')
    assert.ok(script.includes(JSON.stringify(customBody)), '独立项目的自定义角色正文必须内联进 script.mjs ROLE_DEFS')

    const bundledDev = readFileSync(path.join(outDir, 'roles', 'dev.md'), 'utf8')
    const officialDev = readFileSync(path.join(here, '..', '..', 'dsh', 'roles', 'dev.md'), 'utf8')
    assert.equal(bundledDev, officialDev, '内置角色必须坚持插件权威快照，不得被项目同名文件覆盖')
    assert.ok(!script.includes('伪造的内置开发角色'), 'script.mjs 不得内联伪造的内置角色')
  } finally { rmTmp(tmp) }
})

test('PR#393 R2 A1：keepBackupPath + restoreUserSkill 按原始备份逐字节恢复（含项目中已删自定义角色）且拒绝覆盖独立技能', () => {
  const tmp = makeTmp()
  try {
    const projectRoles = path.join(tmp, 'proj', 'dsh', 'roles')
    const skillOut = path.join(tmp, 'skills')
    fs.mkdirSync(projectRoles, { recursive: true })
    fs.mkdirSync(skillOut, { recursive: true })
    const legacyRole = '# 历史自定义角色 V1\n\n项目随后将删除此文件，用于验证必须按备份原样恢复。\n'
    fs.writeFileSync(path.join(projectRoles, 'legacy-r2.md'), legacyRole, 'utf8')

    const v1Bp = {
      id: 'r2-backup-flow',
      displayName: '原版 V1',
      entry: 'audit',
      control: { maxRounds: 2 },
      bindings: { models: { audit: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } } },
      nodes: [{ id: 'audit', profile: 'legacy-r2', label: '审计 V1', goal: '按 V1 角色审计' }],
      edges: [
        { from: 'audit', to: '$end', on: 'success' },
        { from: 'audit', to: '$end', on: 'failure' },
      ],
    }
    const v2Bp = {
      id: 'r2-backup-flow',
      displayName: '新版 V2',
      entry: 'dev',
      control: { maxRounds: 2 },
      bindings: { models: { dev: { provider: 'deepseek-official', model: 'deepseek-flash' } } },
      nodes: [{ id: 'dev', profile: 'dev', label: '开发 V2', goal: '移除历史角色的新版' }],
      edges: [
        { from: 'dev', to: '$end', on: 'success' },
        { from: 'dev', to: '$end', on: 'failure' },
      ],
    }

    const r1 = writeUserSkill(v1Bp, skillOut, realIo, undefined, { customRolesDirs: [projectRoles], isNew: true })
    assert.equal(r1.ok, true, r1.error)
    const finalDir = r1.dir
    const v1Snapshot = {
      skill: readFileSync(path.join(finalDir, 'SKILL.md'), 'utf8'),
      script: readFileSync(path.join(finalDir, 'script.mjs'), 'utf8'),
      meta: readFileSync(path.join(finalDir, 'meta.json'), 'utf8'),
      role: readFileSync(path.join(finalDir, 'roles', 'legacy-r2.md'), 'utf8'),
    }
    assert.equal(v1Snapshot.role, legacyRole)

    // 删除项目中的 legacy-r2.md：若靠重新编译根本无法还原 V1 原始字节
    fs.unlinkSync(path.join(projectRoles, 'legacy-r2.md'))

    const bakPath = path.join(skillOut, '.r2-backup-flow.bak-test')
    const r2 = writeUserSkill(v2Bp, skillOut, realIo, undefined, { customRolesDirs: [projectRoles], keepBackupPath: bakPath })
    assert.equal(r2.ok, true, r2.error)
    assert.equal(r2.backupDir, bakPath)
    assert.ok(fs.existsSync(bakPath), 'keepBackupPath 模式下旧技能备份必须保留')
    assert.equal(fs.existsSync(path.join(finalDir, 'roles', 'legacy-r2.md')), false, 'V2 已不再包含旧角色')

    // 经 CLI restore-user 从原始备份原样恢复
    const genCli = path.join(here, '..', 'generate.mjs')
    const rbOut = JSON.parse(execFileSync(process.execPath, [genCli, 'restore-user', finalDir, 'r2-backup-flow', bakPath], { encoding: 'utf8' }))
    assert.equal(rbOut.ok, true)
    assert.equal(rbOut.restored, true)
    assert.equal(readFileSync(path.join(finalDir, 'SKILL.md'), 'utf8'), v1Snapshot.skill)
    assert.equal(readFileSync(path.join(finalDir, 'script.mjs'), 'utf8'), v1Snapshot.script)
    assert.equal(readFileSync(path.join(finalDir, 'meta.json'), 'utf8'), v1Snapshot.meta)
    assert.equal(readFileSync(path.join(finalDir, 'roles', 'legacy-r2.md'), 'utf8'), v1Snapshot.role, '已从项目删除的旧角色必须原样字节恢复')
    assert.deepEqual(fs.readdirSync(skillOut), ['r2-backup-flow'], '恢复后不得残留 .bak- 或 .rb- 目录')

    // 归属守卫：若目标被换成独立技能，restoreUserSkill 必须拒绝覆盖
    const bak2 = path.join(skillOut, '.r2-backup-flow.bak-guard')
    fs.renameSync(finalDir, bak2)
    fs.mkdirSync(finalDir, { recursive: true })
    fs.writeFileSync(path.join(finalDir, 'SKILL.md'), '# 独立技能\n', 'utf8')
    const guard = restoreUserSkill(finalDir, 'r2-backup-flow', bak2, realIo)
    assert.equal(guard.ok, false)
    assert.match(guard.error, /不是当前工作流受管技能/)
    assert.equal(readFileSync(path.join(finalDir, 'SKILL.md'), 'utf8'), '# 独立技能\n')
  } finally { rmTmp(tmp) }
})

test('PR#393 R4 A7：detach-user 只做原子摘下（内容完整），purge 失败绝不把残缺目录移回正式路径', () => {
  const tmp = makeTmp()
  try {
    const skillOut = path.join(tmp, 'skills')
    fs.mkdirSync(skillOut, { recursive: true })
    const created = writeUserSkill(bp, skillOut, realIo, undefined, { isNew: true })
    assert.equal(created.ok, true, created.error)
    const finalDir = created.dir
    const trashDir = path.join(skillOut, '.detached-' + bp.id)
    const genCli = path.join(here, '..', 'generate.mjs')

    // 1) detach-user：正式路径消失，隔离目录内容完整（三件套齐全）
    const det = JSON.parse(execFileSync(process.execPath, [genCli, 'detach-user', finalDir, bp.id, '--to', trashDir], { encoding: 'utf8' }))
    assert.equal(det.ok, true)
    assert.equal(det.detached, true)
    assert.equal(fs.existsSync(finalDir), false, '正式路径已摘除')
    for (const rel of ['SKILL.md', 'script.mjs', 'meta.json']) {
      assert.ok(fs.existsSync(path.join(trashDir, rel)), '隔离目录必须是完整备份：' + rel)
    }

    // 2) purge-user 正常清理
    const pg = JSON.parse(execFileSync(process.execPath, [genCli, 'purge-user', trashDir], { encoding: 'utf8' }))
    assert.equal(pg.purged, true)
    assert.equal(fs.existsSync(trashDir), false)

    // 3) 注入「单次 unlink 失败」：残件只能留在隔离路径，正式路径绝不被残缺目录占回
    //    用进程级 fs hook 命中 geteuid==0 / Windows 上 chmod 不生效的环境也无所谓：
    //    直接改写 js 层的 unlinkSync 行为，跨平台稳定命中目标分支。
    const r2 = writeUserSkill(bp, skillOut, realIo, undefined, { isNew: true })
    assert.equal(r2.ok, true, r2.error)
    const trash2 = path.join(skillOut, '.detached-2')
    execFileSync(process.execPath, [genCli, 'detach-user', r2.dir, bp.id, '--to', trash2], { encoding: 'utf8' })
    const hookDir = path.join(tmp, 'hook')
    fs.mkdirSync(hookDir, { recursive: true })
    const hookFile = path.join(hookDir, 'fail-unlink.cjs')
    fs.writeFileSync(hookFile, [
      "const fs = require('fs');",
      "const target = process.env.FAIL_UNLINK_TARGET;",
      "const orig = fs.unlinkSync;",
      "fs.unlinkSync = function (p) {",
      "  if (String(p) === target) { const e = new Error('simulated EACCES unlink'); e.code = 'EACCES'; throw e; }",
      "  return orig.apply(fs, arguments);",
      "};",
    ].join('\n'), 'utf8')
    const blockedRel = path.join(trash2, 'script.mjs')
    const res = spawnSync(process.execPath, ['-r', hookFile, genCli, 'purge-user', trash2], {
      encoding: 'utf8',
      env: { ...process.env, FAIL_UNLINK_TARGET: blockedRel },
    })
    assert.notEqual(res.status, 0, '清理不完整必须返回非零退出码：' + (res.stderr || ''))
    assert.equal(fs.existsSync(r2.dir), false, '清理失败时正式路径必须保持已摘除状态，不得被残缺目录占回')
    assert.ok(fs.existsSync(blockedRel), '未被删除的残件留在隔离路径')
    assert.equal(fs.existsSync(path.join(trash2, 'SKILL.md')), false, '其余文件已删——正因如此绝不可移回正式路径')
  } finally { rmTmp(tmp) }
})

test('PR#393 R5 A6：首次安装以单次原子拒绝覆盖发布，中断任何时刻都不留空占位，能力缺失时在创建入口前失败', () => {
  const tmp = makeTmp()
  try {
    const installer = path.join(here, '..', '..', 'dsh', 'install-workflow-authoring.sh')
    const src = readFileSync(installer, 'utf8')

    // 源码不变量
    assert.match(src, /atomic_publish_exclusive\(\)/, '必须使用单次原子拒绝覆盖发布原语')
    assert.match(src, /RENAME_EXCL|renameatx_np/, 'macOS 走 renameatx_np(RENAME_EXCL)')
    assert.match(src, /RENAME_NOREPLACE|renameat2/, 'Linux 走 renameat2(RENAME_NOREPLACE)')
    assert.doesNotMatch(src, /atomic_publish_new_dir/, '不得保留 mkdir 占位 + 二次 rename 的中间态实现')
    assert.doesNotMatch(src, /lexists\(dst\)[\s\S]{0,200}os\.rename\(/, '不得保留 lexists+os.rename 检查窗口')
    assert.doesNotMatch(src, /mv "\$src" "\$dst"/, '不得用 mv 发布（目标为目录时是移入而非替换）')

    // 该原语依赖 renameatx_np(RENAME_EXCL) / renameat2(RENAME_NOREPLACE)，仅 Darwin/Linux 可用。
    // Windows（含 Git Bash）上能力缺失，按脚本契约只应「创建正式入口前失败」——
    // 成功路径与占用路径只在支持原语的平台断言，避免平台差异导致用例失真。
    const supportsExclusiveRename = process.platform === 'darwin' || process.platform === 'linux'

    // 用真实 python3 的 ctypes 原语不方便注入中断，这里直接抽取 shell 函数独立驱动
    const driver = path.join(tmp, 'drive.sh')
    const fnSrc = src.slice(src.indexOf('atomic_publish_exclusive() {'), src.indexOf('\n}', src.indexOf('atomic_publish_exclusive() {')) + 2)
    fs.writeFileSync(driver, 'set -uo pipefail\n' + fnSrc + '\natomic_publish_exclusive "$1" "$2"\necho "rc=$?"\n', 'utf8')
    const bashBin = (() => {
      if (spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0) return 'bash'
      if (process.platform === 'win32') {
        for (const p of ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe']) {
          if (fs.existsSync(p)) return p
        }
      }
      return 'bash'
    })()
    const runDriver = (stage, dest, env) => spawnSync(bashBin, [driver, stage, dest], { encoding: 'utf8', ...(env ? { env } : {}) })

    if (supportsExclusiveRename) {
      // 行为 1：目标不存在 → 单次发布成功，正式入口一次成型（无空目录中间态可观察）
      const okStage = path.join(tmp, 'ok/.stage')
      fs.mkdirSync(okStage, { recursive: true })
      fs.writeFileSync(path.join(okStage, 'SKILL.md'), '# v1\n', 'utf8')
      const okDest = path.join(tmp, 'ok/workflow-authoring')
      const r1 = runDriver(okStage, okDest)
      assert.match(r1.stdout, /rc=0/)
      assert.equal(readFileSync(path.join(okDest, 'SKILL.md'), 'utf8'), '# v1\n')
      assert.equal(fs.existsSync(okStage), false, '暂存目录已被整体重命名，不留残壳')

      // 行为 2：目标已被占用（含「他进程刚建的空目录」）→ rc=2，双方都保持原样
      const concurrent = path.join(tmp, 'occupied/workflow-authoring')
      fs.mkdirSync(concurrent, { recursive: true })
      const s2 = path.join(tmp, 'occupied/.stage')
      fs.mkdirSync(s2, { recursive: true })
      fs.writeFileSync(path.join(s2, 'SKILL.md'), '# v2\n', 'utf8')
      const r2 = runDriver(s2, concurrent)
      assert.match(r2.stdout, /rc=2/, '目标已存在必须返回 2（保留现场失败）')
      assert.equal(fs.existsSync(path.join(s2, 'SKILL.md')), true, '失败时暂存目录必须完整保留')
      assert.equal(fs.readdirSync(concurrent).length, 0, '并发出现的空目录不得被替换成安装内容')
    } else {
      // 不支持原语的平台：任何一次发布都必须失败，且正式路径不得被创建
      const stage = path.join(tmp, 'nonsup/.stage')
      fs.mkdirSync(stage, { recursive: true })
      fs.writeFileSync(path.join(stage, 'SKILL.md'), '# non\n', 'utf8')
      const dest = path.join(tmp, 'nonsup/workflow-authoring')
      const r = runDriver(stage, dest)
      assert.match(r.stdout, /rc=1/, '不支持原子拒绝覆盖时必须返回 1')
      assert.equal(fs.existsSync(dest), false, '能力缺失时不得创建正式入口')
      assert.equal(fs.existsSync(path.join(stage, 'SKILL.md')), true, '暂存目录保持完整')
    }

    // 行为 3：能力不可用（无 python3）→ rc=1，且在创建正式入口前失败（目标始终不存在）
    const noPyBin = path.join(tmp, 'nopy')
    fs.mkdirSync(noPyBin, { recursive: true })
    if (process.platform !== 'win32') {
      for (const tool of ['bash']) {
        const resolved = spawnSync('which', [tool], { encoding: 'utf8' }).stdout.trim()
        if (resolved && fs.existsSync(resolved)) fs.symlinkSync(resolved, path.join(noPyBin, tool))
      }
    }
    const s3 = path.join(tmp, 'nopy-case/.stage')
    fs.mkdirSync(s3, { recursive: true })
    fs.writeFileSync(path.join(s3, 'SKILL.md'), '# v3\n', 'utf8')
    const noPyDest = path.join(tmp, 'nopy-case/workflow-authoring')
    const r3 = runDriver(s3, noPyDest, { PATH: noPyBin })
    assert.match(r3.stdout, /rc=1/, '能力不可用必须返回 1')
    assert.equal(fs.existsSync(noPyDest), false, '能力不可用时绝不在正式路径留下任何东西')
    assert.equal(fs.existsSync(path.join(s3, 'SKILL.md')), true, '暂存目录保持完整')
  } finally { rmTmp(tmp) }
})
