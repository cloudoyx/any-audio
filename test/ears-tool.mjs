// anyaudio_ears tool contract: schema, path handling, task ordering, and the
// promise that a missing capability is reported as "install this item".
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EARS_TASKS } from '../src/audio/ears-process.js'
import { EarsError } from '../src/audio/ears-process.js'
import { __earsToolTest, earsToolDefinition, setEarsJobRunner } from '../src/tools/ears.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const testDir = join(root, '.anyaudio', 'test-ears-tool')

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

const exec = { agent: { workspaceRoot: root } }
const definition = earsToolDefinition
const schema = definition.parameters

function renderText(value) {
  return definition.output.render({}, value).map((block) => block.text).join('\n')
}

await rm(testDir, { recursive: true, force: true })
await mkdir(testDir, { recursive: true })
const input = join(testDir, 'song.wav')
await writeFile(input, Buffer.from('RIFF'))

function fakeResult(extra = {}) {
  return {
    ok: true,
    input,
    outDir: join(testDir, 'job'),
    tasks: ['separate', 'transcribe', 'score'],
    durationSec: 12.5,
    sampleRate: 44100,
    language: 'zh',
    wordCount: 7,
    seconds: 9.9,
    products: {
      stems: { vocal: join(testDir, 'job', 'stems', 'vocal.wav'), backing: join(testDir, 'job', 'stems', 'backing.wav'), peak: 1.1 },
      words: join(testDir, 'job', 'words.json'),
      notes: join(testDir, 'job', 'notes.json'),
      score: join(testDir, 'job', 'score.json'),
      singingNotes: join(testDir, 'job', 'singing_notes.json'),
      report: join(testDir, 'job', 'report.json'),
    },
    score: { notes: 2, phrases: 1, words: 2, matched: 2, missing: 0, flags: 0 },
    missing: [],
    flags: [],
    ...extra,
  }
}

await step('the schema asks only for what is needed and names the tasks', () => {
  assert.equal(schema.type, 'object')
  // 0.7.3 added the model-free check-up, which can take a saved project instead
  // of a file, so neither is required by the schema alone; the tool refuses a
  // call that names neither.
  assert.deepEqual(schema.required, [])
  assert.deepEqual(schema.properties.tasks.items.enum, [...EARS_TASKS, 'checkup', 'score_coord', 'history'])
  assert.ok(schema.properties.project, 'a saved project can be the target of a check-up')
  assert.ok(schema.properties.range, 'a time range can narrow the analysis')
  assert.ok(schema.properties.compareWith, 'a second version can be compared')
  assert.ok(schema.properties.language.enum.includes('auto'), 'language can be detected')
  assert.ok(/anyaudio_sing/.test(definition.description), 'the description says where the notes go')
  // d64d589 moved the long guidance into the skill; the description now states
  // the scope as "what this tool does not need" rather than "what it never does".
  assert.ok(/No project or voicebank is required/i.test(definition.description), 'scope is stated')
})

await step('a full run returns paths relative to the workspace and the four-field notes', async () => {
  const notes = [[1, 0.5, 60, '无'], [1.5, 0.5, 62, '眠']]
  await mkdir(join(testDir, 'job'), { recursive: true })
  await writeFile(join(testDir, 'job', 'singing_notes.json'), JSON.stringify(notes), 'utf8')
  let seen = null
  setEarsJobRunner(async (options) => { seen = options; return fakeResult() })
  const value = await definition.execute({ input: '.anyaudio/test-ears-tool/song.wav' }, exec)
  assert(value.ok, 'ok')
  assert.deepEqual(value.tasks, ['separate', 'transcribe', 'score'], 'all tasks by default')
  assert.deepEqual(value.notes, notes, 'the notes are handed through unchanged')
  assert(value.products.score.startsWith('.anyaudio/'), `relative score path, got ${value.products.score}`)
  assert(seen.input.includes('test-ears-tool'), 'the input is resolved')
  assert.equal(value.language, 'zh', 'the detected language wins over the request')
})

