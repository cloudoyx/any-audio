// anyaudio_ears — the seventh tool: listen to audio and give back what a person
// can work with (stems, timed words, a singable score with lyrics).
//
// Scope is deliberately narrow, per the product plan: the ears hear, the singing
// tool sings, the clip bay owns the project. So this tool never picks a
// voicebank, never inserts a track, never mixes, and never edits an existing
// project. It writes its products into a job folder and returns the paths plus
// the four-field score, which the caller can hand to anyaudio_sing.
//
// The three capabilities are independent and may be requested one at a time:
//   separate   → vocal.wav + backing.wav (2 stems, same time origin)
//   transcribe → timed words (English: Whisper medium; Chinese: FunASR, in its
//                own environment; a leftover small model is a labelled fallback)
//   score      → GAME notes + words attached, i.e. a score with lyrics
// A missing capability is reported with the exact settings page to install it
// from; nothing is downloaded behind the person's back.
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { readConfig } from '../config.js'
import { EARS_TASKS, runEarsJob } from '../audio/ears-process.js'
import { earsPaths, earsRoot, earsStatus } from '../audio/ears-install.js'
import { CheckupError, describeSource, runCheckup } from '../audio/ears-checkup.js'
import { musicLines, musicQueryLines, musicSummary, queryMusic, readMusicDetail } from '../audio/ears-music.js'
import { performLines, performQueryLines, performSummary, queryPerform, readPerformDetail } from '../audio/ears-perform.js'
import { coordLines, coordQueryLines, coordSummary, queryCoord, readCoordDetail } from '../audio/ears-coord.js'
import { runScoreCoord, scoreCoordLines, SCORE_COORD_TASK } from '../audio/ears-score-coord-project.js'
import { earsJobNameOfDir, loadEarsScore, summarizeEarsScore } from '../audio/ears-score-ref.js'
import {
  HISTORY_TASK, TASK_CATEGORY_LABEL, attributeProjectFromPath,
  buildTaskFingerprints, commonProjectIdOfSources, computeCheckupKey, defaultJobDir,
  describeScope, entryTaskDir, fileSha256, findReusableByFingerprint,
  materialLabelInProject, queryEarsHistory, readIndex, recordIndexEntry,
  recordSourceProjectLink, resolveExplicitOutDir, resolveProjectRef,
  resolveWorkerReuse, saveScoreCoordResult, scoreCoordFingerprint, shortId, separationSignalHashes, hashJson, readJsonSyncSafe,
} from '../audio/ears-store.js'
import { findFfmpeg, finalizeTool, relativeToWorkspace, textRenderer, workspaceRootOf } from './shared.js'

// The three model tasks stay exactly as they were; the check-up is a fourth
// entry that needs no model at all. Listing it separately keeps the default
// (all three) unchanged for every existing caller.
const CHECKUP_TASK = 'checkup'
// Music is opt-in: it is listed as a task, but a caller that names no tasks keeps
// getting the original three, because the beat model is an extra download.
const DEFAULT_TASKS = ['separate', 'transcribe', 'score']
const ALL_TASKS = [...EARS_TASKS, CHECKUP_TASK, SCORE_COORD_TASK, HISTORY_TASK]

const TASK_LABEL = {
  separate: '人声与其余声音分轨',
  transcribe: '听写（带时间）',
  score: '识谱与挂词',
  music: '拍点、小节与和声',
  perform: '演奏核查（谱面 × 音频）',
  coord: '协调性（声部之间）',
  checkup: '声音体检',
  score_coord: '谱面自检',
  history: '历史成果查询',
}
const STEP_LABEL = {
  fingerprint: '核验',
  separate: '分轨',
  decode: '读音频',
  transcribe: '听写',
  score: '识谱',
  music: '音乐分析',
  perform: '演奏核查',
  coord: '协调性',
}
const BASE_LABEL = '耳朵基础环境'
const COMPONENT_LABEL = {
  base: BASE_LABEL,
  separate: '分轨',
  transcribe: '英文听写（Whisper Medium）',
  'transcribe-zh': '中文听写（FunASR）',
  score: '识谱',
  music: '节拍与小节（Beat This!）',
}
// Why the stored vocal cannot be used; the engine reports the code, this file
// says it in the person's words and names the correct retry.
const SEPARATION_REASON = {
  'input-changed': '这个任务目录里的人声不是从当前音频分离出来的（源文件被换过或改过）',
  'vocal-corrupt': '分轨人声文件已损坏，或者和分轨记录对不上',
  'vocal-missing': '分轨记录里写着的人声文件不见了',
  'record-unreadable': '分轨记录读不出来',
  'record-outdated': '分轨记录来自旧版本的耳朵',
  'unverified-stems': '目录里有分轨文件，但没有可核验的记录',
  'source-modified-after-separation': '源文件在分轨之后被改动过',
  'no-model-record': '这个旧任务目录没有记录分离模型',
  'params-changed': '这次要求的遍数和记录里的不一致',
  'model-changed': '分离模型和分轨时用的不是同一个',
  'words-for-another-signal': '目录里的听写属于另一段音频',
  'words-unreadable': '目录里的听写读不出来',
  'no-separation': '这个任务目录没有分轨',
  'no-words': '这个任务目录没有听写',
}

// Injection point: tests install a fake job runner so the tool's contract can be
// checked without 900 MB of models (same pattern as the singing process factory).
const defaultJobRunner = (options) => runEarsJob(options)
let jobRunner = defaultJobRunner
export function setEarsJobRunner(fn) {
  jobRunner = typeof fn === 'function' ? fn : defaultJobRunner
}

function describeInstall(status) {
  const missing = []
  if (!status?.base?.installed) missing.push(BASE_LABEL)
  for (const component of status?.components ?? []) {
    // The beat model is optional: nagging every caller who never asks for a
    // music analysis would train them to ignore this line. Asking for music
    // names it at that moment instead.
    if (component.id === 'music') continue
    if (!component.installed) missing.push(COMPONENT_LABEL[component.id] ?? component.id)
  }
  return missing
}

const ENGINE_LABEL = {
  'funasr-seaco-paraformer-zh': '中文听写（FunASR）',
  'faster-whisper-medium': '英文听写（Whisper Medium）',
  'faster-whisper-small': '兼容小模型（Whisper small）',
}

/**
 * What actually read this job's words, straight from the worker.
 *
 * Install status is deliberately not consulted: an installed model says
 * nothing about which one ran, and a job that ran no dictation (or whose old
 * transcript carries no engine record) must not claim either. `reused` comes
 * from the worker's word-reuse state, so "carried over" and "just read" are
 * never conflated.
 */
function transcribeSummary(result) {
  const info = result?.transcribe
  if (!info || typeof info !== 'object' || !info.engine) return null
  const legacySmall = info.compliant === false || info.engine === 'faster-whisper-small'
  const wordsState = result?.reuse?.words
  // A missing reuse state is "not recorded", not "fresh": the answer must not
  // turn an old transcript into this run's dictation.
  const fresh = wordsState === 'fresh'
  const reused = typeof wordsState === 'string'
    && !['fresh', 'estimated', 'absent', 'none', 'stale'].includes(wordsState)
  const language = info.language === 'zh' || info.language === 'en' ? info.language : null
  const label = ENGINE_LABEL[info.engine] ?? String(info.engine)
  const item = language === 'zh'
    ? '中文听写（FunASR）'
    : language === 'en'
      ? '英文听写（Whisper Medium）'
      : '对应语言的听写（中文 FunASR / 英文 Whisper Medium）'
  const message = legacySmall
    ? reused
      ? `这次沿用的听写来自兼容小模型（Whisper small），不是正式配置；要更准请到设置页 AnyAudio → 耳朵 装「${item}」后重跑听写。`
      : fresh
        ? `这次听写用的是兼容小模型（Whisper small），不是正式配置；要更准请到设置页 AnyAudio → 耳朵 装「${item}」。`
        : `这次记录里的听写来自兼容小模型（Whisper small），不是正式配置；要更准请到设置页 AnyAudio → 耳朵 装「${item}」。`
    : undefined
  return {
    engine: String(info.engine),
    label,
    language,
    accepted: !legacySmall,
    legacySmall,
    fresh,
    reused,
    reusedLegacy: legacySmall && reused,
    ...(info.note ? { note: String(info.note) } : {}),
    ...(message ? { message } : {}),
  }
}

/**
 * The job folder is chosen here, not deep inside the runner: a failure has to be
 * able to name the folder the person can retry in. A retry that does not name a
 * folder is a new task and starts over.
 */
function jobDirFor(workspaceRoot, source, requested, { suffix = '' } = {}) {
  const value = typeof requested === 'string' ? requested.trim() : ''
  if (value) return isAbsolute(value) ? value : resolve(workspaceRoot, value)
  const stem = basename(source).replace(/\.[^.]+$/, '') || 'job'
  return join(workspaceRoot, '.anyaudio', 'ears', `${stem}${suffix}-${Date.now()}`)
}

/**
 * The bounded half of a check-up: the numbers worth saying out loud and the
 * eight places worth a re-listen. The per-100 ms series and every finding stay
 * in the job folder's checkup.json, and `report` points at the readable one.
 */
export function summarizeCheckup(result) {
  if (!result) return null
  const metrics = result.analysis.metrics
  const longestSilence = [...(metrics.silence ?? [])].sort((left, right) => right.seconds - left.seconds)[0] ?? null
  return {
    label: result.analysis.label,
    origin: result.analysis.origin,
    timeOrigin: result.analysis.timeOrigin,
    timeOriginLabel: result.analysis.timeOriginLabel,
    range: { fromSec: metrics.fromSec, toSec: metrics.toSec },
    durationSec: metrics.durationSec,
    loudness: {
      integratedLufs: metrics.integratedLufs,
      ungatedLufs: metrics.ungatedLufs,
      shortTermMaxLufs: metrics.shortTermMaxLufs,
      shortTermMaxAtSec: metrics.shortTermMaxAtSec,
      loudnessRangeLu: metrics.loudnessRangeLu ?? null,
      loudnessRangeReason: metrics.loudnessRangeReason ?? null,
    },
    peaks: {
      samplePeakDb: metrics.samplePeakDb,
      samplePeakAtSec: metrics.samplePeakAtSec,
      truePeakDb: metrics.truePeakDb,
      truePeakMethod: metrics.truePeakMethod,
      clipRuns: metrics.clipRunTotal,
      firstClipAtSec: metrics.clipRuns?.[0]?.startSec ?? null,
    },
    rmsDb: metrics.rmsDb,
    channels: metrics.channels,
    balance: metrics.balance,
    silence: {
      count: metrics.silenceTotal,
      seconds: Number((metrics.silence ?? []).reduce((sum, run) => sum + run.seconds, 0).toFixed(2)),
      longest: longestSilence,
    },
    transients: (metrics.transients ?? []).slice(0, 6),
    findings: (result.analysis.findings ?? []).slice(0, 8),
    project: result.analysis.project
      ? {
        id: result.analysis.project.id,
        name: result.analysis.project.name,
        modifiedAt: result.analysis.project.modifiedAt,
        hasDraft: result.analysis.project.hasDraft,
        soloActive: result.analysis.project.soloActive,
        selection: result.analysis.project.selection,
        tracks: result.analysis.project.tracks.map((track) => ({
          id: track.id, name: track.name, muted: track.muted, solo: track.solo, audible: track.audible,
        })),
      }
      : null,
    file: result.analysis.file ?? null,
    material: result.analysis.material ?? null,
    comparison: result.comparison
      ? {
        otherLabel: result.comparison.otherLabel,
        otherMetrics: result.comparison.other?.metrics ?? null,
        comparable: result.comparison.comparable,
        reason: result.comparison.reason ?? null,
        window: result.comparison.window ?? null,
        alignment: result.comparison.alignment ?? null,
        differences: result.comparison.differences ?? [],
        conditions: result.comparison.conditions ?? [],
        limits: result.comparison.limits ?? [],
        findings: result.comparison.findings ?? [],
      }
      : null,
    warnings: result.warnings ?? [],
    report: result.report,
    data: result.data,
    outDir: result.outDir,
    reused: Boolean(result.reused),
    slice: Boolean(result.slice),
    seconds: result.seconds,
  }
}

function displayPath(workspaceRoot, path) {
  return path ? relativeToWorkspace(workspaceRoot, path) ?? path : undefined
}

function scoreDataHashOf(scoreData) {
  return hashJson(scoreData)
}

async function findVerifiedSeparationDir(workspaceRoot, sourceSha) {
  if (!sourceSha) return null
  const index = await readIndex(workspaceRoot)
  for (const entry of [...index.entries].reverse()) {
    if (entry.status !== 'ok' || !entry.tasks?.includes('separate')) continue
    const dir = entryTaskDir(entry, 'separate', workspaceRoot)
    if (!existsSync(join(dir, 'stems', 'backing.wav'))) continue
    const manifest = readJsonSyncSafe(join(dir, 'separation.json'))
    if (manifest?.input?.sha256 === sourceSha && manifest?.backing?.sha256) return dir
  }
  return null
}

function listArgs(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? [trimmed] : []
  }
  return Array.isArray(value) ? value.map((item) => String(item).trim()).filter(Boolean) : []
}

function rangeArgs(value) {
  if (!value || typeof value !== 'object') return null
  const startSec = Number(value.startSec ?? value.fromSec)
  const endSec = Number(value.endSec ?? value.toSec)
  if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) return null
  return { startSec, endSec }
}

