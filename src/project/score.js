/**
 * 演唱谱：一个演唱素材生成时的音高、起始、时长和歌词，加上重新演唱
 * 所需的声库与设备记录（耳朵产品方案 §4「谱面归属与旧工程」）。
 *
 * 谱在素材生成时冻结成 `sources/<materialId>.score.json`，之后只读：
 * 应用修改会生成一个新素材，原素材和它的谱都不动。卷帘窗的未应用草稿
 * 另存 `project.roll-drafts.json`，按片段标识分开，所以复制片段后改谱
 * 只影响副本。
 *
 * 所有时间都以秒为单位，并且和素材文件的时间轴一一对应（新素材的
 * 静默也保留在文件里）。旧素材没有谱时只报告能读到什么，绝不凭空造谱。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { assertId, resolveInside, SOURCES_DIR } from './paths.js'
import { nowIso } from './schema.js'
import { atomicWriteJson } from './store.js'

export const SCORE_KIND = 'anyaudio-sing-score'
export const SCORE_VERSION = 1
export const MAX_SCORE_NOTES = 20000
export const MAX_SCORE_SECONDS = 15 * 60
export const MIN_NOTE_SEC = 0.02
export const MAX_LYRIC_LENGTH = 64

const NOTE_ID = /^n[1-9][0-9]*$/
const EPS = 1e-6

export class ScoreError extends Error {
  constructor(message) {
    super(message)
    this.name = 'ScoreError'
  }
}

function fail(message) {
  throw new ScoreError(message)
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6
}

function sameNumber(a, b) {
  return Math.abs(Number(a) - Number(b)) <= 1e-9
}

/** 音符是否完全相同（标识之外的四项）。 */
export function sameNote(a, b) {
  return Boolean(a && b) &&
    sameNumber(a.start, b.start) &&
    sameNumber(a.dur, b.dur) &&
    a.midi === b.midi &&
    String(a.lyric ?? '') === String(b.lyric ?? '')
}

function readLyric(value, label) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') fail(`${label}的歌词必须是字符串`)
  if (value.length > MAX_LYRIC_LENGTH) fail(`${label}的歌词超过 ${MAX_LYRIC_LENGTH} 个字符`)
  return value
}

/**
 * 一个音符：对象或四元数组。导入的谱常常没有标识，这里不编造标识，
 * 由 normalize 在排序之后统一发放。
 */
