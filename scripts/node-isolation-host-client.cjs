'use strict'

const MAX_WORKER_LINE = 1024 * 1024
const MAX_WORKER_OUTPUT = 4 * 1024 * 1024
const MAX_BRIDGE_LINE = 4 * 1024 * 1024
const MAX_BRIDGE_INPUT = 64 * 1024 * 1024
const MAX_BRIDGE_OUTPUT = 16 * 1024 * 1024
const MAX_BRIDGE_REQUESTS = 256
let probeSequence = 0

// WFM-81：仅观测与复制既有判定；缺历史字段必须保持 unknown / null。
function isolationFieldsOf(value) {
  const v = value || {}
  const level = v.isolation_guarantee
  return {
    isolation_guarantee: level === 'enforced' || level === 'unavailable' ? level : 'unknown',
    isolation_probe: v.isolation_probe && typeof v.isolation_probe === 'object' ? JSON.parse(JSON.stringify(v.isolation_probe)) : null,
    independent_proof_eligible: typeof v.independent_proof_eligible === 'boolean' ? v.independent_proof_eligible : null,
    independent_proof_block_reason: typeof v.independent_proof_block_reason === 'string' ? v.independent_proof_block_reason : null,
  }
}

async function recordIsolation(rec, probe, dsl, hostCall) {
  if (!rec) return () => undefined
  const fields = isolationFieldsOf({
    isolation_guarantee: probe && probe.guarantee,
    isolation_probe: probe ? { backend: probe.backend || null, evidence: probe.evidence || {}, recorded_at: Date.now() } : null,
  })
  const nodes = {}
  for (const node of (dsl && dsl.nodes) || []) {
    if (!node || node.mechanical) continue
    let gate = null
    if (fields.isolation_guarantee !== 'unknown') {
      try {
        const r = await hostCall('canIssueProof', {
          isolation_guarantee: fields.isolation_guarantee, profile: String(node.profile || ''),
          node_capabilities: node.node_capabilities || undefined,
        })
        if (r && r.ok && r.decision && typeof r.decision.ok === 'boolean') gate = r.decision
      } catch { /* 资格查询不可用只影响观测，不代替原签发闸门 */ }
    }
    nodes[node.id] = {
      ...fields,
      independent_proof_eligible: gate ? gate.ok : null,
      independent_proof_block_reason: gate ? (gate.ok ? null : String(gate.reason || '')) : 'independent_proof_eligibility_unknown',
    }
  }
  const metadata = { isolation_guarantee: fields.isolation_guarantee, isolation_probe: fields.isolation_probe }
  // 准备与执行分开：失败的再次准备不能替换上一真实执行段的 current。
  // 调用者只在 engine.start 成功返回句柄后调用此提交函数；引擎记录只取段级字段。
  const commit = () => {
    Object.assign(rec, metadata)
    rec.node_isolation = nodes
    return metadata
  }
  // 首次未执行的准备仍需可见，但不代表存在引擎段或执行成果。
  if (!(rec.segments || []).length && !(rec.node_attempts || []).length) commit()
  // 含失败的启动尝试；这份历史不表示创建过引擎段或执行过节点。
  rec.isolation_history = (rec.isolation_history || []).concat([{
    isolation_guarantee: fields.isolation_guarantee, isolation_probe: fields.isolation_probe, node_isolation: nodes,
  }])
  return commit
}

