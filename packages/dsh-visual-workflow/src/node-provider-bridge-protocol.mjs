import { Socket } from 'node:net'

export const BRIDGE_MAX_LINE = 4 * 1024 * 1024
export const BRIDGE_MAX_REQUESTS = 256

export function encodeBridgeLine(value) {
  const line = JSON.stringify(value).replace(/[\u007f-\uffff]/g, (character) =>
    '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')) + '\n'
  if (line.length > BRIDGE_MAX_LINE) throw new Error('节点模型桥消息超出大小限制')
  return line
}

export function openWorkerModelCarrier(env = process.env) {
  const marker = env.DSH_SUBPROCESS_CONTROL
  Reflect.deleteProperty(env, 'DSH_SUBPROCESS_CONTROL')
  if (marker !== 'pipe') throw new Error('节点模型桥缺少受信控制管道')
  // DSH subprocess control:pipe 保留 fd 7；它是 worker 的私有句柄，不继承至 SDK。
  return createWorkerModelCarrier(new Socket({ fd: 7, readable: true, writable: true, allowHalfOpen: true }))
}

export function createWorkerModelCarrier(channel) {
  let sequence = 0
  let closed = false
  let buffer = ''
  const pending = new Map()
  channel.setEncoding('utf8')

  function close() {
    if (closed) return
    closed = true
    for (const state of pending.values()) {
      state.error = new Error('宿主模型桥控制管道已关闭')
      state.wake?.()
    }
    channel.destroy()
  }

  function send(frame) {
    if (closed) throw new Error('宿主模型桥控制管道已关闭')
    channel.write(encodeBridgeLine(frame))
  }

  function receive(line) {
    if (!line || line.length > BRIDGE_MAX_LINE) throw new Error('宿主模型桥返回消息过长')
    const frame = JSON.parse(line)
    const state = pending.get(frame?.id)
    if (!state || state.cancelled) return // 取消与传输中的一条消息允许交叉。
    if (frame.type === 'item') {
      if (state.item !== undefined || state.finished || !Object.hasOwn(frame, 'value')) throw new Error('宿主模型桥违反流量控制')
      state.item = frame.value
    } else if (frame.type === 'end' || frame.type === 'error') {
      if (state.finished || state.item !== undefined) throw new Error('宿主模型桥重复或过早结束')
      state.finished = true
      if (frame.type === 'error') state.error = Object.assign(new Error('宿主模型桥调用失败'), { failure: frame.failure })
    } else throw new Error('宿主模型桥返回未知控制消息')
    state.wake?.()
  }

  channel.on('data', (text) => {
    if (closed) return
    try {
      buffer += text
      let boundary
      while ((boundary = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 1)
        receive(line)
      }
      if (buffer.length > BRIDGE_MAX_LINE) close()
    } catch { close() }
  })
  for (const event of ['end', 'close', 'error']) channel.on(event, close)

  async function* call(op, request, signal) {
    signal?.throwIfAborted()
    if (sequence >= BRIDGE_MAX_REQUESTS || pending.size >= 2) throw new Error('节点模型桥请求超出预算')
    const id = sequence + 1
    const state = { item: undefined, error: null, cancelled: false, finished: false, wake: null }
    pending.set(id, state)
    const cancel = () => {
      if (state.cancelled || state.finished) return
      state.cancelled = true
      try { send({ type: 'cancel', id }) } catch { /* channel already closed */ }
      state.wake?.()
    }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      send({ type: 'request', id, op, request })
      sequence = id
      if (signal?.aborted) cancel()
      for (;;) {
        signal?.throwIfAborted()
        if (state.error) throw state.error
        if (state.item !== undefined) {
          const item = state.item
          state.item = undefined
          yield item
          if (!state.cancelled) send({ type: 'ack', id })
        } else if (state.finished) return
        else await new Promise(resolve => { state.wake = resolve })
      }
    } finally {
      signal?.removeEventListener('abort', cancel)
      if (sequence >= id) cancel()
      pending.delete(id)
    }
  }

  return { call, close }
}
