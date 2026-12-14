#!/usr/bin/env node
/**
 * 「修改后演唱」端到端实测（隔离浏览器 + 真实 WebAudio 图）。
 *
 * 复现并锁住用户报的问题：改完音高/歌词，切到「修改后演唱」直接按播放，
 * 以前会立刻发原唱轨的声音（等于修改没生效），重唱结果就绪后又从当前播放
 * 位置续播。现在的要求是：
 *
 *  - 松手后自动局部重唱，不需要点「应用」；
 *  - 播放请求在最新声音就绪后从所选位置起播，渲染中有等待提示；
 *  - 等待期间绝不发原音，也不复用过期的试听；
 *  - 暂停/跳转/切换/撤销/退出/再改一笔/生成失败都撤掉这次等待，不偷播；
 *  - 当前演唱模式仍是原版，伴奏只听「含伴奏」。
 *
 * 路由是内存桩，但声音是真 WebAudio：在 AudioContext.destination 前接
 * 分析器，量的是浏览器真正渲染出来的频率。真实声库与真实路由见
 * test/roll-resing-real.mjs。
 *
 * 依赖 playwright-core（不进 package.json，缺失时跳过）：
 *   npm install --no-save playwright-core
 * Run: node test/roll-resing-playback.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { encodeWav } from '../src/audio/wav.js'
import { build } from 'esbuild'
import { createEditor, pitchRange } from '../src/client/clipbay/roll/model.js'
import { layoutRoll } from '../src/client/clipbay/roll/geometry.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let chromium
try {
  ({ chromium } = createRequire(import.meta.url)('playwright-core'))
} catch {
  console.log('roll-resing-playback: playwright-core is not installed; skipping (npm install --no-save playwright-core)')
  process.exit(0)
}
async function findChrome() {
  const candidates = [
    process.env.ROLL_CHROME,
    join(root, 'node_modules', 'chromium', 'chrome-win64', 'chrome.exe'),
    join(root, 'node_modules', 'chromium', 'chrome-win', 'chrome.exe'),
  ]
  for (const candidate of candidates) {
    if (!candidate) continue
    try { await readdir(dirname(candidate)); return candidate } catch { /* next */ }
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
  console.log('roll-resing-playback: no Chromium found; skipping (set ROLL_CHROME)')
  process.exit(0)
}

const DURATION = 8
const SCORE = {
  ok: true,
  materialId: 'mat_sing',
  materialKind: 'sing',
  durationSec: DURATION,
  editable: true,
  origin: 'score',
  reason: '',
  notes: [
    { id: 'n1', start: 0.2, dur: 2.2, midi: 60, lyric: '啊' },
    { id: 'n2', start: 3.0, dur: 1.4, midi: 62, lyric: '哦' },
    { id: 'n3', start: 5.0, dur: 1.4, midi: 64, lyric: '呀' },
  ],
  phrases: [
    { scoreStart: 0.2, scoreEnd: 4.4, materialStart: 0.2, materialEnd: 4.5 },
    { scoreStart: 5.0, scoreEnd: 6.4, materialStart: 5.0, materialEnd: 6.5 },
  ],
  voicebank: 'Qixuan_v2.7.0_DiffSinger_OpenUtau',
  device: 'cpu',
  sampleRate: 48000,
  source: 'anyaudio_sing',
  estimated: false,
  createdAt: '2026-12-14T05:00:00Z',
  legacy: null,
  capabilities: { importScore: true, recognize: false, recognizeHint: '' },
}
const PROJECT = {
  schemaVersion: 1,
  id: 'prj_probe',
  name: '修改后演唱实测',
  sampleRate: 48000,
  durationSec: DURATION + 2,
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
        id: 'itm_1', material: 'mat_sing', startSec: 0, inSec: 0, outSec: DURATION,
        gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '主唱', fx: [],
      }],
    },
    {
      id: 'trk_pad', name: '伴奏', category: 'music', muted: false, solo: false,
      items: [{
        id: 'itm_2', material: 'mat_pad', startSec: 0, inSec: 0, outSec: DURATION,
        gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '伴奏', fx: [],
      }],
    },
  ],
}
const MATERIALS = [
  { id: 'mat_sing', file: 'materials/mat_sing.wav', durationSec: DURATION, sampleRate: 48000, channels: 2, kind: 'sing', source: { kind: 'generated' }, peakDb: -1, rmsDb: -18 },
  { id: 'mat_pad', file: 'materials/mat_pad.wav', durationSec: DURATION, sampleRate: 48000, channels: 2, kind: 'music', source: { kind: 'generated' }, peakDb: -12, rmsDb: -24 },
]
const PEAKS = {
  bucketsPerSecond: 50,
  min: Array.from({ length: 400 }, (_, index) => -Math.abs(Math.sin(index / 3)) * 0.6),
  max: Array.from({ length: 400 }, (_, index) => Math.abs(Math.sin(index / 3)) * 0.6),
}

