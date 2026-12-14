#!/usr/bin/env node
/**
 * 「修改后演唱」真实端到端：本机绮萱 + 真实宿主路由 + 真实 Chromium。
 *
 * 复现对象（都在临时工作区，绝不碰用户工程）：
 *  - 旧版长句工程副本：从真实旧工程 prj_gbb5f3pn 复制一份，并用它的
 *    「腦中叫歌起床了天剛蒙蒙亮」整句，按旧版一口气一段的方式，用绮萱真实
 *    重唱成一条长句素材（一个分句覆盖整句）。
 *  - 新版多句：同一句按分句唱成两段，素材里有两条分句。
 *
 * 两个工程都走真实 `handleClipBay` 路由和真实 DiffSinger 进程；测试做的是
 * 用户报的那条路：拖高一个音、改一个字的歌词，然后在「修改后演唱」里直接
 * 点播放。检查：
 *  - 等待期间浏览器真的没有声音，提示可见；
 *  - 就绪后从所选位置自动播放，发的是新唱的那一版；
 *  - 服务端只重唱受影响分句，未改分句逐样本不变；
 *  - 前后波形的主频（自相关）按半音数变化，播放链量到的也是新频率；
 *  - 记录真实耗时（首次冷启动、每次局部重唱、等待到起播）。
 *
 * 需要本机已安装唱歌运行时与绮萱声库；缺失时跳过并说明。
 * Run: node test/roll-resing-real.mjs
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { encodeWav, parseWav } from '../src/audio/wav.js'
import { readConfig } from '../src/config.js'
import { buildScore } from '../src/project/score.js'
import { composeMaterial, encodeMaterial, renderRegions } from '../src/project/score-render.js'
import { createProject, readMaterialIndex, readProject } from '../src/project/store.js'
import { attachMaterialFile } from '../src/project/attach.js'
import { projectDir } from '../src/project/paths.js'
import { handleClipBay } from '../src/host/clipbay-routes.js'
import { createEditor, pitchRange } from '../src/client/clipbay/roll/model.js'
import { layoutRoll } from '../src/client/clipbay/roll/geometry.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = join(root, '.anyaudio', 'test-tmp-roll-resing-real')
const workspace = join(scratch, 'workspace')
const legacySource = 'D:\\AnyAudio\\.anyaudio\\projects\\prj_gbb5f3pn'

function tone(seconds, frequency) {
  const frames = Math.round(seconds * 48000)
  const channel = new Float32Array(frames)
  for (let index = 0; index < frames; index++) {
    channel[index] = 0.16 * Math.sin((2 * Math.PI * frequency * index) / 48000)
  }
  return Buffer.from(encodeWav({ sampleRate: 48000, channels: [channel, channel], bitDepth: 16 }))
}

/** Median of the strongest autocorrelation peaks: a voice's F0, not a tone's. */
function f0At(channels, sampleRate, atSec, lengthSec = 0.3) {
  const frames = channels[0].length
  const from = Math.max(0, Math.round(atSec * sampleRate))
  const to = Math.min(frames, from + Math.round(lengthSec * sampleRate))
  const size = to - from
  if (size < 512) return { f0: 0, confidence: 0 }
  const mono = new Float32Array(size)
  let mean = 0
  for (let index = 0; index < size; index++) {
    mono[index] = channels.reduce((sum, channel) => sum + channel[from + index], 0) / channels.length
    mean += mono[index]
  }
  mean /= size
  for (let index = 0; index < size; index++) mono[index] -= mean
  const minLag = Math.max(2, Math.floor(sampleRate / 900))
  const maxLag = Math.ceil(sampleRate / 65)
  let bestLag = 0
  let best = 0
  for (let lag = minLag; lag <= maxLag && lag < size; lag++) {
    let dot = 0
    let energy = 0
    for (let index = 0; index + lag < size; index++) {
      const a = mono[index]
      const b = mono[index + lag]
      dot += a * b
      energy += a * a + b * b
    }
    const score = dot / Math.sqrt(energy + 1e-12)
    if (score > best) {
      best = score
      bestLag = lag
    }
  }
  return { f0: bestLag ? sampleRate / bestLag : 0, confidence: best }
}

