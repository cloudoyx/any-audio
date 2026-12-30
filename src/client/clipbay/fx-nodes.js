/**
 * The preview half of the effect chain (improvement plan 02, I-07).
 *
 * The two runtimes differ by necessity: the renderer walks arrays, the browser
 * builds nodes. What must not differ is the *number* each one uses, so every
 * parameter here comes from `resolveFx` in `src/audio/fx.js` — the same function
 * the renderer calls. Where a native node implements the same maths (a biquad is
 * a biquad, a compressor is a soft knee, a delay line is a delay line) the result
 * is the same filter, not an approximation of it.
 *
 * Two exceptions, both deliberate and both visible to the listener:
 *  - reverb runs `createReverbProcessor` inside an AudioWorklet, because the
 *    renderer uses Freeverb and no native node does Freeverb;
 *  - `pitch` is not a node: varispeed is the source node's `playbackRate`, and
 *    保持音高 plays a stretched buffer built with the renderer's own granular
 *    stretch. Both numbers come from `pitchFactor`/`stretchChannels`, so what the
 *    person hears and what the export writes cannot drift apart.
 */
import { createReverbProcessor, pitchFactor, resolveChain, resolveFx, stretchChannels } from '../../audio/fx.js'

/** The worklet has to be added once per AudioContext, and only when needed. */
const workletState = new WeakMap()

function workletUrlFor(root) {
  return `${root}/reverb-worklet.js`
}

/**
 * Load the reverb processor for a context.
 *
 * A blob URL is not needed: the plugin ships the bundle and the page can fetch
 * it. A failure here must not take the transport down, so the caller gets `null`
 * and the preview keeps the dry signal — an audible, explainable difference is
 * better than a silent panel.
 */
export async function ensureReverbWorklet(context, cdns = []) {
  const cached = workletState.get(context)
  if (cached) return cached
  if (!context?.audioWorklet?.addModule) {
    workletState.set(context, null)
    return null
  }
  for (const url of cdns) {
    if (!url) continue
    try {
      await context.audioWorklet.addModule(url)
      workletState.set(context, true)
      return true
    } catch {
      // try the next candidate
    }
  }
  workletState.set(context, null)
  return null
}

/** True when a chain has something the native nodes cannot do. */
export function chainNeedsWorklet(chain) {
  return resolveChain(chain).some((fx) => fx.type === 'reverb')
}

function biquadFrequency(context, hz) {
  const nyquist = Number(context?.sampleRate) > 0 ? context.sampleRate / 2 - 1 : 20000
  return Math.max(20, Math.min(hz, Math.min(20000, nyquist)))
}

function makeBiquad(context, band) {
  const node = context.createBiquadFilter()
  node.type = band.type === 'lowshelf' ? 'lowshelf' : band.type === 'highshelf' ? 'highshelf' : 'peaking'
  node.frequency.value = biquadFrequency(context, band.freqHz)
  node.gain.value = band.gainDb
  node.Q.value = band.q
  return node
}

/**
 * One effect as a small node graph, with `input` and `output` already wired.
 *
 * `ctx` carries what an effect needs from outside itself: the sample rate, the
 * duck curve (computed by the caller from the sidechain track), and whether the
 * reverb worklet loaded.
 */
