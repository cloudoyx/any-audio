/**
 * The ears' sound check-up: what a saved project, a clip, a track or a file
 * actually sounds like, measured rather than guessed.
 *
 * Four rules shape this module.
 *
 * 1. It analyses what the person hears, from the committed arrangement. A saved
 *    project is rendered by the same renderer the export uses, so clip trims,
 *    start offsets, speed/pitch effects, clip and master chains, mute and solo
 *    all apply. The unsaved draft is never substituted for project.json; when
 *    one exists the report says so instead.
 * 2. It never writes to the project. Rendering is a pure function of the project
 *    file, and everything this module writes goes into a job folder.
 * 3. Every number carries its origin and its unit. Loudness is LUFS by
 *    BS.1770-4; loudness range (LRA) is the EBU Tech 3342 spread of the gated
 *    short-term distribution; RMS is reported separately as a level reference,
 *    because the two are not interchangeable.
 * 4. Reading a source is split in two: describing it is cheap (project file,
 *    file stats), decoding is expensive. That split is what lets a follow-up
 *    question about a sub-range be answered from the stored report instead of
 *    rendering the project again.
 */
import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readSync, statSync as statSyncNative } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { parseWav } from './wav.js'
import { measureChannels, estimateTruePeak, findSilenceRuns, findTransients, describeChannels } from './loudness.js'
import { renderProject } from '../project/render.js'
import { contentEndSec } from '../project/schema.js'
import { readProject, readMaterialIndex, readDraft, projectExists } from '../project/store.js'
import { findFfmpeg, runFfmpeg } from '../tools/shared.js'

// Version 2 adds the EBU Tech 3342 loudness range. A version-1 report cannot
// answer for it, so it is re-measured instead of being handed back as current.
export const CHECKUP_VERSION = 2
export const MAX_ANALYZE_SEC = 15 * 60
export const MIN_RANGE_SEC = 0.05
const NATIVE_FORMATS = new Set(['.wav'])

export class CheckupError extends Error {
  constructor(message, { code = 'CHECKUP_FAILED', hint } = {}) {
    super(message)
    this.name = 'CheckupError'
    this.code = code
    this.hint = hint
  }
}

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return null
  const factor = Math.pow(10, digits)
  return Math.round(value * factor) / factor
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

async function fileIdentity(path) {
  try {
    const info = await stat(path)
    return { path, size: info.size, mtimeMs: Math.round(info.mtimeMs) }
  } catch {
    return null
  }
}

function isDirectory(path) {
  try {
    return statSyncNative(path).isDirectory()
  } catch {
    return false
  }
}

/** The saved project a call points at, from an id or from a folder/file path. */
export function projectIdFromInput(workspaceRoot, input) {
  const raw = String(input ?? '').trim()
  if (!raw) return null
  const absolute = isAbsolute(raw) ? raw : resolve(workspaceRoot, raw)
  if (basename(absolute) === 'project.json') return basename(dirname(absolute)) || null
  if (isDirectory(absolute) && existsSync(join(absolute, 'project.json'))) return basename(absolute) || null
  return null
}

/**
 * Which tracks and clips a request means.
 *
 * Ids are matched first, then names, so an agent that only read the project
 * summary can still name a track the person called "主唱". An unknown id is an
 * error rather than a silent "analyse everything": analysing the whole mix when
 * one clip was asked for is exactly the confusion this feature exists to end.
 */
export function selectProjectParts(project, { tracks = [], clips = [] } = {}) {
  const wantedTracks = Array.isArray(tracks) ? tracks.map((value) => String(value).trim()).filter(Boolean) : []
  const wantedClips = Array.isArray(clips) ? clips.map((value) => String(value).trim()).filter(Boolean) : []
  const allTracks = project.tracks ?? []
  const chosenTrackIds = new Set()
  const unknown = []

  for (const wanted of wantedTracks) {
    const found = allTracks.find((track) => track.id === wanted)
      ?? allTracks.find((track) => typeof track.name === 'string' && track.name.trim() === wanted)
    if (found) chosenTrackIds.add(found.id)
    else unknown.push(wanted)
  }
  const chosenClipIds = new Set()
  for (const wanted of wantedClips) {
    let found = null
    for (const track of allTracks) {
      const item = (track.items ?? []).find((entry) => entry.id === wanted)
      if (item) {
        found = { track, item }
        break
      }
    }
    if (found) {
      chosenClipIds.add(found.item.id)
      chosenTrackIds.add(found.track.id)
    } else {
      unknown.push(wanted)
    }
  }
  if (unknown.length) {
    const trackList = allTracks.map((track) => `${track.name}(${track.id})`).join('、') || '无'
    const clipList = allTracks
      .flatMap((track) => (track.items ?? []).map((item) => `${item.label || item.id}(${item.id})`))
      .join('、') || '无'
    throw new CheckupError(
      `这个工程里找不到：${unknown.join('、')}。可用轨道：${trackList}；可用片段：${clipList}。`,
      { code: 'UNKNOWN_TARGET' },
    )
  }

  const trackSelection = chosenTrackIds.size
    ? allTracks.filter((track) => chosenTrackIds.has(track.id))
    : allTracks
  const clipMode = chosenClipIds.size > 0
  return {
    tracks: trackSelection.map((track) => ({
      ...track,
      items: clipMode ? (track.items ?? []).filter((item) => chosenClipIds.has(item.id)) : (track.items ?? []),
    })),
    clipMode,
    trackIds: trackSelection.map((track) => track.id),
    clipIds: [...chosenClipIds],
    explicitTracks: chosenTrackIds.size > 0,
    explicitClips: clipMode,
  }
}

/**
 * A copy of the project that renders only the requested part.
 *
 * The original is not modified. Ids, mute and solo, effects and start offsets all
 * survive, so the render answers "what does this part sound like in this
 * project" rather than "what would it sound like on its own".
 */
export function deriveProjectForParts(project, selection) {
  return {
    ...project,
    tracks: selection.tracks.map((track) => ({ ...track, items: track.items.map((item) => ({ ...item })) })),
  }
}

function clampRange(range, durationSec, { originLabel }) {
  if (!range) return { fromSec: 0, toSec: round(durationSec, 3), clamped: false }
  const from = Number(range.startSec ?? range.fromSec)
  const to = Number(range.endSec ?? range.toSec)
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    throw new CheckupError('range 需要 startSec 和 endSec 两个秒数，例如 {"startSec":34,"endSec":36}。', { code: 'BAD_RANGE' })
  }
  if (from < 0) throw new CheckupError('range.startSec 不能是负数。', { code: 'BAD_RANGE' })
  if (to <= from) throw new CheckupError(`range 的结束（${to}s）必须晚于开始（${from}s）。`, { code: 'BAD_RANGE' })
  if (to - from < MIN_RANGE_SEC) {
    throw new CheckupError(`要分析的区间只有 ${round(to - from, 3)} 秒，太短；至少 ${MIN_RANGE_SEC} 秒。`, { code: 'BAD_RANGE' })
  }
  if (from >= durationSec) {
    throw new CheckupError(`range 起点 ${from}s 超出了${originLabel}的长度 ${round(durationSec, 2)}s。`, { code: 'BAD_RANGE' })
  }
  const clamped = to > durationSec
  return {
    fromSec: round(from, 3),
    toSec: round(Math.min(to, durationSec), 3),
    clamped,
    requestedToSec: clamped ? round(to, 3) : null,
  }
}

/**
 * Decode only the wanted part of a WAV file.
 *
 * Parsing an hour-long WAV allocates the whole thing; reading the data chunk's
 * byte range keeps a long file's cost proportional to the range asked for.
 * Header chunks are copied verbatim, so every encoding the parser understands
 * still decodes.
 */
