/**
 * 变速变调 (pitch effect): preview, export, resume and save/reopen agree.
 *
 * The acceptance rule this file pins down (耳朵产品方案 §片段效果):
 *
 *   验证变速时用有明确起点的固定音高素材，测慢速、原速、快速，比较预听、暂停续播、
 *   保存重开和导出后的音高、长度、起止位置。不能让变化扩散到相邻素材。
 *
 * So the material is a fixed 440 Hz tone that sits *inside* the file with silence
 * on both sides: a pitch error moves the measured frequency, a length error moves
 * where the tone stops, and a position error moves where it starts. Every number
 * is measured from the rendered samples, then compared with what the preview
 * schedules for the same clip — the two engines are never compared to themselves.
 *
 * 保持音高 gets its own case because it is the one kind of speed change that used
 * to be export-only: the preview set `playbackRate` and therefore an octave up.
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyPitch, pitchFactor, stretchChannels } from '../src/audio/fx.js'
import { encodeWav } from '../src/audio/wav.js'
import { renderProject } from '../src/project/render.js'
import { readProject, saveProject, writeMaterialIndex } from '../src/project/store.js'
import { materialsDir, projectDir } from '../src/project/paths.js'
import { emptyProject, defaultTrack, defaultItem } from '../src/project/schema.js'
import { serializeProject } from '../src/client/clipbay/serialize.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const scratch = join(root, '.anyaudio', 'test-tmp-pitch')
const workspaceRoot = join(scratch, 'workspace')
const SAMPLE_RATE = 48000
const CLIP_START = 1
const IN_SEC = 0.25
const OUT_SEC = 0.75
const TONE_FREQUENCY = 440
const TONE_FROM = 0.3
const TONE_TO = 0.7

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

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function near(actual, expected, tolerance, label) {
  if (!(Math.abs(actual - expected) <= tolerance)) {
    throw new Error(`${label}: expected ${expected} ± ${tolerance}, got ${actual}`)
  }
}

/** -100 dB in the window means "no sound here", whatever the float noise is. */
function energy(samples, fromSec, toSec) {
  const from = Math.max(0, Math.round(fromSec * SAMPLE_RATE))
  const to = Math.min(samples.length, Math.round(toSec * SAMPLE_RATE))
  let sum = 0
  for (let index = from; index < to; index++) sum += samples[index] * samples[index]
  return Math.sqrt(sum / Math.max(1, to - from))
}

/** Goertzel power of one frequency in one window — the pitch, not the level. */
function powerAt(samples, fromSec, toSec, frequency) {
  const from = Math.max(0, Math.round(fromSec * SAMPLE_RATE))
  const to = Math.min(samples.length, Math.round(toSec * SAMPLE_RATE))
  const count = to - from
  const coefficient = 2 * Math.cos((2 * Math.PI * frequency) / SAMPLE_RATE)
  let s1 = 0
  let s2 = 0
  for (let index = 0; index < count; index++) {
    const s0 = samples[from + index] + coefficient * s1 - s2
    s2 = s1
    s1 = s0
  }
  return (s1 * s1 + s2 * s2 - coefficient * s1 * s2) / (count * count)
}

/** The frequency among the candidates that the window actually holds. */
function dominant(samples, fromSec, toSec, candidates = [220, 330, 440, 660, 880, 1320, 1760]) {
  let best = null
  for (const frequency of candidates) {
    const power = powerAt(samples, fromSec, toSec, frequency)
    if (!best || power > best.power) best = { frequency, power }
  }
  return best
}

/** Where the tone is audible, at 5 ms resolution and a −40 dB floor. */
function audibleSpan(samples, fromSec, toSec, threshold = 0.005) {
  const window = Math.round(0.005 * SAMPLE_RATE)
  let first = null
  let last = null
  for (let at = fromSec; at < toSec; at += 0.005) {
    if (energy(samples, at, at + 0.005) > threshold) {
      if (first === null) first = at
      last = at + 0.005
    }
  }
  return { first, last }
}

