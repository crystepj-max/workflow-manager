import { test } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { once } from 'node:events'
import { createNodeModelLoopback } from '../../packages/dsh-visual-workflow/src/node-provider-loopback-proxy.mjs'

const route = { provider: 'configured-subscription', model: 'selected' }

function post(bridge, path, body, options = {}) {
  return fetch(`http://127.0.0.1:${bridge.port}${path}`, {
    method: 'POST', signal: options.signal,
    headers: { authorization: 'Bearer ' + bridge.token, 'content-type': 'application/json', ...options.headers },
    body: JSON.stringify(body),
  })
}

test('loopback model bridge rejects wrong capability, model, provider, paths, CONNECT and request shape', async (t) => {
  const calls = []
  const bridge = await createNodeModelLoopback(route, { async *call(...args) { calls.push(args) } })
  t.after(() => bridge.close())
  assert.equal(bridge.host, '127.0.0.1')
  assert.equal((await post(bridge, '/v1/model', route, { headers: { authorization: 'Bearer wrong' } })).status, 403)
  assert.equal((await post(bridge, '/v1/model', { ...route, model: 'other' })).status, 403)
  assert.equal((await post(bridge, '/v1/model', { ...route, provider: 'other' })).status, 403)
  assert.equal((await post(bridge, '/v1/model', route, { headers: { origin: 'https://example.test' } })).status, 403)
  assert.equal((await post(bridge, '/v1/model?url=https://example.test', route)).status, 404)
  assert.equal((await post(bridge, '/v1/model', { ...route, url: 'https://example.test' })).status, 400)
  assert.equal((await post(bridge, '/v1/stream', { ...route, request: {} }, { headers: { 'content-type': 'text/plain' } })).status, 415)
  const socket = net.createConnection({ host: bridge.host, port: bridge.port })
  await once(socket, 'connect')
  const response = once(socket, 'data')
  socket.write(`CONNECT api.deepseek.com:443 HTTP/1.1\r\nHost: ${bridge.host}:${bridge.port}\r\nAuthorization: Bearer ${bridge.token}\r\n\r\n`)
  assert.match(String((await response)[0]), /^HTTP\/1\.1 403 Forbidden/)
  socket.destroy()
  assert.deepEqual(calls, [], '不合法请求不得到达受信宿主')
})

test('model metadata and stream use the same node lease without cancelling a completed tool call turn', async (t) => {
  const observed = []
  const bridge = await createNodeModelLoopback(route, {
    async *call(op, request, signal) {
      observed.push({ op, request, signal })
      if (op === 'resolve') yield { provider: route.provider, id: route.model }
      else {
        yield { type: 'tool-call-delta', index: 0, id: 'tool', name: 'structured_output', argumentsDelta: '{"done":true}' }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      }
    },
  })
  t.after(() => bridge.close())
  const model = await post(bridge, '/v1/model', route)
  const metadata = (await model.text()).trim().split('\n').map(JSON.parse)
  assert.deepEqual(metadata, [{ type: 'item', value: { provider: route.provider, id: route.model } }, { type: 'end' }])
  const request = { reasoningEffort: 'high', maxTokens: 77, messages: [{ role: 'user', content: [{ type: 'text', text: '请求' }] }] }
  for (let i = 0; i < 2; i++) {
    const response = await post(bridge, '/v1/stream', { ...route, request })
    const events = (await response.text()).trim().split('\n').map(JSON.parse)
    assert.equal(events[0].value.type, 'tool-call-delta')
    assert.equal(events[1].value.reason.kind, 'tool-calls')
    assert.equal(events[2].type, 'end')
  }
  assert.deepEqual(observed.map(({ op, request }) => [op, request]), [['resolve', undefined], ['stream', request], ['stream', request]])
  assert.ok(observed.every(({ signal }) => !signal.aborted), '完成的子流不会误取消后续工具轮次')
})

test('aborted model HTTP stream stops the matching host operation and cannot authorize another node', async (t) => {
  let observedAbort
  const aborted = new Promise(resolve => { observedAbort = resolve })
  const fixture = { async *call(_op, _req, signal) {
    const stopping = new Promise(resolve => signal.addEventListener('abort', () => { observedAbort(); resolve() }, { once: true }))
    yield { type: 'text-delta', text: 'first' }
    await stopping
  } }
  const first = await createNodeModelLoopback(route, fixture)
  const second = await createNodeModelLoopback(route, fixture)
  t.after(() => Promise.all([first.close(), second.close()]))
  assert.notEqual(first.token, second.token)
  assert.equal((await post(second, '/v1/model', route, { headers: { authorization: 'Bearer ' + first.token } })).status, 403)
  const controller = new AbortController()
  const response = await post(first, '/v1/stream', { ...route, request: {} }, { signal: controller.signal })
  await response.body.getReader().read()
  controller.abort()
  await aborted
})
