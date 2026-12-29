import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { singToolDefinition } from '../src/tools/sing.js'
import { singingStatus } from '../src/audio/singing-install.js'
import { projectToolDefinition } from '../src/tools/project.js'
import { createProject, readProject, readMaterialIndex } from '../src/project/store.js'
import { DEFAULT_GRID } from '../src/project/music-grid.js'

if (!(await singingStatus()).ready) {
  console.log('No installed singer, skipping live singing')
  process.exit(0)
}
const root = await mkdtemp(join(tmpdir(), 'anyaudio-singing-'))
const exec = { agent:{ workspaceRoot:root } }
try {
  const { id } = await createProject(root,{ name:'歌声',musicGrid:{ ...DEFAULT_GRID } })
  const tool = (mode,args) => projectToolDefinition.execute({ projectId:id,mode,...args },exec)
  await singToolDefinition.execute({ projectId:id,notes:[
    [0,.6,60,'啊'],[.6,.6,64,'啊'],[1.2,.2,null,''],[2,.6,67,'哦'],[2.6,.6,69,'哦']
  ] },exec)
  const initial = await tool('summary',{ detail:true })
  assert.equal(initial.count,4)
  const { saved } = await tool('snapshot',{ name:'初唱' })
  await tool('edit_bars',{ operation:'repeat',bar:1,bars:1 })
  const after = await tool('summary',{ detail:true })
  assert.deepEqual(after.notes.map(n => n.lyric),['啊','啊','啊','啊','哦','哦'])
  assert.deepEqual(after.notes.map(n => n.start),[0,.6,2,2.6,4,4.6])
  assert.equal((await readMaterialIndex(root,id)).materials.length,2)
  await tool('restore_snapshot',{ versionId:saved.id })
  assert.deepEqual((await tool('summary',{ detail:true })).notes,initial.notes)
  const clipId = (await readProject(root,id)).tracks[0].items[0].id
  const { previousMaterial } = await tool('edit_notes',{ clipId })
  await tool('edit_notes',{ clipId,expectedMaterialId:previousMaterial,noteEdits:[{ index:0,pitch:61,lyric:'哦' }] })
  const changed = await tool('summary',{ detail:true })
  assert.equal(changed.notes[0].midi,61)
  assert.equal(changed.notes[0].lyric,'哦')
  assert.deepEqual(changed.notes.slice(1).map(n=>n.start),initial.notes.slice(1).map(n=>n.start))
  console.log('Real singer and lyrics restored', (await readProject(root,id)).durationSec)
} finally { await rm(root,{ recursive:true,force:true }) }
