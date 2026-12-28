/**
 * Loudness and level measurement for the ears' sound check-up.
 *
 * Integrated loudness follows ITU-R BS.1770-4 / EBU R128: K-weighting, 400 ms
 * blocks with 75 % overlap, an absolute gate at -70 LUFS and a relative gate
 * 10 LU below the gated mean. That is a different quantity from RMS, and both
 * are reported under their own names — an RMS number presented as "LUFS" is off
 * by several dB on almost every real signal.
 *
 * Loudness range (LRA) follows EBU Tech 3342 on the same K-weighted frames:
 * short-term loudness over 3 s windows stepped by 100 ms, an absolute gate at
 * -70 LUFS and a relative gate 20 LU below the mean of what survives, then the
 * 95th minus the 10th percentile. It describes how wide the level distribution
 * is, not how loud the programme is, and it needs at least two complete windows
 * before a range means anything.
 *
 * Everything streams: the meter is fed chunks, keeps biquad state across the
 * boundary and folds each 10 ms frame into a running series, so a fifteen-minute
 * project costs the same memory as a ten-second clip.
 *
 * The event detectors (silence, clipping, spikes, imbalance) read the same 10 ms
 * envelope. They report where something is worth a re-listen; they do not decide
 * whether it is a fault.
 */

const CHANNEL_WEIGHTS = [1, 1]
const ABSOLUTE_GATE_LUFS = -70
const RELATIVE_GATE_LU = -10
const LOUDNESS_OFFSET = -0.691
const FRAME_SEC = 0.01
const BLOCK_FRAMES = 40 // 400 ms window
const HOP_FRAMES = 10 // 100 ms hop
const SHORT_TERM_FRAMES = 300 // 3 s window: EBU Tech 3342 loudness range
const SHORT_TERM_HOP_FRAMES = 10 // 100 ms step: 96.7 % overlap, above the 66 % minimum
const LRA_RELATIVE_GATE_LU = -20

/** -0.02 dBFS: at or above this a sample cannot survive 16-bit PCM unbent. */
const CLIP_LEVEL = 0.9977

export const ENVELOPE_FRAME_SEC = FRAME_SEC

function highShelf(f0, gainDb, q, sampleRate) {
  const A = Math.pow(10, gainDb / 40)
  const w0 = (2 * Math.PI * f0) / sampleRate
  const cos = Math.cos(w0)
  const alpha = Math.sin(w0) / (2 * q)
  const rootA = Math.sqrt(A)
  const a0 = (A + 1) - (A - 1) * cos + 2 * rootA * alpha
  return {
    b0: (A * ((A + 1) + (A - 1) * cos + 2 * rootA * alpha)) / a0,
    b1: (-2 * A * ((A - 1) + (A + 1) * cos)) / a0,
    b2: (A * ((A + 1) + (A - 1) * cos - 2 * rootA * alpha)) / a0,
    a1: (2 * ((A - 1) - (A + 1) * cos)) / a0,
    a2: ((A + 1) - (A - 1) * cos - 2 * rootA * alpha) / a0,
  }
}

function highPass(f0, q, sampleRate) {
  const w0 = (2 * Math.PI * f0) / sampleRate
  const cos = Math.cos(w0)
  const alpha = Math.sin(w0) / (2 * q)
  const a0 = 1 + alpha
  return {
    b0: (1 + cos) / 2 / a0,
    b1: -(1 + cos) / a0,
    b2: (1 + cos) / 2 / a0,
    a1: (-2 * cos) / a0,
    a2: (1 - alpha) / a0,
  }
}

/**
 * The K-weighting pair at any sample rate.
 *
 * The analog prototype (a +4 dB high shelf at 1.68 kHz and a 38 Hz high pass) is
 * the normative definition; the standard's printed coefficient tables exist only
 * for 48 kHz. Designing it per rate keeps a 44.1 kHz file measured on its own
 * terms instead of being resampled first.
 */
export function kWeightingCoefficients(sampleRate) {
  return {
    shelf: highShelf(1681.974450955533, 3.999843853973347, 0.7071752369554196, sampleRate),
    highPass: highPass(38.13547087613982, 0.5003270373238773, sampleRate),
  }
}

function createBiquad(coefficients) {
  return { ...coefficients, x1: 0, x2: 0, y1: 0, y2: 0 }
}

