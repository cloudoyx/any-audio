/**
 * 轨内卷帘窗的数据模型（方案 §4）。
 *
 * 纯函数：编辑只返回新对象，入参不动。时间一律用素材秒数；工程时间只在
 * `scoreToProject` / `projectToScore` 映射时出现。音符标识沿用素材谱里的
 * `n1…`，所以草稿、试听、应用和撤销认的是同一批音。
 *
 * 单声部：移动和改长短会把音限制在左右邻音之间，宁可拖不过去，也不生成
 * 一个唱不出来的重叠谱。拆分出来的后半段歌词为空，表示延音（一个字跨多音）；
 * 合并取第一个非空歌词。
 */

/**
 * The shortest note the editor accepts.
 *
 * It has to match the score format's own minimum (`src/project/score.js`), not
 * be stricter: a saved score that the host accepts must open here. The reviewed
 * full-song takes contain 0.02–0.04 s grace notes, and the old 0.05 floor made
 * 改谱 fail with 「音符不能短于 0.05 秒」 on a perfectly valid take.
 */
export const MIN_NOTE_SEC = 0.02
export const MAX_LYRIC_LENGTH = 64
export const DEFAULT_NOTE_SEC = 0.5

const NOTE_ID = /^n[1-9][0-9]*$/
const EPS = 1e-6

function fail(message) {
  throw new Error(message)
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value))
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6
}

function cloneNote(note) {
  return { id: note.id, start: round6(note.start), dur: round6(note.dur), midi: note.midi, lyric: note.lyric ?? '' }
}

function sortNotes(notes) {
  return notes
    .map((note, index) => ({ note, index }))
    .sort((a, b) => a.note.start - b.note.start || a.index - b.index)
    .map((entry) => entry.note)
}

function assertNote(note, label = '音符') {
  if (!note || typeof note !== 'object') fail(`${label}无效`)
  if (!isFiniteNumber(note.start) || note.start < 0) fail(`${label}的起始无效`)
  if (!isFiniteNumber(note.dur) || note.dur < MIN_NOTE_SEC - EPS) fail(`${label}不能短于 ${MIN_NOTE_SEC} 秒`)
  if (!Number.isInteger(note.midi) || note.midi < 0 || note.midi > 127) fail(`${label}的音高无效`)
  if (typeof note.lyric !== 'string') fail(`${label}的歌词无效`)
  if (note.lyric.length > MAX_LYRIC_LENGTH) fail(`${label}的歌词超过 ${MAX_LYRIC_LENGTH} 个字符`)
  return note
}

function endOf(note) {
  return note.start + note.dur
}

/** 从服务端返回的谱建立可编辑状态；`item` 是片段在工程里的位置。 */
export function createEditor(score, { trackId = null, itemId = null, item = null } = {}) {
  if (!score || typeof score !== 'object') fail('缺少演唱谱')
  if (!Array.isArray(score.notes) || score.notes.length === 0) fail('这段演唱还没有可编辑的音符')
  const durationSec = Number(score.durationSec)
  if (!isFiniteNumber(durationSec) || durationSec <= 0) fail('谱的时长无效')
  const notes = sortNotes(score.notes.map((note) => {
    assertNote(note)
    return cloneNote(note)
  }))
  let seq = 1
  for (const note of notes) {
    if (!NOTE_ID.test(String(note.id))) fail(`音符标识「${note.id}」无效`)
    seq = Math.max(seq, Number(note.id.slice(1)) + 1)
  }
  return {
    materialId: score.materialId ?? null,
    trackId,
    itemId,
    item: item
      ? {
        startSec: Math.max(0, Number(item.startSec) || 0),
        inSec: Math.max(0, Number(item.inSec) || 0),
        outSec: Math.max(0, Number(item.outSec) || durationSec),
      }
      : { startSec: 0, inSec: 0, outSec: durationSec },
    durationSec,
    notes,
    baseNotes: notes.map(cloneNote),
    basePhrases: Array.isArray(score.phrases) ? score.phrases.map((phrase) => ({ ...phrase })) : [],
    phrases: Array.isArray(score.phrases) ? score.phrases.map((phrase) => ({ ...phrase })) : [],
    seq,
    voicebank: score.voicebank ?? null,
    device: score.device ?? null,
    estimated: score.estimated === true,
    source: score.source ?? null,
  }
}

