# 建设 · 完整功能开发 Portable Contract

> ⚠️ 现状追注（2026-10-04）：本文出现的 `default-workflow` / `dev-workflow-2-0` 工作流模板**均已从仓库资产中删除**；此处保留原文仅为历史记录，不代表当前实现。当前实现：正式内置模板 4 个（`wf-construction-full-feature` / `wf-diagnose` / `wf-explore` / `wf-optimize`）。

> **版本**：**v0.1.10 + M2 overlay（2026-09-19）** —— 正文七阶段证据底物以 v0.1.10 冻结为准（v0.1.9 为**纯放宽**：验收包存在性分层，`record_version` 仍钉 `v0.1.8`，历史记录全部继续合法；v0.1.10 仅追加 §9.6 收敛记录，不改任何语义）；**产品可见单任务交付主链以** `docs/design/ai-task-define-delivery/single-task-delivery-m2.md` **为准（定义外置）**。  
> **M2 与 Portable 七阶段差异（接手者必读，唯一权威）**：[`m2-vs-portable-delivery.md`](m2-vs-portable-delivery.md) —— 其他文档须引用该文，不得再写第二套「当前主链」。
> **来源**：#102（epic，A1–A5 节为本契约的决断依据）、#103（本契约的任务 issue）；M2 对接《AI 任务定义与批量交付 V0.1》
> **消费者**：DSH Execution Profile（#105）、External Coding Agent Profile（#104，Codex/Cursor）
> **纪律**：两个 Profile 只通过引用本契约 + M2 overlay 工作，不得复制或分叉业务语义；本契约是 executor 中立的，只定义产品语义，不定义实现字段（实现字段由各 Profile 的 Adapter 映射）。

## 0.1 M2 交付模式（定义外置）

当任务已由「需求分析」落成 **已定义** 并进入本 Profile 时：

1. **产品可见主链**为：实施前检查 → 开发 → 收敛审查 → 测试 → UAT 验收卡 → WAITING_HUMAN → 收口；
2. **不得**在交付中重开需求分析决策闭环或方案设计人工门；
3. 人工验收决议仅允许 `accept` / `reject` / `conditional_pass`（废弃用 `user_accepted` 表达有条件通过）；
4. 自动返工上限 **3**（产品拍板，`auto_rework_limit = 3`）。

冲突时：`single-task-delivery-m2.md` + `public-task-contract.md` > 下文旧七阶段产品叙事（下文仍描述证据记录类型与 Proof 纪律）。

## 0. 定位

本契约冻结「建设 · 完整功能开发」工作流的**可移植业务语义**：固定主链、各 Stage 的输入/专业输出/Proof/回退根因、人工门边界、回退与升级规则、Outcome/Routing 兼容原则。

它**不是**：

- 一份 DSH Runtime 实现说明（Runtime 由 #77/#72/#73/#78/#93/#79 逐项落地）；
- 第二份 Workflow 业务定义（各 Profile 不得各自维护语义副本）；
- legacy `dev-workflow-2-0` 的改名（legacy 主链无 requirements/design 阶段，与本契约主链不同）。

冲突裁决顺序：本契约 > 各 Profile 私有说明 > 各执行器默认行为。与 #77/#72/#73/#78/#93 的正式 Runtime 能力收敛后，以正式 Runtime 语义为权威（见 §6.6、§9）。

## 1. 术语

| 术语 | 定义 |
|---|---|
| **Run** | 一次建设工作流的完整执行实例，对应一个 issue/逻辑任务（identity 字段见 §7） |
| **Stage** | 主链上的一个固定业务阶段（§3 的七者之一） |
| **Role** | 执行某个 Stage 专业工作的 agent 会话；只产出专业结果，不做路由决策 |
| **Controller** | Portable Profile 内驱动流程的控制器/runbook；解析专业结果并决定路由、挂起、升级 |
| **专业结果** | Role 对其 Stage 问题的结论、findings、证据的集合；是权威事实源 |
| **Proof** | 与专业结果绑定的可验证证据，必须关联实际验证的 workspace/branch/HEAD（字段见 §7） |
| **回退** | 已离开某 Stage 后，因后续阶段暴露问题而返回上游 Stage 重新产生成果 |
| **自动回退额度** | Run 级计数，限制 Controller 自动执行回退路由的能力（§4） |
| **挂起（AWAITING / WAITING_HUMAN）** | 流程暂停等待人工输入或决策；不是失败终态 |
| **升级** | 额度耗尽或完整性违约时，把决策权交还人工；专业结果原样保留 |
| **冻结基线** | 经人工确认后不再变动的产物版本；变动必须生成新 Revision 并重新确认 |

## 2. 固定主链与不变量

主链七阶段，顺序固定，任何 Profile 不得增删、改名或重排：

```text
requirements -> design -> dev -> review -> test -> human acceptance -> closeout
```

**不变量**：

1. **顺序固定**：review 先于 test（review 通过的 HEAD 才进入 test）；human acceptance 先于 closeout。
2. **独立证明者**：review 与 test 的执行会话必须独立于 dev 会话；允许顺序调用独立会话，禁止同一会话自证。
3. **Proof 绑定真实现场**：一切 Proof 必须绑定实际验证的 workspace/branch/HEAD（§7 定义字段）。
4. **无旁路**：不允许跳过 human acceptance 直接 closeout；不允许绕过 review/test 直接 acceptance（Profile 不得以工具限制为由取消独立证明）。
5. **挂起优于编造**：任何 Stage 信息不足、等待人工、额度耗尽时，流程挂起并保留原始专业结果；禁止编造、篡改或静默改写。
6. **一份语义**：两个 Profile 对上述全部语义只有本契约一个来源。

## 3. Stage 契约

每个 Stage 按四要素描述：**输入 / 专业输出 / Proof / 回退根因**。Role 只报告本 Stage 的专业结果；是否前进、回退、挂起由 Controller 依本节规则决定。

### 3.1 Requirements — 需求基线

- **目的**：把 issue/原始需求加工为可执行需求，经人工确认后冻结为 baseline，成为后续全部 Stage 的唯一范围依据。
- **输入**：issue/需求原文与全部评论、仓库现状、既有契约/ADR、既往分析产物。
- **专业输出**：requirements baseline——含三要素（任务目标 / 涉及范围 / 验收标准）与澄清决策记录；无法得出的要素必须显式标注「缺失 + 补齐建议」，不得编造。
- **Proof**：baseline 文档（带版本标识）+ 人工确认记录（确认人、时间、被确认版本）。
- **回退根因**：本 Stage 是**需求/范围类问题的根因汇入点**——接收下游一切需求类回退；被回退后生成新 Revision，重新走人工确认。
- **完成判定**：baseline 通过人工确认（Decision Record：`BASELINE_CONFIRMED`，见 §5），形成冻结版本。
- **挂起条件**：三要素存在缺口且无人可问 → 挂起（`awaiting-human-input`），保留缺口清单，等待人工补齐后重入。

### 3.2 Design — 方案设计

