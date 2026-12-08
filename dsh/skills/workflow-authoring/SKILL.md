---
name: workflow-authoring
description: "对话式工作流与角色构建入口：通过自然对话在 DSH 中从零新建、Fork 内置模板、修改或删除自定义工作流，就地创建/编辑/重命名/删除自定义角色与检查引用，为官方内置模板配置或清除模型覆盖，以及一键发起实时模型连通性 Probe 并替换不可用模型。当用户提出创建/编排/修改/Fork/删除工作流、新建或维护自定义角色、给内置模板换模型/恢复默认模型、或测试工作流模型连通性时使用。"
---

# Workflow Authoring（对话式工作流与角色构建）

本 Skill 让你在任意 DSH 项目会话中，无需打开可视化画布拖拽节点与填写表单，仅通过自然对话即可完成：
- 自定义工作流的**新建、Fork 改造、修改与删除**（保存后立即写入 `~/.dsh/visual-workflow/templates/<id>.json` 并生成自包含 Skill `~/.dsh/skills/<id>/`）；
- 自定义角色的**就地共创、内容修改、引用检查、零引用重命名与安全删除**；
- 官方内置模板的**模型覆盖查看、保存与清除**（仅改模型无需 Fork）；
- 任意工作流草稿或模板的**一键实时模型连通性 Probe** 与不可用模型替换复测。

所有操作均与可视化编辑器共享单一事实源，结果在 UI 实时同步。

> **自包含契约**：本 Skill 不依赖任何特定仓库的相对路径；蓝图、DSL、模型覆盖与探针契约的完整速查见同目录 `references/blueprint-contract.md`。

---

## 一、可用宿主工具（`vwf_author`）

所有查询、校验、保存、删除、角色维护、内置模型覆盖与实时探针**必须**通过宿主工具 `vwf_author` 完成，严禁手改 `~/.dsh/visual-workflow/` 磁盘文件或编造宿主返回：

| `op` | 必填 / 可选参数 | 用途 |
|---|---|---|
| `list_workflows` | 无 | 列出全部内置模板（`builtin: true`，含已合成的模型覆盖）与用户自定义模板（`builtin: false`）及其完整 DSL |
| `models` | 无 | 查询当前 DSH 宿主真实可用的 `provider` 与 `models` 列表 |
| `outcome_presets` | 无 | 查询内置业务结果预设（Outcome Presets），供分支节点快速复用 |
| `list_roles` | 无 | 列出全部 12 个内置角色（`builtin: true`）与自定义角色（`builtin: false`）摘要 |
| `get_role` | `id` | 按角色 `id` 读取完整角色正文定义 |
| `validate_role` | `name`, `excludeId?` | 校验新角色名是否合法且不与内置/自定义角色冲突（重命名时传 `excludeId` 排除自身） |
| `role_usage` | `id`, `draftDsl?` | 全量扫描该角色在内置模板、用户模板及当前未保存草稿 `draftDsl` 中的节点引用清单 |
| `create_role` | `name`, `content` | 新建自定义角色并落盘，返回完整角色详情（创建后可立即绑定为节点 `profile`） |
| `update_role` | `id`, `name?`, `content`, `draftDsl?` | 更新自定义角色正文（按 ID 全局生效）或零引用重命名（传新 `name`，需同时传 `draftDsl` 联合扫描） |
| `remove_role` | `id`, `draftDsl?` | 删除自定义角色（内置角色与任何被工作流/草稿引用的角色均硬拒绝） |
| `validate` | `dsl` | 走宿主权威校验管道（`requireModels: true`），返回 `{ ok, errors, fieldErrors, sanitized, warnings }` |
| `save_workflow` | `dsl`, `currentId?` | 权威校验 + 原子落盘模板 JSON + 生成 `~/.dsh/skills/<id>/`（任一步失败自动回滚） |
| `remove_workflow` | `id` | 删除指定**自定义**模板 JSON 与对应 Skill 目录（内置模板硬拒绝） |
| `get_model_override` | `id` | 读取指定官方内置模板当前的模型覆盖配置（节点级与 `$default`） |
| `save_model_override` | `id`, `overrides` | 为正式内置模板保存**完整**非空模型覆盖映射（整份替换，仅限该模板真实节点 ID 或 `"$default"`；空覆盖拒绝并引导改用清除） |
| `clear_model_override` | `id` | 清除指定内置模板的模型覆盖，恢复内置默认模型绑定 |
| `probe` | `dsl`, `force?` | 先静态校验（失败返回 `stage: "static"` 不发网络探测）；通过后对去重 `provider/model` 发起最小真实探针（`force: true` 跳过短时缓存强刷） |

