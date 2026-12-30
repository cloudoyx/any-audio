/**
 * `anyaudio_project` — the Agent's door into the clip bay (plan M6).
 *
 * Modes:
 *   create        make a project skeleton in this workspace, return its id
 *   add_material  copy a generated file into the project, register it, and place
 *                 it on a track (creating the track when needed)
 *   read          the whole project as JSON, so the Agent can see the arrangement
 *   update        change fields on tracks and clips by stable id
 *   render        mix the project down to a file
 *
 * `create` and `add_material` are what make the chain work: without them the
 * Agent generates files and a person has to drag them in by hand. Everything the
 * Agent writes appends a `by:"agent"` history entry, which is what lets the user
 * see what changed and is why the clip bay refuses to undo those edits.
 */
import { DEFAULT_GRID, METERS, DIVISIONS, validGrid, atBar, barPosition } from '../project/music-grid.js'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { contentEndSec, LIMITS, TRACK_CATEGORIES, MATERIAL_KINDS, MAX_FX_PER_CHAIN, MAX_EQ_BANDS, validateFxChain, validateEnvelopes } from '../project/schema.js'
import { sliceEnvelope } from '../project/envelopes.js'
import { createProject, listProjects, readDraft, readMaterialIndex, readProject, saveProject, writeMaterialIndex } from '../project/store.js'
import { assertMaterialUnused, ensureMaterialLevels, findMaterial, registerMaterial, deleteMaterial, referencesFor } from '../project/materials.js'
import { importFile, importGeneratedMaterial } from '../project/import.js'
import { EXPORT_NORMALIZE_PEAK_DB, exportProject, renderProject } from '../project/render.js'
import { resolveChain } from '../audio/fx.js'
import { ensureTrack, placeClip } from '../project/attach.js'
import { projectDir, resolveInside } from '../project/paths.js'
import { findFfmpeg, finalizeTool, nowStamp, outputDir, relativeToWorkspace, resolveOutputPath, textBlocks, textRenderer, workspaceRootOf } from './shared.js'
import { readConfig } from '../config.js'
import { providerInfo, voiceDisplayName } from '../audio/tts-providers.js'

import { versions } from '../project/versions.js'
import { composition } from '../project/composition.js'
import { editArrangement } from '../project/edit-arrangement.js'
const VERSION_MODES = ['snapshot', 'snapshots', 'compare_versions', 'restore_snapshot']
const MUSIC_MODES = ['summary','structure','edit_bars','edit_notes','replace_material']
const MODES = ['create', 'add_material', 'read', 'update', 'render', ...VERSION_MODES, ...MUSIC_MODES]

/**
 * The narration engine and voice the person picked in Settings → AnyAudio.
 *
 * It has to reach the Agent *before* it calls anyaudio_tts, because the value is
 * invisible otherwise: no tool returns it, and an Agent that cannot see the
 * configured engine has to guess. In the session that prompted this it reasoned
 * "用户配置的默认引擎未知", passed provider:"edge" for control, and silently
 * overrode a MiMo setting (improvement plan 04).
 */
function narrationDefault(config) {
  const provider = String(config?.tts?.provider ?? 'edge').trim() || 'edge'
  const info = providerInfo(provider)
  const voice = String(config?.tts?.[provider]?.voice ?? info?.voices?.[0] ?? '').trim()
  if (!info) return null
  return {
    provider,
    label: info.label,
    voice: voiceDisplayName(voice) ?? voice,
    voiceId: voice,
  }
}

function requireWorkspace(exec) {
  return workspaceRootOf(exec).then((root) => {
    if (!root) throw new Error('no workspace folder is open; open one before using the clip bay')
    return root
  })
}


/**
 * Give every material in the index a measured level, and write back the ones
 * that had none.
 *
 * A material's loudness is a fact about the file, so it belongs in the file's
 * record next to its length (improvement plan 03, I-37). Materials registered
 * before this existed have no level, and re-importing them is not an option —
 * an external file cannot be re-rendered at all. Measuring on read costs one
 * pass over the samples, the same cost the peaks file already pays, and it makes
 * every older project answer the question "how loud is this" from then on.
 *
 * A file that has gone missing keeps `null` instead of failing the read: the
 * project still describes an arrangement, and mode:"read" is how a person finds
 * out what is wrong with it.
 */
async function measureMissingLevels(workspaceRoot, project, index) {
  return ensureMaterialLevels(workspaceRoot, project.id, index)
}


/** Whether a track reaches the mix at all — the renderer's own mute/solo rule. */
function trackAudible(track, anySolo) {
  return track.muted !== true && (!anySolo || track.solo === true)
}

/**
 * The order in which the renderer turns a clip's fields into sound.
 *
 * Stated once, as data, because "does the fade come before the effect" is
 * exactly the question a mix-detail read exists to answer, and prose that
 * drifted from render.js would be worse than none.
 */
const MIX_SIGNAL_ORDER = [
  'trim to inSec/outSec',
  'clip gainDb',
  'fadeInSec/fadeOutSec (cosine, overlapping fades multiply)',
  'clip fx in array order',
  'gain envelope',
  'pan plus pan envelope (equal power, centre is unity)',
  'track mute/solo',
  'normalizeGainDb + masterFaderDb',
  'masterFx in array order',
]

/**
 * One clip's mix settings as the renderer reads them.
 *
 * The stored chain is passed through resolveChain so every parameter appears
 * with the value that will actually be used — a compressor that omitted
 * thresholdDb is reported as -18 dB, which is what the DSP does. Reading the
 * defaults out of fx.js instead of restating them is what keeps this view and
 * the exported sound from disagreeing.
 */
function clipMixSettings(item) {
  const inSec = Number(item.inSec) || 0
  const outSec = Number(item.outSec) || 0
  const lengthSec = Math.max(0, outSec - inSec)
  return {
    endSec: Number(((Number(item.startSec) || 0) + lengthSec).toFixed(6)),
    lengthSec: Number(lengthSec.toFixed(6)),
    inSec,
    outSec,
    gainDb: Number(item.gainDb) || 0,
    pan: Number(item.pan) || 0,
    fadeInSec: Number(item.fadeInSec) || 0,
    fadeOutSec: Number(item.fadeOutSec) || 0,
    muted: item.muted === true,
    envelopes: item.envelopes ?? null,
    fx: resolveChain(item.fx ?? []),
  }
}

