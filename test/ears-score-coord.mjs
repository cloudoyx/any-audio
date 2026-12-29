import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { analyzeScoreCoord, SCORE_COORD_SCHEMA } from '../src/audio/ears-score-coord.js'

let passed = 0
let failed = 0
let skipped = 0

function step(name, run) {
  try {
    run()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.error(`FAIL ${name}\n${error?.stack ?? error}`)
  }
}

function skip(name, reason) {
  skipped += 1
  console.log(`SKIP ${name}: ${reason}`)
}

function issuesOf(result, kind) {
  return result.issues.filter((issue) => issue.kind === kind)
}

function assertContract(result) {
  assert.equal(Object.getPrototypeOf(result), Object.prototype)
  assert.equal(result.schema, SCORE_COORD_SCHEMA)
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
  assert.ok(result.summary && typeof result.summary === 'object')
  assert.ok(result.coverage && typeof result.coverage === 'object')
  assert.ok(Array.isArray(result.issues))
  assert.ok(Array.isArray(result.limits) && result.limits.every((line) => typeof line === 'string'))
  assert.equal(result.summary.returnedIssues, result.issues.length)
  assert.equal(Object.values(result.summary.byKind).reduce((sum, value) => sum + value, 0), result.summary.issueCount)
  for (const issue of result.issues) {
    for (const key of ['kind', 'startSec', 'endSec', 'tracks', 'notes', 'evidence']) {
      assert.ok(Object.hasOwn(issue, key), `missing issue.${key}`)
    }
    assert.equal(typeof issue.kind, 'string')
    assert.ok(Number.isFinite(issue.startSec) && Number.isFinite(issue.endSec))
    assert.ok(issue.endSec >= issue.startSec)
    assert.ok(Array.isArray(issue.tracks) && issue.tracks.every((name) => typeof name === 'string'))
    assert.ok(Array.isArray(issue.notes))
    assert.equal(Object.getPrototypeOf(issue.evidence), Object.prototype)
  }
  return result
}

function analyze(score, options) {
  return assertContract(analyzeScoreCoord(score, options))
}

step('authored aliases, chords, strums, numeric drums and coverage normalize without mutation', () => {
  const score = {
    tracks: [
      { name: 'Piano', notes: [{ t: 0, d: 1, p: ['C4', 'E4', 'G4'] }, { start: 1, duration: 0.5, midi: 60 }] },
      { name: 'Guitar', notes: [[2, 0.5, ['C4', 'E4'], 80, 'strum-up']] },
      { name: 'Probe', notes: [[2, 0.518, 'C#4', 80]] },
      { name: 'Kit', drums: true, notes: [[0, 0.2, 'kick'], [0, 0.2, ['snare', 'hat-closed']], [0.1, 0.2, 36]] },
    ],
  }
  const before = JSON.stringify(score)
  const result = analyze(score)
  assert.equal(JSON.stringify(score), before)
  const summary = result.summary
  assert.equal(summary.tracks, 4)
  assert.equal(summary.rawEntries, 7)
  assert.equal(summary.coveredEntries, 7)
  assert.equal(summary.events, 11)
  assert.equal(summary.melodicEventsInRange, 7)
  assert.equal(summary.drumEventsInRange, 4)
  assert.equal(summary.invalidEntries, 0)
  assert.equal(summary.onsetGroups, 6)
  assert.equal(result.coverage.tracks.find((track) => track.name === 'Piano').events, 4)
  const kit = result.coverage.tracks.find((track) => track.name === 'Kit')
  assert.equal(kit.kind, 'drums')
  assert.equal(kit.rawEntries, 3)
  assert.equal(kit.coveredEntries, 3)
  assert.equal(kit.events, 4)
  assert.deepEqual(kit.unsupportedReasons, {})
  const semis = issuesOf(result, 'cross-track-semitone-overlap')
  assert.equal(semis.length, 1)
  assert.equal(summary.issueCount, 1)
  assert.equal(semis[0].startSec, 2.018)
  assert.equal(semis[0].endSec, 2.518)
  assert.equal(semis[0].evidence.overlapSec, 0.5)
  assert.deepEqual([...semis[0].tracks].sort(), ['Guitar', 'Probe'])
  assert.deepEqual(semis[0].notes.map((note) => note.pitch).sort(), ['C#4', 'C4'])
  assert.ok(semis[0].notes.every((note) => note.percussion === undefined))
})

