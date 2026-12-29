import assert from 'node:assert/strict'
import { mkdtemp,rm,readFile,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { registerAllTools } from '../src/tools/index.js'
import { createProject,readProject,saveProject,readMaterialIndex } from '../src/project/store.js'
import { projectDir } from '../src/project/paths.js'
import { DEFAULT_GRID } from '../src/project/music-grid.js'
import { windows,editClip,updateSections } from '../src/project/bar-edit.js'
import { serializeProject } from '../src/client/clipbay/serialize.js'
import { encodeWav } from '../src/audio/wav.js'

const project = { musicGrid:{ ...DEFAULT_GRID,meter:'6/8',offsetSec:.25 },
  composition:{ sections:[{ id:'bridge',name:'桥',bar:2,bars:4 },{ id:'outro',name:'尾',bar:6,bars:1 }] } }
const args = { operation:'delete',bar:4,bars:2 }
const { time,bars } = windows(project,args)
updateSections(project,args,bars)
assert.equal(project.composition.sections[0].bars,2)
assert.equal(project.composition.sections[1].bar,4)
const entry = { track:{ id:'p' },item:{ startSec:0,inSec:0,outSec:12,envelopes:{ pan:[{ timeSec:0,value:0 },{ timeSec:11,value:1 }] } },
  parts:[{ name:'琴',index:0 }],score:{ tracks:[{ notes:[[4,1,60],[7.5,.75,62],{ start:9,dur:.25,p:61 }] }] } }
const edited = editClip(entry,args,time)
assert.deepEqual(edited.music.tracks[0].notes,[[4,.75,60],[4.75,.5,62],{ p:61,t:6,d:.25 }])
assert.equal(edited.item.envelopes.pan.at(-1).timeSec,8)
assert.throws(() => windows(project,{ operation:'move',section:'桥',toBar:3 }))
assert.equal(editClip(entry,{ ...args,trackIds:['other'] },time),null)
const fractional = windows({ musicGrid:{ ...DEFAULT_GRID,bpm:72 } },{ operation:'copy',bar:13,bars:2,toBar:21 })
const flute = { ...entry,item:{ startSec:0,inSec:0,outSec:161.8,
  envelopes:{ gainDb:[39,62,67,104].map((timeSec,i)=>({timeSec,value:i+1})) } } }
const copied = editClip(flute,{operation:'copy'},fractional.time)
const times = copied.item.envelopes.gainDb.map(p => p.timeSec)
assert.ok(times.includes(73.333333))
assert.ok(times.every((t,i)=>!i || times[i-1]<t))
console.log('6/8, offset, 72 BPM copy, sustained notes, envelopes and section boundaries passed')

const root = await mkdtemp(join(tmpdir(),'anyaudio-076-'))
try {
  const tools = new Map()
  registerAllTools({ tools:{ register(t) { tools.set(t.name,t);return () => {} } } })
  const dsh = tools.get('anyaudio_project')
  const { id } = await createProject(root,{ name:'对白',musicGrid:{ ...DEFAULT_GRID } })
  const execute = (mode,args) => dsh.execute({ mode,projectId:id,...args },{ agent:{ workspaceRoot:root } })
  const sourcePath = join(root,'speech.wav')
  const wave = Float32Array.from({ length:48000 },(_,i) => .08*Math.sin(i/14))
  await writeFile(sourcePath,encodeWav({ sampleRate:48000,channels:[wave,wave] }))
  await execute('add_material',{ sourcePath,trackName:'旁白' })
  const read = await execute('summary')
  assert.equal(read.count,0)
  assert.equal(read.unavailable.length,1)
  const { saved } = await execute('snapshot',{ name:'对白初稿',note:'未调音' })
  const versionId = saved.id
  const draft = await readProject(root,id)
  Object.assign(draft.tracks[0].items[0],{ startSec:1,pan:-.2,gainDb:-4,fx:[{ type:'compressor',ratio:3 }],
    envelopes:{ gainDb:[{ timeSec:0,value:-1 }] } })
  await saveProject(root,draft)
  const diff = await execute('compare_versions',{ versionId })
  for (const name of ['位置','音量','声像','效果器','包络']) assert.ok(diff.changes.join().includes(name),name)
  const mixVersion = await execute('snapshot',{ name:'混音前' })
  const clip = draft.tracks[0].items[0]
  clip.fx[0].ratio = 4
  clip.envelopes.gainDb[0].value = -3
  await saveProject(root,draft)
  const changed = await execute('compare_versions',{versionId:mixVersion.saved.id})
  assert.match(changed.changes.join(),/ratio 3 → 4/)
  assert.match(changed.changes.join(),/value -1 → -3/)
  await execute('restore_snapshot',{ versionId })
  assert.equal((await execute('compare_versions',{ versionId })).count,0)
  const structure = await execute('structure',{ sections:[{ name:'段落',bar:1,bars:2 }] })
  assert.deepEqual(serializeProject(await readProject(root,id)).composition.sections[0].id,structure.sections[0].id)
  await execute('structure',{ removeSection:'段落' })
  assert.equal((await execute('summary')).sections.length,0)
  console.log('DSH registration, unscored project, mix, comparison and restore passed')
  for (const host of ['codex','workbuddy']) {
    const { engineTools } = await import('../'+host+'/mcp/engine-tools.mjs')
    const tool = engineTools().find(t => t.name === 'anyaudio_project')
    const run = (mode,args) => tool.run({ workspaceRoot:root,projectId:id,mode,...args })
    assert.equal((await run('summary')).count,0)
    const v = await run('snapshot',{ name:host })
    assert.equal((await run('compare_versions',{ versionId:v.saved.id })).count,0)
    await run('restore_snapshot',{ versionId })
    console.log(host + ' project tool passed')
  }
  const legacy = process.argv.find(v => v.startsWith('--legacy='))
  if (legacy) {
    const { cp } = await import('node:fs/promises')
    const { listProjects } = await import('../src/project/store.js')
    const origin = legacy.slice('--legacy='.length)
    const wanted = process.argv.find(v => v.startsWith('--name='))?.slice(7)
    const projects = (await listProjects(origin)).filter(p => !wanted || p.name === wanted)
    if (wanted) assert.ok(projects.length,'未找到指定旧工程')
    for (const { id:projectId } of projects) {
      await cp(projectDir(origin,projectId),projectDir(root,projectId),{ recursive:true,errorOnExist:true,force:false })
      if (process.argv.includes('--clip-pair')) {
        const savedProject = await readProject(root,projectId)
        const [first,second] = savedProject.tracks.flatMap(t=>t.items)
        const ears = args => tools.get('anyaudio_ears').execute(args,{agent:{workspaceRoot:root}})
        const request = {tasks:['checkup'],project:projectId,clips:[first.id],
          compareWith:{project:projectId,clips:[second.id]}}
        const { checkup } = await ears(request)
        const comparison = checkup.comparison
        assert.equal(comparison.window.main.fromSec,first.startSec)
        assert.equal(comparison.window.other.fromSec,second.startSec)
        assert.ok(checkup.peaks.samplePeakDb > -70 && comparison.otherMetrics.samplePeakDb > -70)
        const again = await ears(request)
        assert.deepEqual(again.checkup.comparison.window,comparison.window)
        const history = await ears({tasks:['history'],projectId})
        assert.ok(history.entries.length)
        console.log('Aligned clip peaks',checkup.peaks.samplePeakDb,comparison.otherMetrics.samplePeakDb,comparison.window)
      }
      const original = await execute('summary',{ projectId })
      const saved = await execute('snapshot',{ projectId,name:'旧工程' })
      const versionId = saved.saved.id
      if (wanted && process.argv.includes('--notes')) {
        const state = await readProject(root,projectId)
        const { arrangement } = await import('../src/project/parts.js')
        const scored = await arrangement(root,state,await readMaterialIndex(root,projectId))
        const entry = scored.find(e => e.parts && !e.singing && e.parts[0].name.includes('钢琴'))
        assert.ok(entry)
        const clipId = entry.item.id
        const q = await execute('edit_notes',{ projectId,clipId })
        const n = q.notes.find(row => Number.isInteger(row.note[2]))
        assert.ok(n)
        const pitch = n.note[2]+1
        const r = await execute('edit_notes',{ projectId,clipId,expectedMaterialId:q.previousMaterial,noteEdits:[{index:n.index,pitch}] })
        assert.equal((await execute('edit_notes',{ projectId,clipId })).notes[n.index].note[2],pitch)
        entry.item.material = r.materialId
        assert.deepEqual((await readProject(root,projectId)).tracks,state.tracks)
        console.log('Real piano revision and complete mix preservation passed')
      }
      await execute('structure',{ projectId,intent:'重开验证' })
      await execute('restore_snapshot',{ projectId,versionId })
      assert.deepEqual(await execute('summary',{ projectId }),original)
      assert.equal((await execute('compare_versions',{ projectId,versionId })).count,0)
      console.log('Legacy copy restored:',original.voices.length,'parts,',original.unavailable.length,'unscored clips')
    }
  }
  if (process.argv.includes('--video')) {
    const video = join(root,'video.mp4')
    const result = spawnSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','color=s=160x90:d=1','-i',sourcePath,'-shortest',video])
    assert.equal(result.status,0,String(result.stderr))
    await execute('add_material',{ sourcePath:video })
    const { saved:v } = await execute('snapshot',{ name:'配音' })
    const path = join(projectDir(root,id),(await readProject(root,id)).video.path)
    const bytes = await readFile(path)
    await execute('restore_snapshot',{ versionId })
    assert.equal((await readProject(root,id)).video,null)
    await rm(path)
    await execute('restore_snapshot',{ versionId:v.id })
    assert.deepEqual(await readFile(path),bytes)
    assert.equal((await readMaterialIndex(root,id)).materials.length,2)
    console.log('Real video and audio restored')
  }
} finally { await rm(root,{ recursive:true,force:true }) }
