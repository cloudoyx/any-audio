// Real-browser interaction verification for the 0.7.3 Ears settings page.
// Uses installed Chrome over raw DevTools Protocol (Node built-in WebSocket, zero extra packages),
// an isolated mock backend on 127.0.0.1 (never downloads or installs anything), and an isolated
// temporary Chrome profile outside the repo (deleted on exit). Never touches dist/.
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const outDir = join(root, 'test', 'out')
await mkdir(outDir, { recursive: true })

const chromeCandidates = [
  process.env.EARS_TEST_CHROME,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].filter(Boolean)
const chromePath = chromeCandidates.find((p) => existsSync(p))
if (!chromePath) {
  console.log('SKIP: Chrome/Edge executable not found (set EARS_TEST_CHROME to run)')
  process.exit(0)
}

const MB = { base: 184.8, separate: 63.7, transcribe: 1459.7, 'transcribe-zh': 1606, score: 375.6, music: 83.6 }
const PIP_ZH = 370

function makeBackendState(preset = 'fresh', schema = 3) {
  const allIds = ['separate', 'transcribe', 'transcribe-zh', 'score', 'music']
  let installed = []
  if (preset === '0.7.2-full') installed = ['separate', 'transcribe', 'score']
  if (preset === 'zh-cover') installed = ['separate', 'score', 'transcribe-zh']
  if (preset === 'base-only') installed = []
  if (preset === 'en-base') installed = ['transcribe']
  if (preset === 'all') installed = [...allIds]
  const baseInstalled = preset !== 'fresh' || schema === 99
  const partial = preset === 'damaged' ? { separate: 31.8 } : {}
  const envMissing = preset === 'damaged' ? ['transcribe-zh'] : []
  if (preset === 'base-runtime-only') {
    return { schema, installed: [], partial: {}, envMissing: [], baseRuntime: true, baseDeps: false, legacySmall: false, failNext: false }
  }
  return {
    schema,
    installed: baseInstalled ? installed : installed.filter(Boolean),
    baseInstalled: baseInstalled || preset === 'base-only' || preset === 'en-base',
    partial,
    envMissing,
    baseRuntime: baseInstalled || preset === 'base-only' || preset === 'en-base',
    baseDeps: baseInstalled || preset === 'base-only' || preset === 'en-base',
    legacySmall: preset === 'legacy-small',
    failNext: false,
  }
}

let sim = makeBackendState('fresh')
let currentPreset = 'fresh'
let job = null
let simUiLanguage = 'zh'
let jobTimer = null
let installCalls = []

function clearSimTimer() { if (jobTimer) { clearTimeout(jobTimer); jobTimer = null } }

function buildStatus() {
  const baseReady = sim.baseDeps
  const components = ['separate', 'transcribe', 'transcribe-zh', 'score', 'music']
    .filter((id) => !(sim.schema === 2 && id === 'music'))
    .map((id) => {
      const isInstalled = sim.installed.includes(id)
      const isEnvMissing = sim.envMissing.includes(id)
      const partialCost = sim.partial[id]
      const isPartial = partialCost !== undefined
      const state = isInstalled ? 'ready' : isEnvMissing ? 'env-missing' : isPartial ? 'partial' : 'missing'
      const costMb = isInstalled ? 0 : isEnvMissing ? PIP_ZH : isPartial ? partialCost : MB[id]
      return {
        id, mb: MB[id], costMb, state, installed: isInstalled,
        filesInstalled: isInstalled || isEnvMissing,
        files: [{ path: `${id}.bin`, present: isInstalled || isPartial || isEnvMissing, sizeMatches: !isPartial }],
        presentBytes: isInstalled || isPartial || isEnvMissing ? Math.round(MB[id] * 0.5 * 1024 * 1024) : 0,
        env: id === 'transcribe-zh'
          ? { id: 'zh', runtimeInstalled: isInstalled, depsReady: isInstalled, ready: isInstalled, mb: PIP_ZH }
          : null,
      }
    })
  const has = (id) => sim.installed.includes(id)
  return {
    ok: true,
    schema: sim.schema,
    root: 'C:\\Users\\Administrator\\.dsh\\anyaudio\\ears',
    paths: { root: 'C:\\Users\\Administrator\\.dsh\\anyaudio\\ears' },
    base: {
      id: 'base', installed: baseReady,
      state: baseReady ? 'ready' : (sim.baseRuntime ? 'partial' : 'missing'),
      runtimeInstalled: sim.baseRuntime, depsReady: sim.baseDeps,
      mb: MB.base, runtimeMb: 44.8, pipMb: 140, costMb: baseReady ? 0 : (sim.baseRuntime ? 140 : MB.base),
    },
    components,
    ready: {
      separate: baseReady && has('separate'),
      transcribe: baseReady && (has('transcribe') || has('transcribe-zh')),
      'transcribe-zh': baseReady && has('transcribe-zh'),
      score: baseReady && has('score'),
      music: baseReady && has('music'),
    },
    transcribe: {
      en: { ready: baseReady && has('transcribe'), engine: 'faster-whisper-medium' },
      zh: { ready: baseReady && has('transcribe-zh'), engine: 'funasr-seaco-paraformer-zh' },
      legacy: { installed: Boolean(sim.legacySmall), engine: 'faster-whisper-small' },
      compliant: baseReady && (has('transcribe') || has('transcribe-zh')),
    },
    disk: { freeBytes: 72.4 * 1024 ** 3 },
  }
}

