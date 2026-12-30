/**
 * Project file shape: defaults, validation and the schemaVersion migration hook.
 *
 * project.json is the single source of truth for arrangement (spec §6.2); the
 * material index is a separate file with its own rules (spec §6.4). Everything
 * here works on plain objects so the store, the routes, the renderer and the
 * agent tools all share one definition.
 */
import { validGrid } from './music-grid.js'
import { ENVELOPE_KINDS, ENVELOPE_RANGES } from './envelopes.js'

export { ENVELOPE_RANGES }

/**
 * What this build writes for a project that carries a field 0.7.4 cannot
 * represent (musicGrid, clip envelopes).
 *
 * 0.7.4 compares this number and nothing else: `migrate` refuses a version newer
 * than its own when opening, `validateProject` refuses anything but 1 when
 * saving. Declaring 2 is therefore the whole refusal mechanism — without it an
 * old build opens the file, ignores what it does not know and drops it on the
 * next save, which is exactly the silent loss this version is meant to prevent.
 */
export const SCHEMA_VERSION = 2

/**
 * The last version a 0.7.4 build understands, and what this build still writes
 * for a project that uses none of the 0.7.5 fields.
 *
 * Stamping every file with 2 would lock 0.7.4 out of arrangements it reads
 * perfectly, so the header follows the content (see `schemaVersionFor`).
 */
export const BASE_SCHEMA_VERSION = 1

/** Hard project limits (spec §5.5). Exceeding them is an error, never a silent clamp. */
export const LIMITS = { durationSec: 15 * 60, tracks: 20 }

export const TRACK_CATEGORIES = ['music', 'tts', 'ambience', 'foley', 'other', 'video-audio']

export const MATERIAL_KINDS = ['music', 'music-stem', 'tts', 'sing', 'sfx', 'ambience', 'video-audio', 'imported', 'library']

/**
 * Effect chains (improvement plan 02, I-07). The shapes live here; the DSP lives
 * in `src/audio/fx.js`, which is shared with the browser preview.
 *
 * `fx` is an array and its order is the processing order, the way a DAW shows a
 * chain. An empty chain is omitted rather than written as `[]`, so a project
 * without effects looks exactly like one written before this field existed.
 */
export const FX_TYPES = ['eq', 'compressor', 'limiter', 'reverb', 'delay', 'duck', 'pitch']
export const MAX_FX_PER_CHAIN = 8
export const MAX_EQ_BANDS = 6

const EQ_BAND_TYPES = ['peaking', 'lowshelf', 'highshelf']
const EQ_RANGE = { freqHz: [20, 20000], gainDb: [-24, 24], q: [0.1, 18] }

/** Bounds per effect field; the validator refuses what it cannot represent. */
const FX_RANGES = {
  compressor: {
    thresholdDb: [-60, 0], ratio: [1, 20], attackSec: [0.001, 1],
    releaseSec: [0.01, 2], kneeDb: [0, 40], makeupDb: [-24, 24],
  },
  limiter: { ceilingDb: [-12, 0], releaseSec: [0.01, 2] },
  reverb: { roomSize: [0, 1], damping: [0, 1], wet: [0, 1], dry: [0, 1], width: [0, 1] },
  delay: { timeSec: [0.01, 2], feedback: [0, 0.95], wet: [0, 1], dry: [0, 1] },
  duck: { targetDb: [-40, 0], thresholdDb: [-60, 0], attackSec: [0.001, 1], releaseSec: [0.01, 2] },
  pitch: { rate: [0.25, 4], pitchSemitones: [-12, 12] },
}

export class ProjectSchemaError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ProjectSchemaError'
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fail(message) {
  throw new ProjectSchemaError(message)
}

function text(value, path, { allowEmpty = false, max = 200 } = {}) {
  if (typeof value !== 'string') fail(`${path} must be a string`)
  const trimmed = value.trim()
  if (!allowEmpty && !trimmed) fail(`${path} must not be empty`)
  if (trimmed.length > max) fail(`${path} is longer than ${max} characters`)
  return trimmed
}

