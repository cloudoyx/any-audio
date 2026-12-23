// Ears storage catalog: default job folders, content fingerprints, reuse lookup,
// project/source links and the `history` query.
//
// Nothing here renders audio or calls models. It only reads project metadata,
// hashes input bytes and small JSON manifests, and keeps one index at
// `.anyaudio/ears/index.json`. Old flat job folders are never moved, rewritten
// or deleted: they are scanned read-only and reported with `legacy: true`.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { projectDir, projectFile, safeName } from '../project/paths.js'
import { readMaterialIndex, readProject } from '../project/store.js'
import { CHECKUP_VERSION, describeSource, fingerprintOf, requestKeyOf, validateRangeEarly } from './ears-checkup.js'
import { buildProjectScore } from './ears-score-coord-project.js'
import { MUSIC_SCHEMA, readMusicDetail } from './ears-music.js'
import { PERFORM_SCHEMA, readPerformDetail } from './ears-perform.js'
import { COORD_SCHEMA, readCoordDetail } from './ears-coord.js'

export const EARS_INDEX_VERSION = 1
// Bump when task options that change a result are added to the fingerprint spec.
export const FINGERPRINT_SPEC_VERSION = 2
export const SCORE_COORD_SCHEMA = 'anyaudio-score-coord-v1'

export const HISTORY_TASK = 'history'
export const TASK_CATEGORY_LABEL = {
  separate: '人声分轨',
  transcribe: '听写',
  score: '识谱取谱',
  music: '音乐分析',
  perform: '演奏核查',
  coord: '声部协调',
  checkup: '声音体检',
  score_coord: '谱面自检',
  history: '历史查询',
}

const RESERVED_TOP = new Set(['sources', 'projects', 'temp'])
const MODEL_STAT_CACHE = new Map()

export function earsCatalogRoot(workspaceRoot) {
  return join(resolve(workspaceRoot), '.anyaudio', 'ears')
}

export function earsIndexPath(workspaceRoot) {
  return join(earsCatalogRoot(workspaceRoot), 'index.json')
}

function normPath(value) {
  return String(value).replace(/\\/g, '/')
}

export function isInsidePath(parent, child) {
  const rel = relative(resolve(parent), resolve(child))
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.includes(`..${sep}`)
}

export function isInsideOrEqual(parent, child) {
  return resolve(parent) === resolve(child) || isInsidePath(parent, child)
}

function realPathSafe(path) {
  try {
    return realpathSync.native(path)
  } catch {
    try { return realpathSync(path) } catch { return null }
  }
}

export class EarsStoreError extends Error {
  constructor(message, code = 'EARS_STORE_ERROR') {
    super(message)
    this.name = 'EarsStoreError'
    this.code = code
  }
}

/**
 * A write target must stay inside the workspace, and must not reach outside it
 * through a junction or symlink that already exists on disk.
 */
export function assertWorkspaceWritePath(workspaceRoot, target, label = '任务目录') {
  const root = resolve(workspaceRoot)
  const resolved = resolve(target)
  if (!isInsidePath(root, resolved)) {
    throw new EarsStoreError(`${label}必须位于当前工作区内，不能写到工作区外：${resolved}`, 'OUTSIDE_WORKSPACE')
  }
  let cursor = resolved
  while (!existsSync(cursor)) {
    const next = dirname(cursor)
    if (next === cursor) break
    cursor = next
  }
  const realRoot = realPathSafe(root)
  const realBase = realPathSafe(cursor)
  if (realRoot && realBase && !isInsideOrEqual(realRoot, realBase)) {
    throw new EarsStoreError(`${label}通过链接指向了工作区外，已拒绝写入：${resolved}`, 'OUTSIDE_WORKSPACE')
  }
  return resolved
}

export function resolveExplicitOutDir(workspaceRoot, outDir) {
  const raw = typeof outDir === 'string' ? outDir.trim() : ''
  if (!raw) return null
  const absolute = isAbsolute(raw) ? raw : resolve(workspaceRoot, raw)
  return assertWorkspaceWritePath(workspaceRoot, absolute, 'outDir')
}