function createNodeIsolationHostClient(dependencies = {}) {
  return async function nodeIsolationHostCall(command, input = {}, options = {}) {
    if (command === 'spawnProviderWorker') return startProviderWorker(input, options, dependencies)
    if (command === 'probeModelBridge') {
      if (!validRoute(input.route)) throw new Error('模型桥探针缺少精确模型路由')
      const payload = {
        sessionId: 'vwf-node-probe-' + Date.now().toString(36) + '-' + (++probeSequence).toString(36),
        route: { provider: input.route.provider, model: input.route.model },
        agentOptions: input.agentOptions,
        probeOnly: true,
      }
      const worker = await startProviderWorker(payload, options, dependencies)
      try { await worker.accepted; return { ok: true, result: await worker.result } }
      finally { await worker.dispose() }
    }
    const script = dependencies.scriptPath
    if (!script || (await dependencies.readTextIfExists(script)) === null) {
      return { ok: false, notFound: true, error: 'node-isolation-host.mjs 未找到（LOC-041 集成未部署）' }
    }
    const runNode = dependencies.runNode
    if (typeof runNode !== 'function') throw new Error('node isolation host 子进程能力不可用')
    const result = await runNode([script, command, JSON.stringify(input || {})], {
      graceMs: options.graceMs || 30000,
      maxBytes: options.maxBytes || 256 * 1024,
    })
    if (!result.ok) return { ok: false, error: 'node isolation host 调用失败：' + result.detail }
    try {
      const parsed = JSON.parse(result.stdout)
      return parsed.ok ? parsed : Object.assign({ ok: false, error: parsed.error || 'node isolation host 业务错误', detail: parsed.detail }, parsed)
    } catch {
      return { ok: false, error: 'node isolation host 输出不可解析', raw: result.stdout }
    }
  }
}

function hostPlatform() {
  return (typeof process !== 'undefined' && process && typeof process.platform === 'string') ? process.platform : 'linux'
}