function tone(seconds, frequency) {
  const frames = Math.round(seconds * 48000)
  const channel = new Float32Array(frames)
  for (let index = 0; index < frames; index++) {
    channel[index] = 0.16 * Math.sin((2 * Math.PI * frequency * index) / 48000)
  }
  return Buffer.from(encodeWav({ sampleRate: 48000, channels: [channel, channel], bitDepth: 16 }))
}
const VOICE_BYTES = tone(DURATION, 220)
const PAD_BYTES = tone(DURATION, 440)
const MODIFIED_BYTES = tone(DURATION, 330)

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
        analyser.smoothingTimeConstant = 0
        analyser.connect(descriptor.get.call(this))
        this.__tapAnalyser = analyser
        window.__tap.contexts.push(this)
      }
      return this.__tapAnalyser
    },
  })
})();`

const bundle = await build({
  stdin: {
    contents: `
      import * as React from 'react'
      import { createRoot } from 'react-dom/client'
      import { SingRoll } from './src/client/clipbay/roll/index.js'
      const fixture = window.__FIXTURE
      window.__project = structuredClone(fixture.project)
      window.__closed = null
      const update = (mutator) => {
        const draft = structuredClone(window.__project)
        mutator(draft)
        window.__project = draft
      }
      const props = {
        root: 'C:\\\\Workspace',
        projectId: 'prj_probe',
        project: fixture.project,
        materials: fixture.materials,
        trackId: 'trk_sing',
        trackName: '主唱',
        item: fixture.project.tracks[0].items[0],
        update,
        refreshMaterials: async () => {},
        onClose: (value) => { window.__closed = value || { closed: true } },
        embedded: true,
      }
      createRoot(document.getElementById('root')).render(React.createElement(SingRoll, props))
    `,
    resolveDir: root,
    sourcefile: 'roll-resing-probe.js',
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

/** One page and its route stubs; `state` is what each scenario can change. */
async function openRoll({ draft = null } = {}) {
  const state = {
    renderDelayMs: 900,
    failRender: false,
    renderRequests: [],
    applyRequests: [],
    draftSave: 0,
  }
  const page = await browser.newPage({ viewport: { width: 1550, height: 805 } })
  page.setDefaultTimeout(20000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
  await page.route('**/api/dsh-any-audio/**', async (route) => {
    const request = route.request()
    const url = new URL(request.url())
    const suffix = url.pathname.replace('/api/dsh-any-audio', '')
    const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    if (suffix === '/clipbay/score' && request.method() === 'GET') return json(SCORE)
    if (suffix === '/clipbay/score/draft') {
      if (request.method() === 'GET') return json({ ok: true, drafts: draft ? { itm_1: draft } : {} })
      state.draftSave++
      return json({ ok: true })
    }
    if (suffix === '/clipbay/peaks') return json(PEAKS)
    if (suffix === '/clipbay/media') {
      const id = url.searchParams.get('id')
      return route.fulfill({ status: 200, contentType: 'audio/wav', body: id === 'mat_pad' ? PAD_BYTES : VOICE_BYTES })
    }
    if (suffix === '/clipbay/score/render') {
      const body = request.postDataJSON()
      state.renderRequests.push(body)
      if (state.renderDelayMs > 0) await new Promise((done) => setTimeout(done, state.renderDelayMs))
      if (state.failRender) return json({ ok: false, error: '声库这次没有唱出来' })
      return json({
        ok: true,
        unchanged: false,
        previewId: 'pv_probe',
        url: '/api/dsh-any-audio/clipbay/score/preview?root=C%3A%5CWorkspace&project=prj_probe&preview=pv_probe',
        durationSec: DURATION,
        changedPhrases: [{ startSec: 0.2, endSec: 4.5 }],
        digest: 'probe',
        notes: body.notes,
        voicebank: 'Qixuan',
        device: 'cpu',
      })
    }
    if (suffix === '/clipbay/score/preview') {
      return route.fulfill({ status: 200, contentType: 'audio/wav', body: MODIFIED_BYTES })
    }
    if (suffix === '/clipbay/score/apply') {
      state.applyRequests.push(request.postDataJSON())
      return json({
        ok: true, unchanged: false,
        material: { id: 'mat_applied' },
        score: { phrases: SCORE.phrases },
      })
    }
    return json({ ok: true })
  })
  await page.setContent('<!doctype html><base href="http://roll.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2} #root{position:relative;width:100%;height:675px;background:#15181e;color:#ecedf2;overflow:hidden}</style><div id="root"></div>')
  await page.addScriptTag({
    content: `window.__FIXTURE = ${JSON.stringify({ project: PROJECT, materials: MATERIALS })};${AUDIO_TAP_SCRIPT}`,
  })
  await page.addScriptTag({ content: script })
  await page.getByText('3 个音').waitFor()
  return { page, state, errors }
}

const measure = (page) => page.evaluate(() => {
  const wanted = { take: 220, modified: 330, accompaniment: 440 }
  const result = { take: -Infinity, modified: -Infinity, accompaniment: -Infinity, contexts: 0 }
  let rms = 0
  for (const context of window.__tap?.contexts ?? []) {
    const analyser = context.__tapAnalyser
    if (!analyser) continue
    result.contexts++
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
        if (bin >= 0 && bin < frequency.length) best = Math.max(best, frequency[bin])
      }
      result[name] = Math.max(result[name], best)
    }
  }
  result.rmsDb = 20 * Math.log10(Math.max(rms, 1e-9))
  const overlay = document.querySelector('[data-roll-overlay]')
  result.mode = overlay?.getAttribute('data-roll-mode') ?? ''
  result.pending = overlay?.getAttribute('data-roll-pending-play') ?? ''
  result.preview = overlay?.getAttribute('data-roll-preview') ?? ''
  result.waiting = document.querySelector('[data-roll-waiting]')?.innerText ?? ''
  result.rendering = document.querySelector('[data-roll-rendering]')?.innerText ?? ''
  result.clock = document.querySelector('[data-roll-clock]')?.innerText ?? ''
  result.playLabel = [...document.querySelectorAll('button')]
    .map((button) => button.innerText)
    .find((text) => text === '播放' || text === '暂停' || text === '取消等待') ?? ''
  result.errorText = overlay?.querySelector('[data-roll-overlay], div') ? overlay.innerText : ''
  result.closed = window.__closed
  return result
})

function clockSeconds(text) {
  const [minutes, seconds] = String(text).split(':')
  return Number(minutes) * 60 + Number(seconds)
}

/** Wait until the overlay reports a state; polling avoids guessing the render time. */
async function waitFor(page, predicate, { timeout = 15000, label = 'state' } = {}) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const data = await measure(page)
    if (predicate(data)) return data
    await page.waitForTimeout(80)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function setMode(page, mode, name) {
  await page.getByRole('button', { name, exact: true }).click()
  assert.equal((await measure(page)).mode, String(mode))
}
const clickPlay = (page) => page.getByRole('button', { name: '播放', exact: true }).click()
const clickPause = (page) => page.getByRole('button', { name: '暂停', exact: true }).click()
const clickStop = (page) => page.getByRole('button', { name: '停止', exact: true }).click()

async function editLyric(page, text) {
  const field = page.locator('input[data-roll-lyric]').first()
  await field.fill(text)
  await field.press('Enter')
}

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

await mkdir(join(root, 'test', 'out'), { recursive: true })

try {
  await test('当前演唱模式仍是原版：220Hz 原唱 + 440Hz 伴奏，绝不发修改后的 330Hz', async () => {
    const { page, errors } = await openRoll()
    // Give the roll a preview of the edit first; 当前演唱 must ignore it.
    await editLyric(page, '啦')
    await setMode(page, 2, '修改后演唱')
    await waitFor(page, (data) => data.preview === 'ready', { label: 'preview ready' })
    await setMode(page, 0, '当前演唱')
    await clickPlay(page)
    await waitFor(page, (value) => value.take > -60, { label: 'original take' })
    // Let the analyser window leave the buffer's onset before reading leakage.
    await page.waitForTimeout(400)
    const data = await measure(page)
    assert.ok(data.take > -60, `the saved take sounds (${data.take.toFixed(1)}dB)`)
    assert.ok(data.accompaniment > -60, `the pad sounds (${data.accompaniment.toFixed(1)}dB)`)
    assert.ok(data.modified < -70, `the modified take never plays in current-take mode (${data.modified.toFixed(1)}dB)`)
    assert.ok(data.rmsDb > -40)
    assert.equal(data.pending, '0')
    assert.equal(errors.length, 0, errors.join('\n'))
    await page.close()
  })

  await test('改歌词后直接点播放：等待期间全程静音，就绪后从所选位置自动播修改后的声音', async () => {
    const { page, state, errors } = await openRoll()
    // The person clicks a position, edits the lyric and clicks play without
    // blurring the field first: the blur commit and the click land together.
    const wave = await page.locator('[data-roll-wave]').boundingBox()
    await page.mouse.click(wave.x + wave.width * 0.3, wave.y + wave.height / 2)
    const selected = clockSeconds((await measure(page)).clock)
    assert.ok(selected > 1 && selected < 4, `seek lands on the clicked second (${selected})`)
    await setMode(page, 2, '修改后演唱')
    const field = page.locator('input[data-roll-lyric]').first()
    await field.fill('啦啊')
    await clickPlay(page)

    const waiting = await measure(page)
    assert.equal(waiting.pending, '1', 'the click is remembered as a pending play')
    assert.ok(waiting.waiting.includes('最新声音'), `the waiting hint is visible (${waiting.waiting})`)
    // Nothing may sound until the latest take exists: not the old take, not the
    // accompaniment, not the previous preview.
    for (let index = 0; index < 5; index++) {
      const during = await measure(page)
      assert.ok(during.rmsDb < -70, `silence while rendering (${during.rmsDb.toFixed(1)}dB)`)
      assert.ok(during.take < -70 && during.modified < -70 && during.accompaniment < -70)
      await page.waitForTimeout(100)
    }
    assert.equal(state.renderRequests.length, 1, 'the play request starts the render at once')
    assert.equal(state.renderRequests[0].notes[0].lyric, '啦啊', 'the unfocused lyric input was committed before rendering')

    await waitFor(page, (data) => data.modified > -60, { label: 'modified take' })
    await page.waitForTimeout(400)
    const playing = await measure(page)
    assert.ok(playing.take < -70, `the saved take is never substituted (${playing.take.toFixed(1)}dB)`)
    assert.ok(playing.accompaniment > -60, `含伴奏 follows the checkbox (${playing.accompaniment.toFixed(1)}dB)`)
    assert.equal(playing.pending, '0', 'the pending marker clears once it plays')
    const startAt = clockSeconds(playing.clock)
    assert.ok(startAt >= selected - 0.5 && startAt < selected + 2.5, `playback starts from the selected position (${startAt} vs ${selected})`)
    assert.equal(errors.length, 0, errors.join('\n'))
    await page.close()
  })

  await test('拖动音高松手后自动局部重唱，不需点应用；播放发出的是新音高', async () => {
    const { page, state, errors } = await openRoll()
    await setMode(page, 2, '修改后演唱')
    const editor = createEditor({ ...SCORE, notes: SCORE.notes, durationSec: DURATION })
    const pitch = pitchRange(editor)
    const view = JSON.parse(await page.locator('[data-roll-view]').getAttribute('data-roll-view'))
    const canvas = await page.locator('[data-roll-canvas]').boundingBox()
    const layout = layoutRoll({
      width: view.width, height: canvas.height, durationSec: view.durationSec,
      low: pitch.low, high: pitch.high, keyWidth: 0, view: { fromSec: view.fromSec, spanSec: view.spanSec },
    })
    const note = editor.notes[0]
    const rect = layout.noteRect(note)
    const fromX = canvas.x + rect.x + 40
    const fromY = canvas.y + rect.y + rect.height / 2
    const jumpRows = 2
    await page.mouse.move(fromX, fromY)
    await page.mouse.down()
    await page.mouse.move(fromX, fromY - layout.rowHeight * jumpRows, { steps: 6 })
    await page.mouse.up()
    // Release alone must produce a render request within the debounce window.
    const request = await waitFor(
      page,
      () => state.renderRequests.length > 0,
      { timeout: 6000, label: 'auto render after release' },
    )
    const body = state.renderRequests[0]
    assert.equal(body.notes[0].midi, note.midi + jumpRows, `the dragged pitch is rendered (${body.notes[0].midi})`)
    assert.equal(state.applyRequests.length, 0, 'no Apply click was needed to hear the new take')
    await clickPlay(page)
    await waitFor(page, (data) => data.modified > -60, { label: 'dragged take' })
    await page.waitForTimeout(400)
    const playing = await measure(page)
    assert.ok(playing.take < -70, `the saved take is not layered under the dragged take (${playing.take.toFixed(1)}dB)`)
    assert.ok(playing.accompaniment > -60, `the pad follows the checkbox (${playing.accompaniment.toFixed(1)}dB)`)
    assert.equal(errors.length, 0, errors.join('\n'))
    await page.close()
  })

  await test('等待中再按播放是取消：结果就绪也不偷播，仍停在原位', async () => {
    const { page } = await openRoll()
    await editLyric(page, '啦')
    await setMode(page, 2, '修改后演唱')
    await clickPlay(page)
    await waitFor(page, (data) => data.pending === '1', { label: 'pending' })
    await clickPlay(page)
    const cancelled = await measure(page)
    assert.equal(cancelled.pending, '0')
    await waitFor(page, (data) => data.preview === 'ready', { label: 'preview ready' })
    await page.waitForTimeout(500)
    const after = await measure(page)
    assert.ok(after.rmsDb < -70, `no autoplay after cancel (${after.rmsDb.toFixed(1)}dB)`)
    assert.equal(after.pending, '0')
    assert.ok(after.take < -70 && after.modified < -70)
    await page.close()
  })

  await test('等待中跳转会取消：播放线去新位置，声音不自己响', async () => {
    const { page } = await openRoll()
    await editLyric(page, '啦')
    await setMode(page, 2, '修改后演唱')
    await clickPlay(page)
    await waitFor(page, (data) => data.pending === '1', { label: 'pending' })
    const wave = await page.locator('[data-roll-wave]').boundingBox()
    await page.mouse.click(wave.x + wave.width * 0.6, wave.y + wave.height / 2)
    assert.ok(clockSeconds((await measure(page)).clock) > 4, 'the click moved the playhead')
    await waitFor(page, (data) => data.preview === 'ready', { label: 'preview ready' })
    await page.waitForTimeout(400)
    const after = await measure(page)
    assert.ok(after.rmsDb < -70, `seeking cancels the pending play (${after.rmsDb.toFixed(1)}dB)`)
    assert.equal(after.pending, '0')
    await page.close()
  })

  await test('等待中切换模式会取消：切回当前演唱也不接着播', async () => {
    const { page } = await openRoll()
    await editLyric(page, '啦')
    await setMode(page, 2, '修改后演唱')
    await clickPlay(page)
    await waitFor(page, (data) => data.pending === '1', { label: 'pending' })
    await setMode(page, 0, '当前演唱')
    await waitFor(page, (data) => data.preview === 'ready', { label: 'preview ready' })
    await page.waitForTimeout(400)
    const after = await measure(page)
    assert.ok(after.rmsDb < -70, `switching modes must not start playback (${after.rmsDb.toFixed(1)}dB)`)
    assert.equal(after.pending, '0')
    await page.close()
  })

  await test('正在放当前演唱时切到修改后演唱：原唱立刻停下，等重唱就绪也不自动续播', async () => {
    const { page } = await openRoll()
    await setMode(page, 0, '当前演唱')
    await clickPlay(page)
    await waitFor(page, (data) => data.take > -60, { label: 'current take sounding' })
    await editLyric(page, '啦')
    await page.getByRole('button', { name: '停止', exact: true }).click()
    await clickPlay(page)
    await waitFor(page, (data) => data.take > -60, { label: 'current take sounding again' })
    await setMode(page, 2, '修改后演唱')
    await page.waitForTimeout(250)
    const switched = await measure(page)
    assert.ok(switched.rmsDb < -70, `the saved take stops instead of being relabelled as the new one (${switched.rmsDb.toFixed(1)}dB)`)
    await waitFor(page, (data) => data.preview === 'ready', { label: 'preview ready' })
    await page.waitForTimeout(400)
    const after = await measure(page)
    assert.ok(after.rmsDb < -70, 'no autoplay just because the render finished')
    await page.close()
  })

  await test('等待中撤销会取消：不会拿撤销前的位置和声音偷播', async () => {
    const { page } = await openRoll()
    await editLyric(page, '啦')
    await setMode(page, 2, '修改后演唱')
    await clickPlay(page)
    await waitFor(page, (data) => data.pending === '1', { label: 'pending' })
    await page.getByRole('button', { name: '撤销', exact: true }).click()
    await waitFor(page, (data) => data.preview === 'idle' || data.preview === 'ready', { label: 'preview settled' })
    await page.waitForTimeout(500)
    const after = await measure(page)
    assert.ok(after.rmsDb < -70, `undo cancels the waiting play (${after.rmsDb.toFixed(1)}dB)`)
    assert.equal(after.pending, '0')
    await page.close()
  })

  await test('等待中再改一笔会取消：连续快速修改不会在后台偷播', async () => {
    const { page } = await openRoll()
    await editLyric(page, '啦')
    await setMode(page, 2, '修改后演唱')
    await clickPlay(page)
    await waitFor(page, (data) => data.pending === '1', { label: 'pending' })
    await editLyric(page, '啦啊')
    const rightAfter = await measure(page)
    assert.equal(rightAfter.pending, '0', 'a newer edit drops the old play request')
    await waitFor(page, (data) => data.preview === 'ready', { label: 'preview ready' })
    await page.waitForTimeout(400)
    const after = await measure(page)
    assert.ok(after.rmsDb < -70, `rapid edits never autoplay (${after.rmsDb.toFixed(1)}dB)`)
    await page.close()
  })

  await test('生成失败：显示原因、保持安静、取消等待，绝不拿原音顶替', async () => {
    const { page, state } = await openRoll()
    await editLyric(page, '啦')
    await setMode(page, 2, '修改后演唱')
    state.failRender = true
    await clickPlay(page)
    const failed = await waitFor(page, (data) => data.preview === 'error', { label: 'render failure' })
    assert.equal(failed.pending, '0')
    await page.waitForTimeout(400)
    const after = await measure(page)
    assert.ok(after.rmsDb < -70, `a failed render leaves the transport silent (${after.rmsDb.toFixed(1)}dB)`)
    assert.ok(/声库这次没有唱出来|生成失败/.test(after.errorText), 'the failure reason is shown')
    await page.close()
  })

  await test('等待中退出：卷帘窗关掉、没有残留声音，也没有迟到的自动播放', async () => {
    const { page } = await openRoll()
    await editLyric(page, '啦')
    await setMode(page, 2, '修改后演唱')
    await clickPlay(page)
    await waitFor(page, (data) => data.pending === '1', { label: 'pending' })
    await page.getByRole('button', { name: '← 返回', exact: true }).click()
    await waitFor(page, (data) => data.closed, { label: 'closed' })
    await page.waitForTimeout(400)
    const after = await measure(page)
    assert.ok(after.rmsDb < -70, `closing the editor leaves no sound (${after.rmsDb.toFixed(1)}dB)`)
    await page.close()
  })

  await test('修改后演唱 + 关伴奏：只有新的主唱，没有伴奏', async () => {
    const { page } = await openRoll()
    await editLyric(page, '啦')
    await setMode(page, 2, '修改后演唱')
    const checkbox = page.locator('input[type="checkbox"]')
    if (await checkbox.isChecked()) await checkbox.click()
    await clickPlay(page)
    await waitFor(page, (data) => data.modified > -60, { label: 'modified take' })
    await page.waitForTimeout(400)
    const playing = await measure(page)
    assert.ok(playing.accompaniment < -70, `accompaniment is off (${playing.accompaniment.toFixed(1)}dB)`)
    assert.ok(playing.take < -70, `the saved take is not substituted (${playing.take.toFixed(1)}dB)`)
    await page.close()
  })

  await test('空格也走同一条链：最新声音没就绪就等，就绪后才从原位播放', async () => {
    const { page } = await openRoll()
    await editLyric(page, '啦')
    await setMode(page, 2, '修改后演唱')
    await page.keyboard.press('Space')
    const pending = await measure(page)
    assert.equal(pending.pending, '1', 'Space queues the same waiting play')
    assert.ok(pending.rmsDb < -70, 'nothing sounds while waiting')
    await waitFor(page, (data) => data.modified > -60, { label: 'modified take after Space' })
    await page.waitForTimeout(400)
    const playing = await measure(page)
    assert.ok(playing.take < -70, `Space never substitutes the saved take (${playing.take.toFixed(1)}dB)`)
    assert.equal(playing.pending, '0')
    await page.close()
  })

  await test('旧草稿恢复后：直接播放也先等最新声音，不拿草稿对应的旧音冒充', async () => {
    const draftNotes = SCORE.notes.map((note, index) => (
      index === 0 ? { ...note, midi: note.midi + 2, lyric: '哈' } : { ...note }
    ))
    const { page, state } = await openRoll({
      draft: {
        itemId: 'itm_1',
        trackId: 'trk_sing',
        materialId: 'mat_sing',
        updatedAt: '2026-12-14T05:00:00Z',
        score: {
          materialId: 'mat_sing', durationSec: DURATION, voicebank: 'Qixuan', device: 'cpu',
          notes: draftNotes, phrases: SCORE.phrases,
        },
      },
    })
    await page.getByText('已恢复上次未应用的修改').waitFor()
    await setMode(page, 2, '修改后演唱')
    await clickPlay(page)
    assert.equal(await page.evaluate(() => document.querySelector('[data-roll-overlay]')?.getAttribute('data-roll-pending-play')), '1')
    const during = await measure(page)
    assert.ok(during.rmsDb < -70, 'the restored draft does not play the old take while it renders')
    await waitFor(page, (data) => data.modified > -60, { label: 'draft take' })
    assert.equal(state.renderRequests.length, 1)
    assert.equal(state.renderRequests[0].notes[0].midi, SCORE.notes[0].midi + 2, 'the draft’s pitch is what gets rendered')
    await page.close()
  })

  await test('过期试听不复用：改了第二笔还没出新结果时，旧的那份结果不会被播放', async () => {
    const { page, state } = await openRoll()
    await editLyric(page, '啦')
    await setMode(page, 2, '修改后演唱')
    await waitFor(page, (data) => data.preview === 'ready', { label: 'first preview' })
    assert.equal(state.renderRequests.length, 1)
    // Second edit: the ready preview belongs to the first lyrics now.
    await editLyric(page, '啦啊')
    await clickPlay(page)
    assert.equal(await page.evaluate(() => document.querySelector('[data-roll-overlay]')?.getAttribute('data-roll-pending-play')), '1')
    for (let index = 0; index < 3; index++) {
      const during = await measure(page)
      assert.ok(during.rmsDb < -70, `the old preview is not reused while the new one renders (${during.rmsDb.toFixed(1)}dB)`)
      await page.waitForTimeout(100)
    }
    await waitFor(page, (data) => data.modified > -60, { label: 'second preview' })
    assert.ok(state.renderRequests.length >= 2, 'the second edit really produced a new render')
    await page.close()
  })
} finally {
  await browser.close()
}

console.log(`\n${passed}/${passed + failed} passed`)
if (failed) process.exitCode = 1