- **目的**：在冻结 baseline 范围内产出可执行方案与决策点清单。
- **输入**：冻结的 requirements baseline。
- **专业输出**：design package——方案、受影响模块/接口/数据、风险、未决问题清单、`decision_required` 标记（true/false + 判据命中说明，判据见 §5.2）。
- **Proof**：design package；（条件门触发时）对应的 Human Decision Record。
- **回退根因**：发现 baseline 缺陷、歧义或范围变化 → 回 **Requirements**（生成新 Revision，不直接修改 baseline）；本 Stage 同时接收下游一切设计类回退。
- **完成判定**：package 完整，且 `decision_required=true` 时决策已记录。默认自动推进，不设固定人工门。

### 3.3 Dev — 开发实现

- **目的**：在隔离 workspace 中按冻结方案实现，自验满足验收标准。
- **输入**：冻结 design package + 隔离 workspace（独立 branch/worktree，规则见 §7）。
- **专业输出**：实现（代码/文档）+ dev handoff（改动摘要、自验记录与结果、影响面说明）。
- **Proof**：实现与自验记录绑定 work_branch + current_head。
- **回退根因**：开发中的内部迭代（实现问题自修复）**不算回退**（#73：节点内部 REVISE 不计额度）；本 Stage 接收下游一切实现类回退。
- **完成判定**：自验通过且 dev handoff 完整。

### 3.4 Review — 独立审核

- **目的**：由独立会话审核实现与冻结方案/baseline 的一致性。
- **输入**：dev handoff + 实际 workspace/branch/HEAD。
- **专业输出**：review proof——结论（approve / request-changes）、逐条 findings、**每条 finding 的根因分类**（dev / design / requirements）、verified branch/HEAD。
- **Proof**：review proof 绑定 verified workspace/branch/HEAD；审核会话与开发会话独立（不变量 2）。
- **回退根因**：request-changes 时按每条 finding 的根因路由：实现 → **Dev**、设计 → **Design**、需求 → **Requirements**；未标注或确实无法分类的 finding，默认由 **Dev** 承接（Dev 判断属设计/需求问题后可再报告，由 Controller 按新根因再次路由，仍消耗该次回退额度）。
- **完成判定**：approve 且 review proof 落盘。

### 3.5 Test — 独立测试

- **目的**：由独立会话验证行为满足 baseline 验收标准。
- **输入**：review 结论为 approve 的 HEAD 所对应 workspace。
- **专业输出**：test proof——执行结果、与验收标准的逐条映射、执行环境、失败项根因分类（dev / design / requirements）、verified branch/HEAD。
- **Proof**：test proof 绑定**实际执行验证**的 HEAD，不得引用未验证的 HEAD。
- **回退根因**：与 §3.4 相同的根因路由规则。
- **完成判定**：baseline 全部验收标准有对应通过结果，test proof 落盘。

### 3.6 Human Acceptance — 人工验收

- **目的**：人工对交付成果做正式业务签收。这是主链上唯一的固定人工业务节点；**AI 不代签**。
- **输入**：acceptance package——本 Run **实际产生**的前置记录引用（requirements baseline、design package、dev handoff、review proof、test proof）+ Integration Checkpoint 结果（规则见 §7、§8.3）。**存在性分层（v0.1.9）**：`dev_handoff` 与 checkpoint 恒必备；其余四类允许缺失，但每一处缺失必须在 `assembled.evidence_gaps` 声明原因并经**人工知情批准**——缺失不得用伪造评审/测试记录填补。
- **输出**（人工，非 Role）：acceptance decision——`accept` / `reject` / `conditional_pass`（M2 严格三态；`reject` 必须附 feedback 及其根因指向；`conditional_pass` 必须附优化意见 feedback）。
- **Proof**：acceptance proof——验收人、结论、时间、verified HEAD。
- **回退根因**：reject 按 feedback 根因路由（默认 **Dev**；暴露设计/需求问题按根因回对应 Stage）。**人工打回不消耗自动回退额度**，但计入 Run 历史。
- **特殊语义（M2）**：有条件通过使用 `conditional_pass`——基线已做对，优化意见留给下次定义，不改当前基线。**禁止**用历史 `USER_ACCEPTED` / `user_accepted`（知情接受未达标）冒充有条件通过。
- **完成判定**：`accept` 或 `conditional_pass` 记录落盘，产生 acceptance proof。

### 3.7 Closeout — 收口

- **目的**：只整理、冻结、交付；不重新开发、测试或审查。
- **输入**：通过的 acceptance proof + 本 Run 全部记录。
- **专业输出**：closeout summary——交付清单、冻结记录、**验收决议（`accept` / `conditional_pass`，必须保留）**、遗留事项（有条件通过的优化意见）。
- **Proof**：closeout summary + 最终集成结果（PR 编号 / merge commit 至少其一）。
- **回退根因**：**无回退出口**。若发现交付物与 Proof 不符，属完整性违约，升级人工处理，不作为回退。
- **完成判定**：交付完成，Run 归档（记录保留要求见 §7/§8）。`conditional_pass` 是合法交付决议：不得改当前基线，也不得洗成普通 `accept` 而丢掉优化遗留（M2 / 公共契约 §6）。

## 4. 回退与升级语义

### 4.1 根因路由

| 根因分类 | 回退目标 | 典型来源 |
|---|---|---|
| 需求/范围问题 | Requirements（§3.1） | review/test 发现范围错、验收标准错、baseline 歧义 |
| 设计问题 | Design（§3.2） | review/test 发现方案不可行、接口不成立 |
| 实现问题 | Dev（§3.3） | review request-changes、test 失败的常规缺陷 |

判定纪律：**产生 findings 的 Role 必须给出根因分类**（这是专业结果的一部分）；Controller 按分类路由，不重估专业判断。同一 findings 允许多根因并存，但**一次回退只执行一条回退边、消耗 1 点额度**：Controller 按根因优先级选择本次回退目标（requirements > design > dev，先修上游）；其余 findings 原样保留在记录中，由回退重做后的下一轮 review/test 复验（边级计数语义对齐 #73 与设计原则 11 的 `countRound`）。

### 4.2 自动回退额度

- 默认额度：**3 / Run**（语义对齐 #73：额度统一解释为自动回退额度，限制的是 Controller 的自动路由能力）。
- 计数原则：
  - 首次执行任何 Stage 不计；
  - review / test 触发的回退边：**消耗额度**；
  - Dev 内部迭代（自修复）：不计；
  - 挂起（AWAITING / WAITING_HUMAN / PAUSED）不计；
  - 技术重试（会话崩溃、工具故障重跑）不消耗业务额度；
  - 人工触发（Decision / Acceptance 打回）不消耗自动额度，但显式记录；
  - Human Decision 之后额度是否追加/重置，必须在 Decision Record 中显式记录，不得隐式恢复。

### 4.3 额度耗尽行为

额度耗尽且最新专业结果仍要求回退时：

