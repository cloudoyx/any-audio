// Independent regression tests for 0.7.3 acceptance feedback:
// - project checkup real fingerprint reuse & non-overwriting stale results
// - history marks changed gainDb checkup stale
// - pure gain change never stales score_coord
// - external input + projectId lives in sources/ and is shared across projects
// - coord with two sources from one project attributes to that project
// - perform folder name prefers score track/voice name or material name
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWav } from '../src/audio/wav.js'
import { createProject, saveProject, readProject } from '../src/project/store.js'
import { earsToolDefinition, setEarsJobRunner } from '../src/tools/ears.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const scratch = await mkdtemp(join(root, '.anyaudio', 'test-ears-reg-'))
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

function wavBytes(freq = 440, seconds = 1) {
  const rate = 44100
  const n = Math.round(rate * seconds)
  const ch = new Float32Array(n)
  for (let i = 0; i < n; i++) ch[i] = 0.15 * Math.sin((2 * Math.PI * freq * i) / rate)
  return encodeWav({ sampleRate: rate, channels: [ch], bitDepth: 16 })
}

async function makeProjectWithPiano(name) {
  const p = await createProject(scratch, { name })
  const projDir = join(scratch, '.anyaudio', 'projects', p.id)
  await mkdir(join(projDir, 'materials'), { recursive: true })
  await writeFile(join(projDir, 'materials', 'piano.wav'), wavBytes(440))
  await writeFile(join(projDir, 'materials', 'guitar.wav'), wavBytes(660))
  const snapshot = { title: '钢琴与吉他', tracks: [{ name: '钢琴声部', notes: [[0, 0.5, 60, 80], [0.5, 0.5, 64, 80]] }] }
  await writeFile(join(projDir, 'snapshot.json'), JSON.stringify(snapshot))
  const index = {
    version: 1,
    materials: [
      { id: 'mat_piano', label: '钢琴原声', file: 'materials/piano.wav', kind: 'music-stem', durationSec: 1, source: { snapshot: 'snapshot.json' } },
      { id: 'mat_guitar', label: '吉他伴奏', file: 'materials/guitar.wav', kind: 'music-stem', durationSec: 1, source: { snapshot: 'snapshot.json' } },
    ],
  }
  await writeFile(join(projDir, 'materials', 'index.json'), JSON.stringify(index))
  p.tracks = [
    { id: 'trk_piano', name: '钢琴轨', category: 'music', muted: false, solo: false, items: [{ id: 'it_piano', material: 'mat_piano', startSec: 0, inSec: 0, outSec: 1, gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '钢琴片段' }] },
    { id: 'trk_guitar', name: '吉他轨', category: 'music', muted: false, solo: false, items: [{ id: 'it_guitar', material: 'mat_guitar', startSec: 0, inSec: 0, outSec: 1, gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '吉他片段' }] },
  ]
  await saveProject(scratch, p)
  return p
}

