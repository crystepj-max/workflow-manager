import { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import { BRIDGE_MAX_LINE } from './node-provider-bridge-protocol.mjs'

export const name = 'vwf-host-model-bridge'
export const inject = ['llm']

function failureError(failure) {
  const code = typeof failure?.code === 'string' ? failure.code : 'MODEL_BRIDGE_FAILED'
  const message = '节点模型桥调用失败（' + code + '）'
  const facts = { message, code, ...(failure?.status === undefined ? {} : { status: failure.status }),
    ...(failure?.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: failure.providerRetryAfterMs }) }
  return typeof LlmError.fromFailure === 'function' ? LlmError.fromFailure(facts) : new LlmError(message, code, facts)
}

export function validateBridgeConfig(config) {
  if (!config || typeof config.provider !== 'string' || !config.provider || typeof config.model !== 'string' || !config.model
    || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 || !/^[a-f0-9]{64}$/.test(config.token || '')) {
    throw new Error('隔离 SDK 模型桥配置无效')
  }
  return config
}

class BridgeAdapter extends LlmAdapter {
  constructor(config) { super(); this.config = validateBridgeConfig(config) }

  providerInfo(provider) { return { id: provider, name: provider } }

  async listModels(provider) { return [await this.resolveModel(provider, this.config.model)] }

  async resolveModel(provider, model, signal) {
    let metadata
    for await (const value of this.call('/v1/model', provider, model, undefined, signal)) {
      if (metadata !== undefined) throw failureError()
      metadata = value
    }
    if (metadata?.provider !== provider || metadata?.id !== model) throw failureError()
    return metadata
  }

  async *stream(options) {
    const request = {}
    for (const key of ['messages', 'system', 'tools', 'toolHistory', 'reasoningEffort', 'maxTokens', 'temperature', 'stop']) {
      if (options[key] !== undefined) request[key] = options[key]
    }
    let finish
    for await (const chunk of this.call('/v1/stream', options.provider, options.model, request, options.signal)) {
      if (finish) throw failureError()
      if (chunk?.type === 'finish') finish = chunk
      else yield chunk
    }
    if (!finish) throw failureError({ code: 'STREAM_CLOSED' })
    // Commit the finish only after the IPC stream confirms clean completion. This prevents the
    // SDK's iterator-return after a terminal chunk from cancelling a healthy upstream call.
    yield finish
  }

  async *call(path, provider, model, request, signal) {
    if (provider !== this.config.provider || model !== this.config.model) throw failureError({ code: 'MODEL_BRIDGE_ROUTE_DENIED' })
    const url = `http://127.0.0.1:${this.config.port}${path}`
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal,
      headers: { authorization: 'Bearer ' + this.config.token, 'content-type': 'application/json' },
      body: JSON.stringify({ provider, model, request }),
    })
    if (!response.ok || !response.body) {
      await response.body?.cancel()
      throw failureError({ code: 'MODEL_BRIDGE_HTTP_' + response.status })
    }
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let ended = false
    try {
      for (;;) {
        const read = await reader.read()
        if (read.done) break
        buffer += decoder.decode(read.value, { stream: true })
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          if (ended || index > BRIDGE_MAX_LINE) throw failureError()
          const frame = JSON.parse(buffer.slice(0, index))
          buffer = buffer.slice(index + 1)
          if (frame.type === 'item') yield frame.value
          else if (frame.type === 'error') throw failureError(frame.failure)
          else if (frame.type === 'end') ended = true
          else throw failureError()
        }
        if (buffer.length > BRIDGE_MAX_LINE) throw failureError()
      }
      if (buffer || !ended) throw failureError()
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }
}

export function apply(ctx, config) {
  const adapter = new BridgeAdapter(config)
  ctx.llm.registerAdapter([config.provider], adapter)
}
