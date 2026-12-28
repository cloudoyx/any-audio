/**
 * Envelope data, validation, serialization, clip boundary transforms and model tool.
 * Runs only inside .anyaudio/test-tmp-envelope-data and never touches user projects.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = join(root, '.anyaudio', 'test-tmp-envelope-data')
const workspaceRoot = join(scratch, 'workspace')

process.env.ANYAUDIO_STATE = join(scratch, 'state.json')
process.env.ANYAUDIO_CONFIG = join(scratch, 'config.json')

const { envelopeAt, sliceEnvelope, sliceEnvelopes, clipGainDbAt, clipPanAt, ENVELOPE_RANGES } = await import('../src/project/envelopes.js')
const { defaultItem, defaultTrack, emptyProject, validateProject, validateEnvelopes, migrate, ProjectSchemaError, ENVELOPE_RANGES: SCHEMA_RANGES } = await import('../src/project/schema.js')
const { createProject, saveProject, readProject } = await import('../src/project/store.js')
const { serializeProject } = await import('../src/client/clipbay/serialize.js')
const editMod = await import('../src/client/clipbay/edit.js')
const { moveClip, trimClip, splitClip, duplicateClip, setClipEnvelope, itemLength, EditError } = editMod
const { projectToolDefinition } = await import('../src/tools/project.js')

await rm(scratch, { recursive: true, force: true })
await mkdir(workspaceRoot, { recursive: true })

let passed = 0
let failed = 0

async function test(name, run) {
  try {
    await run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error instanceof Error ? error.stack || error.message : String(error)}`)
  }
}

function near(actual, expected, tolerance, message) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${message || 'value'}: expected ${expected} ± ${tolerance}, got ${actual}`)
}

function sampleProject(itemOverrides = {}) {
  const project = emptyProject({ id: 'prj_env_test', name: 'envelope test' })
  const track = defaultTrack('trk_1', 'Music')
  track.category = 'music'
  const item = {
    ...defaultItem('itm_1', 'mat_1'),
    startSec: 10, inSec: 2, outSec: 8, gainDb: -2, pan: 0.25, label: 'vox',
    envelopes: {
      gainDb: [{ timeSec: 0.5, value: -12 }, { timeSec: 2, value: 6 }, { timeSec: 5, value: -3 }],
      pan: [{ timeSec: 0, value: -0.5 }, { timeSec: 3, value: 1.5 }, { timeSec: 6, value: 0 }],
    },
    ...itemOverrides,
  }
  track.items.push(item)
  project.tracks.push(track)
  return project
}

function envelopeValue(envelopes, kind, t) {
  return envelopeAt(envelopes?.[kind], t)
}

// --- envelopes.js ------------------------------------------------------------

await test('envelopeAt returns 0 on empty and interpolates linearly with endpoint hold', () => {
  assert.equal(envelopeAt([], 1), 0)
  assert.equal(envelopeAt(undefined, 1), 0)
  assert.equal(envelopeAt(null, 1), 0)
  const points = [{ timeSec: 1, value: -10 }, { timeSec: 3, value: 2 }]
  assert.equal(envelopeAt(points, -5), -10)
  assert.equal(envelopeAt(points, 1), -10)
  assert.equal(envelopeAt(points, 2), -4)
  assert.equal(envelopeAt(points, 3), 2)
  assert.equal(envelopeAt(points, 99), 2)
  const single = [{ timeSec: 2, value: 4.5 }]
  assert.equal(envelopeAt(single, 0), 4.5)
  assert.equal(envelopeAt(single, 2), 4.5)
  assert.equal(envelopeAt(single, 20), 4.5)
})

await test('shared ranges and final pan clamp match the contract', () => {
  assert.deepEqual(ENVELOPE_RANGES, { gainDb: [-60, 24], pan: [-2, 2] })
  assert.deepEqual(SCHEMA_RANGES, { gainDb: [-60, 24], pan: [-2, 2] })
  const item = { gainDb: -3, pan: 0.8, envelopes: { gainDb: [{ timeSec: 1, value: -12 }], pan: [{ timeSec: 1, value: 1.5 }] } }
  assert.equal(clipGainDbAt(item, 0.5), -15)
  assert.equal(clipPanAt(item, 0.5), 1)
  item.pan = -0.8
  item.envelopes.pan[0].value = -1.5
  assert.equal(clipPanAt(item, 0.5), -1)
  const plain = { gainDb: 2, pan: 0.3 }
  assert.equal(clipGainDbAt(plain, 0), 2)
  assert.equal(clipPanAt(plain, 0), 0.3)
})

await test('sliceEnvelope preserves interpolated curves at both cut boundaries', () => {
  const points = [{ timeSec: 0, value: -6 }, { timeSec: 1.7, value: 8 }, { timeSec: 4.2, value: -20 }]
  const sliced = sliceEnvelope(points, 0.9, 2.3)
  assert.ok(sliced.length >= 2)
  validateEnvelopes({ gainDb: sliced }, 'test', 2.3)
  for (let i = 0; i <= 200; i++) {
    const u = (2.3 * i) / 200
    near(envelopeAt(sliced, u), envelopeAt(points, 0.9 + u), 1e-5, 'sliced value')
  }
  // Negative start offset (extending before the first point) holds the first value.
  const extended = sliceEnvelope(points, -1, 2)
  near(envelopeAt(extended, 0), -6, 1e-9, 'hold before first')
  near(envelopeAt(extended, 1), -6, 1e-9, 'hold up to first knot')
})

await test('sliceEnvelope never turns a non-zero flat segment into an empty curve', () => {
  const flat = sliceEnvelope([{ timeSec: 0, value: -10 }, { timeSec: 10, value: -10 }], 3, 2)
  assert.ok(flat.length > 0)
  assert.equal(envelopeAt(flat, 0), -10)
  assert.equal(envelopeAt(flat, 2), -10)
  assert.deepEqual(sliceEnvelope([{ timeSec: 0, value: 0 }, { timeSec: 5, value: 0 }], 1, 2), [])
  assert.equal(sliceEnvelopes(undefined, 0, 2), undefined)
  assert.equal(sliceEnvelopes({ gainDb: [] }, 0, 2), undefined)
  const both = sliceEnvelopes({ gainDb: [{ timeSec: 1, value: 4 }], pan: [] }, 0, 3)
  assert.ok(both.gainDb?.length === 1 && !both.pan)
})

// --- schema.js ---------------------------------------------------------------

await test('validateProject accepts valid envelopes, boundaries and omitted channels', () => {
  assert.ok(validateProject(sampleProject()))
  const len = 6 // outSec 8 - inSec 2
  const p = sampleProject({
    envelopes: {
      gainDb: [{ timeSec: 0, value: -60 }, { timeSec: len, value: 24 }],
      pan: [{ timeSec: 0, value: -2 }, { timeSec: 3, value: 0 }, { timeSec: len, value: 2 }],
    },
  })
  assert.ok(validateProject(p))
  assert.ok(validateProject(sampleProject({ envelopes: {} })))
  assert.ok(validateProject(sampleProject({ envelopes: { gainDb: [] } })))
  assert.ok(validateProject(sampleProject({ envelopes: { pan: [{ timeSec: 0, value: 0 }] } })))
  const legacy = sampleProject()
  delete legacy.tracks[0].items[0].envelopes
  assert.ok(validateProject(validateEnvelopes === undefined ? legacy : migrate(legacy)))
})

await test('validateProject rejects every invalid envelope shape, range and ordering', () => {
  const bad = [
    [], 'x', 5, true,
    { volume: [] },
    { gainDb: {} }, { gainDb: 1 }, { gainDb: 'x' }, { pan: [null] }, { pan: [5] },
    { gainDb: [{ timeSec: -0.01, value: 0 }] },
    { gainDb: [{ timeSec: 6.01, value: 0 }] },
    { gainDb: [{ timeSec: NaN, value: 0 }] },
    { gainDb: [{ timeSec: 0, value: Infinity }] },
    { gainDb: [{ timeSec: 0 }] },
    { gainDb: [{ timeSec: 1, value: -60.01 }] },
    { gainDb: [{ timeSec: 1, value: 24.01 }] },
    { pan: [{ timeSec: 1, value: -2.01 }] },
    { pan: [{ timeSec: 1, value: 2.01 }] },
    { gainDb: [{ timeSec: 1, value: 0 }, { timeSec: 1, value: 1 }] },
    { gainDb: [{ timeSec: 2, value: 0 }, { timeSec: 1, value: 1 }] },
  ]
  for (const envelopes of bad) {
    const p = sampleProject({ envelopes })
    assert.throws(() => validateProject(p), ProjectSchemaError, `should reject ${JSON.stringify(envelopes)}`)
  }
})

await test('project store saves, writes clean UTF-8 JSON and reopens envelopes intact', async () => {
  const ws = join(workspaceRoot, 'store-roundtrip')
  const created = await createProject(ws, { name: '包络往返', id: 'prj_env_store' })
  const source = sampleProject({
    envelopes: { gainDb: [{ timeSec: 0, value: -24 }, { timeSec: 3.25, value: 4.5 }], pan: [{ timeSec: 0.5, value: -1 }, { timeSec: 5.5, value: 2 }] },
  })
  created.tracks = source.tracks
  await saveProject(ws, created, { by: 'user', note: 'set envelopes' })
  const rawText = await readFile(join(ws, '.anyaudio', 'projects', 'prj_env_store', 'project.json'), 'utf8')
  assert.equal(rawText.charCodeAt(0), 0x7b, 'project.json has no UTF-8 BOM')
  const raw = JSON.parse(rawText)
  assert.deepEqual(raw.tracks[0].items[0].envelopes, source.tracks[0].items[0].envelopes)
  const reopened = await readProject(ws, 'prj_env_store')
  assert.deepEqual(reopened.tracks[0].items[0].envelopes, source.tracks[0].items[0].envelopes)
  // Legacy clip without envelopes still opens and serializes without inventing envelopes.
  const legacyItem = created.tracks[0].items[0]
  delete legacyItem.envelopes
  await saveProject(ws, created, { note: 'clear' })
  const reopenedLegacy = await readProject(ws, 'prj_env_store')
  assert.equal(reopenedLegacy.tracks[0].items[0].envelopes, undefined)
})

// --- serialize.js ------------------------------------------------------------

await test('serializeProject keeps non-empty channels, deep-copies points and omits empties', () => {
  const p = sampleProject()
  p.tracks[0].items[0].viewOnly = 'local-only'
  const saved = serializeProject(p)
  const item = saved.tracks[0].items[0]
  assert.deepEqual(item.envelopes, p.tracks[0].items[0].envelopes)
  assert.equal(item.viewOnly, undefined)
  item.envelopes.gainDb[0].value = 99
  assert.equal(p.tracks[0].items[0].envelopes.gainDb[0].value, -12, 'deep-copied envelope points')

  const onlyPan = serializeProject(sampleProject({ envelopes: { gainDb: [], pan: [{ timeSec: 1, value: 1 }] } }))
  assert.deepEqual(Object.keys(onlyPan.tracks[0].items[0].envelopes), ['pan'])
  for (const empty of [{}, { gainDb: [] }, { gainDb: [], pan: [] }]) {
    const out = serializeProject(sampleProject({ envelopes: empty }))
    assert.equal(out.tracks[0].items[0].envelopes, undefined)
  }
  // Reopening through store after a browser-style serialize save keeps the curves.
  const roundTrip = validateProject(serializeProject(sampleProject()))
  assert.deepEqual(roundTrip.tracks[0].items[0].envelopes, p.tracks[0].items[0].envelopes)
})

// --- edit.js boundary transforms ---------------------------------------------

await test('moveClip and duplicateClip carry envelopes unchanged and deep-copied', () => {
  const before = sampleProject()
  const moved = moveClip(before, { trackId: 'trk_1', itemId: 'itm_1', startSec: 25.5 }).project
  const movedItem = moved.tracks[0].items[0]
  assert.deepEqual(movedItem.envelopes, before.tracks[0].items[0].envelopes)
  for (let u = 0; u <= 6; u += 0.25) {
    near(envelopeValue(movedItem.envelopes, 'gainDb', u), envelopeValue(before.tracks[0].items[0].envelopes, 'gainDb', u), 1e-9)
  }
  const dup = duplicateClip(before, { trackId: 'trk_1', itemId: 'itm_1', newItemId: 'itm_copy' }).project
  const orig = dup.tracks[0].items.find((i) => i.id === 'itm_1')
  const copy = dup.tracks[0].items.find((i) => i.id === 'itm_copy')
  assert.deepEqual(copy.envelopes, orig.envelopes)
  copy.envelopes.gainDb[0].value = 20
  assert.equal(orig.envelopes.gainDb[0].value, -12, 'copy envelopes are independent')
  assert.ok(validateProject(dup))
})

await test('trimClip start and end preserve envelope values on surviving audio', () => {
  for (const [edge, delta] of [['start', 1.3], ['start', -1.1], ['end', -2.4], ['end', 3]]) {
    const before = sampleProject()
    const origItem = before.tracks[0].items[0]
    const after = trimClip(before, { trackId: 'trk_1', itemId: 'itm_1', edge, deltaSec: delta }).project
    assert.ok(validateProject(after), `trimmed project valid for ${edge} ${delta}`)
    const trimmed = after.tracks[0].items[0]
    const length = itemLength(trimmed)
    for (let i = 0; i <= 300; i++) {
      const u = (length * i) / 300
      const oldLocal = (trimmed.inSec - origItem.inSec) + u
      for (const kind of ['gainDb', 'pan']) {
        near(
          envelopeValue(trimmed.envelopes, kind, u),
          envelopeValue(origItem.envelopes, kind, oldLocal),
          1e-5,
          `${kind} trim ${edge} ${delta} at u=${u}`,
        )
      }
    }
    // Input untouched
    assert.equal(origItem.inSec, 2)
  }
})

await test('trimClip keeps non-zero flat curve values when all original knots are trimmed away', () => {
  const before = sampleProject({ envelopes: { gainDb: [{ timeSec: 1, value: -9 }, { timeSec: 2, value: -9 }] } })
  const after = trimClip(before, { trackId: 'trk_1', itemId: 'itm_1', edge: 'start', deltaSec: 3 }).project
  const trimmed = after.tracks[0].items[0]
  assert.equal(envelopeValue(trimmed.envelopes, 'gainDb', 0), -9)
  assert.equal(envelopeValue(trimmed.envelopes, 'gainDb', itemLength(trimmed)), -9)
  assert.ok(validateProject(after))
})

await test('splitClip produces two halves whose envelopes meet seamlessly at the cut', () => {
  const before = sampleProject()
  const orig = before.tracks[0].items[0]
  const atSec = 13.345678
  const after = splitClip(before, { trackId: 'trk_1', itemId: 'itm_1', atSec, newItemId: 'itm_right' }).project
  assert.ok(validateProject(after))
  const items = after.tracks[0].items
  const left = items.find((i) => i.id === 'itm_1')
  const right = items.find((i) => i.id === 'itm_right')
  for (const kind of ['gainDb', 'pan']) {
    const leftEnd = envelopeValue(left.envelopes, kind, itemLength(left))
    const rightStart = envelopeValue(right.envelopes, kind, 0)
    near(leftEnd, rightStart, 1e-6, `seam ${kind}`)
    for (let i = 1; i < 400; i++) {
      const t = left.startSec + (itemLength(orig) * i) / 400
      const actual = t < left.startSec + itemLength(left)
        ? envelopeValue(left.envelopes, kind, t - left.startSec)
        : envelopeValue(right.envelopes, kind, t - right.startSec)
      const expected = envelopeValue(orig.envelopes, kind, t - orig.startSec)
      near(actual, expected, 1e-4, `${kind} after split at timeline ${t}`)
    }
  }
  // No envelope in -> no envelope property added.
  const plain = sampleProject()
  delete plain.tracks[0].items[0].envelopes
  const plainSplit = splitClip(plain, { trackId: 'trk_1', itemId: 'itm_1', atSec: 12, newItemId: 'r2' }).project
  assert.ok(plainSplit.tracks[0].items.every((i) => !('envelopes' in i)))
})

await test('edit.js still works when loaded with imports stripped like clipbay-edit.mjs', async () => {
  const fxSource = readFileSync(join(root, 'src', 'audio', 'fx.js'), 'utf8')
  const editSource = readFileSync(join(root, 'src', 'client', 'clipbay', 'edit.js'), 'utf8').replace(/^import .*$/gm, '')
  const tStub = 'function t(key, ...args) { return String(key).replace(/\\{(\\d+)\\}/g, (_, i) => String(args[Number(i)] ?? "")) }'
  const stripped = await import(`data:text/javascript;base64,${Buffer.from(`${fxSource}\n${tStub}\n${editSource}`, 'utf8').toString('base64')}`)
  const after = stripped.splitClip(sampleProject(), { trackId: 'trk_1', itemId: 'itm_1', atSec: 12.5, newItemId: 'r_stripped' }).project
  assert.ok(validateProject(after))
  const trimmed = stripped.trimClip(after, { trackId: 'trk_1', itemId: 'itm_1', edge: 'start', deltaSec: 0.75 }).project
  assert.ok(validateProject(trimmed))
})

await test('setClipEnvelope edits one channel and validates points', () => {
  const p = sampleProject()
  const setGain = setClipEnvelope(p, { trackId: 'trk_1', itemId: 'itm_1', kind: 'gainDb', points: [{ timeSec: 0, value: -20 }] }).project
  assert.deepEqual(setGain.tracks[0].items[0].envelopes.gainDb, [{ timeSec: 0, value: -20 }])
  assert.deepEqual(setGain.tracks[0].items[0].envelopes.pan, p.tracks[0].items[0].envelopes.pan)
  const cleared = setClipEnvelope(setGain, { trackId: 'trk_1', itemId: 'itm_1', kind: 'gainDb', points: [] }).project
  assert.equal(cleared.tracks[0].items[0].envelopes.gainDb, undefined)
  assert.ok(cleared.tracks[0].items[0].envelopes.pan)
  assert.throws(() => setClipEnvelope(p, { trackId: 'trk_1', itemId: 'itm_1', kind: 'gainDb', points: [{ timeSec: 0, value: 25 }] }), EditError)
})

// --- anyaudio_project tool ---------------------------------------------------

const exec = { agent: { workspaceRoot: join(workspaceRoot, 'tool-workspace') } }
const toolRoot = exec.agent.workspaceRoot

async function toolCall(args) {
  try {
    return await projectToolDefinition.execute(args, exec)
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

let toolProjectId
let toolClipId

await test('tool setup: isolated project with a clip and initial envelopes', async () => {
  const created = await createProject(toolRoot, { name: '模型包络测试', id: 'prj_env_tool' })
  toolProjectId = created.id
  const item = { ...defaultItem('itm_tool', 'mat_tone'), startSec: 4, inSec: 1, outSec: 7, gainDb: -1, pan: 0.2, label: '人声' }
  item.envelopes = { pan: [{ timeSec: 0, value: -0.2 }, { timeSec: 6, value: 0.5 }] }
  created.tracks.push({ ...defaultTrack('trk_tool', 'Vocal'), category: 'music', items: [item] })
  await saveProject(toolRoot, created, { note: 'seed' })
  toolClipId = item.id
})

await test('tool read returns envelopes and explains units, ranges and set/clear fields', async () => {
  const result = await toolCall({ mode: 'read', projectId: toolProjectId })
  assert.equal(result.ok, true, result.error)
  const clip = result.tracks[0].clips[0]
  assert.deepEqual(clip.envelopes.pan, [{ timeSec: 0, value: -0.2 }, { timeSec: 6, value: 0.5 }])
  const text = projectToolDefinition.output.render({ mode: 'read' }, result).map((b) => b.text).join('\n')
  assert.ok(text.includes('envelopes'), 'read text includes envelopes')
  assert.ok(text.includes('-60..24') && text.includes('-2..2'), 'read text states gain and pan ranges')
  assert.ok(text.includes('timeSec') && text.includes('outSec-inSec'), 'read text states timeSec unit')
  assert.ok(text.includes('envelopeGainDb') && text.includes('envelopePan'), 'read text names single-channel fields')
})

await test('tool sets and clears gainDb and pan envelopes independently and persists on reopen', async () => {
  const setGain = await toolCall({
    mode: 'update', projectId: toolProjectId,
    changes: [{ target: 'clip', clipId: toolClipId, field: 'envelopeGainDb', value: [{ timeSec: 0, value: -8 }, { timeSec: 3, value: 4 }] }],
  })
  assert.equal(setGain.ok, true, setGain.error)
  assert.ok(setGain.applied[0].includes('dB') && setGain.applied[0].includes('timeSec'), 'applied note explains units')
  let clip = setGain.tracks[0].clips[0]
  assert.deepEqual(clip.envelopes.gainDb, [{ timeSec: 0, value: -8 }, { timeSec: 3, value: 4 }])
  assert.ok(clip.envelopes.pan, 'existing pan envelope kept')

  const clearGain = await toolCall({
    mode: 'update', projectId: toolProjectId,
    changes: [{ target: 'clip', clipId: toolClipId, field: 'envelopeGainDb', value: [] }],
  })
  assert.equal(clearGain.ok, true, clearGain.error)
  clip = (await toolCall({ mode: 'read', projectId: toolProjectId })).tracks[0].clips[0]
  assert.equal(clip.envelopes?.gainDb, undefined)
  assert.ok(clip.envelopes?.pan, 'pan survived gain clearing')

  const both = await toolCall({
    mode: 'update', projectId: toolProjectId,
    changes: [{
      target: 'clip', clipId: toolClipId, field: 'envelopes',
      value: { gainDb: [{ timeSec: 1, value: -60 }, { timeSec: 6, value: 24 }], pan: [{ timeSec: 0, value: -2 }, { timeSec: 6, value: 2 }] },
    }],
  })
  assert.equal(both.ok, true, both.error)
  const reopened = await readProject(toolRoot, toolProjectId)
  const savedClip = reopened.tracks[0].items.find((i) => i.id === toolClipId)
  assert.equal(savedClip.envelopes.gainDb.length, 2)
  assert.equal(savedClip.envelopes.pan.length, 2)

  const clearAll = await toolCall({
    mode: 'update', projectId: toolProjectId,
    changes: [{ target: 'clip', clipId: toolClipId, field: 'envelopes', value: null }],
  })
  assert.equal(clearAll.ok, true, clearAll.error)
  const afterClear = await readProject(toolRoot, toolProjectId)
  assert.equal(afterClear.tracks[0].items.find((i) => i.id === toolClipId).envelopes, undefined)
})

await test('tool rejects invalid envelope values without overwriting the saved project', async () => {
  const badValues = [
    { field: 'envelopeGainDb', value: [{ timeSec: 0, value: 25 }] },
    { field: 'envelopePan', value: [{ timeSec: 0, value: -2.5 }] },
    { field: 'envelopeGainDb', value: [{ timeSec: 2, value: 0 }, { timeSec: 1, value: 1 }] },
    { field: 'envelopeGainDb', value: [{ timeSec: 6.5, value: 0 }] },
    { field: 'envelopes', value: { unknown: [{ timeSec: 0, value: 0 }] } },
  ]
  for (const change of badValues) {
    const result = await toolCall({ mode: 'update', projectId: toolProjectId, changes: [{ target: 'clip', clipId: toolClipId, ...change }] })
    assert.equal(result.ok, false, `must reject ${JSON.stringify(change)}`)
  }
  const reopened = await readProject(toolRoot, toolProjectId)
  assert.equal(reopened.tracks[0].items.find((i) => i.id === toolClipId).envelopes, undefined, 'failed saves wrote nothing')
})

// --- tool: inSec / outSec changes re-cut the envelopes ------------------------

const BASE_ENVELOPES = () => ({
  gainDb: [
    { timeSec: 0, value: -12 }, { timeSec: 2, value: 0 }, { timeSec: 5, value: 6 },
    { timeSec: 8, value: -3 }, { timeSec: 10, value: 0 },
  ],
  pan: [{ timeSec: 0, value: -1 }, { timeSec: 4, value: 0.5 }, { timeSec: 10, value: 1 }],
})

async function seedToolClip({ inSec, outSec, envelopes }) {
  const project = await readProject(toolRoot, toolProjectId)
  const clip = project.tracks[0].items.find((item) => item.id === toolClipId)
  clip.inSec = inSec
  clip.outSec = outSec
  clip.gainDb = -1
  clip.pan = 0.2
  if (envelopes === undefined) delete clip.envelopes
  else clip.envelopes = structuredClone(envelopes)
  await saveProject(toolRoot, project, { note: 'seed' })
}

async function storedToolClip() {
  const project = await readProject(toolRoot, toolProjectId)
  return project.tracks[0].items.find((item) => item.id === toolClipId)
}

function clipChanges(...fields) {
  return fields.map(([field, value]) => ({ target: 'clip', clipId: toolClipId, field, value }))
}

await test('tool: moving inSec and outSec in one update re-cuts the curve to the final window', async () => {
  const origin = BASE_ENVELOPES()
  await seedToolClip({ inSec: 0, outSec: 10, envelopes: origin })
  const result = await toolCall({ mode: 'update', projectId: toolProjectId, changes: clipChanges(['inSec', 2], ['outSec', 8]) })
  assert.equal(result.ok, true, result.error)

  const clip = await storedToolClip()
  assert.equal(clip.inSec, 2)
  assert.equal(clip.outSec, 8)
  assert.deepEqual(clip.envelopes, {
    gainDb: sliceEnvelope(origin.gainDb, 2, 6),
    pan: sliceEnvelope(origin.pan, 2, 6),
  })
  for (let i = 0; i <= 240; i++) {
    const u = (6 * i) / 240
    for (const kind of ['gainDb', 'pan']) {
      near(envelopeAt(clip.envelopes[kind], u), envelopeAt(origin[kind], 2 + u), 1e-6, `${kind} re-cut at ${u}`)
    }
  }
  // Every stored point now sits inside 0..outSec-inSec, so the schema accepts it
  // instead of failing with "timeSec must be between 0 and ...".
  for (const kind of ['gainDb', 'pan']) {
    for (const point of clip.envelopes[kind]) {
      assert.ok(point.timeSec >= 0 && point.timeSec <= 6, `${kind} point ${point.timeSec} outside the new window`)
    }
  }
  assert.ok(result.applied.some((note) => note.includes('区间改为 2–8s')), `the reply explains the re-cut: ${result.applied.join(' | ')}`)
})

await test('tool: the order of inSec and outSec in one update does not change the result', async () => {
  const origin = BASE_ENVELOPES()
  await seedToolClip({ inSec: 0, outSec: 10, envelopes: origin })
  const inFirst = await toolCall({ mode: 'update', projectId: toolProjectId, changes: clipChanges(['inSec', 2], ['outSec', 8]) })
  assert.equal(inFirst.ok, true, inFirst.error)
  const first = await storedToolClip()

  await seedToolClip({ inSec: 0, outSec: 10, envelopes: origin })
  const outFirst = await toolCall({ mode: 'update', projectId: toolProjectId, changes: clipChanges(['outSec', 8], ['inSec', 2]) })
  assert.equal(outFirst.ok, true, outFirst.error)
  const second = await storedToolClip()

  assert.deepEqual(second.envelopes, first.envelopes)
})

await test('tool: both ends can move past the old window even when inSec alone would be invalid', async () => {
  const origin = { gainDb: [{ timeSec: 0, value: -6 }, { timeSec: 4, value: 6 }] }
  await seedToolClip({ inSec: 0, outSec: 4, envelopes: origin })
  // Reading the batch change by change, inSec 6 already exceeds the old outSec 4;
  // only the final window 6..9 is valid, and that is what has to be used.
  const result = await toolCall({ mode: 'update', projectId: toolProjectId, changes: clipChanges(['inSec', 6], ['outSec', 9]) })
  assert.equal(result.ok, true, result.error)

  const clip = await storedToolClip()
  assert.equal(clip.inSec, 6)
  assert.equal(clip.outSec, 9)
  for (const u of [0, 1.5, 3]) near(envelopeAt(clip.envelopes.gainDb, u), 6, 1e-9, `endpoint hold at ${u}`)
  for (const point of clip.envelopes.gainDb) assert.ok(point.timeSec >= 0 && point.timeSec <= 3)
})

await test('tool: extending either edge holds the endpoint values instead of dropping the curve', async () => {
  const origin = {
    gainDb: [{ timeSec: 0, value: -6 }, { timeSec: 3, value: 0 }],
    pan: [{ timeSec: 0, value: -1 }, { timeSec: 4, value: 1 }],
  }
  await seedToolClip({ inSec: 2, outSec: 6, envelopes: origin })
  const result = await toolCall({ mode: 'update', projectId: toolProjectId, changes: clipChanges(['inSec', 0], ['outSec', 8]) })
  assert.equal(result.ok, true, result.error)

  const clip = await storedToolClip()
  for (let i = 0; i <= 240; i++) {
    const u = (8 * i) / 240
    for (const kind of ['gainDb', 'pan']) {
      // old local time = new local time + (newIn - oldIn) = u - 2
      near(envelopeAt(clip.envelopes[kind], u), envelopeAt(origin[kind], u - 2), 1e-6, `${kind} hold at ${u}`)
    }
  }
  for (const kind of ['gainDb', 'pan']) {
    for (const point of clip.envelopes[kind]) assert.ok(point.timeSec >= 0 && point.timeSec <= 8)
  }
})

await test('tool: an explicit envelope set in the same update wins for its channel, the other is re-cut', async () => {
  const origin = BASE_ENVELOPES()
  await seedToolClip({ inSec: 0, outSec: 10, envelopes: origin })
  const explicitGain = [{ timeSec: 0, value: 3 }, { timeSec: 6, value: -3 }]
  const result = await toolCall({
    mode: 'update', projectId: toolProjectId,
    changes: clipChanges(['inSec', 2], ['envelopeGainDb', explicitGain], ['outSec', 8]),
  })
  assert.equal(result.ok, true, result.error)

  const clip = await storedToolClip()
  assert.deepEqual(clip.envelopes.gainDb, explicitGain, 'the explicit curve is used as given, never trimmed')
  assert.deepEqual(clip.envelopes.pan, sliceEnvelope(origin.pan, 2, 6), 'the untouched channel is re-cut')
})

await test('tool: listing the explicit set before or after the window change gives the same curves', async () => {
  const origin = BASE_ENVELOPES()
  const explicitGain = [{ timeSec: 1, value: 2 }]
  await seedToolClip({ inSec: 0, outSec: 10, envelopes: origin })
  const before = await toolCall({
    mode: 'update', projectId: toolProjectId,
    changes: clipChanges(['envelopeGainDb', explicitGain], ['inSec', 2], ['outSec', 8]),
  })
  assert.equal(before.ok, true, before.error)
  const first = await storedToolClip()

  await seedToolClip({ inSec: 0, outSec: 10, envelopes: origin })
  const after = await toolCall({
    mode: 'update', projectId: toolProjectId,
    changes: clipChanges(['inSec', 2], ['outSec', 8], ['envelopeGainDb', explicitGain]),
  })
  assert.equal(after.ok, true, after.error)
  const second = await storedToolClip()

  assert.deepEqual(second.envelopes, first.envelopes)
})

await test('tool: an explicit set is checked against the final length and a bad one saves nothing', async () => {
  const origin = BASE_ENVELOPES()
  await seedToolClip({ inSec: 0, outSec: 10, envelopes: origin })
  const result = await toolCall({
    mode: 'update', projectId: toolProjectId,
    // 7s is fine on the old 10s clip but outside the 6s final window.
    changes: clipChanges(['inSec', 2], ['outSec', 8], ['envelopePan', [{ timeSec: 0, value: 0 }, { timeSec: 7, value: 1 }]]),
  })
  assert.equal(result.ok, false, 'a point outside the final window must be refused')
  assert.match(result.error, /between 0 and 6/)

  const clip = await storedToolClip()
  assert.equal(clip.inSec, 0, 'the refused batch wrote nothing')
  assert.equal(clip.outSec, 10)
  assert.deepEqual(clip.envelopes, origin)
})

await test('tool: a batch whose final window is not positive is refused with a readable message', async () => {
  const origin = BASE_ENVELOPES()
  await seedToolClip({ inSec: 0, outSec: 10, envelopes: origin })
  const result = await toolCall({ mode: 'update', projectId: toolProjectId, changes: clipChanges(['inSec', 10]) })
  assert.equal(result.ok, false)
  assert.match(result.error, /outSec must be greater than inSec/)
  assert.match(result.error, /Nothing was saved/)
  assert.match(result.error, /最终|both ends|final window/)

  const clip = await storedToolClip()
  assert.equal(clip.inSec, 0)
  assert.deepEqual(clip.envelopes, origin)
})

await test('tool: trimming a clip with no envelopes invents none', async () => {
  await seedToolClip({ inSec: 0, outSec: 10, envelopes: undefined })
  const result = await toolCall({ mode: 'update', projectId: toolProjectId, changes: clipChanges(['inSec', 1], ['outSec', 9]) })
  assert.equal(result.ok, true, result.error)
  const clip = await storedToolClip()
  assert.equal('envelopes' in clip, false)
})

await test('tool: deleting the clip in the same batch as a window change is safe', async () => {
  await seedToolClip({ inSec: 0, outSec: 10, envelopes: BASE_ENVELOPES() })
  const result = await toolCall({
    mode: 'update', projectId: toolProjectId,
    changes: clipChanges(['inSec', 1], ['delete', null]),
  })
  assert.equal(result.ok, true, result.error)
  const project = await readProject(toolRoot, toolProjectId)
  assert.equal(project.tracks[0].items.some((item) => item.id === toolClipId), false, 'the clip is gone, not resurrected')
})

await test('tool schema documents envelope units and set/clear operations', () => {
  assert.ok(projectToolDefinition.description.includes('timeSec'))
  assert.ok(projectToolDefinition.description.includes('-60..24'))
  assert.ok(projectToolDefinition.description.includes('envelopeGainDb'))
})

await rm(scratch, { recursive: true, force: true }).catch(() => {})
console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
