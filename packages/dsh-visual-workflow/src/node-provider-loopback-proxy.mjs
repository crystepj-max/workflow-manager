import { randomBytes, timingSafeEqual } from 'node:crypto'
import dgram from 'node:dgram'
import http from 'node:http'
import net from 'node:net'
import { once } from 'node:events'
import { BRIDGE_MAX_LINE, encodeBridgeLine } from './node-provider-bridge-protocol.mjs'

const HOST = '127.0.0.1'
const MAX_REQUEST_MS = 300000

function bindLocal(owner, listen) {
  return new Promise((resolve, reject) => {
    owner.once('error', reject)
    listen(() => { owner.off('error', reject); resolve() })
  })
}

function closeLocal(owner) {
  return new Promise(resolve => {
    try { owner.close(resolve) } catch { resolve() }
  })
}

async function reserveOtherTransports(port, reserved) {
  // SBPL `remote ip "localhost:…"` 不能细分 IPv6/UDP。同端口其余本地传输必须被占用，
  // 但不提供任何功能，避免节点意外连接碰巧占用同端口的其他本地进程。
  const specs = [
    [net.createServer(socket => socket.destroy()), (owner, ready) => owner.listen({ port, host: '::1', ipv6Only: true }, ready), true],
    [dgram.createSocket('udp4'), (owner, ready) => owner.bind(port, HOST, ready), false],
    [dgram.createSocket({ type: 'udp6', ipv6Only: true }), (owner, ready) => owner.bind(port, '::1', ready), true],
  ]
  for (const [owner, bind, ipv6] of specs) {
    try {
      await bindLocal(owner, ready => bind(owner, ready))
      reserved.push(owner)
    } catch (error) {
      await closeLocal(owner)
      if (!ipv6 || !['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes(error?.code)) throw error
    }
  }
}

function reject(response, status) {
  if (response.headersSent) return response.destroy()
  response.writeHead(status, { connection: 'close', 'content-length': '0', 'cache-control': 'no-store' })
  response.end()
}

async function readInvocation(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > BRIDGE_MAX_LINE) {
      // Iteration normally destroys the socket on early exit; either way no host call occurs.
      return null
    }
    chunks.push(chunk)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return null }
}

/** Narrow per-invocation model RPC, not an outbound proxy. */
export async function createNodeModelLoopback(route, carrier) {
  if (typeof route?.provider !== 'string' || !route.provider || typeof route.model !== 'string' || !route.model
    || typeof carrier?.call !== 'function') throw new Error('节点模型桥缺少固定路由或受信输送通道')
  const secret = randomBytes(32).toString('hex')
  const authorization = Buffer.from('Bearer ' + secret)
  const sockets = new Set()
  let closing
  let active = 0
  let activeStream = false
  const server = http.createServer((request, response) => {
    const handler = async () => {
      const address = `${HOST}:${server.address()?.port}`
      if (request.socket.remoteAddress !== HOST || request.headers.host !== address
        || request.headers.origin !== undefined || request.headers.upgrade !== undefined) return reject(response, 403)
      const claimed = Buffer.from(request.headers.authorization || '')
      if (claimed.length !== authorization.length || !timingSafeEqual(claimed, authorization)) return reject(response, 403)
      if (request.method !== 'POST') return reject(response, 405)
      const op = request.url === '/v1/model' ? 'resolve' : request.url === '/v1/stream' ? 'stream' : null
      if (!op) return reject(response, 404)
      if (request.headers['content-type'] !== 'application/json') return reject(response, 415)
      const length = Number(request.headers['content-length'])
      if (Number.isFinite(length) && length > BRIDGE_MAX_LINE) return reject(response, 413)
      if (active >= 2 || (op === 'stream' && activeStream)) return reject(response, 429)
      active++
      if (op === 'stream') activeStream = true
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(MAX_REQUEST_MS)])
      const cancel = () => { if (!response.writableFinished) controller.abort() }
      const destroy = () => response.destroy()
      response.once('close', cancel)
      signal.addEventListener('abort', destroy, { once: true })
      try {
        const body = await readInvocation(request)
        if (!body || Array.isArray(body) || typeof body !== 'object') return reject(response, 400)
        if (body.provider !== route.provider || body.model !== route.model) return reject(response, 403)
        const allowed = op === 'resolve' ? ['provider', 'model'] : ['provider', 'model', 'request']
        if (Object.keys(body).some((key) => !allowed.includes(key)) || (op === 'stream' && (!body.request || typeof body.request !== 'object' || Array.isArray(body.request)))) return reject(response, 400)
        signal.throwIfAborted()
        response.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-store', connection: 'close' })
        try {
          for await (const item of carrier.call(op, body.request, signal)) {
            if (!response.write(encodeBridgeLine({ type: 'item', value: item }))) await once(response, 'drain', { signal })
          }
          response.end(encodeBridgeLine({ type: 'end' }))
        } catch (error) {
          if (!signal.aborted && !response.destroyed) response.end(encodeBridgeLine({ type: 'error', failure: error?.failure ?? { code: 'MODEL_BRIDGE_FAILED', message: '节点模型桥调用失败' } }))
        }
      } finally {
        active--
        if (op === 'stream') activeStream = false
        response.off('close', cancel)
        signal.removeEventListener('abort', destroy)
      }
    }
    void handler().catch(() => reject(response, 502))
  })
  server.maxConnections = 8
  server.headersTimeout = 10000
  server.requestTimeout = 10000
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.on('connect', (_request, socket) => { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n') })
  server.on('upgrade', (_request, socket) => socket.destroy())
  server.on('checkContinue', (_request, response) => reject(response, 417))
  const reserved = []
  try {
    await bindLocal(server, ready => server.listen(0, HOST, ready))
    await reserveOtherTransports(server.address().port, reserved)
  } catch (error) {
    await Promise.all([closeLocal(server), ...reserved.map(closeLocal)])
    throw error
  }
  const port = server.address().port
  const close = () => {
    if (!closing) {
      for (const socket of sockets) socket.destroy()
      closing = Promise.all([closeLocal(server), ...reserved.map(closeLocal)]).then(() => undefined)
    }
    return closing
  }
  for (const owner of [server, ...reserved]) owner.on('error', () => { void close() })
  return { host: HOST, port, token: secret, close }
}