1. 原 Outcome **原样保留并持久化**，不篡改、不降级为失败；
2. Controller 不执行该自动回退边；
3. Run 进入挂起：`WAITING_HUMAN`，reason = `MAX_ROUNDS_REACHED`（对齐 #77/#73；**不是** legacy 的 `FAILED_MAX_ROUNDS` 终态）;
4. 人工决策包必须展示：原 Outcome、历史尝试、剩余问题、继续的成本/收益/风险、可选方向（接受当前结果 / 追加额度 / 按根因回退 / 停止 / 派生新 Run）。

### 4.4 升级（区别于回退）

两类事件走升级而非回退：额度耗尽（§4.3）与完整性违约（Proof 与交付物不符、Closeout 发现证据链断裂）。升级保留全部现场，决策权交人工。

## 5. Human Decision 与 Human Acceptance 边界

### 5.1 概念边界（对齐 #72）

| 维度 | Human Decision（受控人工决策） | Human Acceptance（人工验收） |
|---|---|---|
| 回答的问题 | 系统不能替用户做的**方向取舍**：选哪个选项、如何处理 | 交付成果**是否通过/完成** |
| 在主链中的位置 | Stage 内的门（非独立业务节点）：requirements 的固定确认门、design 的条件门、额度耗尽等升级门 | 主链第六阶段的固定业务节点 |
| 触发 | 固定门必然触发；条件门命中判据才触发；升级时必然触发 | 到达即触发，唯一且必须 |
| 记录 | Decision Record（不可覆盖），注明选项与理由 | Acceptance Proof（验收人/结论/时间/HEAD） |
| 打回语义 | 结果枚举如 `BASELINE_UPDATED`：目标/范围/硬要求改变 → 回 Requirements 生成新 Revision | reject 打回，按 feedback 根因路由 |
| 挂起表现 | WAITING_HUMAN（持久化要求见 #72，映射见 §7/§8） | WAITING_HUMAN |

### 5.2 Design 条件门判据

`decision_required=true` 当且仅当命中下列之一（Role 报告命中情况，Controller 据此挂起，不重估专业判断）：

1. 存在多个可行方案且权衡实质（成本/风险/架构方向），又无既有决策或契约可引用；
2. 方案引入新的对外契约、新依赖或破坏性变更；
3. 方案与既有决策/契约冲突，或需要推翻既有决策；
4. 出现安全、数据、权限等高风险面的新决策点。

未命中 → 自动推进，不打扰用户（#72：默认自动推进，不得因一般不确定性随意升级）。

### 5.3 决策包要求

任何 Human Decision 必须向决策者提供：目标、当前状态、决策点、候选项、各选项的成本/收益/风险/影响、推荐理由（对齐 #72）。决策缺失或超时 → 保持挂起，**不得由 AI 代答**。

### 5.4 禁止事项

- 禁止 AI 代签 Decision Record 或 Acceptance Proof；
- 禁止改写 baseline / Outcome 制造 PASS（含用 `USER_ACCEPTED` 以外的任何方式表达「知情接受」）；
- 禁止把本应回 Requirements 的范围变更当作 Design/Dev 内部决策处理（Human Decision ≠ 修改 Baseline）；
- 禁止将 Acceptance 当 Decision 用（跳过验收直接做方向裁决），或反之。

## 6. Outcome / Routing 兼容原则

### 6.1 Producer / Router 分离

- **Role = Outcome Producer**：只报告本 Stage 专业结果（结论、findings、根因分类、证据）；
- **Controller = Router**：解析专业结果，依 §3/§4 决定前进、回退、挂起、升级；
- **Role 不得输出 `next_node` 或任何拓扑目标字段**；路由意图只能由 Controller 判定。

### 6.2 专业结果与流程状态两层分离

- 合法的非 PASS 专业结果（review 的 request-changes、test 的失败项、design 的 decision_required）**不是 failure**，不得为适配执行器状态机而篡改；
- 技术执行失败（会话崩溃、工具不可用）与业务结果区分记录；
- 专业结果（Node Result）是权威事实源；Run 层只镜像 Completion 摘要（对齐 #77）。

### 6.3 本契约的专业结果基元

建设主链各 Stage 的专业结果必须可归纳为以下基元（Bootstrap 期间 Controller 可用自有枚举表达，但必须可无歧义映射）：

| Stage | 专业结果基元 |
|---|---|
| requirements | baseline-ready（待人工确认）/ awaiting-human-input（缺口挂起）/ revised |
| design | package-ready / decision-required / requirements-issue（根因回退报告） |
| dev | handoff-ready / blocked（受阻说明）/ design-issue / requirements-issue |
| review | approve / request-changes（逐条 finding 带根因分类） |
| test | pass / fail（逐项带根因分类）/ blocked |
| human acceptance | （人工）accept / reject / user-accepted |
| closeout | delivered |

两类易混结果在此明确：`blocked` 基元仅用于**可恢复的外部/技术条件**（环境不可用、Provider 额度、鉴权失效等），不是业务失败；业务性受阻必须以 `decision-required` 或根因报告表达。节点的业务 `blocked` 结果不等于 Run Lifecycle 的 `BLOCKED` 状态（对齐 workflow-design-principles §3.2/§3.3）。closeout 的 `delivered` 必须携带验收决议（`accept` / `conditional_pass`），它是 Completion 的权威事实来源（§3.7；M2）。

### 6.4 路由动作基元

Controller 的路由动作限定为：`proceed`（前进）/ `rollback(<stage>, <root-cause>)`（回退，受额度约束，一次一条边）/ `await-human(<reason>)`（挂起等人工决策）/ `hold(<reason>)`（Run 进入 `BLOCKED`：可恢复外部/技术条件，不消耗额度，条件恢复后重入同一 Stage）/ `escalate`（升级）。`blocked` 专业结果路由到 `hold`；额度耗尽时 `rollback` 不可用，唯一出路是 `await-human(MAX_ROUNDS_REACHED)`。

### 6.5 悬空禁止

每个可路由的专业结果都必须有明确去向（前进、回退、挂起、升级之一），不得出现「规格提到了结果，但没有任何 route」的悬空状态（对齐 #77）。

### 6.6 与 #77 正式 Runtime 的收敛

#77（Business Outcome Routing 与 Completion Mapping）落地后：

- §6.3/§6.4 的基元映射为正式 Outcome field path + route + `countRound` 声明（是否消耗额度，对齐 #73）；
- 字段命名以 #77 实现为权威，本契约只保留产品语义；
- 映射必须完整且不丢历史（Bootstrap 期间的 Run 记录仍可追溯）。

---

## 7. Portable Run / Workspace Contract

### 7.1 Portable Run Identity（最小字段集）

每个 Run 自始至终携带以下最小身份字段（与 #103 列举一致）；七类交接记录的信封全量内嵌它（§8.2）：

