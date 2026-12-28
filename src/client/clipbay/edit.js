/**
 * Clip editing operations (plan M5.4).
 *
 * Every function takes a project, mutates nothing, and returns a new project plus
 * a human sentence for `history`. Keeping them pure means the same code can be
 * replayed for undo (M5.6) and checked without a DOM.
 *
 * Two rules from spec §8.2 shape all of this:
 *   ① moving a clip never moves its neighbours (no ripple);
 *   ② an agent replacing a range fills that range exactly — implemented in M6,
 *      but the helpers here (split, trim) are what it will call.
 *
 * Times are seconds, gains are dB, pan is -1..1. Nothing here clamps a value the
 * schema would reject: it throws, because a silent clamp hides a bug in the UI.
 */
import { FX_TYPES } from '../../audio/fx.js'
import { t } from '../i18n.js'

export class EditError extends Error {
  constructor(message) {
    super(message)
    this.name = 'EditError'
  }
}

function clone(project) {
  return structuredClone(project)
}

function findTrack(project, trackId) {
  const track = (project.tracks ?? []).find((entry) => entry.id === trackId)
  if (!track) throw new EditError(`no such track: ${trackId}`)
  return track
}

function findItem(track, itemId) {
  const item = (track.items ?? []).find((entry) => entry.id === itemId)
  if (!item) throw new EditError(`no such clip: ${itemId}`)
  return item
}

export function itemLength(item) {
  return Math.max(0, Number(item.outSec) - Number(item.inSec))
}

/** Ids the schema accepts: letters, digits, "-" and "_". */
export function newId(prefix) {
  const bytes = new Uint8Array(6)
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(bytes)
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  const suffix = Array.from(bytes, (byte) => byte.toString(36).padStart(2, '0')).join('').slice(0, 8)
  return `${prefix}_${suffix}`
}

export function itemEnd(item) {
  return Number(item.startSec) + itemLength(item)
}

/** Round away float noise so a drag does not write 2.0000000000000004. */
function tidy(value) {
  return Number(Number(value).toFixed(6))
}

// Envelope rebase helpers are local (no import) for the same reason serialize.js
// is dependency-free: Node tests load edit.js with import lines stripped. They
// mirror sliceEnvelope/sliceEnvelopes in src/project/envelopes.js.
function envValueAt(points, timeSec) {
  if (!Array.isArray(points) || points.length === 0) return 0
  const t = Number(timeSec)
  if (!Number.isFinite(t)) return 0
  const first = points[0]
  const last = points[points.length - 1]
  if (t <= first.timeSec) return Number(first.value)
  if (t >= last.timeSec) return Number(last.value)
  let low = 0
  let high = points.length - 1
  while (high - low > 1) {
    const mid = (low + high) >> 1
    if (points[mid].timeSec <= t) low = mid
    else high = mid
  }
  const a = points[low]
  const b = points[high]
  const span = b.timeSec - a.timeSec
  if (!(span > 0)) return Number(a.value)
  return Number(a.value) + (Number(b.value) - Number(a.value)) * ((t - a.timeSec) / span)
}

function sliceEnvPoints(points, startOffsetSec, lengthSec) {
  if (!Array.isArray(points) || points.length === 0) return []
  const length = Number(lengthSec)
  if (!Number.isFinite(length) || length <= 0) return []
  const start = Number(startOffsetSec) || 0
  const end = start + length
  const raw = [{ t: 0, v: envValueAt(points, start) }]
  for (const point of points) {
    const time = Number(point?.timeSec)
    if (!Number.isFinite(time) || time <= start || time >= end) continue
    raw.push({ t: time - start, v: Number(point.value) })
  }
  raw.push({ t: length, v: envValueAt(points, end) })
  const out = []
  for (const entry of raw) {
    const timeSec = Math.min(length, Math.max(0, tidy(entry.t)))
    if (out.length > 0 && timeSec <= out[out.length - 1].timeSec) continue
    out.push({ timeSec, value: entry.v })
  }
  if (out.every((point) => point.value === 0)) return []
  while (out.length > 1 && out[1].value === out[0].value) out.shift()
  while (out.length > 1 && out[out.length - 2].value === out[out.length - 1].value) out.pop()
  return out
}

