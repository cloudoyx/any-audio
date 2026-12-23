// Ears installer acceptance: a local fake mirror, a redirected root, no
// internet and no writes outside the test root.
import http from 'node:http'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  __earsInstallTest, defaultManifest, EARS_STATUS_SCHEMA, earsPaths, earsPython, earsRoot, earsStatus,
  normalizeEarsItems, removeEarsInstall, runEarsInstall,
} from '../src/audio/ears-install.js'
import {
  createFetch, matchesNoProxy, normalizeProxyUrl, parseWindowsProxy, proxyLabel, resolveProxy,
} from '../src/audio/ears-net.js'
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
async function serveFiles(buffers, {
  fail = false, ignoreRange = false, delayMs = 0, hang = false,
  stallAfterBytes = null, dropAfterBytes = null, dropDelayMs = 0,
} = {}) {
  const seen = []
  const sockets = new Set()
  const server = http.createServer((req, res) => {
    const key = decodeURIComponent(String(req.url).split('/').pop())
    seen.push({ key, range: req.headers.range ?? null, url: req.url })
    if (hang) return
    const respond = () => {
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
      const start = range ? Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0) : 0
      if (stallAfterBytes !== null || dropAfterBytes !== null) {
        const cut = stallAfterBytes ?? dropAfterBytes
        const headers = range
          ? {
            'content-type': 'application/octet-stream',
            'content-range': `bytes ${start}-${buf.length - 1}/${buf.length}`,
            'content-length': String(buf.length - start),
          }
          : { 'content-type': 'application/octet-stream', 'content-length': String(buf.length) }
        res.writeHead(range ? 206 : 200, headers)
        res.write(buf.subarray(start, start + Math.min(cut, buf.length - start)))
        if (dropAfterBytes !== null) {
          if (dropDelayMs) setTimeout(() => res.destroy(), dropDelayMs)
          else res.destroy()
        }
        return
      }
      if (range) {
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
    }
    if (delayMs) setTimeout(respond, delayMs)
    else respond()
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => new Promise((ok) => {
      for (const socket of sockets) socket.destroy()
      server.close(ok)
    }),
  }
}

/** A minimal plan with one component, one file and the given candidate URLs. */
function oneComponentPlan(urls, file = Buffer.from('0123456789abcdef')) {
  return {
    manifest: {
      runtime: { file: 'cpython-test.tar.gz', bytes: 1, sha256: null, urls: [] },
      base: { id: 'base', mb: 1, runtimeMb: 0, pipMb: 0, estimated: true },
      components: [{
        id: 'separate',
        mb: 1,
        files: [{
          path: 'models/uvr/model.bin',
          bytes: file.length,
          sha256: sha(file),
          urls,
        }],
      }],
    },
    file,
  }
}

async function preparedRoot(name, { deps = true } = {}) {
  const root = join(testDir, name)
  await mkdir(join(root, 'runtime'), { recursive: true })
  await writeFile(join(root, 'runtime', 'python.exe'), 'fake')
  if (deps) await writeFile(join(root, 'deps.ok'), '')
  return root
}

/** Read a fetch-like body completely (the proxy transport returns a Node stream). */
async function bodyText(response) {
  const chunks = []
  for await (const chunk of response.body) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

/** A forward HTTP proxy that only needs absolute-form GET (what the tests use). */
async function serveProxy() {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push(req.url)
    let target
    try {
      target = new URL(req.url)
    } catch {
      res.writeHead(400)
      res.end('bad proxy request')
      return
    }
    const upstream = http.request(target, { method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers)
      answer.pipe(res)
    })
    upstream.on('error', (error) => {
      res.writeHead(502)
      res.end(String(error))
    })
    req.pipe(upstream)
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
    if (component.pipMb) {
      // A language pack shows its weights plus the environment they need, and
      // says the environment half is an estimate.
      assert(component.mb === shown + component.pipMb, `${component.id}: mb ${component.mb} != ${shown} + ${component.pipMb}`)
      assert(component.estimated === true, `${component.id} mixes weights with an estimate and must say so`)
    } else {
      assert(component.mb === shown, `${component.id}: mb ${component.mb} != ${shown}`)
    }
    for (const file of component.files) {
      assert(file.urls?.length >= 1, `${file.path} needs a source`)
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
  assert(byId.transcribe.files.every((file) => file.path.includes('faster-whisper-medium')), 'one English whisper directory')
  // The accepted configuration, per language: medium for English, the three
  // FunASR folders for Chinese, and the compatibility model kept apart.
  assert(byId['transcribe-zh'].files.filter((file) => file.path.endsWith('model.pt')).length === 3, 'the three FunASR models')
  for (const key of ['asr', 'vad', 'punc']) {
    assert(byId['transcribe-zh'].files.some((file) => file.path.startsWith(`models/funasr/${key}/`)), `the ${key} folder`)
  }
  assert(byId['transcribe-zh'].env.pipPackages.some((spec) => spec.startsWith('funasr==')), 'the Chinese environment installs FunASR')
  assert(byId['transcribe-zh'].env.pipPackages.some((spec) => spec.startsWith('torch==')), 'the Chinese environment installs torch')
  assert(manifest.legacy.files.every((file) => file.path.includes('faster-whisper-small')), 'the compatibility model is still known')
})

// The installer's promise is "what the worker needs is installed". These two
// steps check that promise against the engine source, not against a list a
// person could forget to update.
await step('every third-party module the engine imports is in the base packages', async () => {
  const engineDir = join(root, 'engine')
  // ears_funasr.py is not a base-environment file: it runs in the Chinese
  // environment, and its imports are checked against that environment instead.
  const files = readdirSync(engineDir).filter((name) => /^ears_.*\.py$/.test(name) && name !== 'ears_funasr.py')
  assert(files.length >= 5, `expected the ears engine files, saw ${files.join(', ')}`)
  const stdlib = new Set([
    '__future__', 'argparse', 'json', 'os', 'sys', 'time', 'math', 'hashlib', 'subprocess', 'tempfile',
    'traceback', 'urllib', 'pathlib', 're', 'typing', 'dataclasses', 'collections', 'itertools',
    'shutil', 'uuid',
  ])
  const imported = new Set()
  for (const name of files) {
    const source = readFileSync(join(engineDir, name), 'utf8')
    const lines = source.split(/\r?\n/)
    // Read Python only through its own tokenizer: prose in triple-quoted
    // docstrings such as "from recently confirmed..." is not an import.
    let inTriple = null
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index]
      if (inTriple) {
        if (line.includes(inTriple)) inTriple = null
        continue
      }
      const quotes = line.match(/"""|'''/g)
      if (quotes) {
        let open = null
        for (const quote of quotes) {
          if (!open) open = quote
          else if (open === quote) open = null
        }
        if (open) { inTriple = open; continue }
      }
      const code = line.replace(/#.*$/, '')
      if (/^[ \t]*(from|import)[ \t]+/.test(code) && /^[ \t]*(from|import)[ \t]+[A-Za-z_][\w.]*/.test(code)
        && !/^[ \t]*from[ \t]+[A-Za-z_][\w.]*[ \t]+import[ \t]/.test(code) === false
        || /^[ \t]*import[ \t]+[A-Za-z_][\w.]*/.test(code)) {
        const match = code.replaceAll('\\', ' ').match(/^[ \t]*(?:from|import)[ \t]+([A-Za-z_][\w.]*)/)
        if (!match) continue
        const module = match[1].split('.')[0]
        if (stdlib.has(module) || module.startsWith('ears_')) continue
        imported.add(module)
      }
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

await step('the Chinese engine runs in its own environment, not the base one', async () => {
  const source = readFileSync(join(root, 'engine', 'ears_funasr.py'), 'utf8')
  const imported = new Set()
  for (const match of source.matchAll(/^\s*(?:from|import)\s+([A-Za-z_][\w.]*)/gm)) {
    const module = match[1].split('.')[0]
    if (['__future__', 'argparse', 'json', 'os', 'sys', 'time', 'traceback'].includes(module)) continue
    imported.add(module)
  }
  const manifest = defaultManifest()
  const zhPackages = manifest.components
    .find((component) => component.id === 'transcribe-zh')
    .env.pipPackages.map((spec) => spec.split(/[=<>!]/)[0].replace(/-/g, '_'))
  const basePackages = manifest.pipPackages.map((spec) => spec.split(/[=<>!]/)[0].replace(/-/g, '_'))
  const missing = [...imported].filter((name) => !zhPackages.includes(name))
  assert(missing.length === 0, `the Chinese environment does not install: ${missing.join(', ')}`)
  for (const heavy of ['torch', 'funasr']) {
    assert(zhPackages.includes(heavy), `${heavy} must be in the Chinese environment`)
    assert(!basePackages.includes(heavy), `${heavy} must stay out of the base environment`)
  }
})

await step('the model manifest covers every model file the worker opens', async () => {
  const manifest = defaultManifest()
  const required = [
    'UVR-MDX-NET-Voc_FT.onnx',
    'faster-whisper-medium/model.bin',
    'faster-whisper-medium/config.json',
    'faster-whisper-medium/tokenizer.json',
    'faster-whisper-medium/vocabulary.txt',
    'funasr/asr/model.pt',
    'funasr/asr/configuration.json',
    'funasr/asr/config.yaml',
    'funasr/asr/tokens.json',
    'funasr/asr/seg_dict',
    'funasr/asr/am.mvn',
    'funasr/vad/model.pt',
    'funasr/vad/configuration.json',
    'funasr/vad/config.yaml',
    'funasr/vad/am.mvn',
    'funasr/punc/model.pt',
    'funasr/punc/configuration.json',
    'funasr/punc/config.yaml',
    'funasr/punc/tokens.json',
    'GAME-1.0.3-medium-onnx/config.json',
    'GAME-1.0.3-medium-onnx/encoder.onnx',
    'GAME-1.0.3-medium-onnx/segmenter.onnx',
    'GAME-1.0.3-medium-onnx/estimator.onnx',
    'GAME-1.0.3-medium-onnx/dur2bd.onnx',
    'GAME-1.0.3-medium-onnx/bd2dur.onnx',
  ]
  const planned = manifest.components.flatMap((component) => component.files.map((file) => file.path))
  const compat = manifest.legacy.files.map((file) => file.path)
  for (const name of required) {
    assert(planned.some((path) => path.endsWith(name)) || compat.some((path) => path.endsWith(name)),
      `missing from the install plan: ${name}`)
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
  assert(JSON.stringify(normalizeEarsItems('all')) === JSON.stringify(['base', 'separate', 'transcribe', 'transcribe-zh', 'score', 'music']), 'all')
  assert(JSON.stringify(normalizeEarsItems('transcribe-zh')) === JSON.stringify(['base', 'transcribe-zh']), 'Chinese pack pulls the base in')
  assert(normalizeEarsItems([]).length === 0, 'nothing selected means nothing installed')
  assert(normalizeEarsItems('nonsense').length === 0, 'an unknown id installs nothing')
})

await step('an untouched machine reports every item as missing', async () => {
  const status = await earsStatus({ root: join(testDir, 'empty') })
  assert(status.ok, 'status must not throw')
  assert(status.schema === EARS_STATUS_SCHEMA, 'the status names the shape it answers in')
  assert(EARS_STATUS_SCHEMA >= 2, 'per-language dictation needs shape 2 or newer')
  assert(status.base.installed === false, 'base is not installed')
  assert(status.ready.separate === false && status.ready.transcribe === false && status.ready.score === false, 'nothing ready')
  assert(status.ready['transcribe-zh'] === false, 'Chinese dictation is not ready either')
  assert(status.transcribe.compliant === false, 'no accepted engine is installed')
  assert(status.transcribe.legacy.installed === false, 'no compatibility model to fall back to')
  assert(status.components.every((component) => component.installed === false), 'no component installed')
  assert(status.components.every((component) => component.state === 'missing' && component.costMb === component.mb), 'fresh components carry missing state and full costMb')
  assert(status.base.state === 'missing' && status.base.costMb === status.base.mb, 'base carries missing state and full costMb')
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

await step('a same-size damaged model is not reported as installed', async () => {
  const manifest = defaultManifest()
  const component = manifest.components.find((item) => item.id === 'music')
  const [front, ...rest] = component.files
  const root = join(testDir, 'music-digest-check')
  const frontPath = join(root, front.path)
  await mkdir(dirname(frontPath), { recursive: true })
  await writeFile(frontPath, Buffer.alloc(front.bytes))
  let status = await earsStatus({ root, manifest })
  let music = status.components.find((item) => item.id === 'music')
  assert(music.filesInstalled === false, 'zero bytes must not pass the digest check')
  assert(music.installed === false, 'an all-zero weight is not installed')
  await writeFile(frontPath, Buffer.alloc(front.bytes, 7))
  status = await earsStatus({ root, manifest })
  music = status.components.find((item) => item.id === 'music')
  assert(music.files[0].actualBytes === front.bytes, 'the damaged file has the expected byte count')
  assert(music.files[0].digestMatches === false, 'the digest exposes same-size damage')
  assert(music.installed === false, 'same-size damage must not read as installed')
  assert(music.state === 'partial', 'a damaged model on disk reports state partial (needs repair)')
  assert(music.costMb > 0 && music.costMb <= component.mb, 'costMb only counts files that must be downloaded again')
})

await step('costMb charges only missing or mismatched files and skips intact files on disk', async () => {
  const manifest = defaultManifest()
  const clone = structuredClone(manifest)
  const target = clone.components.find((item) => item.id === 'score')
  target.files = [
    { path: 'models/score/a.bin', bytes: 20 * 1024 * 1024 },
    { path: 'models/score/b.bin', bytes: 30 * 1024 * 1024 },
  ]
  target.mb = 50
  const root = join(testDir, 'partial-cost')
  await mkdir(join(root, 'models', 'score'), { recursive: true })
  await writeFile(join(root, 'models', 'score', 'a.bin'), Buffer.alloc(20 * 1024 * 1024, 1))
  await writeFile(join(root, 'models', 'score', 'b.bin'), Buffer.alloc(12 * 1024 * 1024, 2))
  const status = await earsStatus({ root, manifest: clone })
  const row = status.components.find((item) => item.id === 'score')
  assert(row.state === 'partial', 'partial state reported')
  assert(row.installed === false, 'partial component is not installed')
  assert(row.costMb === 30, `intact 20 MB file is skipped; only the incomplete 30 MB file is billed, got ${row.costMb}`)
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

await step('a full-sized but wrong partial is rebuilt from zero', async () => {
  const payload = Buffer.from('0123456789abcdef')
  const mirror = await serveFiles(new Map([['file', payload]]))
  const target = join(testDir, 'stale.bin')
  await rm(target, { force: true })
  await writeFile(`${target}.part`, Buffer.alloc(payload.length, 0xff))
  try {
    await __earsInstallTest.downloadUrl(`${mirror.url}/file`, target, {
      expectedBytes: payload.length, sha256: sha(payload), label: 'stale.bin',
    })
    assert(mirror.seen[0].range === null, `expected a request from zero, saw ${mirror.seen[0].range}`)
    assert(sha(await readFile(target)) === sha(payload), 'the rebuilt file is correct')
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

await step('every whisper file has a domestic source and GAME has a verified archive', async () => {
  const manifest = defaultManifest()
  const transcribe = manifest.components.find((component) => component.id === 'transcribe')
  for (const file of transcribe.files) {
    assert(file.urls.some((url) => url.includes('modelscope.cn')), `${file.path} needs the ModelScope source`)
    assert(file.urls.some((url) => url.includes('hf-mirror.com')), `${file.path} needs the HF mirror`)
  }
  const score = manifest.components.find((component) => component.id === 'score')
  assert(score.archive, 'GAME should have an official archive fast path')
  assert(/^[0-9a-f]{64}$/.test(score.archive.sha256), 'the archive digest is a SHA-256')
  assert(score.archive.bytes > 300 * 1024 * 1024, 'the archive size is the published one')
  assert(score.archive.urls.some((url) => url.startsWith('https://gh-proxy.com/')), 'archive through the GitHub proxy')
  assert(score.archive.urls.some((url) => url.startsWith('https://github.com/')), 'archive from GitHub itself')
  const planned = new Set(score.files.map((file) => basename(file.path)))
  for (const file of score.files) assert(planned.has(basename(file.path)), 'archive files line up with the plan')
})

await step('the faster of two mirrors is used for the full download', async () => {
  const payload = Buffer.alloc(180 * 1024, 7)
  const slow = await serveFiles(new Map([['model.bin', payload]]), { delayMs: 250 })
  const fast = await serveFiles(new Map([['model.bin', payload]]))
  const plan = oneComponentPlan([`${slow.url}/model.bin`, `${fast.url}/model.bin`], payload)
  const installRoot = await preparedRoot('select-fast')
  try {
    await runEarsInstall({
      root: installRoot, manifest: plan.manifest, items: ['separate'], pipImpl: fakePip,
      probeBytes: 64 * 1024, probeTimeoutMs: 3000,
    })
    assert(fast.seen.some((request) => !request.range), 'the fast mirror served the file')
    assert(slow.seen.every((request) => request.range), 'the slow mirror only paid for the probe')
    assert(sha(await readFile(join(installRoot, 'models/uvr/model.bin'))) === sha(payload), 'the installed file is correct')
  } finally {
    await slow.close()
    await fast.close()
  }
})

await step('a mirror that never answers is skipped after the probe timeout', async () => {
  const payload = Buffer.alloc(90 * 1024, 3)
  const hung = await serveFiles(new Map([['model.bin', payload]]), { hang: true })
  const fast = await serveFiles(new Map([['model.bin', payload]]))
  const plan = oneComponentPlan([`${hung.url}/model.bin`, `${fast.url}/model.bin`], payload)
  const installRoot = await preparedRoot('select-timeout')
  const started = Date.now()
  try {
    await runEarsInstall({
      root: installRoot, manifest: plan.manifest, items: ['separate'], pipImpl: fakePip,
      probeBytes: 32 * 1024, probeTimeoutMs: 300,
    })
    assert(Date.now() - started < 10_000, 'the install did not wait for the hung mirror')
    assert(hung.seen.length > 0, 'the hung mirror was probed')
    assert(fast.seen.some((request) => !request.range), 'the reachable mirror served the file')
  } finally {
    await hung.close()
    await fast.close()
  }
})

await step('a stalled download keeps its partial file and resumes on the next source', async () => {
  const payload = Buffer.alloc(64, 9)
  const slow = await serveFiles(new Map([['file', payload]]), { stallAfterBytes: 6 })
  const good = await serveFiles(new Map([['file', payload]]))
  const dest = join(testDir, 'stall.bin')
  await rm(dest, { force: true })
  await rm(`${dest}.part`, { force: true })
  try {
    let error = null
    try {
      await __earsInstallTest.downloadUrl(`${slow.url}/file`, dest, {
        expectedBytes: payload.length, sha256: sha(payload), label: 'stall', idleTimeoutMs: 250,
      })
    } catch (caught) {
      error = caught
    }
    assert(error && /no data|stall|abort/i.test(error.message), `expected a timeout, saw ${error?.message}`)
    assert((await stat(`${dest}.part`)).size === 6, 'the six received bytes stay on disk')
    await __earsInstallTest.downloadUrl(`${good.url}/file`, dest, {
      expectedBytes: payload.length, sha256: sha(payload), label: 'stall',
    })
    assert(good.seen[0].range === 'bytes=6-', `expected a resumed request, saw ${good.seen[0].range}`)
    assert(sha(await readFile(dest)) === sha(payload), 'the resumed file is complete')
  } finally {
    await slow.close()
    await good.close()
  }
})

await step('a dropped connection resumes at the exact byte on the next mirror', async () => {
  const payload = Buffer.alloc(40, 4)
  const drop = await serveFiles(new Map([['file', payload]]), { dropAfterBytes: 6, dropDelayMs: 150 })
  const good = await serveFiles(new Map([['file', payload]]))
  const dest = join(testDir, 'drop.bin')
  await rm(dest, { force: true })
  await rm(`${dest}.part`, { force: true })
  try {
    let error = null
    try {
      await __earsInstallTest.downloadUrl(`${drop.url}/file`, dest, {
        expectedBytes: payload.length, sha256: sha(payload), label: 'drop', idleTimeoutMs: 2000,
      })
    } catch (caught) {
      error = caught
    }
    assert(error, 'a dropped connection is an error')
    assert((await stat(`${dest}.part`)).size === 6, 'the partial file survives the drop')
    await __earsInstallTest.downloadUrl(`${good.url}/file`, dest, {
      expectedBytes: payload.length, sha256: sha(payload), label: 'drop',
    })
    assert(good.seen[0].range === 'bytes=6-', `expected a resumed request, saw ${good.seen[0].range}`)
    assert(sha(await readFile(dest)) === sha(payload), 'the resumed file is complete')
  } finally {
    await drop.close()
    await good.close()
  }
})

await step('package indexes are ranked and the next one is tried after a failure', async () => {
  const page = Buffer.from('<html>faster-whisper</html>')
  const slow = await serveFiles(new Map([['faster-whisper', page]]), { delayMs: 250 })
  const fast = await serveFiles(new Map([['faster-whisper', page]]))
  const installRoot = await preparedRoot('pip-rank', { deps: false })
  const calls = []
  const manifest = {
    runtime: { file: 'cpython-test.tar.gz', bytes: 1, sha256: null, urls: [] },
    base: { id: 'base', mb: 1, runtimeMb: 0, pipMb: 0, estimated: true },
    components: [],
  }
  try {
    const status = await runEarsInstall({
      root: installRoot, manifest, items: ['base'], probeBytes: 4096, probeTimeoutMs: 3000,
      pipSources: [
        { id: 'fast', label: 'Fast', url: `${fast.url}/` },
        { id: 'slow', label: 'Slow', url: `${slow.url}/` },
      ],
      pipImpl: async (python, ctx) => {
        calls.push(ctx.pipIndex)
        if (calls.length === 1) throw new Error('the fastest index answered a bad page')
      },
    })
    assert(status.base.installed, 'the base is marked installed after the fallback')
    assert(calls.length === 2, `expected two pip attempts, saw ${calls.length}`)
    assert(calls[0].includes(fast.url), 'the measured-fastest index is tried first')
    assert(calls[1].includes(slow.url), 'the fallback index is tried second')
    assert(existsSync(join(installRoot, 'deps.ok')), 'the dependency marker is written')
  } finally {
    await slow.close()
    await fast.close()
  }
})

await step('every package index failing is reported as PIP_FAILED', async () => {
  const page = Buffer.from('page')
  const one = await serveFiles(new Map([['faster-whisper', page]]))
  const installRoot = await preparedRoot('pip-fail', { deps: false })
  const manifest = {
    runtime: { file: 'cpython-test.tar.gz', bytes: 1, sha256: null, urls: [] },
    base: { id: 'base', mb: 1, runtimeMb: 0, pipMb: 0, estimated: true },
    components: [],
  }
  try {
    let error = null
    try {
      await runEarsInstall({
        root: installRoot, manifest, items: ['base'], probeBytes: 4096, probeTimeoutMs: 3000,
        pipSources: [{ id: 'only', label: 'Only', url: `${one.url}/` }],
        pipImpl: async () => { throw new Error('index unavailable') },
      })
    } catch (caught) {
      error = caught
    }
    assert(error?.code === 'PIP_FAILED', `expected PIP_FAILED, got ${error?.code ?? error?.message}`)
    assert(!existsSync(join(installRoot, 'deps.ok')), 'a failed pip run writes no marker')
  } finally {
    await one.close()
  }
})

await step('a verified GAME archive installs the files and is removed afterwards', async () => {
  const fileA = Buffer.from('aaaaaaaaaa')
  const fileB = Buffer.from('bbbbbbbbbbbb')
  const archiveBuffer = Buffer.from('fake-official-zip')
  const server = await serveFiles(new Map([
    ['bundle.zip', archiveBuffer],
    ['a.bin', fileA],
    ['b.bin', fileB],
  ]))
  const manifest = {
    runtime: { file: 'cpython-test.tar.gz', bytes: 1, sha256: null, urls: [] },
    base: { id: 'base', mb: 1, runtimeMb: 0, pipMb: 0, estimated: true },
    components: [{
      id: 'separate',
      mb: 1,
      files: [
        { path: 'models/uvr/a.bin', bytes: fileA.length, sha256: sha(fileA), urls: [`${server.url}/a.bin`] },
        { path: 'models/uvr/b.bin', bytes: fileB.length, sha256: sha(fileB), urls: [`${server.url}/b.bin`] },
      ],
      archive: {
        file: 'bundle.zip', bytes: archiveBuffer.length, sha256: sha(archiveBuffer), root: 'bundle',
        urls: [`${server.url}/bundle.zip`],
      },
    }],
  }
  const installRoot = await preparedRoot('archive-ok')
  let extracts = 0
  try {
    const status = await runEarsInstall({
      root: installRoot, manifest, items: ['separate'], pipImpl: fakePip, probeBytes: 4096,
      extractImpl: async (archive, dest) => {
        extracts += 1
        await mkdir(join(dest, 'bundle'), { recursive: true })
        await writeFile(join(dest, 'bundle', 'a.bin'), fileA)
        await writeFile(join(dest, 'bundle', 'b.bin'), fileB)
      },
    })
    assert(extracts === 1, 'the archive was extracted once')
    assert(status.ready.separate, 'the component reports installed')
    assert(sha(await readFile(join(installRoot, 'models/uvr/a.bin'))) === sha(fileA), 'a.bin is installed')
    assert(sha(await readFile(join(installRoot, 'models/uvr/b.bin'))) === sha(fileB), 'b.bin is installed')
    assert(!existsSync(join(installRoot, 'downloads', 'bundle.zip')), 'the archive is removed after success')
  } finally {
    await server.close()
  }
})

await step('a poisoned archive falls back to the individual files', async () => {
  const fileA = Buffer.from('aaaaaaaaaa')
  const fileB = Buffer.from('bbbbbbbbbbbb')
  const archiveBuffer = Buffer.from('fake-official-zip')
  const server = await serveFiles(new Map([
    ['bundle.zip', Buffer.from('poisoned-archive')],
    ['a.bin', fileA],
    ['b.bin', fileB],
  ]))
  const manifest = {
    runtime: { file: 'cpython-test.tar.gz', bytes: 1, sha256: null, urls: [] },
    base: { id: 'base', mb: 1, runtimeMb: 0, pipMb: 0, estimated: true },
    components: [{
      id: 'separate',
      mb: 1,
      files: [
        { path: 'models/uvr/a.bin', bytes: fileA.length, sha256: sha(fileA), urls: [`${server.url}/a.bin`] },
        { path: 'models/uvr/b.bin', bytes: fileB.length, sha256: sha(fileB), urls: [`${server.url}/b.bin`] },
      ],
      archive: {
        file: 'bundle.zip', bytes: archiveBuffer.length, sha256: sha(archiveBuffer), root: 'bundle',
        urls: [`${server.url}/bundle.zip`],
      },
    }],
  }
  const installRoot = await preparedRoot('archive-poison')
  let extracts = 0
  try {
    const status = await runEarsInstall({
      root: installRoot, manifest, items: ['separate'], pipImpl: fakePip, probeBytes: 4096,
      extractImpl: async () => { extracts += 1 },
    })
    assert(extracts === 0, 'a poisoned archive is never extracted')
    assert(status.ready.separate, 'the files still install')
    assert(sha(await readFile(join(installRoot, 'models/uvr/a.bin'))) === sha(fileA), 'a.bin is correct')
    assert(sha(await readFile(join(installRoot, 'models/uvr/b.bin'))) === sha(fileB), 'b.bin is correct')
  } finally {
    await server.close()
  }
})

await step('an unreachable archive leaves the individual file path intact', async () => {
  const fileA = Buffer.from('aaaaaaaaaa')
  const fileB = Buffer.from('bbbbbbbbbbbb')
  const good = await serveFiles(new Map([['a.bin', fileA], ['b.bin', fileB]]))
  const bad = await serveFiles(new Map(), { fail: true })
  const manifest = {
    runtime: { file: 'cpython-test.tar.gz', bytes: 1, sha256: null, urls: [] },
    base: { id: 'base', mb: 1, runtimeMb: 0, pipMb: 0, estimated: true },
    components: [{
      id: 'separate',
      mb: 1,
      files: [
        { path: 'models/uvr/a.bin', bytes: fileA.length, sha256: sha(fileA), urls: [`${good.url}/a.bin`] },
        { path: 'models/uvr/b.bin', bytes: fileB.length, sha256: sha(fileB), urls: [`${good.url}/b.bin`] },
      ],
      archive: {
        file: 'bundle.zip', bytes: 12, sha256: sha(Buffer.from('x')), root: 'bundle',
        urls: [`${bad.url}/bundle.zip`],
      },
    }],
  }
  const installRoot = await preparedRoot('archive-down')
  let extracts = 0
  try {
    const status = await runEarsInstall({
      root: installRoot, manifest, items: ['separate'], pipImpl: fakePip, probeBytes: 4096,
      extractImpl: async () => { extracts += 1 },
    })
    assert(extracts === 0, 'no archive is extracted')
    assert(status.ready.separate, 'the component is installed from files')
  } finally {
    await good.close()
    await bad.close()
  }
})

await step('noArchive forces the individual files even when the archive works', async () => {
  const file = Buffer.from('0123456789abcdef')
  const archiveBuffer = Buffer.from('zip')
  const server = await serveFiles(new Map([['bundle.zip', archiveBuffer], ['file.bin', file]]))
  const manifest = {
    runtime: { file: 'cpython-test.tar.gz', bytes: 1, sha256: null, urls: [] },
    base: { id: 'base', mb: 1, runtimeMb: 0, pipMb: 0, estimated: true },
    components: [{
      id: 'separate',
      mb: 1,
      files: [{ path: 'models/uvr/file.bin', bytes: file.length, sha256: sha(file), urls: [`${server.url}/file.bin`] }],
      archive: {
        file: 'bundle.zip', bytes: archiveBuffer.length, sha256: sha(archiveBuffer), root: 'bundle',
        urls: [`${server.url}/bundle.zip`],
      },
    }],
  }
  const installRoot = await preparedRoot('archive-off')
  let extracts = 0
  try {
    const status = await runEarsInstall({
      root: installRoot, manifest, items: ['separate'], pipImpl: fakePip, noArchive: true,
      extractImpl: async () => { extracts += 1 },
    })
    assert(extracts === 0, 'the archive is not used')
    assert(status.ready.separate, 'the file path installs the component')
    assert(server.seen.every((request) => !String(request.key).endsWith('bundle.zip')), 'the archive is never requested')
  } finally {
    await server.close()
  }
})

await step('the existing proxy configuration is readable and can be turned off', async () => {
  assert(normalizeProxyUrl('127.0.0.1:7890') === 'http://127.0.0.1:7890', 'a bare host:port becomes a URL')
  assert(normalizeProxyUrl('socks5://127.0.0.1:7890') === null, 'SOCKS is not pretended to work')
  const fromEnv = await resolveProxy({ env: { HTTPS_PROXY: 'http://127.0.0.1:9000' }, platform: 'linux' })
  assert(fromEnv.proxy === 'http://127.0.0.1:9000' && fromEnv.source === 'env', 'the environment proxy wins')
  const off = await resolveProxy({ proxy: false })
  assert(off.proxy === null && off.source === 'off', 'proxying can be disabled')
  const none = await resolveProxy({ env: {}, platform: 'linux' })
  assert(none.proxy === null && none.source === 'none', 'no configured proxy means a direct request')
  const parsed = parseWindowsProxy([
    '    ProxyEnable    REG_DWORD    0x1',
    '    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891',
    '    ProxyOverride    REG_SZ    localhost;127.*;<local>',
  ].join('\n'))
  assert(parsed.proxy === 'http://127.0.0.1:7891', 'the HTTPS proxy entry is used')
  assert(matchesNoProxy(parsed.noProxy, '127.0.0.1'), 'local addresses bypass the proxy')
  assert(!matchesNoProxy(parsed.noProxy, 'github.com'), 'a public host uses the proxy')
  assert(proxyLabel('http://user:secret@127.0.0.1:7890') === '127.0.0.1:7890', 'credentials never reach a log')
})

await step('the proxy transport follows redirects and falls back when the proxy is down', async () => {
  const target = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/file' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/plain' })
    res.end('proxied-ok')
  })
  await new Promise((ok) => target.listen(0, '127.0.0.1', ok))
  const targetUrl = `http://127.0.0.1:${target.address().port}`
  const proxy = await serveProxy()
  try {
    const throughProxy = createFetch({ proxy: proxy.url, noProxy: '', allowLocalProxy: true })
    const response = await throughProxy(`${targetUrl}/redirect`)
    assert(response.status === 200, 'the redirect is followed')
    assert(await bodyText(response) === 'proxied-ok', 'the body arrives through the proxy')
    assert(proxy.seen.length === 2, `expected two proxied requests, saw ${proxy.seen.length}`)
    assert(throughProxy.proxyState.dead === false, 'a working proxy stays in use')

    const deadProxy = createFetch({ proxy: 'http://127.0.0.1:1', noProxy: '', allowLocalProxy: true })
    const direct = await deadProxy(`${targetUrl}/file`)
    assert(await bodyText(direct) === 'proxied-ok', 'a dead proxy falls back to a direct request')
    assert(deadProxy.proxyState.dead === true, 'the dead proxy is remembered for this install')
  } finally {
    await proxy.close()
    await new Promise((ok) => target.close(ok))
  }
})

// The accepted configuration per language is the point of this release, so the
// Chinese pack gets its own steps: environment first, models second, and never
// "installed" while either half is missing.
await step('the Chinese pack builds its own environment before its models', async () => {
  const installRoot = await preparedRoot('zh-install')
  const weights = Buffer.from('funasr-tiny-weights')
  const mirror = await serveFiles(new Map([['asr_model.pt', weights]]))
  const manifest = {
    runtime: { file: 'cpython-test.tar.gz', bytes: 1, sha256: null, urls: [], estimated: true },
    base: { id: 'base', mb: 1, runtimeMb: 1, pipMb: 0, estimated: true },
    components: [{
      id: 'transcribe-zh',
      mb: 1,
      modelsMb: 1,
      pipMb: 1,
      estimated: true,
      files: [{
        path: 'models/funasr/asr/model.pt',
        bytes: weights.length,
        sha256: sha(weights),
        urls: [`${mirror.url}/asr_model.pt`],
      }],
      env: { id: 'zh', dir: 'zh-env', pipPackages: ['funasr==1.2.9', 'torch==2.5.1'] },
      dirs: { asr: 'models/funasr/asr', vad: 'models/funasr/vad', punc: 'models/funasr/punc' },
    }],
    legacy: { id: 'transcribe-small', dir: 'models/whisper/faster-whisper-small', mb: 1, files: [] },
  }
  const order = []
  try {
    const status = await runEarsInstall({
      root: installRoot,
      manifest,
      items: ['transcribe-zh'],
      pipImpl: fakePip,
      venvImpl: async (_python, dir) => {
        order.push('venv')
        await mkdir(join(dir, 'Scripts'), { recursive: true })
        await writeFile(join(dir, 'Scripts', 'python.exe'), 'fake')
      },
      zhPipImpl: async (_python, ctx) => { order.push(`pip:${ctx.specs.join(',')}`) },
      zhCheckImpl: async () => { order.push('check') },
      pipSources: [{ id: 'tuna', label: 'TUNA', url: 'http://127.0.0.1:1/simple/' }],
      probe: false,
    })
    assert(order[0] === 'venv', `the environment comes first, saw ${order.join(' > ')}`)
    assert(order.includes('pip:funasr==1.2.9,torch==2.5.1'), 'the Chinese wheel list is used')
    assert(order.includes('check'), 'the environment is import-checked before the models are fetched')
    assert(existsSync(join(installRoot, 'zh-env', 'deps.ok')), 'the deps marker is written')
    assert(status.ready['transcribe-zh'] === true, 'the Chinese pack is ready once both halves are on disk')
    assert(status.transcribe.zh.ready === true && status.transcribe.compliant === true, 'reported as the accepted engine')
  } finally {
    await mirror.close()
  }
})

await step('Chinese models without their environment are half installed, never ready', async () => {
  const installRoot = join(testDir, 'zh-half')
  await mkdir(join(installRoot, 'models', 'funasr', 'asr'), { recursive: true })
  await writeFile(join(installRoot, 'models', 'funasr', 'asr', 'model.pt'), 'weights')
  const manifest = defaultManifest()
  const status = await earsStatus({ root: installRoot, manifest })
  const component = status.components.find((item) => item.id === 'transcribe-zh')
  assert(component.env.runtimeInstalled === false, 'the environment is reported missing')
  assert(component.installed === false, 'weights alone are not an install')
  assert(status.ready['transcribe-zh'] === false, 'not ready')
  assert(status.transcribe.compliant === false, 'not the accepted configuration')
})

await step('a leftover whisper-small is readable but never reported as ready', async () => {
  const installRoot = join(testDir, 'legacy')
  const manifest = defaultManifest()
  for (const spec of manifest.legacy.files) {
    const path = join(installRoot, spec.path)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, Buffer.alloc(spec.bytes))
  }
  const status = await earsStatus({ root: installRoot, manifest })
  assert(status.transcribe.legacy.installed === true, 'the compatibility model is found')
  assert(status.ready.transcribe === false && status.ready['transcribe-zh'] === false, 'neither language is ready')
  assert(status.transcribe.compliant === false, 'small is never compliant')
  assert(status.components.every((component) => component.installed === false), 'no component claims to be installed')
})

await step('existing Chinese models are imported, verified, and downloaded no further', async () => {
  const installRoot = await preparedRoot('zh-import')
  const bytes = Buffer.alloc(64, 7)
  const spec = { path: 'models/funasr/vad/am.mvn', bytes: bytes.length, sha256: sha(bytes) }
  const component = {
    id: 'transcribe-zh',
    files: [spec],
    dirs: { asr: 'models/funasr/asr', vad: 'models/funasr/vad', punc: 'models/funasr/punc' },
  }
  const sourceDir = join(testDir, 'import-src', 'vad')
  await mkdir(sourceDir, { recursive: true })
  await writeFile(join(sourceDir, 'am.mvn'), bytes)
  // Pretend the environment is already built, so only the import path runs.
  await mkdir(join(installRoot, 'zh-env', 'Scripts'), { recursive: true })
  await writeFile(join(installRoot, 'zh-env', 'Scripts', 'python.exe'), 'fake')
  await writeFile(join(installRoot, 'zh-env', 'deps.ok'), '')
  await __earsInstallTest.importModels(installRoot, component, { vad: sourceDir }, { onProgress: () => {} })
  assert((await stat(join(installRoot, spec.path))).size === spec.bytes, 'the file was imported')
  assert(sha(await readFile(join(installRoot, spec.path))) === spec.sha256, 'the imported file matches the digest')
  // A file with the right name but the wrong bytes must be refused, not kept.
  await rm(join(installRoot, spec.path), { force: true })
  const badDir = join(testDir, 'import-bad', 'vad')
  await mkdir(badDir, { recursive: true })
  await writeFile(join(badDir, 'am.mvn'), Buffer.alloc(spec.bytes, 9))
  let refused = false
  try {
    await __earsInstallTest.importModels(installRoot, component, { vad: badDir }, { onProgress: () => {} })
  } catch {
    refused = true
  }
  assert(refused, 'an import whose digest does not match is refused')
})

await step('the English model can come from a local folder instead of the network', async () => {
  const installRoot = await preparedRoot('en-import')
  const bytes = Buffer.alloc(96, 3)
  const spec = { path: 'models/whisper/faster-whisper-medium/config.json', bytes: bytes.length, sha256: sha(bytes) }
  const component = {
    id: 'transcribe',
    dir: 'models/whisper/faster-whisper-medium',
    files: [spec],
  }
  const sourceDir = join(testDir, 'import-en')
  await mkdir(sourceDir, { recursive: true })
  await writeFile(join(sourceDir, 'config.json'), bytes)
  await __earsInstallTest.importModels(installRoot, component, sourceDir, { onProgress: () => {} })
  assert((await stat(join(installRoot, spec.path))).size === spec.bytes, 'the file was imported')
  assert(sha(await readFile(join(installRoot, spec.path))) === spec.sha256, 'the imported file matches the digest')
  // The originals are read, never rewritten.
  assert(sha(await readFile(join(sourceDir, 'config.json'))) === spec.sha256, 'the source folder is untouched')
})

await step('a whole language pack can be satisfied from local folders, with no network at all', async () => {
  const installRoot = await preparedRoot('import-flow')
  await mkdir(join(installRoot, 'zh-env', 'Scripts'), { recursive: true })
  await writeFile(join(installRoot, 'zh-env', 'Scripts', 'python.exe'), 'fake')
  await writeFile(join(installRoot, 'zh-env', 'deps.ok'), '')
  const weights = Buffer.from('local-chinese-weights')
  const spec = { path: 'models/funasr/asr/model.pt', bytes: weights.length, sha256: sha(weights) }
  const manifest = {
    runtime: { file: 'cpython-test.tar.gz', bytes: 1, sha256: null, urls: [], estimated: true },
    base: { id: 'base', mb: 1, runtimeMb: 1, pipMb: 0, estimated: true },
    components: [{
      id: 'transcribe-zh',
      mb: 1,
      modelsMb: 1,
      pipMb: 1,
      estimated: true,
      files: [spec],
      env: { id: 'zh', dir: 'zh-env', pipPackages: ['funasr==1.2.9'] },
      dirs: { asr: 'models/funasr/asr', vad: 'models/funasr/vad', punc: 'models/funasr/punc' },
    }],
    legacy: { id: 'transcribe-small', dir: 'models/whisper/faster-whisper-small', mb: 1, files: [] },
  }
  const sourceDir = join(testDir, 'import-flow-src', 'asr')
  await mkdir(sourceDir, { recursive: true })
  await writeFile(join(sourceDir, 'model.pt'), weights)
  const status = await runEarsInstall({
    root: installRoot,
    manifest,
    items: ['transcribe-zh'],
    importFrom: { 'transcribe-zh': { asr: sourceDir } },
    pipImpl: fakePip,
    fetchImpl: () => { throw new Error('the installer went to the network') },
  })
  assert(status.ready['transcribe-zh'] === true, 'the pack is ready with nothing downloaded')
  assert(status.transcribe.zh.ready === true, 'and it is reported as the accepted engine')
})

await step('a finished base environment is not reinstalled for one more capability', async () => {
  const installRoot = await preparedRoot('base-skip')
  const weights = Buffer.from('uvr-tiny-weights')
  const mirror = await serveFiles(new Map([['uvr.onnx', weights]]))
  const manifest = {
    runtime: { file: 'cpython-test.tar.gz', bytes: 1, sha256: null, urls: [], estimated: true },
    base: { id: 'base', mb: 1, runtimeMb: 1, pipMb: 0, estimated: true },
    components: [{
      id: 'separate',
      mb: 1,
      files: [{
        path: 'models/uvr/UVR-MDX-NET-Voc_FT.onnx',
        bytes: weights.length,
        sha256: sha(weights),
        urls: [`${mirror.url}/uvr.onnx`],
      }],
    }],
    legacy: { id: 'transcribe-small', dir: 'models/whisper/faster-whisper-small', mb: 1, files: [] },
  }
  let pipCalls = 0
  try {
    const status = await runEarsInstall({
      root: installRoot,
      manifest,
      items: ['separate'],
      pipImpl: async () => { pipCalls++ },
      probe: false,
    })
    assert(pipCalls === 0, `the base wheels were reinstalled ${pipCalls} time(s)`)
    assert(status.ready.separate === true, 'the new capability is ready')
    assert(existsSync(join(installRoot, 'deps.ok')), 'the deps marker survives')
  } finally {
    await mirror.close()
  }
})

await step('the English model has a domestic mirror, a mirror and the origin', async () => {
  const manifest = defaultManifest()
  const files = manifest.components.find((component) => component.id === 'transcribe').files
  const weights = files.find((file) => file.path.endsWith('model.bin'))
  assert(weights.urls.some((url) => url.includes('modelscope.cn')), 'a domestic source')
  assert(weights.urls.some((url) => url.includes('hf-mirror.com')), 'a mirror')
  assert(weights.urls.some((url) => url.startsWith('https://huggingface.co/')), 'the origin')
  assert(weights.sha256.length === 64, 'the pinned digest')
})

await step('removing the Chinese pack takes its environment with it', async () => {
  const installRoot = await preparedRoot('zh-remove')
  await mkdir(join(installRoot, 'models', 'funasr', 'asr'), { recursive: true })
  await writeFile(join(installRoot, 'models', 'funasr', 'asr', 'model.pt'), 'weights')
  await mkdir(join(installRoot, 'zh-env', 'Scripts'), { recursive: true })
  await writeFile(join(installRoot, 'zh-env', 'Scripts', 'python.exe'), 'fake')
  await writeFile(join(installRoot, 'zh-env', 'deps.ok'), '')
  await removeEarsInstall({ root: installRoot, items: ['transcribe-zh'] })
  assert(!existsSync(join(installRoot, 'zh-env')), 'the Chinese environment is gone')
  assert(!existsSync(join(installRoot, 'models', 'funasr')), 'the Chinese models are gone')
  assert(existsSync(join(installRoot, 'runtime', 'python.exe')), 'the base environment stays')
  assert(existsSync(join(installRoot, 'deps.ok')), 'and so does its deps marker')
})

const statInfo = await stat(testDir)
assert(statInfo.isDirectory(), 'the test root exists')

await rm(testDir, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
