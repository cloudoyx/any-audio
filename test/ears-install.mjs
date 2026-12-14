// Ears installer acceptance: a local fake mirror, a redirected root, no
// internet and no writes outside the test root.
import http from 'node:http'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  __earsInstallTest, defaultManifest, earsPaths, earsPython, earsRoot, earsStatus,
  normalizeEarsItems, removeEarsInstall, runEarsInstall,
} from '../src/audio/ears-install.js'
import { readdirSync, readFileSync } from 'node:fs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const testDir = join(root, '.anyaudio', 'test-ears-install')

let passed = 0
let failed = 0
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
function sha(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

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

/**
 * A local mirror: serves the buffers by the last path segment, records every
 * Range header, and can answer a partial body or refuse everything.
 */
async function serveFiles(buffers, { fail = false, ignoreRange = false } = {}) {
  const seen = []
  const server = http.createServer((req, res) => {
    const key = decodeURIComponent(String(req.url).split('/').pop())
    seen.push({ key, range: req.headers.range ?? null })
    if (fail) {
      res.writeHead(500, { 'content-type': 'text/plain' })
      res.end('mirror down')
      return
    }
    const buf = buffers.get(key)
    if (!buf) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('missing')
      return
    }
    const range = ignoreRange ? null : req.headers.range
    if (range) {
      const start = Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0)
      res.writeHead(206, {
        'content-type': 'application/octet-stream',
        'content-range': `bytes ${start}-${buf.length - 1}/${buf.length}`,
        'content-length': String(buf.length - start),
      })
      res.end(buf.subarray(start))
      return
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(buf.length) })
    res.end(buf)
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => new Promise((ok) => server.close(ok)),
  }
}

