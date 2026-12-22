// Reading a playback check: what the report says, in the words a person uses.
//
// The rule the renderer follows is the tool's own: an issue is only printed with
// the evidence that produced it (expected time, measured time, which pitch classes
// sounded), and the page never turns a missing measurement into "wrong".
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const PERFORM_SCHEMA = 'anyaudio-perform-v1'
export const PERFORM_LABEL = { missing: '没奏', late: '迟到', early: '抢拍', extra: '多出起音', pitch: '音高不符', drum: '鼓件不符', unknown: '无法判断', tempo: '速度', drift: '漂移' }
const KIND_LABEL = PERFORM_LABEL

export function readPerformDetail(dir) {
  if (!dir) return null
  const path = join(dir, 'perform.json')
  if (!existsSync(path)) return null
  try {
    const detail = JSON.parse(readFileSync(path, 'utf8'))
    return detail?.schema === PERFORM_SCHEMA ? detail : null
  } catch {
    return null
  }
}

function compactTrack(track) {
  return {
    name: track.name,
    kind: track.kind ?? 'melodic',
    raw: track.raw ?? 0,
    covered: track.covered ?? 0,
    unsupported: track.unsupported ?? 0,
    dropped: track.dropped ?? 0,
    coveredNotes: track.coveredNotes ?? 0,
    notes: track.notes ?? (track.attacks ?? 0),
    unsupportedReasons: track.unsupportedReasons ?? {},
    note: track.note ?? null,
    verdicts: track.verdicts ?? null,
    pitch: track.pitch ?? null,
    drum: track.drum ?? null,
    outOfRange: track.outOfRange ?? 0,
    source: track.source ?? null,
    sourceKind: track.sourceKind ?? null,
    preset: track.preset ?? track.presetName ?? null,
    instrument: typeof track.instrument === 'object' && track.instrument ? (track.instrument.name ?? track.instrument.presetName ?? null) : (track.instrument ?? null),
    abplDefault: track.abplDefault === true,
    octave: track.octave ?? null,
  }
}

export function performSummary(detail) {
  if (!detail) return null
  const summary = detail.summary ?? {}
  return {
    score: detail.score?.title ?? null,
    tracks: (detail.score?.tracks ?? []).map((track) => track.name),
    durationSec: detail.audio?.durationSec ?? null,
    sourceKind: detail.audio?.kind ?? detail.sourceKind ?? null,
    attacks: summary.attacks ?? 0,
    heard: summary.heard ?? 0,
    late: summary.late ?? 0,
    early: summary.early ?? 0,
    missing: summary.missing ?? 0,
    extraOnsets: summary.extraOnsets ?? 0,
    pitchIssues: summary.pitchIssues ?? 0,
    pitchAffectedNotes: summary.pitchAffectedNotes ?? summary.pitchIssues ?? 0,
    pitchSystemicFindings: summary.pitchSystemicFindings ?? 0,
    pitchSystemicNotes: summary.pitchSystemicNotes ?? 0,
    drumIssues: summary.drumIssues ?? 0,
    drumCovered: summary.drumCovered ?? 0,
    drumUnknown: summary.drumUnknown ?? 0,
    octaveChecked: summary.octaveChecked ?? 0,
    octaveIssues: summary.octaveIssues ?? 0,
    octaveAffectedNotes: summary.octaveAffectedNotes ?? summary.octaveIssues ?? 0,
    octaveStatus: summary.octaveStatus ?? null,
    octaveSource: summary.octaveSource ?? null,
    octaveConvention: summary.octaveConvention ?? null,
    octaveWholeTrack: Boolean(summary.octaveWholeTrack),
    pitchCovered: summary.pitchCovered ?? 0,
    pitchUnknown: summary.pitchUnknown ?? 0,
    unknown: summary.unknown ?? 0,
    reliability: summary.reliability ?? 'ok',
    timingMode: summary.timingMode ?? detail.alignment?.timingMode ?? null,
    heardRatio: summary.heardRatio ?? null,
    offsetSec: detail.alignment?.offsetSec ?? null,
    offsetConfidence: detail.alignment?.confidence ?? null,
    driftSecPerMinute: detail.alignment?.driftSecPerMinute ?? null,
    windows: (detail.alignment?.windows ?? []).length,
    tempoRatio: detail.alignment?.tempo?.ratio ?? null,
    scoreIntervalSec: detail.alignment?.tempo?.scoreIntervalSec ?? null,
    measuredIntervalSec: detail.alignment?.tempo?.measuredIntervalSec ?? null,
    tempoBasis: detail.alignment?.tempo?.basis ?? 'attackSpacing',
    // Never derived from beats: this check sees attack spacing, not musical BPM.
    scoreBpm: null,
    measuredBpm: null,
    notes: [detail.alignment?.note].filter(Boolean),
    limits: detail.limits ?? [],
    firstIssues: (detail.issues ?? []).slice(0, 10),
    coverage: detail.coverage ?? null,
    trackReports: (detail.tracks ?? []).map(compactTrack),
    warnings: detail.warnings ?? [],
    sourceInfo: detail.sourceInfo ?? null,
  }
}

