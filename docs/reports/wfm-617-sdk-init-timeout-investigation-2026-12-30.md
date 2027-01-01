# 开发报告

- 任务标识：wfm-617-r9
- 节点：2 · 实施落地
- 需求基线：节点 1 `requirements-baseline.md`（版本引用 `tmp-exec:1:36969720`）
- 锚定工作树：`/private/tmp/dsh-wf-runner/workspaces/ws-wfm-617-r9/source`
  - 分支：`vwf/run/wfm-617-r9`
  - HEAD：`b31be103bac832b4d9c72a7d85dd9234a0e8d05d`（与 `origin/main` 一致，2026-12-27，Merge PR #416）
  - 开工/收工工作树状态：`git status --porcelain` 与 `git diff --stat` 均为空（无既有未提交改动，本轮也未产生业务改动）

## 实现摘要

本轮在授权边界内完成 WFM-617 的只读根因调查与证据整理：结论为**「根因未证实」**——现有可读取证据只能确认失败发生在 SDK `initialize` 握手等待窗口超时，无法定位到磁盘、隔离启动、运行时/模块加载、路由配置或上游服务中的具体阶段或机制；未发现足以支持最小修复的具体原因证据，因此未修改任何业务源码、测试或配置，未新增模型调用或真实诊断探针，未放大初始化超时/重试次数/技术预算，未改写历史 Run 或证据。报告按 AC-01 至 AC-10 记录结论、证据来源与强度、时间线与样本边界、规避方案、残余风险、升级条件与待澄清缺口。

## 修改文件

- 无业务文件修改：`git status --porcelain` 为空、`git diff --stat` 为空；未提交、推送、合并或发布。
- 仅本节点产物：`dev-report.md`（本报告）、`STATE.md`（stage/round/status/updated）。
- 只读引用的源码/测试（未修改，路径相对 source 工作树）：
  - `packages/dsh-visual-workflow/src/node-provider-worker.mjs`（L142-174、L176-207、L232-303、L353-372）
  - `scripts/test/node-provider-sdk-startup.test.mjs`（L1-163，重点 L96-150）
  - `scripts/test/fixtures/node-provider-sdk-cli.mjs`（L8-45）
  - `scripts/node-isolation-launcher.mjs`（L29-55）
  - `scripts/generate.mjs`（L989-1020、L1070-1074、L1487-1490、L1885）
  - `package.json`（L9）、`packages/dsh-visual-workflow/package.json`（L36-41）
  - `docs/reports/backlog-value-priority-2026-12-03.md`（L12、L26、L89）

## 结论（AC-01 / AC-02）

### 主结论

**根因未证实。** 依据本轮可读取的输入（任务输入中的 WFM-617 正文与 2026-12-30 复核补充、当前 `origin/main` 源码与现有测试、可读 git 历史），没有任何一条证据带有时钟阶段分解（Loader、运行时、路由配置、磁盘、隔离启动、上游服务各自耗时），也没有原始日志可回读，无法把初始化超时归因到具体阶段或机制。当前只能定位到**可观察的失败边界**：SDK `initialize` 握手在固定窗口内未完成，SDK 抛出 `initialize timed out after <窗口>ms`，worker 在未确认 prompt 入队前以错误退出（源码可证 + 任务输入转述）。

### 分项结论与证据强度

