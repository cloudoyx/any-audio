#!/usr/bin/env node
/**
 * 耳朵谱面引用 → anyaudio_sing 的独立测试（不需要模型、不碰用户工程）。
 *
 * 验证四件事：
 *   1. earsJob 只认工作区 .anyaudio/ears/<任务>，路径穿越和绝对路径都拒绝；
 *   2. 组装按真实分句插休止，起点/时长/音高/延音原样保留，间奏段不送唱；
 *   3. lyricEdits 只改指定音符的歌词，底谱文件一个字节都不动；
 *   4. 回包是紧凑摘要（每句一行、不带整份音符表）。
 *
 * 真实整曲用 EARS_REAL_JOB 指定一个已完成的耳朵任务目录（默认跳过），
 * 测试会把它复制到临时工作区的 .anyaudio/ears/ 下再验证，用户原目录只读。
 *
 * Run: node test/ears-sing-ref.mjs
 *      EARS_REAL_JOB="D:/…/.anyaudio/ears/danyuanrenchangjiu" node test/ears-sing-ref.mjs
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { mkdir, writeFile, cp, rm, symlink, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWav } from '../src/audio/wav.js'
import {
  assembleSingingNotes, earsJobNameOfDir, loadEarsScore, summarizeEarsScore,
} from '../src/audio/ears-score-ref.js'
import { createProject } from '../src/project/store.js'
import { projectDir } from '../src/project/paths.js'
import { readScoreFile } from '../src/project/score.js'
import { setSingingProcessFactory, singToolDefinition } from '../src/tools/sing.js'
import { earsToolDefinition, setEarsJobRunner } from '../src/tools/ears.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = join(repoRoot, '.anyaudio', 'test-ears-sing-ref')
const workspace = join(scratch, 'ws')
const earsRoot = join(workspace, '.anyaudio', 'ears')

let passed = 0
let failed = 0
async function test(name, run) {
  try {
    await run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.stack ?? error}`)
  }
}
const sha = async (path) => createHash('sha256').update(await readFile(path)).digest('hex')

await rm(scratch, { recursive: true, force: true })
await mkdir(earsRoot, { recursive: true })

// 三句：A 正常、B 句首空词（上一句延音）、C 整句没有词（间奏）。
const JOB = 'job-synthetic'
const jobDir = join(earsRoot, JOB)
const synthetic = {
  kind: 'anyaudio-roll-score',
  version: 1,
  source: 'vocal.wav',
  notes: [
    { start: 0, dur: 0.5, midi: 60, lyric: '长' },
    { start: 0.5, dur: 0.5, midi: 64, lyric: '亭' },
    { start: 1, dur: 0.5, midi: 67, lyric: '' },
    { start: 3, dur: 0.4, midi: 62, lyric: '' },
    { start: 3.4, dur: 0.6, midi: 65, lyric: '外' },
    { start: 5, dur: 0.5, midi: 60, lyric: '' },
    { start: 5.5, dur: 0.5, midi: 62, lyric: '' },
  ],
  review: [
    { index: 1, start: 0, end: 1.5, words: ['长', '亭'], unmatched: [], no_initial_lyric: false },
    { index: 2, start: 3, end: 4, words: ['外'], unmatched: [], no_initial_lyric: true },
    { index: 3, start: 5, end: 6, words: [], unmatched: [], no_initial_lyric: true },
  ],
  meta: { language: 'zh', song_dur: 6 },
}
const syntheticReport = {
  language: 'zh', song_dur: 6, phrases: 3,
  missing: [{ phrase: 1, text: '词', start: 0.2, at: 'pickup' }],
  flags: [{ phrase: 3, kind: 'phrase shorter than the limit', detail: 1 }],
  boundary_kept: [],
  phrases_detail: synthetic.review,
}
await mkdir(jobDir, { recursive: true })
await writeFile(join(jobDir, 'score.json'), JSON.stringify(synthetic, null, 1), 'utf8')
await writeFile(join(jobDir, 'report.json'), JSON.stringify(syntheticReport, null, 1), 'utf8')
const scoreHash = await sha(join(jobDir, 'score.json'))

// Fake singing process: writes real short WAVs, records the notes it received.
let calls = []
setSingingProcessFactory(() => ({
  async sing(task) {
    calls.push({ notes: task.notes, out: task.out, method: task.method })
    const seconds = task.notes.reduce((sum, note) => sum + note[1], 0) + 0.3
    const frames = Math.max(1, Math.round(seconds * 44100))
    const channel = new Float32Array(frames)
    for (let i = 0; i < frames; i++) channel[i] = 0.2 * Math.sin(i / 40)
    await writeFile(task.out, encodeWav({ sampleRate: 44100, channels: [channel], bitDepth: 16 }))
    return { seconds, notes: task.notes.length, text: task.notes.map((n) => n[3]).filter(Boolean).join(''), device: 'cpu' }
  },
  async stop() {},
}))

const exec = { agent: { workspaceRoot: workspace }, signal: new AbortController().signal }

// ---------------------------------------------------------------------------
await test('earsJob accepts safe relative paths and folder names under .anyaudio/ears, and rejects escapes', async () => {
  for (const bad of ['../elsewhere', 'a/../../b', 'a\\b', 'C:/tmp/x', '/abs', './a', 'a/./b', '.', '..', '']) {
    await assert.rejects(loadEarsScore(workspace, bad), /earsJob|任务|目录/, `rejects ${JSON.stringify(bad)}`)
  }
  await assert.rejects(loadEarsScore(workspace, 'no-such-job'), /没有这个耳朵任务/)
})

await test('a job without score.json is refused instead of guessed', async () => {
  await mkdir(join(earsRoot, 'job-empty'), { recursive: true })
  await assert.rejects(loadEarsScore(workspace, 'job-empty'), /score\.json/)
})

await test('a job folder linked outside the ears root is refused', async () => {
  const outside = join(scratch, 'outside-job')
  await mkdir(outside, { recursive: true })
  await writeFile(join(outside, 'score.json'), JSON.stringify({
    notes: [{ start: 0, dur: 1, midi: 60, lyric: '啊' }],
    review: [{ index: 1, start: 0, end: 1, words: ['啊'] }],
  }), 'utf8')
  const link = join(earsRoot, 'job-link')
  await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir')
  try {
    await assert.rejects(loadEarsScore(workspace, 'job-link'), /不在工作区|耳朵任务目录/)
  } finally {
    await unlink(link).catch(() => rm(link, { force: true }))
  }
})

await test('earsJobNameOfDir recognises only job folders directly under .anyaudio/ears', () => {
  assert.equal(earsJobNameOfDir(workspace, jobDir), JOB)
  assert.equal(earsJobNameOfDir(workspace, scratch), null)
  assert.equal(earsJobNameOfDir(workspace, join(earsRoot, '..')), null)
  assert.equal(earsJobNameOfDir(workspace, join(earsRoot, 'no-such')), null)
})

await test('the loader keeps every note and finds the real phrases', async () => {
  const loaded = await loadEarsScore(workspace, JOB)
  assert.equal(loaded.earsJob, JOB)
  assert.equal(loaded.notes.length, 7)
  assert.equal(loaded.phrases.length, 3)
  assert.deepEqual(loaded.phrases.map((p) => p.notes.length), [3, 2, 2])
  assert.equal(loaded.phrases[0].noteFrom, 0)
  assert.equal(loaded.phrases[1].noteFrom, 3)
  assert.equal(loaded.phrases[2].sung, false, 'the lyric-less phrase is an interlude')
  assert.equal(loaded.warnings.length, 2, 'one missing word and one flag come from report.json')
})

await test('assembly inserts rests at real boundaries and protects time/pitch/sustain', async () => {
  const loaded = await loadEarsScore(workspace, JOB)
  const assembled = assembleSingingNotes(loaded)
  assert.deepEqual(assembled.notes, [
    [0, 0.5, 60, '长'],
    [0.5, 0.5, 64, '亭'],
    [1, 0.5, 67, ''],
    [1.5, 1.5, null, ''],
    [3, 0.4, 62, ''],
    [3.4, 0.6, 65, '外'],
  ], 'two sung phrases, a real 1.5 s rest between them, interlude skipped')
  assert.equal(assembled.stats.sungNotes, 5)
  assert.equal(assembled.stats.skippedPhrases, 1)
  assert.equal(assembled.stats.rests, 1)
  assert(assembled.warnings.some((w) => /第 2 句句首没有词/.test(w)), 'leading empty lyric is reported, not moved')
  assert(assembled.warnings.some((w) => /第 3 句.*间奏/.test(w)), 'interlude is reported as skipped')
})

await test('lyricEdits change one lyric only and never touch the base score', async () => {
  const loaded = await loadEarsScore(workspace, JOB)
  const assembled = assembleSingingNotes(loaded, { edits: [{ index: 4, lyric: '晚' }] })
  const before = [loaded.notes[4].start, loaded.notes[4].dur, loaded.notes[4].midi]
  const after = assembled.notes.find((note) => note[0] === 3.4)
  assert.equal(after[3], '晚')
  assert.deepEqual(after.slice(0, 3), before, 'time and pitch are untouched')
  assert.deepEqual(assembled.applied, [{ index: 4, before: '外', after: '晚' }])
  assert.equal(await sha(join(jobDir, 'score.json')), scoreHash, 'score.json bytes are unchanged')
})

await test('a lyric edit also updates the phrase text handed back', async () => {
  const loaded = await loadEarsScore(workspace, JOB)
  const assembled = assembleSingingNotes(loaded, { edits: [{ index: 4, lyric: '晚' }] })
  assert.equal(assembled.phrases[1].text, '晚', 'the reply quotes what this take actually sings')
  assert.equal(assembled.phrases[0].text, '长亭', 'phrases without edits keep their text')
})

await test('bad lyric edits are refused, not silently ignored', async () => {
  const loaded = await loadEarsScore(workspace, JOB)
  assert.throws(() => assembleSingingNotes(loaded, { edits: [{ index: 99, lyric: 'x' }] }), /index/)
  assert.throws(() => assembleSingingNotes(loaded, { edits: [{ index: 1, lyric: 3 }] }), /lyric/)
  assert.throws(
    () => assembleSingingNotes(loaded, { edits: [{ index: 1, lyric: 'a' }, { index: 1, lyric: 'b' }] }),
    /重复/,
  )
})

await test('the handoff summary is compact: one line per phrase, no note table', async () => {
  const loaded = await loadEarsScore(workspace, JOB)
  const summary = summarizeEarsScore(loaded)
  assert.equal(summary.notes, 7)
  assert.equal(summary.phrases_detail.length, 3)
  assert.deepEqual(summary.phrases_detail.map((p) => [p.from, p.to]), [[0, 2], [3, 4], [5, 6]])
  assert.equal(summary.earsJob, JOB)
  assert(!('notes_detail' in summary), 'no per-note payload')
  assert(JSON.stringify(summary).length < 2000, 'the handoff stays small')
})

await test('a big synthetic score still hands back a small summary', async () => {
  const big = { kind: 'anyaudio-roll-score', version: 1, notes: [], review: [], meta: { language: 'zh' } }
  for (let i = 0; i < 1200; i++) big.notes.push({ start: i * 0.5, dur: 0.45, midi: 60 + (i % 12), lyric: i % 8 === 0 ? '啊' : '' })
  for (let p = 0; p < 60; p++) big.review.push({ index: p + 1, start: p * 10, end: p * 10 + 10, words: ['啊'], no_initial_lyric: false })
  await mkdir(join(earsRoot, 'job-big'), { recursive: true })
  await writeFile(join(earsRoot, 'job-big', 'score.json'), JSON.stringify(big), 'utf8')
  const loaded = await loadEarsScore(workspace, 'job-big')
  const summary = summarizeEarsScore(loaded)
  assert.equal(summary.phrases_detail.length, 60)
  assert(JSON.stringify(summary).length < 8000, `summary too big: ${JSON.stringify(summary).length}`)
})

await test('a whole song worth of homophone fixes is accepted (no 40-edit cap)', async () => {
  const bigHash = await sha(join(earsRoot, 'job-big', 'score.json'))
  const loaded = await loadEarsScore(workspace, 'job-big')
  // 整首中文歌可能有一两百处同音字要改；下标必须真实、每个只改一次。
  const edits = Array.from({ length: 120 }, (_, i) => ({ index: i * 3, lyric: i % 2 ? '时' : '是' }))
  const assembled = assembleSingingNotes(loaded, { edits })
  assert.equal(assembled.applied.length, 120, 'every valid edit is applied')
  assert.equal(assembled.notes.length, 1200 + assembled.stats.rests, 'no note added or removed')
  assert.equal(assembled.stats.sungNotes, 1200)
  assert.equal(await sha(join(earsRoot, 'job-big', 'score.json')), bigHash, 'the base score is still untouched')
})

await test('anyaudio_sing takes earsJob + lyricEdits and sings the real phrases', async () => {
  calls = []
  const project = await createProject(workspace, { name: 'sing-ref' })
  const result = await singToolDefinition.execute({
    projectId: project.id,
    earsJob: JOB,
    lyricEdits: [{ index: 4, lyric: '晚' }],
    trackName: '主唱',
  }, exec)
  assert.equal(result.ok, true)
  assert.equal(calls.length, 2, 'two sung phrases → two engine calls')
  assert.deepEqual(calls[0].notes[0], [0, 0.5, 60, '长'], 'first phrase starts at zero for the engine')
  assert.deepEqual(calls[1].notes[0], [0, 0.4, 62, ''], 'second phrase is zeroed and starts on the sustained note')
  assert.deepEqual(calls[1].notes[1], [0.4, 0.6, 65, '晚'], 'the lyric edit reaches the engine')
  assert.equal(result.reference.earsJob, JOB)
  assert.equal(result.reference.sungNotes, 5)
  assert.equal(result.reference.skippedPhrases, 1)
  assert.equal(result.phrases[0].noteFrom, 0)
  assert.equal(result.phrases[0].noteTo, 2)
  assert.equal(result.phrases[1].noteFrom, 3)
  assert(result.warnings.some((w) => /第 2 句句首没有词/.test(w)))
  assert.equal(await sha(join(jobDir, 'score.json')), scoreHash, 'singing never rewrites the ears job')
  assert(JSON.stringify(result).length < 40000, 'sing result stays free of the note table')
  assert.equal(calls[0].method, 'ears', 'an ear-sourced take asks for the accepted singing method')
  const saved = await readScoreFile(projectDir(workspace, project.id), result.attached.materialId)
  assert.equal(saved.method, 'ears', 'the saved score remembers it is ear-sourced')
})

await test('a direct notes take keeps the original singing method and records it', async () => {
  calls = []
  const project = await createProject(workspace, { name: 'sing-direct' })
  const result = await singToolDefinition.execute({
    projectId: project.id,
    notes: [[0, 0.5, 60, '长'], [0.5, 0.5, 62, '亭'], [1, 0.5, 64, '外']],
  }, exec)
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].method, undefined, 'direct singing never asks for the accepted method')
  const saved = await readScoreFile(projectDir(workspace, project.id), result.attached.materialId)
  assert.equal(saved.method, 'direct')
  assert.equal(saved.notes.length, 3)
})

await test('notes and earsJob are mutually exclusive, and one is required', async () => {
  const project = await createProject(workspace, { name: 'sing-ref-errors' })
  await assert.rejects(singToolDefinition.execute({ projectId: project.id }, exec), /earsJob|non-empty/)
  await assert.rejects(singToolDefinition.execute({
    projectId: project.id, earsJob: JOB, notes: [[0, 0.5, 60, 'a']],
  }, exec), /either/)
  await assert.rejects(singToolDefinition.execute({
    projectId: project.id, notes: [[0, 0.5, 60, 'a']], lyricEdits: [{ index: 0, lyric: 'b' }],
  }, exec), /lyricEdits/)
  await assert.rejects(singToolDefinition.execute({ projectId: project.id, earsJob: 'no-such-job' }, exec), /没有这个耳朵任务/)
})

await test('anyaudio_ears hands back earsJob + a compact handoff instead of the note list', async () => {
  const handoffDir = join(earsRoot, 'job-handoff')
  await mkdir(handoffDir, { recursive: true })
  await writeFile(join(handoffDir, 'score.json'), JSON.stringify(synthetic, null, 1), 'utf8')
  await writeFile(join(handoffDir, 'report.json'), JSON.stringify(syntheticReport, null, 1), 'utf8')
  const notesFile = join(handoffDir, 'singing_notes.json')
  await writeFile(notesFile, JSON.stringify(synthetic.notes.map((n) => [n.start, n.dur, n.midi, n.lyric])), 'utf8')
  setEarsJobRunner(async () => ({
    ok: true,
    input: join(handoffDir, 'song.wav'),
    outDir: handoffDir,
    tasks: ['transcribe', 'score'],
    durationSec: 6,
    sampleRate: 44100,
    language: 'zh',
    wordCount: 2,
    seconds: 1,
    products: {
      score: join(handoffDir, 'score.json'),
      report: join(handoffDir, 'report.json'),
      singingNotes: notesFile,
    },
    score: { notes: 7, phrases: 3, words: 2, matched: 2, missing: 0, flags: 0 },
    missing: [],
    flags: [],
  }))
  const value = await earsToolDefinition.execute({ input: join(handoffDir, 'song.wav'), tasks: ['score'] }, exec)
  assert.equal(value.earsJob, 'job-handoff')
  assert.deepEqual(value.notes, [], 'no 277-note list is handed over')
  assert.equal(value.handoff.notes, 7)
  assert.equal(value.handoff.phrases, 3)
  assert.deepEqual(value.handoff.phrases_detail.map((p) => [p.from, p.to]), [[0, 2], [3, 4], [5, 6]])
  assert(JSON.stringify(value.handoff).length < 2000, 'the handoff stays compact')
  assert(/earsJob="job-handoff"/.test(value.notesNote), value.notesNote)
  const text = earsToolDefinition.output.render({}, value).map((block) => block.text).join('\n')
  assert(/不要手抄/.test(text))
  assert(!/undefined|NaN/.test(text), text)
})

await test('the renderer stays short and never prints undefined or NaN', () => {
  const value = {
    durationSec: 4, sampleRate: 44100, peakDb: -3, rmsDb: -20, file: 'x.wav',
    phrases: [{ index: 1, startSec: 0, text: '长亭', seconds: 1.5, notes: 3, earsPhrase: 1, noteFrom: 0, noteTo: 2 }],
    reference: { earsJob: JOB, notes: 7, sungNotes: 5, phrases: 2, skippedPhrases: 1, rests: 1, appliedEdits: [] },
    attached: { trackName: '主唱' }, projectId: 'prj_x', warnings: [],
  }
  const text = singToolDefinition.output.render({}, value).map((block) => block.text).join('\n')
  assert(/ears\/job-synthetic/.test(text))
  assert(!/undefined|NaN/.test(text), text)
})

// ---------------------------------------------------------------------------
const realJob = process.env.EARS_REAL_JOB
if (realJob) {
  await test('a real full song keeps every note, splits 20 phrases, leaves the source untouched', async () => {
    const sourceScore = join(realJob, 'score.json')
    const sourceReport = join(realJob, 'report.json')
    const sourceHash = await sha(sourceScore)
    const name = 'job-real'
    await mkdir(join(earsRoot, name), { recursive: true })
    await cp(sourceScore, join(earsRoot, name, 'score.json'))
    await cp(sourceReport, join(earsRoot, name, 'report.json'))

    const loaded = await loadEarsScore(workspace, name)
    const assembled = assembleSingingNotes(loaded)
    assert.equal(loaded.notes.length, 277, 'the real score has 277 notes')
    assert.equal(loaded.phrases.length, 20, 'the real score has 20 phrases')
    assert.equal(assembled.stats.sungPhrases, 19, 'one lyric-less interlude is skipped')

    // Every sung note keeps its start, duration and pitch, in order.
    const sung = assembled.notes.filter((note) => note[2] !== null)
    assert.equal(sung.length, assembled.stats.sungNotes)
    loaded.phrases.forEach((phrase) => {
      if (!phrase.sung) return
      for (const note of phrase.notes) {
        const emitted = sung.find((item) => item[0] === note.start && item[2] === note.midi)
        assert(emitted, `note at ${note.start} is missing from the assembled score`)
        assert.equal(emitted[1], note.dur)
        assert.equal(emitted[3], note.lyric)
      }
    })
    // Rests sit exactly on the real phrase boundaries.
    assert.equal(assembled.stats.rests, 18, '19 sung phrases need 18 rests')
    const restStarts = assembled.notes.filter((note) => note[2] === null).map((note) => note[0])
    assert(restStarts.length === 18 && restStarts.every((t, i) => i === 0 || t >= restStarts[i - 1]))

    const summary = summarizeEarsScore(loaded)
    assert.equal(summary.earsJob, name)
    assert(summary.emptyPhrases.length === 1)
    assert(summary.emptyPhrases[0].index === 20)
    assert(summary.leadingEmpty.includes(2), 'phrase 2 starts on a sustained empty lyric')
    assert(JSON.stringify(summary).length < 12000, 'the handoff for 277 notes stays compact')
    assert.equal(await sha(sourceScore), sourceHash, 'the source job is read-only')
    console.log(`     real: ${loaded.earsJob} ${loaded.notes.length} notes / ${loaded.phrases.length} phrases / `
      + `${assembled.stats.sungPhrases} sung / ${assembled.stats.skippedPhrases} skipped / ${summary.durationSec}s`)
  })
} else {
  console.log('skip the real full-song check: set EARS_REAL_JOB to a finished .anyaudio/ears/<job> folder')
}

if (realJob && process.env.EARS_REAL_SING === '1') {
  await test('the real full song is actually sung from earsJob (needs the singing runtime)', async () => {
    setSingingProcessFactory(null)
    const project = await createProject(workspace, { name: 'sing-real' })
    const started = Date.now()
    const value = await singToolDefinition.execute({
      projectId: project.id,
      earsJob: 'job-real',
      trackName: '主唱',
    }, exec)
    const elapsed = Math.round((Date.now() - started) / 1000)
    assert.equal(value.ok, true)
    assert.equal(value.phrases.length, 19, 'the sung material keeps 19 phrases')
    assert.equal(value.reference.sungNotes, 272)
    assert.equal(value.reference.skippedPhrases, 1)
    // The interlude (240.49–248.57 s) has no words and is skipped, so the sung
    // material ends at the last sung phrase (~238 s), not at the song's end.
    assert(value.durationSec >= 235 && value.durationSec <= 250,
      `the material covers the sung timeline, got ${value.durationSec}s`)
    assert(existsSync(value.absolutePath), 'the sung WAV exists')
    if (process.env.EARS_REAL_KEEP === '1') {
      const keepDir = join(repoRoot, 'test', 'out', 'real-sing')
      await mkdir(keepDir, { recursive: true })
      await cp(value.absolutePath, join(keepDir, 'danyuanrenchangjiu-earsjob.wav'))
      await writeFile(join(keepDir, 'summary.json'), JSON.stringify({
        earsJob: value.reference.earsJob,
        durationSec: value.durationSec,
        phrases: value.phrases.length,
        sungNotes: value.reference.sungNotes,
        skipped: value.reference.skipped,
        warnings: value.warnings,
        elapsedSec: elapsed,
      }, null, 1), 'utf8')
      console.log(`     kept ${join(keepDir, 'danyuanrenchangjiu-earsjob.wav')}`)
    }
    console.log(`     sung ${value.durationSec}s in ${elapsed}s → ${value.file}`)
  })
}

// ---------------------------------------------------------------------------
console.log(`\n${passed}/${passed + failed} passed`)
await rm(scratch, { recursive: true, force: true })
if (failed) process.exitCode = 1
