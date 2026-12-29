import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { projectDir, resolveInside } from '../project/paths.js'
import { readMaterialIndex, readProject } from '../project/store.js'
import { analyzeScoreCoord } from './ears-score-coord.js'

export const SCORE_COORD_TASK = 'score_coord'
const EPS = 1e-9

const PROJECT_LIMITS = [
  '工程模式只重建磁盘上已保存工程的谱面声部：配乐快照和自有声库直唱的单唱谱面；应用轨道与片段的静音、独奏、片段起点、素材入点和出点裁剪，不读取未保存草稿。',
  '工程模式不模拟增益、声像、淡入淡出、片段或总线效果、混响与延迟尾音、音色或音源发声差异；零增益不视为静音，实际听感仍以音频为准。',
  '跨越裁剪边界的音符按交叠部分保留并截短，在片段边界处按名义谱面表示；裁去的起音或尾音不代表实际重新起音，裁剪出的残音也不等同于完整奏法。',
  '分轨素材只取快照中与这条分轨对应的声部；普通混音素材按快照的全部配乐声部展开一次。无法与素材唯一对应的快照不猜测分配，缺失或读不出的声部列入覆盖限制。',
  '单唱谱面只读取素材清单登记的自有声库直唱原始谱：须为 anyaudio_sing 直接生成、非估算、绝对时间基准、声库已记录且谱面归属与素材一致；估算、识谱恢复、导入替换或归属不明的谱面不猜配成声部，列入覆盖限制。',
]

const UNSUPPORTED_ARGS = {
  input: '音频输入 input',
  sources: '音频声部 sources',
  materials: '素材选择 materials',
  tracks: '工程轨道选择 tracks',
  clips: '工程片段选择 clips',
  compareWith: '声音对比 compareWith',
  outDir: '任务目录 outDir',
  lead: '基准声部 lead',
  language: '听写语言 language',
  lyrics: '歌词 lyrics',
  triple: '三遍分离 triple',
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasOption(value) {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim() !== ''
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'boolean') return value === true
  return true
}

function roundSec(value) {
  const rounded = Math.round(value * 1e9) / 1e9
  return rounded === 0 ? 0 : rounded
}

function displayPath(workspaceRoot, path) {
  const rel = relative(workspaceRoot, path)
  return rel && !rel.startsWith('..') && !isAbsolute(rel) ? rel.replace(/\\/g, '/') : path
}

function titleOf(score) {
  return typeof score?.title === 'string' && score.title.trim() ? score.title.trim() : null
}

function checkScoreShape(score, label) {
  if (!isRecord(score)) throw new Error(`${label}必须是包含 tracks 的谱面对象，不接受数组或其它值。`)
  if (!Array.isArray(score.tracks)) throw new Error(`${label}缺少 tracks 数组，无法按声部核查。`)
}

async function readJsonFile(path, label) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw new Error(`${label}读不到：${error?.code === 'ENOENT' ? `文件不存在（${path}）` : `${path}（${error.message}）`}`)
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch (error) {
    throw new Error(`${label}不是有效的 JSON：${error.message}`)
  }
}

function analysisOptions(args) {
  const options = {}
  if (args.scoreTracks !== undefined) options.scoreTracks = args.scoreTracks
  if (args.range !== undefined) options.range = args.range
  return options
}

function runAnalysis(score, args) {
  const analysis = analyzeScoreCoord(score, analysisOptions(args))
  if (!isRecord(analysis)) throw new Error('谱面协调分析没有返回普通结果对象。')
  return analysis
}

const ISSUE_LABEL = {
  'cross-track-semitone-overlap': '跨轨半音重叠',
  'sustained-tension': '持续张力',
  'repeated-short-tension': '短促张力反复',
  'long-note-harmony-change': '长音跨过和声变化',
  'onset-deviation': '孤立起音偏离',
  'invalid-event': '无效音符',
  'missing-track': '未找到声部',
}

function numberText(value, digits = 3) {
  return typeof value === 'number' && Number.isFinite(value) ? String(Number(value.toFixed(digits))) : ''
}

const SUMMARY_ISSUE_LIMIT = 12
const SUMMARY_ISSUE_RANK = new Map([
  ['cross-track-semitone-overlap', 0],
  ['sustained-tension', 0],
  ['repeated-short-tension', 1],
])

