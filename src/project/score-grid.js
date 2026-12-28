import { DEFAULT_GRID, validGrid } from './music-grid.js'

// Only a declaration is safe to persist without asking. Score offsets are
// relative to the source, before placement and trimming in the arrangement.
export function declaredGrid(score) {
  const value = score?.musicGrid ?? (score?.bpm != null && score?.meter != null
    ? { bpm: score.bpm, meter: score.meter, offsetSec: score.offsetSec ?? 0 } : null)
  if (!value || value.bpm == null || !value.meter) return null
  const grid = { ...DEFAULT_GRID, ...value }
  return validGrid(grid) ? grid : null
}

// Legacy scores store note times in seconds. Fit a regular pulse to onsets,
// then compare recurring accents. Octave tempo and meter are ambiguous, so
// this is always a suggestion and sparse or unstable scores can abstain.
export function estimateGrid(score) {
  const attacks = []
  for (const track of score?.tracks ?? []) {
    for (const n of track.notes ?? []) {
      const [t,d,p,v] = Array.isArray(n) ? n : [n.t ?? n.start ?? n.time, n.d ?? n.dur ?? n.duration, n.p ?? n.pitch, n.v ?? n.velocity]
      if (!Number.isFinite(t) || t < 0 || t > 900) continue
      const weight = Math.min(2, +d || 0.25) * 0.45 + Math.min(127, +v || 88) / 127 + (Array.isArray(p) ? 0.7 : 0)
      attacks.push({ t, weight })
      if (attacks.length >= 12000) break
    }
    if (attacks.length >= 12000) break
  }
  attacks.sort((a,b) => a.t - b.t)
  const events = []
  for (const a of attacks) {
    const last = events.at(-1)
    if (last && a.t - last.t < 0.026) last.weight += a.weight
    else events.push(a)
    if (events.length === 1500) break
  }
  if (events.length < 12 || events.at(-1).t - events[0].t < 5) return null
  const zero = events[0].t
  const span = events.at(-1).t - zero
  const votes = new Map()
  for (let i = 0; i < events.length; i++) {
    for (let j = i + 1; j < Math.min(i + 17, events.length); j++) {
      const delta = events[j].t - events[i].t
      for (const count of [1,2,3,4,6,8]) {
        const bpm = Math.round(600 * count / delta) / 10
        if (bpm >= 48 && bpm <= 190) votes.set(bpm, (votes.get(bpm) ?? 0) + 1)
      }
    }
  }
  let best
  for (const [guess] of [...votes].sort((a,b) => b[1] - a[1]).slice(0,48)) {
    // Refine the period against the full phrase, not a rounded single interval.
    let xy = 0, xx = 0
    for (const { t } of events) {
      const x = Math.round((t - zero) * guess / 30) / 2
      if (Math.abs(x * 60 / guess - (t - zero)) < 0.065) {
        xy += x * (t - zero)
        xx += x * x
      }
    }
    if (!xy) continue
    const rate = 60 * xx / xy
    const bpm = Math.abs(rate - Math.round(rate)) < 0.015 ? Math.round(rate) : +rate.toFixed(3)
    const pulse = 60 / bpm
    const slots = new Map()
    let hits = 0, off = 0, on = 0
    for (const {t,weight} of events) {
      const slot = Math.round((t - zero) * 2 / pulse)
      if (Math.abs(t - zero - slot * pulse / 2) > 0.035) continue
      hits++
      if (slot % 2) off += weight
      else on += weight
      slots.set(slot, (slots.get(slot) ?? 0) + weight)
    }
    if (hits < events.length * 0.8 || !on) continue
    const beats = Math.round(span / pulse) + 1
    for (const count of [4,3]) {
      if (beats < count * 3) continue
      const groups = Array(count).fill(0)
      for (const [slot, weight] of slots) if (!(slot % 2)) groups[slot / 2 % count] += weight
      const peak = Math.max(...groups)
      const phase = groups.indexOf(peak)
      const accent = (peak * count / on - 1) / (count - 1)
      // Emphasise recurring downbeats over sheer note density: a guitar
      // arpeggio with continuous eighths need not be counted at double speed.
      const density = events.length / beats
      const value = hits / events.length + 0.65 * accent + 0.12 * Math.min(1, on / (on + off) * 1.8)
        + 0.18 * Math.min(1, density) - (bpm > 145 || bpm < 55 ? 0.04 : 0)
      if (!best || value > best.value) best = { value, bpm, count, phase, accent }
    }
  }
  if (!best) return null
  const { bpm, count, phase, accent } = best
  const offsetSec = +(zero + (accent >= 0.08 ? phase * 60 / bpm : 0)).toFixed(6)
  const grid = { ...DEFAULT_GRID, bpm, meter: (accent >= 0.08 ? count : 4) + '/4', offsetSec }
  return validGrid(grid) ? { grid, uncertain: accent < 0.08 } : null
}
