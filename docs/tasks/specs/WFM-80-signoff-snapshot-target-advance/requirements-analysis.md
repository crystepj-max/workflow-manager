# 需求分析摘要 · WFM-80

> 本文件保留分析过程与取证证据。**权威定义以 `task-spec-V2.md` 为准**（V1 保留为历史基线；V1 §6 的「用 git diff 作交付文件集」已被 V2 取代）；任务状态以 Multica 为准。

## 输入识别

| 项 | 值 |
|---|---|
| 输入来源类型 | Multica Task（第 1 类：标识 `WFM-80`） |
| Multica profile | `desktop-api.multica.ai` |
| Workspace | `workflow-manager`（`67df1776-4090-41d7-9281-29d286adeac8`） |
| Task UUID | `01a0e618-6eae-78b9-8b98-c1fcafbf2b82` |
| Project | `13f74764-12b2-49ea-9723-ee7bd2f2e23e`（workflow-manager） |
| 上游来源 | GitHub [crystepj-max/workflow-manager#258](https://github.com/crystepj-max/workflow-manager/issues/258) |
| 进入时状态 | `todo` / `medium`（2026-12-10 由 `blocked` 推进） |
| 分类 | bug |
| 核对基线 | `origin/main` = `0cdefec1c96c775b61801b7d682a7925598ca030` |

> 该 Task 不在默认 workspace（`Jane AI`）。按仓库 `AGENTS.md` 显式选择 profile 与 workspace，并回读确认 `workspace_id` / `project_id` 一致。

## 已有裁定（非本次新增）

Task 评论区已有 owner 于 2026-12-10 记录的正式裁定：**签收前按实况校验，签收后按签收时点快照判定**；已签证据不改写；只有后续目标前进**实质改变本任务交付物**时才新开 attempt 重新同步、重跑、重签。本次分析以该裁定为前提，不重新裁决方向。

裁定原文对「实质变化」的判定口径为：「以已有证据链记录的交付范围与 diff 比对判定」。本次分析对该口径做了实测，结论见 §4——这是本次唯一需要人工拍板的点。

## 1. 分诊

- 冗余性：全仓检索 `target_advanced` / `target_head_at_check`，规则副本共 3 处——`scripts/cwf-evidence-verify.mjs:153-163`（校验器）、`scripts/workspace-isolation.mjs:607-617`（LOC-017 集成闸门，语义不同且不读验收包）、`scripts/cwf-checkpoint.mjs:50-59`（产生侧，只算不判）。无重复实现，本任务只需改校验器一处。
- 历史拒绝：`.out-of-scope/` 不存在，无拒绝记录。
- 同域不重叠：WFM-79 改「用哪份 schema」，已独立裁定并有其独立分支（`dev-wfm-79-r1`，**尚未合入 `origin/main`**）；WFM-71/72 改 schema 内容；WFM-73 是下游接线，依赖本任务结论。

## 2. 调用面核对（决定影响范围）

全仓检索 `cwf-evidence-verify` / `verifyEvidenceChain`：

- **无 CI、无自动化调用**。`.github/workflows/` 无引用；`npm run validate` / `release:verify` 均不调用。
- 消费方仅三处：runbook 人工步骤（`docs/runbooks/construction-dsh/runbook.md:99`、`:111`）、`docs/runbooks/construction-external/runbook.md:29`、以及 WFM-73 计划中的写入前接线（尚未实施）。

结论：本次修正不改变任何 CI 结果，影响面是**人工验收步骤的判定结论**与**下游 WFM-73 的接线语义**。

## 3. 缺陷复现（真实现场，非构造）

对本仓 `.agent-runs/` 全部 Run 实跑当前校验器：

```bash
node scripts/cwf-evidence-verify.mjs .agent-runs/<run_id>
```

**index 指向且已签收（`status=decided`）的验收包共 12 个，今日整链仅 3 个通过**：

| Run | 验收包 | ④ 结果 |
|---|---|---|
| chore-110-r1 | acceptance_package.a1.json | ❌ checkpoint 过期 |
| cwf-131-r1 | acceptance_package.a5.json | ❌ checkpoint 过期 |
| cwf-163-r1 | acceptance_package.a3.json | ❌ checkpoint 过期 |
| cwf-185-r1 | acceptance_package.a6.json | ❌ checkpoint 过期 |
| cwf-74-r1 | acceptance_package.a6.json | ❌ checkpoint 过期 |
| cwf-79-r1 | acceptance_package.a22.json | ❌ checkpoint 过期 |
| cwf-80-r1 | acceptance_package.a6.json | ❌ proof head ≠ 实况 HEAD |
| fix-72-r1 | acceptance_package.a2.json | ❌ proof head ≠ 实况 HEAD |
| loc-023-r1 | acceptance_package.a9.json | ❌ proof head ≠ 实况 HEAD |
| chore-36-r1 | acceptance_package.a3.json | ✅（实况分支不可得而跳过） |
| loc-032-r1 | acceptance_package.a3.json | ✅（同上，实况跳过） |
| loc-033-r1 | acceptance_package.a2.json | ✅（同上，实况跳过） |

签收后 target 前进规模：**316 ~ 728 个提交**（`thr..origin/main` 计数）。即「已签收 → 主干继续推进」不是偶发，是本仓常态。

> 表中 3 个「通过」并非规则正确，而是 `base_ref=cnb/main` 时 `liveTarget()` 的 `git fetch origin cnb/main` 失败返回 `null`，实况比对被**静默跳过**。这是同一规则的第二个缺陷面：时点判定不可得时静默判绿。

## 4. 「实质变化」判据实测（本次核心取证）

裁定要求「实质改变交付物时新开 attempt」。若把它做成**阻断式**机器判据，必须先确认该判据在真实数据上不会退化为「永远红灯」。对 12 个 decided 包逐一实测三种候选判据：

| 判据 | 定义 | 触发数（/12） |
|---|---|---|
| **D** 交付文件内容漂移 | checkpoint 时点→签收时点本分支新增/修改的文件，在 target 上内容已与签收时不同 | **11** |
| **E** 本分支改动面被后续改写 | 本分支 commits 改动的文件，在 target 上已被删除或已改动 | **12** |
| **C** 交付文件被删除 | 同上范围内，文件在 target 上已不存在 | **0** |

典型样本（判据 D 的触发内容）：`cwf-74-r1` 的 29 个交付文件中 9 个被后续维护改动、3 个被删除；`chore-36-r1` 的 42 个中 1 个被删除；`cwf-185-r1` 的 13 个中 2 个被删除。

**结论**：本仓主干持续演进，交付文件被后续任务正常改动是常态。判据 D/E 一旦做成阻断，等于「只要 target 前进就几乎必然判需重签」——把「签收后永久红」换成「签收后永久待重签」，运营成本高于收益。

> ⚠️ **上表判据 C 的「0」是测量错误，已作废**。详见 §4.2。

## 4.2 测量错误的纠正（V1 → V2 的起因）

上表判据 C 用 `os.path.exists(f)` 判断交付文件是否被删除。该函数看的是**当前工作区**，而 `construction-bootstrap` 相关文件早已从 main 删除、本地也不存在，于是被当作「本来就不存在」跳过，导致命中数被误报为 0。

正确做法是按**签收快照上是否存在**判断一个路径是否属于交付物，再按**当前 target 上是否仍存在**判断是否被删除。重测结果：

| 口径 | 命中 | 命中明细 |
|---|---|---|
| 判据 C 原测量（作废） | 0/12 | 测量错误 |
| 判据 C 按 `git diff` 推导（正确测量） | **4/12** | `cwf-74-r1`（3 个）、`cwf-185-r1`（2 个）、`chore-36-r1`（1 个）、`loc-023-r1`（1 个） |
| 判据 C 按 `changes[].area` 声明（V2 采纳） | **2/12** | `cwf-185-r1`（1 个）、`chore-36-r1`（1 个） |

被删文件全部来自同一事件：`d086bfc`「chore(construction): construction-bootstrap 退役」(#102) 删除了 `dsh/skills/construction-bootstrap/` 与 `dsh/install-construction-bootstrap.sh`。

进一步核对 4 个命中包的实际交付范围：

| Run | `dev_handoff.changes[].area` 是否含被删文件 | 判定 |
|---|---|---|
| `cwf-185-r1` | **是**（明列 `dsh/skills/construction-bootstrap/runbook.md、SKILL.md`） | 判红正确——它确实交付了这些文件 |
| `chore-36-r1` | **是**（明列 `dsh/skills/construction-bootstrap/runbook.md`） | 判红正确 |
| `cwf-74-r1` | **否**（声明范围是 vwf host/client/locales） | 误伤——文件只是被历史提交扫到 |
| `loc-023-r1` | **否**（声明范围是 validate-workspace 与 registry） | 误伤 |

**因此 V2 改用 `changes[].area` 声明作为交付范围口径**：`git diff` 只回答「这条分支碰过哪些文件」，不回答「本任务交付了什么」。

## 5. 修复后对照（按签收时点快照自洽判定 · **V1 期测量，口径已被 V2 取代**）

> ⚠️ 下表是 V1 阶段的估算（按最终快照自洽 + diff 口径），**不是现状**。V2 落地后实测为 **9 绿 3 红**（绿：chore-110/cwf-131/cwf-163/cwf-74/cwf-79/fix-72/loc-023/loc-032/loc-033；红：cwf-80、chore-36、cwf-185）。与 V1 估算的差异正是把 cwf-185 从「转绿」改为「保持红」——它的声明交付物确已被 #102 删除，判红是正确结论；误伤（cwf-74、loc-023）已消除。

按裁定的另一条主规则（签收后比签收时快照）模拟 12 个包的判定：

| 结果 | 数量 | Run |
|---|---|---|
| 转绿（V1 估算） | 10 | chore-110 / cwf-131 / cwf-163 / cwf-185 / cwf-74 / cwf-79 / fix-72 / loc-023 / loc-032 / loc-033 |
| 保持红（记录内部真不自洽） | 2 | `cwf-80-r1`、`chore-36-r1`：引用 Proof 的 `verified_head` ≠ 验收包 `verified_head`（签收快照），属记录本身矛盾，不得判绿 |

即：**只做时点分流即可解决 10/12 的历史误判；剩余 2 例是真缺陷，应继续红**——这正是区分「放宽」与「放水」的检验点。

## 6. 未签收（`awaiting_decision`）包的现状

7 个未签收包中 5 个当前红（feat-84、feat-86、loc-016、loc-028、loc-034）。按裁定「签收前仍按实况」，这些**不属于死锁**：合法解除路径是重跑 `cwf-checkpoint.mjs` + `cwf-evidence-verify.mjs` 后重新呈递。因此本任务**不放宽**未签收分支。

## 7. 决策过程

| 轮次 | 决策主题 | 选项 | 用户选择 |
|---|---|---|---|
| 1 | 签收后 target 前进是否算违约 | 方向 1 算违约 / 方向 2 按签收时点快照 | **方向 2**（owner 2026-12-10 裁定） |
| 2 | 「实质变化」的落地粒度与失败语义 | A 只做时点分流 + 实质变化仅提示；B 时点分流 + 及时阻断；C 阻断但判据收窄为文件删除 | **C**（2026-12-10） |
| 3 | 交付范围的认定依据（V2，纠正 §4.2 测量错误后） | F 用 `changes[].area` 声明；G 声明∩diff；H 保持 diff 口径接受误伤 | **F**（2026-12-10） |
| 4 | 已被判红的 2 个已签收包如何处置 | 不补证仅在 detail 说明 / 新开 attempt 重签 | **不补证**（2026-12-10） |

## 8. 待决事项（阻塞定义完成）

无。V1 的第 1 项（实质变化落地粒度）已于 2026-12-10 定为方案 C；V2 的交付范围口径定为方案 F、历史处置定为不补证。

## 9. 与 WFM-73 的关系

WFM-73（写入前整链拒写）把本校验器的判定接入 `cwf-record` 写入路径。若本任务把「实质变化」做成阻断式，WFM-73 接线后**任何一次已签收任务的重试写入都会被拒绝**，拒写路径会放大 §4 的运营成本。该事实已写入决策卡的成本项。

## 10. 本次未做的核实（如实标注）

- 未逐一核对 `dev-flow` 外仓库的历史 Run（本机无该仓库 `.agent-runs/` 可比对），故「外仓行为一致」仅按代码路径推断，未实测。
- 未评估 LOC-017 集成闸门（`workspace-isolation.mjs:607-617`）是否需同步措辞——其入参是 Proof Revision 而非验收包快照，语义不同，初步判断不在本任务范围；若用户要求统一口径需另立切片。
