#!/usr/bin/env node
/**
 * 卷帘窗纯模型（方案 §4）。
 *
 * 不启动浏览器也不发声：编辑夹取、拆分/合并/延音、歌词、撤销所需的差异、
 * 草稿恢复、素材/工程时间映射都在这里验证。
 * Run: node test/roll-model.mjs
 */
import assert from 'node:assert/strict'
import {
  addNote, canMerge, changedDiff, changedSpan, clipWindow, createEditor, deleteNote, displayPhrases,
  draftKey, isDirty, legatoNote, mergeWithNext, moveNote, moveNotes, deleteNotes, neighbours, pitchRange, projectToScore,
  restoreDraft, rollMentionPayload, scoreForDraft, scoreToProject, splitNote, toSingNotes, updateNote,
} from '../src/client/clipbay/roll/model.js'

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

const serverScore = {
  materialId: 'mat_test01',
  editable: true,
  durationSec: 10,
  voicebank: 'Qixuan',
  device: 'cpu',
  notes: [
    { id: 'n1', start: 1, dur: 1, midi: 60, lyric: '一' },
    { id: 'n2', start: 2, dur: 0.5, midi: 62, lyric: '二' },
    { id: 'n3', start: 5, dur: 0.5, midi: 64, lyric: '三' },
  ],
  phrases: [
    { scoreStart: 1, scoreEnd: 2.5, materialStart: 1, materialEnd: 2.7 },
    { scoreStart: 5, scoreEnd: 5.5, materialStart: 5, materialEnd: 5.7 },
  ],
}

function editor() {
  return createEditor(serverScore, {
    trackId: 'trk_a', itemId: 'itm_a', item: { startSec: 20, inSec: 1, outSec: 6 },
  })
}

test('createEditor sorts notes and maps clip in-point to project time', () => {
  const value = editor()
  assert.deepEqual(value.notes.map((note) => note.id), ['n1', 'n2', 'n3'])
  // 素材 1.0s 在工程 20.0s（片段入点 1.0s）。
  assert.equal(scoreToProject(value, 1), 20)
  assert.equal(projectToScore(value, 20), 1)
  assert.equal(scoreToProject(value, 5), 24)
  assert.deepEqual(clipWindow(value), { from: 1, to: 6 })
  assert.equal(value.materialId, 'mat_test01')
})

test('a valid saved score with grace notes opens; the editor is not stricter than the format', () => {
  // The reviewed full-song takes contain 0.02–0.04 s grace notes. The score
  // format accepts them (src/project/score.js), so 改谱 must open them too.
  const value = createEditor({
    ...serverScore,
    notes: [
      { id: 'n1', start: 1, dur: 0.02, midi: 60, lyric: '一' },
      { id: 'n2', start: 1.02, dur: 0.04, midi: 62, lyric: '二' },
      { id: 'n3', start: 2, dur: 0.5, midi: 64, lyric: '三' },
    ],
  })
  assert.equal(value.notes.length, 3)
  assert.equal(value.notes[0].dur, 0.02)
  assert.equal(value.notes[1].dur, 0.04)
  assert.throws(() => createEditor({
    ...serverScore,
    notes: [{ id: 'n1', start: 0, dur: 0.01, midi: 60, lyric: '一' }],
  }), /不能短于 0\.02 秒/)
})

test('adding a note picks a free gap and gets a stable id', () => {
  const value = addNote(editor(), { start: 3, dur: 0.5, midi: 65, lyric: '新' })
  assert.equal(value.notes.length, 4)
  const added = value.notes.find((note) => note.lyric === '新')
  assert.equal(added.id, 'n4')
  assert.equal(added.start, 3)
  assert.equal(value.seq, 5)
})

test('dragging a note is clamped between its neighbours', () => {
  const value = editor()
  const moved = moveNote(value, 'n2', { start: 1.2, midi: 70 })
  const note = moved.notes.find((entry) => entry.id === 'n2')
  assert.equal(note.start, 2, 'n1 ends at 2.0; n2 may not start before it')
  assert.equal(note.midi, 70)
  const movedLater = moveNote(value, 'n2', { start: 4.9, midi: 62 })
  assert.equal(movedLater.notes.find((entry) => entry.id === 'n2').start, 4.5, 'stops before n3')
})

test('no-op edits return the same object instead of dirtying the score', () => {
  const value = editor()
  assert.equal(moveNote(value, 'n1', { start: 1, midi: 60 }), value)
  assert.equal(updateNote(value, 'n1', { lyric: '一' }), value)
  assert.equal(isDirty(value), false)
})

test('resizing both ends stops at the neighbouring note', () => {
  const value = editor()
  const shortened = updateNote(value, 'n1', { dur: 5 })
  assert.equal(shortened.notes.find((note) => note.id === 'n1').dur, 1, 'n2 starts at 2.0')
  const startMoved = updateNote(value, 'n2', { start: 1.2 })
  assert.equal(startMoved.notes.find((note) => note.id === 'n2').start, 2, 'blocked by n1 ending at 2.0')
})