export async function readWavWindow(path, { fromSec = 0, toSec = null } = {}) {
  const size = statSyncNative(path).size
  const headerLength = Math.min(size, 512 * 1024)
  const header = Buffer.alloc(headerLength)
  const fd = openSync(path, 'r')
  try {
    readSync(fd, header, 0, headerLength, 0)
    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
      throw new CheckupError('这不是有效的 WAV 文件（缺少 RIFF/WAVE 头）。', { code: 'BAD_AUDIO' })
    }
    let offset = 12
    let formatChunk = null
    let dataChunk = null
    while (offset + 8 <= headerLength) {
      const id = header.toString('ascii', offset, offset + 4)
      const length = header.readUInt32LE(offset + 4)
      if (id === 'fmt ') formatChunk = header.subarray(offset, offset + 8 + length)
      if (id === 'data') {
        dataChunk = { offset: offset + 8, declaredSize: length }
        break
      }
      offset += 8 + length + (length % 2)
    }
    if (!formatChunk || !dataChunk) throw new CheckupError('WAV 文件缺少 fmt 或 data 段。', { code: 'BAD_AUDIO' })
    const channels = formatChunk.readUInt16LE(10)
    const sampleRate = formatChunk.readUInt32LE(12)
    const bits = formatChunk.readUInt16LE(22) || (formatChunk.length >= 22 ? formatChunk.readUInt16LE(6) * 8 : 16)
    const frameSize = Math.max(1, Math.round(bits / 8) * channels)
    const available = Math.max(0, Math.min(dataChunk.declaredSize, size - dataChunk.offset))
    const totalFrames = Math.floor(available / frameSize)
    const startFrame = Math.max(0, Math.min(totalFrames, Math.round(fromSec * sampleRate)))
    const endFrame = toSec === null
      ? totalFrames
      : Math.max(startFrame, Math.min(totalFrames, Math.round(toSec * sampleRate)))
    if (startFrame === 0 && endFrame === totalFrames) {
      return { ...parseWav(await readFile(path)), totalFrames, totalDurationSec: totalFrames / sampleRate }
    }
    const byteOffset = dataChunk.offset + startFrame * frameSize
    const byteLength = Math.max(0, (endFrame - startFrame) * frameSize)
    const body = Buffer.alloc(byteLength)
    if (byteLength > 0) readSync(fd, body, 0, byteLength, byteOffset)
    const headerOut = Buffer.alloc(12 + formatChunk.length + 8)
    headerOut.write('RIFF', 0, 'ascii')
    headerOut.writeUInt32LE(headerOut.length - 8 + byteLength, 4)
    headerOut.write('WAVE', 8, 'ascii')
    formatChunk.copy(headerOut, 12)
    headerOut.write('data', 12 + formatChunk.length, 'ascii')
    headerOut.writeUInt32LE(byteLength, 12 + formatChunk.length + 4)
    const wav = parseWav(Buffer.concat([headerOut, body]))
    return { ...wav, totalFrames, totalDurationSec: totalFrames / sampleRate }
  } finally {
    closeSync(fd)
  }
}

function ffprobeFor(ffmpeg) {
  const command = ffmpeg?.command
  if (!command) return null
  if (!isAbsolute(command) && !command.includes('/') && !command.includes('\\')) return 'ffprobe'
  const extension = extname(command)
  const candidate = join(dirname(command), `ffprobe${extension}`)
  return existsSync(candidate) ? candidate : null
}

async function probeDurationSec(source, ffmpeg) {
  const probe = ffprobeFor(ffmpeg)
  if (!probe) return null
  try {
    const { stdout } = await runFfmpeg(
      probe,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', source],
      { timeoutMs: 30000 },
    )
    const seconds = Number(JSON.parse(stdout)?.format?.duration)
    return Number.isFinite(seconds) && seconds > 0 ? seconds : null
  } catch {
    return null
  }
}

async function decodeWithFfmpeg({ source, fromSec, toSec, scratchDir, ffmpeg }) {
  const command = ffmpeg?.command ?? 'ffmpeg'
  const target = join(scratchDir, 'decoded.wav')
  const args = ['-y', '-hide_banner', '-loglevel', 'error']
  if (fromSec > 0) args.push('-ss', String(round(fromSec, 3)))
  if (Number.isFinite(toSec)) args.push('-t', String(round(toSec - fromSec, 3)))
  args.push('-i', source, '-vn', '-c:a', 'pcm_f32le', target)
  try {
    await runFfmpeg(command, args, {})
  } catch (error) {
    throw new CheckupError(`ffmpeg 读不了这个文件：${error.message}`, { code: 'DECODE_FAILED' })
  }
  return parseWav(await readFile(target))
}

/**
 * Describe one side of an analysis without decoding it.
 *
 * This is the cheap half: a project file, its material files' stats, and the
 * selection. Everything the report needs to say "what exactly was listened to"
 * is decided here and travels with the signal.
 */
export async function describeSource({
  workspaceRoot, input, project: requestedProject, tracks = [], clips = [], materials = [], role = 'main', ffmpeg = null,
} = {}) {
  const projectId = requestedProject
    ? String(requestedProject).trim()
    : projectIdFromInput(workspaceRoot, input)

  // A material is the file as it came in: no trim, gain, fades or effects. That
  // is what makes "original vs processed" answerable instead of assumed.
  if (materials.length) {
    if (!projectId) throw new CheckupError('听素材需要同时给出 project（素材属于某个工程）。', { code: 'BAD_PROJECT' })
    if (materials.length > 1) {
      throw new CheckupError('一次只能听一个素材：多个素材叠在一起并不等于它们在这首歌里的样子。', { code: 'BAD_TARGET' })
    }
    if (!(await projectExists(workspaceRoot, projectId))) {
      throw new CheckupError(`找不到已保存的工程「${projectId}」。`, { code: 'PROJECT_NOT_FOUND' })
    }
    const project = await readProject(workspaceRoot, projectId)
    const index = await readMaterialIndex(workspaceRoot, projectId)
    const wanted = String(materials[0]).trim()
    const entry = (index.materials ?? []).find((row) => row.id === wanted)
      ?? (index.materials ?? []).find((row) => row.file === wanted || basename(row.file ?? '') === wanted)
    if (!entry) {
      throw new CheckupError(
        `这个工程里没有素材「${wanted}」。可用素材：${(index.materials ?? []).map((row) => row.id).join('、') || '无'}。`,
        { code: 'UNKNOWN_TARGET' },
      )
    }
    const path = join(workspaceRoot, '.anyaudio', 'projects', projectId, 'materials', basename(entry.file))
    let identity
    try {
      identity = await stat(path)
    } catch {
      throw new CheckupError(`素材 ${entry.id} 的文件不在了：${entry.file}。`, { code: 'INPUT_NOT_FOUND' })
    }
    const extension = extname(path).toLowerCase()
    const native = NATIVE_FORMATS.has(extension)
    const totalDurationSec = native ? (await readWavWindow(path, {})).totalDurationSec : await probeDurationSec(path, ffmpeg)
    return {
      role,
      origin: 'material',
      label: `工程《${project.name}》的素材 ${entry.label || entry.id}（原始文件）`,
      timeOrigin: 'file',
      timeOriginLabel: '素材秒（0 = 这个素材文件的开头，不是工程时间）',
      material: {
        id: entry.id,
        file: entry.file,
        kind: entry.kind,
        durationSec: entry.durationSec,
        projectId,
      },
      project: {
        id: projectId,
        name: project.name,
        modifiedAt: project.modifiedAt,
        hasDraft: false,
        totalTracks: (project.tracks ?? []).length,
        selection: { trackIds: [], clipIds: [], explicitTracks: false, explicitClips: false, clipStartSec: null, clipEndSec: null },
        tracks: (project.tracks ?? []).map((track) => ({
          id: track.id, name: track.name, category: track.category,
          muted: track.muted === true, solo: track.solo === true, audible: false,
          clips: (track.items ?? []).filter((item) => !item.muted).length,
        })),
        soloActive: false,
      },
      file: { name: entry.label || basename(path), path, extension, native, size: identity.size },
      sourceVersion: {
        kind: 'material',
        projectId,
        materialId: entry.id,
        path,
        size: identity.size,
        mtimeMs: Math.round(identity.mtimeMs),
      },
      parts: null,
      totalDurationSec,
    }
  }

  if (requestedProject || projectId) {
    if (!projectId) throw new CheckupError('project 需要一个已保存工程的 id。', { code: 'BAD_PROJECT' })
    if (!(await projectExists(workspaceRoot, projectId))) {
      throw new CheckupError(
        `找不到已保存的工程「${projectId}」。先用 anyaudio_project 的 read 看有哪些工程 id。`,
        { code: 'PROJECT_NOT_FOUND' },
      )
    }
    const project = await readProject(workspaceRoot, projectId)
    const selection = selectProjectParts(project, { tracks, clips })
    const draft = await readDraft(workspaceRoot, projectId)
    const anySolo = (selection.tracks ?? []).some((track) => track.solo === true)
    const projectFile = join(workspaceRoot, '.anyaudio', 'projects', projectId, 'project.json')
    const identity = await fileIdentity(projectFile)
    const index = await readMaterialIndex(workspaceRoot, projectId)
    const materialIds = new Set(selection.tracks.flatMap((track) => track.items.map((item) => item.material)))
    const materials = []
    for (const entry of (index.materials ?? []).filter((row) => materialIds.has(row.id))) {
      materials.push({ id: entry.id, ...(await fileIdentity(join(workspaceRoot, '.anyaudio', 'projects', projectId, 'materials', entry.file))) })
    }
    const arrangementHash = sha256(JSON.stringify({
      tracks: selection.tracks.map((track) => ({
        id: track.id,
        muted: track.muted === true,
        solo: track.solo === true,
        items: track.items.map((item) => ({
          id: item.id, material: item.material, startSec: item.startSec,
          inSec: item.inSec, outSec: item.outSec, gainDb: item.gainDb, pan: item.pan,
          fadeInSec: item.fadeInSec, fadeOutSec: item.fadeOutSec, muted: item.muted === true,
          fx: item.fx ?? null,
        })),
      })),
      masterFaderDb: project.masterFaderDb,
      normalizeGainDb: project.normalizeGainDb,
      masterFx: project.masterFx ?? null,
      sampleRate: project.sampleRate,
    }))
    const clipStarts = selection.tracks.flatMap((track) => track.items.map((item) => item.startSec))
    const clipEnds = selection.tracks.flatMap((track) => track.items.map((item) => item.startSec + (item.outSec - item.inSec)))
    return {
      role,
      origin: 'project',
      label: selection.explicitClips
        ? `工程《${project.name}》的 ${selection.clipIds.length} 个片段`
        : selection.explicitTracks
          ? `工程《${project.name}》选中的 ${selection.tracks.length} 轨`
          : `工程《${project.name}》全混`,
      timeOrigin: 'project',
      timeOriginLabel: '工程秒（0 = 工程时间轴开头，与剪辑台一致）',
      project: {
        id: project.id,
        name: project.name,
        modifiedAt: project.modifiedAt,
        hasDraft: Boolean(draft),
        draftModifiedAt: draft?.modifiedAt ?? null,
        totalTracks: (project.tracks ?? []).length,
        selection: {
          trackIds: selection.trackIds,
          clipIds: selection.clipIds,
          explicitTracks: selection.explicitTracks,
          explicitClips: selection.explicitClips,
          clipStartSec: clipStarts.length ? round(Math.min(...clipStarts), 3) : null,
          clipEndSec: clipEnds.length ? round(Math.max(...clipEnds), 3) : null,
        },
        tracks: (project.tracks ?? []).map((track) => ({
          id: track.id,
          name: track.name,
          category: track.category,
          muted: track.muted === true,
          solo: track.solo === true,
          audible: anySolo ? track.solo === true : track.muted !== true,
          clips: (track.items ?? []).filter((item) => !item.muted).length,
        })),
        soloActive: anySolo,
      },
      sourceVersion: {
        kind: 'saved-project',
        projectId: project.id,
        projectModifiedAt: project.modifiedAt,
        projectFileMtimeMs: identity?.mtimeMs ?? null,
        arrangementHash,
        materials,
      },
      parts: selection,
      // Known without rendering, so an impossible range is refused before the
      // expensive step and before any stored answer is considered.
      totalDurationSec: (() => {
        const end = contentEndSec(project)
        return end > 0 ? round(end, 3) : null
      })(),
    }
  }

  const raw = String(input ?? '').trim()
  if (!raw) {
    throw new CheckupError('需要 input（音频文件路径）、project（已保存工程 id）或 materials（工程素材 id）之一。', { code: 'INPUT_REQUIRED' })
  }
  const source = isAbsolute(raw) ? raw : resolve(workspaceRoot, raw)
  let identity
  try {
    identity = await stat(source)
  } catch {
    throw new CheckupError(`找不到要听的音频文件：${raw}`, { code: 'INPUT_NOT_FOUND' })
  }
  if (!identity.isFile()) throw new CheckupError(`${raw} 不是文件。`, { code: 'INPUT_NOT_FOUND' })
  const extension = extname(source).toLowerCase()
  const native = NATIVE_FORMATS.has(extension)
  let totalDurationSec = null
  if (native) totalDurationSec = (await readWavWindow(source, {})).totalDurationSec
  else totalDurationSec = await probeDurationSec(source, ffmpeg)
  return {
    role,
    origin: 'file',
    label: `本地文件 ${basename(source)}`,
    timeOrigin: 'file',
    timeOriginLabel: '文件秒（0 = 这个文件的开头）',
    file: {
      name: basename(source),
      path: source,
      extension,
      native,
      size: identity.size,
    },
    sourceVersion: {
      kind: 'file',
      path: source,
      size: identity.size,
      mtimeMs: Math.round(identity.mtimeMs),
    },
    parts: null,
    totalDurationSec,
  }
}

