// No network, no runtime. Exercise the real host-side sequencing with fake installers.
import assert from 'node:assert/strict'
import { setupSvc } from '../src/audio/svc-install.js'
import { runProcess } from '../src/audio/singing-install.js'

const cancelled = new AbortController()
const phases = []
await assert.rejects(setupSvc({voice:'sweet',accelerator:'cpu'}, {signal:cancelled.signal}, {
  status:async()=>({installed:false,voices:[]}),
  manage:async body=>{phases.push(body.action);cancelled.abort()},
}),{name:'AbortError'})
assert.deepEqual(phases,['install'])
await assert.rejects(runProcess(process.execPath,['--version'],{signal:cancelled.signal}),{name:'AbortError'})

const state = {installed:false, voices:[]}
const calls = []
let fail = 'install'
const deps = {
  status:async()=>state,
  manage:async body=>{
    calls.push(body)
    if (body.action === fail) throw Error('interrupted')
    if (body.action === 'install') state.installed = true
    else state.voices.push({id:'2233553f3040b07e8f850495bca0c11feaa0cbdf7e874d755786e94a5151b1a1',available:true})
  },
}
const run = (voice='sweet') => setupSvc({voice,accelerator:'cpu'}, {}, deps)
await assert.rejects(run('custom'), /推荐/)
await assert.rejects(run(),/interrupted/)
assert.deepEqual(calls,[{action:'install',accelerator:'cpu'}])
fail = 'voice'
await assert.rejects(run(),/interrupted/)
fail = ''
await run()
await run()
assert.deepEqual(calls.map(c=>c.action),['install','install','voice','voice'])
assert.equal(calls.at(-1).voice,'sweet')
state.installed = false
await run()
assert.equal(calls.at(-1).action,'install')
state.voices[0].available = false
await assert.rejects(run(),/缺失/)
state.installed = false
await run('')
assert.equal(calls.length,6)
console.log('PASS: host setup sequencing, retries, duplicate and missing voice protection')