async function projectSummary(workspaceRoot, project, { mixDetail = false } = {}) {
  // Levels are measured on demand so an older project answers "how loud is this"
  // from then on (improvement plan 03, I-37). The measuring lives in the material
  // module because the clip bay's own read route needs exactly the same pass.
  const index = await ensureMaterialLevels(workspaceRoot, project.id, await readMaterialIndex(workspaceRoot, project.id))
  // The clip bay's unsaved work is not part of this arrangement (improvement
  // plan 05). Saying so keeps the Agent from "fixing" a state the person is
  // still auditioning, and from being surprised when the panel saves over it.
  const draft = await readDraft(workspaceRoot, project.id).catch(() => null)
  const anySolo = project.tracks.some((track) => track.solo)
  const masterFaderDb = Number(project.masterFaderDb) || 0
  const normalizeGainDb = Number(project.normalizeGainDb) || 0
  return {
    projectId: project.id,
    name: project.name,
    durationSec: contentEndSec(project),
    ...(draft ? { draft: true } : {}),
    folder: relativeToWorkspace(workspaceRoot, projectDir(workspaceRoot, project.id)),
    masterFaderDb: project.masterFaderDb,
    ...(project.musicGrid ? { musicGrid: project.musicGrid } : {}),
    ...(project.masterFx?.length ? { masterFx: project.masterFx } : {}),
    tracks: project.tracks.map((track) => ({
      id: track.id,
      name: track.name,
      category: track.category,
      muted: track.muted,
      solo: track.solo,
      // Only a mix-detail read pays for these: the compact reply stays exactly
      // what it was, because most calls only need the arrangement.
      ...(mixDetail ? {
        audible: trackAudible(track, anySolo),
        clipCount: track.items.length,
        audibleClipCount: track.items.filter((item) => item.muted !== true).length,
      } : {}),
      clips: track.items.map((item) => ({
        id: item.id,
        material: item.material,
        label: item.label,
        startSec: item.startSec,
        ...(project.musicGrid ? { startBar: barPosition(project.musicGrid, item.startSec, true) } : {}),
        inSec: item.inSec,
        outSec: item.outSec,
        gainDb: item.gainDb,
        pan: item.pan,
        fadeInSec: item.fadeInSec,
        fadeOutSec: item.fadeOutSec,
        muted: item.muted,
        // Effects are reported on the level they belong to, so "where does this
        // EQ live" is answered by the shape of the value rather than by asking.
        ...(item.fx?.length ? { fx: item.fx } : {}),
        ...(item.envelopes ? { envelopes: item.envelopes } : {}),
        ...(mixDetail ? { mix: clipMixSettings(item) } : {}),
      })),
    })),
    ...(mixDetail ? {
      mix: {
        sampleRate: project.sampleRate,
        masterFaderDb,
        normalizeGainDb,
        normalizeFrozen: normalizeGainDb !== 0,
        normalizeTargetDb: EXPORT_NORMALIZE_PEAK_DB,
        appliedGainDb: Number((normalizeGainDb + masterFaderDb).toFixed(2)),
        anySolo,
        masterFx: resolveChain(project.masterFx ?? []),
        fxLimits: { perChain: MAX_FX_PER_CHAIN, eqBands: MAX_EQ_BANDS },
        signalOrder: MIX_SIGNAL_ORDER,
      },
    } : {}),
    materials: index.materials.map((material) => ({
      id: material.id,
      kind: material.kind,
      file: material.file,
      durationSec: material.durationSec,
      // A material's measured level is the ledger every mix decision reads
      // (improvement plan 03, I-37). `null` means nobody has measured it yet —
      // it must never read as 0 dB, which would be a claim about the file.
      peakDb: material.peakDb ?? null,
      rmsDb: material.rmsDb ?? null,
      // How many clips point at it — 0 means it is an orphan, and orphans were
      // 398 MB of one real project with no way to see them (I-40).
      referencedBy: referencesFor(project, material.id).length,
      source: material.source?.tool ?? material.source?.kind ?? 'unknown',
    })),
    video: project.video ?? null,
  }
}

/**
 * Apply one field change to a project, a track or a clip, addressed by id. Kept
 * deliberately narrow: the Agent names a field and a value, and this refuses what
 * the schema would reject rather than writing a project the clip bay cannot open.
 *
 * `target:"project"` exists because the fields were there and unreachable: the
 * bus fader lives in project.json, so an Agent asked to change the master level
 * could only guess a track field, which is what happened ("unknown track field
 * masterFaderDb"). `normalizeGainDb` stays closed on purpose — it is measured by
 * the renderer on the first export and frozen (spec §10.2), so letting it be set
 * by hand would break "measured once, then fixed".
 */
function gridSettings(value, current = DEFAULT_GRID) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('musicGrid needs an object')
  const next = { ...current, ...value }
  if (!validGrid(next)) throw new Error('Invalid musicGrid. Check quarter BPM (20–400), meter, offsetSec (0–900), display, division and snap.')
  return next
}

/**
 * One clip whose source window or envelopes this batch touches.
 *
 * Envelopes are stored in clip-local seconds (0..outSec-inSec), so changing
 * inSec/outSec has to re-cut the curve; doing that change by change fails on the
 * intermediate window when both ends move (the first assignment can put inSec
 * past the old outSec) and shifts the curve when they move in the wrong order.
 * Every such edit is therefore recorded here and resolved once, against the
 * final window, after the whole batch has been applied.
 */
function ensureEnvelopeJob(jobs, clip) {
  let job = jobs.get(clip.id)
  if (!job) {
    job = {
      clipId: clip.id,
      originInSec: Number(clip.inSec),
      originOutSec: Number(clip.outSec),
      originEnvelopes: clip.envelopes ? structuredClone(clip.envelopes) : {},
      explicit: {},
    }
    jobs.set(clip.id, job)
  }
  return job
}

function findClipInProject(project, clipId) {
  for (const track of project.tracks ?? []) {
    const clip = (track.items ?? []).find((item) => item.id === clipId)
    if (clip) return clip
  }
  return null
}

function applyUpdate(project, { target, trackId, clipId, field, value }, envelopeJobs = new Map()) {
  if (target === 'project') {
    switch (field) {
      case 'musicGrid':
        if (value === null) delete project.musicGrid
        else project.musicGrid = gridSettings(value, project.musicGrid)
        return '更新工程节拍网格'
      case 'name': project.name = String(value).trim().slice(0, 80); return `重命名工程「${project.name}」`
      case 'masterFaderDb': project.masterFaderDb = Number(value); return `调整总线音量 ${project.masterFaderDb} dB`
      case 'masterFx': {
        project.masterFx = validateFxChain(value, 'masterFx')
        return `设置总线效果链（${describeChain(project.masterFx)}）`
      }
      case 'normalizeGainDb':
        throw new Error(
          'project field "normalizeGainDb" is measured by the renderer, not set: it is fixed the first time the project is exported (spec §10.2), '
          + 'so a manual value would be overwritten anyway. Adjust the mix with masterFaderDb or a clip gainDb instead.',
        )
      default: throw new Error(`unknown project field "${field}"; use name, masterFaderDb or masterFx, musicGrid`)
    }
  }

  // A clip's id is unique across the whole project (`newId('itm')` in the client,
  // and the host mints the same way), so `target:"clip"` does not need a track id
  // at all. It used to require one and then look it up with `undefined`, which
  // failed as "no such track: undefined" — an Agent in a real session sent eight
  // clip changes without a trackId and lost all eight, then kept retrying the
  // same call because the message said the id was wrong.
  let resolvedTrackId = trackId
  if (target === 'clip' && (resolvedTrackId === undefined || resolvedTrackId === null || resolvedTrackId === '')) {
    const owner = project.tracks.find((entry) => entry.items?.some((item) => item.id === clipId))
    if (owner) resolvedTrackId = owner.id
  }

  const track = project.tracks.find((entry) => entry.id === resolvedTrackId)
  if (!track) {
    if (target === 'clip' && !resolvedTrackId) {
      const known = project.tracks
        .flatMap((entry) => (entry.items ?? []).map((item) => `${item.id} "${item.label || ''}"`))
        .join(', ')
      throw new Error(
        `no such clip: ${clipId}. ${known ? `This project has: ${known}` : 'This project has no clips yet'}. `
        + 'For a clip, pass target:"clip" with clipId — trackId is optional and is worked out from the clip id.',
      )
    }
    // An id that exists, but as a clip, is a mistake worth naming. The agent in
    // the session that prompted this passed `itm_oqpdqa` as a trackId and got
    // back "no such track", which says nothing about what to do next — it
    // retried with the same value. A message that names the confusion ends it.
    const owner = project.tracks.find((entry) => entry.items?.some((item) => item.id === resolvedTrackId))
    if (owner) {
      const item = owner.items.find((entry) => entry.id === resolvedTrackId)
      throw new Error(
        `"${resolvedTrackId}" is a clip id, not a track id: it belongs to clip "${item?.label || resolvedTrackId}" on track "${owner.name}" (${owner.id}). `
        + 'For a clip, set target:"clip" and pass trackId plus clipId; for the track itself use target:"track" with the track id. '
        + 'mode:"read" lists both ids for every track.',
      )
    }
    const ids = project.tracks.map((entry) => `${entry.id} "${entry.name}"`).join(', ')
    throw new Error(`no such track: ${resolvedTrackId}. This project tracks: ${ids || '(none)'}`)
  }

  if (target === 'track') {
    switch (field) {
      case 'name': track.name = String(value).slice(0, 80); return `重命名轨道「${track.name}」`
      case 'muted': {
        track.muted = Boolean(value)
        // Same rule as the clip bay's own buttons: mute wins over solo in
        // `resolveTrackGain`, so a track that is both is silent while every other
        // track is silenced by the solo — the whole project goes quiet and the
        // caller has no way to tell. Clearing the other flag keeps the two
        // properties meaning what their names say.
        const cleared = track.muted && track.solo === true
        if (cleared) track.solo = false
        return `${track.muted ? '静音' : '取消静音'}轨道「${track.name}」${cleared ? '（同时取消独奏）' : ''}`
      }
      case 'solo': {
        track.solo = Boolean(value)
        const cleared = track.solo && track.muted === true
        if (cleared) track.muted = false
        return `${track.solo ? '独奏' : '取消独奏'}轨道「${track.name}」${cleared ? '（同时取消静音）' : ''}`
      }
      case 'delete': {
        // Deleting a track is how a person cleans up after a re-render that
        // appended a second copy instead of replacing the first. Without it the
        // only way out was to start a new project — which is what turned one
        // bad call into four projects in the session that prompted this.
        const count = track.items.length
        project.tracks = project.tracks.filter((entry) => entry.id !== trackId)
        return count > 0
          ? `删除轨道「${track.name}」及其 ${count} 个片段`
          : `删除轨道「${track.name}」`
      }
      default: throw new Error(
        `unknown track field "${field}"; a track is a grouping and has only name, muted, solo or delete. `
        + 'Volume, pan and effects live on each clip (target:"clip", field:"gainDb"/"pan"/"fx"), so one update with many changes does the same job for a whole track.',
      )
    }
  }

  const clip = track.items.find((entry) => entry.id === clipId)
  if (!clip) {
    const ids = track.items.map((item) => `${item.id} "${item.label || ''}"`).join(', ')
    throw new Error(`no such clip: ${clipId}. Track "${track.name}" has: ${ids || '(no clips on it)'}`)
  }
  if (field === 'delete') {
    track.items = track.items.filter((entry) => entry.id !== clipId)
    return `删除片段「${clip.label || clip.id}」（轨道「${track.name}」）`
  }

  switch (field) {
    case 'startBar': clip.startSec = atBar(project.musicGrid, value); break
    case 'startSec': clip.startSec = Number(value); break
    case 'inSec': {
      ensureEnvelopeJob(envelopeJobs, clip)
      clip.inSec = Number(value)
      // The batch-level resolver writes the one note that describes both ends
      // and the envelope re-cut, so nothing is reported twice.
      return ''
    }
    case 'outSec': {
      ensureEnvelopeJob(envelopeJobs, clip)
      clip.outSec = Number(value)
      return ''
    }
    case 'gainDb': clip.gainDb = Number(value); break
    case 'pan': clip.pan = Number(value); break
    case 'fadeInSec': clip.fadeInSec = Number(value); break
    case 'fadeOutSec': clip.fadeOutSec = Number(value); break
    case 'muted': clip.muted = Boolean(value); break
    case 'label': clip.label = String(value).slice(0, 120); break
    case 'fx': {
      clip.fx = validateFxChain(value, 'fx')
      return `设置片段「${clip.label || clip.id}」效果链（${describeChain(clip.fx)}）`
    }
    case 'envelopes':
    case 'envelopeGainDb':
    case 'envelopePan':
    case 'gainEnvelope':
    case 'panEnvelope':
      return recordClipEnvelopeUpdate(ensureEnvelopeJob(envelopeJobs, clip), field, value)
    default: throw new Error(`unknown clip field "${field}"; use startSec, inSec, outSec, gainDb, pan, fadeInSec, fadeOutSec, muted, label, fx, envelopes, envelopeGainDb or envelopePan`)
  }
  return `调整片段「${clip.label || clip.id}」的 ${field}`
}

