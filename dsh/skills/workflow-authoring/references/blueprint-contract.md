# Workflow Blueprint / DSL 权威编写速查（自包含参考）

> 本文档随 `workflow-authoring` Skill 分发，与宿主统一校验内核（`validateBlueprint(..., { requireModels: true })`）保持一致。调用 `vwf_author({ op: "validate", dsl })` 时，支持直接传入 **Blueprint 形态**（带 `displayName` + `bindings.models`）或 **VWF DSL 形态**（带 `name` + 节点内联 `model`）。推荐组装 **Blueprint 形态**，字段与落盘 JSON 1:1 对应。

---

## 1. 顶层字段

| 字段 | 必填 | 类型 / 规则 | 说明 |
|---|---|---|---|
| `id` | 是 | `string`，`/^[a-z0-9]+(-[a-z0-9]+)*$/` | kebab-case 唯一标识（如 `my-code-review`）；不得与内置模板撞名 |
| `displayName` | 是（蓝图形态） | 非空 `string` | 中文或易读展示名，同时作为生成 Skill 的触发词（DSL 形态对应 `name`） |
| `description` | 推荐 | `string` | 工作流用途与适用场景摘要 |
| `entry` | 是 | `string` | 起始节点 `id`（必须存在于 `nodes` 且拓扑唯一入口一致） |
| `control` | 是 | `{ maxRounds, retryPolicy?, maxRoundsExhausted? }` | `maxRounds` 为 `1`–`9` 的整数（自动回退轮次上限） |
| `nodes` | 是 | `Node[]`（非空） | 工作流节点数组 |
| `edges` | 是 | `Edge[]`（非空） | 节点间路由边数组 |
| `bindings` | 是（蓝图形态） | `{ models: { [nodeId]: { provider, model } } }` | 每个非机械节点必须绑定真实可用 `provider` + `model`（DSL 形态可写在 `node.model`） |
| `heteroCheck` | 可选 | `"weak"` \| `"strong"` \| `"off"` | 缺省为 `"weak"`；同时含 `dev` 与 `review` 节点时生效（见 §6） |
| `onMaxRounds` | 可选 | `"return"` \| `"auto-reschedule"` | 达到 `maxRounds` 后的行为声明 |
| `workspace` | 可选 | `{ template_id, resource_kind? }` | `template_id` ∈ `construction \| wf-optimize \| wf-diagnose \| wf-explore`；`resource_kind` ∈ `git \| files \| document \| config \| other`（仅 optimize 类需要） |
| `humanDecision` | 可选 | `{ maxRoundsReachedOptions?: string[] }` | 额度耗尽控制选项，每项 ∈ `USER_ACCEPTED \| ADD_BUDGET \| STOP`，不可为空数组 |
| `bundleRoles` | 可选 | `boolean` | 为 `true` 时随生成 Skill 打包角色目录快照 |

---

## 2. 节点字段（`nodes[]`）

| 字段 | 必填 | 类型 / 规则 | 说明 |
|---|---|---|---|
| `id` | 是 | 非空 `string` | 节点唯一标识；**禁用保留 ID**（见 §7） |
| `profile` | 是 | 非空 `string` | 角色 `id`（从 `vwf_author({ op: "list_roles" })` 选用，或通过 `create_role` 就地创建自定义角色后绑定） |
| `label` | 推荐 | `string` | 节点展示名（画布与总览显示） |
| `goal` | 是 | 非空 `string` | 节点执行目标、输入约定与输出要求；`fanout` 节点必须包含 `{{item}}` |
| `kind` | 可选 | `"worker"` \| `"fanout"` | 缺省为 `"worker"`；并行扇出节点规则见 §5 |
| `inputs` | 可选 | `Array<{ name, from, artifact?, required?, default? }>` | 声明从上游节点结果（如 `$.results.<nodeId>.<field>`）引入的输入（`fanout` 禁用） |
| `output` | 推荐 | `object` | 结构化输出契约：`schema`、`outcomePath`、`completionPath`、`consistency`、`files`、`successCondition` |
| `verifyBranch` | 可选 | `boolean` | 为 `true` 时，`output.schema.required` 必须包含 `verified_branch` 与 `verified_head`（`fanout` 禁用） |
| `manualCheck` | 可选 | `boolean` | 旧式人工确认门禁；**禁止与 `$human-decision` 同图**，新工作流优先用 `$human-decision` |
| `model` | DSL 形态必填 | `{ provider, model }` | 蓝图形态统一放在顶层 `bindings.models[node.id]` |

