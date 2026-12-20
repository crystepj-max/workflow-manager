'use strict'

// Port：只接受宿主能力，不获取全局配置或直接联网。列表、探针与 worker 启动共享准入。
function create({ readPolicy, findSubagent, probeWorker }) {
  const byId = (a, b) => a < b ? -1 : a > b ? 1 : 0
  // #74 Runtime Preflight Probe（运行前模型可用性探针）────────────────
  // Static Validation 回答"配置是否合法"；Probe 回答"当前是否具备实际模型运行
  // 条件"：对去重后的 provider+model 做最小真实调用（不携带业务正文/角色 Prompt/
  // 产物，不评价回答质量）。探针降级（llm 服务无生成流能力）只如实标注，不伪装
  // available；BLOCKED 只用于探针明确失败（可恢复的外部问题）。
  // 缓存（审查 R1 阻断项修复）：宿主 llm 服务不暴露凭证可观察信号，无法检测
  // credential 变化——因此只保留 5s 去抖窗口（防一键检测连点）且只缓存全部可用
  // 的结果；失败结果永不缓存（修复凭证后立即重探立即生效）；Run Preflight 恒为
  // 真实探测（force）。「credential/context 变化即失效」由 5s 失效上界 + 失败不
  // 缓存共同保证。
  const PROBE_DEBOUNCE_MS = 5000
  const probeCache = new Map() // 指纹 → { at, results }；仅性能优化，重启即失效
  // 这是执行形态准入，不是端点路由。llm 目录只有 ID/名称，不证明插件不会在宿主执行工具。
  const reviewedModelOnly = new Set(['deepseek-official', 'cursor-subscription', 'workbuddy', 'workbuddy-global', 'openai-codex'])
  const externalAgents = new Set(['antigravity-acp'])
  async function providerAccess(llm) {
    const allowed = new Set(reviewedModelOnly)
    try {
      for (const p of await Promise.resolve(llm?.listConfigurableProviders?.()) || []) {
        // DSH 自己的 HTTP provider 配置层（OpenAI/Anthropic 等），不是任意第三方的自报标签。
        if (p && p.settingsNs === 'llm-pi-ai' && typeof p.provider === 'string') allowed.add(p.provider)
      }
    } catch { /* 未能核实来源的 provider 默认拒绝 */ }
    try {
      const text = await readPolicy()
      if (text && text.length <= 16384) {
        const data = JSON.parse(text)
        if (Array.isArray(data?.modelOnly)) for (const id of data.modelOnly) {
          if (typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id)) allowed.add(id)
        }
      }
    } catch { /* 文件损坏不扩大权限 */ }
    return (id) => {
      if (externalAgents.has(id) || findSubagent(id)) return {
        status: 'isolation_unsupported', code: 'EXTERNAL_AGENT_ISOLATION_REQUIRED',
        message: 'Provider「' + id + '」会委派外部 Agent；当前未验证其 LOC-041 隔离，不能用于隔离节点。请改用支持隔离的纯模型路由。',
      }
      if (!allowed.has(id)) return {
        status: 'isolation_unsupported', code: 'ISOLATED_PROVIDER_NOT_APPROVED',
        message: 'Provider「' + id + '」未确认是纯模型调用。请改选受支持路由，或由宿主管理员核实后登记 isolated-model-providers.json。',
      }
      return null
    }
  }
  const probeOk = (r) => r.status === 'available'
  // 不阻断启动的探针结论：这些状态不表达"该绑定不可用"的事实，只是探针自身
  // 的局限（宿主无生成流能力 / 探针请求形态被宿主拒绝）。阻断只留给对绑定本身
  // 有结论的失败（配置缺失、鉴权、配额、不可达、模型不存在…），否则探针缺陷
  // 会变成"全量 BLOCKED"（UAT-02 教训）。
  const probeBlocksStart = (r) => !probeOk(r)
  // sanitized DSL / 快照 provider_model → 去重绑定集合（provider+model 相同只探一次）
  function dedupeProbeBindings(nodeBindings) {
    const out = new Map()
    for (const [nodeId, pm] of Object.entries(nodeBindings || {})) {
      if (!pm || typeof pm !== 'object' || (!pm.provider && !pm.model)) continue
      const provider = String(pm.provider || 'default')
      const model = String(pm.model || 'default')
      const key = provider + '\u0000' + model
      let b = out.get(key)
      if (!b) { b = { key: key, provider: provider, model: model, nodes: [] }; out.set(key, b) }
      b.nodes.push(String(nodeId))
    }
    return Array.from(out.values())
  }
  function probeBindingsOfDsl(dsl) {
    const map = {}
    for (const n of (dsl && dsl.nodes) || []) if (n && n.id && !n.mechanical && n.model) map[String(n.id)] = n.model
    return dedupeProbeBindings(map)
  }
  // 绑定 → 配置事实（listProviders/listModels）：provider 是否注册、model 是否
  // 在已配置目录中。这不是可用性判定（目录成员资格是 advisory），而是"节点绑定
  // 指向的路由是否还存在"的判定：UAT-02 实测——已删除配置的 v4-pro/v4-flash 上游
  // 仍能应答，只有配置判定能识别它们"确实不可用"（用户口径：配置已删除即不可用）。
  // 目录读不到（listProviders 抛错 / listModels 抛错或返回空目录）一律按"无法判定"
  // 处理，退回真实探针结论，避免目录不完整造成新的误报。
  async function probeCatalog(llm, bindings) {
    const access = await providerAccess(llm)
    let registered
    try {
      const list = (await Promise.resolve(llm.listProviders())) || []
      registered = new Set(list.map((p) => String((p && (p.id || p.provider || p.name)) || '')).filter(Boolean))
    } catch (e) { registered = null }
    const models = new Map()
    for (const b of bindings || Array.from(registered || [], (provider) => ({ provider }))) {
      if (!registered?.has(b.provider) || models.has(b.provider) || access(b.provider)) continue
      let set = null
      try {
        const list = (await Promise.resolve(llm.listModels(b.provider))) || []
        const ids = list.map((m) => String((m && (m.id || m.model || m.name)) || '')).filter(Boolean)
        set = ids.length ? new Set(ids) : null // 空目录视为未知，不据此判不可用
      } catch (e) { set = null }
      models.set(b.provider, set)
    }
    return { registered, models, access }
  }
  // 配置判定结论（null = 无法判定/配置正常，交给真实探针）
  function classifyProbeBinding(catalog, binding) {
    const access = catalog.access(binding.provider)
    if (access?.code === 'EXTERNAL_AGENT_ISOLATION_REQUIRED') return access
    if (!catalog.registered) return {
      status: 'probe_degraded', code: 'LLM_SERVICE_UNAVAILABLE',
      message: '无法读取宿主模型目录；隔离节点不会绕过准入启动。',
    }
    if (!catalog.registered.has(binding.provider)) {
      return {
        status: 'provider_not_configured',
        code: 'PROVIDER_NOT_CONFIGURED',
        message: 'Provider「' + binding.provider + '」当前未配置（可能已删除或改名）：请检查该节点的模型绑定。',
      }
    }
    if (access) return access
    const models = catalog.models.get(binding.provider)
    if (models && !models.has(binding.model)) {
      return {
        status: 'model_not_configured',
        code: 'MODEL_NOT_CONFIGURED',
        message: '模型「' + binding.model + '」不在 Provider「' + binding.provider + '」当前已配置的模型目录中（可能已删除或改名）：请重新选择该节点的模型。',
      }
    }
    return null
  }
  // 探针上下文指纹：绑定列表 + llm provider 目录。目录变化（增删 provider/模型，
  // 即 credential/context 变化的可观察事实）即换指纹，缓存失效。
  function probeFingerprint(catalog, bindings) {
    return JSON.stringify(bindings.map((b) => [b.key, classifyProbeBinding(catalog, b)?.code || '',
      Array.from(catalog.models.get(b.provider) || []).sort(), b.agentOptions || null]).sort((a, b) => byId(a[0], b[0])))
  }
  // 错误安全清洗：剥离常见凭证/密钥形态，限长；只用于展示，不参与路由解析
  function sanitizeProbeMessage(raw) {
    let t = String(raw == null ? '' : raw)
    t = t.replace(/sk-[A-Za-z0-9_-]{6,}/g, 'sk-***')
    t = t.replace(/Bearer\s+[A-Za-z0-9._~+/-]{6,}/gi, 'Bearer ***')
    t = t.replace(/(api[-_]?key|token|password)["'=:\s]+[A-Za-z0-9._~+/-]{6,}/gi, '$1 ***')
    t = t.replace(/AIza[0-9A-Za-z_-]{10,}/g, 'AIza***')
    t = t.replace(/eyJ[A-Za-z0-9_-]{10,}(\.[A-Za-z0-9_-]+){1,2}/g, 'jwt-***')
    t = t.replace(/\b[0-9a-f]{24,}\b/gi, '***')
    return t.slice(0, 300)
  }
  // 宿主 LlmError.code（provider-neutral）+ HTTP status → 七类探针结论。
  // 码表覆盖两套事实源：dsh 宿主 llm 运行时（QUOTA/TIMEOUT/UNKNOWN_MODEL/
  // TRANSPORT/SERVER/NO_ADAPTER/HTTP_N…）与仓内适配器（NETWORK/PROVIDER…），
  // status 作兜底维度（402 配额 / 404 模型不存在 / 5xx 不可达）。
  function classifyProbeFailure(err) {
    const code = String((err && err.code) || '').toUpperCase()
    const status = (err && err.failure && typeof err.failure.status === 'number') ? err.failure.status : null
    const message = sanitizeProbeMessage((err && err.message) || err)
    // 桥侧已把宿主内部契约异常归一为稳定码；这里只保留分类，不再携带原始报错。
    if (code === 'PROBE_INTERNAL_ERROR') return { status: 'probe_internal_error', code, message: '探针请求未被宿主接受（疑似探针/宿主缺陷，非 Provider 结论）。' }
    if (code === 'AUTH') return { status: status === 403 ? 'permission_denied' : 'auth_failed', code: code || 'AUTH', message: message }
    // 配额判定含中文 Provider 文案（UAT-01 实测：zai 429 + 「余额不足或无可用资源包」），
    // 须先于 RATE_LIMIT——同一 429 在余额耗尽时应报 quota 而非 rate_limit
    if (code === 'QUOTA' || code === 'QUOTA_EXCEEDED' || status === 402 || /余额不足|无可用资源包|请充值|usage[\s_-]*limit[\s_-]*(has\s*)?been[\s_-]*reached|insufficient/i.test(message)) return { status: 'quota', code: code || 'QUOTA', message: message }
    if (code === 'RATE_LIMIT') return { status: 'rate_limit', code: code, message: message }
    if (code === 'TIMEOUT' || code === 'ABORTED') return { status: 'timeout', code: code || 'TIMEOUT', message: message }
    if (code === 'UNKNOWN_MODEL' || code === 'HTTP_404' || code === 'HTTP_403' || code === 'CONTEXT_WINDOW_EXCEEDED' || status === 404) return { status: 'model_unavailable', code: code || 'HTTP_404', message: message }
    if (code === 'NO_ADAPTER' || code === 'NETWORK' || code === 'TRANSPORT' || code === 'SERVER' || code === 'HTTP_5XX' || (status !== null && status >= 500)) return { status: 'provider_unreachable', code: code, message: message }
    if (/fetch failed|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ECONNRESET|network/i.test(message)) return { status: 'provider_unreachable', code: code || 'TRANSPORT', message: message }
    // 探针自身请求形态 / 宿主内部脚本异常（不是 Provider 的结论）：单独成类，
    // 否则探针缺陷会被伪装成"其他 Provider 错误"，把误报指向 Provider（UAT-02
    // 实测：content.some is not a function 曾被报成 provider_error）。此类不阻断启动。
    if (code === 'UNKNOWN' && /is not a function|Cannot read propert|Cannot destructure|is not iterable|undefined is not an object|of undefined|of null/i.test(message)) {
      return { status: 'probe_internal_error', code: code, message: '探针请求未被宿主接受（疑似探针/宿主缺陷，非 Provider 结论）：' + message }
    }
    return { status: 'provider_error', code: code || 'UNKNOWN', message: message }
  }
  // 同一条 SDK / Seatbelt / 模型桥链路；探针只使用临时现场，不分配业务 workspace。
  async function probeOneBinding(binding, signal) {
    const base = { key: binding.key, provider: binding.provider, model: binding.model, nodes: binding.nodes.slice() }
    const started = Date.now()
    const finish = (status, code, message) => ({ ...base, status, code, message: message || '', checked_at: Date.now(), duration_ms: Date.now() - started })
    try {
      const r = await probeWorker({
        route: { provider: binding.provider, model: binding.model }, agentOptions: binding.agentOptions,
      }, { signal })
      if (!r?.ok || !r.result) return finish('isolation_unavailable', 'MODEL_BRIDGE_UNAVAILABLE', '隔离模型桥无法完成探针：' + sanitizeProbeMessage(r?.error || '无结果'))
      const result = r.result
      if (result.stopReason === 'completed' || result.stopReason === 'max-tokens') {
        if (result.output?.some((part) => part?.type === 'text' && part.text?.trim())) {
          return finish('available', 'OK', '')
        }
        // max-tokens + 无文本 = 探针额度被推理模型的思考输出耗尽（探针自身
        // 请求形态问题），不是 Provider 的结论：单独归类，不伪装成 EMPTY_RESPONSE。
        if (result.stopReason === 'max-tokens') {
          return finish('probe_internal_error', 'PROBE_TOKEN_BUDGET', '探针输出额度不足以容纳推理模型的思考输出，探针请求形态问题，非 Provider 结论。')
        }
        return finish('provider_error', 'EMPTY_RESPONSE', '隔离模型探针未收到有效输出。')
      }
      // worker 把失败形状平铺在结果顶层（{code,status}），failure 仅嵌套载体；
      // 双读保证 403/402 等上游状态参与分类（B：403 → permission_denied）。
      const failure = { ...(result.failure || {}), ...(Number.isSafeInteger(result.status) ? { status: result.status } : {}) }
      const c = classifyProbeFailure({ code: result.code, message: result.diagnostic || '隔离模型探针未完成', failure })
      return finish(c.status, c.code, c.message)
    } catch (e) {
      // worker 启动失败（缺控制管道/路径无效等）抛的是无 code 普通 Error：
      // 归一为隔离面结论，绝不让探针本身以 ReferenceError 崩掉整轮探测。
      if (!e?.code) return finish('isolation_unavailable', 'MODEL_BRIDGE_UNAVAILABLE', sanitizeProbeMessage(String(e?.message || e)))
      const c = classifyProbeFailure(e)
      return finish(c.status, c.code, c.message)
    }
  }
  // 去重并发探测；成功结果短时缓存（credential/context 变化 → 指纹变化 → 失效；
  // force 跳过缓存）。缓存仅性能优化，不作长 Run 持续可用保证。
  async function probeBindings(llm, bindings, opts) {
    const force = !!(opts && opts.force)
    const catalog = await probeCatalog(llm, bindings)
    const fingerprint = probeFingerprint(catalog, bindings)
    // 去抖窗口（5s）只服务一键检测连点；命中时以当前请求 bindings 回填 nodes
    //（指纹不含 workflow 身份，防止跨工作流回填错误受影响节点）。
    const hit = force ? null : probeCache.get(fingerprint)
    if (hit && Date.now() - hit.at < PROBE_DEBOUNCE_MS) {
      const byKey = new Map(bindings.map((b) => [b.key, b.nodes]))
      return {
        ok: hit.results.every(probeOk),
        results: hit.results.map((r) => ({ ...r, nodes: byKey.get(r.key) || r.nodes, cached: true })),
        fingerprint: fingerprint,
        cached: true,
      }
    }
    const results = await Promise.all(bindings.map((b) => {
      // 配置判定先行：绑定指向的路由已不存在（Provider/Model 从配置里删除或改名）
      // 时不必也不应发起真实调用——它表达的是"配置已失效"，而不是"网络此刻不通"。
      const configFailure = classifyProbeBinding(catalog, b)
      if (configFailure) {
        return {
          key: b.key, provider: b.provider, model: b.model, nodes: b.nodes.slice(),
          status: configFailure.status, code: configFailure.code, message: configFailure.message,
          checked_at: Date.now(), duration_ms: 0, catalog: 'not_configured',
        }
      }
      return probeOneBinding(b, opts?.signal)
    }))
    // 只缓存全部可用结果：失败永不缓存——修复凭证/配额后立即重探立即生效
    if (results.every(probeOk)) {
      probeCache.set(fingerprint, { at: Date.now(), results: results })
      while (probeCache.size > 32) probeCache.delete(probeCache.keys().next().value)
    }
    return { ok: results.every(probeOk), results: results, fingerprint: fingerprint, cached: false }
  }
  // 探针失败一行摘要（BLOCKED reason 与回执用）；已清洗，不含凭证
  function probeFailureSummary(results) {
    return (results || []).filter((r) => !probeOk(r))
      .map((r) => r.provider + '/' + r.model + '：' + r.status + (r.message ? '（' + r.message + '）' : ''))
      .join('；')
  }

  return { providerAccess, probeCatalog, probeBindings, probeBindingsOfDsl, probeFailureSummary, probeBlocksStart, probeOk }
}

module.exports = { create }