function compareArgs(value) {
  if (!value || typeof value !== 'object') return null
  const input = typeof value.input === 'string' ? value.input.trim() : ''
  const project = typeof value.project === 'string' ? value.project.trim() : ''
  const materials = listArgs(value.materials)
  if (!input && !project) return null
  return {
    ...(input ? { input } : {}),
    ...(project ? { project } : {}),
    ...(listArgs(value.tracks).length ? { tracks: listArgs(value.tracks) } : {}),
    ...(listArgs(value.clips).length ? { clips: listArgs(value.clips) } : {}),
    ...(materials.length ? { materials } : {}),
    ...(value.label ? { label: String(value.label) } : {}),
    ...(rangeArgs(value.range) ? { range: rangeArgs(value.range) } : {}),
  }
}

function historyLines(value) {
  const lines = []
  if (value.projectId) lines.push(`历史成果查询：工程「${value.projectName ?? value.projectId}」（${value.projectId}）`)
  else if (value.input) lines.push(`历史成果查询：${value.input}`)
  else lines.push('历史成果查询（全部记录）')
  lines.push(`共匹配 ${value.summary?.matchedTotal ?? value.entries.length} 次任务记录，本页 ${value.entries.length} 条；可用任务 ${value.summary?.validTasks ?? 0} 项，失效/不可用 ${value.summary?.staleOrMissingTasks ?? 0} 项（其中旧平铺任务 ${value.summary?.legacy ?? 0} 条）。`)
  for (const entry of value.entries) {
    lines.push(`- [${entry.legacy ? '旧平铺' : entry.status === 'ok' ? '完成' : entry.status}] ${entry.outDir}（${(entry.tasks ?? []).join('、')}；更新于 ${entry.updatedAt ?? '未知'}）`)
    if (entry.earsJob) lines.push(`  谱面引用 earsJob="${entry.earsJob}"`)
    for (const item of entry.taskStatus ?? []) {
      const mark = item.usable ? (item.autoReusable === false ? '可取用(原音频无法核实，勿自动复用)' : '可复用') : item.status === 'stale' ? '已过期' : '不可用'
      lines.push(`  · ${item.label}：${mark} — ${item.reason}（${item.dir}）`)
    }
    lines.push(`  复用建议：${entry.reuseHint}`)
    if (entry.error?.message) lines.push(`  上次失败：${entry.error.code ?? ''} ${entry.error.message}`)
  }
  if (!value.entries.length) lines.push('没有找到相关历史任务记录；可直接开始新的分析。')
  return lines
}

function checkupLines(checkup) {
  const lines = []
  const metric = (value, unit = '') => (value === null || value === undefined ? '—' : `${value}${unit}`)
  const origin = checkup.timeOrigin === 'project' ? '工程秒' : '文件秒'
  lines.push(`声音体检：${checkup.label}`)
  lines.push(`分析范围：${checkup.range.fromSec}s – ${checkup.range.toSec}s（${origin}；${checkup.timeOriginLabel}）`)
  const loudnessRange = checkup.loudness.loudnessRangeLu
  const loudnessRangeText = loudnessRange !== null && loudnessRange !== undefined
    ? `响度范围 LRA ${loudnessRange} LU（EBU Tech 3342，3 秒短时窗口）`
    : checkup.loudness.loudnessRangeReason === 'too-short'
      ? '响度范围 LRA —（不足两个 3 秒短时窗口）'
      : checkup.loudness.loudnessRangeReason === 'silent'
        ? '响度范围 LRA —（整段低于 -70 LUFS 门限）'
        : '响度范围 LRA —'
  lines.push(`响度：${metric(checkup.loudness.integratedLufs, ' LUFS')}（ITU-R BS.1770-4；最响 100 毫秒 ${metric(checkup.loudness.shortTermMaxLufs, ' LUFS')} @ ${checkup.loudness.shortTermMaxAtSec}s）；${loudnessRangeText}；RMS 仅作参考 ${metric(checkup.rmsDb, ' dBFS')}`)
  lines.push(`峰值：采样 ${metric(checkup.peaks.samplePeakDb, ' dBFS')}，真峰值 ${metric(checkup.peaks.truePeakDb, ' dBTP')}（${checkup.peaks.truePeakMethod}）；贴顶 ${checkup.peaks.clipRuns} 处${checkup.peaks.firstClipAtSec !== null ? `（首次 ${checkup.peaks.firstClipAtSec}s）` : ''}`)
  const channelText = (checkup.channels ?? []).map((channel) => `${channel.name} 峰值 ${channel.peakDb} / RMS ${channel.rmsDb} dBFS`).join('，')
  if (channelText) lines.push(`声道：${channelText}`)
  if (checkup.balance) {
    lines.push(`左右：差 ${checkup.balance.balanceDb} dB（${checkup.balance.silentChannel ? `${checkup.balance.silentChannel} 声道几乎无声` : checkup.balance.louder === 'balanced' ? '基本平衡' : `${checkup.balance.louder} 侧更响`}）；相关系数 ${metric(checkup.balance.correlation)}`)
  }
  lines.push(`静音：${checkup.silence.count} 段，合计 ${checkup.silence.seconds} 秒${checkup.silence.longest ? `（最长 ${checkup.silence.longest.startSec}–${checkup.silence.longest.endSec}s）` : ''}；孤立尖峰 ${checkup.transients.length} 处`)
  if (checkup.material) {
    lines.push(`素材：${checkup.material.id}（工程 ${checkup.material.projectId}）的原始文件；这次没有渲染工程轨道，片段上的裁剪、增益和效果都没有应用`)
  } else if (checkup.project) {
    const audible = checkup.project.tracks.filter((track) => track.audible).map((track) => track.name)
    const silent = checkup.project.tracks.filter((track) => !track.audible).map((track) => track.name)
    lines.push(`工程：${checkup.project.name}（${checkup.project.id}），已保存版本修改于 ${checkup.project.modifiedAt}`)
    lines.push(`参与渲染：${audible.join('、') || '无'}${silent.length ? `；未参与：${silent.join('、')}` : ''}`)
    if (checkup.project.selection.explicitClips) lines.push(`片段起点：工程 ${checkup.project.selection.clipStartSec}s`)
  } else if (checkup.file) {
    lines.push(`文件：${checkup.file.name}，${checkup.file.sampleRate ?? '—'} Hz，${checkup.file.channels ?? '—'} 声道${checkup.file.downmixed ? '（已下混立体声）' : ''}`)
  }
  if (checkup.findings.length) {
    lines.push(checkup.reused ? '疑点（沿用已存下的体检）：' : '疑点（可直接复听）：')
    for (const finding of checkup.findings.slice(0, 6)) {
      const replay = finding.replay ? `（复听 ${finding.replay.fromSec}–${finding.replay.toSec}s）` : ''
      lines.push(`- ${finding.atSec}s ${finding.fact}${replay}`)
      if (finding.doubt) lines.push(`  疑点：${finding.doubt}`)
    }
  } else {
    lines.push('没有发现需要复听的问题；这只是"没测到已知异常"。')
  }
  if (checkup.comparison) {
    const comparison = checkup.comparison
    if (!comparison.comparable) {
      lines.push(`版本对照：无法对照（${comparison.reason}）`)
    } else {
      const window = comparison.window
      lines.push(`版本对照：与 ${comparison.otherLabel} 比 ${window.seconds}s（主版本 ${window.main.fromSec}–${window.main.toSec}s，对照 ${window.other.fromSec}–${window.other.toSec}s）`)
      lines.push(`对齐：${comparison.alignment.note}`)
      for (const difference of comparison.differences.slice(0, 6)) {
        if (difference.delta === null || difference.delta === undefined) continue
        lines.push(`- ${difference.name}：${difference.a}${difference.unit} → ${difference.b}${difference.unit}（${difference.delta > 0 ? '+' : ''}${difference.delta}）`)
      }
      const mismatched = comparison.conditions.filter((condition) => !condition.same)
      if (mismatched.length) lines.push(`可比条件不一致：${mismatched.map((condition) => condition.condition).join('、')}`)
      const limits = comparison.limits.slice(0, 3)
      if (limits.length) lines.push(`对照局限：${limits.join(' ')}`)
    }
  }
  for (const warning of checkup.warnings ?? []) lines.push(`注意：${warning}`)
  if (checkup.report) lines.push(`完整报告：${checkup.report}${checkup.data ? `（明细 ${checkup.data}）` : ''}`)
  return lines
}

function timingLine(timings) {
  if (!timings) return null
  const order = ['separate', 'decode', 'transcribe', 'score']
  const parts = order
    .filter((key) => Number(timings[key]) > 0)
    .map((key) => `${STEP_LABEL[key]} ${Number(timings[key]).toFixed(1)}s`)
  if (!parts.length && !(Number(timings.total) > 0)) return null
  if (Number.isFinite(timings.total)) parts.push(`合计 ${Number(timings.total).toFixed(1)}s`)
  return parts.length ? parts.join(' · ') : null
}

function readWorkerFailure(outDir, error) {
  try {
    const payload = JSON.parse(readFileSync(join(outDir, 'result.json'), 'utf8'))
    if (!payload || payload.ok !== false) return null
    // A result left by an earlier, different failure is not this failure.
    if (error?.code && payload.code !== error.code) return null
    return payload
  } catch {
    return null
  }
}

function failureMessage({ error, status, outDir, workspaceRoot, separated, vocalPath, workerFailure }) {
  const code = error?.code ?? workerFailure?.code ?? 'TASK_FAILED'
  const component = error?.component ?? workerFailure?.component ?? null
  const reason = workerFailure?.reason ?? null
  const display = (path) => displayPath(workspaceRoot, path)
  const lines = []

  if (code === 'SEPARATION_STALE') {
    const why = SEPARATION_REASON[reason] ?? '这个任务目录已有的分轨不能再用来分析当前音频'
    lines.push(`耳朵没有继续：${why}。`)
    lines.push('为了不把原曲当成已分离人声去识谱（那会把间奏听成歌词），这次停在这里，没有偷偷改听原曲。')
    lines.push(`正确做法：带 outDir="${display(outDir)}" 重跑分轨（tasks 含 separate），或换一个新任务目录。`)
  } else if (code === 'STALE_WORDS') {
    lines.push('耳朵没有继续：这个任务目录里的听写属于另一段音频，不能拿来配现在的人声或原曲。')
    lines.push(`正确做法：带 outDir="${display(outDir)}" 重跑听写（tasks 含 transcribe），识谱会接着用这次的听写。`)
  } else if (code === 'MISSING_COMPONENT') {
    const missing = describeInstall(status)
    lines.push(`耳朵缺少${COMPONENT_LABEL[component] ?? '需要的组件'}，${workerFailure?.skipped?.length ? '部分检查没有执行' : '这次没有开始'}。`)
    for (const entry of workerFailure?.skipped ?? []) {
      lines.push(`未执行：${TASK_LABEL[entry.task] ?? entry.task}（缺「${COMPONENT_LABEL[entry.component] ?? entry.component}」）。`)
    }
    for (const [key, value] of Object.entries(workerFailure?.products ?? {})) {
      if (typeof value === 'string') lines.push(`已保留：${TASK_LABEL[key] ?? key} → ${display(value)}`)
    }
    if (missing.length) lines.push(`还没装：${missing.join('、')}。设置页：AnyAudio → 耳朵，按需勾选后一键安装。`)
    else lines.push('设置页：AnyAudio → 耳朵，装好对应组件后重试。')
  } else if (code === 'ENV_MISSING') {
    lines.push(`耳朵基础环境还没装好，这次没有开始。设置页：AnyAudio → 耳朵 → ${BASE_LABEL}。`)
  } else if (code === 'FFMPEG_MISSING') {
    lines.push('这个输入格式需要 ffmpeg 才能读：先装 ffmpeg（或设置 ANYAUDIO_FFMPEG 指向它），或把音频转成 WAV 再试。')
  } else if (code === 'TIMEOUT') {
    lines.push('耳朵这次超时被停下了。')
  } else if (code === 'INPUT_NOT_FOUND' || code === 'INPUT_REQUIRED') {
    lines.push('找不到要听的音频文件，请确认路径后重试。')
  } else if (code === 'NO_WORDS') {
    lines.push('这次既没有听写也没有歌词，谱面没有可挂的词。请提供歌词，或先把听写跑完再识谱。')
  } else if (code === 'NO_RESULT') {
    lines.push('耳朵进程没有交回结果，这次没有可确认的产物。')
  } else {
    lines.push(`耳朵这次没有完成（${code}）。`)
    if (error?.message) lines.push(`原始信息：${error.message}`)
  }

  if (separated && code !== 'SEPARATION_STALE') {
    lines.push(`分轨已完成，人声在 ${display(vocalPath)}。`)
  }
  if (code === 'SEPARATION_STALE' || code === 'STALE_WORDS') {
    // The correct retry and its folder are already stated above.
  } else if (separated) {
    lines.push(`重试时把 outDir="${display(outDir)}" 传回并保留原 tasks：已完成的步骤会复用，不会重新分轨。`)
  } else {
    lines.push(`原任务目录：${display(outDir)}；重试时把 outDir 原样传回，会接着这个目录继续。`)
  }

  const spent = timingLine(workerFailure?.timings)
  if (spent) lines.push(`已用时：${spent}。`)
  return lines.join('\n')
}