/** 换回一个已保存的草稿（同一片段、同一素材）。 */
export function restoreDraft(editor, draft) {
  if (!draft || !Array.isArray(draft.notes)) fail('草稿里没有音符')
  if (editor.materialId && draft.materialId && editor.materialId !== draft.materialId) {
    fail('草稿属于另一段素材，不能套用')
  }
  const notes = sortNotes(draft.notes.map((note) => {
    assertNote(note)
    return cloneNote(note)
  }))
  let seq = editor.seq
  for (const note of notes) {
    if (!NOTE_ID.test(String(note.id))) fail(`草稿里的音符标识「${note.id}」无效`)
    seq = Math.max(seq, Number(note.id.slice(1)) + 1)
  }
  return { ...editor, notes, seq }
}

export function noteById(editor, id) {
  return editor.notes.find((note) => note.id === id) ?? null
}

/** 左右邻音：按时间排序后紧挨着的那两个。 */
export function neighbours(editor, id) {
  const sorted = sortNotes(editor.notes)
  const index = sorted.findIndex((note) => note.id === id)
  if (index < 0) return { prev: null, next: null, index }
  return { prev: sorted[index - 1] ?? null, next: sorted[index + 1] ?? null, index }
}

function findGap(editor, startSec, durSec, ignoreId = null) {
  const others = sortNotes(editor.notes.filter((note) => note.id !== ignoreId))
  let prev = null
  let next = null
  for (const note of others) {
    if (endOf(note) <= startSec + EPS) prev = note
    else if (note.start >= startSec - EPS) { next = note; break }
    else return null
  }
  const low = prev ? endOf(prev) : 0
  const high = next ? next.start : editor.durationSec
  let start = clamp(startSec, low, Math.max(low, high - MIN_NOTE_SEC))
  let dur = Math.max(MIN_NOTE_SEC, Math.min(durSec, high - start))
  if (high - low < MIN_NOTE_SEC) return null
  return { start: round6(start), dur: round6(Math.min(dur, editor.durationSec - start)) }
}

export function addNote(editor, { start, dur = DEFAULT_NOTE_SEC, midi = 60, lyric = '啦' } = {}) {
  if (!isFiniteNumber(start)) fail('新增音符需要起始时间')
  const gap = findGap(editor, Math.max(0, start), Math.max(MIN_NOTE_SEC, Number(dur) || DEFAULT_NOTE_SEC))
  if (!gap) fail('这里没有放得下音符的空隙')
  const note = {
    id: `n${editor.seq}`,
    start: gap.start,
    dur: gap.dur,
    midi: clamp(Math.round(Number(midi) || 60), 0, 127),
    lyric: String(lyric ?? ''),
  }
  assertNote(note, '新增的音符')
  const notes = sortNotes([...editor.notes, note])
  return { ...editor, notes, seq: editor.seq + 1 }
}

/** 拖动音符：音高随意，时间被左右邻音夹住。 */
export function moveNote(editor, id, { start, midi }) {
  const note = noteById(editor, id)
  if (!note) fail(`找不到音符「${id}」`)
  const { prev, next } = neighbours(editor, id)
  const low = prev ? endOf(prev) : 0
  const high = next ? next.start : editor.durationSec
  if (high - low < note.dur - EPS) return editor
  const wanted = isFiniteNumber(start) ? start : note.start
  const startSec = clamp(wanted, low, Math.max(low, high - note.dur))
  const nextMidi = isFiniteNumber(midi) ? clamp(Math.round(midi), 0, 127) : note.midi
  if (Math.abs(startSec - note.start) <= EPS && nextMidi === note.midi) return editor
  return {
    ...editor,
    notes: sortNotes(editor.notes.map((entry) =>
      entry.id === id ? { ...entry, start: round6(startSec), midi: nextMidi } : entry)),
  }
}

