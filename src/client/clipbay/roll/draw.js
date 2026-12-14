/**
 * 卷帘窗绘制：钢琴网格、歌词、波形轨、标尺、播放线。
 *
 * 所有尺寸用 CSS 像素；组件负责 devicePixelRatio 缩放。绘制函数只读状态，
 * 不修改 editor，因此同一份状态可以在浏览器和测试桩上画。
 */
import { formatSeconds, waveformColumns } from './geometry.js'

export const DARK = {
  gridBg: '#171b21',
  rowWhite: '#20252d',
  rowBlack: '#171b21',
  gridLine: 'rgba(255,255,255,0.055)',
  majorLine: 'rgba(255,255,255,0.14)',
  rest: 'rgba(0,0,0,0.16)',
  outside: 'rgba(0,0,0,0.32)',
  text: '#aab4c4',
  note: '#59d4bd',
  noteText: '#08292d',
  noteSelected: '#ffcf83',
  noteSelectedText: '#352208',
  noteHover: '#8fe8dc',
  noteEdge: 'rgba(255,255,255,0.28)',
  playhead: '#ff7a7a',
  loop: 'rgba(113,159,255,0.16)',
  loopEdge: 'rgba(113,159,255,0.7)',
  wave: 'rgba(178,205,255,0.66)',
  rulerBg: '#1c2029',
  rulerText: '#a9b2c0',
}

export const LIGHT = {
  gridBg: '#ffffff',
  rowWhite: '#fbfcfe',
  rowBlack: '#eef1f6',
  gridLine: 'rgba(20,30,50,0.07)',
  majorLine: 'rgba(20,30,50,0.16)',
  rest: 'rgba(20,30,50,0.045)',
  outside: 'rgba(20,30,50,0.08)',
  text: '#5b6575',
  note: '#2f9e8f',
  noteText: '#eafffb',
  noteSelected: '#d98a1f',
  noteSelectedText: '#ffffff',
  noteHover: '#3fb8a6',
  noteEdge: 'rgba(255,255,255,0.7)',
  playhead: '#d64545',
  loop: 'rgba(60,110,230,0.12)',
  loopEdge: 'rgba(60,110,230,0.6)',
  wave: 'rgba(70,110,190,0.55)',
  rulerBg: '#f3f5f9',
  rulerText: '#5b6575',
}

function roundedRect(ctx, x, y, width, height, radius) {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2))
  if (typeof ctx.roundRect === 'function') {
    ctx.beginPath()
    ctx.roundRect(x, y, width, height, r)
    return
  }
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + width - r, y)
  ctx.quadraticCurveTo(x + width, y, x + width, y + r)
  ctx.lineTo(x + width, y + height - r)
  ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height)
  ctx.lineTo(x + r, y + height)
  ctx.quadraticCurveTo(x, y + height, x, y + height - r)
  ctx.lineTo(x, y + r)
  ctx.quadraticCurveTo(x, y, x + r, y)
  ctx.closePath()
}

function shadeRange(ctx, layout, colors, fromSec, toSec, color) {
  const from = layout.xOf(fromSec)
  const to = layout.xOf(toSec)
  if (!(to > from)) return
  ctx.fillStyle = color
  ctx.fillRect(from, 0, to - from, layout.height)
}

/**
 * 画钢琴网格。`gridStepSec` 是主网格间隔；`phrases` 是显示用分句（停顿处淡色）。
 */
