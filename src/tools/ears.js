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
import { basename, isAbsolute, join, resolve } from 'node:path'
import { readConfig } from '../config.js'
import { EARS_TASKS, runEarsJob } from '../audio/ears-process.js'
import { earsStatus } from '../audio/ears-install.js'
import { runCheckup, CheckupError } from '../audio/ears-checkup.js'
import { earsJobNameOfDir, loadEarsScore, summarizeEarsScore } from '../audio/ears-score-ref.js'
import { findFfmpeg, finalizeTool, relativeToWorkspace, textRenderer, workspaceRootOf } from './shared.js'

// The three model tasks stay exactly as they were; the check-up is a fourth
// entry that needs no model at all. Listing it separately keeps the default
// (all three) unchanged for every existing caller.
const CHECKUP_TASK = 'checkup'
const ALL_TASKS = [...EARS_TASKS, CHECKUP_TASK]

const TASK_LABEL = {
  separate: '人声与其余声音分轨',
  transcribe: '听写（带时间）',
  score: '识谱与挂词',
  checkup: '声音体检',
}
const STEP_LABEL = {
  fingerprint: '核验',
  separate: '分轨',
  decode: '读音频',
  transcribe: '听写',
  score: '识谱',
}
const BASE_LABEL = '耳朵基础环境'
const COMPONENT_LABEL = {
  base: BASE_LABEL,
  separate: '分轨',
  transcribe: '英文听写（Whisper Medium）',
  'transcribe-zh': '中文听写（FunASR）',
  score: '识谱',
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
let jobRunner = (options) => runEarsJob(options)
export function setEarsJobRunner(fn) {
  jobRunner = typeof fn === 'function' ? fn : ((options) => runEarsJob(options))
}

function describeInstall(status) {
  const missing = []
  if (!status?.base?.installed) missing.push(BASE_LABEL)
  for (const component of status?.components ?? []) {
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

function listArgs(value) {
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

function checkupLines(checkup) {
  const lines = []
  const metric = (value, unit = '') => (value === null || value === undefined ? '—' : `${value}${unit}`)
  const origin = checkup.timeOrigin === 'project' ? '工程秒' : '文件秒'
  lines.push(`声音体检：${checkup.label}`)
  lines.push(`分析范围：${checkup.range.fromSec}s – ${checkup.range.toSec}s（${origin}；${checkup.timeOriginLabel}）`)
  lines.push(`响度：${metric(checkup.loudness.integratedLufs, ' LUFS')}（ITU-R BS.1770-4；最响 100 毫秒 ${metric(checkup.loudness.shortTermMaxLufs, ' LUFS')} @ ${checkup.loudness.shortTermMaxAtSec}s）；RMS 仅作参考 ${metric(checkup.rmsDb, ' dBFS')}`)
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
    lines.push(`耳朵缺少${COMPONENT_LABEL[component] ?? '需要的组件'}，这次没有开始。`)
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
    'Analyse local audio. Choose tasks independently or combine them in order: separate (vocal and backing stems), transcribe (timed words), score (vocal notes with lyrics, phrase boundaries and alignment flags), checkup (levels, loudness, clipping, silence, spikes, channels, plus an A/B comparison). Results are local files and timing data. No project or voicebank is required. ' +
    'For a vocal score from a mixed song run all three. For a dry vocal use transcribe + score. For dialogue or timed words use transcribe only. For stems alone use separate. ' +
    'checkup is the only task that takes a saved project: pass project:"<id>" with optional tracks, clips, materials (the original file), range (seconds) and compareWith (a second file, material or project) to hear the committed arrangement, a single clip, or just 34–36 s. It renders the saved project.json, so trims, offsets, speed, effects, mute and solo are included; an unsaved draft is reported, never substituted. It needs no model and never edits the project. Loudness is LUFS (ITU-R BS.1770-4), reported apart from RMS; every doubt comes with a time to re-listen. ' +
    'Use language:"zh" for Chinese or "en" for English, "auto" if unknown. Chinese is read by FunASR and English by Whisper Medium. A leftover Whisper small is a compatibility fallback. The result identifies the engine that actually read the words. The upgrade hint applies only when the old small ran. ' +
    'Default workspace jobs return product paths and, for a score, earsJob and a compact handoff with note ranges, unmatched words and warnings. The reference is accepted by anyaudio_sing. Check analysis for the actual signal used. To retry the same input pass retry.outDir as outDir; for a follow-up about a narrower range, pass that outDir too and the stored check-up answers without rendering again. Missing components are named under Settings → AnyAudio → 耳朵. Never download models yourself.',
  parameters: {
    type: 'object',
    properties: {
      input: {
        type: 'string',
        description: 'Local audio to listen to: absolute path, or a path relative to the workspace. Not needed for a project check-up.',
      },
      project: {
        type: 'string',
        description:
          'Saved project id for a check-up (from anyaudio_project read). Analyses the committed project.json by rendering it, '
          + 'so clip trims, offsets, speed/pitch effects, chains, mute and solo apply. Only the checkup task accepts a project.',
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
          'One project material id, to hear the original file as it came in: no trim, gain, fades or effects. '
          + 'Use this to compare an original against the processed clip. Give only one.',
      },
      range: {
        type: 'object',
        description:
          'Only listen to part of it: {"startSec":34,"endSec":36}. Times are project seconds for a project and file seconds for a file; '
          + 'the answer states which origin was used.',
        properties: {
          startSec: { type: 'number' },
          endSec: { type: 'number' },
        },
        required: ['startSec', 'endSec'],
      },
      compareWith: {
        type: 'object',
        description:
          'A second version to compare against the input/project: another file, another saved project, or one of its materials, with its own optional range. '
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
          'Default: the three model tasks in order. For a mixed song select separate alone for stems or all three for a vocal score. '
          + 'A dry vocal needs transcribe + score. Dialogue needs transcribe only. Selecting score alone runs transcription as needed. '
          + 'checkup measures levels without any model and may be combined with the others when the input is a file.',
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
      outDir: {
        type: 'string',
        description:
          'Job folder. Omit to start a new job under .anyaudio/ears/<name>-<timestamp>; pass the previous answer\'s retry.outDir ' +
          'to retry that same task and reuse the already separated vocal (finished stages are reused, with no second separation). ' +
          'This is also how to confirm which vocal the score came from; a retry that omits it starts a new job.',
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
        input: { type: 'string' },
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
        earsJob: { type: 'string', description: 'Job folder name to pass to anyaudio_sing as earsJob (present when the job sits under .anyaudio/ears/).' },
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
        checkup: {
          oneOf: [{ type: 'object', additionalProperties: true }, { type: 'null' }],
          description:
            'Sound check-up: what was analysed (saved project, clip, tracks, range, time origin), loudness in LUFS with RMS kept separate, '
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
        installHint: { type: 'string' },
        workspaceRoot: { type: 'string' },
      },
    },
    render: textRenderer((args, value) => {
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
      if (value.earsJob) {
        lines.push(`谱面引用 earsJob="${value.earsJob}"，共 ${value.handoff?.notes ?? 0} 个音。如需演唱，anyaudio_sing 可直接引用，不要手抄音符。`)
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
    if (!input && !projectRef) {
      throw new Error('anyaudio_ears 需要 input（本地音频文件路径）、project（已保存工程 id）或 materials（工程素材 id）之一。')
    }
    const sourcePath = input ? (isAbsolute(input) ? input : resolve(workspaceRoot, input)) : ''

    const requested = Array.isArray(args.tasks) && args.tasks.length
      ? args.tasks.filter((task) => ALL_TASKS.includes(task))
      : [...EARS_TASKS]
    if (requested.length === 0) {
      throw new Error(`anyaudio_ears: "tasks" 需要一个以上：${ALL_TASKS.join(', ')}`)
    }
    const wantsCheckup = requested.includes(CHECKUP_TASK)
    const tasks = requested.filter((task) => EARS_TASKS.includes(task))
    if (projectRef && tasks.length) {
      throw new Error(
        '工程只能做体检：带 project 时 tasks 只能是 ["checkup"]。分轨、听写、识谱需要具体音频，请用 input 指定素材文件。',
      )
    }
    if (!input && tasks.length) {
      throw new Error('anyaudio_ears 需要 input（本地音频文件路径）才能分轨、听写或识谱。')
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
    const ffmpeg = findFfmpeg()

    const checkupOnly = wantsCheckup && sortedTasks.length === 0
    // The folder is decided here so a failure can name the folder to retry in.
    const jobDir = jobDirFor(workspaceRoot, sourcePath || projectRef, args.outDir, { suffix: checkupOnly ? '-check' : '' })

    let checkup = null
    if (wantsCheckup) {
      try {
        checkup = await runCheckup({
          workspaceRoot,
          input: sourcePath,
          project: projectRef || undefined,
          compareWith: compareArgs(args.compareWith),
          range: rangeArgs(args.range),
          tracks: listArgs(args.tracks),
          clips: listArgs(args.clips),
          materials: listArgs(args.materials),
          ffmpeg,
          jobDir,
          // A follow-up naming the same folder may be answered from the stored
          // measurement instead of rendering the project again.
          reuseDir: checkupOnly && args.outDir ? jobDir : null,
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

    if (checkupOnly) {
      const shown = (path) => displayPath(workspaceRoot, path)
      return {
        ok: true,
        project: projectRef || null,
        input: sourcePath ? relativeToWorkspace(workspaceRoot, sourcePath) : undefined,
        outDir: shown(checkup.outDir),
        tasks: [CHECKUP_TASK],
        seconds: checkup.seconds,
        checkup: summarizeCheckup(checkup),
        warnings: checkup.warnings ?? [],
        retry: {
          outDir: shown(checkup.outDir),
          separated: false,
          note: '追问更小的区间：把 outDir 原样传回并带 range，已存下的体检结果会直接回答，不重新渲染。',
        },
        workspaceRoot,
      }
    }

    let result
    try {
      result = await jobRunner({
        input: sourcePath,
        outDir: jobDir,
        tasks: sortedTasks,
        language,
        lyrics: typeof args.lyrics === 'string' ? args.lyrics : '',
        triple: Boolean(args.triple),
        ffmpeg: ffmpeg?.command ?? 'ffmpeg',
        workspaceRoot,
      })
    } catch (error) {
      const vocalPath = join(jobDir, 'stems', 'vocal.wav')
      const failure = new Error(failureMessage({
        error,
        status,
        outDir: jobDir,
        workspaceRoot,
        separated: existsSync(vocalPath),
        vocalPath,
        workerFailure: readWorkerFailure(jobDir, error),
      }))
      // The message is rewritten for a person to read, but a host still needs to
      // tell "a component is missing" from "this job failed", so the engine's
      // code rides along.
      if (error?.code) failure.code = error.code
      throw failure
    }

    const products = result.products ?? {}
    const resultOutDir = result.outDir ?? jobDir
    const relative = (path) => (path ? relativeToWorkspace(workspaceRoot, path) : undefined)
    const display = (path) => displayPath(workspaceRoot, path)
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
    if (analysis?.kind === 'mix' && !sortedTasks.includes('separate')) {
      warnings.push('本次没有分轨，听写/识谱读的是原曲；如果源文件是混合歌曲、要抓主唱，建议先分轨，再带同一个 outDir 重试。')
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
    const jobName = result.outDir ? earsJobNameOfDir(workspaceRoot, result.outDir) : null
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
      input: relative(result.input) ?? result.input,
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
      },
      score: result.score,
      missing: result.missing,
      flags: result.flags,
      // A handoff reference replaces the note list on purpose: copying a whole
      // score by hand is what loses the phrase boundaries.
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

export const __earsToolTest = {
  describeInstall, transcribeSummary, jobDirFor, timingLine, failureMessage, SEPARATION_REASON,
}

export { TASK_LABEL, describeInstall }
