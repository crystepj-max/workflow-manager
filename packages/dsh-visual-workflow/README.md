# dsh-visual-workflow — 可视化工作流插件（编辑模块 Gold-Band 对齐版）

DSH 动态双半插件：在 Web 设置页提供「工作流」section——模板库 + 全局居中可视化编辑器 + 运行看板。编辑器参考 **Gold-Band 桌面端《工作流编辑器》模块**（`web/src/components/WorkflowEditor.tsx` + `workflowGraph.ts`）实现，功能、UI 结构、交互体验与其保持一致；基于本仓库历史会话中的 **pkg-19 双半包**（`.scratch/vwf-pkg19/`）改造而来。

## 文件

```
packages/dsh-visual-workflow/
├── src/
│   ├── host.js            # 宿主半：DSL 校验（Gold-Band 同构规则）+ 编译 + RPC + wf_run / wf_control / vwf_workspace / vwf_author / vwf_debug 工具 + 运行状态跟踪
│   └── client.js          # 客户端半：模板库 + 全局编辑层（画布/配置面板/校验弹窗/JSON tab）+ 运行看板
├── scripts/
│   ├── build-bundle.mjs   # src → dist + .src-stamp.json
│   └── check-dist-fresh.mjs
├── tests/
│   ├── host.test.mjs      # host 单测（双根加载/校验/编译/撞名/RPC/回退/异源）
│   ├── vwf-author.test.mjs # vwf_author 对话构建工具单测与集成测试（模板/角色/内置模型覆盖/Probe）
│   ├── client.smoke.mjs   # jsdom 冒烟
│   ├── static-bundle.test.mjs  # 无 harness 静态 Host / dist apply / 同源产物
│   ├── thin-loader.test.mjs    # T4 联合哈希薄加载器 / 篡改拒载 / dispose 负向闸门
│   └── dist-fresh.test.mjs     # dist 新鲜度 + dsh-tools 声明可移植/同源校验
├── verify.sh              # 本地质量闸门（build + 新鲜度 + 版本 + 包测试）
├── docs/EDITOR-MIGRATION.md
└── package.json           # SDK 与 dsh-tools 声明精确发行版本，安装后检查运行时实例一致性
```

## 开发模式：动态插件快速迭代

开发模式只用于版本内反馈。它使用独立的 `~/.dsh-workflow-dev`，不安装正式
`dsh-visual-workflow` 组合包，也不修改产品 `$DSH_HOME`、凭据或 Profile：

```bash
# 查看隔离状态、联合版本标识和同步指引
npm run dev:plugin

# 首次启动时由 DSH 默认模板初始化 web Profile；之后保持该进程长期运行
npm run dev:plugin -- start
```

开发 DSH 启动时使用系统分配的空闲端口，因此可以在产品 DSH 保持运行时并行启动；终端输出的实际地址用于打开开发会话。

如果当前 shell 显式设置的 `DSH_HOME` 不是开发 Home，入口会拒绝执行。需要自定义隔离路径时
使用 `VWF_DEV_DSH_HOME`；不得把它设为产品 Home。

每次修改后的同步单位固定为一个联合版本（来自 `dist/.src-stamp.json` 的 `jointHash`）：

```text
vwf-<jointHash>
├── host   dist/dynamic/host.js   → 校验并加载 dist/host-runtime.js
└── client dist/dynamic/client.js → 拉取并二次校验 dist/client-runtime.js
```

双端薄加载器内嵌 `jointHash` 与运行时 SHA-256，合计 ≤16KiB；`dist/client.js` 与
`dist/client-runtime.js` 同源同产物（生产与开发客户端 100% 一致）。
重新运行 `npm run dev:plugin` 会重建产物并给出当前联合版本标识。在开发 DSH 会话中：

