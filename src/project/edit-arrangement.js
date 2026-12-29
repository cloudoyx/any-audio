import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { projectDir, resolveInside, newItemId } from './paths.js'
import { createProject, readMaterialIndex, writeMaterialIndex, saveProject } from './store.js'
import { exclusive, committed } from './versions.js'
import { windows, editClip, updateSections, cut } from './bar-edit.js'
import { range, selected } from './composition.js'
import { arrangement, seconds } from './parts.js'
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
    await musicToolDefinition.execute({ projectId:id,score:music,stems,durationSec:item.outSec,
      sampleRate,tailSec,peakDb,font },exec)
  } else {
    const { singToolDefinition } = await import('../tools/sing.js')
    await singToolDefinition.execute({ projectId:id,...sing },exec)
  }
  const { materials } = await readMaterialIndex(root,id)
  if (materials.length !== 1) throw new Error('演奏结果数量不符')
  const m = materials[0]
  item.material = m.id
  if (item.outSec > m.durationSec) {
    item.outSec = m.durationSec
    item.envelopes = sliceEnvelopes(item.envelopes,0,item.outSec)
  }
  return { dir:projectDir(root,id),material:m }
}

export function editArrangement(root,id,args,exec) {
  return exclusive(root,id,async dir => {
    const before = await committed(root,id)
    const project = structuredClone(before.project)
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
    const report = { changed:[...changed],performances:jobs.length,unchangedAudio:[...unchangedAudio],videoUnchanged:!!project.video }
    if (args.previewOnly) return { ...report,previewOnly:true }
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
        await saveProject(root,project,{ by:'agent',note:'小节编辑 ' + args.operation })
      } catch (error) {
        await writeMaterialIndex(root,id,before.index)
        for (const path of moved) await rm(path,{ force:true })
        throw error
      }
      return report
    } finally { await rm(staging,{ recursive:true,force:true }) }
  })
}
