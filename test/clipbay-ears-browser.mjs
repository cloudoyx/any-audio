/**
 * 耳朵体检的真实浏览器实测：入口、发起、疑点定位。
 *
 * 用真实 Chromium 挂载**生产代码里的 ClipBayPanel**（不复制界面），工程列表和
 * 体检接口由路由拦截伪造，点击走真实事件。验证三件事：
 *  1. 标题栏里有「体检」入口，打开抽屉本身不发起分析；
 *  2. 点「开始体检」发出请求，结果按指标和疑点渲染；
 *  3. 点一条疑点，播放头定位到那条疑点的时间，抽屉不关。
 *
 * 依赖 playwright-core（不进 package.json，缺失时跳过）：
 *   npm install --no-save playwright-core
 * Run: node test/clipbay-ears-browser.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { encodeWav } from '../src/audio/wav.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const outDir = join(root, 'test', 'out')
let chromium
try {
  ({ chromium } = createRequire(import.meta.url)('playwright-core'))
} catch {
  console.log('clipbay-ears-browser: playwright-core is not installed; skipping (npm install --no-save playwright-core)')
  process.exit(0)
}

const candidates = [
  process.env.ROLL_CHROME,
  join(root, 'node_modules', 'chromium', 'chrome-win64', 'chrome.exe'),
  'C:\\Users\\Administrator\\AppData\\Local\\ms-playwright\\chromium-1217\\chrome-win64\\chrome.exe',
]
async function findChrome() {
  for (const candidate of candidates) {
    if (!candidate) continue
    try { await readdir(dirname(candidate)); return candidate } catch { /* next */ }
  }
  return null
}
const executablePath = await findChrome()
if (!executablePath) {
  console.log('clipbay-ears-browser: no Chromium found; skipping (set ROLL_CHROME)')
  process.exit(0)
}

const project = {
  id: 'prj_ears', name: '体检验证', sampleRate: 48000, durationSec: 40,
  tracks: [
    {
      id: 'trk_main', name: '主唱', category: 'sing', muted: false, solo: false,
      items: [{ id: 'itm_main', material: 'mat_main', startSec: 1, inSec: 0, outSec: 38, gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '主唱片段', fx: [] }],
    },
    {
      id: 'trk_bed', name: '伴奏', category: 'music', muted: false, solo: false,
      items: [{ id: 'itm_bed', material: 'mat_bed', startSec: 0, inSec: 0, outSec: 40, gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '伴奏', fx: [] }],
    },
  ],
}
const materials = [
  { id: 'mat_main', file: 'materials/mat_main.wav', durationSec: 38, kind: 'sing' },
  { id: 'mat_bed', file: 'materials/mat_bed.wav', durationSec: 40, kind: 'music' },
]