/**
 * Decode a described source over the requested range.
 *
 * For a project this renders the arrangement (the only honest way to hear the
 * trims, effects and offsets); for a file it decodes just the window.
 */
export async function decodeSource(described, { workspaceRoot, range = null, scratchDir, ffmpeg = null, signal } = {}) {
  if (described.origin === 'project') {
    const project = await readProject(workspaceRoot, described.project.id)
    const derived = deriveProjectForParts(project, described.parts)
    let rendered
    try {
      rendered = await renderProject({ project: derived, workspaceRoot, signal })
    } catch (error) {
      // Every track silenced (muted, or excluded by another track's solo) is a
      // real answer to "listen to this", not a failure: measure the silence and
      // say why it is silent.
      if (/project is empty/i.test(error.message)) {
        throw new CheckupError(
          '这个工程的时间轴上还没有片段，没有声音可以体检。先把素材放到轨道上，或直接指定素材文件（input）。',
          { code: 'EMPTY_PROJECT' },
        )
      }
      if (/no audible clips/i.test(error.message)) {
        const durationSec = contentEndSec(project)
        const frames = Math.max(1, Math.round(durationSec * project.sampleRate))
        const clamped = clampRange(range, durationSec, { originLabel: '这个工程的已保存版本' })
        return {
          channels: [new Float32Array(frames), new Float32Array(frames)],
          sampleRate: project.sampleRate,
          durationSec,
          range: clamped,
          totalDurationSec: durationSec,
          // A rendered project always starts at project 0, so the buffer's first
          // sample is project 0 and every time in it is already project time.
          bufferStartSec: 0,
          mutedOut: true,
          rendered: { clipCount: 0, trackCount: derived.tracks.length, appliedGainDb: 0, peakDb: null },
        }
      }
      throw new CheckupError(`这个工程没法渲染出来分析：${error.message}`, { code: 'RENDER_FAILED' })
    }
    const clamped = clampRange(range, rendered.durationSec, { originLabel: '这个工程的已保存版本' })
    return {
      channels: rendered.channels,
      sampleRate: rendered.sampleRate,
      durationSec: rendered.durationSec,
      range: clamped,
      totalDurationSec: rendered.durationSec,
      bufferStartSec: 0,
      rendered: {
        clipCount: rendered.clipCount,
        trackCount: rendered.trackCount,
        appliedGainDb: rendered.appliedGainDb,
        peakDb: rendered.peakDb,
      },
    }
  }
  const source = described.file.path
  const identity = described.file
  if (!identity.native && !ffmpeg) {
    throw new CheckupError(
      `${identity.extension || '这个格式'} 需要 ffmpeg 才能读。装 ffmpeg（或设置 ANYAUDIO_FFMPEG），或先转成 WAV。`,
      { code: 'FFMPEG_MISSING' },
    )
  }
  const knownDuration = described.totalDurationSec
  if (knownDuration !== null && knownDuration > MAX_ANALYZE_SEC && !range) {
    throw new CheckupError(
      `这个文件有 ${round(knownDuration / 60, 1)} 分钟，超过单次体检上限 ${MAX_ANALYZE_SEC / 60} 分钟。`
      + '请用 range 指定要听的秒数（例如 {"startSec":0,"endSec":120}），或先在剪辑台切成片段再分析。',
      { code: 'TOO_LONG' },
    )
  }
  if (identity.native) {
    const clamped = clampRange(range, knownDuration ?? MAX_ANALYZE_SEC, { originLabel: `这个文件（${round(knownDuration ?? 0, 2)}s）` })
    const decoded = await readWavWindow(source, { fromSec: clamped.fromSec, toSec: clamped.toSec })
    return {
      channels: decoded.channels,
      sampleRate: decoded.sampleRate,
      durationSec: decoded.frames / decoded.sampleRate,
      range: clamped,
      totalDurationSec: decoded.totalDurationSec,
      // The window read starts at `fromSec`, so the buffer's first sample is at
      // that file time. Measuring has to know this or it would skip the window.
      bufferStartSec: clamped.fromSec,
      file: {
        sampleRate: decoded.sampleRate,
        channels: decoded.channels.length,
        downmixed: false,
      },
      truncated: false,
    }
  }
  const clamped = knownDuration !== null
    ? clampRange(range, knownDuration, { originLabel: `这个文件（${round(knownDuration, 2)}s）` })
    : { fromSec: round(Number(range?.startSec ?? 0), 3), toSec: range ? round(Number(range.endSec), 3) : MAX_ANALYZE_SEC, clamped: false }
  const decoded = await decodeWithFfmpeg({
    source,
    fromSec: clamped.fromSec,
    toSec: range ? clamped.toSec : null,
    scratchDir,
    ffmpeg,
  })
  const channels = decoded.channels.length > 2 ? downmixToStereo(decoded.channels) : decoded.channels
  const durationSec = decoded.frames / decoded.sampleRate
  const truncated = range ? false : (durationSec >= MAX_ANALYZE_SEC - 0.5)
  return {
    channels,
    sampleRate: decoded.sampleRate,
    durationSec,
    range: { ...clamped, toSec: round(clamped.fromSec + durationSec, 3) },
    totalDurationSec: knownDuration ?? (truncated ? null : round(clamped.fromSec + durationSec, 3)),
    bufferStartSec: clamped.fromSec,
    file: {
      sampleRate: decoded.sampleRate,
      channels: decoded.channels.length,
      downmixed: decoded.channels.length > 2,
    },
    truncated,
  }
}