### `output.files` 允许值
键为产出文件名，值必须属于：`json | markdown | text | html | canvas | flowchart | diagram`。

---

## 3. 业务结果路由（推荐模式：`outcomePath` + `outcome` 边）

当节点存在条件分支时，**优先使用 `outcomePath` 模式**：

1. 在节点 `output` 中声明：
   - `outcomePath`：`$.field` 形式（如 `$.route` 或 `$.verdict`）；
   - `schema`：JSON Schema（`type: "object"`），包含该路径字段且其取值**必须可穷举**（`enum` / `const` / `oneOf` 常量或 `boolean`），并加入 `required` 与 `additionalProperties: false`（建议）。
2. 为 `outcomePath` 的**每一个枚举值**都配置一条对应的出边：
   `{ "from": "<nodeId>", "to": "<targetNodeId | $end | $human-decision>", "outcome": "<ENUM_VALUE>", "countRound"?: true }`
3. **互斥禁忌**：声明了 `outcomePath` 的节点：
   - 禁止再声明 `output.successCondition`；
   - 禁止发出 `on: "success"` / `on: "failure"` 边（仅允许 `outcome` 业务边，或按需加 `on: "technical"` 边）；
   - 禁止在边上使用 `when`。
4. **单路径无分支节点**（无需条件分叉）：可不声明 `outcomePath`，直接使用 `{ "from": "a", "to": "b", "on": "success" }`（若有 `successCondition`，必须同时提供 `on: "failure"` 出口）。
5. **内置结果预设**：先调用 `vwf_author({ op: "outcome_presets" })` 查看现成预设（如 `construction-review-route`、`diagnose-review-route`、`optimize-evaluator`、`explore-evaluator`），直接复用字段名与枚举值。

### 回退边与环路规则
- 回退（打回重做）边在业务边上加 `"countRound": true`（仅业务边可声明 `countRound`，`on: "technical"` 等不可声明）。
- 任何由回退形成的环（强连通分量）**必须存在出口**（能离开环或到达 `$end` / `$human-decision`），否则校验报错「业务结果环缺少出口」。
- `control.maxRounds` 必须为 `1`–`9` 的整数。

---

## 4. 人工决策点（`$human-decision`）

需要流程暂停并交由人工选择下一步时，将边目标指向保留节点 `"$human-decision"`：

- **业务结果边模式（推荐）**：当节点经 `outcome` 边进入 `$human-decision` 时，`$human-decision` **必须至少有一条 `outcome` 出边**，且不得与 `result` 字段混用：
  - 入边：`{ "from": "review", "to": "$human-decision", "outcome": "CONFIRM" }`
  - 出边：`{ "from": "$human-decision", "to": "$end", "outcome": "CONFIRM_PROCEED" }` 或 `{ "from": "$human-decision", "to": "dev", "outcome": "REWORK", "countRound": true }`
- **旧式 `success` 边模式**：当节点经 `on: "success"` 进入 `$human-decision` 时，出边写 `{ "from": "$human-decision", "to": "$end", "on": "success", "result": "SHIP" }`（`result` 须为 `SCREAMING_SNAKE` 业务名，不得与 `outcome` 同边混用）。
- **控制类 Result 禁作蓝图出边**：`USER_ACCEPTED`、`ADD_BUDGET`、`STOP` 由运行期框架解释（仅可在顶层 `humanDecision.maxRoundsReachedOptions` 中配置），**禁止**用作 `$human-decision` 出边的 `outcome` 或 `result` 值。
- **禁忌**：使用 `$human-decision` 的蓝图禁止同时使用 `manualCheck: true` 或顶层/节点 `approved` 字段。

