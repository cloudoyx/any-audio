// anyaudio_sing — local singing synthesis tool.
//
// The Agent supplies notes in the independent four-field singing format and the
// engine (engine/worker.py, driven by the M1 process manager) sings them on the
// local machine. The result lands on its own track in the clip bay as a single
// WAV, so it can be played, gain-adjusted, and regenerated line by line.
//
// Only one mode exists: per-phrase segmentation (no whole-song switch). A phrase
// is a run of notes separated by a rest (midi=null). The engine receives it
// zeroed (scheme appendix A.7 #7), then the rendered chunk is placed back at its
// original time. Rests therefore stay silent and the material's timeline matches
// the saved score one-to-one, which is what the roll window edits against.
//
// The score itself — pitch, start, duration, lyric, voicebank and device — is
// frozen with the material under `sources/<materialId>.score.json`, so editing
// it later starts from the exact notes that produced this audio.

import { readFile, rm, mkdir } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { parseWav, encodeWav, peakOf, resample, rmsOf, toDb } from '../audio/wav.js'
import { assembleSingingNotes, loadEarsScore } from '../audio/ears-score-ref.js'
import { readConfig } from '../config.js'
import { attachMaterialFile } from '../project/attach.js'
import { listSingingVoices, resolveVoicebankName, voicebankLabel } from '../audio/singing-install.js'
import { svcStatus } from '../audio/svc-install.js'
import { runSvcTool } from '../project/svc.js'
import { projectDir } from '../project/paths.js'
import { createSingingProcess } from '../audio/singing-process.js'
import { buildScore, scoreRelPath } from '../project/score.js'
import {
  deliverCopy, deliveryPath, finalizeTool, nowStamp, relativeToWorkspace,
  requireProjectId, scratchPath, textRenderer, workspaceRootOf, writeWavFile,
} from './shared.js'

// Injection point: tests install a fake process factory so no 1 GB runtime is
// needed. Production uses the real M1 manager. Same shape as TTS's credential
// resolver injection.
let processFactory = (options) => createSingingProcess(options)
export function setSingingProcessFactory(factory) {
  processFactory = factory ?? ((options) => createSingingProcess(options))
}

/** Validate + normalise a note. Returns [startSec, durSec, midi|null, lyric]. */
export function parseNote(raw, index) {
  if (!Array.isArray(raw) || raw.length < 3) {
    throw new Error(`notes[${index}] must be [startSec, durSec, midi|null, lyric]`)
  }
  const start = Number(raw[0])
  const dur = Number(raw[1])
  if (!Number.isFinite(start) || start < 0) throw new Error(`notes[${index}]: startSec must be a non-negative number`)
  if (!Number.isFinite(dur) || dur <= 0) throw new Error(`notes[${index}]: durSec must be greater than 0`)
  let midi = raw[2]
  if (midi !== null && midi !== undefined) {
    midi = Number(midi)
    if (!Number.isInteger(midi) || midi < 0 || midi > 127) {
      throw new Error(`notes[${index}]: midi must be an integer 0..127 or null (rest)`)
    }
  } else {
    midi = null
  }
  const lyric = raw[3] === undefined || raw[3] === null ? '' : String(raw[3]).trim()
  return [start, dur, midi, lyric]
}

/**
 * Split notes on rests and keep where each phrase starts.
 *
 * The zeroed notes go to the engine; `start` is where the rendered chunk belongs
 * on the song timeline. A gap does not split a phrase — the note format has an
 * explicit rest for that, and the tool's documented rule is "split at rests".
 */
export function splitPhrasePlans(notes) {
  const sorted = [...notes].sort((a, b) => a[0] - b[0])
  const phrases = []
  let current = []
  for (const note of sorted) {
    if (note[2] === null) {
      if (current.length) { phrases.push(current); current = [] }
      continue
    }
    current.push(note)
  }
  if (current.length) phrases.push(current)

  return phrases.map((phrase) => {
    const base = phrase[0][0]
    return {
      start: Number(base.toFixed(4)),
      notes: phrase.map(([start, dur, midi, lyric]) => [Number((start - base).toFixed(4)), dur, midi, lyric]),
    }
  })
}

/** Zeroed phrases, without their song-time positions (kept for compatibility). */
export function splitNotes(notes) {
  return splitPhrasePlans(notes).map((plan) => plan.notes)
}

async function readWavMono(path) {
  const wav = parseWav(await readFile(path))
  const mono = new Float32Array(wav.frames)
  for (let i = 0; i < wav.frames; i++) {
    let sum = 0
    for (const channel of wav.channels) sum += channel[i]
    mono[i] = sum / wav.channels.length
  }
  return { mono, sampleRate: wav.sampleRate }
}

