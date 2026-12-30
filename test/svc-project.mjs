import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile, readFile, utimes } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { setStorageRoot } from '../src/storage.js'
import { withSvcManagement } from '../src/audio/svc-process.js'
import { manageSvc } from '../src/audio/svc-install.js'
import { singToolDefinition } from '../src/tools/sing.js'
import { composition } from '../src/project/composition.js'
import { resolveMaterialScore } from '../src/project/score.js'
import { freeTrack, placeClip } from '../src/project/attach.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeWav, parseWav } from '../src/audio/wav.js'
import { createProject, readMaterialIndex, readProject, saveProject } from '../src/project/store.js'
import { importGeneratedMaterial } from '../src/project/import.js'
import { deleteMaterial, materialPath } from '../src/project/materials.js'
import { segmentCuts, validCuts } from '../src/project/svc-segments.js'
import { previewSvc, previewFor, applySvc, discardSvc } from '../src/project/svc.js'

const root = await mkdtemp(join(tmpdir(),'换声 验收-'))
const wav = encodeWav({sampleRate:48000,channels:[new Float32Array(48000), new Float32Array(48000)]})
setStorageRoot(root)
const mono = encodeWav({sampleRate:48000,channels:[new Float32Array(48000)]})
const voices = [{id:'v',name:'甲',available:true,index:'i'},{id:'b',name:'乙',available:true}]
const mock = {
  status:async()=>({device:'cpu',voices}),
  convert:async({out})=>{await writeFile(out,mono);return {device:'cpu'}},
}
try {
  const {id} = await createProject(root,{name:'测试'})
  const call = args=>singToolDefinition.execute({projectId:id,...args},{agent:{workspaceRoot:root}})
  assert.equal((await call({mode:'voices'})).installed,false)
  await assert.rejects(manageSvc({action:'device',device:'cpu'}),/尚未安装/)
  await assert.rejects(manageSvc({action:'uninstall'}),/尚未安装/)
  const custom = {action:'voice',voice:'custom',name:'测试',trusted:true,file:join(root,'G_1000.pth')}
  await assert.rejects(manageSvc({...custom,trusted:false}),/可信/)
  await assert.rejects(manageSvc(custom),/训练中间/)
  custom.file = join(root,'test.pth')
  await writeFile(custom.file,Buffer.alloc(0))
  await assert.rejects(manageSvc(custom),/大小异常/)
  await writeFile(custom.file,Buffer.alloc(128))
  await assert.rejects(manageSvc(custom),/请先安装/)
  const duplicate = createHash('sha256').update(await readFile(custom.file)).digest('hex')
  await mkdir(join(root,'svc','voices',duplicate),{recursive:true})
  await assert.rejects(manageSvc(custom),/相同声线/)
  assert.equal((await readFile(custom.file)).length,128)
  const sourcePath = join(root,'原声.wav')
  await writeFile(sourcePath,wav)
  const {material} = await importGeneratedMaterial(root,id,{sourcePath,kind:'sing',tool:'anyaudio_sing',label:'原声',snapshotKind:'sing',snapshot:{text:'测试'}})
  const render = (edits,materialId=material.id) => previewSvc(root,id,{materialId,edits},mock)
  await assert.rejects(call({mode:'convert',materialId:material.id,edits:[{fromSec:0,settings:{pitch:1}}]}),/起止/)
  await assert.rejects(render([]),/提交/)
  await assert.rejects(render([{settings:{voice:'b',retrieval:1}}]),/索引/)
  await assert.rejects(render([{settings:{voice:'missing'}}]),/缺失/)
  const edits = [{settings:{voice:'甲'}},{fromSec:0,toSec:1,settings:{voice:'b'}}]
  const {token} = await render(edits)
  assert.equal((await readMaterialIndex(root,id)).materials.length,1)
  assert.throws(()=>previewFor(root,'other',token),/失效/)
  await assert.rejects(applySvc(root,id,token,'other'),/改变/)
  const stale = join(previewFor(root,id,token).file,'..','svc_00000000-0000-0000-0000-000000000000.wav')
  await writeFile(stale,mono)
  await utimes(stale,1,1)
  const saved = await applySvc(root,id,token,material.id)
  assert.equal(saved.source.svc.original,material.id)
  const disk = parseWav(await readFile(await materialPath(root,id,saved.id)))
  assert.equal(disk.channels.length,2)
  assert.equal(saved.channels,disk.channels.length)
  const project = await readProject(root,id)
  const track = freeTrack(project,{name:'主唱',category:'tts',startSec:0,endSec:1})
  const clip = placeClip(track,saved,{startSec:0})
  await saveProject(root,project)
  const before = await readProject(root,id)
  const summary = await composition(root,id,{mode:'summary'})
  assert.deepEqual(summary.unavailable,[])
  assert.equal(summary.voices[0].source,'svc')
  assert.equal((await resolveMaterialScore(root,saved)).reasonCode,'svc')
  assert.equal((await call({mode:'inspect',materialId:saved.id,itemId:clip.id})).svc.original,material.id)
  await assert.rejects(call({mode:'convert',materialId:saved.id,itemId:clip.id,edits:[{settings:{voice:'missing'}}]}),/缺失/)
  assert.deepEqual(await readProject(root,id),before)
  assert.equal(saved.source.svc.regions[0].settings.voice,'b')
  assert.throws(()=>previewFor(root,id,token),/失效/)
  await assert.rejects(deleteMaterial(root,id,material.id),/依赖/)
  const replacement = await previewSvc(root,id,{materialId:saved.id,edits:[{settings:{voice:'b'}}]},
    {...mock,status:async()=>({device:'cpu',voices:voices.slice(1)})})
  await assert.rejects(readFile(stale),{code:'ENOENT'})
  assert.equal(replacement.svc.settings.voice,'b')
  await discardSvc(root,id,replacement.token)
  const same = await previewSvc(root,id,{materialId:saved.id,edits:[{settings:{voice:'v'}}]},
    {...mock,convert:()=>assert.fail('相同设置不应重算')})
  await discardSvc(root,id,same.token)
  const back = await render([{fromSec:0,toSec:1,settings:null}],saved.id)
  assert.deepEqual(back.svc.regions,[])
  await discardSvc(root,id,back.token)
  assert.equal((await readMaterialIndex(root,id)).materials.length,2)
  console.log('换声试听隔离、应用、撤回及原声保护通过')

  const hz = 48000
  const raw = new Float32Array(46*hz).fill(0.25)
  raw.fill(0,15*hz,15.3*hz)
  assert.equal(segmentCuts([raw],hz,[{materialEnd:19}])[1],19*hz)
  assert(!validCuts([0,0,raw.length],raw.length,hz))
  await writeFile(sourcePath,encodeWav({sampleRate:hz,channels:[raw,raw],bitDepth:32}))
  const long = (await importGeneratedMaterial(root,id,{sourcePath,kind:'sing',label:'长歌',tool:'anyaudio_sing',
    snapshotKind:'sing',snapshot:{text:'长歌'}})).material
  const progress = []
  let calls = 0
  const engine = {...mock,progress:value=>progress.push(value),
    convert:async({input,out,settings})=>{
      calls++
      const {channels} = parseWav(await readFile(input))
      assert(channels[0].length <= 23*hz)
      for (const c of channels) for(let j=0;j<c.length;j++) c[j]+=settings.pitch/100
      await writeFile(out,encodeWav({sampleRate:hz,channels,bitDepth:32}))
      return {device:'cpu'}
    }}
  const initial = [{settings:{voice:'v'}}]
  const full = await previewSvc(root,id,{materialId:long.id,edits:initial},engine)
  const cuts = full.svc.cuts
  assert.equal(calls,3)
  assert.deepEqual(progress,[0,1,2].map(completed=>({completed,total:3})))
  assert(cuts[1]>=15*hz && cuts[1]<15.3*hz)
  const audio = async p => parseWav(await readFile(previewFor(root,id,p.token).file)).channels[0]
  assert.deepEqual(await audio(full),raw)
  const edit = {fromSec:3,toSec:5,settings:{pitch:3}}
  const local = await previewSvc(root,id,{materialId:long.id,previous:full.token,edits:[...initial,edit]},engine)
  assert.equal(calls,4)
  const take = await audio(local)
  assert.deepEqual(take.subarray(0,3*hz),raw.subarray(0,3*hz))
  assert.deepEqual(take.subarray(5*hz),raw.subarray(5*hz))
  assert(take[4*hz]>raw[4*hz])
  await discardSvc(root,id,full.token)
  const applied = await applySvc(root,id,local.token,long.id)
  const at = cuts[2]/hz
  const cross = {materialId:applied.id,edits:[{fromSec:at-1,toSec:at+1,settings:{pitch:6}}]}
  const joined = await previewSvc(root,id,cross,engine)
  assert.equal(calls,6)
  assert.deepEqual(joined.svc.cuts,cuts)
  const changed = await audio(joined)
  assert.deepEqual(changed.subarray(0,cuts[2]-hz),take.subarray(0,cuts[2]-hz))
  assert.deepEqual(changed.subarray(cuts[2]+hz),take.subarray(cuts[2]+hz))
  assert(changed[cuts[2]]>0.30)
  assert.equal(changed[cuts[2]],changed[cuts[2]-1])
  await discardSvc(root,id,joined.token)
  const stop = new AbortController()
  let started = 0
  await assert.rejects(previewSvc(root,id,{materialId:long.id,edits:initial},{
    ...engine,signal:stop.signal,convert:async () => {
      started++
      await assert.rejects(withSvcManagement(()=>assert.fail('must not remove an active voice')),/换声任务/)
      stop.abort()
      return {device:'cpu'}
    }
  }),{name:'AbortError'})
  assert.equal(started,1)
  await withSvcManagement(async()=>{})
  const priorIndex = await readMaterialIndex(root,id)
  await assert.rejects(previewSvc(root,id,cross,{...engine,convert:async args=>{
    if(calls===7) throw Error('中断')
    return engine.convert(args)
  }}),/中断/)
  assert.deepEqual(await readMaterialIndex(root,id),priorIndex)
  console.log('长歌自动分段、连续试听、跨段重做、失败保护通过')
} finally { await rm(root,{recursive:true,force:true}) }
