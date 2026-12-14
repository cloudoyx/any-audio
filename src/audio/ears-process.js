/**
 * Node side of the ears worker.
 *
 * One job = one Python process. The job is written as JSON, the worker writes
 * `result.json`, and this module reads it back. That is deliberately file-based
 * instead of a pipe protocol: the host sandbox can refuse captured stdio, and a
 * dead pipe would look like a failed analysis rather than a failed transport.
 *
 * The process is one-shot on purpose. Separating vocals, transcribing and
 * scoring a song is one pass over the same audio; the models are large, and a
 * long-lived daemon would keep ~600 MB resident while the person is doing
 * something else. A retry of one task simply runs the worker again with that
 * task and reads the same output directory.
 */
import { spawn } from 'node:child_process'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { earsPaths, earsPython, earsRoot } from './ears-install.js'

const here = dirname(fileURLToPath(import.meta.url))
const DEFAULT_WORKER = resolve(here, '..', '..', 'engine', 'ears_worker.py')

export const EARS_TASKS = ['separate', 'transcribe', 'score']
const DEFAULT_TIMEOUT_MS = 45 * 60 * 1000
// Formats the analysis can read without a converter. Everything else goes
// through ffmpeg, which the ears environment deliberately does NOT install: the
// plugin reuses the ffmpeg already on the machine.
const NATIVE_FORMATS = new Set(['.wav', '.flac'])

function canRun(command) {
  if (!command) return false
  if (looksLikePath(command)) return existsSync(command)
  // No pipes on purpose: a captured stdio can be refused by the host sandbox,
  // and this is only a yes/no question.
  try {
    const result = spawnSync(command, ['-version'], { windowsHide: true, stdio: 'ignore' })
    return result.status === 0
  } catch {
    return false
  }
}

export class EarsError extends Error {
  constructor(message, { code = 'EARS_ERROR', component, hint } = {}) {
    super(message)
    this.name = 'EarsError'
    this.code = code
    this.component = component
    this.hint = hint
  }
}

export function resolveEarsConfig(options = {}) {
  const root = earsRoot(options)
  const paths = earsPaths(root, options.manifest)
  const injected = Boolean(options.command || options.args)
  const worker = options.worker ?? (process.env.ANYAUDIO_EARS_WORKER || DEFAULT_WORKER)
  return {
    root,
    worker,
    injected,
    python: options.python ?? earsPython(root),
    command: options.command ?? options.python ?? earsPython(root),
    args: options.args ?? ['-X', 'utf8', '-B', worker],
    paths,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  }
}

function looksLikePath(value) {
  return isAbsolute(value) || value.includes('/') || value.includes('\\')
}

