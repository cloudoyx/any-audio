// Loudness range (EBU Tech 3342): the two gates, the too-short boundary, silence,
// per-range scoping, A/B comparison, the report, the tool text and the version-2
// cache refresh. Every signal is generated here and cross-checked against FFmpeg's
// ebur128 filter, which implements the same recommendation.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeWav } from '../src/audio/wav.js'
import { measureChannels } from '../src/audio/loudness.js'
import {
  CHECKUP_VERSION, analyzeSignal, decodeSource, describeSource, readStoredCheckup, renderReportMarkdown, runCheckup,
} from '../src/audio/ears-checkup.js'
import { earsToolDefinition, summarizeCheckup } from '../src/tools/ears.js'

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

const workspaceRoot = await mkdtemp(join(tmpdir(), 'anyaudio-lra-test-'))
const scratch = join(workspaceRoot, '_in')
await mkdir(scratch, { recursive: true })

const ffmpeg = spawnSync('ffmpeg', ['-version'], { windowsHide: true, stdio: 'ignore' }).status === 0
  ? { command: 'ffmpeg' }
  : null

/** A 997 Hz tone whose level steps through the given segments, in dBFS. */
function segments(parts, { sampleRate = 48000 } = {}) {
  const total = parts.reduce((sum, part) => sum + part.sec, 0)
  const frames = Math.round(total * sampleRate)
  const channel = new Float32Array(frames)
  let offset = 0
  for (const part of parts) {
    const partFrames = Math.round(part.sec * sampleRate)
    const amplitude = Math.pow(10, part.db / 20)
    for (let i = 0; i < partFrames && offset + i < frames; i++) {
      channel[offset + i] = amplitude * Math.sin((2 * Math.PI * 997 * (offset + i)) / sampleRate)
    }
    offset += partFrames
  }
  return { sampleRate, channels: [channel, Float32Array.from(channel)] }
}

async function writeWav(name, wav) {
  const path = join(scratch, name)
  await writeFile(path, encodeWav({ sampleRate: wav.sampleRate, channels: wav.channels, bitDepth: 32 }))
  return path
}

/** FFmpeg's own LRA, from the last ebur128 line it prints. */
function ffmpegLra(path) {
  if (!ffmpeg) return null
  const run = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-i', path, '-filter_complex', 'ebur128', '-f', 'null', '-'], {
    windowsHide: true,
    encoding: 'utf8',
  })
  const matches = [...(run.stderr ?? '').matchAll(/LRA:\s+(-?[\d.]+) LU/g)]
  return matches.length ? Number(matches[matches.length - 1][1]) : null
}

async function measureFile(path, { range = null } = {}) {
  const described = await describeSource({ workspaceRoot, input: path, ffmpeg })
  const decoded = await decodeSource(described, { workspaceRoot, range, scratchDir: scratch, ffmpeg })
  return analyzeSignal(described, decoded)
}

await step('a steady tone has no loudness range, measured the 3342 way', async () => {
  const wav = segments([{ sec: 10, db: -20 }])
  const measured = measureChannels(wav.channels, wav.sampleRate)
  assert.equal(measured.loudnessRangeLu, 0)
  assert.equal(measured.loudnessRangeReason, null)
  // 3 s windows every 100 ms: (1000 - 300) / 10 + 1. The 400 ms blocks would be 97.
  assert.equal(measured.loudnessRangeWindows, 71, `windows ${measured.loudnessRangeWindows}`)
  assert.equal(measured.loudnessRangeGated, 71)
  assert.ok(Math.abs(measured.loudnessRangeGateLufs + 40.3) < 0.3, `relative gate ${measured.loudnessRangeGateLufs}`)
  const reference = ffmpegLra(await writeWav('steady.wav', wav))
  if (reference !== null) assert.ok(Math.abs(measured.loudnessRangeLu - reference) <= 0.5, `ours ${measured.loudnessRangeLu} vs ffmpeg ${reference}`)
})

