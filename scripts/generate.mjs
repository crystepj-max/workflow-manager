// 生成器（T-IMP-04，契约见 docs/design/blueprint-schema.md §4 与 v1-task-plan T-IMP-04）
// 纯函数：generateAll(templatesDir) → { files: Map<relpath, content>, report }
// CLI：node scripts/generate.mjs [templatesDir] → 写 .generated/<id>/，重生成幂等比对
// 来源：T-02 原型 .scratch/generator-prototype 提升（单编译器 + 增强编译选项）。

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
// 统一校验内核（候选二 T-IMP-13，CJS 单文件——引擎 import / 宿主 vm eval 双形态）
import validatorCore from './validate-core.cjs';
// Blueprint ↔ VWF DSL 投影内核（候选一）：生成器与 Host 共用同一份字段契约。
import projectionCore from './projection-core.cjs';
// 角色库内核（候选二深化）：内置角色清单唯一事实源 = dsh/roles/builtin-roles.json；
// 正文安全读取与「被引用角色文件打包」共享内核实现（含用户自定义角色）。
import roleLibrary from './role-library.cjs';
import { createRequire } from 'node:module';
import exploreCoverageCore from './explore-coverage.cjs';
import { runtimeHelpersSource } from './human-completion.mjs';

const nodeRequire = createRequire(import.meta.url);

const { buildSnapshot, readRoleFileSafe, collectReferencedRoleFiles } = roleLibrary;
const { projectToVwf } = projectionCore;

const { validateBlueprint, compileInputSizeViolation, COND_RE, HUMAN_DECISION_ID, HD_CONTROL_RESULTS, HD_PACKAGE_REQUIRED, HD_UNKNOWN, HD_EVENT_RECORD_KIND, HD_EVENT_TRIGGER, effectiveHeteroMode, RETRY_POLICY_DEFAULTS, RETRY_POLICY_LIMITS, validateRetryPolicy } = validatorCore;
const { mechanicalNodeError } = validatorCore;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATE_RECOVERY_CORE_PATH = path.join(__dirname, 'state-recovery-core.cjs');

// LOC-044：编译期内联 state-recovery-core 函数体（自包含脚本，禁止手写副本）
function stateRecoveryCoreSourceLines() {
  let src = fs.readFileSync(STATE_RECOVERY_CORE_PATH, 'utf8');
  src = src.replace(/^'use strict'\s*\n/, '');
  src = src.replace(/\nmodule\.exports\s*=\s*\{[\s\S]*\}\s*;?\s*$/, '');
  // 去掉注释行：内联进沙箱脚本后不得含 require/process 等字样（generate.test 白名单门禁）
  return src.trim().split('\n').filter((line) => !/^\s*\/\//.test(line));
}
const DEFAULT_TPL_DIR = path.join(__dirname, '..', 'templates');
const DEFAULT_OUT_DIR = path.join(__dirname, '..', '.generated');
const DEFAULT_MANIFEST_PATH = path.join(__dirname, '..', 'dsh', 'roles', 'builtin-roles.json');

// ---------- 内置角色清单（单一事实源 = dsh/roles/builtin-roles.json）----------
// 生成脚本需区分「内置角色」与「自定义角色」：内置角色只读、以打包快照为准（Codex
// PR#124 第四轮 P1，评论 3889756922），自定义角色以工作区 dsh/roles 为准。清单读
// manifest 并强校验（schema/顺序不变量/兼容角色不得与内置冲突），解析失败 loud-fail，
// 禁止静默退化成全部走工作区。不再反向解析 host.js 源码（旧 regex 缝已拆）。
export function loadBuiltinRoleIds(manifestPath = DEFAULT_MANIFEST_PATH) {
  try {
    // 统一走 RoleLibrary 的同步构建投影：保持 compileBlueprint 同步，避免第二套
    // manifest 解析/校验实现。buildSnapshot 同时验证 12 个角色正文可读取性投影。
    return buildSnapshot({ manifestPath, rolesDir: DEFAULT_ROLES_DIR, io: fs }).builtinIds;
  } catch (e) {
    const message = String((e && e.message) || e)
    if (message.includes('内置角色清单解析失败')) throw e
    throw new Error('内置角色清单解析失败：' + message)
  }
}
let _builtinRoleIdsCache = null;
function builtinRoleIdsCached() {
  if (!_builtinRoleIdsCache) _builtinRoleIdsCache = loadBuiltinRoleIds();
  return _builtinRoleIdsCache;
}

// ---------- 内置角色正文（#129 遗留项 2：临时/未保存图编译自包含） ----------
// 把内置角色 .md 正文内联进编译脚本（ROLE_DEFS）：agent 无需依赖工作区 dsh/roles 或
// 打包角色包即可拿到角色定义；stale 产物缺 ROLE_DEFS 时 roleRef 安全回退到读文件路径。
// 仅收录内置角色（ids 即内置清单）；角色文件缺失/非法 id 时跳过，保留读路径回退。
// rolesDir 默认 <repo>/dsh/roles（与 collectBuiltinRoles 同源，编译期内联 = 打包快照）。
// 角色文件安全读取（readRoleFileSafe 共享自 role-library.cjs，Codex PR#124 第四轮 P1，
// 评论 3889756923）：标识只允许中英文/数字/下划线/短横线，且解析后路径必须仍在角色源
// 目录内（路径穿越防护）；文件缺失/非法返回 null。
export function loadBuiltinRoleDefs(ids, rolesDir = DEFAULT_ROLES_DIR, io = fs) {
  const out = {};
  for (const id of ids) {
    const content = readRoleFileSafe(rolesDir, id, io);
    if (content != null) out[id] = content;
  }
  return out;
}

// ---------- FIX-226：被引用角色正文的编译期内联（内置 + 自定义同权）----------
// 决策 3=A：本图实际引用到的**全部**角色在编译期内联进 ROLE_DEFS，运行期不再依赖工作区
// 文件。自定义角色（builtin:false）此前只把路径写进快照、运行期按
// 「工作区优先」读文件，等待期间改 dsh/roles/<id>.md 就会让已存在的运行中途换规矩——冻结
// 形同不存在。本切片撤销当年「编辑工作区角色种子即对 bundled run 生效」的兼容取舍。
//
// 尺寸闸门（§9.3/§9.4/§11）：内联后编译产物超过上限则拒绝内联**自定义**角色并显式降级
// （快照记 inlined:false + 控制事件），绝不静默截断脚本。上限口径 = 宿主编译通道捕获上限
// 1MB（host.js GENERATOR compile maxBytes）留出 JSON 外壳（script + meta + 包装）余量；
// 现有生成物 133–151KB、全部角色正文合计 64KB，正常路径距闸门很远。
export const INLINE_ROLE_DEFS_OUTPUT_LIMIT_BYTES = 960 * 1024;

// 被引用自定义角色（不在内置清单内的 profile）正文装配：读不到时跳过（诚实降级为读文件
// 路径，由调用方在角色元信息里记 inlined:false + reason），不抛错、不影响编译。
export function loadReferencedCustomRoleDefs(profiles, builtinRoleIds, rolesDir = DEFAULT_ROLES_DIR, io = fs) {
  const builtin = new Set(builtinRoleIds);
  const out = {};
  for (const id of profiles) {
    if (builtin.has(id)) continue;
    const content = readRoleFileSafe(rolesDir, id, io);
    if (content != null) out[id] = content;
  }
  return out;
}

// 角色内容摘要（§6.2/§9.2）：与内联正文同源计算，回答「本 Run 用的是哪一版角色」。
export function roleContentDigest(content) {
  return createHash('sha256').update(String(content), 'utf8').digest('hex');
}

// ---------- vwf 侧投影（候选一：兼容保留既有 named export） ----------
export { projectToVwf };

// ---------- route 折叠识别（契约 §4.2） ----------
// COND_RE 单一来源 = 校验内核（候选二）；生成脚本内嵌正则与其一致性由测试断言

function foldableNodes(bp) {
  const folds = {};
  bp.nodes.forEach((n) => {
    if (n.mechanical) return;
    const out = bp.edges.filter((e) => e.from === n.id && e.on === 'success');
    if (out.length !== 2 || !out.every((e) => e.when)) return;
    const parsed = out.map((e) => { const m = COND_RE.exec(e.when); return m ? { to: e.to, path: m[1], value: m[3] } : null; });
    if (!parsed[0] || !parsed[1] || parsed[0].path !== parsed[1].path || parsed[0].value === parsed[1].value) return;
    const boolPair = [parsed[0].value, parsed[1].value].slice().sort().join(',');
    if (boolPair !== 'false,true') return;
    // 折叠转发源（运行时排练厅 T1 暴露的 bug 修复）：优先取「输出 schema 声明了
    // when 路径」的节点（上游判定者，如模板中 need_integration_test 产自 dispatch），
    // 兜底取 success 入边来源（值直接产自前驱的场景，如 F8 折叠测试）。
    // 旧实现固定取入边来源：模板中入边来源是 dev，dev 结果无 need_integration_test，
    // 折叠永远走 false 分支（跳过测试环节）——与契约「严格转发上游判定」相悖。
    const declaring = bp.nodes.find((x) => x !== n && x.output && x.output.schema
      && x.output.schema.properties && x.output.schema.properties[parsed[0].path] !== undefined);
    const src = bp.edges.find((e) => e.to === n.id && e.on === 'success');
    folds[n.id] = {
      from: declaring ? declaring.id : (src ? src.from : null),
      path: parsed[0].path,
      trueTo: parsed[0].value === 'true' ? parsed[0].to : parsed[1].to,
      falseTo: parsed[0].value === 'true' ? parsed[1].to : parsed[0].to,
    };
  });
  return folds;
}

// ---------- LOC-030 统一受阻/完成生命周期：显式终止描述 ----------
// 每条 outcome → $end 边生成 termination={business_outcome,lifecycle,reason_code,
// resumable,resume_node,completion_type?}：技术执行段结束不再自动等于业务完成。
// 语义派生口径（模板无需逐边声明）：
// - BLOCKED（环境/资料/权限暂缺）→ BLOCKED 生命周期，可恢复（resume_node=触发节点）
// - NEED_REDEFINE → 基线需重定义，不可原样恢复（保留旧 Run，重定义后派生新 Run）
// - INSUFFICIENT（探索证据不足）→ 受控完成，completion_type 显式标注证据不足
// - 其余 outcome → COMPLETED（完成映射有效性由宿主按 value.completion 二次校验）
function terminationDescriptors(bp) {
  const table = {};
  (bp.edges || []).forEach((e) => {
    if (!e || e.to !== '$end') return
    const outcome = e.outcome
    if (outcome === undefined || outcome === null || outcome === '') return
    const from = e.from
    if (!from || from === HUMAN_DECISION_ID) return
    let t
    if (outcome === 'NEED_REDEFINE') {
      t = { business_outcome: 'NEED_REDEFINE', lifecycle: 'BLOCKED', reason_code: 'NEEDS_REDEFINE', resumable: false, resume_node: from }
    } else if (outcome === 'BLOCKED') {
      t = { business_outcome: 'BLOCKED', lifecycle: 'BLOCKED', reason_code: 'BUSINESS_BLOCKED', resumable: true, resume_node: from }
    } else if (outcome === 'INSUFFICIENT') {
      t = { business_outcome: 'INSUFFICIENT', lifecycle: 'COMPLETED', reason_code: 'COMPLETED', resumable: false, resume_node: from, completion_type: 'INSUFFICIENT' }
    } else {
      t = { business_outcome: String(outcome), lifecycle: 'COMPLETED', reason_code: 'COMPLETED', resumable: false, resume_node: from }
    }
    (table[from] = table[from] || {})[String(outcome)] = t
  })
  return table
}

// ---------- DSH 侧编译（契约 §4.2/§4.3，移植 host.js compileDsl + 增强） ----------
// 统一编译器（候选一 T-IMP-12）：DSH 与 vwf 双入口的唯一翻译员。
// 宿主侧 compileDsl 经管道消费本函数产物：一律现编译优先（与引擎契约同源），
// 磁盘预编译产物仅在无子进程环境整体回落（UAT-80 实证过期产物与引擎不兼容）。
// ---------- LOC-027 评价基线冻结契约（可选声明） ----------
// 蓝图可声明 evaluationBaseline = { artifact, digestField, producerNode }：编译产物将携带
// 基线状态机——producer 节点业务放行（非 $end 出边）时版本递增、构建活动基线引用
// （run_id/version/artifact_path/algorithm/digest/supersedes）并输出 [eb-freeze] 冻结请求行
//（宿主据此读取原始字节计算 SHA-256 并保存不可变副本）；消费节点若声明的摘要字段与活动
// 基线不一致，结果在入档前被拒绝（走 technical 边重试或 TECHNICAL_FAILURE），A/B 漂移
// 因此无法走完流程。未声明蓝图的编译产物零改动。
function evaluationBaselineDecl(bp) {
  const raw = bp.evaluationBaseline
  if (raw === undefined) return null
  const bad = (m) => { throw new Error('evaluationBaseline 声明非法：' + m) }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) bad('必须是对象 { artifact, digestField, producerNode }')
  const { artifact, digestField, producerNode } = raw
  if (typeof artifact !== 'string' || !artifact.trim()) bad('artifact 必填（评价契约文件名）')
  if (typeof digestField !== 'string' || !digestField.trim()) bad('digestField 必填（节点结果中的摘要字段名）')
  if (typeof producerNode !== 'string' || !producerNode.trim()) bad('producerNode 必填（冻结评价基线的节点 id）')
  if (!(bp.nodes || []).some((n) => n && n.id === producerNode)) bad('producerNode 指向不存在的节点：' + producerNode)
  return { artifact: artifact, digestField: digestField, producer: producerNode }
}

let _schemaProtocolEmbedCache = null
function schemaProtocolRuntimeSource() {
  if (!_schemaProtocolEmbedCache) {
    const raw = fs.readFileSync(path.join(__dirname, 'schema-protocol-core.cjs'), 'utf8')
    _schemaProtocolEmbedCache = raw.replace(/module\.exports[\s\S]*$/, '').trim()
  }
  return _schemaProtocolEmbedCache
}

function buildSchemaProtocolEmbedLines(bp) {
  const body = schemaProtocolRuntimeSource()
  return [
    'const __SP__ = (function(){',
    ...body.split('\n').map((line) => '  ' + line),
    '  return { validateInstanceSimple, instanceValid, legacyInstanceValid, resolveProtocol, checkProtocolGate, buildRuntimeEnvelope, freezeProtocolSnapshot, PROTOCOL_VERSION };',
    '})();',
    'const __BP_PROTOCOL__ = ' + JSON.stringify(bp.protocol || null),
    'const __SCRIPT_DIGEST__ = __digest({ id: ' + JSON.stringify(bp.id) + ', protocol: __BP_PROTOCOL__ })',
    'function schemaInstanceMode() { return (PROTOCOL_SNAPSHOT && PROTOCOL_SNAPSHOT.mode === \'legacy-unversioned\') ? \'legacy\' : \'1.0\' }',
    'function validateNodeInstance(stage, value) {',
    '  const sch = BYID[stage] && BYID[stage].output && BYID[stage].output.schema',
    '  if (!sch) return null',
    '  const mode = schemaInstanceMode()',
    '  const ok = mode === \'legacy\' ? __SP__.legacyInstanceValid(sch, value) : __SP__.instanceValid(sch, value, mode)',
    '  if (ok) return null',
    '  const errs = __SP__.validateInstanceSimple(sch, value, mode)',
    '  return errs.length ? errs[0] : \'schema 校验失败\'',
    '}',
    'function schemaGateBeforeAgent(stage) {',
    '  const snap = PROTOCOL_SNAPSHOT || {}',
    '  const decl = snap.mode === \'legacy-unversioned\' ? null : { version: snap.protocol_version, required_capabilities: snap.required_capabilities || [] }',
    '  const gate = __SP__.checkProtocolGate(__SP__.resolveProtocol({ protocol: decl }))',
    '  if (gate.length) return gate[0].message',
    '  return null',
    '}',
  ]
}