/** Direct form I with carried state, so chunked input filters like whole input. */
function filterInto(input, output, state) {
  const { b0, b1, b2, a1, a2 } = state
  let { x1, x2, y1, y2 } = state
  for (let i = 0; i < input.length; i++) {
    const x = input[i]
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2
    x2 = x1
    x1 = x
    y2 = y1
    y1 = y
    output[i] = y
  }
  state.x1 = x1
  state.x2 = x2
  state.y1 = y1
  state.y2 = y2
}

function toDecibels(value) {
  return value > 0 ? 20 * Math.log10(value) : -Infinity
}

function loudnessOf(energy) {
  return energy > 0 ? LOUDNESS_OFFSET + 10 * Math.log10(energy) : -Infinity
}

/**
 * Loudness range from the short-term series (EBU Tech 3342).
 *
 * Both gates matter: the absolute one drops digital silence, the relative one
 * drops the quiet tail so an intro or a fade-out cannot stretch the number. The
 * answer is the spread between the 95th and 10th percentile of what survives.
 *
 * A range needs something to range over. Fewer than two complete 3 s windows is
 * `too-short`; a signal whose short-term loudness never clears -70 LUFS is
 * `silent`. Both return null instead of a fabricated 0 LU.
 */
function loudnessRangeOf(shortTermEnergies) {
  const windows = shortTermEnergies.length
  if (windows < 2) return { lu: null, windows, gated: 0, gateLufs: null, reason: 'too-short' }
  const aboveAbsolute = []
  for (const energy of shortTermEnergies) {
    const loudness = loudnessOf(energy)
    if (loudness > ABSOLUTE_GATE_LUFS) aboveAbsolute.push({ energy, loudness })
  }
  if (!aboveAbsolute.length) return { lu: null, windows, gated: 0, gateLufs: null, reason: 'silent' }
  const meanEnergy = aboveAbsolute.reduce((sum, item) => sum + item.energy, 0) / aboveAbsolute.length
  const gateLufs = loudnessOf(meanEnergy) + LRA_RELATIVE_GATE_LU
  const kept = aboveAbsolute
    .filter((item) => item.loudness > gateLufs)
    .map((item) => item.loudness)
    .sort((left, right) => left - right)
  // The loudest window is always above mean - 20 LU, so kept is never empty.
  const range = percentileOf(kept, 0.95) - percentileOf(kept, 0.1)
  return {
    lu: round(range, 1),
    windows,
    gated: kept.length,
    gateLufs: Number.isFinite(gateLufs) ? round(gateLufs, 1) : null,
    reason: null,
  }
}

/** Linear-interpolated percentile of an ascending list; one value is itself. */
function percentileOf(sorted, fraction) {
  if (sorted.length === 1) return sorted[0]
  const position = fraction * (sorted.length - 1)
  const lower = Math.floor(position)
  const upper = Math.min(sorted.length - 1, lower + 1)
  const weight = position - lower
  return sorted[lower] * (1 - weight) + sorted[upper] * weight
}

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return value
  const factor = Math.pow(10, digits)
  return Math.round(value * factor) / factor
}

/**
 * Feed a meter in order, then finish.
 *
 * `channels` is one Float32Array per channel, all the same length; the meter
 * folds each chunk in and keeps nothing of it.
 */
