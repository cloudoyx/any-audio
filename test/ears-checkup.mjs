// Sound check-up: measurement accuracy, synthetic anomalies against a normal
// control, project-time handling for trims and offsets, the draft rule, range
// follow-ups with their invalidation, and version comparison.
//
// Every input is generated here, so the expected answer is known before the
// measurement runs. No model and no ears Python environment is involved.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWav, parseWav } from '../src/audio/wav.js'
import { measureChannels } from '../src/audio/loudness.js'
import {
  CHECKUP_VERSION, CheckupError, analyzeSignal, decodeSource, describeSource,
  fingerprintOf, runCheckup, readStoredCheckup, readWavWindow, selectProjectParts,
} from '../src/audio/ears-checkup.js'
import { createProject, saveProject, writeMaterialIndex, readProject } from '../src/project/store.js'
import { materialsDir, projectDir } from '../src/project/paths.js'
import { earsToolDefinition, setEarsJobRunner } from '../src/tools/ears.js'

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)))
let passed = 0
let failed = 0
async function step(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.stack ?? error}`)
  }
}

const workspaceRoot = await mkdtemp(join(tmpdir(), 'anyaudio-check-test-'))
const scratch = join(workspaceRoot, '_in')
await mkdir(scratch, { recursive: true })

function tone({ seconds = 2, sampleRate = 48000, amplitude = 0.1, freq = 440, rightFactor = 1 } = {}) {
  const frames = Math.round(seconds * sampleRate)
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    const value = amplitude * Math.sin((2 * Math.PI * freq * i) / sampleRate)
    left[i] = value
    right[i] = value * rightFactor
  }
  return { sampleRate, channels: [left, right] }
}

async function writeWav(name, wav) {
  const path = join(scratch, name)
  await writeFile(path, encodeWav({ sampleRate: wav.sampleRate, channels: wav.channels, bitDepth: 32 }))
  return path
}

const ffmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0
  ? { command: 'ffmpeg' }
  : null

async function measureFile(path, { range = null } = {}) {
  const described = await describeSource({ workspaceRoot, input: path, ffmpeg })
  const decoded = await decodeSource(described, { workspaceRoot, range, scratchDir: scratch, ffmpeg })
  const analysis = analyzeSignal(described, decoded)
  return { described, decoded, ...analysis }
}

await step('loudness is LUFS by BS.1770 and is reported apart from RMS', async () => {
  const wav = tone({ seconds: 3, amplitude: 0.1 })
  const measured = measureChannels(wav.channels, wav.sampleRate)
  // Analytic BS.1770 value for a 1 kHz sine of amplitude a in both channels at
  // 1 kHz, before K-weighting: -0.691 + 20*log10(a). K-weighting adds about
  // +0.5 dB at 1 kHz, so the tolerance covers the filter, not a wrong formula.
  const analytic = -0.691 + 20 * Math.log10(0.1)
  assert.ok(Math.abs(measured.integratedLufs - analytic) < 0.8, `LUFS ${measured.integratedLufs} vs analytic ${analytic.toFixed(2)}`)
  const perChannelRms = 20 * Math.log10(0.1 / Math.SQRT2)
  assert.ok(Math.abs(measured.channels[0].rmsDb - perChannelRms) < 0.1, 'per-channel RMS is measured separately')
  assert.notEqual(Math.round(measured.integratedLufs), Math.round(measured.channels[0].rmsDb), 'LUFS must not be a relabelled RMS')
})

await step('ffmpeg agrees with the integrated loudness within 0.3 LU', async () => {
  if (!ffmpeg) {
    console.log('     (skipped: no ffmpeg)')
    return
  }
  const wav = tone({ seconds: 5, amplitude: 0.2, freq: 997 })
  const path = await writeWav('agree.wav', wav)
  const ours = measureChannels(wav.channels, wav.sampleRate)
  const run = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', path, '-filter_complex', 'ebur128', '-f', 'null', '-'], {
    windowsHide: true,
    encoding: 'utf8',
  })
  const matches = [...(run.stderr ?? '').matchAll(/I:\s+(-?[\d.]+) LUFS/g)]
  assert.ok(matches.length > 0, 'ffmpeg printed an integrated loudness')
  const reference = Number(matches[matches.length - 1][1])
  assert.ok(Math.abs(ours.integratedLufs - reference) <= 0.3, `ours ${ours.integratedLufs} vs ffmpeg ${reference}`)
})

await step('a clean tone produces no findings', async () => {
  const path = await writeWav('normal.wav', tone({ seconds: 3, amplitude: 0.2 }))
  const result = await measureFile(path)
  assert.equal(result.findings.length, 0, `unexpected findings: ${result.findings.map((item) => item.kind).join(',')}`)
  assert.ok(result.metrics.integratedLufs < 0)
  assert.equal(result.metrics.clipRunTotal, 0)
})

await step('suspected clipping is reported with a time to re-listen', async () => {
  const wav = tone({ seconds: 2, amplitude: 1.4 })
  const path = await writeWav('clipped.wav', wav)
  const result = await measureFile(path)
  const clipping = result.findings.find((item) => item.kind === 'clipping')
  assert.ok(clipping, 'a clipped signal is reported')
  assert.ok(clipping.fact.includes('dB'), 'the fact carries the measured level')
  assert.ok(clipping.doubt, 'the interpretation is labelled as a doubt')
  assert.ok(clipping.replay && clipping.replay.fromSec < clipping.replay.toSec, 'it can be re-listened')
  assert.ok(Math.abs(result.metrics.truePeakDb) < 6, `true peak ${result.metrics.truePeakDb}`)
})

await step('silence is located, and the threshold is stated', async () => {
  const wav = tone({ seconds: 1, amplitude: 0.2 })
  const silent = new Float32Array(Math.round(1.5 * wav.sampleRate))
  const path = await writeWav('silence.wav', {
    sampleRate: wav.sampleRate,
    channels: [Float32Array.from([...wav.channels[0], ...silent]), Float32Array.from([...wav.channels[1], ...silent])],
  })
  const result = await measureFile(path)
  const finding = result.findings.find((item) => item.kind === 'silence')
  assert.ok(finding, 'a silent stretch is reported')
  assert.ok(result.metrics.silenceTotal >= 1)
  const longest = result.metrics.silence[0]
  assert.ok(longest.startSec >= 0.9 && longest.startSec <= 1.1, `silence starts at ${longest.startSec}`)
  assert.ok(longest.seconds >= 1.4, `silence lasts ${longest.seconds}`)
})

await step('an isolated spike is found inside silence', async () => {
  const sampleRate = 48000
  const frames = sampleRate * 3
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  for (let i = 0; i < Math.round(sampleRate * 0.5); i++) {
    left[i] = 0.2 * Math.sin((2 * Math.PI * 440 * i) / sampleRate)
    right[i] = left[i]
  }
  left[Math.round(sampleRate * 2)] = 0.9
  right[Math.round(sampleRate * 2)] = 0.9
  const path = await writeWav('spike.wav', { sampleRate, channels: [left, right] })
  const result = await measureFile(path)
  const spike = result.findings.find((item) => item.kind === 'transient')
  assert.ok(spike, 'the spike is reported')
  assert.ok(Math.abs(spike.atSec - 2) < 0.05, `spike at ${spike.atSec}s`)
})

await step('a channel imbalance is reported, and a one-sided signal is named', async () => {
  const path = await writeWav('imbalance.wav', tone({ seconds: 2, amplitude: 0.5, rightFactor: 0.1 }))
  const result = await measureFile(path)
  const finding = result.findings.find((item) => item.kind === 'channel')
  assert.ok(finding, 'the imbalance is reported')
  assert.ok(Math.abs(result.metrics.balance.balanceDb - 20) < 1, `balance ${result.metrics.balance.balanceDb}`)
  const oneSided = tone({ seconds: 2, amplitude: 0.5 })
  oneSided.channels[1] = new Float32Array(oneSided.channels[1].length)
  const oneSidedPath = await writeWav('one-sided.wav', oneSided)
  const oneSidedResult = await measureFile(oneSidedPath)
  assert.equal(oneSidedResult.metrics.balance.silentChannel, 'R')
})

await step('the requested range is what gets measured, with its own times', async () => {
  const sampleRate = 48000
  const frames = sampleRate * 4
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate
    const amplitude = t < 2 ? 0.01 : 0.5
    left[i] = amplitude * Math.sin((2 * Math.PI * 440 * i) / sampleRate)
    right[i] = left[i]
  }
  const path = await writeWav('two-levels.wav', { sampleRate, channels: [left, right] })
  const quiet = await measureFile(path, { range: { startSec: 0, endSec: 2 } })
  const loud = await measureFile(path, { range: { startSec: 2, endSec: 4 } })
  assert.equal(loud.metrics.fromSec, 2)
  assert.equal(loud.metrics.toSec, 4)
  assert.ok(loud.metrics.integratedLufs - quiet.metrics.integratedLufs > 25, 'the loud half is measured as louder')
  const whole = await measureFile(path)
  assert.ok(whole.metrics.toSec > 3.9)
})

// --- project side -----------------------------------------------------------

let projectCounter = 0
async function makeProject({ items, tracks = 1, sampleRate = 48000, sourceSeconds = 4 }) {
  projectCounter++
  const project = await createProject(workspaceRoot, { name: `体检工程${projectCounter}` })
  const sourcePath = join(scratch, `project-source-${projectCounter}.wav`)
  const tonal = tone({ seconds: sourceSeconds, amplitude: 0.25, sampleRate })
  await writeFile(sourcePath, encodeWav({ sampleRate, channels: tonal.channels, bitDepth: 32 }))
  const materialId = 'mat_a'
  await writeFile(join(materialsDir(workspaceRoot, project.id), `${materialId}.wav`), encodeWav({
    sampleRate, channels: tonal.channels, bitDepth: 32,
  }))
  await writeMaterialIndex(workspaceRoot, project.id, {
    materials: [{ id: materialId, file: `materials/${materialId}.wav`, durationSec: sourceSeconds, kind: 'music' }],
  })
  project.tracks = Array.from({ length: tracks }, (_, index) => ({
    id: index === 0 ? 'trk_main' : `trk_${index}`,
    name: index === 0 ? '主唱' : `轨${index}`,
    category: 'other',
    muted: false,
    solo: false,
    items: [],
  }))
  const copies = items ?? [{ id: 'itm_a', startSec: 1, inSec: 0.5, outSec: 1.5, gainDb: 0 }]
  project.tracks[0].items = copies.map((item) => ({
    id: item.id ?? 'itm_a',
    material: materialId,
    startSec: item.startSec ?? 0,
    inSec: item.inSec ?? 0,
    outSec: item.outSec ?? 1,
    gainDb: item.gainDb ?? 0,
    pan: 0,
    fadeInSec: 0,
    fadeOutSec: 0,
    muted: false,
    label: '',
    fx: item.fx ?? [],
  }))
  const saved = await saveProject(workspaceRoot, project, { by: 'agent', note: 'fixture' })
  return { project: saved, materialId }
}

await step('a project is analysed as its saved arrangement, in project time', async () => {
  const { project } = await makeProject({ items: [{ startSec: 1, inSec: 0.5, outSec: 1.5, gainDb: 0 }] })
  const described = await describeSource({ workspaceRoot, project: project.id, ffmpeg })
  assert.equal(described.origin, 'project')
  assert.equal(described.timeOrigin, 'project')
  const decoded = await decodeSource(described, { workspaceRoot, range: { startSec: 1, endSec: 2 }, scratchDir: scratch, ffmpeg })
  const analysis = analyzeSignal(described, decoded)
  // The clip is one second long at project 1.0 s, so 1–2 s is exactly the clip.
  assert.equal(analysis.metrics.fromSec, 1)
  assert.equal(analysis.metrics.toSec, 2)
  assert.ok(analysis.metrics.integratedLufs !== null)
  const whole = await decodeSource(described, { workspaceRoot, scratchDir: scratch, ffmpeg })
  assert.ok(Math.abs(whole.durationSec - 2) < 0.01, `project length ${whole.durationSec}`)
  const wholeAnalysis = analyzeSignal(described, whole)
  const silence = wholeAnalysis.metrics.silence[0]
  assert.ok(silence && Math.abs(silence.startSec) < 0.05, 'the offset before the clip is silence in project time')
})

await step('clip gain and a muted track change what is measured', async () => {
  const { project } = await makeProject({ items: [{ startSec: 0, inSec: 0, outSec: 2, gainDb: 0 }] })
  const loud = await runCheckup({ workspaceRoot, project: project.id, ffmpeg, jobDir: join(workspaceRoot, 'job-gain-1') })
  const quieter = await makeProject({ items: [{ startSec: 0, inSec: 0, outSec: 2, gainDb: -6 }] })
  const soft = await runCheckup({ workspaceRoot, project: quieter.project.id, ffmpeg, jobDir: join(workspaceRoot, 'job-gain-2') })
  assert.ok(loud.analysis.metrics.integratedLufs - soft.analysis.metrics.integratedLufs > 5.5, 'clip gain applies')
  const muted = await readProject(workspaceRoot, quieter.project.id)
  muted.tracks[0].muted = true
  await saveProject(workspaceRoot, muted, { by: 'agent', note: 'mute' })
  const mutedResult = await runCheckup({ workspaceRoot, project: quieter.project.id, ffmpeg, jobDir: join(workspaceRoot, 'job-muted') })
  assert.ok(mutedResult.analysis.project.tracks[0].audible === false)
  assert.ok(mutedResult.analysis.findings.some((item) => item.kind === 'muted' || item.kind === 'silent'), 'a fully muted project is reported as silent')
})

await step('selecting one clip keeps that clip only; an unknown id is refused', async () => {
  const { project } = await makeProject({
    items: [
      { id: 'itm_a', startSec: 0, inSec: 0, outSec: 1, gainDb: 0 },
      { id: 'itm_b', startSec: 2, inSec: 1, outSec: 2, gainDb: 0 },
    ],
  })
  const loaded = await readProject(workspaceRoot, project.id)
  const selection = selectProjectParts(loaded, { clips: ['itm_b'] })
  assert.deepEqual(selection.clipIds, ['itm_b'])
  assert.equal(selection.tracks[0].items.length, 1)
  await assert.rejects(
    () => describeSource({ workspaceRoot, project: project.id, clips: ['nope'], ffmpeg }),
    (error) => error instanceof CheckupError && error.code === 'UNKNOWN_TARGET' && /itm_b/.test(error.message),
  )
})

await step('a draft is reported but never analysed', async () => {
  const { project } = await makeProject({ items: [{ startSec: 0, inSec: 0, outSec: 1, gainDb: 0 }] })
  const draft = {
    ...(await readProject(workspaceRoot, project.id)),
    tracks: [{ ...(await readProject(workspaceRoot, project.id)).tracks[0], items: [] }],
  }
  await writeFile(join(projectDir(workspaceRoot, project.id), 'project.draft.json'), JSON.stringify(draft), 'utf8')
  const before = await stat(join(projectDir(workspaceRoot, project.id), 'project.json'))
  const result = await runCheckup({ workspaceRoot, project: project.id, ffmpeg, jobDir: join(workspaceRoot, 'job-draft') })
  const after = await stat(join(projectDir(workspaceRoot, project.id), 'project.json'))
  assert.equal(before.mtimeMs, after.mtimeMs, 'the project file is not touched')
  assert.equal(result.analysis.project.hasDraft, true)
  assert.ok(result.warnings.some((warning) => warning.includes('草稿')), 'the draft is called out')
  assert.ok(result.analysis.metrics.integratedLufs !== null, 'the saved version is still measured')
})

await step('a follow-up on a smaller range is answered from the stored report', async () => {
  const { project } = await makeProject({ items: [{ startSec: 0, inSec: 0, outSec: 3, gainDb: 0 }] })
  const jobDir = join(workspaceRoot, 'job-reuse')
  const first = await runCheckup({
    workspaceRoot, project: project.id, range: { startSec: 0.5, endSec: 2.5 }, ffmpeg, jobDir, reuseDir: jobDir,
  })
  assert.equal(first.reused, false)
  const second = await runCheckup({
    workspaceRoot, project: project.id, range: { startSec: 1, endSec: 1.5 }, ffmpeg, jobDir, reuseDir: jobDir,
  })
  assert.equal(second.reused, true, 'the second call reused the stored measurement')
  assert.ok(Math.abs(second.analysis.metrics.fromSec - 1) < 0.001)
  assert.ok(Math.abs(second.analysis.metrics.toSec - 1.5) < 0.001)
  assert.ok(second.analysis.metrics.integratedLufs !== null, 'a slice still has a loudness')
  const stored = await readStoredCheckup(jobDir, { range: { startSec: 1, endSec: 1.5 } })
  assert.ok(stored && stored.payload.slice === true)
})

await step('changing the project invalidates the stored report', async () => {
  const { project } = await makeProject({ items: [{ startSec: 0, inSec: 0, outSec: 2, gainDb: 0 }] })
  const jobDir = join(workspaceRoot, 'job-stale')
  await runCheckup({ workspaceRoot, project: project.id, ffmpeg, jobDir, reuseDir: jobDir })
  const changed = await readProject(workspaceRoot, project.id)
  changed.tracks[0].items[0].gainDb = -12
  await saveProject(workspaceRoot, changed, { by: 'user', note: 'gain' })
  const after = await runCheckup({ workspaceRoot, project: project.id, ffmpeg, jobDir, reuseDir: jobDir })
  assert.equal(after.reused, false)
  assert.ok(after.warnings.some((warning) => warning.includes('重新测量')), 'the invalidation is explained')
})

await step('two versions are compared over their overlap, with conditions and limits', async () => {
  const quiet = await writeWav('v1.wav', tone({ seconds: 3, amplitude: 0.1 }))
  const loud = await writeWav('v2.wav', tone({ seconds: 3, amplitude: 0.2 }))
  const result = await runCheckup({
    workspaceRoot,
    input: quiet,
    range: { startSec: 0, endSec: 3 },
    compareWith: { input: loud, range: { startSec: 0, endSec: 2 } },
    ffmpeg,
    jobDir: join(workspaceRoot, 'job-compare'),
  })
  assert.ok(result.comparison.comparable)
  assert.deepEqual(result.comparison.overlap, { fromSec: 0, toSec: 2 })
  const loudness = result.comparison.differences.find((item) => item.name === '积分响度')
  assert.ok(Math.abs(loudness.delta - 6) < 0.5, `loudness delta ${loudness.delta}`)
  assert.ok(result.comparison.limits.some((limit) => limit.includes('只对照')), 'the comparison states its range limit')
  assert.ok(result.comparison.conditions.length > 0)
  assert.ok(result.comparison.otherLabel.includes('v2.wav'))
})

await step('invalid inputs are refused with a usable message', async () => {
  await assert.rejects(
    () => describeSource({ workspaceRoot, input: join(scratch, 'missing.wav'), ffmpeg }),
    (error) => error.code === 'INPUT_NOT_FOUND',
  )
  await assert.rejects(
    () => describeSource({ workspaceRoot, project: 'prj_missing', ffmpeg }),
    (error) => error.code === 'PROJECT_NOT_FOUND',
  )
  const path = await writeWav('range.wav', tone({ seconds: 2 }))
  await assert.rejects(
    () => measureFile(path, { range: { startSec: 3, endSec: 4 } }),
    (error) => error.code === 'BAD_RANGE',
  )
  await assert.rejects(
    () => measureFile(path, { range: { startSec: 1, endSec: 1 } }),
    (error) => error.code === 'BAD_RANGE',
  )
  const clamped = await measureFile(path, { range: { startSec: 1, endSec: 99 } })
  assert.equal(clamped.metrics.toSec, 2)
})

await step('an over-long file is refused whole and accepted by range', async () => {
  const sampleRate = 8000
  const seconds = 16 * 60
  const path = join(scratch, 'long.wav')
  const frames = seconds * sampleRate
  const channel = new Float32Array(frames)
  for (let i = 0; i < frames; i++) channel[i] = 0.05 * Math.sin((2 * Math.PI * 200 * i) / sampleRate)
  await writeFile(path, encodeWav({ sampleRate, channels: [channel], bitDepth: 16 }))
  const described = await describeSource({ workspaceRoot, input: path, ffmpeg })
  await assert.rejects(
    () => decodeSource(described, { workspaceRoot, scratchDir: scratch, ffmpeg }),
    (error) => error.code === 'TOO_LONG' && /range/.test(error.message),
  )
  const windowed = await readWavWindow(path, { fromSec: 60, toSec: 62 })
  assert.ok(Math.abs(windowed.durationSec - 2) < 0.01, `window length ${windowed.durationSec}`)
  assert.equal(windowed.channels.length, 1)
  const decoded = await decodeSource(described, { workspaceRoot, range: { startSec: 60, endSec: 62 }, scratchDir: scratch, ffmpeg })
  assert.ok(Math.abs(decoded.durationSec - 2) < 0.05)
})

await step('concurrent check-ups finish cleanly and leave no temp folders', async () => {
  const a = await writeWav('concurrent-a.wav', tone({ seconds: 1.5, amplitude: 0.2 }))
  const b = await writeWav('concurrent-b.wav', tone({ seconds: 1.5, amplitude: 0.4 }))
  const [first, second] = await Promise.all([
    runCheckup({ workspaceRoot, input: a, ffmpeg, jobDir: join(workspaceRoot, 'job-concurrent-a') }),
    runCheckup({ workspaceRoot, input: b, ffmpeg, jobDir: join(workspaceRoot, 'job-concurrent-b') }),
  ])
  assert.ok(first.analysis.metrics.integratedLufs < second.analysis.metrics.integratedLufs)
  const leftovers = spawnSync(process.execPath, ['-e', 'const os=require("os"),fs=require("fs");process.stdout.write(fs.readdirSync(os.tmpdir()).filter(n=>n.startsWith("anyaudio-check-")&&!n.startsWith("anyaudio-check-test-")).join(","))'], {
    encoding: 'utf8',
    windowsHide: true,
  }).stdout
  assert.equal(leftovers, '', `temp folders left: ${leftovers}`)
})

await step('the stored report is a complete local file that can be read later', async () => {
  const path = await writeWav('report.wav', tone({ seconds: 2, amplitude: 0.3 }))
  const result = await runCheckup({ workspaceRoot, input: path, ffmpeg, jobDir: join(workspaceRoot, 'job-report') })
  const markdown = await readFile(result.reportPath, 'utf8')
  assert.ok(markdown.includes('声音体检'))
  assert.ok(markdown.includes('LUFS'))
  assert.ok(markdown.includes('分析的是哪个版本'))
  assert.ok(markdown.includes('局限'))
  const data = JSON.parse(await readFile(result.dataPath, 'utf8'))
  assert.equal(data.version, CHECKUP_VERSION)
  assert.ok(data.fingerprint.length === 64)
  assert.ok(Array.isArray(data.analysis.metrics.series.blockEnergy) && data.analysis.metrics.series.blockEnergy.length > 0)
})

await step('a speed effect is applied, and the report shows the played-through tail', async () => {
  const plain = await makeProject({ items: [{ startSec: 0, inSec: 0, outSec: 2, gainDb: 0 }], sourceSeconds: 4 })
  const plainResult = await runCheckup({ workspaceRoot, project: plain.project.id, ffmpeg, jobDir: join(workspaceRoot, 'job-speed-a') })
  const fast = await makeProject({
    items: [{ startSec: 0, inSec: 0, outSec: 2, gainDb: 0, fx: [{ type: 'pitch', rate: 2, pitchSemitones: 0, preservePitch: false }] }],
    sourceSeconds: 4,
  })
  const fastResult = await runCheckup({ workspaceRoot, project: fast.project.id, ffmpeg, jobDir: join(workspaceRoot, 'job-speed-b') })
  assert.ok(Math.abs(plainResult.analysis.metrics.toSec - 2) < 0.01)
  // A varispeed clip keeps its slot on the timeline (the renderer preserves the
  // clip length), so the same two seconds now hold one second of sound followed
  // by one second of silence — and the report shows that, rather than pretending
  // the clip got shorter.
  assert.ok(Math.abs(fastResult.analysis.metrics.toSec - 2) < 0.05, `the slot is still 2s: ${fastResult.analysis.metrics.toSec}`)
  const trailing = fastResult.analysis.metrics.silence.find((run) => run.startSec > 0.8)
  assert.ok(trailing, `the played-through part is followed by silence: ${JSON.stringify(fastResult.analysis.metrics.silence)}`)
  assert.ok(plainResult.analysis.metrics.silence.length === 0, 'without the effect there is no silent tail')
})

await step('a material is measured as the original file, without clip processing', async () => {
  const { project } = await makeProject({ items: [{ startSec: 1, inSec: 0.5, outSec: 1.5, gainDb: -6 }] })
  const material = await runCheckup({
    workspaceRoot, project: project.id, materials: ['mat_a'], ffmpeg, jobDir: join(workspaceRoot, 'job-material'),
  })
  const clip = await runCheckup({
    workspaceRoot, project: project.id, clips: ['itm_a'], ffmpeg, jobDir: join(workspaceRoot, 'job-material-clip'),
  })
  assert.equal(material.analysis.origin, 'material')
  assert.equal(material.analysis.material.id, 'mat_a')
  assert.ok(material.warnings.some((warning) => warning.includes('原始')), 'the report says it is the untouched file')
  // The file is the whole four seconds at full level; the clip is one second at -6 dB.
  assert.ok(material.analysis.metrics.toSec > 3.5, `the whole file: ${material.analysis.metrics.toSec}`)
  assert.ok(
    material.analysis.metrics.integratedLufs - clip.analysis.metrics.integratedLufs > 4.5,
    'the original is measurably louder than the trimmed, attenuated clip',
  )
  await assert.rejects(
    () => runCheckup({ workspaceRoot, project: project.id, materials: ['nope'], ffmpeg, jobDir: join(workspaceRoot, 'job-material-bad') }),
    (error) => error.code === 'UNKNOWN_TARGET' && /mat_a/.test(error.message),
  )
})

await step('the tool keeps the three old tasks unchanged and adds checkup', async () => {
  const schema = earsToolDefinition.parameters
  assert.deepEqual(schema.properties.tasks.items.enum, ['separate', 'transcribe', 'score', 'checkup'])
  assert.deepEqual(schema.required, [])
  const seen = []
  setEarsJobRunner(async (options) => {
    seen.push(options.tasks)
    return {
      ok: true, input: options.input, outDir: options.outDir, tasks: options.tasks,
      durationSec: 1, sampleRate: 48000, language: 'en', wordCount: 0, seconds: 1,
      products: { stems: { vocal: join(options.outDir, 'stems', 'vocal.wav'), backing: join(options.outDir, 'stems', 'backing.wav') } },
      score: null, missing: [], flags: [],
    }
  })
  try {
    const exec = { agent: { workspaceRoot } }
    const file = await writeWav('tool.wav', tone({ seconds: 1 }))
    await earsToolDefinition.execute({ input: file, tasks: ['separate'] }, exec)
    assert.deepEqual(seen[0], ['separate'], 'the old task list still reaches the worker as it did')
    await assert.rejects(
      () => earsToolDefinition.execute({ project: 'prj_x', tasks: ['separate'] }, exec),
      /工程只能做体检/,
    )
    const checkupOnly = await earsToolDefinition.execute({ input: file, tasks: ['checkup'], outDir: join(workspaceRoot, 'job-tool') }, exec)
    assert.equal(checkupOnly.tasks[0], 'checkup')
    assert.ok(checkupOnly.checkup.report.endsWith('checkup.md'))
    assert.ok(checkupOnly.checkup.loudness.integratedLufs < 0)
    const text = earsToolDefinition.output.render({}, checkupOnly).map((block) => block.text).join('\n')
    assert.ok(/声音体检/.test(text) && /LUFS/.test(text) && /完整报告/.test(text))
  } finally {
    setEarsJobRunner(null)
  }
})

await rm(workspaceRoot, { recursive: true, force: true }).catch(() => {})
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)