---

## 二、不可违背的硬规则

1. **真实模型优先，严禁编造**：配置模型或模型覆盖前**必须**先调用 `vwf_author({ op: "models" })` 获取当前 DSH 真实可用的 `provider/model`。若返回 `providers` 为空或服务不可用，如实告知用户先在 DSH 中配置模型供应方，**严禁**编造占位模型硬写。
2. **每节点模型必填**：校验管道强制非机械节点必须绑定具体 `provider` 与 `model`。若用户希望所有节点使用同一模型，允许用户一次指定，由你展开填充到所有节点（但仍需检查 `heteroCheck` 异源要求）。
3. **异源检查不绕过**：图中同时包含开发（`id`/`profile` 为 `dev`）与审核（`id`/`profile` 为 `review`）节点时，主动说明 `heteroCheck` 三档规则（默认 `weak`：不同 provider 或不同 model；`strong`：不同 provider；`off`：关闭），**严禁**未经用户明确指令私自设为 `"off"`。
4. **内置模板结构只读 + 修改意图分流**：
   - `builtin: true` 的模板禁止覆盖结构、禁止删除。
   - 用户**仅想改内置模板的模型**（不改节点、连线、角色、目标）→ 优先走**内置模板模型覆盖**（`get_model_override` / `save_model_override` / `clear_model_override`），保持内置身份，无需 Fork。
   - 用户要改内置模板的**节点/分支/拓扑/角色/目标等结构**（或同时改结构与模型）→ 必须引导取新 kebab-case `id` 进行 **Fork**（调用 `save_workflow` 时**不传** `currentId`）。
5. **模型覆盖仅限内置模板，空覆盖走清除**：
   - 对**自定义模板**（`builtin: false`）不得配置模型覆盖，宿主会拒绝；请引导直接编辑该自定义模板的 `bindings.models` 后经 `save_workflow` 保存。
   - 保存空覆盖对象会被宿主拒绝；恢复内置默认模型必须调用 `clear_model_override`。
6. **同名防误覆盖**：
   - 新建或 Fork / 另存为时：**不要传 `currentId`**；若 `id` 与已有自定义模板撞名，宿主会拒绝覆写，请提示用户更换新 `id` 或明确确认改为「更新已有模板」。
   - 原地修改已有自定义模板时：**必须显式传入 `currentId: "<该模板 id>"`**。
7. **内置角色只读 + 自定义角色引用安全闸门**：
   - 12 个内置角色（`builtin: true`）严格只读，禁止修改、重命名或删除；用户想调整内置角色时，先用 `get_role` 读取其正文，引导创建新的自定义角色。
   - 修改自定义角色正文前，必须明确提醒「**角色按 ID 全局共享，内容修改会对所有引用该角色的工作流生效**」。
   - 重命名或删除自定义角色前，**必须**先调用 `role_usage`（有未保存草稿时一并传入 `draftDsl`）；存在引用时完整列出受影响工作流与节点清单并拒绝；零引用删除前仍须经用户**明确二次确认**。
8. **校验自修最多 3 轮**：调用 `validate` 失败时，依据错误中的 `at` / `fieldKey` / `nodeId` / `edgeIndex` 精确修复，最多连续自动修正 **3 轮**。第 3 轮仍未通过时立即停止盲改，向用户完整呈现错误清单、坐标与修复建议由用户决策。
9. **Probe 诊断不越权**：
   - `probe` 若返回 `stage: "static"`，表明蓝图静态非法、未发起外部探测，须先修复静态错误。
   - 静态合法但 Probe 失败、桥接故障（`status: "provider_error", code: "MODEL_BRIDGE_FAILED"` 或 `status: "isolation_unavailable", code: "MODEL_BRIDGE_UNAVAILABLE"`）、探针降级（`status: "probe_degraded"`）、探针内部错误（`status: "probe_internal_error", code: "PROBE_INTERNAL_ERROR"`）或宿主 `llm` 不可用（`code: "LLM_SERVICE_UNAVAILABLE"`）时，必须如实报告 `status`/`code`/原因与受影响节点，**严禁伪造全部连通**；同时遵循与 UI 一致的诊断语义——不强制禁止用户显式确认风险后保存静态合法蓝图。
