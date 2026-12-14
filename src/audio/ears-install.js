/**
 * Ears environment installer — the seventh capability, independent of singing
 * and of the VST3 runtime.
 *
 * One root (`~/.dsh/anyaudio/ears`, overridable by ANYAUDIO_EARS_DIR) holds
 * four things that are installed separately on purpose:
 *
 * | id          | what                                    | why separate                    |
 * | ----------- | --------------------------------------- | ------------------------------- |
 * | `base`      | CPython + fixed pip wheels              | every other item needs it       |
 * | `separate`  | UVR-MDX-NET Voc FT (2 stems)            | a person may only want stems    |
 * | `transcribe`| faster-whisper small (multilingual)     | a person may only want text     |
 * | `score`     | GAME 1.0.3 medium ONNX (notes)          | only needed for a singable score|
 *
 * The person ticks what they need and one click installs it; nothing here is
 * downloaded by merely opening an existing project. `base` is listed apart from
 * the three capabilities in the settings page because it is the shared floor.
 *
 * Facts that must stay true:
 *  - Sizes shown to the person are the actual archive bytes (weights) or a
 *    reliable estimate (pip wheels, CPython archive), never invented numbers.
 *  - Every weight file is checked by SHA-256 before it is renamed into place;
 *    a mirror that serves something else cannot poison the model directory.
 *  - A download resumes from the `.part` file and restarts from zero when the
 *    server ignores the Range header.
 *  - Nothing is written outside `root`; the singing runtime and the VST3
 *    runtime are never touched or reused.
 *
 * All network/shell/extract/pip work is injectable so the tests can drive the
 * whole flow against a local server with no internet and no real install.
 */
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, open, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { platform, tmpdir } from 'node:os'
import { storagePath } from '../storage.js'

const GITHUB = 'https://github.com'
const GH_PROXIES = ['https://gh-proxy.com/', 'https://ghproxy.net/']
const HF = 'https://huggingface.co'
const HF_MIRROR = 'https://hf-mirror.com'

// GAME 1.0.3 medium (the official ONNX export, mirrored unmodified) and
// faster-whisper small (multilingual, so one engine covers zh and en).
const GAME_REPO = `aaatmy/game-large-onnx`
const GAME_REV = 'e586efdb3c20fc3dbb41c28ee9d0186116498334'
const WHISPER_REPO = 'Systran/faster-whisper-small'
const WHISPER_REV = '536b0662742c02347bc0e980a01041f333bce120'

/**
 * Fixed pip versions: the same set the accepted four-song baseline ran on
 * (2026-12-14), minus everything it did not need. No torch, no librosa, no
 * FunASR — pitch comes from GAME, the f0 curve from Praat, text from Whisper.
 */
export const PIP_INDEX = 'https://pypi.tuna.tsinghua.edu.cn/simple/'
export const PIP_SPECS = [
  'numpy==2.2.6',
  'scipy==1.15.3',
  'soundfile==0.14.0',
  'praat-parselmouth==0.4.7',
  'onnxruntime==1.23.2',
  'faster-whisper==1.2.1',
  // Traditional→simplified characters: Whisper often answers in Traditional,
  // and a zh-CN voice bank cannot sing what it cannot read.
  'zhconv==1.4.3',
]

/** The CPython build everything below runs on; the same redistributable
 *  archive the singing runtime uses, unpacked into this root's own runtime/. */
const RUNTIME_URL = `${GITHUB}/astral-sh/python-build-standalone/releases/download/20261110/cpython-3.12.16%2B20261110-x86_64-pc-windows-msvc-install_only.tar.gz`
const RUNTIME_SHA = 'e23fe5b16926de1d81661b1a97352e89fb167549c55a6825796ccd0f32ec7f1b'

function mb(bytes) {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10
}

/** One file of one model, with the digest the mirror published for it. */
function modelFile(path, bytes, sha256) {
  return { path, bytes, sha256 }
}

/**
 * The install plan. `mb` is what the person sees; the test asserts it equals
 * the sum of the file bytes so a size can never drift away from the manifest.
 */