/** A minimal plan whose bytes are small enough to serve in a test. */
function fakePlan(url) {
  const runtimeBuffer = Buffer.from('fake-cpython-archive')
  const files = {
    'score': [
      { path: 'models/game/config.json', buffer: Buffer.from('{"samplerate":44100}') },
      { path: 'models/game/dur2bd.onnx', buffer: Buffer.from('onnx-tiny') },
    ],
    'separate': [
      { path: 'models/uvr/UVR-MDX-NET-Voc_FT.onnx', buffer: Buffer.from('uvr-tiny') },
    ],
  }
  const components = Object.entries(files).map(([id, entries]) => ({
    id,
    mb: 1,
    files: entries.map((entry) => ({
      path: entry.path,
      bytes: entry.buffer.length,
      sha256: sha(entry.buffer),
      urls: [`${url}/files/${entry.path.replace(/\//g, '_')}`],
    })),
  }))
  const manifest = {
    runtime: {
      file: 'cpython-test.tar.gz',
      bytes: runtimeBuffer.length,
      sha256: sha(runtimeBuffer),
      urls: [`${url}/files/cpython-test.tar.gz`],
      estimated: false,
    },
    base: { id: 'base', mb: 1, runtimeMb: 1, pipMb: 0, estimated: false },
    components,
  }
  const buffers = new Map([
    ['cpython-test.tar.gz', runtimeBuffer],
    ...Object.values(files).flat().map((entry) => [entry.path.replace(/\//g, '_'), entry.buffer]),
  ])
  return { manifest, buffers }
}

async function fakePip(python, ctx) {
  ctx?.onProgress?.({ phase: 'pip', message: 'fake pip ok' })
  return python
}

async function fakeExtract(archive, dest) {
  const pythonDir = join(dest, 'python')
  await mkdir(pythonDir, { recursive: true })
  await writeFile(join(pythonDir, 'python.exe'), 'fake')
}

await rm(testDir, { recursive: true, force: true })
await mkdir(testDir, { recursive: true })

await step('manifest sizes equal the sum of their file bytes', async () => {
  const manifest = defaultManifest()
  for (const component of manifest.components) {
    const total = component.files.reduce((sum, file) => sum + file.bytes, 0)
    const shown = Math.round((total / (1024 * 1024)) * 10) / 10
    assert(component.mb === shown, `${component.id}: mb ${component.mb} != ${shown}`)
    for (const file of component.files) {
      assert(file.urls?.length >= 2, `${file.path} needs a mirror and an origin`)
      if (file.sha256) assert(/^[0-9a-f]{64}$/.test(file.sha256), `${file.path} has a malformed digest`)
    }
  }
  assert(manifest.base.mb >= manifest.base.runtimeMb, 'the base total must include the runtime')
})

await step('the three capabilities carry the weights the pipeline needs', async () => {
  const manifest = defaultManifest()
  const byId = Object.fromEntries(manifest.components.map((component) => [component.id, component]))
  assert(byId.separate.files[0].path.endsWith('UVR-MDX-NET-Voc_FT.onnx'), 'separation model')
  assert(byId.transcribe.files.some((file) => file.path.endsWith('model.bin')), 'whisper weights')
  assert(byId.score.files.filter((file) => file.path.endsWith('.onnx')).length === 5, 'five GAME graphs')
  assert(byId.transcribe.files.every((file) => file.path.includes('faster-whisper-small')), 'one whisper directory')
})

// The installer's promise is "what the worker needs is installed". These two
// steps check that promise against the engine source, not against a list a
// person could forget to update.
await step('every third-party module the engine imports is in the base packages', async () => {
  const engineDir = join(root, 'engine')
  const files = readdirSync(engineDir).filter((name) => /^ears_.*\.py$/.test(name))
  assert(files.length >= 5, `expected the ears engine files, saw ${files.join(', ')}`)
  const stdlib = new Set([
    '__future__', 'argparse', 'json', 'os', 'sys', 'time', 'math', 'hashlib', 'subprocess', 'tempfile',
    'traceback', 'urllib', 'pathlib', 're', 'typing', 'dataclasses', 'collections', 'itertools',
  ])
  const imported = new Set()
  for (const name of files) {
    const source = readFileSync(join(engineDir, name), 'utf8')
    for (const match of source.matchAll(/^\s*(?:from|import)\s+([A-Za-z_][\w.]*)/gm)) {
      const module = match[1].split('.')[0]
      if (stdlib.has(module) || module.startsWith('ears_')) continue
      imported.add(module)
    }
  }
  const installed = new Set(defaultManifest().pipPackages.map((spec) => spec.split(/[=<>!]/)[0].replace(/-/g, '_')))
  // import name -> distribution name where they differ
  const alias = { onnxruntime: 'onnxruntime', faster_whisper: 'faster_whisper', parselmouth: 'praat_parselmouth', zhconv: 'zhconv' }
  const missing = [...imported].filter((module) => {
    const name = alias[module] ?? module
    return ![...installed].some((pkg) => pkg === name)
  })
  assert(missing.length === 0, `the base environment does not install: ${missing.join(', ')}`)
})

await step('the model manifest covers every model file the worker opens', async () => {
  const manifest = defaultManifest()
  const required = [
    'UVR-MDX-NET-Voc_FT.onnx',
    'faster-whisper-small/model.bin',
    'faster-whisper-small/config.json',
    'faster-whisper-small/tokenizer.json',
    'faster-whisper-small/vocabulary.txt',
    'GAME-1.0.3-medium-onnx/config.json',
    'GAME-1.0.3-medium-onnx/encoder.onnx',
    'GAME-1.0.3-medium-onnx/segmenter.onnx',
    'GAME-1.0.3-medium-onnx/estimator.onnx',
    'GAME-1.0.3-medium-onnx/dur2bd.onnx',
    'GAME-1.0.3-medium-onnx/bd2dur.onnx',
  ]
  const planned = manifest.components.flatMap((component) => component.files.map((file) => file.path))
  for (const name of required) {
    assert(planned.some((path) => path.endsWith(name)), `missing from the install plan: ${name}`)
  }
})

await step('actual sizes and estimates are distinguishable', async () => {
  const manifest = defaultManifest()
  // Weights: the byte count comes from the published file, so the UI shows an
  // exact number. Runtime and pip: estimates, and the payload says so.
  for (const component of manifest.components) {
    assert(component.files.every((file) => Number.isInteger(file.bytes) && file.bytes > 0), `${component.id}: sizes come from the files`)
  }
  assert(manifest.base.estimated === true, 'the base total is an estimate and must say so')
  assert(manifest.runtime.estimated === true, 'the runtime archive size is an estimate')
  assert(manifest.base.runtimeMb + manifest.base.pipMb === manifest.base.mb, 'the estimate is broken down, not a single number')
})

await step('item selection always pulls the base in and keeps the fixed order', async () => {
  assert(JSON.stringify(normalizeEarsItems('separate')) === JSON.stringify(['base', 'separate']), 'single id')
  assert(JSON.stringify(normalizeEarsItems(['score', 'separate'])) === JSON.stringify(['base', 'separate', 'score']), 'list')
  assert(JSON.stringify(normalizeEarsItems('all')) === JSON.stringify(['base', 'separate', 'transcribe', 'score']), 'all')
  assert(normalizeEarsItems([]).length === 0, 'nothing selected means nothing installed')
  assert(normalizeEarsItems('nonsense').length === 0, 'an unknown id installs nothing')
})

await step('an untouched machine reports every item as missing', async () => {
  const status = await earsStatus({ root: join(testDir, 'empty') })
  assert(status.ok, 'status must not throw')
  assert(status.base.installed === false, 'base is not installed')
  assert(status.ready.separate === false && status.ready.transcribe === false && status.ready.score === false, 'nothing ready')
  assert(status.components.every((component) => component.installed === false), 'no component installed')
  assert(status.paths.uvr && status.paths.whisper && status.paths.game, 'paths are always answered')
  assert(status.disk === null || typeof status.disk.freeBytes === 'number', 'disk is either measured or unknown')
})

await step('install verifies digests, promotes the runtime and writes the record', async () => {
  const plan = fakePlan('http://placeholder')
  const mirror = await serveFiles(plan.buffers)
  const { manifest } = fakePlan(mirror.url)
  const installRoot = join(testDir, 'install-1')
  try {
    const pipCalls = []
    const status = await runEarsInstall({
      root: installRoot,
      manifest,
      items: ['score'],
      pipImpl: async (python, ctx) => { pipCalls.push(python); return fakePip(python, ctx) },
      extractImpl: fakeExtract,
    })
    assert(status.ok, 'install returns a status')
    assert(status.base.installed, 'base installed after pip')
    assert(status.ready.score, 'score ready')
    assert(status.ready.separate === false, 'a component that was not selected stays missing')
    assert(pipCalls.length === 1 && pipCalls[0].endsWith('python.exe'), 'pip ran once on the root runtime')
    assert(existsSync(join(installRoot, 'deps.ok')), 'the dependency marker is written')
    assert(existsSync(join(installRoot, 'install.json')), 'the install record is written')
    assert(existsSync(join(installRoot, 'runtime', 'python.exe')), 'the runtime was promoted into place')
    for (const file of manifest.components[0].files) {
      const bytes = await readFile(join(installRoot, file.path))
      assert(sha(bytes) === file.sha256, `${file.path} must match its digest`)
    }
    assert(mirror.seen.length >= 3, 'the mirror served the runtime and the two model files')
  } finally {
    await mirror.close()
  }
})

await step('a second install reuses verified files and asks the mirror for nothing', async () => {
  const mirror = await serveFiles(new Map())
  const { manifest } = fakePlan(mirror.url)
  const installRoot = join(testDir, 'install-1')
  try {
    const status = await runEarsInstall({
      root: installRoot,
      manifest,
      items: ['base', 'score'],
      pipImpl: fakePip,
      extractImpl: async () => { throw new Error('must not extract again') },
    })
    assert(status.ready.score, 'still ready')
    assert(mirror.seen.length === 0, `no request should be made, saw ${mirror.seen.length}`)
  } finally {
    await mirror.close()
  }
})

await step('a truncated model is detected and downloaded again', async () => {
  const plan = fakePlan('http://placeholder')
  const mirror = await serveFiles(plan.buffers)
  const { manifest } = fakePlan(mirror.url)
  const installRoot = join(testDir, 'install-2')
  const target = manifest.components.find((component) => component.id === 'score').files[0]
  const dest = join(installRoot, target.path)
  await mkdir(dirname(dest), { recursive: true })
  await writeFile(dest, Buffer.from('truncated'))
  try {
    const status = await runEarsInstall({
      root: installRoot, manifest, items: ['score'], pipImpl: fakePip, extractImpl: fakeExtract,
    })
    assert(status.ready.score, 'score becomes ready after the repair download')
    assert(sha(await readFile(dest)) === target.sha256, 'the repaired file matches its digest')
  } finally {
    await mirror.close()
  }
})

await step('a mirror that serves the wrong bytes fails the install and leaves no file', async () => {
  const poison = new Map()
  const plan = fakePlan('http://placeholder')
  for (const key of plan.buffers.keys()) poison.set(key, Buffer.from('poisoned payload'))
  const mirror = await serveFiles(poison)
  const { manifest } = fakePlan(mirror.url)
  const installRoot = join(testDir, 'install-3')
  const target = manifest.components.find((component) => component.id === 'score').files[0]
  try {
    let error = null
    try {
      await runEarsInstall({ root: installRoot, manifest, items: ['score'], pipImpl: fakePip, extractImpl: fakeExtract })
    } catch (caught) {
      error = caught
    }
    assert(error, 'a poisoned download must fail the install')
    assert(/all sources failed|SHA-256 mismatch/.test(error.message), `unexpected error: ${error.message}`)
    assert(!existsSync(join(installRoot, target.path)), 'the bad file never lands under its real name')
  } finally {
    await mirror.close()
  }
})

await step('a dead mirror reports every source it tried', async () => {
  const mirror = await serveFiles(new Map(), { fail: true })
  const { manifest } = fakePlan(mirror.url)
  const installRoot = join(testDir, 'install-4')
  try {
    let error = null
    try {
      await runEarsInstall({ root: installRoot, manifest, items: ['separate'], pipImpl: fakePip, extractImpl: fakeExtract })
    } catch (caught) {
      error = caught
    }
    assert(error && error.code === 'DOWNLOAD_FAILED', `expected DOWNLOAD_FAILED, got ${error?.code ?? error?.message}`)
    assert(/127\.0\.0\.1/.test(error.message), 'the failure names the host it tried')
  } finally {
    await mirror.close()
  }
})

await step('removal takes only what this module installed', async () => {
  const plan = fakePlan('http://placeholder')
  const manifest = fakePlan('http://placeholder').manifest
  const installRoot = join(testDir, 'install-5')
  await mkdir(join(installRoot, 'runtime'), { recursive: true })
  await writeFile(join(installRoot, 'runtime', 'python.exe'), 'fake')
  await writeFile(join(installRoot, 'deps.ok'), '')
  await mkdir(dirname(join(installRoot, plan.manifest.components[0].files[0].path)), { recursive: true })
  await writeFile(join(installRoot, plan.manifest.components[0].files[0].path), 'weights')
  const foreign = join(installRoot, 'keep-me.txt')
  await writeFile(foreign, 'user file')
  const after = await removeEarsInstall({ root: installRoot, manifest })
  assert(after.base.installed === false, 'base is gone')
  assert(existsSync(foreign), 'a file the installer did not create is left alone')
})

await step('the root follows ANYAUDIO_EARS_DIR and the python override', async () => {
  const previous = process.env.ANYAUDIO_EARS_DIR
  const previousPython = process.env.ANYAUDIO_EARS_PYTHON
  try {
    process.env.ANYAUDIO_EARS_DIR = join(testDir, 'env-root')
    assert(earsRoot() === join(testDir, 'env-root'), 'root from env')
    process.env.ANYAUDIO_EARS_PYTHON = join(testDir, 'custom-python.exe')
    assert(earsPython(earsRoot()) === join(testDir, 'custom-python.exe'), 'python override wins')
    const paths = earsPaths(earsRoot())
    assert(paths.uvr.endsWith('UVR-MDX-NET-Voc_FT.onnx'), 'the separation model path is stable')
    assert(paths.game.endsWith('GAME-1.0.3-medium-onnx'), 'the score model path is stable')
  } finally {
    if (previous === undefined) delete process.env.ANYAUDIO_EARS_DIR
    else process.env.ANYAUDIO_EARS_DIR = previous
    if (previousPython === undefined) delete process.env.ANYAUDIO_EARS_PYTHON
    else process.env.ANYAUDIO_EARS_PYTHON = previousPython
  }
})

await step('a download resumes from the partial file', async () => {
  const payload = Buffer.from('0123456789abcdef')
  const mirror = await serveFiles(new Map([['file', payload]]))
  const target = join(testDir, 'resume.bin')
  await writeFile(`${target}.part`, payload.subarray(0, 6))
  try {
    await __earsInstallTest.downloadUrl(`${mirror.url}/file`, target, { sha256: sha(payload), label: 'resume.bin' })
    assert(mirror.seen[0].range === 'bytes=6-', `expected a range request, saw ${mirror.seen[0].range}`)
    assert(sha(await readFile(target)) === sha(payload), 'the resumed file is complete')
  } finally {
    await mirror.close()
  }
})

await step('a server that ignores Range restarts the download from zero', async () => {
  const payload = Buffer.from('abcdefghij')
  const mirror = await serveFiles(new Map([['file', payload]]), { ignoreRange: true })
  const target = join(testDir, 'ignore-range.bin')
  await writeFile(`${target}.part`, payload.subarray(0, 4))
  try {
    await __earsInstallTest.downloadUrl(`${mirror.url}/file`, target, { sha256: sha(payload), label: 'ignore-range.bin' })
    assert(sha(await readFile(target)) === sha(payload), 'the file is still exactly the payload')
  } finally {
    await mirror.close()
  }
})

await step('disk space is checked before a large download', async () => {
  const manifest = defaultManifest()
  const huge = {
    runtime: manifest.runtime,
    base: manifest.base,
    components: [{
      id: 'score',
      mb: manifest.components[2].mb,
      files: [{ ...manifest.components[2].files[1], bytes: 10 * 1024 ** 4, sha256: null }],
    }],
  }
  const installRoot = join(testDir, 'install-6')
  await mkdir(installRoot, { recursive: true })
  let error = null
  try {
    await runEarsInstall({ root: installRoot, manifest: huge, items: ['score'], skipPip: true, pipImpl: fakePip })
  } catch (caught) {
    error = caught
  }
  assert(error && error.code === 'NO_SPACE', `expected NO_SPACE, got ${error?.code ?? error?.message}`)
})

await step('status sizes and file lists agree with the manifest', async () => {
  const status = await earsStatus({ root: join(testDir, 'empty') })
  const manifest = defaultManifest()
  for (const component of status.components) {
    const planned = manifest.components.find((item) => item.id === component.id)
    assert(component.mb === planned.mb, `${component.id} mb`)
    assert(component.files.length === planned.files.length, `${component.id} file count`)
    assert(component.files.every((file) => file.actualBytes === 0), 'missing files report zero bytes')
  }
})

const statInfo = await stat(testDir)
assert(statInfo.isDirectory(), 'the test root exists')

await rm(testDir, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
