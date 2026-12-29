import { randomUUID } from 'node:crypto'
import { atBar } from './music-grid.js'
import { range, sectionOf, selected } from './composition.js'
import { seconds, performanceScore } from './parts.js'
import { sliceEnvelope } from './envelopes.js'

// Each window reads the original once. The destination always uses pre-edit coordinates.
export function windows(project,args) {
  const op = args.operation
  const { bar:a,bars:n } = range(project,args)
  const b = a+n
  const dest = args.toSection ? sectionOf(project.composition?.sections ?? [],args.toSection) : null
  const d = dest?.bar ?? args.toBar
  if (['move','copy','replace'].includes(op) && (!Number.isSafeInteger(d) || d < 1))
    throw new Error('请输入目标小节 toBar 或 toSection')
  if (op === 'replace' && dest && dest.bars !== n) throw new Error('替换段落需要相同长度')
  const times = args.times ?? 1
  if (!Number.isInteger(times) || times < 1 || times > 100) throw new Error('重复次数为 1 至 100')
  const w = (from,to,at=from,extra=false) => ({ from,to,at,extra })
  const tail = Infinity
  let bars
  switch (op) {
    case 'insert': bars = [w(0,a),w(a,tail,b)]; break
    case 'delete': bars = [w(0,a),w(b,tail,a)]; break
    case 'replace': bars = [w(0,d),w(a,b,d,true),w(d+n,tail)]; break
    case 'copy': bars = [w(0,d),w(a,b,d,true),w(d,tail,d+n)]; break
    case 'repeat': bars = [w(0,b),...Array.from({ length:times },(_,i) => w(a,b,b+i*n,true)),w(b,tail,b+times*n)]; break
    case 'move':
      if (d >= a && d <= b) throw new Error('移动目标不能在原段内或紧接原段')
      bars = d < a ? [w(0,d),w(a,b,d),w(d,a,d+n),w(b,tail)]
        : [w(0,a),w(b,d,a),w(a,b,d-n),w(d,tail)]
      break
    default: throw new Error('未知小节操作')
  }
  const sec = bar => bar === 0 ? 0 : bar === tail ? tail : atBar(project.musicGrid,{ bar })
  // Derive both edges from bar coordinates. Adding rounded seconds can put
  // a copied endpoint one microsecond beyond the start of the next window.
  return { bars, time:bars.map(x => ({
    from:sec(x.from),to:sec(x.to),at:sec(x.at),until:sec(x.at+x.to-x.from),extra:x.extra
  })) }
}

export function cut(start,end,list) {
  const spans = []
  for (const { from,to,at,until,extra } of list) {
    const left = Math.max(start,from), right = Math.min(end,to)
    if (left >= right) continue
    const mappedEnd = right === to && until !== undefined ? until : seconds(at + right-from)
    const mappedStart = seconds(at + left-from)
    if (mappedEnd > mappedStart) spans.push({ left,right,start:mappedStart,end:mappedEnd,extra })
  }
  return spans
}

export function updateSections(project,args,list) {
  if (!project.composition || args.operation === 'replace' || !globalEdit(args)) return
  const next = []
  for (const section of project.composition.sections) {
    const spans = cut(section.bar,section.bar+section.bars,list)
    let original
    for (const span of spans) {
      if (!span.extra && original && (args.operation !== 'move' || original.bar+original.bars === span.start)) {
        original.bars = span.end-original.bar
        continue
      }
      const copy = { ...section,bar:span.start,bars:span.end-span.start }
      if (span.extra || original) copy.id = randomUUID()
      if (!span.extra) original = copy
      next.push(copy)
    }
  }
  project.composition.sections = next.sort((a,b) => a.bar-b.bar)
}

export function globalEdit(args) {
  if (args.scope) return args.scope === 'all'
  if (args.trackIds?.length || args.partNames?.length) return false
  return !args.excludeTracks?.length || ['copy','repeat'].includes(args.operation)
}

