// Ears job transport: job JSON in, result JSON out, named failures.
// A fake worker stands in for the Python one so this runs with no models.
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EarsError, runEarsJob } from '../src/audio/ears-process.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const testDir = join(root, '.anyaudio', 'test-ears-process')
const fixture = join(root, 'test', 'fixtures', 'fake-ears-worker.mjs')

let passed = 0
let failed = 0
function assert(condition, message) {
  if (!condition) throw new Error(message)
}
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

function inject(extra = {}) {
  return {
    command: process.execPath,
    args: [fixture],
    workspaceRoot: root,
    uvr: fixture,
    whisper: fixture,
    game: fixture,
    ffmpeg: 'ffmpeg',
    ...extra,
  }
}

await rm(testDir, { recursive: true, force: true })
await mkdir(testDir, { recursive: true })
const source = join(testDir, 'input.wav')
await writeFile(source, Buffer.from('RIFF-not-really-a-wav'))

await step('a job is written, run and read back', async () => {
  const result = await runEarsJob(inject({
    input: source,
    outDir: join(testDir, 'job-1'),
    tasks: ['transcribe'],
    language: 'en',
  }))
  assert(result.ok, 'the result is returned')
  assert(result.wordCount === 3, 'the fake worker answered')
  const job = JSON.parse(await readFile(join(testDir, 'job-1', 'job.json'), 'utf8'))
  assert(job.input === source, 'the absolute input is in the job')
  assert(job.language === 'en', 'the language is passed through')
  assert(job.tasks.length === 1 && job.tasks[0] === 'transcribe', 'only the requested task runs')
  assert(job.whisper === fixture && job.game === fixture && job.uvr === fixture, 'model paths are handed over')
  assert(typeof job.resultPath === 'string' && job.resultPath.endsWith('result.json'), 'result path is explicit')
})

await step('a relative input resolves against the workspace', async () => {
  const result = await runEarsJob(inject({
    input: '.anyaudio/test-ears-process/input.wav',
    outDir: join(testDir, 'job-2'),
    tasks: ['separate'],
  }))
  assert(result.ok, 'relative input works')
})

await step('a missing input is reported before anything runs', async () => {
  let error = null
  try {
    await runEarsJob(inject({ input: join(testDir, 'nope.wav'), outDir: join(testDir, 'job-3'), tasks: ['score'] }))
  } catch (caught) {
    error = caught
  }
  assert(error instanceof EarsError, 'a typed error')
  assert(error.code === 'INPUT_NOT_FOUND', `expected INPUT_NOT_FOUND, got ${error.code}`)
})

await step('a compressed input without ffmpeg is refused in words, not a traceback', async () => {
  const compressed = join(testDir, 'song.mp3')
  await writeFile(compressed, Buffer.from('ID3-not-really-mp3'))
  let error = null
  try {
    await runEarsJob(inject({
      input: compressed,
      outDir: join(testDir, 'job-ffmpeg'),
      tasks: ['transcribe'],
      ffmpeg: join(testDir, 'no-such-ffmpeg.exe'),
    }))
  } catch (caught) {
    error = caught
  }
  assert(error && error.code === 'FFMPEG_MISSING', `expected FFMPEG_MISSING, got ${error?.code}`)
  assert(/ffmpeg/i.test(error.message) && /WAV/i.test(error.message), 'the message names the fix')
})

await step('a WAV input needs no converter at all', async () => {
  const result = await runEarsJob(inject({
    input: source,
    outDir: join(testDir, 'job-wav'),
    tasks: ['transcribe'],
    ffmpeg: join(testDir, 'no-such-ffmpeg.exe'),
  }))
  assert(result.ok, 'a native wav goes straight to the worker')
})

await step('a missing capability names the install item', async () => {
  let error = null
  try {
    await runEarsJob(inject({
      input: source,
      outDir: join(testDir, 'job-4'),
      tasks: ['score'],
      game: join(testDir, 'missing-game'),
    }))
  } catch (caught) {
    error = caught
  }
  assert(error && error.code === 'MISSING_COMPONENT', `expected MISSING_COMPONENT, got ${error?.code}`)
  assert(error.component === 'score', 'the component is named')
  assert(/Settings/.test(error.message), 'the message says where to install it')
})

await step('a missing runtime names the settings path too', async () => {
  let error = null
  try {
    await runEarsJob({
      input: source,
      outDir: join(testDir, 'job-5'),
      tasks: ['separate'],
      python: join(testDir, 'no-python.exe'),
      uvr: fixture, whisper: fixture, game: fixture,
      workspaceRoot: root,
    })
  } catch (caught) {
    error = caught
  }
  assert(error && error.code === 'ENV_MISSING', `expected ENV_MISSING, got ${error?.code}`)
  assert(error.component === 'base', 'the base environment is the missing part')
})