| 字段 | 语义 |
|---|---|
| `run_id` | 本 Run 的稳定标识，Profile 生成，Run 存续期不变 |
| `issue_or_task_identity` | 驱动本 Run 的 issue/任务标识 |
| `workspace_id` | 本 Run 的隔离 workspace 标识 |
| `repository` | 目标仓库 |
| `base_ref` | 起点 ref（如 main） |
| `base_commit` | 起点 commit（开工时 target 的 HEAD） |
| `work_branch` | 本 Run 的工作分支 |
| `current_head` | 工作分支当前 HEAD，随 Run 推进更新 |
| `stage` | 当前 Stage（§3 七者之一） |
| `attempt` | 当前 Stage 执行轮次（从 1 起） |

映射承诺：#79（Logical Run / Snapshot）落地后，`run_id` 映射 `logical_run_id`，其余字段映射 Snapshot 对应字段；映射必须可追溯，历史 Dogfood Run 不得因字段调整而丢失（#103 纪律：调整需有映射，不丢历史）。

### 7.2 Workspace 规则

- 默认 **`ISOLATED_WRITE`**（消费 #93）：每个 Run 使用独立 branch + 独立 worktree；禁止在共享 main cwd 中直接开发；
- 同一 Run 的 requirements/design/dev/review/test/accept 记录引用**同一 workspace lineage**（同一 `workspace_id` + branch 谱系）；
- 多 Agent 并行时不同 Run 的 workspace 相互隔离，避免同片代码混写；跨 Run 合流走 Integration Checkpoint（§7.3）；
- Profile 差异只允许存在于 workspace 的创建/清理机制，不允许存在于隔离语义本身。

### 7.3 Proof 绑定与 Integration Checkpoint

- Proof 绑定沿用仓库既有命名：`verified_branch` / `verified_head`（对齐 equivalence-checklist 维度 5 约定）；workspace 关联由信封 `run.workspace_id` 承载（§8.2）；Proof 只对 `verified_head` 有效；
- **Integration Checkpoint**：最终集成（PR/merge）前执行——`target_advanced` 必须由 Controller **从实际仓库状态计算**（比较 target 当前 HEAD 与 `base_commit`），不得信任产生者自报；若 target 已前进，必须 sync 后**重跑受影响的 Proof**（至少 review/test；acceptance package 重组后才可签收）；
- checkpoint 结果记入 acceptance package 的 `assembled.integration_checkpoint`（§8.3）。
- **判定时点（WFM-80）**：checkpoint 与 Proof 绑定的**对比基准按签收时点分流**——
  - **签收前**（`status != decided`）：Proof `verified_head`/`verified_branch` 与 checkpoint `target_head_at_check` 均须对得上**实时**实况；target 前进即须重新执行 checkpoint 并重跑受影响 Proof。此前置不放松。
  - **签收后**（`status = decided`）：人工签收的对象是呈递时的证据快照，**主干后续正常前进不得使已签证据失效**。此时 Proof 绑定与 checkpoint 不变量比对 `payload.verified_head`/`verified_branch` 自身，不再与实时 target 相等比对。
  - **实质变化安全阀**：签收后仍须检查本任务**声明的交付范围**（`dev_handoff.payload.changes[].area`）是否已被后续 target **删除**。仅「被删除」构成实质变化，须新开 attempt 重跑并重新签收；**内容漂移不算**（主干持续演进下属常态）。交付范围取自声明而非 `git diff`：diff 只说明分支碰过哪些文件，不说明本任务交付了什么。声明中的**目录**不展开为交付文件（目录表示「涉及这一带」而非交付物）；行内说明（括号）须**先剥后拆**且只剥紧跟分隔符/串尾的行尾说明——说明文字本身可能含分隔符，先拆会把真路径切碎；路径自带的括号（如 `foo(bar).mjs`）必须保留。解析不出真实文件的**声明条目数**应在结论中如实报出（按 `changes` 条目计，不按候选路径计——裸名前缀补全会产生派生候选而虚增数字）。
  - **不可得不得判绿**：实况或交付范围不可计算时，结论须显式标注「未评估」，不得静默呈现为通过。

### 7.4 与 #93 的映射声明

`ISOLATED_WRITE` 与 workspace/branch 隔离是 #93 Workspace/Resource Isolation 的 Bootstrap 前身：#93 Runtime 落地后，隔离强制职责移交 Runtime，`workspace_id` 映射 #93 的 workspace 标识；本节语义不与 #93 最终模型冲突，字段以其为权威。

## 8. Portable Handoff / Evidence Package

### 8.1 七类记录

两个 Profile 在每个 Stage 产出的可审计交接/证据包使用统一 schema：

| 记录类型 | 产生 Stage | 作用 |
|---|---|---|
| `requirements_baseline` | requirements | 冻结需求基线 + 人工确认记录 |
| `design_package` | design | 方案 + 决策点 + Decision Record |
| `dev_handoff` | dev | 改动摘要 + 自验记录 |
| `review_proof` | review | 独立审核结论 + findings（带根因分类） |
| `test_proof` | test | 独立测试结果 + 验收标准映射 |
| `acceptance_package` | human acceptance | 证据汇总 + 人工验收决策 |
| `closeout_summary` | closeout | 交付清单 + 集成结果 + 保留声明 |

这七类是 #78 Formal Records 的**兼容前身**：#78 落地后，Revision/依赖链/证明失效以 #78 为权威，本节记录映射过去，不丢历史。

### 8.2 统一信封

每份记录 = 信封 + payload。信封字段：

| 字段 | 语义 |
|---|---|
| `record_type` | 七者之一 |
| `record_version` | 记录 schema 版本（以文档头版本行为准，见 §9.3）。**前移规则（v0.1.9 明确）**：仅在会让已入库记录**失效**的破坏性变更时前移；纯放宽（新增可选字段、收窄必填）不前移，以免 `.agent-runs/` 在盘记录与 examples 突然全部校验失败。当前仍为 `v0.1.8` |
| `created_at` | ISO 8601 时间 |
| `produced_by` | 产生者 Role/会话标识 |
| `run` | §7.1 portable run identity 全量内嵌 |

信封保证每份记录自带 run/workspace/source HEAD 关联（#103 要求）；`record_type` 与 `run.stage` 必须按 §8.1 的映射一一对应（如 `review_proof` 记录的 `run.stage` 必须为 `review`）。

### 8.3 payload 要素

必选/可选字段以 §8.4 schema 为准；语义要点：