function downmixToStereo(channels) {
  const frames = channels[0].length
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  channels.forEach((channel, index) => {
    const target = index % 2 === 0 ? left : right
    const scale = channels.length === 1 ? 1 : 0.5
    for (let i = 0; i < frames; i++) target[i] += channel[i] * scale
  })
  return [left, right]
}

/** Measure a decoded signal over its range and turn the numbers into findings. */
export function analyzeSignal(described, decoded) {
  const { fromSec, toSec } = decoded.range
  // `fromSec` is in the source's own time; the buffer may start later than 0
  // (a decoded window), so the measurement window is taken relative to it while
  // every reported time stays in source time.
  const bufferStartSec = decoded.bufferStartSec ?? 0
  const bufferEndSec = bufferStartSec + (decoded.channels[0]?.length ?? 0) / decoded.sampleRate
  const relFrom = Math.max(0, fromSec - bufferStartSec)
  const relTo = Math.max(relFrom, Math.min(bufferEndSec - bufferStartSec, toSec - bufferStartSec))
  const measured = measureChannels(decoded.channels, decoded.sampleRate, { fromSec: relFrom, toSec: relTo })
  const truePeak = estimateTruePeak(decoded.channels, decoded.sampleRate, { samplePeak: measured.samplePeak })
  const winFrom = round(bufferStartSec + relFrom, 3)
  const winTo = round(bufferStartSec + relTo, 3)
  const silence = findSilenceRuns(measured.envelope, { thresholdDb: -60, minSec: 0.5 })
    .map((run) => ({ ...run, startSec: round(run.startSec + winFrom, 2), endSec: round(run.endSec + winFrom, 2) }))
  const transients = findTransients(measured.envelope)
    .map((item) => ({ ...item, atSec: round(item.atSec + winFrom, 3) }))
  const balance = describeChannels(measured)
  const channelPowers = (measured.channels ?? []).map((channel) => Math.pow(10, (channel.rmsDb ?? -120) / 10))
  const metrics = {
    fromSec: winFrom,
    toSec: winTo,
    durationSec: round(winTo - winFrom, 3),
    sampleRate: measured.sampleRate,
    channelCount: measured.channelCount,
    integratedLufs: measured.integratedLufs,
    ungatedLufs: measured.ungatedLufs,
    relativeGateLufs: measured.relativeGateLufs,
    blocks: measured.blocks,
    blocksKept: measured.blocksKept,
    shortTermMaxLufs: measured.shortTermMaxLufs,
    shortTermMaxAtSec: round((measured.shortTermMaxAtSec ?? 0) + winFrom, 2),
    loudnessRangeLu: measured.loudnessRangeLu,
    loudnessRangeReason: measured.loudnessRangeReason ?? null,
    loudnessRangeWindows: measured.loudnessRangeWindows ?? 0,
    loudnessRangeGated: measured.loudnessRangeGated ?? 0,
    loudnessRangeGateLufs: measured.loudnessRangeGateLufs ?? null,
    samplePeakDb: measured.samplePeakDb,
    samplePeakAtSec: round((measured.samplePeakAtSec ?? 0) + winFrom, 3),
    truePeakDb: truePeak.truePeakDb,
    truePeakMethod: truePeak.method,
    rmsDb: channelPowers.length
      ? round(10 * Math.log10(channelPowers.reduce((sum, power) => sum + power, 0) / channelPowers.length), 2)
      : null,
    channels: (measured.channels ?? []).map((channel) => ({
      ...channel,
      peakAtSec: round((channel.peakAtSec ?? 0) + winFrom, 3),
    })),
    balance,
    clipRuns: measured.clipRuns.slice(0, 40).map((run) => ({ ...run, startSec: round(run.startSec + winFrom, 3) })),
    clipRunTotal: measured.clipRuns.length,
    silence: silence.slice(0, 40),
    silenceTotal: silence.length,
    transients,
    series: {
      hopSec: measured.hopSec,
      fromSec: winFrom,
      momentaryLufs: measured.momentaryLufs,
      channelRmsDb: measured.channelRmsDb,
      blockEnergy: measured.blockEnergy,
    },
  }
  return { metrics, findings: findingsFor(described, metrics, { mutedOut: Boolean(decoded.mutedOut) }) }
}

function findingsFor(described, metrics, { mutedOut = false } = {}) {
  const findings = []
  const rangeNote = `${metrics.fromSec}–${metrics.toSec}s`
  const push = (finding) => findings.push({ id: `f${findings.length + 1}`, range: rangeNote, ...finding })

  if (mutedOut) {
    push({
      kind: 'muted',
      severity: 'concern',
      atSec: metrics.fromSec,
      fact: '这次要听的轨道全部静音了（或有别的轨道在独奏），渲染出来是无声的。',
      doubt: '如果本来只想听某一轨，先关掉它的静音或打开独奏，再重新体检。',
    })
  }

  if (metrics.integratedLufs === null) {
    push({
      kind: 'silent',
      severity: 'doubt',
      atSec: metrics.fromSec,
      fact: `整段（${rangeNote}）没有可测的声音，积分响度低于 -70 LUFS 门限。`,
      doubt: '这可能是一段空白、一条完全静音的轨道，也可能素材没被正常放上时间轴。',
    })
    return findings
  }

  if (metrics.truePeakDb !== null && metrics.truePeakDb > 0.1) {
    push({
      kind: 'clipping',
      severity: 'concern',
      atSec: metrics.samplePeakAtSec,
      fact: `峰值到 ${metrics.truePeakDb} dBTP（${metrics.truePeakMethod === '4x-oversampled' ? '4 倍过采样估算' : '按采样峰值'}），超过 0 dBFS。`,
      doubt: '超过 0 dBFS 通常意味着导出会削顶或在播放端失真；也可能是有意的失真音色，需要复听确认。',
      replay: { fromSec: Math.max(metrics.fromSec, round(metrics.samplePeakAtSec - 1, 2)), toSec: Math.min(metrics.toSec, round(metrics.samplePeakAtSec + 1, 2)) },
    })
  } else if (metrics.clipRunTotal > 0) {
    const first = metrics.clipRuns[0]
    push({
      kind: 'clipping',
      severity: 'concern',
      atSec: first.startSec,
      fact: `${metrics.clipRunTotal} 处样本贴顶（第一次在 ${first.startSec}s，${first.channel} 声道，连续 ${first.samples} 个样本）。`,
      doubt: '贴顶可能是真削波，也可能是有意做满。看波形是否被削平，并复听是否发硬、有破音。',
      replay: { fromSec: Math.max(metrics.fromSec, round(first.startSec - 0.5, 2)), toSec: Math.min(metrics.toSec, round(first.startSec + 1.5, 2)) },
    })
  } else if (metrics.samplePeakDb !== null && metrics.samplePeakDb > -0.5) {
    push({
      kind: 'peak-headroom',
      severity: 'doubt',
      atSec: metrics.samplePeakAtSec,
      fact: `采样峰值 ${metrics.samplePeakDb} dBFS，离满刻度不足 0.5 dB。`,
      doubt: '没发现贴顶，但再升一点就会削波；要不要留余量取决于用途。',
      replay: { fromSec: Math.max(metrics.fromSec, round(metrics.samplePeakAtSec - 1, 2)), toSec: Math.min(metrics.toSec, round(metrics.samplePeakAtSec + 1, 2)) },
    })
  }

  if (metrics.silenceTotal > 0) {
    const longest = [...metrics.silence].sort((left, right) => right.seconds - left.seconds)[0]
    const total = metrics.silence.reduce((sum, run) => sum + run.seconds, 0)
    push({
      kind: 'silence',
      severity: 'info',
      atSec: longest.startSec,
      endSec: longest.endSec,
      fact: `${metrics.silenceTotal} 段静音，合计 ${round(total, 2)} 秒，最长一段在 ${longest.startSec}–${longest.endSec}s。`,
      doubt: '静音可能是正常的间奏或换气，也可能是轨道没排上、素材被静音。看位置是否与编排一致。',
      replay: { fromSec: Math.max(metrics.fromSec, round(longest.startSec - 0.5, 2)), toSec: Math.min(metrics.toSec, round(longest.endSec + 0.5, 2)) },
    })
  }

  for (const transient of metrics.transients.slice(0, 4)) {
    push({
      kind: 'transient',
      severity: 'doubt',
      atSec: transient.atSec,
      fact: `${transient.atSec}s 有一个孤立尖峰，比周围响 ${transient.riseDb} dB。`,
      doubt: '可能是咔嗒声、爆音，也可能是有意的打击点或齿音；需要复听判断。',
      replay: { fromSec: Math.max(metrics.fromSec, round(transient.atSec - 0.5, 2)), toSec: Math.min(metrics.toSec, round(transient.atSec + 0.5, 2)) },
    })
  }

  if (metrics.balance?.silentChannel) {
    push({
      kind: 'channel',
      severity: 'concern',
      atSec: metrics.fromSec,
      fact: `${metrics.balance.silentChannel} 声道几乎没有声音，另一侧正常。`,
      doubt: '可能是单声道素材放在立体声工程里、声像被推到一侧，也可能是接线或导出设置的问题。',
    })
  } else if (metrics.balance && Math.abs(metrics.balance.balanceDb) >= 3) {
    push({
      kind: 'channel',
      severity: 'doubt',
      atSec: metrics.fromSec,
      fact: `左右电平差 ${Math.abs(metrics.balance.balanceDb)} dB（${metrics.balance.louder} 声道更响）。`,
      doubt: '声像偏置可能是有意设计；如果这段本该居中，就值得检查声像和素材本身。',
    })
  }
  if (metrics.balance?.correlation !== null && (metrics.balance?.correlation ?? 0) < -0.1) {
    push({
      kind: 'phase',
      severity: 'doubt',
      atSec: metrics.fromSec,
      fact: `左右声道相关系数 ${metrics.balance.correlation}，为负。`,
      doubt: '负相关在合成为单声道时可能抵消一部分声音；是否是问题取决于播放环境。',
    })
  }
  const dc = (metrics.channels ?? []).find((channel) => Math.abs(channel.dcOffset ?? 0) > 0.002)
  if (dc) {
    push({
      kind: 'dc-offset',
      severity: 'doubt',
      atSec: metrics.fromSec,
      fact: `${dc.name} 声道有 ${dc.dcOffset} 的直流偏移。`,
      doubt: '直流偏移会占掉动态余量，通常是录音或效果链引入的；听不出来，但会让峰值更早触顶。',
    })
  }
  return findings
}