1. 用 `cordis_define` 定义该版本，并在同一次 `code` 中同时提交双端薄加载器；
2. 用 `cordis_run` 把完整 Package 作为一次更新激活；
3. 用 `cordis_inspect_self` 核对当前 Package / Run 的版本标识；
4. 查看界面与宿主行为；下一次修改后重新运行 `npm run dev:plugin`，用新的联合版本重复以上步骤。

薄加载器在任一哈希失配、文件缺失或篡改时 fail-closed：host 不注册业务 RPC，client 不执行
未校验代码并显示红框错误卡片。禁止单独更新 client 或 host。Cordis update 会先停止旧 Run；
只提交一半会让另一半能力消失。结束开发时在同一会话中先用 `cordis_stop` 停止，再用
`cordis_undefine` 清理动态 Package。
开发 DSH 重启后动态插件自动消失是正常行为。v0.1.0 不实现文件监听或本地命令自动操控动态插件，
也不依赖 DSH 未公开接口。

## 产品模式：正式安装与发布验收

```bash
# 构建 bundle 产物（dist/host-entry.mjs + dist/client.js + dist/*-runtime.js + dist/.src-stamp.json）
# npm install / prepare 会自动重建；改 src 后必须再跑一次，否则 link 安装仍加载旧 dist
cd packages/dsh-visual-workflow && npm run build && npm run check:dist

# link 安装到 profile（路径用绝对路径；目标 profile 以实际为准）
dsh plugin --profile web add link:/Users/chris/workspace/workflow-manager/packages/dsh-visual-workflow

# 验证
dsh --profile web --dump-config | grep visual-workflow   # 可见 patch 层
# 重启 GUI 后：设置 → 工作流
```

- 包契约：`dsh.bundle.patch` → cordis.patch.yml（host 插件行）；`dsh.client` + `exports["./client"]` → dist/client.js（自包含经典脚本）
- `scripts/build-bundle.mjs` 把 src/ 的闭包体包装为上述两种形态——单一事实源仍是 src/
- 正式包只安装到产品 DSH；开发 Home 中检测到该包时，`dev:plugin` 会报冲突并中止。
- 动态开发态不是发布证据。准备发布时从仓库根执行 `npm run release:verify`，然后关闭开发 DSH、
  完整重启产品 DSH，确认正式 VWF 从真实安装路径加载，并完成真实工作流 E2E 和版本功能验收。
- 产品验收失败后必须退回开发模式修改 `src/`，重新执行完整发布流程；禁止修改 `dist/` 后继续验收。

正式或动态插件激活后，打开 DSH Web 设置页 → 「工作流」：

- **模板库**：正式内置（`.generated/<id>/`，builtin=true，结构只读；`templates/*.json` 当前 4 个蓝图）+ 用户模板（`~/.dsh/visual-workflow/templates/<id>.json`，builtin=false，可编辑/删除）；新建 / 编辑（打开全局居中的顶层编辑工作区）/ 删除（confirm 确认）/ 刷新。
- **编辑器**（全局编辑层内）：
  - 画布：初始/重置时纵横居中并尽量容纳全局，空白区域支持上下左右拖动；自动分层布局（success 主链 LR，节点保持安全间距，跨节点/回退边走上方外围车道并避让无关节点）、点选节点/边、从节点右把手拖出连线到目标节点建边、右键画布「添加结束节点」、滚轮缩放（指针锚定）+ 缩放控件（画布内带横向/纵向滚动条）、入口徽标、$end 虚线终点、流动虚线边 + 成功/失败标签（成功蓝色、失败红色、选中主文字色加粗；when 条件悬停可见，工具栏为文档流内一行、不遮挡入口节点）。
  - 配置面板：工作流控制（打回上限）、节点表单（ID/显示名/角色/Agent/模型/目标/结果判定三态/JSON 输出约束/成功表达式）、边表单（类型/目标/when/删除）；模型/名称带必填红星。
  - 保存：校验失败弹窗列问题 → 关闭后逐字段标红 + 画布红圈 + 定位首个问题；通过则落盘——撞名拒绝（`currentId` 一致=更新当前模板；ID 变更时「保存」禁用、仅「另存为」），落盘后同步编译 `~/.dsh/skills/<id>/` 三件套（save 即闭环）。
  - 画布 / JSON 双 tab 实时互同步；变更后防抖实时校验状态行。
