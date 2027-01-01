# WFM-465 字段级数据来源清单：运行中当前节点与暂停态额度

| 元数据 | 内容 |
|---|---|
| 任务 | WFM-465 运行中与暂停态摘要的数据来源（独立审查 PR #370 / WFM-451 后续建议） |
| 核对基线 | workflow-manager/main `b31be103bac832b4d9c72a7d85dd9234a0e8d05d` |
| 核对日期 | 2026-12-30（UTC） |
| 核对工作区 | `vwf/run/wfm-465-r9`（本 Run worktree） |
| 本轮边界 | 只读核对 + 字段级来源清单 + 投影/归一化边界测试；不改需求基线、不改写运行状态、不回改 PR #370 |

## 结论（最终分支）

**维持“未记录”**：本轮不新增运行中当前节点、运行中额度或暂停态额度的取数/推断路径，不修改看板摘要投影的读取来源。

- 现有投影仍只读“唯一可绑定执行段”的引擎运行记录字段 `node` / `budgetUsed` / `maxRounds`；字段缺失或段歧义时为 `null`，客户端显示“未记录”。（`scripts/dashboard-projection.cjs:38-46,77-85`；`packages/dsh-visual-workflow/src/client.js:4049`；`packages/dsh-visual-workflow/locales/zh.json:601-605`）
- **运行中**：引擎运行记录的 `node` 只在段终态/受阻回写时写入（`packages/dsh-visual-workflow/src/host.js:3406-3411,726-737,3493,3562,3591,3616,3658`）；`budgetUsed`/`maxRounds` 同样只在终态回写（`host.js:726-737,3406-3411`）。运行中与节点语义最接近的字段只有 `phase` 阶段标题（`host.js:1502`），它不是节点 ID，不得冒充当前节点。故运行中当前节点与额度仍无已持久化的实时来源，维持“未记录”。
- **暂停态**：暂停收束只写 `run.status/reason`（`host.js:3457`），不写 `run.node` 与引擎记录额度；候选来源 `logicalRun.pause_resume` 是检查点重建现场，不是当前事实，且缺失 `bu`/`mr` 会被归一化成 `0`（`host.js:1400-1401,1410`；`scripts/state-recovery-core.cjs:47-48,65-66,96,107-108`；`scripts/ui-resume.cjs:293-294`），`degraded` 也区分不出“真实 0”与“缺失被写成 0”，还可能保留上一段旧现场（`host.js:3427-3429`）且没有段绑定。故暂停额度维持“未记录”，不接 `pause_resume`。
- 本轮**无生产代码改动**；只新增来源清单与回归测试。不修改 WFM-67 恢复记录/流程、不修改 WFM-463 事件文案映射、不回改 PR #370。

## 字段级数据来源清单（5 要素齐全）

