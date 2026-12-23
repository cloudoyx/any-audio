/**
 * 耳朵任务 → 唱歌工具的谱面引用（anyaudio_sing 的 earsJob）。
 *
 * 耳朵把整首歌写成 .anyaudio/ears/<任务>/score.json：每个音有起点、时长、
 * 音高、歌词，分句在 review 里（report.json 的 phrases_detail 是同一份）。
 * 让 Agent 把这串数字抄进 anyaudio_sing 既占上下文又容易改错时间；更糟的是
 * score.json 没有显式休止，抄成一条长串时 20 句会被引擎合并成一段。
 *
 * 所以这里把「引用」做成输入：sing 传 earsJob，本模块按真实分句组装出带
 * 显式休止的四字段音符。只读、只认工作区自己的 .anyaudio/ears/<任务>/，
 * 不改底谱；歌词修改只按音符索引改副本，时间、音高、延音原样保留。
 */

import { existsSync, realpathSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'

export const EARS_JOB_DIR = join('.anyaudio', 'ears')
export const MAX_JOB_NAME = 240
export const MAX_SCORE_BYTES = 32 * 1024 * 1024
export const MAX_NOTES = 20000
export const MAX_LYRIC_LENGTH = 64
const EPS = 1e-6
const SPLIT_MARKER_SEC = 0.001

/** 工作区的耳朵任务根目录。 */
export function earsJobsRoot(workspaceRoot) {
  return join(resolve(workspaceRoot), EARS_JOB_DIR)
}

function realPath(path) {
  try {
    return realpathSync.native(path)
  } catch {
    return realpathSync(path)
  }
}

function inside(parent, child) {
  const rel = relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.includes(`..${sep}`)
}

/**
 * 任务名 → 目录。名字只是一个文件夹名：不许带分隔符、不许绝对路径、不许 ..
 * 也不许跳出工作区的 .anyaudio/ears。解析后用真实路径再确认一次，junction
 * 或符号链接指向外面同样拒绝。
 */
export function normalizeEarsJobName(value) {
  let name = String(value ?? '').trim()
  if (!name) throw new Error('earsJob 需要 .anyaudio/ears/ 下的任务目录相对路径或旧任务名')
  if (name.length > MAX_JOB_NAME) throw new Error(`earsJob 名称太长（上限 ${MAX_JOB_NAME} 字符）`)
  if (name.endsWith('/score.json')) name = name.slice(0, -'/score.json'.length)
  if (name === '.' || name === '..' || name.split('/').includes('..')) throw new Error('earsJob 不能包含 ..')
  if (name.includes('\\') || isAbsolute(name) || /^[a-zA-Z]:/.test(name) || name.startsWith('/')) {
    throw new Error('earsJob 只能是 .anyaudio/ears/ 内的相对目录路径（用 / 分隔），不能是绝对路径或反斜杠路径')
  }
  if (/[\u0000-\u001f<>:"|?*]/.test(name)) throw new Error('earsJob 含有不能用于文件名的字符')
  const parts = name.split('/').filter(Boolean)
  if (!parts.length || parts.some((part) => part === '.' || part === '..' || /[. ]$/.test(part))) {
    throw new Error('earsJob 含有无效目录段，不能以点或空格结尾')
  }
  return parts.join('/')
}

export function resolveEarsJobDir(workspaceRoot, value) {
  const name = normalizeEarsJobName(value)
  const root = earsJobsRoot(workspaceRoot)
  if (!existsSync(root)) throw new Error(`这个工作区还没有耳朵任务目录：${root}`)
  const dir = resolve(root, name)
  if (!existsSync(dir)) throw new Error(`没有这个耳朵任务：.anyaudio/ears/${name}`)
  if (!statSync(dir).isDirectory()) throw new Error(`.anyaudio/ears/${name} 不是任务目录`)
  const realRoot = realPath(root)
  const realDir = realPath(dir)
  if (!inside(realRoot, realDir)) throw new Error(`耳朵任务目录不在工作区的 .anyaudio/ears 里：${realDir}`)
  const scorePath = join(realDir, 'score.json')
  if (!existsSync(scorePath)) throw new Error(`任务 ${name} 没有 score.json：先跑耳朵的 score 任务`)
  const realScore = realPath(scorePath)
  if (!inside(realRoot, realScore)) throw new Error(`耳朵谱面文件不在工作区的 .anyaudio/ears 里：${realScore}`)
  return { name, dir: realDir, root: realRoot, scorePath: realScore }
}

/** 产物目录在 <工作区>/.anyaudio/ears/ 下时返回相对目录路径（/ 分隔），否则 null。 */
export function earsJobNameOfDir(workspaceRoot, dir) {
  try {
    const root = realPath(earsJobsRoot(workspaceRoot))
    const real = realPath(resolve(dir))
    if (!inside(root, real)) return null
    const rel = relative(root, real).split(sep).join('/')
    normalizeEarsJobName(rel)
    return rel
  } catch {
    return null
  }
}

async function readJson(path, label) {
  let size = 0
  try {
    size = statSync(path).size
  } catch {
    throw new Error(`${label} 读不到：${path}`)
  }
  if (size > MAX_SCORE_BYTES) throw new Error(`${label} 太大（${size} 字节）`)
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    throw new Error(`${label} 读不到：${error.message}`)
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label} 不是有效的 JSON：${error.message}`)
  }
}

function readLyric(raw, label) {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') throw new Error(`${label}的歌词必须是字符串`)
  if (raw.length > MAX_LYRIC_LENGTH) throw new Error(`${label}的歌词超过 ${MAX_LYRIC_LENGTH} 个字符`)
  return raw
}

function readNote(raw, index) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`score.json 的 notes[${index}] 必须是 {start,dur,midi,lyric}`)
  }
  const start = Number(raw.start)
  const dur = Number(raw.dur)
  const midi = Number(raw.midi)
  if (!Number.isFinite(start) || start < 0) throw new Error(`notes[${index}] 的 start 无效`)
  if (!Number.isFinite(dur) || dur <= 0) throw new Error(`notes[${index}] 的 dur 无效`)
  if (!Number.isInteger(midi) || midi < 0 || midi > 127) throw new Error(`notes[${index}] 的 midi 无效`)
  return { index, start, dur, midi, lyric: readLyric(raw.lyric, `notes[${index}]`) }
}

function readPhrase(raw, index) {
  const start = Number(raw?.start)
  const end = Number(raw?.end)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    throw new Error(`分句 ${index + 1} 的起止时间无效`)
  }
  // Review evidence, kept compact: what the phrase was heard to say, which
  // words found no note, and what the score did to fit them.
  const words = Array.isArray(raw?.words) ? raw.words.map(String) : []
  const unmatched = Array.isArray(raw?.unmatched) ? raw.unmatched.map(String) : []
  const repair = Array.isArray(raw?.repair)
    ? raw.repair
      .filter((op) => op && typeof op === 'object')
      .slice(0, 6)
      .map((op) => {
        const row = { how: String(op.how ?? ''), word: String(op.word ?? '') }
        if (Number.isFinite(Number(op.at))) row.at = Number(op.at)
        if (Number.isFinite(Number(op.from))) row.from = Number(op.from)
        return row
      })
    : []
  return {
    index: Number.isInteger(raw?.index) ? raw.index : index + 1,
    start,
    end,
    words,
    unmatched,
    repair,
    leadingEmpty: raw?.no_initial_lyric === true,
  }
}

/**
 * 读取并校验一个耳朵任务的谱面。
 *
 * 分句优先用 score.json 的 review（谱面自己带的、和音符同一份文件），没有再
 * 用 report.json 的 phrases_detail。两样都没有就明确报错——按「一整段」去唱
 * 正是要修掉的问题。
 */
export async function loadEarsScore(workspaceRoot, earsJobValue) {
  const job = resolveEarsJobDir(workspaceRoot, earsJobValue)
  const document = await readJson(job.scorePath, 'score.json')
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error('score.json 不是谱面对象')
  }
  if (document.kind !== undefined && document.kind !== 'anyaudio-roll-score') {
    throw new Error(`score.json 不是耳朵谱面（kind=${document.kind}）`)
  }
  if (!Array.isArray(document.notes) || document.notes.length === 0) {
    throw new Error('score.json 没有音符')
  }
  if (document.notes.length > MAX_NOTES) throw new Error(`score.json 的音符超过 ${MAX_NOTES} 个`)

  const notes = document.notes.map((raw, index) => readNote(raw, index))
  for (let i = 1; i < notes.length; i++) {
    if (notes[i].start < notes[i - 1].start - EPS) {
      throw new Error('score.json 的音符没有按时间排序，不能按索引改词')
    }
  }

  const reportPath = join(job.dir, 'report.json')
  const report = existsSync(reportPath) ? await readJson(reportPath, 'report.json') : null
  const phraseSource = Array.isArray(document.review) && document.review.length
    ? document.review
    : Array.isArray(report?.phrases_detail) && report.phrases_detail.length
      ? report.phrases_detail
      : null
  if (!phraseSource) {
    throw new Error(
      `任务 ${job.name} 没有分句信息（score.json 的 review / report.json 的 phrases_detail）；` +
      '请重跑耳朵的 score 任务，按整段唱会合并句子',
    )
  }
  const phrases = phraseSource.map(readPhrase)

  // 每个音按真实分句归位；分句按时间递增，指针只前进。落在所有分句区间
  // 之外的音（例如句末延音恰好落在下一句起点之前）不丢弃，归到时间最近
  // 的一句并记一笔，便于人核对；这样不会让下一句从一段静音里提前开始。
  const stray = []
  let cursor = 0
  for (const phrase of phrases) phrase.notes = []
  const nearest = (start) => {
    let best = phrases[0]
    let bestDistance = Infinity
    for (const phrase of phrases) {
      const distance = start < phrase.start ? phrase.start - start : start >= phrase.end ? start - phrase.end : 0
      if (distance < bestDistance) {
        bestDistance = distance
        best = phrase
      }
    }
    return best
  }
  for (const note of notes) {
    while (cursor < phrases.length - 1 && note.start >= phrases[cursor].end + EPS) cursor++
    let phrase = phrases[cursor]
    if (note.start < phrase.start - EPS || note.start >= phrase.end + EPS) {
      stray.push({ index: note.index, start: note.start, phrase: phrase.index })
      phrase = nearest(note.start)
      stray[stray.length - 1].phrase = phrase.index
    }
    phrase.notes.push(note)
  }
  for (const phrase of phrases) {
    const indexes = phrase.notes.map((note) => note.index)
    phrase.noteFrom = indexes.length ? Math.min(...indexes) : -1
    phrase.noteTo = indexes.length ? Math.max(...indexes) + 1 : -1
    phrase.contiguous = indexes.length === 0 || phrase.noteTo - phrase.noteFrom === indexes.length
    phrase.text = phrase.notes.map((note) => note.lyric).join('')
    phrase.sung = phrase.notes.some((note) => note.lyric !== '')
  }

  const warnings = []
  for (const item of Array.isArray(report?.missing) ? report.missing.slice(0, 6) : []) {
    warnings.push(`第 ${item.phrase} 句「${item.text}」挂不上音（${item.at}）`)
  }
  for (const flag of Array.isArray(report?.flags) ? report.flags.slice(0, 6) : []) {
    warnings.push(`第 ${flag.phrase} 句：${flag.kind}${flag.detail === undefined ? '' : ` ${flag.detail}`}`)
  }
  const kept = Array.isArray(report?.boundary_kept) ? report.boundary_kept.length : 0
  if (kept) warnings.push(`${kept} 处句界有词跨越，仍按耳朵的原句界，没有搬词`)
  const broken = phrases.filter((phrase) => phrase.contiguous === false)
  if (broken.length) {
    warnings.push(`${broken.length} 个分句的音符下标不连续，改词以各句实际下标为准`)
  }
  if (stray.length) {
    warnings.push(`${stray.length} 个音不在任何分句区间内，已归入最近的分句（第 ${stray[0].phrase} 句起）`)
  }

  const durationSec = Number(Math.max(...notes.map((note) => note.start + note.dur)).toFixed(3))
  return {
    earsJob: job.name,
    dir: job.dir,
    scorePath: job.scorePath,
    reportPath: report ? reportPath : null,
    notes,
    phrases,
    durationSec,
    meta: {
      kind: document.kind ?? null,
      version: document.version ?? null,
      source: typeof document.source === 'string' ? document.source : null,
      language: document.meta?.language ?? report?.language ?? null,
      songDurationSec: Number(document.meta?.song_dur ?? report?.song_dur ?? durationSec),
    },
    warnings,
    strayNotes: stray,
    // The report keeps the facts a review needs; the handoff exposes them in a
    // compact form instead of asking the Agent to read a whole JSON file.
    review: {
      missing: Array.isArray(report?.missing) ? report.missing : [],
      flags: Array.isArray(report?.flags) ? report.flags : [],
      boundaryKept: Array.isArray(report?.boundary_kept) ? report.boundary_kept : [],
    },
  }
}

function readLyricEdit(raw, index, count) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`lyricEdits[${index}] 必须是 {index, lyric}`)
  }
  const at = Number(raw.index)
  if (!Number.isInteger(at) || at < 0 || at >= count) {
    throw new Error(`lyricEdits[${index}].index 必须是音符下标 0..${count - 1}`)
  }
  if (typeof raw.lyric !== 'string') throw new Error(`lyricEdits[${index}].lyric 必须是字符串`)
  const lyric = raw.lyric.trim()
  if (lyric.length > MAX_LYRIC_LENGTH) throw new Error(`lyricEdits[${index}].lyric 超过 ${MAX_LYRIC_LENGTH} 个字符`)
  return { index: at, lyric }
}

/**
 * 按分句组装 anyaudio_sing 的输入，并应用按音符下标的歌词修改。
 *
 * - 每句之间插入真实长度的休止（重叠或相接时用 1 毫秒分句标记），否则引擎
 *   看不到句界；休止只切分、不发声，也不进冻结谱。
 * - 起点、时长、音高、延音（空词）原样保留；空词只在原位置存在，不会被搬到
 *   别的句子。
 * - 整句没有任何词的段落（间奏 / 无人声）默认不送唱，列入 skipped。
 */
export function assembleSingingNotes(loaded, options = {}) {
  const edits = Array.isArray(options.edits) ? options.edits : []
  const notes = loaded.notes.map((note) => ({ ...note }))
  const applied = []
  const seen = new Set()
  for (let i = 0; i < edits.length; i++) {
    const edit = readLyricEdit(edits[i], i, notes.length)
    // Each note may be rewritten once: two edits on one note would make the
    // result depend on array order rather than on the score.
    if (seen.has(edit.index)) {
      throw new Error(`lyricEdits[${i}].index ${edit.index} 重复：每个音符只能改一次`)
    }
    seen.add(edit.index)
    const before = notes[edit.index].lyric
    notes[edit.index].lyric = edit.lyric
    if (before !== edit.lyric) applied.push({ index: edit.index, before, after: edit.lyric })
  }

  const sungPhrases = []
  const skipped = []
  for (const phrase of loaded.phrases) {
    const phraseNotes = phrase.notes.map((note) => notes[note.index])
    if (!phraseNotes.length) {
      skipped.push({ index: phrase.index, start: phrase.start, end: phrase.end, notes: 0, reason: '分句内没有音' })
      continue
    }
    const sung = phraseNotes.some((note) => note.lyric !== '')
    if (!sung) {
      skipped.push({
        index: phrase.index,
        start: phrase.start,
        end: phrase.end,
        notes: phraseNotes.length,
        reason: phrase.words.length ? '歌词为空' : '间奏（没有词）',
      })
      continue
    }
    // A lyric edit changes what this phrase actually sings, so the text read at
    // load time would otherwise still quote the pre-edit words back to the caller.
    sungPhrases.push({
      ...phrase,
      notes: phraseNotes,
      text: phraseNotes.map((note) => note.lyric).join(''),
    })
  }
  if (sungPhrases.length === 0) throw new Error('这个任务没有可唱的词，不能交给唱歌')

  const emitted = []
  const warnings = [...loaded.warnings]
  let previousEnd = null
  for (const phrase of sungPhrases) {
    if (previousEnd !== null) {
      const gap = phrase.start - previousEnd
      if (gap > 1e-3) emitted.push([round4(previousEnd), round4(gap), null, ''])
      else emitted.push([round4(Math.max(0, phrase.start - SPLIT_MARKER_SEC)), SPLIT_MARKER_SEC, null, ''])
    }
    for (const note of phrase.notes) emitted.push([note.start, note.dur, note.midi, note.lyric])
    previousEnd = Math.max(phrase.end, ...phrase.notes.map((note) => note.start + note.dur))
  }

  for (const phrase of sungPhrases) {
    if (phrase.notes[0]?.lyric === '') {
      warnings.push(`第 ${phrase.index} 句句首没有词（上一句的延音），该音按静音处理，没有搬词`)
    }
  }
  for (const phrase of skipped) {
    warnings.push(`第 ${phrase.index} 句（${phrase.start}–${phrase.end} 秒）没有词，按间奏跳过`)
  }

  const totalSungNotes = sungPhrases.reduce((sum, phrase) => sum + phrase.notes.length, 0)
  return {
    notes: emitted,
    phrases: sungPhrases.map((phrase) => ({
      index: phrase.index,
      start: phrase.start,
      end: phrase.end,
      notes: phrase.notes.length,
      from: phrase.noteFrom,
      to: phrase.noteTo - 1,
      text: phrase.text,
    })),
    skipped,
    applied,
    warnings,
    stats: {
      notes: loaded.notes.length,
      sungNotes: totalSungNotes,
      sungPhrases: sungPhrases.length,
      skippedPhrases: skipped.length,
      rests: emitted.filter((note) => note[2] === null).length,
    },
  }
}

/** 回包用的紧凑摘要：每句一行，不含整份音符表；附可复核的缺词与疑点。 */
export function summarizeEarsScore(loaded) {
  const review = loaded.review ?? {}
  const missing = Array.isArray(review.missing) ? review.missing.slice(0, 25) : []
  const flags = Array.isArray(review.flags) ? review.flags.slice(0, 25) : []
  const boundaryKept = Array.isArray(review.boundaryKept) ? review.boundaryKept.slice(0, 6) : []
  const detail = loaded.phrases.map((phrase) => {
    const row = {
      index: phrase.index,
      start: phrase.start,
      end: phrase.end,
      notes: phrase.notes.length,
      from: phrase.noteFrom,
      to: phrase.notes.length ? phrase.noteTo - 1 : -1,
      text: phrase.text,
    }
    // Only facts that are present: an empty list is not evidence, and the
    // handoff has to stay small enough to hand over whole songs.
    if (phrase.words?.length) row.words = phrase.words.length
    if (phrase.unmatched?.length) row.unmatched = phrase.unmatched
    if (phrase.repair?.length) row.repair = phrase.repair
    if (phrase.leadingEmpty) row.leadingEmpty = true
    return row
  })
  return {
    earsJob: loaded.earsJob,
    scoreFile: loaded.scorePath,
    notes: loaded.notes.length,
    phrases: loaded.phrases.length,
    sungPhrases: loaded.phrases.filter((phrase) => phrase.sung).length,
    durationSec: loaded.durationSec,
    language: loaded.meta.language,
    emptyPhrases: loaded.phrases
      .filter((phrase) => !phrase.sung)
      .map((phrase) => ({ index: phrase.index, start: phrase.start, end: phrase.end })),
    leadingEmpty: loaded.phrases
      .filter((phrase) => phrase.notes[0]?.lyric === '')
      .map((phrase) => phrase.index),
    phrases_detail: detail,
    ...(missing.length ? { missing } : {}),
    ...(flags.length ? { flags } : {}),
    ...(boundaryKept.length ? { boundaryKept } : {}),
    warnings: loaded.warnings,
  }
}

function round4(value) {
  return Math.round(Number(value) * 1e4) / 1e4
}

export const __earsScoreRefTest = {
  readNote, readPhrase, readLyricEdit, inside, round4, SPLIT_MARKER_SEC, EPS,
}