/** 把一组选中的音整体平移：时间同加一个偏移，音高同移若干半音。 */
export function moveNotes(editor, ids, { deltaSec = 0, deltaMidi = 0 } = {}) {
  const wanted = new Set(ids)
  const moving = editor.notes.filter((note) => wanted.has(note.id))
  if (!moving.length) return editor
  if (!isFiniteNumber(deltaSec) || !isFiniteNumber(deltaMidi)) fail('移动需要有效的偏移量')
  const from = Math.min(...moving.map((note) => note.start))
  const to = Math.max(...moving.map(endOf))
  const low = Math.min(...moving.map((note) => note.midi))
  const high = Math.max(...moving.map((note) => note.midi))
  // 未选中的邻音是固定边界：整组平移不能压到它们身上，也不能越过它们。
  let minDx = -from
  let maxDx = Math.max(0, editor.durationSec - to)
  for (const note of moving) {
    for (const other of editor.notes) {
      if (wanted.has(other.id)) continue
      // 逐对求可平移范围：组内跨越未选中的音也不能被压住或越过。
      if (endOf(note) <= other.start + EPS) maxDx = Math.min(maxDx, Math.max(0, other.start - endOf(note)))
      else if (note.start >= endOf(other) - EPS) minDx = Math.max(minDx, Math.min(0, endOf(other) - note.start))
    }
  }
  const dx = clamp(round6(deltaSec), minDx, maxDx)
  const semis = clamp(Math.round(deltaMidi), -low, 127 - high)
  if (Math.abs(dx) <= EPS && semis === 0) return editor
  return {
    ...editor,
    notes: sortNotes(editor.notes.map((entry) => (wanted.has(entry.id)
      ? { ...entry, start: round6(entry.start + dx), midi: entry.midi + semis }
      : entry))),
  }
}

export function deleteNotes(editor, ids) {
  const wanted = new Set(ids)
  if (!editor.notes.some((note) => wanted.has(note.id))) return editor
  return { ...editor, notes: editor.notes.filter((note) => !wanted.has(note.id)) }
}

/** 拖动两端：改起点会改时长，终点被下一音截住。 */
export function resizeNote(editor, id, { edge, toSec }) {
  const note = noteById(editor, id)
  if (!note) fail(`找不到音符「${id}」`)
  if (!isFiniteNumber(toSec)) fail('缩放需要目标时间')
  const { prev, next } = neighbours(editor, id)
  if (edge === 'start') {
    const low = prev ? endOf(prev) : 0
    const high = endOf(note) - MIN_NOTE_SEC
    const start = clamp(toSec, low, Math.max(low, high))
    const dur = endOf(note) - start
    if (Math.abs(start - note.start) <= EPS) return editor
    return {
      ...editor,
      notes: sortNotes(editor.notes.map((entry) =>
        entry.id === id ? { ...entry, start: round6(start), dur: round6(dur) } : entry)),
    }
  }
  const low = note.start + MIN_NOTE_SEC
  const high = next ? next.start : editor.durationSec
  const end = clamp(toSec, low, Math.max(low, high))
  const dur = end - note.start
  if (Math.abs(dur - note.dur) <= EPS) return editor
  return {
    ...editor,
    notes: sortNotes(editor.notes.map((entry) => (entry.id === id ? { ...entry, dur: round6(dur) } : entry))),
  }
}

export function updateNote(editor, id, patch = {}) {
  const note = noteById(editor, id)
  if (!note) fail(`找不到音符「${id}」`)
  let next = editor
  if (patch.lyric !== undefined) {
    const lyric = String(patch.lyric ?? '')
    if (lyric.length > MAX_LYRIC_LENGTH) fail(`歌词超过 ${MAX_LYRIC_LENGTH} 个字符`)
    if (lyric !== note.lyric) {
      next = { ...next, notes: next.notes.map((entry) => (entry.id === id ? { ...entry, lyric } : entry)) }
    }
  }
  if (patch.midi !== undefined || patch.start !== undefined) {
    const current = noteById(next, id)
    next = moveNote(next, id, {
      start: patch.start ?? current.start,
      midi: patch.midi ?? current.midi,
    })
  }
  if (patch.dur !== undefined) next = resizeNote(next, id, { edge: 'end', toSec: noteById(next, id).start + patch.dur })
  return next
}

