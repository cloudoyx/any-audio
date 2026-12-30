/**
 * Clip bay HTTP surface (plan M2).
 *
 * Everything here hangs off the existing `/api/dsh-any-audio` prefix:
 *
 *   GET  /clipbay/projects?root=            list the workspace's projects
 *   GET  /clipbay/project?root=&id=         project.json + materials/index.json
 *   POST /clipbay/project?root=&id=         save a project
 *   GET  /clipbay/media?root=&project=&id=  material audio, Range supported
 *   GET  /clipbay/video?root=&project=      project video, Range supported
 *   GET  /clipbay/peaks?root=&project=&id=  waveform peaks
 *   POST /clipbay/render?root=&project=     start an export job
 *   GET  /clipbay/render?root=&project=&job= job status
 *   POST /clipbay/render/cancel             cancel a running export
 *   POST /clipbay/midi?root=&project=       write one MIDI per instrument track
 *   POST /clipbay/rpp?root=&project=        write a REAPER project file
 *   GET  /clipbay/worklet                   the reverb AudioWorklet bundle
 *
 * The media routes must skip the custom client header: `<audio>` / `<video>`
 * cannot send one. Their only protection is the same `sec-fetch-site`
 * rejection the settings bridge already applies (spec §12.5 ③).
 *
 * `root` is not trusted: it must be one of the workspaces DSH has registered,
 * which is what keeps a crafted request from reading any folder on the disk.
 */
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { declaredGrid, estimateGrid } from '../project/score-grid.js'
import { gridFromAnalysis } from '../project/music-grid.js'
import { basename, join, resolve } from 'node:path'
import { ProjectPathError, MATERIALS_DIR, projectDir, projectFile, resolveInside } from '../project/paths.js'
import { MaterialError, deleteMaterial, findMaterial, materialPath, updateMaterial } from '../project/materials.js'
import { ProjectSchemaError, nowIso } from '../project/schema.js'
import {
  ScoreError, allPhraseRegions, deleteRollDraft, normalizeScore, planRegions, prepareImportedScore,
  readRollDrafts, resolveMaterialScore, writeRollDraft, writeScoreFile,
} from '../project/score.js'
import {
  composeMaterial, encodeMaterial, readMaterialAudio, removePreviewWav, renderRegions, writePreviewWav,
} from '../project/score-render.js'
import { importGeneratedMaterial } from '../project/import.js'
import { previewSvc, applySvc, previewFor, discardSvc } from '../project/svc.js'
import { earsStatus } from '../audio/ears-install.js'
import { loadEarsScore } from '../audio/ears-score-ref.js'
import { runCheckup } from '../audio/ears-checkup.js'
import { summarizeCheckup, earsToolDefinition } from '../tools/ears.js'
import { isToolEnabled, readToolSwitches } from '../tools/switches.js'
import { exportProject } from '../project/render.js'
import { exportProjectMidi } from '../audio/midi-export.js'
import { exportProjectRpp } from '../project/rpp-export.js'
import { deleteDraft, listProjects, projectExists, readDraft, readMaterialIndex, readProject, saveProject, writeDraft } from '../project/store.js'
import { findFfmpeg, outputDir } from '../tools/shared.js'
import { describeError, json, readJsonBody, serveFile } from './http.js'

const svcProgress = new Map()

/** Host service keys for the workspace registry, newest first (matches mnemon / agent-teams). */
const WORKSPACE_SERVICE_KEYS = ['workspaceRegistry', 'workspace']

const CONTENT_TYPES = new Map([
  ['.wav', 'audio/wav'],
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.mov', 'video/quicktime'],
  ['.mkv', 'video/x-matroska'],
  ['.webm', 'video/webm'],
  ['.avi', 'video/x-msvideo'],
])

function contentTypeOf(path) {
  const match = /\.[^./\\]+$/.exec(path)
  return (match && CONTENT_TYPES.get(match[0].toLowerCase())) || 'application/octet-stream'
}

function workspaceEntryPath(service, entry) {
  if (typeof entry?.path === 'string' && entry.path.trim()) return entry.path.trim()
  const environmentId = entry?.defaultEnvironmentId
  const environments = service?.environments
  if (!environmentId || typeof environments?.mainDirectory !== 'function') return null
  try {
    const directory = environments.mainDirectory(environmentId)
    return typeof directory === 'string' && directory.trim() ? directory.trim() : null
  } catch {
    return null
  }
}

