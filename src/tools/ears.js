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
import { earsJobNameOfDir, loadEarsScore, summarizeEarsScore } from '../audio/ears-score-ref.js'
import { findFfmpeg, finalizeTool, relativeToWorkspace, textRenderer, workspaceRootOf } from './shared.js'

const TASK_LABEL = {
  separate: '人声与其余声音分轨',
  transcribe: '听写（带时间）',
  score: '识谱与挂词',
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
function jobDirFor(workspaceRoot, source, requested) {
  const value = typeof requested === 'string' ? requested.trim() : ''
  if (value) return isAbsolute(value) ? value : resolve(workspaceRoot, value)
  const stem = basename(source).replace(/\.[^.]+$/, '') || 'job'
  return join(workspaceRoot, '.anyaudio', 'ears', `${stem}-${Date.now()}`)
}

function displayPath(workspaceRoot, path) {
  return path ? relativeToWorkspace(workspaceRoot, path) ?? path : undefined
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
    'Listen to local audio and return what can be worked with: separated stems, timed words, and a singable score with lyrics. ' +
    'Use it whenever the person wants to cover a song, pull a vocal and backing out of a mix, get timed words, or turn a recording into a score — ' +
    'they only need to say the wish; there is no need to name this tool or pick the tasks yourself. ' +
    'Choose tasks by what the input is: a mixed song → separate + transcribe + score; a dry vocal or a recording the person supplied → ' +
    'transcribe + score (skip separate, which would only hurt an already-clean voice); dialogue, an audiobook or a word check → transcribe only. ' +
    'Default to all three only for a mixed song. ' +
    'Pass language:"zh" for Chinese and "en" for English; use "auto" only when the language is genuinely unknown, because a short clip is where detection guesses wrong. ' +
    'Chinese is read by FunASR and English by Whisper Medium — the accepted engines; a leftover Whisper small can still produce words but is only a compatibility fallback, ' +
    'so say it is not the accepted setup and point to Settings → AnyAudio → 耳朵 to install the language needed. ' +
    'Pass "lyrics" when the person already knows the words: it is the fallback when no transcript can be produced (timing is then estimated and the report says so). ' +
    'With a transcript the transcript wins because it is what was actually sung, and a difference from the supplied lyrics is a doubt to report — ' +
    'the lyrics string is not automatically the correction. ' +
    'Everything is local; audio is never uploaded. Products are written under .anyaudio/ears/<job>/ and returned as paths: ' +
    'vocal.wav, backing.wav, words.json, notes.json, score.json (notes as {start,dur,midi,lyric}), singing_notes.json and report.json. ' +
    'When the job is written under the workspace\'s .anyaudio/ears/<job> (the default), the answer carries earsJob plus a compact per-phrase review handoff ' +
    'instead of a note list: note index range and text per phrase, words that found no note, flags, and the engine\'s own review operations. ' +
    'Pass earsJob straight to anyaudio_sing and keep lyric fixes to lyricEdits; copying 277 notes by hand is how a phrase-split score ends up sung as one segment. ' +
    'Treat that handoff as review evidence, not as a certificate: you may check homophones, phrase starts and missing words, but change a lyric only when the transcript, ' +
    'the person\'s lyric line or the report itself supports that exact character at that note. Change only the lyric of notes inside that phrase — never pitch, start, ' +
    'duration or sustains, never add a note, and never move a word across a phrase. If a missing word has no free note in its phrase, leave it as a doubt and say so. ' +
    'Do not present a guessed character as a correction, and do not claim the lyrics are all right. ' +
    'If the person supplied their own recording, treat that recording as the performance and analyse it, rather than a re-synthesised stand-in. ' +
    'For a named song with no recording, look up its real score before singing instead of inventing the melody. ' +
    'The returned four-field notes (legacy/custom outDir only) are exactly what anyaudio_sing accepts, and the score is what a roll window edits. ' +
    'Every answer says which signal was actually analysed (the separated vocal or the original mix), whether that vocal was reused, and how long each step took. ' +
    'It also reports the engine that actually read the words (FunASR, Whisper Medium, or the old compatibility small), whether that dictation was carried over from the job, ' +
    'and — only when the old small ran — a plain Chinese hint to install that language\'s dictation. ' +
    'The job folder comes back as retry.outDir: pass it back as outDir to retry the same task without separating again and to confirm which vocal the score came from; ' +
    'a retry that omits it starts a new job. A retry whose stored vocal no longer matches the audio is refused (SEPARATION_STALE) instead of quietly analysing the mix; ' +
    'the failure names the folder to retry in and what to run. ' +
    'This tool never picks a voicebank, never creates tracks and never changes an existing project — that is the caller\'s decision. ' +
    'If a capability is not installed the error names the item and the settings page; install it there and run the tool again — never download models or install packages yourself. ' +
    'Accuracy is honest, not promised: report the missing words and flags it returns instead of claiming the lyrics were all placed. ' +
    'The accepted bar is that each phrase needs only one or two known fixes, not that it is perfect.',
  parameters: {
    type: 'object',
    properties: {
      input: {
        type: 'string',
        description: 'Local audio to listen to: absolute path, or a path relative to the workspace.',
      },
      tasks: {
        type: 'array',
        items: { type: 'string', enum: EARS_TASKS },
        description:
          'What to do, in the fixed order separate → transcribe → score. ' +
          'A mixed song: all three. A dry vocal or the person\'s own recording: transcribe + score, no separate. ' +
          'Dialogue, audiobook or words only: transcribe. separate: vocal/backing stems. ' +
          'transcribe: timed words (Chinese FunASR, English Whisper Medium; old Whisper small is a compatibility fallback). ' +
          'score: notes with lyrics attached (needs transcribe output; it runs transcription itself when tasks only lists score). ' +
          'Default: all three.',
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
    required: ['input'],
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
            'flags and the engine\'s own review operations. No full note list; pass earsJob to anyaudio_sing instead of copying notes.',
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
        lines.push(`交接：anyaudio_sing 传 earsJob="${value.earsJob}"，不要手抄 ${value.handoff?.notes ?? 0} 个音`)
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
    if (!input) throw new Error('anyaudio_ears needs "input": a local audio file path')
    const sourcePath = isAbsolute(input) ? input : resolve(workspaceRoot, input)
    // The folder is decided here so a failure can name the folder to retry in.
    const jobDir = jobDirFor(workspaceRoot, sourcePath, args.outDir)

    const tasks = Array.isArray(args.tasks) && args.tasks.length
      ? args.tasks.filter((task) => EARS_TASKS.includes(task))
      : [...EARS_TASKS]
    if (tasks.length === 0) {
      throw new Error(`anyaudio_ears: "tasks" must contain at least one of ${EARS_TASKS.join(', ')}`)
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
      throw new Error(failureMessage({
        error,
        status,
        outDir: jobDir,
        workspaceRoot,
        separated: existsSync(vocalPath),
        vocalPath,
        workerFailure: readWorkerFailure(jobDir, error),
      }))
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
      timings: result.timings,
      reuse: result.reuse,
      retry,
      // The four-field notes anyaudio_sing takes, unchanged: [startSec, durSec, midi, lyric].
      // Only filled when no reference can be made (custom outDir outside the workspace ears folder).
      notes: handoff ? [] : singingNotes,
      notesNote: handoff
        ? `交接：anyaudio_sing 传 earsJob="${handoff.earsJob}"（要改词只传 lyricEdits），不要手抄 ${handoff.notes} 个音。`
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

export { TASK_LABEL }
