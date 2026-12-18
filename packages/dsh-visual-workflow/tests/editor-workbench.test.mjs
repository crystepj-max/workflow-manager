// FEAT-84 · 编排台工作流模板编辑器（画布独立滚动 / 业务路由 / 撤销历史）
//
// 覆盖规格 §15 验收条件中可在仓库内自动验证的部分：
//   V-1 两层表面与关闭后位置保留（列表 / 筛选）；V-2 三段独立滚动；
//   V-3 业务文案渐进披露（技术词只在高级层）；V-4 多结果路由与连接清单不漏边；
//   V-5 调用重试 / 业务回环 / 返工轮次三类不同标签与说明；V-7 内置模板结构只读；
//   V-8 工作区语义 token 与深色兜底成对；V-9 窄屏流程 / 配置切换与 Escape 分层关闭；
//   V-11 节点配置三档 tab（业务词在前，高级设置 / JSON 不切过去不渲染）；
//   V-12 画布自上而下（入口在顶部、流程向下展开，同级并排）；
//   V-13「查看连接」按钮 + 弹窗，分类标识与不漏边要求不变。
// V-6（撤销历史语义）由 client.smoke.mjs 既有用例覆盖；V-10 的真实 DSH 验收不在本文件。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { JSDOM } from 'jsdom'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
const { dashboardProjectionOf } = require(join(here, '..', '..', '..', 'scripts', 'dashboard-projection.cjs'))
const validationCore = require(join(here, '../../../scripts/validate-core.cjs'))
// 真实内置模板：扇出（并行研究组）+ 汇总 + 三类连接齐备（V-4 要求的第三类模板）
const EXPLORE_DSL = JSON.parse(readFileSync(join(here, '..', '..', '..', 'templates', 'wf-explore.json'), 'utf8'))
const src = readFileSync(join(here, '..', 'src', 'client.js'), 'utf8')

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
globalThis.window = dom.window
globalThis.document = dom.window.document
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true })
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const React = await import('react')
const { createRoot } = await import('react-dom/client')
const { act } = React

const flush = () => new Promise((resolve) => setImmediate(resolve))

// 防抖（HISTORY_DEBOUNCE_MS / VALIDATE_DEBOUNCE_MS）在默认桩下不触发，与 client.smoke 同口径
function makeTimeout(fn, delay) {
  if (typeof fn !== 'function') return () => {}
  if (delay === 0) { fn(); return () => {} }
  return () => {}
}

// ── 用例数据 ────────────────────────────────────────────────────────────────
// 多结果 + 业务回环 + 调用重试 + $end：连接清单必须逐条覆盖，分类互斥
const DIAG_DSL = {
  id: 'wf-diag',
  name: '诊断与修复',
  description: '多结果诊断',
  entry: 'check',
  control: { maxRounds: 3 },
  nodes: [
    {
      id: 'check', label: '检查结果', profile: 'tester', goal: '检查实现',
      output: { schema: { type: 'object', properties: { route: { type: 'string', enum: ['pass', 'need-fix', 'invalid', 'blocked'] } } }, outcomePath: '$.route' },
    },
    { id: 'fix', label: '修复问题', profile: 'dev', goal: '按检查意见修复', model: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } },
    { id: 'review', label: '复核结论', profile: 'reviewer', goal: '复核原判断是否成立', model: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } },
  ],
  edges: [
    { from: 'check', to: 'fix', outcome: 'need-fix' },
    { from: 'check', to: 'review', outcome: 'invalid' },
    { from: 'check', to: '$end', outcome: 'blocked' },
    { from: 'fix', to: 'check', outcome: 'RETRY_CHECK', countRound: true },
    { from: 'check', to: 'check', on: 'technical' },
    { from: 'fix', to: 'review', on: 'success' },
  ],
}

const PLAIN_DSL = {
  id: 'wf1', name: '测试流', description: 'seed', entry: 'node-1',
  control: { maxRounds: 9 },
  nodes: [
    { id: 'node-1', profile: 'legacy-role', label: '节点1', goal: 'g' },
    { id: 'node-2', profile: 'dev', label: '节点2', goal: 'g2' },
  ],
  edges: [{ from: 'node-1', to: 'node-2', on: 'success' }],
}

const BUILTIN_DSL = {
  id: 'wf-builtin', name: '内置流程', description: '内置模板', entry: 'b1',
  control: { maxRounds: 3 },
  nodes: [
    { id: 'b1', profile: 'legacy-role', label: '内置步骤一', goal: 'g' },
    { id: 'b2', profile: 'dev', label: '内置步骤二', goal: 'g2' },
  ],
  edges: [{ from: 'b1', to: 'b2', on: 'success' }],
}

const ROLES = [
  { id: 'legacy-role', name: '调度', summary: '分发', builtin: true },
  { id: 'dev', name: '开发', summary: '实现', builtin: true },
  { id: 'tester', name: '测试', summary: '检查', builtin: true },
  { id: 'reviewer', name: '审核', summary: '复核', builtin: true },
]

// ── 运行环境（与真实插件同形的动态客户端装配）──────────────────────────────
function makeRuntime(opts) {
  const options = opts || {}
  const state = { saved: [], overrides: {}, overrideCalls: [], list: options.list || [{ id: 'wf1', name: '测试流', description: 'seed', builtin: false, dsl: JSON.parse(JSON.stringify(options.dsl || PLAIN_DSL)) }] }
  const rpc = async (method, args) => {
    switch (method) {
      case 'vwf.workflows.list':
        return state.list.map((w) => ({ id: w.id, name: w.name, description: w.description, builtin: !!w.builtin, dsl: w.dsl }))
      case 'vwf.models':
        // 对象形态为宿主现役响应；字符串目录仅旧回退夹具（恢复卡用例按 id 读 ID）
        return options.modelCatalog
          || (options.providers ? { providers: options.providers } : null)
          || { providers: [{ id: 'deepseek-official', models: ['deepseek-v4-pro', 'deepseek-v4-flash'] }] }
      case 'vwf.roles':
        return { roles: ROLES }
      case 'vwf.runs.list':
        // #75 S-4：看板行挂载级样本（options.s4Runs 注入，行为真实 RPC 同形状）
        // T2d：行级 logical_summary 随 runs.list 下发（从 options.s4Lr 派生，同宿主口径）
        return {
          runs: (options.s4Runs || []).map((r) => {
            const rec = options.s4Lr && r.logical_run_id ? options.s4Lr[r.logical_run_id] : null
            if (!rec) return { ...r }
            const ws = rec.workspace || null
            return {
              ...r,
              logical_summary: {
                title: rec.title || '', updated_at: rec.updated_at || null,
                lifecycle_state: rec.lifecycle && rec.lifecycle.state ? String(rec.lifecycle.state) : '',
                completion_type: rec.completion && rec.completion.type ? String(rec.completion.type) : '',
                outcomes: [], isolation_guarantee: rec.isolation_guarantee || 'unknown',
                workspace: ws ? { workspace_id: ws.workspace_id || null, workspace_path: ws.workspace_path || null, source_path: ws.source_path || null, mode: ws.mode || ws.workspace_mode || null } : null,
                rework: { max_attempts: 0, segment_scan: false },
              },
            }
          }),
        }
      case 'vwf.logicalRuns.get':
        if (options.s4Lr && options.s4Lr[args.logical_run_id]) return { found: true, record: JSON.parse(JSON.stringify(options.s4Lr[args.logical_run_id])) }
        return { found: false, record: null }
      case 'vwf.outcomePresets.list':
        // #75 S-2b：与真实构建产物同源（docs/design/outcome-presets.json）
        return { ok: true, schemaVersion: 1, presets: JSON.parse(readFileSync(join(here, '../../../docs/design/outcome-presets.json'), 'utf8')).presets }
      case 'vwf.validate':
        if (options.kernelValidate) {
          const result = validationCore.validateBlueprint(validationCore.projectToBlueprint(args.dsl))
          const fieldErrors = {}
          for (const e of result.errors) if (e.fieldKey) (fieldErrors[e.fieldKey] ||= []).push(e.message)
          return { ...result, fieldErrors, sanitized: args.dsl }
        }
        // options.validateErrors 用于构造校验失败：错误按节点回填 fieldErrors（与真实内核同口径）
        if (options.validateErrors) {
          return { ok: false, errors: options.validateErrors, fieldErrors: options.fieldErrors || {}, sanitized: args.dsl }
        }
        return { ok: true, errors: [], fieldErrors: {}, sanitized: args.dsl }
      case 'vwf.workflows.save':
        state.saved.push(JSON.parse(JSON.stringify(args.dsl)))
        return { ok: true, id: args.dsl.id, dsl: args.dsl }
      case 'vwf.workflows.modelOverride.get':
        return { ok: true, overrides: JSON.parse(JSON.stringify(state.overrides || {})) }
      case 'vwf.workflows.modelOverride.save':
        state.overrides = JSON.parse(JSON.stringify(args.overrides || {}))
        state.overrideCalls = (state.overrideCalls || []).concat([{ op: 'save', overrides: state.overrides }])
        return { ok: true }
      case 'vwf.workflows.modelOverride.clear':
        state.overrides = {}
        state.overrideCalls = (state.overrideCalls || []).concat([{ op: 'clear' }])
        return { ok: true }
      case 'vwf.i18n':
        return { locale: 'zh', messages: JSON.parse(readFileSync(join(here, '..', 'locales', 'zh.json'), 'utf8')) }
      default:
        throw new Error('unexpected rpc: ' + method)
    }
  }
  const styleText = []
  const styles = { insert: (css) => { styleText.push(css); return () => {} } }
  const host = { call: (m, a = null) => rpc(m, a) }
  const slotsFake = {
    inject: (name, fn) => { const r = fn(); if (r && r.__register) return },
    register: (o, Component) => { slotsFake.component = Component; return { __register: true } },
  }
  state.timeouts = []
  const ctxFake = { get: (n) => (n === 'slots' ? slotsFake : undefined), timeout: (fn, delay) => {
    if (options.captureTimeouts) {
      const item = { fn, delay }
      state.timeouts.push(item)
      return () => { const i = state.timeouts.indexOf(item); if (i >= 0) state.timeouts.splice(i, 1) }
    }
    return options.kernelValidate && delay === 350 ? (fn(), () => {}) : makeTimeout(fn, delay)
  }, interval: () => () => {} }
  const closure = new Function(
    'React', 'console', 'styles', 'host', 'harness', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
    'fetch', 'require', 'process', 'Buffer', typeof options.patchSrc === 'function' ? options.patchSrc(src) : src,
  )
  const plugin = closure(React, console, styles, host, {}, () => {}, () => {}, () => {}, () => {}, () => {}, () => {}, undefined, undefined)
  plugin.apply(ctxFake)
  return { Page: slotsFake.component, state, styleText }
}

async function mountPage(opts) {
  const rt = makeRuntime(opts)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(React.createElement(rt.Page))
    await flush(); await flush(); await flush()
  })
  return { container, root, state: rt.state, styleText: rt.styleText }
}

function byText(root, text) {
  return Array.from(root.querySelectorAll('*')).find((el) => el.children.length === 0 && (el.textContent || '').includes(text))
}

async function openEditor(container, label) {
  await act(async () => {
    // FEAT-100 V-6：内置记录入口文案为「查看流程」，自定义为「编辑」
    const btn = byText(container, label || '编辑') || byText(container, '查看流程')
    assert.ok(btn, '存在打开大工作区的入口')
    btn.click()
    await flush(); await flush()
  })
  const dialog = container.querySelector('dialog.vwf-editor-dialog')
  assert.ok(dialog, '大工作区已打开')
  return dialog
}

// 配置栏三档 tab（V-11）：档位按钮自身携带选中态，未选中的档不渲染内容
function tabOf(root, key) {
  return root.querySelector('.vwf-wb-tab[data-vwf-tab="' + key + '"]')
}

function activeTabOf(root) {
  const el = root.querySelector('.vwf-wb-tab.on')
  return el ? el.getAttribute('data-vwf-tab') : null
}

async function openTab(root, key) {
  const tab = tabOf(root, key)
  assert.ok(tab, '存在配置档：' + key)
  if (tab.getAttribute('aria-selected') !== 'true') {
    await act(async () => { tab.click(); await flush() })
  }
  return tab
}

test('隔离模型设置保留旧 ACP 值和原因，但不能选给其他节点；机械步骤不设置模型', async () => {
  const oldRoute = { provider: 'antigravity-acp', model: 'old-model' }
  const reason = '外部 Agent 未通过隔离验证'
  const dsl = { ...BUILTIN_DSL, nodes: [
    { ...BUILTIN_DSL.nodes[0], model: oldRoute },
    BUILTIN_DSL.nodes[1],
    { id: 'preflight', label: '资格检查', profile: 'dev', mechanical: 'construction-preflight' },
  ] }
  const { container, root, state } = await mountPage({
    list: [{ id: dsl.id, name: dsl.name, builtin: true, dsl }],
    modelCatalog: {
      providers: [{ id: 'workbuddy', models: ['eligible-model'] }],
      unavailable: [{ id: oldRoute.provider, status: 'isolation_unsupported', code: 'EXTERNAL_AGENT_ISOLATION_REQUIRED', message: reason }],
    },
  })
  state.overrides = { b1: oldRoute, preflight: oldRoute }
  try {
    const editor = await openEditor(container, '查看流程')
    const selectNode = async (id) => {
      await act(async () => {
        editor.querySelector('g[data-node-id="' + id + '"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
        await flush()
      })
      await openTab(editor, 'advanced')
      return editor.querySelector('.vwf-inspector')
    }
    let inspector = await selectNode('b1')
    assert.ok(inspector.textContent.includes(reason))
    const old = inspector.querySelector('option[value="antigravity-acp"]')
    assert.ok(old?.disabled && old.selected, '旧 ACP 仅作当前值展示')
    assert.ok(inspector.querySelector('option[value="old-model"]')?.selected)
    inspector = await selectNode('preflight')
    assert.ok(inspector.textContent.includes('无需选择模型'))
    assert.equal(inspector.querySelector('option[value="workbuddy"]'), null)
    await act(async () => { byText(editor, '关闭').click(); await flush() })
    await act(async () => { byText(container, '模型设置').click(); await flush(); await flush() })
    const dialog = container.querySelector('dialog.vwf-editor-dialog')
    const current = dialog.querySelector('[data-vwf-model-node="b1"]')
    const other = dialog.querySelector('[data-vwf-model-node="b2"]')
    assert.equal(dialog.querySelector('[data-vwf-model-node="preflight"]'), null)
    assert.ok(current.textContent.includes(reason))
    assert.equal(other.querySelector('option[value="antigravity-acp"]'), null)
    assert.ok(other.querySelector('option[value="workbuddy"]'))
    await act(async () => { byText(dialog, '保存节点设置').click(); await flush(); await flush() })
    assert.deepEqual(state.overrideCalls.at(-1), { op: 'save', overrides: { b1: oldRoute } })
    await act(async () => { byText(container, '模型设置').click(); await flush(); await flush() })
    const reopened = container.querySelector('dialog.vwf-editor-dialog')
    const row = reopened.querySelector('[data-vwf-model-node="b1"]')
    const [provider, model] = row.querySelectorAll('select')
    await act(async () => {
      provider.value = 'workbuddy'
      provider.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      await flush()
    })
    assert.equal(model.value, '', '换供应商不能暗中继续使用旧模型')
    assert.ok(byText(reopened, '保存节点设置').disabled, '选定新模型后才能保存覆盖')
    await act(async () => {
      model.value = 'eligible-model'
      model.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      await flush()
    })
    await act(async () => { byText(reopened, '保存节点设置').click(); await flush(); await flush() })
    assert.deepEqual(state.overrideCalls.at(-1), { op: 'save', overrides: { b1: { provider: 'workbuddy', model: 'eligible-model' } } })
  } finally {
    await act(async () => { root.unmount(); container.remove() })
  }
})

// 连接信息（V-13）：常驻清单改为「查看连接」按钮 + 弹窗
async function openConnections(container) {
  await act(async () => {
    const btn = container.querySelector('.vwf-conn-open')
    assert.ok(btn, '存在「查看连接」按钮')
    btn.click()
    await flush()
  })
  const dialog = container.querySelector('.vwf-conn-dialog')
  assert.ok(dialog, '连接弹窗已打开')
  return dialog
}

function editorOf(container) {
  return container.querySelector('.vwf-editor')
}

const css0 = (styleText) => compactCss(styleText.join('\n'))

// 源码样式带缩进与空格；断言前统一成紧凑口径（保留后代选择器空格与 @media 名称）
function compactCss(text) {
  return String(text)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*([{};:,>])\s*/g, '$1')
    .replace(/;}/g, '}')
}