- **运行看板**：输入 runId 自动轮询 `vwf.state`，画布染色 + Agent 表 + 日志（保留 pkg-19 能力）。

### 在会话中查看工作流进度

- 从会话发起工作流后，主会话正文和输入框保持原样。打开原生会话面板中的「工作流进度」，可查看这个会话发起的各次运行、模板中的节点顺序和最新状态，不需要离开会话打开运行看板。
- 宿主核验有原生节点会话时，点击节点下的「打开会话」进入；可用宿主会话头部导航返回，或重新打开节点侧栏后点「返回主会话」。完整功能开发的隔离模型节点不注册为宿主会话，点击「只读记录」能查看状态和可用摘要，不能继续与该节点对话。尚未启动、纯控制节点或没有可用记录的节点不会显示会话入口。
- 需要宿主提供原生会话面板；历史记录没有发起会话标识时不会猜测归属。执行记录沿用运行看板的分段保留期限；分段清理后仍可显示逻辑运行保留的节点状态，但旧执行记录可能不可用。动态开发通道不显示原始摘要内容。

## 运行方式

**正式起跑通道（LOC-015）：插件工具 `wf_run`。** 给 `templateId` + `taskId` 即可，插件自行编译
并交给引擎，不需要传递脚本全文；由插件自身发起，本次运行即同一条 Logical Run（执行分段 /
任务归属 / 完成类型齐全，看板可续跑、暂停、指导）。

`wf_run` 为条件注册：宿主 `agents` 可用时注册，`workflowEngine` 推迟到调用阶段解析。工具可见不代表引擎可用；例如已移除内置工作流引擎的 DSH 版本无法通过本插件启动这条执行链路。引擎解析失败时会在创建运行前报错，不要用其他工具执行编译脚本来绕过模型节点的隔离。

## 在原运行中提交决定或受阻恢复

- `WAITING_HUMAN` 决策卡选择当前决策包中的选项，可附理由；提交经 `vwf.run.control` 的 `decision` 动作继续同一 Logical Run，追加执行段。
- `BLOCKED` 恢复卡由宿主 `vwf.logicalRuns.get` 返回的 `record.recovery` 权威计划驱动，以 `recover` 动作恢复同一 Logical Run：
  - 模型类受阻（`PROBE_FAILED` / `MODEL_UNAVAILABLE`）必须修改服务商 / 模型后执行原运行的 Probe → Resume（生成新快照修订，原版本保留）；探针失败展示真实错误，不显示已恢复。
  - 非模型可恢复受阻（如 `BUSINESS_BLOCKED`、`AUTO_REWORK_EXHAUSTED`、`GATE_*`、`EVALUATION_BASELINE_*`、`ARTIFACT_MANIFEST_INCOMPLETE`、`COMPLETION_MISSING`、`PREFLIGHT_BLOCKED`、`PREFLIGHT_GATE_FAILED`）在外部阻塞解除后可直接提交恢复（不发送空 `model_overrides`，自动沿权威入口与上游结果继续），也支持可选附带模型修改。
  - 不可直接恢复态（如 `NEEDS_REDEFINE`、`EVALUATION_BASELINE_RESUME_LOST` 或缺少可核验入口节点）不渲染提交按钮与模型表单，直接展示宿主阻塞原因；未收到宿主权威 `record.recovery` 计划（加载中、查询失败或字段缺失）时保持只读，不按原因码猜测恢复态。
  - 首次探针失败或启动前机械资格门禁受阻且尚无执行段的运行也显示为未开始的受阻记录（与 `isolation_guarantee=unavailable` 互斥）。
