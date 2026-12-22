// Reading a music analysis back: the short answer the tool returns, and the
// answer to "what is the chord under this line".
//
// The analysis itself is python (engine/ears_music.py) because it needs the beat
// model and scipy. Everything a follow-up question needs is already in
// music.json, so a question about a time range is answered here without a second
// run: the same file, the same numbers, no re-analysis.
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const MUSIC_SCHEMA = 'anyaudio-music-v1'

const DEFAULT_QUERY_BARS = 12
const DEFAULT_QUERY_RUNS = 8
const BASS_LOW_CONFIDENCE = 0.62

export async function readMusicDetail(dir) {
  if (!dir) return null
  const path = join(dir, 'music.json')
  if (!existsSync(path)) return null
  try {
    const detail = JSON.parse(await readFile(path, 'utf8'))
    if (detail?.schema !== MUSIC_SCHEMA) return null
    return { ...detail, file: path }
  } catch {
    return null
  }
}

export function musicSummary(detail) {
  if (!detail) return null
  const bars = detail.bars ?? []
  const beats = detail.beats ?? []
  const chords = (detail.chords ?? []).filter((row) => row.sym !== 'N')
  const degraded = detail.run?.mode === 'harmony-only'
  const windows = detail.lowConfidence?.chordWindows ?? []
  const silentWindows = detail.lowConfidence?.silenceWindows ?? []
  const macroBeatBpm = detail.meter?.beatsPerBar === 6 && detail.tempo?.bpm
    ? round((detail.tempo.bpm / 3) * 10) / 10
    : null
  return {
    bpm: detail.tempo?.bpm ?? null,
    tempoKnown: detail.tempo?.bpm !== null && detail.tempo?.bpm !== undefined,
    harmonyDegraded: degraded,
    beatModelAvailable: degraded ? false : detail.run?.beatModelAvailable ?? null,
    analysisUnit: degraded ? 'fixed-window' : 'beat',
    windowSec: degraded ? detail.run?.windowSec ?? 2 : null,
    windows: degraded ? (detail.windows?.length ?? detail.lowConfidence?.chordWindows?.length ?? chords.length) : null,
    chordWindows: degraded ? chords.length : null,
    macroBeatBpm,
    beats: degraded ? null : beats.length,
    beatsAdded: degraded ? null : detail.tempo?.filled ?? 0,
    beatsUncertain: degraded ? null : (detail.tempo?.uncertainRuns ?? []).length,
    beatsPerBar: degraded ? null : detail.meter?.beatsPerBar ?? null,
    meterIdentified: degraded ? null : Boolean(detail.meter?.identified),
    meterName: degraded ? null : detail.meter?.meterName ?? null,
    meterConfidence: degraded ? null : detail.rhythm?.meterConfidence ?? detail.meter?.confidence ?? 'insufficient',
    meterCandidates: degraded ? null : (detail.rhythm?.meterCandidates ?? []).map((row) => ({
      beatsPerBar: row.beatsPerBar, name: row.name, label: row.label, note: row.note ?? null,
    })),
    tempoAmbiguous: degraded ? null : Boolean(detail.tempo?.ambiguous),
    alternativeBpm: degraded ? null : detail.tempo?.alternativeBpm ?? null,
    macroBeatCandidateBpm: degraded ? null : detail.tempo?.macroBeatBpm ?? null,
    rhythmNote: degraded ? null : detail.tempo?.rhythmNote ?? '',
    subdivision: degraded ? null : detail.rhythm?.subdivision ?? null,
    halfBar: degraded ? null : Boolean(detail.meter?.halfBar),
    key: detail.key?.name ?? null,
    keyTop3: (detail.key?.top3 ?? []).map((row) => row.key),
    bars: degraded ? null : bars.length,
    chordChanges: chords.length,
    lowConfidenceBeats: degraded ? null : (detail.lowConfidence?.chordBeats ?? []).length,
    silenceBeats: degraded ? null : (detail.lowConfidence?.silenceBeats ?? []).length,
    lowConfidenceWindows: degraded ? windows.length : null,
    silenceWindows: degraded ? silentWindows.length : null,
    missingComponent: degraded ? detail.run?.missingComponent ?? 'music' : null,
    sourceKind: detail.source?.kind ?? null,
    sourceFile: detail.source?.file ?? null,
    durationSec: detail.source?.durationSec ?? null,
    tailNoBeatSec: degraded ? null : detail.tail?.noBeatAfterLastBeatSec ?? null,
  sections: (detail.arrangement?.sections ?? []).slice(0, 12).map((row) => ({
    index: row.index, startSec: row.startSec, endSec: row.endSec,
    levelDb: row.levelDb, cue: row.cue,
  })),
  arrangementNote: detail.arrangement?.note ?? null,
    firstBars: bars.slice(0, 8).map((bar) => ({
      index: bar.index,
      startSec: bar.startSec,
      endSec: bar.endSec,
      chord: bar.chord,
      candidates: (bar.candidates ?? []).map((row) => row.sym),
      ...(bar.pickup ? { pickup: true } : {}),
    })),
    notes: degraded ? (detail.notes ?? [detail.tempo?.note]).filter(Boolean) : [detail.tempo?.note, detail.meter?.note].filter(Boolean),
  }
}