function readNote(raw, label) {
  if (Array.isArray(raw)) {
    if (raw.length < 3) fail(`${label}必须是 [起始, 时长, 音高, 歌词]`)
    raw = { start: raw[0], dur: raw[1], midi: raw[2], lyric: raw[3] }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(`${label}不是有效对象`)
  if (!isFiniteNumber(raw.start) || raw.start < 0) fail(`${label}的起始必须是大于等于 0 的秒数`)
  if (!isFiniteNumber(raw.dur) || raw.dur < MIN_NOTE_SEC - EPS) fail(`${label}的时长不能短于 ${MIN_NOTE_SEC} 秒`)
  if (!Number.isInteger(raw.midi) || raw.midi < 0 || raw.midi > 127) fail(`${label}的音高必须是 0-127 的整数`)
  const note = { start: round6(raw.start), dur: round6(raw.dur), midi: raw.midi, lyric: readLyric(raw.lyric, label) }
  if (note.start + note.dur > MAX_SCORE_SECONDS + EPS) fail(`${label}超出了 ${MAX_SCORE_SECONDS / 60} 分钟上限`)
  if (raw.id !== undefined) {
    if (typeof raw.id !== 'string' || !NOTE_ID.test(raw.id)) fail(`${label}的标识无效`)
    note.id = raw.id
  }
  return note
}

function sortNotes(notes) {
  return notes
    .map((note, index) => ({ note, index }))
    .sort((a, b) => a.note.start - b.note.start || a.index - b.index)
    .map((entry) => entry.note)
}

function requireUniqueIds(notes) {
  const seen = new Set()
  for (const note of notes) {
    if (!note.id) continue
    if (seen.has(note.id)) fail(`音符标识「${note.id}」重复`)
    seen.add(note.id)
  }
}

/** 按起点稳定排序并补齐标识；同起点保持原有顺序。 */
function assignIds(rawNotes) {
  const notes = sortNotes(rawNotes)
  requireUniqueIds(notes)
  let max = 0
  for (const note of notes) {
    if (note.id) max = Math.max(max, Number(note.id.slice(1)))
  }
  let next = max + 1
  for (const note of notes) {
    if (!note.id) note.id = `n${next++}`
  }
  return notes
}

function notesEndSec(notes) {
  return notes.reduce((end, note) => Math.max(end, note.start + note.dur), 0)
}

/**
 * 没有显式分句时按连续音组合并：停顿超过 maxGapSec 就另起一句。
 * 只用于导入的谱和新增在空白处的音，不把估算结果写成「确认的分句」。
 */
export function derivePhrases(notes, { maxGapSec = 0.05 } = {}) {
  const sorted = [...notes].sort((a, b) => a.start - b.start)
  const phrases = []
  let current = null
  for (const note of sorted) {
    if (current && note.start <= current.scoreEnd + maxGapSec + EPS) {
      current.scoreEnd = Math.max(current.scoreEnd, note.start + note.dur)
      continue
    }
    current = { scoreStart: note.start, scoreEnd: note.start + note.dur }
    phrases.push(current)
  }
  return phrases.map((phrase, index) => ({
    index,
    scoreStart: round6(phrase.scoreStart),
    scoreEnd: round6(phrase.scoreEnd),
    materialStart: round6(phrase.scoreStart),
    materialEnd: round6(phrase.scoreEnd),
  }))
}

function readPhrases(raw, notes, materialDurationSec) {
  if (raw === undefined || raw === null) return derivePhrases(notes)
  if (!Array.isArray(raw)) fail('phrases 必须是数组')
  const phrases = raw.map((phrase, index) => {
    const label = `第 ${index + 1} 句`
    if (!phrase || typeof phrase !== 'object' || Array.isArray(phrase)) fail(`${label}不是有效对象`)
    const scoreStart = isFiniteNumber(phrase.scoreStart) ? phrase.scoreStart : phrase.start
    const scoreEnd = isFiniteNumber(phrase.scoreEnd) ? phrase.scoreEnd : phrase.end
    if (!isFiniteNumber(scoreStart) || scoreStart < -EPS) fail(`${label}的起点无效`)
    if (!isFiniteNumber(scoreEnd) || scoreEnd <= scoreStart + EPS) fail(`${label}的终点必须晚于起点`)
    const materialStart = isFiniteNumber(phrase.materialStart) ? phrase.materialStart : scoreStart
    const materialEnd = isFiniteNumber(phrase.materialEnd) ? phrase.materialEnd : scoreEnd
    if (materialStart < -EPS) fail(`${label}的素材起点无效`)
    if (materialEnd < materialStart - EPS) fail(`${label}的素材终点不能早于起点`)
    return {
      index,
      scoreStart: round6(scoreStart),
      scoreEnd: round6(scoreEnd),
      materialStart: round6(materialStart),
      materialEnd: round6(Math.max(materialStart, materialEnd)),
    }
  })
  for (const phrase of phrases) {
    if (phrase.scoreStart > materialDurationSec + EPS) fail('分句超出了素材时长')
  }
  return phrases.sort((a, b) => a.materialStart - b.materialStart).map((phrase, index) => ({ ...phrase, index }))
}

/**
 * 校验并规范化一份谱。`materialId` 缺省时保留原值；音色/设备允许为空，
 * 因为旧记录或导入的谱可能确实没有这些信息。
 */
export function normalizeScore(raw, { materialId } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('谱不是有效对象')
  if (raw.kind !== undefined && raw.kind !== SCORE_KIND) fail(`这不是演唱谱（kind=${String(raw.kind)}）`)
  const version = raw.version === undefined ? SCORE_VERSION : raw.version
  if (version !== SCORE_VERSION) fail(`谱版本 ${String(version)} 不受支持，需要第 ${SCORE_VERSION} 版`)
  if (!Array.isArray(raw.notes)) fail('谱缺少 notes')
  if (raw.notes.length === 0) fail('谱里没有音符')
  if (raw.notes.length > MAX_SCORE_NOTES) fail(`谱里的音符超过 ${MAX_SCORE_NOTES} 个`)

  const notes = assignIds(raw.notes.map((note, index) => readNote(note, `第 ${index + 1} 个音符`)))
  const scoreEnd = notesEndSec(notes)
  const durationSec = isFiniteNumber(raw.durationSec) ? raw.durationSec : Math.max(scoreEnd, 0)
  if (!isFiniteNumber(durationSec) || durationSec <= 0) fail('谱的时长必须是正数秒')
  if (durationSec > MAX_SCORE_SECONDS + EPS) fail(`谱超过了 ${MAX_SCORE_SECONDS / 60} 分钟上限`)
  const materialDurationSec = isFiniteNumber(raw.materialDurationSec) ? raw.materialDurationSec : durationSec
  if (materialDurationSec <= 0) fail('素材时长必须是正数秒')

  let seq = Number.isInteger(raw.seq) && raw.seq > 0 ? raw.seq : 1
  for (const note of notes) seq = Math.max(seq, Number(note.id.slice(1)) + 1)

  const voicebank = raw.voicebank === undefined || raw.voicebank === null
    ? null
    : (typeof raw.voicebank === 'string' && raw.voicebank.trim() ? raw.voicebank.trim() : fail('voicebank 必须是非空字符串或 null'))
  const device = raw.device === undefined || raw.device === null
    ? null
    : (['auto', 'cpu', 'cuda'].includes(raw.device) ? raw.device : fail('device 必须是 auto / cpu / cuda'))
  const sampleRate = raw.sampleRate === undefined || raw.sampleRate === null
    ? null
    : (Number.isInteger(raw.sampleRate) && raw.sampleRate >= 8000 && raw.sampleRate <= 192000 ? raw.sampleRate : fail('sampleRate 无效'))

  return {
    kind: SCORE_KIND,
    version: SCORE_VERSION,
    materialId: materialId ?? (typeof raw.materialId === 'string' ? raw.materialId : null),
    source: typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim() : 'unknown',
    // 这份谱是怎么唱出来的：耳朵引用来源走达标版，直创与旧工程保持原行为。
    // 旧谱没有这个字段，一律按直创处理。
    method: raw.method === 'ears' ? 'ears' : 'direct',
    estimated: raw.estimated === true,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso(),
    timebase: raw.timebase === 'phrase-relative' ? 'phrase-relative' : 'absolute',
    durationSec: round6(Math.max(durationSec, scoreEnd)),
    materialDurationSec: round6(materialDurationSec),
    sampleRate,
    voicebank,
    device,
    notes: notes.map((note) => ({ id: note.id, start: note.start, dur: note.dur, midi: note.midi, lyric: note.lyric })),
    phrases: readPhrases(raw.phrases, notes, Math.max(durationSec, scoreEnd, materialDurationSec)),
    seq,
  }
}

/** 从工具参数生成一份可保存的谱；phraseSpans 是每句的渲染起止。 */
export function buildScore({
  notes,
  phrases,
  voicebank = null,
  device = null,
  sampleRate = null,
  source = 'anyaudio_sing',
  method = 'direct',
  materialDurationSec,
  durationSec,
  createdAt = nowIso(),
} = {}) {
  if (!Array.isArray(notes) || notes.length === 0) fail('生成谱需要非空的 notes')
  return normalizeScore({
    kind: SCORE_KIND,
    version: SCORE_VERSION,
    source,
    method: method === 'ears' ? 'ears' : 'direct',
    createdAt,
    voicebank,
    device,
    sampleRate,
    notes,
    phrases,
    durationSec: durationSec ?? materialDurationSec,
    materialDurationSec: materialDurationSec ?? durationSec,
  })
}

/** 送进唱歌工具的四个字段：[起始, 时长, 音高, 歌词]。 */
export function scoreToSingNotes(score) {
  return (score?.notes ?? []).map((note) => [note.start, note.dur, note.midi, note.lyric])
}

/**
 * 导出 MIDI 时可表达的音符与歌词（方案 §4「谱面归属」）。
 * 时间仍以秒给出，由 MIDI 导出按自己的分辨率换算；不做量化，
 * 因为量化的时值就丢掉了卷帘窗里可撤销的原始时值。
 */
export function scoreToMidiNotes(score, { offsetSec = 0 } = {}) {
  if (!score || !Array.isArray(score.notes)) fail('缺少可导出的谱')
  const shift = isFiniteNumber(offsetSec) ? offsetSec : 0
  return score.notes
    .map((note) => ({
      startSec: round6(note.start + shift),
      durSec: round6(note.dur),
      midi: note.midi,
      lyric: note.lyric,
    }))
    .filter((note) => note.durSec > 0)
    .sort((a, b) => a.startSec - b.startSec)
}

/**
 * 改谱后被影响的渲染区域（方案 §4 第 5 条：只重唱受影响片段）。
 *
 * 以素材里的原句为单位：改动一个音只重唱它所在的句；移到别的句就两句都
 * 重唱；新增在停顿里的音不碰旁边的句，只补那一小段。删除的音没有新内容，
 * 区域留给拼接阶段清零。
 */
export function planRegions(baseScore, nextNotes) {
  if (!baseScore || !Array.isArray(baseScore.notes)) fail('缺少原谱，无法计算重唱范围')
  if (!Array.isArray(nextNotes)) fail('缺少修改后的音符')
  const baseNotes = baseScore.notes
  const baseById = new Map(baseNotes.map((note) => [note.id, note]))
  const changes = []
  for (const note of nextNotes) {
    const before = baseById.get(note.id)
    if (!before) changes.push({ before: null, after: note })
    else {
      if (!sameNote(before, note)) changes.push({ before, after: note })
      baseById.delete(note.id)
    }
  }
  for (const before of baseById.values()) changes.push({ before, after: null })
  if (changes.length === 0) return []

  const basePhrases = baseScore.phrases?.length ? baseScore.phrases : derivePhrases(baseNotes)
  const phraseAt = (start) => basePhrases.find((phrase) =>
    start >= phrase.scoreStart - EPS && start < phrase.scoreEnd - EPS) ?? null

  const regions = []
  const push = (region) => {
    if (region.materialEnd - region.materialStart < MIN_NOTE_SEC) return
    regions.push({
      scoreStart: round6(region.scoreStart),
      scoreEnd: round6(region.scoreEnd),
      materialStart: round6(region.materialStart),
      materialEnd: round6(region.materialEnd),
    })
  }
  for (const change of changes) {
    const beforePhrase = change.before ? phraseAt(change.before.start) : null
    if (beforePhrase) {
      push({ ...beforePhrase })
    } else if (change.before) {
      push({
        scoreStart: change.before.start,
        scoreEnd: change.before.start + change.before.dur,
        materialStart: change.before.start,
        materialEnd: change.before.start + change.before.dur,
      })
    }
    const afterPhrase = change.after ? phraseAt(change.after.start) : null
    if (afterPhrase) {
      push({ ...afterPhrase })
    } else if (change.after) {
      // 新音落在原谱的停顿里：只补这一小段。同句相邻的新音会在这里合并。
      push({
        scoreStart: change.after.start,
        scoreEnd: change.after.start + change.after.dur,
        materialStart: change.after.start,
        materialEnd: change.after.start + change.after.dur,
      })
    }
  }

  regions.sort((a, b) => a.materialStart - b.materialStart)
  const merged = []
  for (const region of regions) {
    const last = merged[merged.length - 1]
    if (last && region.materialStart <= last.materialEnd + 1e-3) {
      last.materialEnd = Math.max(last.materialEnd, region.materialEnd)
      last.scoreStart = Math.min(last.scoreStart, region.scoreStart)
      last.scoreEnd = Math.max(last.scoreEnd, region.scoreEnd)
      continue
    }
    merged.push({ ...region })
  }

  return merged.map((region, index) => {
    const notes = nextNotes
      .filter((note) => note.start < region.scoreEnd + 1e-3 && note.start + note.dur > region.scoreStart - 1e-3)
      .map((note) => ({ ...note, offsetStart: round6(Math.max(0, note.start - region.scoreStart)) }))
    return { index, ...region, notes }
  })
}

/** 改声库/设备要整首重唱；只改音符时只重唱受影响句。 */
export function allPhraseRegions(score) {
  const phrases = score.phrases?.length ? score.phrases : derivePhrases(score.notes)
  return phrases.map((phrase, index) => ({
    index,
    scoreStart: phrase.scoreStart,
    scoreEnd: phrase.scoreEnd,
    materialStart: phrase.materialStart,
    materialEnd: phrase.materialEnd,
    notes: score.notes
      .filter((note) => note.start < phrase.scoreEnd + 1e-3 && note.start + note.dur > phrase.scoreStart - 1e-3)
      .map((note) => ({ ...note, offsetStart: round6(Math.max(0, note.start - phrase.scoreStart)) })),
  }))
}

export function scoreRelPath(materialId) {
  return `${SOURCES_DIR}/${assertId(materialId, 'material id')}.score.json`
}

export function scorePath(projectDirPath, materialId) {
  return resolveInside(projectDirPath, scoreRelPath(materialId), 'score path')
}

/** 读谱文件；文件不存在返回 null，内容无效则抛错（不静默吞掉）。 */
export async function readScoreFile(projectDirPath, materialId) {
  const path = scorePath(projectDirPath, materialId)
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  let raw
  try {
    raw = JSON.parse(text)
  } catch (error) {
    fail(`${materialId} 的谱不是有效 JSON：${error.message}`)
  }
  return normalizeScore(raw, { materialId })
}

/** 写谱（只由生成或显式导入调用；覆盖同一素材的谱要调用方明确要求）。 */
export async function writeScoreFile(projectDirPath, materialId, rawScore) {
  const score = normalizeScore(rawScore, { materialId })
  const path = scorePath(projectDirPath, materialId)
  await atomicWriteJson(path, score)
  return { score, relPath: scoreRelPath(materialId), path }
}

/**
 * 一个素材当前能不能编辑。
 *
 * 依据是素材来源记录的谱，不是轨道类型：旧《小星星》的演唱轨被归为 tts，
 * 但轨道分类从来不是「有没有谱」的证据（方案 §4）。
 */
export async function resolveMaterialScore(projectDirPath, material) {
  if (!material || typeof material !== 'object') fail('缺少素材记录')
  const source = material.source ?? {}
  const kind = material.kind ?? source.kind ?? null
  const base = {
    materialId: material.id,
    materialKind: kind,
    durationSec: material.durationSec,
    editable: false,
    origin: 'none',
    score: null,
    legacy: null,
    reasonCode: 'none',
    reason: '',
  }
  const scoreRel = typeof source.score === 'string' ? source.score : null
  if (scoreRel) {
    try {
      const path = resolveInside(projectDirPath, scoreRel, 'material source.score')
      const raw = JSON.parse(await readFile(path, 'utf8'))
      const score = normalizeScore(raw, { materialId: material.id })
      return { ...base, editable: true, origin: 'score', score, reason: '' }
    } catch (error) {
      return {
        ...base,
        editable: false,
        origin: 'broken-score',
        reasonCode: 'score-unreadable',
        reason: `谱文件读不出来：${error.message}`,
      }
    }
  }

  const snapshotRel = typeof source.snapshot === 'string' ? source.snapshot : null
  let snapshot = null
  if (snapshotRel) {
    try {
      snapshot = JSON.parse(await readFile(resolveInside(projectDirPath, snapshotRel, 'material source.snapshot'), 'utf8'))
    } catch {
      snapshot = null
    }
  }

  if (snapshot && Array.isArray(snapshot.notes) && snapshot.notes.length > 0) {
    // 早期写作工具可能把音谱写在快照里；能读就按谱打开，但标明它来自快照。
    try {
      const score = normalizeScore({ ...snapshot, source: snapshot.source ?? 'sing-snapshot' }, { materialId: material.id })
      return { ...base, editable: true, origin: 'snapshot', score, reason: '' }
    } catch (error) {
      return {
        ...base,
        editable: false,
        origin: 'legacy',
        reasonCode: 'snapshot-incomplete',
        reason: `旧快照里的谱不完整：${error.message}`,
        legacy: legacyInfo(snapshot, snapshotRel),
      }
    }
  }

  if (kind === 'sing') {
    return {
      ...base,
      editable: false,
      origin: 'legacy',
      reasonCode: 'legacy-no-score',
      reason: '旧演唱素材只保存了歌词和渲染设备，没有音高与时值；可以导入已有谱，或恢复成估算谱后再改。',
      legacy: legacyInfo(snapshot, snapshotRel),
    }
  }

  return {
    ...base,
    editable: false,
    origin: 'none',
    reasonCode: 'no-score',
    reason: kind === 'imported' || kind === 'tts'
      ? '这段声音没有谱。可以导入已有谱，或等耳朵安装后从人声恢复。'
      : '这个素材没有可编辑的演唱谱。',
  }
}

function legacyInfo(snapshot, snapshotRel) {
  return {
    text: typeof snapshot?.text === 'string' ? snapshot.text : '',
    device: typeof snapshot?.device === 'string' ? snapshot.device : null,
    voicebank: typeof snapshot?.voicebank === 'string' ? snapshot.voicebank : null,
    snapshot: snapshotRel,
  }
}

/** 导入/恢复谱：只接受完整谱，调用方必须标明来源，估算要显式标记。 */
export function prepareImportedScore(raw, {
  materialId, materialDurationSec, source = 'imported', method = 'direct', estimated = false,
} = {}) {
  const body = Array.isArray(raw) ? { notes: raw } : raw
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('导入的谱必须是对象或音符数组')
  const notes = body.notes
  if (!Array.isArray(notes) || notes.length === 0) fail('导入的谱没有音符')
  const durationSec = isFiniteNumber(body.durationSec)
    ? body.durationSec
    : Math.max(notesEndSec(notes.map((note, index) => readNote(note, `第 ${index + 1} 个音符`))), 0)
  return normalizeScore({
    kind: SCORE_KIND,
    version: SCORE_VERSION,
    source,
    method: method === 'ears' ? 'ears' : 'direct',
    estimated: estimated === true,
    createdAt: nowIso(),
    notes,
    phrases: body.phrases,
    durationSec,
    materialDurationSec: isFiniteNumber(materialDurationSec) ? materialDurationSec : durationSec,
    voicebank: body.voicebank ?? null,
    device: body.device ?? null,
    sampleRate: body.sampleRate ?? null,
  }, { materialId })
}

// ---------------------------------------------------------------------------
// 未应用草稿：按片段（itemId）分开，复制片段后改谱只影响副本。

function draftFilePath(projectDirPath) {
  return join(projectDirPath, 'project.roll-drafts.json')
}

function validateDraftEntry(entry, key) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(`草稿「${key}」无效`)
  if (typeof entry.itemId !== 'string' || !entry.itemId) fail(`草稿「${key}」缺少片段标识`)
  if (typeof entry.materialId !== 'string' || !entry.materialId) fail(`草稿「${key}」缺少素材标识`)
  const score = normalizeScore(entry.score, { materialId: entry.materialId })
  return {
    itemId: entry.itemId,
    trackId: typeof entry.trackId === 'string' ? entry.trackId : null,
    materialId: entry.materialId,
    updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : nowIso(),
    score,
  }
}