export function compileBlueprint(bp, opts = {}) {
  // 编译输入尺寸闸门（#131）：CLI compile 不做蓝图校验，vwf.script / wf_run 的临时图
  // 直达此处——主闸必须在编译器入口，保证任何进入编译的文档响应必小于通道上限。
  // 限额与计量同源自 validate-core（单点定义，防两闸口径漂移）。
  const sizeViolation = compileInputSizeViolation(bp);
  if (sizeViolation) throw new Error('工作流文档过大：' + sizeViolation.message);
  for (const node of bp.nodes) {
    const error = mechanicalNodeError(node);
    if (error) throw new Error('节点 ' + node.id + '：' + error);
  }
  const mechanicalNodes = new Set(bp.nodes.filter(n => n.mechanical).map(n => n.id));
  const maxRounds = (bp.control && bp.control.maxRounds) || 9;
  // LOC-031 技术预算策略：蓝图 control.retryPolicy 显式声明逐键覆盖 V1 建议基线，
  // 编译期固化为脚本内默认值（运行起始快照的一部分）。CLI compile 不跑蓝图校验，
  // 这里 loud-fail：非法策略直接拒绝编译，不静默回退默认值。
  const rpDeclared = (bp.control && bp.control.retryPolicy) || {};
  const rpErrors = validateRetryPolicy(rpDeclared);
  if (rpErrors.length) throw new Error('retryPolicy 非法：' + rpErrors.map((e) => e.at + ' ' + e.message).join('；'));
  const retryPolicy = Object.assign({}, RETRY_POLICY_DEFAULTS, rpDeclared);
  const models = Object.fromEntries(Object.entries(bp.bindings?.models || {}).filter(([id]) => !mechanicalNodes.has(id)));
  // LOC-027：评价基线声明解析（声明非法时 loud-fail，不静默降级）
  const ebDecl = evaluationBaselineDecl(bp);
  const folds = foldableNodes(bp);
  // LOC-021 异源档位三态：运行时日志与校验内核共用同一归一口径（关档不注入日志）；
  // 识别口径统一为「按节点 id 或 profile」（诊断模板开发节点 id=fix、profile=dev，不再被漏判）。
  const heteroMode = effectiveHeteroMode(bp.heteroCheck);
  const heteroDev = bp.nodes.find((n) => n && (n.id === 'dev' || n.profile === 'dev'));
  const heteroReview = bp.nodes.find((n) => n && (n.id === 'review' || n.profile === 'review'));
  const hetero = heteroMode !== 'off' && heteroDev && heteroReview && models[heteroDev.id] && models[heteroReview.id];
  const autoReschedule = bp.onMaxRounds === 'auto-reschedule';
  // LOC-030：M2 受阻开关（仅声明 control.maxRoundsExhausted='BLOCKED' 的模板生效，
  // 当前即建设模板）：自动返工额度耗尽不再挂人工决策，而是 BLOCKED（可恢复受阻）并释放并发
  const maxRoundsExhaustedBlocked = !!(bp.control && bp.control.maxRoundsExhausted === 'BLOCKED');
  // LOC-036（wf-explore）：额度耗尽仍 NEEDS_RESEARCH → 保留原裁决并收口 INSUFFICIENT
  const maxRoundsExhaustedInsufficient = !!(bp.control && bp.control.maxRoundsExhausted === 'INSUFFICIENT');
  const hasExploreCoverage = bp.id === 'wf-explore';
  const exploreCoverageRuntime = hasExploreCoverage ? exploreCoverageCore.runtimeSource() : '';
  const terminations = terminationDescriptors(bp);
  // LOC-025 裁决一致性：仅声明了 output.consistency 的蓝图才注入路由前契约校验。
  const hasConsistencyDecl = Array.isArray(bp.nodes) && bp.nodes.some((n) => n && n.output && n.output.consistency);
  // LOC-032（WR-012）：仅含收口节点的蓝图才注入恢复/重试防重规则（外部交付动作防重复）。
  const hasCloseoutNode = Array.isArray(bp.nodes) && bp.nodes.some((n) => n && n.profile === 'closeout');
  // 内置角色清单：opts 注入优先（测试用），否则读 manifest 并缓存
  const builtinRoleIds = opts.builtinRoleIds || builtinRoleIdsCached();
  // 内置角色正文（#129 遗留项 2）：临时/未保存图编译自包含——正文内联进 ROLE_DEFS。
  // 只内联蓝图实际引用到的内置角色（Codex PR#130 P1，评论 3900290054）：全部 12 个
  // 内联会让最小临时图编译产物 >65KB，超过宿主 runNode stdout maxBytes:64*1024 捕获
  // 上限（host.js:137），JSON.parse 前被截断/拒绝，vwf.script / wf_run 临时图崩溃。
  const referencedProfiles = new Set((bp.nodes || []).map((n) => n && n.profile).filter(Boolean))
  // 角色源目录：opts.rolesDir 可注入（测试用），内置与自定义角色共用同一目录口径。
  // A5：普通项目就地创建的自定义角色位于会话项目 dsh/roles/（customRolesDir），
  // 与插件权威内置快照（builtinRolesDir / DEFAULT_ROLES_DIR）分离解析，互不覆盖。
  const builtinRolesDir = opts.builtinRolesDir || opts.rolesDir || DEFAULT_ROLES_DIR;
  const customRolesDirs = Array.isArray(opts.customRolesDirs) && opts.customRolesDirs.length
    ? opts.customRolesDirs.filter(Boolean)
    : [opts.customRolesDir || opts.rolesDir || DEFAULT_ROLES_DIR];
  const allDefs = opts.builtinRoleDefs || loadBuiltinRoleDefs(builtinRoleIds, builtinRolesDir);
  const builtinRoleDefs = {};
  for (const id of Object.keys(allDefs)) if (referencedProfiles.has(id)) builtinRoleDefs[id] = allDefs[id];
  // FIX-226（决策 3=A）：自定义角色正文与内置角色同源同机制一并内联——运行期不再读工作区
  // 文件，等待期间改 dsh/roles/<id>.md 对已存在的运行不再生效。读不到/超尺寸闸门时降级。
  const customRoleDefs = {};
  for (const dir of [...customRolesDirs, builtinRolesDir]) {
    if (!dir) continue;
    const found = loadReferencedCustomRoleDefs(referencedProfiles, builtinRoleIds, dir);
    for (const id of Object.keys(found)) if (!(id in customRoleDefs)) customRoleDefs[id] = found[id];
  }
  const inlineRoleDefs = Object.assign({}, builtinRoleDefs, customRoleDefs);

  const lines = [
    'const __VWF_WS_DEFAULTS__ = {}',
    'const A = Object.assign({}, __VWF_WS_DEFAULTS__, args || {})',
    'const TASK = A.taskId || \'task\'',
    'const RUNDIR = A.runDir || (\'.agent-runs/\' + TASK)',
    'const WORK = \'dev2/\' + TASK',
    'const MAX_ROUNDS = ' + maxRounds,
    ...(ebDecl ? ['const EB = ' + JSON.stringify(ebDecl)] : []),
    'const ITEM_CAP = 4096',
    'const AGENT_CAP = 1000',
    // LOC-031 技术预算：V1 建议基线经蓝图 control.retryPolicy 编译期固化（默认值同源
    // validate-core RETRY_POLICY_DEFAULTS）；运行期边界见下方 RETRY_POLICY 装配。
    'const RETRY_POLICY_LIMITS = ' + JSON.stringify(RETRY_POLICY_LIMITS),
    'const RETRY_POLICY_BASE = ' + JSON.stringify(retryPolicy),
    // #93: workspace 现场注入——宿主 allocateWorkspace 后传入，脚本优先使用
    'const WS = A.workspace_path || null',
    'const SOURCE = A.source_path || null',
    'const RECORDS = A.records_path || null',
    'const WORK_BRANCH = A.work_branch || WORK',
    'const SOURCE_REVISION = A.source_revision || null',
    // LOC-013：宿主经 args.workspace_mode 注入 #93 隔离模式（ISOLATED_READ 时 source 只读）
    'const WS_MODE = A.workspace_mode || null',
    // LOC-041：宿主探测的节点隔离保证（enforced | unavailable）
    'const ISOLATION_GUARANTEE = A.isolation_guarantee || \'unavailable\'',
    'const NODES = ' + JSON.stringify(bp.nodes),
    ...(bp.protocol?.artifact_handoff === 'wf-explore/1' ? ['const EXPLORE_HANDOFF = true'] : []),
    'const EDGES = ' + JSON.stringify(bp.edges),
    // #79：续跑快照修订仅允许更换 Provider/Model——宿主经 args.model_overrides 注入
    // （节点id → {provider,model}，$default 只作用于未显式覆盖的绑定节点），合并进
    // MODELS；合并语义与宿主 appendSnapshotRevision 一致（显式覆盖优先）。
    'const MODELS = (function () {',
    '  const M = ' + JSON.stringify(models),
    '  const ov = (A.model_overrides && typeof A.model_overrides === \'object\' && !Array.isArray(A.model_overrides)) ? A.model_overrides : {}',
    '  const def = (ov[\'$default\'] && typeof ov[\'$default\'] === \'object\') ? ov[\'$default\'] : null',
    '  for (const k of Object.keys(M)) {',
    '    const o = (ov[k] && typeof ov[k] === \'object\') ? ov[k] : def',
    '    if (!o) continue',
    '    const cur = M[k] || {}',
    '    M[k] = {',
    '      provider: (o.provider !== undefined && o.provider !== \'\') ? String(o.provider) : String(cur.provider || \'default\'),',
    '      model: (o.model !== undefined && o.model !== \'\') ? String(o.model) : String(cur.model || \'default\'),',
    '    }',
    '  }',
    '  return M',
    '})()',
    // 运行期装配（生成产物内注释已压缩体积；语义注释保留在本源码）：
    //  1) 续跑带冻结快照（A.technical_budget.policy）→ 原样采用，恢复不放宽不清零；
    //  2) 否则默认值 + retry_policy_overrides 显式调整时间上限（边界校验，非法键报错）；
    //     次数/无进展额度不在启动时放开，唯一扩容路径 = technical_budget_grant（增量+原因）。
    'let RETRY_POLICY = RETRY_POLICY_BASE',
    'const TB0P = (A.technical_budget && typeof A.technical_budget === \'object\') ? (A.technical_budget.policy || A.technical_budget.p) : null',
    'if (TB0P && typeof TB0P === \'object\') { RETRY_POLICY = TB0P }',
    'else if (A.retry_policy_overrides !== undefined && A.retry_policy_overrides !== null) {',
    '  const RPOV = A.retry_policy_overrides',
    '  if (typeof RPOV !== \'object\' || Array.isArray(RPOV)) return { status: \'ERROR\', detail: \'retry_policy_overrides 须为对象\' }',
    '  for (const k of Object.keys(RPOV)) {',
    '    if (k !== \'attempt_timeout_ms\' && k !== \'run_auto_time_ms\') return { status: \'ERROR\', detail: \'retry_policy_overrides.\' + k + \' 非法：仅允许 attempt_timeout_ms / run_auto_time_ms\' }',
    '    const v = Number(RPOV[k])',
    '    if (!Number.isInteger(v) || v < RETRY_POLICY_LIMITS.ms_min || v > RETRY_POLICY_LIMITS.ms_max) return { status: \'ERROR\', detail: \'retry_policy_overrides.\' + k + \' 须为 \' + RETRY_POLICY_LIMITS.ms_min + \'-\' + RETRY_POLICY_LIMITS.ms_max + \' 整数毫秒\' }',
    '    RETRY_POLICY[k] = v',
    '  }',
    '}',
    'log(\'[technical-budget] \' + JSON.stringify(RETRY_POLICY))',
    // 可注入时钟（规格 §9）：测试经 args.clock_now / args.clock_sleep 注入虚拟时钟；
    // 真实运行回落 Date.now。引擎脚本沙箱禁用定时器（生成器全局白名单测试锁定），
    // 默认退避等待退化为 0 延迟——等待档位与消耗照常记录，快照标注 backoff_wait。
    'const CLOCK_NOW = (typeof A.clock_now === \'function\') ? A.clock_now : function () { return Date.now() }',
    'const SLEEP_INJECTED = typeof A.clock_sleep === \'function\'',
    'const CLOCK_SLEEP = SLEEP_INJECTED ? A.clock_sleep : function () { return Promise.resolve() }',
    'function __digest(v) {',
    '  const s = JSON.stringify(v)',
    '  let h = 5381',
    '  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0',
    '  return (h >>> 0).toString(36)',
    '}',
    // #93 兼容垫片（R6 复核保留，防御性）：部分引擎版本的 agent() 选项白名单不含
    // cwd（UNSUPPORTED_OPTION）。带 cwd 被拒时自动去 cwd 重试：新引擎退化为会话
    // 默认 cwd（文件访问仍走 vwf.workspace.* 显式路径），旧引擎照常获得 cwd。
    'async function runAgent(prompt, opts) {',
    '  try { return await agent(prompt, opts) } catch (e) {',
    '    if (opts && opts.cwd && /UNSUPPORTED_OPTION|not recognized/i.test(String((e && e.message) || e))) {',
    '      const rest = Object.assign({}, opts); delete rest.cwd;',
    '      return await agent(prompt, rest);',
    '    }',
    '    throw e;',
    '  }',
    '}',
    'const FOLDS = ' + JSON.stringify(folds),
    // LOC-030：显式终止描述表（节点 → outcome → termination）与 M2 受阻开关。
    // 技术执行段结束 ≠ 业务完成：BLOCKED 非终态可恢复；完成必须带有效完成映射。
    'const TERMINATIONS = ' + JSON.stringify(terminations),
    'const MAX_ROUNDS_EXHAUSTED_BLOCKED = ' + (maxRoundsExhaustedBlocked ? 'true' : 'false'),
    'const MAX_ROUNDS_EXHAUSTED_INSUFFICIENT = ' + (maxRoundsExhaustedInsufficient ? 'true' : 'false'),
    'const EXPLORE_COVERAGE = ' + (hasExploreCoverage ? 'true' : 'false'),
    ...(hasExploreCoverage && exploreCoverageRuntime ? exploreCoverageRuntime.split('\n') : []),
    // 内置角色清单（单一事实源 = dsh/roles/builtin-roles.json）：roleRef 据此决定内置/自定义读取优先级
    'const BUILTIN_ROLE_IDS = ' + JSON.stringify(builtinRoleIds),
    // 内置角色正文（#129 遗留项 2）：编译期内联，临时编译自包含；缺失时 roleRef 走读路径回退
    'const ROLE_DEFS = ' + JSON.stringify(inlineRoleDefs),
    'const BYID = {}',
    'for (const n of NODES) BYID[n.id] = n',
    ...buildSchemaProtocolEmbedLines(bp),
    // LOC-044：状态/恢复纯逻辑内核（state-recovery-core.cjs 编译期内联）
    ...stateRecoveryCoreSourceLines(),
    // #80 暂停/中断恢复现场：每个节点完成路由后输出检查点行（current/results/history 全量）。
    // 引擎取消后脚本返回值被强制丢弃（value=null），宿主据此行重建 resume 载荷；
    // 解析失败或缺失时宿主诚实降级（要求人工指定 entry，不猜现场）。
    // LOC-031：检查点保留已耗技术预算（tb）与跨节点激活接续键（carry）——恢复不重置已耗用量。
    'function pwCk(next) { try { log(formatCheckpointLogLine(buildCheckpointCompact({ entry: next, results: results, history: history, round: round, feedback: feedback, budgetUsed: budgetUsed, maxRounds: maxRounds, decisionSeq: decisionSeq, technicalBudget: { u: actUsed, g: actGrants, m: autoUsed(), mg: autoMsGrant, p: RETRY_POLICY, carry: carryKey ? { stage: carryStage, key: carryKey } : null }, protocolSnapshot: PROTOCOL_SNAPSHOT }))) } catch (e) { /* 检查点失败不影响运行 */ } }',
    // LOC-029 逐次 attempt 事件：每次真实调用（含 fanout item 与技术重试）在调用前后输出
    // [vwf-attempt] 行，宿主据此向 Formal Records Store 提交独立、可恢复且不重复的执行
    // 记录（attempt_id 由宿主按段号+序号分配并持久化；同键同内容重放幂等）。逻辑步骤
    // （折叠/聚合）以 a:'l' 单独标识，不与真实调用混淆。旧宿主忽略未知行，不影响运行。
    'let AWK = 0',
    // LOC-043：下一节点首次调用的 retry_kind（业务返工由 countRound 边写入；技术重试由 visitCalls 内循环判定）
    'const pendingRetryKind = {}',
    'let lastAttRk = \'normal\'',
    'function attLog(ev) { try { log(\'[vwf-attempt]\' + JSON.stringify(ev)) } catch (e) { /* 证据事件失败不影响编排 */ } }',
    'function attEnd(n, r, t, s, x, extra) { attLog(Object.assign({ a: \'e\', k: AWK, n: n, r: r, t: t, s: s }, x === undefined ? {} : { x: String(x).slice(0, 500) }, extra || {})) }',
    // LOC-035 产物清单：节点完成时声明 output.files（及 fanout 动态条目）供宿主核验
    'let AMREV = 0',
    'function artifactEntriesFromFiles(files) {',
    '  const out = []',
    '  if (!files || typeof files !== \'object\') return out',
    '  for (const p of Object.keys(files)) {',
    '    const k = files[p]',
    '    const media = { json: \'application/json\', markdown: \'text/markdown\', text: \'text/plain\', html: \'text/html\', canvas: \'application/vnd.workflow.canvas+json\', flowchart: \'application/vnd.workflow.flowchart+json\', diagram: \'application/vnd.workflow.diagram+json\' }',
    '    if (typeof k === \'string\') out.push({ logical_name: p, relative_path: p, media_type: media[k] || \'application/octet-stream\', required: true, allow_empty: false })',
    '    else if (k && typeof k === \'object\') out.push({ logical_name: p, relative_path: p, media_type: k.media_type || media[k.kind || k.type] || \'application/octet-stream\', required: k.required !== false, allow_empty: k.allow_empty === true, sha256: k.sha256 || null })',
    '  }',
    '  return out',
    '}',
    'function emitArtifactSubmit(nodeId, round, itemId, attemptK, extra) {',
    '  const n = BYID[nodeId]',
    '  let entries = artifactEntriesFromFiles(n && n.output && n.output.files)',
    '  if (extra && extra.length) entries = entries.concat(extra)',
    '  if (!entries.length) return',
    '  AMREV += 1',
    '  log(\'[am-submit]\' + JSON.stringify({ revision: AMREV, node: nodeId, producer_attempt_id: \'a0k\' + attemptK, round_id: round, item_id: itemId == null ? null : itemId, entries: entries }))',
    '}',
    'function attOf(nodeId, res) { const nd = BYID[nodeId]; const p = nd && nd.output && nd.output.outcomePath; if (!p) return {}; const raw = String(p).indexOf(\'$\') === 0 ? String(p).slice(2) : String(p); const o = readPath(res, raw); return o === undefined ? {} : { o: o, u: String(p) } }',
  ];
  if (hetero) {
    lines.push(
      'function modelTag(id) { const m = MODELS[id]; return m ? (m.provider || \'default\') + \'/\' + (m.model || \'default\') : \'default\' }',
      '(function () {',
      '  const MODE = ' + JSON.stringify(heteroMode),
      '  const DEV = ' + JSON.stringify(heteroDev.id),
      '  const REVIEW = ' + JSON.stringify(heteroReview.id),
      '  const roleOf = (n) => (n && n.profile) || \'\'',
      '  const dTag = modelTag(DEV), rTag = modelTag(REVIEW)',
      '  const pair = DEV + \'（\' + roleOf(BYID[DEV]) + \'） / \' + REVIEW + \'（\' + roleOf(BYID[REVIEW]) + \'）\'',
      '  if (dTag === rTag) log(\'⚠️ 异源警告（异源档位 \' + MODE + \'）：\' + pair + \' 同模型 \' + dTag + \'，请修改 bindings.models\')',
      '  else if (MODELS[DEV].provider === MODELS[REVIEW].provider) log(\'⚠️ 弱异源（异源档位 \' + MODE + \'）：\' + pair + \' 同 provider \' + MODELS[DEV].provider + \' 不同模型（\' + dTag + \' / \' + rTag + \'）\' + (MODE === \'strong\' ? \'——强档要求不同 provider，保存校验应已拦截\' : \'，建议配置不同 provider 满足真异源\'))',
      '  else log(\'异源检查通过（异源档位 \' + MODE + \'）：\' + pair + \'，\' + DEV + \'=\' + dTag + \' / \' + REVIEW + \'=\' + rTag)',
      '})()',
    );
  }
  lines.push(
    'function cond(expr, res) {',
    '  if (!expr) return true',
    '  const m = /^\\$\\.([A-Za-z0-9_.]+)\\s*(==|!=)\\s*(true|false|null|"([^"]*)"|-?\\d+(\\.\\d+)?)$/.exec(expr)',
    '  if (!m) return false',
    '  let v = res',
    '  for (const k of m[1].split(\'.\')) { if (v == null) return false; v = v[k] }',
    '  let want',
    '  if (m[3] === \'true\') want = true',
    '  else if (m[3] === \'false\') want = false',
    '  else if (m[3] === \'null\') want = null',
    '  else if (m[4] !== undefined) want = m[4]',
    '  else want = Number(m[3])',
    '  return m[2] === \'==\' ? v === want : v !== want',
    '}',
    'function readPath(root, path) {',
    '  let value = root',
    '  if (!path) return value',
    '  for (const key of path.split(\'.\')) { if (value == null) return undefined; value = value[key] }',
    '  return value',
    '}',
    'function resolveItems(expr, results) {',
    '  if (expr === \'$.args\') return A',
    '  if (expr.indexOf(\'$.args.\') === 0) return readPath(A, expr.slice(7))',
    '  if (expr.indexOf(\'$.results.\') === 0) {',
    '    const parts = expr.slice(10).split(\'.\')',
    '    const source = results[parts.shift()]',
    '    return readPath(source, parts.join(\'.\'))',
    '  }',
    '  return undefined',
    '}',
    // ---------- LOC-024 显式交接节点输入（inputs 声明 → resolved_inputs） ----------
    // 解析发生在调用代理之前；缺必需引用在调用消费节点前返回可定位错误（node/binding/reason），
    // 不静默退用另一轮旧结果；version_ref 为临时执行引用（执行序号 + 内容摘要），正式 Record
    // 接入后由实际 Revision 替代。旧蓝图（未声明 inputs）维持原行为并标注 legacy 输入模式。
    'function digest8(v) {',
    '  const s = typeof v === \'string\' ? v : (v === undefined ? \'undefined\' : JSON.stringify(v))',
    '  let h = 0x811c9dc5',
    '  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0 }',
    '  return (\'00000000\' + h.toString(16)).slice(-8)',
    '}',
    'function inputModeOf(id) {',
    '  const n = BYID[id]',
    '  return (n && Array.isArray(n.inputs) && n.inputs.length) ? \'declared\' : \'legacy\'',
    '}',
    'function clipText(v) {',
    '  const s = typeof v === \'string\' ? v : JSON.stringify(v)',
    '  if (s === undefined) return String(v)',
    '  return s.length > 2000 ? s.slice(0, 2000) + \'……（内容已按声明裁剪，完整值以 resolved_inputs 清单与文件引用为准）\' : s',
    '}',
    'function inputItem(b, producer, value, source, versionRef) {',
    '  const item = { binding: b.name, selector: b.from, producer: producer, source: source, version_ref: versionRef }',
    '  if (b.artifact && source === \'producer_result\') item.artifact_ref = RUNDIR + \'/\' + b.artifact',
    '  if (value !== undefined) item.value = value',
    '  return item',
    '}',
    'function versionRefOf(rec) {',
    '  return rec ? \'tmp-exec:\' + rec.seq + \':\' + digest8(rec.result) : \'\'',
    '}',
    'function resolveBinding(consumerId, b) {',
    '  const from = typeof b.from === \'string\' ? b.from : \'\'',
    '  if (from === \'$.task\' || from.indexOf(\'$.task.\') === 0) {',
    '    const taskPath = from === \'$.task\' ? \'\' : from.slice(7)',
    '    const tv = readPath(A, taskPath)',
    '    if (tv === undefined) {',
    '      if (b.required === true && !Object.prototype.hasOwnProperty.call(b, \'default\')) return { error: \'任务输入缺少 \' + (taskPath || \'整体\') + \'（required 且未声明首次运行默认值）\' }',
    '      if (Object.prototype.hasOwnProperty.call(b, \'default\')) return { item: inputItem(b, null, b.default, \'first_run_default\', \'first-run-default\') }',
    '      return { item: null }',
    '    }',
    '    return { item: inputItem(b, null, tv, \'task_input\', \'task:\' + digest8(tv)) }',
    '  }',
    '  const m = /^\\$\\.results\\.([a-z0-9]+(?:-[a-z0-9]+)*)((?:\\.[A-Za-z0-9_-]+)*)$/.exec(from)',
    '  if (!m) return { error: \'选择器非法（仅支持 $.task[.字段链] / $.results.<节点id>[.字段链]；禁止 eval、路径穿越与目录扫描）：\' + from }',
    '  const producer = m[1]',
    '  const fieldPath = m[2] ? m[2].slice(1) : \'\'',
    '  const rec = EXEC_OF[producer] || null',
    '  if (!rec) {',
    '    if (b.required === true && !Object.prototype.hasOwnProperty.call(b, \'default\')) return { error: \'生产节点 \' + producer + \' 尚无本次流转可引用的产出（required 且未声明首次运行默认值；禁止静默退用其他轮次旧结果）\' }',
    '    if (Object.prototype.hasOwnProperty.call(b, \'default\')) return { item: inputItem(b, producer, b.default, \'first_run_default\', \'first-run-default\') }',
    '    return { item: null }',
    '  }',
    '  const rv = readPath(rec.result, fieldPath)',
    '  if (rv === undefined) {',
    '    if (b.required === true) return { error: \'生产节点 \' + producer + \' 的结果缺少字段 \' + (fieldPath || \'整体\') + \'（required 输入，禁止静默退用默认值或旧轮结果）\' }',
    '    if (Object.prototype.hasOwnProperty.call(b, \'default\')) return { item: inputItem(b, producer, b.default, \'first_run_default\', \'first-run-default\') }',
    '    return { item: null }',
    '  }',
    '  return { item: inputItem(b, producer, rv, \'producer_result\', versionRefOf(rec)) }',
    '}',
    'function resolveNodeInputs(id) {',
    '  const n = BYID[id]',
    '  if (!n || !Array.isArray(n.inputs) || !n.inputs.length) return { mode: \'legacy\', items: [], errors: [] }',
    '  const items = []',
    '  const errors = []',
    '  for (const b of n.inputs) {',
    '    let r',
    '    try { r = resolveBinding(id, b) } catch (e) { r = { error: \'解析异常：\' + String((e && e.message) || e) } }',
    '    if (r.error) { errors.push({ node: id, binding: b.name, reason: r.error }); continue }',
    '    if (r.item) items.push(Object.freeze(r.item))',
    '  }',
    '  return { mode: \'declared\', items: Object.freeze(items), errors: errors }',
    '}',
    'function inputsBlock(items) {',
    '  if (!items || !items.length) return \'\'',
    '  let s = \'\\n【节点输入（编排已按本节点 inputs 声明解析；只采信本清单及其中版本引用，禁止引用其他轮次的旧结果）】\\n\'',
    '  for (const it of items) {',
    '    s += \'- 输入 \' + it.binding + \' ← \' + it.selector',
    '    if (it.producer) s += \'（生产节点 \' + it.producer + \'，版本 \' + it.version_ref + \'）\'',
    '    else s += \'（任务输入，版本 \' + it.version_ref + \'）\'',
    '    if (it.source === \'first_run_default\') s += \'【首次运行默认值——真实输入尚未产生】\'',
    '    s += \'：\'',
    '    if (it.artifact_ref) s += \'正文以文件引用交付：请读取 \' + it.artifact_ref + (it.value === undefined ? \'\' : \'；摘要：\' + clipText(it.value))',
    '    else s += \'\\n\' + clipText(it.value) + \'\\n\'',
    '  }',
    '  return s',
    '}',
    'function valueType(value) { return value === null ? \'null\' : Array.isArray(value) ? \'array\' : typeof value }',
    'function itemText(item) { if (typeof item === \'string\') return item; const text = JSON.stringify(item); return text === undefined ? String(item) : text }',
    'function fanoutFailed(failOn, total, failedCount) {',
    '  if (failOn === \'any\') return failedCount >= 1',
    '  if (failOn === \'all\' || failOn === undefined) return total > 0 && failedCount === total',
    '  return failedCount > failOn',
    '}',
    'function issueBlock() {',
    '  let s = \'\'',
    '  if (A.issueBody) s = \'GitHub issue \' + (A.issueRef || \'\') + \'\\n标题：\' + (A.issueTitle || \'（未提供）\') + \'\\n正文：\\n\' + A.issueBody + (A.issueComments ? \'\\n\\n需求确认相关评论：\\n\' + A.issueComments : \'\')',
    '  else if (A.requirement) s = \'原始需求文本（运行时直接给出，以此为准）：\\n\' + A.requirement',
    '  else s = \'（本任务未提供 issue 或需求文本，请以前序产物为准）\'',
    '  if (A.baseline_amendment) s += \'\\n\\n【需求基线修订（用户暂停期间显式变更，以此为准覆盖原基线相应内容）】\\n\' + A.baseline_amendment',
    '  return s',
    '}',
    'function roleRef(name) {',
    opts.noRole
      ? '  return \'【角色定义】原型模式：本节点无角色文件要求，以 goal 为唯一依据。\\n\''
      // 角色正文编译期内联（#129 遗留项 2 内置 + FIX-226 自定义）：临时/未保存图自包含，
      // 且已开始的运行在等待期间改角色文件不再换规矩（冻结单位是内容不是路径）。
      // stale 产物缺 ROLE_DEFS 声明时（typeof 三元守卫，评论 3900312838）显式回退
      // undefined 走读文件路径——`ROLE_DEFS && …` 会抛 ReferenceError，
      // `typeof !== 'undefined' && …` 会得到 false（而非 undefined）误触发内联分支。
      // 内联未命中（读不到 / 超尺寸闸门降级 / 旧运行无内联）才走下方读路径兜底。
      : [
          '  const _def = typeof ROLE_DEFS === \'undefined\' ? undefined : ROLE_DEFS[name]',
          '  if (_def !== undefined) return \'【角色定义】（\' + (BUILTIN_ROLE_IDS.indexOf(name) >= 0 ? \'内置角色，编译期内联，与打包快照同源\' : \'自定义角色，编译期内联，运行起始冻结\') + \'）：\\n\' + _def',
          '  const _b = BUILTIN_ROLE_IDS.indexOf(name) >= 0',
        ].join('\n'),
    // 读路径兜底（内置/自定义身份切分，Codex PR#124 第四轮 P1）：内置先打包快照再工作区，
    // 自定义先工作区再打包快照。FIX-226 后本兜底只服务「未内联」情形（角色文件编译期读不到、
    // 尺寸闸门降级、或早于本改动创建且 Rev1 脚本无内联正文的旧运行）——属如实降级，不静默。
    '  const _ws = \'dsh/roles/\' + name + \'.md\'',
    '  const _bundle = (A.roleDir || \'dsh/roles\') + \'/\' + name + \'.md\'',
    '  const _order = _b ? [_bundle, _ws] : [_ws, _bundle]',
    '  const _uniq = _order.filter((p, i) => _order.indexOf(p) === i)',
    '  return \'【角色定义】开工前先用读文件工具依次尝试读取以下路径中的角色文件（前者优先，读不到再读后者）：\' + _uniq.join(\'、\') + \'。严格遵循其中的定位、工作流程、产出模板、判定标准与硬规则——首个读到的文件是你在本节点的唯一角色依据。\\n\'',
    '}',
    'function runtimeCtx(nodeId, extra, goalOverride, opts) {',
    '  const n = BYID[nodeId]',
    '  let s = \'\\n\\n---\\n\\n## 运行上下文（编排注入，以此为准）\\n\\n\' + \'【节点目标】\\n\' + (goalOverride === undefined ? (n.goal || \'\') : goalOverride) + \'\\n\\n【任务输入】\\n\' + issueBlock() + \'\\n\\n- 任务标识：\' + TASK + \'\\n- run 产物目录：\' + RUNDIR + \'/（记录、报告、STATE.md 等 run 产物写这里；不存在则创建）\'',
    '  if (SOURCE && WS_MODE === \'ISOLATED_READ\') s += \'\\n- **共享 source（只读现场，禁止写入任何文件）：\' + SOURCE + \'**——本工作流为只读研究现场，产出只能写入 run 产物目录或你的专属 scratch\'',
    '  else if (SOURCE) s += \'\\n- **业务源码读写目录（本节点唯一允许写业务文件的位置）：\' + SOURCE + \'（#93 Git worktree 现场，分支 \' + (WORK_BRANCH || WORK) + \'）**——所有源码/业务文件改动必须发生在该目录内，禁止写主仓库或共享 cwd\'',
    '  if (WS) s += \'\\n- workspace 路径：\' + WS + \'（#93 隔离工作区，其下 source=业务源码、records=Formal Records、tmp/build/cache=按 Run 隔离资源）\'',
    '  if (RECORDS) s += \'\\n- records 路径：\' + RECORDS + \'（Formal Records 证据记录目录，业务证据写入此目录）\'',
    '  if (A.workspace_capability && !(opts && opts.hideCapability)) s += \'\\n- workspace RPC 能力令牌（调用 vwf.workspace.* / vwf_workspace 时必须原样携带）：\' + A.workspace_capability + \'（仅限本 Run 使用，禁止用于其他 Run 的 taskId）\'',
    '  if (ISOLATION_GUARANTEE) s += \'\\n- 节点隔离保证等级（LOC-041）：\' + ISOLATION_GUARANTEE + (ISOLATION_GUARANTEE === \'enforced\' ? \'（宿主已落实文件/进程边界，可参与正式独立 Proof）\' : \'（强制隔离不可用：不得签发正式独立 Proof，只能查看非独立结果）\')',
    '  const _nc = n.node_capabilities',
    '  if (_nc && typeof _nc === \'object\') s += \'\\n- 本节点声明能力（node_capabilities，已由宿主裁剪）：\' + JSON.stringify(_nc)',
    '  if (A.guidance_text) s += \'\\n【用户指导（用户暂停期间补充的执行指导，必须遵循）】\\n\' + A.guidance_text + \'\\n\'',
    '  const _hd = n.profile === \'closeout\' && A.user_choice === \'ACCEPT\' ? hcVerifiedAcceptDecision() : null',
    '  if (_hd && _hd.ok) s += \'\\n【宿主已核验的人工决定】\\n\' + JSON.stringify({ decision_id: _hd.ref.decision_id, run_ref: TASK, user_choice: \'ACCEPT\', actor_source: _hd.ref.actor_source, decided_at: _hd.ref.decided_at, candidate_digest: hcCandidateDigest(_hd.ref) }) + \'\\n该决定已针对当前成果完成验收，收口沿用，不再次请求用户接受，不把前序 CONFIRM 改写为 PASS；蓝图区分完成类型时使用 USER_ACCEPTED。\\n\'',
    ...(ebDecl ? ['  if (EB && ebRef && nodeId !== EB.producer) s += ebNote(nodeId)'] : []),
    '  s += \'\\n- 当前节点：\' + (n.label || nodeId) + \'\\n- 完成本节点后更新 \' + RUNDIR + \'/STATE.md（stage / round / status / updated，时间用 date -u +%FT%TZ）\\n\'',
    '  if (n.output && n.output.files) {',
    '    const _hints = Object.entries(n.output.files).map(([p,k]) => p + \'(\' + k + \')\' + ({ html: \'（完整 HTML 文档）\', canvas: \'（JSON 画布结构）\', flowchart: \'（JSON 流程图）\', diagram: \'（JSON 结构图）\' }[k] || \'\'))',
    '    s += \'【本节点应产出 Formal Artifact】\' + JSON.stringify(n.output.files) + \'\\n\' + (_hints.length ? \'格式提示：\' + _hints.join(\'、\') + \'\\n\' : \'\')',
    '  }',
    '  if (n.output && n.output.schema && typeof n.output.schema === \'object\') {',
    '    const _props = n.output.schema.properties || {}',
    '    const _keys = Object.keys(_props)',
    '    const _req = Array.isArray(n.output.schema.required) && n.output.schema.required.length ? \'，必填：\' + n.output.schema.required.join(\', \') : \'\'',
    '    if (_keys.length) s += \'【本节点最终回复 JSON schema】允许字段仅：\' + _keys.join(\', \') + _req + \'（禁止多余字段）\\n\'',
    '  }',
    '  s += (extra ? \'\\n\' + extra + \'\\n\' : \'\') + \'\\n## 最终回复要求\\n完成后，最终回复必须提交一个符合本节点 output.schema 的结构化结果（若运行环境提供结构化输出工具/通道，如 structured_output，请调用它提交；若环境只认文本最终回复，则最终文本只含该 JSON，不要 markdown 围栏或前后缀文字）。不要把报告全文当最终回复。\\n\'',
    '  return s',
    '}',
    'function verifyBranchStep(id) {',
    '  const branch = WORK_BRANCH || WORK',
    '  let s = \'开工前置（强制）：确认 worktree 分支 = \' + branch + \'（git -C \' + (SOURCE || RUNDIR + \'/worktree\') + \' rev-parse --abbrev-ref HEAD）且 HEAD 一致；验证结论必须记录 verified_branch 与 verified_head。\'',
    // #400：隔离节点没有 vwf_workspace 工具，不能要求模型调用 captureCandidate；候选证明由
    // 宿主在节点启动前机械捕获并注入（提示末尾「宿主注入候选证明」段落），节点只需原样引用。
    '  if (A.workspace_capability) s += \'候选绑定（LOC-026 强制）：候选证明由宿主在本节点启动前机械捕获并注入（见提示末尾「宿主注入候选证明」段落）；把注入的 candidate_sha256 原样写入最终回复的 candidate_sha256 字段。禁止自行编造或用 git rev-parse 冒充；本节点期间不得修改业务源码文件，否则候选证明失效。\'',
    '  return s',
    '}',
    // LOC-032（WR-012）：收口节点执行创建 PR/合并/关闭 issue 等受管理交付动作前，
    // 强制先核查目标当前状态——恢复/重试不得重复已确认成功的外部动作，结果不确定保守受阻。
    // 仅含 closeout 节点的蓝图注入（与 hasConsistencyDecl 同口径），其余蓝图产物零差异。
    ...(hasCloseoutNode ? [
      'function managedOpsStep(id) {',
      '  const n = BYID[id]',
      '  if (!n || n.profile !== \'closeout\') return \'\'',
      '  return \'恢复/重试防重（WR-012）：本节点会执行创建 PR、合并、关闭 issue 等受管理交付动作。每类动作执行前必须先核查目标当前状态（PR 是否已存在或已合并、issue 是否已关闭、分支是否已推送）；已确认成功的动作不得重复执行，直接采用既有结果并在报告中注明；查询不到或结果不确定（超时、权限失败、状态矛盾）时停止自动重试，在最终回复与报告中明确「需核查」，禁止伪造成功或换目标重做。\'',
      '}',
      'function deliveryActionsStep(id) {',
      '  const n = BYID[id]',
      '  if (!n || n.profile !== \'closeout\') return \'\'',
      '  return \'交付动作分离（WR-014）：先只读整理 delivery_report（候选版本、证明、人工决定、未完成项），再按动作计划执行必要外部动作。非 Git 默认 required_actions=[]；缺必要授权先交付事实再等待；有效授权复用不重复询问；必要动作失败不得 DELIVERED；可选清理失败记 cleanup_pending；目标须读 remote.pushDefault/上游，不硬编码 origin；GitHub/未知适配器 capability_unavailable 不回落 CNB。运行时入口：vwf.delivery.* / scripts/delivery-closeout-host.mjs。\'',
      '}',
    ] : []),
    'function coerceStructured(v, schema) {',
    '  const root = schema && schema.type',
    '  if (root !== \'object\' && root !== \'array\') return v',
    '  if (typeof v === \'string\') {',
    '    const trimmed = v.trim()',
    '    const candidates = [trimmed]',
    '    const noFence = trimmed.replace(/^```(?:json)?\\s*/i, \'\').replace(/\\s*```$/, \'\').trim()',
    '    if (noFence !== trimmed) candidates.push(noFence)',
    '    const start = noFence.indexOf(root === \'array\' ? \'[\' : \'{\')',
    '    if (start > 0) candidates.push(noFence.slice(start))',
    '    for (const c of candidates) {',
    '      try {',
    '        const p = JSON.parse(c)',
    '        if (root === \'array\' && Array.isArray(p)) return p',
    '        if (root === \'object\' && p && typeof p === \'object\' && !Array.isArray(p)) return p',
    '      } catch (e) {}',
    '    }',
    '  }',
    '  return v',
    '}',
    // LOC-041: route model calls through an opaque token issued by the trusted host.
    'function nodeProviderRoute(id, kind, itemNo, dispatchRound, dispatchCall) {',
    '  const routes = A.routes && typeof A.routes === \'object\' && !Array.isArray(A.routes) ? A.routes : {}',
    '  const table = kind === \'attribution\' ? routes.attribution : routes.nodes',
    '  const token = table && typeof table === \'object\' && Object.prototype.hasOwnProperty.call(table, id) ? table[id] : null',
    '  if (typeof token !== \'string\' || !token) {',
    '    throw new Error(\'模型节点缺少宿主签发的隔离路由：\' + id)',
    '  }',
    '  return \'vwf-node-isolated:\' + token + (kind === \'attribution\' ? \':attribution\' : (Number.isSafeInteger(itemNo) && itemNo > 0 ? \':item:\' + itemNo : \'\')) + (typeof EXPLORE_HANDOFF !== \'undefined\' && kind !== \'attribution\' && Number.isSafeInteger(dispatchRound) && Number.isSafeInteger(dispatchCall) ? \':round:\' + dispatchRound + \':call:\' + dispatchCall : \'\')',
    '}',
    'function nodeCallOpts(id, round, routeKind) {',
    '  const n = BYID[id]',
    '  const model = MODELS[id] || {}',
    '  const opts = { label: (n.label || id) + (round > 0 ? \' R\' + round : \'\') }',
    '  const isolatedRoute = nodeProviderRoute(id, routeKind || \'node\', null, typeof EXPLORE_HANDOFF !== \'undefined\' ? budgetUsed : round, AWK)',
    '  opts.provider = isolatedRoute',
    '  if (model.model) opts.model = model.model',
    '  if (n.output && n.output.schema) opts.schema = n.output.schema',
    '  // #93 工作区 cwd 由引擎 run 级 startReq.cwd 承载，不再逐节点传 opts.cwd——',
    '  // 引擎 agent() 选项白名单（label/phase/schema/provider/model）遇 cwd 即拒。',
    '  return opts',
    '}',
    'function nodePrompt(id, fbText) {',
    '  const n = BYID[id]',
    '  const fb = fbText ? \'【上轮打回反馈——必须逐条修复】\\n\' + fbText + \'\\n\\n\' : \'\'',
    // LOC-024：声明输入按块注入提示（缺必需引用的拦截在调用前的解析门，此处只做注入）
    '  const irPrompt = resolveNodeInputs(id)',
    '  const inputExtra = inputsBlock(irPrompt.items)',
    '  return handoffPrompt(id, roleRef(n.profile) + runtimeCtx(id, fb + inputExtra + (n.verifyBranch ? verifyBranchStep(id) : \'\')' + (hasCloseoutNode ? ' + managedOpsStep(id) + deliveryActionsStep(id)' : '') + '))',
    '}',
    'function handoffPrompt(id, text, call, itemNo) {',
    '  if (typeof EXPLORE_HANDOFF === \'undefined\') return text',
    '  const names = { orchestrate: budgetUsed > 0 ? [\'evaluate\'] : [], research: [], synthesize: [\'orchestrate\', \'research\'], evaluate: [\'orchestrate\', \'research\', \'synthesize\'] }[id] || []',
    '  const inputs = {}; for (const name of names) if (results[name] !== undefined) inputs[name] = results[name]',
    '  return text + \'\\n[wf-explore-handoff]\' + JSON.stringify({ version: \'wf-explore/1\', node_id: id, phase_id: budgetUsed, call_id: call || AWK, item_no: itemNo || null, inputs: inputs }) + \'\\n[/wf-explore-handoff]\'',
    '}',
    // LOC-031 格式修复反馈（单源函数）：节点内格式修复与技术自环共用同一激活预算（AC-01）。
    // #400：反馈必须携带本节点 schema 与上一轮非法输出/失败原因，供模型针对性修复——
    // 固定文本不含这两项时模型会重复产出同类非法格式，无法在共享预算内收敛。
    'function formatRetryFb(stage, last) {',
    '  const n = BYID[stage]',
    '  const sch = n && n.output && n.output.schema',
    '  let s = \'【格式要求】上一轮未返回可解析且符合本节点 output.schema 的结构化结果（运行环境只认 structured_output 等结构化通道的提交，或纯文本最终回复必须是严格符合本节点 output.schema 的裸 JSON——不认 markdown 围栏/前后缀/报告全文）。请重试：报告与产物写文件，最终回复按本节点 schema 用可解析 JSON 收尾。\'',
    '  if (sch) s += \'\\n本节点 output.schema：\' + JSON.stringify(sch)',
    '  if (last && last.failure && last.failure.detail) s += \'\\n上一轮未通过校验：\' + String(last.failure.detail)',
    '  else if (last && last.value !== undefined) s += \'\\n上一轮返回（未通过校验）：\' + JSON.stringify(last.value)',
    '  return s',
    '}',
    'function outEdges(id) { return EDGES.filter(e => e.from === id) }',
    'function route(id, res, ok) {',
    '  const out = outEdges(id)',
    '  if (ok) {',
    '    for (const e of out) if (e.on === \'success\' && e.when && cond(e.when, res)) return e',
    '    for (const e of out) if (e.on === \'success\' && !e.when) return e',
    '  } else {',
    '    for (const e of out) if (e.on === \'failure\') return e',
    '  }',
    '  return null',
    '}',
    'function hasOutcomePath(node) { return !!(node && node.output && node.output.outcomePath) }',
    'function routeOutcome(id, res) {',
    '  const node = BYID[id]',
    '  const path = node.output.outcomePath',
    '  const raw = String(path).indexOf(\'$.\') === 0 ? String(path).slice(2) : String(path)',
    '  const value = readPath(res, raw)',
    '  const out = outEdges(id)',
    '  for (const e of out) {',
    '    if (Object.prototype.hasOwnProperty.call(e, \'outcome\') && e.outcome === value) return e',
    '  }',
    '  return null',
    '}',
    'function routeTechnical(id) {',
    '  const out = outEdges(id)',
    '  for (const e of out) if (e.on === \'technical\') return e',
    '  return null',
    '}',
    'function completionOf(nodeId) {',
    '  const node = BYID[nodeId]',
    '  if (!node || !node.output || !node.output.completionPath) return null',
    '  const path = node.output.completionPath',
    '  const raw = String(path).indexOf(\'$.\') === 0 ? String(path).slice(2) : String(path)',
    '  const type = readPath(results[nodeId], raw)',
    '  if (typeof type !== \'string\' || !type.trim()) return null',
    '  if (type === \'USER_ACCEPTED\') {',
    '    const acc = hcVerifiedAcceptDecision()',
    '    if (!acc.ok) return null',
    '  }',
    '  return { type: type, node: nodeId, path: path }',
    '}',
    'function completionClaimError(node, res) {',
    '  if (node.profile !== \'closeout\' || !node.output || !node.output.completionPath || A.user_choice !== \'ACCEPT\') return null',
    '  const raw = String(node.output.completionPath).replace(/^\\$\\./, \'\')',
    '  return readPath(res, raw) === \'EVALUATION_PASSED\' ? \'人工 ACCEPT 收口不能标记为 EVALUATION_PASSED；须沿用宿主决定并报告 USER_ACCEPTED，前序 CONFIRM 保持原样\' : null',
    '}',
    // LOC-030：终局终止描述查找（outcome → $end 时记录，循环结束后统一收束）
    'function endDescriptor(nodeId, outcome, res) {',
    '  const t = TERMINATIONS[nodeId] ? TERMINATIONS[nodeId][String(outcome)] : undefined',
    '  if (!t) return null',
    '  return { term: t, node: nodeId, outcome: res === undefined ? null : res }',
    '}',
    // LOC-030：受阻返回体（status=BLOCKED 非终态）：termination 显式描述 + blocked 现场
    //（原因码/失败节点/已耗额度/未解决问题原样保留），不冒充成功也不挂人工决策。
    'function blockedRun(term, failedNode, lastOutcome, extra) {',
    '  return buildBlockedRunBody({ termination: term, failedNode: failedNode, lastOutcome: lastOutcome, blockedExtra: extra, taskId: TASK, round: round, results: results, history: history, budgetUsed: budgetUsed, maxRounds: maxRounds })',
    '}',
    'const HD_ID = ' + JSON.stringify(HUMAN_DECISION_ID),
    'const HD_CONTROL = ' + JSON.stringify(HD_CONTROL_RESULTS),
    'const HD_PKG_REQUIRED = ' + JSON.stringify(HD_PACKAGE_REQUIRED),
    'const HD_CFG = ' + JSON.stringify(bp.humanDecision || {}),
    runtimeHelpersSource(),
    'function hdDeclared() {',
    '  if (HD_CFG && Object.keys(HD_CFG).length) return true',
    '  return EDGES.some(function (e) { return e && (e.to === HD_ID || e.from === HD_ID) })',
    '}',
    'function nodeDeclaresHd(nodeId) {',
    '  return EDGES.some(function (e) { return e && e.from === nodeId && e.to === HD_ID })',
    '}',
    'function mapHaltReason(raw) {',
    '  if (raw === \'MAX_ROUNDS_REACHED\') return \'MAX_ROUNDS_REACHED\'',
    '  if (raw === \'HUMAN_ACCEPTANCE\') return \'HUMAN_ACCEPTANCE\'',
    '  return \'ESCALATED_DECISION\'',
    '}',
    'function controlOptionEffects() {',
    '  return { USER_ACCEPTED: \'完成当前 Run，不改写原节点业务结果\', ADD_BUDGET: \'保留原 Outcome，沿被额度拦住的自动边再走\', STOP: \'停止本 Run，不派生新 Run\' }',
    '}',
    'function assembleDecisionPackage(nodeId, outcome, reason, override) {',
    '  if (override && typeof override === \'object\') return override',
    '  const pkg = { why: \'\', current_state: \'\', options: [], subsequent_effects: {}, cost: ' + JSON.stringify(HD_UNKNOWN) + ', benefit: ' + JSON.stringify(HD_UNKNOWN) + ', risk: ' + JSON.stringify(HD_UNKNOWN) + ', recommendation: ' + JSON.stringify(HD_UNKNOWN) + ' }',
    '  if (outcome && typeof outcome === \'object\') {',
    '    if (typeof outcome.why === \'string\' && outcome.why.trim()) pkg.why = outcome.why',
    '    else if (typeof outcome.summary_for_human === \'string\' && outcome.summary_for_human.trim()) pkg.why = outcome.summary_for_human',
    '    else if (typeof outcome.reason === \'string\' && outcome.reason.trim()) pkg.why = outcome.reason',
    '    if (typeof outcome.current_state === \'string\' && outcome.current_state.trim()) pkg.current_state = outcome.current_state',
    '    ;[\'cost\', \'benefit\', \'risk\', \'recommendation\'].forEach(function (k) { if (typeof outcome[k] === \'string\' && outcome[k].trim()) pkg[k] = outcome[k] })',
    '  }',
    '  if (!pkg.why) pkg.why = \'Blueprint routed node \' + nodeId + \' to Human Decision\'',
    '  if (!pkg.current_state) pkg.current_state = JSON.stringify(outcome == null ? null : outcome)',
    '  const effects = controlOptionEffects()',
    '  if (reason === \'MAX_ROUNDS_REACHED\') {',
    '    const configured = HD_CFG.maxRoundsReachedOptions',
    '    const names = (configured === undefined || configured === null)',
    '      ? HD_CONTROL.slice()',
    '      : (Array.isArray(configured) ? configured.filter(function (id) { return typeof id === \'string\' && id.trim() }) : [])',
    '    names.forEach(function (id) { pkg.options.push({ id: id }); pkg.subsequent_effects[id] = effects[id] || (\'选择 \' + id) })',
    '  } else {',
    '    EDGES.filter(function (e) {',
    '      if (!e || e.from !== HD_ID) return false',
    '      if (e.on === \'success\' && e.result) return true',
    '      return e.outcome !== undefined && e.outcome !== null && e.outcome !== \'\'',
    '    }).forEach(function (e) {',
    '      const id = e.result || String(e.outcome)',
    '      if (!id || pkg.subsequent_effects[id]) return',
    '      pkg.options.push({ id: id })',
    '      pkg.subsequent_effects[id] = e.subsequent_effect || (\'选择 \' + id + \' 后沿蓝图出边继续\')',
    '    })',
    '    if (!hdHasBusinessOutcomes()) {',
    '      ;[\'USER_ACCEPTED\', \'STOP\'].forEach(function (id) {',
    '        if (!pkg.subsequent_effects[id]) { pkg.options.push({ id: id }); pkg.subsequent_effects[id] = effects[id] }',
    '      })',
    '    } else if (!pkg.subsequent_effects.STOP) {',
    '      pkg.options.push({ id: \'STOP\' }); pkg.subsequent_effects.STOP = effects.STOP',
    '    }',
    '  }',
    '  return pkg',
    '}',
    'function missingPackageKeys(pkg) {',
    '  const miss = []',
    '  if (!pkg || typeof pkg !== \'object\') return HD_PKG_REQUIRED.slice()',
    '  HD_PKG_REQUIRED.forEach(function (k) {',
    '    const v = pkg[k]',
    '    if (k === \'options\') {',
    '      if (!Array.isArray(v) || v.length === 0) miss.push(k)',
    '      else if (!v.every(function (o) { return o && typeof o === \'object\' && typeof o.id === \'string\' && o.id.trim() })) miss.push(k)',
    '    } else if (k === \'subsequent_effects\') {',
    '      if (!v || typeof v !== \'object\' || Array.isArray(v) || !Object.keys(v).length) miss.push(k)',
    '      else if (!Object.keys(v).every(function (id) { return typeof v[id] === \'string\' && String(v[id]).trim() })) miss.push(k)',
    '    } else if (typeof v !== \'string\' || !v.trim()) miss.push(k)',
    '  })',
    '  if (miss.indexOf(\'options\') < 0 && miss.indexOf(\'subsequent_effects\') < 0 && pkg.options && pkg.subsequent_effects) {',
    '    const effects = pkg.subsequent_effects',
    '    if (pkg.options.some(function (o) { return typeof effects[o.id] !== \'string\' || !String(effects[o.id]).trim() })) miss.push(\'subsequent_effects\')',
    '  }',
    '  return miss',
    '}',
    'function haltWaitingHuman(nodeId, outcome, reason, blockedEdge, overridePkg, reuseId, extra) {',
    '  const pkg = assembleDecisionPackage(nodeId, outcome, reason, overridePkg)',
    '  if (reason === \'MAX_ROUNDS_REACHED\' && (!pkg || !Array.isArray(pkg.options) || pkg.options.length === 0)) {',
    '    return { status: \'ERROR\', detail: \'运行时禁止把默认控制选项删光\' }',
    '  }',
    '  const miss = missingPackageKeys(pkg)',
    '  if (miss.length) return { status: \'ERROR\', detail: \'Decision Package 缺必填：\' + miss.join(\',\') }',
    '  const reuse = (reuseId && String(reuseId).trim()) ? String(reuseId) : \'\'',
    '  if (!reuse) decisionSeq += 1',
    '  const decisionId = reuse || (TASK + \':\' + nodeId + \':\' + round + \':\' + decisionSeq)',
    '  const ev = {',
    '    record_kind: ' + JSON.stringify(HD_EVENT_RECORD_KIND) + ',',
    '    trigger: ' + JSON.stringify(HD_EVENT_TRIGGER) + ',',
    '    lifecycle_at_request: \'WAITING_HUMAN\',',
    '    decision_id: decisionId,',
    '    run_ref: TASK,',
    '    node_id: nodeId,',
    '    attempt: decisionSeq,',
    '    reason: reason,',
    '    triggering_node_outcome: outcome == null ? null : JSON.parse(JSON.stringify(outcome)),',
    '    decision_package: pkg,',
    '    user_choice: null,',
    '    impact: null,',
    '    subsequent_path: null,',
    '    budget_used: budgetUsed,',
    '    max_rounds: maxRounds,',
    '    created_at: new Date().toISOString(),',
    '  }',
    '  const halt = {',
    '    status: \'WAITING_HUMAN\', taskId: TASK, node: nodeId, reason: reason, decision_id: decisionId, decisionSeq: decisionSeq,',
    '    decision_package: pkg, control_event: ev, blocked_edge: blockedEdge || null,',
    '    result: outcome == null ? null : outcome, results: results, history: history, round: round,',
    '    budgetUsed: budgetUsed, maxRounds: maxRounds,',
    '    resume: buildHumanWaitResume({ entry: nodeId, decisionId: decisionId, round: round, history: history, feedback: feedback, results: results, blockedEdge: blockedEdge || null, budgetUsed: budgetUsed, maxRounds: maxRounds, decisionSeq: decisionSeq, technicalBudget: null })',
    '  }',
    '  halt.technical_budget = technicalBudgetSnapshot(extra && extra.activation_key)',
    '  halt.resume.technical_budget = halt.technical_budget',
    '  if (extra && typeof extra === \'object\' && extra.failure) halt.failure = extra.failure',
    '  return halt',
    '}',
    'function translateRouteHalted(halt, outcome, overridePkg, blockedEdge) {',
    '  const nodeId = halt && halt.node',
    '  if (!nodeDeclaresHd(nodeId)) return { status: \'ERROR\', detail: \'无蓝图声明不得升级 Human Decision\' }',
    '  return haltWaitingHuman(nodeId, outcome, mapHaltReason(halt && halt.reason), blockedEdge || null, overridePkg)',
    '}',
    'function countsBudget(e) { return !!(e && e.countRound === true) }',
    'function recordFlow(fromId, e) {',
    '  const npQualifies = !!e && !countsBudget(e) && (e.to === fromId || Object.prototype.hasOwnProperty.call(results, e.to))',
    '  const entry = { round: round, stage: fromId, from: fromId, to: e ? e.to : null, outcome: e ? e.outcome : undefined, countRound: countsBudget(e) }',
    '  if (npQualifies) entry.nps = noProgressBase(fromId, e.outcome === undefined ? null : e.outcome)',
    '  if (e && countsBudget(e) && e.to) pendingRetryKind[e.to] = \'business_rework\'',
    '  history.push(entry)',
    '}',
    'function consumeOrHalt(fromId, outcome, e) {',
    '  if (countsBudget(e) && budgetUsed >= maxRounds) {',
    '    history.push({ round: round, stage: fromId, from: fromId, to: e.to, outcome: e.outcome, countRound: true, halted: true, reason: \'MAX_ROUNDS_REACHED\' })',
    '    if (MAX_ROUNDS_EXHAUSTED_INSUFFICIENT && fromId === \'evaluate\' && e && e.outcome === \'NEEDS_RESEARCH\') {',
    '      // LOC-036：补充额度耗尽 → 保留原 NEEDS_RESEARCH，有效终态 INSUFFICIENT',
    '      const wrapped = __ecBudgetExhausted(outcome, results.synthesize)',
    '      results.explore_budget_exhausted = wrapped',
    '      endTerm = endDescriptor(fromId, \'INSUFFICIENT\', wrapped)',
    '      current = \'$end\'',
    '      return { status: \'EXPLORE_BUDGET_INSUFFICIENT\', wrapped: wrapped }',
    '    }',
    '    if (MAX_ROUNDS_EXHAUSTED_BLOCKED) {',
    '      // M2（LOC-030）：自动返工额度耗尽 → BLOCKED（可恢复受阻，恢复入口=返工目标节点），',
    '      // 释放并发名额；人工退回后新一轮交付重置额度。未解决问题（触发节点原结果）原样保留。',
    '      return blockedRun(',
    '        { business_outcome: String(e.outcome), lifecycle: \'BLOCKED\', reason_code: \'AUTO_REWORK_EXHAUSTED\', resumable: true, resume_node: e.to },',
    '        fromId, outcome, { rounds_used: budgetUsed, max_rounds: maxRounds })',
    '    }',
    '    return haltWaitingHuman(fromId, outcome, \'MAX_ROUNDS_REACHED\', e)',
    '  }',
    '  recordFlow(fromId, e)',
    '  if (countsBudget(e)) budgetUsed++',
    '  return null',
    '}',
    'function choiceControlEvent(choice, subsequentPath) {',
    '  const effects = controlOptionEffects()',
    '  return {',
    '    record_kind: ' + JSON.stringify(HD_EVENT_RECORD_KIND) + ',',
    '    trigger: ' + JSON.stringify(HD_EVENT_TRIGGER) + ',',
    '    lifecycle_at_request: \'WAITING_HUMAN\',',
    '    decision_id: A.decision_id,',
    '    run_ref: TASK,',
    '    node_id: A.entry || null,',
    '    attempt: decisionSeq,',
    '    reason: null,',
    '    triggering_node_outcome: null,',
    '    decision_package: null,',
    '    user_choice: choice,',
    '    impact: effects[choice] || (\'选择 \' + choice + \' 后沿蓝图出边继续\'),',
    '    subsequent_path: subsequentPath || choice,',
    '    created_at: new Date().toISOString(),',
    '  }',
    '}',
    'function claimError(res, stage) {',
    '  const head = res && res.verified_head',
    '  const headOk = typeof head === \'string\' && head.trim().length > 0',
    '  const expectedBranch = WORK_BRANCH || WORK',
    '  // LOC-026：候选证明绑定——宿主注入 workspace capability 的新运行，审核/测试结论',
    '  // 必须携带候选摘要。隔离节点没有 vwf_workspace 工具，候选证明由宿主在节点启动前机械',
    '  // 捕获并注入提示（模型自报仅作诊断，权威候选由宿主在 Proof 签发与集成闸门比较）。',
    '  const cand = res && res.candidate_sha256',
    '  const candOk = !A.workspace_capability || (typeof cand === \'string\' && cand.trim().length > 0)',
    '  if (res && res.verified_branch === expectedBranch && headOk && candOk) return null',
    '  let detail = stage + \' 结论校验失败：verified_branch=\' + JSON.stringify(res && res.verified_branch) + \'（应为 \' + expectedBranch + \'），verified_head=\' + JSON.stringify(head)',
    '  if (A.workspace_capability && !candOk) detail += \'，candidate_sha256=\' + JSON.stringify(cand === undefined ? null : cand) + \'（须引用宿主注入的候选证明，禁止自报或编造）\'',
    '  if (ISOLATION_GUARANTEE !== \'enforced\') detail += \'，isolation_guarantee=\' + JSON.stringify(ISOLATION_GUARANTEE) + \'（强制隔离不可用，不能签发正式独立 Proof）\'',
    '  return detail',
    '}',
    // ── LOC-031 技术预算运行时 ──
    // 激活=同节点+同输入版本；首次/格式修复/技术自环重入共用 max_attempts 预算（AC-01）。
    // Run 自动时间按节点访问区间并集统计（同段访问互不重叠；fanout 整批一个区间不重复
    // 相加；人工等待发生在段外不计入）。跨段恢复先并入冻结快照累计值。
    'function actCap(key) { return RETRY_POLICY.max_attempts + (Number(actGrants[key]) || 0) }',
    'function actRemain(key) { return Math.max(0, actCap(key) - (Number(actUsed[key]) || 0)) }',
    'function autoLimit() { return RETRY_POLICY.run_auto_time_ms + autoMsGrant }',
    'function autoUsed() { return autoMs + (openSince === null ? 0 : Math.max(0, CLOCK_NOW() - openSince)) }',

    'function inputDigest(stage, fb) { return __digest({ i: issueBlock(), g: A.guidance_text || \'\', f: fb || \'\', gl: BYID[stage].goal || \'\' }) }',
    'function autoOpen() { if (openSince === null) openSince = CLOCK_NOW() }',
    'function autoClose() { if (openSince !== null) { autoMs += Math.max(0, CLOCK_NOW() - openSince); openSince = null } }',
    'function takeActivationKey(stage) {',
    '  let key',
    // 恢复沿用冻结键的前提 = 输入与受阻时刻一致（激活 = 同节点 + 同输入版本）；业务输入
    // 修订后旧键作废，新签名走全新键与全新预算，不继承已耗用量。
    '  if (carryStage === stage && carryKey) { key = carryKey }',
    '  else if (tbAttachKey !== null && tbAttachKey.indexOf(stage + \'|\') === 0 && tbResumeDigest !== null && tbResumeDigest === inputDigest(stage, feedback)) { key = tbAttachKey; tbAttachKey = null }',
    '  else {',
    '    key = stage + \'|\' + inputDigest(stage, feedback) + \'#\' + (visitSeq++)',
    '    if (pendingGrantAttempts > 0) { actGrants[key] = (Number(actGrants[key]) || 0) + pendingGrantAttempts; pendingGrantAttempts = 0 }',
    '  }',
    '  carryStage = null',
    '  carryKey = null',
    '  return key',
    '}',

    'function agentCapStop(stage) { return { status: \'FAILED_AGENT_CAP\', stage: stage, used: agentsUsed, requested: 1, limit: AGENT_CAP, results: results, history: history } }',
    'async function modelCall(key, prompt, opts) {',
    '  // 统一调用边界：预算闸门 → 计数 → 截止判定（沙箱无定时器，超时按返回后已耗时长判定：',
    '  // 结果弃用、不再发起新调用；无法强制终止第三方调用，取消限制见快照 cancellation）。',
    '  if (actRemain(key) <= 0) return { stop: \'TECHNICAL_BUDGET_EXHAUSTED\' }',
    '  if (autoUsed() >= autoLimit()) return { stop: \'RUN_TIME_BUDGET_EXHAUSTED\' }',
    '  if (agentsUsed + 1 > AGENT_CAP) return { stop: \'AGENT_CAP\' }',
    '  agentsUsed += 1',
    '  actUsed[key] = (Number(actUsed[key]) || 0) + 1',
    '  const t0 = CLOCK_NOW()',
    '  let r',
    '  try { r = await agent(prompt, opts) } catch (e) {',
    '    const msg = String((e && e.message) || e)',
    '    const cls = /401|403|forbidden|permission|unauthorized|api key|quota|billing|not found|missing required|econnrefused/i.test(msg) ? \'fatal_error\' : \'transient_error\'',
    '    return { failure: { cls: cls, code: cls === \'fatal_error\' ? \'NON_RETRYABLE_ERROR\' : \'TRANSIENT_ERROR\', detail: msg.slice(0, 300) } }',
    '  }',
    '  const elapsed = Math.max(0, CLOCK_NOW() - t0)',
    '  if (RETRY_POLICY.attempt_timeout_ms > 0 && elapsed > RETRY_POLICY.attempt_timeout_ms) return { failure: { cls: \'timeout\', code: \'ATTEMPT_TIMEOUT\', detail: \'单次调用已耗 \' + elapsed + \'ms 超过截止 \' + RETRY_POLICY.attempt_timeout_ms + \'ms，结果弃用\' } }',
    '  if (r == null) return { failure: { cls: \'invalid_output\', code: \'INVALID_OUTPUT\', detail: \'最终回复未通过 schema 格式校验\' } }',
    '  return { value: r }',
    '}',
    'function backoffFor(used) {',
    '  const arr = Array.isArray(RETRY_POLICY.backoff_ms) ? RETRY_POLICY.backoff_ms : []',
    '  if (!arr.length) return 0',
    '  const v = Number(arr[Math.min(Math.max(0, used - 1), arr.length - 1)])',
    '  return Number.isFinite(v) && v > 0 ? v : 0',
    '}',
    'async function visitCalls(stage, key, round, entryFb, retryLogText) {',
    '  let fb = entryFb',
    '  let formatUsed = false',
    '  let visitTry = 0',
    '  for (;;) {',
    '    phase(BYID[stage].label || stage)',
    // LOC-029：每次真实调用前后输出 attempt 事件（k 与调用方 attEnd 的 AWK 配对）
    '    const __k = ++AWK',
    '    const __rk = visitTry === 0 ? (pendingRetryKind[stage] || \'normal\') : \'technical_retry\'',
    '    if (visitTry === 0) delete pendingRetryKind[stage]',
    '    visitTry++',
    '    lastAttRk = __rk',
    '    attLog({ a: \'s\', k: __k, n: stage, r: round, t: \'call\', rk: __rk })',
    '    const __gate = schemaGateBeforeAgent(stage)',
    '    if (__gate) return { failure: { cls: \'fatal_error\', code: \'SCHEMA_PROTOCOL_BLOCKED\', detail: __gate } }',
    '    const r = await modelCall(key, nodePrompt(stage, fb), nodeCallOpts(stage, round))',
    '    if (r.stop) return r',
    // #400：结构化结果非 null 但 validateNodeInstance 校验失败与 null 输出同属格式类
    // 失败，必须进入格式修复重试（原实现在此直接返回 INVALID_OUTPUT，不重试）。
    '    if (r.value !== undefined) {',
    '      const coerced = coerceStructured(r.value, BYID[stage].output && BYID[stage].output.schema)',
    '      const vErr = validateNodeInstance(stage, coerced)',
    '      if (!vErr) return { value: coerced }',
    '      r.failure = { cls: \'invalid_output\', code: \'INVALID_OUTPUT\', detail: vErr }',
    '      r.value = undefined',
    '    }',
    '    const f = r.failure',
    '    if (f.cls === \'fatal_error\' || f.cls === \'timeout\') return r',
    '    if (actRemain(key) <= 0) return r',
    '    if (f.cls === \'transient_error\') {',
    '      // WFM-616：技术重试前闭合当次尝试（仅记实失败原因，不推定未确认入队调用是否已产生模型执行）',
    '      attEnd(stage, round, \'call\', \'failed\', (f.code ? f.code + \'：\' : \'\') + (f.detail || \'暂时错误，准备重试\'), { k: __k, rk: __rk })',
    '      log((BYID[stage].label || stage) + \' 暂时错误退避 \' + backoffFor(actUsed[key]) + \'ms 重试（\' + actUsed[key] + \'/\' + actCap(key) + \'）：\' + f.detail)',
    '      await CLOCK_SLEEP(backoffFor(actUsed[key]))',
    '      continue',
    '    }',
    '    if (formatUsed) return r',
    '    attEnd(stage, round, \'call\', \'failed\', (f.code ? f.code + \'：\' : \'\') + (f.detail || \'格式校验未通过，准备重试\'), { k: __k, rk: __rk })',
    '    formatUsed = true',
    '    log((BYID[stage].label || stage) + \' \' + retryLogText)',
    '    fb = (entryFb ? entryFb + \'\\n\' : \'\') + formatRetryFb(stage, r)',
    '  }',
    '}',
    'function technicalBudgetSnapshot(activationKey) {',
    '  // 终态/续跑统一快照（AC-05）：冻结策略 + 实际消耗 + 取消能力限制',
    '  autoClose()',
    '  return {',
    '    policy: RETRY_POLICY, frozen: true,',
    '    activations: actUsed, grants: actGrants,',
    '    auto_ms: autoMs, auto_grant_ms: autoMsGrant, auto_limit_ms: autoLimit(),',
    '    cancellation: { model_call: \'best_effort\', note: \'无法强制终止第三方调用，超时后弃用其结果\' },',
    '    activation_key: activationKey || null,',
    '    resume_digest: (activationKey && BYID[String(activationKey).split(\'|\')[0]]) ? inputDigest(String(activationKey).split(\'|\')[0], feedback) : null,',
    '    carry: (carryStage !== null && carryKey) ? { stage: carryStage, key: carryKey } : null,',
    '  }',
    '}',
    'function noProgressBase(stage, outcomeValue) {',
    '  // 签名=节点+输入摘要+结果取值+预算水位：实质变化（新目标/新基线/新反馈）即新签名',
    '  return stage + \'|\' + __digest({ n: stage, d: inputDigest(stage, feedback), o: outcomeValue === undefined ? null : outcomeValue, u: budgetUsed })',
    '}',
    'function noProgressState() {',
    '  const counts = {}',
    '  if (Array.isArray(history)) for (const h of history) { if (h && typeof h.nps === \'string\') counts[h.nps] = (Number(counts[h.nps]) || 0) + 1 }',
    '  return counts',
    '}',
    'function noProgressBlockOrRecord(fromId, e) {',
    '  // 不计业务额度的回边：同一签名累计 no_progress_repeats 次且无新有效成果 → 受阻（AC-04）',
    '  if (!e || countsBudget(e)) return null',
    '  if (!(e.to === fromId || Object.prototype.hasOwnProperty.call(results, e.to))) return null',
    '  const sig = noProgressBase(fromId, e.outcome === undefined ? null : e.outcome)',
    '  const seen = Number(noProgressState()[sig]) || 0',
    '  if (seen + 1 >= RETRY_POLICY.no_progress_repeats) {',
    '    history.push({ round: round, stage: fromId, from: fromId, to: e.to, outcome: e.outcome, countRound: false, nps: sig, halted: true, reason: \'NO_PROGRESS_BLOCKED\' })',
    '    return blockedWaitingHuman(fromId, \'NO_PROGRESS_BLOCKED\', { cls: \'no_progress\', code: \'NO_PROGRESS_BLOCKED\', detail: \'签名 \' + sig + \' 已累计 \' + (seen + 1) + \' 次无新成果\' }, e, null)',
    '  }',
    '  return null',
    '}',
    'function blockedWaitingHuman(stage, reason, failure, blockedEdge, activationKey) {',
    '  // 受阻卡：预算种类/已用量/下一步 + 结构化失败分类；恢复不清零，扩容须显式 grant',
    '  const tb = technicalBudgetSnapshot(activationKey)',
    '  const why = [\'预算种类：\' + reason + \'；自动时间 \' + tb.auto_ms + \'/\' + tb.auto_limit_ms + \'ms；激活 \' + JSON.stringify(tb.activations)]',
    '  if (failure) why.push(\'失败分类：\' + failure.code + \'（\' + failure.cls + \'）\' + (failure.detail ? \'：\' + failure.detail : \'\'))',
    '  why.push(reason === \'NO_PROGRESS_BLOCKED\' ? \'下一步：提供真正的新目标/新基线后恢复，或 STOP。\' : \'下一步：以 technical_budget_grant（增量+原因）恢复；原样恢复只会再次受阻。\')',
    '  const pkg = {',
    '    why: why.join(\' \'),',
    '    current_state: JSON.stringify({ reason: reason, failure: failure || null }),',
    '    options: [{ id: \'STOP\' }, { id: \'USER_ACCEPTED\' }],',
    '    subsequent_effects: { STOP: controlOptionEffects().STOP, USER_ACCEPTED: controlOptionEffects().USER_ACCEPTED },',
    '  }',
    '  return haltWaitingHuman(stage, null, reason, blockedEdge || null, pkg, null, { failure: failure || null, activation_key: activationKey || null })',
    '}',
    // 裁决一致性（LOC-025 / WR-002）：节点在 output.consistency 声明配对表时，结构合法
    // （schema 已通过）之后、路由选择之前做同一确定性检查——表外 route/verdict、route/result
    // 组合是契约错误，不作为专业通过判断；错误携带字段与允许组合（CONTRACT_INCONSISTENT，
    // 供错误分类消费）。仅当蓝图声明 consistency 才注入检查——未声明蓝图的产物与改动前
    // 逐字节一致（旧蓝图/旧快照零迁移，只迁移新生成建设脚本）。
    ...(hasConsistencyDecl ? [
      'function contractCheck(id, res) {',
      '  const n = BYID[id]',
      '  const c = n && n.output && n.output.consistency',
      '  if (!c || typeof c !== \'object\' || !c.field || !c.pairs || typeof res !== \'object\' || res === null) return null',
      '  const raw = String(n.output.outcomePath).indexOf(\'$.\') === 0 ? String(n.output.outcomePath).slice(2) : String(n.output.outcomePath)',
      '  const key = String(readPath(res, raw))',
      '  if (!Object.prototype.hasOwnProperty.call(c.pairs, key)) return null',
      '  const expected = c.pairs[key]',
      '  const actual = readPath(res, c.field)',
      '  if (actual === expected) return null',
      '  const combos = Object.keys(c.pairs).map(function (k) { return k + \'/\' + c.pairs[k] }).join(\'、\')',
      '  const detail = \'CONTRACT_INCONSISTENT：节点 \' + (n.label || id) + \' 的 route=\' + key + \' 与 \' + c.field + \'=\' + String(actual) + \' 互相矛盾，属契约错误，不作为专业通过判断（允许的组合 route/\' + c.field + \'：\' + combos + \'）\'',
      '  return { node: id, field: c.field, route_path: n.output.outcomePath, route: readPath(res, raw) === undefined ? null : readPath(res, raw), actual: actual === undefined ? null : actual, expected: expected, allowed_combos: c.pairs, detail: detail }',
      '}',
    ] : []),
  );
  if (ebDecl) {
    lines.push(
      // ── LOC-027 评价基线运行时（仅声明 evaluationBaseline 的蓝图携带）──────────
      'function ebClaim(res) {',
      '  if (!res || typeof res !== \'object\') return null',
      '  const v = res[EB.digestField]',
      '  return (v === undefined || v === null || String(v).trim() === \'\') ? null : String(v).trim()',
      '}',
      'function ebNote(nodeId) {',
      '  const downstream = nodeId !== EB.producer',
      '  let s = \'\\n\\n【评价基线（编排冻结注入，以此为准）】活动评价基线 v\' + ebRef.version + \'：冻结副本 \' + ebRef.artifact_path + \'（\' + (ebRef.algorithm || \'sha256\') + \'=\' + ebRef.digest + (ebRef.status === \'verified\' ? \'，已经运行时按原始字节核验\' : \'，尚未经运行时核验（模型声称值）\') + \'）\'',
      '  if (ebRef.supersedes) s += \'。本基线取代 v\' + ebRef.supersedes.version + \'（旧摘要 \' + ebRef.supersedes.digest + \'）：旧基线下的 PASS 与结论不再适用，必须按本基线重新\' + (downstream ? \'执行与评估\' : \'确认\')',
      '  s += \'。只允许依据该冻结副本\' + (downstream ? \'施工/评估\' : \'工作\') + \'，原路径 \' + EB.artifact + \' 不再是权威\'',
      '  if (downstream) s += \'。最终回复的 \' + EB.digestField + \' 必须原样回填 \' + ebRef.digest + \'，与活动基线不一致的结论将在入档前被拒绝\'',
      '  return s',
      '}',
      'function ebGateError(res, nodeId) {',
      '  if (!res || typeof res !== \'object\' || nodeId === EB.producer) return null',
      '  const claim = ebClaim(res)',
      '  if (claim === null || !ebRef) return null',
      '  if (claim === String(ebRef.digest).trim()) return null',
      '  return \'结果中的 \' + EB.digestField + \'=\' + claim + \' 与活动评价基线 v\' + ebRef.version + \' 摘要 \' + ebRef.digest + \' 不一致（基线冲突）：只允许依据活动基线冻结副本 \' + ebRef.artifact_path + \' 得出结论，不得沿用其他版本基线的结论\'',
      '}',
    );
  }
  if (autoReschedule) {
    lines.push(
      'function reschedulePrompt(historyText) {',
      '  return \'【超限重调度分析】该任务已在开发循环中打回超过 \' + MAX_ROUNDS + \' 轮。历史记录：\\n\' + historyText + \'\\n必须给出 reschedule：失败归因（卡在哪个环节）、拆分建议（可独立验收的子任务列表）、人工介入建议。\\n\\n【产物】把调度结论 JSON 写入 \' + RUNDIR + \'/dispatch-result.json（允许写此文件）。\'',
      '}',
    );
  }
  lines.push(
    'let current = A.entry || \'' + (bp.entry || '') + '\'',
    'let round = A.startRound || 0',
    'let budgetUsed = Number(A.budgetUsed) || 0',
    'let maxRounds = (A.maxRounds == null || A.maxRounds === \'\') ? MAX_ROUNDS : Math.trunc(Number(A.maxRounds))',
    'if (!Number.isFinite(maxRounds) || maxRounds < 1) maxRounds = MAX_ROUNDS',
    'let decisionSeq = Math.trunc(Number(A.decisionSeq) || 0)',
    'if (!Number.isFinite(decisionSeq) || decisionSeq < 0) decisionSeq = 0',
    'let feedback = A.feedback || \'\'',
    'let explorePlanApproved = !!A.explore_plan_approved',
    ...(ebDecl ? [
      // LOC-027 评价基线运行时状态：续跑段由宿主注入已核验引用（args.evaluation_baseline）
      'let ebVer = Math.trunc(Number(A.evaluation_baseline_version) || 0)',
      'let ebRef = (A.evaluation_baseline && typeof A.evaluation_baseline === \'object\' && A.evaluation_baseline.digest !== undefined && A.evaluation_baseline.version != null) ? { run_id: TASK, version: Math.trunc(Number(A.evaluation_baseline.version) || 0), artifact_path: String(A.evaluation_baseline.artifact_path || \'\'), algorithm: String(A.evaluation_baseline.algorithm || \'sha256\'), digest: String(A.evaluation_baseline.digest), status: String(A.evaluation_baseline.status || \'verified\'), supersedes: (A.evaluation_baseline.supersedes && typeof A.evaluation_baseline.supersedes === \'object\') ? { version: Math.trunc(Number(A.evaluation_baseline.supersedes.version) || 0), digest: String(A.evaluation_baseline.supersedes.digest || \'\') } : null } : null',
      'if (ebVer === 0 && ebRef) ebVer = ebRef.version',
    ] : []),
    'const results = {}',
    'const history = A.history || []',
    'let agentsUsed = 0',
    'let choiceEvent = null',
    'let lastNode = null',
    // ── LOC-031 状态：恢复优先采用冻结快照，已耗用量不重置（AC-03）──
    'const TB_SNAP = (A.technical_budget && typeof A.technical_budget === \'object\' && !Array.isArray(A.technical_budget)) ? A.technical_budget : null',
    'function __fillMap(dst, src) { if (src && typeof src === \'object\') for (const k of Object.keys(src)) { const n = Math.trunc(Number(src[k])); if (Number.isFinite(n) && n > 0) dst[k] = n } }',
    'const actUsed = {}, actGrants = {}',
    '__fillMap(actUsed, TB_SNAP && (TB_SNAP.activations || TB_SNAP.u))',
    '__fillMap(actGrants, TB_SNAP && (TB_SNAP.grants || TB_SNAP.g))',
    'let autoMs = (TB_SNAP && Math.max(0, Number(TB_SNAP.auto_ms) || Number(TB_SNAP.m) || 0)) || 0',
    'let autoMsGrant = (TB_SNAP && Math.max(0, Number(TB_SNAP.auto_grant_ms) || Number(TB_SNAP.mg) || 0)) || 0',
    'let carryStage = (TB_SNAP && TB_SNAP.carry && typeof TB_SNAP.carry.stage === \'string\') ? TB_SNAP.carry.stage : null',
    'let carryKey = (TB_SNAP && TB_SNAP.carry && typeof TB_SNAP.carry.key === \'string\') ? TB_SNAP.carry.key : null',
    'let openSince = null',
    'let pendingGrantAttempts = 0',
    'let visitSeq = 0',
    'let tbAttachKey = (TB_SNAP && typeof TB_SNAP.activation_key === \'string\' && TB_SNAP.activation_key) ? TB_SNAP.activation_key : null',
    'let tbResumeDigest = (TB_SNAP && typeof TB_SNAP.resume_digest === \'string\' && TB_SNAP.resume_digest) ? TB_SNAP.resume_digest : null',
    'let PROTOCOL_SNAPSHOT = (A.protocol_snapshot && typeof A.protocol_snapshot === \'object\') ? A.protocol_snapshot : __SP__.freezeProtocolSnapshot({ protocol: __BP_PROTOCOL__ }, __SCRIPT_DIGEST__)',
    'if (PROTOCOL_SNAPSHOT.mode === \'legacy-unversioned\') log(\'[schema-protocol] legacy-unversioned\')',
    'else log(\'[schema-protocol] \' + JSON.stringify({ version: PROTOCOL_SNAPSHOT.protocol_version, capabilities: PROTOCOL_SNAPSHOT.required_capabilities, script_digest: PROTOCOL_SNAPSHOT.script_digest }))',
    // 历史兜底重建（未带快照的旧式续跑也不至于清零已耗技术预算）
    // LOC-030：终局命中的 outcome → $end 终止描述（循环内记录，finishRun 统一收束）
    'let endTerm = null',
    // LOC-024：节点执行台账（seq + 最新结果）与 resolved_inputs 清单（含逐节点输入模式标注）
    'let EXEC_SEQ = 0',
    'const EXEC_OF = {}',
    'const RESOLVED_INPUTS = {}',
    'function markExec(id, res) { EXEC_SEQ += 1; EXEC_OF[id] = { seq: EXEC_SEQ, node: id, result: res } }',
    'const INPUT_MODE = (function () {',
    '  const ids = Object.keys(BYID).filter(function (k) { return BYID[k].kind !== \'fanout\' })',
    '  if (!ids.length) return \'legacy\'',
    '  const declared = ids.filter(function (k) { return inputModeOf(k) === \'declared\' })',
    '  return declared.length === 0 ? \'legacy\' : (declared.length === ids.length ? \'declared\' : \'mixed\')',
    '})()',
    ...(mechanicalNodes.size ? [
      // 仅受信宿主可以注入机械结果。公开续跑结果不能提供或改写机械资格证据。
      'if (A.results && typeof A.results === \'object\') Object.keys(A.results).forEach(function (k) { if (BYID[k] && BYID[k].mechanical) return; results[k] = A.results[k]; markExec(k, A.results[k]) })',
      'for (const k of ' + JSON.stringify([...mechanicalNodes]) + ') {',
      '  if (!A.mechanical_results || !Object.prototype.hasOwnProperty.call(A.mechanical_results, k)) continue',
      '  const value = A.mechanical_results[k]',
      '  if (!value || typeof value !== \'object\' || Array.isArray(value) || validateNodeInstance(k, value)) return { status: \'TECHNICAL_FAILURE\', stage: k, detail: \'宿主机械结果不符合节点契约\', results: results, history: history }',
      '  results[k] = value; markExec(k, value)',
      '}',
    ] : ['if (A.results && typeof A.results === \'object\') Object.keys(A.results).forEach(function (k) { results[k] = A.results[k]; markExec(k, A.results[k]) })']),
    'if (A.injectHalt) {',
    '  const inj = A.injectHalt',
    '  const reason0 = mapHaltReason(inj.reason)',
    '  const allowed = reason0 === \'MAX_ROUNDS_REACHED\' ? hdDeclared() : nodeDeclaresHd(inj.node)',
    '  if (!allowed) return { status: \'ERROR\', detail: \'无蓝图声明不得升级到 Human Decision\' }',
    '}',
    'if (A.decision_id && A.user_choice) {',
    '  const choice = A.user_choice',
    '  const prior = HC_CONSUMED[A.decision_id]',
    '  if (prior && A.decision_ref) {',
    '    const dig = hcCandidateDigest(A.decision_ref)',
    '    if (prior.candidate_digest && dig && prior.candidate_digest !== dig) {',
    '      return { status: \'ERROR\', detail: \'成果在决定后已变化，须重新获得针对新版本的验收\' }',
    '    }',
    '    if (prior.completion && (choice === \'USER_ACCEPTED\' || choice === \'ACCEPT\' || choice === \'CONDITIONAL_PASS\')) {',
    '      return { status: \'DONE\', taskId: TASK, decision_id: A.decision_id, results: results, history: history, user_choice: choice, completion: prior.completion, idempotent_replay: true }',
    '    }',
    '  }',
    '  if (choice === \'STOP\') {',
    '    choiceEvent = choiceControlEvent(choice, \'STOP\')',
    '    return { status: \'STOPPED\', taskId: TASK, decision_id: A.decision_id, results: results, history: history, user_choice: choice, control_event: choiceEvent }',
    '  }',
    '  if (choice === \'USER_ACCEPTED\') {',
    '    const maxRoundsHd = A.halt_reason === \'MAX_ROUNDS_REACHED\' || history.some(function (h) { return h && (h.reason === \'MAX_ROUNDS_REACHED\' || (h.halted && h.reason === \'MAX_ROUNDS_REACHED\')) })',
    '    if (hdHasBusinessOutcomes() && !maxRoundsHd) {',
    '      const nodeId = A.entry || \'' + (bp.entry || '') + '\'',
    '      const waiting = haltWaitingHuman(nodeId, results[nodeId], \'ESCALATED_DECISION\', A.blocked_edge || null, null, A.decision_id)',
    '      if (waiting && waiting.status === \'WAITING_HUMAN\') waiting.rejected_choice = choice',
    '      return waiting',
    '    }',
    '    choiceEvent = choiceControlEvent(choice, \'USER_ACCEPTED\')',
    '    return { status: \'DONE\', taskId: TASK, decision_id: A.decision_id, results: results, history: history, user_choice: choice, control_event: choiceEvent, completion: null }',
    '  }',
    '  if (choice === \'ADD_BUDGET\') {',
    '    const blocked = A.blocked_edge',
    // #400：参数校验错误不得把逻辑运行置为 FAILED 终态——缺 blocked_edge 时回到
    // WAITING_HUMAN（复用同一 decision_id，保留可恢复现场），供调用方修正参数后重试；
    // 不返回 status=ERROR（引擎把 ERROR 映射为 FAILED 终态，阻断同一逻辑运行续跑）。
    '    if (!blocked || !blocked.to) {',
    '      const nodeId = A.entry || \'' + (bp.entry || '') + '\'',
    '      const waiting = haltWaitingHuman(nodeId, results[nodeId], \'ESCALATED_DECISION\', A.blocked_edge || null, null, A.decision_id)',
    '      if (waiting && waiting.status === \'WAITING_HUMAN\') { waiting.rejected_choice = choice; waiting.detail = \'ADD_BUDGET 需要 blocked_edge（自动边 { from, to }，续跑时宿主会从停机记录自动恢复，可省略）\' }',
    '      return waiting',
    '    }',
    '    maxRounds = maxRounds + 1',
    '    if (countsBudget(blocked)) budgetUsed++',
    // #400：文档声明的 blocked_edge 形状为 { from, to, on }（无 outcome），按该形状重建
    // blocked_edge 时不得把 outcome:undefined 写入 history——引擎的 plain-JSON 检查会拒绝
    // undefined（$.history[n].outcome: undefined is not JSON data）。仅在 outcome 存在时携带；
    // from 缺失时同样省略（缺 from 时 blocked.from 为 undefined，直接写会触发同类拒绝）。
    '    const _addBudgetEdge = { round: round, stage: blocked.from || current, to: blocked.to, countRound: countsBudget(blocked), via: \'ADD_BUDGET\' }',
    '    if (blocked.from !== undefined) _addBudgetEdge.from = blocked.from',
    '    if (blocked.outcome !== undefined) _addBudgetEdge.outcome = blocked.outcome',
    '    history.push(_addBudgetEdge)',
    '    choiceEvent = choiceControlEvent(choice, String(blocked.to))',
    '    choiceEvent.reason = \'MAX_ROUNDS_REACHED\'',
    '    choiceEvent.budget_delta = 1',
    '    choiceEvent.max_rounds_after = maxRounds',
    '    choiceEvent.budget_used = budgetUsed',
    '    current = blocked.to',
    '  } else {',
    '    const edge = EDGES.filter(function (e) {',
    '      if (!e || e.from !== HD_ID) return false',
    '      const id = e.result || (e.outcome !== undefined && e.outcome !== null && e.outcome !== \'\' ? String(e.outcome) : null)',
    '      return id === choice',
    '    })[0]',
    '    if (!edge || !edge.to) {',
    '      const nodeId = A.entry || \'' + (bp.entry || '') + '\'',
    '      const waiting = haltWaitingHuman(nodeId, results[nodeId], \'ESCALATED_DECISION\', A.blocked_edge || null, null, A.decision_id)',
    '      if (waiting && waiting.status === \'WAITING_HUMAN\') waiting.rejected_choice = choice',
    '      return waiting',
    '    }',
    '    choiceEvent = choiceControlEvent(choice, String(edge.to))',
    '    current = edge.to',
    // LOC-030（M2）：人工 REJECT = 退回重做，新一轮交付重置自动返工额度（可追溯入 history）
    '    if (MAX_ROUNDS_EXHAUSTED_BLOCKED && choice === \'REJECT\') {',
    '      budgetUsed = 0',
    '      history.push({ round: round, stage: HD_ID, from: HD_ID, to: edge.to, outcome: choice, countRound: false, via: \'REJECT_RESET\' })',
    '    }',
    '  }',
    '}',
    // LOC-031 显式提额：增量与原因必填并写入历史，禁止通用恢复清零（AC-03）
    'const GRANT = A.technical_budget_grant',
    'if (GRANT && typeof GRANT === \'object\' && !Array.isArray(GRANT)) {',
    '  const gAddA = Number(GRANT.add_attempts)',
    '  const gAddT = Number(GRANT.add_auto_time_ms)',
    '  const gReason = typeof GRANT.reason === \'string\' ? GRANT.reason.trim() : \'\'',
    '  const okA = Number.isInteger(gAddA) && gAddA > 0',
    '  const okT = Number.isInteger(gAddT) && gAddT > 0',
    '  if ((!okA && !okT) || !gReason) return { status: \'ERROR\', detail: \'technical_budget_grant 非法：须正整数 add_attempts 和/或 add_auto_time_ms + 非空 reason\' }',
    '  if (okA) {',
    '    const gKey = (TB_SNAP && typeof TB_SNAP.activation_key === \'string\' && TB_SNAP.activation_key) ? TB_SNAP.activation_key : null',
    '    if (gKey) actGrants[gKey] = (Number(actGrants[gKey]) || 0) + gAddA',
    '    else pendingGrantAttempts += gAddA',
    '  }',
    '  if (okT) autoMsGrant += gAddT',
    '  history.push({ round: round, stage: A.entry || current, via: \'TECHNICAL_BUDGET_GRANT\', add_attempts: okA ? gAddA : 0, add_auto_time_ms: okT ? gAddT : 0, reason: gReason })',
    '}',
    'while (current !== \'$end\') {',
    '  lastNode = current',
    '  const n = BYID[current]',
    '  if (!n) return { status: \'ERROR\', detail: \'未知节点：\' + current }',
    '  if (FOLDS[current]) {',
    '    const f = FOLDS[current]',
    '    const src = f.from ? results[f.from] : null',
    '    const v = src ? src[f.path] : undefined',
    '    log(\'[\' + current + \'] 分流折叠（无 LLM）：\' + f.path + \' = \' + v)',
    '    results[current] = v === true ? { [f.path]: true } : { [f.path]: false }',
    '    markExec(current, results[current])',
    '    attLog({ a: \'l\', k: ++AWK, n: current, r: round, t: \'logical\', q: results[current] })',
    '    const e = route(current, results[current], true)',
    '    if (!e) return { status: \'ERROR\', detail: \'折叠节点无出边：\' + current }',
    '    current = e.to',
    '    pwCk(current)',
    '    continue',
    '  }',
    '  if (n.manualCheck) {',
    '    if (A.approved !== true) {',
    '      const irGate = resolveNodeInputs(current)',
    '      if (irGate.errors.length) return { status: \'ERROR\', reason: \'INPUT_RESOLUTION_FAILED\', stage: current, node: current, round: round, errors: irGate.errors, detail: \'节点输入解析失败：\' + irGate.errors.map(function (e) { return e.binding + \'：\' + e.reason }).join(\'；\'), results: results, history: history, resolved_inputs: RESOLVED_INPUTS, input_mode: INPUT_MODE }',
    '      RESOLVED_INPUTS[current] = { mode: irGate.mode, items: irGate.items }',
    '      const gKey = takeActivationKey(current)',
    '      autoOpen()',
    '      const gVisit = await visitCalls(current, gKey, round, feedback, \'门禁首次结果无效 → 节点内重试一次\')',
    '      if (gVisit.stop === \'AGENT_CAP\') return agentCapStop(current)',
    '      if (gVisit.stop) return blockedWaitingHuman(current, gVisit.stop, gVisit.failure || null, null, gKey)',
    '      if (gVisit.failure) {',
    '        autoClose()',
    '        history.push({ round: round, stage: current, verdict: \'AGENT_FAILED\', reason: \'门禁节点 agent 未返回有效结果（不得以空结果挂起人工门禁）\', failure: gVisit.failure })',
    '        return { status: \'TECHNICAL_FAILURE\', stage: current, round: round, failure: gVisit.failure, technical_budget: technicalBudgetSnapshot(), detail: (BYID[current].label || current) + \' 门禁结果无效，未挂起\', results: results, history: history }',
    '      }',
    '      results[current] = gVisit.value',
    '      markExec(current, gVisit.value)',
    '      autoClose()',
    '      return { status: \'AWAITING_HUMAN_\' + current, taskId: TASK, node: current, round: round, result: gVisit.value, history: history, technical_budget: technicalBudgetSnapshot(gKey), resume: { entry: current, approved: true, startRound: round, history: history, feedback: feedback } }',
    '    }',
    '    const e = route(current, results[current], true)',
    '    if (!e) return { status: \'ERROR\', detail: \'人工裁决后无出边：\' + current }',
    '    current = e.to',
    '    continue',
    '  }',
    '  let res',
    '  let ok',
    '  let visitKey = null',
    '  if (n.kind === \'fanout\') {',
    '    const source = resolveItems(n.items, results)',
    '    if (!Array.isArray(source)) return { status: \'TECHNICAL_FAILURE\', stage: current, round: round, detail: \'fanout items 表达式 \' + n.items + \' 运行时结果必须是数组，实际：\' + valueType(source), results: results, history: history }',
    '    if (source.length > ITEM_CAP) return { status: \'FAILED_ITEM_CAP\', stage: current, actual: source.length, limit: ITEM_CAP, results: results, history: history }',
    '    if (agentsUsed + source.length > AGENT_CAP) return { status: \'FAILED_AGENT_CAP\', stage: current, used: agentsUsed, requested: source.length, limit: AGENT_CAP, results: results, history: history }',
    '    phase(n.label || current)',
    '    if (source.length === 0) log((n.label || current) + \'：items 为空数组，跳过子代理并按成功处理\')',
    '    const indexed = source.map(function (item, index) { return { item: item, index: index } })',
    '    autoOpen()',
    '    const itemResults = source.length === 0 ? [] : await pipeline(indexed, async function (entry) {',
    '      const model = MODELS[current] || {}',
    '      const itemOpts = { label: (n.label || current) + \' #\' + (entry.index + 1) + (round > 0 ? \' R\' + round : \'\') }',
      '      const isolatedItemRoute = nodeProviderRoute(current, \'node\', entry.index + 1)',
      '      itemOpts.provider = isolatedItemRoute',
    '      if (model.model) itemOpts.model = model.model',
    '      if (n.output && n.output.schema) itemOpts.schema = n.output.schema',
    '      // 工作区 cwd 同 callNode：由引擎 run 级 startReq.cwd 承载，不再逐节点传',
    '      const renderedGoal = (n.goal || \'\').split(\'{{item}}\').join(itemText(entry.item))',
    '      let itemExtra = feedback ? \'【上轮打回反馈——必须逐条修复】\\n\' + feedback : \'\'',
    // LOC-013：fanout 子代理独立 scratch 接线——有 workspace 现场时为每个 item 注入
    // 专属 scratch 路径与兄弟隔离禁令（#93 §5/§6.4 探索语义）；无现场时行为不变。
    '      if (WS) {',
    '        const __wid = current + \'-\' + (entry.index + 1)',
    '        itemExtra += \'\\n【并行子任务工作区（编排注入，必须遵守）】\\n- 你的专属 scratch 目录（工作笔记与中间产出只能写这里）：\' + WS + \'/workers/\' + __wid + \'/\\n- 禁止读取或写入其他并行子任务的 scratch 目录（workers/ 下其他子目录），也不得参考其他子任务的结论\\n- 正式交付物写入 run 产物目录：\' + RUNDIR + \'/\' + (SOURCE && WS_MODE === \'ISOLATED_READ\' ? \'\\n- 共享 source 为只读现场，禁止写入：\' + SOURCE : \'\') + \'\\n\'',
    '      }',
    // LOC-013 R2 修复：worker 提示不下发 Run 级 capability——fanout worker 无需调用
    // workspace RPC（文件直写专属 scratch / run 目录）；无凭据则任何 RPC 调用被宿主拒绝，
    // 从 RPC 面杜绝「持 Run 令牌冒用可预测 worker_id 读兄弟 scratch」（规格 E2 严格口径）。
    '      const __ik = ++AWK',
    '      const prompt = handoffPrompt(current, roleRef(n.profile) + runtimeCtx(current, itemExtra, renderedGoal, { hideCapability: true }), __ik, entry.index + 1)',
    '      itemOpts.provider = nodeProviderRoute(current, \'node\', entry.index + 1, typeof EXPLORE_HANDOFF !== \'undefined\' ? budgetUsed : round, __ik)',
    '      attLog({ a: \'s\', k: __ik, n: current, r: round, t: \'item\', i: entry.index, m: itemText(entry.item).slice(0, 512) })',
    '      const fanKey = current + \'|\' + inputDigest(current, feedback + itemText(entry.item)) + \'#\' + (visitSeq++)',
    '      const itemKey = fanKey + \'-i\' + (entry.index + 1)',
    '      let __out',
    '      for (;;) {',
    '        const __fg = schemaGateBeforeAgent(current)',
    '        if (__fg) { attLog({ a: \'e\', k: __ik, n: current, r: round, t: \'item\', i: entry.index, s: \'failed\', x: __fg }); return null }',
    '        const ir = await modelCall(itemKey, prompt, itemOpts)',
    '        if (ir.stop || ir.failure) {',
    '          if (ir.failure && ir.failure.cls === \'transient_error\' && actRemain(itemKey) > 0) {',
    '            await CLOCK_SLEEP(backoffFor(actUsed[itemKey]))',
    '            continue',
    '          }',
    '          attLog({ a: \'e\', k: __ik, n: current, r: round, t: \'item\', i: entry.index, s: \'failed\', x: ir.failure ? (\'调用失败：\' + (ir.failure.code || \'\')) : \'item 未返回有效结果\' })',
    '          return null',
    '        }',
    '        __out = ir.value === null ? null : coerceStructured(ir.value, n.output && n.output.schema)',
    '        if (__out !== null) { const __ve = validateNodeInstance(current, __out); if (__ve) { attLog({ a: \'e\', k: __ik, n: current, r: round, t: \'item\', i: entry.index, s: \'failed\', x: __ve }); return null } }',
    '        attLog(__out === null ? { a: \'e\', k: __ik, n: current, r: round, t: \'item\', i: entry.index, s: \'failed\', x: \'item 未返回有效结果\' } : { a: \'e\', k: __ik, n: current, r: round, t: \'item\', i: entry.index, s: \'completed\', q: __out })',
    '        if (__out && typeof __out === \'object\' && __out.expert_id) emitArtifactSubmit(current, round, __out.expert_id, __ik, [{ logical_name: \'research-\' + __out.expert_id + \'.md\', relative_path: \'research-\' + __out.expert_id + \'.md\', media_type: \'text/markdown\', required: true }])',
    '        return __out',
    '      }',
    '    })',
    '    autoClose()',
    '    const failedCount = itemResults.filter(function (item) { return item === null }).length',
    '    res = { total: source.length, okCount: source.length - failedCount, failedCount: failedCount, items: itemResults }',
    '    ok = !fanoutFailed(n.failOn, res.total, res.failedCount)',
    '    attLog(Object.assign({ a: \'l\', k: ++AWK, n: current, r: round, t: \'logical\', q: res }, attOf(current, res)))',
    '  } else if (n.mechanical) {',
    '    // LOC-038：机械节点零 LLM；只消费宿主预填或受控 mechanical 钩子',
    '    phase(n.label || current)',
    '    if (Object.prototype.hasOwnProperty.call(results, current)) {',
    '      res = results[current]',
    '    } else if (typeof mechanical === \'function\') {',
    '      const mechCtx = { nodeId: current, args: A, runDir: RUNDIR, workBranch: WORK_BRANCH, taskId: TASK }',
    '      const mechOut = await mechanical(String(n.mechanical), mechCtx)',
    '      res = (mechOut && mechOut.result && typeof mechOut.result === \'object\') ? mechOut.result : mechOut',
    '      if (!res || typeof res !== \'object\' || Array.isArray(res) || validateNodeInstance(current, res)) return { status: \'TECHNICAL_FAILURE\', stage: current, round: round, detail: \'机械节点 \' + current + \' 未返回有效结果\', results: results, history: history }',
    '    } else {',
    '      return { status: \'TECHNICAL_FAILURE\', stage: current, round: round, detail: \'机械节点 \' + current + \' 需要 mechanical 钩子或预填 results（\' + n.mechanical + \')\', results: results, history: history }',
    '    }',
    '    attLog(Object.assign({ a: \'l\', k: ++AWK, n: current, r: round, t: \'mechanical\', q: res }, attOf(current, res)))',
    '    ok = n.output && n.output.outcomePath ? (readPath(res, String(n.output.outcomePath).replace(/^\\$\\./, \'\')) === \'PASS\') : true',
    '  } else {',
    '    const irMain = resolveNodeInputs(current)',
    '    if (irMain.errors.length) return { status: \'ERROR\', reason: \'INPUT_RESOLUTION_FAILED\', stage: current, node: current, round: round, errors: irMain.errors, detail: \'节点输入解析失败：\' + irMain.errors.map(function (e) { return e.binding + \'：\' + e.reason }).join(\'；\'), results: results, history: history, resolved_inputs: RESOLVED_INPUTS, input_mode: INPUT_MODE }',
    '    RESOLVED_INPUTS[current] = { mode: irMain.mode, items: irMain.items }',
    '    visitKey = takeActivationKey(current)',
    '    autoOpen()',
    '    const visit = await visitCalls(current, visitKey, round, feedback, \'首次最终回复未通过格式校验 → 节点内重试一次\')',
    '    if (visit.stop === \'AGENT_CAP\') return agentCapStop(current)',
    '    if (visit.stop) return blockedWaitingHuman(current, visit.stop, null, null, visitKey)',
    '    res = visit.value === undefined ? null : visit.value',
    '    if (res === null) {',
    '      attEnd(current, round, \'call\', \'failed\', \'节点 agent 未返回有效结果\')',
    '      const failId = current',
    '      const failLabel = BYID[failId].label || failId',
    '      history.push({ round: round, stage: failId, verdict: \'AGENT_FAILED\', reason: \'节点 agent 未返回有效结果\', failure: visit.failure || null })',
    '      if (visit.failure && (visit.failure.cls === \'fatal_error\' || visit.failure.cls === \'timeout\')) {',
    '        // 不可重试错误 / 单次超时：不再发起新调用（AC-02），转结构化受阻卡',
    '        return blockedWaitingHuman(failId, visit.failure.code, visit.failure, null, visitKey)',
    '      }',
    '      if (actRemain(visitKey) <= 0) {',
    '        // 激活预算耗尽：技术自环不得再获得额外次数（AC-01），转结构化受阻卡',
    '        const etB = hasOutcomePath(n) ? routeTechnical(failId) : route(failId, null, false)',
    '        return blockedWaitingHuman(failId, \'TECHNICAL_BUDGET_EXHAUSTED\', visit.failure, (etB && etB.to !== \'$end\') ? etB : null, visitKey)',
    '      }',
    '      if (hasOutcomePath(n)) {',
    '        const et = routeTechnical(failId)',
    '        if (!et || et.to === \'$end\') return { status: \'TECHNICAL_FAILURE\', stage: failId, round: round, failure: visit.failure, technical_budget: technicalBudgetSnapshot(), results: results, history: history }',
    '        history.push({ round: round, stage: failId, from: failId, to: et.to, on: \'technical\', countRound: false })',
    '        carryStage = failId; carryKey = visitKey',
    '        current = et.to',
    '        feedback = \'【\' + failLabel + \' agent 技术失败】请重试并自查（上一轮最终回复未通过格式校验，请只输出符合本节点 output.schema 的裸 JSON）。\'',
    '        pwCk(current)',
    '        continue',
    '      }',
    '      const ef = route(failId, null, false)',
    '      if (!ef || ef.to === \'$end\') return { status: \'TECHNICAL_FAILURE\', stage: failId, round: round, failure: visit.failure, technical_budget: technicalBudgetSnapshot(), results: results, history: history }',
    '      // 技术性失败沿业务 failure 边重入：同激活预算接续（不因换边偷偷续期，AC-01）',
    '      carryStage = failId; carryKey = visitKey',
    '      current = ef.to; round++; feedback = \'【\' + failLabel + \' agent 技术失败】请重试并自查（上一轮最终回复未通过格式校验，请只输出符合本节点 output.schema 的裸 JSON）。\'; pwCk(current); continue',
    '    }',
    '    ok = n.output && n.output.successCondition ? cond(n.output.successCondition, res) : true',
    '  }',
    '  if (n.verifyBranch || (n.output && n.output.completionPath)) {',
    '    const ce = (n.verifyBranch ? claimError(res, current) : null) || completionClaimError(n, res)',
    '    if (ce) {',
    '      attEnd(current, round, \'call\', \'rejected\', ce)',
    '      if (hasOutcomePath(n)) {',
    '        const et = routeTechnical(current)',
    '        if (!et || et.to === \'$end\') return { status: \'TECHNICAL_FAILURE\', stage: current, round: round, detail: ce, technical_budget: technicalBudgetSnapshot(), results: results, history: history }',
    '        if (visitKey !== null && actRemain(visitKey) <= 0) {',
    '          // 可信度闸门重试同受激活预算约束（AC-01）：耗尽即受阻，不再自环',
    '          return blockedWaitingHuman(current, \'TECHNICAL_BUDGET_EXHAUSTED\', { cls: \'invalid_output\', code: \'CLAIM_VERIFY_FAILED\', detail: ce }, et, visitKey)',
    '        }',
    '        history.push({ round: round, stage: current, from: current, to: et.to, on: \'technical\', countRound: false })',
    '        carryStage = current; carryKey = visitKey',
    '        current = et.to',
    '        feedback = \'【\' + (n.label || current) + \' 可信度闸门失败】\' + ce',
    '        pwCk(current)',
    '        continue',
    '      }',
    '      return { status: \'TECHNICAL_FAILURE\', stage: current, round: round, detail: ce, technical_budget: technicalBudgetSnapshot(), results: results, history: history }',
    '    }',
    '  }',
    // 裁决一致性（LOC-025）：路由选择与 UAT 组装之前的同一确定性检查；矛盾结果不写入
    // results（不把矛盾结果存成有效通过证明），直接以结构化 CONTRACT_INCONSISTENT 终止。
    ...(hasConsistencyDecl ? [
      '  if (hasOutcomePath(n)) {',
      '    const cc = contractCheck(current, res)',
      '    if (cc) {',
      '      history.push({ round: round, stage: current, verdict: \'CONTRACT_INCONSISTENT\', reason: cc.detail })',
      '      return { status: \'TECHNICAL_FAILURE\', stage: current, round: round, reason: \'CONTRACT_INCONSISTENT\', detail: cc.detail, contract: cc, results: results, history: history }',
      '    }',
      '  }',
    ] : []),
    ...(hasExploreCoverage ? [
      '  if (EXPLORE_COVERAGE) {',
      '    if (current === \'orchestrate\') {',
      '      const pv = __ecValidatePlan(res, __ecExploreCtx())',
      '      if (!pv.ok) {',
      '        if (pv.kind === \'boundary\' && !explorePlanApproved) {',
      '          results[current] = res',
      '          markExec(current, res)',
      '          return haltWaitingHuman(current, res, \'EXPLORE_PLAN_COUNT_BOUNDARY\', null, __ecPlanBoundaryPkg(res, pv))',
      '        }',
      '        history.push({ round: round, stage: current, verdict: \'PLAN_REJECTED\', reason: pv.detail, code: pv.code })',
      '        return { status: \'TECHNICAL_FAILURE\', stage: current, round: round, reason: \'EXPLORE_PLAN_REJECTED\', detail: pv.detail, results: results, history: history }',
      '      }',
      '    }',
      '    if (current === \'synthesize\') {',
      '      const sv = __ecValidateSynth(res, __ecExploreCtx())',
      '      if (!sv.ok) {',
      '        history.push({ round: round, stage: current, verdict: \'EXPLORE_COVERAGE_VIOLATION\', reason: sv.detail, code: sv.code })',
      '        return { status: \'TECHNICAL_FAILURE\', stage: current, round: round, reason: \'EXPLORE_SYNTHESIS_REJECTED\', detail: sv.detail, results: results, history: history }',
      '      }',
      '    }',
      '    if (current === \'evaluate\') {',
      '      const evc = __ecValidateEval(res, __ecExploreCtx())',
      '      if (!evc.ok) {',
      '        history.push({ round: round, stage: current, verdict: \'EXPLORE_EVAL_REJECTED\', reason: evc.detail, code: evc.code })',
      '        return { status: \'TECHNICAL_FAILURE\', stage: current, round: round, reason: \'EXPLORE_EVAL_REJECTED\', detail: evc.detail, results: results, history: history }',
      '      }',
      '    }',
      '  }',
    ] : []),
    ...(ebDecl ? [
      // LOC-027 基线闸门：消费节点的摘要声明与活动基线不一致时，结果在入档前被拒绝
      // （走 technical 边重试；无 technical 出口则 TECHNICAL_FAILURE——A/B 漂移无法走完流程）
      '  {',
      '    const ge = ebGateError(res, current)',
      '    if (ge) {',
      '      const et = routeTechnical(current)',
      '      if (!et || et.to === \'$end\') return { status: \'TECHNICAL_FAILURE\', stage: current, round: round, detail: ge, results: results, history: history }',
      '      history.push({ round: round, stage: current, from: current, to: et.to, on: \'technical\', countRound: false, verdict: \'BASELINE_CONFLICT\', reason: ge })',
      '      log((n.label || current) + \' 评价基线冲突拦截：\' + ge)',
      '      current = et.to',
      '      feedback = \'【评价基线冲突——必须修复】\' + ge + \' 只允许依据活动评价基线冻结副本与其注入摘要重做本节点结论，\' + EB.digestField + \' 必须与活动基线摘要完全一致。\'',
      '      pwCk(current)',
      '      continue',
      '    }',
      '  }',
    ] : []),
    '  results[current] = res',
    '  markExec(current, res)',
    '  if (!n.mechanical) attEnd(current, round, \'call\', \'completed\', undefined, Object.assign({ q: res, rk: lastAttRk }, attOf(current, res), n.verifyBranch ? { w: { b: res.verified_branch, h: res.verified_head } } : {}, RESOLVED_INPUTS[current] ? { ri: RESOLVED_INPUTS[current] } : {}))',
    '  if (ok) emitArtifactSubmit(current, round, null, AWK)',
    '  log((n.label || current) + \' → \' + (ok ? \'通过\' : \'未通过\'))',
    '  if (A.injectHalt && A.injectHalt.node === current) {',
    '    if (!nodeDeclaresHd(current)) return { status: \'ERROR\', detail: \'无蓝图声明不得升级 Human Decision\' }',
    '    if (A.injectHalt.status === \'ROUTE_HALTED\') {',
    '      return translateRouteHalted({ status: \'ROUTE_HALTED\', reason: A.injectHalt.reason || \'HUMAN_DECISION\', node: current }, res, A.injectHalt.decision_package, A.injectHalt.blocked_edge || null)',
    '    }',
    '    return haltWaitingHuman(current, res, mapHaltReason(A.injectHalt.reason), A.injectHalt.blocked_edge || null, A.injectHalt.decision_package)',
    '  }',
    '  if (hasOutcomePath(n)) {',
    '    const e = routeOutcome(current, res)',
    '    if (!e) return { status: \'ENDED_NO_OUTCOME_EDGE\', stage: current, results: results, history: history, budgetUsed: budgetUsed, maxRounds: maxRounds }',
    ...(ebDecl ? [
      // LOC-027 冻结钩子：producer 业务放行（非 $end 出边）时递增版本并发出冻结请求行（宿主据此冻结不可变副本）
      '    if (current === EB.producer && e.to !== \'$end\') {',
      '      const claim = ebClaim(res)',
      '      if (claim === null) return { status: \'TECHNICAL_FAILURE\', stage: current, round: round, detail: \'评价基线冻结失败：\' + current + \' 业务放行但未返回 \' + EB.digestField + \'，无法建立可核验的评价基线\', results: results, history: history }',
      '      ebVer += 1',
      '      const ebPrev = ebRef',
      '      ebRef = { run_id: TASK, version: ebVer, artifact_path: RUNDIR + \'/evaluation-baselines/v\' + ebVer + \'/\' + EB.artifact, algorithm: \'sha256\', digest: claim, status: \'unverified\' }',
      '      if (ebPrev) ebRef.supersedes = { version: ebPrev.version, digest: String(ebPrev.digest) }',
      '      log(\'[eb-freeze]\' + JSON.stringify({ version: ebVer, source: RUNDIR + \'/\' + EB.artifact, copy: ebRef.artifact_path, claimed_digest: claim, supersedes: ebRef.supersedes || null }))',
      '    }',
    ] : []),
    '    log((n.label || current) + \' → \' + String(e.outcome))',
    '    const npHalt = noProgressBlockOrRecord(current, e)',
    '    if (npHalt) return npHalt',
    '    const halted = consumeOrHalt(current, res, e)',
    '    if (halted && halted.status === \'EXPLORE_BUDGET_INSUFFICIENT\') { pwCk(\'$end\'); continue }',
    '    if (halted) return halted',
    '    if (e.to === HD_ID) {',
    '      return translateRouteHalted({ status: \'ROUTE_HALTED\', reason: \'HUMAN_DECISION\', node: current }, res)',
    '    }',
    '    if (e.to === \'$end\') endTerm = endDescriptor(current, e.outcome, res)',
    '    current = e.to',
    '    pwCk(current)',
    '    continue',
    '  }',
    '  const e = route(current, res, ok)',
    '  if (!e) return { status: ok ? \'ENDED_NO_SUCCESS_EDGE\' : \'ENDED_NO_FAILURE_EDGE\', stage: current, results: results, history: history }',
    '  if (e.to === HD_ID) return haltWaitingHuman(current, res, \'ESCALATED_DECISION\', null)',
    '  if (e.on === \'failure\') {',
    '    round++',
    '    if (e.to === \'$end\') return { status: \'FAILED_AT_\' + current, stage: current, result: res, results: results, history: history }',
    '    if (round >= MAX_ROUNDS) {',
    ...(autoReschedule ? [
      '      const historyText = history.map(function (h) { return \'第 \' + h.round + \' 轮 [\' + h.stage + \'] \' + h.verdict + \'：\' + h.reason }).join(\'\\n\')',
      '      const attrKey = \'__attribution|\' + __digest({ i: issueBlock(), l: historyText.length })',
      '      autoOpen()',
      '      const ar = await modelCall(attrKey, reschedulePrompt(historyText), Object.assign(nodeCallOpts(current, round, \'attribution\'), { label: \'超限归因\', schema: { type: \'object\', properties: { reschedule: { oneOf: [{ type: \'object\', properties: { attribution: { type: \'string\' }, split: { type: \'array\', items: { type: \'string\' } }, human_action: { type: \'string\' } }, required: [\'attribution\', \'split\', \'human_action\'], additionalProperties: false }, { type: \'null\' }] }, reason: { type: \'string\' } }, required: [\'reason\'], additionalProperties: false } }))',
      '      const re = (ar && ar.value && ar.value.reschedule) ? ar.value : null',
      '      return { status: \'FAILED_MAX_ROUNDS\', taskId: TASK, rounds: MAX_ROUNDS, results: results, history: history, reschedule: re ? re.reschedule : null, technical_budget: technicalBudgetSnapshot() }',
    ] : [
      '      return { status: \'FAILED_MAX_ROUNDS\', taskId: TASK, rounds: MAX_ROUNDS, results: results, history: history, technical_budget: technicalBudgetSnapshot() }',
    ]),
    '    }',
    '    history.push({ round: round, stage: current, verdict: \'REJECTED\', reason: JSON.stringify(res) })',
    '    feedback = \'【\' + (n.label || current) + \'未通过 · 第 \' + round + \' 轮】\' + JSON.stringify(res)',
    '  } else {',
    '    feedback = \'\'',
    '  }',
    '  current = e.to',
    '  pwCk(current)',
    '}',
    // LOC-030：终局统一收束——受阻描述 → BLOCKED 返回体；完成描述 → DONE + termination
    //（completion_type 缺省时以实际完成映射回填）；无描述（历史形态）保持原 DONE 契约。
    'function finishRun() {',
    '  let completion = completionOf(lastNode)',
    '  if (results.explore_budget_exhausted && results.explore_budget_exhausted.completion_type) {',
    '    completion = { type: results.explore_budget_exhausted.completion_type, node: \'evaluate\', path: \'$.explore_budget_exhausted.completion_type\' }',
    '  }',
    '  const t = endTerm && endTerm.term ? endTerm.term : null',
    '  if (t && t.lifecycle === \'BLOCKED\') return blockedRun(t, endTerm.node, endTerm.outcome, null)',
    '  const done = { status: \'DONE\', taskId: TASK, round: round, results: results, history: history, completion: completion, budgetUsed: budgetUsed, maxRounds: maxRounds, technical_budget: technicalBudgetSnapshot(), input_mode: INPUT_MODE, resolved_inputs: RESOLVED_INPUTS }',
    '  if (t) done.termination = (!t.completion_type && completion && completion.type) ? Object.assign({}, t, { completion_type: completion.type }) : t',
    '  if (choiceEvent) { done.decision_id = A.decision_id; done.user_choice = A.user_choice; done.control_event = choiceEvent }',
    '  if (A.decision_ref && completion && completion.type) {',
    '    done.consumed_decision = { decision_id: A.decision_ref.decision_id, candidate_digest: hcCandidateDigest(A.decision_ref), completion: completion }',
    '  }',
    '  return done',
    '}',
    'return finishRun()',
  );
  // FIX-226 尺寸闸门（§9.4/§11）：内联自定义角色后编译产物超过上限 → 拒绝**自定义角色**
  // 内联并显式降级（快照记 inlined:false + 控制事件），绝不静默截断脚本；内置角色内联
  // 维持既有行为不回退（其体积已被 S6 的既有卫生命覆盖）。
  // ROLE_DEFS 在脚本中只出现这一行、且无其他消费者，故就地改写该行即可准确反映闸门结果。
  const inlineGateBytes = opts.inlineOutputLimitBytes || INLINE_ROLE_DEFS_OUTPUT_LIMIT_BYTES;
  const customIds = Object.keys(customRoleDefs).sort();
  let script = lines.join('\n');
  let degradedBySize = [];
  if (customIds.length && Buffer.byteLength(script, 'utf8') > inlineGateBytes) {
    degradedBySize = customIds;
    const i = lines.findIndex((l) => l.indexOf('const ROLE_DEFS = ') === 0);
    if (i >= 0) lines[i] = 'const ROLE_DEFS = ' + JSON.stringify(builtinRoleDefs);
    script = lines.join('\n');
  }
  // 角色元信息（§6.2/§9.2/§9.4）：身份 + 是否内联 + 内容摘要（与内联正文同源），随编译
  // 返回值交给宿主写入 Rev1 快照——回答「本 Run 用的是哪一版角色」。
  const builtinSet = new Set(builtinRoleIds);
  const roles = [...referencedProfiles].sort().map((id) => {
    const builtin = builtinSet.has(id);
    // 超尺寸闸门命中时自定义角色虽读到正文也不在内联集合内——inlined 必须反映产物实况，
    // 否则快照会宣称「已冻结」而脚本里其实没有正文。
    const content = degradedBySize.indexOf(id) >= 0 ? undefined : inlineRoleDefs[id];
    const inlined = typeof content === 'string';
    return {
      id,
      builtin,
      inlined,
      bytes: inlined ? Buffer.byteLength(content, 'utf8') : 0,
      digest: inlined ? roleContentDigest(content) : null,
      reason: inlined ? null : (degradedBySize.indexOf(id) >= 0 ? 'over_size_gate' : 'unreadable'),
    };
  });
  return { script, folds, roles };
}

