import { DRUM_MAP, STRUM_ARTS, parsePitch } from './score.js'

export const SCORE_COORD_SCHEMA = 'anyaudio-score-coord-v1'

export const SCORE_COORD_TUNING = Object.freeze({
  semitoneMinSec: 0.5,
  sustainedMinSec: 0.5,
  shortTensionMinSec: 0.08,
  shortTensionMaxSec: 0.34,
  repeatMaxGapSec: 0.72,
  repeatMinGapSec: 0.03,
  repeatSeriesSpanSec: 2.6,
  repeatMinOccurrences: 2,
  longNoteMinSec: 2.5,
  harmonyNoteMinSec: 0.5,
  harmonyRegionMinSec: 0.25,
  harmonyBridgeMaxSec: 0.12,
  onsetTightSec: 0.015,
  onsetMinDeviationSec: 0.025,
  onsetMaxDeviationSec: 0.12,
  onsetAmbiguitySec: 0.035,
})

const T = SCORE_COORD_TUNING
const EPS = 1e-9
const STRUM_SPREAD_SEC = 0.018
const MAX_EVENTS = 50000
const MAX_ISSUES = 240
const MAX_STORED_ISSUES = 360
const MAX_NOTES_PER_ISSUE = 24
const MAX_OCCURRENCES = 24
const MAX_INVALID_DETAILS = 80
const SHARP_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
const ISSUE_KINDS = [
  'cross-track-semitone-overlap',
  'sustained-tension',
  'repeated-short-tension',
  'long-note-harmony-change',
  'onset-deviation',
  'invalid-event',
  'missing-track',
]

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return 0
  const factor = 10 ** digits
  const rounded = Math.round(value * factor) / factor
  return Object.is(rounded, -0) ? 0 : rounded
}

function sec(value) {
  return round(value, 3)
}

function finiteNumber(value) {
  const parsed = typeof value === 'string' ? Number(value) : value
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : null
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key)
}

function pitchName(midi) {
  return `${SHARP_NAMES[((midi % 12) + 12) % 12]}${Math.floor(midi / 12) - 1}`
}

function pitchClassName(pc) {
  return SHARP_NAMES[((pc % 12) + 12) % 12]
}

function intervalName(semitones) {
  if (semitones === 1) return 'minor-second'
  if (semitones === 11) return 'major-seventh'
  if (semitones === 6) return 'tritone'
  if (semitones % 12 === 1) return semitones > 12 ? 'compound-minor-second' : 'minor-second'
  if (semitones % 12 === 11) return semitones > 11 ? 'compound-major-seventh' : 'major-seventh'
  if (semitones % 12 === 6) return semitones > 6 ? 'compound-tritone' : 'tritone'
  return `${semitones}-semitone`
}

function readEntry(entry, drums) {
  let start
  let duration
  let pitch
  let art
  if (Array.isArray(entry)) {
    start = entry[0]
    duration = entry[1]
    pitch = entry[2]
    art = entry[4]
  } else if (entry && typeof entry === 'object') {
    start = entry.t ?? entry.start ?? entry.time
    duration = entry.d ?? entry.dur ?? entry.duration
    pitch = entry.p ?? entry.pitch ?? entry.n ?? entry.note ?? entry.midi
    art = entry.art ?? entry.articulation
  } else {
    return { ok: false, code: 'entry-not-array-or-object' }
  }
  const startValue = finiteNumber(start)
  if (startValue === null) return { ok: false, code: 'invalid-start', startValue }
  if (startValue < 0) return { ok: false, code: 'negative-start', startValue }
  const durationValue = finiteNumber(duration)
  if (durationValue === null) return { ok: false, code: 'invalid-duration', startValue }
  if (durationValue <= 0) return { ok: false, code: 'nonpositive-duration', startValue, durationValue }
  if (art !== undefined && art !== null && art !== '') {
    if (typeof art !== 'string') return { ok: false, code: 'invalid-articulation', startValue, durationValue }
    art = art.trim() || undefined
  } else {
    art = undefined
  }
  const rawPitches = Array.isArray(pitch) ? pitch : [pitch]
  if (rawPitches.length === 0) return { ok: false, code: 'empty-chord', startValue, durationValue }
  const parsed = []
  for (let pitchIndex = 0; pitchIndex < rawPitches.length; pitchIndex++) {
    const raw = rawPitches[pitchIndex]
    try {
      if (drums && typeof raw === 'string') {
        const key = raw.trim().toLowerCase().replace(/[\s_]+/g, '-')
        if (hasOwn(DRUM_MAP, key)) {
          parsed.push({ midi: DRUM_MAP[key], drumPiece: key, pitchIndex })
          continue
        }
      }
      parsed.push({ midi: parsePitch(raw), ...(drums ? { drumPiece: String(raw).trim() } : {}), pitchIndex })
    } catch (error) {
      return {
        ok: false,
        code: 'invalid-pitch',
        detail: String(error?.message ?? error),
        startValue,
        durationValue,
        pitchIndex,
      }
    }
  }
  const strum = art !== undefined && STRUM_ARTS.has(art)
  if (strum && rawPitches.length < 2) {
    return { ok: false, code: 'strum-needs-chord', startValue, durationValue }
  }
  const ordered = strum ? [...parsed].sort((a, b) => a.midi - b.midi || a.pitchIndex - b.pitchIndex) : parsed
  if (strum && art === 'strum-up') ordered.reverse()
  const events = ordered.map((item, position) => ({
    start: startValue + (strum ? position * STRUM_SPREAD_SEC : 0),
    baseStart: startValue,
    duration: durationValue,
    end: startValue + (strum ? position * STRUM_SPREAD_SEC : 0) + durationValue,
    midi: item.midi,
    ...(item.drumPiece !== undefined ? { drumPiece: item.drumPiece } : {}),
    chordPosition: position,
    ...(art ? { art } : {}),
  }))
  return { ok: true, events, baseStart: startValue, duration: durationValue }
}

function describeEvent(event, role) {
  const base = {
    track: event.trackName,
    trackIndex: event.trackIndex,
    entryIndex: event.entryIndex,
    midi: event.midi,
    startSec: sec(event.start),
    endSec: sec(event.end),
    durationSec: sec(event.end - event.start),
  }
  if (event.isDrum) {
    base.percussion = true
    base.piece = event.drumPiece ?? String(event.midi)
  } else {
    base.pitch = pitchName(event.midi)
  }
  if (role) base.role = role
  return base
}

