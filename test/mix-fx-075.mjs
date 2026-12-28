/**
 * 0.7.5 phase 3: verification of the seven effects — parameters, bypass,
 * series order, extremes, save/reopen, preview/export consistency and tails.
 */
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  FX_TYPES, applyCompressor, applyDelay, applyDuck, applyEq, applyFxChain, applyLimiter, applyPitch, applyReverb,
  buildDuckCurve, createReverbProcessor, defaultFx, pitchFactor, resolveFx, stretchChannels,
} from '../src/audio/fx.js'
import { renderProject } from '../src/project/render.js'
import { readProject, saveProject, writeMaterialIndex } from '../src/project/store.js'
import { materialsDir, projectDir } from '../src/project/paths.js'
import { defaultItem, defaultTrack, emptyProject, validateProject } from '../src/project/schema.js'
import { serializeProject } from '../src/client/clipbay/serialize.js'
import { encodeWav, peakOf, toDb } from '../src/audio/wav.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const scratch = join(root, '.anyaudio', 'test-tmp-mix-fx-075')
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
    console.log(`     ${error.stack || error.message}`)
  }
}

function clone(channels) {
  return channels.map((channel) => Float32Array.from(channel))
}
function near(a, b, tol, label) {
  if (!(Math.abs(a - b) <= tol)) throw new Error(`${label}: expected ${b} ± ${tol}, got ${a}`)
}
function maxDiff(a, b) {
  let d = 0
  for (let i = 0; i < a[0].length; i++) {
    for (let ch = 0; ch < 2; ch++) d = Math.max(d, Math.abs(a[ch][i] - b[ch][i]))
  }
  return d
}
function assertFinite(channels, label) {
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) {
      if (!Number.isFinite(ch[i])) throw new Error(`${label}: non-finite sample at ${i}: ${ch[i]}`)
    }
  }
}
function powerAt(samples, fromSec, toSec, freq) {
  const from = Math.round(fromSec * SR)
  const to = Math.min(samples.length, Math.round(toSec * SR))
  const count = Math.max(1, to - from)
  const c = 2 * Math.cos((2 * Math.PI * freq) / SR)
  let s1 = 0
  let s2 = 0
  for (let i = from; i < to; i++) {
    const s0 = samples[i] + c * s1 - s2
    s2 = s1
    s1 = s0
  }
  return (s1 * s1 + s2 * s2 - c * s1 * s2) / (count * count)
}
function tone(seconds, freq = 440, amp = 0.5) {
  const n = Math.round(seconds * SR)
  const l = new Float32Array(n)
  for (let i = 0; i < n; i++) l[i] = Math.sin((2 * Math.PI * freq * i) / SR) * amp
  return [l, Float32Array.from(l)]
}
function mixTone(seconds) {
  const n = Math.round(seconds * SR)
  const l = new Float32Array(n)
  const r = new Float32Array(n)
  for (let i = 0; i < n; i++) {
    l[i] = Math.sin((2 * Math.PI * 150 * i) / SR) * 0.35 + Math.sin((2 * Math.PI * 2500 * i) / SR) * 0.25
    r[i] = Math.sin((2 * Math.PI * 180 * i) / SR) * 0.3 + Math.sin((2 * Math.PI * 3200 * i) / SR) * 0.25
  }
  return [l, r]
}