export function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export function sha256Text(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

export function hashJson(value) {
  return sha256Text(stableJson(value))
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`
}

export function fileSha256(path) {
  try {
    if (!statSync(path).isFile()) return null
    return sha256Buffer(readFileSync(path))
  } catch {
    return null
  }
}

function modelFileStamp(path) {
  if (!path) return null
  try {
    const info = statSync(path)
    const key = `${path}:${info.size}:${Math.round(info.mtimeMs)}`
    if (MODEL_STAT_CACHE.has(key)) return MODEL_STAT_CACHE.get(key)
    const stamp = { path: resolve(path), size: info.size, mtimeMs: Math.round(info.mtimeMs) }
    MODEL_STAT_CACHE.set(key, stamp)
    return stamp
  } catch {
    return null
  }
}

function dirModelStamp(dir, names = null) {
  if (!dir || !existsSync(dir)) return null
  try {
    const files = (names ?? []).filter((name) => existsSync(join(dir, name)))
    return files.map((name) => modelFileStamp(join(dir, name))).filter(Boolean)
  } catch {
    return null
  }
}

export function shortId(text, length = 8) {
  return sha256Text(text).slice(0, length)
}

/**
 * Resolve a project reference: id, project directory, or project.json path.
 * Returns { project, projectId, dir } or throws with code PROJECT_NOT_FOUND.
 */
export async function resolveProjectRef(workspaceRoot, ref, { required = true } = {}) {
  const raw = typeof ref === 'string' ? ref.trim() : ''
  if (!raw) {
    if (required) throw new EarsStoreError('需要工程 id（projectId 或 project）。', 'PROJECT_NOT_FOUND')
    return null
  }
  let projectId = null
  if (/^[A-Za-z0-9_-]+$/.test(raw) && existsSync(projectFile(workspaceRoot, raw))) {
    projectId = raw
  } else {
    const absolute = isAbsolute(raw) ? raw : resolve(workspaceRoot, raw)
    if (basename(absolute) === 'project.json') projectId = basename(dirname(absolute))
    else if (existsSync(join(absolute, 'project.json'))) projectId = basename(absolute)
  }
  if (!projectId || !existsSync(projectFile(workspaceRoot, projectId))) {
    if (!required) return null
    throw new EarsStoreError(`找不到要关联的已保存工程：${raw}（请先用 anyaudio_project read 确认工程 id）。`, 'PROJECT_NOT_FOUND')
  }
  try {
    const project = await readProject(workspaceRoot, projectId)
    return { project, projectId: project.id, dir: projectDir(workspaceRoot, projectId) }
  } catch (error) {
    throw new EarsStoreError(`工程 ${projectId} 读取失败：${error.message}`, 'PROJECT_NOT_FOUND')
  }
}

/**
 * If a file path belongs to a saved project's materials/ (or project folder),
 * return that project's id without asking the caller to repeat it.
 */
export async function attributeProjectFromPath(workspaceRoot, filePath) {
  if (!filePath) return null
  const absolute = resolve(filePath)
  const projectsDir = join(resolve(workspaceRoot), '.anyaudio', 'projects')
  if (!isInsidePath(projectsDir, absolute)) return null
  const rel = relative(projectsDir, absolute).split(sep)
  const projectId = rel[0]
  if (!projectId || !(rel.length >= 2)) return null
  if (rel[1] !== 'materials' && rel[1] !== 'sources' && rel.length !== 1) return null
  const found = await resolveProjectRef(workspaceRoot, projectId, { required: false })
  return found?.projectId ?? null
}

async function materialLabelFor(projectId, workspaceRoot, materials) {
  if (!materials?.length) return null
  try {
    const index = await readMaterialIndex(workspaceRoot, projectId)
    const first = (index.materials ?? []).find((entry) => entry.id === materials[0])
    return first?.label || first?.file || materials[0]
  } catch {
    return materials[0]
  }
}

export async function describeScope({ workspaceRoot, projectRef = null, inputPath = null, tracks = [], clips = [], materials = [] }) {
  let resolvedProject = projectRef ? await resolveProjectRef(workspaceRoot, projectRef, { required: true }) : null
  if (!resolvedProject && inputPath) {
    const autoId = await attributeProjectFromPath(workspaceRoot, inputPath)
    if (autoId) resolvedProject = await resolveProjectRef(workspaceRoot, autoId, { required: false })
  }
  let partLabel = 'mix'
  if (materials.length) {
    const names = []
    for (const id of materials) {
      const one = resolvedProject ? await materialLabelFor(resolvedProject.projectId, workspaceRoot, [id]) : id
      names.push(safeName(one, id).slice(0, 28))
    }
    partLabel = names.length === 1 ? names[0] : `materials-${shortId(names.join('|'), 6)}`
  } else if (clips.length) {
    partLabel = clips.length === 1 ? `clip-${safeName(clips[0], 'part').slice(0, 28)}` : `clips-${shortId(clips.join('|'), 6)}`
  } else if (tracks.length) {
    partLabel = tracks.length === 1 ? `track-${safeName(tracks[0], 'part').slice(0, 28)}` : `tracks-${shortId(tracks.join('|'), 6)}`
  }
  return {
    project: resolvedProject?.project ?? null,
    projectId: resolvedProject?.projectId ?? null,
    projectDir: resolvedProject?.dir ?? null,
    partLabel: safeName(partLabel, 'mix').replace(/\s+/g, '-'),
    tracks,
    clips,
    materials,
  }
}

export function taskCategoryOf(tasks) {
  const list = Array.isArray(tasks) ? tasks.filter(Boolean) : []
  if (list.length === 1) return list[0]
  const joined = list.join('+')
  return joined.length <= 60 ? joined : `${list[0]}+${list.length - 1}项`
}

/**
 * Default job directory. Existing directories are reused only when they belong
 * to the exact same request fingerprint and we are not forcing a refresh.
 */
export function defaultJobDir({ workspaceRoot, scope, tasks, fingerprintKey, outDir = null, placement = 'sources', sourceLabel = 'job', sourceKey = null, partLabel = null, existingFingerprint = null }) {
  if (outDir) return { dir: outDir, reusedLocation: false }
  const root = earsCatalogRoot(workspaceRoot)
  const category = taskCategoryOf(tasks)
  const versionTag = `v${FINGERPRINT_SPEC_VERSION}-${String(fingerprintKey).slice(0, 10)}`
  let parent
  let folderName = versionTag
  const safePart = partLabel ? safeName(String(partLabel).replace(/[\\/]/g, '-'), 'part').replace(/\s+/g, '-') : null
  if (placement === 'projects' && scope?.projectId) {
    const projTag = `${safeName(scope.project?.name ?? scope.projectId, 'project').replace(/\s+/g, '-')}-${shortId(scope.projectId, 6)}`
    parent = join(root, 'projects', projTag, category)
    folderName = `${safePart || scope.partLabel || 'mix'}-${versionTag}`
  } else if (placement === 'temp') {
    parent = join(root, 'temp', `${safeName(sourceLabel, 'job').replace(/\.[^.]+$/, '')}-${shortId(sourceKey || fingerprintKey, 8)}`)
  } else {
    const stem = safeName(sourceLabel, 'job').replace(/\.[^.]+$/, '')
    parent = join(root, 'sources', `${stem}-${shortId(sourceKey || fingerprintKey, 8)}`, category)
    if (safePart) folderName = `${safePart}-${versionTag}`
  }
  let candidate = join(parent, folderName)
  let suffix = 2
  while (existsSync(candidate)) {
    if (existingFingerprint === null || existingFingerprint === fingerprintKey) {
      return { dir: candidate, reusedLocation: true }
    }
    candidate = join(parent, `${folderName}-r${suffix}`)
    suffix++
  }
  return { dir: candidate, reusedLocation: false }
}

// ---------------------------------------------------------------------------
// Fingerprints
// ---------------------------------------------------------------------------

export function buildTaskFingerprints({
  tasks, sourcePath, sourceSha256 = null, inputSha256 = null, backingKey = null,
  language = 'auto', lyrics = '', triple = false, range = null, scorePath = null,
  scoreTracks = [], sources = null, lead = 0, options = {}, modelPaths = {},
  vocalKey = null, backingSha = null, vocalSha = null,
}) {
  const baseSha = sourceSha256 || (sourcePath ? fileSha256(sourcePath) : null) || inputSha256
  const mixSha = baseSha
  const specVersion = FINGERPRINT_SPEC_VERSION
  const fps = {}
  const specs = {}
  const normTracks = Array.isArray(scoreTracks) ? scoreTracks : (scoreTracks ? [String(scoreTracks)] : [])
  // Voice-side tasks (transcribe/score) read the separated vocal when this run
  // produces or adopts one, else the decoded mix. Backing-side tasks (music/perform)
  // read the separated accompaniment when available, else the input itself.
  // The exact content hash of that signal belongs in the fingerprint so a mix
  // transcript/score is never recycled as a vocal one (or vice versa).
  const vocalSignalKey = vocalSha || (vocalKey ? hashJson({ vocal: vocalKey }) : mixSha)
  const backingSignalSha = backingSha || (backingKey ? hashJson({ sep: backingKey }) : null)
  const backingSourceKey = backingSignalSha || backingKey || mixSha
  if (tasks.includes('separate')) {
    specs.separate = {
      v: specVersion, task: 'separate', inputSha256: baseSha, triple: Boolean(triple),
      model: modelFileStamp(modelPaths.uvr),
    }
    fps.separate = hashJson(specs.separate)
  }
  if (tasks.includes('transcribe')) {
    specs.transcribe = {
      v: specVersion, task: 'transcribe',
      signalKey: vocalSignalKey,
      signalKind: (vocalSha || vocalKey) ? 'vocal' : 'mix',
      language: language || 'auto',
      lyrics: lyrics || '', pitch: options.pitch !== false,
      engine: modelPaths.transcribeKey ?? 'default',
    }
    fps.transcribe = hashJson(specs.transcribe)
  }
  if (tasks.includes('score')) {
    specs.score = {
      v: specVersion, task: 'score',
      signalKey: vocalSignalKey,
      signalKind: (vocalSha || vocalKey) ? 'vocal' : 'mix',
      lyrics: lyrics || '',
      wordsKey: fps.transcribe ?? hashJson({ language: language || 'auto', lyrics: lyrics || '' }),
      game: modelFileStamp(modelPaths.game),
    }
    fps.score = hashJson(specs.score)
  }
  if (tasks.includes('music')) {
    specs.music = {
      v: specVersion, task: 'music',
      sourceKey: backingSourceKey,
      sourceKind: (backingSignalSha || backingKey) ? 'backing' : 'input',
      beatModel: dirModelStamp(modelPaths.music, ['logmel.onnx', 'beat_this_final0.onnx']),
    }
    fps.music = hashJson(specs.music)
  }
  if (tasks.includes('perform')) {
    specs.perform = {
      v: specVersion, task: 'perform',
      audioKey: backingSourceKey,
      audioKind: (backingSignalSha || backingKey) ? 'backing' : 'input',
      scoreSha256: scorePath ? fileSha256(scorePath) : null,
      scoreTracks: [...normTracks],
    }
    fps.perform = hashJson(specs.perform)
  }
  if (tasks.includes('coord')) {
    specs.coord = {
      v: specVersion, task: 'coord',
      sources: (sources ?? []).map((entry) => ({ sha256: fileSha256(entry.path), label: entry.label ?? null })),
      lead: Number(lead) || 0,
    }
    fps.coord = hashJson(specs.coord)
  }
  return { fps, specs, baseSha }
}

export function separationSignalHashes(dir) {
  if (!dir) return { vocalSha: null, backingSha: null }
  const manifest = readJsonSyncSafe(join(dir, 'separation.json'))
  const vocalPath = join(dir, 'stems', 'vocal.wav')
  const backingPath = join(dir, 'stems', 'backing.wav')
  const vocalSha = manifest?.vocal?.sha256 || (existsSync(vocalPath) ? fileSha256(vocalPath) : null)
  const backingSha = manifest?.backing?.sha256 || (existsSync(backingPath) ? fileSha256(backingPath) : null)
  return { vocalSha: vocalSha ?? null, backingSha: backingSha ?? null }
}

export async function scoreCoordFingerprint({ args, projectInfo, workspaceRoot }) {
  const range = args.range ?? null
  const scoreTracks = Array.isArray(args.scoreTracks) ? args.scoreTracks : (args.scoreTracks ? [String(args.scoreTracks)] : [])
  if (args.project || (projectInfo && !args.score && !args.scoreData && projectInfo.projectId)) {
    const id = args.project || projectInfo.projectId
    const info = await resolveProjectRef(workspaceRoot, id)
    // Hash only what score_coord actually analyses: voice names, instrument/drum
    // identity, and placed note pitches/timings. Gain/pan/fx/mute-independent
    // metadata changes do not invalidate a score check (muted/soloed status and
    // clip trims already flow into buildProjectScore's notes and coverage).
    const built = await buildProjectScore({ workspaceRoot, projectId: info.projectId })
    const musicalCore = {
      tracks: (built.score?.tracks ?? []).map((track) => ({
        name: track.name,
        drums: track.drums === true || track.kit === true,
        notes: track.notes ?? [],
      })),
      ignored: (built.coverage?.project?.ignored ?? built.coverage?.ignored ?? []).map((row) => row.reason ?? row),
    }
    return hashJson({ task: 'score_coord', kind: 'project', projectId: info.projectId, scoreCoreHash: hashJson(musicalCore), scoreTracks, range })
  }
  if (args.score) {
    const p = isAbsolute(args.score) ? args.score : resolve(workspaceRoot, args.score)
    return hashJson({ task: 'score_coord', kind: 'score', scoreSha256: fileSha256(p), scoreTracks, range })
  }
  if (args.scoreDataSha256 && !args.scoreData) {
    return hashJson({ task: 'score_coord', kind: 'scoreData', dataSha256: args.scoreDataSha256, scoreTracks, range })
  }
  return hashJson({ task: 'score_coord', kind: 'scoreData', dataSha256: hashJson(args.scoreData), scoreTracks, range })
}

// ---------------------------------------------------------------------------
// Index persistence and scanning
// ---------------------------------------------------------------------------

export function emptyIndex() {
  return { version: EARS_INDEX_VERSION, entries: [], links: [] }
}

export async function readIndex(workspaceRoot) {
  try {
    const raw = JSON.parse(await readFile(earsIndexPath(workspaceRoot), 'utf8'))
    if (!raw || !Array.isArray(raw.entries)) return emptyIndex()
    return { ...raw, links: Array.isArray(raw.links) ? raw.links : [] }
  } catch {
    return emptyIndex()
  }
}

let indexQueue = Promise.resolve()
async function withIndexWrite(workspaceRoot, mutate) {
  const run = indexQueue.then(async () => {
    const index = await readIndex(workspaceRoot)
    const next = mutate(index) ?? index
    next.version = EARS_INDEX_VERSION
    const target = earsIndexPath(workspaceRoot)
    await mkdir(dirname(target), { recursive: true })
    const temporary = `${target}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    await rename(temporary, target)
    return next
  })
  indexQueue = run.then(() => {}, () => {})
  return run
}

export function relativeCatalogPath(workspaceRoot, path) {
  if (!path) return null
  return normPath(relative(resolve(workspaceRoot), resolve(path)))
}

function resolveCatalogPath(workspaceRoot, relOrAbs) {
  if (!relOrAbs) return null
  return isAbsolute(relOrAbs) ? resolve(relOrAbs) : resolve(workspaceRoot, relOrAbs)
}

/**
 * Enrich an entry with the exact source-file fingerprints each recorded task
 * actually read (from the task's own JSON manifest or worker result), so a
 * later `history` query by projectId can verify them even when `input` was not
 * supplied to the query.
 */