export function createMeter({ sampleRate, channelCount = 2 } = {}) {
  if (!(sampleRate > 0)) throw new Error('a sample rate is required to measure loudness')
  const coefficients = kWeightingCoefficients(sampleRate)
  const filters = Array.from({ length: channelCount }, () => [
    createBiquad(coefficients.shelf),
    createBiquad(coefficients.highPass),
  ])
  const frameSampleCount = Math.max(1, Math.round(FRAME_SEC * sampleRate))

  const frameEnergy = [] // Σ G·z mean square, per 10 ms
  const framePeaks = [] // per 10 ms, for events
  const channelFrames = [] // per 10 ms, per channel: sum of squares
  const channelStats = Array.from({ length: channelCount }, () => ({
    peak: 0, peakAtSec: 0, sumSquares: 0, count: 0, sum: 0,
  }))
  const clipRuns = []

  let framesSeen = 0
  let frameSum = 0
  let framePeak = 0
  let frameCount = 0
  let frameChannelSums = new Float64Array(channelCount)
  let samplePeak = 0
  let samplePeakAtSec = 0
  let crossSum = 0
  const openClipRun = new Array(channelCount).fill(null)

  function closeFrame() {
    frameEnergy.push(frameCount ? frameSum / frameCount : 0)
    framePeaks.push(framePeak)
    channelFrames.push(Array.from(frameChannelSums, (sum) => sum / Math.max(1, frameCount)))
    frameSum = 0
    framePeak = 0
    frameCount = 0
    frameChannelSums = new Float64Array(channelCount)
  }

  function push(channels) {
    const length = channels[0]?.length ?? 0
    if (!length) return
    const weighted = []
    for (let channel = 0; channel < channelCount; channel++) {
      const source = channels[channel] ?? channels[0]
      const first = new Float32Array(length)
      filterInto(source, first, filters[channel][0])
      const second = new Float32Array(length)
      filterInto(first, second, filters[channel][1])
      weighted.push(second)
    }
    for (let i = 0; i < length; i++) {
      let weightedSquare = 0
      let peak = 0
      for (let channel = 0; channel < channelCount; channel++) {
        const value = channels[channel]?.[i] ?? 0
        const absolute = Math.abs(value)
        if (absolute > peak) peak = absolute
        const stats = channelStats[channel]
        if (absolute > stats.peak) {
          stats.peak = absolute
          stats.peakAtSec = (framesSeen + i) / sampleRate
        }
        stats.sumSquares += value * value
        stats.sum += value
        stats.count++
        frameChannelSums[channel] += value * value
        if (absolute >= CLIP_LEVEL) {
          const run = openClipRun[channel]
          if (run) run.length++
          else openClipRun[channel] = { channel, startFrame: framesSeen + i, length: 1 }
        } else if (openClipRun[channel]) {
          clipRuns.push(openClipRun[channel])
          openClipRun[channel] = null
        }
        const transformed = weighted[channel][i]
        weightedSquare += (CHANNEL_WEIGHTS[channel] ?? 1) * transformed * transformed
      }
      if (channelCount >= 2) crossSum += (channels[0]?.[i] ?? 0) * (channels[1]?.[i] ?? 0)
      if (peak > samplePeak) {
        samplePeak = peak
        samplePeakAtSec = (framesSeen + i) / sampleRate
      }
      frameSum += weightedSquare
      frameCount++
      if (peak > framePeak) framePeak = peak
      if (frameCount >= frameSampleCount) closeFrame()
    }
    framesSeen += length
  }

  function finish() {
    if (frameCount > 0) closeFrame()
    for (let channel = 0; channel < channelCount; channel++) {
      if (openClipRun[channel]) {
        clipRuns.push(openClipRun[channel])
        openClipRun[channel] = null
      }
    }

    const blocks = []
    const momentary = []
    const channelRms = []
    for (let start = 0; start + BLOCK_FRAMES <= frameEnergy.length; start += HOP_FRAMES) {
      let energy = 0
      const perChannel = new Array(channelCount).fill(0)
      for (let offset = 0; offset < BLOCK_FRAMES; offset++) {
        const index = start + offset
        energy += frameEnergy[index]
        for (let channel = 0; channel < channelCount; channel++) {
          perChannel[channel] += channelFrames[index][channel]
        }
      }
      energy /= BLOCK_FRAMES
      blocks.push(energy)
      momentary.push(Number.isFinite(loudnessOf(energy)) ? round(loudnessOf(energy), 1) : -70)
      channelRms.push(perChannel.map((sum) => round(toDecibels(Math.sqrt(sum / BLOCK_FRAMES)), 1)))
    }
    // A tail shorter than one block still gets measured, so a two-second clip
    // is not reported as having no loudness at all.
    if (!blocks.length && frameEnergy.length) {
      const energy = frameEnergy.reduce((sum, value) => sum + value, 0) / frameEnergy.length
      blocks.push(energy)
      momentary.push(Number.isFinite(loudnessOf(energy)) ? round(loudnessOf(energy), 1) : -70)
      channelRms.push(Array.from({ length: channelCount }, (_, channel) => {
        const sum = channelFrames.reduce((total, frame) => total + frame[channel], 0) / channelFrames.length
        return round(toDecibels(Math.sqrt(sum)), 1)
      }))
    }

    const aboveAbsolute = blocks.filter((energy) => loudnessOf(energy) > ABSOLUTE_GATE_LUFS)
    const gatedMean = aboveAbsolute.length
      ? aboveAbsolute.reduce((sum, energy) => sum + energy, 0) / aboveAbsolute.length
      : 0
    const relativeGate = loudnessOf(gatedMean) + RELATIVE_GATE_LU
    const kept = blocks.filter((energy) => {
      const loudness = loudnessOf(energy)
      return loudness > ABSOLUTE_GATE_LUFS && loudness > relativeGate
    })
    const integrated = kept.length ? loudnessOf(kept.reduce((sum, energy) => sum + energy, 0) / kept.length) : null
    const ungated = blocks.length ? loudnessOf(blocks.reduce((sum, energy) => sum + energy, 0) / blocks.length) : null

    let shortTermMax = -Infinity
    let shortTermMaxAtSec = 0
    for (let index = 0; index < momentary.length; index++) {
      if (momentary[index] > shortTermMax) {
        shortTermMax = momentary[index]
        shortTermMaxAtSec = index * (HOP_FRAMES * FRAME_SEC)
      }
    }

    // The loudness range reuses these 10 ms frame energies: a 3 s short-term
    // window every 100 ms is the same K-weighted signal, not a second pass.
    const shortTermEnergies = []
    for (let start = 0; start + SHORT_TERM_FRAMES <= frameEnergy.length; start += SHORT_TERM_HOP_FRAMES) {
      let energy = 0
      for (let offset = 0; offset < SHORT_TERM_FRAMES; offset++) energy += frameEnergy[start + offset]
      shortTermEnergies.push(energy / SHORT_TERM_FRAMES)
    }
    const loudnessRange = loudnessRangeOf(shortTermEnergies)

    return {
      sampleRate,
      channelCount,
      frames: framesSeen,
      durationSec: round(framesSeen / sampleRate, 3),
      integratedLufs: integrated === null ? null : round(integrated, 1),
      ungatedLufs: ungated === null ? null : round(ungated, 1),
      blocks: blocks.length,
      blocksKept: kept.length,
      relativeGateLufs: Number.isFinite(relativeGate) ? round(relativeGate, 1) : null,
      shortTermMaxLufs: Number.isFinite(shortTermMax) ? shortTermMax : null,
      shortTermMaxAtSec: round(shortTermMaxAtSec, 2),
      loudnessRangeLu: loudnessRange.lu,
      loudnessRangeWindows: loudnessRange.windows,
      loudnessRangeGated: loudnessRange.gated,
      loudnessRangeGateLufs: loudnessRange.gateLufs,
      loudnessRangeReason: loudnessRange.reason,
      samplePeak,
      samplePeakDb: round(toDecibels(samplePeak), 2),
      samplePeakAtSec: round(samplePeakAtSec, 3),
      channels: channelStats.map((stats, channel) => ({
        name: channel === 0 ? 'L' : channel === 1 ? 'R' : `CH${channel + 1}`,
        peak: stats.peak,
        peakDb: round(toDecibels(stats.peak), 2),
        peakAtSec: round(stats.peakAtSec, 3),
        rmsDb: round(toDecibels(Math.sqrt(stats.sumSquares / Math.max(1, stats.count))), 2),
        dcOffset: round(stats.sum / Math.max(1, stats.count), 5),
      })),
      correlation: correlationOf(channelStats, crossSum),
      clipRuns: mergeClipRuns(clipRuns, sampleRate),
      envelope: framePeaks,
      blockEnergy: blocks,
      momentaryLufs: momentary,
      channelRmsDb: channelRms,
      hopSec: HOP_FRAMES * FRAME_SEC,
      frameSec: FRAME_SEC,
    }
  }

  return { push, finish }
}