- **requirements_baseline**：三要素 + **整体 `outcome`**（`baseline_ready` / `awaiting_human_input` / `revised`，§6.3 基元）+ `gaps`（缺失必须显式，不得编造）+ 澄清决策 + 状态机 `draft` → `confirmed`（`confirmed` 必须含 `baseline_revision` 与人工确认记录，且**无残留 gaps、验收标准非空、goal/scope 非空**；`draft` 不得作为下游冻结输入）；`outcome=awaiting_human_input` 必须带非空 `gaps`，`outcome=baseline_ready` 必须无残留 gaps；
- **design_package**：summary + **整体 `outcome`**（`package_ready` / `decision_required` / `requirements_issue`，§6.3 基元）+ `decision_required` 标记；门状态机两态：**命中条件门且未决 ⇒ `outcome=decision_required`**（schema 双向约束）且必须附非空 `decision_required_reasons`（§5.2）与 **`decision_request` 待决包**（question / options≥1 / recommendation，§5.3），Controller 挂起呈递该包；**人工决策记录后 ⇒ 翻转为 `package_ready`**，`decision` 与 `decision_request` 并存（裁决上下文 + 已决记录），Decision Record 仅允许出现在命中条件门的 package 上，且**已决 package 必须保留裁决时呈递的 `decision_request`，`chosen` 必须属于 `decision_request.options` 呈递候选集**（schema 强制并存，Controller 校验候选集一致性，§5.3）；`requirements_issue` 为根因上报，由 Controller 按 §4.1 路由；
- **dev_handoff**：改动摘要 + **整体 `outcome`**（`handoff_ready` / `blocked` / `design_issue` / `requirements_issue`，§6.3 基元）+ 自验清单；`outcome=blocked` 必须附 `blocked_reason`（供 `hold(<reason>)` 路由与恢复判定）；`outcome=handoff_ready` 要求自验清单非空且无 fail/blocked 项（§3.3 完成判定）；`design_issue`/`requirements_issue` 为根因上报，由 Controller 按 §4.1 路由；
- **review_proof / test_proof**：结论 + 逐项 findings（带根因分类 dev/design/requirements，§4.1）+ `verified_branch`/`verified_head` + `independent_session=true`（不变量 2，review 与 test 同样要求）；条件约束：`request_changes`/`fail` 必须至少含一条 finding；`pass` 必须带非空且逐项全 pass 的验收映射；`blocked` 必须带 `blocked_reason`（供 `hold(<reason>)` 路由与恢复判定，§6.4）；
- **acceptance_package**：`assembled`（**五类前置记录引用**：baseline / design package / dev handoff / review proof / test proof + checkpoint 结果）+ 人工决策状态机（`awaiting_decision` → `decided`，两态字段互斥；`decided` 必含 `verified_branch`/`verified_head`；`reject` 必含 `feedback` 与 `rejection_root_cause`；AI 不得代签）。`assembled.integration_checkpoint` 为结构化记录：`target_ref` / `target_head_at_check` / `target_advanced` / `proofs_state`（`target_advanced=true` ⇒ `proofs_state=rerun_completed`，§7.3 可机检）。Controller 在**呈递或签收前**必须校验证据链：① 各引用记录 `record_type` 与产生 Stage 正确；② `accept` 与 `conditional_pass` 均要求 review `verdict=approve` 且 test `verdict=pass`；`conditional_pass` 另须 `feedback` 记录优化意见（M2；**禁止**用历史 `user_accepted`/未达标知情接受冒充有条件通过）；③ 全部引用同 Run / 同 workspace lineage（标识字段非空才可比较）；④ 各 Proof `verified_head` 与**当前 HEAD**一致（否则按 §7.3 重跑）；**已签收（`status=decided`）时改与 `payload.verified_head` 签收快照一致**，并按 §7.3 检查声明交付范围是否已被 target 删除；⑤ 引用 baseline `status=confirmed` 且无残留 gaps；⑥ 引用 design `outcome=package_ready`（命中过条件门的必须已带 Decision Record 与呈递时的 `decision_request`，且 `chosen` 属于呈递候选集）；⑦ 引用 dev `outcome=handoff_ready`；⑧ test `acceptance_mapping` 与引用 baseline 的验收标准逐条**完整且无重复**对应（防漏测项；`user_accepted` 场景下该项为「完整映射 + 已知差异说明」）；⑨ 引用 review/test 的 `produced_by` 必须与引用 dev handoff 的 `produced_by` 不同（§2 不变量 2 的机器可校验形式，配合各自 `independent_session=true`）——任一不满足即不得呈递或签收；
  - **存在性分层（v0.1.9，CHORE-110）**：`assembled` 的恒必填只有 `dev_handoff_ref` 与 `integration_checkpoint`；其余四类引用允许缺失，缺失时须⑩ 在 `evidence_gaps` 逐类声明（键集合与「未提供的引用」**精确相等**——漏报＝静默绕过评审，多报＝谎称缺失，均拒），⑪ 每条声明带 `reason` + 人工 `acknowledged_by` + `acknowledged_at`，且 `acknowledged_by` **不得等于本记录 `produced_by`**（§5 禁 AI 代签的机检形式），⑫ `status=decided` 时须带 `decided_by_evidence`（签署的可核对来源，否则 `decided_by` 只是不可核对的断言）。②/⑤/⑥/⑧/⑨ 对**已声明缺失**的一侧转 N/A，对其余仍照常生效；**五类齐全时不得声明缺失**，正式路线口径一字不降。**明文禁止**为通过校验伪造 `review_proof` / `test_proof` 或冒充独立评审——缺证据只有「声明缺失 + 人工知情批准」一条合法出路；
- **closeout_summary**：交付清单 + 集成结果（PR / merge commit 至少其一）+ **`acceptance_package_ref`（必须指向已 `decided` 的验收包）** + `acceptance_outcome`（`accept` / `conditional_pass`）+ `records_retained=true`。Controller 归档前双重校验：① 引用包 `status=decided`；② 引用包 `decision` ∈ {`accept`, `conditional_pass`} 且与 `acceptance_outcome` 一致——引用包 `decision=reject` 时**不得归档**，按 §3.6 打回根因路由。
- **写入路径强制（WFM-73）**：**签收**（写 `acceptance_package` 且 `status=decided`）与**收口**（写 `closeout_summary`）两类写入，在落盘前**自动**执行上述整链校验；任一判定不通过即拒写，目标记录不落盘、`index.json` 与 `run.json` 均不更新。时点口径按 §7.3：**签收按签收前口径（实况）**，**收口引用已签包按签收后口径（签收时点快照）**。**呈递**（写 `awaiting_decision`）不触发自动校验，其校验仍由人工或 CLI（`scripts/cwf-evidence-verify.mjs`）承担——「不跑命令就无法跳过校验」只覆盖签收与收口两个时刻，不得据此宣称呈递前也已被机器保证。

### 8.4 Schema、示例与机械校验

