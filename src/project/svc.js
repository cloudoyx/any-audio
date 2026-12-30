import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { mkdtemp, mkdir, readdir, lstat, rm, rmdir, writeFile } from 'node:fs/promises'
import { resolveMaterialScore } from './score.js'
import { segmentCuts, validCuts, segmentJobs, joinSegment } from './svc-segments.js'
import { LIMITS, validateProject } from './schema.js'
import { exclusive, committed } from './versions.js'
import { join } from 'node:path'
import { projectDir } from './paths.js'
import { readMaterialIndex, readProject, saveProject } from './store.js'
import { findMaterial, materialPath, deleteMaterial } from './materials.js'
import { importGeneratedMaterial, readWavChannels, IMPORT_SAMPLE_RATE as rate } from './import.js'
import { freeTrack, placeClip } from './attach.js'
import { encodeWav, padOrTrim } from '../audio/wav.js'
import { writePreviewWav, removePreviewWav } from './score-render.js'
import { svcStatus } from '../audio/svc-install.js'
import { convertVocal, withSvcTake } from '../audio/svc-process.js'
import { computePeaks } from '../audio/peaks.js'
import { editSvcRegions, spliceSvcChannel } from './svc-regions.js'

const previews = new Map()
const ranges = { pitch: [-24,24], retrieval: [0,1], dynamics: [0,1], protect: [0,0.5], tune: [0,1] }
const base = { pitch: 0, retrieval: 0, dynamics: 1, protect: 0.33, tune: 0 }
const toFrame = sec => Math.round(sec * rate)

function resolveVoice(voices, value) {
  const found = voices.filter(v => v.id === value || v.name === value || v.preset && v.preset === value)
  if (found.length !== 1 || !found[0].available) throw Error('声线缺失或名称重复，请在唱歌设置中检查后指定声线编号')
  return found[0]
}

function patchOf(raw, voices) {
  if (raw === null) return null
  if (!raw || Array.isArray(raw) || typeof raw !== 'object') throw Error('请指定转换设置')
  const patch = {}
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'voice') patch.voice = value === null || !voices ? value : resolveVoice(voices, value).id
    else {
      if (!Object.hasOwn(ranges, key)) throw Error('未知换声设置 ' + key)
      const [min,max] = ranges[key]
      if (value !== null && (!Number.isFinite(value) || value < min || value > max ||
          key === 'pitch' && !Number.isInteger(value))) throw Error(key + ' 应在 ' + min + ' 到 ' + max + ' 之间')
      patch[key] = value
    }
  }
  return patch
}

function planChanges(old, frames, edits, voices) {
  if (!Array.isArray(edits) || !edits.length || edits.length > 100) throw Error('请提交 1 至 100 项换声调整')
  // Resolve persisted IDs after edits so a removed voice can be replaced.
  let settings = patchOf(old?.settings ?? {})
  let regions = editSvcRegions((old?.regions ?? []).map(r => ({ ...r, settings: patchOf(r.settings) })),
    frames, { start: 0, end: frames }, {})
  const changes = []
  for (const edit of edits) {
    const patch = patchOf(edit.settings, voices)
    if (edit.fromSec == null && edit.toSec == null) {
      if (patch === null) throw Error('整段重置需要指定声线')
      if (edit.reset) { settings = {}; regions = [] }
      settings = { ...settings, ...patch }
      for (const key of Object.keys(settings)) if (settings[key] === null) delete settings[key]
      changes.push({ start: 0, end: frames })
    } else {
      if (![edit.fromSec, edit.toSec].every(Number.isFinite)) throw Error('请指定选区起止秒数')
      const span = { start: toFrame(edit.fromSec), end: toFrame(edit.toSec) }
      regions = editSvcRegions(regions, frames, span, patch)
      changes.push(span)
    }
  }
  if (!settings.voice) throw Error('请先选择整段的目标声线')
  const cuts = new Set([0, frames])
  for (const span of [...regions, ...changes]) { cuts.add(span.start); cuts.add(span.end) }
  const points = [...cuts].sort((a,b) => a-b)
  const groups = new Map()
  const main = resolveVoice(voices, settings.voice)
  const versions = { [main.id]: { name:main.name, index:main.index ?? null } }
  for (let i = 1; i < points.length; i++) {
    const start = points[i-1], end = points[i]
    const local = regions.find(r => r.start <= start && start < r.end)
    const merged = { ...settings, ...local?.settings }
    const voice = resolveVoice(voices, merged.voice)
    versions[voice.id] = { name: voice.name, index: voice.index ?? null }
    if (old?.versions?.[voice.id] && (old.versions[voice.id].index ?? null) !== versions[voice.id].index) throw Error('声线配套索引已更换，请恢复原版本')
    if (old && !changes.some(r => r.start <= start && start < r.end)) continue
    const effective = { ...base, ...voice.defaults, ...merged }
    if (!voice.index && effective.retrieval) throw Error('此声线没有索引，请将检索比例设为零')
    const key = JSON.stringify(effective)
    if (!groups.has(key)) groups.set(key, { voice, settings: effective, spans: [] })
    const spans = groups.get(key).spans
    if (spans.at(-1)?.end === start) spans.at(-1).end = end
    else spans.push({ start, end })
  }
  if (groups.size > 24) throw Error('一次需生成的不同版本过多，请减少同时调整的区域')
  return { settings, regions, versions, groups }
}

