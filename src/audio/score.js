/**
 * Score parsing: turns a compact JSON score (seconds-based, video-timeline
 * friendly) into sample-accurate MIDI events for the SoundFont renderer.
 */

import { builtInCatalog } from './vst3-catalog.js'

const NOTE_BASE = { c: 0, d: 2, e: 4, f: 5, g: 7, a: 9, b: 11 }
const ACCIDENTAL = { '#': 1, s: 1, '♯': 1, b: -1, '♭': -1 }

/** General MIDI programs that map well onto the instrument families used for
 *  animation scoring. Chinese instruments point at their closest GM timbre;
 *  a custom SoundFont may expose better patches under a different program. */
export const INSTRUMENTS = {
  piano: 0, 'grand-piano': 0, 'bright-piano': 1, epiano: 4, 'electric-piano': 4,
  harpsichord: 6, celesta: 8, glockenspiel: 9, musicbox: 10, 'music-box': 10,
  vibraphone: 11, marimba: 12, xylophone: 13, 'tubular-bells': 14, dulcimer: 15,
  organ: 16, accordion: 21, harmonica: 22, 'nylon-guitar': 24, guitar: 25,
  'steel-guitar': 25, 'jazz-guitar': 26, 'clean-guitar': 27, 'muted-guitar': 28,
  overdrive: 29, distortion: 30, 'bass': 33, 'finger-bass': 33, 'pick-bass': 34,
  'fretless-bass': 35, 'slap-bass': 36,
  violin: 40, viola: 41, cello: 42, contrabass: 43, 'tremolo-strings': 44,
  pizzicato: 45, harp: 46, timpani: 47, strings: 48, 'slow-strings': 49,
  'synth-strings': 50, choir: 52, 'voice-ooh': 53, 'synth-voice': 54,
  trumpet: 56, trombone: 57, tuba: 58, 'muted-trumpet': 59, horn: 60,
  'brass-section': 61, 'synth-brass': 62, sax: 65, 'soprano-sax': 64,
  'tenor-sax': 66, oboe: 68, englishhorn: 69, bassoon: 70, clarinet: 71,
  piccolo: 72, flute: 73, recorder: 74, 'pan-flute': 75, 'bottle-blow': 76,
  shakuhachi: 77, whistle: 78, ocarina: 79,
  'square-lead': 80, 'saw-lead': 81, 'calliope-lead': 82, 'charang': 84,
  'voice-lead': 85, 'fifth-lead': 86, 'bass-lead': 87,
  'new-age-pad': 88, 'warm-pad': 89, 'polysynth-pad': 90, 'choir-pad': 91,
  'bowed-pad': 92, 'metal-pad': 93, 'halo-pad': 94, 'sweep-pad': 95,
  'rain-fx': 96, soundtrack: 97, crystal: 98, atmosphere: 99, brightness: 100,
  'goblins': 101, echoes: 102, 'sci-fi': 103, sitar: 104, banjo: 105,
  shamisen: 106, koto: 107, kalimba: 108, bagpipes: 109, fiddle: 110,
  shenai: 111, 'tinkle-bell': 112, agogo: 113, 'steel-drums': 114,
  woodblock: 115, taiko: 116, 'melodic-tom': 117, 'synth-drum': 118,
  'reverse-cymbal': 119, 'guitar-fret': 120, 'breath-noise': 121,
  seashore: 122, birds: 123, telephone: 124, helicopter: 125,
  applause: 126, gunshot: 127,
  // Chinese instruments: closest GM timbre, documented here so the model does
  // not have to guess program numbers.
  guzheng: 107, guqin: 107, pipa: 105, yangqin: 15, erhu: 110,
  dizi: 73, xiao: 77, sheng: 22, suona: 111, bianzhong: 112, 'chinese-drums': 116,
  drums: 0, kit: 0,
}