// ═══════════════════════════════════════════════════════════════════════════
// V-2 三段结构与独立滚动
// ═══════════════════════════════════════════════════════════════════════════
test('V-2 四段结构：节点选择 / 全局参数 / 画布 / 配置栏四个独立滚动区，外层不再承担页面级滚动', async () => {
  const { container, styleText } = await mountPage()
  await openEditor(container)

  const editor = editorOf(container)
  assert.ok(editor, '存在工作区网格')
  // 四个直接网格项各占一个 grid-area —— 各自滚动互不带动
  assert.ok(editor.querySelector('.vwf-nav-col'), '左侧节点选择区存在')
  assert.ok(editor.querySelector('.vwf-params-col'), '左侧全局参数配置区存在（FEAT-101 V-5）')
  assert.ok(editor.querySelector('.vwf-canvas-col'), '中间路线画布存在')
  assert.ok(editor.querySelector('.vwf-inspector'), '右侧节点配置栏存在')
  const areas = Array.from(editor.children).map((el) => el.className)
  assert.equal(areas.length, 4, '工作区只有四个直接子项：' + JSON.stringify(areas))
  // FEAT-101 V-5：左列 6:4 竖向分割 = 节点选择（上）+ 全局参数配置（下），
  // 两块同属第一列，画布与配置栏整列通高
  assert.match(css0(styleText), /grid-template-rows:minmax\(0,6fr\) minmax\(0,4fr\)/, '左列 6:4 竖向分割')
  assert.match(css0(styleText), /grid-template-areas:"nav canvas config" "params canvas config"/, '左列两块与画布/配置栏同网格分区')
  assert.ok(editor.querySelector('.vwf-params-col .vwf-wb-steps-card') === null, '全局参数不是节点选择卡片的子项')
  const paramFields = Array.from(editor.querySelectorAll('.vwf-params-col input, .vwf-params-col select'))
  assert.equal(paramFields.length, 3, '全局参数配置含既有全部字段（打回上限 / 异源要求 / 超限行为）：' + paramFields.length)

  const css = compactCss(styleText.join('\n'))
  // 外层容器只负责裁剪，不再滚动（改造前是 overflow:auto 的共享滚动源）
  assert.match(css, /\.vwf-editor-body\{[^}]*overflow:hidden/, '外层 .vwf-editor-body 不再滚动')
  assert.doesNotMatch(css, /\.vwf-editor-body\{[^}]*overflow:auto/, '外层不得保留 overflow:auto')
  // 网格项各自滚动；连接信息走弹窗，自身滚动（V-13）
  assert.match(css, /\.vwf-inspector\{grid-area:config[^}]*overflow:auto/, '配置栏自身滚动')
  assert.match(css, /\.vwf-wb-steps-body,\.vwf-wb-conn-body\{[^}]*overflow:auto/, '步骤定位与连接弹窗清单各自滚动')
  assert.match(css, /\.vwf-editor\{position:absolute[^}]*grid-template-areas:"nav canvas config"/, '三段各占一个网格区')
  // 画布在工作区内由网格行定高：不得再用固定 min-height 撑高（改造前 min-height:360px）
  assert.match(css, /\.vwf-editor \.vwf-canvas-wrap\{flex:1;min-height:0/, '工作区画布 min-height:0 随网格收缩')
  assert.doesNotMatch(css, /\.vwf-editor \.vwf-canvas-wrap\{[^}]*min-height:360px/, '不再用固定 min-height 撑高画布')
  // 网格列可收缩，避免窄容器里横向溢出
  assert.match(css, /grid-template-columns:minmax\(0,224px\) minmax\(0,1fr\) minmax\(0,368px\)/, '三段列宽均可收缩')
})

test('V-2 配置栏内容长于可视高度时，画布仍是独立滚动区（不共用同一滚动容器）', async () => {
  const { container } = await mountPage()
  await openEditor(container)
  const inspector = container.querySelector('.vwf-inspector')
  const canvasWrap = container.querySelector('.vwf-canvas-wrap')
  const body = container.querySelector('.vwf-editor-body')
  assert.ok(inspector && canvasWrap && body, '三个容器都在')
  // 三者互不为滚动祖先：配置栏与画布是同一网格的直接子项，任一滚动都不带动另一个
  assert.ok(!inspector.contains(canvasWrap), '配置栏不得包含画布')
  assert.ok(!canvasWrap.contains(inspector), '画布不得包含配置栏')
  assert.ok(body.contains(inspector) && body.contains(canvasWrap), '两者都在工作区外层之内')
  assert.ok(inspector.parentElement.classList.contains('vwf-editor'), '配置栏是工作区网格的直接子项')
  assert.ok(canvasWrap.closest('.vwf-editor') === inspector.parentElement, '画布与配置栏属于同一个工作区网格')
})

test('FEAT-101 V-5 全局参数配置：三个字段落在左列下块，改动仍写回同一份 control（保存行为不变）', async () => {
  const { container, state } = await mountPage()
  await openEditor(container)
  const editor = editorOf(container)
  const kids = Array.from(editor.children).map((el) => el.className)
  assert.deepEqual(kids, ['vwf-nav-col', 'vwf-params-col', 'vwf-canvas-col', 'vwf-card vwf-inspector'],
    '左列两块（节点选择 / 全局参数）+ 画布 + 配置栏：' + JSON.stringify(kids))
  const params = container.querySelector('.vwf-params-col')
  assert.ok(params, '全局参数配置区存在')
  assert.ok(!container.querySelector('.vwf-inspector .vwf-params-body'), '全局参数不在右列配置面板内（V-5 位置）')
  // 既有全部字段：打回上限 / 异源要求 / 超限行为（字段本身与校验行为不变）
  const labels = Array.from(params.querySelectorAll('.vwf-field-label')).map((el) => el.textContent)
  assert.equal(labels.length, 3, '全局参数配置含既有全部字段：' + JSON.stringify(labels))
  for (const word of ['打回上限', '异源要求', '超限行为']) {
    assert.ok(labels.some((l) => l.indexOf(word) >= 0), '含字段：' + word)
  }
  // 参数说明仍在（收成问号点，内容不丢）
  assert.ok(params.querySelector('.vwf-help'), '参数说明以问号点保留')
  // 保存行为不变：改「打回上限」→ 保存载荷里的 control.maxRounds 随之变化
  const input = params.querySelector('input[type="number"]')
  assert.ok(input, '打回上限是既有数字输入')
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
    setter.call(input, '5')
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    await flush()
  })
  await act(async () => {
    byText(container, '保存工作流').click()
    await flush(); await flush()
  })
  assert.ok(state.saved.length >= 1, '保存落到既有保存通道')
  assert.equal(state.saved[0].control.maxRounds, 5, '左列改动写回同一份 control')
})

// ═══════════════════════════════════════════════════════════════════════════
// V-3 业务文案与渐进披露
// ═══════════════════════════════════════════════════════════════════════════
test('V-11 配置栏三档 tab：默认停在业务词档，节点 ID / JSON 结构不切过去就不渲染', async () => {
  const { container } = await mountPage({ dsl: DIAG_DSL, list: [{ id: 'wf-diag', name: '诊断与修复', description: '', builtin: false, dsl: JSON.parse(JSON.stringify(DIAG_DSL)) }] })
  await openEditor(container)

  const bar = container.querySelector('.vwf-wb-tabbar')
  assert.ok(bar, '存在档位条')
  const tabs = Array.from(container.querySelectorAll('.vwf-wb-tab'))
  assert.equal(tabs.length, 3, '三个配置档：' + JSON.stringify(tabs.map((el) => el.textContent)))
  assert.deepEqual(tabs.map((el) => el.getAttribute('data-vwf-tab')), ['basic', 'outcome', 'advanced'])
  assert.equal(activeTabOf(container), 'basic', '默认停在第一档（业务词）')
  assert.equal(bar.getAttribute('role'), 'tablist', '档位条语义为 tablist')
  assert.equal(tabs[0].getAttribute('role'), 'tab', '档位按钮语义为 tab')
  assert.ok(container.querySelector('.vwf-wb-tabpanel'), '内容落在 tabpanel 内')

  // 第一档：业务词齐备
  assert.ok(byText(container, '步骤名称'), '第一档有「步骤名称」')
  assert.ok(byText(container, '任务（这一步要做什么）'), '第一档有「任务」')
  assert.ok(byText(container, '负责角色'), '第一档有「负责角色」')
  assert.ok(byText(container, '交付内容（这一步产出什么）'), '第一档有「交付内容」')
  // FIX-107 D1：正式交付物声明帮助文案用户化（不再出现 Formal Artifact / runDir / kind / Record Revision）
  const helpTexts = Array.from(container.querySelector('.vwf-inspector').querySelectorAll('.vwf-help'))
    .map((el) => el.getAttribute('title') || '')
  assert.ok(helpTexts.some((x) => x.includes('正式交付物')), '交付内容帮助文案已用户化：' + JSON.stringify(helpTexts))
  assert.ok(!/Formal Artifact|runDir|Record Revision|格式 kind/.test(helpTexts.join('\n')), '帮助文案不含实现层术语：' + JSON.stringify(helpTexts))

  // 未切到第三档前，技术词不得出现（字段名 / JSON 只出现在高级档）
  const beforeText = container.querySelector('.vwf-inspector').textContent
  assert.ok(beforeText.indexOf('节点 ID') < 0, '未切到高级档时不应出现「节点 ID」')
  assert.ok(!container.querySelector('.vwf-inspector textarea.vwf-mono'), '未切到高级档时不应出现 JSON 结构编辑区')

  // 未选中的档位：档名常驻可见（可再次切回），但内容不渲染
  for (const key of ['outcome', 'advanced']) {
    assert.ok(tabOf(container, key).textContent.length > 0, '未选中的档位仍以档名可见：' + key)
    assert.equal(tabOf(container, key).getAttribute('aria-selected'), 'false', '未选中的档位不处于选中态：' + key)
  }
  const beforePanel = container.querySelector('.vwf-wb-tabpanel').textContent
  assert.ok(beforePanel.indexOf('怎么判定做完') < 0, '未选中的档位内容不渲染（不是靠 CSS 隐藏）')

  await openTab(container, 'advanced')
  const afterText = container.querySelector('.vwf-inspector').textContent
  assert.equal(activeTabOf(container), 'advanced', '已切到高级档')
  assert.ok(afterText.indexOf('节点 ID') >= 0, '切到高级档后出现「节点 ID」')
  assert.ok(container.querySelector('.vwf-inspector textarea.vwf-mono'), '切到高级档后出现 JSON 结构编辑区')
  assert.ok(afterText.indexOf('默认 / 覆盖 / 还原') >= 0, '高级档说明模型默认 / 覆盖 / 还原只对内置模板有效')
})

test('V-11 校验错误落在未选中档时档位标出并自动切过去（错误不被藏起来）', async () => {
  const dsl = JSON.parse(JSON.stringify(DIAG_DSL))
  // 让内核返回「高级档字段」的错误：model.provider 只出现在高级档
  const { container } = await mountPage({
    dsl, list: [{ id: 'wf-diag', name: '诊断与修复', description: '', builtin: false, dsl }],
    validateErrors: [{ nodeId: 'fix', message: 'fix 缺少 AI 服务' }],
    fieldErrors: { 'node:fix:model.provider': ['必填'] },
  })
  await openEditor(container)
  assert.equal(activeTabOf(container), 'basic', '默认停在业务档')
  // 触发一次保存 → 校验失败弹窗
  await act(async () => {
    byText(container, '保存工作流').click()
    await flush(); await flush()
  })
  assert.ok(container.querySelector('.vwf-dialog-mask'), '校验失败弹出问题清单')
  // 关闭弹窗 → 逐字段错误回填（选中节点被切到出错节点 fix）
  await act(async () => {
    byText(container, '查看并修正').click()
    await flush(); await flush()
  })
  const marked = Array.from(container.querySelectorAll('.vwf-wb-tab-err')).map((el) => el.closest('.vwf-wb-tab').getAttribute('data-vwf-tab'))
  assert.deepEqual(marked, ['advanced'], '⚠ 只标在真正出错的档位上：' + JSON.stringify(marked))
  assert.equal(activeTabOf(container), 'advanced', '错误出现后自动切到出错的档位（不出现保存被拦却看不到字段的死角）')
  assert.ok(container.querySelector('.vwf-wb-tabpanel .vwf-select'), '出错档位的内容可直接修改')
  // 用户手动切回业务档后，错误档位的标记仍在（不会因为切走就丢）
  await openTab(container, 'basic')
  assert.equal(activeTabOf(container), 'basic', '可手动切回业务档')
  assert.equal(container.querySelectorAll('.vwf-wb-tab-err').length, 1, '切走后错误标记仍在')
})

test('V-3 业务结果取值可直接完成配置，不必切到高级档', async () => {
  const { container } = await mountPage({ dsl: DIAG_DSL, list: [{ id: 'wf-diag', name: '诊断与修复', description: '', builtin: false, dsl: JSON.parse(JSON.stringify(DIAG_DSL)) }] })
  await openEditor(container)
  // 检查节点默认选中（入口节点）
  await openTab(container, 'outcome')
  const inspector = container.querySelector('.vwf-inspector')
  const outcomes = Array.from(inspector.querySelectorAll('.vwf-wb-outcome-row'))
  assert.ok(outcomes.length >= 3, '结果与去向档直接列出该步骤的各条去向：' + outcomes.length)
  // 业务结果行内直接写出取值与去向，不需要读 JSON
  const text = inspector.textContent
  assert.ok(text.indexOf('need-fix') >= 0, '业务结果取值可见')
  assert.ok(text.indexOf('修复问题') >= 0, '业务结果的去向以步骤名呈现')
  assert.equal(activeTabOf(container), 'outcome', '全程停在业务档位')
  assert.ok(text.indexOf('节点 ID') < 0, '业务档内不出现技术字段名')
})

// ═══════════════════════════════════════════════════════════════════════════
// V-4 多结果路由与连接清单不漏边
// ═══════════════════════════════════════════════════════════════════════════
test('V-13 查看连接弹窗逐条覆盖模板定义的全部连接（不漏边）', async () => {
  const { container } = await mountPage({ dsl: DIAG_DSL, list: [{ id: 'wf-diag', name: '诊断与修复', description: '', builtin: false, dsl: JSON.parse(JSON.stringify(DIAG_DSL)) }] })
  await openEditor(container)
  // 弹窗打开前，连接信息不占画布版面（不再是左下常驻清单）
  assert.equal(container.querySelector('.vwf-wb-conn-body'), null, '未点「查看连接」时不渲染连接清单')
  const dialog = await openConnections(container)
  const rows = dialog.querySelectorAll('.vwf-wb-conn-row')
  assert.equal(rows.length, DIAG_DSL.edges.length, '连接条数 = 模板定义连接数（' + DIAG_DSL.edges.length + '）')
  const all = dialog.querySelector('.vwf-wb-conn-body').textContent
  for (const e of DIAG_DSL.edges) {
    const to = e.to === '$end' ? '结束' : (DIAG_DSL.nodes.find((n) => n.id === e.to) || {}).label
    assert.ok(all.indexOf(to) >= 0, '连接信息覆盖去向：' + to)
  }
  // 按钮上带条数，点一条可定位到画布上的这条连接（弹窗关闭、边配置出现）
  assert.ok(container.querySelector('.vwf-conn-open').textContent.indexOf(String(DIAG_DSL.edges.length)) >= 0, '「查看连接」按钮标出连接数')
  await act(async () => {
    dialog.querySelectorAll('.vwf-wb-conn-row')[0].click()
    await flush()
  })
  assert.equal(container.querySelector('.vwf-conn-dialog'), null, '点选连接后弹窗关闭')
  assert.ok(container.querySelector('.vwf-inspector').textContent.indexOf('边配置') >= 0, '点选连接后进入该连接的配置')
})

test('V-4 已声明但缺少去向的业务结果给出缺项提示，且不删除连接', async () => {
  const dsl = JSON.parse(JSON.stringify(DIAG_DSL))
  // 声明 pass 取值但去掉对应连接：模板定义的其余连接必须原样保留
  dsl.nodes[0].output.schema.properties.route.enum.push('pass')
  const before = dsl.edges.length
  const { container } = await mountPage({ dsl, list: [{ id: 'wf-diag', name: '诊断与修复', description: '', builtin: false, dsl }] })
  await openEditor(container)
  const dialog = await openConnections(container)
  const conn = dialog.querySelector('.vwf-wb-conn-body').textContent
  assert.ok(conn.indexOf('已声明') >= 0 && conn.indexOf('pass') >= 0, '缺项提示列出未接去向的取值')
  assert.equal(dialog.querySelectorAll('.vwf-wb-conn-row').length, before, '缺项不导致任何连接被删除')
})