// ---------- LOC-040：模板能力摘要（生成 Skill runbook，禁止全模板泛化 merge/PR） ----------
export function analyzeTemplateGuide(bp) {
  const nodes = bp.nodes || [];
  const edges = bp.edges || [];
  const closeout = nodes.find((n) => n && n.id === 'closeout');
  const uat = nodes.find((n) => n && n.id === 'uat');
  const manualNodes = nodes.filter((n) => n && n.manualCheck);
  const humanDecisionTriggers = edges
    .filter((e) => e && e.to === HUMAN_DECISION_ID && e.outcome)
    .map((e) => ({ from: e.from, outcome: e.outcome }));
  const humanDecisionRoutes = edges
    .filter((e) => e && e.from === HUMAN_DECISION_ID && e.outcome)
    .map((e) => ({ outcome: e.outcome, to: e.to }));
  const artifacts = [];
  for (const n of nodes) {
    const files = n.output && n.output.files;
    if (!files || typeof files !== 'object') continue;
    for (const [file, kind] of Object.entries(files)) {
      artifacts.push({ node: n.id, file, kind });
    }
  }
  const completionTypes = [];
  for (const n of nodes) {
    const ct = n.output && n.output.schema && n.output.schema.properties && n.output.schema.properties.completion_type;
    if (ct && Array.isArray(ct.enum)) completionTypes.push(...ct.enum);
  }
  const endOutcomes = edges
    .filter((e) => e && e.to === '$end' && e.outcome !== undefined && e.outcome !== null && e.outcome !== '')
    .map((e) => ({ from: e.from, outcome: e.outcome }));
  const closeoutGoal = closeout ? String(closeout.goal || '') : '';
  const executeGoal = (nodes.find((n) => n && n.id === 'execute') || {}).goal || '';
  const requiresMergePr =
    !!closeout &&
    /合并|PR|Draft PR|推送/.test(closeoutGoal) &&
    !/不要求.*PR|不建 PR|不要求创建 worktree\/分支\/PR/.test(String(executeGoal));
  return {
    entry: bp.entry || null,
    manualCheckNodes: manualNodes.map((n) => n.id),
    humanDecisionTriggers,
    humanDecisionRoutes,
    uatNode: uat ? uat.id : null,
    artifacts,
    completionTypes: [...new Set(completionTypes)],
    endOutcomes,
    hasCloseout: !!closeout,
    requiresMergePr,
    m2BlockedExhausted: !!(bp.control && bp.control.maxRoundsExhausted === 'BLOCKED'),
  };
}

