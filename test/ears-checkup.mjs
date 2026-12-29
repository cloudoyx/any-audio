// Sound check-up: measurement accuracy, synthetic anomalies against a normal
// control, project-time handling for trims and offsets, the draft rule, range
// follow-ups with their invalidation, and version comparison.
//
// Every input is generated here, so the expected answer is known before the
// measurement runs. No model and no ears Python environment is involved.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWav, parseWav } from '../src/audio/wav.js'
import { measureChannels } from '../src/audio/loudness.js'
import {
  CHECKUP_VERSION, CheckupError, analyzeSignal, compareSignals, decodeSource, describeSource,
  fingerprintOf, renderReportMarkdown, runCheckup, readStoredCheckup, readWavWindow, selectProjectParts,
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
  const pair = await runCheckup({workspaceRoot,project:project.id,clips:['itm_a'],
    compareWith:{project:project.id,clips:['itm_b']},ffmpeg,jobDir:join(workspaceRoot,'clip-pair')})
  assert.deepEqual(pair.comparison.window.main,{fromSec:0,toSec:1})
  assert.deepEqual(pair.comparison.window.other,{fromSec:2,toSec:3})
  assert.match(pair.comparison.alignment.note,/各自窗口/)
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

await step('an identical request is answered from the stored report, and nothing else is', async () => {
  const { project } = await makeProject({ items: [{ startSec: 0, inSec: 0, outSec: 3, gainDb: 0 }] })
  const jobDir = join(workspaceRoot, 'job-reuse')
  const request = { workspaceRoot, project: project.id, range: { startSec: 0.5, endSec: 2.5 }, ffmpeg, jobDir, reuseDir: jobDir }
  const first = await runCheckup(request)
  assert.equal(first.reused, false)
  const same = await runCheckup(request)
  assert.equal(same.reused, true, 'the identical request reused the stored measurement')
  assert.deepEqual(
    JSON.parse(JSON.stringify(same.analysis.metrics)),
    JSON.parse(JSON.stringify(first.analysis.metrics)),
    'and every number came back unchanged',
  )

  const narrower = await runCheckup({ ...request, range: { startSec: 1, endSec: 1.5 } })
  assert.equal(narrower.reused, false, 'a different range is measured again')
  assert.ok(Math.abs(narrower.analysis.metrics.fromSec - 1) < 0.001)
  assert.ok(Math.abs(narrower.analysis.metrics.toSec - 1.5) < 0.001)
  assert.ok(narrower.warnings.some((warning) => warning.includes('重新测量')), 'the reason is stated')

  // The stored report's own range is untouched: the follow-up wrote its own.
  const stored = await readStoredCheckup(jobDir, { requestKey: 'not-the-same' })
  assert.equal(stored.stale, true)
})

await step('a range change never recycles peaks or silence from the stored report', async () => {
  const sampleRate = 48000
  // A quiet 1.5 s, then a loud clipped burst at 3 s, then silence at 5 s.
  const seconds = 6
  const frames = Math.round(seconds * sampleRate)
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    const t = i / sampleRate
    const amplitude = t < 1.5 ? 0.05 : t < 3 ? 0 : t < 3.2 ? 1.6 : 0
    const value = amplitude === 0 ? 0 : amplitude * Math.sin((2 * Math.PI * 440 * i) / sampleRate)
    left[i] = value
    right[i] = value
  }
  const path = await writeWav('burst.wav', { sampleRate, channels: [left, right] })
  const jobDir = join(workspaceRoot, 'job-no-carryover')
  const narrow = await runCheckup({
    workspaceRoot, input: path, range: { startSec: 0, endSec: 1.5 }, ffmpeg, jobDir, reuseDir: jobDir,
  })
  assert.equal(narrow.analysis.metrics.clipRunTotal, 0, 'the quiet opening has no clipping')
  assert.equal(narrow.analysis.findings.length, 0)

  // Asking again for a wider window must measure it, not inherit the quiet one.
  const wide = await runCheckup({
    workspaceRoot, input: path, range: { startSec: 0, endSec: 6 }, ffmpeg, jobDir, reuseDir: jobDir,
  })
  assert.equal(wide.reused, false, 'a wider range is a new measurement')
  assert.ok(wide.analysis.metrics.clipRunTotal > 0, 'the burst inside the new range is found')
  assert.ok(wide.analysis.findings.some((finding) => finding.kind === 'clipping'))
  assert.ok(wide.analysis.metrics.silence.some((run) => run.startSec >= 3.15), 'the silence after the burst is found')

  // And a narrower follow-up does not carry the burst's peak back in.
  const again = await runCheckup({
    workspaceRoot, input: path, range: { startSec: 0, endSec: 1.5 }, ffmpeg, jobDir, reuseDir: jobDir,
  })
  assert.equal(again.reused, false, 'coming back to the old range is measured, not reused from the wide report')
  assert.equal(again.analysis.metrics.clipRunTotal, 0, 'no clipping in the quiet opening')
  assert.equal(again.analysis.metrics.silence.length, 0, 'and no silence either')
})

