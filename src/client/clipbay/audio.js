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
import { clipMixGain, contentEnd, fadeCurve, itemParams, masterParams, panGains, playbackStart, resolveTrackGain, toStereoChannels } from './mix-params.js'
import { applyDuckCurve, buildFxChain, chainPitch, ensureReverbWorklet, stretchBuffer, updateFxChain } from './fx-nodes.js'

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
async function sidechainEnvelope(project, trackId, cache) {
  const track = (project?.tracks ?? []).find((entry) => entry.id === trackId)
  if (!track) return null
  let end = 0
  const clips = []
  for (const item of track.items ?? []) {
    if (item.muted) continue
    const lengthSec = Math.max(0, Number(item.outSec) - Number(item.inSec))
    if (!(lengthSec > 0)) continue
    clips.push({ item, lengthSec })
    end = Math.max(end, Number(item.startSec) + lengthSec)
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
    const startPoint = Math.max(0, Math.floor((Number(item.startSec) || 0) * DUCK_POINTS_PER_SEC))
    const inFrames = Math.max(0, Math.round((Number(item.inSec) || 0) * buffer.sampleRate))
    const limit = Math.min(buffer.length, inFrames + Math.round(lengthSec * buffer.sampleRate))
    const step = Math.max(1, Math.round(buffer.sampleRate / DUCK_POINTS_PER_SEC))
    const channels = []
    for (let channel = 0; channel < buffer.numberOfChannels; channel++) channels.push(buffer.getChannelData(channel))
    for (let point = 0; startPoint + point < points; point++) {
      const from = inFrames + point * step
      if (from >= limit) break
      const to = Math.min(limit, from + step)
      let peak = 0
      for (const data of channels) {
        for (let i = from; i < to; i++) {
          const value = Math.abs(data[i])
          if (value > peak) peak = value
        }
      }
      if (peak > envelope[startPoint + point]) envelope[startPoint + point] = peak
    }
  }
  return envelope
}

/** Time constant for a live gain move: short enough to feel immediate, long
 * enough that a step does not click. `setTargetAtTime` reaches ~95% in 3τ. */
export const TARGET_TAU_SEC = 0.01

/**
 * Points per second for a scheduled fade curve.
 *
 * The renderer walks its fade frame by frame; the preview hands WebAudio a
 * curve and the node interpolates between the points. 200 points per second is
 * 5 ms, far below the ear's resolution for a gain ramp, and a two-second fade
 * costs 400 floats.
 */
const FADE_CURVE_POINTS_PER_SEC = 200

/**
 * Shape a clip's fades onto one gain node, using the renderer's own curve.
 *
 * Three segments rather than one curve over the whole clip keeps the point count
 * proportional to the fade, not to the clip: a two-second fade on a ten-minute
 * clip would otherwise get a handful of points and audibly step.
 */
