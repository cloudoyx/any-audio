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

const SKILL_NAME = 'anyaudio-scoring'
const SKILL_SOURCE = 'any-audio'
const SKILL_DESCRIPTION =
  'Score and mix music for a clip bay project: SoundFont rendering from note-level scores, arrangement and balance, ducking, and the mixing workflow.'
const SKILL_WHEN_TO_USE =
  'When a task creates or edits a video that needs music, narration or sound effects, or an existing video needs better audio.'

const SKILLS = [
  {
    file: 'anyaudio-scoring.md',
    name: SKILL_NAME,
    description: SKILL_DESCRIPTION,
    whenToUse: SKILL_WHEN_TO_USE,
  },
  {
    file: 'anyaudio-clipbay.md',
    name: 'anyaudio-clipbay',
    description:
      'Build and edit the clip bay project behind audio a person will listen to and may adjust. Music, narration and effects land in a project automatically, one clip per take, so any line or instrument can be re-heard, moved and re-rendered instead of being baked into one file.',
    whenToUse:
      'Whenever a request produces audio a person will listen to and may adjust — narration, music, effects, or a video soundtrack. Build it as a clip bay project instead of loose files, so the result can be opened, heard and edited. Only skip the project for a single finished file that nobody will adjust afterwards.',
  },
  {
    file: 'anyaudio-ears.md',
    name: 'anyaudio-ears',
    description:
      'Listen to audio with anyaudio_ears: separated stems, timed words and a singable score with lyrics, plus the review handoff (what may be fixed with evidence, what must stay a doubt) and what to say when a capability is not installed. Load it before using the ears on a song, a vocal, or a recording that needs timing.',
    whenToUse:
      'When a request needs audio understood rather than produced: separating a mixed song into vocal and backing, timed words for an audiobook or a cover, turning the person\'s own recording into a score, or a score with lyrics to hand to anyaudio_sing. It also says how to review homophones, phrase starts and missing words without guessing, how a cover is mixed to the accepted gain/start/fade/peak, and what to tell the person when the ears environment is missing.',
  },
]

// The skill catalog the model sees renders `description` only — `whenToUse` is
// never shown to it (dsh-tool-skill's renderCatalogEntries takes name+description
// alone). So every rule an Agent has to follow has to live in the description,
// in a tool description, or in this section. Writing it anywhere else is dead
// text.
const PROMPT_LINE = {
  sources: '- anyaudio_sources — inspect/install the sound sources (SoundFont banks today; sample packs and voices later). Run "install" once if no instrument bank is present.',
  music: '- anyaudio_music — note-level score (seconds on the video timeline) → WAV with real instruments, added to the project you name. Prefer this over hand-written numpy/DSP synthesis for music. Tracks may each use a different bank via "source"; "auto" picks the best-scored installed bank.',
  tts: '- anyaudio_tts — narration from text, added to the project you name. The engine and voice come from what the user configured in Settings → AnyAudio; leave provider and voice out unless the person asked for a different engine or voice in this conversation, because passing them overrides that setting. A top-level value applies to every item. Always use this tool for narration in a video: do not run edge-tts, ttsmaker or any other Python/node TTS library yourself, because that bypasses the user\'s engine and voice choice.',
  sing: '- anyaudio_sing — local singing synthesis: notes with lyrics in ([startSec, durSec, midi|null, lyric]), a sung WAV out on its own voice track in the clip bay project. This is real singing (DiffSinger), not instrument music (anyaudio_music) or narration (anyaudio_tts). Call it automatically — the user does not need to name this tool: whenever they want a song, to set lyrics to a melody, to sing a tune, or to turn a vocal melody into a sung line, judge the intent and just call it; do not wait for a specific keyword. Four fields per note: [startSec, durSec, midi|null, lyric] — midi null = rest, and a dragged syllable (one character stretched over several notes) is one note with the character plus following notes with an empty lyric "". Only one mode: it splits at rests into phrases, zeroes each phrase\'s timeline, and sings them in sequence into one WAV on a separate voice track. If the user supplied their own recording, that recording is the performance — keep its sung melody and timing (earsJob) instead of replacing it with a web score or a synthetic stand-in; only a named song with no recording needs a real score looked up first, never a melody from memory. When the score came from the ears, pass earsJob and never hand-copy the notes; use lyricEdits only for review with evidence (transcript, the supplied lyric line, or the report\'s missing/flags), changing only that note\'s lyric inside its phrase — never pitch, start, duration or a guessed character, and leave doubts in the reply. A supplied lyrics string is not automatically the correction. Individual lines can be regenerated (re-run with just that line\'s notes) and swapped in the clip bay via split-and-replace without redoing the whole song. First call may take a while while the runtime and voicebank install.',
  sfx: '- anyaudio_sfx — sound effects, added to the project you name. Three sources, in this order: ① the installed sound library — {sound:"门-木门-敲门-三下-中等"}; run it with action:"catalog" to list the priority packs\' names, action:"search" to find one in the others, action:"inspect" for a sound\'s fields and a waveform; ② online CC0 — when the library has nothing, action:"search" also looks at Freesound and returns {sound:"freesound/<id>"} plus the previewUrl to pass back; ③ SoundFont presets ({preset:"rain"}) and 15 procedural generators ({type:"wind"}) as the fallback. One name is one recording and may already contain several hits: to make a sound denser or longer, place several clips offset in time — do not look for a "five knocks" entry. You decide how each clip is used (inSec/outSec, fades, gainDb, pan); the tool never splits a recording on its own but does exactly what you ask. Every effect becomes its own clip and is placed on the project timeline as it is created — pass startSec to say where, or omit it and each effect is laid end to end. When you fall back to a synthesised effect, say so in the reply.',
  ears: '- anyaudio_ears — listen to local audio: separate (vocal/backing stems), transcribe (timed words: Chinese FunASR, English Whisper Medium; an old Whisper small is only a compatibility fallback, not the accepted setup), score (GAME notes with lyrics attached). The user only has to say the wish; choose tasks by the input: a mixed song → all three; a dry vocal or their own recording → transcribe + score, no separate; dialogue or words only → transcribe. Pass language:"zh" for Chinese and "en" for English ("auto" only when unknown; the tool decides from the lyrics or the first half-minute). If only the old small is installed, say plainly which language\'s dictation to install in Settings → AnyAudio → 耳朵, never pass internal status codes or field names to the person. A score also needs a transcript, which the tool runs itself when only "score" is listed. It returns earsJob plus a compact per-phrase review handoff (note ranges, text, words that found no note, flags) for anyaudio_sing — pass earsJob, never hand-copy the notes; keep lyric review to lyricEdits with evidence, inside that phrase, lyric only: no guessed characters, no pitch/start/duration changes, and leave doubts in the reply. A supplied lyrics string is not automatically the correction. If a retry is needed, pass retry.outDir back to reuse and confirm the separated vocal. It never picks a voicebank, creates tracks or edits a project. If a capability is not installed the error names the settings item; do not download anything yourself. Never claim full coverage or perfection: "every word attached" is not "the words are right". Load the "anyaudio-ears" skill for the task list, the review hand-off and the missing-dependency wording.',
  project: '- anyaudio_project — the clip bay project file. mode:"create" makes an empty project, "add_material" brings a file the person gave you in and places it on a track, "read" returns the arrangement, "update" edits it by stable ids, "render" mixes it down to WAV/MP3/MP4. Tracks follow what the person will want to move: each instrument stem on its own track, every line of one voice on a single narration track (a second voice is a second track), ambience apart from foley. Never one track per sentence; ≤20 tracks and ≤15 minutes.',
}