// ═══════════════════════════════════════════════════════════════════════════
// V-4 扇出后汇总（真实内置模板 wf-explore：并行研究组 + 汇总 + 三类连接）
// ═══════════════════════════════════════════════════════════════════════════
test('V-4 扇出后汇总模板：并行组与汇总可辨认，连接信息不漏边且三类分类正确', async () => {
  const dsl = JSON.parse(JSON.stringify(EXPLORE_DSL))
  const { container } = await mountPage({ dsl, list: [{ id: dsl.id, name: dsl.id, description: '', builtin: true, dsl }] })
  await openEditor(container, '查看流程')

  // 步骤定位区：扇出节点标「并行组」，其下游汇总节点标「汇总」
  const stepRows = Array.from(container.querySelectorAll('.vwf-wb-step'))
  assert.equal(stepRows.length, dsl.nodes.length, '步骤定位覆盖全部节点')
  const fanoutIds = dsl.nodes.filter((n) => n.kind === 'fanout').map((n) => n.id)
  // 汇总只可能是真实节点：扇出也可以直接以 failure 连到 $end（终止节点，不是汇总页）
  const summaryIds = dsl.edges.filter((e) => fanoutIds.indexOf(e.from) >= 0 && e.to !== '$end').map((e) => e.to)
  assert.ok(fanoutIds.length >= 1, '模板含扇出节点')
  assert.ok(summaryIds.length >= 1, '扇出节点有下游汇总节点')
  for (const id of fanoutIds) {
    const row = stepRows.find((r) => r.getAttribute('data-node-id') === id)
    assert.ok(row && row.textContent.indexOf('并行组') >= 0, '扇出节点标为并行组：' + id)
  }
  for (const id of summaryIds) {
    const row = stepRows.find((r) => r.getAttribute('data-node-id') === id)
    assert.ok(row && row.textContent.indexOf('汇总') >= 0, '扇出下游节点标为汇总：' + id)
  }

  // 连接信息（V-13 弹窗）：条数 = 模板定义连接数（不漏边），三类分类与定义一一对应
  const dialog = await openConnections(container)
  const rows = Array.from(dialog.querySelectorAll('.vwf-wb-conn-row'))
  assert.equal(rows.length, dsl.edges.length, '连接条数 = 模板定义连接数（' + dsl.edges.length + '）')
  const body = dialog.querySelector('.vwf-wb-conn-body').textContent
  const countOf = (label) => { const seg = body.split(label + '（')[1]; return seg ? Number(seg.split('）')[0]) : -1 }
  const expectRetry = dsl.edges.filter((e) => e.on === 'technical').length
  const expectLoop = dsl.edges.filter((e) => e.on !== 'technical' && e.countRound === true).length
  assert.equal(countOf('调用重试'), expectRetry, '调用重试条数（技术自环）')
  assert.equal(countOf('业务回环'), expectLoop, '业务回环条数（计入打回轮次）')
  assert.equal(countOf('普通业务路由'), dsl.edges.length - expectRetry - expectLoop, '普通业务路由条数')
  // 每条连接的源与目标都在清单里出现（逐条核对，不是只数总数）
  const labelOf = (id) => id === '$end' ? '结束' : ((dsl.nodes.find((n) => n.id === id) || {}).label || id)
  for (const e of dsl.edges) {
    assert.ok(body.indexOf(labelOf(e.from) + ' → ' + labelOf(e.to)) >= 0, '清单含该连接：' + labelOf(e.from) + ' → ' + labelOf(e.to))
  }

  // 扇出的汇总语义写在业务侧：部分子任务未完成时汇总保持等待（在「结果与去向」档内）
  const fanoutId = fanoutIds[0]
  await act(async () => {
    container.querySelector('g[data-node-id="' + fanoutId + '"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    await flush()
  })
  await openTab(container, 'outcome')
  const inspector = container.querySelector('.vwf-inspector')
  assert.ok(inspector.textContent.indexOf('并行研究组') >= 0, '扇出节点显示并行研究组说明')
  assert.ok(inspector.textContent.indexOf('每个子任务各自交自己的报告') >= 0, '说明子任务各自报告')
  assert.ok(inspector.textContent.indexOf('汇总') >= 0 && inspector.textContent.indexOf('保持等待') >= 0, '说明未完成时汇总保持等待')
  assert.ok(inspector.textContent.indexOf('不会显示为已完成') >= 0, '明确不冒充完成')
})

// ═══════════════════════════════════════════════════════════════════════════
// V-5 三类连接标签与说明
// ═══════════════════════════════════════════════════════════════════════════
test('V-5 调用重试 / 业务回环 / 普通业务路由使用不同标签与说明，返工轮次单独表述', async () => {
  const { container } = await mountPage({ dsl: DIAG_DSL, list: [{ id: 'wf-diag', name: '诊断与修复', description: '', builtin: false, dsl: JSON.parse(JSON.stringify(DIAG_DSL)) }] })
  await openEditor(container)
  const dialog = await openConnections(container)
  const body = dialog.querySelector('.vwf-wb-conn-body')

  // 三类分组标签与说明同时存在
  for (const label of ['普通业务路由', '业务回环', '调用重试']) {
    assert.ok(body.textContent.indexOf(label) >= 0, '存在分类标签：' + label)
  }
  assert.ok(body.textContent.indexOf('不消耗返工轮次') >= 0, '调用重试说明与返工轮次区分')
  assert.ok(body.textContent.indexOf('计入返工轮次') >= 0, '业务回环说明与调用重试区分')
  assert.ok(body.textContent.indexOf('返工轮次：') >= 0, '返工轮次作为独立概念单独说明')

  // 分类与边一一对应：technical→调用重试；countRound→业务回环；其余→普通业务路由
  const groups = Array.from(body.querySelectorAll('.vwf-wb-conn-group')).map((el) => el.textContent)
  assert.equal(groups.length, 3, '三类分组都在：' + JSON.stringify(groups))
  const countOf = (label) => {
    const seg = body.textContent.split(label + '（')[1]
    return seg ? Number(seg.split('）')[0]) : -1
  }
  // 普通业务路由 = 全部 6 条中除去 1 条回环（fix→check countRound）与 1 条调用重试（check 技术自环）
  assert.equal(countOf('普通业务路由'), 4, '普通业务路由 4 条')
  assert.equal(countOf('业务回环'), 1, '业务回环 1 条（countRound）')
  assert.equal(countOf('调用重试'), 1, '调用重试 1 条（technical 自环）')
})

test('V-5 回环与调用重试在边配置中使用不同标签', async () => {
  const { container } = await mountPage({ dsl: DIAG_DSL, list: [{ id: 'wf-diag', name: '诊断与修复', description: '', builtin: false, dsl: JSON.parse(JSON.stringify(DIAG_DSL)) }] })
  await openEditor(container)
  // 选中回环边（fix → check，countRound）：从连接弹窗里点选
  const dialog = await openConnections(container)
  await act(async () => {
    const rows = dialog.querySelectorAll('.vwf-wb-conn-row')
    const loopRow = Array.from(rows).find((r) => r.textContent.indexOf('业务回环') >= 0)
    assert.ok(loopRow, '找到回环连接行')
    loopRow.click()
    await flush()
  })
  const inspectorText = container.querySelector('.vwf-inspector').textContent
  assert.ok(inspectorText.indexOf('计入打回轮次') >= 0, '回环边带打回轮次标记（与调用重试不同）')
  const options = Array.from(container.querySelectorAll('.vwf-inspector select option')).map((o) => o.textContent)
  assert.ok(options.includes('技术重试（自环）'), '边类型里技术重试是独立选项')
  assert.ok(options.includes('业务 outcome'), '业务 outcome 与技术重试分开')
})

// ═══════════════════════════════════════════════════════════════════════════
// V-7 内置模板结构只读
// ═══════════════════════════════════════════════════════════════════════════
test('V-7 内置模板：结构控件不可用并给出只读说明，另存为仍可用', async () => {
  const { container } = await mountPage({ dsl: BUILTIN_DSL, list: [{ id: 'wf-builtin', name: '内置流程', description: '', builtin: true, dsl: JSON.parse(JSON.stringify(BUILTIN_DSL)) }] })
  // 内置模板入口文案为「查看流程」（FEAT-100 V-6）
  await openEditor(container, '查看流程')

  const dialog = container.querySelector('dialog.vwf-editor-dialog')
  assert.ok(dialog.textContent.indexOf('内置模板的步骤与连接只读') >= 0, '工作区给出只读说明')

  // 结构编辑出口不可用（不静默忽略点击）
  const addBtn = byText(container, '新增节点')
  assert.ok(addBtn, '存在新增节点按钮')
  assert.equal(addBtn.closest('button').disabled, true, '内置模板不能新增节点')
  const jsonTab = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'JSON')
  assert.equal(jsonTab.disabled, true, '内置模板不提供结构 JSON 编辑入口')
  const saveBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '保存工作流')
  assert.equal(saveBtn.disabled, true, '内置模板不能覆盖保存')
  assert.ok(byText(container, '另存为'), '另存为仍是可用出口')

  // 节点配置档位可见但为只读说明
  assert.ok(container.querySelector('.vwf-inspector .vwf-wb-readonly'), '节点配置给出只读说明')
  const goalInput = container.querySelector('.vwf-inspector textarea.vwf-textarea')
  assert.equal(goalInput.disabled, true, '内置模板节点字段不可编辑')
  await openTab(container, 'advanced')
  assert.equal(activeTabOf(container), 'advanced', '内置模板同样可在三档之间切换查看')
  const kindSelect = container.querySelector('.vwf-wb-tabpanel select')
  assert.equal(kindSelect.disabled, true, '内置模板技术档字段同样不可编辑')
  assert.ok(Array.from(container.querySelectorAll('.vwf-inspector select, .vwf-inspector input')).every((el) => el.disabled), '内置查看页不能改模型或推理等级')

  // 模型默认 / 覆盖入口不在自定义模板口径里扩展：流程库行内入口保持存在
  assert.ok(container.textContent.indexOf('模型设置') >= 0, '内置模板保留流程库「模型设置」入口')
})

test('V-7 自定义模板无模型默认 / 覆盖入口，节点结构可编辑', async () => {
  const { container } = await mountPage()
  await openEditor(container, '编辑')
  const addBtn = byText(container, '新增节点')
  assert.equal(addBtn.closest('button').disabled, false, '自定义模板可新增节点')
  const saveBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '保存工作流')
  assert.equal(saveBtn.disabled, false, '自定义模板可保存')
  assert.ok(!container.querySelector('.vwf-inspector .vwf-wb-readonly'), '自定义模板无只读说明')
  assert.ok(container.textContent.indexOf('模型设置') < 0, '自定义模板不出现模型设置入口')
})

test('模型设置：推理等级按供应商和模型出选项，三个字段等宽对齐', async () => {
  const { container, styleText } = await mountPage({
    providers: [
      { id: 'glm', models: [{ id: 'glm-5.3-flash', efforts: [{ id: 'high', name: '高' }, { id: 'low', name: '低' }] }] },
      { id: 'deepseek-official', models: [{ id: 'deepseek-v4-flash', efforts: [{ id: 'xhigh', name: '极高' }] }] },
    ],
    dsl: BUILTIN_DSL,
    list: [{ id: 'wf-builtin', name: '内置流程', description: '', builtin: true, dsl: JSON.parse(JSON.stringify(BUILTIN_DSL)) }],
  })
  await act(async () => {
    byText(container, '模型设置').click()
    await flush(); await flush()
  })
  const dialog = Array.from(container.querySelectorAll('dialog.vwf-editor-dialog')).find((d) => d.textContent.indexOf('模型设置') >= 0)
  const css = compactCss(styleText.join('\n'))
  assert.match(css, /\.vwf-ov\{[^}]*width:min\(800px/, '模型设置与设置页同宽')
  assert.ok(dialog.classList.contains('vwf-ov'), '模型设置不使用大工作区宽度')
  assert.match(css, /\.vwf-model-fields\{[^}]*grid-template-columns:repeat\(3,minmax\(0,1fr\)\)/, '三个字段等宽对齐')
  assert.match(css, /\.vwf-model-fields>\.vwf-field\{[^}]*min-width:0/, '同一行控件可对齐且不溢出')
  const row = dialog.querySelector('.vwf-model-row')
  const fields = row.querySelector('.vwf-model-fields')
  assert.equal(fields.children.length, 3, '供应商、模型、推理等级在同一行')
  const selects = () => Array.from(row.querySelectorAll('select'))
  assert.equal(row.querySelector('input'), null, '推理等级不再是手填文本框')
  assert.equal(selects()[2].disabled, true, '未选模型前不能填写推理等级')
  const selectSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
  await act(async () => {
    selectSetter.call(selects()[0], 'glm')
    selects()[0].dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await flush()
    selectSetter.call(selects()[1], 'glm-5.3-flash')
    selects()[1].dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await flush()
  })
  const labels = Array.from(selects()[2].options).map((o) => o.textContent)
  assert.deepEqual(labels.filter((x) => x === '高' || x === '低'), ['高', '低'], '选项来自当前供应商和模型')
  await act(async () => {
    selectSetter.call(selects()[2], 'high')
    selects()[2].dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await flush()
    selectSetter.call(selects()[0], 'deepseek-official')
    selects()[0].dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await flush()
  })
  assert.equal(selects()[1].value, '', '换供应商后模型被清空')
  assert.equal(selects()[2].disabled, true, '模型清空后推理等级不可选')
  assert.equal(Array.from(selects()[2].options).some((o) => o.value === 'high'), false, '旧模型的推理等级不再出现')
})

test('模型设置：沿用预设时可改推理等级，换供应商后不保存旧模型', async () => {
  const preset = JSON.parse(JSON.stringify(BUILTIN_DSL))
  preset.nodes[0].model = { provider: 'A', model: 'm1' }
  const { container, state } = await mountPage({
    providers: [
      { id: 'A', models: [{ id: 'm1', efforts: [{ id: 'high', name: '高' }] }] },
      { id: 'B', models: [{ id: 'm2', efforts: [] }] },
    ],
    dsl: preset,
    list: [{ id: 'wf-builtin', name: '内置流程', description: '', builtin: true, dsl: preset }],
  })
  await act(async () => { byText(container, '模型设置').click(); await flush(); await flush() })
  const row = container.querySelector('[data-vwf-model-node="b1"]')
  const selects = () => Array.from(row.querySelectorAll('select'))
  const set = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
  assert.equal(selects()[2].disabled, false, '沿用预设模型时可以单独设置推理等级')
  await act(async () => {
    set.call(selects()[2], 'high')
    selects()[2].dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await flush()
  })
  await act(async () => { byText(container, '保存节点设置').click(); await flush(); await flush() })
  assert.deepEqual(state.overrideCalls.at(-1).overrides.b1, { provider: 'A', model: 'm1', reasoningEffort: 'high' })
  await act(async () => { byText(container, '模型设置').click(); await flush(); await flush() })
  const again = container.querySelector('[data-vwf-model-node="b1"]')
  const againSelects = () => Array.from(again.querySelectorAll('select'))
  await act(async () => {
    set.call(againSelects()[0], 'B')
    againSelects()[0].dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await flush()
    byText(container, '保存节点设置').click()
    await flush(); await flush()
  })
  assert.equal(state.overrideCalls.length, 1, '旧模型不属于新供应商时不能保存')
  assert.ok(byText(container, '保存节点设置').disabled, '旧模型不在新供应商目录时保存被禁用并要求重选')
})

test('模型设置：同名模型沿用不需要重选，$default 在场时单节点仍可保存', async () => {
  // 场景 1：A/m1 → B/m1（同名模型在新目录中）→ 直接选 B/m1 的等级即可保存
  const sameModel = JSON.parse(JSON.stringify(BUILTIN_DSL))
  sameModel.nodes[0].model = { provider: 'A', model: 'm1' }
  const { container, state } = await mountPage({
    providers: [
      { id: 'A', models: [{ id: 'm1', efforts: [{ id: 'high', name: '高' }] }] },
      { id: 'B', models: [{ id: 'm1', efforts: [{ id: 'low', name: '低' }] }] },
    ],
    dsl: sameModel,
    list: [{ id: 'wf-builtin', name: '内置流程', description: '', builtin: true, dsl: sameModel }],
  })
  await act(async () => { byText(container, '模型设置').click(); await flush(); await flush() })
  let row = container.querySelector('[data-vwf-model-node="b1"]')
  const set = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
  const change = (el, v) => { set.call(el, v); el.dispatchEvent(new dom.window.Event('change', { bubbles: true })) }
  await act(async () => {
    change(Array.from(row.querySelectorAll('select'))[0], 'B')
    await flush()
    change(Array.from(row.querySelectorAll('select'))[2], 'low')
    await flush()
    byText(container, '保存节点设置').click()
    await flush(); await flush()
  })
  assert.deepEqual(state.overrideCalls.at(-1).overrides.b1, { provider: 'B', model: 'm1', reasoningEffort: 'low' }, '同名模型沿用目录中的预设并保存新等级')
  // 场景 2：已保存 $default + 单节点等级 → 修改后保存发出 RPC 且 $default 保留
  state.overrides = { $default: { provider: 'A', model: 'm1' } }
  state.overrideCalls = []
  const base = JSON.parse(JSON.stringify(BUILTIN_DSL))
  const { container: c2, state: s2 } = await mountPage({
    providers: [{ id: 'A', models: [{ id: 'm1', efforts: [{ id: 'high', name: '高' }] }] }],
    dsl: base,
    list: [{ id: 'wf-builtin', name: '内置流程', description: '', builtin: true, dsl: base }],
  })
  s2.overrides = { $default: { provider: 'A', model: 'm1' } }
  await act(async () => { byText(c2, '模型设置').click(); await flush(); await flush() })
  const row2 = c2.querySelector('[data-vwf-model-node="b1"]')
  await act(async () => {
    change(Array.from(row2.querySelectorAll('select'))[2], 'high')
    await flush()
    byText(c2, '保存节点设置').click()
    await flush(); await flush()
  })
  assert.equal(s2.overrideCalls.length, 1, '$default 在场时编辑节点可保存')
  assert.deepEqual(s2.overrideCalls.at(-1).overrides.$default, { provider: 'A', model: 'm1' }, '$default 原样保留')
  assert.deepEqual(s2.overrideCalls.at(-1).overrides.b1, { provider: 'A', model: 'm1', reasoningEffort: 'high' })
})


// ═══════════════════════════════════════════════════════════════════════════
// V-7 兼容检查项：内置节点的供应商 / 模型默认 → 覆盖 → 单节点还原 → 全部还原
// ═══════════════════════════════════════════════════════════════════════════
test('V-7 内置模板模型设置兼容：默认 / 覆盖 / 单节点还原 / 全部还原四步可走通', async () => {
  const { container, state } = await mountPage({ dsl: BUILTIN_DSL, list: [{ id: 'wf-builtin', name: '内置流程', description: '', builtin: true, dsl: JSON.parse(JSON.stringify(BUILTIN_DSL)) }] })
  // 流程库行内的「模型设置」是既有入口（FEAT-100 V-6 命名对齐），本任务不重新设计它
  await act(async () => {
    byText(container, '模型设置').click()
    await flush(); await flush()
  })
  const ovDialog = Array.from(container.querySelectorAll('dialog.vwf-editor-dialog')).find((d) => d.textContent.indexOf('模型设置') >= 0)
  assert.ok(ovDialog, '模型设置对话框已打开')
  // FEAT-101 V-7：对话框呈现照原型——标题「节点模型设置 · <模板>」+ 底栏「全部还原默认 / 取消 / 保存节点设置」
  assert.ok(ovDialog.textContent.indexOf('节点模型设置 · ') >= 0, '标题为节点模型设置 · 模板名')
  const footBtns = Array.from(ovDialog.querySelectorAll('button')).map((b) => b.textContent)
  for (const label of ['全部还原默认', '取消', '保存节点设置']) {
    assert.ok(footBtns.includes(label), '底栏含：' + label)
  }

  // ① 默认：未覆盖时每个节点显示「默认」徽标（FEAT-101 V-7：每节点一块，原型 modelRow 形态）
  const rows = () => Array.from(ovDialog.querySelectorAll('.vwf-model-row'))
  assert.equal(rows().length, BUILTIN_DSL.nodes.length, '逐节点列出模型设置')
  for (const r of rows()) {
    assert.ok(r.textContent.indexOf('默认') >= 0, '未覆盖时显示默认徽标')
    assert.ok(r.textContent.indexOf('默认：') >= 0, '给出该节点预设（原型：默认：<供应商> / <模型>）')
    assert.ok(byText(r, '供应商') && byText(r, '模型'), '两个下拉各自带标签')
    assert.ok(byText(r, '还原本节点默认'), '每节点提供「还原本节点默认」')
  }

  // ② 覆盖：给两个节点各写 provider/model 并保存（两个节点才能验证「单节点还原只清一个」）
  const setRowOverride = async (rowIndex) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
      const selects = Array.from(rows()[rowIndex].querySelectorAll('select'))
      assert.equal(selects.length, 3, '每行有供应商、模型和推理等级三个选择器')
      setter.call(selects[0], 'deepseek-official')
      selects[0].dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      await flush()
      const modelSelects = Array.from(rows()[rowIndex].querySelectorAll('select'))
      setter.call(modelSelects[1], 'deepseek-v4-flash')
      modelSelects[1].dispatchEvent(new dom.window.Event('change', { bubbles: true }))
      await flush()
    })
  }
  await setRowOverride(0)
  await setRowOverride(1)
  await act(async () => {
    byText(ovDialog, '保存节点设置').click()
    await flush(); await flush()
  })
  const savedCall = state.overrideCalls.filter((c) => c.op === 'save').pop()
  assert.ok(savedCall, '保存节点设置调用了 vwf.workflows.modelOverride.save')
  assert.equal(savedCall.overrides[BUILTIN_DSL.nodes[0].id].provider, 'deepseek-official', '覆盖写入 provider')
  assert.equal(savedCall.overrides[BUILTIN_DSL.nodes[0].id].model, 'deepseek-v4-flash', '覆盖写入 model')
  assert.ok(savedCall.overrides[BUILTIN_DSL.nodes[1].id], '第二个节点的覆盖一并写入')

  // ③ 单节点还原：该行「还原」使覆盖行消失
  await act(async () => {
    byText(container, '模型设置').click()
    await flush(); await flush()
  })
  const ovDialog2 = Array.from(container.querySelectorAll('dialog.vwf-editor-dialog')).find((d) => d.textContent.indexOf('模型设置') >= 0)
  const overriddenRow = Array.from(ovDialog2.querySelectorAll('.vwf-model-row')).find((r) => r.textContent.indexOf('已覆盖') >= 0)
  assert.ok(overriddenRow, '覆盖保存后重新打开显示「已覆盖」徽标')
  await act(async () => {
    byText(overriddenRow, '还原本节点默认').click()
    await flush()
  })
  assert.ok(overriddenRow.textContent.indexOf('默认') >= 0, '单节点还原后回到默认徽标')
  // 还原只改草稿，真正生效要保存；断言必须落在 RPC 载荷上（否则是假绿）
  const savesBefore = state.overrideCalls.filter((c) => c.op === 'save').length
  await act(async () => {
    byText(ovDialog2, '保存节点设置').click()
    await flush(); await flush()
  })
  const savesAfter = state.overrideCalls.filter((c) => c.op === 'save')
  assert.equal(savesAfter.length, savesBefore + 1, '还原后保存节点设置再次落盘')
  const lastSave = savesAfter.pop()
  assert.equal(lastSave.overrides[BUILTIN_DSL.nodes[0].id], undefined, '单节点还原在持久化载荷中已清除该节点覆盖')
  assert.ok(lastSave.overrides[BUILTIN_DSL.nodes[1].id], '单节点还原只清该节点，其他节点的覆盖保留')
  assert.equal(state.overrides[BUILTIN_DSL.nodes[0].id], undefined, '回读持久化层：被还原节点已无覆盖')
  assert.ok(state.overrides[BUILTIN_DSL.nodes[1].id], '回读持久化层：另一节点覆盖仍在')

  // ④ 全部还原：清除该模板的全部覆盖（需二次确认）
  // 上一步「保存覆盖」成功后对话框会关闭，这里重新打开（保存成功即关闭是既有行为）
  await act(async () => {
    byText(container, '模型设置').click()
    await flush(); await flush()
  })
  const ovDialog3 = Array.from(container.querySelectorAll('dialog.vwf-editor-dialog')).find((d) => d.textContent.indexOf('模型设置') >= 0)
  assert.ok(ovDialog3, '再次打开模型设置对话框')
  assert.ok(ovDialog3.textContent.indexOf('已覆盖') >= 0, '保存后重新打开仍显示已覆盖')
  await act(async () => {
    byText(ovDialog3, '全部还原默认').click()
    await flush()
  })
  const confirm = container.querySelector('.vwf-confirm-mask')
  assert.ok(confirm, '全部还原需要二次确认')
  await act(async () => {
    const doClear = Array.from(confirm.querySelectorAll('button')).find((b) => b.textContent === '全部还原默认')
    assert.ok(doClear, '确认层给出清除动作')
    doClear.click()
    await flush(); await flush()
  })
  assert.ok(state.overrideCalls.some((c) => c.op === 'clear'), '全部还原调用了 vwf.workflows.modelOverride.clear')
  assert.deepEqual(state.overrides, {}, '回读持久化层：全部还原后该模板已无任何覆盖')

  // 结构只读与模型设置互不影响：模型设置走独立 RPC，未触碰结构保存
  assert.equal(state.saved.length, 0, '模型设置全程没有保存内置模板结构')
})