function scheduleFades(gain, when, duration, fadeInSec, fadeOutSec) {
  gain.setValueAtTime(1, when)
  const total = Math.max(0, Number(duration) || 0)
  const fadeIn = Math.max(0, Math.min(Number(fadeInSec) || 0, total))
  const fadeOut = Math.max(0, Math.min(Number(fadeOutSec) || 0, total - fadeIn))
  if (fadeIn > 0) {
    const points = Math.max(2, Math.round(fadeIn * FADE_CURVE_POINTS_PER_SEC))
    gain.setValueCurveAtTime(fadeCurve(points, points / fadeIn, fadeIn, 0), when, fadeIn)
  }
  if (fadeOut > 0) {
    const points = Math.max(2, Math.round(fadeOut * FADE_CURVE_POINTS_PER_SEC))
    gain.setValueCurveAtTime(fadeCurve(points, points / fadeOut, 0, fadeOut), when + total - fadeOut, fadeOut)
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
      for (const key of ['source', 'fade', 'itemLevel', 'splitter', 'panLeft', 'panRight', 'merger']) {
        try { node[key]?.disconnect() } catch { /* already gone */ }
      }
      node.clipChain?.dispose()
    }
    sourcesRef.current = []
    masterChainRef.current?.dispose()
    masterChainRef.current = null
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

  const play = useCallback(async (fromSeconds, { wrap = true } = {}) => {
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
    const scheduleDucks = (built) => {
      if (!built) return
      for (const { fx, gain } of built.duckCurves) {
        const envelope = sidechainEnvelopes.get(fx.sourceTrackId)
        if (!envelope) continue
        const curve = buildDuckCurve(envelope, DUCK_POINTS_PER_SEC, fx)
        applyDuckCurve(gain, curve, {
          fromSec: start,
          when,
          durationSec: total,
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
    const stretchedBufferFor = (material, buffer, factor) => {
      const key = `${material}@${factor}`
      const cache = stretchRef.current
      const cached = cache.get(key)
      if (cached) return cached
      const stretched = stretchBuffer(context, buffer, factor)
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
      const source = context.createBufferSource()

      // Three stages, so a live fader move and a running fade cannot overwrite
      // each other: the fade shapes `fade`, and `itemLevel` carries the clip
      // gain times the track gain (mute/solo included — there is no bus any
      // more, so the track factor has to ride here).
      const fade = context.createGain()
      const itemLevel = context.createGain()
      itemLevel.gain.value = entry.gain

      const clipStart = startedAtRef.current + entry.when
      const speed = Number(entry.speed) > 0 ? Number(entry.speed) : 1
      const sourceIn = Math.max(0, entry.inSec)
      const sourceSpan = Math.max(0, Math.min(entry.sourceDuration ?? entry.duration, buffer.duration - sourceIn))
      if (!(sourceSpan > 0)) return null

      // The renderer shapes the fades on the material and *then* changes the
      // speed, so a fade lasts `fadeSec / speed` of the output and finishes where
      // the audible content does. Anchoring it to the slot instead put the
      // fade-out after a sped-up clip had already stopped — the export faded out
      // and the preview clicked.
      const audibleSec = sourceSpan / speed
      scheduleFades(fade.gain, clipStart, audibleSec, entry.fadeInSec / speed, entry.fadeOutSec / speed)

      // Pan by hand, not with StereoPannerNode: that node gives 0.707 per side at
      // centre, while the renderer's law is a true bypass (1, 1) at centre — a
      // 3 dB disagreement on every centred clip, measured, not guessed. Splitting
      // and re-gaining reproduces the renderer's pair exactly.
      const splitter = context.createChannelSplitter(2)
      const merger = context.createChannelMerger(2)
      const panLeft = context.createGain()
      const panRight = context.createGain()
      const [gainLeft, gainRight] = panGains(entry.pan)
      panLeft.gain.value = gainLeft
      panRight.gain.value = gainRight

      const item = project.tracks.find((track) => track.id === entry.trackId)
        ?.items?.find((candidate) => candidate.id === entry.itemId)
      const clipChain = buildFxChain(context, item?.fx, { hasWorklet })
      scheduleDucks(clipChain)

      // No track bus any more (improvement plan 03, I-41): a track has no fader,
      // no pan and no chain, so its clips go straight onto the master. Mute and
      // solo still apply — they ride on `entry.gain`, computed above.
      source.connect(fade)
      fade.connect(itemLevel)
      const head = clipChain ? clipChain.input : null
      const tail = clipChain ? clipChain.output : null
      if (head) itemLevel.connect(head)
      else itemLevel.connect(splitter)
      if (tail) tail.connect(splitter)
      splitter.connect(panLeft, 0)
      splitter.connect(panRight, 1)
      panLeft.connect(merger, 0, 0)
      panRight.connect(merger, 0, 1)
      merger.connect(master)

      // 保持音高 is the one kind of speed change a source node cannot do on its
      // own: resampling always moves the pitch. The material is stretched by the
      // renderer's own algorithm and played at 1×, so the preview keeps the pitch
      // the export keeps. A chain may hold a varispeed part as well, which stays
      // on the source node — the two factors multiply the same way the renderer
      // applies them one after another.
      const stretch = Number(entry.stretch) > 0 ? Number(entry.stretch) : 1
      let playBuffer = buffer
      let playOffset = sourceIn
      let playSpan = sourceSpan
      const playbackRate = Number(entry.playbackRate) > 0 ? Number(entry.playbackRate) : 1
      if (stretch !== 1) {
        playBuffer = stretchedBufferFor(entry.material, buffer, stretch)
        playOffset = sourceIn / stretch
        playSpan = sourceSpan / stretch
      }
      source.buffer = playBuffer
      if (playbackRate !== 1) source.playbackRate.value = playbackRate

      // A chain with a reverb or delay needs room past the clip to decay into,
      // or the tail is chopped off exactly where the preview says the clip ends
      // (improvement plan 03, I-50 — measured −240 dB one millisecond later on a
      // clip, where the same effect on a bus still read −11 dB). The extra time
      // is capped by what is left in the material, so a clip shorter than its
      // source never reads past the end of it.
      const tailSec = needsTail(item?.fx)
        ? Math.max(0, Math.min(PREVIEW_TAIL_SEC, buffer.duration - sourceIn - sourceSpan))
        : 0
      // `start`'s duration is in *buffer* time, so a stretched buffer's extra time
      // is the material's, divided by the factor that built it.
      const tailInBuffer = stretch !== 1 ? tailSec / stretch : tailSec
      source.start(clipStart, playOffset, playSpan + tailInBuffer)
      return {
        source, fade, itemLevel, splitter, merger, panLeft, panRight,
        trackId: entry.trackId, itemId: entry.itemId, clipChain,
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
      if (at >= fromRef.current + total) {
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
    // The bus gain is pushed even when nothing is scheduled: the person can move
    // the master fader before pressing play, and the next play reads it anyway,
    // but keeping one place that writes it means the two can never disagree.
    masterRef.current?.gain.setTargetAtTime(masterParams(project).gain, now, TARGET_TAU_SEC)
    // The bus chain's own parameters move too: turning an EQ gain or a limiter
    // ceiling while the transport runs has to be heard, or the panel is lying.
    if (masterChainRef.current) updateFxChain(masterChainRef.current, project?.masterFx)
    if (sourcesRef.current.length === 0) return
    for (const node of sourcesRef.current) {
      const track = tracks.find((entry) => entry.id === node.trackId)
      const item = track?.items?.find((entry) => entry.id === node.itemId)
      const params = itemParams(item, track)
      // Mute and solo live on the track, so a silenced track has to multiply the
      // clip's gain — the track has no fader of its own any more (improvement plan
      // 03, I-41), and without this a mute pressed during playback only took
      // effect on the next play: the person pressed M, heard nothing change, and
      // concluded the button was dead (improvement plan 04).
      node.itemLevel?.gain.setTargetAtTime(clipMixGain(track, item, anySolo), now, TARGET_TAU_SEC)
      // Pan moves ramp on the same path as the faders, on the two gains the
      // renderer's law produces.
      const [gainLeft, gainRight] = panGains(params.pan)
      node.panLeft?.gain.setTargetAtTime(gainLeft, now, TARGET_TAU_SEC)
      node.panRight?.gain.setTargetAtTime(gainRight, now, TARGET_TAU_SEC)
      if (node.clipChain) updateFxChain(node.clipChain, item?.fx)
    }
  }, [])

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