step('short passing tone and major-seventh inversion are not reported as clashes', () => {
  const result = analyze({
    tracks: [
      { name: 'Hold', notes: [[0, 1, 'C4']] },
      { name: 'Pass', notes: [[0.25, 0.12, 'C#4']] },
      { name: 'Color', notes: [[0.1, 0.8, 'B4']] },
    ],
  })
  assert.equal(result.issues.length, 0)
  assert.deepEqual(result.summary.semitoneOverlaps, {
    actualPairs: 1,
    reportedPairs: 0,
    sustainedPairs: 0,
    shortPairs: 1,
  })
  assert.equal(result.summary.sustainedTensions, 0)
})

step('sustained actual semitone uses exact pitch distance one and records overlap evidence', () => {
  const result = analyze({
    tracks: [
      { name: 'Viola', notes: [[0.2, 0.8, 'C4']] },
      { name: 'Violin', notes: [{ t: 0, dur: 1.1, note: 'C#4' }] },
    ],
  })
  const semis = issuesOf(result, 'cross-track-semitone-overlap')
  assert.equal(semis.length, 1)
  const issue = semis[0]
  assert.equal(issue.startSec, 0.2)
  assert.equal(issue.endSec, 1)
  assert.equal(issue.evidence.actualIntervalSemitones, 1)
  assert.equal(issue.evidence.overlapSec, 0.8)
  assert.equal(issue.evidence.intervalClass, 1)
  assert.equal(issue.evidence.intervalName, 'minor-second')
  assert.equal(issue.evidence.sustained, true)
  assert.equal(issue.evidence.sharedCounterpartPitchClass, false)
  assert.deepEqual(issue.categories, ['semitone-overlap', 'sustained-tension'])
  assert.deepEqual(issue.notes.map((note) => note.pitch).sort(), ['C#4', 'C4'])
  assert.equal(result.summary.semitoneOverlaps.sustainedPairs, 1)
  assert.equal(result.summary.sustainedTensions, 1)
})

step('tritone tension excludes shared chord tones and reports an independent dyad', () => {
  const shared = analyze({
    tracks: [
      { name: 'Keys', notes: [[0, 1, ['C3', 'E3', 'G3', 'Bb3']]] },
      { name: 'Strings', notes: [[0.1, 0.8, ['C4', 'E4', 'G4', 'Bb4']]] },
    ],
  })
  assert.equal(shared.issues.length, 0)
  assert.equal(shared.summary.sustainedTritonePairs, 0)
  assert.equal(shared.summary.sharedTritonePairsExcluded, 2)

  const dyad = analyze({
    tracks: [
      { name: 'Low', notes: [[0, 0.9, 48]] },
      { name: 'High', notes: [{ start: 0.1, duration: 0.9, pitch: 'F#3' }] },
    ],
  })
  const tensions = issuesOf(dyad, 'sustained-tension')
  assert.equal(tensions.length, 1)
  assert.equal(tensions[0].startSec, 0.1)
  assert.equal(tensions[0].endSec, 0.9)
  assert.equal(tensions[0].evidence.intervalClass, 6)
  assert.equal(tensions[0].evidence.intervalName, 'tritone')
  assert.equal(tensions[0].evidence.sharedCounterpartPitchClass, false)
  assert.deepEqual(tensions[0].categories, ['sustained-tension', 'tritone'])
  assert.equal(dyad.summary.sustainedTritonePairs, 1)
  assert.equal(dyad.summary.sustainedTensions, 1)
})

