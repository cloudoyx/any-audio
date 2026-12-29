import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { projectDir, resolveInside, newItemId } from './paths.js'
import { createProject, readMaterialIndex, writeMaterialIndex, saveProject } from './store.js'
import { exclusive, committed } from './versions.js'
import { windows, editClip, updateSections, cut, globalEdit } from './bar-edit.js'
import { range, selected } from './composition.js'
import { arrangement, seconds, performanceScore } from './parts.js'
import { sliceEnvelopes } from './envelopes.js'
import { validateProject } from './schema.js'
import { isToolEnabled, readToolSwitches } from '../tools/switches.js'

function audioSlices(item,list) {
  return cut(item.startSec,item.startSec+item.outSec-item.inSec,list).map((span,i) => {
    const offset = seconds(span.left-item.startSec)
    const length = seconds(span.right-span.left)
    return { ...item,id:i ? newItemId() : item.id,startSec:span.start,
      inSec:seconds(item.inSec+offset),outSec:seconds(item.inSec+offset+length),
      envelopes:sliceEnvelopes(item.envelopes,offset,length),
      fadeInSec:offset ? 0 : item.fadeInSec, fadeOutSec:span.right < item.startSec+item.outSec-item.inSec ? 0 : item.fadeOutSec }
  })
}

// Render in an isolated project. No tool call can replace a user's existing track.
async function perform(root,job,signal) {
  const { material, music, sing, item } = job
  const kind = music ? 'music' : 'sing'
  if (!isToolEnabled(readToolSwitches(),kind)) throw new Error('请先打开工具 ' + kind)
  const { id } = await createProject(root,{ name:'演奏' })
  const exec = { arrangementRoot:root,signal }
  if (music) {
    const { musicToolDefinition } = await import('../tools/music.js')
    const { sampleRate,tailSec,peakDb,font,gain } = material.source.performance ?? {}
    const stems = material.kind === 'music-stem'
    if (stems && Number.isFinite(gain)) exec.stemGain = gain
    await musicToolDefinition.execute({ projectId:id,score:music,stems,durationSec:job.keepTrim ? material.durationSec : item.outSec,
      sampleRate,tailSec,peakDb,font },exec)
  } else {
    const { singToolDefinition } = await import('../tools/sing.js')
    await singToolDefinition.execute({ projectId:id,...sing },exec)
  }
  const { materials } = await readMaterialIndex(root,id)
  if (materials.length !== 1) throw new Error('演奏结果数量不符')
  const m = materials[0]
  item.material = m.id
  if (job.keepTrim && item.outSec > m.durationSec) throw new Error('新演奏不足原剪辑长度，未修改工程')

  if (item.outSec > m.durationSec) {
    item.outSec = m.durationSec
    item.envelopes = sliceEnvelopes(item.envelopes,0,item.outSec)
  }
  return { dir:projectDir(root,id),material:m }
}

