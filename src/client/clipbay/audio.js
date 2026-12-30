/**
 * Playback (plan M5.3).
 *
 * The rule that shapes this file: playback must use the same parameters the
 * renderer uses (plan M5, "预览与导出必须用同一套参数语义"). So gain is
 * `item.gainDb`, pan is `item.pan`, mute and solo resolve the same way, and fades
 * come from the same fadeInSec/fadeOutSec. A track contributes only mute and
 * solo (improvement plan 03, I-41) — it has no fader, pan or chain of its own.
 *
 * One AudioContext clock drives every clip: each `start()` is scheduled against
 * a single `startedAt` timestamp, so clips cannot drift apart the way separate
 * timers would. The playhead only samples that clock.
 *
 * Materials are decoded lazily and one at a time; a 15-minute stereo material is
 * ~346 MB as Float32, so nothing is preloaded (spec §14.1).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { API } from '../api.js'
import { buildDuckCurve, needsTail } from '../../audio/fx.js'
import { envelopeAt } from '../../project/envelopes.js'
import { clipMixGain, contentEnd, dbToGain, fadeGainAt, itemParams, masterParams, panGains, playbackStart, resolveTrackGain, toStereoChannels } from './mix-params.js'
import { applyDuckCurve, buildFxChain, chainPitch, chainStructureKey, ensureReverbWorklet, stretchBuffer, updateFxChain } from './fx-nodes.js'

/**
 * Resolution of a ducking curve in the preview: 50 points a second.
 *
 * The renderer walks its envelope sample by sample; the preview schedules a
 * `setValueCurveAtTime` and lets the node interpolate. At 20 ms per point the
 * difference is far below what an ear resolves on a several-second envelope, and
 * a fifteen-minute project costs 45k floats instead of 43M.
 */
const DUCK_POINTS_PER_SEC = 50

/**
 * How long a clip's reverb is allowed to ring past its own end in the preview.
 *
 * The renderer pads by the same two seconds (see `TAIL_SEC` in project/render.js).
 * The two must agree, or the person hears a tail that the export does not have —
 * which is the class of defect this file exists to prevent.
 */
const PREVIEW_TAIL_SEC = 2

/**
 * Where the reverb worklet bundle lives on the host.
 *
 * It cannot go inside the main bundle — a worklet is fetched by URL and runs on
 * the audio thread — so the build writes it as a second entry point and the host
 * serves it from `/clipbay/worklet`. Same origin, so `addModule` needs no CORS.
 */
const WORKLET_URL = `${API}/clipbay/worklet`

/**
 * The sidechain *envelope* — not a finished curve — for ducking.
 *
 * The parameters of a duck (target, threshold, attack, release) live on the
 * effect, not on the track, so the envelope is measured once per source track and
 * each duck turns it into a curve with its own numbers. Returning a curve here
 * would have meant one source track could only ever have one duck.
 *
 * The renderer sums that track's clips and runs `monoEnvelope` sample by sample;
 * this does the same thing coarser (DUCK_POINTS_PER_SEC). What the ear reads is
 * "the voice is present here", not the sample-accurate shape of the envelope.
 */
export function sidechainEnvelope(project, trackId, cache) {
  const track = (project?.tracks ?? []).find((entry) => entry.id === trackId)
  if (!track) return null
  return sidechainEnvelopeOf(track, cache)
}

async function sidechainEnvelopeOf(track, cache) {
  let end = 0
  const clips = []
  for (const item of track.items ?? []) {
    if (item.muted) continue
    const lengthSec = Math.max(0, Number(item.outSec) - Number(item.inSec))
    if (!(lengthSec > 0)) continue
    clips.push({ item, lengthSec })
    end = Math.max(end, (Number(item.startSec) || 0) + lengthSec)
  }
  if (clips.length === 0 || !(end > 0)) return null
  const points = Math.max(2, Math.ceil(end * DUCK_POINTS_PER_SEC))
  const envelope = new Float32Array(points)
  for (const { item, lengthSec } of clips) {
    let buffer
    try {
      buffer = await cache.get(item.material)
    } catch {
      continue
    }
    const params = itemParams(item, { muted: false })
    const startSec = Number(item.startSec) || 0
    const startPoint = Math.max(0, Math.floor(startSec * DUCK_POINTS_PER_SEC))
    const inFrames = Math.max(0, Math.round((Number(item.inSec) || 0) * buffer.sampleRate))
    const limit = Math.min(buffer.length, inFrames + Math.round(lengthSec * buffer.sampleRate))
    const step = Math.max(1, Math.round(buffer.sampleRate / DUCK_POINTS_PER_SEC))
    const raw = []
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) raw.push(buffer.getChannelData(channel))
    const channels = toStereoChannels(raw) ?? [new Float32Array(0), new Float32Array(0)]
    const left = channels[0]
    const right = channels[1] ?? channels[0]
    const gainPoints = item.envelopes?.gainDb
    for (let point = 0; startPoint + point < points; point++) {
      const localSec = (startPoint + point) / DUCK_POINTS_PER_SEC - startSec
      if (localSec < 0 || localSec >= lengthSec) continue
      const from = inFrames + Math.round(localSec * buffer.sampleRate)
      if (from >= limit) break
      const to = Math.min(limit, from + step)
      let peak = 0
      for (let i = from; i < to; i++) {
        const l = Math.abs(left[i])
        const r = Math.abs(right[i])
        if (l > peak) peak = l
        if (r > peak) peak = r
      }
      // Match the renderer sidechain: static gain, relative gain envelope, fades.
      const fade = fadeGainAt(localSec, lengthSec, params.fadeInSec, params.fadeOutSec)
      peak *= params.gain * dbToGain(envelopeOffset(gainPoints, localSec)) * fade
      if (peak > envelope[startPoint + point]) envelope[startPoint + point] = peak
    }
  }
  return envelope
}

/** Time constant for a live gain move: short enough to feel immediate, long
 * enough that a step does not click. `setTargetAtTime` reaches ~95% in 3τ. */
export const TARGET_TAU_SEC = 0.01

/**
 * Points per second for scheduled curves (fades and envelopes).
 *
 * The renderer walks its curve frame by frame; the preview hands WebAudio a
 * curve and the node interpolates between evenly spaced samples. 200 samples
 * per second is a 5 ms spacing — far below what an ear resolves on a fade or
 * a gain/pan automation ramp.
 */