| 结论 | 强度分类 | 来源 |
|---|---|---|
| 当前 `origin/main` 固定 `initializeTimeoutMs: 90000`（90 秒） | 实际观察（本轮核对） | `node-provider-worker.mjs#L191`；`git rev-parse origin/main` = `b31be103...` |
| 90 秒窗口是 2026-11-01 在 `1fd7867` 中由 60000 改为 90000 的缓解常量，未附带阶段计时/根因修复 | 实际观察（git 历史） | `git show 1fd7867`：`60000 → 90000`，仅 worker 一行业务常量 + 测试断言调整 |
| WFM-81 r5 的源码 `fa0269c` 与 WFM-67 r6 的源码 `99d2a57` 当时均为 `initializeTimeoutMs: 60000` | 实际观察（git 历史） | `git show <sha>:packages/dsh-visual-workflow/src/node-provider-worker.mjs` 第 161 行（两个提交均为 60000） |
| 初始化超时会被 worker 转成 `{type:'error', message}` 并退出码 78；`accepted` 只在 `session.run` 的 `onNotification` 回调后发送 | 源码可证 | `node-provider-worker.mjs#L276-L285`、`L360-L372` |
| 技术尝试数、自动时间预算与 `TECHNICAL_BUDGET_EXHAUSTED` 由引擎控制；同一激活键的尝试共用 `max_attempts`，耗尽后进入 `WAITING_HUMAN` | 源码可证 | `scripts/generate.mjs#L989-L1020`、`L1070-L1074`、`L1487-L1490`、`L1885` |
| 现有 SDK 启动测试只覆盖合成夹具：11 秒迟到初始化成功、60 秒仍等待、89999ms 仍等待、90000ms 有界失败并回收进程；不覆盖真实阶段耗时，也不覆盖 (60000ms, 90000ms] 内成功返回 | 实际观察（本轮只读核对 + 未安装依赖下未执行运行时测试） | `node-provider-sdk-startup.test.mjs#L96-L150`；夹具 `node-provider-sdk-cli.mjs#L8-L45` |
| 历史样本（99d2、1fd7867 QA、WFM-81 r5、WFM-67 r6）的数值与现象 | 任务输入转述（原证据文件未随输入提供，未能逐字段回读） | 本节点任务输入；基线 `requirements-baseline.md` L23-27 |
| 首次失败时是否发生模型执行；磁盘/隔离/运行时/路由配置/上游服务的归因 | 未证实 | 任务输入明确要求不推断；本轮无原始日志/阶段计时 |

### 明确不成立的断言

- 不称根因已消除、已根治、首启稳定。
- 不称额外 30 秒（60→90 秒）带来因果收益；1fd7867 及后续 QA 成功只证明对应候选路径成功，且未逐阶段计时。
- 不推断首次超时尝试是否发生模型执行。
- 不把 WFM-81 r5 的一次“超时后原预算内重试成功”解释为 90 秒有效或根因消失（该样本源码为 60000ms，见上表）。
- 不称原 11 项仍被阻挡：按 2026-12-30 补充，原 11 项已于 2026-11-05 完成（总交接记录转述，本轮未回读总交接原文）。

## 证据整理（AC-04 / AC-05 / AC-06）

### 时间线与样本边界