export const DRUM_MAP = {
  kick: 36, 'kick-soft': 35, snare: 38, 'snare-rim': 37, 'clap': 39,
  'hat-closed': 42, 'hat-pedal': 44, 'hat-open': 46, crash: 49, ride: 51,
  'tom-low': 41, 'tom-mid': 45, 'tom-high': 48, 'tom-floor': 43,
  cowbell: 56, tambourine: 54, shaker: 70, 'taiko': 41, 'low-drum': 36,
  gong: 52, 'chinese-cymbal': 52, 'ride-bell': 53, 'triangle': 81,
}

const AUTOMATION = {
  volume: 7, pan: 10, expression: 11, modulation: 1, breath: 2,
  sustain: 64, 'reverb-send': 91, 'chorus-send': 93, brightness: 74,
  cutoff: 74, resonance: 71, vibrato: 1,
}

const DEFAULT_VELOCITY = 88

/**
 * Tool-level strum gestures. A strum is a chord whose notes start in quick
 * succession, the way a hand crosses the strings — a physical gesture, not a
 * plugin articulation, so any instrument can play it. `strum-down` runs from the
 * lowest pitch to the highest, `strum-up` the other way.
 */
export const STRUM_ARTS = new Set(['strum-down', 'strum-up'])
const STRUM_SPREAD_SEC = 0.018
const BLOCK = 128
const EVENT_PRIORITY = { bank: 0, program: 1, cc: 2, off: 3, on: 4 }

export class ScoreError extends Error {
  constructor(issues) {
    super(Array.isArray(issues) ? issues.join('\n') : String(issues))
    this.name = 'ScoreError'
    this.issues = Array.isArray(issues) ? issues : [String(issues)]
  }
}