test('a lyric can change on the same pitch, and empty means melisma', () => {
  let value = updateNote(editor(), 'n1', { lyric: '呀' })
  assert.equal(value.notes.find((note) => note.id === 'n1').lyric, '呀')
  value = updateNote(value, 'n1', { lyric: '' })
  assert.equal(value.notes.find((note) => note.id === 'n1').lyric, '')
  assert.ok(isDirty(value))
})

test('split leaves an empty lyric on the second half', () => {
  const value = splitNote(editor(), 'n1', 1.5)
  assert.equal(value.notes.length, 4)
  const left = value.notes.find((note) => note.id === 'n1')
  const right = value.notes.find((note) => note.id === 'n4')
  assert.equal(left.dur, 0.5)
  assert.equal(right.start, 1.5)
  assert.equal(right.dur, 0.5)
  assert.equal(right.lyric, '', '延音不重复唱同一个字')
  assert.equal(right.midi, left.midi)
})

test('merge keeps the first non-empty lyric and spans both notes', () => {
  const value = mergeWithNext(editor(), 'n1')
  assert.equal(value.notes.length, 2)
  const merged = value.notes.find((note) => note.id === 'n1')
  assert.equal(merged.start, 1)
  assert.equal(merged.dur, 1.5)
  assert.equal(merged.lyric, '一')
  assert.equal(canMerge(editor(), 'n3'), false)
})

test('legato pulls to the next note, or half a second at the end', () => {
  const value = legatoNote(editor(), 'n1')
  assert.equal(value.notes.find((note) => note.id === 'n1').dur, 1)
  const last = legatoNote(editor(), 'n3')
  assert.equal(last.notes.find((note) => note.id === 'n3').dur, 1)
})

test('deleting and re-adding reports the changed span', () => {
  let value = deleteNote(editor(), 'n3')
  assert.equal(value.notes.length, 2)
  let diff = changedDiff(value)
  assert.equal(diff.deleted.length, 1)
  assert.deepEqual(changedSpan(value), { start: 5, end: 5.5 })
  value = addNote(value, { start: 7, dur: 0.4, midi: 67, lyric: '补' })
  diff = changedDiff(value)
  assert.equal(diff.added.length, 1)
  assert.equal(diff.deleted.length, 1)
  assert.deepEqual(changedSpan(value), { start: 5, end: 7.4 })
})

test('draftKey changes with an edit, and restoreDraft keeps the base score', () => {
  const value = editor()
  const changed = updateNote(value, 'n1', { lyric: '改' })
  assert.notEqual(draftKey(changed), draftKey(value))
  const draft = scoreForDraft(changed)
  const restored = restoreDraft(editor(), draft)
  assert.equal(restored.notes.find((note) => note.id === 'n1').lyric, '改')
  assert.equal(restored.baseNotes.find((note) => note.id === 'n1').lyric, '一')
  assert.ok(isDirty(restored))
  assert.throws(() => restoreDraft(editor(), { ...draft, materialId: 'mat_other' }), /另一段素材/)
})

test('pitch range keeps at least fifteen semitones and stays inside MIDI', () => {
  const range = pitchRange(editor())
  assert.ok(range.high - range.low + 1 >= 15)
  assert.ok(range.low >= 0 && range.high <= 127)
  const low = pitchRange(createEditor({ ...serverScore, notes: [{ id: 'n1', start: 0, dur: 1, midi: 1, lyric: '' }] }))
  assert.ok(low.low >= 0)
})

test('display phrases split on rests and feed the sing format', () => {
  const value = editor()
  assert.equal(displayPhrases(value).length, 2)
  assert.deepEqual(toSingNotes(value)[0], [1, 1, 60, '一'])
  assert.equal(toSingNotes(value).length, 3)
})

test('deleting the last note is allowed and leaves an empty editable draft', () => {
  let value = editor()
  for (const id of ['n1', 'n2', 'n3']) value = deleteNote(value, id)
  assert.equal(value.notes.length, 0)
  assert.ok(isDirty(value))
  assert.deepEqual(neighbours(value, 'n1'), { prev: null, next: null, index: -1 })
})

test('moving a selected group shifts time and pitch together without touching other notes', () => {
  const value = editor()
  const moved = moveNotes(value, ['n1', 'n2'], { deltaSec: 0.25, deltaMidi: 2 })
  assert.deepEqual(moved.notes.map((note) => note.id), ['n1', 'n2', 'n3'])
  assert.deepEqual(moved.notes.map((note) => note.start), [1.25, 2.25, 5])
  assert.deepEqual(moved.notes.map((note) => note.midi), [62, 64, 64])
  assert.deepEqual(moved.notes.map((note) => note.dur), [1, 0.5, 0.5])
  assert.deepEqual(moved.notes.map((note) => note.lyric), ['一', '二', '三'])
  assert.ok(isDirty(moved))
  assert.equal(value.notes[0].start, 1, 'source editor stays untouched')
})

