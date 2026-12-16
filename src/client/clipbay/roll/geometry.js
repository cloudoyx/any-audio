/**
 * 卷帘窗的几何：时间/音高到像素的映射、命中测试、网格步长、可视窗口。
 *
 * 纯函数、不碰 DOM，浏览器和 Node 测试用同一份换算。键盘占左侧固定宽度，
 * 波形轨、标尺和钢琴网格共用同一条时间轴与同一个可视窗口，所以播放线在
 * 三块画布上的位置一致；缩放和横向滚动只改 `view`，不改谱。
 *
 * 时间一律是素材秒数（与谱同一原点），工程秒只在组件里做映射。
 */

export const KEY_WIDTH = 58
export const NOTE_EDGE_PX = 6
export const MIN_NOTE_PX = 3
/**
 * 行高下限：音域跨度大时不再把每个音压成一条线，低于这个高度字和音都点不准。
 * 装不下就纵向滚动，装得下（小音域）仍然一屏显示。
 */
export const MIN_ROW_HEIGHT = 22

/**
 * 打开长曲时默认显示多长。
 *
 * 15 秒是拿四首真实整曲量出来的：中位音符 0.32–0.53 秒，在 1200px 左右的
 * 网格上每个音有 25–42px，一个中文字或一个两三个字母的英文词完整可读；
 * 整曲用「适应」看，不是默认。
 */
export const DEFAULT_VIEW_SEC = 15
/** 放到最大时的可视长度；再短只会看到两三个音。 */
export const MIN_VIEW_SEC = 2

export function pitchName(midi) {
  const names = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B']
  const value = Math.round(Number(midi))
  return `${names[((value % 12) + 12) % 12]}${Math.floor(value / 12) - 1}`
}

export function isBlackKey(midi) {
  return [1, 3, 6, 8, 10].includes(((Math.round(Number(midi)) % 12) + 12) % 12)
}

/**
 * 网格步长：按当前可见长度挑一个读得清的秒数间隔。
 * `keyWidth` 是画布左侧留给键盘的宽度，卷帘窗的画布传 0。
 */
export function gridStep(durationSec, width, keyWidth = KEY_WIDTH) {
  const usable = Math.max(1, Number(width) - keyWidth)
  const candidates = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300]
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
 * 把任意窗口收进 [0, duration]：长度夹在 [minSpan, duration]，起点不让窗口越界。
 * 窗口用素材秒；`spanSec` 就是这一屏看到的时间长度。
 */
export function normalizeView(view, durationSec, { minSpanSec = MIN_VIEW_SEC } = {}) {
  const duration = Math.max(0.1, Number(durationSec) || 0.1)
  const minSpan = Math.min(duration, Math.max(0.05, Number(minSpanSec) || 0.05))
  let from = Number(view?.fromSec ?? view?.from)
  if (!Number.isFinite(from)) from = 0
  let span = Number(view?.spanSec ?? (Number.isFinite(view?.toSec) ? view.toSec - from : NaN))
  if (!Number.isFinite(span)) span = duration
  span = Math.max(minSpan, Math.min(duration, span))
  from = Math.max(0, Math.min(duration - span, from))
  return { fromSec: from, spanSec: span, toSec: from + span }
}

/** 整曲：缩到能看见全长。 */
export function fullView(durationSec) {
  const duration = Math.max(0.1, Number(durationSec) || 0.1)
  return { fromSec: 0, spanSec: duration, toSec: duration }
}

/**
 * 打开长曲时的默认窗口：显示 DEFAULT_VIEW_SEC 秒。
 *
 * 起唱在窗口前半段时从 0 开始，播放线就在眼前；长前奏（第一个音很靠后）才把
 * 窗口挪到第一个音附近。短曲直接整曲显示。
 */
export function defaultView(durationSec, { firstNoteSec = 0, spanSec = DEFAULT_VIEW_SEC, leadSec = 0.4 } = {}) {
  const duration = Math.max(0.1, Number(durationSec) || 0.1)
  const span = Math.min(duration, Math.max(MIN_VIEW_SEC, Number(spanSec) || DEFAULT_VIEW_SEC))
  const first = Math.max(0, Math.min(duration, Number(firstNoteSec) || 0))
  const framed = Math.max(0, Math.min(duration - span, first - Math.max(0, leadSec)))
  const from = first <= span / 2 ? 0 : framed
  return normalizeView({ fromSec: from, spanSec: span }, duration)
}

