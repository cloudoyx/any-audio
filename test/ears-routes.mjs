// Ears settings routes: status, install job, environment check, removal.
// The installer, status probe and self-check are injected, so no download and
// no real machine-wide directory is touched.
import http from 'node:http'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  registerAnyAudioRoutes, setEarsInstallRunner, setEarsRemoveRunner,
  setEarsSelfCheck, setEarsStatusProbe,
} from '../src/host/routes.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const CLIENT = { 'x-any-audio-client': 'any-audio/1' }

let passed = 0
let failed = 0
async function step(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.stack ?? error}`)
  }
}

const statusFixture = {
  ok: true,
  root: 'C:\\ears',
  paths: { root: 'C:\\ears', python: 'C:\\ears\\runtime\\python.exe', uvr: 'C:\\ears\\uvr.onnx', whisper: 'C:\\ears\\whisper', game: 'C:\\ears\\game' },
  base: { installed: false, runtimeInstalled: false, depsReady: false, mb: 185.1, runtimeMb: 44.8, pipMb: 140, python: 'C:\\ears\\runtime\\python.exe', version: null },
  components: [
    { id: 'separate', mb: 63.7, installed: false, files: [], presentBytes: 0 },
    { id: 'transcribe', mb: 463.5, installed: false, files: [], presentBytes: 0 },
    { id: 'score', mb: 376, installed: false, files: [], presentBytes: 0 },
  ],
  ready: { separate: false, transcribe: false, score: false },
  disk: { freeBytes: 200 * 1024 ** 3 },
}

let handler = null
const webServer = { register: (route) => { handler = route.handler; return () => {} } }
const ctx = {
  get: (id) => (id === 'webServer' ? webServer : undefined),
  inject: (_, fn) => fn(ctx),
  effect: (fn) => fn(),
  logger: { info: () => {} },
}
registerAnyAudioRoutes(ctx, { log: { info: () => {} }, workspaceRoot: root })

const apiServer = http.createServer((req, res) => {
  Promise.resolve(handler(req, res)).catch((error) => {
    if (!res.headersSent) res.writeHead(500)
    res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
  })
})
await new Promise((ok) => apiServer.listen(0, '127.0.0.1', ok))
const base = `http://127.0.0.1:${apiServer.address().port}/api/dsh-any-audio`

async function call(path, { method = 'GET', body, headers = CLIENT } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  return { status: response.status, data: await response.json() }
}

async function waitJob(job) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { data } = await call(`/jobs?id=${encodeURIComponent(job.id)}`)
    if (data.job.status !== 'running') return data.job
    await new Promise((ok) => setTimeout(ok, 20))
  }
  throw new Error('job never finished')
}

await step('status is served with sizes and readiness', async () => {
  setEarsStatusProbe(async () => statusFixture)
  const { status, data } = await call('/ears/status')
  assert.equal(status, 200)
  assert.equal(data.ok, true)
  assert.equal(data.base.mb, 185.1)
  assert.deepEqual(data.components.map((item) => item.mb), [63.7, 463.5, 376])
  assert.equal(data.ready.score, false)
})

await step('the environment check reports what the interpreter can import', async () => {
  setEarsSelfCheck(async () => ({ ok: true, python: '3.12.16', modules: { numpy: '2.2.6' } }))
  const { data } = await call('/ears/check')
  assert.equal(data.ok, true)
  assert.equal(data.python, '3.12.16')
})

await step('installing a capability also installs the base, and the job reports it', async () => {
  let calledItems = null
  setEarsInstallRunner(async ({ items, onProgress }) => {
    calledItems = items
    onProgress?.({ item: 'separate', message: 'downloading model', received: 10, total: 100 })
    onProgress?.({ message: 'installed separate' })
    return { ...statusFixture, ready: { separate: true, transcribe: false, score: false } }
  })
  const { data } = await call('/ears/install', { method: 'POST', body: { items: ['separate'] } })
  assert.equal(data.ok, true)
  assert.equal(data.reused, false)
  const job = await waitJob(data.job)
  assert.equal(job.status, 'done', `job failed: ${job.error}`)
  assert.deepEqual(calledItems, ['base', 'separate'], 'the base comes with any capability')
  assert.equal(job.result.ready.separate, true)
})