/**
 * Compare two responses measured over the same window.
 *
 * Both sides arrive already measured on equal-length windows starting at each
 * side's own window start; this function never touches a whole-range number.
 * A loudness difference between two versions is a fact; whether it is a problem
 * is not this function's call.
 */
export function compareSignals(main, other, { window, alignment }) {
  const a = main.metrics
  const b = other.metrics
  const differences = []
  const add = (name, unit, left, right, note) => {
    if (left === null || right === null || left === undefined || right === undefined) return
    differences.push({ name, unit, a: left, b: right, delta: round(right - left, 2), note })
  }
  add('积分响度', 'LUFS', a.integratedLufs, b.integratedLufs, '响度差本身不是错，除非两版本本应完全相同。')
  add('最响 100 毫秒', 'LUFS', a.shortTermMaxLufs, b.shortTermMaxLufs, '用来判断峰值段落是否被改动。')
  add('响度范围', 'LU', a.loudnessRangeLu, b.loudnessRangeLu, '同一窗口内的短时响度分布宽度（EBU Tech 3342）；变大常意味着压缩变少或段落电平更悬殊。')
  add('采样峰值', 'dBFS', a.samplePeakDb, b.samplePeakDb, '峰值变化常来自音量、限幅或效果链。')
  add('真峰值估算', 'dBTP', a.truePeakDb, b.truePeakDb, '超过 0 就要留意导出削顶。')
  add('左右电平差', 'dB', a.balance?.balanceDb ?? null, b.balance?.balanceDb ?? null, '声像或单声道状态是否改变。')
  const silenceA = round(a.silence.reduce((sum, run) => sum + run.seconds, 0), 2)
  const silenceB = round(b.silence.reduce((sum, run) => sum + run.seconds, 0), 2)
  differences.push({
    name: '静音总长', unit: 's', a: silenceA, b: silenceB, delta: round(silenceB - silenceA, 2),
    note: '静音变多通常意味着素材没排上或被静音。',
  })
  differences.push({
    name: '贴顶处', unit: '处', a: a.clipRunTotal, b: b.clipRunTotal, delta: b.clipRunTotal - a.clipRunTotal,
    note: '新增贴顶往往说明提升音量后过了头。',
  })
  differences.push({
    name: '孤立尖峰', unit: '处', a: a.transients.length, b: b.transients.length, delta: b.transients.length - a.transients.length,
    note: '尖峰增减可能来自新加的素材、效果或编辑点。',
  })

  const conditions = [
    {
      condition: '时间对齐',
      a: `${main.described.timeOriginLabel} ${window.main.fromSec}s 起`,
      b: `${other.described.timeOriginLabel} ${window.other.fromSec}s 起`,
      same: alignment.sameOrigin,
    },
    { condition: '对照窗口', a: `${window.seconds}s`, b: `${window.seconds}s`, same: true },
    { condition: '采样率', a: a.sampleRate, b: b.sampleRate, same: a.sampleRate === b.sampleRate },
    { condition: '声道数', a: a.channelCount, b: b.channelCount, same: a.channelCount === b.channelCount },
  ]
  if (main.described.origin === 'project' && other.described.origin === 'project') {
    const mainProject = main.described.project
    const otherProject = other.described.project
    conditions.push({ condition: '工程', a: mainProject.id, b: otherProject.id, same: mainProject.id === otherProject.id })
    conditions.push({
      condition: '参与轨道',
      a: (mainProject.selection.trackIds ?? []).join(',') || '全部',
      b: (otherProject.selection.trackIds ?? []).join(',') || '全部',
      same: (mainProject.selection.trackIds ?? []).join(',') === (otherProject.selection.trackIds ?? []).join(','),
    })
  }

  const limits = [
    `只对照对齐窗口内的 ${window.seconds} 秒（主版本 ${window.main.fromSec}–${window.main.toSec}s，`
    + `对照版本 ${window.other.fromSec}–${window.other.toSec}s）；这一窗口之外的差异没有算进来。`,
  ]
  if (!alignment.sameOrigin) limits.push(alignment.note)
  if (a.sampleRate !== b.sampleRate) limits.push('两个版本采样率不同，电平指标仍可比，频率响应细节不可直接对照。')
  if (main.described.origin !== other.described.origin) {
    limits.push('两边的来源不同（工程/素材/文件），其中一个可能是导出后又处理过的副本，未必与另一个一致。')
  }
  if (main.described.project?.soloActive || other.described.project?.soloActive) {
    limits.push('渲染时有轨道处于独奏状态，听到的不是完整混音。')
  }
  limits.push('响度范围（LRA）依赖窗口长度：这里的两个值取自同一对齐窗口，可与彼此比较，不能和不同窗口长度的测量值直接对照。')
  limits.push('响度、峰值、静音的变化说明"声音变了"，不能说明"变得更好"；好不好要人耳判断。')

  return {
    comparable: true,
    window,
    alignment,
    differences,
    conditions,
    limits,
    findings: compareFindings(main, differences),
  }
}

function compareFindings(main, differences) {
  const findings = []
  const atSec = main.metrics.fromSec
  const loudness = differences.find((item) => item.name === '积分响度')
  if (loudness && loudness.delta !== null && Math.abs(loudness.delta) >= 1) {
    findings.push({
      kind: 'loudness-change',
      severity: 'info',
      atSec,
      fact: loudness.delta > 0
        ? `在这个对照窗口里，对照版本比主版本响 ${loudness.delta} LU（${loudness.a} → ${loudness.b} LUFS）。`
        : `在这个对照窗口里，对照版本比主版本轻 ${Math.abs(loudness.delta)} LU（${loudness.a} → ${loudness.b} LUFS）。`,
      doubt: '如果这次只想改内容，响度变了说明音量也被带动了；如果是刻意调母带，这属于预期。',
    })
  }
  const clip = differences.find((item) => item.name === '贴顶处')
  if (clip && clip.delta > 0) {
    findings.push({
      kind: 'clipping-change',
      severity: 'concern',
      atSec,
      fact: `对照窗口里，对照版本新增 ${clip.delta} 处贴顶（${clip.a} → ${clip.b}）。`,
      doubt: '常见于提高音量或加限幅之后；也可能是有意做满。复听峰值段落确认是否发硬。',
    })
  }
  const silence = differences.find((item) => item.name === '静音总长')
  if (silence && Math.abs((silence.delta ?? 0)) >= 0.5) {
    findings.push({
      kind: 'silence-change',
      severity: 'doubt',
      atSec,
      fact: silence.delta > 0
        ? `对照窗口里，对照版本静音总长增加 ${silence.delta} 秒（${silence.a}s → ${silence.b}s）。`
        : `对照窗口里，对照版本静音总长减少 ${Math.abs(silence.delta)} 秒（${silence.a}s → ${silence.b}s）。`,
      doubt: '可能是编排变短，也可能是素材没排上或被静音；要看具体位置。',
    })
  }
  return findings
}

