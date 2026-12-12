# 建设 · 完整功能开发 · DSH 轨道 Runbook

> **定位**：本文件只给 **DSH 轨道的操作序列**——按什么顺序敲哪些命令、现场纪律是什么。
> **产品主链语义权威**：`docs/design/ai-task-define-delivery/single-task-delivery-m2.md`（阶段、返工上限 3、验收严格三态、定义外置）。
> **证据与记录语义权威**：`docs/design/construction-workflow-portable-contract.md`（含 §8.3 呈递/签收前证据链校验 ①–⑫、§7.3 Integration Checkpoint）。
> **现场布局权威**：`docs/design/workspace-directory-convention.md` + 本仓实例化说明（worktree 锚定、路径派生、决策六）。
> **执行 Profile**：正式内置蓝图 `templates/wf-construction-full-feature.json` → 生成 `.generated/wf-construction-full-feature/`，安装态 skill `wf-construction-full-feature`。
> 本 runbook **不复制**上述语义；冲突时以上述权威为准。

**脚本路径**：本 runbook 全部命令使用工程真源 `scripts/<名称>.mjs`，在仓库根或本 Run 的 worktree 内执行。
常量：`auto_rework_limit = 3`（与 `rollback_budget` 默认 3 对齐，产品拍板）。

---

## 0. Run 引导

```bash
# 以 Multica Task UUID 建立本地 Run/worktree
node scripts/cwf-run-init.mjs <Multica Task UUID> <run_id>
```

- 产出独立分支 / worktree / `.agent-runs/<run_id>/run.json`。
  **路径一律由 `scripts/workspace-paths.mjs` 派生，不得自行拼接**（约定 §1.4/§1.6）：
  worktree = `<主检出父目录>/<仓库名>-worktrees/<分支名>/`（相邻容器，**不在仓库内**）；
  运行目录 = **主检出**的 `.agent-runs/<run_id>/`（产物锚定主检出，不写进工作树——工作树才是可随时丢弃的目录）。
  任一工作树内执行 `cwf-run-init.mjs` 都得到同一套路径：锚点是主检出（`--git-common-dir`），不是当前目录。
- **handoff schema 副本（WFM-79）**：初始化时把 schema 复制一份到 `.agent-runs/<run_id>/handoff.schema.json` 并**全程冻结**；来源（插件资产 / 仓库真源）、插件版本、资产 SHA-256 与建立时间**与副本同步落盘**在 `handoff.schema.provenance.json`，并一并写入 `run.json.handoff_schema`。版本取「资产所属插件包」的版本，与副本来源同源。
- 若上一次初始化在写完副本、尚未写溯源之间中断，重试会报**孤立副本**可恢复错误：确认可重建就删掉该 run 目录重跑 `cwf-run-init`；需保留原副本则加 `--adopt-orphan-schema`。领养**保留副本字节**，且只有字节与当前真源一致时才把来源归到当前层级；不一致时来源记为 `unknown`、版本置空，并在 `run.json` 持久留下 `adopted_orphan` 与 `source_verified: false`，不冒充当前版本。
- 复用既有副本前会校验溯源字段完整性与副本哈希：来源记录为空、缺字段或哈希与副本不符时报可恢复错误（哈希不符也可能是冻结后被动过），不会沿用旧版本与旧冻结时间。
- 上面两类情形（孤立副本、哈希不符）都可以用 `--adopt-orphan-schema` 恢复，二者进入同一套领养逻辑。`cwf-run-init` 会阻断并要求人工选择；日常 `cwf-record write/check` **不阻断**，按副本内容继续校验，但会把「来源不可核实」显式告警出来。
- run.json 绑定**需求基线版本**（与 Multica Task 的定义元数据一致）；之后不得静默换版。
- 规范升级不影响正在跑的 Run：副本不会刷新，也不用重新 `run-init`。发现插件资产已升级时**不改写本 Run 副本、不报错阻断**，仅可提示存在新版本。
- **不再写 `.agent-runs/schema/`**（旧的跨 Run 共享副本位置，会让校验依据取决于「谁最后初始化」）。校验来源顺序见契约 §8.4。
- **历史 Run（无私有副本）**复核时按回落来源校验，输出会标注「非冻结校验」——该结论不得当作「按当时代规则通过」的合规依据，也不为它补造副本。
- **之后全部工作在该 worktree 内进行**；任何 git / npm 命令一律 `git -C <worktree>` 或先 `cd <worktree>`，并核对 `git rev-parse --abbrev-ref HEAD` = `run.json.work_branch`，不一致即停（不得在主检出或别的 worktree 里"顺手"执行）。**本条只约束「在哪里干活」；「产物写到哪里」由上面的锚定规则约束（写主检出）。**
- 同时登记本任务的**插件命名空间**（= run_id）与**开发 DSH 固定端口**：写在 `run.json.env_resources` 的 `plugin_namespace` 与 `dev_dsh_port`。
- **开发 DSH 是唯一实例，端口固定 9527**（约定 §决策六）。运行期一切 DSH 开发操作都在这一实例上，不为每个 Run 分配独占 Home：