// 宿主本机绝对路径校验：POSIX 仅接受 `/` 根路径（拒绝被 POSIX 当作相对路径的 `C:\...`/`C:/...`），
// Windows 接受完整盘符路径（`C:\...`/`C:/...`）、UNC 路径（`\\host\share`）及根路径 `/`，拒绝盘符相对路径（`C:foo`）。
function isHostAbsolutePath(p, platform = hostPlatform()) {
  if (typeof p !== 'string' || !p) return false
  if (platform === 'win32') return /^(?:[A-Za-z]:[\\/]|\/(?!\/)|(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+)/.test(p)
  return p.startsWith('/')
}

async function startProviderWorker(payload, options, dependencies) {
  const subprocess = dependencies.subprocess
  if (!subprocess || typeof subprocess.spawn !== 'function' || typeof dependencies.resolveNode !== 'function'
    || typeof dependencies.openModelBridge !== 'function' || typeof AbortController !== 'function') {
    throw new Error('隔离节点模型桥不可用')
  }
  if (!validRoute(payload?.route) || typeof payload?.sessionId !== 'string' || !/^vwf-node-[a-z0-9-]+$/i.test(payload.sessionId)) {
    throw new Error('模型桥缺少受信模型路由或调用身份')
  }
  if (options.signal?.aborted) throw new Error('节点模型桥已取消')
  const platform = typeof dependencies.platform === 'string' ? dependencies.platform : hostPlatform()
  const node = await dependencies.resolveNode()
  const workerPath = dependencies.workerPath
  const cwd = payload.probeOnly === true ? '/' : payload.context?.agent_cwd
  if (!isHostAbsolutePath(node, platform) || !isHostAbsolutePath(workerPath, platform) || !isHostAbsolutePath(cwd, platform)) {
    throw new Error('node provider worker 启动路径无效')
  }
  const serialized = JSON.stringify(payload)
  const lease = await dependencies.openModelBridge(payload, options)
  let handle
  try {
    if (!lease || typeof lease.resolveModel !== 'function' || typeof lease.stream !== 'function') throw new Error('受信模型桥句柄不完整')
    if (options.signal?.aborted) throw new Error('节点模型桥已取消')
    handle = subprocess.spawn({
      argv: [node, workerPath],
      cwd,
      // worker 只桥接宿主已解析的模型，实际 SDK 环境由启动垫片另外按白名单重建。
      env: { NODE_OPTIONS: undefined, DSH_HOME: undefined, HOME: undefined, TMPDIR: undefined, OPENAI_API_KEY: undefined, DEEPSEEK_API_KEY: undefined },
      stdio: { stdin: { data: serialized }, stdout: 'pipe', stderr: { maxBytes: 16 * 1024 }, control: 'pipe' },
      graceMs: 30000,
      signal: options.signal,
    })
    if (!handle?.stdout || !handle.done || typeof handle.terminate !== 'function' || typeof handle.waitForExit !== 'function'
      || !handle.control || typeof handle.control.write !== 'function' || typeof handle.control.setEncoding !== 'function') {
      throw new Error('node provider subprocess 未提供受管 stdout/exit/terminate/control 接口')
    }
    const closeBridge = serveModelBridge(handle.control, lease, payload, options.signal)
    return createWorkerHandle(handle, closeBridge)
  } catch (error) {
    if (handle?.done) Promise.resolve(handle.done).catch(() => {})
    try { handle?.terminate?.(); await handle?.waitForExit?.() } catch { /* preserve start failure */ }
    try { await lease?.dispose?.() } catch { /* preserve start failure */ }
    throw error
  }
}

function createWorkerHandle(handle, closeBridge) {
  let resolveAccepted
  let rejectAccepted
  let resolveResult
  let rejectResult
  const accepted = new Promise((resolve, reject) => { resolveAccepted = resolve; rejectAccepted = reject })
  const result = new Promise((resolve, reject) => { resolveResult = resolve; rejectResult = reject })
  accepted.catch(() => {})
  result.catch(() => {})

  let buffer = ''
  let totalOutput = 0
  let acceptedState = false
  let exited = false
  let finalResult
  let failure
  let disposeTask

  const fail = (error) => {
    if (failure) return
    failure = error instanceof Error ? error : new Error(String(error))
    if (!acceptedState) rejectAccepted(failure)
    rejectResult(failure)
    void closeBridge().catch(() => {})
    if (!exited) {
      try { handle.terminate() } catch { /* waitForExit remains the cleanup authority */ }
    }
  }

  const consumeLine = (line) => {
    if (!line) return
    if (line.length > MAX_WORKER_LINE) throw new Error('node provider worker protocol line exceeded limit')
    const message = JSON.parse(line)
    if (!message || typeof message !== 'object' || typeof message.type !== 'string') throw new Error('node provider worker sent an invalid protocol event')
    if (message.type === 'accepted') {
      if (acceptedState) throw new Error('node provider worker sent duplicate acceptance')
      acceptedState = true
      resolveAccepted()
      return
    }
    if (message.type === 'result') {
      if (!acceptedState || finalResult !== undefined) throw new Error('node provider worker sent a result out of order')
      if (!message.result || typeof message.result !== 'object') throw new Error('node provider worker result is missing')
      finalResult = message.result
      return
    }
    if (message.type === 'error') {
      const error = new Error(typeof message.message === 'string' ? message.message : 'node provider worker failed')
      if (typeof message.code === 'string' && BRIDGE_CODE.test(message.code)) error.code = message.code
      if (Number.isSafeInteger(message.status) && message.status >= 400 && message.status < 600) error.failure = { status: message.status }
      throw error
    }
    throw new Error('node provider worker sent an unknown protocol event')
  }

  handle.stdout.on('data', (chunk) => {
    if (failure) return
    try {
      const text = typeof chunk === 'string' ? chunk : String(chunk)
      totalOutput += text.length
      if (totalOutput > MAX_WORKER_OUTPUT) throw new Error('node provider worker output exceeded limit')
      buffer += text
      if (buffer.length > MAX_WORKER_LINE && !buffer.includes('\n')) throw new Error('node provider worker protocol line exceeded limit')
      let newline
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        consumeLine(line)
      }
    } catch (error) { fail(error) }
  })
  handle.stdout.on('error', fail)
  Promise.resolve(handle.done).then(async (outcome) => {
    exited = true
    await closeBridge()
    if (failure) return
    if (!acceptedState) {
      fail(new Error('node provider worker exited before prompt acceptance'))
      return
    }
    if (outcome.exitCode !== 0) {
      fail(new Error('node provider worker exit ' + (outcome.exitCode === null ? outcome.signal : outcome.exitCode)))
      return
    }
    if (buffer) {
      try { consumeLine(buffer) } catch (error) { fail(error); return }
    }
    if (finalResult === undefined) {
      fail(new Error('node provider worker exited without a result'))
      return
    }
    resolveResult(finalResult)
  }, fail).catch(fail)

  const dispose = () => {
    if (!disposeTask) {
      disposeTask = (async () => {
        const closing = closeBridge()
        closing.catch(() => {})
        if (!exited) handle.terminate()
        const empty = await handle.waitForExit()
        if (!empty) throw new Error('node provider worker process range did not become empty')
        await closing
      })()
      disposeTask.catch(() => {})
    }
    return disposeTask
  }
  return { accepted, result, dispose }
}