- 提交期间锁定按钮；宿主确认新段启动后显示续跑中。上一段的证据与门禁后处理尚未收束时拒绝提前提交；状态、快照或决策已变化时拒绝旧提交，刷新后可重新选择；启动前通道失败保留等待现场并允许用户重试，不消费决定、不补造执行段或证明。
- UI 来源和真实执行会话归属分别留在控制事件、决定及执行段。执行会话来自新运行冻结时的真实宿主 Agent；浏览器不能指定其他 Agent。宿主公开 `agents.get` / `withInitiator` 仅复用该精确 live Agent 的执行上下文。
- 旧记录没有冻结执行会话归属时，或原会话未加载时，界面明确拒绝续跑；可在原会话恢复，或加载原会话后由用户重试。不会猜测归属、重写旧记录或派生新运行。暂停卡的原有恢复说明保持其既有范围。

## RPC 面（host 半）

| RPC | 说明 |
|---|---|
| `vwf.workflows.list / save / remove` | 模板库 CRUD：双根加载（内置 `.generated/` 只读 + 用户 `~/.dsh/visual-workflow/templates/` 可写）；save 撞名拒绝 + 同步编译 skill（save 即闭环）；remove 仅用户 + 同步删 skill。内置模板不经 save，其技能包由 `npm run install:builtin-skills` 单独安装到 `~/.dsh/skills/<id>/` |
| `vwf.workflows.modelOverride.get / save / clear` | 官方内置模板模型覆盖读取、保存（仅限正式内置模板且拒绝空覆盖）与清除恢复默认 |
| `vwf.validate` | 统一校验管道（T-IMP-13）：sanitize → 逆投影蓝图 → 校验内核 validateBlueprint（含业务规则层与 requireModels），返回 `{ok, errors, fieldErrors, sanitized, warnings}`（fieldErrors 键形如 `node:<id>:<field>` / `edge:<i>:<field>` / `control:<field>`） |
| `vwf.probe` | 实时模型连通性探针：先静态校验（失败短路 `stage: "static"`），通过后对去重 `provider/model` 发起最小真实探测（支持 `force` 跳过短时缓存） |
| `vwf.script` | 统一编译器管道（T-IMP-12）：DSL → `scripts/generate.mjs compileBlueprint` 译文（CLI 兜底），返回脚本全文、meta 与 engineAvailable。`vwf.compile` 已随统一编译器删除 |
| `vwf.run.control` | 原 Run 控制：pause / interrupt / guidance 保持原语义；decision / recover 接收 logical_run_id、当前 run_id 与 snapshot_revision，决定额外携 decision_id / user_choice / reason，恢复按 `record.recovery` 规则携 `model_overrides`（模型类受阻必填，非模型可恢复受阻可选）。来源由宿主确定 |
| `vwf.state` | 运行状态（runId → status/phase/agents/logs） |
| `vwf.models` | 对接 DSH 宿主 `llm` 服务的 provider/model 列表（编辑器的 Agent/模型下拉数据源） |
| `vwf.outcomePresets.list` | 内置业务结果预设（Outcome Presets）清单 |
| `vwf.roles / roles.get / roles.usage / roles.validate` | 角色库（issue-58/81）：内置 12 角色（清单事实源 `dsh/roles/builtin-roles.json`）+ 自定义（工作区 `dsh/roles/*.md`）；T6 起打包角色包回退已退役；决策内核 `scripts/role-library.cjs`（名称规则/来源优先级/摘要/引用统计/CRUD 裁决），`vwf.roles.validate` 为客户端权威名称校验；core 不可用时降级为内置只读清单 |
| `vwf.roles.create / update / remove` | 自定义角色生命周期：内核裁决（内置只读、重命名零引用、引用阻止删除）→ Host 适配器执行（写盘/重命名回滚/删除） |

配套 AI 工具 `vwf_author`（在 `agents` 可用时随宿主一起注册）直接复用上述 17 个权威 RPC，与 `dsh/skills/workflow-authoring/` 共同构成对话式工作流与角色构建闭环。