- Schema 真源：`docs/design/construction-workflow/handoff.schema.json`（JSON Schema draft-07）。该文件同时是插件分发资产 `dist/handoff.schema.json` 的来源。

  **Run 侧副本与解析顺序（WFM-79）**：Run 在初始化时把 schema 复制一份到 `.agent-runs/<run_id>/handoff.schema.json`，此后**全程冻结**——规范升级不会中途改变正在跑的 Run 的判定规则，其他 Run 的初始化也不会覆盖它。校验时按以下顺序取来源，采用第一条**来源可验证**的：

  1. **Run 私有副本**（存在即用；冻结是设计意图，不再与真源实时比对）；
  2. **插件分发资产** `dist/handoff.schema.json`——本仓内若 `docs/` 真源同时存在，须与其**哈希一致**才采用，不一致则跳过并告警（否则只是把影子副本从共享目录挪到 dist）；
  3. **仓库 docs 真源**（本仓权威；外仓库无插件资产时的兜底）；
  4. 全部不可用 → **fail closed**，报错并指明是插件安装异常还是仓库缺文件，不降级、不猜测。

  **溯源与历史 Run**：副本的来源级别、插件版本、资产 SHA-256、建立时间**与副本同步落盘**在 run 目录的 `handoff.schema.provenance.json`，并由 `cwf-run-init` 一并写入该 Run 的 `run.json`（`handoff_schema` 字段）；不写记录信封，因此不影响 `record_version`。同步落盘的原因：若只写 `run.json`，一旦初始化在「写完副本、尚未写 run.json」之间中断，重试就会把这份孤立副本当成已冻结，却再也说不出它来自哪版规则。此类**有副本无溯源**的孤立副本会被识别为未完成初始化并报可恢复错误（重建，或以 `--adopt-orphan-schema` 显式领养并要求人工确认），不静默产出溯源失真的记录。**溯源记录本身也要校验**：复用前须字段齐全（`source` / `frozen_at` / `sha256`），且记录中的哈希与当前副本字节一致——空对象、缺字段或哈希不符一律视为不可采信并报可恢复错误（哈希不符同时意味着副本在冻结后被动过），不得据此沿用旧版本与旧冻结时间。**三个环节的适用范围要分清**：`cwf-run-init` 遇到不可采信来源时**阻断并给出恢复指令**；该指令中的 `--adopt-orphan-schema` 对**孤立副本与哈希不符两种情形都有效**（二者进入同一套领养逻辑），不会出现「按提示加了开关仍报同样的错」；而日常的 `cwf-record write/check` **不阻断**——它按副本内容继续校验，但会把「来源不可核实」显式告警出来，不让无效旁车被悄悄折叠成无旁车。**归属不得编造**：领养保留副本字节，只有字节与当前真源一致时才把来源归到当前层级；不一致时来源记为 `unknown`、插件版本置空，并在 `run.json` 留下 `adopted_orphan` 与 `source_verified: false`。**版本必须与副本实际来源同源**：取资产所属插件包的版本，而不是另找「第一个有版本的包」。**共享的 `.agent-runs/schema/` 不再是校验来源，也不再由 `cwf-run-init` 写入**——它是旧的影子副本位置：每次初始化都用当时快照覆盖一次，导致校验依据取决于「谁最后初始化了 Run」。历史 Run（建副本机制之前建立、无私有副本）按上述第 2/3 级回落校验，并**标注为「非冻结校验」**：当时代的规则已不可追溯，补造副本等于伪造溯源，该结论不得作为「按当时代规则通过」的合规依据。

- 示例：`docs/design/construction-workflow/examples/01…07-*.json`（七类各一；取材于本契约开发 Run 的真实场景，其中 review/test/acceptance/closeout 为 **schema 演示值**，不代表本 Run 已发生对应的独立审核、测试或人工签收记录），另有 `08-acceptance-package-lightweight.json`——验收包**存在性分层**（契约 §3.6/§8.3）的轻量档变体示例，同样为演示值。示例链统一绑定到 **v0.1.1 内容完成点 HEAD（`c8d8625`）**：patch 级修订不前移示例链的 HEAD 绑定（各记录 `record_version` 按 §8.2 前移规则处理——**纯放宽不前移**，破坏性变更才前移；`run.current_head`/`verified_head` 始终钉扎），仅 major/minor 语义变更时重新生成示例链
- 机械校验（可执行验证）：

```bash
npm_config_cache=.scratch/npm-cache npx --yes ajv-cli@5 validate \
  -s docs/design/construction-workflow/handoff.schema.json \
  -d "docs/design/construction-workflow/examples/*.json"
```

### 8.5 保留要求

Closeout 归档时，七类记录与全部 Proof 必须保留并可按 `run_id` 检索（对应 closeout 的 `records_retained`）；删除或清理归档记录属完整性违约，走 §4.4 升级，不作为回退。

## 9. 一致性矩阵、引用规范与冻结

### 9.1 关联 issue 一致性矩阵

| 关联 issue | 方向要点 | 契约对齐位置 | 差异说明 |
|---|---|---|---|
| #71 全局《工作流设计原则》 | 已落地：`docs/design/workflow-design-principles.md`（原则 10 人工验收业务阶段、原则 11 自动回退额度、Run Lifecycle、Node Outcome / Completion Type） | §3.6/§3.7（原则 10）；§4.2/§4.3（原则 11 同义）；§6.3/§6.4（Lifecycle `BLOCKED` 与节点业务 `blocked` 的区分、Completion 权威事实）；§8 | 无冲突：本契约是该原则在「建设」模板上的业务实例化；通用措辞以原则文档为权威，实现字段以各 Runtime issue 为权威 |
| #77 Business Outcome Routing | 技术执行与业务结果分离；Producer/Router 分离；禁止 `next_node`；Node Result 权威；额度耗尽保留原 Outcome | §6 全节；§4.3 耗尽行为（`WAITING_HUMAN + MAX_ROUNDS_REACHED`） | 兼容 shim 而非分叉：Bootstrap 期 Controller 使用 §6.3/§6.4 基元枚举驱动；#77 落地后按 §6.6 映射为正式 field path + route + `countRound`，字段名以 #77 为权威 |
| #72 受控人工决策 | Decision（方向取舍）与验收（是否通过）解耦；默认自动推进；决策包要素；Decision Record 不可覆盖；`BASELINE_UPDATED` 回基线；`USER_ACCEPTED` 不改写 baseline | §5 全节；§3.1 固定门；§3.2 条件门；§3.6 `USER_ACCEPTED` | 无冲突：本契约把 #72 框架能力实例化到建设主链固定位置（requirements 确认门 + design 条件门），不设独立 Decision 业务节点，符合「Decision 是框架能力」原则 |
| #73 自动回退额度 | 额度统一解释为自动回退额度；路径显式声明是否消耗；初次执行/内部 REVISE/WAITING_HUMAN/技术重试不计；人工触发显式记录；额度只限制自动路由 | §4.2 计数原则；§4.3 耗尽行为 | 无冲突：契约默认额度 3 来自 #102 决断；`countRound` 等字段名由 #73 实现定，契约只保留产品语义 |
| #78 Formal Records / Provenance | 正式记录版本、依赖链与证明失效 | §8 全节；§7.1 映射承诺 | 兼容前身而非平行模型：七类记录是 #78 的轻量前身；#78 落地后 Revision/依赖链/证明失效以 #78 为权威，映射迁移不丢历史 |
| #93 Workspace / Resource Isolation | Logical Run 工作区与共享资源隔离 Runtime | §7.2 `ISOLATED_WRITE`；§7.4 映射声明 | Bootstrap 先行：以 Profile 层 worktree/branch 纪律提前实现隔离语义，不等 #93 Runtime；#93 落地后强制职责移交 Runtime，`workspace_id` 映射其 workspace 标识 |