/**
 * Group flat-topped stretches into regions.
 *
 * A clipped sine crosses the threshold once per half cycle, so raw runs are
 * counted in the hundreds for one audible problem; grouping runs that are less
 * than 5 ms apart turns that back into "here is where the waveform is flat".
 */
function mergeClipRuns(runs, sampleRate) {
  const gapFrames = Math.max(1, Math.round(0.005 * sampleRate))
  const byChannel = new Map()
  for (const run of runs) {
    const list = byChannel.get(run.channel) ?? []
    list.push(run)
    byChannel.set(run.channel, list)
  }
  const merged = []
  for (const [channel, list] of byChannel) {
    list.sort((left, right) => left.startFrame - right.startFrame)
    let current = null
    for (const run of list) {
      if (current && run.startFrame - (current.startFrame + current.length) <= gapFrames) {
        current.length = run.startFrame + run.length - current.startFrame
        current.samples += run.length
      } else {
        if (current) merged.push(current)
        current = { channel, startFrame: run.startFrame, length: run.length, samples: run.length }
      }
    }
    if (current) merged.push(current)
  }
  return merged
    .sort((left, right) => left.startFrame - right.startFrame)
    .map((run) => ({
      channel: run.channel === 0 ? 'L' : run.channel === 1 ? 'R' : `CH${run.channel + 1}`,
      startSec: round(run.startFrame / sampleRate, 3),
      seconds: round(run.length / sampleRate, 4),
      samples: run.samples,
      mergedFrom: run.samples === run.length ? 1 : null,
    }))
}