export function deleteNote(editor, id) {
  if (!noteById(editor, id)) fail(`找不到音符「${id}」`)
  return { ...editor, notes: editor.notes.filter((note) => note.id !== id) }
}

export function splitNote(editor, id, time) {
  const note = noteById(editor, id)
  if (!note) fail(`找不到音符「${id}」`)
  if (!isFiniteNumber(time)) fail('拆分需要位置')
  const end = endOf(note)
  if (time - note.start < MIN_NOTE_SEC - EPS || end - time < MIN_NOTE_SEC - EPS) {
    fail(`拆分位置两侧都要至少保留 ${MIN_NOTE_SEC} 秒`)
  }
  const left = { ...note, dur: round6(time - note.start) }
  // 后半段歌词为空：一个字拖过多个音，工具把空歌词当作延续上一个字。
  const right = { id: `n${editor.seq}`, start: round6(time), dur: round6(end - time), midi: note.midi, lyric: '' }
  const notes = sortNotes(editor.notes.map((entry) => (entry.id === id ? left : entry)).concat(right))
  return { ...editor, notes, seq: editor.seq + 1 }
}

/** 选中音和它的下一个音能不能并成一个。 */
export function canMerge(editor, id) {
  const { next } = neighbours(editor, id)
  return Boolean(next)
}

export function mergeWithNext(editor, id) {
  const note = noteById(editor, id)
  if (!note) fail(`找不到音符「${id}」`)
  const { next } = neighbours(editor, id)
  if (!next) fail('后面没有可以合并的音')
  const merged = {
    id: note.id,
    start: note.start,
    dur: round6(endOf(next) - note.start),
    midi: note.midi,
    lyric: note.lyric || next.lyric,
  }
  assertNote(merged, '合并后的音符')
  const notes = sortNotes(editor.notes.filter((entry) => entry.id !== next.id).map((entry) => (entry.id === id ? merged : entry)))
  return { ...editor, notes }
}

/** 延音：拉到下一个音，没有下一个就延长半秒。 */
export function legatoNote(editor, id) {
  const note = noteById(editor, id)
  if (!note) fail(`找不到音符「${id}」`)
  const { next } = neighbours(editor, id)
  const end = next ? next.start : Math.min(editor.durationSec, endOf(note) + 0.5)
  const dur = Math.max(MIN_NOTE_SEC, end - note.start)
  if (Math.abs(dur - note.dur) <= EPS) return editor
  return {
    ...editor,
    notes: sortNotes(editor.notes.map((entry) => (entry.id === id ? { ...entry, dur: round6(dur) } : entry))),
  }
}

export function sameNotes(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  return a.every((note, index) =>
    note.id === b[index].id &&
    Math.abs(note.start - b[index].start) <= EPS &&
    Math.abs(note.dur - b[index].dur) <= EPS &&
    note.midi === b[index].midi &&
    note.lyric === b[index].lyric)
}

export function isDirty(editor) {
  return !sameNotes(editor.notes, editor.baseNotes)
}

/** 改动摘要：新增、修改、删除，用于状态行和「只改这一句」的提示。 */
export function changedDiff(editor) {
  const baseById = new Map(editor.baseNotes.map((note) => [note.id, note]))
  const nextById = new Map(editor.notes.map((note) => [note.id, note]))
  const added = []
  const changed = []
  for (const note of editor.notes) {
    const before = baseById.get(note.id)
    if (!before) { added.push(note); continue }
    const fields = []
    if (Math.abs(before.start - note.start) > EPS) fields.push('start')
    if (Math.abs(before.dur - note.dur) > EPS) fields.push('dur')
    if (before.midi !== note.midi) fields.push('midi')
    if (before.lyric !== note.lyric) fields.push('lyric')
    if (fields.length) changed.push({ note, before, fields })
    baseById.delete(note.id)
  }
  const deleted = [...baseById.values()]
  return { added, changed, deleted, count: added.length + changed.length + deleted.length }
}