function noteTime(n) {
  return Array.isArray(n) ? [+n[0],+n[1]] : [+(n.t ?? n.start ?? n.time),+(n.d ?? n.dur ?? n.duration)]
}
function retime(notes,item,list,origin) {
  const offset = item.startSec-item.inSec
  return notes.flatMap(note => {
    const [start,dur] = noteTime(note)
    return cut(Math.max(item.startSec,start+offset), Math.min(offset+item.outSec,start+offset+dur), list)
      .map(s => {
        const t = seconds(s.start-origin), d = seconds(s.end-s.start)
        if (Array.isArray(note)) return [t,d,...note.slice(2)]
        const { t:oldT,start:oldStart,time,d:oldD,dur:oldDur,duration,...rest } = note
        return { ...rest,t,d }
      })
  }).filter(n => noteTime(n)[1] > 0).sort((a,b) => noteTime(a)[0]-noteTime(b)[0])
}

function curve(points,spans,origin,offset) {
  const result = new Map()
  for (const s of spans) {
    for (const p of sliceEnvelope(points,s.left-offset,s.right-s.left)) {
      const atEnd = seconds(p.timeSec) === seconds(s.right-s.left)
      const t = seconds((atEnd ? s.end : Math.min(s.end,s.start+p.timeSec))-origin)
      result.set(t,{ ...p,timeSec:t })
    }
  }
  return [...result.values()]
}
export function editClip(entry,args,time) {
  const { item,score,parts,singing } = entry
  const originalEnd = seconds(item.startSec+item.outSec-item.inSec)
  const keep = [{ from:0,to:Infinity,at:0 }]
  const byPart = parts.map(part => {
    if (selected(entry,part,args)) return time
    return globalEdit(args) && args.operation !== 'replace' ? time.filter(s => !s.extra) : keep
  })
  if (byPart.every(list => list === keep)) return null
  const spans = byPart.map(list => cut(item.startSec,originalEnd,list))
  if (spans.every(s => !s.length)) return { remove:true }
  const all = spans.flat()
  const origin = Math.min(...all.map(s => s.start))
  const end = Math.max(...all.map(s => s.end))
  if (spans.every(list => list.length === 1 && list[0].left === item.startSec && list[0].right === originalEnd && list[0].start === origin))
    return origin === item.startSec ? null : { item:{ ...item,startSec:origin } }

  const durationSec = seconds(end-origin)
  const next = { ...item,startSec:origin,inSec:0,outSec:durationSec }
  const entire = byPart.every(s => s !== keep)
  if (item.envelopes && entire && args.operation !== 'replace') {
    next.envelopes = Object.fromEntries(Object.entries(item.envelopes).map(([key,points]) =>
      [key,curve(points,cut(item.startSec,originalEnd,time),origin,item.startSec)]))
  }
  if (singing) {
    const notes = score.notes.map(n => [n.start,n.dur,n.midi,n.lyric])
    const edited = retime(notes,item,byPart[0],origin)
    if (!edited.length) return { remove:true }
    const breaks = new Set((score.phrases ?? []).slice(1).map(p => p.scoreStart))
    const starts = new Set(retime(notes.filter(n => breaks.has(n[0])),item,byPart[0],origin).map(n => n[0]))
    const result = []
    for (const note of edited) {
      const last = result.at(-1)
      if (last && (starts.has(note[0]) || note[0]-last[0]-last[1] > 0.4))
        result.push([last[0]+last[1],0.02,null,''])
      result.push(note)
    }
    return { item:next,sing:{ notes:result,voicebank:score.voicebank,device:score.device } }
  }
  const performance = performanceScore(score,parts)
  const tracks = performance.tracks.map((track,i) => {
    return { ...track,notes:retime(track.notes,item,byPart[i],origin) }
  })
  if (!tracks.some(t => t.notes.length)) return { remove:true }
  const automation = (score.automation ?? []).flatMap(a => {
    const i = parts.findIndex(p => p.name === (a.track ?? a.name))
    if (i < 0 || !spans[i].length) return []
    const points = a.points.map(p => ({ timeSec:Number(p.t ?? p[0]),value:Number(p.v ?? p.value ?? p[1]) }))
    return [{ ...a,points:curve(points,spans[i],origin,item.startSec-item.inSec).map(p => [p.timeSec,p.value]) }]
  })
  return { item:next,music:{ ...performance,durationSec,tracks,automation } }
}
