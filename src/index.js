import { readFile } from 'node:fs/promises'
import { onConfigChange, readConfig, readConfigSync } from './config.js'
import { registerAnyAudioRoutes } from './host/routes.js'
import { registerTimelineExpansion } from './host/timeline-ref.js'
import { registerAllTools, TOOL_REGISTRARS } from './tools/index.js'
import { setCredentialResolver } from './tools/tts.js'
import { setTtsHostServices } from './audio/tts-providers.js'
import { setSfxHostServices } from './tools/sfx.js'
import { setWorkingDirectoryService } from './tools/shared.js'

// 存储根：默认 ~/.dsh/anyaudio（历史位置）。ANYAUDIO_HOME 在两个宿主里语义相同——
// 设了就覆盖默认值；WorkBuddy 版在进程启动前设置它，DSH 不设，因此老用户无感。

export const name = 'any-audio'
// Only `tools` is required: a missing attachments or llm service must degrade
// the waveform picture to "no picture", never stop the plugin from loading. Both
// are picked up lazily below, where absence is already handled.
export const inject = ['tools']

const SKILL_NAME = 'anyaudio'
const SKILL_SOURCE = 'any-audio'
const SKILL_DESCRIPTION =
  'AnyAudio 音频创作与编辑指南。制作歌曲、翻唱、配乐、配音、有声书、音效、视频声音或修改工程时，查阅对应场景的工作流程、创作判断、交付检查与原创/重编曲的成品核查（音乐分析、谱面演奏核查、声部协调与复查）。单独查询音源、分轨、听写、识谱或体检可直接按工具说明操作。'

// Only enabled capabilities appear here. Parameters belong to the tools,
// cross-tool decisions and examples to the shared guide.
const PROMPT_LINE = {
  sources: '- anyaudio_sources — inspect available sound banks, instruments and presets. Install only with explicit permission.',
  music: '- anyaudio_music — render instrumental scores into project clips, optionally as separate stems.',
  tts: '- anyaudio_tts — spoken audio. Engine and voice come from what the user configured in Settings → AnyAudio. Always leave provider and voice out unless the person asked for a change.',
  sing: '- anyaudio_sing — synthesise editable vocals from notes or an existing score reference.',
  sfx: '- anyaudio_sfx — find, inspect and place recorded or synthesised effects.',
  ears: '- anyaudio_ears — analyse local audio. Separate vocals and backing, transcribe timed words, extract a vocal score, or find beats, bars, chords and key for a time range. Each result can stand alone. perform checks a score against audio, coord compares parts. Before re-running heavy analysis in a new session, query tasks:["history"] with projectId or input to reuse valid results and earsJob references (projectId links a call to a project without replacing audio input; refresh:true forces recomputation on analysis runs). checkup is Agent-run only (no clip-bay button/panel) and measures levels only; it does not replace these checks before export.',
  project: '- anyaudio_project — create, read, edit and render multitrack projects.',
}

const PROMPT_HEAD = 'AnyAudio supports audio analysis, creation and editing. Use only tools on your list. Treat absent tools as switched off. Skip them without probing files, source or settings.'
const PROMPT_TAIL = `For production or edits, consult the "anyaudio" skill. For analysis alone return the requested results without creating a project.
For a new production create an editable project first. Keep every line of one voice together, never one track per sentence and never one track for everything.
Use mode:"read" before editing. Change only the range requested. There is no undo for agent edits. Never overwrite or delete a material to fix a mix.
Change the balance with clip gain, not by rendering the material again. Avoid re-generating a whole score for a level change.
Use project render for final audio or video, no direct ffmpeg assembly. Do not re-normalise after the first export.
For original music or a rearrangement, generate and export, then before delivering the finished result to the user, check the actual audio: analyse it for tempo and harmony with anyaudio_ears music, run perform against earScore (a mix against the whole score, each real stem against its own part if stems were kept) and coord between real stems (only when separate stems exist; say so when they do not), resolve doubts and re-check after changes. Do not blame flagged pitches or clashes on overtones without evidence; verify, correct misattributed analysis, and re-check. checkup measures levels only and does not replace those checks. If a model is missing or music is degraded to fixed-window harmony, say which check did not run or lacked beats and keep the others. Follow the anyaudio skill for the full pre-delivery workflow.
When creating video, plan sound unless silence was requested or finished audio is already supplied. Preserve the source video.`

/**
 * Build the prompt section text for the current tool switches.
 *
 * This MUST stay synchronous. DSH calls a section's `text` function while it
 * assembles a request and reads the return value directly — it does not await
 * it. An async function here hands the harness a Promise, and its first
 * `text.indexOf(...)` throws, which breaks request assembly for every
 * conversation, not just this one. `readConfigSync` keeps that contract while
 * still honouring the switches.
 */
