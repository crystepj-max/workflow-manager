# 需求分析摘要 · WFM-73

> 输入来源：Multica Task `WFM-73`（`01a0e5f5-d05a-76a6-86f3-f2ca4339fcdb`），任务标题「FEAT-221：签收/收口写入时执行整链证据校验（失败拒写）」。
> 分析时间：2026-12-10（初版，V2）；2026-12-12 增量复核（V3，见 §8）。
> 结论基线：V2 已确认并在 Multica 生效；**V3 待确认（未决产品事项 1）**。

## 1. 输入识别

| 项 | 值 |
|---|---|
| 识别为 | 现有 Multica Task（顺序 1 命中） |
| Task UUID | `01a0e5f5-d05a-76a6-86f3-f2ca4339fcdb` |
| 标识 | WFM-73 |
| 项目 | workflow-manager（`13f74764-12b2-49ea-9723-ee7bd2f2e23e`） |
| 父项 | WFM-71（`01a0e5f2-6d87-7655-b236-fc23649cde52`，GitHub #123） |
| 来源 issue | GitHub [crystepj-max/workflow-manager#221](https://github.com/crystepj-max/workflow-manager/issues/221)（只读，未回写） |
| Multica profile / workspace | `wb-zcode-cloud` / `67df1776-4090-41d7-9281-29d286adeac8` |
| 分析前状态 | `todo`、`low`、**无 `dev-flow.definition.v1` 元数据** |
| 分析后状态（2026-12-10） | V2 已确认写入：`definition_status=defined`、`baseline_version=V2`、`pending_product_decisions=0`、依赖 `["01a0e618-..."]`（WFM-80） |
| 现状（2026-12-12） | 前置 WFM-80 已 `done` 并合入 main `d42861e`；本任务 preflight 实测全通过 |

## 2. 分诊

- 分类：`enhancement`（新增机器保证，非修复已坏功能）。
- 冗余性检查：引擎（`scripts/cwf-evidence-verify.mjs`）已存在，本任务只补「调用时机」，不重复实现引擎；与 WFM-80（第④项时点语义）、WFM-72（schema 文本加固）职责不重叠。
- 历史拒绝检查：`.out-of-scope/` 未发现相似需求被拒记录。
- 标签：Multica 项目未配置对应自定义属性，分类与优先级写在 Task 描述与规格中，未向 GitHub 来源写标签。

## 3. 现状核对（2026-12-10 实测）

| 事实 | 核对方式 | 结果 |
|---|---|---|
| `cwf-record.mjs` 是否调用引擎 | `grep verifyEvidenceChain` | 无引用；import 仅 4 个模块（`:15-18`） |
| 引擎是否可 import | 读源码 + `import()` 实测 | 导出 `verifyEvidenceChain`（`:75`），CLI 有 `import.meta.url` 守卫 |
| 引擎判定项数 | `grep -c "check('"` | 14 项（①–⑭） |
| FIX-220（原前置片 2） | `git merge-base --is-ancestor c62c670 origin/main` | 已合入 |
| CHORE-219 / WFM-72（原前置片 1） | Multica `issue get` + schema 统计 | `backlog`；`minLength` 计数 0，加固未落地 |
| WFM-79（真源裁定） | PR #398 + 验收包 | PR 仍 OPEN，验收包 `awaiting_decision` |
| WFM-80（签收后时点裁定） | Multica 评论 + 引擎源码 | 裁定已留痕，状态 `todo`；第④项代码未改 |
| 已签收 Run 的第④项现状 | 遍历 `.agent-runs/` 逐 Run 跑引擎 | 12 个 `decided` 中 9 个判红；除④外仍成立的 6 个在快照口径下可过（此为 WFM-80 合入**前**的口径，合入后结果见 §8） |
| 基线测试 | `npm test` | 本任务两套件 76 用例全绿；仓库级另有 2 个与本任务无关的既有失败 |

## 4. 本轮人工决策（6 项，全部已确认）

| # | 决策主题 | 选择 | 影响 |
|---|---|---|---|
| 1 | 前置依赖重定 | 解除 WFM-72，改为只依赖 WFM-80 | 避免被 low 优先且排父项之后的任务无限期挂住 |
| 2 | WFM-80 与本任务顺序 | WFM-80 先落地最小版，完成后再接本任务 | 避免已签任务收口被拒（实测 9/12） |
| 3 | 「实质变化」判定 | 本轮不做，另立任务承载 | 避免与 WFM-72 抢 `handoff.schema.json` |
| 4 | 门禁覆盖面 | 只接 `cwf-record`，`formal-records` 记已知限制 | 范围可控；镜像路径暂不受约束 |
| 5 | 无人值守与优先级 | 允许无人值守；优先级保持 low | 剩余为实现选择，不改变对外行为 |
| 6 | 签收瞬间的判定口径 | 签收按实况判；收口引用已签包按签收时点快照判 | 防止「已签⇒快照」把签收做成过期证据的通行证 |

## 5. 缺口处理

- 发现但未补造的缺口（2026-12-10）：「实质变化」的机器判据需要文件级交付范围，当时记录只有自由文本 `changes[].area`。已列已知限制。
  - **2026-12-12 更新**：WFM-80 已在 `changes[].area` 上实现该判据（`deliveredFilesDeletedByTarget`），前提改变。由此产生新的未决问题（签收时刻是否也查删除），见 §8.5。
- 未向 GitHub #221 回写任何内容（未获明确请求）。

## 6. 体量与切片

- 体量 M：路径清晰（接线位置与时点口径已定），但需改造现有测试夹具，且在 WFM-80 之后串行。
- 单一完整切片，不拆分子 Task；与 WFM-80 以前置依赖串行，不合并成一批。

## 7. 产物位置

| 产物 | 位置 |
|---|---|
| 需求基线（已确认，Multica 现行） | `docs/tasks/specs/FEAT-221-write-time-evidence-gate/task-spec-V2.md` |
| 增量基线（待确认） | `docs/tasks/specs/FEAT-221-write-time-evidence-gate/task-spec-V3.md` |
| Definition Check | `docs/tasks/specs/FEAT-221-write-time-evidence-gate/definition-check.md` |
| 需求分析摘要 | `docs/tasks/specs/FEAT-221-write-time-evidence-gate/requirements-analysis.md` |
| V1 原文（保留） | `docs/tasks/specs/FEAT-221-write-time-evidence-gate/task-spec-V1.md` |
| Task 状态与定义 | Multica `WFM-73`（基线确认后写入 `dev-flow.definition.v1` / `dev-flow.dependencies.v1`） |

## 8. 增量复核（2026-12-12，WFM-80 合入后）

### 8.1 同步与前置解除

- 工作区已快进到 `d03b277`（含 WFM-80 的 `d42861e`）；本地未提交的规格文件未被覆盖。
- WFM-80：Multica `done / done`，`d42861e` 已合入 main。
- 本任务 preflight（`runMulticaTaskPreflight`）实测：**ok=true，依赖状态 WFM-80=done**。开工资格已解除。
- 测试基线：`cwf-evidence-verify` + `cwf-record` 共 **99 用例全绿**（V2 时为 76，WFM-80 新增 23）。

### 8.2 新发现：注入待写 payload 与 WFM-80 时点分流冲突（影响实现方式）

| 事实 | 实测方式 | 结果 |
|---|---|---|
| 引擎按记录状态自动分流④ | 读 `cwf-evidence-verify.mjs:248` | `signedOff = ap.payload?.status === 'decided'`，无显式时点参数 |
| 注入 decided 是否翻转④结论 | 真实仓库构造，同一 `live` 注入两次 | **是**：盘上 `awaiting_decision` → ④ 判红；注入 `decided` → ④ 判绿（「按签收时点快照判定」） |
| 不注入是否导致⑫⑬⑭失效 | 构造 `conditional_pass` 缺 `feedback` | 盘上 awaiting → ⑭ 报「decision=undefined，不要求 feedback」；注入 decided → ⑭ 正确判红 |

**结论**：注入是必须的（否则 ⑫⑬⑭ 退化为 N/A，签收门禁形同虚设），但注入又会让签收失去实况校验——二者在现有引擎接口下不可兼得。因此 V3 要求引擎增加**显式时点参数**，而非靠 payload 状态间接控制。

### 8.3 在盘已签收包普查变化

| 口径 | 结果 |
|---|---|
| WFM-80 合入前（2026-12-10） | 12 包，9 红（含 6 个除④外成立） |
| WFM-80 合入后（2026-12-12 实测） | **13 包，8 绿 5 红** |
| PR #399 自述 | 12 个历史包 9 绿 3 红 |

差异逐项核对（均可解释，非引擎缺陷）：

1. `wfm-80-r1` 是 WFM-80 自己的交付包（`decided_at=2026-12-10T13:39:42Z`），审查时口径未含它 → 计入后分母 +1。
2. `chore-36-r1` 由绿转红：proof 绑 `6ea7e81`，签收快照 `ccb2ac4`，后者仅是 proof 之后改 `BOARD.md`/`registry.json` 的提交。新口径要求 proof 等于签收快照 → 判红。属新口径的严格化副作用。
3. `cwf-185-r1` 判红理由变更：旧口径「checkpoint 过期」→ 新口径「交付文件已被目标分支删除」（`dsh/skills/construction-bootstrap/runbook.md`、`SKILL.md`，已于 `d086bfc` 从 main 删除）。**真阳性**。

### 8.4 新发现：离线/目标不可达时判定翻转（记入限制）

同一份记录 `cwf-185-r1`：

- 本仓（有 `origin/main`）→ ④ 判红「交付物已被目标分支删除」。
- 孤立仓库（无 origin、目标提交不可达）→ ④ 判绿「未评估实质变化」。

这是 WFM-80 R-4/E-2 的既定语义（避免归档态永远判红），不是缺陷；但对本任务意味着：**归档/离线复核时，已删除交付物不会被门禁拦下**。已写入 V3 §18。

### 8.5 本轮新增裁定（2026-12-12 已定）

V2 的决策 3「实质变化判定本轮不做」前提已变：WFM-80 已在 `changes[].area` 上实现该判据。

由此产生的口径问题——**签收时刻是否也查「交付文件是否已被目标分支删除」**——用户已裁定：

- **方案 A（采纳）**：不查。签收只判实况链完整性；删除检测归收口/复核。
- 理由：签收语义是「人工认可呈递的那份证据」，交付物被主干删除发生在其后；签收时分支通常尚未合并，查删除会对正常交付产生假红。
- 落点：V3 §9 R-9、§12 决策表、§15 V-14、§16 UAT-05、§20。

至此后未决产品事项 = 0，V3 满足呈递基线确认的条件。Multica 上的 V2 定义在 V3 获确认前保持不变。
