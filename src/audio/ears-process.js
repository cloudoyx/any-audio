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
// The Chinese engine runs in its own interpreter; this file is only the adapter
// it is handed, so the path never has to be guessed inside Python.
const ZH_WORKER = resolve(here, '..', '..', 'engine', 'ears_funasr.py')

export const EARS_TASKS = ['separate', 'transcribe', 'score', 'music', 'perform', 'coord']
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
    zhPython: options.zhPython ?? paths.zhPython,
    zhWorker: options.zhWorker ?? ZH_WORKER,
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
  const allTasks = (options.allTasks ?? options.tasks ?? EARS_TASKS).filter((task) => EARS_TASKS.includes(task))
  const requestedRun = options.runTasks ?? options.effectiveTasks
  const runList = Array.isArray(requestedRun)
    ? allTasks.filter((task) => requestedRun.includes(task))
    : [...allTasks]
  const tasks = runList
  if (!allTasks.length || (!tasks.length && !Object.keys(options.reuse ?? {}).length)) throw new EarsError('no task selected', { code: 'BAD_TASKS' })
  const input = String(options.input ?? '').trim()
  const coordOnly = allTasks.length === 1 && allTasks[0] === 'coord'
  const listedSource = coordOnly && !input && Array.isArray(options.sources) && options.sources.length >= 2
    ? String(options.sources[0]?.path ?? '').trim()
    : ''
  if (!input && !listedSource) {
    throw new EarsError(
      coordOnly
        ? 'coord needs two or more audio sources when no input is given; alternatively give input and request separate with coord to reuse that job\'s stems'
        : 'input audio is required',
      { code: 'INPUT_REQUIRED' },
    )
  }
  const selectedInput = input || listedSource
  const source = isAbsolute(selectedInput) ? selectedInput : resolve(options.workspaceRoot ?? process.cwd(), selectedInput)
  if (!existsSync(source)) {
    throw new EarsError(`input audio not found: ${source}`, { code: 'INPUT_NOT_FOUND' })
  }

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
  if (options.assertOutDir !== false && options.workspaceRoot) {
    const { assertWorkspaceWritePath } = await import('./ears-store.js')
    assertWorkspaceWritePath(options.workspaceRoot, outDir, 'outDir')
  }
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
    whisperLegacy: config.paths.whisperLegacy,
    funasr: config.paths.funasr,
    zhPython: config.zhPython,
    zhWorker: config.zhWorker,
    game: options.game ?? config.paths.game,
    music: options.musicDir ?? config.paths.music,
  }
  // Dictation is one entry with one engine per language, so what is missing
  // depends on the language asked for. The compatibility model counts here: the
  // worker may still read a track with it, and it says so in its answer.
  const englishReady = Boolean(effective.whisper && existsSync(effective.whisper))
  const legacyReady = Boolean(effective.whisperLegacy && existsSync(effective.whisperLegacy))
  const chineseReady = Boolean(
    effective.zhPython && existsSync(effective.zhPython)
    && config.paths.zhDeps && existsSync(config.paths.zhDeps)
    && effective.zhWorker && existsSync(effective.zhWorker)
    && ['asr', 'vad', 'punc'].every((key) => effective.funasr?.[key] && existsSync(effective.funasr[key])),
  )
  const language = String(options.language ?? 'auto')
  const chineseNeed = {
    what: 'the Chinese transcription environment (FunASR models plus the ears\' own Chinese Python)',
    component: 'transcribe-zh',
  }
  const englishNeed = { what: 'the English transcription model', component: 'transcribe' }
  const needs = {
    separate: Boolean(effective.uvr && existsSync(effective.uvr))
      ? null
      : { what: 'the separation model', component: 'separate' },
    // A compatibility model may still read the track (the worker says so in its
    // answer), so it counts as "can start" here and never as accepted.
    transcribe: language === 'zh'
      ? (chineseReady || legacyReady ? null : chineseNeed)
      : language === 'en'
        ? (englishReady || legacyReady ? null : englishNeed)
        : (englishReady || chineseReady || legacyReady
          ? null
          : { what: 'a transcription model', component: 'transcribe' }),
    score: Boolean(effective.game && existsSync(effective.game))
      ? null
      : { what: 'the score model', component: 'score' },
    // Beats and bars need both Beat This! graphs; the harmony stage itself needs no model.
    music: effective.music && ['logmel.onnx', 'beat_this_final0.onnx']
      .every((file) => existsSync(join(effective.music, file)))
      ? null
      : { what: 'the beat model (Beat This!)', component: 'music' },
  }
  const musicWithoutBeat = tasks.includes('music') && needs.music !== null
  const partial = Array.isArray(requestedRun) || (options.tasks !== undefined && options.continuePartial === true)
  const missingTasks = tasks.filter((task) => task !== 'music' && needs[task])
  const skippedTasks = partial
    ? missingTasks.map((task) => ({ task, component: needs[task].component, what: needs[task].what }))
    : []
  if (partial && skippedTasks.length) {
    // Explicit tasks are independent: skip only the stages whose own model is
    // absent and keep the rest. Music is not in this list: its beat model is
    // optional, so a missing beat model degrades music to harmony instead of
    // skipping it or blocking the other requested tasks.
    const missing = new Set(skippedTasks.map((entry) => entry.task))
    const runnableTasks = tasks.filter((task) => !missing.has(task))
    if (!runnableTasks.length) {
      const first = skippedTasks[0]
      throw new EarsError(
        `${first.what} is not installed: open Settings → AnyAudio → Ears and install "${first.component}".`,
        {
          code: 'MISSING_COMPONENT', component: first.component, skippedTasks,
          hint: `Settings → AnyAudio → Ears → install ${first.component}`,
        },
      )
    }
    tasks.splice(0, tasks.length, ...runnableTasks)
  } else {
    for (const task of tasks) {
      if (partial) break
      if (task === 'music') continue
      const need = needs[task]
      if (!need) continue
      throw new EarsError(
        `${need.what} is not installed: open Settings → AnyAudio → Ears and install "${need.component}".`,
        {
          code: 'MISSING_COMPONENT', component: need.component,
          hint: `Settings → AnyAudio → Ears → install ${need.component}`,
        },
      )
    }
  }
  if (musicWithoutBeat) {
    // The beat model is optional: without it, music still returns the measured
    // key and fixed-window chord candidates, and only beat/bar fields are absent.
    options.onProgress?.({
      phase: 'music-fallback', tasks, outDir,
      message: 'beat model missing; returning harmony without tempo, beats, meter or bars',
    })
  }

  const requestPath = join(outDir, 'job.json')
  const resultPath = join(outDir, 'result.json')
  const job = {
    input: source,
    outDir,
    // Only tasks not already satisfied by verified upstream folders run here;
    // the worker also reads vocalPath/vocalFrom to adopt a verified stem without
    // running separation again.
    tasks,
    allTasks,
    continuePartial: partial,
    language: options.language ?? 'auto',
    lyrics: options.lyrics ?? '',
    triple: Boolean(options.triple),
    pitch: options.pitch !== false,
    threads: Number(options.threads ?? 4),
    ffmpeg,
    uvr: effective.uvr,
    whisper: effective.whisper,
    // The compatibility model and the Chinese pair travel separately, so the
    // worker can pick one engine per language and say which one it used.
    whisperLegacy: effective.whisperLegacy,
    funasr: effective.funasr,
    zhPython: effective.zhPython,
    funasrWorker: effective.zhWorker,
    cacheDir: config.paths.cache,
    game: effective.game,
    music: effective.music,
    musicFallback: musicWithoutBeat,
    beat_model_available: needs.music === null,
    score: options.scorePath ?? null,
    scoreTracks: options.scoreTracks ?? null,
    sources: options.sources ?? null,
    lead: Number.isInteger(options.lead) ? options.lead : 0,
    reuse: options.reuse && typeof options.reuse === 'object' ? options.reuse : null,
    backingPath: options.backingPath ?? null,
    vocalPath: options.vocalPath ?? null,
    useFolderSeparation: options.useFolderSeparation !== false,
    forceSeparate: Boolean(options.forceSeparate),
    skippedTasks,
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
    await writeFile(join(outDir, 'worker-failure.log'), detail.slice(-20000) || 'no worker output', 'utf8').catch(() => {})
    await rm(scratch, { recursive: true, force: true }).catch(() => {})
    const failure = new EarsError(`the ears worker produced no result${detail ? `: ${detail.trim().slice(-600)}` : ''}`,
      { code: 'NO_RESULT' })
    throw failure
  }
  await rm(scratch, { recursive: true, force: true }).catch(() => {})
  if (partial && result.skipped?.length && (result.ok || (musicWithoutBeat && result.code === 'MISSING_COMPONENT' && result.component === 'music' && result.partial?.music))) {
    // The worker may finish music as harmony-only and still find a missing
    // dependency later, or an older worker may stop at a missing runner while
    // keeping the finished products in `partial`. Merge what it completed
    // instead of hiding usable work behind a failure.
    const products = { ...(result.products ?? {}), ...(result.partial?.products ?? {}) }
    const merged = { ...result, ...(result.partial ?? {}), products, ok: true }
    if (musicWithoutBeat && merged.music) merged.music = { ...merged.music, beatModelAvailable: false, harmonyDegraded: true }
    const mergedSkipped = [...skippedTasks, ...result.skipped
      .filter((late) => !skippedTasks.some((seen) => seen.task === late.task))
      .map((entry) => (musicWithoutBeat && entry.task === 'music'
        ? { ...entry, component: 'music', what: 'the beat model (Beat This!)', degraded: true }
        : entry))]
    return resultOut(mergeReusedIntoResult(merged, options.reusedProducts), mergedSkipped, outDir, requestPath, started)
  }
  if (musicWithoutBeat && result.ok) {
    // The worker only degrades music when its beat component is absent; any
    // other requested task keeps its own answer. Report the optional gap beside
    // it rather than turning a usable harmony answer into a failed job.
    const musicGap = { task: 'music', component: 'music', what: 'the beat model (Beat This!)', missing: true, degraded: true }
    return resultOut(mergeReusedIntoResult({
      ...result,
      ...(result.music ? { music: { ...result.music, beatModelAvailable: false, harmonyDegraded: true } } : {}),
    }, options.reusedProducts), [...skippedTasks, ...(skippedTasks.some((entry) => entry.task === 'music') ? [] : [musicGap])], outDir, requestPath, started)
  }
  if (!result.ok) {
    const hint = result.component
      ? ` Install it in Settings → AnyAudio → Ears → ${result.component}.`
      : ''
    const failure = new EarsError(`${result.error ?? 'the ears worker failed'}${hint}`, {
      code: result.code ?? 'TASK_FAILED',
      component: result.component,
      hint: result.component ? `Settings → AnyAudio → Ears → install ${result.component}` : undefined,
    })
    throw failure
  }
  return resultOut(mergeReusedIntoResult(result, options.reusedProducts), skippedTasks, outDir, requestPath, started)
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

