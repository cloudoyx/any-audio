// Reading a coordination report: timing between parts, sustained clashes and
// repeated short clashes between registered chord tones. Passing tones and
// ambiguously timed windows are reported apart and never called mistakes.
// Overtones are named by their verified fundamental; percussion keeps timing
// but is never presented as a pitched chord voice.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const COORD_SCHEMA = 'anyaudio-coord-v1'

export function readCoordDetail(dir) {
  if (!dir) return null
  const path = join(dir, 'coord.json')
  if (!existsSync(path)) return null
  try {
    const detail = JSON.parse(readFileSync(path, 'utf8'))
    return detail?.schema === COORD_SCHEMA ? detail : null
  } catch {
    return null
  }
}

export function coordSummary(detail) {
  if (!detail) return null
  const pairs = Object.entries(detail.timing?.pairs ?? {})
  const roles = detail.partRoles ?? {}
  const nonMelodic = detail.summary?.nonMelodicParts ?? []
  const harmonic = (detail.summary?.harmonicParts ?? []).filter((name) => name !== detail.lead)
  const partCoverage = Object.fromEntries(Object.entries(detail.parts ?? {}).map(([name, part]) => [name, {
    role: roles[name] ?? part.role ?? null,
    pitched: Boolean(part.pitched),
    scoredForHarmony: Boolean(part.scoredForHarmony),
    soundingSec: part.soundingSec ?? null,
    soundingSpanSec: part.soundingSpanSec ?? null,
    soundingShare: part.soundingShare ?? null,
    pitchedFrames: part.pitchedFrames ?? 0,
    leadingRuns: part.leadingRuns ?? 0,
    distinctFundamentals: part.distinctFundamentals ?? 0,
    noisyFrameShare: part.noisyFrameShare ?? null,
    noisyLeadingShare: part.noisyLeadingShare ?? null,
    evidence: part.evidence ?? '',
  }]))
  return {
    sources: (detail.sources ?? []).map((source) => source.label),
    lead: detail.lead ?? null,
    durationSec: detail.summary?.durationSec ?? null,
    conflicts: detail.summary?.conflicts ?? 0,
    sustainedByRelation: detail.summary?.sustainedByRelation ?? {},
    resolvedDissonance: detail.summary?.resolvedDissonance ?? 0,
    unknownStretches: detail.summary?.unknownStretches ?? 0,
    repeatedShortSeries: detail.summary?.repeatedShortSeries ?? 0,
    repeatedShortOccurrences: detail.summary?.repeatedShortOccurrences ?? 0,
    shortConflictParts: detail.shortConflictParts ?? {},
    harmonicCorrected: detail.summary?.harmonicCorrected ?? 0,
    harmonicExcluded: detail.summary?.harmonicExcluded ?? 0,
    nonMelodicParts: nonMelodic,
    harmonicParts: harmonic,
    partRoles: roles,
    partCoverage,
    timingNote: detail.timing?.note ?? '',
    lag: pairs.map(([name, row]) => ({
      against: name,
      medianLagSec: row.medianLagSec,
      driftSecPerMinute: row.driftSecPerMinute,
      flagged: (row.flagged ?? []).length,
      uncertain: (row.ambiguous ?? []).length,
      periodic: (row.ambiguous ?? []).filter((item) => item.reason === 'periodic').length,
      verdict: row.verdict,
      nonMelodic: nonMelodic.includes(name),
      harmonyChecked: !nonMelodic.includes(name),
    })),
    limits: detail.limits ?? [],
    firstConflicts: (detail.conflicts ?? []).slice(0, 8),
    firstShortConflicts: (detail.shortConflicts ?? []).slice(0, 8),
    firstFlagged: (detail.timing?.flaggedWindows ?? []).slice(0, 6),
    firstAmbiguous: (detail.timing?.ambiguousWindows ?? []).slice(0, 6),
    harmonicCorrections: (detail.harmonicCorrections ?? []).slice(0, 12),
    excludedHarmonicTones: (detail.excludedHarmonicTones ?? []).slice(0, 8),
  }
}

