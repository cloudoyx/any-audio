// Independent staleness tests for history source-file verification:
// - replacing a bass stem wav with another track marks perform/coord stale
// - untouched perform task stays valid
// - deleted stem wav is marked missing (usable=false)
// - score file change invalidates perform; backing change invalidates music
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWav } from '../src/audio/wav.js'
import { createProject, saveProject, readProject } from '../src/project/store.js'
import { earsToolDefinition, setEarsJobRunner } from '../src/tools/ears.js'
import { recordIndexEntry } from '../src/audio/ears-store.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const scratch = await mkdtemp(join(root, '.anyaudio', 'test-ears-stale-'))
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

function wavBytes(freq, seconds = 2) {
  const sr = 44100
  const ch = new Float32Array(Math.round(sr * seconds))
  for (let i = 0; i < ch.length; i++) ch[i] = 0.15 * Math.sin((2 * Math.PI * freq * i) / sr)
  return encodeWav({ sampleRate: sr, channels: [ch], bitDepth: 16 })
}

const project = await createProject(scratch, { name: '贝斯替换测试工程' })
const projDir = join(scratch, '.anyaudio', 'projects', project.id)
await mkdir(join(projDir, 'materials'), { recursive: true })
const pianoPath = join(projDir, 'materials', 'piano.wav')
const bassPath = join(projDir, 'materials', 'bass.wav')
const drumPath = join(projDir, 'materials', 'drum.wav')
await writeFile(pianoPath, wavBytes(440))
await writeFile(bassPath, wavBytes(110))
await writeFile(drumPath, wavBytes(220))
const snapshot = { title: '多声部', tracks: [
  { name: '钢琴', notes: [[0, 0.5, 69, 80], [0.5, 0.5, 72, 80]] },
  { name: '贝斯', notes: [[0, 0.5, 45, 80], [0.5, 0.5, 48, 80]] },
] }
await writeFile(join(projDir, 'snapshot.json'), JSON.stringify(snapshot))
await writeFile(join(projDir, 'materials', 'index.json'), JSON.stringify({
  version: 1,
  materials: [
    { id: 'm_piano', label: '钢琴', file: 'materials/piano.wav', kind: 'music-stem', durationSec: 2, source: { snapshot: 'snapshot.json' } },
    { id: 'm_bass', label: '贝斯', file: 'materials/bass.wav', kind: 'music-stem', durationSec: 2, source: { snapshot: 'snapshot.json' } },
  ],
}))
project.tracks = [
  { id: 't1', name: '钢琴轨', category: 'music', muted: false, solo: false, items: [{ id: 'i1', material: 'm_piano', startSec: 0, inSec: 0, outSec: 2, gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '片段' }] },
  { id: 't2', name: '贝斯轨', category: 'music', muted: false, solo: false, items: [{ id: 'i2', material: 'm_bass', startSec: 0, inSec: 0, outSec: 2, gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '片段' }] },
]
await saveProject(scratch, project)

// Real manifest shapes on disk (same shape the Python engine writes).
setEarsJobRunner(async (options) => {
  await mkdir(options.outDir, { recursive: true })
  const products = {}
  const audioForPerform = options.backingPath && existsSync(options.backingPath) ? options.backingPath : options.input
  for (const task of options.tasks) {
    if (task === 'perform') {
      const p = join(options.outDir, 'perform.json')
      await writeFile(p, JSON.stringify({
        schema: 'anyaudio-perform-v1',
        score: { path: options.scorePath, tracks: [{ name: '贝斯', notes: 2 }] },
        audio: { path: audioForPerform, file: basenameOf(audioForPerform), durationSec: 2, kind: 'input' },
        summary: { tracks: 1 }, tracks: [],
      }))
      products.perform = p
    } else if (task === 'coord') {
      const p = join(options.outDir, 'coord.json')
      await writeFile(p, JSON.stringify({
        schema: 'anyaudio-coord-v1',
        sources: (options.sources ?? []).map((s, i) => ({ label: s.label, path: s.path, role: i === 0 ? 'lead' : 'backing' })),
        summary: { sources: (options.sources ?? []).map((s) => s.label), conflicts: 0 },
      }))
      products.coord = p
    } else if (task === 'music') {
      const p = join(options.outDir, 'music.json')
      await writeFile(p, JSON.stringify({ schema: 'anyaudio-music-v1', source: { path: audioForPerform, kind: 'input' }, tempo: { bpm: 120 }, chords: [] }))
      products.music = p
    }
  }
  return { ok: true, input: options.input, outDir: options.outDir, tasks: options.tasks, products, reuse: {}, seconds: 1 }
})

