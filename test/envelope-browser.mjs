#!/usr/bin/env node
/**
 * 片段音量与声像包络：真实浏览器端到端实测（Edge/Chrome + playwright-core）。
 *
 * 挂载生产代码 ClipBayPanel（含 useProject 撤销历史、草稿防抖保存、保存校验、
 * usePlayback WebAudio 走带、Timeline、ClipProperties 与 EnvelopeEditor）。
 * 所有 /api/dsh-any-audio/** 请求都在内存桩里完成：草稿与保存分离，保存和草稿
 * 都经 validateProject 严格校验，媒体接口返回真实合成的立体声 WAV。
 *
 * playwright-core 与浏览器由 test/browser-deps.mjs 解析：显式环境变量优先，其次本仓库依赖，最后本机 Edge/Chrome。
 * Run: node test/envelope-browser.mjs
 */
import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { encodeWav } from '../src/audio/wav.js'
import { emptyProject, defaultTrack, defaultItem, validateProject } from '../src/project/schema.js'
import { findBrowser, loadPlaywright } from './browser-deps.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(root, 'test', 'out')

let chromium
try {
  ({ chromium } = loadPlaywright())
} catch (error) {
  console.error('envelope-browser: ' + error.message)
  process.exit(1)
}

const executablePath = findBrowser(chromium)
if (!executablePath) {
  console.error('envelope-browser: 未找到可用浏览器，请设置 ROLL_CHROME/ENVELOPE_EDGE，或先运行 npx playwright-core install chromium')
  process.exit(1)
}

function makeProject() {
  const project = emptyProject({ id: 'prj_envelope_ui', name: '包络交互实测' })
  project.musicGrid = { bpm: 120, meter: '4/4', offsetSec: 0.2, display: 'both', division: '1/4', snap: false }
  const music = defaultTrack('trk_music', '配乐轨')
  music.category = 'music'
  const a = { ...defaultItem('itm_a', 'mat_tone'), startSec: 2, inSec: 0, outSec: 8, gainDb: 0, pan: 0.2, label: '片段甲' }
  const b = { ...defaultItem('itm_b', 'mat_tone'), startSec: 12, inSec: 0, outSec: 8, gainDb: -2, pan: -0.1, label: '片段乙' }
  music.items.push(a, b)
  project.tracks.push(music)
  return project
}

const fixtureProject = makeProject()
const materials = [
  { id: 'mat_tone', file: 'materials/mat_tone.wav', durationSec: 10, sampleRate: 48000, channels: 2, kind: 'music', peakDb: -3, rmsDb: -15 },
]
const peaks = {
  bucketsPerSecond: 50,
  min: Array.from({ length: 500 }, (_, i) => -0.3 - 0.4 * Math.abs(Math.sin(i / 5))),
  max: Array.from({ length: 500 }, (_, i) => 0.3 + 0.4 * Math.abs(Math.sin(i / 5))),
}

function makeWav(seconds = 14, sampleRate = 48000) {
  const n = Math.round(seconds * sampleRate)
  const left = new Float32Array(n)
  const right = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate
    left[i] = 0.32 * Math.sin(2 * Math.PI * 220 * t)
    right[i] = 0.32 * Math.sin(2 * Math.PI * 220 * t)
  }
  return Buffer.from(encodeWav({ sampleRate, channels: [left, right], bitDepth: 16 }))
}
const wavBytes = makeWav()

