/**
 * 卷帘窗的内置钢琴：不依赖声库和音源，点音即响。
 *
 * 三个正弦谐波加一条短促的指数包络，足够听清音高；声库演唱是另一条路径，
 * 两者永不叠播同一句（方案 §4 第 3 条）。
 */

export const HARMONICS = [
  { ratio: 1, gain: 1 },
  { ratio: 2, gain: 0.32 },
  { ratio: 3, gain: 0.12 },
]

export function noteFrequency(midi) {
  return 440 * 2 ** ((Number(midi) - 69) / 12)
}

/** 计划一个音的振荡器参数；纯函数，便于不启动音频就检查音高。 */
export function pianoPlan(midi) {
  return HARMONICS.map((harmonic) => ({
    frequency: noteFrequency(midi) * harmonic.ratio,
    gain: harmonic.gain,
  }))
}

/**
 * 一个钢琴声部。`context` 和 `destination` 由调用方提供，组件和测试可以
 * 共用同一份；`stopAll` 在暂停、切模式和退出时清掉余音。
 */
export function createPiano(context, destination) {
  if (!context) throw new Error('浏览器不支持 WebAudio，内置钢琴无法发声')
  const target = destination ?? context.destination
  let active = []

  function play(midi, { durationSec = 0.55, velocity = 0.16, when = 0 } = {}) {
    const start = context.currentTime + Math.max(0, when)
    const end = start + Math.max(0.08, durationSec) + 0.18
    const nodes = []
    for (const harmonic of pianoPlan(midi)) {
      const oscillator = context.createOscillator()
      const gain = context.createGain()
      oscillator.type = 'sine'
      oscillator.frequency.value = harmonic.frequency
      const peak = Math.max(0.0002, velocity * harmonic.gain)
      gain.gain.setValueAtTime(0.0001, start)
      gain.gain.exponentialRampToValueAtTime(peak, start + 0.012)
      gain.gain.exponentialRampToValueAtTime(0.0001, end)
      oscillator.connect(gain)
      gain.connect(target)
      oscillator.start(start)
      oscillator.stop(end + 0.02)
      nodes.push({ oscillator, gain })
      oscillator.onended = () => {
        try { gain.disconnect() } catch { /* already gone */ }
        active = active.filter((entry) => entry.oscillator !== oscillator)
      }
    }
    active.push(...nodes)
    return nodes
  }

  function stopAll() {
    for (const node of active) {
      try { node.oscillator.stop() } catch { /* already stopped */ }
      try { node.gain.disconnect() } catch { /* already gone */ }
    }
    active = []
  }

  return { play, stopAll }
}
