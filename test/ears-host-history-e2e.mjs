// 宿主包装层（Codex / WorkBuddy engineTools）对五类历史复用场景的真实端到端实测。
// 只用免模型任务（checkup、score_coord、history），不下载、不触碰用户工程或外部配置。
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWav } from '../src/audio/wav.js'
import { createProject, saveProject, readProject } from '../src/project/store.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
let passed = 0
let failed = 0
async function step(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`) }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error?.stack ?? error}`) }
}

const prevEnv = {}
for (const key of ['ANYAUDIO_HOME', 'ANYAUDIO_CONFIG', 'ANYAUDIO_STATE', 'ANYAUDIO_EARS_DIR']) prevEnv[key] = process.env[key]
const sandbox = await mkdtemp(join(root, '.anyaudio', 'host-history-e2e-'))
process.env.ANYAUDIO_HOME = join(sandbox, 'home')
process.env.ANYAUDIO_CONFIG = join(sandbox, 'config.json')
process.env.ANYAUDIO_STATE = join(sandbox, 'state.json')
process.env.ANYAUDIO_EARS_DIR = join(sandbox, 'empty-ears-runtime')

const ws = join(sandbox, 'workspace')
await mkdir(ws, { recursive: true })

async function makeMaterial(projectId, name, value) {
  const samples = new Float32Array(48000).map((_, i) => value * Math.sin((2 * Math.PI * 440 * i) / 48000))
  const wav = encodeWav({ sampleRate: 48000, channels: [samples, samples], bitDepth: 16 })
  const dir = join(ws, '.anyaudio', 'projects', projectId, 'materials')
  await mkdir(dir, { recursive: true })
  const rel = `materials/${name}.wav`
  await writeFile(join(dir, `${name}.wav`), wav)
  const indexPath = join(dir, 'index.json')
  const index = JSON.parse(await readFile(indexPath, 'utf8'))
  const id = `mat_${name}`
  index.materials.push({ id, file: rel, durationSec: 1, kind: 'imported' })
  await writeFile(indexPath, JSON.stringify(index, null, 2))
  return { id, absPath: join(dir, `${name}.wav`), rel }
}

function scoreTracks(scale = 0) {
  return [
    { name: '低音', notes: [[0, 1, 36 + scale, 90], [1, 1, 43 + scale, 90]] },
    { name: '和弦', notes: [[0, 1, [60 + scale, 64 + scale, 67 + scale], 70], [1, 1, [65 + scale, 69 + scale, 72 + scale], 70]] },
  ]
}

async function putSnapshot(projectId, tracks) {
  const projDir = join(ws, '.anyaudio', 'projects', projectId)
  await mkdir(join(projDir, 'sources'), { recursive: true })
  await writeFile(join(projDir, 'sources', 'snapshot.score.json'), JSON.stringify({ tracks }, null, 2))
  return `sources/snapshot.score.json`
}