export function buildDoneRunbookLine(bp) {
  const id = bp.id;
  if (id === 'wf-explore') {
    return '研究在 evaluate 以 PASS 或 INSUFFICIENT 结束；**不要求 merge commit 或 PR**（详见下方「模板能力摘要」）。';
  }
  if (id === 'wf-optimize') {
    return '评估 PASS 或人工 ACCEPT 后进入 closeout 写 cleanup-report；**不要求 PR**（详见下方「模板能力摘要」）。';
  }
  if (id === 'wf-diagnose') {
    return '回归通过后 closeout 写 cleanup-report；**不要求 PR 或 merge**（详见下方「模板能力摘要」）。';
  }
  if (id === 'wf-construction-full-feature') {
    return '须先经 uat→人工三态，closeout 才对已验收成果做合并/关闭；额度耗尽走 BLOCKED 而非 WAITING_HUMAN（详见下方「模板能力摘要」）。';
  }
  const a = analyzeTemplateGuide(bp);
  if (a.requiresMergePr) return 'closeout 按蓝图 goal 可能要求推送/合并 PR；以 closeout 节点 goal 为准。';
  if (a.hasCloseout) return '经 closeout 写 cleanup-report 后结束；本模板未声明 merge/PR 要求。';
  return '按终态节点业务结果结束；无统一 merge commit 要求。';
}

