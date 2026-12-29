// Strict host-compatibility contracts. The host's execute wrapper rejects an
// entire tool result for undefined holes, non-finite numbers, or -0; plain
// JSON.stringify would hide these defects. The checker mirrors that contract
// without importing host internals. Live song checks are gated by env paths.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWav } from '../src/audio/wav.js'
import { earsToolDefinition, setEarsJobRunner } from '../src/tools/ears.js'
import { jsonSafe } from '../src/tools/shared.js'
import { coordLines } from '../src/audio/ears-coord.js'
import { performSummary, performQueryLines } from '../src/audio/ears-perform.js'
import { musicSummary, queryMusic } from '../src/audio/ears-music.js'
import { runEarsJob } from '../src/audio/ears-process.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const work = join(root, '.anyaudio', 'test-host-compat')
let passed = 0
let failed = 0
async function step(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`) }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error?.stack ?? error}`) }
}

function losslessPath(value, path = '$', seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return null
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0) ? null : path
  if (typeof value !== 'object') return `${path}: ${typeof value}`
  if (seen.has(value) || !Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype) return `${path}: non-plain or cycle`
  if (Array.isArray(value) && Object.getPrototypeOf(value) !== Array.prototype) return `${path}: non-plain array`
  seen.add(value)
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!Object.hasOwn(value, i)) return `${path}[${i}]: sparse array`
      const bad = losslessPath(value[i], `${path}[${i}]`, seen)
      if (bad) return bad
    }
  } else {
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string' || !Object.prototype.propertyIsEnumerable.call(value, key)) return `${path}: non-plain key`
      const bad = losslessPath(value[key], `${path}.${key}`, seen)
      if (bad) return bad
    }
  }
  seen.delete(value)
  return null
}
const assertHost = (value) => assert.equal(losslessPath(value), null)
const exec = { agent: { workspaceRoot: root } }

await rm(work, { recursive: true, force: true })
await mkdir(work, { recursive: true })
const wav = encodeWav({ sampleRate: 48000, channels: [new Float32Array(4800).fill(0.05), new Float32Array(4800).fill(0.05)], bitDepth: 16 })
const left = join(work, 'left.wav')
const right = join(work, 'right.wav')
const other = join(work, 'other.wav')
await writeFile(left, wav)
await writeFile(right, encodeWav({ sampleRate: 48000, channels: [new Float32Array(4800).fill(0.05), new Float32Array(4800).fill(0.04)], bitDepth: 16 }))
await writeFile(other, encodeWav({ sampleRate: 48000, channels: [new Float32Array(4800).fill(0.05), new Float32Array(4800).fill(0.05)], bitDepth: 16 }))
const previous = {}
for (const key of ['ANYAUDIO_CONFIG', 'ANYAUDIO_STATE', 'ANYAUDIO_EARS_DIR']) previous[key] = process.env[key]
process.env.ANYAUDIO_CONFIG = join(work, 'config.json')
process.env.ANYAUDIO_STATE = join(work, 'state.json')
delete process.env.ANYAUDIO_EARS_DIR
const render = (value) => earsToolDefinition.output.render({}, value).map((block) => block.text).join('\n')

await step('host guard detects the values JSON.stringify would conceal', () => {
  assert.match(losslessPath({ balanceDb: -0 }), /balanceDb/)
  assert.match(losslessPath({ level: Infinity }), /level/)
  assert.match(losslessPath({ values: [1, undefined] }), /values\[1\]/)
  assert.equal(losslessPath({ balanceDb: 0, delta: -0.01 }), null)
})

await step('return normalization preserves signed measurements but removes host-rejected numbers', () => {
  const normalized = jsonSafe({ balanceDb: -0, zero: 0, high: NaN, low: -Infinity, minus: -1, delta: -0.25, levels: [0, -1.5] })
  assertHost(normalized)
  assert.equal(normalized.balanceDb, 0)
  assert.equal(normalized.delta, -0.25)
  assert.deepEqual(normalized.levels, [0, -1.5])
})

