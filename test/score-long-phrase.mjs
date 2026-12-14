#!/usr/bin/env node
/**
 * 旧式「整首一个长分句」的安全分句（方案 §4 的补丁）。
 *
 * 真实素材常比谱面早半拍，所以不能只按谱面切。这里用合成波形把三种情况
 * 固定下来：
 *  - 研究版口径（0.5 秒休止、14 秒上限、离两端 3 秒）先切；
 *  - 切点必须落在素材真实的静音/起音上，历史抢拍不会切到邻句；
 *  - 找不到可信静音就回退整句，普通多句谱与既有行为不变；
 *  - 改一个音只重唱它所在的安全段，未改样本逐样本保持；
 *  - 应用后的新谱保留这些安全分句，下一次编辑只重唱下一段。
 * Run: node test/score-long-phrase.mjs
 */
import assert from 'node:assert/strict'
import { composeMaterial } from '../src/project/score-render.js'
import { derivePhrases, planLongPhrase, planRegions } from '../src/project/score.js'

const RATE = 48000
const SHIFT = 0.7
const DURATION = 60
const NOTE_DUR = 0.45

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

function makeNotes(groups = [1, 7, 13, 19, 25, 31, 37, 43]) {
  const notes = []
  let seq = 1
  for (const group of groups) {
    for (let index = 0; index < 4; index++) {
      notes.push({
        id: `n${seq++}`,
        start: Number((group + index * 0.6).toFixed(3)),
        dur: NOTE_DUR,
        midi: 60 + index,
        lyric: '啦',
      })
    }
  }
  return notes
}

/** Real material: every note sounds 0.7s earlier than its score time. */
function makeAudio(notes, { shift = SHIFT, silence = true, seconds = DURATION } = {}) {
  const frames = Math.round(seconds * RATE)
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  if (!silence) {
    for (let index = 0; index < frames; index++) {
      left[index] = 0.05 * Math.sin((2 * Math.PI * 220 * index) / RATE)
      right[index] = left[index]
    }
    return { channels: [left, right], sampleRate: RATE }
  }
  for (const note of notes) {
    const from = Math.max(0, Math.round((note.start - shift) * RATE))
    const to = Math.min(frames, from + Math.round(NOTE_DUR * RATE))
    const frequency = 220 * 2 ** ((note.midi - 57) / 12)
    for (let index = from; index < to; index++) {
      const value = 0.12 * Math.sin((2 * Math.PI * frequency * (index - from)) / RATE)
      left[index] += value
      right[index] += value
    }
  }
  return { channels: [left, right], sampleRate: RATE }
}

function longScore(notes) {
  const first = notes[0]
  const last = notes[notes.length - 1]
  const start = first.start
  const end = last.start + last.dur
  return {
    materialId: 'mat_long',
    durationSec: DURATION,
    materialDurationSec: DURATION,
    notes,
    phrases: [{ scoreStart: start, scoreEnd: end, materialStart: start, materialEnd: end }],
  }
}

function outsideDiff(base, composed, region, rate) {
  let diff = 0
  for (let index = 0; index < base.channels[0].length; index++) {
    const at = index / rate
    if (at >= region.materialStart - 1e-6 && at < region.materialEnd) continue
    for (let channel = 0; channel < 2; channel++) {
      if (base.channels[channel][index] !== composed.channels[channel][index]) diff++
    }
  }
  return diff
}

const NOTES = makeNotes()
const SCORE = longScore(NOTES)
const AUDIO = makeAudio(NOTES)

test('研究版口径：0.5 秒休止断句，超过 14 秒的块在内部起音处切开；默认行为不变', () => {
  const dense = []
  for (let index = 0; index < 60; index++) {
    dense.push({ start: index * 0.5, dur: 0.45, midi: 60, lyric: '啦' })
  }
  const legacy = derivePhrases(dense)
  assert.equal(legacy.length, 1, 'without the new options a rest-free block stays one phrase')
  const research = derivePhrases(dense, { maxGapSec: 0.5, maxSpanSec: 14, minEdgeSec: 3 })
  assert.ok(research.length >= 2)
  assert.ok(research.every((phrase) => phrase.scoreEnd - phrase.scoreStart <= 14.5),
    `every research phrase stays near the 14s limit (${research.map((phrase) => (phrase.scoreEnd - phrase.scoreStart).toFixed(1))})`)
  const rested = dense.map((note, index) => (index === 30 ? { ...note, start: note.start + 0.8 } : note))
  const withRest = derivePhrases(rested, { maxGapSec: 0.5, maxSpanSec: 14, minEdgeSec: 3 })
  assert.ok(withRest.some((phrase) => Math.abs(phrase.scoreStart - rested[31].start) < 1e-3),
    'a 0.5s rest starts a new phrase')
})