export function editArrangement(root,id,args,exec) {
  return exclusive(root,id,async () => {
    const before = await committed(root,id)
    const project = structuredClone(before.project)
    if (args.mode === 'replace_material' || args.mode === 'edit_notes')
      return editOne(root,id,args,exec,before,project)
    const { time,bars } = windows(project,args)
    const entries = await arrangement(root,project,before.index)
    const available = entries.filter(e => e.parts?.some(p => selected(e,p,args)))
    if (!available.length) throw new Error('未找到匹配的可编辑声部，请查看 summary')
    const { start,end } = range(project,args)
    if (['replace','copy','repeat','move'].includes(args.operation) &&
        !available.some(({ item }) => item.startSec < end && item.startSec+item.outSec-item.inSec > start))
      throw new Error('来源小节没有选中的谱面片段，请核对范围')
    if (args.scope === 'all' && (args.trackIds?.length || args.partNames?.length || args.excludeTracks?.length) &&
        !['copy','repeat','replace'].includes(args.operation))
      throw new Error('全曲插入、删除或移动会影响所有声部。请去掉筛选，或用 selected 只改所选部分')
    for (const track of [...(args.trackIds ?? []),...(args.excludeTracks ?? []),...(args.audioTracks ?? [])])
      if (!project.tracks.some(t => t.id === track)) throw new Error('找不到轨道 ' + track)
    for (const name of args.partNames ?? []) if (!available.some(e => e.parts.some(p => p.name === name)))
      throw new Error('找不到声部 ' + name)
    const jobs = [], unchangedAudio = new Set(), changed = new Set()
    for (const entry of entries) {
      const { item,track,parts,material } = entry
      const pos = track.items.indexOf(item)
      if (!parts) {
        if (args.audioTracks?.includes(track.id)) {
          track.items.splice(pos,1,...audioSlices(item,time))
          changed.add(track.name)
        } else unchangedAudio.add(track.name)
        continue
      }
      const plan = editClip(entry,args,time)
      if (!plan) continue
      changed.add(track.name)
      if (plan.remove) track.items.splice(pos,1)
      else {
        track.items[pos] = plan.item
        if (plan.music || plan.sing) jobs.push({ ...plan,material })
      }
    }
    project.arrangementRevision = randomUUID()
    updateSections(project,args,bars)
    validateProject(project)
    const report = { changed:[...changed],performances:jobs.length,unchangedAudio:[...unchangedAudio],hasVideo:!!project.video,videoUnchanged:true }
    if (['copy','repeat'].includes(args.operation)) {
      report.excludedTracks = project.tracks.filter(t => args.excludeTracks?.includes(t.id)).map(t => ({
        trackId:t.id,name:t.name,copied:false,timeline:globalEdit(args) ? 'make_space' : 'unchanged'
      }))
    }
    if (args.previewOnly) return { ...report,previewOnly:true }
    return commitPerformance(root,id,before,project,jobs,exec,report,'小节编辑 ' + args.operation)
  })
}