function rmsBetween(channels, sampleRate, fromSec, toSec) {
  const from = Math.max(0, Math.round(fromSec * sampleRate))
  const to = Math.min(channels[0].length, Math.round(toSec * sampleRate))
  let sum = 0
  let count = 0
  for (const channel of channels) {
    for (let index = from; index < to; index++) {
      sum += channel[index] * channel[index]
      count++
    }
  }
  return Math.sqrt(sum / Math.max(1, count))
}

/** Largest sample difference between two takes inside/outside a range. */
function maxDiff(a, b, fromSec, toSec, sampleRate) {
  const from = Math.max(0, Math.round(fromSec * sampleRate))
  const to = Math.min(a[0].length, Math.round(toSec * sampleRate))
  let max = 0
  for (let channel = 0; channel < Math.min(a.length, b.length); channel++) {
    for (let index = from; index < to; index++) {
      max = Math.max(max, Math.abs(a[channel][index] - b[channel][index]))
    }
  }
  return max
}

function silence(frames) {
  return [new Float32Array(frames), new Float32Array(frames)]
}

const LONG_TEXT = '腦中叫歌起床了天剛蒙蒙亮'
const MULTI_TEXT = LONG_TEXT
const MELODY = [62, 64, 65, 67, 65, 64, 62, 60, 62, 64, 65, 67]
const CHANGED_INDEX = 8
const CHANGED_LYRIC = '花'
const PITCH_SHIFT = 5

const config = await readConfig()
const voicebank = config?.singing?.voicebank || 'Qixuan_v2.7.0_DiffSinger_OpenUtau'
const device = config?.singing?.device === 'cuda' ? 'cuda' : config?.singing?.device === 'cpu' ? 'cpu' : 'auto'
const singingDir = process.env.ANYAUDIO_SINGING_DIR
  || join(process.env.USERPROFILE || '', '.dsh', 'anyaudio', 'singing')
try {
  await readdir(join(singingDir, 'voicebank', voicebank))
} catch {
  console.log(`roll-resing-real: 绮萱声库未安装（${join(singingDir, 'voicebank', voicebank)}）；跳过真实渲染，先装 AnyAudio 唱歌声库再跑`)
  process.exit(0)
}