export function enrichEntrySourceFingerprints(workspaceRoot, entry, { fresh = false } = {}) {
  const clean = { ...entry }
  const sourceHashes = { ...(entry.sourceHashes ?? {}) }
  const resolveP = (p) => {
    if (!p) return null
    const abs = isAbsolute(p) ? resolve(p) : resolve(workspaceRoot, p)
    return isInsideOrEqual(resolve(workspaceRoot), abs) ? abs : null
  }
  const recordHash = (p, expectedHash = null) => {
    const abs = resolveP(p)
    if (!abs) return null
    const rel = relativeCatalogPath(workspaceRoot, abs)
    if (expectedHash) sourceHashes[rel] = expectedHash
    else if (!sourceHashes[rel] || fresh) sourceHashes[rel] = fileSha256(abs)
    return rel
  }

  // The main entry source (input recording / material) if recorded.
  const mainRel = clean.source?.path ? relativeCatalogPath(workspaceRoot, clean.source.path) : null
  if (mainRel && clean.source.sha256) sourceHashes[mainRel] = clean.source.sha256
  if (clean.analysisSha256 && clean.analysisPath) {
    const relA = relativeCatalogPath(workspaceRoot, clean.analysisPath)
    if (relA) clean.analysisPath = relA
  }
  if (clean.scorePath) {
    const rel = recordHash(clean.scorePath, fresh ? null : (clean.scoreSha256 ?? null))
    if (rel) clean.scoreSha256 = fresh ? (sourceHashes[rel] ?? clean.scoreSha256) : (clean.scoreSha256 ?? sourceHashes[rel])
  }

  // Read per-task manifests from the actual task directories (handles merged
  // bundles where taskDirs points at another folder's products).
  const taskDirs = clean.taskDirs ?? {}
  const taskDir = (task) => {
    const override = taskDirs[task]
    if (override) return isAbsolute(override) ? resolve(override) : resolve(workspaceRoot, override)
    return clean.outDir ? (isAbsolute(clean.outDir) ? resolve(clean.outDir) : resolve(workspaceRoot, clean.outDir)) : null
  }

  // Coord: coord.json.sources[] holds { label, path } for every compared part.
  if (clean.tasks?.includes('coord')) {
    const dir = taskDir('coord')
    const raw = dir ? readJsonSyncSafe(join(dir, 'coord.json')) : null
    const srcEntries = Array.isArray(raw?.sources) ? raw.sources : []
    const priorCoord = Array.isArray(entry.coordSources) ? entry.coordSources : []
    const list = srcEntries.map((item) => {
      const p = item?.path ?? null
      const abs = resolveP(p)
      const rel = p ? relativeCatalogPath(workspaceRoot, abs) : null
      const priorMatch = priorCoord.find((s) => s.path === rel)
      const priorSha = (!fresh && priorMatch?.sha256) ? priorMatch.sha256 : null
      const recorded = priorSha ?? recordHash(p)
      const sha = priorSha ?? (fresh || !priorMatch ? fileSha256(abs) : (sourceHashes[rel] ?? priorMatch.sha256))
      return { label: item?.label ?? null, path: rel ?? (p ? normPath(p) : null), sha256: sha ?? (abs && (!priorSha) ? fileSha256(abs) : null) }
    }).filter((s) => s.path)
    if (list.length) clean.coordSources = list
    else if (Array.isArray(entry.requestArgs?.sources)) {
      const fallback = entry.requestArgs.sources.map((s) => {
        const abs = resolveP(s.path ?? s)
        const rel = abs ? recordHash(abs) : null
        return { label: s.label ?? null, path: rel, sha256: rel ? sourceHashes[rel] : null }
      }).filter((s) => s.path)
      if (fallback.length) clean.coordSources = mergeByPath(clean.coordSources, fallback)
    }
  }

  // Perform: perform.json.audio.path is the exact audio checked (may be backing).
  if (clean.tasks?.includes('perform')) {
    const dir = taskDir('perform')
    const raw = dir ? readJsonSyncSafe(join(dir, 'perform.json')) : null
    const audioPath = raw?.audio?.path ?? null
    const absAudio = resolveP(audioPath)
    const audioRel = audioPath ? (recordHash(absAudio) ?? (audioPath ? normPath(audioPath) : null)) : null
    const scoreFile = raw?.score?.path ?? clean.scorePath ?? null
    const scoreAbs = resolveP(scoreFile)
    const scoreRel = scoreFile ? (recordHash(scoreAbs) ?? (scoreFile ? normPath(scoreFile) : null)) : null
    const priorPs = entry.performSource ?? null
    const audioSha = (!fresh && priorPs?.audioSha256 && priorPs.audioPath === audioRel)
      ? priorPs.audioSha256
      : (audioRel ? fileSha256(absAudio) : null)
    const scoreSha = (!fresh && priorPs?.scoreSha256 && priorPs.scorePath === scoreRel)
      ? priorPs.scoreSha256
      : (scoreRel ? (scoreAbs ? fileSha256(scoreAbs) : null) : null)
    if (audioRel || scoreRel) {
      clean.performSource = { audioPath: audioRel, audioSha256: audioSha, scorePath: scoreRel, scoreSha256: scoreSha }
      if (audioRel && audioSha) sourceHashes[audioRel] = audioSha
      if (scoreRel && scoreSha) sourceHashes[scoreRel] = scoreSha
    }
  }

  // Separate: separation.json records the original input path + sha256.
  if (clean.tasks?.includes('separate')) {
    const dir = taskDir('separate')
    const manifest = dir ? readJsonSyncSafe(join(dir, 'separation.json')) : null
    if (manifest?.input?.path) {
      const absIn = resolveP(manifest.input.path)
      const relIn = recordHash(absIn)
      if (relIn) clean.separationInput = { path: relIn, sha256: manifest.input.sha256 ?? sourceHashes[relIn] ?? null }
    }
  }

  // Transcribe: words.meta.json records the analysis signal path + sha256.
  if (clean.tasks?.includes('transcribe')) {
    const dir = taskDir('transcribe')
    const meta = dir ? readJsonSyncSafe(join(dir, 'words.meta.json')) : null
    const signalPath = meta?.analysis?.path
    if (signalPath) {
      const absSig = resolveP(signalPath)
      const relSig = recordHash(absSig)
      clean.transcribeSignal = {
        path: relSig ?? normPath(signalPath),
        sha256: meta.analysis.sha256 ?? (absSig ? fileSha256(absSig) : null),
        sourceSha256: meta.analysis.sourceSha256 ?? null,
      }
    }
  }

  // Music: music.json.source.path/sha256 is the exact audio (often backing).
  if (clean.tasks?.includes('music')) {
    const dir = taskDir('music')
    const raw = dir ? readJsonSyncSafe(join(dir, 'music.json')) : null
    const mPath = raw?.source?.path
    if (mPath) {
      const absM = resolveP(mPath)
      const relM = recordHash(absM)
      clean.musicSource = {
        path: relM ?? normPath(mPath),
        sha256: raw.source.sha256 ?? (absM ? fileSha256(absM) : null),
      }
    }
  }

  clean.sourceHashes = sourceHashes
  return clean
}

export async function recordIndexEntry(workspaceRoot, entry) {
  const enriched = enrichEntrySourceFingerprints(workspaceRoot, entry, { fresh: true })
  return withIndexWrite(workspaceRoot, (index) => {
    const now = new Date().toISOString()
    const clean = {
      ...enriched,
      outDir: relativeCatalogPath(workspaceRoot, entry.outDir) ?? entry.outDir,
      dir: relativeCatalogPath(workspaceRoot, entry.dir ?? entry.outDir),
      updatedAt: now,
      createdAt: entry.createdAt ?? now,
    }
    const idx = index.entries.findIndex((row) => row.id === clean.id || (clean.runKey && row.runKey === clean.runKey) || (row.outDir === clean.outDir))
    if (idx >= 0) {
      const prior = index.entries[idx]
      if (prior.tasks?.length && clean.tasks) {
        const newTasks = new Set(clean.tasks)
        clean.tasks = [...new Set([...prior.tasks, ...clean.tasks])]
        clean.taskDirs = { ...(prior.taskDirs ?? {}), ...(clean.taskDirs ?? {}) }
        clean.fingerprints = { ...(prior.fingerprints ?? {}), ...(clean.fingerprints ?? {}) }
        clean.earsJob = clean.earsJob ?? prior.earsJob ?? null
        if (prior.status === 'ok' && clean.status === 'failed' && prior.tasks.length) clean.status = 'ok'
        clean.scoreSha256 = newTasks.has('perform') ? (enriched.scoreSha256 ?? null) : (prior.scoreSha256 ?? clean.scoreSha256)
        if (newTasks.has('coord') && enriched.coordSources) clean.coordSources = enriched.coordSources
        else clean.coordSources = clean.coordSources ?? prior.coordSources ?? null
        if (newTasks.has('perform')) clean.performSource = enriched.performSource ?? prior.performSource
        else clean.performSource = clean.performSource ?? prior.performSource
        if (newTasks.has('separate')) clean.separationInput = enriched.separationInput ?? prior.separationInput
        else clean.separationInput = clean.separationInput ?? prior.separationInput
        if (newTasks.has('transcribe')) clean.transcribeSignal = enriched.transcribeSignal ?? prior.transcribeSignal
        else clean.transcribeSignal = clean.transcribeSignal ?? prior.transcribeSignal
        if (newTasks.has('music')) clean.musicSource = enriched.musicSource ?? prior.musicSource
        else clean.musicSource = clean.musicSource ?? prior.musicSource
      }
      clean.sourceHashes = { ...(prior.sourceHashes ?? {}), ...(clean.sourceHashes ?? {}) }
      clean.projectIds = [...new Set([...(prior.projectIds ?? []), ...(clean.projectIds ?? [])])]
      clean.linkedProjectIds = [...new Set([...(prior.linkedProjectIds ?? []), ...(clean.linkedProjectIds ?? [])])]
      index.entries[idx] = { ...prior, ...clean }
    } else index.entries.push(clean)
    if (index.entries.length > 2000) index.entries = index.entries.slice(-2000)
    for (const link of entry.links ?? []) addLinkToIndex(index, link)
    return index
  })
}

function addLinkToIndex(index, link) {
  if (!link?.projectId) return
  const existing = index.links.find((row) => row.projectId === link.projectId
    && (link.sourceSha256 ? row.sourceSha256 === link.sourceSha256 : row.sourcePath === link.sourcePath))
  if (existing) existing.lastSeenAt = new Date().toISOString()
  else index.links.push({ ...link, lastSeenAt: new Date().toISOString() })
}

export async function recordSourceProjectLink(workspaceRoot, { projectId, sourcePath, sourceSha256 }) {
  if (!projectId || (!sourcePath && !sourceSha256)) return
  await withIndexWrite(workspaceRoot, (index) => {
    addLinkToIndex(index, {
      projectId,
      sourcePath: sourcePath ? relativeCatalogPath(workspaceRoot, sourcePath) : null,
      sourceSha256: sourceSha256 ?? null,
    })
    return index
  })
}

async function readJsonSafe(path) {
  try {
    const text = await readFile(path, 'utf8')
    return JSON.parse(text)
  } catch {
    return null
  }
}

