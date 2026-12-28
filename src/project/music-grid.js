// Project time is always seconds. BPM counts quarter notes, even in compound meters.
export function placedGrid(grid, item, speed = 1) {
  if (!grid || !item || !(speed > 0)) return null
  const bpm = +(grid.bpm * speed).toFixed(6)
  const raw = item.startSec + (grid.offsetSec - item.inSec) / speed
  const bar = timing(grid).bar / speed
  // If trimming moved the first downbeat before project zero, use the next
  // downbeat on the same grid. Never clamp a pickup to an arbitrary phase.
  const offsetSec = +(raw < 0 ? raw + Math.ceil(-raw / bar - 1e-8) * bar : raw).toFixed(6)
  const next = { ...grid, bpm, offsetSec: Math.max(0, offsetSec) }
  return validGrid(next) ? next : null
}

export const METERS = ['2/4','3/4','4/4','5/4','6/4','7/4','3/8','5/8','6/8','7/8','9/8','12/8','2/2']
export const DIVISIONS = ['bar','1/2','1/4','1/8','1/16','1/32','1/4T','1/8T','1/16T']
export const DEFAULT_GRID = Object.freeze({
  bpm: 120, meter: '4/4', offsetSec: 0, display: 'both', division: '1/4', snap: false,
})
export function validGrid(g) {
  return g && typeof g === 'object' && !Array.isArray(g)
    && Object.keys(g).every(k => Object.hasOwn(DEFAULT_GRID, k))
    && Number.isFinite(g.bpm) && g.bpm >= 20 && g.bpm <= 400
    && METERS.includes(g.meter) && Number.isFinite(g.offsetSec) && g.offsetSec >= 0 && g.offsetSec <= 900
    && ['time','bars','both'].includes(g.display) && DIVISIONS.includes(g.division) && typeof g.snap === 'boolean'
}

export function timing(g) {
  const [count, unit] = g.meter.split('/').map(Number)
  const quarter = 60 / g.bpm
  const beat = quarter * 4 / unit
  const bar = count * beat
  const step = g.division === 'bar' ? bar : quarter * 4 / parseInt(g.division.slice(2), 10)
    * (g.division.endsWith('T') ? 2 / 3 : 1)
  return { count, unit, beat, bar, step, compound: unit === 8 && count >= 6 && count % 3 === 0 }
}

export function atBar(g, pos) {
  if (!validGrid(g)) throw new Error('Set musicGrid before using bar positions')
  const { count, bar, beat } = timing(g)
  const b = pos?.beat ?? 1
  if (!Number.isInteger(pos?.bar) || !Number.isFinite(b) || b < 1 || b >= count + 1)
    throw new Error('Use an integer bar and a 1-based beat within the meter')
  const seconds = +(g.offsetSec + (pos.bar - 1) * bar + (b - 1) * beat).toFixed(6)
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error('Bar position is outside the project timeline')
  return Math.max(0, seconds)
}

export function barPosition(g, seconds, fractional = false) {
  const { bar, beat, count } = timing(g)
  const index = Math.floor((seconds - g.offsetSec + 0.00000051) / bar)
  const local = seconds - g.offsetSec - index * bar
  if (fractional) {
    const part = Math.max(0, local / beat)
    return { bar: index + 1, beat: Math.abs(local - Math.round(part) * beat) <= 0.00000051
      ? 1 + Math.round(part) : +(1 + part).toFixed(8) }
  }
  return { bar: index + 1, beat: Math.min(count, 1 + Math.floor((local + 0.00000051) / beat)) }
}

// Restart subdivisions at each bar. A short last division always ends on the next bar.
export function snapTime(g, seconds) {
  if (!g?.snap || seconds === 0) return seconds
  const { bar, step } = timing(g)
  const start = g.offsetSec + Math.floor((seconds - g.offsetSec) / bar) * bar
  const a = start + Math.floor((seconds - start) / step) * step
  const b = Math.min(start + bar, a + step)
  return +(seconds - a < b - seconds ? a : b).toFixed(6)
}

export function gridMarks(g, from, to, scale) {
  if (!g || g.display === 'time' || !(scale > 0) || !Number.isFinite(from + to)) return []
  const { bar, beat, step, count } = timing(g)
  const stride = Math.max(1, 2 ** Math.ceil(Math.log2(45 / (scale * bar))))
  const startIndex = Math.floor((from - g.offsetSec) / bar)
  const marks = []
  const put = (sec, kind, label = '') => {
    if (sec >= from - 1e-7 && sec <= to + 1e-7) marks.push({ sec, kind, label })
  }
  const skip = bar * scale < 7 ? stride : 1
  for (let i = Math.floor(startIndex / skip) * skip; i <= (to - g.offsetSec) / bar + 1e-7; i += skip) {
    const at = g.offsetSec + i * bar
    put(at, 'bar', i % stride === 0 ? String(i + 1) : '')
    if (beat * scale >= 7) {
      for (let j = 1; j < count; j++)
        put(at + j * beat, 'beat', beat * scale >= 55 ? (i + 1) + '.' + (j + 1) : '')
    }
    if (step * scale >= 7 && step < bar) {
      for (let j = 1; j * step < bar - 1e-7; j++) {
        const ratio = j * step / beat
        if (Math.abs(ratio - Math.round(ratio)) > 1e-6) put(at + j * step, 'sub')
      }
    }
  }
  return marks.sort((a,b) => a.sec - b.sec)
}

// Accept a saved music.json or a compact Ears summary. Never apply automatically.
export function gridFromAnalysis(input, base = DEFAULT_GRID) {
  const data = input?.music ?? input
  const count = data?.meter?.beatsPerBar ?? data?.beatsPerBar
  const meter = data?.meter?.meterName ?? data?.meterName
  const bars = Array.isArray(data?.bars) ? data.bars : data?.firstBars
  const first = Array.isArray(bars) && bars.find(b => !b.pickup && Number.isFinite(b.startSec))
  const rate = data?.tempo?.bpm ?? data?.bpm
  if (!Number.isFinite(rate) || !first) return null
  const signature = METERS.includes(meter) ? meter : count === 6 ? '6/8' : count + '/4'
  const candidate = { ...base, bpm: +(rate * 4 / Number(signature.split('/')[1])).toFixed(5),
    offsetSec: first.startSec, meter: signature }
  return validGrid(candidate) ? candidate : null
}
