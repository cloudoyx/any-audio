// Music analysis: the answer shape a caller reads, the range question, and the
// promise that a follow-up naming the same folder does not run the model again.
//
// The contract part needs no model and always runs. The two gated parts say what
// they need and pass when it is absent — "not installed here" is an environment
// state, not a broken pipeline:
//
//   EARS_TEST_PYTHON=<ears python> EARS_TEST_MUSIC=<dir with logmel.onnx + beat_this_final0.onnx> \
//   EARS_TEST_AUDIO=<a real song file> node test/ears-music.mjs
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { runEarsJob } from '../src/audio/ears-process.js'
import { earsToolDefinition, setEarsJobRunner, __earsToolTest } from '../src/tools/ears.js'
import { musicLines, musicQueryLines, musicSummary, queryMusic } from '../src/audio/ears-music.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const testDir = join(root, '.anyaudio', 'test-ears-music')

let passed = 0
let failed = 0
async function step(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.stack ?? error}`)
  }
}

function detailFixture() {
  const chords = [
    { t: 0, beat: 0, sym: 'C', root: 'C', quality: 'maj', confidence: 0.62, margin: 0.2, gateDb: -12, untilBeat: 4 },
    { t: 2.5, beat: 4, sym: 'Am', root: 'A', quality: 'min', confidence: 0.58, margin: 0.14, gateDb: -12, untilBeat: 8 },
    { t: 5, beat: 8, sym: 'F', root: 'F', quality: 'maj', confidence: 0.55, margin: 0.09, gateDb: -12, untilBeat: 12 },
    { t: 7.5, beat: 12, sym: 'G', root: 'G', quality: 'maj', confidence: 0.6, margin: 0.17, gateDb: -13, untilBeat: 16 },
  ]
  const beats = []
  for (let index = 0; index < 16; index++) {
    const bar = Math.floor(index / 4) + 1
    const sym = chords[Math.floor(index / 4)].sym
    beats.push({
      beat: index, t: Math.round((index * 0.625) * 1000) / 1000, sym, bar, beatInBar: index % 4 + 1,
      added: false, margin: index === 9 ? 0.05 : 0.16, gateDb: -12, bass: sym.startsWith('A') ? 'A2' : 'C3',
      bassConfidence: 0.8,
      candidates: [{ sym, score: 0.9 }, { sym: 'C', score: 0.4 }, { sym: 'G', score: 0.3 }],
    })
  }
  return {
    schema: 'anyaudio-music-v1',
    source: { file: 'song.wav', durationSec: 10, sampleRate: 22050, kind: 'backing' },
    tempo: { bpm: 96, detected: 16, filled: 0, uncertainRuns: [], note: '模型直接检出 16 个拍点，未补拍。' },
    meter: {
      beatsPerBar: 4, identified: true, source: 'model', meterName: '4/4', phase: 0, share: 1,
      note: '强拍间隔以 4 拍为主（3 段），相位占比 100%，按每小节 4/4 输出小节。',
      confidence: 'supported',
    },
    rhythm: {
      meterConfidence: 'supported',
      subdivision: { kind: 'none', ratio: null, coverage: 0.133, midRatio: 0.26, isSubdivision: false, intervals: 16 },
      meterCandidates: [{ beatsPerBar: 4, name: '4/4', label: '4/4', markGaps: 3, note: '' }],
    },
    beats,
    bars: [1, 2, 3, 4].map((index) => ({
      index, pickup: false, startSec: (index - 1) * 2.5, endSec: index * 2.5,
      chord: chords[index - 1].sym,
      candidates: [{ sym: chords[index - 1].sym, score: 0.9 }, { sym: 'C', score: 0.4 }],
      chords: [{ sym: chords[index - 1].sym, fromBeat: (index - 1) * 4, toBeat: index * 4 }],
    })),
    key: { name: 'C major', confidence: 0.5, top3: [{ key: 'C major' }, { key: 'A minor' }, { key: 'E minor' }] },
    localKeys: [{ beat: 0, toBeat: 16, t: 0, windowBeats: 16, key: 'B major', confidence: 0.6, margin: 0.43 }],
    chords,
    bass: [{ t: 0, beat: 0, name: 'C3', confidence: 0.8, untilBeat: 4 }],
    lowConfidence: { thresholdMargin: 0.11, chordBeats: [9], silenceBeats: [] },
    tail: { lastBeatSec: 9.375, noBeatAfterLastBeatSec: 0.625 },
  }
}

await rm(testDir, { recursive: true, force: true })
await mkdir(testDir, { recursive: true })

function longDetailFixture(count = 18) {
  const prog = [['C', 'C3'], ['Am', 'A2'], ['F', 'F2'], ['G', 'G2']]
  const beats = []
  const bars = []
  const chords = []
  const bass = []
  for (let bar = 0; bar < count; bar++) {
    const [sym, low] = prog[bar % prog.length]
    const start = bar * 2
    chords.push({ t: start, sym, margin: 0.2, confidence: 0.7, untilBeat: (bar + 1) * 4, candidates: [{ sym }, { sym: 'Am' }] })
    bass.push({ t: start, name: low, confidence: 0.8 })
    bars.push({
      index: bar + 1, pickup: false, complete: true, startSec: start, endSec: start + 2,
      chord: sym, candidates: [{ sym }, { sym: 'Am' }], chords: [{ sym, fromBeat: bar * 4, toBeat: (bar + 1) * 4 }],
    })
    for (let j = 0; j < 4; j++) {
      beats.push({
        beat: bar * 4 + j, t: start + j * 0.5, bar: bar + 1, beatInBar: j + 1,
        sym, margin: 0.2, bass: low, bassConfidence: 0.8, candidates: [{ sym }, { sym: 'Am' }],
      })
    }
  }
  return {
    schema: 'anyaudio-music-v1',
    source: { file: 'long.wav', durationSec: count * 2, kind: 'backing' },
    tempo: { bpm: 120, filled: 0, note: 'steady' },
    meter: { beatsPerBar: 4, identified: true, meterName: '4/4' },
    rhythm: { meterConfidence: 'supported', subdivision: { isSubdivision: false }, meterCandidates: [] },
    beats, bars, chords, bass,
    lowConfidence: { thresholdMargin: 0.11, chordBeats: [], silenceBeats: [] },
    key: { name: 'C major', top3: [{ key: 'C major' }] },
    localKeys: [{ beat: 0, toBeat: count * 4, t: 0, windowBeats: count * 4, key: 'C major' }],
    tail: {},
  }
}

await step('summary keeps the honest words and the bar table', async () => {
  const summary = musicSummary(detailFixture())
  assert.equal(summary.bpm, 96)
  assert.equal(summary.meterName, '4/4')
  assert.equal(summary.meterIdentified, true)
  assert.equal(summary.key, 'C major')
  assert.deepEqual(summary.keyTop3, ['C major', 'A minor', 'E minor'])
  assert.equal(summary.bars, 4)
  assert.equal(summary.firstBars[1].chord, 'Am')
  assert.equal(summary.lowConfidenceBeats, 1)
  const text = musicLines(summary).join('\n')
  assert.match(text, /96 BPM/)
  assert.match(text, /4\/4/)
  assert.match(text, /C major/)
  assert.match(text, /分轨伴奏/)
})

await step('a range answers the chord, bar, bass and the thin beat', async () => {
  const query = queryMusic(detailFixture(), { startSec: 2.6, endSec: 3.4 })
  assert.equal(query.chords.length, 1)
  assert.equal(query.chords[0].sym, 'Am')
  assert.equal(query.chords[0].bar, 2)
  assert.equal(query.barRange.from, 2)
  assert.equal(query.barRange.to, 2)
  assert.deepEqual(query.bars.map((bar) => [bar.index, bar.startSec, bar.endSec, bar.chord]), [[2, 2.5, 5, 'Am']])
  assert.deepEqual(query.bass.map((row) => row.name), ['C3'])
  const text = musicQueryLines(query).join('\n')
  assert.match(text, /Am/)
  assert.match(text, /第2小节/)
})

await step('a range names every bar it covers and sets a grazed bar aside', async () => {
  const bars = [88.02, 90.02, 92.02, 94.02, 96.02].map((startSec, position) => ({
    index: position + 1, pickup: false, complete: true,
    startSec, endSec: startSec + 2, chord: ['C', 'C', 'G', 'F', 'C'][position],
    candidates: [{ sym: ['C', 'C', 'G', 'F', 'C'][position] }, { sym: 'Am' }],
  }))
  const detail = {
    source: { durationSec: 100, kind: 'input' }, bars, beats: [], chords: [], bass: [],
    tempo: { bpm: 120, detected: 0, filled: 0, uncertainRuns: [] },
    meter: { beatsPerBar: 4, identified: true, meterName: '4/4' },
    key: { name: 'C major', top3: [{ key: 'C major' }] }, localKeys: [],
    tail: { lastBeatSec: 98, noBeatAfterLastBeatSec: 2 },
  }
  const query = queryMusic(detail, { startSec: 90, endSec: 98 })
  assert.deepEqual(query.bars.map((bar) => bar.index), [2, 3, 4, 5])
  assert.equal(query.barRange.from, 2)
  assert.equal(query.barRange.to, 5)
  assert.equal(query.edgeBars.length, 1)
  assert.equal(query.edgeBars[0].index, 1)
  assert.equal(query.edgeBars[0].overlapSec, 0.02, 'the grazed bar lost its exact overlap')
  assert.equal(query.edgeBars[0].startSec, 88.02, 'the grazed bar lost its exact time')
  const text = musicQueryLines(query).join('\n')
  assert.match(text, /覆盖第2–5小节/)
  assert.match(text, /第3小节 92\.02–94\.02s/)
  assert.match(text, /擦边不计入：第1小节 88\.02–90\.02s（只落在区间里 0\.02s）/)
})

await step('6/8 says both numbers: the subdivision and the two big beats', async () => {
  const detail = detailFixture()
  detail.meter = { beatsPerBar: 6, identified: true, meterName: '6/8' }
  detail.tempo = { ...detail.tempo, bpm: 187.5 }
  const summary = musicSummary(detail)
  assert.equal(summary.macroBeatBpm, 62.5)
  const text = musicLines(summary).join('\n')
  assert.match(text, /187\.5/)
  assert.match(text, /62\.5/)
})

await step('the whole-song key and the local reading are never conflated', async () => {
  const query = queryMusic(detailFixture(), { startSec: 2.6, endSec: 3.4 })
  assert.equal(query.key.global, 'C major')
  assert.equal(query.key.local, 'B major')
  assert.equal(query.key.localWindowBeats, 16)
  const text = musicQueryLines(query).join('\n')
  assert.match(text, /全曲 C major/)
  assert.match(text, /局部估计 B major/)
  assert.match(text, /不要混为一谈/)
})

await step('the tail of the file is reported, not turned into a bar', async () => {
  const summary = musicSummary(detailFixture())
  assert.equal(summary.tailNoBeatSec, 0.625)
  const long = detailFixture()
  long.tail = { lastBeatSec: 9.375, noBeatAfterLastBeatSec: 21.6 }
  long.source.durationSec = 31
  const text = musicLines(musicSummary(long)).join('\n')
  assert.match(text, /之后还有 21.6s 没有检出拍点/)
  assert.match(text, /没有拍点不等于静音/)
  assert.doesNotMatch(text, /结尾静音/)
})

await step('a range across a change reports both chords in order', async () => {
  const query = queryMusic(detailFixture(), { startSec: 2.0, endSec: 5.2 })
  // 2.0 s is still inside bar 1, so C keeps the half second it really holds.
  assert.deepEqual(query.chords.map((row) => row.sym), ['C', 'Am', 'F'])
  // Bar 3 is only grazed for 0.2 s, so it is named apart from the covered bars.
  assert.deepEqual(query.bars.map((row) => row.index), [1, 2])
  assert.deepEqual(query.edgeBars.map((row) => row.index), [3])
  assert.equal(query.chords[0].toSec, 2.5)
})

await step('the thin beat inside the range is named, not smoothed over', async () => {
  const query = queryMusic(detailFixture(), { startSec: 5.4, endSec: 6.4 })
  assert.deepEqual(query.thinMarginBeats, [9])
  assert.match(query.notes.join('\n'), /margin/)
})

await step('one bar line pairs its chord changes with measured bass and marks thin readings', async () => {
  const detail = detailFixture()
  detail.lowConfidence.chordBeats = [5, 9]
  detail.beats[4] = { ...detail.beats[4], sym: 'Am', margin: 0.2, bass: 'E3', bassConfidence: 0.8 }
  detail.beats[5] = { ...detail.beats[5], sym: 'Am', margin: 0.05, bass: 'E3', bassConfidence: 0.5 }
  detail.beats[6] = { ...detail.beats[6], sym: 'F', margin: 0.2, bass: 'A2', bassConfidence: 0.8 }
  detail.beats[7] = { ...detail.beats[7], sym: 'F', margin: 0.2, bass: 'A2', bassConfidence: 0.8 }
  detail.chords = [
    detail.chords[0],
    { ...detail.chords[1], t: 2.5, untilBeat: 6 },
    { ...detail.chords[2], t: 3.75, untilBeat: 8, margin: 0.17 },
    detail.chords[3],
  ]
  detail.bass = [
    { t: 0, beat: 0, name: 'C3', confidence: 0.8, untilBeat: 4 },
    { t: 2.5, beat: 4, name: 'E3', confidence: 0.8, untilBeat: 6, lowCertainty: false },
    { t: 3.75, beat: 6, name: 'A2', confidence: 0.8, untilBeat: 8, lowCertainty: false },
  ]
  const query = queryMusic(detail, { startSec: 2.75, endSec: 5 })
  assert.equal(query.bars.length, 1)
  const bar = query.bars[0]
  assert.deepEqual(bar.chordChanges, [
    { sym: 'Am', t: 2.5, fromSec: 2.75, toSec: 3.75, lowConfidence: true, lowConfidenceBeats: 1, beatCount: 2 },
    { sym: 'F', t: 3.75, fromSec: 3.75, toSec: 5, lowConfidence: false, lowConfidenceBeats: 0, beatCount: 2 },
  ])
  assert.deepEqual(bar.measuredBass, [
    { name: 'E3', t: 2.5, fromSec: 2.75, toSec: 3.75, lowConfidence: true, lowConfidenceBeats: 1, beatCount: 2 },
    { name: 'A2', t: 3.75, fromSec: 3.75, toSec: 5, lowConfidence: false, lowConfidenceBeats: 0, beatCount: 2 },
  ])
  assert.deepEqual(query.chords.map((row) => row.sym), ['Am', 'F'], 'the raw range chords stay available')
  assert.deepEqual(query.bass.map((row) => [row.name, row.t]), [['E3', 2.75], ['A2', 3.75]], 'the raw bass list stays available')
  const lines = musicQueryLines(query)
  const text = lines.join('\n')
  const barLine = lines.find((line) => line.startsWith('　第2小节'))
  assert.ok(barLine, 'the covered bar has one line')
  assert.match(barLine, /和弦：2\.75 承接（始于 2\.50） Am〔部分低把握〕 → 3\.75 F｜实测低音：2\.75 承接（始于 2\.50） E3〔部分低把握〕 → 3\.75 A2/)
  assert.doesNotMatch(text, /^和弦：/m, 'no detached range-wide chord string')
  assert.doesNotMatch(text, /^低音：/m, 'no detached range-wide bass string')
  assert.match(text, /低把握标记：.*和弦与实测低音分别判断/)
  const capped = musicQueryLines(query, { maxRuns: 1 }).join('\n')
  assert.match(capped, /Am〔部分低把握〕 → …（另 1 处，见逐拍明细）｜实测低音：.*E3〔部分低把握〕 → …（另 1 处，见逐拍明细）/)
  assert.equal(bar.chordChanges.length, 2, 'a display cap never removes the structured changes')
})

await step('a pickup is labelled as such and a missing measured bass is never inferred', async () => {
  const detail = {
    schema: 'anyaudio-music-v1',
    source: { durationSec: 4, kind: 'backing' },
    tempo: { bpm: 120, filled: 0 }, meter: { beatsPerBar: 4, identified: true, meterName: '4/4' },
    rhythm: { meterConfidence: 'supported', subdivision: { isSubdivision: false }, meterCandidates: [] },
    beats: [
      { beat: 0, t: 0, bar: 0, beatInBar: 1, sym: 'C', margin: 0.2, bass: 'C3', bassConfidence: 0.8 },
      { beat: 1, t: 0.5, bar: 1, beatInBar: 1, sym: 'G', margin: 0.2, bass: 'G2', bassConfidence: 0.8 },
      { beat: 2, t: 1.5, bar: 1, beatInBar: 2, sym: 'G', margin: 0.05, bass: null, bassConfidence: 0 },
      { beat: 3, t: 2.5, bar: 1, beatInBar: 3, sym: 'N', margin: 0, bass: null, bassConfidence: 0 },
      { beat: 4, t: 3.5, bar: 1, beatInBar: 4, sym: 'C', margin: 0.2, bass: null, bassConfidence: 0 },
    ],
    bars: [
      { index: 0, pickup: true, complete: false, startSec: 0, endSec: 0.5, chord: 'C', candidates: [{ sym: 'C' }, { sym: 'Am' }] },
      { index: 1, pickup: false, complete: false, startSec: 0.5, endSec: 4, chord: 'G', candidates: [{ sym: 'G' }, { sym: 'Em' }] },
    ],
    chords: [
      { t: 0, sym: 'C', margin: 0.2, candidates: [{ sym: 'C' }, { sym: 'Am' }] },
      { t: 0.5, sym: 'G', margin: 0.2, candidates: [{ sym: 'G' }, { sym: 'Em' }] },
      { t: 2.5, sym: 'N', margin: 0, candidates: [] },
      { t: 3.5, sym: 'C', margin: 0.2, candidates: [{ sym: 'C' }, { sym: 'Am' }] },
    ],
    bass: [{ t: 0, name: 'C3', confidence: 0.8 }, { t: 0.5, name: 'G2', confidence: 0.8 }],
    lowConfidence: { thresholdMargin: 0.11, chordBeats: [2], silenceBeats: [3] },
    key: { name: 'C major', top3: [{ key: 'C major' }] }, localKeys: [], tail: {},
  }
  const query = queryMusic(detail, { startSec: 0, endSec: 4 })
  assert.equal(query.bars.length, 2)
  assert.equal(query.bars[0].pickup, true)
  assert.deepEqual(query.bars[0].measuredBass.map((row) => [row.name, row.fromSec, row.toSec]), [['C3', 0, 0.5]])
  assert.deepEqual(query.bars[1].measuredBass.map((row) => [row.name, row.fromSec, row.toSec]), [['G2', 0.5, 1.5], [null, 1.5, 4]])
  const lines = musicQueryLines(query)
  const text = lines.join('\n')
  assert.match(lines[0], /覆盖弱起至第1小节，共 2 个/)
  assert.doesNotMatch(text, /第0小节/)
  assert.match(lines.find((line) => line.startsWith('　弱起')), /^　弱起 0\.00–0\.50s｜和弦：0\.00 C｜实测低音：0\.00 C3｜/)
  const second = lines.find((line) => line.startsWith('　第1小节'))
  assert.ok(second)
  assert.match(second, /和弦：0\.50 G〔部分低把握〕 → 2\.50 无和弦 → 3\.50 C｜实测低音：0\.50 G2 → 1\.50 未测出｜本小节候选：G \/ Em/)
  assert.doesNotMatch(second, /无和弦〔|C3|[→] 1\.50 C/)
  assert.equal(query.bars[1].chordChanges[1].lowConfidence, false, 'silence is not a low-confidence chord guess')
})

await step('a whole-song query keeps a bounded bar table while retaining every bar', async () => {
  const detail = longDetailFixture(18)
  const query = queryMusic(detail, { startSec: 0, endSec: detail.source.durationSec })
  assert.equal(query.bars.length, 18)
  assert.ok(query.bars.every((bar) => bar.chordChanges.length === 1 && bar.measuredBass.length === 1))
  const lines = musicQueryLines(query)
  const shown = lines.filter((line) => /^　第\d+小节 /.test(line))
  assert.equal(shown.length, 12, 'the text stays within the default bar budget')
  assert.ok(lines.join('\n').length < 2200, 'the default answer stays compact')
  const omission = lines.find((line) => /未展开/.test(line))
  assert.ok(omission, 'the omitted bars are disclosed')
  assert.match(omission, /其余 6 个覆盖小节未展开（第13小节至第18小节，从 24\.00s 起）/, omission)
  assert.ok(lines.some((line) => line.startsWith('　第12小节')))
  const all = musicQueryLines(query, { maxBars: 18 })
  assert.equal(all.filter((line) => /^　第\d+小节 /.test(line)).length, 18)
  assert.ok(!all.some((line) => /未展开/.test(line)))
})

await step('harmony-only windows keep tempo, meter and bars absent while naming the degraded result', async () => {
  const detail = {
    schema: 'anyaudio-music-v1',
    run: { mode: 'harmony-only', beatModelAvailable: false, missingComponent: 'music', analysisUnit: 'fixed-window', windowSec: 2 },
    source: { durationSec: 4, kind: 'input' },
    tempo: { bpm: null, note: '缺少节拍模型，固定窗和声。' },
    meter: null, beats: [], windows: [
      { t: 0, window: 0, sym: 'C', margin: 0.2, beat: null },
      { t: 2, window: 1, sym: 'F', margin: 0.16, beat: null },
    ], downbeats: [], bars: [], tail: {},
    key: { name: 'C major', top3: [{ key: 'C major' }, { key: 'G major' }] },
    localKeys: [],
    chords: [
      { t: 0, sym: 'C', margin: 0.2, window: 0, beat: null, candidates: [{ sym: 'C' }, { sym: 'Am' }] },
      { t: 2, sym: 'F', margin: 0.16, window: 1, beat: null, candidates: [{ sym: 'F' }, { sym: 'Dm' }] },
    ],
    bass: [{ t: 0, name: 'C3', window: 0 }, { t: 2, name: 'F3', window: 1 }],
    lowConfidence: { thresholdMargin: 0.11, chordWindows: [], silenceWindows: [] },
  }
  const summary = musicSummary(detail)
  assert.equal(summary.analysisUnit, 'fixed-window')
  assert.equal(summary.harmonyDegraded, true)
  assert.equal(summary.beatModelAvailable, false)
  assert.equal(summary.windows, 2)
  assert.equal(summary.windowSec, 2)
  assert.equal(summary.chordWindows, 2)
  assert.equal(summary.bpm, null)
  assert.equal(summary.beats, null)
  assert.equal(summary.bars, null)
  assert.equal(summary.beatsPerBar, null)
  assert.equal(summary.meterIdentified, null)
  const text = musicLines(summary).join('\n')
  assert.match(text, /降级/)
  assert.match(text, /固定时间窗/)
  assert.match(text, /C major/)
  const query = queryMusic(detail, { startSec: 2, endSec: 4 })
  assert.equal(query.harmonyDegraded, true)
  assert.equal(query.bars.length, 0)
  assert.equal(query.chords[0].sym, 'F')
  assert.equal(query.meter.beatsPerBar, null)
  assert.deepEqual(query.bars, [])
  const qtext = musicQueryLines(query).join('\n')
  assert.match(qtext, /固定时间窗/)
  assert.match(qtext, /未计算/)
  assert.doesNotMatch(qtext, /弱起|实测低音：\d|第\d+小节/, 'fixed windows must not become bars or measured beat bass')
  assert.match(qtext, /^和弦：F（2\.00–4\.00s）$/m)
  assert.match(qtext, /^低音：F3$/m)
})

await step('uncertain meter names candidates without claiming a confirmed time signature', () => {
  const base = detailFixture()
  const rhythm = {
    meterConfidence: 'tentative',
    subdivision: { kind: 'triple', ratio: 3, coverage: 0.323, phaseCoverage: [0.839, 0.516, 0.613],
      midRatio: 0.435, isSubdivision: true, intervals: 31 },
    meterCandidates: [
      { beatsPerBar: 6, name: '6/8', label: '6/8（每小节六小拍或两大拍）', markGaps: 0, note: '' },
      { beatsPerBar: 3, name: '3/4', label: '3/4（按四个大拍分组）', markGaps: 0, note: '' },
      { beatsPerBar: 4, name: '4/4', label: '4/4', markGaps: 8, note: '' },
    ],
  }
  const detail = {
    ...base,
    meter: { ...base.meter },
    rhythm,
    tempo: { ...base.tempo, bpm: 95.98, ambiguous: true, alternativeBpm: 290.32, macroBeatBpm: 64.52,
      rhythmNote: '拍内有重复的三等分起音，每个细分都可以作为一拍。' },
  }
  const summary = musicSummary(detail)
  assert.equal(summary.meterConfidence, 'tentative')
  assert.equal(summary.tempoAmbiguous, true)
  assert.equal(summary.alternativeBpm, 290.32)
  assert.equal(summary.subdivision.kind, 'triple')
  const text = musicLines(summary).join('\n')
  assert.match(text, /拍号不确定/)
  assert.match(text, /仅供参考/)
  assert.match(text, /6\/8（每小节六小拍或两大拍）/)
  assert.match(text, /速度有歧义/)
  assert.match(text, /290\.32 BPM/)
  const query = queryMusic(detail, { startSec: 0, endSec: 2.5 })
  assert.equal(query.meter.confidence, 'tentative')
  assert.equal(query.meter.tempoAmbiguous, true)
  assert.equal(query.meter.bpm, 95.98)
  assert.equal(query.meter.alternativeBpm, 290.32)
  assert.equal(query.meter.candidates.length, 3)
  const qtext = musicQueryLines(query).join('\n')
  assert.match(qtext, /小节拍号：不确定/)
  assert.match(qtext, /拍号候选/)
  assert.match(qtext, /速度有歧义/)
  assert.match(qtext, /节奏证据/)
})

await step('a fast uniform layer with steady marks can still be a supported 4/4', () => {
  const base = detailFixture()
  const detail = {
    ...base,
    tempo: { ...base.tempo, bpm: 100, ambiguous: false, alternativeBpm: null, rhythmNote: '' },
    rhythm: {
      meterConfidence: 'supported', subdivision: { kind: 'none', isSubdivision: false, ratio: null },
      meterCandidates: [{ beatsPerBar: 4, name: '4/4', label: '4/4', markGaps: 9, note: '' }],
    },
  }
  const summary = musicSummary(detail)
  assert.equal(summary.meterConfidence, 'supported')
  assert.equal(summary.meterName, '4/4')
  const text = musicLines(summary).join('\n')
  assert.match(text, /4\/4 小节（强拍相位与模型拍网支持，未见可信拍内细分）/)
  assert.match(text, /节奏依据：强拍相位稳定/)
  assert.doesNotMatch(text, /拍号不确定/)
  const q = queryMusic(detail, { startSec: 0, endSec: 2.5 })
  assert.match(musicQueryLines(q).join('\n'), /小节拍号：4\/4（4 拍\/小节，强拍相位与均匀拍网支持）/)
})

await step('a backwards or out-of-file range is refused in words', async () => {
  assert.throws(() => queryMusic(detailFixture(), { startSec: 5, endSec: 5 }), /endSec 大于 startSec/)
  assert.throws(() => queryMusic(detailFixture(), { startSec: 20, endSec: 30 }), /超出音频范围/)
})

await step('the schema offers music without changing the default tasks', async () => {
  const schema = earsToolDefinition.parameters
  const tasks = schema.properties.tasks
  assert.ok(tasks.items.enum.includes('music'))
  assert.match(tasks.description, /music/)
  assert.match(schema.properties.range.description, /music/)
  assert.match(earsToolDefinition.description, /music/)
})

await step('a follow-up in the same folder answers from music.json without re-running', async () => {
  const jobDir = join(testDir, 'reuse-job')
  await mkdir(jobDir, { recursive: true })
  await writeFile(join(jobDir, 'music.json'), JSON.stringify(detailFixture()), 'utf8')
  const input = join(testDir, 'reuse.wav')
  await writeFile(input, Buffer.from('RIFF'))
  let called = false
  setEarsJobRunner(async () => {
    called = true
    throw new Error('the runner must not be called for a stored music answer')
  })
  try {
    const value = await earsToolDefinition.execute({
      input,
      tasks: ['music'],
      outDir: jobDir,
      range: { startSec: 2.6, endSec: 3.4 },
    }, { agent: { workspaceRoot: root } })
    assert.equal(called, false, 'the model ran again')
    assert.equal(value.ok, true)
    assert.equal(value.music.bpm, 96)
    assert.equal(value.musicQuery.chords[0].sym, 'Am')
    assert.match(value.products.music, /music\.json$/)
    assert.equal(value.seconds, 0)
    assert.ok(value.warnings.every((line) => !/主唱会/.test(line)), 'a backing answer must not warn about the lead vocal')
  } finally {
    setEarsJobRunner((options) => runEarsJob(options))
  }
})

await step('a missing beat model is named as the thing to install, not a task failure', async () => {
  const text = __earsToolTest.failureMessage({
    error: { code: 'MISSING_COMPONENT', component: 'music', message: 'the beat model is not installed' },
    status: { ok: true, base: { installed: true }, components: [] },
    outDir: join(testDir, 'job-missing'),
    workspaceRoot: root,
    separated: false,
    vocalPath: null,
    workerFailure: null,
  })
  assert.match(text, /节拍与小节/)
  assert.match(text, /设置页/)
  assert.doesNotMatch(text, /耳朵这次没有完成/)
})

// --- gated: the tidy rule itself (numpy only, no model) -----------------------
const python = process.env.EARS_TEST_PYTHON
const modelDir = process.env.EARS_TEST_MUSIC
if (!python || !existsSync(python)) {
  console.log('skip the synthetic and real-audio checks: set EARS_TEST_PYTHON and EARS_TEST_MUSIC (and EARS_TEST_AUDIO for the real one)')
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

// A dropped-beat stretch and a real tempo change look identical in the beat
// times, so the rule is exercised on both: onsets at the midpoints decide.
const tidyProbe = [
  'import json, sys',
  'import numpy as np',
  'sys.path.insert(0, sys.argv[1])',
  'import ears_beats',
  'base = 0.5',
  'def make(times):',
  '    return np.asarray(times, dtype=float)',
  'def probe(times, mid_level, empty_level):',
  '    def value(t):',
  '        near = min(abs(t - x) for x in times)',
  '        return mid_level if near < 1e-6 else 0.0',
  '    # a flat background makes the empty position obviously empty',
  '    def outer(t):',
  '        return value(t) if value(t) > 0 else empty_level',
  '    return outer',
  'def flux_for(beat_times, mid_seconds, level):',
  '    fps = 100.0',
  '    n = int(round((beat_times[-1] + 1.0) * fps)) + 1',
  '    flux = np.zeros(n, dtype=np.float32)',
  '    for t in mid_seconds:',
  '        i = int(round(t * fps))',
  '        flux[max(0, i-1):i+2] = level',
  '    return flux, fps',
  'stable = [i * base for i in range(20)]',
  'run = [stable[-1] + 1.0 * k for k in range(1, 31)]',
  'tail = [run[-1] + base * k for k in range(1, 21)]',
  'times = stable + run + tail',
  'sparse = [stable[-1]] + run',
  'midpoints = [(sparse[i] + sparse[i+1]) / 2.0 for i in range(len(sparse) - 1)]',
  'flux, fps = flux_for(times, times + midpoints, 4.0)',
  'filled = ears_beats.tidy(times, flux, fps)',
  'silent_flux, fps2 = flux_for(times, times, 4.0)',
  'silent = ears_beats.tidy(times, silent_flux, fps2)',
  'triple = [stable[-1] + 1.5 * k for k in range(1, 21)]',
  'triple_times = stable + triple + [triple[-1] + base * k for k in range(1, 21)]',
  'triple_flux, fps3 = flux_for(triple_times, triple_times, 4.0)',
  'widened = ears_beats.tidy(triple_times, triple_flux, fps3)',
  'originals = set(round(float(t), 4) for t in times)',
  'kept = set(round(float(row["t"]), 4) for row in filled["beats"] if not row["added"])',
  'json.dump({',
  '    "filled": filled["counts"]["filled"],',
  '    "sources": sorted({row["source"] for row in filled["beats"]}),',
  '    "originalsKept": originals == kept,',
  '    "filledCount": int(round((filled["beats"][-1]["t"] - filled["beats"][0]["t"]) / base)) + 1 == len(filled["beats"]),',
  '    "silentFilled": silent["counts"]["filled"],',
  '    "silentUncertain": [row["reason"] for row in silent["uncertain"]],',
  '    "widenedFilled": widened["counts"]["filled"],',
  '    "widenedUncertain": [row["reason"] for row in widened["uncertain"]],',
  '}, sys.stdout)',
].join('\n')

await step('a long half-tempo stretch is split only when the midpoints carry onsets', async () => {
  const output = execFileSync(python, ['-X', 'utf8', '-B', '-c', tidyProbe, join(root, 'engine')], { encoding: 'utf8' })
  const result = JSON.parse(output)
  assert.equal(result.filled, 30, `filled ${result.filled} of 30 dropped beats`)
  assert.deepEqual(result.sources, ['fill-half', 'model'])
  assert.equal(result.originalsKept, true, 'a detected beat was moved or dropped')
  assert.equal(result.filledCount, true, 'the grid after filling is not uniform')
  assert.equal(result.silentFilled, 0, 'an empty grid slot became a beat')
  assert.match(result.silentUncertain.join(' '), /真实变速/)
  assert.equal(result.widenedFilled, 0, 'a 3x interval was split as if it were 2x')
  assert.ok(result.widenedUncertain.length >= 1, 'a 3x interval was not reported as uncertain')
})

if (!modelDir || !existsSync(modelDir)) {
  console.log('the beat model is not configured (EARS_TEST_MUSIC), so the synthetic and real checks are skipped')
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed ? 1 : 0)
}

const generator = [
  'import json, sys',
  'import numpy as np, soundfile as sf',
  'out, bpm = sys.argv[1], 96.0',
  'sr = 22050',
  'beat = 60.0 / bpm',
  'bars = 16',
  'dur = bars * 4 * beat + 1.0',
  'n = int(dur * sr)',
  'x = np.zeros(n)',
  'prog = [("C", [60, 64, 67], 48), ("Am", [57, 60, 64], 45), ("F", [53, 57, 60], 41), ("G", [55, 59, 62], 43)]',
  'truth = []',
  'hz = lambda m: 440.0 * 2 ** ((m - 69) / 12.0)',
  'for b in range(bars):',
  '    name, tones, bass = prog[b % 4]',
  '    truth.append({"bar": b + 1, "chord": name})',
  '    for k in range(4):',
  '        t0 = (b * 4 + k) * beat',
  '        seg = int(0.95 * beat * sr); i0 = int(t0 * sr)',
  '        tt = np.arange(seg) / sr',
  '        env = np.exp(-2.2 * tt)',
  '        for m in tones:',
  '            x[i0:i0+seg] += 0.12 * env * np.sin(2 * np.pi * hz(m) * tt)',
  '        if k in (0, 2):',
  '            x[i0:i0+seg] += 0.22 * env * np.sin(2 * np.pi * hz(bass) * tt)',
  '            x[i0:i0+seg] += 0.30 * np.exp(-18 * tt) * np.sin(2 * np.pi * 55.0 * tt)',
  '        else:',
  '            rng = np.random.default_rng(1000 + b * 4 + k)',
  '            x[i0:i0+seg] += 0.10 * np.exp(-30 * tt) * rng.standard_normal(seg)',
  'x = x / max(1e-9, np.max(np.abs(x))) * 0.9',
  'sf.write(out, x.astype(np.float32), sr, subtype="FLOAT")',
  'json.dump({"bpm": bpm, "beatsPerBar": 4, "bars": truth}, open(out + ".truth.json", "w"), indent=1)',
].join('\n')

async function analyse(file, tag) {
  const outDir = join(testDir, `${tag}-job`)
  const result = await runEarsJob({
    input: file,
    outDir,
    tasks: ['music'],
    musicDir: modelDir,
    python,
    ffmpeg: process.env.ANYAUDIO_FFMPEG ?? 'ffmpeg',
    workspaceRoot: root,
  })
  const detail = JSON.parse(await readFile(result.products.music, 'utf8'))
  return { result, detail, outDir }
}

await step('a synthetic 4/4 song comes back at its own tempo, meter and chords', async () => {
  const file = join(testDir, 'synthetic-96.wav')
  execFileSync(python, ['-X', 'utf8', '-B', '-c', generator, file], { stdio: 'pipe' })
  const truth = JSON.parse(await readFile(`${file}.truth.json`, 'utf8'))
  const { detail } = await analyse(file, 'synthetic')
  const summary = musicSummary(detail)
  assert.ok(Math.abs(summary.bpm - truth.bpm) / truth.bpm < 0.02, `bpm ${summary.bpm} vs ${truth.bpm}`)
  assert.equal(summary.meterIdentified, true, 'the meter was not identified')
  assert.equal(summary.beatsPerBar, 4)
  assert.equal(summary.key, 'C major')
  const bars = detail.bars.filter((bar) => !bar.pickup && bar.candidates?.length)
  // The truth is written as triads; the analyser may name the same root and third
  // with an extension on top, so compare the triad a name reduces to.
  const triad = (name) => name.replace(/maj7$/, '').replace(/m7b5$/, 'm').replace(/m7$/, 'm').replace(/7$/, '')
  let found = 0
  for (const [index, row] of truth.bars.entries()) {
    const bar = bars[index]
    if (!bar) break
    if (bar.candidates.some((candidate) => triad(candidate.sym) === row.chord)) found++
  }
  assert.ok(found >= 14, `only ${found}/16 bar chords appear among the candidates`)
  assert.ok(detail.beats.every((beat, index, rows) => index === 0 || beat.t > rows[index - 1].t), 'beat times are not increasing')
  // Nothing to repair in a steady song: no fill may be invented, and every bar
  // must be a real bar, not one stretched over the tail.
  assert.equal(summary.beatsAdded, 0, `a steady song got ${summary.beatsAdded} filled beats`)
  assert.ok(detail.bars.every((bar) => bar.endSec - bar.startSec < 4), 'a bar spans more than four seconds')
  assert.ok(detail.beats.every((beat) => beat.sym !== 'N' || (beat.bass === null && beat.bassCandidates.length === 0)),
    'a silent beat was given a bass')
})

const realAudio = process.env.EARS_TEST_AUDIO
if (realAudio && existsSync(realAudio)) {
  await step('a real recording gets bars, chords and an answer for a vocal-sized range', async () => {
    const { detail, outDir } = await analyse(realAudio, 'real')
    const summary = musicSummary(detail)
    assert.ok(summary.beats > 8, 'too few beats for a real recording')
    assert.ok(summary.bpm > 30 && summary.bpm < 220, `unlikely bpm ${summary.bpm}`)
    assert.ok(summary.bars > 0, 'no bars at all')
    assert.ok(detail.beats.every((beat) => Number.isFinite(beat.t)), 'a beat has no time')
    const times = detail.beats.map((beat) => beat.t)
    const intervals = times.slice(1).map((time, index) => time - times[index])
    const median = intervals.slice().sort((a, b) => a - b)[Math.floor(intervals.length / 2)]
    // A doubled interval may survive only as something the answer reports as
    // uncertain: either it was split, or the caller was told about that stretch.
    const spans = (detail.tempo?.uncertainRuns ?? []).map((row) => [row.fromSec, row.toSec])
    const uncovered = times.slice(0, -1).filter((time, index) => {
      const value = intervals[index]
      if (!(value > 1.76 * median && value < 2.24 * median)) return false
      return !spans.some(([from, to]) => time >= from - 1e-6 && time + value <= to + 1e-6)
    })
    assert.equal(uncovered.length, 0, `${uncovered.length} doubled intervals survived silently`)
    assert.ok(detail.beats.every((beat) => beat.sym !== 'N' || (beat.bass === null && beat.bassCandidates.length === 0)),
      'a silent beat was given a bass')
    assert.ok(detail.bass.every((event) => typeof event.name === 'string' && event.name.length), 'a bass event has no name')
    const query = queryMusic(detail, { startSec: 1, endSec: 3 })
    assert.ok(query.chords.length >= 1, 'a three-second stretch had no chord')
    assert.ok(query.meter.beatsPerBar >= 2)
    assert.ok(query.key.global && typeof query.key.global === 'string', 'the whole-song key is missing')
    assert.notEqual(query.key.local, undefined, 'the local key reading is missing')
    console.log(`     ${summary.bpm} BPM, ${summary.meterName ?? 'meter not identified'}, ${summary.bars} bars, key ${summary.key}`
      + `${summary.beatsAdded ? `, ${summary.beatsAdded} filled beats` : ''}${summary.beatsUncertain ? `, ${summary.beatsUncertain} uncertain stretches` : ''};`
      + ` range 1-3s = ${query.chords.map((row) => row.sym).join(' -> ')}`)
    await rm(outDir, { recursive: true, force: true })
  })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
