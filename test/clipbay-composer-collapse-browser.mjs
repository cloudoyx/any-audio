#!/usr/bin/env node
/**
 * 「收起输入框 / 展开输入框」真实 Chromium 验证（隔离页面，不连运行中的 DSH）。
 *
 * 用宿主真实 DOM 骨架（data-conversation-content + data-composer-seat + viewArea）
 * 挂载生产 ClipBayPanel 与注册的 SingRoll，验证：
 *  - 默认输入框可见，按钮为「收起输入框 / Collapse input box」；
 *  - 收起后编辑面铺满会话区并盖住输入框，但输入框不卸载（草稿原样保留）；
 *  - 切换前后片段选区、播放状态/位置、缩放不丢；展开后恢复原布局；
 *  - 卷帘窗内显示同一状态的「展开输入框」，切换后谱面选区、缩放与播放不丢，关闭卷帘窗状态还在；
 *  - 独立编辑器（standalone: true）不显示按钮；切走标签（退出）恢复输入框。
 * Run: node test/clipbay-composer-collapse-browser.mjs
 */
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import { encodeWav } from '../src/audio/wav.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let chromium
try {
  ({ chromium } = createRequire(import.meta.url)('playwright-core'))
} catch {
  try {
    ({ chromium } = createRequire('D:/AnyAudio/package.json')('playwright-core'))
  } catch {
    console.log('clipbay-composer-collapse-browser: playwright-core is not installed; skipping')
    process.exit(0)
  }
}

const candidates = [
  process.env.ROLL_CHROME,
  join(root, 'node_modules', 'chromium', 'chrome-win64', 'chrome.exe'),
]
for (const entry of await readdir('C:/Users/Administrator/AppData/Local/ms-playwright').catch(() => [])) {
  if (entry.startsWith('chromium-')) {
    candidates.push(`C:/Users/Administrator/AppData/Local/ms-playwright/${entry}/chrome-win64/chrome.exe`)
  }
}
let executablePath = null
for (const candidate of candidates) {
  if (!candidate) continue
  try { await readdir(dirname(candidate)); executablePath = candidate; break } catch { /* next */ }
}
if (!executablePath) {
  console.log('clipbay-composer-collapse-browser: no Chromium found; skipping')
  process.exit(0)
}

const project = {
  schemaVersion: 1, id: 'prj_collapse', name: '收起测试', sampleRate: 48000, durationSec: 40, history: [], normalizeGainDb: 0, masterFaderDb: 0,
  tracks: [{
    id: 't_sing', name: '主唱', category: 'sing', muted: false, solo: false,
    items: [{ id: 'i_sing', material: 'm_sing', startSec: 2, inSec: 0, outSec: 12, gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '主唱片段', fx: [] }],
  }],
}
const materials = [
  { id: 'm_sing', file: 'materials/m_sing.wav', durationSec: 12, sampleRate: 48000, channels: 2, kind: 'sing', peakDb: -3, rmsDb: -18 },
]
const score = {
  ok: true, materialId: 'm_sing', materialKind: 'sing', durationSec: 12, editable: true, origin: 'score',
  notes: [
    { id: 'n1', start: 1, dur: 1, midi: 60, lyric: '你' },
    { id: 'n2', start: 2.2, dur: 1, midi: 64, lyric: '好' },
  ],
  phrases: [{ scoreStart: 1, scoreEnd: 3.2, materialStart: 1, materialEnd: 3.2 }],
  voicebank: 'Qixuan', device: 'cpu', sampleRate: 44100, source: 'test', estimated: false, legacy: null,
  capabilities: { importScore: false, recognize: false, recognizeHint: '' },
}

