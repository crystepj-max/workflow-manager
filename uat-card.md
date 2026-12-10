# UAT 验收卡 · WFM-80

## 验收卡总览

| 字段 | 内容 |
|---|---|
| 任务名称 | 人工签收后 target 前进导致证据链永久判红（WFM-80） |
| Issue | GitHub [#258](https://github.com/crystepj-max/workflow-manager/issues/258)；Multica WFM-80（`01a0e618-6eae-78b9-8b98-c1fcafbf2b82`） |
| 需求基线版本 | V2 |
| 本轮目标 | 让已签收的证据链在主干正常前进后仍稳定可判：签收对象自洽则绿，真矛盾或交付物被删则红；解除「永久判红且无合法出路」死锁 |
| 修改前 | 第 ④ 项把 `target_head_at_check` 与实时 target 比对；签收后 `decided` 不可覆盖，主干一前进就永久判红。本仓 12 个已签收包仅 3 个「通过」，且那 3 个是 fetch 失败被静默跳过的假绿 |
| 修改后 | 签收前仍按实况严格校验；签收后按签收快照自洽判定，仅当声明交付文件被 target 删除才判需重签；不可得时显式「未评估」 |
| 自动审查结果 | 通过 —— 3 轮独立审查，最终 head `597eaf0` APPROVE（A 类阻塞 0）；R1/R2/R3 共 4 个真实缺陷均已修复并用变异体验证 |
| 自动测试结果 | 通过 —— 专项 55/55；npm test 1023/999 pass/17 fail 与干净基线相同；validate 5 项失败同样为既有问题 |
| 已知风险 | ① 中文连接词「与」与 glob 写法未纳入声明解析（当前无被删文件，不影响结论）；② `cwf-131-r1`/`cwf-74-r1` 第 ④ 项绿但整链红（⑬ 时间序倒挂，既有问题）；③ 2 个历史包交付物确被 #102 删除而持续判红，按裁定不补证 |
| 未覆盖项 | 声明范围覆盖不足的长期风险（glob、区间、花括号写法），已建议转独立任务；外仓库 `dev-flow` 历史 Run 未实测 |
| Run 标识 | `wfm-80-r1`（工作分支 `dev-wfm-80-r1`，head `843abcb`，可从原 Run 续跑） |

人工正式结果只允许三选一：**验收通过** / **验收退回** / **有条件通过**。

---

## UAT 清单（裁决依据 = 本节「裁决前可观测」项）

### 【UAT-01 已签收任务在主干前进后复核转绿】

**执行时机**
裁决前可观测

**验收目的**
确认死锁解除：人工签收后，主干继续合入无关提交，不再使原证据链判红。

**前置条件**
1. 本机存在已签收包 `.agent-runs/chore-110-r1`（checkpoint 记录于旧 target）。
2. 当前 `origin/main` 已远晚于该 checkpoint。

**操作步骤**
1. 进入施工工作目录：`cd /Users/chris/workspace/workflow-manager-worktrees/dev-wfm-80-r1`
2. 执行 `node scripts/cwf-evidence-verify.mjs /Users/chris/workspace/workflow-manager/.agent-runs/chore-110-r1`

**预期结果**
1. 第 ④ 项 `ok=true`，detail 含「按签收时点快照判定」。
2. 整链 `ok=true`。

**自动验证结果**
通过（独立测试实测 ④=true、整链=true；基线 0cdefec 上该包 ④=false「checkpoint 过期」）

**建议人工关注**
detail 是否让人看出「绿是因为快照自洽，不是因为主干没动」——这是本修复的关键语义。

---

### 【UAT-02 放宽有边界：内容漂移不误伤、真矛盾仍判红】

**执行时机**
裁决前可观测

**验收目的**
确认安全阀不是一律判绿：记录自身矛盾必须继续红。

**前置条件**
本机存在 `cwf-74-r1`（交付文件被后续任务改过但仍存在）与 `cwf-80-r1`（Proof head 与签收快照不一致）。

**操作步骤**
1. `node scripts/cwf-evidence-verify.mjs /Users/chris/workspace/workflow-manager/.agent-runs/cwf-74-r1`
2. `node scripts/cwf-evidence-verify.mjs /Users/chris/workspace/workflow-manager/.agent-runs/cwf-80-r1`

**预期结果**
1. `cwf-74-r1` 第 ④ 项 `ok=true`（内容漂移不判红，detail 有「另有 1 条声明未解析出快照文件（共 6 条，未参与核对）」披露）。
2. `cwf-80-r1` 第 ④ 项 `ok=false`，detail 指出引用 Proof 的 head `0e1b86e7…` ≠ 签收快照 `ee32f39a…`。

**自动验证结果**
通过（两项均实测一致）

**建议人工关注**
`cwf-80-r1` 的红是**记录自身矛盾**，不要误读为「主干前进导致」。

---

### 【UAT-03 未签收分支不放松 + 不可得必须显式标注】

**执行时机**
裁决前可观测

**验收目的**
确认「签收前仍严格」的边界，以及不可得时不会静默给绿灯。

**前置条件**
`feat-84-r1`（awaiting_decision，checkpoint 记录于旧 target）、`fix-72-r1`（decided，base_ref=cnb/main，实时 target 不可得）。

**操作步骤**
1. `node scripts/cwf-evidence-verify.mjs /Users/chris/workspace/workflow-manager/.agent-runs/feat-84-r1`
2. `node scripts/cwf-evidence-verify.mjs /Users/chris/workspace/workflow-manager/.agent-runs/fix-72-r1`

**预期结果**
1. `feat-84-r1` 第 ④ 项 `ok=false`，detail 仍是「checkpoint 过期」。
2. `fix-72-r1` 第 ④ 项 `ok=true`（不阻断）但 detail 明确含「未评估实质变化」，**不是裸 ok**。

**自动验证结果**
通过（5 个 awaiting 包全红；4 个不可得包 detail 均含未评估字样）

**建议人工关注**
`fix-72-r1` 的 `ok=true` 不表示已做实时比对，detail 的「未评估」是诚实标注，请勿当作已核对。

---

### 【UAT-04 交付物被删除时判需重签（安全阀）】

**执行时机**
裁决前可观测

**验收目的**
确认安全阀真实生效：交付文件被目标分支删除时必须判红并给出可执行出路。

**前置条件**
本机存在 `cwf-185-r1`（其声明交付物 `construction-bootstrap/SKILL.md`、`runbook.md` 已被 #102 退役删除）。

**操作步骤**
1. `node scripts/cwf-evidence-verify.mjs /Users/chris/workspace/workflow-manager/.agent-runs/cwf-185-r1`

**预期结果**
1. 第 ④ 项 `ok=false`，detail 含「交付物已被目标分支删除」并列出两个文件。
2. 提示「须新开 attempt 重跑并重新签收」。

**自动验证结果**
通过（实测 detail 正确列出被删文件；按裁定不补证，如实记录）

**建议人工关注**
该红是**正确结论**，不是本修复失败。按 V2 裁定不补证，仅在 detail 说明原因。

---

### 【UAT-05 文档与实现口径一致】

**执行时机**
裁决前可观测

**验收目的**
防止契约、runbook、schema 与实现相反，让下游读到错误规则。

**前置条件**
施工完成。

**操作步骤**
1. 检索 `docs/design/construction-workflow-portable-contract.md` §7.3 / §8.3 ④
2. 检索 `docs/runbooks/construction-dsh/runbook.md` 的「签收后复核口径（WFM-80）」
3. 检查 `docs/design/construction-workflow/handoff.schema.json` 的 `integration_checkpoint.description`

**预期结果**
1. 三处均按时点分述：签收前实况、签收后快照；仅声明交付物被删除才需重签。
2. 无「签收后须与实时 target 一致」类残留表述。

**自动验证结果**
通过（R3 审查逐项核对一致）

**建议人工关注**
措辞是否会被误读为「签收后完全不再校验」——实际仍校验快照自洽与删除安全阀。

---

### 【UAT-06 全量回归与在盘记录兼容】

**执行时机**
裁决前可观测

**验收目的**
确认无破坏性变更与既有失败不被误算。

**前置条件**
施工完成，依赖环境状态与基线一致。

**操作步骤**
1. `node --test scripts/test/cwf-evidence-verify.test.mjs`
2. `npm test`
3. `npm run validate`

**预期结果**
1. 专项 55/55 通过。
2. `npm test` 1023 项、17 失败，与干净基线 `0cdefec` 同一批文件；`validate` 5 项失败与基线相同。
3. `record_version` 仍 `v0.1.8`，8 份 examples 全部 valid；引擎仍 14 项、id 序列不变。

**自动验证结果**
通过（独立测试会话做过同构树失败清单 md5 比对，一致）

**建议人工关注**
17/5 项失败是环境既有问题，请勿在本轮追责或顺手修；它们不影响本次验收结论。

---

## 收口后复核（收口合并后由执行体填写；**不是**人工裁决的依据）

| UAT 项 | 执行者 | 执行时间 | 命令 | 实际结果 | 结论 |
|---|---|---|---|---|---|
| UAT-07 合并后主干复核（重跑 UAT-01~03 命令） | 执行体（AI） | 合并完成后立即执行 | `node scripts/cwf-evidence-verify.mjs .agent-runs/wfm-80-r1` 及 UAT-01~03 所列 Run | 尚未执行：代码尚未合并入 main，合并后状态不存在，禁止以合并前结果代填 | 环境不具备（待合并触发）；合并后必须回填真实结果，不得静默跳过 |
