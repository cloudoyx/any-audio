/**
 * Standard MIDI export, one file per instrument track.
 *
 * This is the clip bay's button, not a tool: the scores are the ones
 * `anyaudio_music` already froze into `sources/<materialId>.score.json`, so a
 * project rendered before those snapshots existed simply has nothing to export.
 *
 * What goes in is what the person would keep working with in a DAW: notes,
 * velocities and the CC11 expression curve. Mix CCs (volume, pan, sends) and
 * program/bank are deliberately left out — the instruments are replaced by the
 * person's own at the other end.
 */
import { createHash } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { MIDIBuilder } from 'spessasynth_core'

import { projectDir, resolveInside, safeName } from '../project/paths.js'
import { readMaterialIndex, readProject } from '../project/store.js'
import { normalizeScore } from '../project/score.js'
import { compileScore } from './score.js'

const MIDI_DIR = 'midi'
/** Ticks per quarter note: the value a DAW reads without second-guessing. */
const PPQ = 480
/** The score counts seconds; a tempo is only what turns seconds into ticks. */
const BPM = 120

function ticksAt(second, { bpm = BPM, ppq = PPQ } = {}) {
  return Math.max(0, Math.round((second * bpm * ppq) / 60))
}

/**
 * One track as a standalone MIDI file.
 *
 * Events are added in tick order because the writer appends deltas as they come:
 * at the same tick a controller change goes first (so a note starts with the
 * right expression), then note-offs, then note-ons.
 *
 * Exported so the ordering can be tested without building a project.
 */
export function buildTrackMidi(track, { bpm = BPM, ppq = PPQ } = {}) {
  const builder = new MIDIBuilder({ format: 0, timeDivision: ppq, initialTempo: bpm })
  // 0x03 is the sequence/track name meta. The builder's option does not reach
  // the parsed track name in every writer path, so it is written explicitly.
  if (track.name) builder.addEvent(0, 0, 0x03, new TextEncoder().encode(track.name))
  const events = []
  for (const note of track.notes) {
    events.push({ tick: ticksAt(note.start, { bpm, ppq }), order: 2, kind: 'on', note })
    events.push({ tick: ticksAt(note.start + note.duration, { bpm, ppq }), order: 1, kind: 'off', note })
    // A lyric syllable rides at the note's onset as a standard lyric meta event.
    // An empty lyric is a melisma holding the previous syllable, so it writes
    // nothing; repeating the syllable would make a DAW sing it twice.
    if (note.lyric) {
      events.push({ tick: ticksAt(note.start, { bpm, ppq }), order: 0.5, kind: 'lyric', value: note.lyric })
    }
  }
  for (const event of track.events) {
    if (event.type !== 'cc' || event.controller !== 11) continue
    events.push({ tick: ticksAt(event.t, { bpm, ppq }), order: 0, kind: 'cc', value: event.value })
  }
  events.sort((a, b) => a.tick - b.tick || a.order - b.order)
  for (const event of events) {
    if (event.kind === 'cc') {
      builder.controllerChange(event.tick, 0, track.channel, 11, event.value)
    } else if (event.kind === 'lyric') {
      builder.addEvent(event.tick, 0, 0x05, new TextEncoder().encode(event.value))
    } else if (event.kind === 'on') {
      builder.noteOn(event.tick, 0, track.channel, event.note.midi, event.note.velocity)
    } else {
      builder.noteOff(event.tick, 0, track.channel, event.note.midi)
    }
  }
  return Buffer.from(builder.writeMIDI())
}

/**
 * One singing clip as project-time notes.
 *
 * The clip's in/out points trim the score exactly as the arrangement trims the
 * audio: a note that starts before the in point loses its head, one that runs
 * past the out point loses its tail, and a note entirely outside is silent.
 * Times are project seconds, so clips keep where they were placed.
 */
export function vocalNotesForClip(score, item) {
  const from = Math.max(0, Number(item?.inSec) || 0)
  const scoreEnd = Number(score?.materialDurationSec) || Number(score?.durationSec) || 0
  const to = Math.min(scoreEnd || Infinity, Number(item?.outSec) || scoreEnd)
  const clipStart = Math.max(0, Number(item?.startSec) || 0)
  if (!(to > from)) return []
  const notes = []
  for (const note of score?.notes ?? []) {
    const start = Math.max(Number(note.start), from)
    const end = Math.min(Number(note.start) + Number(note.dur), to)
    if (!(end - start > 1e-3)) continue
    notes.push({
      start: Number((clipStart + start - from).toFixed(6)),
      duration: Number((end - start).toFixed(6)),
      midi: note.midi,
      velocity: 96,
      lyric: note.lyric ?? '',
    })
  }
  return notes.sort((a, b) => a.start - b.start || a.midi - b.midi)
}

/**
 * Every vocal track of a project, placed and trimmed. Scores are read from the
 * material the clip points at, so an applied edit exports the new take and the
 * original material is irrelevant.
 */
