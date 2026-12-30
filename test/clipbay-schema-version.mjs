/**
 * What 0.7.5 must write so that 0.7.4 refuses the new format, and keeps opening
 * everything else.
 *
 * 0.7.4 decides compatibility from schemaVersion and nothing else: its migrate
 * refuses a version newer than 1 when a project is opened, its validateProject
 * refuses anything but 1 when one is saved. So a file that carries musicGrid or
 * clip envelopes has to declare 2, or an old build opens it, knows nothing about
 * those fields and flattens them on the next save. A file that carries neither
 * has to keep declaring 1, or the same build is locked out of an arrangement it
 * reads perfectly.
 *
 * The two 0.7.4 rules are reproduced below (open074, save074) with the messages a
 * person actually sees; both were checked against the released source. Everything
 * else here is this build: what it writes, where, and what comes back.
 *
 * Runs inside .anyaudio/test-tmp-schema-version and never touches user projects.
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = join(root, '.anyaudio', 'test-tmp-schema-version')
const workspaceRoot = join(scratch, 'workspace')

process.env.ANYAUDIO_STATE = join(scratch, 'state.json')
process.env.ANYAUDIO_CONFIG = join(scratch, 'config.json')

const {
  BASE_SCHEMA_VERSION,
  SCHEMA_VERSION,
  defaultItem,
  defaultTrack,
  emptyProject,
  migrate,
  schemaVersionFor,
  stampForSave,
  validateProject,
} = await import('../src/project/schema.js')
const { createProject, readDraft, readProject, saveProject, writeDraft } = await import('../src/project/store.js')
const { projectSchemaVersion, serializeProject } = await import('../src/client/clipbay/serialize.js')
const { projectToolDefinition } = await import('../src/tools/project.js')

await rm(scratch, { recursive: true, force: true })
await mkdir(workspaceRoot, { recursive: true })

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

const GRID = { bpm: 120, meter: '4/4', offsetSec: 0, display: 'both', division: '1/4', snap: false }

const projectFolder = (id) => join(workspaceRoot, '.anyaudio', 'projects', id)

async function readRaw(id) {
  return JSON.parse(await readFile(join(projectFolder(id), 'project.json'), 'utf8'))
}

async function readDraftRaw(id) {
  return JSON.parse(await readFile(join(projectFolder(id), 'project.draft.json'), 'utf8'))
}

/** One clip on one track; no test here opens the material behind it. */
function withClip(project, item = {}) {
  const track = defaultTrack('trk_1', '音乐')
  track.category = 'music'
  track.items = [{ ...defaultItem('itm_1', 'mat_1'), startSec: 10, inSec: 0, outSec: 4, label: 'A', ...item }]
  project.tracks = [track]
  return project
}

/**
 * What 0.7.4 answers when it opens a project (migrate in its schema.js): the
 * message it fails with, or null when it accepts the file.
 */
function open074(raw) {
  const version = Number.isInteger(raw?.schemaVersion) ? raw.schemaVersion : 1
  if (version < 1) return 'project schemaVersion ' + version + ' is not valid'
  if (version > 1) return 'project schemaVersion ' + version + ' is newer than this plugin understands (1)'
  return null
}

/** What 0.7.4 answers when it saves a project (validateProject in its schema.js). */
function save074(project) {
  return project?.schemaVersion === 1 ? null : 'project.schemaVersion must be 1, got ' + String(project?.schemaVersion)
}

const toolExec = { agent: { workspaceRoot } }

async function callTool(args) {
  return projectToolDefinition.execute(args, toolExec)
}

// --- the files this build writes ---------------------------------------------