| 字段 / 状态 | ① 权威来源（持久化位置 / 字段） | ② 新鲜度与绑定当前执行段条件 | ③ 缺失语义 | ④ 多段 / 不唯一歧义语义 | ⑤ 是否允许只读展示 |
|---|---|---|---|---|---|
| 当前节点 · 运行中（`dashCurrentNode`） | `logical-runs/<id>.json` 的 `segments[].run_id` → `runs/<runId>.json` 的 `node`（字符串）。渲染于 `scripts/dashboard-projection.cjs:38-42,80`；运行记录默认 `node: ''`（`host.js:711-719`）。 | 只读 `segments` 中唯一 `active === true` 段的独立运行记录。当前执行段在启动时追加并标 active（`host.js:944-959,3383-3389`）。运行中 `node` 无写入路径：仅在 `await run.result` 后、有权威终态时经 `applyHdValue` 写回（`host.js:3392-3411,726-737`）；`workflow/phase` 只写 `phase`（`host.js:1502`）。 | `node` 为空/非字符串 → 投影 `null` → 客户端显示“未记录”（`dashboard-projection.cjs:80`；`client.js:4049`；`locales/zh.json:603`）。缺失不等于 0。 | 多个 active 段 → `null`（`dashboard-projection.cjs:39-41`）。无 active 段时只取最后追加段（终态/暂停）；绝不取最大 `index`、不读旧段、不跨段合并。`segments` 为 append-only（`host.js:944-959,961-969`），持久化/读取保持数组顺序（`dashboard-projection.cjs:106-111,231`）。 | 允许条件：唯一绑定段的 `node` 为非空持久化字符串。当前运行中无写入者，所以实际输出维持“未记录”；`phase`、日志、attempts、`pause_resume.entry` 均不读。 |
| 当前节点 · 暂停态（`dashCurrentNode`） | 同上：`segments[].run_id` → `runs/<runId>.json` 的 `node`。暂停后该段 `active=false`（`host.js:961-969,3431`），走“无 active 取最后追加段”规则，仍只读该段自己的运行记录。 | 暂停收束只写 `run.status='PAUSED'` 与 `reason`（`host.js:3457`），不写 `run.node`。`pause_resume.entry` 是检查点记录的“下一个恢复入口”（`scripts/generate.mjs:417,1620-1627`；`state-recovery-core.cjs:57-58,90-97`），不是暂停时正在执行的节点；当前段无可用检查点时会保留上一有效现场（`host.js:3427-3429`），且 `$end` 会被跳过而可能落到更早检查点。 | `node` 为空 → `null` → “未记录”。不把 `pause_resume.entry`、`phase` 或旧段值当节点。 | 多 active → `null`；暂停现场没有段 ID，不能唯一绑定执行段，故一律不作为来源。旧段 `node` 永不读取。 | 允许条件：最后追加段的 `node` 为非空持久化值。实际暂停路径不写该字段，所以维持“未记录”；`pause_resume.entry` 不展示。 |
| `budgetUsed` · 运行中（`dashBudget` 左值） | `runs/<runId>.json` 的 `budgetUsed`（有限数值）。读取于 `scripts/dashboard-projection.cjs:38-45`；运行记录默认 `budgetUsed: null`（`host.js:711-719`）。 | 只读唯一 active 段自己的运行记录。运行中无写入路径：`budgetUsed` 只在终态 `applyHdValue` 写入（`host.js:726-729,3406-3411`）。冻结快照/当前模板的 `control.maxRounds` 不作为兜底（`dashboard-projection.cjs:5-7`）；检查点 `bu` 只在日志行里，且不得据日志/检查点冒充当前事实。 | `budgetUsed` 缺失/`null`/非有限数 → `budget_used = null`，摘要不显示该值（整体 `null` 显示“未记录”；单边缺失保留另一边 `—`，`dashboard-projection.cjs:66-69`）。不得转成 0。 | 多 active → `null`（`dashboard-projection.cjs:39-41`）；无 active 只取最后追加段自己的字段；不取最大 `index`、不跨段累加、不继承旧段（`dashboard-projection.cjs:41-46`）。 | 允许条件：唯一绑定段的 `budgetUsed` 为已持久化有限数值。当前运行中无写入者，所以实际维持“未记录”；不读日志、检查点、`updated_at` 或模板默认值。 |
| `maxRounds` · 运行中（`dashBudget` 右值） | `runs/<runId>.json` 的 `maxRounds`（有限数值）。读取于 `scripts/dashboard-projection.cjs:38-45`；运行记录默认 `maxRounds: null`（`host.js:711-719`）。 | 同 `budgetUsed`：唯一 active 段自己的运行记录；只在终态 `applyHdValue` 写入（`host.js:726-729,3406-3411`），运行中无写入路径。不读当前模板 `control.maxRounds`（`dashboard-projection.cjs:5-7`）。 | 缺失/`null`/非有限数 → `budget_limit = null`；不得用模板默认值或 0 填充（`dashboard-projection.cjs:44-45,66-69`）。 | 多 active → `null`；无 active 只取最后追加段；不取最大 `index`、不跨段累加/继承旧段（`dashboard-projection.cjs:39-46`）。 | 允许条件：唯一绑定段的 `maxRounds` 为已持久化有限数值。当前运行中无写入者，所以实际维持“未记录”。 |
| `budgetUsed` · 暂停态（`dashBudget` 左值） | 可展示来源仍只允许 `runs/<runId>.json` 的 `budgetUsed`（暂停后取最后追加段自己的运行记录）。`logical-runs` 的 `pause_resume.budgetUsed` 已被持久化展示载荷携带（`dashboard-projection.cjs:121-122`），但**不是**投影来源。 | 暂停路径在 `await run.result` 后识别 cancelled 直接收束，不进入 `applyHdValue`（`host.js:3406-3411,3420-3460`），只写 `status/reason`（`host.js:3457`），故暂停段运行记录通常无额度。`pause_resume` 来自 `extractCheckpoint(runs.get(runId))`（`host.js:3425-3429`），是检查点现场而非当前执行段事实；`extractCheckpoint`、`parseCheckpointCompact`、`checkpointToResumeFields`、`seedFromCheckpoint` 均把缺失 `bu`/`mr` 写成 `0`（`host.js:1400-1401,1410`；`state-recovery-core.cjs:47-48,65-66,96,107-108`；`ui-resume.cjs:293-294`）。即使 `degraded=false`，也无法区分“真实 0”与“缺失被写成 0”。 | 运行记录缺失/`null` → `null` → “未记录”；即使 `pause_resume` 里有 `0/0`、旧值或 `degraded=false`，也不得展示。不得把缺失额度当 0。 | 多 active → `null`；无 active 只取最后追加段自己的运行记录；检查点无段绑定且可能就是上一段保留现场（`host.js:3427-3429`），不可唯一绑定当前段，故不采用；不取最大 `index`、不跨段继承（`dashboard-projection.cjs:38-46`）。 | 允许条件：暂停段运行记录自身已有已持久化有限数值（见测试 ① 的契约验证；当前宿主暂停路径不写该字段，实际维持“未记录”）。不接 `pause_resume`。 |
| `maxRounds` · 暂停态（`dashBudget` 右值） | 同 `budgetUsed` 暂停态：只允许最后追加段 `runs/<runId>.json` 的 `maxRounds`；`pause_resume.maxRounds` 不是投影来源（`dashboard-projection.cjs:38-46,121-122`）。 | 同 `budgetUsed` 暂停态：暂停路径不进入终态回写（`host.js:3406-3411,3420-3460,3457`）；检查点归一化会把缺失 `mr` 写成 `0`（`host.js:1400-1401,1410`；`state-recovery-core.cjs:47-48,65-66,96,107-108`；`ui-resume.cjs:293-294`），且保留旧现场（`host.js:3427-3429`）。 | 运行记录缺失/`null` → `null` → “未记录”；不把检查点归一化 0、模板默认值或旧段值当额度。 | 同 `budgetUsed` 暂停态：多 active 降级；检查点无段绑定不采用；无 active 只取最后追加段自己的字段；不取最大 `index`、不跨段继承。 | 允许条件：暂停段运行记录自身已有已持久化有限数值；当前暂停路径不写，实际维持“未记录”；不接 `pause_resume`。 |