await step('asking for a score runs transcription first, and says so', async () => {
  let tasks = null
  setEarsJobRunner(async (options) => { tasks = options.tasks; return fakeResult({ tasks: options.tasks, score: { notes: 1, phrases: 1, words: 1, matched: 1, missing: 0, flags: 0 } }) })
  const value = await definition.execute({ input, tasks: ['score'] }, exec)
  assert.deepEqual(tasks, ['transcribe', 'score'], 'transcription is pulled in, in pipeline order')
  assert.deepEqual(value.tasks, ['transcribe', 'score'], 'the answer says what actually ran')
})

await step('only the requested tasks run when they are independent', async () => {
  let tasks = null
  setEarsJobRunner(async (options) => { tasks = options.tasks; return fakeResult({ tasks: options.tasks }) })
  await definition.execute({ input, tasks: ['separate'] }, exec)
  assert.deepEqual(tasks, ['separate'], 'a stems-only request starts no model it does not need')
})

await step('an unknown task is refused instead of silently ignored', async () => {
  let error = null
  try {
    await definition.execute({ input, tasks: ['listen'] }, exec)
  } catch (caught) {
    error = caught
  }
  assert(error && /tasks/.test(error.message), `expected a task error, got ${error?.message}`)
})

await step('an empty input is refused before any work', async () => {
  let error = null
  try {
    await definition.execute({}, exec)
  } catch (caught) {
    error = caught
  }
  assert(error && /input/.test(error.message), 'missing input is named')
})

await step('a missing capability is reported with the page to install it', async () => {
  setEarsJobRunner(async () => {
    throw new EarsError('the score model is not installed', { code: 'MISSING_COMPONENT', component: 'score', hint: 'Settings → AnyAudio → Ears → install score' })
  })
  let error = null
  try {
    await definition.execute({ input, tasks: ['score'] }, exec)
  } catch (caught) {
    error = caught
  }
  assert(error, 'the failure surfaces')
  assert(/耳朵缺少识谱/.test(error.message), `the missing item is named: ${error.message}`)
  assert(/设置页：AnyAudio → 耳朵/.test(error.message), 'the Chinese settings path is in the message')
  // The message is rewritten for a person to read; hosts still need the engine's
  // code to tell a missing component from a failed job.
  assert.equal(error.code, 'MISSING_COMPONENT', 'the engine code survives the rewrite')
})

await step('the default language comes from the config', async () => {
  const configPath = join(testDir, 'config.json')
  await writeFile(configPath, JSON.stringify({ version: 1, ears: { language: 'en', threads: 6 }, tools: {} }), 'utf8')
  const previous = process.env.ANYAUDIO_CONFIG
  process.env.ANYAUDIO_CONFIG = configPath
  try {
    let language = null
    setEarsJobRunner(async (options) => { language = options.language; return fakeResult({ language: 'en' }) })
    await definition.execute({ input, tasks: ['transcribe'] }, exec)
    assert.equal(language, 'en', 'the configured default is used')
    setEarsJobRunner(async (options) => { language = options.language; return fakeResult({ language: 'zh' }) })
    await definition.execute({ input, tasks: ['transcribe'], language: 'zh' }, exec)
    assert.equal(language, 'zh', 'an explicit language wins over the default')
  } finally {
    if (previous === undefined) delete process.env.ANYAUDIO_CONFIG
    else process.env.ANYAUDIO_CONFIG = previous
  }
})

await step('the returned notes are omitted, not faked, when no score was produced', async () => {
  setEarsJobRunner(async () => fakeResult({
    products: { words: join(testDir, 'job', 'words.json') },
    score: undefined,
  }))
  const value = await definition.execute({ input, tasks: ['transcribe'] }, exec)
  assert.deepEqual(value.notes, [], 'no notes without a score')
  assert.equal(value.notesNote, undefined, 'and no promise of a score file')
})

