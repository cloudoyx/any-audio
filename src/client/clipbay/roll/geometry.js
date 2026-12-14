/**
 * 卷帘窗的几何：时间/音高到像素的映射、命中测试、网格步长。
 *
 * 纯函数、不碰 DOM，浏览器和 Node 测试用同一份换算。键盘占左侧固定宽度，
 * 波形轨与钢琴网格共用这条时间轴，所以播放线在两块画布上位置一致。
 */

export const KEY_WIDTH = 58
export const NOTE_EDGE_PX = 6
export const MIN_NOTE_PX = 3

export function pitchName(midi) {
  const names = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B']
  const value = Math.round(Number(midi))
  return `${names[((value % 12) + 12) % 12]}${Math.floor(value / 12) - 1}`
}

export function isBlackKey(midi) {
  return [1, 3, 6, 8, 10].includes(((Math.round(Number(midi)) % 12) + 12) % 12)
}

/** 网格步长：同一屏宽下挑一个读得清的秒数间隔。 */
export function gridStep(durationSec, width) {
  const usable = Math.max(1, Number(width) - KEY_WIDTH)
  const candidates = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120]
  const wanted = durationSec / Math.max(4, usable / 70)
  return candidates.find((step) => step >= wanted) ?? candidates[candidates.length - 1]
}

export function formatSeconds(sec) {
  const value = Math.max(0, Number(sec) || 0)
  const minutes = Math.floor(value / 60)
  const seconds = value - minutes * 60
  return `${minutes}:${seconds.toFixed(1).padStart(4, '0')}`
}

/**
 * 一屏布局。`width` 是整个卷帘窗宽度（含键盘），`height` 是网格高度。
 */
export function layoutRoll({ width, height, durationSec, low, high, keyWidth = KEY_WIDTH, padTop = 6, padBottom = 6 }) {
  const safeDuration = Math.max(0.1, Number(durationSec) || 0.1)
  const rows = Math.max(1, Number(high) - Number(low) + 1)
  const usableWidth = Math.max(1, Number(width) - keyWidth)
  const rowHeight = Math.max(2, (Number(height) - padTop - padBottom) / rows)
  const pxPerSec = usableWidth / safeDuration
  const layout = {
    width: Number(width),
    height: Number(height),
    durationSec: safeDuration,
    low: Number(low),
    high: Number(high),
    rows,
    keyWidth,
    padTop,
    padBottom,
    rowHeight,
    pxPerSec,
    usableWidth,
    xOf(sec) { return keyWidth + Math.max(0, Math.min(safeDuration, Number(sec))) * pxPerSec },
    secOf(x) { return Math.max(0, Math.min(safeDuration, (Number(x) - keyWidth) / pxPerSec)) },
    yOf(midi) { return padTop + (Number(high) - Number(midi)) * rowHeight },
    midiOf(y) {
      const row = Math.floor((Number(y) - padTop) / rowHeight)
      return Math.max(Number(low), Math.min(Number(high), Number(high) - row))
    },
    noteRect(note) {
      return {
        x: layout.xOf(note.start),
        y: layout.yOf(note.midi),
        width: Math.max(MIN_NOTE_PX, note.dur * pxPerSec),
        height: Math.max(2, rowHeight - 1),
      }
    },
  }
  return layout
}

/**
 * 命中一个音符（含两端缩放区）或空白。
 * 靠上的音符优先，后画的在视觉上也压在前面。
 */
export function hitTest(editor, layout, x, y, { edgePx = NOTE_EDGE_PX } = {}) {
  const notes = [...(editor?.notes ?? [])].sort((a, b) => a.start - b.start)
  for (let index = notes.length - 1; index >= 0; index--) {
    const note = notes[index]
    const rect = layout.noteRect(note)
    if (x < rect.x - 1 || x > rect.x + rect.width + 1) continue
    if (y < rect.y || y > rect.y + rect.height) continue
    const edgeWidth = Math.min(edgePx, Math.max(3, rect.width / 3))
    if (x <= rect.x + edgeWidth) return { kind: 'note', id: note.id, note, edge: 'start' }
    if (x >= rect.x + rect.width - edgeWidth) return { kind: 'note', id: note.id, note, edge: 'end' }
    return { kind: 'note', id: note.id, note, edge: null }
  }
  return { kind: 'empty', sec: layout.secOf(x), midi: layout.midiOf(y) }
}

/** 标尺上的循环选区：拖动时给出两个端点，拖动结束保留。 */
export function loopFromDrag(fromSec, toSec, durationSec) {
  const from = Math.max(0, Math.min(Number(fromSec), Number(toSec)))
  const to = Math.min(Number(durationSec), Math.max(Number(fromSec), Number(toSec)))
  if (!(to - from > 0.02)) return null
  return { from, to }
}

/** 拖一个音符的结果（时间与音高），供组件在 pointermove 里反复调用。 */
export function dragDeltaToNote(layout, note, { dxPx = 0, dyPx = 0 } = {}) {
  const dSec = dxPx / layout.pxPerSec
  const dRow = Math.round(dyPx / layout.rowHeight)
  return {
    start: Math.max(0, note.start + dSec),
    midi: Math.max(0, Math.min(127, note.midi + dRow)),
  }
}

/** 一条素材波形按当前布局聚合到像素列。 */
export function waveformColumns(peaks, layout, { fromSec = 0, toSec = layout.durationSec } = {}) {
  const rate = Number(peaks?.bucketsPerSecond) || 0
  if (!(rate > 0) || !Array.isArray(peaks?.min) || !Array.isArray(peaks?.max)) return []
  const total = Math.min(peaks.min.length, peaks.max.length)
  const startSec = Math.max(0, Math.min(fromSec, toSec))
  const endSec = Math.min(layout.durationSec, Math.max(fromSec, toSec))
  const columns = Math.max(1, Math.round((layout.xOf(endSec) - layout.xOf(startSec))))
  const out = []
  for (let column = 0; column < columns; column++) {
    const at = startSec + ((endSec - startSec) * column) / columns
    const next = startSec + ((endSec - startSec) * (column + 1)) / columns
    const fromBucket = Math.max(0, Math.min(total - 1, Math.floor(at * rate)))
    const toBucket = Math.max(fromBucket + 1, Math.min(total, Math.ceil(next * rate)))
    let low = 0
    let high = 0
    for (let bucket = fromBucket; bucket < toBucket; bucket++) {
      if (peaks.min[bucket] < low) low = peaks.min[bucket]
      if (peaks.max[bucket] > high) high = peaks.max[bucket]
    }
    out.push({ min: low, max: high })
  }
  return out
}