export function templateGuideSection(bp) {
  const a = analyzeTemplateGuide(bp);
  const lines = [
    '## 模板能力摘要（由蓝图生成；改模板须 `npm run generate`）',
    '',
    'M2 与 Portable 旧七阶段：[`docs/design/m2-vs-portable-delivery.md`](../docs/design/m2-vs-portable-delivery.md)。能力 Current/Target/Legacy：[`docs/design/workflow-capability-index.md`](../docs/design/workflow-capability-index.md)。',
    '',
    '- **入口节点**：`' + (a.entry || '（未声明）') + '`',
  ];
  if (a.manualCheckNodes.length) {
    lines.push('- **manualCheck 人工门禁**：' + a.manualCheckNodes.map((x) => '`' + x + '`').join('、'));
  }
  if (a.uatNode) {
    lines.push('- **UAT 节点**：`' + a.uatNode + '` → `$human-decision`（验收严格三态，AI 不代签）');
  } else if (a.humanDecisionTriggers.length) {
    lines.push(
      '- **$human-decision 触发**：' +
        a.humanDecisionTriggers.map((t) => '`' + t.from + '`/' + t.outcome).join('、'),
    );
    if (a.humanDecisionRoutes.length) {
      lines.push(
        '- **$human-decision 出边**：' +
          a.humanDecisionRoutes.map((r) => r.outcome + '→`' + r.to + '`').join('、'),
      );
    }
  } else {
    lines.push('- **固定人工门**：无（探索/诊断模板不在链内挂 UAT）');
  }
  if (a.artifacts.length) {
    lines.push('- **节点产物**（`output.files`）：');
    for (const art of a.artifacts) {
      lines.push('  - `' + art.node + '` → `' + art.file + '`（' + art.kind + '）');
    }
  }
  if (a.completionTypes.length) {
    lines.push('- **完成类型**（`completionPath`）：' + a.completionTypes.map((x) => '`' + x + '`').join('、'));
  } else if (a.endOutcomes.length) {
    lines.push(
      '- **直达 `$end` 的业务结果**：' +
        a.endOutcomes.map((e) => '`' + e.from + '`/' + e.outcome).join('、'),
    );
  }
  if (a.m2BlockedExhausted) {
    lines.push('- **自动返工耗尽**：`control.maxRoundsExhausted=BLOCKED`（`AUTO_REWORK_EXHAUSTED`，可恢复受阻）');
  }
  lines.push('', '### `DONE` 收口要求（本模板专属）');
  if (bp.id === 'wf-explore') {
    lines.push('- 无 closeout；`evaluate` 的 `PASS` / `INSUFFICIENT` 直达 `$end`。');
    lines.push('- **禁止**要求 merge commit、PR 或 cleanup-report 合并叙事。');
    lines.push('- `INSUFFICIENT` = 受控完成（`completion_type=INSUFFICIENT`），不是失败。');
  } else if (bp.id === 'wf-optimize') {
    lines.push('- `execute` 无 Git 前置；纯文档等非 Git 任务可完整执行。');
    lines.push('- **禁止**要求 PR 或 merge commit；收口仅 `cleanup-report.md`。');
    lines.push('- `evaluate`/`CONFIRM`/`ACCEPT` 路径见上方 $human-decision 表。');
  } else if (bp.id === 'wf-diagnose') {
    lines.push('- 回归 `PASS` 后 `closeout`；写 `cleanup-report.md`。');
    lines.push('- **禁止**要求 PR 或 merge commit。');
  } else if (bp.id === 'wf-construction-full-feature') {
    lines.push('- **禁止**跳过 `uat` 人工三态进入 `closeout`。');
    lines.push('- `closeout` 可对已验收成果执行合并/任务关闭（见蓝图 closeout.goal）。');
    lines.push('- 不得把 `USER_ACCEPTED` Decision Result 与验收 `CONDITIONAL_PASS` 混用。');
  } else if (a.requiresMergePr) {
    lines.push('- Legacy/自定义：`closeout` goal 含推送/PR 语义，以蓝图为准。');
  } else if (a.hasCloseout) {
    lines.push('- 经 `closeout` 写 `cleanup-report.md`；未声明 merge/PR。');
  } else {
    lines.push('- 无统一收口节点；按终态业务结果结束。');
  }
  return lines.join('\n');
}