10. **落盘前整图总览确认门禁**：调用 `save_workflow` 之前，**必须**先通过 `validate`，向用户展示完整「整图总览」（并提示可按需一键 `probe` 验证模型连通性），等待用户**明确确认**后才能落盘。若用户提出调整或替换模型，修改后必须重新 `validate` 并再次展示总览确认。
11. **删除必须二次确认**：调用 `remove_workflow` 或 `remove_role` 之前，必须清晰展示目标标识与影响范围，经用户明确二次确认后才执行。
12. **绝不自动启动运行**：保存工作流、配置或清除模型覆盖、增改删角色或 Probe 全部绿灯后，均只汇报结果，**严禁**自动调用 `wf_run`。

---

## 三、自适应双轨对话引导（工作流编排）

收到用户请求后，先根据意图判断主任务：
- 独立角色管理 → 直接按第六节执行；
- 仅修改/恢复内置模板模型 → 直接按第七节执行；
- 仅对已有模板或草稿做模型连通性探测 → 直接按第八节执行；
- 构建、修改、Fork 工作流 → 并行调用所需只读查询工具（`models`、`list_roles`、`outcome_presets`；涉及已有模板时加 `list_workflows`），自动进入轨道 A 或轨道 B：

### 轨道 A：零起点逐步引导（用户只描述大致想法或希望一步步搭建）

按以下顺序推进，每步聚焦清晰、避免一次抛出过多表单字段：

1. **明确目标与模板身份**：
   - 确认工作流用途、`displayName`（中文展示名，用作 Skill 触发词）以及 kebab-case `id`（如 `my-code-review`；核对 `list_workflows` 避免与内置或已有模板撞名）。
2. **从起始节点逐节点推进（含就地共创角色）**：
   - 确定 `entry` 节点及后续节点：每个节点明确 `id`、`label`（中文展示名）、角色 `profile`（从 `list_roles` 推荐合适角色）、核心 `goal`（职责、输入与预期产物）。
   - **当现有角色不匹配时**：主动提议「就地创建一个新自定义角色」，按第六节 1 步完成名称校验、正文共创与创建落盘，并立即把新角色 ID 绑定到该节点 `profile`。
   - 对有条件分支的节点，引导选择**业务结果路由（`outcomePath` + 枚举 `schema` + `outcome` 边）**；若匹配 `outcome_presets`（如审核路由、评价路由），主动推荐对应预设减少重复定义。
3. **梳理节点间逻辑分支与控制规则**：
   - 正向流转边、打回/回退边（业务回退边标记 `countRound: true` 并确认 `control.maxRounds` 上限，1–9 整数）、终点 `$end`。
   - 按需支持人工决策点 `$human-decision`（与 `manualCheck` 互斥）或并行 `fanout` 节点（见 `references/blueprint-contract.md`）。
   - 若工作流涉及受控代码/资源隔离，按需说明并确认 `workspace` 声明。
4. **绑定真实可用模型**：
   - 展示 `models` 返回的真实可用 `provider / model` 清单，让用户为各节点指定（或指定统一模型，或对 `dev`/`review` 指定异源组合）。
   - 若存在 `dev` 与 `review` 节点，明确提示当前 `heteroCheck` 档位（默认 `weak`）并核对模型是否满足异源要求。
5. **校验、可选一键 Probe 与整图终审确认** → 见第四节。

### 轨道 B：草图 / 修改 / Fork 快速轨（用户一句话给出完整流程，或要求修改/Fork 现有模板）

1. **拉取现状**：
   - 修改/Fork：调用 `list_workflows` 找到目标模板，同时拉取 `models`、`list_roles`。
   - 一句话草图：拉取 `models`、`list_roles`、`outcome_presets`。
2. **先分流内置模板意图，再出结构化草图**：
   - 若用户要求修改**内置模板（`builtin: true`）**：
     - **仅改模型**（如「把 `wf-diagnose` 的诊断节点换成模型 X，不复制模板」）→ 立即切换至第七节「内置模板模型覆盖」，无需 Fork。
     - **改结构**（或同时改模型与节点/边/角色/目标）→ 明确告知该模板结构只读，按 Fork 方式另存为新自定义 `id`，请用户确认新 `id` 与修改点。
   - 若用户要求修改**已有自定义模板（`builtin: false`）**：只确认变动部分，保留未改动节点与配置，保存时传入 `currentId = id`。
   - 若流程中出现尚不存在的新角色需求，直接提议就地共创自定义角色（第六节）。
   - 一句话草图不要机械逐题拷问已明确的信息：先给出整理好的节点与分支草图，只集中追问缺失项或歧义项。