const CHECKUP = {
  label: '工程《体检验证》全混',
  origin: 'project',
  timeOrigin: 'project',
  timeOriginLabel: '工程秒（0 = 工程时间轴开头，与剪辑台一致）',
  range: { fromSec: 34, toSec: 36 },
  durationSec: 40,
  loudness: { integratedLufs: -14.2, ungatedLufs: -13.8, shortTermMaxLufs: -11.3, shortTermMaxAtSec: 35.1 },
  peaks: { samplePeakDb: -0.8, samplePeakAtSec: 34.6, truePeakDb: -0.6, truePeakMethod: '4x-oversampled', clipRuns: 0, firstClipAtSec: null },
  rmsDb: -17.4,
  channels: [
    { name: 'L', peakDb: -1.2, rmsDb: -17.3, dcOffset: 0 },
    { name: 'R', peakDb: -1.4, rmsDb: -17.5, dcOffset: 0 },
  ],
  balance: { balanceDb: 0.2, silentChannel: null, louder: 'balanced', correlation: 0.97 },
  silence: { count: 0, seconds: 0, longest: null },
  transients: [{ atSec: 34.6, levelDb: -3.1, riseDb: 22.4 }],
  findings: [
    {
      id: 'f1', kind: 'transient', severity: 'doubt', atSec: 34.6, range: '34–36s',
      fact: '34.6s 有一个孤立尖峰，比周围响 22.4 dB。',
      doubt: '可能是咔嗒声、爆音，也可能是有意的打击点或齿音；需要复听判断。',
      replay: { fromSec: 34.1, toSec: 35.1 },
    },
    {
      id: 'f2', kind: 'peak-headroom', severity: 'doubt', atSec: 34.6, range: '34–36s',
      fact: '采样峰值 -0.8 dBFS，离满刻度不足 0.5 dB。',
      doubt: '没发现贴顶，但再升一点就会削波。',
      replay: { fromSec: 33.6, toSec: 35.6 },
    },
  ],
  project: {
    id: 'prj_ears', name: '体检验证', modifiedAt: '2026-12-20T05:00:00Z', hasDraft: false, soloActive: false,
    selection: { trackIds: ['trk_main', 'trk_bed'], clipIds: [], explicitTracks: false, explicitClips: false, clipStartSec: null, clipEndSec: null },
    tracks: [
      { id: 'trk_main', name: '主唱', muted: false, solo: false, audible: true },
      { id: 'trk_bed', name: '伴奏', muted: false, solo: false, audible: true },
    ],
  },
  file: null,
  comparison: {
    otherLabel: '工程《体检验证》的素材 mat_bed（原始文件）',
    comparable: true,
    reason: null,
    window: { seconds: 2, main: { fromSec: 34, toSec: 36 }, other: { fromSec: 0, toSec: 2 } },
    alignment: {
      mode: 'start-aligned',
      sameOrigin: false,
      note: '两边时间原点不同：主版本从「工程 34 秒」起，对照版本从「文件 0 秒」起，按各自窗口起点对齐取 2 秒；对齐后的同一序号不等于同一条时间轴上的同一刻。',
    },
    differences: [
      { name: '积分响度', unit: 'LUFS', a: -14.2, b: -17.9, delta: -3.7, note: '响度差本身不是错。' },
      { name: '采样峰值', unit: 'dBFS', a: -0.8, b: -3.2, delta: -2.4, note: '峰值变化常来自音量或效果链。' },
    ],
    conditions: [
      { condition: '时间对齐', a: '工程秒 34s 起', b: '文件秒 0s 起', same: false },
      { condition: '对照窗口', a: '2s', b: '2s', same: true },
    ],
    limits: ['只对照对齐窗口内的 2 秒；这一窗口之外的差异没有算进来。', '响度变化说明"声音变了"，不能说明"变得更好"。'],
    findings: [],
  },
  warnings: [],
  report: '.anyaudio/ears/check-prj_ears-1737/checkup.md',
  data: '.anyaudio/ears/check-prj_ears-1737/checkup.json',
  outDir: '.anyaudio/ears/check-prj_ears-1737',
  reused: false,
  slice: false,
  seconds: 1.2,
}

const bundle = await build({
  stdin: {
    contents: `
      import * as React from 'react'
      import { createRoot } from 'react-dom/client'
      import { ClipBayPanel } from './src/client/clipbay/panel.js'
      const items = [{ id: 'w1', path: 'C:\\\\Workspace', name: 'Workspace', sessionIds: ['s1'] }]
      const useWorkspaces = (selector) => selector({ items })
      createRoot(document.getElementById('root')).render(React.createElement(ClipBayPanel, {
        useWorkspaces, sessionId: 's1', locale: 'zh-CN',
      }))
    `,
    resolveDir: root,
    sourcefile: 'clipbay-ears-probe.js',
    loader: 'js',
  },
  bundle: true, write: false, format: 'iife', platform: 'browser',
  define: { 'process.env.NODE_ENV': '"production"' },
})
const script = bundle.outputFiles[0].text