function number(value, path, { min = -Infinity, max = Infinity } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${path} must be a finite number`)
  if (value < min || value > max) fail(`${path} must be between ${min} and ${max}, got ${value}`)
  return value
}

function flag(value, path) {
  if (typeof value !== 'boolean') fail(`${path} must be a boolean`)
  return value
}

function choice(value, path, allowed) {
  if (!allowed.includes(value)) fail(`${path} must be one of ${allowed.join(' | ')}, got ${String(value)}`)
  return value
}

/** A path stored in project.json/index.json must stay inside the project folder. */
export function assertRelativePath(value, path) {
  const raw = text(value, path, { max: 400 })
  if (raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) {
    fail(`${path} must be relative to the project folder, got "${raw}"`)
  }
  const segments = raw.split(/[\\/]+/)
  if (segments.some((segment) => segment === '..')) fail(`${path} must not escape the project folder, got "${raw}"`)
  return raw.replace(/\\/g, '/')
}

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/

function timestamp(value, path) {
  if (typeof value !== 'string' || !ISO.test(value)) fail(`${path} must be an ISO-8601 UTC timestamp`)
  return value
}

export function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * A track is a grouping, not a mixer strip (improvement plan 03, I-41).
 *
 * It carries what makes it useful as a group — a name, a category, an order —
 * and the two things that are genuinely properties of the group rather than of
 * the sound: mute and solo. Volume, pan and the effect chain are not here,
 * because a clip already carries all three and a second copy at track level only
 * creates two places to disagree.
 */
export function defaultTrack(id, name = id) {
  return {
    id,
    name,
    category: 'other',
    muted: false,
    solo: false,
    items: [],
  }
}

export function defaultItem(id, material) {
  return {
    id,
    material,
    startSec: 0,
    inSec: 0,
    outSec: 0,
    gainDb: 0,
    pan: 0,
    fadeInSec: 0,
    fadeOutSec: 0,
    muted: false,
    label: '',
    fx: [],
  }
}export function emptyProject({ id, name, sampleRate = 48000, createdAt = nowIso() } = {}) {
  return {
    // A fresh in-memory project declares the compatible version; every writer
    // restamps it from the content with `schemaVersionFor`.
    schemaVersion: BASE_SCHEMA_VERSION,
    id,
    name,
    sampleRate,
    durationSec: 0,
    normalizeGainDb: 0,
    masterFaderDb: 0,
    // The bus chain: applied after normalizeGainDb + masterFaderDb, never before
    // (see render.js — a limiter that ran first would be undone by the fader).
    masterFx: [],
    createdAt,
    modifiedAt: createdAt,
    history: [{ at: createdAt, by: 'agent', note: 'created' }],
    video: null,
    tracks: [],
  }
}

/** True when either envelope channel holds at least one point. */
export function hasEnvelopePoints(envelopes) {
  if (!isPlainObject(envelopes)) return false
  return ENVELOPE_KINDS.some((kind) => Array.isArray(envelopes[kind]) && envelopes[kind].length > 0)
}

/**
 * The schemaVersion a project has to declare, decided by what it holds.
 *
 * This is the compatibility contract in both directions, and it is the reason
 * the header is derived rather than carried: a project with a 0.7.5-only field
 * must say 2 so an older build refuses it instead of opening it and losing that
 * field on the next save, while one without must stay 1 so the same build keeps
 * opening it. Deriving it also means the block lifts as soon as the content
 * does: remove the last envelope or the grid and the next save is v1 again,
 * which is what keeps a version bump from becoming a one-way door.
 */
export function schemaVersionFor(project) {
  if (!isPlainObject(project)) return BASE_SCHEMA_VERSION
  if (isPlainObject(project.musicGrid)) return SCHEMA_VERSION
  for (const track of Array.isArray(project.tracks) ? project.tracks : []) {
    for (const item of Array.isArray(track?.items) ? track.items : []) {
      if (hasEnvelopePoints(item?.envelopes)) return SCHEMA_VERSION
    }
  }
  return BASE_SCHEMA_VERSION
}

/**
 * Refuse a header this build cannot represent before a writer replaces a file.
 *
 * Deriving the header from the content only holds for versions this build knows.
 * A draft written by a newer build carries a number and fields that are not here,
 * so restamping it with `schemaVersionFor` would relabel v3 as v1 and write that
 * over a file the newer build can still promote — the fields behind v3 are exactly
 * the ones this build cannot see, so the guess would be silent loss. Refusing
 * leaves the newer file untouched.
 */
export function refuseNewerSchema(project) {
  const declared = project?.schemaVersion
  if (Number.isInteger(declared) && declared > SCHEMA_VERSION) {
    fail(`project schemaVersion ${declared} is newer than this plugin understands (${SCHEMA_VERSION})`)
  }
}

/**
 * Fill in fields a hand-written or older file may be missing, refuse a file that
 * declares a version this build has never heard of, and report the version its
 * content actually needs.
 *
 * A declared 2 whose 0.7.5 fields are all gone comes back as 1: the header
 * describes the file, so a project that no longer needs v2 must not keep
 * claiming it and locking 0.7.4 out.
 */
export function migrate(raw) {
  if (!isPlainObject(raw)) fail('project file is not a JSON object')
  const version = Number.isInteger(raw.schemaVersion) ? raw.schemaVersion : BASE_SCHEMA_VERSION
  if (version < BASE_SCHEMA_VERSION) fail(`project schemaVersion ${version} is not valid`)
  if (version > SCHEMA_VERSION) {
    fail(`project schemaVersion ${version} is newer than this plugin understands (${SCHEMA_VERSION})`)
  }

  const createdAt = typeof raw.createdAt === 'string' ? raw.createdAt : nowIso()
  const project = {
    ...emptyProject({ id: raw.id, name: raw.name ?? 'untitled', sampleRate: raw.sampleRate ?? 48000, createdAt }),
    ...raw,
    // Decided from the content at the end of this function, never trusted from
    // the header: a file is as new as the fields it actually carries.
    schemaVersion: BASE_SCHEMA_VERSION,
    history: Array.isArray(raw.history) ? raw.history : [],
    tracks: Array.isArray(raw.tracks) ? raw.tracks : [],
    video: raw.video === undefined ? null : raw.video,
  }
  project.tracks = project.tracks.map((track) => ({
    ...defaultTrack(track?.id, track?.name),
    ...track,
    items: Array.isArray(track?.items) ? track.items : [],
  }))
  project.schemaVersion = schemaVersionFor(project)
  return project
}

/** End of the last thing on the timeline; a longer video wins (spec §10.3, plan M3). */
export function contentEndSec(project) {
  let end = 0
  for (const track of project?.tracks ?? []) {
    for (const item of track?.items ?? []) {
      const length = Math.max(0, Number(item?.outSec) - Number(item?.inSec))
      const start = Number(item?.startSec)
      if (Number.isFinite(start) && Number.isFinite(length)) end = Math.max(end, start + length)
    }
  }
  const video = Number(project?.video?.durationSec)
  if (Number.isFinite(video)) end = Math.max(end, video)
  return Number(end.toFixed(6))
}

/**
 * Validate one effect chain.
 *
 * A missing chain and an empty chain both mean "no effects": an old project.json
 * written before this field existed has to keep opening, and an empty array is
 * omitted on save rather than written as `[]`. Only a present, non-empty chain is
 * held to the field rules — and there the rule is rejection, not clamping: the
 * DSP would clamp silently, and a value the caller got wrong should surface.
 */
export function validateFxChain(chain, path) {
  if (chain === undefined || chain === null) return []
  if (!Array.isArray(chain)) fail(`${path} must be an array of effects`)
  if (chain.length > MAX_FX_PER_CHAIN) {
    fail(`${path} holds ${chain.length} effects; the limit is ${MAX_FX_PER_CHAIN}`)
  }
  chain.forEach((fx, index) => {
    const at = `${path}[${index}]`
    if (!isPlainObject(fx)) fail(`${at} must be an object`)
    choice(fx.type, `${at}.type`, FX_TYPES)
    if (fx.type === 'eq') {
      if (!Array.isArray(fx.bands) || fx.bands.length === 0) fail(`${at}.bands must be a non-empty array`)
      if (fx.bands.length > MAX_EQ_BANDS) fail(`${at}.bands holds ${fx.bands.length} bands; the limit is ${MAX_EQ_BANDS}`)
      fx.bands.forEach((band, bandIndex) => {
        const bandPath = `${at}.bands[${bandIndex}]`
        if (!isPlainObject(band)) fail(`${bandPath} must be an object`)
        choice(band.type, `${bandPath}.type`, EQ_BAND_TYPES)
        number(band.freqHz, `${bandPath}.freqHz`, { min: EQ_RANGE.freqHz[0], max: EQ_RANGE.freqHz[1] })
        number(band.gainDb, `${bandPath}.gainDb`, { min: EQ_RANGE.gainDb[0], max: EQ_RANGE.gainDb[1] })
        if (band.q !== undefined) number(band.q, `${bandPath}.q`, { min: EQ_RANGE.q[0], max: EQ_RANGE.q[1] })
      })
      return
    }
    if (fx.type === 'duck') {
      if (typeof fx.sourceTrackId !== 'string') fail(`${at}.sourceTrackId must be a string (the track whose level drives the ducking)`)
    }
    if (fx.type === 'delay' && fx.pingPong !== undefined) flag(fx.pingPong, `${at}.pingPong`)
    if (fx.type === 'pitch' && fx.preserveTempo !== undefined) {
      flag(fx.preserveTempo, `${at}.preserveTempo`)
      if (fx.preserveTempo && (fx.preservePitch || (fx.rate != null && fx.rate !== 1))) fail('保持速度时请仅设置升降半音，关闭保持音高并将速率设为 1')
    }
    if (fx.type === 'pitch' && fx.preservePitch !== undefined) flag(fx.preservePitch, `${at}.preservePitch`)
    for (const [field, [min, max]] of Object.entries(FX_RANGES[fx.type] ?? {})) {
      if (fx[field] === undefined) continue
      number(fx[field], `${at}.${field}`, { min, max })
    }
  })
  return chain
}

/**
 * Validate clip envelopes: optional `gainDb` and `pan` point lists.
 *
 * Missing or null means "no envelope". Each present channel must be an array of
 * `{ timeSec, value }` with strictly increasing `timeSec` inside
 * `0..lengthSec` (when `lengthSec` is supplied) and values inside
 * `ENVELOPE_RANGES`. Like `validateFxChain`, bad values are rejected, never
 * clamped. `null` for one channel is accepted so callers can clear one side.
 */
export function validateEnvelopes(envelopes, path = 'envelopes', lengthSec) {
  if (envelopes === undefined || envelopes === null) return undefined
  if (!isPlainObject(envelopes)) fail(`${path} must be an object with optional gainDb and pan arrays`)
  for (const key of Object.keys(envelopes)) {
    if (!ENVELOPE_KINDS.includes(key)) fail(`${path}.${key} is not a supported envelope; use gainDb or pan`)
  }
  const maxTime = Number.isFinite(lengthSec) && lengthSec >= 0 ? lengthSec + 1e-6 : Infinity
  for (const kind of ENVELOPE_KINDS) {
    const list = envelopes[kind]
    if (list === undefined || list === null) continue
    if (!Array.isArray(list)) fail(`${path}.${kind} must be an array of { timeSec, value } points`)
    const [min, max] = ENVELOPE_RANGES[kind]
    let previousTime = -Infinity
    list.forEach((point, index) => {
      const at = `${path}.${kind}[${index}]`
      if (!isPlainObject(point)) fail(`${at} must be an object with timeSec and value`)
      const timeSec = number(point.timeSec, `${at}.timeSec`, { min: 0, max: maxTime })
      number(point.value, `${at}.value`, { min, max })
      if (!(timeSec > previousTime)) {
        fail(`${at}.timeSec must be strictly increasing (got ${timeSec} after ${previousTime})`)
      }
      previousTime = timeSec
    })
  }
  return envelopes
}

/**
 * Validate an already-migrated project. Rejects instead of repairing: a value
 * the caller got wrong must surface, not be silently replaced with a default.
 */
export function validateProject(project) {
  if (!isPlainObject(project)) fail('project must be an object')
  // Both versions are shapes this build understands, and the fields themselves
  // are validated below: two in-memory objects that differ only in the header are
  // the same arrangement. Which header a *file* gets belongs to the writers
  // (`stampForSave`, `createProject`, `writeDraft`), because only a file has one.
  const version = project.schemaVersion
  if (!Number.isInteger(version) || version < BASE_SCHEMA_VERSION || version > SCHEMA_VERSION) {
    fail(`project.schemaVersion must be ${BASE_SCHEMA_VERSION} or ${SCHEMA_VERSION}, got ${String(version)}`)
  }
  const id = text(project.id, 'project.id', { max: 120 })
  if (!/^[A-Za-z0-9_-]+$/.test(id)) fail(`project.id may only contain letters, digits, "-" and "_", got "${id}"`)
  text(project.name, 'project.name')
  number(project.sampleRate, 'project.sampleRate', { min: 8000, max: 192000 })
  if (!Number.isInteger(project.sampleRate)) fail('project.sampleRate must be an integer')
  number(project.normalizeGainDb, 'project.normalizeGainDb', { min: -120, max: 120 })
  number(project.masterFaderDb, 'project.masterFaderDb', { min: -120, max: 120 })
  if (project.musicGrid !== undefined && !validGrid(project.musicGrid)) fail('project.musicGrid is invalid')
  timestamp(project.createdAt, 'project.createdAt')
  timestamp(project.modifiedAt, 'project.modifiedAt')

  if (!Array.isArray(project.history)) fail('project.history must be an array')
  project.history.forEach((entry, index) => {
    const path = `project.history[${index}]`
    if (!isPlainObject(entry)) fail(`${path} must be an object`)
    timestamp(entry.at, `${path}.at`)
    choice(entry.by, `${path}.by`, ['user', 'agent'])
    text(entry.note, `${path}.note`, { max: 500 })
  })

  if (project.video !== null && project.video !== undefined) {
    const video = project.video
    if (!isPlainObject(video)) fail('project.video must be an object or null')
    assertRelativePath(video.path, 'project.video.path')
    number(video.durationSec, 'project.video.durationSec', { min: 0 })
    flag(video.locked, 'project.video.locked')
  }

  validateFxChain(project.masterFx, 'project.masterFx')

  if (!Array.isArray(project.tracks)) fail('project.tracks must be an array')
  if (project.tracks.length > LIMITS.tracks) {
    fail(`a project may hold at most ${LIMITS.tracks} tracks, this one has ${project.tracks.length}`)
  }
  const trackIds = new Set()
  const itemIds = new Set()
  project.tracks.forEach((track, trackIndex) => {
    const base = `project.tracks[${trackIndex}]`
    if (!isPlainObject(track)) fail(`${base} must be an object`)
    const trackId = text(track.id, `${base}.id`, { max: 120 })
    if (trackIds.has(trackId)) fail(`${base}.id "${trackId}" is used by another track`)
    trackIds.add(trackId)
    text(track.name, `${base}.name`)
    choice(track.category, `${base}.category`, TRACK_CATEGORIES)
    // A project written before I-41 still carries volumeDb/pan/fx on its tracks.
    // They are read, ignored, and dropped on the next save: the user asked for no
    // migration code, and an old project has to open rather than be rejected.
    flag(track.muted, `${base}.muted`)
    flag(track.solo, `${base}.solo`)

    if (!Array.isArray(track.items)) fail(`${base}.items must be an array`)
    track.items.forEach((item, itemIndex) => {
      const at = `${base}.items[${itemIndex}]`
      if (!isPlainObject(item)) fail(`${at} must be an object`)
      const itemId = text(item.id, `${at}.id`, { max: 120 })
      if (itemIds.has(itemId)) fail(`${at}.id "${itemId}" is used by another item`)
      itemIds.add(itemId)
      text(item.material, `${at}.material`, { max: 120 })
      number(item.startSec, `${at}.startSec`, { min: 0 })
      number(item.inSec, `${at}.inSec`, { min: 0 })
      number(item.outSec, `${at}.outSec`, { min: 0 })
      if (item.outSec <= item.inSec) fail(`${at}.outSec must be greater than inSec`)
      number(item.gainDb, `${at}.gainDb`, { min: -120, max: 24 })
      number(item.pan, `${at}.pan`, { min: -1, max: 1 })
      number(item.fadeInSec, `${at}.fadeInSec`, { min: 0 })
      number(item.fadeOutSec, `${at}.fadeOutSec`, { min: 0 })
      flag(item.muted, `${at}.muted`)
      if (typeof item.label !== 'string') fail(`${at}.label must be a string`)
      validateFxChain(item.fx, `${at}.fx`)
      validateEnvelopes(item.envelopes, `${at}.envelopes`, item.outSec - item.inSec)
    })
  })

  const duration = contentEndSec(project)
  if (duration > LIMITS.durationSec) {
    fail(`a project may last at most ${LIMITS.durationSec / 60} minutes, this one ends at ${duration.toFixed(1)}s`)
  }
  return project
}

/**
 * Save-time normalization: durationSec and schemaVersion are content-derived,
 * never inputs (spec §6.2).
 *
 * This is where the compatibility header is decided for every write that goes
 * through the store, so no caller (route, tool, migration or test) can put a
 * 0.7.5 field on disk under a v1 header and hand an old build a file it opens
 * and then flattens. A header from the future is refused rather than
 * overwritten: guessing downward is how a newer file's fields would be dropped.
 */
export function stampForSave(project, { by = 'user', note = '' } = {}) {
  refuseNewerSchema(project)
  const stamped = {
    ...project,
    schemaVersion: schemaVersionFor(project),
    modifiedAt: nowIso(),
    durationSec: contentEndSec(project),
  }
  if (note) stamped.history = [...(project.history ?? []), { at: stamped.modifiedAt, by, note }]
  return stamped
}
