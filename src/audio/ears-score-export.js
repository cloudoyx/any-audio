import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, isAbsolute, resolve } from 'node:path'
import { materialsDir, projectDir, resolveInside, SOURCES_DIR } from '../project/paths.js'

export const SCORE_EXPORT_KIND = 'anyaudio-score-file-v1'

/**
 * The perform reader only understands packed project score rows. Music is
 * authored as short note objects, so the exported audit score is a separate
 * compiled copy; the authored frozen snapshot stays untouched for MIDI/editing.
 */
const TRACK_SOURCE_FIELDS = ['source', 'sourceKind', 'preset', 'presetName', 'instrument', 'program', 'bank', 'fallback', 'vst3Fallback', 'font']

/** Audio-source identity travels with the audit score; it is never guessed from notes. */
function trackSourceInfo(track) {
  const info = {}
  for (const key of TRACK_SOURCE_FIELDS) {
    const value = track?.[key]
    if (value === undefined || value === null || value === '') continue
    if (typeof value === 'string') info[key] = value.trim()
    else if (typeof value === 'number' && Number.isFinite(value)) info[key] = value
    else if (typeof value === 'boolean' && (key === 'fallback' || key === 'vst3Fallback')) info[key] = value
    else if (key === 'instrument' && typeof value === 'object' && !Array.isArray(value)) {
      const picked = {}
      for (const field of ['name', 'program', 'bank', 'presetName']) if (value[field] !== undefined) picked[field] = value[field]
      if (Object.keys(picked).length) info[key] = picked
    }
  }
  for (const key of Object.keys(info)) if (info[key] === '') delete info[key]
  return info
}

export function scoreRowsForEars(compiled, tracks = compiled.tracks) {
  const rows = []
  const ledger = []
  for (const track of tracks) {
    const raw = Array.isArray(track.notes) ? track.notes : []
    const drums = track.drums === true || track.kit === true
    const report = { name: String(track.name ?? ''), kind: drums ? 'drums' : 'melodic', raw: raw.length, covered: 0, unsupported: 0, unsupportedReasons: {}, written: 0 }
    const notes = []
    const reject = (reason) => {
      report.unsupported += 1
      report.unsupportedReasons[reason] = (report.unsupportedReasons[reason] ?? 0) + 1
    }
    for (const note of raw) {
      const start = Number(note?.start ?? note?.t)
      const length = Number(note?.duration ?? note?.dur ?? note?.d)
      const midi = Number(note?.midi ?? note?.pitch ?? note?.p)
      if (!Number.isFinite(start) || start < 0) { reject('开始时间无效或早于 0'); continue }
      if (!Number.isFinite(length) || length <= 0) { reject('时值无效或不大于 0'); continue }
      if (!Number.isFinite(midi) || !Number.isInteger(midi) || midi < 0 || midi > 127) { reject('音高不是 0–127 的整数 MIDI 键'); continue }
      notes.push([
        Number(start.toFixed(4)),
        Number(length.toFixed(4)),
        midi,
        Math.max(1, Math.min(127, Math.round(Number(note.velocity ?? note.vel ?? 88)))),
      ])
    }
    report.covered = raw.length - report.unsupported
    report.written = notes.length
    ledger.push(report)
    rows.push({ name: report.name, ...trackSourceInfo(track), ...(drums ? { drums: true } : {}), notes })
  }
  return {
    kind: SCORE_EXPORT_KIND,
    version: 1,
    title: compiled.title ?? 'untitled',
    durationSec: Number(Number(compiled.durationSec ?? compiled.endSec ?? 0).toFixed(4)),
    tracks: rows,
    exportCoverage: {
      raw: ledger.reduce((sum, row) => sum + row.raw, 0),
      covered: ledger.reduce((sum, row) => sum + row.covered, 0),
      written: ledger.reduce((sum, row) => sum + row.written, 0),
      unsupported: ledger.reduce((sum, row) => sum + row.unsupported, 0),
      tracks: ledger,
    },
  }
}

/** Every authored track, including ones not written, and why nothing was lost silently. */
export function exportCoverageLines(document) {
  const ledger = document?.exportCoverage
  if (!ledger) return []
  const lines = [`导出覆盖：原始 ${ledger.raw} 项，写入 ${ledger.written} 项` + (ledger.unsupported ? `，未支持 ${ledger.unsupported} 项` : '')]
  for (const track of ledger.tracks ?? []) {
    if (!track.unsupported) continue
    const reasons = Object.entries(track.unsupportedReasons ?? {}).map(([reason, count]) => `${reason}×${count}`).join('，')
    lines.push(`　「${track.name}」未支持 ${track.unsupported} 项（${reasons}）；核对其余 ${track.covered} 项。`)
  }
  return lines
}

export function resolveEarsFiles(workspaceRoot, projectId, paths = {}) {
  let root = null
  if (workspaceRoot) {
    const raw = String(workspaceRoot).trim()
    root = isAbsolute(raw) ? raw : resolve(raw)
  }
  const materialIndex = root && projectId ? join(projectDir(root, projectId), 'materials', 'index.json') : null
  return { workspaceRoot: root, projectId: projectId ?? null, materialIndex, ...paths }
}