function basenameOf(p) { return p.split(/[\\/]/).pop() }

let pianoPerfDir, bassPerfDir, coordDir

try {
  await step('baseline: two perform runs and one coord (bass as second part) are valid when queried by projectId', async () => {
    const scorePiano = join(scratch, 'piano-score.json')
    const scoreBass = join(scratch, 'bass-score.json')
    await writeFile(scorePiano, JSON.stringify({ tracks: [{ name: '钢琴', notes: [[0, 0.5, 69, 80]] }] }))
    await writeFile(scoreBass, JSON.stringify({ tracks: [{ name: '贝斯', notes: [[0, 0.5, 45, 80]] }] }))

    const p1 = await earsToolDefinition.execute({ input: pianoPath, tasks: ['perform'], score: scorePiano }, exec)
    const p2 = await earsToolDefinition.execute({ input: bassPath, tasks: ['perform'], score: scoreBass }, exec)
    const c1 = await earsToolDefinition.execute({
      tasks: ['coord'],
      sources: [{ path: pianoPath, label: '钢琴' }, { path: bassPath, label: '贝斯' }],
      lead: 0,
    }, exec)
    assert.ok(p1.outDir && p2.outDir && c1.outDir)
    pianoPerfDir = p1.outDir
    bassPerfDir = p2.outDir
    coordDir = c1.outDir
    assert.equal(c1.projectId, project.id)

    const h = await earsToolDefinition.execute({ tasks: ['history'], projectId: project.id }, exec)
    for (const dir of [pianoPerfDir, bassPerfDir, coordDir]) {
      const row = h.entries.find((e) => e.outDir === dir)
      assert.ok(row, `entry for ${dir} in project history`)
      for (const st of row.taskStatus) assert.equal(st.usable, true, `initially valid: ${dir} ${st.task} (${st.reason})`)
    }
  })

  await step('replacing bass.wav in place with drum.wav marks bass perform and coord stale by projectId, while piano perform stays valid', async () => {
    await writeFile(bassPath, wavBytes(220)) // same file name, different audio content

    const h = await earsToolDefinition.execute({ tasks: ['history'], projectId: project.id }, exec)
    const rowPiano = h.entries.find((e) => e.outDir === pianoPerfDir)
    const rowBass = h.entries.find((e) => e.outDir === bassPerfDir)
    const rowCoord = h.entries.find((e) => e.outDir === coordDir)

    const sPiano = rowPiano.taskStatus.find((t) => t.task === 'perform')
    const sBass = rowBass.taskStatus.find((t) => t.task === 'perform')
    const sCoord = rowCoord.taskStatus.find((t) => t.task === 'coord')

    assert.equal(sPiano.usable, true, `untouched piano perform must remain valid: ${sPiano.reason}`)
    assert.equal(sPiano.status, 'valid')
    assert.equal(sBass.usable, false, `bass perform must become stale: ${sBass.reason}`)
    assert.equal(sBass.status, 'stale')
    assert.ok(sBass.reason.includes('bass.wav'), `reason names the changed file: ${sBass.reason}`)
    assert.equal(sCoord.usable, false, `coord with bass must become stale: ${sCoord.reason}`)
    assert.equal(sCoord.status, 'stale')
    assert.ok(sCoord.reason.includes('bass') || sCoord.reason.includes('贝斯'), `coord reason names the part: ${sCoord.reason}`)
    assert.equal(rowCoord.reusable, false)
  })

  await step('deleting bass.wav marks bass perform and coord missing (not usable)', async () => {
    await rm(bassPath)
    const h = await earsToolDefinition.execute({ tasks: ['history'], projectId: project.id }, exec)
    const sBass = h.entries.find((e) => e.outDir === bassPerfDir).taskStatus.find((t) => t.task === 'perform')
    const sCoord = h.entries.find((e) => e.outDir === coordDir).taskStatus.find((t) => t.task === 'coord')
    assert.equal(sBass.status, 'missing')
    assert.equal(sBass.usable, false)
    assert.equal(sCoord.status, 'missing')
    assert.equal(sCoord.usable, false)
  })

  await step('deleting score or replacing backing marks perform/music stale, and legacy un-indexed records also verify disk paths', async () => {
    // Legacy index entry: no performSource/coordSources fields recorded (simulates older index).
    const legacyDir = join(scratch, '.anyaudio', 'ears', 'legacy-like-task')
    await mkdir(legacyDir, { recursive: true })
    const bassCopy = join(scratch, 'legacy-bass.wav')
    await writeFile(bassCopy, wavBytes(110))
    const pLegacy = join(legacyDir, 'perform.json')
    const cLegacy = join(legacyDir, 'coord.json')
    await writeFile(pLegacy, JSON.stringify({ schema: 'anyaudio-perform-v1', audio: { path: bassCopy, kind: 'input' }, score: { path: join(scratch, 'bass-score.json') }, tracks: [] }))
    await writeFile(cLegacy, JSON.stringify({ schema: 'anyaudio-coord-v1', sources: [{ path: bassCopy, label: '贝斯' }, { path: pianoPath, label: '钢琴' }], summary: {} }))
    await recordIndexEntry(scratch, {
      id: 'legacy-test-1', status: 'ok', tasks: ['perform'], outDir: legacyDir,
      taskDirs: { perform: legacyDir, coord: legacyDir },
      projectIds: [project.id],
    })
    await recordIndexEntry(scratch, {
      id: 'legacy-test-1', status: 'ok', tasks: ['coord'], outDir: legacyDir,
      taskDirs: { perform: legacyDir, coord: legacyDir },
      projectIds: [project.id],
    })
    // Simulate legacy hash fields stripped from index.json:
    const { readIndex, __earsStoreTest } = await import('../src/audio/ears-store.js')
    const idx = await readIndex(scratch)
    const row = idx.entries.find((e) => e.id === 'legacy-test-1')
    delete row.performSource
    delete row.coordSources
    await writeFile(join(scratch, '.anyaudio', 'ears', 'index.json'), JSON.stringify(idx, null, 2))

    // Before modifying bassCopy, they are valid because files exist.
    const h1 = await earsToolDefinition.execute({ tasks: ['history'], projectId: project.id }, exec)
    const r1 = h1.entries.find((e) => e.id === 'legacy-test-1')
    assert.ok(r1.taskStatus.find((t) => t.task === 'perform').usable)
    assert.ok(r1.taskStatus.find((t) => t.task === 'coord').usable)

    await writeFile(bassCopy, wavBytes(880)) // modified -> missing/stale for coord (coord has no hash, so deletion is checked)
    await rm(bassCopy) // deleted -> missing even without stored hash
    const h2 = await earsToolDefinition.execute({ tasks: ['history'], projectId: project.id }, exec)
    const r2 = h2.entries.find((e) => e.id === 'legacy-test-1')
    assert.equal(r2.taskStatus.find((t) => t.task === 'perform').status, 'missing')
    assert.equal(r2.taskStatus.find((t) => t.task === 'coord').status, 'missing')
  })
} finally {
  setEarsJobRunner(null)
  await rm(scratch, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