test('FEAT-101 V-7 单节点还原：节点自带预设时「还原本节点默认」真还原，不把预设固化成覆盖', async () => {
  // 与真实模板同形：节点带 bindings.models 预设（templates/*.json 四套均如此）
  const dsl = JSON.parse(JSON.stringify(BUILTIN_DSL))
  dsl.bindings = { models: { [BUILTIN_DSL.nodes[0].id]: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } } }
  const { container, state } = await mountPage({ dsl, list: [{ id: 'wf-builtin', name: '内置流程', description: '', builtin: true, dsl }] })
  const openOvDialog = async () => {
    await act(async () => {
      byText(container, '模型设置').click()
      await flush(); await flush()
    })
    return Array.from(container.querySelectorAll('dialog.vwf-editor-dialog')).find((d) => d.textContent.indexOf('模型设置') >= 0)
  }
  let dialog = await openOvDialog()
  const rows = () => Array.from(dialog.querySelectorAll('.vwf-model-row'))
  const target = () => rows()[0]
  assert.ok(target().textContent.indexOf('默认') >= 0, '未覆盖时该行是默认徽标')
  // 覆盖首节点
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    const selects = Array.from(target().querySelectorAll('select'))
    setter.call(selects[1], 'deepseek-v4-flash')
    selects[1].dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await flush()
  })
  assert.ok(target().textContent.indexOf('已覆盖') >= 0, '选择非预设模型后该行变为已覆盖')
  await act(async () => {
    byText(dialog, '保存节点设置').click()
    await flush(); await flush()
  })
  assert.equal(state.overrides[BUILTIN_DSL.nodes[0].id].model, 'deepseek-v4-flash', '覆盖写入持久化层')

  // 重新打开 → 还原本节点默认 → 保存：该节点必须真的回到「没有覆盖」
  dialog = await openOvDialog()
  assert.ok(target().textContent.indexOf('已覆盖') >= 0, '重开后该行显示已覆盖')
  await act(async () => {
    byText(target(), '还原本节点默认').click()
    await flush()
  })
  assert.ok(target().textContent.indexOf('默认') >= 0, '还原后回到默认徽标')
  assert.equal(target().querySelector('button:last-of-type').disabled, true, '还原后按钮置灰（无覆盖可还原）')
  await act(async () => {
    byText(dialog, '保存节点设置').click()
    await flush()
  })
  // 单节点是唯一覆盖 → 保存等于清空该模板的覆盖：走既有 clear 通道并要求一次确认
  const confirm = container.querySelector('.vwf-confirm-mask')
  assert.ok(confirm, '还原唯一覆盖后保存进入清空确认')
  await act(async () => {
    Array.from(confirm.querySelectorAll('button')).find((b) => b.textContent === '全部还原默认').click()
    await flush(); await flush()
  })
  assert.ok(state.overrideCalls.some((c) => c.op === 'clear'), '清空走 vwf.workflows.modelOverride.clear')
  assert.deepEqual(state.overrides, {}, '回读持久化层：已无任何覆盖')
})

test('V-7 结构锁：内置模板可选中节点与连接（定位 / 查看），但不能改结构', async () => {
  const { container } = await mountPage({ dsl: BUILTIN_DSL, list: [{ id: 'wf-builtin', name: '内置流程', description: '', builtin: true, dsl: JSON.parse(JSON.stringify(BUILTIN_DSL)) }] })
  await openEditor(container, '查看流程')

  // 可选中节点：点画布节点后右侧显示该节点详情
  await act(async () => {
    container.querySelector('g[data-node-id="' + BUILTIN_DSL.nodes[1].id + '"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    await flush()
  })
  assert.equal(activeTabOf(container), 'basic', '点节点后进入该节点配置（默认业务档）')
  assert.ok(container.querySelector('.vwf-inspector').textContent.indexOf(BUILTIN_DSL.nodes[1].label) >= 0
    || container.querySelectorAll('.vwf-inspector .vwf-input').length > 0, '右侧为该节点详情')

  // 可选中连接：从连接弹窗点一条后出现边配置
  const connDialog = await openConnections(container)
  await act(async () => {
    const rows = connDialog.querySelectorAll('.vwf-wb-conn-row')
    assert.ok(rows.length >= 1, '连接信息有条目')
    rows[0].click()
    await flush()
  })
  assert.ok(container.querySelector('.vwf-inspector').textContent.indexOf('边配置') >= 0, '点连接后进入边配置')

  // 结构不可改：连线把手不渲染（无把手就无法拖线），右键菜单不可用
  assert.equal(container.querySelectorAll('.vwf-editor-dialog .vwf-handle').length, 0, '内置模板不渲染连线把手')
  assert.equal(container.querySelectorAll('.vwf-editor-dialog .vwf-handle-src').length, 0, '内置模板不渲染连线源把手')
  await act(async () => {
    container.querySelector('.vwf-editor-dialog .vwf-canvas-wrap').dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
    await flush()
  })
  assert.equal(container.querySelector('.vwf-editor-dialog .vwf-menu'), null, '内置模板右键不出现结构编辑菜单')
})

test('V-7 编辑器结构锁与运行看板只读画布互不影响', async () => {
  const { container } = await mountPage({ dsl: BUILTIN_DSL, list: [{ id: 'wf-builtin', name: '内置流程', description: '', builtin: true, dsl: JSON.parse(JSON.stringify(BUILTIN_DSL)) }] })
  await openEditor(container, '查看流程')
  // 编辑器：结构锁（不是 readOnly）——把手不渲染但节点可点
  assert.equal(container.querySelectorAll('.vwf-editor-dialog .vwf-handle').length, 0, '编辑器内无连线把手')
  await act(async () => {
    const closeBtn = byText(container, '关闭')
    closeBtn.click()
    await flush()
  })
  // 运行看板仍走 readOnly：连节点点击都不进入编辑态（本轮不改变看板行为）
  await act(async () => {
    const dashTab = container.querySelector('[data-vwf-nav="dashboard"]')
    assert.ok(dashTab, '运行页签存在（FEAT-100 V-1）')
    dashTab.click()
    await flush()
  })
  assert.equal(container.querySelectorAll('.vwf-editor-dialog').length, 0, '看板不打开编辑器')
})

// ═══════════════════════════════════════════════════════════════════════════
// V-1 两层表面与关闭后位置保留
// ═══════════════════════════════════════════════════════════════════════════
test('V-1 关闭大工作区后回到原列表、筛选词与列表内容保持', async () => {
  const { container } = await mountPage({ list: [
    { id: 'wf1', name: '测试流', description: '', builtin: false, dsl: JSON.parse(JSON.stringify(PLAIN_DSL)) },
    { id: 'wf2', name: '另一条流', description: '', builtin: false, dsl: JSON.parse(JSON.stringify({ ...PLAIN_DSL, id: 'wf2' })) },
  ] })
  // 先施加筛选
  const filter = container.querySelector('input[placeholder^="筛选模板"]')
  assert.ok(filter, '流程库提供筛选入口')
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
    setter.call(filter, '另一条')
    filter.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    await flush()
  })
  const listNames = () => Array.from(container.querySelectorAll('.vwf-list-item .vwf-list-name')).map((el) => el.textContent)
  assert.deepEqual(listNames(), ['另一条流'], '筛选生效')

  // 列表滚动位置：先滚一段，再开关工作区，断言没有被重置
  const scroller = container.querySelector('.vwf-root') || container
  scroller.scrollTop = 120
  const scrollBefore = scroller.scrollTop
  assert.equal(scrollBefore, 120, 'jsdom 允许设置 scrollTop（真机布局由浏览器承担）')

  await openEditor(container, '编辑')
  assert.ok(container.querySelector('dialog.vwf-editor-dialog'), '大工作区打开时列表仍在页面上（两层表面，不卸载小设置入口）')
  // 无未保存改动 → 直接关闭
  await act(async () => {
    const closeBtn = byText(container, '关闭')
    closeBtn.click()
    await flush()
  })
  assert.equal(container.querySelector('dialog.vwf-editor-dialog'), null, '工作区已关闭')
  const filterAfter = container.querySelector('input[placeholder^="筛选模板"]')
  assert.equal(filterAfter.value, '另一条', '关闭后筛选词保留')
  assert.deepEqual(listNames(), ['另一条流'], '关闭后列表筛选结果保留')
  // 关闭后列表容器仍是同一个 DOM 节点（两层表面不卸载小设置入口），滚动位置因此不被重置
  const scrollerAfter = container.querySelector('.vwf-root') || container
  assert.equal(scrollerAfter, scroller, '关闭后列表容器未被重建')
  assert.equal(scrollerAfter.scrollTop, scrollBefore, '关闭后列表滚动位置保持')
})

test('V-1 未保存改动关闭时给出继续编辑 / 放弃修改 / 保存并返回', async () => {
  const { container, state } = await mountPage()
  await openEditor(container)
  await act(async () => {
    byText(container, '新增节点').click()
    await flush()
  })
  await act(async () => {
    container.querySelector('dialog.vwf-editor-dialog').dispatchEvent(new dom.window.Event('cancel', { bubbles: true, cancelable: true }))
    await flush()
  })
  const mask = container.querySelector('.vwf-confirm-mask')
  assert.ok(mask, '未保存关闭弹出确认层')
  assert.ok(byText(container, '继续编辑'), '选项一：继续编辑')
  assert.ok(byText(container, '放弃修改'), '选项二：放弃修改')
  assert.ok(byText(container, '保存并返回'), '选项三：保存并返回')

  // 「保存并返回」触发编辑器内的保存流程（校验通过 → 保存并关闭）
  await act(async () => {
    byText(container, '保存并返回').click()
    await flush(); await flush()
  })
  assert.equal(state.saved.length, 1, '保存并返回真的调用了保存')
  assert.equal(container.querySelector('dialog.vwf-editor-dialog'), null, '保存成功后关闭工作区')
})

