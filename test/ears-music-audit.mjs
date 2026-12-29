// Engineering checks for the music → ears handoff. No model downloads and no
// user state: every project and config lives under a temporary folder.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProject } from '../src/project/store.js'
import { musicToolDefinition } from '../src/tools/music.js'
import { earsToolDefinition } from '../src/tools/ears.js'

let passed = 0
let failed = 0
async function step(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`) } catch (error) { failed++; console.log(`FAIL ${name}\n     ${error?.stack ?? error}`) }
}

async function withWorkspace(prefix, run) {
  const workspace = await mkdtemp(join(tmpdir(), prefix))
  const saved = {
    config: process.env.ANYAUDIO_CONFIG,
    state: process.env.ANYAUDIO_STATE,
    dir: process.env.ANYAUDIO_EARS_DIR,
    python: process.env.ANYAUDIO_EARS_PYTHON,
  }
  process.env.ANYAUDIO_CONFIG = join(workspace, 'config.json')
  process.env.ANYAUDIO_STATE = join(workspace, 'state.json')
  try { await run(workspace) } finally {
    for (const [key, env] of [['config', 'ANYAUDIO_CONFIG'], ['state', 'ANYAUDIO_STATE'], ['dir', 'ANYAUDIO_EARS_DIR'], ['python', 'ANYAUDIO_EARS_PYTHON']]) {
      if (saved[key] === undefined) delete process.env[env]; else process.env[env] = saved[key]
    }
    await rm(workspace, { recursive: true, force: true })
  }
}

function fakeEarsRoot(workspace) {
  const root = join(workspace, 'ears')
  return root
}

async function prepareRoot(root) {
  await mkdir(join(root, 'runtime'), { recursive: true })
  await mkdir(join(root, 'models', 'music'), { recursive: true })
  await writeFile(join(root, 'deps.ok'), 'ok')
  await writeFile(join(root, 'runtime', process.platform === 'win32' ? 'python.exe' : 'python'), '# test placeholder\n')
}

const score = {
  title: 'probe',
  tracks: [
    { name: '旋律', source: 'generaluser', instrument: 'piano', notes: [[0, 0.5, 'C4', 90], [0.55, 0.5, 'E4', 90], [1.1, 0.5, 'G4', 90]] },
    { name: '伴奏', source: 'generaluser', instrument: 'strings', notes: [[0, 1.6, 'C3', 80]] },
  ],
}

await step('music returns a compiled score, stem mapping and callable ear arguments', async () => {
  await withWorkspace('anyaudio-music-audit-', async (workspace) => {
    const project = await createProject(workspace, { name: 'music audit' })
    const rendered = await musicToolDefinition.execute({ projectId: project.id, score, durationSec: 2, tailSec: 0, stems: true }, { agent: { workspaceRoot: workspace } })
    assert.equal(rendered.ok, true)
    assert.equal(rendered.earScore.kind, 'anyaudio-score-file-v1')
    assert.equal(rendered.earScore.tracks.length, 2)
    assert.equal(rendered.stemFiles.length, 2)
    assert.equal(rendered.earFiles.length, 2)
    for (const item of rendered.earFiles) {
      assert.ok(item.audio && existsSync(item.audio), `audio exists for ${item.materialId}`)
      assert.ok(item.trackId && item.clipId, 'track and clip ids survive')
      assert.ok(item.scoreTrack?.name, 'stem maps to its own score track')
      assert.ok(existsSync(item.audio), 'audio path is absolute and readable')
    }
    const onDisk = JSON.parse(await readFile(rendered.earScore.path, 'utf8'))
    assert.equal(onDisk.tracks.length, 2)
    assert.ok(onDisk.tracks.every((track) => track.notes.every((row) => row.length === 4)), 'packed rows the perform reader accepts')
    assert.equal(rendered.earCalls.perform.length, 2)
    assert.deepEqual(rendered.earCalls.perform.map((call) => call.args.scoreTracks), [['旋律'], ['伴奏']])
    assert.equal(rendered.earCalls.coord.length, 1)
    assert.equal(rendered.earCalls.coord[0].args.sources.length, 2)
    const text = musicToolDefinition.output.render({}, rendered).map((block) => block.text).join('\n')
    assert.match(text, /Ear audit score:/)
    assert.match(text, /Choose checks for the task/)
    assert.match(text, /suggestions only/)
    assert.doesNotMatch(text, /then render the project for the finished file/i)
  })
})

await step('non-stem music checks the mix against the whole score and offers no coord', async () => {
  await withWorkspace('anyaudio-music-audit-', async (workspace) => {
    const project = await createProject(workspace, { name: 'music mix audit' })
    const rendered = await musicToolDefinition.execute({ projectId: project.id, score, durationSec: 2, tailSec: 0 }, { agent: { workspaceRoot: workspace } })
    assert.equal(rendered.ok, true)
    assert.equal(rendered.earCalls.perform.length, 1)
    assert.equal(rendered.earCalls.perform[0].args.scoreTracks, undefined)
    assert.deepEqual(rendered.earFiles[0].kind, 'mix')
    assert.equal(rendered.earCalls.coord.length, 0)
  })
})

if (!process.env.EARS_TEST_PYTHON) {
  console.log('skip the running worker checks: set EARS_TEST_PYTHON to an existing ears Python')
} else {
  await step('the returned perform and coord arguments run on the real worker', async () => {
    await withWorkspace('anyaudio-music-audit-', async (workspace) => {
      const project = await createProject(workspace, { name: 'music ears run' })
      const rendered = await musicToolDefinition.execute({ projectId: project.id, score, durationSec: 2, tailSec: 0, stems: true }, { agent: { workspaceRoot: workspace } })
      const root = fakeEarsRoot(workspace)
      await prepareRoot(root)
      process.env.ANYAUDIO_EARS_DIR = root
      process.env.ANYAUDIO_EARS_PYTHON = process.env.EARS_TEST_PYTHON
      for (const call of rendered.earCalls.perform) {
        const got = await earsToolDefinition.execute(call.args, { agent: { workspaceRoot: workspace } })
        assert.equal(got.ok, true)
        assert.equal(got.perform.score, 'probe')
        assert.deepEqual(got.perform.tracks, call.args.scoreTracks)
        assert.ok(got.perform.attacks >= 1)
      }
      const coord = await earsToolDefinition.execute(rendered.earCalls.coord[0].args, { agent: { workspaceRoot: workspace } })
      assert.equal(coord.ok, true)
      assert.equal(coord.coord.sources.length, 2)
    })
  })

  await step('missing beat model is reported while an accompanying perform still completes', async () => {
    await withWorkspace('anyaudio-music-partial-', async (workspace) => {
      const project = await createProject(workspace, { name: 'missing beat model' })
      const single = { title: 'probe', tracks: [{ name: 'melody', source: 'generaluser', instrument: 'piano', notes: [[0, 0.15, 'C4', 90], [0.5, 0.15, 'G4', 90]] }] }
      const music = await musicToolDefinition.execute({ projectId: project.id, score: single, durationSec: 0.9, tailSec: 0, stems: true }, { agent: { workspaceRoot: workspace } })
      const root = fakeEarsRoot(workspace)
      await prepareRoot(root)
      process.env.ANYAUDIO_EARS_DIR = root
      process.env.ANYAUDIO_EARS_PYTHON = process.env.EARS_TEST_PYTHON
      const got = await earsToolDefinition.execute({ input: music.earCalls.perform[0].args.input, outDir: join(workspace, 'job'), tasks: ['perform', 'music'], score: music.earScore.path, scoreTracks: ['melody'] }, { agent: { workspaceRoot: workspace } })
      assert.equal(got.ok, true)
      assert.equal(got.skipped[0].task, 'music')
      assert.match(got.skipped[0].install, /AnyAudio → 耳朵/)
      assert.ok(got.perform && got.perform.attacks === 2, 'the performance check ran')
      const text = earsToolDefinition.output.render({}, got).map((block) => block.text).join('\n')
      assert.match(text, /部分检查已完成/)
      assert.match(text, /未执行：拍点、小节与和声/)
    })
  })
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