function spans(detail) {
  const chords = detail.chords ?? []
  const end = detail.source?.durationSec ?? 0
  return chords.map((row, index) => ({
    from: row.t,
    to: index + 1 < chords.length ? chords[index + 1].t : end,
    row,
  }))
}

function overlap(from, to, startSec, endSec) {
  return Math.max(0, Math.min(to, endSec) - Math.max(from, startSec))
}

function barAt(detail, time) {
  return (detail.bars ?? []).find((bar) => time >= bar.startSec && time < bar.endSec) ?? null
}

function keyAt(detail, time) {
  const rows = detail.localKeys ?? []
  let picked = null
  for (const row of rows) if (row.t <= time + 1e-6) picked = row
  return picked
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function beatRowsForBar(detail, bar) {
  const rows = []
  for (const [ordinal, row] of (detail.beats ?? []).entries()) {
    const t = finiteNumber(row?.t)
    if (t === null) continue
    let belongs
    if (row.bar !== null && row.bar !== undefined) {
      belongs = row.bar === bar.index
    } else if (finiteNumber(bar.fromBeat) !== null && finiteNumber(bar.toBeat) !== null) {
      const beat = finiteNumber(row.beat) ?? ordinal
      belongs = beat >= bar.fromBeat && beat < bar.toBeat
    } else {
      belongs = t >= bar.startSec - 1e-6 && t < bar.endSec - 1e-6
    }
    if (belongs) rows.push({ row, ordinal })
  }
  return rows.sort((left, right) => left.row.t - right.row.t)
}

function chordRunState(row, ordinal, threshold, lowIds) {
  const sym = typeof row.sym === 'string' && row.sym ? row.sym : 'N'
  const beat = finiteNumber(row.beat) ?? ordinal
  const margin = finiteNumber(row.margin)
  return {
    key: sym,
    value: sym,
    low: sym !== 'N' && (lowIds.has(beat) || (margin !== null && margin < threshold)),
  }
}

function bassRunState(row) {
  const named = Object.prototype.hasOwnProperty.call(row, 'bass')
    && typeof row.bass === 'string' && row.bass.trim() ? row.bass : null
  if (!named) return { key: null, value: null, low: false }
  const marked = typeof row.lowCertainty === 'boolean' ? row.lowCertainty : null
  const confidence = finiteNumber(row.bassConfidence)
  return {
    key: named,
    value: named,
    low: marked ?? (confidence !== null && confidence < BASS_LOW_CONFIDENCE),
  }
}

// One run per actual change, with the clipped start/end and whether any beat in
// the queried part was thin. This is additive: query.chords/query.bass stay raw.
function timedRuns(rows, bar, from, to, valueKey, stateOf) {
  const runs = []
  const barEnd = finiteNumber(bar.endSec)
  for (const [position, item] of rows.entries()) {
    const t = item.row.t
    const state = stateOf(item.row, item.ordinal)
    let run = runs[runs.length - 1]
    if (!run || run.key !== state.key) {
      run = { key: state.key, value: state.value, start: t, end: t, beatCount: 0, lowConfidenceBeats: 0 }
      runs.push(run)
    }
    const nextT = position + 1 < rows.length ? rows[position + 1].row.t : barEnd
    run.end = nextT !== null && barEnd !== null ? Math.min(nextT, barEnd) : (nextT ?? barEnd ?? t)
    if (Math.min(run.end, to) - Math.max(t, from) > 1e-6) {
      run.beatCount++
      if (state.low) run.lowConfidenceBeats++
    }
  }
  return runs
    .filter((run) => run.beatCount > 0 && Math.min(run.end, to) - Math.max(run.start, from) > 1e-6)
    .map((run) => ({
      [valueKey]: run.value,
      t: round(run.start),
      fromSec: round(Math.max(run.start, from)),
      toSec: round(Math.min(run.end, to)),
      lowConfidence: run.lowConfidenceBeats > 0,
      lowConfidenceBeats: run.lowConfidenceBeats,
      beatCount: run.beatCount,
    }))
}

function barTimeline(detail, bar, from, to, threshold, lowIds) {
  const rows = beatRowsForBar(detail, bar)
  return {
    chordChanges: timedRuns(rows, bar, from, to, 'sym', (row, ordinal) => chordRunState(row, ordinal, threshold, lowIds)),
    measuredBass: timedRuns(rows, bar, from, to, 'name', (row) => bassRunState(row)),
  }
}

/** The answer to "this stretch of words sits over what". */
export function queryMusic(detail, range) {
  if (!detail) return null
  const duration = Number(detail.source?.durationSec ?? 0)
  const startSec = Number(range?.startSec)
  const endSec = Number(range?.endSec)
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) {
    throw new Error('music 区间查询需要 range 的 startSec 与 endSec（文件秒，0 = 文件开头）。')
  }
  if (endSec <= startSec) {
    throw new Error('music 区间查询需要 endSec 大于 startSec。')
  }
  const from = Math.max(0, Math.min(startSec, duration))
  const to = Math.max(0, Math.min(endSec, duration))
  if (to <= from) {
    throw new Error(`range 超出音频范围：这段音频长 ${duration.toFixed(2)} 秒。`)
  }
  const degraded = detail.run?.mode === 'harmony-only'
  const threshold = detail.lowConfidence?.thresholdMargin ?? 0.11
  const lowIds = new Set((detail.lowConfidence?.chordBeats ?? []).map(Number).filter(Number.isFinite))
  const chunks = []
  for (const span of spans(detail)) {
    const amount = overlap(span.from, span.to, from, to)
    if (amount <= 1e-6) continue
    const bar = barAt(detail, Math.max(span.from, from))
    chunks.push({
      sym: span.row.sym,
      fromSec: round(Math.max(span.from, from)),
      toSec: round(Math.min(span.to, to)),
      overlapSec: round(amount),
      confidence: span.row.confidence ?? null,
      margin: span.row.margin ?? null,
      bar: bar ? bar.index : null,
      candidates: (span.row.candidates ?? []).map((row) => row.sym),
    })
  }
  const bars = []
  const edgeBars = []
  // A bar that the range only touches for a few tens of milliseconds is not the
  // bar this stretch is in; it is kept, with its exact time, but out of the count.
  const edgeLimit = Math.min(0.35, Math.max(0.08, (to - from) * 0.1))
  for (const bar of detail.bars ?? []) {
    const amount = overlap(bar.startSec, bar.endSec, from, to)
    if (amount <= 1e-6) continue
    const row = {
      index: bar.index,
      startSec: bar.startSec,
      endSec: bar.endSec,
      chord: bar.chord,
      candidates: (bar.candidates ?? []).map((item) => item.sym),
      overlapSec: round(amount),
      complete: Boolean(bar.complete),
      ...(bar.pickup ? { pickup: true } : {}),
      ...(!degraded ? barTimeline(detail, bar, from, to, threshold, lowIds) : {}),
    }
    if (amount < edgeLimit) edgeBars.push(row)
    else bars.push(row)
  }
  const bass = []
  const bassRows = detail.bass ?? []
  for (const [index, row] of bassRows.entries()) {
    if (!row.name) continue
    const fromBass = row.t
    const toBass = index + 1 < bassRows.length ? bassRows[index + 1].t : duration
    if (overlap(fromBass, toBass, from, to) <= 1e-6) continue
    bass.push({ name: row.name, t: round(Math.max(fromBass, from)), confidence: row.confidence ?? null })
  }
  const windows = degraded ? (detail.windows ?? detail.beats ?? []) : []
  const beats = degraded
    ? windows.filter((row) => row.t >= from && row.t < to)
    : (detail.beats ?? []).filter((row) => row.t >= from && row.t < to)
  const thin = beats.filter((row) => row.sym !== 'N' && Number(row.margin) < threshold).map((row) => degraded ? row.window : row.beat)
  const notes = []
  if (!chunks.length) notes.push('这段区间里没有和弦记录（可能是静音或未配和弦）。')
  if (chunks.some((row) => row.sym === 'N')) notes.push(degraded ? '区间里有被判定为静音（无和弦）的时间窗。' : '区间里有被判定为静音（无和弦）的拍。')
  if (thin.length) notes.push(`区间里有 ${thin.length} ${degraded ? '个时间窗' : '拍'}两个候选分得太近（margin < ${threshold}），${degraded ? '这些窗' : '这几拍'}要复听。`)
  if (degraded) {
    notes.push(`未测出拍速、拍点、拍号或小节；和弦是每 ${Number(detail.run?.windowSec ?? 2).toFixed(2)} 秒固定窗的候选和声，窗的起点按文件秒计，不能当作拍点或小节首拍。`)
  }
  const bar = bars[0] ?? null
  const local = keyAt(detail, from)
  return {
    range: { startSec: round(from), endSec: round(to), origin: 'file' },
    harmonyDegraded: degraded,
    analysisUnit: degraded ? 'fixed-window' : 'beat',
    bar: bar ? { index: bar.index, chord: bar.chord, pickup: Boolean(bar.pickup) } : null,
    // The range usually covers several bars; naming only the one the start time
    // happens to land in (by 20 ms, say) answered a different question.
    barRange: bars.length
      ? { from: bars[0].index, to: bars[bars.length - 1].index, count: bars.length }
      : null,
    edgeBars,
    edgeLimitSec: round(edgeLimit),
    // Whole-song key and the local reading are two different claims, and a song
    // that tonicises another key for a stretch must not look like a contradiction.
    key: {
      global: detail.key?.name ?? null,
      globalTop3: (detail.key?.top3 ?? []).map((row) => row.key),
      local: local?.key ?? null,
      localWindowBeats: local?.windowBeats ?? null,
      localFromSec: local?.t ?? null,
      localMargin: local?.margin ?? null,
    },
    meter: degraded ? {
      beatsPerBar: null, identified: null, name: null, halfBar: null, macroBeatBpm: null,
      confidence: null, candidates: null, tempoAmbiguous: null, bpm: null, alternativeBpm: null, note: null,
    } : {
      beatsPerBar: detail.meter?.beatsPerBar ?? null,
      identified: Boolean(detail.meter?.identified),
      name: detail.meter?.meterName ?? null,
      halfBar: Boolean(detail.meter?.halfBar),
      macroBeatBpm: detail.meter?.beatsPerBar === 6 && detail.tempo?.bpm
        ? round((detail.tempo.bpm / 3) * 10) / 10
        : null,
      confidence: detail.rhythm?.meterConfidence ?? detail.meter?.confidence ?? 'insufficient',
      candidates: (detail.rhythm?.meterCandidates ?? []).map((row) => row.label || row.name),
      tempoAmbiguous: Boolean(detail.tempo?.ambiguous),
      bpm: detail.tempo?.bpm ?? null,
      alternativeBpm: detail.tempo?.alternativeBpm ?? null,
      note: detail.meter?.credibilityNote ?? null,
    },
    windowsInRange: degraded ? beats.length : null,
    chords: chunks,
    bars,
    bass,
    rhythmNote: degraded ? null : detail.tempo?.rhythmNote ?? null,
    beatsInRange: degraded ? null : beats.length,
    thinMarginBeats: degraded ? null : thin,
    thinMarginWindows: degraded ? thin : null,
    notes,
  }
}