await step('an unreadable result is reported with the worker output', async () => {
  const dir = join(testDir, 'job-7')
  // A worker that exits 0 without writing a result.
  const silent = join(testDir, 'silent-worker.mjs')
  await writeFile(silent, 'process.exit(0)\n', 'utf8')
  let error = null
  try {
    await runEarsJob({
      command: process.execPath,
      args: [silent],
      workspaceRoot: root,
      input: source,
      outDir: dir,
      tasks: ['transcribe'],
      uvr: fixture, whisper: fixture, game: fixture,
    })
  } catch (caught) {
    error = caught
  }
  assert(error && error.code === 'NO_RESULT', `expected NO_RESULT, got ${error?.code}`)
})

await step('a failing worker keeps its code and message', async () => {
  const dir = join(testDir, 'job-8')
  await mkdir(dir, { recursive: true })
  const failing = join(testDir, 'failing-worker.mjs')
  await writeFile(failing, `
import { readFile, writeFile } from 'node:fs/promises'
const i = process.argv.indexOf('--request')
const job = JSON.parse(await readFile(process.argv[i + 1], 'utf8'))
await writeFile(job.resultPath, JSON.stringify({ ok: false, code: 'MISSING_COMPONENT', error: 'the score model is not installed', component: 'score' }))
process.exit(1)
`, 'utf8')
  let error = null
  try {
    await runEarsJob({
      command: process.execPath,
      args: [failing],
      workspaceRoot: root,
      input: source,
      outDir: dir,
      tasks: ['score'],
      uvr: fixture, whisper: fixture, game: fixture,
    })
  } catch (caught) {
    error = caught
  }
  assert(error && error.code === 'MISSING_COMPONENT', `expected the worker's code, got ${error?.code}`)
  assert(error.component === 'score' && /Settings/.test(error.message), 'the hint survives')
})

await step('a timed-out job is killed instead of waiting forever', async () => {
  const stuck = join(testDir, 'stuck-worker.mjs')
  await writeFile(stuck, 'setTimeout(() => {}, 60000)\n', 'utf8')
  let error = null
  const started = Date.now()
  try {
    await runEarsJob({
      command: process.execPath,
      args: [stuck],
      workspaceRoot: root,
      input: source,
      outDir: join(testDir, 'job-9'),
      tasks: ['transcribe'],
      uvr: fixture, whisper: fixture, game: fixture,
      timeoutMs: 1500,
    })
  } catch (caught) {
    error = caught
  }
  assert(error && error.code === 'TIMEOUT', `expected TIMEOUT, got ${error?.code}`)
  assert(Date.now() - started < 20000, 'the timeout actually ends the wait')
})

await step('Chinese dictation without its environment names the Chinese pack', async () => {
  let error = null
  const emptyRoot = join(testDir, 'empty-ear-root')
  await mkdir(emptyRoot, { recursive: true })
  try {
    await runEarsJob({
      command: process.execPath,
      args: [fixture],
      workspaceRoot: root,
      root: emptyRoot,
      input: source,
      outDir: join(testDir, 'job-zh-missing'),
      tasks: ['transcribe'],
      language: 'zh',
      whisper: join(testDir, 'no-english-model'),
      uvr: fixture,
      game: fixture,
    })
  } catch (caught) {
    error = caught
  }
  assert(error && error.code === 'MISSING_COMPONENT', `expected MISSING_COMPONENT, got ${error?.code}`)
  assert(error.component === 'transcribe-zh', `expected the Chinese pack, got ${error.component}`)
})

await step('the English model is not quietly used for Chinese', async () => {
  // A machine with only the English model: a Chinese request must not be served
  // by it, because that is the shortcut this release removed.
  const enRoot = join(testDir, 'en-only-ear-root')
  const enModel = join(enRoot, 'models', 'whisper', 'faster-whisper-medium')
  await mkdir(enModel, { recursive: true })
  let error = null
  try {
    await runEarsJob(inject({
      input: source,
      outDir: join(testDir, 'job-zh-en-only'),
      tasks: ['transcribe'],
      language: 'zh',
      root: enRoot,
      whisper: enModel,
    }))
  } catch (caught) {
    error = caught
  }
  assert(error && error.code === 'MISSING_COMPONENT', `expected MISSING_COMPONENT, got ${error?.code}`)
  assert(error.component === 'transcribe-zh', 'the Chinese pack is named, not the English model')
})

await step('a compatibility model is enough to start, and the worker labels it', async () => {
  const legacyRoot = join(testDir, 'legacy-ear-root')
  await mkdir(join(legacyRoot, 'models', 'whisper', 'faster-whisper-small'), { recursive: true })
  const result = await runEarsJob({
    command: process.execPath,
    args: [fixture],
    workspaceRoot: root,
    root: legacyRoot,
    input: source,
    outDir: join(testDir, 'job-zh-legacy'),
    tasks: ['transcribe'],
    language: 'zh',
    whisper: join(testDir, 'no-english-model'),
    uvr: fixture,
    game: fixture,
  })
  assert(result.ok, 'the job starts with the compatibility model')
  const job = JSON.parse(await readFile(join(testDir, 'job-zh-legacy', 'job.json'), 'utf8'))
  assert(job.whisperLegacy.includes('faster-whisper-small'), 'the compatibility model travels to the worker')
  assert(String(job.zhPython).includes('zh-env'), 'the Chinese interpreter has its own place')
})