await test('a project with no 0.7.5 field is still written as v1, so 0.7.4 opens and saves it', async () => {
  const created = await createProject(workspaceRoot, { name: '旧版可读工程' })
  assert.equal(created.schemaVersion, BASE_SCHEMA_VERSION, 'a fresh project without a grid starts at v1')
  const raw = await readRaw(created.id)
  assert.equal(raw.schemaVersion, BASE_SCHEMA_VERSION)
  assert.equal(open074(raw), null, '0.7.4 must open it')
  assert.equal(save074(raw), null, 'and be able to save it too')
})

await test('a 0.7.4 project opens unchanged and saves without gaining or losing a field', async () => {
  const created = await createProject(workspaceRoot, { name: '旧版工程' })
  const base = await readRaw(created.id)
  const item = {
    id: 'itm_legacy', material: 'mat_legacy', startSec: 2, inSec: 0.5, outSec: 4.5,
    gainDb: -2, pan: 0.25, fadeInSec: 0.1, fadeOutSec: 0.2, muted: false, label: '副歌',
  }
  const legacy = {
    ...base,
    schemaVersion: 1,
    tracks: [{ id: 'trk_legacy', name: '伴奏', category: 'music', muted: false, solo: false, items: [item] }],
  }
  await writeFile(join(projectFolder(created.id), 'project.json'), JSON.stringify(legacy, null, 2), 'utf8')

  const opened = await readProject(workspaceRoot, created.id)
  assert.equal(opened.schemaVersion, BASE_SCHEMA_VERSION, 'a v1 file stays v1')
  assert.deepEqual(opened.tracks, legacy.tracks, 'opening must not reshape the arrangement')
  assert.equal(Object.hasOwn(opened, 'musicGrid'), false, 'no grid is invented')

  await saveProject(workspaceRoot, opened, { by: 'user', note: '' })
  const back = await readRaw(created.id)
  assert.equal(back.schemaVersion, BASE_SCHEMA_VERSION)
  assert.deepEqual(back.tracks, legacy.tracks, 'saving must not drop or add a field')
  assert.equal(Object.hasOwn(back, 'musicGrid'), false)
  assert.equal(open074(back), null, '0.7.4 keeps opening what this build saved')
})

await test('only tempo-preserving clip pitch crosses the 0.7.6 limit of v2', async () => {
  const project = withClip(await createProject(workspaceRoot,{name:'保速移调'}), {
    fx:[{type:'pitch',pitchSemitones:2,preserveTempo:true}]
  })
  await saveProject(workspaceRoot,project)
  const raw = await readRaw(project.id)
  assert.equal(raw.schemaVersion,3)
  assert.equal(raw.tracks[0].items[0].fx[0].preserveTempo,true)
  const opened = await readProject(workspaceRoot,project.id)
  opened.tracks[0].items[0].fx[0].preserveTempo=false
  await saveProject(workspaceRoot,opened)
  assert.equal((await readRaw(project.id)).schemaVersion,1)
})

await test('musicGrid is written as v2, and 0.7.4 refuses to open it or save it', async () => {
  const created = await createProject(workspaceRoot, { name: '网格工程', musicGrid: GRID })
  assert.equal(created.schemaVersion, 2, 'a grid chosen at creation is already v2')
  const raw = await readRaw(created.id)
  assert.equal(raw.schemaVersion, 2)
  assert.equal(raw.musicGrid.bpm, 120)
  const open = open074(raw)
  assert.ok(open && open.includes('newer than this plugin understands (1)'), '0.7.4 must refuse to open it, got: ' + open)
  const save = save074(raw)
  assert.ok(save && save.includes('must be 1, got 2'), '0.7.4 must refuse to save it, got: ' + save)
})