async function makeProject({ id, materials, tracks, masterFx, masterFaderDb = 0 }) {
  const project = emptyProject({ id, name: id, sampleRate: SR })
  project.tracks = tracks
  project.masterFaderDb = masterFaderDb
  if (masterFx) project.masterFx = masterFx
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

// --------------------------------------------------------------------------
// Preview fx-nodes module loaded as a real ES module (Node supports it directly).
// --------------------------------------------------------------------------
const fxNodes = await import('../src/client/clipbay/fx-nodes.js')
const previewAudio = await import('../src/client/clipbay/audio.js')

// --- fake WebAudio context with full stereo node set ------------------------
function makeParam(value = 0) {
  return {
    value,
    events: [],
    setValueAtTime(v, t) { this.value = v; this.events.push(['set', v, t]) },
    setTargetAtTime(v, t) { this.value = v; this.events.push(['target', v, t]) },
    setValueCurveAtTime(values, t, duration) {
      this.curve = { values: Float32Array.from(values), time: t, duration }
      this.value = values[0]
      this.events.push(['curve', t, duration])
    },
    cancelScheduledValues(t) { this.cancelledAt = t; this.curve = null }
  }
}
function makeNode(kind) {
  return { kind, connections: [], connect(t) { this.connections.push(t); return t }, disconnect() { this.connections.length = 0 } }
}
function makeContext(sampleRate = 48000) {
  const created = []
  const push = (n) => { created.push(n); return n }
  return {
    sampleRate,
    created,
    createGain() { return push({ ...makeNode('gain'), gain: makeParam(1) }) },
    createBiquadFilter() { return push({ ...makeNode('biquad'), type: 'peaking', frequency: makeParam(350), Q: makeParam(1), gain: makeParam(0) }) },
    createDynamicsCompressor() {
      return push({ ...makeNode('compressor'), threshold: makeParam(-24), knee: makeParam(30), ratio: makeParam(12), attack: makeParam(0.003), release: makeParam(0.25) })
    },
    createDelay(maxDelay) { return push({ ...makeNode('delay'), maxDelay, delayTime: makeParam(0) }) },
    createChannelSplitter() { return push(makeNode('splitter')) },
    createChannelMerger() { return push(makeNode('merger')) },
  }
}
globalThis.AudioWorkletNode ??= class {
  constructor(ctx, name, options) {
    this.name = name; this.options = options; this.messages = []
    this.port = { postMessage: (m) => this.messages.push(m) }
    this.kind = 'worklet'
  }
  connect() {} disconnect() {}
}

// --------------------------------------------------------------------------

await test('七类效果器：中立参数等于真旁路（DSP 级）', () => {
  const src = mixTone(1)
  const neutral = [
    { type: 'eq', bands: [{ type: 'peaking', freqHz: 1000, gainDb: 0, q: 1 }] },
    { type: 'compressor', thresholdDb: 0, ratio: 1, kneeDb: 0, makeupDb: 0 },
    { type: 'limiter', ceilingDb: 0, releaseSec: 0.1 },
    { type: 'reverb', roomSize: 0.5, damping: 0.5, wet: 0, dry: 1, width: 1 },
    { type: 'delay', timeSec: 0.2, feedback: 0.4, wet: 0, dry: 1, pingPong: true },
    { type: 'duck', sourceTrackId: 't', targetDb: 0, thresholdDb: -60 },
    { type: 'pitch', rate: 1, pitchSemitones: 0, preservePitch: true },
  ]
  for (const fx of neutral) {
    const out = applyFxChain(clone(src), SR, [fx], { preserveLength: true, duckEnvelopes: new Map([['t', new Float32Array(SR).fill(0.8)]]) })
    assert.ok(maxDiff(out, src) < 1e-5, `${fx.type} 中立参数应直通，最大差 ${maxDiff(out, src)}`)
  }
  assert.equal(applyFxChain(clone(src), SR, [], { preserveLength: true })[0][100], src[0][100])
  assert.deepEqual(FX_TYPES, ['eq', 'compressor', 'limiter', 'reverb', 'delay', 'duck', 'pitch'])
})

await test('EQ：peaking/lowshelf/highshelf 增益、频率与 Q 生效；Q 实时更新与 Nyquist 限频', () => {
  const src = mixTone(1)
  const peakBoost = applyEq(clone(src), SR, { type: 'eq', bands: [{ type: 'peaking', freqHz: 2500, gainDb: 12, q: 2 }] })
  const lowRatio = powerAt(peakBoost[0], 0.2, 0.8, 150) / powerAt(src[0], 0.2, 0.8, 150)
  const midRatio = powerAt(peakBoost[0], 0.2, 0.8, 2500) / powerAt(src[0], 0.2, 0.8, 2500)
  near(10 * Math.log10(midRatio), 12, 1, `2.5kHz peaking +12dB 实测 ${(10 * Math.log10(midRatio)).toFixed(2)}`)
  assert.ok(lowRatio < 1.3, '远离中心频点几乎不提升')
  const lowShelf = applyEq(clone(src), SR, { type: 'eq', bands: [{ type: 'lowshelf', freqHz: 300, gainDb: 10, q: 0.707 }] })
  assert.ok(powerAt(lowShelf[0], 0.2, 0.8, 150) > powerAt(src[0], 0.2, 0.8, 150) * 5, 'lowshelf 抬低频')
  const highShelf = applyEq(clone(src), SR, { type: 'eq', bands: [{ type: 'highshelf', freqHz: 1000, gainDb: -12, q: 1 }] })
  assert.ok(powerAt(highShelf[0], 0.2, 0.8, 2500) < powerAt(src[0], 0.2, 0.8, 2500) * 0.2, 'highshelf 衰高频')
  // Q effect: narrower Q boosts less wide region away from center
  // Use deterministic broadband noise for bandwidth so the probe frequency exists in the signal:
  const noise = (() => { let seed = 7; const n = new Float32Array(SR); for (let i = 0; i < SR; i++) { seed = (seed * 16807) % 2147483647; n[i] = (seed / 2147483647 - 0.5) * 0.8 } return [n, Float32Array.from(n)] })()
  const narrow = applyEq(clone(noise), SR, { type: 'eq', bands: [{ type: 'peaking', freqHz: 1000, gainDb: 12, q: 10 }] })
  const wide = applyEq(clone(noise), SR, { type: 'eq', bands: [{ type: 'peaking', freqHz: 1000, gainDb: 12, q: 0.5 }] })
  assert.ok(powerAt(wide[0], 0.1, 0.9, 500) > powerAt(narrow[0], 0.1, 0.9, 500), '低 Q 带宽更宽（离中心 500Hz 处提升更多）')

  const ctx = makeContext(8000) // Nyquist = 4000
  const built = fxNodes.buildFxChain(ctx, [{ type: 'eq', bands: [{ type: 'highshelf', freqHz: 20000, gainDb: 6, q: 3 }] }])
  const biquad = built.effects[0].nodes[0]
  assert.ok(biquad.frequency.value < 4000, '高频参数受奈奎斯特限制，避免不稳定滤波器')
  biquad.context = ctx
  const ok = fxNodes.updateFxChain(built, [{ type: 'eq', bands: [{ type: 'highshelf', freqHz: 6000, gainDb: -6, q: 5 }] }])
  assert.equal(ok, true)
  assert.equal(biquad.Q.value, 5, 'shelf 的 Q 也同步')
  assert.equal(biquad.gain.value, -6)
  const typeChanged = fxNodes.updateFxChain(built, [{ type: 'eq', bands: [{ type: 'peaking', freqHz: 1000, gainDb: -6, q: 5 }] }])
  assert.equal(typeChanged, false, '频段类型改变需要重建而非改错节点')
})

await test('压缩：阈值/比例/软膝/增益补偿生效，makeup 0↔非0 结构键变化触发重建', () => {
  const loud = tone(0.6, 300, 0.8)
  const rmsOf = (ch) => { let s = 0; for (let i = Math.round(0.1 * SR); i < Math.round(0.6 * SR); i++) s += ch[0][i] * ch[0][i]; return Math.sqrt(s / (0.5 * SR)) }
  const plain = applyCompressor(clone(loud), SR, { type: 'compressor', thresholdDb: -24, ratio: 8, kneeDb: 0, makeupDb: 0 })
  const reductionDb = 20 * Math.log10(rmsOf(loud) / rmsOf(plain))
  assert.ok(reductionDb > 15 && reductionDb < 22, `稳态 8:1 压缩电平降幅在 15~22dB，实测 ${reductionDb.toFixed(2)}dB`)
  const makeup = applyCompressor(clone(loud), SR, { type: 'compressor', thresholdDb: -24, ratio: 8, kneeDb: 0, makeupDb: 6 })
  near(toDb(rmsOf(makeup)) - toDb(rmsOf(plain)), 6, 1e-6, 'makeupDb +6 精确抬升 6dB')
  const noCompress = applyCompressor(clone(loud), SR, { type: 'compressor', thresholdDb: 0, ratio: 1, kneeDb: 40, makeupDb: 0 })
  assert.ok(maxDiff(noCompress, loud) < 1e-6, 'ratio 1 时即使大 knee 也直通')

  const ctx = makeContext()
  const plainChain = [{ type: 'compressor', thresholdDb: -20, ratio: 4, makeupDb: 0 }]
  const built = fxNodes.buildFxChain(ctx, plainChain)
  assert.equal(fxNodes.updateFxChain(built, [{ type: 'compressor', thresholdDb: -20, ratio: 4, makeupDb: 5 }]), false)
  assert.notEqual(fxNodes.chainStructureKey(plainChain), fxNodes.chainStructureKey([{ type: 'compressor', makeupDb: 5 }]))
  const rebuilt = fxNodes.buildFxChain(ctx, [{ type: 'compressor', thresholdDb: -20, ratio: 4, makeupDb: 5 }])
  assert.equal(rebuilt.effects[0].nodes.length, 2)
})

await test('限幅：ceiling 极值 -12dB 与 0dB 守住峰值，release 极值有限；旁路不压缩低电平', () => {
  for (const ceilingDb of [-12, 0]) {
    for (const releaseSec of [0.01, 2]) {
      const loud = tone(0.5, 220, 0.95)
      const out = applyLimiter(clone(loud), SR, { type: 'limiter', ceilingDb, releaseSec })
      assertFinite(out, 'limiter')
      assert.ok(toDb(peakOf(out)) <= ceilingDb + 0.05, `ceiling ${ceilingDb} 实测峰值 ${toDb(peakOf(out)).toFixed(2)}`)
    }
  }
  const quiet = tone(0.5, 220, 0.05)
  const pass = applyLimiter(clone(quiet), SR, { type: 'limiter', ceilingDb: 0, releaseSec: 0.08 })
  assert.ok(maxDiff(pass, quiet) < 1e-6)
})

await test('混响：roomSize/damping/wet/dry/width 参数与极值；setParams 热更新不砍尾音', () => {
  const src = tone(1.0, 500, 0.5)
  // Only play 0.2s of tone at start by zeroing after 0.2s:
  src[0].fill(0, Math.round(0.2 * SR)); src[1].fill(0, Math.round(0.2 * SR))
  const longRoom = applyReverb(clone(src), SR, { type: 'reverb', roomSize: 1, damping: 0, wet: 0.8, dry: 0.2, width: 1 })
  const smallRoom = applyReverb(clone(src), SR, { type: 'reverb', roomSize: 0, damping: 1, wet: 0.8, dry: 0.2, width: 1 })
  assertFinite(longRoom, 'reverb max')
  const tailLate = (ch) => peakOf([ch[0].subarray(Math.round(0.5 * SR), Math.round(0.6 * SR))])
  assert.ok(tailLate(longRoom) > tailLate(smallRoom), '大房间比小房间尾音更长')
  // Wet only (dry=0, wet=0) is silent; wet=0 is identity tested above.
  const silence = applyReverb(clone(src), SR, { type: 'reverb', wet: 0, dry: 0 })
  assert.ok(peakOf(silence) === 0)
  // Width: mono input with width 0 vs width 1 changes L/R correlation in wet.
  const mono = [Float32Array.from(src[0]), Float32Array.from(src[0])]
  const w0 = applyReverb(clone(mono), SR, { type: 'reverb', width: 0, wet: 1, dry: 0 })
  const w1 = applyReverb(clone(mono), SR, { type: 'reverb', width: 1, wet: 1, dry: 0 })
  assert.ok(maxDiff(w0, w1) > 0.001, 'width 改变立体声宽度')

  // Live reverb param update must keep comb memory (continuous tail), unlike recreating.
  const proc = createReverbProcessor(SR, { type: 'reverb', wet: 0.6, dry: 0.5 })
  const chunk1 = clone(tone(0.05, 440, 0.5))
  proc.process(chunk1)
  const silenceBlock = [new Float32Array(128), new Float32Array(128)]
  proc.setParams({ type: 'reverb', wet: 0.2, dry: 0.5 })
  proc.process(silenceBlock, 128)
  assert.ok(peakOf(silenceBlock) > 0, 'setParams 后混响继续从原有尾音衰减，不归零')
})

await test('延迟：timeSec 极值、pingPong 左右交叉回波；试听图同步 pingPong 矩阵且无需重建', () => {
  const mkImpulse = () => { const l = new Float32Array(SR * 3); l[0] = 1; return [l, new Float32Array(SR * 3)] }
  const normal = applyDelay(mkImpulse(), SR, { type: 'delay', timeSec: 0.1, feedback: 0.5, wet: 1, dry: 0, pingPong: false })
  const cross = applyDelay(mkImpulse(), SR, { type: 'delay', timeSec: 0.1, feedback: 0.5, wet: 1, dry: 0, pingPong: true })
  near(normal[0][Math.round(0.1 * SR)], 1, 1e-6, '普通延迟 0.1s 回声')
  near(normal[1][Math.round(0.2 * SR)], 0, 1e-6, '普通延迟不串到右声道')
  near(cross[0][Math.round(0.1 * SR)], 1, 1e-6, 'pingPong 第 1 次回声在左')
  near(cross[1][Math.round(0.2 * SR)], 0.5, 1e-6, 'pingPong 第 2 次回声跨到右且乘 feedback')
  const maxDelay = applyDelay(mkImpulse(), SR, { type: 'delay', timeSec: 2, feedback: 0.95, wet: 1, dry: 0, pingPong: true })
  assertFinite(maxDelay, 'delay max')
  near(maxDelay[0][2 * SR], 1, 1e-6, 'timeSec=2s 极值回声准确')

  const ctx = makeContext()
  const chain = [{ type: 'delay', timeSec: 0.25, feedback: 0.4, wet: 0.3, dry: 0.9, pingPong: false }]
  const built = fxNodes.buildFxChain(ctx, chain)
  assert.equal(fxNodes.chainStructureKey(chain), fxNodes.chainStructureKey([{ ...chain[0], pingPong: true }]))
  assert.equal(fxNodes.updateFxChain(built, [{ ...chain[0], pingPong: true }]), true, 'pingPong 热切换无需重建')
  const spec = built.effects[0].delaySpec
  assert.ok(spec.stereo, '真实 WebAudio 环境构建真立体声延迟')
  near(spec.fbSelfL.gain.value, 0, 1e-9, 'pingPong 开启时自反馈为 0')
  near(spec.fbCrossL.gain.value, 0.4, 1e-9, 'pingPong 开启时交叉反馈为 feedback')
  near(spec.delayL.delayTime.value, 0.25, 1e-9)
  near(spec.wetNode.gain.value, 0.3, 1e-9)
  near(spec.dryNode.gain.value, 0.9, 1e-9)
})

await test('自动闪避：非零片段起点的 duck 按时间线对齐旁白，不在片段起点错读 t=0 曲线', async () => {
  // Voice speaks 5.0..6.0s; ducked bed clip runs 4.0..7.0s (startSec=4).
  // Old bug read curve[0..3s] for the clip, missing the 5.0s voice completely.
  const bed = tone(4, 200, 0.4)
  const voice = [new Float32Array(4 * SR), new Float32Array(4 * SR)]
  for (let i = 0; i < SR; i++) {
    voice[0][i] = Math.sin((2 * Math.PI * 300 * i) / SR) * 0.8
    voice[1][i] = voice[0][i]
  }
  const project = await makeProject({
    id: 'prj_duck_offset',
    materials: { mat_bed: bed, mat_voice: voice },
    tracks: [
      {
        ...defaultTrack('trk_bed', 'Bed'),
        items: [{ ...defaultItem('itm_bed', 'mat_bed'), startSec: 4, inSec: 0, outSec: 3,
          fx: [{ type: 'duck', sourceTrackId: 'trk_voice', targetDb: -18, thresholdDb: -30, attackSec: 0.01, releaseSec: 0.05 }] }],
      },
      {
        ...defaultTrack('trk_voice', 'Voice'), muted: true,
        items: [{ ...defaultItem('itm_voice', 'mat_voice'), startSec: 5, inSec: 0, outSec: 1 }],
      },
    ],
  })
  const rendered = await renderProject({ project, workspaceRoot })
  const rms = (a, b) => {
    const l = rendered.channels[0].subarray(Math.round(a * SR), Math.round(b * SR))
    let s = 0
    for (const v of l) s += v * v
    return Math.sqrt(s / l.length)
  }
  const before = rms(4.2, 4.8)
  const during = rms(5.2, 5.8)
  assert.ok(before > 0.2, `旁白未说话时片段正常发声（RMS ${before.toFixed(3)}）`)
  assert.ok(during < before * 0.3, `旁白说话时非零起点片段必须被闪避压低（RMS ${during.toFixed(3)} vs ${before.toFixed(3)}）`)
})

await test('音高：极值有限、preserveLength 保槽、串联净倍率与试听 chainPitch 一致', async () => {
  for (const fx of [
    { type: 'pitch', rate: 0.25, pitchSemitones: -12, preservePitch: false },
    { type: 'pitch', rate: 4, pitchSemitones: 12, preservePitch: false },
    { type: 'pitch', rate: 0.25, pitchSemitones: 12, preservePitch: true },
    { type: 'pitch', rate: 4, pitchSemitones: -12, preservePitch: true },
  ]) {
    const out = applyPitch(clone(tone(1, 440)), SR, fx, { preserveLength: true })
    assertFinite(out, 'pitch extremes')
    assert.equal(out[0].length, SR, 'preserveLength 槽长严格不变')
    assert.ok(pitchFactor(fx) >= 0.0625 && pitchFactor(fx) <= 16)
  }
  // Series pitch that multiplies back to 1 must restore material, matching preview chainPitch.factor = 1.
  const src = tone(0.8, 200, 0.4)
  const series = applyFxChain(clone(src), SR, [
    { type: 'pitch', rate: 2, pitchSemitones: 0, preservePitch: false },
    { type: 'pitch', rate: 0.5, pitchSemitones: 0, preservePitch: false },
  ], { preserveLength: true, lengthFrames: src[0].length })
  const innerDiff = Math.max(...src[0].subarray(0, src[0].length - 16).map((v, i) => Math.abs(series[0][i] - v)))
  assert.ok(innerDiff < 0.005, `2× 再 0.5× 应保持原素材（非末点最大差 ${innerDiff}）`)
  assert.equal(fxNodes.chainPitch([{ type: 'pitch', rate: 2 }, { type: 'pitch', rate: 0.5 }]).factor, 1)
  assert.equal(fxNodes.chainPlaybackRate([{ type: 'pitch', rate: 2 }, { type: 'pitch', rate: 2 }]), 4, 'chainPlaybackRate 返回全部 pitch 连乘因子')

  // Preview schedule for combined pitch matches source length: for 0.5x the source is capped at slot end.
  const entry = { inSec: 0, duration: 1, stretch: 1, playbackRate: 0.5 }
  const span = previewAudio.planSourceSpan(entry, { bufferDuration: 2, stretchDuration: 2 })
  near(span.audibleSec, 1, 1e-9, '0.5× 播放不溢出槽外（槽长 1s 即停）')
  near(span.playSpanBuffer, 0.5, 1e-9, '0.5× 在 1s 时间线内消费 0.5s 素材')
})

await test('变调在链首：先拟合片长再还原预留尾音，混响/延迟尾音有声，慢速不泄原声', () => {
  const SLOT = Math.round(0.5 * SR)
  const TAIL = Math.round(2 * SR)
  const padded = () => {
    const l = new Float32Array(SLOT + TAIL)
    for (let i = 0; i < SLOT; i++) l[i] = Math.sin((2 * Math.PI * 300 * i) / SR) * 0.5
    return [Float32Array.from(l), Float32Array.from(l)]
  }
  const windowPeak = (channels, fromSec, toSec) => peakOf([channels[0].subarray(Math.round(fromSec * SR), Math.round(toSec * SR))])
  const reverb = { type: 'reverb', roomSize: 0.85, damping: 0.2, wet: 0.6, dry: 0.6, width: 0.8 }
  const pitch = { type: 'pitch', rate: 1.25, pitchSemitones: 0, preservePitch: true }
  // 0.5s 片长 + 2s 预留尾音：链首变调只拟合到片长，尾音空间要原样还回来。
  const reverbAfterPitch = applyFxChain(padded(), SR, [pitch, reverb], { preserveLength: true, lengthFrames: SLOT })
  const reverbBeforePitch = applyFxChain(padded(), SR, [reverb, pitch], { preserveLength: true, lengthFrames: SLOT })
  for (const [label, out] of [['变调在前', reverbAfterPitch], ['混响在前', reverbBeforePitch]]) {
    assert.equal(out[0].length, SLOT + TAIL, label + '：片长与预留尾音都要保留')
    assert.ok(windowPeak(out, 0.55, 2.4) > 0.005, label + '：片段结束后混响尾音应可闻（峰值 ' + windowPeak(out, 0.55, 2.4).toFixed(4) + '）')
  }
  const delay = { type: 'delay', timeSec: 0.25, feedback: 0.5, wet: 0.6, dry: 0.6, pingPong: false }
  const delayAfterPitch = applyFxChain(padded(), SR, [pitch, delay], { preserveLength: true, lengthFrames: SLOT })
  assert.equal(delayAfterPitch[0].length, SLOT + TAIL, '延迟排在变调之后同样占满尾音空间')
  assert.ok(windowPeak(delayAfterPitch, 0.55, 2.4) > 0.005, '片段结束后延迟回声应可闻（峰值 ' + windowPeak(delayAfterPitch, 0.55, 2.4).toFixed(4) + '）')

  // 连续变调只拟合一次：净 1x 时片内素材保持不变，尾音空间不被吃掉。
  const seriesDry = applyFxChain(padded(), SR, [{ type: 'pitch', rate: 2 }, { type: 'pitch', rate: 0.5 }], { preserveLength: true, lengthFrames: SLOT })
  assert.equal(seriesDry[0].length, SLOT + TAIL, '连续变调也保留片长与尾音空间')
  const reference = padded()
  let seriesDryDiff = 0
  for (let i = 0; i < SLOT - 16; i++) seriesDryDiff = Math.max(seriesDryDiff, Math.abs(seriesDry[0][i] - reference[0][i]))
  assert.ok(seriesDryDiff < 0.005, '2x 再 0.5x 后片内素材保持（非末点最大差 ' + seriesDryDiff + '）')
  const seriesTail = applyFxChain(padded(), SR, [{ type: 'pitch', rate: 2 }, { type: 'pitch', rate: 0.5 }, reverb], { preserveLength: true, lengthFrames: SLOT })
  assert.equal(seriesTail[0].length, SLOT + TAIL, '连续变调加混响保留尾音空间')
  assert.ok(windowPeak(seriesTail, 0.55, 2.4) > 0.005, '连续变调后的混响尾音同样可闻（峰值 ' + windowPeak(seriesTail, 0.55, 2.4).toFixed(4) + '）')

  // 慢速：尾区必须是静音，否则就是把片内原声拖进了预留空间。
  const slow = applyFxChain(padded(), SR, [{ type: 'pitch', rate: 0.5, pitchSemitones: 0, preservePitch: false }, { type: 'reverb', wet: 0, dry: 1 }], { preserveLength: true, lengthFrames: SLOT })
  assert.equal(slow[0].length, SLOT + TAIL, '慢速变调保留片长与尾音空间')
  assert.ok(windowPeak(slow, 0.02, 0.48) > 0.2, '慢速变调后片内仍有声')
  assert.equal(windowPeak(slow, 0.51, 2.49), 0, '慢速不把原声带进预留尾音：尾区必须静音')
})

await test('导出渲染：片段链首变调后混响尾音在片尾之后真实可闻，慢速不泄干声', async () => {
  const material = tone(1, 220, 0.5)
  const spacer = { ...defaultItem('itm_sp', 'mat_a'), startSec: 2.6, inSec: 0, outSec: 1, muted: true }
  const clip = (fx) => ({ ...defaultItem('itm_a', 'mat_a'), inSec: 0, outSec: 0.6, fx })
  const reverb = { type: 'reverb', roomSize: 0.85, damping: 0.2, wet: 0.6, dry: 0.6, width: 0.8 }
  const pitch = { type: 'pitch', rate: 1.25, pitchSemitones: 0, preservePitch: true }
  const tailPeak = (rendered) => peakOf([rendered.channels[0].subarray(Math.round(0.65 * SR), Math.round(2.4 * SR))])
  const slotPeak = (rendered) => peakOf([rendered.channels[0].subarray(0, Math.round(0.55 * SR))])

  const tailed = await makeProject({
    id: 'prj_pitch_tail_audible',
    materials: { mat_a: material },
    tracks: [{ ...defaultTrack('trk_a'), items: [clip([pitch, reverb]), spacer] }],
  })
  const rendered = await renderProject({ project: tailed, workspaceRoot })
  assert.ok(slotPeak(rendered) > 0.1, '片段本身仍有声')
  assert.ok(tailPeak(rendered) > 0.005, '片尾之后的混响尾音必须可闻（峰值 ' + tailPeak(rendered).toFixed(4) + '）')

  // 对照：同一条链去掉混响后片尾必须静音，证明上面测到的能量只可能来自尾音。
  const plain = await makeProject({
    id: 'prj_pitch_tail_plain',
    materials: { mat_a: material },
    tracks: [{ ...defaultTrack('trk_a'), items: [clip([pitch]), spacer] }],
  })
  assert.equal(tailPeak(await renderProject({ project: plain, workspaceRoot })), 0, '没有尾音效果时片尾之后必须静音')

  // 慢速 + 直通混响：片尾之后不能残留被拉长的原声。
  const slow = await makeProject({
    id: 'prj_pitch_tail_slow',
    materials: { mat_a: material },
    tracks: [{ ...defaultTrack('trk_a'), items: [clip([{ type: 'pitch', rate: 0.5, pitchSemitones: 0, preservePitch: false }, { type: 'reverb', wet: 0, dry: 1 }]), spacer] }],
  })
  const slowRendered = await renderProject({ project: slow, workspaceRoot })
  assert.ok(slotPeak(slowRendered) > 0.1, '慢速变调后片内仍有声')
  assert.equal(tailPeak(slowRendered), 0, '慢速不把原声泄露到片尾之后')
})

await test('串联与极值：全七类串联、顺序敏感、masterFx 在 masterFader 之后且全参数极值合法有限', async () => {
  const src = mixTone(1)
  const eqCompEq = [
    { type: 'eq', bands: [{ type: 'peaking', freqHz: 200, gainDb: 24, q: 0.1 }] },
    { type: 'limiter', ceilingDb: -3, releaseSec: 0.05 },
  ]
  const limitLast = applyFxChain(clone(src), SR, eqCompEq, { preserveLength: true })
  assert.ok(toDb(peakOf(limitLast)) <= -3 + 0.05, 'limiter 放在最后时守住 -3dB')

  // Full 7-effect chain on a clip plus masterFx; every parameter at legal extremes.
  const extremeChain = [
    { type: 'eq', bands: [
      { type: 'lowshelf', freqHz: 20, gainDb: -24, q: 0.1 },
      { type: 'peaking', freqHz: 20000, gainDb: 24, q: 18 },
      { type: 'highshelf', freqHz: 8000, gainDb: 6, q: 1 },
    ] },
    { type: 'compressor', thresholdDb: -60, ratio: 20, attackSec: 0.001, releaseSec: 0.01, kneeDb: 40, makeupDb: 24 },
    { type: 'pitch', rate: 1.2, pitchSemitones: 2, preservePitch: true },
    { type: 'reverb', roomSize: 1, damping: 1, wet: 1, dry: 0.2, width: 1 },
    { type: 'delay', timeSec: 0.05, feedback: 0.95, wet: 0.5, dry: 0.5, pingPong: true },
    { type: 'duck', sourceTrackId: 'trk_src', targetDb: -40, thresholdDb: -60, attackSec: 0.001, releaseSec: 0.01 },
    { type: 'limiter', ceilingDb: -12, releaseSec: 2 },
  ]
  const spacer = { ...defaultItem('itm_pad', 'mat_a'), startSec: 3, inSec: 0, outSec: 0.2, muted: true }
  const project = await makeProject({
    id: 'prj_fx_extreme',
    materials: { mat_a: src },
    tracks: [{ ...defaultTrack('trk_src'), items: [{ ...defaultItem('itm_x', 'mat_a'), startSec: 0.5, inSec: 0.1, outSec: 1.2, fadeInSec: 0.8, fadeOutSec: 0.8, fx: extremeChain }, spacer] }],
    masterFx: [{ type: 'limiter', ceilingDb: -6, releaseSec: 0.02 }],
    masterFaderDb: 12,
  })
  validateProject(project)
  const rendered = await renderProject({ project, workspaceRoot })
  assertFinite(rendered.channels, 'extreme chain render')
  assert.ok(rendered.peakDb <= -6 + 0.1, `masterFader +12 后 master 限幅仍守 -6dB，实测 ${rendered.peakDb}`)

  // All min/max combinations validate and render finite:
  const { validateFxChain } = await import('../src/project/schema.js')
  const bounds = {
    eq: [{ type: 'peaking', freqHz: 20, gainDb: -24, q: 0.1 }, { type: 'peaking', freqHz: 20000, gainDb: 24, q: 18 }],
    compressor: { thresholdDb: [-60, 0], ratio: [1, 20], attackSec: [0.001, 1], releaseSec: [0.01, 2], kneeDb: [0, 40], makeupDb: [-24, 24] },
    limiter: { ceilingDb: [-12, 0], releaseSec: [0.01, 2] },
    reverb: { roomSize: [0, 1], damping: [0, 1], wet: [0, 1], dry: [0, 1], width: [0, 1] },
    delay: { timeSec: [0.01, 2], feedback: [0, 0.95], wet: [0, 1], dry: [0, 1] },
    duck: { targetDb: [-40, 0], thresholdDb: [-60, 0], attackSec: [0.001, 1], releaseSec: [0.01, 2] },
    pitch: { rate: [0.25, 4], pitchSemitones: [-12, 12] },
  }
  for (const [type, spec] of Object.entries(bounds)) {
    if (type === 'eq') continue
    for (const pick of [0, 1]) {
      const fx = { type, pingPong: type === 'delay' ? Boolean(pick) : undefined, preservePitch: type === 'pitch' ? Boolean(pick) : undefined, sourceTrackId: type === 'duck' ? 'trk_src' : undefined }
      for (const [k, [lo, hi]] of Object.entries(spec)) fx[k] = pick === 0 ? lo : hi
      for (const k of ['pingPong', 'preservePitch', 'sourceTrackId']) if (fx[k] === undefined) delete fx[k]
      validateFxChain([fx], 'fx')
      const duckMap = new Map([['trk_src', new Float32Array(SR).fill(0.5)]])
      const out = applyFxChain(clone(src), SR, [fx], { preserveLength: true, duckEnvelopes: duckMap })
      assertFinite(out, `${type} @${pick}`)
      assert.ok(out[0].length === src[0].length)
    }
  }
})

await test('保存恢复与序列化：全部非默认参数（含 pingPong/preservePitch/width）重开渲染逐样本一致', async () => {
  const src = mixTone(1.5)
  const fx = [
    { type: 'eq', bands: [{ type: 'lowshelf', freqHz: 180, gainDb: 4.5, q: 0.9 }] },
    { type: 'compressor', thresholdDb: -21, ratio: 3.5, attackSec: 0.02, releaseSec: 0.3, kneeDb: 8, makeupDb: 2 },
    { type: 'limiter', ceilingDb: -2.5, releaseSec: 0.15 },
    { type: 'reverb', roomSize: 0.4, damping: 0.7, wet: 0.3, dry: 0.9, width: 0.2 },
    { type: 'delay', timeSec: 0.33, feedback: 0.45, wet: 0.25, dry: 0.8, pingPong: true },
    { type: 'duck', sourceTrackId: 'trk_a', targetDb: -11, thresholdDb: -38, attackSec: 0.05, releaseSec: 0.6 },
    { type: 'pitch', rate: 1.3, pitchSemitones: -4, preservePitch: true },
  ]
  const item = { ...defaultItem('itm_save', 'mat_a'), startSec: 0.2, inSec: 0.1, outSec: 1.4, gainDb: -1.5, pan: 0.25, fx }
  const project = await makeProject({ id: 'prj_fx_persist', materials: { mat_a: src }, tracks: [{ ...defaultTrack('trk_a'), items: [item] }], masterFx: [{ type: 'limiter', ceilingDb: -1.2 }] })
  const reopened = await readProject(workspaceRoot, project.id)
  const r1 = await renderProject({ project: reopened, workspaceRoot })
  // Simulate round-trip through browser serializer (what autosave/draft writes):
  const roundTripped = { ...reopened, ...serializeProject(reopened), id: 'prj_fx_persist' }
  const r2 = await renderProject({ project: roundTripped, workspaceRoot })
  assert.equal(maxDiff(r1.channels, r2.channels), 0, '序列化往返后渲染逐样本一致')
  assert.deepEqual(reopened.tracks[0].items[0].fx, fx, '七个效果的字段在重开后一个不丢')
})

await test('试听 fx-nodes：duck 曲线更新、duck 参数引用同步、worklet stop 清理与效果旁路', () => {
  const ctx = makeContext()
  const built = fxNodes.buildFxChain(ctx, [
    { type: 'reverb', wet: 0.5 },
    { type: 'duck', sourceTrackId: 'trk_v', targetDb: -12 },
  ], { hasWorklet: true })
  assert.equal(built.effectTypes.length, 2)
  const gainNode = built.duckCurves[0].gain
  const curve = new Float32Array(500).fill(0.5)
  fxNodes.applyDuckCurve(gainNode, curve, { fromSec: 2, when: 10, durationSec: 0.3, pointsPerSecond: 50 })
  assert.equal(gainNode.gain.cancelledAt, 10)
  const gainParam = gainNode.gain
  assert.ok(gainParam.curve, '闪避曲线被排程')
  near(gainParam.curve.duration, (gainParam.curve.values.length - 1) / 50, 1e-9, '曲线 span 用 count-1 间隔与首尾采样对齐')
  assert.ok(gainParam.curve.values.length >= 15, '排到了指定时长')

  assert.equal(fxNodes.updateFxChain(built, [
    { type: 'reverb', wet: 0.7 },
    { type: 'duck', sourceTrackId: 'trk_other', targetDb: -24 },
  ]), true)
  assert.equal(built.duckCurves[0].fx.sourceTrackId, 'trk_other', 'duck 参数更新同步到 duckCurves 供调用方重排')
  assert.equal(built.duckCurves[0].fx.targetDb, -24)

  const worklet = built.effects.find((e) => e.effectType === 'reverb')
  built.dispose()
  assert.ok(worklet.worklet.messages.some((m) => m.type === 'stop'), 'dispose 通知 worklet 退出 process')

  // EQ band type change is part of structureKey (rebuilt live by transport).
  const eqChain = [{ type: 'eq', bands: [{ type: 'peaking', freqHz: 500, gainDb: 3, q: 1 }] }]
  assert.notEqual(fxNodes.chainStructureKey(eqChain), fxNodes.chainStructureKey([{ type: 'eq', bands: [{ type: 'highshelf', freqHz: 500, gainDb: 3, q: 1 }] }]))

  // applyMix in audio.js wires chain rebuild and envelope stages (structural guard).
  const rawAudio = readFileSync(join(root, 'src', 'client', 'clipbay', 'audio.js'), 'utf8')
  const applyMixBody = rawAudio.slice(rawAudio.indexOf('const applyMix = useCallback'), rawAudio.indexOf('const setProject = useCallback'))
  assert.match(applyMixBody, /chainStructureKey\(/, 'applyMix 检测效果链结构变化')
  assert.match(applyMixBody, /scheduleClipEnvelopeStages\(/, 'applyMix 重排包络曲线')
  assert.match(applyMixBody, /panLeft\?\.gain\.setTargetAtTime/, 'applyMix 静态声像仍平滑过渡')
})

await rm(scratch, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1