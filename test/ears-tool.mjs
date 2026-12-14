// anyaudio_ears tool contract: schema, path handling, task ordering, and the
// promise that a missing capability is reported as "install this item".
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EARS_TASKS } from '../src/audio/ears-process.js'
import { EarsError } from '../src/audio/ears-process.js'
import { earsToolDefinition, setEarsJobRunner } from '../src/tools/ears.js'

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
  assert.deepEqual(schema.required, ['input'])
  assert.deepEqual(schema.properties.tasks.items.enum, EARS_TASKS)
  assert.ok(schema.properties.language.enum.includes('auto'), 'language can be detected')
  assert.ok(/anyaudio_sing/.test(definition.description), 'the description says where the notes go')
  assert.ok(/never (picks a voicebank|creates tracks)/i.test(definition.description), 'scope is stated')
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
  assert(/Settings → AnyAudio → Ears/.test(error.message), `the hint survives: ${error.message}`)
  assert(/耳朵/.test(error.message), 'the Chinese settings path is in the message')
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

await rm(testDir, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