---

## 5. 并行扇出节点（`kind: "fanout"`）

- 必填：`kind: "fanout"`、`items`（引用的上游节点须沿 `success` 边先于本节点）、`goal` 中必须包含 `{{item}}` 占位符、`failOn`、以及至少一条 `on: "failure"` 出边。
- 禁用：`output.successCondition`、`output.outcomePath`、`output.completionPath`、`manualCheck`、`verifyBranch`、`inputs`、指向 `$human-decision` 的边、`outcome`/`technical` 边。

---

## 6. 异源检查（`heteroCheck`）

当蓝图中同时存在开发节点与审核节点（按节点 `id` 或 `profile` 为 `dev` / `review` 识别）时触发：

| 档位 | 规则 |
|---|---|
| `"weak"`（默认） | `dev` 与 `review` 不能绑定完全相同的 `provider + model`（允许同 provider 下不同 model，或不同 provider） |
| `"strong"` | `dev` 与 `review` 必须使用**不同的 `provider`** |
| `"off"` | 关闭异源校验（**仅允许用户明确要求关闭时设置**） |

---

## 7. 保留 ID 禁区

节点 `id` 严禁使用以下系统保留值或原型键：
- `$end`、`$entry`、`$new-round`、`$human-decision`
- `__proto__` 及 `Object.prototype` 属性名（如 `toString`、`constructor`、`valueOf`）

---

## 8. 最小合法蓝图示例（开发 → 审核，打回重做 / 通过结束）

```json
{
  "id": "demo-dev-review",
  "displayName": "开发审核示例流",
  "description": "实现代码后由独立审核角色审查，不通过则打回重做（最多 3 轮），通过则结束。",
  "entry": "dev",
  "control": {
    "maxRounds": 3
  },
  "heteroCheck": "weak",
  "nodes": [
    {
      "id": "dev",
      "profile": "dev",
      "label": "代码实现",
      "goal": "按任务目标完成实现并自测，汇报改动摘要。若来自审核打回，先逐项修复审核反馈问题。",
      "output": {
        "outcomePath": "$.route",
        "schema": {
          "type": "object",
          "properties": {
            "route": { "type": "string", "enum": ["READY", "BLOCKED"] },
            "summary": { "type": "string" }
          },
          "required": ["route", "summary"],
          "additionalProperties": false
        }
      }
    },
    {
      "id": "review",
      "profile": "review",
      "label": "代码审核",
      "goal": "对照需求与代码质量审查实现，仅给出明确结论与问题清单，不直接改代码。",
      "output": {
        "outcomePath": "$.route",
        "schema": {
          "type": "object",
          "properties": {
            "route": { "type": "string", "enum": ["APPROVE", "RETURN_DEV"] },
            "feedback": { "type": "string" }
          },
          "required": ["route", "feedback"],
          "additionalProperties": false
        }
      }
    }
  ],
  "edges": [
    { "from": "dev", "to": "review", "outcome": "READY" },
    { "from": "dev", "to": "$end", "outcome": "BLOCKED" },
    { "from": "review", "to": "$end", "outcome": "APPROVE" },
    { "from": "review", "to": "dev", "outcome": "RETURN_DEV", "countRound": true }
  ],
  "bindings": {
    "models": {
      "dev": { "provider": "<真实可用provider>", "model": "<真实可用model-A>" },
      "review": { "provider": "<真实可用provider>", "model": "<真实可用model-B>" }
    }
  }
}
```

> **提示**：示例中的 `<真实可用provider>` / `<真实可用model-*>` 仅为占位示意，实际组装蓝图时**必须**替换为 `vwf_author({ op: "models" })` 返回的真实值。

