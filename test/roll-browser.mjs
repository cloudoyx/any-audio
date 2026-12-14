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
      const fixtureProject = ${JSON.stringify(project)}
      const fixtureMaterials = ${JSON.stringify(materials)}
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
        trackId: 'trk_sing',
        trackName: '主唱',
        item: fixtureProject.tracks[0].items[0],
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

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})
let passed = 0
let failed = 0
async function test(name, run) {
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
  await page.addScriptTag({ content: script })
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

  await test('piano mode plays without a voicebank', async () => {
    await page.getByRole('button', { name: '钢琴', exact: true }).click()
    await page.getByRole('button', { name: '播放', exact: true }).click()
    await page.waitForTimeout(350)
    assert.ok(await page.getByRole('button', { name: '暂停', exact: true }).isVisible())
    await page.getByRole('button', { name: '暂停', exact: true }).click()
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
    await light.addScriptTag({ content: script })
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
    await low.addScriptTag({ content: script })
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
    await compact.addScriptTag({ content: script })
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
    await english.addScriptTag({ content: "window.__ROLL_LANG = 'en'" })
    await english.addScriptTag({ content: script })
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
    await recovery.addScriptTag({ content: script })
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
} finally {
  await browser.close()
}

console.log(`\n${passed}/${passed + failed} passed  (screenshots: test/out/roll-*.png)`)
if (failed) process.exitCode = 1