const FADE_CURVE_POINTS_PER_SEC = 200
export const ENVELOPE_CURVE_POINTS_PER_SEC = 200

/**
 * Relative envelope offset at clip-local timeline seconds (0 when absent or
 * empty). Delegates to the shared envelope module; keeps an identical inline
 * fallback for legacy unit tests that concatenate audio.js without imports.
 */
export function envelopeOffset(points, timeSec) {
  if (typeof envelopeAt === 'function') return envelopeAt(points, timeSec)
  if (!Array.isArray(points) || points.length === 0) return 0
  const t = Number(timeSec)
  if (!Number.isFinite(t)) return 0
  const first = points[0]
  const last = points[points.length - 1]
  if (t <= first.timeSec) return Number(first.value)
  if (t >= last.timeSec) return Number(last.value)
  for (let i = 1; i < points.length; i++) {
    if (points[i].timeSec >= t) {
      const a = points[i - 1]
      const b = points[i]
      return Number(a.value) + (Number(b.value) - Number(a.value)) * ((t - a.timeSec) / (b.timeSec - a.timeSec))
    }
  }
  return Number(last.value)
}

/** Effective pan (static plus relative pan envelope, clamped once) at clip-local sec. */
export function itemPanAt(item, clipLocalSec) {
  const pan = (Number(item?.pan) || 0) + envelopeOffset(item?.envelopes?.pan, clipLocalSec)
  return Math.max(-1, Math.min(1, pan))
}

/**
 * Sample a curve of `count` points across `[startLocalSec, startLocalSec + spanSec]`
 * of a clip-local envelope. Exposed for tests and live rescheduling.
 */
export function envelopeWindow(points, startLocalSec, spanSec, count) {
  const total = Math.max(2, Math.round(count))
  const out = new Float32Array(total)
  const span = Math.max(0, Number(spanSec) || 0)
  for (let i = 0; i < total; i++) out[i] = envelopeOffset(points, startLocalSec + (i / (total - 1)) * span)
  return out
}

/**
 * Schedule one relative pan envelope onto left/right equal-power gains from
 * clip-local timeline `startLocalSec` over `spanSec` timeline seconds. With no
 * envelope points, holds the static `basePan` pair.
 */
export function schedulePanEnvelope(leftParam, rightParam, {
  points, basePan = 0, startLocalSec = 0, spanSec = 0, when, pointsPerSecond = ENVELOPE_CURVE_POINTS_PER_SEC,
} = {}) {
  if (!leftParam || !rightParam || !(spanSec > 0)) return
  const count = Math.max(2, Math.min(16384, Math.ceil(spanSec * pointsPerSecond) + 1))
  const hasPoints = Array.isArray(points) && points.length > 0
  const leftValues = new Float32Array(count)
  const rightValues = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const local = startLocalSec + (i / (count - 1)) * spanSec
    const pan = hasPoints ? itemPanAt({ pan: basePan, envelopes: { pan: points } }, local) : Math.max(-1, Math.min(1, Number(basePan) || 0))
    const [gl, gr] = panGains(pan)
    leftValues[i] = gl
    rightValues[i] = gr
  }
  leftParam.cancelScheduledValues?.(when)
  rightParam.cancelScheduledValues?.(when)
  leftParam.setValueCurveAtTime(leftValues, when, spanSec)
  rightParam.setValueCurveAtTime(rightValues, when, spanSec)
}

/**
 * Shape fades and the relative gain envelope onto one gain node.
 *
 * Both multiply: `fade(materialT) * dbToGain(envelopeOffset(clipLocalSec))`,
 * matching render.js where the gain envelope sits with the static gain and
 * fades. `startLocalSec` is the clip-local timeline offset of the playhead
 * (envelope domain, 0..outSec-inSec); `startMaterialSec` is the material offset
 * (fade domain, `startLocalSec * speed`).
 */
export function scheduleClipGainCurve(gain, when, durationSec, {
  startLocalSec = 0,
  startMaterialSec = 0,
  totalMaterialSec,
  fadeInSec = 0,
  fadeOutSec = 0,
  gainEnvelope,
  speed = 1,
  pointsPerSecond = FADE_CURVE_POINTS_PER_SEC,
} = {}) {
  if (!gain || !(durationSec > 0)) return
  const rate = Number(speed) > 0 ? Number(speed) : 1
  const total = Number.isFinite(totalMaterialSec) && totalMaterialSec > 0
    ? totalMaterialSec
    : startMaterialSec + durationSec * rate
  const hasEnvelope = Array.isArray(gainEnvelope) && gainEnvelope.length > 0
  const valueAt = (t) => {
    const fade = fadeGainAt(startMaterialSec + t * rate, total, fadeInSec, fadeOutSec)
    return hasEnvelope ? fade * dbToGain(envelopeOffset(gainEnvelope, startLocalSec + t)) : fade
  }
  if (typeof gain.cancelAndHoldAtTime === 'function') gain.cancelAndHoldAtTime(when)
  else gain.cancelScheduledValues?.(when)

  // Dense curves only over the fade regions (so a 2s fade on a 10-minute clip
  // still gets ~400 points). Overlapping fades merge into one window so the
  // product curve is scheduled intact. The constant middle is held at unity.
  const inEnd = fadeInSec > 0 ? Math.max(0, Math.min(durationSec, (fadeInSec - startMaterialSec) / rate)) : 0
  const outStart = fadeOutSec > 0 ? Math.max(0, Math.min(durationSec, (total - fadeOutSec - startMaterialSec) / rate)) : durationSec
  const windows = outStart < inEnd
    ? [[0, Math.max(inEnd, outStart)]]
    : [[0, inEnd], [outStart, durationSec]].filter(([a, b]) => b - a > 1e-6)
  if (windows.length === 0) {
    gain.setValueAtTime(valueAt(0), when)
    return
  }
  if (windows[0][0] > 0) gain.setValueAtTime(valueAt(0), when)
  for (const [a, b] of windows) {
    const span = b - a
    const count = Math.max(2, Math.min(16384, Math.ceil(span * pointsPerSecond) + 1))
    const values = new Float32Array(count)
    for (let i = 0; i < count; i++) values[i] = valueAt(a + (i / (count - 1)) * span)
    gain.setValueCurveAtTime(values, when + a, span)
  }
}