function capNotes(notes) {
  return notes.slice(0, MAX_NOTES_PER_ISSUE)
}

function normalizeTrackFilter(scoreTracks) {
  if (scoreTracks === undefined || scoreTracks === null) return { active: false, requested: [] }
  const list = Array.isArray(scoreTracks) ? scoreTracks : [scoreTracks]
  const requested = []
  const seen = new Set()
  for (const value of list) {
    if (value === undefined || value === null) continue
    const name = String(value)
    if (!seen.has(name)) {
      seen.add(name)
      requested.push(name)
    }
  }
  return { active: requested.length > 0, requested }
}

function normalizeRange(range, defaultEnd) {
  let rawStart = 0
  let rawEnd
  if (Array.isArray(range)) {
    rawStart = range[0]
    rawEnd = range[1]
  } else if (range && typeof range === 'object') {
    rawStart = range.startSec ?? range.fromSec ?? range.start ?? 0
    rawEnd = range.endSec ?? range.toSec ?? range.end
  }
  const startValue = finiteNumber(rawStart)
  if (startValue === null) throw new RangeError('range.startSec must be a finite number of seconds')
  const startSec = Math.max(0, startValue)
  if (rawEnd === undefined || rawEnd === null) {
    return { startSec, endSec: Math.max(startSec, defaultEnd), explicitEnd: false }
  }
  const endValue = finiteNumber(rawEnd)
  if (endValue === null) throw new RangeError('range.endSec must be a finite number of seconds')
  if (endValue <= startSec) throw new RangeError('range.endSec must be greater than range.startSec')
  return { startSec, endSec: endValue, explicitEnd: true }
}

function collectChordEvents(events) {
  const maps = new Map()
  for (const event of events) {
    if (event.isDrum) continue
    if (!maps.has(event.trackIndex)) maps.set(event.trackIndex, new Map())
    const marker = Math.round(event.baseStart * 1e6)
    const trackMap = maps.get(event.trackIndex)
    if (!trackMap.has(marker)) trackMap.set(marker, { time: event.baseStart, pcs: new Set(), midis: new Set() })
    const group = trackMap.get(marker)
    group.pcs.add(((event.midi % 12) + 12) % 12)
    group.midis.add(event.midi)
  }
  const result = new Map()
  for (const [trackIndex, trackMap] of maps) {
    const chords = [...trackMap.values()]
      .filter((group) => group.midis.size >= 2)
      .map((group) => ({ time: group.time, pcs: [...group.pcs].sort((a, b) => a - b) }))
      .sort((a, b) => a.time - b.time)
    if (chords.length > 0) result.set(trackIndex, chords)
  }
  return result
}

function buildHarmonyChanges(events, excludeTrack, range, trackNames, chordEventsByTrack) {
  const carriers = [...chordEventsByTrack.keys()].filter((trackIndex) => trackIndex !== excludeTrack)
  if (carriers.length === 0) return buildSustainedHarmonyChanges(events, excludeTrack, range)
  const chordEvents = carriers.flatMap((trackIndex) => chordEventsByTrack.get(trackIndex).map((chord) => ({ ...chord, trackIndex })))
    .sort((a, b) => a.time - b.time || a.trackIndex - b.trackIndex)
  const current = new Map()
  const snapshot = () => {
    let mask = 0
    const set = new Set()
    const providers = new Set()
    for (const [trackIndex, pcs] of current) {
      if (pcs.size === 0) continue
      providers.add(trackIndex)
      for (const pc of pcs) {
        mask |= 1 << pc
        set.add(pc)
      }
    }
    return { mask, pcs: [...set].sort((a, b) => a - b), providers: [...providers].sort((a, b) => a - b) }
  }
  const changes = []
  let index = 0
  while (index < chordEvents.length) {
    const at = chordEvents[index].time
    if (at >= range.endSec - EPS) break
    const before = snapshot()
    while (index < chordEvents.length && Math.abs(chordEvents[index].time - at) <= 1e-7) {
      const chord = chordEvents[index]
      const existing = current.get(chord.trackIndex)
      if (existing && chord.pcs.every((pc) => existing.has(pc))) {
        index++
        continue
      }
      current.set(chord.trackIndex, new Set(chord.pcs))
      index++
    }
    const after = snapshot()
    if (at < range.startSec - EPS || before.mask === 0 || after.mask === 0 || before.mask === after.mask) continue
    const added = after.pcs.filter((pc) => !before.pcs.includes(pc))
    const removed = before.pcs.filter((pc) => !after.pcs.includes(pc))
    changes.push({
      timeSec: at,
      beforePcs: before.pcs,
      afterPcs: after.pcs,
      addedPcs: added,
      removedPcs: removed,
      beforeProviders: before.providers,
      afterProviders: after.providers,
      beforeMask: before.mask,
      afterMask: after.mask,
    })
  }
  return {
    method: 'polyphonic-chord-onsets',
    changes,
    chordCarriers: carriers.filter((trackIndex) => current.has(trackIndex)).map((trackIndex) => trackNames[trackIndex]),
  }
}

