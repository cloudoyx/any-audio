import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { encodeWav } from '../audio/wav.js'

let workingDirectoryService

/** The DSH working-directory service is the only reliable source of the session cwd. */
export function setWorkingDirectoryService(service) {
  workingDirectoryService = service
}

/**
 * Resolve the workspace folder for the current tool call. The working-directory
 * service (dsh-working-directory) knows the session cwd; older agent shapes are
 * kept as fallbacks for other hosts. Returns null when nothing can be resolved,
 * so callers can demand an absolute output path instead of silently writing into
 * the harness profile directory.
 */
export async function workspaceRootOf(exec) {
  const agent = exec?.agent
  if (workingDirectoryService && agent) {
    try {
      const cwd = await workingDirectoryService.ensure(agent, exec.signal)
      if (typeof cwd === 'string' && cwd.trim()) return resolve(cwd)
    } catch {
      // fall through to the legacy shapes
    }
  }
  const candidates = [
    agent?.session?.header?.cwd,
    agent?.workspaceRoot,
    agent?.session?.workspaceRoot,
    agent?.session?.workspace?.path,
    agent?.workspace?.path,
    process.env.DSH_WORKSPACE,
    process.env.DSH_WORKSPACE_ROOT,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return resolve(candidate)
  }
  return null
}

export function outputDir(workspaceRoot) {
  return join(workspaceRoot, '.anyaudio', 'out')
}

/** Resolve a tool "output" argument to an absolute path inside the workspace by default. */
export function resolveOutput(workspaceRoot, output, defaultName) {
  if (typeof output === 'string' && output.trim()) {
    const candidate = isAbsolute(output) ? output : resolve(workspaceRoot, output)
    return candidate
  }
  return join(outputDir(workspaceRoot), defaultName)
}

/**
 * Where a generated file is written before it belongs to anything.
 *
 * Always inside the workspace's `.anyaudio/`, so a task can never leave audio in
 * a place the project does not know about. The generating tools attach this file
 * to a project and only then copy it out to wherever the person asked for it
 * (improvement plan 01, I-10).
 */
export function stageDir(workspaceRoot) {
  return join(workspaceRoot, '.anyaudio', 'out')
}

export function stagePath(workspaceRoot, defaultName) {
  return join(stageDir(workspaceRoot), defaultName)
}

/**
 * Scratch space for a file whose only purpose is to be copied somewhere else.
 *
 * Deliberately not `out/`: that directory is where a person looks for what a
 * tool produced, and a stem exists for exactly as long as it takes to land in
 * `materials/` (improvement plan 03, I-39). Keeping the two apart is the
 * difference between "this project is 586 MB" and "this project is 47 MB and
 * the other 539 MB was the same audio written twice".
 */
export function scratchDir(workspaceRoot) {
  return join(workspaceRoot, '.anyaudio', 'tmp')
}

export function scratchPath(workspaceRoot, defaultName) {
  return join(scratchDir(workspaceRoot), defaultName)
}

/**
 * Where the delivered copy goes. `requested` wins when the caller named a path;
 * otherwise the configured output directory; otherwise the staging file itself is
 * the only copy and nothing else is written.
 */
export function deliveryPath({ workspaceRoot, outputDir: configuredDir, requested, stagedPath }) {
  if (typeof requested === 'string' && requested.trim()) {
    return isAbsolute(requested) ? requested : resolve(workspaceRoot, requested)
  }
  const base = configuredDir && String(configuredDir).trim()
    ? (isAbsolute(String(configuredDir).trim()) ? String(configuredDir).trim() : resolve(workspaceRoot, String(configuredDir).trim()))
    : null
  if (!base) return null
  return join(base, basename(stagedPath))
}

/** Copy `from` to `to` unless they are the same file. Returns the delivered path. */
export async function deliverCopy(from, to) {
  if (!to) return null
  if (resolve(from) === resolve(to)) return to
  await mkdir(dirname(to), { recursive: true })
  await copyFile(from, to)
  return to
}

/**
 * A generating tool without a project is the failure this whole change exists to
 * stop: the audio would be delivered as a loose file nobody can adjust. The
 * message has to name the next step, because the Agent reads it and acts.
 */
export function requireProjectId(args, toolName) {
  const projectId = typeof args?.projectId === 'string' ? args.projectId.trim() : ''
  if (projectId) return projectId
  throw new Error(
    `${toolName} writes into a clip bay project: pass "projectId". `
    + 'Run anyaudio_project mode:"create" first when this task has no project yet, '
    + 'then pass the id it returns — the result has to be something the person can open and adjust.',
  )
}

export function relativeToWorkspace(workspaceRoot, path) {
  if (!workspaceRoot) return path
  const rel = relative(workspaceRoot, path)
  return rel && !rel.startsWith('..') ? rel.replace(/\\/g, '/') : path
}

/**
 * Resolve a tool "output" argument. An explicit value always wins; otherwise a
 * configured output directory is used, falling back to <workspace>/.anyaudio/out.
 * Without a workspace root only an absolute path is accepted: writing into the
 * harness profile directory would leave files nowhere near the user's project.
 */