export const earsToolDefinition = finalizeTool({
  name: 'anyaudio_ears',
  description:
    'Analyse local audio. Supply input (file path) or project (saved project id for checkup, score_coord, or music with one materials id). Optional projectId explicitly links an analysis or original song to an existing project (results go under .anyaudio/ears/projects/) without replacing project as audio input. tasks:["history"] is standalone: pass projectId or input (or neither for recent jobs); refresh:true forces recalculation of non-history checks and never changes history queries. Results return earsJob when a score exists; pass earsJob to anyaudio_sing, or its outDir back to query/retry. tasks:["coord"] alone may pass sources:[{path,label}] (2+) without input; sources with other tasks is invalid. ' +
    'Choose tasks independently or combine them: separate (vocal and backing stems), transcribe (timed words), score (vocal notes with lyrics and review flags), music (BPM, beats, bars, key, chords and bass), perform (score vs audio), coord (parts vs parts), checkup (levels). Results are local files and timing data. No project or voicebank is required. ' +
    'For a vocal score from a mixed song run all three. For a dry vocal use transcribe + score. For dialogue or timed words use transcribe only. For stems alone use separate. ' +
    'music answers "what chord is under these words": run tasks:["music"] on the song or accompaniment, then pass range and the same outDir to read chords, bass and bars without analysing again. Read harmony from the accompaniment: prefer separated backing or original accompaniment material over a mix (lead vocal bends chords). Meter is given only when strong-beat marks support one, else meter is not identified. Doubled beat intervals are split only when grid and onsets support it (marked fill-half); unconfirmed stretches are reported as uncertain (possibly a real tempo change). Silent beats have no chord or bass. Whole-song key and local key are separate. The optional beat model (Beat This!) is installed under Settings → AnyAudio → 耳朵, never download it yourself: when absent, music still returns the key and fixed-window chord/bass candidates (analysisUnit "fixed-window", harmonyDegraded true, no BPM/beats/meter/bars). ' +
    'checkup renders a saved project: pass project:"<id>" with optional tracks, clips, materials (original file), range and compareWith. Trims, speed, effects, mute and solo apply to the saved project.json; an unsaved draft is reported, never substituted. Needs no model, never edits the project; loudness is LUFS (BS.1770-4) with its loudness range LRA (EBU Tech 3342), reported apart from RMS. Agent-run only: no clip-bay button or panel. checkup measures levels only and does not replace tempo and harmony, perform or coord checks. ' +
    'Use language:"zh" (FunASR) or "en" (Whisper Medium), "auto" if unknown. Chinese is read by FunASR and English by Whisper Medium. A leftover Whisper small is a compatibility fallback. The result identifies the engine that actually read the words. The upgrade hint applies only when the old small ran. ' +
    'Default workspace jobs return product paths and, for a score, earsJob and a compact handoff with note ranges, unmatched words and warnings. Check analysis for the actual signal used. To retry pass retry.outDir as outDir. Missing components are named under Settings → AnyAudio → 耳朵. Never download models yourself. ' +
    '"score_coord" is a standalone pure-score task: use tasks:["score_coord"] alone, with no audio input, model, ears runtime or settings check, and exactly one of score (path), scoreData (inline original or exported score object) or project (saved id). Optional scoreTracks and range limit it. It reads only committed project.json and frozen score snapshots (applying mute/solo, start and in/out trims), returns scoreCoord with summary, issues, coverage and limits, and never replaces perform/coord on audio.',
  parameters: {
    type: 'object',
    properties: {
      input: {
        type: 'string',
        description: 'Local audio file (absolute or workspace-relative). Not needed for project checkup, coord with 2+ sources, or standalone score_coord (which rejects audio input). Perform needs input plus score.',
      },
      project: {
        type: 'string',
        description:
          'Saved project id (from anyaudio_project read). For standalone tasks:["score_coord"], one of its three exclusive inputs: reads committed project.json and frozen score snapshots with mute/solo and clip start/trims applied; no audio rendered. '
          + 'For checkup, renders committed project.json (trims, speed, effects, mute/solo apply). With tasks:["music"] pass one materials id (original accompaniment). Distinct from projectId.',
      },
      tracks: {
        type: 'array',
        items: { type: 'string' },
        description: 'Project tracks to include (ids or names). Omit for the whole mix. A muted track stays muted; a solo track still wins.',
      },
      clips: {
        type: 'array',
        items: { type: 'string' },
        description: 'Project clips to analyse on their own (ids). The clip keeps its gain, fades, effects and place in project time.',
      },
      materials: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Give one project material id to hear the untouched original file (no trim, gain, fades or effects), '
          + 'or with tasks:["music"] to read harmony from the original accompaniment.',
      },
      range: {
        type: 'object',
        description:
          'Only part of it: {"startSec":34,"endSec":36} (project seconds for project, file seconds for file; time origin stated). '
          + 'For score_coord limits score seconds (project seconds in project mode). With tasks ["music"] reads that span from the music.json this task already wrote (read from the music.json this task already wrote) without re-analysing.',
        properties: {
          startSec: { type: 'number' },
          endSec: { type: 'number' },
        },
        required: ['startSec', 'endSec'],
      },
      compareWith: {
        type: 'object',
        description:
          'A second version to compare against the input/project: another file, another saved project, or one of its materials, with its own optional range. If both sides select one clip and omit ranges, align their starts and compare the shorter duration. '
          + 'Both sides are measured over the same window length, starting at each side\'s own window start; when the two time origins differ (project seconds vs material seconds) '
          + 'the report says they are aligned by window start, not the same instant.',
        properties: {
          input: { type: 'string' },
          project: { type: 'string' },
          tracks: { type: 'array', items: { type: 'string' } },
          clips: { type: 'array', items: { type: 'string' } },
          materials: {
            type: 'array',
            items: { type: 'string' },
            description: 'One material of that project, heard as the untouched original.',
          },
          label: { type: 'string', description: 'How to name this version in the report.' },
          range: {
            type: 'object',
            properties: { startSec: { type: 'number' }, endSec: { type: 'number' } },
          },
        },
      },
      tasks: {
        type: 'array',
        items: { type: 'string', enum: ALL_TASKS },
        description:
          'Default: separate+transcribe+score. Mixed song: all three (or separate alone for stems). Dry vocal: transcribe + score. Dialogue: transcribe only. score alone pulls in transcription. '
          + 'checkup measures levels without any model (combinable on file input), including loudness range LRA by EBU Tech 3342; a clip shorter than two 3-second short-term windows, or silence, returns no LRA with the reason instead of 0 LU. '
          + 'score_coord must be used alone as tasks:["score_coord"] with exactly one of score, scoreData or project (optional scoreTracks/range); no audio, model or runtime, never combined with other tasks. '
          + 'music returns BPM, beats, bars, key, chords/bass and supports range follow-up; reads separated backing if present else input, and only takes project + one materials id. Without beat model, music only degrades to fixed-window harmony (harmonyDegraded). '
          + 'perform checks input against score (a .score.json) with optional scoreTracks. '
          + 'coord compares sources [{path,label}] (2+; input optional) for timing and held clashes; to reuse a separated job\'s stems pass original input, its outDir and separate+coord. Use same outDir + range to query a finished job. '
          + 'history is standalone (tasks:["history"] only): projectId or input (or neither for recent jobs); refresh is ignored for history, and refresh:true on analysis forces recalculation. '
          + 'Explicit tasks are independent: missing-model tasks go to skipped, others still run. checkup measures levels only and does not replace tempo and harmony, perform or coord checks. Choose music for tempo and harmony, perform for score comparison and coord for aligned stems. If a model is missing, name the skipped or degraded analysis. Do not blame doubts on overtones without evidence; correct a misattributed analysis or report before re-checking and leave what cannot be verified unresolved. After changes re-run affected checks.',
      },
      score: {
        type: 'string',
        description:
          'Score path: for perform, an AnyAudio .score.json with input audio; for score_coord, original score or exported earScore JSON path (alone, never with scoreData or project). '
          + 'Use earScore from anyaudio_music for render checks (MIDI not read; import into a project instead).',
      },
      scoreData: {
        type: 'object',
        additionalProperties: true,
        description:
          'score_coord only: inline original or exported earScore object {title?,tracks:[{name,notes,drums?,...}]} (notes as [startSec,durSec,midiOrChord,velocity?,articulation?] or exported rows). Sole input without score or project; never written to disk.',
      },
      scoreTracks: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Only these original score track names (e.g. ["木吉他扫弦"]). For perform, pick a stem\'s voice; for score_coord (incl. project mode), restrict checked voices. Omit for all.',
      },
      sources: {
        type: 'array',
        items: {
          type: 'object',
          properties: { path: { type: 'string' }, materialId: { type:'string' }, label: { type: 'string' } },
          additionalProperties: false,
        },
        description:
          'coord only: 2+ {path,label} or {materialId,label} with projectId from project read (raw audio, no clip timing or FX; use aligned stems) parts to compare; first is reference unless lead is set, and input is then optional for coord alone. If input is also given, coord compares these sources rather than job stems. Other tasks refuse sources.',
      },
      lead: {
        type: 'number',
        description: 'coord: index into sources of the part treated as the lead. Default 0.',
      },
      language: {
        type: 'string',
        enum: ['auto', 'zh', 'en'],
        description:
          'Spoken language for transcription: "zh" (FunASR) for Chinese, "en" (Whisper Medium) for English. ' +
          '"auto" decides from the lyrics or the first half-minute and routes to that language\'s engine; ' +
          'pin it whenever the words are Chinese or English, because short clips are where detection errs.',
      },
      lyrics: {
        type: 'string',
        description:
          'Known lyrics, when the person supplied them. Only used if no transcript can be produced; timing is then estimated, ' +
          'which the report labels. With a transcript available, the transcript wins (that is what was actually sung); ' +
          'a difference from the supplied lyrics is a doubt to report, not proof that the supplied text is the correction.',
      },
      triple: {
        type: 'boolean',
        description: 'Three-pass separation (slower, fewer artefacts in the vocal). Default false: one pass.',
      },
      projectId: {
        type: 'string',
        description:
          'Optional saved project id: explicitly associates this check/original song with an existing project (linking multiple projects to one source, results under .anyaudio/ears/projects/.../) without replacing project as audio input. '
          + 'For history, pass projectId or input. Distinct from project (which renders/reads that project for checkup, score_coord or music+materials).',
      },
      refresh: {
        type: 'boolean',
        description: 'Force recalculation of non-history tasks instead of reusing a matching result (e.g. after file replacement or failure). Ignored by tasks:["history"].',
      },
      outDir: {
        type: 'string',
        description:
          'Job folder inside current workspace (outside refused). Omit for default .anyaudio/ears/{sources|projects|temp}/... layout. Pass previous retry.outDir ' +
          'to retry that same task and reuse separated vocal (confirm which vocal the score came from); pass completed job outDir with range to query stored results.',
      },
    },
    required: [],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        input: { oneOf:[{type:'string'},{type:'null'}] },
        outDir: { type: 'string' },
        tasks: { type: 'array', items: { type: 'string' } },
        durationSec: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        sampleRate: { type: 'number' },
        language: { oneOf: [{ type: 'string' }, { type: 'null' }] },
        transcribe: {
          type: 'object',
          description:
            'The engine that actually produced this job\'s words, taken from the run itself: engine id, label, language, accepted/legacySmall, ' +
            'fresh/reused/reusedLegacy, and (only for the old small) a ready Chinese hint. Absent when no dictation ran and no stored engine record exists; ' +
            'never inferred from install state.',
          properties: {
            engine: { type: 'string' },
            label: { type: 'string' },
            language: { oneOf: [{ type: 'string' }, { type: 'null' }] },
            accepted: { type: 'boolean' },
            legacySmall: { type: 'boolean' },
            fresh: { type: 'boolean' },
            reused: { type: 'boolean' },
            reusedLegacy: { type: 'boolean' },
            note: { type: 'string' },
            message: { type: 'string' },
          },
        },
        wordCount: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        seconds: { type: 'number' },
        products: { type: 'object', additionalProperties: true },
        score: { type: 'object', additionalProperties: true },
        missing: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description: 'Words the score could not place: phrase, text, time and the reason. Review targets, not errors to hide.',
        },
        flags: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
          description: 'Report flags that need a person\'s ear.',
        },
        notes: {
          type: 'array',
          description: 'Four-field notes [startSec, durSec, midi, lyric] ready for anyaudio_sing.',
          items: {
            type: 'array',
            items: { oneOf: [{ type: 'number' }, { type: 'string' }] },
          },
        },
        notesNote: { type: 'string' },
        earsJob: { type: 'string', description: 'Relative directory path under .anyaudio/ears/ (or legacy folder name) to pass to anyaudio_sing as earsJob or back to anyaudio_ears for queries; present whenever the job produced a score.' },
        handoff: {
          oneOf: [{ type: 'object' }, { type: 'null' }],
          description:
            'Compact score handoff and review evidence: note/phrase counts, per-phrase note index ranges with text, words that found no note, ' +
            'flags and automatic review operations. The reference preserves the source score without copying notes.',
        },
        warnings: { type: 'array', items: { type: 'string' } },
        analysis: {
          description: 'Which signal was analysed: kind "vocal" (separated) or "mix" (original), reused, source path and a note.',
          oneOf: [
            {
              type: 'object',
              properties: {
                kind: { type: 'string' },
                label: { type: 'string' },
                source: { type: 'string' },
                reused: { type: 'boolean' },
                origin: { type: 'string' },
                modelChanged: { oneOf: [{ type: 'boolean' }, { type: 'null' }] },
                note: { type: 'string' },
              },
            },
            { type: 'null' },
          ],
        },
        timings: { type: 'object', additionalProperties: true, description: 'Seconds per stage plus the total.' },
        music: {
          oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }],
          description:
            'Music analysis summary: BPM from the tidy beat grid, how many beats the model found and how many were fill candidates, '
            + 'beats per bar with meterIdentified saying whether a bar length was actually supported by the downbeat marks or is the '
            + 'four-beat default, the key and its two runners-up, the bar count, the number of chord changes, the opening bars with their '
            + 'chord candidates, the count of beats whose two best chords are too close to call, which signal was read '
            + '(sourceKind "backing" = this job\'s separated accompaniment, "input" = the file itself), and the notes that state the limits. When the beat model is missing, harmonyDegraded is true, analysisUnit is "fixed-window", and bpm, beats, bars and meter fields are null: only key, bass and fixed-window chord candidates are measured. ',
        },
        musicQuery: {
          oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }],
          description:
            'Answer for a requested range: the chords overlapping it with their seconds and bar, every bar it touches with its chord and '
            + 'candidates, the bass notes inside it, the key at its start, and the beats whose margin needs re-listening. In degraded fixed-window music, harmonyDegraded is true and bar/meter are null; read file seconds only, not bars or beats.',
        },
        perform: {
          oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }],
          description:
            'Playback check of a score against audio: how many attacks the score asks for, how many were on time / late / early / missing, '
            + 'pitch classes that differ at an attack, onsets the score does not ask for, the overall offset and drift with the windows behind it, '
            + 'the first issues with their expected and measured values, and the limits that say what this cannot judge.',
        },
        performQuery: {
          oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }],
          description: 'Answer for one range of a performance check: the attacks and issues inside it, counted per verdict.',
        },
        coord: {
          oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }],
          description:
            'Coordination between parts: the median lag and drift against each other part with the flagged 4 s windows, held harmonic '
            + 'clashes with the lead note, backing tones and duration, the dissonances that resolved before counting, and the stretches '
            + 'where no verdict was possible.',
        },
        coordQuery: {
          description: 'Range answer for a coordination report: sustained clashes, repeated short clashes, high-confidence misaligned windows and low-confidence (periodic or weak) windows. A low-confidence window is not a misalignment. A short friction is not a sustained clash.',
          oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }],
        },
        history: {
          oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }],
          description: 'Returned for tasks:["history"]: matched job records with per-task validity (valid/stale/missing/failed), product paths, outDir, earsJob and reuse suggestions.',
        },
        projectId: {
          oneOf: [{ type: 'string' }, { type: 'null' }],
          description: 'Explicitly linked project id when one was given or automatically attributed from a project file path.',
        },
        scoreCoordReused: {
          type: 'boolean',
          description: 'True when tasks:["score_coord"] was answered from an unchanged stored result.',
        },
        scoreCoord: {
          oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }],
          description:
            'Pure score-to-score coordination from tasks:["score_coord"] only: summary, issues (each with kind, startSec, endSec, tracks, notes, evidence), coverage, limits, and source (kind "score", "scoreData" or "project"; project mode also reports counts, reconstructed voices, usable and ignored clips inside coverage.project). It is not an audio performance or acoustic clash measurement. No audio, model or worker ran; no job files are produced.',
        },
        musicSource: {
          oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }],
          description: 'Set when the music analysis read a project material (for example the original accompaniment) instead of an input file.',
        },
        checkup: {
          oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }],
          description:
            'Sound check-up: what was analysed (saved project, clip, tracks, range, time origin), loudness in LUFS with RMS kept separate, '
            + 'loudness range LRA in LU (EBU Tech 3342: 3-second short-term windows, absolute gate -70 LUFS and a relative gate 20 LU below the mean; null with its reason when the clip is too short or silent), '
            + 'peaks and suspected clipping, silence runs, isolated spikes, channel balance, findings that each carry a time to re-listen, '
            + 'an optional A/B comparison measured over one equal window (with its alignment, conditions and limits), and the paths of the full local report (checkup.md / checkup.json). '
            + 'reused:true means the answer came from an identical earlier request; a different range or comparison is always measured again.',
        },
        reuse: { oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }], description: 'What was reused: the separation and/or the transcript.' },
        retry: {
          type: 'object',
          description: 'The job folder to pass back as outDir when retrying this same task.',
          properties: {
            outDir: { type: 'string' },
            separated: { type: 'boolean' },
            note: { type: 'string' },
          },
        },
        skipped: {
          type: 'array',
          description: 'Explicit tasks skipped or partially degraded because their own model is not installed. Other requested checks still ran; each entry names the task, readable label, component, how to install it, and whether music returned harmony without beats (degraded).',
          items: {
            type: 'object',
            properties: { task: { type: 'string' }, label: { type: 'string' }, component: { type: 'string' }, install: { type: 'string' }, degraded: { type: 'boolean' } },
          },
        },
        installHint: { type: 'string' },
        workspaceRoot: { type: 'string' },
      },
    },
    render: textRenderer((args, value) => {
      if (value.tasks?.includes(HISTORY_TASK)) return historyLines(value).join('\n')
      if (value.scoreCoord) {
        const lines = scoreCoordLines(value.scoreCoord)
        if (value.scoreCoordReused) lines.push('（谱面自检复用：工程谱面与参数未变，直接返回已存下的自检结果）')
        if (value.earsJob) lines.push(`关联谱面 earsJob="${value.earsJob}"（可传回查询或交 anyaudio_sing）`)
        return lines.join('\n')
      }
      const lines = []
      if (value.checkup) lines.push(...checkupLines(value.checkup))
      if (value.analysis) {
        const how = value.analysis.reused ? '（复用已有分轨）' : value.analysis.kind === 'vocal' ? '（本次分离）' : ''
        lines.push(`分析来源：${value.analysis.label}${how}`)
      }
      if (value.transcribe) {
        const when = value.transcribe.reused
          ? '（沿用本任务已有听写）'
          : value.transcribe.fresh ? '（本次听写）' : ''
        lines.push(`听写引擎：${value.transcribe.label}${when}`)
        if (value.transcribe.message) lines.push(value.transcribe.message)
      }
      for (const line of musicLines(value.music, { materialFile: value.musicSource?.file })) lines.push(line)
      for (const line of musicQueryLines(value.musicQuery)) lines.push(line)
      if (value.products?.music) lines.push(value.music?.analysisUnit === 'fixed-window'
        ? `音乐明细：${value.products.music}（固定时间窗的和弦候选、低音与低把握窗都在里面）`
        : `音乐明细：${value.products.music}（逐拍、逐小节、候选与低把握拍都在里面）`)
      for (const line of performLines(value.perform)) lines.push(line)
      for (const line of performQueryLines(value.performQuery)) lines.push(line)
      if (value.products?.perform) lines.push(`演奏明细：${value.products.perform}（逐处起音、证据与未知都在里面）`)
      for (const line of coordLines(value.coord)) lines.push(line)
      for (const line of coordQueryLines(value.coordQuery)) lines.push(line)
      if (value.products?.coord) lines.push(`协调明细：${value.products.coord}`)
      if (value.timings) {
        const spent = timingLine(value.timings)
        if (spent) lines.push(`分步耗时：${spent}`)
      }
      if (value.score) {
        lines.push(`带词谱：${value.score.notes} 个音，${value.score.phrases} 句，${value.score.matched}/${value.score.words} 个词挂上`)
        if (value.score.missing) lines.push(`缺音词 ${value.score.missing} 个（见 report.json）`)
      }
      if (value.products?.stems) lines.push(`分轨：${value.products.stems.vocal} / ${value.products.stems.backing}`)
      if (value.products?.words) lines.push(`听写：${value.wordCount ?? 0} 个词 → ${value.products.words}`)
      if (value.products?.score) lines.push(`谱面文件：${value.products.score}`)
      if (value.projectId) lines.push(`关联工程 projectId="${value.projectId}"（历史查询：传 projectId 或 input 配 tasks:["history"]）`)
      if (value.earsJob) {
        lines.push(`谱面引用 earsJob="${value.earsJob}"，共 ${value.handoff?.notes ?? 0} 个音。可传回查询或交 anyaudio_sing 演唱，不要手抄音符。`)
        if (value.handoff?.phrases_detail?.length) {
          const ranges = value.handoff.phrases_detail.slice(0, 30).map((p) => `${p.index}:${p.from}-${p.to}`)
          lines.push(`分句与音符下标：${ranges.join('，')}${value.handoff.phrases_detail.length > 30 ? ' …' : ''}`)
        }
        for (const warning of value.handoff?.warnings ?? []) lines.push(`注意：${warning}`)
      }
      for (const warning of value.warnings ?? []) lines.push(`注意：${warning}`)
      if (!value.handoff && value.missing?.length) {
        lines.push('需要人耳确认的词（挂不上音）：')
        for (const item of value.missing.slice(0, 8)) lines.push(`- ${item.text} @ ${item.start}s（${item.at}）`)
      }
      if (!value.handoff && value.flags?.length) {
        lines.push('疑点：')
        for (const flag of value.flags.slice(0, 6)) lines.push(`- 第 ${flag.phrase} 句：${flag.kind} ${flag.detail ?? ''}`.trim())
      }
      if (value.skipped?.length) {
        const degraded = value.skipped.filter((entry) => entry.degraded)
        const absent = value.skipped.filter((entry) => !entry.degraded)
        if (degraded.length) {
          lines.push('部分检查已完成；以下项目缺少模型，未执行完整的拍点、小节与和声检查。')
          lines.push('和声分析已返回，但节拍部分未计算（缺少 Beat This!）：')
          for (const entry of degraded) lines.push(`- 未执行：拍点、小节与和声的节拍部分。已降级：${entry.label}只输出固定时间窗的和声、低音与调性，不输出拍速、拍点、拍号或小节。${entry.install}`)
        }
        if (absent.length) {
          lines.push('部分检查已完成；以下项目缺少模型，没有执行：')
          for (const entry of absent) lines.push(`- 未执行：${entry.label}。${entry.install}`)
        }
      }
      if (value.installHint) lines.push(value.installHint)
      lines.push(`用时 ${value.seconds}s，产物目录 ${value.outDir}`)
      if (value.retry?.outDir) {
        lines.push(`重试：传 outDir="${value.retry.outDir}"（同一任务目录，已完成的步骤会复用）`)
      }
      return lines.join('\n')
    }),
  },
  async execute(args, exec) {
    // The host may not answer the working directory (older agent shapes); the
    // process cwd is the same folder DSH started in, which is where a relative
    // input resolves anyway.
    const workspaceRoot = (await workspaceRootOf(exec)) ?? process.cwd()
    const input = typeof args.input === 'string' ? args.input.trim() : ''
    const projectRef = typeof args.project === 'string' ? args.project.trim() : ''
    const projectIdArg = typeof args.projectId === 'string' ? args.projectId.trim() : ''
    const refresh = args.refresh === true
    const requested = Array.isArray(args.tasks) && args.tasks.length
      ? args.tasks.filter((task) => ALL_TASKS.includes(task))
      : [...DEFAULT_TASKS]
    if (requested.length === 0) {
      throw new Error(`anyaudio_ears: "tasks" 需要一个以上：${ALL_TASKS.join(', ')}`)
    }
    const rawTaskList = Array.isArray(args.tasks) ? args.tasks : []
    if (rawTaskList.some((task) => !ALL_TASKS.includes(task))) {
      throw new Error(`anyaudio_ears: 未知的 tasks 项 ${rawTaskList.filter((task) => !ALL_TASKS.includes(task)).join('、')}（可选：${ALL_TASKS.join(', ')}）`)
    }

    // Standalone history query: never computes or writes a model result.
    if (requested.includes(HISTORY_TASK)) {
      if (requested.length !== 1) {
        throw new Error('tasks:["history"] 是独立的历史查询，不能与其他分析任务混用。')
      }
      const inputAbs = input ? (isAbsolute(input) ? input : resolve(workspaceRoot, input)) : null
      return queryEarsHistory({
        workspaceRoot,
        projectId: projectIdArg || null,
        input: inputAbs || input || null,
        project: projectRef || null,
      })
    }

    let explicitProject = null
    if (projectIdArg) {
      explicitProject = await resolveProjectRef(workspaceRoot, projectIdArg)
    }

    if (requested.includes(SCORE_COORD_TASK)) {
      if (requested.length !== 1) {
        throw new Error('score_coord 是独立的纯谱面任务，只能写成 tasks:["score_coord"]，不能与 checkup、music、perform、coord、separate、transcribe、score、history 等其它任务混用。')
      }
      const started = Date.now()
      // Validate exclusive inputs (outDir included — score_coord rejects it) and
      // unsupported audio options using the pure scorer's own contract first.
      const scoreCoord = await runScoreCoord(args, { workspaceRoot })
      const scoreCoordProjectId = typeof args.project === 'string' && args.project.trim() ? args.project.trim() : (explicitProject?.projectId ?? null)
      const scope = scoreCoordProjectId
        ? await describeScope({ workspaceRoot, projectRef: scoreCoordProjectId })
        : { project: null, projectId: null, partLabel: 'score' }
      const fingerprint = await scoreCoordFingerprint({ args, projectInfo: scope, workspaceRoot })
      const placement = scope.projectId ? 'projects' : 'sources'
      const label = scope.project ? scope.project.name : (args.score ? basename(args.score).replace(/\.[^.]+$/, '') : (args.scoreData?.title || 'score'))
      const key = scoreFingerprintKey(fingerprint)
      const located = defaultJobDir({
        workspaceRoot, scope, tasks: [SCORE_COORD_TASK], fingerprintKey: key,
        placement, sourceLabel: label, sourceKey: fingerprint,
      })
      const index = await readIndex(workspaceRoot)
      const storedEntry = !refresh
        ? [...index.entries].reverse().find((entry) => entry.status === 'ok' && entry.tasks?.includes('score_coord') && entry.fingerprints?.score_coord === fingerprint)
        : null
      let scoreCoordResult = null
      let reused = false
      let outDir = located.dir
      let scoreCoordFile = null
      if (storedEntry) {
        const dir = entryTaskDir(storedEntry, 'score_coord', workspaceRoot)
        const stored = readJsonSafeSync(join(dir, 'score-coord.json'))
        if (stored?.scoreCoord) {
          scoreCoordResult = stored.scoreCoord
          reused = true
          outDir = dir
          scoreCoordFile = join(dir, 'score-coord.json')
        }
      }
      if (!scoreCoordResult) {
        scoreCoordResult = scoreCoord
        const saved = await saveScoreCoordResult(workspaceRoot, {
          dir: outDir, scoreCoord: scoreCoordResult, fingerprint,
          requestArgs: {
            score: args.score, scoreTracks: listArgs(args.scoreTracks), range: args.range,
            project: args.project, hasScoreData: Boolean(args.scoreData),
            ...(args.scoreData && !args.scoreDataSha256 ? { scoreDataSha256: scoreDataHashOf(args.scoreData) } : {}),
          },
          projectIds: scope.projectId ? [scope.projectId] : [],
        })
        scoreCoordFile = saved.file
      }
      return {
        ok: true,
        tasks: [SCORE_COORD_TASK],
        seconds: Number(((Date.now() - started) / 1000).toFixed(3)),
        outDir: displayPath(workspaceRoot, outDir),
        products: { scoreCoord: displayPath(workspaceRoot, scoreCoordFile) },
        scoreCoord: scoreCoordResult,
        scoreCoordReused: reused,
        projectId: scope.projectId ?? null,
        ...(scoreCoordFile ? { retry: { outDir: displayPath(workspaceRoot, outDir), separated: false, note: '传 outDir 可定位本谱面自检结果；谱面或工程未变时相同参数自动复用。' } } : {}),
        workspaceRoot,
      }
    }
    const wantsCheckup = requested.includes(CHECKUP_TASK)
    const tasks = requested.filter((task) => EARS_TASKS.includes(task))
    const coordOnly = tasks.length === 1 && tasks[0] === 'coord'
    const hasSources = Array.isArray(args.sources) && args.sources.length > 0
    if (hasSources && !tasks.includes('coord')) {
      throw new Error('sources 只供 coord（声部协调）使用；分轨、听写、识谱、音乐分析、演奏核查和体检不会读取它。要比较这些声部，请单独调用 tasks:["coord"]。')
    }
    if (!input && !projectRef && !coordOnly) {
      throw new Error('anyaudio_ears 需要 input（本地音频文件路径）或 project（已保存工程 id）。只有 tasks:["coord"] 可以直接传 sources（两条以上音频），不传 input。')
    }
    let sourcePath = input ? (isAbsolute(input) ? input : resolve(workspaceRoot, input)) : ''

    // A music analysis is the one task that also makes sense on a project: the
    // accompaniment is the right thing to read, and it lives as a material.
    const musicOnly = tasks.length === 1 && tasks[0] === 'music'
    const ffmpeg = findFfmpeg()
    let described = null
    if (projectRef && musicOnly) {
      const picked = listArgs(args.materials)
      if (picked.length !== 1) {
        throw new Error('用工程做音乐分析时，请用 materials 指定一个素材 id（通常是「原伴奏」那个素材）。')
      }
      try {
        described = await describeSource({
          workspaceRoot,
          project: projectRef,
          materials: picked,
          ffmpeg,
        })
      } catch (error) {
        if (error?.name === 'CheckupError') {
          const failure = new Error(error.message)
          failure.code = error.code
          throw failure
        }
        throw error
      }
      described = { ...described, materialId: picked[0] }
    } else if (projectRef && tasks.length) {
      throw new Error(
        '工程只能做体检、谱面自检或音乐分析：带 project 时 tasks 只能是 ["checkup"]、["score_coord"] 或 ["music"]（配 materials）。分轨、听写、识谱、演奏核查和声部协调需要具体音频，请用 input 指定素材文件；coord 也可单独传 sources。',
      )
    }
    if (!input && tasks.length && !described && !coordOnly) {
      throw new Error('anyaudio_ears 需要 input（本地音频文件路径）才能分轨、听写、识谱或做音乐分析；演奏核查需要 input 和 score。只有 tasks:["coord"] 可直接用 sources（两条以上音频），不必传 input。')
    }
    // A score needs words. Asking for a score without a transcript would fail
    // later with a confusing message, so transcription is pulled in here and
    // said out loud in the result rather than silently.
    const effectiveTasks = tasks.includes('score') && !tasks.includes('transcribe')
      ? ['transcribe', ...tasks]
      : tasks
    const sortedTasks = EARS_TASKS.filter((task) => effectiveTasks.includes(task))

    const { config } = await readConfig()
    const language = args.language ?? config.ears?.language ?? 'auto'
    const status = await earsStatus()

    const checkupOnly = wantsCheckup && sortedTasks.length === 0
    // The music task reads the resolved material when the caller named one, so a
    // question about a project's accompaniment never has to copy a file out.
    let musicSource = described?.file?.path ?? sourcePath

    // A performance check needs the score by absolute path; relative paths are
    // resolved against the workspace the caller is working in.
    const scorePath = (() => {
      const raw = typeof args.score === 'string' ? args.score.trim() : ''
      if (!raw) return null
      const absolute = isAbsolute(raw) ? raw : resolve(workspaceRoot, raw)
      if (!existsSync(absolute)) throw new Error(`找不到谱面文件：${raw}`)
      return absolute
    })()
    if (sortedTasks.includes('perform') && !scorePath) {
      throw new Error('perform（演奏核查）需要 score：传一个 AnyAudio .score.json 的路径（音乐工具返回的 earScore.path，或工程里的 .score.json），并用 input 指定被核查的音频。')
    }
    let sources = args.sources
    if (Array.isArray(sources) && sources.some(s => s?.materialId)) {
      if (!explicitProject) throw new Error('按素材比较需要 projectId 和 sources 中的 materialId')
      const { readMaterialIndex } = await import('../project/store.js')
      const { projectDir, resolveInside } = await import('../project/paths.js')
      const pid = explicitProject.projectId
      const { materials } = await readMaterialIndex(workspaceRoot,pid)
      sources = sources.map(s => {
        if (!s?.materialId) return s
        if (s.path) throw new Error('path 和 materialId 只能选一个')
        const m = materials.find(m => m.id === s.materialId)
        if (!m) throw new Error('工程内找不到素材 ' + s.materialId)
        return { path:resolveInside(projectDir(workspaceRoot,pid),m.file),label:s.label || m.label || m.id }
      })
    }
    const sourceList = Array.isArray(sources) && sources.length
      ? sources.map((entry, index) => {
        const raw = typeof entry === 'string' ? entry : entry?.path
        if (typeof raw !== 'string' || !raw.trim()) throw new Error(`sources[${index}] 缺少 path`)
        const absolute = isAbsolute(raw) ? raw : resolve(workspaceRoot, raw)
        if (!existsSync(absolute)) throw new Error(`找不到音频：${raw}`)
        const label = typeof entry === 'object' && entry?.label ? String(entry.label) : basename(absolute)
        return { path: absolute, label }
      })
      : null
    if (tasks.includes('coord') && sourceList && sourceList.length < 2) {
      throw new Error('coord 的 sources 需要两条以上音频（例如人声与伴奏）；只有一条时请补全第二条，或者省略 sources 并传 input、outDir 与该分轨任务一起复用。')
    }
    if (coordOnly && !musicSource) {
      if (!sourceList) {
        throw new Error('只做 coord 且不传 input 时，请用 sources 指定两条以上音频。要复用已有分轨，请把该录音作为 input、该任务的 outDir 和所在任务的相对路径传给 outDir，并在 tasks 中保留 separate 与 coord。')
      }
      sourcePath = sourceList[0].path
      musicSource = sourcePath
    }

    const autoProjectId = input && sourcePath ? await attributeProjectFromPath(workspaceRoot, sourcePath) : null
    const sourcesCommonProjectId = sourceList && coordOnly
      ? await commonProjectIdOfSources(workspaceRoot, sourceList.map((s) => s.path))
      : null
    const projectOwnedAudio = Boolean(projectRef || autoProjectId || sourcesCommonProjectId)
    const linkedProjectId = explicitProject?.projectId
      ?? (projectRef ? (await resolveProjectRef(workspaceRoot, projectRef).catch(() => null))?.projectId : null)
      ?? autoProjectId ?? sourcesCommonProjectId ?? null
    // An external input with an explicit projectId is linked to that project(s),
    // but the song itself belongs to the shared sources library so a second
    // project linking the same song reuses the analysis.
    const placementScope = projectOwnedAudio && !explicitProject
      ? 'projects'
      : (projectOwnedAudio && linkedProjectId && !explicitProject ? 'projects' : 'sources')

    // Music-only range follow-up on an explicit folder is answered from its
    // stored music.json only when the signal it actually read matches.
    const explicitJobDir = args.outDir ? resolveExplicitOutDir(workspaceRoot, args.outDir) : null
    const defaultOutDir = args.outDir ? jobDirFor(workspaceRoot, musicSource || projectRef, args.outDir) : null
    const sourceSha = musicSource && existsSync(musicSource) ? fileSha256(musicSource) : null

    const pathsForModels = earsPaths(earsRoot())
    const lyrics = typeof args.lyrics === 'string' ? args.lyrics : ''
    const triple = Boolean(args.triple)
    const scoreTracks = listArgs(args.scoreTracks)

    const wantsVoice = sortedTasks.includes('transcribe') || sortedTasks.includes('score')
    const wantsBackingTask = sortedTasks.includes('music') || sortedTasks.includes('perform')
    const isCustomRunner = jobRunner !== defaultJobRunner
    const canRunSeparateNow = isCustomRunner || Boolean(status?.ready?.separate) || Boolean(pathsForModels.uvr && existsSync(pathsForModels.uvr))
    // A separation of this exact input (either verified on disk or about to be
    // produced by a run that separates) is identified by its separation
    // fingerprint. Both fresh stems and reused stems carry that identity.
    const separateSpec = buildTaskFingerprints({
      tasks: ['separate'], sourcePath: musicSource, sourceSha256: sourceSha,
      triple, modelPaths: { uvr: pathsForModels.uvr },
    }).fps.separate

    let reusedSepDir = null
    let backingPath = null
    let backingKey = null
    let vocalKey = null
    let expectedVocalSha = null
    let expectedBackingSha = null

    if (!refresh && explicitJobDir) {
      const manifest = readJsonSyncSafe(join(explicitJobDir, 'separation.json'))
      if (manifest?.input?.sha256 === sourceSha
        && existsSync(join(explicitJobDir, 'stems', 'vocal.wav'))
        && (wantsVoice || wantsBackingTask || sortedTasks.includes('separate'))) {
        reusedSepDir = explicitJobDir
      }
    }

    // When separate was requested, reuse a matching catalog separation instead
    // of separating again (only when not forcing refresh).
    if (sortedTasks.includes('separate') && !refresh && !reusedSepDir) {
      const foundSep = await findReusableByFingerprint(workspaceRoot, {
        tasks: ['separate'], fingerprints: { separate: separateSpec }, expectedSourceSha: sourceSha,
      })
      if (foundSep.foundDirs.separate) reusedSepDir = foundSep.foundDirs.separate
    }

    const separateWillRun = sortedTasks.includes('separate') && (!reusedSepDir) && (refresh || canRunSeparateNow)
    // Explicit fresh folder without separation means an independent run in that
    // folder: voice tasks read that folder's mix unless it already has stems.
    if (!reusedSepDir && !sortedTasks.includes('separate') && (wantsVoice || wantsBackingTask)
      && !(explicitJobDir && !existsSync(join(explicitJobDir, 'stems', 'vocal.wav')))
      && !(explicitJobDir && sortedTasks.length === 1 && sortedTasks[0] === 'music' && existsSync(join(explicitJobDir, 'music.json')) && !refresh)) {
      const upstreamDir = await findVerifiedSeparationDir(workspaceRoot, sourceSha)
      if (upstreamDir) {
        const candVocal = join(upstreamDir, 'stems', 'vocal.wav')
        const manifest = readJsonSyncSafe(join(upstreamDir, 'separation.json'))
        const usableVocal = existsSync(candVocal) && (!manifest?.vocal?.sha256 || fileSha256(candVocal) === manifest.vocal.sha256)
        if (usableVocal) reusedSepDir = upstreamDir
      }
    }

    let folderMusicPin = null
    const priorFolderMusic = !refresh && explicitJobDir && sortedTasks.length === 1 && sortedTasks[0] === 'music'
      ? readMusicDetail(explicitJobDir)
      : null
    if (priorFolderMusic?.source?.kind === 'input') {
      folderMusicPin = { kind: 'input', backingPath: null, backingSha: null }
      backingPath = null
      expectedBackingSha = null
      backingKey = null
    } else if (priorFolderMusic?.source?.kind === 'backing') {
      const folderBacking = join(explicitJobDir, 'stems', 'backing.wav')
      if (existsSync(folderBacking)) {
        const bSha = fileSha256(folderBacking)
        folderMusicPin = { kind: 'backing', backingPath: folderBacking, backingSha: bSha }
        backingPath = folderBacking
        expectedBackingSha = bSha
        reusedSepDir = explicitJobDir
      }
    }

    const planVocal = wantsVoice && Boolean(reusedSepDir || separateWillRun)
    const planBacking = wantsBackingTask && Boolean(folderMusicPin ? folderMusicPin.kind === 'backing' : (reusedSepDir || separateWillRun))
    if (reusedSepDir && (planVocal || planBacking) && !folderMusicPin) {
      const hashes = separationSignalHashes(reusedSepDir)
      if (planVocal) expectedVocalSha = hashes.vocalSha || fileSha256(join(reusedSepDir, 'stems', 'vocal.wav'))
      if (planBacking) {
        backingPath = join(reusedSepDir, 'stems', 'backing.wav')
        expectedBackingSha = hashes.backingSha || (existsSync(backingPath) ? fileSha256(backingPath) : null)
      }
    }
    if (folderMusicPin?.kind === 'backing') expectedBackingSha = folderMusicPin.backingSha
    // Signal fingerprints are keyed by actual audio content sha256. When a fresh
    // separation has not run yet, the exact stem sha is unknown, so those tasks
    // run now and their index fingerprints are recorded from the finished files.
    vocalKey = planVocal && expectedVocalSha ? expectedVocalSha : null
    backingKey = planBacking ? expectedBackingSha : null

    const initialFingerprints = buildTaskFingerprints({
      tasks: sortedTasks, sourcePath: musicSource, sourceSha256: sourceSha,
      backingKey: null, backingSha: expectedBackingSha, vocalSha: planVocal ? expectedVocalSha : null,
      language, lyrics, triple, range: rangeArgs(args.range), scorePath,
      scoreTracks, sources: sourceList, lead: Number.isInteger(args.lead) ? args.lead : 0,
      modelPaths: {
        uvr: pathsForModels.uvr, game: pathsForModels.game, music: pathsForModels.music,
        transcribeKey: `${language}:${lyrics ? 'lyrics' : 'no-lyrics'}`,
      },
    })
    // When a fresh separation is planned its stem sha is not yet known; never
    // reuse by a guessed placeholder — run the task and record the real sha after.
    const signalKeyKnown = {
      transcribe: !planVocal || Boolean(expectedVocalSha),
      score: !planVocal || Boolean(expectedVocalSha),
      music: !planBacking || Boolean(expectedBackingSha),
      perform: !planBacking || Boolean(expectedBackingSha),
    }
    const expectedSignals = {
      transcribe: planVocal ? { kind: 'vocal', sha256: expectedVocalSha } : { kind: 'mix', sha256: sourceSha },
      score: planVocal ? { kind: 'vocal', sha256: expectedVocalSha } : { kind: 'mix', sha256: sourceSha },
      music: planBacking ? { kind: 'backing', sha256: expectedBackingSha } : { kind: 'input', sha256: sourceSha },
      perform: planBacking ? { kind: 'backing', sha256: expectedBackingSha } : { kind: 'input', sha256: sourceSha },
    }

    let checkupKeyInfo = null
    if (wantsCheckup) {
      try {
        checkupKeyInfo = await computeCheckupKey({
          workspaceRoot,
          input: sourcePath || null,
          project: projectRef || undefined,
          range: rangeArgs(args.range),
          compareWith: compareArgs(args.compareWith),
          tracks: listArgs(args.tracks),
          clips: listArgs(args.clips),
          materials: listArgs(args.materials),
          ffmpeg,
        })
      } catch (error) {
        if (error?.name === 'CheckupError') {
          const failure = new Error(error.message)
          failure.code = error.code
          throw failure
        }
        throw error
      }
    }

    // Part label for projects/<name-id>/<category>/<part-version>:
    // - material id selection uses the material label
    // - perform uses scoreTracks or source stem/track name
    // - coord sources from one project use their material labels
    // - explicit tracks use track names
    let partLabel = null
    const tracksArg = listArgs(args.tracks)
    if (listArgs(args.materials).length && linkedProjectId) {
      const pid = (projectRef || linkedProjectId)
      partLabel = await materialLabelInProject(workspaceRoot, pid, null).catch(() => null)
      try {
        const { readMaterialIndex } = await import('../project/store.js')
        const ix = await readMaterialIndex(workspaceRoot, pid)
        const names = listArgs(args.materials).map((id) => ix.materials?.find((m) => m.id === id)?.label || id)
        partLabel = names.length === 1 ? names[0] : `${names.length}个素材`
      } catch {}
    } else if (tracksArg.length && linkedProjectId && !sourceList) {
      partLabel = tracksArg.length === 1 ? `轨-${tracksArg[0]}` : `${tracksArg.length}轨-${tracksArg[0]}`
    } else if (tasks.includes('perform')) {
      if (scoreTracks.length) partLabel = scoreTracks.length === 1 ? scoreTracks[0] : `${scoreTracks.length}声部`
      else if (scorePath) {
        const trackNames = readJsonSafeSync(scorePath)?.tracks?.map((t) => t.name).filter(Boolean) ?? []
        if (trackNames.length === 1) partLabel = trackNames[0]
        else if (trackNames.length > 1) partLabel = `${trackNames[0]}等${trackNames.length}声部`
      }
      if (!partLabel && linkedProjectId) {
        partLabel = await materialLabelForPathInProject(workspaceRoot, linkedProjectId, musicSource)
      }
      if (!partLabel) partLabel = musicSource ? basename(musicSource).replace(/\.[^.]+$/, '') : '演奏'
    } else if (sourceList && coordOnly) {
      const labels = sourceList.map((s) => s.label || basename(s.path).replace(/\.[^.]+$/, ''))
      partLabel = labels.slice(0, 2).join('与')
    } else if (projectRef && tasks.length === 1 && tasks[0] === 'music') {
      partLabel = '伴奏'
    } else if (projectRef) {
      partLabel = '全混'
    }

    const fingerprintForDir = checkupKeyInfo ? checkupKeyInfo.requestKey : (initialFingerprints.fps[sortedTasks[0]] ?? sourceSha ?? 'x')
    let jobDir = args.outDir ? explicitJobDir : null
    if (!jobDir) {
      const placed = defaultJobDirHelper({
        workspaceRoot,
        projectId: placementScope === 'projects' ? linkedProjectId : null,
        linkProjectId: explicitProject?.projectId ?? null,
        sourcePath: musicSource || projectRef,
        tasks: sortedTasks.length ? sortedTasks : [CHECKUP_TASK],
        fingerprintKey: fingerprintForDir,
        partLabel,
        checkupOnly,
        coordOnly,
        hasExplicitSources: Boolean(sourceList && coordOnly),
      })
      jobDir = placed.dir
    }

    let checkup = null
    if (wantsCheckup) {
      try {
        if (refresh) {
          // Never overwrite an earlier report on forced recalculation: use a
          // sibling versioned folder when the computed directory already holds
          // an earlier result.
          jobDir = freshVersionDir(jobDir, checkupKeyInfo.requestKey)
        } else if (!explicitJobDir) {
          // Look up any previously stored checkup with the exact same
          // fingerprint + requestKey (same arrangement, gain, range, compare).
          const idx = await readIndex(workspaceRoot)
          const matching = [...idx.entries].reverse().find((e) => e.status === 'ok'
            && e.tasks?.includes(CHECKUP_TASK)
            && e.checkupRequestKey === checkupKeyInfo.requestKey)
          if (matching) {
            const cand = entryTaskDir(matching, 'checkup', workspaceRoot)
            if (existsSync(join(cand, 'checkup.json'))) jobDir = cand
          } else if (existsSync(join(jobDir, 'checkup.json'))) {
            // Same default folder already holds an older checkup version: keep
            // it intact and write the new version alongside it.
            jobDir = freshVersionDir(jobDir, checkupKeyInfo.requestKey)
          }
        }

        checkup = await runCheckup({
          workspaceRoot,
          input: sourcePath,
          project: projectRef || undefined,
          compareWith: compareArgs(args.compareWith),
          range: rangeArgs(args.range),
          tracks: tracksArg,
          clips: listArgs(args.clips),
          materials: listArgs(args.materials),
          ffmpeg,
          jobDir,
          reuseDir: explicitJobDir ?? jobDir,
        })
        const storedKey = checkup.requestKey ?? checkupKeyInfo.requestKey
        const allLinkedIds = [...new Set([
          ...(projectRef ? [projectRef] : []),
          ...(explicitProject ? [explicitProject.projectId] : []),
        ])]
        await recordIndexEntry(workspaceRoot, {
          id: `entry-${shortId(checkup.outDir, 16)}`,
          status: 'ok', tasks: [CHECKUP_TASK], category: CHECKUP_TASK,
          outDir: checkup.outDir, dir: checkup.outDir,
          taskDirs: { checkup: checkup.outDir },
          projectIds: projectRef ? [projectRef] : (projectOwnedAudio && linkedProjectId ? [linkedProjectId] : []),
          linkedProjectIds: allLinkedIds,
          checkupFingerprint: checkup.fingerprint ?? checkupKeyInfo.fingerprint,
          checkupRequestKey: storedKey,
          source: sourcePath ? { path: sourcePath, name: basename(sourcePath), sha256: sourceSha } : null,
          fingerprints: { checkup: storedKey },
          requestArgs: {
            input: sourcePath || null, project: projectRef || null,
            range: rangeArgs(args.range), compareWith: compareArgs(args.compareWith),
            tracks: tracksArg, clips: listArgs(args.clips), materials: listArgs(args.materials),
          },
        })
        const linkIdsForCheck = [...new Set([
          ...(linkedProjectId && !projectRef ? [linkedProjectId] : []),
          ...(explicitProject ? [explicitProject.projectId] : []),
        ])]
        for (const pid of linkIdsForCheck) {
          if (sourceSha || sourcePath) {
            await recordSourceProjectLink(workspaceRoot, { projectId: pid, sourcePath: sourcePath || musicSource, sourceSha256: sourceSha })
          }
        }
      } catch (error) {
        if (error?.name === 'CheckupError') {
          const failure = new Error(error.message)
          failure.code = error.code
          throw failure
        }
        throw error
      }
    }

    if (checkupOnly) {
      const shown = (path) => displayPath(workspaceRoot, path)
      return {
        ok: true,
        project: projectRef || null,
        projectId: linkedProjectId,
        input: sourcePath ? relativeToWorkspace(workspaceRoot, sourcePath) : undefined,
        outDir: shown(checkup.outDir),
        tasks: [CHECKUP_TASK],
        seconds: checkup.seconds,
        checkup: summarizeCheckup(checkup),
        warnings: checkup.warnings ?? [],
        retry: {
          outDir: shown(checkup.outDir),
          separated: false,
          note: '完全相同的时间范围与参数会把 outDir 原样传回并直接复用已存报告；换区间或带新 range 追问会按新区间重新测量，并写入该目录的新版本报告。',
        },
        workspaceRoot,
      }
    }

    // A music question that names an existing folder is answered from that
    // folder's music.json when the signal it actually read is what this call
    // would feed into music analysis.
    const storedMusic = !refresh && sortedTasks.length === 1 && sortedTasks[0] === 'music' && explicitJobDir
      ? readMusicDetail(explicitJobDir)
      : null
    const storedMusicSignalSha = (() => {
      if (!storedMusic?.source) return null
      if (storedMusic.source.path) {
        const recorded = isAbsolute(storedMusic.source.path) ? storedMusic.source.path : resolve(explicitJobDir, storedMusic.source.path)
        return fileSha256(recorded)
      }
      if (storedMusic.source.sha256) return storedMusic.source.sha256
      // Legacy music.json without recorded sha/path: only reusable in this
      // folder when nothing contradicts its recorded signal kind.
      if (storedMusic.source.kind === 'backing') {
        return backingPath && existsSync(backingPath) ? fileSha256(backingPath) : 'legacy-backing-unverified'
      }
      return sourceSha
    })()
    const expectedFolderSignalSha = folderMusicPin?.kind === 'backing'
      ? folderMusicPin.backingSha
      : (backingPath && existsSync(backingPath) ? fileSha256(backingPath) : sourceSha)
    const storedMusicMatches = Boolean(storedMusic && storedMusicSignalSha && (
      storedMusicSignalSha === expectedFolderSignalSha || storedMusicSignalSha === 'legacy-backing-unverified'
    ))

    // Fingerprint-based reuse across jobs: completed matching stages are shared
    // by path reference and only missing stages run in jobDir.
    let reuseMap = {}
    let foundDirs = {}
    let remainingTasks = [...sortedTasks]
    if (reusedSepDir) {
      foundDirs.separate = reusedSepDir
      reuseMap.separate = reusedSepDir
      if (sortedTasks.includes('separate')) remainingTasks = remainingTasks.filter((t) => t !== 'separate')
    }
    if (!refresh) {
      const remainingLookup = remainingTasks.filter((t) => signalKeyKnown[t] !== false)
      const found = remainingLookup.length
        ? await findReusableByFingerprint(workspaceRoot, {
          tasks: remainingLookup, fingerprints: initialFingerprints.fps,
          expectedSourceSha: sourceSha, expectedSignals,
        })
        : { foundDirs: {} }
      for (const task of remainingLookup) {
        if (found.foundDirs[task]) {
          foundDirs[task] = found.foundDirs[task]
          remainingTasks = remainingTasks.filter((t) => t !== task)
        }
      }
    }
    for (const task of Object.keys(foundDirs)) reuseMap[task] = foundDirs[task]
    const resolved = resolveWorkerReuse({ tasks: sortedTasks.filter((t) => foundDirs[t]), foundDirs, workspaceRoot })

    const effectiveRunnerTasks = remainingTasks
    const storedMusicHit = Boolean(storedMusic && storedMusicMatches && !refresh)
    let result
    if (storedMusicHit) {
      result = {
        ok: true,
        input: musicSource,
        outDir: explicitJobDir,
        tasks: sortedTasks,
        durationSec: storedMusic.source?.durationSec,
        products: { music: storedMusic.file },
        music: musicSummary(storedMusic),
        seconds: 0,
        timings: {},
        reuse: { separation: reusedSepDir ? 'reused-separation' : 'none', music: 'reused' },
      }
    } else {
      try {
        if (!effectiveRunnerTasks.length) {
          result = combineReusedResults({ workspaceRoot, source: musicSource, outDir: jobDir, sortedTasks, foundDirs, language, planVocal, planBacking })
        } else {
          result = await jobRunner({
            input: musicSource,
            outDir: jobDir,
            tasks: remainingTasks,
            allTasks: sortedTasks,
            runTasks: remainingTasks,
            effectiveTasks: remainingTasks,
            reuse: reuseMap,
            reusedProducts: resolved.reusedProducts,
            backingPath: planBacking && backingPath ? backingPath : null,
            vocalPath: planVocal && reusedSepDir ? join(reusedSepDir, 'stems', 'vocal.wav') : null,
            useFolderSeparation: folderMusicPin ? folderMusicPin.kind === 'backing' : Boolean(planVocal || planBacking || reusedSepDir || separateWillRun),
            forceSeparate: refresh && remainingTasks.includes('separate'),
            language,
            lyrics,
            triple,
            ffmpeg: ffmpeg?.command ?? 'ffmpeg',
            workspaceRoot,
            scorePath: scorePath ?? undefined,
            scoreTracks: scoreTracks.length ? scoreTracks : undefined,
            sources: sourceList,
            lead: Number.isInteger(args.lead) ? args.lead : 0,
            continuePartial: true,
          })
        }
      } catch (error) {
        const failedTasks = effectiveRunnerTasks.length ? effectiveRunnerTasks : sortedTasks
        const vocalPath = join(jobDir, 'stems', 'vocal.wav')
        await recordIndexEntry(workspaceRoot, {
          id: `entry-${shortId(jobDir, 16)}-${Date.now().toString(36)}`,
          status: 'failed', failedTask: error?.component || failedTasks[0] || 'task',
          tasks: sortedTasks, category: jobCategoryOf(sortedTasks),
          outDir: jobDir, dir: jobDir,
          projectIds: linkedProjectId ? [linkedProjectId] : [],
          source: musicSource ? { path: musicSource, name: basename(musicSource), sha256: sourceSha } : null,
          fingerprints: initialFingerprints.fps,
          error: { code: error?.code ?? 'TASK_FAILED', message: String(error?.message ?? '').slice(0, 400) },
        }).catch(() => {})
        await writeFile(join(jobDir, 'failure.json'), `${JSON.stringify({
          ok: false, code: error?.code ?? 'TASK_FAILED', failedAt: new Date().toISOString(),
          tasks: failedTasks, error: error?.message,
          retry: { outDir: displayPath(workspaceRoot, jobDir), tasks: sortedTasks },
        }, null, 2)}\n`, 'utf8').catch(() => {})
        const failure = new Error(failureMessage({
          error,
          status,
          outDir: jobDir,
          workspaceRoot,
          separated: existsSync(vocalPath),
          vocalPath,
          workerFailure: readWorkerFailure(jobDir, error),
        }))
        if (error?.code) failure.code = error.code
        throw failure
      }
    }

    const products = { ...(result.products ?? {}) }
    for (const [t, dir] of Object.entries(foundDirs)) {
      if (!sortedTasks.includes(t)) continue
      if (t === 'separate' && (!products.stems || !existsSync(products.stems.vocal))) {
        products.stems = { vocal: join(dir, 'stems', 'vocal.wav'), backing: join(dir, 'stems', 'backing.wav'), peak: undefined, reused: true }
      } else if (t === 'transcribe' && (!products.words || !existsSync(products.words))) products.words = join(dir, 'words.json')
      else if (t === 'score' && (!products.score || !existsSync(products.score))) {
        products.score = join(dir, 'score.json')
        if (existsSync(join(dir, 'report.json'))) products.report = join(dir, 'report.json')
        if (existsSync(join(dir, 'singing_notes.json'))) products.singingNotes = join(dir, 'singing_notes.json')
        if (existsSync(join(dir, 'notes.json'))) products.notes = join(dir, 'notes.json')
      } else if (t === 'music' && (!products.music || !existsSync(products.music))) products.music = join(dir, 'music.json')
      else if (t === 'perform' && (!products.perform || !existsSync(products.perform))) products.perform = join(dir, 'perform.json')
      else if (t === 'coord' && (!products.coord || !existsSync(products.coord))) products.coord = join(dir, 'coord.json')
    }
    // Reused transcribe results keep their engine marker and words count in the
    // summary even when another stage actually ran in the worker.
    if (foundDirs.transcribe && !remainingTasks.includes('transcribe') && (!result.reuse?.words || result.reuse?.words === 'reused')) {
      const wDoc = readJsonSafeSync(products.words)
      if (wDoc?.engine) {
        result.transcribe = { engine: wDoc.engine, compliant: wDoc.compliant !== false, language: wDoc.language ?? language }
        result.language = result.language ?? wDoc.language ?? language
        result.wordCount = result.wordCount ?? wDoc.words?.length
        result.reuse = { ...(result.reuse ?? {}), words: 'reused' }
      }
    }
    // The signal label shown to the user reflects what the returned score and
    // transcript were actually read from, not merely what separation produced.
    const returnedSignalKind = (() => {
      if (products.score && existsSync(products.score)) {
        const report = products.report && existsSync(products.report) ? readJsonSafeSync(products.report) : null
        if (report?.analysis?.kind) return report.analysis.kind
      }
      if (products.words && existsSync(products.words)) {
        const meta = readJsonSafeSync(join(dirname(products.words), 'words.meta.json'))
        if (meta?.analysis?.kind) return meta.analysis.kind
      }
      return result.analysis?.kind ?? (planVocal ? 'vocal' : 'mix')
    })()
    if (result.analysis && returnedSignalKind !== result.analysis.kind) {
      result.analysis = {
        ...result.analysis,
        kind: returnedSignalKind,
        path: returnedSignalKind === 'vocal' && products.stems?.vocal ? products.stems.vocal : result.analysis.path,
        reused: true,
      }
    }
    const resultOutDir = result.outDir ?? jobDir
    const relative = (path) => (path ? relativeToWorkspace(workspaceRoot, path) : undefined)
    const display = (path) => displayPath(workspaceRoot, path)
    // The detail document is read back here rather than trusted from the worker's
    // summary, so a range question and the short answer can never disagree.
    const musicDetail = products.music || storedMusic
      ? await readMusicDetail(products.music ? dirname(products.music) : resultOutDir) ?? storedMusic
      : null
    const music = musicDetail ? musicSummary(musicDetail) : null
    const musicQuery = musicDetail && rangeArgs(args.range)
      ? queryMusic(musicDetail, rangeArgs(args.range))
      : null
    const performDetail = products.perform ? await readPerformDetail(dirname(products.perform)) : null
    const perform = performDetail ? performSummary(performDetail) : null
    const performQuery = performDetail && rangeArgs(args.range)
      ? queryPerform(performDetail, rangeArgs(args.range))
      : null
    const coordDetail = products.coord ? await readCoordDetail(dirname(products.coord)) : null
    const coord = coordDetail ? coordSummary(coordDetail) : null
    const coordQuery = coordDetail && rangeArgs(args.range)
      ? queryCoord(coordDetail, rangeArgs(args.range))
      : null
    const analysis = result.analysis ? {
      kind: result.analysis.kind,
      label: result.analysis.kind === 'vocal' ? '已分离人声' : '原曲',
      source: display(result.analysis.path),
      reused: Boolean(result.analysis.reused),
      origin: result.analysis.origin,
      modelChanged: result.analysis.modelChanged ?? null,
      note: result.analysis.kind === 'vocal'
        ? (result.analysis.origin === 'legacy'
          ? '这个任务目录里早先分轨的人声按旧记录核验通过，本次直接复用它。'
          : result.analysis.reused
            ? '本次用的是这个任务已分离好的人声，没有重新分轨。'
            : '本次用的是刚分离出的人声。')
        : '本次分析的是原曲：这个任务没有分轨，听写和识谱读的就是原文件。',
    } : null
    const warnings = []
    if (analysis?.kind === 'mix' && sortedTasks.some((t) => t === 'transcribe' || t === 'score')) {
      warnings.push(sortedTasks.includes('separate')
        ? '本次分轨没有完成（见 skipped），听写/识谱实际读的是原曲；如需人声谱，请先装分轨组件后带同一个 outDir 重试。'
        : '本次没有分轨，听写/识谱读的是原曲；如果源文件是混合歌曲、要抓主唱，建议先分轨，再带同一个 outDir 重试。')
    }
    if (music?.sourceKind === 'input' && !described) {
      warnings.push('这次音乐分析读的是输入文件本身，不是分轨伴奏：混音里的主唱会把和弦判断带偏。'
        + '要更稳，先单独分轨再带同一个 outDir 跑 tasks:["music"]，或用工程里「原伴奏」那个素材做来源。')
    }
    if (analysis?.modelChanged) {
      warnings.push('分离模型在分轨之后变过；这次仍用已核验的人声。要按新模型重新分轨，带 outDir 传 tasks 含 separate。')
    }
    if (result.wordsVerified === false) {
      warnings.push('这次沿用的听写来自旧任务、没有和当前音频核验；建议带 outDir 重跑听写。')
    }
    const separated = Boolean(products.stems?.vocal) || result.analysis?.kind === 'vocal'
      || String(result.reuse?.separation ?? '').startsWith('reused')
    const retry = {
      outDir: display(resultOutDir),
      separated,
      note: separated
        ? '同一任务重试：把 outDir 原样传回，分轨和已完成的步骤会复用，不会重新分轨。'
        : '同一任务重试：把 outDir 原样传回，会接着这个任务目录继续。',
    }
    let handoff = null
    const scoreDir = products.score && existsSync(products.score) ? dirname(products.score) : resultOutDir
    const jobName = scoreDir ? earsJobNameOfDir(workspaceRoot, scoreDir) : null
    if (products.score && jobName) {
      // Read the score back through the same validator anyaudio_sing uses, so a
      // broken job is reported here instead of failing at singing time.
      try {
        const loaded = await loadEarsScore(workspaceRoot, jobName)
        const summary = summarizeEarsScore(loaded)
        handoff = {
          ...summary,
          scoreFile: relative(summary.scoreFile) ?? summary.scoreFile,
          reportFile: relative(loaded.reportPath) ?? undefined,
        }
      } catch (error) {
        warnings.push(`耳朵谱面没能建立引用：${error.message}`)
      }
    } else if (products.score) {
      warnings.push('产物目录不在 .anyaudio/ears/ 下，无法生成 earsJob 引用；已按旧方式返回 notes')
    }

    const presentResultTasks = sortedTasks.filter((task) => {
      if (task === 'separate') return Boolean(products.stems?.vocal) || result.separation?.reused
      if (task === 'transcribe') return Boolean(products.words) || result.transcribe
      if (task === 'score') return Boolean(products.score)
      if (task === 'music') return Boolean(musicDetail)
      if (task === 'perform') return Boolean(performDetail)
      if (task === 'coord') return Boolean(coordDetail)
      return false
    })
    // A degraded task (music harmony without the beat model) still produced a
    // valid result on disk; only non-degraded skips mean the task did not run.
    const okTasks = presentResultTasks.filter((t) => !(result.skippedTasks ?? []).some((s) => s.task === t && !s.degraded))
    const taskDirs = { ...(foundDirs ?? {}) }
    if (!taskDirs.separate && products.stems?.vocal && existsSync(products.stems.vocal)) taskDirs.separate = dirname(dirname(products.stems.vocal))
    if (products.words) taskDirs.transcribe = dirname(products.words)
    if (products.score) taskDirs.score = dirname(products.score)
    if (products.music) taskDirs.music = dirname(products.music)
    if (products.perform) taskDirs.perform = dirname(products.perform)
    if (products.coord) taskDirs.coord = dirname(products.coord)
    if (okTasks.length) {
      // Preserve project ids from any entry we reused products from so reuse
      // links every participating project to the combined result as well.
      const reusedProjectIds = []
      try {
        const idx = await readIndex(workspaceRoot)
        for (const e of idx.entries) {
          if (e.status === 'ok' && e.outDir && Object.values(foundDirs ?? {}).some((d) => resolveCatalogPathLocal(workspaceRoot, e.outDir) === resolve(d))) {
            for (const pid of e.projectIds ?? []) reusedProjectIds.push(pid)
          }
        }
      } catch {}
      // Persist fingerprints computed from the exact signals the products
      // actually read, so fresh-separation runs and later stem-reusing runs
      // produce identical cache keys.
      const finalFingerprints = computeFinalFingerprints({
        initialFingerprints, okTasks, products, foundDirs, remainingTasks, resultOutDir, scoreDir, planVocal, language, lyrics, triple, scorePath, scoreTracks, sourceList, args, pathsForModels, sourceSha,
      })
      await recordIndexEntry(workspaceRoot, {
        id: `entry-${shortId(resultOutDir, 16)}-${Date.now().toString(36)}`,
        runKey: `run:${resultOutDir}:${Date.now()}:${Math.random().toString(36).slice(2, 7)}`,
        status: 'ok',
        tasks: okTasks,
        category: jobCategoryOf(okTasks),
        outDir: resultOutDir,
        dir: resultOutDir,
        taskDirs,
        earsJob: handoff?.earsJob ?? null,
        projectIds: [...new Set([...(linkedProjectId ? [linkedProjectId] : []), ...(described?.project?.id ? [described.project.id] : [])])],
        linkedProjectIds: [...new Set([
          ...(linkedProjectId ? [linkedProjectId] : []),
          ...(explicitProject ? [explicitProject.projectId] : []),
          ...(described?.project?.id ? [described.project.id] : []),
          ...reusedProjectIds,
        ])],
        source: coordOnly && !input
          ? null
          : (sourcePath || musicSource
            ? { path: sourcePath || musicSource, name: basename(sourcePath || musicSource), sha256: fileSha256(sourcePath || musicSource) }
            : null),
        analysisSha256: result.analysis?.sha256 ?? null,
        analysisPath: result.analysis?.path ?? null,
        scorePath: scorePath ?? null,
        scoreSha256: scorePath ? fileSha256(scorePath) : null,
        fingerprints: Object.fromEntries(okTasks.map((task) => [task, finalFingerprints[task]]).filter(([, v]) => Boolean(v))),
      }).catch(() => {})
      const linkIds = [...new Set([
        ...(linkedProjectId ? [linkedProjectId] : []),
        ...(explicitProject ? [explicitProject.projectId] : []),
        ...reusedProjectIds,
      ])]
      for (const pid of linkIds) {
        if (sourceSha) await recordSourceProjectLink(workspaceRoot, { projectId: pid, sourcePath: sourcePath || musicSource, sourceSha256: sourceSha }).catch(() => {})
      }
    }
    let singingNotes = []
    if (!handoff && products.singingNotes && existsSync(products.singingNotes)) {
      try {
        const { readFile } = await import('node:fs/promises')
        singingNotes = JSON.parse(await readFile(products.singingNotes, 'utf8'))
      } catch {
        singingNotes = []
      }
    }

    return {
      ok: true,
      projectId: linkedProjectId ?? described?.project?.id ?? null,
      ...(result.skippedTasks?.length ? {
        skipped: result.skippedTasks.map((entry) => ({
          task: entry.task,
          label: TASK_LABEL[entry.task] ?? entry.task,
          component: entry.component,
          ...(entry.degraded ? { degraded: true } : {}),
          install: `设置页：AnyAudio → 耳朵，按需安装「${COMPONENT_LABEL[entry.component] ?? entry.component}」后可单独重跑 ${entry.task}${entry.degraded ? '（已有和声可用，不需要重新分析才算看到它）' : ''}。`,
        })),
      } : {}),
      input: result.input ? (relative(result.input) ?? result.input) : undefined,
      outDir: display(resultOutDir),
      tasks: sortedTasks,
      durationSec: result.durationSec,
      sampleRate: result.sampleRate,
      language: result.language ?? language,
      // Only the run's own record: no entry means no dictation ran (or the
      // stored transcript predates the engine marker), never a guess.
      transcribe: transcribeSummary(result) ?? undefined,
      wordCount: result.wordCount,
      seconds: result.seconds,
      products: {
        stems: products.stems
          ? { vocal: relative(products.stems.vocal), backing: relative(products.stems.backing), peak: products.stems.peak }
          : undefined,
        analysis: relative(products.analysis),
        words: relative(products.words),
        notes: relative(products.notes),
        score: relative(products.score),
        singingNotes: relative(products.singingNotes),
        report: relative(products.report),
        pitch: relative(products.pitch),
        music: relative(products.music),
        perform: relative(products.perform),
        coord: relative(products.coord),
      },
      score: result.score,
      // Beats, bars, key and the chord under every beat/bar. `null` means no music
      // analysis ran in this job, never an empty answer.
      music: music ?? undefined,
      musicQuery: musicQuery ?? undefined,
      perform: perform ?? undefined,
      performQuery: performQuery ?? undefined,
      coord: coord ?? undefined,
      coordQuery: coordQuery ?? undefined,
      musicSource: described
        ? { kind: 'material', materialId: described.materialId, file: relative(described.file?.path) }
        : undefined,
      missing: result.missing,
      flags: result.flags,
      // earsJob is returned whenever a score exists (or a matching score was reused).
      earsJob: handoff?.earsJob,
      handoff,
      warnings,
      analysis,
      checkup: summarizeCheckup(checkup),
      timings: result.timings,
      reuse: result.reuse,
      retry,
      // The four-field notes anyaudio_sing takes, unchanged: [startSec, durSec, midi, lyric].
      // Only filled when no reference can be made (custom outDir outside the workspace ears folder).
      notes: handoff ? [] : singingNotes,
      notesNote: handoff
        ? `谱面引用 earsJob="${handoff.earsJob}"，共 ${handoff.notes} 个音，可用于 anyaudio_sing。`
        : products.score
          ? `谱面文件：${relative(products.score)}；可直接把 notes 传给 anyaudio_sing。`
          : undefined,
      installHint: describeInstall(status).length
        ? `未安装的耳朵组件：${describeInstall(status).join('、')}（设置页 AnyAudio → 耳朵）`
        : undefined,
      workspaceRoot,
    }
  },
})