let passed = 0
let failed = 0
async function test(name, run) {
  try {
    await run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error.message}`)
  }
}

await mkdir(outDir, { recursive: true })
const browser = await chromium.launch({ executablePath, headless: true })
const page = await browser.newPage({ viewport: { width: 1400, height: 860 } })
page.setDefaultTimeout(15000)
const errors = []
page.on('pageerror', (error) => errors.push(error.message))
const checkupBodies = []
let checkupCalls = 0

await page.route('**/api/dsh-any-audio/**', async (route) => {
  const url = new URL(route.request().url())
  const suffix = url.pathname.replace('/api/dsh-any-audio', '')
  const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  if (suffix === '/clipbay/projects') {
    return json({
      ok: true,
      projects: [{
        id: project.id, name: project.name, durationSec: project.durationSec, trackCount: 2,
        materialCount: 2, hasVideo: false, hasDraft: false, modifiedAt: '2026-12-20T05:00:00Z', mtimeMs: Date.now(),
      }],
    })
  }
  if (suffix === '/clipbay/project') return json({ ok: true, project, materials })
  if (suffix === '/clipbay/draft') {
    if (route.request().method() === 'GET') return json({ ok: true, draft: null })
    return json({ ok: true })
  }
  if (suffix === '/clipbay/peaks') {
    return json({
      ok: true, bucketsPerSecond: 50,
      min: Array.from({ length: 400 }, (_, i) => -Math.abs(Math.sin(i / 7)) * 0.6),
      max: Array.from({ length: 400 }, (_, i) => Math.abs(Math.sin(i / 7)) * 0.6),
    })
  }
  if (suffix === '/clipbay/ears/checkup') {
    checkupCalls++
    checkupBodies.push(JSON.parse(route.request().postData() ?? '{}'))
    return json({ ok: true, checkup: CHECKUP })
  }
  if (suffix === '/clipbay/media') {
    // A real (silent) WAV: the mock must be decodable, or the transport reports a
    // decode error that has nothing to do with what this test is checking.
    const frames = Math.round(0.5 * 48000)
    const body = encodeWav({
      sampleRate: 48000,
      channels: [new Float32Array(frames), new Float32Array(frames)],
      bitDepth: 16,
    })
    return route.fulfill({ status: 200, contentType: 'audio/wav', body })
  }
  if (suffix === '/clipbay/render' || suffix === '/clipbay/score') return json({ ok: true })
  return json({ ok: true })
})

await page.setContent('<!doctype html><base href="http://ui.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2}#root{width:1400px;height:820px;background:#15181e;overflow:hidden}</style><div id="root"></div>')
await page.addScriptTag({ content: script })

await page.getByText('体检验证').first().waitFor()
await page.getByText('体检验证').first().click()
await page.getByRole('button', { name: '体检', exact: true }).waitFor()
await page.waitForTimeout(400)

await test('the title row carries a 体检 entry, and opening it measures nothing', async () => {
  assert.equal(checkupCalls, 0, 'opening the clip bay must not analyse anything')
  await page.getByRole('button', { name: '体检', exact: true }).click()
  await page.getByText('耳朵体检').waitFor()
  assert.equal(checkupCalls, 0, 'opening the drawer alone must not analyse anything')
  await page.screenshot({ path: join(outDir, 'ears-checkup-drawer.png') })
})

await test('with nothing selected the drawer offers the whole project only', async () => {
  await page.getByRole('button', { name: '整首工程' }).waitFor()
  assert.equal(await page.getByRole('button', { name: '选中的片段' }).count(), 0, 'no clip is selected')
  assert.equal(await page.getByRole('button', { name: '选中时间段的混音' }).count(), 0, 'no range is selected')
})

await test('the check runs on demand and shows measured facts', async () => {
  await page.getByRole('button', { name: '开始体检' }).click()
  await page.getByText('34.6s 有一个孤立尖峰，比周围响 22.4 dB。').waitFor()
  assert.equal(checkupCalls, 1, 'one click, one measurement')
  assert.equal(checkupBodies[0].project, project.id)
  assert.equal(checkupBodies[0].clips, undefined, 'the whole project was asked for')
  assert.equal(checkupBodies[0].range, undefined)
  await page.getByText('-14.2 LUFS').waitFor()
  await page.getByText('完整报告：').waitFor()
  await page.getByText('.anyaudio/ears/check-prj_ears-1737/checkup.md').waitFor()
  await page.screenshot({ path: join(outDir, 'ears-checkup-result.png') })
})

await test('the comparison shows its window, its differences and its limits', async () => {
  await page.getByText('版本对照').waitFor()
  await page.getByText('工程《体检验证》的素材 mat_bed（原始文件） · 同一窗口 2s').waitFor()
  await page.getByText('-14.2 → -17.9 LUFS（-3.7）').waitFor()
  await page.getByText('只对照对齐窗口内的 2 秒；这一窗口之外的差异没有算进来。').waitFor()
  await page.getByText('不一致的可比条件：时间对齐').waitFor()
  await page.getByText('对齐后的同一序号不等于同一条时间轴上的同一刻', { exact: false }).waitFor()
})

await test('clicking a finding says what will play, and switching scope clears the old report', async () => {
  const before = await page.getByText(/^\d:\d\d\.\d \/ /).first().textContent()
  assert.ok(/^0:0/.test(before.trim()), `playhead starts at the top: ${before}`)
  await page.getByText('34.6s 有一个孤立尖峰，比周围响 22.4 dB。').click()
  await page.waitForTimeout(300)
  const after = await page.getByText(/^\d:\d\d\.\d \/ /).first().textContent()
  assert.ok(after.trim().startsWith('0:34.1'), `the playhead went to the finding's replay start: ${after}`)
  await page.getByText('耳朵体检').waitFor()
  await page.getByText('试听 34.1–35.1s：播放剪辑台当前混音', { exact: false }).waitFor()
  await page.screenshot({ path: join(outDir, 'ears-checkup-locate.png') })
  // Choosing another scope must not leave the previous answer on screen.
  await page.getByRole('button', { name: '整首工程' }).click()
  await page.waitForTimeout(120)
  assert.equal(await page.getByText('34.6s 有一个孤立尖峰，比周围响 22.4 dB。').count(), 0, 'the old result is gone')
  assert.equal(await page.getByText('版本对照').count(), 0, 'and so is its comparison')
})