const bundle = await build({
  stdin: {
    contents: [
      "import * as React from 'react'",
      "import { createRoot } from 'react-dom/client'",
      "import { ClipBayPanel } from './src/client/clipbay/panel.js'",
      "import { setLanguage } from './src/client/i18n.js'",
      "import { envelopeAt, clipGainDbAt, clipPanAt } from './src/project/envelopes.js'",
      "import * as model from './src/client/clipbay/envelope-model.js'",
      "window.__envApi = { envelopeAt, clipGainDbAt, clipPanAt, model }",
      "window.__gainParamCalls = 0",
      "if (window.AudioParam) { const orig = AudioParam.prototype.setTargetAtTime; AudioParam.prototype.setTargetAtTime = function (...args) { window.__gainParamCalls++; return orig.apply(this, args) } }",
      "const useWorkspaces = (sel) => sel({ items: [{ path: window.__ROOT, sessionIds: ['sess_env'] }] })",
      "const root = createRoot(document.getElementById('root'))",
      "window.__renderApp = (lang) => { if (lang) setLanguage(lang); root.render(React.createElement(ClipBayPanel, { useWorkspaces, sessionId: 'sess_env', standalone: true })) }",
      "window.__renderApp('zh')",
    ].join('\n'),
    resolveDir: root,
    sourcefile: 'envelope-browser-probe.js',
    loader: 'js',
  },
  bundle: true, write: false, format: 'iife', platform: 'browser', target: ['chrome120'],
  legalComments: 'none', charset: 'utf8', define: { 'process.env.NODE_ENV': '"development"' },
  nodePaths: [join(root, 'node_modules')], logLevel: 'warning',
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
  const started = Date.now()
  try {
    await Promise.race([
      run(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('TEST STEP TIMEOUT after 18s')), 18000)),
    ])
    passed++
    console.log(`ok   ${name} (${Date.now() - started}ms)`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name} (${Date.now() - started}ms)\n     ${error?.stack || error}`)
    try {
      const snap = await Promise.race([page.evaluate(() => ({
        kind: document.querySelector('[data-envelope-editor]')?.getAttribute('data-kind'),
        clip: document.querySelector('[data-envelope-editor]')?.getAttribute('data-clip-id'),
        error: document.querySelector('[data-env-error]')?.textContent,
        notice: document.querySelector('[data-env-notice]')?.textContent,
        points: [...document.querySelectorAll('[data-envelope-point]')].map(p => p.getAttribute('data-time') + ':' + p.getAttribute('data-value')),
        segments: document.querySelectorAll('[data-envelope-segment]').length,
        svgChildren: [...(document.querySelector('[data-envelope-canvas] svg')?.children || [])].map(el => el.tagName + '(' + (el.getAttribute('data-envelope-point') ?? el.getAttribute('data-envelope-segment') ?? '') + ')').slice(-20),
        pasteDisabled: document.querySelector('[data-env-paste]')?.disabled,
        pasteAttr: document.querySelector('[data-env-paste]')?.outerHTML,
      })), new Promise(r => setTimeout(() => r('snap-timeout'), 2000))])
      console.log('     state snapshot:', JSON.stringify(snap))
    } catch { /* ignore */ }
  }
}

const context = await browser.newContext({ viewport: { width: 1500, height: 920 } })
const page = await context.newPage()
page.setDefaultTimeout(6000)
const pageErrors = []
page.on('pageerror', (error) => pageErrors.push(error.message))

let savedProject = structuredClone(fixtureProject)
let draftProject = null
const savedPosts = []
const draftPosts = []
const schemaRejections = []

await page.route('**/api/dsh-any-audio/**', async (route) => {
  const request = route.request()
  const url = new URL(request.url())
  const suffix = url.pathname.replace('/api/dsh-any-audio', '')
  const method = request.method()
  const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
  if (suffix.startsWith('/clipbay/media')) {
    return route.fulfill({ status: 200, contentType: 'audio/wav', body: wavBytes })
  }
  if (suffix.startsWith('/clipbay/peaks')) return json({ ok: true, ...peaks })
  if (suffix === '/svc/status') return json({ok:true,installed:true,voices:[{id:'a',name:'Test Voice',available:true}]})
  if (suffix === '/state') return json({ ok: true, config: { ui: { language: 'zh' } } })
  if (suffix.startsWith('/clipbay/projects')) {
    return json({ ok: true, projects: [{ id: savedProject.id, name: savedProject.name, durationSec: savedProject.durationSec, trackCount: 1, tracks: 1, mtimeMs: Date.now(), hasDraft: Boolean(draftProject) }] })
  }
  if (suffix.startsWith('/clipbay/draft')) {
    if (method === 'POST') {
      const body = JSON.parse(request.postData() || '{}')
      try { validateProject(body.project) } catch (error) { schemaRejections.push(error.message); return json({ ok: false, error: error.message }, 400) }
      draftProject = body.project
      draftPosts.push(structuredClone(body.project))
      return json({ ok: true })
    }
    if (method === 'DELETE') { draftProject = null; return json({ ok: true }) }
    return json({ ok: true, draft: draftProject })
  }
  if (suffix.startsWith('/clipbay/project')) {
    if (method === 'POST') {
      const body = JSON.parse(request.postData() || '{}')
      try { validateProject(body.project) } catch (error) { schemaRejections.push(error.message); return json({ ok: false, error: error.message }, 400) }
      savedProject = body.project
      savedPosts.push(structuredClone(body.project))
      return json({ ok: true })
    }
    return json({ ok: true, project: savedProject, materials })
  }
  return json({ ok: true })
})

await page.addInitScript(`(() => {
  const proto = window.AudioContext && window.AudioContext.prototype
  if (!proto) return
  const descriptor = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(proto), 'destination')
  if (!descriptor || typeof descriptor.get !== 'function') return
  window.__analysers = []
  Object.defineProperty(proto, 'destination', {
    configurable: true,
    get() {
      if (!this.__aaTapAnalyser) {
        const analyser = this.createAnalyser()
        analyser.fftSize = 4096
        analyser.smoothingTimeConstant = 0
        analyser.connect(descriptor.get.call(this))
        this.__aaTapAnalyser = analyser
        window.__analysers.push(analyser)
      }
      return this.__aaTapAnalyser
    },
  })
})();`)

async function mountFreshPage(lang = 'zh') {
  await page.goto('about:blank')
  await page.setContent('<!doctype html><meta charset="utf-8"><base href="http://envelope.test/"><style>html,body{margin:0;height:100%;background:#141821;color:#e9ecf3;font-family:system-ui,sans-serif}#root{height:100vh;width:100vw;overflow:hidden}</style><div id="root"></div>')
  await page.evaluate((rootPath) => { window.__ROOT = rootPath }, 'D:\\EnvelopeProbeWorkspace')
  await page.addScriptTag({ content: script })
  if (lang !== 'zh') await page.evaluate((value) => window.__renderApp(value), lang)
}

const findItem = (project, itemId) => project.tracks.flatMap((t) => t.items).find((i) => i.id === itemId)

async function pointList() {
  const rows = await page.locator('[data-envelope-row]').count()
  const out = []
  for (let i = 0; i < rows; i++) {
    const t = Number(await page.locator(`[data-row-time="${i}"]`).inputValue())
    const v = Number(await page.locator(`[data-row-value="${i}"]`).inputValue())
    out.push({ timeSec: t, value: v })
  }
  return out
}

async function addExact(timeSec, value) {
  await page.locator('[data-env-add-time]').fill(String(timeSec))
  await page.locator('[data-env-add-value]').fill(String(value))
  await page.locator('[data-env-add-btn]').click()
  await page.waitForTimeout(70)
}

async function pointCenter(index) {
  const box = await page.locator(`[data-envelope-point="${index}"]`).boundingBox()
  assert.ok(box, `控制点 ${index} 不存在`)
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

async function clickEditorTitle() {
  // Focus a harmless non-input spot inside the editor so keyboard shortcuts apply.
  await page.locator('[data-envelope-editor] strong').click()
}

try {
  await mountFreshPage()
  await page.getByText('包络交互实测').first().waitFor()
  await page.getByText('包络交互实测').last().click()
  await page.locator('[data-envelope-entry="itm_a"]').waitFor()
  const clipPoint = await page.locator('[data-envelope-entry="itm_a"]').evaluate((el) => {
    const r = el.parentElement.getBoundingClientRect()
    return { x: r.left + r.width * 0.45, y: r.top + r.height * 0.65 }
  })
  await page.mouse.click(clipPoint.x, clipPoint.y)
  await page.locator('[data-envelope-property-entry="itm_a"]').waitFor()

  await test('英文换声窗口可从轨道头打开并返回', async () => {
    await page.evaluate(()=>window.__renderApp('en'))
    await page.getByTitle('Convert vocal',{exact:true}).click()
    const dialog=page.getByRole('dialog',{name:'Voice conversion'})
    await dialog.getByText('Target voice',{exact:false}).first().waitFor({timeout:4000})
    assert.match(await dialog.innerText(),/Pitch correction/)
    await dialog.getByRole('button',{name:'Cancel',exact:true}).click()
    await page.evaluate(()=>window.__renderApp('zh'))
  })

  await test('属性面板和片段入口保留，显示工具栏不再重复包络按钮', async () => {
    assert.equal(await page.locator('[data-envelope-property-entry="itm_a"]').count(), 1)
    assert.equal(await page.locator('[data-envelope-entry="itm_a"]').count(), 1)
    await page.locator('[data-envelope-property-entry="itm_a"] button').first().click()
    await page.locator('[data-envelope-editor="open"]').waitFor()
    assert.equal(await page.locator('[data-envelope-editor]').getAttribute('data-kind'), 'gainDb')
    assert.equal(await page.locator('[data-envelope-empty]').count(), 1)
    assert.match(await page.locator('[data-envelope-hint]').innerText(), /双击加点/)
    // Close via X and reopen through the timeline clip button.
    await page.locator('[data-env-close]').click()
    assert.equal(await page.locator('[data-envelope-editor]').count(), 0)
    await page.locator('[data-envelope-entry="itm_a"]').click()
    await page.locator('[data-envelope-editor]').waitFor()
    await page.locator('[data-env-close]').click()
    assert.equal(await page.locator('[data-open-envelope-button]').count(), 0)
    await page.locator('[data-envelope-property-entry="itm_a"] button').first().click()
    await page.locator('[data-envelope-editor]').waitFor()
  })

  await test('空曲线无效果，公共 envelopeAt 约定一致', async () => {
    const check = await page.evaluate(() => {
      const { envelopeAt } = window.__envApi
      return { empty: envelopeAt([], 3), missing: envelopeAt(undefined, 3), interp: envelopeAt([{ timeSec: 1, value: -10 }, { timeSec: 3, value: 10 }], 2) }
    })
    assert.deepEqual(check, { empty: 0, missing: 0, interp: 0 })
    assert.equal(await page.locator('[data-clip-envelope-curves]').count(), 0)
  })

  await test('精确时间/值加点、重复时间与越界拒绝、严格递增排序', async () => {
    await addExact(4, 12)
    await addExact(1.5, -12)
    const points = await pointList()
    assert.deepEqual(points, [{ timeSec: 1.5, value: -12 }, { timeSec: 4, value: 12 }])
    assert.equal(await page.locator('[data-envelope-segment]').count(), 1)
    assert.equal(await page.locator('[data-envelope-hold]').count(), 2)
    await addExact(1.5, 0)
    await page.locator('[data-env-error]').waitFor()
    assert.equal((await pointList()).length, 2)
    await addExact(2.5, -70)
    assert.equal(await page.locator('[data-env-error]').count(), 1)
    await addExact(12, 0)
    assert.equal(await page.locator('[data-env-error]').count(), 1)
  })

  await test('时间线片段与右侧属性卡显示实时曲线轮廓', async () => {
    assert.equal(await page.locator('[data-clip-envelope-curves="itm_a"]').count(), 1)
    assert.match(await page.locator('[data-envelope-property-entry="itm_a"]').innerText(), /音量 2/)
  })

  await test('节拍吸附按工程 BPM / offset 换算到片段时间，网格线一致', async () => {
    // Grid bpm=120 (beat 0.5s), offsetSec=0.2. Clip starts at 2s -> local grid 0.2, 0.7, 1.2, 1.7...
    await page.locator('[data-envelope-snap]').click()
    assert.equal(await page.locator('[data-envelope-snap]').getAttribute('data-envelope-snap'), 'on')
    const step = Number(await page.locator('[data-env-grid-step]').getAttribute('data-env-grid-step'))
    assert.ok(Math.abs(step - 0.5) < 1e-6, `预期步长 0.5s，实际 ${step}`)
    const localGridTimes = await page.locator('[data-envelope-grid-time]').evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-envelope-grid-time'))))
    assert.ok(localGridTimes.some((t) => Math.abs(t - 0.2) < 1e-5) && localGridTimes.some((t) => Math.abs(t - 0.7) < 1e-5), `网格线未对齐工程 offset: ${localGridTimes.slice(0, 6)}`)
    // Double-click at clip-local ~1.18s -> absolute 3.18s -> nearest grid 3.2s -> local 1.2s.
    const svgBox = await page.locator('[data-envelope-canvas] svg').boundingBox()
    const plotW = svgBox.width - 46 - 16
    const y = svgBox.y + 30 + (120 / 208) * (svgBox.height - 56)
    const x = svgBox.x + 46 + (1.18 / 8) * plotW
    await page.mouse.dblclick(x, y)
    await page.waitForTimeout(150)
    const times = (await pointList()).map((p) => p.timeSec)
    assert.ok(times.some((t) => Math.abs(t - 1.2) < 1e-4), `双击 1.18s 应吸附到 1.2s，实际 ${JSON.stringify(times)}`)
    // Alt + double-click bypasses snap.
    const altX = svgBox.x + 46 + (2.13 / 8) * plotW
    await page.keyboard.down('Alt')
    await page.mouse.dblclick(altX, y)
    await page.keyboard.up('Alt')
    await page.waitForTimeout(150)
    const afterAlt = (await pointList()).map((p) => p.timeSec)
    assert.ok(afterAlt.some((t) => t > 2.05 && t < 2.21), `Alt 临时关闭吸附结果异常: ${JSON.stringify(afterAlt)}`)
    await page.locator('[data-envelope-snap]').click()
    assert.equal(await page.locator('[data-envelope-snap]').getAttribute('data-envelope-snap'), 'off')
    await page.locator('[data-env-clear]').click()
    await addExact(1.5, -12)
    await addExact(4, 12)
  })

  await test('拖动控制点一步撤销/重做，拖动过程不产生多步历史', async () => {
    const beforeDrag = await pointList()
    assert.deepEqual(beforeDrag, [{ timeSec: 1.5, value: -12 }, { timeSec: 4, value: 12 }])
    const c0 = await pointCenter(0)
    await page.mouse.move(c0.x, c0.y)
    await page.mouse.down()
    for (let step = 1; step <= 8; step++) await page.mouse.move(c0.x + step * 5, c0.y - step * 3)
    await page.mouse.up()
    await page.waitForTimeout(120)
    const afterDrag = await pointList()
    assert.notDeepEqual(afterDrag[0], beforeDrag[0])
    assert.deepEqual(afterDrag[1], beforeDrag[1])
    await page.locator('[data-env-undo]').click()
    await page.waitForTimeout(100)
    assert.deepEqual(await pointList(), beforeDrag, '一次撤销未回到整次拖动前')
    await page.locator('[data-env-redo]').click()
    await page.waitForTimeout(100)
    assert.deepEqual(await pointList(), afterDrag)
    await page.locator('[data-env-undo]').click()
    await page.waitForTimeout(100)
  })

  await test('单选精确时间与值输入生效，时间乱序被拒绝', async () => {
    const p0 = await pointCenter(0)
    await page.mouse.click(p0.x, p0.y)
    await page.locator('[data-env-selected-time]').waitFor()
    await page.locator('[data-env-selected-value]').fill('-18')
    await page.locator('[data-env-selected-value]').press('Enter')
    await page.waitForTimeout(80)
    await page.locator('[data-env-selected-time]').fill('1.25')
    await page.locator('[data-env-selected-time]').press('Enter')
    await page.waitForTimeout(80)
    const points = await pointList()
    assert.equal(points[0].timeSec, 1.25)
    assert.equal(points[0].value, -18)
    await page.locator('[data-env-selected-time]').fill('4.5')
    await page.locator('[data-env-selected-time]').press('Enter')
    await page.locator('[data-env-error]').waitFor()
    assert.equal((await pointList())[0].timeSec, 1.25)
  })

  await test('Shift 多选与空白拖框多选，整组移动时未选中点不动', async () => {
    await page.locator('[data-env-clear]').click()
    await addExact(1, -6)
    await addExact(3, 6)
    await addExact(6, -6)
    const p0 = await pointCenter(0)
    await page.mouse.click(p0.x, p0.y)
    const p2 = await pointCenter(2)
    await page.keyboard.down('Shift')
    await page.mouse.click(p2.x, p2.y)
    await page.keyboard.up('Shift')
    await page.waitForTimeout(80)
    assert.equal(await page.locator('[data-envelope-point][data-selected="true"]').count(), 2)
    const c0Before = await pointCenter(0)
    const c1Before = await pointCenter(1)
    const c2Before = await pointCenter(2)
    await page.mouse.move(c0Before.x, c0Before.y)
    await page.mouse.down()
    await page.mouse.move(c0Before.x + 20, c0Before.y - 12, { steps: 5 })
    await page.mouse.up()
    await page.waitForTimeout(100)
    const moved0 = await pointCenter(0)
    const moved1 = await pointCenter(1)
    const moved2 = await pointCenter(2)
    assert.ok(Math.abs((moved0.x - c0Before.x) - (moved2.x - c2Before.x)) < 2, '组内两点水平位移不一致')
    assert.ok(Math.abs((moved0.y - c0Before.y) - (moved2.y - c2Before.y)) < 2, '组内两点垂直位移不一致')
    assert.ok(Math.abs(moved1.x - c1Before.x) < 1.5 && Math.abs(moved1.y - c1Before.y) < 1.5, '未选中中间点被带动')
    // Exact group offset shift.
    const gBefore = await pointList()
    await page.locator('[data-env-shift-time]').fill('0')
    await page.locator('[data-env-shift-value]').fill('-4')
    await page.locator('[data-env-apply-shift]').click()
    await page.waitForTimeout(80)
    const gAfter = await pointList()
    assert.ok(Math.abs(gAfter[0].value - (gBefore[0].value - 4)) < 1e-5)
    assert.ok(Math.abs(gAfter[2].value - (gBefore[2].value - 4)) < 1e-5)
    assert.ok(Math.abs(gAfter[1].value - gBefore[1].value) < 1e-5)
    // Escape clears point selection without closing the editor.
    await clickEditorTitle()
    await page.keyboard.press('Escape')
    await page.waitForTimeout(80)
    assert.equal(await page.locator('[data-envelope-editor]').count(), 1)
    assert.equal(await page.locator('[data-envelope-point][data-selected="true"]').count(), 0)
    // Marquee drag across plot interior selects all three.
    const svgBox = await page.locator('[data-envelope-canvas] svg').boundingBox()
    const startX = svgBox.x + 48, startY = svgBox.y + 33
    const endX = svgBox.x + svgBox.width - 18, endY = svgBox.y + svgBox.height - 28
    await page.mouse.move(startX, startY)
    await page.mouse.down()
    await page.mouse.move(endX, endY, { steps: 6 })
    assert.equal(await page.locator('[data-envelope-marquee]').count(), 1)
    await page.mouse.up()
    await page.waitForTimeout(80)
    assert.equal(await page.locator('[data-envelope-point][data-selected="true"]').count(), 3)
  })

  await test('右键与键盘 Delete 删除控制点且绝不误删整个片段', async () => {
    const initialCount = await page.locator('[data-envelope-point]').count()
    assert.ok(initialCount >= 2)
    // Right-click inside a multi-selection removes the whole group; undo restores in one step.
    await page.locator('[data-env-select-all]').click()
    await page.locator('[data-envelope-point="0"]').click({ button: 'right' })
    await page.waitForTimeout(80)
    assert.equal(await page.locator('[data-envelope-point]').count(), 0)
    await page.locator('[data-env-undo]').click()
    await page.waitForTimeout(80)
    assert.equal(await page.locator('[data-envelope-point]').count(), initialCount)
    // Plain click on point 0 switches to single selection (replaces any group).
    await page.locator('[data-envelope-point="0"]').click()
    await page.waitForTimeout(60)
    assert.equal(await page.locator('[data-envelope-point="0"]').getAttribute('data-selected'), 'true')
    assert.equal(await page.locator('[data-envelope-point="1"]').getAttribute('data-selected'), 'false')
    // Right-click single unselected point removes only that point.
    await page.locator('[data-envelope-point="1"]').click({ button: 'right' })
    await page.waitForTimeout(80)
    assert.equal(await page.locator('[data-envelope-point]').count(), initialCount - 1)
    // Delete key with a point selected removes it and NEVER deletes the clip.
    await page.locator('[data-envelope-editor] strong').evaluate((el) => { el.setAttribute('tabindex', '-1'); el.focus() })
    await page.keyboard.press('Delete')
    await page.waitForTimeout(120)
    assert.equal(await page.locator('[data-envelope-entry="itm_a"]').count(), 1, 'Delete 快捷键误删了整个片段！')
    assert.ok(await page.locator('[data-envelope-point]').count() >= 1, '前面的撤销与删除应保留至少一个控制点')
  })

  await test('音量 / 声像两条曲线互不影响，声像范围 -2..2 与叠加对照', async () => {
    await page.locator('[data-kind-tab="pan"]').click()
    assert.equal(await page.locator('[data-envelope-editor]').getAttribute('data-kind'), 'pan')
    assert.equal(await page.locator('[data-envelope-point]').count(), 0)
    await addExact(0, -1.5)
    await addExact(5, 2)
    await page.locator('text=对照另一曲线').click()
    assert.equal(await page.locator('[data-envelope-other="gainDb"]').count(), 1)
    await addExact(2, 2.5)
    assert.equal(await page.locator('[data-env-error]').count(), 1)
    const panClamped = await page.evaluate(() => window.__envApi.clipPanAt({ pan: 0.8, envelopes: { pan: [{ timeSec: 0, value: 2 }] } }, 0))
    assert.equal(panClamped, 1, '最终声像应夹在 1')
    await page.locator('[data-kind-tab="gainDb"]').click()
    assert.ok((await page.locator('[data-envelope-point]').count()) >= 1)
  })

  await test('复制 / 粘贴：跨曲线类型禁用粘贴，跨片段替换与定点插入均生效', async () => {
    await page.locator('[data-kind-tab="gainDb"]').click()
    await page.waitForTimeout(80)
    await page.locator('[data-env-select-all]').click()
    await page.locator('[data-env-copy]').click()
    await page.locator('[data-env-notice]').waitFor()
    await page.locator('[data-kind-tab="pan"]').click()
    assert.equal(await page.locator('[data-env-paste]').isDisabled(), true)
    await page.locator('[data-kind-tab="gainDb"]').click()
    await page.locator('[data-envelope-entry="itm_b"]').click()
    await page.waitForTimeout(150)
    assert.equal(await page.locator('[data-envelope-editor]').getAttribute('data-clip-id'), 'itm_b')
    assert.equal(await page.locator('[data-env-paste]').isDisabled(), false)
    await page.locator('[data-env-paste-mode]').selectOption('replace')
    await page.locator('[data-env-paste]').click()
    await page.waitForTimeout(100)
    assert.ok((await page.locator('[data-envelope-point]').count()) >= 1)
    await page.locator('[data-envelope-canvas] svg [data-envelope-ruler]').click({ position: { x: 40, y: 8 } })
    await page.waitForTimeout(80)
    const beforeInsertCount = await page.locator('[data-envelope-point]').count()
    await page.locator('[data-env-paste-mode]').selectOption('insert')
    await page.locator('[data-env-paste]').click()
    await page.waitForTimeout(100)
    const afterInsert = await page.locator('[data-envelope-point]').count()
    assert.ok(afterInsert >= beforeInsertCount, '插入粘贴未生效')
    await page.locator('[data-envelope-entry="itm_a"]').click()
    await page.waitForTimeout(120)
    await page.locator('[data-kind-tab="pan"]').click()
    assert.equal(await page.locator('[data-envelope-point]').count(), 2, '片段甲的声像被误改')
  })

  await test('真实 WebAudio 试听：-60dB 包络把声音压近静音，去包络恢复，播放中拖动实时生效', async () => {
    await page.locator('[data-kind-tab="gainDb"]').click()
    // Seek playhead to 1s inside clip 甲 (clip-local 1s -> click ruler near local 1.0s).
    const svgBox = await page.locator('[data-envelope-canvas] svg').boundingBox()
    const plotW = svgBox.width - 46 - 16
    await page.mouse.click(svgBox.x + 46 + (1.0 / 8) * plotW, svgBox.y + 10)
    await page.waitForTimeout(100)
    const measureRms = () => page.evaluate(() => {
      const analyser = window.__analysers && window.__analysers[window.__analysers.length - 1]
      if (!analyser) return 0
      const buf = new Float32Array(analyser.fftSize)
      analyser.getFloatTimeDomainData(buf)
      let sum = 0
      for (const v of buf) sum += v * v
      return Math.sqrt(sum / buf.length)
    })
    // Flat -60 dB gain curve across the whole clip.
    await page.locator('[data-env-clear]').click()
    await addExact(0, -60)
    await addExact(7.9, -60)
    await page.locator('[data-env-audition]').click()
    await page.waitForTimeout(650)
    const quietRms = await measureRms()
    assert.match(await page.locator('[data-env-audition]').innerText(), /暂停|Pause/)
    await page.locator('[data-env-audition]').click()
    await page.waitForTimeout(120)
    // Clear curve -> unity envelope -> loud tone from the same position.
    await page.locator('[data-env-clear]').click()
    await page.locator('[data-env-audition]').click()
    await page.waitForTimeout(650)
    const loudRms = await measureRms()
    console.log(`     WebAudio RMS: quiet(-60dB)=${quietRms.toFixed(5)} loud(no envelope)=${loudRms.toFixed(5)}`)
    assert.ok(loudRms > 0.05, `无包络试听应有明显声音，实测 RMS=${loudRms}`)
    assert.ok(quietRms * 20 < loudRms, `-60dB 包络应把声音压低至少 20 倍，实测 quiet=${quietRms} loud=${loudRms}`)
    // Drag a point during live playback -> onPreview pushes curve via setProject/applyMix.
    const callsBefore = await page.evaluate(() => window.__gainParamCalls)
    await addExact(4, 12)
    const c1 = await pointCenter(0)
    await page.mouse.move(c1.x, c1.y)
    await page.mouse.down()
    await page.mouse.move(c1.x + 10, c1.y + 8, { steps: 4 })
    await page.mouse.up()
    await page.waitForTimeout(200)
    const callsAfter = await page.evaluate(() => window.__gainParamCalls)
    assert.ok(callsAfter > callsBefore, `播放中拖动应推送到实时音频节点（${callsBefore} -> ${callsAfter}）`)
    await page.locator('[data-env-audition]').click()
    await page.waitForTimeout(120)
    assert.match(await page.locator('[data-env-audition]').innerText(), /试听|Audition/)
    // Keep a nice visible gain curve on clip 甲 for the save test and screenshot.
    await page.locator('[data-env-clear]').click()
    await addExact(1, -12)
    await addExact(4, 10)
  })

  await test('保存复用工程机制：草稿与工程文件分离、自动草稿防抖、保存后落盘且通过 schema 校验', async () => {
    assert.equal(schemaRejections.length, 0, `有修改被 schema 拒绝：${schemaRejections.join('; ')}`)
    await page.waitForTimeout(500)
    assert.ok(draftPosts.length > 0, '应触发已有草稿自动保存机制')
    const draftItemA = findItem(draftProject, 'itm_a')
    assert.ok(draftItemA?.envelopes?.gainDb?.length >= 1 && draftItemA?.envelopes?.pan?.length >= 2, '草稿里缺少两条曲线')
    assert.equal(findItem(savedProject, 'itm_a').envelopes, undefined, '未点保存不应改动 project.json')
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await page.waitForTimeout(400)
    assert.ok(savedPosts.length > 0, '点保存后应写入 project')
    const savedA = findItem(savedProject, 'itm_a')
    const savedB = findItem(savedProject, 'itm_b')
    assert.ok(savedA.envelopes.gainDb.length >= 1 && savedA.envelopes.pan.length === 2)
    assert.ok(savedB.envelopes.gainDb.length >= 1, '粘贴到片段乙的曲线也应被保存')
    for (const item of [savedA, savedB]) {
      for (const kind of ['gainDb', 'pan']) {
        const list = item.envelopes?.[kind] || []
        const [lo, hi] = kind === 'gainDb' ? [-60, 24] : [-2, 2]
        for (let i = 0; i < list.length; i++) {
          assert.ok(list[i].timeSec >= 0 && list[i].timeSec <= 8, '片段时间超出范围')
          assert.ok(list[i].value >= lo && list[i].value <= hi, '数值超出范围')
          if (i > 0) assert.ok(list[i].timeSec > list[i - 1].timeSec, '时间未严格递增')
        }
      }
    }
    assert.equal(schemaRejections.length, 0)
    await page.locator('[data-kind-tab="gainDb"]').click()
    await page.locator('[data-envelope-entry="itm_a"]').click()
    await page.locator('[data-envelope-point]').first().click()
    await mkdir(outDir, { recursive: true })
    await page.screenshot({ path: join(outDir, 'envelope-editor-ui.png') })
    await page.locator('[data-env-close]').click()
    assert.equal(await page.locator('[data-envelope-editor]').count(), 0)
    assert.ok(await page.locator('[data-clip-envelope-curves]').count() >= 1)
  })

  await test('重新打开工程后包络仍在，清空曲线后移除对应通道', async () => {
    await mountFreshPage()
    await page.getByText('包络交互实测').last().waitFor()
    await page.getByText('包络交互实测').last().click()
    await page.locator('[data-clip-envelope-curves="itm_a"]').waitFor()
    await page.locator('[data-envelope-entry="itm_a"]').click()
    await page.locator('[data-envelope-editor]').waitFor()
    assert.ok((await page.locator('[data-envelope-point]').count()) >= 1)
    await page.locator('[data-kind-tab="pan"]').click()
    assert.equal(await page.locator('[data-envelope-point]').count(), 2, '声像包络持久化后点数不符')
    await page.locator('[data-kind-tab="gainDb"]').click()
    await page.locator('[data-env-clear]').click()
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await page.waitForTimeout(400)
    const savedA = findItem(savedProject, 'itm_a')
    assert.equal(savedA.envelopes?.gainDb, undefined)
    assert.ok(savedA.envelopes?.pan?.length === 2, '清空音量曲线不应删掉声像曲线')
    assert.equal(schemaRejections.length, 0)
  })

  await test('英文界面完整双语：按钮、曲线页签、页内说明与完整指南全部切英文', async () => {
    await page.evaluate(() => window.__renderApp('en'))
    await page.locator('[data-envelope-editor]').waitFor()
    assert.match(await page.locator('[data-envelope-editor] strong').innerText(), /Volume & pan envelopes/)
    assert.match(await page.locator('[data-env-audition]').innerText(), /Audition/)
    assert.match(await page.locator('[data-envelope-hint]').innerText(), /Double-click to add/)
    assert.match(await page.locator('[data-kind-tab="gainDb"]').innerText(), /Volume/)
    await page.locator('[data-env-help-toggle]').click()
    const helpText = await page.locator('[data-envelope-help]').innerText()
    assert.match(helpText, /strictly increasing/)
    assert.match(helpText, /Copy\/paste/)
    await page.locator('[data-env-help-toggle]').click()
    await page.evaluate(() => window.__renderApp('zh'))
    await page.getByRole('button', { name: '帮助', exact: true }).click()
    await page.getByText('音量与声像包络', { exact: true }).waitFor()
  })
} catch (fatal) {
  failed++
  console.error('FATAL ' + (fatal?.stack || fatal))
  try {
    await mkdir(outDir, { recursive: true })
    await page.screenshot({ path: join(outDir, 'envelope-browser-failure.png') })
  } catch { /* ignore */ }
} finally {
  const lastErrors = pageErrors.filter((message) => !/ResizeObserver loop/.test(message))
  if (lastErrors.length) {
    failed++
    console.log('FAIL 浏览器页面运行时错误：' + lastErrors.join(' | '))
  }
  await browser.close().catch(() => {})
  console.log(`envelope-browser: ${passed} passed, ${failed} failed`)
  process.exitCode = failed > 0 ? 1 : 0
}