## 无活跃段取段规则（已证明）

投影的段选择规则（`scripts/dashboard-projection.cjs:38-42`）只有三种结果：

1. `active === true` 的段恰好 1 个：只读该段的运行记录；
2. `active === true` 的段多于 1 个：**整段降级为 `null`**，不按 `index`、时间或事件猜最大段；
3. `active === true` 的段为 0 个：仅当 `segments` 非空时读**最后追加的元素**自己的运行记录；没有任何段则 `null`。

“最后追加元素”可用性证明（只依赖仓库内写入路径）：

- 新段只在 `appendLogicalSegment` 末尾 `push`，并把此前所有段 `active=false`（`host.js:944-959`）；`endLogicalSegment` 只修改匹配段的 `status/ended_at/active`，不重排、不删除（`host.js:961-969`）。
- 段顺序在持久化载荷中按数组顺序原样 `map`（`dashboard-projection.cjs:106-111`），磁盘回载 `asArr` 亦保持数组顺序（`dashboard-projection.cjs:231`）。
- 因此终态/暂停后“无 active”时，最后追加元素就是该逻辑运行最后结束/暂停的段；不会读取更旧段，也不会读取跨段合并值。若未来引入段重排、删段或外部改写，本规则需要重新证明。

## 被明确拒绝的候选来源

