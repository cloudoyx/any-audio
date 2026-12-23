// Ears settings page: render the real component tree from source with a stateful
// hook harness and drive its handlers. Builds in memory so lib/client.js is never touched.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
globalThis.getComputedStyle = () => ({ backgroundColor: 'rgb(255,255,255)' })

function createHookReact() {
  let states = [], refs = [], hooks = [], cursor = 0, queue = []
  const cleanups = new Map()
  const depsChanged = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]))
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children }, children }),
    Fragment: 'fragment',
    useState: (initial) => {
      const i = cursor++
      if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial
      return [states[i], (value) => { states[i] = typeof value === 'function' ? value(states[i]) : value }]
    },
    useRef: (initial) => {
      const i = cursor++
      if (!hooks[i]) hooks[i] = { current: initial }
      return hooks[i]
    },
    useCallback: (fn, deps) => {
      const i = cursor++
      if (!hooks[i] || depsChanged(hooks[i].deps, deps)) hooks[i] = { deps, value: fn }
      return hooks[i].value
    },
    useMemo: (fn, deps) => {
      const i = cursor++
      if (!hooks[i] || depsChanged(hooks[i].deps, deps)) hooks[i] = { deps, value: fn() }
      return hooks[i].value
    },
    useEffect: (fn, deps) => {
      const i = cursor++
      if (!hooks[i] || depsChanged(hooks[i].deps, deps)) queue.push([i, fn, deps])
    },
  }
  return {
    react,
    mount(Component, props) {
      let tree = null
      const render = () => {
        cursor = 0
        queue = []
        tree = Component(props)
        const pending = queue
        queue = []
        for (const [i, fn, deps] of pending) {
          cleanups.get(i)?.()
          cleanups.set(i, fn() || null)
          hooks[i] = { ...(hooks[i] || {}), deps }
        }
        return tree
      }
      return { render, get tree() { return tree } }
    },
    unmount() {
      for (const cleanup of cleanups.values()) cleanup?.()
      cleanups.clear()
    },
  }
}

const hookReact = createHookReact()
const react = hookReact.react
const reactDom = { createPortal: (node, container) => ({ type: 'portal', props: { node, container }, children: [] }) }

const result = await build({
  entryPoints: [join(root, 'src/client/index.js')],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: '__AnyAudioClient',
  target: ['chrome120'],
  platform: 'browser',
  external: ['react', 'react/jsx-runtime', 'react-dom'],
  charset: 'utf8',
  logLevel: 'silent',
})
const code = result.outputFiles[0].text
const mod = new Function('require', 'window', 'document', 'navigator', `${code}\nreturn __AnyAudioClient`)(
  (id) => {
    if (id === 'react') return react
    if (id === 'react-dom') return reactDom
    throw new Error(`unexpected require(${JSON.stringify(id)})`)
  },
  { addEventListener: () => {}, removeEventListener: () => {} },
  { documentElement: { lang: 'zh-CN' }, body: {}, querySelector: () => null },
  { language: 'zh-CN', languages: ['zh-CN'] },
)

const {
  EarsTab, earsInstallRows, earsInstallPlan, earsStatusStale, earsHasMusic,
  earsSelectionForIds, earsCancelPlan, earsDownloadPlan, ToolSwitches, Page, jobFailure, setLanguage,
} = mod.__test
setLanguage('zh')

function strings(node, out = []) {
  if (node === null || node === undefined || node === false || node === true) return out
  if (typeof node === 'string') { out.push(node); return out }
  if (typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const child of node) strings(child, out); return out }
  if (typeof node.type === 'function') { strings(node.type(node.props), out); return out }
  if (node.props?.children) strings(node.props.children, out)
  return out
}
function text(node) { return strings(node).join(' ') }
function walk(node, visit) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  visit(node)
  if (typeof node.type === 'function') { walk(node.type(node.props), visit); return }
  if (node.children) walk(node.children, visit)
}
function titles(node, out = []) {
  walk(node, (element) => { if (typeof element.props?.title === 'string' && element.props.title) out.push(element.props.title) })
  return out
}
function findClickable(node, label) {
  let found = null
  walk(node, (element) => {
    if (found || typeof element.type !== 'string' || typeof element.props?.onClick !== 'function') return
    if (strings(element).join('') === label) found = element
  })
  return found
}
function findAttr(node, key, value) {
  const found = []
  walk(node, (element) => {
    if (value === undefined ? element.props?.[key] !== undefined : element.props?.[key] === value) found.push(element)
  })
  return found
}