await test('a selected clip becomes the default scope for the next check', async () => {
  await page.getByRole('button', { name: '关闭' }).click()
  await page.getByText('主唱片段').click({ force: true })
  await page.getByRole('button', { name: '体检', exact: true }).click()
  await page.getByRole('button', { name: '选中的片段' }).waitFor()
  await page.getByRole('button', { name: '开始体检' }).click()
  await page.waitForFunction(() => true)
  await page.getByText('34.6s 有一个孤立尖峰，比周围响 22.4 dB。').waitFor()
  const last = checkupBodies[checkupBodies.length - 1]
  assert.deepEqual(last.clips, ['itm_main'], 'the selected clip was asked for')
})

await test('a selected time range is offered and sent as a range', async () => {
  const rangeBundle = await build({
    stdin: {
      contents: `
        import * as React from 'react'
        import { createRoot } from 'react-dom/client'
        import { EarsPanel } from './src/client/clipbay/ears-panel.js'
        const transport = {
          playing: false, positionSec: 0,
          seek(seconds) { globalThis.__calls.push(['seek', seconds]) },
          play(seconds) { globalThis.__calls.push(['play', seconds]) },
          pause() { globalThis.__calls.push(['pause']) },
        }
        globalThis.__calls = []
        createRoot(document.getElementById('range-root')).render(React.createElement(EarsPanel, {
          open: true, onClose() {}, root: 'C:\\\\Workspace', projectId: 'prj_ears',
          project: { id: 'prj_ears', name: '体检验证', tracks: [] }, materials: [],
          selection: null, range: { trackId: 'trk_main', fromSec: 34, toSec: 36 }, transport, dirty: false,
        }))
      `,
      resolveDir: root,
      sourcefile: 'ears-range-probe.js',
      loader: 'js',
    },
    bundle: true, write: false, format: 'iife', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const rangePage = await browser.newPage({ viewport: { width: 900, height: 700 } })
  await rangePage.route('**/api/dsh-any-audio/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/clipbay/ears/checkup')) {
      checkupBodies.push(JSON.parse(route.request().postData() ?? '{}'))
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, checkup: CHECKUP }) })
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' })
  })
  await rangePage.setContent('<!doctype html><base href="http://ui.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2}#range-root{position:relative;width:900px;height:680px}</style><div id="range-root"></div>')
  await rangePage.addScriptTag({ content: rangeBundle.outputFiles[0].text })
  await rangePage.getByRole('button', { name: '选中时间段的混音' }).click()
  await rangePage.getByRole('button', { name: '开始体检' }).click()
  await rangePage.getByText('耳朵体检').waitFor()
  await rangePage.waitForFunction(() => document.body.innerText.includes('LUFS'))
  const last = checkupBodies[checkupBodies.length - 1]
  assert.deepEqual(last.range, { startSec: 34, endSec: 36 }, 'the selected range travels with the request')
  await rangePage.screenshot({ path: join(outDir, 'ears-checkup-range.png') })
  await rangePage.close()
})