function buildSustainedHarmonyChanges(events, excludeTrack, range) {
  const deltas = []
  const eligible = []
  for (const event of events) {
    if (event.isDrum || event.trackIndex === excludeTrack) continue
    if (event.duration < T.harmonyNoteMinSec - EPS) continue
    if (event.end <= range.startSec + EPS || event.start >= range.endSec - EPS) continue
    const from = Math.max(event.start, range.startSec)
    const to = Math.min(event.end, range.endSec)
    if (to - from <= EPS) continue
    eligible.push(event)
    deltas.push({ at: from, pc: ((event.midi % 12) + 12) % 12, trackIndex: event.trackIndex, delta: 1 })
    deltas.push({ at: to, pc: ((event.midi % 12) + 12) % 12, trackIndex: event.trackIndex, delta: -1 })
  }
  if (deltas.length === 0) return { method: 'sustained-pitch-class-sets', changes: [], regions: 0, eligibleNotes: 0 }
  deltas.sort((a, b) => a.at - b.at || a.delta - b.delta || a.pc - b.pc || a.trackIndex - b.trackIndex)
  const counts = new Array(12).fill(0)
  const carriers = Array.from({ length: 12 }, () => new Map())
  const snapshot = (from, to) => {
    let mask = 0
    const pcs = []
    const providers = new Set()
    for (let pc = 0; pc < 12; pc++) {
      if (counts[pc] <= 0) continue
      mask |= 1 << pc
      pcs.push(pc)
      for (const [trackIndex, count] of carriers[pc]) if (count > 0) providers.add(trackIndex)
    }
    return { start: from, end: to, mask, pcs, providers: [...providers].sort((a, b) => a - b) }
  }
  const raw = []
  let cursor = range.startSec
  let index = 0
  while (index < deltas.length) {
    const at = deltas[index].at
    if (at > cursor + EPS) {
      const state = snapshot(cursor, at)
      if (state.mask !== 0) raw.push(state)
    }
    while (index < deltas.length && Math.abs(deltas[index].at - at) <= 1e-7) {
      const item = deltas[index]
      counts[item.pc] += item.delta
      const map = carriers[item.pc]
      map.set(item.trackIndex, (map.get(item.trackIndex) ?? 0) + item.delta)
      index++
    }
    if (at > cursor) cursor = at
  }
  if (range.endSec > cursor + EPS) {
    const state = snapshot(cursor, range.endSec)
    if (state.mask !== 0) raw.push(state)
  }
  const stable = []
  for (const region of raw) {
    if (region.end - region.start < T.harmonyRegionMinSec - EPS) continue
    const last = stable[stable.length - 1]
    if (last && last.mask === region.mask && region.start - last.end <= T.harmonyBridgeMaxSec + EPS) {
      last.end = region.end
      continue
    }
    stable.push({ ...region, providers: [...region.providers] })
  }
  const changes = []
  for (let i = 1; i < stable.length; i++) {
    const before = stable[i - 1]
    const after = stable[i]
    if (after.mask === before.mask) continue
    if (after.start - before.end > T.harmonyBridgeMaxSec + EPS) continue
    const added = after.pcs.filter((pc) => !before.pcs.includes(pc))
    const removed = before.pcs.filter((pc) => !after.pcs.includes(pc))
    changes.push({
      timeSec: after.start,
      beforePcs: before.pcs,
      afterPcs: after.pcs,
      addedPcs: added,
      removedPcs: removed,
      beforeProviders: before.providers,
      afterProviders: after.providers,
      beforeMask: before.mask,
      afterMask: after.mask,
    })
  }
  return { method: 'sustained-pitch-class-sets', changes, regions: stable.length, eligibleNotes: eligible.length }
}

function isPitchClassSounding(events, trackIndex, pc, from, to) {
  for (const event of events) {
    if (event.trackIndex !== trackIndex) continue
    if ((((event.midi % 12) + 12) % 12) !== pc) continue
    if (event.clipStart < to - EPS && event.clipEnd > from + EPS) return true
  }
  return false
}

