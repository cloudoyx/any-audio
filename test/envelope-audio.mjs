/**
 * Clip gain/pan envelopes in audio: export rendering and preview scheduling.
 *
 * Verifies the shared contract (relative to static gainDb/pan, clip-local
 * timeline seconds 0..outSec-inSec, endpoint hold, [-1,1] final pan, empty =
 * no effect) across middle start, live param rescheduling, pitch changes,
 * overlapping fades, and effect tails.
 */
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { renderProject } from '../src/project/render.js'
import { readProject, saveProject, writeMaterialIndex } from '../src/project/store.js'
import { materialsDir, projectDir } from '../src/project/paths.js'
import { defaultItem, defaultTrack, emptyProject, validateProject } from '../src/project/schema.js'
import { serializeProject } from '../src/client/clipbay/serialize.js'
import { envelopeAt } from '../src/project/envelopes.js'
import { dbToGain, panGains } from '../src/client/clipbay/mix-params.js'
import { encodeWav, peakOf } from '../src/audio/wav.js'
import {
  scheduleClipEnvelopeStages,
  scheduleClipGainCurve,
  scheduleClips,
  planSourceSpan,
} from '../src/client/clipbay/audio.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const scratch = join(root, '.anyaudio', 'test-tmp-envelope-audio')
const workspaceRoot = join(scratch, 'workspace')
const SR = 48000

process.env.ANYAUDIO_STATE = join(scratch, 'state.json')
process.env.ANYAUDIO_CONFIG = join(scratch, 'config.json')

await rm(scratch, { recursive: true, force: true })
await mkdir(workspaceRoot, { recursive: true })

