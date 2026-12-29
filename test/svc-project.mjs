import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeWav } from '../src/audio/wav.js'
import { createProject, readMaterialIndex } from '../src/project/store.js'
import { importGeneratedMaterial } from '../src/project/import.js'
import { deleteMaterial } from '../src/project/materials.js'
import { previewSvc, previewFor, applySvc, discardSvc } from '../src/project/svc.js'

const root = await mkdtemp(join(tmpdir(),'换声 验收-'))
const wav = encodeWav({sampleRate:48000,channels:[new Float32Array(48000), new Float32Array(48000)]})
const voices = [{id:'v',name:'甲',available:true,index:'i'},{id:'b',name:'乙',available:true}]
const mock = {
  status:async()=>({device:'cpu',voices}),
  convert:async({out})=>{await writeFile(out,wav);return {device:'cpu'}},
}
try {
  const {id} = await createProject(root,{name:'测试'})
  const sourcePath = join(root,'原声.wav')
  await writeFile(sourcePath,wav)
  const {material} = await importGeneratedMaterial(root,id,{sourcePath,kind:'sing',tool:'anyaudio_sing',label:'原声',snapshotKind:'sing',snapshot:{text:'测试'}})
  const render = (edits,materialId=material.id) => previewSvc(root,id,{materialId,edits},mock)
  await assert.rejects(render([]),/提交/)
  await assert.rejects(render([{settings:{voice:'b',retrieval:1}}]),/索引/)
  await assert.rejects(render([{settings:{voice:'missing'}}]),/缺失/)
  const edits = [{settings:{voice:'甲'}},{fromSec:0,toSec:1,settings:{voice:'b'}}]
  const {token} = await render(edits)
  assert.equal((await readMaterialIndex(root,id)).materials.length,1)
  assert.throws(()=>previewFor(root,'other',token),/失效/)
  await assert.rejects(applySvc(root,id,token,'other'),/改变/)
  const saved = await applySvc(root,id,token,material.id)
  assert.equal(saved.source.svc.original,material.id)
  assert.equal(saved.source.svc.regions[0].settings.voice,'b')
  assert.throws(()=>previewFor(root,id,token),/失效/)
  await assert.rejects(deleteMaterial(root,id,material.id),/依赖/)
  const same = await previewSvc(root,id,{materialId:saved.id,edits:[{settings:{voice:'v'}}]},
    {...mock,convert:()=>assert.fail('相同设置不应重算')})
  await discardSvc(root,id,same.token)
  const back = await render([{fromSec:0,toSec:1,settings:null}],saved.id)
  assert.deepEqual(back.svc.regions,[])
  await discardSvc(root,id,back.token)
  assert.equal((await readMaterialIndex(root,id)).materials.length,2)
  console.log('换声试听隔离、应用、撤回及原声保护通过')
} finally { await rm(root,{recursive:true,force:true}) }
