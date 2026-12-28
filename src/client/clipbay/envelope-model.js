/**
 * Pure helpers for clip volume and pan automation curves.
 *
 * Point times are seconds relative to the start of the clip (0..outSec-inSec),
 * strictly ascending. Values are offsets from the clip static gain / pan, and
 * empty curves are omitted from `item.envelopes` so untouched clips keep the
 * exact shape they had before automation existed.
 */

import { envelopeAt } from '../../project/envelopes.js'

export { envelopeAt }
export const ENVELOPE_KINDS = ['gainDb', 'pan']
export const ENVELOPE_LIMITS = Object.freeze({ gainDb: [-60, 24], pan: [-2, 2] })
export const MIN_POINT_GAP_SEC = 0.001

const EPS = 1e-6

export function tidy(value) {
  return Number(Number(value).toFixed(6))
}

export function clampEnvelopeValue(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export function limitsFor(kind) {
  return ENVELOPE_LIMITS[kind] ?? ENVELOPE_LIMITS.gainDb
}

export function envelopeLength(item) {
  return Math.max(0, Number(item?.outSec) - Number(item?.inSec))
}


/** Read one curve defensively without mutating stored data. */
export function readEnvelope(item, kind, duration = envelopeLength(item)) {
  const raw = item?.envelopes?.[kind]
  if (!Array.isArray(raw) || raw.length === 0) return []
  const [min, max] = limitsFor(kind)
  const sorted = raw
    .filter((point) => point && Number.isFinite(Number(point.timeSec)) && Number.isFinite(Number(point.value)))
    .map((point) => ({
      timeSec: tidy(clampEnvelopeValue(Number(point.timeSec), 0, duration)),
      value: tidy(clampEnvelopeValue(Number(point.value), min, max)),
    }))
    .sort((a, b) => a.timeSec - b.timeSec)
  const out = []
  for (const point of sorted) {
    if (out.length && point.timeSec - out[out.length - 1].timeSec < EPS) continue
    out.push(point)
  }
  return out
}

export function readEnvelopes(item) {
  const out = {}
  for (const kind of ENVELOPE_KINDS) {
    const points = readEnvelope(item, kind)
    if (points.length) out[kind] = points
  }
  return out
}

export function samePoints(a, b) {
  if (a.length !== b.length) return false
  return a.every((point, index) => point.timeSec === b[index].timeSec && point.value === b[index].value)
}

export function errorText(code, kind, duration) {
  const [min, max] = limitsFor(kind)
  const unit = kind === 'gainDb' ? 'dB' : ''
  switch (code) {
    case 'duplicate-time':
      return { zh: '这个时间已经有控制点了，请换一个时间', en: 'A point already exists at this time' }
    case 'time-order':
      return { zh: `时间必须在 0–${duration} 秒内，且严格位于相邻控制点之间`, en: `Time must be between 0 and ${duration}s, strictly between neighbouring points` }
    case 'time-range':
      return { zh: `时间必须在 0 到 ${duration} 秒之间`, en: `Time must be between 0 and ${duration}s` }
    case 'value-range':
      return { zh: `数值必须在 ${min} 到 ${max} ${unit}之间`, en: `Value must be between ${min} and ${max}${unit ? ' ' + unit : ''}` }
    case 'kind-mismatch':
      return { zh: '剪贴板里是另一种包络，请切到对应曲线再粘贴', en: 'Clipboard holds the other envelope type; switch to that curve first' }
    default:
      return { zh: '请输入有效的数字', en: 'Enter valid numbers' }
  }
}

function failure(code, kind, duration) {
  return { ok: false, code, error: errorText(code, kind, duration) }
}

export function insertPoint(points, { timeSec, value }, duration, kind) {
  const time = Number(timeSec)
  const val = Number(value)
  const [min, max] = limitsFor(kind)
  if (!Number.isFinite(time) || time < -EPS || time > duration + EPS) return failure('time-range', kind, duration)
  if (!Number.isFinite(val) || val < min || val > max) return failure('value-range', kind, duration)
  const at = tidy(clampEnvelopeValue(time, 0, duration))
  if (points.some((point) => Math.abs(point.timeSec - at) < EPS)) return failure('duplicate-time', kind, duration)
  const next = [...points.map((point) => ({ ...point })), { timeSec: at, value: tidy(val) }]
    .sort((a, b) => a.timeSec - b.timeSec)
  return { ok: true, points: next, index: next.findIndex((point) => point.timeSec === at) }
}

export function updatePoint(points, index, patch, duration, kind) {
  if (!points[index]) return failure('invalid', kind, duration)
  const [min, max] = limitsFor(kind)
  let nextTime = points[index].timeSec
  let nextValue = points[index].value
  if (patch.timeSec !== undefined) {
    const time = Number(patch.timeSec)
    if (!Number.isFinite(time) || time < -EPS || time > duration + EPS) return failure('time-range', kind, duration)
    nextTime = tidy(clampEnvelopeValue(time, 0, duration))
    const prev = points[index - 1]
    const next = points[index + 1]
    if ((prev && nextTime <= prev.timeSec + EPS) || (next && nextTime >= next.timeSec - EPS)) {
      return failure('time-order', kind, duration)
    }
  }
  if (patch.value !== undefined) {
    const value = Number(patch.value)
    if (!Number.isFinite(value) || value < min || value > max) return failure('value-range', kind, duration)
    nextValue = tidy(value)
  }
  const nextPoints = points.map((point, at) => (at === index ? { timeSec: nextTime, value: nextValue } : { ...point }))
  return { ok: true, points: nextPoints, index }
}

/**
 * Move a set of points by one shared offset without crossing unselected
 * neighbours or leaving [0, duration]. Optional `snapAnchorTime` aligns the
 * dragged point to a beat before the shared offset is bounded.
 */
export function translatePoints(points, selectedIndices, deltaTime, deltaValue, duration, kind, options = {}) {
  const selected = [...new Set(selectedIndices)].filter((index) => index >= 0 && index < points.length).sort((a, b) => a - b)
  if (!selected.length) return { points: points.map((point) => ({ ...point })), deltaTime: 0, deltaValue: 0, selected }
  const chosen = new Set(selected)
  const [minValue, maxValue] = limitsFor(kind)
  const anchor = options.anchorIndex !== undefined && chosen.has(options.anchorIndex) ? options.anchorIndex : selected[0]
  let dt = Number(deltaTime) || 0
  if (typeof options.snapAnchorTime === 'function') {
    dt = options.snapAnchorTime(points[anchor].timeSec + dt) - points[anchor].timeSec
  }
  let minDt = -Infinity
  let maxDt = Infinity
  for (const index of selected) {
    let lower = 0
    for (let j = index - 1; j >= 0; j--) {
      if (!chosen.has(j)) { lower = points[j].timeSec + MIN_POINT_GAP_SEC; break }
    }
    let upper = duration
    for (let j = index + 1; j < points.length; j++) {
      if (!chosen.has(j)) { upper = points[j].timeSec - MIN_POINT_GAP_SEC; break }
    }
    minDt = Math.max(minDt, lower - points[index].timeSec)
    maxDt = Math.min(maxDt, upper - points[index].timeSec)
  }
  dt = clampEnvelopeValue(dt, minDt, maxDt)

  let minDv = -Infinity
  let maxDv = Infinity
  for (const index of selected) {
    minDv = Math.max(minDv, minValue - points[index].value)
    maxDv = Math.min(maxDv, maxValue - points[index].value)
  }
  const dv = clampEnvelopeValue(Number(deltaValue) || 0, minDv, maxDv)
  const next = points.map((point, index) => chosen.has(index)
    ? { timeSec: tidy(point.timeSec + dt), value: tidy(point.value + dv) }
    : { ...point })
  return { points: next, deltaTime: dt, deltaValue: dv, selected }
}

export function deletePoints(points, indices) {
  const remove = new Set(indices)
  return points.filter((_, index) => !remove.has(index)).map((point) => ({ ...point }))
}

/** Build a clipboard record for the chosen points (or the whole curve). */
export function copyPoints(kind, points, indices = []) {
  const chosen = indices.length
    ? points.filter((_, index) => indices.includes(index))
    : points
  if (!chosen.length) return null
  const origin = chosen[0].timeSec
  return {
    kind,
    originTimeSec: origin,
    points: chosen.map((point) => ({ timeSec: tidy(point.timeSec - origin), value: point.value })),
    fullPoints: points.map((point) => ({ ...point })),
  }
}

export function pastePoints(existing, clipboard, { mode = 'insert', atTimeSec = 0 } = {}, duration, kind) {
  if (!clipboard || clipboard.kind !== kind || !clipboard.points?.length) {
    return failure('kind-mismatch', kind, duration)
  }
  if (mode === 'replace') {
    const [min, max] = limitsFor(kind)
    const sorted = clipboard.fullPoints
      .map((point) => ({ timeSec: tidy(clampEnvelopeValue(point.timeSec, 0, duration)), value: tidy(clampEnvelopeValue(point.value, min, max)) }))
      .sort((a, b) => a.timeSec - b.timeSec)
    const next = []
    for (const point of sorted) {
      if (next.length && point.timeSec - next[next.length - 1].timeSec < EPS) continue
      next.push(point)
    }
    return { ok: true, points: next, indices: next.map((_, index) => index) }
  }
  const anchor = Number(atTimeSec)
  const start = Number.isFinite(anchor) ? anchor : 0
  // Merge on a strict grid of times: pasted points win an exact collision.
  const merged = existing.map((point) => ({ ...point }))
  const touched = new Set()
  for (const point of clipboard.points) {
    const time = tidy(start + point.timeSec)
    if (time < -EPS || time > duration + EPS) continue
    const at = Math.max(0, Math.min(duration, time))
    const found = merged.findIndex((entry) => Math.abs(entry.timeSec - at) < EPS)
    if (found >= 0) {
      merged[found] = { timeSec: at, value: tidy(point.value) }
      touched.add(at)
    } else {
      merged.push({ timeSec: at, value: tidy(point.value) })
      touched.add(at)
    }
  }
  merged.sort((a, b) => a.timeSec - b.timeSec)
  const indices = merged.map((point, index) => (touched.has(point.timeSec) ? index : -1)).filter((index) => index >= 0)
  return { ok: true, points: merged, indices }
}

export function buildEnvelopes(currentEnvelopes, kind, points) {
  const next = {}
  const gain = kind === 'gainDb' ? points : currentEnvelopes?.gainDb
  const pan = kind === 'pan' ? points : currentEnvelopes?.pan
  if (Array.isArray(gain) && gain.length) next.gainDb = gain.map((point) => ({ timeSec: point.timeSec, value: point.value }))
  if (Array.isArray(pan) && pan.length) next.pan = pan.map((point) => ({ timeSec: point.timeSec, value: point.value }))
  return next
}

export function envelopesEqual(a, b) {
  return JSON.stringify(a ?? {}) === JSON.stringify(b ?? {})
}

/** Project-level pure edit used by both live audition and committed history. */
export function applyEnvelopeEdit(project, { trackId, itemId, envelopes }) {
  const next = structuredClone(project)
  const track = (next.tracks ?? []).find((entry) => entry.id === trackId)
  const item = track?.items?.find((entry) => entry.id === itemId)
  if (!item) return { project: next, changed: false, item: null }
  const normalized = {}
  for (const kind of ENVELOPE_KINDS) {
    const clean = readEnvelope({ envelopes: { [kind]: envelopes?.[kind] } }, kind, envelopeLength(item))
    if (clean.length) normalized[kind] = clean
  }
  const current = readEnvelopes(item)
  const changed = !envelopesEqual(current, normalized)
  if (changed) {
    if (Object.keys(normalized).length) item.envelopes = normalized
    else delete item.envelopes
  }
  return { project: next, changed, item }
}