export async function readProjectVocalTracks(workspaceRoot, projectId, { project, index } = {}) {
  const loadedProject = project ?? await readProject(workspaceRoot, projectId)
  const loadedIndex = index ?? await readMaterialIndex(workspaceRoot, projectId)
  const root = projectDir(workspaceRoot, projectId)
  const byId = new Map((loadedIndex.materials ?? []).map((material) => [material.id, material]))
  const cache = new Map()
  const skipped = []
  const tracks = []
  for (const track of loadedProject.tracks ?? []) {
    const notes = []
    for (const item of track.items ?? []) {
      const material = byId.get(item.material)
      const scoreRel = material?.source?.score
      if (typeof scoreRel !== 'string') continue
      let score = cache.get(item.material)
      if (score === undefined) {
        try {
          const raw = JSON.parse(await readFile(resolveInside(root, scoreRel, 'material source.score'), 'utf8'))
          score = normalizeScore(raw, { materialId: item.material })
        } catch (error) {
          skipped.push(`${track.name || track.id}: ${material?.label || item.material} score unreadable (${error.message})`)
          score = null
        }
        cache.set(item.material, score)
      }
      if (!score) continue
      notes.push(...vocalNotesForClip(score, item))
    }
    if (notes.length) tracks.push({ name: track.name, channel: 0, notes, events: [] })
  }
  return { tracks, skipped }
}

/**
 * The distinct scores a project holds: the same score written onto every stem
 * material is one score, not one per stem. Anything unreadable is reported in
 * `skipped` instead of failing the whole click or vanishing silently.
 */
export async function readProjectScores(workspaceRoot, projectId) {
  const index = await readMaterialIndex(workspaceRoot, projectId)
  const root = projectDir(workspaceRoot, projectId)
  const scores = new Map()
  const skipped = []
  for (const material of index.materials ?? []) {
    const snapshot = material?.source?.snapshot
    if (typeof snapshot !== 'string' || !snapshot.endsWith('.score.json')) continue
    let text
    try {
      text = await readFile(resolveInside(root, snapshot, 'source.snapshot'), 'utf8')
    } catch {
      // The snapshot is gone, or the index was hand-edited to point outside the
      // project. The music itself is still there; only its MIDI cannot be made.
      skipped.push(`${material?.label ?? material?.id ?? 'score'}: snapshot unreadable`)
      continue
    }
    const key = createHash('sha1').update(text).digest('hex').slice(0, 8)
    if (scores.has(key)) continue
    try {
      scores.set(key, { key, score: JSON.parse(text) })
    } catch (error) {
      skipped.push(`${material?.label ?? material?.id ?? 'score'}: ${error.message}`)
    }
  }
  return { scores: [...scores.values()], skipped: [...new Set(skipped)] }
}

/**
 * Write `<project>/midi/<title>-<key>/<track>.mid` for every score in the
 * project. The folder is keyed by the score's content, so clicking twice
 * replaces the same files instead of piling up copies.
 */
export async function exportProjectMidi({ workspaceRoot, projectId }) {
  const { scores, skipped } = await readProjectScores(workspaceRoot, projectId)
  let project = null
  try {
    project = await readProject(workspaceRoot, projectId)
  } catch {
    // The music half already read what it needed; a project file that vanished
    // still exported its scores, so the vocal half simply has nothing to add.
  }
  const outRoot = join(projectDir(workspaceRoot, projectId), MIDI_DIR)
  const files = []
  let vocalTracks = 0
  for (const { key, score } of scores) {
    let compiled
    try {
      compiled = compileScore(score)
    } catch (error) {
      skipped.push(`${score?.title ?? key}: ${error.message}`)
      continue
    }
    const title = safeName(String(score?.title ?? '').trim(), 'score')
    const folder = `${title}-${key}`
    const dir = join(outRoot, folder)
    // Replace, do not merge: a track renamed since the last click must not leave
    // its old file behind.
    await rm(dir, { recursive: true, force: true })
    const tracks = compiled.tracks.filter((track) => track.notes.length > 0)
    if (tracks.length === 0) continue
    await mkdir(dir, { recursive: true })
    const used = new Set()
    for (const track of tracks) {
      const base = safeName(track.name, 'track')
      let name = base
      for (let suffix = 2; used.has(name); suffix++) name = `${base}-${suffix}`
      used.add(name)
      await writeFile(join(dir, `${name}.mid`), buildTrackMidi(track))
      files.push(`${MIDI_DIR}/${folder}/${name}.mid`.replace(/\\/g, '/'))
    }
  }

  // Vocal tracks: one file per singing track, placed and trimmed by the
  // arrangement, with the frozen (or applied) score's notes and lyrics.
  if (project) {
    const vocal = await readProjectVocalTracks(workspaceRoot, projectId, { project })
    skipped.push(...vocal.skipped)
    if (vocal.tracks.length) {
      const signature = createHash('sha1')
        .update(JSON.stringify({
          project: project.id,
          tracks: vocal.tracks.map((track) => ({
            name: track.name,
            notes: track.notes.map((note) => [note.start, note.duration, note.midi, note.lyric]),
          })),
        }))
        .digest('hex')
        .slice(0, 8)
      const folder = `${safeName(project.name, 'project')}-vocal-${signature}`
      const dir = join(outRoot, folder)
      await rm(dir, { recursive: true, force: true })
      await mkdir(dir, { recursive: true })
      const used = new Set()
      for (const track of vocal.tracks) {
        const base = safeName(track.name, 'vocal')
        let name = base
        for (let suffix = 2; used.has(name); suffix++) name = `${base}-${suffix}`
        used.add(name)
        await writeFile(join(dir, `${name}.mid`), buildTrackMidi(track))
        files.push(`${MIDI_DIR}/${folder}/${name}.mid`.replace(/\\/g, '/'))
        vocalTracks++
      }
    }
  }

  return {
    dir: scores.length > 0 || vocalTracks > 0 ? outRoot : null,
    files,
    scores: scores.length,
    vocalTracks,
    skipped: [...new Set(skipped)],
  }
}