step('repeated short semitone and tritone contacts are grouped by tracks and pitch classes', () => {
  const semitone = analyze({
    tracks: [
      { name: 'Pedal', notes: [[0, 2.2, 'C4']] },
      { name: 'Figure', notes: [[0.25, 0.12, 'C#4'], [0.75, 0.12, 'C#4'], [1.25, 0.12, 'C#4']] },
    ],
  })
  const groups = issuesOf(semitone, 'repeated-short-tension')
  assert.equal(groups.length, 1)
  assert.equal(groups[0].startSec, 0.25)
  assert.equal(groups[0].endSec, 1.37)
  assert.deepEqual(groups[0].tracks, ['Pedal', 'Figure'])
  assert.equal(groups[0].notes.length, 6)
  assert.equal(groups[0].evidence.occurrenceCount, 3)
  assert.equal(groups[0].evidence.occurrences.length, 3)
  assert.deepEqual(groups[0].evidence.onsetGapsMs, [500, 500])
  assert.deepEqual(groups[0].evidence.intervalClasses, [1])
  assert.deepEqual(groups[0].evidence.repeatKey.pitchClasses, ['C', 'C#'])
  assert.equal(groups[0].evidence.totalOverlapSec, 0.36)
  assert.equal(groups[0].evidence.sharedConcurrentPitchClassExcluded, true)
  assert.equal(semitone.summary.semitoneOverlaps.reportedPairs, 0)
  assert.equal(semitone.summary.repeatedShortSeries, 1)
  assert.equal(semitone.summary.repeatedShortOccurrences, 3)

  const tritone = analyze({
    tracks: [
      { name: 'Pedal', notes: [[0, 2.1, 'C4']] },
      { name: 'Figure', notes: [[0.3, 0.12, 'F#4'], [0.8, 0.12, 'F#4'], [1.3, 0.12, 'F#4']] },
    ],
  })
  const triGroups = issuesOf(tritone, 'repeated-short-tension')
  assert.equal(triGroups.length, 1)
  assert.equal(triGroups[0].startSec, 0.3)
  assert.equal(triGroups[0].endSec, 1.42)
  assert.deepEqual(triGroups[0].evidence.intervalClasses, [6])
  assert.deepEqual(triGroups[0].evidence.repeatKey.pitchClasses, ['C', 'F#'])
  assert.equal(triGroups[0].evidence.occurrenceCount, 3)
  assert.equal(tritone.summary.sustainedTritonePairs, 0)
  assert.equal(tritone.summary.sustainedTensions, 0)
})

step('long held notes report harmony changes in other chord tracks, not rearticulation', () => {
  const changing = analyze({
    tracks: [
      { name: 'Accompaniment', notes: [[0, 1.2, ['C4', 'E4', 'G4']], [1.2, 1.2, ['F4', 'A4', 'C5']], [2.4, 1.2, ['G4', 'B4', 'D5']]] },
      { name: 'Counterline', notes: [[0.3, 0.4, 'E5'], [0.9, 0.3, 'D5']] },
      { name: 'Pad', notes: [[0.1, 3.4, 'G4']] },
    ],
  })
  const crossings = issuesOf(changing, 'long-note-harmony-change')
  assert.equal(crossings.length, 1)
  const issue = crossings[0]
  assert.equal(issue.startSec, 0.1)
  assert.equal(issue.endSec, 3.5)
  assert.deepEqual(issue.tracks, ['Pad', 'Accompaniment'])
  assert.deepEqual(issue.notes.map((note) => note.pitch), ['G4'])
  assert.equal(issue.evidence.pattern, 'held-through-harmony-change')
  assert.equal(issue.evidence.harmonyBasis.method, 'polyphonic-chord-onsets')
  assert.equal(issue.evidence.crossedChangeCount, 2)
  assert.deepEqual(issue.evidence.changes.map((change) => change.timeSec), [1.2, 2.4])
  assert.deepEqual(issue.evidence.changes[0].addedPitchClasses, ['F', 'A'])
  assert.deepEqual(issue.evidence.changes[0].removedPitchClasses, ['E', 'G'])
  assert.equal(changing.summary.longNoteCrossingGroups, 1)
  assert.equal(changing.summary.longNotesCrossing, 1)
  assert.equal(changing.summary.harmonyChangesCrossed, 2)

  const staticHarmony = analyze({
    tracks: [
      { name: 'Accompaniment', notes: [[0, 1, ['C4', 'E4', 'G4']], [1, 1, ['E4', 'G4']], [2, 1, ['C4', 'E4', 'G4']]] },
      { name: 'Pad', notes: [[0.1, 2.8, 'C4']] },
    ],
  })
  assert.equal(staticHarmony.issues.length, 0)
  assert.equal(staticHarmony.summary.longNoteCrossingGroups, 0)

  const fallback = analyze({
    tracks: [
      { name: 'Voices', notes: [[0, 1.2, 'C4'], [1.2, 1.2, 'F4']] },
      { name: 'Pad', notes: [[0.1, 2.8, 'G4']] },
    ],
  })
  const fallbackIssue = issuesOf(fallback, 'long-note-harmony-change')[0]
  assert.ok(fallbackIssue)
  assert.equal(fallbackIssue.evidence.harmonyBasis.method, 'sustained-pitch-class-sets')
  assert.deepEqual(fallbackIssue.evidence.changes.map((change) => change.timeSec), [1.2])
  assert.deepEqual(fallbackIssue.evidence.changes[0].afterPitchClasses, ['F'])
})