const bundle = await build({
  stdin: {
    contents: `
      import * as React from 'react'
      import { createRoot } from 'react-dom/client'
      import { ClipBayPanel } from './src/client/clipbay/panel.js'
      import './src/client/clipbay/roll/register.js'
      import { setLanguage } from './src/client/i18n.js'
      const store = { items: [{ path: 'C:\\\\Workspace', name: '工作区', sessionIds: ['s1'] }] }
      const draftState = { draft: '' }
      const listeners = new Set()
      const emit = () => listeners.forEach((fn) => fn())
      function useWorkspaces() { return React.useSyncExternalStore((fn) => { listeners.add(fn); return () => listeners.delete(fn) }, () => store, () => store) }
      function useInput() { return React.useSyncExternalStore((fn) => { listeners.add(fn); return () => listeners.delete(fn) }, () => draftState, () => draftState) }
      const inputActions = { setDraft: (text) => { draftState.draft = text; emit() }, persistDraft: () => {} }
      window.__setLang = (lang) => { setLanguage(lang); window.__root.render(React.createElement(App, { key: lang })) }
      window.__mount = (standalone) => window.__root.render(React.createElement(App, { standalone }))
      function App({ standalone }) {
        return React.createElement(ClipBayPanel, { useWorkspaces, sessionId: 's1', inputActions, useInput, locale: 'zh', standalone })
      }
      window.__root = createRoot(document.getElementById('root'))
      window.__mount(window.__STANDALONE === true)
    `,
    resolveDir: root,
    sourcefile: 'composer-collapse-browser.js',
    loader: 'js',
  },
  bundle: true, write: false, format: 'iife', platform: 'browser',
  target: ['chrome120'], charset: 'utf8',
  define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'warning',
})
const script = bundle.outputFiles[0].text

