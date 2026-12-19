#!/usr/bin/env node
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createNodeModelLoopback } from './node-provider-loopback-proxy.mjs'
import { openWorkerModelCarrier } from './node-provider-bridge-protocol.mjs'
import { buildStructuredOutputPatch, extractStructuredOutput } from './structured-output.mjs'

const MAX_INPUT_BYTES = 4 * 1024 * 1024
const PROBE_TIMEOUT_MS = 110000
const require = createRequire(import.meta.url)
let workerInterrupted = false

export function isHostAbsolutePath(p, platform = process.platform) {
  if (typeof p !== 'string' || !p) return false
  if (platform === 'win32') return /^(?:[A-Za-z]:[\\/]|\/(?!\/)|(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+)/.test(p)
  return p.startsWith('/')
}

export function validateNodeProviderPayload(payload, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('node provider request must be an object')
  const route = payload.route
  const context = payload.context
  const platform = typeof options?.platform === 'string' ? options.platform : process.platform
  if (typeof payload.sessionId !== 'string' || !/^vwf-node-[a-z0-9-]+$/i.test(payload.sessionId)) throw new Error('node provider session id is invalid')
  if (!route || typeof route !== 'object' || Array.isArray(route)) throw new Error('node provider route is missing')
  if (Object.hasOwn(route, 'token')) throw new Error('route token must not enter worker')
  if (route.isolationGuarantee !== 'enforced' || typeof route.logicalRunId !== 'string'
    || typeof route.nodeId !== 'string' || !route.nodeId || typeof route.profile !== 'string' || !route.profile
    || typeof route.provider !== 'string' || !route.provider || route.provider.startsWith('vwf-node-isolated:')
    || typeof route.model !== 'string' || !route.model) {
    throw new Error('node provider route is incomplete or not isolated')
  }
  if (!context || typeof context !== 'object' || Array.isArray(context)
    || context.isolation_guarantee !== 'enforced' || context.node_id !== route.nodeId || context.profile !== route.profile
    || !isHostAbsolutePath(context.agent_cwd, platform)
    || !isHostAbsolutePath(context.scratch_path, platform)
    || !Array.isArray(context.writable_roots) || !context.capabilities || typeof context.capabilities !== 'object') {
    throw new Error('node provider context does not match route')
  }
  if (!Array.isArray(payload.prompt) || !payload.prompt.length) throw new Error('node provider prompt is missing')
  return payload
}

export function mapStopReason(events) {
  const end = Array.isArray(events) ? [...events].reverse().find((event) => event && event.type === 'turn/end') : null
  const kind = end && end.data && end.data.reason && end.data.reason.kind
  if (kind === 'completed' || kind === 'aborted' || kind === 'error' || kind === 'max-tokens') return kind
  if (kind === 'blocked') return 'refusal'
  return 'error'
}

export function encodeProtocolLine(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (character) =>
    '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')) + '\n'
}

// 真实 DSH 入口只能经 node-isolation-launcher 启动；它在加载本补丁前
// 已把整个进程树放进节点 Seatbelt。macOS 不允许再叠加 sandbox-exec，
// 因此工具继承外层限制。此处不关闭工具，也不改变外层文件和网络授权。
export function buildIsolatedNodeProfilePatch(payload, modulePath, bridge) {
  validateNodeProviderPayload(payload)
  if (typeof bridge?.modulePath !== 'string' || !isAbsolute(bridge.modulePath) || bridge.modulePath.includes('\0')
    || !Number.isInteger(bridge.port) || bridge.port < 1 || bridge.port > 65535 || !/^[a-f0-9]{64}$/.test(bridge.token || '')) {
    throw new Error('隔离节点模型桥配置无效')
  }
  return [
    '- id: sandbox-policy',
    '  config:',
    '    mode: danger-full-access',
    '- id: approval',
    '  config:',
    '    policy: never',
    '- id: permission',
    '  config:',
    '    defaultPreset: danger-full-access',
    // Only the registered bridge is allowed to perform model calls in this SDK.
    ...['llm-deepseek', 'llm-deepseek-account', 'llm-pi-ai', 'session-title-llm', 'llm-retry'].flatMap(id => ['- id: ' + id, '  disabled: true']),
    '- insert:',
    '    - id: vwf-host-model-bridge',
    '      name: ' + JSON.stringify(bridge.modulePath),
    '      config:',
    '        provider: ' + JSON.stringify(payload.route.provider),
    '        model: ' + JSON.stringify(payload.route.model),
    '        port: ' + bridge.port,
    '        token: ' + JSON.stringify(bridge.token),
    '',
    ...(payload.outputSchema === undefined ? [] : [buildStructuredOutputPatch(modulePath, payload.outputSchema)]),
  ].join('\n')
}