/** 改动涉及的时间范围（素材秒）；没有改动返回 null。 */
export function changedSpan(editor) {
  const { added, changed, deleted } = changedDiff(editor)
  let from = Infinity
  let to = -Infinity
  for (const note of added) { from = Math.min(from, note.start); to = Math.max(to, endOf(note)) }
  for (const item of changed) {
    from = Math.min(from, item.before.start, item.note.start)
    to = Math.max(to, endOf(item.before), endOf(item.note))
  }
  for (const note of deleted) { from = Math.min(from, note.start); to = Math.max(to, endOf(note)) }
  if (!(to > from)) return null
  return { start: round6(from), end: round6(to) }
}

/** 送进重唱接口的四字段谱（数组编号在服务端重新校验）。 */
export function toSingNotes(editor) {
  return sortNotes(editor.notes).map((note) => [note.start, note.dur, note.midi, note.lyric])
}

export function scoreForDraft(editor) {
  return {
    materialId: editor.materialId,
    durationSec: editor.durationSec,
    voicebank: editor.voicebank,
    device: editor.device,
    notes: editor.notes.map(cloneNote),
    phrases: editor.phrases,
  }
}

/** 素材秒 → 工程秒，按片段的入点映射（方案 §4：剪辑后按素材入点换算）。 */
export function scoreToProject(editor, sec) {
  return editor.item.startSec + Number(sec) - editor.item.inSec
}

export function projectToScore(editor, sec) {
  return Number(sec) - editor.item.startSec + editor.item.inSec
}

/** 片段在素材时间轴上覆盖的范围。 */
export function clipWindow(editor) {
  return { from: editor.item.inSec, to: Math.min(editor.item.outSec, editor.durationSec) }
}

/** 可见音高范围：至少 minRows 个半音，并给上下留空。 */
export function pitchRange(editor, { minRows = 15, padding = 2 } = {}) {
  let low = 127
  let high = 0
  for (const note of editor.notes) {
    low = Math.min(low, note.midi)
    high = Math.max(high, note.midi)
  }
  if (!editor.notes.length) { low = 57; high = 72 }
  low -= padding
  high += padding
  const rows = Math.max(minRows, 1)
  if (high - low + 1 < rows) {
    const extra = rows - (high - low + 1)
    low -= Math.floor(extra / 2)
    high += Math.ceil(extra / 2)
  }
  low = Math.max(0, low)
  high = Math.min(127, high)
  if (high - low + 1 < rows) {
    if (low === 0) high = Math.min(127, rows - 1)
    if (high === 127) low = Math.max(0, 128 - rows)
  }
  return { low, high }
}

/**
 * 显示用分句：停顿超过 gapSec 就换一句。只画分隔线和底色，不改谱。
 */
export function displayPhrases(editor, { gapSec = 0.35 } = {}) {
  const phrases = []
  let current = null
  for (const note of sortNotes(editor.notes)) {
    if (current && note.start <= current.end + gapSec + EPS) {
      current.end = Math.max(current.end, endOf(note))
      continue
    }
    current = { start: note.start, end: endOf(note) }
    phrases.push(current)
  }
  return phrases
}

/** 自动保存草稿前要比较的内容；显示为「未应用修改」。 */
export function draftKey(editor) {
  return JSON.stringify({
    materialId: editor.materialId,
    notes: sortNotes(editor.notes).map(cloneNote),
    voicebank: editor.voicebank,
    device: editor.device,
  })
}

/**
 * 「添加到对话」要携带的东西：轨道、片段、工程时间范围、所选音和歌词。
 * 只组装数据，不发送；调用方把它交给宿主的输入框草稿。
 */
export function rollMentionPayload(editor, noteId = null, { trackName = '' } = {}) {
  if (!editor) return null
  const note = noteId ? editor.notes.find((entry) => entry.id === noteId) ?? null : null
  const fromSec = note ? note.start : 0
  const toSec = note ? note.start + note.dur : editor.durationSec
  return {
    trackId: editor.trackId,
    trackName,
    itemId: editor.itemId,
    materialId: editor.materialId,
    fromSec: scoreToProject(editor, fromSec),
    toSec: scoreToProject(editor, toSec),
    lyrics: editor.notes.map((entry) => entry.lyric).join(''),
    notes: editor.notes.map((entry) => ({
      id: entry.id, start: entry.start, dur: entry.dur, midi: entry.midi, lyric: entry.lyric,
    })),
    selected: note ? { ...note } : null,
  }
}
