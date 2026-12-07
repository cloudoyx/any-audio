import { mkdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readConfig } from '../config.js'
import { EDGE_VOICES, MIMO_VOICES, DEEPSEEK_VOICES, TTS_PROVIDERS, TTS_FAILURE, deepSeekIgnoredControls, describeTtsFailure, providerForVoice, providerInfo, resolveTtsCredential, resolveVoice, setTtsHostServices, synthesizeSpeech, ttsProvidersForHost, voiceDisplayName, VoiceProviderMismatch } from '../audio/tts-providers.js'
import { encodeWav, peakOf, rmsOf, toDb } from '../audio/wav.js'
import { attachMaterialFile } from '../project/attach.js'
import { projectDir } from '../project/paths.js'
import { deliverCopy, deliveryPath, finalizeTool, nowStamp, relativeToWorkspace, requireProjectId, scratchPath, textRenderer, workspaceRootOf } from './shared.js'

let credentialResolver = null

/** Wired by the plugin; tests can inject their own resolver. */
export function setCredentialResolver(resolver) {
  credentialResolver = resolver
  // The engine reads host credentials through this shared service so DSH and
  // both MCP hosts use exactly the same path, including the `{ value }` shape.
  setTtsHostServices({ credentialResolver: resolver })
}

async function resolveProviderKey(ref, envName) {
  const env = process.env[envName]
  if (env && env.trim()) return env.trim()
  if (credentialResolver) {
    try {
      const resolved = await credentialResolver(ref)
      const value = resolved?.value ?? null
      if (value) return value
    } catch {}
  }
  return resolveTtsCredential(ref)
}

async function resolveMimoKey() {
  return resolveProviderKey('MIMO_API_KEY', 'MIMO_API_KEY')
}

/**
 * The DeepSeek key is the account DSH itself signs in with, so it is usually
 * already in the credential store. There is no settings field for it: a person
 * who is logged in has it, and one who is not has nothing to paste that would
 * also give them model access.
 */
async function resolveDeepSeekKey() {
  return resolveProviderKey('DEEPSEEK_API_KEY', 'DEEPSEEK_API_KEY')
}

/** The voice saved for an engine, via that engine's own config block. */
function configuredVoice(config, providerId) {
  const block = config?.tts?.[providerId]
  return typeof block?.voice === 'string' ? block.voice : ''
}

function describeError(error) {
  const raw = error instanceof Error ? error.message : String(error)
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket|network|websocket/i.test(raw)) {
    return `${raw}. Edge TTS and MiMo are network services: check connectivity or configure a proxy in Settings → AnyAudio.`
  }
  return raw
}

/**
 * Take back the clips this call already attached, after a later item failed.
 *
 * The clip goes first and the material second, because a material still
 * referenced by a clip refuses to delete — which is the right order of
 * operations, not an obstacle. Errors here are swallowed on purpose: the caller
 * is already reporting the synthesis failure, and a rollback that throws would
 * hide it behind a second, less useful message.
 */
async function rollbackAttached(workspaceRoot, projectId, attachedFiles) {
  if (!Array.isArray(attachedFiles) || attachedFiles.length === 0) return
  const { readProject, saveProject } = await import('../project/store.js')
  const { deleteMaterial } = await import('../project/materials.js')
  for (const entry of attachedFiles) {
    const attached = entry?.attached
    if (!attached?.clipId) continue
    try {
      const project = await readProject(workspaceRoot, projectId)
      const track = project.tracks.find((candidate) => candidate.id === attached.trackId)
      if (track) {
        const before = track.items.length
        track.items = track.items.filter((item) => item.id !== attached.clipId)
        if (track.items.length !== before) {
          await saveProject(workspaceRoot, project, { by: 'agent', note: '回滚：这一批配音没有全部成功' })
        }
      }
      if (attached.materialId) await deleteMaterial(workspaceRoot, projectId, attached.materialId)
    } catch {
      // A half-rolled-back project is still better than one carrying duplicates,
      // and the synthesis error is what the caller needs to see.
    }
  }
}