| 时间 / 样本 | 来源与强度 | 初始化窗口与现象 | 结果 / 预算 | 阶段证据与边界 |
|---|---|---|---|---|
| 原 99d2 样本 | 任务输入转述（原始证据文件未提供） | 两次 60 秒 `initialize` 超时耗尽；唯一一次无模型 60 秒诊断失败，61.929 秒收到未记录 `result`/`error` 的响应；45 秒采样模块求值 | 预算耗尽；原证据保留（未回读） | 无逐阶段计时；“45 秒采样模块求值”与“61.929 秒响应”缺少原始日志上下文，不能据此归因 |
| WFM-81 r5：Task `wfm81-product-r5-20261027`，engine `100ff21b-fef0-4d76-9d3e-c6f8a36e9dc7`，源码 `fa0269c...` | 任务输入转述 + 源码版本已由 git 核对（该源码 L161 为 60000） | 首次 `initialize timed out after 60000ms`，worker 未能确认 prompt 入队 | 第二次按原预算自动重试，`DONE / COMPLETED / EVALUATION_PASSED`；未增加重试次数或预算 | 证据文件 `workflow-delivery-11/tasks/81/product-snapshot-20261027T084311324340.json`、`product-r5-pre-restart-evidence.json` 未提供/不可读；无阶段耗时 |
| WFM-67 r6：完整 `99d2a57...` 正式 r6，第三段 `315c2505-6080-48f2-9890-7ad6d0810a54` | 任务输入转述（源码版本已由 git 核对：60000） | closeout 两次 SDK `initialize` 60000ms 失败 | 原 `max_attempts=2` 耗尽 → `WAITING_HUMAN / TECHNICAL_BUDGET_EXHAUSTED`；技术预算 `auto_ms=414462`，`gate`/`gate2` 各 1、closeout 2 均保留，无新额度 | 证据 `tasks/67/product-r6-sdk-budget-exhausted.json` 未提供/不可读；任务输入称实际等候覆盖 Loader 与路由配置多个阶段，但尚未定位具体原因；当时阻挡原 11 最后一项（该现状已于 2026-11-05 完成，见补充） |
| 1fd7867 新版本 QA（2026-11-01 后） | 任务输入转述 | 4mac / 67r7 两新 QA Logical 共 5 个真实节点尝试 | 全部完成；两路径最终 `COMPLETED / USER_ACCEPTED` | 未修改固定 SDK `0.2.0-rc.2`、隔离、原尝试与外层预算；未逐阶段计时，不能证明根因消除或 +30 秒因果收益 |
| 当前复核（2026-12-30 / 本轮） | 实际观察（本轮） | `origin/main` = `b31be10`；`node-provider-worker.mjs#L191` 为 90000；测试只覆盖 60 秒继续等待、90 秒失败（L124-L144） | 根因未修；本轮无新增真实样本、模型调用或诊断探针 | 本轮只读核对源码、测试、git 历史；原始证据 JSON 缺失 |

### 可复现性、启动时间分布与失败阶段

- **可复现性**：本轮未重跑真实产品、未新增真实诊断探针（授权边界禁止），且原始日志不可读；不能给出复现率或 90 秒版的超时频率。
- **启动时间分布**：输入中没有各样本初始化耗时的逐阶段测量，只有成功/超时结果；样本来自不同窗口（60 秒 / 90 秒）、不同源码版本与不同 Task，不能据此计算分布或比较 90 秒收益。
- **失败阶段（仅可观察边界）**：SDK `initialize` 等待超时（测试断言 `RequestTimeoutError`，消息 `initialize timed out after 90000ms`，见 `node-provider-sdk-startup.test.mjs#L143-L144`）。worker 在 `session.run` 收到通知后才发送 `accepted`（`node-provider-worker.mjs#L282-L284`、`L360-L364`）；初始化失败时走 `{type:'error'}` + 退出码 78（L367-L372）。因此“首次未确认 prompt 入队”与源码一致，但**不能据此判断首次是否发生过模型执行**。
- **窗口覆盖范围**：按源码调用顺序，`resolveDshRuntimeRoots`（L142-174）在构造 `DeepSeekHarness` 之前同步执行（L176-L207、L276），位于 SDK 初始化等待之前；隔离启动垫片由 `dshBin` 指向的 `node-isolation-launcher.mjs` 承担，其 `spawn` 在 L55；窗口内具体包含哪些 DSH 内部阶段、各耗时多少，本仓库没有 SDK 源码/依赖（工作树无 `node_modules`），无法从源码分段证明。夹具注释也明确“只模拟迟到的准备阶段，不模拟操作系统或归因磁盘 I/O”。

### 待验证假设与所需后续证据（均未在本轮执行）

