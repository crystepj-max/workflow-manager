# Workflow Manager 待办价值与优先级（v0.1 发布前修订版）

**结论摘要：近期准备发布 v0.1，建议双轨推进——一边独立对账 [GitHub #213](https://github.com/crystepj-max/workflow-manager/issues/213)（v0.1 发布验收差额表，非下列功能票但为发版前置），一边按 `WFM-616 → WFM-654 → WFM-728` 顺序先修三项 P1 产品可见问题**（若有短窗口或与 `WFM-616` 共享同一轮 `client.js` 验证，顺手前置 `WFM-606`）。**`construction-dsh/runbook.md` 的证据链验收与 `WFM-75` 的 Codex External 验收已确认继续保留**，据此将 `WFM-79`、`WFM-80` 与 `WFM-75` 纳入 P2 队列跟进，不再按「待确认是否废弃」悬置。

本轮 **33 项：3 项 P1、12 项 P2、18 项暂不进本轮队列**。P2 中包含窄修、规则拍板、限时调查、补证与历史保全，不代表都要独立立项开发。当前没有证据把某张 Multica 工单直接定为 P0；不按工单年龄或 `blocked` 标签排队，也不把交接总票、历史审计或已合入补验当成新功能。

## 评估基线与已确认决策

- **代码**：基于 [GitHub `origin/main` `6162d6b`](https://github.com/crystepj-max/workflow-manager/commit/6162d6b16baa1cf9df57d118c10f354e7f2f8862)（[PR #387](https://github.com/crystepj-max/workflow-manager/pull/387)）；文内源码与文档链接均固定到该提交的 GitHub permalink，不依赖临时工作树。
- **任务**：[Multica 云端 workflow-manager 工作区](https://multica.ai/workflow-manager/issues)，2026-12-02 16:06 UTC 复核（2026-12-03 修订定稿）。主项目 28 项未完成（23 待规划、5 受阻），迁移审计项目 5 项待规划；33 项均按 UUID 回读正文和关系。已结束项、其他项目及无项目归属的自动审查模板票（`WFM-1043`、`WFM-1301`）不计入。[WFM-822](https://multica.ai/workflow-manager/issues/WFM-822) 的「29 项」是旧交接快照，不是当前分母。
- **已确认的产品决策（2026-12-03）**：
  1. **近期准备发布 v0.1**：[GitHub #213](https://github.com/crystepj-max/workflow-manager/issues/213) 升格为当前明确的发版前置对账动作；`WFM-834` 直接在本次 v0.1 正式真机验收窗口顺带补证；`WFM-617` 结合发版前既有日志核查首启耗时。
  2. **验收继续保留**：[现行 M2 DSH 轨道 Runbook](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/docs/runbooks/construction-dsh/runbook.md#L82-L145) 中的 `cwf-record.mjs` / `cwf-evidence-verify.mjs` 验收校验步骤继续保留，因此 `WFM-79` / `WFM-80` 属现行验收链路的真实契约缺口（升入 P2 规则拍板与窄修，待落地后再解阻 `WFM-73`）；`WFM-75` 的 Codex External 真实 Issue 验收要求继续保留（升入 P2 独立验收收口，不缩掉、不拿其他工具抵账）。
- **判断方式**：先问有无用户损失、真实交付风险或独有保全价值；再查是否已合入、是否只有验收缺口、是否适用现行版本；最后排投入次序。实际观察、源码可证与待验证假设分开；体量按相对复杂度，不是工期承诺。P0＝当前发布或核心路径的已证实阻断；P1＝当前产品应优先修的错误；P2＝次序靠后的窄修、规则裁定、有限调查、取证或维护建议。本报告为评估定稿，不直接修改 Multica 优先级或派发施工。

## 值得做：建议顺序

| 顺序 | 任务 / 优先级 | 为什么值得 | 最小范围与验收 |
|---|---|---|---|
| 1 | **[WFM-616](https://multica.ai/workflow-manager/issues/WFM-616) · P1** 执行次序与结果错配 | 真机验收曾看到「最新受阻」下面显示另一次执行的成功正文；[现行排序](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/client.js#L3981-L4009)仍按结束时间（`ended_at \|\| started_at \|\| completed_at`），[最新正文兜底](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/client.js#L4413-L4427)在选中项无正文时仍可能借错。这是结果归属错误，**不是**已证实发错 Proof。 | **中**。先回放原例：首轮晚补关、第二次先成功；按段及可证明的调用序选择最新，选中无正文的尝试就明确暂无正文。再测多段、序号 2/10、历史扫描的未知顺序；不改 SDK 重试、隔离、历史数据。 |
| 2 | **[WFM-654](https://multica.ai/workflow-manager/issues/WFM-654) · P1** 工作区摘要显示错误状态 | 三个已记录真机样本里运行和工作区权威登记均已 `COMPLETED`，详情仍显示 `RUNNING`，易致用户误等或误判资源占用（当前候选上的复现仍待验证）。复核基线源码可见，已核实的 **5 处收尾路径**存在先刷新并持久化摘要、后写工作区生命周期的时序倒置：[`markWorkspaceLifecycle`](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/host.js#L2608-L2611) 只调 `setLifecycle`、不触发摘要刷新或持久化，而[`PAUSED`](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/host.js#L3683-L3686)、[基线冻结 `BLOCKED`](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/host.js#L3716-L3719)、[基线冲突 `BLOCKED`](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/host.js#L3817-L3820)、[材料闸门 `BLOCKED`](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/host.js#L3843-L3846)及[正常收尾](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/host.js#L3801) / [集成闸门分支](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/host.js#L3885-L3894)均在 `markWorkspaceLifecycle` 前完成摘要刷新与持久化；其余出口（例如[引擎异常出口](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/host.js#L3605-L3614)先写 `FAILED` 再请求持久化、未执行摘要刷新）不属于同形倒置，需另行核查验证。 | **中**。先在当前候选复现正常终态与重启回读；理顺上述已核实 5 处路径的生命周期写入与摘要刷新/持久化时序，并排查引擎异常等其他出口的摘要一致性，显示以权威工作区状态为准，查询失败明确未知/可能过时。覆盖终态、暂停、等待、受阻与异常回归；不改旧 Run，不据摘要清工作区。 |
| 3 | **[WFM-728](https://multica.ai/workflow-manager/issues/WFM-728) · P1** 区分受阻后的下一步 | [恢复卡界面](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/client.js#L4690-L4730)对所有 `BLOCKED`（含 `NEEDS_REDEFINE`）都呈现改模型表单；同时[宿主恢复入口](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/scripts/ui-resume.cjs#L38-L60)连实际路由到 `entry='uat'` 的 `GATE_*` 也强校验非空 `model_overrides`。错误引导会让非模型受阻用户做无效操作；不等于 [WFM-67 已交付的模型恢复](https://github.com/crystepj-max/workflow-manager/pull/383)失效。 | **小至中**。首片只覆盖模型探针失败、集成闸门、必须重定义和未知四类；用已有权威原因与恢复提示。基线必须重定义的旧 Run 不原样恢复，集成闸门不绕过且不再误要求模型覆盖，未知则提供核对方向。未核实的操作入口不先加按钮。 |
| 4 | [WFM-606](https://multica.ai/workflow-manager/issues/WFM-606) · P2 人工决定摘要 | 真机样本有选择和时间，活动页却必现 `— · —`：[当前读取](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/client.js#L4526-L4529)仍读旧别名 `user_choice` / `at\|created_at`，且 [`fmtAt`](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/client.js#L3452-L3456) 用 `Number(ts)` 必然把 ISO 字符串 `decided_at` 转为 `—`。改动极小且同在 `client.js`，排在 `WFM-595` 之前性价比更高。 | **小**。适配 `choice` / `decided_at`、正式 ISO 时间和旧档字段；非法或缺失值保持未知，不回填旧决定。适合与 `WFM-616` 共享同一轮客户端验证窗口，或在短窗口先行交付，但不替代 616。 |
| 5 | [WFM-595](https://multica.ai/workflow-manager/issues/WFM-595) · P2 探索返工计数 | 正式验收样本实际补研 **2** 次、页面显示 **7** 次；[现码](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/client.js#L3489-L3501)仍按索引条数推算。实际预算和 `INSUFFICIENT` 收口没有因此改变。 | **小至中**。按业务回退的权威记录回放该样本；技术重试、专家和汇总项单列；旧扫描证据不能回答次数时显示未知。不靠过滤几类索引猜次数。 |
| 6 | [WFM-834](https://multica.ai/workflow-manager/issues/WFM-834) · P2 随 v0.1 真机验收补证 | [#386](https://github.com/crystepj-max/workflow-manager/pull/386) 已修标题，[#387](https://github.com/crystepj-max/workflow-manager/pull/387) 已加两类标题断言，且已有合成渲染对照图。上次受阻仅因产品环境缺少带节点成果的真实运行数据；**剩余是取证，不是代码**。既然近期准备发 v0.1，直接借本次发版真机验收窗口零增量成本补齐。 | **小、搭 v0.1 验收窗口**。在本次 v0.1 正式产品安装跑出可读的扫描/逐次 Run 时，顺手补拍两张检查页标题真机图，注明版本和记录来源。不重写代码、不为截图单开模型 Run。 |
| 7 | [WFM-617](https://multica.ai/workflow-manager/issues/WFM-617) · P2 限时稳定性调查 | 旧 60 秒初始化有真实超时、曾耗尽技术预算；[当前配置](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/node-provider-worker.mjs#L146-L165)已经是 90 秒，后续两个 QA 路径成功，但不证明根因已消失。标题里的 60 秒不是现行限制。 | **小调查，不承诺改代码**。结合 v0.1 候选既有日志核对首启耗时与预算耗尽频率，不新增模型开销、不加时不加重试。一旦 90 秒版在 v0.1 验收或日常中再次因初始化耗尽预算、卡住合法路径，升 P1 做分阶段诊断；样本不足则停在未证实。 |
| 8 | [WFM-79](https://multica.ai/workflow-manager/issues/WFM-79) · P2 现行验收链：schema 影子副本 | [现行 M2 DSH Runbook](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/docs/runbooks/construction-dsh/runbook.md#L82-L145) 明确要求调用 `cwf-record.mjs` / `cwf-evidence-verify.mjs` 且已确认继续保留。[`schemaPath`](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/scripts/cwf-record.mjs#L35-L42) 仍优先共享预置副本 `.agent-runs/schema/`，滞后副本可能遮蔽真源导致误拒或误放；与 80 同为 `WFM-73` 前置。 | **小规则拍板 + 窄修**。先定清 A 真源优先 / B 比对后拒绝的规则，明确活跃 Run、归档/外仓兜底与冲突行为，滞后副本不得静默放行；补滞后副本负例。不阻塞当前 P1 面板修错，但应与 80 并行定案。 |
| 9 | [WFM-80](https://multica.ai/workflow-manager/issues/WFM-80) · P2 现行验收链：签收后目标前进 | 同上，现行 M2 DSH 验收链继续保留。[校验器第 ④ 项](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/scripts/cwf-evidence-verify.mjs#L148-L166)仍将 `target_head_at_check` 对比实时 target，而 `acceptance_package` 的 `decided` 不可覆盖，导致主干前进后已签收证据链永久判红。 | **小规则拍板 + 窄修**。与 79 并行确定产品规则：建议「签收前核对实况，签收后保留已签时点快照；若交付对象实质变化则新 attempt 另行签收」，不改 `decided_by`、不为省事一律判绿或判红。落地后解阻 `WFM-73`。 |
| 10 | [WFM-75](https://multica.ai/workflow-manager/issues/WFM-75) · P2 保留验收：Codex External Dogfood | Bootstrap 实现（#103/#104/#105）已交付，[旧轨道入口文档](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/docs/runbooks/construction-external/runbook.md#L1-L6)标有退役说明，但**产品已确认保留 Codex External 真实 Issue 验收要求**。本票不是 GitHub [#75 UI 索引](https://github.com/crystepj-max/workflow-manager/issues/75)；不拿 Cursor、Codex Review 或 DSH Run06 抵账。 | **独立验收项，非代码研发**。不重复做已完成 Bootstrap；待明确一个受支持的 Codex External 入口与真实小任务后执行一次完整 Dogfood 验收收口。不抢占 v0.1 P1 修复资源。 |
| 11 | [WFM-465](https://multica.ai/workflow-manager/issues/WFM-465) · P2 摘要数据源核实 | 运行中想知道当前节点与可用额度有价值；[投影](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/scripts/dashboard-projection.cjs#L38-L46)只取可确定的执行段，有缺失或多段歧义，不该把未记录改成 0。 | **小调查**。找能绑定到当前执行段、已持久化且新鲜的节点/额度数据；证明有了才做展示。找不到就保留未记录，不据日志、阶段名或旧检查点猜测。 |
| 12 | [WFM-513](https://multica.ai/workflow-manager/issues/WFM-513) · P2 随启动链维护补防回归 | [WFM-70](https://github.com/crystepj-max/workflow-manager/pull/375) 已把占位前移；现有 `finally` 已有释放机制。少的是三类失败后的专门断言，不是现行重试被卡死的已知故障。 | **小、随启动代码改动**。注入探针失败、分配失败、隔离失败，确认同一 Task 能立即重试且不释放他人的占位；测试证明了缺陷才改源码。 |
| 13 | [WFM-507](https://multica.ai/workflow-manager/issues/WFM-507) · P2 有界治理核对 | [PR #374 第一份](https://github.com/crystepj-max/workflow-manager/pull/374#issuecomment-6347418140)和[第二份](https://github.com/crystepj-max/workflow-manager/pull/374#issuecomment-6347521106)确为同一完整 head 的两份报告。两份都无 A 类阻塞，但分不清谁是正式报告会影响合并判断。当前规则已有去重，尚未证明复发。 | **小调查**。下一次审查检查能否做到一份正式报告、双通道原文相同；如复发或结论冲突，再追触发/发布链路。不删旧证据、不重审旧 head、不新增部署或宣称服务端原子门禁。 |
| 14 | [WFM-100](https://multica.ai/workflow-manager/issues/WFM-100) · P2 最小历史保全 | 本地 `6ab18500` 确有未进入 `main` 祖先的治理记录变更；[#297](https://github.com/crystepj-max/workflow-manager/pull/297) 没有承载该记录的评论。适合保全一个具体例外，不是恢复历史轨道。 | **小、随审计处理**。核原记录和正式归档是否有等价材料，若没有，只归档事实及补偿核对依据。不得倒写成「当时已完成审查」，原分支/工作树不动。 |
| 15 | [WFM-468](https://multica.ai/workflow-manager/issues/WFM-468) · P2 随文档维护修措辞 | [#381](https://github.com/crystepj-max/workflow-manager/pull/381) 已建立正式归档且声明旧稿是历史；但旧稿仍有三处易误导表述：[§4.3 将 LOC-016 写为正式承接](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/docs/design/workflow-ui-interaction-architecture.md#L116)、[§5 将 2026-09-19 历史载荷称作「现值」](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/docs/design/workflow-ui-interaction-architecture.md#L195)、[§8 仍将 LOC-016 写为实施落点](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/docs/design/workflow-ui-interaction-architecture.md#L242-L244)。 | **小、顺手**。仅标明历史时间与现行归属索引，引用产品裁定；不重做原型、不恢复四段重排。 |

## 暂不进本轮队列：逐项去留

| 任务 | 判断 | 什么情况才重评 |
|---|---|---|
| [WFM-71](https://multica.ai/workflow-manager/issues/WFM-71) 交接证据父票 | **只跟踪，不施工。** [#132](https://github.com/crystepj-max/workflow-manager/pull/132) 的整链校验已有；[写入脚本](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/scripts/cwf-record.mjs#L131-L167)也已保护呈递包、决策请求及基线三要素，不能把旧评论整段当成余项。 | 随 79/80 落地与 73 推进同步跟踪；若发现现码未覆盖的成熟记录刷新差异，再单列切片。 |
| [WFM-72](https://multica.ai/workflow-manager/issues/WFM-72) schema 版本和文本下限 | **暂缓。** 字数不是交接质量，硬升级兼容版本可能拒绝旧档；不是 73 当前必须先做的项。 | 找到真实的空壳或错版本记录被误放，协调 79 的 schema 来源策略并为旧档保留兼容，再定小切片。 |
| [WFM-73](https://multica.ai/workflow-manager/issues/WFM-73) 写入前整链拒写 | **等 79/80 落地后再接线。** 现行 M2 DSH 验收链已确认保留，但正文明确把 79、80 列为前置；现有引擎默认从磁盘索引读已落盘的验收包，还可能查远端，直接接入可能校验上一份包或让有效签收写不进去。 | 79/80 规则与修复落地，并明确待写候选校验、离线/历史只读口径后推进接线；失败不改记录、索引和 Run。 |
| [WFM-76](https://multica.ai/workflow-manager/issues/WFM-76) 通用环境协调 | **不建设。** 现有单实例协调和各 Run 隔离已覆盖已知日常路径，通用框架有跨仓维护成本。 | 再发生并行侵入，或有第二类真实资源消费者，再只定义当前项目职责，避免与 dev-flow 等重叠。 |
| [WFM-121](https://multica.ai/workflow-manager/issues/WFM-121) 旧运行证据债 | **保全，暂不清理。** 45 是历史盘点；[#300](https://github.com/crystepj-max/workflow-manager/pull/300) 只把旧账本超期与 CI 解耦，并未证明实物已处置。 | 有现实空间、保留义务或恢复需求时，先逐项只读核对和验证可恢复，再按独立范围处理；不全域删除、不改历史状态。 |
| [WFM-464](https://multica.ai/workflow-manager/issues/WFM-464) 摘要模块加载日志 | **不独立排期。** [当前行为](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/packages/dsh-visual-workflow/src/host.js#L1996-L2019)缺模块时列表仍可用，只是维护者难定位；没有当前正式安装反复失败证据。 | 遇到真实打包/缺模块诊断，随修复补一条可定位日志并保住列表容错。 |
| [WFM-530](https://multica.ai/workflow-manager/issues/WFM-530) 共享映射删除即时提示 | **不独立排期。** 已有保存校验，当前不会保存坏蓝图；主要是错误提示晚且位置不够明确。 | 下次维护该编辑器，或有用户因同一错误反复保存失败，再补引用项旁即时提示。 |
| [WFM-555](https://multica.ai/workflow-manager/issues/WFM-555) 旧非法映射迁移 | **暂缓。** 只影响旧映射指向对象/数组又要改到不存在的新文本字段，改到已有文本字段有绕行办法。 | 有受影响的旧配置或迁移批次，再小范围支持直接修复；不放松路径保真校验。 |
| [WFM-623](https://multica.ai/workflow-manager/issues/WFM-623) 未知隔离资格的原因字段 | **暂缓。** 字段歧义真实，但尚无机器消费者把未知当拒绝，也未证明影响签发。 | 发现这样的消费者或需公布正式机器契约，再兼容地区分查询状态与拒绝原因。 |
| [WFM-624](https://multica.ai/workflow-manager/issues/WFM-624) 读取失败时的隔离摘要 | **保持保守降级。** 显示未知比显示错段或当前机器的隔离等级更可靠。 | 证明读取失败确实影响决策、且有绑定该执行段的持久化证据，才补可验证的降级投影。 |
| [WFM-729](https://multica.ai/workflow-manager/issues/WFM-729) 缩小详情 RPC 正文 | **不先优化。** [投影](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/scripts/dashboard-projection.cjs#L106-L116)确实发送整份快照，尚无当前大任务加载延迟或体积超额的实测。 | 有真实慢样本再量体积和延迟；只裁界面不用的投影字段，宿主冻结数据和续跑不变。 |
| [WFM-730](https://multica.ai/workflow-manager/issues/WFM-730) 废弃内置技能来源 | **下一次资产迁移的条件项。** [#382](https://github.com/crystepj-max/workflow-manager/pull/382) 审计当前四个内置模板。未知技能不等于历史内置；不为清单主动扫描或删除用户技能。 | 下次停用/改名或确需识别一个残留，先标识来源、证明归属与授权。 |
| [WFM-746](https://multica.ai/workflow-manager/issues/WFM-746) 旧 Rev1 复原 | **暂缓迁移。** 旧档未记录的冻结策略、基线、环境无法事后还原；不影响已验证的新快照场景。 | 出现具体待恢复旧 Run，再提供缺口说明、可验证补录或明确拒绝；不凭当前值补历史和预算。 |
| [WFM-822](https://multica.ai/workflow-manager/issues/WFM-822) 总交接 | **只留索引，不另列开发。** 旧快照聚合，不代表还有 29 张可执行票；例如 WFM-68 已 `done`。 | 更新交接时只引用实时工单与本轮裁定，不把总票当子票完成标准，不批量重挂或重开。 |
| [WFM-110](https://multica.ai/workflow-manager/issues/WFM-110) 保留资产批次 | **只保全与跟踪。** 老工作树/分支数字非现况；取消历史任务不等于批准物理处置。 | 有明确清盘目标才重新核对占用、提交、恢复备份；由各宿主管理其工作树，与 100/121 去重。 |
| [WFM-169](https://multica.ai/workflow-manager/issues/WFM-169) 退役写函数 | **不独立排期。** 旧入口已经退役，未见仓内调用，删除六个导出的收益小，仍需核外部兼容。 | 下次删旧模块时先查真实调用，保留只读接口，用测试替身验证，不操作真实 GitHub 写接口。 |
| [WFM-502](https://multica.ai/workflow-manager/issues/WFM-502) SDK 安装依赖边界 | **保留条件项。** 声明依赖可能沿祖先查找属真实代码行为；[PR #373](https://github.com/crystepj-max/workflow-manager/pull/373) 当时核定的正式候选根均在仓内，不能外推为已失隔离或所有布局安全。 | 受支持的安装布局实测读根越过约定范围、或因此阻断正式安装，再提高优先级，保留合法提升/链接的正反例。 |
| [WFM-503](https://multica.ai/workflow-manager/issues/WFM-503) 外链安装的身份断言 | **暂缓测试改造。** 主要是仓外测试口径与产物身份可能不同，不是当前同类功能坏了。与 502 可共享测试样本，不互相阻塞。 | 确认可支持的外链布局或正式安装门槛后，再用真实布局区分宿主全局身份与发布 SDK 实例身份。 |

## 三个视角如何改变排序

### 第一步：选视角

- **用户操作**：识别会让人信错结果、做错动作、误等的缺陷；这些不会从工单原优先级自动看出来。
- **交付可信度**：区分合入、独立审查、产品签收和历史保全，防止把旧记录或模拟输出当作当前发布证据。
- **投入与依赖**：区分小修、产品规则裁定、真实样本和正式环境验证；同一个优先级也不能当成可以并行开发的承诺。

### 第二步：独立评估

| 视角 | 重新定义与首选 | 容易漏掉的风险 | 改判条件 |
|---|---|---|---|
| 用户操作 | 重点是「我看到的是哪次结果、工作区是否真结束、受阻下一步怎么做」，首选 `616 → 654 → 728`，再修 `606` / `595`。 | 纯展示或状态摘要错误也会导致错误重跑、误等或信错成果。 | 当前 90 秒版本在 v0.1 验收中再次出现初始化预算耗尽卡住合法续跑，`617` 升 P1；若非模型受阻无实际误操作，`728` 可收窄为提示修正与 `GATE_*` 校验修复。 |
| 交付可信度 | 近期要发 v0.1，先拉清 `#213` 同版本证据差额表；同时既然保留 `construction-dsh/runbook.md` 验收链，`79/80` 须先定规则再接 `73`，图和 CI 通过不能代签。 | 在 79/80 规则未定时仓促接入 73 整链拒写，可能锁死有效签收；用历史候选证据或合成截图冒充当前发布验收。 | v0.1 签收过程若实际触发 79/80 误拒或误放，79/80 规则拍板与窄修可提前至发版前执行。 |
| 投入与依赖 | 先承诺一条独立可验收的修复线，`616` 第一（可顺手同批验证 `606`）；`654` 修正已核实的 5 处收尾路径并补查其余出口；`834` 搭 v0.1 真机验收窗口；`79/80` 先定规则、`75` 独立安排 Dogfood。 | 多个小改共享 `client.js`、载荷预算和唯一开发 DSH（9527）；合并、重启和人工验收常比改代码耗时。 | 有受支持的安装布局实测越界或现版复现，再提升 `502/503` 或 `617`。 |

### 第三步：交叉质疑

三方都认可 `616` 有实际错配证据且不能用新数据覆盖旧记录。关于 P1 内部排序，`654` 已有 3 份真机观察样本，且源码已核实的 5 处收尾路径均存在先刷新/持久化摘要、后写工作区生命周期的时序倒置（当前候选复现及引擎异常等其他出口行为待验证），而 `728` 虽然在 `client.js` 与 `ui-resume.cjs` 均有硬缺陷，但仅触发于非模型类 `BLOCKED`；按「已有真机样本且命中正常收尾等已核实路径优先于未观察到的受阻路径」的原则，开工次序定为 **`616 → 654 → 728`**。

P2 中，`606` 因 `client.js` 读旧别名叠加 `fmtAt` 的 `Number(ts)` 对 ISO 字符串必然输出 `—`，每次人工决策活动页必现、改动极小且与 `616` 同文件，因此排在 `595` 之前并建议共享验证窗口。`617` 历史阻断虽重，但当前 90 秒版本未证实复发，先在 v0.1 候选既有日志里做有限核查，不按旧 60 秒超时排整项修复。`79/80` 因已确认保留现行 M2 DSH Runbook 验收，从「待确认消费者」升为 P2 规则拍板项；`73` 仍在其后解阻；`75` 保留为独立 Dogfood 验收项，不与 v0.1 P1 代码修复争抢同一开发 DSH。

### 第四步：执行落地建议（面向 v0.1 发布）

1. **P1 修复主线（串行占开发 DSH，准备可并行）**：
   - **第一项 `WFM-616`**（可顺手同批验证 **`WFM-606`**）：先拿已有错配样本做主分支只读回放，证明顺序和正文是否同时错；若同版本、同记录形状的回放不能重现，停止按旧假设动代码，转查当前投影。
   - **第二项 `WFM-654`**：先在当前候选复现终态样本并核对权威状态，修正 `host.js` 已核实 5 处收尾路径的 `markWorkspaceLifecycle` 与摘要刷新/持久化时序，同时核查引擎异常（`host.js:3605–3614`）等其他出口是否漏刷新摘要并补齐回归验证。
   - **第三项 `WFM-728`**：落实最小恢复分流（探针失败 / 集成闸门 / 必须重定义 / 未知），并消除 `ui-resume.cjs` 对 `GATE_*` 的误校验。
2. **v0.1 发布验收主线（立即启动 `#213` 证据差额表）**：
   - 以当前发版候选提交、正式安装/技能指纹、真实 Run 和人工签收，逐项对账 [GitHub #213](https://github.com/crystepj-max/workflow-manager/issues/213) 的四模板关键路径、同仓并行隔离、集成与 Proof 绑定、恢复及 Skill/Chat 入口。[#362](https://github.com/crystepj-max/workflow-manager/pull/362) 的 958/958 与优化 Run06 只是旧候选的局部证据，不能代签当前完整发布。
   - 在本轮 v0.1 正式真机验收跑出真实节点成果时，**顺手补拍 `WFM-834` 检查页标题真机图**，并**复核 `WFM-617` 在 90 秒配置下的首启日志耗时**。
3. **保留验收线的收口与边界**：
   - [现行 M2 与 Portable 的边界](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/docs/design/m2-vs-portable-delivery.md#L14-L35)将新任务运行命令序列指向 `docs/runbooks/construction-dsh/runbook.md`；既已确认继续保留脚本验收，下一步先并行拍板 `WFM-79`（schema 来源与冲突策略）与 `WFM-80`（签收后时点快照口径）并做最小修复，再解阻 `WFM-73`。
   - `WFM-75` 保留 Codex External 真实 Issue 验收目标，选定受支持入口与真实小任务后单独安排 Dogfood 收口。
   - 保留 [UI 正式范围](https://github.com/crystepj-max/workflow-manager/blob/6162d6b16baa1cf9df57d118c10f354e7f2f8862/docs/design/workflow-ui-v0.1-decisions.md#L18-L29)，不恢复已取消的新起跑按钮、观察态或四段重排。
4. **最大风险与止损**：为了让看板不留空，用时间、计数或其他段数据猜出一个确定答案。若取不到权威来源，就保留未知；只修用户能验证的行为。涉及客户端的改动按当前构建验证 **284 KiB** 上限；不以合成测试或安装截图代替正式产品验收。

注：本评估以提交 `6162d6b` 与 2026-12-02 16:06 UTC Multica 快照为只读基线；报告成稿本身不包含生产代码改动、模型运行、真机验收或物理清理。
