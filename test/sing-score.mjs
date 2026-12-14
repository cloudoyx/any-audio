#!/usr/bin/env node
/**
 * 唱歌保存原谱（耳朵产品方案 §4）。
 *
 * 用假唱歌进程写真实 WAV，检查：新唱素材的谱文件、素材索引引用、时间轴与
 * 静默一致、旧素材只读不造谱、导入谱后可编辑、草稿按片段隔离、局部重唱范围。
 * Run: node test/sing-score.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWav, parseWav } from '../src/audio/wav.js'
import { createProject, readMaterialIndex, readProject } from '../src/project/store.js'
import { projectDir } from '../src/project/paths.js'
import { updateMaterial } from '../src/project/materials.js'
import {
  allPhraseRegions, deleteRollDraft, derivePhrases, normalizeScore,
  planRegions, prepareImportedScore, readRollDrafts, readScoreFile, resolveMaterialScore,
  scoreRelPath, scoreToMidiNotes, writeRollDraft, writeScoreFile,
} from '../src/project/score.js'
import { setSingingProcessFactory, singToolDefinition } from '../src/tools/sing.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = join(repoRoot, '.anyaudio', 'test-tmp-sing-score')
process.env.ANYAUDIO_CONFIG = join(scratch, 'config.json')
process.env.ANYAUDIO_STATE = join(scratch, 'state.json')
await rm(scratch, { recursive: true, force: true })
await mkdir(scratch, { recursive: true })

const exec = { agent: { workspaceRoot: repoRoot }, signal: new AbortController().signal }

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

// Fake engine: a sine at the first note's pitch plus 0.3s tail, so the composed
// material can be checked for "sound exactly where the score says".
const calls = []
setSingingProcessFactory(() => ({
  async sing(task) {
    calls.push({ notes: task.notes })
    const seconds = task.notes.reduce((sum, note) => sum + note[1], 0) + 0.3
    const frames = Math.max(1, Math.round(seconds * 44100))
    const frequency = 440 * 2 ** ((task.notes[0][2] - 69) / 12)
    const channel = new Float32Array(frames)
    for (let i = 0; i < frames; i++) channel[i] = 0.25 * Math.sin((2 * Math.PI * frequency * i) / 44100)
    await writeFile(task.out, encodeWav({ sampleRate: 44100, channels: [channel], bitDepth: 16 }))
    return {
      seconds,
      notes: task.notes.length,
      text: task.notes.map((note) => note[3]).filter(Boolean).join(''),
      device: 'cpu',
    }
  },
  async stop() {},
}))

function rmsAt(channels, sampleRate, atSec, lengthSec = 0.12) {
  const start = Math.max(0, Math.round(atSec * sampleRate))
  const end = Math.min(channels[0].length, start + Math.round(lengthSec * sampleRate))
  let sum = 0
  let count = 0
  for (let i = start; i < end; i++) {
    for (const channel of channels) {
      sum += channel[i] * channel[i]
      count++
    }
  }
  return Math.sqrt(sum / Math.max(1, count))
}

async function readMaterialWav(projectId, materialId) {
  const wav = parseWav(await readFile(join(projectDir(repoRoot, projectId), 'materials', `${materialId}.wav`)))
  return { ...wav, rmsAt: (at, length) => rmsAt(wav.channels, wav.sampleRate, at, length) }
}

async function freshProject(name) {
  const project = await createProject(repoRoot, { name })
  createdProjects.push(project.id)
  return project.id
}

const createdProjects = []
const lyrics = ['一', '闪', '亮', '晶', '晶', '亮']
let sung = null

await test('sing writes a score beside the material and keeps rests as silence', async () => {
  const projectId = await freshProject('sing-score-new')
  const notes = [
    // First phrase starts at 1.0s, so the material must carry that lead-in.
    [1.0, 0.4, 60, '一'], [1.4, 0.4, 60, '闪'], [1.8, 0.4, 67, '亮'],
    [2.2, 0.5, null, ''],
    // Second phrase at 6.0s: the 3.8s between the phrases stays silent.
    [6.0, 0.4, 67, '晶'], [6.4, 0.4, 69, '晶'], [6.8, 0.4, 69, '亮'],
  ]
  sung = await singToolDefinition.execute({
    projectId, notes, trackName: '主唱', voicebank: 'test-bank', device: 'cpu',
  }, exec)
  assert.equal(sung.ok, true)
  assert.equal(sung.score.editable, true)
  assert.equal(sung.score.notes, 6, 'rests are not stored as notes')
  assert.equal(sung.score.phrases, 2)

  const dir = projectDir(repoRoot, projectId)
  const score = await readScoreFile(dir, sung.attached.materialId)
  assert.ok(score, 'score file exists beside the material')
  assert.deepEqual(score.notes.map((note) => note.lyric), ['一', '闪', '亮', '晶', '晶', '亮'])
  assert.deepEqual(score.notes.map((note) => note.id), ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'])
  assert.equal(score.notes[0].start, 1)
  assert.equal(score.voicebank, 'test-bank')
  assert.equal(score.device, 'cpu')
  assert.equal(score.phrases[0].materialStart, 1, 'phrase keeps its song time')
  assert.equal(score.phrases[1].materialStart, 6)
  assert.ok(score.durationSec >= 7.2)

  const index = await readMaterialIndex(repoRoot, projectId)
  const material = index.materials.find((entry) => entry.id === sung.attached.materialId)
  assert.equal(material.source.score, scoreRelPath(material.id))
  assert.equal(material.source.scoreVersion, 1)

  const wav = await readMaterialWav(projectId, material.id)
  // A generated material keeps the engine's rate; the score is in seconds, so
  // the roll and the splicer both read the real rate from the file.
  assert.equal(wav.sampleRate, 44100)
  assert.ok(wav.rmsAt(0.1, 0.3) < 0.002, `lead-in before the first note stays silent (${wav.rmsAt(0.1, 0.3)})`)
  assert.ok(wav.rmsAt(1.1, 0.15) > 0.05, 'first note is where the score puts it')
  assert.ok(wav.rmsAt(4.2, 0.5) < 0.002, 'the rest between the phrases stays silent')
  assert.ok(wav.rmsAt(6.2, 0.15) > 0.05, 'second phrase is not shifted earlier by concatenation')

  // Reopening the project must show the same score without regenerating audio.
  const reopened = await readProject(repoRoot, projectId)
  assert.equal(reopened.tracks.find((track) => track.name === '主唱').items.length, 1)
  const again = await resolveMaterialScore(projectDir(repoRoot, projectId), material)
  assert.equal(again.editable, true)
  assert.deepEqual(again.score.notes.map((note) => note.lyric), lyrics)
})

await test('the stored score is what produced this material (no drift on reopen)', async () => {
  assert.ok(sung, 'previous test produced a material')
  const score = await readScoreFile(projectDir(repoRoot, sung.projectId), sung.attached.materialId)
  // The score's first phrase starts at the first sung note, not at zero: a
  // future re-sing places audio at the same place.
  assert.equal(score.phrases[0].scoreStart, 1)
  assert.equal(score.notes[0].start, 1)
})

await test('a legacy sing material without a score is read-only and invents nothing', async () => {
  const projectId = await freshProject('sing-score-legacy')
  const materialId = 'mat_legacy01'
  const dir = projectDir(repoRoot, projectId)
  await mkdir(join(dir, 'sources'), { recursive: true })
  await writeFile(join(dir, 'sources', `${materialId}.sing.json`), JSON.stringify({ text: '小星星', device: 'cpu' }))
  const material = {
    id: materialId, file: `materials/${materialId}.wav`, durationSec: 20,
    sampleRate: 48000, channels: 2, kind: 'sing',
    source: { kind: 'generated', snapshot: `sources/${materialId}.sing.json`, tool: 'anyaudio_sing' },
  }
  const status = await resolveMaterialScore(dir, material)
  assert.equal(status.editable, false)
  assert.equal(status.origin, 'legacy')
  assert.equal(status.legacy.text, '小星星')
  assert.equal(status.legacy.device, 'cpu')
  assert.equal(status.score, null)
  assert.ok(/没有音高与时值/.test(status.reason))
})

await test('importing an existing score makes a legacy material editable', async () => {
  const projectId = await freshProject('sing-score-import')
  const materialId = 'mat_import01'
  const dir = projectDir(repoRoot, projectId)
  await mkdir(join(dir, 'sources'), { recursive: true })
  await writeFile(join(dir, 'materials/index.json'), JSON.stringify({ materials: [] }))
  await writeFile(join(dir, 'sources', `${materialId}.sing.json`), JSON.stringify({ text: '旧歌词', device: 'cpu' }))
  const material = {
    id: materialId, file: 'materials/x.wav', durationSec: 10, sampleRate: 48000, channels: 2, kind: 'sing',
    source: { kind: 'generated', snapshot: `sources/${materialId}.sing.json`, tool: 'anyaudio_sing' },
  }
  // The index is the registry of materials; register it the same way import does.
  const { registerMaterial } = await import('../src/project/materials.js')
  await registerMaterial(repoRoot, projectId, material)

  const imported = prepareImportedScore({
    notes: [[0, 1, 60, '旧'], [1, 1, 62, '歌']],
    voicebank: 'test-bank',
  }, { materialId, materialDurationSec: 10, source: 'imported' })
  assert.equal(imported.estimated, false)
  const saved = await writeScoreFile(dir, materialId, imported)
  assert.equal(saved.relPath, `sources/${materialId}.score.json`)

  const updated = await updateMaterial(repoRoot, projectId, materialId, {
    source: { ...material.source, score: saved.relPath, scoreVersion: 1 },
  })
  const status = await resolveMaterialScore(dir, updated)
  assert.equal(status.editable, true)
  assert.equal(status.origin, 'score')
  assert.deepEqual(status.score.notes.map((note) => note.lyric), ['旧', '歌'])
})

await test('unapplied drafts are kept per clip, so a copy edits only itself', async () => {
  const projectId = await freshProject('sing-score-drafts')
  const dir = projectDir(repoRoot, projectId)
  const score = normalizeScore({
    notes: [[0, 1, 60, '甲'], [1, 1, 62, '乙']],
  }, { materialId: 'mat_draft01' })
  await writeRollDraft(dir, 'itm_a', { itemId: 'itm_a', trackId: 'trk_a', materialId: 'mat_draft01', score })
  const second = { ...score, notes: [...score.notes.map((note) => ({ ...note }))] }
  second.notes[0].lyric = '丙'
  await writeRollDraft(dir, 'itm_b', { itemId: 'itm_b', trackId: 'trk_a', materialId: 'mat_draft01', score: second })

  const drafts = await readRollDrafts(dir)
  assert.equal(Object.keys(drafts).length, 2)
  assert.equal(drafts.itm_a.score.notes[0].lyric, '甲')
  assert.equal(drafts.itm_b.score.notes[0].lyric, '丙')
  await deleteRollDraft(dir, 'itm_a')
  assert.deepEqual(Object.keys(await readRollDrafts(dir)), ['itm_b'])
  assert.ok(!(await readFile(join(dir, 'project.roll-drafts.json'), 'utf8')).includes('itm_a'))
})

await test('changing one note re-sings only its phrase; moving across sings both', async () => {
  const score = normalizeScore({
    notes: [
      { id: 'n1', start: 1, dur: 1, midi: 60, lyric: '一' },
      { id: 'n2', start: 2, dur: 1, midi: 62, lyric: '二' },
      { id: 'n3', start: 6, dur: 1, midi: 64, lyric: '三' },
      { id: 'n4', start: 7, dur: 1, midi: 65, lyric: '四' },
    ],
    phrases: [
      { scoreStart: 1, scoreEnd: 3, materialStart: 1, materialEnd: 3.4 },
      { scoreStart: 6, scoreEnd: 8, materialStart: 6, materialEnd: 8.4 },
    ],
    materialDurationSec: 9,
  }, { materialId: 'mat_regions' })
  assert.equal(score.phrases.length, 2)

  const editSecond = score.notes.map((note) => ({ ...note }))
  editSecond[2].midi = 66
  const regions = planRegions(score, editSecond)
  assert.equal(regions.length, 1)
  assert.equal(regions[0].scoreStart, 6)
  assert.equal(regions[0].notes.length, 2, 'the whole phrase is rendered, not one note')

  const moved = score.notes.map((note) => ({ ...note }))
  moved[1].start = 6.5
  const both = planRegions(score, moved)
  assert.equal(both.length, 2)
  assert.deepEqual(both.map((region) => region.scoreStart), [1, 6])

  const addedInRest = score.notes.concat({ id: 'n5', start: 4.5, dur: 0.5, midi: 67, lyric: '五' })
  const added = planRegions(score, addedInRest)
  assert.equal(added.length, 1)
  assert.equal(added[0].scoreStart, 4.5)
  assert.equal(added[0].notes[0].offsetStart, 0)
})

await test('a voicebank change means every phrase is re-sung', () => {
  const score = normalizeScore({
    notes: [[0, 1, 60, '一'], [3, 1, 62, '二']],
  })
  assert.equal(allPhraseRegions(score).length, 2)
  assert.equal(derivePhrases(score.notes).length, 2)
})

await test('the saved score gives MIDI export its notes and lyrics without quantising', () => {
  const score = normalizeScore({
    notes: [[0.33, 0.47, 60, '一'], [0.8, 1.13, 62, '二']],
  })
  const notes = scoreToMidiNotes(score, { offsetSec: 10 })
  assert.deepEqual(notes.map((note) => note.startSec), [10.33, 10.8])
  assert.deepEqual(notes.map((note) => note.durSec), [0.47, 1.13])
  assert.deepEqual(notes.map((note) => note.lyric), ['一', '二'])
})

await test('contiguous notes keep the old timing and the tool defaults', async () => {
  const projectId = await freshProject('sing-score-defaults')
  const result = await singToolDefinition.execute({
    projectId,
    notes: [[0, 0.5, 60, '啊'], [0.5, 0.5, 62, '哦']],
  }, exec)
  const dir = projectDir(repoRoot, projectId)
  const score = await readScoreFile(dir, result.attached.materialId)
  const index = await readMaterialIndex(repoRoot, projectId)
  const material = index.materials.find((entry) => entry.id === result.attached.materialId)
  const wav = await readMaterialWav(projectId, material.id)

  assert.equal(result.attached.trackName, '演唱', 'default track name is unchanged')
  assert.equal(result.attached.startSec, 0, 'default clip position is unchanged')
  assert.ok(score.voicebank, 'the configured default voicebank is recorded')
  assert.equal(score.voicebank, result.voicebank, 'the score stores the same voicebank the take used')
  assert.equal(score.device, 'cpu', 'the device the engine actually used is recorded')
  assert.equal(score.phrases.length, 1)
  assert.equal(score.notes[0].start, 0)
  assert.equal(score.notes[1].start, 0.5)
  assert.ok(Math.abs(wav.rmsAt(0.1, 0.2)) > 0.05, 'contiguous notes start at zero, with no inserted rest')
  assert.ok(score.durationSec < 1.6, `no phantom silence was inserted (${score.durationSec}s)`)
})

await test('startSec still moves the clip without moving the score time base', async () => {
  const projectId = await freshProject('sing-score-startsec')
  const result = await singToolDefinition.execute({
    projectId,
    notes: [[0, 0.5, 60, '啊'], [2, 0.5, 62, '哦']],
    startSec: 12,
  }, exec)
  assert.equal(result.attached.startSec, 12)
  const score = await readScoreFile(projectDir(repoRoot, projectId), result.attached.materialId)
  assert.equal(score.notes[0].start, 0, 'score stays material-relative')
  assert.equal(score.notes[1].start, 2)
})

// ---------------------------------------------------------------------------
console.log(`\n${passed}/${passed + failed} passed`)
await rm(scratch, { recursive: true, force: true })
const projectsDir = join(repoRoot, '.anyaudio', 'projects')
for (const id of createdProjects) await rm(join(projectsDir, id), { recursive: true, force: true })
if (failed) process.exitCode = 1