await step('checkup on a single nearly balanced file returns usable lossless data', async () => {
  const got = await earsToolDefinition.execute({ input: left, tasks: ['checkup'] }, exec)
  assertHost(got)
  assert.equal(got.checkup.balance.balanceDb, 0)
  assert.equal(got.checkup.balance.louder, 'balanced')
  assert.ok(got.checkup.loudness.integratedLufs < 0)
  assert.doesNotMatch(render(got), /NaN|Infinity/)
})

await step('combined analysis and checkup returns only plain lossless JSON', async () => {
  let seenTasks = null
  setEarsJobRunner(async (options) => {
    seenTasks = options.tasks
    return { ok: true, input: options.input, outDir: options.outDir, tasks: options.tasks, seconds: 0.1, products: {}, reuse: { separation: 'none', music: 'reused' } }
  })
  try {
    const got = await earsToolDefinition.execute({ input: left, tasks: ['music', 'checkup'], outDir: join(work, 'combined') }, exec)
    assert.deepEqual(seenTasks, ['music'])
    assertHost(got)
    assert.deepEqual(got.tasks, ['music'])
    assert.equal(got.checkup.balance.balanceDb, 0)
    assert.ok(got.checkup.report)
  } finally { setEarsJobRunner(null) }
})

await step('coord-only accepts two sources without fake input and sends both sources to the worker', async () => {
  let seen = null
  setEarsJobRunner(async (options) => {
    seen = options
    return { ok: true, input: options.input, outDir: options.outDir, tasks: options.tasks, seconds: 0.1, products: {}, reuse: { separation: 'none' } }
  })
  try {
    const args = { tasks: ['coord'], sources: [{ path: left, label: '左' }, { path: other, label: '右' }] }
    const got = await earsToolDefinition.execute(args, exec)
    assertHost(got)
    assert.deepEqual(got.tasks, ['coord'])
    assert.equal(seen.sources.length, 2)
    assert.deepEqual(seen.sources.map((s) => s.label), ['左', '右'])
    assert.equal(got.input, '.anyaudio/test-host-compat/left.wav')
    assert.ok(got.outDir.startsWith('.anyaudio/ears/'))
    assert.equal(got.coord, undefined, 'stubbed run has no real coord.json')
    assert.equal(render(got).includes('undefined'), false)
  } finally { setEarsJobRunner(null) }
})

await step('missing input messages distinguish coord-only from other tasks', async () => {
  await assert.rejects(() => earsToolDefinition.execute({}, exec), /tasks:\["coord"\]/)
  await assert.rejects(() => earsToolDefinition.execute({ tasks: ['coord'] }, exec), /sources/)
  await assert.rejects(() => earsToolDefinition.execute({ tasks: ['coord'], sources: [{ path: left }] }, exec), /两条以上/)
  await assert.rejects(() => earsToolDefinition.execute({ input: left, tasks: ['music'], sources: [{ path: left }, { path: other }] }, exec), /只供 coord/)
  await assert.rejects(() => earsToolDefinition.execute({ tasks: ['coord', 'music'], sources: [{ path: left }, { path: other }] }, exec), /input/)
  await assert.rejects(() => earsToolDefinition.execute({ input: left, tasks: ['perform'] }, exec), /需要 score/)
  await assert.rejects(() => earsToolDefinition.execute({ input: left, tasks: ['coord'], sources: [{ path: left }, { path: join(work, 'absent.wav') }] }, exec), /找不到音频/)
})

await step('coord output distinguishes cross-voice tension from uncertain or inner-chord colour', () => {
  const conflicts = [
    { time: 1, endSec: 1.5, relation: 'single', leadNote: 'C#5', backingTones: ['C4'], backingBass: null, durationSec: 0.5, intervals: [1], relationKind: 'sustained-cross-voice-tension' },
    { time: 2, endSec: 2.5, relation: 'single', leadNote: 'C5', backingTones: ['E4'], backingBass: null, durationSec: 0.5, intervals: [1], relationKind: 'sustained-unattributed-tone' },
  ]
  const text = coordLines({
    schema: 'anyaudio-coord-v1', sources: ['旋律', '伴奏'], lead: '旋律', limits: [],
    summary: { conflicts: conflicts.length, resolvedDissonance: 0, unknownStretches: 0, repeatedShortSeries: 0, repeatedShortOccurrences: 0, durationSec: 8 },
    conflicts, timing: { pairs: {} },
  }).join('\n')
  assert.match(text, /跨声部张力 1 条、其他关系或证据不足 1 条/)
  assert.match(text, /先核实再归因/)
})

