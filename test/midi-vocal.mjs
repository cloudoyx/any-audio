#!/usr/bin/env node
/**
 * 声轨 MIDI 导出（方案 §4「谱面归属」）。
 *
 * 音符按片段在工程里的位置落点、按入出点裁剪，歌词写成 MIDI lyric meta；
 * 谱跟着片段指向的素材走，所以应用过的修改自然导出新版本。真实写出 .mid
 * 再用 spessasynth 读回来核对。
 * Run: node test/midi-vocal.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BasicMIDI } from 'spessasynth_core'
import { createProject, readProject, saveProject } from '../src/project/store.js'
import { projectDir } from '../src/project/paths.js'
import { registerMaterial } from '../src/project/materials.js'
import { buildScore, writeScoreFile } from '../src/project/score.js'
import {
  buildTrackMidi, exportProjectMidi, readProjectVocalTracks, vocalNotesForClip,
} from '../src/audio/midi-export.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = join(repoRoot, '.anyaudio', 'test-tmp-midi-vocal')
await rm(scratch, { recursive: true, force: true })
await mkdir(scratch, { recursive: true })
process.env.ANYAUDIO_CONFIG = join(scratch, 'config.json')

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

const PPQ = 480
const BPM = 120
const ticks = (seconds) => Math.round((seconds * BPM * PPQ) / 60)

function scoreFor(materialId, notes) {
  return buildScore({
    notes,
    phrases: [{ scoreStart: notes[0].start, scoreEnd: 7, materialStart: 0, materialEnd: 7 }],
    voicebank: 'Qixuan',
    device: 'cpu',
    sampleRate: 44100,
    materialDurationSec: 7,
  })
}

const trackItem = (id, material, startSec, inSec, outSec) => ({
  id, material, startSec, inSec, outSec,
  gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: id, fx: [],
})

let projectId = null
let originalId = null
let appliedId = null

await test('a clip maps the score to project time and trims both edges', async () => {
  const notes = [
    { id: 'n1', start: 0.5, dur: 1.0, midi: 60, lyric: '一' },
    { id: 'n2', start: 1.5, dur: 0.5, midi: 62, lyric: '二' },
    { id: 'n3', start: 4.5, dur: 1.0, midi: 64, lyric: '三' },
    { id: 'n4', start: 6.0, dur: 1.0, midi: 65, lyric: '四' },
  ]
  const score = scoreFor('mat_vocal', notes)
  const mapped = vocalNotesForClip(score, trackItem('itm_a', 'mat_vocal', 10, 1, 5))
  // n1 loses its head at the in point; n3 loses its tail at the out point;
  // n4 is entirely outside and must be silent.
  assert.deepEqual(mapped.map((note) => [note.start, note.duration, note.midi, note.lyric]), [
    [10, 0.5, 60, '一'],
    [10.5, 0.5, 62, '二'],
    [13.5, 0.5, 64, '三'],
  ])
})

await test('the project exports one vocal MIDI per track with lyrics', async () => {
  const project = await createProject(repoRoot, { name: 'midi vocal' })
  projectId = project.id
  const dir = projectDir(repoRoot, projectId)

  const originalScore = scoreFor('mat_vocal', [
    { id: 'n1', start: 0.5, dur: 1.0, midi: 60, lyric: '一' },
    { id: 'n2', start: 1.5, dur: 0.5, midi: 62, lyric: '二' },
    { id: 'n3', start: 4.5, dur: 1.0, midi: 64, lyric: '三' },
    { id: 'n4', start: 6.0, dur: 1.0, midi: 65, lyric: '四' },
  ])
  await writeScoreFile(dir, 'mat_vocal', originalScore)
  originalId = 'mat_vocal'
  await registerMaterial(repoRoot, projectId, {
    id: 'mat_vocal', file: 'materials/mat_vocal.wav', durationSec: 7,
    sampleRate: 44100, channels: 2, kind: 'sing',
    source: { kind: 'generated', score: 'sources/mat_vocal.score.json', tool: 'anyaudio_sing' },
  })

  // A second, applied take: same arrangement position, different pitch/lyric.
  const appliedScore = scoreFor('mat_applied', [
    { id: 'n1', start: 2.0, dur: 1.0, midi: 67, lyric: '改' },
  ])
  await writeScoreFile(dir, 'mat_applied', appliedScore)
  appliedId = 'mat_applied'
  await registerMaterial(repoRoot, projectId, {
    id: 'mat_applied', file: 'materials/mat_applied.wav', durationSec: 7,
    sampleRate: 44100, channels: 2, kind: 'sing',
    source: { kind: 'generated', score: 'sources/mat_applied.score.json', tool: 'anyaudio_score_apply' },
  })

  const loaded = await readProject(repoRoot, projectId)
  loaded.tracks = [
    {
      id: 'trk_sing', name: '主唱', category: 'tts', muted: false, solo: false,
      items: [
        trackItem('itm_a', 'mat_vocal', 10, 1, 5),
        trackItem('itm_b', 'mat_applied', 30, 0, 7),
      ],
    },
    {
      id: 'trk_empty', name: '空轨', category: 'other', muted: false, solo: false, items: [],
    },
  ]
  await saveProject(repoRoot, loaded, { by: 'agent', note: 'midi test' })

  const { tracks, skipped } = await readProjectVocalTracks(repoRoot, projectId)
  assert.deepEqual(skipped, [])
  assert.equal(tracks.length, 1, 'empty tracks produce no file')
  const notes = tracks[0].notes
  assert.deepEqual(notes.map((note) => [note.start, note.midi, note.lyric]), [
    [10, 60, '一'], [10.5, 62, '二'], [13.5, 64, '三'],
    [32, 67, '改'],
  ], 'original and applied takes both follow their clip placement')

  const result = await exportProjectMidi({ workspaceRoot: repoRoot, projectId })
  assert.equal(result.files.length, 1, 'one vocal track -> one MIDI file')
  assert.equal(result.vocalTracks, 1)
  assert.ok(/vocal-/.test(result.files[0]))
  assert.ok(!result.files[0].includes('\\'))

  const midiPath = join(dir, result.files[0])
  const bytes = await readFile(midiPath)
  const midi = BasicMIDI.fromArrayBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
  assert.equal(midi.tracks.length, 1)
  const events = [...midi.tracks[0].events]
  const nameEvents = events.filter((event) => event.statusByte === 0x03)
  assert.ok(nameEvents.some((event) => Buffer.from(event.data).toString('utf8') === '主唱'),
    'the track carries its Chinese name')
  const lyricEvents = events.filter((event) => event.statusByte === 0x05)
  const lyrics = lyricEvents.map((event) => Buffer.from(event.data).toString('utf8'))
  assert.deepEqual(lyrics, ['一', '二', '三', '改'], 'each syllable is a lyric event, including the applied take')
  assert.deepEqual(lyricEvents.map((event) => event.ticks), [
    ticks(10), ticks(10.5), ticks(13.5), ticks(32),
  ])

  const ons = events.filter((event) => event.statusByte === 0x90)
  assert.deepEqual(ons.map((event) => [event.ticks, event.data[0]]), [
    [ticks(10), 60], [ticks(10.5), 62], [ticks(13.5), 64], [ticks(32), 67],
  ])
})

await test('exporting twice replaces the same folder and never duplicates', async () => {
  const first = await exportProjectMidi({ workspaceRoot: repoRoot, projectId })
  const second = await exportProjectMidi({ workspaceRoot: repoRoot, projectId })
  assert.deepEqual(second.files, first.files)
  assert.deepEqual(second.files.length, 1)
})

await test('empty lyrics do not write a duplicate syllable', () => {
  const midi = buildTrackMidi({
    name: 'melisma',
    channel: 0,
    events: [],
    notes: [
      { start: 0, duration: 0.5, midi: 60, velocity: 96, lyric: '长' },
      { start: 0.5, duration: 0.5, midi: 60, velocity: 96, lyric: '' },
    ],
  })
  const parsed = BasicMIDI.fromArrayBuffer(midi.buffer.slice(midi.byteOffset, midi.byteOffset + midi.byteLength))
  const lyrics = [...parsed.tracks[0].events].filter((event) => event.statusByte === 0x05)
  assert.equal(lyrics.length, 1)
  assert.equal(Buffer.from(lyrics[0].data).toString('utf8'), '长')
})

// ---------------------------------------------------------------------------
console.log(`\n${passed}/${passed + failed} passed`)
await rm(scratch, { recursive: true, force: true })
if (projectId) await rm(join(repoRoot, '.anyaudio', 'projects', projectId), { recursive: true, force: true })
if (failed) process.exitCode = 1