const ENVELOPE_UNIT_HINT = 'timeSec 为片段内从 0 算的时间线秒数（0 至 outSec-inSec、严格升序）；gainDb 为相对静态增益的 dB 偏移（-60..24），pan 为相对声像偏移（-2..2，最终声像夹到 [-1,1]）；线性插值，首尾外保持端点值，空数组无效果'

function cleanEnvelopeList(list) {
  return list.map((point) => ({ timeSec: point.timeSec, value: point.value }))
}

/**
 * Record a requested envelope set/clear for later resolution.
 *   envelopes     { gainDb?, pan? } replaces both; null / {} clears both
 *   envelopeGainDb / envelopePan   one channel's points; [] or null clears only it
 *
 * Nothing is written here: the request is validated against the clip's FINAL
 * source window once the whole batch is applied, so an update can trim and reset
 * in either order and still get one consistent answer.
 */
function recordClipEnvelopeUpdate(job, field, value) {
  if (field === 'envelopes') {
    if (value === null || value === undefined) {
      job.explicit.gainDb = { field, points: [] }
      job.explicit.pan = { field, points: [] }
      return ''
    }
    if (typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('field "envelopes" needs an object { gainDb?: [...], pan?: [...] }, or null to clear both channels')
    }
    for (const key of Object.keys(value)) {
      if (key !== 'gainDb' && key !== 'pan') {
        throw new Error(`envelopes.${key} is not a supported channel; use gainDb or pan`)
      }
    }
    // An omitted channel is cleared, matching "replaces both" (the other door to
    // one channel is envelopeGainDb / envelopePan, which leaves the other alone).
    for (const kind of ['gainDb', 'pan']) {
      const list = value[kind]
      if (list === undefined || list === null) job.explicit[kind] = { field, points: [] }
      else if (!Array.isArray(list)) throw new Error(`envelopes.${kind} must be an array of { timeSec, value } points`)
      else job.explicit[kind] = { field, points: list }
    }
    return ''
  }
  const kind = (field === 'envelopeGainDb' || field === 'gainEnvelope') ? 'gainDb' : 'pan'
  job.explicit[kind] = { field, points: value === null || value === undefined ? [] : value }
  return ''
}

/**
 * Apply every recorded envelope job against the batch's final state.
 *
 * Per channel: an explicit request wins (validated against the final length);
 * otherwise, when the source window moved, the original curve is sliced to the
 * new window — interpolated exactly at both cut edges, endpoint-held outside —
 * and rebased to start at 0. The result is the same whichever order the batch
 * lists inSec, outSec and the envelope edit in.
 */
function resolveClipEnvelopes(project, jobs) {
  const notes = []
  for (const job of jobs.values()) {
    const clip = findClipInProject(project, job.clipId)
    if (!clip) continue
    const name = clip.label || clip.id
    const inSec = Number(clip.inSec)
    const outSec = Number(clip.outSec)
    const lengthSec = outSec - inSec
    if (!Number.isFinite(inSec) || !Number.isFinite(outSec) || !(lengthSec > 0)) {
      throw new Error(
        `clip "${name}" (${clip.id}) would end with inSec ${clip.inSec} and outSec ${clip.outSec}. `
        + 'outSec must be greater than inSec. Moving both ends in one update is fine — only the final window counts — '
        + 'but that final window has to be positive. Nothing was saved.',
      )
    }

    const windowChanged = Math.abs(job.originInSec - inSec) > 1e-9 || Math.abs(job.originOutSec - outSec) > 1e-9
    const next = {}
    for (const kind of ['gainDb', 'pan']) {
      const request = job.explicit[kind]
      if (request) {
        validateEnvelopes({ [kind]: request.points }, 'envelopes', lengthSec)
        if (Array.isArray(request.points) && request.points.length > 0) next[kind] = cleanEnvelopeList(request.points)
        continue
      }
      if (windowChanged) {
        const sliced = sliceEnvelope(job.originEnvelopes[kind], inSec - job.originInSec, lengthSec)
        if (sliced.length > 0) next[kind] = sliced
        continue
      }
      const original = job.originEnvelopes[kind]
      if (Array.isArray(original) && original.length > 0) next[kind] = cleanEnvelopeList(original)
    }
    if (Object.keys(next).length > 0) clip.envelopes = next
    else delete clip.envelopes

    const sets = []
    const clears = []
    for (const kind of ['gainDb', 'pan']) {
      const request = job.explicit[kind]
      if (!request) continue
      const label = kind === 'gainDb' ? '增益包络' : '声像包络'
      if (request.points.length > 0) sets.push(label)
      else clears.push(label)
    }
    if (sets.length > 0) {
      notes.push(`设置片段「${name}」${sets.join('、')}（${ENVELOPE_UNIT_HINT}；按最终片长 ${lengthSec}s 校验）`)
    }
    if (clears.length > 0) notes.push(`清除片段「${name}」${clears.join('、')}`)
    if (windowChanged) {
      const recut = ['gainDb', 'pan'].filter((kind) => !job.explicit[kind] && next[kind])
      const recutLabels = recut.map((kind) => (kind === 'gainDb' ? '增益' : '声像'))
      notes.push(recutLabels.length > 0
        ? `片段「${name}」区间改为 ${inSec}–${outSec}s（片长 ${lengthSec}s），${recutLabels.join('、')}包络已按新区间插值裁剪并归零`
        : `片段「${name}」区间改为 ${inSec}–${outSec}s（片长 ${lengthSec}s）`)
    }
  }
  return notes
}