function correlationOf(channelStats, crossSum) {  if (channelStats.length < 2) return null
  const denominator = Math.sqrt(channelStats[0].sumSquares * channelStats[1].sumSquares)
  if (!(denominator > 0)) return null
  return round(crossSum / denominator, 3)
}

/**
 * Measure whole in-memory channels, optionally only a time range.
 *
 * The chunk size only bounds the temporary filter buffers; the result does not
 * depend on it, which is what lets streaming and in-memory paths agree.
 */
export function measureChannels(channels, sampleRate, { fromSec = 0, toSec = null } = {}) {
  const total = channels[0]?.length ?? 0
  const start = Math.max(0, Math.min(total, Math.round(fromSec * sampleRate)))
  const end = toSec === null ? total : Math.max(start, Math.min(total, Math.round(toSec * sampleRate)))
  const meter = createMeter({ sampleRate, channelCount: channels.length })
  const chunk = Math.max(1, Math.round(sampleRate * 5))
  for (let offset = start; offset < end; offset += chunk) {
    const stop = Math.min(end, offset + chunk)
    meter.push(channels.map((channel) => channel.subarray(offset, stop)))
  }
  const measured = meter.finish()
  return { ...measured, fromSec: round(start / sampleRate, 3), toSec: round(end / sampleRate, 3) }
}

/**
 * True peak by 4× oversampling, computed only around the loudest samples.
 *
 * A full 4× pass over a quarter-hour costs seconds and changes nothing on a
 * signal that never comes near full scale, so the regions worth checking are
 * collected first. The answer is an estimate either way, and the report calls
 * it one — it is not a measured sample value.
 */
export function estimateTruePeak(channels, sampleRate, { samplePeak, maxRegions = 16 } = {}) {
  const peak = Number.isFinite(samplePeak) ? samplePeak : 0
  if (!(peak > 0)) return { truePeakDb: null, method: 'silent' }
  if (peak < 0.5) {
    // Below -6 dBFS an intersample peak cannot plausibly reach full scale.
    return { truePeakDb: round(toDecibels(peak), 2), method: 'sample-peak-only' }
  }
  const frames = channels[0]?.length ?? 0
  const threshold = peak * 0.85
  const regions = []
  for (let channel = 0; channel < channels.length; channel++) {
    const samples = channels[channel]
    if (!samples) continue
    for (let i = 0; i < frames; i++) {
      if (Math.abs(samples[i]) < threshold) continue
      const last = regions[regions.length - 1]
      if (last && last.channel === channel && i - last.end <= 32) last.end = i
      else regions.push({ channel, start: Math.max(0, i - 1), end: i + 1 })
      if (regions.length >= maxRegions) break
    }
    if (regions.length >= maxRegions) break
  }
  let best = peak
  for (const region of regions) {
    const samples = channels[region.channel]
    for (let i = region.start; i < region.end; i++) {
      for (let phase = 1; phase < 4; phase++) {
        let sum = 0
        for (let tap = 0; tap < 33; tap++) {
          const index = i + tap - 16
          if (index < 0 || index >= frames) continue
          sum += samples[index] * sincWeight(tap - 16 - phase / 4)
        }
        const value = Math.abs(sum)
        if (value > best) best = value
      }
    }
  }
  return { truePeakDb: round(toDecibels(best), 2), method: '4x-oversampled' }
}

function sincWeight(distance) {
  const cutoff = 0.94
  const arg = Math.PI * distance * cutoff
  const sinc = arg === 0 ? 1 : Math.sin(arg) / arg
  const window = Math.abs(distance) >= 16 ? 0
    : 0.42 + 0.5 * Math.cos((Math.PI * distance) / 16) + 0.08 * Math.cos((2 * Math.PI * distance) / 16)
  return sinc * window
}