function comparableWorkspacePath(path) {
  const resolved = resolve(path)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** Every workspace DSH has registered, as absolute paths. */
export function registeredWorkspaceRoots(ctx) {
  for (const key of WORKSPACE_SERVICE_KEYS) {
    let service
    try {
      service = typeof ctx?.get === 'function' ? ctx.get(key) : undefined
    } catch {
      service = undefined
    }
    if (!service || typeof service.list !== 'function') continue
    try {
      const list = service.list()
      if (!Array.isArray(list)) continue
      const roots = []
      const seen = new Set()
      for (const entry of list) {
        const path = workspaceEntryPath(service, entry)
        if (!path) continue
        const root = resolve(path)
        const key = comparableWorkspacePath(root)
        if (seen.has(key)) continue
        seen.add(key)
        roots.push(root)
      }
      return roots
    } catch {
      // a broken registry must not turn every clip bay request into a 500
    }
  }
  return []
}

class RouteError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function workspaceRootOf(ctx, url) {
  const raw = String(url.searchParams.get('root') ?? '').trim()
  if (!raw) throw new RouteError(400, 'root is required')
  const wanted = resolve(raw)
  const allowed = registeredWorkspaceRoots(ctx)
  if (allowed.length === 0) {
    throw new RouteError(403, 'no DSH workspace is registered, so no project folder can be served')
  }
  const wantedKey = comparableWorkspacePath(wanted)
  if (!allowed.some((root) => comparableWorkspacePath(root) === wantedKey)) {
    throw new RouteError(403, `root is not a registered workspace: ${raw}`)
  }
  return wanted
}

function projectIdOf(url, param = 'id') {
  const raw = String(url.searchParams.get(param) ?? '').trim()
  if (!raw) throw new RouteError(400, `project id is required (${param}=)`)
  return raw
}

async function requireProject(workspaceRoot, projectId) {
  if (!(await projectExists(workspaceRoot, projectId))) {
    throw new RouteError(404, `no such project: ${projectId}`)
  }
  return readProject(workspaceRoot, projectId)
}

/**
 * Export jobs (plan M3, spec §10.3).
 *
 * A render is minutes of CPU and must be cancellable, so it runs as a job like
 * the font installs do: POST starts one, GET polls it, POST .../cancel aborts it.
 * The abort signal is the one `renderProject` threads all the way into ffmpeg —
 * cancellation that only stops the renderer waiting is exactly what the spec
 * forbids.
 */
const renderJobs = new Map()

function publicRenderJob(job) {
  return {
    id: job.id,
    projectId: job.projectId,
    status: job.status,
    phase: job.phase,
    track: job.track ?? null,
    tracks: job.tracks ?? null,
    message: job.message,
    error: job.error ?? null,
    file: job.file ?? null,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt ?? null,
  }
}

function startRenderJob({ workspaceRoot, project, format, outputPath, normalize = false }) {
  const job = {
    id: `rnd_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
    projectId: project.id,
    status: 'running',
    phase: 'render',
    message: '',
    startedAt: Date.now(),
    abort: new AbortController(),
  }
  renderJobs.set(job.id, job)
  exportProject({
    project,
    workspaceRoot,
    outputPath,
    format,
    normalize,
    // The first render of a draft measures the mix once and writes the number
    // into project.json; every later render reuses it (spec §10.2). The route
    // reads the project from disk, so writing it back here is safe.
    freezeNormalize: true,
    signal: job.abort.signal,
    onProgress: (progress) => {
      job.phase = progress.phase
      if (progress.track) job.track = progress.track
      if (progress.tracks) job.tracks = progress.tracks
      if (progress.phase === 'encode') job.message = `encoding ${progress.format}`
    },
  })
    .then((result) => {
      if (job.status === 'cancelled') return
      job.status = 'done'
      job.phase = 'done'
      job.file = result.file
      job.finishedAt = Date.now()
    })
    .catch((error) => {
      if (job.status === 'cancelled') return
      job.status = error?.name === 'AbortError' ? 'cancelled' : 'error'
      job.error = describeError(error)
      job.finishedAt = Date.now()
    })
  return job
}

/** Translate domain errors into status codes instead of leaking a 500. */
function statusOf(error) {
  if (error instanceof RouteError) return error.status
  if (error instanceof ProjectPathError || error instanceof ProjectSchemaError) return 400
  if (error instanceof MaterialError) return /is not in project/.test(error.message) ? 404 : 400
  if (error instanceof ScoreError) return 400
  return 500
}

// ---------------------------------------------------------------------------
// 演唱谱：读取、导入、试听、应用（方案 §4）
//
// 谱跟着素材走，应用修改会登记一个新素材；路由从不改动 project.json，
// 片段换素材由编辑器保存（同一套撤销）完成，所以「应用保护原版」成立。

const PREVIEW_TTL_MS = 30 * 60 * 1000
const previews = new Map()
const renderQueues = new Map()

// 旧演唱谱恢复：调用耳朵既有工具，不在插件里重新实现识谱。
// 测试可以替换两侧；生产环境不安装任何东西，也不会自动安装。
let earsScoreRunner = ({ workspaceRoot, input, lyrics, language }) => earsToolDefinition.execute({
  input,
  tasks: ['score'],
  language,
  lyrics,
}, { agent: { workspaceRoot } })
let earsReadyProbe = () => earsStatus()
let earsReadyCache = { at: 0, value: null }

export function setEarsScoreRunner(fn) {
  earsScoreRunner = typeof fn === 'function'
    ? fn
    : ({ workspaceRoot, input, lyrics, language }) => earsToolDefinition.execute({
      input, tasks: ['score'], language, lyrics,
    }, { agent: { workspaceRoot } })
}

export function setEarsReadyProbe(fn) {
  earsReadyProbe = typeof fn === 'function' ? fn : () => earsStatus()
  earsReadyCache = { at: 0, value: null }
}

async function earsReady() {
  if (Date.now() - earsReadyCache.at < 5000) return earsReadyCache.value
  let value
  try {
    value = await earsReadyProbe()
  } catch {
    value = null
  }
  earsReadyCache = { at: Date.now(), value }
  return value
}

function earsRecoveryAvailable(status) {
  const ready = status?.ready ?? {}
  return Boolean(ready.score && ready.transcribe)
}

function publicScoreStatus(status, { recognize = false, recognizeHint = '' } = {}) {
  return {
    ok: true,
    materialId: status.materialId,
    materialKind: status.materialKind,
    durationSec: status.score?.durationSec ?? status.durationSec,
    editable: status.editable,
    origin: status.origin,
    reasonCode: status.reasonCode ?? 'none',
    reason: status.reason || '',
    notes: status.score?.notes ?? [],
    phrases: status.score?.phrases ?? [],
    voicebank: status.score?.voicebank ?? null,
    device: status.score?.device ?? null,
    sampleRate: status.score?.sampleRate ?? null,
    source: status.score?.source ?? null,
    method: status.score?.method ?? null,
    estimated: status.score?.estimated === true,
    createdAt: status.score?.createdAt ?? null,
    legacy: status.legacy,
    capabilities: {
      importScore: status.reasonCode !== 'svc',
      recognize,
      recognizeHint: recognize
        ? '从人声恢复成估算谱；只有你点击才会写入，原音频不改动。'
        : (recognizeHint || '需要安装耳朵的识谱与听写组件（AnyAudio 设置 → 耳朵）；不会自动安装。'),
    },
  }
}

async function materialFor(workspaceRoot, projectId, materialId) {
  const index = await readMaterialIndex(workspaceRoot, projectId)
  const material = findMaterial(index, materialId)
  if (!material) throw new RouteError(404, `material "${materialId}" is not in project "${projectId}"`)
  return material
}

function notesDigest(notes) {
  return createHash('sha1').update(JSON.stringify(notes)).digest('hex')
}

function previewUrl(root, projectId, previewId) {
  return `/api/dsh-any-audio/clipbay/score/preview?root=${encodeURIComponent(root)}&project=${encodeURIComponent(projectId)}&preview=${encodeURIComponent(previewId)}`
}

/**
 * One singing process at a time per material. Two rapid edits would otherwise
 * start two engines on the same voicebank, and the older take could finish last
 * — exactly the stale result the product rules forbid.
 */
function withRenderQueue(materialId, task) {
  const previous = renderQueues.get(materialId) ?? Promise.resolve()
  const run = previous.catch(() => {}).then(task)
  renderQueues.set(materialId, run)
  run.catch(() => {}).finally(() => {
    if (renderQueues.get(materialId) === run) renderQueues.delete(materialId)
  })
  return run
}

async function prunePreviews() {
  const now = Date.now()
  for (const [id, preview] of previews) {
    if (now - preview.createdAt <= PREVIEW_TTL_MS) continue
    previews.delete(id)
    await removePreviewWav(preview.root, preview.projectId, id).catch(() => {})
  }
}

/** 编辑器提交的音符：保留稳定标识，补上定序与时长校验。 */
function nextScoreFrom(status, body) {
  const base = status.score
  if (!base) throw new RouteError(400, '素材还没有谱，先导入谱再改')
  if (!Array.isArray(body?.notes) || body.notes.length === 0) throw new RouteError(400, '改谱需要非空的 notes')
  const notesEnd = body.notes.reduce((end, note) => {
    const start = Number(Array.isArray(note) ? note[0] : note?.start)
    const dur = Number(Array.isArray(note) ? note[1] : note?.dur)
    return Number.isFinite(start) && Number.isFinite(dur) ? Math.max(end, start + dur) : end
  }, 0)
  return normalizeScore({
    ...base,
    notes: body.notes,
    voicebank: body.voicebank ?? base.voicebank,
    device: body.device ?? base.device,
    source: 'score-apply',
    createdAt: nowIso(),
    durationSec: Math.max(base.durationSec, notesEnd),
    materialDurationSec: Math.max(base.materialDurationSec, notesEnd),
  }, { materialId: status.materialId })
}

function voiceChanged(base, next, body) {
  const wantedBank = body?.voicebank ?? next.voicebank
  const wantedDevice = body?.device ?? next.device
  return wantedBank !== base.voicebank || wantedDevice !== base.device
}

/** 渲染改动区域并拼回原素材；返回新样本与新谱。 */
async function renderScoreEdit({ workspaceRoot, projectId, status, nextScore, voicebank, device }) {
  const base = status.score
  const originalPath = await materialPath(workspaceRoot, projectId, status.materialId)
  const audio = await readMaterialAudio(originalPath)
  // Preview and apply both plan against the same real waveform: a split of an
  // old one-phrase score is chosen once, from the material's actual silences,
  // instead of trusting the score's timing (historical takes often start early).
  const regions = voiceChanged(base, nextScore, { voicebank, device })
    ? allPhraseRegions(base)
    : planRegions(base, nextScore.notes, { audio, sampleRate: audio.sampleRate })
  if (regions.length === 0) return { unchanged: true, regions }
  return withRenderQueue(status.materialId, async () => {
    const rendered = await renderRegions({
      workspaceRoot, projectId, regions,
      voicebank: voicebank ?? base.voicebank,
      device: device ?? base.device ?? 'auto',
      method: base.method === 'ears' ? 'ears' : 'direct',
    })
    const composed = composeMaterial({
      channels: audio.channels,
      sampleRate: audio.sampleRate,
      regions,
      rendered,
      nextNotes: nextScore.notes,
      baseScore: base,
    })
    const finalScore = normalizeScore({
      ...nextScore,
      phrases: composed.phrases,
      durationSec: composed.durationSec,
      materialDurationSec: composed.durationSec,
      voicebank: voicebank ?? base.voicebank,
      device: device ?? base.device,
      source: 'score-apply',
      estimated: base.estimated === true,
      createdAt: nowIso(),
    }, { materialId: status.materialId })
    return {
      unchanged: false,
      regions,
      rendered,
      composed,
      score: finalScore,
      wav: encodeMaterial(composed),
      durationSec: composed.durationSec,
      changedPhrases: regions.map((region) => ({
        startSec: region.scoreStart,
        endSec: region.scoreEnd,
      })),
    }
  })
}

/**
 * 应用结果登记成新素材：原素材文件、原谱、原片段都不动。片段改指向新素材
 * 由浏览器保存，与普通剪辑共用一条撤销记录。
 */
async function registerAppliedMaterial({ workspaceRoot, projectId, status, result, wavPath }) {
  const text = result.score.notes.map((note) => note.lyric).join('')
  const snapshot = {
    text,
    device: result.score.device,
    voicebank: result.score.voicebank,
    derivedFrom: status.materialId,
    changedPhrases: result.changedPhrases,
    editedAt: nowIso(),
  }
  const imported = await importGeneratedMaterial(workspaceRoot, projectId, {
    sourcePath: wavPath,
    kind: 'sing',
    snapshotKind: 'sing',
    snapshot,
    score: result.score,
    tool: 'anyaudio_score_apply',
    label: (text || '演唱').slice(0, 24),
  })
  return { material: imported.material, peaks: imported.peaks }
}

async function handle(req, res, { url, method, path, ctx }) {
  if (path === '/clipbay/svc') {
    if (method !== 'POST') throw new RouteError(405, 'method not allowed')
    if (!isToolEnabled(readToolSwitches(), 'sing')) throw new RouteError(403, '唱歌工具已关闭')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    await requireProject(root, projectId)
    const body = await readJsonBody(req)
    const key = JSON.stringify([root,projectId,body.materialId,body.requestId])
    if (body.action === 'progress') return json(res,200,{ok:true,progress:svcProgress.get(key)?.value ?? null})
    if (body.action === 'cancel') {
      svcProgress.get(key)?.abort.abort()
      return json(res,200,{ok:true})
    }
    if (body.action === 'preview') {
      if (!body.requestId) return json(res,200,await previewSvc(root,projectId,body))
      if (svcProgress.has(key)) throw new RouteError(409, '换声请求重复')
      const job = {abort:new AbortController()}
      svcProgress.set(key,job)
      try {
        const result = await previewSvc(root,projectId,body,{signal:job.abort.signal,progress:value=>{ job.value=value }})
        if (job.abort.signal.aborted) {
          await discardSvc(root,projectId,result.token)
          throw new RouteError(409,'已取消试听')
        }
        return json(res,200,result)
      } finally { svcProgress.delete(key) }
    }
    if (body.action === 'apply') {
      const material = await applySvc(root, projectId, body.token, body.materialId)
      return json(res, 200, { ok:true, material })
    }
    if (body.action === 'discard') {
      await discardSvc(root, projectId, body.token)
      return json(res, 200, { ok:true })
    }
    throw new RouteError(400, '未知换声操作')
  }
  if (path === '/clipbay/svc/audio') {
    if (method !== 'GET') throw new RouteError(405, 'method not allowed')
    const p = previewFor(workspaceRootOf(ctx, url), projectIdOf(url,'project'), url.searchParams.get('token'))
    return serveFile(req, res, p.file, { contentType:'audio/wav' })
  }
  if (path === '/clipbay/projects') {
    if (method !== 'GET') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    return json(res, 200, { ok: true, projects: await listProjects(root) })
  }

  if (path === '/clipbay/project') {
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url)
    if (method === 'GET') {
      const project = await requireProject(root, projectId)
      if (url.searchParams.get('revision') === '1') return json(res,200,{ ok:true,revision:project.arrangementRevision ?? null })
      const index = await readMaterialIndex(root, projectId)
      return json(res, 200, { ok: true, project, materials: index.materials })
    }
    if (method === 'POST') {
      const body = await readJsonBody(req)
      const project = body?.project ?? body
      if (!project || typeof project !== 'object' || Array.isArray(project)) {
        throw new RouteError(400, 'request body must be a project object')
      }
      if (project.id !== projectId) {
        throw new RouteError(400, `project id in the body (${String(project.id)}) does not match the request (${projectId})`)
      }
      // The browser appends its own history entries on semantic operations, so
      // the route must not add a second one for every autosave.
      const current = await requireProject(root,projectId)
      if (current.arrangementRevision !== project.arrangementRevision) throw new RouteError(409,'工程已有新版本，请重新打开后再编辑')
      const saved = await saveProject(root, project, { by: 'user', note: '' })
      return json(res, 200, { ok: true, project: saved })
    }
    throw new RouteError(405, 'method not allowed')
  }

  if (path === '/clipbay/versions') {
    if (method !== 'POST') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url)
    await requireProject(root, projectId)
    const { versions } = await import('../project/versions.js')
    return json(res, 200, { ok: true, ...await versions(root, projectId, await readJsonBody(req)) })
  }

  if (path === '/clipbay/draft') {
    // The clip bay's unsaved work (improvement plan 05). Kept apart from
    // project.json so the Agent always reads a committed arrangement, and so
    // "放弃" is a delete rather than a rewrite.
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url)
    if (method === 'GET') {
      return json(res, 200, { ok: true, draft: await readDraft(root, projectId) })
    }
    if (method === 'POST') {
      const body = await readJsonBody(req)
      const project = body?.project ?? body
      if (!project || typeof project !== 'object' || Array.isArray(project)) {
        throw new RouteError(400, 'request body must be a project object')
      }
      if (project.id !== projectId) {
        throw new RouteError(400, `project id in the body (${String(project.id)}) does not match the request (${projectId})`)
      }
      const current = await requireProject(root,projectId)
      if (current.arrangementRevision !== project.arrangementRevision) throw new RouteError(409,'工程已有新版本，请重新打开后再编辑')
      await writeDraft(root, projectId, project)
      return json(res, 200, { ok: true })
    }
    if (method === 'DELETE') {
      await deleteDraft(root, projectId)
      return json(res, 200, { ok: true })
    }
    throw new RouteError(405, 'method not allowed')
  }

  if (path === '/clipbay/score') {
    if (method !== 'GET') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    await requireProject(root, projectId)
    const material = await materialFor(root, projectId, projectIdOf(url))
    const status = await resolveMaterialScore(projectDir(root, projectId), material)
    const eligible = material.kind === 'sing' && !material.source?.svc && !status.editable
    const recognize = eligible && earsRecoveryAvailable(await earsReady())
    return json(res, 200, publicScoreStatus(status, { recognize, recognizeHint: material.source?.svc ? status.reason : '' }))
  }

  if (path === '/clipbay/score/import') {
    if (method !== 'POST') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    await requireProject(root, projectId)
    const body = await readJsonBody(req)
    const materialId = String(body?.id ?? url.searchParams.get('id') ?? '').trim()
    if (!materialId) throw new RouteError(400, 'material id is required')
    const material = await materialFor(root, projectId, materialId)
    const dir = projectDir(root, projectId)
    if (material.source?.svc) throw new RouteError(400, '换声素材请使用歌声转换窗口调整')
    const current = await resolveMaterialScore(dir, material)
    if (current.editable && body?.replace !== true) {
      throw new RouteError(409, '这个素材已经有谱；要替换请明确传 replace:true')
    }
    const raw = body?.score ?? {
      notes: body?.notes,
      phrases: body?.phrases,
      durationSec: body?.durationSec,
      voicebank: body?.voicebank,
      device: body?.device,
    }
    const source = body?.source === 'ears' ? 'ears' : 'imported'
    const prepared = prepareImportedScore(raw, {
      materialId,
      materialDurationSec: material.durationSec,
      source,
      method: source === 'ears' ? 'ears' : 'direct',
      // A score recovered by the ear is an estimate and must say so.
      estimated: source === 'ears' || body?.estimated === true,
    })
    const saved = await writeScoreFile(dir, materialId, prepared)
    const updated = await updateMaterial(root, projectId, materialId, {
      source: { ...(material.source ?? {}), score: saved.relPath, scoreVersion: 1 },
    })
    return json(res, 200, publicScoreStatus(await resolveMaterialScore(dir, updated)))
  }

  if (path === '/clipbay/score/render') {
    // 修改后试听：只重唱改动句，拼回原素材，返回一个临时 WAV 地址。
    // 结果不登记成素材，也不写 project.json；「应用」才落盘。
    if (method !== 'POST') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    await requireProject(root, projectId)
    const body = await readJsonBody(req)
    const materialId = String(body?.id ?? '').trim()
    if (!materialId) throw new RouteError(400, 'material id is required')
    const material = await materialFor(root, projectId, materialId)
    const status = await resolveMaterialScore(projectDir(root, projectId), material)
    if (!status.editable) throw new RouteError(400, status.reason || '这段声音还没有可编辑的谱')
    const nextScore = nextScoreFrom(status, body)
    await prunePreviews()
    const result = await renderScoreEdit({
      workspaceRoot: root, projectId, status, nextScore,
      voicebank: body?.voicebank ?? null,
      device: body?.device ?? null,
    })
    if (result.unchanged) {
      return json(res, 200, { ok: true, unchanged: true, durationSec: nextScore.durationSec, notes: nextScore.notes })
    }
    const previewId = `pv_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
    await writePreviewWav(root, projectId, previewId, result.wav)
    const digest = notesDigest(nextScore.notes)
    previews.set(previewId, {
      root, projectId, materialId, digest, score: result.score,
      changedPhrases: result.changedPhrases, durationSec: result.durationSec,
      voicebank: result.score.voicebank, device: result.score.device,
      createdAt: Date.now(),
    })
    // Keep the last few takes per material; older ones are the person's undo
    // trail inside the roll, not something to leak forever.
    let kept = 0
    for (const [id, preview] of [...previews.entries()].reverse()) {
      if (preview.materialId !== materialId || id === previewId) continue
      kept++
      if (kept <= 2) continue
      previews.delete(id)
      await removePreviewWav(root, projectId, id).catch(() => {})
    }
    return json(res, 200, {
      ok: true,
      unchanged: false,
      previewId,
      url: previewUrl(root, projectId, previewId),
      durationSec: result.durationSec,
      changedPhrases: result.changedPhrases,
      digest,
      notes: nextScore.notes,
      voicebank: result.score.voicebank,
      device: result.score.device,
    })
  }

  if (path === '/clipbay/score/recognize') {
    // 旧演唱轨「恢复可编辑谱」：只有用户点击才进来。用工程里现有的演唱素材
    // 调耳朵既有识谱函数，写一份标为估算的谱；不改原音频、不改 project.json，
    // 也不自动安装任何组件。
    if (method !== 'POST') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    await requireProject(root, projectId)
    const body = await readJsonBody(req)
    const materialId = String(body?.id ?? '').trim()
    if (!materialId) throw new RouteError(400, 'material id is required')
    const material = await materialFor(root, projectId, materialId)
    if (material.source?.svc) throw new RouteError(400, '换声素材没有可恢复的演唱谱面')
    if (material.kind !== 'sing') {
      throw new RouteError(400, '只有演唱素材可以恢复谱；普通音频不在这里识谱')
    }
    const dir = projectDir(root, projectId)
    const status = await resolveMaterialScore(dir, material)
    if (status.editable) throw new RouteError(409, '这段演唱已经有谱，不需要恢复')
    const readiness = await earsReady()
    if (!earsRecoveryAvailable(readiness)) {
      throw new RouteError(409, '耳朵的识谱与听写组件还没有安装。打开 AnyAudio 设置 → 耳朵，按需安装后再试；不会自动安装。')
    }

    const lyrics = (typeof body?.lyrics === 'string' && body.lyrics.trim()
      ? body.lyrics
      : status.legacy?.text ?? '').trim().slice(0, 5000)
    const language = ['auto', 'zh', 'en'].includes(body?.language) ? body.language : 'auto'
    const input = await materialPath(root, projectId, materialId)

    let result
    try {
      result = await withRenderQueue(`ears:${materialId}`, async () => {
        // A second click may have queued while the first pass was running; it
        // must not overwrite the score the first one just wrote.
        const fresh = await resolveMaterialScore(dir, material)
        if (fresh.editable) throw new RouteError(409, '这段演唱已经有谱，不需要恢复')
        return earsScoreRunner({
          workspaceRoot: root,
          projectId,
          materialId,
          input,
          lyrics,
          language,
        })
      })
    } catch (error) {
      if (error instanceof RouteError) throw error
      throw new RouteError(502, `耳朵恢复谱失败：${error.message}`)
    }
    // Ears normally hands back a score *reference* (earsJob) plus its phrase
    // table, not the notes themselves, so that nobody retypes hundreds of notes
    // and loses the sentence boundaries. Only a job outside the workspace still
    // returns the plain note list, so both shapes have to be accepted here.
    let notes = Array.isArray(result?.notes) ? result.notes : []
    let phrases
    const earsJob = result?.handoff?.earsJob
    if (notes.length === 0 && earsJob) {
      let loaded
      try {
        loaded = await loadEarsScore(root, earsJob)
      } catch (error) {
        // The score is already on disk: reporting "recognised nothing" would be
        // false, so name what actually went wrong with the reference.
        throw new RouteError(422, `耳朵已经识谱，但读不回这份谱：${error.message}；原音频没有改动`)
      }
      notes = loaded.notes
      phrases = loaded.phrases.map((phrase) => ({ start: phrase.start, end: phrase.end }))
    }
    if (notes.length === 0) {
      throw new RouteError(422, '耳朵没有从这段人声恢复出音符；原音频没有改动')
    }

    const prepared = prepareImportedScore({
      notes,
      phrases,
      durationSec: material.durationSec,
    }, {
      materialId,
      materialDurationSec: material.durationSec,
      source: 'ears',
      method: 'ears',
      estimated: true,
    })
    const saved = await writeScoreFile(dir, materialId, prepared)
    const updated = await updateMaterial(root, projectId, materialId, {
      source: {
        ...(material.source ?? {}),
        score: saved.relPath,
        scoreVersion: 1,
        recoveredAt: nowIso(),
      },
    })
    return json(res, 200, {
      ok: true,
      ...publicScoreStatus(await resolveMaterialScore(dir, updated)),
      recovery: {
        notes: prepared.notes.length,
        phrases: prepared.phrases.length,
        missing: Array.isArray(result?.missing) ? result.missing.length : 0,
        flags: Array.isArray(result?.flags) ? result.flags.length : 0,
        estimated: true,
      },
    })
  }

  if (path === '/clipbay/score/preview') {
    if (method !== 'GET') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    const previewId = String(url.searchParams.get('preview') ?? '').trim()
    const preview = previews.get(previewId)
    if (!preview || preview.root !== root || preview.projectId !== projectId) {
      throw new RouteError(404, '试听结果不存在或已过期，请重新试听')
    }
    const file = resolveInside(projectDir(root, projectId), `.resing/${previewId}.wav`, 'preview path')
    return serveFile(req, res, file, { contentType: 'audio/wav' })
  }

  if (path === '/clipbay/score/apply') {
    if (method !== 'POST') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    await requireProject(root, projectId)
    const body = await readJsonBody(req)
    const materialId = String(body?.id ?? '').trim()
    if (!materialId) throw new RouteError(400, 'material id is required')
    const material = await materialFor(root, projectId, materialId)
    const status = await resolveMaterialScore(projectDir(root, projectId), material)
    if (!status.editable) throw new RouteError(400, status.reason || '这段声音还没有可编辑的谱')
    const nextScore = nextScoreFrom(status, body)
    const digest = notesDigest(nextScore.notes)
    let imported = null
    let usedPreview = null
    const previewKey = String(body?.previewId ?? '')
    const cached = previews.get(previewKey)
    if (cached && cached.root === root && cached.projectId === projectId &&
        cached.materialId === materialId && cached.digest === digest &&
        cached.voicebank === nextScore.voicebank && cached.device === nextScore.device) {
      // The take the person just heard is the take that gets applied. Rendering
      // again would risk a different result from the one they approved.
      try {
        imported = await registerAppliedMaterial({
          workspaceRoot: root, projectId, status, wavPath:
            resolveInside(projectDir(root, projectId), `.resing/${previewKey}.wav`, 'preview path'),
          result: { score: cached.score, changedPhrases: cached.changedPhrases },
        })
        usedPreview = cached
      } catch {
        imported = null
      }
    }
    if (!imported) {
      const result = await renderScoreEdit({
        workspaceRoot: root, projectId, status, nextScore,
        voicebank: body?.voicebank ?? null,
        device: body?.device ?? null,
      })
      if (result.unchanged) return json(res, 200, { ok: true, unchanged: true })
      const tempId = `apply_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
      const wavPath = await writePreviewWav(root, projectId, tempId, result.wav)
      try {
        imported = await registerAppliedMaterial({
          workspaceRoot: root, projectId, status,
          result: { score: result.score, changedPhrases: result.changedPhrases },
          wavPath,
        })
      } finally {
        await removePreviewWav(root, projectId, tempId).catch(() => {})
      }
    }
    if (usedPreview) {
      // The preview file has been promoted into materials/; drop the temporary.
      for (const [id, preview] of previews) {
        if (preview === usedPreview) {
          previews.delete(id)
          await removePreviewWav(root, projectId, id).catch(() => {})
        }
      }
    }
    const applied = await resolveMaterialScore(projectDir(root, projectId), imported.material)
    return json(res, 200, {
      ok: true,
      unchanged: false,
      material: imported.material,
      score: publicScoreStatus(applied),
      trackId: typeof body?.trackId === 'string' ? body.trackId : null,
      itemId: typeof body?.itemId === 'string' ? body.itemId : null,
      voicebank: applied.score?.voicebank ?? null,
      device: applied.score?.device ?? null,
    })
  }

  if (path === '/clipbay/score/draft') {
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    await requireProject(root, projectId)
    const dir = projectDir(root, projectId)
    if (method === 'GET') {
      return json(res, 200, { ok: true, drafts: await readRollDrafts(dir) })
    }
    if (method === 'POST') {
      const body = await readJsonBody(req)
      const itemId = String(body?.itemId ?? '').trim()
      if (!itemId) throw new RouteError(400, 'itemId is required')
      const draft = await writeRollDraft(dir, itemId, body)
      return json(res, 200, { ok: true, draft })
    }
    if (method === 'DELETE') {
      const itemId = String(url.searchParams.get('item') ?? '').trim()
      if (!itemId) throw new RouteError(400, 'item id is required (item=)')
      return json(res, 200, { ok: true, deleted: await deleteRollDraft(dir, itemId) })
    }
    throw new RouteError(405, 'method not allowed')
  }

  if (path === '/clipbay/grid') {
    if (method !== 'POST') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    await requireProject(root, projectId)
    const { source, materialId } = await readJsonBody(req) ?? {}
    const mat = await materialFor(root, projectId, materialId)
    const missing = reason => json(res, 200, { ok: true, grid: null, reason })
    if (source === 'score') {
      const rel = mat.source?.snapshot
      if (mat.source?.tool !== 'anyaudio_music' || !rel?.endsWith('.score.json')) return missing('noScore')
      const file = resolveInside(projectDir(root, projectId), rel, 'score snapshot')
      try {
        if ((await stat(file)).size > 32 * 1024 * 1024) return missing('noScore')
        const score = JSON.parse(await readFile(file, 'utf8'))
        const exact = declaredGrid(score)
        if (exact) return json(res, 200, { ok: true, source: 'score', grid: exact })
        const guess = estimateGrid(score)
        if (!guess) return missing('irregular')
        return json(res, 200, { ok: true, source: 'estimate', ...guess })
      } catch { return missing('noScore') }
    }
    if (source !== 'audio') throw new RouteError(400, 'unknown grid source')
    if (!isToolEnabled(readToolSwitches(), 'ears')) return missing('disabled')
    // Reuse the existing per-signal cache, including work done by the agent.
    // No client path, custom output directory, or project write is accepted.
    try {
      const result = await withRenderQueue('grid:' + root + ':' + projectId + ':' + mat.id, () =>
        earsToolDefinition.execute({ project: projectId, materials: [mat.id], tasks: ['music'] }, { agent: { workspaceRoot: root } }))
      const grid = gridFromAnalysis(result?.music)
      if (!grid) return missing(result?.music?.harmonyDegraded ? 'noModel' : 'noBeats')
      return json(res, 200, { ok: true, source: 'audio', grid,
        reused: result.reuse?.shared === true || result.reuse?.music === 'reused',
        uncertain: !result.music.meterIdentified || result.music.tempoAmbiguous || result.music.beatsUncertain > 0 })
    } catch {
      return missing((await earsReady())?.ready?.music ? 'failed' : 'noModel')
    }
  }

  if (path === '/clipbay/ears/checkup') {
    // 耳朵体检 from the editing surface. It reads the saved project (the renderer
    // is the only honest reader of trims, offsets, speed and chains), writes its
    // report under the ears job folder, and never touches project.json.
    if (method !== 'POST') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    await requireProject(root, projectId)
    // The switch is the person's: a tool turned off must not be reachable from
    // the UI either.
    if (!isToolEnabled(readToolSwitches(), 'ears')) {
      throw new RouteError(409, '耳朵在「设置 → 高级 → 工具开关」里被关掉了。打开后再试；这里不会绕过开关。')
    }
    const body = await readJsonBody(req)
    const tracks = Array.isArray(body?.tracks) ? body.tracks.map((value) => String(value)) : []
    const clips = Array.isArray(body?.clips) ? body.clips.map((value) => String(value)) : []
    const range = body?.range && typeof body.range === 'object'
      ? { startSec: Number(body.range.startSec), endSec: Number(body.range.endSec) }
      : null
    let compareWith = null
    const compareMaterialId = typeof body?.compareMaterial === 'string' ? body.compareMaterial.trim() : ''
    if (compareMaterialId) {
      // Described as a material (not a bare file path): the report then says the
      // comparison side is the untouched original, with its own file clock.
      const material = await materialFor(root, projectId, compareMaterialId)
      compareWith = {
        project: projectId,
        materials: [compareMaterialId],
        label: material.label || material.file || compareMaterialId,
      }
    }
    try {
      const result = await withRenderQueue(`ears-checkup:${projectId}`, () => runCheckup({
        workspaceRoot: root,
        project: projectId,
        tracks,
        clips,
        range,
        compareWith,
        ffmpeg: findFfmpeg(),
      }))
      return json(res, 200, { ok: true, checkup: summarizeCheckup(result) })
    } catch (error) {
      if (error?.name === 'CheckupError') throw new RouteError(400, error.message)
      throw error
    }
  }

  if (path === '/clipbay/media') {
    if (method !== 'GET') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    const materialId = String(url.searchParams.get('id') ?? '').trim()
    if (!materialId) throw new RouteError(400, 'material id is required')
    await requireProject(root, projectId)
    const file = await materialPath(root, projectId, materialId)
    return serveFile(req, res, file, { contentType: contentTypeOf(file) })
  }

  if (path === '/clipbay/material') {
    // Deleting a material is the one arrangement write the panel cannot express
    // as a project.json save: the record lives in the material index and the
    // audio file on disk. The reference check inside `deleteMaterial` is the
    // guard, so a click on a used material gets a sentence, not a broken clip
    // (improvement plan 03, I-40).
    if (method !== 'POST') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    const body = await readJsonBody(req)
    const materialId = String(body?.id ?? '').trim()
    if (!materialId) throw new RouteError(400, 'material id is required')
    const result = await deleteMaterial(root, projectId, materialId)
    return json(res, 200, { ok: true, ...result })
  }

  if (path === '/clipbay/video') {
    if (method !== 'GET') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    const project = await requireProject(root, projectId)
    if (!project.video?.path) throw new RouteError(404, 'this project has no video')
    const file = resolveInside(projectDir(root, projectId), project.video.path, 'project.video.path')
    return serveFile(req, res, file, { contentType: contentTypeOf(file) })
  }

  if (path === '/clipbay/peaks') {
    if (method !== 'GET') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    const materialId = String(url.searchParams.get('id') ?? '').trim()
    if (!materialId) throw new RouteError(400, 'material id is required')
    const index = await readMaterialIndex(root, projectId)
    if (!findMaterial(index, materialId)) throw new RouteError(404, `material "${materialId}" is not in project "${projectId}"`)
    const file = resolveInside(projectDir(root, projectId), `${MATERIALS_DIR}/${materialId}.peaks.json`, 'peaks path')
    return serveFile(req, res, file, { contentType: 'application/json; charset=utf-8' })
  }

  if (path === '/clipbay/render') {
    const root = workspaceRootOf(ctx, url)
    if (method === 'GET') {
      const jobId = String(url.searchParams.get('job') ?? '').trim()
      if (!jobId) throw new RouteError(400, 'job id is required (job=)')
      const job = renderJobs.get(jobId)
      if (!job) throw new RouteError(404, `no such render job: ${jobId}`)
      return json(res, 200, { ok: true, job: publicRenderJob(job) })
    }
    if (method !== 'POST') throw new RouteError(405, 'method not allowed')
    const body = await readJsonBody(req)
    const projectId = projectIdOf(url, 'project')
    // An export renders what the person hears, and what they hear is the draft
    // (improvement plan 05). Falling back to project.json keeps the old behaviour
    // for a project with no unsaved work.
    const project = (body?.draft === true ? await readDraft(root, projectId) : null) ?? await requireProject(root, projectId)
    const format = String(body?.format ?? (project.video ? 'mp4' : 'wav')).toLowerCase()
    if (!['wav', 'mp3', 'mp4'].includes(format)) {
      throw new RouteError(400, `unknown export format "${format}"; use wav, mp3 or mp4`)
    }
    const outputName = String(body?.output ?? '').trim()
    if (!outputName) throw new RouteError(400, 'output file name is required')
    // Only the file name is honoured: an export always lands in the workspace's
    // own output folder, so a crafted body cannot choose a path on the disk.
    const job = startRenderJob({
      workspaceRoot: root,
      project,
      format,
      outputPath: join(outputDir(root), basename(outputName)),
      // Off unless the caller asks: re-normalising on every export would undo the
      // volume changes the person made (spec §10.2).
      normalize: body?.normalize === true,
    })
    return json(res, 200, { ok: true, job: publicRenderJob(job) })
  }

  if (path === '/clipbay/midi') {
    // One MIDI per instrument track, built from the score snapshots the music
    // tool froze into `sources/`. A project whose music predates those snapshots
    // answers with zero files, which the panel shows as "nothing to export".
    if (method !== 'POST') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    await requireProject(root, projectId)
    const result = await exportProjectMidi({ workspaceRoot: root, projectId })
    return json(res, 200, { ok: true, ...result })
  }

  if (path === '/clipbay/rpp') {
    // A REAPER project holding the current arrangement: one track per track, one
    // item per clip, no effects. The person opens it to re-voice and refine, so
    // everything we add here is something they would have to remove first.
    if (method !== 'POST') throw new RouteError(405, 'method not allowed')
    const root = workspaceRootOf(ctx, url)
    const projectId = projectIdOf(url, 'project')
    await requireProject(root, projectId)
    const project = await readProject(root, projectId)
    const index = await readMaterialIndex(root, projectId)
    const lookup = (materialId) => findMaterial(index, materialId)?.file ?? null
    const result = await exportProjectRpp({ workspaceRoot: root, projectId, project, lookup })
    return json(res, 200, { ok: true, ...result })
  }

  if (path === '/clipbay/render/cancel') {
    if (method !== 'POST') throw new RouteError(405, 'method not allowed')
    const body = await readJsonBody(req)
    const job = renderJobs.get(String(body?.jobId ?? '').trim())
    if (!job) throw new RouteError(404, 'no such render job')
    if (job.status === 'running') {
      job.status = 'cancelled'
      job.finishedAt = Date.now()
      job.abort.abort()
    }
    return json(res, 200, { ok: true, job: publicRenderJob(job) })
  }

  if (path === '/clipbay/worklet') {
    if (method !== 'GET') throw new RouteError(405, 'method not allowed')
    // The reverb AudioWorklet bundle, served without the custom client header:
    // `AudioWorklet.addModule` is a browser fetch the page does not build, so it
    // cannot carry one. Nothing here comes from the request — the file is the
    // plugin's own artifact, the same for every project — so the cross-site
    // rejection every route already gets is all the protection it needs.
    const file = new URL('../../lib/reverb-worklet.js', import.meta.url)
    return serveFile(req, res, file, { contentType: 'text/javascript; charset=utf-8' })
  }

  throw new RouteError(404, `unknown clip bay route ${path}`)
}

/**
 * Only project read/write needs the page header.
 *
 * Media elements and `AudioWorklet.addModule` cannot send a custom header — they
 * are plain browser fetches the page does not construct — so the media routes and
 * the worklet bundle are exempt. Their only protection is the same
 * `sec-fetch-site` rejection the settings bridge applies; the worklet route serves
 * one fixed file from the plugin itself and accepts no path from the request.
 */
export function needsClientHeader(path) {
  if (path === '/clipbay/svc') return true
  return path === '/clipbay/projects' || path === '/clipbay/project' || path === '/clipbay/draft' || path === '/clipbay/versions' ||
    path === '/clipbay/render' || path === '/clipbay/render/cancel' || path === '/clipbay/midi' ||
    path === '/clipbay/rpp' || path === '/clipbay/material' || path === '/clipbay/score' ||
    path === '/clipbay/score/import' || path === '/clipbay/score/render' ||
    path === '/clipbay/score/apply' || path === '/clipbay/score/draft' ||
    path === '/clipbay/score/recognize' || path === '/clipbay/ears/checkup' || path === '/clipbay/grid'
}

/**
 * Dispatch one clip bay request. `path` is the suffix after the prefix, e.g.
 * `/clipbay/project`.
 */
export async function handleClipBay(req, res, { url, method, path, ctx }) {
  try {
    return await handle(req, res, { url, method, path, ctx })
  } catch (error) {
    const status = statusOf(error)
    if (status >= 500) {
      const detail = String(error?.stack ?? '').split('\n').slice(0, 6).join('\n')
      return json(res, status, { ok: false, error: describeError(error), detail })
    }
    return json(res, status, { ok: false, error: describeError(error) })
  }
}

export { projectFile }
