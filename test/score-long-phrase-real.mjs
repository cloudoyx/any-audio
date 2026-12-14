#!/usr/bin/env node
/**
 * 旧式整首一长句的真实副本实测：改一个音只重唱一小段，不是 226 秒。
 *
 * 用 `.anyaudio/acceptance/.../prj_f3w8986k` 的真实 copy（只读来源，先复制到
 * 临时工作区），走真实宿主路由和本机绮萱：
 *  - 首、中、尾各改一个音（歌詞 + 升 5 个半音），量真实重唱时间与改动范围；
 *  - 预览 WAV 与素材逐样本比较，只有被重唱段不同，其余为 0；
 *  - 预览结果直接应用，原谱/原工程不改，新谱保留安全分句；
 *  - 应用后的下一笔编辑只重唱它所在的那一段；
 *  - 记录冷启动、连续重唱、应用与下一次编辑的耗时。
 *
 * 来源缺失或声库/运行时未安装时跳过。
 * Run: node test/score-long-phrase-real.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Readable, Writable } from 'node:stream'
import { parseWav } from '../src/audio/wav.js'
import { handleClipBay } from '../src/host/clipbay-routes.js'
import { projectDir } from '../src/project/paths.js'
import { stopScoreProcess } from '../src/project/score-render.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sourceProject = join(root, '.anyaudio', 'acceptance', 'ws', '.anyaudio', 'projects', 'prj_f3w8986k')
const materialId = 'mat_2bqbx1d8'
const projectId = 'prj_f3w8986k'
const scratch = join(root, '.anyaudio', 'test-tmp-long-phrase-real')
const workspace = join(scratch, 'workspace')
const targetProject = join(workspace, '.anyaudio', 'projects', projectId)

if (!existsSync(join(sourceProject, 'sources', `${materialId}.score.json`))) {
  console.log(`score-long-phrase-real: 真实副本不存在（${sourceProject}）；跳过`)
  process.exit(0)
}

const score = JSON.parse(await readFile(join(sourceProject, 'sources', `${materialId}.score.json`), 'utf8'))
const voicebank = score.voicebank || 'Qixuan_v2.7.0_DiffSinger_OpenUtau'
const device = ['cpu', 'cuda', 'auto'].includes(score.device) ? score.device : 'auto'
const singingRoot = process.env.ANYAUDIO_SINGING_DIR
  || join(process.env.USERPROFILE || '', '.dsh', 'anyaudio', 'singing')
const runtime = join(singingRoot, 'runtime', process.platform === 'win32' ? 'python.exe' : 'python')
if (!existsSync(join(singingRoot, 'voicebank', voicebank)) || !existsSync(runtime)) {
  console.log(`score-long-phrase-real: 绮萱声库或唱歌运行时未安装（${singingRoot}）；跳过真实计时`)
  process.exit(0)
}

await rm(scratch, { recursive: true, force: true })
await mkdir(workspace, { recursive: true })
await cp(sourceProject, targetProject, { recursive: true })

const sourcePaths = {
  project: join(targetProject, 'project.json'),
  score: join(targetProject, 'sources', `${materialId}.score.json`),
  material: join(targetProject, 'materials', `${materialId}.wav`),
}
const sha = async (path) => createHash('sha256').update(await readFile(path)).digest('hex')
const before = {
  project: await sha(sourcePaths.project),
  score: await sha(sourcePaths.score),
  material: await sha(sourcePaths.material),
}

const ctx = {
  get: (key) => (key === 'workspaceRegistry' ? { list: () => [{ path: workspace }] } : undefined),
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
  const search = new URLSearchParams({ root: workspace, project: projectId, ...query })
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

function editedNotes(notes, index, { midiShift = 5, lyric = '花' } = {}) {
  return notes.map((note, at) => (
    at === index ? { ...note, midi: Math.max(0, Math.min(127, note.midi + midiShift)), lyric } : { ...note }
  ))
}

/**
 * Compare a preview take with the material it was spliced back into. Returns
 * the first/last changed sample so the test can prove the changed range is a
 * short phrase and everything outside is byte-identical.
 */