export function registerEarsTool(ctx) {
  return ctx.tools.register(earsToolDefinition)
}

function scoreFingerprintKey(fingerprint) {
  return String(fingerprint).slice(0, 10)
}

const readJsonSafeSync = readJsonSyncSafe

function jobCategoryOf(tasks) {
  return tasks.length === 1 ? tasks[0] : (tasks.join('+').length <= 60 ? tasks.join('+') : `${tasks[0]}+${tasks.length - 1}项`)
}

function freshVersionDir(baseDir, requestKey) {
  let candidate = `${baseDir}-${String(requestKey || '').slice(0, 10)}-${Date.now().toString(36).slice(-4)}`
  let suffix = 2
  while (existsSync(join(candidate, 'checkup.json'))) {
    candidate = `${baseDir}-${String(requestKey || '').slice(0, 8)}-r${suffix}`
    suffix++
  }
  return candidate
}

function defaultJobDirHelper({ workspaceRoot, projectId, sourcePath, tasks, fingerprintKey, partLabel, checkupOnly, coordOnly, hasExplicitSources }) {
  const scope = {
    projectId,
    project: null,
    partLabel: partLabel || 'mix',
  }
  if (projectId && existsSync(join(workspaceRoot, '.anyaudio', 'projects', projectId, 'project.json'))) {
    try {
      const doc = JSON.parse(readFileSync(join(workspaceRoot, '.anyaudio', 'projects', projectId, 'project.json'), 'utf8'))
      scope.project = doc
    } catch {}
  }
  // Shared song analyses (sources folder) vs project-bound analyses:
  // - explicit sources belonging to one project -> projects/<name-id>/coord/<labels-version>
  // - project checkup / material music -> projects/<name-id>/<category>/<part-version>
  // - external song given projectId only -> sources/<song-name-id>/... (shared)
  // - unowned cross-project/external comparisons -> temp/ or sources/
  const placement = projectId
    ? 'projects'
    : (coordOnly && hasExplicitSources ? 'temp' : 'sources')
  const label = partLabel && placement === 'projects'
    ? partLabel
    : (sourcePath ? basename(sourcePath).replace(/\.[^.]+$/, '') : 'job')
  const performPart = tasks.includes('perform') ? partLabel : null
  return defaultJobDir({
    workspaceRoot, scope: { ...scope, partLabel: label }, tasks, fingerprintKey,
    placement,
    sourceLabel: label,
    partLabel: performPart,
    sourceKey: placement === 'sources' && !projectId
      ? `song:${hashFileKey(sourcePath) ?? resolve(sourcePath ?? 'x')}`
      : `${sourcePath ? resolve(sourcePath) : ''}:${projectId ?? ''}:${label}`,
  })
}