## 测试

```bash
cd packages/dsh-visual-workflow
npm install --cache <本地缓存目录>   # prepare 会重建 dist
npm test                              # host + client 冒烟 + 静态 bundle + dist 新鲜度
bash verify.sh                        # Gate1–4：版本对齐 + 构建 + 新鲜度 + 包测试
```

## 版本策略（SDK 与 tools 运行时）

- 当前 SDK、`dsh` 与 `dsh-tools` 使用同一发行版 `0.2.0-rc.2`。私有仓库根显式固定 `dsh-llm@0.2.0-rc.2`，用于规范当前工作区的 SDK 依赖图；没有升级外部 SDK。
- `dsh-llm-account-auth` 独立包继续声明 `^0.1.1-rc.2 || 0.2.0-rc.2`，分别使用公开的 `CallId` / `ToolCallId` 入口，保留旧宿主兼容。私有工作区的当前运行时固定不改变它独立安装到旧宿主的支持范围。
- 当前 tools 的调度器 Symbol 属于模块实例。SDK 安装、`agent-loop` 与结构化插件必须解析到同一 tools realpath 并共享该 Symbol；只核对版本号不足以判断安装有效。

在仓库根使用 Node.js 24 安装并检查实际解析身份：

```bash
npm install
node --test --test-name-pattern="SDK agent-loop" scripts/test/node-provider-worker.test.mjs
```

旧安装中，精确依赖固定和普通 `npm install` 仍可能保留合法但分裂的旧 peer 图；`npm install --prefer-dedupe` 也不保证迁移。检查报告多个 tools 路径或调度器身份不一致时，在本仓库执行一次正规去重，再回读实际身份：

```bash
npm dedupe --ignore-scripts
node --test --test-name-pattern="SDK agent-loop" scripts/test/node-provider-worker.test.mjs
npm run build --workspace dsh-visual-workflow
npm run check:dist --workspace dsh-visual-workflow
```

去重是本仓库旧安装的受控迁移步骤；未添加自动 `postinstall`。检查通过只证明本次安装图一致。正式产品仍需按上文重建、真实安装路径加载、完整重启和工作流验收。运行时根目录收集同时支持完全提升安装：没有子包本地 `node_modules` 时只收集实际存在的精确包目录。

改 `src/` 后仍须重新构建；`check:dist` / 包测试会拒绝过期产物。

## 与 pkg-19 的主要差异

- 校验规则全面升级为 Gold-Band《工作流编辑器》保存校验的同构集（入口拓扑唯一性 / $end 必须 / 悬空与不可达 / 保留 id / 成功表达式路径必须落在 output.schema 内 / failure 唯一 / 多 success 全带 when / success 环检测），并新增 `fieldErrors` 供面板逐字段标红。
- 编辑器从「表单式 + 点击连线」重构为 Gold-Band 的「画布 + 右侧配置面板」形态：把手拖拽连线、右键菜单、边/节点双配置面板、结果判定三态、schema 2s 防抖 + 美化、保存校验弹窗 + 定位、画布/JSON 双 tab。
- 宿主形态：模板库列表 + 全局居中的顶层 `<dialog>` 编辑工作区（不再依附设置页或皮肤布局）。
- 保留：`wf_run` 工具、编译产物、运行看板、`vwf.models`（DSH llm 服务对接）。

## 已知限制与后续（P2 依赖项）

- 持久化已落地（用户模板 `~/.dsh/visual-workflow/templates/` + skill 同步 `~/.dsh/skills/`），不再依赖 P2 的 storageDomain 方案（specs/vwf-p2 D3）。
- 插件 DSL 无 `$new-round` / `session` / `max_attempts` 概念，右击菜单仅「添加结束节点」（详见迁移报告）。
- 动态包无法 `import` 宿主 ui-primitives（运行时会话约束），编辑器使用 DSH shell 的 CSS 变量体系（`--dsw-alias-*`）实现原生观感。