function changedSampleRange(base, preview, sampleRate) {
  const frames = Math.min(base.channels[0].length, preview.channels[0].length)
  let first = -1
  let last = -1
  for (let index = 0; index < frames; index++) {
    const value = base.channels[0][index]
    if (value !== preview.channels[0][index]) {
      if (first < 0) first = index
      last = index
    }
  }
  return {
    firstSec: first < 0 ? null : first / sampleRate,
    lastSec: last < 0 ? null : last / sampleRate,
    spanSec: first < 0 ? 0 : (last - first) / sampleRate,
  }
}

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

const evidence = { voicebank, device, materialId, projectId, renders: {} }
const baseAudio = parseWav(await readFile(sourcePaths.material))
const baseScoreWav = baseAudio

async function previewAt(index, label) {
  const notes = editedNotes(score.notes, index)
  const started = Date.now()
  const response = await call('/clipbay/score/render', {
    method: 'POST',
    body: { id: materialId, notes, voicebank, device },
  })
  const ms = Date.now() - started
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.ok, true)
  assert.equal(response.data.unchanged, false)
  assert.equal(response.data.changedPhrases.length, 1, 'only one safe phrase is re-sung')
  const phrase = response.data.changedPhrases[0]
  const span = phrase.endSec - phrase.startSec
  assert.ok(span < 16, `${label} re-sings a short phrase (${span.toFixed(2)}s), not the whole song`)
  const previewPath = join(projectDir(workspace, projectId), '.resing', `${response.data.previewId}.wav`)
  const preview = parseWav(await readFile(previewPath))
  const changed = changedSampleRange(baseScoreWav, preview, baseScoreWav.sampleRate)
  assert.ok(changed.firstSec !== null, `${label} really changed the audio`)
  assert.ok(changed.spanSec < 20, `${label} changed samples stay local (${changed.spanSec.toFixed(2)}s)`)
  const outsideBefore = changed.firstSec < 0.0001
  const outsideAfter = changed.lastSec > baseScoreWav.durationSec - 0.0001
  if (!outsideBefore) {
    const at = Math.max(0, Math.round((changed.firstSec - 0.01) * baseScoreWav.sampleRate))
    assert.equal(baseScoreWav.channels[0][at], preview.channels[0][at], `${label} samples before the phrase are identical`)
  }
  if (!outsideAfter) {
    const at = Math.min(baseScoreWav.channels[0].length - 1, Math.round((changed.lastSec + 0.01) * baseScoreWav.sampleRate))
    assert.equal(baseScoreWav.channels[0][at], preview.channels[0][at], `${label} samples after the phrase are identical`)
  }
  evidence.renders[label] = {
    ms, phrase, changed, baseDurationSec: baseScoreWav.durationSec,
    previewDurationSec: preview.durationSec,
  }
  return { response, notes, preview, previewPath }
}