function verdictCounts(track) {
  const v = track?.verdicts ?? {}
  return `按时 ${v.heard ?? 0}、迟到 ${v.late ?? 0}、抢拍 ${v.early ?? 0}、没奏 ${v.missing ?? 0}、无法判断 ${v.unknown ?? 0}`
}

export function performLines(value) {
  if (!value) return []
  const summary = value.schema ? performSummary(value) : value
  const lines = []
  if (summary.reliability === 'low') {
    lines.push(`演奏核查：这一段音频不太适合按起音核对（只有 ${Math.round((summary.heardRatio ?? 0) * 100)}% 的起音找到落点），下面的时间与漏奏只作线索。`)
  }
  lines.push(`演奏核查：谱面《${summary.score ?? '未命名'}》${summary.tracks?.length ? `（${summary.tracks.join(' / ')}）` : ''} 对 ${summary.sourceKind === 'backing' ? '分轨伴奏' : '输入音频'}`)
  lines.push(`起音 ${summary.attacks} 处：按时 ${summary.heard}，迟到 ${summary.late}，抢拍 ${summary.early}，`
    + `没奏 ${summary.missing}，多出 ${summary.extraOnsets}，音高不符 ${summary.pitchIssues}${summary.drumIssues ? `，鼓件不符 ${summary.drumIssues}` : ''}，无法判断 ${summary.unknown}`)
  lines.push(`整体偏移：${summary.offsetSec === null || summary.offsetSec === undefined ? '未测出' : `${summary.offsetSec >= 0 ? '+' : ''}${Math.round(summary.offsetSec * 1000)} 毫秒`}`
    + `${summary.driftSecPerMinute ? `，漂移 ${summary.driftSecPerMinute > 0 ? '+' : ''}${summary.driftSecPerMinute} 秒/分钟` : ''}`
    + `${summary.offsetConfidence !== null && summary.offsetConfidence !== undefined && Number(summary.windows ?? 0) > 0 ? `（${summary.windows} 个窗口）` : ''}`
    + `${summary.tempoRatio && Math.abs(summary.tempoRatio - 1) > 0.015 ? `，速度约为谱面的 ${summary.tempoRatio} 倍` : ''}`
    + `${summary.notes?.[0] ? `——${summary.notes[0]}` : ''}`)
  const reports = summary.trackReports ?? []
  if (reports.length) {
    lines.push('逐轨覆盖：')
    for (const track of reports) {
      const kind = track.kind && track.kind !== 'melodic' ? `（${track.kind === 'drums' ? '鼓组' : track.kind}）` : ''
      lines.push(`　「${track.name}」${kind}：谱面原始 ${track.raw ?? 0} 项，覆盖 ${track.covered ?? 0}${track.unsupported ? `，未支持 ${track.unsupported}` : ''}${track.outOfRange ? `，音频范围外 ${track.outOfRange}` : ''}；${verdictCounts(track)}`)
      if (track.unsupportedReasons && Object.keys(track.unsupportedReasons).length) {
        const said = Object.entries(track.unsupportedReasons).map(([reason, count]) => `${reason}×${count}`).join('，')
        lines.push(`　　未支持的原因：${said}`)
      }
      if (track.pitch) lines.push(`　　音高：${track.pitch}`)
      if (track.octave?.note) {
        const origin = `来源 ${track.source ?? '未记录'}；预设 ${track.preset ?? '未指定（默认）'}${track.instrument ? `；乐器 ${track.instrument}` : ''}`
        lines.push(`　　实际基频与音源：${track.octave.note}`)
        if (!String(track.octave.note).includes('来源 ')) lines.push(`　　音源依据：${origin}`)
        if (track.octave.wholeTrack) lines.push(`　　范围：整轨固定音区偏移（${track.octave.octaveObserved ?? track.octave.observedNotes} 个可核实单音），按一项系统性发现报告，不是单个音偶然奏偏。`)
      }
      if (track.drum) lines.push(`　　鼓组：${track.drum}`)
      if (track.note) lines.push(`　　${track.note}`)
    }
  }
  if (summary.warnings?.length) for (const warning of summary.warnings.slice(0, 6)) lines.push(`注意：${warning}`)
  const issues = summary.firstIssues ?? []
  if (!issues.length) lines.push('这一遍没有发现可判定的偏差。')
  const groupedWholeTrack = new Set()
  for (const issue of issues.slice(0, 12)) {
    const label = KIND_LABEL[issue.kind] ?? issue.kind
    if (issue.pitchKind === 'octave' && issue.scope === 'track') {
      const key = `${issue.track ?? ''}\u0000${issue.octaveDeviationSemitones}`
      if (groupedWholeTrack.has(key)) continue
      groupedWholeTrack.add(key)
      const group = (summary.trackReports ?? []).find((track) => track.name === issue.track)?.octave
      const count = issue.affectedNotes ?? group?.octaveAffectedNotes ?? group?.octaveObserved ?? 1
      const when = issue.time !== undefined ? `${Number(issue.time).toFixed(2)}s 起` : ''
      lines.push(`　${when} ${label}·整轨固定八度（${issue.track ?? '当前轨'}，共 ${count} 个音合并报告）`)
      lines.push(`　　预期 ${issue.expected}，实测 ${issue.measured}；${issue.detail ?? ''}`)
      continue
    }
    const when = issue.time !== undefined ? `${Number(issue.time).toFixed(2)}s` : ''
    const parts = [`${when} ${label}${issue.track ? `（${issue.track}）` : ''}`]
    if (issue.kind === 'pitch' || issue.kind === 'drum') {
      parts.push(`预期 ${issue.expected}，实测 ${issue.measured}`)
    } else if (issue.kind === 'late' || issue.kind === 'early') {
      parts.push(`实测 ${issue.measured}`)
    }
    parts.push(issue.detail ?? '')
    lines.push(`　${parts.filter(Boolean).join('；')}`)
  }
  for (const limit of summary.limits.slice(0, 4)) lines.push(`注意：${limit}`)
  if ((summary.tracks?.length ?? 0) > 1) {
    lines.push('提示：若本版多轨谱尚未核对，单独调用 score_coord 复用工程或谱面；已检查则不重复。')
  }
  return lines
}