step('normal syncopation between common onsets is ambiguous, not a timing deviation', () => {
  const result = analyze({
    tracks: [
      { name: 'ClaveA', notes: [[0, 0.15, 'C3'], [0.2, 0.15, 'C3'], [0.4, 0.15, 'C3'], [0.6, 0.15, 'C3'], [0.8, 0.15, 'C3']] },
      { name: 'ClaveB', notes: [[0, 0.15, 'G3'], [0.2, 0.15, 'G3'], [0.4, 0.15, 'G3'], [0.6, 0.15, 'G3'], [0.8, 0.15, 'G3']] },
      { name: 'Melody', notes: [[0.1, 0.1, 'E4'], [0.3, 0.1, 'E4'], [0.5, 0.1, 'E4'], [0.7, 0.1, 'E4']] },
    ],
  })
  assert.equal(result.issues.length, 0)
  assert.equal(result.summary.onsetDeviations, 0)
  assert.equal(result.summary.ambiguousSyncopationOnsets, 4)
  assert.equal(result.summary.onsetGroups, 14)
})

step('isolated late drum onset and early pitched onset are reported with signed milliseconds', () => {
  const lateDrum = analyze({
    tracks: [
      { name: 'Drums', drums: true, notes: [[0, 0.1, 'kick'], [1.04, 0.1, 'snare']] },
      { name: 'Bass', notes: [[0, 0.4, 'C2'], [1, 0.4, 'C2']] },
      { name: 'Chords', notes: [[0, 0.4, ['C4', 'E4', 'G4']], [1, 0.4, ['C4', 'E4', 'G4']]] },
    ],
  })
  const lateIssues = issuesOf(lateDrum, 'onset-deviation')
  assert.equal(lateIssues.length, 1)
  assert.equal(lateDrum.summary.onsetDeviations, 1)
  assert.equal(lateDrum.summary.sustainedTensions, 0)
  assert.equal(lateIssues[0].startSec, 1)
  assert.equal(lateIssues[0].endSec, 1.04)
  assert.deepEqual(lateIssues[0].tracks, ['Drums', 'Bass', 'Chords'])
  assert.equal(lateIssues[0].evidence.method, 'ensemble-onsets')
  assert.equal(lateIssues[0].evidence.deviationMs, 40)
  assert.equal(lateIssues[0].evidence.direction, 'late')
  assert.equal(lateIssues[0].evidence.referenceSpreadMs, 0)
  assert.equal(lateIssues[0].notes[0].percussion, true)
  assert.equal(lateIssues[0].notes[0].piece, 'snare')
  assert.equal(lateIssues[0].notes.filter((note) => note.percussion).length, 1)

  const early = analyze({
    tracks: [
      { name: 'Pulse', notes: [[0, 0.2, 'C3'], [0.5, 0.2, 'C3'], [1, 0.2, 'C3'], [1.5, 0.2, 'C3']] },
      { name: 'Chords', notes: [[0, 0.2, ['C4', 'E4', 'G4']], [0.5, 0.2, ['C4', 'E4', 'G4']], [1, 0.2, ['C4', 'E4', 'G4']], [1.5, 0.2, ['C4', 'E4', 'G4']]] },
      { name: 'Lead', notes: [[0, 0.2, 'E5'], [0.5, 0.2, 'E5'], [0.97, 0.2, 'E5'], [1.5, 0.2, 'E5']] },
    ],
  })
  const earlyIssues = issuesOf(early, 'onset-deviation')
  assert.equal(earlyIssues.length, 1)
  assert.equal(earlyIssues[0].startSec, 0.97)
  assert.equal(earlyIssues[0].endSec, 1)
  assert.equal(earlyIssues[0].evidence.deviationMs, -30)
  assert.equal(earlyIssues[0].evidence.direction, 'early')
  assert.ok(earlyIssues[0].tracks.includes('Lead'))
})

