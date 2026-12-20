// The clip bay's own route for 耳朵体检: it reads the saved project, answers
// with the bounded summary, respects the ears switch, and refuses what it cannot
// measure instead of guessing.
import http from 'node:http'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWav } from '../src/audio/wav.js'
import { createProject, saveProject, writeMaterialIndex, readProject } from '../src/project/store.js'
import { materialsDir, projectDir } from '../src/project/paths.js'
import { updateConfig } from '../src/config.js'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const workspace = await mkdtemp(join(tmpdir(), 'anyaudio-clipbay-ears-'))
process.env.ANYAUDIO_CONFIG = join(workspace, 'config.json')
await writeFile(process.env.ANYAUDIO_CONFIG, JSON.stringify({ version: 1, tools: { ears: true } }), 'utf8')

const { registerAnyAudioRoutes } = await import('../src/host/routes.js')
const { readToolSwitches } = await import('../src/tools/switches.js')

const CLIENT = { 'x-any-audio-client': 'any-audio/1' }
let passed = 0
let failed = 0
async function step(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.stack ?? error}`)
  }
}

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0

// A one-second tone the project can actually render.
const sampleRate = 48000
const frames = sampleRate * 2
const channel = new Float32Array(frames)
for (let i = 0; i < frames; i++) channel[i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / sampleRate)
const source = encodeWav({ sampleRate, channels: [channel, channel], bitDepth: 32 })

const project = await createProject(workspace, { name: '体检用例' })
await writeFile(join(materialsDir(workspace, project.id), 'mat_a.wav'), source)
await writeFile(join(materialsDir(workspace, project.id), 'mat_ref.wav'), source)
await writeMaterialIndex(workspace, project.id, {
  materials: [
    { id: 'mat_a', file: 'materials/mat_a.wav', durationSec: 2, kind: 'music' },
    { id: 'mat_ref', file: 'materials/mat_ref.wav', durationSec: 2, kind: 'imported' },
  ],
})
project.tracks = [{
  id: 'trk_main', name: '主唱', category: 'other', muted: false, solo: false,
  items: [{
    id: 'itm_a', material: 'mat_a', startSec: 1, inSec: 0, outSec: 2,
    gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '一段', fx: [],
  }],
}]
await saveProject(workspace, project, { by: 'agent', note: 'fixture' })
const projectId = project.id

let handler = null
const webServer = { register: (route) => { handler = route.handler; return () => {} } }
// The clip bay serves only registered workspaces, so the fixture registers one.
const workspaceRegistry = { list: () => [{ path: workspace }] }
const ctx = {
  get: (id) => (id === 'webServer' ? webServer : id === 'workspaceRegistry' ? workspaceRegistry : undefined),
  inject: (_, fn) => fn(ctx),
  effect: (fn) => fn(),
  logger: { info: () => {} },
}
registerAnyAudioRoutes(ctx, { log: { info: () => {} }, workspaceRoot: workspace })
const apiServer = http.createServer((req, res) => {
  Promise.resolve(handler(req, res)).catch((error) => {
    if (!res.headersSent) res.writeHead(500)
    res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
  })
})
await new Promise((ok) => apiServer.listen(0, '127.0.0.1', ok))
const base = `http://127.0.0.1:${apiServer.address().port}/api/dsh-any-audio`

async function call(path, { method = 'GET', body, headers = CLIENT } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: response.status, data: await response.json() }
}

const query = `?root=${encodeURIComponent(workspace)}&project=${encodeURIComponent(projectId)}`

await step('a check-up answers with metrics, findings and the report path', async () => {
  const before = await stat(join(projectDir(workspace, projectId), 'project.json'))
  const { status, data } = await call(`/clipbay/ears/checkup${query}`, {
    method: 'POST',
    body: { range: { startSec: 1, endSec: 3 } },
  })
  assert.equal(status, 200, JSON.stringify(data))
  assert.equal(data.ok, true)
  assert.ok(data.checkup.loudness.integratedLufs < 0)
  assert.ok(Array.isArray(data.checkup.findings))
  assert.ok(data.checkup.report.endsWith('checkup.md'))
  assert.equal(data.checkup.timeOrigin, 'project')
  assert.ok(data.checkup.range.fromSec === 1 && data.checkup.range.toSec === 3)
  // The metrics travel without the per-100 ms series: the response stays bounded.
  assert.equal(data.checkup.metrics, undefined)
  const after = await stat(join(projectDir(workspace, projectId), 'project.json'))
  assert.equal(before.mtimeMs, after.mtimeMs, 'the project is not written by a check-up')
  const report = await readFile(join(workspace, data.checkup.report), 'utf8').catch(() => '')
  assert.ok(report.includes('声音体检'), 'the report exists on disk')
})