await step('a dynamic programme gets a range that agrees with ffmpeg', async () => {
  const wav = segments([{ sec: 8, db: -20 }, { sec: 8, db: -45 }, { sec: 8, db: -12 }, { sec: 8, db: -20 }])
  const measured = measureChannels(wav.channels, wav.sampleRate)
  assert.ok(measured.loudnessRangeLu > 5, `range ${measured.loudnessRangeLu}`)
  assert.ok(measured.loudnessRangeGated < measured.loudnessRangeWindows, 'the quiet stretch is gated out')
  const reference = ffmpegLra(await writeWav('dynamic.wav', wav))
  if (reference !== null) {
    assert.ok(Math.abs(measured.loudnessRangeLu - reference) <= 1, `ours ${measured.loudnessRangeLu} vs ffmpeg ${reference}`)
  }
})

await step('the relative gate drops a quiet tail instead of widening the range', async () => {
  const wav = segments([{ sec: 8, db: -20 }, { sec: 8, db: -55 }])
  const measured = measureChannels(wav.channels, wav.sampleRate)
  // Without the gate the two levels alone would span about 35 LU.
  assert.ok(measured.loudnessRangeLu < 15, `range ${measured.loudnessRangeLu}`)
  assert.ok(measured.loudnessRangeGated < measured.loudnessRangeWindows * 0.75, `gated ${measured.loudnessRangeGated}/${measured.loudnessRangeWindows}`)
  assert.ok(measured.loudnessRangeGateLufs > -50, `the gate sits above the quiet tail: ${measured.loudnessRangeGateLufs}`)
  const reference = ffmpegLra(await writeWav('gate.wav', wav))
  if (reference !== null) {
    assert.ok(Math.abs(measured.loudnessRangeLu - reference) <= 1, `ours ${measured.loudnessRangeLu} vs ffmpeg ${reference}`)
  }
})

await step('a clip shorter than two short-term windows has no range, and the report says why', async () => {
  const two = measureChannels(segments([{ sec: 2, db: -20 }]).channels, 48000)
  assert.equal(two.loudnessRangeLu, null)
  assert.equal(two.loudnessRangeReason, 'too-short')
  assert.equal(two.loudnessRangeWindows, 0)
  const three = measureChannels(segments([{ sec: 3, db: -20 }]).channels, 48000)
  assert.equal(three.loudnessRangeWindows, 1, 'one complete 3 s window is not a range')
  assert.equal(three.loudnessRangeReason, 'too-short')
  const threeAndAHalf = measureChannels(segments([{ sec: 3.5, db: -20 }]).channels, 48000)
  assert.equal(threeAndAHalf.loudnessRangeWindows, 6)
  assert.equal(threeAndAHalf.loudnessRangeLu, 0)

  const result = await runCheckup({
    workspaceRoot,
    input: await writeWav('short.wav', segments([{ sec: 2, db: -20 }])),
    ffmpeg,
    jobDir: join(workspaceRoot, 'job-short'),
  })
  const markdown = await readFile(result.reportPath, 'utf8')
  assert.ok(markdown.includes('| 响度范围（LRA） | — LU | EBU Tech 3342 至少需要两个完整的 3 秒短时窗口'), 'the missing range is explained where the numbers are')
  const summary = summarizeCheckup(result)
  assert.equal(summary.loudness.loudnessRangeLu, null)
  assert.equal(summary.loudness.loudnessRangeReason, 'too-short')
  const text = earsToolDefinition.output.render({}, { checkup: summary }).map((block) => block.text).join('\n')
  assert.ok(text.includes('响度范围 LRA —（不足两个 3 秒短时窗口）'), text)
})

await step('silence is reported as no range, not as 0 LU', async () => {
  const frames = 48000 * 5
  const wav = { sampleRate: 48000, channels: [new Float32Array(frames), new Float32Array(frames)] }
  const measured = measureChannels(wav.channels, wav.sampleRate)
  assert.equal(measured.loudnessRangeLu, null)
  assert.equal(measured.loudnessRangeReason, 'silent')
  assert.ok(measured.loudnessRangeWindows >= 2, 'there are complete windows, they are just silent')
  const result = await measureFile(await writeWav('silent.wav', wav))
  const markdown = renderReportMarkdown({
    createdAt: '2026-12-20T00:00:00.000Z',
    version: CHECKUP_VERSION,
    analysis: { label: '静音', timeOriginLabel: '文件秒', metrics: result.metrics, findings: result.findings },
    comparison: null,
  })
  assert.ok(markdown.includes('低于 -70 LUFS 绝对门限，没有可测的响度范围'))
})

