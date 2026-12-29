import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { musicToolDefinition } from '../src/tools/music.js'
import { arrangement, visibleNotes } from '../src/project/parts.js'
import { createProject, readProject, readMaterialIndex, saveProject } from '../src/project/store.js'
import { DEFAULT_GRID } from '../src/project/music-grid.js'

const root = await mkdtemp(join(tmpdir(), 'anyaudio-live-'))
const exec = { agent: { workspaceRoot: root } }
try {
  const { id } = await createProject(root, { name: '分轨验证', musicGrid: { ...DEFAULT_GRID, bpm: 120 } })
  const score = { tracks: [
    { name: '琴', instrument: 'piano', notes: [[0, 1, 60, 90], [2, 1, 62, 85], [4, 1, 64, 90]] },
    { name: '鼓', drums: true, notes: [[0, 0.2, 36, 90], [4, 0.2, 38, 90]] }
  ].map(t => ({ ...t, source: 'generaluser' })) }
  await musicToolDefinition.execute({ projectId: id, score, stems: true, durationSec: 6 }, exec)
  const project = await readProject(root, id)
  project.tracks[0].name = '改名'
  const clips = project.tracks[0].items
  clips.push({ ...clips[0], id: 'copy', startSec: 6, inSec: 2.5, outSec: 3 })
  await saveProject(root, project)
  const index = await readMaterialIndex(root, id)
  const get = async () => arrangement(root, await readProject(root, id), index)
  const entries = await get()
  assert.deepEqual(entries.map(e => e.parts?.[0].name), ['琴', '琴', '鼓'])
  assert.equal(index.materials[1].source.performance.part, 1)
  assert.equal(index.materials[0].source.performance.take, index.materials[1].source.performance.take)
  assert.deepEqual(entries.map(e => visibleNotes(e.parts[0].notes, e.item).length), [3, 1, 2])
  assert.equal(visibleNotes(entries[1].parts[0].notes, clips[1])[0].duration, 0.5)
  delete index.materials[0].source.performance
  assert.equal((await get())[0].parts.length, 1)
  console.log('Real stems, rename, trim, reopen and legacy mapping passed')
  const { projectToolDefinition } = await import('../src/tools/project.js')
  const tool = (mode,args) => projectToolDefinition.execute({ projectId:id,mode,...args },exec)
  const structure = await tool('structure',{ intent:'轻',sections:[{ name:'桥',bar:2,bars:1,note:'琴' }] })
  assert.equal(structure.count,6)
  assert.deepEqual(structure.sections[0].parts,['琴'])
  const section = await tool('summary',{ section:'桥',detail:true })
  assert.equal(section.notes[0].midi,62)
  assert.equal(section.intent.review,false)
  assert.equal((await tool('summary',{ detail:true,limit:2 })).nextOffset,2)
  project.composition = (await readProject(root,id)).composition
  const { versions } = await import('../src/project/versions.js')
  const { deleteMaterial } = await import('../src/project/materials.js')
  const { projectDir } = await import('../src/project/paths.js')
  const { readFile, readdir } = await import('node:fs/promises')
  const dir = projectDir(root,id)
  const objects = () => readdir(join(dir,'versions','objects'))
  const version = (mode,args) => versions(root,id,{ mode,...args })
  const { saved } = await version('snapshot',{ name:'初稿' })
  const versionId = saved.id
  const files = await objects()
  clips[0].gainDb = -5
  await saveProject(root,project)
  const second = await version('snapshot',{ name:'混音' })
  assert.deepEqual(await objects(),files)
  const diff = await version('compare_versions',{ versionId, otherVersionId:second.saved.id })
  assert.match(diff.changes.join(),/音量 0 → -5/)
  const file = join(dir,index.materials[0].file)
  const original = await readFile(file)
  project.tracks.shift()
  await saveProject(root,project)
  assert.equal((await tool('summary')).intent.review,true)
  await deleteMaterial(root,id,index.materials[0].id)
  await assert.rejects(readFile(file))
  const { backup } = await version('restore_snapshot',{ versionId })
  assert.deepEqual(await readFile(file),original)
  assert.equal((await readProject(root,id)).tracks.length,2)
  assert.equal((await version('compare_versions',{ versionId })).count,0)
  assert.ok((await version('snapshots')).history.find(v => v.id === backup.id))
  console.log('Version comparison, deduplication, deleted audio and score restoration passed')
  const { writeDraft, deleteDraft } = await import('../src/project/store.js')
  await writeDraft(root,id,await readProject(root,id))
  await assert.rejects(version('restore_snapshot',{ versionId }),/未保存/)
  await deleteDraft(root,id)
  const edit = (operation,args) => tool('edit_bars',{ operation,...args })
  const view = async () => (await tool('summary',{ detail:true })).notes.map(n => [n.start,n.midi])
  const initial = await view()
  await edit('replace',{ bar:1,bars:1,toBar:2,partNames:['琴'] })
  assert.deepEqual(await view(),[[0,60],[0,36],[2,60],[4,64],[4,38],[6,62]])
  assert.equal((await readProject(root,id)).tracks[1].items[0].material,index.materials[1].id)
  assert.ok((await version('compare_versions',{ versionId })).changes.some(s => s.includes('谱面')))
  await version('restore_snapshot',{ versionId })
  const drum = (await readProject(root,id)).tracks[1].id
  const preview = await edit('repeat',{ section:'桥',excludeTracks:[drum],previewOnly:true })
  assert.equal(preview.performances,2)
  assert.deepEqual(await view(),initial)
  await edit('repeat',{ section:'桥',excludeTracks:[drum] })
  const { parseWav,rmsOf } = await import('../src/audio/wav.js')
  const repeated = await readProject(root,id)
  const assets = await readMaterialIndex(root,id)
  const readAudio = async track => {
    const m = assets.materials.find(m => m.id === track.items[0].material)
    const { channels,sampleRate } = parseWav(await readFile(join(dir,m.file)))
    return t => rmsOf(channels,Math.round(t*sampleRate),Math.round((t+.2)*sampleRate))
  }
  const kit = await readAudio(repeated.tracks[1])
  const piano = await readAudio(repeated.tracks[0])
  assert.ok(kit(6) > .001 && kit(4) < kit(6)/20 && piano(4) > .001)
  assert.deepEqual(await view(),[[0,60],[0,36],[2,62],[4,62],[6,64],[6,38],[8,62]])
  await edit('delete',{ bar:3,bars:1 })
  assert.deepEqual(await view(),initial)
  await edit('insert',{ bar:2,bars:2 })
  assert.equal((await tool('summary')).sections[0].bar,4)
  await edit('move',{ bar:4,bars:1,toBar:2 })
  assert.equal((await tool('summary')).sections[0].bar,2)
  await edit('copy',{ section:'桥',toBar:1 })
  assert.deepEqual((await view())[0],[0,62])
  console.log('All six operations including rendered replacements and repeats passed')
  await version('restore_snapshot',{ versionId })
  const { writeFile } = await import('node:fs/promises')
  const errorScore = join(dir,index.materials[1].source.snapshot)
  const savedScore = await readFile(errorScore)
  const bad = JSON.parse(savedScore)
  bad.tracks[1].source = 'missing-test-instrument'
  await writeFile(errorScore,JSON.stringify(bad))
  const intact = await readProject(root,id)
  const intactIndex = await readMaterialIndex(root,id)
  await assert.rejects(edit('repeat',{ bar:1,bars:1 }),/source|instrument/i)
  assert.deepEqual(await readProject(root,id),intact)
  assert.deepEqual(await readMaterialIndex(root,id),intactIndex)
  await writeFile(errorScore,savedScore)
  const mix = await createProject(root,{ name:'混合',musicGrid:{ ...DEFAULT_GRID } })
  await musicToolDefinition.execute({ projectId:mix.id,score,durationSec:6 },exec)
  await tool('add_material',{ projectId:mix.id,sourcePath:file,trackName:'录音' })
  const recording = (await readProject(root,mix.id)).tracks[1].items[0]
  await edit('replace',{ projectId:mix.id,partNames:['琴'],bar:1,bars:1,toBar:2 })
  const mixed = await tool('summary',{ projectId:mix.id,detail:true })
  assert.deepEqual(mixed.notes.map(n => n.midi),[60,36,60,64,38])
  assert.equal(mixed.unavailable.length,1)
  assert.deepEqual((await readProject(root,mix.id)).tracks[1].items[0],recording)
  console.log('Audio timing, failure rollback, mixed instruments and recording passed')

  // A continuous session, including a bridge shortening and an extra chorus without drums.
  const song = await createProject(root,{ name:'结构验收',musicGrid:{ ...DEFAULT_GRID,bpm:240 } })
  const songTool = (mode,args) => tool(mode,{ projectId:song.id,...args })
  await musicToolDefinition.execute({ projectId:song.id,stems:true,durationSec:7,score:{
    tracks:score.tracks.map((t,i) => ({ ...t,notes:Array.from({ length:7 },(_,bar) => [bar,.25,i ? 36 : 60+bar,85]) }))
  } },exec)
  await songTool('structure',{ sections:[{ name:'副歌',bar:1,bars:2 },{ name:'桥段',bar:3,bars:4 },{ name:'尾奏',bar:7,bars:1 }] })
  const baseline = await songTool('summary',{ detail:true })
  const history = await songTool('snapshot',{ name:'改前' })
  const firstVersion = { versionId:history.saved.id }
  await songTool('edit_bars',{ operation:'delete',bar:5,bars:2 })
  const shortened = await songTool('summary')
  assert.equal(shortened.sections[1].bars,2)
  assert.equal(shortened.sections[2].bar,5)
  await songTool('edit_bars',{ operation:'repeat',section:'副歌',excludeTracks:[baseline.voices[1].trackId] })
  const result = await songTool('summary',{ detail:true })
  assert.deepEqual(result.sections.map(s => [s.name,s.bar,s.bars]),[['副歌',1,2],['副歌',3,2],['桥段',5,2],['尾奏',7,1]])
  assert.deepEqual(result.sections[1].parts,['琴'])
  assert.deepEqual(result.notes.filter(n => n.part === '琴').map(n => n.midi),[60,61,60,61,62,63,66])
  assert.ok((await songTool('compare_versions',firstVersion)).count > 0)
  await songTool('restore_snapshot',firstVersion)
  assert.deepEqual(await songTool('summary',{ detail:true }),baseline)
  console.log('Bridge 4 → 2 bars, repeated chorus without drums and full restore passed')
  await rm(join(dir,'versions','objects',files[0]))
  await assert.rejects(version('restore_snapshot',{ versionId }),/缺失/)
  assert.deepEqual(await readFile(file),original)
} finally {
  await rm(root, { recursive: true, force: true })
}
