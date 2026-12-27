import { timing } from '../../project/music-grid.js'

// A separate monitor connected only to the playback destination. Schedule a short
// lookahead against the audio clock, not one click per UI frame.
export function startClicks(ctx, { base, at, end }, grid, volume) {
  const { beat, count, compound } = timing(grid)
  const live = new Set()
  let next = Math.ceil((base - grid.offsetSec) / beat - 1e-7)
  function fill() {
    const now = ctx.currentTime
    const current = base + now - at
    next = Math.max(next, Math.ceil((current - 0.035 - grid.offsetSec) / beat))
    while (true) {
      const time = grid.offsetSec + beat * next
      if (time >= end - 1e-7 || time > current + 0.13) break
      const n = (next % count + count) % count
      next++
      const when = Math.max(now, at + time - base)
      const sub = compound && n % 3 === 0
      const tone = ctx.createOscillator()
      const amp = ctx.createGain()
      tone.frequency.value = n === 0 ? 1550 : sub ? 1130 : 820
      amp.gain.setValueAtTime(0, when)
      amp.gain.linearRampToValueAtTime(volume * (n === 0 ? 0.32 : sub ? 0.23 : 0.15), when + 0.002)
      amp.gain.exponentialRampToValueAtTime(0.0001, when + 0.038)
      tone.connect(amp)
      amp.connect(ctx.destination)
      tone.onended = () => { tone.disconnect(); amp.disconnect(); live.delete(tone) }
      live.add(tone)
      tone.start(when)
      tone.stop(when + 0.04)
    }
  }
  fill()
  const timer = setInterval(fill, 35)
  return () => {
    clearInterval(timer)
    for (const tone of live) { tone.disconnect(); tone.stop() }
    live.clear()
  }
}

export function clickMonitor() {
  let clock, stop, settings
  const refresh = () => {
    stop?.()
    stop = null
    if (clock && settings?.grid && settings.enabled && settings.volume > 0)
      stop = startClicks(clock.ctx, clock, settings.grid, settings.volume)
  }
  return {
    configure(grid, enabled, volume) {
      if (settings?.enabled === enabled && settings?.volume === volume &&
        settings?.grid?.bpm === grid?.bpm && settings?.grid?.meter === grid?.meter &&
        settings?.grid?.offsetSec === grid?.offsetSec) return
      settings = { grid, enabled, volume }
      refresh()
    },
    start(ctx, base, at, end) { clock = { ctx, base, at, end }; refresh() },
    stop() { clock = null; refresh() },
  }
}