await step('a range measures its own window, not the whole file', async () => {
  const path = await writeWav('two-levels.wav', segments([{ sec: 10, db: -20 }, { sec: 10, db: -40 }]))
  const loud = await measureFile(path, { range: { startSec: 0, endSec: 10 } })
  const quiet = await measureFile(path, { range: { startSec: 10, endSec: 20 } })
  const whole = await measureFile(path)
  assert.equal(loud.metrics.loudnessRangeLu, 0)
  assert.equal(quiet.metrics.loudnessRangeLu, 0)
  assert.ok(whole.metrics.loudnessRangeLu > 15, `the two levels span the file: ${whole.metrics.loudnessRangeLu}`)
  assert.equal(whole.metrics.fromSec, 0)
  assert.equal(whole.metrics.toSec, 20)
})

await step('two versions are compared on the range over one equal window', async () => {
  const steady = await writeWav('cmp-steady.wav', segments([{ sec: 10, db: -20 }]))
  const dynamic = await writeWav('cmp-dynamic.wav', segments([{ sec: 5, db: -20 }, { sec: 5, db: -50 }]))
  const result = await runCheckup({
    workspaceRoot,
    input: steady,
    range: { startSec: 0, endSec: 10 },
    compareWith: { input: dynamic, range: { startSec: 0, endSec: 10 } },
    ffmpeg,
    jobDir: join(workspaceRoot, 'job-compare'),
  })
  const difference = result.comparison.differences.find((item) => item.name === '响度范围')
  assert.ok(difference, 'the range is one of the compared numbers')
  assert.equal(difference.unit, 'LU')
  assert.equal(difference.a, 0)
  assert.ok(difference.b > 2, `the dynamic version has a wider range: ${difference.b}`)
  assert.equal(difference.delta, Math.round((difference.b - difference.a) * 100) / 100)
  assert.equal(result.comparison.other.metrics.loudnessRangeLu, difference.b)
  assert.ok(result.comparison.limits.some((limit) => limit.includes('响度范围（LRA）依赖窗口长度')))
})

await step('a version-1 report is re-measured instead of reused', async () => {
  const input = await writeWav('refresh.wav', segments([{ sec: 10, db: -20 }]))
  const jobDir = join(workspaceRoot, 'job-refresh')
  const first = await runCheckup({ workspaceRoot, input, ffmpeg, jobDir })
  assert.equal(first.version, CHECKUP_VERSION)
  // Simulate the report version 1 would have written before LRA existed.
  const stored = JSON.parse(await readFile(join(jobDir, 'checkup.json'), 'utf8'))
  stored.version = CHECKUP_VERSION - 1
  delete stored.analysis.metrics.loudnessRangeLu
  await writeFile(join(jobDir, 'checkup.json'), JSON.stringify(stored, null, 2), 'utf8')
  const read = await readStoredCheckup(jobDir)
  assert.equal(read.stale, true)
  assert.equal(read.reason, 'version')
  const again = await runCheckup({ workspaceRoot, input, ffmpeg, jobDir, reuseDir: jobDir })
  assert.equal(again.reused, false, 'the old report cannot answer for the range')
  const data = JSON.parse(await readFile(join(jobDir, 'checkup.json'), 'utf8'))
  assert.equal(data.version, CHECKUP_VERSION)
  assert.equal(data.analysis.metrics.loudnessRangeLu, 0)
})

await step('the tool text names the standard, the unit and the gates', async () => {
  assert.ok(earsToolDefinition.description.includes('EBU Tech 3342'))
  assert.ok(earsToolDefinition.description.includes('loudness range LRA'))
  const checkupSchema = earsToolDefinition.output.schema.properties.checkup
  assert.ok(checkupSchema.description.includes('EBU Tech 3342'))
  assert.ok(checkupSchema.description.includes('3-second short-term windows'))
  const measured = await measureFile(await writeWav('described.wav', segments([{ sec: 10, db: -20 }])))
  const markdown = renderReportMarkdown({
    createdAt: '2026-12-20T00:00:00.000Z',
    version: CHECKUP_VERSION,
    analysis: { label: '说明', timeOriginLabel: '文件秒', metrics: measured.metrics, findings: measured.findings },
    comparison: null,
  })
  assert.ok(markdown.includes('3 秒短时窗口、100 毫秒步进'))
  assert.ok(markdown.includes('绝对门限 -70 LUFS、相对门限'))
})

await rm(workspaceRoot, { recursive: true, force: true }).catch(() => {})
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