/**
 * A fixed 440 Hz tone with silence on both sides of it, so the onset and the end
 * are facts the material has and a speed change must move by a known amount.
 */
function markedTone(seconds = 1) {
  const frames = Math.round(seconds * SAMPLE_RATE)
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  for (let index = Math.round(TONE_FROM * SAMPLE_RATE); index < Math.round(TONE_TO * SAMPLE_RATE); index++) {
    const value = Math.sin((2 * Math.PI * TONE_FREQUENCY * index) / SAMPLE_RATE) * 0.5
    left[index] = value
    right[index] = value
  }
  return [left, right]
}

async function makeProject({ id, fx = [], startSec = CLIP_START, inSec = IN_SEC, outSec = OUT_SEC }) {
  const project = emptyProject({ id, name: id, sampleRate: SAMPLE_RATE })
  project.tracks = [{
    ...defaultTrack('trk_a', 'A'),
    items: [{ ...defaultItem('itm_a', 'mat_tone'), startSec, inSec, outSec, fx }],
  }]
  const dir = projectDir(workspaceRoot, id)
  await mkdir(materialsDir(workspaceRoot, id), { recursive: true })
  await writeFile(join(materialsDir(workspaceRoot, id), 'mat_tone.wav'), encodeWav({
    sampleRate: SAMPLE_RATE, channels: markedTone(), bitDepth: 16,
  }))
  await writeMaterialIndex(workspaceRoot, id, {
    materials: [{
      id: 'mat_tone',
      file: 'materials/mat_tone.wav',
      durationSec: 1,
      sampleRate: SAMPLE_RATE,
      channels: 2,
      kind: 'imported',
      bytes: 1,
      source: { kind: 'imported', originalName: 'tone.wav', originalFormat: 'wav', importedAt: '2026-12-14T00:00:00Z' },
    }],
  })
  await saveProject(workspaceRoot, project, { by: 'user', note: '' })
  return readProject(workspaceRoot, id)
}

// ---------------------------------------------------------------------------
// The preview numbers, loaded exactly the way the playback tests load them
// ---------------------------------------------------------------------------

const fxSource = await readFile(join(root, 'src', 'audio', 'fx.js'), 'utf8')
const fxNodesSource = (await readFile(join(root, 'src', 'client', 'clipbay', 'fx-nodes.js'), 'utf8'))
  .replace(/^import .*$/gm, '')
const mixParamsSource = await readFile(join(root, 'src', 'client', 'clipbay', 'mix-params.js'), 'utf8')
const audioSource = (await readFile(join(root, 'src', 'client', 'clipbay', 'audio.js'), 'utf8'))
  .replace(/^import .*$/gm, '')
  .replace(/export function usePlayback[\s\S]*$/m, '')
const { scheduleClips } = await import(
  `data:text/javascript;base64,${Buffer.from(`const API = '/api/dsh-any-audio'\n${fxSource}\n${fxNodesSource}\n${mixParamsSource}\n${audioSource}`, 'utf8').toString('base64')}`
)

const SPEEDS = [
  { label: '保速升八度', fx: [{ type:'pitch', pitchSemitones:12, preserveTempo:true }], factor:1, playbackRate:2 },
  { label: '保速降八度', fx: [{ type:'pitch', pitchSemitones:-12, preserveTempo:true }], factor:1, playbackRate:0.5 },
  { label: '原速', fx: [], factor: 1, playbackRate: 1 },
  { label: '快速 2×', fx: [{ type: 'pitch', rate: 2, pitchSemitones: 0, preservePitch: false }], factor: 2, playbackRate: 2 },
  { label: '慢速 0.5×', fx: [{ type: 'pitch', rate: 0.5, pitchSemitones: 0, preservePitch: false }], factor: 0.5, playbackRate: 0.5 },
  { label: '升八度 (+12 半音)', fx: [{ type: 'pitch', rate: 1, pitchSemitones: 12, preservePitch: false }], factor: 2, playbackRate: 2 },
  { label: '保持音高 +12 半音', fx: [{ type: 'pitch', rate: 1, pitchSemitones: 12, preservePitch: true }], factor: 2, playbackRate: 1 },
  { label: '保持音高 2×', fx: [{ type: 'pitch', rate: 2, pitchSemitones: 0, preservePitch: true }], factor: 2, playbackRate: 1 },
  {
    label: '叠加 1.5× 与保持音高 2×',
    fx: [{ type: 'pitch', rate: 1.5, preservePitch: false }, { type: 'pitch', rate: 2, preservePitch: true }],
    factor: 3,
    playbackRate: 1.5,
  },
]