try {
  for (const host of ['codex', 'workbuddy']) {
    const { engineTools } = await import(`../${host}/mcp/engine-tools.mjs`)
    const ears = engineTools().find((tool) => tool.name === 'anyaudio_ears')
    assert.ok(ears)
    const run = (args) => ears.run({ workspaceRoot: ws, ...args })

    const pA = await createProject(ws, { name: `宿主A-${host}` })
    const pB = await createProject(ws, { name: `宿主B-${host}` })

    await step(`${host}: checkup with explicit projectId links an external input to the project without replacing audio input`, async () => {
      const mat = await makeMaterial(pA.id, 'shared-src', 0.2)
      const res = await run({ tasks: ['checkup'], input: mat.absPath, projectId: pA.id })
      assert.equal(res.ok, true)
      assert.equal(res.projectId, pA.id, `explicit projectId must be linked; got ${res.projectId}`)
      assert.ok(!res.checkup?.project, 'external input checkup must measure the input file, not render the whole project mix')

      // 换一个“会话”（重新查询 history）：跨会话仍能查到这条绑定与结果。
      const byProj = await run({ tasks: ['history'], projectId: pA.id, refresh: true })
      assert.deepEqual(byProj.tasks, ['history'])
      assert.equal(byProj.projectId, pA.id)
      assert.ok(byProj.entries.length >= 1, `project history should find the checkup: ${JSON.stringify(byProj.summary)}`)
      const byInput = await run({ tasks: ['history'], input: mat.absPath })
      assert.ok(byInput.entries.some((e) => e.projectIds?.includes(pA.id)), 'history by input must show the project link')
      for (const e of byProj.entries) assert.ok(Array.isArray(e.taskStatus) && e.reuseHint !== undefined)
    })

    await step(`${host}: cross-project shared source via same source sha256 / links is discoverable`, async () => {
      // 工程 B 放同一来源音频的另一个副本（内容相同 → sha256 相同），显式关联 B。
      const pADir = join(ws, '.anyaudio', 'projects', pA.id, 'materials')
      const copied = join(ws, '.anyaudio', 'projects', pB.id, 'materials', 'from-a-copy.wav')
      await mkdir(dirname(copied), { recursive: true })
      await writeFile(copied, await readFile(join(pADir, 'shared-src.wav')))
      const resB = await run({ tasks: ['checkup'], input: copied, projectId: pB.id })
      assert.equal(resB.ok, true)

      const histA = await run({ tasks: ['history'], projectId: pA.id })
      const shared = histA.links.filter((l) => l.projectId === pB.id || l.projectId === pA.id)
      assert.ok(shared.length >= 1, `links must record project-source association: ${JSON.stringify(histA.links)}`)
      const byBCopy = await run({ tasks: ['history'], input: copied })
      assert.ok(byBCopy.entries.some((e) => e.projectIds?.includes(pB.id)), 'copy path must resolve to B history')
    })

    await step(`${host}: score_coord binds to project, survives cross-session reuse, and turns stale when score changes (refresh recalculates)`, async () => {
      const snap = await putSnapshot(pB.id, scoreTracks())
      // 把工程里加一条引用快照的轨，否则 score_coord 工程模式可能没有映射轨
      const projB = await readProject(ws, pB.id)
      const matB = await makeMaterial(pB.id, 'bed-b', 0.1)
      projB.tracks.push({
        id: 'trk_bass', name: '低音', category: 'music', muted: false, solo: false,
        items: [{ id: 'itm_bass', material: matB.id, startSec: 0, inSec: 0, outSec: 2, gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '低音', fx: [] }],
      })
      await saveProject(ws, projB, { by: 'agent', note: 'add track' })
      // 重新写入素材 source.snapshot 以便工程模式映射
      const idxPath = join(ws, '.anyaudio', 'projects', pB.id, 'materials', 'index.json')
      const idx = JSON.parse(await readFile(idxPath, 'utf8'))
      for (const m of idx.materials) {
        m.kind = 'music-stem'
        m.source = { kind: 'generated', snapshot: snap }
      }
      await writeFile(idxPath, JSON.stringify(idx, null, 2))
      await putSnapshot(pB.id, scoreTracks())
      await writeFile(join(ws, '.anyaudio', 'projects', pB.id, 'sources', 'snapshot.score.json'), JSON.stringify({ title: '双轨测试', tracks: scoreTracks() }))

      const first = await run({ tasks: ['score_coord'], project: pB.id, projectId: pB.id })
      assert.equal(first.ok, true)
      assert.equal(first.scoreCoordReused, false)
      assert.equal(first.projectId, pB.id)

      // 跨会话同参复用
      const again = await run({ tasks: ['score_coord'], project: pB.id })
      assert.equal(again.scoreCoordReused, true, 'unchanged score_coord must reuse across sessions')

      // refresh:true 强制重算
      const forced = await run({ tasks: ['score_coord'], project: pB.id, refresh: true })
      assert.equal(forced.scoreCoordReused, false, 'refresh:true must force recalculation')

      // 改动谱面 → history 标记 stale
      const changedTracks = scoreTracks(2)
      changedTracks[1].notes = [[0, 1, [61, 64, 67], 70], [1, 1, [66, 69, 72], 70]]
      await writeFile(join(ws, '.anyaudio', 'projects', pB.id, 'sources', 'snapshot.score.json'), JSON.stringify({ title: '双轨测试改谱', tracks: changedTracks }))
      // 也更新工程保存时间使快照指纹变化
      const pb2 = await readProject(ws, pB.id)
      await saveProject(ws, pb2, { by: 'agent', note: 'change score' })

      const hist = await run({ tasks: ['history'], projectId: pB.id })
      const scEntry = hist.entries.find((e) => e.tasks?.includes('score_coord'))
      assert.ok(scEntry, 'history must list score_coord entry')
      const scStatus = scEntry.taskStatus.find((t) => t.task === 'score_coord')
      console.log(`     [info] ${host} score_coord after score change: status=${scStatus.status}, usable=${scStatus.usable}`)
      assert.equal(scStatus.status, 'stale', `expected stale after score change, got ${scStatus.status}`)
      assert.equal(scStatus.usable, false)

      // 重跑受影响项后新结果恢复有效
      const rerun = await run({ tasks: ['score_coord'], project: pB.id, projectId: pB.id })
      assert.equal(rerun.ok, true)
      const hist2 = await run({ tasks: ['history'], projectId: pB.id })
      const latestSc = hist2.entries.find((e) => e.tasks?.includes('score_coord'))
      assert.equal(latestSc.taskStatus.find((t) => t.task === 'score_coord').status, 'valid')
    })

    await step(`${host}: legacy flat job folders are reported as legacy without migration or modification`, async () => {
      const legacyDir = join(ws, '.anyaudio', 'ears', 'legacy-song-job')
      await mkdir(join(legacyDir, 'stems'), { recursive: true })
      const vocalBuf = encodeWav({ sampleRate: 48000, channels: [new Float32Array(4800).fill(0.1)], bitDepth: 16 })
      await writeFile(join(legacyDir, 'stems', 'vocal.wav'), vocalBuf)
      await writeFile(join(legacyDir, 'score.json'), JSON.stringify({ notes: [{ start: 0, dur: 0.5, midi: 60, lyric: '测' }] }))
      await writeFile(join(legacyDir, 'report.json'), JSON.stringify({ words: 1 }))
      const before = await readFile(join(legacyDir, 'score.json'), 'utf8')

      // 1) 按旧任务目录本身查询：命中 legacy，outDir 可定位，且不移动不改写。
      const histByDir = await run({ tasks: ['history'], input: legacyDir })
      const legacyByDir = histByDir.entries.find((e) => e.legacy && e.outDir.includes('legacy-song-job'))
      assert.ok(legacyByDir, `legacy flat folder must be listed by its dir: ${JSON.stringify(histByDir.summary)}`)
      assert.equal(legacyByDir.legacy, true)

      // earsJob 是返回字段；按返回的 outDir（含 .anyaudio/ears/ 前缀）作为 input 传回查询必须命中：
      const byOutDirInput = await run({ tasks: ['history'], input: legacyByDir.outDir })
      assert.ok(byOutDirInput.entries.some((e) => e.outDir === legacyByDir.outDir), 'passing returned outDir as input must locate its job in history')
      assert.ok(Array.isArray(legacyByDir.taskStatus) && legacyByDir.taskStatus.length >= 1)
      assert.equal(await readFile(join(legacyDir, 'score.json'), 'utf8'), before, 'legacy job files must stay untouched')
      assert.ok(!existsSync(join(ws, '.anyaudio', 'ears', 'sources', 'legacy-song-job')), 'must not auto-migrate legacy folders')

      // 2) 带分离清单（记录源音频路径）的旧任务，可按源音频 input 查到。
      const sourceAudio = join(ws, 'old-song-source.wav')
      await writeFile(sourceAudio, encodeWav({ sampleRate: 48000, channels: [new Float32Array(4800).fill(0.2)], bitDepth: 16 }))
      await writeFile(join(legacyDir, 'separation.json'), JSON.stringify({
        input: { path: sourceAudio, name: 'old-song-source.wav', sha256: 'old-sha' },
        separation: { passes: 1 },
      }))
      const histByInput = await run({ tasks: ['history'], input: sourceAudio })
      const legacyByInput = histByInput.entries.find((e) => e.legacy && e.outDir.includes('legacy-song-job'))
      assert.ok(legacyByInput, 'legacy job with separation manifest must be found by original source input')
      const sepStatus = legacyByInput.taskStatus.find((t) => t.task === 'separate')
      assert.ok(sepStatus, 'legacy separate task must have a status entry')
      assert.equal(await readFile(join(legacyDir, 'score.json'), 'utf8'), before, 'legacy job files must stay untouched after query')
    })
  }
} finally {
  for (const [key, value] of Object.entries(prevEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(sandbox, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
