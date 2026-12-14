#!/usr/bin/env node
/**
 * 连续试听的真实声库实测：冷启动一次，之后连续重唱复用同一个唱歌进程。
 *
 * 本机绮萱真实推理，走 score-render 的共享进程路径，量：
 *  - 冷启动（拉起运行时 + 加载声库）一次要多久；
 *  - 紧接着的同句重唱、改词 + 升 5 个半音重唱各要多久（不再付冷启动）；
 *  - 两个重唱同时来时是否还是一个进程（串行）；
 *  - 空闲回收后进程是否真的退出，下一次重唱是否重新冷启动；
 *  - 改词 + 改音高后的波形主频是否按半音变化（不是缓存旧结果）；
 *  - 显式关闭后进程退出。
 *
 * 需要本机已安装唱歌运行时与绮萱声库；缺失时跳过并说明。
 * Run: node test/singing-reuse-real.mjs
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWav, parseWav } from '../src/audio/wav.js'
import { createSingingProcess } from '../src/audio/singing-process.js'
import { readConfig } from '../src/config.js'
import { createProject } from '../src/project/store.js'
import { renderRegions, setScoreProcessFactory, stopScoreProcess } from '../src/project/score-render.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = join(root, '.anyaudio', 'test-tmp-singing-reuse-real')
const workspace = join(scratch, 'workspace')

const config = await readConfig()
const voicebank = config?.singing?.voicebank || 'Qixuan_v2.7.0_DiffSinger_OpenUtau'
const device = config?.singing?.device === 'cuda' ? 'cuda' : config?.singing?.device === 'cpu' ? 'cpu' : 'auto'
const singingRoot = process.env.ANYAUDIO_SINGING_DIR
  || join(process.env.USERPROFILE || '', '.dsh', 'anyaudio', 'singing')
const runtime = join(singingRoot, 'runtime', process.platform === 'win32' ? 'python.exe' : 'python')
if (!existsSync(join(singingRoot, 'voicebank', voicebank)) || !existsSync(runtime)) {
  console.log(`singing-reuse-real: 绮萱声库或唱歌运行时未安装（${singingRoot}）；跳过真实计时`)
  process.exit(0)
}

const IDLE_MS = 5000
const PITCH_SHIFT = 5
const NOTES = [
  { start: 0.2, dur: 0.7, midi: 60, lyric: '一' },
  { start: 1.0, dur: 0.7, midi: 62, lyric: '二' },
  { start: 1.8, dur: 0.7, midi: 64, lyric: '三' },
  { start: 2.6, dur: 0.7, midi: 65, lyric: '四' },
]
const CHANGED_INDEX = 2
const changedNotes = NOTES.map((note, index) => (
  index === CHANGED_INDEX ? { ...note, midi: note.midi + PITCH_SHIFT, lyric: '花' } : { ...note }
))

function region(notes) {
  return [{
    index: 0,
    scoreStart: 0.2,
    scoreEnd: 3.3,
    materialStart: 0.2,
    materialEnd: 3.4,
    notes: notes.map((note) => ({ ...note })),
  }]
}

function rms(channels, sampleRate, fromSec, toSec) {
  const from = Math.max(0, Math.round(fromSec * sampleRate))
  const to = Math.min(channels[0].length, Math.round(toSec * sampleRate))
  let sum = 0
  let count = 0
  for (const channel of channels) {
    for (let index = from; index < to; index++) {
      sum += channel[index] * channel[index]
      count++
    }
  }
  return Math.sqrt(sum / Math.max(1, count))
}

/** Normalised autocorrelation on the sustained part of a note. */
function f0At(channels, sampleRate, atSec, lengthSec = 0.35) {
  const frames = channels[0].length
  const from = Math.max(0, Math.round(atSec * sampleRate))
  const to = Math.min(frames, from + Math.round(lengthSec * sampleRate))
  const size = to - from
  if (size < 512) return { f0: 0, confidence: 0 }
  const mono = new Float32Array(size)
  let mean = 0
  for (let index = 0; index < size; index++) {
    mono[index] = channels.reduce((sum, channel) => sum + channel[from + index], 0) / channels.length
    mean += mono[index]
  }
  mean /= size
  for (let index = 0; index < size; index++) mono[index] -= mean
  const minLag = Math.max(2, Math.floor(sampleRate / 900))
  const maxLag = Math.ceil(sampleRate / 65)
  let bestLag = 0
  let best = 0
  for (let lag = minLag; lag <= maxLag && lag < size; lag++) {
    let dot = 0
    let energy = 0
    for (let index = 0; index + lag < size; index++) {
      const a = mono[index]
      const b = mono[index + lag]
      dot += a * b
      energy += a * a + b * b
    }
    const score = dot / Math.sqrt(energy + 1e-12)
    if (score > best) { best = score; bestLag = lag }
  }
  return { f0: bestLag ? sampleRate / bestLag : 0, confidence: best }
}