// ---------- skill 包装（契约 FR-2/FR-6；runbook 覆盖全部返回状态，T-IMP-09） ----------
/** 全部蓝图均为正式内置，真源在 templates/<id>.json。 */
export function blueprintSourceRel(bpId) {
  return 'templates/' + bpId + '.json';
}

export function skillWrap(bp) {
  const src = blueprintSourceRel(bp.id);
  const hasModelNodes = (bp.nodes || []).some((node) => node && !node.mechanical);
  // 描述拼接归一（FIX-66，历史 LOC-034）：蓝图 description 多数已以句号结尾，无脑再追加「。」会产出
  // 「。。」；description 为空时也不应留下孤立的「：」分隔符。
  const desc = String(bp.description || '').trim().replace(/[。．.]+$/, '');
  const descSeg = desc ? bp.displayName + '：' + desc : bp.displayName;
  return [
    '---',
    'name: ' + bp.id,
    'description: "' + (descSeg + '。当用户说『' + bp.displayName + '』『' + bp.id + '』或用自然语言要求以该工作流完成需求时使用。').replace(/"/g, '\\"') + '"',
    '---',
    '# ' + bp.displayName + '（生成 skill）',
    '本 skill 由生成器从蓝图 `' + src + '` 编译产出（NFR-1：生成物不可手改，改蓝图重生成）。',
    '## runbook',
    '0. 启动前能力预检：只依据当前会话实际工具清单分别确认 `wf_run`、`workflow` 是否可调用；不得按本 skill 文案、安装状态或历史会话推断工具能力。',
    hasModelNodes
      ? '   - 模型工作流正式执行要求 `wf_run` 提供宿主签发的隔离路由。只有启动前预检确认当前工具清单缺少 `wf_run` 且尚未调用任何执行工具，才可判定正式路径不可用并停在启动前准备；若调用 `wf_run` 后超时、报错或未返回创建结果/Run 状态，按文末“启动结果/Run 状态未确认”边界处理。即使 `workflow` 可见，也不得将其作为模型节点的隔离执行替代。'
      : '   - `wf_run` 可用时按正式 Logical Run 契约执行；仅纯机械工作流可在启动前检查确认当前工具清单中没有 `wf_run`、尚未调用任何执行工具且 `workflow` 可调用时使用下述降级契约。',
    '   - 只有启动前预检确认没有适用执行路径、且尚未调用任何执行工具时，才停止在工作流启动之前；继续完成不依赖工作流引擎的调查、证据收集与准备，任务授权允许时可直接交付主任务中独立可完成的内容。把这些内容明确标为主任务直接交付，不伪装成节点产物或正式 Run 结果。',
    '1. 仅在有效工具路径就绪后装配 args（taskId / runDir / entry / issueBody 或 requirement / 续跑参数），见蓝图契约 `docs/design/blueprint-schema.md`；模型绑定已在编译时固化（bindings.models），运行时不传 models。optimize 类模板按需补 `resource_kind`（git / files / document / config / other）。',
    '2. 只有当前工具清单确认 `wf_run` 可调用时，才通过它起跑：`templateId` = `' + bp.id + '`，`taskId` = 任务标识（如 issue-12），其余字段照 args；由插件自身发起后，本次运行才是同一 Logical Run（分段 / 任务归属 / 完成类型齐全，看板可续跑、暂停、指导）。',
    hasModelNodes
      ? '   - 隔离要求：模型节点必须使用 `wf_run`。宿主会为每个执行段签发隔离路由；不得改用内置 `workflow` 工具直接执行编译产物。只有启动前预检确认当前清单缺少 `wf_run` 且尚未调用执行工具时，才按上述启动前准备分支继续；`wf_run` 已调用后若结果未知，只查询只读状态并按文末边界处理，不得转入启动前准备或改用内置 `workflow`。'
      : '   - 回退（仅纯机械工作流，且当前工具清单确认 `workflow` 可调用时）：只有启动前检查确认当前清单中没有 `wf_run`、且尚未调用任何执行工具，才可改用内置 `workflow` 工具执行编译产物——`script` = `.generated/' + bp.id + '/script.mjs` 全文，`meta` = `.generated/' + bp.id + '/meta.json`；并**在会话输出中显式提示「本次运行记录将退化为单段、无完成类型，且不可从看板续跑」**，不得声称记录完整。执行工具已调用后遇到错误、超时或结果未知时，只查询只读状态；不得改用内置 `workflow`。',
    '3. 仅当有效引擎返回实际 Run 状态时按状态机驱动；若执行工具已经调用，但创建结果或 Run 状态未确认，按文末“启动结果未确认”边界处理，不得归入“执行未启动”或重发启动；任何情况下都不得自行造状态：',
    '   - `AWAITING_HUMAN_<节点id>`：呈报告 + 人工确认卡；通过 → 以该门禁节点为 entry 且 approved=true 续跑（只走 success 出边）；非 true（含 false）→ 仍以同一门禁节点续跑，引擎再挂起，不走 failure。',
    '   - `WAITING_HUMAN`：呈 Decision Package（why / current_state / options / subsequent_effects）；按 `decision_id` + `user_choice` 续跑。控制类 Result：`STOP` 停止本 Run、`USER_ACCEPTED` 完成且不改写原 Outcome、`ADD_BUDGET` 显式 +1 额度并沿被拦边再走（须写入 Decision/Control Record，不得隐式恢复）。`reason=MAX_ROUNDS_REACHED` 表示自动回退额度耗尽，原 Node Business Outcome 必须原样保留。业务 Result 沿该蓝图 `$human-decision` 出边继续；无对应出边则拒绝该选择并保持等待。',
    '   - LOC-031 技术预算受阻（同样 `WAITING_HUMAN`，但 reason 不同）：`TECHNICAL_BUDGET_EXHAUSTED`（同节点同输入的技术重试耗尽 max_attempts，含格式修复与技术自环）、`NON_RETRYABLE_ERROR`（权限拒绝/必需输入缺失等不可重试错误，1 次即停）、`ATTEMPT_TIMEOUT`（单次调用截止，已尽力取消；第三方是否真正终止未验证）、`RUN_TIME_BUDGET_EXHAUSTED`（Run 自动时间超 4 小时上限，人工等待不计时）、`NO_PROGRESS_BLOCKED`（相同目标重新确认连续 2 次同签名无新成果）。结果携带 `technical_budget`（冻结策略 + 实际消耗 + 取消能力限制）与 `failure`（结构化失败分类）；恢复须携带 `resume` 全量（含 `technical_budget`），已耗预算不会自动清零。技术额度扩容唯一路径：wf_run 续跑时附 `technical_budget_grant = { add_attempts 和/或 add_auto_time_ms, reason }`（增量与原因必填，写入历史）；NO_PROGRESS 受阻的出路是提供真正的新目标/新基线（guidance / baseline），不是加额度。',
    '   - `STOPPED`：本 Run 已停止，不派生新 Run。',
    '   - `FAILED_MAX_ROUNDS`：仅旧蓝图 failure 边打回超限（过渡兼容）；新模式额度耗尽走 `WAITING_HUMAN` + `MAX_ROUNDS_REACHED`。',
    '   - `FAILED_ITEM_CAP`：fanout 项数超过单次上限 4096，缩小 items 或拆分批次后续跑；该终态在任何子代理启动前返回。',
    '   - `FAILED_AGENT_CAP`：本次运行累计子代理将超过上限 1000，缩小 fanout 或拆分工作流后续跑；该终态在本批子代理启动前返回。',
    '   - `ENDED_NO_SUCCESS_EDGE` / `ENDED_NO_FAILURE_EDGE` / `ENDED_NO_OUTCOME_EDGE` / `TECHNICAL_FAILURE`：呈原因（图缺陷/技术失败），人工介入后按需续跑。',
    '   - `ERROR`（`reason=INPUT_RESOLUTION_FAILED`）：节点输入声明解析失败（errors 逐项含 node / binding / reason），未调用该节点代理、已有节点结果原样保留；修正蓝图 inputs 声明或补齐上游产出后再续跑。',
    '   - `ROUTE_HALTED`：#77 引擎停机信号（reason=HUMAN_DECISION）。命中 `$human-decision` 时本脚本翻译为 `WAITING_HUMAN` 并装配 Decision Package，不把 `ROUTE_HALTED` 作为对外终态返回。',
    '   - `BLOCKED`（统一受阻生命周期）：环境/资料/权限暂缺或额度耗尽的**非终态受阻**，不冒充成功也不挂人工决策。`termination`={business_outcome, lifecycle, reason_code, resumable, resume_node, completion_type?}，`blocked` 携带 failed_node / rounds_used / max_rounds / last_outcome 现场。恢复同一 Run：同 taskId + `entry=<termination.resume_node>`（恢复前重检阻塞条件；不重复已完成节点）。原因码：`BUSINESS_BLOCKED`=外部条件暂缺，条件恢复后恢复；`AUTO_REWORK_EXHAUSTED`=M2 自动返工额度耗尽（人工退回后新一轮交付自动重置额度）；`NEEDS_REDEFINE`=基线需重定义，resumable=false 不可原样恢复——重新发起运行将派生新 Run 并保留旧 Run；`COMPLETION_MISSING`=脚本 DONE 但无有效完成映射，不记 COMPLETED，补证后从 resume_node 恢复。',
    '   - `DONE`：只有完成目标且材料有效才映射 COMPLETED；探索 `INSUFFICIENT` 是受控完成（完成类型显式标注证据不足）。历史无终止描述的 DONE 保留 legacy 标记，不改写为已验证完成。',
    '   - `DONE`：' + buildDoneRunbookLine(bp),
    templateGuideSection(bp),
    '## 生成信息',
    '- 蓝图：`' + src + '`',
    '- 节点：' + bp.nodes.length + ' · 边：' + bp.edges.length + ' · 最大轮次：' + ((bp.control && bp.control.maxRounds) || 9),
    '',
    '## 引擎缺失时的交付边界',
    '- 若本蓝图含模型节点，正式隔离执行路径仅在启动前工具预检确认 `wf_run` 可用时成立；若启动前确认当前清单中没有 `wf_run` 且尚未调用任何执行工具，则不启动模型工作流，也不得用内置 `workflow` 替代。若调用 `wf_run` 后结果未确认，按下一条只读查询，不转入启动前准备。纯机械蓝图仅可在启动前确认当前清单中没有 `wf_run`、尚未调用任何执行工具且 `workflow` 可调用时，按上文降级契约使用内置 `workflow`；执行工具调用后不切换引擎。',
    '- 只有尚未调用执行工具，或工具明确确认未创建 Run 时，才可说明“本工作流执行未启动”，并列出仍需引擎的工作。此结论是主任务事实说明，不是正式 Run 状态；确认未创建 Run 时，不得创建或声称 Logical Run ID、Run 状态、节点结果、lifecycle state，也不得改写成 `BLOCKED` 或 `WAITING_HUMAN`。',
    '- 执行工具已调用，但超时、报错或未返回创建结果/Run 状态时，说明“启动结果/Run 状态未确认”；保留已知 Run ID 或其他标识。若工具清单提供只读状态查询，则查询实际状态；不得重发启动、伪造状态，也不得推断 Run 不存在、UAT 尚未到达、没有正式预算记录或预算为零。',
    '- 只有确认未创建 Run 时，才可说明 `UAT` 尚未到达、没有人工签收或没有建立正式 Run 预算记录；不得声称 UAT 通过、预算为零/已记账或额度已耗尽。状态未确认时，对这些事项也应标为未确认，不得推断。',
    '- 交付引擎无关准备的实际材料与证据，并把控制权交回主任务；不得将本分支标记为 `DONE`，不得声称 `EVALUATION_PASSED`、`USER_ACCEPTED`、`INSUFFICIENT` 或其他完成类型。',
    '- 不得在本地执行编译脚本或模拟角色、隔离路由、fanout、回合、Run 状态、UAT、预算或正式产物。'
  ].join('\n');
}

// ---------- meta 组装（三处共用：generateAll / generateUserSkill / CLI compile） ----------
export function buildMeta(bp) {
  return { name: 'vwf-' + bp.id, description: bp.displayName, phases: bp.nodes.map((n) => ({ title: n.label || n.id })) };
}

/**
 * 递归收集 templates/ 下所有蓝图 JSON。
 * 递归收集 templates/ 下所有蓝图 JSON；往更深或新目录放蓝图也不会被漏掉。
 */
export function listBlueprintJsonFiles(templatesDir) {
  const out = [];
  if (!fs.existsSync(templatesDir)) return out;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (entry.name.endsWith('.json')) out.push(p);
    }
  };
  walk(templatesDir);
  return out.sort();
}