export function writeMusicAudit(workspaceRoot, projectId, compiled, { scoreTracks = null, stemNames = [] } = {}) {
  const dir = projectDir(workspaceRoot, projectId)
  const rel = `${SOURCES_DIR}/music-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.ears-score.json`
  const path = resolveInside(dir, rel, 'ears score')
  mkdirSync(dirname(path), { recursive: true })
  const tracks = compiled.tracks.filter((track) => !scoreTracks?.length || scoreTracks.includes(track.name))
  const document = scoreRowsForEars(compiled, tracks)
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
  return { path, rel, document }
}

function scoreTrackFor(document, entry, index) {
  const tracks = document?.tracks ?? []
  const byName = tracks.findIndex((track) => track.name === entry?.trackName)
  if (byName >= 0) return { index: byName, name: tracks[byName].name }
  // VST3 / mixed renders can add a suffix to a repeated track name; the stem is
  // still the index-th compiled track that was rendered.
  if (index >= 0 && index < tracks.length) return { index, name: tracks[index].name }
  return null
}

/** The audio a music material is, and what score was actually rendered for it. */
export function inspectMusicMaterials(workspaceRoot, projectId, attached = [], { score = null, scoreTracks = null, stems = false } = {}) {
  const dir = projectDir(workspaceRoot, projectId)
  const entries = attached.map((entry, index) => {
    const audio = entry?.file ? resolveInside(dir, entry.file, 'music material audio') : null
    return {
      materialId: entry.materialId,
      trackName: entry.trackName,
      trackId: entry?.trackId ?? null,
      clipId: entry?.clipId ?? null,
      startSec: entry?.startSec ?? 0,
      audio: audio && existsSync(audio) ? audio : null,
      audioFile: entry?.file ?? null,
      kind: stems ? 'stem' : 'mix',
      scoreTrack: stems ? scoreTrackFor(score?.document, entry, index) : null,
    }
  })
  const onDisk = entries.filter((entry) => entry.audio)
  if (!score) return { entries, perform: [], coord: [], score: null, gaps: [{ reason: '没有可用的核查谱面，本次没有生成演奏核查调用' }] }
  const selected = score.document.tracks
  const performance = []
  const gaps = []
  for (const entry of entries) {
    if (!entry.audio) {
      gaps.push({ trackName: entry.trackName, materialId: entry.materialId, reason: `音频文件不存在（${entry.audioFile ?? '未记录路径'}），这条没有核查` })
      continue
    }
    // A mixdown is checked against all parts; a stem is checked against its own part.
    const forEntry = entry.kind === 'mix'
      ? selected
      : selected.filter((track) => entry.scoreTrack ? track.name === entry.scoreTrack.name : track.name === entry.trackName)
    if (!forEntry.length) {
      gaps.push({ trackName: entry.trackName, materialId: entry.materialId, reason: `这条分轨在核查谱面里没有同名轨（谱面有：${selected.map((track) => track.name).join(' / ')}），未生成核查调用` })
      continue
    }
    const args = { input: entry.audio, tasks: ['perform'], score: score.path }
    if (entry.kind === 'stem' && Number.isFinite(entry.scoreTrack?.index)) args.scoreTracks = [entry.scoreTrack.name]
    performance.push({
      materialId: entry.materialId,
      trackName: entry.trackName,
      kind: entry.kind,
      scoreTracks: forEntry.map((track) => track.name),
      args,
      note: entry.kind === 'mix'
        ? '单条混音对整份谱：核起音、漏奏、多出起音、整体偏移与漂移；混音不逐音判音高。'
        : '这条分轨只对它在本次实际渲染的声部：单轨对单轨才逐音核对音高。',
    })
  }
  const coord = onDisk.length >= 2
    ? [{
      sources: onDisk.map((entry) => ({ path: entry.audio, label: entry.trackName || entry.materialId })),
      args: { input: onDisk[0].audio, tasks: ['coord'], sources: onDisk.map((entry) => ({ path: entry.audio, label: entry.trackName || entry.materialId })) },
      note: '把同一次渲染的各分轨原样填进 sources；第一条是参考声部。只比较节奏错位与持续和声冲突，错位不等于任何一方有错。',
    }]
    : []
  const tracks = score.document.tracks.map((track) => ({ name: track.name, notes: track.notes.length, kind: track.drums ? 'drums' : 'melodic', ...trackSourceInfo(track) }))
  const coverage = score.document.exportCoverage ?? null
  return {
    entries, perform: performance, coord, gaps,
    score: { path: score.path, file: score.rel, kind: score.document.kind, durationSec: score.document.durationSec, tracks, sourceInfo: tracks.map(trackSourceInfo), coverage, exportCoverage: score.document.exportCoverage ?? null },
  }
}