function buildEffect(context, fx, { hasWorklet = false } = {}) {
  const resolved = fx
  switch (fx.type) {
    case 'eq': {
      // One biquad per band, *always* — including a band sitting at 0 dB.
      //
      // Skipping flat bands looks like a free optimisation and is a trap: a chain
      // built from three flat bands then becomes a single pass-through gain, and
      // when the person turns one band up, `updateFxChain` sees "one node, one
      // audible band" and writes `.frequency` onto that gain node. That threw, the
      // render died, and the whole panel went blank — found by screenshotting the
      // panel after changing an EQ gain, not by any assertion.
      //
      // Building every band keeps the node count equal to the band count, which is
      // the invariant the live-update path relies on.
      const bands = resolved.bands
      if (bands.length === 0) return passthrough(context)
      const nodes = bands.map((band) => makeBiquad(context, band))
      return { ...chainOf(nodes), effectType: 'eq' }
    }
    case 'compressor': {
      const node = context.createDynamicsCompressor()
      node.threshold.value = resolved.thresholdDb
      node.ratio.value = resolved.ratio
      node.attack.value = resolved.attackSec
      node.release.value = resolved.releaseSec
      // DynamicsCompressorNode's knee is a width in dB, the same unit the renderer's
      // soft-knee curve uses.
      node.knee.value = resolved.kneeDb
      if (!resolved.makeupDb) return chainOf([node])
      const makeup = context.createGain()
      makeup.gain.value = 10 ** (resolved.makeupDb / 20)
      return chainOf([node, makeup])
    }
    case 'limiter': {
      const node = context.createDynamicsCompressor()
      // Fast, hard and predictable: the closest native shape to a ceiling.
      node.threshold.value = resolved.ceilingDb
      node.knee.value = 0
      node.ratio.value = 20
      node.attack.value = 0.001
      node.release.value = resolved.releaseSec
      return chainOf([node])
    }
    case 'delay': {
      // Ping-pong crosses the left and right feedback paths. A four-gain matrix
      // around two delay lines expresses both normal and cross feedback without
      // adding or removing connections when the switch flips mid-playback.
      if (typeof context.createChannelSplitter === 'function' && typeof context.createChannelMerger === 'function') {
        const input = context.createGain()
        const output = context.createGain()
        const dry = context.createGain()
        const wet = context.createGain()
        const splitter = context.createChannelSplitter(2)
        const merger = context.createChannelMerger(2)
        const delayL = context.createDelay(2)
        const delayR = context.createDelay(2)
        const fbSelfL = context.createGain()
        const fbSelfR = context.createGain()
        const fbCrossL = context.createGain()
        const fbCrossR = context.createGain()
        const delaySpec = { stereo: true, delayL, delayR, dryNode: dry, wetNode: wet, fbSelfL, fbSelfR, fbCrossL, fbCrossR }
        configureDelaySpec(delaySpec, resolved)

        input.connect(dry)
        dry.connect(output)
        input.connect(splitter)
        splitter.connect(delayL, 0)
        splitter.connect(delayR, 1)
        delayL.connect(merger, 0, 0)
        delayR.connect(merger, 0, 1)
        merger.connect(wet)
        wet.connect(output)

        delayL.connect(fbSelfL)
        fbSelfL.connect(delayL)
        delayR.connect(fbSelfR)
        fbSelfR.connect(delayR)
        delayR.connect(fbCrossL)
        fbCrossL.connect(delayL)
        delayL.connect(fbCrossR)
        fbCrossR.connect(delayR)

        return {
          input,
          output,
          nodes: [input, output, dry, wet, splitter, merger, delayL, delayR, fbSelfL, fbSelfR, fbCrossL, fbCrossR],
          effectType: 'delay',
          delaySpec,
        }
      }
      const input = context.createGain()
      const output = context.createGain()
      const delay = context.createDelay(2)
      const feedback = context.createGain()
      const wet = context.createGain()
      const dry = context.createGain()
      const delaySpec = { stereo: false, legacyNodes: [input, output, delay, feedback, wet, dry] }
      configureDelaySpec(delaySpec, resolved)
      input.connect(dry)
      dry.connect(output)
      input.connect(delay)
      delay.connect(wet)
      wet.connect(output)
      delay.connect(feedback)
      feedback.connect(delay)
      return { input, output, nodes: [input, output, delay, feedback, wet, dry], effectType: 'delay', delaySpec }
    }
    case 'reverb': {
      if (!hasWorklet) return passthrough(context)
      const node = new AudioWorkletNode(context, 'anyaudio-reverb', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: { sampleRate: context.sampleRate, fx: resolved },
      })
      return { input: node, output: node, nodes: [node], effectType: 'reverb', worklet: node }
    }
    case 'duck': {
      const node = context.createGain()
      // The curve is scheduled when playback starts, because it is anchored to
      // absolute AudioContext time. `applyDuckCurve` below does that.
      return { input: node, output: node, nodes: [node], effectType: 'duck', duckGain: node }
    }
    case 'pitch':
      // Handled by the source node's playbackRate, which the transport sets when
      // it builds the clip; there is no separate node.
      return { input: null, output: null, nodes: [], effectType: 'pitch' }
    default:
      return passthrough(context)
  }
}