export function defaultManifest() {
  const uvr = 'UVR-MDX-NET-Voc_FT.onnx'
  const uvrFile = `${GITHUB}/TRvlvr/model_repo/releases/download/all_public_uvr_models/${uvr}`
  const whisper = (file) => `${HF}/${WHISPER_REPO}/resolve/${WHISPER_REV}/${file}`
  const whisperMirror = (file) => `${HF_MIRROR}/${WHISPER_REPO}/resolve/${WHISPER_REV}/${file}`
  const game = (file) => `${HF}/${GAME_REPO}/resolve/${GAME_REV}/${file}`
  const gameMirror = (file) => `${HF_MIRROR}/${GAME_REPO}/resolve/${GAME_REV}/${file}`

  const separate = [
    { ...modelFile('models/uvr/UVR-MDX-NET-Voc_FT.onnx', 66762490, '534b2070fcc7df514b13ef660dc8cbb328679c2374d04354a5c42bb14ecce111'), urls: [GH_PROXIES[0] + uvrFile, uvrFile] },
  ]
  // model.bin is the weights; the three small json/txt files are the tokenizer
  // and vocabulary that must match it, so they move with it.
  const transcribe = [
    { ...modelFile('models/whisper/faster-whisper-small/model.bin', 483546902, '3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671'), urls: [whisperMirror('model.bin'), whisper('model.bin')] },
    { ...modelFile('models/whisper/faster-whisper-small/config.json', 2370, 'b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828'), urls: [whisperMirror('config.json'), whisper('config.json')] },
    { ...modelFile('models/whisper/faster-whisper-small/tokenizer.json', 2203239, 'fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab'), urls: [whisperMirror('tokenizer.json'), whisper('tokenizer.json')] },
    { ...modelFile('models/whisper/faster-whisper-small/vocabulary.txt', 459861, '34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913'), urls: [whisperMirror('vocabulary.txt'), whisper('vocabulary.txt')] },
  ]
  // Five ONNX graphs; the three big ones do the work, the two tiny ones convert
  // between durations and boundaries.
  const score = [
    { ...modelFile('models/game/GAME-1.0.3-medium-onnx/config.json', 198, '4d62b6d058a820e981184ea6f04605d37659c4331ee01979eb14a14be08af890'), urls: [gameMirror('config.json'), game('config.json')] },
    { ...modelFile('models/game/GAME-1.0.3-medium-onnx/encoder.onnx', 80398908, 'fbda7df8791d5cafd02ed33c65f9926c5514c750278c27fb8a59259b4c1d7464'), urls: [gameMirror('encoder.onnx'), game('encoder.onnx')] },
    { ...modelFile('models/game/GAME-1.0.3-medium-onnx/segmenter.onnx', 159935922, 'bf05ba683f47f605bc154519032bee0141d3630febccb40e9545ab4a92b28e66'), urls: [gameMirror('segmenter.onnx'), game('segmenter.onnx')] },
    { ...modelFile('models/game/GAME-1.0.3-medium-onnx/estimator.onnx', 153459702, '0d4a6e13bf475f79967e252b401bb5f317aa6b96bbe6665d5f8b14b42b179926'), urls: [gameMirror('estimator.onnx'), game('estimator.onnx')] },
    { ...modelFile('models/game/GAME-1.0.3-medium-onnx/dur2bd.onnx', 2632, '49d10d1ea186e43c51fd2c51cedb01a3852d363f1c7056ae77df50f7e8dd0996'), urls: [gameMirror('dur2bd.onnx'), game('dur2bd.onnx')] },
    { ...modelFile('models/game/GAME-1.0.3-medium-onnx/bd2dur.onnx', 4569, '6672d56b00f27a20e9bfaa92801c15e394bb520e49031d3ed2515b0a6cf27402'), urls: [gameMirror('bd2dur.onnx'), game('bd2dur.onnx')] },
  ]

  const runtime = {
    file: 'cpython-3.12.16+20261110-x86_64-pc-windows-msvc-install_only.tar.gz',
    bytes: 47000000,
    sha256: RUNTIME_SHA,
    urls: [GH_PROXIES[0] + RUNTIME_URL, RUNTIME_URL],
    estimated: true,
  }

  return {
    runtime,
    base: {
      id: 'base',
      // Wheel sizes at 2026-12 (linux/mac differ a little); the download total
      // is an estimate on purpose — the exact bytes come from the index.
      mb: mb(runtime.bytes) + 140,
      runtimeMb: mb(runtime.bytes),
      pipMb: 140,
      estimated: true,
      // What the base actually installs, so the settings page (and the tests)
     },
    pipPackages: PIP_SPECS,
    components: [
      { id: 'separate', mb: mb(sum(separate)), files: separate },
      { id: 'transcribe', mb: mb(sum(transcribe)), files: transcribe },
      { id: 'score', mb: mb(sum(score)), files: score },
    ],
  }
}

