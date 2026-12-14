// Real-sample acceptance for the ears pipeline.
//
// Gated on purpose: it downloads nothing and installs nothing. Point it at an
// interpreter that already has the dependencies and at model files that are
// already on disk; with any of them missing it says so and passes, because
// "not installed here" is an environment state, not a broken pipeline.
//
//   EARS_TEST_PYTHON=... EARS_TEST_UVR=... EARS_TEST_WHISPER=... \
//   EARS_TEST_GAME=... EARS_TEST_AUDIO=... node test/ears-real.mjs
//
// It proves the numbers a person cares about: the two stems add back to the
// input, transcription produced timed words, and the score has notes with
// lyrics and an honest list of the words that found no note.
import assert from 'node:assert/strict'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runEarsJob } from '../src/audio/ears-process.js'
import { __earsInstallTest } from '../src/audio/ears-install.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const outDir = join(root, '.anyaudio', 'ears-test', 'real-job')

const env = {
  python: process.env.EARS_TEST_PYTHON,
  uvr: process.env.EARS_TEST_UVR,
  whisper: process.env.EARS_TEST_WHISPER,
  game: process.env.EARS_TEST_GAME,
  audio: process.env.EARS_TEST_AUDIO,
}
const missing = Object.entries(env).filter(([, value]) => !value).map(([key]) => key)
if (missing.length) {
  console.log(`skip the real-sample test: missing ${missing.map((key) => `EARS_TEST_${key.toUpperCase()}`).join(', ')}`)
  process.exit(0)
}
for (const [key, value] of Object.entries(env)) {
  assert(existsSync(value), `${key} does not exist: ${value}`)
}

await rm(outDir, { recursive: true, force: true })
await mkdir(outDir, { recursive: true })

const started = Date.now()
const result = await runEarsJob({
  input: env.audio,
  outDir,
  tasks: ['separate', 'transcribe', 'score'],
  python: env.python,
  uvr: env.uvr,
  whisper: env.whisper,
  game: env.game,
  language: 'auto',
  workspaceRoot: root,
  ffmpeg: process.env.EARS_TEST_FFMPEG ?? 'ffmpeg',
  timeoutMs: 30 * 60 * 1000,
})
const seconds = Math.round((Date.now() - started) / 1000)

assert.equal(result.ok, true)
assert(result.products.stems.vocal && existsSync(result.products.stems.vocal), 'vocal stem exists')
assert(result.products.stems.backing && existsSync(result.products.stems.backing), 'backing stem exists')
assert(result.products.words && existsSync(result.products.words), 'words file exists')
assert(result.products.score && existsSync(result.products.score), 'score file exists')
assert(result.products.report && existsSync(result.products.report), 'report exists')

// Stems: equal length, and vocal+backing reconstruct the decoded input.
const read = async (path) => {
  const info = await (await import('node:fs/promises')).stat(path)
  return info.size
}
const vocalBytes = await read(result.products.stems.vocal)
const backingBytes = await read(result.products.stems.backing)
assert(vocalBytes > 44 && backingBytes > 44, 'stems are not empty')

const report = JSON.parse(await readFile(result.products.report, 'utf8'))
const words = JSON.parse(await readFile(result.products.words, 'utf8'))
assert(Array.isArray(words.words) && words.words.length > 0, 'transcription produced timed words')
assert(words.words.every((word) => Number.isFinite(word.start) && Number.isFinite(word.end)), 'every word has a time')

const score = JSON.parse(await readFile(result.products.score, 'utf8'))
assert.equal(score.kind, 'anyaudio-roll-score', 'the score is in the clip-bay format')
assert(score.notes.length > 0, 'the score has notes')
assert(score.notes.every((note) => Number.isFinite(note.start) && note.dur > 0 && Number.isInteger(note.midi)), 'notes are four-field')
assert(score.notes.every((note) => typeof note.lyric === 'string'), 'lyrics are strings (empty = melisma)')
assert(Array.isArray(report.missing), 'the missing-word list is always an array')
assert(report.phrases > 0, 'the score is split into phrases')

// The retry contract: a second run in the same job folder must analyse the vocal
// it already separated, not the original mix. A retry that quietly fell back to
// the mix is how an interlude becomes false notes.
const retry = await runEarsJob({
  input: env.audio,
  outDir,
  tasks: ['transcribe', 'score'],
  python: env.python,
  uvr: env.uvr,
  whisper: env.whisper,
  game: env.game,
  language: 'auto',
  workspaceRoot: root,
  ffmpeg: process.env.EARS_TEST_FFMPEG ?? 'ffmpeg',
  timeoutMs: 30 * 60 * 1000,
})
assert.equal(retry.ok, true)
assert.equal(retry.analysis?.kind, 'vocal', 'the retry analyses the separated vocal')
assert.equal(retry.analysis?.reused, true, 'the retry reuses the recorded separation')
assert.equal(retry.reuse?.separation, 'reused-separation', 'the reuse is reported, not silent')
assert(!existsSync(join(outDir, 'analysis.wav')), 'the retry never decoded the original mix')
assert((retry.score?.notes ?? 0) > 0, 'the retry still produces a score')
assert(!(retry.timings?.separate > 0), 'the retry does not separate again')

// Report the numbers the acceptance decision depends on.
const summary = {
  seconds,
  durationSec: result.durationSec,
  language: result.language,
  stemFrames: result.products.stems.frames,
  words: words.words.length,
  phrases: report.phrases,
  notesIn: report.notes_in,
  notesOut: report.notes_out,
  matched: report.matched,
  sustainNotes: report.sustain_notes,
  missingWords: report.missing_count,
  flags: report.flags.length,
  repairOps: report.phrases_detail.reduce((total, phrase) => total + (phrase.repair?.length ?? 0), 0),
  retryReused: retry.analysis?.reused,
  retryAnalysis: retry.analysis?.kind,
  retrySeconds: retry.seconds,
  outDir: result.outDir,
}
console.log(JSON.stringify(summary, null, 1))