---

## 9. 常见校验报错速查

| 报错特征 / 坐标 | 常见原因与修法 |
|---|---|
| `$.id` 报错 | `id` 不是 kebab-case，或与内置/已有自定义模板重名（更新已有自定义模板须传匹配 `currentId`） |
| `$.displayName` 报错 | 缺少中文展示名，补充非空 `displayName` |
| `$.control.maxRounds` 报错 | `maxRounds` 不是 `1`–`9` 的整数 |
| `$.bindings.models` 报错 | 有非机械节点未配置 `provider`/`model`，或 `dev`/`review` 违反 `heteroCheck` 异源要求 |
| `$.nodes[x].output.outcomePath` 报错 | 路径不是 `$.field`、未在 `output.schema` 声明、叶子不可穷举、或混用了 `success`/`failure`/`when` |
| `$.nodes` 环缺少出口 | 回退环路中没有任何分支可达 `$end` 或 `$human-decision`，需补充终止出口边 |
| `$.edges[i].countRound` 报错 | `countRound` 写在了非业务边（如 `on: "technical"`）上，或值非布尔 |

---

## 10. 自定义角色、内置模型覆盖与实时 Probe 契约速查

### 自定义角色操作边界
- **名称规则**：调用 `validate_role({ name, excludeId? })` 预检；禁止与 12 个内置角色或现有自定义角色冲突（NFC / 大小写不敏感）。
- **全局生效与引用保护**：`update_role` 仅改正文按 `id` 全局生效；重命名或 `remove_role` 均会结合 `draftDsl` 全量统计引用，存在任何引用即被宿主拒绝。

### 内置模板模型覆盖映射（`save_model_override`）
- 仅限官方内置模板（`builtin: true`）；`save_model_override` 提交的是**完整覆盖映射**（整份覆盖，非增量 patch；保留既有节点覆盖须先用 `get_model_override` 读取合并）。
- 映射键仅允许该内置模板中真实存在的节点 `id` 或兜底键 `"$default"`，值为 `{ "provider": "<provider>", "model": "<model>" }`；未知节点键、缺字段或空对象均会被宿主拒绝；恢复默认必须调用 `clear_model_override({ id })`。

### 实时模型连通性探针（`probe`）
- 入参：`{ dsl, force?: boolean }`（`force: true` 跳过 5 秒短时缓存强刷）。
- `stage: "static"`：蓝图静态校验失败，未发起任何外部 LLM 调用，优先修复 `errors`。
- `stage: "probe"`：返回去重 `results[]`（每项含 `provider`、`model`、`nodes[]`、`status`、`code?`、`message?`）及 `cached` 标记；常见状态与错误码对应如下：
  - 宿主/桥接类：`status: "probe_degraded"` + `code: "LLM_SERVICE_UNAVAILABLE"`（或顶层 `code: "LLM_SERVICE_UNAVAILABLE"`，宿主 `llm` 不可用）、`status: "provider_error"` + `code: "MODEL_BRIDGE_FAILED"`（隔离模型桥调用失败）、`status: "isolation_unavailable"` + `code: "MODEL_BRIDGE_UNAVAILABLE"`（隔离模型桥不可用）、`status: "probe_internal_error"` + `code: "PROBE_INTERNAL_ERROR"`（探针/宿主内部契约异常，非 Provider 结论）。
  - 配置与 Provider 类：`status: "provider_not_configured"`（`PROVIDER_NOT_CONFIGURED`）、`status: "model_not_configured"`（`MODEL_NOT_CONFIGURED`）、`status: "auth_failed"` / `"permission_denied"`、`status: "quota"`、`status: "rate_limit"`、`status: "timeout"`、`status: "model_unavailable"`、`status: "provider_unreachable"`、`status: "provider_error"`（如 `EMPTY_RESPONSE`）。