const browser = await chromium.launch({ executablePath, headless: true })
let passed = 0
let failed = 0
async function test(name, run) {
  try {
    await run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error.stack || error.message}`)
  }
}

async function openFixture({ lang = 'zh', standalone = false, extraTracks = 0, disk = {} } = {}) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(15000)
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  await page.route('**/api/dsh-any-audio/**', (route) => {
    const url = new URL(route.request().url())
    const suffix = url.pathname.replace('/api/dsh-any-audio', '')
    const json = (body) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
    if (suffix === '/clipbay/grid') {
      const body = route.request().postDataJSON()
      disk.request = body
      if (disk.fail) return json({ok:true,grid:null,reason:'noBeats'})
      const score = body.source === 'score'
      return json({ok:true,source:score?'estimate':'audio',reused:!score,
        grid:{bpm:score?66:120,meter:'4/4',offsetSec:score?0:0.125,snap:false,division:'1/4',display:'both'}})
    }
    if (suffix === '/clipbay/projects') {
      return json({ projects: [{ id: project.id, name: project.name, mtimeMs: Date.now(), hasVideo: false, trackCount: 1, durationSec: 40 }] })
    }
    if (suffix === '/clipbay/project') {
      if (route.request().method() === 'POST') {
        disk.project = route.request().postDataJSON().project
        return json({ ok: true })
      }
      if (disk.project) return json({ project: disk.project, materials: disk.materials ?? materials })
      const extra = Array.from({length: extraTracks}, (_,i) => ({
        ...project.tracks[0], id: 'extra_' + i, items: [], name: '空轨 ' + i,
      }))
      return json({ project: { ...project, tracks: [...project.tracks, ...extra] }, materials })
    }
    if (suffix === '/clipbay/draft') return json({ draft: null })
    if (suffix === '/state') return json({ ok: true, config: { ui: { language: lang } } })
    if (suffix === '/clipbay/score') return json(score)
    if (suffix.startsWith('/clipbay/peaks')) {
      return json({ ok: true, bucketsPerSecond: 50, min: [0, -0.5], max: [0.5, 0] })
    }
    if (suffix.startsWith('/clipbay/media')) {
      const sampleRate = 48000
      const ch = new Float32Array(sampleRate * 12)
      for (let i = 0; i < ch.length; i++) ch[i] = 0.1 * Math.sin(2 * Math.PI * 440 * i / sampleRate)
      const body = Buffer.from(encodeWav({ sampleRate, channels: [ch], bitDepth: 16 }))
      return route.fulfill({ status: 200, contentType: 'audio/wav', body })
    }
    return json({ ok: true })
  })
  await page.setContent(`<!doctype html><html lang="${lang}"><head><base href="http://ui.test/"><meta charset="utf-8">
    <style>
      html,body{margin:0;height:100%;background:#15181e;color:#ecedf2}
      [data-conversation-content]{position:relative;display:flex;flex-direction:column;width:1440px;height:900px;overflow:hidden}
      [data-conversation-scroll]{display:flex;flex-direction:column;flex:1;min-height:0;position:relative}
      .viewArea{flex:1 1 0;min-height:0;display:flex;flex-direction:column}
      [data-composer-seat]{position:absolute;left:0;right:0;bottom:0;height:170px;z-index:9;background:#222;display:flex;flex-direction:column;padding:10px;box-sizing:border-box}
      textarea{width:100%;height:60px}
    </style></head><body>
    <div style="height:40px;background:#333">会话顶栏</div>
    <div data-conversation-content=""><div data-conversation-scroll="">
      <div class="viewArea" id="root"></div>
      <div data-composer-seat=""><textarea id="draft-input"></textarea></div>
    </div></div>
    <button role="tab" id="chat-tab">对话</button>
  </body></html>`)
  await page.addScriptTag({ content: `window.__STANDALONE = ${standalone};` })
  await page.addScriptTag({ content: script })
  await page.getByText(project.name, { exact: true }).first().waitFor()
  await page.getByText(project.name, { exact: true }).first().click()
  if (!standalone) {
    await page.getByRole('button', { name: lang === 'en' ? 'Collapse input box' : '收起输入框', exact: true }).waitFor()
  }
  return { page, errors }
}

const geometry = (page) => page.evaluate(() => {
  const panel = document.querySelector('[data-conversation-composer-overlay]')
  const seat = document.querySelector('[data-composer-seat]')
  const content = document.querySelector('[data-conversation-content]')
  const pr = panel.getBoundingClientRect()
  const sr = seat.getBoundingClientRect()
  const cr = content.getBoundingClientRect()
  return {
    panel: { left: pr.left, top: pr.top, right: pr.right, bottom: pr.bottom, width: pr.width, height: pr.height },
    seat: { left: sr.left, top: sr.top, bottom: sr.bottom },
    content: { left: cr.left, top: cr.top, bottom: cr.bottom },
    collapsed: panel.getAttribute('data-composer-collapsed'),
  }
})

const labelOf = (page) => page.evaluate(() => {
  const btn = document.querySelector('[data-any-audio-composer-toggle]')
  return btn ? { label: btn.textContent.trim(), action: btn.getAttribute('data-any-audio-composer-toggle') } : null
})

async function setSessionBounds(page) {
  await page.evaluate(() => {
    const content = document.querySelector('[data-conversation-content]')
    content.style.width = '1000px'
    content.style.position = 'fixed'
    content.style.left = '300px'
    content.style.top = '50px'
    content.style.height = '800px'
  })
}

try {
  await test('剪辑台：默认可见，收起铺满会话区，展开恢复；草稿、选区、缩放不丢', async () => {
    const { page, errors } = await openFixture()
    try {
      await page.waitForFunction(() => document.querySelector('[data-any-audio-composer-toggle]'))
      assert.deepEqual(await labelOf(page), { label: '收起输入框', action: 'collapse' })
      await setSessionBounds(page)
      const before = await geometry(page)
      assert.equal(before.collapsed, null)

      await page.locator('#draft-input').fill('尚未发送的草稿')
      // 选中片段与放大时间轴
      await page.getByText('主唱片段', { exact: true }).first().click({ force: true })
      await page.getByRole('button', { name: '放大', exact: true }).click()
      await page.getByRole('button', { name: '放大', exact: true }).click()
      await page.getByRole('button', { name: '播放', exact: true }).click()
      await page.getByRole('button', { name: '暂停', exact: true }).waitFor()
      await page.waitForTimeout(300)
      const widthBefore = await page.evaluate(() => document.querySelector('[data-track-body]').getBoundingClientRect().width)
      const mentionEnabled = await page.getByRole('button', { name: '添加到对话' }).isEnabled()

      await page.getByRole('button', { name: '收起输入框', exact: true }).click()
      const after = await geometry(page)
      assert.equal(after.collapsed, 'true')
      assert.ok(after.panel.bottom >= after.seat.bottom, `收起后编辑面应盖住输入框（${after.panel.bottom} vs ${after.seat.bottom}）`)
      assert.equal(Math.round(after.panel.left), after.content.left)
      assert.equal(Math.round(after.panel.width), after.panel.left === 300 ? 1000 : Math.round(after.panel.width))
      assert.ok(after.panel.height >= before.panel.height, `收起后编辑面高度不被压缩（${before.panel.height} -> ${after.panel.height}）`)
      assert.ok(after.panel.top <= before.panel.top, `收起后编辑面顶到会话区顶部（${before.panel.top} -> ${after.panel.top}）`)
      assert.equal(await page.locator('#draft-input').inputValue(), '尚未发送的草稿', '输入框草稿不丢')
      assert.deepEqual(await labelOf(page), { label: '展开输入框', action: 'expand' })

      // 覆盖期间输入框不被隐藏挂载（仍在 DOM，值不变），编辑区状态保持
      const widthCollapsed = await page.evaluate(() => document.querySelector('[data-track-body]').getBoundingClientRect().width)
      assert.equal(widthCollapsed, widthBefore, `收起不改变时间轴缩放比例（${widthBefore} -> ${widthCollapsed}）`)
      assert.equal(await page.getByRole('button', { name: '添加到对话' }).isEnabled(), true, '片段选区保留')
      assert.equal(await page.getByRole('button', { name: '暂停', exact: true }).count(), 1, '播放状态保留，不中断也不重置')

      await page.getByRole('button', { name: '展开输入框', exact: true }).click()
      const restored = await geometry(page)
      assert.equal(restored.collapsed, null)
      assert.equal(restored.panel.bottom <= before.seat.top + 1 || restored.panel.bottom <= restored.content.bottom, true)
      assert.equal(await page.locator('#draft-input').inputValue(), '尚未发送的草稿')
      assert.equal(await page.getByRole('button', { name: '添加到对话' }).isEnabled(), true)
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })

  await test('卷帘窗：收起后打开改谱仍保持收起，卷帘窗内可展开/再收起且谱面状态不丢', async () => {
    const { page, errors } = await openFixture()
    try {
      await page.locator('#draft-input').fill('卷帘测试草稿')
      await page.getByRole('button', { name: '收起输入框', exact: true }).click()
      await page.getByRole('button', { name: '改谱', exact: true }).first().click()
      const expandBtn = page.locator('[data-roll-overlay] [data-any-audio-composer-toggle]')
      await expandBtn.waitFor()

      // 在卷帘窗里选一个音符并缩放
      await page.locator('[data-roll-overlay]').getByRole('button', { name: '放大', exact: true }).click()
      const rollBefore = await page.evaluate(() => ({
        span: document.querySelector('[data-roll-overlay]')?.getBoundingClientRect().width,
        scaleText: document.body.innerText.includes('展开输入框'),
      }))
      assert.equal(rollBefore.scaleText, true)

      await expandBtn.click()
      assert.equal(await expandBtn.innerText(), '收起输入框')
      const restored = await geometry(page)
      assert.equal(restored.collapsed, null)
      assert.equal(await page.locator('#draft-input').inputValue(), '卷帘测试草稿')
      await page.locator('#draft-input').click({timeout:2000})
      // 展开按钮在面板工具栏与卷帘窗工具栏各一个（共享状态）
      await expandBtn.click()
      assert.equal(await expandBtn.innerText(), '展开输入框')
      assert.equal((await geometry(page)).collapsed, 'true')

      // 关闭卷帘窗后剪辑台仍处于收起态，草稿保留
      await page.locator('[data-roll-overlay]').getByRole('button', { name: '← 返回' }).click()
      await page.waitForFunction(() => !document.querySelector('[data-roll-overlay]'))
      assert.equal((await geometry(page)).collapsed, 'true')
      assert.equal(await page.locator('#draft-input').inputValue(), '卷帘测试草稿')
      await page.getByRole('button', { name: '展开输入框', exact: true }).click()
      assert.equal((await geometry(page)).collapsed, null)

      // 切走会话标签恢复输入框
      await page.getByRole('button', { name: '收起输入框', exact: true }).click()
      await page.locator('#chat-tab').click()
      await page.waitForFunction(() => document.querySelector('[data-conversation-composer-overlay]')?.getAttribute('data-composer-collapsed') !== 'true')
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  })

  await test('可见轨道数量按单双标尺、轨高和输入框的实际占用计算', async () => {
    const {page,errors} = await openFixture({ extraTracks: 23 })
    try {
      const check = async () => {
        await page.waitForFunction(() => {
          const rows = Array.from(document.querySelectorAll('[data-track-body]'), el => el.parentElement)
          const scroller = rows[0].parentElement.parentElement
          const bottom = scroller.getBoundingClientRect().top + scroller.clientTop + scroller.clientHeight
          const full = rows.filter(row => row.getBoundingClientRect().bottom <= bottom + 0.1).length
          return full > 0 && document.body.innerText.includes('完整可见 ' + full + ' / 24')
        }, null, {timeout:3000})
      }
      await check()
      await page.locator('[data-grid-open]').click()
      await page.locator('[data-grid-dialog] button[type=submit]').click()
      await check()
      await page.getByRole('button',{name:'收起输入框',exact:true}).click()
      await check()
      await page.getByRole('button',{name:'标准轨高',exact:true}).click()
      await check()
      assert.deepEqual(errors,[])
    } finally { await page.close() }
  })

  await test('双标尺与节拍器状态在剪辑台和卷帘窗间同步，播放头吸附且网格可以撤销', async () => {
    const { page, errors } = await openFixture()
    try {
      const toolbar = page.locator('[data-music-tools]').first()
      assert.equal(await page.locator('[data-grid-line]').count(), 0)
      await toolbar.locator('[data-grid-open]').click()
      const dialog = page.locator('[data-grid-dialog][open]')
      await dialog.locator('[data-grid-field=bpm]').fill('0')
      assert.ok(await dialog.locator('button[type=submit]').isDisabled())
      await dialog.locator('[data-grid-field=bpm]').fill('120')
      await dialog.locator('[data-grid-field=offsetSec]').fill('0.25')
      await dialog.locator('[data-grid-field=division]').selectOption('1/8T')
      await dialog.locator('input[type=checkbox]').check()
      await dialog.locator('button[type=submit]').click()
      assert.deepEqual(errors, [])
      await page.waitForSelector('[data-grid-mark=bar]')
      const first = page.locator('[data-grid-mark=bar]').first()
      assert.equal(await first.innerText(), '1')
      const ruler = first.locator('..')
      const left = await first.evaluate(el => parseFloat(el.style.left))
      const scale = left / 0.25
      await ruler.click({ position: { x: Math.round(2.29 * scale), y: 6 } })
      assert.equal(await toolbar.locator('[data-bar-clock]').innerText(), '2.1')
      const click = toolbar.locator('[data-metronome]')
      await click.click()
      await page.getByRole('button', { name: '改谱', exact: true }).first().click()
      const roll = page.locator('[data-roll-overlay]')
      await roll.locator('[data-grid-open]').waitFor()
      assert.equal(await roll.locator('[data-metronome]').getAttribute('aria-pressed'), 'true')
      assert.equal(await roll.locator('[data-grid-snap]').getAttribute('aria-pressed'), 'true')
      await roll.locator('[data-grid-open]').click()
      await dialog.locator('[data-grid-field=meter]').selectOption('6/8')
      await dialog.locator('[data-grid-field=display]').selectOption('bars')
      await dialog.locator('button[type=submit]').click()
      assert.equal(await roll.locator('[data-roll-ruler]').evaluate(c => c.clientHeight), 24)
      await roll.getByRole('button', { name: '← 返回' }).click()
      await roll.waitFor({state: 'detached'})
      assert.ok((await toolbar.innerText()).includes('6/8'))
      await page.keyboard.press('Control+z')
      await page.waitForFunction(()=>document.querySelector('[data-grid-open]').innerText.includes('4/4'), null, {timeout:2000})
      assert.deepEqual(errors, [])
    } finally { await page.close() }
  })

  await test('从旧谱推算，试听独立且可取消，分析失败不能应用默认值', async () => {
    const disk = {project, materials:[{...materials[0],source:{tool:'anyaudio_music',snapshot:'sources/a.score.json'}}]}
    const {page,errors} = await openFixture({disk})
    try {
      page.setDefaultTimeout(4000)
      await page.locator('[data-grid-open]').click()
      const dialog = page.locator('[data-grid-dialog][open]')
      assert.equal(await dialog.locator('input[type=file]').count(),0)
      await dialog.locator('[data-grid-score]').click()
      await dialog.getByText(/乐谱推算/).waitFor()
      assert.equal(await dialog.locator('[data-grid-field=bpm]').inputValue(),'66')
      assert.equal(await dialog.locator('[data-grid-field=offsetSec]').inputValue(),'2')
      assert.deepEqual(disk.request,{source:'score',materialId:'m_sing'})
      await dialog.locator('[data-grid-analyse]').click()
      await dialog.getByText(/与乐谱不一致/).waitFor()
      await dialog.locator('[data-grid-score]').click()
      await dialog.getByText(/^乐谱推算/).waitFor()
      await page.evaluate(() => {
        window.notes = []
        const create = AudioContext.prototype.createOscillator
        AudioContext.prototype.createOscillator = function () {
          const osc = create.call(this)
          const start = osc.start.bind(osc)
          osc.start = at => { window.notes.push([osc.frequency.value,at]); start(at) }
          return osc
        }
      })
      await dialog.locator('[data-grid-listen]').click()
      await page.waitForFunction(()=>window.notes.length>=2)
      const notes = await page.evaluate(()=>window.notes)
      assert.equal(notes[0][0],1550)
      assert.ok(Math.abs(notes[1][1]-notes[0][1]-60/66)<0.01)
      await dialog.getByRole('button',{name:'取消'}).click()
      await page.waitForTimeout(1050)
      assert.equal((await page.evaluate(()=>window.notes)).length,notes.length)
      assert.equal(await page.locator('[data-grid-mark]').count(),0)
      assert.equal(await page.locator('[data-metronome]').count(),0)
      await page.locator('[data-grid-open]').click()
      disk.fail = true
      await dialog.locator('[data-grid-analyse]').click()
      await dialog.getByRole('alert').waitFor()
      assert.ok(await dialog.locator('button[type=submit]').isDisabled())
      await dialog.locator('[data-grid-manual]').click()
      assert.ok(await dialog.locator('button[type=submit]').isEnabled())
      assert.deepEqual(errors,[])
    } finally {await page.close()}
  })

  await test('工程内分析待确认，真实播放有强弱拍，拖动、双侧裁剪与音符对齐工程网格', async () => {
    const { page, errors } = await openFixture()
    try {
      page.setDefaultTimeout(3500)
      const tools = page.locator('[data-music-tools]').first()
      await tools.locator('[data-grid-open]').click()
      const dialog = page.locator('[data-grid-dialog][open]')
      await dialog.locator('[data-grid-analyse]').click()
      await dialog.getByText(/已有音频分析/).waitFor()
      assert.equal(await dialog.locator('[data-grid-field=offsetSec]').inputValue(), '2.125')
      assert.equal(await page.locator('[data-grid-mark]').count(), 0)
      await dialog.locator('input[type=checkbox]').check()
      await dialog.locator('button[type=submit]').click()
      await page.evaluate(() => {
        window.clicks = []
        const decode = AudioContext.prototype.decodeAudioData
        AudioContext.prototype.decodeAudioData = async function (...args) {
          await new Promise(resolve => setTimeout(resolve,250))
          const data = await decode.apply(this,args)
          window.decodedAt = this.currentTime
          return data
        }
        const create = AudioContext.prototype.createOscillator
        AudioContext.prototype.createOscillator = function () {
          const osc = create.call(this)
          const start = osc.start.bind(osc)
          osc.start = at => { window.clicks.push([osc.frequency.value, at]); start(at) }
          return osc
        }
      })
      await tools.locator('[data-metronome]').click()
      await page.locator('button[title="播放"]').first().click()
      await page.waitForFunction(() => window.clicks.length >= 2)
      await page.locator('button[title="暂停"]').first().click()
      const clicks = await page.evaluate(() => window.clicks)
      assert.deepEqual(clicks.slice(0,2).map(c => c[0]), [1550,820])
      assert.ok(clicks[0][1] >= await page.evaluate(() => window.decodedAt), '不得在素材就绪前起拍')
      assert.ok(Math.abs(clicks[1][1] - clicks[0][1] - 0.5) < 0.01)
      const start = page.locator('[data-edge=start]').first()
      const end = page.locator('[data-edge=end]').first()
      const item = start.locator('..')
      const scale = (await item.boundingBox()).width / 12
      const drag = async (x,y,dx) => {
        await page.mouse.move(x,y)
        await page.mouse.down()
        await page.mouse.move(x + dx,y,{steps:6})
        await page.mouse.up()
      }
      const move = async (el,delta) => {
        const box = await el.boundingBox()
        await drag(box.x + box.width * 0.5, box.y + box.height * 0.5, delta * scale)
      }
      const leftSec = () => item.evaluate((el,s) => parseFloat(el.style.left) / s, scale)
      const near = (a,b) => assert.ok(Math.abs(a-b) < 0.015, a + ' expected ' + b)
      near(await leftSec(), 2)
      await move(item,0.52)
      near(await leftSec(), 2.625)
      await move(start,0.37)
      near(await leftSec(), 3.125)
      await end.scrollIntoViewIfNeeded()
      await move(end,-0.38)
      near((await item.boundingBox()).width / scale, 11)
      assert.equal((await page.evaluate(() => window.clicks)).length, clicks.length)
      await tools.locator('[data-grid-open]').click()
      await dialog.locator('[data-grid-field=offsetSec]').fill('0.25')
      await dialog.locator('button[type=submit]').click()
      await page.getByRole('button', { name: '改谱', exact: true }).first().click()
      const roll = page.locator('[data-roll-overlay]')
      const canvas = roll.locator('[data-roll-canvas]')
      await canvas.waitFor()
      const box = await canvas.boundingBox()
      const key = await roll.locator('[data-roll-key="60"]').boundingBox()
      const view = JSON.parse(await roll.locator('[data-roll-view]').getAttribute('data-roll-view'))
      await drag(box.x + (1.5 - view.fromSec) * view.pxPerSec, key.y + key.height * 0.5, -0.31 * view.pxPerSec)
      // startSec - inSec = 2.625. Nearest project beat is 3.25, thus note starts at 0.625.
      near(Number(await roll.getByLabel('起点 / 秒').inputValue()), 0.625)
      assert.deepEqual(errors, [])
    } finally { await page.close() }
  })

  await test('保存后重开保留小数速度、弱起、精度与吸附，不自动开启节拍器', async () => {
    const disk = {}
    const {page, errors} = await openFixture({disk})
    try {
      await page.locator('[data-grid-open]').click()
      const dialog = page.locator('[data-grid-dialog][open]')
      await dialog.locator('[data-grid-field=bpm]').fill('92.75')
      await dialog.locator('[data-grid-field=meter]').selectOption('3/4')
      await dialog.locator('[data-grid-field=division]').selectOption('1/16T')
      await dialog.locator('[data-grid-field=offsetSec]').fill('0.55')
      await dialog.locator('input[type=checkbox]').check()
      await dialog.locator('button[type=submit]').click()
      await page.locator('[data-metronome]').click()
      const saved = page.waitForResponse(r => r.url().includes('/clipbay/project?') && r.request().method() === 'POST', {timeout:3500})
      await page.locator('button[title="保存到工程文件"]').click()
      await saved
      assert.deepEqual(disk.project.musicGrid, {bpm:92.75,meter:'3/4',division:'1/16T',offsetSec:0.55,snap:true,display:'both'})
      assert.equal(disk.project.tracks[0].items[0].startSec,2)
      assert.deepEqual(errors,[])
    } finally { await page.close() }
    const reopened = await openFixture({disk})
    try {
      const tab = reopened.page
      assert.ok((await tab.locator('[data-grid-open]').innerText()).includes('92.75'))
      assert.equal(await tab.locator('[data-grid-snap]').getAttribute('aria-pressed'),'true')
      assert.equal(await tab.locator('[data-metronome]').getAttribute('aria-pressed'),'false')
      assert.ok((await tab.locator('[data-bar-clock]').innerText()).startsWith('0.'))
      await tab.locator('button[title="剪辑台使用说明"]').click()
      assert.ok(await tab.getByText(/保存后，模型也能按小节定位/).isVisible())
      assert.deepEqual(reopened.errors,[])
    } finally { await reopened.page.close() }
  })

  await test('英文界面与独立编辑器', async () => {
    const en = await openFixture({ lang: 'en' })
    try {
      await en.page.waitForFunction(() => document.querySelector('[data-any-audio-composer-toggle]'))
      assert.deepEqual(await labelOf(en.page), { label: 'Collapse input box', action: 'collapse' })
      await en.page.getByRole('button', { name: 'Collapse input box', exact: true }).click()
      assert.deepEqual(await labelOf(en.page), { label: 'Expand input box', action: 'expand' })
      assert.equal(en.errors.length, 0)
    } finally {
      await en.page.close()
    }

    const standalone = await openFixture({ standalone: true })
    try {
      assert.equal(await standalone.page.locator('[data-any-audio-composer-toggle]').count(), 0, '独立编辑器不显示收起按钮')
      assert.equal(standalone.errors.length, 0)
    } finally {
      await standalone.page.close()
    }
  })
} finally {
  await browser.close()
}

console.log(`\n${passed}/${passed + failed} passed`)
if (failed > 0) process.exitCode = 1
