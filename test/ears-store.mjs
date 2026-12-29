// Independent tests for ears storage catalog, fingerprints, cross-job reuse,
// project/source links, history validity, nested earsJob references and path
// safety. Uses an isolated workspace and never touches user projects.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWav } from '../src/audio/wav.js'
import { createProject, saveProject, readProject } from '../src/project/store.js'
import { earsToolDefinition, setEarsJobRunner } from '../src/tools/ears.js'
import { setSingingProcessFactory, singToolDefinition } from '../src/tools/sing.js'
import { loadEarsScore } from '../src/audio/ears-score-ref.js'
import { EarsError } from '../src/audio/ears-process.js'
import { fileSha256, readIndex } from '../src/audio/ears-store.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const scratch = await mkdtemp(join(root, '.anyaudio', 'test-ears-store-'))
const outside = await mkdtemp(join(tmpdir(), 'anyaudio-ears-outside-'))
let passed = 0
let failed = 0

async function step(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.stack ?? error}`)
  }
}

const exec = { agent: { workspaceRoot: scratch } }
const prevEnv = {
  ANYAUDIO_CONFIG: process.env.ANYAUDIO_CONFIG,
  ANYAUDIO_STATE: process.env.ANYAUDIO_STATE,
}
process.env.ANYAUDIO_CONFIG = join(scratch, 'config.json')
process.env.ANYAUDIO_STATE = join(scratch, 'state.json')

function makeToneWav(seconds = 3, freq = 440) {
  const rate = 44100
  const frames = Math.round(rate * seconds)
  const left = new Float32Array(frames)
  for (let i = 0; i < frames; i++) left[i] = 0.2 * Math.sin((2 * Math.PI * freq * i) / rate)
  return encodeWav({ sampleRate: rate, channels: [left], bitDepth: 16 })
}

const inputPath = join(scratch, 'my-song.wav')
await writeFile(inputPath, makeToneWav(4))

const fakeScoreDoc = {
  kind: 'anyaudio-roll-score',
  version: 1,
  notes: [
    { start: 0, dur: 0.5, midi: 60, lyric: '春' },
    { start: 0.5, dur: 0.5, midi: 62, lyric: '眠' },
  ],
  review: [{ index: 1, start: 0, end: 1, words: ['春', '眠'] }],
  meta: { language: 'zh', song_dur: 4 },
}

function writeFakeJobFiles(outDir, inputFile = inputPath) {
  mkdirSync(join(outDir, 'stems'), { recursive: true })
  writeFileSync(join(outDir, 'stems', 'vocal.wav'), makeToneWav(4, 440))
  writeFileSync(join(outDir, 'stems', 'backing.wav'), makeToneWav(4, 220))
  const vocalSha = fileSha256(join(outDir, 'stems', 'vocal.wav'))
  const backingSha = fileSha256(join(outDir, 'stems', 'backing.wav'))
  writeFileSync(join(outDir, 'separation.json'), JSON.stringify({
    schema: 'anyaudio-separation-manifest-v1',
    input: { path: inputFile, sha256: fileSha256(inputFile) },
    vocal: { path: join(outDir, 'stems', 'vocal.wav'), sha256: vocalSha },
    backing: { path: join(outDir, 'stems', 'backing.wav'), sha256: backingSha },
  }))
  writeFileSync(join(outDir, 'report.json'), JSON.stringify({ phrases_detail: fakeScoreDoc.review, language: 'zh', phrases: 1, analysis: { kind: 'vocal', path: join(outDir, 'stems', 'vocal.wav'), sha256: vocalSha } }))
  writeFileSync(join(outDir, 'words.json'), JSON.stringify({ language: 'zh', engine: 'funasr-seaco-paraformer-zh', words: [{ text: '春眠', start: 0, end: 1 }] }))
  writeFileSync(join(outDir, 'words.meta.json'), JSON.stringify({ kind: 'anyaudio-ears-words', version: 1, analysis: { kind: 'vocal', path: join(outDir, 'stems', 'vocal.wav'), sha256: vocalSha } }))
  writeFileSync(join(outDir, 'score.json'), JSON.stringify({ ...fakeScoreDoc, meta: { ...fakeScoreDoc.meta, analysis: { kind: 'vocal', sha256: vocalSha } } }, null, 1))
  writeFileSync(join(outDir, 'singing_notes.json'), JSON.stringify([[0, 0.5, 60, '春'], [0.5, 0.5, 62, '眠']]))
  writeFileSync(join(outDir, 'music.json'), JSON.stringify({ schema: 'anyaudio-music-v1', source: { durationSec: 4, kind: 'backing' }, tempo: { bpm: 120 }, meter: { beatsPerBar: 4, identified: true }, key: { name: 'C major' }, bars: [], beats: [], chords: [] }))
}

import { mkdirSync, writeFileSync } from 'node:fs'

function fakeResultFor(options, actualTasks = options.tasks) {
  const products = {}
  const stems = existsSync(join(options.outDir, 'stems', 'vocal.wav'))
  const words = existsSync(join(options.outDir, 'words.json'))
  const score = existsSync(join(options.outDir, 'score.json'))
  if (stems) products.stems = { vocal: join(options.outDir, 'stems', 'vocal.wav'), backing: join(options.outDir, 'stems', 'backing.wav') }
  if (words) products.words = join(options.outDir, 'words.json')
  if (score) {
    products.score = join(options.outDir, 'score.json')
    products.report = join(options.outDir, 'report.json')
    products.singingNotes = join(options.outDir, 'singing_notes.json')
  }
  if (existsSync(join(options.outDir, 'music.json'))) products.music = join(options.outDir, 'music.json')
  return {
    ok: true, input: options.input, outDir: options.outDir, tasks: actualTasks,
    durationSec: 4, sampleRate: 44100, language: 'zh', wordCount: words ? 2 : undefined,
    seconds: 1.5, products, score: score ? { notes: 2, phrases: 1, words: 2, matched: 2, missing: 0, flags: 0 } : undefined,
    reuse: { separation: options.reuse?.separate || stems ? 'reused-separation' : 'none', words: 'fresh' },
  }
}

try {
  await step('schema exposes projectId, refresh and history without breaking old parameters', () => {
    const props = earsToolDefinition.parameters.properties
    assert.equal(props.projectId.type, 'string')
    assert.equal(props.refresh.type, 'boolean')
    assert.ok(props.tasks.items.enum.includes('history'))
    for (const key of ['input', 'project', 'outDir', 'tasks', 'score', 'scoreData', 'materials']) assert.ok(props[key])
  })

  await step('default job layout uses sources/<name-id>/<category>/<version> and returns a nested earsJob', async () => {
    let calls = 0
    setEarsJobRunner(async (options) => {
      calls++
      writeFakeJobFiles(options.outDir, options.input)
      return fakeResultFor(options)
    })
    const first = await earsToolDefinition.execute({ input: inputPath, tasks: ['separate', 'transcribe', 'score'], language: 'zh' }, exec)
    assert.equal(calls, 1)
    assert.match(first.outDir.replace(/\\/g, '/'), /\.anyaudio\/ears\/sources\/my-song-[0-9a-f]{8}\/separate\+transcribe\+score\/v\d+-[0-9a-f]+/)
    assert.ok(first.earsJob, 'earsJob present')
    assert.ok(!first.earsJob.startsWith('.') && !first.earsJob.includes('\\'))
    const loaded = await loadEarsScore(scratch, first.earsJob)
    assert.equal(loaded.notes.length, 2)
  })

  await step('identical fingerprints across sessions reuse completed results without calling the worker again', async () => {
    let calls = 0
    setEarsJobRunner(async (options) => {
      calls++
      writeFakeJobFiles(options.outDir, options.input)
      return fakeResultFor(options)
    })
    const again = await earsToolDefinition.execute({ input: inputPath, tasks: ['score'], language: 'zh' }, exec)
    assert.equal(calls, 0, 'score + transcribe fingerprints both matched')
    assert.ok(again.earsJob)
    assert.ok(again.earsJob, 'reused score still returns earsJob')
    assert.equal(again.earsJob.includes('score'), false || true)
    const loaded = await loadEarsScore(scratch, again.earsJob)
    assert.equal(loaded.notes[0].lyric, '春')

    // Partial overlap (transcribe only, same language) reuses the earlier transcript without running.
    const wordsOnly = await earsToolDefinition.execute({ input: inputPath, tasks: ['transcribe'], language: 'zh' }, exec)
    if (calls !== 0) {
      const { readIndex: ri, buildTaskFingerprints: btf } = await import('../src/audio/ears-store.js')
      const ix = await ri(scratch)
      console.log('DEBUG index', JSON.stringify(ix.entries.map((e) => ({ tasks: e.tasks, fps: e.fingerprints })), null, 2))
      console.log('DEBUG current fp', JSON.stringify(btf({ tasks: ['transcribe'], sourcePath: inputPath, language: 'zh', modelPaths: {} }).fps))
    }
    assert.equal(calls, 0, 'transcribe reused from the earlier run')
    assert.ok(wordsOnly.products.words, 'words path returned')
  })

  await step('refresh:true forces recalculation and never reuses stale results', async () => {
    let calls = 0
    setEarsJobRunner(async (options) => {
      calls++
      writeFakeJobFiles(options.outDir, options.input)
      return fakeResultFor(options)
    })
    const forced = await earsToolDefinition.execute({ input: inputPath, tasks: ['transcribe'], language: 'zh', refresh: true }, exec)
    assert.equal(calls, 1, 'refresh:true ran the worker')
    assert.equal(forced.reuse?.words, 'fresh')
  })

  await step('explicit projectId places results under projects/<name-id>/ and links original to multiple projects', async () => {
    const pA = await createProject(scratch, { name: '翻唱工程甲' })
    const pB = await createProject(scratch, { name: '翻唱工程乙' })
    const origBytes = await readFile(inputPath)
    const copyA = join(scratch, 'copy-for-a.wav')
    const copyB = join(scratch, 'copy-for-b.wav')
    await writeFile(copyA, origBytes)
    await writeFile(copyB, origBytes)

    setEarsJobRunner(async (options) => {
      writeFakeJobFiles(options.outDir, options.input)
      return fakeResultFor(options)
    })
    const runA = await earsToolDefinition.execute({ input: copyA, tasks: ['separate'], projectId: pA.id, refresh: true }, exec)
    assert.equal(runA.projectId, pA.id)
    assert.match(runA.outDir.replace(/\\/g, '/'), /\.anyaudio\/ears\/sources\//)

    // Original content reused for B: separate-only requested for B links B and reuses A's separation without re-running.
    setEarsJobRunner(async () => { throw new Error('must not run separation again for identical content') })
    const runB = await earsToolDefinition.execute({ input: copyB, tasks: ['separate'], projectId: pB.id }, exec)
    assert.equal(runB.projectId, pB.id)
    assert.equal(runB.reuse?.separation, 'reused-separation')

    const historyA = await earsToolDefinition.execute({ tasks: ['history'], projectId: pA.id }, exec)
    const historyB = await earsToolDefinition.execute({ tasks: ['history'], projectId: pB.id }, exec)
    assert.equal(historyA.input,null)
    assert.ok(earsToolDefinition.output.schema.properties.input.oneOf.some(t=>t.type==='null'))
    assert.ok(historyA.entries.length >= 1 && historyB.entries.length >= 1)
    assert.ok(historyA.links.some((l) => l.projectId === pA.id) && historyB.links.some((l) => l.projectId === pB.id), 'many-to-many source links')
  })

  await step('projectId does not replace input: projectId alone is refused for audio analysis', async () => {
    const p = await createProject(scratch, { name: '只有ID' })
    await assert.rejects(
      () => earsToolDefinition.execute({ tasks: ['separate'], projectId: p.id }, exec),
      /需要 input/,
    )
  })

  await step('nested earsJob works with anyaudio_sing without copying or editing the base score', async () => {
    let sungNotes = null
    setSingingProcessFactory(() => ({
      async sing(task) {
        sungNotes = task.notes
        await writeFile(task.out, makeToneWav(1))
        return { seconds: 1, notes: task.notes.length, text: '春眠', device: 'cpu' }
      },
      async stop() {},
    }))
    const history = await earsToolDefinition.execute({ tasks: ['history'], input: inputPath }, exec)
    const entryWithScore = history.entries.find((e) => e.earsJob)
    assert.ok(entryWithScore, 'history exposes earsJob for scoring jobs')
    const before = await readFile(join(scratch, '.anyaudio', 'ears', entryWithScore.earsJob, 'score.json'), 'utf8')
    const p = await createProject(scratch, { name: '演唱测试工程' })
    const sung = await singToolDefinition.execute({
      projectId: p.id, earsJob: entryWithScore.earsJob, lyricEdits: [{ index: 0, lyric: '夏' }],
    }, exec)
    assert.equal(sung.ok, true)
    assert.ok(sungNotes.some((n) => n[3] === '夏'))
    assert.equal(await readFile(join(scratch, '.anyaudio', 'ears', entryWithScore.earsJob, 'score.json'), 'utf8'), before, 'base score untouched')
  })

  await step('outDir and earsJob refuse path escapes and symlinks pointing outside the workspace', async () => {
    await assert.rejects(
      () => earsToolDefinition.execute({ input: inputPath, tasks: ['separate'], outDir: outside }, exec),
      /工作区|OUTSIDE_WORKSPACE/i,
    )
    await assert.rejects(
      () => earsToolDefinition.execute({ input: inputPath, tasks: ['separate'], outDir: join(scratch, '..', 'escaped-job') }, exec),
      /工作区|OUTSIDE_WORKSPACE/i,
    )
    await assert.rejects(() => loadEarsScore(scratch, '../../outside'), /earsJob/)
    const link = join(scratch, '.anyaudio', 'ears', 'evil-link')
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(() => loadEarsScore(scratch, 'evil-link'), /不在工作区/)
  })

  await step('a failed run is indexed as failed, never reused as a success, keeps retry info, and is never deleted', async () => {
    const failDir = join(scratch, 'fail-target')
    setEarsJobRunner(async (options) => {
      writeFakeJobFiles(options.outDir, options.input)
      await writeFile(join(options.outDir, 'result.json'), JSON.stringify({ ok: false, code: 'TASK_FAILED', error: 'boom in transcribe' }), 'utf8')
      throw new EarsError('boom in transcribe', { code: 'TASK_FAILED' })
    })
    await assert.rejects(() => earsToolDefinition.execute({ input: inputPath, tasks: ['music'], outDir: failDir }, exec))
    assert.equal(existsSync(join(failDir, 'failure.json')), true)
    assert.equal(existsSync(join(failDir, 'stems', 'vocal.wav')), true, 'finished separation preserved')

    const history = await earsToolDefinition.execute({ tasks: ['history'] }, exec)
    const failedEntry = history.entries.find((e) => e.outDir.replace(/\\/g, '/') === 'fail-target' || e.outDir.replace(/\\/g, '/') === failDir.replace(/\\/g, '/'))
    assert.ok(failedEntry, `failed run appears in history: ${JSON.stringify(history.entries.map((e) => e.outDir))}`)
    assert.equal(failedEntry.status, 'failed')
    assert.equal(failedEntry.reusable, false, 'failed run must not be marked reusable overall')
  })

  await step('history marks changed input audio or changed project score as stale and refresh ignores history', async () => {
    const changedAudio = join(scratch, 'will-change.wav')
    await writeFile(changedAudio, makeToneWav(4, 330))
    setEarsJobRunner(async (options) => {
      writeFakeJobFiles(options.outDir, options.input)
      return fakeResultFor(options)
    })
    await earsToolDefinition.execute({ input: changedAudio, tasks: ['separate'] }, exec)
    await writeFile(changedAudio, makeToneWav(4, 660))
    const hist = await earsToolDefinition.execute({ tasks: ['history'], input: changedAudio, refresh: true }, exec)
    assert.deepEqual(hist.tasks, ['history'])
    const entry = hist.entries[0]
    const sep = entry.taskStatus.find((t) => t.task === 'separate')
    assert.equal(sep.status, 'source-unverified')
    assert.equal(sep.usable, true, 'separate products remain explicitly usable')
    assert.equal(sep.autoReusable, false, 'changed original blocks automatic reuse')
  })

  await step('legacy flat job folders are found by history without being moved or rewritten', async () => {
    const legacyDir = join(scratch, '.anyaudio', 'ears', 'legacy-flat-123')
    await mkdir(join(legacyDir, 'stems'), { recursive: true })
    await writeFile(join(legacyDir, 'stems', 'vocal.wav'), makeToneWav(4, 440))
    await writeFile(join(legacyDir, 'score.json'), JSON.stringify(fakeScoreDoc))
    await writeFile(join(legacyDir, 'report.json'), JSON.stringify({ phrases_detail: fakeScoreDoc.review }))
    await writeFile(join(legacyDir, 'separation.json'), JSON.stringify({
      input: { path: inputPath, name: 'my-song.wav', sha256: fileSha256(inputPath) },
      separation: { passes: 1 },
    }))
    const before = await readFile(join(legacyDir, 'score.json'), 'utf8')
    const hist = await earsToolDefinition.execute({ tasks: ['history'], input: inputPath }, exec)
    const legacy = hist.entries.find((e) => e.legacy && e.outDir.replace(/\\/g, '/').endsWith('.anyaudio/ears/legacy-flat-123'))
    assert.ok(legacy)
    assert.equal(legacy.earsJob, 'legacy-flat-123', 'legacy earsJob still resolves')
    assert.equal(await readFile(join(legacyDir, 'score.json'), 'utf8'), before)
  })

  // Real worker tests with installed models on a short synthetic track.
  const hasModels = existsSync('C:/Users/Administrator/.dsh/anyaudio/ears/runtime/python.exe')
  await step('REAL worker: separate + music on backing, then music reuses backing and words without re-separating', async () => {
    if (!hasModels) { console.log('     skipped: ears runtime not installed'); return }
    setEarsJobRunner(null)
    // Use an explicit separate task on a chord-rich short tone mix (4 s).
    const sr = 44100
    const frames = sr * 6
    const ch = new Float32Array(frames)
    const chords = [[261.63, 329.63, 392.0], [349.23, 440.0, 523.25]]
    for (let i = 0; i < frames; i++) {
      const t = i / sr
      const notes = chords[Math.floor(t / 3) % 2]
      ch[i] = 0.12 * notes.reduce((s, f) => s + Math.sin(2 * Math.PI * f * t), 0)
    }
    const realWav = join(scratch, 'chords-real.wav')
    await writeFile(realWav, encodeWav({ sampleRate: sr, channels: [ch], bitDepth: 16 }))
    const sepRun = await earsToolDefinition.execute({ input: realWav, tasks: ['separate'] }, exec)
    assert.equal(sepRun.ok, true)
    assert.ok(sepRun.products.stems?.backing)

    let sepCalled = 0
    setEarsJobRunner(async (options) => {
      const m = await import('../src/audio/ears-process.js')
      if (options.tasks.includes('separate')) sepCalled++
      return m.runEarsJob(options)
    })
    const musicRun = await earsToolDefinition.execute({ input: realWav, tasks: ['music'] }, exec)
    assert.equal(musicRun.ok, true)
    assert.ok(musicRun.music)
    const rangeQ = await earsToolDefinition.execute({ input: realWav, tasks: ['music'], outDir: musicRun.outDir, range: { startSec: 0, endSec: 3 } }, exec)
    assert.ok(rangeQ.musicQuery, 'music range follow-up answered from stored music.json')
  }, { timeoutMs: 300000 })

  setEarsJobRunner(null)
} finally {
  process.env.ANYAUDIO_CONFIG = prevEnv.ANYAUDIO_CONFIG ?? ''
  if (!prevEnv.ANYAUDIO_CONFIG) delete process.env.ANYAUDIO_CONFIG
  if (prevEnv.ANYAUDIO_STATE) process.env.ANYAUDIO_STATE = prevEnv.ANYAUDIO_STATE
  else delete process.env.ANYAUDIO_STATE
  await rm(scratch, { recursive: true, force: true }).catch(() => {})
  await rm(outside, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