function round(value) {
  return Math.round(Number(value) * 1000) / 1000 || 0
}

export function musicLines(summary, options = {}) {
  if (!summary) return []
  const lines = []
  if (summary.analysisUnit === 'fixed-window') {
    lines.push(`和声分析（降级）：节拍模型（Beat This!）未安装，未测出拍速、拍点、拍号或小节；仅返回有依据的调性、低音及每 ${Number(summary.windowSec).toFixed(2)} 秒固定时间窗的和弦候选，按文件秒计，不是逐拍和声。`)
    for (const note of summary.notes ?? []) if (note && note !== summary.notes?.[0]) lines.push(note)
    lines.push(`全曲调性：${summary.key}${summary.keyTop3?.length > 1 ? `（候选：${summary.keyTop3.join(' / ')}）` : ''}`)
    if (summary.arrangementNote) lines.push(`段落线索：${summary.arrangementNote}`)
    if (options.materialFile) lines.push(`和声读的是工程素材 ${options.materialFile}（原始文件，未经过剪辑处理）。`)
    else if (summary.sourceKind === 'backing') lines.push('和声读的是这条任务的分轨伴奏，不是原曲混音。')
    return lines
  }
  const bpm = summary.bpm ? `${summary.bpm} BPM` : 'BPM 未知'
  const tentative = !summary.meterConfidence || summary.meterConfidence === 'tentative'
    || summary.meterConfidence === 'insufficient' || summary.meterConfidence === 'unverified'
  const meter = summary.meterName && !tentative
    ? `${summary.meterName} 小节（强拍相位与模型拍网支持，未见可信拍内细分）`
    : summary.meterIdentified
      ? `每小节 ${summary.beatsPerBar} 拍仅供参考（分组，不是确认的拍号）`
      : `按每小节 ${summary.beatsPerBar} 拍默认分组，拍号未识别`
  lines.push(`音乐分析：${bpm}，${meter}，共 ${summary.bars} 小节 / ${summary.beats} 拍${summary.beatsAdded ? `（含 ${summary.beatsAdded} 个补出的细分拍）` : ''}`)
  if (summary.tempoAmbiguous) {
    lines.push(`速度有歧义：报告 ${bpm}${summary.alternativeBpm ? `，另一种读法约 ${summary.alternativeBpm} BPM` : ''}${summary.macroBeatCandidateBpm ? `，按每小节两大拍约 ${summary.macroBeatCandidateBpm} BPM` : ''}。`)
    if (summary.rhythmNote) lines.push(`节奏依据：${summary.rhythmNote}`)
    else lines.push('两者只差倍速，需要按乐句或小节长度复听决定，不应把报告值当成唯一速度。')
  }
  if (summary.macroBeatBpm) {
    lines.push(`速度读法：${bpm} 是每拍（八分细分）的速度；每小节按两大拍算，是 ${summary.macroBeatBpm}——6/8 里这两个数字说的是同一件事，别混。`)
  }
  if (summary.meterConfidence === 'supported' && summary.subdivision?.isSubdivision === false) {
    lines.push('节奏依据：强拍相位稳定，未发现重复的内部细分起音；4/4 或 3/4 的拍号仍按模型强拍标记读取。')
  }
  if (summary.meterConfidence === 'tentative') {
    const names = (summary.meterCandidates ?? []).map((row) => row.label || row.name).filter(Boolean)
    lines.push(`拍号不确定：${summary.meterName || summary.beatsPerBar + ' 拍'} 只是当前参考分组，不能作为定论。${summary.subdivision?.isSubdivision ? (summary.rhythmNote || '').split('。')[0] + '。' : ''}`)
    if (names.length) lines.push(`拍号候选：${names.join(' / ')}（均需复听，未确认）`)
  } else if (summary.meterConfidence === 'insufficient' || summary.meterConfidence === 'unverified') {
    lines.push('拍号不确定：没有足够的强拍与起音证据，当前小节只是默认可试听的分组，不是确认的拍号。')
    const names = (summary.meterCandidates ?? []).map((row) => row.label || row.name).filter(Boolean)
    if (names.length && !summary.meterIdentified) lines.push(`拍号候选：${names.join(' / ')}（均未确认）`)
  }
  if (summary.notes?.[0]) lines.push(summary.notes[0])
  lines.push(`全曲调性：${summary.key}${summary.keyTop3?.length > 1 ? `（候选：${summary.keyTop3.join(' / ')}）` : ''}`)
  if (summary.firstBars?.length) {
    const bars = summary.firstBars
      .map((bar) => `${bar.pickup ? '弱起' : `第${bar.index}小节`} ${bar.chord}`)
      .join(' | ')
    lines.push(`开头小节：${bars}`)
  }
  if (summary.sections?.length) {
    const rows = summary.sections
      .slice(0, 8)
      .map((row) => `${row.startSec.toFixed(0)}–${row.endSec.toFixed(0)}s ${row.cue}（${Math.round(row.levelDb)} dBFS）`)
    lines.push(`段落线索：${rows.join('；')}${summary.sections.length > 8 ? ' …' : ''}`)
    lines.push('（按频段能量与电平变化切分，只说明能量落在低/中/高频，不指认具体乐器。）')
  }
  if (summary.tailNoBeatSec && summary.tailNoBeatSec > 2) {
    lines.push(`最后一拍在 ${(summary.durationSec - summary.tailNoBeatSec).toFixed(2)}s，之后还有 ${summary.tailNoBeatSec.toFixed(1)}s 没有检出拍点；`
      + '没有拍点不等于静音（也可能是延音或没有节拍的段落），这里只记录这一点，不对内容下判断，这段也没有算成小节。')
  }
  if (options.materialFile) lines.push(`和声读的是工程素材 ${options.materialFile}（原始文件，未经过剪辑处理）。`)
  else if (summary.sourceKind === 'backing') lines.push('和声读的是这条任务的分轨伴奏，不是原曲混音。')
  else if (summary.sourceKind === 'input') lines.push('和声读的是输入文件本身；如果它是混音，主唱会干扰和弦判断。')
  if (summary.lowConfidenceBeats) {
    const share = summary.beats ? Math.round((summary.lowConfidenceBeats / summary.beats) * 100) : null
    lines.push(`低把握拍：${summary.lowConfidenceBeats}/${summary.beats} 拍${share !== null ? `（${share}%）` : ''}——`
      + '这一项衡量的是两个候选分得多开，研究里就以偏保守著称，只作复听线索；'
      + '这份素材的边际整体偏紧时，以每小节的候选清单为参考更稳，逐拍明细里每拍都标着。')
  }
  return lines
}