export function coordLines(value) {
  if (!value) return []
  const summary = value.schema ? coordSummary(value) : value
  const lines = [`协调性：${summary.sources.join(' + ')}（以 ${summary.lead} 为准）`]
  if (!summary.lag.length) lines.push('没有可比对的第二条音轨。')
  for (const row of summary.lag) {
    const lagMs = row.medianLagSec === null ? null : Math.round(row.medianLagSec * 1000)
    const harmonyNote = row.nonMelodic || (summary.nonMelodicParts ?? []).includes(row.against)
      ? '；非旋律声部，只核节奏、不参与和声判定'
      : ''
    lines.push(`节奏：与「${row.against}」${lagMs === null ? '中位错位未测出' : `已明确的窗口中位错位 ${lagMs > 0 ? '+' : ''}${lagMs} 毫秒`}`
      + `${row.driftSecPerMinute ? `，漂移 ${row.driftSecPerMinute > 0 ? '+' : ''}${row.driftSecPerMinute} 秒/分钟` : ''}`
      + `，${row.flagged} 个 4 秒窗口超出 90 毫秒；低置信 ${row.uncertain} 个（其中周期歧义 ${row.periodic} 个）——${row.verdict}${harmonyNote}`)
  }
  if (summary.timingNote) lines.push(`节奏说明：${summary.timingNote}`)
  if (summary.conflicts) {
    const cross = summary.firstConflicts.filter((row) => row.relationKind === 'sustained-cross-voice-tension').length
    const other = summary.firstConflicts.filter((row) => row.relationKind && row.relationKind !== 'sustained-cross-voice-tension').length
    if (other || summary.conflicts > summary.firstConflicts.length) lines.push(`和声提示：持续条目里跨声部张力 ${cross} 条、其他关系或证据不足 ${other} 条${summary.conflicts > summary.firstConflicts.length ? `（这里列出前 ${summary.firstConflicts.length} 条，其余见明细的 relationKind）` : ''}；先核实再归因，不能仅凭警报归咎于泛音。`)
  }
  if (!summary.conflicts) {
    lines.push(`持续和声冲突：已检出的持续窗口里没有（另有 ${summary.resolvedDissonance} 处很快解决或来不及持续的摩擦，只记录、不计入）`)
  } else {
    lines.push(`持续和声冲突：${summary.conflicts} 处`)
    for (const row of summary.firstConflicts) {
      const against = row.relation === 'single' ? '单音对单音：' : ''
      const who = row.backingToneParts
        ? Object.entries(row.backingToneParts).map(([tone, parts]) => `${tone}（${parts.length ? parts.join('、') : '未定位声部'}）`).join(' / ')
        : row.backingTones.join('/')
      lines.push(`　${row.time.toFixed(2)}–${row.endSec.toFixed(2)}s：${against}${row.leadPart ? `${row.leadPart} ` : ''}${row.leadNote} 对着背景 ${who}`
        + `${row.backingBass ? `（低音 ${row.backingBass}）` : ''}，持续 ${row.durationSec.toFixed(2)}s，`
        + `${row.intervals.map((value) => `${value} 个半音`).join(' / ')}`
        + `${row.relationKind === 'sustained-shared-pitch-class' ? '；主音也出现在背景基频中（共同音级）' : ''}`
        + `${row.crossVoiceTones?.length ? `；另有窄距跨声部张力 ${row.crossVoiceTones.map((tone) => `${tone}（${(row.backingToneParts?.[tone] ?? []).join('、') || '未定位声部'}）`).join(' / ')}` : ''}`)
    }
    if (summary.resolvedDissonance) lines.push(`另有 ${summary.resolvedDissonance} 处不协和在持续之前就解决了，只记录、不算冲突。`)
  }
  if (summary.nonMelodicParts?.length) {
    lines.push(`只核节奏、不参与和声：${summary.nonMelodicParts.join('、')}（以宽带噪声或短促冲击为主，未检出稳定的有音高簇；鼓键、鼓腔共振与镲片泛音不作为和弦音或异音）`)
  }
  const pitchedBacking = (summary.harmonicParts ?? []).filter((name) => name !== summary.lead)
  if (pitchedBacking.length) lines.push(`参与和声核对的伴奏：${pitchedBacking.join('、')}（含持续有音高的扫弦或拨弦和弦，不按节奏名称排除）`)
  const coverage = Object.entries(summary.partCoverage ?? {}).filter(([, part]) => part.soundingSpanSec?.length === 2)
  if (coverage.length) {
    const roleName = (role) => role === 'lead' ? '主声部' : role === 'non-melodic' ? '仅核节奏' : '参与和声'
    lines.push(`各部分有效发声：${coverage.map(([name, part]) => `${name}（${roleName(part.role)}，${part.soundingSpanSec[0].toFixed(2)}–${part.soundingSpanSec[1].toFixed(2)}s，有声约 ${part.soundingSec.toFixed(2)}s）`).join('；')}`)
  }
  lines.push('判定边界：和声只核对主声部与有音高伴奏在有效发声、音高可读的时段；静音、仅核节奏的声部和未定性窗口不计作已核对，零冲突不代表节奏全部对齐，也不代表伴奏彼此无冲突。')
  if (summary.harmonicCorrected) {
    const samples = (summary.harmonicCorrections ?? []).slice(0, 6).map((row) => `${row.time.toFixed(2)}s ${row.reportedNote} 实为 ${row.fundamentalNote} 的${row.harmonic}倍泛音`).join('；')
    lines.push(`泛音校正：主奏共 ${summary.harmonicCorrected} 处旧读取落在泛音上，已按真实基频判定（${samples}${summary.harmonicCorrected > 6 ? ' 等' : ''}）`)
  }
  if (summary.harmonicExcluded) lines.push(`泛音残影：${summary.harmonicExcluded} 处背景里实际只是主奏泛音的音已剔除，不作为声部间异音。`)
  if (summary.repeatedShortSeries) {
    lines.push(`反复短和声冲突：${summary.repeatedShortSeries} 组、共 ${summary.repeatedShortOccurrences} 次（不同声部的可见和弦音在短暂重叠中反复摩擦；经过音与同一时刻双方共有的和弦音不计）`)
    for (const row of summary.firstShortConflicts ?? []) {
      const gaps = (row.intervalsSec ?? []).map((value) => Math.round(value * 1000)).join('/')
      const leadPart = row.leadPart ?? summary.lead
      lines.push(`　${row.time.toFixed(2)}s 起：${leadPart} ${row.leadNote} 对 ${row.backingPart ?? row.backingTones.join('/')}`
        + `${row.backingPart ? ` ${row.backingTones.join('/')}` : ''}，${row.count} 次短摩擦、单次 ${Math.round(row.occurrences[0].durationSec * 1000)} 毫秒量级，`
        + `起奏间隔 ${gaps} 毫秒；总跨度 ${row.durationSec.toFixed(2)}s`)
    }
  } else if (summary.sources.length > 2) {
    lines.push('反复短和声冲突：与主声部逐轨比对的已检出组里没有反复出现的短冲突。')
  }
  if (summary.unknownStretches) lines.push(`无法判断：${summary.unknownStretches} 段（音高或伴奏音级不明确，没有下结论）`)
  for (const limit of summary.limits) lines.push(`注意：${limit}`)
  return lines
}