export const singToolDefinition = finalizeTool({
  name: 'anyaudio_sing',
  description:
    'Use mode voices without a project to list SVS voicebanks and SVC voices. For RVC inspect or convert an isolated vocal material. Supply itemId to replace that clip only, otherwise add a track. ' +
    'Synthesize vocals with DiffSinger in projectId. Provide either notes or earsJob. The configured voicebank is used unless overridden. Each call adds a vocal clip with the editable score, phrase positions, voicebank and device. Reusing a WAV alone loses this link. ' +
    'Direct notes are [startSec, durSec, midi, lyric]. Times are absolute seconds. A null MIDI pitch marks a rest and phrase break. For a melisma put the syllable on the first note and "" on following notes. ' +
    'earsJob accepts a completed workspace vocal score. It preserves original pitch, timing, phrase boundaries and sustains. lyricEdits replaces text by zero-based note index without altering the source score. The saved score supports local regeneration in the piano roll.',
  parameters: {
    type: 'object',
    properties: {
      mode: { type: 'string', enum: ['sing','voices','inspect','convert'], description: 'Default sing. voices lists SVS voicebanks and RVC voices without projectId. inspect returns conversion settings and regions in frames.' },
      materialId: { type:'string', description:'Project vocal material for inspect/convert. Re-edit latest result for local edits.' },
      itemId: { type:'string', description:'Replace this matching clip in place, keeping mix and trims.' },
      edits: { type:'array', description:'Ordered edits. First set global settings.voice to a listed id. Omit times for global, or use both seconds relative to the original material. Null settings clears region. reset:true replaces all settings.', items: {
        type:'object', required:['settings'], properties:{
          fromSec:{type:'number'}, toSec:{type:'number'}, reset:{type:'boolean'},
          settings:{ oneOf:[{ type:'null' }, {type:'object', additionalProperties:false, properties:{
            voice:{type:'string'}, pitch:{type:'integer',description:'Semitones from -24 to 24.'},
            retrieval:{type:'number',description:'Index mix 0 to 1.'}, protect:{type:'number',description:'0 to 0.5, lower protects consonants more.'},
            dynamics:{type:'number',description:'0 follows original loudness, 1 keeps converted dynamics.'}, tune:{type:'number',description:'0 off to 1 full automatic pitch correction.'},
          }}] },
        },
      }},
      notes: {
        type: 'array',
        description: 'Direct notes in singing order. Pass notes or earsJob, never both. Rest: [startSec,durSec,null,""]. Continued syllable: [startSec,durSec,midi,""].',
        items: {
          type: 'array',
          items: { oneOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }] },
        },
      },
      earsJob: {
        type: 'string',
        description: 'Folder name (legacy flat job) or relative directory path (using /) of a completed anyaudio_ears score under .anyaudio/ears/ in this workspace, exactly as returned in earsJob. No absolute paths or .. segments. Uses the recorded phrase breaks and skips lyric-less interludes.',
      },
      lyricEdits: {
        type: 'array',
        description: 'Only with earsJob. Pass [{index, lyric}] using original score indices. Each index must exist and occur at most once. Only the lyric changes.',
        items: {
          type: 'object',
          properties: {
            index: { type: 'integer', description: '0-based note index in the ears job\'s score.json.' },
            lyric: { type: 'string', description: 'New lyric for that one note (empty string keeps it a sustain).' },
          },
          required: ['index', 'lyric'],
        },
      },
      projectId: { type: 'string', description: 'Required except for voices. Create a project first for singing or conversion.' },
      voicebank: { type: 'string', description: 'SVS voicebank display name (绮萱 or Qixuan), installed name or directory. Omit for the configured default.' },
      device: { type: 'string', enum: ['auto', 'cpu', 'cuda'], description: 'Optional inference device; defaults to the configured device. A device change recycles the singing process.' },
      trackName: { type: 'string', description: 'Optional name for the vocal track, default 演唱.' },
      startSec: { type: 'number', description: 'Where the sung voice starts on the project timeline, default 0.' },
      output: { type: 'string', description: 'Optional extra copy of the sung WAV. The project\'s own copy is always written under the project folder.' },
      maxSeconds: { type: 'number', description: 'Safety cap on total audio length in seconds, default 300.' },
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: true,
      properties: {
        ok: { type: 'boolean' },
        svsInstalled: { type:'boolean', description:'SVS runtime installed.' },
        voicebanks: { type:'array', items:{type:'object'}, description:'SVS banks. Use displayName or name as voicebank. Check ready before singing.' },
        installed: { type:'boolean', description:'SVC runtime installed.' },
        voices: { type:'array', items:{type:'object'}, description:'SVC voices. Use id as settings.voice for conversion. Check ready first.' },
        projectId: { type: 'string' },
        file: { type: 'string' },
        absolutePath: { type: 'string' },
        delivered: { type: 'string' },
        deliveredAbsolutePath: { type: 'string' },
        attached: { type: 'object', additionalProperties: true },
        score: {
          type: 'object',
          additionalProperties: true,
          description: 'The score frozen beside the material: notes, phrases, voicebank and device.',
        },
        phrases: { type: 'array', items: { type: 'object', additionalProperties: true } },
        reference: {
          oneOf: [{ type: 'object' }, { type: 'null' }],
          description: 'When earsJob was used: which job, how many notes/singers were taken, which edits were applied, which phrases were skipped.',
        },
        durationSec: { type: 'number' },
        sampleRate: { type: 'number' },
        peakDb: { type: 'number' },
        rmsDb: { type: 'number' },
        device: { type: 'string' },
        voicebank: { type: 'string' },
        warnings: { type: 'array', items: { type: 'string' } },
      },
    },
    render: textRenderer((args, value) => {
      if (value.voices || Object.hasOwn(value, 'svc')) return JSON.stringify(value)
      const lines = [
        `Sung ${value.durationSec.toFixed(2)}s @ ${value.sampleRate} Hz → ${value.file}`,
        `peak ${Number(value.peakDb).toFixed(1)} dBFS, RMS ${Number(value.rmsDb).toFixed(1)} dBFS`,
        `${value.phrases?.length ?? 0} phrase(s), device ${value.device ?? '?'}`,
        `Voice track: ${value.attached?.trackName ?? '?'} in project ${value.projectId}`,
      ]
      if (value.reference) {
        const ref = value.reference
        lines.push(
          `Score reference: ears/${ref.earsJob} → ${ref.sungNotes}/${ref.notes} notes kept, ` +
          `${ref.phrases} sung phrase(s), ${ref.skippedPhrases} skipped, ${ref.rests} rest(s) inserted`,
        )
        if (ref.appliedEdits?.length) {
          lines.push(`Lyric edits applied: ${ref.appliedEdits.length} (base score untouched)`)
        }
      }
      if (value.phrases?.length) {
        lines.push('Phrases:')
        for (const phrase of value.phrases) {
          const range = Number.isInteger(phrase.noteFrom)
            ? ` [notes ${phrase.noteFrom}–${phrase.noteTo}]`
            : ''
          const ordinal = Number.isInteger(phrase.earsPhrase) ? `#${phrase.earsPhrase} ` : ''
          lines.push(`- ${ordinal}${phrase.text || '(no lyric)'}${range}: ${phrase.seconds}s, ${phrase.notes} notes`)
        }
      }
      for (const warning of value.warnings ?? []) lines.push(`Warning: ${warning}`)
      return lines.join('\n')
    }),
  },
  async execute(args, exec) {
    if (args.mode === 'voices') {
      const [banks, svc] = await Promise.all([listSingingVoices(), svcStatus()])
      return {
        ok:true, ...(args.projectId ? {projectId:args.projectId} : {}),
        svsInstalled:banks.runtimeInstalled,
        voicebanks:banks.voices.map(bank => ({
          ...bank, displayName:voicebankLabel(bank.name), ready:banks.runtimeInstalled && bank.vocoderInstalled,
        })),
        installed:svc.installed, device:svc.device,
        voices:svc.voices.map(v => ({...v,ready:svc.installed && v.available})),
      }
    }
    const workspaceRoot = exec?.arrangementRoot ?? await workspaceRootOf(exec)
    const projectId = requireProjectId(args, 'anyaudio_sing')
    if (['inspect','convert'].includes(args.mode)) return runSvcTool(workspaceRoot, projectId, args)
    const earsJob = typeof args.earsJob === 'string' ? args.earsJob.trim() : ''
    const hasNotes = Array.isArray(args.notes) && args.notes.length > 0
    if (earsJob && hasNotes) {
      throw new Error('anyaudio_sing: pass either "notes" or "earsJob", not both — the ears job already holds the score')
    }
    if (!earsJob && !hasNotes) {
      throw new Error('anyaudio_sing needs a non-empty "notes" array of [startSec, durSec, midi|null, lyric], or "earsJob" naming a finished ears job')
    }
    if (!earsJob && Array.isArray(args.lyricEdits) && args.lyricEdits.length) {
      throw new Error('anyaudio_sing: lyricEdits only make sense with earsJob (they address a note index in that job\'s score.json)')
    }
    if (earsJob && args.lyricEdits !== undefined && !Array.isArray(args.lyricEdits)) {
      throw new Error('anyaudio_sing: lyricEdits must be an array of {index, lyric}')
    }

    let notes
    let reference = null
    let warnings = []
    if (earsJob) {
      const loaded = await loadEarsScore(workspaceRoot, earsJob)
      const assembled = assembleSingingNotes(loaded, { edits: args.lyricEdits })
      notes = assembled.notes.map((note, index) => parseNote(note, index))
      reference = {
        earsJob: loaded.earsJob,
        scoreFile: relativeToWorkspace(workspaceRoot, loaded.scorePath),
        notes: assembled.stats.notes,
        sungNotes: assembled.stats.sungNotes,
        phrases: assembled.stats.sungPhrases,
        skippedPhrases: assembled.stats.skippedPhrases,
        rests: assembled.stats.rests,
        appliedEdits: assembled.applied,
        skipped: assembled.skipped,
        phraseRanges: assembled.phrases,
      }
      warnings = [...assembled.warnings]
    } else {
      notes = args.notes.map((note, index) => parseNote(note, index))
    }
    const plans = splitPhrasePlans(notes)
    if (plans.length === 0) throw new Error('anyaudio_sing: no sung notes (all notes were rests)')

    const maxSeconds = Number.isFinite(Number(args.maxSeconds)) && Number(args.maxSeconds) > 0
      ? Number(args.maxSeconds) : 300
    const { config } = await readConfig()
    const device = args.device ?? config.singing?.device ?? 'auto'
    const voicebank = await resolveVoicebankName(args.voicebank ?? config.singing?.voicebank ?? undefined)
    const startSec = Number.isFinite(Number(args.startSec)) && Number(args.startSec) >= 0 ? Number(args.startSec) : 0

    const stamp = nowStamp()
    const scratchDir = scratchPath(workspaceRoot, `singing-${stamp}`)
    await mkdir(scratchDir, { recursive: true })
    const manager = processFactory({ device, voicebank })

    const chunks = []
    const phraseInfo = []
    let sampleRate = null
    let usedDevice = device
    try {
      // Phrases go through ONE process sequentially (M1 serialises + pins device).
      for (let index = 0; index < plans.length; index++) {
        const plan = plans[index]
        const phrase = plan.notes
        const out = join(scratchDir, `phrase-${index + 1}.wav`)
        let result
        try {
          result = await manager.sing({
            notes: phrase,
            out,
            maxSeconds,
            ...(earsJob ? { method: 'ears' } : {}),
            ...(args.speaker ? { speaker: args.speaker } : {}),
          })
        } catch (error) {
          throw new Error(`phrase ${index + 1} (${phrase.map((n) => n[3]).filter(Boolean).join('') || 'melisma'}) failed: ${error.message}`)
        }
        const { mono, sampleRate: sr } = await readWavMono(out)
        if (sampleRate === null) sampleRate = sr
        // One process may in principle return a different rate per phrase; keep
        // one material rate and sample-convert the rest instead of drifting.
        const chunk = sr === sampleRate ? mono : resample([mono], sr, sampleRate)[0]
        usedDevice = result.device ?? usedDevice
        chunks.push({ start: plan.start, mono: chunk })
        const range = reference?.phraseRanges?.find((item) => Math.abs(item.start - plan.start) <= 1e-3) ?? null
        for (const item of Array.isArray(result.droppedWords) ? result.droppedWords : []) {
          warnings.push(`第 ${index + 1} 句「${item.word}」声库查不到读音：这一字按延音唱，谱面保留原词，音的时间不变`)
        }
        phraseInfo.push({
          index: index + 1,
          startSec: plan.start,
          text: result.text ?? phrase.map((n) => n[3]).filter(Boolean).join(''),
          seconds: result.seconds ?? Number((mono.length / sr).toFixed(3)),
          notes: result.notes ?? phrase.length,
          ...(Number.isFinite(result.alignSec) ? { alignSec: result.alignSec } : {}),
          ...(Number.isFinite(result.gainDb) ? { gainDb: result.gainDb } : {}),
          ...(Number.isFinite(result.bridgedTails) && result.bridgedTails > 0
            ? { bridgedTails: result.bridgedTails } : {}),
          ...(range ? { noteFrom: range.from, noteTo: range.to } : {}),
        })
      }
    } finally {
      await manager.stop().catch(() => {})
    }

    sampleRate = sampleRate ?? 44100
    // Place every rendered phrase at its own time. Rests and gaps stay silent,
    // so the material timeline and the saved score share one time origin.
    let totalFrames = 0
    for (const chunk of chunks) {
      totalFrames = Math.max(totalFrames, Math.round(chunk.start * sampleRate) + chunk.mono.length)
    }
    const merged = new Float32Array(totalFrames)
    for (const chunk of chunks) merged.set(chunk.mono, Math.round(chunk.start * sampleRate))
    const pcm = [merged]
    // 耳朵来源的达标版已经把每句各自定到 -6 dBFS；只有句间重叠才可能过满刻度，
    // 这里整体收敛一次并说出来，不再对每句做第二遍补偿。直创保持原行为。
    const summedPeak = peakOf(pcm)
    if (earsJob && summedPeak > 0.99) {
      const scale = 0.99 / summedPeak
      for (let i = 0; i < merged.length; i++) merged[i] *= scale
      warnings.push(`各句原位相加后峰值 ${toDb(summedPeak).toFixed(2)} dBFS，已整体收敛到 0.99（句间有重叠）`)
    }
    const durationSec = Number((totalFrames / sampleRate).toFixed(3))
    const peakDb = Number(toDb(peakOf(pcm)).toFixed(1))
    const rmsDb = Number(toDb(rmsOf(pcm)).toFixed(1))

    const score = buildScore({
      // A rest is a singing instruction, not a note: the saved score holds only
      // sung notes, and the silence is already part of the material timeline.
      notes: notes
        .filter((note) => note[2] !== null)
        .map(([start, dur, midi, lyric]) => ({ start, dur, midi, lyric })),
      method: earsJob ? 'ears' : 'direct',
      phrases: plans.map((plan, index) => {
        const upper = index + 1 < plans.length ? plans[index + 1].start : Infinity
        const ends = notes
          .filter((note) => note[0] >= plan.start - 1e-6 && note[0] < upper - 1e-6)
          .map((note) => note[0] + note[1])
        const chunk = chunks[index]
        const materialStart = plan.start
        return {
          scoreStart: plan.start,
          scoreEnd: Math.max(...ends, plan.start + 1e-3),
          materialStart,
          materialEnd: materialStart + chunk.mono.length / sampleRate,
        }
      }),
      voicebank: voicebank ?? null,
      device: usedDevice,
      sampleRate,
      materialDurationSec: durationSec,
      durationSec,
    })

    const target = join(scratchDir, `sing-${stamp}.wav`)
    await writeWavFile(target, pcm, sampleRate, 16)
    const trackName = (typeof args.trackName === 'string' && args.trackName.trim()) ? args.trackName.trim() : '演唱'
    const attached = await attachMaterialFile(workspaceRoot, projectId, target, {
      kind: 'sing',
      trackName,
      category: 'tts',
      snapshot: { text: phraseInfo.map((p) => p.text).join(''), device: usedDevice },
      snapshotKind: 'sing',
      score,
      tool: 'anyaudio_sing',
      label: (phraseInfo.map((p) => p.text).join('') || '演唱').slice(0, 24),
      startSec,
      autoStart: true,
      allowOverlap: false,
      peakDb,
      rmsDb,
      signal: exec?.signal,
    })
    const delivered = await deliverCopy(target, deliveryPath({
      workspaceRoot,
      outputDir: exec?.arrangementRoot ? null : config.output?.dir,
      requested: args.output,
      stagedPath: target,
    }))
    const projectCopy = join(projectDir(workspaceRoot, projectId), attached.file)
    await rm(scratchDir, { recursive: true, force: true })

    return {
      ok: true,
      projectId,
      file: relativeToWorkspace(workspaceRoot, projectCopy),
      absolutePath: projectCopy,
      ...(delivered ? { delivered: relativeToWorkspace(workspaceRoot, delivered), deliveredAbsolutePath: delivered } : {}),
      attached,
      score: {
        file: scoreRelPath(attached.materialId),
        editable: true,
        notes: score.notes.length,
        phrases: score.phrases.length,
        voicebank: score.voicebank,
        device: score.device,
      },
      phrases: phraseInfo,
      reference,
      durationSec,
      sampleRate,
      peakDb,
      rmsDb,
      device: usedDevice,
      voicebank,
      warnings,
    }
  },
})

export function registerSingTool(ctx) {
  return ctx.tools.register(singToolDefinition)
}
