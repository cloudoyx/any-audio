#!/usr/bin/env node
/**
 * 卷帘窗几何与绘制（方案 §4）。
 *
 * 时间/音高映射、命中测试、循环选区、波形列聚合，以及用记录型 ctx 调用
 * 真实绘制函数，保证画布代码不会在浏览器里才第一次报错。
 * Run: node test/roll-geometry.mjs
 */
import assert from 'node:assert/strict'
import {
  DEFAULT_VIEW_SEC, KEY_WIDTH, defaultView, dragDeltaToNote, followView, formatSeconds,
  fullView, gridStep, hitTest, isBlackKey, layoutRoll, loopFromDrag, normalizeView, panView,
  notesInRect, pitchName, selectionRect, viewThumb, waveformColumns, zoomView,
} from '../src/client/clipbay/roll/geometry.js'
import { DARK, drawRoll, drawRuler, drawWaveform } from '../src/client/clipbay/roll/draw.js'

let passed = 0
let failed = 0
function test(name, run) {
  try {
    run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.stack || error}`)
  }
}

const layout = layoutRoll({ width: 1000, height: 300, durationSec: 10, low: 48, high: 72 })
const editor = {
  durationSec: 10,
  notes: [
    { id: 'n1', start: 1, dur: 1, midi: 60, lyric: '一' },
    { id: 'n2', start: 5, dur: 2, midi: 64, lyric: '二' },
  ],
}

test('time and pitch map both ways without losing the edges', () => {
  assert.equal(layout.xOf(0), KEY_WIDTH)
  assert.equal(layout.xOf(10), 1000)
  assert.ok(Math.abs(layout.secOf(layout.xOf(3.5)) - 3.5) < 1e-9)
  assert.equal(layout.secOf(0), 0, 'left of the keyboard clamps to zero')
  assert.equal(layout.secOf(5000), 10)
  assert.equal(layout.midiOf(layout.yOf(60) + 1), 60)
  assert.equal(layout.midiOf(-50), 72)
  assert.equal(layout.midiOf(5000), 48)
  assert.ok(Math.abs(layout.rowHeight - (300 - 12) / 25) < 1e-9)
})

test('hit testing finds the note body and both resize edges', () => {
  const note = editor.notes[0]
  const rect = layout.noteRect(note)
  const centre = hitTest(editor, layout, rect.x + rect.width / 2, rect.y + rect.height / 2)
  assert.equal(centre.kind, 'note')
  assert.equal(centre.id, 'n1')
  assert.equal(centre.edge, null)
  const left = hitTest(editor, layout, rect.x + 1, rect.y + rect.height / 2)
  assert.equal(left.edge, 'start')
  const right = hitTest(editor, layout, rect.x + rect.width - 1, rect.y + rect.height / 2)
  assert.equal(right.edge, 'end')
  const empty = hitTest(editor, layout, layout.xOf(8), layout.yOf(50))
  assert.equal(empty.kind, 'empty')
  assert.ok(Math.abs(empty.sec - 8) < 0.001)
  assert.equal(empty.midi, 50)
})

test('dragging maps pixels to clamped time and semitones', () => {
  const drag = dragDeltaToNote(layout, editor.notes[0], { dxPx: layout.pxPerSec, dyPx: layout.rowHeight })
  assert.ok(Math.abs(drag.start - 2) < 1e-9)
  assert.equal(drag.midi, 59)
  for (const midi of [57, 59, 61, 63]) {
    const dyPx = layout.yOf(midi) - layout.yOf(editor.notes[0].midi)
    assert.equal(dragDeltaToNote(layout, editor.notes[0], { dyPx }).midi, midi)
  }
  assert.equal(dragDeltaToNote(layout, editor.notes[0], { dyPx: -128 * layout.rowHeight }).midi, 127)
  assert.equal(dragDeltaToNote(layout, editor.notes[0], { dyPx: 128 * layout.rowHeight }).midi, 0)
})

test('marquee selection uses the visible note rectangles and handles every drag direction', () => {
  const a = layout.noteRect(editor.notes[0])
  const b = layout.noteRect(editor.notes[1])
  const inner = { x: a.x + a.width / 2, y: a.y + a.height / 2 }
  assert.deepEqual(selectionRect(inner, { x: inner.x + 20, y: inner.y + 10 }), { x: inner.x, y: inner.y, width: 20, height: 10 })
  assert.deepEqual(selectionRect({ x: 80, y: 50 }, { x: 20, y: 10 }), { x: 20, y: 10, width: 60, height: 40 })
  const aroundA = [{ x: a.x - 3, y: a.y - 2 }, { x: a.x + a.width + 3, y: a.y + a.height + 2 }]
  assert.deepEqual(notesInRect(editor, layout, aroundA[0], aroundA[1]), ['n1'])
  assert.deepEqual(notesInRect(editor, layout, aroundA[1], aroundA[0]), ['n1'], 'drag up-left selects too')
  assert.deepEqual(notesInRect(editor, layout, { x: a.x + 1, y: a.y + 1 }, { x: a.x + a.width - 1, y: a.y + a.height - 1 }), ['n1'], 'touching inside a long note counts')
  assert.deepEqual(notesInRect(editor, layout, { x: a.x + 2, y: a.y + 2 }, { x: b.x + b.width - 2, y: b.y + b.height - 2 }), ['n1', 'n2'])
  assert.deepEqual(notesInRect(editor, layout, { x: b.x - 2, y: b.y + 2 }, { x: b.x + b.width - 2, y: b.y + b.height - 2 }), ['n2'], 'a box starting in the gap before the next note selects only that note')
  assert.deepEqual(notesInRect(editor, layout, { x: a.x + 2, y: a.y + 2 }, { x: b.x - 2, y: b.y + b.height - 2 }), ['n1'], 'the gap before the next note does not select it')
  assert.deepEqual(notesInRect(editor, layout, { x: layout.xOf(7), y: layout.yOf(50) }, { x: layout.xOf(8), y: layout.yOf(52) }), [], 'empty area selects nothing')
  assert.deepEqual(notesInRect(editor, layout, { x: 20, y: 20 }, { x: 30, y: 30 }), [], 'a box in the piano keyboard margin selects nothing')
  assert.deepEqual(notesInRect(editor, layout, { x: 50, y: 50 }, { x: 50, y: 90 }), [], 'zero width selects nothing')
  const clamped = notesInRect(editor, layout, { x: a.x, y: b.y - 10 }, { x: 100000, y: 100000 })
  assert.deepEqual(clamped, ['n1', 'n2'])
})

test('drawRoll highlights every selected note and draws a dashed marquee', () => {
  const ctx = fakeContext()
  ctx.setLineDash = (value) => ctx.calls.push({ name: 'setLineDash', args: [value] })
  ctx.strokeRect = (...args) => ctx.calls.push({ name: 'strokeRect', args })
  drawRoll(ctx, {
    layout, editor, selectionIds: new Set(['n1', 'n2']), colors: DARK,
    marquee: { x: 40, y: 30, width: 120, height: 80 }, playheadSec: 1,
  })
  const fills = ctx.calls.filter((call) => call.name === 'fillStyle').map((call) => call.args[0])
  assert.equal(fills.filter((value) => value === DARK.noteSelected).length, 2, 'both selected notes are highlighted')
  assert.ok(fills.includes(DARK.marquee), 'the selection rectangle is filled')
  assert.deepEqual(ctx.calls.find((call) => call.name === 'setLineDash').args[0], [4, 3])
  assert.ok(ctx.calls.some((call) => call.name === 'strokeRect' && call.args[0] === 40.5 && call.args[1] === 30.5))
})

test('loop drag keeps a positive range and rejects a click', () => {
  assert.equal(loopFromDrag(5, 5, 10), null)
  assert.deepEqual(loopFromDrag(6, 2, 10), { from: 2, to: 6 })
  assert.deepEqual(loopFromDrag(-2, 20, 10), { from: 0, to: 10 })
})

test('grid step and labels stay readable at a normal width', () => {
  const step = gridStep(120, 1000)
  assert.ok(step >= 1 && step <= 30)
  assert.equal(formatSeconds(65.4), '1:05.4')
  assert.equal(pitchName(60), 'C4')
  assert.equal(pitchName(61), 'C♯4')
  assert.equal(isBlackKey(61), true)
  assert.equal(isBlackKey(60), false)
})

test('waveform columns aggregate the material buckets onto pixels', () => {
  const peaks = {
    bucketsPerSecond: 50,
    min: Array.from({ length: 500 }, (_, index) => -Math.abs(Math.sin(index))),
    max: Array.from({ length: 500 }, (_, index) => Math.abs(Math.sin(index))),
  }
  const columns = waveformColumns(peaks, layoutWindows(), { fromSec: 0, toSec: 10 })
  assert.ok(columns.length > 100)
  assert.ok(columns.every((column) => column.min <= 0 && column.max >= 0))
  assert.equal(waveformColumns(null, layoutWindows(), {}).length, 0)
})

test('a view window maps one second to the same x on every canvas', () => {
  const viewed = layoutRoll({
    width: 800, height: 200, durationSec: 60, low: 48, high: 72, keyWidth: 0,
    view: { fromSec: 10, spanSec: 20 },
  })
  assert.equal(viewed.xOf(10), 0)
  assert.equal(viewed.xOf(20), 400)
  assert.equal(viewed.xOf(30), 800)
  assert.equal(viewed.secOf(200), 15)
  assert.equal(viewed.secOf(-50), 10, 'left of the window clamps to its start')
  assert.equal(viewed.secOf(5000), 30, 'right of the window clamps to its end')
  assert.ok(Math.abs(viewed.pxPerSec - 40) < 1e-9)
  // 音符可以伸出窗口；画布负责裁，命中和绘制都不该被压扁到边上。
  assert.ok(viewed.noteRect({ start: 5, dur: 1, midi: 60 }).x < 0)
  const empty = hitTest(editor, viewed, viewed.xOf(24), viewed.yOf(60))
  assert.equal(empty.kind, 'empty')
  assert.ok(Math.abs(empty.sec - 24) < 1e-9)
  assert.equal(hitTest(editor, viewed, viewed.xOf(1), viewed.yOf(60)).kind, 'empty', 'a note left of the window is not hit')
})

test('opening a long song starts in a readable window, not the whole song', () => {
  const opened = defaultView(237, { firstNoteSec: 11.4 })
  assert.equal(opened.spanSec, DEFAULT_VIEW_SEC)
  assert.equal(DEFAULT_VIEW_SEC, 15)
  assert.ok(opened.fromSec > 10.5 && opened.fromSec < 11.4, 'the first note sits near the left edge')
  assert.ok(opened.fromSec + opened.spanSec <= 237)
  const short = defaultView(9, { firstNoteSec: 1 })
  assert.deepEqual(short, { fromSec: 0, spanSec: 9, toSec: 9 })
  assert.equal(defaultView(237, { firstNoteSec: 236 }).fromSec, 222, 'never runs past the end')
  assert.equal(defaultView(237, { firstNoteSec: 3 }).fromSec, 0, 'an early first note keeps the playhead in view')
})

test('zoom keeps the anchor fixed and clamps at both ends', () => {
  const start = { fromSec: 10, spanSec: 20 }
  const inside = zoomView(start, { anchorSec: 20, factor: 0.5, durationSec: 60 })
  assert.equal(inside.spanSec, 10)
  assert.equal(inside.fromSec, 15, 'the anchored second stays at the same relative position')
  assert.equal((20 - inside.fromSec) / inside.spanSec, 0.5)
  const left = zoomView({ fromSec: 0, spanSec: 20 }, { anchorSec: 0, factor: 2, durationSec: 60 })
  assert.equal(left.fromSec, 0)
  assert.equal(left.spanSec, 40)
  const right = zoomView({ fromSec: 40, spanSec: 20 }, { anchorSec: 60, factor: 2, durationSec: 60 })
  assert.equal(right.toSec, 60)
  const tiny = zoomView(start, { anchorSec: 20, factor: 0.001, durationSec: 60 })
  assert.ok(tiny.spanSec >= 2, 'zoom-in stops before a single note fills the screen')
})

test('pan, follow and the scrollbar thumb keep the window honest', () => {
  assert.deepEqual(panView({ fromSec: 10, spanSec: 20 }, { deltaSec: 5, durationSec: 60 }),
    { fromSec: 15, spanSec: 20, toSec: 35 })
  assert.equal(panView({ fromSec: 10, spanSec: 20 }, { deltaSec: 500, durationSec: 60 }).toSec, 60)
  assert.equal(followView({ fromSec: 10, spanSec: 20 }, 20, { durationSec: 60 }).fromSec, 10, 'a visible playhead does not move the page')
  const paged = followView({ fromSec: 10, spanSec: 20 }, 31, { durationSec: 60 })
  assert.ok(paged.fromSec > 10 && paged.fromSec + paged.spanSec > 31)
  assert.equal(followView({ fromSec: 0, spanSec: 60 }, 30, { durationSec: 60 }).fromSec, 0, 'a fitted view never pages')
  assert.deepEqual(viewThumb({ fromSec: 10, spanSec: 20 }, 60), { left: 1 / 6, width: 1 / 3 })
  assert.deepEqual(fullView(60), { fromSec: 0, spanSec: 60, toSec: 60 })
  assert.equal(normalizeView({ fromSec: 50, spanSec: 5 }, 60).toSec, 55, 'a window that already fits is not pushed right')
  assert.equal(normalizeView({ fromSec: 58, spanSec: 5 }, 60).toSec, 60, 'a window that would run past the end is pulled back')
  assert.equal(normalizeView({ fromSec: -5, spanSec: 5 }, 60).fromSec, 0)
})

function layoutWindows() {
  return layout
}

function fakeContext() {
  const calls = []
  const remember = (name) => (...args) => { calls.push({ name, args }) }
  const context = {
    calls,
    fillRect: remember('fillRect'),
    clearRect: remember('clearRect'),
    fillText: remember('fillText'),
    beginPath: remember('beginPath'),
    closePath: remember('closePath'),
    moveTo: remember('moveTo'),
    lineTo: remember('lineTo'),
    quadraticCurveTo: remember('quadraticCurveTo'),
    stroke: remember('stroke'),
    fill: remember('fill'),
    roundRect: remember('roundRect'),
    rect: remember('rect'),
    clip: remember('clip'),
    save: remember('save'),
    restore: remember('restore'),
    set fillStyle(value) { calls.push({ name: 'fillStyle', args: [value] }) },
    set strokeStyle(value) { calls.push({ name: 'strokeStyle', args: [value] }) },
    set lineWidth(value) { calls.push({ name: 'lineWidth', args: [value] }) },
    set font(value) { calls.push({ name: 'font', args: [value] }) },
    set textBaseline(value) { calls.push({ name: 'textBaseline', args: [value] }) },
  }
  return context
}

test('drawRoll paints rows, notes, lyrics, playhead and loop', () => {
  const ctx = fakeContext()
  drawRoll(ctx, {
    layout,
    editor,
    selection: 'n1',
    hover: 'n2',
    colors: DARK,
    gridStepSec: 1,
    playheadSec: 3,
    loop: { from: 2, to: 4 },
    window: { from: 0, to: 10 },
    phrases: [{ start: 1, end: 2 }, { start: 5, end: 7 }],
  })
  assert.ok(ctx.calls.some((call) => call.name === 'clearRect'))
  assert.ok(ctx.calls.filter((call) => call.name === 'fillRect').length > 20)
  assert.ok(ctx.calls.some((call) => call.name === 'fillText'))
  assert.ok(ctx.calls.some((call) => call.name === 'roundRect'), 'notes use rounded rectangles')
})

test('drawRuler and drawWaveform paint without a DOM', () => {
  const ruler = fakeContext()
  drawRuler(ruler, { layout: layoutRoll({ width: 1000, height: 24, durationSec: 10, low: 48, high: 72 }), colors: DARK, gridStepSec: 1, playheadSec: 4 })
  assert.ok(ruler.calls.some((call) => call.name === 'fillText'))

  const wave = fakeContext()
  const peaks = {
    bucketsPerSecond: 50,
    min: new Array(500).fill(-0.4),
    max: new Array(500).fill(0.4),
  }
  drawWaveform(wave, { layout: layoutRoll({ width: 1000, height: 56, durationSec: 10, low: 48, high: 72 }), peaks, colors: DARK })
  assert.ok(wave.calls.filter((call) => call.name === 'fillRect').length > 100)
})

test('drawing inside a window paints only that window and keeps the shared playhead', () => {
  const windowed = layoutRoll({
    width: 600, height: 220, durationSec: 60, low: 58, high: 66, keyWidth: 0,
    view: { fromSec: 30, spanSec: 10 },
  })
  const grid = fakeContext()
  drawRoll(grid, {
    layout: windowed, editor: { durationSec: 60, notes: [
      { id: 'a', start: 2, dur: 1, midi: 60, lyric: '早' },
      { id: 'b', start: 33, dur: 1, midi: 64, lyric: '晚' },
    ] },
    colors: DARK, gridStepSec: 1, playheadSec: 35,
    window: { from: 0, to: 60 }, phrases: [],
  })
  assert.equal(grid.calls.filter((call) => call.name === 'roundRect').length, 1, 'only the visible note is drawn')
  assert.ok(grid.calls.some((call) => call.name === 'strokeStyle' && call.args[0] === DARK.playhead))
  const lyric = grid.calls.filter((call) => call.name === 'fillText').map((call) => call.args[0])
  assert.deepEqual(lyric, ['晚'])

  const ruler = fakeContext()
  drawRuler(ruler, { layout: windowed, colors: DARK, gridStepSec: 1, playheadSec: 35 })
  const labels = ruler.calls.filter((call) => call.name === 'fillText')
  assert.ok(labels.length >= 5 && labels.length <= 12, `one label per visible second (${labels.length})`)
  assert.ok(labels.every((call) => call.args[1] >= 0 && call.args[1] <= windowed.width))

  const wave = fakeContext()
  drawWaveform(wave, {
    layout: windowed, peaks: { bucketsPerSecond: 50, min: new Array(3000).fill(-0.4), max: new Array(3000).fill(0.4) },
    colors: DARK, playheadSec: 35,
  })
  assert.ok(wave.calls.some((call) => call.name === 'strokeStyle' && call.args[0] === DARK.playhead))
  assert.ok(wave.calls.filter((call) => call.name === 'fillRect').length >= 500, 'the whole window is filled with columns')
})

console.log(`\n${passed}/${passed + failed} passed`)
if (failed) process.exitCode = 1
