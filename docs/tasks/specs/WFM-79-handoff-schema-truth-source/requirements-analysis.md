# 需求分析摘要 · WFM-79

> 本文件保留分析过程与取证证据。**权威定义以 `task-spec-V1.md` 为准**；任务状态以 Multica 为准。

## 输入识别

| 项 | 值 |
|---|---|
| 输入来源类型 | Multea Task（第 1 类：Multica Task 标识 `WFM-79`） |
| Multica profile | `wb-zcode-cloud` |
| Workspace | `workflow-manager`（`67df1776-4090-41d7-9281-29d286adeac8`） |
| Task UUID | `01a0e617-60a4-73ea-b750-cef5c5d0b410` |
| Project | `13f74764-12b2-49ea-9723-ee7bd2f2e23e`（workflow-manager） |
| 上游来源 | GitHub [crystepj-max/workflow-manager#257](https://github.com/crystepj-max/workflow-manager/issues/257) |
| 进入时状态 | `blocked` / `medium` |
| 分类 | bug |

> 该 Task 不在默认 workspace（`Jane AI`）中。按仓库 `AGENTS.md`「运行建设工作流前显式选择 MULTICA_PROFILE 与 MULTICA_WORKSPACE_ID」口径，改用 `wb-zcode-cloud` profile + workflow-manager workspace，并已回读确认 `workspace_id` 与 `project_id`。

## 已有裁定（非本次新增）

Task 评论区已有 owner（Chris P）在 2026-12-10 记录的方案裁定：真源定义为插件自带资产，Run 启动时复制私有副本并冻结，真源只负责副本的合法来源与升级入口，不参与运行期实时比对。本次分析**以该裁定为前提**，不重新裁决方向。

## 分诊

- 冗余性检查：`.agent-runs/schema/` 公共副本机制未被其他机制替代；`schemaPath()` 仍是唯一解析入口。无重复实现。
- 历史拒绝：`.out-of-scope/` 不存在，无历史拒绝记录。
- 与 WFM-71（schema 加固余项）、WFM-72（schema 深度加固）、WFM-73（整链校验）、WFM-80（target 前进）同域但不重叠：#71/#72 改 schema 内容，本任务改「用哪份 schema」；WFM-73/WFM-80 是本任务的**下游**。

## 取证证据（本次实测）

### 1. 滞后副本确实会误拒

```
$ node scripts/cwf-validate.mjs .agent-runs/schema/handoff.schema.json.bak-pre-chore110 \
    docs/design/construction-workflow/examples/08-acceptance-package-lightweight.json
... invalid
  (root): 分支 acceptance_package：/payload/assembled: 缺少必需属性 design_package_ref
  (root): 分支 acceptance_package：/payload/assembled: 缺少必需属性 review_proof_ref
  (root): 分支 acceptance_package：/payload/assembled: 缺少必需属性 test_proof_ref
EXIT=1

$ node scripts/cwf-validate.mjs docs/design/construction-workflow/handoff.schema.json \
    docs/design/construction-workflow/examples/08-acceptance-package-lightweight.json
... valid
EXIT=0
```

同一份当前合法的记录，在旧副本下被拒、在真源下通过。证明「副本滞后 → 误拒」是真实故障而非理论风险。

### 2. 公共副本当前与真源一致

`diff .agent-runs/schema/handoff.schema.json docs/design/construction-workflow/handoff.schema.json` → 无差异。缺陷当前处于潜伏态，尚未造成在盘记录错误。

### 3. 第三级兜底是死代码

`scripts/cwf-record.mjs:41` 兜底到 `scripts/handoff.schema.json`，该文件不存在。注释所称「随 skill 分发的资产副本」从未就位。

### 4. 历史 Run 全部依赖公共副本

`.agent-runs/` 下 50 个 Run 目录，**没有任何一个**含私有 `handoff.schema.json`；共 293 条记录。改造后必须有回落策略，否则历史证据无法复核。

### 5. 插件资产打包现状（纠正裁定中的一处前提）

裁定称「插件包 files 仅含 cordis.patch.yml / dist/ / src/，并未打包 schema / 内置 skill / 角色等规范资产」。实测：

- `packages/dsh-visual-workflow/dist/` 已随包分发：`roles/*.md`（13 份）、`builtin-roles.json`、`outcome-presets.json`、`node-isolation-schema.json`、`cwf-validate.mjs`、`locales/*.json` 等。
- **只缺** `handoff.schema.json` 这一项。
- `dist/` 被 `.gitignore` 忽略，需 `npm install`（`prepare`）或 `npm run build` 才存在。

结论：落地第 1 步不是新建资产体系，而是在既有 `build-bundle.mjs` 清单加一项 + `check-dist-fresh.mjs` 加新鲜度校验。

### 6. 外仓库场景真实存在

`/Users/chris/workspace/dev-flow` 无 `docs/design/construction-workflow/`。因此公共副本存在的原始理由（外仓库无本仓 docs 路径）成立，插件资产对外仓库是**唯一**可行真源。

## 决策过程

| 轮次 | 决策主题 | 选项 | 用户选择 |
|---|---|---|---|
| 1 | 历史 Run 兼容 | 回落并标注非冻结 / fail closed / 回填副本 | 回落当前插件真源，明确标注「非冻结校验」 |
| 2 | 溯源落点 | 只写 run.json / 写入记录信封 | 只写 run.json |
| 3 | 真源解析顺序 | 插件优先+docs 回落 / 插件唯一 / 拆两片 | 插件优先 + 本仓 docs 回落 |

Agent 补充判断（未改变产品结果，已在规格中说明推导来源）：本仓内 dist 资产须与 `docs/` 哈希一致才采用，否则跳过并告警。理由是任务原始验收要求「滞后副本不得静默按旧规则放行」——若 dist 无条件优先，只是把影子从 `.agent-runs/schema/` 挪到 `dist/`，缺陷未消除。

## 体量判定

**M**。路径清晰（裁定已定方向、四级顺序已定），但涉及两个脚本 + 插件构建链 + 契约文档 + 测试，单执行会话可完成。不拆片：用户已明确否决中间态。

## 未决产品事项

0。

## 产物

- `docs/tasks/specs/WFM-79-handoff-schema-truth-source/task-spec-V1.md`
- `docs/tasks/specs/WFM-79-handoff-schema-truth-source/definition-check.md`
- 本文件
