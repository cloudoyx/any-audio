/**
 * 0.7.5 phase 4: the visible tool guidance and the optional mix detail.
 *
 * Phase 4 is a real task run through a common model, so the two things this
 * change can fix without touching the Skill are the text the model reads before
 * it calls the tool and the reply it reads before it mixes. Both are checked
 * here against the implementation rather than against a copy of it: the effect
 * table is compared field by field with fx.js, and the detail view with what
 * renderer actually reads.
 */
import assert from 'node:assert/strict'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = join(repoRoot, '.anyaudio', 'test-tmp-project-mix-detail-075')
const workspaceRoot = join(scratch, 'workspace')

process.env.ANYAUDIO_STATE = join(scratch, 'state.json')
process.env.ANYAUDIO_CONFIG = join(scratch, 'config.json')

await rm(scratch, { recursive: true, force: true })
await mkdir(workspaceRoot, { recursive: true })

const { encodeWav } = await import('../src/audio/wav.js')
const { projectToolDefinition } = await import('../src/tools/project.js')
const { FX_TYPES, MAX_EQ_BANDS, MAX_FX_PER_CHAIN, defaultFx } = await import('../src/audio/fx.js')
const { readProject, saveProject } = await import('../src/project/store.js')

let passed = 0
let failed = 0

async function test(name, run) {
  try {
    await run()
    passed++
    console.log('ok   ' + name)
  } catch (error) {
    failed++
    console.log('FAIL ' + name)
    console.log('     ' + (error instanceof Error ? error.message : String(error)))
  }
}

function makeExec() {
  return { agent: { workspaceRoot } }
}