await step('the job folder is chosen by the tool, so a failure and a retry can name it', async () => {
  let seen = null
  setEarsJobRunner(async (options) => {
    seen = options
    return fakeResult({ outDir: options.outDir })
  })
  const value = await definition.execute({ input: '.anyaudio/test-ears-tool/song.wav' }, exec)
  const folder = String(seen.outDir).replace(/\\/g, '/')
  assert.match(folder, /\.anyaudio\/ears\/sources\/song-[0-9a-f]{8}\/[^/]+\/v\d+-[0-9a-f]+$/, `the default folder is under .anyaudio/ears/sources: ${folder}`)
  assert.equal(value.retry.outDir, value.outDir, 'the retry folder is the folder that was written')
  assert(value.outDir.startsWith('.anyaudio/ears/'), `the folder is relative in the answer: ${value.outDir}`)
})

await step('a named job folder is kept, so a retry stays on the same task', async () => {
  let seen = null
  setEarsJobRunner(async (options) => {
    seen = options
    return fakeResult({ outDir: options.outDir })
  })
  const value = await definition.execute({ input, outDir: '.anyaudio/test-ears-tool/kept-job' }, exec)
  assert.equal(seen.outDir.replace(/\\/g, '/'), join(root, '.anyaudio', 'test-ears-tool', 'kept-job').replace(/\\/g, '/'))
  assert.equal(value.retry.outDir, '.anyaudio/test-ears-tool/kept-job')
})