function record(value) { return !!value && typeof value === 'object' && !Array.isArray(value) }
function validRoute(value) {
  return record(value) && typeof value.provider === 'string' && !!value.provider && !value.provider.startsWith('vwf-node-isolated:')
    && typeof value.model === 'string' && !!value.model
}

const MESSAGE_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool'])
function bridgeBlock(block) {
  if (record(block)) {
    const { type, text, id, name, arguments: args, toolName } = block
    if ((type === 'text' || type === 'reasoning') && typeof text === 'string') return { type, text }
    if (type === 'tool-call' && [id, name, args].every(value => typeof value === 'string')) return { type, id, name, arguments: args }
    if ((type === 'tool-addition' || type === 'tool-removal') && typeof toolName === 'string') return { type, toolName }
  }
  // Durable attachment IDs belong to a different store; the host must not dereference them.
  throw Object.assign(new Error('节点模型桥不接受附件引用或未知内容块'), { code: 'BRIDGE_CONTENT_UNSUPPORTED' })
}

function bridgeRequest(value, invocation, replay, probe) {
  if (!record(value) || !Array.isArray(value.messages) || !value.messages.length
    || Object.keys(value).some(key => !['messages', 'system', 'tools', 'toolHistory', 'reasoningEffort', 'maxTokens', 'temperature', 'stop'].includes(key))) {
    throw new Error('节点模型桥收到无效调用')
  }
  const out = { sessionId: invocation.sessionId, messages: value.messages.map(message => {
    if (!record(message) || !MESSAGE_ROLES.has(message.role) || !Array.isArray(message.content)) throw new Error('节点模型桥消息无效')
    const content = message.content.map(bridgeBlock)
    const item = { role: message.role, content }
    if (typeof message.id === 'string') item.id = message.id
    if (item.role === 'assistant') {
      const remembered = replay.get(message.source?.replayState?.response?.vwfBridgeReplay)
      // Only substitute a host-owned envelope for the exact assistant blocks previously dispatched.
      item.source = { kind: 'model', provider: invocation.route.provider, model: invocation.route.model,
        ...(remembered?.content === JSON.stringify(content) ? { replayState: remembered.envelope } : {}) }
    } else if (item.role === 'tool') {
      if (typeof message.toolCallId !== 'string') throw new Error('节点模型桥工具调用 ID 无效')
      item.toolCallId = message.toolCallId
      item.source = { kind: 'tool', callId: item.toolCallId }
      if (message.isError === true) item.isError = true
    } else if (item.role === 'system') {
      item.source = { ...(record(message.source) ? message.source : {}), kind: 'system-prompt' }
    } else if (item.role === 'user' && item.id !== undefined) item.source = { kind: 'user' }
    return item
  }) }
  if (typeof value.system === 'string') out.system = value.system
  if (!probe && Array.isArray(value.tools)) out.tools = value.tools
  if (!probe && record(value.toolHistory)) out.toolHistory = value.toolHistory
  for (const [key, valid] of [
    ['reasoningEffort', entry => typeof entry === 'string' && entry.length > 0 && entry.length <= 100],
    ['maxTokens', entry => Number.isSafeInteger(entry) && entry > 0 && entry <= 1000000],
    ['temperature', Number.isFinite],
    ['stop', entry => Array.isArray(entry) && entry.every(item => typeof item === 'string')],
  ]) {
    if (value[key] === undefined) continue
    if (!valid(value[key])) throw Object.assign(new Error('节点模型桥请求参数无效'), { code: 'BRIDGE_INVALID_CONTROLS' })
    out[key] = value[key]
  }
  return out
}

function modelMetadata(info, route) {
  if (!record(info) || info.provider !== route.provider || (info.id ?? info.model) !== route.model) throw new Error('宿主模型桥解析了不同模型')
  const result = { provider: route.provider, id: route.model, name: typeof info.name === 'string' ? info.name : route.model, inputModalities: ['text'] }
  if (Number.isSafeInteger(info.context?.contextWindow) && info.context.contextWindow > 0) result.context = { contextWindow: info.context.contextWindow }
  if (Number.isSafeInteger(info.defaultMaxTokens) && info.defaultMaxTokens > 0) result.defaultMaxTokens = info.defaultMaxTokens
  if (Array.isArray(info.reasoning?.efforts)) {
    result.reasoning = { efforts: info.reasoning.efforts.filter(e => typeof e?.id === 'string').map(e => ({ id: e.id, name: typeof e.name === 'string' ? e.name : e.id })) }
    if (typeof info.reasoning.defaultEffort === 'string') result.reasoning.defaultEffort = info.reasoning.defaultEffort
  }
  if (info.systemPromptUpdate === 'in-history') result.systemPromptUpdate = info.systemPromptUpdate
  if (info.toolUpdate === 'in-history' || info.toolUpdate === 'addition-only') result.toolUpdate = info.toolUpdate
  return result
}