async function editOne(root,id,args,exec,before,project) {
  const track = project.tracks.find(t => t.items.some(c => c.id === args.clipId))
  const itemToEdit = track?.items.find(c => c.id === args.clipId)
  const [entry] = itemToEdit ? await arrangement(root,{ ...project,tracks:[{ ...track,items:[itemToEdit] }] },before.index) : []
  if (!entry) throw new Error('请从 read 选择有效的 clipId')
  const { item,material,parts,score,singing } = entry
  const report = { clipId:item.id, previousMaterial:item.material }
  if (args.expectedMaterialId && args.expectedMaterialId !== item.material)
    throw new Error('素材已变更，请重新读取 expectedMaterialId')
  if (args.mode === 'replace_material') {
    const next = before.index.materials.find(m => m.id === args.materialId)
    if (!next) throw new Error('请从 read 选择同工程中的 materialId')
    const { access } = await import('node:fs/promises')
    await access(resolveInside(projectDir(root,id),next.file))
    item.inSec = args.inSec ?? item.inSec
    item.outSec = args.outSec ?? item.outSec
    if (item.outSec > next.durationSec || item.outSec <= item.inSec)
      throw new Error('新素材不足以覆盖裁剪范围，请明确指定有效的 inSec 和 outSec')
    item.material = next.id
    Object.assign(report,{ materialId:next.id,inSec:item.inSec,outSec:item.outSec })
  } else {
    if (!parts) throw new Error(entry.error || '片段无可编辑谱面')
    const part = parts.find(p => p.index === (args.partIndex ?? parts[0].index))
    if (!part) throw new Error('无此声部，请先省略 partIndex 查询声部')
    const notes = singing ? score.notes.map(n => [n.start,n.dur,n.midi,n.lyric]) : score.tracks[part.index].notes
    const offset = Math.max(0,args.offset ?? 0)
    const end = Math.min(notes.length,offset+Math.min(200,Math.max(1,args.limit ?? 60)))
    if (args.noteEdits === undefined) return {
      ...report, parts:parts.map(p => ({ partIndex:p.index,name:p.name })),partIndex:part.index,
      singing, projectOffsetSec:item.startSec-item.inSec, total:notes.length,
      notes:notes.slice(offset,end).map((note,i) => ({ index:i+offset,note })),
      nextOffset:end < notes.length ? end : undefined
    }
    if (!args.noteEdits.length || args.expectedMaterialId !== item.material)
      throw new Error('请先用 edit_notes 读取原音符，提供当前 expectedMaterialId 和非空 noteEdits')
    const seen = new Set()
    for (const { index,pitch,velocity,lyric } of args.noteEdits) {
      const n = notes[index]
      if (!Number.isInteger(index) || !n || seen.has(index)) throw new Error('音符序号无效或重复')
      seen.add(index)
      if (pitch === undefined && velocity === undefined && lyric === undefined) throw new Error('缺少音符改动')
      if (pitch !== undefined && (!Number.isInteger(pitch) || pitch < 0 || pitch > 127))
        throw new Error('pitch 为 0–127 的 MIDI 整数')
      if (singing) {
        if (velocity !== undefined || n[2] == null) throw new Error('歌声只支持修改有音高的音符及歌词')
        n[2] = pitch ?? n[2]
        n[3] = lyric ?? n[3]
      } else {
        if (lyric !== undefined) throw new Error('器乐不支持歌词')
        if (velocity !== undefined && (!Number.isInteger(velocity) || velocity < 1 || velocity > 127))
          throw new Error('velocity 为 1–127 的整数')
        const array = Array.isArray(n)
        const key = array ? 2 : ['p','pitch','n','note'].find(k => n[k] != null)
        if (pitch !== undefined) {
          if (Array.isArray(n[key])) throw new Error('和弦不能直接替换成单音')
          n[key] = pitch
        }
        if (velocity !== undefined) n[array ? 3 : ('v' in n ? 'v' : 'velocity')] = velocity
      }
    }
    const job = { item,material,keepTrim:true }
    if (singing) {
      const breaks = new Set((score.phrases ?? []).slice(1).map(p => p.scoreStart))
      const result = []
      for (const n of notes) {
        const last = result.at(-1)
        if (last && breaks.has(n[0])) result.push([last[0]+last[1],0.02,null,''])
        result.push(n)
      }
      job.sing = { notes:result,voicebank:score.voicebank,device:score.device }
    } else {
      job.music = { ...performanceScore(score,parts),automation:(score.automation ?? []).filter(a => parts.some(p => p.name === (a.track ?? a.name))) }
    }
    report.edited = seen.size
    if (args.previewOnly) return { ...report,previewOnly:true }
    project.arrangementRevision = randomUUID()
    return commitPerformance(root,id,before,project,[job],exec,report,'修改音符')
  }
  project.arrangementRevision = randomUUID()
  validateProject(project)
  if (args.previewOnly) return { ...report,previewOnly:true }
  if (JSON.stringify(await committed(root,id)) !== JSON.stringify(before)) throw new Error('工程已变化，请重新读取')
  await saveProject(root,project,{ by:'agent',note:'替换片段素材' })
  return report
}

async function commitPerformance(root,id,before,project,jobs,exec,report,note) {
    const dir = projectDir(root,id)
    const tmp = join(root,'.anyaudio','tmp')
    await mkdir(tmp,{ recursive:true })
    const staging = await mkdtemp(join(tmp,'arrange-'))
    const added = [],moved = []
    try {
      for (const job of jobs) added.push(await perform(staging,job,exec?.signal))
      validateProject(project)
      exec?.signal?.throwIfAborted()
      if (JSON.stringify(await committed(root,id)) !== JSON.stringify(before)) throw new Error('演奏期间工程已变化，请重新读取')
      const index = { materials:[...before.index.materials,...added.map(a => a.material)] }
      try {
        for (const { dir:from,material:m } of added) {
          for (const file of [m.file,m.source.snapshot,m.source.score,'materials/'+m.id+'.peaks.json'].filter(Boolean)) {
            const path = resolveInside(dir,file)
            await rename(resolveInside(from,file),path)
            moved.push(path)
          }
        }
        await writeMaterialIndex(root,id,index)
        await saveProject(root,project,{ by:'agent',note })
      } catch (error) {
        await writeMaterialIndex(root,id,before.index)
        for (const path of moved) await rm(path,{ force:true })
        throw error
      }
      if (jobs[0]?.keepTrim) report.materialId = jobs[0].item.material
      return report
    } finally { await rm(staging,{ recursive:true,force:true }) }
}