/**
 * 以 `anchorSec` 为定点缩放：这个时间点在屏上的相对位置不变，所以滚轮停在
 * 哪个音上就围着哪个音放大。没有锚点时用窗口中心。
 */
export function zoomView(view, { factor = 1, anchorSec, durationSec, minSpanSec = MIN_VIEW_SEC } = {}) {
  const duration = Math.max(0.1, Number(durationSec) || 0.1)
  const current = normalizeView(view, duration, { minSpanSec })
  const anchor = Number.isFinite(Number(anchorSec))
    ? Math.max(current.fromSec, Math.min(current.toSec, Number(anchorSec)))
    : current.fromSec + current.spanSec / 2
  const ratio = current.spanSec > 0 ? (anchor - current.fromSec) / current.spanSec : 0
  const wanted = current.spanSec * Math.max(0.05, Number(factor) || 1)
  const minSpan = Math.min(duration, Math.max(0.05, Number(minSpanSec) || 0.05))
  const span = Math.max(minSpan, Math.min(duration, wanted))
  return normalizeView({ fromSec: anchor - ratio * span, spanSec: span }, duration, { minSpanSec })
}

/** 横向滚动：窗口长度不变，只挪起点。 */
export function panView(view, { deltaSec = 0, durationSec } = {}) {
  const duration = Math.max(0.1, Number(durationSec) || 0.1)
  const current = normalizeView(view, duration, { minSpanSec: 0.05 })
  return normalizeView({ fromSec: current.fromSec + (Number(deltaSec) || 0), spanSec: current.spanSec }, duration, { minSpanSec: 0.05 })
}

/**
 * 播放时让播放线留在窗口里：越过右侧 94% 就翻一页，把它放回左侧 12%。
 * 没有越界时返回原对象，避免每帧都改状态。
 */
export function followView(view, sec, { durationSec, rightEdge = 0.94, leftEdge = 0.12 } = {}) {
  const duration = Math.max(0.1, Number(durationSec) || 0.1)
  const current = normalizeView(view, duration, { minSpanSec: 0.05 })
  const at = Number(sec)
  if (!Number.isFinite(at)) return current
  if (current.spanSec >= duration - 1e-6) return current
  const edge = current.fromSec + current.spanSec * rightEdge
  if (at < current.fromSec || at > edge) {
    const from = at - current.spanSec * leftEdge
    const next = normalizeView({ fromSec: from, spanSec: current.spanSec }, duration, { minSpanSec: 0.05 })
    if (Math.abs(next.fromSec - current.fromSec) < 1e-6) return current
    return next
  }
  return current
}

/** 可见长度占整曲的比例，滚动条用。 */
export function viewThumb(view, durationSec) {
  const duration = Math.max(0.1, Number(durationSec) || 0.1)
  const current = normalizeView(view, duration, { minSpanSec: 0.05 })
  const width = Math.max(0.02, current.spanSec / duration)
  const left = Math.max(0, Math.min(1 - width, current.fromSec / duration))
  return { left, width }
}

