# 影子 schema 预置副本遮蔽 handoff schema 真源

| 元数据 | 值 |
|---|---|
| 任务标识 | `WFM-79`（Multica Task UUID `01a0e617-60a4-73ea-b750-cef5c5d0b410`） |
| 需求基线版本 | V1 |
| 需求来源 | GitHub [crystepj-max/workflow-manager#257](https://github.com/crystepj-max/workflow-manager/issues/257)；方案裁定见 Multica WFM-79 评论（2026-12-10） |
| 分类 | bug |
| 体量 | M |
| 优先级 | medium（沿用现状，未变更） |
| 前置依赖 | 无 |
| 施工环境组 | 本 Task UUID（独立） |
| 施工环境角色 | independent |
| 无人值守许可 | 允许 |
| 定义时间 | 2026-12-10 |
| Multica 工作状态 | `todo`（基线已于 2026-12-10 确认，定义已写入 Multica） |

## 1. 需求背景

建设交接包（handoff）的七类记录在写入与校验时，需要一个 JSON Schema 判定合法性。当前 `scripts/cwf-record.mjs` 的 `schemaPath()` 采用三级兜底，**第一优先级是所有 Run 共用的** `.agent-runs/schema/handoff.schema.json`，该副本由 `cwf-run-init.mjs` 在每次初始化 Run 时用当时的仓库快照覆盖写入。

这个位置是全局共享、不按 Run 隔离、也不随 schema 变更自动刷新的。于是它构成一个影子副本：规范升级后，只要没人重新初始化 Run，写入与校验仍按旧规则执行。

用户已在 2026-12-10 的方案裁定中确认方向：**真源跟着插件走、任务启动时复制 run 私有副本并全程冻结**。

## 2. 用户问题

同一个校验动作，实际依据的规则版本取决于「最后一次是谁初始化的 Run」，而不取决于该任务自己的规范版本。后果有三个：

1. 规范升级后，正在跑的任务可能在下一笔写入时被换成新规则（或被旧副本继续按旧规则放行）。
2. 多个任务互相覆盖彼此所依据的规则，A 任务的复核结论会被 B 任务的初始化动作改变。
3. 归档到主检出、或在外仓库复核的历史记录，因为副本会被覆盖而失去可信度——无法回答「当时按哪版规则写下的」。

## 3. 目标

同一个 Run 在整个生命周期内，写入与校验始终依据**同一份、只属于它自己**的 schema；这份副本的来源（插件版本与资产哈希）可核对；副本一旦建立就不再被其他 Run 或后续规范升级改动。

## 4. 非目标

- 不改七类记录的业务字段语义，不改契约 §8.3 ①–⑫ 的判定内容。
- 不为在盘历史记录补造「当时代」副本（历史事实不可追溯，见 §11 E-2）。
- 不改 `record_version` 常量（本片不引入破坏性变更，见 §9 R-6）。
- 不重构 `cwf-run-init` / `cwf-record` 的命令行形态与既有参数。
- 不把 `cwf-run-init` / `cwf-record` 本身改为随插件分发（见 §18 已知限制）。

## 5. 修改前

- `scripts/cwf-run-init.mjs:257-264` 把 schema 写入**主检出**的 `.agent-runs/schema/handoff.schema.json`——全局共享、每次初始化覆盖一次。
- `scripts/cwf-record.mjs:35-42` 的 `schemaPath()` 三级顺序为：`.agent-runs/schema/`（run 的上层公共副本）→ 仓库 `docs/design/construction-workflow/handoff.schema.json` → `scripts/handoff.schema.json`。
- `scripts/handoff.schema.json` **实际不存在**，第三级兜底是死代码：所谓「随 skill 分发的资产副本」从未就位。
- 插件 `packages/dsh-visual-workflow` 的 `files` 为 `cordis.patch.yml` / `dist/` / `src/`；`dist/` 已随包分发角色正文（13 份 `roles/*.md`）、`builtin-roles.json`、`outcome-presets.json`、`node-isolation-schema.json`、`cwf-validate.mjs` 等资产，但**没有** `handoff.schema.json`。
- 本仓现有 50 个 Run 目录、293 条记录，**没有任何一个 Run 持有私有 schema 副本**，全部依赖这份公共副本。
- 当前公共副本与仓库真源字节一致，因此缺陷处于潜伏态；但同目录保留了 CHORE-110 之前的旧副本 `.agent-runs/schema/handoff.schema.json.bak-pre-chore110`。用该旧副本校验当前合法的轻量验收包示例 `examples/08-acceptance-package-lightweight.json` 会判 `invalid`（缺 `design_package_ref` / `review_proof_ref` / `test_proof_ref` 三个必填），而用真源判 `valid`——证明该机制一旦滞后即产生误拒，不是理论风险。

## 6. 修改后

- 每个 Run 在 `.agent-runs/<run_id>/handoff.schema.json` 持有**自己的**副本，建立后不再被刷新或覆盖。
- `.agent-runs/schema/` 这份跨 Run 公共副本不再作为校验来源，也不再由 `cwf-run-init` 写入。
- 解析顺序（逐级尝试，采用第一条**来源可验证**的）：
  1. Run 私有副本（存在即用；冻结是设计意图，不再与真源比对）；
  2. 插件 `dist/handoff.schema.json`（插件安装后的规范资产）。**若本仓 `docs/` 真源同时存在，须与其哈希一致才采用；不一致则跳过本级并明确告警**，不得静默按可能滞后的构建产物校验；
  3. 仓库 `docs/design/construction-workflow/handoff.schema.json`（本仓权威真源；也是外仓库无插件资产时的兜底）；
  4. 全部不可用 → fail closed，报错指明「插件安装异常 / 仓库缺少 schema」，不降级、不猜测。
- 建立副本时把来源写入 `run.json`：来源级别、插件版本、资产 SHA-256、建立时间。
- 历史 Run（无私有副本）按第 2/3 级回落校验，并**明确标注为「非冻结校验」**，不得作为合规放行依据。

## 7. 功能范围

1. `cwf-run-init.mjs`：把 schema 复制目标从主检出公共目录改为 `<runDir>/handoff.schema.json`；写入来源溯源字段到 `run.json`；不再创建/写入 `.agent-runs/schema/`。
2. `cwf-record.mjs`：重写 `schemaPath()` 为上述四级顺序；删除失效的第三级死路径；来源判定失败时 fail closed 并给出可操作提示。
3. 溯源落点：仅 `run.json`（不改 schema 信封，不影响 `record_version`）。
4. 历史 Run 回落：识别「无私有副本」并标注非冻结校验；在 `check` 输出中可见。
5. 插件资产打包：`packages/dsh-visual-workflow/scripts/build-bundle.mjs` 增加 `handoff.schema.json` 的复制与哈希戳，`scripts/check-dist-fresh.mjs` 增加对应新鲜度校验。
6. 契约与 runbook 同步：`docs/design/construction-workflow-portable-contract.md` §8.4 与 `docs/runbooks/construction-dsh/runbook.md` §0 的相关表述。
7. 回归用例：滞后副本不得静默放行（用 `.bak-pre-chore110` 那类真实滞后副本作为负例）；两个 Run 并发互不污染。
8. `.agent-runs/schema/` 的退役说明：`scripts/workspace-convention-core.cjs` 的 `MECHANISM_DIR_NAMES` 与实例化约定文档的口径，按「不再写入」如实更新（保留识别能力，避免既有目录被判违规）。

## 8. 不修改范围

- 七类记录的业务字段、`payload` 结构、`record_version` 常量 `v0.1.8`。
- 契约 §8.3 ①–⑫ 的九项/十二项判定语义与 `cwf-evidence-verify.mjs` 的判定内容。
- 验收三态、自动返工上限 3、回退额度记账。
- `cwf-validate.mjs` 的 JSON Schema draft-07 子集实现。
- Multica Task 的状态权威地位与本地登记册退役口径。

## 9. 业务规则

- **R-1 副本私有且冻结**：副本只在 Run 初始化时建立一次；此后任何写入、校验、归档都不刷新它。判断「是否需要建立」只看本 Run 自己的文件是否存在。
- **R-2 不静默放行**：任何来源被采用前必须可辨识其级别；与权威真源不可比对（或本仓内与 dist 不一致）时，不得静默按该来源校验。
- **R-3 fail closed**：全部来源不可用时报错退出，不降级到「记忆里的默认 schema」，不猜测。
- **R-4 溯源可核对**：`run.json` 必须能回答「本 Run 依据的规则来自哪个层级、哪个插件版本、资产哈希是多少、什么时候建立的」。
- **R-5 历史不伪造**：历史 Run 不补造当时代副本；回落校验必须显式标注「非冻结校验」。
- **R-6 不引入破坏性变更**：本片不新增/收窄必填字段，因此 `record_version` 保持 `v0.1.8`，在盘 293 条记录与 8 个 examples 继续合法（契约 §8.2 前移规则）。
- **R-7 外仓库可用**：无 `docs/` 路径的仓库（如 `dev-flow`）必须能从插件资产取得真源，否则该场景直接不可开工。

## 10. 用户操作路径

**主路径（新建 Run）**

1. 执行 `node scripts/cwf-run-init.mjs <Task UUID> <run_id>`。
2. 输出中可见 schema 来源级别、插件版本与资产哈希。
3. 检查 `.agent-runs/<run_id>/handoff.schema.json` 存在，且 `run.json` 有溯源字段。
4. 后续 `cwf-record write` / `check` 全部使用该副本；改仓库 `docs/` 里的 schema 后重跑，结论不变（冻结生效）。

**历史 Run 复核路径**

1. 执行 `node scripts/cwf-record.mjs check .agent-runs/<历史run> <记录文件>`。
2. 结论照常给出，并明确标注该次校验为「非冻结校验」及回落级别。

## 11. 异常和边界场景

- **E-1 插件资产与仓库真源不一致**：本仓 `docs/` 存在时以哈希判定；不一致跳过 dist 级、采用 `docs/` 真源并告警，提示重新构建插件。
- **E-2 历史 Run 无私有副本**：回落第 2/3 级校验，输出标注「非冻结校验」。不补造副本——当时代规则已不可追溯，补造等于伪造溯源（R-5）。
- **E-3 外仓库且无插件资产**：无 `docs/` 且 dist 资产不可得 → fail closed（R-3），提示安装/构建插件。
- **E-4 干净检出未 `npm install`**：`dist/` 被 gitignore 忽略，需构建才存在。本仓内可回落到 `docs/` 真源，不阻断；外仓库场景须先完成插件安装（E-3）。
- **E-5 Run 后续升级插件**：不改写本 Run 副本、不报错阻断，仅提示「存在新版本规范」（裁定三·3）。
- **E-6 并发初始化多个 Run**：各自写各自 `runDir`，互不覆盖；不再有共享写入点。
- **E-7 `.agent-runs/schema/` 已存在旧目录**：不再写入，但目录识别保留，`npm run validate:workspace` 不因残留报错。
- **E-8 归档后进行 `check`**：副本随 run 目录一起归档（`cpSync(runDir, dest)` 已覆盖），仍可复核。

## 12. 已确认的关键决策及原因

| 决策主题 | 选择 | 原因 | 确认人 | 确认时间 |
|---|---|---|---|---|
| 真源定义 | 插件安装后自带的规范资产为真源；Run 启动时复制私有副本并冻结 | 插件化发布后用户没有仓库克隆；且共享副本会被后续 Run 覆盖 | Chris P（Multica 评论裁定） | 2026-12-10 |
| 历史 Run 兼容 | 回落当前插件真源，明确标注「非冻结校验」 | 保留复核能力，但不伪造当时代溯源 | Chris P | 2026-12-10 |
| 溯源落点 | 只写 `run.json` | 归档时随 run 目录保留；不动 schema 信封，无 `record_version` 影响 | Chris P | 2026-12-10 |
| 真源解析顺序 | 私有副本 → 插件 dist（本仓需与 docs 哈希一致）→ 仓库 docs → fail closed | 外仓库依赖插件资产；本仓内 dist 是 docs 的派生物，不一致时必须跳过，否则只是把影子遮蔽换个位置 | Chris P 确认「插件优先 + 本仓 docs 回落」；哈希一致性由任务原验收「滞后副本不得静默放行」推导 | 2026-12-10 |
| 体量 | 单切片 M，不拆两片 | 优先级重排与插件资产必须同时落地才构成完整能力，拆开会让中间态仍留影子风险 | Chris P | 2026-12-10 |

**未决产品事项：0**

## 13. 功能切片关系

- 本切片：完整交付「私有副本冻结 + 真源跟随插件」一套能力。
- 兄弟切片：无。
- 拆分原则：曾评估按「优先级重排」与「插件资产打包」切两片，用户否决——中间态仍保留影子风险，不构成可独立验收的完整能力。

## 14. 前置依赖说明

```text
前置依赖：无
```

WFM-73（签收/收口写入时整链校验）与 WFM-80（签收后 target 前进语义）**依赖本任务**，方向是它们等本任务裁定，不是本任务等它们。

## 15. 验收条件

- [ ] 新建 Run 后 `.agent-runs/<run_id>/handoff.schema.json` 存在，`run.json` 记录来源级别、插件版本、资产哈希、建立时间。
- [ ] `cwf-run-init` 不再写 `.agent-runs/schema/`。
- [ ] 改动仓库 `docs/` 中的 schema 后，已初始化 Run 的 `write` / `check` 结论不变（冻结生效）。
- [ ] 两个 Run 分别初始化后互相不覆盖：A 的副本哈希与建立时间在 B 初始化后保持不变。
- [ ] 用 `.bak-pre-chore110` 这类滞后副本做负例时，不会静默按旧规则放行——要么按真源判定，要么明确告警/失败。
- [ ] 历史 Run（无私有副本）复核时输出标注「非冻结校验」。
- [ ] 外仓库场景（无 `docs/`）能从插件 `dist/` 取得 schema 并正常写入记录。
- [ ] 全部来源不可用时 fail closed，错误信息指明是插件安装问题还是仓库缺文件。
- [ ] `dist/handoff.schema.json` 随插件构建产出，`npm run check:dist` 能检出其滞后。
- [ ] 契约 §8.4 与 runbook §0 的表述与实现一致，不再声称「优先全局副本」。
- [ ] `record_version` 仍为 `v0.1.8`，在盘 293 条记录与 8 个 examples 全部仍可校验通过。
- [ ] `npm test`、`npm run validate`、`npm run release:verify` 通过。

## 16. UAT 场景

### UAT-01 副本冻结：规范升级不影响正在跑的 Run

- 执行时机：裁决前可观测
- 验收目的：证明 Run 依据的是自己那份副本，不是「最后一次谁动的仓库」。
- 前置条件：已初始化 Run A。
- 操作步骤：
  1. 记录 `.agent-runs/<A>/handoff.schema.json` 的哈希。
  2. 修改 `docs/design/construction-workflow/handoff.schema.json`（例如临时改 `record_version` 常量或某个必填项）。
  3. 不重新初始化，直接重跑一次 `cwf-record write` / `check`。
  4. 再比对 A 的副本哈希。
- 预期结果：
  1. A 的副本哈希在步骤 2 之后**不变**；
  2. 校验结论与改动前一致；
  3. 恢复 docs 改动后无残留差异。
- 建议人工关注：这一步直接回答「任务跑到一半会不会被换规则」。

### UAT-02 并发隔离：另一个 Run 初始化不改变本 Run 依据

- 执行时机：裁决前可观测
- 验收目的：消除跨 Run 污染——原缺陷的核心症状。
- 前置条件：已初始化 Run A。
- 操作步骤：
  1. 记录 A 的副本哈希与 `run.json` 建仓时间。
  2. 初始化 Run B（同仓库、不同 run_id）。
  3. 复查 A 的副本与溯源字段。
- 预期结果：A 的哈希、来源级别、建立时间三项全部不变；`.agent-runs/schema/` 未被写入。
- 建议人工关注：这是原「全局共享、每次覆盖」行为的直接对照。

### UAT-03 滞后副本不得静默放行

- 执行时机：裁决前可观测
- 验收目的：证明「副本滞后于真源」这一历史故障不会静默通过。
- 前置条件：`docs/design/construction-workflow/examples/08-acceptance-package-lightweight.json`（当前真源判 valid）。
- 操作步骤：
  1. 用 `.agent-runs/schema/handoff.schema.json.bak-pre-chore110` 校验该示例（复现旧副本误拒：缺 3 个必填引用）。
  2. 在改造后的解析链下，把一份滞后副本放到 run 私有位置以外、或构造 dist 与 docs 不一致的情形。
  3. 观察输出。
- 预期结果：
  1. 旧副本单独校验确实判 invalid（已实测，作为对照）；
  2. 改造后不会静默采用滞后来源：要么明确告警后采用权威真源，要么 fail closed；
  3. 输出中能看到实际采用的来源级别。
- 建议人工关注：是否「悄悄按旧规则放行」正是本任务要消灭的行为。

### UAT-04 历史 Run 回落标注

- 执行时机：裁决前可观测
- 验收目的：证明历史证据仍可复核，但不会被冒充为冻结校验。
- 前置条件：任一无私有副本的历史 Run（如 `.agent-runs/cwf-79-r1`）。
- 操作步骤：
  1. 执行 `cwf-record check .agent-runs/cwf-79-r1 <某记录>`。
  2. 观察输出。
- 预期结果：
  1. 结论照常给出（当前记录应 valid）；
  2. 明确标注「非冻结校验」并说明回落级别；
  3. 不自动在历史 Run 目录里补造副本。
- 建议人工关注：补造副本会让「多年的证据」变成伪造溯源，确认没有被自动写入。

### UAT-05 外仓库可用与 fail closed

- 执行时机：裁决前可观测
- 验收目的：证明无仓库场景能靠插件资产开工，且真正缺资产时不会假装可用。
- 前置条件：一个无 `docs/design/construction-workflow/` 的临时仓库目录。
- 操作步骤：
  1. 在插件资产可得的情况下，取 schema 并成功写入一条记录。
  2. 让插件资产不可得（改名或指向不存在的路径），重复。
- 预期结果：
  1. 第一种情形成功，且 `run.json` 记录来源为插件资产及版本/哈希；
  2. 第二种情形 fail closed，错误信息区分「插件安装异常」与「仓库缺文件」；
  3. 两种情形都不会退回使用 `.agent-runs/schema/`。

### UAT-06 不引入破坏性变更

- 执行时机：收口后观测
- 执行者：执行体（AI）
- 结果回填位置：UAT 卡「收口后复核」区 + 收口摘要
- 验收目的：确认 293 条在盘记录与 8 个示例继续合法。
- 操作步骤：`npm test` + 全量校验 examples。
- 预期结果：`record_version` 仍为 `v0.1.8`；历史记录无新增失败。
- 建议人工关注：若出现大量历史记录突然 invalid，说明误引入了破坏性变更。

## 17. 风险

- **风险 1｜把影子从全局目录挪到 dist**：若简单采用「插件资产无条件优先」，本仓内一个未重建的 `dist/` 会成为新的滞后影子，缺陷换位置但没消除。缓解：R-2 要求本仓内与 `docs/` 哈希比对，不一致即跳过并告警；并把 schema 纳入 `check:dist` 新鲜度校验。
- **风险 2｜历史证据的可信度下降**：回落校验标注「非冻结校验」后，历史记录不能再声称「当时按当版规则通过」。这是如实反映现状，不是新增损失；但需在收口说明中提到，避免被误读为回归。
- **风险 3｜干净检出体验变化**：未 `npm install` 时无 `dist/`。本仓内可回落 `docs/`，外仓库需先装插件。已写入 E-4 与 runbook 同步范围。

## 18. 已知限制

- `cwf-run-init` / `cwf-record` 本身仍是仓库脚本，不在插件 `dist/` 内。因此「真源跟插件走」在本片兑现的是**规范资产**跟随插件，不是整套建设工具链跟随插件。工具链随包分发若需要，属独立范围。
- 插件包当前 `package.json` 为 `private: true`，尚未真正发布到 npm。本片只保证「打包机制具备该资产」（`files` 已含 `dist/`），实际对外分发形态落地前，外仓库场景仍依赖本地已安装的插件目录。
- 契约文档 §8.4 中仍以仓库路径描述 schema 位置。本片只同步「真源与副本」相关表述，不改契约其余章节；如后续要整体迁移到插件路径表述，属文档收敛的独立事项。

## 19. 版本历史

| 版本 | 日期 | 变更摘要 | 确认人 |
|---|---|---|---|
| V1 | 2026-12-10 | 初版基线：落实 WFM-79 裁定，含历史 Run 回落标注、溯源只写 run.json、四级真源解析 | Chris P |