test('group move stops at unselected neighbours, score edges and MIDI limits', () => {
  const value = editor()
  assert.equal(moveNotes(value, ['n1'], { deltaSec: 0, deltaMidi: 0 }), value)
  assert.equal(moveNotes(value, ['missing'], { deltaSec: 1, deltaMidi: 1 }), value)
  const touching = moveNotes(value, ['n1', 'n2'], { deltaSec: 1, deltaMidi: 0 })
  assert.equal(touching.notes.find((note) => note.id === 'n1').start, 2)
  assert.equal(touching.notes.find((note) => note.id === 'n2').start, 3)
  assert.equal(touching.notes.find((note) => note.id === 'n3').start, 5)
  const left = moveNotes(value, ['n1', 'n2'], { deltaSec: -4, deltaMidi: 0 })
  assert.equal(left.notes.find((note) => note.id === 'n1').start, 0)
  assert.equal(left.notes.find((note) => note.id === 'n2').start, 1)
  const right = moveNotes(value, ['n1', 'n2'], { deltaSec: 100, deltaMidi: 0 })
  assert.equal(right.notes.find((note) => note.id === 'n2').start + 0.5, 5, 'group ends at the next note')
  assert.ok(Math.abs(right.notes.find((note) => note.id === 'n1').start - 3.5) < 1e-9)
  const trailing = moveNotes(value, ['n2', 'n3'], { deltaSec: 100, deltaMidi: 0 })
  assert.ok(Math.abs(trailing.notes.find((note) => note.id === 'n2').start - 6.5) < 1e-9)
  assert.ok(Math.abs(trailing.notes.find((note) => note.id === 'n3').start - 9.5) < 1e-9, 'the group respects the score end')
  assert.equal(trailing.notes.find((note) => note.id === 'n1').start, 1, 'the note before the group stays fixed')
  const outside = moveNotes(value, ['n3'], { deltaSec: -100, deltaMidi: 0 })
  assert.ok(Math.abs(outside.notes.find((note) => note.id === 'n3').start - 2.5) < 1e-9, 'an unselected neighbour blocks the move')
  assert.equal(outside.notes.find((note) => note.id === 'n2').start, 2)
  const skipped = moveNotes(value, ['n1', 'n3'], { deltaSec: 1, deltaMidi: 0 })
  assert.equal(skipped.notes.find((note) => note.id === 'n2').start, 2, 'an unselected note between selected notes stays put')
  assert.equal(skipped.notes.find((note) => note.id === 'n3').start, 5, 'a selected note cannot jump over an unselected neighbour')
  assert.equal(skipped.notes.find((note) => note.id === 'n1').start, 1)
  const skippedLeft = moveNotes(value, ['n1', 'n3'], { deltaSec: -1, deltaMidi: 0 })
  assert.equal(skippedLeft.notes.find((note) => note.id === 'n1').start, 0)
  assert.equal(skippedLeft.notes.find((note) => note.id === 'n3').start, 4)
  assert.equal(skippedLeft.notes.find((note) => note.id === 'n2').start, 2)
  const low = moveNotes(value, ['n1'], { deltaMidi: -100 })
  assert.equal(low.notes.find((note) => note.id === 'n1').midi, 0)
  const high = moveNotes(value, ['n1'], { deltaMidi: 100 })
  assert.equal(high.notes.find((note) => note.id === 'n1').midi, 127)
  assert.throws(() => moveNotes(value, ['n1'], { deltaSec: NaN }), /有效的偏移量/)
})

test('deleting selected notes is one edit and leaves the unselected notes unchanged', () => {
  const value = editor()
  assert.equal(deleteNotes(value, ['missing']), value)
  const next = deleteNotes(value, ['n1', 'n3'])
  assert.deepEqual(next.notes.map((note) => note.id), ['n2'])
  assert.deepEqual(next.notes[0], value.notes[1])
  assert.equal(changedDiff(next).deleted.length, 2)
  assert.deepEqual(changedSpan(next), { start: 1, end: 5.5 })
  assert.ok(isDirty(next))
})

test('the mention payload carries the clip and the selected syllable in project time', () => {
  const value = editor()
  const payload = rollMentionPayload(value, 'n2', { trackName: '主唱' })
  assert.equal(payload.trackId, 'trk_a')
  assert.equal(payload.itemId, 'itm_a')
  assert.equal(payload.trackName, '主唱')
  assert.equal(payload.fromSec, 21, 'n2 starts at 2.0s in the material; clip starts at 20s with inSec 1')
  assert.equal(payload.toSec, 21.5)
  assert.equal(payload.selected.id, 'n2')
  assert.equal(payload.selected.lyric, '二')
  assert.equal(payload.lyrics, '一二三')
  assert.equal(payload.notes.length, 3)
  assert.ok(!('send' in payload), 'the payload is data for a draft, never an outgoing message')
})

console.log(`\n${passed}/${passed + failed} passed`)
if (failed) process.exitCode = 1