function send(value) {
  process.stdout.write(encodeProtocolLine(value))
}

async function readRequest() {
  const chunks = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > MAX_INPUT_BYTES) throw new Error('node provider request exceeded the input limit')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function resolveDshEntry() {
  const manifestPath = require.resolve('@deepseek-ai/dsh/package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin && manifest.bin.dsh
  if (typeof bin !== 'string' || !bin) throw new Error('@deepseek-ai/dsh manifest has no dsh CLI entry')
  return resolve(dirname(manifestPath), bin)
}

function isPathWithin(root, target) {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel))
}

function findInstalledPackageManifest(packageName, fromManifestPath) {
  const parts = packageName.split('/')
  if (parts.length > 2 || parts.some((part) => !part || part === '.' || part === '..')) return null
  if (parts.length === 2 && !parts[0].startsWith('@')) return null

  let directory = dirname(fromManifestPath)
  while (true) {
    const candidate = join(directory, 'node_modules', packageName, 'package.json')
    if (existsSync(candidate)) return realpathSync(candidate)
    const parent = dirname(directory)
    if (parent === directory) return null
    directory = parent
  }
}

// npm workspaces may hoist shared DSH dependencies to the repository-level
// node_modules. The isolated DSH process must be able to read those packages,
// but it should not gain access to the entire repository dependency tree.
export function resolveDshRuntimeRoots(dist) {
  const distRoot = realpathSync(dist)
  const localNodeModules = join(dirname(distRoot), 'node_modules')
  const nodeModules = existsSync(localNodeModules) ? realpathSync(localNodeModules) : null
  const roots = new Set([distRoot])
  if (nodeModules) roots.add(nodeModules)
  const queue = [
    require.resolve('@deepseek-ai/dsh/package.json'),
    require.resolve('@deepseek-ai/dsh-tools/package.json'),
  ]
  const visited = new Set()

  while (queue.length) {
    const manifestPath = realpathSync(queue.shift())
    if (visited.has(manifestPath)) continue
    visited.add(manifestPath)

    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
    const packageRoot = dirname(manifestPath)
    if (!nodeModules || !isPathWithin(nodeModules, packageRoot)) roots.add(packageRoot)

    for (const dependencyName of [
      ...Object.keys(manifest.dependencies || {}),
      ...Object.keys(manifest.optionalDependencies || {}),
      ...Object.keys(manifest.peerDependencies || {}),
    ]) {
      const dependencyManifest = findInstalledPackageManifest(dependencyName, manifestPath)
      if (dependencyManifest) queue.push(dependencyManifest)
    }
  }

  return [...roots].sort()
}

export function createSdkOptions(payload, files, loopbackPort) {
  const dist = dirname(fileURLToPath(import.meta.url))
  const runtimeRoots = resolveDshRuntimeRoots(dist)
  const launchSpec = {
    context: payload.context,
    dsh_entry: resolveDshEntry(),
    runtime_roots: runtimeRoots,
    runtime_files: files.patchPath ? [realpathSync(join(dirname(dist), 'package.json'))] : [],
    dsh_home: files.dshHome,
    loopback_port: loopbackPort,
  }
  const sdkOptions = {
    dshBin: join(dist, 'node-isolation-launcher.mjs'),
    profile: 'sdk',
    // 隔离 DSH 使用有限握手窗口；技术尝试数与外层预算仍由引擎管理。
    initializeTimeoutMs: 90000,
    patches: files.patchPath ? [files.patchPath] : [],
    dshHome: files.dshHome,
    processCwd: payload.context.agent_cwd,
    cwd: payload.context.agent_cwd,
    provider: payload.route.provider,
    model: payload.route.model,
    env: {
      WFM_NODE_ISOLATION_LAUNCH_SPEC: JSON.stringify(launchSpec),
    },
  }
  if (typeof payload.agentOptions?.reasoningEffort === 'string') sdkOptions.reasoningEffort = payload.agentOptions.reasoningEffort
  if (Number.isSafeInteger(payload.agentOptions?.maxTokens) && payload.agentOptions.maxTokens > 0) {
    sdkOptions.maxTokens = payload.agentOptions.maxTokens
  }
  return sdkOptions
}