const PROMPT_HEAD = `Video audio: this harness can render real instrumental music and mix it into videos with the anyaudio_* tools.
- Deliver audio as a clip bay project, not as loose files: opening the project is how the person hears the result and adjusts it. The order is fixed — run anyaudio_project mode:"create" first, then pass that projectId to anyaudio_music, anyaudio_tts and anyaudio_sfx, which add what they generate to the project as material and place it on a track. A finished MP4 still comes out of anyaudio_project mode:"render". There is no one-shot mix tool: a file nobody can adjust is not a deliverable.
- Proactive default: when a request creates or edits a video (animation, explainer, promo, science, concept, interactive clip), treat the audio as part of the deliverable even if the user did not mention it — plan music, add the sound effects the pictures need, synthesise narration when the video needs a voice, then render the project. Do not deliver a silent video unless the user explicitly wants silence or already supplied finished audio.`

const PROMPT_TAIL = `Drum kits always come from the default bank; a score can mix banks for melodic tracks but not for drums.
The user can change default TTS voice, music peak, ducking and output folder in Settings → AnyAudio; tool arguments override those defaults only when the person asked for it. Generated audio is always written into the project's own folder first; an "output" argument only adds a delivered copy somewhere else, and the tool reports both paths.
Load the "anyaudio-scoring" skill for the score format, instrument names and mixing workflow, and the "anyaudio-clipbay" skill for how a project is laid out. When a request produces or edits a video, derive timings from the storyboard/narration/timing files that already exist, keep the audio exactly as long as the picture, verify the returned duration and peak level, and never overwrite the source video.
Rules that decide whether the deliverable is worth keeping — these are not stylistic, they change what the person can still edit afterwards:
- A project is the deliverable, not the audio file. It must survive being opened and adjusted.
- One track per thing the person will reach for: each instrument stem apart, every line of one voice together, ambience apart from foley. Never one track per sentence, and never one track for everything.
- Read a project (mode:"read") before changing it, and touch only the range that was asked about. There is no undo for an agent's edit, so a broad edit destroys the person's own work.
- Generated material is frozen at the moment it entered the project; never overwrite or delete a material to "fix" it. Add the new take and leave the old one, because the person may want to compare.
- Never assemble the finished file yourself: no direct ffmpeg run, no re-muxing a video by hand. A finished MP4 comes from anyaudio_project mode:"render" only — anything else produces a file the clip bay cannot see, and the project and the delivered file stop agreeing.
- Change the balance with clip gain, not by rendering the material again. A material is finished the moment it exists; a clip's gainDb, pan and fx are playback settings that never re-render anything. Re-generating a whole score to move one number throws away every track's audio to change one field.
- Normalisation happens once, on the first export, and is then frozen. Do not re-normalise a later export: it would cancel the level changes the person made by hand.`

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
    log('skills service unavailable; the anyaudio-scoring skill was not registered')
    return
  }
  for (const skill of SKILLS) {
    try {
      const content = await readFile(new URL(`./skills/${skill.file}`, import.meta.url), 'utf8')
      skills.register({
        name: skill.name,
        description: skill.description,
        whenToUse: skill.whenToUse,
        source: SKILL_SOURCE,
        content,
        provider: 'any-audio',
      })
      log(`registered skill "${skill.name}"`)
    } catch (error) {
      log(`skill registration failed for ${skill.name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

function installPromptSection(ctx, log) {
  const systemPrompt = safeGet(ctx, 'systemPrompt')
  if (!systemPrompt || typeof systemPrompt.section !== 'function') {
    log('systemPrompt service unavailable; the video audio hint was not added')
    return
  }
  try {
    systemPrompt.section({ name: 'any-audio', order: 2050, text: promptSectionText })
    log('added video audio hint to the system prompt')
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