/**
 * Schedule relative gain and pan envelope nodes over `[when, when + spanSec]`
 * starting at clip-local timeline second `startLocalSec`. Pure in its writes so
 * initial scheduling and live edits share one code path.
 */
export function scheduleClipEnvelopeStages({ envGain, panLeft, panRight }, { item, spanSec, startLocalSec = 0, when }) {
  if (!(spanSec > 0)) return
  const gainPoints = item?.envelopes?.gainDb
  const hasGainPoints = Array.isArray(gainPoints) && gainPoints.length > 0
  const gainParam = envGain?.gain
  if (gainParam) {
    if (typeof gainParam.cancelAndHoldAtTime === 'function') gainParam.cancelAndHoldAtTime(when)
    else gainParam.cancelScheduledValues?.(when)
    if (hasGainPoints) {
      const count = Math.max(2, Math.min(16384, Math.ceil(spanSec * ENVELOPE_CURVE_POINTS_PER_SEC) + 1))
      const values = new Float32Array(count)
      for (let i = 0; i < count; i++) {
        const local = startLocalSec + (i / (count - 1)) * spanSec
        values[i] = dbToGain(envelopeOffset(gainPoints, local))
      }
      gainParam.setValueCurveAtTime(values, when, spanSec)
    } else {
      gainParam.setValueAtTime(1, when)
    }
  }
  const panPoints = item?.envelopes?.pan
  if (Array.isArray(panPoints) && panPoints.length > 0) {
    schedulePanEnvelope(panLeft?.gain, panRight?.gain, {
      points: panPoints, basePan: item?.pan, startLocalSec, spanSec, when,
    })
  } else {
    const [gl, gr] = panGains(item?.pan)
    if (typeof panLeft?.gain?.cancelAndHoldAtTime === 'function') { panLeft.gain.cancelAndHoldAtTime(when); panRight?.gain?.cancelAndHoldAtTime?.(when) } else { panLeft?.gain?.cancelScheduledValues?.(when); panRight?.gain?.cancelScheduledValues?.(when) }
    panLeft?.gain?.setValueAtTime(gl, when)
    panRight?.gain?.setValueAtTime(gr, when)
  }
}

/**
 * The gain of one clip right now: track gain times clip gain, or zero when the
 * clip or its track is muted. Reading it from the live project is what makes a
 * fader move audible without restarting playback.
 */
export function mixedGain(project, trackId, itemId) {
  const tracks = project?.tracks ?? []
  const anySolo = tracks.some((track) => track.solo)
  const track = tracks.find((entry) => entry.id === trackId)
  const item = track?.items?.find((entry) => entry.id === itemId)
  return clipMixGain(track, item, anySolo)
}

/**
 * Pure source-play plan for a scheduled clip entry: where to start in the
 * playback buffer and how long (timeline seconds and buffer seconds) to play.
 * Stops at the clip content end — the chain decays from silence downstream.
 */
export function planSourceSpan(entry, { bufferDuration, stretchDuration } = {}) {
  const stretch = Number(entry?.stretch) > 0 ? Number(entry.stretch) : 1
  const playbackRate = Number(entry?.playbackRate) > 0 ? Number(entry.playbackRate) : 1
  const sourceIn = Math.max(0, Number(entry?.inSec) || 0)
  const dur = Number(stretch !== 1 ? stretchDuration : bufferDuration)
  const playOffset = stretch !== 1 ? sourceIn / stretch : sourceIn
  const maxTimelineFromBuffer = Number.isFinite(dur) ? Math.max(0, (dur - playOffset) / playbackRate) : 0
  const entryDuration = Math.max(0, Number(entry?.duration) || 0)
  const audibleSec = Math.max(0, Math.min(entryDuration, maxTimelineFromBuffer))
  return { playOffset, playbackRate, audibleSec, playSpanBuffer: audibleSec * playbackRate }
}

/**
 * Build the clips to schedule. Pure, so the numbers can be checked without an
 * AudioContext.
 *
 * `fromSec` is where playback begins; a clip that already ended is dropped, and
 * one that started earlier is entered mid-way (its in-point advances) so a
 * playhead landing inside a clip sounds correct.
 *
 * A silent clip is still scheduled, with a gain of zero. That is deliberate:
 * muting or un-soloing a track while it plays has to become audible immediately,
 * and a clip that was never scheduled has no node to turn back up.
 */
export function scheduleClips(project, fromSec = 0) {
  const start = Math.max(0, Number(fromSec) || 0)
  const tracks = project?.tracks ?? []
  const anySolo = tracks.some((track) => track.solo)
  const out = []
  for (const track of tracks) {
    const trackGain = resolveTrackGain(track, anySolo)
    for (const item of track.items ?? []) {
      const length = Math.max(0, Number(item.outSec) - Number(item.inSec))
      if (!(length > 0)) continue
      const clipStart = Number(item.startSec) || 0
      if (clipStart + length <= start) continue

      // A pitch effect changes how much *material* a second of the timeline
      // covers, so the playhead's position inside the clip has to be converted
      // into material seconds before it can become a source offset. Without it a
      // 2× clip resumed half-way played material from the halfway point of its
      // *slot* instead of from twice that far in — the person heard again what
      // they had just heard, and the clip ended late (measured against the
      // renderer, which always starts from `inSec`).
      const { factor, stretch, playbackRate } = chainPitch(item.fx)
      const speed = factor > 0 ? factor : 1
      const skipped = Math.max(0, start - clipStart)
      const sourceSkipped = Math.min(length, skipped * speed)
      const sourceDuration = length - sourceSkipped
      // The material is already used up: what is left of the slot is the silence
      // the renderer pads with, so there is nothing to schedule.
      if (!(sourceDuration > 0)) continue

      const params = itemParams(item, track)
      const itemGain = item.muted ? 0 : params.gain
      out.push({
        itemId: item.id,
        trackId: track.id,
        material: item.material,
        when: Math.max(0, clipStart - start),
        // The slot, in timeline seconds: the playhead and the clip's place on the
        // timeline are described in these, and a speed change must not move it.
        duration: length - skipped,
        // The part of the material that is still ahead, in material seconds, and
        // where it starts. `duration / speed` is how long it takes to play.
        sourceDuration,
        speed,
        stretch,
        alignPitch: item.fx?.some(fx => fx.type === 'pitch' && fx.preserveTempo === true),
        playbackRate,
        inSec: (Number(item.inSec) || 0) + sourceSkipped,
        // The two factors are kept apart as well as multiplied: the graph applies
        // them on separate nodes so a track fader never overwrites a clip fade.
        trackGain,
        itemGain,
        gain: trackGain * itemGain,
        pan: params.pan,
        // Fades are shaped on the material (the renderer applies them before its
        // speed change), so the part already played is taken off in material
        // seconds as well.
        fadeInSec: Math.max(0, params.fadeInSec - sourceSkipped),
        fadeOutSec: Math.min(params.fadeOutSec, sourceDuration),
        // Full slot and clip-local envelope anchors: envelope timeSec counts
        // timeline seconds from the clip start (not from the playhead).
        length,
        startLocalSec: skipped,
        gainEnvelope: item.envelopes?.gainDb,
        panEnvelope: item.envelopes?.pan,
        tailSec: needsTail(item.fx) ? PREVIEW_TAIL_SEC : 0,
      })
    }
  }
  return out.sort((a, b) => a.when - b.when || a.itemId.localeCompare(b.itemId))
}