function promptSectionText() {
  const enabled = { sources: true, music: true, tts: true, sing: true, sfx: true, ears: true, project: true }
  try {
    const { config } = readConfigSync()
    for (const id of Object.keys(enabled)) {
      if (id !== 'project' && config.tools?.[id] === false) enabled[id] = false
    }
  } catch {
    // Reading must never break the prompt; fall back to showing everything.
  }
  return [PROMPT_HEAD, ...Object.keys(PROMPT_LINE)
    .filter((id) => enabled[id])
    .map((id) => PROMPT_LINE[id]), PROMPT_TAIL].join('\n')
}

function safeGet(ctx, service) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(service) : undefined
  } catch {
    return undefined
  }
}

async function installSkill(ctx, log) {
  const skills = safeGet(ctx, 'skills')
  if (!skills || typeof skills.register !== 'function') {
    log('skills service unavailable; the anyaudio skill was not registered')
    return
  }
  try {
    const content = await readFile(new URL('./skills/anyaudio.md', import.meta.url), 'utf8')
    skills.register({
      name: SKILL_NAME,
      description: SKILL_DESCRIPTION,
      whenToUse: SKILL_DESCRIPTION,
      source: SKILL_SOURCE,
      content,
      provider: 'any-audio',
    })
    log(`registered skill "${SKILL_NAME}"`)
  } catch (error) {
    log(`skill registration failed for ${SKILL_NAME}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function installPromptSection(ctx, log) {
  const systemPrompt = safeGet(ctx, 'systemPrompt')
  if (!systemPrompt || typeof systemPrompt.section !== 'function') {
    log('systemPrompt service unavailable; the AnyAudio hint was not added')
    return
  }
  try {
    systemPrompt.section({ name: 'any-audio', order: 2050, text: promptSectionText })
    log('added AnyAudio hint to the system prompt')
  } catch (error) {
    log(`system prompt section failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export function apply(ctx, config = {}) {
  const options = { tools: true, skill: true, prompt: true, routes: true, timeline: true, ...config }
  const log = (message) => {
    try {
      ctx.logger?.info?.(`[any-audio] ${message}`)
    } catch {
      // logging must never break plugin loading
    }
  }

  try {
    setWorkingDirectoryService(safeGet(ctx, 'workingDirectory'))
    setSfxHostServices({
      attachments: safeGet(ctx, 'attachments'),
      llm: safeGet(ctx, 'llm'),
    })
    if (typeof ctx.inject === 'function') {
      try {
        ctx.inject(['workingDirectory'], (sctx) => setWorkingDirectoryService(sctx.workingDirectory))
      } catch {
        // the direct lookup above stays as the fallback
      }
      try {
        ctx.inject(['attachments', 'llm'], (sctx) => setSfxHostServices({
          attachments: sctx.attachments,
          llm: sctx.llm,
        }))
      } catch {
        // the direct lookup above stays as the fallback
      }
    }
    if (options.tools) {
      const registry = registerAllTools(ctx, log)
      log(`registered tools: ${registry.count} of ${TOOL_REGISTRARS.length}`)
      const stopWatching = onConfigChange(() => {
        const { added, removed } = registry.sync()
        if (added || removed) log(`tool switches changed: +${added} -${removed}, now ${registry.active().join(', ')}`)
      })
      if (typeof ctx.effect === 'function') {
        try {
          ctx.effect(() => () => {
            stopWatching()
            registry.dispose()
          }, 'any-audio: tool switches')
        } catch {
          // Without the effect the host still owns the registrations on unload.
        }
      }
    }
    if (options.skill) void installSkill(ctx, log)
    if (options.prompt) installPromptSection(ctx, log)
    if (options.timeline) {
      try {
        registerTimelineExpansion(ctx, log)
      } catch (error) {
        log(`timeline reference hook failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (options.routes) {
      try {
        if (typeof ctx.inject === 'function') {
          try {
            ctx.inject(['webServer'], (sctx) => registerAnyAudioRoutes(sctx, { log }))
            log('settings bridge waits for the web server')
          } catch {
            const { dispose } = registerAnyAudioRoutes(ctx, { log })
            if (typeof ctx.effect === 'function' && typeof dispose === 'function') ctx.effect(() => dispose, 'any-audio: settings routes')
          }
        } else {
          const { dispose } = registerAnyAudioRoutes(ctx, { log })
          if (typeof ctx.effect === 'function' && typeof dispose === 'function') ctx.effect(() => dispose, 'any-audio: settings routes')
        }
        setTtsHostServices({ supportedProviders: null })
        setCredentialResolver(async (ref) => {
          const credentials = safeGet(ctx, 'credentials')
          if (!credentials?.resolve) return null
          return credentials.resolve(ref)
        })
      } catch (error) {
        log(`settings bridge failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  } catch (error) {
    log(`plugin setup failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export { SKILL_DESCRIPTION, SKILL_NAME }