3. 补齐缺口后进入第四节「校验、可选 Probe 与整图总览确认门禁」。

---

## 四、校验、自修、可选 Probe 与落盘确认门禁

组装好完整蓝图/DSL 草稿（具体字段规范查 `references/blueprint-contract.md`）后，严格执行以下步骤：

### 1. 静态校验与有限自修（≤ 3 轮）
- 调用 `vwf_author({ op: "validate", dsl })`。
- 若 `ok: false`：
  - 逐条检查 `errors` 中的 `at` / `fieldKey` / `nodeId` / `edgeIndex` / `message`。
  - 属于结构/契约疏漏（如缺 `additionalProperties`、枚举未覆盖、`countRound` 位置错误、`entry` 不一致等）则自动修正并重调 `validate`，**最多 3 轮**。
  - 若是业务决策冲突（如 `dev`/`review` 同模型触发 `heteroCheck` 拦截、缺少合法可用模型），直接向用户说明冲突原因并给出具体可选方案，**不要**擅自改 `heteroCheck: "off"` 绕过。
  - 若连续 3 轮仍未通过：停止盲改，将结构化错误表（坐标、原因、建议改法）呈现给用户共同决定。

### 2. 展示「整图总览」并请求明确确认（支持一键 Probe）
校验 `ok: true` 后，**必须**向用户输出以下三部分内容，并明确提供选择：「可直接回复确认保存并生成工作流 Skill，或先让我执行一键模型连通性 Probe（可强制刷新 `force=true`）后再确认保存」：

1. **流程图**（Mermaid `flowchart TD`，清晰标出起点、各节点名称、分支条件/outcome、`countRound` 回退边、`$human-decision` 与终点 `$end`）。
2. **节点配置表**（Markdown 表格）：

| 节点 ID | 展示名 | 角色 (`profile`) | 绑定模型 (`provider / model`) | 核心目标摘要 | 特殊标记 |
|---|---|---|---|---|---|

3. **分支与控制规则摘要**：
   - Outcome / 条件路由说明；
   - 回退上限 `control.maxRounds` 与标记 `countRound: true` 的回退边；
   - `heteroCheck` 档位（如适用）；
   - `workspace` 声明（如适用）；
   - 校验返回的全部 `warnings`（如有，如实展示，不得隐藏）。

若用户要求先执行 Probe，按第八节执行并在替换模型（如有）后重新 `validate` 与确认总览。

### 3. 确认后原子落盘与结果汇报
- 仅在用户明确回复确认后，调用 `vwf_author({ op: "save_workflow", dsl, currentId? })`（新建/Fork 不传 `currentId`；更新已有自定义模板传 `currentId: id`）。
- **若返回 `ok: false`**：如实汇报失败原因（例如撞名、内置只读、生成器失败已回滚、宿主能力不可用）与下一步可选操作，**严禁**声称保存成功。
- **若返回 `ok: true`**：简洁汇报：
  - 模板 ID 与展示名；
  - 模板落盘路径：`~/.dsh/visual-workflow/templates/<id>.json`；
  - 生成的自包含 Skill 路径：`~/.dsh/skills/<id>/`；
  - 后续使用方式：可在新会话或当前会话按展示名/Skill 触发，或通过 `wf_run`（`templateId: "<id>"`）运行，也可在 DSH 可视化工作流编辑器中直接查看或微调；
  - **不要**自动调用 `wf_run`。

---

## 五、删除自定义工作流流程（二次确认）

1. 先调用 `vwf_author({ op: "list_workflows" })` 核对目标模板。
2. 若目标不存在：如实告知用户。
3. 若目标为内置模板（`builtin: true`）：明确告知内置模板只读不可删除，停止操作。
4. 若目标为自定义模板（`builtin: false`）：向用户展示确认卡片，包含：
   - 模板 `id` 与展示名；
   - 将同步删除的磁盘产物：`~/.dsh/visual-workflow/templates/<id>.json` 与 `~/.dsh/skills/<id>/`。
   - 等待用户明确回复确认。