// ═══════════════════════════════════════════════════════════════════════════
// V-8 主题 token 成对与焦点可见
// ═══════════════════════════════════════════════════════════════════════════
test('V-8 工作区语义 token：浅色兜底与深色兜底成对，正文 / 边界分开取值，焦点样式可见', async () => {
  const { container, styleText } = await mountPage()
  await openEditor(container)
  const css = compactCss(styleText.join('\n'))

  // 浅色兜底：A 编排台浅色板（DESIGN.md 契约）
  assert.match(css, /--vwf-wb-text:var\(--dsw-alias-label-primary,#1D2B43\)/, '浅色正文兜底 = 契约正文色')
  assert.match(css, /--vwf-wb-surface:var\(--dsw-alias-bg-layer-1,#FFFFFF\)/, '浅色表面兜底 = 契约表面色')
  // 深色兜底：prefers-color-scheme 覆盖同一组变量，避免「深色背景 + 深色字」
  assert.match(css, /@media\s*\(prefers-color-scheme:dark\)/, '存在深色兜底')
  assert.match(css, /--vwf-wb-text:var\(--dsw-alias-label-primary,#EDF2FF\)/, '深色正文兜底 = 契约深色正文色')
  assert.match(css, /--vwf-wb-canvas:var\(--dsw-alias-bg-base,#101827\)/, '深色画布兜底 = 契约深色画布色')
  // 正文与边界分开取值（控件边界 / 图标 ≥3:1 的目标需要更深的边界色）
  assert.match(css, /--vwf-wb-border:var\(--dsw-alias-border-l2,#C3CCDD\)/, '边界色独立成对')
  assert.match(css, /--vwf-wb-border-strong:var\(--dsw-alias-border-l3,#8E9CB8\)/, '强调边界色独立成对')
  // 键盘焦点可见且不被滚动容器裁掉
  assert.match(css, /:focus-visible\{outline:2px solid var\(--vwf-wb-accent\);outline-offset:2px/, '工作区焦点样式可见：焦点可见且不被滚动容器裁掉')
})

// ═══════════════════════════════════════════════════════════════════════════
// V-9 窄屏切换与 Escape 分层关闭
// ═══════════════════════════════════════════════════════════════════════════
test('V-9 窄屏 390×844：流程 / 配置两个区域可切换，不把桌面画布压成小图', async () => {
  const { container, styleText } = await mountPage()
  await openEditor(container)
  // 窄屏整段由 CSS 媒体查询驱动（无 JS 判定参与），因此断言结构与样式契约：
  // 默认流程窗格；切换按钮始终可达（不随窗格被隐藏）；网格列 / 行与隐藏规则齐备。
  const editor = editorOf(container)
  assert.ok(editor.className.indexOf('pane-flow') >= 0, '默认显示流程窗格')
  const tabs = Array.from(container.querySelectorAll('.vwf-wb-pane-tab'))
  assert.equal(tabs.length, 2, '提供流程 / 配置两个切换按钮')
  assert.deepEqual(tabs.map((t) => t.textContent), ['流程', '配置'])
  await act(async () => { tabs[1].click(); await flush() })
  assert.ok(editorOf(container).className.indexOf('pane-config') >= 0, '切到配置窗格')
  await act(async () => { container.querySelectorAll('.vwf-wb-pane-tab')[0].click(); await flush() })
  assert.ok(editorOf(container).className.indexOf('pane-flow') >= 0, '切回流程窗格')

  // 切换条必须在网格之外：放进网格会随所在窗格一起隐藏，配置窗格里就再也切不回去
  const switchBox = container.querySelector('.vwf-pane-switch')
  assert.ok(switchBox, '窗格切换条存在')
  assert.ok(!editorOf(container).contains(switchBox), '切换条不在工作区网格内')

  const css = compactCss(styleText.join('\n'))
  const has = (frag, label) => assert.ok(css.indexOf(frag) >= 0, label)
  has('@media (max-width:900px){', '窄屏规则集中在媒体查询内')
  has('.vwf-editor{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr);inset:54px 16px 12px}', '窄屏单列单行可收缩且让出切换条高度')
  has('.vwf-editor.pane-flow{grid-template-rows:auto minmax(0,1fr);grid-template-areas:"nav" "canvas"}', '流程窗格：步骤条自适应 + 画布占满剩余高度')
  has('.vwf-editor.pane-config{grid-template-rows:auto minmax(0,1fr);grid-template-areas:"params" "config"}', '配置窗格：全局参数 + 配置栏占满剩余高度（连接信息走弹窗，不再占窗格）')
  // 未参与当窗格 grid-template-areas 的项必须显式隐藏，否则被自动放置撑出隐式行
  has('.vwf-editor.pane-flow .vwf-inspector{display:none}', '流程窗格隐藏配置栏')
  has('.vwf-editor.pane-flow .vwf-params-col{display:none}', '流程窗格隐藏全局参数配置（仍可从配置窗格进入）')
  has('.vwf-editor.pane-config .vwf-nav-col,.vwf-editor.pane-config .vwf-canvas-col{display:none}', '配置窗格隐藏节点选择与画布')
})

test('V-9 桌面宽度保持三段布局：切换条默认隐藏，网格为三列一行', async () => {
  const { container, styleText } = await mountPage()
  await openEditor(container)
  assert.equal(container.querySelectorAll('.vwf-wb-pane-tab').length, 2, '切换按钮存在但在桌面不显示（由 CSS 控制）')
  const css = compactCss(styleText.join('\n'))
  const has = (frag, label) => assert.ok(css.indexOf(frag) >= 0, label)
  has('.vwf-pane-switch{display:none}', '切换条默认隐藏')
  has('grid-template-rows:minmax(0,6fr) minmax(0,4fr);grid-template-areas:"nav canvas config" "params canvas config"', '桌面网格：左列 6:4 上下两块，画布与配置栏整列通高')
  // 画布宿主必须撑满卡片剩余高度（否则画布只有内容高度，首屏 fit 落到缩放下限）
  has('.vwf-editor-dialog .vwf-canvas-host{flex:1;min-height:0;display:flex;flex-direction:column}', '画布宿主撑满卡片')
})

test('V-9 Escape 分层关闭：先关最上层，不把整个工作区一起带走', async () => {
  const { container } = await mountPage()
  await openEditor(container)
  // 连接弹窗（V-13）开着时，Escape 只关它
  await openConnections(container)
  await act(async () => {
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
  })
  assert.equal(container.querySelector('.vwf-conn-dialog'), null, 'Escape 关闭连接弹窗')
  assert.ok(container.querySelector('dialog.vwf-editor-dialog'), 'Escape 未关闭整个工作区')

  // FEAT-100 V-1：角色库已迁到设置页的独立「角色」页签，不再嵌在模板编辑画布区域。
  // 因此工作区里既没有角色库入口，也没有它自己的浮层；入口消失而工作区不受影响。
  // 角色库自身的逐层 Escape 断言随入口一起迁到 client.smoke.mjs 的角色页签用例。
  assert.equal(byText(container, '管理角色'), undefined, '编辑器内不再提供角色库入口')
  assert.equal(container.querySelector('.vwf-role-zone'), null, '画布工具栏不再有角色库常驻区')
  assert.ok(container.querySelector('[data-vwf-nav="roles"]'), '角色库改为设置页页签入口（FEAT-100 V-1）')
  assert.ok(container.querySelector('dialog.vwf-editor-dialog'), 'Escape 未关闭整个工作区')

  // 有未保存改动时：Escape 弹确认层，再按 Escape 只关确认层
  await act(async () => {
    byText(container, '新增节点').click()
    await flush()
  })
  await act(async () => {
    container.querySelector('dialog.vwf-editor-dialog').dispatchEvent(new dom.window.Event('cancel', { bubbles: true, cancelable: true }))
    await flush()
  })
  assert.ok(container.querySelector('.vwf-confirm-mask'), '未保存关闭弹出确认层')
  await act(async () => {
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
  })
  assert.equal(container.querySelector('.vwf-confirm-mask'), null, 'Escape 关闭确认层')
  assert.ok(container.querySelector('dialog.vwf-editor-dialog'), 'Escape 未关闭工作区（改由用户显式选择）')
})

// ═══════════════════════════════════════════════════════════════════════════
// V-12 画布自上而下：入口在顶部、流程方向向下展开，同级步骤左右并排
// ═══════════════════════════════════════════════════════════════════════════
test('V-12 画布自上而下：入口在上、下游节点在下；同级兄弟左右并排而非上下堆叠', async () => {
  // 并行模板：a（入口）同时通向 b1 / b2，两者属同一主序号（同级兄弟）
  const parallelDsl = {
    id: 'vf-vertical', name: '纵向布局', entry: 'a', control: { maxRounds: 3 },
    nodes: [
      { id: 'a', label: '安排', profile: 'legacy-role', goal: 'g' },
      { id: 'b1', label: '分支一', profile: 'dev', goal: 'g' },
      { id: 'b2', label: '分支二', profile: 'dev', goal: 'g' },
    ],
    edges: [
      { from: 'a', to: 'b1', on: 'success' },
      { from: 'a', to: 'b2', on: 'success' },
    ],
  }
  const { container } = await mountPage({ dsl: parallelDsl, list: [{ id: parallelDsl.id, name: parallelDsl.name, description: '', builtin: false, dsl: JSON.parse(JSON.stringify(parallelDsl)) }] })
  await openEditor(container)
  const nodeAt = (id) => {
    const g = container.querySelector('g[data-node-id="' + id + '"]')
    assert.ok(g, '画布存在节点 ' + id)
    const m = /translate\(([-\d.]+),([-\d.]+)\)/.exec(g.getAttribute('transform'))
    const rect = g.querySelector('rect')
    return { x: Number(m[1]), y: Number(m[2]), w: Number(rect.getAttribute('width')), h: Number(rect.getAttribute('height')) }
  }
  const a = nodeAt('a')
  const b1 = nodeAt('b1')
  const b2 = nodeAt('b2')
  // 入口在顶部，两条下游分支都在它下方（流程方向向下展开）
  assert.ok(b1.y > a.y + a.h, '下游节点排在入口下方（自上而下）：a.y=' + a.y + ' b1.y=' + b1.y)
  assert.ok(b2.y > a.y + a.h, '另一条下游分支也在入口下方')
  // 同一主序号的兄弟横向并排：同一行、左右分开
  assert.ok(Math.abs(b1.y - b2.y) < 2, '同级兄弟在同一行：b1.y=' + b1.y + ' b2.y=' + b2.y)
  assert.ok(b2.x > b1.x + b1.w, '同级兄弟左右并排：b1.x=' + b1.x + ' b2.x=' + b2.x)
  // 节点是「宽 > 高」的横向卡片（与原型一致），未被转置压成竖条
  assert.ok(a.w > a.h, '节点保持横向卡片形态：' + a.w + '×' + a.h)

  // 前向边从源节点下边框中点出发，向下落到目标节点上边框中点
  const nums = container.querySelectorAll('path.vwf-edge-flow')[0].getAttribute('d').match(/-?[\d.]+/g).map(Number)
  const startY = nums[1]
  const endY = nums[nums.length - 1]
  assert.ok(endY > startY, '前向边自上而下：start.y=' + startY + ' end.y=' + endY)
  assert.ok(Math.abs(nums[0] - (a.x + a.w / 2)) < 2, '前向边从源节点下边框中点出发')
  assert.ok(Math.abs(nums[nums.length - 2] - (b1.x + b1.w / 2)) < 2, '前向边落到目标节点上边框中点')
})

test('V-6/V-12 纵向布局保持缩放 / 拖拽 / 适配全图与连接可查看（V-2 能力不回退）', async () => {
  const { container } = await mountPage({ dsl: DIAG_DSL, list: [{ id: 'wf-diag', name: '诊断与修复', description: '', builtin: false, dsl: JSON.parse(JSON.stringify(DIAG_DSL)) }] })
  await openEditor(container)
  // FEAT-101 V-6：打开时默认「就近清晰」——固定 0.85 可读比例（原型默认值），不再 fit 全图。
  // 内容尺寸随纵向布局给出（高度 = 主序号方向的总长，宽度 = 同级并排方向的总长）。
  const wrap = container.querySelector('.vwf-canvas-wrap')
  const svg0 = container.querySelector('svg.vwf-svg')
  assert.ok(svg0, '画布 SVG 渲染')
  const scaleOf = (el) => Number(el.getAttribute('width')) / Number(el.getAttribute('viewBox').split(' ')[2])
  assert.ok(Number(svg0.getAttribute('width')) > 0 && Number(svg0.getAttribute('height')) > 0, '默认视图给出可用缩放')
  assert.ok(Math.abs(scaleOf(svg0) - 0.85) < 1e-9, '默认按可读比例 0.85 展示：' + scaleOf(svg0))
  // 适配全图仍是可达能力（V-2 不回退）：点击后缩放值随之变化
  await act(async () => {
    container.querySelector('.vwf-zoom button[title="适配视图"]').click()
    await flush()
  })
  assert.notEqual(scaleOf(container.querySelector('svg.vwf-svg')), 0.85, '「适配视图」按钮仍可一键 fit 全图')
  // 回到可读比例再继续后续缩放 / 拖拽断言（默认 0.85 下画布尺寸与内容一致）
  await act(async () => {
    container.querySelector('.vwf-zoom button[title="放大"]').click()
    container.querySelector('.vwf-zoom button[title="放大"]').click()
    container.querySelector('.vwf-zoom button[title="放大"]').click()
    container.querySelector('.vwf-zoom button[title="放大"]').click()
    await flush()
  })
  const svg = container.querySelector('svg.vwf-svg')
  const w = Number(svg.getAttribute('width'))
  assert.ok(w > 0, '缩放操作后画布仍可用')
  // 滚轮缩放
  const zoomBefore = svg.getAttribute('viewBox')
  await act(async () => {
    wrap.dispatchEvent(new dom.window.WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }))
    await flush()
  })
  assert.notEqual(container.querySelector('svg.vwf-svg').getAttribute('width'), String(w), '滚轮缩放后画布尺寸变化')
  assert.ok(container.querySelector('svg.vwf-svg').getAttribute('viewBox') === zoomBefore, '缩放只改渲染尺寸，图坐标不变')
  // 拖拽平移：任意非把手区域可拖动
  Object.defineProperty(wrap, 'scrollWidth', { value: 1200, configurable: true })
  Object.defineProperty(wrap, 'scrollHeight', { value: 1400, configurable: true })
  wrap.scrollLeft = 100
  wrap.scrollTop = 100
  await act(async () => {
    container.querySelector('.vwf-node-card').dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 300, clientY: 300 }))
    dom.window.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 260, clientY: 240 }))
    dom.window.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true, clientX: 260, clientY: 240 }))
    await flush()
  })
  assert.equal(wrap.scrollLeft, 140, '拖拽后画布横向平移（V-2 位置感保持）')
  assert.equal(wrap.scrollTop, 160, '拖拽后画布纵向平移（V-2 位置感保持）')
  // 连接仍可查看：弹窗与画布上的边都可点选
  assert.ok(container.querySelectorAll('path.vwf-edge-flow').length === DIAG_DSL.edges.length, '画布连接不漏边')
  const dialog = await openConnections(container)
  assert.equal(dialog.querySelectorAll('.vwf-wb-conn-row').length, DIAG_DSL.edges.length, '弹窗连接不漏边')
})

// ═══════════════════════════════════════════════════════════════════════════
// V-6 撤销历史（与既有 client.smoke 覆盖互补：此处锁定「共用一条历史」）
// ═══════════════════════════════════════════════════════════════════════════
test('V-6 画布与 JSON 共用同一条历史：跨两种编辑方式连续撤销可回到起点', async () => {
  const { container } = await mountPage()
  await openEditor(container)
  const undoBtn = container.querySelector('.vwf-history-group .vwf-history-btn:first-child')
  const redoBtn = container.querySelector('.vwf-history-group .vwf-history-btn:nth-child(2)')
  assert.equal(undoBtn.disabled, true, '初始撤销禁用')
  assert.equal(redoBtn.disabled, true, '初始重做禁用')

  // 画布侧：新增节点（结构变更立即入栈）
  await act(async () => {
    byText(container, '新增节点').click()
    await flush()
  })
  assert.equal(undoBtn.disabled, false, '画布修改后可撤销')
  // JSON 侧：直接改文案
  await act(async () => {
    const jsonTab = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'JSON')
    jsonTab.click()
    await flush()
    const textarea = container.querySelector('textarea.vwf-json-edit')
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set
    setter.call(textarea, JSON.stringify({ ...JSON.parse(textarea.value), name: '改名后的流' }, null, 2))
    textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    await flush()
  })
  // 撤销一次（落定 JSON 改动）→ 再撤销（回退画布新增）→ 第三次回到起点
  await act(async () => { undoBtn.click(); await flush() })
  await act(async () => { undoBtn.click(); await flush() })
  await act(async () => { undoBtn.click(); await flush() })
  assert.equal(undoBtn.disabled, true, '同一栈连续撤销回到底部后禁用')
  assert.equal(redoBtn.disabled, false, '反撤销可用')
  // 撤销后产生新修改 → 重做分支被清空（先回画布再改，画布与 JSON 共用同一条历史）
  await act(async () => {
    const canvasTab = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '画布')
    canvasTab.click()
    await flush()
    byText(container, '新增节点').click()
    await flush()
  })
  assert.equal(redoBtn.disabled, true, '撤销后新修改清空重做分支')
})

// ═══════════════════════════════════════════════════════════════════════════
// #75 S-2b 结果预设选择器：选择→预览→应用（单次提交）→重开一致；CONFIRM 确认流
// ═══════════════════════════════════════════════════════════════════════════
async function openRoutingInspector(container) {
  await act(async () => {
    container.querySelector('g[data-node-id="node-2"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    await flush()
  })
  const inspector = () => container.querySelector('.vwf-inspector')
  await openTab(container, 'outcome')
  await act(async () => {
    const modeSelect = Array.from(inspector().querySelectorAll('select'))
      .find((s) => Array.from(s.options).some((o) => o.textContent === '业务结果路由'))
    assert.ok(modeSelect, '结果模式下拉存在')
    const modeSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    modeSetter.call(modeSelect, 'routing')
    modeSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await flush(); await flush()
  })
  return inspector
}

function presetSelectOf(container) {
  const inspector = container.querySelector('.vwf-inspector')
  return Array.from(inspector.querySelectorAll('select'))
    .find((s) => Array.from(s.options).some((o) => o.textContent === '优化评价'))
}

async function choosePreset(container, value) {
  await act(async () => {
    const sel = presetSelectOf(container)
    assert.ok(sel, '预设选择器存在')
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    setter.call(sel, value)
    sel.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await flush(); await flush()
  })
}

test('S-2b 结果预设：DIRECT 选择→应用为单次提交，保存→重开与预设一致', async () => {
  const { container, state } = await mountPage({})
  await openEditor(container)
  await openRoutingInspector(container)

  const sel = presetSelectOf(container)
  assert.ok(sel, '预设选择器随 routing 档出现')
  const optionTexts = Array.from(sel.options).map((o) => o.textContent)
  for (const name of ['优化评价', '探索评价', '建设审核路由', '诊断审核路由']) {
    assert.ok(optionTexts.includes(name), '预设选项齐全：' + name)
  }

  await choosePreset(container, 'optimize-evaluator')
  const inspectorText = container.querySelector('.vwf-inspector').textContent
  assert.ok(inspectorText.includes('评估通过'), '预览带中文解释：评估通过')
  assert.ok(inspectorText.includes('需确认，升人工决策'), '预览带中文解释：需确认，升人工决策')

  await act(async () => {
    const applyBtn = byText(container, '应用预设')
    assert.ok(applyBtn, 'DIRECT 出现应用按钮')
    applyBtn.click()
    await flush(); await flush()
  })

  // 应用后：字段名 route、三行取值写入检查器，且出现与预设一致的 NOOP 提示
  const afterText = container.querySelector('.vwf-inspector').textContent
  assert.ok(afterText.includes('当前结果配置已与该预设一致'), '应用后回显 NOOP 提示')

  // 保存：node-2 携带预设配置，一次应用只产生一次提交
  const savedBefore = state.saved.length
  await act(async () => {
    byText(container, '保存工作流').click()
    await flush(); await flush(); await flush()
  })
  assert.equal(state.saved.length, savedBefore + 1, '一次保存')
  const savedNode = state.saved[state.saved.length - 1].nodes.find((n) => n.id === 'node-2')
  assert.equal(savedNode.output.outcomePath, '$.route')
  assert.deepEqual(savedNode.output.schema.properties.route.enum, ['PASS', 'OPTIMIZE', 'CONFIRM'])

  // 重开：以保存后的 DSL 重新装配工作区，选中预设应显示一致（真实 DSL 回显，不依赖内存态）
  const reopen = await mountPage({ dsl: state.saved[state.saved.length - 1] })
  await openEditor(reopen.container)
  await openRoutingInspector(reopen.container)
  await choosePreset(reopen.container, 'optimize-evaluator')
  assert.ok(
    reopen.container.querySelector('.vwf-inspector').textContent.includes('当前结果配置已与该预设一致'),
    '重开后从真实 DSL 判定一致（NOOP）',
  )
})

test('S-2b 结果预设：手填后选择走 CONFIRM 确认流，确认后单次提交恢复预设取值', async () => {
  const { container } = await mountPage({})
  await openEditor(container)
  await openRoutingInspector(container)

  // 手填：字段名 route + 取值 PASS（走既有手填路径）
  await act(async () => {
    const nameInput = Array.from(container.querySelectorAll('.vwf-inspector input.vwf-input'))
      .find((i) => i.placeholder === 'route')
    assert.ok(nameInput, '结果字段输入框存在')
    const inputSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
    inputSetter.call(nameInput, 'route')
    nameInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    nameInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await flush()
    nameInput.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }))
    await flush()
  })

  await choosePreset(container, 'optimize-evaluator')
  await act(async () => {
    const previewBtn = byText(container, '预览并应用预设')
    assert.ok(previewBtn, '同名字段枚举差异走 CONFIRM，先预览')
    previewBtn.click()
    await flush(); await flush()
  })
  const confirmText = container.querySelector('.vwf-inspector').textContent
  assert.ok(confirmText.includes('确认应用预设'), '出现确认块')
  assert.ok(confirmText.includes('已有业务连线不会被修改'), '确认块说明边不改动')

  await act(async () => {
    // 注意：确认块标题与按钮同名，必须精确定位按钮本身
    const okBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '确认应用预设')
    assert.ok(okBtn, '确认按钮可用')
    okBtn.click()
    await flush(); await flush()
  })
  assert.ok(
    container.querySelector('.vwf-inspector').textContent.includes('当前结果配置已与该预设一致'),
    '确认后与预设一致',
  )
})