function queryLowMark(run) {
  if (!run.lowConfidence) return ''
  return run.beatCount > 0 && run.lowConfidenceBeats < run.beatCount ? '〔部分低把握〕' : '〔低把握〕'
}

function runStartText(run) {
  const onset = finiteNumber(run.t)
  return onset !== null && onset < run.fromSec - 0.0005
    ? `${run.fromSec.toFixed(2)} 承接（始于 ${onset.toFixed(2)}）`
    : `${run.fromSec.toFixed(2)}`
}

function timelineList(runs, maxRuns, render) {
  const shown = runs.slice(0, maxRuns).map(render)
  if (runs.length > maxRuns) shown.push(`…（另 ${runs.length - maxRuns} 处，见逐拍明细）`)
  return shown.join(' → ')
}

function queryBarLine(bar, maxRuns) {
  const label = bar.pickup ? '弱起' : `第${bar.index}小节`
  const parts = [`　${label} ${bar.startSec.toFixed(2)}–${bar.endSec.toFixed(2)}s`]
  const changes = Array.isArray(bar.chordChanges) ? bar.chordChanges : []
  if (changes.length) {
    parts.push(`和弦：${timelineList(changes, maxRuns, (run) => `${runStartText(run)} ${run.sym === 'N' ? '无和弦' : run.sym}${queryLowMark(run)}`)}`)
  } else {
    const chord = bar.chord === 'N' ? '无和弦' : bar.chord || '未测出'
    parts.push(`和弦：${chord}`)
  }
  const bass = Array.isArray(bar.measuredBass) ? bar.measuredBass : []
  if (bass.length) {
    parts.push(`实测低音：${timelineList(bass, maxRuns, (run) => `${runStartText(run)} ${run.name ?? '未测出'}${queryLowMark(run)}`)}`)
  } else {
    parts.push('实测低音：未测出')
  }
  if (bar.candidates?.length > 1) parts.push(`本小节候选：${bar.candidates.join(' / ')}`)
  return parts.join('｜')
}