function sum(files) {
  return files.reduce((total, file) => total + file.bytes, 0)
}

export function earsRoot(options = {}) {
  const fromEnv = process.env.ANYAUDIO_EARS_DIR
  const root = options.root ?? (fromEnv && fromEnv.trim() ? fromEnv.trim() : null) ?? storagePath('ears')
  return resolve(root)
}

export function earsPython(root) {
  const override = process.env.ANYAUDIO_EARS_PYTHON
  if (override && override.trim()) return resolve(override.trim())
  return join(root, 'runtime', platform() === 'win32' ? 'python.exe' : 'python')
}

/** Where the worker expects each model; kept in one place so status and the
 *  worker cannot disagree about a path. */
export function earsPaths(root, manifest = defaultManifest()) {
  const out = { root, python: earsPython(root), uvr: null, whisper: null, game: null }
  for (const component of manifest.components) {
    for (const file of component.files) {
      const path = join(root, file.path)
      if (component.id === 'separate') out.uvr = path
      if (component.id === 'transcribe') out.whisper = dirname(path)
      if (component.id === 'score') out.game = dirname(path)
    }
  }
  return out
}

async function fileSize(path) {
  try {
    return (await stat(path)).size
  } catch {
    return 0
  }
}

export async function sha256File(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

/**
 * Download one URL to `<dest>.part`, resuming when the partial file exists.
 * The Range header is only sent for an existing partial, and a 200 answer
 * restarts from zero, so a server that ignores ranges cannot corrupt the file.
 */
async function downloadUrl(url, dest, { fetchImpl, signal, sha256, onProgress, label }) {
  const part = `${dest}.part`
  let start = await fileSize(part)
  const headers = start > 0 ? { Range: `bytes=${start}-` } : {}
  const doFetch = fetchImpl ?? fetch
  const response = await doFetch(url, { headers, signal })
  try {
    if (!response.ok && response.status !== 206) throw new Error(`HTTP ${response.status}`)
    let append = false
    if (response.status === 206 && start > 0) {
      append = true
    } else {
      start = 0
      append = false
    }
    const contentRange = response.headers?.get?.('content-range') ?? null
    const totalHeader = response.headers?.get?.('content-length') ?? null
    let total = Number(totalHeader ?? 0) || 0
    let fullFromRange = false
    if (contentRange && contentRange.includes('/')) {
      const all = Number(contentRange.split('/').pop())
      if (Number.isFinite(all) && all > 0) {
        total = all
        fullFromRange = true
      }
    }
    if (append && !fullFromRange) total += start
    let received = start

    await mkdir(dirname(dest), { recursive: true }).catch(() => {})
    const out = createWriteStream(part, { flags: append ? 'a' : 'w' })
    const reader = response.body?.getReader ? response.body.getReader() : response.body
    if (reader && typeof reader.read === 'function') {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (signal?.aborted) throw new Error('download cancelled')
        const buf = Buffer.from(value)
        if (!out.write(buf)) {
          await new Promise((ok, bad) => {
            out.once('drain', ok)
            out.once('error', bad)
          })
        }
        received += buf.length
        onProgress?.({ received, total, url, label })
      }
    } else if (reader && typeof reader[Symbol.asyncIterator] === 'function') {
      for await (const value of reader) {
        if (signal?.aborted) throw new Error('download cancelled')
        const buf = Buffer.from(value)
        out.write(buf)
        received += buf.length
        onProgress?.({ received, total, url, label })
      }
    }
    await new Promise((ok, bad) => out.end((err) => (err ? bad(err) : ok())))

    const digest = await sha256File(part)
    if (sha256 && digest !== sha256) {
      await rm(part, { force: true })
      throw new Error(`SHA-256 mismatch for ${label}: expected ${sha256}, got ${digest}`)
    }
    await rename(part, dest)
    return { received, sha256: digest, url }
  } finally {
    response.body?.cancel?.().catch?.(() => {})
  }
}

function urlLabel(url) {
  try {
    return new URL(url).host
  } catch {
    return String(url)
  }
}

