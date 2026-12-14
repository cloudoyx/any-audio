#!/usr/bin/env node
/**
 * 真实声库：逐句演唱的四件事（新唱与重唱）。
 *
 * 用冻结的中文、英文和短停顿句检查：
 *  - 每句产物长度正好是这一句的谱面长度，第 0 帧就是第一个音；
 *  - 第一字的发音起点按预测出的音素时长对齐（预卷不落在第一字上）；
 *  - 每句各自归到 -6 dBFS 峰值（增益 ±12 dB 限幅），整曲不再二次补偿；
 *  - 句尾空歌词跨 0.12 秒短停顿按延音接上，不是静音；
 *  - 词表查不到的词只丢那个字、时间不吞，并回报丢掉的字；
 *  - 局部重唱把新唱回填到原句时间，首音仍在原处、电平与整曲一致。
 *
 * 运行时/声库没装时整段跳过。
 * Run: node test/singing-phrase-live.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseWav } from '../src/audio/wav.js'
import { singingStatus } from '../src/audio/singing-install.js'
import { createSingingProcess } from '../src/audio/singing-process.js'
import { composeMaterial, renderRegions } from '../src/project/score-render.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const status = await singingStatus()
if (!status.ready) {
  console.log(`singing-phrase-live: singing runtime is not ready (${status.runtime.path}); skipping`)
  process.exit(0)
}

const scratch = join(repoRoot, '.anyaudio', 'test-tmp-singing-phrase')
await rm(scratch, { recursive: true, force: true })
await mkdir(scratch, { recursive: true })

// Frozen phrases, not song material: a Chinese line with a voiceless opening and
// a 0.12s tail pause, a sonorant opening, an English line, and a line with one
// unreadable word.
const PHRASES = {
  zhVoiceless: [[0, 0.5, 60, '春'], [0.5, 0.5, 62, '江'], [1, 0.5, 64, '花'], [1.62, 0.6, 65, '']],
  zhSonorant: [[0, 0.5, 60, '明'], [0.5, 0.5, 62, '月'], [1, 0.6, 64, '光']],
  enWords: [[0, 0.7, 60, 'hush'], [0.8, 0.6, 62, 'little'], [1.5, 0.8, 65, 'baby']],
  enDropped: [[0, 0.4, 60, 'hush'], [0.4, 0.4, 62, 'zzzznotaword'], [0.8, 0.5, 64, 'hush']],
}

function span(notes) {
  return Math.max(...notes.map((note) => note[0] + note[1]))
}

function rms(channel, sampleRate, fromSec, toSec) {
  const from = Math.max(0, Math.round(fromSec * sampleRate))
  const to = Math.min(channel.length, Math.round(toSec * sampleRate))
  let sum = 0
  for (let i = from; i < to; i++) sum += channel[i] * channel[i]
  return Math.sqrt(sum / Math.max(1, to - from))
}

function firstSound(channel, sampleRate, fromSec, toSec, threshold = 0.002) {
  const from = Math.round(fromSec * sampleRate)
  const to = Math.min(channel.length, Math.round(toSec * sampleRate))
  for (let i = from; i < to; i++) if (Math.abs(channel[i]) > threshold) return i / sampleRate
  return null
}

function peak(channel, sampleRate, fromSec, toSec) {
  const from = Math.max(0, Math.round(fromSec * sampleRate))
  const to = Math.min(channel.length, Math.round(toSec * sampleRate))
  let top = 0
  for (let i = from; i < to; i++) top = Math.max(top, Math.abs(channel[i]))
  return top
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

const takes = {}
const manager = createSingingProcess({ device: 'auto', voicebank: null })
try {
  for (const [name, notes] of Object.entries(PHRASES)) {
    await test(`${name}: take is the phrase span, starts on the first note, sits at -6 dBFS`, async () => {
      const out = join(scratch, `${name}.wav`)
      const result = await manager.sing({ notes, out, maxSeconds: 60, method: 'ears' })
      const wav = parseWav(await readFile(out))
      takes[name] = { wav, result }
      const expected = span(notes)
      assert.equal(result.preRollSec, 1, 'the pre-roll is reported')
      assert.ok(result.alignSec > 0.9 && result.alignSec < 1.3,
        `the first syllable is cropped at the predicted onset (${result.alignSec}s)`)
      assert.ok(Math.abs(result.seconds - expected) < 2e-3,
        `take length ${result.seconds}s matches the phrase span ${expected}s`)
      assert.ok(Math.abs(wav.frames / wav.sampleRate - expected) < 5e-3,
        `wav length ${(wav.frames / wav.sampleRate).toFixed(4)}s matches the phrase span ${expected}s`)
      const start = firstSound(wav.channels[0], wav.sampleRate, 0, 0.2)
      assert.ok(start !== null && start < 0.04, `the first note lands at ${start}`)
      const level = 20 * Math.log10(Math.max(1e-9, peak(wav.channels[0], wav.sampleRate, 0, expected)))
      const capped = Math.abs(result.gainDb) >= 11.99
      assert.ok(capped || Math.abs(level + 6) < 0.6,
        `phrase peak is ${level.toFixed(2)} dBFS (target -6, gain ${result.gainDb} dB)`)
      assert.ok(level <= -5.4, `the phrase never ends up above -6 dBFS (${level.toFixed(2)})`)
      assert.ok(Number.isFinite(result.gainDb), 'the applied gain is reported')
    })
  }

  await test('a 0.12s tail pause keeps the last syllable singing, not silence', async () => {
    const { wav, result } = takes.zhVoiceless
    assert.equal(result.bridgedTails, 1, 'the short tail pause is bridged')
    const tail = rms(wav.channels[0], wav.sampleRate, 1.55, 2.15)
    assert.ok(tail > 0.02, `the tail is sung through (rms ${tail.toFixed(3)})`)
  })

  await test('an unreadable word loses only that word and keeps its time', async () => {
    const { wav, result } = takes.enDropped
    assert.deepEqual(result.droppedWords, [{ word: 'zzzznotaword', at: 0.4 }])
    assert.ok(Math.abs(result.seconds - span(PHRASES.enDropped)) < 2e-3, 'the phrase keeps its full length')
    const after = rms(wav.channels[0], wav.sampleRate, 0.85, 1.2)
    assert.ok(after > 0.02, `the last word still sings (rms ${after.toFixed(3)})`)
  })
} finally {
  await manager.stop().catch(() => {})
}

await test('re-sing puts the new take back on the phrase time at the same level', async () => {
  const sampleRate = 44100
  const frames = 4 * sampleRate
  const channels = [new Float32Array(frames), new Float32Array(frames)]
  // Old material: a quiet tone at the phrase, so the replacement is visible.
  for (let i = Math.round(2 * sampleRate); i < Math.round(2.6 * sampleRate); i++) {
    channels[0][i] = 0.05 * Math.sin(i / 30)
    channels[1][i] = 0.05 * Math.sin(i / 30)
  }
  const regions = [{
    index: 0, scoreStart: 2, scoreEnd: 2.6, materialStart: 2, materialEnd: 2.6,
    notes: [{ start: 2, dur: 0.6, midi: 60, lyric: '明' }],
  }]
  const rendered = await renderRegions({
    workspaceRoot: scratch, projectId: 'prj_phrase_live', regions, device: 'auto', method: 'ears',
  })
  assert.ok(rendered[0]?.seconds > 0, 'the region was re-sung')
  const composed = composeMaterial({
    channels, sampleRate, regions, rendered,
    nextNotes: [{ start: 2, dur: 0.6, midi: 60, lyric: '明', id: 'n1' }],
    baseScore: { notes: [], phrases: [] },
  })
  const at = firstSound(composed.channels[0], composed.sampleRate, 1.9, 2.2)
  assert.ok(at !== null && at >= 1.98 && at <= 2.02, `the re-sung note lands at ${at}`)
  const level = 20 * Math.log10(Math.max(1e-9, peak(composed.channels[0], composed.sampleRate, 2, 2.6)))
  // Levelled toward -6 dBFS; a very quiet take stops at the +12 dB cap.
  assert.ok(level <= -5.4 && level >= -18.1,
    `the re-sung phrase is levelled to the song (-6 dBFS target), got ${level.toFixed(2)}`)
  const before = rms(composed.channels[0], composed.sampleRate, 0.5, 1.5)
  assert.ok(before < 0.001, 'the untouched part stays as it was')
})

await rm(scratch, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