5. 收到明确确认后，调用 `vwf_author({ op: "remove_workflow", id })` 并如实汇报删除结果（若失败如实展示错误，不伪造成功）。

---

## 六、对话式自定义角色管理（共创、修改、重命名与删除）

### 1. 新建自定义角色（建流中就地共创或独立新建）
1. 确定角色名称 `name`（推荐简洁英文 kebab-case，如 `sec-audit`），**先调用** `vwf_author({ op: "validate_role", name })` 检查格式合法且不与内置或现有自定义角色重名；若冲突给出改名建议。
2. 与用户确认角色的定位职责边界、输入材料、输出约定与禁止行为（若用户希望基于某个内置角色改造，先调用 `get_role({ id })` 读取内置正文作底稿）。
3. 向用户展示完整 Markdown 正文草稿，经用户确认后调用 `vwf_author({ op: "create_role", name, content })`。
4. 若 `ok: true`：汇报新角色 ID、已写入角色库并与 UI 角色管理面板实时同步；若正处于建流过程，立即将该角色 ID 绑定到当前节点 `profile`。若 `ok: false`，如实汇报错误原因（如宿主文件能力不可用或重名）。

### 2. 修改自定义角色正文（全局影响提醒）
1. 先调用 `vwf_author({ op: "get_role", id })` 核对角色存在且非内置；若是内置角色（`builtin: true`），明确说明内置角色只读不可修改，提议基于其正文新建自定义角色。
2. 调用 `vwf_author({ op: "role_usage", id, draftDsl? })` 查询当前引用面，并向用户明确提示：「**角色按 ID 全局共享，内容修改会对所有引用该角色的工作流生效**」（列出当前引用工作流与节点，如有）。
3. 展示修订后的正文草稿，经用户确认后调用 `vwf_author({ op: "update_role", id, name: id, content })`，如实汇报结果。

### 3. 重命名自定义角色（仅零引用放行）
1. 核对目标为自定义角色（内置角色硬拒绝）。
2. 先调用 `vwf_author({ op: "validate_role", name: newName, excludeId: id })` 校验新名称无冲突。
3. 再调用 `vwf_author({ op: "role_usage", id, draftDsl? })`（若当前对话持有未保存工作流草稿，**必须**一并传入 `draftDsl`）：
   - 若 `count > 0`：清晰列出所有引用该角色的工作流（含未保存草稿）及节点清单，说明重命名会导致引用失效，**拒绝重命名**（可建议解除引用后再改名，或新建变体角色）。
   - 若 `count === 0`：确认后调用 `vwf_author({ op: "update_role", id, name: newName, content, draftDsl? })`（若未改正文，先用 `get_role` 读出原 `content` 传入）。若宿主 `subprocess` 不可用导致报错，如实告知。

### 4. 删除自定义角色（引用检查 + 二次确认）
1. 调用 `vwf_author({ op: "list_roles" })` 核对角色：
   - 若不存在：如实告知。
   - 若为内置角色（`builtin: true`）：明确说明 12 个内置角色只读不可删除，停止操作。
2. 调用 `vwf_author({ op: "role_usage", id, draftDsl? })`（含当前未保存草稿 `draftDsl`）：
   - 若 `count > 0`：完整列出受影响工作流 ID / 名称（含是否未保存草稿）与具体节点清单，明确**拒绝删除**并告知需先解除所有引用。
3. 确认为零引用（`count === 0`）后，向用户展示二次确认卡片：
   - 目标角色 `id`、当前零引用核验结论、删除后文件不可恢复且会同步从 UI 角色管理面板消失；
   - 等待用户**明确二次确认**。
4. 收到明确确认后，调用 `vwf_author({ op: "remove_role", id, draftDsl? })` 并如实汇报结果（若宿主 `fs`/`subprocess` 不可用或删除失败，如实报错不伪造成功）。

---

## 七、内置模板模型覆盖（查看、保存与清除）

当用户只希望调整官方内置模板（如 `wf-construction-full-feature` / `wf-diagnose` / `wf-explore` / `wf-optimize`）的模型绑定而不复制新模板时：

1. **核对模板身份与现状**：
   - 调用 `vwf_author({ op: "list_workflows" })` 核对目标 `id`：
     - 若 `builtin: false`（自定义模板）：明确告知模型覆盖仅支持官方内置模板，引导直接修改该自定义模板自身的 `bindings.models` 并通过 `save_workflow`（传 `currentId`）保存。
     - 若 `builtin: true`（官方内置模板）：并行调用 `vwf_author({ op: "get_model_override", id })` 与 `vwf_author({ op: "models" })`。