await step('a clip id narrows the check-up to that clip', async () => {
  const { status, data } = await call(`/clipbay/ears/checkup${query}`, { method: 'POST', body: { clips: ['itm_a'] } })
  assert.equal(status, 200, JSON.stringify(data))
  assert.ok(data.checkup.label.includes('片段'))
  assert.deepEqual(data.checkup.project.selection.clipIds, ['itm_a'])
})

await step('an unknown clip is refused with the ids that do exist', async () => {
  const { status, data } = await call(`/clipbay/ears/checkup${query}`, { method: 'POST', body: { clips: ['nope'] } })
  assert.equal(status, 400)
  assert.match(data.error, /itm_a/)
})

await step('a material can be the comparison version', async () => {
  if (!hasFfmpeg) {
    console.log('     (skipped: no ffmpeg)')
    return
  }
  const { status, data } = await call(`/clipbay/ears/checkup${query}`, {
    method: 'POST',
    body: { range: { startSec: 1, endSec: 2 }, compareMaterial: 'mat_ref' },
  })
  assert.equal(status, 200, JSON.stringify(data))
  assert.ok(data.checkup.comparison, 'a comparison came back')
  assert.equal(data.checkup.comparison.comparable, true)
  assert.equal(data.checkup.comparison.window.seconds, 1, 'the window is the shorter side')
  assert.equal(data.checkup.comparison.alignment.sameOrigin, false, 'project seconds are not material seconds')
  assert.ok(data.checkup.comparison.alignment.note.includes('时间原点不同'))
  assert.ok(Array.isArray(data.checkup.comparison.differences))
  assert.ok(data.checkup.comparison.limits.length > 0)
  assert.ok(data.checkup.comparison.limits.some((limit) => limit.includes('只对照对齐窗口')))
})

await step('the GET method and a missing client header are refused', async () => {
  const get = await call(`/clipbay/ears/checkup${query}`)
  assert.equal(get.status, 405)
  const headers = await call(`/clipbay/ears/checkup${query}`, { method: 'POST', body: {}, headers: {} })
  assert.equal(headers.status, 403)
})

await step('the ears switch is obeyed, not bypassed', async () => {
  await updateConfig({ tools: { ...readToolSwitches()?.tools, ears: false } })
  try {
    const { status, data } = await call(`/clipbay/ears/checkup${query}`, { method: 'POST', body: {} })
    assert.equal(status, 409)
    assert.match(data.error, /关掉|开关/)
  } finally {
    await updateConfig({ tools: { ...readToolSwitches()?.tools, ears: true } })
  }
})

await step('a project with nothing on the timeline is refused in words', async () => {
  const empty = await createProject(workspace, { name: '空工程' })
  const { status, data } = await call(
    `/clipbay/ears/checkup?root=${encodeURIComponent(workspace)}&project=${encodeURIComponent(empty.id)}`,
    { method: 'POST', body: {} },
  )
  assert.equal(status, 400)
  assert.match(data.error, /空|没有|clips/)
})

await step('the current saved version is what gets measured after an edit', async () => {
  const edited = await readProject(workspace, projectId)
  edited.tracks[0].items[0].gainDb = -12
  await saveProject(workspace, edited, { by: 'user', note: 'gain' })
  const { data } = await call(`/clipbay/ears/checkup${query}`, { method: 'POST', body: { range: { startSec: 1, endSec: 3 } } })
  assert.ok(data.checkup.loudness.integratedLufs < -20, `after -12 dB the mix is quiet: ${data.checkup.loudness.integratedLufs}`)
})

apiServer.close()
await rm(workspace, { recursive: true, force: true }).catch(() => {})
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