function configureDelaySpec(spec, fx) {
  if (spec.stereo) {
    spec.delayL.delayTime.value = fx.timeSec
    spec.delayR.delayTime.value = fx.timeSec
    spec.wetNode.gain.value = fx.wet
    spec.dryNode.gain.value = fx.dry
    spec.fbSelfL.gain.value = fx.pingPong ? 0 : fx.feedback
    spec.fbSelfR.gain.value = fx.pingPong ? 0 : fx.feedback
    spec.fbCrossL.gain.value = fx.pingPong ? fx.feedback : 0
    spec.fbCrossR.gain.value = fx.pingPong ? fx.feedback : 0
    return
  }
  const [input, output, delay, feedback, wet, dry] = spec.legacyNodes
  void input
  void output
  delay.delayTime.value = fx.timeSec
  feedback.gain.value = fx.feedback
  wet.gain.value = fx.wet
  dry.gain.value = fx.dry
}

function passthrough(context) {
  const node = context.createGain()
  node.gain.value = 1
  return { input: node, output: node, nodes: [node] }
}

/** Wire a list of nodes in series and report the two ends. */
function chainOf(nodes) {
  for (let index = 0; index < nodes.length - 1; index++) nodes[index].connect(nodes[index + 1])
  return { input: nodes[0], output: nodes[nodes.length - 1], nodes }
}

/**
 * Build a whole chain.
 *
 * Returns the two endpoints plus the nodes to disconnect, and keeps the ducking
 * gain nodes so the caller can schedule their curves once the playhead position
 * is known.
 */
/**
 * Shape-only key of the non-pitch part of a chain (types, EQ band types/counts,
 * compressor makeup node presence). Pitch changes and plain value moves do
 * not change this key, so live updates only rebuild when wiring must change.
 */
export function chainStructureKey(chain) {
  return JSON.stringify(resolveChain(chain).filter((fx) => fx.type !== 'pitch').map((fx) => {
    if (fx.type === 'eq') return ['eq', fx.bands.map((band) => band.type).join(',')]
    if (fx.type === 'compressor') return ['compressor', Boolean(fx.makeupDb)]
    return [fx.type]
  }))
}

export function buildFxChain(context, chain, { hasWorklet = false } = {}) {
  const resolved = resolveChain(chain)
  if (resolved.length === 0) return null
  const built = []
  for (const fx of resolved) {
    built.push({ fx, ...buildEffect(context, fx, { hasWorklet }) })
  }
  // Effects that are pure gain (duck) or handled elsewhere (pitch) still need a
  // seam so the chain stays contiguous.
  const usable = built.filter((entry) => entry.input && entry.output)
  if (usable.length === 0) return null
  for (let index = 0; index < usable.length - 1; index++) {
    usable[index].output.connect(usable[index + 1].input)
  }
  const nodes = usable.flatMap((entry) => entry.nodes)
  return {
    input: usable[0].input,
    output: usable[usable.length - 1].output,
    nodes,
    effects: usable,
    effectTypes: usable.map((entry) => entry.effectType ?? entry.fx.type),
    structureKey: chainStructureKey(chain),
    pitchFx: built.filter((entry) => entry.fx.type === 'pitch').map((entry) => entry.fx),
    duckCurves: usable
      .filter((entry) => entry.duckGain)
      .map((entry) => ({ fx: entry.fx, gain: entry.duckGain })),
    dispose() {
      // Tell worklet processors to end; disconnecting alone leaves an active
      // processor returning true forever on the audio thread.
      for (const entry of usable) {
        try { entry.worklet?.port.postMessage({ type: 'stop' }) } catch { /* gone */ }
      }
      for (const node of nodes) {
        try { node.disconnect() } catch { /* already gone */ }
      }
    },
  }
}

