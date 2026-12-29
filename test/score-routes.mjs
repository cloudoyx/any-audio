#!/usr/bin/env node
/**
 * 演唱谱路由（方案 §4）：读取、旧素材只读、导入、试听、应用、草稿。
 *
 * 用假唱歌进程写真实 WAV，走真实的 HTTP 处理函数；检查应用会登记新素材、
 * 原素材和 project.json 都不被改写，试听结果就是应用结果。
 * Run: node test/score-routes.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable, Writable } from 'node:stream'
import { encodeWav, parseWav } from '../src/audio/wav.js'
import { createProject, readMaterialIndex, readProject } from '../src/project/store.js'
import { projectDir } from '../src/project/paths.js'
import { importGeneratedMaterial } from '../src/project/import.js'
import { buildScore } from '../src/project/score.js'
import { setScoreProcessFactory } from '../src/project/score-render.js'
import { handleClipBay, setEarsReadyProbe, setEarsScoreRunner } from '../src/host/clipbay-routes.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = join(repoRoot, '.anyaudio', 'test-tmp-score-routes')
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

let calls = []
setScoreProcessFactory(() => ({
  async sing(task) {
    calls.push({ notes: task.notes, method: task.method })
    const seconds = task.notes.reduce((sum, note) => sum + note[1], 0)
    const sampleRate = 44100
    const frames = Math.max(1, Math.round(seconds * sampleRate))
    const frequency = 220 * 2 ** ((task.notes[0][2] - 57) / 12)
    const channel = new Float32Array(frames)
    for (let i = 0; i < frames; i++) channel[i] = 0.35 * Math.sin((2 * Math.PI * frequency * i) / sampleRate)
    await writeFile(task.out, encodeWav({ sampleRate, channels: [channel], bitDepth: 16 }))
    return { seconds, notes: task.notes.length, text: task.notes.map((note) => note[3]).join(''), device: 'cpu' }
  },
  async stop() {},
}))

const ctx = {
  get: (key) => (key === 'workspaceRegistry' ? { list: () => [{ path: repoRoot }] } : undefined),
}

function makeResponse() {
  const chunks = []
  const res = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(Buffer.from(chunk))
      callback()
    },
  })
  res.statusCode = 0
  res.headers = {}
  res.writeHead = (status, headers) => {
    res.statusCode = status
    res.headers = headers ?? {}
  }
  res.buffer = () => Buffer.concat(chunks)
  return res
}

async function call(suffix, { method = 'GET', query = {}, body } = {}) {
  const search = new URLSearchParams({ root: repoRoot, project: projectId ?? '', ...query })
  const url = new URL(`http://localhost/api/dsh-any-audio${suffix}?${search}`)
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))])
  req.headers = {}
  const res = makeResponse()
  await handleClipBay(req, res, { url, method, path: suffix, ctx })
  await new Promise((done) => res.on('finish', done).on('error', done))
  const buffer = res.buffer()
  let data = null
  try {
    data = JSON.parse(buffer.toString('utf8'))
  } catch {
    data = null
  }
  return { status: res.statusCode, headers: res.headers, data, buffer }
}

function tone(frames, sampleRate, frequency, fromSec, toSec) {
  const channel = new Float32Array(frames)
  for (let i = Math.round(fromSec * sampleRate); i < Math.min(frames, Math.round(toSec * sampleRate)); i++) {
    channel[i] = 0.2 * Math.sin((2 * Math.PI * frequency * i) / sampleRate)
  }
  return channel
}

function rms(channel, sampleRate, atSec, lengthSec = 0.1) {
  const from = Math.max(0, Math.round(atSec * sampleRate))
  const to = Math.min(channel.length, from + Math.round(lengthSec * sampleRate))
  let sum = 0
  for (let i = from; i < to; i++) sum += channel[i] * channel[i]
  return Math.sqrt(sum / Math.max(1, to - from))
}

function sha(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

const score = buildScore({
  notes: [
    { start: 1, dur: 1, midi: 60, lyric: '一' },
    { start: 2, dur: 1, midi: 62, lyric: '二' },
    { start: 5, dur: 1, midi: 64, lyric: '三' },
  ],
  phrases: [
    { scoreStart: 1, scoreEnd: 3, materialStart: 1, materialEnd: 3.1 },
    { scoreStart: 5, scoreEnd: 6, materialStart: 5, materialEnd: 6.1 },
  ],
  voicebank: 'test-bank',
  device: 'cpu',
  sampleRate: 44100,
  materialDurationSec: 7,
})

const sampleRate = 44100
const frames = 7 * sampleRate
const baseWav = encodeWav({
  sampleRate,
  channels: [tone(frames, sampleRate, 392, 1, 6), tone(frames, sampleRate, 392, 1, 6)],
  bitDepth: 16,
})

let projectId = null
let materialId = null
let originalAudioSha = null

await test('GET score returns the notes saved with the material', async () => {
  const project = await createProject(repoRoot, { name: 'score-routes' })
  projectId = project.id
  const sourcePath = join(scratch, 'base.wav')
  await writeFile(sourcePath, baseWav)
  const imported = await importGeneratedMaterial(repoRoot, projectId, {
    sourcePath, kind: 'sing', snapshotKind: 'sing',
    snapshot: { text: '一二三', device: 'cpu' },
    score, tool: 'anyaudio_sing', label: '一二三',
  })
  materialId = imported.material.id
  originalAudioSha = sha(await readFile(join(projectDir(repoRoot, projectId), imported.material.file)))

  const response = await call('/clipbay/score', { query: { id: materialId } })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.editable, true)
  assert.deepEqual(response.data.notes.map((note) => note.lyric), ['一', '二', '三'])
  assert.equal(response.data.voicebank, 'test-bank')
  assert.equal(response.data.origin, 'score')
  assert.equal(response.data.method, 'direct', 'a direct take is not marked as ear-sourced')
})

await test('converted vocal is editable by conversion only, even with score recovery installed', async () => {
  const svc = { original:materialId, settings:{voice:'v'}, regions:[] }
  const {material} = await importGeneratedMaterial(repoRoot,projectId,{
    sourcePath:join(scratch,'base.wav'), kind:'sing', snapshotKind:'svc',
    snapshot:svc, svc, tool:'anyaudio_sing', label:'换声',
  })
  const {data} = await call('/clipbay/score',{query:{id:material.id}})
  assert.equal(data.reasonCode,'svc')
  assert.equal(data.capabilities.recognize,false)
  assert.equal(data.capabilities.importScore,false)
  for (const action of ['recognize','import']) {
    const result = await call('/clipbay/score/'+action,{method:'POST',body:{id:material.id}})
    assert.equal(result.status,400)
    assert.match(JSON.stringify(result.data),/换声素材/)
  }
})

await test('a legacy material reports what it has and refuses to invent notes', async () => {
  const legacyId = 'mat_legacyroute'
  const dir = projectDir(repoRoot, projectId)
  await writeFile(join(dir, 'sources', `${legacyId}.sing.json`), JSON.stringify({ text: '旧歌', device: 'cpu' }))
  const { registerMaterial } = await import('../src/project/materials.js')
  await registerMaterial(repoRoot, projectId, {
    id: legacyId, file: `materials/${legacyId}.wav`, durationSec: 5, sampleRate: 44100, channels: 2, kind: 'sing',
    source: { kind: 'generated', snapshot: `sources/${legacyId}.sing.json`, tool: 'anyaudio_sing' },
  })
  const response = await call('/clipbay/score', { query: { id: legacyId } })
  assert.equal(response.status, 200)
  assert.equal(response.data.editable, false)
  assert.equal(response.data.notes.length, 0)
  assert.equal(response.data.legacy.text, '旧歌')
})

await test('importing a score makes the legacy material editable, and refuses a silent overwrite', async () => {
  const importBody = {
    id: 'mat_legacyroute',
    notes: [[0, 1, 60, '旧'], [1, 1, 62, '歌']],
    source: 'imported',
  }
  const created = await call('/clipbay/score/import', { method: 'POST', body: importBody })
  assert.equal(created.status, 200, JSON.stringify(created.data))
  assert.equal(created.data.editable, true)
  assert.deepEqual(created.data.notes.map((note) => note.lyric), ['旧', '歌'])
  assert.equal(created.data.estimated, false)

  const again = await call('/clipbay/score/import', { method: 'POST', body: importBody })
  assert.equal(again.status, 409)
  const replaced = await call('/clipbay/score/import', {
    method: 'POST', body: { ...importBody, replace: true, source: 'ears' },
  })
  assert.equal(replaced.status, 200)
  assert.equal(replaced.data.estimated, true, 'an ear-recovered score is marked as an estimate')
})

let preview = null

await test('render returns a real preview WAV at the same length', async () => {
  calls = []
  const edited = [
    { id: 'n1', start: 1, dur: 1, midi: 60, lyric: '一' },
    { id: 'n2', start: 2, dur: 1, midi: 62, lyric: '二' },
    { id: 'n3', start: 5, dur: 1, midi: 76, lyric: '三' },
  ]
  const response = await call('/clipbay/score/render', {
    method: 'POST', body: { id: materialId, notes: edited, voicebank: 'test-bank', device: 'cpu' },
  })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.unchanged, false)
  assert.equal(response.data.changedPhrases.length, 1, 'only the edited phrase was re-sung')
  assert.equal(response.data.changedPhrases[0].startSec, 5)
  preview = response.data
  assert.equal(calls.length, 1, 'only the edited phrase was re-sung')
  assert.equal(calls[0].method, undefined, 'a direct score re-sings with the original method')

  const served = await call('/clipbay/score/preview', {
    query: { project: projectId, preview: preview.previewId },
  })
  assert.equal(served.status, 200, JSON.stringify(served.data))
  assert.equal(served.headers['content-type'], 'audio/wav')
  const wav = parseWav(served.buffer)
  assert.equal(wav.sampleRate, sampleRate)
  assert.ok(Math.abs(wav.channels[0].length / sampleRate - 7) < 0.01)
  // The first phrase is untouched; the second carries the new take.
  assert.ok(rms(wav.channels[0], sampleRate, 1.2, 0.2) > 0.03)
  assert.ok(rms(wav.channels[0], sampleRate, 5.2, 0.2) > 0.03)
  const original = parseWav(await readFile(join(projectDir(repoRoot, projectId), `materials/${materialId}.wav`)))
  assert.ok(Math.abs(original.channels[0][Math.round(1.5 * sampleRate)] - wav.channels[0][Math.round(1.5 * sampleRate)]) < 0.0002)
})

await test('applying the preview registers a new material and keeps the original intact', async () => {
  const before = await readProject(repoRoot, projectId)
  const beforeSha = sha(await readFile(join(projectDir(repoRoot, projectId), `materials/${materialId}.wav`)))
  const response = await call('/clipbay/score/apply', {
    method: 'POST',
    body: {
      id: materialId, previewId: preview.previewId,
      notes: [
        { id: 'n1', start: 1, dur: 1, midi: 60, lyric: '一' },
        { id: 'n2', start: 2, dur: 1, midi: 62, lyric: '二' },
        { id: 'n3', start: 5, dur: 1, midi: 76, lyric: '三' },
      ],
      voicebank: 'test-bank', device: 'cpu',
    },
  })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.unchanged, false)
  const applied = response.data.material
  assert.ok(applied.id !== materialId)
  assert.equal(applied.source.score, `sources/${applied.id}.score.json`)

  const afterSha = sha(await readFile(join(projectDir(repoRoot, projectId), `materials/${materialId}.wav`)))
  assert.equal(afterSha, beforeSha, 'the original audio is untouched')
  assert.equal((await readProject(repoRoot, projectId)).tracks.length, before.tracks.length, 'project.json is untouched')

  const appliedScore = await call('/clipbay/score', { query: { id: applied.id } })
  assert.equal(appliedScore.data.editable, true)
  assert.equal(appliedScore.data.notes.find((note) => note.lyric === '三').midi, 76)

  const index = await readMaterialIndex(repoRoot, projectId)
  assert.ok(index.materials.some((entry) => entry.id === materialId), 'the original material stays registered')
  assert.notEqual(sha(await readFile(join(projectDir(repoRoot, projectId), applied.file))), originalAudioSha,
    'the applied take is a new file, not a rewrite of the original')
})

await test('applying without a preview renders the changed phrase itself', async () => {
  const response = await call('/clipbay/score/apply', {
    method: 'POST',
    body: {
      id: materialId,
      notes: [
        { id: 'n1', start: 1, dur: 1, midi: 60, lyric: '一' },
        { id: 'n2', start: 2, dur: 1, midi: 62, lyric: '二' },
        { id: 'n3', start: 5, dur: 1, midi: 72, lyric: '三' },
      ],
      voicebank: 'test-bank', device: 'cpu',
    },
  })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const wav = parseWav(await readFile(join(projectDir(repoRoot, projectId), response.data.material.file)))
  assert.ok(rms(wav.channels[0], sampleRate, 5.2, 0.2) > 0.03)
})

await test('unapplied drafts round-trip per clip and delete cleanly', async () => {
  const draftScore = { ...score, notes: score.notes.map((note) => ({ ...note })) }
  draftScore.notes[0].lyric = '甲'
  const written = await call('/clipbay/score/draft', {
    method: 'POST',
    body: { itemId: 'itm_route_a', trackId: 'trk_a', materialId, score: draftScore },
  })
  assert.equal(written.status, 200, JSON.stringify(written.data))

  const read = await call('/clipbay/score/draft', { query: { project: projectId } })
  assert.equal(read.status, 200)
  assert.equal(read.data.drafts.itm_route_a.score.notes[0].lyric, '甲')

  const removed = await call('/clipbay/score/draft', {
    method: 'DELETE', query: { project: projectId, item: 'itm_route_a' },
  })
  assert.equal(removed.status, 200)
  const empty = await call('/clipbay/score/draft', { query: { project: projectId } })
  assert.deepEqual(Object.keys(empty.data.drafts), [])
})

await test('an ear-recovered score stays ear-sourced through re-sing, apply and reopen', async () => {
  const earsId = 'mat_earroute'
  const dir = projectDir(repoRoot, projectId)
  await writeFile(join(dir, 'sources', `${earsId}.sing.json`), JSON.stringify({ text: '旧唱', device: 'cpu' }))
  await writeFile(join(dir, `materials/${earsId}.wav`), baseWav)
  const { registerMaterial } = await import('../src/project/materials.js')
  await registerMaterial(repoRoot, projectId, {
    id: earsId, file: `materials/${earsId}.wav`, durationSec: 7, sampleRate: 44100, channels: 2, kind: 'sing',
    source: { kind: 'generated', snapshot: `sources/${earsId}.sing.json`, tool: 'anyaudio_sing' },
  })
  setEarsReadyProbe(async () => ({ ready: { score: true, transcribe: true } }))
  setEarsScoreRunner(async () => ({
    notes: [[1, 1, 60, '一'], [2, 1, 62, '二'], [5, 1, 64, '三']],
  }))
  const recovered = await call('/clipbay/score/recognize', { method: 'POST', body: { id: earsId } })
  assert.equal(recovered.status, 200, JSON.stringify(recovered.data))
  assert.equal(recovered.data.method, 'ears', 'a recovered score is marked ear-sourced')
  assert.equal(recovered.data.estimated, true)

  const edited = [
    { start: 1, dur: 1, midi: 60, lyric: '一' },
    { start: 2, dur: 1, midi: 62, lyric: '二' },
    { start: 5, dur: 1, midi: 76, lyric: '三' },
  ]
  calls = []
  const rendered = await call('/clipbay/score/render', {
    method: 'POST', body: { id: earsId, notes: edited, device: 'cpu' },
  })
  assert.equal(rendered.status, 200, JSON.stringify(rendered.data))
  assert.equal(calls[0].method, 'ears', 'the ear-sourced score re-sings with the accepted method')

  const applied = await call('/clipbay/score/apply', {
    method: 'POST',
    body: { id: earsId, previewId: rendered.data.previewId, notes: edited, device: 'cpu' },
  })
  assert.equal(applied.status, 200, JSON.stringify(applied.data))
  const reopened = await call('/clipbay/score', { query: { id: applied.data.material.id } })
  assert.equal(reopened.data.method, 'ears', 'the marker survives save and reopen')
  assert.equal(reopened.data.notes.find((note) => note.lyric === '三').midi, 76)
})

// ---------------------------------------------------------------------------
console.log(`\n${passed}/${passed + failed} passed`)
await rm(scratch, { recursive: true, force: true })
if (projectId) await rm(join(repoRoot, '.anyaudio', 'projects', projectId), { recursive: true, force: true })
if (failed) process.exitCode = 1
