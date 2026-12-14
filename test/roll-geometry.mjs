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
  KEY_WIDTH, dragDeltaToNote, formatSeconds, gridStep, hitTest, isBlackKey, layoutRoll,
  loopFromDrag, pitchName, waveformColumns,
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
  assert.equal(drag.midi, 61)
  const up = dragDeltaToNote(layout, editor.notes[0], { dyPx: -800 })
  assert.equal(up.midi, 0, 'dragging far above the keyboard clamps to MIDI 0')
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

console.log(`\n${passed}/${passed + failed} passed`)
if (failed) process.exitCode = 1