补充关联：#79（Logical Run/Snapshot）在 §7.1 有映射承诺（`run_id` → `logical_run_id`）；#102 A1–A5 为上表全部行的共同决断源。

**结论：六个关联 issue 逐项对齐，无未解释冲突。**

### 9.2 双 Profile 引用规范

1. DSH Profile（#105）与 External Profile（#104，Codex/Cursor）**只通过引用本契约获得业务语义**：Stage 语义、Role 职责、Handoff/Proof 类型、workspace/HEAD 要求、回退根因、Human Acceptance 规则；
2. 禁止任一 Profile 复制契约正文片段到自身文档后独立维护；引用允许摘要 + 指向本文件小节锚点；
3. 禁止 Profile 私有扩展业务语义：执行器差异只允许存在于调用/挂起/恢复/工具映射（Adapter 层）；认为语义不足时，走 §9.3 修订本契约，而不是在 Profile 侧先做；
4. External Profile 的 runbook（#104）是「如何把契约映射到 Codex/Cursor 工具环境」的说明，不是第二份业务定义；
5. 发现某 Profile 行为与本契约冲突时，以本契约为准裁决（§0 冲突裁决顺序）。

### 9.3 冻结与修订规则

- 本版冻结标记以**文档头版本行**为单一事实源（初次冻结 2026-08-30；后续 patch 逐条记入下方版本历史，不再在此重复版本号以免脱节）；
- 修订必须：① 在本节追加版本历史行（版本、日期、动机、关联 issue）；② 与受影响 Runtime issue（#77/#72/#73/#78/#79/#93）重新对齐矩阵（§9.1）；③ 先改契约、后改 Profile，禁止 Profile 先行分叉；
- Runtime 字段调整纪律（继承 #103）：#77/#78/#79/#93 落地导致的字段命名调整，必须提供**新旧映射**且历史 Dogfood Run 可追溯，不丢历史；
- 冻结解除条件：仅当主链结构、人工门、额度语义任一发生变化时升 major 版本；措辞/示例修正升 patch。

版本历史：

| 版本 | 日期 | 变更 | 关联 |
|---|---|---|---|
| v0.1 | 2026-08-30 | 初版冻结：主链语义、Run/Workspace、七类交接包、一致性矩阵 | #112 #113 #114 |
| v0.1.1 | 2026-08-30 | Codex Review 修复：`blocked` 路由（`hold` → Run `BLOCKED`）、`USER_ACCEPTED` 保留到 closeout、多根因单边回退计数、schema 九处条件收紧、示例链一致性修正 | PR #115 Review |
| v0.1.2 | 2026-08-30 | Codex Review 修复（二/三）：dev/design 增加整体 `outcome` 基元与一致性双向约束、`handoff_ready` 自验非空约束、closeout 引用决策一致性规则、`record_type`↔`run.stage` 绑定、示例链 decided 修正 | PR #115 Review |
| v0.1.3 | 2026-08-30 | Codex Review 修复（四/五）：requirements 整体 `outcome` 基元与缺口条件、confirmed 分支完整性收紧（无 gaps、要素非空）、全部 `verified_*` 绑定非空约束、acceptance 证据链五项 Controller 校验 | PR #115 Review |
| v0.1.4 | 2026-08-30 | Codex Review 修复（六）：证据链校验扩展上游完成态（baseline confirmed / design package_ready / dev handoff_ready）与验收映射完整覆盖、acceptance `verified_head` 补非空（上轮尾逗号漏网）、Run identity 8 字段与签名/引用/集成标识类字段全面非空约束 | PR #115 Review |
| v0.1.5 | 2026-08-30 | Codex Review 修复（七）：design 门状态机改两态——未决 ⇒ outcome=decision_required，已决 ⇒ 翻转 package_ready 并保留 Decision Record 作过门证据（消除已决 gated package 永久无法验收的死锁）；user_accepted 例外通道——允许 fail/blocked 证据链知情接受但必须附 feedback 说明差异（§3.6 路径可达，无需伪造证据） | PR #115 Review |
| v0.1.6 | 2026-08-30 | Codex Review 修复（八）：acceptance 证据链第 ⑨ 项（review/test 的 produced_by 必须异于 dev 产生者）、feedback/ blocked_reason 非空白约束、decision options ≥1 且 name 非空、全部字符串列表项拒绝空白项、§9.3 冻结标记改为以文档头为单一事实源 | PR #115 Review |
| v0.1.7 | 2026-08-30 | Codex Review 修复（九）：design 新增 `decision_request` 待决决策包（question/options/recommendation，§5.3），与已决 `decision` 分离并存——pending 门挂起时人工可见完整候选方案；`integration_checkpoint` 结构化（target_advanced ⇒ proofs_state=rerun_completed 可机检）；§8.2 record_version 行改为引用文档头单一事实源 | PR #115 Review |
| v0.1.8 | 2026-08-30 | Codex Review 修复（十，收口轮）：checkpoint `target_advanced` 须由 Controller 从实际仓库状态计算（§7.3）、已决 gated package 强制保留 `decision_request` 且 `chosen` 属呈递候选集（§5.3 防换选项）、`tradeoffs` 非空白；**范围外加固类建议登记为遗留事项（另建 issue）** | PR #115 Review |
| v0.1.9 | 2026-09-19 | CHORE-110 验收包**存在性分层**（纯放宽，`record_version` 保持 `v0.1.8` 使在盘 453 个记录与 examples 不失效）：`assembled` 恒必填收窄为 `dev_handoff_ref` + `integration_checkpoint`，其余四类引用可缺但须在 `evidence_gaps` 声明并附人工知情批准（§3.6、§8.3 新增 ⑩⑪⑫）；明文禁止伪造评审/测试记录；§8.2 明确 `record_version` 前移规则 | CHORE-110（DT-01 裁定 A·b3） |
| v0.1.10 | 2026-09-19 | 追加 §9.6「#105 Bootstrap shim 收敛记录」：九项 shim 逐项回写正式机制落点与 main 落地证据，`construction-bootstrap` 执行 Profile 随 #82 正式 Built-in（`wf-construction-full-feature`）落地退役。**纯收敛事实回写，不改主链结构、人工门与额度语义**（§9.3 冻结解除条件未触发） | #102 #105 #82 |

### 9.4 #103 九条验收清单证据映射

| #103 验收标准 | 证据小节 |
|---|---|
| 一份共享 Portable Contract 完整覆盖建设主链 | §2（主链与不变量）+ §3（七 Stage） |
| 明确各 Stage 输入、专业输出、Proof、回退来源 | §3.1–3.7（每节四要素） |
| 明确 Human Acceptance 与 Human Decision 边界 | §5.1–5.4 |
| 明确 worktree/branch/HEAD/Integration Checkpoint | §7.2、§7.3 |
| 明确 Dogfood portable run identity | §7.1 |
| 明确七类交接/证据包 | §8.1–8.5 |
| 与 #71、#77、#72、#73、#78、#93 无产品语义冲突 | §9.1（逐项矩阵，无未解释冲突） |
| DSH/External Profile 只引用本 Contract，不复制语义 | §0 纪律 + §9.2 |
| #105 可直接消费，不重新定义语义 | §9.5 |