```bash
npm run dev:plugin -- start --task <run_id>   # 确保 9527 在跑，并登记本任务为当前激活任务
npm run dev:plugin                            # status：固定地址 / 运行状态 / 当前激活任务 / 插件注册名
npm run dev:plugin -- stop --task <run_id>    # 登记本任务插件「已停用并注销」（收口回收的前置）
```

  - **同一时刻只允许一个任务激活插件**：上一个任务仍激活时，`start` 会重启开发环境清空其动态插件（DSH 重启是清空动态插件的唯一可靠手段），并提示「停掉了谁、现在跑的是谁」。
  - **插件注册名必须带任务命名空间前缀**（`<run_id>-vwf-<哈希>`），禁止裸名；`--task` 缺省时由 `.agent-runs/` 下唯一登记的 Run 推断，多于一个即报错不猜。
  - **固定端口被其他进程占用时报错并指名占用者**，脚本不会自动改端口。
- **taskId / workspace 键必须带 Run 命名空间**：以 `run.json.task_id_namespace`（= run_id）为前缀，如 `cwf-185-01-uat-01`；不得用无前缀裸名，避免与其他任务撞名。插件注册名同源遵守此规则。

---

## 1. 实施前检查（硬门禁，先于建 Run 之后、开发之前）

```bash
node scripts/construction-preflight-gate.mjs \
  --multica-task-id <Task UUID 或标识> \
  --multica-profile <已确认的 Multica profile> \
  --multica-workspace-id <workspace UUID> \
  --repo <目标仓库> --run-baseline <Run绑定版本>
```

检查从指定 Multica profile/workspace 读取 Task 当前状态、项目、负责人、定义元数据、依赖及依赖状态；规格正文和 Definition Check 仍保存在目标仓库。Multica 当前状态只接受 `todo` / `in_progress`；依赖必须同时满足 `status=done` 与 `status_category=done`。缺少 `dev-flow.definition.v1`、`dev-flow.dependencies.v1`（无依赖须显式为 `[]`）、profile/workspace 不匹配或 CLI 不可用时均阻断，不读取本地 `registry.json`、`BOARD.md` 或旧任务卡回退。

**失败** → Run `BLOCKED`、写明原因并停止，不进入开发；Task 状态由 Multica 管理，不在本地登记册或该门禁中改写。执行历史通过 `multica issue runs <Task UUID>` 查询；`.agent-runs/` 仅保存本地工作流的详细阶段证据。

通过后按 Multica 元数据中的环境组/角色安排物理工作区；依赖是否完成仍以 Multica 状态为准，不使用本地成员状态副本。随后将已定义规格导入为已确认 `requirements_baseline`（注明定义外置导入，不再呈递基线确认门）、写入说明性 `design_package`（`outcome=package_ready`，仅证据链底物），不得再开 design 人工决策门。

---

## 2. 起跑主链（引擎驱动）

先按当前会话的实际工具清单分别检查 `wf_run` 与 `workflow`；不得按 Skill 文案、安装状态或历史会话推断工具能力。执行路径就绪后，才用正式内置模板起跑；节点顺序、出边路由、回退额度、人工挂起均由引擎按蓝图执行：