/** Read the check back for one stretch of time, without re-running anything. */
export function queryPerform(detail, range) {
  if (!detail) return null
  const from = Math.max(0, Number(range?.startSec) || 0)
  const to = Number(range?.endSec) || detail.audio?.durationSec || 0
  const inside = (value) => value >= from - 1e-6 && value <= to + 1e-6
  const issues = (detail.issues ?? []).filter((issue) => inside(issue.time ?? -1))
  const attacks = (detail.attacks ?? []).filter((row) => inside(row.t))
  const count = (verdict) => attacks.filter((row) => row.verdict === verdict).length
  const pitchIssues = issues.filter((row) => row.kind === 'pitch').length
  const drumIssues = issues.filter((row) => row.kind === 'drum').length
  return {
    range: { startSec: from, endSec: to },
    attacks,
    issues,
    summary: {
      attacks: attacks.length,
      heard: count('heard'),
      late: count('late'),
      early: count('early'),
      missing: count('missing'),
      pitchIssues,
      drumIssues,
    },
    unknown: count('unknown'),
  }
}

export function performQueryLines(query, detail) {
  if (!query) return []
  const lines = [`${query.range.startSec.toFixed(2)}–${query.range.endSec.toFixed(2)}s：${query.summary.attacks} 处起音，`
    + `按时 ${query.summary.heard}、迟到 ${query.summary.late}、抢拍 ${query.summary.early}、没奏 ${query.summary.missing}`
    + `${query.summary.pitchIssues ? `、音高不符 ${query.summary.pitchIssues}` : ''}`
    + `${query.summary.drumIssues ? `、鼓件不符 ${query.summary.drumIssues}` : ''}`
    + `${query.unknown ? `、无法判断 ${query.unknown}` : ''}`]
  for (const issue of query.issues.slice(0, 10)) {
    const label = KIND_LABEL[issue.kind] ?? issue.kind
    lines.push(`　${issue.time.toFixed(2)}s ${label}：${issue.detail ?? ''}`)
  }
  if (!query.issues.length) lines.push('这一段没有可判定的偏差。')
  if (detail?.alignment?.note) lines.push(`整体：${detail.alignment.note}`)
  return lines
}

export { verdictCounts }