function sliceEnvObject(envelopes, startOffsetSec, lengthSec) {
  if (!envelopes || typeof envelopes !== 'object') return undefined
  const next = {}
  for (const kind of ['gainDb', 'pan']) {
    const sliced = sliceEnvPoints(envelopes[kind], startOffsetSec, lengthSec)
    if (sliced.length > 0) next[kind] = sliced
  }
  return Object.keys(next).length > 0 ? next : undefined
}

/** Rebase an item's envelopes from an old source-local window [oldInSec, oldOutSec]. */
function rebaseItemEnvelopes(item, oldInSec, oldOutSec, sourceEnvelopes = item.envelopes) {
  const startOffset = item.inSec - oldInSec
  const length = item.outSec - item.inSec
  const next = sliceEnvObject(sourceEnvelopes, startOffset, length)
  if (next) item.envelopes = next
  else delete item.envelopes
}

/**
 * Move one clip. Its length and source range are untouched, and nothing else on
 * the track moves (spec §8.2 ①).
 */
export function moveClip(project, { trackId, itemId, startSec }) {
  const next = clone(project)
  const track = findTrack(next, trackId)
  const item = findItem(track, itemId)
  const target = Math.max(0, Number(startSec) || 0)
  if (tidy(target) === tidy(item.startSec)) return { project: next, note: '' }
  item.startSec = tidy(target)
  return { project: next, note: t('移动片段「{0}」到 {1}s', item.label || item.id, item.startSec.toFixed(2)) }
}

/**
 * Trim by moving one edge. Dragging the left edge keeps the audio in place on the
 * timeline (the in point and the start move together), which is what every DAW
 * does; dragging the right edge only changes the out point.
 */
export function trimClip(project, { trackId, itemId, edge, deltaSec, minLengthSec = 0.05 }) {
  const next = clone(project)
  const track = findTrack(next, trackId)
  const item = findItem(track, itemId)
  const oldInSec = item.inSec
  const oldOutSec = item.outSec
  const delta = Number(deltaSec) || 0
  if (delta === 0) return { project: next, note: '' }

  if (edge === 'start') {
    const maxIn = Math.max(0, item.outSec - minLengthSec)
    const nextIn = Math.min(maxIn, Math.max(0, item.inSec + delta))
    const applied = nextIn - item.inSec
    if (Math.abs(applied) < 1e-9) return { project: next, note: '' }
    item.inSec = tidy(nextIn)
    item.startSec = tidy(Math.max(0, item.startSec + applied))
  } else if (edge === 'end') {
    const minOut = item.inSec + minLengthSec
    const nextOut = Math.max(minOut, item.outSec + delta)
    if (Math.abs(nextOut - item.outSec) < 1e-9) return { project: next, note: '' }
    item.outSec = tidy(nextOut)
  } else {
    throw new EditError(`unknown trim edge: ${edge}`)
  }
  // Keep the envelope glued to the surviving source samples: window in old local
  // time is [newIn - oldIn, newOut - oldIn], rebased to the new local start.
  rebaseItemEnvelopes(item, oldInSec, oldOutSec)
  return { project: next, note: t('裁剪片段「{0}」', item.label || item.id) }
}

/**
 * Split one clip at an absolute timeline position.
 *
 * The left half keeps the id (so anything holding the id still points at audio),
 * the right half gets a new id. A split exactly on either edge is a no-op rather
 * than a zero-length clip.
 */
export function splitClip(project, { trackId, itemId, atSec, newItemId = newId('itm') }) {
  const next = clone(project)
  const track = findTrack(next, trackId)
  const item = findItem(track, itemId)
  const at = Number(atSec) || 0
  const left = item.startSec
  const right = itemEnd(item)
  if (!(at > left + 1e-6) || !(at < right - 1e-6)) {
    return { project: next, note: '' }
  }

  const offset = at - left
  const rightHalf = {
    ...structuredClone(item),
    id: newItemId,
    startSec: tidy(at),
    inSec: tidy(item.inSec + offset),
    fadeInSec: 0,
  }
  const oldInSec = item.inSec
  const oldOutSec = item.outSec
  item.outSec = tidy(item.inSec + offset)
  // The left half keeps the fade-in, the right half keeps the fade-out, and both
  // envelopes meet at the value interpolated at the cut, so the pair sounds
  // exactly like the original when played back to back.
  item.fadeOutSec = 0
  rebaseItemEnvelopes(item, oldInSec, oldOutSec, item.envelopes)
  rebaseItemEnvelopes(rightHalf, oldInSec, oldOutSec, rightHalf.envelopes)

  track.items.push(rightHalf)
  return { project: next, note: t('在 {0}s 分割片段「{1}」', at.toFixed(2), item.label || item.id) }
}