- **正式路径** `wf_run`：`templateId = wf-construction-full-feature`，`taskId` 带 Run 命名空间前缀；本次运行即同一 Logical Run，可续跑、暂停、指导。此模板包含模型节点，`wf_run` 提供的宿主隔离路由是唯一正式执行路径。
- `workflow` 直接执行编译产物只适用于纯机械工作流，不适用于本模板模型节点；不得为绕过隔离要求而降级调用。
- 仅纯机械工作流且启动前检查确认当前工具清单中没有 `wf_run`、尚未调用任何执行工具且 `workflow` 可调用时，才可按既有降级契约执行 `.generated/<templateId>/script.mjs` + `meta.json`；须提示运行记录退化为单段、无完成类型、不可从看板续跑。
- 只有启动前预检确认没有适用执行路径、且尚未调用任何执行工具时，才在启动工作流前继续完成不依赖引擎的调查、证据收集与准备，并将其作为主任务直接交付，不能伪装成节点产物或正式 Run 结果。
- 只有尚未调用执行工具，或工具明确确认未创建 Run 时，才可说明“工作流执行未启动”；此结论不是正式 Run 状态。确认未创建 Run 时不得创建或声称 Logical Run ID、Run 状态、节点结果、生命周期状态、UAT 签收或正式 Run 预算记录，也不得改写成 `BLOCKED` / `WAITING_HUMAN`。
- 执行工具已调用但超时、报错或未返回创建结果/Run 状态时，说明“启动结果/Run 状态未确认”；按工具清单中的只读查询能力检查真实状态，不得重发启动、伪造状态，或推断 Run 不存在、UAT 尚未到达、没有预算记录或预算为零。
- 状态机语义（`WAITING_HUMAN` / `AWAITING_HUMAN_<id>` / `FAILED_ITEM_CAP` / 额度耗尽 `MAX_ROUNDS_REACHED` 等）与续跑 args 以生成 skill 的 `runbook` 节与 `docs/design/blueprint-schema.md` §2.4、§6 为准。

> **退役说明**：旧 Bootstrap Profile 由 controller 会话逐节点解释专业结果并手工路由（原 runbook §3/§4 与旧 §6.3/§6.4 小节）。该 shim 已随 #77（业务结果路由）、#72/#118（受控人工决策）、#73（`countRound` 额度）落地而退役，**不得再按会话手工路由替代引擎**。九项 shim 的逐项收敛记录见 `docs/design/construction-workflow-portable-contract.md` §9.6。

---

## 3. 回退与额度记账（人工退回 / 引擎外手工回退时）

```bash
node scripts/cwf-record.mjs rollback <runDir> dev            # 自动返工：耗额度，上限 3
node scripts/cwf-record.mjs rollback <runDir> dev \
  --by human --decided-by <验收人> --reason "acceptance reject: <摘要>"   # 人工退回：不耗额度
```

技术重试、挂起、人工退回触发的返工**不消耗**自动返工额度；人工退回后新一轮交付重新拥有 3 轮。

---

## 4. UAT 准备 → 呈递等待验收

1. 按 `docs/design/ai-task-define-delivery/uat-card-template.md` 生成验收卡（落 run 目录 `uat-card.md`）。
   每条验收项必须声明**执行时机**（`裁决前可观测` / `收口后观测`）；「收口后观测」项写进卡片「收口后复核」区，**不得**混入裁决清单或作为裁决前置。一张卡至少一项「裁决前可观测」项，全不可观测属定义不完整 → 退回定义阶段。规则出处：`single-task-delivery-m2.md` §5、`public-task-contract.md` §6.2。
2. Integration Checkpoint，再组装 `acceptance_package`（`status=awaiting_decision`）：

```bash
node scripts/cwf-checkpoint.mjs .agent-runs/<run_id>
node scripts/cwf-evidence-verify.mjs .agent-runs/<run_id>
```

3. 交接包 schema 校验由 `cwf-record` / `formal-records` 写入时自动调用（内核 `scripts/cwf-validate.mjs`，无独立 CLI）。证据链校验（§8.3 ①–⑭，含 CHORE-110 的存在性分层 ⑩–⑫ 与 WFM-80 的时点分流）**任一不满足即不得呈递或签收**。
   **自 WFM-73 起，签收（写 `acceptance_package` 且 `status=decided`）与收口（写 `closeout_summary`）会在落盘前自动跑整链，不通过即拒写且不落盘**。上面手动执行的 `cwf-evidence-verify.mjs` 降为**兜底复核**：呈递时刻（`awaiting_decision`）写入不触发自动校验，故呈递前仍建议手动跑一次。
4. Multica Task 按项目流程进入 `in_review`；Run → `WAITING_HUMAN`；呈递 UAT 卡与验收包，**AI 不代签**。不得在 `registry.json`、`BOARD.md` 或本地任务卡维护一份状态。

5. 无人工操作 → 保持等待；跨日从**原 Run** 恢复，禁止另起丢失上下文的新 Run。

---

## 5. 人工验收（严格三态）

**裁决前重跑** `cwf-checkpoint.mjs`（§7.3 要求 Proof 绑定当前 HEAD，target 前进则重跑受影响的 Proof——这条仍是**必做**）。`cwf-evidence-verify.mjs` 改为**可选的手动预检**：签收写入已自动执行同一整链校验，结论不比它宽松，手动跑只是为了提前看到问题。回填 `status=decided` + `decision` + `decided_by/at` + `verified_branch/head`。