try {
  await step('project checkup: identical second run reuses, gainDb change marks old stale and writes a new folder without overwriting', async () => {
    const p = await makeProjectWithPiano('面包出炉')
    const first = await earsToolDefinition.execute({ tasks: ['checkup'], project: p.id }, exec)
    assert.equal(first.ok, true)
    assert.match(first.outDir.replace(/\\/g, '/'), /\.anyaudio\/ears\/projects\/面包出炉-[0-9a-f]+\/checkup\/全混-v2-/)
    const firstReportBefore = await readFile(join(scratch, first.outDir, 'checkup.json'), 'utf8')

    const second = await earsToolDefinition.execute({ tasks: ['checkup'], project: p.id }, exec)
    assert.equal(second.checkup.reused, true, 'identical second checkup is reused')
    assert.equal(second.outDir, first.outDir)

    const refreshed = await earsToolDefinition.execute({ tasks: ['checkup'], project: p.id, refresh: true }, exec)
    assert.notEqual(refreshed.outDir, first.outDir, 'refresh:true must not overwrite the old checkup folder')
    assert.equal(refreshed.checkup.reused, false)
    assert.equal(await readFile(join(scratch, first.outDir, 'checkup.json'), 'utf8'), firstReportBefore, 'refresh preserved first report')

    // Change only clip gainDb and save (stamps modifiedAt + history).
    const edited = await readProject(scratch, p.id)
    edited.tracks[0].items[0].gainDb = -6
    await saveProject(scratch, edited, { by: 'user', note: '测试增益' })

    const hBeforeRecheck = await earsToolDefinition.execute({ tasks: ['history'], project: p.id }, exec)
    const oldCheck = hBeforeRecheck.entries.find((e) => e.outDir === first.outDir)
    const oldStatus = oldCheck.taskStatus.find((t) => t.task === 'checkup')
    assert.equal(oldStatus.usable, false, `old checkup must be stale after gainDb edit: ${JSON.stringify(oldStatus)}`)
    assert.equal(oldStatus.status, 'stale')

    const third = await earsToolDefinition.execute({ tasks: ['checkup'], project: p.id }, exec)
    assert.equal(third.checkup.reused, false, 'changed gainDb forces a fresh checkup')
    assert.notEqual(third.outDir, first.outDir, 'stale checkup folder is never overwritten')
    assert.equal(await readFile(join(scratch, first.outDir, 'checkup.json'), 'utf8'), firstReportBefore, 'old report bytes unchanged')
  })

  await step('score_coord: pure clip gainDb change does NOT make it stale, note change DOES', async () => {
    const p = await makeProjectWithPiano('音量与谱面')
    const r1 = await earsToolDefinition.execute({ tasks: ['score_coord'], project: p.id }, exec)
    assert.equal(r1.scoreCoordReused, false)

    const edited = await readProject(scratch, p.id)
    edited.tracks[0].items[0].gainDb = -10
    edited.masterFaderDb = -3
    await saveProject(scratch, edited, { by: 'user', note: '只改音量' })

    const r2 = await earsToolDefinition.execute({ tasks: ['score_coord'], project: p.id }, exec)
    assert.equal(r2.scoreCoordReused, true, 'gain-only change must reuse score_coord')
    const h = await earsToolDefinition.execute({ tasks: ['history'], project: p.id }, exec)
    const scEntry = h.entries.find((e) => e.tasks.includes('score_coord'))
    const scStatus = scEntry.taskStatus.find((t) => t.task === 'score_coord')
    assert.equal(scStatus.usable, true, `score_coord must stay valid after gain change: ${scStatus.reason}`)

    // Note change -> stale.
    const snapPath = join(scratch, '.anyaudio', 'projects', p.id, 'snapshot.json')
    await writeFile(snapPath, JSON.stringify({ title: '钢琴与吉他', tracks: [{ name: '钢琴声部', notes: [[0, 0.5, 61, 80], [0.5, 0.5, 64, 80]] }] }))
    const r3 = await earsToolDefinition.execute({ tasks: ['score_coord'], project: p.id }, exec)
    assert.equal(r3.scoreCoordReused, false, 'changed pitch invalidates score_coord')
  })

  await step('external input + projectId analyses live in sources/, bind two projects, and reuse across both', async () => {
    const pA = await createProject(scratch, { name: '工程甲绑定' })
    const pB = await createProject(scratch, { name: '工程乙绑定' })
    const external = join(scratch, 'external-original.wav')
    await writeFile(external, wavBytes(330, 2))

    setEarsJobRunner(async (options) => {
      await mkdir(join(options.outDir, 'stems'), { recursive: true })
      await writeFile(join(options.outDir, 'stems', 'vocal.wav'), wavBytes(330, 2))
      await writeFile(join(options.outDir, 'stems', 'backing.wav'), wavBytes(220, 2))
      return {
        ok: true, input: options.input, outDir: options.outDir, tasks: options.tasks,
        products: { stems: { vocal: join(options.outDir, 'stems', 'vocal.wav'), backing: join(options.outDir, 'stems', 'backing.wav') } },
        reuse: { separation: 'fresh' }, seconds: 1,
      }
    })

    const rA = await earsToolDefinition.execute({ input: external, tasks: ['separate'], projectId: pA.id }, exec)
    assert.match(rA.outDir.replace(/\\/g, '/'), /\.anyaudio\/ears\/sources\/external-original-[0-9a-f]{8}\/separate\//, `external+projectId lives in sources: ${rA.outDir}`)
    assert.equal(rA.projectId, pA.id)

    // Second project binds to the same original: reuse without re-running.
    setEarsJobRunner(async () => { throw new Error('must reuse separation for same original bound to project B') })
    const rB = await earsToolDefinition.execute({ input: external, tasks: ['separate'], projectId: pB.id }, exec)
    assert.equal(rB.projectId, pB.id)
    assert.equal(rB.reuse?.separation, 'reused-separation')
    assert.equal(rB.outDir, rA.outDir, 'shared song analysis stays in the same sources folder')

    const hA = await earsToolDefinition.execute({ tasks: ['history'], projectId: pA.id }, exec)
    const hB = await earsToolDefinition.execute({ tasks: ['history'], projectId: pB.id }, exec)
    assert.ok(hA.entries.some((e) => e.outDir === rA.outDir))
    assert.ok(hB.entries.some((e) => e.outDir === rA.outDir), 'history for project B finds the shared analysis too')
  })

  await step('coord with two sources from the same project attributes to projects/ and appears in project history; cross-project does not guess', async () => {
    const p = await makeProjectWithPiano('同工程协调')
    const pianoPath = join(scratch, '.anyaudio', 'projects', p.id, 'materials', 'piano.wav')
    const guitarPath = join(scratch, '.anyaudio', 'projects', p.id, 'materials', 'guitar.wav')
    setEarsJobRunner(async (options) => {
      await mkdir(options.outDir, { recursive: true })
      await writeFile(join(options.outDir, 'coord.json'), JSON.stringify({
        schema: 'anyaudio-coord-v1', summary: { issues: 0, overallOffsetMs: 0 }, issues: [],
      }))
      return {
        ok: true, input: options.input, outDir: options.outDir, tasks: options.tasks,
        products: { coord: join(options.outDir, 'coord.json') }, reuse: {}, seconds: 1,
      }
    })
    const c1 = await earsToolDefinition.execute({
      tasks: ['coord'],
      sources: [{ path: pianoPath, label: '钢琴原声' }, { path: guitarPath, label: '吉他伴奏' }],
    }, exec)
    assert.equal(c1.projectId, p.id)
    const byId = await earsToolDefinition.execute({
      tasks:['coord'],projectId:p.id,sources:[{materialId:'mat_piano'},{materialId:'mat_guitar'}],
    },exec)
    assert.equal(byId.projectId,p.id)
    assert.ok(byId.coord)
    await assert.rejects(earsToolDefinition.execute({
      tasks:['coord'],projectId:p.id,sources:[{materialId:'missing'},{materialId:'mat_guitar'}],
    },exec),/找不到素材/)
    assert.match(c1.outDir.replace(/\\/g, '/'), /\.anyaudio\/ears\/projects\/同工程协调-[0-9a-f]+\/coord\//, `same-project sources coord belongs to project: ${c1.outDir}`)
    const h = await earsToolDefinition.execute({ tasks: ['history'], projectId: p.id }, exec)
    assert.ok(h.entries.some((e) => e.outDir === c1.outDir), 'coord found in project history')

    // Cross-project sources: never guess one project.
    const pOther = await makeProjectWithPiano('另一工程')
    const otherPiano = join(scratch, '.anyaudio', 'projects', pOther.id, 'materials', 'piano.wav')
    const cross = await earsToolDefinition.execute({
      tasks: ['coord'],
      sources: [{ path: pianoPath, label: '钢琴原声' }, { path: otherPiano, label: '他工程钢琴' }],
    }, exec)
    assert.equal(cross.projectId, null, 'cross-project sources must not guess a single project')
  })

  await step('perform default folder uses score voice name (not project name), and music/perform/coord link project on reuse', async () => {
    const p = await makeProjectWithPiano('吉他弹唱工程')
    const audioPath = join(scratch, '.anyaudio', 'projects', p.id, 'materials', 'piano.wav')
    const scorePath = join(scratch, 'part-score.json')
    await writeFile(scorePath, JSON.stringify({ tracks: [{ name: '钢琴独奏声部', notes: [[0, 0.5, 60, 80]] }] }))
    setEarsJobRunner(async (options) => {
      await mkdir(options.outDir, { recursive: true })
      await writeFile(join(options.outDir, 'perform.json'), JSON.stringify({ schema: 'anyaudio-perform-v1', tracks: [], summary: {} }))
      return {
        ok: true, input: options.input, outDir: options.outDir, tasks: options.tasks,
        products: { perform: join(options.outDir, 'perform.json') }, reuse: {}, seconds: 1,
      }
    })
    const perf = await earsToolDefinition.execute({ input: audioPath, tasks: ['perform'], score: scorePath }, exec)
    assert.ok(perf.outDir.replace(/\\/g, '/').includes('钢琴独奏声部'), `perform dir should carry voice name: ${perf.outDir}`)
    assert.equal(perf.projectId, p.id, 'perform on project material auto-links project')
    const h = await earsToolDefinition.execute({ tasks: ['history'], projectId: p.id }, exec)
    assert.ok(h.entries.some((e) => e.outDir === perf.outDir))
  })
} finally {
  setEarsJobRunner(null)
  await rm(scratch, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