await test('a clip envelope is written as v2 and returns whole', async () => {
  const created = await createProject(workspaceRoot, { name: '包络工程' })
  const envelopes = {
    gainDb: [{ timeSec: 0.5, value: -6 }, { timeSec: 2, value: 3 }],
    pan: [{ timeSec: 1, value: 1 }],
  }
  await saveProject(workspaceRoot, withClip(created, { envelopes }), { by: 'user', note: 'add envelopes' })
  const raw = await readRaw(created.id)
  assert.equal(raw.schemaVersion, 2, 'a curve cannot live under a v1 header')
  assert.deepEqual(raw.tracks[0].items[0].envelopes, envelopes)
  assert.ok(open074(raw) !== null, '0.7.4 must refuse this file')

  const reopened = await readProject(workspaceRoot, created.id)
  assert.equal(reopened.schemaVersion, 2)
  assert.deepEqual(reopened.tracks[0].items[0].envelopes, envelopes, 'both channels came back')
})

await test('removing the last 0.7.5 field puts the file back at v1', async () => {
  const created = await createProject(workspaceRoot, { name: '退出包络' })
  await saveProject(workspaceRoot, withClip(created, { envelopes: { gainDb: [{ timeSec: 0, value: -4 }] } }))
  assert.equal((await readRaw(created.id)).schemaVersion, 2)

  const reopened = await readProject(workspaceRoot, created.id)
  assert.equal(reopened.schemaVersion, 2, 'it loaded as v2')
  delete reopened.tracks[0].items[0].envelopes
  await saveProject(workspaceRoot, reopened)
  const back = await readRaw(created.id)
  assert.equal(back.schemaVersion, BASE_SCHEMA_VERSION, 'the header follows the content, not the object it was loaded into')
  assert.equal(Object.hasOwn(back.tracks[0].items[0], 'envelopes'), false)
  assert.equal(open074(back), null, 'the project is usable in 0.7.4 again')
})

await test('a header much newer than this build is refused, never guessed downward', async () => {
  const project = withClip(emptyProject({ id: 'prj_header', name: 'header' }), {
    envelopes: { gainDb: [{ timeSec: 0, value: 1 }] },
  })
  // validateProject reads both versions as shapes it knows; which header a file
  // gets belongs to the writers, and the save stamps what the content needs.
  assert.equal(stampForSave(project).schemaVersion, 2)
  assert.equal(validateProject(stampForSave(project)).schemaVersion, 2)
  assert.throws(() => stampForSave({ ...project, schemaVersion: SCHEMA_VERSION + 1 }), /newer than this plugin understands/)
  assert.throws(() => migrate({ ...project, schemaVersion: SCHEMA_VERSION + 1 }), /newer than this plugin understands/)
  assert.throws(() => validateProject({ ...project, schemaVersion: 0 }), /must be between 1 and 3/)
})

// --- the browser, the draft and the agent tool -------------------------------

await test('the browser serializer and the host agree on the version for every shape', async () => {
  const plain = emptyProject({ id: 'prj_ser', name: 'ser' })
  const grid = withClip(emptyProject({ id: 'prj_ser_grid', name: 'g' }))
  grid.musicGrid = { ...GRID }
  const gain = withClip(emptyProject({ id: 'prj_ser_gain', name: 'a' }), { envelopes: { gainDb: [{ timeSec: 0, value: 1 }] } })
  const pan = withClip(emptyProject({ id: 'prj_ser_pan', name: 'b' }), { envelopes: { pan: [{ timeSec: 0, value: 0.5 }] } })
  const emptyChannels = withClip(emptyProject({ id: 'prj_ser_empty', name: 'c' }), { envelopes: { gainDb: [], pan: [] } })
  const unknownChannel = withClip(emptyProject({ id: 'prj_ser_unknown', name: 'd' }), { envelopes: { volume: [{ timeSec: 0, value: 1 }] } })
  const staleV2 = withClip({ ...emptyProject({ id: 'prj_ser_stale', name: 'e' }), schemaVersion: 2 })
  const pitched = withClip(emptyProject({ id: 'prj_ser_pitch', name: 'pitch' }), { fx: [{type:'pitch', pitchSemitones:2, preserveTempo:true}] })
  const staleV1WithFields = { ...gain, schemaVersion: BASE_SCHEMA_VERSION }
  const cases = [
    ['tempo-preserving pitch', pitched, 3],
    ['grid and tempo-preserving pitch', {...pitched, musicGrid: GRID}, 3],
    ['plain', plain, BASE_SCHEMA_VERSION],
    ['grid', grid, 2],
    ['gain envelope', gain, 2],
    ['pan envelope', pan, 2],
    ['empty channels', emptyChannels, BASE_SCHEMA_VERSION],
    ['unknown channel', unknownChannel, BASE_SCHEMA_VERSION],
    ['v2 header, no 0.7.5 field', staleV2, BASE_SCHEMA_VERSION],
    ['v1 header that carries envelopes', staleV1WithFields, 2],
  ]
  for (const [label, project, expected] of cases) {
    assert.equal(projectSchemaVersion(project), expected, label + ': client rule')
    assert.equal(schemaVersionFor(project), expected, label + ': host rule')
    assert.equal(serializeProject(project).schemaVersion, expected, label + ': what the browser would post')
  }
})

