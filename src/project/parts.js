import { readFile } from 'node:fs/promises'
import { compileScore, scoreGainCeiling } from '../audio/score.js'
import { projectDir, resolveInside } from './paths.js'
import { resolveMaterialScore } from './score.js'

export async function sourceParts(dir, material) {
  const { source, kind } = material
  if (source?.svc) return null
  const singing = Boolean(source?.score || kind === 'sing')
  if (singing) {
    const { score, reason } = await resolveMaterialScore(dir,material)
    if (!score) throw new Error(reason || '缺少歌声谱面')
    return { singing, score, parts: [{ index: 0, name: source.label || '演唱', instrument: score.voicebank,
      notes: score.notes.map(n => ({ ...n, duration: n.dur })) }] }
  }
  if (!['music-stem', 'music'].includes(kind)) return null
  if (!source?.snapshot) throw new Error('缺少原谱')
  const raw = JSON.parse(await readFile(resolveInside(dir,source.snapshot), 'utf8'))
  const compiled = compileScore(raw)
  let parts = compiled.tracks.map((t, index) => ({
    index, name: t.name, instrument: raw.tracks[index].instrument ?? t.program,
    source: t.vst3?.id ?? raw.tracks[index].source ?? source.performance?.font,
    notes: t.notes
  }))
  if (kind === 'music-stem') {
    const part = source.performance?.part
    const label = source.label ?? source.trackName ?? material.label
    if (Number.isInteger(part)) parts = parts.filter(t => t.index === part)
    else if (parts.length !== 1) parts = parts.filter(t => t.name.trim() === label?.trim())
    if (parts.length !== 1) throw new Error('无法唯一确定原谱声部')
  }
  return { singing, score: raw, parts }
}

// Isolated stems move to index zero. Keep the original random sequence and CC7 reference.
export function performanceScore(score,parts) {
  const tracks = parts.map((part,i) => {
    const track = { ...score.tracks[part.index],name:part.name }
    if (track.humanize && i !== part.index) {
      const seed = (Number(track.humanize.seed) || 0) + (part.index-i)*7919
      track.humanize = { ...track.humanize,seed }
    }
    return track
  })
  return { ...score,tracks,stemCeilingDb:scoreGainCeiling(score) }
}

export const seconds = n => +n.toFixed(6)
export function visibleNotes(notes, item, from = 0, to = Infinity) {
  const offset = item.startSec - item.inSec
  const left = Math.max(from, item.startSec)
  const right = Math.min(to, offset + item.outSec)
  return notes.flatMap(n => {
    const start = seconds(Math.max(left, offset + n.start))
    const end = seconds(Math.min(right, offset + n.start + n.duration))
    return end > start ? [{ start, duration: seconds(end - start), midi: n.midi, lyric: n.lyric }] : []
  })
}

export async function arrangement(root, project, index) {
  return arrangementFromDirectory(projectDir(root, project.id), { project,index })
}

export async function arrangementFromDirectory(dir,{ project,index }) {
  const cache = new Map()
  const entries = []
  for (const track of project.tracks) for (const item of track.items) {
    const material = index.materials.find(m => m.id === item.material)
    if (!cache.has(item.material)) {
      try {
        if (!material) throw new Error('缺少素材记录')
        cache.set(item.material, await sourceParts(dir, material))
      } catch (e) { cache.set(item.material, { error: e.message }) }
    }
    entries.push({ track, item, material, ...cache.get(item.material) })
  }
  return entries
}