await test('a check of a material cannot be located on the timeline, and says so', async () => {
  const materialBundle = await build({
    stdin: {
      contents: `
        import * as React from 'react'
        import { createRoot } from 'react-dom/client'
        import { EarsPanel } from './src/client/clipbay/ears-panel.js'
        globalThis.__calls = []
        const transport = {
          playing: false, positionSec: 0,
          seek(seconds) { globalThis.__calls.push(['seek', seconds]) },
          play(seconds) { globalThis.__calls.push(['play', seconds]) },
          pause() { globalThis.__calls.push(['pause']) },
        }
        createRoot(document.getElementById('material-root')).render(React.createElement(EarsPanel, {
          open: true, onClose() {}, root: 'C:\\\\Workspace', projectId: 'prj_ears',
          project: { id: 'prj_ears', name: '体检验证', tracks: [] }, materials: [],
          selection: null, range: null, transport, dirty: true,
        }))
      `,
      resolveDir: root,
      sourcefile: 'ears-material-probe.js',
      loader: 'js',
    },
    bundle: true, write: false, format: 'iife', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  const materialPage = await browser.newPage({ viewport: { width: 900, height: 700 } })
  await materialPage.route('**/api/dsh-any-audio/**', async (route) => {
    const url = new URL(route.request().url())
    if (url.pathname.endsWith('/clipbay/ears/checkup')) {
      const material = {
        ...CHECKUP,
        origin: 'material',
        timeOrigin: 'file',
        timeOriginLabel: '素材秒（0 = 这个素材文件的开头）',
        comparison: null,
      }
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, checkup: material }) })
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' })
  })
  await materialPage.setContent('<!doctype html><base href="http://ui.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2}#material-root{position:relative;width:900px;height:680px}</style><div id="material-root"></div>')
  await materialPage.addScriptTag({ content: materialBundle.outputFiles[0].text })
  await materialPage.getByRole('button', { name: '开始体检' }).click()
  await materialPage.getByText('34.6s 有一个孤立尖峰，比周围响 22.4 dB。').waitFor()
  await materialPage.getByText('这一条不在工程时间轴上（素材/文件），剪辑台无法定位到这里。').first().waitFor()
  await materialPage.getByText('34.6s 有一个孤立尖峰，比周围响 22.4 dB。').click()
  await materialPage.waitForTimeout(250)
  const calls = await materialPage.evaluate(() => globalThis.__calls)
  assert.deepEqual(calls, [], 'nothing was played: the finding is not on the timeline')
  await materialPage.close()
})

await test('no page error escaped during the run', async () => {
  assert.deepEqual(errors, [])
})

await browser.close()
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)

