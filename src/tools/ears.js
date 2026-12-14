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
//   transcribe → timed words (one multilingual Whisper for every language)
//   score      → GAME notes + words attached, i.e. a score with lyrics
// A missing capability is reported with the exact settings page to install it
// from; nothing is downloaded behind the person's back.
import { existsSync } from 'node:fs'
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

// Injection point: tests install a fake job runner so the tool's contract can be
// checked without 900 MB of models (same pattern as the singing process factory).
let jobRunner = (options) => runEarsJob(options)
export function setEarsJobRunner(fn) {
  jobRunner = typeof fn === 'function' ? fn : ((options) => runEarsJob(options))
}

function describeInstall(status) {
  const missing = []
  if (!status.base.installed) missing.push('基础环境')
  for (const component of status.components) {
    if (!component.installed) missing.push(component.id)
  }
  return missing
}

export const earsToolDefinition = finalizeTool({
  name: 'anyaudio_ears',
  description:
    'Listen to local audio and return what can be worked with: separated stems, timed words, and a singable score with lyrics. ' +
    'Use it for 翻唱 (mixed song → vocal + backing, then a score the singing tool can sing), for a vocal-only file that needs a score, ' +
    'and for an already-aligned recording that only needs timed words. ' +
    'Tasks are independent: separate / transcribe / score — ask for only what is needed (default: all three). ' +
    'Pass "lyrics" when the person already knows the words; it is used when no transcript is available. ' +
    'Everything is local; audio is never uploaded. Products are written under .anyaudio/ears/<job>/ and returned as paths: ' +
    'vocal.wav, backing.wav, words.json, notes.json, score.json (notes as {start,dur,midi,lyric}), singing_notes.json and report.json. ' +
    'When the job is written under the workspace\'s .anyaudio/ears/<job> (the default), the answer carries earsJob plus a compact ' +
    'per-phrase handoff (note index range per phrase) and no note list: pass earsJob straight to anyaudio_sing instead of copying notes, ' +
    'and keep lyric fixes to lyricEdits. Copying 277 notes by hand is how a phrase-split score ends up sung as one segment. ' +
    'The returned four-field notes (legacy/custom outDir only) are exactly what anyaudio_sing accepts, and the score is what a roll window edits. ' +
    'This tool never picks a voicebank, never creates tracks and never changes an existing project — that is the caller\'s decision. ' +
    'If a capability is not installed the error names the item and the settings page; run the tool again after installing it. ' +
    'Accuracy is honest, not promised: report the missing words and flags it returns instead of claiming the lyrics were all placed.',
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
          'separate: vocal/backing stems. transcribe: timed words. score: notes with lyrics attached (needs transcribe output; ' +
          'it runs transcription itself when tasks only lists score). Default: all three.',
      },
      language: {
        type: 'string',
        enum: ['auto', 'zh', 'en'],
        description: 'Spoken language for transcription. "auto" detects it; pin it when the words are known to be Chinese or English.',
      },
      lyrics: {
        type: 'string',
        description:
          'Known lyrics, when the person supplied them. Only used if no transcript can be produced; timing is then estimated, ' +
          'which the report labels. With a transcript available, the transcript wins (that is what was actually sung).',
      },
      triple: {
        type: 'boolean',
        description: 'Three-pass separation (slower, fewer artefacts in the vocal). Default false: one pass.',
      },
      outDir: {
        type: 'string',
        description: 'Where to write the job products. Default: .anyaudio/ears/<name>-<timestamp> in the workspace.',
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
        wordCount: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        seconds: { type: 'number' },
        products: { type: 'object', additionalProperties: true },
        score: { type: 'object', additionalProperties: true },
        missing: { type: 'array', items: { type: 'object', additionalProperties: true } },
        flags: { type: 'array', items: { type: 'object', additionalProperties: true } },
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
          type: ['object', 'null'],
          description: 'Compact score handoff: note/phrase counts, per-phrase note index ranges, empty phrases and warnings. No full note list.',
        },
        warnings: { type: 'array', items: { type: 'string' } },
        installHint: { type: 'string' },
        workspaceRoot: { type: 'string' },
      },
    },
    render: textRenderer((args, value) => {
      const lines = []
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
        input,
        outDir: args.outDir,
        tasks: sortedTasks,
        language,
        lyrics: typeof args.lyrics === 'string' ? args.lyrics : '',
        triple: Boolean(args.triple),
        ffmpeg: ffmpeg?.command ?? 'ffmpeg',
        workspaceRoot,
      })
    } catch (error) {
      const missing = describeInstall(status)
      const hint = error?.hint
        ? `\n${error.hint}（设置页：AnyAudio → 耳朵）`
        : missing.length
          ? `\n未安装：${missing.join('、')}。设置页：AnyAudio → 耳朵，按需勾选后一键安装。`
          : ''
      throw new Error(`${error.message}${hint}`)
    }

    const products = result.products ?? {}
    const relative = (path) => (path ? relativeToWorkspace(workspaceRoot, path) : undefined)
    const warnings = []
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
      outDir: relative(result.outDir) ?? result.outDir,
      tasks: sortedTasks,
      durationSec: result.durationSec,
      sampleRate: result.sampleRate,
      language: result.language ?? language,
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

export { TASK_LABEL }