/**
 * Silence runs from the 10 ms envelope.
 *
 * `thresholdDb` is the only interpretation knob: digital zeros and a quiet room
 * both count as silence here, and the report states the threshold instead of
 * calling the second one "nothing".
 *
 * The bridge between two quiet stretches is deliberately tiny: it exists so a
 * single stray frame does not split one silence in two. Anything longer is real
 * sound — a 200 ms burst inside silence must not disappear into it.
 */
export function findSilenceRuns(peaks, { thresholdDb = -60, minSec = 0.5, mergeGapSec = 0.03, frameSec = FRAME_SEC } = {}) {
  const threshold = Math.pow(10, thresholdDb / 20)
  const runs = []
  let current = null
  for (let index = 0; index < peaks.length; index++) {
    const quiet = !(peaks[index] > threshold)
    if (quiet) {
      if (!current) current = { startFrame: index, endFrame: index + 1 }
      else current.endFrame = index + 1
    } else if (current) {
      runs.push(current)
      current = null
    }
  }
  if (current) runs.push(current)
  const merged = []
  for (const run of runs) {
    const previous = merged[merged.length - 1]
    if (previous && (run.startFrame - previous.endFrame) * frameSec <= mergeGapSec) previous.endFrame = run.endFrame
    else merged.push({ ...run })
  }
  return merged
    .map((run) => ({
      startSec: round(run.startFrame * frameSec, 2),
      endSec: round(run.endFrame * frameSec, 2),
      seconds: round((run.endFrame - run.startFrame) * frameSec, 2),
    }))
    .filter((run) => run.seconds >= minSec)
}

/**
 * Isolated spikes: a short burst far louder than its surroundings.
 *
 * These are candidates, not verdicts. A click, a dropped sample and a snare hit
 * all look like this; the report gives the time and says what it might be.
 */
export function findTransients(peaks, { frameSec = FRAME_SEC, windowFrames = 15, riseDb = 20, maxResults = 12 } = {}) {
  if (!peaks.length) return []
  const levels = peaks.map((value) => toDecibels(value))
  // A silent neighbour is a floor, not a missing sample: dropping those frames
  // made a click in the middle of silence invisible.
  const floor = -120
  const candidates = []
  for (let index = 0; index < levels.length; index++) {
    const level = levels[index]
    if (!(level > -50)) continue
    const neighbours = []
    for (let offset = -windowFrames; offset <= windowFrames; offset++) {
      if (Math.abs(offset) <= 2) continue
      const other = index + offset
      if (other < 0 || other >= levels.length) continue
      neighbours.push(Number.isFinite(levels[other]) ? levels[other] : floor)
    }
    if (neighbours.length < 6) continue
    neighbours.sort((left, right) => left - right)
    const median = neighbours[Math.floor(neighbours.length / 2)]
    const rise = level - median
    if (rise < riseDb) continue
    candidates.push({ atSec: round(index * frameSec, 3), levelDb: round(level, 1), riseDb: round(rise, 1) })
  }
  const picked = []
  for (const candidate of candidates.sort((left, right) => right.riseDb - left.riseDb)) {
    if (picked.some((kept) => Math.abs(kept.atSec - candidate.atSec) < 0.05)) continue
    picked.push(candidate)
    if (picked.length >= maxResults) break
  }
  return picked.sort((left, right) => left.atSec - right.atSec)
}

/** Per-channel balance and mono compatibility, as numbers plus a plain reading. */
export function describeChannels(measured) {
  const left = measured.channels?.[0]
  const right = measured.channels?.[1]
  if (!left || !right) return null
  const balanceDb = round(left.rmsDb - right.rmsDb, 1) || 0
  const silentChannel = left.peak < 0.001 && right.peak >= 0.001
    ? 'L'
    : right.peak < 0.001 && left.peak >= 0.001
      ? 'R'
      : null
  return {
    balanceDb,
    silentChannel,
    louder: Math.abs(balanceDb) < 1 ? 'balanced' : balanceDb > 0 ? 'L' : 'R',
    correlation: measured.correlation,
  }
}

export const __loudnessTest = {
  CLIP_LEVEL, FRAME_SEC, BLOCK_FRAMES, HOP_FRAMES, SHORT_TERM_FRAMES, SHORT_TERM_HOP_FRAMES,
  loudnessOf, loudnessRangeOf,
}
