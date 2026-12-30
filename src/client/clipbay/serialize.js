/**
 * project.json in, project.json out (plan M5.1).
 *
 * The editor keeps a richer object in memory than the file holds, so every save
 * must go through this function: it names each field explicitly instead of
 * spreading, which is what stops view state from ever reaching the disk and what
 * makes a newly added schema field fail loudly in the test rather than vanish.
 *
 * Deliberately dependency-free: the test evaluates this file on its own, and the
 * rule it enforces ("no field reaches the disk by accident") is easier to trust
 * when there is nothing else it could be pulling in.
 */
export function serializeProject(project) {
  return {
    schemaVersion: projectSchemaVersion(project),
    id: project.id,
    name: project.name,
    ...(project.composition ? { composition: project.composition } : {}),
    ...(project.arrangementRevision ? { arrangementRevision: project.arrangementRevision } : {}),
    ...(project.musicGrid ? { musicGrid: { ...project.musicGrid } } : {}),
    sampleRate: project.sampleRate,
    durationSec: project.durationSec,
    normalizeGainDb: project.normalizeGainDb,
    masterFaderDb: project.masterFaderDb,
    // An empty chain is omitted rather than written as []: a project without
    // effects then looks exactly like one written before the field existed, and
    // the diff of a save that only moved a clip stays about the clip.
    ...(project.masterFx?.length ? { masterFx: serializeChain(project.masterFx) } : {}),
    createdAt: project.createdAt,
    modifiedAt: project.modifiedAt,
    history: (project.history ?? []).map((entry) => ({ at: entry.at, by: entry.by, note: entry.note })),
    video: project.video
      ? { path: project.video.path, durationSec: project.video.durationSec, locked: project.video.locked }
      : null,
    tracks: (project.tracks ?? []).map((track) => ({
      id: track.id,
      name: track.name,
      category: track.category,
      muted: track.muted,
      solo: track.solo,
      items: (track.items ?? []).map((item) => ({
        id: item.id,
        material: item.material,
        startSec: item.startSec,
        inSec: item.inSec,
        outSec: item.outSec,
        gainDb: item.gainDb,
        pan: item.pan,
        fadeInSec: item.fadeInSec,
        fadeOutSec: item.fadeOutSec,
        muted: item.muted,
        label: item.label,
        ...(item.fx?.length ? { fx: serializeChain(item.fx) } : {}),
        ...serializeEnvelopeField(item.envelopes),
      })),
    })),
  }
}

/**
 * One chain, field by field, with no import at all.
 *
 * The point of naming every field is that a field added later has to be added
 * here on purpose — the same rule the rest of this file follows. It stays
 * dependency-free so the test can evaluate this module on its own: the rule
 * "nothing reaches the disk by accident" is easier to trust when there is
 * nothing else this file could be pulling in.
 *
 * Defaults are *not* filled in here. Writing them would freeze today's defaults
 * into every file, so a project saved now would stop following a later change to
 * how an effect is meant to sound; leaving the sparse form lets `resolveFx` in
 * `src/audio/fx.js` be the one place defaults live.
 */
function serializeChain(chain) {
  return (chain ?? []).map((fx) => {
    const out = { type: fx.type }
    if (Array.isArray(fx.bands)) {
      out.bands = fx.bands.map((band) => ({
        type: band.type,
        freqHz: band.freqHz,
        gainDb: band.gainDb,
        q: band.q,
      }))
    }
    for (const field of FX_SCALAR_FIELDS) {
      if (fx[field] !== undefined) out[field] = fx[field]
    }
    return out
  })
}

/** Every scalar an effect can carry; `type` and `bands` are handled above. */
const FX_SCALAR_FIELDS = [
  'sourceTrackId', 'ceilingDb', 'thresholdDb', 'ratio', 'attackSec', 'releaseSec',
  'kneeDb', 'makeupDb', 'roomSize', 'damping', 'wet', 'dry', 'width', 'timeSec',
  'feedback', 'pingPong', 'targetDb', 'rate', 'pitchSemitones', 'preservePitch', 'preserveTempo',
]