/** Remove a clip. The material and its file are untouched (spec §6.5). */
export function deleteClip(project, { trackId, itemId }) {
  const next = clone(project)
  const track = findTrack(next, trackId)
  const item = findItem(track, itemId)
  track.items = track.items.filter((entry) => entry.id !== itemId)
  return { project: next, note: t('删除片段「{0}」', item.label || item.id) }
}

/**
 * Duplicate a clip immediately after itself. The copy gets a fresh id and lands
 * at the original's end, so Ctrl+D on a drum loop lays down the next bar.
 */
export function duplicateClip(project, { trackId, itemId, newItemId = newId('itm') }) {
  const next = clone(project)
  const track = findTrack(next, trackId)
  const item = findItem(track, itemId)
  const copy = { ...structuredClone(item), id: newItemId, startSec: tidy(itemEnd(item)) }
  track.items.push(copy)
  return { project: next, note: t('复制片段「{0}」', item.label || item.id) }
}

/** Per-clip gain. The renderer adds it to the track fader; nothing is rescaled. */
export function setClipGain(project, { trackId, itemId, gainDb }) {
  const next = clone(project)
  const track = findTrack(next, trackId)
  const item = findItem(track, itemId)
  const value = Number(gainDb)
  if (!Number.isFinite(value)) throw new EditError('gain must be a number')
  if (value < -120 || value > 24) throw new EditError('gain must stay between -120 and +24 dB')
  if (tidy(value) === tidy(item.gainDb)) return { project: next, note: '' }
  item.gainDb = tidy(value)
  return { project: next, note: t('调整片段「{0}」增益 {1} dB', item.label || item.id, item.gainDb) }
}

/** Per-clip pan, summed with the track pan by the renderer. */
export function setClipPan(project, { trackId, itemId, pan }) {
  const next = clone(project)
  const track = findTrack(next, trackId)
  const item = findItem(track, itemId)
  const value = Number(pan)
  if (!Number.isFinite(value)) throw new EditError('pan must be a number')
  if (value < -1 || value > 1) throw new EditError('pan must stay between -1 and 1')
  if (tidy(value) === tidy(item.pan)) return { project: next, note: '' }
  item.pan = tidy(value)
  return { project: next, note: t('调整片段「{0}」声像 {1}', item.label || item.id, item.pan) }
}

/**
 * Replace or clear one envelope channel (`kind` is `'gainDb'` or `'pan'`).
 * `points` of `null` or `[]` clears that channel while leaving the other alone.
 * Values are relative to static `gainDb` (dB, -60..24) and `pan` (-2..2).
 */
export function setClipEnvelope(project, { trackId, itemId, kind, points }) {
  if (kind !== 'gainDb' && kind !== 'pan') throw new EditError(`unknown envelope kind: ${kind}`)
  const next = clone(project)
  const track = findTrack(next, trackId)
  const item = findItem(track, itemId)
  const length = itemLength(item)
  const merged = {}
  for (const key of ['gainDb', 'pan']) {
    const existing = item.envelopes?.[key]
    if (Array.isArray(existing) && existing.length > 0) merged[key] = existing.map((p) => ({ timeSec: p.timeSec, value: p.value }))
  }
  if (points !== undefined && points !== null) {
    if (!Array.isArray(points)) throw new EditError('envelope points must be an array, null or omitted')
    const [min, max] = kind === 'gainDb' ? [-60, 24] : [-2, 2]
    let prevTime = -1
    for (const point of points) {
      if (!point || typeof point !== 'object') throw new EditError('each envelope point needs timeSec and value')
      const timeSec = Number(point.timeSec)
      const value = Number(point.value)
      if (!Number.isFinite(timeSec) || timeSec < 0 || timeSec > length + 1e-6) {
        throw new EditError(`envelope timeSec must be between 0 and ${length}s`)
      }
      if (!Number.isFinite(value) || value < min || value > max) {
        throw new EditError(`${kind} envelope value must stay between ${min} and ${max}`)
      }
      if (!(timeSec > prevTime)) throw new EditError('envelope timeSec must be strictly increasing')
      prevTime = timeSec
    }
    if (points.length > 0) merged[kind] = points.map((p) => ({ timeSec: p.timeSec, value: p.value }))
    else delete merged[kind]
  } else {
    delete merged[kind]
  }
  if (Object.keys(merged).length > 0) item.envelopes = merged
  else delete item.envelopes
  const label = kind === 'gainDb' ? t('增益') : t('声像')
  return { project: next, note: item.envelopes?.[kind] ? t('设置片段「{0}」{1}包络', item.label || item.id, label) : t('清除片段「{0}」{1}包络', item.label || item.id, label) }
}