test('S-2b T-ACCEPT-01：手填→选择→应用→手动改回→保存→重开，恢复自定义配置无预设残留', async () => {
  const { container, state } = await mountPage({})
  await openEditor(container)
  await openRoutingInspector(container)

  // 手填：字段 route + 取值 PASS
  await act(async () => {
    const nameInput = Array.from(container.querySelectorAll('.vwf-inspector input.vwf-input')).find((i) => i.placeholder === 'route')
    assert.ok(nameInput, '结果字段输入框存在')
    const inputSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
    inputSetter.call(nameInput, 'route')
    nameInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    nameInput.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await flush()
    nameInput.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }))
    await flush()
  })
  await act(async () => {
    const addBtn = byText(container, '加取值')
    assert.ok(addBtn, '存在添加取值按钮')
    addBtn.click()
    await flush()
    const rowInput = container.querySelector('.vwf-inspector .vwf-routing-row input')
    assert.ok(rowInput, '取值行出现')
    const s = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
    s.call(rowInput, 'PASS')
    rowInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    // React onBlur 经 focusout 委派，JSDOM 需派发 focusout 才触发提交
    rowInput.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }))
    await flush()
  })

  // 选择预设 → CONFIRM → 确认应用
  await choosePreset(container, 'optimize-evaluator')
  await act(async () => {
    const previewBtn = byText(container, '预览并应用预设')
    assert.ok(previewBtn, '手填配置走 CONFIRM 预览')
    previewBtn.click()
    await flush()
  })
  await act(async () => {
    const okBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '确认应用预设')
    assert.ok(okBtn, '确认按钮可用')
    okBtn.click()
    await flush(); await flush()
  })

  // 手动改回：删除 OPTIMIZE / CONFIRM 两行，仅保留 PASS（无业务边，删除不被阻止）
  await act(async () => {
    for (let i = 0; i < 2; i++) {
      const rows = container.querySelectorAll('.vwf-inspector .vwf-routing-row')
      assert.ok(rows.length >= 1, '仍有取值行')
      const removeBtn = Array.from(rows[rows.length - 1].querySelectorAll('button')).find((b) => b.textContent === '−')
      assert.ok(removeBtn, '行内存在移除按钮')
      removeBtn.click()
      await flush()
    }
    await flush()
  })

  // 保存：最终 DSL 是用户改回后的配置
  const savedBefore = state.saved.length
  await act(async () => {
    byText(container, '保存工作流').click()
    await flush(); await flush(); await flush()
  })
  assert.equal(state.saved.length, savedBefore + 1, '一次保存')
  const savedNode = state.saved[state.saved.length - 1].nodes.find((n) => n.id === 'node-2')
  assert.equal(savedNode.output.outcomePath, '$.route', '自定义字段保留')
  assert.deepEqual(savedNode.output.schema.properties.route.enum, ['PASS'], '恢复为手填枚举')

  // 重开：不残留「已与预设一致」的错误匹配状态，且选择预设重新给出 CONFIRM 差异
  const reopen = await mountPage({ dsl: state.saved[state.saved.length - 1] })
  await openEditor(reopen.container)
  await openRoutingInspector(reopen.container)
  assert.ok(
    !reopen.container.querySelector('.vwf-inspector').textContent.includes('当前结果配置已与该预设一致'),
    '重开后不残留错误的预设一致状态',
  )
  await choosePreset(reopen.container, 'optimize-evaluator')
  assert.ok(
    byText(reopen.container, '预览并应用预设'),
    '重开后选择预设仍给出 CONFIRM 差异（OPTIMIZE/CONFIRM 待新增）',
  )
})

test('S-2b BLOCKED 无绕过：草稿未提交时不出现任何应用入口，恢复后自动解除', async () => {
  console.error('CKPT-1')
  const { container } = await mountPage({})
  console.error('CKPT-2')
  await openEditor(container)
  console.error('CKPT-3')
  await openRoutingInspector(container)
  console.error('CKPT-4')

  // 先应用预设（DIRECT），随后编辑取值行进入脏草稿态
  console.error('CKPT-5')
  await choosePreset(container, 'optimize-evaluator')
  console.error('CKPT-6')
  await act(async () => {
    const applyBtn = byText(container, '应用预设')
    assert.ok(applyBtn, 'DIRECT 应用按钮存在')
    applyBtn.click()
    await flush(); await flush()
  })
  console.error('CKPT-7')
  await act(async () => {
    console.error('CKPT-8')
    const rowInput = container.querySelector('.vwf-inspector .vwf-routing-row input')
    assert.ok(rowInput, '取值行输入框存在')
    const s = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
    // 输入与现值不同的内容才会产生真实 onChange（React 值追踪对同值去重），进入脏草稿态
    s.call(rowInput, 'PASSX')
    console.error('CKPT-9')
    rowInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    console.error('CKPT-10')
    await flush()
    console.error('CKPT-11')
  })
  console.error('CKPT-12')
  await choosePreset(container, 'explore-evaluator')
  console.error('CKPT-13')
  const wd = setTimeout(() => { console.error('WATCHDOG-FIRED (event loop alive)') }, 5000)

  // 脏草稿态：显示阻塞原因，且不存在任何应用/确认按钮（确认不能绕过 BLOCKED）
  // 有界扫描：只看按钮文本，BLOCKED 态不允许出现任何应用入口（确认不能绕过阻塞）
  const buttonLabel = (text) => Array.from(container.querySelectorAll('button')).some((b) => b.textContent === text)
  assert.ok(!buttonLabel('应用预设'), '无直接应用按钮')
  assert.ok(!buttonLabel('预览并应用预设'), '无预览应用按钮')
  assert.ok(!buttonLabel('确认应用预设'), '无确认应用按钮')
  const blockedText = container.querySelector('.vwf-inspector').textContent
  assert.ok(blockedText.includes('请先完成或取消当前结果字段/取值编辑'), '显示脏草稿阻塞原因')
  assert.ok(blockedText.includes('无法应用该预设'), '显示不可应用')

  // blur 提交草稿后，脏草稿阻塞解除；改名会同步维护 required，可预览待确认的合法候选。
  await act(async () => {
    const rowInput = container.querySelector('.vwf-inspector .vwf-routing-row input')
    rowInput.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }))
    await flush(); await flush()
  })
  const afterCommitText = container.querySelector('.vwf-inspector').textContent
  assert.ok(!afterCommitText.includes('请先完成或取消当前结果字段/取值编辑'), '脏草稿阻塞解除')
  assert.ok(!afterCommitText.includes('候选结果未通过完整性检查'), '改名同步清理 required，无孤儿引用')
  assert.ok(buttonLabel('预览并应用预设'), '可预览合法候选')
  assert.ok(!buttonLabel('确认应用预设'), '仍须先预览再确认')
  clearTimeout(wd)
})

// ═══════════════════════════════════════════════════════════════════════════
// #75 S-4 看板行挂载级回归：五种运行状态样本 + 旧记录/状态不一致负向
// ═══════════════════════════════════════════════════════════════════════════
function s4Row(over) {
  const row = Object.assign({
    id: 'run-1', name: 'wf-x', status: 'running', phase: '', taskId: 'TASK-1', workflowId: 'wf-x',
    startedAt: 1000, decision_id: '', reason: '', node: '',
    logical_run_id: 'LR-1', segment: 1, segment_count: 1, logical_state: 'RUNNING', pause_pending: false,
    dashboard: null,
  }, over)
  if (row.dashboard) {
    const d = row.dashboard
    const lr = {
      lifecycle: d.lifecycle ? { state: d.lifecycle } : null,
      segments: [{ index: row.segment, run_id: row.id, active: row.status !== 'DONE' }],
      snapshots: Number.isFinite(d.snapshot_revision) ? [{ revision: d.snapshot_revision, active: true }] : [],
      business_outcomes: d.last_outcome ? { [d.last_outcome.node]: d.last_outcome } : {},
      control_events: d.last_event && d.last_event.source === 'control' ? [{ type: d.last_event.type, at: d.last_event.at }] : [],
    }
    const run = { node: row.node, status: row.status, budgetUsed: d.budget_used, maxRounds: d.budget_limit }
    row.dashboard = dashboardProjectionOf(lr, () => run)
  }
  return row
}
function s4Dash(over) {
  return Object.assign({ lifecycle: null, budget_used: null, budget_limit: null, snapshot_revision: null, last_outcome: null, last_event: null }, over)
}
async function openRunsBoard(container) {
  await act(async () => {
    const tabBtn = container.querySelector('[data-vwf-nav="dashboard"]')
    assert.ok(tabBtn, '运行页签存在')
    tabBtn.click()
    await flush(); await flush(); await flush()
  })
  return container
}
function s4RowByText(container, taskId) {
  return Array.from(container.querySelectorAll('.vwf-run-row')).find((r) => r.textContent.includes(taskId)) || null
}

test('S-4 看板行（挂载级）：RUNNING / WAITING_HUMAN / BLOCKED 三态的八项呈现', async () => {
  const { container } = await mountPage({
    s4Runs: [
      s4Row({ id: 'r-a', taskId: 'TASK-A', logical_run_id: 'LR-A', logical_state: 'RUNNING', node: 'evaluate',
        dashboard: s4Dash({ lifecycle: 'RUNNING', budget_used: 1, budget_limit: 3, snapshot_revision: 1,
          last_outcome: { node: 'evaluate', outcome: 'OPTIMIZE', at: 1000 }, last_event: { source: 'control', type: 'guidance', at: 2000 } }) }),
      s4Row({ id: 'r-b', taskId: 'TASK-B', status: 'WAITING_HUMAN', decision_id: 'd1', logical_run_id: 'LR-B', logical_state: 'WAITING_HUMAN', node: 'evaluate',
        dashboard: s4Dash({ lifecycle: 'WAITING_HUMAN', last_outcome: { node: 'evaluate', outcome: 'CONFIRM', at: 1000 } }) }),
      s4Row({ id: 'r-c', taskId: 'TASK-C', status: 'BLOCKED', logical_run_id: 'LR-C', logical_state: 'BLOCKED', node: 'review',
        dashboard: s4Dash({ lifecycle: 'BLOCKED', snapshot_revision: 2 }) }),
    ],
  })
  await openRunsBoard(container)

  const rowA = s4RowByText(container, 'TASK-A')
  assert.ok(rowA, 'RUNNING 行存在')
  assert.ok(rowA.textContent.includes('运行中'), 'Lifecycle 徽标：运行中')
  assert.ok(!rowA.textContent.includes('需要人工决策'), 'RUNNING 不误报待人工操作')
  assert.ok(rowA.textContent.includes('当前节点：evaluate'), '当前节点')
  assert.ok(rowA.textContent.includes('最近结果：evaluate · OPTIMIZE'), '最近结果 node·outcome')
  assert.ok(rowA.textContent.includes('回退额度：1 / 3'), '预算 used/limit')
  assert.ok(rowA.textContent.includes('快照：Rev 1'), '快照修订')
  assert.ok(rowA.textContent.includes('最近事件：用户指导 · '), '最近事件类别+时间')

  const rowB = s4RowByText(container, 'TASK-B')
  assert.ok(rowB, 'WAITING_HUMAN 行存在')
  assert.ok(rowB.textContent.includes('等待人工决策') && rowB.textContent.includes('需要人工决策'), 'Lifecycle 与操作提示分开')
  assert.ok(rowB.textContent.includes('最近结果：evaluate · CONFIRM'), '原 Node Outcome 保留，不被转成 Lifecycle')
  assert.ok(rowB.textContent.includes('回退额度：未记录'), '预算缺失显示未记录，不补零')

  const rowC = s4RowByText(container, 'TASK-C')
  assert.ok(rowC, 'BLOCKED 行存在')
  assert.ok(rowC.textContent.includes('运行受阻') && rowC.textContent.includes('需要处理阻塞'), '阻塞提示')
  assert.ok(rowC.textContent.includes('快照：Rev 2'), '快照 Rev 2')
  assert.ok(rowC.textContent.includes('最近结果：未记录'), '无业务结果不猜测')
})

test('S-4 看板行（挂载级）：跨段恢复单行不累加预算；COMPLETED 终态不冒称执行中', async () => {
  const { container } = await mountPage({
    s4Runs: [
      s4Row({ id: 'r-1', taskId: 'TASK-CS', logical_run_id: 'LR-CS', segment: 1, segment_count: 2, logical_state: 'RUNNING', startedAt: 1000,
        dashboard: s4Dash({ lifecycle: 'RUNNING', budget_used: 2, budget_limit: 3, snapshot_revision: 2 }) }),
      s4Row({ id: 'r-2', taskId: 'TASK-CS', logical_run_id: 'LR-CS', segment: 2, segment_count: 2, logical_state: 'RUNNING', startedAt: 2000, node: 'evaluate',
        dashboard: s4Dash({ lifecycle: 'RUNNING', budget_used: 2, budget_limit: 3, snapshot_revision: 2 }) }),
      s4Row({ id: 'r-d', taskId: 'TASK-D', status: 'DONE', logical_run_id: 'LR-D', logical_state: 'COMPLETED', node: 'review',
        dashboard: s4Dash({ lifecycle: 'COMPLETED', last_outcome: { node: 'review', outcome: 'APPROVE', at: 1000 } }) }),
    ],
    s4Lr: { 'LR-D': { logical_run_id: 'LR-D', lifecycle: { state: 'COMPLETED' }, completion: { type: 'EVALUATION_PASSED' } } },
  })
  await openRunsBoard(container)

  const csRows = Array.from(container.querySelectorAll('.vwf-run-row')).filter((r) => r.textContent.includes('TASK-CS'))
  assert.equal(csRows.length, 1, '跨段恢复聚合为一个 Logical Run 行')
  assert.ok(csRows[0].textContent.includes('回退额度：2 / 3'), '预算取最新有效值，不跨段累加')
  assert.ok(!csRows[0].textContent.includes('4 / 3'), '不出现两段求和')
  assert.ok(csRows[0].textContent.includes('快照：Rev 2'), '最新有效修订')

  const rowD = s4RowByText(container, 'TASK-D')
  assert.ok(rowD, 'COMPLETED 行存在')
  assert.ok(rowD.textContent.includes('已完成'), 'Lifecycle 独立展示')
  assert.ok(rowD.textContent.includes('—（运行已结束）'), '终态不冒称某节点仍在执行')
  assert.ok(rowD.textContent.includes('最近结果：review · APPROVE'), '最近结果独立，不等价完成')
  // displayWord 将 EVALUATION_PASSED 显示为「汇总完成」：完成类型独立于最近结果与 Lifecycle
  assert.ok(rowD.textContent.includes('汇总完成'), 'Completion Type 单独展示')
})

test('S-4 看板行（挂载级）负向：旧记录不伪造；DONE 与 RUNNING 并存显示状态待同步', async () => {
  const { container } = await mountPage({
    s4Runs: [
      // 旧记录：无 logical_run_id、无 dashboard
      s4Row({ id: 'r-old', taskId: 'TASK-OLD', logical_run_id: undefined, logical_state: undefined }),
      // 状态不一致：技术 DONE 但 Lifecycle 仍是 RUNNING
      s4Row({ id: 'r-x', taskId: 'TASK-X', status: 'DONE', logical_run_id: 'LR-X', logical_state: 'RUNNING', node: 'evaluate',
        dashboard: s4Dash({ lifecycle: 'RUNNING', budget_used: 1, budget_limit: 3 }) }),
    ],
  })
  await openRunsBoard(container)

  const oldRow = s4RowByText(container, 'TASK-OLD')
  assert.ok(oldRow, '旧记录行仍存在')
  assert.ok(!oldRow.textContent.includes('回退额度'), '旧记录不虚构预算')
  assert.ok(!oldRow.textContent.includes('最近事件'), '旧记录不虚构事件')

  const rowX = s4RowByText(container, 'TASK-X')
  assert.ok(rowX, '不一致行存在')
  assert.ok(rowX.textContent.includes('状态待同步'), '显示状态待同步提示')
  assert.ok(rowX.textContent.includes('运行中'), 'Lifecycle 原样保留（不把 DONE 翻译成 COMPLETED）')
  assert.ok(rowX.textContent.includes('DONE'), '技术状态原样保留')
})


// WFM-83：沿用真实客户端装配，只有校验 RPC 接同源内核，测试中推进 350ms 防抖。
function nestedCompletionDsl() {
  return { id: 'wf1', name: '完成映射', entry: 'closeout', control: { maxRounds: 3 }, nodes: [{
    id: 'closeout', label: '收口', profile: 'dev', goal: '输出收口结果', output: {
      outcomePath: '$.result.decision', schema: { type: 'object', required: ['result'], properties: {
        result: { type: 'object', required: ['decision', 'reason'], properties: {
          decision: { type: 'string', enum: ['DONE'] }, reason: { type: 'string', enum: ['CUSTOM_DONE'] },
        } },
      } },
    },
  }], edges: [{ from: 'closeout', to: '$end', outcome: 'DONE' }] }
}
async function mappingPage(dsl = nestedCompletionDsl(), builtin = false) {
  const page = await mountPage({ kernelValidate: true, list: [{ id: dsl.id, name: dsl.name, builtin, dsl }] })
  await openEditor(page.container)
  await openTab(page.container, 'outcome')
  return page
}
async function fillMappingInput(input, value, blur = true) {
  assert.ok(input, '映射输入框存在')
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    await flush()
  })
  if (blur) await act(async () => { input.dispatchEvent(new dom.window.Event('focusout', { bubbles: true })); await flush(); await flush() })
}
const mappingOf = (container, field) => container.querySelector('[data-vwf-mapping="' + field + '"]')
async function saveMapping(container) {
  await act(async () => { byText(container, '保存工作流').click(); await flush(); await flush(); await flush() })
}

test('WFM-83 UI 声明多层完成字段，候选来自本节点，保存后重开保真', async () => {
  const { container, state } = await mappingPage()
  const section = mappingOf(container, 'completionPath')
  assert.ok(section, '结果与去向中提供完成映射')
  assert.ok(section.textContent.includes('未声明完成映射'))
  await fillMappingInput(section.querySelector('input[aria-label="完成类型字段"]'), 'result.reason')
  assert.equal(mappingOf(container, 'completionPath').querySelector('.vwf-row input').value, 'CUSTOM_DONE', '当前 schema 候选值可见')
  assert.ok(!mappingOf(container, 'completionPath').textContent.includes('COMPLETED_OBSERVING'))
  await saveMapping(container)
  assert.equal(state.saved.length, 1)
  assert.equal(state.saved[0].nodes[0].output.completionPath, '$.result.reason')
  const reopened = await mappingPage(state.saved[0])
  assert.equal(mappingOf(reopened.container, 'completionPath').querySelector('input').value, 'result.reason')
})

test('WFM-83 UI 多层结果和完成字段改取值均不降层，共用字段标注且即时同步', async () => {
  const dsl = nestedCompletionDsl()
  dsl.nodes[0].output.completionPath = '$.result.reason'
  const { container, state } = await mappingPage(dsl)
  for (const [field, value] of [['outcomePath', 'DONE'], ['completionPath', 'MY_DONE']]) {
    const section = mappingOf(container, field)
    assert.ok(section, field + ' 配置区存在')
    const rows = section.querySelectorAll('.vwf-row input')
    await fillMappingInput(rows[0], value)
  }
  await saveMapping(container)
  const out = state.saved[0].nodes[0].output
  assert.equal(out.outcomePath, '$.result.decision')
  assert.equal(out.completionPath, '$.result.reason')
  assert.deepEqual(out.schema.properties.result.properties.reason.enum, ['MY_DONE'])
  const reopened = await mappingPage(state.saved[0])
  await fillMappingInput(mappingOf(reopened.container, 'completionPath').querySelector('input'), 'result.decision')
  assert.ok(mappingOf(reopened.container, 'completionPath').textContent.includes('共用同一字段'))
  assert.equal(mappingOf(reopened.container, 'completionPath').querySelector('.vwf-row input').value, 'DONE', '显示所选共用字段的实际值')
})