export function parsePitch(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`invalid pitch: ${value}`)
    const rounded = Math.round(value)
    if (rounded < 0 || rounded > 127) throw new Error(`pitch out of MIDI range: ${value}`)
    return rounded
  }
  if (typeof value === 'string') {
    const match = /^([a-gA-G])([#bs♯♭]?)(-?\d+)$/.exec(value.trim())
    if (!match) throw new Error(`invalid pitch name "${value}" (use MIDI numbers or names like D3, F#4, Bb2)`)
    const semitone = NOTE_BASE[match[1].toLowerCase()] + (ACCIDENTAL[match[2]] ?? 0)
    const midi = (Number(match[3]) + 1) * 12 + semitone
    if (midi < 0 || midi > 127) throw new Error(`pitch out of MIDI range: ${value}`)
    return midi
  }
  throw new Error(`invalid pitch: ${String(value)}`)
}

/**
 * Instrument names close to `key`, so a typo can be fixed without a detour.
 *
 * "see the skill" is a round trip: the Agent leaves, reads a long list, comes
 * back, and may still not find the name it wanted (`shaker` is not in the table;
 * the nearest thing is `agogo`). Naming a few candidates in the error ends the
 * round trip. This deliberately does not correct anything: guessing wrong is
 * worse than being told what exists.
 */
export function suggestInstruments(key, limit = 4) {
  const wanted = String(key ?? '').toLowerCase()
  if (!wanted) return []
  const distance = (a, b) => {
    const rows = a.length + 1
    const cols = b.length + 1
    let previous = Array.from({ length: cols }, (_, index) => index)
    for (let i = 1; i < rows; i++) {
      const current = [i]
      for (let j = 1; j < cols; j++) {
        current[j] = Math.min(
          previous[j] + 1,
          current[j - 1] + 1,
          previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
        )
      }
      previous = current
    }
    return previous[cols - 1]
  }
  const longestShared = (a, b) => {
    let best = 0
    const row = new Array(b.length + 1).fill(0)
    for (let i = 1; i <= a.length; i++) {
      let diagonal = 0
      for (let j = 1; j <= b.length; j++) {
        const previous = row[j]
        row[j] = a[i - 1] === b[j - 1] ? diagonal + 1 : 0
        if (row[j] > best) best = row[j]
        diagonal = previous
      }
    }
    return best
  }
  const scored = Object.keys(INSTRUMENTS).map((name) => ({
    name,
    edits: distance(wanted, name),
    shared: longestShared(wanted, name),
  }))
  // Two characters shared in a row is a real neighbour (`shaker` → `shakuhachi`),
  // one is a coincidence (`zzzz` and `jazz-guitar`), and three edits covers a
  // typo. Nothing passes for a name with no neighbours, and the message says so.
  const close = scored.filter((entry) => entry.shared >= 3 || entry.edits <= 2)
  close.sort((a, b) => (b.shared - a.shared) || (a.edits - b.edits) || a.name.localeCompare(b.name))
  return close.slice(0, limit).map((entry) => entry.name)
}

export function resolveInstrument(spec) {
  if (spec === undefined || spec === null || spec === '') return { program: 0, bank: 0, label: 'piano' }
  if (typeof spec === 'number') {
    if (!Number.isInteger(spec) || spec < 0 || spec > 127) throw new Error(`invalid program number: ${spec}`)
    return { program: spec, bank: 0, label: `program ${spec}` }
  }
  if (typeof spec === 'string') {
    const key = spec.trim().toLowerCase().replace(/[\s_]+/g, '-')
    if (key in INSTRUMENTS) return { program: INSTRUMENTS[key], bank: 0, label: key }
    const asNumber = Number(key)
    if (Number.isInteger(asNumber) && asNumber >= 0 && asNumber <= 127) return { program: asNumber, bank: 0, label: `program ${asNumber}` }
    const nearby = suggestInstruments(key)
    throw new Error(
      `unknown instrument "${spec}"; ${nearby.length > 0 ? `closest names: ${nearby.join(', ')}. ` : 'there is nothing close to that name. '}`
      + 'Use anyaudio_sources action "instruments" for GM aliases, or pass a GM program number.',
    )
  }
  if (typeof spec === 'object') {
    const base = resolveInstrument(spec.program ?? spec.presetName ?? 0)
    return { program: base.program, bank: Number.isFinite(spec.bank) ? spec.bank : 0, label: spec.name ?? base.label }
  }
  throw new Error(`invalid instrument: ${String(spec)}`)
}

function mulberry32(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function number(value, what) {
  const parsed = typeof value === 'string' ? Number(value) : value
  if (!Number.isFinite(parsed)) throw new Error(`${what} must be a number, got ${JSON.stringify(value)}`)
  return parsed
}

function collectNotes(track, warn, drums = false) {
  const notes = []
  if (!Array.isArray(track.notes)) throw new Error(`track "${track.name}" needs a notes array`)
  const parseOne = (value) => {
    if (drums && typeof value === 'string') {
      const key = value.trim().toLowerCase().replace(/[\s_]+/g, '-')
      if (key in DRUM_MAP) return DRUM_MAP[key]
    }
    return parsePitch(value)
  }
  track.notes.forEach((entry, index) => {
    let start, duration, pitch, velocity, art, expr
    if (Array.isArray(entry)) {
      ;[start, duration, pitch, velocity, art] = entry
    } else if (entry && typeof entry === 'object') {
      start = entry.t ?? entry.start ?? entry.time
      duration = entry.d ?? entry.dur ?? entry.duration
      pitch = entry.p ?? entry.pitch ?? entry.n ?? entry.note
      velocity = entry.v ?? entry.velocity
      art = entry.art ?? entry.articulation
      expr = entry.expr ?? entry.expression
    } else {
      throw new Error(`track "${track.name}" note #${index} must be an array or object`)
    }
    start = number(start, `note #${index} start`)
    duration = number(duration, `note #${index} duration`)
    if (start < 0) throw new Error(`track "${track.name}" note #${index} starts before 0`)
    if (duration <= 0) throw new Error(`track "${track.name}" note #${index} duration must be > 0`)
    if (art !== undefined && art !== null && art !== '') {
      if (typeof art !== 'string') throw new Error(`track "${track.name}" note #${index} art must be a string`)
      art = art.trim() || undefined
    } else {
      art = undefined
    }
    // The CC11 arrival value for this track: the curve reaches `expr` when the
    // note ends and holds it until the next mark. One number and no time, so the
    // Agent writes the phrasing instead of counting seconds.
    if (expr !== undefined && expr !== null && expr !== '') {
      const value = number(expr, `note #${index} expr`)
      if (value < 0 || value > 127) warn(`track "${track.name}" note #${index} expr clamped to 0..127`)
      expr = Math.max(0, Math.min(127, value))
    } else {
      expr = undefined
    }
    const pitches = Array.isArray(pitch) ? pitch : [pitch]
    if (!pitches.length) throw new Error(`track "${track.name}" note #${index} has no pitch`)
    const strum = art !== undefined && STRUM_ARTS.has(art)
    if (strum && pitches.length < 2) {
      throw new Error(`track "${track.name}" note #${index}: art "${art}" needs a chord (an array of pitches)`)
    }
    const ordered = strum
      ? [...pitches].sort((a, b) => parseOne(a) - parseOne(b))
      : pitches
    if (strum && art === 'strum-up') ordered.reverse()
    const vel = velocity === undefined ? DEFAULT_VELOCITY : Math.round(number(velocity, `note #${index} velocity`))
    if (vel < 1 || vel > 127) warn(`track "${track.name}" note #${index} velocity clamped to 1..127`)
    for (const [position, p] of ordered.entries()) {
      notes.push({
        start: start + (strum ? position * STRUM_SPREAD_SEC : 0),
        duration,
        midi: parseOne(p),
        velocity: Math.max(1, Math.min(127, vel)),
        ...(art ? { art } : {}),
        ...(expr !== undefined ? { expr } : {}),
      })
    }
  })
  return notes
}

function applyHumanize(notes, humanize, seed) {
  if (!humanize) return notes
  const timing = Math.max(0, Number(humanize.timingMs ?? 0)) / 1000
  const velocitySpread = Math.max(0, Number(humanize.velocity ?? 0))
  if (!timing && !velocitySpread) return notes
  const random = mulberry32(seed)
  return notes.map((note) => {
    const shift = timing ? (random() * 2 - 1) * timing : 0
    const velocityJitter = velocitySpread ? Math.round((random() * 2 - 1) * velocitySpread) : 0
    return {
      ...note,
      start: Math.max(0, note.start + shift),
      velocity: Math.max(1, Math.min(127, note.velocity + velocityJitter)),
    }
  })
}

/**
 * Turn `{ t, value }` points into evenly sampled CC events: a straight line
 * between two points, one event every 50 ms. Both the automation points and the
 * note-anchored `expr` marks end up here, so the two routes cannot drift apart.
 */
function sampleCurve(points, controller) {
  const events = []
  const step = 1 / 20
  for (let i = 0; i < points.length; i++) {
    const current = points[i]
    events.push({ t: current.t, type: 'cc', controller, value: Math.round(current.value) })
    const next = points[i + 1]
    if (!next) continue
    const span = next.t - current.t
    if (span <= step) continue
    for (let t = current.t + step; t < next.t - 1e-6; t += step) {
      const ratio = (t - current.t) / span
      events.push({ t, type: 'cc', controller, value: Math.round(current.value + (next.value - current.value) * ratio) })
    }
  }
  return events
}

function automationEvents(automation, warn) {
  const trackName = automation.track ?? automation.name
  if (!trackName) throw new Error('automation entry needs a track name')
  const controller = automation.controller ?? automation.cc
  const cc = typeof controller === 'number' ? controller : AUTOMATION[String(controller ?? 'expression').toLowerCase()]
  if (cc === undefined) throw new Error(`unknown automation controller "${controller}"`)
  const points = automation.points
  if (!Array.isArray(points) || points.length === 0) throw new Error(`automation for "${trackName}" needs points`)
  const clamped = []
  const parsed = points.map((point, index) => {
    const [t, raw] = Array.isArray(point) ? point : [point.t, point.v ?? point.value]
    const value = number(raw, `automation point #${index} value`)
    if (value < 0 || value > 127) {
      clamped.push({ index, value, to: Math.max(0, Math.min(127, value)) })
    }
    return { t: Math.max(0, number(t, `automation point #${index} time`)), value: Math.max(0, Math.min(127, value)) }
  })
  // A CC value is 0..127. Writing dB here (-26, -20) is the mistake that is
  // easiest to make — gainDb on the same track takes dB, so the two look alike —
  // and the clamp then turns every negative into 0, which is silence. One real
  // session shipped a warm pad that was digit-for-digit zero for 64 seconds
  // because of this, and the only warning said it sat "102.6 dB below the
  // loudest track", pointing at gainDb instead of at these points.
  if (clamped.length > 0) {
    const worst = clamped[0]
    warn(
      `automation for "${trackName}": ${clamped.length} point(s) fall outside 0..127 and were clamped — point #${worst.index} is ${worst.value}, clamped to ${worst.to}`
      + `${clamped.some((entry) => entry.to === 0) ? ', and 0 silences the controller for its whole span' : ''}.`
      + ' CC values are 0..127, not dB: use 127 for the loudest, 0 for silence, and roughly 100 for a -12 dB part.',
    )
  }
  parsed.sort((a, b) => a.t - b.t)
  return { trackName, events: sampleCurve(parsed, cc) }
}

/**
 * CC11 curve built from the notes' `expr` marks.
 *
 * Each mark is an arrival value at that note's end; the value holds until the
 * next mark. A track with no marks emits nothing at all, which is what keeps a
 * score without phrasing identical to what it rendered before `expr` existed.
 * Two marks on the same instant take the weaker one, so two parts landing
 * together can never add up into a crescendo nobody asked for.
 */
function expressionEvents(notes) {
  const marks = new Map()
  for (const note of notes) {
    if (note.expr === undefined) continue
    const t = note.start + note.duration
    const previous = marks.get(t)
    if (previous === undefined || note.expr < previous) marks.set(t, note.expr)
  }
  if (marks.size === 0) return []
  const points = [{ t: 0, value: 127 }, ...[...marks].map(([t, value]) => ({ t, value }))]
  points.sort((a, b) => a.t - b.t)
  return sampleCurve(points, 11)
}

/**
 * CC7 for a relative gain. spessasynth's concave volume curve gives an
 * attenuation of 40*log10(cc/127) dB, so a plain dB conversion needs /40.
 */
function cc7For(gainDb) {
  return Math.max(1, Math.min(127, Math.round(127 * Math.pow(10, gainDb / 40))))
}

/**
 * Reject notes a VST3 instrument cannot sound, and articulation ids it does not
 * have. The sidecar would render an out-of-range note as silence, so catching it
 * here names the track and the source instead of shipping an empty stem.
 */
export function checkVst3Notes(trackName, entry, notes) {
  const { low, high } = entry.range
  const outside = notes.filter((note) => note.midi < low || note.midi > high)
  if (outside.length > 0) {
    const first = outside[0]
    throw new ScoreError(
      `track "${trackName}" uses VST3 source "${entry.id}" (${entry.name}), whose measured range is MIDI ${low}-${high}; `
      + `note at ${first.start.toFixed(2)}s (pitch ${first.midi}) is outside it and would be silent. `
      + 'Move the pitch into range.',
    )
  }
  const artIds = new Set((entry.articulations ?? []).map((item) => item.id))
  for (const note of notes) {
    if (note.art && !STRUM_ARTS.has(note.art) && !artIds.has(note.art)) {
      throw new ScoreError(
        `track "${trackName}" note at ${note.start.toFixed(2)}s: art "${note.art}" is not one of ${entry.id}'s articulations (${[...artIds].join(', ')})`,
      )
    }
  }
}

/**
 * Compile a score object into per-track event lists.
 * Notes use seconds so the musical timeline and the video timeline share one
 * clock; no tempo map is needed.
 */
export function scoreGainCeiling(score) {
  return score.tracks.reduce((max, raw) => {
    const value = Number(raw?.gainDb)
    return Number.isFinite(value) ? Math.max(max, value) : max
  }, Number.isFinite(score.stemCeilingDb) ? Math.max(0,score.stemCeilingDb) : 0)
}

export function compileScore(score, { sampleRate = 48000 } = {}) {
  if (!score || typeof score !== 'object') throw new ScoreError('score must be a JSON object')
  if (!Array.isArray(score.tracks) || score.tracks.length === 0) throw new ScoreError('score.tracks must be a non-empty array')
  if (score.tracks.length > 16) throw new ScoreError('a score can use at most 16 tracks (one MIDI channel each)')
  const warnings = []
  const warn = (message) => {
    if (!warnings.includes(message)) warnings.push(message)
  }

  const usedChannels = new Set()
  // Per-track volume goes out as CC7. spessasynth maps CC7 to initialAttenuation
  // with a 40*log10 curve (not the 20*log10 a plain dB gain would need), so the
  // gain is applied as (gainDb - offset) / 40 with one offset per score: that
  // keeps the authored balance, makes positive gains reachable (the loudest
  // track sits at CC7 127) and keeps the master normalisation in charge of the
  // absolute level. See test/verify.mjs "per-track gainDb matches the request".
  const gainCeiling = scoreGainCeiling(score)
  const tracks = score.tracks.map((raw, index) => {
    const track = raw ?? {}
    const name = String(track.name ?? `track-${index + 1}`)
    const drums = track.drums === true || track.kit === true
    let channel = Number.isInteger(track.channel) ? track.channel : drums && !usedChannels.has(9) ? 9 : undefined
    if (channel === undefined) {
      channel = [...Array(16).keys()].find((candidate) => !usedChannels.has(candidate) && candidate !== 9)
    }
    if (channel === undefined) throw new ScoreError('ran out of free MIDI channels; merge some tracks')
    if (channel < 0 || channel > 15) throw new ScoreError(`track "${name}": channel must be 0..15`)
    if (usedChannels.has(channel)) throw new ScoreError(`track "${name}": channel ${channel} is already used by another track`)
    usedChannels.add(channel)

    const instrument = resolveInstrument(track.instrument ?? track.program ?? (drums ? 'drums' : 'piano'))
    // Whether the score named a timbre at all: a track that names none falls
    // back to piano, and the reply should say so instead of pretending the
    // fallback was a choice.
    const instrumentExplicit = (track.instrument !== undefined && track.instrument !== null && track.instrument !== '')
      || Number.isFinite(track.program)
    const source = typeof track.source === 'string' && track.source.trim() ? track.source.trim() : undefined
    // `preset` is a VST3 timbre: it names one of the presets the source offers.
    // A SoundFont track picks its timbre with `instrument` instead, so a preset
    // without a source has nothing to apply to and is a mistake worth naming.
    const preset = typeof track.preset === 'string' && track.preset.trim() ? track.preset.trim() : undefined
    if (track.preset !== undefined && track.preset !== null && track.preset !== '' && !preset) {
      throw new ScoreError(`track "${name}": preset must be a non-empty string (the timbre name anyaudio_sources lists for that source)`)
    }
    if (preset && !source) {
      throw new ScoreError(
        `track "${name}": preset "${preset}" needs a source — preset only applies to a VST3 source, `
        + 'so write source as well (anyaudio_sources action "list" gives both).',
      )
    }
    // A source that names a built-in VST3 instrument is not a SoundFont id: the
    // renderer sends this track to the sidecar instead of the SF2 synth.
    const vst3 = source ? builtInCatalog().plugins.find((entry) => entry.id === source) ?? null : null
    const gainDb = Number.isFinite(Number(track.gainDb)) ? Number(track.gainDb) : 0
    const pan = Number.isFinite(Number(track.pan)) ? Math.max(-1, Math.min(1, Number(track.pan))) : 0
    const reverb = Number.isFinite(Number(track.reverb)) ? Math.max(0, Math.min(1, Number(track.reverb))) : 0.35
    const chorus = Number.isFinite(Number(track.chorus)) ? Math.max(0, Math.min(1, Number(track.chorus))) : 0

    let notes = collectNotes(track, warn, drums)
    notes = applyHumanize(notes, track.humanize, index * 7919 + (Number(track.humanize?.seed) || 0))
    // A drum track's pitches are GM drum-map keys, not a melodic range, so the
    // measured range does not apply to it. Whether a drum track may name a VST3
    // source at all is settled where the source is resolved.
    if (vst3 && !drums) checkVst3Notes(name, vst3, notes)

    const events = []
    const program = drums ? 0 : instrument.program
    events.push({ t: 0, type: 'bank', channel, bank: instrument.bank })
    events.push({ t: 0, type: 'program', channel, program })
    events.push({ t: 0, type: 'cc', channel, controller: 7, value: cc7For(gainDb - gainCeiling) })
    events.push({ t: 0, type: 'cc', channel, controller: 10, value: Math.round((pan + 1) * 63.5) })
    events.push({ t: 0, type: 'cc', channel, controller: 91, value: Math.round(reverb * 127) })
    if (chorus > 0) events.push({ t: 0, type: 'cc', channel, controller: 93, value: Math.round(chorus * 127) })
    for (const event of expressionEvents(notes)) events.push({ ...event, channel })
    for (const note of notes) {
      events.push({ t: note.start, type: 'on', channel, note: note.midi, velocity: note.velocity })
      events.push({ t: note.start + note.duration, type: 'off', channel, note: note.midi })
    }
    events.sort((a, b) => a.t - b.t || EVENT_PRIORITY[a.type] - EVENT_PRIORITY[b.type])

    const end = notes.reduce((max, note) => Math.max(max, note.start + note.duration), 0)
    return {
      name, channel, program, bank: instrument.bank, instrument: instrument.label, instrumentExplicit, source,
      preset, vst3, drums, gainDb, pan, reverb, chorus, notes, events, endSec: end,
    }
  })

  const byName = new Map(tracks.map((track) => [track.name, track]))
  for (const automation of score.automation ?? []) {
    const { trackName, events } = automationEvents(automation, warn)
    const target = byName.get(trackName)
    // The name is the identifier here, and the mistake in a real session was
    // passing the track's index instead. Naming what is available ends it; a bare
    // "unknown track" leaves the model guessing at the same wrong value.
    if (!target) {
      const available = tracks.map((track, index) => `#${index} "${track.name}"`).join(', ')
      throw new ScoreError(
        `automation references unknown track "${trackName}". This score has: ${available || '(none)'}. `
        + 'automation.track takes the track name, not its index or MIDI channel.',
      )
    }
    // Both routes write the same controller. A track that already carries `expr`
    // marks and then gets an expression automation curve is pressed twice, and
    // which value survives depends on event order — say it rather than ship a
    // curve nobody can predict.
    if (events[0]?.controller === 11 && target.notes.some((note) => note.expr !== undefined)) {
      warn(`track "${trackName}": "expr" marks and an "expression" automation curve both drive CC11 — use one of them, since the last event at each moment wins`)
    }
    for (const event of events) target.events.push({ ...event, channel: target.channel })
    target.events.sort((a, b) => a.t - b.t || EVENT_PRIORITY[a.type] - EVENT_PRIORITY[b.type])
  }

  const endSec = tracks.reduce((max, track) => Math.max(max, track.endSec), 0)
  const declared = Number(score.durationSec)
  const durationSec = Number.isFinite(declared) && declared > 0 ? Math.max(declared, endSec) : endSec

  return {
    sampleRate,
    title: score.title ?? 'untitled',
    tracks,
    endSec,
    durationSec,
    effects: {
      reverb: Number.isFinite(Number(score.effects?.reverb)) ? Number(score.effects.reverb) : 1,
      chorus: Number.isFinite(Number(score.effects?.chorus)) ? Number(score.effects.chorus) : 0,
      delay: Number.isFinite(Number(score.effects?.delay)) ? Number(score.effects.delay) : 0,
    },
    warnings,
  }
}

export { BLOCK }