/** Try every mirror in order; only the last failure is reported. */
async function downloadArtifact(spec, dest, ctx) {
  const errors = []
  const label = basename(dest)
  for (const url of spec.urls) {
    ctx.onProgress?.({
      phase: `${ctx.phase}-download`,
      message: `downloading ${label} from ${urlLabel(url)}`,
      item: ctx.item,
      url,
      received: 0,
      total: spec.bytes,
    })
    try {
      const info = await downloadUrl(url, dest, {
        fetchImpl: ctx.fetchImpl,
        signal: ctx.signal,
        sha256: spec.sha256,
        label,
        onProgress: (progress) => ctx.onProgress?.({ ...progress, phase: `${ctx.phase}-download`, item: ctx.item }),
      })
      return { ...info, path: dest }
    } catch (error) {
      errors.push(`${urlLabel(url)}: ${error instanceof Error ? error.message : String(error)}`)
      ctx.onProgress?.({
        phase: `${ctx.phase}-download`,
        item: ctx.item,
        message: `mirror failed, trying next: ${errors.at(-1)}`,
      })
    }
  }
  const failure = new Error(`all sources failed for ${label}: ${errors.join(' | ')}`)
  failure.code = 'DOWNLOAD_FAILED'
  throw failure
}

/** Download again only when the copy on disk does not match its digest. */
async function ensureFile(spec, root, ctx) {
  const dest = join(root, spec.path)
  const name = basename(dest)
  if (existsSync(dest)) {
    if (await fileSize(dest) === spec.bytes) {
      if (!spec.sha256 || (await sha256File(dest)) === spec.sha256) {
        ctx.onProgress?.({ phase: ctx.phase, item: ctx.item, message: `${name} already present, skipping` })
        return { path: dest, skipped: true }
      }
      ctx.onProgress?.({ phase: ctx.phase, item: ctx.item, message: `${name} digest differs, downloading again` })
    } else {
      ctx.onProgress?.({ phase: ctx.phase, item: ctx.item, message: `${name} is incomplete, downloading again` })
    }
    await rm(dest, { force: true })
  }
  return downloadArtifact(spec, dest, ctx)
}

async function runProcess(command, args, { signal, onLine, cwd } = {}) {
  // Pipes are avoided on purpose (the host sandbox can refuse them): output
  // goes to temp files, and the full text survives so a failure names its cause.
  const scratch = await mkdtemp(join(tmpdir(), 'anyaudio-ears-proc-'))
  const outPath = join(scratch, 'stdout')
  const errPath = join(scratch, 'stderr')
  const out = await open(outPath, 'w')
  const err = await open(errPath, 'w')
  try {
    await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(command, args, { windowsHide: true, cwd, stdio: ['ignore', out.fd, err.fd] })
      const onAbort = () => child.kill()
      signal?.addEventListener?.('abort', onAbort, { once: true })
      const cleanup = () => signal?.removeEventListener?.('abort', onAbort)
      child.on('error', (error) => {
        cleanup()
        rejectPromise(error)
      })
      child.on('close', (code) => {
        cleanup()
        let stdout = ''
        let stderr = ''
        try { stdout = readFileSync(outPath, 'utf8') } catch {}
        try { stderr = readFileSync(errPath, 'utf8') } catch {}
        for (const line of `${stdout}${stderr}`.split(/\r?\n/)) {
          if (line.trim()) onLine?.(line.trim())
        }
        if (code === 0) resolvePromise()
        else {
          const detail = `${stdout}${stderr}`.trim()
          rejectPromise(new Error(`${basename(command)} exited with code ${code}${detail ? `: ${detail.slice(0, 400)}` : ''}`))
        }
      })
    })
  } finally {
    await out.close().catch(() => {})
    await err.close().catch(() => {})
    await rm(scratch, { recursive: true, force: true })
  }
}

async function defaultExtract(archive, destDir, ctx) {
  await mkdir(destDir, { recursive: true })
  await runProcess('tar', ['-xf', archive, '-C', destDir], {
    signal: ctx.signal,
    onLine: (line) => ctx.onProgress?.({ phase: ctx.phase, message: line }),
  })
}

async function findChildWith(dir, predicate) {
  if (!existsSync(dir)) return null
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const candidate = join(dir, entry.name)
    if (await predicate(candidate)) return candidate
  }
  return null
}

async function defaultPip(python, ctx) {
  const args = ['-m', 'pip', 'install', '--no-input', '-i', PIP_INDEX, ...PIP_SPECS]
  await runProcess(python, args, {
    signal: ctx.signal,
    onLine: (line) => ctx.onProgress?.({ phase: 'pip', message: line }),
  })
}

/**
 * What of the plan is on disk. Never throws for "not installed": that is the
 * normal first state, and the settings page renders it as a checklist.
 */