step('two-track exception is one relative separation with no invented culprit', () => {
  const result = analyze({
    tracks: [
      { name: 'Anchor', notes: [[0, 0.2, 'C3'], [0.5, 0.2, 'C3'], [1, 0.2, 'C3'], [1.5, 0.2, 'C3'], [2, 0.2, 'C3']] },
      { name: 'Answer', notes: [[0, 0.2, 'G3'], [0.5, 0.2, 'G3'], [1.04, 0.2, 'G3'], [1.5, 0.2, 'G3'], [2, 0.2, 'G3']] },
    ],
  })
  const issues = issuesOf(result, 'onset-deviation')
  assert.equal(issues.length, 1)
  assert.equal(result.summary.onsetDeviations, 1)
  assert.equal(issues[0].startSec, 1)
  assert.equal(issues[0].endSec, 1.04)
  assert.equal(issues[0].evidence.pattern, 'two-track-onset-separation')
  assert.equal(issues[0].evidence.method, 'paired-track-anchors')
  assert.equal(issues[0].evidence.deviationMs, 40)
  assert.equal(issues[0].evidence.onsetSec, 1.04)
  assert.equal(issues[0].evidence.referenceSec, 1)
  assert.equal(issues[0].evidence.direction, 'relative-later')
  assert.equal(issues[0].evidence.absoluteCulprit, 'indeterminate-from-two-tracks-alone')
  assert.equal(issues[0].evidence.earlierTrack, 'Anchor')
  assert.equal(issues[0].evidence.laterTrack, 'Answer')
  assert.ok(issues[0].evidence.alignedAnchors >= 4)
})

step('scoreTracks and range filter coverage without boundary-time false onsets', () => {
  const score = {
    tracks: [
      { name: 'A', notes: [[0, 2, 'C4']] },
      { name: 'B', notes: [[0.25, 1.75, 'C#4']] },
      { name: 'Other', notes: [[0, 2, 'E4']] },
    ],
  }
  const before = JSON.stringify(score)
  const full = analyze(score)
  assert.equal(issuesOf(full, 'cross-track-semitone-overlap').length, 1)
  assert.equal(full.summary.onsetDeviations, 0)

  const selected = analyze(score, { scoreTracks: ['A'] })
  assert.equal(selected.summary.tracks, 1)
  assert.deepEqual(selected.coverage.selection.matched, ['A'])
  assert.equal(selected.issues.length, 0)

  const withGhost = analyze(score, { scoreTracks: ['A', 'Ghost'] })
  const missing = issuesOf(withGhost, 'missing-track')
  assert.equal(missing.length, 1)
  assert.deepEqual(missing[0].tracks, ['Ghost'])
  assert.deepEqual(missing[0].notes, [])
  assert.equal(missing[0].startSec, 0)
  assert.equal(missing[0].endSec, 2)
  assert.deepEqual(withGhost.coverage.selection.unmatched, ['Ghost'])
  assert.ok(withGhost.coverage.gaps.some((gap) => gap.code === 'unmatched-scoreTracks'))

  const clipped = analyze(score, { range: { startSec: 1, endSec: 1.5 } })
  const clippedIssue = issuesOf(clipped, 'cross-track-semitone-overlap')[0]
  assert.equal(clippedIssue.startSec, 1)
  assert.equal(clippedIssue.endSec, 1.5)
  assert.equal(clippedIssue.evidence.overlapSec, 0.5)
  assert.deepEqual(clippedIssue.notes.map((note) => note.durationSec).sort((a, b) => a - b), [1.75, 2])
  assert.equal(clipped.summary.onsetGroups, 0)
  assert.equal(clipped.summary.onsetDeviations, 0)
  assert.deepEqual(clipped.coverage.range, { startSec: 1, endSec: 1.5, explicitEnd: true })
  assert.deepEqual(clipped.coverage, analyze(score, { range: { startSec: 1, endSec: 1.5 } }).coverage)

  const tooShort = analyze(score, { range: { startSec: 0, endSec: 0.5 } })
  assert.equal(issuesOf(tooShort, 'cross-track-semitone-overlap').length, 0)
  assert.equal(tooShort.summary.semitoneOverlaps.actualPairs, 1)
  assert.equal(tooShort.summary.semitoneOverlaps.shortPairs, 1)

  assert.equal(JSON.stringify(score), before)
  assert.throws(() => analyzeScoreCoord(score, { range: { startSec: 2, endSec: 1 } }), RangeError)
})