export function previewFor(root, projectId, token) {
  const p = previews.get(token)
  if (!p || p.root !== root || p.projectId !== projectId) throw Error('换声试听已失效，请重新试听')
  return p
}

export async function discardSvc(root, projectId, token) {
  const p = previewFor(root, projectId, token)
  clearTimeout(p.timer)
  previews.delete(token)
  await removePreviewWav(root, projectId, token)
}

// Interrupted sessions leave only these generated names. Never remove an
// unknown file, a symlink, or a recent preview owned by another host.
async function cleanAbandonedTakes(work) {
  const cutoff = Date.now() - 86400000
  for (const entry of await readdir(work,{withFileTypes:true})) {
    const path = join(work,entry.name)
    if (entry.isFile() && /^svc_[a-f0-9-]{36}\.wav$/.test(entry.name)) {
      if (!previews.has(entry.name.slice(0,-4)) && (await lstat(path)).mtimeMs < cutoff) await rm(path)
    } else if (entry.isDirectory() && /^svc-[a-zA-Z0-9]{6}$/.test(entry.name) && (await lstat(path)).mtimeMs < cutoff) {
      for (const name of ['part.wav','out.wav']) {
        const file = join(path,name)
        const stat = await lstat(file).catch(()=>null)
        if (stat?.isFile() && stat.mtimeMs < cutoff) await rm(file)
      }
      await rmdir(path).catch(()=>{})
    }
  }
}

export function previewSvc(root, projectId, request, services = {}) {
  return withSvcTake(() => renderPreview(root, projectId, request, services))
}

async function renderPreview(root, projectId, request, services) {
  const index = await readMaterialIndex(root, projectId)
  const material = findMaterial(index, request.materialId)
  if (!material) throw Error('请指定工程中已导入的人声素材')
  const old = material.source?.svc
  const original = old?.original ?? material.id
  if (!findMaterial(index, original)) throw Error('找不到换声所需的原始人声')
  const input = await materialPath(root, projectId, original)
  const state = await (services.status ?? svcStatus)()
  const device = request.device ?? state.device
  if (!['auto','cpu','cuda'].includes(device)) throw Error('未知换声设备')
  const frames = toFrame(material.durationSec)
  if (frames < rate / 10 || frames > rate * LIMITS.durationSec) throw Error('请使用 0.1 秒至 15 分钟的人声素材')
  const prior = previews.get(request.previous)
  const reuse = prior && !prior.busy && prior.root === root && prior.projectId === projectId &&
    prior.materialId === material.id && prior.svc.device === device &&
    Array.isArray(request.edits) && request.edits.length <= 100 &&
    isDeepStrictEqual(prior.edits,request.edits.slice(0,prior.edits.length)) &&
    request.edits.length >= prior.edits.length
  const baseline = reuse ? prior.svc : old
  const delta = reuse ? request.edits.slice(prior.edits.length) : request.edits
  const { settings, regions, versions, groups } = planChanges(baseline, frames,
    reuse && !delta.length ? [{settings:{}}] : delta, state.voices)
  // Reuse the exact take, including its previous joins, on a no-op edit.
  if (baseline && baseline.device === device && isDeepStrictEqual(baseline.settings,settings) &&
      isDeepStrictEqual(baseline.regions,regions) && isDeepStrictEqual(baseline.versions,versions)) groups.clear()
  const work = join(projectDir(root, projectId), '.resing')
  await mkdir(work, { recursive: true })
  await cleanAbandonedTakes(work).catch(()=>{})
  const dir = await mkdtemp(join(work, 'svc-'))
  const token = 'svc_' + randomUUID()
  try {
    let channels = baseline ? (await readWavChannels(reuse ? prior.file : await materialPath(root, projectId, material.id))).channels : null
    let actualDevice = device
    let cuts = baseline?.cuts
    const savedCuts = validCuts(cuts, frames, rate)
    const needsParts = savedCuts ? cuts.length > 2 : frames > 21*rate
    const raw = needsParts && (groups.size || !savedCuts)
      ? padOrTrim((await readWavChannels(input)).channels,frames) : null
    if (!savedCuts) {
      const score = raw && await resolveMaterialScore(projectDir(root, projectId), findMaterial(index, original))
      cuts = raw ? segmentCuts(raw, rate, score.score?.phrases) : [0,frames]
    }
    const plan = [...groups.values()].map((group,i) => ({
      group, jobs:segmentJobs(cuts,!channels && i===0 ? [{start:0,end:frames}] : group.spans,rate)
    }))
    const total = plan.reduce((n,p)=>n+p.jobs.length,0)
    let completed = 0
    for (const {group,jobs} of plan) {
      const aligned = [new Float32Array(frames), new Float32Array(frames)]
      for (const job of jobs) {
        services.signal?.throwIfAborted()
        services.progress?.({completed,total})
        const out = join(dir,'out.wav'), slice = join(dir,'part.wav')
        const size = job.right-job.left
        if (size !== frames) {
          await writeFile(slice,encodeWav({sampleRate:rate,bitDepth:32,
            channels:raw.map(c=>c.subarray(job.left,job.right))}))
        }
        const info = await (services.convert ?? convertVocal)({ ...group, device, runtime: state.runtime,
          signal:services.signal, input:size === frames ? input : slice, out })
        services.signal?.throwIfAborted()
        actualDevice = info.device
        const take = await readWavChannels(out)
        if (Math.abs(take.channels[0].length - size) > rate * 0.15) throw Error('换声时长异常，已保留原素材')
        joinSegment(aligned,padOrTrim(take.channels,size),job)
        await rm(out, { force:true })
        completed++
      }
      if (!channels) {
        channels = aligned
        continue
      }
      for (const span of group.spans) {
        channels.forEach((c, i) => spliceSvcChannel(c, aligned[i], span, Math.round(rate * 0.012), c))
      }
    }
    const svc = { original, settings, regions, versions, device, rate, cuts }
    const file = await writePreviewWav(root, projectId, token, encodeWav({ sampleRate: rate, channels, bitDepth: 32 }))
    const timer = setTimeout(() => discardSvc(root, projectId, token).catch(() => {}), 30*60*1000)
    timer.unref?.()
    previews.set(token, { root, projectId, materialId: material.id, file, svc, timer, edits:request.edits })
    return { ok: true, token, svc, peaks:computePeaks(channels, frames/rate), device: actualDevice, durationSec: frames / rate }
  } finally { await rm(dir, { recursive:true, force:true }) }
}