await step('an invalid range of an existing job fails instead of answering from the old report', async () => {
  const { project } = await makeProject({ items: [{ startSec: 0, inSec: 0, outSec: 2, gainDb: 0 }] })
  const jobDir = join(workspaceRoot, 'job-bad-range')
  await runCheckup({ workspaceRoot, project: project.id, ffmpeg, jobDir, reuseDir: jobDir })
  await assert.rejects(
    () => runCheckup({ workspaceRoot, project: project.id, range: { startSec: 9, endSec: 10 }, ffmpeg, jobDir, reuseDir: jobDir }),
    (error) => error.code === 'BAD_RANGE',
  )
  await assert.rejects(
    () => runCheckup({ workspaceRoot, project: project.id, range: { startSec: 1, endSec: 1 }, ffmpeg, jobDir, reuseDir: jobDir }),
    (error) => error.code === 'BAD_RANGE',
  )
})

await step('changing the draft state invalidates the stored report', async () => {
  const { project } = await makeProject({ items: [{ startSec: 0, inSec: 0, outSec: 2, gainDb: 0 }] })
  const jobDir = join(workspaceRoot, 'job-draft-stale')
  await runCheckup({ workspaceRoot, project: project.id, ffmpeg, jobDir, reuseDir: jobDir })
  // The clip bay writes a draft while the person edits; the saved audio is the
  // same, but the answer's draft warning would now be wrong.
  const draft = { ...(await readProject(workspaceRoot, project.id)) }
  draft.tracks = []
  await writeFile(join(projectDir(workspaceRoot, project.id), 'project.draft.json'), JSON.stringify(draft), 'utf8')
  const after = await runCheckup({ workspaceRoot, project: project.id, ffmpeg, jobDir, reuseDir: jobDir })
  assert.equal(after.reused, false, 'a draft appearing invalidates the stored answer')
  assert.ok(after.warnings.some((warning) => warning.includes('草稿')))
})

await step('changing the comparison range invalidates the stored report', async () => {
  const main = await writeWav('cmp-main.wav', tone({ seconds: 3, amplitude: 0.1 }))
  const other = await writeWav('cmp-other.wav', tone({ seconds: 3, amplitude: 0.2 }))
  const jobDir = join(workspaceRoot, 'job-cmp-stale')
  const first = await runCheckup({
    workspaceRoot, input: main, compareWith: { input: other, range: { startSec: 0, endSec: 2 } }, ffmpeg, jobDir, reuseDir: jobDir,
  })
  assert.equal(first.reused, false)
  const second = await runCheckup({
    workspaceRoot, input: main, compareWith: { input: other, range: { startSec: 0, endSec: 1.5 } }, ffmpeg, jobDir, reuseDir: jobDir,
  })
  assert.equal(second.reused, false, 'a different comparison window is measured again')
  assert.ok(second.comparison.window.seconds === 1.5, `the window follows the new request: ${second.comparison.window.seconds}`)
})

await step('two versions are compared over one equal window, with alignment and limits', async () => {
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
  assert.deepEqual(result.comparison.window.main, { fromSec: 0, toSec: 2 })
  assert.deepEqual(result.comparison.window.other, { fromSec: 0, toSec: 2 })
  assert.equal(result.comparison.window.seconds, 2)
  const loudness = result.comparison.differences.find((item) => item.name === '积分响度')
  assert.ok(Math.abs(loudness.delta - 6) < 0.5, `loudness delta ${loudness.delta}`)
  assert.ok(result.comparison.limits.some((limit) => limit.includes('只对照对齐窗口')), 'the comparison states its window limit')
  assert.ok(result.comparison.conditions.some((condition) => condition.condition === '对照窗口' && condition.same))
  assert.ok(result.comparison.otherLabel.includes('v2.wav'))
})