function startSimInstall(items) {
  if (job && job.status === 'running') return { ok: true, job, reused: true }
  const wanted = new Set(['base', ...items])
  job = { id: `job-${Date.now()}`, kind: 'ears-install', status: 'running', received: 0, total: 100, message: 'preparing' }
  installCalls.push([...wanted])
  const ticks = [25, 50, 75, 100]
  let step = 0
  const advance = () => {
    if (!job || job.status !== 'running') return
    if (sim.failNext && step === 1) {
      sim.failNext = false
      job.status = 'error'
      job.errorCode = 'DOWNLOAD_FAILED'
      job.error = 'simulated network interruption'
      return
    }
    job.received = ticks[step] ?? 100
    job.message = step < 2 ? 'downloading components' : 'verifying files'
    if (step === 0) sim.baseRuntime = true
    step++
    if (step >= ticks.length) {
      sim.baseRuntime = true
      sim.baseDeps = true
      for (const id of wanted) {
        if (id === 'base') continue
        if (!sim.installed.includes(id)) sim.installed.push(id)
        delete sim.partial[id]
        sim.envMissing = sim.envMissing.filter((item) => item !== id)
      }
      job.status = 'done'
      job.message = 'ready'
      jobTimer = null
      return
    }
    jobTimer = setTimeout(advance, 380)
  }
  jobTimer = setTimeout(advance, 380)
  return { ok: true, job, reused: false }
}

