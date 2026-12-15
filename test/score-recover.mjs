#!/usr/bin/env node
/**
 * 旧演唱轨「恢复可编辑谱」（方案 §4 旧工程）。
 *
 * 只在用户点击时调用耳朵既有识谱函数；成功写一份标为估算的谱，原音频和
 * project.json 都不动。未安装时只提示设置页，绝不安装。
 *
 * 成功路径使用 .anyaudio/ears-test/round2/out-danyuan 的真实 GAME 输出摘录
 * （test/fixtures/ears-danyuan-singing-notes.json）；本机耳朵组件未安装，
 * 因此用既有的实测输出注入渲染结果，并在测试名里标明。
 *
 * 另外两条用例走耳朵现在的默认交付形状：只给谱面引用（earsJob），音符和
 * 分句都要从 .anyaudio/ears/<任务>/score.json 读回。旧式整份音符清单仍要兼容。
 * Run: node test/score-recover.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable, Writable } from 'node:stream'
import { encodeWav } from '../src/audio/wav.js'
import { createProject, readMaterialIndex, readProject, saveProject } from '../src/project/store.js'
import { projectDir } from '../src/project/paths.js'
import { registerMaterial } from '../src/project/materials.js'
import { resolveMaterialScore } from '../src/project/score.js'
import { handleClipBay, setEarsReadyProbe, setEarsScoreRunner } from '../src/host/clipbay-routes.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = join(repoRoot, '.anyaudio', 'test-tmp-score-recover')
process.env.ANYAUDIO_CONFIG = join(scratch, 'config.json')
process.env.ANYAUDIO_STATE = join(scratch, 'state.json')
await rm(scratch, { recursive: true, force: true })
await mkdir(scratch, { recursive: true })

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

const notes = JSON.parse(await readFile(join(repoRoot, 'test', 'fixtures', 'ears-danyuan-singing-notes.json'), 'utf8'))
const calls = []
setEarsScoreRunner(async (options) => {
  calls.push(options)
  return { notes, missing: [{ text: '酒', at: 'no-note' }], flags: [{ phrase: 1, kind: 'estimated' }] }
})

const ctx = { get: (key) => (key === 'workspaceRegistry' ? { list: () => [{ path: repoRoot }] } : undefined) }

function makeResponse() {
  const chunks = []
  const res = new Writable({
    write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback() },
  })
  res.statusCode = 0
  res.headers = {}
  res.writeHead = (code, headers) => { res.statusCode = code; res.headers = headers ?? {} }
  res.buffer = () => Buffer.concat(chunks)
  return res
}

async function call(suffix, { method = 'GET', query = {}, body } = {}) {
  const search = new URLSearchParams({ root: repoRoot, project: projectId, ...query })
  const url = new URL(`http://localhost/api/dsh-any-audio${suffix}?${search}`)
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.headers = {}
  const res = makeResponse()
  await handleClipBay(req, res, { url, method, path: suffix, ctx })
  await new Promise((done) => res.on('finish', done).on('error', done))
  const buffer = res.buffer()
  let data = null
  try { data = JSON.parse(buffer.toString('utf8')) } catch { data = null }
  return { status: res.statusCode, data }
}

function sha(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

const scratchWav = join(scratch, 'old-vocal.wav')
await writeFile(scratchWav, encodeWav({
  sampleRate: 48000,
  channels: [new Float32Array(48000 * 8), new Float32Array(48000 * 8)],
  bitDepth: 16,
}))

let projectId = null
let originalAudioSha = null
let originalProjectSha = null
const oldLyrics = '明月几时有把酒问青天'

await test('an old singing take without a score can be described', async () => {
  const project = await createProject(repoRoot, { name: 'recover-old-sing' })
  projectId = project.id
  const dir = projectDir(repoRoot, projectId)
  await mkdir(join(dir, 'sources'), { recursive: true })
  await writeFile(join(dir, 'sources', 'mat_old.sing.json'), JSON.stringify({ text: oldLyrics, device: 'cpu' }))
  const wavPath = join(dir, 'materials', 'mat_old.wav')
  await mkdir(join(dir, 'materials'), { recursive: true })
  await writeFile(wavPath, await readFile(scratchWav))
  await registerMaterial(repoRoot, projectId, {
    id: 'mat_old', file: 'materials/mat_old.wav', durationSec: 8,
    sampleRate: 48000, channels: 2, kind: 'sing',
    source: {
      kind: 'generated',
      snapshot: 'sources/mat_old.sing.json',
      tool: 'anyaudio_sing',
      label: '旧演唱',
    },
  })
  const projectWithTrack = await readProject(repoRoot, projectId)
  projectWithTrack.tracks = [{
    id: 'trk_old', name: '主唱', category: 'tts', muted: false, solo: false,
    items: [{
      id: 'itm_old', material: 'mat_old', startSec: 10, inSec: 0, outSec: 8,
      gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '旧演唱', fx: [],
    }],
  }]
  await saveProject(repoRoot, projectWithTrack, { by: 'agent', note: 'legacy take' })
  originalAudioSha = sha(await readFile(wavPath))
  originalProjectSha = sha(await readFile(join(dir, 'project.json')))
})

await test('missing Ears only points at the settings page and writes nothing', async () => {
  setEarsReadyProbe(async () => ({ ready: { separate: false, transcribe: false, score: false } }))
  const before = await call('/clipbay/score', { query: { id: 'mat_old' } })
  assert.equal(before.status, 200)
  assert.equal(before.data.editable, false)
  assert.equal(before.data.capabilities.recognize, false)
  assert.ok(before.data.capabilities.recognizeHint.includes('设置'))

  const response = await call('/clipbay/score/recognize', { method: 'POST', body: { id: 'mat_old' } })
  assert.equal(response.status, 409)
  assert.ok(response.data.error.includes('设置'), response.data.error)
  assert.ok(response.data.error.includes('不会自动安装'))
  const dir = projectDir(repoRoot, projectId)
  await assert.rejects(readFile(join(dir, 'sources', 'mat_old.score.json')), /ENOENT/)
  assert.equal(sha(await readFile(join(dir, 'materials', 'mat_old.wav'))), originalAudioSha)
})

await test('a user click recovers the real measured notes as an estimated score', async () => {
  setEarsReadyProbe(async () => ({ ready: { separate: false, transcribe: true, score: true } }))
  const before = await call('/clipbay/score', { query: { id: 'mat_old' } })
  assert.equal(before.data.capabilities.recognize, true)
  assert.equal(calls.length, 0, 'reading the score never runs Ears')

  const response = await call('/clipbay/score/recognize', { method: 'POST', body: { id: 'mat_old' } })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.editable, true)
  assert.equal(response.data.estimated, true)
  assert.equal(response.data.source, 'ears')
  assert.equal(response.data.notes.length, notes.length)
  assert.equal(response.data.recovery.notes, notes.length)
  assert.equal(response.data.recovery.missing, 1)
  assert.equal(response.data.recovery.flags, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].lyrics, oldLyrics, 'known lyrics from the old record are passed to Ears')
  assert.ok(calls[0].input.endsWith('mat_old.wav'))
  assert.ok(calls[0].input.startsWith(projectDir(repoRoot, projectId)))

  const dir = projectDir(repoRoot, projectId)
  const score = JSON.parse(await readFile(join(dir, 'sources', 'mat_old.score.json'), 'utf8'))
  assert.equal(score.source, 'ears')
  assert.equal(score.estimated, true)
  assert.equal(score.notes.length, notes.length)
  const index = await readMaterialIndex(repoRoot, projectId)
  const material = index.materials.find((entry) => entry.id === 'mat_old')
  assert.equal(material.source.score, 'sources/mat_old.score.json')
  assert.equal(sha(await readFile(join(dir, 'materials', 'mat_old.wav'))), originalAudioSha, 'the original audio is byte-identical')
  assert.equal(sha(await readFile(join(dir, 'project.json'))), originalProjectSha, 'project.json is untouched')
})

await test('recovering again refuses to overwrite the recovered score', async () => {
  const dir = projectDir(repoRoot, projectId)
  const before = sha(await readFile(join(dir, 'sources', 'mat_old.score.json')))
  const response = await call('/clipbay/score/recognize', { method: 'POST', body: { id: 'mat_old' } })
  assert.equal(response.status, 409)
  assert.ok(response.data.error.includes('已经有谱'))
  assert.equal(sha(await readFile(join(dir, 'sources', 'mat_old.score.json'))), before)
})

// ---------------------------------------------------------------------------
// 耳朵默认交付的是谱面引用，不是整份音符；恢复功能必须按引用把谱读回来。
const linkedJob = 'recover-job-link'
const linkedJobDir = join(repoRoot, '.anyaudio', 'ears', linkedJob)
await mkdir(linkedJobDir, { recursive: true })
await writeFile(join(linkedJobDir, 'score.json'), JSON.stringify({
  kind: 'anyaudio-roll-score',
  notes: [
    { start: 0.2, dur: 0.6, midi: 60, lyric: '明' },
    { start: 0.8, dur: 0.6, midi: 62, lyric: '月' },
    { start: 2.4, dur: 0.6, midi: 65, lyric: '酒' },
    { start: 3, dur: 0.8, midi: 64, lyric: '问' },
  ],
  review: [
    { index: 1, start: 0.2, end: 1.4, words: ['明月'] },
    { index: 2, start: 2.4, end: 3.8, words: ['酒问'] },
  ],
}), 'utf8')

async function registerOldTake(id) {
  const dir = projectDir(repoRoot, projectId)
  await writeFile(join(dir, 'materials', `${id}.wav`), await readFile(scratchWav))
  await registerMaterial(repoRoot, projectId, {
    id, file: `materials/${id}.wav`, durationSec: 8,
    sampleRate: 48000, channels: 2, kind: 'sing',
    source: { kind: 'generated', tool: 'anyaudio_sing', label: '旧演唱' },
  })
}

await test('a score reference is read back with its phrases intact', async () => {
  await registerOldTake('mat_link')
  setEarsScoreRunner(async () => ({ handoff: { earsJob: linkedJob, notes: 4 }, notes: [] }))
  const response = await call('/clipbay/score/recognize', { method: 'POST', body: { id: 'mat_link' } })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.editable, true)
  assert.equal(response.data.estimated, true)
  assert.equal(response.data.source, 'ears')
  assert.equal(response.data.notes.length, 4, 'the notes come from the referenced job, not from the reply')
  const score = JSON.parse(await readFile(join(projectDir(repoRoot, projectId), 'sources', 'mat_link.score.json'), 'utf8'))
  assert.equal(score.notes.length, 4)
  assert.equal(score.phrases.length, 2, 'both sentence boundaries survive, so a later retake stays per phrase')
  assert.equal(score.estimated, true)
  assert.equal(score.source, 'ears')
})

await test('a broken reference says the score exists but cannot be read', async () => {
  await registerOldTake('mat_broken')
  setEarsScoreRunner(async () => ({ handoff: { earsJob: 'no-such-job' }, notes: [] }))
  const response = await call('/clipbay/score/recognize', { method: 'POST', body: { id: 'mat_broken' } })
  assert.equal(response.status, 422)
  assert.ok(response.data.error.includes('已经识谱'), response.data.error)
  assert.ok(response.data.error.includes('没有这个耳朵任务'), response.data.error)
  assert.ok(!response.data.error.includes('没有从这段人声恢复出音符'), 'must not claim Ears found nothing')
})

await test('ordinary imported audio is not recovered from this entry', async () => {
  const dir = projectDir(repoRoot, projectId)
  await writeFile(join(dir, 'materials', 'mat_import.wav'), await readFile(scratchWav))
  await registerMaterial(repoRoot, projectId, {
    id: 'mat_import', file: 'materials/mat_import.wav', durationSec: 8,
    sampleRate: 48000, channels: 2, kind: 'imported',
    source: { kind: 'imported', originalName: 'vocal.wav' },
  })
  const response = await call('/clipbay/score/recognize', { method: 'POST', body: { id: 'mat_import' } })
  assert.equal(response.status, 400)
  assert.ok(response.data.error.includes('只有演唱素材'))
  const get = await call('/clipbay/score', { query: { id: 'mat_import' } })
  assert.equal(get.data.capabilities.recognize, false)
})

await test('unknown material ids stay inside the project and 404', async () => {
  const response = await call('/clipbay/score/recognize', {
    method: 'POST', body: { id: '../../etc/passwd' },
  })
  assert.equal(response.status, 404)
})

// ---------------------------------------------------------------------------
console.log(`\n${passed}/${passed + failed} passed (success path uses captured GAME output)`)
await rm(scratch, { recursive: true, force: true })
await rm(linkedJobDir, { recursive: true, force: true })
try { await rm(join(repoRoot, '.anyaudio', 'ears')) } catch { /* another job may live here */ }
if (projectId) await rm(join(repoRoot, '.anyaudio', 'projects', projectId), { recursive: true, force: true })
if (failed) process.exitCode = 1