step('already trimmed and shifted notes use the caller timeline in seconds', () => {
  const shifted = {
    tracks: [
      { name: 'A', notes: [{ start: 0, dur: 0.7, midi: 60 }] },
      { name: 'B', notes: [[0.1, 0.6, 61, 88]] },
    ],
  }
  const result = analyze(shifted)
  const issue = issuesOf(result, 'cross-track-semitone-overlap')[0]
  assert.ok(issue)
  assert.equal(issue.startSec, 0.1)
  assert.equal(issue.endSec, 0.7)
  assert.equal(issue.evidence.overlapSec, 0.6)
  assert.deepEqual(issue.notes.map((note) => note.durationSec).sort((a, b) => a - b), [0.6, 0.7])
  assert.equal(result.summary.durationSec, 0.7)
  assert.equal(result.coverage.range.startSec, 0)
})

step('result limits preserve total counts, omit deterministically, and repeated calls match', () => {
  const score = {
    tracks: [
      { name: 'A', notes: Array.from({ length: 6 }, (_, index) => [index, 0.55, 'C4']) },
      { name: 'B', notes: Array.from({ length: 6 }, (_, index) => [index, 0.55, 'C#4']) },
    ],
  }
  const full = analyze(score)
  assert.equal(full.summary.issueCount, 6)
  assert.equal(full.issues.length, 6)
  assert.equal(full.summary.truncated, false)
  const capped = analyze(score, { maxIssues: 2 })
  assert.equal(capped.summary.issueCount, 6)
  assert.equal(capped.summary.returnedIssues, 2)
  assert.equal(capped.summary.omittedIssues, 4)
  assert.equal(capped.summary.truncated, true)
  assert.equal(capped.issues.length, 2)
  assert.deepEqual(capped.issues.map((issue) => issue.startSec), [0, 1])
  assert.deepEqual(capped.coverage.result, { maxIssues: 2, returnedIssues: 2, omittedIssues: 4 })
  assert.deepEqual(analyze(score, { maxIssues: 2 }), capped)
  assert.deepEqual(analyze(score, { maxIssues: null }), full)
})

step('missing, malformed and illegal events stay explicit in coverage and issues', () => {
  const score = {
    tracks: [
      { name: 'Good', notes: [[0, 0.2, 'C4']] },
      {
        name: 'Bad',
        notes: [
          [0, 0, 'C4'],
          [-1, 0.5, 'C4'],
          [0.2, 0.5, 'zzz'],
          [0.4, 0.5, []],
          ['x', 0.5, 'C4'],
          [0.7, -0.2, 'C4'],
          [0.8, 0.5, ['C4', 'E4'], 80, 'strum-up'],
          'oops',
          [1, 0.5, 'C4', 88, 'strum-down'],
        ],
      },
      { name: 'NoNotes' },
      { name: 'BadArt', notes: [[2, 0.5, 'C4', 80, 123]] },
    ],
  }
  const result = analyze(score)
  assert.equal(result.summary.rawEntries, 11)
  assert.equal(result.summary.coveredEntries, 2)
  assert.equal(result.summary.invalidEntries, 10)
  assert.equal(result.summary.events, 3)
  assert.equal(result.summary.byKind['invalid-event'], 10)
  assert.equal(issuesOf(result, 'invalid-event').length, 10)
  const bad = result.coverage.tracks.find((track) => track.name === 'Bad')
  assert.equal(bad.rawEntries, 9)
  assert.equal(bad.coveredEntries, 1)
  assert.equal(bad.events, 2)
  assert.equal(bad.invalidEntries, 8)
  assert.deepEqual(bad.unsupportedReasons, {
    'nonpositive-duration': 2,
    'negative-start': 1,
    'invalid-pitch': 1,
    'empty-chord': 1,
    'invalid-start': 1,
    'entry-not-array-or-object': 1,
    'strum-needs-chord': 1,
  })
  assert.equal(result.coverage.tracks.find((track) => track.name === 'NoNotes').invalidEntries, 1)
  assert.equal(result.coverage.tracks.find((track) => track.name === 'BadArt').invalidEntries, 1)
  assert.deepEqual(result.coverage.tracks.find((track) => track.name === 'BadArt').unsupportedReasons, { 'invalid-articulation': 1 })
  assert.equal(result.coverage.invalidEvents.length, 10)
  assert.equal(result.coverage.invalidEventsTruncated, false)
  assert.ok(result.coverage.gaps.some((gap) => gap.code === 'notes-not-array' && gap.track === 'NoNotes'))
  assert.ok(result.coverage.gaps.some((gap) => gap.code === 'invalid-event' && gap.reason === 'invalid-pitch'))
  assert.ok(issuesOf(result, 'invalid-event').every((issue) => issue.notes.length === 0 && issue.evidence.action === 'excluded from all note calculations'))

  const scoped = analyze(score, { range: { startSec: 0, endSec: 0.5 } })
  assert.equal(scoped.summary.invalidEntries, 10)
  assert.ok(scoped.issues.every((issue) => ['invalid-event'].includes(issue.kind)))
  assert.ok(scoped.issues.every((issue) => issue.startSec >= 0 && issue.startSec < 0.5))
  assert.ok(scoped.issues.some((issue) => issue.evidence.reason === 'negative-start'))
  assert.ok(!scoped.issues.some((issue) => issue.evidence.reason === 'invalid-articulation'))
})

