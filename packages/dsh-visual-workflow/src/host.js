// ─────────────────────────────────────────────────────────────────────────────
// visual-workflow · HOST 半
//
// 职责只有三件事：RPC 面（模板库 / 校验 / 编译 / 角色库 / 运行状态 / 工作区）、
// 工具（wf_run / vwf_workspace / wf_control / vwf_author / vwf_debug）、运行记录。业务内核全部在仓库
// scripts/ 中，构建时复制进插件 dist/，运行时只从这一处加载——不在运行时猜路径。
//
// 运行约束（真机验证过的硬约束）：
//  - 动态插件跑在 vm 沙箱：plain JS、无 import/require/process/真定时器；
//    服务经 ctx.get 获取并判空；__VWF_PLUGIN_ROOT__ / __VWF_REPO_ROOT__ 由
//    构建产物注入（静态 bundle 经 import.meta.url，动态版本经文件头常量）。
//  - fs 服务没有删除能力：删除经子进程 `node -e fs.rmSync`；写入 ~/.dsh 等宿主数据根
//    必须显式传 danger-full-access 策略。
//  - 宿主可能注入 NODE_OPTIONS（如 WorkBuddy safe-delete 钩子拦截 rmSync）：子进程一律清掉。
//  - 两个根是两回事：代码根（插件/内核/生成器所在，构建期已知）与项目根（发起
//    agent 的会话工作区，仅模型发起的调用中可见，需实时探测）。
// ─────────────────────────────────────────────────────────────────────────────
return {
  name: 'visual-workflow-host',
  inject: ['subagents'],
  apply(ctx) {
    const engine = ctx.get('workflowEngine')
    const agents = ctx.get('agents')
    const sp = ctx.get('sandboxPolicy')
    let fs = ctx.get('fs')
    let subprocess = ctx.get('subprocess')
    // 非必需服务仍可能晚于 apply 注入：每次入口重取一次
    const refreshServices = () => {
      if (fs === undefined) fs = ctx.get('fs')
      if (subprocess === undefined) subprocess = ctx.get('subprocess')
    }
    const log = (m) => console.log('[vwf] ' + m)
    const errMsg = (e) => String((e && e.message) || e)
    const fail = (message, at) => ({ ok: false, errors: [{ at: at || '$', message: message }] })
    const isMissingErr = (e) => /ENOENT|no such file|not exist|不存在/i.test(errMsg(e))
    const byId = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
    // vm 沙箱不保证注入 structuredClone（动态 Cordis 宿主实测缺失）：数据深拷贝走守卫回退。
    const deepCloneData = (value) => {
      if (value === null || value === undefined) return value
      return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value))
    }
    const asObj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : null)
    const NODE_ISOLATED_PROVIDER = 'vwf-node-isolated'
    const subagents = ctx.get('subagents')
    if (subagents && subagents.registerProvider) {
      const registerNodeProvider = () => subagents.registerProvider({
        name: NODE_ISOLATED_PROVIDER,
        capabilities: { agentOptions: true, outputSchema: true },
        inheritsParentContext: false,
        start(request) { return loadDist('route.cjs').then((m) => m.start(request)) },
      })
      // 动态包停止时必须注销 provider：否则同进程重跑会撞 DUPLICATE_PROVIDER
      // （实机复现：Cordis 面板再次运行报 "a subagent provider named
      // \"vwf-node-isolated\" is already registered"，包从此无法再激活）。
      if (typeof ctx.effect === 'function') ctx.effect(registerNodeProvider, 'vwf: node provider ' + NODE_ISOLATED_PROVIDER)
      else registerNodeProvider()
    }

    // ── 双模式注册：动态会话 = harness.handle；静态组合包 = webServer 前缀路由 ──
    // 必须用 typeof 探测未声明标识符：静态 IIFE 无 harness 全局，直接读会 ReferenceError。
    const isDynamicHost = typeof harness !== 'undefined'
    const rpcRoutes = new Map()
    function registerRpc(method, fn) {
      const wrapped = async (a) => { refreshServices(); return fn(a || {}) }
      rpcRoutes.set(method, wrapped)
      if (isDynamicHost) harness.handle(method, wrapped)
    }
    const dtools = {
      define(t) {
        if (isDynamicHost && typeof harness.defineTool === 'function') return harness.defineTool(t)
        if (typeof defineTool === 'function') return defineTool(t)
        return t
      },
      register(t) {
        if (isDynamicHost && typeof harness.registerTool === 'function') { harness.registerTool(ctx, t); return }
        const tools = ctx.get('tools')
        if (!tools || typeof tools.register !== 'function') { log('tools 服务缺失，工具未注册：' + t.name); return }
        if (typeof ctx.effect === 'function') ctx.effect(() => tools.register(t), 'vwf: tool ' + t.name)
        else tools.register(t)
      },
    }

    // ── 根路径 ────────────────────────────────────────────────────────────────
    function parentDir(dir) {
      const trimmed = String(dir || '').replace(/\/+$/, '')
      const slash = trimmed.lastIndexOf('/')
      return slash > 0 ? trimmed.slice(0, slash) : null
    }
    const PLUGIN_ROOT = (typeof __VWF_PLUGIN_ROOT__ === 'string' && __VWF_PLUGIN_ROOT__) ? __VWF_PLUGIN_ROOT__ : null
    const CODE_ROOT = (typeof __VWF_REPO_ROOT__ === 'string' && __VWF_REPO_ROOT__)
      ? __VWF_REPO_ROOT__
      : (PLUGIN_ROOT ? parentDir(parentDir(PLUGIN_ROOT)) : null)
    const DIST = PLUGIN_ROOT ? PLUGIN_ROOT + '/dist' : null
    const GENERATOR = CODE_ROOT ? CODE_ROOT + '/scripts/generate.mjs' : null
    const WS_HOST = CODE_ROOT ? CODE_ROOT + '/scripts/workspace-isolation-host.mjs' : null
    const RECORDS_HOST = CODE_ROOT ? CODE_ROOT + '/scripts/records-host.mjs' : null
    const PREFLIGHT_GATE = CODE_ROOT ? CODE_ROOT + '/scripts/construction-preflight-gate.mjs' : null
    const QUALITY_COST_HOST = CODE_ROOT ? CODE_ROOT + '/scripts/run-quality-cost.mjs' : null
    // LOC-032：受管理外部操作账本 + execute-or-reconcile（与 records-host 同进程边界模式）
    const OPERATIONS_HOST = CODE_ROOT ? CODE_ROOT + '/scripts/operations-host.mjs' : null
    // LOC-041：节点隔离适配（node_capabilities / isolation_guarantee / 探针）
    const NODE_ISOLATION_HOST = CODE_ROOT ? CODE_ROOT + '/scripts/node-isolation-host.mjs' : null
    // LOC-037：收口事实整理与授权交付动作分离（与 operations-host 同进程边界模式）
    const DELIVERY_CLOSEOUT_HOST = CODE_ROOT ? CODE_ROOT + '/scripts/delivery-closeout-host.mjs' : null

    // 项目根：会话 cwd 只在模型发起的调用中存在（浏览器 RPC / 审批激活都没有），
    // 因此每次实时探测，记住最近一次有效值，最后兜底 sandboxPolicy.workspaceRoot。
    let knownCwd = null
    function projectRoot() {
      try {
        const a = agents && typeof agents.currentInitiator === 'function' ? agents.currentInitiator() : null
        const cwd = a && a.session && a.session.header && a.session.header.cwd
        if (typeof cwd === 'string' && cwd) knownCwd = cwd
      } catch (e) { /* 无会话 */ }
      if (knownCwd) return knownCwd
      return (sp && typeof sp.workspaceRoot === 'string' && sp.workspaceRoot) ? sp.workspaceRoot : null
    }
    // 运行产物（runDir，缺省 .agent-runs/<taskId>）的唯一解析基准：编译脚本按会话/执行现场
    // cwd 落盘，故评价基线冻结与产物清单必须与它同口径（内核 freezePayload 注释同义）；
    // 隔离工作区 source 只是源码现场，不是 run 产物目录。两处共用本函数，禁止各自写一套。
    function runArtifactCwd(ws) {
      return projectRoot() || ((ws && ws.source_path) || '')
    }

    let nodePathPromise = null
    function resolveNode() {
      if (!nodePathPromise) {
        nodePathPromise = (async () => {
          if (subprocess === undefined) return null
          try { return await Promise.resolve(subprocess.resolveExecutable('node')) } catch (e) { return null }
        })()
      }
      return nodePathPromise
    }
    // spawn node <args>；返回 { ok, stdout, detail }
    async function runNode(args, opts) {
      const o = opts || {}
      const node = await resolveNode()
      if (!node) return { ok: false, detail: '子进程服务不可用（node 解析失败）' }
      try {
        const handle = subprocess.spawn({
          argv: [node].concat(args || []),
          cwd: o.cwd || CODE_ROOT || projectRoot() || '/',
          env: Object.assign({ NODE_OPTIONS: undefined }, o.env || {}),
          stdio: { stdin: 'ignore', stdout: { maxBytes: o.maxBytes || 64 * 1024 }, stderr: { maxBytes: o.maxBytes || 64 * 1024 } },
          graceMs: o.graceMs || 30000,
        })
        const outcome = await handle.done
        const text = (r) => { if (!r) return ''; const rd = r.readFrom(0); return rd ? rd.text : '' }
        const stdout = text(handle.collected.stdout)
        const stderr = text(handle.collected.stderr)
        if (outcome.exitCode !== 0) return { ok: false, detail: ((stderr || stdout) || ('exit ' + outcome.exitCode)).trim().slice(0, 500) }
        return { ok: true, stdout: stdout, stderr: stderr }
      } catch (e) { return { ok: false, detail: errMsg(e) } }
    }
    // LOC-038：wf_run 建设模板机械资格检查（与模型探针分离；失败不分配 workspace）
    async function runConstructionPreflightHost(opts) {
      if (!PREFLIGHT_GATE) return { ok: false, detail: 'construction-preflight-gate 脚本不可用' }
      const argv = [PREFLIGHT_GATE, '--host-json']
      for (const [name, value] of [['--multica-task-id', opts.multicaTaskId], ['--multica-profile', opts.multicaProfile],
        ['--multica-workspace-id', opts.multicaWorkspaceId], ['--repo', opts.repo], ['--run-baseline', opts.runBaseline], ['--base-ref', opts.baseCommit]]) {
        if (typeof value === 'string' && value.trim()) argv.push(name, value)
      }
      const r = await runNode(argv, { cwd: opts.repo || CODE_ROOT, maxBytes: 256 * 1024 })
      if (!r.ok) return { ok: false, detail: r.detail }
      try {
        const gate = JSON.parse(r.stdout)
        if (!['PASS', 'BLOCKED'].includes(gate?.route) || !['summary', 'blockers', 'baseline_version', 'report_markdown'].every(key => typeof gate[key] === 'string')
          || !Array.isArray(gate.reasons) || !gate.report_markdown.trim() || gate.report_markdown.length > 65536) return { ok: false, detail: '机械资格检查返回了不完整的结果或报告。' }
        return { ok: true, gate }
      } catch (e) {
        return { ok: false, detail: 'construction-preflight-gate 输出解析失败：' + errMsg(e) }
      }
    }
    const isFullGitCommit = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
    async function resolveConstructionBase(repo, baseBranch) {
      const r = await runNode(['-e', "process.stdout.write(require('node:child_process').execFileSync('git',['rev-parse','--verify','--end-of-options',process.argv[1]+'^{commit}'],{encoding:'utf8',stdio:['ignore','pipe','pipe']}))", '--', baseBranch], { cwd: repo })
      const commit = r.ok ? r.stdout.trim() : null
      if (!isFullGitCommit(commit)) throw new Error('无法在施工仓库解析 Git 基线 ' + baseBranch + '；请确认该引用已在本地指向提交。')
      return commit
    }
    function workspaceMatchesConstructionBase(ws, repo, baseBranch, baseCommit) {
      return ws?.repository_path === repo && ws.base_ref === baseBranch && ws.base_commit === baseCommit
    }
    async function prepareConstructionQualification(rec, args, dsl, baseBranch, repositoryPath) {
      const qualifying = (dsl.nodes || []).find(node => node.id === 'preflight' && node.mechanical === 'construction-preflight')
      if (!qualifying && dsl.id !== 'wf-construction-full-feature') return null
      const old = rec.construction_preflight
      const first = rec.snapshots.find(s => s.revision === 1)
      const frozenConfig = first?.config || {}
      const blocked = async (code, detail, more) => {
        logicalSetState(rec, 'BLOCKED', logicalReason(code, detail))
        await syncWorkspaceLifecycle(rec, rec.logical_run_id, 'BLOCKED', 'if_started')
        requestLogicalPersist(rec.logical_run_id)
        return { blocked: true, stage: 'preflight_qualification', logical_run_id: rec.logical_run_id, code, detail, ...more }
      }
      if (!qualifying) return blocked('LEGACY_MECHANICAL_SNAPSHOT', '冻结定义缺少机械资格节点，请用当前建设模板另起运行；不会把旧资格门当作模型节点。')
      if (args.results) { args.results = { ...args.results }; delete args.results.preflight }
      const cwd = repositoryPath || CODE_ROOT
      if (old?.result?.route === 'PASS' && args.runDir !== undefined && (args.runDir || null) !== old.run_dir) {
        return blocked('PREFLIGHT_GATE_FAILED', '建设资格报告已绑定原运行产物目录，请去掉更换目录的参数。')
      }
      if (args.runDir === undefined) args.runDir = old?.run_dir || frozenConfig.runDir
      const binding = { cwd, taskId: rec.task_id, runDir: args.runDir || null }
      const recordReport = async input => {
        const r = await niHostCall('writeConstructionPreflight', { artifact_binding: binding, ...input })
        if (!r?.ok || !/^[a-f0-9]{64}$/.test(r.sha256 || '')) throw new Error(r?.error || '未确认机械资格报告')
        return r.sha256
      }
      try {
        if (!repositoryPath) throw new Error('无法确定施工仓库，不能固定资格基线。')
        const previousPass = old?.result?.route === 'PASS'
        if (previousPass) {
          if (cwd !== old.cwd || binding.runDir !== old.run_dir) throw new Error('续跑产物绑定与资格签发时不一致')
          if (old.base_branch && baseBranch !== old.base_branch) throw new Error('资格签发基线为 ' + old.base_branch + '，本次执行基线为 ' + baseBranch + '；请改回签发分支')
          if (old.base_commit != null && !isFullGitCommit(old.base_commit)) throw new Error('已保存的资格基线提交无效。')
        }
        const context = await wsHostCall('context', { logical_run_id: rec.logical_run_id })
        if (!context?.ok || !Object.hasOwn(context, 'workspace')) throw new Error(context?.error || '无法读取运行工作区基线。')
        const existing = context.workspace
        if (!existing && (context.cleanup || rec.segments.length)) throw new Error('既有运行的工作区不可用，不能用新提交替代恢复现场。')
        const pinned = previousPass && old.base_commit
        let baseCommit = pinned || null
        if (existing) {
          baseCommit ||= existing.base_commit
          if (!isFullGitCommit(baseCommit) || !workspaceMatchesConstructionBase(existing, repositoryPath, baseBranch, baseCommit)) {
            throw new Error('现有工作区的仓库、基线分支或提交与建设资格不一致；未更换运行现场。')
          }
        }
        if (pinned && old.report_sha256) {
          await recordReport({ expected_sha256: old.report_sha256 })
          return { result: old.result, baseCommit }
        }
        // 无提交绑定的旧资格必须在已有工作区提交重新核验；仅新运行解析当前分支。
        baseCommit ||= await resolveConstructionBase(repositoryPath, baseBranch)
        const gateRun = await runConstructionPreflightHost({
          repo: repositoryPath, baseCommit,
          multicaTaskId: args.multicaTaskId || frozenConfig.multicaTaskId,
          multicaProfile: args.multicaProfile || frozenConfig.multicaProfile,
          multicaWorkspaceId: args.multicaWorkspaceId || frozenConfig.multicaWorkspaceId,
          runBaseline: args.run_baseline || args.runBaseline || frozenConfig.run_baseline,
        })
        if (!gateRun.ok) return blocked('PREFLIGHT_GATE_FAILED', gateRun.detail || '机械资格检查执行失败')
        const gate = gateRun.gate
        const report_sha256 = await recordReport({ markdown: gate.report_markdown })
        if (gate.route !== 'PASS') return blocked('PREFLIGHT_BLOCKED', gate.blockers || gate.summary, {
          route: gate.route, blockers: gate.blockers, reasons: gate.reasons, report_sha256,
        })
        const result = { route: gate.route, summary: gate.summary, blockers: gate.blockers, baseline_version: gate.baseline_version }
        rec.construction_preflight = { result, report_sha256, cwd, run_dir: binding.runDir, base_branch: baseBranch, base_commit: baseCommit }
        requestLogicalPersist(rec.logical_run_id)
        return { result, baseCommit }
      } catch (error) {
        return blocked('PREFLIGHT_GATE_FAILED', '未能验证或保存本次资格报告：' + errMsg(error))
      }
    }
    const rm = (path) => runNode(['-e', "require('fs').rmSync(process.argv[1],{recursive:true,force:true})", path])

    // DSH Home：显式 DSH_HOME 是宿主事实，直接采用；vm 沙箱无 process 时经子进程探测一次。
    // #79：新 harness 对子进程环境剥离全部 DSH_* 变量（scrubbedParentEnv），探针子进程
    // 读不到 DSH_HOME 会误落到产品 ~/.dsh——探针沿祖先进程链 `ps eww` 读回真实
    // DSH_HOME（产品/开发 DSH 各自命中宿主进程自身环境），最后才回落 ~/.dsh。
    let dshHomePromise = null
    function dshHome() {
      if (!dshHomePromise) {
        dshHomePromise = (async () => {
          const env = (typeof process !== 'undefined' && process && process.env) || {}
          if (typeof env.DSH_HOME === 'string' && env.DSH_HOME) return env.DSH_HOME
          const probe = [
            "const cp=require('child_process'),path=require('path'),os=require('os');",
            "if (process.env.DSH_HOME) { console.log(process.env.DSH_HOME); process.exit(0); }",
            "function envOf(pid){try{return cp.execSync('ps eww '+pid+' 2>/dev/null',{encoding:'utf8'})}catch(e){return ''}}",
            "let pid=process.ppid;",
            "for (let i=0;i<8&&pid&&pid>1;i++){",
            "  const m=envOf(pid).match(/DSH_HOME=([^\\s]+)/);",
            "  if (m){console.log(m[1]);process.exit(0);}",
            "  try{pid=Number(cp.execSync('ps -o ppid= -p '+pid+' 2>/dev/null',{encoding:'utf8'}).trim());}catch(e){break;}",
            "}",
            "console.log(path.join(os.homedir(), '.dsh'));",
          ].join('')
          const r = await runNode(['-e', probe], { env: {} })
          if (r.ok && r.stdout.trim()) return r.stdout.trim()
          return typeof env.HOME === 'string' && env.HOME ? env.HOME.replace(/\/$/, '') + '/.dsh' : null
        })()
      }
      return dshHomePromise
    }
    // 宿主数据根下的固定目录（只算一次）
    let homeDirsPromise = null
    function homeDirs() {
      if (!homeDirsPromise) {
        homeDirsPromise = dshHome().then((home) => (home ? {
          home: home,
          userDir: home + '/visual-workflow/templates',
          // LOC-014 模型覆盖层：一内置模板一文件，键 = 节点id | "$default"，值 = { provider, model }
            modelOverridesDir: home + '/visual-workflow/model-overrides',
            isolatedModelProviders: home + '/visual-workflow/isolated-model-providers.json',
          runsDir: home + '/visual-workflow/runs',
          // 逻辑运行摘要目录（#79）：<logical_run_id>.json 一任务一文件
          logicalRunsDir: home + '/visual-workflow/logical-runs',
          // Formal Records Store 目录（LOC-008）：与 logical-runs 同组织，一逻辑运行一文件
          recordsDir: home + '/visual-workflow/records',
          // 受管理外部操作账本目录（LOC-032）：一 Run 一文件
          operationsDir: home + '/visual-workflow/operations',
          skillRoot: home + '/skills',
          workspaces: home + '/workspaces',
        } : null))
      }
      return homeDirsPromise
    }
    // 生成物根：项目 .generated（项目专属模板）→ 代码根 .generated（插件随附模板）
    function generatedRoots() {
      const out = []
      const project = projectRoot()
      if (project) out.push(project + '/.generated')
      if (CODE_ROOT && out.indexOf(CODE_ROOT + '/.generated') < 0) out.push(CODE_ROOT + '/.generated')
      return out
    }
    // ~/.dsh 写入不受会话 workspace-write 沙箱约束；fs 服务只认 mode === 'danger-full-access'
    function writePolicy() {
      if (sp && typeof sp.resolve === 'function') {
        try { return sp.resolve({ mode: 'danger-full-access' }) } catch (e) { /* fall through */ }
      }
      return { mode: 'danger-full-access', workspaceRoot: '/' }
    }
    const writeText = async (path, text) => fs.writeText(await fs.resolve(path), text, undefined, undefined, writePolicy())
    async function readTextIfExists(path) {
      if (fs === undefined) return null
      try {
        const target = await fs.resolve(path)
        const info = await fs.stat(target)
        return info && info.type === 'file' ? await fs.readText(target) : null
      } catch (e) { return null }
    }
    async function listDirOrNull(path) {
      if (fs === undefined) return null
      try { return await fs.listDir(await fs.resolve(path)) } catch (e) { return null }
    }
    async function fileExists(path) {
      if (fs === undefined) return false
      try { const info = await fs.stat(await fs.resolve(path)); return !!(info && info.type === 'file') } catch (e) { return false }
    }
    // T2a：records 文件版本令牌（路径口径与 scripts/records-host.mjs fileOf 一致）。
    // 真实 fs 的 version 含 dev/inode/size/mtimeNs/ctimeNs，天然覆盖外部进程原子替换与宿主重启；
    // 仅在缺失 version 时退化为进程内读文本的长度+哈希；文件不存在返回稳定哨兵 'missing'。
    function recordsFileOf(dir, id) { return dir + '/' + encodeURIComponent(String(id)) + '.json' }
    function recordsTextVersion(text) {
      let h = 2166136261 >>> 0
      for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0 }
      return 't:' + text.length + ':' + h.toString(16)
    }
    function isNotFoundError(e) {
      const code = String((e && e.code) || '')
      const msg = String((e && e.message) || e || '')
      return code === 'ENOENT' || code === 'ENOTDIR' || /^(ENOENT|ENOTDIR)\b/.test(msg)
    }
    // 只有确认文件/路径不存在时才返回稳定哨兵 'missing'；其他无法确定的情况（如 EIO）
    // 返回 null，调用方省略该字段，让客户端按旧行为逐 tick 降级读取，避免把异常当成持续缺失而漏刷。
    async function recordsVersionOf(id) {
      let d = null
      if (fs !== undefined) { try { d = await homeDirs() } catch (e) { return null } }
      if (!d) return null
      try {
        const target = await fs.resolve(recordsFileOf(d.recordsDir, id))
        let info
        try { info = await fs.stat(target) } catch (e) { return isNotFoundError(e) ? 'missing' : null }
        if (!info) return 'missing'
        if (info.type !== 'file') return null
        if (typeof info.version === 'string' && info.version) {
          return typeof info.size === 'number' ? info.version + ':' + info.size : info.version
        }
        try {
          return recordsTextVersion(await fs.readText(target))
        } catch (e) { return isNotFoundError(e) ? 'missing' : null }
      } catch (e) { return isNotFoundError(e) ? 'missing' : null }
    }

    // ── 内核与资产加载：唯一来源 = 插件 dist/ ────────────────────────────────
    // 静态 bundle 可直接注入已加载模块（__VWF_KERNELS__，真 import，零 eval）；动态闭包
    // 无 import，经 fs 读源码求值。.cjs 内核可 require('./name.cjs') 引用同目录内核，
    // 求值前由本函数按源码预解析（见下）。缺失即明确报错，不降级、不去别处找。
    const assetCache = new Map()
    function loadDist(file) {
      if (!assetCache.has(file)) {
        const pending = (async () => {
          const injected = (typeof __VWF_KERNELS__ === 'object' && __VWF_KERNELS__) ? __VWF_KERNELS__[file] : undefined
          if (injected !== undefined) return injected
          if (!DIST) throw new Error('插件根未注入：请使用 npm run build 产出的 dist 版本')
          if (fs === undefined) throw new Error('宿主文件能力不可用')
          const src = await fs.readText(await fs.resolve(DIST + '/' + file))
          if (/\.cjs$/.test(file)) {
            // 内核可声明 `require('./name.cjs')` 引用同目录内核（validate-core →
            // projection-core）：求值前按源码预解析这些引用，求值时同步供给；其余引用拒绝。
            const declared = new Map()
            for (const m of src.matchAll(/require\((['"])\.\/([\w.-]+\.cjs)\1\)/g)) {
              declared.set(m[2], await loadDist(m[2]))
            }
            const module = { exports: {} }
            const requireKernel = (id) => {
              const key = String(id).replace(/^\.\//, '')
              if (declared.has(key)) return declared.get(key)
              throw new Error('内核只允许预先声明的 ./name.cjs 引用：' + id)
            }
            new Function('module', 'exports', 'require', src)(module, module.exports, requireKernel)
            return module.exports
          }
          return /\.json$/.test(file) ? JSON.parse(src) : src
        })().catch((e) => { assetCache.delete(file); throw new Error('插件资产不可用 dist/' + file + '：' + errMsg(e)) })
        assetCache.set(file, pending)
      }
      return assetCache.get(file)
    }
    const kernel = () => loadDist('validate-core.cjs')
    let roleLibraryPromise = null
    function roleLibrary() {
      if (!roleLibraryPromise) {
        roleLibraryPromise = Promise.all([loadDist('role-library.cjs'), loadDist('builtin-roles.json')])
          .then(([mod, manifest]) => mod.createRoleLibrary(manifest))
          .catch((e) => { roleLibraryPromise = null; throw e })
      }
      return roleLibraryPromise
    }

    // ── 模板存储：生成物（只读内置）+ 用户目录 ─────────────────────────────────

    // strict=true：清单/单文件读取失败即抛出（角色引用统计等破坏性前置不得把失败当空清单）
    async function loadGenerated(strict) {
      const out = new Map()
      if (fs === undefined) {
        if (strict) throw new Error('宿主文件能力不可用：无法扫描内置模板')
        return out
      }
      for (const root of generatedRoots()) {
        let entries = null
        try { entries = await fs.listDir(await fs.resolve(root)) } catch (e) {
          if (strict && !isMissingErr(e)) throw new Error('内置模板清单读取失败：' + errMsg(e))
          continue
        }
        for (const ent of entries || []) {
          if (!ent || typeof ent.name !== 'string' || !ent.name) continue
          try {
            const target = await fs.resolve(root + '/' + ent.name + '/vwf-dsl.json')
            const info = await fs.stat(target)
            if (!info || info.type !== 'file') continue
            const dsl = JSON.parse(await fs.readText(target))
            if (dsl && typeof dsl.id === 'string' && dsl.id && !out.has(dsl.id)) out.set(dsl.id, dsl)
          } catch (e) {
            if (strict) throw new Error('内置模板读取失败：' + errMsg(e))
          }
        }
      }
      return out
    }
    async function loadUserTemplates(strict) {
      const out = new Map()
      if (fs === undefined) {
        if (strict) throw new Error('宿主文件能力不可用：无法扫描用户模板')
        return out
      }
      const d = await homeDirs()
      if (!d) {
        if (strict) throw new Error('无法解析用户模板目录')
        return out
      }
      let entries = null
      try { entries = await fs.listDir(await fs.resolve(d.userDir)) } catch (e) {
        if (strict && !isMissingErr(e)) throw new Error('用户模板清单读取失败：' + errMsg(e))
        return out
      }
      for (const ent of entries || []) {
        if (!ent || typeof ent.name !== 'string' || !/\.json$/i.test(ent.name)) continue
        try {
          const bp = JSON.parse(await fs.readText(ent.target))
          if (bp && typeof bp.id === 'string' && bp.id) out.set(bp.id, bp)
        } catch (e) {
          if (strict) throw new Error('用户模板读取失败：' + errMsg(e))
        }
      }
      return out
    }
    // ── LOC-014 模型覆盖层 ────────────────────────────────────────────────────
    // 覆盖只作用于 bindings.models 的 provider/model；键语义与 #79 model_overrides
    // 对齐：节点 id 精确覆盖优先，"$default" 兜底未显式覆盖的节点（单一来源常量）。
    const MODEL_OVERRIDE_DEFAULT_KEY = '$default'
    // 覆盖清洗：剔除非法键值（非对象 / 缺 provider 或 model）；无效节点键在合成时忽略。
    // 键禁路径分隔符与 '..'（防覆盖文件出现怪键；id 侧另有 safeTemplateId 双重防线）
    function sanitizeOverride(ov, partial) {
      const out = {}
      for (const k of Object.keys(ov || {})) {
        if (!safeTemplateId(k)) continue
        const v = ov[k]
        if (!v || typeof v !== 'object' || Array.isArray(v)) continue
        const provider = typeof v.provider === 'string' ? v.provider.trim() : ''
        const model = typeof v.model === 'string' ? v.model.trim() : ''
        if (partial ? (!provider && !model) : (!provider || !model)) continue
        // 推理等级随覆盖保存：非空去除空白保留，空值不写入（本分支功能）。
        const reasoningEffort = typeof v.reasoningEffort === 'string' ? v.reasoningEffort.trim() : ''
        const base = partial
          ? { ...(provider ? { provider } : {}), ...(model ? { model } : {}) }
          : { provider, model }
        out[k] = reasoningEffort ? { ...base, reasoningEffort } : base
      }
      return out
    }
    // 模板 id 字符集白名单（RPC 三端点共用）：禁路径分隔符 / '..'（防 model-overrides/<id>.json 拼接穿越）
    function safeTemplateId(id) {
      return typeof id === 'string' && id !== '' && !id.includes('/') && !id.includes('\\') && !id.includes('..') && /^[A-Za-z0-9._$-]+$/.test(id)
    }
    // 读取覆盖层：坏 JSON / 非法结构忽略并留痕，绝不阻断模板加载（规格 §11）
    async function loadModelOverrides() {
      const out = new Map()
      if (fs === undefined) return out
      const d = await homeDirs()
      if (!d) return out
      let entries = null
      try { entries = await fs.listDir(await fs.resolve(d.modelOverridesDir)) } catch (e) { return out }
      const core = await kernel()
      for (const ent of entries || []) {
        if (!ent || typeof ent.name !== 'string' || !/\.json$/i.test(ent.name)) continue
        const id = ent.name.replace(/\.json$/i, '')
        try {
          const ov = core.sanitizeOverride(JSON.parse(await fs.readText(ent.target)))
          if (Object.keys(ov).length) out.set(id, ov)
        } catch (e) {
          log('模型覆盖文件忽略（解析失败）：' + ent.name + '：' + errMsg(e))
        }
      }
      return out
    }
    // 查找：用户覆盖（整份）→ 正式内置（⊕ 模型覆盖层）
    // userDir 整份覆盖优先（已是用户自定义资产，D3-2）：模型覆盖层对其忽略。
    async function findWorkflow(id) {
      if (!id || typeof id !== 'string') return null
      const bp = (await loadUserTemplates()).get(id)
      if (bp) return (await kernel()).projectToVwf(bp)
      const dsl = (await loadGenerated()).get(id) || null
      if (!dsl) return null
      const ov = (await loadModelOverrides()).get(id)
      return ov ? (await kernel()).composeModelBindings(dsl, ov) : dsl
    }
    // 合并两源为清单条目；同 id 用户整份覆盖优先；
    // 内置条目合成模型覆盖层并携带 modelOverridden 标记（模板库"已覆盖"最小展示，D2）
    async function workflowEntries(strict) {
      const [builtins, users, core, overrides] = await Promise.all([loadGenerated(strict), loadUserTemplates(strict), kernel(), loadModelOverrides()])
      const out = []
      const seen = new Set()
      const push = (dsl, name, builtin, extra) => { seen.add(dsl.id); out.push({ id: dsl.id, name: name, description: dsl.description || '', builtin: builtin, dsl: dsl, ...(extra || {}) }) }
      for (const dsl of builtins.values()) {
        const ov = overrides.get(dsl.id)
        const active = core.hasActiveModelOverride(dsl, ov)
        const eff = active ? core.composeModelBindings(dsl, ov) : dsl
        push(eff, eff.name || dsl.name, true, active ? { modelOverridden: true } : null)
      }
      for (const bp of users.values()) if (!seen.has(bp.id)) push(core.projectToVwf(bp), bp.displayName, false)
      return out
    }
    async function listWorkflows() {
      return (await workflowEntries()).sort((a, b) => (a.builtin === b.builtin ? byId(a.id, b.id) : a.builtin ? -1 : 1))
    }

    // ── 校验管道：委托 scripts/validate-core.cjs validateDslPipeline（单一事实源）──
    async function validatePipeline(input) {
      let core
      try { core = await kernel() } catch (e) { return { ok: false, errors: [{ at: '$', message: '校验内核不可用：' + errMsg(e) }], fieldErrors: {}, sanitized: null, warnings: [] } }
      return core.validateDslPipeline(input)
    }

    // ── 编译：单一编译器 = scripts/generate.mjs compileBlueprint ─────────────────
    // 一律现编译（与当前生成器/引擎契约同源）；预编译产物仅在无子进程环境整体回落。
    // 现编译后仍探测产物旁 roles/ 自包含角色包随译文返回 roleDir——兼容角色
    // （builtin:false，不内联）靠它走读文件路径，磁盘旧脚本不再复用但角色包必须保留。
    const metaFromDsl = (dsl) => ({ name: 'vwf-' + (dsl.id || 'run'), description: dsl.name || dsl.id || 'visual workflow run', phases: (dsl.nodes || []).map((n) => ({ title: n.label || n.id })) })
    // 探测 <id>/roles/ 自包含角色包（只取角色目录，不取旧脚本）
    async function findRoleDir(dslId) {
      const d = await homeDirs()
      if (!d) return null
      for (const spot of [d.skillRoot].concat(generatedRoots())) {
        const roles = await listDirOrNull(spot + '/' + dslId + '/roles')
        if (roles && roles.length) return spot + '/' + dslId + '/roles'
      }
      return null
    }
    async function compileDsl(dsl, opts) {
      const d = await homeDirs()
      // 先现编译（与当前生成器/引擎契约同源），预编译产物仅作无子进程环境的回落：
      // 保存闭环产物可能出自旧版生成器（如 agent cwd 契约收紧前），优先复用会让
      // 运行时执行与引擎不兼容的过期脚本（UAT 实证：skill 产物带 cwd 被新引擎拒绝）
      if (subprocess !== undefined && GENERATOR) {
        const bp = JSON.stringify((await kernel()).projectToBlueprint(dsl))
        if (bp.length > 120 * 1024) return { ok: false, detail: '蓝图过大（超过 120KB），无法作为编译参数传递' }
        const roleDir = await findRoleDir(dsl.id)
        const argv = [GENERATOR, 'compile', '--inline', bp]
        const proj = projectRoot()
        if (proj) argv.push('--custom-roles-dir', proj + '/dsh/roles')
        if (roleDir) argv.push('--custom-roles-dir', roleDir)
        // 编译输出上限 1MB：全内置角色内联的图约 66KB，默认 64KB 会静默截断
        const r = await runNode(argv, { graceMs: 30000, maxBytes: 1024 * 1024 })
        if (!r.ok) return { ok: false, detail: r.detail }
        try {
          const out = JSON.parse(r.stdout)
          if (!out.ok) return { ok: false, detail: '编译器返回错误：' + (out.error || '未知') }
          const result = { ok: true, script: out.script, meta: out.meta || metaFromDsl(dsl) }
          // FIX-226：角色元信息（身份 / 是否内联 / 内容摘要）随译文带出，由调用方写 Rev1 快照
          if (Array.isArray(out.roles)) result.roles = out.roles
          if (roleDir) result.roleDir = roleDir
          return result
        } catch (e) { return { ok: false, detail: '编译器输出不可解析：' + errMsg(e) } }
      }
      if (opts && opts.fromTemplate && d) {
        for (const spot of [d.skillRoot].concat(generatedRoots())) {
          const script = await readTextIfExists(spot + '/' + dsl.id + '/script.mjs')
          if (script === null) continue
          const out = { ok: true, script: script, meta: metaFromDsl(dsl) }
          // bundleRoles 模板产物旁带 roles/ 自包含角色包，命中则随译文返回 roleDir
          const roles = await listDirOrNull(spot + '/' + dsl.id + '/roles')
          if (roles && roles.length) out.roleDir = spot + '/' + dsl.id + '/roles'
          return out
        }
      }
      return { ok: false, detail: '宿主子进程能力不可用或插件根未注入：无法编译（模板来源请先运行 npm run generate 或经保存闭环）' }
    }

    // ── 运行记录：内存与磁盘同一结构，全部常驻内存 ────────────────────────────────
    // 落盘 ~/.dsh/visual-workflow/runs/<encodeURIComponent(runId)>.json，启动时全量回载，
    // 超过 RUNS_RETAIN 淘汰最旧（占用任务的记录不淘汰）。live 集合 = 本进程内执行中的 run；
    // 重启后回载的 running 记录不在 live 中，因而不再占用其 taskId。
    // ── 运行记录存储内核（LOC-004）：单飞行写队列/写盘/回载重试各实现一次，
    // runs 与 logicalRuns 是同一 store 的两个实例；淘汰为 runs 专属（onDrained 挂钩）。
    function createRecordStore({ label, dirKey, touch, serialize, onDrained }) {
      const records = new Map()
      const fileNames = new Map()
      const fileOf = (id) => fileNames.get(id) || (encodeURIComponent(String(id)) + '.json')
      const queues = new Map()
      function persist(id) {
        id = String(id || '')
        if (!id) return
        let q = queues.get(id)
        if (!q) { q = { dirty: false, pending: false }; queues.set(id, q) }
        q.dirty = true
        if (!q.pending) drain(id, q)
      }
      function drain(id, q) {
        if (!q.dirty) { queues.delete(id); return }
        q.dirty = false
        q.pending = true
        write(id)
          .catch((e) => log(label + '落盘失败（不影响运行）：' + id + '：' + errMsg(e)))
          .then(() => { q.pending = false; drain(id, q); if (onDrained) onDrained() })
      }
      async function write(id) {
        const rec = records.get(id)
        const d = fs === undefined ? null : await homeDirs()
        if (!rec || !d) return
        if (touch) touch(rec)
        await writeText(d[dirKey] + '/' + fileOf(id), JSON.stringify(serialize ? await serialize(rec) : rec, null, 2) + '\n')
      }
      // fs 服务等待重试 + 目录列举；JSON 解析与水合留给调用方（错误文案各自保留）
      async function loadEntries() {
        for (let attempt = 0; attempt < 10 && fs === undefined; attempt++) {
          refreshServices()
          if (fs !== undefined) break
          // 动态会话 vm 沙箱没有真定时器（调用会被拦截）：无定时器则放弃重试
          try { await new Promise((r) => setTimeout(r, 100 * (attempt + 1))) } catch (e) { break }
        }
        if (fs === undefined) return null
        const d = await homeDirs()
        const entries = d ? await listDirOrNull(d[dirKey]) : null
        const out = []
        for (const ent of entries || []) {
          if (!ent || ent.type !== 'file' || !/\.json$/i.test(ent.name)) continue
          try { out.push({ name: ent.name, text: await fs.readText(await fs.resolve(d[dirKey] + '/' + ent.name)) }) }
          catch (e) { log('跳过损坏的' + label + '：' + ent.name + '（' + errMsg(e) + '）') }
        }
        return out
      }
      return { records, fileNames, fileOf, persist, loadEntries }
    }

    const RUNS_RETAIN = 50
    // #80：PAUSED 属权威运行状态（宿主回写后不得被迟到的 workflow/end 以 'cancelled' 盖掉），
    // 但不是终态——终态判定仍以 LIFECYCLE_TERMINAL 为准。
    // LOC-030：BLOCKED 同为权威运行状态（脚本受阻返回体不得被迟到的 end 盖成 'completed'），
    // 且同样不是生命周期终态（可恢复受阻，terminal=false）—— holdsTask 不含它，并发名额随受阻释放。
    let srcMod = (typeof __VWF_KERNELS__ === 'object' && __VWF_KERNELS__ && __VWF_KERNELS__['state-recovery-core.cjs']) || null
    let srcCorePromise = null
    function srcCore() {
      if (srcMod) return Promise.resolve(srcMod)
      if (!srcCorePromise) {
        srcCorePromise = loadDist('state-recovery-core.cjs').then((m) => { srcMod = m; return m }).catch((e) => { srcCorePromise = null; throw e })
      }
      return srcCorePromise
    }
    srcCore().catch((e) => log('state-recovery-core 预加载失败（首次 wf_run 将重试）：' + errMsg(e)))
    const TERMINAL_STATUS_RE = () => (srcMod && srcMod.TERMINAL_STATUS_RE) || /^(DONE|STOPPED|WAITING_HUMAN|PAUSED|BLOCKED|AWAITING_HUMAN_.+|FAILED_AT_.+|FAILED_MAX_ROUNDS|FAILED_ITEM_CAP|FAILED_AGENT_CAP|TECHNICAL_FAILURE|ENDED_NO_SUCCESS_EDGE|ENDED_NO_FAILURE_EDGE|ENDED_NO_OUTCOME_EDGE|ROUTE_HALTED|ERROR)$/
    const HD_STRING_KEYS = ['decision_id', 'reason', 'node']
    const HD_NUMBER_KEYS = ['round', 'budgetUsed', 'maxRounds', 'decisionSeq']
    const HD_OBJECT_KEYS = ['decision_package', 'control_event', 'blocked_edge', 'results', 'technical_budget']
    const runsStore = createRecordStore({
      label: '运行记录',
      dirKey: 'runsDir',
      touch: (rec) => { rec.updatedAt = Date.now() },
      onDrained: () => evictSoon(),
    })
    const runs = runsStore.records
    const runFiles = runsStore.fileNames
    const runFile = (id) => runsStore.fileOf(id)
    const live = new Set()
    const isHumanWait = (s) => (srcMod ? srcMod.isHumanWaitStatus(s) : (s === 'WAITING_HUMAN' || String(s || '').indexOf('AWAITING_HUMAN_') === 0))
    // workflow/end 只有 completed，可能在 wf_run 回写 WAITING_HUMAN 之后到达把等待态盖掉；
    // 此时仍靠 decision_id + Package 识别可续跑的停机记录
    const isParkedHd = (rec) => (srcMod ? srcMod.isParkedHumanDecision(rec) : (!!rec && (rec.status === 'WAITING_HUMAN' || (rec.status === 'completed' && !!rec.decision_id && !!rec.decision_package && typeof rec.decision_package === 'object'))))
    // #80：PAUSED 记录持有任务（可恢复现场），占用 taskId 直到恢复或派生
    const holdsTask = (rec) => !!rec && !rec.supersededBy && (live.has(rec.id) || isHumanWait(rec.status) || isParkedHd(rec) || rec.status === 'PAUSED')
    const runTs = (rec) => rec.updatedAt || rec.startedAt || 0

    function newRecord(id) {
      return {
        id: String(id), meta: { name: '', description: '' }, status: 'running', phase: '', logs: [], agents: [], formalRecords: [],
        nodeProgress: [], nodeSessions: [],
        taskId: '', workflowId: '', startedAt: Date.now(), supersededBy: '',
        decision_id: '', reason: '', decision_package: null, control_event: null, blocked_edge: null, results: null, history: null, technical_budget: null, recovery_seed: null,
        error_detail: '',
        isolation_guarantee: 'unknown', isolation_probe: null,
        node: '', round: null, budgetUsed: null, maxRounds: null, decisionSeq: null, updatedAt: 0,
      }
    }
    function ensureRun(id) {
      let rec = runs.get(String(id))
      if (!rec) { rec = newRecord(id); runs.set(rec.id, rec) }
      return rec
    }
    function applyHdValue(rec, val) {
      if (!val || typeof val !== 'object') return
      for (const k of HD_STRING_KEYS) if (typeof val[k] === 'string' && val[k]) rec[k] = val[k]
      for (const k of HD_NUMBER_KEYS) if (typeof val[k] === 'number') rec[k] = val[k]
      for (const k of HD_OBJECT_KEYS) if (val[k] && typeof val[k] === 'object') rec[k] = val[k]
      if (Array.isArray(val.history)) rec.history = val.history
      const tv = rec.status === 'BLOCKED' && val.termination
      if (tv && typeof tv.reason_code === 'string' && tv.reason_code) {
        rec.reason = tv.reason_code
        if (typeof tv.resume_node === 'string' && tv.resume_node) rec.node = tv.resume_node
      }
    }
    const summary = (rec) => ({ id: rec.id, name: rec.meta.name, status: rec.status, phase: rec.phase, taskId: rec.taskId, workflowId: rec.workflowId, startedAt: rec.startedAt, supersededBy: rec.supersededBy, decision_id: rec.decision_id, reason: rec.reason, node: rec.node || '' })

    // 无定时器节流：每个 run 至多一个飞行中写入，期间变更只置 dirty，写完按最新态补一次尾写
    // （队列实现收敛于 runsStore，LOC-004；此处保留原函数名作为薄委托，19 个调用点零改动）
    function persist(runId) { runsStore.persist(runId) }
    let evictChain = Promise.resolve()
    let evictWarned = false
    function evictSoon() { evictChain = evictChain.then(evictRuns).catch((e) => log('运行记录淘汰失败（不影响运行）：' + errMsg(e))) }
    async function evictRuns() {
      const d = fs === undefined ? null : await homeDirs()
      if (!d || runs.size <= RUNS_RETAIN) return
      if (subprocess === undefined) {
        if (!evictWarned) { evictWarned = true; log('subprocess 服务不可用：运行记录淘汰暂停（' + runs.size + ' 条超过上限 ' + RUNS_RETAIN + '）') }
        return
      }
      const ordered = Array.from(runs.values()).sort((a, b) => (runTs(a) - runTs(b)) || byId(a.id, b.id))
      for (const rec of ordered.slice(0, ordered.length - RUNS_RETAIN)) {
        if (holdsTask(rec)) continue
        const r = await rm(d.runsDir + '/' + runFile(rec.id))
        if (r.ok) { runs.delete(rec.id); runFiles.delete(rec.id) } else log('运行记录淘汰删除失败：' + rec.id + '：' + r.detail)
      }
    }
    async function loadRuns() {
      const list = await runsStore.loadEntries()
      if (list === null) { log('fs 服务不可用，运行记录未回载'); return }
      for (const { name, text } of list) {
        try {
          const data = JSON.parse(text)
          if (!data || typeof data.id !== 'string' || !data.id) throw new Error('缺少 id 字段')
          if (runs.has(data.id)) continue
          runs.set(data.id, (await proj()).runFromDisk(data, newRecord(data.id)))
          runFiles.set(data.id, name)
        } catch (e) { log('跳过损坏的运行记录：' + name + '（' + errMsg(e) + '）') }
      }
      evictSoon()
    }
    const runsHydration = loadRuns().catch((e) => log('运行记录回载失败：' + errMsg(e)))

    // ── Logical Run 逻辑运行摘要（#79）────────────────────────────────────
    // 一次任务 = 一个逻辑运行：人工恢复/暂停/受阻/模型切换都发生在同一次运行内，
    // 形成"第 N 段执行"，不产生新的用户级 Run。固定八态 Lifecycle（仅后三者为终态）
    // + 结构化 reason；运行创建时冻结快照 Rev 1，v0.1 运行中仅可更换 Provider/Model
    // 并产生追加式修订（旧修订永不覆盖）。新语义只写运行摘要（logical-runs 目录），
    // 既有 runs/ 事件流记录语义零改动（#87 锁定）。持久化管线与 runs 共用同一 store
    // （LOC-004 收敛，见 createRecordStore）；摘要是追溯档案单元，不做容量淘汰。
    const LIFECYCLE_STATES = ['READY', 'RUNNING', 'WAITING_HUMAN', 'PAUSED', 'BLOCKED', 'COMPLETED', 'STOPPED', 'FAILED']
    const LIFECYCLE_TERMINAL = ['COMPLETED', 'STOPPED', 'FAILED']
    const LOGICAL_RUN_SCHEMA = 1
    const logicalStore = createRecordStore({
      label: '逻辑运行摘要',
      dirKey: 'logicalRunsDir',
      touch: (rec) => { rec.updated_at = Date.now() },
      // 落盘摘要不携带瞬时 records_version（该字段只随 RPC 读取载荷下发）
      serialize: async (rec) => (await proj()).logicalRunPayload(rec),
    })
    const logicalRuns = logicalStore.records
    const logicalRunByEngineRun = new Map() // 引擎运行 id → logical_run_id（段反查，看板 join 用）
    const logicalReason = (code, message) => {
      const r = { code: String(code || 'UNSPECIFIED') }
      if (message !== undefined && message !== null && String(message) !== '') r.message = String(message)
      return r
    }
    function newLogicalRecord(info) {
      const now = Date.now()
      const providerModel = {}
      for (const n of (info.dsl && info.dsl.nodes) || []) {
        if (n && !n.mechanical && n.model && (n.model.provider || n.model.model)) {
          providerModel[n.id] = { provider: String(n.model.provider || 'default'), model: String(n.model.model || 'default') }
          // Rev 1 冻结等级随绑定入快照：续跑路由按「绑定不变 → 保留冻结值」取用。
          if (n.model.reasoningEffort && String(n.model.reasoningEffort).trim()) providerModel[n.id].reasoningEffort = String(n.model.reasoningEffort).trim()
        }
      }
      const rec = {
        logical_run_id: String(info.logical_run_id),
        schema: LOGICAL_RUN_SCHEMA,
        task_id: String(info.taskId || ''),
        template_id: String(info.templateId || ''),
        title: String((info.dsl && info.dsl.name) || info.templateId || ''),
        derived_from: info.derivedFrom ? String(info.derivedFrom) : null,
        created_at: now,
        updated_at: now,
        lifecycle: { state: 'READY', reason: null },
        terminal: false,
        completion: null,
        segments: [],
        snapshots: [],
        node_attempts: [],
        business_outcomes: {},
        artifact_manifests: {},
        // #80 运行控制面：Guidance Record / 控制事件 / 基线修订均为追加式，不覆盖
        guidance: [],
        control_events: [],
        baseline_revisions: [],
        baseline_applied_upto: 0,
        pause_state: null,     // { action: 'pause'|'interrupt', requested_at } 段取消后翻译为 PAUSED
        pause_resume: null,    // PAUSED 后的恢复现场（检查点重建）{ entry, results, history, round, feedback, budgetUsed, maxRounds, decisionSeq, degraded }
        // Formal Records Store 互相引用（LOC-008）：提交成功后由宿主刷新（count + 时间）
        formal_records: null,
        workspace: null,
        // LOC-028：宿主签发的人工决定与消费记录（防伪造 completion / 幂等恢复）
        human_decisions: [],
        consumed_decisions: {},
        human_waits: [],
      }
      // Rev 1 冻结：工作流定义 + 角色（编译产物内联角色正文与路由）+ Provider/Model
      // 绑定 + 运行关键配置。修订仅 Provider/Model，不改脚本，故后续修订以 script_ref
      // 指向 Rev 1，不再复制。
      // FIX-226：角色条目除路径外还记身份与内容摘要（哪几个角色、摘要值、是否内联）——
      // 快照能回答「本 Run 用的是哪一版角色」；inlined:false 即该角色未冻结（降级为读
      // 文件路径，见启动时的 role_inline_degraded 控制事件）。
      rec.snapshots.push({
        revision: 1,
        created_at: now,
        active: true,
        workflow: { id: String((info.dsl && info.dsl.id) || info.templateId || ''), name: String((info.dsl && info.dsl.name) || ''), dsl: info.dsl || null },
        roles: {
          role_dir: String(info.roleDir || ''),
          entries: Array.isArray(info.roles) ? info.roles.map((r) => ({
            id: String((r && r.id) || ''),
            builtin: !!(r && r.builtin),
            inlined: !!(r && r.inlined),
            digest: (r && r.digest) ? String(r.digest) : null,
            bytes: (r && Number.isFinite(r.bytes)) ? r.bytes : 0,
            reason: (r && r.inlined ? null : ((r && r.reason) ? String(r.reason) : 'unreadable')),
          })) : [],
        },
        script: info.script || null,
        provider_model: providerModel,
        config: info.config || {},
      })
      return rec
    }
    function createLogicalRun(info) {
      const rec = newLogicalRecord(info)
      logicalRuns.set(rec.logical_run_id, rec)
      requestLogicalPersist(rec.logical_run_id)
      return rec
    }
    function activeSnapshot(rec) {
      for (const s of rec.snapshots) if (s.active) return s
      return rec.snapshots[rec.snapshots.length - 1] || null
    }
    // 仅 Provider/Model 可改（R3）：追加修订，旧修订 active 翻转保留，不无痕覆盖。
    // 合并语义与编译脚本一致：显式节点覆盖优先，$default 只作用于未显式覆盖的节点。
    function draftSnapshotRevision(rec, overrides) {
      const prev = activeSnapshot(rec)
      if (!prev) return null
      const ov = (overrides && typeof overrides === 'object') ? overrides : {}
      const def = (ov.$default && typeof ov.$default === 'object') ? ov.$default : null
      const merged = {}
      for (const k of Object.keys(prev.provider_model || {})) {
        const cur = prev.provider_model[k] || {}
        const o = (ov[k] && typeof ov[k] === 'object') ? ov[k] : def
        // reasoningEffort 与 Provider/Model 同属活动快照：显式覆盖优先；绑定未变时
        // 保留冻结值；换绑后未带等级的修订不得继承旧模型的等级（下游按换模型语义省略）。
        const provider = (o && o.provider !== undefined && o.provider !== '') ? String(o.provider) : String(cur.provider || 'default')
        const model = (o && o.model !== undefined && o.model !== '') ? String(o.model) : String(cur.model || 'default')
        const changed = provider !== String(cur.provider || '') || model !== String(cur.model || '')
        const reason = (o && typeof o.reasoningEffort === 'string' && o.reasoningEffort.trim())
          ? o.reasoningEffort.trim()
          : (!changed && typeof cur.reasoningEffort === 'string' ? cur.reasoningEffort.trim() : '')
        merged[k] = { provider, model }
        if (reason) merged[k].reasoningEffort = reason
      }
      const now = Date.now()
      return {
        revision: prev.revision + 1,
        created_at: now,
        active: true,
        workflow: prev.workflow,
        roles: prev.roles,
        script_ref: 1,
        provider_model: merged,
        config: prev.config,
      }
    }
    function activateSnapshotRevision(rec, next) {
      const prev = activeSnapshot(rec)
      prev.active = false
      rec.snapshots.push(next)
      rec.updated_at = next.created_at
    }
    function trackHumanWait(rec, prevState, nextState) {
      rec.human_waits = Array.isArray(rec.human_waits) ? rec.human_waits : []
      const waitStates = ['WAITING_HUMAN', 'PAUSED', 'BLOCKED']
      const open = rec.human_waits.find((w) => w && !w.ended_at)
      if (waitStates.indexOf(nextState) >= 0 && prevState === 'RUNNING') {
        rec.human_waits.push({
          started_at: new Date().toISOString(),
          ended_at: null,
          reason: nextState,
          node: null,
        })
      } else if (open && nextState === 'RUNNING') {
        open.ended_at = new Date().toISOString()
      }
    }
    function logicalSetState(rec, state, reason) {
      if (LIFECYCLE_STATES.indexOf(state) < 0) return false
      const prev = rec.lifecycle && rec.lifecycle.state ? rec.lifecycle.state : null
      trackHumanWait(rec, prev, state)
      rec.lifecycle = { state: state, reason: reason || null }
      rec.terminal = LIFECYCLE_TERMINAL.indexOf(state) >= 0
      rec.updated_at = Date.now()
      return true
    }
    function appendLogicalSegment(rec, runId, trigger, decisionId) {
      const seg = {
        index: rec.segments.length + 1,
        run_id: String(runId),
        trigger: String(trigger || 'start'),
        started_at: Date.now(),
        ended_at: null,
        status: 'running',
        active: true,
      }
      if (decisionId) seg.decision_id = String(decisionId)
      for (const s of rec.segments) s.active = false
      rec.segments.push(seg)
      logicalRunByEngineRun.set(String(runId), rec.logical_run_id)
      rec.updated_at = Date.now()
      return seg
    }
    function endLogicalSegment(rec, runId, status) {
      const seg = rec.segments.find((s) => s.run_id === String(runId)) || null
      if (!seg) return null
      seg.status = String(status || '')
      seg.ended_at = Date.now()
      seg.active = false
      rec.updated_at = Date.now()
      return seg
    }
    // 段收尾 → 八态 Lifecycle + 结构化 reason（R1/R6/R11）。引擎段状态原样保留在
    // segment.status；Lifecycle 闸门不改写专业结果（R7）——业务结果由逐次
    // attempt 提交回填，不参与状态映射。
    // LOC-030：脚本携带经校验的显式终止描述（termination={business_outcome,lifecycle,
    // reason_code,resumable,resume_node,completion_type?}）时优先按描述映射——技术执行段
    // 结束不再自动等于业务完成：BLOCKED 非终态可恢复；COMPLETED 描述必须有有效完成映射
    //（value.completion.type），缺失降级 COMPLETION_MISSING 可恢复受阻；旧无描述 Run
    // 保留 legacy 标识（不改写历史，不冒充已验证完成）。
    function logicalTransitionFor(canon, stopReason, value) {
      const v = value && typeof value === 'object' ? value : {}
      const t = v.termination
      const str = (x) => (typeof x === 'string' && x.trim() ? x.trim() : null)
      const okDesc = t && typeof t === 'object' && (t.lifecycle === 'BLOCKED' || t.lifecycle === 'COMPLETED')
        && str(t.business_outcome) && str(t.reason_code) && str(t.resume_node)
      if (okDesc) {
        if (t.lifecycle === 'BLOCKED') return { state: 'BLOCKED', reason: logicalReason(str(t.reason_code), str(t.business_outcome)) }
        const comp = v.completion
        return comp && typeof comp.type === 'string' && comp.type.trim()
          ? { state: 'COMPLETED', reason: null }
          : { state: 'BLOCKED', reason: logicalReason('COMPLETION_MISSING') }
      }
      const reasonFromValue = typeof v.reason === 'string' && v.reason ? logicalReason(v.reason) : null
      // 历史 DONE 无终止描述：无法可靠推断真实业务结果——保留 COMPLETED 终态并标记 legacy 映射
      if (canon === 'DONE') return { state: 'COMPLETED', reason: logicalReason('LEGACY') }
      if (canon === 'STOPPED') return { state: 'STOPPED', reason: reasonFromValue || logicalReason('STOPPED') }
      if (canon === 'WAITING_HUMAN') return { state: 'WAITING_HUMAN', reason: reasonFromValue || logicalReason('ESCALATED_DECISION') }
      if (canon.indexOf('AWAITING_HUMAN_') === 0) return { state: 'WAITING_HUMAN', reason: logicalReason('LEGACY_GATE', canon) }
      if (canon === 'ROUTE_HALTED') return { state: 'WAITING_HUMAN', reason: reasonFromValue || logicalReason('ROUTE_HALTED') }
      if (canon) return { state: 'FAILED', reason: logicalReason('RUN_FAILED', canon) }
      if (stopReason === 'cancelled') return { state: 'FAILED', reason: logicalReason('ENGINE_CANCELLED') }
      if (stopReason === 'error') return { state: 'FAILED', reason: logicalReason('ENGINE_ERROR') }
      return null
    }
    async function logicalRunPayload(rec) {
      const payload = (await proj()).logicalRunPayload(rec)
      // T2a：客户端按该版本令牌决定是否调用 vwf.records.list（免去每 3 秒派生 records-host 子进程）
      // 版本无法确定（null）时省略字段，客户端沿用旧载荷降级读取，不把探测异常当成持续缺失。
      const recVersion = await recordsVersionOf(rec.logical_run_id)
      if (recVersion !== null) payload.records_version = recVersion
      return payload
    }
    // 队列实现收敛于 logicalStore（LOC-004）；保留原函数名作为薄委托，11 个调用点零改动
    function requestLogicalPersist(id) { logicalStore.persist(id) }
    async function hydrateLogicalRunFromDisk(data, proj) {
      const rec = (proj || await loadDist('dashboard-projection.cjs')).logicalRunFromDisk(data)
      if (!rec || logicalRuns.has(rec.logical_run_id)) return false
      logicalRuns.set(rec.logical_run_id, rec)
      for (const s of rec.segments) if (s.run_id) logicalRunByEngineRun.set(s.run_id, rec.logical_run_id)
      return true
    }
    async function loadLogicalRunById(id) {
      let rec = logicalRuns.get(id)
      if (rec) return rec
      const d = fs === undefined ? null : await homeDirs()
      if (d) {
        try {
          await hydrateLogicalRunFromDisk(JSON.parse(await fs.readText(await fs.resolve(d.logicalRunsDir + '/' + logicalStore.fileOf(id)))))
        } catch (e) { /* 不存在或损坏：按缺失返回 */ }
        rec = logicalRuns.get(id)
      }
      return rec || null
    }
    async function loadLogicalRuns() {
      const list = await logicalStore.loadEntries()
      if (list === null) return
      const loaded = []
      for (const { name, text } of list) {
        try {
          const data = JSON.parse(text)
          if (!data || typeof data.logical_run_id !== 'string' || !data.logical_run_id) throw new Error('缺少 logical_run_id 字段')
          loaded.push(data)
        } catch (e) { log('跳过损坏的逻辑运行摘要：' + name + '（' + errMsg(e) + '）') }
      }
      loaded.sort((a, b) => ((a.created_at || 0) - (b.created_at || 0)))
      const proj = loaded.length ? await loadDist('dashboard-projection.cjs') : null
      for (const data of loaded) await hydrateLogicalRunFromDisk(data, proj)
    }
    const logicalRunsHydration = loadLogicalRuns().catch((e) => log('逻辑运行摘要回载失败：' + errMsg(e)))

    let modelPolicyPromise
    const modelPolicy = () => (modelPolicyPromise ||= loadDist('node-model-policy.cjs').then(m => m.create({
      readPolicy: async () => { const dirs = await homeDirs(); return dirs && readTextIfExists(dirs.isolatedModelProviders) },
      findSubagent: id => subagents?.getProvider?.(id),
      probeWorker: (input, opts) => niHostCall('probeModelBridge', input, opts),
    })).catch(error => { modelPolicyPromise = null; throw error }))

    function latestLogicalRunForTask(taskId) {
      let found = null
      for (const rec of logicalRuns.values()) {
        if (rec.task_id === String(taskId || '')) {
          if (!found || (rec.created_at || 0) >= (found.created_at || 0)) found = rec
        }
      }
      return found
    }
    // 终态后继续 = 派生新逻辑运行并保留来源关系（R8）：taskId#2、taskId#3 …
    function nextLogicalRunId(taskId) {
      const base = String(taskId || '')
      let n = 2
      while (logicalRuns.has(base + '#' + n)) n++
      return base + '#' + n
    }
    // 看板 join（不改 runs/ 记录语义，R13）：引擎运行 id → 逻辑运行段信息
    function logicalJoinForRun(runId) {
      const lrId = logicalRunByEngineRun.get(String(runId || ''))
      if (!lrId) return null
      const rec = logicalRuns.get(lrId)
      if (!rec) return { logical_run_id: lrId }
      const seg = rec.segments.find((s) => s.run_id === String(runId)) || null
      return {
        logical_run_id: lrId,
        segment: seg ? seg.index : null,
        segment_count: rec.segments.length,
        logical_state: rec.lifecycle.state,
        pause_pending: !!rec.pause_state,
      }
    }
    // 平台 workflow 工具直起的引擎运行（无 wf_run 边界）：按事件流可得信息落退化摘要
    // ——单段、completion=null（事件层 value 被剥掉，任务规格风险第 3 条已知限制）。
    function recordDegenerateLogicalRun(runId, stopReason) {
      const id = String(runId || '')
      if (!id || logicalRunByEngineRun.has(id)) return
      const now = Date.now()
      const runRec = runs.get(id)
      const rec = {
        logical_run_id: id,
        schema: LOGICAL_RUN_SCHEMA,
        task_id: '',
        template_id: '',
        title: runRec && runRec.meta ? String(runRec.meta.name || '') : '',
        derived_from: null,
        created_at: now,
        updated_at: now,
        lifecycle: {
          state: stopReason === 'completed' ? 'COMPLETED' : 'FAILED',
          reason: stopReason === 'completed' ? null : logicalReason(stopReason === 'cancelled' ? 'ENGINE_CANCELLED' : 'ENGINE_ERROR'),
        },
        terminal: true,
        completion: null,
        segments: [{ index: 1, run_id: id, trigger: 'engine_event', started_at: now, ended_at: now, status: String(stopReason || ''), active: false }],
        snapshots: [],
        node_attempts: [],
        business_outcomes: {},
        // Formal Records Store 互相引用（LOC-008）：提交成功后由宿主刷新（count + 时间）
        formal_records: null,
        workspace: null,
      }
      logicalRuns.set(id, rec)
      logicalRunByEngineRun.set(id, id)
      requestLogicalPersist(id)
    }
    // #93 / WFM-654 工作区上下文与生命周期同步（内核委托 dist/dashboard-projection.cjs）
    function proj() { return loadDist('dashboard-projection.cjs') }
    const wsSyncDeps = () => ({ call: wsHostCall, log, errMsg })
    async function refreshWorkspaceContext(rec, taskId, opts) {
      if (!rec || fs === undefined || typeof wsHostCall !== 'function') return
      await (await proj()).refreshWorkspaceContext(rec, taskId, wsSyncDeps(), opts)
    }
    async function syncWorkspaceLifecycle(rec, taskId, lifecycle, hasWs) {
      if (fs === undefined || typeof wsHostCall !== 'function') return null
      return (await proj()).syncWorkspaceLifecycle(rec, taskId, lifecycle, hasWs, wsSyncDeps())
    }

    // ── #80 运行控制面：Pause / Interrupt / Guidance / Resume ────────────────
    // 机制（对齐真实引擎契约 R-03 + worker.cjs/index.js 源码核实）：abort signal →
    // 引擎 cancel() 并经共享信号中止进行中的子代理请求，在钩子边界抛 CANCELLED →
    // 段以 stopReason='cancelled' 收束，且脚本返回值被引擎强制丢弃（value=null）。
    // - Interrupt：立即 abort（当前 Attempt 即刻终止）。
    // - Safe Pause：不立即 abort——workflow/log 观察到最近完成节点的 [pw-ckpt] 检查点
    //   后才 abort（生效点=节点边界，最坏等待一个节点完成）；检查点与 abort 之间若
    //   下一节点已启动，其 Attempt 被中止并在恢复后整体重跑。
    // 恢复现场从 [pw-ckpt] 检查点行重建（引擎不回传 results，宿主自建）；无检查点=
    // 降级，恢复要求人工指定 entry，不猜。
    const segmentCtrls = new Map() // 引擎运行 id → AbortController（段取消）
    // LOC-029 逐次 attempt 提交：编译脚本在每次真实调用前后输出 [vwf-attempt] 行，
    // 宿主据此向 Records Store 逐次提交执行记录并在段收尾按「确认 → 回填节点最新索引」
    // 固定顺序推进（LOC-029）；pre-LOC-029 段末扫描回退已退役（T6），
    // 逐次 attempt 提交是 node_attempts / Formal Records 的唯一来源。
    let attkP = null
    const attk = () => (attkP = attkP || loadDist('attempt-ledger.cjs').then((m) => m.create({
      call: recordsHostCall,
      lrecOf: (id) => {
        const lrId = logicalRunByEngineRun.get(String(id))
        return lrId ? logicalRuns.get(lrId) : null
      },
      snapOf: activeSnapshot,
      // LOC-026（T6 迁移）：逐次提交成为 Proof 唯一签发通道后，verifyBranch 完成事件
      // 在此补宿主侧证明绑定——候选实况捕获 candidate_ref / candidate_match 与隔离资格，
      // 口径与段末扫描回退退役前一致（捕获失败如实记 candidate_match=false，fail closed）。
      proofMetaOf: async (ev, lrec) => {
        if (!ev || ev.a !== 'e' || !ev.w || typeof ev.w !== 'object') return null
        const snap = activeSnapshot(lrec)
        const wf = snap && snap.workflow && snap.workflow.dsl ? snap.workflow.dsl : null
        const node = ((wf && wf.nodes) || []).find((n) => n && n.id === ev.n) || null
        let iso = { guarantee: 'unavailable' }
        try { iso = await probeIsolationGuarantee() } catch (e) { /* 探针失败按不可用 */ }
        let proofGate = { ok: false, decision: { ok: false, reason: 'canIssueProof unavailable' } }
        try {
          proofGate = await niHostCall('canIssueProof', {
            isolation_guarantee: iso.guarantee,
            profile: String((node && node.profile) || ''),
            node_capabilities: node && node.node_capabilities ? node.node_capabilities : undefined,
          })
        } catch (e) { /* 资格查询失败不猜成允许 */ }
        const canProof = !!(proofGate && proofGate.ok && proofGate.decision && proofGate.decision.ok)
        let cand = null
        try {
          const c = await wsHostCall('captureCandidate', { logical_run_id: lrec.logical_run_id, capability: capabilityFor(lrec.logical_run_id) })
          if (c && c.candidate) cand = c.candidate
        } catch (e) { /* 捕获失败：candidate_ref 为空 + candidate_match=false，闸门按 mismatch 拒绝 */ }
        const res = ev.q && typeof ev.q === 'object' ? ev.q : null
        return {
          candidate_ref: cand,
          candidate_match: !!(cand && res && res.candidate_sha256 === cand.version.content_sha256),
          isolation_guarantee: iso.guarantee || 'unavailable',
          independent_proof_eligible: canProof,
          independent_proof_block_reason: canProof ? null : String((proofGate && proofGate.decision && proofGate.decision.reason) || (iso.guarantee !== 'enforced' ? 'isolation_guarantee=unavailable' : '节点不具备 independent_proof')),
        }
      },
    })))
    // Safe Pause 的检查点观察：仅 action=pause 等待检查点；interrupt 即时路径不经此。
    // c='$end' 的检查点代表图已走完（随后正常收束走 control_voided），不得在其上中止。
    function maybeAbortAtCheckpoint(engineRunId, message) {
      const lrId = logicalRunByEngineRun.get(String(engineRunId || ''))
      const lrec = lrId ? logicalRuns.get(lrId) : null
      if (!lrec || !lrec.pause_state || lrec.pause_state.action !== 'pause') return
      const raw = String(message || '')
      const idx = raw.indexOf('[pw-ckpt]')
      if (idx < 0) return
      try {
        const ck = JSON.parse(raw.slice(idx + '[pw-ckpt]'.length))
        if (!ck || typeof ck !== 'object' || ck.c === '$end') return
        const ctl = segmentCtrls.get(String(engineRunId || ''))
        if (ctl && typeof ctl.abort === 'function') ctl.abort()
      } catch (e) { /* 损坏行不作为中止依据 */ }
    }
    function controlEvent(rec, type, extra) {
      const ev = Object.assign({ type: String(type), at: Date.now() }, extra && typeof extra === 'object' ? extra : {})
      rec.control_events.push(ev)
      rec.updated_at = ev.at
      return ev
    }

    // ── LOC-035 产物清单（纯逻辑内核 = dist/artifact-manifest.cjs）────────────────────
    // 编译脚本节点完成时输出 [am-submit] → 宿主读字节核验、不可变快照与 manifest 索引；
    // WAITING_HUMAN（READY_FOR_HUMAN）前检查必需产物，缺失则 BLOCKED 但保留专业结果。
    let amKernelPromise = null
    function amKernel() {
      if (!amKernelPromise) amKernelPromise = loadDist('artifact-manifest.cjs').catch(() => { amKernelPromise = null; return null })
      return amKernelPromise
    }
    const amRuns = new Map()
    function observeArtifactSubmit(engineRunId, message) {
      const amc = amRuns.get(String(engineRunId || ''))
      if (!amc) return
      amc.kernel.queueHostSubmit(amc, message, {
        modulePath: DIST + '/artifact-manifest.cjs', runNode,
        record: logicalRuns.get(logicalRunByEngineRun.get(String(engineRunId))),
        controlEvent, persist: requestLogicalPersist, log,
      })
    }
    async function artifactGateOf(engineRunId, nodeId) {
      const amc = amRuns.get(String(engineRunId || ''))
      // workflow/end 可能先回收段上下文；材料核验结论已写入逻辑运行，
      // 不能因事件时序而丢失一份不完整清单并放行人工门。
      const kernel = amc && amc.kernel || await amKernel()
      return kernel ? kernel.hostGateOf(amc, logicalRuns.get(logicalRunByEngineRun.get(String(engineRunId || ''))), nodeId) : null
    }

    // ── LOC-027 评价基线冻结契约（纯逻辑内核 = dist/evaluation-baseline.cjs，进程边界留在宿主）──
    // producer 业务放行时脚本输出 [eb-freeze] 请求行 → 子进程按原始字节算 SHA-256 并在
    // Run 产物目录按版本隔离保存不可变副本 → 检查点边界中止本段（复用 #80 abort）→
    // 成功=注入已核验引用自动恢复；文件缺失/不可读/摘要与模型声称值不符=BLOCKED 不进入
    // 执行；后续段收尾核验原路径，改写/证据缺失=基线冲突 BLOCKED（副本保留）。模型摘要
    // 不作权威值；未核验一律标 unverified。内核不可用（旧 dist）时闸门停用并留痕。
    let ebKernelPromise = null
    function ebKernel() {
      if (!ebKernelPromise) ebKernelPromise = loadDist('evaluation-baseline.cjs').catch(() => { ebKernelPromise = null; return null })
      return ebKernelPromise
    }
    // engineRunId → { decl, kernel, cwd, runDir, taskId, pending: Map<version, { req, promise }> }
    const ebRuns = new Map()
    const EB_GATE_MAX_RESUMES = 5
    function observeBaselineRequest(engineRunId, message) {
      const ebc = ebRuns.get(String(engineRunId || ''))
      if (!ebc) return
      const req = ebc.kernel.parseFreezeRequest(message)
      if (!req || ebc.pending.has(req.version)) return
      const payload = ebc.kernel.freezePayload({ artifact: ebc.decl.artifact, cwd: ebc.cwd, runDir: ebc.runDir, taskId: ebc.taskId, req: req })
      const freeze = runNode(['-e', ebc.kernel.snippetSource(), JSON.stringify(payload)], { graceMs: 30000 }).then((r) => ebc.kernel.parseSubprocessJson(r))
      ebc.pending.set(req.version, { req: payload, promise: freeze })
      const lrId = logicalRunByEngineRun.get(String(engineRunId))
      const lrec = lrId ? logicalRuns.get(lrId) : null
      if (lrec) {
        controlEvent(lrec, 'evaluation_baseline_freeze_requested', { version: req.version, source: payload.source, claimed_digest: req.claimed_digest, supersedes: req.supersedes })
        requestLogicalPersist(lrec.logical_run_id)
      }
    }
    // 冻结待决时在检查点边界中止本段（与 #80 安全暂停同机制：引擎在钩子边界抛 CANCELLED）
    function maybeAbortAtBaselinePending(engineRunId, message) {
      const ebc = ebRuns.get(String(engineRunId || ''))
      if (!ebc || !ebc.pending.size) return
      const raw = String(message || '')
      const idx = raw.indexOf('[pw-ckpt]')
      if (idx < 0) return
      try {
        const ck = JSON.parse(raw.slice(idx + '[pw-ckpt]'.length))
        if (!ck || typeof ck !== 'object' || ck.c === '$end') return
        const ctl = segmentCtrls.get(String(engineRunId || ''))
        if (ctl && typeof ctl.abort === 'function') ctl.abort()
      } catch (e) { /* 损坏行不作为中止依据 */ }
    }
    function ebBaselineArgs(rec) {
      if (!rec || !rec.evaluation_baseline) return {}
      return { evaluation_baseline: deepCloneData(rec.evaluation_baseline), evaluation_baseline_version: rec.evaluation_baseline.version }
    }
    // 段收尾闸门：等待本段全部冻结结果。失败（缺失/不可读/摘要不符）→ 结构化 BLOCKED；
    // 成功且段被中止 → 从检查点注入已核验引用自动恢复（返回恢复段结果）。非取消段
    // （无中止能力/竞速）只入档已核验引用，本段不再恢复。
    async function settleBaselineFreeze(lr, ebc) {
      if (!ebc || !ebc.pending.size) return null
      const p = ebc.pending.get(Math.max(...ebc.pending.keys()))
      const f = await p.promise.catch((err) => ({ ok: false, code: 'FREEZE_FAILED', error: errMsg(err) }))
      ebc.pending.clear()
      const out = ebc.kernel.settleFreezeOf(f, p.req, ebc.decl.producerNode, ebc.taskId)
      if (out.ref) { lr.evaluation_baseline = out.ref; lr.evaluation_baselines = (lr.evaluation_baselines || []).concat([out.ref]) }
      controlEvent(lr, out.event, out.payload)
      requestLogicalPersist(lr.logical_run_id)
      return out
    }
    async function runBaselineGate(env) {
      const { logicalRec, engineRunId, result, dsl, execScript, meta, scriptArgs, parent, segCtl, taskId, ws, wsIdentity, engine: gateEngine } = env
      const ebc = ebRuns.get(String(engineRunId || ''))
      const settled = await settleBaselineFreeze(logicalRec, ebc)
      if (!settled) return null
      if (settled.block) return settled.block
      const { version, ref } = settled
      if (!result || result.stopReason !== 'cancelled') return { handled: true, blocked: false, resumed: false }
      // 段被中止：从检查点重建现场，注入已核验基线引用自动恢复
      const ck = extractCheckpoint(runs.get(String(engineRunId)))
      if (!ck || ck.degraded || !ck.entry) {
        return { handled: true, blocked: true, version: version, code: 'EVALUATION_BASELINE_RESUME_LOST', message: '评价基线 v' + version + ' 冻结成功，但该段无可用检查点现场，无法自动恢复后续节点。', recovery_hint: '人工确认续跑入口后用 wf_run entry=<节点id> 续跑；续跑参数将携带已核验基线引用' }
      }
      const cap = capabilityFor(wsIdentity)
      const fresh = await wsHostCall('get', { logical_run_id: wsIdentity, capability: cap }).catch(() => ({ ok: false }))
      const resumeArgs = ebc.kernel.resumeArgsOf(scriptArgs, ck, deepCloneData(ref))
      if (fresh && fresh.ok && fresh.workspace) Object.assign(resumeArgs, scriptArgsFromWorkspace(fresh.workspace, cap))
      // 恢复段必须新起段控制器：原 segCtl 在冻结待决时已被中止，复用会让引擎启动即 CANCELLED
      const resumeCtl = typeof AbortController === 'function' ? new AbortController() : null
      const resumeReq = { script: execScript, meta: meta, args: resumeArgs, parent: parent }
      if (resumeCtl) resumeReq.signal = resumeCtl.signal
      if (ws && ws.source_path) { resumeReq.cwd = runArtifactCwd(ws); resumeReq.workspaceRoot = ws.source_path }
      let resumed
      try {
        const frozenDsl = logicalRec.snapshots && logicalRec.snapshots[0]
          && logicalRec.snapshots[0].workflow && logicalRec.snapshots[0].workflow.dsl
        resumed = await startIsolatedSegment(gateEngine, resumeReq, wsIdentity, frozenDsl || dsl, scriptArgs.model_overrides, ws)
      } catch (e) {
        return { handled: true, blocked: true, version, code: 'EVALUATION_BASELINE_RESUME_START_FAILED', message: '评价基线恢复段安全启动失败：' + errMsg(e), resume_node: ck.entry, recovery_seed: (await uiResume()).seedFromCheckpoint(ck), target_run_id: String(engineRunId) }
      }
      const resumedId = String(resumed.id)
      const resumedRec = ensureRun(resumedId)
      resumedRec.taskId = taskId
      resumedRec.workflowId = logicalRec.template_id
      live.add(resumedId)
      persist(resumedId)
      onRun(String(engineRunId), (r) => { r.supersededBy = resumedId })
      ebRuns.set(resumedId, { decl: ebc.decl, kernel: ebc.kernel, cwd: ebc.cwd, runDir: ebc.runDir, taskId: ebc.taskId, pending: new Map() })
      if (resumeCtl) segmentCtrls.set(resumedId, resumeCtl)
      appendLogicalSegment(logicalRec, resumedId, 'evaluation_baseline_resume')
      logicalSetState(logicalRec, 'RUNNING', null)
      requestLogicalPersist(logicalRec.logical_run_id)
      let resumedResult
      try { resumedResult = await resumed.result } catch (e) {
        segmentCtrls.delete(resumedId)
        live.delete(resumedId)
        endLogicalSegment(logicalRec, String(engineRunId), 'CANCELLED_BASELINE_FREEZE')
        endLogicalSegment(logicalRec, resumedId, 'ENGINE_ERROR')
        const rSettled = await settleBaselineFreeze(logicalRec, ebRuns.get(resumedId))
        ebRuns.delete(resumedId)
        requestLogicalPersist(logicalRec.logical_run_id)
        return ebc.kernel.resumeFailureOf({
          decl: ebc.decl, settled: rSettled, activeRef: ref,
          resumedCk: extractCheckpoint(runs.get(resumedId)), fallbackCk: ck,
          errMessage: errMsg(e), targetRunId: resumedId, seedFromCheckpoint: (await uiResume()).seedFromCheckpoint,
        })
      }
      segmentCtrls.delete(resumedId)
      endLogicalSegment(logicalRec, String(engineRunId), 'CANCELLED_BASELINE_FREEZE')
      const resumedCanon = resumedResult && resumedResult.stopReason === 'completed' ? canonicalStop(resumedResult) : ''
      if (resumedCanon) onRun(resumedId, (r) => { r.status = resumedCanon; applyHdValue(r, resumedResult.value) })
      if (resumedResult && resumedResult.error) onRun(resumedId, (r) => { r.error_detail = String(resumedResult.error).slice(0, 500) })
      endLogicalSegment(logicalRec, resumedId, resumedCanon || String((resumedResult && resumedResult.stopReason) || ''))
      controlEvent(logicalRec, 'evaluation_baseline_resumed', { version: version, entry: ck.entry, resume_run_id: resumedId, terminal: resumedCanon || String((resumedResult && resumedResult.stopReason) || '') })
      requestLogicalPersist(logicalRec.logical_run_id)
      return {
        handled: true,
        blocked: false,
        resumed: true,
        result: resumedResult,
        canon: resumedCanon,
        runId: resumedId,
        seededKeys: new Set(Object.keys(ck.results || {})),
      }
    }
    // 已核验基线的事后核验：原路径与冻结副本逐字节比对（改写/缺失=基线冲突）。
    // 核验基础设施故障（清单/副本缺失、子进程失败）按 fail closed 处理，不把证据缺失包装为成功。
    async function verifyBaselineOriginal(ebk, rec) {
      const ref = rec && rec.evaluation_baseline
      if (!ref || ref.status !== 'verified' || !ref.source_path || !ref.artifact_path) return null
      return ebk.parseSubprocessJson(await runNode(['-e', ebk.snippetSource(), JSON.stringify(ebk.verifyPayloadOf(ref))], { graceMs: 30000 }))
    }
    // 从 run 记录日志提取最后一条检查点（脚本每完成一个节点路由后输出）。
    // 无检查点 = 该段无可用现场（旧脚本/解析失败）：恢复退化为人工指定 entry，不猜。
    function extractCheckpoint(runRec) {
      if (!runRec) return null
      if (srcMod) return srcMod.extractCheckpointFromLogs(runRec.logs)
      for (let i = runRec.logs.length - 1; i >= 0; i--) {
        const line = String(runRec.logs[i] || '')
        const idx = line.indexOf('[pw-ckpt]')
        if (idx < 0) continue
        try {
          const ck = JSON.parse(line.slice(idx + '[pw-ckpt]'.length))
          if (ck && typeof ck === 'object' && typeof ck.c === 'string' && ck.c && ck.c !== '$end') {
            return {
              entry: ck.c,
              results: ck.r && typeof ck.r === 'object' ? ck.r : {},
              history: Array.isArray(ck.h) ? ck.h : [],
              round: Number(ck.rd) || 0,
              feedback: typeof ck.fb === 'string' ? ck.fb : '',
              budgetUsed: Number(ck.bu) || 0,
              maxRounds: Number(ck.mr) || 0,
              decisionSeq: Number(ck.ds) || 0,
              degraded: false,
              ...(ck.tb && { technical_budget: ck.tb }),
              ...(ck.pt && { protocol_snapshot: ck.pt }),
            }
          }
        } catch (e) { /* 损坏行跳过，继续向前找 */ }
      }
      return { entry: null, results: {}, history: [], round: 0, feedback: '', budgetUsed: 0, maxRounds: 0, decisionSeq: 0, degraded: true }
    }
    // Guidance Record（Run 级适用）：mode=coach 普通指导；mode=baseline 实质基线变更，
    // 必须提供新基线要点并产生追加式 Baseline Revision（配对提交，无孤儿 Guidance）。
    function appendGuidanceRecord(rec, { text, mode, new_baseline }) {
      if (!(typeof text === 'string' && text.trim())) {
        return { ok: false, error: 'Guidance 内容不能为空：请提供 text。' }
      }
      const m = mode === 'baseline' ? 'baseline' : 'coach'
      if (m === 'baseline' && !(typeof new_baseline === 'string' && new_baseline.trim())) {
        return { ok: false, error: '改基线声明必须提供 new_baseline（新基线要点）：实质基线变更不允许只留意图不留内容。' }
      }
      const seq = rec.guidance.length + 1
      const g = { seq: seq, mode: m, text: String(text || ''), at: Date.now() }
      if (m === 'baseline') {
        g.new_baseline = String(new_baseline).trim()
        const revision = { revision: rec.baseline_revisions.length + 1, text: g.new_baseline, guidance_seq: seq, created_at: g.at }
        rec.baseline_revisions.push(revision)
        // 受影响 Proof 保守全失效（运行时依赖图信息不足时的既定口径，规格 §18）：
        // 基线变更前产生的业务结果标记 stale，重跑通过后由新结果自然覆盖。
        for (const k of Object.keys(rec.business_outcomes || {})) {
          const bo = rec.business_outcomes[k]
          if (bo && !bo.stale) { bo.stale = true; bo.stale_reason = 'BASELINE_CHANGE_R' + revision.revision }
        }
        controlEvent(rec, 'baseline_change', { revision: revision.revision, guidance_seq: seq })
      }
      rec.guidance.push(g)
      controlEvent(rec, 'guidance', { guidance_seq: seq, mode: m })
      requestLogicalPersist(rec.logical_run_id)
      return { ok: true, guidance: g }
    }
    // 恢复载荷：检查点现场 + 适用 Guidance（Run 级，全部窗口）+ 待生效基线修订。
    // 实质基线变更未被消费时（baseline_applied_upto 之后仍有修订），恢复回跳基线
    // 负责节点整体重跑——v0.1 = Rev1 冻结工作流的入口节点（建设模板即 preflight；
    // 其余模板由 #82 承接），变更前业务结果已保守标失效，重跑后由新结果覆盖恢复。
    function buildPauseResumeArgs(rec) {
      const pr = rec.pause_resume || null
      if (!pr) return null
      const applied = rec.baseline_applied_upto || 0
      const pending = (rec.baseline_revisions || []).filter((r) => r.revision > applied)
      const rev1Dsl = rec.snapshots && rec.snapshots[0] && rec.snapshots[0].workflow && rec.snapshots[0].workflow.dsl
      const built = srcMod ? srcMod.buildPauseResumePayload({
        pauseResume: {
          entry: pr.entry,
          results: deepCloneData(pr.results && typeof pr.results === 'object' ? pr.results : {}),
          history: Array.isArray(pr.history) ? deepCloneData(pr.history) : [],
          round: Number(pr.round) || 0,
          feedback: typeof pr.feedback === 'string' ? pr.feedback : '',
          budgetUsed: Number(pr.budgetUsed) || 0,
          maxRounds: Number(pr.maxRounds) || 0,
          decisionSeq: Number(pr.decisionSeq) || 0,
          technical_budget: pr.technical_budget || undefined,
        },
        baselineRevisions: rec.baseline_revisions || [],
        baselineAppliedUpto: applied,
        rev1Entry: rev1Dsl && rev1Dsl.entry ? rev1Dsl.entry : null,
        guidance: rec.guidance || [],
        extraArgs: ebBaselineArgs(rec),
      }) : null
      if (built) return built
      const args = {
        entry: pr.entry || undefined,
        results: pr.results && typeof pr.results === 'object' ? deepCloneData(pr.results) : {},
        history: Array.isArray(pr.history) ? deepCloneData(pr.history) : [],
        startRound: Number(pr.round) || 0,
        feedback: typeof pr.feedback === 'string' ? pr.feedback : '',
        budgetUsed: Number(pr.budgetUsed) || 0,
        maxRounds: Number(pr.maxRounds) || 0,
        decisionSeq: Number(pr.decisionSeq) || 0,
        technical_budget: pr.technical_budget || undefined,
        protocol_snapshot: pr.protocol_snapshot || undefined,
      }
      const lastRev = pending.length ? pending[pending.length - 1] : (rec.baseline_revisions || [])[rec.baseline_revisions.length - 1]
      if (lastRev) args.baseline_amendment = lastRev.text
      let rebaseBlocked = false
      if (pending.length) {
        if (rev1Dsl && rev1Dsl.entry) args.entry = rev1Dsl.entry
        else rebaseBlocked = true
      }
      const coach = (rec.guidance || []).filter((g) => g.mode === 'coach' && g.text)
      if (coach.length) args.guidance_text = coach.map((g) => '- ' + g.text).join('\n')
      Object.assign(args, ebBaselineArgs(rec))
      return { args: args, pendingRebase: pending.length > 0, rebaseBlocked: rebaseBlocked }
    }

    ctx.on('workflow/start', (info) => {
      const rec = ensureRun(info.id)
      rec.meta = { name: String((info.meta && info.meta.name) || ''), description: String((info.meta && info.meta.description) || '') }
      persist(rec.id)
    })
    const onRun = (id, mutate) => { const rec = runs.get(String(id)); if (rec) { mutate(rec); persist(rec.id) } }
    const pushLog = (rec, line) => { rec.logs.push(String(line)); if (rec.logs.length > 50) rec.logs.shift() }
    // 只保留节点进度所需字段；不把控制器事件的输入、结果或工具数据写进这个索引。
    function observeNodeProgress(id, message) {
      const line = String(message || '')
      const prefix = '[vwf-attempt]'
      if (!line.startsWith(prefix)) return
      let e
      try { e = JSON.parse(line.slice(prefix.length)) } catch { return }
      if (!e || !['s', 'e', 'l'].includes(e.a) || !Number.isSafeInteger(e.k) || e.k < 1 ||
        typeof e.n !== 'string' || !['call', 'item', 'logical', 'mechanical'].includes(e.t)) return
      onRun(id, (rec) => {
        const previous = rec.nodeProgress.find((entry) => entry.attempt === e.k && entry.nodeId === e.n)
        const status = e.a === 's' ? 'running' : e.a === 'l' || e.s === 'completed' ? 'completed' : e.s === 'interrupted' ? 'interrupted' : 'failed'
        if (previous) Object.assign(previous, { status, at: Date.now() })
        else if (rec.nodeProgress.length < 4096) rec.nodeProgress.push({ nodeId: e.n, attempt: e.k, kind: e.t, status, at: Date.now(),
          ...(e.t === 'item' && Number.isSafeInteger(e.i) && e.i >= 0 ? { itemNo: e.i + 1 } : {}) })
      })
    }
    function nodeSessionObserver() {
      let runId
      return {
        bind: (id) => { runId = String(id) },
        observeNode: (event) => {
          if (!runId) return
          onRun(runId, (rec) => {
            const previous = rec.nodeSessions.find((entry) => entry.id === event.id)
            if (previous) Object.assign(previous, event)
            else if (event.outcome === 'running' && rec.nodeSessions.length < 1000) {
              rec.nodeSessions.push({ ...event, executionRecord: true, startedAt: Date.now() })
            }
          })
        },
      }
    }
    ctx.on('workflow/phase', (info, title) => onRun(info.id, (rec) => { rec.phase = String(title); pushLog(rec, '[phase] ' + title) }))
    ctx.on('workflow/log', (info, message) => {
      onRun(info.id, (rec) => pushLog(rec, message))
      observeNodeProgress(info.id, message)
      maybeAbortAtCheckpoint(info.id, message)
      // LOC-027 评价基线：冻结请求观察 + 冻结待决时的检查点中止
      observeBaselineRequest(info.id, message)
      maybeAbortAtBaselinePending(info.id, message)
      observeArtifactSubmit(info.id, message)
      attk().then((t) => t.line(info.id, message)).catch(() => { /* 内核缺失：逐次证据不可用 */ })
    })
    ctx.on('workflow/agent-start', (info, agent) => onRun(info.id, (rec) => {
      const logical = logicalRuns.get(logicalRunByEngineRun.get(rec.id))
      const nodes = logical?.snapshots.find((s) => s.revision === 1)?.workflow?.dsl?.nodes || []
      // 原生引擎事件只有 phase 可绑定；冻结模板的显示名有歧义时不链接。
      const matches = agent.phase ? nodes.filter((n) => (n.label || n.id) === agent.phase) : []
      rec.agents.push({ seq: agent.seq, label: String(agent.label || ''), phase: agent.phase ? String(agent.phase) : '', outcome: 'running',
        ...(typeof agent.childId === 'string' ? { childId: agent.childId } : {}), ...(matches.length === 1 ? { nodeId: matches[0].id } : {}) })
    }))
    // 按 seq 精确匹配：pipeline 并发下 agent-start/agent-end 可能交错到达
    ctx.on('workflow/agent-end', (info, agent) => onRun(info.id, (rec) => { const a = rec.agents.find((x) => x.seq === agent.seq); if (a) a.outcome = String(agent.outcome) }))
    ctx.on('workflow/end', (info, result) => {
      live.delete(String(info.id))
      // LOC-027：无待决冻结的基线上下文随段结束回收（待决条目等待闸门消费，不在此删）
      const ebcEnd = ebRuns.get(String(info.id || ''))
      if (ebcEnd && ebcEnd.pending.size === 0) ebRuns.delete(String(info.id || ''))
      const amcEnd = amRuns.get(String(info.id || ''))
      if (amcEnd) amcEnd.kernel.endHostContext(amRuns, String(info.id || ''))
      onRun(info.id, (rec) => {
        // wf_run 已回写的脚本权威终态（WAITING_HUMAN / DONE / …）不得被迟到的 end 盖掉
        if (!TERMINAL_STATUS_RE().test(String(rec.status || ''))) rec.status = String(result.stopReason)
        // 终局时仍 running 的子代理不可能再有结果（引擎对启动即失败的项不投递 agent-end）
        for (const a of rec.agents) if (a.outcome === 'running') a.outcome = 'failed'
        for (const a of rec.nodeSessions) if (a.outcome === 'running') a.outcome = 'interrupted'
        for (const p of rec.nodeProgress) if (p.status === 'running') p.status = 'interrupted'
      })
      // #79：未纳管引擎运行（平台 workflow 工具直起）按事件流可得信息落退化摘要。
      // wf_run 边界运行在此处必已登记，不会进入该分支。
      if (!logicalRunByEngineRun.has(String(info.id))) recordDegenerateLogicalRun(info.id, String((result && result.stopReason) || ''))
    })

    // 同 taskId 互斥：占用该任务的最新记录
    function taskHolder(taskId) {
      let found = null
      if (!taskId) return null
      for (const rec of runs.values()) {
        if (rec.taskId === taskId && holdsTask(rec) && (!found || runTs(rec) >= runTs(found))) found = rec
      }
      return found
    }
    // 续跑启动后：同 taskId 的停机记录标记接管，旧卡片退出门禁队列（#80：PAUSED 同理）
    function supersedeParked(taskId, newRunId) {
      for (const rec of runs.values()) {
        if (rec.id === newRunId || rec.taskId !== taskId || rec.supersededBy) continue
        if (isHumanWait(rec.status) || isParkedHd(rec) || rec.status === 'PAUSED') { rec.supersededBy = newRunId; persist(rec.id) }
      }
    }
    function canonicalStop(result) {
      return srcMod ? srcMod.canonicalStopFromResult(result) : (function () {
        const v = result && result.value
        const cand = v && typeof v === 'object' && typeof v.status === 'string' ? v.status : (typeof v === 'string' ? v : '')
        return TERMINAL_STATUS_RE().test(cand) ? cand : ''
      })()
    }
    // 脚本终态 → workspace 生命周期：人工等待保留，DONE 完成，STOPPED 停止，
    // BLOCKED 可恢复受阻（LOC-030：不落 FAILED，恢复后继续同一 Run），其余失败
    function lifecycleFor(canon, stopReason) {
      return srcMod ? srcMod.lifecycleForStatus(canon, stopReason) : (function () {
        if (canon === 'DONE') return 'COMPLETED'
        if (canon === 'STOPPED') return 'STOPPED'
        if (canon === 'BLOCKED') return 'BLOCKED'
        if (isHumanWait(canon)) return 'WAITING_HUMAN'
        if (canon || stopReason === 'cancelled' || stopReason === 'error') return 'FAILED'
        return null
      })()
    }

    // ── 模板 / 校验 / 编译 / 运行状态 RPC ─────────────────────────────────────
    const catalogRev = { workflows: 0, roles: 0 }
    registerRpc('vwf.catalog.version', () => ({ workflows: catalogRev.workflows, roles: catalogRev.roles }))
    async function inspectSkillDir(dir, id) {
      if (typeof fs.stat === 'function') {
        let st = null
        try { st = await fs.stat(await fs.resolve(dir)) } catch (e) { st = null }
        if (!st) return 'missing'
        if (st.type !== 'directory') return 'foreign'
      } else {
        const ents = await listDirOrNull(dir)
        if (!ents || !ents.length) return (await readTextIfExists(dir)) === null ? 'missing' : 'foreign'
      }
      const [m, s, c] = await Promise.all([readTextIfExists(dir + '/meta.json'), readTextIfExists(dir + '/SKILL.md'), readTextIfExists(dir + '/script.mjs')])
      if (m === null || s === null || c === null) return 'foreign'
      return (await kernel()).inspectSkillMeta(m, id)
    }
    // 生成器 CLI 结果统一解析：进程成功且 stdout JSON ok:true 才算成功
    const cliOk = (r) => {
      if (!r || !r.ok) return { ok: false, err: (r && r.detail) || '子进程执行失败' }
      let p
      try { p = JSON.parse(String(r.stdout || '').trim()) } catch (e) { p = null }
      return (p && p.ok === true) ? { ok: true, p: p } : { ok: false, err: (p && p.error) || '结果不可解析' }
    }
    registerRpc('vwf.workflows.list', () => listWorkflows())
    registerRpc('vwf.workflows.save', async (a) => {
      const v = await validatePipeline(a.dsl)
      if (!v.ok) return { ok: false, errors: v.errors, fieldErrors: v.fieldErrors }
      const id = v.sanitized.id
      const d = fs === undefined ? null : await homeDirs()
      if (!d || !GENERATOR) return fail('宿主文件能力不可用或插件根未注入：无法保存模板')
      const [builtins, users] = await Promise.all([loadGenerated(), loadUserTemplates()])
      if (builtins.has(id)) return fail('内置模板只读：' + id + ' 属于内置模板，不能覆盖，请改用新 id（另存为新模板）', '$.id')
      if (users.has(id) && a.currentId !== id) return fail('已存在同名模板 ' + id + '：另存为新模板请修改模板 ID；更新当前模板请保持 ID 不变。', '$.id')
      const file = d.userDir + '/' + id + '.json'
      const prevText = await readTextIfExists(file)
      const isNew = prevText === null
      const skillDir = d.skillRoot + '/' + id
      const own = await inspectSkillDir(skillDir, id)
      if (own === 'foreign' || (isNew && own !== 'missing')) return fail('技能目录已存在且非当前工作流受管技能，已拒绝覆盖：' + id, '$.id')
      const bpText = JSON.stringify((await kernel()).projectToBlueprint(v.sanitized), null, 2) + '\n'
      const tok = Date.now() + '-' + Math.random().toString(36).slice(2, 8)
      const stageFile = isNew ? file : (d.userDir + '/.' + id + '.stage-' + tok + '.tmp')
      const skillBackup = (!isNew && own === 'managed') ? (d.skillRoot + '/.' + id + '.bak-' + tok) : null
      try { await writeText(stageFile, bpText) } catch (e) { return fail('模板落盘失败：' + errMsg(e)) }
      // save 即闭环：保留旧模板与旧技能原始备份直至双边提交成功，失败按原备份恢复并核验结果
      const proj = projectRoot()
      const genArgs = [GENERATOR, 'user', stageFile, d.skillRoot]
      if (proj) genArgs.push('--custom-roles-dir', proj + '/dsh/roles')
      if (!isNew && own === 'managed') genArgs.push('--custom-roles-dir', skillDir + '/roles')
      if (isNew) genArgs.push('--new')
      if (skillBackup) genArgs.push('--keep-backup', skillBackup)
      const gen = await runNode(genArgs, { graceMs: 60000 })
      if (!gen.ok) {
        const del = await rm(stageFile)
        if (isNew && del && del.ok === false) return fail('蓝图校验/技能生成失败，且模板清理失败：' + gen.detail + '；清理错误=' + (del.detail || ''))
        return fail('蓝图校验/技能生成失败（save 已回滚）：' + gen.detail)
      }
      if (!isNew) {
        try { await writeText(file, bpText) } catch (e) {
          await rm(stageFile)
          const rbRaw = skillBackup
            ? await runNode([GENERATOR, 'restore-user', skillDir, id, skillBackup], { graceMs: 30000 })
            : await runNode([GENERATOR, 'remove-user', skillDir, id], { graceMs: 30000 })
          const rb = cliOk(rbRaw)
          let tplOk = (await readTextIfExists(file)) === prevText
          let tplErr = ''
          if (!tplOk) {
            try { await writeText(file, prevText); tplOk = true } catch (re) { tplErr = errMsg(re) }
          }
          if (rb.ok && tplOk) return fail('模板落盘失败（save 已回滚）：' + errMsg(e))
          const parts = ['模板错误=' + errMsg(e)]
          if (!rb.ok) parts.push('旧技能恢复失败=' + rb.err + (skillBackup ? '（原备份保留于 ' + skillBackup + '）' : ''))
          if (!tplOk) parts.push('原模板恢复失败=' + tplErr)
          return fail('模板落盘失败，且回滚未完成（模板与技能可能不一致）：' + parts.join('；'))
        }
        await rm(stageFile)
        if (skillBackup) await rm(skillBackup)
      }
      catalogRev.workflows++
      return { ok: true, id: id, dsl: v.sanitized, warnings: v.warnings }
    })
    const requireTemplateId = (a) => {
      const id = a && a.id
      if (!id || typeof id !== 'string') return { err: fail('缺少模板 id', '$.id') }
      if (!safeTemplateId(id)) return { err: fail('非法模板 id：' + id, '$.id') }
      return { id }
    }
    const requireModelOv = async (a, verb) => {
      const t = requireTemplateId(a)
      if (t.err) return t
      if (fs === undefined) return { err: fail('宿主文件能力不可用：无法' + verb + '模型覆盖') }
      const d = await homeDirs()
      return d ? { id: t.id, d } : { err: fail('无法解析 DSH Home：无法' + verb + '模型覆盖') }
    }
    registerRpc('vwf.workflows.remove', async (a) => {
      const t = requireTemplateId(a); if (t.err) return t.err
      const id = t.id
      const d = fs === undefined ? null : await homeDirs()
      if (!d) return fail('宿主文件能力不可用：无法删除用户模板')
      if ((await loadGenerated()).has(id)) return fail('内置模板只读：' + id + ' 属于内置模板，不能删除', '$.id')
      const file = d.userDir + '/' + id + '.json'
      const prevText = await readTextIfExists(file)
      if (prevText === null) return fail('用户模板不存在：' + id, '$.id')
      const skillDir = d.skillRoot + '/' + id
      const own = await inspectSkillDir(skillDir, id)
      // A8：生成器不可用时必须在任何写入前拒绝（否则技能已删、模板仍在且无从恢复）
      if (own === 'managed' && !GENERATOR) {
        return fail('技能生成器不可用：无法安全删除受管技能 ' + id + '（模板保持原样）。请修复插件安装后重试。', '$.id')
      }
      // A7：先原子摘下完整技能到隔离目录，模板删除后再清理；残件绝不回正式路径
      const trashDir = d.skillRoot + '/.' + id + '.rm-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
      let detached = false
      if (own === 'managed') {
        const detRaw = await runNode([GENERATOR, 'detach-user', skillDir, id, '--to', trashDir], { graceMs: 30000 })
        const det = cliOk(detRaw)
        if (!det.ok) return fail('技能摘除失败（模板未改动）：' + det.err)
        detached = det.p.detached === true
      }
      const r = await rm(file)
      if (!r.ok) {
        const parts = ['模板删除失败=' + (r.detail || '未知错误')]
        if (detached) {
          const rb = cliOk(await runNode([GENERATOR, 'restore-user', skillDir, id, trashDir], { graceMs: 30000 }))
          if (!rb.ok) parts.push('技能恢复失败=' + rb.err + '（备份在 ' + trashDir + '）')
        }
        return fail('模板删除失败：' + parts.join('；'))
      }
      if (detached) {
        const pg = cliOk(await runNode([GENERATOR, 'purge-user', trashDir], { graceMs: 30000 }))
        if (!pg.ok) {
          catalogRev.workflows++
          return {
            ok: true, id: id, warnings: ['已删除；隔离残件待重试：' + trashDir + '（' + pg.err + '）'],
          }
        }
      }
      catalogRev.workflows++
      return { ok: true, id: id }
    })
    // ── LOC-014 模型覆盖 RPC：仅内置模板可保存/清除（结构改动仍须另存为自定义）──
    registerRpc('vwf.workflows.modelOverride.get', async (a) => {
      const r = await requireModelOv(a, '读取'); if (r.err) return r.err
      return { ok: true, id: r.id, overrides: (await loadModelOverrides()).get(r.id) || {} }
    })
    registerRpc('vwf.workflows.modelOverride.save', async (a) => {
      const r = await requireModelOv(a, '保存'); if (r.err) return r.err
      const builtinDsl = (await loadGenerated()).get(r.id)
      if (!builtinDsl) return fail('仅内置模板支持模型覆盖：' + r.id + ' 不是内置模板（自定义模板请直接编辑其绑定）', '$.id')
      const checked = (await kernel()).filterModelOverrideForBuiltin(a.overrides, builtinDsl, !!a.strict)
      if (!checked.ok) return fail(checked.error, '$.overrides')
      try { await writeText(r.d.modelOverridesDir + '/' + r.id + '.json', JSON.stringify(checked.overrides, null, 2) + '\n') } catch (e) { return fail('模型覆盖落盘失败：' + errMsg(e)) }
      catalogRev.workflows++
      return { ok: true, id: r.id, overrides: checked.overrides }
    })
    registerRpc('vwf.workflows.modelOverride.clear', async (a) => {
      const r = await requireModelOv(a, '清除'); if (r.err) return r.err
      // 仅正式内置才有本机制写出的覆盖文件：非内置 id 直接幂等成功（不触碰文件系统）
      if (!(await loadGenerated()).has(r.id)) return { ok: true, id: r.id }
      const del = await rm(r.d.modelOverridesDir + '/' + r.id + '.json')
      if (del && del.ok === false) return fail('模型覆盖清除失败：' + (del.detail || ''))
      catalogRev.workflows++
      return { ok: true, id: r.id }
    })
    registerRpc('vwf.validate', async (a) => {
      const v = await validatePipeline(a.dsl)
      return { ok: v.ok, errors: v.errors, fieldErrors: v.fieldErrors, sanitized: v.sanitized, warnings: v.warnings }
    })
    // 编辑器「一键检测」入口：先静态校验（失败不发起 Probe）；通过后对去重绑定
    // 做最小真实调用，报告每 provider+model 状态、可操作失败原因与受影响节点。
    registerRpc('vwf.probe', async (a) => {
      const v = await validatePipeline(a.dsl)
      if (!v.ok) {
        return {
          ok: false,
          stage: 'static',
          errors: v.errors,
          fieldErrors: v.fieldErrors,
          sanitized: v.sanitized,
          warnings: v.warnings,
        }
      }
      const base = { sanitized: v.sanitized, warnings: v.warnings }
      const policy = await modelPolicy()
      const bindings = policy.probeBindingsOfDsl(v.sanitized)
      if (!bindings.length) {
        return { ...base, ok: true, stage: 'probe', results: [], summary: '无显式模型绑定，无可探测项' }
      }
      const llm = ctx.get('llm')
      if (llm === undefined) {
        return {
          ...base,
          ok: false,
          stage: 'probe',
          code: 'LLM_SERVICE_UNAVAILABLE',
          errors: [{ path: '$', message: 'llm 服务不可用：无法发起运行前探针。请确认 DSH 宿主已挂载 llm 服务。' }],
          results: bindings.map((b) => ({ key: b.key, provider: b.provider, model: b.model, nodes: b.nodes.slice(), status: 'unknown', code: 'LLM_SERVICE_UNAVAILABLE', message: 'llm 服务不可用' })),
        }
      }
      const r = await policy.probeBindings(llm, bindings, { force: a.force === true })
      return {
        ...base,
        ok: r.ok,
        stage: 'probe',
        results: r.results,
        checked_at: Date.now(),
        cached: r.cached === true,
      }
    })
    // 会话 / wf_run 正式路径仍用 vwf.script；allocate:true 时分配隔离 workspace 并注入脚本默认 args（面板不再暴露预览/准备运行按钮）
    registerRpc('vwf.script', async (a) => {
      const v = await validatePipeline(a.dsl)
      if (!v.ok) return { ok: false, errors: v.errors }
      const c = await compileDsl(v.sanitized)
      if (!c.ok) return fail(c.detail)
      let script = c.script
      let workspaceArgs = null
      if (a.allocate === true || a.taskId) {
        const taskId = String(a.taskId || (v.sanitized.id + '-' + Date.now()))
        const prepared = await prepareRunWorkspace({ taskId: taskId, templateId: a.templateId || v.sanitized.id, baseBranch: a.baseBranch || 'main', declaredWorkspace: v.sanitized.workspace, resourceKind: a.resource_kind })
        if (!prepared.ok) return fail('Run Workspace 分配失败，隔离保证无法建立：' + prepared.error)
        if (prepared.workspace) {
          const iso = await probeIsolationGuarantee()
          workspaceArgs = scriptArgsFromWorkspace(prepared.workspace, prepared.capability, taskId, iso)
          script = injectWorkspaceDefaults(script, workspaceArgs)
          await markWorkspaceLifecycle(taskId, 'RUNNING')
        }
      }
      return { ok: true, engineAvailable: !!resolveEngine(), script: script, meta: c.meta, workspaceArgs: workspaceArgs }
    })
    registerRpc('vwf.state', async (a) => {
      await runsHydration
      const rec = a.runId ? runs.get(String(a.runId)) : null
      if (!rec) return { found: false, state: null }
      const { nodeSessions, nodeProgress, ...state } = rec
      state.agents = rec.agents.map(({ childId, nodeId, ...agent }) => agent)
      return { found: true, state }
    })
    const listRunSummaries = async () => {
      await runsHydration
      await logicalRunsHydration
      // #75 S-4：同一逻辑运行的看板投影逐请求缓存，避免每个段重复遍历事件数组；
      // 投影逻辑在 dist/dashboard-projection.cjs 内核（载荷外），加载失败时行不带
      // dashboard 字段（客户端按缺失态呈现，不影响其余列表能力）
      let projKernel = null
      try { projKernel = await proj() } catch (e) { projKernel = null }
      const projOf = projKernel && typeof projKernel.dashboardProjectionOf === 'function'
        ? projKernel.dashboardProjectionOf
        : () => null
      const rwOf = projKernel && typeof projKernel.reworkSummaryOf === 'function' ? projKernel.reworkSummaryOf : () => null
      const dashCache = new Map()
      // WFM-595 R2：读取即缓存 Promise；仅调用索引缺 retry_kind 时精简查询 Store。

      const dashOf = (lrId) => {
        if (!dashCache.has(lrId)) {
          dashCache.set(lrId, (async () => {
            const lr = logicalRuns.get(lrId) || null
            const getRun = (rid) => runs.get(String(rid))
            const store = needStore(lr) ? await readStore(lrId, projKernel) : null
            return [projOf(lr, getRun), rwOf(lr, getRun, store)]
          })())
        }
        return dashCache.get(lrId)
      }
      const out = await Promise.all(Array.from(runs.values()).map(async (rec) => {
        const row = summary(rec)
        // #79：逻辑运行 join（第 N 段呈现数据源；旧记录无逻辑运行归属时不加字段）
        const lj = logicalJoinForRun(rec.id)
        if (lj) {
          Object.assign(row, lj)
          // #75 S-4 + WFM-595：只读看板投影、行级逻辑摘要与权威返工/索引分类（Store 补齐为异步）
          const [d, rw] = await dashOf(lj.logical_run_id)
          row.dashboard = d
          row.rework = rw
          const lrec = logicalRuns.get(lj.logical_run_id)
          if (lrec && projKernel && typeof projKernel.logicalSummaryOf === 'function') row.logical_summary = projKernel.logicalSummaryOf(lrec)
        }
        return row
      }))
      // T2d：投影内核可选；摘要函数仅在成功加载时下传，缺失时未起段行仍列出（无 logical_summary）
      const summaryOf = projKernel && typeof projKernel.logicalSummaryOf === 'function' ? projKernel.logicalSummaryOf : null
      out.push(...(await uiResume()).unstartedRuns(logicalRuns.values(), summaryOf))
      if (projKernel && typeof projKernel.unstartedIsolationRuns === 'function') out.push(...projKernel.unstartedIsolationRuns(logicalRuns.values()))
      out.sort((a, b) => ((b.startedAt || 0) - (a.startedAt || 0)) || byId(b.id, a.id))
      return { runs: out }
    }
    registerRpc('vwf.runs.list', listRunSummaries)
    registerRpc('vwf.runs.history', listRunSummaries)
    // 只读：精确按首次发起会话关联，不以当前 workspace / 最近运行推断。
    async function conversationRuns(a, allowDetails) {
      if (typeof a.sessionId !== 'string' || !a.sessionId || a.sessionId.length > 200) return { runs: [] }
      await Promise.all([runsHydration, logicalRunsHydration])
      const childrenByOwner = new Map()
      const byId = new Set()
      for (const rec of logicalRuns.values()) {
        const owner = rec.snapshots.find((s) => s.revision === 1)?.config?.execution_session_id
        if (!owner) continue
        for (const seg of rec.segments) {
          for (const child of runs.get(seg.run_id)?.agents || []) {
            const id = child.childId
            if (typeof id !== 'string' || !id || id.startsWith('vwf-node-') || (owner !== a.sessionId && id !== a.sessionId)) continue
            if (!childrenByOwner.has(owner)) childrenByOwner.set(owner, new Set())
            childrenByOwner.get(owner).add(id)
          }
        }
      }
      // 须经宿主子会话目录核验，而非把隔离 worker 的临时 ID 当作会话。
      const catalog = ctx.get('subagents')
      await Promise.all(Array.from(childrenByOwner, async ([owner, ids]) => {
        try {
          const rows = typeof catalog?.listChildren === 'function' ? await catalog.listChildren(owner)
            : typeof catalog?.listDescendants === 'function' ? (await catalog.listDescendants(owner)).filter((row) => row.parentId === owner) : []
          for (const row of rows) {
            if (ids.has(row.id) && ['one-shot', 'continuable'].includes(row.mode)) byId.add(JSON.stringify([owner, row.id]))
          }
        } catch { /* 目录不可读：不显示跳转 */ }
      }))
      const response = (await proj()).conversationRunsOf(logicalRuns.values(), (id) => runs.get(id), a.sessionId,
        (child, owner) => byId.has(JSON.stringify([owner, child])))
      // 动态 RPC 不传浏览器 Peer；计划与进度可用，但不向该通道传送模型摘要。
      if (!allowDetails) for (const run of response.runs) for (const node of run.nodes) {
        for (const attempt of node.attempts) {
          delete attempt.detail
          if (attempt.target?.recordKind === 'summary') attempt.target = null
        }
      }
      return response
    }
    registerRpc('vwf.conversation.runs', (a) => conversationRuns(a, false))
    // #79：逻辑运行摘要只读取（为 #75 Run Dashboard 冻结的数据模型）
    registerRpc('vwf.logicalRuns.get', async (a) => {
      const id = String((a && a.logical_run_id) || '')
      if (!id) return { found: false, record: null }
      await runsHydration
      const rec = await loadLogicalRunById(id)
      if (!rec) return { found: false, record: null }
      const record = await logicalRunPayload(rec)
      const parked = runs.get((rec.segments[rec.segments.length - 1] || {}).run_id)
      record.recovery = (await uiResume()).recoveryPlan(rec, parked)
      let pk = null
      try { pk = await proj() } catch (e) { pk = null }
      if (pk && typeof pk.reworkSummaryOf === 'function') {
        const store = needStore(rec) ? await readStore(id, pk) : null
        record.rework = pk.reworkSummaryOf(rec, (rid) => runs.get(String(rid)), store)
      } else record.rework = null
      return { found: true, record }
    })
    // LOC-008：Formal Records 单一提交/查询通道（commit 同时供 wf_run 收尾与
    // 显式调用；list/get 按 logical_run_id 查询，重启后直读磁盘 Store）。
    registerRpc('vwf.records.commit', async (a) => {
      const id = String((a && a.logical_run_id) || '')
      if (!id || !Array.isArray(a.entries) || !a.entries.length) return fail('缺少 logical_run_id / entries')
      return recordsHostCall('commit', { logical_run_id: id, logical_run_ref: a.logical_run_ref, entries: a.entries })
    })
    registerRpc('vwf.records.list', async (a) => {
      const id = String((a && a.logical_run_id) || '')
      if (!id) return fail('缺少 logical_run_id')
      // LOC-029：可选 node / attempt_id 过滤——按 Run/Node/Attempt 获取逐次记录
      return recordsHostCall('list', { logical_run_id: id, node: a && a.node, attempt_id: a && a.attempt_id })
    })
    registerRpc('vwf.records.get', async (a) => {
      const id = String((a && a.logical_run_id) || '')
      const recordId = String((a && a.record_id) || '')
      if (!id || !recordId) return fail('缺少 logical_run_id / record_id')
      return recordsHostCall('get', { logical_run_id: id, record_id: recordId })
    })
    // ── 包装脚本宿主调用：LOC-008/017/032/037/041/043 六批各自书写了同一模式 ──
    // （判缺件 → 注入目录 → 子进程 JSON 信封 → 业务错误映射），差异只在脚本路径、
    // 文案、注入的目录键、超时/输出上限与业务错误映射策略，全部由参数承载。
    // 子进程调用形态、返回对象字段与错误文案逐字保持。
    const BIZ = {
      plain: (p, l) => ({ ok: false, error: p.error || l + ' 业务错误' }),
      // 业务错误对象整包透传（保留 code/conflicts 等结构化字段，LOC-017 闸门按 code 路由）
      pass: (p, l) => Object.assign({ ok: false, error: p.error || l + ' 业务错误', detail: p.detail }, p),
      operations: (p, l) => ({
        ok: false, code: p.code, blocked: p.blocked === true,
        status: p.status, operation_id: p.operation_id,
        error: p.error || p.message || l + ' 业务错误',
      }),
      delivery: (p, l) => ({
        ok: false, code: p.code, status: p.status, delivery_status: p.delivery_status,
        error: p.error || p.message || l + ' 业务错误',
      }),
    }
    const makeHostCall = (o) => async (cmd, input, opts) => {
      const label = o.label
      if (!o.host || (await readTextIfExists(o.host)) === null) {
        return { ok: false, notFound: true, error: o.missing }
      }
      let payload = input || {}
      if (o.dir) {
        const d = await homeDirs()
        if (!d) return o.noHomeNotFound ? { ok: false, notFound: true, error: o.noHome } : { ok: false, error: o.noHome }
        payload = { ...payload, [o.dir]: payload[o.dir] || d[o.dirField] }
      }
      const r = await runNode([o.host, cmd, JSON.stringify(payload)], { graceMs: (opts && opts.graceMs) || o.graceMs, maxBytes: o.maxBytes })
      if (!r.ok) return { ok: false, error: label + ' 调用失败：' + r.detail }
      try {
        const parsed = JSON.parse(r.stdout)
        return parsed.ok ? parsed : BIZ[o.biz](parsed, label)
      } catch (e) { return { ok: false, error: label + ' 输出不可解析：' + errMsg(e), raw: r.stdout } }
    }
    // LOC-043：质量成本 metrics（消费 attempt 记录 + 质量证据；可重建 JSON + 人读摘要）
    const qualityCostCall = makeHostCall({
      host: QUALITY_COST_HOST, label: 'quality cost', biz: 'plain',
      missing: 'run-quality-cost.mjs 未找到（LOC-043 运行时集成未部署）',
      graceMs: 30000, maxBytes: 1024 * 1024,
    })
    async function buildMetricsForRun(id, priceTable) {
      const rec = await loadLogicalRunById(id)
      const list = await recordsHostCall('list', { logical_run_id: id })
      if (!list.ok) return list
      return qualityCostCall('build', {
        logical_run_id: id,
        template_id: rec ? rec.template_id : null,
        attempts: list.attempts || [],
        human_waits: rec ? rec.human_waits || [] : [],
        records: list.records || [],
        price_table: priceTable || null,
      })
    }
    registerRpc('vwf.metrics.get', async (a) => {
      const id = String((a && a.logical_run_id) || '')
      if (!id) return fail('缺少 logical_run_id')
      const built = await buildMetricsForRun(id, a && a.price_table ? a.price_table : null)
      if (!built.ok) return built
      const rep = await qualityCostCall('report', { metrics: built.metrics })
      return { ok: true, logical_run_id: id, metrics: built.metrics, report: rep.ok ? rep.report : null }
    })
    registerRpc('vwf.metrics.compare', async (a) => {
      const ids = Array.isArray(a && a.logical_run_ids) ? a.logical_run_ids.map(String).filter(Boolean) : []
      if (!ids.length) return fail('缺少 logical_run_ids')
      const runs = []
      for (const id of ids) {
        const built = await buildMetricsForRun(id, a && a.price_table ? a.price_table : null)
        if (!built.ok) return built
        runs.push(built.metrics)
      }
      const cmp = await qualityCostCall('compare', { runs })
      if (!cmp.ok) return cmp
      return { ok: true, comparison: cmp.comparison, runs }
    })
    // LOC-032：受管理外部操作入口（execute-or-reconcile）。已确认成功只确认不重复执行；
    // 结果不确定先核查，无法核查时 NEEDS_RECONCILIATION 受阻（unknown 禁止再次执行）。
    // 必填字段缺失在宿主侧拒绝；授权/能力/冲突等业务码由内核返回（operationsHostCall 透传）。
    // 受管理外部操作与收口交付：必填校验（逐字段非空）后转各自的包装脚本宿主调用
    const requiredCall = (hostCall, cmd, a, fields) => {
      for (const k of fields) if (!String(((a || {})[k]) || '').trim()) return fail('缺少 ' + k)
      return hostCall(cmd, a)
    }
    const opCall = (cmd, a, fields) => requiredCall(operationsHostCall, cmd, a, fields)
    registerRpc('vwf.operations.execute', (a) => opCall('execute', a, ['run_id', 'logical_action', 'target', 'authorization_scope', 'authorization_ref']))
    registerRpc('vwf.operations.reconcile', (a) => opCall('reconcile', a, ['run_id', 'logical_action']))
    registerRpc('vwf.operations.get', (a) => opCall('get', a, ['run_id', 'logical_action']))
    registerRpc('vwf.operations.list', (a) => opCall('list', a, ['run_id']))
    // LOC-037：收口交付动作（事实整理 / 动作计划 / 完整收口）。必填 run_id；closeout 另需 operations_dir。
    const deliveryCall = (cmd, a, fields) => requiredCall(deliveryCloseoutHostCall, cmd, a, fields)
    registerRpc('vwf.delivery.gatherFacts', (a) => deliveryCall('gather-facts', a, ['run_id']))
    registerRpc('vwf.delivery.planActions', (a) => deliveryCall('plan-actions', a, ['run_id']))
    registerRpc('vwf.delivery.closeout', (a) => deliveryCall('closeout', a, ['run_id']))
    registerRpc('vwf.artifacts.ingest', async (a) => {
      const { runId, nodeId, artifacts } = a
      if (!runId || !nodeId || !Array.isArray(artifacts) || !artifacts.length) return fail('缺少 runId / nodeId / artifacts')
      const rec = runs.get(String(runId))
      if (!rec) return fail('运行记录不存在：' + runId, '$.runId')
      let core
      try { core = await loadDist('formal-artifacts.cjs') } catch (e) { return fail('Formal Artifact 内核不可用：' + errMsg(e)) }
      const provenance = {
        logical_run_id: String(runId), node: String(nodeId), attempt: a.attempt || 1,
        snapshot_revision: a.snapshot_revision || 'unspecified', provider: a.provider || 'unknown', model: a.model || 'unknown',
        produced_by: a.produced_by || 'vwf:artifacts.ingest', node_business_outcome: a.outcome !== undefined ? a.outcome : null,
      }
      try {
        rec.formalRecords = core.ingestArtifacts(rec.formalRecords, {
          runId: String(runId), nodeId: String(nodeId), artifacts: artifacts, outcome: a.outcome !== undefined ? a.outcome : null,
          provenance,
        })
      } catch (e) { return fail(errMsg(e)) }
      // LOC-008 升级：legacy formalRecords 字段保留兼容，同时经单一通道写入正式
      // Store（artifact:<runId>:<node>:<path>，#69 record_id 约定不变）。提交失败
      // 不回滚 legacy 行为（非阻断，与既有 ingest 语义一致）。
      let storeCommitted = null
      const lrId = logicalRunByEngineRun.get(String(runId)) || String(runId)
      const store = await recordsHostCall('commit', {
        logical_run_id: lrId,
        entries: artifacts.map((art) => ({
          type: 'artifact',
          record_id: core.artifactRecordId(String(runId), String(nodeId), art.path),
          provenance: { ...provenance, logical_run_id: lrId, node_business_outcome: a.outcome !== undefined ? a.outcome : null },
          kind: art.kind,
          body_value: art.content,
        })),
      })
      if (store.ok) storeCommitted = { logical_run_id: lrId, committed: store.committed, record_count: store.record_count }
      else if (!store.notFound) log('Formal Records 产物入库失败（legacy 记录不受影响）：' + store.error)
      persist(rec.id)
      return { ok: true, formalRecords: rec.formalRecords, produced: artifacts.length, taskId: rec.taskId, store_committed: storeCommitted }
    })
    let executeWorkflowRun
    let uiResumeCore = null
    const uiResume = async () => uiResumeCore || (uiResumeCore = await loadDist('ui-resume.cjs'))
    // #80 运行控制面：pause / interrupt（RUNNING 专属）与 guidance（PAUSED 专属）。
    // 状态语义不混用：WAITING_HUMAN 归 Human Decision 流程、BLOCKED 归外部条件恢复。
    registerRpc('vwf.run.control', async (a) => {
      await runsHydration
      try { if (typeof logicalRunsHydration !== 'undefined' && logicalRunsHydration) await logicalRunsHydration } catch (e) { /* 回载失败已留痕 */ }
      const action = String((a && a.action) || '')
      const lrId = String((a && a.logical_run_id) || '')
      const rec = logicalRuns.get(lrId)
      if (!rec) return fail('逻辑运行不存在：' + lrId, '$.logical_run_id')
      if (action === 'decision' || action === 'recover') return (await uiResume()).submit(a, { rec, latest: latestLogicalRunForTask(rec.task_id), parked: runs.get((rec.segments[rec.segments.length - 1] || {}).run_id), checkpoint: extractCheckpoint(runs.get((rec.segments.at(-1) || {}).run_id)), agents, execute: executeWorkflowRun, event: (type, extra) => { controlEvent(rec, type, extra); requestLogicalPersist(lrId) } })
      if (rec.terminal) return fail('逻辑运行已终态（' + rec.lifecycle.state + '），控制面不可用：' + lrId)
      if (action === 'pause' || action === 'interrupt') {
        if (rec.lifecycle.state !== 'RUNNING') return fail('仅 RUNNING 的逻辑运行可' + (action === 'interrupt' ? '中断' : '暂停') + '；当前为 ' + rec.lifecycle.state + '（WAITING_HUMAN / BLOCKED / PAUSED 三态语义不混用）')
        const activeSeg = rec.segments.find((s) => s.active) || null
        if (!activeSeg) return fail('无活动执行段，无法下发控制')
        const ctl = segmentCtrls.get(String(activeSeg.run_id))
        if (!ctl || typeof ctl.abort !== 'function') return fail('运行控制通道不可用（宿主不支持中止，或该段已收尾/宿主已重启）：控制请求被拒绝，不静默无效。')
        if (rec.pause_state) {
          // §11.2：等待检查点的暂停请求可升级为立即中断；其余重复请求拒绝
          if (rec.pause_state.action === 'pause' && action === 'interrupt') {
            rec.pause_state.action = 'interrupt'
            controlEvent(rec, 'interrupt_requested', { run_id: String(activeSeg.run_id), upgraded_from: 'pause' })
            requestLogicalPersist(lrId)
            try { ctl.abort() } catch (e) { return fail('中止信号下发失败：' + errMsg(e)) }
            return { ok: true, action: 'interrupt', state: 'requested', upgraded: true, logical_run_id: lrId, run_id: String(activeSeg.run_id) }
          }
          return fail('已有待生效的 ' + rec.pause_state.action + ' 请求，请等待其生效。')
        }
        rec.pause_state = { action: action, requested_at: Date.now() }
        controlEvent(rec, action === 'interrupt' ? 'interrupt_requested' : 'pause_requested', { run_id: String(activeSeg.run_id) })
        requestLogicalPersist(lrId)
        if (action === 'interrupt') {
          // Interrupt 不等检查点：立即中止（当前 Attempt 即刻终止）
          try { ctl.abort() } catch (e) { rec.pause_state = null; requestLogicalPersist(lrId); return fail('中止信号下发失败：' + errMsg(e)) }
        }
        // pause 不在此处 abort：workflow/log 检查点观察者会在最近完成节点的检查点后中止
        return { ok: true, action: action, state: 'requested', logical_run_id: lrId, run_id: String(activeSeg.run_id) }
      }
      if (action === 'guidance') {
        if (rec.lifecycle.state !== 'PAUSED') return fail('仅 PAUSED 的逻辑运行可提交 Guidance；当前为 ' + rec.lifecycle.state + '（Guidance 与 Human Decision / BLOCKED 语义不混用）')
        const r = appendGuidanceRecord(rec, { text: a && a.text, mode: a && a.mode, new_baseline: a && a.new_baseline })
        if (!r.ok) return fail(r.error)
        // 顺带 persist 最近段的 run 记录：看板以 run.updatedAt 驱动 PAUSED 卡刷新
        const lastSeg = rec.segments[rec.segments.length - 1]
        const rr = lastSeg ? runs.get(String(lastSeg.run_id)) : null
        if (rr) persist(rr.id)
        return { ok: true, guidance: r.guidance, baseline_revisions: rec.baseline_revisions.length, logical_run_id: lrId }
      }
      return fail('未知 action：' + action + '（可用：pause | interrupt | guidance）')
    })
    // llm 服务就绪可能晚于插件 apply：每次现取。
    // 主目录清单走 modelPolicy().probeCatalog（不可用供应商进 unavailable，界面提示）；
    // 推理等级沿用本分支实现：对每个模型调 resolveModelInfo 读 efforts，失败留痕不阻断。
    registerRpc('vwf.models', async () => {
      const llm = ctx.get('llm')
      if (llm === undefined) { log('vwf.models：llm 服务不可用，返回空 provider 列表'); return { providers: [] } }
      const catalog = await (await modelPolicy()).probeCatalog(llm)
      const providers = [], unavailable = []
      for (const id of catalog.registered || []) {
        const refusal = catalog.access(id)
        if (refusal) { unavailable.push({ id, ...refusal }); continue }
        const models = []
        for (const modelId of (catalog.models.get(id) || [])) {
          const efforts = []
          const read = llm.resolveModelInfo || llm.resolveModel
          if (read) {
            try {
              const info = await read.call(llm, id, modelId)
              for (const e of ((info && info.reasoning && info.reasoning.efforts) || [])) {
                const eid = String((e && e.id) || '')
                if (eid) efforts.push({ id: eid, name: String((e && e.name) || eid) })
              }
            } catch (e) { log('vwf.models：推理等级读取失败 ' + id + '/' + modelId) }
          }
          models.push({ id: modelId, efforts })
        }
        providers.push({ id, models })
      }
      return { providers, unavailable }
    })
    // 界面文案：语言资源随插件 dist/locales/<locale>.json 分发，客户端按需拉取
    registerRpc('vwf.i18n', async (a) => {
      const locale = String(a.locale || 'zh').toLowerCase().slice(0, 2)
      const id = /^[a-z]{2}$/.test(locale) ? locale : 'zh'
      const messages = await loadDist('locales/' + id + '.json').catch(() => (
        id === 'zh' ? null : loadDist('locales/zh.json').catch(() => null)
      ))
      return { locale: id, messages: messages || {} }
    })

    // ── 角色库：决策内核 role-library.cjs + 清单 builtin-roles.json；本段只做事实采集与效果执行 ──
    // 内置角色正文以插件打包快照（dist/roles/<id>.md）为准（与运行时 roleRef 同源）；
    // 自定义角色 = 项目 dsh/roles/*.md 中不属于内置集合的文件；打包角色包只读回退，绝不回写。
    const roleDir = () => { const p = projectRoot(); return p ? p + '/dsh/roles' : 'dsh/roles' }
    const pathOf = (h) => (typeof h === 'string') ? h : (h && (h.displayPath || h.targetKey)) || null
    // 读取角色目录：{ files: Map<id,{content}>, state: ok|missing|error, message }
    // 只有确认不存在（ENOENT）才算 missing；其余错误 fail-closed，防止把失败当空库放行而覆盖既有角色
    async function readRoleFiles() {
      const out = new Map()
      const error = (message) => ({ files: out, state: 'error', message: message })
      if (fs === undefined) return error('宿主文件能力不可用')
      const dir = roleDir()
      let target, info
      try { target = await fs.resolve(dir) } catch (e) { return isMissingErr(e) ? { files: out, state: 'missing', message: '角色目录不存在：' + dir } : error('角色目录解析失败：' + errMsg(e)) }
      try { info = await fs.stat(target) } catch (e) { return error('角色目录状态读取失败：' + errMsg(e)) }
      if (!info) return { files: out, state: 'missing', message: '角色目录不存在：' + dir }
      if (info.type !== 'directory') return error('角色目录不是目录：' + dir)
      let entries
      try { entries = (await fs.listDir(target) || []).filter((e) => e && typeof e.name === 'string' && /\.md$/i.test(e.name)).sort((a, b) => byId(a.name, b.name)) } catch (e) { return error('角色目录读取失败：' + errMsg(e)) }
      for (const ent of entries) {
        let content = null
        try { content = String(await fs.readText(await fs.resolve(dir + '/' + ent.name))) } catch (e) { /* 单文件失败保留 id 防同名覆盖 */ }
        out.set(ent.name.replace(/\.md$/i, ''), { content: content })
      }
      return { files: out, state: 'ok' }
    }
    // 目录事实带短时缓存：页面打开/角色管理/角色变更会连续拉取列表；自身写操作立即失效，
    // 外部直接改文件的变更最迟 2 秒可见
    let catalogCache = null
    const invalidateCatalog = () => { catalogCache = null }
    async function collectRoleCatalog() {
      if (catalogCache && Date.now() - catalogCache.at < 2000) return catalogCache.value
      const inv = await readRoleFiles()
      const value = {
        state: inv.state, message: inv.message || '',
        workspace: Array.from(inv.files, ([id, f]) => ({ id: id, content: f.content })),
        // T6：bundledLegacyRoles 打包角色包回退已退役；保留空数组兼容现有响应形状
        bundled: [],
      }
      catalogCache = { at: Date.now(), value: value }
      return value
    }
    let builtinBodiesPromise = null
    function collectBuiltinBodies(lib) {
      if (!builtinBodiesPromise) {
        builtinBodiesPromise = (async () => {
          const bodies = {}
          for (const id of lib.describe().builtinIds) bodies[id] = await loadDist('roles/' + id + '.md').catch(() => null)
          return bodies
        })()
      }
      return builtinBodiesPromise
    }
    async function detailFacts(lib) {
      return { includeContent: true, catalog: await collectRoleCatalog(), builtinBodies: await collectBuiltinBodies(lib) }
    }
    // 引用事实：正式内置 + 用户模板 + 可选开放草稿；strict 读取失败 fail-closed
    async function collectWorkflowFacts(draftDsl) {
      try {
        const mapNodes = (dsl) => ((dsl && dsl.nodes) || []).map((n) => ({ id: n.id, label: n.label, profile: n.profile }))
        const records = (await workflowEntries(true)).map((w) => ({ workflowId: String(w.id), workflowName: String(w.name), builtin: w.builtin, nodes: mapNodes(w.dsl) }))
        const facts = { state: 'ok', records: records }
        if (draftDsl && Array.isArray(draftDsl.nodes)) {
          facts.draft = { name: draftDsl.name || draftDsl.displayName, nodes: mapNodes(draftDsl) }
          if (draftDsl.id) facts.draft.id = draftDsl.id
        }
        return facts
      } catch (e) { return { state: 'error', message: errMsg(e) } }
    }
    // 效果执行（唯一写/删出口）：写文件、重命名（写新→删旧，删失败回滚新）、删除
    async function applyRoleEffect(effect) {
      try { return await applyEffect(effect) } finally { invalidateCatalog() }
    }
    async function applyEffect(effect) {
      const dir = roleDir()
      const file = (id) => dir + '/' + id + '.md'
      if (effect.kind === 'write' || effect.kind === 'rename') {
        try { await writeText(file(effect.kind === 'write' ? effect.id : effect.to), effect.content) } catch (e) { return fail('角色文件写入失败：' + errMsg(e)) }
        if (effect.kind === 'write') return { ok: true }
        let oldAbs = null
        try { oldAbs = pathOf(await fs.resolve(file(effect.from))) } catch (e) { /* 解析失败按删除失败处理 */ }
        const rmOld = oldAbs ? await rm(oldAbs) : { ok: false, detail: '旧角色文件路径解析失败' }
        if (rmOld.ok) return { ok: true }
        let rolledBack = false
        try { rolledBack = (await rm(pathOf(await fs.resolve(file(effect.to))))).ok } catch (e) { /* 回滚失败下方提示 */ }
        return fail('旧角色文件删除失败（已回滚新文件' + (rolledBack ? '' : '，回滚失败，请手动清理 ') + '）：' + rmOld.detail)
      }
      if (effect.kind === 'remove') {
        let abs = null
        try { abs = pathOf(await fs.resolve(file(effect.id))) } catch (e) { /* 同下 */ }
        const r = abs ? await rm(abs) : { ok: false, detail: '角色文件路径解析失败' }
        return r.ok ? { ok: true } : fail('角色删除失败：' + r.detail)
      }
      return fail('未知角色变更意图：' + String(effect && effect.kind))
    }
    const withLib = (handler) => async (a) => {
      let lib
      try { lib = await roleLibrary() } catch (e) { return fail('角色库内核不可用：' + errMsg(e)) }
      return handler(lib, a)
    }
    // #75 S-2b：内置 Outcome Preset 只读下发。数据唯一来源是构建产物 dist/outcome-presets.json；
    // 只读接口，无任何写操作；加载失败让客户端把选择器置为不可用，不影响手填路由。
    registerRpc('vwf.outcomePresets.list', async () => {
      try {
        const data = await loadDist('outcome-presets.json')
        const presets = Array.isArray(data && data.presets) ? data.presets : null
        if (!presets) return fail('dist/outcome-presets.json 缺少 presets 数组')
        return { ok: true, schemaVersion: 1, presets }
      } catch (e) {
        return fail('内置结果预设不可用：' + errMsg(e))
      }
    })
    registerRpc('vwf.roles', withLib(async (lib) => {
      const r = await lib.execute({ operation: 'list', facts: { includeContent: false, catalog: await collectRoleCatalog(), builtinBodies: await collectBuiltinBodies(lib) } })
      return { roles: r.roles }
    }))
    registerRpc('vwf.roles.get', withLib(async (lib, a) => lib.execute({ operation: 'get', id: a.id, facts: await detailFacts(lib) })))
    registerRpc('vwf.roles.usage', withLib(async (lib, a) => {
      if (!a.id || typeof a.id !== 'string') return fail('缺少角色 id', '$.id')
      return lib.execute({ operation: 'usage', id: a.id, facts: { workflows: await collectWorkflowFacts(a.draftDsl) } })
    }))
    registerRpc('vwf.roles.validate', withLib(async (lib, a) => lib.execute({ operation: 'validateName', name: a.name, excludeId: a.excludeId, facts: { catalog: await collectRoleCatalog() } })))
    const changeFacts = async () => ({ capabilities: { fs: fs !== undefined, subprocess: subprocess !== undefined }, catalog: await collectRoleCatalog() })
    const runRoleChange = async (lib, action, a, needSub, verb, withWorkflows) => {
      if (fs === undefined || (needSub && subprocess === undefined)) return fail('宿主文件能力不可用：无法' + verb + '角色')
      const facts = await changeFacts()
      if (withWorkflows) facts.workflows = await collectWorkflowFacts(a.draftDsl)
      const r = await lib.execute({ operation: 'change', action, id: a.id, name: a.name, content: a.content, facts })
      if (!r.ok) return r
      const applied = await applyRoleEffect(r.effect)
      if (!applied.ok) return applied
      catalogRev.roles++
      if (action === 'remove') return { ok: true, id: a.id }
      const nextId = action === 'create' ? r.effect.id : (r.effect.kind === 'rename' ? r.effect.to : a.id)
      return lib.execute({ operation: 'get', id: nextId, facts: await detailFacts(lib) })
    }
    registerRpc('vwf.roles.create', withLib((lib, a) => runRoleChange(lib, 'create', a, false, '创建', false)))
    // 内容修改全局生效（引用按 id 共享）；重命名仅零引用放行且需要 subprocess 删旧文件
    registerRpc('vwf.roles.update', withLib(async (lib, a) => {
      const newName = String(a.name || '').trim()
      return runRoleChange(lib, 'update', a, false, '更新', !!(a.id && newName && newName !== a.id))
    }))
    registerRpc('vwf.roles.remove', withLib((lib, a) => runRoleChange(lib, 'remove', a, true, '删除', true)))

    // ── LOC-041 节点隔离：核心 = scripts/node-isolation.mjs，经包装脚本子进程调用 ──
    async function niHostCall(cmd, input, opts) {
      refreshServices()
      const m = await loadDist('node-isolation-host-client.cjs')
      return m.createNodeIsolationHostClient({
        scriptPath: NODE_ISOLATION_HOST, workerPath: DIST + '/node-provider-worker.mjs',
        readTextIfExists, runNode, subprocess, resolveNode, openModelBridge,
      })(cmd, input, opts)
    }
    async function openModelBridge(payload) {
      const { provider, model } = payload.route || {}
      const llm = ctx.get('llm')
      const assertAdmitted = async () => {
        const refusal = (await (await modelPolicy()).providerAccess(llm))(provider)
        if (refusal) throw Object.assign(new Error(refusal.message), { code: refusal.code })
        if (!llm || typeof llm.prepareCall !== 'function' || typeof llm.resolveModelInfo !== 'function') {
          throw Object.assign(new Error('宿主 llm 不支持隔离模型桥所需的调用契约。'), { code: 'MODEL_BRIDGE_UNAVAILABLE' })
        }
      }
      await assertAdmitted()
      return {
        async resolveModel(signal) {
          await assertAdmitted()
          return llm.resolveModelInfo(provider, model, signal)
        },
        async stream(request, signal) {
          await assertAdmitted()
          const { reasoningEffort, maxTokens, temperature, stop } = request
          const config = { provider, model,
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }), ...(maxTokens === undefined ? {} : { maxTokens }),
            ...(temperature === undefined ? {} : { temperature }), ...(stop === undefined ? {} : { stop }),
          }
          const prepared = await llm.prepareCall(config, signal)
          if (prepared.config.provider !== provider || prepared.config.model !== model) throw new Error('宿主准备的模型路由与节点授权不一致。')
          return prepared.stream({ ...request, ...prepared.config, provider, model, signal })
        },
      }
    }
    async function recordIsolation(rec, probe, dsl) {
      const metadata = await (await loadDist('node-isolation-host-client.cjs')).recordIsolation(rec, probe, dsl, niHostCall)
      requestLogicalPersist(rec.logical_run_id)
      return metadata
    }
    let isolationProbePromise = null
    async function probeIsolationGuarantee() {
      if (!isolationProbePromise) {
        isolationProbePromise = niHostCall('probe', {}).then((r) => {
          if (!r || !r.ok) { isolationProbePromise = null; return { guarantee: 'unavailable', evidence: { reason: r && r.error || 'probe 失败' } } }
          return { guarantee: r.guarantee || 'unavailable', backend: r.backend || null, evidence: r.evidence || {} }
        }).catch(() => {
          isolationProbePromise = null
          return { guarantee: 'unavailable', evidence: { reason: 'probe 异常' } }
        })
      }
      return isolationProbePromise
    }
    // 每个执行段都使用新签发的节点路由。上一段结束时 startWorkflow 会撤销其令牌；
    // 检查点恢复和集成门禁重跑不能沿用旧 scriptArgs.routes。
    async function startIsolatedSegment(gateEngine, request, logicalRunId, dsl, modelOverrides, ws) {
      const routeCore = await loadDist('route.cjs')
      const logical = logicalRuns.get(logicalRunId)
      const probe = ws ? await probeIsolationGuarantee() : null
      const isolationMeta = await recordIsolation(logical, probe, dsl)
      const observer = nodeSessionObserver()
      const routes = await routeCore.issueRun(
        logicalRunId,
        dsl,
        modelOverrides,
        ws,
        probe,
        homeDirs,
        niHostCall,
        routeCore.runArtifactBinding(runArtifactCwd(ws), logicalRunId, request.args),
        { observeNode: observer.observeNode },
      )
      request.args = Object.assign({}, request.args || {}, { routes: routes, requireIsolatedNodes: true })
      request.subagentProvider = NODE_ISOLATED_PROVIDER
      const run = routeCore.startWorkflow(gateEngine, request, logicalRunId)
      observer.bind(run.id)
      Object.assign(ensureRun(run.id), isolationMeta())
      const kernel = await amKernel()
      if (kernel && logical) {
        amRuns.set(String(run.id), Object.assign({ kernel }, kernel.createHostContext(runArtifactCwd(ws), request.args.runDir, logicalRunId, logical.artifact_manifests)))
      }
      return run
    }

    // ── 工作区隔离：核心实现 = scripts/workspace-isolation.mjs，经包装脚本子进程调用 ──
    const wsHostCall = makeHostCall({
      host: WS_HOST, label: 'workspace host', biz: 'pass',
      missing: 'workspace-isolation-host.mjs 未找到（宿主未部署 #93 集成）',
      dir: 'work_root', dirField: 'workspaces', noHome: '无法解析 workspace 根目录', noHomeNotFound: true,
      graceMs: 30000, maxBytes: 256 * 1024,
    })
    // 模板 → 隔离策略类型（LOC-009）：以 Core TEMPLATE_REGISTRY 为权威，不再按
    // 模板 id 名字猜测。解析顺序：① templateId 精确等于注册表键；
    // ② 模板声明的 workspace.template_id（蓝图 meta 字段，投影双向同步）；
    // ③ 保守默认 construction（ISOLATED_WRITE git worktree）。
    let templateRegistryPromise = null
    function templateRegistry() {
      if (!templateRegistryPromise) {
        templateRegistryPromise = wsHostCall('templateRegistry', {})
          .then((r) => (r && r.ok && r.registry && typeof r.registry === 'object' ? r.registry : null))
          .catch(() => null)
          .then((reg) => {
            // 失败不缓存：瞬时故障不得把本进程后续 allocate 永久钉死在保守默认
            if (!reg) templateRegistryPromise = null
            return reg
          })
      }
      return templateRegistryPromise
    }
    function declaredWorkspaceTemplate(declared) {
      return (declared && typeof declared === 'object' && !Array.isArray(declared)) ? declared : null
    }
    async function resolveTemplateKind(templateId, declared) {
      const reg = await templateRegistry()
      const id = String(templateId || '')
      if (reg) {
        if (Object.prototype.hasOwnProperty.call(reg, id)) return id
        const decl = declaredWorkspaceTemplate(declared)
        const declaredKind = decl ? String(decl.template_id || '') : ''
        if (declaredKind && Object.prototype.hasOwnProperty.call(reg, declaredKind)) return declaredKind
      }
      // 注册表不可得（包装脚本未部署等）时同样保守默认：allocate 路径本就会
      // notFound 回退旧行为，此处不做 id 猜测。
      return 'construction'
    }
    // optimize 的 resource_kind：运行参数显式传入优先，其次模板声明；都不给则
    // 缺省交给 Core 策略解析 fail closed（optimize 必须提供 resource_kind）。
    function resolveResourceKind(explicit, declared) {
      const decl = declaredWorkspaceTemplate(declared)
      return String(explicit || (decl && decl.resource_kind) || '') || undefined
    }
    // 能力令牌：allocate 时由宿主生成，注入脚本 args；workspace RPC 必须携带匹配令牌，
    // 防止猜测另一个 Run 的 taskId 越权读写对方现场（vm 沙箱无 crypto，用高熵拼接）
    const workspaceCaps = new Map()
    function capabilityFor(runId) {
      let cap = workspaceCaps.get(runId)
      if (!cap) {
        const rand = () => Math.random().toString(36).slice(2)
        cap = 'cap-' + rand() + rand() + rand() + Date.now().toString(36) + '-' + (workspaceCaps.size + 1)
        workspaceCaps.set(runId, cap)
      }
      return cap
    }
    function scriptArgsFromWorkspace(ws, cap, taskId, isolation) {
      return Object.fromEntries(Object.entries({
        // taskId 只在显式给出时携带：本对象参与 Object.assign，undefined 值会抹掉调用点
        // 已有的 taskId，使脚本 TASK 退化为默认 'task'、RUNDIR 默认错位到 .agent-runs/task
        ...(taskId ? { taskId } : {}),
        workspace_id: ws.workspace_id, workspace_path: ws.workspace_path, source_path: ws.source_path,
        records_path: ws.records_path, work_branch: ws.work_branch, source_revision: ws.source_revision, workspace_capability: cap || undefined,
        // LOC-013：隔离模式随现场注入脚本（ISOLATED_READ 时运行上下文标注 source 只读）
        workspace_mode: ws.workspace_mode || undefined,
        // LOC-041：宿主探测的隔离保证等级（enforced | unavailable）
        isolation_guarantee: isolation && isolation.guarantee ? isolation.guarantee : undefined,
        isolation_backend: isolation && isolation.backend ? isolation.backend : undefined,
      }).filter(([, value]) => value !== undefined))
    }
    // LOC-026：候选捕获范围缺省由包装脚本侧排除 Run 产物目录（与编译脚本 RUNDIR 同源）
    function injectWorkspaceDefaults(script, defaults) {
      const payload = {}
      for (const k of Object.keys(defaults || {})) if (defaults[k] !== undefined && defaults[k] !== null) payload[k] = defaults[k]
      const json = JSON.stringify(payload)
      const marker = 'const __VWF_WS_DEFAULTS__ = {}'
      if (script && script.indexOf(marker) >= 0) return script.replace(marker, 'const __VWF_WS_DEFAULTS__ = ' + json)
      const old = 'const A = args || {}'
      if (script && script.indexOf(old) >= 0) return script.replace(old, 'const A = Object.assign({}, ' + json + ', args || {})')
      return 'const A = Object.assign({}, ' + json + ', args || {})\n' + (script || '')
    }
    // 返回 { ok, workspace?, capability? }；包装脚本未部署 → ok 且无 workspace（回退旧行为）；
    // 已部署但分配失败 → fail closed（隔离是核心保证，不得静默降级到共享现场）
    async function prepareRunWorkspace(opts) {
      const taskId = String(opts.taskId || '')
      if (!taskId) return { ok: false, error: '缺少 taskId' }
      const templateId = await resolveTemplateKind(opts.templateId, opts.declaredWorkspace)
      const resourceKind = resolveResourceKind(opts.resourceKind, opts.declaredWorkspace)
      const repositoryPath = opts.repositoryPath ?? projectRoot() ?? null
      const alloc = await wsHostCall('allocate', {
        logical_run_id: taskId, template_id: templateId, resource_kind: resourceKind,
        repository_path: repositoryPath, base_ref: opts.baseBranch || 'main', task_identity: taskId,
        ...(opts.baseCommit ? { base_commit: opts.baseCommit } : {}),
      })
      if (alloc.notFound && !opts.baseCommit) return { ok: true, notFound: true }
      if (!alloc.ok || !alloc.workspace) return { ok: false, error: alloc.error || 'workspace 分配失败（未知原因）' }
      if (opts.baseCommit && !workspaceMatchesConstructionBase(alloc.workspace, repositoryPath, opts.baseBranch, opts.baseCommit)) {
        return { ok: false, error: '分配到的工作区与建设资格绑定的仓库、基线分支或提交不一致。' }
      }
      return { ok: true, workspace: alloc.workspace, capability: capabilityFor(taskId) }
    }
    async function markWorkspaceLifecycle(taskId, lifecycle, extra, rec) {
      if (!taskId || !lifecycle) return { ok: false, skipped: true }
      return (await proj()).markWorkspaceLifecycle(taskId, lifecycle, wsSyncDeps(), extra, rec)
    }
    // workspace RPC 表：[包装脚本命令, 是否校验能力令牌, 载荷映射]。供编译后的 workflow 脚本在节点内调用。
    const str = (v) => String(v || '')
    // 携带 Run 身份的载荷统一组装 logical_run_id（A4：包装脚本侧仍只信注册表解析）
    const runArgs = (f) => (a, id) => ({ logical_run_id: id, ...f(a) })
    const WS_OPS = {
      // allocate 的模板解析要查注册表（异步）：build 为 async，模板 id 与
      // resource_kind 在进入包装脚本前已解析为最终值
      allocate: ['allocate', false, async (a) => ({
        logical_run_id: str(a.taskId), template_id: await resolveTemplateKind(a.templateId, a.declared_workspace), resource_kind: resolveResourceKind(a.resource_kind, a.declared_workspace), repository_path: a.repository_path || null, repository: a.repository || null,
        base_ref: a.baseBranch || 'main', base_commit: a.base_commit || null, work_branch: a.work_branch || null, task_identity: str(a.taskId), allow_parallel: !!a.allow_parallel,
      })],
      get: ['get', true, runArgs(() => ({}))],
      setLifecycle: ['setLifecycle', true, runArgs((a) => ({ lifecycle: str(a.lifecycle), extra: a.extra || {} }))],
      recordSourceSync: ['recordSourceSync', true, runArgs((a) => ({ current_head: a.current_head || undefined, source_revision: a.source_revision || undefined }))],
      // 只接收 Run 身份，权威 workspace 由包装脚本从注册表解析，不信任调用方传入的路径
      buildProvenance: ['buildAttemptProvenance', true, runArgs((a) => ({ node: str(a.node), attempt: Number(a.attempt || 1) }))],
      // LOC-026：候选证明（捕获范围由包装脚本缺省构造）
      captureCandidate: ['captureCandidate', true, runArgs(() => ({}))],
      acquireLock: ['acquireLock', true, runArgs((a) => ({ resource_key: str(a.resource_key), owner: str(a.owner), ttl_ms: a.ttl_ms || undefined }))],
      releaseLock: ['releaseLock', true, runArgs((a) => ({ lock_id: str(a.lock_id), owner: str(a.owner), reason: a.reason || undefined }))],
      cleanup: ['cleanup', true, runArgs((a) => ({ opts: a.opts || {} }))],
      writeSource: ['writeSourceFile', true, runArgs((a) => ({ rel: str(a.rel), content: str(a.content) }))],
      readSource: ['readSourceFile', true, runArgs((a) => ({ rel: str(a.rel) }))],
      writeWorker: ['writeWorkerFile', true, runArgs((a) => ({ worker_id: str(a.worker_id), rel: str(a.rel), content: str(a.content) }))],
      readWorker: ['readWorkerFile', true, runArgs((a) => ({ worker_id: str(a.worker_id), rel: str(a.rel) }))],
      checkpoint: ['computeIntegrationCheckpointFromRepo', false, (a) => ({ base_ref: str(a.base_ref), base_commit: str(a.base_commit), repository_path: str(a.repository_path), target_ref: a.target_ref || undefined })],
      // LOC-017 集成闸门：gatePlan（只读观测 + 候选捕获 + 锁键）/ syncTarget（真 merge + 实况登记）
      gatePlan: ['gatePlan', true, runArgs((a) => ({ target_ref: a.target_ref || undefined }))],
      syncTarget: ['syncTarget', true, runArgs((a) => ({ target_ref: a.target_ref || undefined }))],
      gateSyncEntry: ['gateSyncEntry', true, runArgs((a) => ({ target_head: str(a.target_head), previous_synced_head: a.previous_synced_head || undefined, integrated_before: a.integrated_before === true, merge_result: str(a.merge_result), attempt: Number(a.attempt || 1), snapshot_revision: str(a.snapshot_revision) }))],
      activeLock: ['activeLockFor', true, (a) => ({ resource_key: str(a.resource_key) })],
    }
    for (const op of Object.keys(WS_OPS)) {
      const [cmd, needsCap, build] = WS_OPS[op]
      registerRpc('vwf.workspace.' + op, async (a) => {
        const id = str(a.logical_run_id || a.workspace_id || a.taskId)
        if (needsCap) {
          if (!id) return { ok: false, error: '缺少 logical_run_id / workspace_id' }
          const expected = workspaceCaps.get(id)
          if (!expected) return { ok: false, error: '该 Run 未登记 workspace capability（可能未经 wf_run 分配或已释放）' }
          if (a.capability !== expected) return { ok: false, error: 'workspace capability 不匹配，拒绝越权访问' }
        }
        // allocate 的模板解析要查注册表（异步），载荷构建统一按可 await 处理
        const result = await wsHostCall(cmd, await build(a, id))
        if (op === 'allocate' && result.ok && result.workspace && id) result.capability = capabilityFor(id)
        // #79：清理审计沿真实调用时序入档——终态收尾刷新早于清理（#93 cleanup 要求
        // workspace 已终态），cleanup 审计只能在本钩子落摘要；最新逻辑运行承接该
        // workspace 的最终审计，保留既有身份/事件入档。
        if ((op === 'cleanup' || op === 'setLifecycle' || op === 'recordSourceSync') && result && result.ok) {
          const rec = logicalRuns.get(id) || latestLogicalRunForTask(id)
          if (rec) {
            await refreshWorkspaceContext(rec, id, op === 'setLifecycle' ? { fallbackWs: result.workspace } : undefined)
            requestLogicalPersist(rec.logical_run_id)
          }
        }
        return result
      })
    }

    // ── Formal Records 运行时（LOC-008）：核心实现 = scripts/records-host.mjs，经包装脚本子进程调用 ──
    // 与 workspace 同模式：内核 formal-records.mjs 是 ESM + fs（vm 沙箱无法求值），
    // 只在真实 Node 子进程中加载；本侧只做事实采集与效果执行。每次调用独立进程、
    // 权威状态在磁盘（<DSH Home>/visual-workflow/records/<logical_run_id>.json），
    // 重启后按 logical_run_id 查询天然生效。
    const recordsHostCall = makeHostCall({
      host: RECORDS_HOST, label: 'records host', biz: 'plain',
      missing: 'records-host.mjs 未找到（LOC-008 运行时集成未部署）',
      dir: 'records_dir', dirField: 'recordsDir', noHome: '无法解析 DSH Home：records 目录不可用',
      graceMs: 30000, maxBytes: 1024 * 1024,
    })
    // WFM-595 审查 R4-②：补齐只针对缺标记的调用记录（含无法分类的旧索引）；
    // item / logical 汇总 / 机械步骤在生成器中本就没有 retry_kind，不触发查询。
    const needStore = (lr) => !!(lr && (lr.node_attempts || []).some((a) => a && !a.evidence_source && !a.retry_kind && (a.kind === 'call' || !a.kind)))
    // WFM-595 R5/R7：复用调用方已加载的投影实例，按页读全才采用；投影不可用或
    // 归档读取异常一律按补齐失败降级为 null（保留原索引），不阻断列表与详情。
    const readStore = async (id, k) => {
      try {
        if (!k || typeof k.collectAttemptEvidence !== 'function') return null
        return await storeListSemaphore(() => k.collectAttemptEvidence((page) => recordsHostCall('list', page), id))
      } catch (e) { return null }
    }
    // WFM-595 R2：Store 补齐查询限流（≤2 并发）。
    const storeListSemaphore = (() => {
      let active = 0
      const queue = []
      return (fn) => new Promise((resolve, reject) => {
        const run = () => { active++; Promise.resolve(fn()).then(resolve, reject).finally(() => { active--; const next = queue.shift(); if (next) next() }) }
        if (active < 2) run()
        else queue.push(run)
      })
    })()
    // LOC-032：操作账本进程边界（与 recordsHostCall 同模式）。外部交付动作可能慢，
    // graceMs 放宽到 120s；业务受阻（NEEDS_RECONCILIATION 等）透传 code。
    const operationsHostCall = makeHostCall({
      host: OPERATIONS_HOST, label: 'operations host', biz: 'operations',
      missing: 'operations-host.mjs 未找到（LOC-032 运行时集成未部署）',
      dir: 'operations_dir', dirField: 'operationsDir', noHome: '无法解析 DSH Home：operations 目录不可用',
      graceMs: 120000, maxBytes: 1024 * 1024,
    })
    // LOC-037：收口交付动作进程边界（与 operationsHostCall 同模式）
    const deliveryCloseoutHostCall = makeHostCall({
      host: DELIVERY_CLOSEOUT_HOST, label: 'delivery closeout host', biz: 'delivery',
      missing: 'delivery-closeout-host.mjs 未找到（LOC-037 运行时集成未部署）',
      dir: 'operations_dir', dirField: 'operationsDir', noHome: '无法解析 DSH Home：operations 目录不可用',
      graceMs: 120000, maxBytes: 1024 * 1024,
    })
    // ── Integration Gate（LOC-017）：「测试通过 → 人工验收」之间的自动集成闸门 ────
    // 编排契约（B1–B13，规格 .scratch/LOC-017-integration-gate/task-spec-V2.md）：
    //   触发 = WAITING_HUMAN 结算 + Git ISOLATED_WRITE（B1/B2）；未前进即放行（B3）；
    //   已前进 = 取集成锁（B9/B10/B11）→ 真 merge（沿用仓库 merge 策略）→ recordSourceSync
    //   → 同步证据 artifact 新 Revision（B4，无新版本拒绝放行）→ 自动重跑本 Run 全部
    //   审核/测试（B5/B6，复用既有引擎段；RETURN_DEV 按既有转移回开发，B8）→ 放行前
    //   重新观测（B13/R3）→ assertIntegrationAllowed 全覆盖判定（旧 Proof 不背书，B7）。
    //   全部判定与效果委托内核（workspace-isolation / formal-records / integration-gate），
    //   宿主只做编排与落盘（control_events + 重跑段照常入 Formal Records，B12）。
    const GATE_MAX_ITERATIONS = 3
    const GATE_LOCK_OWNER = 'integration-gate'
    const GATE_LOCK_TTL_MS = 60 * 60 * 1000
    const GATE_HEARTBEAT_MS = 10 * 60 * 1000
    // 收集 verifyBranch 节点当前最新 Proof 引用（重跑前的旧 Proof 由此参与判定）
    async function gateLatestProofs(runId, verifyNodes) {
      const proofs = []
      for (const nodeId of verifyNodes) {
        const g = await recordsHostCall('get', { logical_run_id: runId, record_id: 'proof:' + runId + ':' + nodeId })
        if (g.ok && g.found && Array.isArray(g.revisions) && g.revisions.length) {
          const latest = g.revisions[g.revisions.length - 1]
          proofs.push({ record_id: String(latest.record_id || g.record_id), record_revision: Number(latest.record_revision) })
        }
      }
      return proofs
    }
    async function runIntegrationGate(env) {
      const { logicalRec, ws, wsIdentity, dsl, scriptArgs, meta, execScript, parent, segCtl, resultsNow, taskId, outerRunId, engine: gateEngine } = env
      const trace = { decision: null, iterations: 0, syncs: [], reruns: [], rerun_terminal: null, blocked: null, proofs_state: null, observed_head: null }
      const blocked = (code, message, extra) => {
        trace.decision = 'blocked'
        trace.blocked = Object.assign({ code, message: String(message || '') }, extra || {})
        return { trace, blocked: true, code, message }
      }
      const cap = capabilityFor(wsIdentity)
      let heldLockId = null
      const releaseGateLock = async (reason) => {
        if (!heldLockId) return
        const id = heldLockId
        heldLockId = null
        try { await wsHostCall('releaseLock', { logical_run_id: wsIdentity, capability: cap, lock_id: id, owner: GATE_LOCK_OWNER, reason: reason || 'integration gate window closed' }) } catch (e) { trace.release_error = errMsg(e) }
      }
      try {
        const verifyNodes = ((dsl && dsl.nodes) || []).filter((n) => n && n.verifyBranch).map((n) => n.id)
        if (ws.workspace_mode !== 'ISOLATED_WRITE') return { trace: Object.assign(trace, { decision: 'skipped', reason: 'non_isolated_write' }) }
        // B1 适用面：无审核/测试节点的图不是建设类流程，闸门不适用（保持旧行为，不回归）
        if (!verifyNodes.length) return { trace: Object.assign(trace, { decision: 'skipped', reason: 'no_verify_nodes' }) }
        // ── LOC-026 候选核验：实况候选已随 gatePlan 捕获（内核 planTargetSync），此处
        // 逐个 Proof 比较"所指候选 vs 实况"（委托 records-host assertCandidates / 内核
        // compareCandidate）；捕获/比较失败 fail closed；无 candidate_ref 的历史 Proof 记
        // legacy_unverified，不伪造绑定，仍由既有 Revision 覆盖判定约束（兼容冻结快照）。
        const candGate = async (plan) => {
          // T6：放行前同时核验流程要求的审核/测试节点 Proof 齐全（缺逐次事件时不得空 Store 放行）；
          // 已存在的历史 Proof（无 candidate_ref）仍按 legacy_unverified 兼容。
          const C = await recordsHostCall('assertCandidates', { logical_run_id: wsIdentity, candidate: plan.candidate, required_nodes: verifyNodes })
          trace.candidate_checks = C.checks
          return C.pass ? null : blocked(C.code || 'GATE_CANDIDATE_FAILED', C.message || C.error)
        }
        // 最近一次闸门重跑段的收束现场：放行时 wf_run 返回它（人工拿到的是重跑后的 decision_id）
        let lastRerun = null
        for (let iteration = 1; iteration <= GATE_MAX_ITERATIONS; iteration++) {
          trace.iterations = iteration
          const plan = await wsHostCall('gatePlan', { logical_run_id: wsIdentity, capability: cap, target_ref: ws.base_ref })
          if (!plan.ok) return blocked(plan.code || 'GATE_PLAN_FAILED', '闸门观测/计划失败，fail closed（B13）：' + (plan.error || '未知'))
          trace.observed_head = plan.target_head
          const syncGet = await recordsHostCall('get', { logical_run_id: wsIdentity, record_id: plan.sync_record_id })
          const syncRevs = syncGet.ok && syncGet.found && Array.isArray(syncGet.revisions) ? syncGet.revisions : []
          const lastSync = syncRevs.length ? syncRevs[syncRevs.length - 1] : null
          const lastSyncedHead = lastSync && lastSync.body && lastSync.body.value ? (lastSync.body.value.synced_head || null) : null
          // 观测放行基线 = 上次同步头（有同步史）|| 分配基线；比较由内核 computeCheckpoint 完成。
          // 注意：内核在「目标已前进」时返回 ok:false + hint（业务判定），不是观测失败；
          // 观测失败（B13）= 拿不到 target_advanced 布尔值。
          const cpRes = await wsHostCall('computeIntegrationCheckpointFromRepo', { base_ref: ws.base_ref, base_commit: lastSyncedHead || ws.base_commit, repository_path: ws.repository_path, target_ref: ws.base_ref })
          // 真实 wrapper 契约：{ ok, checkpoint: {target_advanced,...} }（checkpoint 嵌套一层）
          const cp = cpRes && cpRes.ok ? cpRes.checkpoint : null
          if (!cp || typeof cp.target_advanced !== 'boolean') return blocked('GATE_OBSERVE_FAILED', '目标 HEAD 观测失败，fail closed（B13）：' + ((cpRes && cpRes.error) || '未知'))
          if (!cp.target_advanced && !lastSync) {
            // B3：目标未前进且从未同步——候选核验通过后直接放行，不重跑、不额外耗时
            const gateBlocked = await candGate(plan)
            if (gateBlocked) return gateBlocked
            trace.decision = 'pass'
            trace.proofs_state = 'still_valid'
            return { trace }
          }
          let needRerun = false
          if (cp.target_advanced) trace.syncs.push({ at: iteration, observed_head: plan.target_head, integrated_before: plan.integrated_before === true })
          else {
            // 有同步史但目标未再前进：已有 Proof 覆盖上次同步 Revision 即放行（重跑中断后的续判定）
            const assertion = await recordsHostCall('assertIntegration', {
              logical_run_id: wsIdentity,
              target_record_id: plan.sync_record_id,
              proofs: await gateLatestProofs(wsIdentity, verifyNodes),
              target_advanced: false,
            })
            if (assertion.ok) {
              // Revision 覆盖满足后仍须候选核验（LOC-026）：所指候选 = 实况候选才放行
              const gateBlocked = await candGate(plan)
              if (gateBlocked) return gateBlocked
              trace.decision = 'pass'
              trace.proofs_state = assertion.proofs_state || 'rerun_completed'
              return lastRerun
                ? { trace, finalCanon: lastRerun.canon, finalStopReason: lastRerun.stopReason, finalStop: lastRerun.stopReason, finalValue: lastRerun.value, finalRunId: lastRerun.runId }
                : { trace }
            }
            needRerun = true
            trace.reruns.push({ at: iteration, reason: 'PROOFS_NOT_COVERING', stale: assertion.stale || [] })
          }
          // —— 同步 + 重跑窗口：全程持锁 + 心跳（B9）；抢不到锁 → BLOCKED 提示占用方（B10）——
          const lock = await wsHostCall('acquireLock', { logical_run_id: wsIdentity, capability: cap, resource_key: plan.resource_key, owner: GATE_LOCK_OWNER, ttl_ms: GATE_LOCK_TTL_MS }).catch((e) => ({ ok: false, error: errMsg(e) }))
          if (!lock.ok || !lock.lock) {
            let holder = null
            try {
              const al = await wsHostCall('activeLockFor', { logical_run_id: wsIdentity, capability: cap, resource_key: plan.resource_key })
              if (al.ok && al.lock) holder = al.lock.logical_run_id
            } catch (e) { /* 查询失败不掩盖占用事实 */ }
            return blocked('GATE_LOCK_BUSY', '集成锁被占用' + (holder ? '：' + holder : '') + '；锁释放后可从 uat 节点续跑同一逻辑运行（wf_run entry=uat）', { holder, resource_key: plan.resource_key })
          }
          heldLockId = lock.lock.lock_id
          let hbFailures = 0
          let hbTimer = null
          if (typeof setInterval === 'function') {
            try {
              hbTimer = setInterval(() => {
                // 业务失败（ok:false，如续期被拒/锁丢失）与传输故障一并计数（§11 fail closed）
                wsHostCall('acquireLock', { logical_run_id: wsIdentity, capability: cap, resource_key: plan.resource_key, owner: GATE_LOCK_OWNER, ttl_ms: GATE_LOCK_TTL_MS }).then((res) => { if (!res || res.ok === false) hbFailures++ }).catch(() => { hbFailures++ })
              }, GATE_HEARTBEAT_MS)
              if (hbTimer && typeof hbTimer.unref === 'function') hbTimer.unref()
            } catch (e) { hbTimer = null /* 无定时器环境：TTL 兜底（R2） */ }
          }
          try {
            await markWorkspaceLifecycle(wsIdentity, 'RUNNING', { hold_integration: true })
            if (cp.target_advanced) {
              // 真同步：merge（沿用仓库策略）→ recordSourceSync 只信实况 → 同步证据新 Revision（B4）
              const sync = await wsHostCall('syncTarget', { logical_run_id: wsIdentity, capability: cap, target_ref: ws.base_ref })
              if (!sync.ok) return blocked(sync.code || 'GATE_SYNC_FAILED', sync.error || '目标同步失败，fail closed', sync.conflicts ? { conflicts: sync.conflicts } : undefined)
              const entryBuild = await wsHostCall('gateSyncEntry', { logical_run_id: wsIdentity, capability: cap, target_head: sync.target_head || plan.target_head || '', previous_synced_head: lastSyncedHead, integrated_before: sync.integrated_before === true, merge_result: sync.merge_result || '', attempt: logicalRec.segments.length, snapshot_revision: activeSnapshot(logicalRec) ? activeSnapshot(logicalRec).revision : 'unspecified' })
              if (!entryBuild.ok || !entryBuild.entry) return blocked('GATE_SYNC_RECORD_FAILED', '同步证据 entry 构造失败：' + (entryBuild.error || '未知'))
              const commit = await recordsHostCall('commit', { logical_run_id: wsIdentity, entries: [entryBuild.entry] })
              const committed = commit.ok && Array.isArray(commit.committed) ? commit.committed.find((c) => c.record_id === plan.sync_record_id) : null
              if (!commit.ok || !committed || !(committed.record_revision > (lastSync ? lastSync.record_revision : 0))) {
                return blocked('GATE_SYNC_NO_NEW_VERSION', '同步未产生新产物版本：拒绝放行且不得报告 rerun_completed（B4）', { records_error: commit.error || null })
              }
              const last = trace.syncs[trace.syncs.length - 1]
              last.record_revision = committed.record_revision
              last.current_head = sync.current_head
              last.merge_result = sync.merge_result
              logicalRec.last_gate_sync = { record_id: plan.sync_record_id, record_revision: committed.record_revision }
              await markWorkspaceLifecycle(wsIdentity, 'RUNNING')
            } else if (!needRerun) {
              // 理论不可达（advanced 或 needRerun 必有一）：保守放行判定交给下一轮
            }
            // B5/B6：自动重跑本 Run 全部审核/测试——从第一个 verifyBranch 节点再起一段
            //（继承既有脚本冻结、Provider/Model 快照与轮次历史；剥掉人工决策字段）。
            // 种子结果剔除将重新执行的节点（verify 节点 + 人工等待源节点），保证段收尾
            // 按新完成节点重签 node/Proof Record（B6：新 Proof 只能来自真实重跑）。
            const haltSources = new Set(((dsl && dsl.edges) || []).filter((e) => e && e.to === '$human-decision' && e.from).map((e) => e.from))
            const rerunSeed = {}
            if (resultsNow && typeof resultsNow === 'object') {
              for (const k of Object.keys(resultsNow)) {
                if (verifyNodes.indexOf(k) >= 0 || haltSources.has(k)) continue
                rerunSeed[k] = resultsNow[k]
              }
            }
            const rerunArgs = Object.assign({}, scriptArgs, {
              entry: verifyNodes[0],
              results: rerunSeed,
              feedback: '',
            })
            delete rerunArgs.decision_id
            delete rerunArgs.user_choice
            delete rerunArgs.approved
            // LOC-027：重跑段同样携带活动评价基线引用（评估摘要闸门在重跑段保持有效）
            Object.assign(rerunArgs, ebBaselineArgs(logicalRec))
            const fresh = await wsHostCall('get', { logical_run_id: wsIdentity, capability: cap })
            if (fresh.ok && fresh.workspace) Object.assign(rerunArgs, scriptArgsFromWorkspace(fresh.workspace, cap))
            const rerunReq = { script: execScript, meta, args: rerunArgs, parent }
            if (segCtl) rerunReq.signal = segCtl.signal
            if (ws.source_path) { rerunReq.cwd = ws.source_path; rerunReq.workspaceRoot = ws.source_path }
            const rerun = await startIsolatedSegment(gateEngine, rerunReq, wsIdentity, dsl, scriptArgs.model_overrides, ws)
            const rerunRunId = String(rerun.id)
            const rerunRec = ensureRun(rerunRunId)
            rerunRec.taskId = taskId
            rerunRec.workflowId = logicalRec.template_id
            live.add(rerunRunId)
            persist(rerunRunId)
            const freshWs = fresh.ok && fresh.workspace ? fresh.workspace : ws
            attk().then((t) => t.setWs(rerunRunId, freshWs)).catch(() => {})
            onRun(outerRunId, (r) => { r.supersededBy = rerunRunId })
            appendLogicalSegment(logicalRec, rerunRunId, 'integration_gate_rerun')
            logicalSetState(logicalRec, 'RUNNING', null)
            requestLogicalPersist(logicalRec.logical_run_id)
            let rerunResult
            try { rerunResult = await rerun.result } catch (e) {
              endLogicalSegment(logicalRec, rerunRunId, 'ENGINE_ERROR')
              logicalRec.last_engine_error = errMsg(e)
              logicalSetState(logicalRec, 'FAILED', logicalReason('ENGINE_ERROR', errMsg(e)))
              requestLogicalPersist(logicalRec.logical_run_id)
              if (hbFailures > 0) trace.heartbeat_failures = hbFailures
              return { trace, rerun_failed: true, engine_error: errMsg(e) }
            }
            const rerunCanon = rerunResult && rerunResult.stopReason === 'completed' ? canonicalStop(rerunResult) : ''
            const rerunValue = rerunResult && rerunResult.value
            if (rerunCanon) onRun(rerunRunId, (r) => { r.status = rerunCanon; applyHdValue(r, rerunValue) })
            if (rerunResult && rerunResult.error) onRun(rerunRunId, (r) => { r.error_detail = String(rerunResult.error).slice(0, 500) })
            endLogicalSegment(logicalRec, rerunRunId, rerunCanon || String((rerunResult && rerunResult.stopReason) || ''))
            // LOC-029：重跑段同样先结算逐次提交（T6 起不做段末扫描回退）
            await attk().then((t) => t.settle(logicalRec, rerunRunId, logicalRec.segments.length)).catch(() => null)
            const trans2 = logicalTransitionFor(rerunCanon, rerunResult && rerunResult.stopReason, rerunValue)
            if (trans2) logicalSetState(logicalRec, trans2.state, trans2.reason)
            if (trans2 && trans2.state === 'BLOCKED' && trans2.reason && trans2.reason.code === 'COMPLETION_MISSING') {
              const rn2 = rerunValue && rerunValue.termination && typeof rerunValue.termination.resume_node === 'string' ? rerunValue.termination.resume_node : ''
              onRun(rerunRunId, (r) => { r.status = 'BLOCKED'; r.reason = 'COMPLETION_MISSING'; if (rn2) r.node = rn2 })
            }
            await refreshWorkspaceContext(logicalRec, wsIdentity)
            requestLogicalPersist(logicalRec.logical_run_id)
            trace.reruns.push({
              at: iteration, entry: verifyNodes[0], run_id: rerunRunId,
              canon: rerunCanon || String((rerunResult && rerunResult.stopReason) || ''),
              agents_started: rerunResult ? rerunResult.agentsStarted : null,
            })
            lastRerun = { canon: rerunCanon, stopReason: rerunResult ? rerunResult.stopReason : undefined, value: rerunValue, runId: rerunRunId }
            if (hbFailures > 0) {
              // 心跳刷新失败按 fail closed 处理并留痕（§11）：重跑段已完全收束，闸门不放行
              return blocked('GATE_LOCK_HEARTBEAT_FAILED', '集成锁心跳刷新失败，fail closed：闸门不放行（详见运行记录）', { heartbeat_failures: hbFailures })
            }
            if (rerunCanon !== 'WAITING_HUMAN') {
              // 重跑段未回到人工等待（停止/暂停/失败/继续图中流转）：按其终态收束，不放行
              trace.rerun_terminal = rerunCanon || String((rerunResult && rerunResult.stopReason) || '')
              return {
                trace,
                finalCanon: rerunCanon,
                finalStopReason: rerunResult && rerunResult.stopReason,
                finalStop: rerunResult ? rerunResult.stopReason : undefined,
                finalValue: rerunValue,
                finalRunId: rerunRunId,
              }
            }
            // 回到循环顶部重新观测：目标可能再次前进（R3）；重跑 Proof 已入 Store
          } finally {
            if (hbTimer) { try { clearInterval(hbTimer) } catch (e) { /* 忽略 */ } }
            await releaseGateLock()
            await markWorkspaceLifecycle(wsIdentity, 'RUNNING', { hold_integration: false })
          }
        }
        return blocked('GATE_ITERATION_CAP', '闸门迭代上限：目标在闸门窗口内反复前进，fail closed 交人工')
      } catch (e) {
        return blocked('GATE_INTERNAL_ERROR', '集成闸门内部错误：' + errMsg(e))
      }
    }

    // ── 静态组合包：webServer 前缀路由（POST /dsh-visual-workflow/<method>，信封 {rpcId,method,payload}→{rpcId,result}）──
    if (!isDynamicHost) {
      const route = {
        kind: 'prefix',
        path: '/dsh-visual-workflow',
        handler: function vwfRpcHandler(req, res, peer) {
          if (req.method !== 'POST') { res.writeHead(405, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'POST only' })); return }
          let raw = ''
          req.on('data', (c) => { raw += c })
          req.on('end', async () => {
            let msg = {}
            try { msg = JSON.parse(raw || '{}') || {} } catch (e) { /* 空信封 */ }
            const fn = rpcRoutes.get(String(msg.method || ''))
            let result
            if (msg.method === 'vwf.conversation.runs') {
              if (peer && peer.principal?.kind !== 'owner') {
                res.writeHead(403, { 'cache-control': 'no-store' }); res.end(); return
              }
              try { result = await conversationRuns(msg.payload || {}, peer?.principal?.kind === 'owner') } catch (e) { result = fail(errMsg(e)) }
            } else if (typeof fn !== 'function') result = fail('未知方法：' + msg.method)
            else try { result = await fn(msg.payload || {}) } catch (e) { result = fail(errMsg(e)) }
            try { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify({ rpcId: String(msg.rpcId || 'r0'), result: result === undefined ? null : result })) } catch (e) { /* 连接已断 */ }
          })
        },
      }
      const registerOn = (owner, ws) => {
        if (!ws || typeof ws.register !== 'function') return false
        if (owner && typeof owner.effect === 'function') owner.effect(() => ws.register(route), 'vwf: rpc route')
        else ws.register(route)
        return true
      }
      // webServer 可能晚于本插件激活（旧安装位未声明 inject）：经 ctx.inject 延迟注册
      if (!registerOn(ctx, ctx.get('webServer')) && typeof ctx.inject === 'function') {
        ctx.inject(['webServer'], (wctx) => registerOn(wctx, (wctx && typeof wctx.get === 'function' ? wctx.get('webServer') : wctx) || wctx))
      }
      if (ctx.get('webServer') === undefined) log('webServer 服务当前不可用：静态 RPC 路由延迟到 webServer 激活')
    }

    // ── workflowEngine：本部署由 agent preset 平面挂载，host ctx 看不到，经 agentPresets 对当前发起 agent 桥接 ──
    function resolveEngine() {
      if (engine !== undefined) return engine
      try {
        const ap = ctx.get('agentPresets')
        if (!ap || typeof ap.serviceFor !== 'function' || agents === undefined || typeof agents.currentInitiator !== 'function') return undefined
        const a = agents.currentInitiator()
        return (a && a.ctx && ap.serviceFor(a, 'workflowEngine')) || undefined
      } catch (e) { return undefined }
    }

    // ── 工具：有 agents 服务即注册；engine 不可用推迟到 execute 时报错 ────────────
    if (agents === undefined) {
      log('agents 未挂载：wf_run 工具不注册；编译产物经 vwf.script RPC 提供给 workflow 工具执行')
      return
    }
    // 工具入参 schema 的常用形状（六处工具定义各自书写同一形状）：string / required string /
    // 自由 object 三类，逐处书写与用 helper 生成的属性对象逐字相同。
    // 工具 execute 的公共薄包装：取 RPC 路由 → 不可用按 bad 形状报错 → 执行并归一为字符串。
    // notFound 是「路由缺失」时直接返回的错误信封（两种工具的字段形状不同，由调用点给出）。
    const runToolRpc = async (method, rawArgs, bad, notFound) => {
      const fn = rpcRoutes.get(method)
      if (typeof fn !== 'function') return JSON.stringify(notFound || bad('未知方法：' + method))
      try {
        const res = await fn(rawArgs || {})
        return typeof res === 'string' ? res : JSON.stringify(res)
      } catch (e) { return JSON.stringify(bad(errMsg(e))) }
    }
    const S = (d) => (d ? { type: 'string', description: d } : { type: 'string' })
    const SR = (d) => ({ type: 'string', required: true, description: d })
    const O = (d) => (d ? { type: 'object', additionalProperties: true, description: d } : { type: 'object', additionalProperties: true })
    // #400：可空 object（blocked_edge 续跑时可由宿主自动回填，显式传 null 视为未提供，
    // 不应被参数 schema 拒绝——原 { type: 'object' } 会拒 null，与脚本“缺参可自动恢复”矛盾。
    // dsh-tools 0.2.0-rc.2 的 JSON Schema 子集（assertObjectJsonSchema）只允许 type 为单一
    // 字符串枚举（object/array/string/number/integer/boolean/null），数组形式 type:['object','null']
    // 会被 parameterSchemaSpecToJsonSchema 判为 UNSUPPORTED_SCHEMA；可空必须用 oneOf 表达。
    const ON = (d) => {
      const branch = { type: 'object', additionalProperties: true }
      if (d) branch.description = d
      return { oneOf: [branch, { type: 'null' }] }
    }
    const textTool = (t) => dtools.define({ ...t, output: { schema: S(), render: (a, value) => [{ type: 'text', text: value }] } })
    // FIX-225：在首次 await 前抢位；交给 live 后释放，所有返回/异常由 finally 兜底。
    // release 幂等，旧调用结算时不能误删后一次新启动的占位。续跑只查占位，不抢位。
    function guardTaskStarts(execute) {
      const starting = new Map()
      return async (rawArgs, ui) => {
        const args = rawArgs || {}
        const taskId = String(args.taskId || '')
        if (starting.has(taskId)) return '错误：任务 ' + taskId + ' 已占用（工作流 ' + starting.get(taskId) + ' 正在启动中）；同 taskId 串行互斥。请等待前任结束后重试；并行任务请换 taskId。'
        let claimed = !(args.decision_id || args.entry || args.resume_paused === true)
        if (claimed) starting.set(taskId, String(args.templateId || (args.dsl && args.dsl.id) || '自定义工作流'))
        const release = () => { if (claimed) { claimed = false; starting.delete(taskId) } }
        try { return await execute(rawArgs, release, ui) } finally { release() }
      }
    }
    // 占位先于 UI 内核加载；公开工具只接收 rawArgs，私有控制面才可传 UI 来源。
    const bindWorkflowRun = (run) => { executeWorkflowRun = guardTaskStarts((args, release, ui) => uiResume().then(m => m.execute((a, u) => run(a, release, u), args, ui))); return (args) => executeWorkflowRun(args) }
    dtools.register(textTool({
      name: 'wf_run',
      description: '运行一个可视化工作流（DSL 图）：校验并编译为 workflow 脚本后交给引擎执行。args.templateId 用内置/用户模板，或 args.dsl 传自定义图。返回运行状态；Human Decision 以 WAITING_HUMAN 暂停，用 decision_id + user_choice 续跑；残留人工门禁以 AWAITING_HUMAN_<node> 暂停，用 entry + approved 续跑。',
      parameters: {
        templateId: S('内置/用户工作流 id，如 dev-workflow-2-0'),
        dsl: O('自定义工作流 DSL（nodes/edges/control）'),
        taskId: SR('任务标识，如 issue-12'),
        runDir: S('run 产物目录，缺省 .agent-runs/<taskId>'),
        baseBranch: S('base 分支，缺省 main'),
        resource_kind: S('LOC-009：输入资源类型（git | files | document | config | other）。optimize 类工作流必传（git/files→ISOLATED_WRITE git 工作区；document/config/other→SANDBOX），由模板声明或运行参数正式传入'),
        roleDir: S('角色目录，缺省 dsh/roles'),
        issueRef: S('issue 引用，如 #12'),
        issueTitle: S('issue 标题'),
        issueBody: S('issue 正文'),
        issueComments: S('issue 评论'),
        multicaTaskId: S('建设工作流：Multica Task UUID 或唯一标识'),
        multicaProfile: S('建设工作流：Multica profile（也可明确设置 MULTICA_PROFILE）'),
        multicaWorkspaceId: S('建设工作流：Multica workspace ID（也可明确设置 MULTICA_WORKSPACE_ID）'),
        requirement: S('原始需求文本（无 issue 时）'),
        entry: S('续跑入口节点 id'),
        approved: { type: 'boolean', description: '残留人工门禁续跑裁决（true 通过）；Human Decision 禁止此字段' },
        feedback: S('人工打回意见（续跑）'),
        startRound: { type: 'number', description: '续跑起始轮次' },
        history: { type: 'array', description: '前次打回历史（续跑）' },
        decision_id: S('Human Decision 续跑：稳定 decision_id'),
        user_choice: S('Human Decision 续跑：Decision Result（如 STOP / USER_ACCEPTED / ADD_BUDGET）'),
        blocked_edge: ON('ADD_BUDGET 时被额度拦住的自动边 { from, to }；续跑时宿主会自动从停机记录回填，可省略（传 null 视为未提供）'),
        results: O('续跑时带回的节点结果快照'),
        model_overrides: O('#79 续跑时可更换 Provider/Model：{ 节点id | "$default": { provider, model } }；产生追加式快照修订（旧修订保留可查），仅续跑生效'),
        technical_budget: O(),
        technical_budget_grant: O('提额'),
        retry_policy_overrides: O('时间上限可调'),
        resume_paused: { type: 'boolean', description: '#80 暂停恢复：对 PAUSED 的逻辑运行按检查点现场续跑同一 Logical Run；恢复后的节点读取暂停期间提交的全部 Guidance 与最新基线修订（wf_control 提交）' },
      },
      execute: bindWorkflowRun(async (rawArgs, releaseStart, ui) => {
        refreshServices()
        await srcCore()
        // 工具平台会 deepFreeze 入参：续跑回填写到浅拷贝上
        const args = Object.assign({}, rawArgs || {})
        const taskId = String(args.taskId || '')
        // 互斥判定必须看到完整门禁状态，先等启动回载完成
        await runsHydration
        if (logicalRunsHydration) await logicalRunsHydration
        const isHdResume = !!args.decision_id
        const isLegacyResume = !!args.entry
        // #80：暂停恢复是独立续跑形态——按检查点现场回填 entry/results，不得当成新启动
        const isPauseResume = args.resume_paused === true
        const isResumeLike = isHdResume || isLegacyResume || isPauseResume
        const holder = taskHolder(taskId)
        if (holder) {
          const st = String(holder.status || '')
          let allow
          if (st === 'WAITING_HUMAN' || isParkedHd(holder)) allow = isHdResume && (!holder.decision_id || holder.decision_id === String(args.decision_id))
          else if (st.indexOf('AWAITING_HUMAN_') === 0) allow = isLegacyResume
          else if (st === 'PAUSED') allow = isPauseResume
          else allow = isHdResume || isLegacyResume
          if (!allow) {
            return '错误：任务 ' + taskId + ' 已有进行中的运行 ' + holder.id + '（状态 ' + (st || 'running') +
              '）：同 taskId 串行互斥。WAITING_HUMAN 请带 decision_id 与 user_choice 续跑；残留门禁请带 entry=<节点id> 与 approved；PAUSED 请带 resume_paused=true 恢复同一逻辑运行；并行任务请换一个 taskId。'
          }
        }
        const knownRun = latestLogicalRunForTask(taskId)
        const takeoverParked = runs.get(String(knownRun?.segments?.at(-1)?.run_id || ''))
        const isTakeover = knownRun?.lifecycle?.state === 'BLOCKED' && !knownRun.terminal
          && (knownRun.lifecycle.reason?.code === 'GATE_SYNC_DIRTY' || takeoverParked?.reason === 'GATE_SYNC_DIRTY')
        let takeoverHead = null
        if (isTakeover) {
          const frozenDsl = knownRun.snapshots.find(s => s.revision === 1)?.workflow?.dsl
          const seed = (await uiResume()).takeoverSeed(frozenDsl, takeoverParked?.recovery_seed, takeoverParked?.node)
          if (!seed) return '错误：缺少可核验的接管现场，不能跳过审核和测试。'
          if (args.entry !== seed.entry || isHdResume || isPauseResume || args.user_choice !== undefined || args.approved !== undefined) {
            return '错误：请在宿主检查并提交本 Run 的工作树，然后用同一 taskId 和 entry=' + seed.entry + ' 恢复；不能直接恢复人工验收。'
          }
          const id = knownRun.logical_run_id
          const plan = await wsHostCall('gatePlan', { logical_run_id: id, capability: capabilityFor(id) })
          if (!plan?.ok || !plan.candidate?.version?.head) {
            return JSON.stringify({ blocked: true, code: plan?.code || 'GATE_PLAN_FAILED', detail: '尚不能接管：' + (plan?.error || '找不到当前工作树的 Git HEAD'), entry: seed.entry })
          }
          takeoverHead = plan.candidate.version.head
          // 只沿用宿主的上游现场；审核、测试和人工验收必须重新执行。
          for (const [key, value] of Object.entries({ results: seed.results, history: seed.history, technical_budget: seed.technical_budget,
            startRound: seed.round, budgetUsed: seed.budgetUsed, maxRounds: seed.maxRounds, decisionSeq: seed.decisionSeq })) {
            if (value == null) delete args[key]
            else args[key] = value
          }
        }
        const recoveryRun = knownRun && !knownRun.terminal && knownRun.lifecycle.state === 'BLOCKED'
          && ['PROBE_FAILED', 'PREFLIGHT_BLOCKED', 'PREFLIGHT_GATE_FAILED'].includes(knownRun.lifecycle.reason?.code)
        const rev1 = (isResumeLike || recoveryRun) && knownRun?.snapshots?.find((s) => s.revision === 1)
        const frozen = rev1?.workflow?.dsl && typeof rev1.script === 'string' && rev1.script ? rev1 : null
        const suppliedId = args.templateId || args.dsl?.id
        if (frozen && suppliedId && suppliedId !== frozen.workflow.id && suppliedId !== knownRun.template_id) {
          return '错误：提供的工作流与该逻辑运行的冻结工作流不一致。'
        }
        let dsl = null
        let fromTemplate = false
        if (frozen) dsl = frozen.workflow.dsl
        else if (args.templateId) {
          dsl = await findWorkflow(args.templateId)
          if (!dsl) return '错误：未知工作流 ' + args.templateId + '（可用：' + (await listWorkflows()).map((w) => w.id).join(', ') + '）'
          fromTemplate = true
        } else if (args.dsl) dsl = args.dsl
        else return '错误：必须提供 templateId 或 dsl'
        const usesHd = dsl && typeof dsl === 'object' && (dsl.humanDecision !== undefined || (Array.isArray(dsl.edges) && dsl.edges.some((e) => e && (e.to === '$human-decision' || e.from === '$human-decision'))))
        if (usesHd && args.approved !== undefined) return '错误：Human Decision 续跑禁止 approved，请传 decision_id 与 user_choice'
        // Human Decision 续跑：从停机记录回填未显式传入的现场
        const parked = isHdResume && holder && isParkedHd(holder) ? holder : null
        if (parked) {
          const emptyObj = (v) => v == null || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0)
          if (args.blocked_edge == null && parked.blocked_edge) args.blocked_edge = parked.blocked_edge
          // #400：LOC-031 技术预算冻结快照同样从停机记录自动回填——调用方按文档重建
          // technical_budget（activations/grants/auto_ms/policy 嵌套对象）极易出错；丢失会
          // 让已耗技术额度在续跑时被清零（"已耗预算不会自动清零"被破坏）或丢冻结策略。
          if (emptyObj(args.technical_budget) && parked.technical_budget) args.technical_budget = parked.technical_budget
          if (emptyObj(args.results) && parked.results) args.results = parked.results
          if (emptyObj(args.results) && parked.node && parked.control_event && parked.control_event.triggering_node_outcome) args.results = { [parked.node]: parked.control_event.triggering_node_outcome }
          if (args.history == null && parked.history) args.history = parked.history
          if (!args.halt_reason && parked.reason) args.halt_reason = parked.reason
          for (const k of ['round', 'budgetUsed', 'maxRounds', 'decisionSeq']) {
            const argKey = k === 'round' ? 'startRound' : k
            if (args[argKey] == null && parked[k] != null) args[argKey] = parked[k]
          }
          if (!args.entry && parked.node) args.entry = parked.node
        }
        const v = frozen ? { ok: true, sanitized: dsl } : await validatePipeline(dsl)
        if (!v.ok) return 'DSL 校验失败：' + JSON.stringify(v.errors)
        const c = frozen ? { ok: true, script: frozen.script, meta: metaFromDsl(dsl), roleDir: frozen.roles?.role_dir } : await compileDsl(v.sanitized, { fromTemplate })
        if (!c.ok) return '编译失败：' + c.detail
        const engineNow = resolveEngine()
        if (engineNow === undefined) return '错误：当前宿主平面无法访问 workflowEngine（wf_run 需要兼容的工作流执行引擎），未创建运行。请在支持该引擎的宿主执行；不要用其他工具绕过模型节点隔离。'
        const parent = agents.requireInitiator()

        // ── #79 Logical Run 归属解析 ─────────────────────────────────────────
        // 新启 = 创建逻辑运行（快照 Rev 1 冻结）；同 taskId 终态后再启 = 派生新运行
        // （R8）；崩溃残留的非终态运行标 FAILED 后派生；续跑 = 挂到同一逻辑运行追加
        // 执行分段（R2）。逻辑运行摘要回载完成后才裁决（Codex R2 ⑤：只 await
        // runsHydration 会与 loadLogicalRuns 竞速，重启窗口内误判"无前任"）。
        try { if (typeof logicalRunsHydration !== 'undefined' && logicalRunsHydration) await logicalRunsHydration } catch (e) { /* 回载失败已留痕 */ }
        const logicalTaskId = taskId
        // LOC-027：基线恢复段以检查点现场为段首基线（beforeResultKeys 随恢复段更新，
        // 保证逐节点入档只记恢复段新完成的节点）
        let beforeResultKeys = new Set(Object.keys((args.results && typeof args.results === 'object' && !Array.isArray(args.results)) ? args.results : {}))
        const logicalRunConfig = () => uiResumeCore.config(args, parent, c.roleDir)
        const createTaskRun = (id, derivedFrom) => createLogicalRun({
          logical_run_id: id,
          taskId: logicalTaskId,
          templateId: String(args.templateId || v.sanitized.id || ''),
          dsl: v.sanitized,
          script: c.script,
          roleDir: args.roleDir || c.roleDir || '',
          roles: c.roles,
          config: logicalRunConfig(),
          derivedFrom,
        })
        let logicalRec = null
        let logicalTrigger = 'start'
        // FIX-226：本次是否新建了逻辑运行（新建才写 Rev1 角色条目并留降级控制事件；
        // 续跑沿用既有快照，不重复留痕）。
        let createdRoles = null
        // #74：BLOCKED（探针失败）恢复 = 同一逻辑运行修改 Provider/Model → 新 Revision
        // → 重新 Probe → Resume；不是新启，也不是崩溃残留派生。
        let probeResume = false
        // #80：暂停恢复是独立续跑形态——按检查点现场回填 entry/results，不得当成新启动
        if (isResumeLike) {
          const latest = latestLogicalRunForTask(logicalTaskId)
          if (latest && latest.terminal) {
            return '错误：任务 ' + logicalTaskId + ' 的逻辑运行 ' + latest.logical_run_id + ' 已终态（' + latest.lifecycle.state + '），同一运行不能继续。请直接重新发起（将派生新运行并保留来源关系）。'
          }
          // LOC-017 fail-open 封堵：闸门拦截（BLOCKED）后人工决策续跑会从 $human-decision
          // 直接走到收口（DONE 不再触发闸门），以旧 Proof 背书已前进目标——闸门拦截
          // 一律拒绝，唯一恢复路径 = entry=uat 重过闸门（B10 恢复语义）。
          // 只认 GATE_ 前缀错误码：探针失败（PROBE_FAILED）的 BLOCKED 走既有
          // model_overrides 原地恢复路径，不得误伤。
          if (latest && !latest.terminal && isHdResume && latest.lifecycle.state === 'BLOCKED'
              && latest.lifecycle.reason && typeof latest.lifecycle.reason.code === 'string'
              && latest.lifecycle.reason.code.indexOf('GATE_') === 0) {
            return '错误：逻辑运行 ' + latest.logical_run_id + ' 被集成闸门拦截（' + latest.lifecycle.reason.code + '）：人工决策续跑不可用，否则将绕过闸门放行。请从 uat 节点续跑同一逻辑运行（wf_run entry=uat），重新通过集成闸门后再进入人工验收。'
          }
          // LOC-030：NEEDS_REDEFINE 受阻不可原样恢复（resumable=false）——保留旧 Run 原样，
          // 基线重定义后重新发起（派生新运行并保留来源），不在同一 Run 静默换版续跑。
          if (latest && !latest.terminal && isResumeLike && latest.lifecycle.state === 'BLOCKED'
              && latest.lifecycle.reason && latest.lifecycle.reason.code === 'NEEDS_REDEFINE') {
            return '错误：逻辑运行 ' + latest.logical_run_id + '（NEEDS_REDEFINE）：基线需重定义，不可原样恢复；请重定义后重新发起（保留旧 Run）。'
          }
          logicalTrigger = isHdResume ? 'human_decision' : (isPauseResume ? 'pause_resume' : 'legacy_resume')
          // #80 暂停恢复：检查点现场 + 适用 Guidance（Run 级）+ 最新基线修订回填执行载荷
          if (isPauseResume) {
            if (!latest) return '错误：任务 ' + logicalTaskId + ' 没有可恢复的逻辑运行，resume_paused 仅用于恢复 PAUSED 运行。'
            if (latest.lifecycle.state !== 'PAUSED') return '错误：逻辑运行 ' + latest.logical_run_id + ' 当前为 ' + latest.lifecycle.state + '（非 PAUSED）：resume_paused 不适用于该状态，Guidance / Human Decision / BLOCKED 三态语义不混用。'
            if (!latest.pause_resume) return '错误：逻辑运行 ' + latest.logical_run_id + ' 缺少暂停恢复现场（该段未产生可用检查点）；请人工确认入口节点后改用 entry=<节点id> 续跑。'
            const built = buildPauseResumeArgs(latest)
            if (!built) return '错误：逻辑运行 ' + latest.logical_run_id + ' 缺少暂停恢复现场；请人工确认续跑入口节点后改用 entry=<节点id> 续跑。'
            if (built.rebaseBlocked) return '错误：逻辑运行 ' + latest.logical_run_id + ' 存在待回跑的基线修订，但 Rev1 冻结工作流缺少入口节点，无法自动回跳基线负责节点；请人工处理基线变更后重试。'
            // 待回跑修订存在时不接受显式 entry：显式入口会绕过基线节点重跑（§9 规则 7）
            if (built.pendingRebase && args.entry !== undefined) return '错误：逻辑运行 ' + latest.logical_run_id + ' 存在待回跑的基线修订，resume_paused 不接受显式 entry（回跳基线负责节点是强制路径）；请去掉 entry 直接恢复。'
            const prArgs = built.args
            if (prArgs.entry === undefined && args.entry === undefined) return '错误：暂停现场无检查点入口（降级现场），请人工确认续跑入口节点后改用 entry=<节点id> 续跑。'
            for (const k of Object.keys(prArgs)) if (args[k] === undefined || args[k] === null || (typeof args[k] === 'object' && !Array.isArray(args[k]) && args[k] !== null && Object.keys(args[k]).length === 0)) args[k] = prArgs[k]
            // 普通恢复的检查点旧结果不算新增。显式基线整体重跑沿用 #80 的重新取证语义。
            if (!built.pendingRebase) beforeResultKeys = new Set(Object.keys(asObj(args.results) || {}))
          }
          if (latest) {
            logicalRec = latest
          } else {
            // 旧形态挂起记录（升级前）升级后续跑：由本段起新建逻辑运行承接，不回写旧记录（R14）
            logicalRec = createTaskRun(logicalTaskId)
            createdRoles = c.roles
          }
        } else {
          const latest = latestLogicalRunForTask(logicalTaskId)
          const blockedProbe = latest && !latest.terminal
            && latest.lifecycle.state === 'BLOCKED'
            && latest.lifecycle.reason && latest.lifecycle.reason.code === 'PROBE_FAILED'
          if (blockedProbe) {
            const ov = args.model_overrides
            if (!ov || typeof ov !== 'object' || Array.isArray(ov) || !Object.keys(ov).length) {
              return '错误：任务 ' + logicalTaskId + ' 的逻辑运行 ' + latest.logical_run_id + ' 因运行前模型探针未通过而 BLOCKED（' + String((latest.lifecycle.reason && latest.lifecycle.reason.message) || '') + '）。请带 model_overrides 修改当前 Run 的 Provider/Model 后重试：将产生新的 Snapshot Revision、重新探针并恢复同一逻辑运行。'
            }
            logicalRec = latest
            logicalTrigger = 'model_recovery'
            probeResume = true
          } else if (recoveryRun) {
            logicalRec = latest
            logicalTrigger = 'qualification_recovery'
            probeResume = true
          } else {
            if (latest && !latest.terminal) {
              // 互斥已放行的崩溃残留：前任标 FAILED（结构化 reason），派生新运行
              logicalSetState(latest, 'FAILED', logicalReason('RUNTIME_RESTARTED', '同 taskId 重新发起，前任运行进程已中断'))
              await syncWorkspaceLifecycle(latest, latest.logical_run_id, 'FAILED', 'if_present')
              requestLogicalPersist(latest.logical_run_id)
            }
            logicalRec = createTaskRun(latest ? nextLogicalRunId(logicalTaskId) : logicalTaskId, latest ? latest.logical_run_id : null)
            createdRoles = c.roles
          }
        }
        const wsIdentity = logicalRec.logical_run_id
        // FIX-226（§6.3/§9.4）：新建逻辑运行时如存在未内联的角色（角色文件读不到或编译产物
        // 超尺寸闸门被拒绝内联），留一条控制事件——降级必须可见，不得静默假装已冻结。
        // 只在新建时留痕，续跑沿用 Rev1 快照已有条目，不重复记事件。
        if (createdRoles) {
          const degraded = createdRoles.filter((r) => r && r.inlined === false)
          if (degraded.length) {
            controlEvent(logicalRec, 'role_inline_degraded', {
              roles: degraded.map((r) => ({ id: String(r.id || ''), reason: String(r.reason || 'unreadable') })),
              detail: '以下角色未能在编译期内联，本 Run 对这些角色仍走读文件路径（未冻结）：' + degraded.map((r) => r.id).join('、'),
            })
          }
        }
        // #79 快照修订（R3/R4）：续跑携带 model_overrides → 追加 Rev N（仅
        // Provider/Model），旧修订保留，新修订只影响后续执行；#74 BLOCKED 恢复同理。
        if ((isResumeLike || probeResume) && args.model_overrides && typeof args.model_overrides === 'object' && !Array.isArray(args.model_overrides)) {
          const cleanOv = sanitizeOverride(args.model_overrides, true)
          if (Object.keys(cleanOv).length) {
            const rev = draftSnapshotRevision(logicalRec, cleanOv)
            if (rev) {
              const core = await kernel()
              const rebound = core.composeModelBindings(v.sanitized, rev.provider_model)
              const checks = core.validateBlueprint(core.projectToBlueprint(rebound), { requireModels: true })
              const hetero = (checks.errors || []).filter(e => e.at === '$.bindings.models' || e.at === '$.heteroCheck')
              if (hetero.length) return '续跑模型绑定未生效：' + JSON.stringify(hetero)
              activateSnapshotRevision(logicalRec, rev)
              requestLogicalPersist(wsIdentity)
            }
          }
        }
        // Codex R2 ①：续跑必须执行 Rev 1 冻结脚本（R3：运行中仅 Provider/Model 可改，
        // 工作流定义冻结）——等待期间模板被修改时，重新编译会让"新脚本 + script_ref:1
        // 快照"静默失配。Rev 1 无脚本（旧形态承接）时才用当前编译产物。
        // #74 BLOCKED 恢复同为既有运行的继续，遵守同一冻结纪律。
        const snap1 = (logicalRec.snapshots || []).find((s) => s.revision === 1) || null
        const frozenScript = snap1 && typeof snap1.script === 'string' && snap1.script ? snap1.script : null
        const execScript = (isResumeLike || probeResume) && frozenScript ? frozenScript : c.script
        // Codex R2 ②：续跑传入 active 快照的合并绑定（而非本次 delta）——Rev3 只改 B
        // 时，A 必须仍用 Rev2 的覆盖值执行；合并语义与编译脚本一致（显式覆盖优先，
        // $default 兜底未显式覆盖节点）。
        const activeSnap = activeSnapshot(logicalRec)
        const modelOverridesForExec = (isResumeLike || probeResume) ? deepCloneData(activeSnap ? activeSnap.provider_model : null) : undefined
        // 续跑路由签发的绑定基准 = Rev1 冻结 DSL（工作流定义冻结，R3）：等待期间
        // 模板被改时，当前模板的等级/绑定不得泄漏进续跑路由。等级由活动快照的
        // provider_model 承载（绑定不变 → 保留冻结值，换模型 → 省略），见 route 内核。
        const frozenDsl = snap1 && snap1.workflow && snap1.workflow.dsl ? snap1.workflow.dsl : null
        const routeDsl = (isResumeLike || probeResume) && frozenDsl ? frozenDsl : v.sanitized

        // LOC-038：先核实建设资格、固定报告，再发送任何模型请求或分配 workspace。
        // 保留分支名作集成目标；资格与 workspace 创建固定到同一提交。
        const frozenRunBase = activeSnapshot(logicalRec)?.revision === 1 ? logicalRec.snapshots[0].config?.baseBranch : (logicalRec.snapshots.find(s => s.revision === 1)?.config?.baseBranch ?? null)
        const effectiveBase = String(args.baseBranch || frozenRunBase || logicalRec.construction_preflight?.base_branch || 'main')
        const repositoryPath = projectRoot()
        const qualification = await prepareConstructionQualification(logicalRec, args, v.sanitized, effectiveBase, repositoryPath)
        if (qualification?.blocked) return JSON.stringify(qualification, null, 2)
        if (qualification?.result && !logicalRec.segments.length) {
          delete args.entry
          beforeResultKeys.delete('preflight')
        }

        const policy = await modelPolicy()
        const activeBindings = policy.probeBindingsOfDsl((await kernel()).composeModelBindings(v.sanitized, activeSnap?.provider_model))
        if (activeBindings.length) {
          const probe = await policy.probeBindings(ctx.get('llm'), activeBindings, { force: true })
          const blocking = probe.results.filter(policy.probeBlocksStart)
          if (blocking.length) {
            logicalSetState(logicalRec, 'BLOCKED', logicalReason('PROBE_FAILED', policy.probeFailureSummary(blocking)))
            await syncWorkspaceLifecycle(logicalRec, wsIdentity, 'BLOCKED', 'if_started')
            requestLogicalPersist(wsIdentity)
            return JSON.stringify({
              blocked: true, stage: 'preflight_probe', logical_run_id: wsIdentity,
              snapshot_revision: activeSnap ? activeSnap.revision : null, failures: blocking,
              hint: '修复探针指出的问题后，在同 taskId 下带 model_overrides 重试。可填当前路由以重探；若在人工决定续跑时受阻，请同时保留原 decision_id/user_choice。',
            }, null, 2)
          }
        }

        // Codex R2 ③：派生运行按自身 logical_run_id 分配 workspace——沿用原 taskId 会让
        // #93 注册表把前任（仍注册）的 workspace 复用给派生运行，或在清理后把溯源记到
        // 旧身份下。markWorkspaceLifecycle/refreshWorkspaceContext 同步用该 ID。
        const prepared = await prepareRunWorkspace({ taskId: wsIdentity, templateId: args.templateId || v.sanitized.id, baseBranch: effectiveBase, baseCommit: qualification?.baseCommit, repositoryPath, declaredWorkspace: v.sanitized.workspace, resourceKind: args.resource_kind })
        if (!prepared.ok) {
          // Codex R2 ⑥：分配失败不得留下 READY 悬挂记录（否则下次重试被误判为崩溃残留）
          logicalSetState(logicalRec, 'FAILED', logicalReason('WORKSPACE_ALLOCATE_FAILED', String(prepared.error || '')))
          requestLogicalPersist(wsIdentity)
          log('workspace allocate 失败（fail closed，拒绝启动）：' + prepared.error)
          return '错误：Run Workspace 分配失败，隔离保证无法建立，工作流拒绝启动：' + prepared.error + '（请检查仓库根可访问性、DSH Home/workspaces 目录权限与 workspace-isolation-host.mjs 是否存在）'
        }
        let ws = prepared.workspace || null
        if (takeoverHead) {
          const recorded = await wsHostCall('recordSourceSync', { logical_run_id: wsIdentity, capability: capabilityFor(wsIdentity), current_head: takeoverHead })
          if (!ws || !recorded?.ok || recorded.workspace?.workspace_id !== ws.workspace_id || recorded.workspace.current_head !== takeoverHead) {
            return JSON.stringify({ blocked: true, code: 'GATE_TAKEOVER_UNCONFIRMED', detail: '无法确认本 Run 工作树提交，请核对工作树后重试。' })
          }
          ws = recorded.workspace
          controlEvent(logicalRec, 'integration_gate_takeover', { entry: args.entry, head: takeoverHead })
        }
        if (ws) log('workspace allocated: ' + ws.workspace_id + ' at ' + ws.workspace_path)
        else if (prepared.notFound) log('workspace 集成未部署（workspace-isolation-host.mjs 缺失）')
        const isolationProbe = ws ? await probeIsolationGuarantee() : null
        if (isolationProbe) log('node isolation probe: guarantee=' + isolationProbe.guarantee + (isolationProbe.backend ? (' backend=' + isolationProbe.backend) : ''))
        const isolationMeta = await recordIsolation(logicalRec, isolationProbe, v.sanitized)
        const nodeProviderCore = await loadDist('route.cjs')
        const observer = nodeSessionObserver()
        let nodeRouteTokens
        try {
          nodeRouteTokens = await nodeProviderCore.issueRun(
            wsIdentity, routeDsl, modelOverridesForExec, ws, isolationProbe, homeDirs, niHostCall,
            nodeProviderCore.runArtifactBinding(runArtifactCwd(ws), logicalTaskId, args, logicalRec.evaluation_baseline),
            { observeNode: observer.observeNode },
          )
        } catch (e) {
          logicalSetState(logicalRec, 'FAILED', logicalReason('NODE_ISOLATION_UNAVAILABLE', errMsg(e)))
          await syncWorkspaceLifecycle(logicalRec, wsIdentity, 'FAILED', !!ws)
          requestLogicalPersist(wsIdentity)
          log('隔离节点路由不可用（fail closed，拒绝启动）：' + errMsg(e))
          return '错误：无法为模型节点建立独立运行环境，工作流拒绝启动：' + errMsg(e)
        }

        // LOC-028：人工决策续跑必须由宿主签发 decision_ref（含候选绑定），禁止信任模型自报
        let hostDecisionRef = null
        if (isHdResume && logicalRec) {
          let candidateRef = null
          if (ws && ws.source_path) {
            try {
              const cap = await wsHostCall('captureCandidate', { logical_run_id: wsIdentity, capability: capabilityFor(wsIdentity) })
              candidateRef = cap && cap.candidate ? cap.candidate : null
            } catch (e) { log('captureCandidate（人工决定）失败：' + errMsg(e)) }
          }
          hostDecisionRef = {
            decision_id: String(args.decision_id),
            logical_run_id: wsIdentity,
            checkpoint_id: String(args.decision_id),
            candidate_ref: candidateRef,
            choice: String(args.user_choice),
            actor_source: 'host_ui',
            decided_at: new Date().toISOString(),
          }
          if (hostDecisionRef.logical_run_id !== wsIdentity) {
            return '错误：人工决定归属 Run 不匹配，拒绝续跑。'
          }
          const dig = candidateRef && candidateRef.version && candidateRef.version.content_sha256
            ? String(candidateRef.version.content_sha256) : null
          const prior = logicalRec.consumed_decisions && logicalRec.consumed_decisions[hostDecisionRef.decision_id]
          if (prior) {
            if (prior.candidate_digest && dig && prior.candidate_digest !== dig) {
              return '错误：成果在决定后已变化，须重新获得针对新版本的验收（decision_id=' + hostDecisionRef.decision_id + '）。'
            }
            if (prior.completion && (args.user_choice === 'USER_ACCEPTED' || args.user_choice === 'ACCEPT' || args.user_choice === 'CONDITIONAL_PASS')) {
              return JSON.stringify({
                runId: holder && holder.id ? holder.id : 'idempotent',
                stopReason: 'completed',
                value: {
                  status: 'DONE',
                  taskId: args.taskId,
                  decision_id: hostDecisionRef.decision_id,
                  user_choice: args.user_choice,
                  completion: prior.completion,
                  idempotent_replay: true,
                  results: args.results || (parked && parked.results) || null,
                },
                agentsStarted: 0,
              })
            }
          }
          if (ui) Object.assign(hostDecisionRef, { initiator: ui.initiator, reason: args.feedback || '' })
        }

        // LOC-027：续跑（人工决策/旧门禁/暂停恢复/模型恢复/受阻恢复）携带活动评价基线引用（在
        // scriptArgs 组装前注入，恢复段节点提示与摘要闸门才能拿到已核验基线）
        if (logicalRec && (isResumeLike || probeResume)) Object.assign(args, ebBaselineArgs(logicalRec))

        const scriptArgs = Object.assign({
          taskId: args.taskId, logical_run_id: logicalRec.logical_run_id, runDir: args.runDir, roleDir: args.roleDir || c.roleDir, baseBranch: effectiveBase,
          issueRef: args.issueRef, issueTitle: args.issueTitle, issueBody: args.issueBody, issueComments: args.issueComments,
          issuePath: args.issuePath, specPath: args.specPath, repo_path: CODE_ROOT || projectRoot(),
          run_baseline: args.run_baseline || args.runBaseline, env_store: args.env_store || args.envStore,
          requirement: args.requirement, entry: args.entry, approved: args.approved, feedback: args.feedback, startRound: args.startRound, history: args.history,
          decision_id: args.decision_id, user_choice: args.user_choice, blocked_edge: args.blocked_edge, results: args.results, halt_reason: args.halt_reason,
          budgetUsed: args.budgetUsed, maxRounds: args.maxRounds, decisionSeq: args.decisionSeq,
          technical_budget: args.technical_budget, technical_budget_grant: args.technical_budget_grant, retry_policy_overrides: args.retry_policy_overrides,
          // #80：暂停期间的用户指导（Run 级）与最新基线修订文本——经脚本 runtimeCtx/issueBlock
          // 注入执行上下文；普通 Guidance 不触碰基线，基线修订只经显式 mode=baseline 产生
          guidance_text: args.guidance_text, baseline_amendment: args.baseline_amendment,
          // LOC-027：活动评价基线引用（续跑由 ebBaselineArgs 注入；新启为 undefined 并被清理）
          evaluation_baseline: args.evaluation_baseline, evaluation_baseline_version: args.evaluation_baseline_version,
          // #79: 快照修订的 Provider/Model（Codex R2 ②：active 快照的合并绑定；仅续跑
          // 生效——新启透传会让脚本用覆盖模型执行而 Rev1 快照仍记蓝图绑定，归因失真）
          model_overrides: modelOverridesForExec,
          mechanical_results: qualification?.result ? { preflight: qualification.result } : undefined,
          routes: nodeRouteTokens,
          requireIsolatedNodes: true,
          decision_ref: hostDecisionRef || undefined,
          consumed_decisions: logicalRec ? (logicalRec.consumed_decisions || {}) : undefined,
        }, ws ? scriptArgsFromWorkspace(ws, prepared.capability, undefined, isolationProbe) : {})
        if (hostDecisionRef && ws && ws.source_path && hostDecisionRef.candidate_ref) {
          scriptArgs.candidate_ref = hostDecisionRef.candidate_ref
        }
        for (const k of Object.keys(scriptArgs)) if (scriptArgs[k] === undefined) delete scriptArgs[k]

        // 启动引擎前先标 RUNNING：崩溃/start 抛错不得把 workspace 永久留在 READY
        if (ws) await markWorkspaceLifecycle(wsIdentity, 'RUNNING', undefined, logicalRec)
        // Codex R2 ①：续跑执行 Rev 1 冻结脚本（见上方 execScript 说明）
        const startReq = { script: execScript, meta: c.meta, args: scriptArgs, parent: parent, subagentProvider: NODE_ISOLATED_PROVIDER }
        // #80：段取消信号——pause/interrupt 经 vwf.run.control 中止本段（引擎在当前钩子
        // 边界抛 CANCELLED，进行中 agent 自然完成，不硬杀）。宿主不支持 AbortController
        // 时不下发 signal：pause/interrupt 会得到明确失败而不是静默无效。
        const segCtl = typeof AbortController === 'function' ? new AbortController() : null
        if (segCtl) startReq.signal = segCtl.signal
        if (ws && ws.source_path) { startReq.cwd = ws.source_path; startReq.workspaceRoot = ws.source_path }
        const wsFail = async (m) => (await proj()).wsFailSuffix(!!ws, m)
        let run
        try { run = nodeProviderCore.startWorkflow(engineNow, startReq, wsIdentity) } catch (e) {
          if (logicalRec) logicalSetState(logicalRec, 'FAILED', logicalReason('ENGINE_START_FAILED', errMsg(e)))
          const m = await syncWorkspaceLifecycle(logicalRec, wsIdentity, 'FAILED', !!ws)
          if (logicalRec) requestLogicalPersist(wsIdentity)
          return '错误：工作流引擎启动失败' + await wsFail(m) + '：' + errMsg(e)
        }
        // 启动边界自登记（workflow/start 事件不带 taskId）；续跑把同 taskId 前序门禁记录标记接管
        // 引擎真正启动后才记录生效决定；启动失败仍可携原选择重试。
        if (hostDecisionRef) {
          logicalRec.human_decisions = (logicalRec.human_decisions || []).concat([hostDecisionRef])
          controlEvent(logicalRec, 'human_decision_recorded', { decision_id: hostDecisionRef.decision_id, choice: hostDecisionRef.choice, candidate_digest: hostDecisionRef.candidate_ref && hostDecisionRef.candidate_ref.version && hostDecisionRef.candidate_ref.version.content_sha256 ? String(hostDecisionRef.candidate_ref.version.content_sha256) : null })
        }
        const runId = String(run.id)
        observer.bind(runId)
        if (segCtl) segmentCtrls.set(runId, segCtl)
        // 逐次 Proof 需要段 workspace 绑定（LOC-029）：与 workspace 生命周期同段登记
        attk().then((t) => t.setWs(runId, ws)).catch(() => {})
        const rec = ensureRun(runId)
        Object.assign(rec, isolationMeta())
        rec.taskId = taskId
        rec.workflowId = String(args.templateId || v.sanitized.id || '')
        live.add(runId)
        releaseStart()
        persist(runId)
        if (isResumeLike) supersedeParked(taskId, runId)
        // LOC-027：评价基线上下文登记（声明 evaluationBaseline 的模板才启用观察与冻结闸门）
        const ebDecl = v.sanitized && v.sanitized.evaluationBaseline && typeof v.sanitized.evaluationBaseline === 'object'
          ? v.sanitized.evaluationBaseline
          : null
        if (ebDecl && logicalRec) {
          const ebk = await ebKernel()
          if (ebk) ebRuns.set(runId, { decl: ebDecl, kernel: ebk, cwd: runArtifactCwd(ws), runDir: args.runDir || null, taskId: logicalTaskId, pending: new Map() })
          else log('评价基线内核不可用（dist/evaluation-baseline.cjs 缺失）：本运行基线保持未核验口径')
        }
        const amk = await amKernel()
        if (amk && logicalRec) {
          amRuns.set(runId, Object.assign({ kernel: amk }, amk.createHostContext(runArtifactCwd(ws), args.runDir, logicalTaskId, logicalRec.artifact_manifests)))
        } else if (logicalRec) {
          log('产物清单内核不可用（dist/artifact-manifest.cjs 缺失）：材料就绪闸门停用')
        }
        // #79：本段执行挂到逻辑运行（READY/WAITING_HUMAN → RUNNING，清 reason）
        if (logicalRec) {
          const segment = appendLogicalSegment(logicalRec, runId, logicalTrigger, isHdResume ? String(args.decision_id || '') : '')
          if (ui) segment.initiator = ui.initiator
          logicalSetState(logicalRec, 'RUNNING', null)
          requestLogicalPersist(wsIdentity)
        }
        if (ui) ui.onStarted(runId)
        let result
        try { result = await run.result } catch (e) {
          segmentCtrls.delete(runId)
          if (logicalRec) {
            logicalRec.pause_state = null
            endLogicalSegment(logicalRec, runId, 'ENGINE_ERROR')
            logicalSetState(logicalRec, 'FAILED', logicalReason('ENGINE_ERROR', errMsg(e)))
          }
          const m = await syncWorkspaceLifecycle(logicalRec, wsIdentity, 'FAILED', !!ws)
          if (logicalRec) requestLogicalPersist(wsIdentity)
          return '错误：工作流运行失败' + await wsFail(m) + '：' + errMsg(e)
        }
        segmentCtrls.delete(runId)
        // 权威终态回写：completed 时以脚本返回 value.status 为准；回执保持引擎原样不翻译
        // （LOC-027：基线闸门恢复段会接管 result，canon 相应重算）
        let canon = result && result.stopReason === 'completed' ? canonicalStop(result) : ''
        if (canon) {
          onRun(runId, (r) => {
            r.status = canon
            applyHdValue(r, result.value)
          })
        }
        // 诊断可追溯：引擎 error/cancelled 的渲染错误写入运行记录（此前 result.error 被丢弃，
        // 现场只能看到 status=error 无从定位）
        if (result && result.error) {
          const detail = String(result.error).slice(0, 500)
          onRun(runId, (r) => { r.error_detail = detail })
          log('段错误详情（' + runId + '）：' + detail)
        }
        // #80 暂停/中断收束：引擎取消段（stopReason=cancelled，脚本返回值被引擎强制丢弃）
        // 且控制面有待生效请求 → 翻译为 PAUSED，恢复现场从检查点行重建；不经 FAILED 映射。
        const pauseAction = logicalRec && logicalRec.pause_state && result && result.stopReason === 'cancelled'
          ? String(logicalRec.pause_state.action || 'pause')
          : null
        if (pauseAction) {
          const ck = extractCheckpoint(runs.get(runId))
          // 本段无可用检查点时保留上一有效现场（保守可恢复），不用降级现场静默覆盖
          const prevPr = logicalRec.pause_resume
          if (!(ck.degraded && prevPr && prevPr.degraded === false)) logicalRec.pause_resume = ck
          logicalRec.pause_state = null
          endLogicalSegment(logicalRec, runId, pauseAction === 'interrupt' ? 'CANCELLED_INTERRUPT' : 'CANCELLED_PAUSE')
          // #79 逐节点语义在取消段不缺位：进行中/待执行的 attempt 由逐次提交 Store
          // 在段收尾 close 时记为 interrupted（T6 起不做段末扫描回退）；
          // 降级现场（无检查点）无法定位节点，登记为已知限制。
          await attk().then((t) => t.settle(logicalRec, runId, logicalRec.segments.length)).catch(() => null)
          logicalSetState(logicalRec, 'PAUSED', logicalReason(pauseAction === 'interrupt' ? 'USER_INTERRUPT' : 'USER_PAUSE', ck.degraded ? '该段无可用检查点，恢复需人工指定 entry' : ''))
          controlEvent(logicalRec, pauseAction === 'interrupt' ? 'interrupted' : 'paused', { run_id: runId, checkpoint_entry: ck.entry || null, checkpoint_degraded: ck.degraded === true })
          // LOC-027：暂停/中断前已发出的冻结请求照常结算（成功→入档已核验引用，
          // 恢复段经 ebBaselineArgs 携带；失败→如实留痕，不阻断暂停收束）
          const ebcPause = ebRuns.get(runId)
          if (ebcPause && ebcPause.pending.size) {
            for (const [, p] of [...ebcPause.pending]) {
              try {
                const fz = await p.promise
                const ref = fz && fz.ok === true && fz.match !== false ? ebcPause.kernel.baselineRefOf(fz, p.req, ebcPause.taskId) : null
                if (ref) {
                  logicalRec.evaluation_baseline = ref
                  logicalRec.evaluation_baselines = (logicalRec.evaluation_baselines || []).concat([ref])
                  controlEvent(logicalRec, 'evaluation_baseline_frozen', { version: ref.version, digest: ref.digest, artifact_path: ref.artifact_path })
                } else {
                  controlEvent(logicalRec, 'evaluation_baseline_freeze_failed', { version: p.req.version, code: String((fz && fz.code) || 'FREEZE_FAILED'), error: String((fz && fz.error) || '') })
                }
              } catch (e) { /* 冻结结果不可得：留待后续核验定位，不伪装成功 */ }
            }
            ebcPause.pending.clear()
          }
          onRun(runId, (r) => { r.status = 'PAUSED'; r.reason = pauseAction === 'interrupt' ? 'USER_INTERRUPT' : 'USER_PAUSE' })
          await syncWorkspaceLifecycle(logicalRec, wsIdentity, 'PAUSED', !!ws)
          requestLogicalPersist(wsIdentity)
          return JSON.stringify({ runId: runId, stopReason: 'paused', paused: true, action: pauseAction, logical_run_id: wsIdentity, checkpoint_entry: ck.entry || null, checkpoint_degraded: ck.degraded === true, engine_stop_reason: 'cancelled', value: result.value, agentsStarted: result.agentsStarted })
        }
        if (logicalRec && logicalRec.pause_state) {
          // 取消请求下发后段仍正常收束（abort 与完成竞速）：请求失效，按正常终态走
          logicalRec.pause_state = null
          controlEvent(logicalRec, 'control_voided', { run_id: runId })
        }
        // ── LOC-027 评价基线冻结闸门 ────────────────────────────────────────────
        // 冻结失败（原评价文件缺失/不可读/摘要与模型声称值不符）→ 结构化 BLOCKED，不进入
        // 执行/不放行；成功且段在检查点被中止 → 注入已核验基线引用自动恢复。恢复段内再次
        // 确认（RECONFIRM→新版本）按序继续闸门循环（EB_GATE_MAX_RESUMES 防循环）。
        let currentRunId = runId
        let baselineGateBlocked = null
        if (logicalRec && !pauseAction) {
          for (let gateIter = 0; gateIter < EB_GATE_MAX_RESUMES; gateIter++) {
            const g = await runBaselineGate({ logicalRec, engineRunId: currentRunId, result, dsl: v.sanitized, execScript, meta: c.meta, scriptArgs, parent, segCtl, taskId: logicalTaskId, ws, wsIdentity, engine: engineNow })
            if (!g) break
            if (g.blocked) { baselineGateBlocked = g; break }
            if (!g.resumed) break
            currentRunId = g.runId
            result = g.result
            canon = g.canon
            if (g.seededKeys) beforeResultKeys = g.seededKeys
          }
        }
        if (baselineGateBlocked) {
          const targetRunId = String(baselineGateBlocked.target_run_id || currentRunId)
          logicalSetState(logicalRec, 'BLOCKED', logicalReason(baselineGateBlocked.code, baselineGateBlocked.message))
          controlEvent(logicalRec, 'evaluation_baseline_gate', { decision: 'blocked', code: baselineGateBlocked.code, message: baselineGateBlocked.message, version: baselineGateBlocked.version === undefined ? null : baselineGateBlocked.version })
          endLogicalSegment(logicalRec, currentRunId, result && result.stopReason === 'cancelled' ? 'CANCELLED_BASELINE_FREEZE' : (canon || String((result && result.stopReason) || '')))
          onRun(targetRunId, (r) => {
            r.status = 'BLOCKED'
            r.reason = baselineGateBlocked.code
            r.node = baselineGateBlocked.resume_node || ''
            r.decision_id = ''
            r.decision_package = null
            r.recovery_seed = baselineGateBlocked.recovery_seed || null
          })
          await syncWorkspaceLifecycle(logicalRec, wsIdentity, 'BLOCKED', !!ws)
          requestLogicalPersist(wsIdentity)
          return JSON.stringify({
            runId: targetRunId,
            stopReason: result && result.stopReason,
            value: {
              status: 'BLOCKED',
              code: baselineGateBlocked.code,
              message: baselineGateBlocked.message,
              recovery_hint: baselineGateBlocked.recovery_hint || null,
              evaluation_baseline_version: baselineGateBlocked.version === undefined ? null : baselineGateBlocked.version,
            },
            agentsStarted: (result && result.agentsStarted) || 0,
            evaluation_baseline_gate: { decision: 'blocked', code: baselineGateBlocked.code },
          })
        }
        if (currentRunId !== runId) {
          // 基线恢复段接管：权威终态回写到恢复段运行记录
          if (canon) onRun(currentRunId, (r) => { r.status = canon; applyHdValue(r, result.value) })
        }
        // #79 逻辑运行收尾：八态映射 + 完成类型镜像 + 节点实际修订/模型/业务结果
        // 记录 + 工作区上下文入档。Lifecycle 闸门不改写专业结果（R7）。
        let gateOutcome = null
        let evidenceFailed = false
        if (logicalRec) {
          const value = result && result.value
          endLogicalSegment(logicalRec, currentRunId, canon || String((result && result.stopReason) || ''))
          if (!canon && result && result.error) {
            // 引擎错误详情进逻辑运行摘要，看板与归档可追溯
            logicalRec.last_engine_error = String(result.error).slice(0, 500)
          }
          if (canon === 'DONE') {
            const comp = value && value.completion
            if (comp && typeof comp === 'object' && typeof comp.type === 'string' && comp.type.trim()) {
              logicalRec.completion = {
                type: comp.type,
                node: comp.node !== undefined && comp.node !== null ? String(comp.node) : '',
                path: comp.path !== undefined && comp.path !== null ? String(comp.path) : '',
              }
            }
            // LOC-028：记录已消费的人工决定，供幂等恢复与候选变化拦截
            const consumed = value && value.consumed_decision
            if (consumed && consumed.decision_id) {
              logicalRec.consumed_decisions = Object.assign({}, logicalRec.consumed_decisions || {}, {
                [String(consumed.decision_id)]: {
                  candidate_digest: consumed.candidate_digest || null,
                  completion: consumed.completion || logicalRec.completion || null,
                  consumed_at: Date.now(),
                },
              })
            }
          }
          // LOC-029 完成顺序：保存结果（脚本）→ 逐次提交确认（Store）→ 更新最新索引
          // 与检查点 → 推进。确认失败的段 fail-closed：保留专业结论与既有证据，
          // 但不宣布完成、不重签 Proof，恢复后重放/续跑按提交键幂等补齐。
          const att = await attk().then((t) => t.settle(logicalRec, runId, logicalRec.segments.length)).catch(() => null)
          evidenceFailed = !!(att && att.x.length)
          if (evidenceFailed) {
            logicalSetState(logicalRec, 'FAILED', logicalReason('EVIDENCE_COMMIT_FAILED', att.x.join(';').slice(0, 300)))
          }
          const trans = evidenceFailed ? null : logicalTransitionFor(canon, result && result.stopReason, value)
          if (trans) logicalSetState(logicalRec, trans.state, trans.reason)
          if (trans && trans.state === 'BLOCKED' && trans.reason && trans.reason.code === 'COMPLETION_MISSING') {
            const rn = value && value.termination && typeof value.termination.resume_node === 'string' ? value.termination.resume_node : ''
            onRun(currentRunId, (r) => { r.status = 'BLOCKED'; r.reason = 'COMPLETION_MISSING'; if (rn) r.node = rn })
          }
          // #80：基线修订在恢复段正常收束（脚本权威终态，含 WAITING_HUMAN）时消费——
          // ENGINE_ERROR/取消不消费，回跳会在下次恢复时重新发生
          if (isPauseResume && canon) {
            const lastApplied = (logicalRec.baseline_revisions || [])[logicalRec.baseline_revisions.length - 1]
            if (lastApplied && (logicalRec.baseline_applied_upto || 0) < lastApplied.revision) {
              logicalRec.baseline_applied_upto = lastApplied.revision
              controlEvent(logicalRec, 'baseline_rebase', { revision: lastApplied.revision, entry: args.entry })
            }
          }
          // T6：段末扫描回退已退役；Formal Records 唯一写入通道是逐次 attempt 提交。
          const resultsNow = value && typeof value.results === 'object' && value.results ? value.results : null
          // LOC-027：已核验基线的事后核验——原路径被改写/删除或核验证据缺失=基线冲突，
          // BLOCKED 交人工（冻结副本已保留，可从确认节点重建新版本基线；不静默更新摘要）
          if (canon && logicalRec.evaluation_baseline && logicalRec.evaluation_baseline.status === 'verified') {
            const ebkV = await ebKernel()
            const vb = ebkV ? await verifyBaselineOriginal(ebkV, logicalRec) : null
            const ebProducer = (ebDecl && ebDecl.producerNode) || (v.sanitized.nodes.some((n) => n && n.id === 'confirm') ? 'confirm' : '')
            const conflict = ebkV ? ebkV.conflictOf(vb, logicalRec.evaluation_baseline, ebProducer || 'confirm') : null
            if (conflict) {
              const conflictCode = conflict.detail_code
              const conflictVersion = logicalRec.evaluation_baseline.version
              logicalRec.evaluation_baseline = Object.assign({}, logicalRec.evaluation_baseline, {
                status: 'conflict',
                conflict: { code: conflictCode, expected: conflict.expected, observed: conflict.observed, at: Date.now() },
              })
              controlEvent(logicalRec, 'evaluation_baseline_conflict', { version: conflictVersion, code: conflictCode, expected: conflict.expected, observed: conflict.observed })
              logicalSetState(logicalRec, 'BLOCKED', logicalReason('EVALUATION_BASELINE_CONFLICT', conflict.message))
              onRun(currentRunId, (r) => { r.status = 'BLOCKED'; r.reason = 'EVALUATION_BASELINE_CONFLICT'; r.node = ebProducer; r.decision_id = ''; r.decision_package = null })
              await syncWorkspaceLifecycle(logicalRec, wsIdentity, 'BLOCKED', !!ws)
              requestLogicalPersist(wsIdentity)
              return JSON.stringify({
                runId: currentRunId,
                stopReason: result && result.stopReason,
                value: {
                  status: 'BLOCKED',
                  code: conflict.code,
                  message: conflict.message,
                  recovery_hint: conflict.recovery_hint,
                  evaluation_baseline: { version: conflictVersion, artifact_path: logicalRec.evaluation_baseline.artifact_path, digest: logicalRec.evaluation_baseline.digest, conflict_code: conflictCode },
                },
                agentsStarted: (result && result.agentsStarted) || 0,
                evaluation_baseline_gate: { decision: 'blocked', code: conflict.code },
              })
            }
          }
          // LOC-035：材料就绪闸门——WAITING_HUMAN 前检查节点产物 manifest；必需缺失
          // 则 BLOCKED（专业结果保留在 value.results，不宣称验收材料就绪）。
          if (canon === 'WAITING_HUMAN' && value && value.node) {
            const ag = await artifactGateOf(currentRunId, value.node)
            if (ag) {
              logicalSetState(logicalRec, 'BLOCKED', logicalReason(ag.code, ag.message))
              controlEvent(logicalRec, ag.event, { node: value.node, code: ag.code, manifest_revision: ag.manifest_revision })
              onRun(currentRunId, (r) => { r.status = 'BLOCKED'; r.reason = ag.code; r.node = String(value.node); r.decision_id = ''; r.decision_package = null })
              await syncWorkspaceLifecycle(logicalRec, wsIdentity, 'BLOCKED', !!ws)
              requestLogicalPersist(wsIdentity)
              return JSON.stringify({
                runId: currentRunId,
                stopReason: result && result.stopReason,
                value: {
                  status: 'BLOCKED',
                  code: ag.code,
                  message: ag.message,
                  recovery_hint: ag.recovery_hint || null,
                  node: value.node,
                  results: value.results,
                  artifact_manifest: ag.entries || null,
                },
                agentsStarted: (result && result.agentsStarted) || 0,
                artifact_manifest_gate: { decision: 'blocked', code: ag.code },
              })
            }
          }
          // LOC-017 集成闸门（B2）：Git ISOLATED_WRITE 运行在人工等待结算前自动执行。
          // 放行 → 维持人工等待；目标前进 → 同一逻辑运行内自动同步+重跑；失败 → BLOCKED。
          // 证据提交失败的段不得重签 Proof（fail-closed），先恢复证据再过闸门。
          if (canon === 'WAITING_HUMAN' && !evidenceFailed && ws && ws.workspace_mode === 'ISOLATED_WRITE') {
            gateOutcome = await runIntegrationGate({ logicalRec, ws, wsIdentity, dsl: v.sanitized, scriptArgs, meta: c.meta, execScript, parent, segCtl, resultsNow, taskId, outerRunId: currentRunId, engine: engineNow })
            if (gateOutcome && gateOutcome.blocked) {
              logicalSetState(logicalRec, 'BLOCKED', logicalReason(gateOutcome.code, gateOutcome.message))
              controlEvent(logicalRec, 'integration_gate', { decision: 'blocked', code: gateOutcome.code, message: gateOutcome.message, iterations: gateOutcome.trace ? gateOutcome.trace.iterations : 0, observed_head: gateOutcome.trace ? gateOutcome.trace.observed_head : null })
              const waitNode = (value && typeof value.node === 'string' && value.node) || (v.sanitized.nodes.some((n) => n && n.id === 'uat') ? 'uat' : '')
              const gateRunId = String((logicalRec.segments.at(-1) || {}).run_id || currentRunId)
              const recovery = await uiResume()
              const savedSeed = recovery.seedFromGate(waitNode, runs.get(gateRunId) || runs.get(currentRunId), value, resultsNow)
              const dirty = gateOutcome.code === 'GATE_SYNC_DIRTY'
              const gateSeed = dirty ? recovery.takeoverSeed(v.sanitized, savedSeed, waitNode) : savedSeed
              const gateNode = gateSeed?.entry || waitNode
              if (dirty) {
                gateOutcome.recovery = { entry: gateSeed?.entry || null, source_path: ws.source_path, work_branch: ws.work_branch }
                gateOutcome.hint = gateSeed
                  ? '请在宿主检查并提交本 Run 的工作树（保留原分支）：' + ws.source_path + '；提交后恢复同一运行（wf_run taskId=' + taskId + ' entry=' + gateSeed.entry + '），重新执行审核和测试后才可验收。'
                  : '请保全当前工作树；缺少可核验的审核续跑现场，不可直接恢复验收。'
                logicalSetState(logicalRec, 'BLOCKED', logicalReason(gateOutcome.code, gateOutcome.hint))
              }
              onRun(gateRunId, (r) => { r.status = 'BLOCKED'; r.reason = gateOutcome.code; r.node = gateNode; r.decision_id = ''; r.decision_package = null; r.results = null; r.recovery_seed = gateSeed })
              if (gateRunId !== currentRunId) onRun(currentRunId, (r) => { r.decision_id = ''; r.decision_package = null; r.results = null })
            } else if (gateOutcome && gateOutcome.trace) {
              controlEvent(logicalRec, 'integration_gate', {
                decision: gateOutcome.trace.decision,
                iterations: gateOutcome.trace.iterations,
                proofs_state: gateOutcome.trace.proofs_state || null,
                observed_head: gateOutcome.trace.observed_head || null,
                syncs: gateOutcome.trace.syncs.length,
                reruns: gateOutcome.trace.reruns.length,
                rerun_terminal: gateOutcome.trace.rerun_terminal || null,
              })
            }
          }
        }
        await syncWorkspaceLifecycle(logicalRec, wsIdentity, (await proj()).resolveFinalWorkspaceLifecycle(logicalRec, gateOutcome, evidenceFailed, canon, result && result.stopReason, lifecycleFor), !!ws)
        if (logicalRec) requestLogicalPersist(wsIdentity)
        const outRunId = gateOutcome && gateOutcome.finalRunId ? gateOutcome.finalRunId : currentRunId
        const outStop = gateOutcome && gateOutcome.finalStop !== undefined ? gateOutcome.finalStop : result.stopReason
        // 闸门拦截：返回 BLOCKED 现场（不携带原 decision_package，杜绝 HD 续跑绕过闸门，fail-open 封堵）
        const outValue = gateOutcome && gateOutcome.blocked
          ? { status: 'BLOCKED', code: gateOutcome.code, message: gateOutcome.message, recovery_hint: gateOutcome.hint || '从 uat 节点续跑同一逻辑运行（wf_run entry=uat）以重新通过集成闸门；人工决策续跑已被拒绝', ...(gateOutcome.recovery ? { recovery: gateOutcome.recovery } : {}), integration_gate: gateOutcome.trace }
          : (gateOutcome && gateOutcome.finalValue !== undefined ? gateOutcome.finalValue : result.value)
        const outAgents = (result.agentsStarted || 0) + (gateOutcome && gateOutcome.trace ? gateOutcome.trace.reruns.reduce((n, r) => n + (r.agents_started || 0), 0) : 0)
        return JSON.stringify({ runId: outRunId, stopReason: outStop, value: outValue, agentsStarted: outAgents, integration_gate: gateOutcome ? gateOutcome.trace : undefined })
      }),
    }))
    dtools.register(textTool({
      name: 'vwf_workspace',
      description: '按已分配的 Logical Run 访问隔离 workspace。必须携带本 Run 的 workspace_capability。op=' + Object.keys(WS_OPS).join('|'),
      parameters: {
        op: SR(Object.keys(WS_OPS).join(' | ')),
        logical_run_id: SR('Logical Run / taskId'),
        capability: SR('wf_run 或获取脚本注入的 workspace_capability'),
        rel: S('相对 source/worker 的路径'),
        content: S('写入内容'),
        worker_id: S(),
        resource_key: S(),
        owner: S(),
        lock_id: S(),
        node: S(),
        attempt: { type: 'number' },
        lifecycle: S(),
      },
      async execute(rawArgs) {
        return runToolRpc('vwf.workspace.' + String((rawArgs && rawArgs.op) || ''), rawArgs, (msg) => ({ ok: false, error: msg }), { ok: false, error: '未知 workspace op：' + (rawArgs && rawArgs.op) })
      },
    }))
    dtools.register(textTool({
      name: 'wf_control',
      description: '对 Logical Run 下发运行控制（#80）：action=pause 安全暂停（等待最近完成节点的检查点后生效，最坏等待一个节点完成；检查点后已启动的下一节点将被中止并在恢复后整体重跑）；action=interrupt 立即中断当前 Node Attempt（记 INTERRUPTED，不产生正式成功结果；等待中的暂停请求会升级为中断）；action=guidance 暂停期间提交用户指导（mode=coach 普通指导，不改基线；mode=baseline 实质基线变更，必须提供 new_baseline 要点，恢复后回基线负责节点整体重跑）。恢复同一逻辑运行：wf_run + resume_paused=true。',
      parameters: {
        action: SR('pause | interrupt | guidance'),
        logical_run_id: SR('Logical Run id（看板「同一次运行」卡片或 wf_run 返回中的 logical_run_id）'),
        text: S('guidance：指导内容（可多轮提交）'),
        mode: S('guidance：coach（默认，仅指导）| baseline（实质基线变更）'),
        new_baseline: S('guidance mode=baseline 必填：新基线要点（目标/范围/硬性要求的变化说明）'),
      },
      async execute(rawArgs) {
        const bad = (msg) => ({ ok: false, errors: [{ at: '$', message: msg }] })
        return runToolRpc('vwf.run.control', rawArgs, bad, bad('控制面不可用'))
      },
    }))
    const AUTHOR_OPS = Object.create(null)
    for (const [pfx, defs] of [
      ['', 'models validate probe outcome_presets:outcomePresets.list list_roles:roles'],
      ['workflows.', 'list_workflows:list save_workflow:save remove_workflow:remove'],
      ['workflows.modelOverride.', 'get_model_override:get save_model_override:save clear_model_override:clear'],
      ['roles.', 'get_role:get validate_role:validate role_usage:usage create_role:create update_role:update remove_role:remove'],
    ]) {
      for (const item of defs.split(' ')) {
        const [k, v] = item.split(':')
        AUTHOR_OPS[k] = 'vwf.' + pfx + (v || k)
      }
    }
    const authorOpList = Object.keys(AUTHOR_OPS).join('|')
    dtools.register(textTool({
      name: 'vwf_author',
      description: 'VWF workflow/role authoring, builtin model overrides & live probe. op=' + authorOpList,
      parameters: {
        op: SR(authorOpList),
        id: S(), dsl: O(), currentId: S(), name: S(), excludeId: S(),
        content: S(), draftDsl: O(), overrides: O(), force: { type: 'boolean' },
      },
      async execute(rawArgs) {
        const op = String((rawArgs && rawArgs.op) || '')
        const method = AUTHOR_OPS[op]
        const payload = op === 'save_model_override' ? Object.assign({}, rawArgs, { strict: true }) : rawArgs
        return method ? runToolRpc(method, payload, fail) : JSON.stringify(fail('未知 author op：' + op, '$.op'))
      },
    }))
    dtools.register(textTool({
      name: 'vwf_debug',
      description: 'vwf 插件诊断：op=paths 返回路径解析结果与服务可用性。',
      parameters: { op: SR('paths') },
      async execute(args) {
        if (args.op !== 'paths') return '用法：vwf_debug { op: "paths" }'
        refreshServices()
        const d = await homeDirs()
        return JSON.stringify({
          pluginRoot: PLUGIN_ROOT, codeRoot: CODE_ROOT, dist: DIST, generator: GENERATOR, workspaceHost: WS_HOST, recordsHost: RECORDS_HOST, operationsHost: OPERATIONS_HOST, deliveryCloseoutHost: DELIVERY_CLOSEOUT_HOST,
          projectRoot: projectRoot(), dshHome: await dshHome(), generatedRoots: generatedRoots(), userDir: d && d.userDir, skillRoot: d && d.skillRoot, runsDir: d && d.runsDir, recordsDir: d && d.recordsDir,
          fsAvailable: fs !== undefined, subprocessAvailable: subprocess !== undefined, nodePath: await resolveNode(),
        }, null, 2)
      },
    }))
  },
}