function resolveCatalogPathLocal(workspaceRoot, p) {
  return isAbsolute(p) ? resolve(p) : resolve(workspaceRoot, p)
}

async function materialLabelForPathInProject(workspaceRoot, projectId, path) {
  if (!path || !projectId) return null
  try {
    const { readMaterialIndex } = await import('../project/store.js')
    const ix = await readMaterialIndex(workspaceRoot, projectId)
    const norm = resolve(path).toLowerCase()
    const hit = (ix.materials ?? []).find((m) => join(workspaceRoot, '.anyaudio', 'projects', projectId, 'materials', basename(m.file)).replace(/\\/g, '/').toLowerCase() === norm.replace(/\\/g, '/'))
    return hit ? (hit.label || hit.file || null) : null
  } catch {
    return null
  }
}

function hashFileKey(path) {
  try { return fileSha256(path)?.slice(0, 16) ?? null } catch { return null }
}

function computeFinalFingerprints({ initialFingerprints, okTasks, products, foundDirs, resultOutDir, scoreDir, planVocal, language, lyrics, triple, scorePath, scoreTracks, sourceList, args, pathsForModels, sourceSha }) {
  const finalFingerprints = { ...initialFingerprints.fps }
  const fpOpts = {
    language, lyrics, triple, scorePath, scoreTracks, sources: sourceList,
    lead: Number.isInteger(args.lead) ? args.lead : 0,
    modelPaths: { uvr: pathsForModels.uvr, game: pathsForModels.game, music: pathsForModels.music, transcribeKey: `${language}:${lyrics ? 'lyrics' : 'no-lyrics'}` },
  }
  const transcribeDirForMeta = (foundDirs.transcribe && existsSync(join(foundDirs.transcribe, 'words.meta.json')))
    ? foundDirs.transcribe : resultOutDir
  const wordsMetaForFp = readJsonSyncSafe(join(transcribeDirForMeta, 'words.meta.json'))
  const scoreReportForFp = scoreDir && existsSync(join(scoreDir, 'report.json')) ? readJsonSyncSafe(join(scoreDir, 'report.json')) : null
  const scoreDocForFp = products.score && existsSync(products.score) ? readJsonSyncSafe(products.score) : null
  const actualVoiceKind = wordsMetaForFp?.analysis?.kind ?? scoreReportForFp?.analysis?.kind ?? scoreDocForFp?.meta?.analysis?.kind
    ?? (planVocal ? 'vocal' : 'mix')
  const actualVocalSha = (wordsMetaForFp?.analysis?.kind === 'vocal' ? wordsMetaForFp.analysis.sha256 : null)
    || (scoreReportForFp?.analysis?.kind === 'vocal' ? scoreReportForFp.analysis.sha256 : null)
    || (scoreDocForFp?.meta?.analysis?.kind === 'vocal' ? scoreDocForFp.meta.analysis.sha256 : null)
  const isVocalSignal = actualVoiceKind === 'vocal' && Boolean(actualVocalSha)
  if (okTasks.includes('transcribe')) {
    finalFingerprints.transcribe = buildTaskFingerprints({
      ...fpOpts, tasks: ['transcribe'], sourceSha256: sourceSha,
      vocalSha: isVocalSignal ? actualVocalSha : null,
    }).fps.transcribe
  }
  if (okTasks.includes('score')) {
    finalFingerprints.score = buildTaskFingerprints({
      ...fpOpts, tasks: ['score'], sourceSha256: sourceSha,
      vocalSha: isVocalSignal ? actualVocalSha : null,
    }).fps.score
  }
  if (okTasks.includes('music')) {
    const mDet = readMusicDetail(products.music ? dirname(products.music) : resultOutDir)
    if (mDet?.source?.kind === 'backing' && mDet.source.sha256) {
      finalFingerprints.music = buildTaskFingerprints({ ...fpOpts, tasks: ['music'], sourceSha256: sourceSha, backingSha: mDet.source.sha256 }).fps.music
    } else if (mDet?.source?.kind === 'input') {
      finalFingerprints.music = buildTaskFingerprints({ ...fpOpts, tasks: ['music'], sourceSha256: sourceSha }).fps.music
    }
  }
  if (okTasks.includes('perform')) {
    const pfPath = products.perform ?? join(resultOutDir, 'perform.json')
    const pfDet = readJsonSyncSafe(pfPath)
    if (pfDet?.audio?.path) {
      const absA = isAbsolute(pfDet.audio.path) ? pfDet.audio.path : resolve(dirname(pfPath), pfDet.audio.path)
      const aSha = fileSha256(absA)
      if (aSha) {
        finalFingerprints.perform = buildTaskFingerprints({
          ...fpOpts, tasks: ['perform'], sourceSha256: sourceSha,
          backingSha: pfDet.audio.kind === 'backing' ? aSha : null,
        }).fps.perform
      }
    }
  }
  return finalFingerprints
}