/** 一屏布局。`width` 是整个卷帘窗宽度（含键盘），`height` 是网格高度。 */
export function layoutRoll({ width, height, durationSec, low, high, keyWidth = KEY_WIDTH, padTop = 6, padBottom = 6, view = null, minRowHeight = 0 }) {
  const safeDuration = Math.max(0.1, Number(durationSec) || 0.1)
  const window = normalizeView(view, safeDuration, { minSpanSec: 0.05 })
  const fromSec = window.fromSec
  const toSec = window.toSec
  const rows = Math.max(1, Number(high) - Number(low) + 1)
  const usableWidth = Math.max(1, Number(width) - keyWidth)
  const natural = (Number(height) - padTop - padBottom) / rows
  const rowHeight = Math.max(2, minRowHeight > 0 ? Math.max(minRowHeight, natural) : natural)
  // 画布按真实内容高度铺：装得下时等于视口，装不下时更高，由外层滚动。
  const contentHeight = padTop + rows * rowHeight + padBottom
  const pxPerSec = usableWidth / window.spanSec
  const clampSec = (sec) => Math.max(fromSec, Math.min(toSec, Number(sec) || 0))
  const layout = {
    width: Number(width),
    height: contentHeight,
    viewportHeight: Number(height),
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
    view: { fromSec, spanSec: window.spanSec, toSec },
    viewFromSec: fromSec,
    viewToSec: toSec,
    viewSpanSec: window.spanSec,
    xOf(sec) { return keyWidth + (clampSec(sec) - fromSec) * pxPerSec },
    secOf(x) { return Math.max(fromSec, Math.min(toSec, fromSec + (Number(x) - keyWidth) / pxPerSec)) },
    yOf(midi) { return padTop + (Number(high) - Number(midi)) * rowHeight },
    midiOf(y) {
      const row = Math.floor((Number(y) - padTop) / rowHeight)
      return Math.max(Number(low), Math.min(Number(high), Number(high) - row))
    },
    // 音符可以伸出窗口（画布本身裁掉），所以这里不夹时间：只被缩放夹住。
    noteRect(note) {
      return {
        x: keyWidth + (Number(note.start) - fromSec) * pxPerSec,
        y: layout.yOf(note.midi),
        width: Math.max(MIN_NOTE_PX, Number(note.dur) * pxPerSec),
        height: Math.max(2, rowHeight - 1),
      }
    },
  }
  return layout
}

/**
 * 命中一个音符（含两端缩放区）或空白。
 * 完全在窗口外的音符不参与命中，靠上的音符优先。
 */
export function hitTest(editor, layout, x, y, { edgePx = NOTE_EDGE_PX } = {}) {
  const notes = [...(editor?.notes ?? [])].sort((a, b) => a.start - b.start)
  for (let index = notes.length - 1; index >= 0; index--) {
    const note = notes[index]
    const rect = layout.noteRect(note)
    if (rect.x > layout.width + 1 || rect.x + rect.width < -1) continue
    if (x < rect.x - 1 || x > rect.x + rect.width + 1) continue
    if (y < rect.y || y > rect.y + rect.height) continue
    const edgeWidth = Math.min(edgePx, Math.max(3, rect.width / 3))
    if (x <= rect.x + edgeWidth) return { kind: 'note', id: note.id, note, edge: 'start' }
    if (x >= rect.x + rect.width - edgeWidth) return { kind: 'note', id: note.id, note, edge: 'end' }
    return { kind: 'note', id: note.id, note, edge: null }
  }
  return { kind: 'empty', sec: layout.secOf(x), midi: layout.midiOf(y) }
}

/** 框选矩形（两角）与音符矩形的相交判断。 */
export function notesInRect(editor, layout, a, b) {
  const viewLeft = Math.max(0, Number(layout?.keyWidth) || 0)
  const viewRight = Number(layout?.width) || 0
  const viewBottom = Number(layout?.height) || 0
  const left = Math.max(viewLeft, Math.min(Number(a?.x) || 0, Number(b?.x) || 0))
  const right = Math.min(viewRight, Math.max(Number(a?.x) || 0, Number(b?.x) || 0))
  const top = Math.max(0, Math.min(Number(a?.y) || 0, Number(b?.y) || 0))
  const bottom = Math.min(viewBottom, Math.max(Number(a?.y) || 0, Number(b?.y) || 0))
  if (!(right > left && bottom > top)) return []
  return (editor?.notes ?? []).filter((note) => {
    const rect = layout.noteRect(note)
    return rect.x < right && rect.x + rect.width > left && rect.y < bottom && rect.y + rect.height > top
  }).map((note) => note.id)
}

/** 把任意两个点收成规范矩形（左上与右下），给选框绘制和命中判断共用。 */
export function selectionRect(a, b) {
  return {
    x: Math.min(Number(a?.x) || 0, Number(b?.x) || 0),
    y: Math.min(Number(a?.y) || 0, Number(b?.y) || 0),
    width: Math.abs((Number(b?.x) || 0) - (Number(a?.x) || 0)),
    height: Math.abs((Number(b?.y) || 0) - (Number(a?.y) || 0)),
  }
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
    midi: Math.max(0, Math.min(127, note.midi - dRow)),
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
