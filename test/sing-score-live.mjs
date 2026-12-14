#!/usr/bin/env node
/**
 * 真实声库端到端：唱歌保存原谱 → 读谱 → 只重唱改动句 → 应用成新素材。
 *
 * 用本机已安装的 DiffSinger 运行时和声库，输出是真实渲染的 WAV，不是模拟。
 * 运行时/声库没装时整段跳过（不影响 CI）。临时工程与配置都落在 .anyaudio，
 * 跑完删除；不碰用户工程。
 * Run: node test/sing-score-live.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable, Writable } from 'node:stream'
import { singingStatus } from '../src/audio/singing-install.js'
import { createProject, readMaterialIndex, readProject } from '../src/project/store.js'
import { projectDir } from '../src/project/paths.js'
import { resolveMaterialScore } from '../src/project/score.js'
import { singToolDefinition } from '../src/tools/sing.js'
import { handleClipBay } from '../src/host/clipbay-routes.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const status = await singingStatus()
if (!status.ready) {
  console.log(`sing-score-live: singing runtime is not ready (${status.runtime.path}); skipping`)
  process.exit(0)
}

const scratch = join(repoRoot, '.anyaudio', 'test-tmp-sing-live')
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

function sha(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function rms(channels, sampleRate, atSec, lengthSec) {
  const start = Math.max(0, Math.round(atSec * sampleRate))
  const end = Math.min(channels[0].length, start + Math.round(lengthSec * sampleRate))
  let sum = 0
  let count = 0
  for (let i = start; i < end; i++) {
    for (const channel of channels) { sum += channel[i] * channel[i]; count++ }
  }
  return Math.sqrt(sum / Math.max(1, count))
}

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
  return { status: res.statusCode, data, buffer }
}

const ctx = { get: (key) => (key === 'workspaceRegistry' ? { list: () => [{ path: repoRoot }] } : undefined) }
const exec = { agent: { workspaceRoot: repoRoot }, signal: new AbortController().signal }

let projectId = null
let materialId = null
let score = null
let originalSha = null
let preview = null
let appliedId = null

await test('a real sung phrase is saved with its score', async () => {
  const project = await createProject(repoRoot, { name: 'sing-score-live' })
  projectId = project.id
  const result = await singToolDefinition.execute({
    projectId,
    // Two phrases, so "only the changed phrase" has something to prove.
    notes: [
      [0.0, 0.6, 60, '啊'], [0.6, 0.6, 64, '啊'],
      [1.2, 0.2, null, ''],
      [2.0, 0.6, 67, '哦'], [2.6, 0.6, 69, '哦'],
    ],
    trackName: '主唱',
  }, exec)
  materialId = result.attached.materialId
  assert.ok(result.durationSec > 2)
  assert.equal(result.sampleRate, 44100)

  const dir = projectDir(repoRoot, projectId)
  const material = (await readMaterialIndex(repoRoot, projectId)).materials.find((entry) => entry.id === materialId)
  const state = await resolveMaterialScore(dir, material)
  assert.equal(state.editable, true)
  assert.equal(state.score.notes.length, 4)
  assert.equal(state.score.voicebank, result.voicebank)
  score = state.score
  originalSha = sha(await readFile(join(dir, material.file)))

  const wav = await readFile(join(dir, material.file))
  assert.ok(wav.length > 1000)

  const read = await call('/clipbay/score', { query: { id: materialId } })
  assert.equal(read.status, 200, JSON.stringify(read.data))
  assert.equal(read.data.editable, true)
  assert.deepEqual(read.data.notes.map((note) => note.lyric), ['啊', '啊', '哦', '哦'])
})

await test('the real engine re-sings only the edited phrase', async () => {
  assert.ok(score, 'first test produced a score')
  const edited = score.notes.map((note) => ({ ...note }))
  edited[3].midi = 72
  const response = await call('/clipbay/score/render', {
    method: 'POST',
    body: { id: materialId, notes: edited, voicebank: score.voicebank, device: score.device },
  })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.unchanged, false)
  assert.equal(response.data.changedPhrases.length, 1)
  assert.equal(response.data.changedPhrases[0].startSec, 2, 'only the second phrase was re-sung')
  preview = response.data

  const served = await call('/clipbay/score/preview', {
    query: { project: projectId, preview: preview.previewId },
  })
  assert.equal(served.status, 200, JSON.stringify(served.data))
  const { parseWav } = await import('../src/audio/wav.js')
  const wav = parseWav(served.buffer)
  assert.equal(wav.sampleRate, 44100)
  assert.ok(rms(wav.channels, wav.sampleRate, 2.0, 0.4) > 0.002, 'the new take really has sound in the edited phrase')
  assert.ok(rms(wav.channels, wav.sampleRate, 0.2, 0.3) > 0.002, 'the untouched phrase still has its sound')
})

await test('no edit means no render at all', async () => {
  const response = await call('/clipbay/score/render', {
    method: 'POST',
    body: { id: materialId, notes: score.notes, voicebank: score.voicebank, device: score.device },
  })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.unchanged, true, 'the engine must not run for an unchanged score')
})

await test('applying the heard take registers a new material and keeps the original', async () => {
  const edited = score.notes.map((note) => ({ ...note }))
  edited[3].midi = 72
  const response = await call('/clipbay/score/apply', {
    method: 'POST',
    body: {
      id: materialId, previewId: preview.previewId, notes: edited,
      voicebank: score.voicebank, device: score.device,
    },
  })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const material = response.data.material
  appliedId = material.id
  assert.ok(material.id !== materialId)

  const dir = projectDir(repoRoot, projectId)
  const originalMaterial = (await readMaterialIndex(repoRoot, projectId)).materials.find((entry) => entry.id === materialId)
  assert.equal(sha(await readFile(join(dir, originalMaterial.file))), originalSha, 'original audio is byte-identical')

  const appliedState = await resolveMaterialScore(dir, material)
  assert.equal(appliedState.editable, true)
  assert.equal(appliedState.score.notes.find((note) => note.lyric === '哦' && note.midi === 72)?.id, score.notes[3].id)
  assert.equal((await readProject(repoRoot, projectId)).tracks.length, 1, 'project.json still has no extra track')
})

// ---------------------------------------------------------------------------
console.log(`\n${passed}/${passed + failed} passed`)
await rm(scratch, { recursive: true, force: true })
if (projectId) await rm(join(repoRoot, '.anyaudio', 'projects', projectId), { recursive: true, force: true })
if (failed) process.exitCode = 1
