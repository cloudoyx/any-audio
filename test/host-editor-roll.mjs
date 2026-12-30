#!/usr/bin/env node
/**
 * Codex / WorkBuddy 的独立剪辑台能否从轨头进入卷帘窗。
 *
 * 两套桥都提供自己的 editor.html 与构建出的 editor.js。这里用真实桥服务、
 * 临时工作区里的真实工程和真实 Chromium 走同一条路径：独立页 → 改谱 → 改一字
 * 并撤销。DSP、声库、耳朵模型都不参与；试听 WAV 用内存中的短音替代。
 * 每套桥只用它自己的入口和资源，不回退到 DSH 的统一客户端。
 *
 * 需要先构建桥接编辑器。缺少 playwright-core 或 Chromium 时跳过。
 * Run: node test/host-editor-roll.mjs
 * 验证打包结果：node test/host-editor-roll.mjs --packaged
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { encodeWav } from '../src/audio/wav.js'
import { createProject, readProject } from '../src/project/store.js'
import { attachMaterialFile } from '../src/project/attach.js'
import { buildScore } from '../src/project/score.js'
import { setStorageRoot } from '../src/storage.js'
import { stopSvc } from '../src/audio/svc-process.js'
const liveSvc = process.argv.includes('--svc-live')

const root = dirname(dirname(fileURLToPath(import.meta.url)))
let chromium
try {
  ({ chromium } = createRequire(import.meta.url)('playwright-core'))
} catch {
  console.log('host-editor-roll: playwright-core is not installed; skipping (npm install --no-save playwright-core)')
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
  const base = join(process.env.LOCALAPPDATA || '', 'ms-playwright')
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
  console.log('host-editor-roll: no Chromium found; skipping (set ROLL_CHROME)')
  process.exit(0)
}

const packaged = process.argv.includes('--packaged')
const hosts = [
  { name: 'Codex', dir: 'codex', packagedBridge: join(root, 'dist-codex', 'market', 'plugins', 'anyaudio', 'runtime', 'codex', 'bridge') },
  { name: 'WorkBuddy', dir: 'workbuddy', packagedBridge: join(root, 'dist', 'anyaudio', 'runtime', 'workbuddy', 'bridge') },
].map((host) => {
  const bridgeDir = packaged ? host.packagedBridge : join(root, host.dir, 'bridge')
  return { ...host, bridgeDir, publicDir: join(bridgeDir, 'public') }
})
const builtHosts = hosts.filter((host) => existsSync(join(host.bridgeDir, 'server.mjs')) && existsSync(join(host.publicDir, 'editor.js')) && existsSync(join(host.publicDir, 'editor.html')))
if (packaged && builtHosts.length !== hosts.length) {
  throw new Error(`packaged bridge artifacts missing; build both host packages first (${builtHosts.map((host) => host.name).join(', ')})`)
}
if (builtHosts.length === 0) {
  console.log('host-editor-roll: bridge editor bundles are not built; skipping (run the host build-editor scripts)')
  process.exit(0)
}

const scratch = await mkdtemp(join(tmpdir(), 'anyaudio-editor-roll-'))
const workspace = join(scratch, 'workspace')
const tone = Buffer.from(encodeWav({
  sampleRate: 48000,
  channels: [new Float32Array(48000).fill(0.02), new Float32Array(48000).fill(0.02)],
  bitDepth: 16,
}))

let passed = 0
let failed = 0
let browser

async function test(name, run) {
  try {
    await run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.message || error}`)
  }
}

async function seedProject(host) {
  const name = `卷帘窗入口验证 · ${host.name}`
  const created = await createProject(workspace, { name })
  const audio = join(scratch, `${host.dir}-vocal.wav`)
  const seconds = 1.4
  const sampleRate = 8000
  const frames = Math.round(seconds * sampleRate)
  const channel = new Float32Array(frames)
  for (let i = 0; i < frames; i++) channel[i] = 0.02 * Math.sin(2 * Math.PI * 220 * i / sampleRate)
  await writeFile(audio, Buffer.from(encodeWav({ sampleRate, channels: [channel], bitDepth: 16 })))
  const score = buildScore({
    notes: [
      { id: 'n1', start: 0.1, dur: 0.3, midi: 60, lyric: '啊' },
      { id: 'n2', start: 0.55, dur: 0.3, midi: 64, lyric: '哦' },
      { id: 'n3', start: 0.95, dur: 0.3, midi: 67, lyric: '呀' },
    ],
    voicebank: 'Qixuan', device: 'cpu', durationSec: seconds, materialDurationSec: seconds,
    phrases: [{ scoreStart: 0.1, scoreEnd: 1.25, materialStart: 0.1, materialEnd: 1.3 }],
  })
  const attached = await attachMaterialFile(workspace, created.id, audio, {
    kind: 'sing', trackName: '主唱', category: 'tts', label: '验证演唱', autoStart: true, allowOverlap: false,
    snapshotKind: 'sing', snapshot: { text: '啊哦呀', device: 'cpu' }, score, tool: 'anyaudio_sing',
  })
  return { projectId: created.id, materialId: attached.materialId, name }
}

try {
  browser = await chromium.launch({
    executablePath, headless: true, args: ['--autoplay-policy=no-user-gesture-required', '--mute-audio'],
  })
  for (const host of builtHosts) {
    const bridgeModule = await import(pathToFileURL(join(host.bridgeDir, 'server.mjs')).href)
    const bridge = bridgeModule.createBridge({
      dataDir: join(scratch, `${host.dir}-data`), roots: [workspace], portBase: 0, portSpan: 1, writeAddress: false,
    })
    const info = await bridge.start()
    setStorageRoot(liveSvc ? join(root,'output','换声 验收') : join(scratch,host.dir+'-data'))
    const page = await browser.newPage({ viewport: { width: 1400, height: 800 } })
    page.setDefaultTimeout(6000)
    const errors = []
    const requested = []
    const renderRequests = []
    let seeded
    page.on('pageerror', (error) => errors.push(error.message))
    page.on('request', (request) => requested.push(new URL(request.url()).pathname))
    try {
      await test(`${host.name}${packaged ? ' 打包产物' : ''}: 独立剪辑台加载自己的编辑器资源，并从演唱轨打开卷帘窗`, async () => {
        seeded = await seedProject(host)
        await page.route('**/api/dsh-any-audio/clipbay/score/render', async (route) => {
          const body = route.request().postDataJSON()
          renderRequests.push(body.notes)
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
            ok: true, unchanged: false, previewId: 'pv_host_probe', url: `/api/dsh-any-audio/clipbay/score/preview?preview=pv_host_probe&project=${seeded.projectId}`,
            durationSec: 1.4, changedPhrases: [{ startSec: 0.1, endSec: 1.3 }], notes: body.notes,
          }) })
        })
        await page.route('**/api/dsh-any-audio/clipbay/score/preview?*', (route) => route.fulfill({ status: 200, contentType: 'audio/wav', body: tone }))
        const scripts = []
        page.on('response', (response) => {
          if (response.url().endsWith('/editor.js')) scripts.push({ url: response.url(), status: response.status(), contentType: response.headers()['content-type'] })
        })
        await page.goto(`${info.url}editor?project=${seeded.projectId}`)
        await page.getByRole('button', { name: new RegExp(seeded.name) }).waitFor({ timeout: 5000 })
        await page.getByRole('button', { name: new RegExp(seeded.name) }).click()
        await page.getByText('主唱', { exact: true }).first().waitFor({ timeout: 5000 })
        assert.ok(scripts.some((entry) => entry.status === 200 && /javascript/.test(entry.contentType)), `独立剪辑台应加载自己的 editor.js：${JSON.stringify(scripts)}`)
        await page.getByRole('button', { name:'历史版本',exact:true }).click()
        const versions = page.getByRole('dialog').filter({ hasText:'历史版本' })
        await versions.getByPlaceholder('版本名称').fill('初稿')
        await versions.getByRole('button',{ name:'保存版本' }).click()
        await versions.getByRole('button',{ name:'比较',exact:true }).click({ timeout:5000 })
        await versions.getByText('没有差异').waitFor({ timeout:5000 })
        await versions.getByRole('button',{ name:'恢复所选版本' }).click()
        await versions.getByRole('button',{ name:'确认恢复' }).click()
        await versions.waitFor({ state:'hidden',timeout:5000 })
        const { projectToolDefinition } = await import('../src/tools/project.js')
        // Restore also reloads the project. Wait for the subsequent Agent revision specifically.
        const refreshed = page.waitForResponse(async r => r.url().includes('/clipbay/project?root=') &&
          r.status() === 200 && (await r.json()).project?.composition?.intent === '同步验证',{ timeout:12000 })
        await projectToolDefinition.execute({ mode:'structure',projectId:seeded.projectId,intent:'同步验证' },{ agent:{ workspaceRoot:workspace } })
        const updated = await refreshed
        assert.equal((await updated.json()).project.composition.intent,'同步验证')
        const point = await page.locator('[data-envelope-entry]').first().evaluate(el => {
          const r = el.parentElement.getBoundingClientRect()
          return [r.left + r.width * 0.45, r.top + r.height * 0.65]
        })
        await page.mouse.click(...point)
        const head = page.getByText('主唱',{exact:true}).first().locator('../..')
        assert.equal(await page.getByRole('button',{name:'换声',exact:true}).count(),1)
        assert.equal(await head.getByRole('button',{name:'改谱',exact:true}).count(),1)
        await head.getByRole('button',{name:'换声',exact:true}).click()
        const svc = page.getByRole('dialog',{name:'歌声转换'})
        const wave = await svc.locator('canvas').first().boundingBox()
        await page.mouse.move(wave.x+wave.width*0.3,wave.y+20)
        await page.mouse.down()
        await page.mouse.move(wave.x+wave.width*0.6,wave.y+20)
        await page.mouse.up()
        const selected = await svc.getByText(/仅调整选区/).innerText()
        assert.equal((await svc.locator('canvas').first().boundingBox()).y,wave.y)
        await svc.getByRole('checkbox',{name:'连听前后各 1 秒'}).check()
        await svc.getByText(/试听 0–1.4 秒，调整范围不变/).waitFor()
        assert.equal(await svc.getByText(/仅调整选区/).innerText(),selected)
        if (liveSvc) {
          const response = action => page.waitForResponse(r=>r.url().includes('/clipbay/svc?') &&
            r.request().postDataJSON()?.action===action,{timeout:120000})
          const preview = response('preview')
          const contextAudio = svc.getByRole('checkbox',{name:'连听前后各 1 秒'})
          await contextAudio.uncheck()
          await svc.getByRole('button',{name:'生成试听'}).click()
          await contextAudio.check()
          const take = await (await preview).json()
          assert.ok(take.token, take.error)
          await svc.getByText('本次试听',{exact:true}).waitFor()
          assert.ok(Math.abs((await svc.locator('[data-svc-playhead]').boundingBox()).x-wave.x)<2)
          const media = page.waitForResponse(r=>r.url().includes('/clipbay/svc/audio?'))
          await svc.getByRole('button',{name:'播放',exact:true}).click()
          assert.ok((await media).ok())
          const apply = response('apply')
          await svc.getByRole('button',{name:'应用到此片段'}).click()
          const applied = await (await apply).json()
          assert.equal(applied.material.source.svc.original,seeded.materialId)
          await svc.waitFor({state:'hidden'})
          assert.deepEqual(errors,[])
          return
        }
        await svc.getByText(/请先到.*安装歌声转换/).waitFor()
        assert.equal(await svc.getByRole('button',{name:'生成试听'}).isDisabled(),true)
        await svc.getByRole('button',{name:'取消'}).click()
        const edit = page.getByRole('button', { name: '改谱', exact: true })
        await edit.waitFor({ timeout: 3000 })
        await edit.click()
        await page.locator('[data-roll-overlay]').waitFor({ timeout: 4000 })
        await page.getByText('3 个音', { exact: true }).waitFor({ timeout: 3000 })
        const field = page.locator('input[data-roll-lyric]').first()
        await field.fill('花')
        await field.press('Enter')
        await page.locator('[data-roll-overlay]').getByText('未应用修改', { exact: true }).waitFor({ timeout: 2000 })
        const overlay = page.locator('[data-roll-overlay]')
        const undo = overlay.getByRole('button', { name: '撤销', exact: true })
        assert.equal(await undo.isDisabled(), false, '编辑后撤销应可用')
        await undo.click()
        await overlay.getByText('与当前演唱一致', { exact: true }).waitFor({ timeout: 2000 })
        assert.equal(errors.length, 0, errors.join('\n'))
        assert.ok(requested.some((path) => path === '/editor.js'), '编辑器脚本由该桥自己的独立页面加载')
        assert.ok(!requested.some((path) => /\/ears(\/|$)|recognize|install|model|voicebank.*install/i.test(path)), `打开已有谱不应调用耳朵或安装接口：${JSON.stringify(requested)}`)
        assert.equal(renderRequests.length, 0, '只改草稿、撤销后不应触发声库重唱')
        const saved = await readProject(workspace, seeded.projectId)
        assert.equal(saved.tracks[0].items[0].material, seeded.materialId, '只编辑草稿，未写回应用后的素材')
        const draftAfterUndo = await fetch(`${info.url}api/dsh-any-audio/clipbay/score/draft?root=${encodeURIComponent(workspace)}&project=${seeded.projectId}`, { headers: { cookie: (await page.context().cookies()).map((cookie) => `${cookie.name}=${cookie.value}`).join('; ') } }).then((response) => response.json())
        assert.deepEqual(draftAfterUndo.drafts ?? {}, {}, '撤销回原谱后不应留下待应用草稿')
        const artifact = packaged ? 'packaged' : 'source'
        await page.locator('[data-roll-overlay]').screenshot({ path: join(root, 'test', 'out', `roll-host-${host.dir}-${artifact}.png`) })
      })
    } finally {
      await page.close()
      if (liveSvc) await stopSvc()
      await bridge.stop()
    }
  }
} finally {
  await browser?.close()
  await rm(scratch, { recursive: true, force: true })
}

console.log(`\n${passed}/${passed + failed} passed`)
if (failed) process.exitCode = 1