function summaryIssues(issues) {
  if (issues.length <= SUMMARY_ISSUE_LIMIT) return issues
  return issues
    .map((issue, index) => ({ issue, index, rank: SUMMARY_ISSUE_RANK.get(issue?.kind) ?? 2 }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.issue)
}

const OCTAVE_PITCH = /^[A-G](?:#|b)?-?\d+$/

function issuePitchText(issue) {
  const notes = Array.isArray(issue.notes) ? issue.notes : []
  const voices = new Map()
  for (const note of notes) {
    if (!isRecord(note) || note.percussion === true) continue
    const track = typeof note.track === 'string' ? note.track.trim() : ''
    const pitch = typeof note.pitch === 'string' ? note.pitch.trim() : ''
    if (!track || !OCTAVE_PITCH.test(pitch)) continue
    const key = typeof note.trackIndex === 'number' && Number.isFinite(note.trackIndex) ? `index:${note.trackIndex}|${track}` : `name:${track}`
    let voice = voices.get(key)
    if (!voice) {
      voice = { track, pitches: [] }
      voices.set(key, voice)
    }
    if (!voice.pitches.includes(pitch)) voice.pitches.push(pitch)
  }
  return [...voices.values()].map((voice) => `${voice.track} ${voice.pitches.join('、')}`).join('；')
}

function evidenceText(issue) {
  const evidence = isRecord(issue.evidence) ? issue.evidence : null
  if (!evidence) return typeof issue.evidence === 'string' ? issue.evidence : ''
  switch (issue.kind) {
    case 'cross-track-semitone-overlap':
    case 'sustained-tension': {
      const interval = evidence.intervalName ?? (numberText(evidence.actualIntervalSemitones) ? `${evidence.actualIntervalSemitones} 个半音` : '')
      const overlap = numberText(evidence.overlapSec)
      const shared = evidence.sharedCounterpartPitchClass === true ? '；同轨同时另有对应音级，是否属共同和弦音需复核' : ''
      return [interval ? `音程 ${interval}` : '', overlap ? `重叠 ${overlap} 秒` : '', shared.replace(/^；/, '')].filter(Boolean).join('，')
    }
    case 'repeated-short-tension': {
      const count = numberText(evidence.occurrenceCount, 0)
      const overlap = numberText(evidence.totalOverlapSec)
      const pcs = Array.isArray(evidence.repeatKey?.pitchClasses) ? evidence.repeatKey.pitchClasses.join(' / ') : ''
      const names = Array.isArray(evidence.intervalNames) ? evidence.intervalNames.join('、') : ''
      return [count ? `同对声部与音级反复 ${count} 次` : '', overlap ? `合计重叠 ${overlap} 秒` : '', pcs ? `音级 ${pcs}` : '', names ? names : ''].filter(Boolean).join('，')
    }
    case 'long-note-harmony-change': {
      const held = numberText(evidence.heldDurationSec)
      const count = numberText(evidence.crossedChangeCount, 0)
      const changes = Array.isArray(evidence.changes) ? evidence.changes : []
      const at = changes.map((change) => numberText(change.timeSec)).filter(Boolean)
      const moved = changes.map((change) => {
        const added = Array.isArray(change.addedPitchClasses) ? change.addedPitchClasses.join('/') : ''
        const removed = Array.isArray(change.removedPitchClasses) ? change.removedPitchClasses.join('/') : ''
        return `${added ? `加入 ${added}` : ''}${added && removed ? '，' : ''}${removed ? `退出 ${removed}` : ''}`
      }).filter(Boolean)
      return [held ? `长音 ${held} 秒` : '', count ? `跨过 ${count} 次和声变化` : '', at.length ? `变化时刻 ${at.join('、')} 秒` : '', moved.length ? moved.join('；') : ''].filter(Boolean).join('，')
    }
    case 'onset-deviation': {
      if (evidence.method === 'paired-track-anchors' || evidence.pattern === 'onset-offset-against-track-anchors') {
        return `相对其他轨锚点${evidence.direction === 'early' ? '偏早' : '偏晚'} ${Math.abs(Number(evidence.deviationMs) || 0)} 毫秒（${evidence.alignedAnchors ?? 0} 处对齐锚点）`
      }
      const at = numberText(evidence.onsetSec)
      const ref = numberText(evidence.referenceSec)
      const delta = typeof evidence.deviationMs === 'number' ? `${evidence.deviationMs > 0 ? '+' : ''}${evidence.deviationMs}` : ''
      return `相对其他轨共同起音${evidence.direction === 'early' ? '偏早' : '偏晚'} ${delta} 毫秒${at && ref ? `（本声部 ${at} 秒，参照 ${ref} 秒）` : ''}`
    }
    case 'invalid-event':
      return [evidence.reason ?? '', evidence.entryIndex !== undefined ? `记录序号 ${evidence.entryIndex}` : '', evidence.detail ?? '', evidence.action === 'excluded from all note calculations' ? '未参与计算' : ''].filter(Boolean).join('，')
    case 'missing-track':
      return `请求的声部「${evidence.requestedTrack ?? ''}」不在谱面中${Array.isArray(evidence.availableTracks) && evidence.availableTracks.length ? `（可用：${evidence.availableTracks.join('、')}）` : ''}`
    default: {
      const parts = Object.entries(evidence).filter(([, item]) => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean').map(([key, item]) => `${key} ${item}`)
      return parts.length ? parts.join('，') : JSON.stringify(evidence)
    }
  }
}

export function scoreCoordLines(value) {
  if (!isRecord(value)) return []
  const lines = ['谱面协调核查（只核谱面，不读取音频、不启动模型或耳朵运行环境）']
  const source = isRecord(value.source) ? value.source : null
  if (source?.kind === 'project') {
    lines.push(`来源：已保存工程「${source.name ?? source.projectId}」（${source.projectId}），按工程时间轴重建自素材对应的谱面声部。`)
  } else if (source?.kind === 'scoreData') {
    lines.push(`来源：内联谱面${source.title ? `《${source.title}》` : ''}，时间为谱面秒。`)
  } else if (source?.kind === 'score') {
    lines.push(`来源：谱面文件 ${source.file}${source.title ? `（《${source.title}》）` : ''}，时间为谱面秒。`)
  }
  const summary = isRecord(value.summary) ? value.summary : {}
  const coverage = isRecord(value.coverage) ? value.coverage : null
  const range = isRecord(coverage?.range) ? coverage.range : null
  if (range && typeof range.startSec === 'number' && typeof range.endSec === 'number') {
    lines.push(`核对区间：${numberText(range.startSec)}–${numberText(range.endSec)} 秒${range.explicitEnd ? '（已指定 range）' : ''}，共 ${summary.tracks ?? '未知'} 个声部。`)
  }
  if (typeof summary.rawEntries === 'number') {
    lines.push(`音符覆盖：原始 ${summary.rawEntries} 项，可用 ${summary.coveredEntries ?? 0} 项，展开为 ${summary.events ?? 0} 个音事件；区间内 ${summary.inRangeEvents ?? 0} 个（旋律 ${summary.melodicEventsInRange ?? 0}，鼓 ${summary.drumEventsInRange ?? 0}）；无效 ${summary.invalidEntries ?? 0} 项。`)
  }
  const byKind = isRecord(summary.byKind) ? summary.byKind : {}
  const issueParts = Object.entries(byKind).map(([kind, count]) => `${ISSUE_LABEL[kind] ?? kind} ${count}`)
  const total = summary.issueCount ?? (Array.isArray(value.issues) ? value.issues.length : 0)
  if (total > 0) {
    lines.push(`谱面线索共 ${total} 条${issueParts.length ? `（${issueParts.join('、')}）` : ''}；是可复核线索，不等于创作错误或实际听感。`)
  } else {
    lines.push('没有发现达到单列阈值的谱面协调线索；这不等于实际演奏或听感没有问题。')
  }
  const selection = isRecord(coverage?.selection) ? coverage.selection : null
  if (selection?.mode === 'scoreTracks') {
    lines.push(`曲名筛选：请求 ${Array.isArray(selection.requested) ? selection.requested.join('、') || '（空）' : '（无）'}；命中 ${Array.isArray(selection.matched) ? selection.matched.join('、') || '无' : '无'}${Array.isArray(selection.unmatched) && selection.unmatched.length ? `；未匹配 ${selection.unmatched.join('、')}` : ''}。`)
  }
  const gaps = Array.isArray(coverage?.gaps) ? coverage.gaps : []
  if (gaps.length) {
    lines.push(`分析缺口 ${gaps.length} 项：`)
    for (const gap of gaps.slice(0, 12)) {
      if (typeof gap === 'string') lines.push(`- ${gap}`)
      else if (isRecord(gap)) lines.push(`- ${[gap.track ?? '', gap.code ?? '', gap.reason ?? '', gap.detail ?? ''].filter(Boolean).join('：')}`)
    }
    if (gaps.length > 12) lines.push(`- 其余 ${gaps.length - 12} 项见 scoreCoord.coverage.gaps。`)
  }
  const issues = Array.isArray(value.issues) ? value.issues : []
  const listedIssues = summaryIssues(issues)
  for (const issue of listedIssues.slice(0, SUMMARY_ISSUE_LIMIT)) {
    if (!isRecord(issue)) continue
    const when = Number.isFinite(issue.startSec) && Number.isFinite(issue.endSec)
      ? `${Number(issue.startSec).toFixed(3)}–${Number(issue.endSec).toFixed(3)}秒`
      : ''
    const voices = Array.isArray(issue.tracks) && issue.tracks.length ? issue.tracks.join('、') : '声部未注明'
    const detail = evidenceText(issue)
    const pitches = issuePitchText(issue)
    const parts = [detail, pitches ? `各声部音名：${pitches}` : ''].filter(Boolean).join('；')
    lines.push(`- ${when ? `${when} ` : ''}${ISSUE_LABEL[issue.kind] ?? issue.kind ?? '未分类'}｜${voices}${parts ? `：${parts}` : ''}`)
  }
  if (issues.length > SUMMARY_ISSUE_LIMIT) {
    lines.push(`文本仅列前 ${SUMMARY_ISSUE_LIMIT} 条；其余 ${issues.length - SUMMARY_ISSUE_LIMIT} 条见结构化结果 scoreCoord.issues；可按声部用 scoreTracks、按时间用 range:{startSec,endSec} 缩小范围后复核。`)
  }
  const project = isRecord(coverage?.project) ? coverage.project : null
  if (project) {
    const counts = isRecord(project.counts) ? project.counts : {}
    lines.push(`工程重建：检查 ${counts.projectTracks ?? 0} 条轨道，其中发声 ${counts.audibleProjectTracks ?? 0} 条；发声片段 ${counts.audibleClips ?? 0} 个，成功对应谱面 ${counts.mappedClips ?? 0} 个；识别来源声部 ${counts.sourceVoices ?? 0} 个，送入分析 ${counts.voicesInScore ?? 0} 个；读取音符记录 ${counts.notesRead ?? 0}，写入 ${counts.notesIncluded ?? 0}，裁剪截短 ${counts.clippedNotes ?? 0}，落在片段窗口外 ${counts.trimmedOutNotes ?? 0}，时序无效 ${counts.invalidNotes ?? 0}。`)
    const projectVoices = Array.isArray(project.voices) ? project.voices : []
    const notable = projectVoices.filter((voice) => voice.included === false || voice.clippedNotes > 0 || voice.invalidNotes > 0)
    for (const voice of notable.slice(0, 12)) {
      lines.push(`- 「${voice.name}」${voice.included === false ? '在生效片段中没有写入音符，未送入分析' : `裁剪截短 ${voice.clippedNotes} 个音符${voice.invalidNotes ? `，时序无效 ${voice.invalidNotes} 项` : ''}`}。`)
    }
    const ignored = Array.isArray(project.ignored) ? project.ignored : []
    if (ignored.length) {
      lines.push(`未进入谱面核查 ${ignored.length} 项：`)
      for (const row of ignored.slice(0, 12)) lines.push(`- ${row.trackName ?? row.trackId ?? '工程'}${row.clipId ? ` / ${row.clipId}` : ''}：${row.detail ?? row.reason}`)
      if (ignored.length > 12) lines.push(`- 其余 ${ignored.length - 12} 项见 scoreCoord.coverage.project.ignored。`)
    }
  }
  const limits = Array.isArray(value.limits) ? value.limits : []
  if (limits.length) {
    lines.push('范围与限制：')
    for (const limit of limits) lines.push(`- ${typeof limit === 'string' ? limit : JSON.stringify(limit)}`)
  }
  return lines
}

function noteFields(note) {
  if (Array.isArray(note)) {
    if (note.length < 2) return null
    const start = typeof note[0] === 'number' ? note[0] : NaN
    const duration = typeof note[1] === 'number' ? note[1] : NaN
    return { start, duration, rebuild: (nextStart, nextDur) => { const copy = note.slice(); copy[0] = nextStart; copy[1] = nextDur; return copy } }
  }
  if (!isRecord(note)) return null
  const startKey = 'start' in note ? 'start' : 't' in note ? 't' : null
  const durKey = 'duration' in note ? 'duration' : 'dur' in note ? 'dur' : 'd' in note ? 'd' : null
  if (!startKey || !durKey) return null
  const start = typeof note[startKey] === 'number' ? note[startKey] : NaN
  const duration = typeof note[durKey] === 'number' ? note[durKey] : NaN
  return {
    start,
    duration,
    rebuild: (nextStart, nextDur) => ({ ...note, [startKey]: nextStart, [durKey]: nextDur }),
  }
}

function emptyStats() {
  return { notesRead: 0, notesIncluded: 0, clippedNotes: 0, trimmedOutNotes: 0, invalidNotes: 0 }
}

function addStats(target, addition) {
  for (const key of Object.keys(target)) target[key] += addition[key] ?? 0
}

function placeTrackNotes(sourceTrack, clip, material) {
  const stats = emptyStats()
  const notes = []
  const clipStart = Number(clip.startSec)
  const inSec = Number(clip.inSec)
  const requestedOut = Number(clip.outSec)
  const materialDuration = Number(material.durationSec)
  const nativeOutSec = Number.isFinite(materialDuration) && materialDuration >= 0 ? Math.min(requestedOut, materialDuration) : requestedOut
  if (![clipStart, inSec, requestedOut, nativeOutSec].every(Number.isFinite) || !(nativeOutSec > inSec)) return { notes, stats }
  const sourceNotes = Array.isArray(sourceTrack.notes) ? sourceTrack.notes : []
  for (const rawNote of sourceNotes) {
    stats.notesRead += 1
    const parsed = noteFields(rawNote)
    if (!parsed || !Number.isFinite(parsed.start) || !Number.isFinite(parsed.duration) || parsed.start < 0 || !(parsed.duration > 0)) {
      stats.invalidNotes += 1
      continue
    }
    const noteStart = parsed.start
    const noteEnd = noteStart + parsed.duration
    const overlapStart = Math.max(noteStart, inSec)
    const overlapEnd = Math.min(noteEnd, nativeOutSec)
    if (!(overlapEnd - overlapStart > EPS)) {
      stats.trimmedOutNotes += 1
      continue
    }
    const nextStart = roundSec(clipStart + overlapStart - inSec)
    const nextDuration = roundSec(overlapEnd - overlapStart)
    if (!(nextDuration > 0)) {
      stats.trimmedOutNotes += 1
      continue
    }
    const clipped = noteStart < inSec - EPS || noteEnd > nativeOutSec + EPS
    notes.push(parsed.rebuild(nextStart, nextDuration))
    stats.notesIncluded += 1
    if (clipped) stats.clippedNotes += 1
  }
  return { notes, stats }
}

function voiceKey(track) {
  const content = JSON.stringify({ name: track.name, drums: track.drums === true || track.kit === true, notes: track.notes ?? [] })
  return createHash('sha1').update(content).digest('hex')
}

function selectSnapshotVoices(document, material, context) {
  const available = document.tracks.filter((track) => isRecord(track) && typeof track.name === 'string' && track.name.trim())
  if (available.length === 0) return { error: { reason: 'snapshot-has-no-voices', detail: '谱面快照没有任何具名声部' } }
  if (material.kind === 'music') return { voices: available }
  if (available.length === 1) return { voices: available }
  if (material.kind !== 'music-stem') {
    return { error: { reason: 'material-not-score-stem', detail: `素材类型 ${material.kind ?? '未记录'} 不是可逐个对应的配乐分轨` } }
  }
  const part = material.source?.performance?.part
  if (Number.isInteger(part) && available.includes(document.tracks[part])) {
    return { voices:[document.tracks[part]],matchedBy:'performance.part' }
  }
  const candidates = [
    material.source?.label,
    material.source?.trackName,
    material.label,
    context.projectTrack?.name,
    context.item?.label,
  ].filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim())
  for (const candidate of candidates) {
    const matches = available.filter((track) => track.name.trim() === candidate)
    if (matches.length === 1) return { voices: matches, matchedBy: candidate }
    if (matches.length > 1) {
      return { error: { reason: 'material-voice-ambiguous', detail: `谱面快照里有多条同名声部「${candidate}」，无法唯一确定分轨对应项` } }
    }
  }
  return {
    error: {
      reason: 'material-voice-unmapped',
      detail: `素材标签「${candidates[0] ?? '未记录'}」在快照声部（${available.map((track) => track.name).join('、')}）中没有唯一对应项`,
    },
  }
}

const SING_SCORE_KIND = 'anyaudio-sing-score'

// A direct singing score is the only material-authored score without tracks;
// it is one voice, and only when its origin, timing and ownership are explicit.
function ownVoicebankSingVoice(document, material) {
  const reject = (detail) => ({ error: { reason: 'material-sing-score-not-own-voicebank', detail } })
  if (!isRecord(document) || document.kind !== SING_SCORE_KIND) {
    return reject(`素材 ${material.id} 登记的谱面不是单唱谱（kind=${String(isRecord(document) ? document.kind : typeof document)}）`)
  }
  if (document.version !== 1) return reject(`素材 ${material.id} 的单唱谱版本 ${String(document.version)} 不受支持`)
  if (document.materialId !== material.id) return reject(`素材 ${material.id} 的单唱谱归属为 ${String(document.materialId)}，与素材不一致`)
  if (document.source !== 'anyaudio_sing') return reject(`素材 ${material.id} 的单唱谱来源为 ${String(document.source)}，不是 anyaudio_sing 直唱`)
  if (document.method !== 'direct') return reject(`素材 ${material.id} 的单唱谱生成方式为 ${String(document.method)}，不是自有声库直唱`)
  if (document.estimated !== false) return reject(`素材 ${material.id} 的单唱谱未标明非估算，不能当作原始直唱谱`)
  if (document.timebase !== 'absolute') return reject(`素材 ${material.id} 的单唱谱时间基准为 ${String(document.timebase)}，不能与素材时间直接对齐`)
  if (typeof document.voicebank !== 'string' || !document.voicebank.trim()) return reject(`素材 ${material.id} 的单唱谱没有记录声库，无法确认自有声库直唱`)
  if (!Array.isArray(document.notes)) return reject(`素材 ${material.id} 的单唱谱缺少 notes 数组`)
  return { voice: { name: `单唱谱 ${material.id}`, notes: document.notes } }
}

/**
 * Rebuild the nominal score of audible project clips on the project timeline.
 * Only project.json, the material index and their frozen score snapshots are read.
 */
export async function buildProjectScore({ workspaceRoot, projectId }) {
  let project
  let index
  try {
    project = await readProject(workspaceRoot, projectId)
    index = await readMaterialIndex(workspaceRoot, projectId)
  } catch (error) {
    throw new Error(`读取已保存工程 ${projectId} 失败：${error.message}`)
  }
  const dir = projectDir(workspaceRoot, projectId)
  const materialById = new Map((index.materials ?? []).map((material) => [material.id, material]))
  const anySolo = (project.tracks ?? []).some((track) => track.solo === true)
  const ignored = []
  const projectClips = []
  const voices = new Map()
  const snapshotCache = new Map()
  let projectScoreTitle = null
  const counts = {
    projectTracks: (project.tracks ?? []).length,
    audibleProjectTracks: 0,
    audibleClips: 0,
    mappedClips: 0,
    sourceVoices: 0,
    voicesInScore: 0,
    notesRead: 0,
    notesIncluded: 0,
    clippedNotes: 0,
    trimmedOutNotes: 0,
    invalidNotes: 0,
  }

  const snapshotFor = async (material) => {
    if (snapshotCache.has(material.id)) return snapshotCache.get(material.id)
    const snapshotRel = material.source?.snapshot
    const scoreRel = material.source?.score
    const singingScore = material.kind === 'sing' && typeof scoreRel === 'string' && scoreRel.trim() !== ''
    if (!singingScore && (typeof snapshotRel !== 'string' || !snapshotRel.trim())) {
      const failure = { error: { reason: 'material-has-no-score-snapshot', detail: '素材没有配乐谱面快照，可能来自音频导入、配音、演唱或音效，不能仅凭文件名推谱' } }
      snapshotCache.set(material.id, failure)
      return failure
    }
    const rel = singingScore ? scoreRel : snapshotRel
    let document
    try {
      const sourcePath = resolveInside(dir, rel, singingScore ? `material ${material.id} singing score` : `material ${material.id} score snapshot`)
      document = await readJsonFile(sourcePath, singingScore ? `素材 ${material.id} 的单唱谱面` : `素材 ${material.id} 的谱面快照`)
      if (!singingScore) checkScoreShape(document, `素材 ${material.id} 的谱面快照`)
    } catch (error) {
      const failure = { error: { reason: 'material-score-snapshot-unreadable', detail: error.message } }
      snapshotCache.set(material.id, failure)
      return failure
    }
    let singVoice = null
    if (singingScore) {
      const converted = ownVoicebankSingVoice(document, material)
      if (converted.error) {
        const failure = { error: converted.error }
        snapshotCache.set(material.id, failure)
        return failure
      }
      singVoice = converted.voice
    }
    const value = singVoice ? { document, singVoice, source: rel } : { document, source: rel }
    snapshotCache.set(material.id, value)
    return value
  }

  for (const track of project.tracks ?? []) {
    if (anySolo && track.solo !== true) {
      ignored.push({ trackId: track.id, trackName: track.name, reason: 'track-not-soloed', detail: '其他轨道处于独奏状态，这条轨道不发声' })
      continue
    }
    if (track.muted === true) {
      ignored.push({ trackId: track.id, trackName: track.name, reason: 'track-muted', detail: '轨道已静音' })
      continue
    }
    counts.audibleProjectTracks += 1
    for (const item of track.items ?? []) {
      if (item.muted === true) {
        ignored.push({ trackId: track.id, trackName: track.name, clipId: item.id, clipLabel: item.label ?? '', materialId: item.material, reason: 'clip-muted', detail: '片段已静音' })
        continue
      }
      counts.audibleClips += 1
      const material = materialById.get(item.material)
      if (!material) {
        ignored.push({ trackId: track.id, trackName: track.name, clipId: item.id, clipLabel: item.label ?? '', materialId: item.material, reason: 'material-missing', detail: `片段引用的素材 ${item.material} 不在工程素材清单中` })
        continue
      }
      const snapshot = await snapshotFor(material)
      if (snapshot.error) {
        ignored.push({ trackId: track.id, trackName: track.name, clipId: item.id, clipLabel: item.label ?? '', materialId: material.id, reason: snapshot.error.reason, detail: snapshot.error.detail })
        continue
      }
      const selection = snapshot.singVoice
        ? { voices: [snapshot.singVoice] }
        : selectSnapshotVoices(snapshot.document, material, { projectTrack: track, item })
      if (selection.error) {
        ignored.push({ trackId: track.id, trackName: track.name, clipId: item.id, clipLabel: item.label ?? '', materialId: material.id, reason: selection.error.reason, detail: selection.error.detail })
        continue
      }
      counts.mappedClips += 1
      if (projectScoreTitle === null) projectScoreTitle = titleOf(snapshot.document)
      const clipEntry = {
        trackId: track.id,
        trackName: track.name,
        clipId: item.id,
        clipLabel: item.label ?? '',
        materialId: material.id,
        materialKind: material.kind ?? null,
        snapshot: snapshot.source,
        startSec: Number(item.startSec),
        inSec: Number(item.inSec),
        requestedOutSec: Number(item.outSec),
        nativeOutSec: Number.isFinite(Number(material.durationSec)) ? Math.min(Number(item.outSec), Number(material.durationSec)) : Number(item.outSec),
        voices: [],
      }
      for (const sourceTrack of selection.voices) {
        const key = voiceKey(sourceTrack)
        let voice = voices.get(key)
        if (!voice) {
          const drums = sourceTrack.drums === true || sourceTrack.kit === true
          const outputTrack = { ...sourceTrack, notes: [] }
          if (drums) outputTrack.drums = true
          voice = { key, outputTrack, name: sourceTrack.name, materials: new Set(), projectTracks: new Set(), clips: new Set(), stats: emptyStats() }
          voices.set(key, voice)
        }
        const placed = placeTrackNotes(sourceTrack, item, material)
        voice.outputTrack.notes.push(...placed.notes)
        addStats(voice.stats, placed.stats)
        voice.materials.add(material.id)
        voice.projectTracks.add(track.name)
        if (!voice.clips.has(item.id)) voice.clips.add(item.id)
        if (!clipEntry.voices.includes(sourceTrack.name)) clipEntry.voices.push(sourceTrack.name)
        addStats(counts, placed.stats)
      }
      projectClips.push(clipEntry)
    }
  }

  counts.sourceVoices = voices.size
  const voiceRows = []
  const scoreTracks = []
  for (const voice of voices.values()) {
    const included = voice.stats.notesIncluded > 0
    voiceRows.push({
      name: voice.name,
      drums: voice.outputTrack.drums === true,
      included,
      materialIds: [...voice.materials],
      projectTracks: [...voice.projectTracks],
      clipIds: [...voice.clips],
      ...voice.stats,
    })
    if (!included) continue
    voice.outputTrack.notes.sort((a, b) => {
      const startA = Array.isArray(a) ? a[0] : (a.start ?? a.t)
      const startB = Array.isArray(b) ? b[0] : (b.start ?? b.t)
      return startA - startB
    })
    scoreTracks.push(voice.outputTrack)
  }
  counts.voicesInScore = scoreTracks.length
  const coverage = {
    projectId: project.id,
    name: project.name,
    timeOrigin: 'project',
    counts,
    voices: voiceRows,
    clips: projectClips,
    ignored,
  }
  if (scoreTracks.length === 0) {
    const why = ignored.slice(0, 4).map((row) => row.detail).join('；')
    throw new Error(`工程「${project.name}」(${project.id}) 没有可核查的谱面声部：${counts.audibleClips === 0 ? '没有发声的片段（轨道或片段已静音，或其它轨道独奏）。' : '发声片段未写出任何音符，或素材无法与谱面声部对应。'}${why ? ` ${why}` : ''} score_coord 的工程模式只读取带配乐谱面快照的已保存素材，不会解码音频或猜测声部。`)
  }
  return {
    score: { ...(projectScoreTitle ? { title: projectScoreTitle } : {}), tracks: scoreTracks },
    coverage,
    source: { kind: 'project', projectId: project.id, name: project.name, timeOrigin: 'project' },
  }
}

/**
 * One pure-score entry point: choose exactly one of score, scoreData or project.
 * No audio, model, worker, settings check or job folder is used here.
 */
export async function runScoreCoord(args, { workspaceRoot }) {
  if (!isRecord(args)) throw new Error('anyaudio_ears score_coord 需要参数对象。')
  for (const [key, label] of Object.entries(UNSUPPORTED_ARGS)) {
    if (hasOption(args[key])) {
      throw new Error(`tasks:["score_coord"] 是独立的纯谱面任务，不接受${label}。只从 score（谱面路径）、scoreData（内联谱面对象）、project（已保存工程 id）中选择一种输入，可另带 scoreTracks 与 range；不要同时调用其它任务。`)
    }
  }
  const scoreFile = typeof args.score === 'string' ? args.score.trim() : ''
  const hasScoreData = args.scoreData !== undefined && args.scoreData !== null
  const projectId = typeof args.project === 'string' ? args.project.trim() : ''
  const chosen = [scoreFile ? 'score' : null, hasScoreData ? 'scoreData' : null, projectId ? 'project' : null].filter(Boolean)
  if (chosen.length === 0) {
    throw new Error('tasks:["score_coord"] 需要且只能选择一种输入：score（谱面文件的绝对路径或相对工作区路径）、scoreData（内联原谱或导出谱对象）、project（已保存工程 id）。例如 {"tasks":["score_coord"],"project":"prj_xxx"}；可选 scoreTracks 曲名筛选与 range:{startSec,endSec} 秒区间。')
  }
  if (chosen.length > 1) {
    throw new Error(`tasks:["score_coord"] 只能选择一种输入，现在同时给了 ${chosen.join('、')}；请只保留 score、scoreData、project 中的一个。`)
  }
  if (scoreFile) {
    const absolute = isAbsolute(scoreFile) ? scoreFile : resolve(workspaceRoot, scoreFile)
    const document = await readJsonFile(absolute, '谱面文件')
    checkScoreShape(document, '谱面文件')
    const analysis = runAnalysis(document, args)
    return {
      ...analysis,
      source: { kind: 'score', file: displayPath(workspaceRoot, absolute), title: titleOf(document), timeOrigin: 'score' },
    }
  }
  if (hasScoreData) {
    checkScoreShape(args.scoreData, '内联谱面 scoreData ')
    const analysis = runAnalysis(args.scoreData, args)
    return {
      ...analysis,
      source: { kind: 'scoreData', title: titleOf(args.scoreData), timeOrigin: 'score' },
    }
  }
  const built = await buildProjectScore({ workspaceRoot, projectId })
  const analysis = runAnalysis(built.score, args)
  const existingCoverage = isRecord(analysis.coverage) ? analysis.coverage : null
  const coverage = existingCoverage
    ? { ...existingCoverage, project: built.coverage }
    : { project: built.coverage }
  const limits = Array.isArray(analysis.limits) ? [...analysis.limits] : analysis.limits === undefined ? [] : [analysis.limits]
  for (const limit of PROJECT_LIMITS) if (!limits.includes(limit)) limits.push(limit)
  return { ...analysis, source: built.source, coverage, limits }
}