// The material's tone starts 0.05 s into the clip's source range and lasts 0.4 s.
const TONE_SOURCE_START = TONE_FROM - IN_SEC
const TONE_SOURCE_END = TONE_TO - IN_SEC

await test('导出：慢速、原速、快速各自的音高、长度和起止位置都是算出来的', async () => {
  for (const [index, speed] of SPEEDS.entries()) {
    const project = await makeProject({ id: `prj_pitch_export_${index}`, fx: speed.fx })
    const rendered = await renderProject({ project, workspaceRoot })
    const channel = rendered.channels[0]
    const expectedFactor = speed.fx.reduce((product, fx) => product * pitchFactor(fx), 1)
    near(expectedFactor, speed.factor, 1e-9, `${speed.label} 的速率因子`)

    // 音高：只有不保持音高的那部分倍速会把音高带走，保持音高的部分只改长度。
    const expectedFrequency = TONE_FREQUENCY * speed.playbackRate
    const toneFrom = CLIP_START + TONE_SOURCE_START / speed.factor
    const toneTo = Math.min(CLIP_START + (OUT_SEC - IN_SEC), CLIP_START + TONE_SOURCE_END / speed.factor)
    const measured = dominant(channel, toneFrom + 0.03, toneTo - 0.03)
    near(measured.frequency, expectedFrequency, 1e-9, `${speed.label} 的音高（测得 ${measured.frequency} Hz）`)

    // 起止位置：素材里的静音两侧把起止点变成可测量的事实。
    const span = audibleSpan(channel, CLIP_START - 0.05, CLIP_START + (OUT_SEC - IN_SEC) + 0.05)
    near(span.first, toneFrom, 0.025, `${speed.label} 的起点`)
    near(span.last, toneTo, 0.04, `${speed.label} 的终点`)

    // 不扩散：片段槽之外必须完全安静。
    const afterSlot = energy(channel, CLIP_START + (OUT_SEC - IN_SEC) + 0.02, CLIP_START + (OUT_SEC - IN_SEC) + 0.2)
    assert(afterSlot < 0.001, `${speed.label} 的变速不能溢出到片段之外（槽后 ${afterSlot.toExponential(2)}）`)
    assert(energy(channel, 0, CLIP_START - 0.02) < 0.001, `${speed.label} 的变速不能溢到片段之前`)
  }
})

await test('导出：慢速在片段槽末尾截断，快速先结束再留静音——两种都不溢出', async () => {
  const faster = await makeProject({ id: 'prj_pitch_fast_tail', fx: [{ type: 'pitch', rate: 2 }] })
  const fast = await renderProject({ project: faster, workspaceRoot })
  const slotEnd = CLIP_START + (OUT_SEC - IN_SEC)
  // 2×: the tone ends inside the slot, then silence fills the rest of it.
  assert(energy(fast.channels[0], CLIP_START + 0.27, slotEnd - 0.02) < 0.001, '2× 之后槽内应只剩静音')
  near(fast.durationSec, slotEnd, 1e-6, '2× 不改变工程长度')

  const slower = await makeProject({ id: 'prj_pitch_slow_tail', fx: [{ type: 'pitch', rate: 0.5 }] })
  const slow = await renderProject({ project: slower, workspaceRoot })
  // 0.5×: the tone would run past the slot, so the slot edge is where it stops.
  assert(energy(slow.channels[0], slotEnd - 0.03, slotEnd) > 0.2, '0.5× 的声音应该一直响到槽末尾')
  assert(energy(slow.channels[0], slotEnd + 0.02, slotEnd + 0.2) < 0.001, '0.5× 也不能溢出')
})