/** How long the scheduled set lasts, in seconds. */
export function scheduledLength(entries) {
  let end = 0
  for (const entry of entries) end = Math.max(end, entry.when + entry.duration)
  return end
}

function materialUrl(root, projectId, materialId) {
  if (materialId.startsWith('svc:')) return API + '/clipbay/svc/audio?' + new URLSearchParams({root,project:projectId,token:materialId.slice(4)})
  return `${API}/clipbay/media?root=${encodeURIComponent(root)}&project=${encodeURIComponent(projectId)}&id=${encodeURIComponent(materialId)}`
}

/**
 * Decode once per material and keep it while the panel lives.
 *
 * Mono material is up-mixed to stereo here, before it reaches the graph, because
 * the graph splits two channels by hand to reproduce the renderer's pan law. A
 * mono buffer handed to `ChannelSplitter(2)` fills output 0 only — WebAudio's
 * up-mix rule, not ours — so every narration line (TTS writes mono WAVs) played
 * out of the left speaker alone while the export was correctly centred. Measured
 * in the browser before the fix: left −6 dB, right −180 dB.
 *
 * `toStereoChannels` is the same function the renderer uses, so this cannot drift
 * into two different up-mix rules the way the pan law once did.
 */
function createBufferCache(context, root, projectId) {
  const buffers = new Map()
  const pending = new Map()
  /** Wrap a decoded buffer as stereo when it is not already. */
  const asStereo = (buffer) => {
    if (buffer.numberOfChannels === 2) return buffer
    const channels = []
    for (let index = 0; index < buffer.numberOfChannels; index++) channels.push(buffer.getChannelData(index))
    const [left, right] = toStereoChannels(channels)
    const stereo = context.createBuffer(2, left.length, buffer.sampleRate)
    stereo.copyToChannel(left, 0)
    stereo.copyToChannel(right, 1)
    return stereo
  }
  return {
    get(materialId) {
      if (materialId.startsWith('svc:')) {
        for (const id of buffers.keys()) if (id.startsWith('svc:') && id !== materialId) buffers.delete(id)
      }
      if (buffers.has(materialId)) return Promise.resolve(buffers.get(materialId))
      if (pending.has(materialId)) return pending.get(materialId)
      const request = fetch(materialUrl(root, projectId, materialId))
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          return response.arrayBuffer()
        })
        .then((data) => context.decodeAudioData(data))
        .then(asStereo)
        .then((buffer) => {
          buffers.set(materialId, buffer)
          pending.delete(materialId)
          return buffer
        })
        .catch((error) => {
          pending.delete(materialId)
          throw error
        })
      pending.set(materialId, request)
      return request
    },
  }
}