async function call(args) {
  try {
    return await projectToolDefinition.execute(args, makeExec())
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

function renderText(args, value) {
  return projectToolDefinition.output.render(args, value).map((block) => block.text).join('\n')
}

async function writeTone(name, seconds, hz) {
  const sampleRate = 48000
  const frames = Math.round(seconds * sampleRate)
  const left = new Float32Array(frames)
  for (let i = 0; i < frames; i++) left[i] = Math.sin((2 * Math.PI * hz * i) / sampleRate) * 0.4
  const path = join(scratch, name)
  await writeFile(path, encodeWav({ sampleRate, channels: [left, Float32Array.from(left)], bitDepth: 16 }))
  return path
}

function escapeRe(text) {
  return String(text).replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
}

// The parameter table the description must state, kept here independently of
// fx.js so a silent drift in either one fails the test.
const FX_RANGES = {
  compressor: {
    thresholdDb: [-60, 0], ratio: [1, 20], attackSec: [0.001, 1],
    releaseSec: [0.01, 2], kneeDb: [0, 40], makeupDb: [-24, 24],
  },
  limiter: { ceilingDb: [-12, 0], releaseSec: [0.01, 2] },
  reverb: { roomSize: [0, 1], damping: [0, 1], wet: [0, 1], dry: [0, 1], width: [0, 1] },
  delay: { timeSec: [0.01, 2], feedback: [0, 0.95], wet: [0, 1], dry: [0, 1] },
  duck: { targetDb: [-40, 0], thresholdDb: [-60, 0], attackSec: [0.001, 1], releaseSec: [0.01, 2] },
  pitch: { rate: [0.25, 4], pitchSemitones: [-12, 12] },
}

await test('DSH description documents every effect field with its range and default', () => {
  const description = projectToolDefinition.description
  assert.equal(typeof description, 'string')
  assert.ok(description.length > 4000, 'the reference is actually present, not a stub')

  for (const type of FX_TYPES) {
    assert.ok(description.includes(' ' + type + ':'), 'the reference names ' + type)
  }
  assert.ok(description.includes('at most ' + MAX_FX_PER_CHAIN + ' effects'), 'the chain limit comes from the implementation')
  assert.ok(description.includes('bands 1–' + MAX_EQ_BANDS), 'and the EQ band limit')
  assert.ok(description.includes('type peaking|lowshelf|highshelf (default peaking)'), 'the EQ band shapes are named')
  assert.ok(description.includes('freqHz 20–20000 Hz (default 1000)'), 'the EQ frequency unit and default are stated')
  assert.ok(description.includes('gainDb -24–24 dB (default 0)'), 'and the band gain')
  assert.ok(description.includes('q 0.1–18 (default 1)'), 'and the band Q')

  for (const [type, fields] of Object.entries(FX_RANGES)) {
    const defaults = defaultFx(type)
    for (const [field, [min, max]] of Object.entries(fields)) {
      assert.ok(description.includes(field + ' ' + min + '–' + max), type + '.' + field + ' states ' + min + '–' + max)
      const pattern = new RegExp(escapeRe(field) + ' ' + escapeRe(min) + '–' + escapeRe(max) + '[^;)]{0,28}\\(default ' + escapeRe(defaults[field]) + '\\)')
      assert.match(description, pattern, type + '.' + field + ' states its default ' + defaults[field])
    }
  }

  assert.ok(description.includes('pingPong boolean (default false)'), 'the delay switch is stated')
  assert.ok(description.includes('preservePitch boolean (default false)'), 'the pitch switch is stated')
  assert.ok(description.includes('sourceTrackId (required'), 'duck names the one input it cannot default')
})

await test('the registered tool DSH receives carries the same guidance', async () => {
  const { registerAllTools } = await import('../src/tools/index.js')
  const registered = new Map()
  const ctx = {
    inject: (_deps, run) => run(ctx),
    effect: (run) => run(),
    get: () => undefined,
    logger: () => {},
    tools: { register: (definition) => registered.set(definition.name, definition) },
  }
  await registerAllTools(ctx, () => {}, { switches: false })
  const definition = registered.get('anyaudio_project')
  assert.ok(definition, 'the project tool is registered with the host')
  assert.equal(definition.description, projectToolDefinition.description, 'the host receives the definition the tests read')
  assert.ok(definition.description.includes('compressor: thresholdDb -60–0 dB'), 'and the effect reference travels with it')
  assert.equal(definition.parameters.properties.mixDetail.type, 'boolean', 'the read detail switch is in the visible schema')
})

await test('DSH description states chain replacement, bus limits and the mixDetail switch', () => {
  const description = projectToolDefinition.description
  assert.ok(description.includes('replaces the whole chain'), 'a chain write is a replacement, not an append')
  assert.ok(description.includes('array order is the processing order'), 'the processing order is the array order')
  assert.ok(description.includes('[] or null clears it'), 'and clearing is stated')
  assert.ok(description.includes('rejected, never clamped'), 'out-of-range values are refused')
  assert.ok(description.includes('masterFx runs after that sum'), 'the bus order is stated')
  assert.ok(description.includes('never re-normalised'), 'the frozen normalisation is stated')
  assert.ok(description.includes('-1.5 dBFS peak'), 'with its target peak')
  assert.ok(description.includes('-120–120 dB'), 'and the fader range')
  assert.ok(description.includes('exists only on the project, never on a track'), 'and where the bus chain lives')
  assert.ok(description.includes('mixDetail:true'), 'the read detail switch is advertised')

  const params = projectToolDefinition.parameters.properties
  assert.equal(params.mixDetail?.type, 'boolean', 'mixDetail is a declared argument')
  assert.ok(projectToolDefinition.output.schema.properties.mix, 'the mix block is declared in the output schema')
})

let projectId
let vocalClipId
let vocalTrackId
let accompanimentTrackId

await test('setup: a vocal and an accompaniment track', async () => {
  const created = await call({ mode: 'create', name: '第四阶段混音详情' })
  assert.equal(created.ok, true, created.error)
  projectId = created.projectId

  const vocal = await call({
    mode: 'add_material', projectId, sourcePath: await writeTone('vocal.wav', 4, 220),
    kind: 'sing', trackName: '人声', category: 'tts',
  })
  assert.equal(vocal.ok, true, vocal.error)
  vocalTrackId = vocal.tracks.find((track) => track.name === '人声').id
  vocalClipId = vocal.tracks.find((track) => track.id === vocalTrackId).clips[0].id

  const bed = await call({
    mode: 'add_material', projectId, sourcePath: await writeTone('bed.wav', 6, 110),
    kind: 'music-stem', trackName: '伴奏', category: 'music', startSec: 0,
  })
  assert.equal(bed.ok, true, bed.error)
  accompanimentTrackId = bed.tracks.find((track) => track.name === '伴奏').id
})

const fullChain = () => [
  { type: 'eq', bands: [{ type: 'peaking', freqHz: 3000, gainDb: 3 }] },
  { type: 'compressor', thresholdDb: -20 },
  { type: 'limiter' },
  { type: 'reverb', wet: 0.4 },
  { type: 'delay', pingPong: true },
  { type: 'duck', sourceTrackId: accompanimentTrackId },
  { type: 'pitch', pitchSemitones: -2, preservePitch: true },
]

await test('update writes the clip mix, a seven-effect chain and the bus chain', async () => {
  const result = await call({
    mode: 'update', projectId,
    changes: [
      { target: 'clip', clipId: vocalClipId, field: 'gainDb', value: -2 },
      { target: 'clip', clipId: vocalClipId, field: 'pan', value: 0.25 },
      { target: 'clip', clipId: vocalClipId, field: 'fadeInSec', value: 0.5 },
      { target: 'clip', clipId: vocalClipId, field: 'fadeOutSec', value: 0.25 },
      { target: 'clip', clipId: vocalClipId, field: 'envelopes', value: { gainDb: [{ timeSec: 0, value: -3 }, { timeSec: 3, value: 2 }] } },
      { target: 'clip', clipId: vocalClipId, field: 'fx', value: fullChain() },
      { target: 'project', field: 'masterFaderDb', value: -3 },
      { target: 'project', field: 'masterFx', value: [{ type: 'limiter', ceilingDb: -2 }, { type: 'eq', bands: [{ type: 'lowshelf', freqHz: 120, gainDb: -2 }] }] },
    ],
  })
  assert.equal(result.ok, true, result.error)
  // Eight changes, but the both-channel envelope replace reports a set and a clear.
  assert.ok(result.applied.length >= 8)
})

await test('read stays compact by default', async () => {
  const value = await call({ mode: 'read', projectId })
  assert.equal(value.ok, true, value.error)
  assert.equal(value.mix, undefined, 'no bus block without mixDetail')
  const vocal = value.tracks.find((track) => track.id === vocalTrackId)
  assert.equal(vocal.clips[0].mix, undefined, 'and no per-clip mix block')
  assert.equal(vocal.audible, undefined, 'nor track state')

  const text = renderText({ mode: 'read', projectId }, value)
  assert.doesNotMatch(text, /Signal order:/, 'the compact summary stays compact')
  assert.doesNotMatch(text, /^Bus:/m)
  assert.match(text, /gain -2\.0 dB/, 'it still reports the current gain')
})

await test('mixDetail returns every clip setting with the effect defaults resolved', async () => {
  const value = await call({ mode: 'read', projectId, mixDetail: true })
  assert.equal(value.ok, true, value.error)

  const vocal = value.tracks.find((track) => track.id === vocalTrackId)
  assert.equal(vocal.audible, true)
  assert.equal(vocal.clipCount, 1)
  assert.equal(vocal.audibleClipCount, 1)

  const clip = vocal.clips[0]
  assert.equal(clip.startSec, 0)
  assert.equal(clip.mix.inSec, 0)
  assert.equal(clip.mix.outSec, 4)
  assert.equal(clip.mix.lengthSec, 4)
  assert.equal(clip.mix.endSec, 4)
  assert.equal(clip.mix.gainDb, -2)
  assert.equal(clip.mix.pan, 0.25)
  assert.equal(clip.mix.fadeInSec, 0.5)
  assert.equal(clip.mix.fadeOutSec, 0.25)
  assert.equal(clip.mix.muted, false)
  assert.deepEqual(clip.mix.envelopes.gainDb, [{ timeSec: 0, value: -3 }, { timeSec: 3, value: 2 }])
  assert.equal(clip.mix.envelopes.pan, undefined, 'the pan channel was cleared by the both-channel replace')

  const chain = clip.mix.fx
  assert.equal(chain.length, 7)
  const [eq, compressor, limiter, reverb, delay, duck, pitch] = chain
  assert.equal(eq.type, 'eq')
  assert.equal(eq.bands[0].freqHz, 3000)
  assert.equal(eq.bands[0].gainDb, 3)
  assert.equal(eq.bands[0].q, 1, 'the omitted Q reads as its default')
  assert.equal(compressor.thresholdDb, -20)
  assert.equal(compressor.ratio, 3)
  assert.equal(compressor.attackSec, 0.01)
  assert.equal(compressor.releaseSec, 0.12)
  assert.equal(compressor.kneeDb, 6)
  assert.equal(compressor.makeupDb, 0)
  assert.equal(limiter.ceilingDb, -1)
  assert.equal(limiter.releaseSec, 0.08)
  assert.equal(reverb.roomSize, 0.6)
  assert.equal(reverb.damping, 0.4)
  assert.equal(reverb.wet, 0.4)
  assert.equal(reverb.dry, 0.85)
  assert.equal(reverb.width, 0.8)
  assert.equal(delay.timeSec, 0.28)
  assert.equal(delay.feedback, 0.3)
  assert.equal(delay.wet, 0.22)
  assert.equal(delay.dry, 0.85)
  assert.equal(delay.pingPong, true)
  assert.equal(duck.sourceTrackId, accompanimentTrackId)
  assert.equal(duck.targetDb, -9)
  assert.equal(duck.thresholdDb, -42)
  assert.equal(duck.attackSec, 0.12)
  assert.equal(duck.releaseSec, 0.4)
  assert.equal(pitch.rate, 1)
  assert.equal(pitch.pitchSemitones, -2)
  assert.equal(pitch.preservePitch, true)

  assert.equal(value.mix.masterFaderDb, -3)
  assert.equal(value.mix.normalizeGainDb, 0)
  assert.equal(value.mix.normalizeFrozen, false)
  assert.equal(value.mix.normalizeTargetDb, -1.5)
  assert.equal(value.mix.appliedGainDb, -3)
  assert.equal(value.mix.anySolo, false)
  assert.equal(value.mix.fxLimits.perChain, MAX_FX_PER_CHAIN)
  assert.equal(value.mix.fxLimits.eqBands, MAX_EQ_BANDS)
  assert.ok(value.mix.signalOrder.includes('masterFx in array order'))
  assert.equal(value.mix.masterFx.length, 2)
  assert.equal(value.mix.masterFx[0].ceilingDb, -2)
  assert.equal(value.mix.masterFx[0].releaseSec, 0.08, 'the bus limiter default is resolved too')
  assert.equal(value.mix.masterFx[1].bands[0].q, 1)

  const allClips = value.tracks.flatMap((track) => track.clips)
  assert.equal(allClips.length, 2, 'every clip is listed, not only the mixed one')
  for (const item of allClips) {
    assert.ok(Number.isFinite(item.mix.endSec), 'every clip reports where it ends')
    assert.ok(Number.isFinite(item.mix.lengthSec), 'and how long it is')
    assert.ok(Array.isArray(item.mix.fx), 'and its effective chain')
  }
})

await test('the read text summary shows the mix detail', async () => {
  const value = await call({ mode: 'read', projectId, mixDetail: true })
  const text = renderText({ mode: 'read', projectId, mixDetail: true }, value)
  assert.match(text, /^Bus: master fader -3\.0 dB \+ normalize 0\.0 dB/m)
  assert.match(text, /not measured yet; the first export freezes it toward a -1\.5 dBFS peak/)
  assert.match(text, /master chain: limiter → eq/)
  assert.match(text, /Signal order: trim to inSec\/outSec → clip gainDb → fadeInSec\/fadeOutSec/)
  assert.match(text, /FX limits: 8 effects per chain, 6 EQ bands/)
  assert.match(text, /mix: position 0\.00s, ends 4\.00s, trim 0\.00–4\.00s \(length 4\.00s\), pan 0\.25, fade in 0\.50s \/ out 0\.25s, unmuted/)
  assert.match(text, /fx: \{"type":"eq"/)
  assert.match(text, /"thresholdDb":-20/)
  assert.match(text, /, audible, 1\/1 clips unmuted/)
})

await test('track state follows mute and solo in the detail view', async () => {
  const mute = await call({ mode: 'update', projectId, changes: [{ target: 'track', trackId: vocalTrackId, field: 'muted', value: true }] })
  assert.equal(mute.ok, true, mute.error)
  let value = await call({ mode: 'read', projectId, mixDetail: true })
  assert.equal(value.tracks.find((track) => track.id === vocalTrackId).audible, false, 'a muted track does not reach the mix')
  assert.equal(value.mix.anySolo, false)
  await call({ mode: 'update', projectId, changes: [{ target: 'track', trackId: vocalTrackId, field: 'muted', value: false }] })

  const solo = await call({ mode: 'update', projectId, changes: [{ target: 'track', trackId: accompanimentTrackId, field: 'solo', value: true }] })
  assert.equal(solo.ok, true, solo.error)
  value = await call({ mode: 'read', projectId, mixDetail: true })
  assert.equal(value.mix.anySolo, true)
  assert.equal(value.tracks.find((track) => track.id === vocalTrackId).audible, false, 'solo silences every other track')
  assert.equal(value.tracks.find((track) => track.id === accompanimentTrackId).audible, true)
  await call({ mode: 'update', projectId, changes: [{ target: 'track', trackId: accompanimentTrackId, field: 'solo', value: false }] })
})

await test('mix reports a frozen normalisation gain once the project has one', async () => {
  const project = await readProject(workspaceRoot, projectId)
  project.normalizeGainDb = 1.5
  await saveProject(workspaceRoot, project, { by: 'agent', note: 'test freeze' })

  const value = await call({ mode: 'read', projectId, mixDetail: true })
  assert.equal(value.mix.normalizeGainDb, 1.5)
  assert.equal(value.mix.normalizeFrozen, true)
  assert.equal(value.mix.appliedGainDb, -1.5)
  const text = renderText({ mode: 'read', projectId, mixDetail: true }, value)
  assert.match(text, /frozen at 1\.50 dB toward a -1\.5 dBFS peak/)

  project.normalizeGainDb = 0
  await saveProject(workspaceRoot, project, { by: 'agent', note: 'test reset' })
})

await test('setting fx replaces the whole chain and keeps array order', async () => {
  const replaced = await call({ mode: 'update', projectId, changes: [{ target: 'clip', clipId: vocalClipId, field: 'fx', value: [{ type: 'delay', timeSec: 0.5 }] }] })
  assert.equal(replaced.ok, true, replaced.error)
  let saved = (await readProject(workspaceRoot, projectId)).tracks.find((track) => track.id === vocalTrackId).items[0]
  assert.equal(saved.fx.length, 1, 'a second fx write replaces the first chain')
  let detail = await call({ mode: 'read', projectId, mixDetail: true })
  let clip = detail.tracks.find((track) => track.id === vocalTrackId).clips[0]
  assert.equal(clip.mix.fx.length, 1)
  assert.equal(clip.mix.fx[0].timeSec, 0.5)

  const ordered = await call({ mode: 'update', projectId, changes: [{ target: 'clip', clipId: vocalClipId, field: 'fx', value: [{ type: 'limiter' }, { type: 'pitch', rate: 1.5 }] }] })
  assert.equal(ordered.ok, true, ordered.error)
  saved = (await readProject(workspaceRoot, projectId)).tracks.find((track) => track.id === vocalTrackId).items[0]
  assert.deepEqual(saved.fx.map((fx) => fx.type), ['limiter', 'pitch'])
  detail = await call({ mode: 'read', projectId, mixDetail: true })
  clip = detail.tracks.find((track) => track.id === vocalTrackId).clips[0]
  assert.deepEqual(clip.mix.fx.map((fx) => fx.type), ['limiter', 'pitch'], 'the detail view keeps the processing order')

  await call({ mode: 'update', projectId, changes: [{ target: 'clip', clipId: vocalClipId, field: 'fx', value: [] }] })
})

await test('out-of-range and unknown effect values are rejected, not clamped', async () => {
  const badRange = await call({ mode: 'update', projectId, changes: [{ target: 'clip', clipId: vocalClipId, field: 'fx', value: [{ type: 'compressor', thresholdDb: -70 }] }] })
  assert.equal(badRange.ok, false)
  assert.match(badRange.error, /between -60 and 0/)

  const badType = await call({ mode: 'update', projectId, changes: [{ target: 'clip', clipId: vocalClipId, field: 'fx', value: [{ type: 'chorus' }] }] })
  assert.equal(badType.ok, false)
  assert.match(badType.error, /one of eq \| compressor/)

  const tooMany = await call({ mode: 'update', projectId, changes: [{ target: 'clip', clipId: vocalClipId, field: 'fx', value: Array.from({ length: MAX_FX_PER_CHAIN + 1 }, () => ({ type: 'limiter' })) }] })
  assert.equal(tooMany.ok, false)
  assert.match(tooMany.error, new RegExp('the limit is ' + MAX_FX_PER_CHAIN))

  const manyBands = await call({ mode: 'update', projectId, changes: [{ target: 'clip', clipId: vocalClipId, field: 'fx', value: [{ type: 'eq', bands: Array.from({ length: MAX_EQ_BANDS + 1 }, () => ({ type: 'peaking', freqHz: 1000, gainDb: 1 })) }] }] })
  assert.equal(manyBands.ok, false)
  assert.match(manyBands.error, new RegExp('the limit is ' + MAX_EQ_BANDS))

  const still = await call({ mode: 'read', projectId, mixDetail: true })
  assert.equal(still.tracks.find((track) => track.id === vocalTrackId).clips[0].mix.fx.length, 0, 'a rejected write left no chain behind')
})

await rm(scratch, { recursive: true, force: true })

console.log('')
console.log(String(passed) + ' passed, ' + String(failed) + ' failed')
if (failed > 0) process.exitCode = 1