| 假设 | 当前状态 | 区分它所需证据 | 授权/资源需求 |
|---|---|---|---|
| 冷启动磁盘/缓存/首次加载导致慢初始化 | 未证实 | 多次尝试的逐阶段时间戳、磁盘/缓存状态、重启前后对照 | 仅只读日志/资源采样；新增真实探针需另行授权 |
| Node/DSH Loader 与模块求值耗时（含运行时依赖解析） | 未证实（任务输入提到“Loader”“45 秒采样模块求值”） | 启动器/DSH profile 的阶段日志与时间戳 | 需分阶段诊断授权或已有日志补齐 |
| 隔离启动垫片/Seatbelt 启动开销 | 未证实 | launcher spawn 前后时间戳、隔离与不隔离对照（不得为对照放宽隔离） | 新诊断需授权；不得弱化隔离 |
| DSH profile/路由配置、模型桥加载阶段耗时 | 未证实（任务输入称等候覆盖路由配置） | 配置加载完成时间戳与失败时卡点 | 需阶段日志/分阶段诊断 |
| 机器资源竞争或 OS 调度 | 未证实 | 同机资源占用与失败时间对照 | 只读资源日志 |
| 上游服务依赖 | 未证实，且任务输入明确不得推断首次是否发生模型执行 | SDK/DSH 日志中的请求与响应时间线 | 需原始日志；不得靠猜测 |

## 最小修复判定（AC-03 / AC-08）

**本轮不提交最小修复。** 理由：没有足以支持具体原因的证据（AC-02/AC-03 的前提不满足）；现有测试只验证合成夹具的有界等待与回收，不构成对真实根因的证明。按基线 AC-04 采用“证据不足时交付证据整理”的分支。

常量与边界核对（本轮未改动任何值/配置）：

| 项目 | 核对结果 | 来源 |
|---|---|---|
| `initializeTimeoutMs` | 90000（生产源码仅 `node-provider-worker.mjs#L191` 一处） | 只读脚本断言；`grep` 全仓核对（其余出现于测试/测试覆盖） |
| SDK 固定版本 | 根 `package.json#L9` `@deepseek-ai/dsh-llm` = `0.2.0-rc.2`；插件 `dependencies` `@deepseek-ai/dsh-sdk-client`、`@deepseek-ai/dsh-tools` = `0.2.0-rc.2` | 只读脚本断言；测试 L97-L99 也断言解析版本为 `0.2.0-rc.2`（本轮未执行运行时断言） |
| 重试次数 / 技术预算 | 本轮未改动模板、配置或任何运行数据；`max_attempts=2`、`auto_ms=414462` 为任务输入对 WFM-67 r6 的转述，原证据文件缺失未回读 | 任务输入；`git status` clean |
| 隔离/并发/外层预算 | 未改动；隔离启动与 worker 预算边界仍由现有代码和引擎管理 | 工作树 clean；`scripts/generate.mjs` |
| 历史 Run/证据 | 本轮未写入任何历史 Run、证据、预算路径；只读输入与 records 路径未做写操作 | 本轮命令记录；`git status` clean |

现有测试覆盖现状（只读核对，符合 AC-09 无修复分支）：`node-provider-sdk-startup.test.mjs` 覆盖 11 秒迟到初始化成功（L96-L105）、90000ms 窗口下 60000ms/89999ms 仍等待与 90000ms 有界失败（L107-L150），以及进程回收与清理诊断；**未覆盖** 60000ms 之后、90000ms 之前成功完成的场景，也未覆盖真实阶段归因。是否允许新增/调整合成测试见待澄清项，本轮未新增。

## 规避方案、残余风险与升级条件（AC-07）

### 已知规避方案（现状，不额外放大）

- 当前生产配置使用 90 秒初始化窗口（`node-provider-worker.mjs#L191`），设计目标是容纳比旧 60 秒/10 秒更慢的启动（是否足够未证实）。
- 初始化超时属于可重试的技术失败；在既有技术预算内由引擎自动重试（同一激活键共享 `max_attempts`，受 `auto_ms` 自动时间限制），不新增次数或额度。
- 预算耗尽时引擎进入 `WAITING_HUMAN`；恢复需显式 `technical_budget_grant`（增量 + 原因），原样恢复只会再次受阻（`scripts/generate.mjs#L1124`、`#L1885`）。本轮未使用、未修改该路径。

### 残余风险