export async function readRollDrafts(projectDirPath) {
  let raw
  try {
    raw = JSON.parse(await readFile(draftFilePath(projectDirPath), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    fail(`改谱草稿读不出来：${error.message}`)
  }
  const drafts = raw?.drafts
  if (!drafts || typeof drafts !== 'object' || Array.isArray(drafts)) fail('改谱草稿文件格式无效')
  const out = {}
  for (const [key, entry] of Object.entries(drafts)) {
    try {
      out[key] = validateDraftEntry(entry, key)
    } catch {
      // 一个坏草稿不能挡住其他片段继续打开。
    }
  }
  return out
}

export async function writeRollDraft(projectDirPath, itemId, entry) {
  if (!itemId || typeof itemId !== 'string') fail('缺少片段标识')
  const drafts = await readRollDrafts(projectDirPath)
  drafts[itemId] = validateDraftEntry({ ...entry, itemId }, itemId)
  await atomicWriteJson(draftFilePath(projectDirPath), { drafts })
  return drafts[itemId]
}

export async function deleteRollDraft(projectDirPath, itemId) {
  const drafts = await readRollDrafts(projectDirPath)
  if (!(itemId in drafts)) return false
  delete drafts[itemId]
  await atomicWriteJson(draftFilePath(projectDirPath), { drafts })
  return true
}