test('WFM-83 UI 六条完成规则直接展示既有校验结果，非法态不能保存', async () => {
  const cases = [
    [d => { d.nodes[0].output.completionPath = '$.result[0]' }, '完成类型字段路径有误'],
    [d => { delete d.nodes[0].output.schema }, '请先在高级设置中声明这一步的结构化结果'],
    [d => { d.nodes[0].output.completionPath = '$.missing' }, '完成类型字段尚未在这一步的结构化结果中声明'],
    [d => { d.nodes[0].output.schema.properties.result.properties.reason = { type: 'number' } }, '完成原因必须是文本'],
    [d => { d.edges = [] }, '只有能直接走向结束的步骤可以声明完成映射'],
  ]
  for (const [mutate, message] of cases) {
    const dsl = nestedCompletionDsl()
    dsl.nodes[0].output.completionPath = '$.result.reason'
    mutate(dsl)
    const { container, state } = await mappingPage(dsl)
    assert.ok(mappingOf(container, 'completionPath').textContent.includes(message), message + ' 在保存前可见')
    await saveMapping(container)
    assert.equal(state.saved.length, 0, '现有校验拒绝非法蓝图')
  }
  const fanout = nestedCompletionDsl()
  Object.assign(fanout.nodes[0], { kind: 'fanout', items: ['A', 'B'] })
  fanout.nodes[0].output.completionPath = '$.result.reason'
  const { container, state } = await mappingPage(fanout)
  assert.equal(Boolean(mappingOf(container, 'outcomePath')), false, '并行组无结果映射编辑入口')
  assert.equal(Boolean(mappingOf(container, 'completionPath')), false, '并行组无完成映射编辑入口')
  assert.ok(container.querySelector('.vwf-inspector').textContent.includes('并行组由系统汇总'))
  await saveMapping(container)
  assert.equal(state.saved.length, 0)
})

test('WFM-83 UI 内置只读、无枚举文本完成字段与取值来源不被预设替换', async () => {
  const dsl = nestedCompletionDsl()
  dsl.nodes[0].output.completionPath = '$.result.reason'
  const builtin = await mappingPage(dsl, true)
  for (const field of ['outcomePath', 'completionPath']) {
    const section = mappingOf(builtin.container, field)
    assert.ok(section.textContent.includes(field === 'outcomePath' ? 'result.decision' : 'result.reason'))
    assert.equal(section.querySelectorAll('input,button,select,textarea').length, 0, '内置映射只读展示')
  }
  delete dsl.nodes[0].output.schema.properties.result.properties.reason.enum
  const { container, state } = await mappingPage(dsl)
  assert.ok(mappingOf(container, 'completionPath').textContent.includes('该字段未声明候选值'))
  await saveMapping(container)
  assert.equal(state.saved.length, 1, '内核允许没有 enum 的 string 完成字段')
})

test('WFM-83 UI 输入路径经过现有父字段时，只在离开输入框后一次应用完整路径', async () => {
  const dsl = nestedCompletionDsl()
  dsl.nodes[0].output.completionPath = '$.result.reason'
  const { container, state } = await mappingPage(dsl)
  await fillMappingInput(mappingOf(container, 'completionPath').querySelector('input'), 'result', false)
  assert.equal(mappingOf(container, 'completionPath').querySelector('.vwf-row input')?.value, 'CUSTOM_DONE', '输入中的父路径不应覆盖已声明叶子')
  await fillMappingInput(mappingOf(container, 'completionPath').querySelector('input'), 'result.final_reason')
  await saveMapping(container)
  assert.equal(state.saved.length, 1)
  const out = state.saved[0].nodes[0].output
  assert.equal(out.completionPath, '$.result.final_reason')
  assert.deepEqual(out.schema.properties.result.properties.final_reason.enum, ['CUSTOM_DONE'])
  assert.equal(out.schema.properties.result.properties.reason, undefined)
  assert.deepEqual(out.schema.properties.result.required, ['decision', 'final_reason'])
})

test('WFM-83 A1 UI 离开父路径或穿过文本的路径时即时拒绝，两种映射与原 schema 保真', async () => {
  for (const field of ['outcomePath', 'completionPath']) {
    for (const invalid of ['result', 'result.decision.note']) {
      const dsl = nestedCompletionDsl()
      const out = dsl.nodes[0].output
      out.completionPath = '$.result.reason'
      Object.assign(out.schema.properties.result.properties.reason, { description: '完成原因', minLength: 1 })
      const before = JSON.parse(JSON.stringify(out))
      const { container, state } = await mappingPage(dsl)
      await fillMappingInput(mappingOf(container, field).querySelector('input'), invalid)
      assert.ok(mappingOf(container, field).textContent.includes('本次无效修改未应用'), invalid + ' 离开输入框后显示无效修改')
      assert.equal(mappingOf(container, field).querySelector('.vwf-row input')?.value, field === 'outcomePath' ? 'DONE' : 'CUSTOM_DONE', '旧候选值仍可见')
      await saveMapping(container)
      assert.equal(state.saved.length, 1, '保存沿用未损坏的原稿')
      assert.deepEqual(state.saved[0].nodes[0].output, before)
      const reopened = await mappingPage(state.saved[0])
      await fillMappingInput(mappingOf(reopened.container, field).querySelector('input'), invalid)
      await fillMappingInput(mappingOf(reopened.container, field).querySelector('input'), before[field].slice(2))
      assert.ok(!mappingOf(reopened.container, field).textContent.includes('本次无效修改未应用'), '重新选择原叶子后清除提示')
      await saveMapping(reopened.container)
      assert.deepEqual(reopened.state.saved[0].nodes[0].output, before, '原路径往返完整保真')
    }
  }
})

test('WFM-83 A1 UI 拒绝对象数组终点；已声明对象映射也不能用加取值绕过校验', async () => {
  for (const target of [{ type: 'object', properties: { evidence: { type: 'string' } } }, { type: 'array', items: { type: 'string' } }]) {
    const dsl = nestedCompletionDsl()
    const out = dsl.nodes[0].output
    out.completionPath = '$.result.reason'
    out.schema.properties.container = target
    const before = JSON.parse(JSON.stringify(out))
    const { container, state } = await mappingPage(dsl)
    await fillMappingInput(mappingOf(container, 'completionPath').querySelector('input'), 'container')
    assert.ok(mappingOf(container, 'completionPath').textContent.includes('本次无效修改未应用'))
    await saveMapping(container)
    assert.deepEqual(state.saved[0].nodes[0].output, before)
  }
  const invalid = nestedCompletionDsl()
  invalid.nodes[0].output.completionPath = '$.result'
  const { container, state } = await mappingPage(invalid)
  await act(async () => { byText(mappingOf(container, 'completionPath'), '加取值').click(); await flush() })
  await fillMappingInput(mappingOf(container, 'completionPath').querySelector('.vwf-row input'), 'CUSTOM_DONE')
  assert.ok(mappingOf(container, 'completionPath').textContent.includes('本次无效修改未应用'), '给对象加取值被即时拒绝')
  await saveMapping(container)
  assert.equal(state.saved.length, 0, '对象映射仍被同源校验拒绝保存')
})

test('WFM-83 A2 UI 迁出带元数据的最后一个字段后，保存重开无必填空分组', async () => {
  for (const keepSibling of [false, true]) {
    const dsl = nestedCompletionDsl()
    const out = dsl.nodes[0].output
    out.completionPath = '$.final.details.reason'
    out.schema.required.push('final')
    out.schema.properties.final = { type: 'object', description: '收口分组', additionalProperties: false, required: ['details'], properties: {
      details: { type: 'object', description: '详细原因', additionalProperties: false, required: ['reason'], properties: {
        reason: { type: 'string', enum: ['CUSTOM_DONE'], description: '完成原因', minLength: 1 },
      } },
    } }
    if (keepSibling) {
      out.schema.properties.final.properties.evidence = { type: 'string' }
      out.schema.properties.final.required.push('evidence')
    }
    const { container, state } = await mappingPage(dsl)
    await fillMappingInput(mappingOf(container, 'completionPath').querySelector('input'), 'completion_type')
    await saveMapping(container)
    assert.equal(state.saved.length, 1)
    const saved = state.saved[0].nodes[0].output
    assert.deepEqual(saved.schema.properties.completion_type, out.schema.properties.final.properties.details.properties.reason)
    if (keepSibling) {
      assert.deepEqual(saved.schema.properties.final, { type: 'object', description: '收口分组', additionalProperties: false, required: ['evidence'], properties: { evidence: { type: 'string' } } })
      assert.ok(saved.schema.required.includes('final'))
    } else {
      assert.equal(saved.schema.properties.final, undefined)
      assert.ok(!saved.schema.required.includes('final'))
    }
    const reopened = await mappingPage(state.saved[0])
    assert.equal(mappingOf(reopened.container, 'completionPath').querySelector('input').value, 'completion_type')
    await saveMapping(reopened.container)
    assert.deepEqual(reopened.state.saved[0].nodes[0].output, saved)
  }
})

for (const field of ['outcomePath', 'completionPath']) {
  for (const nested of [false, true]) {
    test(`WFM-83 R2 UI ${field} ${nested ? '深层迁到同组' : '组内唯一字段改名'}保存重开保留容器约束`, async () => {
      const dsl = nestedCompletionDsl()
      const out = dsl.nodes[0].output
      const leaf = { type: 'string', enum: ['DONE'], description: '结果说明', minLength: 1 }
      const metadata = { type: 'object', description: '收口分组', additionalProperties: false }
      out[field] = nested ? '$.final.details.reason' : '$.final.reason'
      out.schema.required.push('final')
      out.schema.properties.final = { ...metadata, required: [nested ? 'details' : 'reason'], properties: nested
        ? { details: { type: 'object', description: '旧子分组', additionalProperties: false, required: ['reason'], properties: { reason: leaf } } }
        : { reason: leaf } }
      const validation = validationCore.validateBlueprint(validationCore.projectToBlueprint(dsl))
      assert.equal(validation.ok, true, '保存重开使用内核支持的 schema：' + JSON.stringify(validation.errors))
      const before = JSON.parse(JSON.stringify(out))
      const { container, state } = await mappingPage(dsl)
      await fillMappingInput(mappingOf(container, field).querySelector('input'), 'final.note')
      assert.equal(mappingOf(container, field).querySelector('.vwf-row input').value, 'DONE')
      assert.ok(!mappingOf(container, field).textContent.includes('本次无效修改未应用'), '合法迁移已应用')
      await saveMapping(container)
      assert.equal(state.saved.length, 1)
      const saved = state.saved[0].nodes[0].output
      assert.equal(saved[field], '$.final.note')
      assert.deepEqual(saved.schema.properties.final, { ...metadata, required: ['note'], properties: { note: leaf } })
      assert.deepEqual(saved.schema.required, before.schema.required)
      assert.deepEqual(saved.schema.properties.result, before.schema.properties.result)
      const reopened = await mappingPage(state.saved[0])
      assert.equal(mappingOf(reopened.container, field).querySelector('input').value, 'final.note')
      await saveMapping(reopened.container)
      assert.deepEqual(reopened.state.saved[0].nodes[0].output, saved)
    })
  }
}

for (const field of ['outcomePath', 'completionPath']) {
  for (const action of ['clear', 'move']) {
    test(`WFM-83 UI protocol 1.0 数组 minItems ${field} ${action} 保存投影重开`, async () => {
      const dsl = nestedCompletionDsl()
      dsl.protocol = { version: '1.0', required_capabilities: ['type', 'properties', 'required', 'additionalProperties', 'enum', 'items', 'minItems'] }
      const out = dsl.nodes[0].output
      out.schema.additionalProperties = false
      out.schema.properties.keepArray = { type: 'array', minItems: 1, items: { type: 'string' } }
      out[field] = '$.final.reason'
      out.schema.required.push('final')
      const group = { type: 'array', minItems: 1, items: { type: 'object', additionalProperties: false, properties: { reason: { type: 'string', enum: ['DONE'] } }, required: ['reason'] } }
      out.schema.properties.final = group
      const before = JSON.parse(JSON.stringify(dsl))
      const validation = validationCore.validateBlueprint(validationCore.projectToBlueprint(dsl))
      assert.equal(validation.ok, true, JSON.stringify(validation.errors))
      const { container, state } = await mappingPage(dsl)
      await fillMappingInput(mappingOf(container, field).querySelector('input'), action === 'move' ? 'moved' : '')
      if (field === 'outcomePath' && action === 'clear') {
        const dialog = await openConnections(container)
        await act(async () => { dialog.querySelector('.vwf-wb-conn-row').click(); await flush() })
        const select = Array.from(container.querySelectorAll('.vwf-inspector select')).find(s => Array.from(s.options).some(o => o.value === 'outcome'))
        assert.ok(select, '边类型选择器存在')
        await act(async () => {
          Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set.call(select, 'success')
          select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
          await flush()
        })
      }
      await saveMapping(container)
      assert.equal(state.saved.length, 1, container.textContent.slice(-2000))
      const bp = validationCore.projectToBlueprint(state.saved[0])
      const vAfter = validationCore.validateBlueprint(bp)
      assert.equal(vAfter.ok, true, JSON.stringify(vAfter.errors))
      const projected = validationCore.projectToVwf(bp)
      const saved = projected.nodes[0].output
      assert.equal(saved[field] || '', action === 'move' ? '$.moved' : '')
      assert.deepEqual(saved.schema.properties.final, { ...group, items: { ...group.items, properties: {}, required: [] } })
      assert.ok(saved.schema.required.includes('final'))
      const result = { result: { decision: 'DONE', reason: 'CUSTOM_DONE' }, ...(action === 'move' ? { moved: 'DONE' } : {}) }
      assert.equal(validationCore.instanceValid(saved.schema, { ...result, final: [{}] }), true)
      assert.equal(validationCore.instanceValid(saved.schema, { ...result, final: [] }), false)
      assert.equal(validationCore.instanceValid(saved.schema, result), false)
      const reopened = await mappingPage(projected)
      await saveMapping(reopened.container)
      assert.deepEqual(reopened.state.saved[0].nodes[0].output, saved)
      assert.deepEqual(dsl, before)
    })
  }
}

test('WFM-83 UI 仅声明完成映射不启用业务结果路由，切换结果模式仍保留完成字段', async () => {
  const dsl = nestedCompletionDsl()
  const out = dsl.nodes[0].output
  delete out.outcomePath
  out.completionPath = '$.result.reason'
  dsl.edges = [{ from: 'closeout', to: '$end', on: 'success' }]
  const { container, state } = await mappingPage(dsl)
  assert.equal(Boolean(mappingOf(container, 'outcomePath')), false, '未声明 outcomePath 不显示结果路由编辑器')
  const modes = Array.from(container.querySelectorAll('.vwf-inspector select')).find(s => Array.from(s.options).some(o => o.value === 'routing'))
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set.call(modes, 'none')
    modes.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    await flush(); await flush()
  })
  assert.ok(mappingOf(container, 'completionPath'), '不启用业务路由仍可配置完成映射')
  await saveMapping(container)
  assert.equal(state.saved[0].nodes[0].output.completionPath, '$.result.reason')
})

for (const kind of ['additionalProperties', 'additionalPropertiesTrue', 'allOf', 'allOfUnrelatedEnum']) {
  test(`WFM-83 UI 清空完成映射后保存、投影重开保留 ${kind} 业务约束`, async () => {
    const dsl = nestedCompletionDsl()
    const out = dsl.nodes[0].output
    out.completionPath = '$.final.details.reason'
    out.schema.required.push('final')
    const details = { type: 'object', required: ['reason'], properties: { reason: { type: 'string', enum: ['DONE'] } } }
    const final = { type: 'object', required: ['details'], properties: { details } }
    if (kind === 'additionalProperties') details.additionalProperties = { type: 'string' }
    else if (kind === 'additionalPropertiesTrue') details.additionalProperties = true
    else {
      const constrained = kind === 'allOfUnrelatedEnum' ? details : final
      constrained.allOf = [{ properties: { audit: { type: 'string', ...(kind === 'allOfUnrelatedEnum' ? { enum: ['reason'] } : {}) } }, required: ['audit'] }]
      // 即使旧版错误删掉 final，协议中的 allOf 能力仍被另一个字段使用。
      out.schema.properties.result.allOf = [{ type: 'object' }]
      dsl.protocol = { version: '1.0', required_capabilities: ['type', 'properties', 'required', 'enum', 'allOf'] }
    }
    out.schema.properties.final = final
    const before = JSON.parse(JSON.stringify(dsl))
    const validate = d => validationCore.validateBlueprint(validationCore.projectToBlueprint(d))
    assert.equal(validate(dsl).ok, true, JSON.stringify(validate(dsl).errors))
    const { container, state } = await mappingPage(dsl)
    assert.equal(mappingOf(container, 'completionPath').querySelector('input').value, 'final.details.reason')
    await fillMappingInput(mappingOf(container, 'completionPath').querySelector('input'), '')
    await saveMapping(container)
    assert.equal(state.saved.length, 1, '真实编辑器调用保存，且蓝图校验通过')
    const savedBlueprint = validationCore.projectToBlueprint(state.saved[0])
    const after = validationCore.validateBlueprint(savedBlueprint)
    assert.equal(after.ok, true, JSON.stringify(after.errors))
    const projected = validationCore.projectToVwf(savedBlueprint)
    const saved = projected.nodes[0].output
    const expectedFinal = { ...final, properties: { details: { ...details, properties: {}, required: [] } } }
    assert.equal(saved.completionPath, undefined)
    assert.deepEqual(saved.schema.properties.final, expectedFinal)
    assert.deepEqual(saved.schema.required, ['result', 'final'])
    assert.deepEqual(saved.schema.properties.result, before.nodes[0].output.schema.properties.result)
    const finalValue = kind === 'additionalProperties' ? { details: { other: 'ok' } } : kind === 'additionalPropertiesTrue' ? { details: { other: 42 } } : kind === 'allOfUnrelatedEnum' ? { details: { audit: 'reason' } } : { details: {}, audit: 'ok' }
    const badFinal = kind === 'additionalProperties' ? { details: { other: 42 } } : kind === 'additionalPropertiesTrue' ? { details: 'not an object' } : kind === 'allOfUnrelatedEnum' ? { details: { audit: 42 } } : { details: {}, audit: 42 }
    const result = { decision: 'DONE', reason: 'CUSTOM_DONE' }
    assert.equal(validationCore.instanceValid(saved.schema, { result, final: finalValue }), true)
    assert.equal(validationCore.instanceValid(saved.schema, { result, final: badFinal }), false)
    const reopened = await mappingPage(projected)
    assert.equal(mappingOf(reopened.container, 'completionPath').querySelector('input').value, '')
    await saveMapping(reopened.container)
    assert.deepEqual(reopened.state.saved[0].nodes[0].output, saved, '重开再次保存不丢字段')
    assert.deepEqual(dsl, before, '编辑不更改输入')
  })
}