/**
 * Fold the top-level arguments into every item, once.
 *
 * This exists because the alternative — reading `item.voice ?? args.voice` at
 * each use site — is what made the top-level `voice` do nothing at all: the
 * schema advertised it, `items` batches ignored it, and the reply never said so.
 * A call asking for 晓晓 came back in the configured voice and nothing anywhere
 * mentioned the request had been dropped.
 *
 * Exported so the merge can be asserted without synthesising anything.
 */
export function resolveItems(args) {
  if (Array.isArray(args.items) && args.items.length > 0) {
    return args.items.map((item, index) => ({
      // `...item` first: a field present on the item always wins, including one
      // explicitly set to null, which is a caller saying "not this one".
      ...item,
      provider: item?.provider ?? args.provider,
      voice: item?.voice ?? args.voice,
      rate: item?.rate ?? args.rate,
      pitch: item?.pitch ?? args.pitch,
      volume: item?.volume ?? args.volume,
      style: item?.style ?? args.style,
      proxy: item?.proxy ?? args.proxy,
      startSec: item?.startSec ?? args.startSec,
      trackName: item?.trackName ?? args.trackName,
      text: String(item?.text ?? '').trim(),
      output: item?.output,
      label: `item #${index + 1}`,
    }))
  }
  return [{
    text: String(args.text ?? '').trim(),
    provider: args.provider,
    voice: args.voice,
    rate: args.rate,
    pitch: args.pitch,
    volume: args.volume,
    style: args.style,
    proxy: args.proxy,
    startSec: args.startSec,
    trackName: args.trackName,
    output: args.output,
    label: 'text',
  }]
}

function styleFromLegacy({ rate, pitch }) {
  const parts = []
  if (rate !== undefined && rate !== null && String(rate).trim()) parts.push(`语速 ${String(rate).trim()}`)
  if (pitch !== undefined && pitch !== null && String(pitch).trim()) parts.push(`音高 ${String(pitch).trim()}`)
  return parts.join('，')
}

/**
 * Settle the engine of every item before anything else happens.
 *
 * The top-level `provider` is a default, not a verdict: an item may name its own
 * engine, and that choice decides which key is needed and which per-engine
 * defaults apply. Resolving it late — after a MiMo key was demanded for the
 * whole batch — used to reject an all-edge batch whenever the configured
 * default was MiMo.
 *
 * @param items - normalised items, each optionally carrying `provider`
 * @param fallbackProvider - the top-level provider or the configured default
 * @returns the same items with `provider` filled in, plus whether any of them
 *   will actually need a MiMo key
 * @throws when an item names an engine this plugin does not implement
 */
export function resolveProviders(items, fallbackProvider, { explicitFallback = false } = {}) {
  const switches = []
  const offered = new Set(ttsProvidersForHost())
  for (const item of items) {
    const named = item.provider !== undefined && item.provider !== null && String(item.provider).trim() !== ''
    const chosen = String(named ? item.provider : fallbackProvider)
    if (!providerInfo(chosen)) {
      throw new Error(`unknown TTS provider "${chosen}"; use ${Object.keys(TTS_PROVIDERS).join(' or ')}`)
    }
    if (!offered.has(chosen)) {
      const failure = describeTtsFailure(TTS_FAILURE.unsupported, { provider: chosen })
      throw Object.assign(new Error(failure.message), { ok: false, ...failure })
    }
    item.provider = chosen
    const wanted = typeof item.voice === 'string' ? item.voice.trim() : ''
    if (!wanted) continue
    // A voice name identifies its engine, so a voice from another engine is
    // evidence about which one the caller meant. That is only allowed to
    // override a configured default — never an engine the caller named.
    const resolved = resolveVoice({
      provider: chosen,
      voice: wanted,
      explicitProvider: named || explicitFallback,
    })
    if (resolved.switched) {
      item.provider = resolved.provider
      switches.push({ voice: wanted, from: chosen, to: resolved.provider, label: item.label })
    }
  }
  return { items, switches, needsMimoKey: items.some((item) => item.provider === 'mimo' && item.text) }
}

