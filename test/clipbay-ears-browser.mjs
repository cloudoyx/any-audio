/**
 * 剪辑台移除「耳朵体检」入口与专用面板后的真实浏览器实测：
 *  1. 标题栏没有「体检 / Check」按钮，界面不发 /clipbay/ears/checkup 请求；
 *  2. 帮助抽屉不再出现「耳朵体检 / Sound check」章节；
 *  3. 通用定位播放、片段编辑（改增益）与导出菜单仍可用。
 *
 * 依赖 playwright-core（不进 package.json，缺失时跳过）：
 *   npm install --no-save playwright-core
 * Run: node test/clipbay-ears-browser.mjs
 */
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { encodeWav } from '../src/audio/wav.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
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
  id: 'prj_ears', name: '剪辑台验证', sampleRate: 48000, durationSec: 40, history: [],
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

const browser = await chromium.launch({ executablePath, headless: true })
const page = await browser.newPage({ viewport: { width: 1400, height: 860 } })
page.setDefaultTimeout(15000)
const errors = []
page.on('pageerror', (error) => errors.push(error.message))
let checkupCalls = 0
let exportCalls = 0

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
    return json({ ok: true, checkup: null })
  }
  if (suffix === '/clipbay/media') {
    const frames = Math.round(0.5 * 48000)
    const body = encodeWav({
      sampleRate: 48000,
      channels: [new Float32Array(frames), new Float32Array(frames)],
      bitDepth: 16,
    })
    return route.fulfill({ status: 200, contentType: 'audio/wav', body })
  }
  if (suffix === '/clipbay/export') {
    exportCalls++
    return json({ ok: true, job: { id: 'job_export_1', status: 'running', kind: 'export', progress: 0 } })
  }
  if (suffix.startsWith('/clipbay/export')) {
    return json({ ok: true, job: { id: 'job_export_1', status: 'done', kind: 'export', progress: 1, outputs: ['out.wav'] } })
  }
  if (suffix === '/clipbay/render' || suffix === '/clipbay/score') {
    if (suffix === '/clipbay/render' && route.request().method() === 'POST') exportCalls++
    return json({ ok: true, job: { id: 'job_export_1', status: 'running', kind: 'export', progress: 0 } })
  }
  return json({ ok: true })
})

await page.setContent('<!doctype html><base href="http://ui.test/"><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#15181e;color:#ecedf2}#root{width:1400px;height:820px;background:#15181e;overflow:hidden}</style><div id="root"></div>')
await page.addScriptTag({ content: script })

await page.getByText('剪辑台验证').first().waitFor()
await page.getByText('剪辑台验证').first().click()
await page.getByRole('button', { name: /导出/ }).first().waitFor()
await page.waitForTimeout(400)

await test('the title row has no 体检 button and no checkup request is made', async () => {
  assert.equal(await page.getByRole('button', { name: '体检', exact: true }).count(), 0)
  assert.equal(await page.getByRole('button', { name: 'Check', exact: true }).count(), 0)
  assert.equal(await page.getByText('耳朵体检').count(), 0)
  assert.equal(checkupCalls, 0)
})

await test('the help drawer no longer has a sound-check section', async () => {
  await page.getByRole('button', { name: '帮助', exact: true }).click()
  await page.getByText('剪辑台使用说明').waitFor()
  assert.equal(await page.getByText('耳朵体检').count(), 0)
  assert.equal(await page.getByText('Sound check').count(), 0)
  await page.getByRole('button', { name: '关闭', exact: true }).click()
  assert.equal(await page.getByText('剪辑台使用说明').count(), 0)
})

await test('selecting a clip, seeking and editing gain still work', async () => {
  const before = await page.getByText(/^\d:\d\d\.\d \/ /).first().textContent()
  assert.ok(before.trim().startsWith('0:00'), `playhead starts near zero: ${before}`)
  await page.mouse.click(600, 465)
  await page.waitForTimeout(200)
  const after = await page.getByText(/^\d:\d\d\.\d \/ /).first().textContent()
  assert.notEqual(after, before, `clicking the timeline moved the playhead: ${before} -> ${after}`)

  await page.getByText('主唱片段').first().click({ force: true })
  await page.getByText('增益 (dB)', { exact: false }).waitFor()
  const gainInput = page.locator('input[type="number"]').first()
  await gainInput.waitFor()
  await gainInput.fill('-6')
  await gainInput.press('Tab')
  const saveBtn = page.getByRole('button', { name: '保存', exact: true })
  await page.waitForFunction(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent === '保存')
    return btn && !btn.disabled
  })
  await saveBtn.click()
  await page.waitForFunction(() => {
    const btn = [...document.querySelectorAll('button')].find((b) => b.textContent === '保存')
    return btn && btn.disabled
  })
})

await test('the export menu still opens and starts a render', async () => {
  await page.getByRole('button', { name: /导出.*▾/ }).click()
  await page.getByText('导出 MIDI', { exact: false }).first().waitFor()
  await page.getByRole('button', { name: '导出成品', exact: true }).click()
  await page.waitForFunction(() => document.body.innerText.includes('正在导出') || document.body.innerText.includes('取消导出'))
  assert.equal(exportCalls, 1, 'export posted to the render endpoint once')
  assert.equal(checkupCalls, 0)
})

await test('no page error escaped during the run', async () => {
  assert.deepEqual(errors, [])
})

await browser.close()
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