function mergeReusedIntoResult(result, reusedProducts) {
  if (!reusedProducts || typeof reusedProducts !== 'object') return result
  const products = { ...reusedProducts }
  for (const key of Object.keys(products)) {
    if (key.startsWith('__') || products[key] === undefined) delete products[key]
  }
  return {
    ...result,
    products: { ...products, ...(result.products ?? {}) },
    reuse: { ...(reusedProducts.__reuse ?? {}), ...(result.reuse ?? {}) },
    ...(!result.transcribe && reusedProducts.__transcribeInfo?.transcribe ? { transcribe: reusedProducts.__transcribeInfo.transcribe } : {}),
    ...(result.language || reusedProducts.__transcribeInfo?.language ? { language: result.language || reusedProducts.__transcribeInfo?.language } : {}),
    ...(result.wordCount !== undefined || reusedProducts.__transcribeInfo?.words ? { wordCount: result.wordCount ?? reusedProducts.__transcribeInfo?.words?.length } : {}),
  }
}

export const __earsProcessTest = { readWorkerOutput, resultOut }

function resultOut(result, skipped, outDir, requestPath, started) {
  return {
    ...result,
    ok: true,
    ...(skipped.length ? { skippedTasks: skipped } : {}),
    outDir,
    requestPath,
    seconds: result.seconds ?? Math.round((Date.now() - started) / 1000),
  }
}