await step('a mixed explicit request keeps the completed task when the optional music model is absent', async () => {
  const dir = join(testDir, 'job-partial')
  const partialWorker = join(testDir, 'partial-worker.mjs')
  await writeFile(partialWorker, `
import { readFile, writeFile } from 'node:fs/promises'
const i = process.argv.indexOf('--request')
const job = JSON.parse(await readFile(process.argv[i + 1], 'utf8'))
await writeFile(job.resultPath, JSON.stringify({
  ok: true, tasks: job.tasks,
  products: { perform: 'job-partial/perform.json', music: 'job-partial/music.json' },
  perform: { attacks: 2 }, music: { bpm: null, harmonyDegraded: true, analysisUnit: 'fixed-window', key: 'C major' },
  skipped: [{ task: 'music', component: 'music', degraded: true }],
}))
`, 'utf8')
  const result = await runEarsJob({
    command: process.execPath,
    args: [partialWorker],
    workspaceRoot: root,
    input: source,
    outDir: dir,
    tasks: ['perform', 'music'],
    scorePath: join(testDir, 'song.score.json'),
    scoreTracks: ['lead'],
    musicDir: join(testDir, 'missing-beat-model'),
    uvr: fixture, whisper: fixture, game: fixture,
    continuePartial: true,
  })
  assert(result.ok === true, 'the runnable task is not swallowed by the missing beat model')
  assert(result.skippedTasks?.some((entry) => entry.task === 'music' && entry.degraded === true), 'the optional beat gap names music')
  assert(result.products?.perform === 'job-partial/perform.json', 'earlier completion survives')
  assert(result.perform?.attacks === 2, 'the performed summary survives')
  assert(result.music?.harmonyDegraded === true, 'the music answer survives as harmony-only')
  const job = JSON.parse(await readFile(join(dir, 'job.json'), 'utf8'))
  assert(job.tasks.join(',') === 'perform,music', 'music is still sent so it can return harmony')
  assert(job.beat_model_available === false, 'the worker is told the beat model is absent')
  assert(job.musicFallback === true, 'the worker is asked for the music fallback')
  assert(job.continuePartial === true, 'the worker may keep partial outputs')
})

await step('music alone without the beat model still returns a usable harmony job', async () => {
  const dir = join(testDir, 'job-music-harmony-only')
  const worker = join(testDir, 'music-fallback-worker.mjs')
  await writeFile(worker, `
import { readFile, writeFile } from 'node:fs/promises'
const i = process.argv.indexOf('--request')
const job = JSON.parse(await readFile(process.argv[i + 1], 'utf8'))
await writeFile(job.resultPath, JSON.stringify({
  ok: true, tasks: job.tasks, products: { music: 'job-music-harmony-only/music.json' },
  music: { bpm: null, harmonyDegraded: true, analysisUnit: 'fixed-window', key: 'C major' },
  skipped: [{ task: 'music', component: 'music' }],
}))
`, 'utf8')
  const result = await runEarsJob({
    command: process.execPath, args: [worker], workspaceRoot: root,
    input: source, outDir: dir, tasks: ['music'], musicDir: join(testDir, 'absent-beat-model'),
  })
  assert(result.ok === true, 'music does not fail for a missing optional beat model')
  assert(JSON.stringify(result.tasks) === '["music"]', 'music stays in the task list')
  assert(result.skippedTasks.length === 1 && result.skippedTasks[0].degraded === true, 'the harmony-only answer is marked degraded')
  assert(result.music.harmonyDegraded === true, 'the result says it is harmony-only')
  const job = JSON.parse(await readFile(join(dir, 'job.json'), 'utf8'))
  assert(job.musicFallback === true, 'the worker request asks for harmony fallback')
  assert(job.beat_model_available === false, 'the worker request carries the missing beat-model state')
  assert(job.continuePartial === false, 'music degrades even without continuePartial')
})

await step('another missing model still fails an explicit task that needs it', async () => {
  let error = null
  try {
    await runEarsJob({
      command: process.execPath, args: [fixture], workspaceRoot: root,
      input: source, outDir: join(testDir, 'job-partial-other'),
      tasks: ['separate'], uvr: join(testDir, 'absent-separation-model'), whisper: fixture, game: fixture, continuePartial: true,
    })
  } catch (caught) { error = caught }
  assert(error && error.code === 'MISSING_COMPONENT' && error.component === 'separate')
})

await rm(testDir, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