/**
 * Push new parameter values onto an already-built chain.
 *
 * The transport keeps running, so a fader or an EQ gain moved mid-playback has to
 * be heard without rebuilding the graph (rebuilding would restart every clip and
 * drop the playhead's place). Only values are touched, never the shape: when a
 * type changes at a position the caller gets `false` and the change lands on the
 * next play, because inserting a node in the middle of a running graph would click.
 */
export function updateFxChain(built, chain) {
  if (!built) return true
  // `pitch` is the one type with no node of its own, so it is left out of the
  // positional walk; its change is reported below once non-pitch values are set.
  const resolved = resolveChain(chain)
  const wanted = resolved.filter((fx) => fx.type !== 'pitch')
  if (wanted.length !== built.effects.length) return false
  let duckSlot = 0
  for (let index = 0; index < wanted.length; index++) {
    const fx = wanted[index]
    const entry = built.effects[index]
    const currentType = entry.effectType ?? entry.fx.type
    if (currentType !== fx.type) return false
    entry.fx = fx
    switch (fx.type) {
      case 'eq': {
        // One node per band, both here and in `buildEffect`. A changed band type
        // (peaking ↔ shelf) is a filter-shape change, so report false for rebuild.
        const bands = entry.nodes
        if (bands.length !== fx.bands.length) return false
        for (let b = 0; b < bands.length; b++) {
          const wanted = fx.bands[b]
          const node = bands[b]
          if (node.type !== wanted.type) return false
          node.frequency.value = biquadFrequency(node.context, wanted.freqHz)
          node.gain.value = wanted.gainDb
          node.Q.value = wanted.q
        }
        break
      }
      case 'compressor': {
        if (Boolean(fx.makeupDb) !== Boolean(entry.nodes[1])) return false
        const node = entry.nodes[0]
        node.threshold.value = fx.thresholdDb
        node.ratio.value = fx.ratio
        node.attack.value = fx.attackSec
        node.release.value = fx.releaseSec
        node.knee.value = fx.kneeDb
        if (entry.nodes[1]) entry.nodes[1].gain.value = 10 ** (fx.makeupDb / 20)
        break
      }
      case 'limiter': {
        const node = entry.nodes[0]
        node.threshold.value = fx.ceilingDb
        node.release.value = fx.releaseSec
        break
      }
      case 'delay': {
        if (entry.delaySpec) configureDelaySpec(entry.delaySpec, fx)
        break
      }
      case 'reverb':
        entry.worklet?.port.postMessage({ type: 'params', fx })
        break
      case 'duck': {
        // The curve itself is re-scheduled by the caller, which owns the envelope.
        const slot = built.duckCurves?.[duckSlot]
        if (slot) slot.fx = fx
        duckSlot++
        break
      }
      default:
        break
    }
  }
  // A pitch change is a speed change, which no running `AudioBufferSourceNode`
  // can be scaled by hand: the clip already started, its fades are scheduled
  // against the old length and its buffer was stretched for the old factor. So
  // the parameters are reported as "lands on the next play" — silently claiming
  // they were applied is the one answer that is never true.
  const pitchWanted = resolved.filter((fx) => fx.type === 'pitch')
  if (pitchKey(pitchWanted) !== pitchKey(built.pitchFx)) return false
  return true
}

/**
 * The resolved pitch parameters of a chain, comparable as one string.
 *
 * A chain may hold more than one 变速变调 (the renderer multiplies their
 * factors), so this compares the list, not the first entry.
 */
function pitchKey(list) {
  return JSON.stringify((list ?? []).map((fx) => [fx.rate, fx.pitchSemitones, fx.preservePitch === true, fx.preserveTempo === true]))
}