export const ttsToolDefinition = finalizeTool({
  name: 'anyaudio_tts',
  description:
    'Synthesize narration and add it to a clip bay project as material on a track, so the person can open, hear and adjust it. ' +
    'This is the only supported way to make narration for a video: it honours the engine and voice the user picked in Settings → AnyAudio, so do not shell out to edge-tts or any other TTS library. ' +
    'Pass projectId: the lines are placed on its narration track one after another, and a copy of each WAV is kept under the project folder — that copy is what the project plays, the "output" path is only an extra deliverable. ' +
    'Three providers: "edge" (no key, unofficial Microsoft Edge service, MP3 → WAV via ffmpeg), "mimo" (MiMo-V2.5-TTS, needs a normal Open Platform API key saved in Settings → AnyAudio) and "deepseek" (DeepSeek TTS, uses the DeepSeek account DSH is signed in with — no key to save). ' +
    `When "provider" is omitted the configured default is used. A voice name belongs to one engine and never works on another; the tool is told which engine owns a name, and settles it for you when the engine came from configuration alone — pass "provider" explicitly to override that. ` +
    `Edge voices: ${EDGE_VOICES.join(', ')}. MiMo voices: ${MIMO_VOICES.join(', ')} ("${MIMO_VOICES[0]}" is resolved by the server cluster and may differ between clusters). DeepSeek voices: ${DEEPSEEK_VOICES.join(', ')} (${DEEPSEEK_VOICES[0]} female, ${DEEPSEEK_VOICES[1]} male). ` +
    'rate/pitch/volume apply to Edge ("-12%", "-3Hz"); for MiMo they are folded into a style instruction. **DeepSeek has none of them**: the service exposes no speed, pitch or volume control, so a rate/pitch/volume sent to it is ignored and reported in "warnings" — do not send them for deepseek, and if the delivery has to be shaped, use Edge or MiMo. ' +
    'Pass "style" to steer MiMo delivery, "text" for one clip, or "items" for several. ' +
    'Failures are explicit: missing key, network errors and service errors all throw instead of producing silence.',
  parameters: {
    type: 'object',
    properties: {
      text: { type: 'string', description: 'Narration text for one file.' },
      items: {
        type: 'array',
        description: 'Several narration clips in one call: [{text, provider, voice, rate, pitch, volume, style, output, trackName, startSec}].',
        items: { type: 'object', additionalProperties: true },
      },
      projectId: { type: 'string', description: 'The clip bay project this narration belongs to. Required: run anyaudio_project mode:"create" first when the task has no project yet. Each line is added as material and placed on a track.' },
      trackName: { type: 'string', description: 'Optional role/character name. Lines are grouped by voice, so every line of one voice lands on one track even when two overlap; naming a speaker adds it to the label ("旁白 · 晓晓") and starts a separate family, which is what you want for a real role split. An item may override it with its own trackName.' },
      startSec: { type: 'number', description: 'Where the first line starts on the project timeline. Later lines follow the previous one; an item may set its own startSec.' },
      provider: { type: 'string', enum: ['edge', 'mimo', 'deepseek'], description: 'TTS engine. Defaults to the provider the user configured in Settings → AnyAudio. Pass "provider" to override it. Applies to every item; an item may also override it.' },
      voice: { type: 'string', description: 'Voice name, applied to every item (an item may override it). Each name belongs to one engine — pick one from the list for the engine you are using. Defaults to Settings → AnyAudio.' },
      rate: { type: 'string', description: 'Edge speaking rate, e.g. "-12%". Edge only: MiMo folds it into a style instruction, and DeepSeek ignores it (reported in warnings). Applies to every item.' },
      pitch: { type: 'string', description: 'Edge pitch shift, e.g. "-3Hz". Edge only, same rules as rate. Applies to every item.' },
      volume: { type: 'string', description: 'Edge volume, e.g. "+0%". Edge only, same rules as rate. Applies to every item.' },
      style: { type: 'string', description: 'MiMo style/emotion instruction (not spoken). Applies to every item.' },
      proxy: { type: 'string', description: 'Optional proxy override, e.g. "http://127.0.0.1:7890". Defaults to the per-engine proxy configured in Settings → AnyAudio. Applies to every item.' },
      output: { type: 'string', description: "Optional extra copy of the WAV at this path. Relative paths resolve against the user's project. The project's own copy is always written under the project folder." },
    },
    required: ['projectId'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        projectId: { type: 'string' },
        provider: { type: 'string' },
        files: { type: 'array', items: { type: 'object', additionalProperties: true } },
        warnings: { type: 'array', items: { type: 'string' } },
      },
    },
    render: textRenderer((args, value) => {
      const lines = [`Synthesised narration (${value.provider}):`]
      for (const file of value.files ?? []) {
        const where = file.attached ? ` → project track "${file.attached.trackName}" @ ${Number(file.attached.startSec).toFixed(2)}s` : ''
        lines.push(`- ${file.durationSec.toFixed(2)}s, peak ${file.peakDb} dBFS → ${file.file} [${file.voice}]${where}`)
        if (file.delivered) lines.push(`  delivered copy: ${file.delivered}`)
      }
      if (value.warnings?.length) lines.push(`Warnings:\n${value.warnings.map((warning) => `- ${warning}`).join('\n')}`)
      lines.push(`In project ${value.projectId}. Next: add music and effects with their own projectId, then render the project for the finished file.`)
      return lines.join('\n')
    }),
  },
  async execute(args, exec) {
    const workspaceRoot = await workspaceRootOf(exec)
    const { config } = await readConfig()
    const projectId = requireProjectId(args, 'anyaudio_tts')
    const provider = String(args.provider ?? config.tts.provider)
    const info = providerInfo(provider)
    if (!info) throw new Error(`unknown TTS provider "${provider}"; use ${Object.keys(TTS_PROVIDERS).join(' or ')}`)
    const warnings = []
    const sampleRate = 48000

    const items = resolveItems(args)
    if (items.length === 1 && !items[0].text) throw new Error('anyaudio_tts needs "text" or a non-empty "items" array')

    let resolution
    try {
      resolution = resolveProviders(items, provider, { explicitFallback: args.provider !== undefined && args.provider !== null })
    } catch (error) {
      if (error instanceof VoiceProviderMismatch) {
        const voice = (items.find((item) => item.voice?.trim())?.voice ?? '').trim()
        const failure = describeTtsFailure(TTS_FAILURE.voiceMismatch, {
          voice,
          voiceProvider: providerForVoice(voice),
        })
        return { ok: false, ...failure }
      }
      if (error.ok === false && error.code && error.message && error.next) {
        return error
      }
      throw error
    }
    const { switches } = resolution
    const offered = new Set(ttsProvidersForHost())
    const needsMimoKey = items.some((item) => item.provider === 'mimo' && item.text)
    const mimoKey = needsMimoKey ? await resolveMimoKey() : null
    const needsDeepSeekKey = items.some((item) => item.provider === 'deepseek' && item.text)
    const deepseekKey = needsDeepSeekKey ? await resolveDeepSeekKey() : null
    for (const change of switches) {
      warnings.push(
        `${change.label}: voice "${change.voice}" belongs to ${providerInfo(change.to).label}, so it is synthesised with ${providerInfo(change.to).label} instead of the configured ${providerInfo(change.from).label}. Pass "provider": "${change.from}" to force the other engine.`,
      )
    }

    const stamp = nowStamp()
    const files = []
    for (let index = 0; index < items.length; index++) {
      const item = items[index]
      const label = items.length > 1 ? `item #${index + 1}` : 'text'
      const itemProvider = item.provider
      const itemInfo = providerInfo(itemProvider)
      if (!offered.has(itemProvider)) {
        const failure = describeTtsFailure(TTS_FAILURE.unsupported, { provider: itemProvider })
        warnings.push(`${label}: ${failure.message} ${failure.next}`)
        continue
      }
      if (!item.text) {
        warnings.push(`${label} has no text and was skipped`)
        continue
      }
      if (itemProvider === 'mimo' && !mimoKey) {
        // One item asking for an engine it cannot reach must not sink the batch:
        // report it and keep synthesising the rest.
        const failure = describeTtsFailure(TTS_FAILURE.missingKey, { provider: 'MiMo' })
        warnings.push(`${label}: ${failure.message} ${failure.next}`)
        continue
      }
      if (itemProvider === 'deepseek' && !deepseekKey) {
        const failure = describeTtsFailure(TTS_FAILURE.missingKey, { provider: 'DeepSeek' })
        warnings.push(`${label}: ${failure.message} ${failure.next}`)
        continue
      }
      if (item.text.length > 4000) warnings.push(`${label}: ${item.text.length} characters — the service may truncate long input`)
      // `resolveProviders` already settled the engine from the voice, so this
      // only has to fill in the configured voice when none was named.
      const voice = typeof item.voice === 'string' && item.voice.trim()
        ? item.voice.trim()
        : (configuredVoice(config, itemProvider) || providerInfo(itemProvider)?.voices?.[0] || '')
      // Rate/pitch/volume are Edge-only fields; MiMo gets its delivery from `style`.
      // The style is the caller's, never a saved default: how a line should be
      // read depends on the line, so a value fixed in Settings would be wrong for
      // every script but the one it was written for.
      const edgeRate = item.rate ?? config.tts.edge.rate
      const edgePitch = item.pitch ?? config.tts.edge.pitch
      const edgeVolume = item.volume ?? config.tts.edge.volume
      const style = itemProvider === 'mimo'
        ? [item.style, styleFromLegacy({ rate: edgeRate, pitch: edgePitch })].filter((part) => typeof part === 'string' && part.trim()).join('。')
        : undefined
      // DeepSeek has no speed, pitch or volume control. Dropping the value is
      // kinder than failing the line, but the caller has to be told, or it will
      // believe its delivery instruction was honoured.
      if (itemProvider === 'deepseek') {
        const dropped = deepSeekIgnoredControls({ rate: edgeRate, pitch: edgePitch, volume: edgeVolume })
        if (dropped.length) {
          warnings.push(`${label}: DeepSeek TTS has no ${dropped.join(', ')} control, so that part of the request was ignored. Use "style" (MiMo) or switch to Edge when the delivery has to be shaped.`)
        }
      }
      // Scratch, not `out/`: the line the person keeps is the project's copy, and
      // `out/` is where they go looking for what a tool produced. Measured on a
      // real 49.6s project: eight narration WAVs in `out/` were byte-identical to
      // the ones already in `materials/` (improvement plan 04).
      const target = scratchPath(workspaceRoot, items.length > 1 ? `speech-${stamp}-${index + 1}.wav` : `speech-${stamp}.wav`)
      await mkdir(dirname(target), { recursive: true })
      let audio
      try {
        audio = await synthesizeSpeech({
          provider: itemProvider,
          text: item.text,
          voice,
          rate: edgeRate,
          pitch: edgePitch,
          volume: edgeVolume,
          style: itemProvider === 'mimo' ? style : item.style,
          proxy: typeof item.proxy === 'string' && item.proxy.trim()
            ? item.proxy.trim()
            : (itemProvider === 'mimo' ? config.tts.mimo.proxy : itemProvider === 'deepseek' ? config.tts.deepseek.proxy : config.tts.edge.proxy) || undefined,
          baseUrl: itemProvider === 'deepseek' ? config.tts.deepseek.baseUrl : config.tts.mimo.baseUrl,
          model: config.tts.mimo.model,
          timeoutSec: itemProvider === 'deepseek' ? config.tts.deepseek.timeoutSec : config.tts.mimo.timeoutSec,
          apiKey: itemProvider === 'deepseek' ? deepseekKey : mimoKey,
          sampleRate,
          signal: exec?.signal,
        })
      } catch (error) {
        // Roll back what this call already attached before rethrowing.
        //
        // Without this, a batch that fails at item #2 leaves item #1 on the
        // timeline. In the session that prompted this, the retry then produced a
        // *second* copy of item #1, the project held two overlapping copies of the
        // same line, and the agent — with no way to clean it — started a new
        // project instead. Four projects came out of one 429. A failure has to
        // leave the project exactly as it was.
        await rollbackAttached(workspaceRoot, projectId, files)
        throw new Error(`${itemInfo.label} failed for ${label} (${files.length > 0 ? `${files.length} clip${files.length === 1 ? '' : 's'} from this call were removed again` : 'nothing was added'}): ${describeError(error)}`)
      }
      const wav = encodeWav({ sampleRate: audio.sampleRate, channels: audio.channels, bitDepth: 16 })
      await (await import('node:fs/promises')).writeFile(target, wav)
      const pcm = audio.channels
      // Tracks are grouped by *voice*, not by speaker name (improvement plan 02,
      // I-03). A person who asked for one narrator wants every line on one track:
      // grouping by `trackName` split the fourth line onto "旁白 2" because it
      // started 0.22s before the third one ended, which reads as a bug, not as an
      // arrangement. The voice is what actually identifies a speaker, and two
      // lines of one voice are allowed to overlap.
      //
      // `trackName` survives as an explicit override for a real role split. When
      // it is absent the label is "speaker · voice", so a second voice gets a
      // visible second track without anyone having to name it.
      const speaker = String(item.trackName ?? args.trackName ?? '').trim()
      const voiceLabel = voiceDisplayName(voice)
      // A caller that already put the voice in the name ("旁白 · 晓晓") must not get
      // it twice: the reply read `旁白 · 晓晓 · 晓晓` in a real session, which is
      // only cosmetic but makes the track hard to address by name.
      const namedAlready = Boolean(voiceLabel) && (
        speaker === voiceLabel
        || speaker.endsWith(`· ${voiceLabel}`)
        || speaker.endsWith(` ${voiceLabel}`)
      )
      const trackName = speaker
        ? (voiceLabel && !namedAlready ? `${speaker} · ${voiceLabel}` : speaker)
        : (voiceLabel ? `旁白 · ${voiceLabel}` : '旁白')
      const attached = await attachMaterialFile(workspaceRoot, projectId, target, {
        kind: 'tts',
        trackName,
        category: 'tts',
        snapshot: { text: item.text, provider: itemProvider, voice },
        snapshotKind: 'tts',
        tool: 'anyaudio_tts',
        label: item.text.slice(0, 24),
        startSec: item.startSec !== undefined ? item.startSec : args.startSec,
        autoStart: true,
        allowOverlap: true,
      })
      const delivered = await deliverCopy(target, deliveryPath({
        workspaceRoot,
        outputDir: config.output.dir,
        requested: item.output,
        stagedPath: target,
      }))
      // The reply points at the copy the project owns and the clip bay plays: the
      // scratch file is gone by the time the Agent reads the reply.
      const projectCopy = join(projectDir(workspaceRoot, projectId), attached.file)
      await rm(target, { force: true })
      files.push({
        file: relativeToWorkspace(workspaceRoot, projectCopy),
        absolutePath: projectCopy,
        ...(delivered ? { delivered: relativeToWorkspace(workspaceRoot, delivered), deliveredAbsolutePath: delivered } : {}),
        durationSec: Number((pcm[0].length / audio.sampleRate).toFixed(3)),
        sampleRate: audio.sampleRate,
        peakDb: Number(toDb(peakOf(pcm)).toFixed(1)),
        rmsDb: Number(toDb(rmsOf(pcm)).toFixed(1)),
        provider: itemProvider,
        voice,
        text: item.text.slice(0, 120),
        attached,
      })
    }
    if (files.length === 0) {
      throw new Error(warnings.length > 0 ? `no narration was produced: ${warnings.join('; ')}` : 'no narration was produced')
    }
    // The top-level `provider` is only the default a batch may override, so the
    // reported engine is whatever the produced files actually used: one name for
    // a single-engine batch, the mixed list otherwise. Reporting the configured
    // default here would say "mimo" for a batch of edge files.
    const usedProviders = [...new Set(files.map((file) => file.provider))]
    return { ok: true, projectId, provider: usedProviders.length === 1 ? usedProviders[0] : usedProviders.join('+'), files, warnings }
  },
})

export function registerTtsTool(ctx, options = {}) {
  ctx.tools.register(ttsToolDefinition, options)
}