/**
 * The schemaVersion this file must declare.
 *
 * Content decides, never the in-memory header: the host refuses a header from
 * the future and a 0.7.4 build refuses anything above 1, so a project without
 * musicGrid, envelopes or tempo-preserving pitch has to keep saying 1 even after an editor that knows
 * the newer fields touched it — otherwise saving a plain arrangement would lock
 * old builds out of it for no reason.
 *
 * That rule only holds for versions this build knows. A header from a newer
 * build (4 and up) is carried through unchanged instead of being restamped from
 * the content: the fields behind such a header are exactly the ones this build
 * cannot see, so guessing downward would post a draft the host then writes over
 * the newer file. The host refuses that body, and it must refuse the number the
 * file really declares rather than a v1 this editor invented.
 *
 * Mirrors `schemaVersionFor` in src/project/schema.js without importing it, for
 * the same reason as everything else here: this module is evaluated on its own
 * by the tests. test/clipbay-schema-version.mjs checks that the two agree.
 */
export const BASE_SCHEMA_VERSION = 1
export const PROJECT_SCHEMA_VERSION = 3

export function projectSchemaVersion(project) {
  if (!project || typeof project !== 'object') return BASE_SCHEMA_VERSION
  const declared = project.schemaVersion
  if (Number.isInteger(declared) && declared > PROJECT_SCHEMA_VERSION) return declared
  const grid = project.musicGrid
  let version = grid && typeof grid === 'object' && !Array.isArray(grid) ? 2 : BASE_SCHEMA_VERSION
  for (const track of project.tracks ?? []) {
    for (const item of track?.items ?? []) {
      if (Array.isArray(item?.fx) && item.fx.some(fx => fx?.type === 'pitch' && fx.preserveTempo === true)) return PROJECT_SCHEMA_VERSION
      if (envelopePoints(item?.envelopes)) version = 2
    }
  }
  return version
}

/** True when either channel holds at least one point, the same rule the field takes. */
function envelopePoints(envelopes) {
  if (!envelopes || typeof envelopes !== 'object' || Array.isArray(envelopes)) return false
  return ENVELOPE_CHANNELS.some((kind) => Array.isArray(envelopes[kind]) && envelopes[kind].length > 0)
}

/** The channels a clip may carry; a field outside this list is not written. */
const ENVELOPE_CHANNELS = ['gainDb', 'pan']

/**
 * Clip envelopes, field by field and with no import so this module still loads
 * on its own. Like `fx`, empty arrays are omitted rather than written as `[]`:
 * a channel with no points has no effect, and a clip with no envelopes looks
 * exactly like one saved before envelopes existed.
 */
function serializeEnvelopeField(envelopes) {
  if (!envelopes || typeof envelopes !== 'object' || Array.isArray(envelopes)) return {}
  const out = {}
  for (const kind of ENVELOPE_CHANNELS) {
    const list = envelopes[kind]
    if (Array.isArray(list) && list.length > 0) {
      out[kind] = list.map((point) => ({ timeSec: point.timeSec, value: point.value }))
    }
  }
  return Object.keys(out).length > 0 ? { envelopes: out } : {}
}

/** Length of one clip on the timeline, derived from its source range. */
export function itemLengthSec(item) {
  return Math.max(0, Number(item?.outSec) - Number(item?.inSec))
}

/** Where the last thing on the timeline ends; a longer video wins (mirrors schema.js). */
export function contentEndSec(project) {
  let end = 0
  for (const track of project?.tracks ?? []) {
    for (const item of track?.items ?? []) {
      const start = Number(item?.startSec)
      const length = itemLengthSec(item)
      if (Number.isFinite(start) && Number.isFinite(length)) end = Math.max(end, start + length)
    }
  }
  const video = Number(project?.video?.durationSec)
  if (Number.isFinite(video)) end = Math.max(end, video)
  return Number(end.toFixed(6))
}