export function drawRoll(ctx, { layout, editor, selection, hover, playheadSec, loop, colors = DARK, gridStepSec = 1, window: clipWindow, phrases = [] }) {
  const c = colors
  ctx.clearRect(0, 0, layout.width, layout.height)
  ctx.fillStyle = c.gridBg
  ctx.fillRect(0, 0, layout.width, layout.height)

  // 音高行：黑键行压暗，白键行保持可读。
  for (let midi = layout.low; midi <= layout.high; midi++) {
    const y = layout.yOf(midi)
    const black = [1, 3, 6, 8, 10].includes(((midi % 12) + 12) % 12)
    ctx.fillStyle = black ? c.rowBlack : c.rowWhite
    ctx.fillRect(layout.keyWidth, y, layout.usableWidth, layout.rowHeight)
    ctx.strokeStyle = c.gridLine
    ctx.beginPath()
    ctx.moveTo(layout.keyWidth, y + layout.rowHeight)
    ctx.lineTo(layout.width, y + layout.rowHeight)
    ctx.stroke()
  }

  // 片段之外（素材被裁剪的部分）压暗：编辑仍可进行，但一眼看得出听不见。
  if (clipWindow) {
    shadeRange(ctx, layout, c, 0, clipWindow.from, c.outside)
    shadeRange(ctx, layout, c, clipWindow.to, layout.durationSec, c.outside)
  }

  // 分句之间的停顿：淡色底，提示这里会换气，但不是用户可以维护的参数。
  for (let index = 0; index < phrases.length - 1; index++) {
    shadeRange(ctx, layout, c, phrases[index].end, phrases[index + 1].start, c.rest)
  }

  // 时间网格。
  const step = Math.max(0.1, Number(gridStepSec) || 1)
  for (let sec = 0; sec <= layout.durationSec + 1e-6; sec += step) {
    const x = layout.xOf(sec)
    const beam = Math.abs(sec % (step * 5)) < 1e-6
    ctx.strokeStyle = beam ? c.majorLine : c.gridLine
    ctx.beginPath()
    ctx.moveTo(x, 0)
    ctx.lineTo(x, layout.height)
    ctx.stroke()
  }

  if (loop) {
    shadeRange(ctx, layout, c, loop.from, loop.to, c.loop)
    for (const edge of [loop.from, loop.to]) {
      const x = layout.xOf(edge)
      ctx.strokeStyle = c.loopEdge
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, layout.height)
      ctx.stroke()
    }
  }

  // 音符。
  ctx.textBaseline = 'middle'
  for (const note of editor?.notes ?? []) {
    const rect = layout.noteRect(note)
    const selected = note.id === selection
    const hovered = note.id === hover
    roundedRect(ctx, rect.x + 0.5, rect.y + 0.5, Math.max(2, rect.width - 1), Math.max(2, rect.height - 1), 4)
    ctx.fillStyle = selected ? c.noteSelected : hovered ? c.noteHover : c.note
    ctx.fill()
    ctx.strokeStyle = c.noteEdge
    ctx.lineWidth = selected ? 1.5 : 0.75
    ctx.stroke()
    if (rect.width >= 13 && layout.rowHeight >= 10 && note.lyric) {
      const room = Math.max(1, Math.floor((rect.width - 6) / 7))
      const text = note.lyric.length > room ? `${note.lyric.slice(0, Math.max(1, room - 1))}…` : note.lyric
      ctx.fillStyle = selected ? c.noteSelectedText : c.noteText
      ctx.font = `${Math.min(13, Math.max(10, layout.rowHeight - 4))}px "Segoe UI","Microsoft YaHei",sans-serif`
      ctx.fillText(text, rect.x + 4, rect.y + rect.height / 2)
    }
  }

  // 播放线。
  if (Number.isFinite(playheadSec) && playheadSec >= 0 && playheadSec <= layout.durationSec) {
    const x = layout.xOf(playheadSec)
    ctx.strokeStyle = c.playhead
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(x, 0)
    ctx.lineTo(x, layout.height)
    ctx.stroke()
  }
}

/** 标尺：秒刻度、循环选区、播放线。 */
export function drawRuler(ctx, { layout, colors = DARK, gridStepSec = 1, loop, playheadSec }) {
  const c = colors
  ctx.clearRect(0, 0, layout.width, layout.height)
  ctx.fillStyle = c.rulerBg
  ctx.fillRect(0, 0, layout.width, layout.height)
  if (loop) {
    shadeRange(ctx, layout, c, loop.from, loop.to, c.loop)
    for (const edge of [loop.from, loop.to]) {
      const x = layout.xOf(edge)
      ctx.strokeStyle = c.loopEdge
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, layout.height)
      ctx.stroke()
    }
  }
  const step = Math.max(0.1, Number(gridStepSec) || 1)
  ctx.fillStyle = c.rulerText
  ctx.font = '10px "Segoe UI","Microsoft YaHei",sans-serif'
  ctx.textBaseline = 'middle'
  for (let sec = 0; sec <= layout.durationSec + 1e-6; sec += step) {
    const x = layout.xOf(sec)
    ctx.strokeStyle = c.majorLine
    ctx.beginPath()
    ctx.moveTo(x, layout.height - 5)
    ctx.lineTo(x, layout.height)
    ctx.stroke()
    if (layout.width - x > 30) ctx.fillText(formatSeconds(sec), x + 4, layout.height / 2 - 1)
  }
  if (Number.isFinite(playheadSec)) {
    const x = layout.xOf(playheadSec)
    ctx.fillStyle = c.playhead
    ctx.beginPath()
    ctx.moveTo(x - 4, 0)
    ctx.lineTo(x + 4, 0)
    ctx.lineTo(x, 6)
    ctx.closePath()
    ctx.fill()
  }
}

/** 素材波形：素材时间与原谱同一条轴。 */
export function drawWaveform(ctx, { layout, peaks, colors = DARK, window: clipWindow }) {
  const c = colors
  ctx.clearRect(0, 0, layout.width, layout.height)
  ctx.fillStyle = c.gridBg
  ctx.fillRect(0, 0, layout.width, layout.height)
  const middle = layout.height / 2
  ctx.strokeStyle = c.gridLine
  ctx.beginPath()
  ctx.moveTo(layout.keyWidth, middle)
  ctx.lineTo(layout.width, middle)
  ctx.stroke()

  if (clipWindow) {
    shadeRange(ctx, layout, c, 0, clipWindow.from, c.outside)
    shadeRange(ctx, layout, c, clipWindow.to, layout.durationSec, c.outside)
  }

  const columns = waveformColumns(peaks, layout)
  if (columns.length === 0) return
  ctx.fillStyle = c.wave
  const half = Math.max(1, middle - 2)
  columns.forEach((column, index) => {
    const top = middle - Math.min(1, Math.abs(column.max)) * half
    const bottom = middle + Math.min(1, Math.abs(column.min)) * half
    ctx.fillRect(layout.keyWidth + index, top, 1, Math.max(1, bottom - top))
  })
}