/** A chain as the history line reads it: "eq → compressor", or "空". */
function describeChain(chain) {
  if (!chain?.length) return '空'
  return chain.map((fx) => fx.type).join(' → ')
}

async function runCreate(workspaceRoot, args) {
  const project = await createProject(workspaceRoot, {
    ...(args.musicGrid !== undefined ? { musicGrid: gridSettings(args.musicGrid) } : {}),
    name: args.name,
    sampleRate: Number(args.sampleRate) || 48000,
    by: 'agent',
    note: args.note || '创建工程',
  })
  const { config } = await readConfig()
  return {
    ok: true,
    mode: 'create',
    ...(await projectSummary(workspaceRoot, project)),
    narration: narrationDefault(config),
  }
}

async function runAddMaterial(workspaceRoot, args, exec) {
  const project = await readProject(workspaceRoot, args.projectId)
  if (args.startBar != null && args.startSec != null) throw new Error('Use either startSec or startBar')
  const startSec = args.startBar == null ? args.startSec : atBar(project.musicGrid, args.startBar)
  if (startSec > LIMITS.durationSec) throw new Error('Clip starts beyond the project limit')
  const sourcePath = isAbsolute(args.sourcePath) ? args.sourcePath : resolve(workspaceRoot, String(args.sourcePath ?? ''))
  if (!args.sourcePath) throw new Error('sourcePath is required')

  const kind = MATERIAL_KINDS.includes(args.kind) ? args.kind : 'imported'
  const before = new Set((await readMaterialIndex(workspaceRoot, project.id)).materials.map((entry) => entry.id))

  let imported
  try {
    imported = await importFile(workspaceRoot, project.id, sourcePath, {
      findFfmpeg,
      signal: exec?.signal,
    })
  } catch (error) {
    throw new Error(`could not import ${sourcePath}: ${error.message}`)
  }

  const index = await readMaterialIndex(workspaceRoot, project.id)
  const material = index.materials.find((entry) => !before.has(entry.id))

  // A picture with no audio stream produces no material at all. It is still a
  // usable reference picture, so the import succeeded — say so instead of
  // reporting an import that "produced nothing".
  if (!material && imported.silent) {
    const updated = await readProject(workspaceRoot, project.id)
    return {
      ok: true,
      mode: 'add_material',
      material: null,
      clip: null,
      silent: true,
      ...(await projectSummary(workspaceRoot, updated)),
    }
  }
  if (!material) throw new Error('the import produced no material entry')

  // The importer reports what it could tell from the file; the caller knows what
  // the material actually is, so the requested kind wins — except for a picture's
  // own soundtrack, which is a fact of the file rather than a choice.
  if (material.kind !== 'video-audio') {
    material.kind = kind
    await writeMaterialIndex(workspaceRoot, project.id, index)
  }

  // A picture's soundtrack is part of the picture, not an optional extra: it
  // belongs on the timeline the moment the picture arrives. `trackName` still
  // wins when the caller names a track, so an Agent that wants it elsewhere
  // keeps control.
  const trackName = args.trackName || (material.kind === 'video-audio' ? `画面原声 · ${material.source?.originalName ?? material.id}` : null)

  let clip = null
  if (trackName) {
    const reloaded = await readProject(workspaceRoot, project.id)
    const category = args.category
      || (material.kind === 'video-audio' ? 'video-audio' : kind === 'tts' ? 'tts' : kind === 'music' ? 'music' : 'other')
    const track = ensureTrack(reloaded, { name: trackName, category })
    clip = placeClip(track, material, {
      startSec,
      inSec: args.inSec,
      outSec: args.outSec,
      gainDb: args.gainDb,
      pan: args.pan,
      fadeInSec: args.fadeInSec,
      fadeOutSec: args.fadeOutSec,
      label: args.label,
    })
    await saveProject(workspaceRoot, reloaded, { by: 'agent', note: args.note || `导入素材「${clip.label}」到轨道「${track.name}」` })
  }

  const updated = await readProject(workspaceRoot, project.id)
  return {
    ok: true,
    mode: 'add_material',
    material: {
      id: material.id,
      kind: material.kind,
      file: material.file,
      durationSec: material.durationSec,
    },
    clip: clip ? { id: clip.id, trackName, startSec: clip.startSec, inSec: clip.inSec, outSec: clip.outSec } : null,
    ...(await projectSummary(workspaceRoot, updated)),
  }
}

async function runRead(workspaceRoot, args) {
  if (!args.projectId) {
    const rows = await listProjects(workspaceRoot)
    return { ok: true, mode: 'read', projects: rows }
  }
  const project = await readProject(workspaceRoot, args.projectId)
  // The detailed view is opt-in: an ordinary read answers "what is here", while
  // mixDetail answers "what will it sound like", which is a different and much
  // larger question (every clip's resolved chain, plus the bus).
  return { ok: true, mode: 'read', ...(await projectSummary(workspaceRoot, project, { mixDetail: args.mixDetail === true })) }
}

/**
 * `target:"material"` — the one update that reaches outside project.json and
 * removes a file, so it is the one change a batch has to decide before it writes.
 *
 * A material is not a field on an arrangement, it is a file plus its record, so
 * deleting one cannot be a field assignment (improvement plan 03, I-40: 398 MB of
 * orphans in one project had neither a door nor a list). Two rules follow, and
 * both live here rather than inside the apply loop:
 *
 *   - every delete is checked against the arrangement the batch leaves behind, so
 *     one update may remove a clip and the material only that clip used. Deleting
 *     where the change was listed re-read the saved project, still saw the clip,
 *     and refused a list the caller had written in the right order;
 *   - nothing is removed until the whole edit has been saved. A later change that
 *     failed validation (an envelope outside the final clip length, a project over
 *     the duration limit) used to answer "nothing was saved" after the audio file
 *     was already gone — a saved reference to a file that no longer exists.
 */
function planMaterialDeletes(project, index, changes) {
  const planned = []
  const listed = new Set()
  for (const change of changes) {
    if (change.field !== 'delete') {
      throw new Error(`unknown material field "${change.field}"; the only one is "delete" — a material's audio can never be edited, only removed`)
    }
    const id = typeof change.materialId === 'string' ? change.materialId.trim() : ''
    if (!id) throw new Error('target:"material" needs materialId')
    if (listed.has(id)) {
      throw new Error(`material "${id}" is listed for deletion more than once in this update; name it once so the batch has one outcome for it. Nothing was deleted.`)
    }
    listed.add(id)
    if (!findMaterial(index, id)) {
      const known = index.materials.map((entry) => entry.id).join(', ')
      throw new Error(
        `material "${id}" is not in project "${project.id}". ${known ? `This project holds: ${known}` : 'This project holds no materials'}. Nothing was deleted.`,
      )
    }
    // Held against the final arrangement, so a batch may delete the clips and then
    // the material they were the only users of.
    try {
      assertMaterialUnused(project, id)
    } catch (error) {
      throw new Error(`${error.message}. Nothing was deleted and no other change was saved.`)
    }
    planned.push(id)
  }
  return planned
}