// ---------- 生成（纯函数） ----------
export function generateAll(templatesDir) {
  const files = new Map();
  const report = [];
  const tpls = listBlueprintJsonFiles(templatesDir);
  for (const abs of tpls) {
    const f = path.basename(abs);
    let bp;
    try {
      bp = JSON.parse(fs.readFileSync(abs, 'utf8'));
    } catch (e) {
      report.push({ id: f.replace(/\.json$/, ''), ok: false, errors: [{ at: '$', message: 'JSON 解析失败：' + e.message }] });
      continue;
    }
    const v = validateBlueprint(bp);
    if (!v.ok) {
      report.push({ id: bp.id || f, ok: false, errors: v.errors });
      continue;
    }
    const dsh = compileBlueprint(bp);
    const vwf = projectToVwf(bp);
    const skill = skillWrap(bp);
    const rel = (p) => bp.id + '/' + p;
    files.set(rel('script.mjs'), dsh.script);
    files.set(rel('vwf-dsl.json'), JSON.stringify(vwf, null, 2) + '\n');
    files.set(rel('SKILL.md'), skill);
    files.set(rel('meta.json'), JSON.stringify(buildMeta(bp), null, 2) + '\n');
    // bundleRoles：角色随模板自包含分发（默认工作流等用户级内置模板）——
    // 把仓库 dsh/roles/*.md 复制进生成目录，syncBuiltins 随之同步到宿主根
    if (bp.bundleRoles) {
      const rolesSrc = path.join(path.dirname(templatesDir), 'dsh', 'roles');
      let roleFiles;
      try {
        roleFiles = fs.readdirSync(rolesSrc).filter((f) => f.endsWith('.md')).sort();
      } catch (e) {
        roleFiles = null;
      }
      if (!roleFiles || roleFiles.length === 0) {
        report.push({ id: bp.id, ok: false, errors: [{ at: '$.bundleRoles', message: 'bundleRoles=true 但角色源目录缺失或为空：' + rolesSrc }] });
        continue;
      }
      for (const rf of roleFiles) files.set(rel('roles/' + rf), fs.readFileSync(path.join(rolesSrc, rf), 'utf8'));
    }
    report.push({ id: bp.id, ok: true, nodes: v.counts.nodes, edges: v.counts.edges, folds: Object.keys(dsh.folds), scriptBytes: dsh.script.length });
  }
  return { files, report };
}

// ---------- 用户模板 → 自包含 skill 三件套（T-03 save 即闭环；vwf.save 经 CLI 调用） ----------
export function generateUserSkill(bp, opts = {}) {
  const dsh = compileBlueprint(bp, opts);
  const meta = Object.assign({}, buildMeta(bp), { managedBy: 'dsh-visual-workflow', templateId: bp.id });
  return new Map([
    ['SKILL.md', skillWrap(bp)],
    ['script.mjs', dsh.script],
    ['meta.json', JSON.stringify(meta, null, 2) + '\n'],
  ]);
}

// ---------- 内置角色定义捆绑（issue-81：Codex PR#124 第三轮 P1，评论 3889725489）----------
// 自定义工作流（user skill）在产品工作区运行时，工作区通常没有 dsh/roles/ 树。
// generateUserSkill 只产出三件套，没有 roles/ 目录，导致 compileViaPipeline 不带 roleDir，
// 运行时 roleRef 让 agent 读 dsh/roles/<profile>.md 却找不到——新增的 7 个内置角色
// （requirements/designer/evaluator/diagnose/orchestrator/researcher/synthesizer）
// 在自定义工作流里实际无法运行。修复：save 闭环时把蓝图节点引用到的角色文件随 skill
// 一起写到 roles/ 子目录，compileViaPipeline 命中即带出 roleDir，运行时自包含。
// 角色源缺失或某角色文件不存在时静默跳过——可能是自定义角色（运行时按工作区 dsh/roles 解析）。
const DEFAULT_ROLES_DIR = path.join(__dirname, '..', 'dsh', 'roles')
// 注意命名误导（保留导出名以兼容既有调用与测试）：本函数打包的是「蓝图引用且角色
// 文件存在」的全部角色，**包含自定义角色**——绝不能误
// 改为仅过滤内置，否则用户 skill 的历史自定义角色自包含行为会回归。语义实现已收敛进
// role-library.cjs 的 collectReferencedRoleFiles（单一实现）。
export function collectBuiltinRoles(bp, rolesDir = DEFAULT_ROLES_DIR, io = fs) {
  return collectReferencedRoleFiles(bp, rolesDir, io)
}