await step('delivery guide carries evidence-first reversals, not a generic overtone excuse', async () => {
  const guide = readFileSync(join(root, 'src', 'skills', 'anyaudio.md'), 'utf8')
  const description = [earsToolDefinition.description, ...Object.values(earsToolDefinition.parameters.properties).map((p) => p.description ?? '')].join('\n')
  assert.match(guide, /先核实再判断/)
  // 0.7.6 把这些句子改短了：只守「先核实、再复查」这个意思，不守原句。
  assert.match(guide, /修正报告或相应分析后再复查/)
  assert.match(description, /without evidence/)
  assert.match(description, /correct a misattributed analysis or report before re-checking/)
  assert.match(guide, /泛音/)
  assert.match(description, /overtones/)
  assert.match(guide, /不把误报说成已修复/)
  assert.match(description, /leave what cannot be verified unresolved/)
  assert.match(render({ coord: { schema: 'anyaudio-coord-v1', sources: ['a', 'b'], lag: [] } }), /协调性/)
})

await step('range and summary formatting do not emit negative zero', () => {
  const detail = {
    schema: 'anyaudio-perform-v1', summary: { attacks: 0 }, alignment: { offsetSec: -0 },
    issues: [{ kind: 'late', time: -0, detail: 'x' }], tracks: [],
  }
  const summary = performSummary(detail)
  assertHost(jsonSafe(summary))
  const detailJson = JSON.stringify(detail, (key, value) => Object.is(value, -0) ? 0 : value)
  const parsed = JSON.parse(detailJson)
  assertHost(jsonSafe(parsed))
  const query = { range: { startSec: 0, endSec: 1 }, summary: { attacks: 0, heard: 0, late: 0, early: 0, missing: 0, pitchIssues: 0, drumIssues: 0 }, issues: [{ kind: 'late', time: 0 }], unknown: 0 }
  assertHost(query)
  assert.match(performQueryLines(query).join('\n'), /0\.00s/)
  const music = musicSummary({ run: { mode: 'harmony-only', missingComponent: 'music' }, beats: [], chords: [], key: { name: 'C major', top3: [] }, source: {} })
  assertHost(music)
  assertHost(musicSummary({
    run: {}, tempo: { bpm: 120, filled: 0 }, meter: { beatsPerBar: 4 }, beats: [{ t: 0, sym: 'N' }], chords: [],
    key: { name: 'C major', top3: [] }, source: { durationSec: 1, kind: 'input' },
  }))
  assertHost(queryMusic({ source: { durationSec: 2 }, beats: [{ t: 0, beat: 0, sym: 'N' }], chords: [], bars: [], bass: [], key: { name: 'C major', top3: [] }, run: {} }, { startSec: 0, endSec: 0.01 }))
})

await step('real read-only recording: both requested check calls are host-safe', async () => {
  const song = process.env.EARS_ACCEPT_AUDIO
  const earsDir = process.env.ANYAUDIO_EARS_DIR
  if (!song || !existsSync(song) || !earsDir || !existsSync(earsDir)) {
    console.log('     (gated: set EARS_ACCEPT_AUDIO and ANYAUDIO_EARS_DIR to an installed ears root)')
    return
  }
  process.env.ANYAUDIO_EARS_DIR = earsDir
  const report = await earsToolDefinition.execute({ input: song, tasks: ['checkup'] }, exec)
  const combined = await earsToolDefinition.execute({ input: song, tasks: ['music', 'checkup'] }, exec)
  assertHost(report)
  assertHost(combined)
  assert.equal(report.checkup.balance.balanceDb, 0)
  assert.equal(combined.checkup.balance.balanceDb, 0)
  assert.ok(report.checkup.loudness.integratedLufs < 0)
  assert.ok(combined.music?.bpm > 0 && combined.music.bars > 0)
  assert.ok(report.outDir.startsWith('.anyaudio/ears/') && combined.outDir.startsWith('.anyaudio/ears/'))
  console.log(`     checkup ${report.seconds}s, music+checkup ${combined.seconds}s, BPM ${combined.music.bpm}, bars ${combined.music.bars}, balance ${combined.checkup.balance.balanceDb}`)
})

