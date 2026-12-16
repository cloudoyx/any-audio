#!/usr/bin/env node
/**
 * 卷帘窗的隔离浏览器实测（不连 DSH、不碰真实工程）。
 *
 * 用真实 Chromium 加载打包后的组件，路由全部用内存桩：谱、草稿、波形、
 * 试听 WAV、应用。验证渲染、模式切换、增删改撤销、歌词、自动重唱和应用
 * 只换所选片段；截图落在 test/out（被忽略）。
 *
 * 依赖 playwright-core（不进 package.json，缺失时跳过）：
 *   npm install --no-save playwright-core
 * Run: node test/roll-browser.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { encodeWav } from '../src/audio/wav.js'
import { build } from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let chromium
try {
  ({ chromium } = createRequire(import.meta.url)('playwright-core'))
} catch {
  console.log('roll-browser: playwright-core is not installed; skipping (npm install --no-save playwright-core)')
  process.exit(0)
}

const candidates = [
  process.env.ROLL_CHROME,
  join(root, 'node_modules', 'chromium', 'chrome-win64', 'chrome.exe'),
  join(root, 'node_modules', 'chromium', 'chrome-win', 'chrome.exe'),
]
async function findChrome() {
  for (const candidate of candidates) {
    if (!candidate) continue
    try { await readdir(dirname(candidate)); return candidate } catch { /* try next */ }
  }
  const base = 'C:\\Users\\Administrator\\AppData\\Local\\ms-playwright'
  for (const entry of await readdir(base).catch(() => [])) {
    if (!entry.startsWith('chromium-')) continue
    for (const folder of ['chrome-win64', 'chrome-win']) {
      const path = join(base, entry, folder, 'chrome.exe')
      try { await readdir(dirname(path)); return path } catch { /* next */ }
    }
  }
  return null
}
const executablePath = await findChrome()
if (!executablePath) {
  console.log('roll-browser: no Chromium found; skipping (set ROLL_CHROME)')
  process.exit(0)
}

const score = {
  ok: true,
  materialId: 'mat_sing',
  materialKind: 'sing',
  durationSec: 9,
  editable: true,
  origin: 'score',
  reason: '',
  notes: [
    { id: 'n1', start: 1.0, dur: 1.0, midi: 60, lyric: '啊' },
    { id: 'n2', start: 2.0, dur: 0.5, midi: 62, lyric: '哦' },
    { id: 'n3', start: 5.0, dur: 0.5, midi: 64, lyric: '呀' },
  ],
  phrases: [
    { scoreStart: 1, scoreEnd: 2.5, materialStart: 1, materialEnd: 2.7 },
    { scoreStart: 5, scoreEnd: 5.5, materialStart: 5, materialEnd: 5.7 },
  ],
  voicebank: 'Qixuan',
  device: 'cpu',
  sampleRate: 44100,
  source: 'anyaudio_sing',
  estimated: false,
  createdAt: '2026-12-14T05:00:00Z',
  legacy: null,
  capabilities: { importScore: true, recognize: false, recognizeHint: '需要安装耳朵' },
}

const project = {
  schemaVersion: 1,
  id: 'prj_probe',
  name: '卷帘窗实测',
  sampleRate: 48000,
  durationSec: 20,
  normalizeGainDb: 0,
  masterFaderDb: 0,
  createdAt: '2026-12-14T05:00:00Z',
  modifiedAt: '2026-12-14T05:00:00Z',
  history: [],
  video: null,
  tracks: [
    {
      id: 'trk_sing', name: '主唱', category: 'tts', muted: false, solo: false,
      items: [{
        id: 'itm_1', material: 'mat_sing', startSec: 10, inSec: 0, outSec: 9,
        gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '主唱', fx: [],
      }],
    },
    {
      id: 'trk_piano', name: '钢琴', category: 'music', muted: false, solo: false,
      items: [{
        id: 'itm_2', material: 'mat_piano', startSec: 0, inSec: 0, outSec: 1,
        gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '钢琴', fx: [],
      }],
    },
  ],
}

const materials = [
  { id: 'mat_sing', file: 'materials/mat_sing.wav', durationSec: 9, sampleRate: 44100, channels: 2, kind: 'sing', source: { kind: 'generated', score: 'sources/mat_sing.score.json' }, peakDb: -1, rmsDb: -18 },
  { id: 'mat_piano', file: 'materials/mat_piano.wav', durationSec: 1, sampleRate: 48000, channels: 2, kind: 'music', source: { kind: 'generated' }, peakDb: -12, rmsDb: -24 },
]

const peaks = {
  bucketsPerSecond: 50,
  min: Array.from({ length: 450 }, (_, index) => -Math.abs(Math.sin(index / 3)) * 0.7),
  max: Array.from({ length: 450 }, (_, index) => Math.abs(Math.sin(index / 3)) * 0.7),
}

function wav(seconds, sampleRate = 48000, frequency = 220) {
  const frames = Math.round(seconds * sampleRate)
  const channel = new Float32Array(frames)
  for (let i = 0; i < frames; i++) channel[i] = 0.15 * Math.sin((2 * Math.PI * frequency * i) / sampleRate)
  return Buffer.from(encodeWav({ sampleRate, channels: [channel, channel], bitDepth: 16 }))
}

const previewBytes = wav(9, 48000, 330)
const mediaBytes = wav(1, 48000, 440)

await mkdir(join(root, 'test', 'out'), { recursive: true })
const bundle = await build({
  stdin: {
    contents: `
      import * as React from 'react'
      import { createRoot } from 'react-dom/client'
      import { SingRoll } from './src/client/clipbay/roll/index.js'
      import { setLanguage } from './src/client/i18n.js'
      if (window.__ROLL_LANG === 'en') setLanguage('en')
      const fixture = window.__FIXTURE
      const fixtureProject = fixture.project
      const fixtureMaterials = fixture.materials
      window.__project = structuredClone(fixtureProject)
      window.__updateNotes = []
      window.__closed = null
      const update = (mutator, note) => {
        const draft = structuredClone(window.__project)
        mutator(draft)
        window.__project = draft
        window.__updateNotes.push(note)
      }
      const props = {
        root: 'C:\\\\Workspace',
        projectId: 'prj_probe',
        project: fixtureProject,
        materials: fixtureMaterials,
        trackId: fixture.trackId,
        trackName: fixture.trackName,
        item: fixture.item,
        update,
        onMentionPayload: (payload) => { window.__mentioned = payload },
        refreshMaterials: async () => {},
        onClose: (value) => { window.__closed = value || { closed: true } },
        embedded: true,
      }
      createRoot(document.getElementById('root')).render(React.createElement(SingRoll, props))
    `,
    resolveDir: root,
    sourcefile: 'roll-probe.js',
    loader: 'js',
  },
  bundle: true,
  write: false,
  format: 'iife',
  platform: 'browser',
  target: ['chrome120'],
  legalComments: 'none',
  charset: 'utf8',
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
})
const script = bundle.outputFiles[0].text
const defaultFixture = {
  project,
  materials,
  trackId: 'trk_sing',
  trackName: '主唱',
  item: project.tracks[0].items[0],
}
/** Fixtures are injected before the bundle, so one build serves every page. */
async function mountRoll(page, fixture = defaultFixture, extra = '') {
  await page.addScriptTag({ content: `window.__FIXTURE = ${JSON.stringify(fixture)};${extra}` })
  await page.addScriptTag({ content: script })
}

async function readView(page) {
  return JSON.parse(await page.locator('[data-roll-view]').getAttribute('data-roll-view'))
}

async function readClock(page) {
  const text = await page.locator('[data-roll-clock]').innerText()
  const [minutes, seconds] = text.split(':')
  return Number(minutes) * 60 + Number(seconds)
}

/**
 * The x of the red playhead in one canvas, read from the real pixels. Used to
 * prove the ruler, the waveform and the piano grid put the same second at the
 * same place, rather than trusting the layout object that drew them.
 */
async function playheadX(page, selector) {
  return page.evaluate((target) => {
    const canvas = document.querySelector(target)
    if (!canvas) return null
    const context = canvas.getContext('2d')
    const { width, height } = canvas
    const pixels = context.getImageData(0, 0, width, height).data
    const counts = new Array(width).fill(0)
    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width; x++) {
        const at = (y * width + x) * 4
        const r = pixels[at]
        const g = pixels[at + 1]
        const b = pixels[at + 2]
        if (r > 190 && g < 175 && b < 175 && Math.abs(g - b) < 45) counts[x]++
      }
    }
    let best = -1
    let bestCount = 0
    for (let x = 0; x < width; x++) {
      if (counts[x] > bestCount) { bestCount = counts[x]; best = x }
    }
    return bestCount > 2 ? { x: best, count: bestCount, width } : null
  }, selector)
}

/**
 * Put an analyser in front of every AudioContext destination, so the test reads
 * the samples the browser actually renders instead of trusting a button state.
 * The analyser passes straight through to the real destination.
 */