await step('a second install request during the run joins it instead of starting another', async () => {
  let runs = 0
  setEarsInstallRunner(async () => {
    runs++
    await new Promise((ok) => setTimeout(ok, 60))
    return statusFixture
  })
  const first = await call('/ears/install', { method: 'POST', body: { items: ['separate'] } })
  const second = await call('/ears/install', { method: 'POST', body: { items: ['separate'] } })
  assert.equal(second.data.reused, true, 'the second request joins')
  assert.equal(second.data.job.id, first.data.job.id, 'same job id')
  await waitJob(first.data.job)
  assert.equal(runs, 1, 'only one install ran')
})

await step('an install with nothing selected is refused', async () => {
  const { data } = await call('/ears/install', { method: 'POST', body: { items: [] } })
  assert.equal(data.ok, false)
  assert.equal(data.code, 'BAD_ITEMS')
})

await step('a dependency self-check failure fails the job with a stable code', async () => {
  setEarsInstallRunner(async () => ({ ...statusFixture, base: { ...statusFixture.base, installed: true } }))
  setEarsSelfCheck(async () => ({ ok: false, python: '3.12.16', modules: { numpy: 'missing: no module named numpy' } }))
  const { data } = await call('/ears/install', { method: 'POST', body: { items: ['base'] } })
  const job = await waitJob(data.job)
  assert.equal(job.status, 'error')
  assert.equal(job.errorCode, 'SELF_CHECK_FAILED')
  assert.match(job.error, /numpy/)
})

await step('removal takes only the ticked items and never forces the base in', async () => {
  let removed = null
  setEarsRemoveRunner(async ({ items }) => {
    removed = items
    return { ...statusFixture, components: statusFixture.components.map((item) => item.id === 'transcribe' ? { ...item, installed: false } : item) }
  })
  const { data } = await call('/ears/remove', { method: 'POST', body: { items: ['transcribe'] } })
  assert.equal(data.ok, true)
  assert.deepEqual(removed, ['transcribe'], 'the base was not pulled in')
  assert.deepEqual(data.items, ['transcribe'])
})

await step('removing nothing is refused', async () => {
  const { data } = await call('/ears/remove', { method: 'POST', body: { items: [] } })
  assert.equal(data.ok, false)
  assert.equal(data.code, 'BAD_ITEMS')
})

await step('an explicit empty install selection is refused (never expands to all)', async () => {
  let called = 0
  setEarsInstallRunner(async () => { called++; return statusFixture })
  const { data } = await call('/ears/install', { method: 'POST', body: { items: [] } })
  assert.equal(data.ok, false)
  assert.equal(data.code, 'BAD_ITEMS')
  await new Promise((ok) => setTimeout(ok, 30))
  assert.equal(called, 0, 'installer never runs for an empty list')
})

await step('cancelling a running ears install aborts its signal and marks it cancelled', async () => {
  let aborted = false
  setEarsInstallRunner(async ({ signal }) => {
    await new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(new Error('install cancelled')) }, { once: true })
    })
    return statusFixture
  })
  const { data: started } = await call('/ears/install', { method: 'POST', body: { items: ['separate'] } })
  assert.equal(started.ok, true)
  const { data: cancelled } = await call('/ears/cancel', { method: 'POST', body: { jobId: started.job.id } })
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.job.status, 'cancelled')
  await new Promise((ok) => setTimeout(ok, 30))
  assert.equal(aborted, true, 'abort signal reached the installer')
  const { data: fetched } = await call(`/jobs?id=${started.job.id}`)
  assert.equal(fetched.job.status, 'cancelled', 'cancelled status is never overwritten by a late settle')
  // Idempotent second cancel on a non-running job is harmless.
  const { data: again } = await call('/ears/cancel', { method: 'POST', body: { jobId: started.job.id } })
  assert.equal(again.ok, true)
  assert.equal(again.job.status, 'cancelled')
  // Without jobId it cancels the active ears-install job if one is running; none now.
  const { data: idle } = await call('/ears/cancel', { method: 'POST', body: {} })
  assert.equal(idle.ok, true)
  assert.equal(idle.job, null)
})

await step('the ears routes require the settings-page header', async () => {
  const { status } = await call('/ears/status', { headers: {} })
  assert.equal(status, 403)
})

await step('a failing status probe answers ok:false instead of a 500 page', async () => {
  setEarsStatusProbe(async () => { throw new Error('probe exploded') })
  const { status, data } = await call('/ears/status')
  assert.equal(status, 200)
  assert.equal(data.ok, false)
  assert.match(data.error, /probe exploded/)
})

apiServer.close()
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
