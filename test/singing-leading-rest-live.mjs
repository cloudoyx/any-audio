#!/usr/bin/env node
/**
 * 真实声库：句首清声母的 0.15 秒额外休止只补偿一次。
 *
 * 新合成：引擎返回的片段从第一音开始（不再带 0.15 秒前置静音）；
 * 局部重唱：把重唱结果拼回 2.0 秒处，首音必须仍在 2.0 秒，前面的静音不被填。
 * 运行时/声库没装时整段跳过。
 * Run: node test/singing-leading-rest-live.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWav, parseWav } from '../src/audio/wav.js'
import { singingStatus } from '../src/audio/singing-install.js'
import { createSingingProcess } from '../src/audio/singing-process.js'
import { renderRegions, composeMaterial } from '../src/project/score-render.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const status = await singingStatus()
if (!status.ready) {
  console.log(`singing-leading-rest-live: singing runtime is not ready (${status.runtime.path}); skipping`)
  process.exit(0)
}

const scratch = join(repoRoot, '.anyaudio', 'test-tmp-leading-rest')
await rm(scratch, { recursive: true, force: true })
await mkdir(scratch, { recursive: true })
const projectId = 'prj_leading_rest'
const workspaceRoot = scratch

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

function rms(channels, sampleRate, atSec, lengthSec) {
  const start = Math.max(0, Math.round(atSec * sampleRate))
  const end = Math.min(channels[0].length, start + Math.round(lengthSec * sampleRate))
  let sum = 0
  for (let i = start; i < end; i++) sum += channels[0][i] * channels[0][i]
  return Math.sqrt(sum / Math.max(1, end - start))
}

function firstSound(channels, sampleRate, fromSec, toSec, threshold = 0.002) {
  const from = Math.round(fromSec * sampleRate)
  const to = Math.min(channels[0].length, Math.round(toSec * sampleRate))
  for (let i = from; i < to; i++) {
    if (Math.abs(channels[0][i]) > threshold) return i / sampleRate
  }
  return null
}

const manager = createSingingProcess({ device: 'cuda', voicebank: null })
const takes = {}
try {
  await test('a voiceless opening is reported and trimmed once', async () => {
    const out = join(scratch, 'bu.wav')
    const result = await manager.sing({ notes: [[0, 0.8, 60, '不']], out, maxSeconds: 10 })
    const wav = parseWav(await readFile(out))
    takes.bu = { wav, result }
    assert.equal(result.leadingRestSec, 0.15, 'the inserted rest is reported')
    assert.ok(Math.abs(wav.frames / wav.sampleRate - 0.8) < 0.08,
      `the take starts at the first note (${(wav.frames / wav.sampleRate).toFixed(3)}s, expected ~0.8s)`)
    assert.ok(rms(wav.channels, wav.sampleRate, 0.0, 0.05) > 0.01, 'the consonant is at the very start, not cut off')
    assert.ok(rms(wav.channels, wav.sampleRate, 0.3, 0.2) > 0.01, 'the note body is still there')
  })

  await test('a sonorant opening keeps the old timing and reports zero', async () => {
    const out = join(scratch, 'ming.wav')
    const result = await manager.sing({ notes: [[0, 0.8, 60, '明']], out, maxSeconds: 10 })
    const wav = parseWav(await readFile(out))
    takes.ming = { wav, result }
    assert.equal(result.leadingRestSec, 0, 'no extra rest was inserted')
    assert.ok(Math.abs(wav.frames / wav.sampleRate - 0.8) < 0.08, 'nothing was trimmed')
  })
} finally {
  await manager.stop().catch(() => {})
}

await test('re-sing puts the first note back on its score time', async () => {
  const regions = [
    { index: 0, scoreStart: 2.0, scoreEnd: 2.8, materialStart: 2.0, materialEnd: 2.8,
      notes: [{ start: 2.0, dur: 0.8, midi: 60, lyric: '不' }] },
  ]
  const rendered = await renderRegions({ workspaceRoot, projectId, regions, device: 'cuda' })
  assert.equal(rendered[0]?.seconds !== undefined, true, 'the region was rendered')
  const composed = composeMaterial({
    channels: [new Float32Array(44100 * 4), new Float32Array(44100 * 4)],
    sampleRate: 44100, regions, rendered,
    nextNotes: [{ start: 2.0, dur: 0.8, midi: 60, lyric: '不', id: 'n1' }],
    baseScore: { notes: [], phrases: [] },
  })
  const at = firstSound(composed.channels, composed.sampleRate, 1.8, 2.4)
  assert.ok(at !== null && at >= 1.99 && at <= 2.03, `first note lands at ${at}`)
  const leadIn = rms(composed.channels, composed.sampleRate, 1.8, 0.15)
  assert.ok(leadIn < 0.001, `the lead-in stays silent (${leadIn})`)
  assert.ok(rms(composed.channels, composed.sampleRate, 2.05, 0.3) > 0.01, 'the re-sung note really sounds')
})

await rm(scratch, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