/** The stored identity of a source, without the range: a follow-up may be narrower. */
export function fingerprintOf(sides) {
  const parts = sides.map((side) => ({
    origin: side.origin,
    timeOrigin: side.timeOrigin,
    projectId: side.project?.id ?? null,
    arrangementHash: side.sourceVersion?.arrangementHash ?? null,
    projectFileMtimeMs: side.project?.id ? side.sourceVersion?.projectFileMtimeMs ?? null : null,
    materials: side.sourceVersion?.materials ?? null,
    file: side.sourceVersion?.kind === 'file'
      ? { path: side.sourceVersion.path, size: side.sourceVersion.size, mtimeMs: side.sourceVersion.mtimeMs }
      : null,
    materialId: side.sourceVersion?.materialId ?? null,
    material: side.sourceVersion?.kind === 'material'
      ? { path: side.sourceVersion.path, size: side.sourceVersion.size, mtimeMs: side.sourceVersion.mtimeMs }
      : null,
    selection: side.project?.selection ?? null,
    // A draft appearing or disappearing changes what the person thinks they are
    // looking at, so it is part of the identity even though the audio is the
    // saved version either way.
    draft: side.project ? { hasDraft: side.project.hasDraft === true, modifiedAt: side.project.modifiedAt ?? null } : null,
    sampleRate: side.sampleRate ?? null,
  }))
  return sha256(JSON.stringify({ version: CHECKUP_VERSION, sides: parts }))
}

/** One sentence for the LRA row: why it is missing, or what was gated out. */
function loudnessRangeNote(metrics) {
  if (metrics.loudnessRangeReason === 'too-short') {
    return `EBU Tech 3342 至少需要两个完整的 3 秒短时窗口；这段只有 ${metrics.loudnessRangeWindows ?? 0} 个，无法给出范围。`
  }
  if (metrics.loudnessRangeReason === 'silent') {
    return '这段的短时响度都低于 -70 LUFS 绝对门限，没有可测的响度范围。'
  }
  return `EBU Tech 3342：3 秒短时窗口、100 毫秒步进，绝对门限 -70 LUFS、相对门限 ${metrics.loudnessRangeGateLufs ?? '—'} LUFS（低 20 LU），保留 ${metrics.loudnessRangeGated}/${metrics.loudnessRangeWindows} 个窗口；百分位按门限内窗口插值。`
}

/** The complete local report: every number, every doubt, and where it came from. */
export function renderReportMarkdown(payload) {
  const { analysis, comparison } = payload
  const lines = []
  lines.push(`# 声音体检：${analysis.label}`)
  lines.push('')
  lines.push(`生成时间：${payload.createdAt}　检查项版本 ${payload.version}`)
  lines.push('')
  lines.push('## 结论（先说最值得复听的位置）')
  lines.push('')
  if (!analysis.findings.length) {
    lines.push('- 没有发现需要复听的问题。这是"没测到已知异常"，不等于"这一段音乐好听"。')
  } else {
    for (const finding of analysis.findings.slice(0, 10)) {
      lines.push(`- [${finding.kind}] ${round(finding.atSec, 2)}s　${finding.fact}`)
      if (finding.doubt) lines.push(`  - 疑点：${finding.doubt}`)
      if (finding.replay) lines.push(`  - 可复听：${finding.replay.fromSec}s – ${finding.replay.toSec}s`)
    }
  }
  lines.push('')
  lines.push('## 分析的是哪个版本')
  lines.push('')
  lines.push(`- 来源：${analysis.label}`)
  lines.push(`- 时间原点：${analysis.timeOriginLabel}`)
  lines.push(`- 分析范围：${analysis.metrics.fromSec}s – ${analysis.metrics.toSec}s（共 ${analysis.metrics.durationSec} 秒）`)
  if (analysis.material) {
    lines.push(`- 素材：${analysis.material.id}（工程 ${analysis.material.projectId}），**原始文件**：没有应用片段上的裁剪、增益、淡入淡出和效果。`)
    lines.push(`- 工程：${analysis.project?.name ?? analysis.material.projectId}（id ${analysis.project?.id ?? analysis.material.projectId}）；这次按素材原文件听，没有渲染工程的任何轨道。`)
  } else if (analysis.project) {
    lines.push(`- 工程：${analysis.project.name}（id ${analysis.project.id}），已保存版本修改于 ${analysis.project.modifiedAt}`)
    const audible = analysis.project.tracks.filter((track) => track.audible)
    const muted = analysis.project.tracks.filter((track) => !track.audible)
    lines.push(`- 参与渲染：${audible.map((track) => track.name).join('、') || '无'}`)
    if (muted.length) lines.push(`- 没有参与（静音或被独奏排除）：${muted.map((track) => track.name).join('、')}`)
    if (analysis.project.soloActive) lines.push('- 注意：渲染时有轨道处于独奏状态，听到的不是完整混音。')
    if (analysis.project.hasDraft) {
      lines.push('- 注意：剪辑台里有未保存草稿。本次分析的是**已保存版本**，草稿里的改动没有被分析。')
    }
    if (analysis.project.selection.explicitClips) {
      lines.push(`- 片段：工程时间 ${analysis.project.selection.clipStartSec}s 起，按片段自己的裁剪、偏移、效果和变速处理`)
    }
  } else if (analysis.file) {
    lines.push(`- 文件：${analysis.file.name}，${analysis.file.sampleRate} Hz，${analysis.file.channels} 声道${analysis.file.downmixed ? '（多声道已下混成立体声）' : ''}`)
  }
  lines.push('')
  lines.push('## 测量事实')
  lines.push('')
  const m = analysis.metrics
  lines.push('| 指标 | 数值 | 说明 |')
  lines.push('|---|---|---|')
  lines.push(`| 积分响度 | ${m.integratedLufs ?? '—'} LUFS | ITU-R BS.1770-4，400 ms 块、绝对门限 -70 LUFS、相对门限 -10 LU |`)
  lines.push(`| 未门限响度 | ${m.ungatedLufs ?? '—'} LUFS | 不做相对门限的结果，只用来看素材本身的动态 |`)
  lines.push(`| 最响 100 毫秒 | ${m.shortTermMaxLufs ?? '—'} LUFS @ ${m.shortTermMaxAtSec}s | 短时峰值，便于找最响的一段 |`)
  lines.push(`| 响度范围（LRA） | ${m.loudnessRangeLu ?? '—'} LU | ${loudnessRangeNote(m)} |`)
  lines.push(`| 采样峰值 | ${m.samplePeakDb ?? '—'} dBFS @ ${m.samplePeakAtSec}s | 逐个样本的最大绝对值 |`)
  lines.push(`| 真峰值估算 | ${m.truePeakDb ?? '—'} dBTP | ${m.truePeakMethod === '4x-oversampled' ? '4 倍过采样，只算峰值附近' : m.truePeakMethod === 'sample-peak-only' ? '峰值低于 -6 dBFS，不做过采样' : '无信号'} |`)
  lines.push(`| RMS 电平参考 | ${m.rmsDb ?? '—'} dBFS | 仅作电平参考，**不是** LUFS |`)
  for (const channel of m.channels ?? []) {
    lines.push(`| ${channel.name} 声道 | 峰值 ${channel.peakDb} dBFS / RMS ${channel.rmsDb} dBFS | 直流偏移 ${channel.dcOffset} |`)
  }
  if (m.balance) {
    lines.push(`| 左右平衡 | ${m.balance.balanceDb} dB | ${m.balance.silentChannel ? `${m.balance.silentChannel} 声道几乎无声` : m.balance.louder === 'balanced' ? '基本平衡' : `${m.balance.louder} 侧更响`}；相关系数 ${m.balance.correlation ?? '—'} |`)
  }
  lines.push(`| 贴顶 | ${m.clipRunTotal} 处 | 连续样本 ≥ -0.02 dBFS |`)
  lines.push(`| 静音 | ${m.silenceTotal} 段 | 门限 -60 dBFS，至少 0.5 秒 |`)
  lines.push(`| 孤立尖峰 | ${m.transients.length} 处 | 比周围高 20 dB 以上且短于 30 ms 的候选 |`)
  lines.push('')
  if (m.clipRuns.length) {
    lines.push('贴顶位置：' + m.clipRuns.slice(0, 12).map((run) => `${run.startSec}s(${run.channel}, ${run.samples} 样本)`).join('；'))
    lines.push('')
  }
  if (m.silence.length) {
    lines.push('静音区间：' + m.silence.slice(0, 12).map((run) => `${run.startSec}–${run.endSec}s`).join('；'))
    lines.push('')
  }
  if (comparison) {
    lines.push('## 版本对照')
    lines.push('')
    lines.push(`- 对照对象：${comparison.otherLabel}`)
    if (!comparison.comparable) {
      lines.push(`- 无法对照：${comparison.reason}`)
      if (comparison.limits?.length) {
        lines.push('')
        lines.push('局限：')
        for (const limit of comparison.limits) lines.push(`- ${limit}`)
      }
    } else {
      lines.push(`- 对照窗口：${comparison.window.seconds} 秒；主版本 ${comparison.window.main.fromSec}–${comparison.window.main.toSec}s，`
        + `对照版本 ${comparison.window.other.fromSec}–${comparison.window.other.toSec}s。两边都**只测这一段**，窗口之外的峰值和静音没有算进来。`)
      lines.push(`- 对齐方式：${comparison.alignment.note}`)
      lines.push('')
      lines.push('| 指标 | 主版本 | 对照版本 | 差 | 说明 |')
      lines.push('|---|---|---|---|---|')
      for (const difference of comparison.differences) {
        lines.push(`| ${difference.name} | ${difference.a}${difference.unit} | ${difference.b}${difference.unit} | ${difference.delta ?? '—'} | ${difference.note} |`)
      }
      lines.push('')
      lines.push('可比条件：')
      for (const condition of comparison.conditions) {
        lines.push(`- ${condition.same ? '一致' : '不一致'}：${condition.condition}（${condition.a} / ${condition.b}）`)
      }
      lines.push('')
      if (comparison.findings.length) {
        lines.push('对照中的差异：')
        for (const finding of comparison.findings) lines.push(`- [${finding.kind}] ${finding.fact}`)
        lines.push('')
      }
      if (comparison.limits.length) {
        lines.push('局限：')
        for (const limit of comparison.limits) lines.push(`- ${limit}`)
        lines.push('')
      }
    }
  }
  lines.push('## 局限')
  lines.push('')
  lines.push('- 这里报告的是测量值和据此提出的疑点，不是"好不好听"的结论。')
  lines.push('- 静音、尖峰、声道差都有正常解释；报告只标出值得复听的位置，不代替人耳判断。')
  lines.push('- 响度范围（LRA）依赖窗口长度：本次按整段或所选范围的短时分布计算，和不同长度窗口的测量值不能直接对照。')
  lines.push('- 工程的分析对象是**已保存版本**；剪辑台里没保存的改动不在其中。')
  lines.push('')
  return lines.join('\n')
}