**签收写入的自动校验（WFM-73）**：回填 `status=decided` 的那次写入会按**实况**口径自动跑整链——Proof 必须绑定当前 HEAD、checkpoint 不得过期，不满足即拒写。故「忘记跑命令」不再等于跳过校验；手动命令用于提前发现问题，不是放行依据。签收时刻**不**检查交付文件是否已被 target 删除（该检测归收口与事后复核，规格 WFM-73 R-9）。

**签收后复核口径（WFM-80）**：签收完成后再复核同一份证据链，第 ④ 项按**签收时点快照**判定，主干后续正常前进不再使已签证据失效；只有当本任务声明交付范围（`dev_handoff.changes[].area`）中的文件已被 target **删除**时才判需新开 attempt 重跑重签。判定不可得时输出「未评估」，不当通过。

三态语义与流转以 `single-task-delivery-m2.md` §6 为准：`accept` 收口 / `reject` 人工回退（不耗额度，**基线不变**）/ `conditional_pass` 必须 `feedback` 写优化意见后收口，意见进遗留与下一轮定义输入，**不改基线**。**禁止**用历史 `user_accepted` 表达有条件通过。

---

## 6. 收口

仅 `accept` / `conditional_pass` 可收口，`reject` 禁止。`closeout_summary` 的 `acceptance_outcome` 与验收包 `decision` 一致；`conditional_pass` 时 `leftovers` 收录优化意见。

**6.1 环境回收**（决策六：单实例 + 任务命名隔离；在清理 worktree 之前）。**不删除任何「Home」**——开发 DSH 只有唯一实例，共享 Home 必须保留：

```bash
npm run dev:plugin -- stop --task <run_id>              # 先 cordis_stop + cordis_undefine 之后执行
node scripts/cwf-env-recycle.mjs recycle .agent-runs/<run_id> \
  --report .agent-runs/<run_id>/cleanup-report.md
node scripts/cwf-env-recycle.mjs plan .agent-runs/<run_id>   # 只读预演，不改动任何文件
```

回收**以「激活登记里已有本任务的『已停用注销』记录」为门禁**，没有即拒绝（exit 1）并打印应执行的确切命令。停不掉时用 `npm run dev:plugin -- stop --task <run_id> --unresolved "<原因>"` 如实登记，此时回收照旧放行，但该原因进入报告与遗留事项，**不得谎报为已回收**。只清本任务命名空间精确匹配的项（`tasks/<run_id>/`、`workspaces/records/<run_id>/`、登记册本任务条目）；属「运行记录」范畴的文件只列出不删除。**回收失败不阻塞合并主路径**，但脚本输出必须原样进入 `closeout_summary.leftovers` / `cleanup-report.md` 后续事项。

**6.2 环境组收敛**：同组依赖和 Task 状态以 Multica 为准；本地只管理工作区与运行资源，不登记组内任务完成状态。

**6.3 合并成果**（先跑门禁，冲突即中止且不改主干）：

- 按仓库 GitHub PR 规则交付代码；PR、提交、CI 与合并是 GitHub 交付事实，Task 状态与负责人由 Multica 管理。旧 `local-task-merge` 已退役，不得用它推进主干或改写本地登记资料。

**6.4 收口后复核**：合并完成后由**执行体（AI）立即**执行验收卡「收口后复核」区各项，把执行时间 / 命令 / 实际结果 / 结论回填该区与 `closeout_summary`；**不得留空、不得静默跳过**。失败如实记录：属真缺陷 → 另立任务（不在本轮静默修）；属环境或时机不成立 → 写明原因与后续触发条件。本条是收口动作的内容，**不新增主链阶段或状态**。

> 前置顺序：`closeout_summary` 需在**删除工作区之前**写入（`cwf-record` 对 `run.work_branch` 有「实际检出必须存在」的血缘守卫；工作区已删则需临时 `git worktree add` 重建检出再写）。

**6.5 归档与证据保留**：

```bash
node scripts/cwf-record.mjs archive .agent-runs/<run_id>
```

`task-runs-cleanup` 依赖已弃用登记册，已停用。归档摘要只保留本地阶段证据，不复制 Multica Task 状态；在独立的证据保留规则落地前保留 `.agent-runs/` 明细，不按旧登记册到期字段自动删除。

**6.6 后续任务**：把「有条件通过」的优化意见作为新 Multica Task 的输入，不改已交付基线。新任务只在 Multica 创建与管理；仓库任务卡/规格只作为版本化需求内容，不另建状态副本。

---

## 通用禁止项

AI 代签人工验收、篡改证据制造通过、交付中重开定义/方案产品决策门、用 `user_accepted` 冒充有条件通过、用会话手工路由替代引擎的 Outcome 路由、谎报环境回收或工作区清理结果。