async function runUpdate(workspaceRoot, args) {
  const project = await readProject(workspaceRoot, args.projectId)
  const changes = Array.isArray(args.changes) ? args.changes : []
  if (changes.length === 0) throw new Error('changes must contain at least one edit')
  // One entry per change, in the order the batch lists it: either the note the
  // edit produced, or a material delete that is carried out once everything else
  // has been validated and saved.
  const entries = []
  // Clip windows and envelopes are resolved together once the whole batch has
  // been applied: trimming then moving the other end (in any order) is one edit
  // to the listener, so the curve is cut once against the final window.
  const envelopeJobs = new Map()
  for (const change of changes) {
    if (change?.target === 'material') {
      entries.push({ change })
      continue
    }
    const note = applyUpdate(project, change, envelopeJobs)
    if (note) entries.push({ note })
  }
  for (const note of resolveClipEnvelopes(project, envelopeJobs)) entries.push({ note })

  const end = contentEndSec(project)
  if (end > LIMITS.durationSec) {
    throw new Error(`this edit would make the project ${end.toFixed(1)}s long; the limit is ${LIMITS.durationSec}s`)
  }

  // Decide every material delete before the first file is touched, against the
  // arrangement this batch leaves behind rather than the one on disk.
  const materialChanges = entries.filter((entry) => entry.change).map((entry) => entry.change)
  const deletes = materialChanges.length > 0
    ? planMaterialDeletes(project, await readMaterialIndex(workspaceRoot, project.id), materialChanges)
    : []
  let next = 0
  for (const entry of entries) {
    if (entry.change) entry.materialId = deletes[next++]
  }
  const noteFor = (entry) => entry.note ?? `删除素材「${entry.materialId}」`

  // The save comes first. A rejected write leaves every material on disk, and a
  // saved arrangement no longer points at what is about to go.
  const description = entries.map(noteFor).join('；')
  const generated = description.length <= 500 ? description : `批量修改 ${entries.length} 项，含删除素材 ${deletes.length} 项`
  await saveProject(workspaceRoot, project, { by: 'agent', note: args.note || generated })

  const applied = []
  const failed = []
  for (const entry of entries) {
    if (!entry.change) {
      applied.push(entry.note)
      continue
    }
    try {
      await deleteMaterial(workspaceRoot, project.id, entry.materialId)
      applied.push(noteFor(entry))
    } catch (error) {
      // The edit above is saved, so a file the system will not release must not
      // read as "the call failed": that would send the caller to re-apply a batch
      // whose clip and track deletes already happened. Name it and let one delete
      // be retried on its own.
      failed.push({ materialId: entry.materialId, error: error instanceof Error ? error.message : String(error) })
    }
  }
  const updated = await readProject(workspaceRoot, project.id)
  return {
    ok: true,
    mode: 'update',
    applied,
    ...(failed.length > 0 ? { failedDeletes: failed } : {}),
    ...(await projectSummary(workspaceRoot, updated)),
  }
}

async function runRender(workspaceRoot, args, exec) {
  const project = await readProject(workspaceRoot, args.projectId)
  const format = args.format || 'wav'
  const config = await readConfig()
  const defaultName = `${project.id}-${nowStamp()}.${format === 'mp4' ? 'mp4' : format}`
  const outputPath = resolveOutputPath({
    workspaceRoot,
    outputDir: config.output?.dir || outputDir(workspaceRoot),
    requested: args.output,
    defaultName,
  })

  const result = await exportProject({
    project,
    workspaceRoot,
    outputPath,
    format,
    signal: exec?.signal,
    // The first export of a draft measures the mix once and writes the number
    // into project.json; later exports reuse it (spec §10.2).
    freezeNormalize: true,
  })
  // The frozen gain is measured on the first export. Changing clip gains after
  // that makes it stale, and the mix can then clip — say so instead of leaving
  // the caller to notice a peak above 0 on its own.
  const clipping = Number(result.peakDb) > 0
  return {
    ok: true,
    mode: 'render',
    file: outputPath,
    relative: relativeToWorkspace(workspaceRoot, outputPath),
    format,
    durationSec: result.durationSec,
    peakDb: result.peakDb,
    rmsDb: result.rmsDb,
    clipping,
    warning: clipping
      ? `peak ${Number(result.peakDb).toFixed(1)} dBFS is above 0 — the mix clips. The normalization gain was measured on an earlier mix and is stale after the clip gains changed; lower the master fader (target:"project", field:"masterFaderDb") or the clip gains, then render again.`
      : null,
    trackCount: result.trackCount,
    clipCount: result.clipCount,
  }
}