function displayPathOf(workspaceRoot, path) {
  if (!path) return null
  const root = workspaceRoot.replace(/\\/g, '/')
  const normalized = path.replace(/\\/g, '/')
  return normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : path
}

/**
 * Run one check-up: describe, decode, measure, optionally compare, write files.
 *
 * Reuse is deliberately narrow: only a request that is *identical* — same
 * sources at the same state, same range, same comparison, same draft situation —
 * is answered from the stored report. Anything else is measured again, because
 * reusing a report across a different range would hand back peaks, silence and
 * comparisons that belong to a different stretch of audio.
 */
export function checkupRanges(main,other,range,compareRange) {
  const a = main.project?.selection
  const b = other?.project?.selection
  if (!range && !compareRange && a?.explicitClips && b?.explicitClips &&
      a.clipIds.length === 1 && b.clipIds.length === 1) {
    const span = s => ({ startSec:s.clipStartSec,endSec:s.clipEndSec })
    range = span(a)
    compareRange = span(b)
  }
  return {
    mainRange:validateRangeEarly(range,main.totalDurationSec),
    otherRange:other ? validateRangeEarly(compareRange,other.totalDurationSec) : null,
  }
}

export async function runCheckup({
  workspaceRoot,
  input,
  project,
  compareWith = null,
  range = null,
  tracks = [],
  clips = [],
  materials = [],
  ffmpeg = findFfmpeg(),
  jobDir = null,
  reuseDir = null,
  signal,
} = {}) {
  const started = Date.now()
  const mainDescribed = await describeSource({ workspaceRoot, input, project, tracks, clips, materials, role: 'main', ffmpeg })
  // The range is checked before any reuse or render: an impossible range must
  // fail, not fall back to an older answer.
  let otherDescribed = null
  if (compareWith && (compareWith.input || compareWith.project)) {
    otherDescribed = await describeSource({
      workspaceRoot,
      input: compareWith.input,
      project: compareWith.project,
      tracks: compareWith.tracks ?? tracks,
      clips: compareWith.clips ?? [],
      materials: compareWith.materials ?? [],
      role: 'compare',
    })
    // A caller that knows what the second version is called (a material, a
    // take) says so; otherwise the source names itself.
    if (compareWith.label) otherDescribed.label = String(compareWith.label).slice(0, 120)
  }
  const {mainRange,otherRange} = checkupRanges(mainDescribed,otherDescribed,range,compareWith?.range)

  const fingerprint = fingerprintOf([mainDescribed, ...(otherDescribed ? [otherDescribed] : [])])
  const requestKey = requestKeyOf({
    fingerprint,
    mainRange,
    otherRange,
    compare: otherDescribed
      ? {
        origin: otherDescribed.origin,
        projectId: otherDescribed.project?.id ?? null,
        materialId: otherDescribed.material?.id ?? null,
        path: otherDescribed.sourceVersion?.path ?? null,
        label: otherDescribed.label,
      }
      : null,
  })

  let staleNote = null
  if (reuseDir) {
    const stored = await readStoredCheckup(reuseDir, { fingerprint, requestKey })
    if (stored && !stored.stale) {
      return {
        ...stored.payload,
        outDir: reuseDir,
        reportPath: join(reuseDir, 'checkup.md'),
        dataPath: join(reuseDir, 'checkup.json'),
        report: displayPathOf(workspaceRoot, join(reuseDir, 'checkup.md')),
        data: displayPathOf(workspaceRoot, join(reuseDir, 'checkup.json')),
        reused: true,
        seconds: round((Date.now() - started) / 1000, 1),
      }
    }
    if (stored?.reason === 'source') {
      staleNote = '这个任务目录里的体检对应的是改动前的版本（工程、素材、选择或草稿状态变过），本次重新测量。'
    } else if (stored?.reason === 'request') {
      staleNote = '这次的时间范围或对照与这个目录里已有的体检不同，所以重新测量：上一段的峰值、静音和对照不能挪用到这一段。'
    } else if (stored?.reason === 'version') {
      staleNote = '这个目录里的体检是旧版检查项做的，不再复用，本次重新测量。'
    }
  }

  const targetDir = jobDir ?? reuseDir ?? join(workspaceRoot, '.anyaudio', 'ears', `check-${basename(String(input ?? project ?? 'job')).replace(/\.[^.]+$/, '')}-${Date.now()}`)
  assertInsideWorkspace(workspaceRoot, targetDir)
  await mkdir(targetDir, { recursive: true })
  return withJobLock(targetDir, async () => {
    const scratchDir = await mkdtemp(join(tmpdir(), 'anyaudio-check-'))
    try {
      const mainDecoded = await decodeSource(mainDescribed, {
        workspaceRoot, range: mainRange?.range ?? null, scratchDir, ffmpeg, signal,
      })
      mainDescribed.sampleRate = mainDecoded.sampleRate
      mainDescribed.channelCount = mainDecoded.channels.length
      const mainAnalysis = analyzeSignal(mainDescribed, mainDecoded)

      let comparison = null
      if (otherDescribed) {
        const otherDecoded = await decodeSource(otherDescribed, {
          workspaceRoot, range: otherRange?.range ?? mainRange?.range ?? null, scratchDir, ffmpeg, signal,
        })
        otherDescribed.sampleRate = otherDecoded.sampleRate
        otherDescribed.channelCount = otherDecoded.channels.length
        comparison = compareOverSameWindow({
          main: { described: mainDescribed, decoded: mainDecoded, metrics: mainAnalysis.metrics },
          other: { described: otherDescribed, decoded: otherDecoded },
        })
      }

      const payload = {
        version: CHECKUP_VERSION,
        createdAt: new Date().toISOString(),
        fingerprint,
        requestKey,
        request: {
          range: mainRange?.range ?? null,
          compareRange: otherRange?.range ?? null,
          tracks: listOf(tracks),
          clips: listOf(clips),
          materials: listOf(materials),
        },
        label: mainDescribed.label,
        analysis: {
          label: mainDescribed.label,
          origin: mainDescribed.origin,
          timeOrigin: mainDescribed.timeOrigin,
          timeOriginLabel: mainDescribed.timeOriginLabel,
          project: mainDescribed.project ?? null,
          file: mainDescribed.file
            ? { ...mainDescribed.file, ...(mainDecoded.file ?? {}) }
            : null,
          sourceVersion: mainDescribed.sourceVersion,
          material: mainDescribed.material ?? null,
          truncated: Boolean(mainDecoded.truncated),
          rendered: mainDecoded.rendered ?? null,
          metrics: mainAnalysis.metrics,
          findings: mainAnalysis.findings,
        },
        comparison,
        warnings: [],
        seconds: null,
      }
      if (mainDecoded.range.clamped) {
        payload.warnings.push(`要分析的结束时间超出了长度，已按到 ${mainDecoded.range.toSec}s 截止。`)
      }
      if (mainDecoded.truncated) {
        payload.warnings.push(`文件可能超过 ${MAX_ANALYZE_SEC / 60} 分钟，只测了前 ${MAX_ANALYZE_SEC / 60} 分钟；要听别处请用 range。`)
      }
      if (staleNote) payload.warnings.push(staleNote)
      if (mainDescribed.project?.hasDraft) {
        payload.warnings.push('剪辑台里有未保存草稿；这次分析的是已保存版本，草稿里的改动没有被分析。')
      }
      if (mainDescribed.project?.soloActive) {
        payload.warnings.push('渲染时有轨道处于独奏状态，听到的不是完整混音。')
      }
      if (mainDescribed.origin === 'material') {
        payload.warnings.push('这是素材原始文件：片段上的裁剪、增益、淡入淡出和效果都没有应用。要听处理后的声音，用 clips 指定片段。')
      }
      payload.seconds = round((Date.now() - started) / 1000, 1)
      const reportPath = join(targetDir, 'checkup.md')
      const dataPath = join(targetDir, 'checkup.json')
      await writeAtomic(dataPath, `${JSON.stringify(payload, null, 2)}\n`)
      await writeAtomic(reportPath, `${renderReportMarkdown(payload)}\n`)
      return {
        ...payload,
        outDir: targetDir,
        reportPath,
        dataPath,
        report: displayPathOf(workspaceRoot, reportPath),
        data: displayPathOf(workspaceRoot, dataPath),
        reused: false,
        seconds: payload.seconds,
      }
    } finally {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {})
    }
  })
}