const tick = async (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval

let passed = 0
let failed = 0
async function step(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.stack ?? error}`)
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  }
}

const BASE_MB = 184.8
const SIZES = { separate: 63.7, transcribe: 1459.7, 'transcribe-zh': 1606, score: 375.6, music: 83.6 }
function makeStatus({ base = false, installed = [], partial = [], envMissing = [], schema = 3, legacy = false } = {}) {
  const components = ['separate', 'transcribe', 'transcribe-zh', 'score', 'music'].map((id) => {
    const isInstalled = installed.includes(id)
    const isPartial = partial.includes(id)
    const isEnvMissing = envMissing.includes(id)
    return {
      id,
      mb: SIZES[id],
      costMb: isEnvMissing ? 370 : (isPartial ? Math.round(SIZES[id] / 2 * 10) / 10 : (isInstalled ? 0 : SIZES[id])),
      state: isInstalled ? 'ready' : isEnvMissing ? 'env-missing' : isPartial ? 'partial' : 'missing',
      installed: isInstalled,
      filesInstalled: isInstalled || isEnvMissing,
      files: [{ path: `${id}.bin`, present: isInstalled || isPartial || isEnvMissing, sizeMatches: !isPartial }],
      presentBytes: isInstalled || isPartial || isEnvMissing ? SIZES[id] * 0.6 * 1024 * 1024 : 0,
      env: id === 'transcribe-zh'
        ? { id: 'zh', runtimeInstalled: isInstalled || isEnvMissing, depsReady: isInstalled, ready: isInstalled, mb: 370 }
        : null,
    }
  })
  const byId = Object.fromEntries(components.map((c) => [c.id, c]))
  return {
    ok: true,
    schema,
    base: {
      installed: base, runtimeInstalled: base, depsReady: base,
      mb: BASE_MB, runtimeMb: 44.8, pipMb: 140, costMb: base ? 0 : BASE_MB, state: base ? 'ready' : 'missing',
    },
    components,
    ready: {
      separate: base && byId.separate.installed,
      transcribe: base && (byId.transcribe.installed || byId['transcribe-zh'].installed),
      'transcribe-zh': base && byId['transcribe-zh'].installed,
      score: base && byId.score.installed,
      music: base && byId.music.installed,
    },
    transcribe: {
      en: { ready: base && byId.transcribe.installed },
      zh: { ready: base && byId['transcribe-zh'].installed },
      legacy: { installed: legacy, engine: 'faster-whisper-small' },
      compliant: base && (byId.transcribe.installed || byId['transcribe-zh'].installed),
    },
    paths: { root: 'C:\\isolated\\ears' },
    disk: { freeBytes: 80 * 1024 ** 3 },
  }
}

async function mountWithStatus(status, { language = 'zh' } = {}) {
  setLanguage(language)
  const requests = []
  const notifications = []
  let currentStatus = status
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, '').replace('/api/dsh-any-audio', '')
    requests.push({ path, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null })
    if (path === '/ears/status') return { ok: true, json: async () => currentStatus }
    if (path.startsWith('/jobs/active')) return { ok: true, json: async () => ({ job: null }) }
    if (path.startsWith('/jobs?')) return { ok: true, json: async () => ({ job: globalThis.__mockJob ?? { status: 'running' } }) }
    if (path === '/ears/install') return { ok: true, json: async () => ({ ok: true, job: { id: 'job-1', kind: 'ears-install', status: 'running', received: 0, total: 100 } }) }
    if (path === '/ears/cancel') return { ok: true, json: async () => ({ ok: true }) }
    if (path === '/ears/remove') return { ok: true, json: async () => ({ ok: true }) }
    if (path === '/ears/check') return { ok: true, json: async () => ({ ok: true, python: '3.12.16', modules: {} }) }
    if (path === '/config') return { ok: true, json: async () => ({ ok: true }) }
    return { ok: true, json: async () => ({ ok: true }) }
  }
  const state = { config: { ears: { language: 'auto', threads: 4 }, tools: {} } }
  const instance = mountStateful(EarsTab, { state, reload: async () => {}, notify: (msg, tone) => notifications.push({ msg, tone }) })
  await tick(25)
  return {
    get tree() { return instance.tree },
    rerender: () => instance.render(),
    requests,
    notifications,
    setStatus: (next) => { currentStatus = next },
    restore: () => { instance.unmount(); globalThis.fetch = originalFetch },
  }
}

// Shared stateful hook runtime driving the bundled React import.
let activeRuntime = null
react.useState = (initial) => activeRuntime.useState(initial)
react.useRef = (initial) => activeRuntime.useRef(initial)
react.useCallback = (fn, deps) => activeRuntime.useCallback(fn, deps)
react.useMemo = (fn, deps) => activeRuntime.useMemo(fn, deps)
react.useEffect = (fn, deps) => activeRuntime.useEffect(fn, deps)
function mountStateful(Component, props) {
  activeRuntime = { useState: null, useRef: null, useCallback: null, useMemo: null, useEffect: null }
  // Bind hooks to this instance's closures.
  let states = [], refs = [], hooks = [], cursor = 0, queue = []
  const cleanups = new Map()
  const depsChanged = (a, b) => !a || !b || a.length !== b.length || a.some((v, i) => !Object.is(v, b[i]))
  const local = {
    useState: (initial) => {
      const i = cursor++
      if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial
      return [states[i], (value) => {
        const next = typeof value === 'function' ? value(states[i]) : value
        if (Object.is(states[i], next)) return
        states[i] = next
        queueMicrotask(() => { if (!disposed) render() })
      }]
    },
    useRef: (initial) => {
      const i = cursor++
      if (!hooks[i]) hooks[i] = { current: initial }
      return hooks[i]
    },
    useCallback: (fn, deps) => {
      const i = cursor++
      if (!hooks[i] || depsChanged(hooks[i].deps, deps)) hooks[i] = { deps, value: fn }
      return hooks[i].value
    },
    useMemo: (fn, deps) => {
      const i = cursor++
      if (!hooks[i] || depsChanged(hooks[i].deps, deps)) hooks[i] = { deps, value: fn() }
      return hooks[i].value
    },
    useEffect: (fn, deps) => {
      const i = cursor++
      if (!hooks[i] || depsChanged(hooks[i].deps, deps)) queue.push([i, fn, deps])
    },
  }
  let disposed = false
  Object.assign(activeRuntime, local)
  const render = () => {
    cursor = 0
    queue = []
    const prev = activeRuntime
    activeRuntime = local
    const tree = Component(props)
    for (const [i, fn, deps] of queue) {
      cleanups.get(i)?.()
      cleanups.set(i, fn() || null)
      hooks[i] = { ...(hooks[i] || {}), deps }
    }
    queue = []
    activeRuntime = prev
    api.tree = tree
    return tree
  }
  const api = { tree: null, render, unmount: () => { disposed = true; for (const c of cleanups.values()) c?.(); cleanups.clear() } }
  render()
  return api
}

const state = { config: { ears: { language: 'auto', threads: 4 }, tools: {} } }

await step('initial module surface exports the pure planning helpers and no demo simulation hooks', () => {
  setLanguage('zh')
  assert.equal(typeof EarsTab, 'function')
  for (const fn of [earsInstallRows, earsStatusStale, earsHasMusic, earsSelectionForIds, earsCancelPlan, earsDownloadPlan]) assert.equal(typeof fn, 'function')
  const source = readFileSync(join(root, 'src/client/settings.js'), 'utf8')
  const region = source.slice(source.indexOf('function EarsTab'), source.indexOf('function MixTab'))
  assert.ok(!/模拟|demo|mock/i.test(region), 'no demo-only state or mock install in EarsTab')
  assert.ok(!/自动选入/.test(region), 'no differential auto-picked wording')
})

await step('pure helpers: base dependency, cancel dependency plan, deduped download size and 332 MB fresh recommendation', () => {
  assert.deepEqual(earsSelectionForIds(['music', 'separate']), ['base', 'separate', 'music'])
  assert.deepEqual(earsSelectionForIds(['separate', 'music']), ['base', 'separate', 'music'], 'canonical order without duplicates')
  const baseCancel = earsCancelPlan(['music', 'separate', 'base'], 'base')
  assert.deepEqual(baseCancel.linked.sort(), ['music', 'separate'])
  assert.deepEqual([...baseCancel.next], [], 'confirming clears dependents and base together')

  const fresh = earsInstallRows(makeStatus())
  const plan = earsDownloadPlan(fresh, ['music', 'separate'])
  assert.deepEqual(plan.effective.sort(), ['base', 'music', 'separate'])
  assert.equal(plan.roundedMb, 332, '184.8 + 63.7 + 83.6 = 332.1 -> 332 MB')

  const zero = earsDownloadPlan(fresh, [])
  assert.equal(zero.effective.length, 0)
  assert.equal(zero.roundedMb, 0)
})

await step('fresh install: four card order, exact rows, collapsed hides children, presets pick missing parts', async () => {
  const view = await mountWithStatus(makeStatus())
  try {
    const tree = view.tree
    assert.deepEqual(['check', 'compose', 'sing', 'speech'].map((id) => findAttr(tree, 'data-ear-toggle', id).length), [1, 1, 1, 1])
    for (const id of ['check', 'compose', 'sing', 'speech']) {
      const header = findAttr(tree, 'data-ear-toggle', id)[0]
      assert.equal(header.props['aria-expanded'], 'false', `${id} starts collapsed`)
      assert.ok(strings(header).includes('▾'), `${id} shows ▾ when collapsed`)
    }
    assert.equal(findClickable(tree, '选择推荐组合'), null, 'collapsed card never shows preset buttons')
    assert.equal(findAttr(tree, 'data-ear-row', undefined).length, 0, 'collapsed card never renders child rows')

    findAttr(tree, 'data-ear-toggle', 'check')[0].props.onClick()
    view.rerender()
    assert.deepEqual(findAttr(view.tree, 'data-ear-builtin', undefined).map((n) => n.props['data-ear-builtin']), ['响度与峰值', '静音与异常尖峰', '声道与版本对照'])
    assert.ok(text(view.tree).includes('内置可用'))

    findAttr(view.tree, 'data-ear-toggle', 'compose')[0].props.onClick()
    view.rerender()
    const composeCard = findAttr(view.tree, 'data-ear-group', 'compose')[0]
    assert.deepEqual(findAttr(composeCard, 'data-ear-row', undefined).map((n) => n.props['data-ear-row']), ['music', 'separate', 'base'])
    assert.ok(text(composeCard).includes('谱面协调性检查'))
    assert.ok(text(composeCard).includes('调性、和弦与低音分析 · 演奏核查 · 声部协调性分析'))
    assert.ok(text(composeCard).includes('节拍分析和人声分离需要基础环境，只下载一次。'))
    findClickable(view.tree, '选择推荐组合').props.onClick()
    view.rerender()
    assert.ok(text(view.tree).includes('预计下载 332 MB'))
    assert.ok(text(view.tree).includes('已选 3 项'), text(view.tree))
    assert.ok(text(view.tree).includes('✓ 已选 · 取消'), 'base and selected rows share the same selected label')
  } finally { view.restore() }
})

await step('multiple cards open together and keyboard or click toggling never loses selection on refresh', async () => {
  const view = await mountWithStatus(makeStatus())
  try {
    for (const id of ['compose', 'sing', 'speech']) findAttr(view.tree, 'data-ear-toggle', id)[0].props.onClick()
    view.rerender()
    for (const id of ['compose', 'sing', 'speech']) assert.equal(findAttr(view.tree, 'data-ear-toggle', id)[0].props['aria-expanded'], 'true')
    findClickable(view.tree, '中文翻唱').props.onClick()
    view.rerender()
    assert.ok(text(view.tree).includes('✓ 已选 · 取消'))
    const englishRows = findAttr(view.tree, 'data-ear-row', 'transcribe')
    assert.equal(englishRows.length, 2, 'English row appears in sing and speech')
    for (const row of englishRows) {
      const btn = findAllByTag(row, 'button').find((b) => typeof b.props.onClick === 'function')
      assert.equal(text(btn), '选择', 'unselected English keeps plain 选择 label')
    }

    view.setStatus(makeStatus({ base: true }))
    await findClickable(view.tree, '重新检查状态').props.onClick()
    await tick(25)
    view.rerender()
    for (const id of ['compose', 'sing', 'speech']) assert.equal(findAttr(view.tree, 'data-ear-toggle', id)[0].props['aria-expanded'], 'true', `${id} stays open after refresh`)
    assert.ok(text(view.tree).includes('✓ 已选 · 取消'), 'selection survives a status refresh')
  } finally { view.restore() }
})

await step('cross-group sync and dedupe: separate and Chinese dictation appear in two groups and install once', async () => {
  const view = await mountWithStatus(makeStatus())
  try {
    findAttr(view.tree, 'data-ear-toggle', 'sing')[0].props.onClick()
    view.rerender()
    const singCard = findAttr(view.tree, 'data-ear-group', 'sing')[0]
    const zhRowBtn = findAttr(singCard, 'data-ear-row', 'transcribe-zh')[0]
    let btn = findAllByTag(zhRowBtn, 'button').find((b) => typeof b.props.onClick === 'function')
    btn.props.onClick()
    view.rerender()
    assert.ok(text(view.tree).includes('预计下载 1791 MB'), '1606 + 184.8 = 1790.8 -> 1791')

    findAttr(view.tree, 'data-ear-toggle', 'speech')[0].props.onClick()
    view.rerender()
    const speechRow = findAttr(view.tree, 'data-ear-group', 'speech')[0]
    assert.ok(text(speechRow).includes('✓ 已选 · 取消'), 'speech card reflects selection made in sing card')

    findClickable(view.tree, '安装所选').props.onClick()
    await tick(20)
    const installReq = view.requests.find((r) => r.path === '/ears/install')
    assert.deepEqual(installReq.body.items, ['base', 'transcribe-zh'], 'install sends base + item once, never duplicates')
  } finally { view.restore() }
})

await step('cancel base with dependents asks for confirmation, Cancel discards and Confirm clears', async () => {
  const view = await mountWithStatus(makeStatus())
  try {
    findAttr(view.tree, 'data-ear-toggle', 'compose')[0].props.onClick()
    view.rerender()
    findClickable(view.tree, '选择推荐组合').props.onClick()
    view.rerender()
    const baseRow = findAttr(view.tree, 'data-ear-row', 'base')[0]
    let baseBtn = findAllByTag(baseRow, 'button').find((b) => typeof b.props.onClick === 'function')
    baseBtn.props.onClick()
    view.rerender()
    const dialog = findAttr(view.tree, 'data-modal', 'base-cancel')[0]
    assert.ok(dialog, 'confirmation dialog opened')
    assert.ok(text(dialog).includes('取消耳朵基础环境？'))
    assert.ok(text(dialog).includes('节拍、拍号与小节'))
    assert.ok(text(dialog).includes('人声与伴奏分离'))
    assert.ok(text(dialog).includes('已安装的功能不受影响'))

    findClickable(dialog, '取消').props.onClick()
    view.rerender()
    assert.equal(findAttr(view.tree, 'data-modal', undefined).length, 0, 'cancel closes dialog')
    assert.ok(text(view.tree).includes('预计下载 332 MB'), 'discard keeps previous selection')

    baseBtn = findAllByTag(findAttr(view.tree, 'data-ear-row', 'base')[0], 'button').find((b) => typeof b.props.onClick === 'function')
    baseBtn.props.onClick()
    view.rerender()
    findClickable(findAttr(view.tree, 'data-modal', 'base-cancel')[0], '确认').props.onClick()
    view.rerender()
    assert.ok(text(view.tree).includes('未选择待安装组件'), 'confirm clears dependents and base')
    const installBtn = findClickable(view.tree, '安装所选')
    assert.equal(installBtn.props.disabled, true, 'install is disabled with nothing selected')
  } finally { view.restore() }
})

await step('0.7.2 full install missing only music: 84 MB, preset picks only music without base', async () => {
  const view = await mountWithStatus(makeStatus({ base: true, installed: ['separate', 'transcribe', 'score'] }))
  try {
    findAttr(view.tree, 'data-ear-toggle', 'compose')[0].props.onClick()
    findAttr(view.tree, 'data-ear-toggle', 'sing')[0].props.onClick()
    view.rerender()
    assert.ok(text(view.tree).includes('3 / 4 可用'), 'music missing; separate, base and score-coord available')
    assert.ok(!text(view.tree).includes('英文翻唱'), 'no English cover preset when separate and score already installed')
    assert.ok(findClickable(view.tree, '中文翻唱'), 'Chinese cover preset remains when zh pack missing')
    findClickable(view.tree, '选择推荐组合').props.onClick()
    view.rerender()
    assert.ok(text(view.tree).includes('预计下载 84 MB'), '83.6 -> 84 MB')
    assert.ok(text(view.tree).includes('节拍、拍号与小节（约 84 MB）'))
    assert.ok(!text(view.tree).includes('耳朵基础环境（约'), 'base is already installed and never billed again')
  } finally { view.restore() }
})

await step('Chinese cover installed, base-only, English+base and all-installed report honest per-group availability', async () => {
  const zhCover = await mountWithStatus(makeStatus({ base: true, installed: ['separate', 'score', 'transcribe-zh'] }))
  try {
    findAttr(zhCover.tree, 'data-ear-toggle', 'sing')[0].props.onClick()
    findAttr(zhCover.tree, 'data-ear-toggle', 'speech')[0].props.onClick()
    zhCover.rerender()
    const singText = text(findAttr(zhCover.tree, 'data-ear-group', 'sing')[0])
    assert.ok(singText.includes('3 / 4 可用'), 'only English missing in sing group')
    assert.ok(!findClickable(zhCover.tree, '中文翻唱'), 'zh cover preset hidden when already installed')
    assert.ok(findClickable(zhCover.tree, '英文翻唱'))
    const speechText = text(findAttr(zhCover.tree, 'data-ear-group', 'speech')[0])
    assert.ok(speechText.includes('1 / 2 可用'))
  } finally { zhCover.restore() }

  const baseOnly = await mountWithStatus(makeStatus({ base: true }))
  try {
    findAttr(baseOnly.tree, 'data-ear-toggle', 'compose')[0].props.onClick()
    baseOnly.rerender()
    assert.ok(text(findAttr(baseOnly.tree, 'data-ear-group', 'compose')[0]).includes('2 / 4 可用'), 'compose has base and builtin score-coord available (2/4)')
  } finally { baseOnly.restore() }

  const enBase = await mountWithStatus(makeStatus({ base: true, installed: ['separate', 'score', 'transcribe'] }))
  try {
    findAttr(enBase.tree, 'data-ear-toggle', 'sing')[0].props.onClick()
    findAttr(enBase.tree, 'data-ear-toggle', 'speech')[0].props.onClick()
    enBase.rerender()
    assert.ok(text(findAttr(enBase.tree, 'data-ear-group', 'sing')[0]).includes('3 / 4 可用'))
    assert.ok(text(findAttr(enBase.tree, 'data-ear-group', 'speech')[0]).includes('1 / 2 可用'))
    assert.ok(findClickable(enBase.tree, '中文翻唱'))
    assert.ok(!findClickable(enBase.tree, '英文翻唱'))
  } finally { enBase.restore() }

  const all = await mountWithStatus(makeStatus({ base: true, installed: ['separate', 'transcribe', 'transcribe-zh', 'score', 'music'] }))
  try {
    assert.ok(text(all.tree).includes('内置可用'))
    assert.equal((text(all.tree).match(/全部可用/g) || []).length, 3, 'all three downloadable groups show all available')
    for (const id of ['compose', 'sing', 'speech']) findAttr(all.tree, 'data-ear-toggle', id)[0].props.onClick()
    all.rerender()
    assert.ok(!findClickable(all.tree, '选择推荐组合'))
    assert.ok(!findClickable(all.tree, '中文翻唱'))
    assert.ok(!findClickable(all.tree, '英文翻唱'))
    assert.ok(text(all.tree).includes('✓ 已安装'))
    // Management removal still reachable and protected by confirmation.
    findAttr(all.tree, 'data-ear-manage', undefined)
    const details = findAllByTag(all.tree, 'details')[0]
    details.props.onToggle({ currentTarget: { open: true } })
    all.rerender()
    const removeBtns = findAllButtons(all.tree, '移除')
    assert.ok(removeBtns.length >= 5, 'installed items offer removal in manage section')
    removeBtns[0].props.onClick()
    all.rerender()
    assert.ok(findAttr(all.tree, 'data-modal', 'remove').length === 1, 'removal asks confirmation')
    findClickable(findAttr(all.tree, 'data-modal', 'remove')[0], '取消').props.onClick()
    all.rerender()
    assert.equal(all.requests.filter((r) => r.path === '/ears/remove').length, 0, 'cancelled removal never calls backend')
  } finally { all.restore() }
})

function findAllByTag(node, tag, out = []) {
  walk(node, (element) => { if (element.type === tag) out.push(element) })
  return out
}
function findAllButtons(node, label, out = []) {
  walk(node, (element) => {
    if (element.type === 'button' && typeof element.props?.onClick === 'function' && strings(element).join('') === label) out.push(element)
  })
  return out
}

await step('damaged/partial and env-missing rows show repair, only charge missing parts and skip installed models', async () => {
  const view = await mountWithStatus(makeStatus({ base: false, partial: ['separate'], envMissing: ['transcribe-zh'] }))
  view.setStatus(makeStatus({ base: false, partial: ['separate'], envMissing: ['transcribe-zh'] }))
  // Override base.runtimeInstalled to exercise base env partial? base=false gives fresh base cost 184.8.
  try {
    findAttr(view.tree, 'data-ear-toggle', 'compose')[0].props.onClick()
    findAttr(view.tree, 'data-ear-toggle', 'sing')[0].props.onClick()
    view.rerender()
    assert.ok(text(view.tree).includes('含需修复项'))
    assert.ok(findAllButtons(view.tree, '修复 · 选择').length >= 2, 'partial and env-missing rows show repair')
    // Click separate repair (31.85 MB) + base (184.8) => ~217 MB; installed zh models are not billed 1606, only 370 pip.
    const sepRow = findAttr(view.tree, 'data-ear-group', 'compose')[0]
    const row = findAttr(sepRow, 'data-ear-row', 'separate')[0]
    const btn = findAllByTag(row, 'button').find((b) => typeof b.props.onClick === 'function')
    btn.props.onClick()
    view.rerender()
    assert.ok(text(view.tree).includes('✓ 已选 · 取消'), 'selected partial row uses the unified label')
    assert.ok(text(view.tree).includes('只补缺失'))
  } finally { view.restore() }

  const modelsOnly = makeStatus({ base: false, installed: ['separate'] })
  const rowInfo = earsInstallRows(modelsOnly).find((r) => r.id === 'separate')
  assert.equal(rowInfo.state, 'env-missing')
  assert.equal(rowInfo.costMb, 0, 'downloaded model cost is 0; only base needs installing')
  const dl = earsDownloadPlan(earsInstallRows(modelsOnly), ['separate'])
  assert.deepEqual(dl.effective, ['base'])
  assert.equal(dl.roundedMb, 185)
})

await step('stale hosts: schema 1 and schema 2 (pre-costMb) prompt reload without install; schema 3 renders normally', async () => {
  const { EARS_STATUS_SCHEMA } = await import('../src/audio/ears-install.js')
  assert.equal(EARS_STATUS_SCHEMA, 3, 'server status schema')
  for (const schema of [1, 2]) {
    const old = await mountWithStatus(makeStatus({ schema }))
    try {
      assert.ok(text(old.tree).includes('需要重新加载一次'), `schema ${schema} must prompt reload`)
      assert.ok(text(old.tree).includes('重新加载对应宿主'))
      assert.equal(findAttr(old.tree, 'data-ears-footer', '1').length, 0)
      assert.ok(!findClickable(old.tree, '安装所选'), 'old host never offers install from stale rows')
    } finally { old.restore() }
  }

  const noMusic = makeStatus({ base: true, installed: ['separate', 'transcribe', 'score'] })
  noMusic.schema = 3
  noMusic.components = noMusic.components.filter((c) => c.id !== 'music')
  const missingMusic = await mountWithStatus(noMusic)
  try {
    assert.ok(earsHasMusic(noMusic) === false)
    assert.ok(text(missingMusic.tree).includes('当前宿主还没有提供「节拍、拍号与小节」的安装状态'), text(missingMusic.tree))
    assert.ok(text(missingMusic.tree).includes('重新加载对应宿主'))
    const installBtn = findClickable(missingMusic.tree, '安装所选')
    assert.equal(installBtn.props.disabled, true, 'missing music status disables install to prevent blind reinstall')
  } finally { missingMusic.restore() }

  const current = await mountWithStatus(makeStatus())
  try {
    assert.ok(!text(current.tree).includes('需要重新加载一次'), 'schema 3 host never prompts reload')
  } finally { current.restore() }
})

await step('install progress, cancel and failure retry all call the real routes; install refreshes groups on completion', async () => {
  globalThis.setInterval = realSetInterval
  globalThis.clearInterval = realClearInterval
  const view = await mountWithStatus(makeStatus())
  try {
    globalThis.__mockJob = { id: 'job-1', kind: 'ears-install', status: 'running', received: 50, total: 100, message: 'downloading' }
    // Re-open a running job on mount via /jobs/active.
    view.restore()
    const origFetch = globalThis.fetch
    const calls = []
    globalThis.fetch = async (url, init = {}) => {
      const p = String(url).replace('/api/dsh-any-audio', '')
      calls.push(p)
      let payload = { ok: true }
      if (p === '/ears/status') payload = makeStatus()
      else if (p.startsWith('/jobs/active')) payload = { job: { id: 'job-1', kind: 'ears-install', status: 'running', received: 20, total: 100 } }
      else if (p.startsWith('/jobs?')) payload = { job: globalThis.__mockJob }
      else if (p === '/ears/cancel') payload = { job: { id: 'job-1', status: 'cancelled' } }
      return { ok: true, json: async () => payload }
    }
    const instance = mountStateful(EarsTab, { state, reload: async () => {}, notify: () => {} })
    await tick(30)
    assert.ok(text(instance.tree).includes('正在安装'))
    findClickable(instance.tree, '取消安装').props.onClick()
    await tick(30)
    assert.ok(calls.some((p) => p === '/ears/cancel'), 'cancel button calls /ears/cancel')
    assert.ok(text(instance.tree).includes('已取消'), 'cancelled state shown')
    instance.unmount()

    // Failure + retry: job fails on first poll, selection is kept so retry works.
    let polls = 0
    globalThis.__mockJob = { id: 'job-1', kind: 'ears-install', status: 'running', received: 10, total: 100 }
    globalThis.fetch = async (url) => {
      const p = String(url).replace('/api/dsh-any-audio', '')
      let payload = { ok: true }
      if (p === '/ears/status') payload = makeStatus()
      else if (p.startsWith('/jobs/active')) payload = { job: null }
      else if (p.startsWith('/jobs?')) {
        polls++
        payload = { job: polls === 1 ? { id: 'job-1', status: 'error', errorCode: 'DOWNLOAD_FAILED', error: 'network' } : { id: 'job-1', status: 'done', message: 'ok' } }
      } else if (p === '/ears/install') payload = { job: { id: 'job-1', kind: 'ears-install', status: 'running' } }
      return { ok: true, json: async () => payload }
    }
    const failedView = mountStateful(EarsTab, { state, reload: async () => {}, notify: () => {} })
    await tick(25)
    findAttr(failedView.tree, 'data-ear-toggle', 'compose')[0].props.onClick()
    failedView.render()
    findClickable(failedView.tree, '选择推荐组合').props.onClick()
    failedView.render()
    findClickable(failedView.tree, '安装所选').props.onClick()
    await tick(900)
    failedView.render()
    assert.ok(text(failedView.tree).includes('失败'), 'job failure is surfaced')
    assert.ok(findClickable(failedView.tree, '重试'), 'retry offered after failure')
    globalThis.__mockJob = { id: 'job-1', status: 'done', message: 'ok' }
    findClickable(failedView.tree, '重试').props.onClick()
    await tick(900)
    failedView.render()
    assert.ok(text(failedView.tree).includes('完成') || text(failedView.tree).includes('未选择待安装组件'), 'completion clears selection and refreshes status')
    failedView.unmount()
    globalThis.fetch = origFetch
    delete globalThis.__mockJob
  } finally {
    view.restore()
  }
})

await step('English locale translates all four cards and controls; tool switch stays independent', async () => {
  const view = await mountWithStatus(makeStatus(), { language: 'en' })
  try {
    for (const id of ['check', 'compose', 'sing', 'speech']) findAttr(view.tree, 'data-ear-toggle', id)[0].props.onClick()
    view.rerender()
    const body = text(view.tree)
    for (const phrase of ['Basic sound checks', 'Composition and arrangement', 'Singing and covers', 'Speech dictation', 'Select recommended set', 'Chinese cover', 'English cover', 'Manage components', 'Install selected']) {
      assert.ok(body.includes(phrase), `English UI contains ${phrase}`)
    }
    assert.ok(!body.includes('作曲与编曲'), 'no raw Chinese left for card titles')
  } finally { view.restore(); setLanguage('zh') }

  const switches = ToolSwitches({ state, reload: async () => {}, notify: () => {} })
  const switchText = text(switches)
  assert.ok(/耳朵（anyaudio_ears）/.test(switchText))
  assert.ok(/已下载的耳朵文件仍可在设置页管理/.test(switchText))
  const source = readFileSync(join(root, 'src/client/settings.js'), 'utf8')
  assert.ok(!/ToolSwitches/.test(source.slice(source.indexOf('function EarsTab'), source.indexOf('function MixTab'))), 'EarsTab does not entangle component picks with tool switches')
  assert.ok(/Page/.test(String(Page)))
})

await step('legacy Whisper small compatibility hint is preserved and does not count as installed Chinese/English', async () => {
  const view = await mountWithStatus(makeStatus({ legacy: true }))
  try {
    assert.ok(text(view.tree).includes('旧的 Whisper small'))
    assert.ok(!text(view.tree).includes('全部可用'))
    const rows = earsInstallRows(makeStatus({ legacy: true }))
    assert.equal(rows.find((r) => r.id === 'transcribe').installed, false)
    assert.equal(rows.find((r) => r.id === 'transcribe-zh').installed, false)
  } finally { view.restore() }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
