// Run after svc-install-live. Pass a local WAV and optional signed singing zip.
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { setStorageRoot } from '../src/storage.js'
import { createProject, readProject } from '../src/project/store.js'
import { versions } from '../src/project/versions.js'
import { materialPath } from '../src/project/materials.js'
import { importFile, readWavChannels } from '../src/project/import.js'
import { manageSvc, svcStatus } from '../src/audio/svc-install.js'
import { stopSvc } from '../src/audio/svc-process.js'
import { singToolDefinition } from '../src/tools/sing.js'

const root = resolve('output/换声 验收')
setStorageRoot(root)
const [, , file, zip] = process.argv
assert(file, 'Pass a vocal WAV path')
const { id:projectId } = await createProject(root, { name:'换声测试' })
const call = args => singToolDefinition.execute({ projectId, ...args }, { agent:{ workspaceRoot:root } })
try {
  if (!(await svcStatus()).voices.some(v => v.preset === 'sweet')) {
    await manageSvc({ action:'voice', voice:'sweet', file:zip && resolve(zip) })
  }
  const { material } = await importFile(root, projectId, resolve(file), { findFfmpeg:() => ({ command:'ffmpeg' }) })
  const original = { materialId:material.id, mode:'convert', device:process.env.TEST_SVC_DEVICE || 'auto' }
  const first = await call({ ...original, edits:[{settings:{voice:'sweet'}}] })
  console.log(projectId, first.device, first.durationSec, first.materialId)
  const {saved} = await versions(root,projectId,{mode:'snapshot',name:'换声初稿'})
  const more = { ...original, itemId:first.itemId, materialId:first.materialId }
  const settings = process.env.TEST_SVC_MIX ? {voice:'soft'} : {retrieval:0}
  const next = await call({ ...more, edits:[{fromSec:3,toSec:6.4,settings}] })
  const read = async id => (await readWavChannels(await materialPath(root,projectId,id))).channels[0]
  const a = await read(first.materialId), b = await read(next.materialId)
  assert.equal(a.length,b.length)
  assert.deepEqual(a.slice(0,144000),b.slice(0,144000))
  assert.deepEqual(a.slice(307200),b.slice(307200))
  assert.notDeepEqual(a.slice(144000,307200),b.slice(144000,307200))
  assert.equal((await readProject(root,projectId)).tracks[0].items[0].material,next.materialId)
  console.log('Local edit verified',next.materialId)
  const check = await call({mode:'inspect',materialId:next.materialId})
  assert.equal(check.svc.original,material.id)
  assert.equal(check.svc.regions.length,1)
  await versions(root,projectId,{mode:'restore_snapshot',versionId:saved.id})
  assert.equal((await readProject(root,projectId)).tracks[0].items[0].material,first.materialId)
  assert.deepEqual((await call({mode:'inspect',materialId:first.materialId})).svc.regions,[])
  console.log('Snapshot restored')
} finally { await stopSvc() }