### 9.5 #105 可消费性核验

#105「DSH Dogfood 验收」11 项逐项对应契约小节：

| # | #105 验收项 | 契约小节 |
|---|---|---|
| 1 | Requirements baseline + 人确认 | §3.1 + §5.1（固定门） |
| 2 | Design | §3.2 |
| 3 | Dev 在独立 worktree | §3.3 + §7.2 |
| 4 | Review 独立验证 | §3.4 + §2 不变量 2 |
| 5 | Test 独立验证 | §3.5 |
| 6 | Human Acceptance | §3.6 |
| 7 | Closeout | §3.7 |
| 8 | 至少 1 条业务打回路径 | §4.1 + §4.2（review/test 回退消耗额度） |
| 9 | branch/HEAD Proof | §7.3 + §8.3 |
| 10 | Integration Checkpoint | §7.3 + §8.3（`assembled.integration_checkpoint`） |
| 11 | 最终 PR/merge 按仓库规则执行 | §3.7（Closeout 交付集成）+ §7.3 |

**结论：#105 可直接引用本契约执行 Bootstrap Run，无需重新定义建设工作流语义。**

### 9.6 #105 Bootstrap shim 收敛记录（2026-09-19 回写）

本节是原 `dsh/skills/construction-bootstrap/shim-map.md`（#105 Bootstrap 期「收敛路径唯一索引」）的退役事实回写。
按 §9.3 修订纪律与 shim-map 原「退役纪律 1」执行：**逐项回写本契约 → 再删 shim**。九项依赖的 GitHub issue 现均为 `CLOSED / stateReason=COMPLETED`（非 won't fix），落地证据为 main 祖先提交（已 `git merge-base --is-ancestor` 逐项核对）。

| 契约能力 | 依赖 issue | 原 Bootstrap shim（本 Profile 实现） | 正式机制落点 | main 落地证据 | 处置 |
|---|---|---|---|---|---|
| Business Outcome Routing（§6） | #77 | runbook 解释专业结果基元（旧 §6.3/§6.4），路由判断由 controller 会话执行 | 蓝图 `output.outcomePath` + `outcome` 出边、引擎段路由（`blueprint-schema.md` §4.2） | `9bd93e0`（经 `3b4ca0c` 并入 main） | ✅ shim 退役：runbook 不再解释逐节点路由，改为「引擎驱动」引用 |
| 受控人工决策（§5） | #72 | 会话挂起呈递 + 用户指令恢复；`decision_request`/`decision` 以 JSON 落盘 | `$human-decision` + `ROUTE_HALTED → WAITING_HUMAN` + Decision Package 与追加-only 控制面（`blueprint-schema.md` §2.4） | `047ff8d`（#118 / PR#148） | ✅ shim 退役：记录字段名早已与正式控制面对齐，无历史断链 |
| 自动回退额度（§4.2） | #73 | `cwf-record rollback` 在 run.json 显式记账，超限拒绝 | 边级 `countRound` 声明 + `control.maxRounds` / `maxRoundsExhausted` | `5367283`（#141） | ✅ shim 退役；`run.json.rollback_used` 保留为历史 Run 的记账痕迹，映射到新额度语义 |
| Formal Records / Provenance（§8） | #78 | 七类 JSON 记录 + `cwf-validate` 机械校验 + `.agent-runs` 本地保留 | 不可覆盖 Revision + 依赖链 + 证明失效（`scripts/formal-records.mjs`） | `8399487`（#143）；运行时集成 `03e8b4d` | ✅ shim 退役；v0.1.x 记录可按 `provenance.portable` 重放映射（见 `docs/design/formal-records.md`） |
| Workspace/Resource Isolation（§7.2） | #93 | `cwf-run-init` 建 worktree/branch 纪律；`run.json.workspace_id` | Workspace 注册表与模板策略解析（`scripts/workspace-isolation.mjs`、`c94acf9`）；实施前检查复用确定性判定 | `6e1e590`（引用 #93） | ✅ 隔离强制移交 Runtime；`workspace_id` 映射正式 workspace 标识 |
| Logical Run / Snapshot（§7.1） | #79 | `run.json` 的 portable run identity 十字段 | Logical Run / Execution Segment / Lifecycle / Run Snapshot Revision | `ab827d1`（PR#177，2026-09-08） | ✅ `run_id` → `logical_run_id` 映射成立，历史 Dogfood Run 可追溯 |
| Preflight 探针 | #74 | 无（旧 runbook 前置条件人工核对） | 运行前模型可用性探针；建设蓝图 `preflight` 节点 `mechanical: construction-preflight` | `409532d` | ✅ 从未成为 shim；正式机制已覆盖，人工核对项收敛到 §2 实施前检查机械门禁 |
| 正式内置角色 | #81 | controller 会话 + 独立子会话充当 review/test 证明者 | 12 正式内置角色体系（`dsh/roles/*.md` + `dsh/roles/builtin-roles.json`，随模板编译进 `.generated/*/script.mjs` 的 `ROLE_DEFS`） | `a3628ce`；一致性修复 `611096c` | ✅ shim 退役：角色由模板节点 `profile` 绑定，不再由会话临时充当 |
| Skill/Chat 正式调用入口 | #83 | `construction-bootstrap` skill 触发词 | Skill 调用入口接入统一 Logical Run Runtime；正式内置模板生成 skill `wf-construction-full-feature` | `6e8bd5f`（LOC-015 V3）；文档收敛 `eea83b1` | ✅ shim 退役：入口 = 生成 skill + `wf_run`，触发词由模板 `displayName`「完整功能开发」承接 |

**执行 Profile 收敛（§9.2 引用规范下的落点变更）**：DSH Execution Profile（#105）的运行包装由 `dsh/skills/construction-bootstrap/` 迁移到 #82 正式 Built-in —— 蓝图 `templates/wf-construction-full-feature.json`、生成物 `.generated/wf-construction-full-feature/`、安装态 skill `wf-construction-full-feature`、角色卡 `dsh/roles/*.md`；DSH 轨道命令序列改指 `docs/runbooks/construction-dsh/runbook.md`，External Profile 仍在 `docs/runbooks/construction-external/runbook.md`。本契约的业务语义不因该迁移发生变化。

**保留的历史事实（不删除）**：`docs/design/construction-workflow/examples/*.json` 中 `produced_by: "dsh:construction-bootstrap"` 是 §8.4 所述**取材于本契约开发 Run 的历史示例值**，钉扎在 v0.1.1 内容完成点 HEAD（`c8d8625`），按 §8.4「patch 级修订不前移示例链 HEAD 绑定」保持原样，不作为当前入口。

**收敛后状态**：九项 shim 全部退役；不再存在 `construction-bootstrap` 与正式「建设」两份可见业务模板（#105 Formal Convergence / shim-map 退役纪律 2）。