export function analyzeScoreCoord(score, { scoreTracks, range, maxIssues } = {}) {
  if (!score || typeof score !== 'object' || Array.isArray(score)) {
    throw new TypeError('score must be an object with a tracks array')
  }
  if (!Array.isArray(score.tracks)) throw new TypeError('score.tracks must be an array')

  const filter = normalizeTrackFilter(scoreTracks)
  const requestedSet = new Set(filter.requested)
  const names = score.tracks.map((track, index) => String(track?.name ?? `track-${index + 1}`))
  const presentNames = new Set(names)
  const unmatched = filter.requested.filter((name) => !presentNames.has(name))
  const selectedIndexes = []
  for (let index = 0; index < score.tracks.length; index++) {
    if (!filter.active || requestedSet.has(names[index])) selectedIndexes.push(index)
  }

  const events = []
  const trackCoverage = []
  const invalidRecords = []
  const invalidByTrack = new Map()
  let rawEntries = 0
  let coveredEntries = 0
  let invalidEntries = 0
  let naturalEnd = 0

  for (const trackIndex of selectedIndexes) {
    const rawTrack = score.tracks[trackIndex]
    const trackName = names[trackIndex]
    const drums = rawTrack?.drums === true || rawTrack?.kit === true || rawTrack?.kind === 'drums'
    const coverage = {
      index: trackIndex,
      name: trackName,
      kind: drums ? 'drums' : 'melodic',
      rawEntries: 0,
      coveredEntries: 0,
      invalidEntries: 0,
      events: 0,
      unsupportedReasons: {},
    }
    trackCoverage.push(coverage)
    if (!rawTrack || typeof rawTrack !== 'object' || Array.isArray(rawTrack) || !Array.isArray(rawTrack.notes)) {
      const reason = !rawTrack || typeof rawTrack !== 'object' || Array.isArray(rawTrack) ? 'invalid-track' : 'notes-not-array'
      coverage.invalidEntries += 1
      coverage.unsupportedReasons[reason] = 1
      invalidEntries += 1
      invalidRecords.push({ track: trackName, trackIndex, entryIndex: null, code: reason })
      continue
    }
    coverage.rawEntries = rawTrack.notes.length
    rawEntries += rawTrack.notes.length
    for (let entryIndex = 0; entryIndex < rawTrack.notes.length; entryIndex++) {
      const parsed = readEntry(rawTrack.notes[entryIndex], drums)
      if (!parsed.ok) {
        coverage.invalidEntries += 1
        coverage.unsupportedReasons[parsed.code] = (coverage.unsupportedReasons[parsed.code] ?? 0) + 1
        invalidEntries += 1
        const record = {
          track: trackName,
          trackIndex,
          entryIndex,
          code: parsed.code,
          ...(parsed.detail ? { detail: parsed.detail } : {}),
          ...(Number.isFinite(parsed.startValue) ? { atSec: parsed.startValue } : {}),
          ...(parsed.pitchIndex !== undefined ? { pitchIndex: parsed.pitchIndex } : {}),
        }
        invalidRecords.push(record)
        if (!invalidByTrack.has(trackIndex)) invalidByTrack.set(trackIndex, [])
        invalidByTrack.get(trackIndex).push(record)
        continue
      }
      coverage.coveredEntries += 1
      coveredEntries += 1
      for (let eventIndex = 0; eventIndex < parsed.events.length; eventIndex++) {
        const item = parsed.events[eventIndex]
        const event = {
          ...item,
          trackIndex,
          trackName,
          isDrum: drums,
          entryIndex,
          eventIndex,
          clipStart: NaN,
          clipEnd: NaN,
          inRange: false,
        }
        events.push(event)
        coverage.events += 1
        if (event.end > naturalEnd) naturalEnd = event.end
        if (events.length > MAX_EVENTS) {
          throw new RangeError(`score expands to more than ${MAX_EVENTS} note events; split it with scoreTracks or range`)
        }
      }
    }
  }

  const declared = finiteNumber(score.durationSec ?? score.endSec)
  const defaultEnd = Math.max(naturalEnd, declared !== null && declared > 0 ? declared : 0)
  const bounds = normalizeRange(range, defaultEnd)
  const interval = { startSec: bounds.startSec, endSec: bounds.endSec }
  const inRange = []
  let inRangeMelodic = 0
  let inRangeDrums = 0
  for (const event of events) {
    if (event.end <= bounds.startSec + EPS || event.start >= bounds.endSec - EPS) continue
    event.clipStart = Math.max(event.start, bounds.startSec)
    event.clipEnd = Math.min(event.end, bounds.endSec)
    if (event.clipEnd - event.clipStart <= EPS) continue
    event.inRange = true
    inRange.push(event)
    if (event.isDrum) inRangeDrums += 1
    else inRangeMelodic += 1
  }
  for (const coverage of trackCoverage) {
    const trackIndex = coverage.index
    coverage.inRangeEvents = inRange.reduce((sum, event) => sum + (event.trackIndex === trackIndex ? 1 : 0), 0)
  }
  const gaps = []
  if (score.tracks.length === 0) gaps.push({ code: 'no-tracks', detail: 'score.tracks is empty' })
  if (filter.active && selectedIndexes.length === 0) gaps.push({ code: 'no-selected-tracks', detail: 'scoreTracks matched no track' })
  if (filter.active && unmatched.length > 0) gaps.push({ code: 'unmatched-scoreTracks', tracks: [...unmatched] })
  if (inRange.length === 0) gaps.push({ code: 'no-events-in-range', detail: 'no valid note overlaps the requested range' })
  for (const record of invalidRecords) {
    if (record.code === 'notes-not-array' || record.code === 'invalid-track') {
      gaps.push({ code: record.code, track: record.track })
      continue
    }
    if (bounds.explicitEnd && typeof record.atSec === 'number' && record.atSec >= 0) {
      if (record.atSec < bounds.startSec - EPS || record.atSec >= bounds.endSec - EPS) continue
    }
    gaps.push({ code: 'invalid-event', track: record.track, entryIndex: record.entryIndex, reason: record.code })
  }

  const requestedLimit = maxIssues === undefined || maxIssues === null || maxIssues === '' ? null : Number(maxIssues)
  const limit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(MAX_STORED_ISSUES, Math.floor(requestedLimit)))
    : MAX_ISSUES
  const allIssues = []
  const kindCounts = {}
  const emit = (kind, start, end, tracks, notes, evidence, extra = {}) => {
    const row = {
      kind,
      startSec: sec(start),
      endSec: sec(Math.max(start, end)),
      tracks: [...new Set(tracks.map(String))],
      notes: capNotes(notes),
      ...extra,
      evidence,
    }
    allIssues.push(row)
    kindCounts[kind] = (kindCounts[kind] ?? 0) + 1
  }

  for (const name of unmatched) {
    emit('missing-track', bounds.startSec, bounds.endSec, [name], [], {
      reason: 'scoreTracks requested a track name that is absent from score.tracks',
      requestedTrack: name,
      availableTracks: names,
    })
  }
  for (const record of invalidRecords) {
    if (record.code !== 'notes-not-array' && record.code !== 'invalid-track') continue
    emit('invalid-event', bounds.startSec, bounds.startSec, [record.track], [], {
      reason: record.code,
      entryIndex: record.entryIndex,
      action: 'excluded from all note calculations',
    })
  }
  for (const record of invalidRecords) {
    if (record.code === 'notes-not-array' || record.code === 'invalid-track') continue
    const knownNonNegative = Number.isFinite(record.atSec) && record.atSec >= 0
    if (bounds.explicitEnd && knownNonNegative && (record.atSec < bounds.startSec - EPS || record.atSec >= bounds.endSec - EPS)) continue
    const at = knownNonNegative ? record.atSec : bounds.startSec
    emit('invalid-event', at, at, [record.track], [], {
      reason: record.code,
      ...(record.detail ? { detail: record.detail } : {}),
      entryIndex: record.entryIndex,
      ...(record.pitchIndex !== undefined ? { pitchIndex: record.pitchIndex } : {}),
      action: 'excluded from all note calculations',
    })
  }

  const melodicInRange = inRange.filter((event) => !event.isDrum)

  let actualSemitonePairs = 0
  let reportedSemitonePairs = 0
  let sustainedSemitonePairs = 0
  let shortSemitonePairs = 0
  let sustainedTritonePairs = 0
  let sharedTritonePairsExcluded = 0
  const shortCandidates = []
  const sortedMelodic = [...melodicInRange].sort((a, b) => (
    a.clipStart - b.clipStart || a.clipEnd - b.clipEnd || a.midi - b.midi || a.trackIndex - b.trackIndex || a.entryIndex - b.entryIndex || a.chordPosition - b.chordPosition
  ))
  let active = []
  for (const event of sortedMelodic) {
    active = active.filter((candidate) => candidate.clipEnd > event.clipStart + EPS)
    for (const other of active) {
      if (other.trackIndex === event.trackIndex) continue
      const from = Math.max(other.clipStart, event.clipStart)
      const to = Math.min(other.clipEnd, event.clipEnd)
      const overlap = to - from
      if (overlap <= EPS) continue
      const distance = Math.abs(other.midi - event.midi)
      const mod = distance % 12
      const intervalClass = Math.min(mod, 12 - mod)
      const isSemitone = distance === 1
      const isTritone = mod === 6
      if (!isSemitone && !isTritone) continue
      if (isSemitone) actualSemitonePairs += 1
      const sustained = overlap >= T.sustainedMinSec - EPS
      const otherPc = ((other.midi % 12) + 12) % 12
      const eventPc = ((event.midi % 12) + 12) % 12
      const sharedCounterpartPitchClass = isPitchClassSounding(melodicInRange, other.trackIndex, eventPc, from, to)
        || isPitchClassSounding(melodicInRange, event.trackIndex, otherPc, from, to)
      const baseEvidence = {
        overlapSec: sec(overlap),
        actualIntervalSemitones: distance,
        intervalClass,
        intervalName: intervalName(distance),
        sustained,
        sharedCounterpartPitchClass,
        clipping: 'overlap clipped to requested range; source note durations stay unchanged',
      }
      if (isSemitone && overlap >= T.semitoneMinSec - EPS) {
        reportedSemitonePairs += 1
        if (sustained) sustainedSemitonePairs += 1
        emit(
          'cross-track-semitone-overlap',
          from,
          to,
          [other.trackName, event.trackName],
          [describeEvent(other, 'overlap-tone'), describeEvent(event, 'overlap-tone')],
          baseEvidence,
          { categories: sustained ? ['semitone-overlap', 'sustained-tension'] : ['semitone-overlap'] },
        )
      } else if (isSemitone) {
        shortSemitonePairs += 1
      }
      if (isTritone && sustained) {
        if (sharedCounterpartPitchClass) {
          sharedTritonePairsExcluded += 1
        } else {
          sustainedTritonePairs += 1
          emit(
            'sustained-tension',
            from,
            to,
            [other.trackName, event.trackName],
            [describeEvent(other, 'sustained-tritone-tone'), describeEvent(event, 'sustained-tritone-tone')],
            baseEvidence,
            { categories: ['sustained-tension', 'tritone'] },
          )
        }
      }
      if ((isSemitone || isTritone) && overlap >= T.shortTensionMinSec - EPS && overlap <= T.shortTensionMaxSec + EPS) {
        const otherIsLow = other.trackIndex < event.trackIndex
        const lowTrackEvent = otherIsLow ? other : event
        const highTrackEvent = otherIsLow ? event : other
        const pcLow = ((lowTrackEvent.midi % 12) + 12) % 12
        const pcHigh = ((highTrackEvent.midi % 12) + 12) % 12
        const sharedTone = isPitchClassSounding(melodicInRange, lowTrackEvent.trackIndex, pcHigh, from, to)
          || isPitchClassSounding(melodicInRange, highTrackEvent.trackIndex, pcLow, from, to)
        if (!sharedTone) {
          shortCandidates.push({
            key: `${lowTrackEvent.trackIndex}|${highTrackEvent.trackIndex}|${pcLow}|${pcHigh}`,
            intervalClass,
            distance,
            start: from,
            end: to,
            duration: overlap,
            pcLow,
            pcHigh,
            lowTrackEvent,
            highTrackEvent,
          })
        }
      }
    }
    active.push(event)
  }

  shortCandidates.sort((a, b) => (
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0) || a.start - b.start || b.duration - a.duration || a.lowTrackEvent.midi - b.lowTrackEvent.midi || a.highTrackEvent.midi - b.highTrackEvent.midi
  ))
  const dedupedShort = []
  for (const candidate of shortCandidates) {
    const previous = dedupedShort[dedupedShort.length - 1]
    if (previous && previous.key === candidate.key && Math.abs(previous.start - candidate.start) <= 0.002) continue
    dedupedShort.push(candidate)
  }
  const shortGroupsByKey = new Map()
  for (const candidate of dedupedShort) {
    if (!shortGroupsByKey.has(candidate.key)) shortGroupsByKey.set(candidate.key, [])
    const groups = shortGroupsByKey.get(candidate.key)
    let placed = false
    for (const group of groups) {
      const last = group[group.length - 1]
      const gap = candidate.start - last.start
      if (gap >= T.repeatMinGapSec - EPS && gap <= T.repeatMaxGapSec + EPS && candidate.start - group[0].start <= T.repeatSeriesSpanSec + EPS) {
        group.push(candidate)
        placed = true
        break
      }
    }
    if (!placed) groups.push([candidate])
  }
  let repeatedShortSeries = 0
  let repeatedShortOccurrences = 0
  const repeatedCandidates = []
  for (const groups of shortGroupsByKey.values()) {
    for (const group of groups) {
      if (group.length < T.repeatMinOccurrences) continue
      repeatedCandidates.push(group)
    }
  }
  repeatedCandidates.sort((a, b) => a[0].start - b[0].start || a[0].lowTrackEvent.trackIndex - b[0].lowTrackEvent.trackIndex || a[0].start - b[0].start)
  for (const group of repeatedCandidates) {
    repeatedShortSeries += 1
    repeatedShortOccurrences += group.length
    const first = group[0]
    const last = group[group.length - 1]
    const notes = []
    for (const item of group) {
      notes.push(describeEvent(item.lowTrackEvent, 'tension-tone'), describeEvent(item.highTrackEvent, 'tension-tone'))
    }
    const stored = group.slice(0, MAX_OCCURRENCES)
    const occurrences = stored.map((item) => ({
      startSec: sec(item.start),
      endSec: sec(item.end),
      durationSec: sec(item.duration),
      intervalClass: item.intervalClass,
      intervalName: intervalName(item.distance),
      pitches: [pitchName(item.lowTrackEvent.midi), pitchName(item.highTrackEvent.midi)],
    }))
    const gapsMs = []
    for (let i = 1; i < stored.length; i++) gapsMs.push(Math.round((stored[i].start - stored[i - 1].start) * 1000))
    emit(
      'repeated-short-tension',
      group[0].start,
      last.end,
      [first.lowTrackEvent.trackName, first.highTrackEvent.trackName],
      notes,
      {
        pattern: 'short-repetition',
        repeatKey: {
          tracks: [first.lowTrackEvent.trackName, first.highTrackEvent.trackName],
          pitchClasses: [pitchClassName(first.pcLow), pitchClassName(first.pcHigh)],
        },
        intervalClasses: [...new Set(group.map((item) => item.intervalClass))].sort((a, b) => a - b),
        intervalNames: [...new Set(group.map((item) => intervalName(item.distance)))],
        occurrences,
        occurrenceCount: group.length,
        occurrencesTruncated: group.length > stored.length,
        onsetGapsMs: gapsMs,
        totalOverlapSec: sec(group.reduce((sum, item) => sum + item.duration, 0)),
        originalSpanSec: sec(last.start - first.start),
        sharedConcurrentPitchClassExcluded: true,
      },
      { categories: ['repeated-short-tension', 'tension'] },
    )
  }

  const longGroupsMap = new Map()
  for (const event of inRange) {
    if (event.isDrum || event.duration < T.longNoteMinSec - EPS) continue
    const key = `${event.trackIndex}|${event.entryIndex}|${event.baseStart}|${event.duration}`
    if (!longGroupsMap.has(key)) longGroupsMap.set(key, [])
    longGroupsMap.get(key).push(event)
  }
  const harmonyCache = new Map()
  const chordEventsByTrack = collectChordEvents(events)
  let longNoteCrossingGroups = 0
  let longNotesCrossing = 0
  let harmonyChangesCrossed = 0
  const longGroups = [...longGroupsMap.values()].sort((a, b) => a[0].start - b[0].start || a[0].trackIndex - b[0].trackIndex || a[0].midi - b[0].midi)
  for (const group of longGroups) {
    const trackIndex = group[0].trackIndex
    if (!harmonyCache.has(trackIndex)) harmonyCache.set(trackIndex, buildHarmonyChanges(events, trackIndex, bounds, names, chordEventsByTrack))
    const harmony = harmonyCache.get(trackIndex)
    const crossed = harmony.changes.filter((change) => group.some((note) => note.start < change.timeSec - EPS && note.end > change.timeSec + EPS))
    if (crossed.length === 0) continue
    const heldNotes = group.filter((note) => crossed.some((change) => note.start < change.timeSec - EPS && note.end > change.timeSec + EPS))
    const providerIndexes = new Set()
    for (const change of crossed) {
      for (const provider of [...change.beforeProviders, ...change.afterProviders]) providerIndexes.add(provider)
    }
    providerIndexes.delete(trackIndex)
    const issueTracks = [group[0].trackName, ...[...providerIndexes].sort((a, b) => a - b).map((index) => names[index])]
    const issueStart = Math.max(bounds.startSec, Math.min(...heldNotes.map((note) => note.start)))
    const issueEnd = Math.min(bounds.endSec, Math.max(...heldNotes.map((note) => note.end)))
    longNoteCrossingGroups += 1
    longNotesCrossing += heldNotes.length
    harmonyChangesCrossed += crossed.length
    emit(
      'long-note-harmony-change',
      issueStart,
      issueEnd,
      issueTracks,
      heldNotes.map((note) => describeEvent(note, 'held-note')),
      {
        pattern: 'held-through-harmony-change',
        heldDurationSec: sec(heldNotes[0].end - heldNotes[0].start),
        crossedChangeCount: crossed.length,
        changes: crossed.slice(0, 12).map((change) => ({
          timeSec: sec(change.timeSec),
          beforePitchClasses: change.beforePcs.map(pitchClassName),
          afterPitchClasses: change.afterPcs.map(pitchClassName),
          addedPitchClasses: change.addedPcs.map(pitchClassName),
          removedPitchClasses: change.removedPcs.map(pitchClassName),
          beforeTracks: change.beforeProviders.map((index) => names[index]),
          afterTracks: change.afterProviders.map((index) => names[index]),
        })),
        changesTruncated: crossed.length > 12,
        harmonyBasis: harmony.method === 'polyphonic-chord-onsets'
          ? {
            method: harmony.method,
            chordCarriers: harmony.chordCarriers,
            ignoresSubsetRearticulation: true,
            excludesOwnTrack: true,
            drumsExcluded: true,
          }
          : {
            method: harmony.method,
            minSustainedHarmonyNoteSec: T.harmonyNoteMinSec,
            minStableRegionSec: T.harmonyRegionMinSec,
            excludesOwnTrack: true,
            drumsExcluded: true,
          },
      },
      { categories: ['long-note-harmony-change', 'harmony'] },
    )
  }

  const onsetMaps = new Map()
  for (const event of inRange) {
    if (event.start < bounds.startSec - EPS || event.start >= bounds.endSec - EPS) continue
    if (!onsetMaps.has(event.trackIndex)) onsetMaps.set(event.trackIndex, new Map())
    const marker = Math.round(event.baseStart * 1e6)
    const trackMap = onsetMaps.get(event.trackIndex)
    if (!trackMap.has(marker)) trackMap.set(marker, {
      trackIndex: event.trackIndex,
      trackName: event.trackName,
      isDrum: event.isDrum,
      time: event.baseStart,
      events: [],
    })
    trackMap.get(marker).events.push(event)
  }
  const onsetGroupsByTrack = new Map()
  for (const [trackIndex, map] of onsetMaps) {
    onsetGroupsByTrack.set(trackIndex, [...map.values()].sort((a, b) => a.time - b.time || a.trackIndex - b.trackIndex))
  }
  const allOnsetGroups = [...onsetGroupsByTrack.values()].flat().sort((a, b) => a.time - b.time || a.trackIndex - b.trackIndex)
  const tracksWithOnsets = [...onsetGroupsByTrack.keys()].sort((a, b) => a - b)
  let onsetDeviations = 0
  let ambiguousSyncopationOnsets = 0
  const deviations = []

  if (tracksWithOnsets.length >= 3) {
    for (const candidate of allOnsetGroups) {
      const nearby = allOnsetGroups.filter((group) => group.trackIndex !== candidate.trackIndex && Math.abs(group.time - candidate.time) <= T.onsetMaxDeviationSec + EPS)
      if (nearby.length < 2) continue
      const clusters = []
      for (const group of nearby) {
        const current = clusters[clusters.length - 1]
        if (!current || group.time - current.leader > T.onsetTightSec + EPS) {
          clusters.push({ leader: group.time, groups: [group], tracks: new Set([group.trackIndex]) })
        } else {
          current.groups.push(group)
          current.tracks.add(group.trackIndex)
        }
      }
      const strong = clusters.filter((cluster) => cluster.tracks.size >= 2).map((cluster) => {
        const sortedTimes = cluster.groups.map((group) => group.time).sort((a, b) => a - b)
        const mid = Math.floor(sortedTimes.length / 2)
        const median = sortedTimes.length % 2 ? sortedTimes[mid] : (sortedTimes[mid - 1] + sortedTimes[mid]) / 2
        return { ...cluster, median, spread: sortedTimes[sortedTimes.length - 1] - sortedTimes[0] }
      })
      if (strong.length === 0) continue
      strong.sort((a, b) => Math.abs(a.median - candidate.time) - Math.abs(b.median - candidate.time))
      const nearest = strong[0]
      const delta = candidate.time - nearest.median
      const distance = Math.abs(delta)
      if (distance < T.onsetMinDeviationSec - EPS) continue
      if (distance > T.onsetMaxDeviationSec + EPS) continue
      const ownNearReference = onsetGroupsByTrack.get(candidate.trackIndex).some((group) => group !== candidate && Math.abs(group.time - nearest.median) <= T.onsetMinDeviationSec + EPS)
      if (ownNearReference) continue
      const nearestOtherSide = strong.find((cluster) => Math.sign(cluster.median - candidate.time) === Math.sign(delta))
      if (nearestOtherSide && Math.abs(Math.abs(nearestOtherSide.median - candidate.time) - distance) <= T.onsetAmbiguitySec + EPS) {
        ambiguousSyncopationOnsets += 1
        continue
      }
      const supportByTrack = new Map()
      for (const group of nearest.groups) {
        const existing = supportByTrack.get(group.trackIndex)
        if (!existing || Math.abs(group.time - nearest.median) < Math.abs(existing.time - nearest.median)) supportByTrack.set(group.trackIndex, group)
      }
      const support = [...supportByTrack.values()].sort((a, b) => a.time - b.time || a.trackIndex - b.trackIndex)
      deviations.push({ candidate, reference: nearest.median, delta, support, spread: nearest.spread, method: 'ensemble-onsets' })
    }
  } else if (tracksWithOnsets.length === 2) {
    const duetPairs = new Map()
    for (const candidateIndex of tracksWithOnsets) {
      const otherIndex = tracksWithOnsets.find((index) => index !== candidateIndex)
      const candidateGroups = onsetGroupsByTrack.get(candidateIndex)
      const otherGroups = onsetGroupsByTrack.get(otherIndex)
      const matches = []
      for (const candidate of candidateGroups) {
        let best = otherGroups[0]
        for (const other of otherGroups) {
          if (Math.abs(other.time - candidate.time) < Math.abs(best.time - candidate.time)) best = other
        }
        matches.push({ candidate, other: best, delta: candidate.time - best.time })
      }
      const tight = matches.filter((item) => Math.abs(item.delta) <= T.onsetTightSec + EPS)
      const near = matches.filter((item) => Math.abs(item.delta) >= T.onsetMinDeviationSec - EPS && Math.abs(item.delta) <= T.onsetMaxDeviationSec + EPS)
      if (tight.length < 2 || near.length >= tight.length) continue
      for (const item of near) {
        const ownNearReference = candidateGroups.some((group) => group !== item.candidate && Math.abs(group.time - item.other.time) <= T.onsetMinDeviationSec + EPS)
        if (ownNearReference) continue
        const earlier = item.delta > 0 ? item.other : item.candidate
        const later = item.delta > 0 ? item.candidate : item.other
        const key = `${earlier.trackIndex}:${round(earlier.time, 6)}|${later.trackIndex}:${round(later.time, 6)}`
        const existing = duetPairs.get(key)
        if (existing) {
          existing.alignedAnchors = Math.max(existing.alignedAnchors, tight.length)
        } else {
          duetPairs.set(key, { duet: true, earlier, later, separation: later.time - earlier.time, alignedAnchors: tight.length })
        }
      }
    }
    deviations.push(...duetPairs.values())
  }
  deviations.sort((a, b) => (
    (a.duet ? a.earlier.time : a.candidate.time) - (b.duet ? b.earlier.time : b.candidate.time)
    || (a.duet ? a.earlier.trackIndex : a.candidate.trackIndex) - (b.duet ? b.earlier.trackIndex : b.candidate.trackIndex)
  ))
  for (const item of deviations) {
    if (item.duet) {
      onsetDeviations += 1
      const notes = [
        ...item.earlier.events.map((event) => describeEvent(event, 'earlier-onset')),
        ...item.later.events.map((event) => describeEvent(event, 'later-onset')),
      ]
      emit(
        'onset-deviation',
        item.earlier.time,
        item.later.time,
        [item.earlier.trackName, item.later.trackName],
        notes,
        {
          pattern: 'two-track-onset-separation',
          method: 'paired-track-anchors',
          onsetSec: sec(item.later.time),
          referenceSec: sec(item.earlier.time),
          deviationSec: round(item.separation, 4),
          deviationMs: Math.round(item.separation * 1000),
          direction: 'relative-later',
          absoluteCulprit: 'indeterminate-from-two-tracks-alone',
          earlierSec: sec(item.earlier.time),
          laterSec: sec(item.later.time),
          earlierTrack: item.earlier.trackName,
          laterTrack: item.later.trackName,
          alignedAnchors: item.alignedAnchors,
          drumsParticipateAsRhythmOnly: true,
        },
        { categories: ['onset-deviation', 'rhythm'] },
      )
      continue
    }
    onsetDeviations += 1
    const notes = item.candidate.events.map((event) => describeEvent(event, 'deviating-onset'))
    for (const support of item.support) {
      const representative = support.events[0]
      notes.push(describeEvent(representative, 'reference-onset'))
    }
    emit(
      'onset-deviation',
      Math.min(item.candidate.time, item.reference),
      Math.max(item.candidate.time, item.reference),
      [item.candidate.trackName, ...item.support.map((group) => group.trackName)],
      notes,
      {
        pattern: 'isolated-onset-offset',
        method: item.method,
        onsetSec: sec(item.candidate.time),
        referenceSec: sec(item.reference),
        deviationSec: round(item.delta, 4),
        deviationMs: Math.round(item.delta * 1000),
        direction: item.delta > 0 ? 'late' : 'early',
        supportingTracks: item.support.map((group) => group.trackName),
        referenceSpreadMs: Math.round(item.spread * 1000),
        drumsParticipateAsRhythmOnly: true,
      },
      { categories: ['onset-deviation', 'rhythm'] },
    )
  }

  allIssues.sort((a, b) => (
    a.startSec - b.startSec
    || a.endSec - b.endSec
    || ISSUE_KINDS.indexOf(a.kind) - ISSUE_KINDS.indexOf(b.kind)
    || ((a.tracks.join('\u0000') < b.tracks.join('\u0000')) ? -1 : (a.tracks.join('\u0000') > b.tracks.join('\u0000') ? 1 : 0))
  ))
  const totalIssues = allIssues.length
  const issues = allIssues.slice(0, limit)
  const byKind = {}
  for (const kind of ISSUE_KINDS) if (kindCounts[kind]) byKind[kind] = kindCounts[kind]

  const limits = [
    '这是纯谱面计算：只读取给定音符的起止、音高、轨道角色与筛选区间，不读取音频、实际发声、音色、力度或听感，也不判断调性和创作对错。',
    `半音只计实际音高相差恰好 1 个半音的不同轨重叠；持续至少 ${Math.round(T.semitoneMinSec * 1000)} 毫秒才单列，较短的不单独报。三全音只在持续至少 ${Math.round(T.sustainedMinSec * 1000)} 毫秒且另一轨没有同时奏出对应音级（非共同和弦音）时列为 sustained-tension。`,
    `短反复张力只取实际半音或三全音，单次重叠 ${Math.round(T.shortTensionMinSec * 1000)}–${Math.round(T.shortTensionMaxSec * 1000)} 毫秒，同一对轨、同一对音级在 ${T.repeatSeriesSpanSec} 秒跨度内反复至少 ${T.repeatMinOccurrences} 次，且另一方未同时奏出该音级；孤立经过音与共同和弦音不报。所有张力都是可核实线索，不等于错误，须结合配器、和声与实听复核。`,
    `长音指源时值至少 ${T.longNoteMinSec} 秒的非鼓事件。和声变化优先由其他轨同时起奏的多音和弦集合推断：重复同集合或仅奏当前和弦的子集不算变化。无多音和弦轨时，退用时值至少 ${T.harmonyNoteMinSec} 秒的音级集合及至少 ${Math.round(T.harmonyRegionMinSec * 1000)} 毫秒稳定区。不推断和弦名称、根音或调性；鼓轨不参与任何音高、和声计算。`,
    `节奏只找孤立起点偏移：相对其他至少两轨共同起音偏 ${Math.round(T.onsetMinDeviationSec * 1000)}–${Math.round(T.onsetMaxDeviationSec * 1000)} 毫秒；落在两条共同起音之间的歧义切分不报，整轨统一偏移或自由速度不报。仅双轨时，须已有至少两处对齐锚点且例外次数少于锚点数，只报一次相对分离、不指定哪一轨先动。鼓只按起点参与此项。`,
    `区间会裁剪和声与张力比较到 [startSec,endSec)，但起音只取实际落在区间内的音；不把裁剪边界当成新起音，也不据此判断区间外的实际发声。结果默认最多 ${MAX_ISSUES} 条（可传较小 maxIssues）；超过时 summary 保留总数并标 truncated。`,
  ]

  const omittedIssues = Math.max(0, totalIssues - issues.length)
  const invalidDetails = invalidRecords.slice(0, MAX_INVALID_DETAILS).map((record) => ({
    track: record.track,
    trackIndex: record.trackIndex,
    entryIndex: record.entryIndex,
    reason: record.code,
    ...(record.detail ? { detail: record.detail } : {}),
    ...(record.atSec !== undefined ? { atSec: sec(record.atSec) } : {}),
    ...(record.pitchIndex !== undefined ? { pitchIndex: record.pitchIndex } : {}),
  }))
  if (invalidRecords.length > invalidDetails.length) {
    gaps.push({ code: 'invalid-details-truncated', omitted: invalidRecords.length - invalidDetails.length })
  }

  return {
    schema: SCORE_COORD_SCHEMA,
    summary: {
      durationSec: sec(bounds.endSec - bounds.startSec),
      tracks: selectedIndexes.length,
      rawEntries,
      coveredEntries,
      events: events.length,
      inRangeEvents: inRange.length,
      melodicEventsInRange: inRangeMelodic,
      drumEventsInRange: inRangeDrums,
      invalidEntries,
      issueCount: totalIssues,
      returnedIssues: issues.length,
      omittedIssues,
      truncated: omittedIssues > 0,
      byKind,
      semitoneOverlaps: {
        actualPairs: actualSemitonePairs,
        reportedPairs: reportedSemitonePairs,
        sustainedPairs: sustainedSemitonePairs,
        shortPairs: shortSemitonePairs,
      },
      sustainedTensions: sustainedSemitonePairs + sustainedTritonePairs,
      sustainedTritonePairs,
      sharedTritonePairsExcluded,
      repeatedShortSeries,
      repeatedShortOccurrences,
      longNoteCrossingGroups,
      longNotesCrossing,
      harmonyChangesCrossed,
      onsetDeviations,
      ambiguousSyncopationOnsets,
      onsetGroups: allOnsetGroups.length,
    },
    issues,
    coverage: {
      range: { startSec: sec(bounds.startSec), endSec: sec(bounds.endSec), explicitEnd: bounds.explicitEnd },
      selection: {
        mode: filter.active ? 'scoreTracks' : 'all',
        requested: [...filter.requested],
        matched: selectedIndexes.map((index) => names[index]),
        unmatched,
      },
      counts: {
        rawTracks: score.tracks.length,
        selectedTracks: selectedIndexes.length,
        rawEntries,
        coveredEntries,
        invalidEntries,
        events: events.length,
        inRangeEvents: inRange.length,
        outsideRangeEvents: events.length - inRange.length,
        melodicEventsInRange: inRangeMelodic,
        drumEventsInRange: inRangeDrums,
      },
      tracks: trackCoverage,
      invalidEvents: invalidDetails,
      invalidEventsTruncated: invalidRecords.length > invalidDetails.length,
      gaps,
      result: { maxIssues: limit, returnedIssues: issues.length, omittedIssues },
    },
    limits,
  }
}