await step('对照结论说清增减方向，响度差不足 1 LU 不出结论', async () => {
  const described = { origin: 'file', timeOrigin: 'file', timeOriginLabel: '文件', label: '对照' }
  const compare = (integratedLufs, silenceA = 2) => compareSignals(
    { described, metrics: { integratedLufs, fromSec: 2, silence: [{ startSec: 0, endSec: silenceA, seconds: silenceA }], clipRunTotal: 0, transients: [] } },
    { described, metrics: { integratedLufs: -21.5, fromSec: 0, silence: [{ startSec: 0, endSec: 1.25, seconds: 1.25 }], clipRunTotal: 0, transients: [] } },
    {
      window: { seconds: 3, main: { fromSec: 2, toSec: 5 }, other: { fromSec: 0, toSec: 3 } },
      alignment: { sameOrigin: true, note: '两边按同一时间原点取同一段。' },
    },
  )
  const expected = '在这个对照窗口里，对照版本比主版本轻 5.25 LU（-16.25 → -21.5 LUFS）。'
  const quieter = compare(-16.25)
  assert.equal(quieter.differences.find((item) => item.name === '积分响度').delta, -5.25)
  assert.equal(quieter.findings.find((item) => item.kind === 'loudness-change').fact, expected)
  assert.equal(quieter.findings.find((item) => item.kind === 'silence-change').fact, '对照窗口里，对照版本静音总长减少 0.75 秒（2s → 1.25s）。')
  for (const [a, b] of [[-22.51, -21.5], [-22.5, -21.5], [-21.5, -21.51], [-21.5, -21.5], [-21.5, -20.51], [-21.5, -20.5], [-21.5, -20.49]]) {
    const result = compareSignals(
      { described, metrics: { integratedLufs: a, silence: [], clipRunTotal: 0, transients: [], fromSec: 2 } },
      { described, metrics: { integratedLufs: b, silence: [], clipRunTotal: 0, transients: [], fromSec: 0 } },
      { window: { seconds: 3, main: { fromSec: 2, toSec: 5 }, other: { fromSec: 0, toSec: 3 } }, alignment: { sameOrigin: true, note: '同一窗口' } },
    )
    const difference = result.differences.find((item) => item.name === '积分响度')
    assert.equal(difference.delta, Math.round((b - a) * 100) / 100, 'the table keeps the signed difference')
    assert.equal(result.findings.some((item) => item.kind === 'loudness-change'), Math.abs(a - b) >= 1, `${a} → ${b} LUFS`)
  }
  const louder = compare(-24.25, 1.25)
  assert.ok(louder.findings[0].fact.includes('比主版本响 2.75 LU（-24.25 → -21.5 LUFS）'))
  assert.equal(louder.findings.some((item) => item.kind === 'silence-change'), false)
  assert.equal(compare(-16.25, 0.75).findings.find((item) => item.kind === 'silence-change').fact, '对照窗口里，对照版本静音总长增加 0.5 秒（0.75s → 1.25s）。')
  assert.ok(renderReportMarkdown({
    createdAt: '2026-12-20T00:00:00.000Z', version: CHECKUP_VERSION, analysis: { label: '对照', timeOriginLabel: '文件', metrics: { fromSec: 2, toSec: 5, clipRunTotal: 0, clipRuns: [], silence: [], silenceTotal: 0, transients: [] }, findings: [] },
    comparison: { ...quieter, otherLabel: '第二版' },
  }).includes(`[loudness-change] ${expected}`), 'the Markdown report uses the same finding')
})

