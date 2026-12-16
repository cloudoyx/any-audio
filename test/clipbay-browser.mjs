/**
 * 剪辑台缩放区的真实浏览器实测：显示 缩小 放大 适应。
 *
 * 用真实 Chromium 挂载**生产代码里的 ZoomControls 与 Timeline**（不复制样式或
 * 逻辑），工程是 4 分钟、两轨：可见宽约 1045px 时需要约 4.4 px/s 才放得下，
 * 这正是原来 10 px/s 下限放不下的场景。
 *
 * 依赖 playwright-core（不进 package.json，缺失时跳过）：
 *   npm install --no-save playwright-core
 * Run: node test/clipbay-browser.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const outDir = join(root, 'test', 'out')
let chromium
try {
  ({ chromium } = createRequire(import.meta.url)('playwright-core'))
} catch {
  console.log('clipbay-browser: playwright-core is not installed; skipping (npm install --no-save playwright-core)')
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
  console.log('clipbay-browser: no Chromium found; skipping (set ROLL_CHROME)')
  process.exit(0)
}

const DURATION = 239.4
const project = {
  id: 'prj_ui', name: 'UI 验证', sampleRate: 48000, durationSec: DURATION,
  tracks: [
    {
      id: 't1', name: '主唱', category: 'tts', muted: false, solo: false,
      items: [
        { id: 'i1', material: 'm1', startSec: 2, inSec: 0, outSec: 6, gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '片段甲', fx: [] },
        { id: 'i3', material: 'm1', startSec: 230, inSec: 0, outSec: 9.4, gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '片段丙', fx: [] },
      ],
    },
    {
      id: 't2', name: '伴奏', category: 'music', muted: false, solo: false,
      items: [
        { id: 'i2', material: 'm2', startSec: 0, inSec: 0, outSec: DURATION, gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '片段乙', fx: [] },
      ],
    },

  ],
}
const materials = [
  { id: 'm1', file: 'materials/m1.wav', durationSec: 9.4, sampleRate: 48000, channels: 2, kind: 'sing', peakDb: -3, rmsDb: -18 },
  { id: 'm2', file: 'materials/m2.wav', durationSec: DURATION, sampleRate: 48000, channels: 2, kind: 'music', peakDb: -6, rmsDb: -22 },
]

const bundle = await build({
  stdin: {
    contents: `
      import * as React from 'react'
      import { createRoot } from 'react-dom/client'
      import { Timeline } from './src/client/clipbay/timeline.js'
      import { ZoomControls, fitScale } from './src/client/clipbay/panel.js'
      const fixture = window.__FIXTURE
      window.__seeks = []
      window.__ranges = []
      function Host() {
        const [scale, setScale] = React.useState(60)
        const [fitToken, setFitToken] = React.useState(0)
        const visible = React.useRef(0)
        const fitAll = React.useCallback(() => {
          const next = fitScale(visible.current, scale, fixture.duration)
          if (next === null) return
          setScale(next)
          setFitToken((value) => value + 1)
        }, [scale])
        const [pos, setPos] = React.useState(0)
        const transport = { positionSec: pos, playing: false, error: '', seek: (s) => { window.__seeks.push(s); setPos(s) }, play() {}, pause() {} }
        return React.createElement('div', { style: { display: 'flex', flexDirection: 'column', height: '100%', gap: 6 } },
          React.createElement(ZoomControls, { setScale, fitAll }),
          React.createElement(Timeline, {
            root: 'C:\\\\Workspace', projectId: 'prj_ui',
            project: fixture.project, materials: fixture.materials,
            transport, scale, onScale: setScale, fitToken,
            selection: null, onSelect() {}, onRange: (r) => { window.__ranges.push(r) }, onClearSelection() {},
            onEdit() {}, onUndo() {}, onRedo() {}, onClipOpen() {}, onOpenScore() {},
            onMentionPayload() {}, refreshMaterials: async () => {},
            rowHeight: 44, onVisibleSpan: (value) => { visible.current = value },
          }))
      }
      createRoot(document.getElementById('root')).render(React.createElement(Host, null))
    `,
    resolveDir: root,
    sourcefile: 'clipbay-probe.js',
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
const page = await browser.newPage({ viewport: { width: 1400, height: 800 } })
page.setDefaultTimeout(15000)
const errors = []
page.on('pageerror', (error) => errors.push(error.message))
await page.route('**/api/dsh-any-audio/**', (route) => {
  const url = new URL(route.request().url())
  const suffix = url.pathname.replace('/api/dsh-any-audio', '')
  const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  if (suffix.startsWith('/clipbay/peaks')) {
    return json({
      ok: true, bucketsPerSecond: 50,
      min: Array.from({ length: 400 }, (_, i) => -Math.abs(Math.sin(i / 7)) * 0.6),
      max: Array.from({ length: 400 }, (_, i) => Math.abs(Math.sin(i / 7)) * 0.6),
    })
  }
  return json({ ok: true })
})
await page.setContent('<!doctype html><base href="http://ui.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2}#root{width:1400px;height:760px;background:#15181e;overflow:hidden}</style><div id="root"></div>')
await page.addScriptTag({ content: `window.__FIXTURE = ${JSON.stringify({ project, materials, duration: DURATION })};` })
await page.addScriptTag({ content: script })
await page.getByRole('button', { name: '适应', exact: true }).waitFor()
await page.waitForTimeout(600)

const geometry = () => page.evaluate(() => {
  const body = document.querySelector('[data-track-body]')
  const content = body.parentElement.parentElement
  let scroller = body
  while (scroller && getComputedStyle(scroller).overflowX !== 'auto' && getComputedStyle(scroller).overflow !== 'auto') {
    scroller = scroller.parentElement
  }
  const head = body.getBoundingClientRect().left - content.getBoundingClientRect().left
  return {
    contentWidth: content.getBoundingClientRect().width,
    viewWidth: scroller.clientWidth,
    scrollLeft: scroller.scrollLeft,
    scrollWidth: scroller.scrollWidth,
    head,
    bodyWidth: body.getBoundingClientRect().width,
  }
})
const scrollToEnd = () => page.evaluate(() => {
  const body = document.querySelector('[data-track-body]')
  let scroller = body
  while (scroller && getComputedStyle(scroller).overflowX !== 'auto' && getComputedStyle(scroller).overflow !== 'auto') scroller = scroller.parentElement
  scroller.scrollLeft = scroller.scrollWidth
})
const scaleOf = (geo) => geo.bodyWidth / 239.4

await test('缩放区文字与卷帘窗一致，没有"可见 X 秒"', async () => {
  for (const label of ['显示', '缩小', '放大', '适应']) {
    assert.ok(await page.getByText(label, { exact: true }).count() > 0, `缺少「${label}」`)
  }
  const text = await page.locator('body').innerText()
  assert.equal(/可见\s*\d+:\d/.test(text), false, '仍然印着可见时长的时钟读数')
  assert.equal(/显示[\s\S]{0,40}秒/.test(text), false, '缩放区不再印秒数')
})

await test('4 分钟工程：滚到末尾后点适应，放满一屏并回到起点', async () => {
  const before = await geometry()
  assert.ok(before.scrollWidth > before.viewWidth + 100, `工程应当可横向滚动（${before.scrollWidth} > ${before.viewWidth}）`)
  await scrollToEnd()
  await page.waitForTimeout(200)
  assert.ok((await geometry()).scrollLeft > 100, '已经滚到右侧')
  await page.getByRole('button', { name: '适应', exact: true }).click()
  await page.waitForTimeout(400)
  const after = await geometry()
  assert.ok(Math.abs(after.contentWidth - after.viewWidth) <= 3,
    `适应后内容宽 ${after.contentWidth.toFixed(1)} 应等于视口 ${after.viewWidth}（轨头 ${after.head}）`)
  assert.ok(after.scrollLeft <= 1, `适应后应回到起点，实际 ${after.scrollLeft}`)
  const scale = scaleOf(after)
  assert.ok(scale < 10 && scale > 3, `4 分钟工程需要约 4.4 px/s，实际 ${scale.toFixed(2)}`)
  console.log(`     fit: ${scale.toFixed(2)} px/s  内容 ${after.contentWidth.toFixed(0)}px  视口 ${after.viewWidth}px  scrollLeft ${after.scrollLeft}`)
  await page.screenshot({ path: join(outDir, 'clipbay-fit-4min.png') })
})

await test('适应后再放大、再缩小，回到同一屏', async () => {
  const fitted = await geometry()
  await page.getByRole('button', { name: '放大', exact: true }).click()
  await page.waitForTimeout(300)
  const zoomed = await geometry()
  assert.ok(zoomed.bodyWidth > fitted.bodyWidth * 1.3,
    `放大后时间轴应更长（${fitted.bodyWidth.toFixed(0)} → ${zoomed.bodyWidth.toFixed(0)}）`)
  await page.getByRole('button', { name: '缩小', exact: true }).click()
  await page.waitForTimeout(300)
  const back = await geometry()
  assert.ok(Math.abs(back.bodyWidth - fitted.bodyWidth) <= 2,
    `缩小后回到适应时长度（${back.bodyWidth.toFixed(1)} vs ${fitted.bodyWidth.toFixed(1)}）`)
})

await test('缩放下限低于 10 px/s，连续缩小后仍能适应回来', async () => {
  for (let i = 0; i < 12; i++) await page.getByRole('button', { name: '缩小', exact: true }).click()
  await page.waitForTimeout(300)
  const tiny = await geometry()
  assert.ok(scaleOf(tiny) < 10, `缩放下限应当低于 10 px/s，实际 ${scaleOf(tiny).toFixed(3)}`)
  await page.getByRole('button', { name: '适应', exact: true }).click()
  await page.waitForTimeout(300)
  const fitted = await geometry()
  assert.ok(Math.abs(fitted.contentWidth - fitted.viewWidth) <= 3, '适应仍能放满一屏')
})

await test('时间轴没有多余尾留白：内容宽 = 轨头 + 工程时长 × 缩放', async () => {
  const geo = await geometry()
  const expected = geo.head + 239.4 * scaleOf(geo)
  assert.ok(Math.abs(geo.contentWidth - expected) <= 6,
    `内容宽 ${geo.contentWidth.toFixed(1)} 期望 ${expected.toFixed(1)}（多出 ${(geo.contentWidth - expected).toFixed(1)}px）`)
})

const seeks = () => page.evaluate(() => window.__seeks.slice())
const clearSeeks = () => page.evaluate(() => { window.__seeks.length = 0 })

await test('轨道内空白单击定位；框选拖动不定位', async () => {
  await page.getByRole('button', { name: '适应', exact: true }).click()
  await page.waitForTimeout(300)
  await clearSeeks()
  const body = await page.locator('[data-track-body]').first().boundingBox()
  // 选 60 秒的位置：两轨都没有片段
  const scale = (await geometry()).bodyWidth / 239.4
  const x = body.x + 60 * scale
  const y = body.y + body.height / 2
  await page.mouse.click(x, y)
  await page.waitForTimeout(150)
  const afterClick = await seeks()
  assert.equal(afterClick.length, 1, `单击应定位一次，实际 ${afterClick.length}`)
  assert.ok(Math.abs(afterClick[0] - 60) < 0.3, `定位 ${afterClick[0].toFixed(2)}s 期望约 60s`)
  await clearSeeks()
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 120, y, { steps: 8 })
  await page.mouse.up()
  await page.waitForTimeout(150)
  assert.equal((await seeks()).length, 0, '框选拖动不应定位')
})

await test('轨道下方空白：单击定位，拖动不定位', async () => {
  await clearSeeks()
  const blank = page.locator('[data-timeline-blank]')
  assert.equal(await blank.count(), 1, '空白画布存在')
  const box = await blank.boundingBox()
  assert.ok(box.height > 40, `空白高度 ${box.height}`)
  const y = box.y + box.height / 2
  const x = box.x + 500
  await page.mouse.click(x, y)
  await page.waitForTimeout(150)
  const clicked = await seeks()
  assert.equal(clicked.length, 1, `单击底部空白应定位一次，实际 ${clicked.length}`)
  await clearSeeks()
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + 140, y, { steps: 8 })
  await page.mouse.up()
  await page.waitForTimeout(150)
  assert.equal((await seeks()).length, 0, '底部空白拖动不应定位')
})

await test('片段与裁剪手柄不触发定位（不冒泡到轨道）', async () => {
  await clearSeeks()
  const clip = page.getByText('片段甲', { exact: true })
  const box = await clip.boundingBox()
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await page.waitForTimeout(150)
  assert.equal((await seeks()).length, 0, '单击片段不应定位')
  const edge = page.locator('[data-edge="end"]').first()
  const ebox = await edge.boundingBox()
  await page.mouse.move(ebox.x + ebox.width / 2, ebox.y + ebox.height / 2)
  await page.mouse.down()
  await page.mouse.move(ebox.x + 30, ebox.y + ebox.height / 2, { steps: 5 })
  await page.mouse.up()
  await page.waitForTimeout(150)
  assert.equal((await seeks()).length, 0, '拖裁剪手柄不应定位')
})

await page.screenshot({ path: join(outDir, 'clipbay-zoom-final.png') })

// ---- 滚轮分区：轨道头竖向，其余横向 ----
const scrollOf = (target) => target.evaluate(() => {
  let node = document.querySelector('[data-track-body]')
  while (node && getComputedStyle(node).overflowX !== 'auto' && getComputedStyle(node).overflow !== 'auto') node = node.parentElement
  return {
    top: node.scrollTop, left: node.scrollLeft,
    maxTop: node.scrollHeight - node.clientHeight,
    maxLeft: node.scrollWidth - node.clientWidth,
    rect: node.getBoundingClientRect().toJSON(),
  }
})

await test('滚轮：轨道内空白与下方空白都横向，触控板横向一致', async () => {
  await page.getByRole('button', { name: '放大', exact: true }).click()
  await page.getByRole('button', { name: '放大', exact: true }).click()
  await page.waitForTimeout(300)
  const start = await scrollOf(page)
  assert.ok(start.maxLeft > 200, `需要横向余量（${start.maxLeft}）`)

  const laneX = start.rect.x + 148 + 240
  const laneY = start.rect.y + 60
  await page.mouse.move(laneX, laneY)
  await page.mouse.wheel(0, 240)
  await page.waitForTimeout(200)
  const afterLane = await scrollOf(page)
  assert.ok(afterLane.left > start.left + 40, `轨道空白应横向滚动（${start.left} → ${afterLane.left}）`)

  const blank = await page.locator('[data-timeline-blank]').boundingBox()
  assert.ok(blank && blank.height > 40, '两轨时下方应有空白画布')
  await page.mouse.move(blank.x + blank.width * 0.4, blank.y + blank.height / 2)
  const beforeBlank = await scrollOf(page)
  await page.mouse.wheel(0, 200)
  await page.waitForTimeout(200)
  const afterBlank = await scrollOf(page)
  assert.ok(afterBlank.left > beforeBlank.left + 20, '下方空白应横向滚动')

  // 触控板横向（deltaX 为主）
  await page.mouse.move(laneX, laneY)
  const beforePad = await scrollOf(page)
  await page.mouse.wheel(160, 0)
  await page.waitForTimeout(200)
  const afterPad = await scrollOf(page)
  assert.ok(afterPad.left > beforePad.left + 20, '触控板横向手势应横向滚动')

})

await test('滚轮：轨道头区域竖向滚动，不横向', async () => {
  const manyTracks = {
    ...project,
    tracks: [
      ...project.tracks,
      ...Array.from({ length: 18 }, (_, index) => ({
        id: `tx${index}`, name: `轨道 ${index + 3}`, category: 'other', muted: false, solo: false, items: [],
      })),
    ],
  }
  const tallPage = await browser.newPage({ viewport: { width: 1400, height: 800 } })
  tallPage.setDefaultTimeout(15000)
  await tallPage.route('**/api/dsh-any-audio/**', (route) => {
    const url = new URL(route.request().url())
    const suffix = url.pathname.replace('/api/dsh-any-audio', '')
    const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    if (suffix.startsWith('/clipbay/peaks')) {
      return json({
        ok: true, bucketsPerSecond: 50,
        min: Array.from({ length: 400 }, (_, i) => -Math.abs(Math.sin(i / 7)) * 0.6),
        max: Array.from({ length: 400 }, (_, i) => Math.abs(Math.sin(i / 7)) * 0.6),
      })
    }
    return json({ ok: true })
  })
  await tallPage.setContent('<!doctype html><base href="http://ui.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2}#root{width:1400px;height:760px;background:#15181e;overflow:hidden}</style><div id="root"></div>')
  await tallPage.addScriptTag({ content: `window.__FIXTURE = ${JSON.stringify({ project: manyTracks, materials, duration: DURATION })};` })
  await tallPage.addScriptTag({ content: script })
  await tallPage.getByRole('button', { name: '放大', exact: true }).waitFor()
  await tallPage.waitForTimeout(500)
  await tallPage.getByRole('button', { name: '放大', exact: true }).click()
  await tallPage.waitForTimeout(300)
  const before = await scrollOf(tallPage)
  assert.ok(before.maxTop > 40, `需要纵向余量（${before.maxTop}）`)
  assert.ok(before.maxLeft > 200, `需要横向余量（${before.maxLeft}）`)
  // 轨道头区域：x 在轨头宽度内
  await tallPage.mouse.move(before.rect.x + 30, before.rect.y + 60)
  await tallPage.mouse.wheel(0, 240)
  await tallPage.waitForTimeout(250)
  const after = await scrollOf(tallPage)
  assert.ok(after.top > before.top + 40, `轨道头应竖向滚动（${before.top} → ${after.top}）`)
  assert.ok(Math.abs(after.left - before.left) < 2, '轨道头区域不应横向滚动')
  await tallPage.screenshot({ path: join(outDir, 'clipbay-wheel-heads.png') })
  await tallPage.close()
})

// ---- 完整面板：列表 → 打开工程 → 点适应 ----
// 这一段挂的是真正的 ClipBayPanel（含 loading 分支），专门防止 hook 顺序回归：
// 如果 fitAll 之类的 hook 又放到提前返回之后，打开工程会直接抛 React #310。
const panelBundle = await build({
  stdin: {
    contents: `
      import * as React from 'react'
      import { createRoot } from 'react-dom/client'
      import { ClipBayPanel } from './src/client/clipbay/panel.js'
      const store = { items: [{ path: 'C:\\\\Workspace', name: '工作区', sessionIds: ['s1'] }] }
      const draftState = { draft: '' }
      const subscribe = () => () => {}
      function useWorkspaces() { return React.useSyncExternalStore(subscribe, () => store, () => store) }
      function useInput() { return React.useSyncExternalStore(subscribe, () => draftState, () => draftState) }
      createRoot(document.getElementById('root')).render(React.createElement(ClipBayPanel, {
        useWorkspaces, sessionId: 's1', inputActions: null, useInput, locale: 'zh',
      }))
    `,
    resolveDir: root,
    sourcefile: 'clipbay-panel-probe.js',
    loader: 'js',
  },
  bundle: true, write: false, format: 'iife', platform: 'browser',
  define: { 'process.env.NODE_ENV': '"production"' },
})

const panelPage = await browser.newPage({ viewport: { width: 1400, height: 800 } })
panelPage.setDefaultTimeout(15000)
const panelErrors = []
panelPage.on('pageerror', (error) => panelErrors.push(error.message))
await panelPage.route('**/api/dsh-any-audio/**', (route) => {
  const url = new URL(route.request().url())
  const suffix = url.pathname.replace('/api/dsh-any-audio', '')
  const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
  if (suffix === '/clipbay/projects') {
    return json({ projects: [{ id: 'prj_ui', name: 'UI 验证', updatedAt: '2026-12-16T00:00:00Z', hasVideo: false, tracks: 2, durationSec: DURATION }] })
  }
  if (suffix === '/clipbay/project') return json({ project, materials })
  if (suffix === '/clipbay/draft') return json({ draft: null })
  if (suffix === '/state') return json({ ok: true, language: 'zh' })
  if (suffix.startsWith('/clipbay/peaks')) {
    return json({
      ok: true, bucketsPerSecond: 50,
      min: Array.from({ length: 400 }, (_, i) => -Math.abs(Math.sin(i / 7)) * 0.6),
      max: Array.from({ length: 400 }, (_, i) => Math.abs(Math.sin(i / 7)) * 0.6),
    })
  }
  return json({ ok: true })
})
await panelPage.setContent('<!doctype html><base href="http://ui.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2}#root{width:1400px;height:760px;background:#15181e;overflow:hidden}</style><div id="root"></div>')
await panelPage.addScriptTag({ content: panelBundle.outputFiles[0].text })

await test('完整面板：列表打开工程不崩，点适应放满一屏', async () => {
  await panelPage.getByText('UI 验证', { exact: true }).first().waitFor()
  await panelPage.screenshot({ path: join(outDir, 'clipbay-panel-list.png') })
  await panelPage.getByText('UI 验证', { exact: true }).first().click()
  await panelPage.getByRole('button', { name: '适应', exact: true }).waitFor()
  const geo = await panelPage.evaluate(() => {
    const body = document.querySelector('[data-track-body]')
    const content = body.parentElement.parentElement
    let scroller = body
    while (scroller && getComputedStyle(scroller).overflowX !== 'auto' && getComputedStyle(scroller).overflow !== 'auto') scroller = scroller.parentElement
    scroller.scrollLeft = scroller.scrollWidth
    return { before: scroller.scrollLeft, viewWidth: scroller.clientWidth }
  })
  assert.ok(geo.before > 50, '打开后可以横向滚动')
  await panelPage.getByRole('button', { name: '适应', exact: true }).click()
  await panelPage.waitForTimeout(500)
  const fitted = await panelPage.evaluate(() => {
    const body = document.querySelector('[data-track-body]')
    const content = body.parentElement.parentElement
    let scroller = body
    while (scroller && getComputedStyle(scroller).overflowX !== 'auto' && getComputedStyle(scroller).overflow !== 'auto') scroller = scroller.parentElement
    const head = body.getBoundingClientRect().left - content.getBoundingClientRect().left
    return {
      contentWidth: content.getBoundingClientRect().width,
      viewWidth: scroller.clientWidth,
      scrollLeft: scroller.scrollLeft,
      scale: body.getBoundingClientRect().width / 239.4,
      head,
      text: document.body.innerText,
    }
  })
  assert.equal(panelErrors.length, 0, `面板报错：${panelErrors.slice(0, 2).join(' / ')}`)
  assert.ok(Math.abs(fitted.contentWidth - fitted.viewWidth) <= 3,
    `适应后内容宽 ${fitted.contentWidth.toFixed(1)} 应等于视口 ${fitted.viewWidth}`)
  assert.ok(fitted.scrollLeft <= 1, `适应后应回到起点，实际 ${fitted.scrollLeft}`)
  assert.ok(fitted.scale < 10, `4 分钟工程缩放应低于 10 px/s，实际 ${fitted.scale.toFixed(2)}`)
  assert.equal(/可见\s*\d+:\d/.test(fitted.text), false, '缩放区不再印可见时长')
  console.log(`     panel fit: ${fitted.scale.toFixed(2)} px/s  内容 ${fitted.contentWidth.toFixed(0)}px  视口 ${fitted.viewWidth}px  scrollLeft ${fitted.scrollLeft}`)
  await panelPage.screenshot({ path: join(outDir, 'clipbay-panel-fit.png') })
})

await browser.close()

console.log(`\n${passed}/${passed + failed} passed  (screenshots: test/out/clipbay-*.png)`)
if (errors.length) console.log('页面错误:', errors.slice(0, 3))
if (failed) process.exit(1)