| 候选 | 为什么不能作为当前节点/额度来源 | 证据 |
|---|---|---|
| `run.phase` / `lr` 中阶段标题 | 只是阶段标题：生成器用 `node.label`（可自定义、可重复、可本地化）调用 `phase()`，不是节点 ID；run 记录也只有写入无映射。按基线要求不得从 `phase` 推算节点。 | `scripts/generate.mjs:1047,1399,1455`；`host.js:1502`；`dashboard-projection.cjs` 全文不含 `phase` 读取。 |
| `run.logs` / `[pw-ckpt]` 检查点 / `pause_resume` | 日志行可被截断（run 记录只留最后 50 行，`host.js:1501`）；检查点在节点完成路由后写出，暂停现场从日志重建；缺失 `bu`/`mr` 归一化为 0；`$end` 被跳过；旧现场可能保留；无段 ID。基线明确禁止以日志或旧检查点推断当前事实。 | `host.js:1382-1411,3425-3429`；`state-recovery-core.cjs:57-58,90-97`；`generate.mjs:417,1620-1627`；`ui-resume.cjs:285-298`。 |
| `updated_at` / `started_at` 等时间戳 | 只能说明记录更新时间，不能证明节点或额度；基线明确禁止用更新时间冒充当前事实。 | `dashboard-projection.cjs:8-9`（同类原则：不用 `updated_at` 伪造事件）；投影未读取 `updated_at` 作为节点/额度。 |
| 当前模板 `control.maxRounds` / 快照 `config` 默认值 | 模板当前值不是该段实际执行的冻结预算；冻结快照 `config` 不含该字段。基线禁止模板默认值倒推。 | `dashboard-projection.cjs:5-7`。 |
| `lr.node_attempts` / Records Store 中的 `running` attempt | `node_attempts` 只在段收尾 `settle` 时回填（`attempt-ledger.cjs:105-117`），不是运行中实时字段；attempt 记录由 `workflow/log` 的 `[vwf-attempt]` 行解析而来（`attempt-ledger.cjs:34-46`；`generate.mjs:1054,1591`；`host.js:1503-1510`），属于从日志派生；提交是异步串行链，扇出/重试可能同时有多个 attempt，崩溃后 running 记录要等 `close` 才收敛（`records-host.mjs:301-327`），无法满足“新鲜、已持久化、语义明确且唯一绑定当前节点”。 | 同上；`host.js:1503-1510`；`records-host.mjs:237-264,301-327`。 |
| `run.agents[].phase` / `human_waits[].node` | `agents` 只带阶段标题（不是 node ID）；`human_waits` 当前生产者把 `node` 固定写为 `null`。 | `host.js:1512,920-930`。 |

## 字段语义补充：缺失与部分值

- `budgetUsed` 与 `maxRounds` 是独立字段：缺失的一方输出 `null` 并显示 `—`，不改变另一方；两者都缺失时 `dashBudget = null`，客户端显示“未记录”（`dashboard-projection.cjs:44-45,66-69`；`client.js:4049`）。
- 可信的 0 与缺失不同：若运行记录确实持久化 `budgetUsed: 0`，投影原样输出 `0`（现有 `摘要预算格式` 用例），不会把 0 当缺失；反之缺失绝不转 0。
- 本清单不把“暂停现场 `degraded=false`”当作可信充要条件：测试已覆盖“检查点行缺 `bu`/`mr` → 字段为 0 且 `degraded=false`”的危险情形，证明该标志不足以支持展示。