function combineReusedResults({ workspaceRoot, source, outDir, sortedTasks, foundDirs, language, planVocal = false, planBacking = false }) {
  const taskDirs = Object.fromEntries(Object.entries(foundDirs))
  const merged = resolveWorkerReuse({ tasks: sortedTasks, foundDirs: taskDirs, workspaceRoot })
  const products = {}
  for (const [k, v] of Object.entries(merged.reusedProducts)) {
    if (!k.startsWith('__')) products[k] = v
  }
  const transcribeDoc = merged.reusedProducts.__transcribeInfo
  const signalKind = planVocal || taskDirs.separate ? (planVocal ? 'vocal' : (planBacking && taskDirs.separate ? 'vocal' : 'mix')) : 'mix'
  const sepDir = taskDirs.separate
  return {
    ok: true,
    __synthetic: true,
    input: source,
    outDir,
    tasks: sortedTasks,
    products,
    seconds: 0,
    timings: {},
    language: transcribeDoc?.language ?? language,
    wordCount: transcribeDoc?.words?.length ?? undefined,
    transcribe: transcribeDoc?.transcribe ? { ...transcribeDoc.transcribe } : undefined,
    analysis: products.score || products.words
      ? {
        kind: signalKind, path: signalKind === 'vocal' && sepDir ? join(sepDir, 'stems', 'vocal.wav') : source,
        reused: Boolean(sepDir && signalKind === 'vocal'), origin: 'reuse', modelChanged: null,
      }
      : undefined,
    score: products.score ? (() => {
      const doc = readJsonSafeSync(products.score)
      return doc ? { notes: doc.notes?.length ?? 0, phrases: doc.review?.length ?? 0, words: doc.meta?.words ?? 0, matched: doc.meta?.matched ?? 0, missing: 0, flags: 0 } : undefined
    })() : undefined,
    reuse: { separation: sepDir ? 'reused-separation' : 'none', words: products.words ? 'reused' : 'none', shared: true },
  }
}

export const __earsToolTest = {
  describeInstall, transcribeSummary, jobDirFor, timingLine, failureMessage, SEPARATION_REASON, defaultJobDirHelper, combineReusedResults,
}

export { TASK_LABEL, describeInstall }