test('旧式一长句先按真实静音分句：首/中/尾都只重唱一小段，计划完整保留', () => {
  const plan = planLongPhrase(SCORE, { audio: AUDIO, sampleRate: RATE })
  assert.ok(plan, 'the old one-long-phrase score is split')
  assert.ok(plan.length >= 4)
  assert.ok(plan.every((phrase) => phrase.materialEnd > phrase.materialStart))
  // Every boundary is the measured onset, not the score's cut: the material is
  // 0.7s early by construction.
  for (let index = 1; index < plan.length; index++) {
    const boundary = plan[index].materialStart
    assert.ok(Math.abs(boundary - (plan[index].scoreStart - SHIFT)) < 0.08,
      `boundary ${index} snaps to the real onset (${boundary} vs ${plan[index].scoreStart - SHIFT})`)
    assert.ok(Math.abs(plan[index].materialStart - plan[index - 1].materialEnd) < 1e-6, 'boundaries are shared')
  }
  for (const index of [0, 16, NOTES.length - 1]) {
    const edited = NOTES.map((note, at) => (at === index ? { ...note, midi: note.midi + 5, lyric: '花' } : { ...note }))
    const regions = planRegions(SCORE, edited, { audio: AUDIO, sampleRate: RATE })
    assert.equal(regions.length, 1)
    const region = regions[0]
    assert.ok(region.scoreEnd - region.scoreStart <= 14.5,
      `change ${index} re-sings a short phrase (${(region.scoreEnd - region.scoreStart).toFixed(2)}s)`)
    assert.equal(region.phrasePlan.length, plan.length, 'the full split plan travels with the region')
    assert.ok(Math.abs(region.materialStart - plan.find((p) => Math.abs(p.scoreStart - region.scoreStart) < 1e-3).materialStart) < 1e-6)
  }
})

test('未改部分逐样本保持；邻句的真实起音不被清掉', () => {
  const edited = NOTES.map((note, at) => (at === 16 ? { ...note, midi: note.midi + 5, lyric: '花' } : { ...note }))
  const [region] = planRegions(SCORE, edited, { audio: AUDIO, sampleRate: RATE })
  const frames = Math.round(0.5 * RATE)
  const take = new Float32Array(frames)
  for (let index = 0; index < frames; index++) take[index] = 0.05 * Math.sin((2 * Math.PI * 440 * index) / RATE)
  const composed = composeMaterial({
    channels: AUDIO.channels, sampleRate: RATE, regions: [region],
    rendered: [{ index: 0, channels: [take], sampleRate: RATE, seconds: 0.5 }],
    nextNotes: edited, baseScore: SCORE,
  })
  assert.equal(outsideDiff(AUDIO, composed, region, RATE), 0, 'samples outside the changed phrase are identical')
  // The next phrase's first real onset sits exactly on the boundary and must
  // still be the old sample, not a cleared/short take.
  const next = NOTES[20]
  const at = Math.round((next.start - SHIFT) * RATE)
  assert.equal(composed.channels[0][at + 4096], AUDIO.channels[0][at + 4096])
})

test('应用后的新谱保留安全分句：下一次编辑只重唱它所在的那一段', () => {
  const edited = NOTES.map((note, at) => (at === 10 ? { ...note, midi: note.midi + 2 } : { ...note }))
  const [region] = planRegions(SCORE, edited, { audio: AUDIO, sampleRate: RATE })
  const frames = Math.round(0.5 * RATE)
  const take = new Float32Array(frames)
  const composed = composeMaterial({
    channels: AUDIO.channels, sampleRate: RATE, regions: [region],
    rendered: [{ index: 0, channels: [take], sampleRate: RATE, seconds: 0.5 }],
    nextNotes: edited, baseScore: SCORE,
  })
  assert.ok(composed.phrases.length >= 4, 'the applied score keeps the split phrases')
  const applied = { ...SCORE, notes: edited, phrases: composed.phrases }
  const nextEdit = edited.map((note, at) => (at === 29 ? { ...note, lyric: '新' } : { ...note }))
  const [nextRegion] = planRegions(applied, nextEdit, { audio: AUDIO, sampleRate: RATE })
  assert.ok(nextRegion.scoreEnd - nextRegion.scoreStart <= 14.5,
    `next edit is local, not the whole song (${(nextRegion.scoreEnd - nextRegion.scoreStart).toFixed(2)}s)`)
  assert.ok(nextRegion.materialStart > region.materialEnd, 'the next edit is in a different safe phrase')
})

test('找不到可信静音时回退整句，不硬切邻句', () => {
  const loud = makeAudio(NOTES, { silence: false })
  assert.equal(planLongPhrase(SCORE, { audio: loud, sampleRate: RATE }), null)
  const edited = NOTES.map((note, at) => (at === 30 ? { ...note, midi: note.midi + 1 } : { ...note }))
  const [region] = planRegions(SCORE, edited, { audio: loud, sampleRate: RATE })
  assert.equal(Math.round(region.scoreEnd - region.scoreStart), Math.round(SCORE.phrases[0].scoreEnd - SCORE.phrases[0].scoreStart))
  assert.equal(region.phrasePlan, undefined)
})

test('普通多句谱完全不走长句分句，保持原分句与未改样本', () => {
  const notes = NOTES.slice(0, 12)
  const score = {
    ...longScore(notes),
    phrases: [
      { scoreStart: notes[0].start, scoreEnd: notes[3].start + notes[3].dur, materialStart: notes[0].start, materialEnd: notes[3].start + notes[3].dur },
      { scoreStart: notes[4].start, scoreEnd: notes[7].start + notes[7].dur, materialStart: notes[4].start, materialEnd: notes[7].start + notes[7].dur },
      { scoreStart: notes[8].start, scoreEnd: notes[11].start + notes[11].dur, materialStart: notes[8].start, materialEnd: notes[11].start + notes[11].dur },
    ],
  }
  const edited = notes.map((note, at) => (at === 5 ? { ...note, midi: 72 } : { ...note }))
  const regions = planRegions(score, edited, { audio: AUDIO, sampleRate: RATE })
  assert.equal(regions.length, 1)
  assert.equal(regions[0].scoreStart, score.phrases[1].scoreStart)
  assert.equal(regions[0].scoreEnd, score.phrases[1].scoreEnd)
  assert.equal(regions[0].phrasePlan, undefined)
})

console.log(`\n${passed}/${passed + failed} passed`)
if (failed) process.exitCode = 1