await test('保持音高：长度按倍速缩短，音高不动（不是只在导出里成立）', async () => {
  const channels = markedTone()
  const stretched = stretchChannels(channels, 2)
  near(stretched[0].length / SAMPLE_RATE, 0.5, 1e-6, '保持音高的伸缩把长度减半')
  const measured = dominant(stretched[0], 0.16, 0.18, [220, 440, 880])
  assert(measured.frequency === TONE_FREQUENCY, `伸缩后的音高应仍是 ${TONE_FREQUENCY} Hz，测得 ${measured.frequency}`)

  const resampled = applyPitch(channels.map((c) => c.slice()), SAMPLE_RATE, { type: 'pitch', rate: 2 })
  near(resampled[0].length / SAMPLE_RATE, 0.5, 1e-6, '变速把长度减半')
  const shifted = dominant(resampled[0], 0.16, 0.18, [220, 440, 880])
  assert(shifted.frequency === 880, `不保持音高时应升到 880 Hz，测得 ${shifted.frequency}`)
})

await test('预听与导出：同一片段排出来的起止和长度与导出测量的结果一致', async () => {
  for (const [index, speed] of SPEEDS.entries()) {
    const project = await makeProject({ id: `prj_pitch_preview_${index}`, fx: speed.fx })
    const entry = scheduleClips(project, 0)[0]
    near(entry.speed, speed.factor, 1e-9, `${speed.label} 的排程速率`)
    near(entry.inSec, IN_SEC, 1e-9, `${speed.label} 的素材入点`)

    // The preview plays `sourceDuration` material seconds through `speed`, i.e.
    // this long on the timeline; the tone inside it lands at a computable place.
    const audibleSec = entry.sourceDuration / entry.speed
    // 0.5× asks for twice the slot; the transport stops it at the slot edge, which
    // the "两种都不溢出" case above measures on the export side.
    near(audibleSec, (OUT_SEC - IN_SEC) / speed.factor, 1e-6, `${speed.label} 的可听长度`)

    const rendered = await renderProject({ project, workspaceRoot })
    const span = audibleSpan(rendered.channels[0], CLIP_START - 0.05, CLIP_START + (OUT_SEC - IN_SEC) + 0.05)
    const previewToneStart = CLIP_START + (TONE_SOURCE_START) / speed.factor
    near(span.first, previewToneStart, 0.025, `${speed.label} 的预听起点与导出一致`)
  }
})

await test('暂停续播：从片段中间按下播放，素材位置按倍速换算，不会重听一遍', async () => {
  const project = await makeProject({ id: 'prj_pitch_resume', fx: [{ type: 'pitch', rate: 2 }] })
  const resumeAt = CLIP_START + 0.1
  const [entry] = scheduleClips(project, resumeAt)
  assert(entry, '从片段中间应当还能排出这一个片段')
  near(entry.when, 0, 1e-9, '续播时片段立刻开始')
  // 0.1 s of a 2× clip is 0.2 s of material: the source position must move that
  // far, or the person hears again what they already heard.
  near(entry.inSec, IN_SEC + 0.2, 1e-9, '续播的素材入点按倍速前进')
  near(entry.sourceDuration, (OUT_SEC - IN_SEC) - 0.2, 1e-9, '续播剩余的可听长度')
  near(entry.fadeInSec, Math.max(0, 0 - 0.2), 1e-9, '续播不重新播放已经过去的淡入')

  // Past the material's end the slot is only silence — nothing to schedule.
  const silentAt = CLIP_START + (OUT_SEC - IN_SEC) * 0.75
  assert(scheduleClips(project, silentAt).length === 0, '2× 片段的槽尾是静音，不该再排声音')

  const slow = await makeProject({ id: 'prj_pitch_resume_slow', fx: [{ type: 'pitch', rate: 0.5 }] })
  const [slowEntry] = scheduleClips(slow, CLIP_START + 0.1)
  near(slowEntry.inSec, IN_SEC + 0.05, 1e-9, '慢速续播的素材入点按倍速前进')
  near(slowEntry.sourceDuration, (OUT_SEC - IN_SEC) - 0.05, 1e-9, '慢速续播的剩余长度')
})