await step('the answer says which signal was analysed, what was reused and how long each step took', async () => {
  const job = join(testDir, 'job-analysis')
  setEarsJobRunner(async () => fakeResult({
    outDir: job,
    analysis: {
      kind: 'vocal',
      path: join(job, 'stems', 'vocal.wav'),
      reused: true,
      origin: 'manifest',
      modelChanged: false,
    },
    timings: { fingerprint: 0.1, separate: 0, decode: 0, transcribe: 5.4, score: 5.5, total: 13.3 },
    reuse: { separation: 'reused-separation', words: 'fresh' },
  }))
  const value = await definition.execute({ input, tasks: ['transcribe', 'score'] }, exec)
  assert.equal(value.analysis.kind, 'vocal', 'the vocal is the analysed signal')
  assert.equal(value.analysis.label, '已分离人声', 'it is labelled in words')
  assert.equal(value.analysis.reused, true, 'the reuse is stated')
  assert.match(String(value.analysis.source).replace(/\\/g, '/'), /stems\/vocal\.wav$/, 'the source path is named')
  assert.equal(value.timings.total, 13.3, 'the stage times are handed through')
  assert.equal(value.reuse.separation, 'reused-separation', 'the reuse record is handed through')
  assert.equal(value.retry.separated, true, 'the retry folder is marked as already separated')
  const text = renderText(value)
  assert(/分析来源：已分离人声（复用已有分轨）/.test(text), `the analysis source is rendered: ${text}`)
  assert(/分步耗时：听写 5\.4s · 识谱 5\.5s · 合计 13\.3s/.test(text), `the stage times are rendered: ${text}`)
  assert(/重试：传 outDir="/.test(text), `the retry folder is rendered: ${text}`)
})

await step('a failure after separation hands back the folder to retry in, in Chinese', async () => {
  setEarsJobRunner(async (options) => {
    await mkdir(join(options.outDir, 'stems'), { recursive: true })
    await writeFile(join(options.outDir, 'stems', 'vocal.wav'), Buffer.from('RIFF'))
    await writeFile(join(options.outDir, 'result.json'), JSON.stringify({
      ok: false, code: 'TASK_FAILED', error: 'RuntimeError: transcription crashed',
      timings: { separate: 12.4, transcribe: 0.4, total: 12.8 },
    }), 'utf8')
    throw new EarsError('RuntimeError: transcription crashed', { code: 'TASK_FAILED' })
  })
  let error = null
  try {
    await definition.execute({ input, tasks: ['separate', 'transcribe'] }, exec)
  } catch (caught) {
    error = caught
  }
  assert(error, 'the failure surfaces')
  const message = error.message
  assert(/分轨已完成/.test(message), `the finished separation is stated: ${message}`)
  assert(/outDir="\.anyaudio[\\/]ears[\\/]sources[\\/]song-[0-9a-f]{8}[\\/]/.test(message), `the retry folder is named: ${message}`)
  assert(/不会重新分轨/.test(message), `the retry reuses the separation: ${message}`)
  assert(/分轨 12\.4s/.test(message), `the time already spent is reported: ${message}`)
})

await step('a job without separation says it listened to the original mix', async () => {
  const job = join(testDir, 'job-mix')
  setEarsJobRunner(async () => fakeResult({
    outDir: job,
    products: { words: join(job, 'words.json') },
    analysis: { kind: 'mix', path: join(job, 'analysis.wav'), reused: false, origin: 'none', modelChanged: null },
    timings: { fingerprint: 0, decode: 0.1, transcribe: 5.6, total: 5.7 },
    reuse: { separation: 'none', words: 'fresh' },
    score: undefined,
  }))
  const value = await definition.execute({ input, tasks: ['transcribe'] }, exec)
  assert.equal(value.analysis.kind, 'mix', 'the mix is the analysed signal')
  assert.equal(value.analysis.label, '原曲', 'it is labelled in words')
  assert.match(value.analysis.note, /没有分轨/, 'the note says why')
  assert(value.warnings.some((line) => /原曲/.test(line)), `the mix is called out: ${value.warnings}`)
  assert.match(renderText(value), /分析来源：原曲/, 'the render names the mix')
})

await step('a stale separation is refused in Chinese with the right retry', async () => {
  setEarsJobRunner(async (options) => {
    await mkdir(options.outDir, { recursive: true })
    await writeFile(join(options.outDir, 'result.json'), JSON.stringify({
      ok: false, code: 'SEPARATION_STALE', reason: 'input-changed',
      error: 'the audio in this job folder is not the file that was separated',
    }), 'utf8')
    throw new EarsError('the audio in this job folder is not the file that was separated', { code: 'SEPARATION_STALE' })
  })
  let error = null
  try {
    await definition.execute({ input, tasks: ['transcribe', 'score'] }, exec)
  } catch (caught) {
    error = caught
  }
  assert(error, 'the refusal surfaces')
  const message = error.message
  assert(/源文件被换过或改过/.test(message), `the reason is said in words: ${message}`)
  assert(/重跑分轨/.test(message), `the correct retry is named: ${message}`)
  assert(/没有偷偷改听原曲/.test(message), 'the mix fallback is explicitly refused')
  assert(!/分轨已完成/.test(message), 'a rejected separation is not offered as usable')
})

await step('a stale transcript says to rerun transcription on this folder', async () => {
  setEarsJobRunner(async (options) => {
    await mkdir(options.outDir, { recursive: true })
    await writeFile(join(options.outDir, 'result.json'), JSON.stringify({
      ok: false, code: 'STALE_WORDS', reason: 'words-for-another-signal',
      error: 'the transcript describes a different signal',
    }), 'utf8')
    throw new EarsError('the transcript describes a different signal', { code: 'STALE_WORDS' })
  })
  let error = null
  try {
    await definition.execute({ input, tasks: ['score'] }, exec)
  } catch (caught) {
    error = caught
  }
  assert(error, 'the refusal surfaces')
  const message = error.message
  assert(/另一段音频/.test(message), `the stale words are explained: ${message}`)
  assert(/重跑听写/.test(message), `the correct retry is named: ${message}`)
  assert(/outDir="\.anyaudio[\\/]ears[\\/]sources[\\/]song-[0-9a-f]{8}[\\/]/.test(message), 'the folder is named')
})

await step('the base environment is called 耳朵基础环境', () => {
  assert.deepEqual(
    __earsToolTest.describeInstall({ base: { installed: false }, components: [{ id: 'separate', installed: false }] }),
    ['耳朵基础环境', '分轨'],
    'the base and the stems are named in the product words',
  )
  assert.deepEqual(
    __earsToolTest.describeInstall({ base: { installed: true }, components: [{ id: 'score', installed: true }] }),
    [],
    'nothing is listed when everything is installed',
  )
})

await step('the two dictation languages are named apart', () => {
  const labels = __earsToolTest.describeInstall({
    base: { installed: true },
    components: [
      { id: 'transcribe', installed: false },
      { id: 'transcribe-zh', installed: false },
    ],
  })
  assert.deepEqual(labels, ['英文听写（Whisper Medium）', '中文听写（FunASR）'], 'one item per language')
})

await step('the engine that ran is reported, and an accepted dictation stays quiet', async () => {
  setEarsJobRunner(async () => fakeResult({
    transcribe: { engine: 'funasr-seaco-paraformer-zh', language: 'zh', compliant: true, note: '' },
    reuse: { separation: 'none', words: 'fresh' },
  }))
  const value = await definition.execute({ input, tasks: ['transcribe'] }, exec)
  assert.equal(value.transcribe.engine, 'funasr-seaco-paraformer-zh')
  assert.equal(value.transcribe.label, '中文听写（FunASR）')
  assert.equal(value.transcribe.accepted, true)
  assert.equal(value.transcribe.legacySmall, false)
  assert.equal(value.transcribe.fresh, true)
  assert.equal(value.transcribe.reused, false)
  assert.equal(value.transcribe.message, undefined, 'the accepted engine needs no install hint')
  const text = renderText(value)
  assert.match(text, /听写引擎：中文听写（FunASR）（本次听写）/, text)
  assert.doesNotMatch(text, /兼容小模型/, 'no legacy hint for an accepted run')
})

await step('a legacy small dictation is named from the run, fresh or reused', async () => {
  const fresh = __earsToolTest.transcribeSummary({
    transcribe: { engine: 'faster-whisper-small', language: 'zh', compliant: false, note: '' },
    reuse: { words: 'fresh' },
  })
  assert.equal(fresh.legacySmall, true)
  assert.equal(fresh.accepted, false)
  assert.equal(fresh.fresh, true)
  assert.equal(fresh.reused, false)
  assert.equal(fresh.reusedLegacy, false)
  assert.match(fresh.message, /兼容小模型/)
  assert.match(fresh.message, /中文听写（FunASR）/)

  const reused = __earsToolTest.transcribeSummary({
    transcribe: { engine: 'faster-whisper-small', language: 'en', compliant: false, note: '' },
    reuse: { words: 'verified' },
  })
  assert.equal(reused.fresh, false)
  assert.equal(reused.reused, true)
  assert.equal(reused.reusedLegacy, true)
  assert.match(reused.message, /沿用/)
  assert.match(reused.message, /英文听写（Whisper Medium）/)

  // An old record with an engine but no reuse marker says "the record", never
  // that this run just transcribed it.
  const unmarked = __earsToolTest.transcribeSummary({
    transcribe: { engine: 'faster-whisper-small', language: 'zh', compliant: false, note: '' },
  })
  assert.equal(unmarked.fresh, false)
  assert.equal(unmarked.reused, false)
  assert.equal(unmarked.reusedLegacy, false)
  assert.match(unmarked.message, /记录里的听写/)

  setEarsJobRunner(async () => fakeResult({
    transcribe: { engine: 'faster-whisper-small', language: 'zh', compliant: false, note: '' },
    reuse: { separation: 'none', words: 'fresh' },
  }))
  const value = await definition.execute({ input, tasks: ['transcribe'] }, exec)
  assert.match(value.transcribe.message, /设置页 AnyAudio → 耳朵/)
  assert.match(renderText(value), /听写引擎：兼容小模型（Whisper small）（本次听写）/)
})

await step('no dictation or no engine marker is never reported as a model', async () => {
  setEarsJobRunner(async () => fakeResult({
    tasks: ['separate'],
    transcribe: undefined,
    score: undefined,
    reuse: { separation: 'fresh-separation', words: 'none' },
  }))
  const value = await definition.execute({ input, tasks: ['separate'] }, exec)
  assert.equal(value.transcribe, undefined, 'a stems-only run says nothing about dictation')
  assert.doesNotMatch(renderText(value), /听写引擎：/, 'the render invents no engine')
  assert.doesNotMatch(String(value.installHint ?? ''), /兼容小模型/, 'install status is not used to claim what ran')
  assert.equal(__earsToolTest.transcribeSummary({ transcribe: { compliant: false } }), null, 'no engine id means no claim')
  assert.equal(__earsToolTest.transcribeSummary({}), null, 'no transcribe record means no claim')
})

await rm(testDir, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