2. **查看当前覆盖**：向用户清晰列出该内置模板各节点的当前生效模型、哪些节点来自覆盖层（节点级或 `$default`），以及当前 DSH 真实可用模型列表。
3. **保存模型覆盖**：
   - `save_model_override` 提交的是**完整覆盖映射**（整份替换而非局部增量合并）：若需在既有覆盖上增改单个节点，先用 `get_model_override` 读取现有映射合并后再提交；映射键只允许该内置模板真实存在的节点 ID 或 `"$default"`（未知节点键会被宿主拒绝）。
   - 与用户确认最终完整的覆盖映射（如 `{ "diagnose": { "provider": "...", "model": "..." } }` 或 `{ "$default": { "provider": "...", "model": "..." } }`）；若涉及 `dev` 与 `review` 节点，提醒核对异源组合要求。
   - **若用户希望清空全部覆盖**：不要调用 `save_model_override` 传 `{}`（宿主会拒绝空覆盖），应直接走下方「清除模型覆盖」。
   - 经用户确认变更清单后，调用 `vwf_author({ op: "save_model_override", id, overrides })`。
   - 成功后汇报已生效的覆盖映射、内置模板身份保持不变且 UI 实时同步（可按需提议用 `probe` 验证新模型连通性），**严禁**自动触发 `wf_run`。
4. **清除模型覆盖（恢复默认）**：
   - 向用户确认将清除目标内置模板的自定义模型覆盖并恢复内置默认模型绑定。
   - 确认后调用 `vwf_author({ op: "clear_model_override", id })`，如实汇报恢复结果（若失败如实报错，不伪造成功）。

---

## 八、一键实时模型连通性 Probe 与修复闭环

用户可在整图总览阶段或随时对未保存草稿、自定义模板或内置模板发起模型连通性 Probe：

1. **发起 Probe**：
   - 若针对已有模板（内置或自定义）：先调用 `list_workflows` 取出其最新 `dsl`（内置模板已自动合成当前模型覆盖）。
   - 调用 `vwf_author({ op: "probe", dsl, force })`：常规探测 `force: false`（可省略）；用户明确要求「强刷 / 跳过缓存 / 替换后复测」时传 `force: true`。
2. **分阶段汇报结果**：
   - **`stage: "static"`（静态校验未通过）**：明确说明蓝图存在静态结构/配置错误，宿主已短路**未发起任何外部模型探测请求**，先按 `errors` 修复静态问题后再探。
   - **`stage: "probe"`**：按去重 `provider / model` 输出结构化探测报告表，并标注是否命中短时缓存（`cached: true / false`）：

| `provider / model` | 探测状态 | 错误码 / 原因 | 受影响节点 (`nodes`) | 缓存标记 |
|---|---|---|---|---|

3. **异常、降级与修复闭环**：
   - 若返回 `code: "LLM_SERVICE_UNAVAILABLE"`（宿主 `llm` 服务不可用 / `status: "probe_degraded"`）、桥接故障（`status: "provider_error", code: "MODEL_BRIDGE_FAILED"` 或 `status: "isolation_unavailable", code: "MODEL_BRIDGE_UNAVAILABLE"`）、探针内部错误（`status: "probe_internal_error", code: "PROBE_INTERNAL_ERROR"`），或任意绑定探测失败（如 `provider_not_configured` / `model_not_configured` / `auth_failed` / `permission_denied` / `quota` / `rate_limit` / `timeout` / `model_unavailable` / `provider_unreachable`）：
     - **如实报告**错误码、可操作原因与受影响节点清单，**严禁伪造「全部连通」**。
     - 调用 `vwf_author({ op: "models" })` 列出当前可用替代模型，引导用户为受影响节点（或内置模板覆盖）选择替代模型。
     - 用户选定替换后，更新草稿绑定（或内置模型覆盖）并使用 `force: true` 再次执行 `probe` 复测。
   - **诊断语义边界**：对静态校验已通过的蓝图，Probe 仅作诊断与风险预警；若用户在知悉失败/降级风险后仍明确拍板保存，尊重用户决定继续走确认落盘流程（不越权硬禁保存）。
   - Probe 全部通过后只汇报结果与下一步选项，**严禁**自动调用 `wf_run`。
