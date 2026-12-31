import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const messages = JSON.parse(readFileSync(new URL('../locales/zh.json', import.meta.url), 'utf8'))

test('会话侧栏实时更新，原生节点可跳转和返回，隔离记录只读，无结果的节点不可跳转', async () => {
  const dom = new JSDOM('<main>原生主会话内容</main><aside id="panel"></aside>', { url: 'http://localhost/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const React = await import('react')
  const { createRoot } = await import('react-dom/client')
  const slots = new Map()
  const timers = new Set()
  const opened = []
  const address = { kind: 'session', sessionId: 'child', parentSessionId: 'main', mode: 'one-shot' }
  let resolveMain
  let stale = false
  let status = 'RUNNING'
  let dismissals = 0
  const host = {
    async call(method, input) {
      if (method === 'vwf.i18n') return { messages }
      assert.equal(method, 'vwf.conversation.runs')
      if (input.sessionId === 'child') return { runs: [], parentSessionId: 'main' }
      if (input.sessionId === 'other') return { runs: [] }
      assert.equal(input.sessionId, 'main')
      if (stale) return new Promise(resolve => { resolveMain = resolve })
      return { runs: [
        { id: 'recent', title: '完整功能开发', taskId: 'task-1', status, nodes: [
          { id: 'check', label: '资格检查', status: 'completed', attempts: [] },
          { id: 'dev', label: '开发', status: status === 'RUNNING' ? 'running' : 'completed', attempts: [
            { id: 'dev-1', label: '开发', status: 'completed', target: address },
          ] },
          { id: 'review', label: '审核', status: 'completed', attempts: [
            { id: '1:result', label: '审核', status: 'completed', target: { kind: 'record', recordKind: 'isolated' }, detail: '真实摘要 <script>不是代码</script>' },
          ] },
          { id: 'uat', label: '验收', status: 'completed', attempts: [
            { id: '1:result', label: '验收', status: 'completed', target: { kind: 'record', recordKind: 'summary' }, detail: '另一个节点的摘要' },
          ] },
        ] },
        { id: 'older', title: '此前运行', status: 'COMPLETED', nodes: [] },
      ] }
    },
  }
  const slotApi = {
    inject(key, callback) { callback(); return () => slots.delete(key) },
    register({ name }, renderer) { slots.set(name, renderer); return () => slots.delete(name) },
  }
  new Function('React', 'host', 'styles', source)(React, host, { insert() {} }).apply({
    get: name => name === 'slots' ? slotApi : name === 'uiWorkspace' ? { openSession: target => opened.push(target) } : undefined,
    interval(fn, delay) { assert.equal(delay, 3000); timers.add(fn); return () => timers.delete(fn) },
  })
  const container = document.querySelector('aside')
  const root = createRoot(container)
  const Slot = slots.get('conversation.session.panel.section')
  const show = sessionId => React.act(async () => { root.render(React.createElement(Slot, { sessionId, dismissOverlay: () => dismissals++ })) })
  const button = name => Array.from(container.querySelectorAll('button')).find(el => el.getAttribute('aria-label') === name || el.textContent.includes(name))
  try {
    await show('main')
    assert.match(container.textContent, /完整功能开发/)
    assert.match(container.textContent, /此前运行/)
    assert.equal(container.textContent.includes('无可打开的会话'), false, '无入口的节点不再渲染占位行')
    assert.equal(button('打开节点会话：资格检查'), undefined)
    assert.equal(document.querySelector('main').textContent, '原生主会话内容')
    assert.equal(Array.from(container.querySelectorAll('button')).some(el => el.textContent === '资格检查'), false)
    await React.act(async () => button('打开节点会话：开发').click())
    assert.deepEqual(opened, [{ childSessionId: 'child', parentSessionId: 'main', mode: 'one-shot' }])
    assert.equal(dismissals, 1)
    await React.act(async () => button('查看执行记录：审核').click())
    assert.match(container.querySelector('.vwf-session-record').textContent, /只读执行记录.*真实摘要/s)
    assert.equal(container.querySelectorAll('.vwf-session-record').length, 1)
    assert.equal(button('查看执行记录：验收').getAttribute('aria-expanded'), 'false')
    assert.equal(container.querySelector('script'), null)
    assert.equal(opened.length, 1)
    status = 'WAITING_HUMAN'
    await React.act(async () => { await [...timers][0]() })
    assert.match(container.textContent, /等待人工/)
    stale = true
    await React.act(async () => { void [...timers][0]() })
    await show('other')
    assert.equal(container.textContent, '')
    await React.act(async () => { resolveMain({ runs: [{ title: '不得出现的旧会话' }] }) })
    assert.equal(container.textContent, '')
    await show('child')
    assert.doesNotMatch(container.textContent, /完整功能开发/)
    await React.act(async () => button('返回主会话').click())
    assert.deepEqual(opened.at(-1), 'main')
  } finally {
    await React.act(async () => root.unmount())
    assert.equal(timers.size, 0)
    dom.window.close()
  }
})