const realProject = process.env.ANYAUDIO_SCORE_COORD_REAL_PROJECT || 'D:/Animation and Sound/.anyaudio/projects/prj_jnu2l5a9'

function loadWindowScore(base) {
  const read = file => JSON.parse(readFileSync(join(base,file),'utf8'))
  const project = read('project.json')
  const index = read('materials/index.json')
  const tracks = project.tracks.map(track => {
    const material = index.materials.find(m => m.id === track.items[0].material)
    assert.equal(material.kind,'music-stem')
    const document = read(material.source.snapshot)
    const matches = document.tracks.filter(t => t.name === material.source.label)
    assert.equal(matches.length,1)
    return matches[0]
  })
  return { title:project.name,tracks }
}

if (!existsSync(join(realProject,'project.json'))) {
  skip('real Afternoon by the Window', 'read-only fixture not present at ' + realProject)
} else {
  const score = loadWindowScore(realProject)
  step('窗边午后 · 12 frozen parts, full score', () => {
    assert.equal(score.title,'窗边午后（Afternoon by the Window）')
    assert.equal(score.tracks.length,12)
    const { summary,issues } = analyze(score)
    assert.equal(summary.durationSec,159.917)
    assert.equal(summary.rawEntries,1440)
    assert.equal(summary.events,1440)
    assert.equal(summary.inRangeEvents,1440)
    assert.equal(summary.invalidEntries,0)
    assert.equal(summary.issueCount,199)
    assert.equal(summary.truncated,false)
    assert.equal(summary.semitoneOverlaps.sustainedPairs,41)
    assert.equal(summary.longNoteCrossingGroups,109)
    assert.equal(summary.harmonyChangesCrossed,147)
    const deviations = issues.filter(i => i.kind === 'onset-deviation')
    assert.equal(deviations.length,9)
    assert.ok(deviations.every(i => i.tracks.includes('竖琴')))
    assert.ok(issues.some(i => i.kind === 'long-note-harmony-change' && i.startSec === 12.5 && i.endSec === 15))
  })
  for (const [endSec,events,pairs,groups,changes,deviations,total] of [
    [118,1011,30,63,95,9,130],
    [80,664,19,47,75,8,81],
  ]) {
    step('窗边午后 · first ' + endSec + ' seconds preserve coverage and exclude later notes', () => {
      const {summary,issues} = analyze(score,{range:{startSec:0,endSec}})
      assert.equal(summary.durationSec,endSec)
      assert.equal(summary.rawEntries,1440)
      assert.equal(summary.inRangeEvents,events)
      assert.equal(summary.melodicEventsInRange,events)
      assert.equal(summary.invalidEntries,0)
      assert.equal(summary.truncated,false)
      assert.equal(summary.semitoneOverlaps.sustainedPairs,pairs)
      assert.equal(summary.longNoteCrossingGroups,groups)
      assert.equal(summary.harmonyChangesCrossed,changes)
      assert.equal(summary.onsetDeviations,deviations)
      assert.equal(summary.issueCount,total)
      assert.ok(issues.every(i => i.startSec >= 0 && i.startSec < endSec && i.endSec <= endSec))
    })
  }
  // Neither 80 nor 118 cuts through a reported crossing in this piece.
  step('窗边午后 · clip the harp transition at 14 seconds', () => {
    const result = analyze(score,{range:{startSec:0,endSec:14}})
    const crossing = issuesOf(result,'long-note-harmony-change')
    assert.ok(crossing.some(i => i.startSec === 12.5 && i.endSec === 14))
    assert.ok(result.issues.every(i => i.endSec <= 14))
  })
}

console.log(`\near-score-coord: ${passed} passed, ${failed} failed, ${skipped} skipped`)
if (failed > 0) process.exitCode = 1