// ---------- 技能目录归属校验（A2：防止保存/删除覆盖或误删独立技能） ----------
// 返回 'missing'（目标不存在）| 'managed'（确由当前工作流模板生成）| 'foreign'（独立技能/软链/其他文件）
export function inspectSkillOwnership(dir, id, io = fs) {
  const statFn = typeof io.lstatSync === 'function' ? io.lstatSync : io.statSync;
  let st = null;
  try { st = statFn(dir); } catch (e) { return 'missing'; }
  if (!st || (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) || !st.isDirectory()) return 'foreign';
  for (const rel of ['SKILL.md', 'script.mjs', 'meta.json']) {
    let fst = null;
    try { fst = statFn(path.join(dir, rel)); } catch (e) { return 'foreign'; }
    if (!fst || (typeof fst.isSymbolicLink === 'function' && fst.isSymbolicLink()) || !fst.isFile()) return 'foreign';
  }
  try {
    const meta = JSON.parse(io.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    if (!meta || typeof meta !== 'object') return 'foreign';
    if (meta.managedBy !== undefined) {
      return (meta.managedBy === 'dsh-visual-workflow' && (meta.templateId === id || meta.name === 'vwf-' + id)) ? 'managed' : 'foreign';
    }
    // 兼容历史版本生成的用户工作流技能（无 managedBy 字段但带 vwf-<id> meta + phases）
    return (meta.name === 'vwf-' + id && Array.isArray(meta.phases)) ? 'managed' : 'foreign';
  } catch (e) {
    return 'foreign';
  }
}

function collectUserSkillRoles(bp, builtinRolesDir, customRolesDirs, io) {
  const dirs = (Array.isArray(customRolesDirs) ? customRolesDirs : [customRolesDirs]).filter((d) => d && d !== builtinRolesDir);
  if (!dirs.length) {
    return collectBuiltinRoles(bp, builtinRolesDir, io);
  }
  const out = new Map();
  const builtinSet = new Set(builtinRoleIdsCached());
  const profiles = new Set((bp && Array.isArray(bp.nodes) ? bp.nodes : []).map((n) => n && n.profile).filter(Boolean));
  for (const profile of profiles) {
    let content = null;
    if (builtinSet.has(profile)) {
      content = readRoleFileSafe(builtinRolesDir, profile, io);
    } else {
      for (const dir of dirs) {
        content = readRoleFileSafe(dir, profile, io);
        if (content != null) break;
      }
      if (content == null) content = readRoleFileSafe(builtinRolesDir, profile, io);
    }
    if (content != null) out.set('roles/' + profile + '.md', content);
  }
  return out;
}

function removeTreeSafe(dir, io = fs) {
  const stFn = typeof io.lstatSync === 'function' ? io.lstatSync : io.statSync;
  let entries = [];
  try { entries = io.readdirSync(dir); } catch (e) { return; }
  for (const f of entries) {
    const p = path.join(dir, f);
    let st = null;
    try { st = stFn(p); } catch (e) { continue; }
    if (st && !(typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) && st.isDirectory()) removeTreeSafe(p, io);
    else { try { io.unlinkSync(p); } catch (e) {} }
  }
  try { io.rmdirSync(dir); } catch (e) {}
}

// ---------- 用户 skill 原子写盘（候选四 T-IMP-14） ----------
// 失败零残留：先写暂存目录 → 原子换入（同父目录 rename）→ 任一步失败清理暂存并报错。
// 更新场景（A1）：先将旧受管目录改名备份，再换入新目录；换入失败立刻恢复旧目录，绝不丢旧技能。
// 当传入 opts.keepBackupPath 时保留旧技能原始备份，供调用方在最终模板落盘成功后再清理，
// 或在落盘失败时经 restoreUserSkill 原样字节恢复。
// 归属守卫（A2）：目标目录已存在且不是当前工作流生成的受管技能（如独立技能）时明确拒绝。
// io 可注入（测试用）；删除用 unlink/rmdir（避免宿主 NODE_OPTIONS safe-delete 钩子）。
// rolesDir 可注入（测试用）：默认 <repo>/dsh/roles/，save 闭环时捆绑蓝图引用的内置角色定义
// （issue-81：Codex PR#124 第三轮 P1，评论 3889725489——产品工作区无 dsh/roles/ 时
// 自定义工作流仍可运行）。
export function writeUserSkill(bp, skillDir, io = fs, rolesDir = DEFAULT_ROLES_DIR, opts = {}) {
  const finalDir = path.join(path.resolve(skillDir), bp.id);
  const stage = finalDir + '.tmp-' + process.pid + '-' + Date.now();
  const keepBackup = Boolean(opts && opts.keepBackupPath);
  const backup = keepBackup
    ? path.resolve(opts.keepBackupPath)
    : (finalDir + '.bak-' + process.pid + '-' + Date.now());
  if (keepBackup) {
    if (path.dirname(backup) !== path.dirname(finalDir) || backup === finalDir) {
      return { ok: false, error: '备份路径必须与目标技能同目录且不与目标路径相同：' + backup };
    }
    const stFn = typeof io.lstatSync === 'function' ? io.lstatSync : io.statSync;
    let bakExists = false;
    try { stFn(backup); bakExists = true; } catch (e) {}
    if (bakExists) return { ok: false, error: '备份路径已存在，已拒绝覆盖：' + backup };
  }
  const customRolesDirs = Array.isArray(opts && opts.customRolesDirs)
    ? opts.customRolesDirs.filter(Boolean)
    : (opts && opts.customRolesDir ? [opts.customRolesDir] : []);
  const ownership = inspectSkillOwnership(finalDir, bp.id, io);
  if (ownership === 'foreign') {
    return { ok: false, code: 'SKILL_CONFLICT', error: '目标技能目录已存在且不是当前工作流生成的受管技能（疑似独立技能），已拒绝覆盖：' + bp.id };
  }
  if (opts && opts.isNew === true && ownership !== 'missing') {
    return { ok: false, code: 'SKILL_CONFLICT', error: '新建工作流与已有技能目录撞名，已拒绝覆盖：' + bp.id };
  }
  let movedOld = false;
  try {
    io.mkdirSync(stage, { recursive: true });
    const compileOpts = customRolesDirs.length ? { builtinRolesDir: rolesDir, customRolesDirs } : { rolesDir };
    const base = generateUserSkill(bp, compileOpts);
    // issue-81 & A5：捆绑蓝图引用的内置（权威快照）与会话项目自定义角色定义
    for (const [rel, content] of collectUserSkillRoles(bp, rolesDir, customRolesDirs, io)) base.set(rel, content);
    for (const [rel, content] of base) {
      const p = path.join(stage, rel)
      io.mkdirSync(path.dirname(p), { recursive: true })
      io.writeFileSync(p, content)
    }
    if (ownership === 'managed') {
      io.renameSync(finalDir, backup);
      movedOld = true;
    }
    io.renameSync(stage, finalDir);  // 同父目录 rename = 原子换入
    movedOld = false;
    if (ownership === 'managed' && !keepBackup) removeTreeSafe(backup, io);
    return { ok: true, dir: finalDir, backupDir: (ownership === 'managed' && keepBackup) ? backup : null };
  } catch (e) {
    let restoreErr = '';
    if (movedOld) {
      try { io.renameSync(backup, finalDir); } catch (e2) {
        restoreErr = '；且旧技能恢复失败（备份保留于 ' + backup + '）：' + String((e2 && e2.message) || e2);
      }
    }
    removeTreeSafe(stage, io);       // 失败零残留：清理暂存与已写文件
    return { ok: false, error: String((e && e.message) || e) + restoreErr };
  }
}

// ---------- A1：从原始受管技能备份原样恢复（避免重编译丢失旧字节/已删除自定义角色） ----------
export function restoreUserSkill(targetDir, id, backupDir, io = fs) {
  const dir = path.resolve(targetDir);
  const bak = path.resolve(backupDir);
  if (path.basename(dir) !== id) {
    return { ok: false, error: '技能目录名与模板 id 不一致：' + dir + ' vs ' + id };
  }
  if (bak === dir) {
    return { ok: false, error: '备份目录不能与目标技能目录相同：' + bak };
  }
  if (inspectSkillOwnership(bak, id, io) !== 'managed') {
    return { ok: false, error: '原始备份目录缺失或不是当前工作流受管技能：' + bak };
  }
  const curOwn = inspectSkillOwnership(dir, id, io);
  if (curOwn === 'foreign') {
    return { ok: false, error: '目标目录不是当前工作流受管技能，已拒绝覆盖恢复：' + dir };
  }
  const trash = dir + '.rb-' + process.pid + '-' + Date.now();
  let movedCur = false;
  try {
    if (curOwn === 'managed') {
      io.renameSync(dir, trash);
      movedCur = true;
    }
    io.renameSync(bak, dir);
    movedCur = false;
    if (curOwn === 'managed') removeTreeSafe(trash, io);
    return { ok: true, restored: true, dir };
  } catch (e) {
    let revertErr = '';
    if (movedCur) {
      try { io.renameSync(trash, dir); } catch (e2) {
        revertErr = '；回退暂存目录亦失败：' + String((e2 && e2.message) || e2);
      }
    }
    return { ok: false, error: String((e && e.message) || e) + revertErr };
  }
}

// ---------- 生成物比对与孤儿清理（LOC-006：单一权威，generate CLI 与 validate 步骤② 共用） ----------

function readGeneratedDir(outDir, { platform = process.platform } = {}) {
  if (!fs.existsSync(outDir)) return null;
  // 只在 Windows 上将路径分隔符 `\` 归一为 POSIX 键 `/`；POSIX 上文件名允许包含字面 `\`，
  // 不可将其改写成 `/`，否则顶层 `a\b` 会与嵌套 `a/b` 键碰撞而掩盖多余产物。
  const normalizeKey = platform === 'win32' ? (f) => f.replace(/\\/g, '/') : (f) => f;
  return new Map(
    fs.readdirSync(outDir, { recursive: true })
      .filter((f) => fs.statSync(path.join(outDir, f)).isFile())
      .map((f) => [normalizeKey(f), fs.readFileSync(path.join(outDir, f), 'utf8')])
  );
}

/**
 * 三态 diff：missing = map 有磁盘无（将新增）；extra = 磁盘有 map 无（孤儿，由 prune 收敛）；
 * changed = 两侧都有但内容不同（生成物过期或手改）。
 */
export function compareGeneratedFiles(files, outDir, opts) {
  const disk = readGeneratedDir(outDir, opts);
  if (!disk) return { missing: [...files.keys()], extra: [], changed: [] };
  const missing = [];
  const extra = [];
  const changed = [];
  for (const [k, v] of files) {
    if (!disk.has(k)) missing.push(k);
    else if (disk.get(k) !== v) changed.push(k);
  }
  for (const k of disk.keys()) if (!files.has(k)) extra.push(k);
  return { missing, extra, changed };
}

/**
 * 清理孤儿产物目录：outDir 下目录名不在当前 files map 顶层 id 集内的整目录移除
 * （.generated 本为生成物目录，仓库规则禁手改）。返回被移除的目录名。
 */
export function pruneGenerated(files, outDir) {
  const removed = [];
  if (!fs.existsSync(outDir)) return removed;
  const liveIds = new Set([...files.keys()].map((f) => f.split('/')[0]));
  for (const entry of fs.readdirSync(outDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || liveIds.has(entry.name)) continue;
    fs.rmSync(path.join(outDir, entry.name), { recursive: true, force: true });
    removed.push(entry.name);
  }
  return removed;
}

// ---------- CLI（薄壳：参数解析 + 写盘 + 幂等比对，T-IMP-10 接入 validate） ----------
function writeAll(files, outDir) {
  for (const [rel, content] of files) {
    const p = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
}

function main() {
  // 子命令 user：node scripts/generate.mjs user <蓝图json路径> <skill输出目录> [--custom-roles-dir <dir>] [--new] [--keep-backup <backupDir>]
  //   —— vwf.save 落盘后同步生成自包含 skill 三件套（T-03 save 即闭环）
  if (process.argv[2] === 'user') {
    const rest = process.argv.slice(3);
    const pos = [];
    const customRolesDirs = [];
    let isNew = false;
    let keepBackupPath = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--custom-roles-dir' && rest[i + 1]) { customRolesDirs.push(path.resolve(rest[++i])); continue; }
      if (rest[i] === '--keep-backup' && rest[i + 1]) { keepBackupPath = path.resolve(rest[++i]); continue; }
      if (rest[i] === '--new') { isNew = true; continue; }
      pos.push(rest[i]);
    }
    const [bpPath, skillDir] = pos;
    if (!bpPath || !skillDir) {
      console.error('用法：node scripts/generate.mjs user <蓝图json路径> <skill输出目录> [--custom-roles-dir <dir>] [--new] [--keep-backup <backupDir>]');
      process.exit(1);
    }
    const bp = JSON.parse(fs.readFileSync(path.resolve(bpPath), 'utf8'));
    const v = validateBlueprint(bp);
    if (!v.ok) {
      console.error('❌ 蓝图校验失败：' + v.errors.map((e) => e.at + ' ' + e.message).join('；'));
      if (v.warnings.length) console.error('⚠️ ' + v.warnings.join('；'));
      process.exit(1);
    }
    // 原子写盘（候选四 T-IMP-14 + A1/A2/A5）：归属守卫 + 暂存 + 备份换入，失败保留旧技能
    const r = writeUserSkill(bp, skillDir, fs, DEFAULT_ROLES_DIR, { customRolesDirs, isNew, keepBackupPath });
    if (!r.ok) {
      console.error('❌ 用户 skill 生成失败（已清理，无残留）：' + r.error);
      process.exit(1);
    }
    console.log('✅ 用户 skill 已生成：' + r.dir);
    if (v.warnings.length) console.log('⚠️ ' + v.warnings.join('；'));
    return;
  }

  // 子命令 restore-user：node scripts/generate.mjs restore-user <skill目录路径> <模板id> <备份目录路径>
  //   —— A1：最终模板写入失败时从原始受管技能备份原样字节恢复
  if (process.argv[2] === 'restore-user') {
    const [targetDir, id, backupDir] = process.argv.slice(3);
    if (!targetDir || !id || !backupDir) {
      console.error('用法：node scripts/generate.mjs restore-user <skill目录路径> <模板id> <备份目录路径>');
      process.exit(1);
    }
    const r = restoreUserSkill(targetDir, id, backupDir, fs);
    if (!r.ok) {
      console.error('❌ 受管技能原样恢复失败：' + r.error);
      process.exit(1);
    }
    console.log(JSON.stringify(r));
    return;
  }

  // 子命令 detach-user：node scripts/generate.mjs detach-user <skill目录路径> <模板id> --to <隔离目录路径>
  //   —— A7：只做一次原子 rename 把「完整」受管技能目录摘到隔离目录，不删除任何内容。
  //      调用方（宿主）在模板删除成功后再 purge 隔离目录；模板删除失败则用 restore-user 原样换回。
  //      因此隔离目录永远是一份完整备份，绝不会出现「已部分删除的目录被当作回滚备份」。
  if (process.argv[2] === 'detach-user') {
    const rest = process.argv.slice(3);
    const pos = [];
    let toDir = null;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--to' && rest[i + 1]) { toDir = path.resolve(rest[++i]); continue; }
      pos.push(rest[i]);
    }
    const [targetDir, id] = pos;
    if (!targetDir || !id || !toDir) {
      console.error('用法：node scripts/generate.mjs detach-user <skill目录路径> <模板id> --to <隔离目录路径>');
      process.exit(1);
    }
    const dir = path.resolve(targetDir);
    if (path.basename(dir) !== id) {
      console.error('❌ 技能目录名与模板 id 不一致：' + dir + ' vs ' + id);
      process.exit(1);
    }
    if (toDir === dir || path.dirname(toDir) !== path.dirname(dir)) {
      console.error('❌ 隔离目录必须与目标技能同父目录且不是同一路径：' + toDir);
      process.exit(1);
    }
    const ownership = inspectSkillOwnership(dir, id, fs);
    if (ownership === 'missing') {
      console.log(JSON.stringify({ ok: true, detached: false, reason: 'missing', dir }));
      return;
    }
    if (ownership !== 'managed') {
      console.log(JSON.stringify({ ok: true, detached: false, reason: 'foreign', dir }));
      return;
    }
    let taken = false;
    try { fs.lstatSync(toDir); taken = true; } catch (e) { if (e.code !== 'ENOENT') taken = true; }
    if (taken) {
      console.error('❌ 隔离目录已存在，已拒绝覆盖：' + toDir);
      process.exit(1);
    }
    try {
      fs.renameSync(dir, toDir);   // 同父目录 rename = 原子摘下，内容完整
    } catch (e) {
      console.error('❌ 受管技能摘除失败（正式目录未改动）：' + String((e && e.message) || e));
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, detached: true, dir, trash: toDir }));
    return;
  }

  // 子命令 purge-user：node scripts/generate.mjs purge-user <隔离目录路径>
  //   —— A7：仅在模板与技能两侧都已提交后清理隔离目录。清理失败返回非零但不影响已提交状态，
  //      残件保留在隔离路径等待重试；绝不再把隔离目录移回正式路径。
  if (process.argv[2] === 'purge-user') {
    const target = process.argv[3];
    if (!target) {
      console.error('用法：node scripts/generate.mjs purge-user <隔离目录路径>');
      process.exit(1);
    }
    const dir = path.resolve(target);
    let exists = false;
    try { fs.lstatSync(dir); exists = true; } catch (e) { if (e.code !== 'ENOENT') exists = true; }
    if (!exists) {
      console.log(JSON.stringify({ ok: true, purged: false, reason: 'missing', dir }));
      return;
    }
    removeTreeSafe(dir, fs);
    let still = false;
    try { fs.lstatSync(dir); still = true; } catch (e) { if (e.code !== 'ENOENT') still = true; }
    if (still) {
      console.error('❌ 隔离目录清理未完成，残件保留待重试：' + dir);
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, purged: true, dir }));
    return;
  }

  // 子命令 remove-user：node scripts/generate.mjs remove-user <skill目录路径> <模板id>
  //   —— A2/A7 兼容入口：原子摘下完整目录后立即清理；清理失败保留隔离残件并返回非零，
  //      绝不把已部分清理的目录移回正式路径。
  if (process.argv[2] === 'remove-user') {
    const [targetDir, id] = process.argv.slice(3);
    if (!targetDir || !id) {
      console.error('用法：node scripts/generate.mjs remove-user <skill目录路径> <模板id>');
      process.exit(1);
    }
    const dir = path.resolve(targetDir);
    if (path.basename(dir) !== id) {
      console.error('❌ 技能目录名与模板 id 不一致：' + dir + ' vs ' + id);
      process.exit(1);
    }
    const ownership = inspectSkillOwnership(dir, id, fs);
    if (ownership === 'missing') {
      console.log(JSON.stringify({ ok: true, removed: false, reason: 'missing', dir }));
      return;
    }
    if (ownership !== 'managed') {
      console.log(JSON.stringify({ ok: true, removed: false, reason: 'foreign', dir }));
      return;
    }
    const trash = dir + '.rm-' + process.pid + '-' + Date.now();
    try {
      fs.renameSync(dir, trash);   // 先原子摘下完整目录
    } catch (e) {
      console.error('❌ 受管技能摘除失败（正式目录未改动）：' + String((e && e.message) || e));
      process.exit(1);
    }
    removeTreeSafe(trash, fs);
    let still = false;
    try { fs.lstatSync(trash); still = true; } catch (e) { if (e.code !== 'ENOENT') still = true; }
    if (still) {
      console.error('❌ 隔离目录清理未完成（残件保留待重试，正式路径已摘除）：' + trash);
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, removed: true, dir }));
    return;
  }

  // 子命令 compile：
  //   node scripts/generate.mjs compile <蓝图json路径>
  //   node scripts/generate.mjs compile --inline '<蓝图json>'
  //   —— 统一编译器管道兜底（候选一 T-IMP-12）：宿主 vwf 侧临时图/编辑器实时查看
  //   经 CLI 取译文。宿主先做 DSL 校验（validateDsl），此处不重复校验（保持行为对齐）。
  //   stdout 输出 JSON：{ ok:true, script, meta } 或 { ok:false, error }。
  if (process.argv[2] === 'compile') {
    const rest = process.argv.slice(3);
    let inline = false;
    const customRolesDirs = [];
    const pos = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--inline') { inline = true; continue; }
      if (rest[i] === '--custom-roles-dir' && rest[i + 1]) { customRolesDirs.push(path.resolve(rest[++i])); continue; }
      pos.push(rest[i]);
    }
    const src = pos[0];
    if (!src) {
      console.error('用法：node scripts/generate.mjs compile <蓝图json路径> | compile --inline \'<蓝图json>\'');
      process.exit(1);
    }
    let bp;
    try {
      bp = JSON.parse(inline ? src : fs.readFileSync(path.resolve(src), 'utf8'));
    } catch (e) {
      console.error(JSON.stringify({ ok: false, error: '蓝图解析失败：' + e.message }));
      process.exit(1);
    }
    try {
      const { script, roles } = compileBlueprint(bp, customRolesDirs.length ? { customRolesDirs } : {});
      // FIX-226：随译文返回角色元信息（身份/内联与否/内容摘要），宿主据此写 Rev1 快照
      // 并在降级时留控制事件。
      console.log(JSON.stringify({ ok: true, script, meta: buildMeta(bp), roles }));
    } catch (e) {
      console.error(JSON.stringify({ ok: false, error: '编译失败：' + String((e && e.message) || e) }));
      process.exit(1);
    }
    return;
  }

  const tplDir = process.argv[2] || DEFAULT_TPL_DIR;
  const outDir = process.argv[3] || DEFAULT_OUT_DIR;
  const hadDisk = fs.existsSync(outDir);
  const { files, report } = generateAll(tplDir);
  const diff = compareGeneratedFiles(files, outDir);
  writeAll(files, outDir);
  const pruned = pruneGenerated(files, outDir);
  // 幂等报告（LOC-006：比对单一权威；孤儿产物已由 prune 就地收敛）
  const idemReason = diff.missing.length ? '新增文件：' + diff.missing[0]
    : diff.extra.length ? '缺失文件：' + diff.extra[0] + '（孤儿产物已清理）'
    : diff.changed.length ? '内容不一致：' + diff.changed[0] + '（生成物过期或手改，已重建）'
    : null;
  for (const r of report) {
    if (r.ok) console.log('✅ ' + r.id + '：' + r.nodes + ' 节点 / ' + r.edges + ' 边' + (r.folds.length ? ' / 折叠：' + r.folds.join(',') : ''));
    else { console.log('❌ ' + r.id + '：' + r.errors.map((e) => e.at + ' ' + e.message).join('；')); }
  }
  if (pruned.length) console.log('🧹 清理孤儿产物目录：' + pruned.join('、'));
  if (hadDisk) console.log(idemReason ? '⚠️ ' + idemReason : '✅ 幂等：生成物与上次一致');
  if (report.some((r) => !r.ok)) process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