/**
 * Schedule one ducking curve onto its gain node.
 *
 * `curve` covers the whole project from t=0 at `pointsPerSecond`; playback starts
 * at `fromSec`, so the value curve is scheduled for the part that is still ahead.
 * `setValueCurveAtTime` interpolates between points, which is why 200 points per
 * second is plenty for a several-second envelope.
 */
export function applyDuckCurve(gainNode, curve, { fromSec, when, durationSec, pointsPerSecond }) {
  if (!gainNode || !curve || curve.length === 0 || !(pointsPerSecond > 0)) return
  const lastIndex = curve.length - 1
  const start = Math.max(0, Math.min(lastIndex, Math.floor(Math.max(0, Number(fromSec) || 0) * pointsPerSecond)))
  const wanted = Math.max(1, Math.ceil(Math.max(0, Number(durationSec) || 0) * pointsPerSecond) + 1)
  const count = Math.min(curve.length - start, wanted)
  const param = gainNode.gain
  if (typeof param.cancelAndHoldAtTime === 'function') param.cancelAndHoldAtTime(when)
  else param.cancelScheduledValues?.(when)
  if (count >= 2) {
    const slice = curve.subarray(start, start + count)
    param.setValueCurveAtTime(slice, when, (count - 1) / pointsPerSecond)
  } else {
    param.setValueAtTime(curve[start], when)
  }
}

/** How much faster the clip is consumed, from the chain's pitch effect. */
export function chainPlaybackRate(chain) {
  return chainPitch(chain).factor
}

/**
 * A chain's speed change, as the preview has to schedule it.
 *
 * `factor` is the total: how much shorter the material gets. `stretch` is the
 * part of it that keeps the pitch (material stretched before playback) and
 * `playbackRate` the part that does not (the source node's rate). The renderer
 * applies its pitch effects one after another, so two 变速变调 effects multiply;
 * a chain with only varispeed gives `stretch: 1` and a chain with only 保持音高
 * gives `playbackRate: 1`, which is the same plan the browser builds either way.
 */
export function chainPitch(chain) {
  const list = resolveChain(chain).filter((fx) => fx.type === 'pitch')
  if (list.length === 0) return { factor: 1, stretch: 1, playbackRate: 1, preservePitch: false }
  let factor = 1
  let stretch = 1
  let playbackRate = 1
  for (const fx of list) {
    const resolved = resolveFx(fx)
    const part = pitchFactor(resolved)
    factor *= part
    if (resolved.preserveTempo) {
      const shift = 2 ** (resolved.pitchSemitones / 12)
      stretch /= shift
      playbackRate *= shift
    } else if (resolved.preservePitch) stretch *= part
    else playbackRate *= part
  }
  return { factor, stretch, playbackRate, preservePitch: stretch !== 1 }
}

/**
 * The material, time-compressed/expanded with the pitch kept.
 *
 * This is the renderer's own `stretchChannels`, wrapped in an `AudioBuffer` the
 * transport can schedule. It exists because 变速变调's 保持音高 switch used to be
 * export-only: the preview set `playbackRate` and therefore changed the pitch by
 * the same factor, so a clip with +12 semitones sounded an octave up in the
 * panel and stayed at its own pitch in the exported file (measured: preview
 * 880 Hz, render 440 Hz for a 440 Hz material).
 *
 * `factor` follows the renderer's meaning: the *length* is divided by it, while
 * the pitch is untouched. The phase of the grains differs from the renderer's
 * because that one stretches the clip's slice and this one stretches the whole
 * material once, which is the difference between an audible match and a
 * sample-identical one — the preview cannot be sample-identical anyway.
 */
export function stretchBuffer(context, buffer, factor, align = false) {
  if (!(factor > 0) || Math.abs(factor - 1) < 1e-9 || !buffer) return buffer
  const channels = []
  for (let index = 0; index < buffer.numberOfChannels; index++) channels.push(buffer.getChannelData(index))
  const stretched = stretchChannels(channels, factor, align)
  const out = context.createBuffer(channels.length, stretched[0].length, buffer.sampleRate)
  for (let index = 0; index < channels.length; index++) out.copyToChannel(stretched[index], index)
  return out
}