const BRIDGE_CODE = /^[A-Z][A-Z0-9_/-]{0,59}$/
function safeProviderFailure(value, cancelled = false) {
  let code = typeof value?.code === 'string' && BRIDGE_CODE.test(value.code) ? value.code : (cancelled ? 'ABORTED' : 'MODEL_BRIDGE_FAILED')
  const message = String(value?.message ?? '').slice(0, 2000)
  if (!cancelled && (value?.status === 402 || /余额不足|无可用资源包|请充值|usage[\s_-]*limit[\s_-]*(has\s*)?been[\s_-]*reached|insufficient[_\s]+(?:quota|balance|credit)/i.test(message))) code = 'QUOTA'
  else if (code === 'UNKNOWN' && /is not a function|Cannot read propert|Cannot destructure|is not iterable|undefined is not an object|of undefined|of null/i.test(message)) code = 'PROBE_INTERNAL_ERROR'
  return { code, message: '节点模型调用失败（' + code + '）',
    ...(Number.isSafeInteger(value?.status) && value.status >= 400 && value.status < 600 ? { status: value.status } : {}),
    ...(Number.isSafeInteger(value?.providerRetryAfterMs) && value.providerRetryAfterMs > 0 ? { providerRetryAfterMs: Math.min(60000, value.providerRetryAfterMs) } : {}) }
}