test('WFM-83 UI 清空被组合约束引用的字段时提示未应用，原结果可恢复并保存', async () => {
  const dsl = nestedCompletionDsl()
  const out = dsl.nodes[0].output
  out.completionPath = '$.final.reason'
  out.schema.required.push('final')
  out.schema.properties.final = { type: 'object', additionalProperties: false, required: ['reason'], properties: {
    reason: { type: 'string', enum: ['DONE'] },
  }, allOf: [{ required: ['reason'] }] }
  dsl.protocol = { version: '1.0', required_capabilities: ['type', 'properties', 'required', 'enum', 'additionalProperties', 'allOf'] }
  const before = JSON.parse(JSON.stringify(out))
  const validation = validationCore.validateBlueprint(validationCore.projectToBlueprint(dsl))
  assert.equal(validation.ok, true, JSON.stringify(validation.errors))
  const { container, state } = await mappingPage(dsl)
  await fillMappingInput(mappingOf(container, 'completionPath').querySelector('input'), '')
  assert.ok(mappingOf(container, 'completionPath').textContent.includes('本次无效修改未应用'))
  assert.ok(mappingOf(container, 'completionPath').textContent.includes('旧字段仍被其他结果约束引用'))
  await fillMappingInput(mappingOf(container, 'completionPath').querySelector('input'), 'final.reason')
  await saveMapping(container)
  assert.equal(state.saved.length, 1)
  assert.deepEqual(state.saved[0].nodes[0].output, before)
})

test('WFM-83 UI 拒绝未声明的原型路径并提示，原字段可恢复并保存', async () => {
  for (const field of ['outcomePath', 'completionPath']) {
    const dsl = nestedCompletionDsl()
    dsl.nodes[0].output.completionPath = '$.result.reason'
    const before = JSON.parse(JSON.stringify(dsl.nodes[0].output))
    const { container, state } = await mappingPage(dsl)
    await fillMappingInput(mappingOf(container, field).querySelector('input'), '__proto__.polluted')
    assert.ok(mappingOf(container, field).textContent.includes('未声明的保留字段名'))
    assert.ok(mappingOf(container, field).textContent.includes('本次无效修改未应用'))
    await fillMappingInput(mappingOf(container, field).querySelector('input'), before[field].slice(2))
    await saveMapping(container)
    assert.equal(state.saved.length, 1)
    assert.deepEqual(state.saved[0].nodes[0].output, before)
  }
})

for (const field of ['outcomePath', 'completionPath']) {
  for (const explicit of [false, true]) {
    for (const action of ['clear', 'move']) {
      test(`WFM-83 UI 开放组 ${explicit ? '显式' : '默认'} ${field} ${action} 保存投影重开`, async () => {
        const dsl = nestedCompletionDsl()
        const out = dsl.nodes[0].output
        out[field] = '$.final.reason'
        out.schema.required.push('final')
        const group = { type: 'object', description: '开放业务组', properties: { reason: { type: 'string', enum: ['DONE'] } }, required: ['reason'] }
        if (explicit) group.additionalProperties = true
        out.schema.properties.final = group
        const before = JSON.parse(JSON.stringify(dsl))
        const validation = validationCore.validateBlueprint(validationCore.projectToBlueprint(dsl))
        assert.equal(validation.ok, true, JSON.stringify(validation.errors))
        const { container, state } = await mappingPage(dsl)
        await fillMappingInput(mappingOf(container, field).querySelector('input'), action === 'move' ? 'moved' : '')
        if (field === 'outcomePath' && action === 'clear') {
          // 清除业务结果路由后，使用真实边编辑器把原业务出边改为普通成功边。
          const dialog = await openConnections(container)
          await act(async () => { dialog.querySelector('.vwf-wb-conn-row').click(); await flush() })
          const select = Array.from(container.querySelectorAll('.vwf-inspector select')).find(s => Array.from(s.options).some(o => o.value === 'outcome'))
          assert.ok(select, '边类型选择器存在')
          await act(async () => {
            Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set.call(select, 'success')
            select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
            await flush()
          })
        }
        await saveMapping(container)
        assert.equal(state.saved.length, 1, '真实编辑器保存通过同源校验')
        const bp = validationCore.projectToBlueprint(state.saved[0])
        const vAfter = validationCore.validateBlueprint(bp)
        assert.equal(vAfter.ok, true, JSON.stringify(vAfter.errors))
        const projected = validationCore.projectToVwf(bp)
        const saved = projected.nodes[0].output
        assert.equal(saved[field] || '', action === 'move' ? '$.moved' : '')
        assert.deepEqual(saved.schema.properties.final, { ...group, properties: {}, required: [] })
        assert.ok(saved.schema.required.includes('final'))
        const result = { result: { decision: 'DONE', reason: 'CUSTOM_DONE' }, ...(action === 'move' ? { moved: 'DONE' } : {}) }
        assert.equal(validationCore.instanceValid(saved.schema, { ...result, final: { other: 42 } }), true)
        assert.equal(validationCore.instanceValid(saved.schema, result), false)
        const reopened = await mappingPage(projected)
        await saveMapping(reopened.container)
        assert.deepEqual(reopened.state.saved[0].nodes[0].output, saved)
        assert.deepEqual(dsl, before)
      })
    }
  }
}

test('T2b 布局只计算一次：Editor 透传 wbLayout，Canvas 与 StepNavigator 不重复调用 layoutGraph', async () => {
  globalThis.__vwfLayoutCalls = 0
  const { container } = await mountPage({
    dsl: JSON.parse(JSON.stringify(DIAG_DSL)),
    list: [{ id: 'wf-diag', name: '诊断与修复', description: '', builtin: false, dsl: JSON.parse(JSON.stringify(DIAG_DSL)) }],
    patchSrc: (s) => s.replace(
      'function layoutGraph(dsl, extraTerminals) {',
      'function layoutGraph(dsl, extraTerminals) { globalThis.__vwfLayoutCalls = (globalThis.__vwfLayoutCalls || 0) + 1;',
    ),
  })
  try {
    const editor = await openEditor(container)
    // 画布与步骤导航都渲染出来了，且透传路径下不重复计算
    assert.ok(editor.querySelector('g[data-node-id="fix"]'), '画布节点正常渲染')
    assert.ok(editor.querySelector('.vwf-wb-step[data-node-id="fix"]'), '步骤导航正常渲染')
    // 编辑一次结构（新增节点 → 触发 wf 变化 → Editor 重新 memo 布局）
    const addBtn = byText(editor, '新增节点')
    assert.ok(addBtn, '存在新增节点按钮')
    const before = globalThis.__vwfLayoutCalls
    await act(async () => {
      addBtn.click()
      await flush(); await flush()
    })
    const delta = globalThis.__vwfLayoutCalls - before
    assert.equal(delta, 1, '一次编辑只计算 1 次布局（旧实现 Editor + Canvas + StepNavigator 各算 1 次 = 3×）：实际 ' + delta)
    // 仅选择节点（wf 未变）也不重新计算布局
    await act(async () => {
      editor.querySelector('g[data-node-id="check"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
      await flush(); await flush()
    })
    assert.equal(globalThis.__vwfLayoutCalls - before, 1, '仅切换选中节点不重算布局')
    await act(async () => { byText(editor, '关闭').click(); await flush() })
  } finally {
    delete globalThis.__vwfLayoutCalls
  }
})

test('T2c JSON 页签隐藏时惰性物化：画布编辑不做整图格式化序列化，切入页签按需生成且非法现场保留', async () => {
  globalThis.__vwfPrettyCalls = 0
  const countPretty = (s) => 'const JSON = { parse: globalThis.JSON.parse,'
    + ' stringify: (v, r, space) => {'
    + ' if (space === 2 && v && typeof v === "object" && Array.isArray(v.nodes)) globalThis.__vwfPrettyCalls = (globalThis.__vwfPrettyCalls || 0) + 1;'
    + ' return globalThis.JSON.stringify(v, r, space); } };\n' + s
  const { container } = await mountPage({
    dsl: JSON.parse(JSON.stringify(DIAG_DSL)),
    list: [{ id: 'wf-diag', name: '诊断与修复', description: '', builtin: false, dsl: JSON.parse(JSON.stringify(DIAG_DSL)) }],
    patchSrc: countPretty,
  })
  const jsonTab = () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'JSON')
  const canvasTab = () => Array.from(container.querySelectorAll('button')).find((b) => b.textContent === '画布')
  const jsonArea = () => container.querySelector('textarea.vwf-json-edit')
  try {
    const editor = await openEditor(container)
    assert.equal(globalThis.__vwfPrettyCalls, 0, '打开编辑器停在画布页签：不得为隐藏的 JSON 页签物化整图')
    // 画布侧连续结构编辑：每次都不应做 JSON.stringify(wf, null, 2)
    await act(async () => { byText(editor, '新增节点').click(); await flush(); await flush() })
    await act(async () => { byText(editor, '新增节点').click(); await flush(); await flush() })
    assert.equal(globalThis.__vwfPrettyCalls, 0, '画布页签编辑期间隐藏 JSON 页签不序列化整图')
    // 切入 JSON 页签：才按需物化，内容为当前最新结构
    await act(async () => { jsonTab().click(); await flush(); await flush() })
    assert.ok(globalThis.__vwfPrettyCalls >= 1, '切入 JSON 页签时按需生成草稿')
    const firstText = jsonArea().value
    assert.ok(firstText.includes('\n'), 'JSON 草稿为可读格式（缩进 2）')
    assert.equal(JSON.parse(firstText).nodes.length, DIAG_DSL.nodes.length + 2, '草稿包含画布新增的节点')
    // 切回画布继续编辑：草稿作废且不重新序列化；再切回 JSON 得到最新内容
    await act(async () => { canvasTab().click(); await flush() })
    const callsAfterFirstMaterialize = globalThis.__vwfPrettyCalls
    await act(async () => { byText(editor, '新增节点').click(); await flush(); await flush() })
    assert.equal(globalThis.__vwfPrettyCalls, callsAfterFirstMaterialize, '画布编辑不因旧草稿作废而立即重新序列化')
    await act(async () => { jsonTab().click(); await flush(); await flush() })
    assert.equal(JSON.parse(jsonArea().value).nodes.length, DIAG_DSL.nodes.length + 3, '再次切入 JSON 页签反映最新节点数')
    // 非法 JSON 现场：JSON → 画布 → JSON（画布无编辑）必须原样保留
    await act(async () => {
      const textarea = jsonArea()
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set
      setter.call(textarea, '{"nodes":')
      textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      await flush(); await flush()
    })
    await act(async () => { canvasTab().click(); await flush(); await flush() })
    await act(async () => { jsonTab().click(); await flush(); await flush() })
    assert.equal(jsonArea().value, '{"nodes":', '无画布编辑时非法 JSON 现场保留')
    await act(async () => { byText(editor, '关闭').click(); await flush() })
  } finally {
    delete globalThis.__vwfPrettyCalls
  }
})

test('T2c 回归：JSON 页签打开时修改顶部名称同步草稿并可保存新名称', async () => {
  const { container, root, state } = await mountPage({})
  try {
    const editor = await openEditor(container)
    const btnByText = (text) => Array.from(editor.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === text)
    await act(async () => { btnByText('JSON').click(); await flush(); await flush() })
    const area = editor.querySelector('textarea.vwf-json-edit')
    assert.ok(area && area.value.includes('测试流'), 'JSON 草稿已生成')
    const nameInput = Array.from(editor.querySelectorAll('input')).find((i) => i.value === '测试流')
    assert.ok(nameInput, '找到顶部名称输入')
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
    await act(async () => {
      setter.call(nameInput, '新名称')
      nameInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      await flush(); await flush()
    })
    assert.ok(editor.querySelector('textarea.vwf-json-edit').value.includes('新名称'), '顶部改名后 JSON 草稿同步包含新名称，不置空')
    await act(async () => { btnByText('保存工作流').click(); await flush(); await flush(); await flush() })
    assert.equal(state.saved.length, 1, '保存未被草稿失效阻断，发出保存 RPC')
    assert.equal(state.saved[0].name, '新名称', '保存载荷使用最新名称')
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
  }
})

test('T2c 回归：画布 ↔ JSON 页签切换后相同 DSL 不产生重复撤销记录', async () => {
  const { container, root } = await mountPage({})
  try {
    const editor = await openEditor(container)
    const btnByText = (text) => Array.from(editor.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === text)
    const nameInput = () => Array.from(editor.querySelectorAll('input')).find((i) => i.value === '测试流' || i.value === '临时名')
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set
    const typeName = async (value) => {
      await act(async () => {
        setter.call(nameInput(), value)
        nameInput().dispatchEvent(new dom.window.Event('input', { bubbles: true }))
        await flush(); await flush()
      })
    }
    // 画布改名再改回原值（产生一条内容等于原值的待入栈记录）
    await typeName('临时名')
    await typeName('测试流')
    // 切到 JSON 再切回画布：自动生成的格式化草稿与紧凑 DSL 快照必须按同一语义去重
    await act(async () => { btnByText('JSON').click(); await flush(); await flush() })
    await act(async () => { btnByText('画布').click(); await flush(); await flush() })
    await act(async () => { byText(editor, '新增节点').click(); await flush(); await flush() })
    const undoBtn = () => editor.querySelectorAll('.vwf-history-btn')[0]
    assert.equal(undoBtn().disabled, false, '新增节点后可撤销')
    await act(async () => { undoBtn().click(); await flush(); await flush() })
    assert.equal(undoBtn().disabled, true, '撤销新增后没有重复的空撤销记录（相同 DSL 已去重）')
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
  }
})


test('T2c 回归：合法的手动 JSON 草稿不被自动草稿去重，撤销保留用户原文', async () => {
  const { container, root, state } = await mountPage({ captureTimeouts: true })
  const runHistoryDebounce = async () => {
    const due = state.timeouts.filter((x) => x.delay === 400)
    state.timeouts = state.timeouts.filter((x) => x.delay !== 400)
    await act(async () => {
      for (const item of due) item.fn()
      await flush(); await flush()
    })
  }
  const setJsonValue = async (value) => {
    const area = container.querySelector('textarea.vwf-json-edit')
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set
    await act(async () => {
      setter.call(area, value)
      area.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      await flush(); await flush()
    })
  }
  try {
    const editor = await openEditor(container)
    const btnByText = (text) => Array.from(editor.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === text)
    await act(async () => { btnByText('JSON').click(); await flush(); await flush() })
    const autoText = container.querySelector('textarea.vwf-json-edit').value
    const fourSpace = JSON.stringify(JSON.parse(autoText), null, 4)
    assert.ok(fourSpace.includes('\n    "id"'), '构造四空格手动缩进草稿')
    await setJsonValue(fourSpace)
    await runHistoryDebounce()
    const renamedFour = JSON.stringify({ ...JSON.parse(fourSpace), name: '手动改名' }, null, 4)
    await setJsonValue(renamedFour)
    await runHistoryDebounce()
    const undoBtn = editor.querySelectorAll('.vwf-history-btn')[0]
    assert.equal(undoBtn.disabled, false, '手动改名后可撤销')
    await act(async () => { undoBtn.click(); await flush(); await flush() })
    const afterUndo = container.querySelector('textarea.vwf-json-edit').value
    assert.equal(afterUndo, fourSpace, '撤销仅还原名称修改，保留用户四空格 JSON 原文')
    assert.equal(JSON.parse(afterUndo).name, '测试流', '图模型回到改名之前的名称')
    assert.notEqual(afterUndo, autoText, '不会退回自动生成的两空格草稿')
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
  }
})


test('T2c 回归：手动压缩成单行的合法 JSON 草稿不被自动紧凑值去重，撤销保留原文', async () => {
  const { container, root, state } = await mountPage({ captureTimeouts: true })
  const runHistoryDebounce = async () => {
    const due = state.timeouts.filter((x) => x.delay === 400)
    state.timeouts = state.timeouts.filter((x) => x.delay !== 400)
    await act(async () => {
      for (const item of due) item.fn()
      await flush(); await flush()
    })
  }
  const setJsonValue = async (value) => {
    const area = container.querySelector('textarea.vwf-json-edit')
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value').set
    await act(async () => {
      setter.call(area, value)
      area.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      await flush(); await flush()
    })
  }
  try {
    const editor = await openEditor(container)
    const btnByText = (text) => Array.from(editor.querySelectorAll('button')).find((b) => (b.textContent || '').trim() === text)
    await act(async () => { btnByText('JSON').click(); await flush(); await flush() })
    const autoText = container.querySelector('textarea.vwf-json-edit').value
    const singleLine = JSON.stringify(JSON.parse(autoText))
    assert.equal(singleLine.includes('\n'), false, '构造单行手动 JSON 草稿')
    await setJsonValue(singleLine)
    await runHistoryDebounce()
    const renamedSingle = JSON.stringify({ ...JSON.parse(singleLine), name: '单行改名' })
    await setJsonValue(renamedSingle)
    await runHistoryDebounce()
    const undoBtn = editor.querySelectorAll('.vwf-history-btn')[0]
    assert.equal(undoBtn.disabled, false, '单行草稿改名后可撤销')
    await act(async () => { undoBtn.click(); await flush(); await flush() })
    const afterUndo = container.querySelector('textarea.vwf-json-edit').value
    assert.equal(afterUndo, singleLine, '撤销仅还原名称修改，保留用户单行 JSON 原文')
    assert.equal(JSON.parse(afterUndo).name, '测试流', '图模型回到改名之前的名称')
    assert.notEqual(afterUndo, autoText, '不会退回自动生成的两空格草稿')
  } finally {
    await act(async () => { root.unmount() })
    container.remove()
  }
})