export const projectToolDefinition = finalizeTool({
  name: 'anyaudio_project',
  description:
    'For existing scores use summary (compact or detail), structure (optional intent and section labels), edit_bars (cross-track edits with automatic performance), edit_notes (read or revise source notes of one clip by clipId), replace_material (swap one clip to another material while keeping mix). For any project use snapshot, snapshots, compare_versions and restore_snapshot. ' +
    'Manage a multitrack project. "create" returns projectId. "add_material" imports an external file and places its clip. Generated clips already in the project need no second import. "read" returns the arrangement, material levels, clip envelopes and stable identifiers; pass mixDetail:true for every clip\'s mix settings as the renderer hears them plus the bus and each track\'s audible state. "update" edits by identifier. Tracks group clips, while gain, pan, fades, envelopes and effects belong to clips. Clip envelopes have the optional shape {gainDb:[{timeSec,value}],pan:[{timeSec,value}]}: timeSec is seconds measured from the start of the clip on the timeline (0 to outSec-inSec, strictly increasing); gainDb value is dB relative to static gainDb (-60..24), pan value is relative to static pan (-2..2, final pan clamped to [-1,1]); linear interpolation, endpoint hold outside the points, an empty or omitted array has no effect. Set both at once with field:"envelopes" (value null clears all) or one channel with field:"envelopeGainDb"/"envelopePan" (value [] or null clears only that channel). Changing inSec/outSec re-cuts the curves against the final window of that batch (interpolated at both cut edges, endpoint-held outside), no matter in which order the changes are listed — moving both ends in one update is safe, and an explicit envelope set in the same update replaces that channel (validated against the final window) instead of being trimmed. "render" exports WAV or MP3, or MP4 when video is attached. ' +
    'Effect chains: "fx" on a clip or "masterFx" on the project is an ordered array of at most ' + MAX_FX_PER_CHAIN + ' effects. The array order is the processing order (each effect hears the output of the one before it), and setting the field replaces the whole chain rather than appending ([] or null clears it). Every field below is optional and takes the default shown unless marked required; a value outside its range is rejected, never clamped. ' +
    'eq: bands 1–' + MAX_EQ_BANDS + ' applied in series, 0 dB bands skipped; each {type peaking|lowshelf|highshelf (default peaking), freqHz 20–20000 Hz (default 1000), gainDb -24–24 dB (default 0), q 0.1–18 (default 1)}. ' +
    'compressor: thresholdDb -60–0 dB (default -18), ratio 1–20 (default 3), attackSec 0.001–1 s (default 0.01), releaseSec 0.01–2 s (default 0.12), kneeDb 0–40 dB (default 6), makeupDb -24–24 dB (default 0). ' +
    'limiter: ceilingDb -12–0 dB (default -1), releaseSec 0.01–2 s (default 0.08); instant attack. ' +
    'reverb: roomSize 0–1 (default 0.6), damping 0–1 (default 0.4), wet 0–1 (default 0.28), dry 0–1 (default 0.85), width 0–1 (default 0.8); a clip chain gets 2 s of tail to decay into. ' +
    'delay: timeSec 0.01–2 s (default 0.28), feedback 0–0.95 (default 0.3), wet 0–1 (default 0.22), dry 0–1 (default 0.85), pingPong boolean (default false); a clip chain gets 2 s of tail. ' +
    'duck: sourceTrackId (required, the track id whose level drives it), targetDb -40–0 dB (default -9), thresholdDb -60–0 dB (default -42), attackSec 0.001–1 s (default 0.12), releaseSec 0.01–2 s (default 0.4); the sidechain is the clips of that track with their gain, fades and gain envelope, without effects or pan. ' +
    'For a clip transpose without changing tempo or duration use one effect {type:"pitch",pitchSemitones:2,preserveTempo:true} for +2 semitones. Omit rate and preservePitch in this mode. Otherwise use the legacy speed controls: ' +
    'pitch: rate 0.25–4 (default 1), pitchSemitones -12–12 (default 0), preservePitch boolean (default false); rate is playback speed and a semitone is a 2^(1/12) speed step unless preservePitch keeps the pitch; a clip chain fits the result back into the clip length. ' +
    'Bus: export gain is normalizeGainDb + masterFaderDb, applied once and never re-normalised (normalizeGainDb is measured on the first export toward a ' + EXPORT_NORMALIZE_PEAK_DB + ' dBFS peak and then frozen, so update refuses it, while masterFaderDb is yours, -120–120 dB). masterFx runs after that sum, never before (or a bus limiter would be undone by the fader), holds at most ' + MAX_FX_PER_CHAIN + ' effects like every chain, and exists only on the project, never on a track. A clip runs trim, then gainDb, then fades (cosine; overlapping fades multiply), then fx in array order, then the gain envelope, then pan, then track mute/solo. ' +
    `Limits: ${LIMITS.tracks} tracks and ${LIMITS.durationSec / 60} minutes. Writes are validated and recorded in project history. `
      + 'A batch is decided before it is written: every change is validated first, including each material delete against the arrangement that batch leaves behind, and material files are removed only after the edit is saved — so a rejected change removes nothing, and one update may delete a clip and the material only that clip used. If a file cannot be removed the saved edit is kept and the reply names the material to retry.',
  parameters: {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: MODES, description: 'snapshot saves the committed project (name, optional note), snapshots lists IDs, compare_versions compares versionId with otherVersionId or current, restore_snapshot restores versionId after backing up current. Resolve drafts first.' },
      versionId: { type: 'string', description: 'ID from snapshots.' },
      intent: { type: 'string', description: 'structure: optional creative intent, empty string clears. review:true means check against changed arrangement.' },
      sections: { type:'array',description:'structure: add {name,bar,bars,note?} or patch by id. Bars are 1-based, bars is a length. Requires saved musicGrid.',
        items:{ type:'object',properties:{ id:{type:'string'}, name:{type:'string'}, bar:{type:'integer'}, bars:{type:'integer'}, note:{type:'string'} } } },
      removeSection:{ type:'string',description:'structure: remove label by ID or unique name. Audio unchanged.' },
      replaceSections:{ type:'boolean',description:'structure: clear previous labels before adding sections.' },
      section:{ type:'string',description:'summary: ID or unique section name instead of bar and bars.' },
      bar:{ type:'integer',description:'First bar, 1-based.' }, bars:{ type:'integer',description:'Length in whole bars.' },
      operation:{ type:'string',enum:['insert','delete','copy','replace','move','repeat'],description:'edit_bars: insert empty, delete closes gap, copy inserts before destination, replace overwrites equal length, move before original destination, repeat after source. Reperforms changed scores.' },
      toBar:{ type:'integer',description:'Destination bar before edit.' },
      toSection:{ type:'string',description:'Destination section ID or unique name instead of toBar.' },
      times:{ type:'integer',description:'Additional repeats, default 1, max 100.' },
      scope:{ type:'string',enum:['selected','all'],description:'Defaults to selected for trackIds/partNames, otherwise all. all shifts whole score and section labels. Use excludeTracks to leave inserted repeats empty on omitted parts.' },
      audioTracks:{ type:'array',items:{type:'string'},description:'Explicitly apply timeline cuts to unscored audio on these track IDs. Default keeps unscored audio fixed. Video always fixed.' },
      clipId:{ type:'string',description:'edit_notes or replace_material: one existing clip ID from read.' },
      materialId:{ type:'string',description:'replace_material: new material from this project. Keeps clip mix, position and trim unless inSec/outSec supplied. Original stays available.' },
      expectedMaterialId:{ type:'string',description:'edit_notes: previousMaterial from the read-only query, required to apply edits.' },
      partIndex:{ type:'integer',description:'edit_notes: original partIndex returned by query. Defaults to first available part.' },
      noteEdits:{ type:'array',description:'edit_notes: omit for paged source notes (offset/limit). Supply edits by original index to reperform this clip. MIDI pitch 0–127 for single notes, velocity 1–127 for instruments, lyric for singing. Times in source seconds plus projectOffsetSec.',
        items:{ type:'object',required:['index'],additionalProperties:false,properties:{ index:{type:'integer'},pitch:{type:'integer'},velocity:{type:'integer'},lyric:{type:'string'} } } },
      previewOnly:{ type:'boolean',description:'edit_bars/edit_notes/replace_material: plan without saving or performing.' },
      trackIds:{ type:'array',items:{ type:'string' }, description:'Limit to project track IDs.' },
      partNames:{ type:'array',items:{ type:'string' },description:'Limit to original score part names from summary.' },
      excludeTracks:{ type:'array',items:{ type:'string' },description:'Project track IDs to omit. For repeat/copy, changed includes tracks shifted to leave space. Check excludedTracks for copied:false.' },
      detail:{ type:'boolean',description:'summary: include clipped note events in project seconds, MIDI pitch and lyrics.' },
      offset:{ type:'integer',description:'summary: resume at nextOffset.' },
      limit:{ type:'integer',description:'summary: max note events, 1–200, default 60.' },
      otherVersionId: { type: 'string', description: 'Second historical ID, omit for current.' },
      projectId: { type: 'string', description: 'The project id. Required for every mode except create, and optional for read (omit to list projects).' },
      mixDetail: {
        type: 'boolean',
        description: 'read: also return the mix as the renderer hears it — every clip end and length, trim, gain, pan, fades, mute, envelopes and effect settings with defaults filled in, each track\'s audible state, and the bus (fader, frozen normalisation, bus chain, per-chain limits and signal order). Off by default so an ordinary read stays short.',
      },
      name: { type: 'string', description: 'Project name for create or version name for snapshot.' },
      sampleRate: { type: 'number', description: 'create: internal sample rate, default 48000.' },
      note: { type: 'string', description: 'A short human sentence recorded in the project history.' },
      sourcePath: { type: 'string', description: 'add_material: file to COPY into the project (original stays in place), relative to the workspace or absolute.' },
      kind: {
        type: 'string',
        enum: MATERIAL_KINDS,
        description: 'add_material: what this material is. Use "music-stem" for an individual instrument stem of a piece.',
      },
      trackName: { type: 'string', description: 'add_material: the track to place this clip on; created when it does not exist. Omit to only register the material.' },
      category: { type: 'string', enum: TRACK_CATEGORIES, description: 'add_material: the track category when the track is created.' },
      musicGrid: {
        type: 'object', additionalProperties: false,
        description: 'create: fixed project grid only. BPM counts quarters. offsetSec is bar 1 beat 1. Never retimes audio.',
        properties: {
          bpm: { type: 'number' },
          meter: { type: 'string', enum: METERS },
          offsetSec: { type: 'number' },
          division: { type: 'string', enum: DIVISIONS },
          snap: { type: 'boolean' }, display: { type: 'string', enum: ['time','bars','both'] },
        },
      },
      startBar: {
        type: 'object', required: ['bar'], additionalProperties: false,
        description: 'add_material: instead of startSec on a configured project. Bar 1 starts at offsetSec. Bar 0 is the preceding pickup. Beat starts at 1 and may be fractional. Beat uses the meter denominator.',
        properties: { bar: { type: 'integer' }, beat: { type: 'number' } },
      },
      startSec: { type: 'number', description: 'add_material: where the clip starts on the timeline, default 0.' },
      inSec: { type: 'number', description: 'add_material: the in point within the material, default 0.' },
      outSec: { type: 'number', description: 'add_material: the out point within the material, default the whole material.' },
      gainDb: { type: 'number', description: 'add_material: clip gain in dB.' },
      pan: { type: 'number', description: 'add_material: clip pan, -1 left to +1 right.' },
      fadeInSec: { type: 'number', description: 'add_material: fade-in length in seconds.' },
      fadeOutSec: { type: 'number', description: 'add_material: fade-out length in seconds.' },
      label: { type: 'string', description: 'add_material: the clip label shown on the timeline.' },
      changes: {
        type: 'array',
        description: 'update: the edits to apply, each addressing the project, a track or a clip by id.',
        items: {
          type: 'object',
          properties: {
            target: { type: 'string', enum: ['project', 'track', 'clip', 'material'], description: 'project: musicGrid (partial settings as in create, null clears), name, masterFaderDb or masterFx (no trackId needed). track: name, muted, solo, or "delete" to remove the whole track — a track is a grouping and has no volume, pan or effects of its own; set those on its clips. clip: startBar ({bar,beat} as in add_material), startSec, inSec, outSec, gainDb, pan, fadeInSec, fadeOutSec, muted, label, fx, envelopes ({gainDb?,pan?}, null clears both), envelopeGainDb or envelopePan ([] or null clears only that channel), or "delete" to remove that one clip. material: "delete" to remove a material file — refused while any clip still uses it.' },
            trackId: { type: 'string', description: 'Required for target:"track". For target:"clip" it may be left out: the clip id is unique across the project, so the host works out which track owns it.' },
            clipId: { type: 'string', description: 'Required for target:"clip".' },
            materialId: { type: 'string', description: 'Required for target:"material". mode:"read" lists every material id with its measured level and how many clips use it.' },
            field: { type: 'string', description: 'Field name on the target. For envelopes: "envelopes" (value {gainDb?,pan?} replaces both, null clears all) or "envelopeGainDb" / "envelopePan" (value [{timeSec,value}, ...] sets one channel, [] or null clears only that one). Units: timeSec = clip-local seconds 0..outSec-inSec strictly increasing; gainDb value = relative dB to clip gainDb (-60..24); pan value = relative pan to clip pan (-2..2, final pan clamped [-1,1]). Field "fx" replaces the whole effect chain — the array order is the processing order, at most ' + MAX_FX_PER_CHAIN + ' - and "masterFx" replaces the whole bus chain; see the effect reference in the tool description for every type, unit, range and default.' },
            value: {},
          },
          required: ['target', 'field'],
        },
      },
      format: { type: 'string', enum: ['wav', 'mp3', 'mp4'], description: 'render: the output format, default wav.' },
      output: { type: 'string', description: 'render: the output path; relative paths resolve against the workspace.' },
    },
    required: ['mode'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        mode: { type: 'string' },
        projectId: { type: 'string' },
        name: { type: 'string' },
        durationSec: { type: 'number' },
        folder: { type: 'string' },
        file: { type: 'string' },
        relative: { type: 'string' },
        format: { type: 'string' },
        peakDb: { type: 'number' },
        rmsDb: { type: 'number' },
        clipping: { type: 'boolean' },
        warning: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        tracks: { type: 'array', items: { type: 'object', additionalProperties: true } },
        materials: { type: 'array', items: { type: 'object', additionalProperties: true } },
        projects: { type: 'array', items: { type: 'object', additionalProperties: true } },
        applied: { type: 'array', items: { type: 'string' } },
        failedDeletes: { type: 'array', items: { type: 'object', additionalProperties: true } },
        mix: { type: 'object', additionalProperties: true },
        // `null` is a real answer here, not a missing field: importing a picture
        // that carries no audio stream legitimately produces no material and no
        // clip. Declaring only `object` made the host reject the whole call with
        // "returned invalid output: value.clip must be an object" — on exactly the
        // path I-05 sends people down to get a finished MP4. The host's schema
        // subset does not accept type arrays, so the nullable form is oneOf.
        clip: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
        material: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }] },
      },
    },
    render: textRenderer((_args, value) => {
      if (VERSION_MODES.includes(value.mode) || MUSIC_MODES.includes(value.mode)) return JSON.stringify(value)
      if (value.mode === 'render') {
        return [
          `Rendered ${Number(value.durationSec).toFixed(2)}s of ${value.trackCount} tracks (${value.clipCount} clips) → ${value.relative || value.file}`,
          `peak ${Number(value.peakDb).toFixed(1)} dBFS, RMS ${Number(value.rmsDb).toFixed(1)} dBFS`,
          value.clipping ? `⚠ ${value.warning}` : null,
          'The clip bay shows saved edits. Use edit_notes for local changes, replace_material to keep clip mixing, or edit_bars for scored sections. Select checks suited to the change.',
        ].filter(Boolean).join('\n')
      }
      if (value.mode === 'create') {
        return [
          `Created project "${value.name}" (${value.projectId}) in ${value.folder}`,
          'Add material with mode "add_material", or let anyaudio_music / anyaudio_tts / anyaudio_sfx place what they generate on their own tracks.',
          // "give each generated file its own track" used to sit here, and it is
          // what split eleven narration lines across eleven tracks in the session
          // that prompted this: the first thing an agent reads after creating a
          // project told it to do exactly that. Tracks follow what the person will
          // want to move — one per stem, one per voice, one per ambience/foley
          // family — not one per file.
          'Put each instrument stem on its own track, keep every line of one voice on a single narration track (a second voice gets a second track), and keep ambience apart from foley. Do not open a track per sentence.',
          'See the "anyaudio" skill for placement and editing. Read before changes and never modify unrelated clips.',
          // The one sentence that has to arrive with the project itself: a
          // material is measured when it lands, and rebalancing is a clip field,
          // not a second render (improvement plan 03, I-42).
          'Every material is measured as it enters the project (peakDb / rmsDb in the material index, shown by mode:"read"). To change the balance, set the clip gain (target:"clip", field:"gainDb") — changing a clip never re-renders the material, so do not re-generate what is already here.',
          // The configured narration engine is invisible to the Agent until it
          // runs a TTS call, and by then it has already chosen one. Naming it
          // here is the difference between "leave it out" and "guess the engine
          // and override the person's setting" (improvement plan 04).
          value.narration
            ? `Narration default right now: ${value.narration.label} (${value.narration.provider}) with voice ${value.narration.voice} [${value.narration.voiceId}]. Leave provider and voice out unless the person asked for a particular engine or voice — passing them overrides this setting.`
            : null,
        ].filter(Boolean).join('\n')
      }
      if (value.mode === 'add_material') {
        const summary = `Project now has ${value.tracks.length} tracks, ${Number(value.durationSec).toFixed(2)}s long.`
        // With a picture in the project, render can produce the finished file.
        // Saying it here matters: without this sentence the way to a finished
        // MP4 looked like a separate ffmpeg run, so an agent took that route and
        // left the project describing an arrangement nobody could watch (I-05).
        const pictureNote = value.video?.path
          ? `The project now has a picture (${value.tracks.length} tracks, ${Number(value.durationSec).toFixed(2)}s). Check sync when exporting video.`
          : null
        if (value.silent) {
          return [
            'The picture was imported as a reference picture, but it has no audio stream, so there is no soundtrack material to place.',
            ...(pictureNote ? [pictureNote] : []),
            summary,
          ].join('\n')
        }
        const lines = [
          `Added ${value.material.kind} material ${value.material.id} (${Number(value.material.durationSec).toFixed(2)}s)`,
        ]
        if (value.clip) lines.push(`Placed it on "${value.clip.trackName}" at ${Number(value.clip.startSec).toFixed(2)}s`)
        else lines.push('It is registered but not placed on a track.')
        lines.push(pictureNote ?? summary)
        return lines.join('\n')
      }
      if (value.mode === 'update') {
        const lines = [`Applied ${value.applied.length} change(s):`, ...value.applied.map((note) => `- ${note}`)]
        const failed = value.failedDeletes ?? []
        if (failed.length > 0) {
          lines.push(
            `⚠ The edit above is saved, but ${failed.length} material file(s) could not be removed:`,
            ...failed.map((row) => `- ${row.materialId}: ${row.error}`),
            'Do not resend the whole batch — its track and clip changes are already on disk. Retry only the delete with target:"material", field:"delete", materialId:"...".',
          )
        }
        return lines.join('\n')
      }
      if (Array.isArray(value.projects)) {
        if (value.projects.length === 0) return 'This workspace has no clip bay projects yet.'
        return ['Projects:', ...value.projects.map((row) => `- ${row.name} (${row.id}), ${row.trackCount} tracks`)].join('\n')
      }
      const lines = [
        `Project "${value.name}" (${value.projectId}), ${Number(value.durationSec).toFixed(2)}s`,
        ...(value.musicGrid ? ['Grid: ' + JSON.stringify(value.musicGrid)] : []),
        `Tracks (${value.tracks.length} of ${LIMITS.tracks}):`,
      ]
      if (value.draft) {
        lines.push('Note: the clip bay has unsaved changes (project.draft.json); the arrangement below is the last saved one. Ask before assuming the person wants those changes kept.')
      }
      for (const track of value.tracks) {
        const clips = track.clips ?? []
        // The id comes first because it is the only handle a caller has: without
        // it the reply names a track the Agent cannot address, so renaming,
        // muting or deleting one was impossible even though `update` supports all
        // three (measured on a real session: the Agent read the project, saw
        // "旁白 · 晓晓 · 晓晓", wrote "read 返回轨道名但无 id", and gave up).
        const trackDetail = track.audible === undefined
          ? ''
          : `, ${track.audible ? 'audible' : 'silent'}, ${track.audibleClipCount}/${track.clipCount} clips unmuted`
        lines.push(`- ${track.id} "${track.name}" [${track.category}]${track.muted ? ' (muted)' : ''}${track.solo ? ' (solo)' : ''} ${clips.length ? `(${clips.length} clips)` : '(empty)'}${trackDetail}`)
        for (const item of clips) {
          const end = Number(item.startSec) + (Number(item.outSec) - Number(item.inSec))
          // The gain is reported for the same reason: a change is absolute, not
          // relative, so an Agent that cannot see the current value has to
          // overwrite it — and would silently undo a level the person set in the
          // clip bay by hand.
          const gain = Number(item.gainDb) || 0
          lines.push(`    ${item.id} "${item.label}" ${Number(item.startSec).toFixed(2)}–${end.toFixed(2)}s${item.startBar ? ` (bar ${item.startBar.bar}, beat ${item.startBar.beat})` : ''}, gain ${gain >= 0 ? '+' : ''}${gain.toFixed(1)} dB, material ${item.material}`)
          const envParts = []
          if (item.envelopes?.gainDb?.length) envParts.push(`gainDb ${JSON.stringify(item.envelopes.gainDb)}`)
          if (item.envelopes?.pan?.length) envParts.push(`pan ${JSON.stringify(item.envelopes.pan)}`)
          if (envParts.length > 0) {
            lines.push(`      envelopes (timeSec: seconds from clip start, 0 to outSec-inSec = 0–${(Number(item.outSec) - Number(item.inSec)).toFixed(3)}s; gainDb value: dB relative to static gainDb, -60..24; pan value: relative to static pan, -2..2, final pan clamped [-1,1]; linear interp, endpoint hold outside points, empty = no effect): ${envParts.join('; ')}`)
          }
          if (item.mix) {
            const mix = item.mix
            lines.push(`      mix: position ${Number(item.startSec).toFixed(2)}s, ends ${mix.endSec.toFixed(2)}s, trim ${mix.inSec.toFixed(2)}–${mix.outSec.toFixed(2)}s (length ${mix.lengthSec.toFixed(2)}s), pan ${mix.pan.toFixed(2)}, fade in ${mix.fadeInSec.toFixed(2)}s / out ${mix.fadeOutSec.toFixed(2)}s, ${mix.muted ? 'muted' : 'unmuted'}`)
            lines.push(`      fx: ${mix.fx.length === 0 ? 'none' : mix.fx.map((fx) => JSON.stringify(fx)).join(' → ')}`)
          }
        }
      }
      if (value.mix) {
        const mix = value.mix
        const chain = mix.masterFx.length === 0 ? 'none' : mix.masterFx.map((fx) => fx.type).join(' → ')
        const normalize = mix.normalizeFrozen
          ? `frozen at ${Number(mix.normalizeGainDb).toFixed(2)} dB toward a ${Number(mix.normalizeTargetDb).toFixed(1)} dBFS peak`
          : `not measured yet; the first export freezes it toward a ${Number(mix.normalizeTargetDb).toFixed(1)} dBFS peak`
        lines.push(`Bus: master fader ${Number(mix.masterFaderDb).toFixed(1)} dB + normalize ${Number(mix.normalizeGainDb).toFixed(1)} dB (${normalize}) = ${Number(mix.appliedGainDb).toFixed(1)} dB, then master chain: ${chain}`)
        if (mix.masterFx.length > 0) lines.push(`  master fx: ${mix.masterFx.map((fx) => JSON.stringify(fx)).join(' → ')}`)
        lines.push(`Signal order: ${mix.signalOrder.join(' → ')}`)
        lines.push(`FX limits: ${mix.fxLimits.perChain} effects per chain, ${mix.fxLimits.eqBands} EQ bands, project rate ${mix.sampleRate} Hz; a value outside its range is rejected, not clamped.`)
      }
      if (value.tracks.some((track) => (track.clips ?? []).some((item) => item.envelopes?.gainDb?.length || item.envelopes?.pan?.length))) {
        lines.push('Envelope edits: target:"clip" with field:"envelopes" (replaces {gainDb?,pan?}, value null clears both) or field:"envelopeGainDb" / "envelopePan" (one channel; value [] or null clears only that channel). Changing inSec/outSec re-cuts the curves to the final window of that update (both ends may move together, in any order); an explicit envelope set in the same update wins for the channels it names and is validated against that final length.')
      }
      if (value.video) lines.push(`Video: ${value.video.path} (${Number(value.video.durationSec).toFixed(2)}s)`)
      const materials = value.materials ?? []
      if (materials.length > 0) {
        // The material list is the ledger the mix reads (I-37) and the place an
        // orphan finally becomes visible (I-40): before this, 34 of one
        // project's 46 materials were 398 MB nobody could see or remove.
        const orphans = materials.filter((material) => !material.referencedBy)
        const level = (material) => (material.rmsDb === null || material.rmsDb === undefined
          ? 'level unknown'
          : `${Number(material.rmsDb).toFixed(1)} dBFS RMS`)
        lines.push(`Materials (${materials.length}, ${orphans.length} unused):`)
        for (const material of materials) {
          const used = material.referencedBy ? `${material.referencedBy} clip${material.referencedBy === 1 ? '' : 's'}` : 'unused'
          lines.push(`- ${material.id} [${material.kind}] ${Number(material.durationSec).toFixed(2)}s, ${level(material)}, ${used}${material.source ? `, ${material.source}` : ''}`)
        }
        if (orphans.length > 0) {
          lines.push(`Remove unused material with mode:"update", target:"material", field:"delete", materialId:"..." — ${orphans.map((material) => material.id).join(', ')}`)
        }
      }
      return lines.join('\n')
    }),
  },
  execute: async (args, exec) => {
    const mode = args?.mode
    if (!MODES.includes(mode)) throw new Error(`unknown mode "${mode}"; use one of ${MODES.join(', ')}`)
    const workspaceRoot = await requireWorkspace(exec)
    if (['edit_bars','edit_notes','replace_material'].includes(mode)) return { ok:true,mode,...await editArrangement(workspaceRoot,args.projectId,args,exec) }
    if (MUSIC_MODES.includes(mode)) return { ok:true, mode, ...await composition(workspaceRoot,args.projectId,args) }
    if (VERSION_MODES.includes(mode)) return { ok: true, mode, ...await versions(workspaceRoot,args.projectId,args) }
    switch (mode) {
      case 'create': return runCreate(workspaceRoot, args)
      case 'add_material': return runAddMaterial(workspaceRoot, args, exec)
      case 'read': return runRead(workspaceRoot, args)
      case 'update': return runUpdate(workspaceRoot, args)
      case 'render': return runRender(workspaceRoot, args, exec)
      default: throw new Error(`unknown mode "${mode}"`)
    }
  },
})

export function registerProjectTool(ctx) {
  return ctx.tools.register(projectToolDefinition)
}