export async function earsStatus(options = {}) {
  const root = earsRoot(options)
  const manifest = options.manifest ?? defaultManifest()
  const python = earsPython(root)
  const paths = earsPaths(root, manifest)

  const components = []
  for (const component of manifest.components) {
    const files = []
    for (const spec of component.files) {
      const path = join(root, spec.path)
      const size = await fileSize(path)
      files.push({ path, present: size > 0, bytes: spec.bytes, actualBytes: size })
    }
    const installed = files.every((file) => file.present && file.actualBytes === file.bytes)
    const presentBytes = files.reduce((total, file) => total + file.actualBytes, 0)
    components.push({ id: component.id, mb: component.mb, installed, files, presentBytes })
  }

  const runtimeInstalled = existsSync(python)
  let pythonVersion = null
  if (runtimeInstalled) pythonVersion = await probePython(python)
  // A runtime without the wheels cannot do the work; the pip marker is written
  // by runEarsInstall once pip succeeded, so status can tell "half installed".
  const depsReady = existsSync(join(root, 'deps.ok'))
  const base = {
    id: 'base',
    installed: runtimeInstalled && depsReady,
    runtimeInstalled,
    depsReady,
    python,
    version: pythonVersion,
    mb: manifest.base.mb,
    runtimeMb: manifest.base.runtimeMb,
    pipMb: manifest.base.pipMb,
  }

  const installedById = new Map(components.map((item) => [item.id, item.installed]))
  const ready = {
    separate: base.installed && Boolean(installedById.get('separate')),
    transcribe: base.installed && Boolean(installedById.get('transcribe')),
    score: base.installed && Boolean(installedById.get('score')),
  }

  let disk = null
  try {
    const info = await statfs(root, { bigint: false })
    disk = { freeBytes: info.bavail * info.bsize }
  } catch {
    // A missing root (nothing installed yet) has no filesystem stats to read.
  }

  return { ok: true, root, paths, base, components, ready, disk }
}

async function probePython(python) {
  try {
    // `--version` writes to stdout for py3.12; keep it short and never required.
    const result = await new Promise((ok, bad) => {
      const child = spawn(python, ['--version'], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] })
      child.on('error', bad)
      child.on('close', (code) => ok(code))
      setTimeout(() => bad(new Error('timeout')), 10000).unref?.()
    })
    return result === 0 ? 'installed' : null
  } catch {
    return null
  }
}

export const EARS_ITEM_IDS = ['base', 'separate', 'transcribe', 'score']

/**
 * Expand "all" / a single id / a list into a clean, ordered item list.
 *
 * `withBase` is true for installing (a capability is useless without the
 * runtime) and false for removal (removing one model must not delete the shared
 * environment the others still need).
 */
export function normalizeEarsItems(items, { withBase = true } = {}) {
  const requested = items === undefined || items === 'all'
    ? [...EARS_ITEM_IDS]
    : Array.isArray(items) ? items : [items]
  const chosen = new Set()
  for (const item of requested) {
    const id = String(item ?? '').trim()
    if (id === 'all') {
      for (const known of EARS_ITEM_IDS) chosen.add(known)
    } else if (EARS_ITEM_IDS.includes(id)) {
      chosen.add(id)
    }
  }
  // A capability needs its base; adding it here is what "one click install the
  // missing parts" means, and it keeps the CLI honest too.
  if (withBase && chosen.size > 0) chosen.add('base')
  return EARS_ITEM_IDS.filter((id) => chosen.has(id))
}

/**
 * Install the chosen items. Idempotent at file level: a verified file is kept.
 * `items` may be 'all', one id, or a list; capabilities always pull the base in.
 */