function readWorkerOutput(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Run one worker process and return its `result.json`.
 *
 * Timeouts are generous: a four-minute song takes a few minutes on a CPU with
 * separation, transcription and GAME back to back, and killing that halfway
 * would throw away every finished stage.
 */
export async function runEarsJob(options = {}) {
  const config = resolveEarsConfig(options)
  const input = String(options.input ?? '').trim()
  if (!input) throw new EarsError('input audio is required', { code: 'INPUT_REQUIRED' })
  const source = isAbsolute(input) ? input : resolve(options.workspaceRoot ?? process.cwd(), input)
  if (!existsSync(source)) {
    throw new EarsError(`input audio not found: ${source}`, { code: 'INPUT_NOT_FOUND' })
  }
  const tasks = (options.tasks ?? EARS_TASKS).filter((task) => EARS_TASKS.includes(task))
  if (tasks.length === 0) throw new EarsError('no task selected', { code: 'BAD_TASKS' })

  // A compressed input needs a converter, and the ears environment does not
  // install one — so say that here, in words, instead of failing deep inside the
  // worker with a Python traceback about a missing executable.
  const ffmpeg = options.ffmpeg ?? process.env.ANYAUDIO_FFMPEG ?? 'ffmpeg'
  if (!NATIVE_FORMATS.has(extname(source).toLowerCase()) && !canRun(ffmpeg)) {
    throw new EarsError(
      `this input (${extname(source) || 'unknown format'}) needs ffmpeg, which was not found. ` +
      'Install ffmpeg (or point ANYAUDIO_FFMPEG at it), or convert the file to WAV first.',
      { code: 'FFMPEG_MISSING', hint: 'install ffmpeg, or convert the audio to WAV' },
    )
  }

  const outDir = options.outDir
    ? (isAbsolute(options.outDir) ? options.outDir : resolve(options.workspaceRoot ?? process.cwd(), options.outDir))
    : join(options.workspaceRoot ?? process.cwd(), '.anyaudio', 'ears', `${basename(source).replace(/\.[^.]+$/, '')}-${Date.now()}`)
  await mkdir(outDir, { recursive: true })

  if (!config.injected) {
    if (looksLikePath(config.command) && !existsSync(config.command)) {
      throw new EarsError(
        `ears runtime not found: ${config.command}\nInstall it in Settings → AnyAudio → Ears (耳朵), then run again.`,
        { code: 'ENV_MISSING', component: 'base', hint: 'Settings → AnyAudio → Ears → install' },
      )
    }
    if (!existsSync(config.worker)) {
      throw new EarsError(`ears worker script not found: ${config.worker}`, { code: 'WORKER_MISSING' })
    }
  }

  // Each task names the one artefact it cannot run without, so a missing piece
  // is reported as "install this item" instead of "something went wrong".
  const effective = {
    uvr: options.uvr ?? config.paths.uvr,
    whisper: options.whisper ?? config.paths.whisper,
    game: options.game ?? config.paths.game,
  }
  const needs = {
    separate: { path: effective.uvr, what: 'the separation model' },
    transcribe: { path: effective.whisper, what: 'the transcription model' },
    score: { path: effective.game, what: 'the score model' },
  }
  for (const task of tasks) {
    const need = needs[task]
    if (!need.path || !existsSync(need.path)) {
      throw new EarsError(
        `${need.what} is not installed: open Settings → AnyAudio → Ears and install "${task}".`,
        { code: 'MISSING_COMPONENT', component: task, hint: `Settings → AnyAudio → Ears → install ${task}` },
      )
    }
  }

  const requestPath = join(outDir, 'job.json')
  const resultPath = join(outDir, 'result.json')
  const job = {
    input: source,
    outDir,
    tasks,
    language: options.language ?? 'auto',
    lyrics: options.lyrics ?? '',
    triple: Boolean(options.triple),
    pitch: options.pitch !== false,
    threads: Number(options.threads ?? 4),
    ffmpeg,
    uvr: effective.uvr,
    whisper: effective.whisper,
    game: effective.game,
    resultPath,
  }
  await writeFile(requestPath, `${JSON.stringify(job, null, 2)}\n`, 'utf8')
  await rm(resultPath, { force: true })

  options.onProgress?.({ phase: 'start', tasks, outDir, message: `running ${tasks.join(', ')}` })
  const started = Date.now()
  const scratch = await mkdtemp(join(tmpdir(), 'anyaudio-ears-run-'))
  const outPath = join(scratch, 'stdout')
  const errPath = join(scratch, 'stderr')
  const out = await open(outPath, 'w')
  const err = await open(errPath, 'w')
  try {
    await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(config.command, [...config.args, '--request', requestPath], {
        windowsHide: true,
        stdio: ['ignore', out.fd, err.fd],
      })
      const timer = setTimeout(() => {
        child.kill()
        rejectPromise(new EarsError(`ears job timed out after ${Math.round(config.timeoutMs / 60000)} minutes`, { code: 'TIMEOUT' }))
      }, config.timeoutMs)
      const onAbort = () => child.kill()
      options.signal?.addEventListener?.('abort', onAbort, { once: true })
      const cleanup = () => {
        clearTimeout(timer)
        options.signal?.removeEventListener?.('abort', onAbort)
      }
      child.on('error', (error) => {
        cleanup()
        rejectPromise(new EarsError(`could not start the ears worker: ${error.message}`, { code: 'SPAWN_FAILED' }))
      })
      child.on('close', (code) => {
        cleanup()
        resolvePromise(code)
      })
    })
  } finally {
    await out.close().catch(() => {})
    await err.close().catch(() => {})
  }

  const result = readWorkerOutput(resultPath)
  if (!result) {
    let detail = ''
    try { detail = readFileSync(errPath, 'utf8') } catch {}
    try { detail += readFileSync(outPath, 'utf8') } catch {}
    await rm(scratch, { recursive: true, force: true }).catch(() => {})
    throw new EarsError(`the ears worker produced no result${detail ? `: ${detail.trim().slice(-600)}` : ''}`,
      { code: 'NO_RESULT' })
  }
  await rm(scratch, { recursive: true, force: true }).catch(() => {})
  if (!result.ok) {
    const hint = result.component
      ? ` Install it in Settings → AnyAudio → Ears → ${result.component}.`
      : ''
    throw new EarsError(`${result.error ?? 'the ears worker failed'}${hint}`, {
      code: result.code ?? 'TASK_FAILED',
      component: result.component,
      hint: result.component ? `Settings → AnyAudio → Ears → install ${result.component}` : undefined,
    })
  }
  return { ...result, outDir, requestPath, seconds: result.seconds ?? Math.round((Date.now() - started) / 1000) }
}

/** Import self-check for the installer's last step and for diagnostics. */
export async function checkEarsPython(options = {}) {
  const config = resolveEarsConfig(options)
  // "Not installed" is a state, not a crash: say which item to install instead
  // of handing the person a spawn ENOENT.
  if (!config.injected && looksLikePath(config.command) && !existsSync(config.command)) {
    throw new EarsError(
      'the ears runtime is not installed: install the base environment in Settings → AnyAudio → Ears',
      { code: 'ENV_MISSING', component: 'base', hint: 'Settings → AnyAudio → Ears → install base' },
    )
  }
  const scratch = await mkdtemp(join(tmpdir(), 'anyaudio-ears-check-'))
  const outPath = join(scratch, 'stdout')
  const out = await open(outPath, 'w')
  try {
    const code = await new Promise((ok, bad) => {
      const child = spawn(config.command, [...config.args, '--check'], { windowsHide: true, stdio: ['ignore', out.fd, 'ignore'] })
      child.on('error', bad)
      child.on('close', ok)
    })
    const text = readFileSync(outPath, 'utf8').trim()
    if (code !== 0 || !text) return { ok: false, error: 'the ears Python environment is not importable' }
    return JSON.parse(text)
  } finally {
    await out.close().catch(() => {})
    await rm(scratch, { recursive: true, force: true }).catch(() => {})
  }
}

export const __earsProcessTest = { readWorkerOutput }
