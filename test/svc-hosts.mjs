// Run in its own Node process. Only resource probes and external actions are stubbed.
import { mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setStorageRoot } from '../src/storage.js'

const root = await mkdtemp(join(tmpdir(),'svc-hosts-'))
setStorageRoot(root)
let synthesis, conversion, voice
async function stub(path, replacements) {
  const actual = await import(path)
  mock.module(path, { namedExports:{...actual,...replacements} })
}
try {
  await stub('../src/audio/singing-install.js',{singingStatus:async()=>({ready:synthesis})})
  await stub('../src/audio/svc-install.js',{svcStatus:async()=>({
    installed:conversion, voices:[{name:'test',available:voice}]
  })})
  await stub('../src/tools/sing.js',{singToolDefinition:{
    name:'anyaudio_sing', parameters:{}, execute:async({mode})=>({ran:mode})
  }})
  for (const host of ['codex','workbuddy']) {
    const base = '../'+host+'/mcp/'
    mock.module(base+'bridge-control.mjs',{namedExports:{ensureBridge:async()=>({url:'http://localhost/'})}})
    mock.module(base+'reminders.mjs',{namedExports:{collectReminders:async()=>[]}})
    const { readiness,resetProbeCache } = await import(base+'readiness.mjs')
    const { engineTools } = await import(base+'engine-tools.mjs')
    const sing=engineTools().find(t=>t.name==='anyaudio_sing')
    const run=mode=>sing.run({mode,workspaceRoot:root})
    for ([synthesis,conversion,voice] of [[false,false,false],[true,false,false],[false,true,true],[true,true,true],[false,true,false]]) {
      resetProbeCache()
      const {singing}=(await readiness()).items
      assert.equal(singing.state,synthesis||voice?'ready':'missing')
      assert.equal(singing.synthesis.ready,synthesis)
      assert.equal(singing.conversion.ready,voice)
      for (const mode of ['voices','inspect']) assert.equal((await run(mode)).ran,mode)
      const svs=await run('sing'), svc=await run('convert')
      if(synthesis) assert.equal(svs.ran,'sing')
      else assert.equal(svs.code,'singing_missing_runtime')
      if(voice) assert.equal(svc.ran,'convert')
      else {
        assert.equal(svc.code,conversion?'svc_missing_voice':'svc_missing_runtime')
        assert.equal(svc.settingsUrl,'http://localhost/settings')
      }
    }
    console.log(host+' singing readiness, queries and missing resource links OK')
  }
} finally {
  mock.restoreAll()
  await rm(root,{recursive:true,force:true})
}