await step('a peak outside the comparison window does not leak into the comparison', async () => {
  const sampleRate = 48000
  // Both files are identical for 2 s; the second one has a huge burst at 2.5 s,
  // outside the window the request asks for.
  const base = tone({ seconds: 3, amplitude: 0.1 })
  const burst = tone({ seconds: 3, amplitude: 0.1 })
  for (let i = Math.round(2.5 * sampleRate); i < Math.round(2.8 * sampleRate); i++) {
    burst.channels.forEach((channel) => { channel[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 1.5 })
  }
  const a = await writeWav('win-a.wav', base)
  const b = await writeWav('win-b.wav', burst)
  const result = await runCheckup({
    workspaceRoot,
    input: a,
    range: { startSec: 0, endSec: 2 },
    compareWith: { input: b, range: { startSec: 0, endSec: 2 } },
    ffmpeg,
    jobDir: join(workspaceRoot, 'job-window-clean'),
  })
  const peak = result.comparison.differences.find((item) => item.name === '采样峰值')
  const clip = result.comparison.differences.find((item) => item.name === '贴顶处')
  assert.ok(Math.abs(peak.delta) < 0.2, `peaks are equal inside the window: ${peak.a} vs ${peak.b}`)
  assert.equal(clip.delta, 0, 'the burst outside the window adds no clipping inside it')
  assert.equal(result.comparison.findings.filter((finding) => finding.kind === 'clipping-change').length, 0)
})

await step('a project clip offset against a material is compared by window start, not by clock time', async () => {
  const { project } = await makeProject({ items: [{ startSec: 5, inSec: 0, outSec: 2, gainDb: 0 }] })
  const result = await runCheckup({
    workspaceRoot,
    project: project.id,
    clips: ['itm_a'],
    materials: [],
    range: { startSec: 5, endSec: 7 },
    compareWith: { project: project.id, materials: ['mat_a'], range: { startSec: 0, endSec: 2 } },
    ffmpeg,
    jobDir: join(workspaceRoot, 'job-offset-compare'),
  })
  const comparison = result.comparison
  assert.ok(comparison.comparable)
  assert.equal(comparison.alignment.sameOrigin, false, 'project seconds and material seconds are not the same clock')
  assert.ok(comparison.alignment.note.includes('时间原点不同'))
  assert.deepEqual(comparison.window.main, { fromSec: 5, toSec: 7 })
  assert.deepEqual(comparison.window.other, { fromSec: 0, toSec: 2 })
  assert.ok(comparison.limits.some((limit) => limit.includes('时间原点不同')), 'the limit is spelled out')
  assert.ok(comparison.conditions.some((condition) => condition.condition === '时间对齐' && !condition.same))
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

await step('two requests aimed at one job folder take turns and never mix', async () => {
  const path = await writeWav('shared-job.wav', tone({ seconds: 3, amplitude: 0.2 }))
  const jobDir = join(workspaceRoot, 'job-shared')
  const [first, second] = await Promise.all([
    runCheckup({ workspaceRoot, input: path, range: { startSec: 0, endSec: 1 }, ffmpeg, jobDir, reuseDir: jobDir }),
    runCheckup({ workspaceRoot, input: path, range: { startSec: 2, endSec: 3 }, ffmpeg, jobDir, reuseDir: jobDir }),
  ])
  assert.equal(first.analysis.metrics.fromSec, 0)
  assert.equal(second.analysis.metrics.fromSec, 2)
  // Whoever wrote last left one complete report, and it is one of the two — never
  // a blend of both.
  const listed = await readdir(jobDir)
  assert.deepEqual(listed.filter((name) => name.includes('.tmp-')), [], 'no half-written file is left behind')
  const stored = JSON.parse(await readFile(join(jobDir, 'checkup.json'), 'utf8'))
  assert.ok([0, 2].includes(stored.analysis.metrics.fromSec), `the stored report is one request: ${stored.analysis.metrics.fromSec}`)
  const again = await runCheckup({ workspaceRoot, input: path, range: { startSec: stored.analysis.metrics.fromSec, endSec: stored.analysis.metrics.toSec }, ffmpeg, jobDir, reuseDir: jobDir })
  assert.equal(again.reused, true, 'the stored report answers its own request')
})

await step('a report path outside the workspace is refused', async () => {
  const path = await writeWav('outside.wav', tone({ seconds: 1, amplitude: 0.2 }))
  const outside = join(tmpdir(), 'anyaudio-elsewhere', 'job')
  await assert.rejects(
    () => runCheckup({ workspaceRoot, input: path, ffmpeg, jobDir: outside }),
    (error) => error.code === 'OUTSIDE_WORKSPACE' && /工作区/.test(error.message),
  )
  assert.equal(existsSync(join(outside, 'checkup.json')), false, 'nothing was written outside')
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

await step('the tool keeps the three old tasks unchanged and adds music, perform, coord, checkup and score_coord', async () => {
  const schema = earsToolDefinition.parameters
  assert.deepEqual(schema.properties.tasks.items.enum, ['separate', 'transcribe', 'score', 'music', 'perform', 'coord', 'checkup', 'score_coord', 'history'])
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