/**
 * Fades, clamped so the two can never overlap: a clip whose fades crossed would
 * be quieter than either fade implies, and the renderer multiplies them.
 */
export function setClipFades(project, { trackId, itemId, fadeInSec, fadeOutSec }) {
  const next = clone(project)
  const track = findTrack(next, trackId)
  const item = findItem(track, itemId)
  const length = itemLength(item)
  const wantIn = fadeInSec === undefined ? item.fadeInSec : Math.max(0, Number(fadeInSec) || 0)
  const wantOut = fadeOutSec === undefined ? item.fadeOutSec : Math.max(0, Number(fadeOutSec) || 0)
  const inValue = tidy(Math.min(wantIn, length))
  const outValue = tidy(Math.min(wantOut, Math.max(0, length - inValue)))
  if (tidy(inValue) === tidy(item.fadeInSec) && tidy(outValue) === tidy(item.fadeOutSec)) {
    return { project: next, note: '' }
  }
  item.fadeInSec = inValue
  item.fadeOutSec = outValue
  return { project: next, note: t('调整片段「{0}」淡入淡出', item.label || item.id) }
}

export function setClipMuted(project, { trackId, itemId, muted }) {
  const next = clone(project)
  const track = findTrack(next, trackId)
  const item = findItem(track, itemId)
  const value = Boolean(muted)
  if (value === item.muted) return { project: next, note: '' }
  item.muted = value
  return { project: next, note: value ? t('静音片段「{0}」', item.label || item.id) : t('取消静音片段「{0}」', item.label || item.id) }
}

/**
 * Clamp an edit so the project stays inside the hard limits (spec §5.5). Checked
 * before the edit is applied, so the timeline can refuse a drag rather than
 * accept it and fail at save time.
 */
export function assertWithinLimits(project, { maxDurationSec = 900, maxTracks = 20 } = {}) {
  if ((project.tracks ?? []).length > maxTracks) {
    throw new EditError(`a project may hold at most ${maxTracks} tracks`)
  }
  let end = 0
  for (const track of project.tracks ?? []) {
    for (const item of track.items ?? []) end = Math.max(end, itemEnd(item))
  }
  if (Number(project?.video?.durationSec) > end) end = Number(project.video.durationSec)
  if (end > maxDurationSec) {
    throw new EditError(`a project may last at most ${maxDurationSec / 60} minutes, this edit would end at ${end.toFixed(1)}s`)
  }
  return project
}

/** Rename a track. The head shows this, and nothing else depends on it. */
export function renameTrack(project, { trackId, name }) {
  const next = clone(project)
  const track = findTrack(next, trackId)
  const value = String(name ?? '').trim()
  if (!value) throw new EditError('a track name cannot be empty')
  if (value === track.name) return { project: next, note: '' }
  const before = track.name
  track.name = value.slice(0, 80)
  return { project: next, note: t('重命名轨道「{0}」为「{1}」', before, track.name) }
}

export function setTrackMuted(project, { trackId, muted }) {
  const next = clone(project)
  const track = findTrack(next, trackId)
  const value = Boolean(muted)
  if (value === track.muted) return { project: next, note: '' }
  track.muted = value
  // Muting a soloed track used to leave both flags lit. Mute wins in
  // `resolveTrackGain`, so that combination silences the soloed track while solo
  // silences every other one — the whole project goes quiet with two buttons lit
  // and nothing on screen explaining it. Clearing solo makes the two flags mean
  // what their buttons promise: a track is either the one being listened to or
  // the one being switched off.
  const cleared = value && track.solo === true
  if (cleared) track.solo = false
  return {
    project: next,
    note: (value ? t('静音轨道「{0}」', track.name) : t('取消静音轨道「{0}」', track.name)) + (cleared ? t('（同时取消独奏）') : ''),
  }
}

/**
 * Solo is not exclusive: several tracks can be soloed together, and while any is,
 * everything else is silent. Toggling the last one off restores normal playback.
 */
