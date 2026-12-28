/**
 * Clip parameter envelopes (0.7.5 phase 3).
 *
 * `item.envelopes` is optional and has two optional channels:
 *   { gainDb: [{ timeSec, value }], pan: [{ timeSec, value }] }
 * `timeSec` is seconds on the timeline measured from the clip's own start
 * (`0` to `outSec - inSec`), strictly increasing. `gainDb` values are dB added to
 * the static clip `gainDb` (-60..24); `pan` values are added to the static clip
 * `pan` (-2..2), with the final pan clamped to [-1, 1]. Points interpolate
 * linearly and hold the first/last value outside their range; a missing or
 * empty channel has no effect (`envelopeAt([], t) === 0`).
 *
 * Pure and dependency-free so both the host and the browser bundle can share it.
 */

export const ENVELOPE_KINDS = ['gainDb', 'pan']

export const ENVELOPE_RANGES = {
  gainDb: [-60, 24],
  pan: [-2, 2],
}

/** Value of one envelope curve at clip-local `timeSec`; empty or missing -> 0. */
export function envelopeAt(points, timeSec) {
  if (!Array.isArray(points) || points.length === 0) return 0
  const first = points[0]
  const last = points[points.length - 1]
  const t = Number(timeSec)
  if (!Number.isFinite(t)) return 0
  if (t <= first.timeSec) return Number(first.value)
  if (t >= last.timeSec) return Number(last.value)

  let low = 0
  let high = points.length - 1
  while (high - low > 1) {
    const mid = (low + high) >> 1
    if (points[mid].timeSec <= t) low = mid
    else high = mid
  }
  const a = points[low]
  const b = points[high]
  const span = b.timeSec - a.timeSec
  if (!(span > 0)) return Number(a.value)
  const ratio = (t - a.timeSec) / span
  return Number(a.value) + (Number(b.value) - Number(a.value)) * ratio
}

function tidyTime(value) {
  return Number(Number(value).toFixed(6))
}

/**
 * Cut the window `[startOffsetSec, startOffsetSec + lengthSec]` out of `points`
 * and rebase it to `timeSec` starting at 0.
 *
 * Boundary anchors capture the exact interpolated value at both cut edges (so
 * a point just outside the cut never disappears into an endpoint-hold jump),
 * then redundant anchors are dropped. A flat non-zero segment keeps a single
 * anchor because an empty curve would read as 0 rather than that value.
 */
export function sliceEnvelope(points, startOffsetSec, lengthSec) {
  if (!Array.isArray(points) || points.length === 0) return []
  const length = Number(lengthSec)
  if (!Number.isFinite(length) || length <= 0) return []
  const start = Number(startOffsetSec) || 0
  const end = start + length

  const raw = [{ t: 0, v: envelopeAt(points, start) }]
  for (const point of points) {
    const time = Number(point?.timeSec)
    if (!Number.isFinite(time) || time <= start || time >= end) continue
    raw.push({ t: time - start, v: Number(point.value) })
  }
  raw.push({ t: length, v: envelopeAt(points, end) })

  const out = []
  for (const entry of raw) {
    const timeSec = Math.min(length, Math.max(0, tidyTime(entry.t)))
    if (out.length > 0 && timeSec <= out[out.length - 1].timeSec) continue
    out.push({ timeSec, value: entry.v })
  }

  if (out.every((point) => point.value === 0)) return []
  while (out.length > 1 && out[1].value === out[0].value) out.shift()
  while (out.length > 1 && out[out.length - 2].value === out[out.length - 1].value) out.pop()
  return out
}

/** Slice both channels of an `envelopes` object; returns undefined when neither is active. */
export function sliceEnvelopes(envelopes, startOffsetSec, lengthSec) {
  if (!envelopes || typeof envelopes !== 'object') return undefined
  const next = {}
  for (const kind of ENVELOPE_KINDS) {
    const sliced = sliceEnvelope(envelopes[kind], startOffsetSec, lengthSec)
    if (sliced.length > 0) next[kind] = sliced
  }
  return Object.keys(next).length > 0 ? next : undefined
}

/** Total clip gain in dB at clip-local `timeSec` (static gain plus gain envelope). */
export function clipGainDbAt(item, timeSec) {
  return (Number(item?.gainDb) || 0) + envelopeAt(item?.envelopes?.gainDb, timeSec)
}

/** Effective clip pan at clip-local `timeSec`, clamped to [-1, 1]. */
export function clipPanAt(item, timeSec) {
  const pan = (Number(item?.pan) || 0) + envelopeAt(item?.envelopes?.pan, timeSec)
  return Math.max(-1, Math.min(1, pan))
}