const AUDIO_TAP_SCRIPT = `(() => {
  const proto = window.AudioContext && window.AudioContext.prototype
  if (!proto) return
  const base = Object.getPrototypeOf(proto)
  const descriptor = Object.getOwnPropertyDescriptor(base, 'destination')
  if (!descriptor || typeof descriptor.get !== 'function') return
  window.__tap = { contexts: [] }
  Object.defineProperty(proto, 'destination', {
    configurable: true,
    get() {
      if (!this.__tapAnalyser) {
        const analyser = this.createAnalyser()
        analyser.fftSize = 8192
        // 0 keeps each reading instantaneous: with the browser's default
        // smoothing, a tone measured once stays visible for several calls and
        // an accompaniment that has really stopped would still read as present.
        analyser.smoothingTimeConstant = 0
        analyser.connect(descriptor.get.call(this))
        this.__tapAnalyser = analyser
        window.__tap.contexts.push(this)
      }
      return this.__tapAnalyser
    },
  })
})();`

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})
let passed = 0
let failed = 0
async function test(name, run) {
  if (process.env.ROLL_ONLY && !name.includes(process.env.ROLL_ONLY)) {
    console.log(`skip ${name}`)
    return
  }
  try {
    await run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.stack || error}`)
  }
}

function rgb(value) {
  const match = String(value ?? '').match(/rgba?\(([^)]+)\)/)
  if (!match) return null
  const parts = match[1].split(',').map(Number)
  return parts.slice(0, 3)
}

function contrast(foreground, background) {
  const fg = rgb(foreground)
  const bg = rgb(background)
  if (!fg || !bg) return 0
  const luminance = (channels) => {
    const [r, g, b] = channels.map((value) => {
      const c = value / 255
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const a = luminance(fg)
  const b = luminance(bg)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

try {
  // The product baseline: 1,550 × 805 with the clip bay's own 675px of height.
  const page = await browser.newPage({ viewport: { width: 1550, height: 805 } })
  page.setDefaultTimeout(8000)
  const errors = []
  const requests = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
  async function handleApi(route) {
    const request = route.request()
    const url = new URL(request.url())
    const suffix = url.pathname.replace('/api/dsh-any-audio', '')
    requests.push({ method: request.method(), suffix })
    const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    if (suffix === '/clipbay/score' && request.method() === 'GET') return json(score)
    if (suffix === '/clipbay/score/draft') {
      if (request.method() === 'GET') return json({ ok: true, drafts: {} })
      return json({ ok: true })
    }
    if (suffix === '/clipbay/peaks') return json(peaks)
    if (suffix === '/clipbay/score/render') {
      const body = request.postDataJSON()
      return json({
        ok: true,
        unchanged: false,
        previewId: 'pv_probe',
        url: '/api/dsh-any-audio/clipbay/score/preview?root=C%3A%5CWorkspace&project=prj_probe&preview=pv_probe',
        durationSec: 9,
        changedPhrases: [{ startSec: 6, endSec: 7 }],
        digest: 'probe',
        notes: body.notes,
        voicebank: 'Qixuan',
        device: 'cpu',
      })
    }
    if (suffix === '/clipbay/score/preview' && request.method() === 'GET') {
      return route.fulfill({ status: 200, contentType: 'audio/wav', body: previewBytes })
    }
    if (suffix === '/clipbay/score/apply') {
      const body = request.postDataJSON()
      return json({
        ok: true,
        unchanged: false,
        material: {
          id: 'mat_new', file: 'materials/mat_new.wav', durationSec: 9, sampleRate: 44100, channels: 2,
          kind: 'sing', source: { kind: 'generated', score: 'sources/mat_new.score.json' }, peakDb: -1, rmsDb: -18,
        },
        score: { ...score, materialId: 'mat_new', notes: body.notes },
        trackId: body.trackId ?? null,
        itemId: body.itemId ?? null,
      })
    }
    if (suffix === '/clipbay/media' || suffix === '/clipbay/video') {
      return route.fulfill({ status: 200, contentType: 'audio/wav', body: mediaBytes })
    }
    return json({ ok: false, error: `probe route not handled: ${suffix}` })
  }
  await page.route('**/api/dsh-any-audio/**', handleApi)

  // A base URL is what makes the component's relative /api requests testable;
  // about:blank has no origin and fetch() refuses them.
  await page.setContent('<!doctype html><base href="http://roll.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2} #root{position:relative;width:100%;height:675px;background:#15181e;color:#ecedf2;overflow:hidden}</style><div id="root"></div>')
  await mountRoll(page)
  await page.waitForSelector('canvas')

  await test('the roll renders the saved score and waveform', async () => {
    await page.getByText('3 个音').waitFor({ timeout: 5000 })
    assert.ok(await page.locator('canvas').count() >= 3, 'ruler, waveform and grid canvases exist')
    assert.equal(errors.length, 0, errors.join('\n'))
    await page.locator('[data-roll-overlay]').screenshot({ path: join(root, 'test', 'out', 'roll-initial.png') })
  })

  await test('the mounted keys, canvas and text line up at the real size', async () => {
    const metrics = await page.evaluate(() => {
      const overlay = document.querySelector('[data-roll-overlay]')
      const keys = [...document.querySelectorAll('[data-roll-key]')]
      const canvas = document.querySelector('[data-roll-canvas]')
      const input = document.querySelector('input[placeholder^="歌词"]')
      const button = [...document.querySelectorAll('button')].find((entry) => entry.textContent.trim() === '撤销')
      const keyBox = keys[0].parentElement.getBoundingClientRect()
      const canvasBox = canvas.getBoundingClientRect()
      const style = (node) => getComputedStyle(node)
      return {
        keys: keys.length,
        overlayHeight: overlay.getBoundingClientRect().height,
        mainHeight: document.querySelector('[data-roll-overlay] > div:nth-child(3) > div:first-child').getBoundingClientRect().height,
        keyHeight: keyBox.height,
        keyBottom: keys[keys.length - 1].getBoundingClientRect().bottom,
        canvas: { width: canvasBox.width, height: canvasBox.height, bottom: canvasBox.bottom, attrWidth: canvas.width, attrHeight: canvas.height },
        dpr: devicePixelRatio,
        overlayBg: style(overlay).backgroundColor,
        overlayColor: style(overlay).color,
        buttonColor: button ? style(button).color : null,
        inputColor: input ? style(input).color : null,
      }
    })
    if (process.env.DEBUG_ROLL) console.log(metrics)
    assert.equal(metrics.keys, 15, 'the pitch range shows every key')
    assert.ok(metrics.canvas.height > 300, `the grid uses the mounted height (${metrics.canvas.height})`)
    assert.ok(Math.abs(metrics.keyHeight - metrics.canvas.height) <= 1, 'keys and grid are the same height')
    assert.ok(Math.abs(metrics.canvas.attrWidth - metrics.canvas.width * metrics.dpr) <= 1, 'no horizontal stretching')
    assert.ok(Math.abs(metrics.canvas.attrHeight - metrics.canvas.height * metrics.dpr) <= 1, 'no vertical stretching')
    assert.ok(metrics.keyBottom >= metrics.canvas.bottom - 8 && metrics.keyBottom <= metrics.canvas.bottom + 1, 'the last key reaches the grid bottom')
    assert.ok(contrast(metrics.overlayColor, metrics.overlayBg) >= 4.5, `overlay text contrast ${contrast(metrics.overlayColor, metrics.overlayBg)}`)
    assert.ok(contrast(metrics.buttonColor, metrics.overlayBg) >= 4.5, `button contrast ${contrast(metrics.buttonColor, metrics.overlayBg)}`)
    assert.ok(contrast(metrics.inputColor, metrics.overlayBg) >= 4.5, `input contrast ${contrast(metrics.inputColor, metrics.overlayBg)}`)
  })

  await test('add to chat fills a draft payload and never sends it', async () => {
    await page.getByRole('button', { name: '添加到对话', exact: true }).click()
    await page.waitForFunction(() => window.__mentioned, null, { timeout: 3000 })
    const payload = await page.evaluate(() => window.__mentioned)
    assert.equal(payload.trackId, 'trk_sing')
    assert.equal(payload.trackName, '主唱')
    assert.equal(payload.itemId, 'itm_1')
    assert.equal(payload.selected.id, 'n1')
    assert.equal(payload.selected.lyric, '啊')
    assert.equal(payload.fromSec, 11, 'project time, not material time')
    assert.equal(payload.toSec, 12)
    assert.ok(payload.lyrics.includes('啊哦呀'))
    assert.equal(requests.filter((entry) => /send|message/i.test(entry.suffix)).length, 0, 'nothing was sent')
  })

  await test('dragging a note follows the actual piano keys in both directions', async () => {
    const grid = await page.locator('canvas').last().boundingBox()
    const view = JSON.parse(await page.locator('[data-roll-view]').getAttribute('data-roll-view'))
    const x = grid.x + (1.5 - view.fromSec) * view.pxPerSec
    const center = async midi => {
      const key = await page.locator('[data-roll-key="' + midi + '"]').boundingBox()
      return key.y + key.height / 2
    }
    for (const [target, name] of [[58, 'A♯3'], [62, 'D4']]) {
      await page.mouse.move(x, await center(60))
      await page.mouse.down()
      await page.mouse.move(x, await center(target), { steps: 4 })
      await page.mouse.up()
      await page.locator('b').filter({ hasText: name }).first().waitFor({ timeout: 2000 })
      await page.getByRole('button', { name: '撤销', exact: true }).click()
    }
    for (const [button, name] of [['−', 'B3'], ['＋', 'C4']]) {
      await page.getByRole('button', { name: button, exact: true }).click()
      await page.locator('b').filter({ hasText: name }).first().waitFor({ timeout: 2000 })
    }
  })

  await test('piano mode plays without a voicebank', async () => {
    await page.getByRole('button', { name: '钢琴', exact: true }).click()
    await page.getByRole('button', { name: '播放', exact: true }).click()
    await page.waitForTimeout(350)
    assert.ok(await page.getByRole('button', { name: '暂停', exact: true }).isVisible())
    await page.getByRole('button', { name: '暂停', exact: true }).click()
  })

  await test('Space on the accompaniment switch plays only the roll and keeps the switch unchanged', async () => {
    const box = page.locator('input[type="checkbox"]')
    const before = await box.isChecked()
    await page.evaluate(() => {
      window.__backgroundSpaces = 0
      window.addEventListener('keydown', e => { if (e.code === 'Space') window.__backgroundSpaces++ })
    })
    await box.focus()
    await page.keyboard.press('Space')
    await page.getByRole('button', { name: '暂停', exact: true }).waitFor({ timeout: 2000 })
    await page.keyboard.press('Space')
    await page.getByRole('button', { name: '播放', exact: true }).waitFor({ timeout: 2000 })
    assert.equal(await box.isChecked(), before)
    assert.equal(await page.evaluate(() => window.__backgroundSpaces), 0)
  })

  await test('double-clicking empty grid adds a note, undo and redo work', async () => {
    const grid = page.locator('canvas').last()
    const box = await grid.boundingBox()
    await page.mouse.dblclick(box.x + box.width * 0.7, box.y + box.height * 0.5)
    await page.getByText('4 个音').waitFor({ timeout: 3000 })
    await page.getByRole('button', { name: '撤销', exact: true }).click()
    await page.getByText('3 个音').waitFor({ timeout: 3000 })
    await page.getByRole('button', { name: '重做', exact: true }).click()
    await page.getByText('4 个音').waitFor({ timeout: 3000 })
  })

  await test('modified mode renders the take and keeps the scale', async () => {
    await page.getByRole('button', { name: '修改后演唱', exact: true }).click()
    await page.getByText('试听已就绪 · 未应用').waitFor({ timeout: 8000 })
    assert.ok(await page.locator('canvas').count() >= 3)
    await page.locator('[data-roll-overlay]').screenshot({ path: join(root, 'test', 'out', 'roll-modified.png') })
  })

  await test('lyric editing keeps one syllable per note', async () => {
    const field = page.locator('input[placeholder^="歌词"]').first()
    await field.waitFor({ timeout: 3000 })
    await field.fill('新')
    await field.press('Enter')
    await page.waitForTimeout(200)
    assert.equal(await field.inputValue(), '新')
  })

  await test('a plain space types in the lyric box, works with an IME, and only plays outside it', async () => {
    const field = page.locator('input[data-roll-lyric]').first()
    await field.waitFor({ timeout: 3000 })
    await field.click()
    // Inside the box a space is a space (English lyrics and IME need it); it
    // must not switch the transport.
    await field.press('Space')
    await page.waitForTimeout(100)
    assert.ok((await field.inputValue()).endsWith(' '), 'the space reached the lyric')
    assert.equal(await page.getByRole('button', { name: '播放', exact: true }).count(), 1, 'the space did not start playback')

    // A composition session may contain anything; it must stay in the field and
    // not be swallowed as a shortcut.
    await field.evaluate((node) => node.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })))
    await page.keyboard.insertText('你好')
    await field.evaluate((node) => node.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })))
    await page.waitForTimeout(100)
    assert.ok((await field.inputValue()).includes('你好'), 'composed text is kept')
    assert.equal(await page.getByRole('button', { name: '播放', exact: true }).count(), 1, 'composing did not start playback')

    // Outside any field the same key is the transport, as promised.
    await page.getByText('音符属性', { exact: true }).click()
    await page.keyboard.press('Space')
    await page.getByRole('button', { name: '暂停', exact: true }).waitFor({ timeout: 3000 })
    await page.keyboard.press('Space')
    await page.getByRole('button', { name: '播放', exact: true }).waitFor({ timeout: 3000 })
  })

  await test('applying replaces only the selected clip and records one undoable edit', async () => {
    await page.getByRole('button', { name: '应用修改', exact: true }).click()
    await page.waitForFunction(() => window.__closed !== null, null, { timeout: 8000 })
    const result = await page.evaluate(() => ({
      closed: window.__closed,
      project: window.__project,
      updates: window.__updateNotes,
    }))
    assert.equal(result.closed.applied, true)
    assert.equal(result.closed.materialId, 'mat_new')
    assert.equal(result.project.tracks[0].items[0].material, 'mat_new', 'the selected clip now points at the new take')
    assert.equal(result.project.tracks[0].items.length, 1, 'no extra clip was created')
    assert.equal(result.project.tracks[1].items[0].material, 'mat_piano', 'the piano track is untouched')
    assert.ok(result.updates.some((note) => /只替换/.test(note)))
  })

  await test('drafts were autosaved before apply and the overlay reported no errors', async () => {
    assert.ok(requests.some((entry) => entry.method === 'POST' && entry.suffix === '/clipbay/score/draft'), 'draft autosave ran')
    assert.ok(requests.some((entry) => entry.method === 'POST' && entry.suffix === '/clipbay/score/apply'))
    assert.equal(errors.length, 0, errors.join('\n'))
    await page.locator('[data-roll-overlay]').screenshot({ path: join(root, 'test', 'out', 'roll-applied.png') })
  })

  await test('light theme keeps every label readable on its own background', async () => {
    const light = await browser.newPage({ viewport: { width: 1550, height: 805 } })
    light.setDefaultTimeout(8000)
    const lightErrors = []
    light.on('pageerror', (error) => lightErrors.push(error.message))
    await light.route('**/api/dsh-any-audio/**', handleApi)
    await light.setContent('<!doctype html><base href="http://roll.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#ffffff;color:#1a1a1a} #root{position:relative;width:100%;height:675px;background:#ffffff;color:#1a1a1a;overflow:hidden}</style><div id="root"></div>')
    await mountRoll(light)
    await light.getByText('3 个音').waitFor({ timeout: 5000 })
    const colors = await light.evaluate(() => {
      const overlay = document.querySelector('[data-roll-overlay]')
      const input = document.querySelector('input[placeholder^="歌词"]')
      const button = [...document.querySelectorAll('button')].find((entry) => entry.textContent.trim() === '撤销')
      const hint = [...document.querySelectorAll('p')].find((entry) => entry.textContent.includes('空格播放'))
      const style = (node) => (node ? getComputedStyle(node) : null)
      return {
        bg: style(overlay).backgroundColor,
        fg: style(overlay).color,
        input: input ? style(input).color : null,
        button: button ? style(button).color : null,
        hint: hint ? style(hint).color : null,
      }
    })
    assert.ok(contrast(colors.fg, colors.bg) >= 4.5, `light body text ${contrast(colors.fg, colors.bg)}`)
    assert.ok(contrast(colors.button, colors.bg) >= 4.5, `light button ${contrast(colors.button, colors.bg)}`)
    assert.ok(contrast(colors.input, colors.bg) >= 4.5, `light input ${contrast(colors.input, colors.bg)}`)
    assert.ok(contrast(colors.hint, colors.bg) >= 4.5, `light hint ${contrast(colors.hint, colors.bg)}`)
    assert.equal(lightErrors.length, 0, lightErrors.join('\n'))
    await light.locator('[data-roll-overlay]').screenshot({ path: join(root, 'test', 'out', 'roll-light.png') })
    await light.close()
  })

  await test('low notes keep their keys above the bottom of the grid', async () => {
    const lowScore = {
      ...score,
      notes: [
        { id: 'n1', start: 1.0, dur: 1.0, midi: 53, lyric: '低' },
        { id: 'n2', start: 2.5, dur: 1.0, midi: 57, lyric: '音' },
      ],
    }
    const low = await browser.newPage({ viewport: { width: 1550, height: 805 } })
    low.setDefaultTimeout(8000)
    await low.route('**/api/dsh-any-audio/**', async (route) => {
      const url = new URL(route.request().url())
      if (url.pathname.endsWith('/clipbay/score') && route.request().method() === 'GET') {
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(lowScore) })
      }
      return handleApi(route)
    })
    await low.setContent('<!doctype html><base href="http://roll.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2} #root{position:relative;width:100%;height:675px;background:#15181e;color:#ecedf2;overflow:hidden}</style><div id="root"></div>')
    await mountRoll(low)
    await low.getByText('2 个音').waitFor({ timeout: 5000 })
    const metrics = await low.evaluate(() => {
      const keys = [...document.querySelectorAll('[data-roll-key]')]
      const key = document.querySelector('[data-roll-key="53"]')
      const canvas = document.querySelector('[data-roll-canvas]')
      const canvasBox = canvas.getBoundingClientRect()
      return {
        hasLowKey: Boolean(key),
        lowestKeyBottom: keys.length ? keys[keys.length - 1].getBoundingClientRect().bottom : 0,
        keys: keys.length,
        canvasBottom: canvasBox.bottom,
        canvasHeight: canvasBox.height,
        attrHeight: canvas.height,
      }
    })
    assert.equal(metrics.hasLowKey, true, 'F3 has a key even though it is near the bottom')
    assert.ok(metrics.keys >= 15)
    assert.ok(metrics.lowestKeyBottom >= metrics.canvasBottom - 8 && metrics.lowestKeyBottom <= metrics.canvasBottom + 1,
      `the lowest key reaches the grid bottom (${metrics.lowestKeyBottom} vs ${metrics.canvasBottom})`)
    assert.ok(Math.abs(metrics.attrHeight - metrics.canvasHeight * (await low.evaluate(() => devicePixelRatio))) <= 1)
    await low.locator('[data-roll-overlay]').screenshot({ path: join(root, 'test', 'out', 'roll-low.png') })
    await low.close()
  })

  await test('a short panel still shows every key and keeps them aligned', async () => {
    const compact = await browser.newPage({ viewport: { width: 1200, height: 640 } })
    compact.setDefaultTimeout(8000)
    await compact.route('**/api/dsh-any-audio/**', handleApi)
    await compact.setContent('<!doctype html><base href="http://roll.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2} #root{position:relative;width:100%;height:460px;background:#15181e;color:#ecedf2;overflow:hidden}</style><div id="root"></div>')
    await mountRoll(compact)
    await compact.getByText('3 个音').waitFor({ timeout: 5000 })
    const metrics = await compact.evaluate(() => {
      const keys = [...document.querySelectorAll('[data-roll-key]')]
      const canvas = document.querySelector('[data-roll-canvas]')
      const canvasBox = canvas.getBoundingClientRect()
      const keyBox = keys[0].parentElement.getBoundingClientRect()
      return {
        keys: keys.length,
        keyHeight: keyBox.height,
        canvasHeight: canvasBox.height,
        canvasBottom: canvasBox.bottom,
        lastKeyBottom: keys[keys.length - 1].getBoundingClientRect().bottom,
      }
    })
    assert.equal(metrics.keys, 15)
    assert.ok(Math.abs(metrics.keyHeight - metrics.canvasHeight) <= 1, 'keys and grid share the short height')
    assert.ok(metrics.lastKeyBottom >= metrics.canvasBottom - 8 && metrics.lastKeyBottom <= metrics.canvasBottom + 1)
    await compact.locator('[data-roll-overlay]').screenshot({ path: join(root, 'test', 'out', 'roll-compact.png') })
    await compact.close()
  })

  await test('English mode shows English labels, not Chinese fallbacks', async () => {
    const english = await browser.newPage({ viewport: { width: 1550, height: 805 } })
    english.setDefaultTimeout(8000)
    const englishErrors = []
    english.on('pageerror', (error) => englishErrors.push(error.message))
    await english.route('**/api/dsh-any-audio/**', handleApi)
    await english.setContent('<!doctype html><base href="http://roll.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2} #root{position:relative;width:100%;height:675px;background:#15181e;color:#ecedf2;overflow:hidden}</style><div id="root"></div>')
    await mountRoll(english, defaultFixture, "window.__ROLL_LANG = 'en'")
    await english.getByText('3 notes').waitFor({ timeout: 5000 })
    for (const label of ['Current take', 'Piano', 'Modified take', 'Apply changes', 'Undo', 'Redo', 'Add to chat']) {
      assert.ok(await english.getByRole('button', { name: label, exact: true }).count(), `missing English button: ${label}`)
    }
    assert.ok(await english.getByText('With accompaniment', { exact: true }).count(), 'missing English accompaniment label')
    assert.equal(await english.getByText('当前演唱').count(), 0, 'no Chinese mode label is left behind')
    assert.equal(englishErrors.length, 0, englishErrors.join('\n'))
    await english.locator('[data-roll-overlay]').screenshot({ path: join(root, 'test', 'out', 'roll-en.png') })
    await english.close()
  })

  await test('recovering an old take needs a click and shows an estimated score', async () => {
    const legacy = {
      ...score,
      editable: false,
      origin: 'legacy',
      reasonCode: 'legacy-no-score',
      reason: '旧演唱素材只保存了歌词和渲染设备。',
      notes: [],
      phrases: [],
      estimated: false,
      legacy: { text: '明月几时有', device: 'cpu' },
      capabilities: { importScore: true, recognize: true, recognizeHint: '从人声恢复成估算谱' },
    }
    const recovered = {
      ...score,
      editable: true,
      origin: 'score',
      estimated: true,
      source: 'ears',
      notes: [
        { id: 'n1', start: 1.0, dur: 0.5, midi: 61, lyric: '明' },
        { id: 'n2', start: 1.5, dur: 0.5, midi: 63, lyric: '月' },
      ],
      phrases: [],
      capabilities: { importScore: true, recognize: false, recognizeHint: '' },
    }
    let recoveredFlag = false
    let recoveryPosts = 0
    const recovery = await browser.newPage({ viewport: { width: 1550, height: 805 } })
    recovery.setDefaultTimeout(8000)
    await recovery.route('**/api/dsh-any-audio/**', async (route) => {
      const url = new URL(route.request().url())
      const suffix = url.pathname.replace('/api/dsh-any-audio', '')
      if (suffix === '/clipbay/score' && route.request().method() === 'GET') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(recoveredFlag ? recovered : legacy),
        })
      }
      if (suffix === '/clipbay/score/recognize' && route.request().method() === 'POST') {
        recoveryPosts++
        recoveredFlag = true
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ ...recovered, recovery: { notes: 2, phrases: 1, missing: 0, flags: 0, estimated: true } }),
        })
      }
      return handleApi(route)
    })
    await recovery.setContent('<!doctype html><base href="http://roll.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2} #root{position:relative;width:100%;height:675px;background:#15181e;color:#ecedf2;overflow:hidden}</style><div id="root"></div>')
    await mountRoll(recovery)
    await recovery.getByText('这段演唱没有可编辑的谱').waitFor({ timeout: 5000 })
    assert.equal(recoveryPosts, 0, 'opening the old take never runs Ears')
    const recoverButton = recovery.getByRole('button', { name: '恢复可编辑谱（估算）', exact: true })
    await recoverButton.waitFor({ timeout: 3000 })
    await recovery.screenshot({ path: join(root, 'test', 'out', 'roll-recover-before.png') })
    await recoverButton.click()
    await recovery.getByText('2 个音', { exact: true }).waitFor({ timeout: 8000 })
    if (process.env.DEBUG_ROLL) console.log(await recovery.locator('body').innerText())
    await recovery.getByText('估算谱', { exact: true }).waitFor({ timeout: 3000 })
    assert.equal(recoveryPosts, 1)
    assert.equal(await recovery.getByRole('button', { name: '应用修改', exact: true }).count(), 1)
    await recovery.locator('[data-roll-overlay]').screenshot({ path: join(root, 'test', 'out', 'roll-recover-after.png') })
    await recovery.close()
  })

  await test('a four-minute song opens with readable lyrics; zoom, fit, wheel and scroll stay aligned', async () => {
    // Neutral syllables, not a real song's words: the fixture exists to make the
    // canvas paint lyrics, and no song's transcription belongs in a test.
    const lyricCycle = ['啊', '哦', '呃', '咿', '呜', '呀', '哎', '哟']
    const longNotes = []
    let at = 3
    for (let index = 0; index < 420; index++) {
      longNotes.push({
        id: `n${index + 1}`,
        start: Number(at.toFixed(3)),
        dur: 0.4,
        midi: 57 + ((index * 5) % 14),
        lyric: lyricCycle[index % lyricCycle.length],
      })
      at += 0.52
    }
    const longScore = {
      ...score, materialId: 'mat_long', durationSec: 240, notes: longNotes, phrases: [], legacy: null,
    }
    const longProject = {
      ...project,
      durationSec: 240,
      tracks: [
        {
          id: 'trk_sing', name: '主唱', category: 'tts', muted: false, solo: false,
          items: [{
            id: 'itm_1', material: 'mat_long', startSec: 0, inSec: 0, outSec: 240,
            gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '长曲', fx: [],
          }],
        },
        {
          id: 'trk_band', name: '伴奏', category: 'music', muted: false, solo: false,
          items: [{
            id: 'itm_2', material: 'mat_pad', startSec: 0, inSec: 0, outSec: 240,
            gainDb: -6, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '伴奏', fx: [],
          }],
        },
      ],
    }
    const longMaterials = [
      { id: 'mat_long', file: 'materials/mat_long.wav', durationSec: 240, sampleRate: 48000, channels: 2, kind: 'sing', source: { kind: 'generated', score: 'sources/mat_long.score.json' }, peakDb: -1, rmsDb: -18 },
      { id: 'mat_pad', file: 'materials/mat_pad.wav', durationSec: 8, sampleRate: 48000, channels: 2, kind: 'music', source: { kind: 'generated' }, peakDb: -12, rmsDb: -24 },
    ]
    const longPeaks = {
      bucketsPerSecond: 50,
      min: Array.from({ length: 12000 }, (_, index) => -Math.abs(Math.sin(index / 3)) * 0.7),
      max: Array.from({ length: 12000 }, (_, index) => Math.abs(Math.sin(index / 3)) * 0.7),
    }
    const fixture = {
      project: longProject, materials: longMaterials,
      trackId: 'trk_sing', trackName: '主唱', item: longProject.tracks[0].items[0],
    }
    const longPage = await browser.newPage({ viewport: { width: 1550, height: 805 } })
    longPage.setDefaultTimeout(10000)
    const longErrors = []
    longPage.on('pageerror', (error) => longErrors.push(error.message))
    longPage.on('console', (message) => { if (message.type() === 'error') longErrors.push(message.text()) })
    await longPage.route('**/api/dsh-any-audio/**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const suffix = url.pathname.replace('/api/dsh-any-audio', '')
      const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
      if (suffix === '/clipbay/score' && request.method() === 'GET') return json(longScore)
      if (suffix === '/clipbay/score/draft') {
        return request.method() === 'GET' ? json({ ok: true, drafts: {} }) : json({ ok: true })
      }
      if (suffix === '/clipbay/peaks') return json(longPeaks)
      if (suffix === '/clipbay/media') return route.fulfill({ status: 200, contentType: 'audio/wav', body: mediaBytes })
      if (suffix === '/clipbay/score/render') {
        const body = request.postDataJSON()
        return json({
          ok: true, unchanged: false, previewId: 'pv_long',
          url: '/api/dsh-any-audio/clipbay/score/preview?root=C%3A%5CWorkspace&project=prj_probe&preview=pv_long',
          durationSec: 240, changedPhrases: [{ startSec: 6, endSec: 7 }], digest: 'probe',
          notes: body.notes, voicebank: 'Qixuan', device: 'cpu',
        })
      }
      if (suffix === '/clipbay/score/preview') {
        return route.fulfill({ status: 200, contentType: 'audio/wav', body: previewBytes })
      }
      return json({ ok: true })
    })
    await longPage.setContent('<!doctype html><base href="http://roll.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2} #root{position:relative;width:100%;height:675px;background:#15181e;color:#ecedf2;overflow:hidden}</style><div id="root"></div>')
    // Record every text the canvases actually paint: that is the honest test of
    // "the lyrics are readable", not the layout numbers alone.
    const textProbe = "window.__drawnTexts=[];(function(){const original=CanvasRenderingContext2D.prototype.fillText;CanvasRenderingContext2D.prototype.fillText=function(text,x,y){window.__drawnTexts.push({text:String(text),x:x,y:y,font:this.font});return original.call(this,text,x,y)}})();window.__wheel=null;window.addEventListener('wheel',function(event){var canvas=document.querySelector('[data-roll-canvas]');if(!canvas)return;var rect=canvas.getBoundingClientRect();window.__wheel={x:event.clientX-rect.left,width:rect.width}},true);"
    await mountRoll(longPage, fixture, textProbe)
    await longPage.getByText('420 个音').waitFor({ timeout: 8000 })
    await longPage.waitForTimeout(300)

    const opened = await readView(longPage)
    assert.equal(opened.durationSec, 240)
    assert.ok(Math.abs(opened.spanSec - 15) < 0.05, `default window is 15s, got ${opened.spanSec}`)
    assert.equal(opened.fromSec, 0, 'the first note is early, so the window starts at the playhead')
    assert.ok(opened.pxPerSec * 0.4 >= 13, `a median 0.4s note is wide enough for a lyric (${opened.pxPerSec * 0.4}px)`)

    // ＋ zooms in around the playhead (which is at 0, outside the window, so the
    // window centre is the anchor — it must not jump to the start).
    await longPage.evaluate(() => { window.__drawnTexts = [] })
    await longPage.getByRole('button', { name: '放大', exact: true }).click()
    await longPage.waitForTimeout(150)
    const zoomed = await readView(longPage)
    assert.ok(Math.abs(zoomed.spanSec - 15 / 1.5) < 0.1, `zoom-in shrinks the window (${zoomed.spanSec})`)
    assert.ok(zoomed.pxPerSec > opened.pxPerSec + 5)
    // Only the draws made after the reset count: earlier renders used other
    // widths, and their coordinates are no longer on this screen.
    const lyricTexts = await longPage.evaluate(() => window.__drawnTexts.filter((entry) => /[\u4e00-\u9fff]/.test(entry.text)))
    assert.ok(lyricTexts.length >= 6, `the zoomed view actually paints lyrics (${lyricTexts.length})`)
    for (const entry of lyricTexts) {
      const size = Number((entry.font.match(/(\d+(?:\.\d+)?)px/) || [])[1] || 0)
      assert.ok(size >= 10, `lyric font is at least 10px (${entry.font})`)
    }
    await longPage.getByRole('button', { name: '缩小', exact: true }).click()
    await longPage.waitForTimeout(200)
    await longPage.locator('[data-roll-overlay]').screenshot({ path: join(root, 'test', 'out', 'roll-long-lyrics.png') })

    // 适应 puts the whole song on one screen.
    await longPage.getByRole('button', { name: '适应', exact: true }).click()
    await longPage.waitForTimeout(150)
    const fitted = await readView(longPage)
    assert.equal(Math.round(fitted.spanSec), 240)
    assert.equal(await longPage.locator('[data-roll-span]').count(), 0, 'no visible seconds readout')

    // 放大一次，让窗口短于全曲，才好看出普通滚轮的平移。
    await longPage.getByRole('button', { name: '放大', exact: true }).click()
    await longPage.waitForTimeout(150)

    // 普通滚轮：横向前后滚动，窗口长度不变。
    const gridBox = await longPage.locator('[data-roll-canvas]').boundingBox()
    await longPage.mouse.move(gridBox.x + gridBox.width * 0.25, gridBox.y + 30)
    const beforePan = await readView(longPage)
    await longPage.mouse.wheel(0, 400)
    await longPage.waitForTimeout(200)
    const afterPan = await readView(longPage)
    assert.ok(Math.abs(afterPan.spanSec - beforePan.spanSec) < 0.05,
      `plain wheel must not zoom (${beforePan.spanSec} → ${afterPan.spanSec})`)
    assert.ok(afterPan.fromSec > beforePan.fromSec + 0.5,
      `plain wheel scrolls forward (${beforePan.fromSec} → ${afterPan.fromSec})`)

    // Shift+滚轮：围着鼠标下的时间点缩放，那一秒停在指针下。
    await longPage.getByRole('button', { name: '适应', exact: true }).click()
    await longPage.getByRole('button', { name: '放大', exact: true }).click()
    await longPage.waitForTimeout(200)
    await longPage.mouse.move(gridBox.x + gridBox.width * 0.25, gridBox.y + 30)
    await longPage.evaluate(() => { window.__wheel = null })
    const beforeWheel = await readView(longPage)
    await longPage.keyboard.down('Shift')
    await longPage.mouse.wheel(0, -600)
    await longPage.keyboard.up('Shift')
    await longPage.waitForTimeout(200)
    const afterWheel = await readView(longPage)
    const wheel = await longPage.evaluate(() => window.__wheel)
    assert.ok(afterWheel.spanSec < beforeWheel.spanSec - 20, `shift+wheel up zooms in (${afterWheel.spanSec})`)
    // Use the exact x the product received, not the requested 25%: the browser
    // may round a pointer coordinate, and that is not a zoom error.
    const fraction = wheel.x / wheel.width
    const anchorBefore = beforeWheel.fromSec + beforeWheel.spanSec * fraction
    const anchorAfter = afterWheel.fromSec + afterWheel.spanSec * fraction
    const zoomError = Math.abs(anchorAfter - anchorBefore)
    assert.ok(afterWheel.fromSec > 1 && afterWheel.fromSec + afterWheel.spanSec < beforeWheel.durationSec - 1,
      'the zoomed window is not clamped at either edge')
    assert.ok(zoomError < 0.02, `the anchored second stays under the mouse (${zoomError.toFixed(5)}s)`)

    // The ruler seeks, and the three canvases put that playhead at the same x.
    await longPage.getByRole('button', { name: '适应', exact: true }).click()
    await longPage.waitForTimeout(150)
    const ruler = longPage.locator('[data-roll-ruler]')
    const rulerBox = await ruler.boundingBox()
    await longPage.mouse.click(rulerBox.x + rulerBox.width * 0.4, rulerBox.y + rulerBox.height / 2)
    await longPage.waitForTimeout(250)
    const seekView = await readView(longPage)
    const expectedSec = seekView.fromSec + seekView.spanSec * 0.4
    assert.ok(Math.abs(await readClock(longPage) - expectedSec) < 0.25, 'the clock follows the ruler click')
    const samples = await Promise.all([
      playheadX(longPage, '[data-roll-canvas]'),
      playheadX(longPage, '[data-roll-wave]'),
      playheadX(longPage, '[data-roll-ruler]'),
    ])
    for (const sample of samples) {
      assert.ok(sample, 'the playhead is painted on every canvas')
      assert.ok(Math.abs(sample.x - samples[0].x) <= 1, `ruler, waveform and grid agree within 1px (${samples.map((item) => item.x).join(', ')})`)
      assert.ok(Math.abs(sample.x - sample.width * 0.4) <= 2, 'the playhead sits where the click happened')
    }

    // A waveform click seeks and never adds; a grid blank click seeks too, and
    // only a double click adds exactly one note.
    const waveBox = await longPage.locator('[data-roll-wave]').boundingBox()
    await longPage.mouse.click(waveBox.x + waveBox.width * 0.3, waveBox.y + waveBox.height / 2)
    await longPage.waitForTimeout(200)
    const waveView = await readView(longPage)
    assert.ok(Math.abs(await readClock(longPage) - (waveView.fromSec + waveView.spanSec * 0.3)) < 0.25)
    assert.equal(await longPage.getByText('420 个音').count(), 1, 'a single waveform click does not add a note')
    await longPage.mouse.dblclick(waveBox.x + waveBox.width * 0.6, waveBox.y + waveBox.height / 2)
    await longPage.waitForTimeout(250)
    assert.equal(await longPage.getByText('420 个音').count(), 1, 'a waveform double click never adds a note')

    // 1.2s is before the first note at 3s, so this blank click is unambiguous.
    const blankX = gridBox.x + gridBox.width * 0.005
    const blankY = gridBox.y + gridBox.height * 0.5
    await longPage.mouse.click(blankX, blankY)
    await longPage.waitForTimeout(200)
    const blankView = await readView(longPage)
    assert.ok(Math.abs(await readClock(longPage) - (blankView.fromSec + blankView.spanSec * 0.005)) < 0.25, 'a blank grid click seeks')
    assert.equal(await longPage.getByText('420 个音').count(), 1, 'a single blank click does not add a note')
    await longPage.mouse.dblclick(blankX, blankY)
    await longPage.getByText('421 个音').waitFor({ timeout: 3000 })
    await longPage.getByRole('button', { name: '撤销', exact: true }).click()
    await longPage.getByText('420 个音').waitFor({ timeout: 3000 })

    // Scrolling: zoom in to a 160s window (the thumb is then two thirds wide),
    // jump with the track, then drag the thumb. The window must move and stay
    // inside the song.
    await longPage.getByRole('button', { name: '放大', exact: true }).click()
    await longPage.waitForTimeout(150)
    const scrollBox = await longPage.locator('[data-roll-scrollbar]').boundingBox()
    await longPage.mouse.click(scrollBox.x + scrollBox.width * 0.8, scrollBox.y + scrollBox.height / 2)
    await longPage.waitForTimeout(150)
    const jumped = await readView(longPage)
    assert.ok(jumped.fromSec > 50 && jumped.fromSec + jumped.spanSec <= 240 + 1e-6, `the track jumps the window (${jumped.fromSec})`)
    const thumbBox = await longPage.locator('[data-roll-thumb]').boundingBox()
    const beforeDrag = await readView(longPage)
    await longPage.mouse.move(thumbBox.x + thumbBox.width / 2, thumbBox.y + thumbBox.height / 2)
    await longPage.mouse.down()
    await longPage.mouse.move(thumbBox.x + thumbBox.width / 2 - 60, thumbBox.y + thumbBox.height / 2, { steps: 5 })
    await longPage.mouse.up()
    await longPage.waitForTimeout(150)
    const afterDrag = await readView(longPage)
    assert.ok(afterDrag.fromSec < beforeDrag.fromSec - 1, `dragging the thumb scrolls (${beforeDrag.fromSec} -> ${afterDrag.fromSec})`)
    await longPage.locator('[data-roll-overlay]').screenshot({ path: join(root, 'test', 'out', 'roll-long-scrolled.png') })

    assert.equal(longErrors.length, 0, longErrors.join('\n'))
    await longPage.close()
  })

  await test('the three audition modes share one transport; the accompaniment is measured on the real audio graph', async () => {
    const tone = (seconds, frequency) => {
      const frames = Math.round(seconds * 48000)
      const channel = new Float32Array(frames)
      for (let index = 0; index < frames; index++) {
        channel[index] = 0.16 * Math.sin((2 * Math.PI * frequency * index) / 48000)
      }
      return Buffer.from(encodeWav({ sampleRate: 48000, channels: [channel, channel], bitDepth: 16 }))
    }
    const voiceBytes = tone(8, 220)
    const padBytes = tone(8, 440)
    const modifiedBytes = tone(8, 330)
    // The same shape as the long-song page: four minutes, hundreds of notes,
    // two tracks. The first two notes are what each mode is measured on; the
    // rest keep the score realistic (and force the default 15s window).
    const audioNotes = [
      { id: 'n1', start: 0, dur: 5, midi: 60, lyric: '啦' },
      { id: 'n2', start: 6, dur: 1, midi: 62, lyric: '哦' },
    ]
    let fillerAt = 60
    for (let index = 0; index < 418; index++) {
      audioNotes.push({
        id: `n${index + 3}`,
        start: Number(fillerAt.toFixed(2)),
        dur: 0.35,
        midi: 57 + ((index * 3) % 14),
        lyric: '啦',
      })
      fillerAt += 0.43
    }
    const audioScore = {
      ...score,
      materialId: 'mat_voice',
      durationSec: 240,
      notes: audioNotes,
      phrases: [],
      legacy: null,
    }
    const audioProject = {
      ...project,
      durationSec: 240,
      tracks: [
        {
          id: 'trk_sing', name: '主唱', category: 'tts', muted: false, solo: false,
          items: [{
            id: 'itm_1', material: 'mat_voice', startSec: 0, inSec: 0, outSec: 240,
            gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '主唱', fx: [],
          }],
        },
        {
          id: 'trk_band', name: '伴奏', category: 'music', muted: false, solo: false,
          items: [{
            id: 'itm_2', material: 'mat_pad', startSec: 0, inSec: 0, outSec: 240,
            gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '伴奏', fx: [],
          }],
        },
      ],
    }
    const audioMaterials = [
      { id: 'mat_voice', file: 'materials/mat_voice.wav', durationSec: 8, sampleRate: 48000, channels: 2, kind: 'sing', source: { kind: 'generated', score: 'sources/mat_voice.score.json' }, peakDb: -1, rmsDb: -18 },
      { id: 'mat_pad', file: 'materials/mat_pad.wav', durationSec: 8, sampleRate: 48000, channels: 2, kind: 'music', source: { kind: 'generated' }, peakDb: -12, rmsDb: -24 },
    ]
    const audioPeaks = {
      bucketsPerSecond: 50,
      min: Array.from({ length: 12000 }, (_, index) => -Math.abs(Math.sin(index / 3)) * 0.6),
      max: Array.from({ length: 12000 }, (_, index) => Math.abs(Math.sin(index / 3)) * 0.6),
    }
    const fixture = {
      project: audioProject, materials: audioMaterials,
      trackId: 'trk_sing', trackName: '主唱', item: audioProject.tracks[0].items[0],
    }
    const audioPage = await browser.newPage({ viewport: { width: 1550, height: 805 } })
    audioPage.setDefaultTimeout(15000)
    const audioErrors = []
    audioPage.on('pageerror', (error) => audioErrors.push(error.message))
    audioPage.on('console', (message) => { if (message.type() === 'error') audioErrors.push(message.text()) })
    await audioPage.route('**/api/dsh-any-audio/**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const suffix = url.pathname.replace('/api/dsh-any-audio', '')
      const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
      if (suffix === '/clipbay/score' && request.method() === 'GET') return json(audioScore)
      if (suffix === '/clipbay/score/draft') {
        return request.method() === 'GET' ? json({ ok: true, drafts: {} }) : json({ ok: true })
      }
      if (suffix === '/clipbay/peaks') return json(audioPeaks)
      if (suffix === '/clipbay/media') {
        const id = url.searchParams.get('id')
        return route.fulfill({ status: 200, contentType: 'audio/wav', body: id === 'mat_pad' ? padBytes : voiceBytes })
      }
      if (suffix === '/clipbay/score/render') {
        const body = request.postDataJSON()
        return json({
          ok: true, unchanged: false, previewId: 'pv_audio',
          url: '/api/dsh-any-audio/clipbay/score/preview?root=C%3A%5CWorkspace&project=prj_probe&preview=pv_audio',
          durationSec: 8, changedPhrases: [{ startSec: 0, endSec: 6 }], digest: 'probe',
          notes: body.notes, voicebank: 'Qixuan', device: 'cpu',
        })
      }
      if (suffix === '/clipbay/score/preview') {
        return route.fulfill({ status: 200, contentType: 'audio/wav', body: modifiedBytes })
      }
      return json({ ok: true })
    })
    await audioPage.setContent('<!doctype html><base href="http://roll.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2} #root{position:relative;width:100%;height:675px;background:#15181e;color:#ecedf2;overflow:hidden}</style><div id="root"></div>')
    await mountRoll(audioPage, fixture, AUDIO_TAP_SCRIPT)
    await audioPage.getByText('420 个音').waitFor({ timeout: 8000 })

    const measure = () => audioPage.evaluate(() => {
      const wanted = { take: 220, piano: 261.63, modified: 330, accompaniment: 440 }
      const result = {}
      let rms = 0
      const contexts = window.__tap?.contexts ?? []
      for (const context of contexts) {
        const analyser = context.__tapAnalyser
        if (!analyser) continue
        const frequency = new Float32Array(analyser.frequencyBinCount)
        analyser.getFloatFrequencyData(frequency)
        const time = new Float32Array(analyser.fftSize)
        analyser.getFloatTimeDomainData(time)
        let sum = 0
        for (const value of time) sum += value * value
        rms = Math.max(rms, Math.sqrt(sum / time.length))
        const binHz = context.sampleRate / analyser.fftSize
        for (const [name, hz] of Object.entries(wanted)) {
          const centre = hz / binHz
          let best = -Infinity
          for (let bin = Math.floor(centre) - 2; bin <= Math.ceil(centre) + 2; bin++) {
            if (bin < 0 || bin >= frequency.length) continue
            if (frequency[bin] > best) best = frequency[bin]
          }
          result[name] = Math.max(result[name] ?? -Infinity, best)
        }
        const bins = []
        for (let bin = 10; bin < Math.min(frequency.length, 220); bin++) {
          bins.push({ hz: Math.round(bin * binHz), db: frequency[bin] })
        }
        bins.sort((a, b) => b.db - a.db)
        result.top = (result.top ?? []).concat(bins.slice(0, 6)).sort((a, b) => b.db - a.db).slice(0, 6)
      }
      result.rmsDb = 20 * Math.log10(Math.max(rms, 1e-9))
      result.contexts = contexts.length
      return result
    })
    const stop = () => audioPage.getByRole('button', { name: '停止', exact: true }).click()
    const start = () => audioPage.getByRole('button', { name: '播放', exact: true }).click()
    const transportTo = async (label) => {
      await stop()
      await start()
      await audioPage.waitForTimeout(700)
      const data = await measure()
      measurements[label] = data
      console.log(`     ${label.padEnd(18)} take ${data.take.toFixed(1)}  piano ${data.piano.toFixed(1)}  modified ${data.modified.toFixed(1)}  accomp ${data.accompaniment.toFixed(1)}  rms ${data.rmsDb.toFixed(1)}`)
      return data
    }
    const checkbox = audioPage.locator('input[type="checkbox"]')
    const toggleAccompaniment = async (on) => {
      if ((await checkbox.isChecked()) !== on) await checkbox.click()
      const state = await audioPage.locator('[data-roll-overlay]').getAttribute('data-roll-accompaniment')
      assert.equal(state, on ? 'on' : 'off', 'the checkbox state is reported by the overlay')
    }
    const measurements = {}
    const setMode = async (mode, name) => {
      await audioPage.getByRole('button', { name, exact: true }).click()
      assert.equal(await audioPage.locator('[data-roll-overlay]').getAttribute('data-roll-mode'), String(mode))
    }

    // 1. Current take, with the accompaniment: the 220Hz take and the 440Hz pad.
    assert.equal(await checkbox.isChecked(), true, 'accompaniment starts on')
    const currentOn = await transportTo('mode0-acc-on')
    // 2. Current take, accompaniment off: really solo the take; it must not
    // vanish (the earlier build returned an empty project and played nothing).
    await toggleAccompaniment(false)
    const currentOff = await transportTo('mode0-acc-off')
    assert.ok(currentOn.take > -60 && currentOn.accompaniment > -60, 'both the take and the pad are audible with accompaniment')
    assert.ok(currentOff.take > -60, 'the take stays audible when the accompaniment is off')
    assert.ok(currentOff.accompaniment < -70, `440Hz accompaniment is gone when off (${currentOff.accompaniment.toFixed(1)}dB)`)
    assert.ok(currentOn.accompaniment - currentOff.accompaniment > 20, 'the accompaniment level changes by more than 20dB')
    assert.ok(Math.abs(currentOn.take - currentOff.take) < 6, 'soloing does not change the take level')
    assert.ok(currentOn.modified < -70 && currentOff.modified < -70, 'no modified take plays in current-take mode')

    // 3. Piano mode: the note is synthesised at 261.63Hz; the saved take is not played.
    await toggleAccompaniment(true)
    await setMode(1, '钢琴')
    // Switching while the transport is running must swap the source, not layer
    // the new one on top of the old take.
    await audioPage.waitForTimeout(400)
    const switched = await measure()
    measurements['mode0-to-mode1-switch'] = switched
    assert.ok(switched.piano > -70, 'the piano is already sounding after the switch')
    assert.ok(switched.take < -75, `the saved take stopped when the mode switched (${switched.take.toFixed(1)}dB)`)
    const pianoOn = await transportTo('mode1-acc-on')
    assert.ok(pianoOn.piano > -60, 'piano mode sounds the note')
    assert.ok(pianoOn.take < -70, `the saved take is not layered under the piano (${pianoOn.take.toFixed(1)}dB)`)
    assert.ok(pianoOn.accompaniment > -60, 'the pad follows the accompaniment switch')
    await toggleAccompaniment(false)
    const pianoOff = await transportTo('mode1-acc-off')
    assert.ok(pianoOff.piano > -60, 'piano still sounds with the accompaniment off')
    assert.ok(pianoOff.accompaniment < -70)
    assert.ok(pianoOff.take < -70)
    assert.ok(pianoOn.accompaniment - pianoOff.accompaniment > 20)

    // 4. Modified take: make one edit, let the preview render, then measure the
    // 330Hz re-sung take instead of the saved 220Hz one.
    await toggleAccompaniment(true)
    await stop()
    await audioPage.locator('input[data-roll-lyric]').first().fill('啦啊')
    await audioPage.locator('input[data-roll-lyric]').first().press('Enter')
    await setMode(2, '修改后演唱')
    await audioPage.getByText('试听已就绪 · 未应用').waitFor({ timeout: 15000 })
    const modifiedOn = await transportTo('mode2-acc-on')
    assert.ok(modifiedOn.modified > -60, 'the modified take is audible')
    assert.ok(modifiedOn.take < -70, `the saved take is replaced, not layered (${modifiedOn.take.toFixed(1)}dB)`)
    assert.ok(modifiedOn.accompaniment > -60, 'the pad follows the accompaniment switch')
    await toggleAccompaniment(false)
    const modifiedOff = await transportTo('mode2-acc-off')
    assert.ok(modifiedOff.modified > -60)
    assert.ok(modifiedOff.accompaniment < -70)
    assert.ok(modifiedOff.take < -70)
    assert.ok(modifiedOn.accompaniment - modifiedOff.accompaniment > 20)

    // 5. Pause is silence: one transport, nothing keeps ringing.
    await audioPage.getByRole('button', { name: '暂停', exact: true }).click()
    await audioPage.waitForTimeout(500)
    const paused = await measure()
    assert.ok(paused.rmsDb < -70, `pause really stops the sound (${paused.rmsDb.toFixed(1)}dB)`)
    assert.ok(paused.take < -70 && paused.accompaniment < -70 && paused.modified < -70)

    await audioPage.locator('[data-roll-overlay]').screenshot({ path: join(root, 'test', 'out', 'roll-audio-modes.png') })
    await writeFile(join(root, 'test', 'out', 'roll-audio.json'), JSON.stringify(measurements, null, 2))
    assert.equal(audioErrors.length, 0, audioErrors.join('\n'))

    // 6. Leaving the editor stops the sound too: no engine keeps running behind
    // the clip bay after 返回.
    await audioPage.getByRole('button', { name: '← 返回', exact: true }).click()
    await audioPage.waitForTimeout(600)
    const exited = await measure()
    measurements['after-exit'] = exited
    assert.ok(exited.rmsDb < -70, `leaving the editor silences the roll (${exited.rmsDb.toFixed(1)}dB)`)
    await writeFile(join(root, 'test', 'out', 'roll-audio.json'), JSON.stringify(measurements, null, 2))
    await audioPage.close()
  })
  await test('marquee selects notes, group moves in time and pitch, delete and undo are single steps', async () => {
    const fiveNotes = [
      { id: 'n1', start: 0.6, dur: 0.45, midi: 60, lyric: '一' },
      { id: 'n2', start: 1.5, dur: 0.55, midi: 64, lyric: '二' },
      { id: 'n3', start: 2.6, dur: 0.5, midi: 67, lyric: '三' },
      { id: 'n4', start: 5.1, dur: 0.4, midi: 62, lyric: '四' },
      { id: 'n5', start: 6.4, dur: 0.5, midi: 69, lyric: '五' },
    ]
    const groupScore = { ...score, notes: fiveNotes }
    const groupPage = await browser.newPage({ viewport: { width: 1200, height: 700 } })
    groupPage.setDefaultTimeout(8000)
    const groupErrors = []
    const renderRequests = []
    groupPage.on('pageerror', (error) => groupErrors.push(error.message))
    await groupPage.route('**/api/dsh-any-audio/**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const suffix = url.pathname.replace('/api/dsh-any-audio', '')
      const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
      if (suffix === '/clipbay/score' && request.method() === 'GET') return json(groupScore)
      if (suffix === '/clipbay/score/draft') return request.method() === 'GET' ? json({ ok: true, drafts: {} }) : json({ ok: true })
      if (suffix === '/clipbay/peaks') return json(peaks)
      if (suffix === '/clipbay/score/render') {
        const body = request.postDataJSON()
        renderRequests.push(body.notes)
        return json({ ok: true, unchanged: false, previewId: 'pv_group', url: '/api/dsh-any-audio/clipbay/score/preview?preview=pv_group', durationSec: 9, changedPhrases: [{ startSec: 0, endSec: 9 }], notes: body.notes })
      }
      if (suffix === '/clipbay/score/preview') return route.fulfill({ status: 200, contentType: 'audio/wav', body: previewBytes })
      if (suffix === '/clipbay/media') return route.fulfill({ status: 200, contentType: 'audio/wav', body: mediaBytes })
      return json({ ok: true })
    })
    await groupPage.setContent('<!doctype html><base href="http://roll.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2} #root{position:relative;width:100%;height:675px;background:#15181e;color:#ecedf2;overflow:hidden}</style><div id="root"></div>')
    await mountRoll(groupPage)
    await groupPage.getByText('5 个音').waitFor({ timeout: 5000 })
    const canvas = groupPage.locator('[data-roll-canvas]')
    const box = await canvas.boundingBox()
    const view = await readView(groupPage)
    const row = async (midi) => {
      const key = await groupPage.locator(`[data-roll-key="${midi}"]`).boundingBox()
      return key.y + key.height / 2
    }
    const point = async (note, fraction = 0.5) => ({
      x: box.x + (note.start + note.dur * fraction - view.fromSec) * view.pxPerSec,
      y: await row(note.midi),
    })
    const drag = async (from, to, steps = 8) => {
      await groupPage.mouse.move(from.x, from.y)
      await groupPage.mouse.down()
      await groupPage.mouse.move(to.x, to.y, { steps })
      await groupPage.mouse.up()
    }
    const marquee = async (from, to) => {
      await drag(from, to, 8)
      await groupPage.waitForTimeout(80)
    }
    const readPitch = () => groupPage.locator('[data-roll-pitch]').innerText()
    const readMarks = () => groupPage.evaluate(() => {
      // Read the real canvas pixels: a selected note has a warm (orange) body.
      const c = document.querySelector('[data-roll-canvas]')
      const pixels = c.getContext('2d').getImageData(0, 0, c.width, c.height).data
      const columns = []
      for (let x = 0; x < c.width; x++) {
        let warm = 0
        for (let y = 0; y < c.height; y += 2) {
          const at = (y * c.width + x) * 4
          if (pixels[at] > 200 && pixels[at + 1] > 110 && pixels[at + 1] < 225 && pixels[at + 2] < 170) warm++
        }
        if (warm >= 4) columns.push(x)
      }
      return { columns, width: c.width }
    })

    const one = await point(fiveNotes[0], 0.5)
    const two = await point(fiveNotes[1], 0.5)
    const three = await point(fiveNotes[2], 0.5)
    const four = await point(fiveNotes[3], 0.5)
    const five = await point(fiveNotes[4], 0.5)

    await marquee({ x: one.x - 6, y: one.y + 30 }, { x: three.x + 6, y: three.y - 30 })
    await groupPage.getByText('已选 3 个音符', { exact: true }).waitFor({ timeout: 2000 })
    assert.equal(await readClock(groupPage), 10, 'marquee does not seek; the clip starts at project second 10')
    assert.equal(await groupPage.locator('[data-roll-pitch]').count(), 0, 'group selection is not shown as a single note')
    const marks = await readMarks()
    const expectedStarts = [one.x - box.x - 22, two.x - box.x - 26, three.x - box.x - 23]
    for (const at of expectedStarts) {
      assert.ok(marks.columns.some((x) => Math.abs(x - at * (marks.width / box.width)) < 8), `selected note near ${at} is painted warm`)
    }
    assert.ok(!marks.columns.some((x) => Math.abs(x - (four.x - box.x) * (marks.width / box.width)) < 12), 'unselected note is not painted warm')

    await groupPage.getByRole('button', { name: '钢琴', exact: true }).click()
    await groupPage.getByRole('button', { name: '修改后演唱', exact: true }).click()
    const rowHeight = (await groupPage.locator('[data-roll-key="60"]').boundingBox()).height
    await drag(two, { x: two.x + view.pxPerSec * 0.25, y: two.y - 2 * rowHeight }, 8)
    await groupPage.getByText('已选 3 个音符', { exact: true }).waitFor({ timeout: 2000 })
    assert.equal(renderRequests.length, 0, 'marquee alone never asks the voicebank to re-sing')
    await groupPage.waitForFunction(() => document.querySelector('[data-roll-overlay]')?.getAttribute('data-roll-preview') === 'ready', null, { timeout: 10000 })
    const moved = renderRequests.at(-1)
    assert.deepEqual(moved.map((note) => [note.id, note.midi, note.lyric]), [['n1', 62, '一'], ['n2', 66, '二'], ['n3', 69, '三'], ['n4', 62, '四'], ['n5', 69, '五']])
    for (const [index, delta] of [0.25, 0.25, 0.25, 0, 0].entries()) {
      assert.ok(Math.abs((moved[index].start - fiveNotes[index].start) - delta) < 0.002, `n${index + 1} start moves by ${delta}`)
      assert.equal(moved[index].dur, fiveNotes[index].dur)
    }
    await groupPage.locator('[data-roll-overlay]').screenshot({ path: join(root, 'test', 'out', 'roll-marquee-moved.png') })

    await groupPage.getByRole('button', { name: '撤销', exact: true }).click()
    await groupPage.waitForTimeout(150)
    assert.equal(await groupPage.getByText('与当前演唱一致', { exact: true }).count(), 1, 'one undo restores the whole moved group')
    assert.equal(await groupPage.locator('[data-roll-pitch]').count(), 0, 'group selection survives undo')
    await groupPage.getByRole('button', { name: '重做', exact: true }).click()
    await groupPage.waitForTimeout(150)
    assert.equal(await groupPage.getByText('共 3 处改动', { exact: false }).count(), 1, 'one redo restores all three moved notes')

    await groupPage.getByRole('button', { name: '撤销', exact: true }).click()
    await groupPage.waitForTimeout(150)
    await marquee({ x: one.x - 6, y: one.y + 30 }, { x: three.x + 6, y: three.y - 30 })
    await groupPage.getByText('已选 3 个音符', { exact: true }).waitFor({ timeout: 2000 })
    await groupPage.getByRole('button', { name: '删除', exact: true }).click()
    await groupPage.getByText('2 个音').waitFor({ timeout: 2000 })
    assert.equal(await groupPage.getByText('共 3 处改动', { exact: false }).count(), 1, 'one delete removes the whole selection')
    await groupPage.getByRole('button', { name: '撤销', exact: true }).click()
    await groupPage.getByText('5 个音').waitFor({ timeout: 2000 })
    assert.equal(await groupPage.getByText('已选', { exact: false }).count(), 0, 'undo keeps the cleared selection')

    // Reverse-direction marquee, boundary behavior, clicking a member and clearing the selection.
    await marquee({ x: two.x + 8, y: one.y + 30 }, { x: one.x + 5, y: two.y - 30 })
    await groupPage.getByText('已选 2 个音符', { exact: true }).waitFor({ timeout: 2000 })
    await groupPage.keyboard.press('Delete')
    await groupPage.getByText('3 个音').waitFor({ timeout: 2000 })
    assert.equal(await groupPage.getByText('已选', { exact: false }).count(), 0, 'keyboard delete clears the selection')
    await groupPage.getByRole('button', { name: '撤销', exact: true }).click()
    await groupPage.getByText('5 个音').waitFor({ timeout: 2000 })

    await marquee({ x: one.x - 6, y: one.y + 30 }, { x: three.x + 6, y: three.y - 30 })
    await groupPage.getByText('已选 3 个音符', { exact: true }).waitFor({ timeout: 2000 })
    await groupPage.mouse.click(three.x, three.y)
    await groupPage.waitForTimeout(100)
    assert.equal(await groupPage.getByText('音符属性', { exact: true }).count(), 1, 'a plain click on a selected note collapses to that one note')
    assert.equal(await readPitch(), 'G4')
    await marquee({ x: one.x - 6, y: one.y + 30 }, { x: three.x + 6, y: three.y - 30 })
    await groupPage.getByText('已选 3 个音符', { exact: true }).waitFor({ timeout: 2000 })
    const blankX = box.x + view.pxPerSec * 4.0
    const blankY = await row(72)
    await groupPage.mouse.click(blankX, blankY)
    await groupPage.waitForTimeout(150)
    assert.equal(await groupPage.locator('[data-roll-pitch]').count(), 0, 'a plain blank click clears the group selection')
    assert.ok(Math.abs(await readClock(groupPage) - 14.0) < 0.1, 'a plain blank click still seeks; the clip starts at project second 10')
    assert.equal(await groupErrors.length, 0, groupErrors.join('\n'))
    await groupPage.close()
  })
  await test('wide pitch range: readable rows scroll vertically, keys follow the grid', async () => {
    const wideNotes = []
    let at = 0.6
    for (let index = 0; index < 48; index++) {
      wideNotes.push({
        id: `n${index + 1}`, start: Number(at.toFixed(3)), dur: 0.4,
        midi: 45 + ((index * 3) % 37), lyric: '啊',
      })
      at += 0.5
    }
    const wideScore = { ...score, materialId: 'mat_sing', durationSec: 25, notes: wideNotes, phrases: [] }
    const wideFixture = {
      ...defaultFixture,
      item: { ...defaultFixture.item, outSec: 25 },
      materials: defaultFixture.materials.map((entry) => (entry.id === 'mat_sing' ? { ...entry, durationSec: 25 } : entry)),
    }
    const widePage = await browser.newPage({ viewport: { width: 1200, height: 700 } })
    widePage.setDefaultTimeout(10000)
    const wideErrors = []
    widePage.on('pageerror', (error) => wideErrors.push(error.message))
    await widePage.route('**/api/dsh-any-audio/**', async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const suffix = url.pathname.replace('/api/dsh-any-audio', '')
      const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
      if (suffix === '/clipbay/score' && request.method() === 'GET') return json(wideScore)
      if (suffix === '/clipbay/score/draft') {
        return request.method() === 'GET' ? json({ ok: true, drafts: {} }) : json({ ok: true })
      }
      if (suffix === '/clipbay/peaks') return json(peaks)
      if (suffix === '/clipbay/media') return route.fulfill({ status: 200, contentType: 'audio/wav', body: mediaBytes })
      return json({ ok: true })
    })
    await widePage.setContent('<!doctype html><base href="http://roll.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2} #root{position:relative;width:100%;height:675px;background:#15181e;color:#ecedf2;overflow:hidden}</style><div id="root"></div>')
    await mountRoll(widePage, wideFixture)
    await widePage.getByText('48 个音').waitFor({ timeout: 8000 })
    await widePage.waitForTimeout(400)

    const metrics = await widePage.evaluate(() => {
      const body = document.querySelector('[data-roll-body]')
      const keys = document.querySelector('[data-roll-keys]')
      const canvas = document.querySelector('[data-roll-canvas]')
      const keyEls = keys ? [...keys.querySelectorAll('[data-roll-key]')] : []
      return {
        scrollHeight: body.scrollHeight,
        clientHeight: body.clientHeight,
        rowHeight: keyEls.length ? keyEls[0].getBoundingClientRect().height : 0,
        scrollTop: body.scrollTop,
        sharesOneScroller: body.contains(keys) && body.contains(canvas),
        keysHeight: keys.getBoundingClientRect().height,
        canvasHeight: canvas.getBoundingClientRect().height,
      }
    })
    assert.ok(metrics.scrollHeight > metrics.clientHeight + 20,
      `音域超过一屏时应有纵向滚动（${metrics.scrollHeight} vs ${metrics.clientHeight}）`)
    assert.ok(metrics.rowHeight >= 21.5, `行高下限 22px，实际 ${metrics.rowHeight.toFixed(1)}`)
    assert.ok(Math.abs(metrics.keysHeight - metrics.canvasHeight) <= 2, '琴键与网格同高')
    assert.ok(metrics.sharesOneScroller, '琴键与网格在同一个滚动容器里')
    assert.ok(metrics.scrollTop > 0, '打开时应停在主要音符附近，而不是最高音')

    const scrollTop = () => widePage.evaluate(() => document.querySelector('[data-roll-body]').scrollTop)

    // 琴键区：普通滚轮纵向
    const bodyBox = await widePage.locator('[data-roll-body]').boundingBox()
    await widePage.mouse.move(bodyBox.x + 12, bodyBox.y + 60)
    const beforeKeys = await scrollTop()
    await widePage.mouse.wheel(0, 240)
    await widePage.waitForTimeout(250)
    const afterKeys = await scrollTop()
    assert.ok(afterKeys > beforeKeys + 30, `琴键区滚轮应纵向滚动（${beforeKeys} → ${afterKeys}）`)

    // 音符区：先 Shift+滚轮缩放（此时整曲都在窗口里，平移没有余量）
    const gridPointX = bodyBox.x + 260
    const gridPointY = bodyBox.y + 80
    await widePage.mouse.move(gridPointX, gridPointY)
    const zoomBefore = await readView(widePage)
    await widePage.keyboard.down('Shift')
    await widePage.mouse.wheel(0, -400)
    await widePage.keyboard.up('Shift')
    await widePage.waitForTimeout(250)
    const zoomAfter = await readView(widePage)
    assert.ok(zoomAfter.spanSec < zoomBefore.spanSec - 0.2, `Shift+滚轮应缩放（${zoomBefore.spanSec} → ${zoomAfter.spanSec}）`)

    // 音符区：普通滚轮横向（时间平移），纵向不动
    await widePage.mouse.move(gridPointX, gridPointY)
    const viewBefore = await readView(widePage)
    const topBefore = await scrollTop()
    await widePage.mouse.wheel(0, 240)
    await widePage.waitForTimeout(250)
    const viewAfter = await readView(widePage)
    const topAfter = await scrollTop()
    assert.ok(viewAfter.fromSec > viewBefore.fromSec + 0.1, `音符区滚轮应横向平移（${viewBefore.fromSec} → ${viewAfter.fromSec}）`)
    assert.ok(Math.abs(topAfter - topBefore) < 2, '音符区滚轮不应纵向滚动')

    // 琴键与网格同步：滚动后两者位移完全一致
    const topsBefore = await widePage.evaluate(() => ({
      keys: document.querySelector('[data-roll-keys]').getBoundingClientRect().top,
      canvas: document.querySelector('[data-roll-canvas]').getBoundingClientRect().top,
    }))
    await widePage.mouse.move(bodyBox.x + 12, bodyBox.y + 220)
    await widePage.mouse.wheel(0, -120)
    await widePage.waitForTimeout(250)
    const topsAfter = await widePage.evaluate(() => ({
      keys: document.querySelector('[data-roll-keys]').getBoundingClientRect().top,
      canvas: document.querySelector('[data-roll-canvas]').getBoundingClientRect().top,
    }))
    assert.ok(topsAfter.keys > topsBefore.keys + 40, '琴键区滚轮应向上滚动')
    assert.ok(Math.abs((topsBefore.keys - topsAfter.keys) - (topsBefore.canvas - topsAfter.canvas)) < 1,
      '琴键与网格必须同步滚动')

    // 滚动之后拖动音符：向上拖一行 = 升高一个半音（命中测试跟着滚动走）
    const viewNow = await readView(widePage)
    const canvasBox = await widePage.locator('[data-roll-canvas]').boundingBox()
    const bodyRect = await widePage.locator('[data-roll-body]').boundingBox()
    const pxPerSec = canvasBox.width / viewNow.spanSec
    let target = null
    for (const note of wideNotes) {
      const keyBox = await widePage.locator(`[data-roll-key="${note.midi}"]`).boundingBox()
      if (!keyBox) continue
      if (keyBox.y < bodyRect.y + 12 || keyBox.y + keyBox.height > bodyRect.y + bodyRect.height - 12) continue
      const center = canvasBox.x + (note.start - viewNow.fromSec) * pxPerSec + Math.max(2, (note.dur * pxPerSec) / 2)
      if (center < canvasBox.x + 6 || center > canvasBox.x + canvasBox.width - 6) continue
      target = { note, x: center, y: keyBox.y + keyBox.height / 2, rowH: keyBox.height }
      break
    }
    assert.ok(target, '应能在可见区域里找到一个音符')
    const NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B']
    const pitchName = (midi) => `${NAMES[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`
    await widePage.mouse.move(target.x, target.y)
    await widePage.mouse.down()
    await widePage.mouse.move(target.x, target.y - target.rowH, { steps: 8 })
    await widePage.mouse.up()
    await widePage.waitForTimeout(300)
    const pitchAfter = await widePage.locator('[data-roll-pitch]').innerText()
    assert.equal(pitchAfter.trim(), pitchName(target.note.midi + 1),
      `向上拖一行应升高一个半音：${pitchName(target.note.midi)} → ${pitchAfter.trim()}`)

    // 窗口变化后：琴键与网格仍然同高、同宽、行高不塌
    await widePage.setViewportSize({ width: 980, height: 620 })
    await widePage.waitForTimeout(500)
    const resized = await widePage.evaluate(() => {
      const body = document.querySelector('[data-roll-body]')
      const keys = document.querySelector('[data-roll-keys]')
      const canvas = document.querySelector('[data-roll-canvas]')
      const keyEls = [...keys.querySelectorAll('[data-roll-key]')]
      return {
        keysH: keys.getBoundingClientRect().height,
        canvasH: canvas.getBoundingClientRect().height,
        keysW: keys.getBoundingClientRect().width,
        canvasW: canvas.getBoundingClientRect().width,
        leftGap: canvas.getBoundingClientRect().left - keys.getBoundingClientRect().right,
        rowH: keyEls[0].getBoundingClientRect().height,
        scrollTop: body.scrollTop,
        maxTop: body.scrollHeight - body.clientHeight,
      }
    })
    assert.ok(Math.abs(resized.keysH - resized.canvasH) <= 2,
      `窗口变化后琴键与网格应同高（${resized.keysH} vs ${resized.canvasH}）`)
    assert.ok(Math.abs(resized.leftGap) <= 1, `琴键与网格左右应当紧挨着（差 ${resized.leftGap}px）`)
    assert.ok(Math.abs(resized.rowH - 22) < 0.6, `行高仍应是 22px 左右，实际 ${resized.rowH.toFixed(1)}`)
    assert.ok(resized.scrollTop <= resized.maxTop + 1, '滚动位置仍在范围内')

    assert.equal(wideErrors.length, 0, wideErrors.join(' / '))
    await widePage.locator('[data-roll-overlay]').screenshot({ path: join(root, 'test', 'out', 'roll-wide-scroll.png') })
    await widePage.close()
  })

} finally {
  await browser.close()
}

console.log(`\n${passed}/${passed + failed} passed  (screenshots: test/out/roll-*.png)`)
if (failed) process.exitCode = 1