await step('real read-only recording: two sources run coord without input', async () => {
  const song = process.env.EARS_ACCEPT_AUDIO
  const earsDir = process.env.ANYAUDIO_EARS_DIR
  if (!song || !existsSync(song) || !earsDir || !existsSync(earsDir)) {
    console.log('     (gated: set EARS_ACCEPT_AUDIO and ANYAUDIO_EARS_DIR to an installed ears root)')
    return
  }
  process.env.ANYAUDIO_EARS_DIR = earsDir
  const got = await earsToolDefinition.execute({
    tasks: ['coord'], sources: [{ path: song, label: '同曲A' }, { path: song, label: '同曲B' }],
  }, exec)
  assertHost(got)
  assert.deepEqual(got.tasks, ['coord'])
  assert.equal(got.coord.sources.length, 2)
  assert.ok(got.products.coord && existsSync(join(root, got.products.coord)))
  assert.match(render(got), /协调性：同曲A \+ 同曲B/)
  console.log(`     coord ${got.seconds}s, median lag ${got.coord.lag[0]?.medianLagSec}, conflicts ${got.coord.conflicts}`)
})

await step('worker keeps its independent input guard for missing input and single-source coord', async () => {
  await assert.rejects(() => runEarsJob({ input: '', outDir: join(work, 'missing'), tasks: ['music'], workspaceRoot: root }), (e) => e.code === 'INPUT_REQUIRED')
  await assert.rejects(() => runEarsJob({ input: '', outDir: join(work, 'missing-coord'), tasks: ['coord'], sources: [{ path: left }], workspaceRoot: root }), (e) => e.code === 'INPUT_REQUIRED')
})

await step('DSH tools.register compatibility: supported single-type JSON schema and bounded descriptions', () => {
  const ALLOWED = new Set(['type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const', 'description', 'title', 'default'])
  function checkSchema(node, path) {
    assert.ok(node && typeof node === 'object' && !Array.isArray(node), `${path} must be an object`)
    for (const key of Object.keys(node)) assert.ok(ALLOWED.has(key), `${path}.${key} is not supported by DSH schema subset`)
    if (node.type !== undefined) assert.equal(typeof node.type, 'string', `${path}.type must be a single type string (type arrays are not supported)`)
    if (node.oneOf) {
      assert.ok(!node.type, `${path} must not combine type and oneOf`)
      assert.ok(Array.isArray(node.oneOf) && node.oneOf.length >= 2, `${path}.oneOf needs branches`)
      node.oneOf.forEach((branch, i) => checkSchema(branch, `${path}.oneOf[${i}]`))
    }
    if (node.properties) {
      assert.equal(typeof node.properties, 'object')
      for (const [key, value] of Object.entries(node.properties)) checkSchema(value, `${path}.properties.${key}`)
    }
    if (node.items) checkSchema(node.items, `${path}.items`)
    if (node.required) assert.ok(Array.isArray(node.required))
    if (node.enum) assert.ok(Array.isArray(node.enum))
    assert.equal(typeof JSON.stringify(node), 'string')
  }
  checkSchema(earsToolDefinition.parameters, 'parameters')
  checkSchema(earsToolDefinition.output.schema, 'output.schema')

  const descriptionLength = earsToolDefinition.description.length
  const inputChars = JSON.stringify({ name: earsToolDefinition.name, description: earsToolDefinition.description, parameters: earsToolDefinition.parameters }).length
  assert.ok(descriptionLength < 4000, `ears description ${descriptionLength} must stay well under the 5000 common limit and the 4709 old baseline`)
  assert.ok(inputChars < 13000, `ears serialized input ${inputChars} must stay well under 16384 and the 15066 old baseline`)
  console.log(`     ears description=${descriptionLength} chars, serialized input=${inputChars} chars`)
})

try { await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) }
finally { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value } }
console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