/** Transport for one project: play, pause, seek, and a sampled playhead. */
export function usePlayback(root, projectId, clicks) {
  const [playing, setPlaying] = useState(false)
  const [preparing, setPreparing] = useState(false)
  const [positionSec, setPositionSec] = useState(0)
  const [error, setError] = useState('')

  // One place moves the playhead, so the ref and the state cannot disagree.
  const setPositionEverywhere = useCallback((value) => {
    const next = Math.max(0, Number(value) || 0)
    lastPositionRef.current = next
    setPositionSec(next)
  }, [])

  const contextRef = useRef(null)
  const cacheRef = useRef(null)
  // 保持音高 needs the material stretched before it can be played at 1×, which
  // costs a pass over the whole buffer. Keyed by material and factor, and capped:
  // a fifteen-minute stereo material is ~346 MB, and holding every factor the
  // person tried would be a memory leak with a play button.
  const stretchRef = useRef(new Map())
  const sourcesRef = useRef([])
  const masterRef = useRef(null)
  // The bus chain outlives the clips: an EQ move has to reach nodes that belong
  // to the whole mix, not to one clip. Tracks themselves hold no chain any more
  // (improvement plan 03, I-41), so this is the only bus there is.
  const masterChainRef = useRef(null)
  // Source-track envelopes measured for ducking in the current play; kept so
  // live parameter edits can re-schedule duck curves without re-decoding audio.
  const sidechainEnvelopesRef = useRef(new Map())
  const applyMixRef = useRef(null)
  const masterDuckKeyRef = useRef('')
  const sidechainSourceKeyRef = useRef('')
  const hasWorkletRef = useRef(false)
  const startedAtRef = useRef(0)
  const fromRef = useRef(0)
  const lastPositionRef = useRef(0)
  const frameRef = useRef(0)
  const projectRef = useRef(null)
  const tokenRef = useRef(0)
  // `startedAtRef > 0` is not a reliable "is playing" test: a fresh AudioContext
  // starts at currentTime 0, so the first play of a session records 0 and a seek
  // would take the paused path. This ref is the honest flag.
  const playingRef = useRef(false)
  // `seek` is defined before `play` (it is the simpler of the two), but a seek
  // during playback has to restart the schedule, so it needs the latest `play`.
  const playRef = useRef(null)

  const ensureContext = useCallback(() => {
    if (!contextRef.current) {
      const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext
      if (!Ctor) throw new Error('this browser has no WebAudio')
      contextRef.current = new Ctor()
      cacheRef.current = createBufferCache(contextRef.current, root, projectId)
    }
    return contextRef.current
  }, [root, projectId])

  const stopSources = useCallback(() => {
    clicks?.stop()
    for (const node of sourcesRef.current) {
      try { node.source.stop() } catch { /* already ended */ }
      for (const key of ['source', 'fade', 'itemLevel', 'envGain', 'splitter', 'panLeft', 'panRight', 'merger']) {
        try { node[key]?.disconnect() } catch { /* already gone */ }
      }
      node.clipChain?.dispose()
    }
    sourcesRef.current = []
    masterChainRef.current?.dispose()
    masterChainRef.current = null
    try { masterRef.current?.disconnect() } catch { /* already gone */ }
    masterRef.current = null
    if (frameRef.current) {
      cancelAnimationFrame(frameRef.current)
      frameRef.current = 0
    }
  }, [])

  const pause = useCallback(() => {
    // Take the playhead from the last sampled frame, not by recomputing from the
    // clock: `stopSources` clears the anchor, and a recomputation that ran after
    // it would land on zero and lose where the user stopped.
    const at = lastPositionRef.current
    tokenRef.current++
    stopSources()
    startedAtRef.current = 0
    playingRef.current = false
    fromRef.current = at
    setPreparing(false)
    setPlaying(false)
    setPositionEverywhere(at)
  }, [setPositionEverywhere, stopSources])

  const seek = useCallback((seconds) => {
    const next = Math.max(0, Number(seconds) || 0)
    // While the transport runs, moving the playhead has to move the sound too.
    // The old schedule kept playing, and the clock — which counts from the play
    // start — added the elapsed time on top of the new position, so a click at
    // 0:30 after 25s of playback showed 0:57 and pushed the picture past its end
    // (improvement plan 05). Restarting the schedule resets both.
    if (playingRef.current && contextRef.current && playRef.current) {
      void playRef.current(next, { wrap: false })
      return
    }
    fromRef.current = next
    setPositionEverywhere(next)
  }, [setPositionEverywhere])

  const play = useCallback(async (fromSeconds, { wrap = true, until = Infinity, onEnd } = {}) => {
    const project = projectRef.current
    if (!project) return
    let context
    try {
      context = ensureContext()
    } catch (caught) {
      setError(caught.message)
      return
    }
    const token = ++tokenRef.current
    stopSources()
    if (context.state === 'suspended') await context.resume()
    if (tokenRef.current !== token) return
    setPreparing(false)

    const asked = Math.max(0, fromSeconds === undefined ? fromRef.current : Number(fromSeconds) || 0)
    // A press at or past the end replays from the start. Without this the
    // schedule below comes back empty and the button just blinked — see
    // `playbackStart` for why that hit every second press, not an odd one.
    // A seek is different: it must land where the person clicked, so it clamps
    // to the content end instead of wrapping to zero (improvement plan 05).
    const start = wrap ? playbackStart(project, asked) : Math.min(asked, contentEnd(project))
    const entries = scheduleClips(project, start)
    fromRef.current = start
    setPositionEverywhere(start)

    if (entries.length === 0) {
      playingRef.current = false
      setPlaying(false)
      return
    }

    playingRef.current = true
    // Decode grid projects before starting their clock. Otherwise slow media can
    // arrive several beats after the first click, or after other tracks started.
    const prepared = new Map()
    if (project.musicGrid) {
      setPreparing(true)
      setPlaying(true)
      for (const { material } of entries) {
        if (prepared.has(material)) continue
        try { prepared.set(material, await cacheRef.current.get(material)) }
        catch { prepared.set(material, null) }
        if (tokenRef.current !== token) return
      }
    }
    const master = context.createGain()
    // The master is the frozen normalisation plus the person's fader, exactly as
    // the renderer applies it (spec §10.2). Hard-coding 1 here was why a bus
    // fader move was audible nowhere until the export came out different.
    master.gain.value = masterParams(project).gain
    masterRef.current = master

    // Effects need the reverb worklet, and loading it is async: do it once, up
    // front, so the graph is built in one synchronous pass below.
    const anyFx = Boolean(project.masterFx?.length)
      || project.tracks.some((track) => (track.items ?? []).some((item) => item.fx?.length))
    const hasWorklet = anyFx ? Boolean(await ensureReverbWorklet(context, [WORKLET_URL])) : false
    if (tokenRef.current !== token) return

    // Same order as the renderer: master gain first, then the bus chain.
    hasWorkletRef.current = hasWorklet
    const masterChain = buildFxChain(context, project.masterFx, { hasWorklet })
    masterChainRef.current = masterChain
    if (masterChain) {
      master.connect(masterChain.input)
      masterChain.output.connect(context.destination)
    } else {
      master.connect(context.destination)
    }

    // Ducking reads another track's level, so those envelopes have to exist
    // before any chain is scheduled.
    const sidechainEnvelopes = new Map()
    const loadDuckEnvelope = async (trackId) => {
      if (sidechainEnvelopes.has(trackId)) return sidechainEnvelopes.get(trackId)
      const envelope = await sidechainEnvelope(project, trackId, cacheRef.current)
      sidechainEnvelopes.set(trackId, envelope)
      return envelope
    }
    const duckSources = new Set()
    for (const chain of [project.masterFx, ...project.tracks.flatMap((track) => (track.items ?? []).map((item) => item.fx))]) {
      for (const fx of chain ?? []) if (fx?.type === 'duck' && fx.sourceTrackId) duckSources.add(fx.sourceTrackId)
    }
    for (const trackId of duckSources) await loadDuckEnvelope(trackId)
    if (tokenRef.current !== token) return

    const when = context.currentTime + (project.musicGrid ? 0.03 : 0)
    startedAtRef.current = when
    setPreparing(false)
    const total = scheduledLength(entries)
    /**
     * Schedule every ducking curve of one built chain.
     *
     * Each duck turns the shared envelope into a curve with *its own* parameters:
     * a track ducking at −6 dB and a bus ducking at −12 dB can read the same
     * narration track and must still behave differently.
     */
    sidechainEnvelopesRef.current = sidechainEnvelopes
    const scheduleDucks = (built, timelineFrom = start, audioWhen = when, spanSec = total) => {
      if (!built) return
      for (const { fx, gain } of built.duckCurves) {
        const envelope = sidechainEnvelopesRef.current.get(fx.sourceTrackId)
        if (!envelope) continue
        const curve = buildDuckCurve(envelope, DUCK_POINTS_PER_SEC, fx)
        applyDuckCurve(gain, curve, {
          fromSec: timelineFrom,
          when: audioWhen,
          durationSec: Math.max(0.04, spanSec),
          pointsPerSecond: DUCK_POINTS_PER_SEC,
        })
      }
    }

    setError('')
    setPlaying(true)
    clicks?.start(context, start, when, start + total)

    /**
     * The material stretched for 保持音高, cached per material and factor.
     *
     * Three entries covers a person comparing 慢速/原速/快速 on the same clip; past
     * that the oldest is dropped rather than held for the whole session.
     */
    const stretchedBufferFor = (material, buffer, factor, align) => {
      const key = `${material}@${factor}@${!!align}`
      const cache = stretchRef.current
      const cached = cache.get(key)
      if (cached) return cached
      const stretched = stretchBuffer(context, buffer, factor, align)
      if (cache.size >= 3) cache.delete(cache.keys().next().value)
      cache.set(key, stretched)
      return stretched
    }

    /**
     * Build one clip's graph and start it. Returns the node record to stop later,
     * or null when the clip has nothing to play.
     *
     * It throws what the browser throws (a chain it refuses, a fade it rejects),
     * and the caller decides what that means: one unusable clip must not take the
     * rest of the schedule with it.
     */
    const scheduleOne = (entry, buffer) => {
      const item = project.tracks.find((track) => track.id === entry.trackId)
        ?.items?.find((candidate) => candidate.id === entry.itemId) ?? { id: entry.itemId, fx: [] }
      const source = context.createBufferSource()

      // Four independent stages, matching render.js:
      //  - `fade` shapes material fades before the effect chain;
      //  - `itemLevel` carries static clip gain x track mute/solo;
      //  - `clipChain` shapes the material (and may stretch/speed it);
      //  - `envGain` applies the relative gain envelope AFTER the chain over
      //    timeline seconds (holding endpoints over any tail), then pan.
      const fade = context.createGain()
      const itemLevel = context.createGain()
      const envGain = context.createGain()
      itemLevel.gain.value = entry.gain
      envGain.gain.value = 1

      const clipStart = startedAtRef.current + entry.when
      const speed = Number(entry.speed) > 0 ? Number(entry.speed) : 1
      const sourceIn = Math.max(0, entry.inSec)

      // 保持音高 stretches the buffer ahead of time and plays it at playbackRate;
      // varispeed sets playbackRate directly. Either way the buffer position
      // advances by `playbackRate` buffer-seconds per timeline second.
      const stretch = Number(entry.stretch) > 0 ? Number(entry.stretch) : 1
      let playBuffer = buffer
      if (stretch !== 1) playBuffer = stretchedBufferFor(entry.material, buffer, stretch, entry.alignPitch)
      const { playOffset, playbackRate, audibleSec, playSpanBuffer } = planSourceSpan(entry, {
        bufferDuration: buffer.duration,
        stretchDuration: playBuffer.duration,
      })
      if (!(audibleSec > 0)) return null

      const params = itemParams(item, { muted: false })
      scheduleClipGainCurve(fade.gain, clipStart, audibleSec, {
        startLocalSec: entry.startLocalSec ?? 0,
        startMaterialSec: sourceIn - (Number(item.inSec) || 0),
        totalMaterialSec: entry.length ?? (Number(item.outSec) - Number(item.inSec)),
        fadeInSec: params.fadeInSec,
        fadeOutSec: params.fadeOutSec,
        speed,
      })

      // Pan by hand, not with StereoPannerNode: that node gives 0.707 per side at
      // centre, while the renderer's law is a true bypass (1, 1) at centre.
      const splitter = context.createChannelSplitter(2)
      const merger = context.createChannelMerger(2)
      const panLeft = context.createGain()
      const panRight = context.createGain()
      const [gainLeft, gainRight] = panGains(entry.pan)
      panLeft.gain.value = gainLeft
      panRight.gain.value = gainRight

      // Curves run until the end of the scheduled timeline so a tail keeps its
      // end-of-clip envelope value (envelopeAt holds endpoints past the last point).
      const spanToEnd = Math.max(audibleSec, total - entry.when)
      scheduleClipEnvelopeStages({ envGain, panLeft, panRight }, {
        item, spanSec: spanToEnd, startLocalSec: entry.startLocalSec ?? 0, when: clipStart,
      })

      const clipChain = buildFxChain(context, item.fx, { hasWorklet })
      scheduleDucks(clipChain, start + entry.when, clipStart, spanToEnd)

      source.connect(fade)
      fade.connect(itemLevel)
      if (clipChain) {
        itemLevel.connect(clipChain.input)
        clipChain.output.connect(envGain)
      } else {
        itemLevel.connect(envGain)
      }
      envGain.connect(splitter)
      splitter.connect(panLeft, 0)
      splitter.connect(panRight, 1)
      panLeft.connect(merger, 0, 0)
      panRight.connect(merger, 0, 1)
      merger.connect(master)

      source.buffer = playBuffer
      if (playbackRate !== 1) source.playbackRate.value = playbackRate

      // Stop the source at the clip's content end (never feed 2s of extra dry
      // material into the chain): reverb/delay ring out from silence downstream
      // and are only disconnected when the transport stops, matching export.
      source.start(clipStart, playOffset, playSpanBuffer)
      return {
        source, fade, itemLevel, envGain, splitter, merger, panLeft, panRight,
        trackId: entry.trackId, itemId: entry.itemId, clipChain,
        chainStructureKey: chainStructureKey(item.fx),
        speed, startLocalSec: entry.startLocalSec ?? 0, totalMaterialSec: entry.length ?? audibleSec,
        clipStart, startMaterialSec: sourceIn - (Number(item.inSec) || 0), audibleSec, spanToEnd,
        curveKey: JSON.stringify([item.envelopes?.gainDb, item.envelopes?.pan, item.pan]),
        fadeKey: JSON.stringify([item.fadeInSec, item.fadeOutSec, item.inSec, item.outSec]),
        duckKey: JSON.stringify((item.fx ?? []).filter((fx) => fx?.type === 'duck')),
      }
    }

    const nodes = []
    let failed = 0
    let note = ''
    for (const entry of entries) {
      if (tokenRef.current !== token) return
      let buffer
      try {
        buffer = prepared.has(entry.material) ? prepared.get(entry.material) : await cacheRef.current.get(entry.material)
        if (!buffer) { failed++; continue }
      } catch {
        failed++
        continue
      }
      if (tokenRef.current !== token) return

      // One clip the browser refuses to schedule must not silence the rest. A
      // throw here used to escape `play()` entirely: the clips already scheduled
      // stayed audible but were never registered, so the playhead never moved
      // and pausing could not stop them.
      let node = null
      try {
        node = scheduleOne(entry, buffer)
      } catch (caught) {
        if (!note) note = caught instanceof Error ? caught.message : String(caught)
      }
      if (node) nodes.push(node)
    }

    sourcesRef.current = nodes
    if (nodes.length === 0) {
      clicks?.stop()
      playingRef.current = false
      setPlaying(false)
      setError(failed > 0 ? 'no material could be decoded' : note)
      master.disconnect()
      return
    }
    if (note) setError(note)

    const tick = () => {
      if (tokenRef.current !== token) return
      const at = fromRef.current + Math.max(0, context.currentTime - startedAtRef.current)
      if (at >= Math.min(until, fromRef.current + total)) {
        stopSources()
        startedAtRef.current = 0
        playingRef.current = false
        // Back to the start, not parked on the last frame. Stopping where the
        // sound stopped left the playhead in a stretch with nothing in it, so
        // the next press scheduled nothing and the button appeared dead. Landing
        // on zero means there is never such a press to make.
        fromRef.current = 0
        setPlaying(false)
        setPositionEverywhere(0)
        master.disconnect()
        onEnd?.()
        return
      }
      setPositionEverywhere(at)
      frameRef.current = requestAnimationFrame(tick)
    }
    frameRef.current = requestAnimationFrame(tick)
    return Math.max(0, when - context.currentTime)
  }, [ensureContext, setPositionEverywhere, stopSources])

  // `seek` needs the latest `play` to restart the schedule while the transport
  // runs; a ref keeps the two from depending on each other's declaration order.
  useEffect(() => { playRef.current = play }, [play])

  /**
   * Push the current mix onto the live graph.
   *
   * Called whenever the project changes, so dragging a fader or pressing mute
   * while the transport runs is heard at once instead of on the next play. The
   * ramp is short (about 30 ms) because a step change in gain clicks.
   *
   * Only the three level stages are touched: the fade stage keeps whatever ramp
   * it is in the middle of, so a live fader move cannot cancel a fade.
   *
   * Pan is pushed here too, and it has to be: the panner is built once when
   * playback starts, so without this a pan move made while the transport runs
   * was never heard until the next play.
   */
  const applyMix = useCallback((project) => {
    const context = contextRef.current
    if (!context) return
    const now = context.currentTime
    const tracks = project?.tracks ?? []
    const anySolo = tracks.some((entry) => entry.solo)
    masterRef.current?.gain.setTargetAtTime(masterParams(project).gain, now, TARGET_TAU_SEC)

    // Master chain: rebuild wiring only when the structure changes, else push values.
    let masterChain = masterChainRef.current
    const masterKey = chainStructureKey(project?.masterFx)
    if ((masterChain && masterChain.structureKey !== masterKey) || (!masterChain && masterKey !== '[]')) {
      const replacement = buildFxChain(context, project?.masterFx, { hasWorklet: hasWorkletRef.current })
      const masterNode = masterRef.current
      try { masterNode?.disconnect() } catch { /* ignore */ }
      masterChain?.dispose()
      if (replacement) {
        masterNode?.connect(replacement.input)
        replacement.output.connect(context.destination)
      } else {
        masterNode?.connect(context.destination)
      }
      masterChain = replacement
      masterChainRef.current = replacement
    } else if (masterChain) {
      updateFxChain(masterChain, project?.masterFx)
    }

    const sidechainTracks = (project?.tracks ?? []).filter((t) => sidechainEnvelopesRef.current.has(t.id) && sidechainEnvelopesRef.current.get(t.id) !== null)
    const sidechainSourceKey = JSON.stringify(sidechainTracks.map((t) => [t.id, (t.items ?? []).map((it) => [it.startSec, it.inSec, it.outSec, it.gainDb, it.muted, it.fadeInSec, it.fadeOutSec, it.envelopes?.gainDb])]))
    if (sidechainSourceKey !== sidechainSourceKeyRef.current) {
      sidechainSourceKeyRef.current = sidechainSourceKey
      if (playingRef.current) {
        for (const track of sidechainTracks) sidechainEnvelopesRef.current.delete(track.id)
        Promise.all(sidechainTracks.map(async (track) => {
          const env = await sidechainEnvelope(project, track.id, cacheRef.current)
          sidechainEnvelopesRef.current.set(track.id, env)
        })).then(() => {
          if (playingRef.current && projectRef.current) applyMixRef.current?.(projectRef.current)
        })
      }
    }

    // Live duck parameter or source-track edits: re-schedule duck curves from
    // the current timeline position. Missing sidechain envelopes are fetched
    // once and pushed as soon as they arrive.
    if (playingRef.current && startedAtRef.current) {
      const timelineNow = fromRef.current + Math.max(0, now - startedAtRef.current)
      const audioWhen = now + 0.02
      const timelineWhen = timelineNow + 0.02
      const scheduleLiveDucks = (built, span) => {
        if (!built) return
        for (const { fx, gain } of built.duckCurves) {
          let envelope = sidechainEnvelopesRef.current.get(fx.sourceTrackId)
          if (envelope === undefined && fx.sourceTrackId) {
            sidechainEnvelopesRef.current.set(fx.sourceTrackId, null)
            const loadProject = projectRef.current
            sidechainEnvelope(loadProject, fx.sourceTrackId, cacheRef.current).then((loaded) => {
              sidechainEnvelopesRef.current.set(fx.sourceTrackId, loaded)
              if (projectRef.current && playingRef.current) applyMixRef.current?.(projectRef.current)
            }).catch(() => { sidechainEnvelopesRef.current.set(fx.sourceTrackId, undefined) })
          }
          if (!envelope) continue
          const curve = buildDuckCurve(envelope, DUCK_POINTS_PER_SEC, fx)
          applyDuckCurve(gain, curve, {
            fromSec: timelineWhen,
            when: audioWhen,
            durationSec: Math.max(0.04, span),
            pointsPerSecond: DUCK_POINTS_PER_SEC,
          })
        }
      }
      if (masterChain) {
        const masterDuckKey = JSON.stringify((project?.masterFx ?? []).filter((fx) => fx?.type === 'duck'))
        if (masterDuckKey !== masterDuckKeyRef.current) {
          scheduleLiveDucks(masterChain, 30)
          masterDuckKeyRef.current = masterDuckKey
        }
      }

      for (const node of sourcesRef.current) {
        const track = tracks.find((entry) => entry.id === node.trackId)
        const item = track?.items?.find((entry) => entry.id === node.itemId)
        const params = itemParams(item, track)
        node.itemLevel?.gain.setTargetAtTime(clipMixGain(track, item, anySolo), now, TARGET_TAU_SEC)

        // Elapsed timeline seconds inside this clip since its scheduled start.
        // Curves are re-anchored at the current position, never restarted at 0.
        const elapsed = Math.max(0, now - node.clipStart)
        const localNow = node.startLocalSec + elapsed
        const envSpan = Math.max(0, (node.clipStart + node.spanToEnd) - now)
        const curveKey = JSON.stringify([item?.envelopes?.gainDb, item?.envelopes?.pan, item?.pan])
        if (envSpan > 0 && curveKey !== node.curveKey && node.envGain) {
          scheduleClipEnvelopeStages({ envGain: node.envGain, panLeft: node.panLeft, panRight: node.panRight }, {
            item, spanSec: envSpan, startLocalSec: localNow, when: now,
          })
          node.curveKey = curveKey
        } else if (envSpan > 0 && curveKey !== node.curveKey) {
          const [gainLeft, gainRight] = panGains(params.pan)
          node.panLeft?.gain.setTargetAtTime(gainLeft, now, TARGET_TAU_SEC)
          node.panRight?.gain.setTargetAtTime(gainRight, now, TARGET_TAU_SEC)
          node.curveKey = curveKey
        }
        // When a node has no envelope stage record yet, static pan still ramps live.
        if (!node.envGain) {
          const [gainLeft, gainRight] = panGains(params.pan)
          node.panLeft?.gain.setTargetAtTime(gainLeft, now, TARGET_TAU_SEC)
          node.panRight?.gain.setTargetAtTime(gainRight, now, TARGET_TAU_SEC)
        }

        const fadeSpan = Math.max(0, (node.clipStart + node.audibleSec) - now)
        const fadeKey = JSON.stringify([item?.fadeInSec, item?.fadeOutSec, item?.inSec, item?.outSec])
        if (fadeSpan > 0 && fadeKey !== node.fadeKey && node.fade) {
          scheduleClipGainCurve(node.fade.gain, now, fadeSpan, {
            startMaterialSec: node.startMaterialSec + elapsed * node.speed,
            totalMaterialSec: node.totalMaterialSec,
            fadeInSec: params.fadeInSec,
            fadeOutSec: params.fadeOutSec,
            speed: node.speed,
          })
          node.fadeKey = fadeKey
        }

        // Clip effect chain: rebuild if structure changed, otherwise update in place.
        const itemKey = chainStructureKey(item?.fx)
        if (node.chainStructureKey !== itemKey) {
          try { node.itemLevel?.disconnect() } catch { /* ignore */ }
          node.clipChain?.dispose()
          const replacement = buildFxChain(context, item?.fx, { hasWorklet: hasWorkletRef.current })
          if (replacement) {
            node.itemLevel?.connect(replacement.input)
            replacement.output.connect(node.envGain ?? node.splitter)
          } else {
            node.itemLevel?.connect(node.envGain ?? node.splitter)
          }
          node.clipChain = replacement
          node.chainStructureKey = itemKey
          scheduleLiveDucks(replacement, envSpan || 30)
        } else if (node.clipChain) {
          updateFxChain(node.clipChain, item?.fx)
          const duckKey = JSON.stringify((item?.fx ?? []).filter((fx) => fx?.type === 'duck'))
          if (duckKey !== node.duckKey) {
            scheduleLiveDucks(node.clipChain, envSpan || 30)
            node.duckKey = duckKey
          }
        }
      }

    } else if (sourcesRef.current.length === 0) {
      return
    } else {
      // Not playing (scheduled nodes exist but clock not anchored): static push only.
      for (const node of sourcesRef.current) {
        const track = tracks.find((entry) => entry.id === node.trackId)
        const item = track?.items?.find((entry) => entry.id === node.itemId)
        const params = itemParams(item, track)
        node.itemLevel?.gain.setTargetAtTime(clipMixGain(track, item, anySolo), now, TARGET_TAU_SEC)
        const [gainLeft, gainRight] = panGains(params.pan)
        node.panLeft?.gain.setTargetAtTime(gainLeft, now, TARGET_TAU_SEC)
        node.panRight?.gain.setTargetAtTime(gainRight, now, TARGET_TAU_SEC)
        if (node.clipChain) updateFxChain(node.clipChain, item?.fx)
      }
    }
  }, [])
  useEffect(() => { applyMixRef.current = applyMix }, [applyMix])

  const setProject = useCallback((project) => {
    projectRef.current = project
    // A live edit must be heard without a restart; a silent graph costs nothing.
    applyMix(project)
  }, [applyMix])

  useEffect(() => () => {
    tokenRef.current++
    stopSources()
    // The stretched copies belong to the context that is about to close.
    stretchRef.current.clear()
    if (contextRef.current) {
      contextRef.current.close().catch(() => {})
      contextRef.current = null
    }
    cacheRef.current = null
  }, [stopSources])

  return { playing, preparing, positionSec, error, play, pause, seek, setProject, applyMix }
}