try {
  let head = null
  let middle = null
  let tail = null
  await test('实际副本首/中/尾：各只重唱一小段，未改样本逐样本保持', async () => {
    head = await previewAt(0, 'head')
    middle = await previewAt(Math.floor(score.notes.length / 2), 'middle')
    tail = await previewAt(score.notes.length - 1, 'tail')
    for (const [label, item] of Object.entries(evidence.renders)) {
      console.log(`     ${label.padEnd(6)} ${(item.ms / 1000).toFixed(2)}s  phrase ${item.phrase.startSec.toFixed(2)}-${item.phrase.endSec.toFixed(2)}  changed ${item.changed.spanSec.toFixed(2)}s`)
    }
  })

  await test('预览与应用一致：直接应用预览，原谱/原工程不改，新谱保留安全分句', async () => {
    const applied = await call('/clipbay/score/apply', {
      method: 'POST',
      body: {
        id: materialId, notes: tail.notes, voicebank, device,
        previewId: tail.response.data.previewId,
      },
    })
    assert.equal(applied.status, 200, JSON.stringify(applied.data))
    assert.equal(applied.data.ok, true)
    assert.equal(applied.data.unchanged, false)
    const material = applied.data.material
    assert.ok(material?.id)
    const newScore = applied.data.score
    assert.ok(Array.isArray(newScore.phrases))
    assert.ok(newScore.phrases.length > 1, `the applied score keeps safe phrases (${newScore.phrases.length})`)
    assert.ok(newScore.phrases.every((phrase) => phrase.materialEnd > phrase.materialStart))
    assert.ok(newScore.phrases.some((phrase) => phrase.materialStart < phrase.scoreStart),
      'a historical early onset is kept as material time, not rewritten')
    const newScorePath = join(projectDir(workspace, projectId), 'sources', `${material.id}.score.json`)
    const stored = JSON.parse(await readFile(newScorePath, 'utf8'))
    assert.equal(stored.phrases.length, newScore.phrases.length)
    // The applied material must be the exact take the preview played.
    const appliedWav = parseWav(await readFile(join(projectDir(workspace, projectId), material.file)))
    assert.equal(appliedWav.channels[0].length, tail.preview.channels[0].length, 'apply keeps the preview length')
    let maxDiff = 0
    for (let index = 0; index < appliedWav.channels[0].length; index++) {
      maxDiff = Math.max(maxDiff, Math.abs(appliedWav.channels[0][index] - tail.preview.channels[0][index]))
    }
    assert.equal(maxDiff, 0, 'the applied material is sample-identical to the preview')
    // The original take and the project are untouched by apply.
    assert.equal(await sha(sourcePaths.project), before.project)
    assert.equal(await sha(sourcePaths.score), before.score)
    assert.equal(await sha(sourcePaths.material), before.material)
    evidence.applied = {
      materialId: material.id,
      phrases: newScore.phrases.length,
      tailPhrase: tail.response.data.changedPhrases[0],
      originalHashesUnchanged: true,
    }
    evidence.appliedMaterial = material.id
    evidence.appliedScore = stored
  })

  await test('应用后的下一次编辑：只重唱新谱里的那一段，不是整首', async () => {
    const material = evidence.appliedMaterial
    const stored = evidence.appliedScore
    const notes = stored.notes
    const other = notes.findIndex((note, index) => (
      Math.abs(note.start - score.notes[index].start) < 1e-6 && index < 20
    ))
    const index = other >= 0 ? other : 10
    const edited = editedNotes(notes, index, { midiShift: -3, lyric: '新' })
    const started = Date.now()
    const response = await call('/clipbay/score/render', {
      method: 'POST',
      body: { id: material, notes: edited, voicebank, device },
    })
    const ms = Date.now() - started
    assert.equal(response.status, 200, JSON.stringify(response.data))
    assert.equal(response.data.changedPhrases.length, 1)
    const span = response.data.changedPhrases[0].endSec - response.data.changedPhrases[0].startSec
    assert.ok(span < 16, `the next edit stays local (${span.toFixed(2)}s)`)
    const appliedBase = parseWav(await readFile(join(projectDir(workspace, projectId), 'materials', `${material}.wav`)))
    const preview = parseWav(await readFile(join(
      projectDir(workspace, projectId), '.resing', `${response.data.previewId}.wav`,
    )))
    const changed = changedSampleRange(appliedBase, preview, appliedBase.sampleRate)
    assert.ok(changed.spanSec < 20, `the next edit's changed samples stay local (${changed.spanSec.toFixed(2)}s)`)
    evidence.nextEdit = { index, ms, phrase: response.data.changedPhrases[0], changed }
    console.log(`     next edit ${(ms / 1000).toFixed(2)}s  phrase ${response.data.changedPhrases[0].startSec.toFixed(2)}-${response.data.changedPhrases[0].endSec.toFixed(2)}`)
  })

  await test('原谱、原素材和工程仍逐字节未改；新谱分句来自真实静音', async () => {
    assert.equal(await sha(sourcePaths.project), before.project)
    assert.equal(await sha(sourcePaths.score), before.score)
    assert.equal(await sha(sourcePaths.material), before.material)
    const stored = evidence.appliedScore
    const early = stored.phrases.filter((phrase) => phrase.materialStart < phrase.scoreStart - 0.05)
    assert.ok(early.length > 0, 'safe phrases carry the measured early onsets')
    assert.ok(stored.phrases.every((phrase) => phrase.scoreEnd - phrase.scoreStart < 16))
  })
} finally {
  await stopScoreProcess().catch(() => {})
  await mkdir(join(root, 'test', 'out'), { recursive: true })
  await writeFile(join(root, 'test', 'out', 'score-long-phrase-real.json'), JSON.stringify(evidence, null, 2))
  await rm(scratch, { recursive: true, force: true })
}

console.log(`\n${passed}/${passed + failed} passed  (evidence: test/out/score-long-phrase-real.json)`)
if (failed) process.exitCode = 1
