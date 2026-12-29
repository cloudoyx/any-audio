import { createHash, randomUUID } from 'node:crypto'
import { atBar, timing, barPosition } from './music-grid.js'
import { arrangement, visibleNotes, seconds } from './parts.js'
import { exclusive, committed } from './versions.js'
import { readProject, readDraft, readMaterialIndex, saveProject } from './store.js'

export function sectionOf(sections, ref) {
  const matches = sections.filter(s => s.id === ref || s.name === ref)
  if (matches.length !== 1) throw new Error('段落不存在或重名，请使用段落 ID')
  return matches[0]
}
export function range(project,args) {
  const { bar, bars } = args.section ? sectionOf(project.composition?.sections ?? [],args.section) : args
  if (!Number.isSafeInteger(bar) || bar < 1 || !Number.isSafeInteger(bars) || bars < 1)
    throw new Error('用起始小节 bar 和长度 bars 指定范围，从 1 开始')
  const start = atBar(project.musicGrid,{ bar })
  const end = atBar(project.musicGrid,{ bar:bar + bars })
  return { bar,bars,start,end }
}
export function selected(entry,part,args) {
  return (!args.trackIds?.length || args.trackIds.includes(entry.track.id)) &&
    (!args.partNames?.length || args.partNames.includes(part.name)) &&
    !args.excludeTracks?.includes(entry.track.id)
}
function fingerprint(project) {
  const refs = project.tracks.map(t => [t.id,t.name,t.muted,t.solo,t.items.map(i => [i.material,i.startSec,i.inSec,i.outSec,i.muted])])
  return createHash('sha256').update(JSON.stringify([project.musicGrid,refs])).digest('hex')
}
function describe(project,entries,args) {
  const { sections = [], intent, stamp } = project.composition ?? {}
  const grid = project.musicGrid
  const { start,end } = args.section || args.bar != null || args.bars != null
    ? range(project,args) : { start:0,end:Infinity }
  const current = fingerprint(project)
  const voices = [], unavailable = [], detail = []
  const spans = sections.map(s => {
    const { stamp: saved, ...info } = s
    const bounds = grid ? range(project,s) : null
    return { ...info, review: !!s.note && saved !== current, bounds, parts:new Set() }
  }).filter(s => !s.bounds || s.bounds.start < end && s.bounds.end > start)
  let last = 0
  for (const entry of entries) {
    const { track, item, parts, error } = entry
    if (item.startSec >= end || item.startSec + item.outSec - item.inSec <= start) continue
    const svc = entry.material?.source?.svc
    if (svc) {
      const part = { name:entry.material.source.label || '换声' }
      if (selected(entry,part,args)) {
        const stop = item.startSec + item.outSec - item.inSec
        voices.push({ track:track.name,trackId:track.id,clip:item.id,material:item.material,
          part:part.name,source:'svc',original:svc.original,count:0,muted:track.muted || item.muted,
          solo:track.solo,start:Math.max(start,item.startSec),end:Math.min(end,stop) })
        for (const s of spans) if (s.bounds && item.startSec < s.bounds.end && stop > s.bounds.start) s.parts.add(part.name)
      }
      continue
    }
    if (!parts && selected(entry,{},args)) unavailable.push({ track:track.name, clip:item.id, reason:error || '无谱面' })
    for (const part of parts ?? []) {
      if (!selected(entry,part,args)) continue
      const notes = visibleNotes(part.notes,item,start,end)
      let low = Infinity, high = -Infinity, first = Infinity, until = 0
      for (const n of notes) {
        low = Math.min(low,n.midi)
        high = Math.max(high,n.midi)
        first = Math.min(first,n.start)
        until = Math.max(until,seconds(n.start + n.duration))
        for (const s of spans) if (s.bounds && n.start < s.bounds.end && n.start + n.duration > s.bounds.start)
          s.parts.add(part.name)
        if (args.detail) detail.push({ clip:item.id,part:part.name,...n,...(grid ? barPosition(grid,n.start,true) : {}) })
      }
      last = Math.max(last,until)
      voices.push({ track:track.name,trackId:track.id,clip:item.id,part:part.name,instrument:part.instrument,
        material:item.material,
        source:part.source, muted:track.muted || item.muted, solo:track.solo, count:notes.length,
        ...(notes.length ? { midi:[low,high], start:first,end:until, notesPerSecond: +(notes.length / (until-first)).toFixed(2) } : {}) })
    }
  }
  const offset = Math.max(0,Number(args.offset) || 0)
  const limit = Math.max(1,Math.min(200,Number(args.limit) || 60))
  return {
    grid, scoredThroughBar:grid && last ? Math.max(0,Math.ceil((last-grid.offsetSec-0.000001)/timing(grid).bar)) : undefined,
    count:voices.reduce((n,v) => n+v.count,0), voices, unavailable,
    intent:intent ? { text:intent,review:stamp !== current } : undefined,
    sections:spans.map(({ bounds,parts,...s }) => ({ ...s,parts:bounds ? [...parts] : undefined })),
    ...(args.detail ? { notes:detail.sort((a,b) => a.start-b.start).slice(offset,offset+limit),
      nextOffset:detail.length > offset+limit ? offset+limit : undefined } : {})
  }
}
export async function composition(root,id,args) {
  if (args.mode === 'summary') {
    const project = await readProject(root,id)
    const entries = await arrangement(root,project,await readMaterialIndex(root,id))
    return { draft:!!await readDraft(root,id), ...describe(project,entries,args) }
  }
  return exclusive(root,id,async () => {
    const { project,index } = await committed(root,id)
    const data = project.composition ??= { sections:[] }
    const stamp = fingerprint(project)
    if (args.intent !== undefined) {
      if (typeof args.intent !== 'string') throw new Error('intent 需要文字')
      data.intent = args.intent
      data.stamp = stamp
    }
    if (args.removeSection) {
      const target = sectionOf(data.sections,args.removeSection)
      data.sections = data.sections.filter(s => s !== target)
    }
    if (args.replaceSections === true) data.sections = []
    for (const input of args.sections ?? []) {
      const s = input.id ? sectionOf(data.sections,input.id) : { id:randomUUID() }
      for (const key of ['name','bar','bars','note']) if (input[key] !== undefined) s[key] = input[key]
      if (typeof s.name !== 'string' || !s.name.trim() || (s.note != null && typeof s.note !== 'string'))
        throw new Error('段落需要名称，备注为可选文字')
      range(project,s)
      if (input.note !== undefined) s.stamp = stamp
      else if (input.bar != null || input.bars != null) delete s.stamp
      if (!input.id) data.sections.push(s)
    }
    data.sections.sort((a,b) => a.bar-b.bar)
    project.arrangementRevision = randomUUID()
    await saveProject(root,project,{ by:'agent', note:'更新段落与创作记录' })
    return describe(project,await arrangement(root,project,index),{})
  })
}