export function resolveOutputPath({ workspaceRoot, outputDir: configuredDir, requested, defaultName }) {
  if (typeof requested === 'string' && requested.trim()) {
    if (isAbsolute(requested)) return requested
    if (!workspaceRoot) {
      throw new Error(`cannot resolve relative output "${requested}" without a workspace folder; pass an absolute path`)
    }
    return resolve(workspaceRoot, requested)
  }
  if (!workspaceRoot) {
    throw new Error(`cannot determine this session's workspace folder; pass "output" as an absolute path (for example <project>/.anyaudio/out/${defaultName})`)
  }
  const base = configuredDir && String(configuredDir).trim()
    ? (isAbsolute(String(configuredDir).trim()) ? String(configuredDir).trim() : resolve(workspaceRoot, String(configuredDir).trim()))
    : outputDir(workspaceRoot)
  return join(base, defaultName)
}

export async function writeWavFile(path, channels, sampleRate, bitDepth = 16) {
  await mkdir(dirname(path), { recursive: true })
  const buffer = encodeWav({ sampleRate, channels, bitDepth })
  await writeFile(path, buffer)
  const info = await stat(path)
  return { path, bytes: info.size }
}

export async function readJsonParam(value, what, { workspaceRoot } = {}) {
  if (value && typeof value === 'object') return value
  if (typeof value === 'string') {
    if (value.trim().startsWith('{') || value.trim().startsWith('[')) {
      try {
        return JSON.parse(value)
      } catch (error) {
        throw new Error(`${what} is not parseable JSON: ${error.message}`)
      }
    }
    // A relative path belongs to the user's project, not to the host process cwd.
    const file = isAbsolute(value) ? value : resolve(workspaceRoot ?? process.cwd(), value)
    let text
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      throw new Error(`${what} must be a JSON object or a readable .json file; could not read ${file}: ${error.message}`)
    }
    try {
      return JSON.parse(text)
    } catch (error) {
      throw new Error(`${what} file ${file} is not parseable JSON: ${error.message}`)
    }
  }
  throw new Error(`${what} is required`)
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return 'unknown size'
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${bytes} B`
}

export function seconds(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

let ffmpegCache

function probeBinary(command) {
  try {
    const result = spawnSync(command, ['-hide_banner', '-version'], { encoding: 'utf8', timeout: 15000, windowsHide: true })
    if (result.status === 0) {
      const version = String(result.stdout ?? '').split('\n')[0]?.trim() ?? 'ffmpeg'
      return { command, version }
    }
  } catch {
    // ignore and try the next candidate
  }
  return null
}

/** Some Python environments ship an ffmpeg through imageio-ffmpeg; reuse it. */
function probePythonFfmpeg() {
  for (const python of ['python', 'python3', 'py']) {
    try {
      const result = spawnSync(python, ['-c', 'import imageio_ffmpeg;print(imageio_ffmpeg.get_ffmpeg_exe())'], { encoding: 'utf8', timeout: 15000, windowsHide: true })
      if (result.status !== 0) continue
      const candidate = String(result.stdout ?? '').trim().split('\n')[0]
      if (candidate && existsSync(candidate)) {
        const probe = probeBinary(candidate)
        if (probe) return probe
      }
    } catch {
      // try the next interpreter
    }
  }
  return null
}

export function findFfmpeg() {
  if (ffmpegCache !== undefined) return ffmpegCache
  const candidates = [process.env.ANYAUDIO_FFMPEG, process.env.FFMPEG_PATH, 'ffmpeg'].filter(Boolean)
  for (const command of candidates) {
    const probe = probeBinary(command)
    if (probe) {
      ffmpegCache = probe
      return ffmpegCache
    }
  }
  ffmpegCache = probePythonFfmpeg()
  return ffmpegCache
}

function abortError() {
  const error = new Error('the media process was cancelled')
  error.name = 'AbortError'
  return error
}

/** Kill the whole process tree: on Windows a killed parent leaves children running. */
function killTree(child) {
  if (!child?.pid) return
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true })
      return
    } catch {
      // fall through to the plain kill below
    }
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // the process already exited
  }
}

export function runFfmpeg(command, args, { timeoutMs = 600000, signal } = {}) {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const child = spawn(command, args, { windowsHide: true })
    let stderr = ''
    let stdout = ''
    let settled = false
    const settle = (run) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      run()
    }
    const onAbort = () => {
      // Cancelling must reach the process itself, not just stop waiting: an
      // orphaned encoder keeps burning CPU and keeps writing the output file.
      killTree(child)
      settle(() => reject(abortError()))
    }
    const timer = setTimeout(() => {
      killTree(child)
      settle(() => reject(new Error(`ffmpeg timed out after ${Math.round(timeoutMs / 1000)}s`)))
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      settle(() => reject(error))
    })
    child.on('close', (code) => {
      if (code === 0) settle(() => resolvePromise({ stdout, stderr }))
      else settle(() => reject(new Error(`ffmpeg exited with code ${code}: ${stderr.trim().split('\n').slice(-3).join(' ')}`)))
    })
  })
}

export function nowStamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
}

export const textBlocks = (text) => [{ type: 'text', text }]

export const textRenderer = (summarize) => (args, value) => textBlocks(summarize(args, value))

export function jsonSafe(value) {
  if (Array.isArray(value)) return value.map(jsonSafe)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined || typeof item === 'function') continue
      out[key] = jsonSafe(item)
    }
    return out
  }
  if (typeof value === 'number') return Number.isFinite(value) ? (value === 0 ? 0 : value) : -120
  if (typeof value === 'bigint') return value.toString()
  return value
}

export function finalizeTool(definition) {
  const execute = definition.execute
  return {
    ...definition,
    execute: async (args, exec) => jsonSafe(await execute(args, exec)),
  }
}