export async function runEarsInstall(options = {}) {
  const root = earsRoot(options)
  const manifest = options.manifest ?? defaultManifest()
  const items = normalizeEarsItems(options.items)
  if (items.length === 0) {
    const failure = new Error('no install item selected')
    failure.code = 'BAD_ITEMS'
    throw failure
  }
  const ctx = {
    signal: options.signal,
    fetchImpl: options.fetchImpl,
    onProgress: options.onProgress ?? (() => {}),
    extractImpl: options.extractImpl ?? defaultExtract,
    pipImpl: options.pipImpl ?? null,
    item: 'base',
  }
  const note = (message, extra = {}) => ctx.onProgress?.({ phase: ctx.phase ?? 'install', item: ctx.item, message, ...extra })
  await mkdir(join(root, 'downloads'), { recursive: true })

  // Reserve the space before downloading: running out halfway is the failure
  // people report most, and it is knowable beforehand.
  const pending = []
  if (items.includes('base')) {
    const archive = join(root, 'downloads', manifest.runtime.file)
    if (!existsSync(archive)) pending.push(manifest.runtime.bytes)
    if (!options.skipPip) pending.push(140 * 1024 * 1024)
  }
  for (const component of manifest.components) {
    if (!items.includes(component.id)) continue
    for (const spec of component.files) {
      if (!existsSync(join(root, spec.path))) pending.push(spec.bytes)
    }
  }
  const status = await earsStatus({ root, manifest })
  const needed = pending.reduce((total, bytes) => total + bytes, 0)
  if (status.disk && needed > 0 && status.disk.freeBytes < needed * 1.1) {
    const failure = new Error(
      `not enough disk space: need about ${mb(needed)} MB, ${mb(status.disk.freeBytes)} MB free on ${root}`,
    )
    failure.code = 'NO_SPACE'
    failure.status = status
    throw failure
  }

  if (items.includes('base')) {
    ctx.item = 'base'
    ctx.phase = 'runtime'
    const python = earsPython(root)
    if (!existsSync(python)) {
      const archive = join(root, 'downloads', manifest.runtime.file)
      const spec = { ...manifest.runtime, urls: manifest.runtime.urls, bytes: manifest.runtime.bytes }
      if (!existsSync(archive) || (await fileSize(archive)) !== spec.bytes) {
        if (existsSync(archive)) await rm(archive, { force: true })
        await downloadArtifact(spec, archive, ctx)
      }
      note('extracting Python runtime')
      const staging = join(root, '.runtime-stage')
      await rm(staging, { recursive: true, force: true })
      await ctx.extractImpl(archive, staging, { ...ctx, phase: 'runtime-extract' })
      const extracted = await findChildWith(staging, async (candidate) =>
        existsSync(join(candidate, platform() === 'win32' ? 'python.exe' : 'python'))) ?? staging
      await rm(join(root, 'runtime'), { recursive: true, force: true })
      await rename(extracted, join(root, 'runtime'))
      await rm(staging, { recursive: true, force: true })
    } else {
      note('runtime already present, skipping')
    }

    ctx.phase = 'pip'
    if (options.pipImpl) {
      await options.pipImpl(python, ctx)
    } else if (!options.skipPip) {
      note(`installing ${PIP_SPECS.length} python packages`)
      await defaultPip(python, ctx)
    }
    if (!options.skipPip || options.pipImpl) {
      await writeFile(join(root, 'deps.ok'), `${new Date().toISOString()}\n`, 'utf8')
    }
  }

  for (const component of manifest.components) {
    if (!items.includes(component.id)) continue
    ctx.item = component.id
    ctx.phase = component.id
    for (const spec of component.files) await ensureFile(spec, root, ctx)
    note(`installed ${component.id}`)
  }

  const after = await earsStatus({ root, manifest })
  const record = {
    at: new Date().toISOString(),
    items,
    base: manifest.base.mb,
    components: manifest.components.map((component) => ({ id: component.id, mb: component.mb })),
  }
  await writeFile(join(root, 'install.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8').catch(() => {})
  return after
}

/**
 * Remove only what this module installed. The singing runtime, the VST3
 * runtime and every project file live elsewhere and are never touched.
 */
export async function removeEarsInstall(options = {}) {
  const root = earsRoot(options)
  const manifest = options.manifest ?? defaultManifest()
  const remove = options.items ?? EARS_ITEM_IDS
  await rm(join(root, 'downloads'), { recursive: true, force: true }).catch(() => {})
  for (const component of manifest.components) {
    if (!remove.includes(component.id)) continue
    const dirs = new Set(component.files.map((file) => join(root, dirname(file.path))))
    for (const dir of dirs) await rm(dir, { recursive: true, force: true })
  }
  if (manifest.components.every((component) => remove.includes(component.id)) || remove.includes('base')) {
    await rm(join(root, 'runtime'), { recursive: true, force: true })
    await rm(join(root, 'deps.ok'), { force: true })
    await rm(join(root, 'install.json'), { force: true })
  }
  return earsStatus({ root, manifest })
}

export const __earsInstallTest = {
  downloadUrl, downloadArtifact, ensureFile, defaultExtract, defaultPip, runProcess, probePython, sum, mb,
}