export function sanitizeWorkerDiagnostic(error, secret) {
  let diagnostic = String(error && error.message || error || 'node provider worker failed')
  if (typeof secret === 'string' && secret) diagnostic = diagnostic.split(secret).join('[redacted]')
  return diagnostic.replace(/\b[a-f0-9]{64}\b/gi, '[redacted]').slice(0, 2000)
}

function errorResult(error, stopReason = 'error') {
  const failure = modelFailure(error?.failure ?? error)
  return {
    output: [],
    diagnostic: sanitizeWorkerDiagnostic(error),
    ...failure,
    stopReason,
  }
}

function modelFailure(value) {
  return {
    ...(typeof value?.code === 'string' && /^[A-Z][A-Z0-9_/-]{0,59}$/.test(value.code) ? { code: value.code } : {}),
    ...(Number.isSafeInteger(value?.status) && value.status >= 400 && value.status < 600 ? { status: value.status } : {}),
  }
}

async function execute(payload, carrier, onAccepted) {
  validateNodeProviderPayload(payload)
  if (process.platform !== 'darwin') throw new Error('node provider worker requires macOS Seatbelt')
  const dist = dirname(fileURLToPath(import.meta.url))
  const launcher = join(dist, 'node-isolation-launcher.mjs')
  const outputPlugin = join(dist, 'structured-output.mjs')
  const bridgePlugin = join(dist, 'node-provider-bridge-adapter.mjs')
  if (!existsSync(launcher)) throw new Error('packaged node isolation launcher is missing')
  if (!existsSync(bridgePlugin)) throw new Error('packaged node model bridge adapter is missing')
  if (payload.outputSchema !== undefined && !existsSync(outputPlugin)) throw new Error('packaged structured-output plugin is missing')

  const proxy = await createNodeModelLoopback(payload.route, carrier)
  const suffix = randomUUID().replaceAll('-', '')
  let dshHome = null
  let patchPath = null
  let harness
  let closeTask
  let interrupted = false
  let timedOut = false
  const timeoutError = () => Object.assign(new Error('隔离模型探针超时'), { code: 'TIMEOUT' })
  const close = () => {
    if (!harness) return Promise.resolve()
    if (!closeTask) closeTask = harness.close()
    return closeTask
  }
  const onSignal = () => {
    interrupted = true
    workerInterrupted = true
    carrier.close()
    void proxy.close().catch(() => {})
    void close().catch(() => {})
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  const probeTimer = payload.probeOnly ? setTimeout(() => {
    timedOut = true
    onSignal()
  }, PROBE_TIMEOUT_MS) : null
  probeTimer?.unref()
  try {
    dshHome = mkdtempSync(join(payload.context.scratch_path, 'vwf-dsh-home-'))
    patchPath = join(payload.context.scratch_path, '.vwf-node-profile-' + suffix + '.yml')
    writeFileSync(patchPath, buildIsolatedNodeProfilePatch(payload, outputPlugin, { modulePath: bridgePlugin, port: proxy.port, token: proxy.token }), { flag: 'wx', mode: 0o600 })
    if (interrupted) throw new Error('node provider worker was interrupted before DSH startup')
    harness = new DeepSeekHarness(createSdkOptions(payload, { dshHome, patchPath }, proxy.port))
    const session = harness.session(payload.sessionId)
    const result = await session.run(payload.probeOnly ? payload.prompt : [
      { type: 'text', text: '本节点的 DSH 进程及其全部子进程已经由外层 Seatbelt 强制隔离。DSH 内部的 danger-full-access 仅避免重复套用文件沙箱，不代表拥有主仓库、其他节点或任意网络访问权限。继续遵守节点上下文声明的可读区域和 writable_roots；工具命令直接继承这些限制，不能申请绕过。' },
      ...payload.prompt,
    ], {
      onNotification() {
        onAccepted()
      },
    }).catch(error => { throw timedOut ? timeoutError() : error })
    const stopReason = mapStopReason(result.events)
    const structured = payload.outputSchema === undefined
      ? undefined
      : extractStructuredOutput(result.events, payload.outputSchema)
    if (payload.outputSchema !== undefined && stopReason === 'completed' && structured === undefined) {
      return errorResult('DSH turn completed without a validated structured_output result')
    }
    if (timedOut) return errorResult(timeoutError())
    if (interrupted) return errorResult('node provider worker was interrupted', 'aborted')
    const end = [...result.events].reverse().find((event) => event?.type === 'turn/end')?.data?.reason
    const failure = end?.failure ?? end?.error
    const output = typeof result.finalResponse === 'string' && result.finalResponse.length
      ? [{ type: 'text', text: result.finalResponse }]
      : []
    return {
      output,
      ...(structured === undefined ? {} : { structured }),
      ...(stopReason === 'error' ? { diagnostic: 'DSH node turn ended with an error' } : {}),
      ...modelFailure(failure),
      stopReason,
    }
  } finally {
    if (probeTimer !== null) clearTimeout(probeTimer)
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    try { await close() } finally {
      try { await proxy.close() } finally {
        if (patchPath) rmSync(patchPath, { force: true })
        if (dshHome) rmSync(dshHome, { recursive: true, force: true })
      }
    }
  }
}

function prepareProbePayload(payload, root) {
  if (typeof payload?.sessionId !== 'string' || !/^vwf-node-probe-[a-z0-9-]+$/i.test(payload.sessionId) || !payload.route) throw new Error('节点模型桥探针身份无效')
  const scratch = join(root, 'scratch')
  const evidence = join(root, 'evidence')
  mkdirSync(scratch)
  mkdirSync(evidence)
  return {
    sessionId: payload.sessionId,
    probeOnly: true,
    route: { provider: payload.route.provider, model: payload.route.model, logicalRunId: payload.sessionId, nodeId: 'model-probe', profile: 'researcher', isolationGuarantee: 'enforced' },
    context: {
      node_id: 'model-probe', profile: 'researcher', isolation_guarantee: 'enforced',
      candidate_path: '', evidence_path: evidence, test_overlay_path: '', scratch_path: scratch, agent_cwd: evidence,
      capabilities: {
        candidate: { read: false, write: false }, source: { read: false, write: false },
        evidence: { read: true, write: true }, test_overlay: { read: false, write: false },
        publish: false, independent_proof: false,
      },
      writable_roots: [scratch, evidence],
    },
    prompt: [{ type: 'text', text: 'Reply with only: pong' }],
    // 探针额度必须容纳推理模型的思考输出 + 一行文本：maxTokens 计入 reasoning
    // tokens，16 会在默认推理档位下被思考耗尽（turn 以 max-tokens 结束、无文本），
    // 被误报成 Provider EMPTY_RESPONSE 并阻断启动（issue #400 预检探针实测）。
    agentOptions: { ...payload.agentOptions, maxTokens: payload.agentOptions?.maxTokens ?? 2048 },
  }
}

async function main() {
  let accepted = false
  let probeRoot
  let carrier
  workerInterrupted = false
  try {
    let payload = await readRequest()
    if (payload?.probeOnly === true) {
      probeRoot = mkdtempSync(join(tmpdir(), 'vwf-model-probe-'))
      payload = prepareProbePayload(payload, probeRoot)
    }
    carrier = openWorkerModelCarrier()
    const result = await execute(payload, carrier, () => {
      if (accepted) return
      accepted = true
      send({ type: 'accepted' })
    })
    if (!accepted) throw new Error('DSH SDK run completed without confirming prompt acceptance')
    send({ type: 'result', result })
  } catch (error) {
    if (accepted) send({ type: 'result', result: errorResult(error, workerInterrupted && error?.code !== 'TIMEOUT' ? 'aborted' : 'error') })
    else {
      send({ type: 'error', message: sanitizeWorkerDiagnostic(error), ...modelFailure(error?.failure ?? error) })
      process.exitCode = 78
    }
  } finally {
    carrier?.close()
    if (probeRoot) rmSync(probeRoot, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void main()