export function musicQueryLines(query, options = {}) {
  if (!query) return []
  const lines = []
  const span = `${query.range.startSec.toFixed(2)}–${query.range.endSec.toFixed(2)}s`
  const firstBar = query.bars?.[0] ?? null
  const lastBar = query.bars?.[query.bars.length - 1] ?? null
  const barLabel = (bar) => bar?.pickup ? '弱起' : `第${bar.index}小节`
  let rangeText = '区间内没有完整小节'
  if (firstBar && lastBar) {
    rangeText = firstBar === lastBar
      ? `覆盖${barLabel(firstBar)}，共 1 个`
      : `覆盖${firstBar.pickup ? '弱起至' : ''}${firstBar.pickup ? barLabel(lastBar) : `第${firstBar.index}–${lastBar.index}小节`}，共 ${query.barRange.count} 个`
  }
  if (query.harmonyDegraded) {
    lines.push(`${span}（无节拍模型：以下为固定时间窗和声，窗起点是文件秒，未计算小节或小节拍号）`)
  } else {
    lines.push(`${span}（${rangeText}）`)
  }
  const requestedBars = Number(options?.maxBars)
  const maxBars = Number.isFinite(requestedBars) && requestedBars >= 1 ? Math.floor(requestedBars) : DEFAULT_QUERY_BARS
  const requestedRuns = Number(options?.maxRuns)
  const maxRuns = Number.isFinite(requestedRuns) && requestedRuns >= 1 ? Math.floor(requestedRuns) : DEFAULT_QUERY_RUNS
  let lowMarked = false
  if (query.bars?.length) {
    const shown = query.bars.slice(0, maxBars)
    for (const bar of shown) {
      if (bar.chordChanges?.some((run) => run.lowConfidence) || bar.measuredBass?.some((run) => run.lowConfidence)) lowMarked = true
      lines.push(queryBarLine(bar, maxRuns))
    }
    const omitted = query.bars.length - shown.length
    if (omitted > 0) {
      const first = query.bars[shown.length]
      const last = query.bars[query.bars.length - 1]
      const firstLabel = first.pickup ? '弱起' : `第${first.index}小节`
      const lastLabel = last.pickup ? '弱起' : `第${last.index}小节`
      lines.push(`　……其余 ${omitted} 个覆盖小节未展开（${firstLabel}至${lastLabel}，从 ${first.startSec.toFixed(2)}s 起）；请把 range 缩到目标乐句，完整读数仍在 bars 与明细里。`)
    }
  }
  if (query.edgeBars?.length) {
    const edges = query.edgeBars
      .map((bar) => `第${bar.index}小节 ${bar.startSec.toFixed(2)}–${bar.endSec.toFixed(2)}s（只落在区间里 ${bar.overlapSec.toFixed(2)}s）`)
      .join('、')
    lines.push(`擦边不计入：${edges}——超过 ${query.edgeLimitSec}s 才算这一段的小节。`)
  }
  const hasTimeline = query.bars?.some((bar) => Array.isArray(bar.chordChanges) || Array.isArray(bar.measuredBass))
  if (!hasTimeline) {
    if (query.chords.length) {
      const parts = query.chords.map((row) => `${row.sym}${row.toSec > row.fromSec ? `（${row.fromSec.toFixed(2)}–${row.toSec.toFixed(2)}s）` : ''}`)
      lines.push(`和弦：${parts.join(' → ')}`)
      const withCandidates = query.chords.find((row) => row.candidates?.length > 1)
      if (withCandidates) lines.push(`逐拍候选：${withCandidates.candidates.join(' / ')}`)
    }
    if (query.bass.length) lines.push(`低音：${query.bass.map((row) => row.name).join(' / ')}`)
  } else if (lowMarked) {
    lines.push('低把握标记：〔低把握〕表示该段读数整体把握不足，〔部分低把握〕表示其中部分拍把握不足；和弦与实测低音分别判断，仍按原读数报告，均须复听。')
  }
  lines.push(`调性：全曲 ${query.key.global}${query.key.globalTop3?.length > 1 ? `（候选 ${query.key.globalTop3.join(' / ')}）` : ''}；`
    + (query.key.local
      ? `这一段附近的局部估计 ${query.key.local}（${query.key.localWindowBeats} 拍窗口${query.key.localFromSec !== null ? `，从 ${query.key.localFromSec.toFixed(2)}s 起` : ''}）`
      : '这一段没有足够的局部调性估计')
    + '——局部与全曲不同是正常的（离调或转调段落），两者不要混为一谈。')
  if (query.meter.beatsPerBar === null) lines.push('小节拍号：未计算（缺少节拍模型；和弦来自固定时间窗，不代表小节）。')
  else if (query.meter.confidence === 'supported' && query.meter.name) {
    lines.push(`小节拍号：${query.meter.name}（${query.meter.beatsPerBar} 拍/小节，强拍相位与均匀拍网支持）。`)
  } else {
    const guess = query.meter.identified ? (query.meter.name ?? `${query.meter.beatsPerBar} 拍（半小节分组）`) : '未识别'
    lines.push(`小节拍号：不确定；当前只按 ${guess} 分组（${query.meter.beatsPerBar} 拍/小节），不是确认的拍号。`)
    if (query.meter.note) lines.push(`拍号依据：${query.meter.note}`)
    if (query.rhythmNote) lines.push(`节奏证据：${query.rhythmNote}`)
    if (query.meter.candidates?.length) lines.push(`拍号候选：${query.meter.candidates.join(' / ')}（均未确认）。`)
  }
  if (query.meter.tempoAmbiguous) {
    lines.push(`速度有歧义：报告 ${query.meter.bpm} BPM` +
      `${query.meter.alternativeBpm ? `，另一种读法约 ${query.meter.alternativeBpm} BPM` : ''}；不能只取一个读数。`)
  }
  if (query.meter.macroBeatBpm) {
    lines.push(`6/8 的速度读法：每拍（八分细分）${query.meter.macroBeatBpm * 3}，每小节两大拍是 ${query.meter.macroBeatBpm}——同一个速度的两种说法。`)
  }
  for (const note of query.notes ?? []) lines.push(note)
  return lines
}