let chromium
try {
  ({ chromium } = createRequire(import.meta.url)('playwright-core'))
} catch {
  console.log('roll-resing-real: playwright-core is not installed; skipping (npm install --no-save playwright-core)')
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
  console.log('roll-resing-real: no Chromium found; skipping (set ROLL_CHROME)')
  process.exit(0)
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

await rm(scratch, { recursive: true, force: true })
await mkdir(workspace, { recursive: true })
await mkdir(join(root, 'test', 'out'), { recursive: true })

const evidence = {
  voicebank,
  device,
  pitchShiftSemitones: PITCH_SHIFT,
  projects: {},
  legacyCopy: null,
}

/** Build a material by really singing it with Qixuan, then attach score + audio. */
async function singProject({ name, notes, phrases }) {
  const project = await createProject(workspace, { name })
  const total = Math.max(...phrases.map((phrase) => phrase.materialEnd), ...notes.map((note) => note.start + note.dur))
  const durationSec = Number((total + 0.3).toFixed(3))
  const score = buildScore({
    notes,
    phrases: phrases.map((phrase, index) => ({ index, ...phrase })),
    voicebank,
    device,
    durationSec,
    materialDurationSec: durationSec,
  })
  const regions = score.phrases.map((phrase, index) => ({
    index,
    scoreStart: phrase.scoreStart,
    scoreEnd: phrase.scoreEnd,
    materialStart: phrase.materialStart,
    materialEnd: phrase.materialEnd,
    notes: score.notes
      .filter((note) => note.start < phrase.scoreEnd + 1e-3 && note.start + note.dur > phrase.scoreStart - 1e-3)
      .map((note) => ({ ...note })),
  }))
  const started = Date.now()
  const rendered = await renderRegions({ workspaceRoot: workspace, projectId: project.id, regions, voicebank, device })
  const renderMs = Date.now() - started
  const composed = composeMaterial({
    channels: silence(Math.round(durationSec * 48000)),
    sampleRate: 48000,
    regions,
    rendered,
    nextNotes: score.notes,
    baseScore: score,
  })
  const wavPath = join(scratch, `${name}.wav`)
  await writeFile(wavPath, encodeMaterial(composed))
  const finalScore = buildScore({
    notes: score.notes,
    phrases: composed.phrases,
    voicebank,
    device,
    durationSec: composed.durationSec,
    materialDurationSec: composed.durationSec,
  })
  const attached = await attachMaterialFile(workspace, project.id, wavPath, {
    kind: 'sing',
    trackName: '主唱',
    category: 'tts',
    snapshot: { text: notes.map((note) => note.lyric).join(''), device },
    snapshotKind: 'sing',
    score: finalScore,
    tool: 'anyaudio_sing',
    label: '长句实测',
    startSec: 0,
    autoStart: true,
    allowOverlap: false,
  })
  const loaded = await readProject(workspace, project.id)
  const index = await readMaterialIndex(workspace, project.id)
  const track = loaded.tracks.find((entry) => entry.items.some((item) => item.material === attached.materialId))
  const item = track.items.find((entry) => entry.material === attached.materialId)
  return {
    project: loaded,
    materials: index.materials,
    material: index.materials.find((entry) => entry.id === attached.materialId),
    trackId: track.id,
    trackName: track.name,
    item,
    score: finalScore,
    renderMs,
    durationSec: composed.durationSec,
  }
}

const charNotes = (text, { start, step, dur, midi = MELODY }) => [...text].map((lyric, index) => ({
  start: Number((start + index * step).toFixed(3)),
  dur,
  midi: midi[index % midi.length],
  lyric,
}))

const longNotes = charNotes(LONG_TEXT, { start: 0.2, step: 0.58, dur: 0.54 })
const longEnd = longNotes[longNotes.length - 1].start + longNotes[longNotes.length - 1].dur
const longProject = await singProject({
  name: 'prj_old_long',
  notes: longNotes,
  phrases: [{ scoreStart: 0.2, scoreEnd: longEnd, materialStart: 0.2, materialEnd: longEnd + 0.25 }],
})

const multiNotes = charNotes(MULTI_TEXT, { start: 0.2, step: 0.58, dur: 0.54 })
const splitAt = 7
const p1End = multiNotes[splitAt - 1].start + multiNotes[splitAt - 1].dur
const p2Start = Number((multiNotes[splitAt].start + 0.6).toFixed(3))
const shifted = multiNotes.slice(splitAt).map((note, index) => ({
  ...note,
  start: Number((p2Start + index * 0.58).toFixed(3)),
}))
const multiAllNotes = [...multiNotes.slice(0, splitAt), ...shifted]
const multiEnd = multiAllNotes[multiAllNotes.length - 1].start + multiAllNotes[multiAllNotes.length - 1].dur
const multiProject = await singProject({
  name: 'prj_new_multi',
  notes: multiAllNotes,
  phrases: [
    { scoreStart: 0.2, scoreEnd: p1End, materialStart: 0.2, materialEnd: p1End + 0.2 },
    { scoreStart: p2Start, scoreEnd: multiEnd, materialStart: p2Start, materialEnd: multiEnd + 0.25 },
  ],
})
evidence.projects.oldLong = { projectId: longProject.project.id, baseRenderMs: longProject.renderMs, durationSec: longProject.durationSec }
evidence.projects.newMulti = { projectId: multiProject.project.id, baseRenderMs: multiProject.renderMs, durationSec: multiProject.durationSec }

const bundle = await build({
  stdin: {
    contents: `
      import * as React from 'react'
      import { createRoot } from 'react-dom/client'
      import { SingRoll } from './src/client/clipbay/roll/index.js'
      const fixture = window.__FIXTURE
      window.__project = fixture.project
      window.__closed = null
      const update = (mutator) => { mutator(window.__project) }
      createRoot(document.getElementById('root')).render(React.createElement(SingRoll, {
        root: fixture.root,
        projectId: fixture.project.id,
        project: fixture.project,
        materials: fixture.materials,
        trackId: fixture.trackId,
        trackName: fixture.trackName,
        item: fixture.item,
        update,
        refreshMaterials: async () => {},
        onClose: (value) => { window.__closed = value || { closed: true } },
        embedded: true,
      }))
    `,
    resolveDir: root,
    sourcefile: 'roll-real-probe.js',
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

const AUDIO_TAP = `(() => {
  const proto = window.AudioContext && window.AudioContext.prototype
  if (!proto) return
  const base = Object.getPrototypeOf(proto)
  const descriptor = Object.getOwnPropertyDescriptor(base, 'destination')
  window.__tap = { contexts: [] }
  Object.defineProperty(proto, 'destination', { configurable: true, get() {
    if (!this.__tapAnalyser) {
      const analyser = this.createAnalyser(); analyser.fftSize = 8192; analyser.smoothingTimeConstant = 0
      analyser.connect(descriptor.get.call(this)); this.__tapAnalyser = analyser; window.__tap.contexts.push(this)
    }
    return this.__tapAnalyser
  } })
  window.__f0 = () => {
    const result = { f0: 0, rms: 0 }
    // Pick the loudest graph (the one actually sounding), not the last context:
    // the saved take's silent transport must not overwrite the preview's F0.
    const contexts = (window.__tap?.contexts ?? []).filter((context) => context.__tapAnalyser)
    if (contexts.length === 0) {
      result.rmsDb = -180
      return result
    }
    let best = null
    let bestRms = 0
    for (const context of contexts) {
      const time = new Float32Array(context.__tapAnalyser.fftSize)
      context.__tapAnalyser.getFloatTimeDomainData(time)
      let sum = 0
      for (const value of time) sum += value * value
      const rms = Math.sqrt(sum / time.length)
      if (rms > bestRms) { bestRms = rms; best = { context, time } }
    }
    if (!best) {
      result.rmsDb = -180
      return result
    }
    result.rms = bestRms
    const { context, time } = best
    const minLag = Math.max(2, Math.floor(context.sampleRate / 900))
    const maxLag = Math.ceil(context.sampleRate / 65)
    let bestLag = 0
    let bestScore = 0
    for (let lag = minLag; lag <= maxLag && lag < time.length; lag++) {
      let dot = 0
      let energy = 0
      for (let index = 0; index + lag < time.length; index++) {
        const a = time[index]
        const b = time[index + lag]
        dot += a * b
        energy += a * a + b * b
      }
      const score = dot / Math.sqrt(energy + 1e-12)
      if (score > bestScore) { bestScore = score; bestLag = lag }
    }
    if (bestLag) result.f0 = context.sampleRate / bestLag
    result.rmsDb = 20 * Math.log10(Math.max(bestRms, 1e-9))
    return result
  }
})();`

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname === '/favicon.ico') {
    res.writeHead(204)
    res.end()
    return
  }
  if (url.pathname === '/') {
    const projectId = url.searchParams.get('project')
    const fixture = fixtureFor(projectId)
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      html,body{margin:0;height:100%;background:#15181e;color:#ecedf2}
      #root{position:relative;width:100%;height:675px;background:#15181e;color:#ecedf2;overflow:hidden}
    </style></head><body><div id="root"></div>
    <script>window.__FIXTURE=${JSON.stringify(fixture)};${AUDIO_TAP}</script>
    <script src="/bundle.js"></script></body></html>`
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
    return
  }
  if (url.pathname === '/bundle.js') {
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
    res.end(script)
    return
  }
  if (url.pathname.startsWith('/api/dsh-any-audio/')) {
    const suffix = url.pathname.replace('/api/dsh-any-audio', '')
    const ctx = {
      get: (key) => (key === 'workspaceRegistry' ? { list: () => [{ path: workspace }] } : undefined),
    }
    try {
      await handleClipBay(req, res, { url, method: req.method, path: suffix, ctx })
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: error.message }))
    }
    return
  }
  res.writeHead(404)
  res.end()
})

function fixtureFor(projectId) {
  const fixture = fixtures.get(projectId)
  if (!fixture) throw new Error(`no fixture for ${projectId}`)
  return fixture
}
const fixtures = new Map()
fixtures.set(longProject.project.id, {
  root: workspace,
  project: longProject.project,
  materials: longProject.materials,
  trackId: longProject.trackId,
  trackName: longProject.trackName,
  item: longProject.item,
})
fixtures.set(multiProject.project.id, {
  root: workspace,
  project: multiProject.project,
  materials: multiProject.materials,
  trackId: multiProject.trackId,
  trackName: multiProject.trackName,
  item: multiProject.item,
})

await new Promise((done) => server.listen(0, '127.0.0.1', done))
const serverPort = server.address().port
const serverUrl = `http://127.0.0.1:${serverPort}`

// A genuine old project is copied, never opened in place, so the roll's legacy
// path (no score) is exercised against real user material.
await test('旧版长句工程副本：真实旧工程复制后仍是只读旧素材，不伪造谱', async () => {
  if (!existsSync(legacySource)) {
    console.log(`     skip: 本机没有旧工程副本来源 ${legacySource}；真实长句/多句用例不受影响`)
    return
  }
  const target = join(workspace, '.anyaudio', 'projects', 'prj_gbb5f3pn')
  await cp(legacySource, target, { recursive: true })
  const index = await readMaterialIndex(workspace, 'prj_gbb5f3pn')
  const material = index.materials.find((entry) => entry.source?.snapshot) || index.materials[0]
  const response = await fetch(`http://127.0.0.1:${serverPort}/api/dsh-any-audio/clipbay/score?root=${encodeURIComponent(workspace)}&project=prj_gbb5f3pn&id=${material.id}`)
  const data = await response.json()
  assert.equal(data.ok, true)
  assert.equal(data.editable, false, 'old material has no score and must not pretend to')
  assert.ok(data.reasonCode === 'legacy-no-score' || data.reasonCode === 'snapshot-incomplete', data.reasonCode)
  evidence.legacyCopy = { projectId: 'prj_gbb5f3pn', materialId: material.id, editable: data.editable, reasonCode: data.reasonCode }
})

const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
})

/** Measure this take's F0 at a score time through the real audio graph. */
async function measureTake(page, atScoreSec) {
  // A sung syllable here is 0.54s; read while it is still sounding.
  const values = []
  // The first play of a session decodes the material first, so wait for the
  // graph to actually produce sound before reading (still within the note).
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    const value = await page.evaluate(() => window.__f0())
    values.push(value)
    if (value.rmsDb > -55) break
    await page.waitForTimeout(50)
  }
  for (let index = 0; index < 2; index++) {
    await page.waitForTimeout(50)
    values.push(await page.evaluate(() => window.__f0()))
  }
  const audible = values.filter((value) => value.rmsDb > -55)
  const list = audible.length ? audible : values
  list.sort((a, b) => a.f0 - b.f0)
  const median = list[Math.floor(list.length / 2)]
  return { f0: median.f0, rmsDb: Math.max(...values.map((value) => value.rmsDb)), atExact: atScoreSec }
}

async function openRollFor(projectId) {
  const page = await browser.newPage({ viewport: { width: 1550, height: 805 } })
  page.setDefaultTimeout(120000)
  const errors = []
  const renders = []
  let requestAt = 0
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().includes('/clipbay/score/render')) requestAt = Date.now()
  })
  page.on('response', async (response) => {
    if (response.request().method() !== 'POST' || !response.url().includes('/clipbay/score/render')) return
    let data = null
    try { data = await response.json() } catch { data = null }
    renders.push({ at: requestAt, ms: Date.now() - requestAt, data })
  })
  await page.goto(`${serverUrl}/?project=${projectId}`)
  await page.locator('[data-roll-overlay]').waitFor()
  await page.getByText('12 个音').waitFor()
  return { page, errors, renders }
}