function serveModelBridge(channel, lease, invocation, signal) {
  const calls = new Map()
  const replay = new Map()
  let latestId = 0
  let closing
  let buffer = ''
  let totalInput = 0
  let totalOutput = 0
  channel.setEncoding('utf8')

  function close() {
    if (!closing) closing = Promise.resolve().then(() => {
      signal?.removeEventListener('abort', onClose)
      for (const call of calls.values()) cancel(call)
      replay.clear()
      channel.destroy()
      return lease.dispose?.()
    })
    return closing
  }
  const onClose = () => { void close().catch(() => {}) }

  function send(frame) {
    if (closing) throw new Error('节点模型桥已关闭')
    // ASCII on the wire keeps character and byte limits identical on both sides of the VM.
    const line = JSON.stringify(frame).replace(/[\u007f-\uffff]/g, character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')) + '\n'
    totalOutput += line.length
    if (line.length > MAX_BRIDGE_LINE || totalOutput > MAX_BRIDGE_OUTPUT) throw new Error('节点模型桥输出超出预算')
    channel.write(line)
  }

  function cancel(call) {
    call.controller.abort()
    call.ack?.()
  }

  async function item(id, call, value) {
    if (call.controller.signal.aborted) return
    await new Promise((resolve, reject) => {
      call.ack = resolve
      try { send({ type: 'item', id, value }) } catch (error) { reject(error) }
    })
    call.ack = null
  }

  async function dispatch(frame, call) {
    const { id, op } = frame
    const abort = call.controller.signal
    try {
      if (op === 'resolve') {
        await item(id, call, modelMetadata(await lease.resolveModel(abort), invocation.route))
      } else {
        const request = bridgeRequest(frame.request, invocation, replay, invocation.probeOnly === true)
        const blocks = new Map()
        let finished = false
        const chunks = await lease.stream(request, abort)
        for await (const chunk of chunks) {
          if (abort.aborted) break
          if (!record(chunk) || finished) throw new Error('宿主模型桥流式事件无效')
          let wire
          if (chunk.type === 'block-start' && ['text', 'reasoning', 'tool-call'].includes(chunk.blockType)) {
            wire = { type: chunk.type, index: chunk.index, blockType: chunk.blockType }
          } else if (chunk.type === 'block-end') {
            wire = { type: chunk.type, index: chunk.index, block: bridgeBlock(chunk.block) }
            blocks.set(chunk.index, wire.block)
          } else if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
            wire = { type: chunk.type, index: chunk.index, text: chunk.text }
          } else if (chunk.type === 'tool-call-delta') {
            wire = { type: chunk.type, index: chunk.index, id: chunk.id, name: chunk.name, argumentsDelta: chunk.argumentsDelta }
          } else if (chunk.type === 'usage') {
            const usage = {}
            for (const key of ['inputTokens', 'outputTokens', 'totalTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
              if (Number.isSafeInteger(chunk.usage?.[key]) && chunk.usage[key] >= 0) usage[key] = chunk.usage[key]
            }
            if (usage.inputTokens === undefined || usage.outputTokens === undefined) throw new Error('宿主模型桥计量事件不完整')
            wire = { type: 'usage', usage }
          } else if (chunk.type === 'finish' && ['stop', 'tool-calls', 'max-tokens', 'error', 'aborted'].includes(chunk.reason?.kind)) {
            const kind = chunk.reason.kind
            finished = true
            wire = { type: 'finish', reason: { kind } }
            if (kind === 'aborted' || kind === 'error') wire.reason.failure = safeProviderFailure(chunk.reason.failure, kind === 'aborted')
            // Keep native replay envelopes in this invocation only; never serialize them into the sandbox.
            if ((kind === 'stop' || kind === 'tool-calls') && record(chunk.replayState) && blocks.size) {
              replay.set(id, { envelope: chunk.replayState, content: JSON.stringify([...blocks].sort((a, b) => a[0] - b[0]).map((entry) => entry[1])) })
              if (replay.size > 64) replay.delete(replay.keys().next().value)
              wire.replayState = { response: { vwfBridgeReplay: id } }
            }
          } else throw new Error('宿主模型桥不支持该流式事件')
          await item(id, call, wire)
          if (abort.aborted) break
        }
        if (!abort.aborted && !finished) throw Object.assign(new Error('宿主模型桥未收到流式终态'), { code: 'STREAM_CLOSED' })
      }
      if (!abort.aborted) send({ type: 'end', id })
    } catch (error) {
      if (!abort.aborted) {
        try { send({ type: 'error', id, failure: safeProviderFailure(error?.failure ?? error) }) } catch { onClose() }
      }
    } finally { calls.delete(id) }
  }

  function consume(line) {
    if (!line || line.length > MAX_BRIDGE_LINE) throw new Error('模型桥控制消息长度异常')
    const frame = JSON.parse(line)
    if (!record(frame) || !Number.isSafeInteger(frame.id) || frame.id <= 0) throw new Error('模型桥控制消息格式异常')
    const call = calls.get(frame.id)
    if (frame.type === 'cancel') { if (call) cancel(call); return }
    if (frame.type === 'ack') { call?.ack?.(); return }
    if (frame.type !== 'request' || !['resolve', 'stream'].includes(frame.op) || frame.id !== latestId + 1
      || frame.id > MAX_BRIDGE_REQUESTS || calls.size >= 2 || (frame.op === 'stream' && [...calls.values()].some(entry => entry.op === 'stream'))) {
      throw new Error('模型桥控制请求无效或超出预算')
    }
    latestId = frame.id
    const next = { controller: new AbortController(), ack: null, op: frame.op }
    calls.set(frame.id, next)
    void dispatch(frame, next)
  }

  channel.on('data', (data) => {
    if (closing) return
    try {
      buffer += String(data)
      totalInput += String(data).length
      if (totalInput > MAX_BRIDGE_INPUT) throw new Error('节点模型桥输入超出预算')
      let index
      while ((index = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, index); buffer = buffer.slice(index + 1); consume(line) }
      if (buffer.length > MAX_BRIDGE_LINE) throw new Error('模型桥控制消息长度异常')
    } catch { onClose() }
  })
  channel.on('error', onClose)
  channel.on('close', onClose)
  channel.on('end', onClose)
  signal?.addEventListener('abort', onClose, { once: true })
  if (signal?.aborted) onClose()
  return close
}

module.exports = { createNodeIsolationHostClient, isolationFieldsOf, recordIsolation, isHostAbsolutePath }
