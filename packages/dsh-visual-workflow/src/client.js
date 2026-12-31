// ─────────────────────────────────────────────────────────────────────────────
// visual-workflow · CLIENT 半（pkg-20，编辑模块 Gold-Band 对齐版）
//
// 参考 Gold-Band《工作流编辑器》（web/src/components/WorkflowEditor.tsx +
// workflowGraph.ts）对 pkg-19 的编辑模块做整体改造：
//
//  画布（对应 ReactFlow 画布 + workflowGraph 布局）
//   - 自动分层布局（success 主链最长路分层，LR），节点保持安全间距且不可手拖；
//     回退边与跨节点边统一走上方外围车道，标签随车道路径避让节点内容
//   - 节点卡片 220x66（圆角 14、label + 类型小字、入口徽标）、$end 虚线圆形
//     终止节点、左右连接把手；边带流动虚线动画 + 箭头；成功/业务 outcome 边
//     标签为蓝色（outcome 边标签显示 outcome 名）、失败为红色、技术重试为
//     中性灰、选中为主文字色加粗
//   - 交互：首次打开/重置时纵横居中；点选节点/边；从源把手拖出连线落到目标
//     节点建边；右键画布弹出「添加结束节点」菜单；滚轮缩放（指针锚定）+
//     空白区域四向拖动 + 缩放控件
//
//  配置面板（对应右侧 Inspector 340px 栏）
//   - 工作流控制：打回上限 maxRounds
//   - 节点表单：节点 ID（失焦/回车提交、IME 合成保护、非法字符清洗+去重）、
//     显示名、角色（vwf.roles 数据源）、Agent/模型（vwf.models 数据源，换
//     Agent 重置模型）、节点目标、结果判定方式三态（不启用 / AI 输出验证 /
//     人工 check，互斥切换同 Gold-Band）、JSON 输出约束（2s 防抖 + 失焦提交 +
//     美化按钮 + 非法 JSON 不写入）、成功表达式
//   - 边表单：边类型四态（成功 / 失败 / 技术重试 / 业务 outcome + countRound）、
//     目标 / when 条件（仅 success 边）/ 删除边；on 与 outcome 互斥清理与
//     validate-core 边规则同构
//   - 保存校验：校验失败弹窗列问题 → 关闭后逐字段标红 + 画布红圈 + 定位首个
//     问题节点；画布/JSON 双 tab 实时互同步；变更后防抖实时校验状态行
//
//  宿主形态：设置→工作流 section 内为「模板库 + 运行看板」，点「编辑」打开
//  原生顶层 <dialog> 编辑工作区（相对浏览器窗口居中），不再依附设置页布局。
//
//  pkg-4（视觉复核反馈修订）：
//  - 撤销 pkg-3 的配置页内联画布编辑（快速调整 tab），恢复「已保存工作流列表
//    → 点编辑弹抽屉」的原始形态
//  - 纵向滚动条定位到画布内部（canvas-wrap overflow + 常显滚动条样式），
//    取消页面级滚动容器
//  - 保留：画布工具栏文档流一行（不遮挡入口节点）、边标签按类型与 outcome 名
//    如实显示（when 悬停 title 可见）
//
//  运行约束：动态客户端闭包（plain JS、无 JSX/import；React/host/styles 为
//  注入符号；动态薄加载器通过 std:timer 授权 ctx.timeout/ctx.interval）。
// ─────────────────────────────────────────────────────────────────────────────

return {
  name: 'visual-workflow-client',
  inject: ['slots', 'std:timer'],
  buildSchemaTemplate: buildSchemaTemplate,
  COND_RE: conditionRegex(),
  edgeKind: edgeKind,
  applyEdgeKind: applyEdgeKind,
  edgeLabelText: edgeLabelText,
  routingNameOf: routingNameOf,
  normalizeRoutingName: normalizeRoutingName,
  routingPathOf: routingPathOf,
  enumerableValues: enumerableValues,
  routingCandidates: routingCandidates,
  routingValuesOf: routingValuesOf,
  applyRoutingWrite: applyRoutingWrite,
  routingEdgeStatus: routingEdgeStatus,
  // #75 S-2b：预设应用规划纯函数（四态判定 + 差异 + 候选），导出供单测
  planOutcomePresetApplication: planOutcomePresetApplication,
  // 校验内核副本的最小导出（LOC-005 parity 门禁）：纯函数、零运行时行为变更，
  // 仅暴露给 tests/graph-semantics-parity 与内核权威侧同输入对拍。
  isStructuralEdge: isStructuralEdge,
  isRollbackEdge: isRollbackEdge,
  deriveEntryCandidates: deriveEntryCandidates,
  ingestEditorJson: ingestEditorJson,
  // 角色来源与显示摘要（FEAT-86）：纯函数、只读，导出供单测锁定
  // 「按 builtin 字段判定来源」与「摘要不写回原文」两条业务规则。
  roleOriginOf: roleOriginOf,
  roleSummaryOf: roleSummaryOf,
  apply(ctx) {
    const slots = ctx.get('slots')
    if (slots === undefined) return

    // 共用类名常量减少动态载荷，实际 class 保持不变。
    const smallButtonClass = 'vwf-btn sm', monoInputClass = 'vwf-input vwf-mono'
    const fieldLabelClass = 'vwf-field-label', rowClass = 'vwf-row', badgeClass = 'vwf-badge'
    const inputClass = 'vwf-input', cardClass = 'vwf-card', cardTitleClass = 'vwf-card-title'
    const btnClass = 'vwf-btn', primaryBtnClass = 'vwf-btn primary', mutedSmClass = 'vwf-muted-sm'
    const fieldClass = 'vwf-field', codeClass = 'vwf-code'
    const accentBadgeClass = 'vwf-badge accent', tableClass = 'vwf-table', cardHeadClass = 'vwf-card-head'
    const noteClass = 'vwf-note', kvClass = 'vwf-rd-kv', tabPanelClass = 'vwf-tab-panel', mt6 = { marginTop: 6 }
    const dangerBtnClass = 'vwf-btn danger', smPrimaryBtnClass = 'vwf-btn sm primary', smDangerBtnClass = 'vwf-btn sm danger'
    const spacerClass = 'vwf-spacer', rootClass = 'vwf-root', mt4 = { marginTop: 4 }, mt8 = { marginTop: 8 }

    // ── i18n：文案不进闭包。启动时按当前语言向宿主拉取 locales/<locale>.json ──
    let localeService
    try { localeService = ctx.get('locale') } catch (e) { localeService = undefined }
    const isEn = () => {
      try {
        const snap = localeService && localeService.getSnapshot ? localeService.getSnapshot() : null
        return !!(snap && String(snap.active || '').toLowerCase().indexOf('en') === 0)
      } catch (e) { return false }
    }
    let messages = {}
    const t = (key, vars) => {
      let s = messages[key]
      if (s == null) s = key
      if (vars) for (const k of Object.keys(vars)) s = String(s).split('{' + k + '}').join(String(vars[k]))
      return s
    }

    styles.insert(`
/* ── A 编排台语义 token（FEAT-86）──────────────────────────────────────────
   契约来源：prototypes/ui-workbench/DESIGN.md「视觉系统 · A · 雾蓝编排台」六色
   基础色表 + 状态/边框/焦点/遮罩语义。浅色为默认值，深色在
   body[data-ds-dark-theme] 成对覆盖（与 DSH 自身主题机制同源，不另造开关）。
   组件样式只引用 --vwf-*：不再各自书写 DSH alias + 单一主题兜底色——那正是
   「深色背景配深色字」的成因（alias 缺失时落到只对一种主题成立的硬编码值）。
   对比度口径：正文 ≥ 4.5:1，非文本控件边界与焦点 ≥ 3:1；采样点与实测见
   tests/theme-token.test.mjs 与 .agent-runs/feat-86-r1 的对比度证据。 */
/* @vwf-token-light */
:root {
  --vwf-canvas: #F1F4FA;
  --vwf-surface: #FFFFFF;
  --vwf-text: #1D2B43;
  --vwf-text-2: #58677E;
  --vwf-text-3: #5F6E85;
  --vwf-accent: #3D53B6;
  --vwf-accent-on: #FFFFFF;
  --vwf-accent-surface: #E8ECFF;
  --vwf-border: rgba(29, 43, 67, 0.14);
  --vwf-border-strong: rgba(29, 43, 67, 0.30);
  --vwf-border-ctl: #7C8BA3;
  --vwf-focus: #3D53B6;
  --vwf-mask: rgba(16, 24, 39, 0.32);
  --vwf-ok: #1F7A4D;
  --vwf-err: #B3261E;
  --vwf-warn: #8A5A00;
  --vwf-info: #2F5CA8;
}
/* @vwf-token-light-end */
/* @vwf-token-dark */
body[data-ds-dark-theme], :root[data-ds-dark-theme] {
  --vwf-canvas: #101827;
  --vwf-surface: #182338;
  --vwf-text: #EDF2FF;
  --vwf-text-2: #ACB9D1;
  --vwf-text-3: #93A2BD;
  --vwf-accent: #B3C1FF;
  --vwf-accent-on: #101827;
  --vwf-accent-surface: #293759;
  --vwf-border: rgba(237, 242, 255, 0.14);
  --vwf-border-strong: rgba(237, 242, 255, 0.30);
  --vwf-border-ctl: #7E8FAE;
  --vwf-focus: #B3C1FF;
  --vwf-mask: rgba(0, 0, 0, 0.56);
  --vwf-ok: #6FD19A;
  --vwf-err: #FF938C;
  --vwf-warn: #F0B84E;
  --vwf-info: #8FB8FF;
}
/* @vwf-token-dark-end */
/* 非颜色 token（间距 / 尺寸）：与主题无关，单处定义 */
:root { --vwf-safe-gap:clamp(12px, 3vw, 32px); }
.vwf-root { display:flex; flex-direction:column; gap:12px; min-width:0; font-size:13px; color:var(--vwf-text); }
/* 画布与嵌入层的滚动条统一由本作用域承担（原按容器逐个列举；角色详情、引用位置
   与角色管理滚动区一并纳入，不新增分叉规则）。 */
.vwf-root ::-webkit-scrollbar { width:10px; height:10px; }
.vwf-root ::-webkit-scrollbar-thumb { background:var(--vwf-border-strong); border-radius:99px; border:2px solid transparent; background-clip:padding-box; }
.vwf-root ::-webkit-scrollbar-track { background:transparent; }
/* 可见焦点（V-6 / WCAG 2.2 焦点不被遮挡）：键盘到达的控件都必须有可见焦点环。
   作用域限本插件根节点，不外溢到宿主其它界面。 */
.vwf-root :focus-visible { outline:2px solid var(--vwf-focus); outline-offset:2px; }
.vwf-input:focus-visible, .vwf-select:focus-visible, .vwf-textarea:focus-visible { outline-offset:0; border-color:var(--vwf-focus); }
.vwf-row { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
/* 业务结果取值行（LOC-001 V2）：取值 / 状态图标 / 操作必须在同一行。
   .vwf-input 默认 width:100%，在 flex 行里会把后两者挤到下一行，这里改为可伸缩宽度。 */
.vwf-routing-row { flex-wrap:nowrap; gap:6px; }
.vwf-routing-row .vwf-input { flex:1 1 auto; min-width:0; width:auto; }
.vwf-routing-row .vwf-btn, .vwf-routing-badge { flex:0 0 auto; white-space:nowrap; }
.vwf-routing-badge { cursor:help; font-size:12px; line-height:1; }
.vwf-spacer { flex:1; }
.vwf-muted { color:var(--vwf-text-2); font-size:12px; }
.vwf-muted-sm { color:var(--vwf-text-3); font-size:11px; }
.vwf-tabs { display:flex; gap:4px; border-bottom:1px solid var(--vwf-border); }
.vwf-tab { padding:7px 14px; border:1px solid transparent; border-radius:8px 8px 0 0; cursor:pointer; color:var(--vwf-text-2); font-size:13px; background:transparent; }
.vwf-tab.on { color:var(--vwf-accent); border-color:var(--vwf-border); border-bottom-color:transparent; background:var(--vwf-surface); }
/* 页签计数（原型 nav-tab .count）：待处理运行数不随筛选与分页消失 */
.vwf-tab .vwf-badge { margin-left:6px; }
.vwf-card { border:1px solid var(--vwf-border); border-radius:12px; background:var(--vwf-surface); overflow:hidden; }
.vwf-card-head { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:10px 14px; border-bottom:1px solid var(--vwf-border); flex-wrap:wrap; }.vwf-card-title, .vwf-confirm-title {font-size:14px; font-weight:600; color:var(--vwf-text);}
/* 控件边界（按钮 / 输入 / 下拉）用 ≥3:1 的 --vwf-border-ctl；卡片、分隔线等
   装饰性边界用 --vwf-border，避免整屏描边过重（V-4 非文本对比度）。 */
.vwf-btn { padding:6px 12px; border-radius:8px; border:1px solid var(--vwf-border-ctl); background:transparent; color:var(--vwf-text); cursor:pointer; font-size:12px; line-height:1.4; }
.vwf-btn:hover:not(:disabled) { background:var(--vwf-accent-surface); border-color:var(--vwf-accent); }.vwf-btn:disabled, .vwf-history-group .vwf-history-btn:disabled {opacity:.45; cursor:not-allowed;}
.vwf-btn.primary { border-color:var(--vwf-accent); background:var(--vwf-accent); color:var(--vwf-accent-on); }
.vwf-btn.danger { color:var(--vwf-err); }
.vwf-btn.danger:hover:not(:disabled) { background:var(--vwf-err); border-color:var(--vwf-err); color:var(--vwf-accent-on); }.vwf-canvas-toolbar .vwf-btn.danger, .vwf-canvas-toolbar .vwf-btn.danger:disabled, .vwf-toolbar-action.danger, .vwf-toolbar-action.danger:disabled {color:var(--vwf-err); opacity:1; -webkit-text-fill-color:currentColor;}
.vwf-btn.ghost { border-color:transparent; background:transparent; }
.vwf-btn.sm { padding:3px 10px; font-size:12px; border-radius:99px; }
.vwf-badge { display:inline-block; padding:1px 8px; border-radius:99px; font-size:10px; border:1px solid var(--vwf-border-strong); color:var(--vwf-text-2); }
.vwf-badge.accent { color:var(--vwf-accent); border-color:currentColor; }
.vwf-list { display:flex; flex-direction:column; gap:8px; }
/* 模型设置每节点一块：标题与徽标两端对齐，三个字段等宽对齐。侧栏放不下三列时改为纵向对齐。 */
.vwf-model-row { padding:12px; border:1px solid var(--vwf-border); border-radius:10px; background:var(--vwf-canvas); }
.vwf-two-fields { display:grid; grid-template-columns:1fr 1fr; gap:10px; }
.vwf-model-fields { display:grid; grid-template-columns:repeat(3, minmax(0, 1fr)); gap:12px; align-items:end; margin-top:12px; }
.vwf-model-fields > .vwf-field { margin-top:0; min-width:0; }
.vwf-model-row-foot { display:flex; justify-content:flex-end; align-items:center; margin-top:12px; }
.vwf-inspector .vwf-model-fields { grid-template-columns:1fr; }
.vwf-list-item { display:flex; align-items:center; flex-wrap:wrap; gap:10px; min-width:0; padding:10px 12px; border:1px solid var(--vwf-border); border-radius:10px; background:var(--vwf-canvas); }
.vwf-list-item:hover { border-color:var(--vwf-border-strong); }
.vwf-list-name { font-weight:600; font-size:13px; }
.vwf-list-desc { color:var(--vwf-text-2); font-size:11px; margin-top:2px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.vwf-field { display:flex; flex-direction:column; gap:4px; margin-top:10px; }
.vwf-field-label { display:flex; align-items:center; gap:5px; font-size:12px; font-weight:500; color:var(--vwf-text-2); }
.vwf-field-label .req { color:var(--vwf-err); }
.vwf-field-label.err { color:var(--vwf-err); }
.vwf-help { display:inline-flex; align-items:center; justify-content:center; width:14px; height:14px; border-radius:99px; border:1px solid var(--vwf-border-strong); color:var(--vwf-text-3); font-size:9px; cursor:help; }
.vwf-input, .vwf-select, .vwf-textarea { padding:6px 9px; border:1px solid var(--vwf-border-ctl); border-radius:8px; background:var(--vwf-surface); color:var(--vwf-text); font:inherit; font-size:12px; width:100%; box-sizing:border-box; }
.vwf-select { appearance:auto; }
.vwf-select.vwf-select-fit { width:max-content; max-width:100%; field-sizing:content; }
.vwf-two-fields > .vwf-field { min-width:0; }
.vwf-card.vwf-inspector { overflow:auto; min-height:0; max-height:100%; }
.vwf-override-body { flex:1; min-height:0; overflow:auto; overscroll-behavior:contain; padding:0 2px 12px; }
.vwf-textarea { resize:vertical; line-height:1.5; }
.vwf-mono { font-family:var(--dsw-font-family-mono, ui-monospace, SFMono-Regular, Consolas, monospace); }
.vwf-input.err, .vwf-select.err, .vwf-textarea.err { border-color:var(--vwf-err); }
.vwf-err-line { color:var(--vwf-err); font-size:11px; margin-top:2px; overflow-wrap:anywhere; }
.vwf-ok-line { color:var(--vwf-ok); font-size:11px; margin-top:2px; }
.vwf-section { border:1px solid var(--vwf-border); border-radius:10px; background:var(--vwf-surface); padding:10px 12px; margin-top:10px; }
.vwf-subsection { border:1px solid var(--vwf-border); border-radius:8px; background:var(--vwf-canvas); padding:10px 12px; margin-top:10px; }
.vwf-editor-dialog { --vwf-editor-safe-gap:var(--vwf-safe-gap); position:fixed; inset:var(--vwf-editor-safe-gap); z-index:900; width:min(1440px, calc(100vw - 2*var(--vwf-editor-safe-gap))); height:min(920px, calc(100vh - 2*var(--vwf-editor-safe-gap))); max-width:none; max-height:none; margin:auto; padding:0; border:1px solid var(--vwf-border); border-radius:18px; background:var(--vwf-surface); color:var(--vwf-text); box-shadow:0 24px 80px rgba(0,0,0,.48); overflow:hidden; }
.vwf-ov{width:min(800px,calc(100vw - 48px));height:min(760px,calc(100vh - 48px))}
.vwf-editor-dialog[open] { display:flex; flex-direction:column; }
.vwf-editor-dialog::backdrop { background:var(--vwf-mask); backdrop-filter:blur(2px); }
.vwf-editor-head { display:flex; align-items:center; gap:10px; padding:12px 16px; border-bottom:1px solid var(--vwf-border); flex:0 0 auto; }
.vwf-editor-msg { flex:0 0 auto; max-height:min(320px, 38vh); margin:10px 16px 0; white-space:pre-wrap; }
/* 结果条分级呈现（UAT-02 反馈）：## 一级=整体结论，### 二级=逐节点一行；✅/❌/⚠️/➖ 决定色调 */
.vwf-msg-line.l1 { font-weight:600; font-size:13px; margin:2px 0 3px; }
.vwf-msg-line.l2 { padding-left:10px; }
.vwf-msg-line.l3 { padding-left:26px; }
.vwf-msg-line.ok { color:var(--dsw-alias-state-success-primary, #3fb950); }
.vwf-msg-line.bad { color:var(--dsw-alias-state-error-primary, #f85149); }
.vwf-msg-line.warn { color:var(--dsw-alias-state-warn-primary, #f59e0b); }
.vwf-msg-line.muted { color:var(--dsw-alias-label-tertiary, #8a8a8a); }
/* 大工作区（A 编排台）——FEAT-84：外层不再承担页面级滚动。
   改造前 .vwf-editor-body 是 overflow:auto 的共享滚动容器，画布行按内容撑高，
   配置栏一滚就把画布带出视口。现在外层只负责定高与裁剪，四个直接网格项
   （左列 节点选择 / 全局参数配置，画布，节点配置栏）各自滚动，互不带动；连接信息走弹窗（V-13）。
   FEAT-101 V-5：左列拆成上下两块 —— 节点选择（上，6）+ 全局参数配置（下，4）；
   两块都落在第一列内，画布与配置栏仍整列通高。 */
.vwf-editor-body { flex:1; min-height:0; overflow:hidden; position:relative; overscroll-behavior:contain; }
/* 绝对定位（inset）而不是 height:100% 或 flex 拉伸：列向 flex 派生的高度在 Chromium 里
   不构成百分比可解析的「确定高度」，网格行 minmax(0,1fr) 会退化为 max-content——
   实测内容被撑到 2151px 而容器只有 675px，随后被 overflow:hidden 裁掉（配置栏滚不动、
   画布被推出视口）。inset 给出确定高度，各滚动区才真正各自生效。 */
.vwf-editor { position:absolute; inset:12px 16px; display:grid; grid-template-columns:minmax(0,224px) minmax(0,1fr) minmax(0,368px); grid-template-rows:minmax(0,6fr) minmax(0,4fr); grid-template-areas:"nav canvas config" "params canvas config"; gap:12px; align-items:stretch; min-width:0; min-height:0; }
/* 窄屏：流程 / 配置两个区域切换，不把桌面画布压成不可读小图（规格 §11）。
   断点与 matchMedia 使用同一阈值（900px），保证 CSS 与 JS 判定一致。 */
/* 窄屏（≤900px）：流程 / 配置两个区域切换，纯 CSS 驱动（与 JS 无关，matchMedia 缺失也不会错位）。
   未参与当前 grid-template-areas 的网格项必须显式 display:none——否则会被自动放置进隐式行，
   把版面撑坏（实测：配置栏落进隐式行后，切换按钮被拉到 330px 高、画布宽度归零）。 */
.vwf-pane-switch { display:none; }
@media (max-width: 900px) {
  .vwf-pane-switch { display:flex; gap:6px; position:absolute; top:12px; left:16px; right:16px; z-index:3; }
  .vwf-editor { grid-template-columns:minmax(0,1fr); grid-template-rows:minmax(0,1fr); inset:54px 16px 12px; }
  .vwf-editor.pane-flow { grid-template-rows:auto minmax(0,1fr); grid-template-areas:"nav" "canvas"; }
  .vwf-editor.pane-config { grid-template-rows:auto minmax(0,1fr); grid-template-areas:"params" "config"; }
  .vwf-editor.pane-flow .vwf-inspector { display:none; }
  .vwf-editor.pane-flow .vwf-params-col { display:none; }
  .vwf-editor.pane-config .vwf-nav-col, .vwf-editor.pane-config .vwf-canvas-col { display:none; }
  /* 节点选择转为横向位置条：保留步骤方位感，不再占据半个屏幕宽 */
  .vwf-nav-col { flex-direction:row; align-items:stretch; }
  .vwf-nav-col .vwf-wb-steps-body { display:flex; flex-direction:row; gap:6px; overflow-x:auto; overflow-y:hidden; padding:8px 10px; }
  .vwf-wb-step { flex:0 0 auto; min-width:132px; }
}
.vwf-canvas-col { grid-area:canvas; min-width:0; min-height:0; display:flex; flex-direction:column; }.vwf-canvas-col > .vwf-card, .vwf-editor-dialog .vwf-canvas-host {flex:1; min-height:0; display:flex; flex-direction:column;}
.vwf-canvas-wrap { position:relative; height:560px; overflow:auto; display:flex; border-top:1px solid var(--dsw-alias-border-l2, #333); background:var(--dsw-alias-bg-base, #181818); overscroll-behavior:contain; }
.vwf-editor .vwf-canvas-wrap { flex:1; min-height:0; height:auto; background:var(--vwf-wb-canvas); }
.vwf-canvas-stage { flex:0 0 auto; width:max-content; height:max-content; box-sizing:border-box; margin:auto; padding:24px; cursor:grab; }
.vwf-canvas-stage:active { cursor:grabbing; }
/* 画布工具栏：文档流内一行（不再悬浮遮挡入口节点）；窄屏允许提示换行增高 */
.vwf-canvas-toolbar { display:flex; gap:8px; row-gap:6px; align-items:center; flex-wrap:wrap; padding:8px 12px; border-top:1px solid var(--vwf-border); background:var(--vwf-surface); }
.vwf-canvas-toolbar .vwf-btn { flex:0 0 auto; min-height:28px; white-space:nowrap; }
.vwf-toolbar-hint { flex:1 1 240px; min-width:180px; margin-left:2px; line-height:1.45; overflow-wrap:anywhere; }
/* 画布顶部操作按钮组：图标圆形 + 文案，与 Gold-Band 交互形态一致 */
.vwf-toolbar-actions { display:inline-flex; align-items:stretch; border:1px solid var(--vwf-border-ctl); border-radius:999px; background:var(--vwf-canvas); overflow:hidden; }
.vwf-toolbar-action { display:inline-flex; align-items:center; gap:6px; padding:3px 10px; border:0; background:transparent; color:var(--vwf-text); cursor:pointer; font-size:12px; white-space:nowrap; }
.vwf-toolbar-action + .vwf-toolbar-action { border-left:1px solid var(--vwf-border); }
.vwf-toolbar-action:hover:not(:disabled) { background:var(--vwf-accent-surface); }
.vwf-toolbar-action .vwf-toolbar-action-icon { display:inline-flex; align-items:center; justify-content:center; width:22px; height:22px; border-radius:999px; background:var(--vwf-accent-surface); color:var(--vwf-accent); font-size:13px; }
.vwf-toolbar-action.danger:hover:not(:disabled) { background:var(--vwf-accent-surface); }
.vwf-toolbar-action:disabled { cursor:not-allowed; }
/* 显示名历史撤销/重做按钮组 */
.vwf-history-group { display:inline-flex; border:1px solid var(--vwf-border-ctl); border-radius:999px; background:var(--vwf-canvas); overflow:hidden; }
.vwf-history-group .vwf-history-btn { border:0; border-radius:0; background:transparent; font-size:14px; min-width:28px; padding:3px 8px; color:var(--vwf-text); }
.vwf-svg { display:block; user-select:none; touch-action:none; }
.vwf-menu { position:absolute; z-index:20; min-width:160px; padding:4px; border:1px solid var(--vwf-border); border-radius:10px; background:var(--vwf-surface); box-shadow:0 8px 28px rgba(0,0,0,.4); }
.vwf-menu-item { display:block; width:100%; text-align:left; padding:7px 10px; border:0; border-radius:7px; background:transparent; color:var(--vwf-text); font-size:12px; cursor:pointer; }
.vwf-menu-item:hover { background:var(--vwf-accent-surface); }
.vwf-zoom { position:absolute; right:10px; bottom:10px; z-index:5; display:flex; flex-direction:column; border:1px solid var(--vwf-border-ctl); border-radius:10px; overflow:hidden; background:var(--vwf-surface); }
.vwf-zoom button { width:30px; height:30px; border:0; border-bottom:1px solid var(--vwf-border); background:transparent; color:var(--vwf-text-2); cursor:pointer; font-size:14px; }
.vwf-zoom button:last-child { border-bottom:0; }
.vwf-zoom button:hover { background:var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.08)); }
/* 大工作区语义 token（FEAT-84 共享契约冻结在 prototypes/ui-workbench/DESIGN.md 的 A 编排台）：
   宿主 --dsw-alias-* 优先，缺失时按 A 方向浅色板兜底；深色由 prefers-color-scheme 覆盖同一组变量。
   工作区内一律引用 --vwf-wb-*，避免「深色背景 + 深色字」这类跨主题错配。 */
.vwf-editor-dialog {
  --vwf-wb-canvas:var(--dsw-alias-bg-base, #F1F4FA);
  --vwf-wb-surface:var(--dsw-alias-bg-layer-1, #FFFFFF);
  --vwf-wb-surface-2:var(--dsw-alias-bg-layer-2, #FFFFFF);
  --vwf-wb-text:var(--dsw-alias-label-primary, #1D2B43);
  --vwf-wb-text-2:var(--dsw-alias-label-secondary, #58677E);
  --vwf-wb-accent:var(--dsw-alias-brand-primary, #3D53B6);
  --vwf-wb-accent-text:var(--dsw-alias-brand-text, var(--dsw-alias-brand-primary, #3D53B6));
  --vwf-wb-accent-soft:var(--dsw-alias-brand-fill-soft, #E8ECFF);
  --vwf-wb-border:var(--dsw-alias-border-l2, #C3CCDD);
  --vwf-wb-border-strong:var(--dsw-alias-border-l3, #8E9CB8);
  /* 控件边界（按钮 / 输入 / 可点行）：契约目标 ≥3:1。宿主 border-l3 优先（宿主按自身主题
     给值），兜底在浅色下实测对 #FFFFFF 3.30:1、对画布 #F1F4FA 3.30:1 */
  --vwf-wb-border-control:var(--dsw-alias-border-l3, #7088A8);
}
@media (prefers-color-scheme: dark) {
  .vwf-editor-dialog {
    --vwf-wb-canvas:var(--dsw-alias-bg-base, #101827);
    --vwf-wb-surface:var(--dsw-alias-bg-layer-1, #182338);
    --vwf-wb-surface-2:var(--dsw-alias-bg-layer-2, #182338);
    --vwf-wb-text:var(--dsw-alias-label-primary, #EDF2FF);
    --vwf-wb-text-2:var(--dsw-alias-label-secondary, #ACB9D1);
    --vwf-wb-accent:var(--dsw-alias-brand-primary, #B3C1FF);
    --vwf-wb-accent-text:var(--dsw-alias-brand-text, var(--dsw-alias-brand-primary, #B3C1FF));
    --vwf-wb-accent-soft:var(--dsw-alias-brand-fill-soft, #293759);
    --vwf-wb-border:var(--dsw-alias-border-l2, #3A4A6B);
    --vwf-wb-border-strong:var(--dsw-alias-border-l3, #52658C);
    /* 深色控件边界：兜底实测对 #182338 4.26:1、对 #101827 4.82:1、对强调底 #293759 3.20:1 */
    --vwf-wb-border-control:var(--dsw-alias-border-l3, #8E9CB8);
  }
}
/* 工作区键盘焦点：焦点可见且不被滚动容器裁掉（WCAG 2.2 焦点不被遮挡）。
   第二个选择器用 :is() 提起优先级：工作区内的页签/按钮/目录行等元素选择器在本文件末尾
   的通用焦点规则里带上了类，若不提权会被那条规则按顺序覆盖成设置面板的强调色。 */
.vwf-editor-dialog :focus-visible,
.vwf-editor-dialog :is(a, button, input, select, textarea, summary, [tabindex]):focus-visible { outline:2px solid var(--vwf-wb-accent); outline-offset:2px; }
/* 右侧节点配置栏：网格项自身滚动（不再 position:sticky + height:100% 依附父级滚动） */
.vwf-inspector { grid-area:config; min-width:0; min-height:0; overflow:auto; padding:12px; overscroll-behavior:contain; scroll-padding-bottom:12px; }
.vwf-nav-col { grid-area:nav; min-width:0; min-height:0; display:flex; flex-direction:column; gap:12px; }
/* FEAT-101 V-5：全局参数配置固定在左列下方（节点选择之下），两块都是自己的滚动区 */
.vwf-params-col { grid-area:params; min-width:0; min-height:0; display:flex; flex-direction:column; gap:12px; }.vwf-params-col > .vwf-card, .vwf-wb-steps-card {flex:1 1 auto; min-height:0; display:flex; flex-direction:column;}.vwf-params-body, .vwf-wb-steps-body, .vwf-wb-conn-body {flex:1; min-height:0; overflow:auto; padding:8px 10px; overscroll-behavior:contain; scroll-padding-bottom:12px;}
.vwf-wb-step, .vwf-wb-conn-row { width:100%; text-align:left; border:1px solid var(--vwf-wb-border-control); background:var(--vwf-wb-surface); color:var(--vwf-wb-text); cursor:pointer; font:inherit; font-size:12px; }
.vwf-wb-step { display:flex; align-items:center; gap:8px; padding:8px 10px; border-radius:10px; }
.vwf-wb-step + .vwf-wb-step, .vwf-wb-conn-row + .vwf-wb-conn-row { margin-top:6px; }.vwf-wb-step:hover, .vwf-wb-conn-row:hover, .vwf-wb-outcome-row:hover {border-color:var(--vwf-wb-border-strong);}
.vwf-wb-step.on { border-color:var(--vwf-wb-accent); background:var(--vwf-wb-accent-soft); color:var(--vwf-wb-text); }
.vwf-wb-step-seq { flex:0 0 auto; min-width:20px; height:20px; padding:0 4px; display:inline-flex; align-items:center; justify-content:center; border-radius:6px; background:var(--vwf-wb-surface-2); border:1px solid var(--vwf-wb-border); color:var(--vwf-wb-text-2); font-size:11px; font-weight:700; font-variant-numeric:tabular-nums; }
.vwf-wb-step.on .vwf-wb-step-seq { border-color:var(--vwf-wb-accent); color:var(--vwf-wb-accent-text); }
.vwf-wb-step-label { flex:1 1 auto; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-weight:600; }
.vwf-wb-step-role { flex:0 0 auto; color:var(--vwf-wb-text-2); font-size:11px; max-width:88px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.vwf-wb-conn-row { display:flex; flex-direction:column; gap:2px; padding:7px 9px; border-radius:9px; }
.vwf-wb-conn-row.on { border-color:var(--vwf-wb-accent); }
.vwf-wb-conn-route { overflow-wrap:anywhere; }.vwf-wb-conn-meta, .vwf-wb-outcome-to {color:var(--vwf-wb-text-2); font-size:11px; overflow-wrap:anywhere;}
.vwf-wb-conn-kind { flex:0 0 auto; font-size:10px; padding:1px 7px; border-radius:99px; border:1px solid currentColor; white-space:nowrap; }
.vwf-wb-conn-kind.normal { color:var(--dsw-alias-state-success-primary, #1F7A4D); }
.vwf-wb-conn-kind.loop { color:var(--dsw-alias-state-warn-primary, #9A6100); }.vwf-wb-conn-kind.retry, .vwf-editor-dialog .vwf-zoom button {color:var(--vwf-wb-text-2);}
.vwf-wb-conn-group { font-size:11px; font-weight:700; letter-spacing:.04em; color:var(--vwf-wb-text-2); margin:10px 0 2px; }
.vwf-wb-conn-group:first-child { margin-top:0; }
.vwf-wb-legend { display:flex; flex-direction:column; gap:3px; padding:8px 10px; border-top:1px solid var(--vwf-wb-border); background:var(--vwf-wb-surface-2); }
.vwf-wb-legend-line { font-size:11px; color:var(--vwf-wb-text-2); overflow-wrap:anywhere; }
.vwf-wb-legend-line b { color:var(--vwf-wb-text); }
/* 配置栏三段 tab（V-11，对齐原型 inspector）：第一档是业务词，高级设置 / JSON 不切过去就不渲染内容；
   档位带校验错误时标 ⚠ 并自动切到该档（错误不被隐藏在未选中的档里）。 */
.vwf-wb-tabs { border:1px solid var(--vwf-wb-border); border-radius:10px; background:var(--vwf-wb-surface); margin-top:10px; }
.vwf-wb-tabbar { display:flex; flex-wrap:wrap; gap:16px; padding:0 12px; border-bottom:1px solid var(--vwf-wb-border); position:sticky; top:0; z-index:1; background:var(--vwf-wb-surface); border-radius:10px 10px 0 0; }
.vwf-wb-tab { padding:10px 0; border:0; border-bottom:2px solid transparent; background:transparent; color:var(--vwf-wb-text-2); cursor:pointer; font:inherit; font-size:12px; }
.vwf-wb-tab.on { color:var(--vwf-wb-accent-text); border-bottom-color:var(--vwf-wb-accent); font-weight:600; }
.vwf-wb-tab-err { margin-left:4px; color:var(--dsw-alias-state-error-primary, #e5484d); }
.vwf-wb-tabpanel { padding:11px; }
/* 连接信息弹窗（V-13）：逐条列出全部连接，自身滚动 */
.vwf-conn-dialog { width:min(760px, 94vw); }
/* 工作区内的表单控件与按钮统一使用控件边界色（宿主 border token 服务于宿主表面，
   工作区表面是 A 编排台调色板，V-8 的边界目标按工作区计量） */
.vwf-editor-dialog :is(.vwf-input, .vwf-select, .vwf-textarea):not(.err),
.vwf-editor-dialog .vwf-btn:not(.primary):not(.ghost):not(.danger),
.vwf-editor-dialog .vwf-toolbar-actions,
.vwf-editor-dialog .vwf-card,
.vwf-editor-dialog .vwf-section,
.vwf-editor-dialog .vwf-subsection,
.vwf-editor-dialog .vwf-canvas-toolbar { border-color:var(--vwf-wb-border-control); }
/* 画布面与 SVG 语义色收口到工作区 token：宿主 token 缺失时，预置兜底是纯深色一套，
   与工作区浅色表面相撞会出现「浅底浅字」（实测画布节点名 1.11:1）。作用域限定在
   大工作区，运行看板的只读画布不受影响（属 FEAT-85 范围）。 */
.vwf-editor-dialog .vwf-canvas-wrap { background:var(--vwf-wb-canvas); }
.vwf-editor-dialog .vwf-canvas-toolbar,
.vwf-editor-dialog .vwf-zoom { background:var(--vwf-wb-surface-2); }.vwf-editor-dialog .vwf-node-card, .vwf-editor-dialog .vwf-entry-badge {fill:var(--vwf-wb-surface); stroke:var(--vwf-wb-border-control);}
.vwf-editor-dialog .vwf-node-label { fill:var(--vwf-wb-text); }.vwf-editor-dialog .vwf-node-kind, .vwf-editor-dialog .vwf-entry-badge-text {fill:var(--vwf-wb-text-2);}
.vwf-editor-dialog .vwf-node-seq { fill:var(--vwf-wb-accent-text); }
.vwf-editor-dialog .vwf-node-seq-badge { fill:var(--vwf-wb-surface); stroke:var(--vwf-wb-accent); }
.vwf-editor-dialog .vwf-handle { fill:var(--vwf-wb-text-2); stroke:var(--vwf-wb-surface); }
.vwf-wb-readonly { display:flex; gap:6px; align-items:flex-start; margin-top:8px; padding:8px 10px; border:1px solid var(--vwf-wb-border); border-radius:9px; background:var(--vwf-wb-surface-2); color:var(--vwf-wb-text-2); font-size:11px; }
.vwf-wb-outcome-row { display:flex; flex-direction:column; gap:3px; padding:8px 10px; border:1px solid var(--vwf-wb-border-control); border-radius:9px; background:var(--vwf-wb-surface-2); margin-top:6px; }
.vwf-wb-outcome-name { font-weight:600; }
/* 工作区固定小节：画布与配置栏内部不再出现页面级滚动条 */
.vwf-wb-pane-tab { padding:6px 14px; border:1px solid var(--vwf-wb-border-control); border-radius:999px; background:var(--vwf-wb-surface); color:var(--vwf-wb-text); cursor:pointer; font:inherit; font-size:12px; }
.vwf-wb-pane-tab.on { border-color:var(--vwf-wb-accent); background:var(--vwf-wb-accent-soft); font-weight:600; }
/* V-5：空态与浮层表面同样只引用语义 token —— 原先的宿主 alias + 深色兜底
   （#1e1e1e / #9a9a9a）会在浅色页面上落成一块深灰，正是「一灰一白」的第二个来源。 */
.vwf-empty { display:grid; place-items:center; min-height:120px; border:1px dashed var(--vwf-border-strong); border-radius:10px; color:var(--vwf-text-2); font-size:12px; padding:16px; text-align:center; }
.vwf-dialog-mask { position:fixed; inset:0; z-index:950; background:var(--vwf-mask); display:flex; align-items:center; justify-content:center; }
.vwf-dialog { width:min(520px, 92vw); max-height:80vh; display:flex; flex-direction:column; border:1px solid var(--vwf-border); border-radius:14px; background:var(--vwf-surface); color:var(--vwf-text); box-shadow:0 24px 64px rgba(0,0,0,.5); padding:16px; gap:10px; }
.vwf-confirm-mask { position:fixed; inset:0; z-index:960; background:var(--vwf-mask); display:flex; align-items:center; justify-content:center; }
.vwf-confirm { width:min(360px, 90vw); display:flex; flex-direction:column; gap:14px; border:1px solid var(--vwf-border); border-radius:14px; background:var(--vwf-surface); color:var(--vwf-text); box-shadow:0 24px 64px rgba(0,0,0,.5); padding:18px; }
.vwf-confirm-actions { display:flex; justify-content:flex-end; gap:8px; }
.vwf-dialog-title { font-size:15px; font-weight:600; }
.vwf-dialog-desc { font-size:12px; color:var(--vwf-text-2); overflow-wrap:anywhere; }
.vwf-dialog-issues { max-height:300px; overflow:auto; display:flex; flex-direction:column; gap:6px; border:1px solid var(--vwf-border); border-radius:10px; padding:10px; background:var(--vwf-canvas); }
.vwf-dialog-issue { padding:6px 10px; border-radius:8px; background:var(--vwf-surface); color:var(--vwf-err); font-size:12px; }
/* ── 角色库管理（issue-58；FEAT-86 收口：来源可辨识 / 两行摘要 / 独立滚动详情 / 窄屏）── */
/* FEAT-100 V-1：角色库成为设置页的独立页签，列表内联在页签里（.vwf-role-tab）；
   .vwf-role-mgr 只承载详情 / 表单浮层，因此弹层安全边距与内部滚动约束不变。 */
.vwf-role-tab { display:flex; flex-direction:column; gap:10px; }
.vwf-role-mgr { width:min(780px, 94vw); max-height:calc(100vh - 2 * var(--vwf-safe-gap)); display:flex; flex-direction:column; border:1px solid var(--vwf-border); border-radius:14px; background:var(--vwf-surface); color:var(--vwf-text); box-shadow:0 24px 64px rgba(0,0,0,.5); padding:16px; gap:12px; overflow:hidden; }
.vwf-role-mgr-body { flex:1; min-height:0; overflow:auto; display:flex; flex-direction:column; gap:10px; overscroll-behavior:contain; }
/* 固定页脚（原型 modal-foot）：主操作常驻，不随职责正文滚动跑出视野 */
.vwf-role-mgr-foot { flex:0 0 auto; display:flex; justify-content:flex-end; gap:8px; padding-top:10px; border-top:1px solid var(--vwf-border); }
.vwf-role-section-title { font-size:13px; font-weight:600; color:var(--vwf-accent); margin-top:6px; }
.vwf-role-row { display:flex; flex-wrap:wrap; align-items:center; gap:6px 10px; padding:8px 10px; border:1px solid var(--vwf-border); border-radius:10px; background:var(--vwf-canvas); }
.vwf-role-row-main { display:flex; flex-wrap:wrap; align-items:center; gap:8px; min-width:0; flex:1 1 auto; }
.vwf-role-row .vwf-role-name { font-weight:600; font-size:13px; color:var(--vwf-text); overflow-wrap:anywhere; }
/* 列表摘要最多两行（V-2）：行高与列表高度不随职责全文增长；连续长串断词或换行，
   不产生横向溢出。摘要为显示层生成，不写回角色原文（规格 §9）。 */
.vwf-role-summary { flex:1 1 100%; min-width:0; color:var(--vwf-text-2); font-size:11px; line-height:1.5; display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; overflow:hidden; overflow-wrap:anywhere; word-break:break-word; }
.vwf-role-actions { display:flex; flex-wrap:wrap; gap:6px; margin-left:auto; }
/* 完整职责的独立滚动区：列表之外单独滚动，键盘可进入（tabindex=0） */
.vwf-role-content { white-space:pre-wrap; font-size:11px; line-height:1.55; max-height:min(340px, 40vh); overflow:auto; overscroll-behavior:contain; border:1px solid var(--vwf-border); border-radius:8px; padding:10px; background:var(--vwf-canvas); overflow-wrap:anywhere; word-break:break-word; }
.vwf-role-refs { display:flex; flex-direction:column; gap:6px; max-height:min(200px, 28vh); overflow:auto; border:1px solid var(--vwf-border); border-radius:8px; padding:8px 10px; background:var(--vwf-canvas); font-size:11px; }.vwf-role-ref-line, .vwf-chain-note {color:var(--vwf-text-2); overflow-wrap:anywhere;}
.vwf-role-empty { padding:14px; border:1px dashed var(--vwf-border-strong); border-radius:10px; color:var(--vwf-text-2); font-size:12px; text-align:center; overflow-wrap:anywhere; }
.vwf-status { font-size:11px; }
.vwf-status.ok { color:var(--vwf-ok); }
.vwf-status.err { color:var(--vwf-err); }
.vwf-status.warn { color:var(--vwf-warn); }
.vwf-code { white-space:pre-wrap; font-family:var(--dsw-font-family-mono, ui-monospace, monospace); font-size:11px; opacity:.9; max-height:320px; overflow:auto; border:1px solid var(--vwf-border); border-radius:8px; padding:10px; background:var(--vwf-canvas); overflow-wrap:anywhere; }
.vwf-table { width:100%; border-collapse:collapse; font-size:11px; }
.vwf-table th, .vwf-table td { text-align:left; padding:4px 8px; border-bottom:1px solid var(--vwf-border); overflow-wrap:anywhere; }
.vwf-json-edit { width:100%; height:520px; box-sizing:border-box; resize:none; font-family:var(--dsw-font-family-mono, ui-monospace, monospace); font-size:11px; line-height:1.6; }
/* ── 窄屏（V-5）：弹层安全边距、按钮折行、详情内部滚动；不缩字号、不隐文字 ── */
@media (max-width: 480px) {
  .vwf-role-mgr { width:100%; padding:12px; }
  .vwf-role-row-main, .vwf-role-actions { flex:1 1 100%; margin-left:0; }
  .vwf-role-actions .vwf-btn { flex:1 1 auto; min-height:28px; }
  .vwf-canvas-toolbar .vwf-btn, .vwf-role-tab > .vwf-row .vwf-btn { flex:1 1 auto; }
}
/* ── SVG 画布 ── */
.vwf-edge-flow { stroke-dasharray:3 17; animation:vwf-dash 3.6s linear infinite; }
@keyframes vwf-dash { to { stroke-dashoffset:-20; } }
.vwf-edge-hit { stroke:transparent; stroke-width:16; fill:none; }
.vwf-node-card { fill:var(--vwf-surface); stroke:var(--vwf-border-strong); stroke-width:1; }
.vwf-node-kind { fill:var(--vwf-text-3); font-size:10px; letter-spacing:.14em; text-transform:uppercase; }
.vwf-node-label { fill:var(--vwf-text); font-size:13px; font-weight:500; }
.vwf-node-seq { fill:var(--vwf-accent); font-size:11px; font-weight:700; font-variant-numeric:tabular-nums; }
.vwf-node-seq-badge { fill:var(--vwf-surface); stroke:var(--vwf-accent); stroke-width:1; }
.vwf-handle { fill:var(--vwf-text-3); stroke:var(--vwf-surface); stroke-width:2; }
/* 节点左右连接把手（拖出/落入连线的源与目标指示）：默认隐藏，节点悬停时显示，
   避免没有对应边的节点右侧出现无意义灰点（验收反馈）。 */
.vwf-handle { opacity:0; pointer-events:none; transition:opacity .12s ease; }
/* 悬停高亮：把手以强调色圆环醒目显示，避免与边起点圆点（同类槽位）混淆而不可见 */
g:hover > .vwf-handle { opacity:1; pointer-events:auto; fill:var(--vwf-accent); stroke:var(--vwf-surface); stroke-width:3; filter:drop-shadow(0 0 4px var(--vwf-accent)); }
.vwf-handle-src { cursor:crosshair; }
.vwf-handle-src:hover { fill:var(--dsw-alias-brand-primary, #4d9fff); }
.vwf-entry-badge { fill:var(--dsw-alias-bg-layer-1, #1e1e1e); stroke:var(--dsw-alias-border-l3, #444); }
.vwf-entry-badge-text { fill:var(--dsw-alias-label-secondary, #9a9a9a); font-size:10px; }
/* ── 滚动条常显样式（画布内纵向滚动 + 工作区四个独立滚动区 + 弹窗） ── */
.vwf-canvas-wrap::-webkit-scrollbar, .vwf-editor-body::-webkit-scrollbar, .vwf-inspector::-webkit-scrollbar, .vwf-wb-steps-body::-webkit-scrollbar, .vwf-wb-conn-body::-webkit-scrollbar, .vwf-dialog-issues::-webkit-scrollbar { width:10px; height:10px; }
.vwf-canvas-wrap::-webkit-scrollbar-thumb, .vwf-editor-body::-webkit-scrollbar-thumb, .vwf-inspector::-webkit-scrollbar-thumb, .vwf-wb-steps-body::-webkit-scrollbar-thumb, .vwf-wb-conn-body::-webkit-scrollbar-thumb, .vwf-dialog-issues::-webkit-scrollbar-thumb { background:var(--dsw-alias-border-l3, #444); border-radius:99px; border:2px solid transparent; background-clip:padding-box; }
.vwf-canvas-wrap::-webkit-scrollbar-track, .vwf-editor-body::-webkit-scrollbar-track, .vwf-inspector::-webkit-scrollbar-track, .vwf-wb-steps-body::-webkit-scrollbar-track, .vwf-wb-conn-body::-webkit-scrollbar-track, .vwf-dialog-issues::-webkit-scrollbar-track { background:transparent; }
/* ── FEAT-85 运行列表与 Logical Run 详情 ──────────────────────────────────
   排版基线对齐 DESIGN.md 的 A 编排台：正文 14px、说明 12px、圆角 8/12、
   间距 4/8/12/16；状态同时给语义色与文字（不靠颜色单独承载含义）。
   V-5 主题一致：运行列表与流程库同处设置面板，一律引用 --vwf-*；运行详情与模板
   编辑同处大工作区层，一律引用 --vwf-wb-*（宿主 alias 优先，见 .vwf-editor-dialog）。
   原先列表/详情直接写宿主 alias + 深色兜底（#1e1e1e / #9a9a9a / #4d9fff），在浅色
   页面上会落成深灰底或不可见文字——这就是两页「一灰一白」的来源。 */
.vwf-filters { display:flex; flex-wrap:wrap; gap:8px 12px; padding:10px 14px 4px; }
.vwf-filter { display:flex; flex-direction:column; gap:2px; min-width:150px; flex:1 1 150px; }
.vwf-filter .vwf-input { width:100%; }
.vwf-run-list { max-height:460px; overflow-y:auto; padding:4px 14px 8px; }
.vwf-run-group { margin-top:10px; }
.vwf-run-group-head { display:flex; align-items:center; gap:8px; margin:0 0 6px; font-size:12px; font-weight:600; color:var(--vwf-text-2); }
.vwf-run-row { display:block; width:100%; text-align:left; font-size:14px; cursor:pointer; margin-bottom:8px; padding:10px 12px; border:1px solid var(--vwf-border); border-radius:12px; background:var(--vwf-canvas); color:var(--vwf-text); }
.vwf-run-row:hover { border-color:var(--vwf-accent); background:var(--vwf-accent-surface); }
.vwf-run-row p { margin:4px 0; }
.vwf-run-row-note { font-size:12px; color:var(--vwf-text-2); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }.vwf-run-row small, .vwf-rd-subline {font-size:12px; color:var(--vwf-text-2);}
/* 详情在大工作区层内：外层只定高与裁剪，正文自身滚动（与编辑器三个滚动区同口径）。 */
.vwf-rd-scroll { position:absolute; inset:12px 16px; overflow:auto; overscroll-behavior:contain; scroll-padding-bottom:12px; }
/* 页头（原型 page-header）：返回 + 标题 + 状态 + 副标题；操作常驻右侧 */
.vwf-rd-head { flex-wrap:wrap; }.vwf-rd-head-main, .vwf-chain-main {display:flex; flex-direction:column; gap:2px; min-width:0;}
.vwf-rd-title { margin:0; font-size:16px; font-weight:600; color:var(--vwf-text); }
/* 状态条（原型 workspace-strip）：返工与阶段 + 查看完整经过 */
.vwf-rd-strip { display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; padding:8px 16px; border-bottom:1px solid var(--vwf-border); background:var(--vwf-wb-surface-2); font-size:12px; color:var(--vwf-text-2); flex:0 0 auto; }
/* 三栏工作台（原型 editor-a）：步骤定位 / 画布 / 详情各自滚动，互不带走 */
.vwf-rd-main { display:grid; grid-template-columns:minmax(170px, 220px) minmax(0, 1fr) minmax(300px, 380px); gap:12px; align-items:stretch; height:min(560px, 62vh); min-height:360px; margin-top:8px; }
.vwf-rd-side { display:flex; flex-direction:column; gap:12px; min-height:0; overflow:auto; overscroll-behavior:contain; }
.vwf-rd-canvas { display:flex; flex-direction:column; min-height:0; border:1px solid var(--vwf-border); border-radius:12px; overflow:hidden; background:var(--vwf-wb-canvas); }
.vwf-rd-canvas .vwf-canvas-wrap { flex:1; min-height:0; height:auto; }
.vwf-rd-pane-head { display:flex; align-items:baseline; justify-content:space-between; gap:8px; flex-wrap:wrap; padding:8px 12px; border-bottom:1px solid var(--vwf-border); background:var(--vwf-wb-surface-2); }
.vwf-rd-body { min-width:0; min-height:0; overflow:auto; overscroll-behavior:contain; }
.vwf-rd-kv { margin-top:4px; font-size:12px; }
/* 完整经过弹窗（原型 modal + v2-history）：链路逐条列出，条目本身是按钮（键盘可达） */
.vwf-chain-dialog { width:min(620px, 94vw); }
.vwf-chain { flex:1; min-height:0; overflow:auto; overscroll-behavior:contain; display:flex; flex-direction:column; }
.vwf-chain-entry { display:flex; gap:10px; width:100%; text-align:left; cursor:pointer; padding:10px 8px; border:0; border-bottom:1px solid var(--vwf-border); background:transparent; color:var(--vwf-text); font-size:12px; }
.vwf-chain-entry:hover { background:var(--vwf-wb-accent-soft); }
.vwf-chain-dot { flex:0 0 auto; width:22px; height:22px; border-radius:50%; display:grid; place-items:center; background:var(--vwf-canvas); color:var(--vwf-text-2); }
.vwf-chain-entry.tone-done .vwf-chain-dot { color:var(--vwf-ok); }
.vwf-chain-entry.tone-failed .vwf-chain-dot { color:var(--vwf-err); }
.vwf-chain-entry.tone-returned .vwf-chain-dot { color:var(--vwf-warn); }
.vwf-chain-entry.tone-running .vwf-chain-dot { color:var(--vwf-accent); }
.vwf-chain-entry.tone-wait .vwf-chain-dot { color:var(--vwf-warn); }
.vwf-chain-main { display:flex; flex-direction:column; gap:2px; min-width:0; }
.vwf-chain-group { padding:8px 8px 2px; font-size:11px; font-weight:600; color:var(--vwf-accent); }
.vwf-chain-head { display:flex; align-items:center; flex-wrap:wrap; gap:6px; }
.vwf-node-dir-row { display:flex; align-items:center; justify-content:space-between; gap:8px; width:100%; text-align:left; cursor:pointer; padding:6px 8px; margin-top:4px; border:1px solid transparent; border-radius:8px; background:transparent; color:var(--vwf-wb-text); font-size:13px; }
.vwf-node-dir-row:hover { background:var(--vwf-wb-accent-soft); }
.vwf-node-dir-row.selected { border-color:var(--vwf-wb-accent); background:var(--vwf-wb-accent-soft); }
.vwf-node-dir-no { flex:0 0 auto; min-width:20px; font-variant-numeric:tabular-nums; color:var(--vwf-text-3); font-size:11px; }
.vwf-node-dir-label { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.vwf-sec { font-size:12px; font-weight:600; color:var(--vwf-wb-text); margin-top:8px; }
.vwf-note { margin-top:6px; padding:6px 10px; border-radius:8px; font-size:12px; border:1px solid var(--vwf-wb-border); background:var(--vwf-wb-surface-2); color:var(--vwf-wb-text-2); }
.vwf-note.warn { border-color:var(--vwf-warn); color:var(--vwf-wb-text); }
.vwf-tab-panel { padding:10px 2px 4px; font-size:14px; }
.vwf-fanout-item { margin-top:8px; padding:8px 10px; border:1px solid var(--vwf-wb-border); border-radius:8px; }
.vwf-session-progress { color:var(--vwf-text); font-size:13px; min-width:0; }
.vwf-session-progress ol { list-style:none; padding:0; margin:4px 0 0; }
.vwf-session-progress li { min-width:0; }
.vwf-session-progress details + details, .vwf-session-progress .vwf-session-run + .vwf-session-run { margin-top:8px; }
.vwf-session-line { display:flex; gap:8px; align-items:baseline; justify-content:space-between; overflow-wrap:anywhere; min-width:0; }
.vwf-session-run > summary, .vwf-session-node > summary { cursor:pointer; }
.vwf-session-node { border-top:1px solid var(--vwf-border); padding:6px 2px; }
.vwf-session-node-name { min-width:0; }
.vwf-session-node .vwf-btn { margin-top:4px; padding-inline:6px; }
.vwf-session-status { font-size:11px; text-align:right; color:var(--vwf-text-2); }
.vwf-session-status[data-state=running] { color:var(--vwf-accent); }
.vwf-session-status[data-state=failed] { color:var(--vwf-err); }
.vwf-session-status[data-state=waiting_human], .vwf-session-status[data-state=blocked] { color:var(--vwf-warn); }
.vwf-session-record { margin:4px 0 4px 12px; padding:6px 8px; border-left:2px solid var(--vwf-border); white-space:pre-wrap; overflow-wrap:anywhere; }
.vwf-session-progress button:focus-visible, .vwf-session-progress summary:focus-visible { outline:2px solid var(--vwf-focus); outline-offset:2px; }
.vwf-session-progress .vwf-btn { white-space:normal; }
/* 键盘焦点可见（窄屏与键盘同等考虑）。工作区层内的同类元素由前面 .vwf-editor-dialog
   的 :is() 提权规则接管，用工作区自己的强调色；这里只服务设置面板。 */
.vwf-run-row:focus-visible, .vwf-node-dir-row:focus-visible, .vwf-tab:focus-visible, .vwf-btn:focus-visible,
.vwf-input:focus-visible, .vwf-textarea:focus-visible, .vwf-filter select:focus-visible { outline:2px solid var(--vwf-focus); outline-offset:2px; }
@media (max-width: 560px) {
  .vwf-rd-main { grid-template-columns:1fr; height:auto; }
  .vwf-rd-side, .vwf-rd-canvas, .vwf-rd-body { max-height:min(460px, 60vh); }
  .vwf-filter { flex:1 1 100%; }
  .vwf-run-list { max-height:none; }
}
@media (prefers-reduced-motion: reduce) { .vwf-run-row, .vwf-node-dir-row, .vwf-tab { transition:none; } }
`)

    const h = React.createElement

    // ── 通用渲染片段（FEAT-84/85/86/100~103 六批各自书写同类结构后归并）──
    // DOM 标签、class 与属性对象形状逐字不变；style / key 未传时与原来直接不写
    // 该项等价（React 对 undefined 的 style / key 视同缺省）。
    const mutedDiv = (x, st, key) => h('div', { className: mutedSmClass, style: st, key: key }, x)
    const mutedSpan = (x) => h('span', { className: mutedSmClass }, x)
    const mutedSmall = (x) => h('small', { className: mutedSmClass }, x)
    const mutedTd = (x, st) => h('td', { className: mutedSmClass, style: st }, x)
    const mutedText = (x, st) => h('div', { className: 'vwf-muted', style: st }, x)
    const secDiv = (x, st, key, attrs) => h('div', { className: 'vwf-sec', style: st, key: key, ...(attrs || {}) }, x)
    const warnNote = (x, st, key) => h('div', { className: 'vwf-note warn', style: st, key: key }, x)
    const errLine = (x, st, key) => h('div', { className: 'vwf-err-line', style: st, key: key }, x)
    const okLine = (x) => h('div', { className: 'vwf-ok-line' }, x)
    const emptyDiv = (x, st) => h('div', { className: 'vwf-empty', style: st }, x)

    // 弹窗骨架（角色库 / 编排台 / 运行详情三批各自书写）：遮罩 + 卡片 + 标题 + 说明 + 正文 + 页脚。
    // 遮罩点击关闭只在传 dismiss 时挂监听：角色库三处点遮罩不关，维持原行为。
    // 未传的可选属性为 undefined，与原来属性对象里不写该项等价（React 视同缺省）。
    const modalBox = (o) => h('div', {
      className: 'vwf-dialog-mask',
      style: o.z ? { zIndex: o.z } : undefined,
      onClick: o.dismiss,
    }, h('div', {
      className: 'vwf-dialog' + (o.cls ? ' ' + o.cls : ''),
      onClick: o.stop ? (ev) => ev.stopPropagation() : undefined,
      role: o.role,
      'aria-modal': o.modal,
      'aria-label': o.label,
    },
      h('div', { className: 'vwf-dialog-title' }, o.title),
      h('div', { className: 'vwf-dialog-desc' }, o.desc),
      // body / footer 都逐个展开为子节点（不传数组也不包一层容器），
      // 与原「标题、说明、正文、页脚同为大工作区层的直接子节点」的 DOM 形态一致。
      ...(o.body || []),
      h('div', { className: rowClass, style: o.gap ? { justifyContent: 'flex-end', gap: 8 } : { justifyContent: 'flex-end' } }, ...(o.footer || []))
    ))
    // 大工作区层 dialog 的公共属性（详情 / 编辑器 / 模型覆盖三处打开层共用）。
    // onClose 与「点遮罩 / Esc」的关闭不同：详情层只在自己仍处于详情视图时回列表。
    const bigDialogProps = (ref, label, dismiss, onClose, extra) => ({
      className: 'vwf-editor-dialog' + (extra || ''),
      ref: ref,
      'aria-label': label,
      onClick: (ev) => { if (ev.target === ev.currentTarget) dismiss() },
      onCancel: (ev) => { ev.preventDefault(); dismiss() },
      onClose: onClose || dismiss,
    })
    // 原生 top-layer dialog 打开（issue-54：避免宿主祖先 transform/overflow 把 fixed 定位
    // 限制在设置页内部）。对照环境没有 showModal 时按 attrFallback 退回 setAttribute('open')。
    const useDialogOpen = (ref, open, opts) => {
      const attrFallback = !!(opts && opts.attrFallback)
      const closeOnUnmount = !!(opts && opts.closeOnUnmount)
      const allowNoRef = !!(opts && opts.allowNoRef)
      React.useEffect(() => {
        if (!open) return undefined
        const dialog = ref.current
        if (!dialog && !allowNoRef) return undefined
        try {
          if (dialog && typeof dialog.showModal === 'function') { if (!dialog.open) dialog.showModal() }
          else if (attrFallback && dialog) dialog.setAttribute('open', '')
        } catch (e) { if (attrFallback && dialog) dialog.setAttribute('open', '') }
        // 卸载时由 cleanup 收掉：节点被 React 摘掉后再读 ref 已经拿不到对话框，
        // 不在这里关就会留下一个仍带 open 的游离 dialog。
        return closeOnUnmount
          ? () => { try { if (dialog.open && typeof dialog.close === 'function') dialog.close() } catch (e) { /* 同上 */ } }
          : undefined
      }, [open])
    }

    // ── 图常量（对应 workflowGraph.ts）──────────────────────────────────────
    // 画布为自上而下布局（V-12）：NODE_W / NODE_H 是节点在屏幕上的宽高，
    // 下面的分层算法在「流向轴 = x」的抽象空间里计算（x = 步骤序号方向，y = 同级并排方向），
    // 出图前统一转置成屏幕坐标，因此常量在算法里分别落到另一条轴上。
    const NODE_W = 220
    const NODE_H = 66
    const TERM_W = 140
    const TERM_H = 44
    const NODE_SEP = 88
    const RANK_SEP = 116
    const EDGE_LANE_GAP = 82
    const EDGE_LANE_SEP = 38
    const EDGE_ROUTE_STUB = 34
    const EDGE_LABEL_H = 18
    const MARGIN_X = 56
    const MARGIN_Y = 64
    const CANVAS_PAD = 24
    // 默认视图比例（FEAT-101 V-6）：按可读比例落在入口段，不 fit 全图——
    // 节点多时 fit 会落到 0.3 下限，节点文字不可读。取值与原型默认 85% 一致。
    const DEFAULT_VIEW_SCALE = 0.85
    const END_NODE = '$end'
    const HUMAN_DECISION_ID = '$human-decision'
    const STATUS_COLOR = { running: 'var(--vwf-accent)', pass: 'var(--vwf-ok)', fail: 'var(--vwf-err)', human: 'var(--vwf-warn)' }
    // 状态双通道（FEAT-86 / V-4）：形状与文字同时表达状态，不只用颜色。
    // 形状冗余编码色调分组——✓ 终态通过 / ✕ 终态失败 / ● 进行中 /
    // ! 等待人工或受阻（可恢复等待态）；灰度或色觉差异下仍可读出状态。
    const STATUS_SHAPE = { ok: '✓', err: '✕', run: '●', wait: '!' }
    const EDGE_OK = 'var(--vwf-accent)'
    const EDGE_FAIL = 'var(--vwf-err)'
    const EDGE_TECH = 'var(--vwf-text-3)'
    const EDGE_SELECTED = 'var(--vwf-text)'
    const ACCENT = 'var(--vwf-accent)'
    const SCHEMA_DEBOUNCE_MS = 2000
    const VALIDATE_DEBOUNCE_MS = 350

    function clone(x) { return JSON.parse(JSON.stringify(x)) }

    // ── 拓扑与布局（对应 workflowGraph.ts 的 successTopologyOrder /
    //    deriveEntryCandidateIds / computeBackwardLanes / layoutSuccessPath）──
    // 两级序号：主序号 = 前向最长路列（横轴 0…n）；同列多节点 = m.1…m.k（纵轴）。
    // `$human-decision` 为透明跳板：A→HD→B 在排版上等价于前向边 A→B（回退旁路除外）。
    // 基图邻接（不含 HD）：用于判断 HD 出边是否回指上游（如验收退回→开发）。
    function buildBaseForwardAdj(dsl, idSet) {
      const adj = new Map()
      idSet.forEach(id => adj.set(id, []))
      ;(dsl.edges || []).forEach(e => {
        if (!isStructuralEdge(e) || isRollbackEdge(e)) return
        if (e.from === e.to) return
        if (e.from === HUMAN_DECISION_ID || e.to === HUMAN_DECISION_ID) return
        if (!idSet.has(e.from) || !idSet.has(e.to)) return
        adj.get(e.from).push(e.to)
      })
      return adj
    }
    function canReachInAdj(adj, from, to) {
      if (from === to) return true
      const seen = new Set()
      const stack = [from]
      while (stack.length) {
        const id = stack.pop()
        if (seen.has(id)) continue
        seen.add(id)
        for (const next of (adj.get(id) || [])) {
          if (next === to) return true
          if (!seen.has(next)) stack.push(next)
        }
      }
      return false
    }
    // 排版用前向边对：真实节点↔真实节点/$end，含 HD 透传；跳过回退与「HD 出边回指上游」。
    function forEachLayoutForwardPair(dsl, idSet, visit) {
      const edges = dsl.edges || []
      const baseAdj = buildBaseForwardAdj(dsl, idSet)
      const hdOuts = edges.filter(e =>
        e && e.from === HUMAN_DECISION_ID && isStructuralEdge(e) && !isRollbackEdge(e) && e.to !== HUMAN_DECISION_ID
      )
      edges.forEach(e => {
        if (!isStructuralEdge(e) || isRollbackEdge(e)) return
        if (e.from === e.to) return
        if (e.from === HUMAN_DECISION_ID) return
        if (!idSet.has(e.from)) return
        if (e.to === HUMAN_DECISION_ID) {
          hdOuts.forEach(out => {
            if (out.to === END_NODE) { visit(e.from, out.to, out); return }
            if (!idSet.has(out.to)) return
            // 目标能到达起点 ⇒ 回退旁路（退回开发等），不参与主序号前进
            if (canReachInAdj(baseAdj, out.to, e.from)) return
            visit(e.from, out.to, out)
          })
          return
        }
        if (idSet.has(e.to) || e.to === END_NODE) {
          // 成功环：目标已能回到起点则不推进主序号，避免画布被横向撑爆
          if (e.to !== END_NODE && canReachInAdj(baseAdj, e.to, e.from)) return
          visit(e.from, e.to, e)
        }
      })
    }
    function successTopologyOrder(dsl) {
      const ids = (dsl.nodes || []).map(n => n && n.id).filter(Boolean)
      const idSet = new Set(ids)
      const adjacency = new Map()
      const indegree = new Map()
      ids.forEach(id => { adjacency.set(id, []); indegree.set(id, 0) })
      forEachLayoutForwardPair(dsl, idSet, (from, to) => {
        if (!idSet.has(to)) return
        adjacency.get(from).push(to)
        indegree.set(to, (indegree.get(to) || 0) + 1)
      })
      const queued = new Set()
      const queue = []
      const pushRoot = (id) => { if (!idSet.has(id) || queued.has(id)) return; queued.add(id); queue.push(id) }
      pushRoot(dsl.entry)
      ids.forEach(id => { if ((indegree.get(id) || 0) === 0) pushRoot(id) })
      const ordered = []
      const leftover = () => ids.filter(id => !queued.has(id))
      while (queue.length || leftover().length) {
        if (!queue.length) pushRoot(leftover()[0])
        const id = queue.shift()
        ordered.push(id)
        ;(adjacency.get(id) || []).forEach(next => {
          indegree.set(next, (indegree.get(next) || 0) - 1)
          if ((indegree.get(next) || 0) === 0) pushRoot(next)
        })
      }
      const order = new Map()
      ordered.forEach((id, i) => order.set(id, i))
      return order
    }

    function isBackwardEdge(from, to, order) {
      const s = order.get(from)
      const tt = order.get(to)
      return s !== undefined && tt !== undefined && tt < s
    }

    function normalizeEntry(dsl) {
      const candidates = deriveEntryCandidates(dsl)
      const entry = candidates.length === 1 ? candidates[0] : (dsl.entry || '')
      return dsl.entry === entry ? dsl : { ...dsl, entry }
    }

    function computeBackwardLanes(edges, order) {
      const lanes = new Map()
      edges.forEach((e, index) => {
        if (isBackwardEdge(e.from, e.to, order)) lanes.set(index, lanes.size)
      })
      return lanes
    }

    // 边避让：跨节点/回路边统一走上方正交车道；同标签位置的重复边也改走独立车道。
    // 边避让规则：
    //   - 从左往右且需要绕行（跨 1+ 节点）→ 往下绕行；
    //   - 从右往左（回退/失败）→ 往上绕行；
    //   - 无遮挡的前向边 → 直连。
    // 起点锚点在每个节点右边框上按「上绕 / 直连 / 下绕」从上到下占用；终点固定为目标
    // 节点左边框垂直居中。保证同节点多边起点不重叠（规则 5/6）。
    function computeEdgeRoutes(edges, pos, lanes) {
      const routes = new Map()
      const infos = []
      const laneCount = { up: 0, down: 0 }
      ;(edges || []).forEach((e, index) => {
        const a = pos[e.from]
        const b = pos[e.to]
        if (!a || !b) return
        const x1 = a.x + a.w
        const y1 = a.y + a.h / 2
        const x2 = b.x
        const y2 = b.y + b.h / 2
        const left = Math.min(x1, x2)
        const right = Math.max(x1, x2)
        const between = Object.keys(pos).map(id => ({ id, p: pos[id] })).filter(item => {
          const p = item.p
          if (item.id === e.from || item.id === e.to) return false
          return p.x < right && p.x + p.w > left
        })
        const backward = lanes.has(index)
        // 跨节点定义：前向边的水平区段内存在任一无关节点 → 下绕。
        const kind = backward ? 'up' : (between.length > 0 ? 'down' : 'direct')
        infos.push({ index, e, x1, y1, x2, y2, between, kind })
      })

      // 起点锚点固定 3 个槽位：上绕=上槽、直连=中槽、下绕=下槽；同类边共享同一槽位。
      const borderAnchor = (id, kind) => {
        const node = pos[id]
        if (!node) return 0
        const pad = 8
        const safeTop = node.y + pad
        const safeBottom = node.y + node.h - pad
        const slot = kind === 'up' ? 0 : kind === 'direct' ? 1 : 2
        return safeTop + (slot + 0.5) * ((safeBottom - safeTop) / 3)
      }

      // 平行直连边共享起点槽位与终点垂直居中，但曲线必须分离以免后画的 path 拦截点击。
      const parallelDirect = new Map()
      infos.forEach((info) => {
        if (info.kind !== 'direct') return
        const pk = info.e.from + '->' + info.e.to
        const list = parallelDirect.get(pk) || []
        list.push(info)
        parallelDirect.set(pk, list)
      })

      infos.forEach((info) => {
        const { index, e, x1, x2, y1, y2, between, kind } = info
        const yStart = borderAnchor(e.from, kind)
        const yEnd = y2
        if (kind === 'direct') {
          const pk = e.from + '->' + e.to
          const list = parallelDirect.get(pk) || []
          const parallelIndex = list.indexOf(info)
          const parallelCount = list.length
          routes.set(index, { kind, yStart, yEnd, routed: false, parallelIndex, parallelCount })
          return
        }
        const lane = kind === 'up' ? laneCount.up++ : laneCount.down++
        const boundaryTop = Math.min(y1, y2, ...between.map(item => item.p.y))
        const boundaryBottom = Math.max(y1, y2, ...between.map(item => item.p.y + item.p.h))
        const laneY = kind === 'up'
          ? boundaryTop - EDGE_LANE_GAP - lane * EDGE_LANE_SEP
          : boundaryBottom + EDGE_LANE_GAP + lane * EDGE_LANE_SEP
        routes.set(index, {
          kind,
          yStart,
          yEnd,
          routed: true,
          laneY,
          channelStart: x1 + EDGE_ROUTE_STUB,
          channelEnd: x2 - EDGE_ROUTE_STUB,
          labelX: (x1 + EDGE_ROUTE_STUB + x2 - EDGE_ROUTE_STUB) / 2,
          labelY: laneY,
        })
      })
      return routes
    }

    // 分层布局：前向结构边（含 HD 透传）最长路定主序号；同列按拓扑序定子序号并堆叠。
    // 抽象空间里 x = 流向轴（主序号前进方向）、y = 同级并排轴；出图前转置为屏幕坐标，
    // 于是入口落在顶部、流程自上而下展开，同一主序号的兄弟步骤左右并排（V-12）。
    function layoutGraph(dsl, extraTerminals) {
      const nodeIds = (dsl.nodes || []).map(n => n.id).filter(Boolean)
      const idSet = new Set(nodeIds)
      const order = successTopologyOrder(dsl)
      const terminalIds = []
      ;(dsl.edges || []).forEach(e => { if (e.to === END_NODE && terminalIds.indexOf(END_NODE) < 0) terminalIds.push(END_NODE) })
      ;(extraTerminals || []).forEach(id => { if (terminalIds.indexOf(id) < 0) terminalIds.push(id) })
      const allIds = nodeIds.concat(terminalIds)
      // 抽象尺寸：w = 沿流向的占用（转置后成为节点高度），h = 同级并排的占用（成为节点宽度）
      const sizeOf = (id) => id === END_NODE ? { w: TERM_H, h: TERM_W } : { w: NODE_H, h: NODE_W }

      // 主序号（rank）：前向边最长路；回退边 / HD 回指上游不把目标拉到更右
      const rank = {}
      allIds.forEach(id => { rank[id] = 0 })
      let changed = true
      let guard = 0
      while (changed && guard++ < 100) {
        changed = false
        forEachLayoutForwardPair(dsl, idSet, (from, to) => {
          if (!(idSet.has(to) || to === END_NODE)) return
          if (rank[from] + 1 > (rank[to] || 0)) { rank[to] = rank[from] + 1; changed = true }
        })
      }
      // $end 也可能只被非透传 failure 边指向；补一次直接边（非 rollback 结构边）
      ;(dsl.edges || []).forEach(e => {
        if (!e || e.to !== END_NODE || !idSet.has(e.from)) return
        if (isRollbackEdge(e)) return
        if (!isStructuralEdge(e) && isBackwardEdge(e.from, e.to, order)) return
        if (rank[e.from] + 1 > (rank[END_NODE] || 0)) rank[END_NODE] = rank[e.from] + 1
      })

      const layers = new Map()
      allIds.forEach(id => {
        const r = rank[id] || 0
        if (!layers.has(r)) layers.set(r, [])
        layers.get(r).push(id)
      })
      const ranks = Array.from(layers.keys()).sort((a, b) => a - b)
      ranks.forEach(r => layers.get(r).sort((a, b) => (order.get(a) || 0) - (order.get(b) || 0)))

      // 两级序号标签：单列单节点 → "m"；同列多个 → "m.1"…"m.k"（$end 不标业务序号）
      const seqLabels = {}
      ranks.forEach(r => {
        const ids = layers.get(r).filter(id => id !== END_NODE)
        if (ids.length === 1) {
          seqLabels[ids[0]] = String(r)
        } else {
          ids.forEach((id, i) => { seqLabels[id] = r + '.' + (i + 1) })
        }
      })

      // 每层高度与整体居中
      const layerHeights = new Map()
      let maxLayerH = 0
      ranks.forEach(r => {
        const ids = layers.get(r)
        const hsum = ids.reduce((sum, id) => sum + sizeOf(id).h, 0) + NODE_SEP * (ids.length - 1)
        layerHeights.set(r, hsum)
        if (hsum > maxLayerH) maxLayerH = hsum
      })
      const pos = {}
      let x = MARGIN_X
      ranks.forEach(r => {
        const ids = layers.get(r)
        let layerW = 0
        ids.forEach(id => { layerW = Math.max(layerW, sizeOf(id).w) })
        let y = MARGIN_Y + (maxLayerH - layerHeights.get(r)) / 2
        ids.forEach(id => {
          const s = sizeOf(id)
          pos[id] = { x: x, y: y, w: s.w, h: s.h }
          y += s.h + NODE_SEP
        })
        x += layerW + RANK_SEP
      })
      let maxX = 0
      let maxY = 0
      allIds.forEach(id => { const p = pos[id]; if (p) { maxX = Math.max(maxX, p.x + p.w); maxY = Math.max(maxY, p.y + p.h) } })
      const lanes = computeBackwardLanes(dsl.edges || [], order)
      const routes = computeEdgeRoutes(dsl.edges || [], pos, lanes)
      // 上绕车道计入上边界（不足时整体下移）；下绕车道计入下边界。
      let minRouteY = Infinity
      let maxRouteY = -Infinity
      routes.forEach(route => {
        if (!route.routed) return
        minRouteY = Math.min(minRouteY, route.laneY)
        maxRouteY = Math.max(maxRouteY, route.laneY + EDGE_LABEL_H)
      })
      const routeShift = minRouteY < CANVAS_PAD ? CANVAS_PAD - minRouteY : 0
      if (routeShift > 0) {
        allIds.forEach(id => { if (pos[id]) pos[id].y += routeShift })
        routes.forEach(route => {
          route.yStart += routeShift
          route.yEnd += routeShift
          if (route.routed) { route.laneY += routeShift; route.labelY += routeShift }
        })
        maxY += routeShift
        maxRouteY += routeShift
      }
      const contentBottom = Math.max(maxY, maxRouteY > -Infinity ? maxRouteY : maxY)
      // ── 转置为屏幕坐标（V-12）──
      // 抽象点 (a, b) → 屏幕 (x = b, y = a)：节点矩形交换宽高，边路径逐点转置后即为
      // 「源节点下边框出手、目标节点上边框入手」的纵向连线；回环与跨节点避让车道
      // 分别走在节点左右两侧（抽象空间的上绕/下绕）。
      const screenPos = {}
      allIds.forEach(id => {
        const p = pos[id]
        if (p) screenPos[id] = { x: p.y, y: p.x, w: p.h, h: p.w }
      })
      const screenRoutes = new Map()
      routes.forEach((route, index) => {
        const e = (dsl.edges || [])[index]
        const a = e && pos[e.from]
        const b = e && pos[e.to]
        if (!a || !b) return
        const out = a.x + a.w
        const back = b.x
        const start = { startX: route.yStart, startY: out }
        if (route.routed) {
          screenRoutes.set(index, {
            kind: route.kind, ...start,
            d: 'M ' + route.yStart + ' ' + out
              + ' L ' + route.yStart + ' ' + route.channelStart
              + ' L ' + route.laneY + ' ' + route.channelStart
              + ' L ' + route.laneY + ' ' + route.channelEnd
              + ' L ' + route.yEnd + ' ' + route.channelEnd
              + ' L ' + route.yEnd + ' ' + back,
            labelX: route.laneY, labelY: route.labelX,
          })
          return
        }
        // 平行直连边：共享起点槽位与终点锚点，靠腰部偏移分离曲线与命中路径
        const off = (route.parallelCount > 1 && route.parallelIndex != null)
          ? (route.parallelIndex - (route.parallelCount - 1) / 2) * 3
          : 0
        const waist = (out + back) / 2 + off
        screenRoutes.set(index, {
          kind: route.kind, ...start,
          d: 'M ' + route.yStart + ' ' + out + ' C ' + route.yStart + ' ' + waist + ', ' + route.yEnd + ' ' + waist + ', ' + route.yEnd + ' ' + back,
          labelX: (route.yStart + route.yEnd) / 2, labelY: waist,
        })
      })
      return { pos: screenPos, W: contentBottom + MARGIN_Y, H: maxX + MARGIN_X, lanes, routes: screenRoutes, order, seqLabels, rank }
    }

    function uniqueNodeId(dsl, base) {
      let candidate = base
      let index = 1
      while ((dsl.nodes || []).some(n => n.id === candidate)) { index += 1; candidate = base + '-' + index }
      return candidate
    }

    function sanitizeNodeId(value, dsl, currentId) {
      const sanitized = String(value || '').trim().replace(/[\\/:*?"<>|\x00-\x1F\x7F]/g, '-')
      if (!sanitized) return currentId || uniqueNodeId(dsl, 'node')
      if (sanitized === currentId) return sanitized
      return (dsl.nodes || []).some(n => n.id === sanitized) ? uniqueNodeId(dsl, sanitized) : sanitized
    }

    // ── 基础表单件 ──────────────────────────────────────────────────────────
    function HelpDot(props) {
      return h('span', { className: 'vwf-help', title: props.text }, '?')
    }

    function Field(props) {
      const errs = props.errors || []
      return h('div', { className: fieldClass },
        h('div', { className: fieldLabelClass + (errs.length ? ' err' : '') },
          h('span', null, props.label),
          props.help ? h(HelpDot, { text: props.help }) : null,
          props.required ? h('span', { className: 'req' }, '*') : null
        ),
        props.children,
        errs.map((m, i) => errLine(m, null, i))
      )
    }

    function modelEntries(providers, providerId) {
      const hit = (providers || []).find((p) => p && p.id === providerId)
      return ((hit && hit.models) || []).map((m) => (typeof m === 'string' ? { id: m, efforts: [] } : { id: String((m && m.id) || ''), efforts: (m && m.efforts) || [] })).filter((m) => m.id)
    }
    function effortsFor(providers, providerId, modelId) {
      const hit = modelEntries(providers, providerId).find((m) => m.id === modelId)
      return hit ? hit.efforts.filter((e) => e && e.id) : []
    }
    function ReasonSelect(props) {
      const known = effortsFor(props.providers, props.provider, props.model)
      const saved = String(props.value || '').trim()
      const efforts = saved && !known.some((e) => e.id === saved) ? known.concat([{ id: saved, name: saved }]) : known
      return h(VwfSelect, {
        value: saved,
        disabled: !!props.disabled || !(props.provider && props.model && efforts.length),
        options: [{ value: '', label: !props.provider ? t('reasoningNeedProvider') : !props.model ? t('reasoningNeedModel') : efforts.length ? t('modelOverrideKeepDefault') : t('reasoningNone') }].concat(efforts.map((e) => ({ value: e.id, label: e.name || e.id }))),
        onChange: props.onChange,
      })
    }
    function VwfSelect(props) {
      // 支持分组选项：option 带 group 时按连续 group 渲染 <optgroup>（角色选择区分
      // 内置/自定义；无 group 的选项（占位、兜底值）平铺在 optgroup 之外）。
      const renderOpt = (o) => h('option', { key: o.value, value: o.value, title: o.title || '', disabled: o.disabled === true }, o.label)
      const groups = []
      const flat = []
      let cur = null
      for (const o of props.options || []) {
        if (o && o.group) {
          if (!cur || cur.group !== o.group) { cur = { group: o.group, items: [] }; groups.push(cur) }
          cur.items.push(o)
        } else {
          flat.push(o)
          cur = null
        }
      }
      return h('select', {
        className: 'vwf-select' + (props.className ? ' ' + props.className : '') + (props.invalid ? ' err' : ''),
        value: props.value,
        disabled: !!props.disabled,
        title: props.title || '',
        onChange: (ev) => props.onChange(ev.target.value),
      }, flat.map(renderOpt).concat(groups.map(g => h('optgroup', { key: g.group, label: g.group }, g.items.map(renderOpt)))))
    }

    // 宿主目录只列出可用于隔离执行的路由。已保存但缺席的值仅作当前值展示。
    const modelChoices = (ids, current) => ids.map(id => ({ value: id, label: id })).concat(
      current && !ids.includes(current) ? [{ value: current, label: current, disabled: true }] : [])
    function modelNotice(catalog, provider, model) {
      if (!provider || !Array.isArray(catalog?.providers)) return null
      const reason = (catalog.unavailable || []).find(p => p.id === provider)
      const available = catalog.providers.find(p => p.id === provider)
      if (reason || !available) return warnNote(reason?.message || t('modelProviderNotListed', { provider }))
      if (model && available.models?.length && !available.models.includes(model)) return warnNote(t('modelNotListed', { model, provider }))
      return null
    }

    // ── SVG 画布（编辑态与运行看板共用）────────────────────────────────────
    // readOnly = 整块只读视图（无把手/菜单/连线，也不选中）；
    // structureLocked = 仅锁结构（内置模板：仍可点选节点与连接做定位与查看，不能改结构）。
    // 两者都不渲染连线把手与右键菜单。
    // T2b：Editor 异常导致布局为 null 时的安全空布局（画布退化为空图，不崩溃）
    const EMPTY_LAYOUT = { pos: {}, rank: {}, seqLabels: {}, routes: new Map(), W: 400, H: 200 }
    function Canvas(props) {
      const dsl = props.dsl
      const wrapRef = React.useRef(null)
      const svgRef = React.useRef(null)
      const [scale, setScale] = React.useState(1)
      const [panOffset, setPanOffset] = React.useState({ x: 0, y: 0 })
      const [connect, setConnect] = React.useState(null) // {from, x, y}
      const [hoverTarget, setHoverTarget] = React.useState(null) // 拖线时鼠标指向的目标节点（高亮）
      const [menu, setMenu] = React.useState(null) // {x, y}
      const panRef = React.useRef(null)
      // T2b：优先复用上层（Editor）已 memo 的布局；未传 layout 时保持自身计算（RunDetail 只读画布路径）。
      // 仍无条件调用 useMemo 保持 Hooks 顺序；透传时跳过 key 序列化与 layoutGraph 重复计算。
      const providedLayout = props.layout
      const localLayoutKey = providedLayout === undefined
        ? JSON.stringify({ entry: dsl.entry || '', n: (dsl.nodes || []).map(n => n.id), e: (dsl.edges || []).map(e => [e.from, e.to, e.on, e.outcome, e.countRound]), v: props.visibleTerminals || [] })
        : ''
      const lay = React.useMemo(
        () => (providedLayout !== undefined ? (providedLayout || EMPTY_LAYOUT) : layoutGraph(dsl, props.visibleTerminals || [])),
        [providedLayout, localLayoutKey]
      )
      const pos = lay.pos
      const W = lay.W
      const H = lay.H
      const seqLabels = lay.seqLabels || {}

      const fitView = React.useCallback(() => {
        const wrap = wrapRef.current
        if (!wrap) return
        const s = Math.min(1.2, Math.max(0.3, Math.min((wrap.clientWidth - CANVAS_PAD * 2) / W, (wrap.clientHeight - CANVAS_PAD * 2) / H)))
        setScale(s)
        setPanOffset({ x: 0, y: 0 })
        ctx.timeout(() => {
          if (!wrapRef.current) return
          const stageW = Math.max(W * s + CANVAS_PAD * 2, wrapRef.current.clientWidth)
          const stageH = Math.max(H * s + CANVAS_PAD * 2, wrapRef.current.clientHeight)
          wrapRef.current.scrollLeft = Math.max(0, (stageW - wrapRef.current.clientWidth) / 2)
          wrapRef.current.scrollTop = Math.max(0, (stageH - wrapRef.current.clientHeight) / 2)
        }, 0)
      }, [W, H])
      // FEAT-101 V-6：打开时默认「就近清晰」——固定到可读比例并落在入口节点一段，
      // 不再 fit 全图（节点多时 0.3 下限下节点内容看不清）。缩放 / 拖拽 / ⤢ 适配全图
      // 三个能力不变：fitView 仍是同一个函数，只是不再被首帧自动调用。
      const focusEntry = React.useCallback(() => {
        const wrap = wrapRef.current
        if (!wrap) return
        const s = DEFAULT_VIEW_SCALE
        setScale(s)
        setPanOffset({ x: 0, y: 0 })
        ctx.timeout(() => {
          const w = wrapRef.current
          if (!w) return
          // 入口段 = 声明入口节点；未声明时退回首节点（布局自上而下，rank 0 在最上）
          const first = (dsl.nodes || [])[0]
          const anchorId = pos[dsl.entry] ? dsl.entry : (first && pos[first.id] ? first.id : null)
          const a = anchorId ? pos[anchorId] : null
          if (!a) { w.scrollTop = 0; w.scrollLeft = 0; return }
          w.scrollTop = Math.max(0, a.y * s - CANVAS_PAD)
          w.scrollLeft = Math.max(0, (a.x + a.w / 2) * s - w.clientWidth / 2)
        }, 0)
      }, [pos, dsl.entry, dsl.nodes])
      const enteredRef = React.useRef(false)
      React.useEffect(() => {
        if (enteredRef.current) return undefined
        enteredRef.current = true
        // 编辑器宿主是先渲染 <dialog>、再在父级 effect 中 showModal；初始视图延后到
        // 下一轮，确保读到的是弹层打开后的真实可视尺寸，而不是 display:none 的 0 尺寸。
        return ctx.timeout(focusEntry, 0)
      }, [focusEntry])
      React.useEffect(() => { props.registerFit && props.registerFit(fitView) }, [fitView])
      // 定位到指定节点（校验弹窗关闭后聚焦首个问题节点，对应 Gold-Band 的 setCenter）
      const posRef = React.useRef(pos)
      React.useEffect(() => { posRef.current = pos }, [pos])
      React.useEffect(() => {
        props.registerScrollTo && props.registerScrollTo((id) => {
          const p = posRef.current[id]
          const wrap = wrapRef.current
          const svg = svgRef.current
          if (!p || !wrap || !svg) return
          const wrapRect = wrap.getBoundingClientRect()
          const svgRect = svg.getBoundingClientRect()
          const dx = (svgRect.left - wrapRect.left) + p.x * scaleRef.current - wrap.clientWidth / 2
          const dy = (svgRect.top - wrapRect.top) + p.y * scaleRef.current - wrap.clientHeight / 2
          wrap.scrollLeft += dx
          wrap.scrollTop += dy
        })
      }, [])

      // 滚轮缩放（指针锚定；stage 居中后按 SVG 实际屏幕位置换算）
      const scaleRef = React.useRef(scale)
      React.useEffect(() => { scaleRef.current = scale }, [scale])
      React.useEffect(() => {
        const wrap = wrapRef.current
        if (!wrap) return undefined
        const onWheel = (ev) => {
          ev.preventDefault()
          const svg = svgRef.current
          if (!svg) return
          const svgRect = svg.getBoundingClientRect()
          const px = (ev.clientX - svgRect.left) / scaleRef.current
          const py = (ev.clientY - svgRect.top) / scaleRef.current
          const next = Math.min(1.6, Math.max(0.3, +(scaleRef.current * (ev.deltaY < 0 ? 1.12 : 0.89)).toFixed(3)))
          setScale(next)
          ctx.timeout(() => {
            if (!wrapRef.current || !svgRef.current) return
            const nextRect = svgRef.current.getBoundingClientRect()
            wrapRef.current.scrollLeft += (nextRect.left + px * next) - ev.clientX
            wrapRef.current.scrollTop += (nextRect.top + py * next) - ev.clientY
          }, 0)
        }
        wrap.addEventListener('wheel', onWheel, { passive: false })
        return () => wrap.removeEventListener('wheel', onWheel)
      }, [])
      const toGraph = (ev) => {
        const svg = svgRef.current
        if (!svg) return null
        const rect = svg.getBoundingClientRect()
        return { x: (ev.clientX - rect.left) / scale, y: (ev.clientY - rect.top) / scale }
      }

      // 画布拖拽平移：任意非连线把手区域都可拖动；有滚动空间的轴写 scroll，
      // 没有滚动空间的轴写 stage transform，保证小工作流也能四向移动。
      const onPanePointerDown = (ev) => {
        if (connect) return
        if (ev.button !== undefined && ev.button !== 0) return
        const wrap = wrapRef.current
        const target = ev.target
        const inCanvas = target === wrap || !!(target && typeof target.closest === 'function' && target.closest('.vwf-canvas-stage'))
        const isConnectHandle = !!(target && typeof target.closest === 'function' && target.closest('.vwf-handle-src'))
        if (!wrap || !inCanvas || isConnectHandle) return
        ev.preventDefault()
        panRef.current = {
          sx: ev.clientX,
          sy: ev.clientY,
          left: wrap.scrollLeft,
          top: wrap.scrollTop,
          offsetX: panOffset.x,
          offsetY: panOffset.y,
          canScrollX: wrap.scrollWidth > wrap.clientWidth + 1,
          canScrollY: wrap.scrollHeight > wrap.clientHeight + 1,
          moved: false,
        }
        const move = (me) => {
          const p = panRef.current
          if (!p) return
          const dx = me.clientX - p.sx
          const dy = me.clientY - p.sy
          if (Math.abs(dx) + Math.abs(dy) > 3) p.moved = true
          if (p.canScrollX) wrap.scrollLeft = p.left - dx
          if (p.canScrollY) wrap.scrollTop = p.top - dy
          if (!p.canScrollX || !p.canScrollY) {
            setPanOffset({
              x: p.canScrollX ? p.offsetX : p.offsetX + dx,
              y: p.canScrollY ? p.offsetY : p.offsetY + dy,
            })
          }
        }
        const up = () => {
          panRef.current = null
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      const hitNode = (pt) => {
        if (!pt) return null
        for (const id of Object.keys(pos)) {
          const p = pos[id]
          if (pt.x >= p.x && pt.x <= p.x + p.w && pt.y >= p.y && pt.y <= p.y + p.h) return id
        }
        return null
      }

      const onSourceDown = (id, ev) => {
        ev.stopPropagation()
        ev.preventDefault()
        const pt = toGraph(ev)
        if (!pt) return
        setConnect({ from: id, x: pt.x, y: pt.y })
        const move = (me) => {
          const p2 = toGraph(me)
          if (!p2) return
          setConnect(c => (c ? { ...c, x: p2.x, y: p2.y } : c))
          const hit = hitNode(p2)
          setHoverTarget(prev => (prev === hit ? prev : hit))
        }
        const up = (ue) => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          const p2 = toGraph(ue)
          const target = hitNode(p2)
          setConnect(null)
          setHoverTarget(null)
          if (target && target !== id && props.onConnect) props.onConnect(id, target)
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
      }

      const onPaneContextMenu = (ev) => {
        if (props.readOnly || props.structureLocked) return
        ev.preventDefault()
        const wrap = wrapRef.current
        if (!wrap) return
        const rect = wrap.getBoundingClientRect()
        // 菜单为外层相对容器的固定浮层：使用视口坐标
        setMenu({ x: ev.clientX - rect.left, y: ev.clientY - rect.top })
      }

      // ── 边 ──
      const edgeEls = []
      const labelEls = []
      const labelRects = []
      ;(dsl.edges || []).forEach((e, idx) => {
        const a = pos[e.from]
        const b = pos[e.to]
        if (!a || !b) return
        // 路径几何由 layoutGraph 在屏幕坐标里算好（自上而下，V-12）；此处只做渲染与标签避让
        const route = lay.routes.get(idx) || { kind: 'direct', d: '', startX: a.x + a.w / 2, startY: a.y + a.h, labelX: a.x + a.w / 2, labelY: a.y + a.h + 40 }
        const isFail = e.on === 'failure'
        const isTech = e.on === 'technical'
        const color = isFail ? EDGE_FAIL : isTech ? EDGE_TECH : EDGE_OK
        const selected = props.selectedEdge === idx
        const d = route.d
        const labelX = route.labelX
        let labelY = route.labelY
        // 标签按实际短文案估算宽度（11px 字号：CJK 约 11px/字，拉丁约 7px/字，取 9 折中）；
        // 若与节点或已有标签相碰，沿垂直方向持续让位。节点/既有标签都是有限集合，不设固定次数上限。
        const lbl = edgeLabelText(e, { success: t('edgeSuccess'), failure: t('edgeFailure'), technical: t('edgeTechnical') })
        const lblW = Math.max(12, lbl.length * 9)
        let labelBox = { x: labelX - lblW / 2, y: labelY - EDGE_LABEL_H, w: lblW, h: EDGE_LABEL_H }
        const boxesOverlap = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y
        while (true) {
          const hitsNode = Object.keys(pos).some(id => boxesOverlap(labelBox, pos[id]))
          const hitsLabel = labelRects.some(rect => boxesOverlap(labelBox, rect))
          if (!hitsNode && !hitsLabel) break
          labelY += EDGE_LABEL_H
          labelBox = { x: labelX - lblW / 2, y: labelY - EDGE_LABEL_H, w: lblW, h: EDGE_LABEL_H }
        }
        labelRects.push(labelBox)
        edgeEls.push(h('path', {
          key: 'e' + idx, d, fill: 'none',
          className: 'vwf-edge-flow',
          stroke: selected ? EDGE_SELECTED : color,
          strokeWidth: selected ? 4.2 : (isFail || isTech ? 2 : 2.2),
          opacity: isFail || isTech || route.routed ? 0.92 : 1,
          markerEnd: 'url(#vwf-arrow' + (selected ? '-sel' : isFail ? '-fail' : isTech ? '-tech' : '') + ')',
        }))
        edgeEls.push(h('path', {
          key: 'eh' + idx, d, className: 'vwf-edge-hit',
          style: { cursor: props.readOnly ? 'default' : 'pointer' },
          onClick: (ev) => { ev.stopPropagation(); if (!props.readOnly && props.onEdgeClick) props.onEdgeClick(idx) },
        }))
        // 起始点统一小圆点（颜色跟随边的状态），终点由箭头标识。
        edgeEls.push(h('circle', {
          key: 'sd' + idx, className: 'vwf-edge-start', cx: route.startX, cy: route.startY, r: 4,
          fill: selected ? EDGE_SELECTED : color,
          stroke: selected ? EDGE_SELECTED : color, strokeWidth: 1,
        }))
        // 边标签按类型与 outcome 名如实显示；when 条件悬停可见（title），表单/JSON 面板可编辑
        labelEls.push(h('text', {
          key: 'lb' + idx, x: labelX, y: labelY - 6, textAnchor: 'middle', fontSize: 11, fontWeight: selected ? 700 : 600,
          fill: selected ? EDGE_SELECTED : color,
          style: { paintOrder: 'stroke', stroke: selected ? 'var(--vwf-surface)' : 'var(--vwf-canvas)', strokeWidth: 3 },
        }, e.when ? h('title', null, e.when) : null, lbl))
      })

      // ── 节点 ──
      const nodeEls = []
      const candidates = props.entryCandidates || []
      Object.keys(pos).forEach((id) => {
        const p = pos[id]
        const isTerm = id === END_NODE
        const node = isTerm ? null : (dsl.nodes || []).find(n => n.id === id)
        const selected = props.selectedNode === id
        const invalid = !!(props.invalidNodes && props.invalidNodes.has(id))
        const status = props.statusMap ? props.statusMap[id] : null
        const isConnectTarget = !!(connect && hoverTarget === id)
        if (isTerm) {
          nodeEls.push(h('g', {
            key: 'n' + id, 'data-node-id': id, transform: 'translate(' + p.x + ',' + p.y + ')',
            style: { cursor: props.readOnly ? 'default' : 'pointer' },
            onClick: (ev) => { ev.stopPropagation(); if (!props.readOnly && props.onTerminalClick) props.onTerminalClick(id) },
          },
            h('rect', { width: p.w, height: p.h, rx: p.h / 2, fill: 'var(--dsw-alias-bg-layer-1, #1e1e1e)', stroke: isConnectTarget ? ACCENT : 'var(--dsw-alias-border-l3, #555)', strokeWidth: isConnectTarget ? 3 : 1, strokeDasharray: '5 4', opacity: 0.9, ...(isConnectTarget ? { 'data-vwf-connect-target': 'true' } : {}) }),
            h('text', { x: p.w / 2, y: p.h / 2 + 4, textAnchor: 'middle', fontSize: 12, fill: 'var(--dsw-alias-label-secondary, #9a9a9a)' }, t('endNode')),
            h('circle', { className: 'vwf-handle', cx: p.w / 2, cy: 0, r: 4 })
          ))
          return
        }
        const stroke = isConnectTarget ? ACCENT : selected ? ACCENT : invalid ? 'var(--vwf-err)' : status ? STATUS_COLOR[status] : 'var(--vwf-border-strong)'
        const seq = seqLabels[id]
        const seqW = seq ? Math.max(22, 8 + String(seq).length * 7) : 0
        nodeEls.push(h('g', {
          key: 'n' + id, 'data-node-id': id, transform: 'translate(' + p.x + ',' + p.y + ')',
          style: { cursor: props.readOnly ? 'default' : 'pointer' },
          onClick: (ev) => { ev.stopPropagation(); if (!props.readOnly && props.onNodeClick) props.onNodeClick(id) },
        },
          h('rect', {
            className: 'vwf-node-card', width: p.w, height: p.h, rx: 14,
            stroke: stroke, strokeWidth: isConnectTarget ? 3 : (selected || invalid ? 2 : 1),
            ...(isConnectTarget ? { 'data-vwf-connect-target': 'true' } : {}),
            style: isConnectTarget ? { filter: 'drop-shadow(0 0 10px ' + ACCENT + ')' } : selected ? { filter: 'drop-shadow(0 0 8px ' + ACCENT + ')' } : invalid ? { filter: 'drop-shadow(0 0 6px var(--vwf-err))' } : undefined,
          }),
          candidates.indexOf(id) >= 0 ? h('g', { key: 'eb' },
            h('rect', { className: 'vwf-entry-badge', x: -6, y: -9, width: 34, height: 16, rx: 8 }),
            h('text', { className: 'vwf-entry-badge-text', x: 11, y: 3, textAnchor: 'middle' }, t('entryBadge'))
          ) : null,
          seq ? h('g', { key: 'seq', 'data-node-seq': seq },
            h('rect', { className: 'vwf-node-seq-badge', x: 8, y: 8, width: seqW, height: 18, rx: 6 }),
            h('text', { className: 'vwf-node-seq', x: 8 + seqW / 2, y: 21, textAnchor: 'middle' }, seq)
          ) : null,
          h('text', { className: 'vwf-node-label', x: p.w / 2, y: p.h / 2 - 4, textAnchor: 'middle' }, (node && (node.label || node.id)) || id),
          h('text', { className: 'vwf-node-kind', x: p.w / 2, y: p.h / 2 + 15, textAnchor: 'middle' }, (node && node.kind) || 'worker'),
          status ? h('circle', { cx: p.w - 14, cy: 14, r: 6, fill: STATUS_COLOR[status] }) : null,
          // 纵向布局（V-12）：入口把手在上边框中点、出线把手在下边框中点
          !props.readOnly && !props.structureLocked ? h('circle', { className: 'vwf-handle', cx: p.w / 2, cy: 0, r: 4 }) : null,
          !props.readOnly && !props.structureLocked ? h('circle', {
            className: 'vwf-handle vwf-handle-src', cx: p.w / 2, cy: p.h, r: 5,
            onPointerDown: (ev) => onSourceDown(id, ev),
          }) : null
        ))
      })

      // 连线中的临时线
      let connectEl = null
      if (connect && pos[connect.from]) {
        const a = pos[connect.from]
        // 出线预览从源节点下边框中点起，同样自上而下出线（V-12）
        const sx = a.x + a.w / 2
        const sy = a.y + a.h
        const my = sy + (connect.y - sy) / 2
        connectEl = h('path', {
          d: 'M ' + sx + ' ' + sy + ' C ' + sx + ' ' + my + ', ' + connect.x + ' ' + my + ', ' + connect.x + ' ' + connect.y,
          fill: 'none', stroke: ACCENT, strokeWidth: 2, strokeDasharray: '6 5', markerEnd: 'url(#vwf-arrow-sel)',
        })
      }

      return h('div', { className: 'vwf-canvas-host', style: { position: 'relative' } },
        h('div', {
          className: 'vwf-canvas-wrap',
          ref: wrapRef,
          style: props.height ? { height: props.height } : undefined,
          onPointerDown: onPanePointerDown,
        },
          h('div', {
            className: 'vwf-canvas-stage',
            'data-vwf-pane': 'true',
            style: { transform: 'translate(' + panOffset.x + 'px,' + panOffset.y + 'px)' },
          },
            h('svg', {
              className: 'vwf-svg', width: W * scale, height: H * scale, viewBox: '0 0 ' + W + ' ' + H,
              ref: svgRef,
              'data-vwf-pane': 'true',
              onClick: (ev) => { if (panRef.current && panRef.current.moved) return; if (props.onPaneClick) props.onPaneClick() },
              onContextMenu: onPaneContextMenu,
            },
              h('defs', null,
                h('pattern', { id: 'vwf-dots', width: 28, height: 28, patternUnits: 'userSpaceOnUse' },
                  h('circle', { cx: 1, cy: 1, r: 1, fill: 'var(--vwf-border)' })),
                h('marker', { id: 'vwf-arrow', markerWidth: 8, markerHeight: 8, refX: 7, refY: 4, orient: 'auto' }, h('path', { d: 'M0,0 L8,4 L0,8 z', fill: EDGE_OK })),
                h('marker', { id: 'vwf-arrow-fail', markerWidth: 8, markerHeight: 8, refX: 7, refY: 4, orient: 'auto' }, h('path', { d: 'M0,0 L8,4 L0,8 z', fill: EDGE_FAIL })),
                h('marker', { id: 'vwf-arrow-tech', markerWidth: 8, markerHeight: 8, refX: 7, refY: 4, orient: 'auto' }, h('path', { d: 'M0,0 L8,4 L0,8 z', fill: EDGE_TECH })),
                h('marker', { id: 'vwf-arrow-sel', markerWidth: 8, markerHeight: 8, refX: 7, refY: 4, orient: 'auto' }, h('path', { d: 'M0,0 L8,4 L0,8 z', fill: EDGE_SELECTED }))
              ),
              h('rect', { width: W, height: H, fill: 'url(#vwf-dots)', 'data-vwf-pane': 'true' }),
              edgeEls,
              nodeEls,
              connectEl,
              labelEls
            )
          )
        ),
        menu ? h('div', { className: 'vwf-menu', style: { left: menu.x, top: menu.y } },
          h('button', { className: 'vwf-menu-item', onClick: () => { setMenu(null); if (props.onAddTerminal) props.onAddTerminal(END_NODE) } }, t('addEndTarget'))
        ) : null,
        h('div', { className: 'vwf-zoom' },
          h('button', { title: t('zoomIn'), onClick: () => setScale(s => Math.min(1.6, +(s + 0.15).toFixed(2))) }, '+'),
          h('button', { title: t('zoomOut'), onClick: () => setScale(s => Math.max(0.3, +(s - 0.15).toFixed(2))) }, '−'),
          h('button', { title: t('fitView'), onClick: fitView }, '⤢')
        )
      )
    }

    const ARTIFACT_KINDS = ['json', 'markdown', 'text', 'html', 'canvas', 'flowchart', 'diagram']

    function artifactPathFromRecordId(recordId) {
      const parts = String(recordId || '').split(':')
      return parts.length >= 4 ? parts.slice(3).join(':') : recordId
    }

    // 「每个键取最新 Revision」的统一取法（FEAT-84 归档、FEAT-85 attempt 与 node_result
    // 三批各自书写）：差异只在键的取法、平局取先/取后与要不要投影，全部由参数承载。
    function latestBy(list, keyOf, project, strict) {
      const byKey = new Map()
      for (const r of list || []) {
        const key = keyOf(r)
        if (!key) continue
        const cur = byKey.get(key)
        if (!cur || (strict ? (r.record_revision || 0) > (cur.record_revision || 0) : Number(r.record_revision || 0) >= Number(cur.record_revision || 0))) {
          byKey.set(key, project ? project(r) : r)
        }
      }
      return byKey
    }
    function latestArtifactRecords(records) {
      const byId = latestBy(records, (r) => (r && r.record_id) || '', null, true)
      return Array.from(byId.values()).sort((a, b) => String(a.record_id).localeCompare(String(b.record_id)))
    }

    function renderArtifactBody(record) {
      const mt = record && record.body && record.body.media_type
      const val = record && record.body && record.body.value
      if (mt === 'text/html') {
        // iframe 底色是产物自身的内容画布（HTML 未声明背景时浏览器默认白底），
        // 不参与主题 token：换成深色表面会让未声明背景的浅色产物变成不可读的深底浅字。
        return h('iframe', { sandbox: '', title: record.record_id, srcDoc: String(val || ''), style: { width: '100%', height: 220, border: '1px solid var(--vwf-border)', borderRadius: 6, background: '#fff' } })
      }
      if (mt === 'text/markdown' || mt === 'text/plain') {
        return h('pre', { className: codeClass, style: { maxHeight: 220, overflow: 'auto' } }, String(val ?? ''))
      }
      return h('pre', { className: codeClass, style: { maxHeight: 220, overflow: 'auto' } }, JSON.stringify(val, null, 2))
    }

    function ArtifactFilesEditor(props) {
      const files = (props.node.output && props.node.output.files) || {}
      // 基础段用业务词「交付内容」；技术口径（Formal Artifact）在高级层不重复出现
      const label = props.label || t('artifactFiles')
      const entries = Object.entries(files)
      const errorsFor = props.errorsFor || (() => [])
      const setFiles = (next) => {
        const output = { ...(props.node.output || {}) }
        if (next && Object.keys(next).length) output.files = next
        else delete output.files
        if (!output.schema && !output.successCondition && !output.files) {
          props.onUpdate(props.node.id, { output: null })
          return
        }
        props.onUpdate(props.node.id, { output })
      }
      const updateEntry = (oldPath, path, kind) => {
        const next = { ...files }
        if (oldPath !== path && oldPath in next) delete next[oldPath]
        if (path && path.trim()) next[path.trim()] = kind || 'markdown'
        setFiles(next)
      }
      const addEntry = () => {
        let i = entries.length + 1
        let path = 'artifact-' + i + '.md'
        while (files[path]) { i += 1; path = 'artifact-' + i + '.md' }
        setFiles({ ...files, [path]: 'markdown' })
      }
      const removeEntry = (path) => {
        const next = { ...files }
        delete next[path]
        setFiles(next)
      }
      return h('div', { className: 'vwf-subsection' },
        h(Field, { label, help: t('artifactFilesHelp'), errors: errorsFor('output.files') },
          entries.length ? entries.map(([path, kind]) => h('div', { key: path, className: rowClass, style: { gap: 6, marginBottom: 6, flexWrap: 'wrap' } },
            h('input', {
              className: monoInputClass, style: { flex: 2, minWidth: 140 }, value: path, placeholder: 'contract.md',
              disabled: !!props.readOnly,
              onChange: (ev) => updateEntry(path, ev.target.value, kind),
            }),
            h(VwfSelect, {
              value: kind || 'markdown',
              disabled: !!props.readOnly,
              options: ARTIFACT_KINDS.map((k) => ({ value: k, label: k })),
              onChange: (v) => updateEntry(path, path, v),
            }),
            props.readOnly ? null : h('button', { className: smDangerBtnClass, type: 'button', onClick: () => removeEntry(path) }, t('removeArtifact'))
          )) : mutedDiv('—'),
          props.readOnly ? null : h('button', { className: smallButtonClass, type: 'button', style: mt6, onClick: addEntry }, t('addArtifact'))
        )
      )
    }

    // ── 配置栏渐进披露区（FEAT-84 §7.3）────────────────────────────────────
    // 段内出现校验错误时自动展开一次，避免必填错误被折叠藏起来（错误不得静默隐藏）。
    // ── 配置栏三段 tab（V-11，对齐原型 inspector 的 tab 形态）────────────────
    // 渐进披露原则不变：默认停在第一档（业务词），高级设置 / JSON 不切过去就不渲染内容。
    // 带错误的档位标出 ⚠，并在错误签名变化时自动切到该档——避免「保存被拦却看不到是哪个字段」。
    function InspectorTabs(props) {
      const tabs = props.tabs
      const [active, setActive] = React.useState(tabs[0].key)
      const errKey = tabs.filter(tb => tb.hasError).map(tb => tb.key).join(',')
      const lastErrKey = React.useRef(errKey)
      React.useEffect(() => {
        if (errKey && lastErrKey.current !== errKey) setActive(errKey.split(',')[0])
        lastErrKey.current = errKey
      }, [errKey])
      const current = tabs.find(tb => tb.key === active) || tabs[0]
      return h('div', { className: 'vwf-wb-tabs' },
        h('div', { className: 'vwf-wb-tabbar', role: 'tablist' },
          tabs.map(tb => h('button', {
            key: tb.key, type: 'button', role: 'tab',
            className: 'vwf-wb-tab' + (tb.key === current.key ? ' on' : ''),
            'data-vwf-tab': tb.key,
            'aria-selected': tb.key === current.key ? 'true' : 'false',
            title: tb.note || '',
            onClick: () => setActive(tb.key),
          }, tb.label, tb.hasError ? h('span', { className: 'vwf-wb-tab-err' }, '⚠') : null))
        ),
        h('div', { className: 'vwf-wb-tabpanel', role: 'tabpanel' }, current.panel)
      )
    }

    // ── 左侧步骤定位区（FEAT-84 §7.2）──────────────────────────────────────
    // 按画布同一套分层序号列出步骤（与节点角标一一对应）；点击定位画布并选中该节点。
    // 扇出节点额外标注「并行组」，其下游节点标注「汇总」，让扇出与汇总的结构可读。
    function StepNavigator(props) {
      const dsl = props.dsl || {}
      const visibleTerminals = props.visibleTerminals || []
      // T2b：优先复用 Editor 已 memo 的布局；未传 layout 时独立计算（保持 Hooks 顺序不变）
      const providedLayout = props.layout
      const localLayoutKey = providedLayout === undefined
        ? JSON.stringify({ entry: dsl.entry || '', n: (dsl.nodes || []).map(n => n.id), e: (dsl.edges || []).map(e => [e.from, e.to, e.on, e.outcome, e.countRound]), v: visibleTerminals })
        : ''
      const lay = React.useMemo(() => {
        if (providedLayout !== undefined) return providedLayout
        try { return layoutGraph(dsl, visibleTerminals) } catch (e) { return null }
      }, [providedLayout, localLayoutKey])
      if (!lay) return h('div', { className: 'vwf-wb-steps-body' }, mutedDiv('—'))
      const seqLabels = lay.seqLabels || {}
      const rankOf = (id) => (lay.rank && lay.rank[id] != null ? lay.rank[id] : null)
      // 汇总 = 直接接收扇出节点出边的节点（扇出完成后汇聚到它）
      const fanoutIds = (dsl.nodes || []).filter(n => n.kind === 'fanout').map(n => n.id)
      const summaryIds = {}
      ;(dsl.edges || []).forEach(e => { if (e && fanoutIds.indexOf(e.from) >= 0) summaryIds[e.to] = true })
      const seqOrder = (id) => {
        const r = rankOf(id)
        const s = seqLabels[id]
        const sub = s && s.indexOf('.') >= 0 ? Number(s.split('.')[1]) : 0
        return (r == null ? 9999 : r) * 1000 + sub
      }
      const ids = (dsl.nodes || []).map(n => n.id).filter(id => seqLabels[id] != null || rankOf(id) != null)
        .sort((a, b) => seqOrder(a) - seqOrder(b))
      return h('div', { className: 'vwf-wb-steps-body' },
        ids.map(id => {
          const node = (dsl.nodes || []).find(n => n.id === id) || {}
          const on = props.selectedNodeId === id
          return h('button', {
            key: id, type: 'button',
            className: 'vwf-wb-step' + (on ? ' on' : ''),
            'data-node-id': id,
            'aria-current': on ? 'true' : 'false',
            title: (node.label || id) + ' · ' + id,
            onClick: () => props.onPick(id),
          },
            h('span', { className: 'vwf-wb-step-seq' }, seqLabels[id] != null ? String(seqLabels[id]) : '·'),
            h('span', { className: 'vwf-wb-step-label' }, node.label || id),
            summaryIds[id] ? h('span', { className: accentBadgeClass }, t('wbSummaryBadge')) : null,
            node.kind === 'fanout' ? h('span', { className: badgeClass }, t('wbParallelBadge')) : null,
            node.profile ? h('span', { className: 'vwf-wb-step-role' }, node.profile) : null
          )
        }),
        !ids.length ? mutedDiv(t('wbNoSteps')) : null
      )
    }

    // ── 连接清单（FEAT-84 §7.7/V-4/V-5）────────────────────────────────────
    // 直接遍历模板定义的 edges 渲染 —— 不依赖节点侧的结果声明，保证「不漏边」。
    // 三类分组：普通业务路由 / 业务回环 / 调用重试；返工轮次作为独立概念在页脚说明。
    function ConnectionList(props) {
      const dsl = props.dsl || {}
      const edges = dsl.edges || []
      const rankOf = props.rankOf || (() => null)
      const orderOf = (id) => {
        const r = rankOf(id)
        if (r == null) return null
        if (id === END_NODE) return Number.MAX_SAFE_INTEGER
        return r
      }
      const nodeLabel = (id) => {
        if (id === END_NODE) return t('endNode')
        const n = (dsl.nodes || []).find(x => x.id === id)
        return (n && (n.label || n.id)) || id
      }
      const rows = edges.map((e, i) => ({ e, i, cls: connectionClassOf(e, orderOf) }))
      const groups = [
        { cls: 'normal', label: t('wbConnNormal'), help: t('wbConnNormalHelp') },
        { cls: 'loop', label: t('wbConnLoop'), help: t('wbConnLoopHelp') },
        { cls: 'retry', label: t('wbConnRetry'), help: t('wbConnRetryHelp') },
      ]
      // 缺项提示（规格 §11）：源节点声明了业务结果取值，但模板定义里没有对应去向
      const missing = []
      ;(dsl.nodes || []).forEach(n => {
        const name = routingNameOf(n.output && n.output.outcomePath)
        if (!name) return
        routingValuesOf(n).forEach(v => {
          const val = String(v == null ? '' : v).trim()
          if (!val) return
          const hit = edges.some(e => e && e.from === n.id && String(e.outcome == null ? '' : e.outcome) === val)
          if (!hit) missing.push({ node: n.id, label: nodeLabel(n.id), value: val })
        })
      })
      return h('div', { className: 'vwf-wb-conn-body' },
        !edges.length ? mutedDiv(t('wbConnEmpty')) : null,
        groups.map(g => {
          const list = rows.filter(r => r.cls === g.cls)
          if (!list.length) return null
          return h('div', { key: g.cls },
            h('div', { className: 'vwf-wb-conn-group' }, g.label + '（' + list.length + '）'),
            list.map(({ e, i, cls }) => {
              const kindKey = cls === 'retry' ? 'wbConnRetry' : cls === 'loop' ? 'wbConnLoop' : 'wbConnNormal'
              const sub = edgeKind(e) === 'outcome'
                ? t('wbConnBusinessResult') + (e.countRound ? ' · ' + t('edgeCountRound') : '')
                : edgeKind(e) === 'technical' ? t('edgeType_technical')
                  : edgeKind(e) === 'failure' ? t('edgeType_failure') : t('edgeType_success')
              return h('button', {
                key: i, type: 'button',
                className: 'vwf-wb-conn-row' + (props.selectedEdgeIndex === i ? ' on' : ''),
                onClick: () => props.onPickEdge(i),
              },
                h('span', { className: rowClass, style: { gap: 6, flexWrap: 'nowrap' } },
                  h('span', { className: 'vwf-wb-conn-kind ' + cls }, g.label),
                  h('span', { className: 'vwf-wb-conn-route' }, nodeLabel(e.from) + ' → ' + nodeLabel(e.to))
                ),
                h('span', { className: 'vwf-wb-conn-meta' }, sub),
                h('span', { className: 'vwf-wb-conn-meta' }, g.help)
              )
            })
          )
        }),
        missing.length
          ? errLine(t('wbConnMissingEdges') + missing.map(m => m.label + ' · ' + m.value).join('、'), { marginTop: 8 })
          : null,
        h('div', { className: 'vwf-wb-legend' },
          h('div', { className: 'vwf-wb-legend-line' },
            t('wbConnCount', { n: edges.length }) + ' · ' + t('wbConnCountBreakdown', {
              normal: rows.filter(r => r.cls === 'normal').length,
              loop: rows.filter(r => r.cls === 'loop').length,
              retry: rows.filter(r => r.cls === 'retry').length,
            })),
          h('div', { className: 'vwf-wb-legend-line' }, h('b', null, t('wbConnLegendLoop')), t('wbConnLegendLoopHelp')),
          h('div', { className: 'vwf-wb-legend-line' }, h('b', null, t('wbConnLegendRetry')), t('wbConnLegendRetryHelp')),
          h('div', { className: 'vwf-wb-legend-line' }, h('b', null, t('wbConnLegendRounds')), t('wbConnLegendRoundsHelp'))
        )
      )
    }

    // ── 节点配置表单（对应 WorkerNodeInspector）──────────────────────────────
    // #75 S-2b：内置结果预设整会话只拉取一次（undefined=未加载，null=不可用，数组=就绪）。
    // 失败只禁用选择器，不影响手填路由；不做旧数据静默降级。
    let outcomePresetsCache
    let outcomePresetsInflight = null
    function ensureOutcomePresets(cb) {
      if (outcomePresetsCache !== undefined) { cb(outcomePresetsCache); return }
      if (!outcomePresetsInflight) {
        outcomePresetsInflight = host.call('vwf.outcomePresets.list')
          .then((r) => { outcomePresetsCache = (r && r.ok && Array.isArray(r.presets) && r.presets.length) ? r.presets : null })
          .catch(() => { outcomePresetsCache = null })
          .then(() => { outcomePresetsInflight = null; return outcomePresetsCache })
      }
      outcomePresetsInflight.then(cb)
    }
    // 两种映射共用字段/取值编辑器；校验只展示 vwf.validate 的同源结果。
    function MappingEditor(props) {
      const { node, field, dsl } = props
      const completion = field === 'completionPath'
      const out = node.output || {}
      const name = routingNameOf(out[field])
      const [pathDraft, setPathDraft] = React.useState('')
      const [values, setValues] = React.useState([])
      const [dirty, setDirty] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      React.useEffect(() => {
        setPathDraft(name || String(out[field] || '').replace(/^\$\./, ''))
        setValues(routingValuesOf(node, field))
        setDirty(false)
        setNotice(null)
        props.onDirty(false)
      }, [node.id, node.output])
      const ro = props.readOnlyStructure
      const leaf = mappingLeaf(out.schema, name)
      const isBoolean = leaf && leaf.type === 'boolean'
      const status = completion ? { values: [], undeclared: [] } : routingEdgeStatus(dsl, node.id)
      const label = t(completion ? 'completionField' : 'routingFieldName')
      const errors = props.errorsFor('output.' + field).concat(completion && out.completionPath ? props.errorsFor('output.schema') : []).map(e => t(e))
      const candidates = routingCandidates(out.schema, completion)
      const write = (path, nextValues) => {
        const output = applyRoutingWrite(node, path, nextValues, field)
        if (output === out) { setNotice(t('routingNameInvalid')); return }
        props.onUpdate(node.id, { output })
        setValues(routingValuesOf({ output }, field))
        setDirty(false)
        props.onDirty(false)
        setPathDraft(path)
        setNotice(null)
      }
      const listId = 'vwf-mapping-' + field
      const shared = name && routingNameOf(out.completionPath) === routingNameOf(out.outcomePath)
      return h('div', { 'data-vwf-mapping': field },
        h(Field, { label, required: !completion, help: t(completion ? 'completionHelp' : 'routingFieldNameHelp'), errors },
          ro ? h('div', { className: 'vwf-mono' }, pathDraft || t('completionUndeclared')) : h('input', {
            className: monoInputClass, 'aria-label': label, value: pathDraft,
            placeholder: completion ? 'result.completion_type' : 'route', list: listId,
            onChange: (ev) => { setPathDraft(ev.target.value); props.onDirty(true) },
            onBlur: () => {
              const normalized = normalizeRoutingName(pathDraft)
              if (normalized || !pathDraft.trim()) write(normalized)
              else setNotice(t('routingNameInvalid'))
            },
          })
        ),
        h('datalist', { id: listId }, candidates.map(c => h('option', { key: c, value: c }))),
        mutedDiv(t(completion ? 'completionHelp' : 'routingFieldNameHint')),
        shared ? mutedDiv(t('mappingShared')) : null,
        !name ? mutedDiv(t(out[field] ? 'mappingInvalid' : completion ? 'completionUndeclared' : 'routingNeedFieldName')) : h('div', { className: fieldClass },
          h('div', { className: fieldLabelClass }, t(completion ? 'completionValues' : 'routingValues')),
          values.map((v, i) => {
            const st = status.values.find(x => x.value === v)
            const state = st ? st.state : 'missing'
            const dest = completion ? [] : (dsl.edges || []).filter(e => e && e.from === node.id && String(e.outcome == null ? '' : e.outcome) === String(v).trim())
            return h('div', { key: i, className: 'vwf-row ' + (completion ? 'vwf-completion-row' : 'vwf-routing-row'), style: mt4 },
              ro ? h('span', { className: 'vwf-mono' }, v) : h('input', {
                className: monoInputClass, value: v, placeholder: 'pass', disabled: !!isBoolean,
                onChange: (ev) => { const next = values.slice(); next[i] = ev.target.value; setValues(next); setDirty(true); props.onDirty(true) },
                onBlur: () => { if (dirty) write(name, values) },
              }),
              completion ? null : h('span', { className: 'vwf-routing-badge', title: t(state === 'ok' ? 'routingEdgeExists' : state === 'duplicated' ? 'routingEdgeDuplicated' : 'routingEdgeMissing') }, state === 'ok' ? '✅' : state === 'duplicated' ? '❗' : '⚠️'),
              completion ? null : h('span', { className: 'vwf-wb-outcome-to', style: { flex: '0 1 auto', minWidth: 0 } }, dest.length ? '→ ' + dest.map(e => props.nodeLabelOf(e.to)).join('、') : t('wbOutcomeNoTarget')),
              !completion && state !== 'ok' && props.onAddOutcomeEdge && !ro ? h('button', { className: smallButtonClass, onClick: () => props.onAddOutcomeEdge(node.id, v) }, t('routingAddEdge')) : null,
              ro || isBoolean ? null : h('button', { className: 'vwf-btn sm ghost', title: t('routingRemoveValue'), onClick: () => {
                if (st && st.state !== 'missing') { setNotice(t('routingRemoveBlocked')); return }
                write(name, values.filter((_, j) => j !== i))
              } }, '−')
            )
          }),
          ro || isBoolean ? null : h('button', { className: smallButtonClass, style: mt6, onClick: () => { setValues(values.concat([''])); setDirty(true); props.onDirty(true) } }, '＋ ' + t('routingAddValue')),
          !values.length ? mutedDiv(t(completion ? 'completionNoValues' : 'routingValuesEmpty')) : null,
          isBoolean && !completion ? mutedDiv(t('routingBooleanUnsupported')) : null,
          status.undeclared.length ? errLine(t('routingUndeclaredEdges') + status.undeclared.map(x => x.value + ' → ' + x.to).join('、')) : null
        ),
        notice ? errLine(notice) : null
      )
    }

    function NodeInspector(props) {
      const node = props.node
      const output = node.output
      const dsl = props.dsl
      const errorsFor = (field) => (props.fieldErrors || {})['node:' + node.id + ':' + field] || (props.liveErrors || []).filter(e => e.fieldKey === 'node:' + node.id + ':' + field).map(e => e.message)
      const [idDraft, setIdDraft] = React.useState(node.id)
      const [idComposing, setIdComposing] = React.useState(false)
      const [schemaDraft, setSchemaDraft] = React.useState(output?.schema ? JSON.stringify(output.schema, null, 2) : '')
      const [schemaError, setSchemaError] = React.useState(null)
      const [schemaNotice, setSchemaNotice] = React.useState(null)
      const [schemaDirty, setSchemaDirty] = React.useState(false)
      const [mappingDirty, setMappingDirty] = React.useState({})
      // #75 S-2b：结果预设选择器（选择只产生预览，应用始终单次提交；换节点即复位）
      const [presetId, setPresetId] = React.useState('')
      const [presets, setPresets] = React.useState(undefined)
      const [presetConfirming, setPresetConfirming] = React.useState(false)
      const debounceRef = React.useRef(null)

      React.useEffect(() => { setIdDraft(node.id) }, [node.id])
      React.useEffect(() => { setPresetId(''); setPresetConfirming(false) }, [node.id])
      React.useEffect(() => {
        if (presets !== undefined) return
        let live = true
        ensureOutcomePresets((ps) => { if (live) setPresets(ps) })
        return () => { live = false }
      }, [presets])
      React.useEffect(() => {
        setSchemaDraft(output?.schema ? JSON.stringify(output.schema, null, 2) : '')
        setSchemaError(null)
        setSchemaNotice(null)
        setSchemaDirty(false)
        setMappingDirty({})
      }, [node.id])
      React.useEffect(() => () => { if (debounceRef.current) debounceRef.current() }, [])

      const validationEnabled = !!output
      const manualEnabled = !!node.manualCheck
      // 业务结果路由（outcomePath）节点：output.outcomePath 存在即视为该模式，
      // 空串（编辑中）不跳回其他模式
      const routingEnabled = output?.outcomePath != null
      const resultMode = routingEnabled ? 'routing' : validationEnabled ? 'ai' : manualEnabled ? 'manual' : 'none'
      const isFanout = node.kind === 'fanout'
      const failOnValue = node.failOn === undefined ? 'all' : node.failOn
      const failOnMode = Number.isInteger(failOnValue) ? 'number' : failOnValue

      const updateMapping = (id, patch) => {
        props.onUpdate(id, patch)
        if (patch.output.schema) setSchemaDraft(JSON.stringify(patch.output.schema, null, 2))
      }
      // #75 S-2b：预设规划在渲染期按当前节点/边实时计算（纯函数，无副作用）；
      // 确认应用时重新计算一次，前后不一致即放弃旧计划。
      const presetById = presets && presetId ? presets.find((p) => p && p.id === presetId) : null
      const presetEdges = dsl.edges || []
      const presetOpts = { dirtyDraft: Object.values(mappingDirty).some(Boolean) || schemaDirty, readOnly: !!props.readOnlyStructure }
      const presetPlan = presetById ? planOutcomePresetApplication(node, presetById, presetEdges, presetOpts) : null
      const applyPresetPlan = () => {
        if (!presetById) return
        const fresh = planOutcomePresetApplication(node, presetById, presetEdges, presetOpts)
        if (!fresh.applicable || fresh.status === 'BLOCKED' || fresh.status === 'NOOP' || !fresh.candidate) { setPresetConfirming(false); return }
        props.onUpdate(node.id, { output: fresh.candidate })
        if (fresh.candidate.schema) setSchemaDraft(JSON.stringify(fresh.candidate.schema, null, 2))
        setSchemaDirty(false)
        setSchemaError(null)
        setSchemaNotice(null)
        setMappingDirty({})
        setPresetConfirming(false)
      }

      const commitSchema = (value) => {
        if (!value.trim()) {
          props.onUpdate(node.id, { output: { ...(output || {}), schema: null } })
          setSchemaError(null)
          return true
        }
        try {
          const parsed = JSON.parse(value)
          props.onUpdate(node.id, { output: { ...(output || {}), schema: parsed } })
          setSchemaError(null)
          return true
        } catch (e) {
          setSchemaError(t('outputSchemaInvalid'))
          return false
        }
      }
      const onSchemaChange = (value) => {
        setSchemaDraft(value)
        setSchemaError(null)
        setSchemaNotice(null)
        setSchemaDirty(true)
        if (debounceRef.current) debounceRef.current()
        debounceRef.current = ctx.timeout(() => {
          commitSchema(value)
          setSchemaDirty(false)
        }, SCHEMA_DEBOUNCE_MS)
      }
      const beautifySchema = () => {
        if (!schemaDraft.trim()) {
          // 取消残留的 2s 防抖，避免「输入后清空再点 ✨」时旧防抖在稍后把刚填入的模板覆盖为 null
          if (debounceRef.current) debounceRef.current()
          const template = buildSchemaTemplate({
            kind: isFanout ? 'fanout' : 'worker',
            successCondition: (output && output.successCondition) || '',
            verifyBranch: !!node.verifyBranch,
          })
          const formatted = JSON.stringify(template, null, 2)
          setSchemaDraft(formatted)
          setSchemaDirty(false)
          setSchemaError(null)
          setSchemaNotice(t('outputSchemaAutofilled'))
          props.onUpdate(node.id, { output: { ...(output || {}), schema: template } })
          return
        }
        try {
          const formatted = JSON.stringify(JSON.parse(schemaDraft), null, 2)
          setSchemaDraft(formatted)
          setSchemaDirty(false)
          setSchemaError(null)
          setSchemaNotice(null)
          props.onUpdate(node.id, { output: { ...(output || {}), schema: JSON.parse(schemaDraft) } })
        } catch (e) {
          setSchemaError(t('outputSchemaInvalid'))
          setSchemaNotice(null)
        }
      }

      // schema 编辑块（textarea + ✨ 美化 + 错误/提示行）：fanout / ai / routing 三处共用
      const schemaField = (opts) => h(Field, { label: opts.label, required: opts.required, help: opts.help, errors: errorsFor('output.schema') },
        h('div', { style: { position: 'relative' } },
          h('textarea', {
            className: 'vwf-textarea vwf-mono' + (errorsFor('output.schema').length ? ' err' : ''),
            rows: 6, value: schemaDraft, placeholder: t('outputSchemaPlaceholder'),
            disabled: !!props.readOnlyStructure, title: props.readOnlyStructure ? t('wbBuiltinStructureReadonly') : '',
            onChange: (ev) => { if (!props.readOnlyStructure) onSchemaChange(ev.target.value) },
            onBlur: () => { if (!props.readOnlyStructure && schemaDirty) { commitSchema(schemaDraft); setSchemaDirty(false) } },
          }),
          props.readOnlyStructure ? null : h('button', {
            className: smallButtonClass, title: t('outputSchemaBeautify'),
            style: { position: 'absolute', right: 6, top: 6 },
            onMouseDown: (ev) => ev.preventDefault(),
            onClick: beautifySchema,
          }, '✨')
        ),
        schemaError
          ? errLine(schemaError)
          : (schemaNotice ? okLine(schemaNotice) : null)
      )

      const commitNodeId = (value) => {
        if (value === node.id) { setIdDraft(node.id); return }
        props.onUpdate(node.id, { id: value })
      }

      const changeKind = (kind) => {
        if (kind === 'fanout') {
          const nextOutput = { ...(output || {}), schema: output?.schema || null }
          delete nextOutput.successCondition
          // 并行组禁止结果路由与完成映射，显式切换类型时一起清除声明。
          delete nextOutput.outcomePath
          delete nextOutput.completionPath
          setSchemaDraft(nextOutput.schema ? JSON.stringify(nextOutput.schema, null, 2) : '')
          props.onUpdate(node.id, {
            kind: 'fanout',
            items: node.items || '$.args.items',
            failOn: node.failOn === undefined ? 'all' : node.failOn,
            manualCheck: null,
            output: nextOutput,
          })
        } else {
          props.onUpdate(node.id, {
            kind: undefined,
            items: undefined,
            failOn: undefined,
            output: output?.schema ? output : null,
          })
        }
      }

      // provider/model 选项（vwf.models 数据源；当前值不在列表时由 modelChoices 兜底展示为禁用项，
      // 不可选给其他节点——旧 ACP/缺席值仅作当前值显示）
      const providers = props.modelCatalog?.providers || []
      const curProv = node.model && node.model.provider ? node.model.provider : ''
      const curModel = node.model && node.model.model ? node.model.model : ''
      const curReason = node.model && typeof node.model.reasoningEffort === 'string' ? node.model.reasoningEffort : ''
      const withReason = (model, reasoningEffort = curReason) => (
        reasoningEffort ? { ...model, reasoningEffort } : model
      )
      const provOpts = providers.map(p => p.id)
      const modelOpts = (providers.find(p => p.id === curProv) || {}).models || []

      const roles = props.roles || []
      // 角色选择区分内置/自定义（issue-58）：分组下拉 + 空自定义提示 + 管理入口。
      // 来源与摘要复用角色库的同一套判定与生成规则（roleOriginOf / roleSummaryOf），
      // 避免节点角色选择与角色库对同一角色给出不同含义（FEAT-86 收口）。
      const builtinRoles = roles.filter(r => roleOriginOf(r).builtin)
      const customRoles = roles.filter(r => !roleOriginOf(r).builtin)
      const roleLabel = (role) => (role ? (roleSummaryOf(role, 24) ? role.id + ' — ' + roleSummaryOf(role, 24) : role.id) : '')
      const roleTitle = (role) => roleSummaryOf(role, 120)
      const roleOptions = [{ value: '', label: t('selectProfile') }]
        .concat(builtinRoles.map(role => ({ value: role.id, label: roleLabel(role), title: roleTitle(role), group: t('builtinRoles') })))
        .concat(customRoles.map(role => ({ value: role.id, label: roleLabel(role), title: roleTitle(role), group: t('customRoles') })))
      // 当前值不在清单（旧工作流/宿主脏数据）时兜底保留展示
      if (node.profile && !roles.some(r => r.id === node.profile)) roleOptions.push({ value: node.profile, label: node.profile, title: '' })

      // ── 渐进披露分组（FEAT-84 §7.3/V-11）：业务词在前，技术词与 JSON 收进第三档 ──
      // 字段 → 归属档；未选中的档不渲染内容，出错时档位标 ⚠ 并自动切过去。
      const errCount = (fields) => fields.reduce((n, f) => n + errorsFor(f).length, 0)
      // 内置模板结构只读（§9/§11）：控件不可用并给出只读说明，不静默忽略点击
      const ro = !!props.readOnlyStructure
      const roDis = ro ? { disabled: true, title: t('wbBuiltinStructureReadonly') } : {}
      const basicFields = ['label', 'goal', 'profile', 'output.files']
      const outcomeFields = isFanout ? ['failOn'] : ['output.outcomePath', 'output.completionPath', 'output.successCondition']
      const advancedFields = ['id', 'kind', 'items', 'failOn', 'output.schema', 'output.outcomePath']
      if (!node.mechanical) advancedFields.push('model.provider', 'model.model')
      const nodeLabelOf = (id) => {
        if (id === END_NODE) return t('endNode')
        const n = (dsl.nodes || []).find(x => x.id === id)
        return (n && (n.label || n.id)) || id
      }
      // 「从这个步骤往哪走」：出边按连接清单同一套分类，业务结果名与去向都直接可读
      const outEdges = (dsl.edges || []).map((e, i) => ({ e, i })).filter(x => x.e && x.e.from === node.id)
      const outgoingKindLabel = (cls) => cls === 'retry' ? t('wbConnRetry') : cls === 'loop' ? t('wbConnLoop') : t('wbConnNormal')
      const outgoingBlock = h('div', { className: fieldClass, style: { marginTop: 10 } },
        h('div', { className: fieldLabelClass }, t('wbOutgoing'),
          h('span', { className: 'vwf-help', title: t('wbOutgoingHelp') }, '?')),
        outEdges.length
          ? outEdges.map(({ e, i }) => {
            const cls = connectionClassOf(e, props.orderOf)
            const cond = edgeKind(e) === 'outcome'
              ? t('wbConnBusinessResult') + '：' + String(e.outcome == null ? '' : e.outcome)
              : edgeKind(e) === 'technical' ? t('edgeType_technical')
                : edgeKind(e) === 'failure' ? t('edgeType_failure') : t('edgeType_success')
            return h('button', {
              key: i, type: 'button', className: 'vwf-wb-outcome-row',
              onClick: () => { if (props.onPickEdge) props.onPickEdge(i) },
            },
              h('span', { className: rowClass, style: { gap: 6, flexWrap: 'nowrap' } },
                h('span', { className: 'vwf-wb-conn-kind ' + cls }, outgoingKindLabel(cls)),
                h('span', { className: 'vwf-wb-outcome-name' }, nodeLabelOf(e.to))
              ),
              h('span', { className: 'vwf-wb-outcome-to' }, cond)
            )
          })
          : mutedDiv(t('wbOutgoingNone'))
      )

      const basicSection = h(React.Fragment, null,
        h(Field, { label: t('wbFieldStepName'), errors: errorsFor('label') },
          h('input', { className: inputClass, value: node.label || '', ...roDis, onChange: (ev) => { if (!ro) props.onUpdate(node.id, { label: ev.target.value }) } })
        ),
        h(Field, { label: t('wbFieldTask'), required: true, help: isFanout ? t('fanoutItemsHelp') : undefined, errors: errorsFor('goal') },
          h('textarea', { className: 'vwf-textarea' + (errorsFor('goal').length ? ' err' : ''), rows: 3, value: node.goal || '', placeholder: isFanout ? t('fanoutGoalPlaceholder') : t('defaultNodeGoal'), ...roDis, onChange: (ev) => { if (!ro) props.onUpdate(node.id, { goal: ev.target.value }) } })
        ),
        h(Field, { label: t('wbFieldRole'), required: true, help: t('profileHelp'), errors: errorsFor('profile') },
          h(VwfSelect, {
            value: node.profile || '', invalid: errorsFor('profile').length > 0,
            options: roleOptions, disabled: ro, title: ro ? t('wbBuiltinStructureReadonly') : '',
            onChange: (v) => { if (!ro) props.onUpdate(node.id, { profile: v || null }) },
          })
        ),
        !isFanout ? h(ArtifactFilesEditor, { node, readOnly: ro, label: t('wbFieldDeliverable'), onUpdate: (id, patch) => { if (!ro) props.onUpdate(id, patch) }, errorsFor }) : null
      )

      const outcomeSection = h(React.Fragment, null,
        isFanout ? h('div', null,
          h('div', { style: { fontSize: 13, fontWeight: 500, marginTop: 10 } }, t('wbFanoutGroup')),
          mutedDiv(t('wbFanoutGroupHelp'), { marginTop: 2 }),
          h(Field, { label: t('fanoutFailOn'), required: true, help: t('fanoutFailOnHelp'), errors: errorsFor('failOn') },
            h(VwfSelect, {
              value: failOnMode,
              invalid: errorsFor('failOn').length > 0,
              options: [
                { value: 'all', label: 'all' },
                { value: 'any', label: 'any' },
                { value: 'number', label: t('fanoutFailOnNumber') },
              ],
              disabled: ro, title: ro ? t('wbBuiltinStructureReadonly') : '',
              onChange: (value) => { if (!ro) props.onUpdate(node.id, { failOn: value === 'number' ? 0 : value }) },
            }),
            failOnMode === 'number' ? h('input', {
              className: inputClass + (errorsFor('failOn').length ? ' err' : ''),
              type: 'number', min: 0, step: 1, value: failOnValue, ...roDis,
              onChange: (ev) => { if (!ro) props.onUpdate(node.id, { failOn: Math.max(0, Math.trunc(Number(ev.target.value) || 0)) }) },
            }) : null
          ),
          // 扇出未完成不得冒充汇总完成（§9）：把汇总语义写在业务侧，不只在运行页体现
          mutedDiv(t('wbFanoutSummaryWait'), { marginTop: 4 }),
          mutedDiv(t('mappingFanout'))
        ) : h('div', null,
          h('div', { style: { fontSize: 13, fontWeight: 500, marginTop: 10 } }, t('resultMode')),
          mutedDiv(t('resultModeDescription'), { marginTop: 2 }),
          h('div', { className: fieldClass },
            h(VwfSelect, {
              value: resultMode,
              options: [
                { value: 'none', label: t('resultModeNone') },
                { value: 'ai', label: t('outputValidation') },
                { value: 'manual', label: t('manualCheck') },
                { value: 'routing', label: t('resultModeRouting') },
              ],
              disabled: ro, title: ro ? t('wbBuiltinStructureReadonly') : '',
              onChange: (mode) => {
                setSchemaError(null)
                setSchemaDirty(false)
                setSchemaNotice(null)
                const out = output || {}
                // 切档只允许清掉档位专属字段（successCondition / outcomePath / manualCheck），
                // 不得丢 output.schema：内核契约是「output 非空 ⇒ output.schema 必填」，
                // 丢 schema 会让节点变成自己校验不过、且本档没有 schema 输入框可改的死状态。
                setSchemaDraft(out.schema ? JSON.stringify(out.schema, null, 2) : '')
                const kept = (extra) => {
                  const next = { ...(extra || {}) }
                  if (out.schema) next.schema = out.schema
                  if (out.files) next.files = out.files
                  if (out.completionPath) next.completionPath = out.completionPath
                  return Object.keys(next).length ? next : null
                }
                const extra = mode === 'routing' ? { schema: out.schema || null, outcomePath: out.outcomePath || '' }
                  : mode === 'ai' ? { schema: out.schema || null, successCondition: out.successCondition || '' } : {}
                props.onUpdate(node.id, { output: kept(extra), manualCheck: mode === 'manual' ? true : null })
              },
            })
          ),
          resultMode === 'ai' ? mutedDiv(t('outputValidationDescription'), { marginTop: 6 }) : null,
          resultMode === 'manual' ? mutedDiv(t('manualCheckDescription'), { marginTop: 6 }) : null,
          resultMode === 'routing' ? mutedDiv(t('resultModeRoutingDescription'), { marginTop: 6 }) : null,
          resultMode === 'routing' && !ro ? h('div', { className: fieldClass, style: mt6 },
            h('div', { className: fieldLabelClass }, t('presetSelectorLabel')),
            presets === null
              ? mutedDiv(t('presetUnavailable'))
              : h('select', { className: inputClass, value: presetId, onChange: (ev) => { setPresetId(ev.target.value); setPresetConfirming(false) } },
                h('option', { value: '' }, t('presetNone')),
                (presets || []).map((p) => h('option', { key: p.id, value: p.id }, p.nameZh || p.id))),
            presetPlan ? (() => {
              const src = presetPlan.source && presetPlan.source.applicableNodes && presetPlan.source.applicableNodes[0]
              const srcLabel = src ? String(src.templateFile || '').replace(/^templates\//, '') + '#' + src.nodeId : presetPlan.source.presetId
              const diff = presetPlan.differences && presetPlan.differences[0]
              const enumDiff = diff && diff.enumDiff
              const conflict = presetPlan.status === 'BLOCKED' && presetPlan.conflicts[0]
              const edgeDetail = conflict && Array.isArray(conflict.detail)
                ? conflict.detail.map((d) => d.from + ' → ' + d.to + ' (' + d.outcome + ')').join('、')
                : null
              return h('div', { style: mt4 },
                presetById ? mutedDiv(t('presetSource') + ':' + srcLabel + ' · ' + (presetById.outcomePath || '')) : null,
                presetById ? presetById.values.map((v) => h('div', { key: v, className: mutedSmClass },
                  v + (presetById.labelsZh && presetById.labelsZh[v] ? '　' + presetById.labelsZh[v] : ''))) : null,
                presetPlan.status === 'NOOP' ? mutedDiv(t('presetNoop'), { marginTop: 4 }) : null,
                conflict ? errLine(t('presetBlocked') + ':' + (messages['presetConflict_' + conflict.code] || t('presetConflict_UNSAFE_SCHEMA_CHANGE')) + (edgeDetail ? ' ' + edgeDetail : ''), { marginTop: 4 }) : null,
                presetPlan.status === 'CONFIRM' && !presetConfirming && enumDiff && (enumDiff.added.length || enumDiff.removed.length)
                  ? mutedDiv((enumDiff.removed.length ? t('presetDiffEnumRemove') + ':' + enumDiff.removed.join('、') + '　' : '')
                    + (enumDiff.added.length ? t('presetDiffEnumAdd') + ':' + enumDiff.added.join('、') : ''), { marginTop: 4 }) : null,
                presetPlan.warnings.length ? mutedDiv(t('presetMissingEdge') + ':' + presetPlan.warnings.map((w) => w.value).join('、'), { marginTop: 4 }) : null,
                presetPlan.status === 'DIRECT' || presetPlan.status === 'CONFIRM'
                  ? (presetConfirming
                    ? h('div', { style: mt6 },
                      h('div', { className: fieldLabelClass }, t('presetConfirmTitle')),
                      mutedDiv(t('presetConfirmBody', {
                        before: (diff && diff.before) || '—', after: (diff && diff.after) || '—',
                        added: enumDiff && enumDiff.added.length ? enumDiff.added.join('、') : '—',
                        removed: enumDiff && enumDiff.removed.length ? enumDiff.removed.join('、') : '—',
                      })),
                      mutedDiv(t('presetEdgesUntouched')),
                      mutedDiv(t('presetCompletionUntouched')),
                      h('div', { className: 'vwf-confirm-actions', style: mt6 },
                        h('button', { className: smallButtonClass, onClick: () => setPresetConfirming(false) }, t('presetCancel')),
                        h('button', { className: smPrimaryBtnClass, onClick: applyPresetPlan }, t('presetConfirmOk'))))
                    : h('button', { className: smallButtonClass, style: mt6, onClick: () => { if (presetPlan.status === 'CONFIRM') setPresetConfirming(true); else applyPresetPlan() } },
                      presetPlan.status === 'CONFIRM' ? t('presetApplyConfirm') : t('presetApply')))
                  : null,
                presetId ? h('div', { style: mt6 },
                  h('button', { className: 'vwf-btn sm ghost', onClick: () => { setPresetId(''); setPresetConfirming(false) } }, t('presetDismiss'))) : null,
              )
            })() : null,
          ) : null,
          ['outcomePath', 'completionPath'].map(field => field === 'outcomePath' && resultMode !== 'routing' ? null : h(MappingEditor, {
            key: field, node, field, dsl, errorsFor, readOnlyStructure: ro, nodeLabelOf,
            onUpdate: updateMapping, onAddOutcomeEdge: props.onAddOutcomeEdge,
            onDirty: dirty => setMappingDirty(prev => ({ ...prev, [field]: dirty })),
          }))
        ),
        // 这一步的全部去向（两类模板共用一份，避免重复渲染分支）
        outgoingBlock
      )

      const advancedSection = h(React.Fragment, null,
        mutedDiv(t('wbAdvancedHelp'), { marginTop: 10, marginBottom: 2 }),
        h(Field, { label: t('nodeKind'), required: true, errors: errorsFor('kind') },
          h(VwfSelect, {
            value: isFanout ? 'fanout' : 'worker',
            invalid: errorsFor('kind').length > 0,
            options: [
              { value: 'worker', label: t('nodeKindWorker') },
              { value: 'fanout', label: t('nodeKindFanout') },
            ],
            disabled: ro, title: ro ? t('wbBuiltinStructureReadonly') : '',
            onChange: (v) => { if (!ro) changeKind(v) },
          })
        ),
        h(Field, { label: t('nodeId'), required: true, help: t('nodeIdHelp'), errors: errorsFor('id') },
          h('input', {
            className: monoInputClass + (errorsFor('id').length ? ' err' : ''),
            value: idDraft, ...roDis,
            onChange: (ev) => { if (!ro) setIdDraft(ev.target.value) },
            onBlur: (ev) => { if (!ro) commitNodeId(ev.target.value) },
            onCompositionStart: () => setIdComposing(true),
            onCompositionEnd: (ev) => { setIdComposing(false); setIdDraft(ev.currentTarget.value); commitNodeId(ev.currentTarget.value) },
            onKeyDown: (ev) => { if (ev.key === 'Enter' && !idComposing) ev.currentTarget.blur() },
          })
        ),
        isFanout ? h(Field, { label: t('fanoutItems'), required: true, help: t('fanoutItemsHelp'), errors: errorsFor('items') },
          h('input', {
            className: monoInputClass + (errorsFor('items').length ? ' err' : ''),
            value: node.items || '', placeholder: '$.args.items', ...roDis,
            onChange: (ev) => { if (!ro) props.onUpdate(node.id, { items: ev.target.value }) },
          })
        ) : null,
        // AI 服务与模型：技术信息按契约收进高级层；内置模板的默认 / 覆盖入口在流程库侧。
        // 三个字段同一行对齐；推理等级选项来自 vwf.models 的 efforts（本分支功能）。
        node.mechanical ? mutedDiv(t('mechanicalNoModel')) : h(React.Fragment, null,
          h(Field, { label: t('agent'), required: true, help: t('wbAgentHelp'), errors: errorsFor('model.provider') },
            h(VwfSelect, {
              className: 'vwf-select-fit',
              value: curProv,
              options: [{ value: '', label: t('selectAgent') }].concat(modelChoices(provOpts, curProv)),
              disabled: ro || !provOpts.length, title: ro ? t('wbBuiltinStructureReadonly') : '',
              onChange: (v) => { if (!ro) props.onUpdate(node.id, { model: withReason({ provider: v || undefined, model: undefined }, '') }) },
            })
          ),
          h(Field, { label: t('model'), required: true, errors: errorsFor('model.model') },
            h(VwfSelect, {
              className: 'vwf-select-fit',
              value: curModel,
              options: [{ value: '', label: t('selectModel') }].concat(modelChoices(modelOpts, curModel)),
              disabled: ro || !modelOpts.length, title: ro ? t('wbBuiltinStructureReadonly') : '',
              onChange: (v) => { if (!ro) props.onUpdate(node.id, { model: withReason({ provider: curProv || undefined, model: v || undefined }, effortsFor(providers, curProv, v).some((e) => e.id === curReason) ? curReason : '') }) },
            })
          ),
          h(Field, { label: t('reasoningEffort'), help: t('reasoningEffortHelp') },
            h(ReasonSelect, { providers, provider: curProv, model: curModel, value: curReason, disabled: ro, onChange: (v) => { if (!ro) props.onUpdate(node.id, { model: withReason({ provider: curProv || undefined, model: curModel || undefined }, v) }) } })
          ),
          modelNotice(props.modelCatalog, curProv, curModel),
          mutedDiv(t('wbModelScopeNote'), { marginTop: 2 })
        ),
        isFanout
          ? schemaField({ label: t('outputSchema'), help: t('perItemSchemaHelp') })
          : h('div', null,
              resultMode === 'ai' || resultMode === 'routing' || output
                ? schemaField({ label: t('outputSchema'), required: resultMode === 'ai' || resultMode === 'routing', help: t('outputSchemaHelp') })
                : null,
              resultMode === 'ai' ? h(Field, { label: t('successCondition'), required: true, help: t('successConditionHelp'), errors: errorsFor('output.successCondition') },
                h('input', {
                  className: monoInputClass + (errorsFor('output.successCondition').length ? ' err' : ''),
                  value: (output && output.successCondition) || '', placeholder: '$.result == true', ...roDis,
                  onChange: (ev) => { if (!ro) { setSchemaNotice(null); props.onUpdate(node.id, { output: { ...(output || {}), successCondition: ev.target.value } }) } },
                })
              ) : null
            )
      )

      return h('div', { className: 'vwf-section' },
        h('div', { className: rowClass },
          h('strong', null, t('nodeConfig')),
          h('span', { className: spacerClass }),
          h('span', { className: badgeClass }, isFanout ? 'fanout' : 'worker'),
          props.readOnlyStructure ? h('span', { className: accentBadgeClass }, t('builtinBadge')) : null
        ),
        props.readOnlyStructure
          ? h('div', { className: 'vwf-wb-readonly' }, t('wbBuiltinStructureReadonly'))
          : null,
        h(InspectorTabs, {
          tabs: [
            { key: 'basic', label: t('wbSecBasic'), note: t('wbSecBasicNote'), panel: basicSection, hasError: errCount(basicFields) > 0 },
            { key: 'outcome', label: t('wbSecOutcome'), note: t('wbSecOutcomeNote'), panel: outcomeSection, hasError: errCount(outcomeFields) > 0 },
            { key: 'advanced', label: t('wbSecAdvanced'), note: t('wbSecAdvancedNote'), panel: advancedSection, hasError: errCount(advancedFields) > 0 },
          ],
        })
      )
    }

    // ── 边配置表单（对应 EdgeInspector）──────────────────────────────────────
    // 边类型四态与 validate-core 同构：成功（可带 when）/ 失败 / 技术重试（自环）/
    // 业务 outcome（名称 + countRound 回退记账）。类型切换经 updateEdge({kind})
    // 走 applyEdgeKind 互斥清理，保证 on 与 outcome 不并存。
    function EdgeInspector(props) {
      const edge = props.edge
      const dsl = props.dsl
      const index = props.index
      const errorsFor = (field) => (props.fieldErrors || {})['edge:' + index + ':' + field] || []
      const kind = edgeKind(edge)
      const targetOpts = (dsl.nodes || []).map(n => ({ value: n.id, label: (n.label ? n.label + ' · ' : '') + n.id })).concat([{ value: END_NODE, label: END_NODE + ' · ' + t('endNode') }])
      // HD 的 result 边沿原字段编辑；业务 outcome 边编辑 outcome 字段
      const outField = hasOutcomeField(edge) ? 'outcome' : (edge && edge.result !== undefined ? 'result' : 'outcome')
      const outValue = edge[outField] == null ? '' : String(edge[outField])
      // V2（F5）：源节点处于业务结果路由档时，outcome 名称改为「从节点声明取值中选」；
      // 非路由档保持文本输入（兼容手写图）；未被声明的历史/手写取值仍可见并标注。
      const srcValues = routingValuesOf((dsl.nodes || []).find(n => n && n.id === edge.from))
      const usedByOthers = {}
      if (srcValues.length) {
        ;(dsl.edges || []).forEach((e2, i2) => {
          if (i2 === index || !e2 || e2.from !== edge.from) return
          if (e2.outcome === undefined || e2.outcome === null || e2.outcome === '') return
          usedByOthers[String(e2.outcome)] = true
        })
      }
      const ro = !!props.readOnlyStructure
      const roDis = ro ? { disabled: true, title: t('wbBuiltinStructureReadonly') } : {}
      const roSel = ro ? { disabled: true, title: t('wbBuiltinStructureReadonly') } : {}
      return h('div', { className: 'vwf-section' },
        h('div', { className: rowClass },
          h('strong', null, t('edgeConfig')),
          h('span', { className: spacerClass }),
          ro ? null : h('button', { className: smDangerBtnClass, onClick: props.onDelete }, t('deleteEdge'))
        ),
        ro ? h('div', { className: 'vwf-wb-readonly' }, t('wbBuiltinStructureReadonly')) : null,
        h(Field, { label: t('edgeOutcome'), required: true, errors: errorsFor('on') },
          h(VwfSelect, {
            value: kind,
            options: ['success', 'failure', 'technical', 'outcome'].map(v => ({ value: v, label: t('edgeType_' + v) })),
            ...roSel,
            onChange: (v) => { if (!ro) props.onUpdate(index, { kind: v }) },
          })
        ),
        kind === 'outcome' ? h(Field, { label: t('edgeOutcomeName'), required: true, help: srcValues.length ? t('edgeOutcomeNameSelectHelp') : t('edgeOutcomeNameHelp'), errors: errorsFor('outcome') },
          srcValues.length
            ? h(VwfSelect, {
              value: outValue,
              invalid: errorsFor('outcome').length > 0,
              options: [{ value: '', label: t('edgeOutcomePlaceholder') }].concat(srcValues.map((v) => ({
                value: v,
                label: v + (usedByOthers[v] ? '（' + t('edgeOutcomeUsed') + '）' : ''),
              }))).concat(
                outValue && !srcValues.includes(outValue)
                  ? [{ value: outValue, label: outValue + '（' + t('edgeOutcomeUndeclared') + '）' }]
                  : []
              ),
              ...roSel,
              onChange: (v) => { if (!ro) props.onUpdate(index, { [outField]: v }) },
            })
            : h('input', {
              className: monoInputClass + (errorsFor('outcome').length ? ' err' : ''),
              value: outValue, placeholder: 'PASS', ...roDis,
              onChange: (ev) => { if (!ro) props.onUpdate(index, { [outField]: ev.target.value }) },
            })
        ) : null,
        kind === 'outcome' ? h('label', { className: fieldLabelClass, style: { cursor: 'pointer' } },
          h('input', { type: 'checkbox', checked: !!edge.countRound, style: { margin: 0 }, ...roDis, onChange: (ev) => { if (!ro) props.onUpdate(index, { countRound: ev.target.checked }) } }),
          t('edgeCountRound'),
          h('span', { className: 'vwf-help', title: t('edgeCountRoundHelp') }, '?')
        ) : null,
        kind === 'technical' ? mutedDiv(t('edgeTechnicalHelp'), { marginTop: 6 }) : null,
        h(Field, { label: t('edgeTarget'), required: true, errors: errorsFor('to') },
          h(VwfSelect, {
            value: edge.to,
            options: targetOpts, ...roSel,
            onChange: (v) => { if (!ro) props.onUpdate(index, { to: v }) },
          })
        ),
        kind === 'success' ? h(Field, { label: t('edgeWhen'), help: t('edgeWhenHelp'), errors: errorsFor('when') },
          h('input', {
            className: monoInputClass + (errorsFor('when').length ? ' err' : ''),
            value: edge.when || '', placeholder: '$.need_integration_test == true', ...roDis,
            onChange: (ev) => { if (!ro) props.onUpdate(index, { when: ev.target.value }) },
          })
        ) : null
      )
    }

    // ── 角色库管理（issue-58；FEAT-86 收口）────────────────────────────────
    // 从画布「角色库」进入：列表（来源筛选 + 内置/自定义分区）→ 查看详情（只读 +
    // 独立滚动完整职责）→ 编辑/创建表单（名称唯一校验、被引用角色保存前影响范围
    // 确认、重命名仅零引用放行）→ 删除（零引用二次确认 / 有引用阻止并展示引用
    // 位置）。覆盖在编辑器之上（fixed 遮罩），节点未提交的草稿状态不受影响。
    //
    // FEAT-86 收口点：①来源按 builtin 字段判定，分区标题与行内 badge 双重可识别；
    // ②列表摘要最多两行（显式 summary 优先，缺失时由职责生成、不写回原文）；
    // ③完整职责在独立滚动区，列表高度不随全文增长；④Escape 逐层关闭并把焦点
    // 回收到触发元素；⑤来源筛选、查看、编辑、复制、删除、关闭、保存全部键盘可达。
    function RoleManager(props) {
      const [roles, setRoles] = React.useState(null)
      const [loadError, setLoadError] = React.useState(null)
      const [filter, setFilter] = React.useState('all') // 来源筛选：all | builtin | custom
      const [view, setView] = React.useState(props.initialCreate ? 'form' : 'list')
      const [formMode, setFormMode] = React.useState(props.initialCreate ? 'create' : 'edit')
      const [current, setCurrent] = React.useState(null) // 查看/编辑中的角色详情（创建来源）
      const [draftName, setDraftName] = React.useState('')
      const [draftSummary, setDraftSummary] = React.useState('')
      const [draftContent, setDraftContent] = React.useState('')
      const [error, setError] = React.useState(null)
      const [confirm, setConfirm] = React.useState(null) // {kind:'delete'|'blocked'|'impact', role?, usage?, name?, content?}
      const [saving, setSaving] = React.useState(false)
      const dialogRef = React.useRef(null)
      const rowBtnRefs = React.useRef({}) // 角色 id → 行内唯一入口按钮（查看 / 编辑，返回列表后回收焦点）
      const returnFocusRef = React.useRef(null) // 待回收焦点的角色 id
      const confirmReturnRef = React.useRef(null) // 关闭二次确认后要回收焦点的元素
      const newBtnRef = React.useRef(null) // 列表头「新建角色」：关闭浮层后没有指定行的兜底焦点
      const mountedRef = React.useRef(false)
      const refetch = React.useCallback(() => {
        host.call('vwf.roles').then((r) => {
          if (r && r.ok === false) {
            // 读取失败必须与「没有角色」区分（规格 §11）：保持未知态并给出重试入口
            setRoles(null)
            setLoadError((r.errors && r.errors[0] && r.errors[0].message) || t('roleLoadFailed'))
            return
          }
          setLoadError(null)
          setRoles((r && r.roles) || [])
        }).catch((e) => { setRoles(null); setLoadError(t('roleLoadFailed') + String(e)) })
      }, [])
      React.useEffect(() => { refetch() }, [props.syncRev])
      // 焦点回收（V-6）：打开详情/表单时焦点进入浮层容器；Escape/返回回到列表时，
      // 焦点归位到该角色的「查看详情」按钮（行按钮是重新渲染的新节点，故按 id 取当次元素）；
      // 没有指定行时（取消新建等）归位到列表头的「新建角色」，不让焦点掉到 body。
      // 首次挂载即列表层（角色=设置页签），不抢焦点。
      React.useEffect(() => {
        if (!mountedRef.current) { mountedRef.current = true; return }
        const id = view === 'list' ? returnFocusRef.current : null
        if (view === 'list') returnFocusRef.current = null
        const el = id ? rowBtnRefs.current[id] : (view === 'list' ? newBtnRef.current : dialogRef.current)
        if (el && el.focus) el.focus()
      }, [view])
      const backToList = () => { setError(null); setView('list'); setCurrent(null) }
      const closeConfirm = () => {
        setConfirm(null)
        const el = confirmReturnRef.current
        confirmReturnRef.current = null
        if (el && typeof el.focus === 'function') { try { el.focus() } catch (e) { /* 同上 */ } }
      }
      // Escape 逐层关闭（V-6）：二次确认 → 详情/表单 → 角色管理。捕获阶段拦截，
      // 避免同层编辑器 dialog 的原生 Escape 关闭把整层一起收掉。
      React.useEffect(() => {
        const onKeyDown = (ev) => {
          if (!ev || ev.key !== 'Escape') return
          // 逐层关闭（FEAT-86 V-6）：二次确认 → 详情/表单。列表层已不再是浮层（角色=设置页签），
          // 该层没有可收的内容，必须放行给宿主——否则 Escape 被吞掉，设置面板关不上。
          if (confirm) { ev.preventDefault(); ev.stopPropagation(); closeConfirm() }
          else if (view !== 'list') { ev.preventDefault(); ev.stopPropagation(); backToList() }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => document.removeEventListener('keydown', onKeyDown, true)
      })

      const openView = (id) => {
        returnFocusRef.current = id
        setCurrent(null); setError(null); setView('view')
        host.call('vwf.roles.get', { id }).then((r) => {
          if (r && r.ok) setCurrent(r.role)
          else setError((r && r.errors && r.errors[0] && r.errors[0].message) || t('roleSaveFailed'))
        }).catch((e) => setError(String(e)))
      }
      const openEdit = (id) => {
        // 自定义角色的「编辑」是行内唯一入口（V-3）：与内置「查看」同口径回收焦点
        returnFocusRef.current = id
        setCurrent(null); setError(null)
        host.call('vwf.roles.get', { id }).then((r) => {
          if (r && r.ok) {
            setCurrent(r.role)
            setDraftName(r.role.id)
            setDraftSummary(roleSummaryFieldOf(r.role))
            setDraftContent(roleBodyOf(r.role.content))
            setFormMode('edit')
            setView('form')
          } else setError((r && r.errors && r.errors[0] && r.errors[0].message) || t('roleSaveFailed'))
        }).catch((e) => setError(String(e)))
      }
      const openCreate = (source) => {
        returnFocusRef.current = null
        setCurrent(source || null)
        setDraftName(source ? t('customRoleSuffix', { src: source.id }) : '')
        setDraftSummary(roleSummaryFieldOf(source))
        setDraftContent(source ? roleBodyOf(source.content) : '')
        setFormMode('create')
        setError(null)
        setView('form')
      }
      // 行内「基于此角色创建」（内置与自定义同一入口）：与详情页同路径——先取该角色
      // 全文，再进 create 表单。current 保持 null —— create 分支用 current.builtin===false
      // 判定编辑，复制必须走新建，否则会被当作 update 改写原角色（内置角色只读）。
      const openCloneCustom = (role) => {
        returnFocusRef.current = null
        setCurrent(null); setError(null); setView('form'); setFormMode('create')
        host.call('vwf.roles.get', { id: role.id }).then((r) => {
          if (r && r.ok) {
            setDraftName(t('customRoleSuffix', { src: r.role.id }))
            setDraftSummary(roleSummaryFieldOf(r.role))
            setDraftContent(roleBodyOf(r.role.content))
          } else setError((r && r.errors && r.errors[0] && r.errors[0].message) || t('roleSaveFailed'))
        }).catch((e) => setError(String(e)))
      }
      // 名称权威校验（Host：完整规则——非法字符/首尾点/Windows 保留名 + 唯一性含内置/
      // 自定义/打包回退）。客户端不再维护规则副本；本地只保留空值即时提示（非权威快速通道）。
      const validateNameWithHost = async (name) => {
        const v = await host.call('vwf.roles.validate', { name: name, excludeId: (current && current.builtin === false) ? current.id : undefined }).catch((e) => ({ ok: false, errors: [{ message: String(e) }] }))
        if (v && v.ok === true) return null
        return (v && v.errors && v.errors[0] && v.errors[0].message) || t('roleNameInvalid')
      }
      const validForm = async () => {
        const name = draftName.trim()
        if (!name) { setError(t('roleNameRequired')); return null }
        if (!draftContent.trim()) { setError(t('roleContentRequired')); return null }
        const bad = await validateNameWithHost(name)
        if (bad) { setError(bad); return null }
        return name
      }
      const submitForm = (name, summary, body) => {
        const editingCustom = !!(current && current.builtin === false)
        setError(null)
        setSaving(true)
        // 一句话简介随正文一起落盘（RPC 与数据契约不变：仍是 {name, content}），
        // 只是 content 顶部多一个可摘除的前置块；留空即不写块（沿用职责生成摘要）。
        const content = withRoleSummary(summary, body)
        const call = editingCustom
          ? host.call('vwf.roles.update', { id: current.id, name: name, content: content, draftDsl: props.draftDsl })
          : host.call('vwf.roles.create', { name: name, content: content })
        call.then((r) => {
          if (r && r.ok) {
            if (props.onChanged) props.onChanged()
            refetch()
            setView('list')
            setCurrent(null)
          } else setError((r && r.errors && r.errors[0] && r.errors[0].message) || t('roleSaveFailed'))
        }).catch((e) => setError(t('roleSaveFailed') + String(e))).then(() => setSaving(false))
      }
      const save = async () => {
        const name = await validForm()
        if (!name) return
        const editingCustom = !!(current && current.builtin === false)
        if (!editingCustom) { submitForm(name, draftSummary, draftContent); return }
        host.call('vwf.roles.usage', { id: current.id, draftDsl: props.draftDsl }).then((u) => {
          if (!u || u.ok !== true) {
            // 宿主失败以 ok:false 解析（而非 reject）：同样必须保持表单打开。
            setError(t('roleUsageFailed') + ((u && u.errors && u.errors[0] && u.errors[0].message) || ''))
            return
          }
          const used = u.count > 0
          if (name !== current.id && used) {
            setError(t('roleRenameBlocked', { n: u.count }))
            return
          }
          if (used) { confirmReturnRef.current = dialogRef.current; setConfirm({ kind: 'impact', usage: u, name: name, summary: draftSummary, content: draftContent }) }
          else submitForm(name, draftSummary, draftContent)
        }).catch((e) => {
          // fail-closed：引用统计失败时保持表单打开并展示错误，禁止绕过影响确认保存。
          setError(t('roleUsageFailed') + String(e))
        })
      }
      const confirmSave = () => {
        if (!confirm || !confirm.name) return
        const c = confirm
        setConfirm(null)
        submitForm(c.name, c.summary, c.content)
      }
      const askDelete = (role, trigger) => {
        confirmReturnRef.current = trigger || null
        host.call('vwf.roles.usage', { id: role.id, draftDsl: props.draftDsl }).then((u) => {
          if (!u || u.ok !== true) {
            // fail-closed：引用统计失败时绝不进入删除确认（修复 fail-open：ok:false 曾被
            // 折叠为「零引用」直接放行删除）
            setError(t('roleUsageFailed') + ((u && u.errors && u.errors[0] && u.errors[0].message) || ''))
            return
          }
          setConfirm({ kind: u.count > 0 ? 'blocked' : 'delete', role: role, usage: u })
        }).catch((e) => setError(t('roleUsageFailed') + String(e)))
      }
      const doDelete = () => {
        if (!confirm || !confirm.role) return
        setSaving(true)
        host.call('vwf.roles.remove', { id: confirm.role.id, draftDsl: props.draftDsl }).then((r) => {
          setConfirm(null)
          if (r && r.ok) {
            if (props.onChanged) props.onChanged()
            refetch()
          } else setError((r && r.errors && r.errors[0] && r.errors[0].message) || t('roleDeleteFailed'))
        }).catch((e) => setError(t('roleDeleteFailed') + String(e))).then(() => setSaving(false))
      }

      const originBadge = (role) => {
        const origin = roleOriginOf(role)
        return h('span', { className: badgeClass + (origin.builtin ? ' accent' : '') },
          origin.builtin ? t('builtinRoleBadge') : t('customRoleBadge'))
      }
      // 列表行：名称 + 来源 badge + 最多两行摘要 + 操作组。摘要为显示层生成，
      // 不写回角色原文（规格 §9）；行高不随职责全文增长（V-2）。
      // FEAT-101 V-3（原型 roleRow）：每行只有一个「进入」入口——内置「查看」、自定义「编辑」，
      // 不再并列查看 + 编辑；「基于此角色创建」按原型承载复制语义，删除是既有动作而非并列入口，
      // 两者能力保持（FEAT-86 权限边界：内置不可编辑/删除，自定义可复制/删除）。
      // FEAT-103 V-1：内置行也提供「基于此角色创建」，与自定义行同文案同行为（进新建表单、
      // 落成自定义角色、不写回原内置角色）；行内主入口仍是唯一的「查看」。
      const roleRow = (role) => {
        const origin = roleOriginOf(role)
        const summary = roleSummaryOf(role)
        return h('div', { key: role.id, className: 'vwf-role-row', 'data-vwf-role-origin': origin.key },
          h('div', { className: 'vwf-role-row-main' },
            h('span', { className: 'vwf-role-name' }, role.id),
            originBadge(role)
          ),
          summary ? h('div', { className: 'vwf-role-summary', title: summary }, summary) : null,
          h('div', { className: 'vwf-role-actions' },
            h('button', {
              className: smallButtonClass,
              ref: (el) => { rowBtnRefs.current[role.id] = el },
              onClick: () => { if (origin.builtin) openView(role.id); else openEdit(role.id) },
            }, origin.builtin ? t('viewRole') : t('editRole')),
            h('button', { className: smallButtonClass, onClick: () => openCloneCustom(role) }, t('createFromRole')),
            origin.builtin ? null : h('button', { className: smDangerBtnClass, onClick: () => askDelete(role) }, t('deleteRole'))
          )
        )
      }
      const allRows = roles || []
      const builtinRows = allRows.filter(r => !!r.builtin)
      const customRows = allRows.filter(r => !r.builtin)
      const showBuiltin = filter !== 'custom'
      const showCustom = filter !== 'builtin'
      const sectionTitle = (label) => h('div', { className: 'vwf-role-section-title' }, h('span', null, label))
      // 来源筛选：与原型一致带上分段计数，页签内一眼看出内置/自定义各有多少
      const filterBtn = (key, label, n) => h('button', {
        type: 'button',
        'aria-pressed': filter === key ? 'true' : 'false',
        className: smallButtonClass + (filter === key ? ' primary' : ''),
        onClick: () => setFilter(key),
      }, label + ' ' + n)

      let body = null
      // 固定页脚（原型 modal-foot）：动作与正文分开，职责再长也不会把主操作挤到视口外
      let foot = null
      if (roles === null) {
        body = h('div', { className: 'vwf-role-empty', role: 'alert' }, loadError || t('roleLoading'))
      } else if (view === 'list') {
        body = h('div', null,
          h('div', { className: rowClass, role: 'group', 'aria-label': t('roleLibrary') },
            filterBtn('all', t('roleFilterAll'), allRows.length),
            filterBtn('builtin', t('roleBuiltinShort'), builtinRows.length),
            filterBtn('custom', t('roleCustomShort'), customRows.length)
          ),
          showBuiltin ? h('div', null,
            sectionTitle(t('builtinRoles')),
            h('div', { className: 'vwf-list', style: mt6 },
              builtinRows.map(roleRow),
              !builtinRows.length ? h('div', { className: 'vwf-role-empty' }, t('noBuiltinRoles')) : null
            )
          ) : null,
          showCustom ? h('div', null,
            sectionTitle(t('customRoles')),
            h('div', { className: 'vwf-list', style: mt6 },
              customRows.map(roleRow),
              !customRows.length ? h('div', { className: 'vwf-role-empty' }, t('noCustomRoles')) : null
            )
          ) : null
        )
      } else if (view === 'view') {
        body = current
          ? h('div', null,
              // FEAT-101 V-4：详情展示一句话简介；缺失时由职责生成展示（roleSummaryOf），不写回角色原文
              h('div', { className: 'vwf-role-summary', title: roleSummaryOf(current) }, roleSummaryOf(current)),
              mutedDiv(t('roleViewBuiltin')),
              h('div', { className: 'vwf-role-section-title' }, h('span', null, t('roleContent'))),
              // 独立滚动区 + 键盘可进入：完整职责再长也不撑高列表或弹层
              h('div', { className: 'vwf-role-content', tabIndex: 0 }, current.content || '')
            )
          : h('div', { className: 'vwf-role-empty' }, error || t('roleLoading'))
        // V-1/V-2：内置角色用「基于此角色创建」承载复制语义（原型同一入口，位置=固定页脚主操作），
        // 走 create（新稿），绝不写回原内置角色（FEAT-86 权限边界）
        if (view === 'view' && current) foot = h('div', { className: 'vwf-role-mgr-foot' },
          h('button', { className: primaryBtnClass, onClick: () => openCreate(current) }, '＋ ' + t('createFromRole'))
        )
      } else {
        const editingCustom = !!(current && current.builtin === false)
        body = h('div', null,
          editingCustom ? mutedDiv(t('roleFromSource', { src: current.id })) : null,
          h('div', { className: fieldClass },
            h('label', { className: fieldLabelClass, htmlFor: 'vwf-role-name' }, t('roleName'), h('span', { className: 'req' }, '*')),
            h('input', {
              id: 'vwf-role-name',
              className: inputClass, value: draftName, placeholder: t('roleNamePlaceholder'),
              onChange: (ev) => setDraftName(ev.target.value),
              onBlur: () => {
                const name = draftName.trim()
                if (!name) return
                // 失焦即时提示（Host 权威裁决）：.foo/foo./CON/COM1 等过去仅在保存时报错的
                // 名称现在输入即提示；输入过程不打断，错误在失焦/保存时呈现
                validateNameWithHost(name).then((bad) => { if (bad) setError(bad) })
              },
            })
          ),
          h('div', { className: fieldClass },
            // V-2：一句话简介（选填）——原型字段顺序为 名称 → 简介 → 完整职责
            h('label', { className: fieldLabelClass, htmlFor: 'vwf-role-summary' }, t('roleSummary')),
            h('input', {
              id: 'vwf-role-summary',
              className: inputClass, value: draftSummary, placeholder: t('roleSummaryPlaceholder'),
              onChange: (ev) => setDraftSummary(ev.target.value),
            }),
            mutedDiv(t('roleSummaryHelp'))
          ),
          h('div', { className: fieldClass },
            h('label', { className: fieldLabelClass, htmlFor: 'vwf-role-content' }, t('roleContent'), h(HelpDot, { text: t('roleContentHelp') }), h('span', { className: 'req' }, '*')),
            h('textarea', {
              id: 'vwf-role-content',
              className: 'vwf-textarea vwf-mono', rows: 12, value: draftContent, placeholder: t('roleContentPlaceholder'),
              onChange: (ev) => setDraftContent(ev.target.value),
            })
          )
        )
        foot = h('div', { className: 'vwf-role-mgr-foot' },
          h('button', { className: btnClass, onClick: backToList }, t('cancelRole')),
          h('button', { className: primaryBtnClass, disabled: saving, onClick: save }, t('saveRole'))
        )
      }

      let overlay = null
      if (confirm) {
        if (confirm.kind === 'delete') {
          overlay = modalBox({
            z: 980, gap: true,
            title: t('roleDeleteTitle') + confirm.role.id + t('roleDeleteTitleSuffix'),
            desc: t('roleDeleteDesc'),
            footer: [
              h('button', { className: btnClass, onClick: closeConfirm }, t('cancelRole')),
              h('button', { className: dangerBtnClass, disabled: saving, onClick: doDelete }, t('deleteRole'))
            ]
          })
        } else if (confirm.kind === 'blocked') {
          const usage = confirm.usage || { count: 0, refs: [] }
          overlay = modalBox({
            z: 980,
            title: t('roleBlockedTitle'),
            desc: t('roleDeleteBlocked', { name: confirm.role.id, n: usage.count }),
            body: [(usage.refs || []).length ? h('div', null,
              mutedDiv(t('roleRefs'), { marginBottom: 4 }),
              h('div', { className: 'vwf-role-refs', tabIndex: 0 },
                usage.refs.map((w, wi) => h('div', { key: 'wf' + wi, className: 'vwf-role-ref-line' },
                  (w.workflowName || w.workflowId) + (w.builtin ? '（' + t('builtinRoleBadge') + '）' : '') + '：' +
                  w.nodes.map(n => n.label + '（' + n.id + '）').join('、')
                ))
              )
            ) : null],
            footer: [h('button', { className: primaryBtnClass, onClick: closeConfirm }, t('close'))]
          })
        } else if (confirm.kind === 'impact') {
          overlay = modalBox({
            z: 980, gap: true,
            title: t('roleUsageTitle'),
            desc: t('roleUsageConfirm', { n: confirm.usage.count }),
            footer: [
              h('button', { className: btnClass, onClick: closeConfirm }, t('cancelRole')),
              h('button', { className: primaryBtnClass, onClick: confirmSave }, t('confirmSaveRole'))
            ]
          })
        }
      }

      // V-1：角色库是设置页的独立页签——列表直接内联在页签里（不再嵌在模板编辑画布区域，
      // 也不再套一层自己的浮层）；详情 / 表单 / 二次确认仍走同页的浮层，因此「完整职责独立
      // 滚动、逐层 Escape、焦点回收」三条能力原样保留（FEAT-86 V-2/V-6）。浮层留在页签容器内，
      // 页签本身不随浮层开合而消失。
      return h('div', { className: 'vwf-role-tab', 'data-vwf-roles-tab': '' },
        // V-1（原型 settings-section-head）：标题与说明在左，「新建角色」在右——
        // 新建入口位置与原型一致，仍常驻（不随自定义角色数量消失）。
        view === 'list'
          ? h('div', { className: rowClass, style: { gap: 10, alignItems: 'flex-start' } },
              h('div', { style: { minWidth: 0, flex: 1 } },
                h('div', { className: cardTitleClass }, t('roleManager')),
                mutedDiv(t('roleMgmtHint'), { marginTop: 2 })
              ),
              h('div', { className: rowClass, style: { gap: 6 } },
                h('button', {
                  className: smPrimaryBtnClass, ref: newBtnRef,
                  onClick: () => openCreate(null),
                }, '＋ ' + t('newRole')),
                h('button', { className: smallButtonClass, onClick: refetch }, t('refresh'))
              )
            )
          : null,
        error ? h('div', { className: 'vwf-err-line', role: 'alert' }, error) : null,
        view === 'list'
          ? body
          : h('div', { className: 'vwf-dialog-mask', onClick: backToList },
              h('div', {
                className: 'vwf-role-mgr',
                ref: dialogRef,
                tabIndex: -1,
                role: 'dialog',
                'aria-modal': 'true',
                'aria-label': t('roleManager'),
                onClick: (ev) => ev.stopPropagation(),
              },
                h('div', { className: rowClass },
                  // 浮层标题（原型 modal-head）：内置「内置角色 · 名称」；表单「新建角色 / 编辑角色 · 名称」
                  h('div', { className: 'vwf-dialog-title' }, view === 'view'
                    ? t('builtinRoleBadge') + (current ? ' · ' + (current.name || current.id) : '')
                    : (formMode === 'edit' ? t('editRole') + ' · ' + (current ? current.id : '') : t('newRole'))),
                  h('span', { className: spacerClass }),
                  h('button', { className: smallButtonClass, onClick: backToList }, t('close'))
                ),
                h('div', { className: 'vwf-role-mgr-body' }, body),
                foot
              )
            ),
        overlay
      )
    }

    // ── 编辑器（对应 WorkflowEditor：画布 + JSON 双 tab + 配置面板）──────────
    function Editor(props) {
      const wf = props.wf
      const setWf = props.setWf
      const canvasHeight = props.canvasHeight
      const [tab, setTab] = React.useState('canvas')
      const [selectedNodeId, setSelectedNodeId] = React.useState((wf.nodes[0] || {}).id || null)
      const [selectedEdgeIndex, setSelectedEdgeIndex] = React.useState(null)
      const [visibleTerminals, setVisibleTerminals] = React.useState([])
      const [fieldErrors, setFieldErrors] = React.useState({})
      const [invalidNodeIds, setInvalidNodeIds] = React.useState(new Set())
      // T2c：JSON 草稿惰性物化——画布页签隐藏时保持 null，不执行整图 JSON.stringify(wf, null, 2)；
// 切入 JSON 页签或保存/撤销需要时才生成草稿文本（非法 JSON 现场在已物化时继续保留）。
      const [jsonDraft, setJsonDraft] = React.useState(null)
      // T2c：区分自动生成的格式化草稿与用户手动输入的 JSON 原文；手动原文不参与紧凑语义去重
      const [jsonAuto, setJsonAuto] = React.useState(false)
      const [jsonError, setJsonError] = React.useState(null)
      const [pendingValidation, setPendingValidation] = React.useState(null)
      const [dialogOpen, setDialogOpen] = React.useState(false)
      const [liveErrors, setLiveErrors] = React.useState([])
      // 校验警示（LOC-021）：内核 warnings 此前无编辑器出口——强档缺配对、弱异源等提示
      // 用户在配置时完全看不到。与 errors 同源同生命周期，在状态行下方以警示色展示。
      const [liveWarnings, setLiveWarnings] = React.useState([])
      const [connOpen, setConnOpen] = React.useState(false) // 连接信息弹窗（V-13）
      const validateTimerRef = React.useRef(null)
      const validateSeqRef = React.useRef(0)
      const fitRef = React.useRef(null)
      const scrollToRef = React.useRef(null)
      const scheduleValidate = (snapshot) => {
        const seq = ++validateSeqRef.current
        if (validateTimerRef.current) validateTimerRef.current()
        validateTimerRef.current = ctx.timeout(() => {
          host.call('vwf.validate', { dsl: snapshot }).then(r => {
            if (seq !== validateSeqRef.current) return
            setLiveErrors(r.ok ? [] : (r.errors || []))
            setLiveWarnings(r.warnings || [])
          }).catch((e) => {
            // 实时校验失败也必须可见：否则状态行会一直停在旧结论上
            if (seq !== validateSeqRef.current) return
            setLiveErrors([{ message: t('validateUnavailable') + String((e && e.message) || e) }])
            setLiveWarnings([])
          })
        }, VALIDATE_DEBOUNCE_MS)
      }
      const [historyVersion, setHistoryVersion] = React.useState(0)
      const historyRef = React.useRef({ past: [], future: [] })
      const historyTimerRef = React.useRef(null)
      const pendingHistoryRef = React.useRef(null)
      // 历史上限：长编辑会话防止无限增长。快照持有 DSL 引用或 JSON 原文（含非法现场），
      // 自动生成的格式化草稿与 DSL 紧凑表示去重，用户手写 JSON 保留原文参与比较。
      const HISTORY_MAX = 50
      const HISTORY_DEBOUNCE_MS = 400
      const edgeSigOf = (edge) => edge ? JSON.stringify({ from: edge.from || '', to: edge.to || '', on: edge.on || '', when: edge.when || '' }) : null
      // T2c：惰性捕获——隐藏 JSON 页签时只保存 DSL 快照引用，不在每次编辑时做整图序列化；
      // 只有真实进入历史栈（debounce 落定 / 结构变更立即入栈 / undo-redo）时才按需序列化。
      const captureBefore = (beforeDsl, beforeJson, beforeJsonError, beforeJsonAuto) => ({
        json: beforeJson != null ? beforeJson : null,
        jsonAuto: beforeJson != null && beforeJsonAuto === true,
        dsl: beforeJson != null ? null : beforeDsl,
        jsonError: beforeJsonError || null,
        selNode: selectedNodeId,
        selEdgeSig: edgeSigOf(selectedEdgeIndex !== null && wf.edges && wf.edges[selectedEdgeIndex] ? wf.edges[selectedEdgeIndex] : null),
      })
      const entryJson = (entry) => {
        if (entry._json == null) {
          if (entry.json != null) {
            // T2c：自动生成的格式化草稿与 DSL 紧凑快照归同一比较域；用户手写原文独享 manual 域，
            // 即使单行手写文本恰好等于紧凑 JSON，也不会被自动草稿去重吞掉。
            if (entry.jsonAuto === true) {
              try {
                const parsed = JSON.parse(entry.json)
                entry._json = (parsed && Array.isArray(parsed.nodes)) ? 'auto:' + JSON.stringify(parsed) : 'manual:' + entry.json
              } catch (e) { entry._json = 'manual:' + entry.json }
            } else {
              entry._json = 'manual:' + entry.json
            }
          } else {
            entry._json = 'auto:' + JSON.stringify(entry.dsl)
          }
        }
        return entry._json
      }
      const pushHistoryEntry = (entry) => {
        const h = historyRef.current
        const prev = h.past[h.past.length - 1]
        if (prev && prev.jsonError === entry.jsonError && entryJson(prev) === entryJson(entry)) return
        if (h.past.length >= HISTORY_MAX) h.past.shift()
        h.past.push(entry)
        h.future = []
        setHistoryVersion(v => v + 1)
      }
      const flushHistory = () => {
        if (historyTimerRef.current) { historyTimerRef.current(); historyTimerRef.current = null }
        if (pendingHistoryRef.current) {
          pushHistoryEntry(pendingHistoryRef.current)
          pendingHistoryRef.current = null
        }
      }
      const queueHistory = (entry, mode) => {
        if (mode === false) return
        if (mode === 'now') {
          flushHistory()
          pushHistoryEntry(entry)
          return
        }
        // debounce：窗口内保留最早的 before，连续打字只产生一条撤销记录
        if (!pendingHistoryRef.current) {
          pendingHistoryRef.current = entry
          setHistoryVersion(v => v + 1)
        }
        if (historyTimerRef.current) historyTimerRef.current()
        historyTimerRef.current = ctx.timeout(() => {
          historyTimerRef.current = null
          if (pendingHistoryRef.current) {
            pushHistoryEntry(pendingHistoryRef.current)
            pendingHistoryRef.current = null
          }
        }, HISTORY_DEBOUNCE_MS)
      }
      const applySnapshot = (entry) => {
        const text = entry.json != null ? entry.json : null
        // 草稿快照（含非法 JSON 现场）原样恢复；隐藏页签下的 DSL 快照不物化，切回 JSON 时按当前模型生成
        setJsonDraft(text !== null ? text : (tab === 'json' ? JSON.stringify(entry.dsl, null, 2) : null))
        setJsonAuto(text !== null ? entry.jsonAuto === true : tab === 'json')
        setJsonError(entry.jsonError || null)
        setFieldErrors({})
        setInvalidNodeIds(new Set())
        setLiveErrors([])
        setLiveWarnings([])
        let snapshot
        if (text !== null) {
          let parsed
          try { parsed = JSON.parse(text) } catch (e) {
            // 非法 JSON 中间态：只恢复草稿文案，图模型保持当前合法态（与编辑时一致）
            return
          }
          snapshot = normalizeEntry(parsed)
        } else {
          snapshot = normalizeEntry(entry.dsl)
        }
        setWf(snapshot)
        const nodeStillExists = !!entry.selNode && (snapshot.nodes || []).some(n => n.id === entry.selNode)
        if (nodeStillExists) {
          setSelectedNodeId(entry.selNode)
          setSelectedEdgeIndex(null)
        } else {
          setSelectedNodeId(null)
          let edgeMatchIndex = null
          if (entry.selEdgeSig) {
            edgeMatchIndex = (snapshot.edges || []).findIndex(e => edgeSigOf(e) === entry.selEdgeSig)
          }
          if (edgeMatchIndex !== null && edgeMatchIndex >= 0) setSelectedEdgeIndex(edgeMatchIndex)
          else setSelectedEdgeIndex(null)
        }
        scheduleValidate(snapshot)
      }
      const undo = () => {
        flushHistory()
        const h = historyRef.current
        if (!h.past.length) return
        const previous = h.past.pop()
        h.future.unshift(captureBefore(wf, jsonDraft, jsonError, jsonAuto))
        applySnapshot(previous)
        setHistoryVersion(v => v + 1)
      }
      const redo = () => {
        flushHistory()
        const h = historyRef.current
        if (!h.future.length) return
        const next = h.future.shift()
        h.past.push(captureBefore(wf, jsonDraft, jsonError, jsonAuto))
        applySnapshot(next)
        setHistoryVersion(v => v + 1)
      }
      const canUndo = historyRef.current.past.length > 0 || !!pendingHistoryRef.current
      const canRedo = historyRef.current.future.length > 0

      const selectedNode = selectedNodeId ? (wf.nodes || []).find(n => n.id === selectedNodeId) || null : null
      const selectedEdge = selectedEdgeIndex !== null ? (wf.edges || [])[selectedEdgeIndex] || null : null
      const entryCandidates = React.useMemo(() => deriveEntryCandidates(wf), [wf])
      // 编辑已有模板且 ID 已修改 → 保存置灰，只能另存为（currentId=原模板 id）
      const idChanged = props.currentId != null && wf.id !== props.currentId
      // 内置模板结构只读（§9/V-7）：节点与连接不可编辑，控件不可用并给出说明；
      // 供应商 / 模型仍走既有「模型覆盖」入口（流程库行内），本任务不重新设计该入口。
      const readOnlyStructure = !!props.builtin

      // ── A 编排台（FEAT-84）：窄屏流程 / 配置窗格 + 步骤/连接共用同一套执行序 ─────
      // 窄屏本身由 CSS 媒体查询驱动（900px）；这里只管当前窗格，
      // 桌面宽度下 pane-* 类不参与任何布局。
      const [narrowPane, setNarrowPane] = React.useState('flow')
      const wbLayout = React.useMemo(() => {
        try { return layoutGraph(wf, visibleTerminals) } catch (e) { return null }
      }, [JSON.stringify({ entry: wf.entry || '', n: (wf.nodes || []).map(n => n.id), e: (wf.edges || []).map(e => [e.from, e.to, e.on, e.outcome, e.countRound]), v: visibleTerminals })])
      // 执行序 = 画布分层序号（与节点角标同源）；连接分类与「步骤在前在后」判定共用它
      const rankOf = (id) => (wbLayout && wbLayout.rank && wbLayout.rank[id] != null ? wbLayout.rank[id] : null)
      const pickStep = (id) => {
        setSelectedNodeId(id)
        setSelectedEdgeIndex(null)
        if (props.onPickNode) props.onPickNode()
        ctx.timeout(() => { if (scrollToRef.current) scrollToRef.current(id) }, 0)
      }
      const pickEdge = (index) => {
        setSelectedEdgeIndex(index)
        setSelectedNodeId(null)
        if (props.onPickNode) props.onPickNode()
      }
      // 未保存三选一的「保存并返回」需要能触发编辑器内的保存流程（校验失败时留在原处）
      React.useEffect(() => {
        if (props.registerSave) props.registerSave(() => { void handleSave() })
      })
      // Escape 分层关闭：先关最上层（连接弹窗 / 校验弹窗），都不在时才让宿主关闭整个工作区。
      // 角色库已迁到设置页签（V-1），不再经过工作区，分层关闭由 RoleManager 自己承担。
      React.useEffect(() => {
        const onKey = (ev) => {
          if (ev.key !== 'Escape') return
          if (connOpen) { ev.preventDefault(); ev.stopPropagation(); setConnOpen(false); return }
          if (dialogOpen) { ev.preventDefault(); ev.stopPropagation(); closeValidationDialog() }
        }
        document.addEventListener('keydown', onKey, true)
        return () => document.removeEventListener('keydown', onKey, true)
      })

      // history: 'now' = 结构变更立即入栈；默认 debounce = 打字合并为一条
      const syncWorkflow = (next, opts) => {
        const mode = (opts && opts.history) || 'debounce'
        queueHistory(captureBefore(wf, jsonDraft, jsonError, jsonAuto), mode)
        const normalized = normalizeEntry(next)
        setFieldErrors({})
        setInvalidNodeIds(new Set())
        setJsonError(null)
        setLiveErrors([])
        setLiveWarnings([])
        setWf(normalized)
        // T2c：模型已变化 → 隐藏时作废已物化的 JSON 草稿，切到 JSON 页签时再生成；
        // JSON 页签正打开时同步生成最新草稿，避免顶部名称/ID 或检查器编辑后草稿失效导致保存报错。
        setJsonDraft(tab === 'json' ? JSON.stringify(normalized, null, 2) : null)
        setJsonAuto(tab === 'json')
        scheduleValidate(normalized)
      }
      React.useEffect(() => () => {
        if (validateTimerRef.current) validateTimerRef.current()
        if (historyTimerRef.current) historyTimerRef.current()
      }, [])
      React.useEffect(() => {
        scheduleValidate(wf)
      }, [])

      const handleConnect = (from, to) => {
        if (from === END_NODE) return
        const edge = { from, to, on: 'success' }
        const next = { ...wf, edges: [...(wf.edges || []), edge] }
        syncWorkflow(next, { history: 'now' })
        setSelectedEdgeIndex(next.edges.length - 1)
        setSelectedNodeId(null)
      }

      // V2 F3：取值行缺失对应边时的一键补边（默认落 $end，建后选中可改目标）
      const addOutcomeEdge = (from, outcome) => {
        if (!from || !outcome) return
        const edge = { from, to: END_NODE, outcome }
        const next = { ...wf, edges: [...(wf.edges || []), edge] }
        syncWorkflow(next, { history: 'now' })
        setSelectedEdgeIndex(next.edges.length - 1)
        setSelectedNodeId(null)
      }

      const addNode = () => {
        const id = uniqueNodeId(wf, 'node-' + (wf.nodes.length + 1))
        const node = { id, label: t('defaultNodeLabel', { n: id.replace(/\D+/g, '') || String(wf.nodes.length + 1) }), profile: '' }
        const next = { ...wf, entry: wf.entry || id, nodes: [...wf.nodes, node] }
        syncWorkflow(next, { history: 'now' })
        setSelectedNodeId(id)
        setSelectedEdgeIndex(null)
      }

      const deleteSelectedNode = () => {
        if (!selectedNodeId) return
        const nodes = wf.nodes.filter(n => n.id !== selectedNodeId)
        const next = {
          ...wf,
          entry: wf.entry === selectedNodeId ? ((nodes[0] || {}).id || '') : wf.entry,
          nodes,
          edges: wf.edges.filter(e => e.from !== selectedNodeId && e.to !== selectedNodeId),
        }
        syncWorkflow(next, { history: 'now' })
        setSelectedNodeId((nodes[0] || {}).id || null)
      }

      const updateNode = (nodeId, patch) => {
        const nextId = patch.id && patch.id !== nodeId ? sanitizeNodeId(patch.id, wf, nodeId) : null
        const next = {
          ...wf,
          entry: nextId && wf.entry === nodeId ? nextId : wf.entry,
          nodes: wf.nodes.map(n => n.id === nodeId ? { ...n, ...patch, id: nextId || n.id } : n),
          edges: nextId ? wf.edges.map(e => ({ ...e, from: e.from === nodeId ? nextId : e.from, to: e.to === nodeId ? nextId : e.to })) : wf.edges,
        }
        syncWorkflow(next, nextId ? { history: 'now' } : undefined)
        if (nextId) setSelectedNodeId(nextId)
      }

      // patch.kind 触发边类型切换（applyEdgeKind 互斥清理）；其余 patch 后做与
      // validate-core 一致的兜底清理：when 仅 success、countRound 仅业务边。
      const updateEdge = (index, patch) => {
        const current = wf.edges[index]
        if (!current) return
        let updated
        if (patch && patch.kind !== undefined) {
          const rest = { ...patch }
          delete rest.kind
          updated = applyEdgeKind({ ...current, ...rest }, patch.kind)
        } else {
          updated = { ...current, ...patch }
        }
        if (updated.on !== 'success') delete updated.when
        else if (patch.when !== undefined && !String(patch.when).trim()) delete updated.when
        if (edgeKind(updated) !== 'outcome' || !updated.countRound) delete updated.countRound
        const next = { ...wf, edges: wf.edges.map((e, i) => i === index ? updated : e) }
        syncWorkflow(next)
        setSelectedEdgeIndex(index)
      }

      const deleteSelectedEdge = () => {
        if (selectedEdgeIndex === null) return
        syncWorkflow({ ...wf, edges: wf.edges.filter((_, i) => i !== selectedEdgeIndex) }, { history: 'now' })
        setSelectedEdgeIndex(null)
      }

      const updateControl = (patch) => {
        const control = { ...(wf.control || {}), ...patch }
        if (control.maxRounds == null) delete control.maxRounds
        syncWorkflow({ ...wf, control })
      }

      // 业务规则字段（候选二 Q7）：工作流级顶层字段（异源开关 / 超限行为）
      const updateMeta = (patch) => syncWorkflow({ ...wf, ...patch })

      // 保存：校验 → 失败弹窗；关闭弹窗 → 字段标红 + 画布红圈 + 定位首个问题
      const handleSave = async () => {
        let toSave = wf
        if (tab === 'json') {
          let parsed = null
          try { parsed = JSON.parse(jsonDraft || '') } catch (e) { parsed = null }
          if (!parsed || !Array.isArray(parsed.nodes)) {
            setJsonError(t('outputSchemaInvalid'))
            return
          }
          toSave = normalizeEntry(ingestEditorJson(parsed))
          setWf(toSave)
        }
        // RPC 异常（宿主 handler 抛错 / 校验服务不可用）必须走进校验弹窗：
        // 静默 return 会表现为「点保存没反应」且 dirty 不清、退出时才提示未保存
        const v = await host.call('vwf.validate', { dsl: toSave }).catch((e) => ({
          ok: false,
          errors: [{ at: '$', message: t('validateUnavailable') + String((e && e.message) || e) }],
        }))
        if (!v) return
        if (!v.ok) {
          setPendingValidation(v)
          setDialogOpen(true)
          return
        }
        const r = await host.call('vwf.workflows.save', { dsl: v.sanitized || toSave, currentId: props.currentId }).catch((e) => ({ ok: false, errors: [{ message: String(e) }] }))
        if (!r.ok) {
          setPendingValidation({ errors: r.errors || [{ message: t('saveFailed') }] })
          setDialogOpen(true)
          return
        }
        setFieldErrors({})
        setInvalidNodeIds(new Set())
        if (r.dsl) { setWf(r.dsl); setJsonDraft(tab === 'json' ? JSON.stringify(r.dsl, null, 2) : null); setJsonAuto(tab === 'json') }
        props.onSaved(r.id)
      }

      const closeValidationDialog = () => {
        setDialogOpen(false)
        if (!pendingValidation) return
        const fe = pendingValidation.fieldErrors || {}
        setFieldErrors(fe)
        const invalid = new Set()
        ;(pendingValidation.errors || []).forEach(e2 => {
          if (e2.nodeIds) e2.nodeIds.forEach(id => invalid.add(id))
          else if (e2.nodeId) invalid.add(e2.nodeId)
        })
        setInvalidNodeIds(invalid)
        if (pendingValidation.sanitized) {
          setWf(pendingValidation.sanitized)
          setJsonDraft(tab === 'json' ? JSON.stringify(pendingValidation.sanitized, null, 2) : null)
          setJsonAuto(tab === 'json')
        }
        const first = (pendingValidation.errors || []).find(e2 => e2.nodeId || (e2.nodeIds && e2.nodeIds.length) || e2.edgeIndex !== undefined)
        if (first) {
          const nid = first.nodeId || (first.nodeIds || [])[0]
          if (nid) {
            setSelectedNodeId(nid)
            setSelectedEdgeIndex(null)
            ctx.timeout(() => { if (scrollToRef.current) scrollToRef.current(nid) }, 0)
          }
          else if (first.edgeIndex !== undefined) { setSelectedEdgeIndex(first.edgeIndex); setSelectedNodeId(null) }
        }
        setPendingValidation(null)
      }

      const onJsonChange = (value) => {
        queueHistory(captureBefore(wf, jsonDraft, jsonError, jsonAuto), 'debounce')
        setJsonDraft(value)
        setJsonAuto(false)
        setJsonError(null)
        try {
          const parsed = JSON.parse(value)
          if (parsed && Array.isArray(parsed.nodes)) {
            const next = normalizeEntry(ingestEditorJson(parsed))
            setWf(next)
          }
        } catch (e) { /* 保留草稿，保存时报错 */ }
      }
      // T2c：切入 JSON 页签时才物化草稿；已有草稿（含非法 JSON 现场）在未编辑画布时原样保留
      const switchTab = (next) => {
        if (next === 'json') {
          if (readOnlyStructure) return
          if (jsonDraft === null) {
            setJsonDraft(JSON.stringify(wf, null, 2))
            setJsonAuto(true)
            setJsonError(null)
          }
        }
        setTab(next)
      }

      return h('div', null,
        // 连接信息（V-13）：常驻清单改为「查看连接」按钮 + 弹窗，逐条覆盖模板定义的全部连接
        connOpen ? modalBox({
          cls: 'vwf-conn-dialog', stop: true, dismiss: () => setConnOpen(false),
          title: t('wbConnections') + ' · ' + (wf.name || wf.id || ''),
          desc: t('wbConnDialogDesc'),
          body: [h(ConnectionList, {
            dsl: wf, rankOf, selectedEdgeIndex,
            onPickEdge: (index) => { setConnOpen(false); pickEdge(index) },
          })],
          footer: [h('button', { className: primaryBtnClass, onClick: () => setConnOpen(false) }, t('close'))]
        }) : null,
        dialogOpen ? modalBox({
          stop: true, dismiss: closeValidationDialog,
          title: t('validationDialogTitle'),
          desc: t('validationDialogDescription'),
          body: [h('div', { className: 'vwf-dialog-issues' },
            ((pendingValidation && pendingValidation.errors) || []).map((e2, i) => h('div', { key: i, className: 'vwf-dialog-issue' }, e2.message))
          )],
          footer: [h('button', { className: primaryBtnClass, onClick: closeValidationDialog }, t('validationDialogClose'))]
        }) : null,
        // 窗格切换条与网格平级：放在网格内会随所在窗格一起被隐藏（配置窗格里无法切回流程）
        h('div', { className: 'vwf-pane-switch', role: 'tablist', 'aria-label': t('wbPaneSwitch') },
          h('button', {
            className: 'vwf-wb-pane-tab' + (narrowPane === 'flow' ? ' on' : ''), type: 'button', role: 'tab',
            'aria-selected': narrowPane === 'flow' ? 'true' : 'false',
            onClick: () => setNarrowPane('flow'),
          }, t('wbPaneFlow')),
          h('button', {
            className: 'vwf-wb-pane-tab' + (narrowPane === 'config' ? ' on' : ''), type: 'button', role: 'tab',
            'aria-selected': narrowPane === 'config' ? 'true' : 'false',
            onClick: () => setNarrowPane('config'),
          }, t('wbPaneConfig'))
        ),
        h('div', { className: 'vwf-editor pane-' + narrowPane },
          h('div', { className: 'vwf-nav-col' },
            h('div', { className: 'vwf-card vwf-wb-steps-card' },
              h('div', { className: cardHeadClass },
                h('div', { className: cardTitleClass }, t('wbSteps')),
                h('span', { className: badgeClass }, (wf.nodes || []).length + '')
              ),
              h(StepNavigator, {
                dsl: wf, visibleTerminals, selectedNodeId, layout: wbLayout,
                onPick: pickStep,
              })
            )
          ),
          // FEAT-101 V-5：全局参数配置（原配置面板顶部的工作流控制）落在左列下块，
          // 与节点选择构成 6:4 竖向分割；字段与保存行为不变（仍是同一份 wf.control / meta）。
          h('div', { className: 'vwf-params-col' },
            h('div', { className: cardClass },
              h('div', { className: cardHeadClass },
                h('div', { className: cardTitleClass }, t('workflowControls'), h(HelpDot, { text: t('workflowControlsHelp') }))
              ),
              h('div', { className: 'vwf-params-body' },
                h(Field, { label: t('maxRounds'), help: t('maxRoundsHelp'), errors: fieldErrors['control:maxRounds'] || [] },
                  h('input', {
                    className: inputClass + ((fieldErrors['control:maxRounds'] || []).length ? ' err' : ''),
                    type: 'number', min: 1, max: 9, step: 1,
                    value: wf.control && wf.control.maxRounds != null ? wf.control.maxRounds : '',
                    placeholder: '9',
                    onChange: (ev) => {
                      const raw = ev.target.value
                      if (!raw.trim()) return updateControl({ maxRounds: null })
                      const parsed = Number(raw)
                      // 系统约定上限 9（候选二 Q7）：超 9 钳制到 9，校验器同样强制 1-9
                      updateControl({ maxRounds: Number.isFinite(parsed) ? Math.min(9, Math.trunc(parsed)) : 0 })
                    },
                  })
                ),
                h(Field, { label: t('heteroCheck'), help: t('heteroCheckHelp'), errors: fieldErrors['heteroCheck'] || [] },
                  h('select', {
                    className: inputClass + ((fieldErrors['heteroCheck'] || []).length ? ' err' : ''),
                    // 异源档位三态（LOC-021）：默认档 = 弱；关档下开发与审核同模型属用户显式选择，系统不提示
                    value: (wf.heteroCheck === true || wf.heteroCheck === undefined || wf.heteroCheck === null || wf.heteroCheck === 'weak')
                      ? 'weak'
                      : (wf.heteroCheck === false ? 'off' : wf.heteroCheck),
                    onChange: (ev) => updateMeta({ heteroCheck: ev.target.value }),
                  },
                    h('option', { value: 'weak' }, t('heteroModeWeak')),
                    h('option', { value: 'strong' }, t('heteroModeStrong')),
                    h('option', { value: 'off' }, t('heteroModeOff'))
                  )
                ),
                h(Field, { label: t('onMaxRounds'), help: t('onMaxRoundsHelp'), errors: fieldErrors['onMaxRounds'] || [] },
                  h('select', {
                    className: inputClass,
                    value: wf.onMaxRounds || 'return',
                    onChange: (ev) => {
                      const v = ev.target.value
                      if (v === 'return') updateMeta({ onMaxRounds: undefined })
                      else updateMeta({ onMaxRounds: v })
                    },
                  },
                    h('option', { value: 'return' }, 'return'),
                    h('option', { value: 'auto-reschedule' }, 'auto-reschedule')
                  )
                )
              )
            )
          ),
          h('div', { className: 'vwf-canvas-col' },
            h('div', { className: cardClass },
              h('div', { className: cardHeadClass },
                h('div', null,
                  h('div', { className: cardTitleClass }, t('title')),
                  // 模板信息：名称/ID 必填可编辑（编辑态 ID 变化 → 保存置灰，只能另存为）
                  h('div', { className: rowClass, style: { gap: 8, marginTop: 8 } },
                    h('span', { className: fieldLabelClass }, t('templateName'), h('span', { className: 'req' }, '*')),
                    h('input', {
                      className: inputClass, style: { width: 220 },
                      value: wf.name || '', placeholder: t('templateName'),
                      disabled: readOnlyStructure, title: readOnlyStructure ? t('wbBuiltinStructureReadonly') : '',
                      onChange: (ev) => { if (!readOnlyStructure) syncWorkflow({ ...wf, name: ev.target.value }) },
                    }),
                    h('span', { className: fieldLabelClass }, t('templateId'), h('span', { className: 'req' }, '*')),
                    h('input', {
                      className: monoInputClass, style: { width: 180 },
                      value: wf.id || '', placeholder: 'my-workflow',
                      disabled: readOnlyStructure, title: readOnlyStructure ? t('wbBuiltinStructureReadonly') : '',
                      onChange: (ev) => { if (!readOnlyStructure) syncWorkflow({ ...wf, id: ev.target.value }) },
                    })
                  ),
                  mutedDiv(t('subtitle'), { marginTop: 2 })
                ),
                h('div', { className: rowClass, style: { gap: 6, alignItems: 'center' } },
                  h('div', { className: 'vwf-history-group' },
                    h('button', { className: 'vwf-btn sm ghost vwf-history-btn', disabled: !canUndo, title: t('undo'), onClick: undo }, '↶'),
                    h('button', { className: 'vwf-btn sm ghost vwf-history-btn', disabled: !canRedo, title: t('redo'), onClick: redo }, '↷')
                  ),
                  h('div', { className: rowClass, style: { gap: 2 } },
                    h('button', { className: smallButtonClass + (tab === 'canvas' ? ' primary' : ''), onClick: () => switchTab('canvas') }, t('canvas')),
                    h('button', {
                      className: smallButtonClass + (tab === 'json' ? ' primary' : ''),
                      disabled: readOnlyStructure, title: readOnlyStructure ? t('wbBuiltinStructureReadonly') : '',
                      onClick: () => switchTab('json'),
                    }, 'JSON')
                  ),
                  h('button', {
                    className: smallButtonClass,
                    disabled: !!props.probing || !(wf.nodes || []).length,
                    title: t('oneClickCheckHelp'),
                    onClick: () => { void props.onOneClickCheck() },
                  }, props.probing ? t('oneClickCheckRunning') : t('oneClickCheck')),
                  h('button', {
                    className: 'vwf-btn sm ghost',
                    disabled: !!props.probing || !(wf.nodes || []).length,
                    title: t('probeForceRerunHint'),
                    onClick: () => { void props.onOneClickCheck(true) },
                  }, props.probing ? t('oneClickCheckRunning') : t('probeForceRerun')),
                  idChanged ? h('button', { className: smallButtonClass, onClick: () => { void handleSave() } }, t('saveAs')) : null,
                  h('button', {
                    className: smPrimaryBtnClass,
                    disabled: props.saving || !(wf.nodes || []).length || idChanged || readOnlyStructure,
                    title: readOnlyStructure ? t('wbBuiltinSaveDisabled') : '',
                    onClick: () => { if (!readOnlyStructure) { void handleSave() } },
                  }, t('saveWorkflow'))
                )
              ),
              tab === 'canvas' ? h('div', { className: 'vwf-canvas-toolbar' },
                h('div', { className: 'vwf-toolbar-actions' },
                  h('button', {
                    className: 'vwf-toolbar-action', disabled: readOnlyStructure,
                    title: readOnlyStructure ? t('wbBuiltinStructureReadonly') : '',
                    onClick: () => { if (!readOnlyStructure) addNode() },
                  },
                    h('span', { className: 'vwf-toolbar-action-icon' }, '＋'),
                    h('span', { className: 'vwf-toolbar-action-label' }, t('addNode'))
                  ),
                  h('button', {
                    className: 'vwf-toolbar-action danger', disabled: !selectedNodeId || readOnlyStructure,
                    title: readOnlyStructure ? t('wbBuiltinStructureReadonly') : '',
                    onClick: () => { if (!readOnlyStructure) deleteSelectedNode() },
                  },
                    h('span', { className: 'vwf-toolbar-action-icon' }, '−'),
                    h('span', { className: 'vwf-toolbar-action-label' }, t('deleteNode'))
                  ),
                  // 查看连接（V-13）：连接信息收进弹窗，画布不再被常驻清单占位
                  h('button', {
                    className: 'vwf-toolbar-action vwf-conn-open', onClick: () => setConnOpen(true),
                    title: t('wbConnDialogDesc'),
                  },
                    h('span', { className: 'vwf-toolbar-action-icon' }, '⇄'),
                    h('span', { className: 'vwf-toolbar-action-label' }, t('wbViewConnections') + '（' + (wf.edges || []).length + '）')
                  )
                ),
                h('span', { className: 'vwf-muted-sm vwf-toolbar-hint' }, t('connectHint'))
              ) : null,
              tab === 'canvas'
                ? h(Canvas, {
                    dsl: wf,
                    layout: wbLayout,
                    height: canvasHeight,
                    structureLocked: readOnlyStructure,
                    visibleTerminals,
                    selectedNode: selectedNodeId,
                    selectedEdge: selectedEdgeIndex,
                    invalidNodes: invalidNodeIds,
                    entryCandidates,
                    registerFit: (fn) => { fitRef.current = fn },
                    registerScrollTo: (fn) => { scrollToRef.current = fn },
                    onNodeClick: (id) => { setSelectedNodeId(id); setSelectedEdgeIndex(null) },
                    onTerminalClick: () => { setSelectedNodeId(null) },
                    onEdgeClick: (idx) => { setSelectedEdgeIndex(idx); setSelectedNodeId(null) },
                    onPaneClick: () => { /* 与 Gold-Band 一致：空白点击只关闭菜单，不清空选择 */ },
                    onConnect: handleConnect,
                    onAddTerminal: (id) => setVisibleTerminals(cur => cur.indexOf(id) >= 0 ? cur : cur.concat([id])),
                  })
                : h('div', { style: { padding: 12, borderTop: '1px solid var(--vwf-border)' } },
                    h('textarea', { className: 'vwf-textarea vwf-json-edit', value: jsonDraft, spellCheck: false, onChange: (ev) => onJsonChange(ev.target.value) }),
                    jsonError ? errLine(jsonError) : null
                  )
            ),
            h('div', { className: 'vwf-status ' + (liveErrors.length ? 'err' : 'ok'), style: mt6 },
              liveErrors.length ? liveErrors.length + ' ' + t('validIssues') + '：' + liveErrors[0].message + (liveErrors.length > 1 ? ' …' : '') : t('validOk')
            ),
            // 校验警示（LOC-021）：非阻断提示（如强档缺配对、弱异源）与错误同区展示，
            // 不与错误争夺同一行——错误存在时让位给错误，避免用户误判为阻断。
            liveWarnings.length && !liveErrors.length
              ? h('div', { className: 'vwf-status warn', style: { marginTop: 2 } },
                  '⚠️ ' + liveWarnings.length + ' ' + t('validWarnings') + '：' + liveWarnings[0] + (liveWarnings.length > 1 ? ' …' : ''))
              : null
          ),
          h('div', { className: 'vwf-card vwf-inspector' },
            h('div', { className: cardTitleClass, style: { marginBottom: 4 } }, t('inspector')),
            selectedNode ? h(NodeInspector, {
              node: selectedNode, dsl: wf, fieldErrors, liveErrors, modelCatalog: props.modelCatalog, roles: props.roles,
              readOnlyStructure, orderOf: rankOf, onPickEdge: pickEdge,
              onUpdate: updateNode, onAddOutcomeEdge: addOutcomeEdge,
            }) : null,
            selectedEdge ? h(EdgeInspector, { edge: selectedEdge, index: selectedEdgeIndex, dsl: wf, fieldErrors, readOnlyStructure, onUpdate: updateEdge, onDelete: deleteSelectedEdge }) : null,
            !selectedNode && !selectedEdge ? emptyDiv(t('selectHint'), { marginTop: 10 }) : null
          )
        ),
      )
    }

    // ── 运行看板（保留 pkg-19 能力，画布复用 Canvas 只读态）──────────────────
    function nodeIdForLabel(label, dsl) {
      for (const n of (dsl.nodes || [])) { if (n.label === label || n.id === label) return n.id }
      return null
    }
    function mapStatus(state, dsl) {
      const m = {}
      for (const a of (state && state.agents) || []) {
        const baseLabel = String(a.label).replace(/ R\d+$/, '').replace(/ #\d+$/, '')
        const id = nodeIdForLabel(baseLabel, dsl)
        if (!id) continue
        const next = a.outcome === 'completed' ? 'pass' : a.outcome === 'failed' ? 'fail' : 'running'
        if (next === 'fail' || m[id] === undefined || (next === 'running' && m[id] === 'pass')) m[id] = next
      }
      const cur = state && state.phase ? nodeIdForLabel(state.phase, dsl) : null
      if (cur && m[cur] !== 'pass' && m[cur] !== 'fail') m[cur] = 'running'
      return m
    }

    function statusBadge(status) {
      const s = String(status || '')
      // #80：PAUSED 用人工关注色（可恢复等待态），不落 fail 色
      // LOC-030：BLOCKED 同为可恢复等待态（统一受阻生命周期，非终态），不落 fail 色
      const tone = s === 'DONE' ? 'ok' : s === 'running' ? 'run' : (s === 'WAITING_HUMAN' || s.indexOf('AWAITING_HUMAN_') === 0 || s === 'PAUSED' || s === 'BLOCKED') ? 'wait' : 'err'
      const label = s === 'WAITING_HUMAN' ? t('dashWaitHuman') : s === 'BLOCKED' ? t('dashBlocked') : s.indexOf('AWAITING_HUMAN_') === 0 ? t('dashHumanGate') : (displayWord(s) || '—')
      return h('span', { className: badgeClass, style: { color: STATUS_COLOR[tone === 'ok' ? 'pass' : tone === 'err' ? 'fail' : tone === 'run' ? 'running' : 'human'] } }, STATUS_SHAPE[tone] + ' ' + label)
    }
    // FIX-107（B5 状态词 / C2 结束方式）：raw 取值到用户语言的展示映射——状态机取值、筛选口径
    // 与数据契约都不变，只换用户的读法；形状（STATUS_SHAPE）与颜色（STATUS_COLOR）编码也不变。
    // 表外的取值原样透出，不臆造中文。
    const DISPLAY_WORDS = {
      running: 'rdStatusRunning', pass: 'rdStatusPassed', fail: 'rdStatusFailed',
      DELIVERED: 'rdCompletionDelivered', EVALUATION_PASSED: 'rdCompletionEvaluated',
      USER_ACCEPTED: 'rdCompletionAccepted', INSUFFICIENT: 'rdCompletionInsufficient',
    }
    function displayWord(v) {
      const s = String(v === undefined || v === null ? '' : v)
      return DISPLAY_WORDS[s] ? t(DISPLAY_WORDS[s]) : s
    }
    // FEAT-100 V-3：待处理（人工门禁）任务数 = 列表「待处理」筛选同一口径（bucket=attention，
    // 含 PAUSED），同一 Logical Run 的多段折叠为一条，已被续跑接管的段不计。
    // 页签计数与列表筛选共用它，避免两处口径漂移。
    function attentionTaskCount(runs) {
      const seen = new Set()
      for (const run of runs || []) {
        if (!run || run.supersededBy || runBucketOf(run.status) !== 'attention') continue
        seen.add(run.logical_run_id || run.id)
      }
      return seen.size
    }
    function isActiveRunStatus(status) {
      const s = String(status || '')
      return s === 'running' || s === 'WAITING_HUMAN' || s.indexOf('AWAITING_HUMAN_') === 0 || s === 'PAUSED'
    }

    // ── 运行看板（FEAT-85：多工作空间运行列表 + Logical Run 详情工作区）──────────
    // 「一个列表管多个任务，一个详情看一次运行」：列表按 logical_run_id 折叠 segment
    // （一个 Logical Run = 一个用户任务），按工作空间分组；详情只保留一个选中节点的
    // 结果出口，结果 / 检查 / 活动用页签在同一区域切换。
    // 数据来源全部为既有协议（不新增 RPC、不改运行存储格式）：
    //   vwf.runs.list       运行摘要行 + 逻辑运行 join（logical_run_id / segment /
    //                       segment_count / logical_state / pause_pending）
    //   vwf.logicalRuns.get 详情：lifecycle / segments / snapshots / node_attempts /
    //                       business_outcomes / completion / guidance / control_events /
    //                       baseline_revisions / workspace / human_decisions
    //   vwf.records.list    逐次 attempt（kind / round / item_index / result / outcome）与
    //                       节点成果 + resolved_inputs（扇出汇总输入来源）
    //   vwf.state           现况：agents / logs / formalRecords / decision_package / blocked_edge
    //   vwf.run.control     pause / interrupt / guidance
    const HD_UNKNOWN = 'UNKNOWN'
    // 待处理 = 需人工介入或可恢复（人工门禁 / WAITING_HUMAN / PAUSED / BLOCKED）
    function isAttentionStatus(status) {
      const s = String(status || '')
      return s === 'WAITING_HUMAN' || s.indexOf('AWAITING_HUMAN_') === 0 || s === 'PAUSED' || s === 'BLOCKED'
    }
    // 列表状态分桶：待处理 / 进行中 / 已完成 / 已结束（非完成终态，如 STOPPED、FAILED_*）
    // FEAT-100 V-3 组内顺序：需处理（人工门禁）→ 进行中 → 已完成；ended（已结束）排在
    // 末档，既不抢前三档的位置，也不因为改排序而从列表里消失。
    function runOrderOf(bucket) {
      return bucket === 'attention' ? 0 : bucket === 'running' ? 1 : bucket === 'done' ? 2 : 3
    }
    function runBucketOf(status) {
      const s = String(status || '')
      if (isAttentionStatus(s)) return 'attention'
      if (s === 'DONE') return 'done'
      if (s === 'running') return 'running'
      return 'ended'
    }
    const ISO_TS_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/
    function fmtAt(ts) {
      let n = NaN
      if (typeof ts === 'number') n = ts > 0 ? ts : NaN
      else if (typeof ts === 'string') {
        const s = ts.trim(), m = ISO_TS_RE.exec(s)
        if (m) {
          const [, y, mo, d, H, M, S, f, sg, oh, om] = m
          if (+H < 24 && +M < 60 && +S < 60 && (!sg || (+oh < 24 && +om < 60))) {
            const dt = new Date(0)
            dt.setUTCFullYear(+y, +mo - 1, +d)
            dt.setUTCHours(+H, +M, +S, f ? +f.slice(0, 3).padEnd(3, '0') : 0)
            if (dt.getUTCFullYear() === +y && dt.getUTCMonth() === +mo - 1 && dt.getUTCDate() === +d) {
              n = dt.getTime() - (sg ? (sg === '+' ? 1 : -1) * (+oh * 60 + +om) * 6e4 : 0)
            }
          }
        } else if (/^\d+(?:\.\d+)?$/.test(s)) n = +s > 0 ? +s : NaN
      }
      if (!Number.isFinite(n)) return '—'
      try { const d = new Date(n); return isNaN(d) ? '—' : d.toLocaleString() } catch (e) { return '—' }
    }
    function shortSha(v) {
      const s = String(v || '')
      return s ? s.slice(0, 10) : '—'
    }
    // 同一 Logical Run 的多段折叠为一个用户任务（规格 §9：多 segment 不得呈现为多个新任务）。
    // 无逻辑归属的旧记录各自成行，保持既有呈现不被吞掉。
    function foldRunsIntoTasks(runs) {
      const tasks = []
      const byLogical = new Map()
      for (const r of runs || []) {
        const lr = String(r.logical_run_id || '')
        if (!lr) { tasks.push({ key: 'run:' + r.id, logicalRunId: '', segments: [r] }); continue }
        let task = byLogical.get(lr)
        if (!task) { task = { key: 'lr:' + lr, logicalRunId: lr, segments: [] }; byLogical.set(lr, task); tasks.push(task) }
        task.segments.push(r)
      }
      for (const task of tasks) {
        task.segments.sort((a, b) => (Number(a.segment) || 0) - (Number(b.segment) || 0) || ((a.startedAt || 0) - (b.startedAt || 0)))
        // 当前段：未被续跑接管的优先（正在跑的那一段）；都被接管时取段号最大的一段
        const live = task.segments.filter((s) => !s.supersededBy)
        const pool = live.length ? live : task.segments
        task.head = pool.reduce((best, s) => ((Number(s.segment) || 0) >= (Number(best.segment) || 0) ? s : best), pool[0])
        task.segmentCount = Math.max(task.segments.length, ...task.segments.map((s) => Number(s.segment_count) || 0))
      }
      return tasks
    }
    const isSegmentScan = (a) => a && a.evidence_source === 'segment_scan'
    const scanText = () => t('rdSegmentScan')
    const attemptText = (v, n, state) => isSegmentScan(v)
      ? t('rdScanEntry', { n: String(v.attempt_id).split('s').pop() }) + (state ? ' · ' + state : '')
      : state ? t('rdAttemptOption', { n, state }) : t('rdAttemptOptionNoState', { n })
    const attemptMeta = (v) => t('rdAttemptMeta', { segment: v.segment, revision: v.snapshot_revision, provider: v.provider, model: v.model })
      + (isSegmentScan(v) ? ' · ' + scanText() : (isOrderUnclear(v) ? ' · ' + t('rdOrderUnclear') : ''))
    // WFM-595：优先消费宿主 dist 投影（rework.summary_parts / index_parts，不占动态载荷预算）；
    // 旧宿主/无投影时按段末扫描 → 预算 → 蓝图 countRound 边回退兜底，不按节点总行数 max-1 猜测。
    const fmtParts = (parts) => parts.map(([k, v]) => t(k, v)).join(' · ')
    function formatReworkText(rw, record, dash, state, dsl) {
      if (rw && Array.isArray(rw.summary_parts)) return fmtParts(rw.summary_parts)
      const atts = (record && record.node_attempts) || []
      if (atts.some(isSegmentScan)) return scanText()
      const sup = (record && record.template_id === 'wf-explore') || (dsl && dsl.id === 'wf-explore')
      const lbl = (n) => n > 0 ? t(sup ? 'dashSupplementCount' : 'dashReworkCount', { n }) : t('dashFirstRun')
      const int = (v) => Number.isInteger(v) && v >= 0 ? v : null
      const bu = int(state && state.budgetUsed) ?? int(dash && dash.budget_used)
      if (bu !== null) return lbl(bu)
      const unk = () => t('dashReworkUnknown')
      if (!dsl) return 1 < atts.length ? unk() : lbl(0)
      // WFM-595 R1-④：回放核实真实边；目标未执行（证据不足）时如实显示未知。
      const crEdges = (dsl.edges || []).filter((e) => e && e.countRound === true && e.from && e.to && e.outcome !== undefined && e.outcome !== null)
      if (!crEdges.length) {
        if (!(dsl.edges || []).some((e) => e && e.on === 'failure')) return lbl(0)
        const seen = new Set()
        return atts.some((a) => a && a.node && a.kind !== 'item' && (seen.has(a.node) || !seen.add(a.node))) ? unk() : lbl(0)
      }
      const targetsOf = (node, outcome) => new Set(crEdges.filter((e) => String(e.from) === String(node) && String(e.outcome) === String(outcome)).map((e) => String(e.to)))
      const ord = atts.filter((a) => a && a.node && a.kind !== 'item').sort(compareAttemptValues)
      const done = new Set()
      let n = 0
      for (let i = 0; i < ord.length; i++) {
        const a = ord[i]
        if (a.outcome == null) continue
        const targets = targetsOf(a.node, a.outcome)
        if (!targets.size) continue
        // WFM-595 R2-①：与宿主投影同口径（有未消费行但目标未出现 → 未知）。
        let matched
        let pending
        for (let j = i + 1; j < ord.length; j++) {
          if (done.has(j)) continue
          if (targets.has(String(ord[j].node))) { done.add(j); n++; matched = true; break }
          pending = true
        }
        if (matched || !pending) continue
        return unk()
      }
      return lbl(n)
    }
    // 旧版轻摘要只记录最大尝试数，不能据此推断业务回退次数。
    function listReworkText(head, summary) {
      if (head.rework?.summary_parts) return fmtParts(head.rework.summary_parts)
      if (!summary) return t('dashRuntimeLabel')
      return summary.rework?.segment_scan ? scanText() : t('dashReworkUnknown')
    }
    const formatIndexSummary = (rw) => rw && rw.index_total > 0 && Array.isArray(rw.index_parts) && rw.index_parts.length
      ? t('rdIndexSummary', { total: rw.index_total, parts: fmtParts(rw.index_parts) }) : ''
    function outcomeValuesOf(record) {
      const bo = (record && record.business_outcomes) || {}
      const set = new Set()
      for (const k of Object.keys(bo)) if (bo[k] && bo[k].outcome !== undefined && bo[k].outcome !== null) set.add(String(bo[k].outcome))
      return Array.from(set).sort()
    }
    // 尝试排序单一口径（WFM-616）：段号 → 调用序号数值序 → 扫描 s 序 → 无序号时间降级
    const attemptTs = (v) => {
      for (const x of [v && v.started_at, v && v.ended_at, v && v.completed_at]) {
        const n = typeof x === 'number' ? x : (x ? Date.parse(String(x)) : NaN)
        if (Number.isFinite(n)) return n
      }
      return 0
    }
    const attemptOrd = (v) => {
      const sc = isSegmentScan(v), m = /^a(\d+)([ks])(\d+)$/.exec(String((v && v.attempt_id) || ''))
      const ok = !!(m && m[2] === (sc ? 's' : 'k')), r = Number(v && v.segment)
      return [r > 0 ? r : (ok ? +m[1] : 0), ok ? (sc ? 2 : 1) : (sc ? 2 : 0), ok ? +m[3] : null, attemptTs(v), !sc && !ok]
    }
    const isOrderUnclear = (v) => !!v && attemptOrd(v)[4]
    const compareAttemptValues = (a, b) => {
      const x = attemptOrd(a), y = attemptOrd(b)
      return (x[0] - y[0]) || (x[1] - y[1]) || ((x[2] === null) - (y[2] === null)) || ((x[2] || 0) - (y[2] || 0)) || (x[3] - y[3])
    }
    // 结局词表（全部由蓝图派生，不认节点名与取值名写法）：退回类 = countRound=true 的
    // 边（返工/补充回边）声明的 outcome；人工门禁类 = 指向人工裁决节点的边声明的 outcome。
    function verdictWordsOf(dsl) {
      const ret = new Set()
      const wait = new Set()
      for (const e of ((dsl && dsl.edges) || [])) {
        if (!e || !e.outcome) continue
        const o = String(e.outcome)
        if (e.countRound === true) ret.add(o)
        if (String(e.to || '') === HUMAN_DECISION_ID) wait.add(o)
      }
      return { ret, wait }
    }
    // ── attempt 结局的单一权威（FIX-108）────────────────────────────────────
    // 「结果信息 / 执行记录 / 完整经过链路」三处一律经 attemptVerdictOf 取结论：判据是
    // 这次执行**自己的**终局（status + 蓝图声明的业务结果 outcome），不再用「是不是最后
    // 一次」反推过没过（那会把每一条历史执行都译成「退回修改」，见 run 目录 diagnosis.md）。
    // 返回语义键；tone / color / shape / 文案都由下面这一张表取，三处不会各说一套。
    // 键 → [链路 tone, 状态色, 状态形状]。已裁决复用 done 色调（裁决已下，文字区分等待人工）
    const ATTEMPT_VERDICT = {
      running: ['running', 'running', 'run'], passed: ['done', 'pass', 'ok'],
      returned: ['returned', 'human', 'wait'], blocked: ['failed', 'fail', 'err'],
      waiting: ['wait', 'human', 'wait'], decided: ['done', 'pass', 'ok'],
    }
    // 链路圆点：与 tone 一一对应（形状 + 颜色双通道，不只靠颜色）
    const CHAIN_DOT = { done: '✓', failed: '✕', returned: '↩', running: '·', wait: '!', todo: '—' }
    function attemptVerdictOf(v, words, decidedAfter) {
      const status = String((v && v.status) || '')
      if (status === 'running') return 'running'
      if (status !== 'completed') return 'blocked'
      const o = v && v.outcome !== undefined && v.outcome !== null ? String(v.outcome) : ''
      if (!o) return 'passed'
      if (o === 'BLOCKED') return 'blocked'
      if (words.ret.has(o)) return 'returned'
      if (words.wait.has(o)) return (Number(v.segment) || 0) < decidedAfter ? 'decided' : 'waiting'
      return 'passed'
    }
    const verdictTextOf = (key) => t('rdAttempt' + key.charAt(0).toUpperCase() + key.slice(1))
    function workspaceLabelOf(ws) {
      if (!ws) return ''
      const id = ws.workspace_id ? String(ws.workspace_id) : ''
      const p = ws.workspace_path ? String(ws.workspace_path) : (ws.source_path ? String(ws.source_path) : '')
      const base = p ? p.split('/').filter(Boolean).pop() : ''
      return id || base || (ws.mode ? String(ws.mode) : '')
    }
    // 决策包可选四项用 UNKNOWN 哨兵表达「显式未知」；界面必须本地化，不得显示英文哨兵
    function unknownText(v) {
      const s = v === undefined || v === null ? '' : String(v).trim()
      return (!s || s === HD_UNKNOWN) ? t('rdDecisionUnknown') : s
    }
    // attempt 记录按 attempt_id 取最新 Revision（running → completed / interrupted 同 id 递进）
    function latestAttemptBodies(records) {
      return latestBy(records, (r) => {
        const rid = String((r && r.record_id) || '')
        const v = rid.indexOf('attempt:') === 0 ? r.body && r.body.value : null
        return v && v.attempt_id ? String(v.attempt_id) : ''
      }, (r) => ({
        record_id: String(r.record_id), record_revision: Number(r.record_revision || 0),
        value: r.body.value, provenance: r.provenance || null,
      }))
    }
    // node_result 记录按 record_id 取最新 Revision（旧 Revision 仍可查，列表只取用于展示的最新）
    function latestNodeResultBodies(records) {
      return latestBy(records, (r) => {
        const rid = String((r && r.record_id) || '')
        return rid.indexOf('node:') === 0 ? rid : ''
      })
    }
    function tierBadgeOf(lifecycleState) {
      const s = String(lifecycleState || '')
      const color = s === 'COMPLETED' ? STATUS_COLOR.pass : s === 'RUNNING' ? STATUS_COLOR.running : (s === 'WAITING_HUMAN' || s === 'PAUSED' || s === 'BLOCKED') ? STATUS_COLOR.human : STATUS_COLOR.fail
      return h('span', { className: badgeClass, style: { color: color } }, s || '—')
    }
    function isolationBadge(v) {
      const g = v && v.isolation_guarantee
      const level = g === 'enforced' || g === 'unavailable' ? g : 'unknown'
      return h('span', { className: 'vwf-badge', 'data-vwf-isolation': level, role: level === 'unavailable' ? 'alert' : undefined, style: { color: STATUS_COLOR[level === 'unavailable' ? 'fail' : level === 'enforced' ? 'pass' : 'human'] } }, t('isolation' + level))
    }

    // 运行看板：列表视图（分组 / 四类筛选 / 分页 / 返回位置保留）+ 详情视图（唯一详情出口）
    function Dashboard(props) {
      const [runs, setRuns] = React.useState([])
      const [tplMap, setTplMap] = React.useState({})
      const [auto, setAuto] = React.useState(true)
      const [page, setPage] = React.useState(0)
      const [pageSize, setPageSize] = React.useState(10)
      const [view, setView] = React.useState('list')
      const [taskKey, setTaskKey] = React.useState('')
      const [runId, setRunId] = React.useState('')
      const [wsFilter, setWsFilter] = React.useState('all')
      const [bucketFilter, setBucketFilter] = React.useState('all')
      const [resultFilter, setResultFilter] = React.useState('all')
      const [completionFilter, setCompletionFilter] = React.useState('all')
      const [listErr, setListErr] = React.useState('')
      const [tick, setTick] = React.useState(0)
      const listScrollRef = React.useRef(null)
      const savedScrollRef = React.useRef(0)
      React.useEffect(() => {
        host.call('vwf.workflows.list').then((l) => {
          const m = {}
          for (const w of l || []) m[w.id] = w.dsl || null
          setTplMap(m)
        }).catch(() => {})
      }, [props.syncRev])
      const refresh = React.useCallback(() => {
        host.call('vwf.runs.list').then((r) => { setRuns((r && r.runs) || []); setListErr('') }).catch((e) => setListErr(String((e && e.message) || e)))
        setTick((n) => n + 1)
      }, [])
      React.useEffect(() => {
        if (!auto) return undefined
        return ctx.interval(refresh, 3000)
      }, [auto, refresh])
      React.useEffect(() => { refresh() }, [])
      const allRuns = React.useMemo(() => {
        return [...runs].sort((a, b) => ((b.startedAt || b.ts || 0) - (a.startedAt || a.ts || 0)) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      }, [runs])
      const tasks = React.useMemo(() => foldRunsIntoTasks(allRuns), [allRuns])
      const activeCount = allRuns.filter((r) => !r.supersededBy && isActiveRunStatus(r.status)).length
      // 人工门禁待处理项（一次裁决一张）：不再单独成卡，而是并入下面的分组列表——
      // 组内按「需处理 → 进行中 → 已完成」排序，行上保留裁决位次（V-3）。
      const gates = allRuns.filter((r) => !r.supersededBy && isAttentionStatus(r.status) && r.status !== 'PAUSED')
      // 页签计数与列表筛选同源（见 attentionTaskCount）
      const attentionCount = React.useMemo(() => attentionTaskCount(allRuns), [allRuns])
      React.useEffect(() => { if (props.onAttention) props.onAttention(attentionCount) }, [attentionCount])
      // T2d：看板分组 / 筛选所需的逻辑摘要随 vwf.runs.list 行上的 logical_summary 一并下发；
      // 原「每行并发 vwf.logicalRuns.get（PREFETCH_LIMIT=6）」预取状态机已移除（N+1 → 0）。
      const modelOf = React.useCallback((task) => {
        const head = task.head || {}
        const summary = head.logical_summary && typeof head.logical_summary === 'object' ? head.logical_summary : null
        const ws = summary && summary.workspace ? summary.workspace : null
        return {
          task,
          head,
          summary,
          ws,
          wsId: ws ? String(ws.workspace_id || '') : '',
          wsLabel: workspaceLabelOf(ws),
          wsPending: false,
          wsError: task.logicalRunId && !summary ? t('rdWsNoRecord') : '',
          updatedAt: (summary && summary.updated_at) || head.startedAt || head.ts || 0,
          completionType: summary && summary.completion_type ? String(summary.completion_type) : '',
          outcomes: summary && Array.isArray(summary.outcomes) ? summary.outcomes : [],
          lifecycle: summary && summary.lifecycle_state ? String(summary.lifecycle_state) : '',
          // #75 S-4：宿主只读看板投影（无逻辑运行归属的旧记录为 null，不伪造）
          dashboard: head.dashboard || null,
          bucket: runBucketOf(head.status),
        }
      }, [])
      const models = React.useMemo(() => tasks.map(modelOf), [tasks, modelOf])
      // 空间筛选项：来自已补齐的工作空间（含未归属与未知两类显式项）
      const wsOptions = React.useMemo(() => {
        const seen = new Map()
        for (const m of models) if (m.wsId && !seen.has(m.wsId)) seen.set(m.wsId, m.wsLabel || m.wsId)
        return Array.from(seen.entries()).map(([id, label]) => ({ id, label })).sort((a, b) => (a.label < b.label ? -1 : 1))
      }, [models])
      const resultOptions = React.useMemo(() => {
        const set = new Set()
        for (const m of models) for (const o of m.outcomes) set.add(o)
        return Array.from(set).sort()
      }, [models])
      const completionOptions = React.useMemo(() => {
        const set = new Set()
        for (const m of models) if (m.completionType) set.add(m.completionType)
        return Array.from(set).sort()
      }, [models])
      const visible = models.filter((m) => {
        if (bucketFilter !== 'all' && m.bucket !== bucketFilter) return false
        if (resultFilter !== 'all' && !m.outcomes.includes(resultFilter)) return false
        if (completionFilter === '__none__') { if (m.completionType) return false } else if (completionFilter !== 'all' && m.completionType !== completionFilter) return false
        if (wsFilter === 'all') return true
        // 空间未补齐的行在补齐前不因空间筛选被静默隐藏（补齐后立即按真实空间归位）
        if (m.wsPending) return true
        if (m.task.logicalRunId && m.wsError) return wsFilter === '__unknown__'
        if (!m.task.logicalRunId) return wsFilter === '__none__'
        return wsFilter === '__unknown__' ? !m.wsId : m.wsId === wsFilter
      })
      // 分页：仅在筛选条件或每页条数变化时回到第 0 页；轮询导致列表长度变化时保留用户当前位置
      // （越界由 safePage 收敛，不会显示空页）
      React.useEffect(() => { setPage(0) }, [wsFilter, bucketFilter, resultFilter, completionFilter, pageSize])
      const totalPages = Math.max(1, Math.ceil(visible.length / pageSize))
      const safePage = Math.min(page, totalPages - 1)
      const pageModels = visible.slice(safePage * pageSize, safePage * pageSize + pageSize)
      // 待处理任务的队列位次（一次裁决一张）：按列表同一数据源折叠 Logical Run 后定位次，
      // 并入列表的行上仍然能看出「谁在裁决、谁在排队」。
      const gateIdx = React.useMemo(() => {
        const m = new Map()
        for (const r of allRuns) {
          if (r.supersededBy || !isAttentionStatus(r.status) || r.status === 'PAUSED') continue
          const key = r.logical_run_id || r.id
          if (!m.has(key)) m.set(key, m.size)
        }
        return m
      }, [allRuns])
      // 返回位置保留：详情在浮层里打开，列表没有卸载，筛选/分页/滚动本来就留在原处；
      // 这里只额外记住打开详情的那一行，关闭后把焦点还回去。
      const openDetail = (key, rowEl) => {
        const el = listScrollRef.current
        savedScrollRef.current = el ? el.scrollTop : 0
        detailReturnRef.current = rowEl || null
        setTaskKey(key)
        setView('detail')
      }
      React.useEffect(() => {
        if (view !== 'list') return
        const el = listScrollRef.current
        if (el) el.scrollTop = savedScrollRef.current
      }, [view, safePage])
      const openByRunId = () => {
        const id = String(runId || '').trim()
        if (!id) return
        const hit = tasks.find((task) => task.segments.some((s) => String(s.id) === id))
        if (hit) { openDetail(hit.key); return }
        const lrHit = tasks.find((task) => task.logicalRunId === id)
        if (lrHit) openDetail(lrHit.key)
      }
      // V-4：详情在与模板编辑同级的大工作区层里打开（原生 top-layer dialog）。
      // 列表留在下层继续挂载——关闭详情就回到原来的筛选、分页与滚动位置，
      // 不需要另存状态再还原；焦点回收到打开它的那一行。
      const detailTask = view === 'detail' ? (tasks.find((x) => x.key === taskKey) || null) : null
      const detailOpen = !!detailTask
      const detailDialogRef = React.useRef(null)
      const detailReturnRef = React.useRef(null)
      useDialogOpen(detailDialogRef, detailOpen, { closeOnUnmount: true })
      React.useEffect(() => {
        if (detailOpen) return
        const el = detailReturnRef.current
        detailReturnRef.current = null
        if (el && el.isConnected && el.focus) el.focus()
      }, [detailOpen])
      return h('div', { className: rootClass },
        activeCount >= 2 ? h('div', { className: codeClass, style: { borderColor: STATUS_COLOR.human, marginBottom: 8 } },
          t('dashParallel', { n: activeCount })) : null,
        listErr ? errLine(t('dashIntegrityFailed', { err: listErr })) : null,
        h('div', { className: cardClass, style: { marginBottom: 8 } },
          h('div', { className: cardHeadClass },
            h('div', { className: cardTitleClass }, t('dashRunList')),
            h('div', { className: rowClass, style: { gap: 8 } },
              mutedSpan(t('dashTaskCount', { n: visible.length })),
              h('label', { className: rowClass, style: { fontSize: 11 } },
                h('input', { type: 'checkbox', checked: auto, onChange: (ev) => setAuto(ev.target.checked) }),
                ' ' + t('dashAutoPoll')
              )
            )
          ),
          h('div', { className: 'vwf-filters' },
            h('label', { className: 'vwf-filter' },
              mutedSpan(t('dashWsFilterLabel')),
              h('select', { className: inputClass, value: wsFilter, onChange: (ev) => setWsFilter(ev.target.value) },
                [h('option', { key: 'all', value: 'all' }, t('dashWsAll', { n: wsOptions.length }))]
                  .concat(wsOptions.map((o) => h('option', { key: o.id, value: o.id }, o.label)))
                  .concat([h('option', { key: '__none__', value: '__none__' }, t('dashWsUngrouped')), h('option', { key: '__unknown__', value: '__unknown__' }, t('dashWsUnknown'))])
              )
            ),
            h('label', { className: 'vwf-filter' },
              mutedSpan(t('dashStatus')),
              h('select', { className: inputClass, value: bucketFilter, onChange: (ev) => setBucketFilter(ev.target.value) },
                [['all', t('dashFilterAll')], ['attention', t('dashFilterAttention')], ['running', t('dashFilterRunning')], ['done', t('dashFilterDone')], ['ended', t('dashFilterEnded')]]
                  .map(([v, l]) => h('option', { key: v, value: v }, l))
              )
            ),
            h('label', { className: 'vwf-filter' },
              mutedSpan(t('dashResultFilterLabel')),
              h('select', { className: inputClass, value: resultFilter, onChange: (ev) => setResultFilter(ev.target.value) },
                [h('option', { key: 'all', value: 'all' }, t('dashResultAll'))].concat(resultOptions.map((o) => h('option', { key: o, value: o }, o)))
              )
            ),
            h('label', { className: 'vwf-filter' },
              mutedSpan(t('dashCompletionFilterLabel')),
              h('select', { className: inputClass, value: completionFilter, onChange: (ev) => setCompletionFilter(ev.target.value) },
                [h('option', { key: 'all', value: 'all' }, t('dashCompletionAll'))]
                  .concat(completionOptions.map((o) => h('option', { key: o, value: o }, displayWord(o))))
                  .concat([h('option', { key: '__none__', value: '__none__' }, t('dashCompletionNone'))])
              )
            )
          ),
          h('div', { className: 'vwf-run-list', ref: listScrollRef },
            pageModels.length ? groupTaskRows(pageModels, openDetail, gateIdx) : emptyDiv(t('dashNoMatch'))
          ),
          mutedDiv(t('dashSupersededFolded'), { padding: '6px 14px 0' }),
          h('div', { className: rowClass, style: { marginTop: 8, padding: '0 14px 12px', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
            mutedSpan(t('dashPage', { page: safePage + 1, total: totalPages, n: visible.length })),
            h('button', { className: smallButtonClass, disabled: safePage === 0, onClick: () => setPage((p) => Math.max(0, p - 1)) }, t('dashPrev')),
            h('button', { className: smallButtonClass, disabled: safePage >= totalPages - 1, onClick: () => setPage((p) => Math.min(totalPages - 1, p + 1)) }, t('dashNext')),
            mutedSpan(t('dashPerPage')),
            h('select', { className: inputClass, style: { width: 70 }, value: pageSize, onChange: (ev) => setPageSize(Number(ev.target.value)) },
              [10, 20, 50, 100].map((n) => h('option', { key: n, value: n }, String(n)))
            )
          )
        ),
        h('div', { className: cardClass, style: { marginBottom: 8, padding: '10px 14px' } },
          h('div', { className: cardTitleClass }, t('runMode')),
          mutedText(t('runModePrimary'), { marginTop: 4 }),
          mutedText(t('runModeEnhanced'), { marginTop: 2 })
        ),
        h('div', { className: rowClass },
          h('input', { className: inputClass, style: { flex: 1 }, placeholder: t('dashRunIdPlaceholder'), value: runId, onChange: (ev) => setRunId(ev.target.value) }),
          h('button', { className: btnClass, onClick: openByRunId }, t('dashDetails')),
          h('button', { className: btnClass, onClick: refresh }, t('refresh'))
        ),
        // 任务在刷新后消失（记录被清理）时不渲染假详情，回列表
        detailTask ? h('dialog', bigDialogProps(detailDialogRef, t('dashRunDetailTitle', { id: detailTask.head.taskId || detailTask.head.id }), () => setView('list'), () => { if (view === 'detail') setView('list') }),
          // 页头 / 状态条 / 三栏工作台由 RunDetail 自己渲染（原型 workspace-shell 的分区）
          h(RunDetail, {
            key: detailTask.key,
            task: detailTask,
            tplMap,
            // 详情首屏不注入列表摘要：RunDetail 自行经 vwf.logicalRuns.get 读取完整记录（fail-closed）
            lrInitial: null,
            lrError: '',
            tick,
            onRefresh: refresh,
            onBack: () => setView('list'),
          })
        ) : null
      )
    }

    // 列表分组渲染：按工作空间分组，组标题带条目数；组内按「需处理 → 进行中 → 已完成」排序
    // （V-3，同档保持原来的时间倒序——sort 稳定）；行只显示任务级摘要，详情一律经唯一出口。
    // gateIdx：待处理任务在人工门禁队列中的位次（一次裁决一张），并入列表后仍在行上可见。
    function groupTaskRows(models, openDetail, gateIdx) {
      const order = []
      const byWs = new Map()
      for (const m of models) {
        const key = m.wsPending ? '__pending__' : (!m.task.logicalRunId ? '__none__' : (m.wsError ? '__unknown__' : (m.wsId || '__unknown__')))
        if (!byWs.has(key)) { byWs.set(key, []); order.push(key) }
        byWs.get(key).push(m)
      }
      const labelOf = (key) => {
        if (key === '__pending__') return t('dashWsLoading')
        if (key === '__none__') return t('dashWsUngrouped')
        if (key === '__unknown__') return t('dashWsUnknown')
        const hit = models.find((m) => m.wsId === key)
        return (hit && hit.wsLabel) || key
      }
      return order.map((key) => h('section', { key: key, className: 'vwf-run-group', 'aria-label': labelOf(key) },
        h('h3', { className: 'vwf-run-group-head' },
          h('span', null, labelOf(key)),
          h('span', { className: badgeClass }, String(byWs.get(key).length))
        ),
        byWs.get(key).slice().sort((a, b) => runOrderOf(a.bucket) - runOrderOf(b.bucket)).map((m) => {
          const gi = m.task.logicalRunId ? (gateIdx || new Map()).get(m.task.logicalRunId) : undefined
          // #75 S-4：宿主只读投影的行内呈现（无逻辑运行归属的旧记录不新增行，不伪造）
          const dash = m.dashboard
          const dashInfo = dash && dash.summary_fields.map(([k, v]) => t(k) + (v === '' ? '' : '：' + (v === null ? t('dashNotRecorded') : (v && v.key ? t(v.key) + (v.hint ? ' · ' + t(v.hint) : '') + (v.at ? ' · ' + fmtAt(v.at) : '') : v)))).join(' · ')
          return h('button', {
            key: m.task.key,
            className: 'vwf-run-row',
            onClick: (ev) => openDetail(m.task.key, ev.currentTarget),
            'aria-label': (m.head.taskId || m.head.id) + ' ' + t('dashDetails'),
          },
            h('div', { className: rowClass, style: { justifyContent: 'space-between' } },
              h('strong', null, m.head.taskId || m.head.id),
              h('div', { className: rowClass, style: { gap: 6 } },
                // 人工门禁位次（一次裁决一张）：并入列表后不丢这条信息
                gi === undefined ? null : h('span', { className: accentBadgeClass }, gi === 0 ? t('dashDeciding') : t('dashQueued', { n: gi + 1 })),
                statusBadge(m.head.status),
                isolationBadge(m.summary || m.head),
                m.head.execution_not_started ? mutedSpan(t('isolationNotStarted')) : null,
                // S-4：Lifecycle 以独立标签展示，不翻译为引擎技术状态
              )
            ),
          h('p', { className: 'vwf-run-row-note' }, m.summary && m.summary.title ? String(m.summary.title) : (m.head.name || m.head.workflowId || '—')),
          dashInfo ? h('small', { className: mutedSmClass }, dashInfo) : null,
          h('div', { className: rowClass, style: { justifyContent: 'space-between' } },
            h('small', null, (m.head.name || m.head.workflowId || '—') + ' · ' + listReworkText(m.head, m.summary)),
            h('small', null, m.task.segmentCount > 1 ? t('dashSegment', { n: (m.head.segment || m.task.segmentCount), total: m.task.segmentCount }) + ' · ' : '')
          ),
          h('div', { className: rowClass, style: { justifyContent: 'space-between' } },
            mutedSmall(t('dashUpdatedAt', { at: fmtAt(m.updatedAt) })),
            mutedSmall(m.completionType ? displayWord(m.completionType) : '')
          ),
          m.wsError ? mutedSmall(t('dashIntegrityLabel') + '：' + m.wsError) : null
          )
        })
      ))
    }

    // ── Logical Run 详情工作区（唯一选中节点结果出口）────────────────────────
    // 左侧运行定位 + 节点目录用于定位；正文只展示一个选中节点，结果 / 检查 / 活动页签切换。
    function RunDetail(props) {
      const task = props.task
      const tplMap = props.tplMap || {}
      const head = task.head || {}
      const lrId = task.logicalRunId
      const [lr, setLr] = React.useState(props.lrInitial || null)
      const [lrRework, setLrRework] = React.useState(null)
      const [lrError, setLrError] = React.useState(props.lrError || '')
      const [recs, setRecs] = React.useState(null)
      const [recErr, setRecErr] = React.useState('')
      const [snap, setSnap] = React.useState(null)
      const [selNode, setSelNode] = React.useState('')
      const [tab, setTab] = React.useState('result')
      const [attemptSel, setAttemptSel] = React.useState({})
      const [wsTick, setWsTick] = React.useState(0)
      const [chainOpen, setChainOpen] = React.useState(false)
      const [locDetail, setLocDetail] = React.useState(false)
      const [modelCatalog, setModelCatalog] = React.useState(null)
      const [modelDraft, setModelDraft] = React.useState({})
      const [decisionChoice, setDecisionChoice] = React.useState('')
      const [decisionReason, setDecisionReason] = React.useState('')
      const [guidanceText, setGuidanceText] = React.useState('')
      const [guidanceMsg, setGuidanceMsg] = React.useState('')
      const [controlErr, setControlErr] = React.useState('')
      const [resumeState, setResumeState] = React.useState('')
      const resumePending = React.useRef(false)
      const fetchLr = React.useCallback(() => {
        if (!lrId) return
        host.call('vwf.logicalRuns.get', { logical_run_id: lrId }).then((r) => {
          if (r && r.found && r.record) { setLr(r.record); if (r.record.rework) setLrRework(r.record.rework); setLrError('') } else { setLr(null); setLrError(t('rdWsNoRecord')) }
        }).catch((e) => { setLr(null); setLrError(String((e && e.message) || e)) })
      }, [lrId, wsTick])
      // T2a：records.list 按宿主下发的 records_version 门控——仅首次加载、手动刷新（wsTick）、
      // 上次失败重试或版本变化时才派生 records-host 子进程；终态与运行中空闲 tick 不再轮询。
      // 宿主未下发 records_version 时退回逐 tick 读取（与旧行为一致）。
      const recordsGateRef = React.useRef({ lrId: null, version: null, wsTick: null, failed: false, legacyTick: null })
      const recordsReqSeqRef = React.useRef(0)
      const recordsInflightRef = React.useRef(null)
      const lrIdRef = React.useRef(lrId)
      lrIdRef.current = lrId
      const fetchRecords = React.useCallback((legacy) => {
        if (!lrId) return
        const seq = ++recordsReqSeqRef.current
        const id = lrId
        recordsInflightRef.current = { id: id, seq: seq, legacy: legacy === true }
        const settle = () => {
          if (recordsInflightRef.current && recordsInflightRef.current.seq === seq) recordsInflightRef.current = null
        }
        host.call('vwf.records.list', { logical_run_id: id }).then((r) => {
          settle()
          // T2a：并发请求（版本 A→B）逆序返回时，只允许最新请求更新记录与失败状态
          if (seq !== recordsReqSeqRef.current || lrIdRef.current !== id) return
          if (r && r.ok) { recordsGateRef.current.failed = false; setRecs(r); setRecErr('') }
          else { recordsGateRef.current.failed = true; setRecErr(String((r && r.error) || 'unavailable')) }
        }).catch((e) => {
          settle()
          if (seq !== recordsReqSeqRef.current || lrIdRef.current !== id) return
          recordsGateRef.current.failed = true; setRecErr(String((e && e.message) || e))
        })
      }, [lrId])
      React.useEffect(() => { fetchLr() }, [fetchLr, props.tick])
      React.useEffect(() => {
        if (!lrId) return
        // 首次打开时等详情返回（或失败）再取记录，避免挂载瞬间连发两次 records.list
        if (!lr && !lrError) return
        const gate = recordsGateRef.current
        const ver = lr && typeof lr.records_version === 'string' ? lr.records_version : null
        const idChanged = gate.lrId !== lrId
        const manual = gate.wsTick !== wsTick
        // 宿主未下发 records_version（详情读取失败或旧载荷）时退回逐 tick 读取，与旧行为一致；
        // 同一 tick 内详情返回的新对象不再重复触发，保证每个轮询 tick 最多一次。
        const legacy = ver === null && (!!lr || !!lrError)
        const legacyDue = legacy && gate.legacyTick !== props.tick
        const failed = gate.failed === true
        const verChanged = ver !== null && ver !== gate.version
        // 无版本载荷的后台轮询合并同一运行的在途请求：不新增调用、不推进序号，
        // 让慢响应成功结果可以落地；手动刷新/版本变化/运行切换仍走新请求并保留顺序保护。
        const inflight = recordsInflightRef.current
        const legacyBusy = legacy && !manual && inflight && inflight.id === lrId && inflight.legacy === true
        if (legacyBusy) {
          gate.lrId = lrId
          gate.version = ver
          gate.wsTick = wsTick
          gate.legacyTick = props.tick
          return
        }
        // 无版本载荷的失败自动重试同样受每 tick 一次门控（下一 tick 自动重试），手动刷新不受限。
        const autoDue = idChanged || legacyDue || (failed && !legacy) || verChanged
        if (!(manual || autoDue)) return
        gate.lrId = lrId
        gate.version = ver
        gate.wsTick = wsTick
        gate.legacyTick = legacy ? props.tick : null
        fetchRecords(legacy)
      }, [lrId, wsTick, lr, lrError, props.tick, fetchRecords])
      React.useEffect(() => {
        if (!head.id) return
        host.call('vwf.state', { runId: head.id }).then((r) => setSnap(r && r.found ? r : null)).catch(() => {})
      }, [head.id, props.tick])
      React.useEffect(() => {
        host.call('vwf.models', {}).then(setModelCatalog).catch(() => {})
      }, [])
      const snapState = snap && snap.found ? snap.state : null
      const dsl = (lr && lr.snapshots && lr.snapshots.length ? (lr.snapshots[lr.snapshots.length - 1].workflow || {}).dsl : null) || tplMap[head.workflowId] || null
      const st = snapState && dsl ? mapStatus(snapState, dsl) : {}
      const activeSeg = lr ? Math.max(1, ...((lr.segments || []).map((s) => Number(s.index) || 0).concat([1]))) : 1
      const attempts = React.useMemo(() => {
        const out = latestAttemptBodies(recs && recs.records)
        const perCallSegments = new Set(Array.from(out.values(), (a) => a.value.segment))
        // 仅适配本次以后自然追加且有明确来源的扫描摘要，不回填旧数据、不写 Store。
        // 同段异常混合时整个扫描段让位给 Store 逐次事实。
        for (const a of (lr && lr.node_attempts) || []) {
          if (isSegmentScan(a) && !perCallSegments.has(a.segment)) out.set(a.attempt_id, { value: a })
        }
        return out
      }, [recs, lr])
      const nodeResults = React.useMemo(() => latestNodeResultBodies(recs && recs.records), [recs])
      const scanSegments = new Set(Array.from(attempts.values()).filter((a) => isSegmentScan(a.value)).map((a) => a.value.segment))
      const hasOrderUnclear = Array.from(attempts.values()).some((a) => a && a.value && a.value.kind !== 'item' && isOrderUnclear(a.value))
      // 目录：DSL 节点 + 该节点的逻辑尝试（kind=logical，排除 fanout 子项）
      const logicalAttemptsOf = React.useCallback((nodeId) => {
        const out = []
        for (const a of attempts.values()) {
          const v = a.value
          if (!v || String(v.node) !== String(nodeId) || v.kind === 'item') continue
          out.push(a)
        }
        out.sort((x, y) => compareAttemptValues(x.value, y.value))
        return out
      }, [attempts])
      const itemsOf = React.useCallback((nodeId) => {
        const out = []
        for (const a of attempts.values()) {
          const v = a.value
          if (!v || String(v.node) !== String(nodeId) || v.kind !== 'item') continue
          out.push(a)
        }
        out.sort((x, y) => (Number(x.value.item_index) || 0) - (Number(y.value.item_index) || 0) || (Number(x.value.segment) || 0) - (Number(y.value.segment) || 0) || compareAttemptValues(x.value, y.value))
        return out
      }, [attempts])
      const nodes = (dsl && dsl.nodes) || []
      const phaseNodeId = snapState && snapState.phase && dsl ? nodeIdForLabel(snapState.phase, dsl) : null
      const effectiveSel = selNode || phaseNodeId || (nodes[0] ? nodes[0].id : '')
      const selected = nodes.find((n) => n.id === effectiveSel) || null
      const selectedAttempts = selected ? logicalAttemptsOf(selected.id) : []
      const latestIdx = selectedAttempts.length
      const pickedIdx = selected && attemptSel[selected.id] ? Math.min(attemptSel[selected.id], latestIdx) : latestIdx
      const picked = pickedIdx > 0 ? selectedAttempts[pickedIdx - 1] : null
      const pickedValue = picked ? picked.value : null
      const pickedIsolation = pickedValue || (lr && lr.node_isolation && lr.node_isolation[effectiveSel]) || lr
      // attempt 结局词表（蓝图派生）与「人工门禁已裁决到的段号」：三处视图共用同一份判据输入。
      // 门禁是否已裁决只认**这次执行之后**的裁决（人工退回后再次停在门禁时，新门禁还没有裁决，
      // 不能因为「这个运行曾经裁决过」就写成已裁决）。
      const verdictWords = verdictWordsOf(dsl)
      let decidedAfter = 0
      for (const sg of ((lr && lr.segments) || [])) if (sg.decision_id) decidedAfter = Math.max(decidedAfter, Number(sg.index) || 0)
      // 「本轮起点」= 最近一次退回类裁决在真实执行顺序里的位置（compareAttemptValues）。没有退回就没有
      // 「上一轮」这一轮，一律不标——smoke-01 的多段（集成同步重跑 / 人工裁决收口）即如此。
      let bootAttempt = null
      for (const a of attempts.values()) {
        const v = a.value
        if (!v || v.kind === 'item') continue
        if (v.outcome === undefined || v.outcome === null) continue
        if (!verdictWords.ret.has(String(v.outcome))) continue
        if (!bootAttempt || compareAttemptValues(v, bootAttempt) > 0) bootAttempt = v
      }
      const attemptBodyOf = (id, v, latest) => {
        if (v && v.result !== undefined) return v.result
        const r = id ? nodeResults.get('node:' + lrId + ':' + id) : null
        const ns = Number((r && r.provenance && r.provenance.attempt) || 0)
        const ps = Number((v && v.segment) || 0)
        return (!v || (latest && isSegmentScan(v) && v.status === 'completed' && (!ns || !ps || ns === ps))) && r && r.body && r.body.value !== undefined ? r.body.value : null
      }
      // 「上一轮成果」单一口径（FIX-108 / WFM-616）：目录、链路与详情共用同一具体成果判据
      const prevRoundAttemptOf = (id) => {
        if (!bootAttempt) return null
        const l = logicalAttemptsOf(id), v = l.length ? l[l.length - 1].value : null
        return v && v.status === 'completed' && compareAttemptValues(v, bootAttempt) < 0 && attemptBodyOf(id, v, true) !== null ? v : null
      }
      const prevRoundOf = (id) => !!prevRoundAttemptOf(id)
      const isPrevRound = !!(selected && pickedValue && pickedValue === prevRoundAttemptOf(selected.id))
      // 三处视图共用的结局取值：结果信息 / 执行记录 / 完整经过链路都只经它
      const verdictOf = (value) => attemptVerdictOf(value, verdictWords, decidedAfter)
      const pickedVerdict = pickedValue ? verdictOf(pickedValue) : ''
      const pickedVerdictRow = ATTEMPT_VERDICT[pickedVerdict] || null
      const historical = selected ? (pickedIdx > 0 && pickedIdx < latestIdx) : false
      // 退回意见跟随触发它的审查轮次：从该段记录里找产出退回类 outcome 的节点（词表同 verdictWords.ret）
      const returnsFor = (segment) => {
        const out = []
        for (const a of attempts.values()) {
          const v = a.value
          if (!v || v.kind === 'item') continue
          if ((Number(v.segment) || 0) !== Number(segment)) continue
          if (v.outcome === undefined || v.outcome === null) continue
          if (!verdictWords.ret.has(String(v.outcome))) continue
          out.push({ node: String(v.node), outcome: String(v.outcome), segment: Number(v.segment) || 0, round: Number(v.round) || 0, result: v.result, at: v.ended_at || v.started_at || null, _v: v })
        }
        return out.sort((a, b) => (a.round - b.round) || compareAttemptValues(a._v, b._v))
      }
      const nodeResolvedInputs = (nodeId) => {
        const rec = nodeResults.get('node:' + lrId + ':' + nodeId)
        if (!rec) return []
        // 输入清单的权威位置是 provenance.resolved_inputs_snapshot（scripts/revision-dependencies.mjs
        // 经 buildRecordDependencies 写入）；兼容少数直接带顶层 resolved_inputs 的记录形状。
        const snap = (rec.provenance && rec.provenance.resolved_inputs_snapshot) || rec.resolved_inputs || null
        const items = snap && snap.items
        return Array.isArray(items) ? items : []
      }
      // 完整工作链路（FEAT-103 V-3/V-4 / WFM-616）：按段号与调用序号铺开执行链路，无记录节点由 agents 或未开始补位
      const agentLabelOf = (l) => String(l || '').replace(/ R\d+$/, '')
      const agentGroupOf = (l) => /^(.*) #(\d+)$/.exec(agentLabelOf(l))
      const agentNameOf = (l) => { const g = agentGroupOf(l); return g ? g[1] : agentLabelOf(l) }
      const agents = (snapState && snapState.agents) || []
      const takenAgents = []
      const chainEntries = () => {
        const exec = [], extra = [], todo = []
        const pushAgents = (rows, keyBase, label, nodeId) => {
          if (!rows.length) return
          rows.forEach((a) => takenAgents.push(a))
          if (rows.length > 1) extra.push({ key: 'g' + keyBase, group: label + ' · fanout · ' + rows.length + ' items' })
          rows.forEach((a, i) => {
            const ok = a.outcome === 'completed', fa = a.outcome === 'failed'
            extra.push({
              key: 'r' + keyBase + i, id: nodeId, seq: '', label: agentLabelOf(a.label), child: 0, attempt: 0,
              tone: ok ? 'done' : (fa ? 'failed' : 'running'),
              state: STATUS_SHAPE[ok ? 'ok' : fa ? 'err' : 'run'] + ' ' + String(a.outcome || '—'),
              note: '', meta: String(a.phase || ''),
            })
          })
        }
        nodes.forEach((n, ni) => {
          const label = n.label || n.id, prevRec = prevRoundAttemptOf(n.id)
          const base = { id: n.id, seq: String(ni + 1).padStart(2, '0'), label, current: n.id === phaseNodeId }
          const rows = agents.filter((a) => takenAgents.indexOf(a) < 0 && agentNameOf(a.label) === String(label))
          const list = logicalAttemptsOf(n.id), items = n.kind === 'fanout' ? itemsOf(n.id) : []
          if (!list.length && !items.length) {
            if (rows.length) { pushAgents(rows, n.id, label, n.id); return }
            todo.push(Object.assign({ key: 'p' + n.id, attempt: 0, tone: 'todo', state: t('rdNotStarted'), note: t('rdNotStartedNote'), meta: '' }, base))
            return
          }
          rows.forEach((a) => takenAgents.push(a))
          list.forEach((a, i) => {
            const v = a.value, vd = verdictOf(v), stTxt = verdictTextOf(vd)
            exec.push({
              v, ni, oi: i,
              r: [Object.assign({
                key: 'a' + n.id + i, attempt: i + 1, tone: ATTEMPT_VERDICT[vd][0], state: stTxt,
                note: String(v.error || ''), meta: attemptMeta(v),
                scan: isSegmentScan(v) ? attemptText(v, 0, stTxt) : '',
                latest: i + 1 === list.length, prev: v === prevRec,
              }, base)],
            })
          })
          if (items.length) {
            // 按真实执行批次（段号 + 轮次 + 所属汇总 attempt 槽位）分组，各批独立归位
            const batches = new Map()
            for (const a of items) {
              const v = a.value, seg = attemptOrd(v)[0], rnd = Number(v.round) || 0
              let li = 0
              while (li < list.length && compareAttemptValues(list[li].value, v) < 0) li++
              const bk = seg + ':' + rnd + ':' + li
              if (!batches.has(bk)) batches.set(bk, [])
              batches.get(bk).push(a)
            }
            let bi = 0
            for (const bItems of batches.values()) {
              bItems.sort((x, y) => (Number(x.value.item_index) || 0) - (Number(y.value.item_index) || 0) || compareAttemptValues(x.value, y.value))
              let minV = bItems[0].value
              const gRows = bItems.length > 1 ? [{ key: 'g' + n.id + '-' + bi, group: label + ' · fanout · ' + bItems.length + ' items' }] : []
              bItems.forEach((a, i) => {
                const v = a.value, ok = v.status === 'completed', fa = v.status === 'failed'
                if (compareAttemptValues(v, minV) < 0) minV = v
                gRows.push(Object.assign({
                  key: 'i' + n.id + '-' + bi + '-' + i, attempt: 0,
                  child: v.item_index != null ? Number(v.item_index) + 1 : i + 1,
                  tone: ok ? 'done' : (fa ? 'failed' : 'running'),
                  state: t(ok ? 'rdAttemptPassed' : fa ? 'rdAttemptReturned' : 'rdFanoutIncomplete'),
                  note: String(v.error || '') || (v.item ? String(v.item).slice(0, 80) : ''),
                  meta: attemptMeta(v),
                }, base))
              })
              exec.push({ v: minV, ni, oi: list.length + bi++, r: gRows })
            }
          }
        })
        for (const a of agents) {
          if (takenAgents.indexOf(a) >= 0) continue
          const name = agentNameOf(a.label)
          pushAgents(agents.filter((x) => takenAgents.indexOf(x) < 0 && agentNameOf(x.label) === name), 'u' + name, name, '')
        }
        exec.sort((a, b) => compareAttemptValues(a.v, b.v) || (a.ni - b.ni) || (a.oi - b.oi))
        return exec.flatMap((e) => e.r).concat(extra, todo)
      }
      // 点选链路一条：关闭弹窗 → 定位到该节点 → 右侧当前结果切到这一次执行（V-3）
      const pickChain = (e) => {
        setChainOpen(false)
        if (!e.id) return // 未匹配到模板节点的 agents 行：只作如实呈现，无处可定位
        setSelNode(e.id)
        setAttemptSel(Object.assign({}, attemptSel, { [e.id]: e.attempt }))
        setTab('result')
      }
      // Escape 逐层：链路弹窗是详情之上的一层，先关它并放行焦点回收，不把整个工作区带走
      const chainBtnRef = React.useRef(null)
      React.useEffect(() => {
        if (!chainOpen) return undefined
        const onKey = (ev) => {
          if (!ev || ev.key !== 'Escape') return
          ev.preventDefault(); ev.stopPropagation()
          setChainOpen(false)
          const el = chainBtnRef.current
          if (el && el.focus) { try { el.focus() } catch (e) { /* 元素已卸载则跳过 */ } }
        }
        document.addEventListener('keydown', onKey, true)
        return () => document.removeEventListener('keydown', onKey, true)
      }, [chainOpen])
      const sendControl = (action, extra) => {
        if (!lrId) return
        if (action === 'interrupt' && !window.confirm(t('ctlConfirmInterrupt'))) return
        setControlErr('')
        return host.call('vwf.run.control', Object.assign({ action, logical_run_id: lrId }, extra || {})).then((r) => {
          if (r && r.ok) { if (extra && extra.text) { setGuidanceText(''); setGuidanceMsg(t('rdControlGuidance') + ' ✓') } fetchLr(); props.onRefresh && props.onRefresh() }
          else setControlErr(String((r && (r.error || (r.errors || []).map(e => e.message).join('; '))) || 'control failed'))
          return r
        }).catch((e) => { setControlErr(String((e && e.message) || e)); return { ok: false } })
      }
      const terminal = !!(lr && (lr.terminal === true || ['COMPLETED', 'STOPPED', 'FAILED'].indexOf(String(lr.lifecycle && lr.lifecycle.state)) >= 0))
      // 决策包与受阻现场：来自 vwf.state（宿主权威运行记录）
      const pkg = snapState && snapState.decision_package && typeof snapState.decision_package === 'object' ? snapState.decision_package : null
      const decisionId = snapState ? String(snapState.decision_id || '') : ''
      const consumed = lr && lr.consumed_decisions && decisionId ? lr.consumed_decisions[decisionId] : null
      const blockedEdge = snapState ? snapState.blocked_edge : null
      const lrWorkflow = lr && lr.snapshots && lr.snapshots.length ? lr.snapshots[lr.snapshots.length - 1] : null
      const lrProviderModel = (lrWorkflow && lrWorkflow.provider_model) || {}
      React.useEffect(() => { resumePending.current = false; setResumeState(''); setDecisionChoice(''); setDecisionReason(''); setModelDraft({}) }, [head.id, decisionId])
      const resume = (action, extra) => {
        if (!lrId || resumePending.current) return
        resumePending.current = true; setResumeState('pending')
        sendControl(action, Object.assign({ run_id: ((lr && lr.segments || []).slice(-1)[0] || {}).run_id || '', snapshot_revision: lrWorkflow && lrWorkflow.revision }, extra)).then((r) => {
          if (r && r.ok) setResumeState('running')
          else { resumePending.current = false; setResumeState(''); fetchLr(); props.onRefresh && props.onRefresh() }
        })
      }
      const resumeNote = !lrId ? t('rdResumeLegacy') : resumeState ? t(resumeState === 'running' ? 'rdDecisionSubmitting' : 'rdDecisionLocked') : t('rdDecisionNotYetLocked')
      const mappingRows = (rows) => h('table', { className: tableClass },
        h('thead', null, h('tr', null, h('th', null, t('dashColNode')), h('th', null, t('rdBlockedPrevValue')))),
        h('tbody', null, rows.map((r) => h('tr', { key: r.k }, h('td', null, r.k), h('td', null, r.v))))
      )
      // 返工深度与生命周期状态：页头操作与状态条共用同一口径
      const lstate = lr && lr.lifecycle ? String(lr.lifecycle.state) : ''
      const rwSummary = lrRework || head.rework || null
      const reworkText = formatReworkText(rwSummary, lr, head.dashboard, snapState, dsl)
      const indexText = formatIndexSummary(rwSummary)
      const reload = () => { setWsTick((n) => n + 1) }
      // 详情域工作区层（原型 workspace-shell）：页头 + 状态条 + 三栏工作台（步骤 / 画布 / 详情），
      // 运行级记录留在工作台下方。能力出口不变：唯一选中节点、三页签、决策卡、恢复卡、attempt 切换。
      return h(React.Fragment, null,
        h('div', { className: 'vwf-editor-head vwf-rd-head' },
          h('button', { className: smallButtonClass, onClick: props.onBack }, t('dashBackToList')),
          h('div', { className: 'vwf-rd-head-main' },
            h('div', { className: rowClass, style: { gap: 8 } },
              h('h2', { className: 'vwf-rd-title' }, (lr && lr.title ? String(lr.title) : (head.taskId || head.id || '—'))),
              statusBadge(head.status),
              isolationBadge(lr || head)
            ),
            h('div', { className: 'vwf-rd-subline' },
              ((lr && lr.workspace && workspaceLabelOf(lr.workspace)) || '—') + ' / ' + (head.name || head.workflowId || '—')
              + ' · ' + fmtAt(head.startedAt || (lr && lr.created_at)))
          ),
          h('span', { className: spacerClass }),
          mutedSpan(t('dashListRestored')),
          !terminal && lstate === 'RUNNING' ? h('button', { className: smallButtonClass, onClick: () => sendControl('pause') }, t('rdControlPause')) : null,
          h('button', { className: smallButtonClass, onClick: reload }, t('refresh')),
          h('button', { className: smallButtonClass, onClick: props.onBack }, t('close'))
        ),
        h('div', { className: 'vwf-rd-strip' },
          h('span', null, reworkText
            + ' · ' + t('dashPhaseLabel', { phase: snapState ? (snapState.phase || '—') : '—' })),
          h('button', { className: smallButtonClass, ref: chainBtnRef, 'aria-haspopup': 'dialog', onClick: () => setChainOpen(true) }, t('rdFullHistory'))
        ),
        h('div', { className: 'vwf-editor-body' },
        h('div', { className: 'vwf-rd-scroll' },
        h('div', { className: rootClass },
        lrError ? errLine(t('dashIntegrityFailed', { err: lrError })) : null,
        // B8（FIX-107）：降级说明读用户语言的文案，并保留就地重试入口——
        // 重试即重取逻辑运行摘要与记录（reload → wsTick），不新增 RPC、不改读取口径。
        recErr ? warnNote(h('div', { className: rowClass, style: { gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
            h('span', null, t('rdRecordsUnavailable')),
            h('button', { className: smallButtonClass, onClick: reload }, t('rdRecordsRetry'))
          )) : null,
        controlErr ? errLine(controlErr) : null,
        h('div', { className: 'vwf-rd-main' },
          // 左栏：运行定位（工作空间 / 模板 / 当前阶段 / 状态）+ 节点目录（只用于定位）
          h('div', { className: 'vwf-rd-side' },
            // 运行定位（FEAT-103 V-5）：默认只给概要（定位用的基本事实）；「详细」展开全量，
            // 原页面底部的「工作空间信息」区块并入这里，两处不再各说一遍。
            h('div', { className: cardClass, style: { padding: '10px 12px' } },
              h('div', { className: rowClass, style: { justifyContent: 'space-between', alignItems: 'center' } },
                h('div', { className: cardTitleClass }, t('rdLocator')),
                h('button', {
                  className: smallButtonClass, 'aria-expanded': locDetail ? 'true' : 'false',
                  onClick: () => setLocDetail(!locDetail),
                }, locDetail ? t('rdCollapse') : t('rdDetail'))
              ),
              h('div', { className: kvClass }, mutedSpan(t('rdWorkspaceLabel', { ws: (lr && lr.workspace && workspaceLabelOf(lr.workspace)) || '—' }))),
              h('div', { className: kvClass }, mutedSpan(t('rdTemplateLabel') + '：' + (head.name || head.workflowId || '—'))),
              lr && lr.isolation_probe ? h('details', null, h('summary', null, t('isolationProbe')), renderArtifactBody({ body: { value: lr.isolation_probe } })) : null,
              h('div', { className: kvClass }, mutedSpan(t('dashPhaseLabel', { phase: snapState ? (snapState.phase || '—') : '—' }))),
              h('div', { className: 'vwf-rd-kv vwf-row', style: { gap: 6 } }, mutedSpan(t('rdLifecycleLabel')), tierBadgeOf(lr && lr.lifecycle ? lr.lifecycle.state : '')),
              h('div', { className: kvClass }, mutedSpan(t('rdCompletionLabel') + '：' + (lr && lr.completion && lr.completion.type ? displayWord(lr.completion.type) : t('dashCompletionNone')))),
              h('div', { className: kvClass }, mutedSpan(t('rdReworkLabel') + '：' + (lr ? reworkText : '—'))),
              indexText ? h('div', { className: kvClass, 'data-vwf-index-summary': '' }, mutedSpan(indexText)) : null,
              // 读取失败不藏进「详细」：定位本身已不可信，必须默认可见并给出重试
              lrError ? h('div', { key: 'wse' },
                warnNote(t('rdWsReadFailed', { err: lrError })),
                h('div', { className: rowClass },
                  h('button', { className: smallButtonClass, onClick: () => { setWsTick((n) => n + 1) } }, t('rdWsRetry')),
                  mutedSpan(t('rdWsStaleNote'))
                )
              ) : null,
              locDetail ? h('div', { 'data-vwf-locator-detail': '' },
                h('div', { className: kvClass }, mutedSpan(t('dashTaskIdLabel', { taskId: head.taskId || '—' }))),
                secDiv(t('rdWsPanel'), { marginTop: 6 }),
                workspaceFields()
              ) : null
            ),
            h('div', { className: cardClass, style: { padding: '10px 12px' } },
              h('div', { className: cardTitleClass }, t('rdNodeDirectory')),
              nodes.length ? nodes.map((n, ni) => {
                const list = logicalAttemptsOf(n.id)
                const prev = prevRoundOf(n.id)
                return h('button', {
                  key: n.id,
                  className: 'vwf-node-dir-row' + (n.id === effectiveSel ? ' selected' : ''),
                  onClick: () => { setSelNode(n.id); setTab('result') },
                },
                  h('span', { className: 'vwf-node-dir-no' }, String(ni + 1).padStart(2, '0')),
                  h('span', { className: 'vwf-node-dir-label' }, n.label || n.id),
                  h('span', { className: rowClass, style: { gap: 4 } },
                    list.length ? h('span', { className: badgeClass }, t(list.some((a) => isSegmentScan(a.value)) ? 'rdScanRecords' : 'rdAttemptPicker') + ' ' + list.length) : null,
                    prev ? h('span', { className: badgeClass, style: { color: STATUS_COLOR.human } }, t('rdPrevRoundArtifact')) : null,
                    st[n.id] ? h('span', { className: badgeClass, style: { color: st[n.id] === 'pass' ? STATUS_COLOR.pass : st[n.id] === 'fail' ? STATUS_COLOR.fail : STATUS_COLOR.running } }, displayWord(st[n.id])) : null,
                    n.id === phaseNodeId ? h('span', { className: accentBadgeClass }, t('rdCurrentNode')) : null
                  )
                )
              }) : mutedDiv(t('rdNoRecords'))
            )
          ),
          // 中栏：本次运行的流程（原型 graph 区）——只读画布 + 步骤状态，与详情栏各自滚动
          h('div', { className: 'vwf-rd-canvas' },
            h('div', { className: 'vwf-rd-pane-head' },
              h('div', { className: cardTitleClass }, t('rdRunFlow')),
              dsl ? mutedSpan(t('wbConnCount', { n: ((dsl.edges || []).length) })) : null
            ),
            // 图例（FIX-107 B5）：中文与形状成对，颜色只作辅助；与画布 / 目录的状态编码同源
            h('div', { className: 'vwf-rd-legend', style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', padding: '0 14px 6px' } },
              mutedSpan(t('dashLegend')),
              [['ok', 'rdStatusPassed'], ['err', 'rdStatusFailed'], ['run', 'rdStatusRunning'], ['wait', 'dashWaitHuman']].map(([tone, key]) =>
                h('span', { key: tone, className: badgeClass, style: { color: STATUS_COLOR[tone === 'ok' ? 'pass' : tone === 'err' ? 'fail' : tone === 'run' ? 'running' : 'human'] } }, STATUS_SHAPE[tone] + ' ' + t(key)))
            ),
            dsl ? h(Canvas, { dsl, readOnly: true, statusMap: st }) : mutedDiv(t('rdNoRecords'))
          ),
          // 右栏：唯一选中节点详情出口
          h('div', { className: 'vwf-rd-body' },
            selected ? h('div', { className: cardClass, style: { padding: '10px 12px' } },
              h('div', { className: rowClass, style: { justifyContent: 'space-between', flexWrap: 'wrap' } },
                h('div', { className: rowClass, style: { gap: 6 } },
                  h('span', { className: 'vwf-badge ' + (historical || isPrevRound ? 'accent' : '') }, historical || isPrevRound ? t('rdHistorical') : t('rdCurrentResult')),
                  // 结果信息也给出这次执行的状态结论，与执行记录 / 链路同一权威、同一措辞
                  pickedVerdictRow ? h('span', { className: badgeClass, 'data-vwf-verdict': pickedVerdict, style: { color: STATUS_COLOR[pickedVerdictRow[1]] } }, STATUS_SHAPE[pickedVerdictRow[2]] + ' ' + verdictTextOf(pickedVerdict)) : null,
                  isPrevRound ? h('span', { className: badgeClass, style: { color: STATUS_COLOR.human } }, t('rdPrevRoundArtifact')) : null
                ),
                mutedSpan((lr && lr.title ? String(lr.title) : (head.taskId || head.id)))
              ),
              h('div', { className: cardTitleClass, style: mt6 }, selected.label || selected.id),
              isolationBadge(pickedIsolation),
              pickedIsolation && typeof pickedIsolation.independent_proof_eligible === 'boolean' ? mutedDiv(t(pickedIsolation.independent_proof_eligible ? 'isolationProofEligible' : 'isolationProofIneligible') + (pickedIsolation.independent_proof_block_reason ? '：' + pickedIsolation.independent_proof_block_reason : '')) : null,
              selectedAttempts.length ? h('label', { className: rowClass, style: { gap: 8, marginTop: 6 } },
                mutedSpan(t(isSegmentScan(pickedValue) ? 'rdScanRecords' : 'rdAttemptPicker')),
                h('select', {
                  className: inputClass, style: { maxWidth: 320 },
                  value: String(pickedIdx),
                  onChange: (ev) => setAttemptSel(Object.assign({}, attemptSel, { [selected.id]: Number(ev.target.value) })),
                }, selectedAttempts.map((a, i) => {
                  const v = a.value
                  const label = attemptText(v, i + 1, verdictTextOf(verdictOf(v))) + (i + 1 === selectedAttempts.length ? t('rdAttemptLatest') : '')
                  return h('option', { key: v.attempt_id, value: String(i + 1) }, label)
                }))
              ) : mutedDiv(t('rdNotStarted') + '：' + t('rdNotStartedNote'), { marginTop: 6 }),
              pickedValue ? mutedDiv(attemptMeta(pickedValue)
                + (pickedValue.ended_at ? ' · ' + t('rdAttemptAt', { at: fmtAt(pickedValue.ended_at) }) : ''), { marginTop: 4 }) : null,
              isPrevRound ? warnNote(t('rdPrevRoundNote')) : null,
              // 三页签：同一区域内切换，页面不同时重复展示同一节点详情
              h('div', { className: 'vwf-tabs', style: mt8, role: 'tablist' },
                [['result', t('rdTabResult')], ['checks', t('rdTabChecks')], ['activity', t('rdTabActivity')]].map(([k, l]) =>
                  h('button', {
                    key: k, role: 'tab', 'aria-selected': tab === k ? 'true' : 'false',
                    className: 'vwf-tab' + (tab === k ? ' on' : ''),
                    onClick: () => setTab(k),
                  }, l))
              ),
              tab === 'result' ? renderResultTab() : tab === 'checks' ? renderChecksTab() : renderActivityTab()
            ) : emptyDiv(t('rdSelectNodeHint'))
          )
        ),
        renderControlCard(),
        renderPausedCard(),
        renderDecisionCard(),
        renderRecoveryCard(),
        renderSegmentsCard(),
        renderSnapshotsCard()
        ))),
        // 完整经过弹窗（原型 executionHistory + modal）：链路铺开全貌，点一条回到详情并
        // 把那一次的成果放到右侧当前结果；不在页面里再留一份重复的节点 / 结果清单。
        chainOpen ? h('div', { className: 'vwf-dialog-mask', style: { zIndex: 970 } },
          h('div', { className: 'vwf-dialog vwf-chain-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('rdFullHistory') },
            h('div', { className: 'vwf-dialog-title' }, t('rdFullHistory') + ' · ' + (lr && lr.title ? String(lr.title) : (head.taskId || head.id || '—'))),
            h('div', { className: 'vwf-dialog-desc' }, scanSegments.size
              ? (t('rdScanSegments', { segments: Array.from(scanSegments).sort((a, b) => Number(a) - Number(b)).join('、') }) + (hasOrderUnclear ? ' · ' + t('rdOrderUnclearNote') : ''))
              : (hasOrderUnclear ? t('rdOrderUnclearNote') : t('rdChainNote'))),
            h('div', { className: 'vwf-chain' }, chainEntries().map((e) => (e.group
              ? h('div', { key: e.key, className: 'vwf-chain-group' }, e.group)
              : h('button', {
                key: e.key,
                className: 'vwf-chain-entry tone-' + e.tone + (e.id && e.id === effectiveSel ? ' on' : ''),
                'data-vwf-chain-node': e.id,
                'data-vwf-chain-attempt': String(e.attempt),
                onClick: () => pickChain(e),
              },
                h('span', { className: 'vwf-chain-dot' }, CHAIN_DOT[e.tone] || '—'),
                h('span', { className: 'vwf-chain-main' },
                  h('span', { className: 'vwf-chain-head' },
                    h('strong', null, (e.seq ? e.seq + ' ' : '') + e.label + (e.child ? ' · ' + t('rdFanoutChild', { n: e.child }) : '')),
                    e.attempt ? h('span', { className: badgeClass }, (e.scan || t('rdAttemptOption', { n: e.attempt, state: e.state })) + (e.latest ? t('rdAttemptLatest') : '')) : h('span', { className: badgeClass }, e.state),
                    e.prev ? h('span', { className: badgeClass, style: { color: STATUS_COLOR.human } }, t('rdPrevRoundArtifact')) : null
                  ),
                  e.note ? h('span', { className: 'vwf-chain-note' }, e.note) : null,
                  e.meta ? h('span', { className: mutedSmClass }, e.meta) : null,
                  e.tone === 'todo' || !e.id ? null : h('span', { className: mutedSmClass }, t('rdChainOpenResult'))
                )
              )))),
            h('div', { className: rowClass, style: { justifyContent: 'flex-end' } },
              h('button', { className: btnClass, onClick: () => setChainOpen(false) }, t('close'))
            )
          )
        ) : null
      )

      // 结果页签：本次执行的成果（含扇出子任务独立结果与汇总输入来源）
      function renderResultTab() {
        const rt = []
        if (recErr) rt.push(warnNote(t('rdNoRecords'), null, 'rec'))
        // 成果归属与上一轮判据共用 attemptBodyOf（WFM-616）
        const showValue = attemptBodyOf(selected && selected.id, pickedValue, pickedIdx === latestIdx)
        if (showValue !== null && showValue !== undefined) {
          rt.push(h('div', { key: 'body' },
            secDiv(t('rdTabResult')),
            h('div', { className: codeClass }, typeof showValue === 'string' ? showValue : safeJson(showValue))
          ))
        } else if (pickedValue) {
          rt.push(h('div', { className: noteClass, key: 'nobody' }, t('rdNoRecords')))
        }
        if (pickedValue && pickedValue.error) {
          rt.push(warnNote(String(pickedValue.error), null, 'err'))
        }
        if (pickedValue && pickedValue.outcome !== undefined && pickedValue.outcome !== null) {
          rt.push(h('div', { className: rowClass, key: 'oc', style: { gap: 6, marginTop: 6 } },
            h('span', { className: accentBadgeClass }, String(pickedValue.outcome)),
            mutedSpan(pickedValue.outcome_path ? t('rdOutcomePath', { path: pickedValue.outcome_path }) : '')
          ))
        } else if (selected && pickedValue) {
          rt.push(h('div', { className: mutedSmClass, key: 'oc0', style: mt6 }, t('rdBusinessOutcomeNone')))
        }
        // 扇出：并行组子任务各自独立结果 + 汇总输入来源；部分未完成时不冒充完成
        if (selected && selected.kind === 'fanout') {
          const items = itemsOf(selected.id)
          rt.push(h('div', { key: 'fanout' },
            secDiv(t('rdFanoutGroup', { n: items.length || (Array.isArray(selected.items) ? selected.items.length : 0) })),
            mutedDiv(t('rdFanoutIndependent')),
            items.length ? items.map((a) => {
              const v = a.value
              const done = v.status === 'completed'
              return h('div', { key: v.attempt_id, className: 'vwf-fanout-item' },
                h('div', { className: rowClass, style: { justifyContent: 'space-between' } },
                  h('strong', null, t('rdFanoutChild', { n: (Number(v.item_index) || 0) + 1 }) + (v.item ? ' · ' + String(v.item).slice(0, 80) : '')),
                  h('span', { className: badgeClass, style: { color: done ? STATUS_COLOR.pass : v.status === 'failed' ? STATUS_COLOR.fail : STATUS_COLOR.running } }, done ? t('rdAttemptPassed') : (v.status === 'failed' ? t('rdAttemptReturned') : t('rdFanoutIncomplete')))
                ),
                mutedDiv(attemptMeta(v)),
                v.result !== undefined && v.result !== null ? h('div', { className: codeClass, style: mt4 }, typeof v.result === 'string' ? v.result : safeJson(v.result)) : null,
                v.error ? warnNote(String(v.error)) : null
              )
            }) : mutedDiv(t('rdFanoutNoSub')),
            (() => {
              const pending = items.filter((a) => a.value.status !== 'completed')
              const expected = Array.isArray(selected.items) ? selected.items.length : items.length
              const unfinished = Math.max(pending.length, Math.max(0, expected - items.length))
              return unfinished > 0
                ? warnNote(t('rdFanoutWaiting', { n: unfinished }) + ' ' + t('rdFanoutWaitingNote'))
                : (expected > 0 ? h('div', { className: noteClass }, t('rdFanoutWaitingNote')) : null)
            })()
          ))
        }
        // 汇总输入来源：node_result 的 resolved_inputs（LOC-034 依赖链）
        const inputs = nodeResolvedInputs(selected.id)
        if (inputs.length) {
          rt.push(h('div', { key: 'inputs' },
            secDiv(t('rdFanoutSynth')),
            h('div', { className: rowClass, style: { gap: 6 } },
              inputs.map((it, i) => h('span', { key: i, className: badgeClass }, t('rdFanoutInputFrom', { producer: String(it.producer || it.binding || '—') })))
            )
          ))
        }
        // 正式产物：结果页签的最后一段（V-6）
        rt.push(artifactsSection())
        return h('div', { className: tabPanelClass }, rt)
      }

      // 检查页签：本次执行的检查结论与退回意见（意见跟随触发它的审查轮次）
      function renderChecksTab() {
        const rt = []
        if (!picked) return h('div', { className: tabPanelClass }, mutedDiv(t('rdNodeNotRun')))
        const seg = Number(pickedValue.segment) || 0
        const returns = returnsFor(seg)
        rt.push(secDiv((isSegmentScan(pickedValue) ? attemptText(pickedValue, 0, '') : t('rdAttemptPicker') + ' ' + pickedIdx) + ' · ' + t('rdSegmentLabel', { n: seg }), null, 'head', { 'data-vwf-checks-head': '' }))
        rt.push(mutedDiv(attemptMeta(pickedValue), null, 'meta'))
        rt.push(h('div', { key: 'own', className: rowClass, style: { gap: 6, marginTop: 6 } },
          mutedSpan(t('dashColResult') + '：'),
          pickedValue.outcome !== undefined && pickedValue.outcome !== null
            ? h('span', { className: accentBadgeClass }, String(pickedValue.outcome))
            : mutedSpan(t('rdBusinessOutcomeNone'))
        ))
        if (returns.length) {
          for (const r of returns) {
            rt.push(h('div', { key: 'ret-' + r.node + '-' + r.round + '-' + r.segment },
              secDiv(t('rdReturnComments') + ' · ' + t('rdReturnFromRound', { n: r.round || r.segment })),
              warnNote(t('rdReturnFromRound', { n: r.round || r.segment }) + '：' + String(r.node) + ' → ' + String(r.outcome)),
              r.result !== undefined && r.result !== null ? h('div', { className: codeClass }, typeof r.result === 'string' ? r.result : safeJson(r.result)) : null,
              mutedDiv(t('rdAfterReturn') + '：' + t('rdAfterReturnNote'))
            ))
          }
        } else {
          rt.push(mutedDiv(t('rdReturnNone'), { marginTop: 6 }, 'noret'))
        }
        return h('div', { className: tabPanelClass }, rt)
      }

      // 活动页签：指导 / 控制事件 / 人工决策 / 基线修订 / 运行日志（日志标注来源分段）
      function renderActivityTab() {
        const rt = []
        const g = (lr && lr.guidance) || []
        const ce = (lr && lr.control_events) || []
        const hd = (lr && lr.human_decisions) || []
        const br = (lr && lr.baseline_revisions) || []
        rt.push(secDiv(t('rdActivityTitle'), null, 'g'))
        if (g.length) {
          rt.push(h('div', { key: 'gl' }, g.map((x) => mutedDiv('#' + x.seq + ' · ' + t(x.mode === 'baseline' ? 'rdPausedGuidanceBaseline' : 'rdPausedGuidanceCoach') + ' · ' + fmtAt(x.at) + ' · ' + (x.mode === 'baseline' ? String(x.new_baseline || '') : String(x.text || '')), null, 'g' + x.seq))))
        }
        const hasVal = (v) => v !== undefined && v !== null && (typeof v !== 'string' || v.trim() !== '')
        const pickText = (v) => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '')
        const actSec = (k, title, body) => h('div', { key: k, style: mt6 }, mutedDiv(title), body)
        if (ce.length) {
          rt.push(actSec('ce', t('rdActivityControl'),
            h('div', null, ce.map((x, i) => mutedDiv((String(x.type || '').startsWith('ui_resume_') ? t(x.type) : String(x.type || '—')) + ' · ' + fmtAt(x.at) + (x.run_id ? ' · ' + t('rdSegmentLabel', { n: (x.run_id === head.id ? (head.segment || activeSeg) : '?') }) : ''), null, 'ce' + i)))))
        }
        if (hd.length) {
          rt.push(actSec('hd', t('rdActivityHuman'),
            h('div', null, hd.map((x, i) => {
              const id = pickText(x && x.decision_id) || '—'
              const ch = pickText(x && x.choice) || pickText(x && x.user_choice) || '—'
              const rawAt = x && typeof x === 'object'
                ? (hasVal(x.decided_at) ? x.decided_at : (x.at && (typeof x.at !== 'string' || +x.at !== 0) ? x.at : (hasVal(x.created_at) ? x.created_at : null)))
                : null
              return mutedDiv(id + ' · ' + ch + ' · ' + fmtAt(rawAt), null, 'hd' + i)
            }))))
        }
        if (br.length) {
          rt.push(actSec('br', t('rdActivityBaseline'),
            h('div', null, br.map((x, i) => mutedDiv(t('rdVersionShort', { n: x.revision || i + 1 }) + ' · ' + fmtAt(x.at), null, 'br' + i)))))
        }
        const logs = (snapState && snapState.logs) || []
        rt.push(actSec('lg', t('rdActivityLogs') + ' · ' + t('rdSegmentLabel', { n: head.segment || activeSeg }),
          logs.length ? h('div', { className: codeClass }, logs.slice(-20).map((line) => t('rdLogSource', { segment: head.segment || activeSeg, text: String(line) })).join('\n')) : mutedDiv(t('rdActivityNone'))
        ))
        return h('div', { className: tabPanelClass }, rt)
      }

      // 运行控制：按钮名对应实际 action（pause=检查点生效，interrupt=立即中止，guidance 仅 PAUSED）
      function renderControlCard() {
        const lstate = lr && lr.lifecycle ? String(lr.lifecycle.state) : ''
        const badge = statusBadge(head.status)
        return h('div', { className: cardClass, style: { marginTop: 8, padding: '10px 12px' } },
          h('div', { className: rowClass, style: { justifyContent: 'space-between' } },
            h('div', { className: cardTitleClass }, t('rdControlTitle')),
            badge
          ),
          mutedDiv(t('dashStatusLabel', { status: displayWord(head.status) }) + ' · ' + t('rdLifecycleLabel') + '：' + (lstate || '—'), { marginTop: 4 }),
          terminal ? warnNote(t('rdControlTerminal', { state: lstate || head.status })) : null,
          !terminal && lstate === 'RUNNING' ? h('div', null,
            h('div', { className: rowClass, style: { gap: 8, marginTop: 6 } },
              h('button', { className: smallButtonClass, onClick: () => sendControl('pause') }, t('rdControlPause')),
              h('button', { className: smallButtonClass, onClick: () => sendControl('interrupt') }, t('rdControlInterrupt')),
              head.pause_pending ? h('span', { className: badgeClass, style: { color: STATUS_COLOR.human } }, t('ctlPending')) : null
            ),
            mutedDiv(t('rdControlPauseNote') + ' ' + t('rdControlInterruptNote'), { marginTop: 4 })
          ) : null,
          !terminal && lstate === 'PAUSED' ? warnNote(t('rdPausedTitle') + ' · ' + t('rdPausedWhy') + '：' + String((lr && lr.lifecycle && lr.lifecycle.reason && (lr.lifecycle.reason.code || lr.lifecycle.reason.message)) || '—'), { marginTop: 6 }) : null
        )
      }

      // PAUSED 卡：暂停原因 / 已有 guidance / 指导提交 / 恢复入口。
      // 指导经 vwf.run.control 提交（宿主 RPC，不属 DT-01 阻塞面），不产生业务结果；
      // 恢复沿用既有 wf_run 续跑语义，其提交路径受 DT-01 阻塞，只交参数映射。
      function renderPausedCard() {
        const lstate = lr && lr.lifecycle ? String(lr.lifecycle.state) : ''
        if (lstate !== 'PAUSED') return null
        const reason = lr && lr.lifecycle && lr.lifecycle.reason ? (lr.lifecycle.reason.code || lr.lifecycle.reason.message) : ''
        const g = (lr && lr.guidance) || []
        return h('div', { className: cardClass, style: mt8 },
          h('div', { className: cardHeadClass },
            h('div', { className: cardTitleClass }, t('rdPausedTitle')),
            h('span', { className: badgeClass, style: { color: STATUS_COLOR.human } }, String(head.status || 'PAUSED'))
          ),
          h('div', { style: { padding: '8px 14px 12px' } },
            mutedText(t('rdPausedWhy') + '：' + String(reason || '—')),
            h('div', { className: noteClass }, t('rdPausedNote')),
            secDiv(t('rdPausedGuidance'), { marginTop: 6 }),
            g.length
              ? h('table', { className: tableClass },
                  h('tbody', null, g.map((x) => h('tr', { key: 'g' + x.seq },
                    mutedTd('#' + x.seq + ' · ' + t(x.mode === 'baseline' ? 'rdPausedGuidanceBaseline' : 'rdPausedGuidanceCoach'), { width: 90 }),
                    h('td', null, x.mode === 'baseline' ? String(x.new_baseline || '') : String(x.text || '')),
                    mutedTd(fmtAt(x.at), { width: 140 })
                  )))
                )
              : mutedDiv(t('rdPausedGuidanceNone')),
            h('label', { style: { display: 'block', marginTop: 6 } },
              h('span', { className: fieldLabelClass }, t('rdControlGuidance')),
              h('textarea', { className: 'vwf-textarea', rows: 2, style: { width: '100%' }, placeholder: t('rdPausedGuidancePlaceholder'), value: guidanceText, onChange: (ev) => setGuidanceText(ev.target.value) })
            ),
            h('div', { className: rowClass, style: { gap: 8, marginTop: 6 } },
              h('button', { className: smPrimaryBtnClass, disabled: !guidanceText.trim(), onClick: () => sendControl('guidance', { text: guidanceText.trim() }) }, t('rdPausedGuidanceSubmit')),
              guidanceMsg ? h('span', { className: badgeClass, style: { color: STATUS_COLOR.pass } }, guidanceMsg) : null,
              mutedSpan(t('rdControlGuidanceNote'))
            ),
            secDiv(t('rdPausedResume'), { marginTop: 10 }),
            warnNote(t('rdPausedResumeDt01')),
            mappingRows([
              { k: 'taskId', v: String(head.taskId || '—') },
              { k: 'templateId', v: String(head.workflowId || '—') },
              { k: 'resume_paused', v: 'true' },
              { k: 'logical_run_id', v: String(lrId || '—') },
            ])
          )
        )
      }

      function runCard(title, content) {
        return h('div', { className: cardClass, style: mt8 },
          h('div', { className: cardHeadClass }, h('div', { className: cardTitleClass }, t(title))),
          h('div', { style: { padding: '8px 14px 12px' } }, content))
      }
      function resumeActions(label, disabled, action, extra) {
        return h('div', { key: 'act', className: 'vwf-row', style: { marginTop: 6, gap: 8 } },
          h('button', { className: primaryBtnClass, disabled: !lrId || !!resumeState || disabled, onClick: () => resume(action, extra) }, t(label)), mutedSpan(resumeNote))
      }
      function secBox(k, tt, b, m) { return h('div', { key: k, style: m === 0 ? undefined : { marginTop: 6 } }, secDiv(tt), b) }
      function theadRow(ks) { return h('thead', null, h('tr', null, ks.map((k) => h('th', { key: k }, t(k))))) }
      function renderDecisionCard() {
        const status = lstate || String(head.status || '')
        if (status !== 'WAITING_HUMAN' && status.indexOf('AWAITING_HUMAN_') !== 0) return null
        const rows = []
        if (!pkg) {
          rows.push(warnNote(t('rdDecisionNoPackage'), null, 'nopkg'))
        } else {
          rows.push(secBox('why', t('rdDecisionWhy'), mutedText(unknownText(pkg.why)), 0))
          rows.push(secBox('cur', t('rdDecisionCurrent'), mutedText(unknownText(pkg.current_state))))
          const opts = Array.isArray(pkg.options) ? pkg.options.map((o) => String((o && o.id) || '')).filter(Boolean) : []
          const effects = pkg.subsequent_effects && typeof pkg.subsequent_effects === 'object' ? pkg.subsequent_effects : {}
          rows.push(secBox('opt', t('rdDecisionOptions'), opts.length ? h('div', { className: rowClass, style: { gap: 8, flexWrap: 'wrap' } }, opts.map((id) => h('button', {
            key: id, className: smallButtonClass + (decisionChoice === id ? ' primary' : ''),
            disabled: !!resumeState, 'aria-pressed': decisionChoice === id ? 'true' : 'false',
            onClick: () => setDecisionChoice(id), title: effects[id] || '',
          }, id))) : mutedDiv(t('rdDecisionUnknown'))))
          if (opts.length) {
            rows.push(secBox('eff', t('rdDecisionEffects'), h('table', { className: tableClass },
              theadRow(['rdDecisionOptions', 'rdDecisionEffects']),
              h('tbody', null, opts.map((id) => h('tr', { key: id }, h('td', null, id), h('td', null, effects[id] ? unknownText(effects[id]) : t('rdDecisionUnknown')))))
            )))
          }
          const extra = [['cost', t('rdDecisionCost')], ['benefit', t('rdDecisionBenefit')], ['risk', t('rdDecisionRisk')], ['recommendation', t('rdDecisionRecommendation')]]
            .filter(([k]) => pkg[k] !== undefined && pkg[k] !== null && String(pkg[k]).trim() !== '')
          if (extra.length) {
            rows.push(secBox('extra', t('rdDecisionCost') + ' / ' + t('rdDecisionBenefit') + ' / ' + t('rdDecisionRisk'), h('table', { className: tableClass },
              h('tbody', null, extra.map(([k, l]) => h('tr', { key: k }, h('td', null, l), h('td', null, unknownText(pkg[k])))))
            )))
          }
          if (blockedEdge) rows.push(secBox('be', t('rdDecisionBlockedEdge'), h('div', { className: codeClass }, safeJson(blockedEdge))))
        }
        rows.push(h('label', { key: 'reason', style: { display: 'block', marginTop: 6 } },
          h('span', { className: fieldLabelClass }, t('rdDecisionReason')),
          h('textarea', { className: 'vwf-textarea', rows: 2, placeholder: t('rdDecisionReasonPlaceholder'), disabled: !!resumeState, value: decisionReason, onChange: (ev) => setDecisionReason(ev.target.value), style: { width: '100%' } })
        ))
        rows.push(h('div', { key: 'impact', className: noteClass }, t('rdDecisionImpact') + '：' + t('rdDecisionImpactNote')))
        if (consumed) rows.push(warnNote(t('rdDecisionConsumed', { id: decisionId }), null, 'cons'))
        rows.push(resumeActions('rdDecisionSubmit', !!consumed || !decisionId || !decisionChoice, 'decision', { decision_id: decisionId, user_choice: decisionChoice, reason: decisionReason.trim() }))
        return runCard('rdDecisionTitle', rows)
      }

      function renderRecoveryCard() {
        if ((lstate || String(head.status)) !== 'BLOCKED') return null
        const reason = lr?.lifecycle?.reason
        const code = String(reason?.code || head.reason || '')
        const rows = [warnNote(t('rdBlockedReason') + '：' + (code || '—') + (reason?.message ? ' · ' + reason.message : ''), null, 'r')]
        if (code === 'LEGACY_MECHANICAL_SNAPSHOT') {
          rows.push(mutedDiv(t('rdLegacyMechanicalStartNew'), null, 'next'))
          return runCard('rdQualificationBlocked', rows)
        }
        const isPreflight = code === 'PREFLIGHT_BLOCKED' || code === 'PREFLIGHT_GATE_FAILED'
        if (isPreflight) rows.push(mutedDiv(t('rdQualificationFix'), null, 'next'))
        const plan = lr && lr.recovery && typeof lr.recovery === 'object' ? lr.recovery : null
        if (!plan) {
          rows.push(lrId && !lr && !lrError ? mutedDiv(t('rdBlockedPlanLoading'), { marginTop: 4 }, 'pl') : warnNote(!lr && lrError ? t('rdBlockedPlanFailed', { err: lrError }) : t('rdBlockedPlanMissing'), null, 'pm'))
          return runCard('rdBlockedReadOnlyTitle', rows)
        }
        const entry = plan.entry_node || ''
        if (plan.resumable || entry) rows.push(mutedDiv(t('rdBlockedResumeNode', { node: String(entry || '—') }), null, 'n'))
        if (!plan.resumable) {
          rows.push(warnNote(plan.blocked_reason || t('rdBlockedNotResumable'), null, 'nr'))
          return runCard('rdBlockedUnresumableTitle', rows)
        }
        if (!plan.requires_model_override) rows.push(mutedDiv(t('rdBlockedDirectNote'), { marginTop: 4 }, 'dn'))
        const mechanicalIds = new Set((dsl?.nodes || []).filter(n => n && n.mechanical).map(n => n.id))
        const nodeIds = Object.keys(lrProviderModel).filter(id => !mechanicalIds.has(id))
        const catalogProviders = modelCatalog?.providers || []
        const provs = catalogProviders.map(p => p.id)
        const modelsOf = (provider) => catalogProviders.find(p => p.id === provider)?.models || []
        const upd = (nid, v) => setModelDraft({ ...modelDraft, [nid]: { ...modelDraft[nid], ...v } })
        if (plan.allow_model_override !== false) {
          const options = (ids, value) => [h('option', { key: '', value: '' }, t('rdBlockedKeepDefault'))].concat(
            modelChoices(ids, value).map(o => h('option', { key: o.value, value: o.value, disabled: o.disabled }, o.label)))
          rows.push(secBox('pm', t(plan.requires_model_override ? 'rdBlockedModel' : 'rdBlockedModelOptional'), nodeIds.length
            ? h('table', { className: tableClass },
                theadRow(['dashColNode', 'rdBlockedPrevValue', 'rdBlockedNewValue']),
                h('tbody', null, nodeIds.map((nid) => {
                  const pm = lrProviderModel[nid] || {}, dr = modelDraft[nid] || {}
                  const chosen = dr.provider || pm.provider || ''
                  const model = dr.model !== undefined ? dr.model : pm.model || ''
                  const models = modelEntries(catalogProviders, chosen).map((m) => m.id)
                  return h('tr', { key: nid },
                    h('td', null, nid),
                    h('td', null, (pm.provider || 'default') + ' / ' + (pm.model || 'default'), modelNotice(modelCatalog, pm.provider, pm.model)),
                    h('td', null, h('div', { className: rowClass, style: { gap: 4 } },
                      h('select', { className: inputClass, style: { width: 110 }, disabled: !!resumeState || !provs.length, value: dr.provider ?? pm.provider ?? '', onChange: (ev) => upd(nid, { provider: ev.target.value, model: '' }) }, options(provs, chosen)),
                      h('select', { className: inputClass, style: { width: 130 }, disabled: !!resumeState || !models.length, value: model, onChange: (ev) => upd(nid, { model: ev.target.value }) }, options(models, model))
                    ))
                  )
                })))
            : mutedDiv(t('rdBlockedNoProvider'))))
        }
        const ov = {}
        let incomplete = false
        for (const nid of nodeIds) {
          const d = modelDraft[nid] || {}
          if (!d.provider && !d.model) continue
          const pm = lrProviderModel[nid] || {}
          const listed = modelEntries(catalogProviders, d.provider || pm.provider).map((m) => m.id)
          if (!listed.includes(d.model || (d.provider === pm.provider ? pm.model : ''))) { incomplete = true; continue }
          ov[nid] = Object.fromEntries(Object.entries(d).filter(([, v]) => v))
        }
        const hasOv = Object.keys(ov).length > 0
        if (hasOv) rows.push(h('div', { key: 'note', className: noteClass }, t('rdBlockedRestoreNote')))
        rows.push(resumeActions('rdBlockedSubmit', incomplete || (plan.requires_model_override && !hasOv), 'recover', hasOv ? { model_overrides: ov } : {}))
        return runCard(isPreflight ? 'rdQualificationBlocked' : 'rdBlockedTitle', rows)
      }

      // 执行分段：一个 Logical Run 的每一段（多段折叠为一条任务的连续分段）
      function renderSegmentsCard() {
        const segs = (lr && lr.segments) || task.segments || []
        if (!segs.length) return null
        return runCard('rdSegments',
            h('table', { className: tableClass },
              theadRow(['rdColSegment', 'rdColTrigger', 'rdColState', 'rdColStarted', 'rdColEnded', 'rdColDecision']),
              h('tbody', null, segs.map((s) => h('tr', { key: 'seg' + (s.index || s.id) },
                h('td', null, String(s.index !== undefined ? s.index : (s.segment || '—')) + (s.active ? ' · ' + t('rdSegmentActive') : '') + (scanSegments.has(s.index) ? ' · ' + t('rdSegmentScan') : '')),
                h('td', null, String(s.trigger || '—')),
                h('td', null, displayWord(String(s.status || head.status || '—'))),
                h('td', null, fmtAt(s.started_at || s.startedAt)),
                h('td', null, fmtAt(s.ended_at || s.endedAt)),
                h('td', null, String(s.decision_id || '—'))
              )))
            )
        )
      }

      // 快照修订：生效修订与历史修订都保留可查（Provider / Model 变更留下新修订）
      // FIX-226：角色条目随之呈现——列出本 Run 引用的角色与内容摘要前 8 位，并明确区分
      // 「已冻结（编译期内联）」与「未冻结（降级读文件）」；旧运行无条目时显示占位，
      // 不用空白冒充「已冻结」。
      // 声明为函数声明（与 renderSnapshotsCard 同级）：详情页在更早的渲染路径上就会调用
      // 这些渲染辅助，const 箭头函数会落入 TDZ（Cannot access before initialization）。
      function roleEntriesText(s) {
        const entries = (s && s.roles && Array.isArray(s.roles.entries)) ? s.roles.entries : []
        if (!entries.length) return t('rdRolesNone')
        return entries.map((r) => String(r.id) + '@' + String(r.digest || '').slice(0, 8)
          + (r.inlined ? '' : '（' + t('rdRoleNotInlined') + '）')).join(' · ')
      }
      function renderSnapshotsCard() {
        const snaps = (lr && lr.snapshots) || []
        return runCard('rdSnapshots',
            snaps.length ? h('table', { className: tableClass },
              h('thead', null, h('tr', null,
                h('th', null, t('rdColRevision')), h('th', null, t('rdColActive')), h('th', null, t('rdColTime')), h('th', null, t('rdColProviderModel')), h('th', null, t('rdColRoles'))
              )),
              h('tbody', null, snaps.map((s) => h('tr', { key: 'snap' + s.revision },
                h('td', null, t('rdVersionShort', { n: s.revision })),
                h('td', null, s.active ? t('rdSegmentActive') : '—'),
                h('td', null, fmtAt(s.created_at)),
                h('td', null, h('div', { className: mutedSmClass }, Object.keys(s.provider_model || {}).map((nid) => nid + '=' + String((s.provider_model[nid] || {}).provider || 'default') + '/' + String((s.provider_model[nid] || {}).model || 'default')).join(' · ') || '—')),
                h('td', null, h('div', { className: mutedSmClass }, roleEntriesText(s)))
              )))
            ) : mutedDiv(t('rdNoSnapshots'))
        )
      }

      // 工作空间字段表：原底部「工作空间信息」区块的表体，V-5 并入运行定位的「详细」展开
      // （读取失败提示与重试在概要处，不藏在展开层后面）。缺值一律显式标注，不用空白冒充。
      function workspaceFields() {
        const ws = lr && lr.workspace ? lr.workspace : null
        if (!ws) return mutedDiv(t('rdWsNoRecord'))
        const kv = [
          [t('rdWsMode'), ws.mode ? String(ws.mode) : null],
          [t('rdWsRepo'), ws.source_path ? String(ws.source_path) : (ws.workspace_path ? String(ws.workspace_path) : null)],
          [t('rdWsBranch'), ws.work_branch ? String(ws.work_branch) : null],
          [t('rdWsCurrentHead'), ws.current_head ? shortSha(ws.current_head) : null],
          [t('rdWsBaseHead'), ws.base_commit ? shortSha(ws.base_commit) : null],
          [t('rdWsIntegration'), ws.lifecycle ? String(ws.lifecycle) : ((ws.integration_checkpoints || []).length ? String((ws.integration_checkpoints[ws.integration_checkpoints.length - 1] || {}).type || '') : null)],
          [t('rdWsLocks'), (ws.resource_locks || []).length ? (ws.resource_locks || []).map((l) => t('rdWsLockItem', { type: String(l.type || '') })).join('、') : t('rdWsNoLock')],
          [t('rdWsCleanup'), ws.cleanup ? (typeof ws.cleanup === 'string' ? String(ws.cleanup) : safeJson(ws.cleanup)) : null],
        ]
        const syncErr = ws.sync_error && typeof ws.sync_error === 'object' ? ws.sync_error : null
        return h('div', null,
          syncErr ? warnNote(t('rdWsSyncError', { err: String(syncErr.error || syncErr.code || '') })) : null,
          h('table', { className: tableClass },
            h('tbody', null, kv.map(([k, v]) => h('tr', { key: k },
              mutedTd(k, { width: 90 }),
              h('td', null, v === null || v === undefined || v === '' ? h('span', { className: badgeClass }, t('rdWsUnknown')) : String(v))
            )))
          ),
          ws.refreshed_at ? mutedDiv(t('rdWsRefreshedAt', { at: fmtAt(ws.refreshed_at) })) : null
        )
      }

      // 正式产物（V-6）：原页面底部独立区块移入右侧「结果」页签，标注来源分段与 attempt，
      // 避免当前轮与上一轮混淆；列表 / 修订 / 来源节点信息保持完整。
      function artifactsSection() {
        const arts = latestArtifactRecords(snapState && snapState.formalRecords)
        return h('div', { key: 'arts' },
          secDiv(t('formalArtifacts')),
          arts.length ? arts.map((rec) => h('div', { key: rec.record_id + '@' + rec.record_revision, style: { marginBottom: 12, paddingBottom: 12, borderBottom: '1px solid var(--vwf-border)' } },
            h('div', { className: rowClass, style: { gap: 8, flexWrap: 'wrap', marginBottom: 6 } },
              h('strong', null, artifactPathFromRecordId(rec.record_id)),
              h('span', { className: accentBadgeClass }, t('artifactRevision') + ' ' + rec.record_revision),
              mutedSpan(rec.body && rec.body.media_type ? rec.body.media_type : ''),
              rec.provenance && rec.provenance.node ? mutedSpan(t('dashArtifactNode', { node: rec.provenance.node })) : null
            ),
            mutedDiv(rec.provenance
              ? t('rdArtifactSource', { segment: rec.provenance.attempt === undefined || rec.provenance.attempt === null ? '—' : rec.provenance.attempt, attempt: rec.record_revision, provider: String(rec.provenance.provider || 'default'), model: String(rec.provenance.model || 'default') })
              : t('rdArtifactSourceUnknown')),
            h('div', { className: rowClass, style: { gap: 6 } }, rec.provenance && rec.provenance.node_business_outcome ? h('span', { className: accentBadgeClass }, String(rec.provenance.node_business_outcome)) : null),
            renderArtifactBody(rec)
          )) : mutedDiv(t('noFormalArtifacts'))
        )
      }
    }

    function safeJson(v) {
      try { return JSON.stringify(v, null, 2) } catch (e) { return String(v) }
    }

    // ── 页面：模板库 + 全局编辑层 + 运行看板 ───────────────────────────────
    function Skeleton() {
      return { id: 'my-flow', name: t('myWorkflow'), description: '', entry: 'node-1', control: { maxRounds: 9 }, nodes: [{ id: 'node-1', profile: '', label: t('defaultNodeLabel', { n: 1 }) }], edges: [{ from: 'node-1', to: '$end', on: 'success' }] }
    }

    function Page() {
      const [i18nReady, setI18nReady] = React.useState(false)
      const [tab, setTab] = React.useState('templates')
      const [list, setList] = React.useState(null)
      const [editId, setEditId] = React.useState(null) // 编辑层中的模板 id
      const [wf, setWf] = React.useState(null) // 编辑层中的工作流草稿
      const [dirty, setDirty] = React.useState(false)
      const [saving, setSaving] = React.useState(false)
      const [msg, setMsg] = React.useState(null)
      const [modelCatalog, setModelCatalog] = React.useState(null)
      const providers = modelCatalog?.providers || []
      const [roles, setRoles] = React.useState([])
      const [confirmDiscardOpen, setConfirmDiscardOpen] = React.useState(false)
      // 未保存三选一（§7.11）：由 Page 触发的「保存并返回」需要回调到编辑器内的保存流程
      const editorSaveRef = React.useRef(null)
      // 流程库筛选（V-1：关闭工作区后回到原列表、筛选与滚动位置）
      const [tplFilter, setTplFilter] = React.useState('')
      // V-2：流程库子页签 全部 / 内置 / 我的（默认全部）
      const [libFilter, setLibFilter] = React.useState('all')
      // V-3：运行页签上的待处理计数。待处理项并入运行列表后，这个计数是「不丢失」的兜底
      // 可见性——列表页未挂载时自己取一次摘要，进入运行页后由 Dashboard 的轮询结果接管。
      const [attention, setAttention] = React.useState(0)
      React.useEffect(() => {
        host.call('vwf.runs.list')
          .then((r) => setAttention(attentionTaskCount((r && r.runs) || [])))
          .catch(() => {})
      }, [])
      const editorDialogRef = React.useRef(null)
      const editorOpen = !!wf

      // issue-54：用原生 top-layer dialog 承载编辑器，避免皮肤布局中的
      // transform / overflow 等祖先样式把 position:fixed 元素限制在设置页内部。
      useDialogOpen(editorDialogRef, editorOpen, { attrFallback: true })

      const refresh = React.useCallback(() => host.call('vwf.workflows.list').then((l) => setList(l || [])).catch(() => setList([])), [])
      // ── LOC-014 模型覆盖（最小入口）：内置模板按节点 / $default 覆盖 Provider/Model ──
      // 完整交互归 LOC-016；本对话框按"允许重做"实现，仅求可用与语义正确。
      const [ovId, setOvId] = React.useState(null)
      const [ovW, setOvW] = React.useState(null)
      const [ovDraft, setOvDraft] = React.useState({})
      const [ovBusy, setOvBusy] = React.useState(false)
      const [ovSaved, setOvSaved] = React.useState('{}')
      const [ovConfirm, setOvConfirm] = React.useState(null)
      const ovDialogRef = React.useRef(null)
      // 未保存判定的归一化：仅保留 provider/model 均非空的行（与保存口径一致）
      const ovNorm = (d) => JSON.stringify(Object.keys(d || {}).sort().reduce((a, k) => {
        const v = d[k]
        const provider = String((v && v.provider) || '').trim()
        const model = String((v && v.model) || '').trim()
        const reasoningEffort = String((v && v.reasoningEffort) || '').trim()
        if (provider && model) a[k] = reasoningEffort ? { provider, model, reasoningEffort } : { provider, model }
        return a
      }, {}))
      useDialogOpen(ovDialogRef, ovId, { attrFallback: true, allowNoRef: true })
      const openOv = (w) => {
        if (!w || !w.builtin) return
        host.call('vwf.workflows.modelOverride.get', { id: w.id }).then((r) => {
          const saved = (r && r.ok && r.overrides) || {}
          const draft = {}
          const keepModel = (row) => {
            const next = { provider: row.provider, model: row.model }
            if (typeof row.reasoningEffort === 'string' && row.reasoningEffort.trim()) next.reasoningEffort = row.reasoningEffort
            return next
          }
          if (saved['$default']) draft['$default'] = keepModel(saved['$default'])
          for (const n of ((w.dsl && w.dsl.nodes) || [])) if (!n.mechanical && saved[n.id]) draft[n.id] = keepModel(saved[n.id])
          setOvW(w); setOvDraft(draft); setOvSaved(ovNorm(ovResolvedOf(w, draft))); setOvConfirm(null); setOvId(w.id)
        }).catch((e) => setMsg(t('modelOverrideLoadFailed') + String(e)))
      }
      const closeOv = () => { setOvConfirm(null); setOvId(null); setOvW(null); setOvDraft({}); setOvSaved('{}') }
      const requestCloseOv = () => {
        // 未保存退出 → 与编辑器同款确认弹窗（UAT 反馈 #4）
        if (ovNorm(ovDraft) !== ovSaved) { setOvConfirm('close'); return }
        closeOv()
      }
      const ovSet = (k, field, v) => setOvDraft((d) => ({ ...d, [k]: { ...(d[k] || {}), [field]: v } }))
      const ovSetProvider = (k, v) => setOvDraft((d) => ({ ...d, [k]: { ...(d[k] || {}), provider: v, model: '', reasoningEffort: '' } }))
      const ovSetModel = (k, v) => setOvDraft((d) => {
        const row = d[k] || {}
        const keep = effortsFor(providers, row.provider, v).some((e) => e.id === row.reasoningEffort)
        return { ...d, [k]: { ...row, model: v, reasoningEffort: keep ? row.reasoningEffort : '' } }
      })
      // 「还原本节点默认」（FEAT-101 V-7，原型 reset-node-model）＝删掉该节点的草稿项。
      // 不能写成「两列同时留空」：留空列的口径是「沿用该行当前默认」，节点有预设时会被
      // 解析回预设值，于是行仍算覆盖、保存反而把预设固化成了显式覆盖（还原不生效）。
      const ovClearRow = (k) => setOvDraft((d) => { const next = { ...d }; delete next[k]; return next })
      const reloadOvView = () => {
        // 清除后留在覆盖窗口（UAT 反馈 #5）：刷新清单并就地更新当前查看的模板数据
        return host.call('vwf.workflows.list').then((l) => {
          setList(l || [])
          const w = (l || []).find(x => x.id === ovId)
          if (w) setOvW(w)
        }).catch(() => {})
      }
      // 解析草稿为最终覆盖（留空列 = 沿用该行当前默认，UAT 反馈：只切 model 不动 provider）
      const ovResolvedOf = (w, draft) => {
        const models = (w && w.dsl && w.dsl.bindings && w.dsl.bindings.models && typeof w.dsl.bindings.models === 'object') ? w.dsl.bindings.models : {}
        const def = (draft || {})['$default'] || null
        const out = {}
        for (const k of Object.keys(draft || {})) {
          if (k !== '$default') {
            const n = (w && w.dsl && w.dsl.nodes || []).find((x) => x && x.id === k)
            if (n && n.mechanical) continue
          }
          const d = (draft || {})[k]
          if (!d) continue
          const n = (w && w.dsl && w.dsl.nodes || []).find((x) => x && x.id === k)
          // 有效绑定与运行时 composeModelBindings 同构：显式节点覆盖优先，$default 兜底。
          const tplEff = k === '$default' ? null : (n && (n.model && (n.model.provider || n.model.model)) ? n.model : (models[k] || null))
          const eff = k === '$default' ? null : (def ? { provider: def.provider, model: def.model } : tplEff)
          const provider = String(d.provider || '').trim() || (eff ? String(eff.provider || '') : '')
          const listed = provider ? modelEntries(providers, provider).map((m) => m.id) : []
          const picked = String(d.model || '').trim()
          const inherited = eff ? String(eff.model || '') : ''
          // 与 ovRows 的占位/等级选择同一规则：预设模型在新供应商目录中时沿用，
          // 不在（或显式重选）时以草稿为准；目录缺失（回退文本输入）不拦截。
          const model = picked || ((listed.length ? listed.includes(inherited) : true) ? inherited : '')
          const reasoningEffort = String(d.reasoningEffort || '').trim()
          if (provider && model) out[k] = reasoningEffort ? { provider, model, reasoningEffort } : { provider, model }
        }
        return out
      }
      const ovResolved = ovResolvedOf(ovW, ovDraft)
      const ovNeedsModel = Object.keys(ovDraft).some(id => id !== '$default' && ovDraft[id].provider && !ovResolved[id])
      const saveOv = () => {
        if (!ovId || ovBusy || ovNeedsModel) return
        const overrides = ovResolved
        if (!Object.keys(overrides).length) {
          // 各节点都已还原成默认、模板上却还留着已保存覆盖：保存即清空该模板的覆盖，
          // 走既有的 clear 通道（与「全部还原默认」同一路径，仍需一次确认）。
          if (ovSaved !== '{}') { setOvConfirm('clear'); return }
          setMsg(t('modelOverrideEmpty'))
          return
        }
        setOvBusy(true)
        host.call('vwf.workflows.modelOverride.save', { id: ovId, overrides }).then((r) => {
          setOvBusy(false)
          if (r && r.ok) { setOvSaved(ovNorm(overrides)); setMsg(t('modelOverrideSaved') + ovId); closeOv(); refresh() }
          else setMsg(t('modelOverrideFailed') + ((r && r.errors && r.errors[0] && r.errors[0].message) || ''))
        }).catch((e) => { setOvBusy(false); setMsg(t('modelOverrideFailed') + String(e)) })
      }
      const doClearOv = () => {
        if (!ovId || ovBusy) return
        setOvBusy(true)
        host.call('vwf.workflows.modelOverride.clear', { id: ovId }).then((r) => {
          setOvBusy(false)
          if (r && r.ok) {
            setOvDraft({}); setOvSaved('{}'); setOvConfirm(null)
            setMsg(t('modelOverrideCleared') + ovId)
            reloadOvView()
            refresh()
          }
          else { setOvConfirm(null); setMsg(t('modelOverrideFailed') + ((r && r.errors && r.errors[0] && r.errors[0].message) || '')) }
        }).catch((e) => { setOvBusy(false); setOvConfirm(null); setMsg(t('modelOverrideFailed') + String(e)) })
      }
      // 角色数据源独立抓手：角色库变更后立即刷新，让新建/编辑的角色马上进入节点选择器
      const refetchRoles = React.useCallback(() => {
        host.call('vwf.roles').then(r => { if (r && r.roles) setRoles(r.roles) }).catch(() => {})
      }, [])
      const [wfRev, setWfRev] = React.useState(0)
      const [rolesRev, setRolesRev] = React.useState(0)
      const catRevRef = React.useRef(null)
      // A3：轻量监听宿主模板/角色修订号（轮询 + 窗口聚焦 + 切页签），实时反映对话编排变更，绝不覆盖未保存草稿
      const syncCatalog = React.useCallback(() => {
        host.call('vwf.catalog.version').then((r) => {
          if (!r || typeof r.workflows !== 'number' || typeof r.roles !== 'number') return
          const prev = catRevRef.current
          catRevRef.current = { workflows: r.workflows, roles: r.roles }
          if (!prev) return
          if (r.workflows !== prev.workflows) { refresh(); setWfRev((n) => n + 1) }
          if (r.roles !== prev.roles) { refetchRoles(); setRolesRev((n) => n + 1) }
        }).catch(() => {})
      }, [refresh, refetchRoles])
      React.useEffect(() => {
        host.call('vwf.i18n', { locale: isEn() ? 'en' : 'zh' }).then((r) => {
          messages = (r && r.messages) || {}
          setI18nReady(true)
        }).catch(() => { messages = {}; setI18nReady(true) })
      }, [])
      React.useEffect(() => { refresh() }, [])
      React.useEffect(() => {
        host.call('vwf.models').then(setModelCatalog).catch(() => {})
        refetchRoles()
      }, [refetchRoles])
      React.useEffect(() => {
        syncCatalog()
        const stop = ctx.interval(syncCatalog, 3000)
        const onVis = () => { if (!document.hidden) syncCatalog() }
        window.addEventListener('focus', syncCatalog)
        document.addEventListener('visibilitychange', onVis)
        return () => { if (stop) stop(); window.removeEventListener('focus', syncCatalog); document.removeEventListener('visibilitychange', onVis) }
      }, [syncCatalog])
      React.useEffect(() => { if (tab === 'templates' || tab === 'roles') syncCatalog() }, [tab, syncCatalog])

      // Escape 分层关闭：未保存三选一在最上层时先关它，不把整个工作区一起带走
      React.useEffect(() => {
        if (!confirmDiscardOpen) return undefined
        const onKey = (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); setConfirmDiscardOpen(false) } }
        document.addEventListener('keydown', onKey, true)
        return () => document.removeEventListener('keydown', onKey, true)
      }, [confirmDiscardOpen])
      const openEditor = (id) => {
        const w = (list || []).find(x => x.id === id)
        if (!w) return
        setEditId(id)
        setWf(clone(w.dsl))
        setDirty(false)
      }
      const closeEditor = () => { setConfirmDiscardOpen(false); setEditId(null); setWf(null); setDirty(false) }
      const requestCloseEditor = () => {
        if (dirty) { setConfirmDiscardOpen(true); return }
        closeEditor()
      }
      const onNew = () => {
        const d = Skeleton()
        setEditId(null)
        setWf(d)
        setDirty(true)
      }
      const onRemove = (id) => {
        const w = (list || []).find(x => x.id === id)
        if (w && w.builtin) { setMsg(t('builtinReadonly')); return }
        if (!window.confirm(t('confirmDelete') + id + '？')) return
        host.call('vwf.workflows.remove', { id }).then((r) => {
          if (r && r.ok) { setMsg(t('deleted') + id); refresh() }
          else setMsg(t('deleteFailed') + ((r && r.errors && r.errors[0] && r.errors[0].message) || ''))
        }).catch((e) => setMsg(t('deleteFailed') + String(e)))
      }
      const onSaved = (id) => {
        setSaving(false)
        setDirty(false)
        setMsg(t('saved') + id)
        closeEditor()
        refresh()
      }
      const [probing, setProbing] = React.useState(false)
      // #74 探针结论 → 用户文案（host 侧已做错误清洗，此处只做呈现映射）
      const probeStatusText = (r) => {
        const map = {
          available: t('probeStatusAvailable'), auth_failed: t('probeStatusAuthFailed'), quota: t('probeStatusQuota'),
          rate_limit: t('probeStatusRateLimit'), model_unavailable: t('probeStatusModelUnavailable'), permission_denied: t('probeStatusPermissionDenied'),
          provider_unreachable: t('probeStatusUnreachable'), timeout: t('probeStatusTimeout'), provider_error: t('probeStatusOther'),
          provider_not_configured: t('probeStatusProviderNotConfigured'), model_not_configured: t('probeStatusModelNotConfigured'),
          isolation_unsupported: t('probeStatusIsolationUnsupported'),
          probe_internal_error: t('probeStatusInternalError'),
          probe_degraded: t('probeStatusDegraded'), unknown: t('probeStatusUnknown'),
        }
        return map[r.status] || r.status || t('probeStatusUnknown')
      }
      const onOneClickCheck = (force) => {
        if (!wf || probing) return
        setProbing(true)
        host.call('vwf.probe', { dsl: wf, force: force === true }).then((r) => {
          if (!r) { setMsg(t('oneClickCheckFailed')); return }
          if (r.stage === 'static' && !r.ok) {
            const first = (r.errors && r.errors[0] && r.errors[0].message) || t('oneClickCheckFailed')
            setMsg(t('oneClickCheckStaticFail', { detail: first }))
            return
          }
          if (r.pending || r.code === 'PROBE_NOT_IMPLEMENTED') {
            setMsg(t('oneClickCheckProbePending'))
            return
          }
          if (r.code === 'LLM_SERVICE_UNAVAILABLE') { setMsg(t('probeLlmUnavailable')); return }
          if (Array.isArray(r.results)) {
            if (!r.results.length) { setMsg(t('probeNoBindings')); return }
            setMsg(probeReport(r))
            return
          }
          if (r.ok) setMsg(t('oneClickCheckOk'))
          else setMsg(t('oneClickCheckFailed') + ((r.errors && r.errors[0] && r.errors[0].message) || ''))
        }).catch((e) => setMsg(t('oneClickCheckFailed') + String(e))).finally(() => setProbing(false))
      }
      // #74 UAT-02 反馈：探针结论按「节点序号」逐节点呈现，三级层级用视觉区分（不写 markdown 标记）：
      //   一级 = 整体结论；二级 = 一级节点（单列序号 0/1/2…）；三级 = 二级节点（同列并行 1.1/1.2…，如有）。
      // 序号直接复用画布的两级序号（layoutGraph().seqLabels），与节点卡片角标一一对应。
      // 图标：✅ 可用 / ❌ 不可用（带 host 侧清洗过的原因）/ ⚠️ 未定论（探针降级、探针内部错误、
      // 未返回结论）/ ➖ 未指定模型（继承会话模型）。同一绑定被多个节点引用时逐节点展开。
      const probeReport = (r) => {
        const all = Array.isArray(r.results) ? r.results : []
        const byNode = new Map()
        for (const x of all) for (const id of (x.nodes || [])) byNode.set(String(id), x)
        const nodes = (wf && Array.isArray(wf.nodes)) ? wf.nodes : []
        const blueprintModels = (wf && wf.bindings && wf.bindings.models) || null
        const modelOf = (n) => {
          if (n && n.model && (n.model.provider || n.model.model)) return n.model
          return (blueprintModels && blueprintModels[String(n && n.id)]) || null
        }
        // 画布两级序号：单列 "m"，同列并行 "m.1"/"m.2"；布局拿不到时退化为数组顺序
        let labels = {}
        try { labels = layoutGraph(wf || {}, []).seqLabels || {} } catch (e) { labels = {} }
        const seqOf = (n) => (labels[n.id] === undefined ? '' : String(labels[n.id]))
        const keyOf = (n) => {
          const parts = seqOf(n).split('.')
          const main = parts[0] === '' ? 1e6 : Number(parts[0])
          return [isFinite(main) ? main : 1e6, parts.length > 1 ? Number(parts[1]) || 0 : 0]
        }
        const ordered = nodes.slice().sort((a, b) => { const ka = keyOf(a); const kb = keyOf(b); return (ka[0] - kb[0]) || (ka[1] - kb[1]) })
        const rows = []
        const covered = new Set()
        let ok = 0
        let bad = 0
        let soft = 0
        let unbound = 0
        ordered.forEach((n) => {
          const seq = seqOf(n)
          // 二级节点（同列并行）进第三级缩进；一级节点（单列）进第二级
          const level = seq.indexOf('.') >= 0 ? 3 : 2
          const label = (seq ? seq + ' ' : '') + (n.label || n.id) + '（' + n.id + '）'
          if (n.mechanical) {
            rows.push({ level, tone: 'muted', text: '➖ ' + label + ' · ' + t('mechanicalNoModel') })
            return
          }
          const m = modelOf(n)
          const x = byNode.get(String(n.id)) || null
          if (!x) {
            if (!m) {
              unbound += 1
              rows.push({ level: level, tone: 'muted', text: '➖ ' + label + ' · ' + t('probeNodeInherit') })
              return
            }
            soft += 1
            rows.push({ level: level, tone: 'warn', text: '⚠️ ' + label + ' · ' + String(m.provider || 'default') + '/' + String(m.model || 'default') + ' · ' + t('probeNodeNotProbed') })
            return
          }
          covered.add(String(n.id))
          if (x.status === 'available') {
            ok += 1
            rows.push({ level: level, tone: 'ok', text: '✅ ' + label + ' · ' + x.provider + '/' + x.model + ' · ' + probeStatusText(x) + (x.cached ? t('probeCachedSuffix') : '') })
            return
          }
          const undecided = x.status === 'probe_degraded' || x.status === 'probe_internal_error'
          if (undecided) soft += 1
          else bad += 1
          rows.push({
            level: level, tone: undecided ? 'warn' : 'bad',
            text: (undecided ? '⚠️ ' : '❌ ') + label + ' · ' + x.provider + '/' + x.model + ' · ' + probeStatusText(x) +
              (x.message ? '：' + x.message : '') + (x.cached ? t('probeCachedSuffix') : ''),
          })
        })
        // 防御：结果里出现当前节点表未覆盖的绑定（DSL 与结果不同步）时也要如实呈现
        for (const x of all) {
          const rest = (x.nodes || []).filter((id) => !covered.has(String(id)) && !nodes.some((n) => String(n.id) === String(id)))
          if (!rest.length) continue
          if (x.status === 'available') ok += rest.length
          else if (x.status === 'probe_degraded' || x.status === 'probe_internal_error') soft += rest.length
          else bad += rest.length
          rows.push({
            level: 2, tone: x.status === 'available' ? 'ok' : 'bad',
            text: (x.status === 'available' ? '✅ ' : '❌ ') + x.provider + '/' + x.model + ' · ' + probeStatusText(x) +
              (x.message ? '：' + x.message : '') + t('probeBindingNodes', { nodes: rest.join('、') }),
          })
        }
        const total = ok + bad + soft + unbound
        const notes = []
        if (soft) notes.push(t('probeNoteSoft', { n: soft }))
        if (unbound) notes.push(t('probeNoteUnbound', { n: unbound }))
        const head = (bad === 0 ? '✅ ' + t('probeReportOk', { ok: ok, total: total }) : '❌ ' + t('probeReportFail', { total: total, bad: bad })) +
          (notes.length ? t('probeReportNotes', { notes: notes.join('，') }) : '')
        return { lines: [{ level: 1, tone: bad === 0 ? 'ok' : 'bad', text: head }].concat(rows) }
      }

      const editingBuiltin = !!(list || []).find(x => x.id === editId && x.builtin)
      // 流程库筛选：先按子页签（全部 / 内置 / 我的）收范围，再按名称 / ID / 摘要匹配，两者叠加
      const mineCount = (list || []).filter(w => !w.builtin).length
      const builtinCount = (list || []).length - mineCount
      const scopedList = libFilter === 'all' ? (list || []) : (list || []).filter(w => (libFilter === 'builtin') === !!w.builtin)
      const tplFilterNorm = tplFilter.trim().toLowerCase()
      const filteredList = !tplFilterNorm ? scopedList : scopedList.filter(w => {
        const hay = [w.name, w.id, w.description].map(x => String(x == null ? '' : x).toLowerCase()).join(' ')
        return hay.indexOf(tplFilterNorm) >= 0
      })
      // LOC-014 覆盖对话框行；FEAT-101 V-7：呈现与交互对齐原型 modelRow——
      // 每节点一块：节点名 + 「默认 / 覆盖」徽标同行，下行给出该节点预设（默认供应商 / 模型），
      // 再并排「供应商 / 模型」两个带标签的下拉，最后是「还原本节点默认」。
      // 两列下拉的「沿用默认」各自带出本列实际值；旧路由只展示，不加入其他节点选项。
      const ovRows = () => {
        const models = (ovW && ovW.dsl && ovW.dsl.bindings && ovW.dsl.bindings.models && typeof ovW.dsl.bindings.models === 'object') ? ovW.dsl.bindings.models : {}
        const defRow = (ovDraft || {})['$default'] || null
        const provList = (providers || []).map(p => p.id)
        const modelsOfProv = (pid) => modelEntries(providers, pid).map((m) => m.id)
        const resolved = ovResolvedOf(ovW, ovDraft)
        return ((ovW && ovW.dsl && ovW.dsl.nodes) || []).filter(n => !n.mechanical).map((n) => {
          const tplEff = (n.model && (n.model.provider || n.model.model)) ? n.model : (models[n.id] || null)
          // $default 兜底在场时它就是该节点的有效绑定（与保存/运行时同构）
          const eff = defRow ? { provider: defRow.provider, model: defRow.model } : tplEff
          const d = (ovDraft || {})[n.id] || {}
          const isOver = !!resolved[n.id]
          const hasDefault = !!defRow
          // $default 兜底在场时，节点行不显式改 = 沿用 $default，仍按覆盖计（还原行即删除行、保存回到 $default）。
          const isOverRow = isOver || (hasDefault && Object.keys(d).length > 0)
          // 占位、等级选择与保存共用同一解析结果：模型列「沿用默认」显示的是有效值，
          // 等级按有效供应商/模型出选项；旧模型不在新供应商目录时有效模型为空，
          // 等级暂不可选，保存拦截并要求重选。
          const curProv = String(d.provider || '').trim() || (eff ? String(eff.provider || '') : '')
          const inherited = eff ? String(eff.model || '') : ''
          const curModel = String(d.model || '').trim() || (modelsOfProv(curProv).includes(inherited) ? inherited : '')
          const provKeep = t('modelOverrideKeepDefault') + '（' + (eff ? eff.provider : t('modelOverrideInherit')) + '）'
          const modelKeep = d.model || !curModel
            ? t('modelOverrideKeepDefault') + '（' + (eff ? eff.model : t('modelOverrideInherit')) + '）'
            : t('modelOverrideKeepDefault') + '（' + curModel + '）'
          const provCtl = provList.length
            ? h(VwfSelect, { className: 'vwf-select-fit', value: d.provider || '', options: [{ value: '', label: provKeep }].concat(modelChoices(provList, d.provider)), onChange: (v) => ovSetProvider(n.id, v) })
            : h('input', { className: monoInputClass, value: d.provider || '', placeholder: provKeep, onChange: (ev) => ovSetProvider(n.id, ev.target.value) })
          const modelCtl = provList.length
            ? h(VwfSelect, { className: 'vwf-select-fit', value: d.model || '', options: [{ value: '', label: modelKeep }].concat(modelChoices(modelsOfProv(curProv), d.model)), onChange: (v) => ovSetModel(n.id, v) })
            : h('input', { className: monoInputClass, value: d.model || '', placeholder: modelKeep, onChange: (ev) => ovSet(n.id, 'model', ev.target.value) })
          return h('div', { key: 'ov-row-' + n.id, className: 'vwf-model-row', 'data-vwf-model-node': n.id },
            h('div', { className: rowClass, style: { justifyContent: 'space-between', gap: 6 } },
              h('div', { className: 'vwf-list-name' }, (n.label || n.id) + '（' + n.id + '）'),
              isOverRow
                ? h('span', { className: badgeClass, style: { color: 'var(--vwf-info)' } }, t('modelOverrideBadge'))
                : h('span', { className: badgeClass }, t('modelOverrideDefaultBadge'))
            ),
            // 该节点预设即「默认」，覆盖后仍以此行为准（原型：默认：<供应商> / <模型>）
            h('div', { className: 'vwf-muted-sm vwf-mono' }, t('modelOverrideDefaultLine') + '：' + (eff ? eff.provider + ' / ' + eff.model : t('modelOverrideInherit'))),
            modelNotice(modelCatalog, curProv, curModel),
            h('div', { className: 'vwf-model-fields' },
              h(Field, { label: t('modelOverrideProvider') }, provCtl),
              h(Field, { label: t('modelOverrideModel') }, modelCtl),
              h(Field, { label: t('reasoningEffort'), help: t('reasoningEffortHelp') },
                h(ReasonSelect, { providers, provider: curProv, model: curModel, value: d.reasoningEffort || '', onChange: (v) => ovSet(n.id, 'reasoningEffort', v) })
              )
            ),
            h('div', { className: 'vwf-model-row-foot' },
              h('button', { className: smallButtonClass, disabled: ovBusy || !isOverRow, onClick: () => ovClearRow(n.id) }, t('modelOverrideResetRow'))
            )
          )
        })
      }
      // 结果条按行分级渲染：一级加粗放大、二级缩进、三级再缩进一层；✅/❌/⚠️/➖ 决定色调。
      // 纯文本消息（保存/删除回执等）按单级普通行渲染。
      const renderMsg = (m) => {
        const rows = (m && Array.isArray(m.lines)) ? m.lines : String(m == null ? '' : m).split('\n').map((line) => ({ text: line }))
        return h('div', { className: codeClass },
          rows.map((row, i) => {
            const text = String(row.text == null ? '' : row.text)
            const tone = row.tone || (text.indexOf('❌') >= 0 ? 'bad'
              : text.indexOf('⚠️') >= 0 ? 'warn'
                : text.indexOf('✅') >= 0 ? 'ok'
                  : text.indexOf('➖') >= 0 ? 'muted' : '')
            return h('div', { key: 'msg-line-' + i, className: 'vwf-msg-line l' + (row.level || 0) + (tone ? ' ' + tone : '') }, text)
          })
        )
      }
      if (!i18nReady) return mutedText(t('i18nLoading'))

      return h('div', { className: rootClass },
        // V-1：顶部导航为 流程库 / 运行 / 角色 三个页签；角色库有独立入口，
        // 不再嵌在模板编辑画布区域。运行页签常驻待处理计数（V-3，不随筛选与分页消失）。
        h('div', { className: 'vwf-tabs', role: 'tablist' },
          h('button', { className: 'vwf-tab' + (tab === 'templates' ? ' on' : ''), 'data-vwf-nav': 'templates', role: 'tab', 'aria-selected': tab === 'templates' ? 'true' : 'false', onClick: () => setTab('templates') }, t('templates')),
          h('button', { className: 'vwf-tab' + (tab === 'dashboard' ? ' on' : ''), 'data-vwf-nav': 'dashboard', role: 'tab', 'aria-selected': tab === 'dashboard' ? 'true' : 'false', onClick: () => setTab('dashboard') },
            t('dashboard'),
            attention ? h('span', { className: accentBadgeClass, 'aria-label': t('dashFilterAttention') + ' ' + attention }, String(attention)) : null
          ),
          h('button', { className: 'vwf-tab' + (tab === 'roles' ? ' on' : ''), 'data-vwf-nav': 'roles', role: 'tab', 'aria-selected': tab === 'roles' ? 'true' : 'false', onClick: () => setTab('roles') }, t('rolesTab'))
        ),
        tab === 'templates' ? h('div', { className: rootClass },
          h('div', { className: rowClass },
            h('button', { className: btnClass, onClick: onNew }, '＋ ' + t('newTemplate')),
            h('button', { className: btnClass, onClick: refresh }, t('refresh')),
            h('input', {
              className: inputClass, style: { width: 'min(220px, 100%)', marginLeft: 'auto' },
              value: tplFilter, placeholder: t('wbLibraryFilter'), 'aria-label': t('wbLibraryFilter'),
              onChange: (ev) => setTplFilter(ev.target.value),
            }),
            !providers.length ? mutedSpan(t('noModels')) : null
          ),
          // V-2：流程库子页签 全部 / 内置 / 我的（默认全部）；真按钮，键盘可达
          h('div', { className: rowClass, role: 'tablist', 'aria-label': t('templates') },
            [['all', t('libFilterAll'), (list || []).length],
              ['builtin', t('libFilterBuiltin'), builtinCount],
              ['mine', t('libFilterMine'), mineCount]].map(([key, label, n]) => h('button', {
                key: key,
                role: 'tab',
                'data-vwf-lib-filter': key,
                'aria-selected': libFilter === key ? 'true' : 'false',
                className: smallButtonClass + (libFilter === key ? ' primary' : ''),
                onClick: () => setLibFilter(key),
              }, label + ' ' + n))
          ),
          h('div', { className: 'vwf-list' },
            filteredList.map(w => h('div', { key: w.id, className: 'vwf-list-item' },
              h('div', { style: { minWidth: 0, flex: 1 } },
                h('div', { className: rowClass, style: { gap: 6 } },
                  h('span', { className: 'vwf-list-name' }, w.name || w.id),
                  h('span', { className: badgeClass }, w.id),
                  w.builtin ? h('span', { className: accentBadgeClass }, t('builtinBadge')) : null,
                  w.modelOverridden ? h('span', { className: badgeClass, style: { color: 'var(--vwf-info)' } }, t('modelOverrideBadge')) : null
                ),
                w.description ? h('div', { className: 'vwf-list-desc' }, w.description) : null
              ),
              // V-6：内置记录只有「查看流程 / 模型设置」，不提供删除（含置灰态）；
              // 自定义记录仍是「编辑 / 删除」，不回退。
              h('button', { className: smallButtonClass, onClick: () => openEditor(w.id) }, t(w.builtin ? 'viewFlow' : 'editTemplate')),
              w.builtin
                ? h('button', { className: smallButtonClass, onClick: () => openOv(w) }, t('modelOverride'))
                : h('button', { className: smDangerBtnClass, onClick: () => onRemove(w.id) }, t('deleteTemplate'))
            )),
            list && !list.length ? emptyDiv('—') : null,
            list && list.length && !filteredList.length ? emptyDiv(t('wbLibraryFilterEmpty')) : null
          )
        ) : null,
        tab === 'dashboard' ? h(Dashboard, { wf, onAttention: setAttention, syncRev: wfRev }) : null,
        tab === 'roles' ? h(RoleManager, { onChanged: refetchRoles, syncRev: rolesRev }) : null,
        msg ? renderMsg(msg) : null,
        wf ? h('dialog', bigDialogProps(editorDialogRef, t('title'), requestCloseEditor, closeEditor),
          h('div', { className: 'vwf-editor-head' },
            h('strong', null, (wf.name || wf.id) + ''),
            editId ? h('span', { className: badgeClass }, editId) : h('span', { className: accentBadgeClass }, t('newTemplate')),
            editingBuiltin ? h('span', { className: accentBadgeClass }, t('builtinBadge')) : null,
            dirty ? h('span', { className: badgeClass, style: { color: 'var(--vwf-warn)' } }, t('unsavedDraft')) : null,
            h('span', { className: spacerClass }),
            h('button', { className: smallButtonClass, onClick: requestCloseEditor }, t('close'))
          ),
          // 检测/探针结果同时显示在编辑器内：结果条若只渲染在外层主面板，
          // 会被全屏编辑器 dialog 完全遮挡（#74 UAT 反馈）
          msg ? h('div', { className: 'vwf-editor-msg' }, renderMsg(msg)) : null,
          h('div', { className: 'vwf-editor-body' },
            h(Editor, {
              key: editId || 'new',
               wf, modelCatalog, roles, saving, probing,
              currentId: editId,
              builtin: editingBuiltin,
              setWf: (next) => { setWf(next); setDirty(true) },
              onSaved: (id) => { onSaved(id); if (!editId) setEditId(id) },
              onOneClickCheck,
              onRolesChanged: refetchRoles,
              registerSave: (fn) => { editorSaveRef.current = fn },
            })
          ),
          confirmDiscardOpen ? h('div', { className: 'vwf-confirm-mask', onClick: () => setConfirmDiscardOpen(false) },
            h('div', { className: 'vwf-confirm', onClick: (ev) => ev.stopPropagation() },
              h('div', { className: 'vwf-confirm-title' }, t('wbUnsavedTitle')),
              h('div', { className: 'vwf-dialog-desc' }, t('wbUnsavedDesc')),
              h('div', { className: 'vwf-confirm-actions' },
                h('button', { className: btnClass, onClick: () => setConfirmDiscardOpen(false) }, t('wbUnsavedKeepEditing')),
                h('button', { className: dangerBtnClass, onClick: () => { setConfirmDiscardOpen(false); closeEditor() } }, t('wbUnsavedDiscard')),
                h('button', {
                  className: primaryBtnClass, disabled: saving,
                  onClick: () => {
                    setConfirmDiscardOpen(false)
                    // 校验失败时编辑器内会给出问题清单并留在原处，不静默丢弃输入
                    if (editorSaveRef.current) editorSaveRef.current()
                  },
                }, t('wbUnsavedSaveAndBack'))
              )
            )
          ) : null
        ) : null,
        ovId && ovW ? h('dialog', bigDialogProps(ovDialogRef, t('modelOverride'), requestCloseOv, closeOv, ' vwf-ov'),
          h('div', { className: 'vwf-editor-head' },
            h('strong', null, t('modelOverrideTitle') + ' · ' + (ovW.name || ovW.id)),
            h('span', { className: badgeClass }, ovW.id),
            h('span', { className: spacerClass }),
            h('button', { className: smallButtonClass, onClick: requestCloseOv }, t('close'))
          ),
          h('div', { className: 'vwf-override-body' },
            mutedDiv(t('modelOverrideHelp'), { marginBottom: 8 }),
            h('div', { className: 'vwf-list' }, ovRows())
          ),
          // 原型对话框底栏：全部还原默认 / 取消 / 保存节点设置。
          // 「全部还原默认」保持既有二次确认（破坏性动作不静默执行），清空走同一 clear RPC。
          h('div', { className: rowClass, style: { justifyContent: 'flex-end', gap: 8, padding: '8px 0' } },
            h('button', { className: smallButtonClass, disabled: ovBusy, onClick: () => setOvConfirm('clear') }, t('modelOverrideClear')),
            h('button', { className: smallButtonClass, disabled: ovBusy, onClick: requestCloseOv }, t('cancelAction')),
            h('button', { className: smPrimaryBtnClass, disabled: ovBusy || ovNeedsModel, onClick: saveOv }, t('modelOverrideSave'))
          ),
          ovConfirm ? h('div', { className: 'vwf-confirm-mask', onClick: () => setOvConfirm(null) },
            h('div', { className: 'vwf-confirm', onClick: (ev) => ev.stopPropagation() },
              h('div', { className: 'vwf-confirm-title' }, ovConfirm === 'close' ? t('modelOverrideConfirmDiscard') : t('modelOverrideConfirmClear')),
              h('div', { className: 'vwf-confirm-actions' },
                h('button', { className: btnClass, onClick: () => setOvConfirm(null) }, t('discardCancel')),
                ovConfirm === 'close'
                  ? h('button', { className: dangerBtnClass, onClick: () => { setOvConfirm(null); closeOv() } }, t('discardConfirm'))
                  : h('button', { className: dangerBtnClass, disabled: ovBusy, onClick: doClearOv }, t('modelOverrideClear'))
              )
            )
          ) : null
        ) : null
      )
    }

    const conversationStatus = (status) => ({
      ready: 'conversationPending', pending: 'conversationPending', running: 'conversationRunning',
      completed: 'conversationCompleted', failed: 'conversationFailed', interrupted: 'conversationInterrupted',
      waiting_human: 'conversationWaitingHuman', blocked: 'conversationBlocked', paused: 'conversationPaused',
      stopped: 'conversationStopped', returned: 'conversationReturned',
    })[status] || 'conversationUnknown'

    function ConversationWorkflows({ sessionId, dismissOverlay }) {
      const [snapshot, setSnapshot] = React.useState(null)
      const [unavailable, setUnavailable] = React.useState(false)
      const [activeRecord, setActiveRecord] = React.useState(null)
      const [dictionary, setDictionary] = React.useState(null)
      React.useEffect(() => {
        let disposed = false
        const load = () => host.call('vwf.i18n', { locale: isEn() ? 'en' : 'zh' })
          .then((r) => { if (!disposed) setDictionary(r?.messages || null) }).catch(() => {})
        load()
        const unsubscribe = localeService?.subscribe?.(load)
        return () => { disposed = true; unsubscribe?.() }
      }, [])
      React.useEffect(() => {
        if (!sessionId) return undefined
        let disposed = false
        let inFlight = false
        const refresh = async () => {
          if (inFlight || disposed) return
          inFlight = true
          try {
            const data = await host.call('vwf.conversation.runs', { sessionId })
            if (!Array.isArray(data?.runs)) throw new Error('Workflow progress unavailable')
            if (!disposed) { setSnapshot(data); setUnavailable(false) }
          } catch { if (!disposed) setUnavailable(true) }
          finally { inFlight = false }
        }
        refresh()
        const stop = ctx.interval(refresh, 3000)
        return () => { disposed = true; stop?.() }
      }, [sessionId])
      if (!snapshot || (!snapshot.runs.length && !snapshot.parentSessionId)) return null
      const text = (key, values) => {
        let result = dictionary?.[key] || t(key)
        for (const name of Object.keys(values || {})) result = result.replace('{' + name + '}', () => String(values[name]))
        return result
      }
      let ui
      try { ui = ctx.get('uiWorkspace') } catch { /* 旧宿主无原生导航接口 */ }
      const canNavigate = typeof ui?.openSession === 'function'
      const open = (target) => { ui.openSession(target); dismissOverlay?.() }
      const state = (value) => {
        const status = String(value || '').toLowerCase()
        return h('span', { className: 'vwf-session-status', 'data-state': status }, text(conversationStatus(status)))
      }
      const attemptRow = (attempt, id, title) => {
        const target = attempt.target
        if (target?.kind === 'session' && canNavigate && target.sessionId && target.sessionId !== sessionId) {
          const address = target.parentSessionId
            ? { childSessionId: target.sessionId, parentSessionId: target.parentSessionId, mode: target.mode || 'unknown' }
            : target.sessionId
          return h('button', { type: 'button', className: smallButtonClass, onClick: () => open(address),
            'aria-label': text('conversationOpenNode', { node: title }) }, text('conversationOpenAction'), ' ↗')
        }
        if (target?.kind === 'record') {
          const selected = activeRecord === id
          return h(React.Fragment, null,
            h('button', { type: 'button', className: smallButtonClass, onClick: () => setActiveRecord(selected ? null : id),
              'aria-expanded': selected, 'aria-label': text('conversationNodeRecord', { node: title }) }, text('conversationRecordAction'), ' ›'),
            selected ? h('div', { className: 'vwf-session-record' },
              h('strong', null, text(target.recordKind === 'isolated' ? 'conversationReadOnly' : 'conversationReadOnlySummary')), '\n', state(attempt.status), '\n',
              typeof attempt.detail === 'string' && attempt.detail ? attempt.detail : text('conversationNoSummary')) : null)
        }
        // 没有可核实入口或记录时不渲染占位行：节点状态行已表达不可跳转。
        return null
      }
      const renderNode = (run, node) => {
        const attempts = node.attempts
        const row = (attempt, title) => attemptRow(attempt, JSON.stringify([run.id, node.id, attempt.id]), title)
        const line = (title, status) => h('div', { className: 'vwf-session-line' }, h('span', { className: 'vwf-session-node-name' }, title), state(status))
        return h('li', { className: 'vwf-session-node', key: node.id },
          line(node.label, node.status),
          attempts.length === 1 ? row(attempts[0], node.label) : null,
          attempts.length > 1 ? h('details', null,
            h('summary', null, text('conversationAttempts', { n: attempts.length })),
            h('ol', null, attempts.map((attempt, i) => {
              const title = (attempt.label || node.label) + ' · ' + (i + 1)
              return h('li', { key: attempt.id }, line(title, attempt.status), row(attempt, title))
            }))) : null)
      }
      return h('div', { className: 'vwf-session-progress', 'aria-label': text('conversationWorkflow') },
        snapshot.parentSessionId && canNavigate ? h('button', { type: 'button', className: smallButtonClass,
          onClick: () => open(snapshot.parentSessionId) }, '← ', text('conversationMain')) : null,
        unavailable ? h('p', { role: 'status', className: mutedSmClass }, text('conversationProgressUnavailable')) : null,
        snapshot.runs.map((run, index) => h('details', { className: 'vwf-session-run', open: index === 0 || run.status === 'RUNNING', key: run.id },
          h('summary', null, h('span', { className: 'vwf-session-line' },
            h('span', { className: 'vwf-session-node-name' }, h('strong', null, run.title), run.taskId ? h('small', null, ' · ', run.taskId) : null), state(run.status))),
          h('ol', null, run.nodes.map((node) => renderNode(run, node))))))
    }

    slots.inject('conversation.session.panel.section', () => slots.register(
      { name: 'conversation.session.panel.section', id: 'vwf-conversation-progress', order: 30,
        label: () => t('conversationWorkflow') === 'conversationWorkflow' ? (isEn() ? 'Workflow progress' : '工作流进度') : t('conversationWorkflow') },
      (props) => props.sessionId ? h(ConversationWorkflows, { key: props.sessionId, sessionId: props.sessionId, dismissOverlay: props.dismissOverlay }) : null
    ))
    slots.inject('settings.section', () => slots.register(
      { name: 'settings.section', id: 'workflow-visual', order: 25, label: '工作流' },
      () => h(Page, null)
    ))
  },
}

// 注：本函数刻意定义在 return 之后 —— #175 起 build-bundle.mjs 要求压缩后的动态闭包体
// 必须以 return{ 开头（顶层不得出现任何前置语句）。函数声明会被提升，因此 return 中的
// buildSchemaTemplate 属性导出与 apply 内的调用均不受影响。

// ── 成功表达式解析正则（单一来源，防止与内核字面漂移）────────────────────────
// client.js 是浏览器动态闭包，无法 import scripts/validate-core.cjs，故此处保留一份
// 字面量；由 tests/schema-template.test.mjs 断言其 source 与内核 COND_RE 完全一致
// （防漂移门禁）。buildSchemaTemplate 一律经本函数取用，避免同一正则散落多处。
function conditionRegex() {
  return /^\$\.([A-Za-z0-9_.]+)\s*(==|!=)\s*(true|false|null|"([^"]*)"|-?\d+(\.\d+)?)$/
}

// ── 图语义副本（LOC-005 parity 门禁导出）：从 apply() 提升至闭包顶层 ─────────
// 与校验内核 scripts/validate-core.cjs 同名函数同构；字面漂移由
// tests/graph-semantics-parity.test.mjs 以内核权威侧同输入对拍锁定。
// 提升到顶层的唯一原因是可测试性（顶层导出），函数体逐字未动，行为不变。
function hasOutcomeField(e) {
  return !!(e && e.outcome !== undefined && e.outcome !== null && e.outcome !== '')
}
function isStructuralEdge(e) {
  return !!(e && (e.on === 'success' || hasOutcomeField(e)))
}
// 与校验内核同构：countRound 声明 / 自环 = 回退边，不参与入口入边与主链分层。
function isRollbackEdge(e) {
  if (!isStructuralEdge(e)) return false
  if (e.from === e.to) return true
  return e.countRound !== undefined
}
function deriveEntryCandidates(dsl) {
  // END_NODE / HUMAN_DECISION_ID 字面量内联：与 apply() 内同名常量一致，
  // 提升顶层后保持闭包「以 return{ 开头」形态，不引入 TDZ 引用。
  const ids = new Set((dsl.nodes || []).map(n => n && n.id).filter(Boolean))
  const incoming = new Set()
  ;(dsl.edges || []).forEach(e => {
    if (!isStructuralEdge(e) || isRollbackEdge(e)) return
    if (!e.to || e.to === '$end' || e.to === '$human-decision' || !ids.has(e.to)) return
    if (!(ids.has(e.from) || e.from === '$human-decision')) return
    incoming.add(e.to)
  })
  return (dsl.nodes || []).map(n => n && n.id).filter(id => Boolean(id) && !incoming.has(id))
}
// 编辑器 JSON tab 同时接受蓝图落盘格式（displayName / bindings.models）与 DSL。
// 投影规则必须与 scripts/validate-core.cjs 的 projectToVwf 对齐——勿在此分叉。
function ingestEditorJson(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.nodes) || !Array.isArray(raw.edges)) return raw
  const models = (raw.bindings && raw.bindings.models && typeof raw.bindings.models === 'object')
    ? raw.bindings.models : {}
  const hasBindings = Object.keys(models).length > 0
  const displayName = typeof raw.displayName === 'string' ? raw.displayName : (raw.name || raw.id || '')
  const nodes = raw.nodes.map((n) => {
    if (!n || typeof n !== 'object') return n
    if (n.mechanical) {
      if (!Object.hasOwn(n, 'model')) return n
      const { model: _deprecated, ...step } = n
      return step
    }
    if (n.model || !models[n.id]) return n
    return { ...n, model: models[n.id] }
  })
  if (typeof raw.displayName !== 'string' && !hasBindings) return nodes.some((n, i) => n !== raw.nodes[i]) ? { ...raw, nodes } : raw
  const next = {
    id: raw.id,
    name: displayName,
    description: raw.description || '',
    entry: raw.entry,
    control: raw.control || { maxRounds: 9 },
    nodes,
    edges: raw.edges.map((e) => e),
  }
  if (raw.onMaxRounds !== undefined) next.onMaxRounds = raw.onMaxRounds
  // 异源档位三态（LOC-021）：旧布尔 true → weak、false → off；字符串原样透传；
  // 与 scripts/projection-core.cjs heteroModeForEdit 保持同一口径——勿在此分叉。
  if (raw.heteroCheck !== undefined && raw.heteroCheck !== null) {
    next.heteroCheck = raw.heteroCheck === true ? 'weak' : (raw.heteroCheck === false ? 'off' : raw.heteroCheck)
  }
  if (raw.bundleRoles) next.bundleRoles = true
  if (raw.humanDecision !== undefined) next.humanDecision = raw.humanDecision
  return next
}

// ── 角色来源与显示摘要（FEAT-86 收口）────────────────────────────────────────
// 来源按 `builtin` 布尔字段判定（规格 §9：不得通过角色名猜来源）；缺字段时按
// 布尔语义映射为自定义，与角色列表分区、节点角色选择器分组共用同一判定。
function roleOriginOf(role) {
  const builtin = !!(role && role.builtin)
  return { key: builtin ? 'builtin' : 'custom', builtin: builtin }
}

// 列表摘要（显示层）：显式 summary 优先；缺失时从职责 content 生成一段可读文本，
// 仅用于展示，不写回、不覆盖角色原文（规格 §9「摘要不写回原文」）。生成前先摘掉
// 「一句话简介」前置块（roleBodyOf）——否则载荷没带 summary 时会拿块里的键当正文。
// 截断按字符计数（Array.from 切分，不切断代理对）；两行显示上限由 CSS line-clamp 收敛，
// 连续长串靠 overflow-wrap:anywhere 换行，不产生横向溢出。
function roleSummaryOf(role, maxChars) {
  const limit = typeof maxChars === 'number' && maxChars > 0 ? maxChars : 120
  const explicit = role && typeof role.summary === 'string' ? role.summary.trim() : ''
  if (explicit) return explicit
  const raw = roleBodyOf(role && typeof role.content === 'string' ? role.content : '')
  const text = raw
    .replace(/```[\s\S]*?```/g, ' ')        // 代码块不参与摘要
    .replace(/^[ \t]{0,3}#{1,6}[ \t]*/gm, '') // 标题符号
    .replace(/^[ \t]{0,3}[-*+][ \t]+/gm, '')  // 列表符号
    .replace(/^[ \t]{0,3}>[ \t]?/gm, '')      // 引用符号
    .replace(/[ \t\r\n]+/g, ' ')
    .trim()
  if (!text) return ''
  const chars = Array.from(text)
  return chars.length > limit ? chars.slice(0, limit).join('') + '…' : text
}

// 一句话简介（选填，FEAT-102 V-2）：角色文件顶部的前置块只承载显式简介，职责正文原样
// 保留在块之后。与内核 scripts/role-library.cjs 的 explicitSummary 是同一约定：没有该块
// 时按职责生成摘要（留空语义）。职责原文不被改写——保存时只增删这个块。
function roleSummaryFieldOf(role) {
  const c = role && typeof role.content === 'string' ? role.content : ''
  if (c.slice(0, 3) !== '---') return ''
  const end = c.indexOf('\n---', 3)
  if (end < 0) return ''
  const m = /(?:^|\n)[ \t]*summary[ \t]*:[ \t]*([^\n]*)/.exec(c.slice(3, end))
  return m ? m[1].trim() : ''
}
function roleBodyOf(content) {
  const c = typeof content === 'string' ? content : ''
  if (c.slice(0, 3) !== '---') return c
  const end = c.indexOf('\n---', 3)
  if (end < 0) return c
  const nl = c.indexOf('\n', end + 1)
  return (nl < 0 ? '' : c.slice(nl + 1)).replace(/^\n+/, '')
}
function withRoleSummary(summary, body) {
  const s = String(summary == null ? '' : summary).trim()
  const b = String(body == null ? '' : body)
  return s ? '---\nsummary: ' + s + '\n---\n\n' + b : b
}

// ── 基础 Schema 模板生成（独立纯函数，供 beautifySchema 空字段分支与单测复用）──
// 输入：{ kind: 'worker'|'fanout', successCondition?: string, verifyBranch?: boolean }
// 输出：标准 JSON Schema 对象（type/properties/required）。类型推导与多级路径展开
// 规则见 docs/design/output-schema-beautify-autofill-requirements.md；成功表达式
// 解析正则与 scripts/validate-core.cjs 的 COND_RE 保持一致（==/!= 字面量比较）。
function buildSchemaTemplate(input) {
  const opts = input || {}
  const kind = opts.kind === 'fanout' ? 'fanout' : 'worker'
  const schema = { type: 'object', properties: {}, required: [] }

  if (kind === 'worker') {
    const cond = typeof opts.successCondition === 'string' ? opts.successCondition.trim() : ''
    const m = conditionRegex().exec(cond)
    if (m) {
      // 按比较值推导叶子字段类型：==true/false→boolean、=="字符串"→string、
      // ==数字→number、推导不出（null 等）→string 兜底
      const token = m[3]
      const valueType = token === 'true' || token === 'false' ? 'boolean'
        : (token.length >= 2 && token.charCodeAt(0) === 34) ? 'string'
          : /^-?\d+(\.\d+)?$/.test(token) ? 'number'
            : 'string'
      // 多级路径 $.a.b == x 按嵌套对象展开；每一级路径都在父对象中标记 required
      const segments = m[1].split('.')
      let cursor = schema
      for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i]
        cursor.required.push(seg)
        if (i === segments.length - 1) {
          cursor.properties[seg] = { type: valueType }
        } else {
          let next = cursor.properties[seg]
          if (!next || typeof next !== 'object' || next.type !== 'object') {
            next = { type: 'object', properties: {}, required: [] }
            cursor.properties[seg] = next
          }
          cursor = next
        }
      }
    }
    // 可信度闸门：required 必须含 verified_branch 与 verified_head
    if (opts.verifyBranch === true) {
      if (!schema.properties.verified_branch) schema.properties.verified_branch = { type: 'string' }
      if (!schema.properties.verified_head) schema.properties.verified_head = { type: 'string' }
      if (schema.required.indexOf('verified_branch') < 0) schema.required.push('verified_branch')
      if (schema.required.indexOf('verified_head') < 0) schema.required.push('verified_head')
    }
  }

  return schema
}

// ── 边类型模型（与 validate-core 边规则同构）────────────────────────────────
// 引擎边定义 = on ∈ { success, failure, technical } ∪ 业务 outcome 边（与节点
// output.outcomePath 配套，可带 countRound）。UI 类型语义：
//   'success'/'failure' → on 同名边（when 仅 success）；'technical' → 技术重试自环；
//   'outcome' → 业务 outcome 边（HD 的 result 边沿 result 字段展示/编辑）。
// 编辑中 outcome 置空串仍按 outcome 类型呈现（表单不跳变）；空值由保存校验拦截。
function edgeKind(e) {
  if (!e || typeof e !== 'object') return 'success'
  if (e.outcome != null || (e.result != null && e.result !== '')) return 'outcome'
  if (e.on === 'technical' || e.on === 'failure') return e.on
  return 'success'
}

// 类型切换的字段互斥清理，与内核校验一一对应：
//   outcome 与 on 互斥；when 仅 success；countRound 仅业务边；technical 禁 when/countRound。
// 返回新对象，不改入参。
function applyEdgeKind(e, k) {
  const n = { ...(e || {}) }
  if (k === 'outcome') {
    delete n.on
    delete n.when
    if (!n.countRound) delete n.countRound
    if (n.outcome === undefined && n.result === undefined) n.outcome = ''
  } else {
    delete n.outcome
    delete n.result
    delete n.countRound
    n.on = k === 'technical' || k === 'failure' ? k : 'success'
    if (n.on !== 'success') delete n.when
  }
  return n
}

// 画布短标签：业务边显示 outcome 名（HD result 边同），其余按类型取文案。
// labels = { success, failure, technical }，由调用方传入 i18n 文案。
function edgeLabelText(e, l) {
  l = l || {}
  const v = e.outcome != null && e.outcome !== '' ? e.outcome : e.result != null && e.result !== '' ? e.result : null
  if (v != null) return String(v)
  if (e.on === 'technical') return l.technical || 'technical'
  if (e.on === 'failure') return l.failure || 'failure'
  return l.success || 'success'
}

// ── 连接分类（FEAT-84 §9/V-5）────────────────────────────────────────────────
// 三类互斥，且与「返工轮次」分开表述 —— 不得合并成同一个「重试」：
//   retry（调用重试）：on=technical 的技术自环，系统自动重发同一步骤，不消耗返工轮次
//   loop （业务回环）：显式计入打回轮次（countRound），或指向执行序上更早的步骤
//   normal（普通业务路由）：单向前进的业务结果去向
// orderOf(nodeId) 返回该节点的执行序位（画布分层序号），未知返回 null。
function connectionClassOf(edge, orderOf) {
  if (!edge || typeof edge !== 'object') return 'normal'
  if (edge.on === 'technical') return 'retry'
  if (edge.countRound === true) return 'loop'
  const from = orderOf ? orderOf(edge.from) : null
  const to = orderOf ? orderOf(edge.to) : null
  if (from != null && to != null && to < from) return 'loop'
  return 'normal'
}

// ── 字段映射：schema 是取值真源；界面隐藏 $. 前缀，保留全部路径段 ──
function routingNameOf(path) {
  if (typeof path !== 'string') return ''
  return /^\$\.([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*)$/.exec(path.trim())?.[1] || ''
}
function normalizeRoutingName(input) {
  return routingNameOf('$.' + String(input == null ? '' : input).trim().replace(/^\$\./, ''))
}
function routingPathOf(name) { return name ? '$.' + name : '' }

function enumerableValues(prop) {
  if (!prop || typeof prop !== 'object') return null
  if (Array.isArray(prop.oneOf)) {
    const groups = prop.oneOf.map(enumerableValues)
    return groups.every(Boolean) ? groups.flat() : null
  }
  if (prop.const !== undefined) return [String(prop.const)]
  if (Array.isArray(prop.enum)) return prop.enum.map(String)
  return prop.type === 'boolean' ? ['true', 'false'] : null
}

function mappingContainer(schema) {
  if (Array.isArray(schema)) return mappingContainer(schema[0])
  return schema?.type === 'array' ? mappingContainer(schema.items) : schema
}

function mappingEmpty(schema) {
  return schema?.type === 'object' && schema.additionalProperties === false && schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties) &&
    !Object.keys(schema.properties).length && (schema.required === undefined || (Array.isArray(schema.required) && !schema.required.length)) &&
    Object.keys(schema).every(k => /^(type|title|description|\$comment|examples|default|\$schema|properties|required|additionalProperties)$/.test(k))
}

function mappingOwn(obj, key) { return Object.prototype.hasOwnProperty.call(obj || {}, key) }
// 同一对象层的组合约束若引用待删除字段，不能推断其意图；拒绝并由界面提示。
function mappingReferences(schema, key, branch) {
  if (Array.isArray(schema)) return schema.some(s => mappingReferences(s, key, true))
  if (!schema || typeof schema !== 'object') return false
  const has = value => value && typeof value === 'object' && mappingOwn(value, key)
  if ((branch && (mappingOwn(schema.properties, key) || (Array.isArray(schema.required) && schema.required.includes(key)))) || has(schema.const) || (Array.isArray(schema.enum) && schema.enum.some(has))) return true
  return ['allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else'].some(k => mappingReferences(schema[k], key, true))
}
function mappingDeletionSafe(schema, parts) {
  const container = mappingContainer(schema)
  if (!container || typeof container !== 'object') return true
  const [key, ...tail] = parts
  return !mappingReferences(container, key, false) && (!tail.length || mappingDeletionSafe(container.properties?.[key], tail))
}

function mappingLeaf(schema, name, writing) {
  if (!name) return null
  let cursor = schema
  for (const key of name.split('.')) {
    const container = mappingContainer(cursor)
    // 未显式声明的原型键不能作为路径容器或写入目标。
    if (writing && mappingOwn(Object.prototype, key) && !mappingOwn(container?.properties, key)) return false
    // 写入前检查所有已有父级，不能在 string 等标量里生成 properties。
    if (writing && cursor && (!container || (container.type && container.type !== 'object') || enumerableValues(container) || container.oneOf)) return false
    cursor = container?.properties?.[key]
  }
  return cursor || null
}

function routingCandidates(schema, completion) {
  const found = []
  function visit(s, prefix) {
    Object.entries(mappingContainer(s)?.properties || {}).forEach(([key, prop]) => {
      const name = prefix + key
      if (completion ? prop && (prop.type === 'string' || typeof prop.const === 'string') : enumerableValues(prop)) found.push(name)
      visit(prop, name + '.')
    })
  }
  visit(schema, '')
  return found
}

function routingValuesOf(node, field) {
  const out = node?.output || {}
  return enumerableValues(mappingLeaf(out.schema, routingNameOf(out[field || 'outcomePath']))) || []
}

// 只沿修改路径复制；删叶子时同步 required，仅递归清除没有独立业务约束的空容器。
function writeMappingLeaf(schema, parts, leaf) {
  if (Array.isArray(schema)) return [writeMappingLeaf(schema[0], parts, leaf), ...schema.slice(1)]
  const next = { ...(schema || { type: 'object' }) }
  if (next.type === 'array' && next.items) return { ...next, items: writeMappingLeaf(next.items, parts, leaf) }
  const [key, ...tail] = parts
  const props = next.properties = { ...next.properties }
  let child = tail.length ? writeMappingLeaf(props[key], tail, leaf) : leaf
  if (tail.length && leaf === undefined && mappingEmpty(child)) child = undefined
  if (child === undefined) delete props[key]
  else props[key] = child
  const required = Array.isArray(next.required) ? next.required : []
  if (leaf !== undefined) next.required = required.includes(key) ? required : required.concat(key)
  else if (child === undefined && Array.isArray(next.required)) next.required = required.filter(k => k !== key)
  return next
}

// field 区分两种映射；values 缺省时只选择/移动字段，已有 schema 逐字保留。
function applyRoutingWrite(node, name, values, field) {
  field = field || 'outcomePath'
  const out = node?.output || {}
  const prev = routingNameOf(out[field])
  const other = routingNameOf(out[field === 'outcomePath' ? 'completionPath' : 'outcomePath'])
  const target = mappingLeaf(out.schema, name, true)
  let leaf = target || mappingLeaf(out.schema, prev)
  // 无效修改整体拒绝：不先删旧叶子，也不把容器或其它标量收成 string。
  if (name && (target === false || prev.startsWith(name + '.') || (leaf && (Array.isArray(leaf) || leaf.type === 'object' || leaf.type === 'array' || leaf.properties || leaf.items || (values !== undefined && leaf.type !== 'string' && !enumerableValues(leaf)))))) return out
  const removeOld = prev && prev !== name && !(other && (other === prev || other.startsWith(prev + '.') || prev.startsWith(other + '.')))
  if (removeOld && !mappingDeletionSafe(out.schema, prev.split('.'))) return out
  let schema = out.schema
  if (name && values !== undefined) {
    const clean = values.map(v => String(v == null ? '' : v).trim()).filter(Boolean)
    leaf = { ...leaf, type: 'string' }
    delete leaf.const
    delete leaf.oneOf
    delete leaf.enum
    if (clean.length) leaf.enum = clean
  }
  if (name && leaf && (values !== undefined || !target)) schema = writeMappingLeaf(schema, name.split('.'), leaf)
  // 先写新叶以保留公共祖先的约束；另一映射仍引用旧字段时保留共用结果。
  if (removeOld) schema = writeMappingLeaf(schema, prev.split('.'), undefined)
  const next = { ...out }
  if (schema !== undefined) next.schema = schema
  if (field === 'completionPath' && !name) delete next[field]
  else next[field] = prev === name ? out[field] : routingPathOf(name)
  return next
}

/**
 * 边存在性（F3/F4）：对每个声明取值给出 { value, state, edgeIndexes }，
 * 并回出「用了未声明取值」的边。state ∈ ok | missing | duplicated。
 */
function routingEdgeStatus(dsl, nodeId) {
  const nodes = dsl?.nodes || []
  const edges = dsl?.edges || []
  const values = routingValuesOf(nodes.find((n) => n?.id === nodeId))
  const rows = values.map((v) => {
    const hits = []
    edges.forEach((e, i) => {
      if (e && e.from === nodeId && e.outcome != null && String(e.outcome) === v) hits.push(i)
    })
    return { value: v, edgeIndexes: hits, state: hits.length === 0 ? 'missing' : (hits.length > 1 ? 'duplicated' : 'ok') }
  })
  const undeclared = []
  edges.forEach((e, i) => {
    if (!e || e.from !== nodeId) return
    if (e.outcome == null || e.outcome === '') return
    const v = String(e.outcome)
    if (!values.includes(v)) undeclared.push({ edgeIndex: i, value: v, to: e.to })
  })
  return { values: rows, undeclared }
}

/**
 * #75 S-2b：内置 Outcome Preset 应用规划（纯函数，顶层导出供测试）。
 * 四态判定（优先级 BLOCKED > CONFIRM > DIRECT，完全一致为 NOOP）：
 * 候选结果一律经既有 applyRoutingWrite 生成，本函数只做判定与差异计算，
 * 不修改 node/preset/edges，不触发提交；labelsZh 仅用于展示不参与判定。
 * applicableNodes 只是内置来源说明，不作为自定义节点的应用白名单。
 */
function planOutcomePresetApplication(node, preset, edges, options) {
  const opts = options || {}
  const src = { presetId: preset?.id || '', applicableNodes: preset?.applicableNodes || [] }
  const result = (status, extra) => ({ applicable: status !== 'BLOCKED', status, conflicts: [], differences: [], warnings: [], candidate: null, source: src, ...extra })
  const blocked = (code, detail) => result('BLOCKED', { conflicts: [{ code, detail: detail || null }] })
  if (!preset || typeof preset !== 'object' || typeof preset.id !== 'string' || !preset.id
    || !routingNameOf(preset.outcomePath) || !Array.isArray(preset.values) || !preset.values.length
    || !preset.values.every((v) => typeof v === 'string' && v.trim() !== '')
    || new Set(preset.values).size !== preset.values.length) return blocked('INVALID_PRESET')
  if (opts.dirtyDraft) return blocked('DIRTY_DRAFT')
  if (opts.readOnly) return blocked('READ_ONLY_NODE')

  const name = routingNameOf(preset.outcomePath)
  const out = node?.output
  const curPath = typeof out?.outcomePath === 'string' ? out.outcomePath.trim() : null
  const curName = routingNameOf(curPath)
  const schema = out?.schema || null
  const props = schema?.properties || {}
  const edgeList = (Array.isArray(edges) ? edges : []).filter(e => e && e.from === node?.id && e.outcome != null && e.outcome !== '')
  const outcomeEdgeCount = v => edgeList.filter(e => String(e.outcome) === v).length

  // 预设只替换单层字段；多层自定义配置沿用原有保护，交由字段编辑器显式修改。
  if (curPath && (!curName || curName.includes('.'))) return blocked('NESTED_PATH_UNSAFE', { outcomePath: curPath })
  // 目标字段名已被非路由属性占用：不能仅凭同名获得覆盖权限
  if (curName !== name && props[name] !== undefined) return blocked('NON_ROUTING_FIELD_COLLISION', { field: name })
  // 既有业务边引用预设外取值：不得自动删边、改 outcome 或做近似映射
  const foreignEdges = []
  edgeList.forEach((e) => {
    if (!preset.values.includes(String(e.outcome))) foreignEdges.push({ from: e.from, to: e.to, outcome: String(e.outcome) })
  })
  if (foreignEdges.length) return blocked('EDGE_OUTCOME_NOT_IN_PRESET', foreignEdges)
  // 重复业务边：候选无法合法，要求先手动处理
  const dupValues = preset.values.filter(v => outcomeEdgeCount(v) > 1)
  if (dupValues.length) return blocked('DUPLICATED_OUTCOME_EDGE', dupValues)

  // 目标字段既有属性约束：只允许 type+enum 形态被既有写回安全替换
  const curValues = curName ? (enumerableValues(props[curName]) || []) : []
  const targetProp = props[name]
  if (targetProp) {
    if (targetProp.type !== 'string') return blocked('UNSUPPORTED_SCHEMA', { field: name, type: targetProp.type || null })
    const extra = Object.keys(targetProp).filter((k) => k !== 'type' && k !== 'enum')
    if (extra.length) return blocked('UNSAFE_SCHEMA_CHANGE', { field: name, extraKeys: extra })
  }

  const missingEdgeWarnings = () => preset.values
    .filter((v) => outcomeEdgeCount(v) === 0)
    .map((v) => ({ code: 'MISSING_EDGE', value: v }))

  const identical = curPath === routingPathOf(name)
    && curValues.length === preset.values.length
    && preset.values.every((v) => curValues.includes(v))
  if (identical) return result('NOOP', { warnings: missingEdgeWarnings() })

  const candidateOutput = applyRoutingWrite(node, name, preset.values)
  if (candidateOutput === out) return blocked('UNSAFE_SCHEMA_CHANGE', { field: curName })
  // 候选不变量：required 不得引用已删除属性；completionPath 等其他 output 字段必须原样保留
  const candRequired = Array.isArray(candidateOutput.schema?.required) ? candidateOutput.schema.required : []
  const candProps = candidateOutput.schema?.properties || {}
  const orphan = candRequired.filter((k) => candProps[k] === undefined)
  if (orphan.length) return blocked('INVALID_CANDIDATE', { orphanRequired: orphan })
  if (candidateOutput.completionPath !== out?.completionPath) return blocked('UNSAFE_SCHEMA_CHANGE', { field: 'output.completionPath' })
  const lostProps = Object.keys(props).filter((k) => k !== curName && candProps[k] === undefined)
  if (lostProps.length) return blocked('UNSAFE_SCHEMA_CHANGE', { lostProperties: lostProps })

  const added = preset.values.filter((v) => !curValues.includes(v))
  const removed = curValues.filter((v) => !preset.values.includes(v))
  const retained = preset.values.filter((v) => curValues.includes(v))
  const differences = [
    {
      field: 'output.outcomePath',
      kind: curPath === routingPathOf(name) ? (added.length || removed.length ? 'replace' : 'unchanged') : (curPath ? 'replace' : 'add'),
      before: curPath || null,
      after: routingPathOf(name),
      enumDiff: { added, removed, retained },
    },
  ]
  const requiredNote = Array.isArray(schema?.required) && !schema.required.includes(name)
    ? [{ field: 'output.schema.required', kind: 'add', before: schema.required.slice(), after: (candidateOutput.schema.required || []).slice() }]
    : []
  const warnings = missingEdgeWarnings()

  const status = !curPath && !curValues.length ? 'DIRECT' : 'CONFIRM'
  return result(status, { differences: differences.concat(requiredNote), warnings, candidate: candidateOutput })
}