export function readJsonSyncSafe(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/** Files in a candidate job folder that prove a task left usable products. */
export const TASK_PRODUCT_FILES = {
  separate: ['stems/vocal.wav', 'stems/backing.wav'],
  transcribe: ['words.json'],
  score: ['score.json'],
  music: ['music.json'],
  perform: ['perform.json'],
  coord: ['coord.json'],
  checkup: ['checkup.json'],
  score_coord: ['score-coord.json'],
}

export function productsPresent(dir, task, products = null) {
  if (!dir) return false
  if (task === 'separate') {
    const vocal = products?.stems?.vocal ?? join(dir, 'stems', 'vocal.wav')
    const backing = products?.stems?.backing ?? join(dir, 'stems', 'backing.wav')
    return existsSync(vocal) && existsSync(backing)
  }
  if (task === 'transcribe') {
    const words = products?.words && existsSync(products.words) ? products.words : join(dir, 'words.json')
    const doc = readJsonSyncSafe(words)
    return Boolean(doc && Array.isArray(doc.words))
  }
  if (task === 'score') {
    return Boolean(readJsonSyncSafe(join(dir, 'score.json'))?.notes?.length)
  }
  if (task === 'music') {
    return Boolean(readMusicDetail(dir))
  }
  if (task === 'perform') {
    return Boolean(readPerformDetail(dir))
  }
  if (task === 'coord') {
    return Boolean(readCoordDetail(dir))
  }
  if (task === 'checkup') {
    const data = readJsonSyncSafe(join(dir, 'checkup.json'))
    return Boolean(data && data.version === CHECKUP_VERSION)
  }
  if (task === 'score_coord') {
    const data = readJsonSyncSafe(join(dir, 'score-coord.json'))
    return Boolean(data && (data.schema === SCORE_COORD_SCHEMA || data.summary))
  }
  return false
}

/**
 * Compute a checkup's exact fingerprint + requestKey WITHOUT rendering audio.
 * Two requests share a key only when the project arrangement (clips, trims,
 * gainDb, pan, fades, fx, mute/solo, master fader/fx), materials bytes, selection
 * and range/compare options match.
 */
export async function computeCheckupKey({ workspaceRoot, input = null, project = null, range = null, compareWith = null, tracks = [], clips = [], materials = [], ffmpeg = null }) {
  const compareArg = compareWith && typeof compareWith === 'object' ? compareWith : null
  const main = await describeSource({
    workspaceRoot,
    input: input || undefined,
    project: project || undefined,
    tracks, clips, materials,
    ffmpeg,
  })
  let other = null
  if (compareArg && (compareArg.input || compareArg.project)) {
    other = await describeSource({
      workspaceRoot,
      input: compareArg.input || undefined,
      project: compareArg.project || undefined,
      tracks: compareArg.tracks ?? tracks,
      clips: compareArg.clips ?? [],
      materials: compareArg.materials ?? [],
      role: 'compare',
      ffmpeg,
    })
  }
  // Ignore draft presence/modifiedAt timestamps when comparing content identity:
  // fingerprintOf's arrangementHash already covers all audible saved project
  // changes, and file size/mtime covers audio bytes.
  const normSide = (side) => ({
    origin: side.origin, timeOrigin: side.timeOrigin,
    projectId: side.project?.id ?? null,
    arrangementHash: side.sourceVersion?.arrangementHash ?? null,
    materials: side.sourceVersion?.materials ?? null,
    file: side.sourceVersion?.kind === 'file' ? { path: side.sourceVersion.path, size: side.sourceVersion.size, mtimeMs: side.sourceVersion.mtimeMs } : null,
    materialId: side.sourceVersion?.materialId ?? null,
    material: side.sourceVersion?.kind === 'material' ? { path: side.sourceVersion.path, size: side.sourceVersion.size, mtimeMs: side.sourceVersion.mtimeMs } : null,
    selection: side.project?.selection ?? null,
  })
  const fingerprint = fingerprintOf([main, ...(other ? [other] : [])])
  const mainRange = validateRangeEarly(range, main.totalDurationSec)
  const otherRange = other ? validateRangeEarly(compareArg?.range ?? null, other.totalDurationSec) : null
  const requestKey = requestKeyOf({
    fingerprint,
    mainRange,
    otherRange,
    compare: other ? {
      origin: other.origin, projectId: other.project?.id ?? null,
      materialId: other.material?.id ?? null,
      path: other.sourceVersion?.path ?? null,
      label: other.label,
    } : null,
  })
  return { fingerprint, requestKey, mainDurationSec: main.totalDurationSec }
}

export async function materialLabelInProject(workspaceRoot, projectId, inputPath) {
  if (!projectId || !inputPath) return null
  try {
    const index = await readMaterialIndex(workspaceRoot, projectId)
    const abs = resolve(inputPath).toLowerCase()
    const hit = (index.materials ?? []).find((m) => resolve(join(projectDir(workspaceRoot, projectId), 'materials', basename(m.file))).toLowerCase() === abs)
    return hit ? (hit.label || hit.file || null) : null
  } catch {
    return null
  }
}

/** If all given source files belong to one and the same saved project, return its id; otherwise null (never guess). */
export async function commonProjectIdOfSources(workspaceRoot, sourcePaths) {
  if (!sourcePaths?.length) return null
  const ids = []
  for (const p of sourcePaths) {
    const id = await attributeProjectFromPath(workspaceRoot, p)
    if (!id) return null
    ids.push(id)
  }
  const uniq = [...new Set(ids)]
  return uniq.length === 1 ? uniq[0] : null
}

export function entryTaskDir(entry, task, workspaceRoot) {
  // A merged package may store a pointer to another folder for one task's products.
  const override = entry.taskDirs?.[task]
  if (override) return resolveCatalogPath(workspaceRoot, override)
  return resolveCatalogPath(workspaceRoot, entry.outDir ?? entry.dir)
}

/**
 * Scan legacy flat folders `.anyaudio/ears/<name>/` without modifying them.
 */
export async function listLegacyEntries(workspaceRoot) {
  const root = earsCatalogRoot(workspaceRoot)
  let dirents = []
  try {
    dirents = await readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const rows = []
  for (const entry of dirents) {
    if (!entry.isDirectory() || RESERVED_TOP.has(entry.name) || entry.name.startsWith('.')) continue
    const dir = join(root, entry.name)
    if (existsSync(join(dir, '.ears-bundle'))) continue
    let tasks = []
    let createdAt = null
    try {
      createdAt = statSync(dir).mtime.toISOString()
    } catch {}
    for (const [task, files] of Object.entries(TASK_PRODUCT_FILES)) {
      if (task === 'separate' && (existsSync(join(dir, 'stems', 'vocal.wav')) || existsSync(join(dir, 'separation.json')))) tasks.push(task)
      else if (task !== 'separate' && files.some((f) => existsSync(join(dir, f)))) tasks.push(task)
    }
    const resultDoc = readJsonSyncSafe(join(dir, 'result.json'))
    if (!tasks.length) continue
    const sepManifest = readJsonSyncSafe(join(dir, 'separation.json'))
    const wordsMeta = readJsonSyncSafe(join(dir, 'words.meta.json'))
    const checkup = readJsonSyncSafe(join(dir, 'checkup.json'))
    rows.push({
      id: `legacy-${entry.name}`,
      legacy: true,
      status: resultDoc?.ok === false ? 'failed' : 'ok',
      tasks,
      category: taskCategoryOf(tasks),
      outDir: relativeCatalogPath(workspaceRoot, dir),
      dir: relativeCatalogPath(workspaceRoot, dir),
      createdAt,
      updatedAt: createdAt,
      source: sepManifest?.input
        ? { path: sepManifest.input.path, name: sepManifest.input.name, sha256: sepManifest.input.sha256, size: sepManifest.input.size }
        : null,
      projectIds: checkup?.analysis?.project?.id ? [checkup.analysis.project.id] : [],
      fingerprints: wordsMeta?.analysis?.sha256 ? { transcribeSignalSha256: wordsMeta.analysis.sha256 } : {},
      legacyInfo: {
        hasManifest: Boolean(sepManifest),
        passes: sepManifest?.separation?.passes ?? null,
        modelPath: sepManifest?.separation?.model?.path ?? null,
        musicSchema: readJsonSyncSafe(join(dir, 'music.json'))?.schema ?? null,
        checkupRequestKey: checkup?.requestKey ?? null,
        checkupFingerprint: checkup?.fingerprint ?? null,
      },
      error: resultDoc?.ok === false ? { code: resultDoc.code, message: resultDoc.error } : null,
    })
  }
  return rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
}

/**
 * Find completed runs that can supply each requested task's fingerprint.
 * Only non-failed entries with intact product files on disk qualify.
 */
export async function findReusableByFingerprint(workspaceRoot, { tasks, fingerprints, expectedSourceSha = null, expectedSignals = null }) {
  const index = await readIndex(workspaceRoot)
  const ordered = [...index.entries]
    .filter((entry) => entry.status === 'ok')
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  const found = {}
  const foundDirs = {}
  for (const task of tasks) {
    const fp = fingerprints?.[task]
    if (!fp) continue
    for (const entry of ordered) {
      if (!entry.tasks?.includes(task)) continue
      if (entry.fingerprints?.[task] !== fp) continue
      const taskDir = entryTaskDir(entry, task, workspaceRoot)
      if (!productsPresent(taskDir, task)) continue
      // Never auto-reuse saved assets when their original source recording is
      // no longer at the recorded path or its bytes changed (explicit only).
      if (entry.source?.path) {
        const absSrc = resolveCatalogPath(workspaceRoot, entry.source.path)
        if (!existsSync(absSrc)) continue
        if (entry.source.sha256 && fileSha256(absSrc) !== entry.source.sha256) continue
        if (expectedSourceSha && entry.source.sha256 && expectedSourceSha !== entry.source.sha256) continue
      }
      if (task === 'separate' && !separateProductsMatchEntry(taskDir, entry, workspaceRoot, expectedSourceSha)) continue
      if (expectedSignals && !reusableSignalMatches(workspaceRoot, entry, taskDir, task, expectedSignals[task])) continue
      found[task] = entry
      foundDirs[task] = taskDir
      break
    }
  }
  return { found, foundDirs }
}

// Cross-check the signal recorded inside a product with the signal this run
// plans to feed that task. Legacy entries without signal evidence never pass.
function vocalShaOfManifestIn(dir) {
  return readJsonSyncSafe(join(dir, 'separation.json'))?.vocal?.sha256 ?? null
}

function reusableSignalMatches(workspaceRoot, entry, taskDir, task, expected) {
  if (!expected || typeof expected !== 'object') return true
  const baseSepDir = entryTaskDir(entry, 'separate', workspaceRoot)
  if (task === 'transcribe') {
    const meta = readJsonSyncSafe(join(taskDir, 'words.meta.json'))
    const actual = meta?.analysis?.sha256
    if (!actual) return false
    if (expected.sha256) return actual === expected.sha256
    if (expected.kind === 'vocal') {
      // New separation not on disk yet: the words must have been heard from a
      // verified vocal of this exact source (not the decoded mix).
      return meta?.analysis?.kind !== 'mix' && Boolean(vocalShaOfManifestIn(taskDir) === actual || vocalShaOfManifestIn(baseSepDir) === actual || meta?.analysis?.sourceSha256)
        && meta?.analysis?.path && /vocal\.wav$/i.test(String(meta.analysis.path))
    }
    if (expected.kind === 'mix') {
      const mainSha = entry.source?.sha256
      return Boolean(mainSha && actual === mainSha)
    }
    return false
  }
  if (task === 'score') {
    const doc = readJsonSyncSafe(join(taskDir, 'score.json'))
    const report = readJsonSyncSafe(join(taskDir, 'report.json'))
    const wordsMeta = readJsonSyncSafe(join(taskDir, 'words.meta.json'))
    const kind = report?.analysis?.kind ?? doc?.meta?.analysis?.kind
    const actual = wordsMeta?.analysis?.sha256 ?? report?.analysis?.sha256 ?? doc?.meta?.analysis?.sha256
    if (expected.kind === 'mix') {
      if (kind && kind !== 'mix') return false
      const mainSha = entry.source?.sha256
      if (actual) return Boolean(mainSha && actual === mainSha)
      return false
    }
    if (kind && kind !== 'vocal') return false
    if (!actual) return false
    if (expected.sha256) return actual === expected.sha256
    if (vocalShaOfManifestIn(taskDir) === actual || vocalShaOfManifestIn(baseSepDir) === actual) return true
    // The transcript metadata beside the score proves a vocal signal was read.
    return Boolean(wordsMeta?.analysis?.kind === 'vocal' && wordsMeta?.analysis?.sha256 === actual)
  }
  if (task === 'music') {
    const detail = readMusicDetail(taskDir)
    if (!detail?.source?.sha256 || !detail?.source?.kind) return false
    if (expected.kind && detail.source.kind !== expected.kind) return false
    if (expected.sha256) return detail.source.sha256 === expected.sha256
    if (expected.kind === 'backing') {
      return readJsonSyncSafe(join(taskDir, 'separation.json'))?.backing?.sha256 === detail.source.sha256
        || readJsonSyncSafe(join(baseSepDir, 'separation.json'))?.backing?.sha256 === detail.source.sha256
    }
    const mainSha = entry.source?.sha256
    return Boolean(mainSha && detail.source.sha256 === mainSha)
  }
  if (task === 'perform') {
    const detail = readPerformDetail(taskDir)
    const audioPath = detail?.audio?.path
    if (!audioPath || !existsSync(audioPath)) return false
    const actualSha = detail.audio.sha256 || fileSha256(audioPath)
    if (expected.kind && detail.audio.kind && detail.audio.kind !== expected.kind) return false
    if (expected.sha256) return actualSha === expected.sha256
    if (expected.kind === 'backing') {
      return readJsonSyncSafe(join(taskDir, 'separation.json'))?.backing?.sha256 === actualSha
        || readJsonSyncSafe(join(baseSepDir, 'separation.json'))?.backing?.sha256 === actualSha
    }
    const mainSha = entry.source?.sha256
    return Boolean(mainSha && actualSha === mainSha)
  }
  return true
}

function separateProductsMatchEntry(taskDir, entry, workspaceRoot, expectedSourceSha = null) {
  const manifest = readJsonSyncSafe(join(taskDir, 'separation.json'))
  const expectedSha = expectedSourceSha || entry.source?.sha256
  if (manifest?.input?.sha256 && expectedSha) return manifest.input.sha256 === expectedSha
  return !expectedSourceSha || entry.source?.sha256 === expectedSourceSha
}
// Exposed for diagnostics and tests.
export function __debugMatchEntry(workspaceRoot, entry, task, fp) {
  const taskDir = entryTaskDir(entry, task, workspaceRoot)
  return { taskDir, hasTask: Boolean(entry.tasks?.includes(task)), fpMatch: entry.fingerprints?.[task] === fp, prod: productsPresent(taskDir, task), sepOk: task === 'separate' ? separateProductsMatchEntry(taskDir, entry, workspaceRoot) : true }
}

/**
 * Given candidate reuse directories, build a worker `reuse` map and figure out
 * which tasks still need to run. Every supplied directory is re-verified here.
 */
export function resolveWorkerReuse({ tasks, foundDirs, workspaceRoot }) {
  const reuse = {}
  const reusedProducts = {}
  const mergedTaskDirs = {}
  const remaining = []
  for (const task of tasks) {
    const dir = foundDirs[task]
    if (!dir) {
      remaining.push(task)
      continue
    }
    mergedTaskDirs[task] = relativeCatalogPath(workspaceRoot, dir)
    if (task === 'separate') {
      reuse.separate = dir
      reusedProducts.stems = {
        vocal: join(dir, 'stems', 'vocal.wav'),
        backing: join(dir, 'stems', 'backing.wav'),
        info: join(dir, 'stems', 'info.json'),
        reused: true,
        shared: true,
      }
    } else if (task === 'transcribe') {
      reuse.transcribe = dir
      const doc = readJsonSyncSafe(join(dir, 'words.json'))
      reusedProducts.words = join(dir, 'words.json')
      reusedProducts.__transcribeInfo = {
        words: doc?.words ?? [],
        language: doc?.language ?? null,
        transcribe: doc?.engine ? {
          engine: doc.engine, compliant: doc.compliant !== false, language: doc.language ?? null, note: '跨任务复用已核验听写',
        } : null,
      }
    } else if (task === 'score') {
      reuse.score = dir
      reusedProducts.score = join(dir, 'score.json')
      reusedProducts.report = existsSync(join(dir, 'report.json')) ? join(dir, 'report.json') : undefined
      reusedProducts.singingNotes = existsSync(join(dir, 'singing_notes.json')) ? join(dir, 'singing_notes.json') : undefined
      reusedProducts.notes = existsSync(join(dir, 'notes.json')) ? join(dir, 'notes.json') : undefined
    } else if (task === 'music') {
      reuse.music = dir
      reusedProducts.music = join(dir, 'music.json')
    } else if (task === 'perform') {
      reuse.perform = dir
      reusedProducts.perform = join(dir, 'perform.json')
    } else if (task === 'coord') {
      reuse.coord = dir
      reusedProducts.coord = join(dir, 'coord.json')
    }
  }
  if (reusedProducts.stems) {
    reusedProducts.__reuse = { separation: 'reused-separation' }
  }
  return { reuse, reusedProducts, mergedTaskDirs, remaining }
}

/**
 * Reuse stems or words from other directories when only part of a pipeline is
 * requested. Returns a worker `reuse` map for the dirs whose fingerprints match
 * tasks that are upstream of (or part of) this run.
 */
export async function findUpstreamReuse(workspaceRoot, { upstreamFingerprints = {} }) {
  const tasks = Object.keys(upstreamFingerprints).filter((t) => upstreamFingerprints[t])
  if (!tasks.length) return { foundDirs: {}, found: {} }
  const { found, foundDirs } = await findReusableByFingerprint(workspaceRoot, {
    tasks,
    fingerprints: upstreamFingerprints,
  })
  return { found, foundDirs }
}

// ---------------------------------------------------------------------------
// History query + per-task validity
// ---------------------------------------------------------------------------

function rangeText(workspaceRoot, target) {
  return relativeCatalogPath(workspaceRoot, target) ?? target
}

function resolveWorkspaceRef(workspaceRoot, pathOrRel) {
  if (!pathOrRel) return null
  return isAbsolute(pathOrRel) ? resolve(pathOrRel) : resolve(workspaceRoot, pathOrRel)
}

function shortFileLabel(path) {
  return path ? basename(path) : '文件'
}

/**
 * Compare recorded file hashes against what is on disk right now.
 * Returns { changed: [...], missing: [...] } entries like { path, label }.
 */
function compareRecordedHashes(workspaceRoot, pairs) {
  const changed = []
  const missing = []
  const seen = new Set()
  for (const [pathOrRel, expectedSha] of pairs) {
    if (!pathOrRel || !expectedSha) continue
    const abs = resolveWorkspaceRef(workspaceRoot, pathOrRel)
    const key = abs.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const item = { path: rangeText(workspaceRoot, abs), name: shortFileLabel(abs) }
    if (!existsSync(abs)) missing.push(item)
    else if (fileSha256(abs) !== expectedSha) changed.push(item)
  }
  return { changed, missing }
}

function modifiedAfterReport(workspaceRoot, sourcePaths, reportPath) {
  try {
    if (!existsSync(reportPath)) return []
    const reportMtime = statSync(reportPath).mtimeMs
    const later = []
    const seen = new Set()
    for (const p of sourcePaths) {
      const abs = resolveWorkspaceRef(workspaceRoot, p)
      if (!abs || seen.has(abs.toLowerCase()) || !existsSync(abs)) continue
      seen.add(abs.toLowerCase())
      if (statSync(abs).mtimeMs > reportMtime + 2000) later.push({ path: rangeText(workspaceRoot, abs), name: shortFileLabel(abs) })
    }
    return later
  } catch {
    return []
  }
}

function staleMissingMessage(prefix, check, filesField = 'products') {
  const parts = []
  if (check.missing.length) parts.push(`源文件已缺失：${check.missing.map((m) => m.name).join('、')}`)
  if (check.changed.length) parts.push(`源文件内容已变化：${check.changed.map((m) => m.name).join('、')}`)
  return `${prefix}（${parts.join('；')}），旧报告不能再用`
}

async function validateTaskInEntry({ workspaceRoot, entry, task, currentSourceSha = null, currentCheckup = null }) {
  const dir = entryTaskDir(entry, task, workspaceRoot)
  const label = TASK_CATEGORY_LABEL[task] ?? task
  const base = { task, label, dir: rangeText(workspaceRoot, dir), products: {} }
  const finish = (status, usable, reason, extra = {}) => ({
    ...base, status, usable, reason, ...extra,
  })
  if (entry.status === 'failed' || entry.status === 'incomplete') {
    const wholeFailed = entry.status === 'failed' && entry.failedTask === task
    if (wholeFailed) return finish('failed', false, `本次运行失败（${entry.error?.code ?? '未知错误'}），不可当作成功结果复用`, { error: entry.error })
  }

  // separate / transcribe / score are self-contained saved assets: once their
  // product files exist and are intact they can always be explicitly used
  // (taken by outDir / earsJob for singing). If the original recording or vocal
  // signal is moved, deleted or changed they are only marked non-auto-reusable
  // and source-unverified — never offered as an automatic analysis of new audio.
  // Verification reports (music, perform, coord, checkup) still fail on lost sources.
  const mainInputPairs = entry.source?.path && entry.source?.sha256 ? [[entry.source.path, entry.source.sha256]] : []
  if (['music', 'perform'].includes(task) && mainInputPairs.length) {
    const check = compareRecordedHashes(workspaceRoot, mainInputPairs)
    if (check.missing.length || check.changed.length) {
      return finish(check.missing.length && !check.changed.length ? 'missing' : 'stale', false,
        staleMissingMessage('任务原始输入音频已不可用', check), { affectedFiles: { missing: check.missing, changed: check.changed } })
    }
  }

  if (task === 'separate') {
    const manifest = readJsonSyncSafe(join(dir, 'separation.json'))
    const vPath = join(dir, 'stems', 'vocal.wav')
    const bPath = join(dir, 'stems', 'backing.wav')
    if (!existsSync(vPath)) return finish('missing', false, '人声分轨文件已不存在，分轨成果不完整')
    const backingExists = existsSync(bPath)
    const paths = { vocal: rangeText(workspaceRoot, vPath), backing: backingExists ? rangeText(workspaceRoot, bPath) : null }
    if (!manifest) {
      const srcLost = entry.source?.path && !existsSync(resolveWorkspaceRef(workspaceRoot, entry.source.path))
      const srcChanged = entry.source?.sha256 && existsSync(resolveWorkspaceRef(workspaceRoot, entry.source.path))
        && fileSha256(resolveWorkspaceRef(workspaceRoot, entry.source.path)) !== entry.source.sha256
      if (srcLost || srcChanged) {
        return finish('source-unverified', true, `分轨文件已保存可显式取用（无内容清单），但${srcLost ? '原音频已移动或删除' : '原音频内容已变化'}，原音频无法核实；不会自动复用为新音频的分轨`, {
          products: paths, legacy: true, sourceVerified: false, autoReusable: false,
        })
      }
      return finish('legacy-unverified', true, '旧版分轨没有内容清单记录；分轨文件已保存可显式取用，原音频当前仍在', { products: paths, legacy: true, sourceVerified: false, autoReusable: false })
    }
    // The separated stems themselves must be intact (not replaced on disk).
    const stemPairs = []
    if (manifest.vocal?.sha256) stemPairs.push([vPath, manifest.vocal.sha256])
    if (manifest.backing?.sha256 && backingExists) stemPairs.push([bPath, manifest.backing.sha256])
    const sCheck = compareRecordedHashes(workspaceRoot, stemPairs)
    if (sCheck.missing.length || sCheck.changed.length) {
      return finish(sCheck.missing.length ? 'missing' : 'stale', false, `分轨成果文件本身已被改动或缺失（${[...sCheck.missing, ...sCheck.changed].map((m) => m.name).join('、')}），不可直接使用`, { products: paths, autoReusable: false })
    }

    // Original source check: decides autoReusable + sourceVerified only.
    const srcProblems = []
    if (manifest.input?.path) {
      const absIn = resolve(manifest.input.path)
      if (!existsSync(absIn)) srcProblems.push(`原音频已移动或删除：${shortFileLabel(absIn)}`)
      else if (manifest.input.sha256 && fileSha256(absIn) !== manifest.input.sha256) srcProblems.push(`原音频内容已变化：${shortFileLabel(absIn)}`)
    }
    if (entry.source?.path && !existsSync(resolveWorkspaceRef(workspaceRoot, entry.source.path))) {
      srcProblems.push('登记的原音频路径已不存在')
    }
    const sourceOk = srcProblems.length === 0
    if (!sourceOk) {
      return finish('source-unverified', true, `分轨成果完整可显式取用（伴奏${backingExists ? '也在' : '缺失'}），但原音频无法核实（${srcProblems.join('；')}），不会自动当成当前音频的分析结果`, {
        products: paths, sourceVerified: false, autoReusable: false, sourceIssue: srcProblems.join('；'),
      })
    }
    if (!backingExists) {
      return finish('partial', true, '人声还在，但伴奏文件缺失；分轨人声可显式取用', { products: paths, sourceVerified: true, autoReusable: false })
    }
    return finish('valid', true, '分轨成果与来源均已核对，可复用', { products: paths, sourceVerified: true, autoReusable: true })
  }

  if (task === 'transcribe') {
    const wordsPath = join(dir, 'words.json')
    const doc = readJsonSyncSafe(wordsPath)
    if (!doc || !Array.isArray(doc.words)) return finish('missing', false, '听写文件不存在或已损坏')
    const meta = readJsonSyncSafe(join(dir, 'words.meta.json'))
    const info = { words: rangeText(workspaceRoot, wordsPath), engine: doc.engine ?? null, count: doc.words.length }
    const legacySmall = doc.compliant === false || doc.engine === 'faster-whisper-small'
    const issues = []
    const sigSha = meta?.analysis?.sha256 ?? entry.transcribeSignal?.sha256
    const sigPath = meta?.analysis?.path ?? entry.transcribeSignal?.path
    if (sigPath) {
      const absSig = resolveWorkspaceRef(workspaceRoot, sigPath)
      if (!existsSync(absSig)) issues.push(`原分析信号已不存在：${shortFileLabel(absSig)}`)
      else if (sigSha && fileSha256(absSig) !== sigSha) issues.push(`原分析信号内容已变化：${shortFileLabel(absSig)}`)
    } else {
      issues.push('缺少记录所听信号身份的凭据')
    }
    if (entry.source?.path && !existsSync(resolveWorkspaceRef(workspaceRoot, entry.source.path))) {
      issues.push('原音频已移动或删除，无法核实')
    } else if (entry.source?.path && entry.source?.sha256 && fileSha256(resolveWorkspaceRef(workspaceRoot, entry.source.path)) !== entry.source.sha256) {
      issues.push('原音频内容已变化，与当前文件不一致')
    }
    if (currentSourceSha && sigSha && meta?.analysis?.sourceSha256 && meta.analysis.sourceSha256 !== currentSourceSha) {
      issues.push('听写对应的原音频与当前查询音频不同')
    }
    if (issues.length) {
      return finish('source-unverified', true, `听写成果完整可显式取用，但${issues.join('；')}；不会自动复用为新音频的听写`, {
        products: info, legacySmall, sourceVerified: false, autoReusable: false, sourceIssue: issues.join('；'),
      })
    }
    return finish('valid', true, legacySmall ? '听写可读（来自兼容小模型 Whisper small），来源未变' : '听写文件完整且来源已核对，可复用', { products: info, legacySmall, sourceVerified: true, autoReusable: true })
  }

  if (task === 'score') {
    const scorePath = join(dir, 'score.json')
    const doc = readJsonSyncSafe(scorePath)
    if (!doc?.notes?.length) return finish('missing', false, '谱面文件不存在或没有音符')
    const earsJobRef = entry.earsJob ?? toEarsJobRef(workspaceRoot, dir)
    const reportDoc = readJsonSyncSafe(join(dir, 'report.json'))
    const wordsMeta = readJsonSyncSafe(join(dir, 'words.meta.json'))
    const issues = []
    const sigP = wordsMeta?.analysis?.path ?? reportDoc?.analysis?.path
    const sigH = wordsMeta?.analysis?.sha256 ?? reportDoc?.analysis?.sha256
    if (sigP) {
      const absSig = resolveWorkspaceRef(workspaceRoot, sigP)
      if (!existsSync(absSig)) issues.push('原分析信号已不存在')
      else if (sigH && fileSha256(absSig) !== sigH) issues.push('原分析信号内容已变化')
    } else if (!doc?.meta?.analysis?.kind) {
      issues.push('缺少记录识谱信号来源的凭据')
    }
    if (entry.source?.path && !existsSync(resolveWorkspaceRef(workspaceRoot, entry.source.path))) {
      issues.push('原音频已移动或删除，无法核实')
    } else if (entry.source?.path && entry.source?.sha256 && fileSha256(resolveWorkspaceRef(workspaceRoot, entry.source.path)) !== entry.source.sha256) {
      issues.push('原音频内容已变化，与当前文件不一致')
    }
    const scoreInfo = { score: rangeText(workspaceRoot, scorePath), earsJob: earsJobRef }
    if (issues.length) {
      return finish('source-unverified', true, `谱面完整（${doc.notes.length} 个音）可直接用 earsJob 交 anyaudio_sing 演唱；原音频无法核实（${issues.join('；')}），不会自动复用为新音频的识谱结果`, {
        products: scoreInfo, earsJob: earsJobRef, sourceVerified: false, autoReusable: false, sourceIssue: issues.join('；'),
      })
    }
    return finish('valid', true, `谱面完整（${doc.notes.length} 个音）且来源未变，可用作 earsJob 引用`, {
      products: scoreInfo, earsJob: earsJobRef, sourceVerified: true, autoReusable: true,
    })
  }

  if (task === 'music') {
    const detail = readMusicDetail(dir)
    if (!detail || !detail.source || typeof detail.source !== 'object') return finish('missing', false, '音乐分析结果不存在或格式不符')
    const degraded = detail.run?.mode === 'harmony-only'
    const musicPath = entry.musicSource?.path ?? detail.source?.path
    const musicSha = entry.musicSource?.sha256 ?? detail.source?.sha256
    if (musicPath && musicSha) {
      const mCheck = compareRecordedHashes(workspaceRoot, [[musicPath, musicSha]])
      if (mCheck.missing.length || mCheck.changed.length) {
        return finish(mCheck.missing.length ? 'missing' : 'stale', false, staleMissingMessage('音乐分析所依据的音频（含伴奏分轨）已不可用', mCheck), { products: { music: rangeText(workspaceRoot, detail.file) } })
      }
    }
    if (musicPath) {
      const laterMusic = modifiedAfterReport(workspaceRoot, [musicPath], join(dir, 'music.json'))
      if (laterMusic.length) {
        return finish('stale', false, `音乐分析的源音频在分析完成后又被修改：${laterMusic.map((m) => m.name).join('、')}`, { products: { music: rangeText(workspaceRoot, detail.file) } })
      }
    }
    if (entry.source?.sha256 && detail.source?.sha256 && entry.source.sha256 !== detail.source.sha256) {
      const kind = detail.source.kind ?? 'input'
      let verifiedBacking = false
      if (kind === 'backing') {
        // A backing analysis is expected to hash to the accompaniment stem, not
        // the original mix. Verify that accompaniment belongs to this source's
        // verified separation (either in this job's taskDirs or its own manifest).
        const sepDir = entryTaskDir(entry, 'separate', workspaceRoot)
        const manifests = [readJsonSyncSafe(join(dir, 'separation.json')), readJsonSyncSafe(join(sepDir, 'separation.json'))]
        verifiedBacking = manifests.some((m) => m?.input?.sha256 === entry.source.sha256 && m?.backing?.sha256 === detail.source.sha256)
      }
      if (!verifiedBacking) {
        return finish('stale', false, `音乐分析对应的音频已变化（本次记录的是${kind === 'backing' ? '伴奏' : '输入文件'}，与原曲对不上）`, { products: { music: rangeText(workspaceRoot, detail.file) } })
      }
    }
    return finish('valid', true, degraded ? '音乐分析可复用，但当时缺少节拍模型（只有固定窗和声，无拍速/拍点）' : '音乐分析结果完整，可直接追问区间', {
      products: { music: rangeText(workspaceRoot, detail.file) },
      degraded,
    })
  }

  if (task === 'perform') {
    const detail = readPerformDetail(dir)
    if (!detail) return finish('missing', false, '演奏核查结果不存在或格式不符')
    const performPath = join(dir, 'perform.json')
    const prod = { perform: rangeText(workspaceRoot, performPath) }
    // Checked audio (could be a stem like bass.wav or backing.wav, or input).
    const audioPath = entry.performSource?.audioPath ?? detail.audio?.path ?? null
    let audioSha = entry.performSource?.audioSha256 ?? null
    if (!audioSha && audioPath && entry.source?.path && entry.source?.sha256) {
      const absA = resolveWorkspaceRef(workspaceRoot, audioPath)
      const absMain = resolveWorkspaceRef(workspaceRoot, entry.source.path)
      if (absA.toLowerCase() === absMain.toLowerCase()) audioSha = entry.source.sha256
    }
    if (!audioSha && audioPath && entry.analysisSha256) {
      audioSha = entry.analysisSha256
    }
    if (audioPath && !existsSync(resolveWorkspaceRef(workspaceRoot, audioPath))) {
      return finish('missing', false, `演奏核查的被测音频已缺失：${shortFileLabel(audioPath)}，旧报告不能再用`, { products: prod })
    }
    const laterPerf = modifiedAfterReport(workspaceRoot, [audioPath, entry.performSource?.scorePath ?? detail.score?.path].filter(Boolean), performPath)
    if (laterPerf.length) {
      return finish('stale', false, `文件在演奏核查完成后又被修改：${laterPerf.map((m) => m.name).join('、')}，旧演奏核查不可复用`, { products: prod })
    }
    const perfCheck = compareRecordedHashes(workspaceRoot, audioPath && audioSha ? [[audioPath, audioSha]] : [])
    if (perfCheck.missing.length || perfCheck.changed.length) {
      return finish(perfCheck.missing.length ? 'missing' : 'stale', false, staleMissingMessage('演奏核查的被测音频已不可用', perfCheck), { products: prod, affectedFiles: { missing: perfCheck.missing, changed: perfCheck.changed } })
    }
    const scoreFile = entry.performSource?.scorePath ?? detail.score?.path ?? detail.score?.file ?? null
    const scoreSha = entry.performSource?.scoreSha256 ?? entry.scoreSha256 ?? null
    if (scoreFile) {
      const absScore = resolveWorkspaceRef(workspaceRoot, scoreFile)
      if (!existsSync(absScore)) {
        return finish('missing', false, `对照谱面文件已缺失：${shortFileLabel(absScore)}，旧演奏核查不可复用`, { products: prod })
      }
      if (scoreSha && fileSha256(absScore) !== scoreSha) {
        return finish('stale', false, '对照谱面文件已修改，旧的演奏核查结果已过期', { products: prod })
      }
    }
    // For legacy entries that recorded scoreSha256 in the index but no audio hash,
    // check analysisPath if present (vocal signal).
    if (entry.analysisSha256 && entry.analysisPath) {
      const sigCheck = compareRecordedHashes(workspaceRoot, [[entry.analysisPath, entry.analysisSha256]])
      if (sigCheck.missing.length || sigCheck.changed.length) {
        return finish(sigCheck.missing.length ? 'missing' : 'stale', false, staleMissingMessage('演奏核查对应的分析信号已不可用', sigCheck), { products: prod })
      }
    }
    return finish('valid', true, '被测音频、对照谱面与演奏核查报告均已核对无误', { products: prod })
  }

  if (task === 'coord') {
    const detail = readCoordDetail(dir)
    if (!detail) return finish('missing', false, '声部协调结果不存在或格式不符')
    const coordPath = join(dir, 'coord.json')
    // Sources list from index record first (with labels and hashes), falling
    // back to coord.json.sources[] when reading an older index entry.
    let pairs = []
    if (Array.isArray(entry.coordSources) && entry.coordSources.length) {
      pairs = entry.coordSources.map((s) => [s.path, s.sha256]).filter(([, sha]) => Boolean(sha))
    } else if (Array.isArray(detail.sources)) {
      pairs = detail.sources
        .filter((s) => s?.path)
        .map((s) => {
          const rel = isAbsolute(s.path) ? relativeCatalogPath(workspaceRoot, s.path) : s.path
          const cur = fileSha256(resolveWorkspaceRef(workspaceRoot, s.path))
          // Without a recorded hash we can still detect a file that has been
          // deleted, and match against entry.source sha when paths line up.
          const known = entry.source?.path && resolveWorkspaceRef(workspaceRoot, entry.source.path).toLowerCase() === resolveWorkspaceRef(workspaceRoot, s.path).toLowerCase()
            ? entry.source.sha256 : null
          return [s.path, known ?? null, rel]
        }).filter(([, sha]) => Boolean(sha))
    }
    // Always check every source path exists on disk (even legacy entries).
    const coordSourcesList = Array.isArray(entry.coordSources) && entry.coordSources.length
      ? entry.coordSources.map((s) => ({ path: s.path, label: s.label }))
      : (Array.isArray(detail.sources) ? detail.sources.map((s) => ({ path: s.path, label: s.label })) : [])
    const missingPaths = []
    const changedPaths = []
    for (const s of coordSourcesList) {
      const abs = resolveWorkspaceRef(workspaceRoot, s.path)
      if (!existsSync(abs)) missingPaths.push({ name: s.label || shortFileLabel(abs), path: rangeText(workspaceRoot, abs) })
    }
    const cCheck = compareRecordedHashes(workspaceRoot, pairs)
    for (const m of missingPaths) if (!cCheck.missing.some((x) => x.path === m.path)) cCheck.missing.push(m)
    if (cCheck.missing.length || cCheck.changed.length) {
      const parts = []
      if (cCheck.missing.length) parts.push(`声部音频已缺失：${cCheck.missing.map((m) => m.name).join('、')}`)
      if (cCheck.changed.length) parts.push(`声部音频内容已变化：${cCheck.changed.map((m) => m.name).join('、')}`)
      return finish(cCheck.missing.length && !cCheck.changed.length ? 'missing' : 'stale', false, `协调性比较所用源声部文件已不可用（${parts.join('；')}），旧协调报告不能再用`, {
        products: { coord: rangeText(workspaceRoot, coordPath) },
        affectedFiles: { missing: cCheck.missing, changed: cCheck.changed },
      })
    }
    const laterCoord = modifiedAfterReport(workspaceRoot, coordSourcesList.map((s) => s.path), coordPath)
    if (laterCoord.length) {
      return finish('stale', false, `协调声部文件在比较完成后又被修改：${laterCoord.map((m) => m.name).join('、')}，旧协调报告不能再用`, { products: { coord: rangeText(workspaceRoot, coordPath) } })
    }
    return finish('valid', true, `全部 ${coordSourcesList.length || 'N'} 个参与声部的源文件内容与存在性均已核对无误`, { products: { coord: rangeText(workspaceRoot, coordPath) } })
  }

  if (task === 'checkup') {
    const data = readJsonSyncSafe(join(dir, 'checkup.json'))
    if (!data || data.version !== CHECKUP_VERSION) return finish('missing', false, '体检报告不存在或版本过旧')
    const expectedF = currentCheckup?.expectedFingerprint ?? currentCheckup?.fingerprint
    const expectedR = currentCheckup?.expectedRequestKey ?? currentCheckup?.requestKey
    if (currentCheckup && (data.fingerprint !== expectedF || data.requestKey !== expectedR
      || (expectedR && currentCheckup.requestKey !== expectedR) || (expectedF && currentCheckup.fingerprint !== expectedF))) {
      return finish('stale', false, '工程编排、素材、轨道选择或时间范围已变化，旧的体检已过期', { products: { report: rangeText(workspaceRoot, join(dir, 'checkup.md')), data: rangeText(workspaceRoot, join(dir, 'checkup.json')) } })
    }
    return finish('valid', true, '体检报告完整', { products: { report: rangeText(workspaceRoot, join(dir, 'checkup.md')), data: rangeText(workspaceRoot, join(dir, 'checkup.json')) } })
  }

  if (task === 'score_coord') {
    const data = readJsonSyncSafe(join(dir, 'score-coord.json'))
    if (!data?.scoreCoord) return finish('missing', false, '谱面自检结果不存在')
    if (entry.fingerprints?.score_coord) {
      try {
        const args = entry.requestArgs ?? {}
        const fp = await scoreCoordFingerprint({ args, projectInfo: { projectId: entry.projectIds?.[0] }, workspaceRoot })
        if (fp !== entry.fingerprints.score_coord) {
          return finish('stale', false, '工程谱面、编排或检查参数已变更，需要重新自检', { products: { result: rangeText(workspaceRoot, join(dir, 'score-coord.json')) } })
        }
      } catch {
        return finish('stale', false, '原工程已不可读取，旧自检结果无法核验', { products: { result: rangeText(workspaceRoot, join(dir, 'score-coord.json')) } })
      }
    }
    return finish('valid', true, '谱面自检结果与当前工程/谱面一致', { products: { result: rangeText(workspaceRoot, join(dir, 'score-coord.json')) } })
  }

  return finish('unknown', false, '未知任务类型')
}

export async function queryEarsHistory({ workspaceRoot, projectId = null, input = null, project = null, limit = 60 }) {
  const index = await readIndex(workspaceRoot)
  const legacy = await listLegacyEntries(workspaceRoot)
  const projInfo = projectId || project
    ? await resolveProjectRef(workspaceRoot, projectId || project, { required: true })
    : null
  const inputAbs = input ? (isAbsolute(input) ? resolve(input) : resolve(workspaceRoot, input)) : null
  const inputSha = inputAbs && existsSync(inputAbs) ? fileSha256(inputAbs) : null
  const inputProjectId = inputAbs ? await attributeProjectFromPath(workspaceRoot, inputAbs) : null
  const linkedProjectIds = new Set()
  if (projInfo) linkedProjectIds.add(projInfo.projectId)
  if (inputProjectId) linkedProjectIds.add(inputProjectId)

  const relatedSourcePaths = new Set()
  if (inputAbs) relatedSourcePaths.add(normPath(resolve(inputAbs)).toLowerCase())
  for (const link of index.links) {
    if (projInfo && link.projectId === projInfo.projectId) {
      if (link.sourcePath) relatedSourcePaths.add(normPath(resolveCatalogPath(workspaceRoot, link.sourcePath)).toLowerCase())
    }
  }
  // Passing an earsJob value or a score directory as input locates that job's
  // source recording and its whole task package.
  let earsJobDirMatch = null
  if (inputAbs) {
    const earsRoot = earsCatalogRoot(workspaceRoot)
    const direct = isInsideOrEqual(earsRoot, inputAbs) ? inputAbs : resolve(earsRoot, String(input ?? ''))
    if (isInsideOrEqual(earsRoot, direct) && existsSync(join(direct, 'score.json'))) earsJobDirMatch = direct
  }

  const matchesEntry = (entry) => {
    if (earsJobDirMatch && entry.outDir && isInsideOrEqual(resolveCatalogPath(workspaceRoot, entry.outDir), earsJobDirMatch) || (earsJobDirMatch && isInsideOrEqual(earsJobDirMatch, resolveCatalogPath(workspaceRoot, entry.outDir ?? '')))) return true
    if (projInfo) {
      if (entry.projectIds?.includes(projInfo.projectId) || entry.linkedProjectIds?.includes(projInfo.projectId)) return true
      if (entry.source?.sha256 && index.links.some((l) => l.projectId === projInfo.projectId && l.sourceSha256 && l.sourceSha256 === entry.source.sha256)) return true
      if (entry.source?.path && index.links.some((l) => l.projectId === projInfo.projectId && l.sourcePath && normPath(resolveCatalogPath(workspaceRoot, l.sourcePath)).toLowerCase() === normPath(entry.source.path).toLowerCase())) return true
      if (entry.source?.path && relatedSourcePaths.has(normPath(entry.source.path).toLowerCase())) return true
      if (entry.projectId === projInfo.projectId) return true
      return false
    }
    if (inputAbs) {
      const targetNorm = normPath(resolve(inputAbs)).toLowerCase()
      if (entry.source?.path && normPath(resolveCatalogPath(workspaceRoot, entry.source.path)).toLowerCase() === targetNorm) return true
      if (inputSha && entry.source?.sha256 === inputSha) return true
      if (inputProjectId && entry.projectIds?.includes(inputProjectId)) return true
      if (entry.outDir && normPath(resolveCatalogPath(workspaceRoot, entry.outDir)).toLowerCase() === targetNorm) return true
      // The input path may itself be a stems/analysis output inside a job folder.
      if (entry.outDir && isInsidePath(resolveCatalogPath(workspaceRoot, entry.outDir), inputAbs)) return true
      return false
    }
    return true
  }

  const merged = [...index.entries, ...legacy.filter((leg) => !index.entries.some((e) => resolveCatalogPath(workspaceRoot, e.outDir) === resolveCatalogPath(workspaceRoot, leg.outDir)))]
  const filtered = merged
    .filter(matchesEntry)
    .sort((a, b) => String(b.updatedAt ?? b.createdAt ?? '').localeCompare(String(a.updatedAt ?? a.createdAt ?? '')))
  const shown = filtered.slice(0, Math.max(1, Math.min(Number(limit) || 60, 200)))

  const entries = []
  for (const entry of shown) {
    const dirAbs = resolveCatalogPath(workspaceRoot, entry.outDir)
    const presentTasks = (entry.tasks ?? []).filter((t) => t !== 'history')
    const taskStatus = []
    for (const task of presentTasks) {
      // Enrich legacy index entries in memory (without rewriting index.json)
      // from their on-disk task manifests so older records also verify hashes.
      const enrichedView = entry.legacy ? entry : enrichEntrySourceFingerprints(workspaceRoot, entry)
      taskStatus.push(await validateTaskInEntry({
        workspaceRoot,
        entry: enrichedView,
        task,
        currentSourceSha: inputSha,
        currentCheckup: task === 'checkup' ? await checkupKeyForEntry(workspaceRoot, entry) : null,
      }))
    }
    const reusableTasks = taskStatus.filter((t) => t.usable).map((t) => t.task)
    const autoTasks = taskStatus.filter((t) => t.usable && t.autoReusable !== false).map((t) => t.task)
    const explicitOnlyTasks = taskStatus.filter((t) => t.usable && t.autoReusable === false).map((t) => t.task)
    const staleTasks = taskStatus.filter((t) => !t.usable).map((t) => t.task)
    const scoreDir = entryTaskDirsForScore(entry, workspaceRoot)
    let earsJob = entry.earsJob ?? null
    if (!earsJob && scoreDir) earsJob = toEarsJobRef(workspaceRoot, scoreDir)
    const hints = []
    if (autoTasks.length) hints.push(`可自动复用：${autoTasks.join('、')}（传 outDir="${entry.outDir}" 或相同任务参数）`)
    if (explicitOnlyTasks.length) hints.push(`可显式按 outDir 取用但不能自动复用（原音频失联或无法核实）：${explicitOnlyTasks.join('、')}${earsJob ? `；谱面可传 earsJob="${earsJob}" 给 anyaudio_sing` : ''}`)
    if (staleTasks.length) hints.push(`失效不可用：${staleTasks.join('、')}`)
    if (!hints.length) hints.push(`暂无可取用的成果；重试可传 outDir="${entry.outDir}"`)
    entries.push({
      id: entry.id,
      legacy: Boolean(entry.legacy),
      status: entry.status ?? 'ok',
      tasks: presentTasks,
      category: entry.category ?? taskCategoryOf(presentTasks),
      outDir: entry.outDir,
      createdAt: entry.createdAt ?? null,
      updatedAt: entry.updatedAt ?? null,
      projectIds: entry.projectIds ?? (entry.linkedProjectIds ?? (entry.projectId ? [entry.projectId] : [])),
      linkedProjectIds: entry.linkedProjectIds ?? [],
      source: entry.source
        ? { name: entry.source.name ?? basename(entry.source.path ?? ''), path: entry.source.path ? relativeCatalogPath(workspaceRoot, entry.source.path) : null, sha256: entry.source.sha256 ?? null }
        : null,
      earsJob,
      reusable: entry.status === 'ok' && reusableTasks.length > 0,
      autoReusable: entry.status === 'ok' && autoTasks.length > 0,
      autoReusableTasks: autoTasks,
      explicitOnlyTasks,
      taskStatus,
      reuseHint: hints.join('；'),
      ...(entry.error ? { error: entry.error } : {}),
    })
  }

  // Project/source many-to-many links relevant to this query.
  const links = index.links
    .filter((link) => projInfo
      ? link.projectId === projInfo.projectId || (inputSha && link.sourceSha256 === inputSha)
      : inputSha
        ? link.sourceSha256 === inputSha
        : false)
    .map((link) => ({
      projectId: link.projectId,
      sourceSha256: link.sourceSha256 ?? null,
      sourcePath: link.sourcePath ?? null,
    }))

  const summary = {
    total: entries.length,
    matchedTotal: filtered.length,
    validTasks: entries.reduce((sum, e) => sum + e.taskStatus.filter((t) => t.usable).length, 0),
    staleOrMissingTasks: entries.reduce((sum, e) => sum + e.taskStatus.filter((t) => !t.usable).length, 0),
    legacy: entries.filter((e) => e.legacy).length,
  }
  return {
    ok: true,
    tasks: [HISTORY_TASK],
    projectId: projInfo?.projectId ?? null,
    projectName: projInfo?.project?.name ?? null,
    input: inputAbs ? relativeCatalogPath(workspaceRoot, inputAbs) : null,
    count: entries.length,
    summary,
    links,
    entries,
  }
}

async function checkupKeyForEntry(workspaceRoot, entry) {
  const args = entry.requestArgs
  if (!entry.checkupRequestKey || !args) return null
  try {
    const current = await computeCheckupKey({
      workspaceRoot,
      input: args.input ?? null,
      project: args.project ?? null,
      range: args.range ?? null,
      compareWith: args.compareWith ?? null,
      tracks: args.tracks ?? [],
      clips: args.clips ?? [],
      materials: args.materials ?? [],
    })
    return { fingerprint: current.fingerprint, requestKey: current.requestKey, expectedFingerprint: entry.checkupFingerprint, expectedRequestKey: entry.checkupRequestKey }
  } catch {
    return { fingerprint: '__missing__', requestKey: '__missing__', expectedFingerprint: entry.checkupFingerprint, expectedRequestKey: entry.checkupRequestKey }
  }
}

function entryTaskDirsForScore(entry, workspaceRoot) {
  if (entry.taskDirs?.score) return resolveCatalogPath(workspaceRoot, entry.taskDirs.score)
  const dir = resolveCatalogPath(workspaceRoot, entry.outDir)
  return existsSync(join(dir, 'score.json')) ? dir : null
}

function toEarsJobRef(workspaceRoot, absDir) {
  const root = earsCatalogRoot(workspaceRoot)
  const rel = relative(root, resolve(absDir))
  return rel ? normPath(rel) : null
}

export async function findLegacyJobDirsForSource(workspaceRoot, { sourceSha256, triple = false, modelPath = null, tasks = [] }) {
  const legacy = await listLegacyEntries(workspaceRoot)
  const foundDirs = {}
  for (const entry of legacy) {
    if (!entry.tasks.includes('separate')) continue
    if (entry.legacyInfo?.passes && entry.legacyInfo.passes !== (triple ? 3 : 1)) continue
    if (entry.legacyInfo?.modelPath && modelPath && resolve(entry.legacyInfo.modelPath) !== resolve(modelPath)) continue
    const dir = resolveCatalogPath(workspaceRoot, entry.outDir)
    const manifest = readJsonSyncSafe(join(dir, 'separation.json'))
    if (manifest?.input?.sha256 && manifest.input.sha256 !== sourceSha256) continue
    if (!manifest && sourceSha256) {
      // Unmanifested legacy stems are verified inside the worker by file name and mtime.
      continue
    }
    if (!foundDirs.separate) foundDirs.separate = dir
  }
  if (!foundDirs.separate) return { foundDirs: {} }
  if (tasks.some((task) => ['transcribe', 'score', 'perform', 'music'].includes(task))) {
    return { foundDirs: { separate: foundDirs.separate } }
  }
  return { foundDirs: {} }
}

export async function saveScoreCoordResult(workspaceRoot, { dir, scoreCoord, fingerprint, requestArgs, projectIds = [] }) {
  await mkdir(dir, { recursive: true })
  const payload = {
    schema: SCORE_COORD_SCHEMA,
    version: 1,
    createdAt: new Date().toISOString(),
    fingerprint,
    projectIds,
    scoreCoord,
  }
  const target = join(dir, 'score-coord.json')
  const temporary = `${target}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temporary, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await rename(temporary, target)
  const id = `entry-${shortId(dir, 16)}`
  await recordIndexEntry(workspaceRoot, {
    id,
    status: 'ok',
    tasks: ['score_coord'],
    category: 'score_coord',
    outDir: dir,
    dir,
    taskDirs: { score_coord: dir },
    fingerprints: { score_coord: fingerprint },
    requestArgs,
    projectIds,
  })
  return { file: target, id }
}

export const __earsStoreTest = { stableJson, modelFileStamp, toEarsJobRef, withIndexWrite }