await test('a header from a newer build is carried through, never guessed down to v1', async () => {
  // The file this build must not relabel: a number it has never heard of, and
  // fields behind it that it cannot name. Restamping that from the content would
  // post a v1 the host then writes over the newer file.
  const future = serializeProject(withClip(emptyProject({ id: 'prj_ser_future', name: '未来的草稿' })))
  future.schemaVersion = SCHEMA_VERSION + 1
  future.futureField = { only: 'a newer build knows this' }
  assert.equal(projectSchemaVersion(future), SCHEMA_VERSION + 1, 'the client keeps the number it cannot explain')
  const posted = serializeProject(future)
  assert.equal(posted.schemaVersion, SCHEMA_VERSION + 1, 'so the browser posts v4, not a downgraded v1')
  assert.equal(posted.futureField, undefined, 'it still writes only the fields it knows')
  assert.equal(schemaVersionFor(future), BASE_SCHEMA_VERSION, 'the host derives from content, which is why it must refuse')

  // What must not regress: a version this build does know is still decided by
  // the content, never by the header the object happened to be loaded with.
  const staleV2 = withClip({ ...emptyProject({ id: 'prj_ser_stale2', name: 'f' }), schemaVersion: 2 })
  assert.equal(projectSchemaVersion(staleV2), BASE_SCHEMA_VERSION, 'a v2 header with no 0.7.5 field is still v1')
  const staleV1 = withClip(
    { ...emptyProject({ id: 'prj_ser_stale1', name: 'g' }), schemaVersion: BASE_SCHEMA_VERSION },
    { envelopes: { pan: [{ timeSec: 1, value: 0.5 }] } },
  )
  assert.equal(projectSchemaVersion(staleV1), 2, 'a v1 header that carries a curve is still v2')
  assert.equal(serializeProject(staleV1).schemaVersion, 2)
  assert.equal(schemaVersionFor(staleV1), 2)
})

await test('a draft written by a newer build is refused, not relabelled and overwritten', async () => {
  const created = await createProject(workspaceRoot, { name: '未来的草稿工程' })
  const draftPath = join(projectFolder(created.id), 'project.draft.json')
  const newer = serializeProject(withClip(emptyProject({ id: created.id, name: '未来的草稿工程' })))
  newer.schemaVersion = SCHEMA_VERSION + 1
  newer.futureField = { only: 'a newer build knows this' }
  await writeFile(draftPath, JSON.stringify(newer, null, 2) + '\n', 'utf8')
  const before = await readFile(draftPath, 'utf8')

  // Both shapes the host can be handed: the draft exactly as it was read, and
  // what the editor would post after loading it.
  const read = await readDraft(workspaceRoot, created.id)
  assert.equal(serializeProject(read).schemaVersion, SCHEMA_VERSION + 1, 'the browser posts the v4 it read')
  await assert.rejects(writeDraft(workspaceRoot, created.id, read), /newer than this plugin understands \(3\)/)
  await assert.rejects(writeDraft(workspaceRoot, created.id, serializeProject(read)), /newer than this plugin understands \(3\)/)

  assert.equal(await readFile(draftPath, 'utf8'), before, 'the newer draft is left exactly as it was')
  assert.equal((await readDraftRaw(created.id)).schemaVersion, SCHEMA_VERSION + 1)
  assert.deepEqual((await readDraftRaw(created.id)).futureField, { only: 'a newer build knows this' })
  assert.equal((await readRaw(created.id)).schemaVersion, BASE_SCHEMA_VERSION, 'and the committed project is untouched')
})