const opened = { long: null, multi: null }

try {
  await test('旧版长句工程（绮萱真实重唱，一段长句）：拖高 5 个半音 + 改字后等待就绪再自动播放，从原音到新音频率一致变化', async () => {
    const { page, errors, renders } = await openRollFor(longProject.project.id)
    opened.long = page
    const canvas = await page.locator('[data-roll-canvas]').boundingBox()
    const view = JSON.parse(await page.locator('[data-roll-view]').getAttribute('data-roll-view'))
    const editor = createEditor({ ...longProject.score, materialId: longProject.material.id })
    const pitch = pitchRange(editor)
    const layout = layoutRoll({
      width: view.width, height: canvas.height, durationSec: view.durationSec,
      low: pitch.low, high: pitch.high, keyWidth: 0, view: { fromSec: view.fromSec, spanSec: view.spanSec },
    })
    const note = editor.notes[CHANGED_INDEX]
    const at = note.start + 0.12

    // 1. Current take at the changed note: the original pitch through the real graph.
    await setMode(page, 0, '当前演唱')
    await seekTo(page, at, layout)
    await page.getByRole('button', { name: '播放', exact: true }).click()
    const baseBrowser = await measureTake(page, at)
    await page.getByRole('button', { name: '停止', exact: true }).click()
    assert.ok(baseBrowser.rmsDb > -55, `the saved take is audible (${baseBrowser.rmsDb.toFixed(1)}dB)`)
    assert.ok(baseBrowser.f0 > 80 && baseBrowser.f0 < 700, `a plausible F0 (${baseBrowser.f0.toFixed(1)}Hz)`)

    // 2. Drag the note up 5 semitones and change its lyric without pressing Enter
    //    (clicking play must commit the still-focused lyric input first).
    await setMode(page, 2, '修改后演唱')
    // 停止会回到循环起点；重新定位到被改的那个音，等下的等待播放必须从这里起。
    await seekTo(page, at, layout)
    const rect = layout.noteRect(note)
    const fromX = canvas.x + rect.x + rect.width / 2
    const fromY = canvas.y + rect.y + rect.height / 2
    await page.mouse.move(fromX, fromY)
    await page.mouse.down()
    await page.mouse.move(fromX, fromY - layout.rowHeight * PITCH_SHIFT, { steps: 10 })
    await page.mouse.up()
    await page.locator('input[data-roll-lyric]').fill(CHANGED_LYRIC)
    const playClicked = Date.now()
    await page.getByRole('button', { name: '播放', exact: true }).click()
    const pending = await page.evaluate(() => ({
      pending: document.querySelector('[data-roll-overlay]')?.getAttribute('data-roll-pending-play'),
      hint: document.querySelector('[data-roll-waiting]')?.innerText ?? '',
      rms: window.__f0().rmsDb,
    }))
    assert.equal(pending.pending, '1')
    assert.ok(pending.hint.includes('最新声音'), pending.hint)
    // Real render takes seconds here: nothing may sound meanwhile.
    for (let index = 0; index < 3; index++) {
      const silent = await page.evaluate(() => window.__f0().rmsDb)
      assert.ok(silent < -65, `silent while Qixuan re-sings (${silent.toFixed(1)}dB)`)
      await page.waitForTimeout(120)
    }
    await page.waitForFunction(
      () => document.querySelector('[data-roll-overlay]')?.getAttribute('data-roll-pending-play') === '0'
        && [...document.querySelectorAll('button')].some((button) => button.innerText === '暂停'),
      null,
      { timeout: 120000 },
    )
    const waitMs = Date.now() - playClicked
    const browser = await measureTake(page, at)
    assert.ok(browser.rmsDb > -55, `the new take is audible (${browser.rmsDb.toFixed(1)}dB)`)
    const browserRatio = browser.f0 / baseBrowser.f0
    assert.ok(
      Math.abs(browserRatio - 2 ** (PITCH_SHIFT / 12)) < 0.14,
      `the browser plays the transposed take (${baseBrowser.f0.toFixed(1)} -> ${browser.f0.toFixed(1)}Hz, ratio ${browserRatio.toFixed(3)})`,
    )
    await page.getByRole('button', { name: '停止', exact: true }).click()

    // 3. Offline: the preview WAV must really contain a higher F0 and only the
    //    changed phrase may differ from the base take.
    assert.equal(renders.length, 1, 'one real render request')
    const response = renders[0].data
    assert.equal(response.unchanged, false)
    const previewPath = join(projectDir(workspace, longProject.project.id), '.resing', `${response.previewId}.wav`)
    const preview = parseWav(await readFile(previewPath))
    const base = parseWav(await readFile(join(projectDir(workspace, longProject.project.id), longProject.material.file)))
    const previewF0 = f0At(preview.channels, preview.sampleRate, at, 0.32)
    const baseF0 = f0At(base.channels, base.sampleRate, at, 0.32)
    assert.equal(response.notes[CHANGED_INDEX].midi, note.midi + PITCH_SHIFT, 'the drag reached the server')
    assert.equal(response.notes[CHANGED_INDEX].lyric, CHANGED_LYRIC, 'the still-focused lyric reached the server')
    const ratio = previewF0.f0 / baseF0.f0
    assert.ok(
      Math.abs(ratio - 2 ** (PITCH_SHIFT / 12)) < 0.12,
      `the re-sung WAV is transposed (${baseF0.f0.toFixed(1)} -> ${previewF0.f0.toFixed(1)}Hz, ratio ${ratio.toFixed(3)})`,
    )
    assert.equal(response.changedPhrases.length, 1, 'old-style long sentence = one affected phrase')
    const region = response.changedPhrases[0]
    // Outside that phrase the old take is copied sample by sample.
    const beforeDiff = maxDiff(base.channels, preview.channels, 0, region.startSec - 0.01, base.sampleRate)
    // The re-sung last phrase may have a longer release than the 0.25s tail the
    // score reserved, so allow its tail; everything beyond that is still the old
    // take sample by sample.
    const tailFrom = Math.min(base.durationSec, region.endSec + 1.5)
    const afterDiff = maxDiff(base.channels, preview.channels, tailFrom, base.durationSec, base.sampleRate)
    assert.equal(beforeDiff, 0, 'audio before the phrase is byte-identical')
    assert.equal(afterDiff, 0, 'audio after the new take’s release is byte-identical')
    evidence.projects.oldLong = {
      ...evidence.projects.oldLong,
      changedPhrase: region,
      baseF0: baseF0.f0,
      previewF0: previewF0.f0,
      ratio,
      browserBaseF0: baseBrowser.f0,
      browserPreviewF0: browser.f0,
      browserRatio,
      renderMs: renders[0].ms,
      waitMs,
      beforeDiff,
      afterDiff,
    }
    assert.ok(rmsBetween(preview.channels, preview.sampleRate, note.start, note.start + 0.4) > 0.005,
      'the re-sung phrase really contains audio')
    assert.equal(errors.length, 0, errors.join('\n'))
  })

  await test('新版多句：只重唱被改的那一句，另一句逐样本不变，播放链发新音高', async () => {
    const { page, errors, renders } = await openRollFor(multiProject.project.id)
    opened.multi = page
    const canvas = await page.locator('[data-roll-canvas]').boundingBox()
    const view = JSON.parse(await page.locator('[data-roll-view]').getAttribute('data-roll-view'))
    const editor = createEditor({ ...multiProject.score, materialId: multiProject.material.id })
    const pitch = pitchRange(editor)
    const layout = layoutRoll({
      width: view.width, height: canvas.height, durationSec: view.durationSec,
      low: pitch.low, high: pitch.high, keyWidth: 0, view: { fromSec: view.fromSec, spanSec: view.spanSec },
    })
    const note = editor.notes[CHANGED_INDEX]
    const at = note.start + 0.12

    await setMode(page, 0, '当前演唱')
    await seekTo(page, at, layout)
    await page.getByRole('button', { name: '播放', exact: true }).click()
    const baseBrowser = await measureTake(page, at)
    await page.getByRole('button', { name: '停止', exact: true }).click()
    assert.ok(baseBrowser.rmsDb > -55)

    await setMode(page, 2, '修改后演唱')
    await seekTo(page, at, layout)
    const rect = layout.noteRect(note)
    const fromX = canvas.x + rect.x + rect.width / 2
    const fromY = canvas.y + rect.y + rect.height / 2
    await page.mouse.move(fromX, fromY)
    await page.mouse.down()
    await page.mouse.move(fromX, fromY - layout.rowHeight * PITCH_SHIFT, { steps: 10 })
    await page.mouse.up()
    await page.locator('input[data-roll-lyric]').fill(CHANGED_LYRIC)
    const playClicked = Date.now()
    await page.getByRole('button', { name: '播放', exact: true }).click()
    assert.equal(await page.evaluate(() => document.querySelector('[data-roll-overlay]')?.getAttribute('data-roll-pending-play')), '1')
    await page.waitForFunction(
      () => document.querySelector('[data-roll-overlay]')?.getAttribute('data-roll-pending-play') === '0'
        && [...document.querySelectorAll('button')].some((button) => button.innerText === '暂停'),
      null,
      { timeout: 120000 },
    )
    const waitMs = Date.now() - playClicked
    const browser = await measureTake(page, at)
    const browserRatio = browser.f0 / baseBrowser.f0
    assert.ok(browser.rmsDb > -55, `the new take is audible (${browser.rmsDb.toFixed(1)}dB)`)
    assert.ok(
      Math.abs(browserRatio - 2 ** (PITCH_SHIFT / 12)) < 0.14,
      `the browser plays the transposed phrase (${baseBrowser.f0.toFixed(1)} -> ${browser.f0.toFixed(1)}Hz, ratio ${browserRatio.toFixed(3)})`,
    )
    await page.getByRole('button', { name: '停止', exact: true }).click()

    assert.equal(renders.length, 1, 'one real render request')
    const response = renders[0].data
    const previewPath = join(projectDir(workspace, multiProject.project.id), '.resing', `${response.previewId}.wav`)
    const preview = parseWav(await readFile(previewPath))
    const base = parseWav(await readFile(join(projectDir(workspace, multiProject.project.id), multiProject.material.file)))
    assert.equal(response.changedPhrases.length, 1, 'only the edited sentence is affected')
    const region = response.changedPhrases[0]
    assert.ok(region.startSec >= p2Start - 0.05, `only the second phrase re-sung (region ${region.startSec}-${region.endSec})`)
    // The first phrase is copied sample by sample.
    const firstPhraseDiff = maxDiff(base.channels, preview.channels, 0, p2Start - 0.35, base.sampleRate)
    assert.equal(firstPhraseDiff, 0, 'the untouched first phrase is byte-identical')
    const previewF0 = f0At(preview.channels, preview.sampleRate, at, 0.32)
    const baseF0 = f0At(base.channels, base.sampleRate, at, 0.32)
    assert.equal(response.notes[CHANGED_INDEX].midi, note.midi + PITCH_SHIFT, 'the drag reached the server')
    assert.equal(response.notes[CHANGED_INDEX].lyric, CHANGED_LYRIC, 'the still-focused lyric reached the server')
    const ratio = previewF0.f0 / baseF0.f0
    assert.ok(
      Math.abs(ratio - 2 ** (PITCH_SHIFT / 12)) < 0.12,
      `the re-sung phrase is transposed (${baseF0.f0.toFixed(1)} -> ${previewF0.f0.toFixed(1)}Hz, ratio ${ratio.toFixed(3)})`,
    )
    evidence.projects.newMulti = {
      ...evidence.projects.newMulti,
      changedPhrase: region,
      baseF0: baseF0.f0,
      previewF0: previewF0.f0,
      ratio,
      browserBaseF0: baseBrowser.f0,
      browserPreviewF0: browser.f0,
      browserRatio,
      renderMs: renders[0].ms,
      waitMs,
    }
    assert.equal(errors.length, 0, errors.join('\n'))
  })
} finally {
  for (const page of Object.values(opened)) await page?.close().catch(() => {})
  await browser.close()
  await new Promise((done) => server.close(done))
  await writeFile(join(root, 'test', 'out', 'roll-resing-real.json'), JSON.stringify(evidence, null, 2))
  await rm(scratch, { recursive: true, force: true })
}

console.log(`\n${passed}/${passed + failed} passed  (evidence: test/out/roll-resing-real.json)`)
if (failed) process.exitCode = 1

/** Move the roll's playhead by clicking the waveform at a score time. */
async function seekTo(page, scoreSec, layout) {
  const box = await page.locator('[data-roll-wave]').boundingBox()
  const fraction = (scoreSec - layout.viewFromSec) / layout.viewSpanSec
  await page.mouse.click(box.x + box.width * fraction, box.y + box.height / 2)
}
async function setMode(page, mode, name) {
  await page.getByRole('button', { name, exact: true }).click()
  const actual = await page.locator('[data-roll-overlay]').getAttribute('data-roll-mode')
  assert.equal(actual, String(mode))
}
