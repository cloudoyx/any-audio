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
    'Synthesise singing locally: notes with lyrics in → a sung WAV on its own track in the clip bay project. ' +
    'This is real singing synthesis (DiffSinger), not composing or narration. ' +
    'Call it whenever the user wants a song, a melody sung, lyrics set to notes, or a vocal line — no need to name this tool explicitly. ' +
    'Pass projectId (create one with anyaudio_project first); the sung voice is added as material on a separate ' +
    'human-voice track (kind: sing, same mixing class as narration) so the person can open, play and adjust it. ' +
    'Note format — each note is [startSec, durSec, midi, lyric]: startSec = absolute seconds on the song timeline, ' +
    'durSec = length in seconds, midi = MIDI pitch (use null for a rest), lyric = the lyric syllable. ' +
    'A dragged syllable (melisma, one character over several notes) is ONE note with the character plus following notes with an empty lyric "" — ' +
    'never write the character on every note. Notes are automatically split at rests into phrases; each phrase is sung on its own and placed ' +
    'back at its original time, so rests stay silent and the material timeline matches the score. This is the only mode (no whole-song-in-one-pass switch). ' +
    'When the song came from anyaudio_ears, pass earsJob (the job folder name under .anyaudio/ears/) instead of notes: the tool reads that job\'s ' +
    'score.json/report.json itself, keeps the real phrase boundaries, the original time, pitch and sustains, and inserts the rests the engine needs ' +
    '(without them a whole song is sung as one segment). Do NOT copy the ears notes by hand and do NOT rewrite the song from memory. ' +
    'For small lyric fixes pass lyricEdits [{index, lyric}] (0-based note index in that job\'s score.json); only the lyric changes, the base score is never modified. ' +
    'Use lyricEdits for review, not for rewriting: every change needs evidence (the transcript, the person\'s lyric line, or the ears report\'s missing/flags), ' +
    'stays inside that phrase, and changes only the lyric — never pitch, start, duration or sustains, never a note added or removed, and never a guessed character ' +
    'to make a line look complete. Leave unresolved doubts in the reply. A supplied lyrics string is not automatically the correction. ' +
    'The full score — pitch, start, duration, lyric, voicebank and device — is saved with the material, so the clip bay\'s roll window can edit ' +
    'those exact notes later and re-sing only the affected phrases without touching the original audio. ' +
    'The engine corrects polyphonic characters by reading the whole lyric line (e.g. 银行 → h ang). ' +
    'When singing a named existing song and the person supplied no recording, look up its real score first (do not invent the melody from memory) and tell the person ' +
    'which song and score source you used, the key/tempo, and where you applied slurs and breaths — so if the result is not to their taste they know it is a score matter, ' +
    'not a plugin limitation. If the person supplied their own recording of that song, the recording is the performance: keep its sung melody and timing (use the ears ' +
    'to get the score) and do not replace it with a web score. ' +
    'Regenerating one line is the core strength: sing a four-line song, then only re-run this tool with the 3rd line\'s notes to replace just that line ' +
    '(change the score / voicebank / melody), and use the clip bay\'s split-and-replace to cut the old line and drop in the new — ' +
    'no need to regenerate the whole song. For a cover, the mix belongs to the project: add the original backing at its original start with the import default gain ' +
    '(no auto-gain, no fades), keep the sung vocal at that same default gain, and check the render peak instead of normalising twice or adding a fade-out the source does not have. ' +
    'The first call may take a while (the runtime and voicebank must be installed).',
  parameters: {
    type: 'object',
    properties: {
      notes: {
        type: 'array',
        description: 'Song notes in four-field form: [startSec, durSec, midi|null, lyric]. startSec and durSec are numbers, midi is an integer or null for a rest, lyric is a string (empty = melisma continuing the previous character). Absolutely positioned in seconds; the tool zeroes each phrase before sending it to the engine. For a named song with no recording, write the melody from a real score and say which source; never paste an ears score here — pass earsJob. Pass either notes or earsJob, never both.',
        items: {
          type: 'array',
          items: { oneOf: [{ type: 'number' }, { type: 'string' }, { type: 'null' }] },
        },
      },
      earsJob: {
        type: 'string',
        description: 'Name of a finished anyaudio_ears job under <workspace>/.anyaudio/ears/<name> (e.g. "danyuanrenchangjiu"). The tool reads score.json + report.json from that job, keeps every note\'s original start/dur/pitch/sustain, assembles the real phrases with explicit rests, and skips a lyric-less interlude. When the person supplied their own recording, that job\'s score is that performance, not a stand-in. Mutually exclusive with notes. Only job folder names are accepted (no paths, no ..).',
      },
      lyricEdits: {
        type: 'array',
        description: 'Lyric review when earsJob is used: [{index, lyric}] with index = 0-based note index in that job\'s score.json. Only the lyric of that note changes; timing, pitch, sustains and the ears job on disk are untouched. Each change needs evidence from the transcript, the supplied lyric line or the report\'s missing/flags, must stay inside that note\'s phrase, and must not guess a character, add a note or cross a phrase boundary. Unresolved doubts stay as doubts in the reply; a supplied lyrics string is not automatically the correction. There is no fixed count limit (a Chinese song may need many homophone fixes), but each note appears at most once and every index must exist. Do not use this to rewrite a whole song.',
        items: {
          type: 'object',
          properties: {
            index: { type: 'integer', description: '0-based note index in the ears job\'s score.json.' },
            lyric: { type: 'string', description: 'New lyric for that one note (empty string keeps it a sustain).' },
          },
          required: ['index', 'lyric'],
        },
      },
      projectId: { type: 'string', description: 'The clip bay project this singing belongs to. Required: run anyaudio_project mode:"create" first when the task has no project yet.' },
      voicebank: { type: 'string', description: 'Optional voicebank name or directory; defaults to the configured/installed voicebank.' },
      device: { type: 'string', enum: ['auto', 'cpu', 'cuda'], description: 'Optional inference device; defaults to the configured device. A device change recycles the singing process.' },
      trackName: { type: 'string', description: 'Optional name for the vocal track, default 演唱.' },
      startSec: { type: 'number', description: 'Where the sung voice starts on the project timeline, default 0.' },
      output: { type: 'string', description: 'Optional extra copy of the sung WAV. The project\'s own copy is always written under the project folder.' },
      maxSeconds: { type: 'number', description: 'Safety cap on total audio length in seconds, default 300.' },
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
          type: ['object', 'null'],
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
    const workspaceRoot = await workspaceRootOf(exec)
    const projectId = requireProjectId(args, 'anyaudio_sing')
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
    const voicebank = args.voicebank ?? config.singing?.voicebank ?? undefined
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
          warnings.push(`第 ${index + 1} 句「${item.word}」声库查不到读音，只丢这个字、按延音唱，音的时间不变`)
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
    // The engine already levels every phrase on its own (-6 dBFS peak). The only
    // way the sum can leave full scale is phrases overlapping; converge that once
    // and say so instead of normalising the phrases a second time.
    const summedPeak = peakOf(pcm)
    if (summedPeak > 0.99) {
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
      outputDir: config.output?.dir,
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