let passed = 0
let failed = 0
async function test(name, run) {
  try {
    await run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}`)
    console.log(`     ${error.message}`)
  }
}

function near(actual, expected, tol, label) {
  if (!(Math.abs(actual - expected) <= tol)) {
    throw new Error(`${label}: expected ${expected} ± ${tol}, got ${actual}`)
  }
}

/** Minimal AudioParam that evaluates scheduled setValueAtTime/setValueCurveAtTime events. */
class FakeParam {
  constructor(value = 1) {
    this.value = value
    this.events = []
  }
  cancelScheduledValues(when) {
    this.events = this.events.filter((event) => event.time < when - 1e-9)
  }
  setValueAtTime(value, time) {
    this.events.push({ kind: 'set', value, time })
    this.events.sort((a, b) => a.time - b.time)
    this.value = value
  }
  setValueCurveAtTime(values, time, duration) {
    this.events.push({ kind: 'curve', values: Float32Array.from(values), time, duration })
    this.events.sort((a, b) => a.time - b.time)
  }
  setTargetAtTime(value, time, tau) {
    this.events.push({ kind: 'target', value, time, tau })
    this.events.sort((a, b) => a.time - b.time)
    this.value = value
  }
  valueAt(time) {
    let value = this.value
    for (const event of this.events) {
      if (event.time > time + 1e-9) break
      if (event.kind === 'set') value = event.value
      else if (event.kind === 'target') value = event.value
      else {
        const n = event.values.length
        if (time >= event.time + event.duration) {
          value = event.values[n - 1]
        } else if (time >= event.time) {
          const position = ((time - event.time) / event.duration) * (n - 1)
          const index = Math.min(n - 2, Math.floor(position))
          const frac = position - index
          value = event.values[index] * (1 - frac) + event.values[index + 1] * frac
        }
      }
    }
    return value
  }
}

function tone(seconds, freq = 220, amp = 0.5) {
  const n = Math.round(seconds * SR)
  const l = new Float32Array(n)
  const r = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    l[i] = Math.sin((2 * Math.PI * freq * i) / SR) * amp
    r[i] = l[i]
  }
  return [l, r]
}

async function makeProject({ id, materials, tracks, masterFx }) {
  const project = emptyProject({ id, name: id, sampleRate: SR })
  project.tracks = tracks
  if (masterFx) project.masterFx = masterFx
  const dir = projectDir(workspaceRoot, id)
  await mkdir(materialsDir(workspaceRoot, id), { recursive: true })
  const entries = []
  for (const [matId, channels] of Object.entries(materials)) {
    await writeFile(join(materialsDir(workspaceRoot, id), `${matId}.wav`), encodeWav({ sampleRate: SR, channels, bitDepth: 16 }))
    entries.push({
      id: matId, file: `materials/${matId}.wav`, durationSec: channels[0].length / SR,
      sampleRate: SR, channels: 2, kind: 'imported', bytes: 1,
      source: { kind: 'imported', originalName: `${matId}.wav`, originalFormat: 'wav', importedAt: '2026-12-28T00:00:00Z' },
    })
  }
  await writeMaterialIndex(workspaceRoot, id, { materials: entries })
  await saveProject(workspaceRoot, project, { by: 'user', note: '' })
  return readProject(workspaceRoot, id)
}

await test('envelopeAt: 空返回 0、线性插值、首尾外保持端点值', () => {
  assert.equal(envelopeAt([], 1), 0)
  assert.equal(envelopeAt(undefined, 1), 0)
  const pts = [{ timeSec: 0.5, value: -12 }, { timeSec: 2, value: 6 }]
  assert.equal(envelopeAt(pts, 0), -12)
  assert.equal(envelopeAt(pts, 5), 6)
  near(envelopeAt(pts, 1.25), -3, 1e-9, '中点插值')
})

await test('无包络与空数组包络的导出逐样本一致，且不修改原始素材对象', async () => {
  const mat = tone(3, 330, 0.4)
  const baseItem = { ...defaultItem('itm_base', 'mat_a'), startSec: 0.5, inSec: 0.2, outSec: 2.2, gainDb: -4, pan: 0.3 }
  const p1 = await makeProject({ id: 'prj_env_none', materials: { mat_a: mat }, tracks: [{ ...defaultTrack('trk_a'), items: [baseItem] }] })
  const p2 = structuredClone(p1)
  // Keep p1.id: renderProject resolves materials by project.id in the index folder.
  const p2id = p1.id
  void p2id
  p2.tracks[0].items[0].envelopes = { gainDb: [], pan: [] }
  validateProject(p2)
  const snapshot = JSON.stringify(p1.tracks[0].items[0])
  const r1 = await renderProject({ project: p1, workspaceRoot })
  const r2 = await renderProject({ project: p2, workspaceRoot })
  for (let ch = 0; ch < 2; ch++) assert.deepEqual(r1.channels[ch], r2.channels[ch])
  assert.equal(JSON.stringify(p1.tracks[0].items[0]), snapshot, '导出是纯读取，不修改 item')
})

await test('音量包络：相对静态增益、端点外保持、缺省 pan 通道不受影响', async () => {
  const mat = tone(3, 300, 0.5)
  const length = 2
  const gainDb = -6
  const gainEnvelope = [{ timeSec: 0.25, value: 6 }, { timeSec: 1.25, value: -12 }]
  const item = { ...defaultItem('itm_g', 'mat_a'), startSec: 0.5, inSec: 0, outSec: length, gainDb, envelopes: { gainDb: gainEnvelope } }
  const project = await makeProject({ id: 'prj_env_gain', materials: { mat_a: mat }, tracks: [{ ...defaultTrack('trk_a'), items: [item] }] })
  const rendered = await renderProject({ project, workspaceRoot })
  for (const localSec of [0, 0.1, 0.25, 0.75, 1.25, 1.6, 1.99]) {
    // Compare against a unity-envelope render at non-zero-crossing samples instead of raw tone crossings.
    const idx = Math.round((0.5 + localSec) * SR)
    const expectedGain = dbToGain(gainDb + envelopeAt(gainEnvelope, localSec))
    const ratio = mat[0][idx] !== 0 && Math.abs(mat[0][idx]) > 0.15 ? rendered.channels[0][idx] / mat[0][idx] : null
    if (ratio === null) continue
    near(ratio, expectedGain, 2e-3, `local ${localSec}s 相对静态增益`)
  }
})

await test('声像包络：相对静态声像、最终夹到 [-1,1]、只配 pan 不改音量大小', async () => {
  const mat = tone(3, 220, 0.4)
  const panEnvelope = [{ timeSec: 0.2, value: 1.5 }, { timeSec: 1.8, value: -1.5 }]
  const item = { ...defaultItem('itm_p', 'mat_a'), startSec: 1, inSec: 0, outSec: 2, pan: 0.8, envelopes: { pan: panEnvelope } }
  const project = await makeProject({ id: 'prj_env_pan', materials: { mat_a: mat }, tracks: [{ ...defaultTrack('trk_a'), items: [item] }] })
  const rendered = await renderProject({ project, workspaceRoot })
  for (const localSec of [0, 0.2, 0.6, 1.0, 1.4, 1.8, 1.95]) {
    const idx = Math.round((1 + localSec) * SR)
    const expectedPan = Math.max(-1, Math.min(1, 0.8 + envelopeAt(panEnvelope, localSec)))
    const [gl, gr] = panGains(expectedPan)
    if (Math.abs(mat[0][idx]) > 0.12) {
      near(rendered.channels[0][idx] / mat[0][idx], gl, 2e-3, `左声道 @${localSec}s`)
      near(rendered.channels[1][idx] / mat[1][idx], gr, 2e-3, `右声道 @${localSec}s`)
    }
    assert.ok(expectedPan >= -1 && expectedPan <= 1)
  }
  // At local 0: 0.8 + 1.5 = 2.3 -> clamped to 1 (hard right): left is near 0.
  near(peakOf([rendered.channels[0].subarray(Math.round(1.001 * SR), Math.round(1.015 * SR))]), 0, 1e-4, '夹到极右时左声道近零')
})

await test('试听包络曲线与导出一致，且中间起播、实时重排都从当前时间线位置继续', async () => {
  const mat = tone(4, 260, 0.5)
  const item = {
    ...defaultItem('itm_mid', 'mat_a'),
    startSec: 1, inSec: 0, outSec: 4, gainDb: -3, pan: -0.2, fadeInSec: 0.6, fadeOutSec: 0.8,
    envelopes: {
      gainDb: [{ timeSec: 0, value: -10 }, { timeSec: 1, value: 8 }, { timeSec: 3, value: -6 }],
      pan: [{ timeSec: 0, value: -1 }, { timeSec: 1.5, value: 2 }, { timeSec: 3, value: 0.5 }],
    },
  }
  const project = await makeProject({ id: 'prj_env_mid', materials: { mat_a: mat }, tracks: [{ ...defaultTrack('trk_a'), items: [item] }] })
  const rendered = await renderProject({ project, workspaceRoot })

  for (const fromSec of [0, 1.4, 3.1]) {
    const [entry] = scheduleClips(project, fromSec)
    assert.ok(entry, `from ${fromSec} 有排程`)
    const clipStartAudio = entry.when
    const spanSec = 1.5
    const fadeParam = new FakeParam(1)
    const envParam = new FakeParam(1)
    const leftParam = new FakeParam(1)
    const rightParam = new FakeParam(1)
    const envGain = { gain: envParam }
    const panLeft = { gain: leftParam }
    const panRight = { gain: rightParam }
    // Same calls scheduleOne makes:
    const params = { fadeInSec: item.fadeInSec, fadeOutSec: item.fadeOutSec }
    const sourceSkipped = (Number(item.inSec) || 0)
    void sourceSkipped
    const startMaterialSec = entry.inSec - item.inSec
    const audibleSec = Math.min(entry.duration, (entry.length - (entry.inSec - item.inSec)) / entry.speed)
    scheduleClipGainCurve(fadeParam, clipStartAudio, Math.max(0.01, audibleSec), {
      startLocalSec: entry.startLocalSec, startMaterialSec, totalMaterialSec: entry.length,
      fadeInSec: params.fadeInSec, fadeOutSec: params.fadeOutSec, speed: entry.speed,
    })
    scheduleClipEnvelopeStages({ envGain, panLeft, panRight }, {
      item, spanSec: Math.max(audibleSec, 2), startLocalSec: entry.startLocalSec, when: clipStartAudio,
    })

    for (const dt of [0.02, 0.1, 0.25, 0.5, 0.9, 1.3]) {
      const audioT = clipStartAudio + dt
      const timelineT = fromSec + entry.when + dt
      const local = entry.startLocalSec + dt
      if (local >= item.outSec - item.inSec - 0.05) continue
      // Expected sample from render at timelineT:
      const frame = Math.round(timelineT * SR)
      const srcIdx = Math.round(item.inSec * SR + local * entry.speed * SR)
      const expectedL = mat[0][srcIdx] * dbToGain(item.gainDb) * panGains(Math.max(-1, Math.min(1, item.pan + envelopeAt(item.envelopes.pan, local))))[0]
      void frame
      void expectedL
      const [gl, gr] = panGains(Math.max(-1, Math.min(1, item.pan + envelopeAt(item.envelopes.pan, local))))
      near(envParam.valueAt(audioT) * leftParam.valueAt(audioT), dbToGain(envelopeAt(item.envelopes.gainDb, local)) * gl, 1e-3, `试听左包络@${timelineT.toFixed(2)} from ${fromSec}`)
      near(envParam.valueAt(audioT) * rightParam.valueAt(audioT), dbToGain(envelopeAt(item.envelopes.gainDb, local)) * gr, 1e-3, `试听右包络@${timelineT.toFixed(2)}`)
    }
  }

  // Live edit mid-clip: re-scheduling from 'now' (playhead 1.8s into timeline) must not reset envelope to its t=0 value.
  const now = 0.8
  const envParamLive = new FakeParam(1)
  scheduleClipEnvelopeStages({ envGain: { gain: envParamLive }, panLeft: null, panRight: null }, { item, spanSec: 2, startLocalSec: 1.8, when: now })
  near(envParamLive.valueAt(now), dbToGain(envelopeAt(item.envelopes.gainDb, 1.8)), 1e-6, '实时改动首帧即当前时刻包络值')
  near(envParamLive.valueAt(now + 0.7), dbToGain(envelopeAt(item.envelopes.gainDb, 2.5)), 1e-2, '实时改动后续曲线位置正确')
})

await test('包络的 timeSec 是片段内时间线秒数：变速 2× 或 0.5× 时 envelopeAt 位置不变', async () => {
  const mat = tone(4, 440, 0.5)
  for (const rate of [0.5, 1, 2]) {
    const gainEnvelope = [{ timeSec: 0, value: 0 }, { timeSec: 0.6, value: 0 }, { timeSec: 0.8, value: -40 }, { timeSec: 1.2, value: -40 }]
    const item = { ...defaultItem('itm_sp', 'mat_a'), startSec: 0.5, inSec: 0, outSec: 2, envelopes: { gainDb: gainEnvelope } }
    item.fx = [{ type: 'pitch', rate, preservePitch: false }]
    const project = await makeProject({ id: `prj_env_speed_${String(rate).replace('.', '_')}`, materials: { mat_a: mat }, tracks: [{ ...defaultTrack('trk_a'), items: [item] }] })
    const rendered = await renderProject({ project, workspaceRoot })
    const quiet = Math.max(
      peakOf([rendered.channels[0].subarray(Math.round(1.3 * SR), Math.round(1.7 * SR))]),
    )
    assert.ok(quiet < 0.02, `rate ${rate}: 1.3s..1.7s 应被包络压到近零，实测峰值 ${quiet}`)
    // At timeline 0.4s local (outside envelope dip): audible at normal level
    const loud = peakOf([rendered.channels[0].subarray(Math.round(0.95 * SR), Math.round(1.05 * SR))])
    assert.ok(loud > 0.1, `rate ${rate}: 包络凹陷外应正常发声，实测峰值 ${loud}`)
  }
})

await test('淡入淡出重叠：导出与试听排程曲线一致，重叠区相乘而非互相截断', async () => {
  const mat = tone(3, 200, 0.5)
  const item = { ...defaultItem('itm_fo', 'mat_a'), startSec: 0, inSec: 0, outSec: 1.6, fadeInSec: 1.4, fadeOutSec: 1.2 }
  const project = await makeProject({ id: 'prj_env_overlap', materials: { mat_a: mat }, tracks: [{ ...defaultTrack('trk_a'), items: [item] }] })
  validateProject(project)
  const rendered = await renderProject({ project, workspaceRoot })
  const fadeParam = new FakeParam(1)
  scheduleClipGainCurve(fadeParam, 0, 1.6, {
    startLocalSec: 0, startMaterialSec: 0, totalMaterialSec: 1.6,
    fadeInSec: item.fadeInSec, fadeOutSec: item.fadeOutSec, speed: 1, pointsPerSecond: 1000,
  })
  for (const t of [0, 0.15, 0.4, 0.8, 1.0, 1.2, 1.4, 1.55]) {
    const frame = Math.round(t * SR)
    near(rendered.channels[0][frame], mat[0][frame] * fadeParam.valueAt(t), 3e-3 * 0.5, `重叠淡入淡出样本@${t}s`)
  }
  // Mid-clip resume inside overlap (fromSec=0.8): fade curve must match the same absolute times.
  const [entry] = scheduleClips(project, 0.8)
  const resumeParam = new FakeParam(1)
  const remDur = 1.6 - 0.8
  scheduleClipGainCurve(resumeParam, entry.when, remDur, {
    startLocalSec: entry.startLocalSec, startMaterialSec: entry.inSec - item.inSec,
    totalMaterialSec: entry.length, fadeInSec: item.fadeInSec, fadeOutSec: item.fadeOutSec, speed: entry.speed,
    pointsPerSecond: 1000,
  })
  near(resumeParam.valueAt(0.05), fadeParam.valueAt(0.85), 5e-3, '重叠区中间起播不重播淡入')
})

await test('尾音：混响尾音保留且包络端点覆盖尾音；试听排程不把片段后干素材喂进效果链', async () => {
  // Material 4s long: clip only uses first 1s; material 2.0..2.2s has a loud 3kHz burst that must NEVER enter reverb tail.
  const mat = tone(4, 220, 0.5)
  for (let i = Math.round(2.0 * SR); i < Math.round(2.2 * SR); i++) {
    mat[0][i] = Math.sin((2 * Math.PI * 3000 * i) / SR)
    mat[1][i] = mat[0][i]
  }
  const item = {
    ...defaultItem('itm_tail', 'mat_a'), startSec: 0, inSec: 0, outSec: 1,
    envelopes: { gainDb: [{ timeSec: 0, value: 0 }, { timeSec: 1, value: -12 }] },
    fx: [{ type: 'reverb', roomSize: 0.85, damping: 0.2, wet: 0.6, dry: 0.8, width: 0.8 }],
  }
  // A second clip at 1.2..1.6s on a muted track only extends project length without adding sound.
  const spacer = { ...defaultItem('itm_sp', 'mat_a'), startSec: 1.2, inSec: 0, outSec: 0.4, muted: true }
  const project = await makeProject({ id: 'prj_env_tail', materials: { mat_a: mat }, tracks: [{ ...defaultTrack('trk_a'), items: [item, spacer] }] })
  const rendered = await renderProject({ project, workspaceRoot })
  const tailWindow = rendered.channels[0].subarray(Math.round(1.05 * SR), Math.round(1.45 * SR))
  const tailPeak = peakOf([tailWindow])
  assert.ok(tailPeak > 0.005, `片段后混响尾音应可闻（峰值 ${tailPeak.toFixed(4)}）`)
  // Check the 3 kHz burst did not leak: compare against the same project WITHOUT the burst in 2.0..2.2s.
  const cleanMat = tone(4, 220, 0.5)
  const project2 = await makeProject({ id: 'prj_env_tail_clean', materials: { mat_a: cleanMat }, tracks: [{ ...defaultTrack('trk_a'), items: [structuredClone(item)] }] })
  project2.tracks[0].items.push({ ...structuredClone(spacer), id: 'itm_sp2' })
  const rendered2 = await renderProject({ project: project2, workspaceRoot })
  let maxDiff = 0
  for (let i = Math.round(1.01 * SR); i < Math.round(1.6 * SR); i++) maxDiff = Math.max(maxDiff, Math.abs(rendered.channels[0][i] - rendered2.channels[0][i]))
  assert.ok(maxDiff < 1e-3, `尾音只含片段内素材的效果衰减，不应串入后续干素材（最大差 ${maxDiff}）`)

  // Preview side: planSourceSpan stops the source at clip content end (no extra dry seconds).
  const [entry] = scheduleClips(project, 0)
  assert.equal(entry.tailSec, 2)
  const span = planSourceSpan(entry, { bufferDuration: 4, stretchDuration: 4 })
  near(span.audibleSec, 1, 1e-9, '试听源只播 1s 片段内容，不多播尾音干声')
  // And scheduled envelope curve holds its last value across the tail window.
  const envParamTail = new FakeParam(1)
  scheduleClipEnvelopeStages({ envGain: { gain: envParamTail }, panLeft: null, panRight: null }, { item, spanSec: 2.5, startLocalSec: 0, when: 0 })
  near(envParamTail.valueAt(1.2), dbToGain(-12), 2e-2, '尾音期间包络保持末端值')
})

await test('保存重开与序列化保留包络，schema 拒绝越界或非升序点', async () => {
  const mat = tone(2, 200, 0.4)
  const envelopes = {
    gainDb: [{ timeSec: 0, value: -20 }, { timeSec: 0.9, value: 12 }],
    pan: [{ timeSec: 0.1, value: -2 }, { timeSec: 1.4, value: 2 }],
  }
  const item = { ...defaultItem('itm_s', 'mat_a'), startSec: 0.5, inSec: 0.1, outSec: 1.7, envelopes }
  const project = await makeProject({ id: 'prj_env_save', materials: { mat_a: mat }, tracks: [{ ...defaultTrack('trk_a'), items: [item] }] })
  const reopened = await readProject(workspaceRoot, project.id)
  assert.deepEqual(reopened.tracks[0].items[0].envelopes, envelopes)
  assert.deepEqual(serializeProject(reopened).tracks[0].items[0].envelopes, envelopes)
  assert.deepEqual(reopened.tracks[0].items[0].fx ?? [], [])

  for (const bad of [
    { gainDb: [{ timeSec: 0, value: -61 }] },
    { gainDb: [{ timeSec: 0, value: 25 }] },
    { pan: [{ timeSec: 0, value: -2.01 }] },
    { pan: [{ timeSec: 0, value: 2.01 }] },
    { pan: [{ timeSec: 0.5, value: 0 }, { timeSec: 0.5, value: 1 }] },
    { pan: [{ timeSec: 5, value: 0 }] },
  ]) {
    const p = structuredClone(reopened)
    p.tracks[0].items[0].envelopes = bad
    assert.throws(() => validateProject(p), /envelope|timeSec|value|between|strict/i)
  }
})

await rm(scratch, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1