function listOf(value) {
  return Array.isArray(value) ? value.map((item) => String(item)) : []
}

/**
 * Turn a requested range into the range that will actually be measured.
 *
 * Errors here are final: a range that starts past the end, or is shorter than a
 * blink, is refused before anything is rendered or reused.
 */
export function validateRangeEarly(range, durationSec) {
  if (!range) return null
  if (durationSec !== null && Number.isFinite(durationSec)) {
    return { range: clampRange(range, durationSec, { originLabel: '这段音频' }) }
  }
  const from = Number(range.startSec ?? range.fromSec)
  const to = Number(range.endSec ?? range.toSec)
  if (!Number.isFinite(from) || !Number.isFinite(to)) {
    throw new CheckupError('range 需要 startSec 和 endSec 两个秒数，例如 {"startSec":34,"endSec":36}。', { code: 'BAD_RANGE' })
  }
  if (from < 0) throw new CheckupError('range.startSec 不能是负数。', { code: 'BAD_RANGE' })
  if (to <= from) throw new CheckupError(`range 的结束（${to}s）必须晚于开始（${from}s）。`, { code: 'BAD_RANGE' })
  if (to - from < MIN_RANGE_SEC) {
    throw new CheckupError(`要分析的区间只有 ${round(to - from, 3)} 秒，太短；至少 ${MIN_RANGE_SEC} 秒。`, { code: 'BAD_RANGE' })
  }
  return { range: { fromSec: round(from, 3), toSec: round(to, 3), clamped: false } }
}

/** The complete identity of one request: who was heard, over which window, against what. */
export function requestKeyOf({ fingerprint, mainRange, otherRange = null, compare = null }) {
  return sha256(JSON.stringify({
    fingerprint,
    range: mainRange?.range ?? null,
    compareRange: otherRange?.range ?? null,
    compare,
  }))
}

/**
 * Both sides are measured over the same length of audio, starting at each side's
 * own window start. Aligning by content start is the only honest choice when one
 * side is a project (time 0 = timeline) and the other is a material (time 0 =
 * file start): the report says so instead of calling them the same instant.
 */
export function compareOverSameWindow({ main, other }) {
  const mainFrom = main.metrics.fromSec
  const mainTo = main.metrics.toSec
  const otherFrom = other.decoded.range.fromSec
  const otherTo = other.decoded.range.toSec
  const windowSec = round(Math.min(mainTo - mainFrom, otherTo - otherFrom), 3)
  if (!(windowSec >= MIN_RANGE_SEC)) {
    return {
      comparable: false,
      reason: `两边没有足够长的重叠内容可比（主版本 ${round(mainTo - mainFrom, 2)} 秒，对照版本 ${round(otherTo - otherFrom, 2)} 秒）。`,
      window: null,
      alignment: null,
      differences: [],
      conditions: [],
      limits: ['两边时长太短，无法按同一窗口对照。'],
      findings: [],
      otherLabel: other.described.label,
    }
  }
  const mainWindow = { fromSec: round(mainFrom, 3), toSec: round(mainFrom + windowSec, 3) }
  const otherWindow = { fromSec: round(otherFrom, 3), toSec: round(otherFrom + windowSec, 3) }
  const mainWindowMetrics = analyzeSignal(main.described, { ...main.decoded, range: mainWindow }).metrics
  const otherWindowMetrics = analyzeSignal(other.described, { ...other.decoded, range: otherWindow }).metrics
  const sameOriginKind = main.described.timeOrigin === other.described.timeOrigin
  const alignment = {
    mode: 'start-aligned',
    sameOrigin: sameOriginKind,
    note: sameOriginKind && mainFrom !== otherFrom
      ? '按各自窗口起点对齐：主版本从 ' + mainFrom + ' 秒起，对照从 ' + otherFrom + ' 秒起，比较 ' + windowSec + ' 秒。'
      : sameOriginKind
      ? `两边按同一时间原点取同一段（${main.described.timeOrigin === 'project' ? '工程' : '文件'} ${mainWindow.fromSec}–${mainWindow.toSec} 秒）。`
      : `两边时间原点不同：主版本从「${main.described.timeOrigin === 'project' ? '工程' : '文件'} ${mainWindow.fromSec} 秒」起，`
        + `对照版本从「${other.described.timeOrigin === 'project' ? '工程' : '文件'} ${otherWindow.fromSec} 秒」起，按各自窗口起点对齐取 ${windowSec} 秒；`
        + '对齐后的同一序号不等于同一条时间轴上的同一刻。',
  }
  const comparison = compareSignals(
    { described: main.described, metrics: mainWindowMetrics, label: main.described.label },
    { described: other.described, metrics: otherWindowMetrics, label: other.described.label },
    { window: { seconds: windowSec, main: mainWindow, other: otherWindow }, alignment },
  )
  comparison.otherLabel = other.described.label
  comparison.other = {
    label: other.described.label,
    timeOriginLabel: other.described.timeOriginLabel,
    window: otherWindow,
    projectId: other.described.project?.id ?? null,
    file: other.described.file ?? null,
    material: other.described.material ?? null,
    metrics: {
      integratedLufs: otherWindowMetrics.integratedLufs,
      loudnessRangeLu: otherWindowMetrics.loudnessRangeLu,
      samplePeakDb: otherWindowMetrics.samplePeakDb,
      truePeakDb: otherWindowMetrics.truePeakDb,
    },
  }
  return comparison
}

/**
 * Reports stay inside the workspace that owns the audio.
 *
 * A report is a file the Agent will quote back to the person; letting a caller
 * point it at any absolute path would let it write anywhere the process can.
 */
export function assertInsideWorkspace(workspaceRoot, dir) {
  const root = resolve(workspaceRoot)
  const target = resolve(dir)
  const relative = relativeFrom(root, target)
  if (!relative || relative.startsWith('..') || isAbsolutePath(relative)) {
    throw new CheckupError(
      `体检结果只能写在工作区里面，不能写到 ${dir}。要换位置请把 outDir 指到工作区内。`,
      { code: 'OUTSIDE_WORKSPACE' },
    )
  }
}

function relativeFrom(root, target) {
  const a = root.replace(/\\/g, '/').toLowerCase()
  const b = target.replace(/\\/g, '/').toLowerCase()
  if (a === b) return ''
  if (b.startsWith(`${a}/`)) return b.slice(a.length + 1)
  return '..'
}

function isAbsolutePath(value) {
  return value.startsWith('/') || /^[a-zA-Z]:/.test(value)
}

// One writer per job folder: two check-ups aimed at the same folder take turns,
// so neither can leave the other's report half-written or mismatched.
const jobLocks = new Map()
function withJobLock(dir, task) {
  const key = resolve(dir)
  const previous = jobLocks.get(key) ?? Promise.resolve()
  const run = previous.then(task, task)
  const settled = run.then(() => {}, () => {})
  jobLocks.set(key, settled)
  settled.then(() => {
    if (jobLocks.get(key) === settled) jobLocks.delete(key)
  })
  return run
}

async function writeAtomic(path, text) {
  const temporary = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  await writeFile(temporary, text, 'utf8')
  await rename(temporary, path)
}

/**
 * Read a stored report back, but only for the identical request.
 *
 * A different range or comparison returns `stale` with the reason; the caller
 * measures again. Nothing is ever cropped out of a wider report and presented as
 * this range's peaks, silence or comparison.
 */
export async function readStoredCheckup(jobDir, { fingerprint, requestKey } = {}) {
  let raw
  try {
    raw = JSON.parse(await readFile(join(jobDir, 'checkup.json'), 'utf8'))
  } catch {
    return null
  }
  if (!raw || raw.version !== CHECKUP_VERSION) return { stale: true, reason: 'version', payload: raw ?? null }
  if (fingerprint && raw.fingerprint !== fingerprint) return { stale: true, reason: 'source', payload: raw }
  if (requestKey && raw.requestKey !== requestKey) return { stale: true, reason: 'request', payload: raw }
  return { stale: false, payload: raw }
}

export const __checkupTest = {
  clampRange, findingsFor, displayPathOf, downmixToStereo, MIN_RANGE_SEC, validateRangeEarly, requestKeyOf,
}
