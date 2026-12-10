# 人工签收后 target 前进导致证据链永久判红

| 元数据 | 值 |
|---|---|
| 任务标识 | `WFM-80`（Multica Task UUID `01a0e618-6eae-78b9-8b98-c1fcafbf2b82`） |
| 需求基线版本 | **V2** |
| 需求来源 | GitHub [crystepj-max/workflow-manager#258](https://github.com/crystepj-max/workflow-manager/issues/258)；方案裁定见 Multica WFM-80 评论（2026-12-10） |
| 分类 | bug |
| 体量 | S |
| 优先级 | medium（沿用现状，未变更） |
| 前置依赖 | 无 |
| 施工环境组 | 本 Task UUID（独立） |
| 施工环境角色 | independent |
| 无人值守许可 | 允许 |
| 定义时间 | 2026-12-10（V2 基线确认时间） |
| Multica 工作状态 | `todo`（定义写入后回填） |

## 1. 需求背景

建设主链要求「呈递或签收前」校验证据链，其中第 ④ 项由 `scripts/cwf-evidence-verify.mjs` 把验收包的 `target_head_at_check` 与**目标分支实时 HEAD** 比对。与此同时，`acceptance_package` 一旦 `status=decided` 即为终结态（`scripts/cwf-record.mjs` 的 `isFinalized`），不可覆盖。

两条规则叠加产生死局：人工在 target HEAD=A 签收 → 主干合入后续无关 PR，HEAD 变 B → 第 ④ 项判「checkpoint 过期」→ 想更新记录为 B，decided 终态禁止覆盖；想让校验放过，第 ④ 项不看签收状态。**一份已人工签收的证据链，因主干正常前进而永久判红且无合法出路。**

owner 已于 2026-12-10 裁定方向 2：签收前按实况校验，签收后按签收时点快照判定；已签证据不改写；仅当后续 target 前进**实质改变本任务交付物**时新开 attempt。本次在此基础上补齐「实质变化」的可执行判据与失败语义。

## 2. 用户问题

用户（交付负责人 / 验收人）在签收任务后，只要主干继续推进，再复核同一份证据链就必然看到红灯，且找不到任何合法操作可以消除它。红灯随之失去信号价值——既无法区分「真出问题了」和「主干只是正常前进」，也无法作为合并或归档的判据。实测本仓 12 个已签收验收包，今日仅 3 个通过，且那 3 个的通过原因是实况不可得被静默跳过，并非规则判定正确。

## 3. 目标

同一份已签收的证据链，在主干继续正常前进后仍能得到稳定、可解释的结论：签收对象（呈递快照）自洽则判绿，记录自身矛盾或交付物已被后续改动删除则判红并给出可执行出路。红灯恢复「真出问题了」的信号含义。

## 4. 非目标

- 不改 `awaiting_decision`（未签收）分支的现有判定：签收前仍按实时 target 校验，一言不放松。未签收包当前判红的合法出路是重跑 checkpoint 后重新呈递，不是放宽规则。
- 不改 `isFinalized` / `decided` 终结态语义：`decided_by` / `decided_at` / `assembled` 一律不改写；新 attempt 是新记录，不是修改旧记录。
- 不改 `awaiting→decided` 不得改写已呈递 `assembled` 的保护（`cwf-record.mjs:140-146`）。
- 不改 `closeout_summary` 引用已 `decided` 包的校验（`cwf-record.mjs:170-192`）。
- 不改 `record_version` 常量（本片不新增必填字段，按契约 §8.2 纯放宽不前移）。
- 不改 LOC-017 集成闸门 `scripts/workspace-isolation.mjs:607-617`（其入参是 Proof Revision 而非验收包快照，语义不同）。
- 不为 WFM-73 做写入前接线（那是 WFM-73 的范围）。
- 不修正本仓在盘历史记录的内容（含 `cwf-80-r1`、`chore-36-r1` 两例内部矛盾记录，见 §11）。

## 5. 修改前

- `scripts/cwf-evidence-verify.mjs:135-166`（第 ④ 项）不区分签收状态：`refHead` 取实况 HEAD，`ckpt.target_head_at_check` 与实况 target 比对，任何前进即 `badHead`。
- `scripts/cwf-evidence-verify.mjs:145-147` 对 `run.current_head` 落后于实况的检查同样不区分签收状态。
- `scripts/cwf-evidence-verify.mjs:157-163` 中 `liveTarget()` 返回 `null` 时（`base_ref=cnb/main` 等 fetch 失败场景）整段比对被**静默跳过**，第 ④ 项直接判绿——时点判定不可得被当成通过。
- 全仓无任何「交付范围」或「实质变化」的机器判据：`target_advanced` / `target_head_at_check` 的规则副本仅 3 处（校验器、集成闸门、checkpoint 产生侧），均无交付物比对。

## 6. 修改后

第 ④ 项按时点分两支判定，规则集中在一处，可解释：

**签收前**（`payload.status !== 'decided'`，含包尚未签收）

- Proof `verified_head` / `verified_branch` 必须等于实况 HEAD / 分支；`run.current_head` 落后于实况判红（维持现行为，不放松）。
- `target_head_at_check` 必须等于实时 target；`target_advanced=false` 但实况已前进判红（维持现行为）。
- 实况 target 不可得时**不得静默判绿**：显式输出「未评估：实况 target 不可得（base_ref=…）」，`ok=true` 但 detail 明确标注未评估（沿用本文件 ⑬ 项 D-4 的既有先例，避免归档/离线态整链永远红）。

**签收后**（`payload.status === 'decided'`）

- 不再与实时 target 比对；改为校验验收包与快照自身自洽：
  1. 引用 Proof 的 `verified_head` / `verified_branch` 必须等于验收包 `payload.verified_head` / `payload.verified_branch`（签收快照）；
  2. checkpoint 条件不变量成立（`target_advanced=true ⇒ proofs_state=rerun_completed`）；
  3. `run.current_head` 落后实况不再判红（签收后工作分支可继续推进）。
- **实质变化判据**：**交付范围以 `dev_handoff.payload.changes[].area` 声明为准**，不用 `git diff` 推导。处理顺序固定为「**先剥行尾说明、再按并列分隔符拆分**」：
  - 行尾说明 = 紧跟分隔符或串尾的括号段（`（`…`）` / `(`…`)`）。只剥这种位置，**路径自带的括号保留**（如 `scripts/foo(bar).mjs`）。说明文字里可能含分隔符（真实样本 `client.js（合并 + 收敛）`），所以必须先剥后拆，否则真路径会被切碎。
  - 分隔符：`、` `,` `;` `+` 及 ` and `。并列写法中的裸文件名按前一片段所在目录补前缀（`a/b.mjs、c.mjs` → `a/b.mjs` + `a/c.mjs`）。
  - 只有**在签收快照上真实存在的文件**才计入交付文件集；目录形态的声明不展开、不贡献交付文件。
  - 解析不出真实文件的**声明条目数**须在 detail 中如实报出（「另有 N 条声明未解析出快照文件（共 M 条，未参与核对）」），不得静默吞掉。N 按 `changes` 条目计，**不按候选路径计**——裸名前缀补全会产生派生候选（`zh.json + en.json` 会多出裸名 `en.json`），按候选计会虚增。
  - 若其中任一交付文件在当前 target 上**已不存在**（被删除），判红并列出文件，detail 指明「交付物已被目标分支删除，须新开 attempt 重跑并重签」。
- 交付文件仅为**内容改动**（仍存在）时不判红：这是本仓常态（实测 12 个已签收包中 11 个命中内容漂移），不得据此追认需重签。
- 交付范围**用 `changes[].area` 而不用 `git diff`**：diff 只回答「这条分支碰过哪些文件」，「谁碰过算谁交付」会把被历史提交顺手扫到的无关文件当成交付物。实测按 diff 推导会误伤 2 个已签收包（`cwf-74-r1`、`loc-023-r1`），它们的声明交付范围里根本没有 `construction-bootstrap` 相关文件。
- 交付范围不可计算（缺 `dev_handoff`、缺 `changes`、或签收快照/当前 target 在本仓不可达）时不得判绿为「无实质变化」，输出「未评估」，不阻断。（签收后不再读 `target_head_at_check`，其缺失不构成不可计算条件。）

判据选择的实测依据见 `requirements-analysis.md` §4 与 §4.2（含一次测量错误及其纠正）。删除判据按 `changes[].area` 口径在 12 个历史已签收包上命中 2 个（`cwf-185-r1`、`chore-36-r1`，均为真的交付物被 #102 退役删除），按 diff 口径会命中 4 个（多出的 2 个为误伤）。内容漂移判据命中 11 个，不可作为阻断判据。

## 7. 功能范围

1. `scripts/cwf-evidence-verify.mjs` 第 ④ 项按时点分支重写；抽出「交付文件集 + 删除检测」的可测纯函数。
2. 第 ④ 项名称与 detail 文案同步为分时点语义，保留 id `④` 与引擎总项数 14（下游按 id 取值，不得改 id 或增删项）。
3. `docs/design/construction-workflow-portable-contract.md` §7.3 与 §8.3 ④ 措辞按时点分述；`scripts/cwf-checkpoint.mjs` 头部注释同步（仅注释，不改行为）。
4. `docs/runbooks/construction-dsh/runbook.md:111`（裁决前重跑说明）补签收后时点口径。
5. `docs/design/construction-workflow/handoff.schema.json` 中 `integration_checkpoint` 的 description 同步；**不新增必填字段**。
6. 回归用例：`scripts/test/cwf-evidence-verify.test.mjs` 增加签收前/签收后两支的正负例，含交付文件被删除、仅内容漂移、快照与 Proof 不一致、实况不可得四种。

## 8. 不修改范围

- ① ② ③ ⑤ ⑥ ⑦ ⑧ ⑨ ⑩ ⑪ ⑫ ⑬ ⑭ 其余十三项判定语义。
- `cwf-record.mjs` 全部写入保护与终结态判定。
- `workspace-isolation.mjs` 集成闸门。
- 验收三态、自动返工上限 3、回退额度记账。
- 在盘历史记录内容（不修改、不补造、不删改 `decided_by`）。

## 9. 业务规则

- **R-1 签收前不放松**：`status !== 'decided'` 时第 ④ 项维持对实时实况的严格比对。
- **R-2 签收后对快照**：`status === 'decided'` 时以验收包自身 `verified_head` / `verified_branch` 为参照，不与实时 target 比对。
- **R-3 不改写已签证据**：任何情况下不得修改 `decided_by` / `decided_at` / `assembled`；需重签则新开 attempt。
- **R-4 不可得不得判绿**：实况或交付文件集不可得时输出「未评估」标注，`detail` 不得呈现为 `ok` 的实质通过。
- **R-5 实质变化仅认删除**：交付文件在当前 target 上不存在才判需重签；内容漂移不判红。
- **R-9 交付范围取自声明**：本任务交付文件集由 `dev_handoff.payload.changes[].area` 解析得出，不得用 `git diff` 推导——避免把历史提交顺手扫到的无关文件当成交付物。area 中解析出的路径须在签收快照上真实存在才算交付物。
- **R-6 不误伤自洽记录**：签收后判据不得使内部自洽的历史已签收包继续判红。12 个在盘已签收包实测为 9 绿 3 红——`cwf-80-r1` / `chore-36-r1` 因 Proof 与签收快照不一致必须保持红，`cwf-185-r1` 因其声明交付物已被 #102 删除必须保持红。
- **R-7 无破坏性变更**：不新增/收窄必填字段，`record_version` 保持 `v0.1.8`，在盘记录与 examples 继续合法。
- **R-8 判定集中一处**：时点与实质变化规则只在 `cwf-evidence-verify.mjs` 实现，不在 `cwf-record` / 闸门复制第二份。

## 10. 用户操作路径

**已签收任务的常规复核路径**

1. 执行 `node scripts/cwf-evidence-verify.mjs .agent-runs/<run_id>`。
2. 第 ④ 项显示按签收时点快照判定的结论；主干已前进但交付物未被删除时判绿，detail 说明依据的是签收快照。
3. 其它十三项照常逐项输出。

**交付物被删除后的处理路径**

1. 同一命令第 ④ 项判红，detail 列出被删除的交付文件并提示须新开 attempt。
2. 人工按 runbook 新开 attempt、同步、重跑受影响 Proof、重新呈递并重签。
3. 旧 attempt 的已签记录原样保留（§8.5 保留要求）。

**未签收任务（呈递前）的路径**

1. 执行 checkpoint + 校验器。
2. target 已前进时第 ④ 项判红并提示重新执行 checkpoint；重跑后重新呈递。

## 11. 异常和边界场景

- **E-1 实况 target 不可得**（`base_ref=cnb/main`、离线、归档态）：签收前输出「未评估」且不阻断；签收后不依赖实况，照常按快照判定。
- **E-2 交付文件集不可计算**（缺 `dev_handoff`、缺 `changes`、或签收快照/当前 target 在本仓不可达）：输出「未评估」，不判绿为「无实质变化」，不阻断。签收后已不读 `target_head_at_check`（V2 改声明口径后它不再参与交付集计算），故其缺失不构成不可计算条件。
- **E-9 `changes[].area` 不是路径**（如「修复（审查 R1）」「docs/tasks/archive」这类描述性文字或目录）：解析后在签收快照上不存在的候选一律忽略，不报错、不计入交付文件集。实测 12 个包中 `cwf-79-r1`、`cwf-80-r1` 的 area 全部解析不出真实文件，落到「未评估」而非误判。
- **E-10 area 里含多个路径**（如 `scripts/test/cwf-run-init.test.mjs、cwf-env-recycle.test.mjs`）：按分隔符拆分后逐个判定；拆出的非路径片段自然被忽略。
- **E-3 Proof 与签收快照不一致**：签收后判红（`cwf-80-r1`、`chore-36-r1` 属此类，改造后必须仍红）。
- **E-4 交付文件被删除**：判红并列出文件，提示新开 attempt。
- **E-5 交付文件仅内容漂移**：不判红；若需要可在 detail 附提示，但不得改变结论。
- **E-6 轻量档（`evidence_gaps` 非空）已签收**：与正式档同样按时点判定；⑪ ⑫ 不因此放宽。
- **E-7 归档到主检出后复核**：`liveState()` 返回 `null` 时按 `run.json` 历史值判定，行为不变。
- **E-8 签收后工作分支继续推进**（`run.current_head` ≠ 实况）：不判红（签收对象已固定）。

## 12. 已确认的关键决策及原因

| 决策主题 | 选择 | 原因 | 确认人 | 确认时间 |
|---|---|---|---|---|
| 签收后 target 前进是否算违约 | 不算；按签收时点快照判定 | 人工签收的是呈递版本；主干后续推进不该使已完成签收凭空失效（owner 裁定） | Chris P | 2026-12-10 |
| 「实质变化」的机器判据（V1） | 仅认「交付文件在 target 上被删除」 | 原判据基于「删除触发 0/12」的实测，但该数据事后证明是测量错误（见 V2 变更） | Chris P | 2026-12-10 |
| 交付范围的认定依据（V2） | **用 `dev_handoff.changes[].area` 声明，不用 `git diff` 推导** | 纠正测量错误后实测：删除判据按 diff 口径命中 4/12，其中 2 例是误伤（`cwf-74-r1`、`loc-023-r1` 声明范围里无被删文件）。diff 只说明「分支碰过什么」，不说明「本任务交付了什么」 | Chris P | 2026-12-10 |
| 已签收包被判红的处置（V2） | 不补证；仅在 detail 说明删除原因与来源 | 这些包的交付物确已被 #102 退役删除，重开 attempt 重签只会消耗投入而不改变事实；如实呈现比强制补证更有价值 | Chris P | 2026-12-10 |
| 不可得时的失败语义 | 显式「未评估」、不静默判绿、不阻断 | 沿用 ⑬ 项 D-4 先例；否则归档/离线态整链永远红 | Chris P | 2026-12-10 |
| 未签收分支是否顺带放宽 | 不放宽 | 未签收包判红有合法出路（重跑 checkpoint 重新呈递），不属死锁 | Chris P | 2026-12-10 |
| 无人值守许可 | 允许 | 本任务范围内无必须在施工中由人选择的产品问题 | Chris P | 2026-12-10 |

未决产品事项：**0**

## 13. 功能切片关系

- 本切片：`scripts/cwf-evidence-verify.mjs` 第 ④ 项分时点判定 + 实质变化（删除）判据 + 契约/runbook/schema 措辞同步 + 回归用例。
- 兄弟切片：无。体量判定为 S（路径清晰、影响面单一文件、单会话可完成）。
- 拆分原则：最小可独立 UAT 的完整功能切片。曾评估把「文档同步」拆出，否决——措辞与行为不同步会立刻产生第二份相反口径。

## 14. 前置依赖说明

```text
前置依赖：无
```

WFM-79（schema 真源）与本任务无依赖关系：本任务不读 schema 解析链，只改第 ④ 项判定。WFM-73 是本任务**下游**（接线依赖本任务结论）。

## 15. 验收条件

- [ ] A-1 已签收（`decided`）且交付物未被删除时，主干继续前进不再使第 ④ 项判红。
- [ ] A-2 已签收时，引用 Proof 的 `verified_head` / `verified_branch` 与验收包快照不一致仍判红（`cwf-80-r1`、`chore-36-r1` 复现）。
- [ ] A-3 未签收（`awaiting_decision`）时，target 前进仍判红（不放松）。
- [ ] A-4 已签收且交付文件在 target 上被删除时判红，detail 列出被删文件并提示新开 attempt。
- [ ] A-5 已签收且交付文件仅内容漂移时不判红。
- [ ] A-10 交付范围取自 `dev_handoff.payload.changes[].area` 声明，不用 `git diff` 推导：`cwf-74-r1`、`loc-023-r1` 不再因 `construction-bootstrap` 相关文件被判红（其声明交付范围不含这些文件）。
- [ ] A-11 `cwf-185-r1`、`chore-36-r1` 仍判红（其声明交付范围确实含被 #102 删除的文件），detail 指明删除来源。
- [ ] A-6 实况 target 不可得时 detail 明确显示「未评估」，不呈现为实质通过、不阻断。
- [ ] A-7 引擎项数仍为 14，id 序列不变。
- [ ] A-8 契约 §7.3 / §8.3 ④、runbook、schema description 与实现口径一致，无残留「签收后按实时 target」表述。
- [ ] A-9 `npm test` 与 `npm run validate` 通过；`record_version` 仍为 `v0.1.8`，在盘记录与 examples 校验结论不变。

## 16. UAT 场景

### UAT-01 已签收任务在主干前进后复核转绿

- 执行时机：裁决前可观测
- 验收目的：验证死锁解除，且红灯不再无差别触发
- 前置条件：
  1. 本机存在 `.agent-runs/chore-110-r1`（已签收，checkpoint 记录于旧 target）。
  2. 当前 `origin/main` 已前进（远晚于该 checkpoint）。
- 操作步骤：
  1. 执行 `node scripts/cwf-evidence-verify.mjs .agent-runs/chore-110-r1`。
- 预期结果：
  1. 第 ④ 项 `ok=true`，detail 说明按签收时点快照判定。
  2. 整链 `ok=true`（该包其余项本就通过）。
- 建议人工关注：detail 是否让验收人看出「绿是因为快照自洽，不是因为主干没动」。

### UAT-02 内容漂移不误伤、真矛盾仍判红

- 执行时机：裁决前可观测
- 验收目的：验证放宽有边界，不把内部矛盾洗绿
- 前置条件：本机存在 `cwf-74-r1`（交付文件被后续改动但仍存在）与 `cwf-80-r1`（Proof 与签收快照不一致）。
- 操作步骤：
  1. `node scripts/cwf-evidence-verify.mjs .agent-runs/cwf-74-r1`
  2. `node scripts/cwf-evidence-verify.mjs .agent-runs/cwf-80-r1`
- 预期结果：
  1. `cwf-74-r1` 第 ④ 项 `ok=true`（内容漂移不判红）。
  2. `cwf-80-r1` 第 ④ 项 `ok=false`，detail 指出引用 Proof 的 head 与签收快照 `ee32f39…` 不一致。
- 建议人工关注：`cwf-80-r1` 的红是记录自身矛盾，不应被理解为「主干前进导致」。

### UAT-03 未签收分支不放松 + 实况不可得必须显式标注

- 执行时机：裁决前可观测
- 验收目的：确认签收前仍严格，且不可得不再静默判绿
- 前置条件：`feat-84-r1`（`awaiting_decision`，checkpoint 记录于旧 target）；`loc-032-r1`（`base_ref=cnb/main`，实况不可得）。
- 操作步骤：
  1. `node scripts/cwf-evidence-verify.mjs .agent-runs/feat-84-r1`
  2. `node scripts/cwf-evidence-verify.mjs .agent-runs/loc-032-r1`
- 预期结果：
  1. `feat-84-r1` 第 ④ 项 `ok=false`，仍是「checkpoint 过期」。
  2. `loc-032-r1` 第 ④ 项 detail 明确写「未评估：实况 target 不可得」，不再呈现为裸 `ok`。
- 建议人工关注：`loc-032-r1` 的 `ok` 仍为 true（不阻断），但文案必须让人知道这次没做实时比对。

### UAT-04 交付文件被删除时判需重签

- 执行时机：裁决前可观测
- 验收目的：验证安全阀真实生效（构造场景，本仓历史中未自然发生）
- 前置条件：按测试夹具构造一个已签收包，其交付文件在当前 target 上已不存在。
- 操作步骤：
  1. 运行新增回归用例 `node --test scripts/test/cwf-evidence-verify.test.mjs`。
- 预期结果：
  1. 新增负例通过：第 ④ 项 `ok=false`，detail 列出被删文件并提示新开 attempt。
- 建议人工关注：提示语是否给出可执行出路，而非只说失败。

### UAT-05 文档与实现口径一致

- 执行时机：裁决前可观测
- 验收目的：防止契约、runbook、schema 与实际判定相反
- 前置条件：施工完成。
- 操作步骤：
  1. 检索 `docs/design/construction-workflow-portable-contract.md` §7.3 / §8.3 ④、`docs/runbooks/construction-dsh/runbook.md:111`、`handoff.schema.json` 的 `integration_checkpoint.description`。
- 预期结果：
  1. 均按时点分述，无「签收后须与实时 target 一致」类残留表述。
- 建议人工关注：措辞是否会被误读为「签收后完全不再校验」。

### UAT-06 全量回归与在盘记录兼容

- 执行时机：裁决前可观测
- 验收目的：确认无破坏性变更
- 前置条件：施工完成，依赖已安装。
- 操作步骤：
  1. `npm test`
  2. `npm run validate`
  3. 对 `docs/design/construction-workflow/examples/*.json` 跑 `cwf-validate`。
- 预期结果：
  1. 全部通过；`record_version` 仍为 `v0.1.8`。
- 建议人工关注：是否有既存用例被改动而非仅新增；既有断言不得被删弱。

### UAT-07 合并后主干复核

- 执行时机：收口后观测
- 执行者：执行体（AI）
- 结果回填位置：UAT 卡「收口后复核」区 + 收口摘要
- 验收目的：确认合并进 main 后行为一致
- 前置条件：本任务已合并。
- 操作步骤：
  1. 在更新后的主检出对新 head 重跑 UAT-01 ~ UAT-03 的命令。
- 预期结果：
  1. 结论与合并前一致。
  2. 若失败：如实记录；属真缺陷另立任务，不静默跳过。

## 17. 风险

- **风险 1（中）· 放宽被误用**：验收人可能把「签收后判绿」理解为「交付物仍与当前 main 一致」。缓解：R-4 要求 detail 显式标注判定依据为签收快照；契约措辞明确签收后不再代表当前 target。
- **风险 2（中）· 删除判据覆盖不足**：交付物被大改但未删除时不会触发安全阀。这是刻意取舍（见 §12），残留风险由人工 UAT 与后续任务回归承担；若将来出现「交付物被实质替换但文件仍在」的真实事故，应另立任务重评判据，不得在本片静默扩大。
- **风险 3（低）· 历史记录被误认已修复**：`cwf-80-r1` / `chore-36-r1` 改造后仍红。缓解：§11 E-3 与 UAT-02 明确其为记录自身矛盾，不属本任务修复范围。
- **风险 4（低）· WFM-73 接线放大判定**：接线后本判据进入拒写路径。已核对：拒写只在整链不通过时发生，签收后判绿不会误拒；判红时拒写符合预期。

## 18. 已知限制

- 本任务不修复本仓在盘历史记录中两例内部矛盾（`cwf-80-r1`、`chore-36-r1`）。它们的红是记录自身 Proof 与签收快照不一致，需由对应任务的补证流程处理；本任务只保证改造后不误判它们为绿。
- 「交付文件集」由 `dev_handoff.payload.changes[].area` 解析得出，依赖交接包按规范把 area 写成可解析路径。若 area 写成描述性文字（如「修复（审查 R1）」），该条不贡献交付文件；若某包的 area 全部解析不出路径，落到「未评估」，不做推测补全。
- 本片不修正那 2 个因交付物被 #102 删除而判红的已签收包（`cwf-185-r1`、`chore-36-r1`）：其交付物确已被删除，判红是正确结论；是否补证由对应任务决定，本片只在 detail 说明删除来源。
- 未实测 `dev-flow` 外仓库历史 Run（本机无其 `.agent-runs/`）；外仓行为按同一代码路径推断。
- UAT-07 只能在合并后观测，其失败不阻断本次裁决。

## 19. 版本历史

| 版本 | 日期 | 变更摘要 | 确认人 |
|---|---|---|---|
| V1 | 2026-12-10 | 初版基线：签收前后分时点判定；实质变化收窄为交付文件删除；不可得显式标注 | Chris P |
| V2 | 2026-12-10 | **实质变更**：交付范围认定从 `git diff` 推导改为 `dev_handoff.payload.changes[].area` 声明。起因是 V1 的「删除判据触发 0/12」实测有误（脚本用 `os.path.exists` 按当前工作区过滤，错误跳过了已从 main 删除的文件）；纠正后实测删除判据按 diff 口径命中 4/12，其中 2 例为误伤。改按声明口径后命中 2/12，均为真交付物被 #102 退役删除。新增 R-9、E-9、E-10、A-10、A-11 | Chris P |
