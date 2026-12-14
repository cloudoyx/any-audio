#!/usr/bin/env node
/**
 * 局部重唱与拼接（方案 §4 第 5 条）。
 *
 * 用真实 WAV 样本和假唱歌进程验证：只替换受影响的区间、其余样本逐点不变、
 * 采样率不一致时仍落在正确时间、删除变静音、失败不冒充结果。
 * Run: node test/score-render.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWav, parseWav } from '../src/audio/wav.js'
import { createProject } from '../src/project/store.js'
import { projectDir } from '../src/project/paths.js'
import { normalizeScore, planRegions, ScoreError } from '../src/project/score.js'
import {
  composeMaterial, encodeMaterial, readMaterialAudio, renderRegions,
  setScoreProcessFactory, updatedPhrases,
} from '../src/project/score-render.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = join(repoRoot, '.anyaudio', 'test-tmp-score-render')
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

// Fake engine: one note -> a sine at its pitch for the note's length. The
// frequency tells us which take landed where, so a misplaced splice is visible.
let outputRate = 44100
let failNext = false
setScoreProcessFactory(() => ({
  async sing(task) {
    if (failNext) throw new Error('fake engine failed')
    const seconds = task.notes.reduce((sum, note) => sum + note[1], 0)
    const frames = Math.max(1, Math.round(seconds * outputRate))
    const midi = task.notes[0][2]
    const frequency = 220 * 2 ** ((midi - 57) / 12)
    const channel = new Float32Array(frames)
    for (let i = 0; i < frames; i++) channel[i] = 0.4 * Math.sin((2 * Math.PI * frequency * i) / outputRate)
    await writeFile(task.out, encodeWav({ sampleRate: outputRate, channels: [channel], bitDepth: 16 }))
    return { seconds, notes: task.notes.length, text: task.notes.map((note) => note[3]).join(''), device: 'cpu' }
  },
  async stop() {},
}))

function tone(frames, sampleRate, frequency, startSec, endSec) {
  const channel = new Float32Array(frames)
  const from = Math.round(startSec * sampleRate)
  const to = Math.min(frames, Math.round(endSec * sampleRate))
  for (let i = from; i < to; i++) channel[i] = 0.2 * Math.sin((2 * Math.PI * frequency * i) / sampleRate)
  return channel
}

function rms(channel, sampleRate, atSec, lengthSec = 0.1) {
  const from = Math.max(0, Math.round(atSec * sampleRate))
  const to = Math.min(channel.length, from + Math.round(lengthSec * sampleRate))
  let sum = 0
  for (let i = from; i < to; i++) sum += channel[i] * channel[i]
  return Math.sqrt(sum / Math.max(1, to - from))
}

function sameRange(a, b, fromFrame, toFrame) {
  for (let i = fromFrame; i < toFrame; i++) if (a[i] !== b[i]) return false
  return true
}

const baseScore = normalizeScore({
  notes: [
    { id: 'n1', start: 1, dur: 1, midi: 60, lyric: '一' },
    { id: 'n2', start: 2, dur: 1, midi: 62, lyric: '二' },
    { id: 'n3', start: 5, dur: 1, midi: 64, lyric: '三' },
    { id: 'n4', start: 6, dur: 1, midi: 65, lyric: '四' },
  ],
  phrases: [
    { scoreStart: 1, scoreEnd: 3, materialStart: 1, materialEnd: 3.1 },
    { scoreStart: 5, scoreEnd: 7, materialStart: 5, materialEnd: 7.1 },
  ],
  materialDurationSec: 8,
  durationSec: 8,
  voicebank: 'test-bank',
  device: 'cpu',
}, { materialId: 'mat_base' })

const sampleRate = 48000
const frames = 8 * sampleRate
const original = [
  tone(frames, sampleRate, 300, 1, 3),
  tone(frames, sampleRate, 300, 1, 3),
]

let projectId = null
await test('a project exists for scratch renders', async () => {
  const project = await createProject(repoRoot, { name: 'score-render' })
  projectId = project.id
})

await test('changing one phrase leaves the other samples untouched', async () => {
  const edited = baseScore.notes.map((note) => ({ ...note }))
  edited[2].midi = 72
  const regions = planRegions(baseScore, edited)
  assert.equal(regions.length, 1)
  assert.equal(regions[0].materialStart, 5)
  const rendered = await renderRegions({
    workspaceRoot: repoRoot, projectId, regions, device: 'cpu', voicebank: 'test-bank',
  })
  assert.ok(rendered[0].channels[0].length > 0)
  const composed = composeMaterial({
    channels: original, sampleRate, regions, rendered, nextNotes: edited, baseScore,
  })
  assert.equal(composed.durationSec, 8)
  // Everything before the edited phrase is identical sample by sample.
  assert.ok(sameRange(original[0], composed.channels[0], 0, Math.round(4.9 * sampleRate)))
  // Everything after the edited phrase is identical too.
  assert.ok(sameRange(original[0], composed.channels[0], Math.round(7.3 * sampleRate), frames))
  // The edited phrase carries the new take (350Hz instead of 400Hz).
  assert.ok(rms(composed.channels[0], sampleRate, 5.1, 0.3) > 0.05)
  assert.notEqual(composed.channels[0][Math.round(5.5 * sampleRate)], original[0][Math.round(5.5 * sampleRate)])
})

await test('engine output at another sample rate still lands at the same time', async () => {
  outputRate = 44100
  const edited = baseScore.notes.map((note) => ({ ...note }))
  edited[3].midi = 76
  const regions = planRegions(baseScore, edited)
  const rendered = await renderRegions({
    workspaceRoot: repoRoot, projectId, regions, device: 'cpu', voicebank: 'test-bank',
  })
  const composed = composeMaterial({
    channels: original, sampleRate, regions, rendered, nextNotes: edited, baseScore,
  })
  assert.ok(rms(composed.channels[0], sampleRate, 6.0, 0.2) > 0.05, 'take starts at the phrase start')
  assert.ok(rms(composed.channels[0], sampleRate, 4.0, 0.3) < 0.003, 'the rest before it stays silent')
  assert.ok(composed.channels[0].length <= frames + 44100, 'resampled take does not run away')
})

await test('deleting a phrase clears it to silence instead of faking a take', async () => {
  const edited = baseScore.notes.filter((note) => note.start < 4)
  const regions = planRegions(baseScore, edited)
  assert.equal(regions.length, 1)
  const rendered = await renderRegions({
    workspaceRoot: repoRoot, projectId, regions, device: 'cpu', voicebank: 'test-bank',
  })
  assert.equal(rendered[0], null, 'no notes => nothing rendered')
  const composed = composeMaterial({
    channels: original, sampleRate, regions, rendered, nextNotes: edited, baseScore,
  })
  assert.ok(rms(composed.channels[0], sampleRate, 5.2, 0.6) < 0.003)
  assert.ok(sameRange(original[0], composed.channels[0], 0, Math.round(4.9 * sampleRate)))
})

await test('a note added in a rest sounds there and nowhere else', async () => {
  const edited = baseScore.notes.concat({ id: 'n5', start: 3.6, dur: 0.4, midi: 67, lyric: '新' })
  const regions = planRegions(baseScore, edited)
  assert.equal(regions.length, 1)
  assert.equal(regions[0].materialStart, 3.6)
  const rendered = await renderRegions({
    workspaceRoot: repoRoot, projectId, regions, device: 'cpu', voicebank: 'test-bank',
  })
  const composed = composeMaterial({
    channels: original, sampleRate, regions, rendered, nextNotes: edited, baseScore,
  })
  assert.ok(rms(composed.channels[0], sampleRate, 3.65, 0.25) > 0.05)
  assert.ok(rms(composed.channels[0], sampleRate, 3.0, 0.4) < 0.003)
  assert.ok(sameRange(original[0], composed.channels[0], 0, Math.round(3.5 * sampleRate)))
  const phrases = updatedPhrases({
    baseScore, nextNotes: edited, regions,
    ends: [regions[0].materialStart + 0.4],
  })
  assert.equal(phrases.length, 3)
  assert.equal(phrases[1].scoreStart, 3.6)
})

await test('a failed phrase raises and never returns the old sound as new', async () => {
  failNext = true
  const edited = baseScore.notes.map((note) => ({ ...note }))
  edited[0].midi = 61
  const regions = planRegions(baseScore, edited)
  await assert.rejects(
    renderRegions({ workspaceRoot: repoRoot, projectId, regions, device: 'cpu', voicebank: 'test-bank' }),
    (error) => error instanceof ScoreError && /重唱失败/.test(error.message),
  )
  failNext = false
  const leftovers = await readdir(join(projectDir(repoRoot, projectId), '.resing')).catch(() => [])
  assert.deepEqual(leftovers, [], 'temporary takes are cleaned up on failure')
})

await test('encoding writes a readable stereo WAV', async () => {
  const bytes = encodeMaterial({ channels: original, sampleRate })
  const path = join(scratch, 'out.wav')
  await writeFile(path, bytes)
  const wav = parseWav(await readFile(path))
  assert.equal(wav.sampleRate, 48000)
  assert.equal(wav.channels.length, 2)
  assert.ok(Math.abs(wav.channels[0].length / sampleRate - 8) < 0.001)
  const audio = await readMaterialAudio(path)
  assert.equal(audio.channels.length, 2)
})

// ---------------------------------------------------------------------------
console.log(`\n${passed}/${passed + failed} passed`)
await rm(scratch, { recursive: true, force: true })
if (projectId) await rm(join(repoRoot, '.anyaudio', 'projects', projectId), { recursive: true, force: true })
if (failed) process.exitCode = 1