- 根因未修：90 秒只是缓解；启动更慢或多次连续超时仍可能耗尽既有技术预算，触发 `WAITING_HUMAN / TECHNICAL_BUDGET_EXHAUSTED`，阻断合法路径（WFM-67 r6 在 60 秒配置下已实际发生）。
- 未逐阶段计时，无法判断等待主要来自磁盘、隔离、运行时、路由配置还是上游；也无法预测 90 秒是否足够。
- 输入中仅有的成功样本（5 个真实节点尝试、r5 一次重试成功）存在选择/样本边界限制，不能外推为稳定性结论。
- 现有测试为合成夹具，不覆盖 (60s, 90s] 成功路径与真实阶段；将来若做改动，需防回归但当前未获新增测试授权。
- 本轮工作树无 `node_modules`，无法运行现有运行时测试；仅完成语法与只读静态断言。

### 升级/触发条件

- 若 90 秒窗口在 v0.1 验收或日常中再次因初始化超时耗尽技术预算、卡住合法路径：按 2026-12-03 报告（`docs/reports/backlog-value-priority-2026-12-03.md#L26`）升 P1，做分阶段诊断（先补齐/读取既有日志与时间戳，而非直接再加时）。
- 新增真实诊断探针、增加模型调用、扩大超时/重试/预算均需另行授权；不得以本轮结论自行放大。

## 自测命令

```bash
cd /private/tmp/dsh-wf-runner/workspaces/ws-wfm-617-r9/source

# 锚定与工作树状态
git rev-parse --abbrev-ref HEAD
git rev-parse HEAD
git rev-parse origin/main
git status --porcelain
git diff --stat

# 语法检查（不加载依赖、不联网）
node --check packages/dsh-visual-workflow/src/node-provider-worker.mjs
node --check scripts/test/node-provider-sdk-startup.test.mjs
node --check scripts/node-isolation-launcher.mjs
node --check scripts/test/fixtures/node-provider-sdk-cli.mjs

# 只读静态断言脚本（15 项：窗口常量、测试行号/语义、SDK 版本、预算路径）
node /private/tmp/dsh-wf-runner/workspaces/ws-wfm-617-r9/workers/dev/node/route-8b40ba6734d6018a15d1a850-vwf-node-my9totfy-8/verify-wfm617.mjs

# 现有 SDK 启动测试（仅合成夹具；受依赖缺失阻塞，见下）
node --test scripts/test/node-provider-sdk-startup.test.mjs
```

## 自测结果

- Build：NOT_RUN（无构建产物/业务源码改动；工作树未安装 `node_modules`，未尝试联网安装或构建）
- 本地验证脚本：PASSED（`verify-wfm617.mjs` 15/15 项通过，exit 0；4 个 `.mjs` 文件 `node --check` 全部通过）
- 锚定核对：PASSED（分支 `vwf/run/wfm-617-r9`，HEAD=`origin/main`=`b31be103bac832b4d9c72a7d85dd9234a0e8d05d`；`git status`/`git diff` 为空）
- 现有启动测试：NOT_RUN（尝试运行即退出 1：`ERR_MODULE_NOT_FOUND: Cannot find package '@deepseek-ai/dsh-sdk-client'`；原因是隔离工作树无依赖，不是断言失败；未联网安装）
- 证据保全：本轮未对历史 Run/证据/预算路径执行任何写操作；原始证据文件不在可读输入中，无法做字节级前后比对（见下）
- 截图：不适用（本任务为源码/日志证据调查，无 UI 场景；未采集或伪造截图）

测试运行失败原始摘要：

```text
Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@deepseek-ai/dsh-sdk-client'
imported from .../scripts/test/node-provider-sdk-startup.test.mjs
✖ scripts/test/node-provider-sdk-startup.test.mjs (168.853ms)
ℹ tests 1 / pass 0 / fail 1
exit=1
```

只读静态断言关键输出：

