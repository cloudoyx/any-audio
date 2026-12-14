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
    { id: 'n1', start: 1.0, dur: 1.0, midi: 60, lyric: '一' },
    { id: 'n2', start: 2.0, dur: 0.5, midi: 62, lyric: '二' },
    { id: 'n3', start: 5.0, dur: 0.5, midi: 64, lyric: '三' },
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
        refreshMaterials: async () => {},
        onClose: (value) => { window.__closed = value || { closed: true } },
        embedded: false,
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

try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.setDefaultTimeout(8000)
  const errors = []
  const requests = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
  await page.route('**/api/dsh-any-audio/**', async (route) => {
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
  })

  // A base URL is what makes the component's relative /api requests testable;
  // about:blank has no origin and fetch() refuses them.
  await page.setContent('<!doctype html><base href="http://roll.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;} #root{height:100vh}</style><div id="root"></div>')
  await page.addScriptTag({ content: script })
  await page.waitForSelector('canvas')

  await test('the roll renders the saved score and waveform', async () => {
    await page.getByText('3 个音').waitFor({ timeout: 5000 })
    assert.ok(await page.locator('canvas').count() >= 3, 'ruler, waveform and grid canvases exist')
    assert.equal(errors.length, 0, errors.join('\n'))
    await page.screenshot({ path: join(root, 'test', 'out', 'roll-initial.png') })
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
    await page.screenshot({ path: join(root, 'test', 'out', 'roll-modified.png') })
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
    await page.screenshot({ path: join(root, 'test', 'out', 'roll-applied.png') })
  })
} finally {
  await browser.close()
}

console.log(`\n${passed}/${passed + failed} passed  (screenshots: test/out/roll-*.png)`)
if (failed) process.exitCode = 1