const bundle = await build({
  stdin: {
    contents: `
      import { createElement } from 'react'
      import { createRoot } from 'react-dom/client'
      import { Page } from './src/client/settings.js'
      const params = new URLSearchParams(location.search)
      window.__hostLabel = params.get('host') || 'DSH'
      createRoot(document.getElementById('root')).render(createElement(Page))
    `,
    resolveDir: root,
    loader: 'js',
  },
  bundle: true,
  write: false,
  format: 'iife',
  target: ['chrome120'],
  platform: 'browser',
  legalComments: 'none',
  charset: 'utf8',
  logLevel: 'silent',
})
const pageJs = bundle.outputFiles[0].text

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}) } catch { resolve({}) } })
  })
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const send = (code, data) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(data))
  }
  if (url.pathname === '/') {
    const dark = url.searchParams.get('theme') === 'dark'
    const host = url.searchParams.get('host') || 'DSH'
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ears UI Test</title><style>
      :root { color-scheme: ${dark ? 'dark' : 'light'}; }
      html,body { margin:0; background:${dark ? '#15171d' : '#f7f8fb'}; color:${dark ? '#e8eaf0' : '#222835'}; font:14px/1.55 "Segoe UI","Microsoft YaHei",system-ui,sans-serif; }
      #wrap { max-width:940px; margin:0 auto; padding:16px 20px 40px; }
    </style></head><body><div id="wrap"><div id="root"></div></div><script>
      window.__ModuleLoader__ = { load() {} };
    </script><script src="/bundle.js"></script></body></html>`)
    return
  }
  if (url.pathname === '/bundle.js') {
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
    res.end(pageJs)
    return
  }
  if (url.pathname === '/host-settings.js') {
    const host = url.searchParams.get('host') || 'codex'
    const file = join(root, host, 'bridge', 'public', 'settings.js')
    if (!existsSync(file)) { send(404, { ok: false }); return }
    res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
    res.end(await readFile(file, 'utf8'))
    return
  }
  if (url.pathname === '/__test/reset') {
    simUiLanguage = 'zh'
    clearSimTimer()
    job = null
    installCalls = []
    currentPreset = url.searchParams.get('preset') || 'fresh'
    sim = makeBackendState(currentPreset, Number(url.searchParams.get('schema') || 3))
    send(200, { ok: true })
    return
  }
  if (url.pathname === '/__test/fail-next') {
    sim.failNext = true
    send(200, { ok: true })
    return
  }
  if (!url.pathname.startsWith('/api/dsh-any-audio/')) { send(404, { ok: false }); return }
  const path = url.pathname.slice('/api/dsh-any-audio'.length)
  const body = await readJsonBody(req)
  if (req.method === 'GET') {
    if (path === '/state') return send(200, {
      ok: true,
      config: { ui: { language: simUiLanguage }, ears: { language: 'auto', threads: 4 }, tools: {} },
      fonts: { directories: [], rows: [], available: [] },
      sfx: { packs: [] },
      vst3: { plugins: [], runtime: { installed: false }, ready: false },
      tts: { providers: [], mimoConfigured: false, deepseekConfigured: false },
      singing: { ready: false, runtime: { installed: false } },
      diagnostics: {},
    })
    if (path === '/sfx/packs') return send(200, { ok: true, packs: [] })
    if (path === '/vst3/list') return send(200, { ok: true, plugins: [] })
    if (path === '/ears/status') return send(200, buildStatus())
    if (path === '/ears/check') return send(200, { ok: true, python: '3.12.16', modules: { numpy: '2.2.6' } })
    if (path === '/jobs/active') return send(200, { ok: true, job: job && job.status === 'running' ? job : null })
    if (path === '/jobs') {
      const found = job && job.id === url.searchParams.get('id') ? job : null
      return send(found ? 200 : 404, found ? { ok: true, job: found } : { ok: false, error: 'not found' })
    }
  }
  if (req.method === 'POST') {
    if (path === '/config') {
      if (body.patch?.ui?.language) simUiLanguage = body.patch.ui.language
      return send(200, { ok: true, config: body.patch })
    }
    if (path === '/ears/install') {
      if (!Array.isArray(body.items) || body.items.length === 0) return send(200, { ok: false, code: 'BAD_ITEMS', error: 'empty' })
      return send(200, startSimInstall(body.items))
    }
    if (path === '/ears/cancel') {
      if (job && job.status === 'running') {
        clearSimTimer()
        job.status = 'cancelled'
        job.message = 'cancelled'
        // Keep partial download state on disk simulation (runtime unpacked, deps unfinished).
        sim.baseRuntime = true
      }
      return send(200, { ok: true, job })
    }
    if (path === '/ears/remove') {
      for (const item of body.items ?? []) {
        if (item === 'base') { sim.baseDeps = false; sim.baseRuntime = false }
        sim.installed = sim.installed.filter((id) => id !== item)
      }
      return send(200, { ok: true, status: buildStatus() })
    }
  }
  send(404, { ok: false, error: `unknown ${path}` })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${server.address().port}`

const profileDir = await mkdtemp(join(tmpdir(), 'anyaudio-ears-chrome-'))
const chrome = spawn(chromePath, [
  '--headless=new', '--disable-gpu', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
  `--user-data-dir=${profileDir}`, '--remote-debugging-port=0', '--window-size=1100,900', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })

const wsUrl = await new Promise((resolve, reject) => {
  let stderr = ''
  const timer = setTimeout(() => reject(new Error(`Chrome did not print DevTools URL: ${stderr.slice(-500)}`)), 15000)
  chrome.stderr.on('data', (chunk) => {
    stderr += chunk.toString()
    const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
    if (match) { clearTimeout(timer); resolve(match[1]) }
  })
  chrome.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome exited early: ${code}`)) })
})

const ws = new WebSocket(wsUrl)
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
let nextId = 1
const pending = new Map()
const pageErrors = []
ws.onmessage = (event) => {
  const msg = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString())
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    if (msg.error) reject(new Error(`${msg.error.message}: ${msg.error.data ?? ''}`))
    else resolve(msg.result)
    return
  }
  if (msg.method === 'Runtime.exceptionThrown') pageErrors.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text)
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    const text = (msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ')
    // Pre-existing Page tab bar mixes shorthand `border` with `borderBottom` in S.tab.
    if (!text.includes('404') && !text.includes('Updating border borderBottom')) pageErrors.push(text)
  }
}
function cdp(method, params = {}, sessionId) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
  })
}

const { targetId } = await cdp('Target.createTarget', { url: 'about:blank' })
const { sessionId } = await cdp('Target.attachToTarget', { targetId, flatten: true })
await cdp('Target.activateTarget', { targetId })
await cdp('Page.enable', {}, sessionId)
await cdp('Runtime.enable', {}, sessionId)
await cdp('Emulation.setDeviceMetricsOverride', { width: 1040, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId)

async function ev(expression) {
  const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)
  if (res.exceptionDetails) throw new Error(`page eval failed: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}\n${expression}`)
  return res.result.value
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(expression, timeoutMs = 6000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await ev(expression)) return true
    await sleep(80)
  }
  throw new Error(`Timed out waiting for: ${expression}`)
}
function resetSimHttp(preset = 'fresh', schema = 3) {
  return fetch(`${baseUrl}/__test/reset?preset=${preset}&schema=${schema}`).then((r) => r.json())
}
async function openPage({ theme = 'light', preset = 'fresh', schema = 3 } = {}) {
  simUiLanguage = 'zh'
  await resetSimHttp(preset, schema)
  await cdp('Page.navigate', { url: `${baseUrl}/?theme=${theme}` }, sessionId)
  await waitFor(`document.readyState === 'complete' && !!document.querySelector('#root')`)
  await sleep(400)
  const pre = await ev(`document.body.innerText`)
  if (!pre.includes('耳朵')) throw new Error(`Page did not render settings tabs: ${pre}\nerrors: ${pageErrors.join(' | ')}`)
  await ev(`(() => { const b=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='耳朵'); b.click(); return true })()`)
  await waitFor(`!!document.querySelector('[data-ear-toggle="compose"]') && document.body.innerText.includes('存放位置')`)
  await ev(helpers)
  await sleep(120)
}
async function shot(name) {
  const { data } = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, sessionId)
  const file = join(outDir, name)
  await writeFile(file, Buffer.from(data, 'base64'))
  return file
}
const helpers = `
window.__q = (sel) => document.querySelector(sel);
window.__qa = (sel) => [...document.querySelectorAll(sel)];
window.__clickHeader = (id) => { document.querySelector('[data-ear-toggle="'+id+'"]').click(); };
window.__clickBtnIn = (root, label) => {
  const b = [...root.querySelectorAll('button')].find(x => x.textContent.replace(/\\s+/g,'') === label.replace(/\\s+/g,''));
  if (!b) throw new Error('button not found: ' + label + ' in ' + root.innerText.slice(0,120));
  b.click(); return true;
};
window.__rowBtn = (cardId, rowId) => {
  const card = document.querySelector('[data-ear-group="'+cardId+'"]');
  const row = card && card.querySelector('[data-ear-row="'+rowId+'"]');
  return row ? [...row.querySelectorAll('button')].find(x => x.textContent.includes('选择') || x.textContent.includes('取消') || x.textContent.includes('修复')) : null;
};
`
let passed = 0
async function step(name, fn) {
  pageErrors.length = 0
  await ev(helpers)
  await fn()
  assert.deepEqual(pageErrors, [], `browser errors in ${name}: ${pageErrors.join(' | ')}`)
  passed++
  console.log(`ok   ${name}`)
}

try {
  await step('fresh install: four cards collapsed, exact order, no preselection, 332 MB preset, cross-group sync, base-cancel modal', async () => {
    await openPage({ preset: 'fresh' })
    assert.equal(await ev(`document.querySelector('h3').textContent`), '耳朵')
    assert.ok(await ev(`document.body.innerText.includes('按创作需求选择功能。共用组件只下载一次')`))
    const order = await ev(`__qa('[data-ear-toggle]').map(b => b.dataset.earToggle)`)
    assert.deepEqual(order, ['check', 'compose', 'sing', 'speech'])
    assert.equal(await ev(`__qa('[data-ear-toggle][aria-expanded="true"]').length`), 0, 'all four cards collapsed initially')
    assert.equal(await ev(`__qa('[data-ear-row]').length`), 0, 'collapsed cards render no child rows')
    assert.ok(!await ev(`document.body.innerText.includes('选择推荐组合')`), 'preset hidden while collapsed')
    assert.equal(await ev(`[...document.querySelectorAll('button')].find(b=>b.textContent==='安装所选').disabled`), true, 'install disabled with no selection')
    assert.ok(await ev(`document.body.innerText.includes('未选择待安装组件')`))

    // Check card: 3 built-in rows, all ✓ 内置, no buttons.
    await ev(`__clickHeader('check')`)
    assert.deepEqual(await ev(`__qa('[data-ear-builtin]').map(n=>n.dataset.earBuiltin)`), ['响度与峰值', '静音与异常尖峰', '声道与版本对照'])
    assert.equal(await ev(`__qa('[data-ear-group="check"] [data-ear-builtin] button').length`), 0)

    // Compose card: 4 rows in exact order, base note text, bottom note, preset above list.
    await ev(`__clickHeader('compose')`)
    assert.deepEqual(await ev(`__qa('[data-ear-group="compose"] [data-ear-row]').map(n=>n.dataset.earRow)`), ['music', 'separate', 'base'])
    assert.ok(await ev(`document.querySelector('[data-ear-group="compose"]').innerText.includes('谱面协调性检查')`))
    assert.ok(await ev(`document.querySelector('[data-ear-group="compose"]').innerText.includes('调性、和弦与低音分析 · 演奏核查 · 声部协调性分析')`))
    assert.ok(await ev(`document.querySelector('[data-ear-group="compose"]').innerText.includes('节拍分析和人声分离需要基础环境，只下载一次。')`))
    const presetBeforeRows = await ev(`(() => {
      const card = document.querySelector('[data-ear-group="compose"]');
      const preset = [...card.querySelectorAll('button')].find(b=>b.textContent==='选择推荐组合');
      const row = card.querySelector('[data-ear-row]');
      return Boolean(preset.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING);
    })()`)
    assert.equal(presetBeforeRows, true, 'recommended preset button sits above the row list')

    await ev(`__clickBtnIn(document.querySelector('[data-ear-group="compose"]'), '选择推荐组合')`)
    assert.ok(await ev(`document.body.innerText.includes('预计下载 332 MB')`))
    for (const rowId of ['music', 'separate', 'base']) {
      assert.equal(await ev(`__rowBtn('compose', ${JSON.stringify(rowId)}).textContent.trim()`), '✓ 已选 · 取消')
    }
    // Keyboard toggle: focus sing header and press Space via real CDP key events (native button activation).
    await ev(`document.querySelector('[data-ear-toggle="sing"]').focus()`)
    assert.equal(await ev(`document.activeElement === document.querySelector('[data-ear-toggle="sing"]')`), true)
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', text: ' ', windowsVirtualKeyCode: 32 }, sessionId)
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 }, sessionId)
    await waitFor(`document.querySelector('[data-ear-toggle="sing"]').getAttribute('aria-expanded') === 'true'`)
    assert.equal(await ev(`document.querySelector('[data-ear-toggle="sing"]').getAttribute('aria-expanded')`), 'true', 'Space toggles header via keyboard')
    assert.ok(await ev(`document.querySelector('[data-ear-toggle="sing"]').innerText.includes('▴')`))
    assert.equal(await ev(`__rowBtn('sing', 'separate').textContent.trim()`), '✓ 已选 · 取消', 'shared separate synced to sing card')
    assert.equal(await ev(`__rowBtn('sing', 'transcribe-zh').textContent.trim()`), '选择')

    // Cancel base -> modal lists dependents; Cancel button keeps selection; reopen + Escape keeps; Confirm clears.
    await ev(`__rowBtn('compose', 'base').click()`)
    await waitFor(`!!document.querySelector('[data-modal="base-cancel"]')`)
    const modalText = await ev(`document.querySelector('[data-modal="base-cancel"]').innerText`)
    assert.ok(modalText.includes('节拍、拍号与小节') && modalText.includes('人声与伴奏分离') && modalText.includes('已安装的功能不受影响'))
    await ev(`__clickBtnIn(document.querySelector('[data-modal="base-cancel"]'), '取消')`)
    await sleep(80)
    assert.equal(await ev(`!!document.querySelector('[data-modal="base-cancel"]')`), false)
    assert.ok(await ev(`document.body.innerText.includes('预计下载 332 MB')`), 'discarding modal preserves selection')

    await ev(`__rowBtn('compose', 'base').click()`)
    await waitFor(`!!document.querySelector('[data-modal="base-cancel"]')`)
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId)
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId)
    await sleep(100)
    assert.equal(await ev(`!!document.querySelector('[data-modal="base-cancel"]')`), false, 'Escape closes modal without confirming')
    assert.ok(await ev(`document.body.innerText.includes('预计下载 332 MB')`))

    await ev(`__rowBtn('compose', 'base').click()`)
    await waitFor(`!!document.querySelector('[data-modal="base-cancel"]')`)
    await ev(`__clickBtnIn(document.querySelector('[data-modal="base-cancel"]'), '确认')`)
    await sleep(80)
    assert.ok(await ev(`document.body.innerText.includes('未选择待安装组件')`), 'confirm cancels base and dependents together')

    // Clear selection button after re-picking; install is disabled again.
    await ev(`__clickBtnIn(document.querySelector('[data-ear-group="compose"]'), '选择推荐组合')`)
    await ev(`__clickBtnIn(document.querySelector('[data-ears-footer]'), '清空选择')`)
    assert.equal(await ev(`[...document.querySelectorAll('button')].find(b=>b.textContent==='安装所选').disabled`), true)
    await shot('ears-settings-light-fresh.png')
  })

  await step('install lifecycle: progress, cancel retains selection and partial state, failure retry, completion refreshes all groups', async () => {
    await openPage({ preset: 'fresh' })
    await ev(`__clickHeader('compose')`)
    await ev(`__clickBtnIn(document.querySelector('[data-ear-group="compose"]'), '选择推荐组合')`)
    await ev(`[...document.querySelectorAll('button')].find(b=>b.textContent==='安装所选').click()`)
    await waitFor(`document.body.innerText.includes('正在安装') && !!document.querySelector('.bar, [style*="height: 6px"]')`)
    await shot('ears-settings-installing-progress.png')
    await ev(`__clickBtnIn(document.body, '取消安装')`)
    await waitFor(`document.body.innerText.includes('已取消安装（已下载的文件保留，可重试继续）')`)
    await waitFor(`document.querySelector('[data-ears-footer]').innerText.includes('预计下载 287 MB')`)
    const afterCancelFooter = await ev(`document.querySelector('[data-ears-footer]').innerText`)
    assert.ok(afterCancelFooter.includes('预计下载 287 MB'), `selection kept after cancel; downloaded runtime not billed again: ${afterCancelFooter}`)
    assert.equal(await ev(`__rowBtn('compose', 'separate').textContent.trim()`), '✓ 已选 · 取消')

    // Fail once on retry, then retry to completion.
    await ev(`fetch('/__test/fail-next', {method:'POST'}).then(r=>r.json())`)
    await ev(`[...document.querySelectorAll('button')].find(b=>b.textContent==='安装所选').click()`)
    await waitFor(`document.body.innerText.includes('失败') && [...document.querySelectorAll('button')].some(b=>b.textContent==='重试')`, 6000)
    assert.ok(await ev(`document.body.innerText.includes('下载失败')`), 'failure reason translated')
    await shot('ears-settings-failure-retry.png')
    await ev(`__clickBtnIn(document.body, '重试')`)
    await waitFor(`document.body.innerText.includes('预计下载') === false || document.body.innerText.includes('未选择待安装组件')`, 6000)
    // Status refreshed after install: music & separate now ✓ 已安装, summary 3/4 (only? compose has music, separate, base all installed + builtin -> 4/4 全部可用!)
    await waitFor(`document.querySelector('[data-ear-group="compose"] [data-ear-builtin]') && document.querySelector('[data-ear-group="compose"]').innerText.includes('全部可用')`)
    assert.equal(await ev(`__qa('[data-ear-toggle][aria-expanded="true"]').length`), 1, 'opened card stays open through install refresh')
    const composeText = await ev(`document.querySelector('[data-ear-group="compose"]').innerText`)
    assert.ok(composeText.includes('✓ 已安装'), 'installed items render ✓ 已安装 after install')
    assert.ok(!composeText.includes('选择推荐组合'), 'preset hidden once nothing left missing in recommended set')
  })

  await step('0.7.2 in-place upgrade: 0.7.2 full only needs 84 MB music, no re-download of installed base/models', async () => {
    await openPage({ preset: '0.7.2-full' })
    assert.ok(await ev(`document.querySelector('[data-ear-toggle="compose"]').innerText.includes('3 / 4 可用')`))
    await ev(`__clickHeader('compose')`)
    await ev(`__clickBtnIn(document.querySelector('[data-ear-group="compose"]'), '选择推荐组合')`)
    assert.ok(await ev(`document.body.innerText.includes('预计下载 84 MB')`))
    assert.equal(await ev(`__rowBtn('compose', 'base') || null`), null, 'installed base row has no select button')
    await shot('ears-settings-072-missing-music.png')
    await ev(`[...document.querySelectorAll('button')].find(b=>b.textContent==='安装所选').click()`)
    await waitFor(`document.querySelector('[data-ear-group="compose"]').innerText.includes('全部可用')`, 6000)
  })

  await step('partial presets: zh-cover installed, base-only, English+base, all-installed with removal protection', async () => {
    await openPage({ preset: 'zh-cover' })
    await ev(`__clickHeader('sing'); __clickHeader('speech')`)
    assert.ok(await ev(`document.querySelector('[data-ear-group="sing"]').innerText.includes('3 / 4 可用')`))
    assert.equal(await ev(`[...document.querySelectorAll('[data-ear-group="sing"] button')].some(b=>b.textContent==='中文翻唱')`), false, 'zh cover preset hidden when installed')
    assert.equal(await ev(`[...document.querySelectorAll('[data-ear-group="sing"] button')].some(b=>b.textContent==='英文翻唱')`), true)
    assert.ok(await ev(`document.querySelector('[data-ear-group="speech"]').innerText.includes('1 / 2 可用')`))

    await openPage({ preset: 'base-only' })
    await ev(`__clickHeader('compose')`)
    assert.ok(await ev(`document.querySelector('[data-ear-group="compose"]').innerText.includes('2 / 4 可用')`))

    await openPage({ preset: 'en-base' })
    await ev(`__clickHeader('sing')`)
    assert.ok(await ev(`document.querySelector('[data-ear-group="sing"]').innerText.includes('1 / 4 可用')`))
    await ev(`__clickBtnIn(document.querySelector('[data-ear-group="sing"]'), '英文翻唱')`)
    assert.ok(await ev(`document.body.innerText.includes('预计下载 439 MB')`), '63.7 + 375.6 = 439.3 -> 439 MB (base already installed)')

    await openPage({ preset: 'all' })
    assert.equal(await ev(`__qa('[data-ear-toggle]').filter(b=>b.innerText.includes('全部可用') || b.innerText.includes('内置可用')).length`), 4)
    for (const id of ['compose', 'sing', 'speech']) await ev(`__clickHeader('${id}')`)
    assert.equal(await ev(`[...document.querySelectorAll('button')].filter(b=>['选择推荐组合','中文翻唱','英文翻唱'].includes(b.textContent)).length`), 0, 'no recommend buttons when nothing missing')
    await ev(`(() => { const d = document.querySelector('[data-ear-manage]'); d.open = true; d.dispatchEvent(new Event('toggle')); })()`)
    await sleep(120)
    assert.ok(await ev(`__qa('[data-manage-row]').length === 6`))
    await ev(`__clickBtnIn(document.querySelector('[data-manage-row="separate"]'), '移除')`)
    await waitFor(`!!document.querySelector('[data-modal="remove"]')`)
    await ev(`__clickBtnIn(document.querySelector('[data-modal="remove"]'), '取消')`)
    await sleep(80)
    assert.ok(await ev(`__qa('[data-ear-toggle]').filter(b=>b.innerText.includes('全部可用')).length`) === 3, 'cancelled removal keeps separate installed')
    await ev(`__clickBtnIn(document.querySelector('[data-manage-row="separate"]'), '移除')`)
    await waitFor(`!!document.querySelector('[data-modal="remove"]')`)
    await ev(`__clickBtnIn(document.querySelector('[data-modal="remove"]'), '确认')`)
    await waitFor(`document.querySelector('[data-ear-group="compose"]').innerText.includes('3 / 4 可用')`, 4000)
    assert.ok(await ev(`document.querySelector('[data-ear-group="sing"]').innerText.includes('3 / 4 可用')`), 'cross-group removal refreshed both cards')
    await shot('ears-settings-all-and-manage.png')
  })

  await step('damaged repair, base-runtime-only missing deps, legacy small, stale schema 1 and schema-2 missing music', async () => {
    await openPage({ preset: 'damaged' })
    await ev(`__clickHeader('compose'); __clickHeader('sing')`)
    assert.ok(await ev(`document.querySelector('[data-ear-toggle="compose"]').innerText.includes('含需修复项')`))
    assert.equal(await ev(`__rowBtn('compose', 'separate').textContent.trim()`), '修复 · 选择')
    const singZhText = await ev(`document.querySelector('[data-ear-group="sing"] [data-ear-row="transcribe-zh"]').innerText`)
    assert.ok(singZhText.includes('只补建运行环境'), `zh env-missing detail text: ${singZhText}`)
    await ev(`__rowBtn('compose', 'separate').click()`)
    assert.ok(await ev(`document.body.innerText.includes('预计下载 32 MB')`), 'base is already installed; only damaged separate 31.8 -> 32 MB is billed, not full 63.7')
    assert.ok(await ev(`document.body.innerText.includes('只补缺失')`))
    await shot('ears-settings-damaged-repair.png')

    // Runtime downloaded but deps missing: only pip deps (140 MB) charged, explicitly explained.
    await openPage({ preset: 'base-runtime-only' })
    await ev(`__clickHeader('compose')`)
    assert.ok(await ev(`document.querySelector('[data-ear-group="compose"]').innerText.includes('运行环境已下载，但依赖未就绪')`))
    assert.equal(await ev(`__rowBtn('compose', 'base').textContent.trim()`), '修复 · 选择')
    await ev(`__rowBtn('compose', 'base').click()`)
    assert.ok(await ev(`document.body.innerText.includes('预计下载 140 MB')`))

    // Stale schema 1
    await openPage({ preset: 'fresh', schema: 1 })
    assert.ok(await ev(`document.body.innerText.includes('需要重新加载一次') && document.body.innerText.includes('重新加载对应宿主')`))
    assert.equal(await ev(`!!document.querySelector('[data-ears-footer]')`), false)
    assert.ok(await ev(`[...document.querySelectorAll('button')].every(b=>b.textContent!=='安装所选')`))

    // Schema 2 without music
    await openPage({ preset: '0.7.2-full', schema: 2 })
    assert.ok(await ev(`document.body.innerText.includes('当前宿主还没有提供「节拍、拍号与小节」的安装状态')`))
    assert.ok(await ev(`document.body.innerText.includes('重新加载对应宿主')`))
    await ev(`__clickHeader('compose')`)
    assert.equal(await ev(`document.querySelector('[data-ear-row="music"]')`), null, 'missing music row is never invented from schema 2')
    assert.equal(await ev(`__qa('[data-ear-toggle][aria-expanded="true"]').length`), 1)
    assert.equal(await ev(`[...document.querySelectorAll('button')].find(b=>b.textContent==='安装所选').disabled`), true)
    await shot('ears-settings-schema2-missing-music.png')

    // Legacy whisper small
    await openPage({ preset: 'legacy-small' })
    assert.ok(await ev(`document.body.innerText.includes('旧的 Whisper small（兼容用）')`))
    assert.ok(!await ev(`document.querySelector('[data-ear-toggle="sing"]').innerText.includes('全部可用')`))
  })

  await step('dark theme + narrow 390px window without horizontal overflow + English locale', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, sessionId)
    await openPage({ theme: 'dark', preset: 'fresh' })
    for (const id of ['check', 'compose', 'sing', 'speech']) await ev(`__clickHeader('${id}')`)
    await ev(`__clickBtnIn(document.querySelector('[data-ear-group="sing"]'), '中文翻唱')`)
    const overflow = await ev(`document.documentElement.scrollWidth - window.innerWidth`)
    assert.ok(overflow <= 0, `narrow 390px dark layout must not overflow horizontally (overflow=${overflow}px)`)
    await shot('ears-settings-dark-narrow390.png')

    await cdp('Emulation.setDeviceMetricsOverride', { width: 1100, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId)
    await openPage({ theme: 'dark', preset: 'fresh' })
    await ev(`(() => {
      const sel = document.querySelector('select');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
      setter.call(sel, 'en');
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    })()`)
    await waitFor(`!!document.querySelector('[data-ear-toggle="compose"]') && document.querySelector('[data-ear-toggle="compose"]').innerText.includes('Composition and arrangement')`, 5000)
    await ev(helpers)
    await ev(`__clickHeader('compose'); __clickHeader('sing')`)
    await waitFor(`document.body.innerText.includes('Select recommended set')`)
    const bodyText = await ev(`document.body.innerText`)
    assert.ok(bodyText.includes('Composition and arrangement') && bodyText.includes('Singing and covers') && bodyText.includes('Select recommended set') && bodyText.includes('Manage components'), bodyText.slice(0, 400))
    await shot('ears-settings-dark-english.png')
  })

  await step('Codex and WorkBuddy bridge settings bundles carry and run the same new EarsTab', async () => {
    for (const host of ['codex', 'workbuddy']) {
      await resetSimHttp('fresh', 3)
      const file = join(root, host, 'bridge', 'public', 'settings.js')
      assert.ok(existsSync(file), `${host} settings.js must be built (node ${host}/bridge/build-editor.mjs)`)
      const js = await readFile(file, 'utf8')
      assert.ok(js.includes('选择推荐组合') && js.includes('谱面协调性检查'), `${host} settings.js contains new EarsTab`)
      // Load the real host entry script in the isolated page against our mock API and click 耳朵 tab.
      await cdp('Page.navigate', { url: `${baseUrl}/?theme=light&host=${host}` }, sessionId)
      await waitFor(`document.readyState === 'complete'`)
      await ev(helpers)
      await ev(`document.getElementById('root').innerHTML = ''`)
      await ev(`new Promise((resolve, reject) => { const s = document.createElement('script'); s.onload = resolve; s.onerror = () => reject(new Error('script load failed')); s.src = '/host-settings.js?host=${host}'; document.body.appendChild(s); })`)
      await waitFor(`[...document.querySelectorAll('button')].some(b=>b.textContent.trim()==='耳朵')`, 8000)
      await ev(`[...document.querySelectorAll('button')].find(b=>b.textContent.trim()==='耳朵').click()`)
      try {
        await waitFor(`!!document.querySelector('[data-ear-toggle="compose"]') && document.body.innerText.includes('存放位置')`, 8000)
      } catch (err) {
        const stateDump = await ev(`({ text: document.body.innerText.slice(0, 600), err: window.__lastErr || null })`)
        throw new Error(`${host}: ${err.message}\n${JSON.stringify(stateDump)}\npageErrors=${pageErrors.join(' | ')}`)
      }
      await ev(helpers)
      await ev(`__clickHeader('compose')`)
      assert.ok(await ev(`document.querySelector('[data-ear-group="compose"]').innerText.includes('选择推荐组合')`))
    }
  })

  console.log(`\n${passed} browser steps passed (0 page errors)`)
} finally {
  try { ws.close() } catch {}
  chrome.kill()
  await new Promise((resolve) => { chrome.once('exit', resolve); setTimeout(resolve, 3000) })
  clearSimTimer()
  server.close()
  await rm(profileDir, { recursive: true, force: true }).catch(() => {})
}