```text
ok=true（15/15）
worker L191 固定 initializeTimeoutMs: 90000
生产 worker 仅一处 initializeTimeoutMs 且位于 L191
测试 L124 推进 60000ms 且 L126 断言仍等待
测试 L127/L129 推进 29999ms 至 89999ms 仍等待
测试 L144 断言 90000ms 有界失败
根/插件 package.json 固定 SDK 0.2.0-rc.2
引擎存在技术预算耗尽路径（actRemain/modelCall/TECHNICAL_BUDGET_EXHAUSTED）
```

文件指纹（本轮只读核对，SHA-256）：

```text
adb041548949ab68a55e41c23a9608956b3d19726250d179244203795dea8e4e  packages/dsh-visual-workflow/src/node-provider-worker.mjs
34b5c279d41a7ba3319d10f874eb502f3387aa283f461b4f956b713d3b2c4ba1  scripts/test/node-provider-sdk-startup.test.mjs
f21dd99821b922f78fadca8bb75667724c0591c570eb773c1c13c89306bee120  scripts/test/fixtures/node-provider-sdk-cli.mjs
109ad1088154a38c2ca717373af83ff00d3b5d712604dfbfaf3785ba869362ae  scripts/node-isolation-launcher.mjs
66ea2a70eed8a25d1315520297701fcc322231e8bae21f742f1e3db396493f4c  package.json
071bc87ed6f84a402bd0b0cc64a0e8fa61ad1f738f3f367df7528e0895dc4c41  packages/dsh-visual-workflow/package.json
```

## 验收标准逐项对照（AC-01 至 AC-10）

| 编号 | 本轮对应位置 / 结果 | 证据 |
|---|---|---|
| AC-01 | 结论与分项均标注来源，区分「实际观察 / 源码可证 / 任务输入转述 / 未证实」 | 本报告「结论」「证据整理」；自测命令与指纹 |
| AC-02 | 明确写「根因未证实」；无根治/首启稳定/+30 秒因果收益断言；不推断首次模型执行 | 本报告「结论」「明确不成立的断言」 |
| AC-03 | 未提交最小修复（证据不足）；常量/版本/隔离/预算未改；无越界改动 | 本报告「最小修复判定」；`git status`/`git diff` 为空；静态断言 |
| AC-04 | 时间线、失败阶段、预算消耗、样本边界、待验证假设、所需后续证据齐全 | 本报告「证据整理」及假设表 |
| AC-05 | 复述原始事实并标注证据缺失；本轮无历史证据/预算写入，工作树 clean；原文件不可读无法字节级比对 | 本报告「时间线与样本边界」「自测结果」；`git status` |
| AC-06 | 用 `b31be10`（2026-12-27）、90 秒 L191、测试 L124-L144、根因未修；注明标题 60 秒为历史限制；原 11 项已完成、不再称阻挡 | 本报告「结论」「证据整理」；git 核对 |
| AC-07 | 列出 90 秒窗口 + 既有预算内自动重试的规避方案、残余风险、升级触发条件 | 本报告「规避方案、残余风险与升级条件」 |
| AC-08 | 无新增真实模型调用/真实探针/历史重跑；未改超时/重试/预算/隔离/并发 | 本报告「最小修复判定」「自测结果」；工作树 clean |
| AC-09 | 无代码改动，采用只读核对分支：记录测试当前内容/行号与语义；静态断言通过；运行时测试因缺依赖 NOT_RUN 并如实记录 | 本报告「最小修复判定」「自测结果」 |
| AC-10 | 待澄清项与缺失证据逐项记录，未自行补值或猜测 | 本报告「待澄清项与缺失证据」 |

## 待澄清项与缺失证据（AC-10）

