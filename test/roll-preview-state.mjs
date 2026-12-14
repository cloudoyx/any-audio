#!/usr/bin/env node
/**
 * 「修改后演唱」的声音来源判定（纯函数）。
 *
 * 三种答案必须互斥，且只认音符内容：没有改动 = 原音就是最新；改过且试听
 * 正好对应这份音符 = 只播试听；其余一律等，绝不回退原音或复用上一版。
 * Run: node test/roll-preview-state.mjs
 */
import assert from 'node:assert/strict'
import { createEditor, draftKey, moveNote } from '../src/client/clipbay/roll/model.js'
import { needsRenderBeforePlay, previewMatches, previewUnchanged, takeSource } from '../src/client/clipbay/roll/preview-state.js'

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

const score = {
  materialId: 'mat_sing',
  durationSec: 6,
  notes: [
    { id: 'n1', start: 0.5, dur: 1, midi: 60, lyric: '一' },
    { id: 'n2', start: 2, dur: 1, midi: 62, lyric: '二' },
  ],
  phrases: [{ scoreStart: 0.5, scoreEnd: 3, materialStart: 0.5, materialEnd: 3.2 }],
  voicebank: 'Qixuan',
  device: 'cpu',
}
const editor = createEditor(score, { trackId: 'trk', itemId: 'itm' })
const edited = moveNote(editor, 'n1', { midi: 67 })
const keyOf = (current) => draftKey(current)

const ready = { status: 'ready', key: keyOf(edited), buffer: { duration: 6 } }
const stale = { status: 'ready', key: keyOf(editor), buffer: { duration: 6 } }

test('没有改动时原音就是最新声音，不因为还留着一份试听就改播它', () => {
  assert.equal(takeSource(editor, ready), 'current')
  assert.equal(takeSource(editor, null), 'current')
  assert.equal(needsRenderBeforePlay(editor, ready, 2), false)
})

test('改动后的试听正好对应这份音符时才播它', () => {
  assert.equal(takeSource(edited, ready), 'preview')
  assert.equal(previewMatches(edited, ready), true)
  assert.equal(needsRenderBeforePlay(edited, ready, 2), false)
})

test('试听属于上一版音符时是 wait，不拿它冒充新结果', () => {
  assert.equal(takeSource(edited, stale), 'wait')
  assert.equal(previewMatches(edited, stale), false)
  assert.equal(needsRenderBeforePlay(edited, stale, 2), true)
})

test('服务端确认改动等于原谱时按原音播，这是同一份声音，不是旧结果', () => {
  const unchanged = { status: 'current', key: keyOf(edited) }
  assert.equal(previewUnchanged(edited, unchanged), true)
  assert.equal(takeSource(edited, unchanged), 'current')
})

test('渲染中或没有可解码缓冲都只能等', () => {
  assert.equal(takeSource(edited, { status: 'rendering', key: keyOf(edited) }), 'wait')
  assert.equal(takeSource(edited, { status: 'ready', key: keyOf(edited) }), 'wait')
  assert.equal(takeSource(edited, { status: 'ready', key: keyOf(edited), buffer: null }), 'wait')
  assert.equal(takeSource(edited, { status: 'error', key: keyOf(edited), error: 'x' }), 'wait')
})

test('等待只属于修改后演唱模式；当前演唱和钢琴不会为了它白跑声库', () => {
  assert.equal(needsRenderBeforePlay(edited, stale, 0), false)
  assert.equal(needsRenderBeforePlay(edited, stale, 1), false)
  assert.equal(needsRenderBeforePlay(edited, stale, 2), true)
})

test('没有编辑器时不假装有声音来源', () => {
  assert.equal(takeSource(null, ready), 'none')
  assert.equal(needsRenderBeforePlay(null, ready, 2), false)
})

console.log(`\n${passed}/${passed + failed} passed`)
if (failed) process.exitCode = 1