## 验证记录（本轮实际执行）

| 检查 | 命令 | 范围与结果 |
|---|---|---|
| 看板摘要投影 / WFM-465 边界 | `node --test packages/dsh-visual-workflow/tests/run-dashboard-summary.test.mjs` | 37 tests / 37 pass / 0 fail；覆盖运行中节点空但 `phase` 有值、暂停额度可信、缺失/降级归一化 0、多活跃/新段缺失/暂停现场歧义、输入不可变。 |
| 宿主逻辑运行列表与回载 | `node --test packages/dsh-visual-workflow/tests/logical-run.test.mjs` | 29 tests / 29 pass / 0 fail；校验 `runs.list` 投影接线仍正常。 |
| 暂停/中断控制路径 | `node --test packages/dsh-visual-workflow/tests/run-control.test.mjs` | 8 tests / 8 pass / 0 fail；确认暂停流程与检查点现场行为未被本轮测试/文档改动影响。 |
| 检查点归一化内核 | `node --test scripts/test/state-recovery-core.test.mjs` | 9 tests / 9 pass / 0 fail；确认缺失/降级检查点归一化语义为现有实现事实。 |
| 未执行范围 | 未运行 `npm run validate`、完整插件 `npm test`、`npm run release:verify` | 当前隔离工作区未安装 `node_modules`，且 `npm` 受节点进程边界限制不可用；本轮只改测试与说明文档，未改生成器/蓝图/插件 `src`，上述范围留待有依赖环境或独立验证阶段执行。 |

### 本轮新增/修改测试与清单

- `packages/dsh-visual-workflow/tests/run-dashboard-summary.test.mjs`：
  - `WFM-465 AC-02 运行中节点为空但 phase 有值：当前节点维持未记录，投影不读取 phase`
  - `WFM-465 AC-03 暂停额度可信：唯一绑定段的引擎记录含已持久化数值时原样展示`
  - `WFM-465 AC-03 暂停额度缺失/降级：归一化 0 与检查点值不进入摘要，维持未记录`
  - `WFM-465 AC-04 多段/绑定歧义：唯一活跃段可读；多活跃、新段缺失、暂停现场歧义均维持未记录`
- 本文件：`docs/reports/wfm-465-dashboard-summary-sources.md`（字段级来源清单、结论、候选拒绝理由、无活跃段规则证明）。

## 验收对应

- **AC-01**：字段级表覆盖“当前节点 / `budgetUsed` / `maxRounds` × 运行中/暂停态”，每项含①权威来源、②新鲜度与绑定、③缺失、④多段歧义、⑤只读展示；结论与核对基线、日期、源码位置齐备。
- **AC-02**：运行中 `node` 为空且 `phase='开发'` 时输出 `dashCurrentNode=null`，摘要不含 `phase`；对应测试已通过。
- **AC-03**：暂停额度可信（唯一绑定段引擎记录有限值）原样展示；缺失/`null`、降级、检查点缺失归一化 0 均维持“未记录”，不显示 `0 / 0`；对应测试已通过。
- **AC-04**：唯一活跃段只读该段；多活跃、新段缺失旧段有值、暂停现场无法唯一对应均输出未记录/不继承；无活跃段规则有源码证明与测试。
- **AC-05**：四类用户可见情形均有对应用例（见上方测试名），全部通过。
- **AC-06**：测试对 `lr` 与 `run` 做前后深比较，无变更；本清单与测试未新增任何写入/持久化路径。
- **AC-07**：清单结论“维持未记录”与无生产代码改动一致；无未证明来源接线。
- **AC-08**：变更仅本清单与 `run-dashboard-summary.test.mjs`；未改 WFM-67/WFM-463 实现或测试、未回改 PR #370。
- **AC-09**：实际命令与结果见上；未运行项与原因已列明。