| 缺口 | 本轮状态与影响 | 需要谁补 / 补在哪 |
|---|---|---|
| 「限时根因调查」的具体时限/截止条件未给出数值或判定方式 | 仍缺失；本轮以授权边界自约束（只读既有材料、无真实探针/模型调用），未自行定义数值时限；不影响本轮交付，但限制调查深度 | 需求提出方 / 编排方 → 任务说明或基线 |
| 是否允许新增或调整非真实模型、合成夹具测试 | 未澄清；本轮无修复，故未新增/调整测试，仅在报告中记录现有覆盖缺口 | 需求提出方 / 审查方 → 基线或实施任务说明 |
| 「证据充分 / 根因已证实」的判定门槛未定义 | 未澄清；本轮采用保守口径：不能定位到具体阶段/机制即写「根因未证实」 | 需求方 / 评估角色 → 基线或评估维度 |
| 上一版 `requirements-baseline.md`、验收报告、人工「变更需求」意见未提供 | 本轮已取得节点 1 的当前基线（`tmp-exec:1:36969720`）并按其执行；上一版基线/验收报告仍不可得，无法保留旧编号/变更来源 | 编排方 / 宿主 → 本节点只读输入 |
| 历史证据文件 `tasks/67/product-r6-sdk-budget-exhausted.json`、`workflow-delivery-11/tasks/81/product-snapshot-20261027T084311324340.json`、`product-r5-pre-restart-evidence.json` 未随只读输入提供 | 本轮尝试探查 `records/wfm-617-r9` 下这些路径：目录访问被 Seatbelt 拒绝（EPERM），直接路径不存在；无法回读原字段，报告相关数值仅按任务输入转述并标注 | 编排方 / 证据持有方 → 节点可读 records 路径或附件 |
| 原始详情备份 `/tmp/wm_pend/WFM-617.json` 可读性 | 读取返回 `EPERM: operation not permitted`；正文已由本节点任务输入提供，未影响本轮结论，但无法核对原始备份字段 | 宿主 / 编排方 → 可读副本或附件 |
| 隔离工作树缺少 `node_modules`，现有 SDK 启动测试无法运行 | 仅影响运行时回归执行；本轮无代码改动，静态语法与只读断言已完成；如后续要求运行测试，需提供依赖缓存或允许安装依赖 | 环境提供方 / 编排方 → 依赖环境 |

## 已知风险

- 根因未证实，90 秒只是缓解；后续若再次超出 90 秒并耗尽技术预算，仍可能进入 `WAITING_HUMAN / TECHNICAL_BUDGET_EXHAUSTED` 阻断合法路径。
- 原始历史证据 JSON 未随输入提供且 records 路径不可读，报告中的历史数字只能按任务输入转述，未经原始文件逐字段复核。
- 现有合成测试未覆盖 (60000ms, 90000ms] 成功路径与真实阶段耗时；本轮因授权/依赖原因未新增或运行。
- 隔离工作树缺依赖导致运行时测试 NOT_RUN；结论未依赖运行时测试通过。

## 建议审核重点

- 请重点核对「根因未证实」的结论与措辞是否满足 AC-02/AC-04：是否明确区分任务输入转述、源码可证与未验证假设，是否避免把 90 秒缓解/一次重试成功当作根治或因果收益。
- 请核对不提交最小修复的决定是否符合 AC-03/AC-08 的授权边界（证据不足时不改代码、不加测试、不放大任何参数）。
- 请核对缺失证据处理：原证据文件与 `/tmp/wm_pend/WFM-617.json` 不可读、records 目录 EPERM，报告是否如实标注而未以猜测补全。
- 请核对现状刷新：标题 60 秒非现行限制、当前 90 秒在 `L191`、原 11 项已于 2026-11-05 完成、不称当前仍被阻挡、根因未修。
- 请核对引用的提交与行号/指纹（`1fd7867`、`fa0269c`、`99d2a57`、`b31be10`；worker L191、测试 L124-L144）与本报告一致。
- 若验收方期望在本仓库新增调查文档或合成测试，请作为明确变更意见提出（本轮按节点 output 契约仅交付 `dev-report.md`，未改业务文件）。