await test('a draft carries the header its save would write, so promoting it cannot lose the curves', async () => {
  const created = await createProject(workspaceRoot, { name: '草稿工程' })
  const draft = serializeProject(withClip(created, { envelopes: { gainDb: [{ timeSec: 0, value: -3 }] } }))
  assert.equal(draft.schemaVersion, 2)
  await writeDraft(workspaceRoot, created.id, draft)
  const raw = await readDraftRaw(created.id)
  assert.equal(raw.schemaVersion, 2, 'the draft on disk says v2')
  assert.ok(save074(raw) !== null, '0.7.4 must refuse to promote a draft it cannot hold')
  assert.equal((await readRaw(created.id)).schemaVersion, BASE_SCHEMA_VERSION, 'the committed project is still untouched v1')

  const read = await readDraft(workspaceRoot, created.id)
  await saveProject(workspaceRoot, read, { by: 'user', note: '' })
  assert.equal((await readRaw(created.id)).schemaVersion, 2, 'promoting it writes v2')

  const plainDraft = serializeProject(withClip(emptyProject({ id: created.id, name: '草稿工程' })))
  await writeDraft(workspaceRoot, created.id, plainDraft)
  assert.equal((await readDraftRaw(created.id)).schemaVersion, BASE_SCHEMA_VERSION, 'a draft without 0.7.5 fields stays v1')
})

await test('the agent tool writes the same headers as the store', async () => {
  const created = await callTool({ mode: 'create', name: '工具工程', musicGrid: GRID })
  assert.equal(created.ok, true)
  const projectId = created.projectId
  assert.equal((await readRaw(projectId)).schemaVersion, 2, 'create with a grid writes v2')

  const cleared = await callTool({ mode: 'update', projectId, changes: [{ target: 'project', field: 'musicGrid', value: null }] })
  assert.equal(cleared.ok, true)
  assert.equal((await readRaw(projectId)).schemaVersion, BASE_SCHEMA_VERSION, 'clearing the grid returns to v1')

  await saveProject(workspaceRoot, withClip(await readProject(workspaceRoot, projectId)), { by: 'user', note: '' })

  const curved = await callTool({
    mode: 'update',
    projectId,
    changes: [{ target: 'clip', clipId: 'itm_1', field: 'envelopeGainDb', value: [{ timeSec: 0.5, value: -4 }] }],
  })
  assert.equal(curved.ok, true)
  const raw = await readRaw(projectId)
  assert.equal(raw.schemaVersion, 2, 'an envelope set through the tool writes v2')
  assert.deepEqual(raw.tracks[0].items[0].envelopes, { gainDb: [{ timeSec: 0.5, value: -4 }] })

  const clearedCurve = await callTool({
    mode: 'update',
    projectId,
    changes: [{ target: 'clip', clipId: 'itm_1', field: 'envelopeGainDb', value: [] }],
  })
  assert.equal(clearedCurve.ok, true)
  assert.equal((await readRaw(projectId)).schemaVersion, BASE_SCHEMA_VERSION, 'clearing the last curve returns to v1')
})

await rm(scratch, { recursive: true, force: true })

console.log('')
console.log(passed + ' passed, ' + failed + ' failed')
if (failed > 0) process.exit(1)
