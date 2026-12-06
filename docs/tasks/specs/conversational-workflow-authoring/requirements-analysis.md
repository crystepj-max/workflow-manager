# 需求分析摘要：对话式工作流构建能力包（替代可视化 UI 编排）

| 元数据 | 值 |
|---|---|
| 需求来源 | 用户会话自然语言录入（2026-12-06） |
| 分类 | `enhancement` |
| 体量判定 | `sized-m`（拆分为 2 个可独立 UAT 的完整功能切片） |
| 目标仓库 | `workflow-manager` |
| 目标 Multica 平台 | `https://api.multica.ai`（CLI profile：`wb-zcode-cloud`） |
| 目标工作区 / 项目 | `workflow-manager`（`67df1776-4090-41d7-9281-29d286adeac8`） / `workflow-manager`（`13f74764-12b2-49ea-9723-ee7bd2f2e23e`） |
| 父 Task | `WFM-1329` / `01a24aa4-0cf9-735b-8131-3c52646e3811`（`env_role=independent`，`priority=high`） |
| 子切片 1 Task | `WFM-1330` / `01a24aa4-58f9-7301-b856-5d2f52382a5c`（`env_role=member`，前置依赖：无） |
| 子切片 2 Task | `WFM-1331` / `01a24aa4-9aa4-7a81-b8a1-c76c409b0490`（`env_role=member`，前置依赖：`01a24aa4-58f9-7301-b856-5d2f52382a5c`） |
| 基线状态 | V1 已人工确认（定义时间 `2026-12-06T14:02:54Z`，Multica Task 已写入 `dev-flow.definition.v1` 并进入 `todo`，未决产品事项 = 0） |

---

## 1. 原始用户诉求

用户希望改变当前依赖复杂可视化 UI 表单与连线来配置工作流的方式，改为在 DSH 中通过与 AI 的自然对话构建完整工作流：从起始节点开始，AI 引导用户逐步确定经过哪些节点、每个节点分别采用哪些 `provider` 和 `model`、以及节点之间的逻辑分支，直至到达终点。

## 2. 现状核查与冗余性结论（基线 `origin/main @ 6162d6b`）

- **是否已实现**：未实现。历史规划文档（`wayfinder/tickets/T-07-conversational-authoring.md`、`docs/工作流统一引擎需求规格.md` FR-7）曾提及对话式创作 Skill，但当前仓库 `dsh/skills/` 下仅有 `execution-plan` 与 `requirements-analysis`，Multica `workflow-manager` 项目亦无重复工单。
- **已有可复用权威底座**：
  - 蓝图 Schema 与唯一校验内核：`docs/design/blueprint-schema.md`、`scripts/validate-core.cjs`（宿主校验管道 `validatePipeline` 强制 `{ requireModels: true }`，且同时兼容蓝图形态与 DSL 形态入参）。
  - 宿主完整 RPC 管线：`packages/dsh-visual-workflow/src/host.js` 已实现 `vwf.workflows.list|save|remove`、`vwf.workflows.modelOverride.get|save|clear`、`vwf.validate`、`vwf.probe`、`vwf.models`、`vwf.outcomePresets.list`、`vwf.roles`、`vwf.roles.get|usage|validate|create|update|remove`；其中 `vwf.workflows.save` 已实现「校验 → 落盘 `~/.dsh/visual-workflow/templates/<id>.json` → 调用 `scripts/generate.mjs user` 同步自包含 Skill `~/.dsh/skills/<id>/`（失败自动回滚）」。
- **当前核心缺口**：
  - `host.js` 当前仅向 AI 注册了 4 个运行态/诊断工具（`wf_run`、`vwf_workspace`、`wf_control`、`vwf_debug`），AI 无法调用上述构建类 RPC。
  - 缺少把自然对话编排为合法工作流蓝图并完成校验与落盘的专用构建 Skill。

## 3. 已确认的 5 项产品决策（未决产品事项 = 0）

| # | 决策主题 | 最终选择 | 核心依据 | 确认时间 |
|---|---|---|---|---|
| D1 | 底层通道与现有 UI 关系 | **1A**：插件宿主暴露受控 AI 工具面 + 专用对话构建 Skill，保留现有可视化 UI 兼容 | AI 与 UI 共享单一事实源（校验内核、DSH Home 路径、原子回滚、实时模型/角色/探针）；任意项目开箱即用；对话保存后画布立即可见可微调 | 2026-12-06 |
| D2 | 功能覆盖范围与切片拆分 | **2A**：按 2 个可独立 UAT 切片交付（切片 1 主闭环 + 切片 2 角色/内置覆盖/Probe） | 切片 1 最快交付完整对话建流体验；切片 2 收口剩余需折返 UI 的动作，边际成本低且复用现有 RPC | 2026-12-06 |
| D3 | 对话引导模式与确认门禁 | **3A**：自适应双轨引导 + 落盘前整图总览确认门禁（校验失败 AI 自修最多 3 轮） | 兼顾零起点逐步引导与熟手快速起草/改旧模板，同时用整图终审门禁防止误解分支或误覆写 | 2026-12-06 |
| D4 | 无人值守许可（`unattended`） | **4A**：允许无人值守（`unattended = true`） | 规则与验收清晰、复用既有权威 RPC，代码/测试/PR 审查适合自动推进，人工聚焦最终产品模式真机对话 UAT | 2026-12-06 |
| D5 | 优先级与 Multica 任务组织 | **5B**：优先级 `high`（P0）；1 个父 Task + 2 个子切片 Task | 最高日常优先级推进；父 Task 归档能力包全貌，子切片同组串行且各自可独立 UAT | 2026-12-06 |

## 4. 双切片结构与依赖关系

```text
WFM-1329 (父 Task / env_role=independent / env_group=01a24aa4-0cf9-735b-8131-3c52646e3811)
  ├── WFM-1330 切片 1：对话式自定义工作流构建主闭环
  │     env_role=member | 前置依赖：无 ([])
  │     spec_ref: docs/tasks/specs/conversational-workflow-authoring-s1-core/task-spec-V1.md
  └── WFM-1331 切片 2：对话式角色管理、内置模板模型覆盖与实时模型 Probe
        env_role=member | 前置依赖：WFM-1330 (01a24aa4-58f9-7301-b856-5d2f52382a5c)
        spec_ref: docs/tasks/specs/conversational-workflow-authoring-s2-ops/task-spec-V1.md
```

## 5. 共同不修改范围

- 不删除、不重构现有可视化编辑器 UI（对话保存结果与 UI 画布实时互通）。
- 不修改现有蓝图 Schema（`docs/design/blueprint-schema.md`）与 `scripts/validate-core.cjs` 校验规则。
- 不在对话构建完成并保存后自动执行 `wf_run`。
- 不将用户自定义工作流自动提交到仓库 `templates/`。