export function queryCoord(detail, range) {
  if (!detail) return null
  const from = Math.max(0, Number(range?.startSec) || 0)
  const to = Number(range?.endSec) || detail.summary?.durationSec || 0
  const inside = (value) => value >= from - 1e-6 && value <= to + 1e-6
  const overlaps = (start, end) => end > from + 1e-6 && start < to - 1e-6
  const conflicts = (detail.conflicts ?? []).filter((row) => overlaps(row.time, row.endSec))
  const shortConflicts = (detail.shortConflicts ?? []).filter((row) => overlaps(row.time, row.endSec))
  const flagged = (detail.timing?.flaggedWindows ?? []).filter((row) => overlaps(row.fromSec, row.toSec))
  const ambiguous = (detail.timing?.ambiguousWindows ?? []).filter((row) => overlaps(row.fromSec, row.toSec))
  return { range: { startSec: from, endSec: to }, conflicts, shortConflicts, flagged, ambiguous }
}

export function coordQueryLines(query) {
  if (!query) return []
  const lines = [`${query.range.startSec.toFixed(2)}–${query.range.endSec.toFixed(2)}s：持续冲突 ${query.conflicts.length} 处，反复短冲突 ${query.shortConflicts.length} 组，明确错位窗口 ${query.flagged.length} 个，低置信窗口 ${query.ambiguous?.length ?? 0} 个`]
  for (const row of query.conflicts.slice(0, 8)) {
    const who = row.backingToneParts
      ? Object.entries(row.backingToneParts).map(([tone, parts]) => `${tone}（${parts.length ? parts.join('、') : '未定位声部'}）`).join(' / ')
      : row.backingTones.join('/')
    lines.push(`　${row.time.toFixed(2)}–${row.endSec.toFixed(2)}s ${row.relation === 'single' ? '单音' : '和弦'}：${row.leadNote} 对背景 ${who}，持续 ${row.durationSec.toFixed(2)}s`
      + `${row.relationKind === 'sustained-shared-pitch-class' ? '（主音同时也由背景发声，属共同音级）' : ''}`)
  }
  for (const row of (query.shortConflicts ?? []).slice(0, 8)) {
    const times = row.occurrences.map((item) => item.time.toFixed(2)).join('、')
    lines.push(`　${row.time.toFixed(2)}s 起反复短摩擦 ${row.count} 次：${row.leadPart ?? ''} ${row.leadNote} 对 ${row.backingPart ?? ''} ${row.backingTones.join('/')}；位置 ${times}`)
  }
  for (const row of query.flagged.slice(0, 8)) {
    lines.push(`　${row.fromSec.toFixed(1)}s 窗口错位 ${Math.round(row.lagSec * 1000)} 毫秒`)
  }
  for (const row of (query.ambiguous ?? []).slice(0, 8)) {
    const why = row.reason === 'periodic' ? '周期竞争' : row.reason === 'zero-lag-tie' ? '与零延迟难分' : '包络证据偏弱'
    const alternatives = (row.alternatives ?? []).filter((item) => Math.abs(item.lagSec - row.lagSec) > 0.015).slice(0, 2)
    lines.push(`　${row.fromSec.toFixed(1)}s 窗口置信度低（${why}）：暂报 ${Math.round(row.lagSec * 1000)} 毫秒`
      + `${alternatives.length ? `，另有 ${alternatives.map((item) => `${Math.round(item.lagSec * 1000)} 毫秒`).join('、')}` : ''}，不计入错位`)
  }
  if (!query.conflicts.length && !query.flagged.length && !((query.shortConflicts ?? []).length) && !((query.ambiguous ?? []).length)) {
    lines.push('这一段没有可判定的持续冲突、反复短冲突或明确错位。')
  } else if (!query.conflicts.length && !query.flagged.length && !((query.shortConflicts ?? []).length)) {
    lines.push('这一段节奏未定性，不能据此说两条线错位，也不能说已证实对齐。')
  }
  return lines
}