await rm(scratch, { recursive: true, force: true })
await mkdir(workspace, { recursive: true })
await mkdir(join(root, 'test', 'out'), { recursive: true })
const project = await createProject(workspace, { name: 'singing-reuse' })

let manager = null
await setScoreProcessFactory((options) => {
  manager = createSingingProcess({ ...options, idleMs: IDLE_MS })
  return manager
})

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

const evidence = { voicebank, device, idleMs: IDLE_MS, pitchShiftSemitones: PITCH_SHIFT, projectId: project.id }
const render = (notes) => renderRegions({
  workspaceRoot: workspace,
  projectId: project.id,
  regions: region(notes),
  voicebank,
  device,
})

try {
  let coldMs = 0
  let warmMs = 0
  let warm = null
  let changed = null
  let changedMs = 0

  await test('冷启动：第一次重唱拉起运行时与声库', async () => {
    const started = Date.now()
    const first = await render(NOTES)
    coldMs = Date.now() - started
    assert.ok(first[0].channels[0].length > 0)
    const state = manager.getState()
    assert.equal(state.starts, 1)
    assert.equal(state.running, true)
    assert.equal(state.device, device === 'auto' ? state.device : device)
    evidence.coldMs = coldMs
    evidence.coldState = state
    await writeFile(join(root, 'test', 'out', 'singing-reuse-cold.wav'),
      encodeWav({ sampleRate: first[0].sampleRate, channels: first[0].channels, bitDepth: 16 }))
  })

  await test('连续同句重唱：复用同一进程，不再付冷启动', async () => {
    const before = manager.getState().starts
    const started = Date.now()
    warm = await render(NOTES)
    warmMs = Date.now() - started
    const state = manager.getState()
    assert.equal(state.starts, before, 'no new worker was started')
    assert.equal(state.running, true)
    assert.ok(warmMs < coldMs, `warm render is faster than cold (${warmMs}ms < ${coldMs}ms)`)
    assert.ok(warmMs < coldMs * 0.7, `warm render skips the model load (${warmMs}ms vs ${coldMs}ms)`)
    evidence.warmMs = warmMs
    evidence.warmState = state
    await writeFile(join(root, 'test', 'out', 'singing-reuse-warm.wav'),
      encodeWav({ sampleRate: warm[0].sampleRate, channels: warm[0].channels, bitDepth: 16 }))
  })

  await test('改词 + 升 5 个半音：同一进程重唱，波形真的变了', async () => {
    const before = manager.getState().starts
    const started = Date.now()
    changed = await render(changedNotes)
    changedMs = Date.now() - started
    const state = manager.getState()
    assert.equal(state.starts, before, 'the changed take reused the warm worker')
    assert.ok(changedMs < coldMs, `changed render is faster than cold (${changedMs}ms < ${coldMs}ms)`)
    const warmAt = NOTES[CHANGED_INDEX].start - 0.2
    const from = Math.round(warmAt * warm[0].sampleRate)
    const to = Math.min(warm[0].channels[0].length, changed[0].channels[0].length, from + Math.round(0.8 * warm[0].sampleRate))
    let diff = 0
    for (let index = from; index < to; index++) {
      diff += Math.abs(warm[0].channels[0][index] - changed[0].channels[0][index])
    }
    assert.ok(diff > 1, 'the re-sung samples are not the old take')
    const warmF0 = f0At(warm[0].channels, warm[0].sampleRate, warmAt + 0.1, 0.4)
    const changedF0 = f0At(changed[0].channels, changed[0].sampleRate, warmAt + 0.1, 0.4)
    const ratio = changedF0.f0 / warmF0.f0
    assert.ok(
      Math.abs(ratio - 2 ** (PITCH_SHIFT / 12)) < 0.12,
      `the changed note is really transposed (${warmF0.f0.toFixed(1)} -> ${changedF0.f0.toFixed(1)}Hz, ratio ${ratio.toFixed(3)})`,
    )
    assert.ok(rms(changed[0].channels, changed[0].sampleRate, warmAt, warmAt + 0.5) > 0.003)
    evidence.changedMs = changedMs
    evidence.changedState = state
    evidence.changedF0 = { before: warmF0.f0, after: changedF0.f0, ratio }
    await writeFile(join(root, 'test', 'out', 'singing-reuse-changed.wav'),
      encodeWav({ sampleRate: changed[0].sampleRate, channels: changed[0].channels, bitDepth: 16 }))
  })

  await test('两个重唱同时来：只起一个进程，按队列串行完成', async () => {
    const before = manager.getState().starts
    const started = Date.now()
    const both = await Promise.all([
      render(NOTES.map((note, index) => (index === 0 ? { ...note, lyric: '甲' } : { ...note }))),
      render(NOTES.map((note, index) => (index === 0 ? { ...note, lyric: '乙' } : { ...note }))),
    ])
    const elapsed = Date.now() - started
    assert.ok(both.every((rendered) => rendered[0].channels[0].length > 0))
    assert.equal(manager.getState().starts, before, 'both jobs used the same worker')
    assert.equal(manager.getState().running, true)
    assert.ok(elapsed >= warmMs, `two jobs cannot finish faster than one (${elapsed}ms >= ${warmMs}ms)`)
    evidence.concurrent = { elapsedMs: elapsed, starts: manager.getState().starts, renders: both.length }
  })

  await test('空闲回收：进程退出；下一次重唱重新冷启动', async () => {
    const before = manager.getState()
    assert.equal(before.running, true)
    await new Promise((done) => setTimeout(done, IDLE_MS + 1200))
    assert.equal(manager.getState().running, false, 'the idle worker exited')
    assert.equal(manager.getState().idleArmed, false)
    const restartedAt = Date.now()
    const restarted = await render(NOTES)
    const restartMs = Date.now() - restartedAt
    assert.ok(restarted[0].channels[0].length > 0)
    const after = manager.getState()
    assert.equal(after.starts, before.starts + 1, 'the next render cold-starts a fresh worker')
    assert.ok(restartMs > warmMs * 1.5, `restart pays the cold start again (${restartMs}ms vs warm ${warmMs}ms)`)
    evidence.recycle = { restartMs, before, after }
  })

  await test('显式关闭：进程退出，下一次重唱可以再冷启动', async () => {
    const current = manager
    assert.equal(await stopScoreProcess(), true)
    assert.equal(current.getState().running, false)
    const restarted = await render(NOTES)
    assert.ok(restarted[0].channels[0].length > 0)
    assert.notEqual(manager, current, 'an explicit stop retires the manager')
    assert.equal(manager.getState().starts, 1)
    evidence.explicitStop = { oldRunning: current.getState().running, newStarts: manager.getState().starts }
  })

  console.log(`\n冷启动 ${coldMs}ms · 同句连续 ${warmMs}ms · 改词+升5半音 ${changedMs}ms`)
} finally {
  await stopScoreProcess().catch(() => {})
  await writeFile(join(root, 'test', 'out', 'singing-reuse-real.json'), JSON.stringify(evidence, null, 2))
  await rm(scratch, { recursive: true, force: true })
}

console.log(`\n${passed}/${passed + failed} passed  (evidence: test/out/singing-reuse-real.json)`)
if (failed) process.exitCode = 1