export function setTrackSolo(project, { trackId, solo }) {
  const next = clone(project)
  const track = findTrack(next, trackId)
  const value = Boolean(solo)
  if (value === track.solo) return { project: next, note: '' }
  track.solo = value
  // Soloing a muted track is the same trap from the other side: `resolveTrackGain`
  // returns 0 for a muted track before it ever looks at solo, so the person would
  // solo something and hear silence while every other track is silenced too.
  // Soloing a track asserts it should be heard, so mute has to give way.
  const cleared = value && track.muted === true
  if (cleared) track.muted = false
  return {
    project: next,
    note: (value ? t('独奏轨道「{0}」', track.name) : t('取消独奏轨道「{0}」', track.name)) + (cleared ? t('（同时取消静音）') : ''),
  }
}

/**
 * Delete a track and everything on it. Its materials stay: they belong to the
 * project index, not to the track (spec §6.5).
 */
export function deleteTrack(project, { trackId }) {
  const next = clone(project)
  const track = findTrack(next, trackId)
  next.tracks = next.tracks.filter((entry) => entry.id !== trackId)
  const count = track.items.length
  return {
    project: next,
    note: count > 0
      ? t('删除轨道「{0}」及其 {1} 个片段', track.name, count)
      : t('删除轨道「{0}」', track.name),
  }
}

// --- effect chains (improvement plan 02, I-07) ------------------------------
//
// Three levels, one shape: each of these replaces the whole chain at its level.
// That is deliberate — a chain is an ordered list, and replacing it means the UI
// never has to describe a half-applied edit (insert, move, delete) as three
// separate events in history. The mutators stay pure like everything else here,
// so undo works on them for free.

/** Human name for an effect, for the history line and the panel. */
const FX_LABELS = {
  eq: 'EQ',
  compressor: '压缩',
  limiter: '限幅',
  reverb: '混响',
  delay: '延迟',
  duck: '侧链',
  pitch: '变速变调',
}

function describeFxChain(chain) {
  if (!chain?.length) return '空'
  return chain.map((fx) => FX_LABELS[fx.type] ?? fx.type).join(' → ')
}

function assertChain(chain) {
  if (!Array.isArray(chain)) throw new EditError('an effect chain must be an array')
  for (const fx of chain) {
    if (!fx || typeof fx !== 'object') throw new EditError('each effect must be an object')
    if (!FX_TYPES.includes(fx.type)) throw new EditError(`unknown effect type "${fx.type}"; use ${FX_TYPES.join(', ')}`)
  }
  return chain
}

export function setClipFx(project, { trackId, itemId, chain }) {
  const next = clone(project)
  const track = findTrack(next, trackId)
  const item = findItem(track, itemId)
  const wanted = assertChain(chain)
  if (JSON.stringify(wanted) === JSON.stringify(item.fx ?? [])) return { project: next, note: '' }
  item.fx = wanted.map((fx) => structuredClone(fx))
  return { project: next, note: t('设置片段「{0}」效果链（{1}）', item.label || item.id, describeFxChain(item.fx)) }
}

/**
 * The bus fader — spec §10.2's "总推子", the one level control that acts on the
 * whole mix.
 *
 * It is not a normalized value: the renderer applies `normalizeGainDb + this`,
 * and the normalization is measured once and frozen, so pulling this down 5 dB
 * lowers the export by exactly 5 dB instead of being compensated away.
 */
export function setMasterFader(project, { masterFaderDb }) {
  const next = clone(project)
  const value = Number(masterFaderDb)
  if (!Number.isFinite(value)) throw new EditError('master fader must be a number')
  if (value < -120 || value > 120) throw new EditError('master fader must stay between -120 and +120 dB')
  if (tidy(value) === tidy(next.masterFaderDb ?? 0)) return { project: next, note: '' }
  next.masterFaderDb = tidy(value)
  return { project: next, note: t('调整总线音量 {0} dB', next.masterFaderDb) }
}

export function setMasterFx(project, { chain }) {
  const next = clone(project)
  const wanted = assertChain(chain)
  if (JSON.stringify(wanted) === JSON.stringify(next.masterFx ?? [])) return { project: next, note: '' }
  next.masterFx = wanted.map((fx) => structuredClone(fx))
  return { project: next, note: t('设置总线效果链（{0}）', describeFxChain(next.masterFx)) }
}

export { FX_LABELS, describeFxChain }