await test('淡入淡出跟着素材走：变速后淡出落在声音结束处，而不是空槽末尾', async () => {
  const project = await makeProject({
    id: 'prj_pitch_fade',
    fx: [{ type: 'pitch', rate: 2 }],
  })
  project.tracks[0].items[0].fadeInSec = 0.05
  project.tracks[0].items[0].fadeOutSec = 0.05
  await saveProject(workspaceRoot, project, { by: 'user', note: '' })
  const rendered = await renderProject({ project, workspaceRoot })
  const channel = rendered.channels[0]
  const contentEnd = CLIP_START + (OUT_SEC - IN_SEC) / 2
  // The renderer fades the material before the speed change, so the fade-out is
  // `0.05 / 2` long and finishes with the content: the last audible window is
  // already well below full level, and the slot after it is silent.
  const atEnd = energy(channel, contentEnd - 0.02, contentEnd)
  const beforeFade = energy(channel, CLIP_START + 0.15, CLIP_START + 0.2)
  assert(atEnd < beforeFade * 0.6, `淡出末尾应低于满电平（${atEnd.toFixed(4)} vs ${beforeFade.toFixed(4)}）`)
})

await test('保速移调：上下两个半音，试听与导出同调、时长不变，保存后可恢复', async () => {
  for (const n of [-2,2]) {
    const fx = [{type:'pitch',pitchSemitones:n,preserveTempo:true}]
    const project = await makeProject({id:'prj_fixed_'+(n+2),fx})
    const entry = scheduleClips(project,0)[0]
    const ratio = 2 ** (n/12)
    near(entry.playbackRate,ratio,1e-9,'播放倍率')
    near(entry.stretch,1/ratio,1e-9,'反向补偿')
    near(entry.speed,1,1e-9,'时间轴速度')
    assert(serializeProject(project).tracks[0].items[0].fx[0].preserveTempo,'保速设置应保存')
    const result = await renderProject({project,workspaceRoot})
    const candidates = Array.from({length:161},(_,i)=>360+i)
    const measured = dominant(result.channels[0],CLIP_START+0.1,CLIP_START+0.4,candidates)
    near(measured.frequency,440*ratio,1.5,'实际音高')
  }
})

await test('保存重开：三个变速变调字段原样回来，并进序列化白名单', async () => {
  const fx = [{ type: 'pitch', rate: 1.75, pitchSemitones: -3, preservePitch: true }]
  const project = await makeProject({ id: 'prj_pitch_save', fx })
  const serialized = serializeProject(project)
  assert(
    JSON.stringify(serialized.tracks[0].items[0].fx[0]) === JSON.stringify({ type: 'pitch', rate: 1.75, pitchSemitones: -3, preservePitch: true }),
    `序列化应保留三个字段，实际 ${JSON.stringify(serialized.tracks[0].items[0].fx[0])}`,
  )
  const reopened = await readProject(workspaceRoot, 'prj_pitch_save')
  const back = reopened.tracks[0].items[0].fx[0]
  assert(back.type === 'pitch' && back.rate === 1.75 && back.pitchSemitones === -3 && back.preservePitch === true,
    `重开后应一致，实际 ${JSON.stringify(back)}`)
})

await test('变速变调不改变片段在时间轴上的位置和长度', async () => {
  const project = await makeProject({ id: 'prj_pitch_slot', fx: [{ type: 'pitch', rate: 3 }] })
  const item = project.tracks[0].items[0]
  near(item.startSec, CLIP_START, 1e-9, '起点不变')
  near(item.outSec - item.inSec, OUT_SEC - IN_SEC, 1e-9, '槽长不变')
  const rendered = await renderProject({ project, workspaceRoot })
  near(rendered.durationSec, CLIP_START + (OUT_SEC - IN_SEC), 1e-6, '工程长度不变')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
await rm(scratch, { recursive: true, force: true })