export async function applySvc(root, projectId, token, materialId) {
  const p = previewFor(root, projectId, token)
  if (p.materialId !== materialId || p.busy) throw Error('试听素材已改变或正在应用')
  p.busy = true
  try {
    await materialPath(root, projectId, p.svc.original)
    const label = p.svc.versions[p.svc.settings.voice].name
    const { material } = await importGeneratedMaterial(root, projectId, {
      sourcePath: p.file, kind: 'sing', tool: 'anyaudio_sing', label, svc: p.svc,
      snapshotKind: 'svc', snapshot: p.svc,
    })
    await discardSvc(root, projectId, token).catch(() => {})
    return material
  } finally { p.busy = false }
}

export async function runSvcTool(root, projectId, args) {
  if (args.notes || args.earsJob || args.voicebank || args.lyricEdits) throw Error('换声请使用已有的人声素材，按谱演唱请另行调用')
  const before = args.mode === 'inspect' ? null : await committed(root,projectId)
  const project = before ? structuredClone(before.project) : await readProject(root, projectId)
  const item = args.itemId && project.tracks.flatMap(t => t.items).find(i => i.id === args.itemId)
  if (args.itemId && (!item || item.material !== args.materialId)) throw Error('目标片段和素材不匹配，请重新读取工程')
  if (args.mode === 'inspect') {
    const m = findMaterial(await readMaterialIndex(root, projectId), args.materialId)
    if (!m) throw Error('找不到目标素材')
    return { ok:true, projectId, materialId:m.id, svc:m.source?.svc ?? null, durationSec:m.durationSec }
  }
  const preview = await previewSvc(root, projectId, args)
  try {
    return await exclusive(root, projectId, async () => {
      if (JSON.stringify(await committed(root,projectId)) !== JSON.stringify(before)) {
        throw Error('转换期间工程已变化，请检查最新工程后重试')
      }
      return attachTake(root, projectId, project, preview, item, args)
    })
  } finally {
    if (previews.has(preview.token)) await discardSvc(root,projectId,preview.token).catch(() => {})
  }
}

async function attachTake(root, projectId, project, preview, item, args) {
  const startSec = args.startSec ?? 0
  if (!item && (!Number.isFinite(startSec) || startSec < 0 || startSec + preview.durationSec > LIMITS.durationSec)) throw Error('请检查新片段的位置及总时长')
  if (args.trackName != null && typeof args.trackName !== 'string') throw Error('请指定轨道名称')
  const m = await applySvc(root, projectId, preview.token, args.materialId)
  try {
    let clip = item
    if (item) item.material = m.id
    else {
      const track = freeTrack(project, { name: args.trackName || m.source.label, category:'tts', startSec, endSec:startSec+m.durationSec })
      clip = placeClip(track, m, { startSec, label:m.source.label })
    }
    project.arrangementRevision = randomUUID()
    validateProject(project)
    await saveProject(root, project, { by:'agent', note:'歌声转换 · ' + m.source.label })
    return { ok:true, projectId, materialId:m.id, itemId:clip.id, svc:m.source.svc, file:m.file, durationSec:m.durationSec, device:preview.device }
  } catch (err) {
    await deleteMaterial(root, projectId, m.id).catch(() => {})
    throw err
  }
}
