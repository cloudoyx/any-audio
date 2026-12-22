// The real tool entry for a music analysis: earsToolDefinition.execute, the
// actual worker process, the actual beat model, and a follow-up range answered
// from the file that run wrote.
//
// Gated: it installs nothing and downloads nothing. Point ANYAUDIO_EARS_DIR at an
// ears root that already has runtime/ and models/music (logmel.onnx +
// beat_this_final0.onnx). Without it the check says what is missing and passes.
//
//   ANYAUDIO_EARS_DIR=<roots> EARS_ACCEPT_AUDIO=<song> node test/ears-music-tool.mjs
//
// A second recording may be given as EARS_ACCEPT_AUDIO2; both are read, because
// one file proves the wiring and two prove it is not tuned to one song.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { earsToolDefinition } from '../src/tools/ears.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const earsDir = process.env.ANYAUDIO_EARS_DIR
const audioFiles = [process.env.EARS_ACCEPT_AUDIO, process.env.EARS_ACCEPT_AUDIO2].filter(Boolean)

if (!earsDir || !existsSync(earsDir)) {
  console.log('skip the real tool check: set ANYAUDIO_EARS_DIR to an ears root that has runtime/ and models/music')
  process.exit(0)
}
if (!audioFiles.length || audioFiles.some((file) => !existsSync(file))) {
  console.log('skip the real tool check: set EARS_ACCEPT_AUDIO (and optionally EARS_ACCEPT_AUDIO2) to existing audio files')
  process.exit(0)
}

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

const workspace = await mkdtemp(join(tmpdir(), 'anyaudio-music-tool-'))
const savedEnv = {
  config: process.env.ANYAUDIO_CONFIG,
  state: process.env.ANYAUDIO_STATE,
}
process.env.ANYAUDIO_CONFIG = join(workspace, 'config.json')
process.env.ANYAUDIO_STATE = join(workspace, 'state.json')
const exec = { agent: { workspaceRoot: workspace } }
const renderText = (value) => earsToolDefinition.output.render({}, value).map((block) => block.text).join('\n')
const finish = async () => {
  for (const [key, name] of [['config', 'ANYAUDIO_CONFIG'], ['state', 'ANYAUDIO_STATE']]) {
    if (savedEnv[key] === undefined) delete process.env[name]
    else process.env[name] = savedEnv[key]
  }
  await rm(workspace, { recursive: true, force: true })
}

for (const [index, audio] of audioFiles.entries()) {
  const tag = `file ${index + 1}: ${audio.split(/[\\/]/).pop()}`
  let first = null
  await step(`${tag} — the tool returns tempo, meter, key and bars`, async () => {
    first = await earsToolDefinition.execute({ input: audio, tasks: ['music'] }, exec)
    assert.equal(first.ok, true)
    assert.ok(first.music, 'no music summary')
    assert.ok(first.music.bpm > 30 && first.music.bpm < 220, `unlikely bpm ${first.music.bpm}`)
    assert.ok(first.music.beats > 8, `too few beats (${first.music.beats})`)
    assert.equal(typeof first.music.meterIdentified, 'boolean')
    assert.ok(first.music.meterName === null || /^\d+\/\d+$|^2$/.test(first.music.meterName))
    assert.ok(first.music.bars > 0, 'no bars were produced')
    assert.ok(first.music.key && first.music.keyTop3.length >= 2, 'no key candidates')
    const productFile = resolve(workspace, first.products.music)
    assert.ok(existsSync(productFile), `detail file missing: ${first.products.music}`)
    const detail = JSON.parse(await readFile(productFile, 'utf8'))
    assert.equal(detail.schema, 'anyaudio-music-v1')
    assert.ok(detail.beats.every((beat, position, rows) => position === 0 || beat.t > rows[position - 1].t),
      'beat times are not strictly increasing')
    assert.ok(detail.bars.every((bar) => bar.endSec > bar.startSec), 'a bar has no length')
    assert.ok(detail.bars.every((bar) => bar.endSec - bar.startSec < 12), 'a bar was stretched over a silence')
    assert.ok(detail.beats.every((beat) => beat.sym !== 'N' || (beat.bass === null && beat.bassCandidates.length === 0)),
      'a silent beat was given a bass')
    assert.ok(detail.beats.every((beat) => beat.source === 'model' || beat.source === 'fill-half'),
      'a beat does not say where it came from')
    assert.ok(!first.installHint || !/节拍与小节/.test(first.installHint), 'the install hint nags about the optional model')
    const text = renderText(first)
    assert.match(text, /BPM/)
    assert.match(text, /小节/)
    if (audio.includes('S01_44_')) {
      assert.ok(Math.abs(first.music.bpm - 96) < 1, `96 BPM 4/4 truth was read as ${first.music.bpm}`)
      assert.equal(first.music.beatsPerBar, 4)
      assert.equal(first.music.key, 'C major')
      assert.equal(first.music.meterConfidence, 'supported')
      assert.equal(first.music.tempoAmbiguous, false)
      assert.deepEqual(first.music.meterCandidates.map((row) => row.beatsPerBar), [4])
      assert.match(text, /4\/4 小节（强拍相位与模型拍网支持，未见可信拍内细分）/)
      assert.doesNotMatch(text, /拍号不确定|速度有歧义/)
    }
    if (audio.includes('S03_modulation')) {
      assert.equal(first.music.meterConfidence, 'insufficient')
      assert.equal(first.music.meterIdentified, false)
      assert.equal(first.music.meterName, null)
      assert.equal(first.music.tempoAmbiguous, true)
      assert.ok(first.music.alternativeBpm > 80 && first.music.alternativeBpm < 105, `unexpected slow reading ${first.music.alternativeBpm}`)
      assert.deepEqual(first.music.meterCandidates.map((row) => row.beatsPerBar), [4, 3, 6])
      assert.match(text, /拍号不确定/)
      assert.match(text, /速度有歧义/)
      assert.match(text, /拍网在两层之间切换/)
      assert.match(text, new RegExp(`${first.music.alternativeBpm} BPM`))
    }
    if (audio.includes('S05_68_')) {
      assert.equal(first.music.meterConfidence, 'tentative')
      assert.equal(first.music.meterName, '4/4', 'raw meter remains only a reference grouping')
      assert.equal(first.music.subdivision.kind, 'triple')
      assert.equal(first.music.subdivision.isSubdivision, true)
      assert.ok(first.music.subdivision.phaseCoverage[1] >= .5 && first.music.subdivision.phaseCoverage[2] >= .5)
      assert.equal(first.music.tempoAmbiguous, true)
      assert.equal(first.music.meterCandidates[0].beatsPerBar, 6)
      assert.match(text, /拍号不确定/)
      assert.match(text, /拍号候选：6\/8/)
      assert.match(text, /仅供参考/)
      assert.match(text, /速度有歧义/)
      assert.match(text, /三等分/)
      console.log(`     S05_68 observed: ${first.music.bpm} BPM raw, ${first.music.meterConfidence}, ${first.music.alternativeBpm} / ${first.music.macroBeatCandidateBpm} BPM readings`)
    }
    if (audio.includes('tongzhuo')) {
      assert.equal(first.music.bpm, 188.92)
      assert.equal(first.music.meterName, '6/8')
      assert.equal(first.music.meterConfidence, 'tentative', '6/8 is still not re-verified against independent truth')
      console.log(`     tongzhuo observed: ${first.music.bpm} BPM, ${first.music.meterName ?? 'no meter'}, ${first.music.meterConfidence}`)
    }
    console.log(`     ${first.music.bpm} BPM, ${first.music.meterIdentified ? first.music.meterName : '拍号未识别（四拍默认分组）'}, `
      + `${first.music.bars} 小节, ${first.music.chordChanges} 次换和弦, 调性 ${first.music.key}, 低把握 ${first.music.lowConfidenceBeats} 拍`)
    console.log(`     第一小节：${first.music.firstBars.slice(0, 4).map((bar) => `${bar.index}:${bar.chord}`).join(' ')}`)
  })

  await step(`${tag} — a range answers from the same folder without analysing again`, async () => {
    assert.ok(first?.outDir)
    const startSec = Math.min(2, Math.max(0, (first.music.firstBars[1]?.startSec ?? 1)))
    const endSec = startSec + 2
    const asked = await earsToolDefinition.execute({
      input: audio,
      tasks: ['music'],
      outDir: first.outDir,
      range: { startSec, endSec },
    }, exec)
    assert.equal(asked.seconds, 0, 'the model ran a second time')
    assert.ok(asked.musicQuery, 'no range answer')
    assert.ok(asked.musicQuery.chords.length >= 1, 'no chord under the range')
    assert.ok(asked.musicQuery.chords.every((row) => row.sym), 'a chord has no name')
    assert.ok(asked.musicQuery.bars.length >= 1, 'no bar under the range')
    assert.ok(asked.musicQuery.bars.every((bar) => Number.isFinite(bar.startSec) && Number.isFinite(bar.endSec) && bar.chord),
      'a covered bar has no time or chord')
    assert.ok(asked.musicQuery.bars.every((bar) => Array.isArray(bar.chordChanges) && Array.isArray(bar.measuredBass)),
      'a covered bar has no time-aligned chord or measured-bass timeline')
    assert.ok(asked.musicQuery.bars.every((bar) => bar.chordChanges.every((run) => run.fromSec >= bar.startSec && run.toSec <= bar.endSec + 0.001)),
      'a chord change lies outside its bar')
    assert.ok(asked.musicQuery.bars.every((bar) => bar.measuredBass.every((run) => run.fromSec >= bar.startSec && run.toSec <= bar.endSec + 0.001)),
      'a measured bass run lies outside its bar')
    assert.deepEqual(asked.musicQuery.bars.map((bar) => bar.index),
      Array.from({ length: asked.musicQuery.barRange.to - asked.musicQuery.barRange.from + 1 },
        (_, offset) => asked.musicQuery.barRange.from + offset), 'the covered bars are not the reported range')
    assert.ok(asked.musicQuery.edgeBars.every((bar) => bar.overlapSec < asked.musicQuery.edgeLimitSec),
      'a grazed bar was counted as covered')
    assert.ok(asked.musicQuery.key.global, 'the whole-song key is missing from the range answer')
    assert.ok('local' in asked.musicQuery.key, 'the local key reading is missing from the range answer')
    assert.equal(asked.outDir, first.outDir)
    assert.equal(asked.musicQuery.meter.confidence, first.music.meterConfidence)
    assert.equal(asked.musicQuery.meter.bpm, first.music.bpm)
    assert.equal(asked.musicQuery.meter.tempoAmbiguous, first.music.tempoAmbiguous)
    assert.equal(asked.musicQuery.meter.alternativeBpm, first.music.alternativeBpm)
    const again = await earsToolDefinition.execute({
      input: audio,
      tasks: ['music'],
      outDir: first.outDir,
      range: { startSec, endSec },
    }, exec)
    assert.deepEqual(again.musicQuery, asked.musicQuery, 'the same question gave a different answer')
    const text = renderText(asked)
    assert.match(text, /和弦：/)
    assert.match(text, /实测低音：/)
    const barLines = text.split('\n').filter((line) => /^　(?:弱起|第\d+小节) /.test(line))
    assert.equal(barLines.length, Math.min(12, asked.musicQuery.bars.length), 'each covered bar gets one bounded timeline line')
    assert.ok(barLines.every((line) => /｜和弦：/.test(line) && /｜实测低音：/.test(line)),
      'every bar line aligns its chord changes with measured bass')
    assert.doesNotMatch(text, /^和弦：|^低音：/m, 'range chords and bass are no longer detached long strings')
    assert.match(text, /全曲 /)
    assert.match(text, /局部估计|没有足够的局部调性估计/)
    if (first.music.meterConfidence === 'supported') assert.match(text, /小节拍号：4\/4（4 拍\/小节，强拍相位与均匀拍网支持）/)
    else {
      assert.match(text, /小节拍号：不确定/)
      assert.match(text, /拍号候选/)
      if (first.music.tempoAmbiguous) assert.match(text, /速度有歧义/)
    }
    console.log(`     ${startSec.toFixed(2)}–${endSec.toFixed(2)}s → ${asked.musicQuery.chords.map((row) => row.sym).join(' → ')}`
      + `（覆盖第${asked.musicQuery.barRange.from}–${asked.musicQuery.barRange.to}小节，全曲 ${asked.musicQuery.key.global}，`
      + `局部 ${asked.musicQuery.key.local ?? '—'}）`)
  })
}

async function check(name, fn) {
  await step(name, fn)
}

await check('music tool returns a usable audit score, stem mapping, and callable ear arguments', async () => {
  const { createProject } = await import('../src/project/store.js')
  const { musicToolDefinition } = await import('../src/tools/music.js')
  const { earsToolDefinition } = await import('../src/tools/ears.js')
  const fs = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const workspace = await fs.mkdtemp(join(tmpdir(), 'anyaudio-music-ears-'))
  const previousConfig = process.env.ANYAUDIO_CONFIG
  const previousState = process.env.ANYAUDIO_STATE
  process.env.ANYAUDIO_CONFIG = join(workspace, 'config.json')
  process.env.ANYAUDIO_STATE = join(workspace, 'state.json')
  try {
    const project = await createProject(workspace, { name: 'music ears check' })
    const rendered = await musicToolDefinition.execute({
      projectId: project.id,
      score: {
        title: 'probe',
        tracks: [
          { name: '旋律', source: 'generaluser', instrument: 'piano', notes: [[0, 0.5, 'C4', 90], [0.55, 0.5, 'E4', 90], [1.1, 0.5, 'G4', 90]] },
          { name: '伴奏', source: 'generaluser', instrument: 'strings', notes: [[0, 1.6, 'C3', 80]] },
        ],
      },
      durationSec: 2,
      tailSec: 0,
      stems: true,
    }, { agent: { workspaceRoot: workspace } })
    assert.equal(rendered.earScore.kind, 'anyaudio-score-file-v1')
    assert.equal(rendered.earScore.tracks.length, 2)
    assert.equal(rendered.stemFiles.length, 2, 'one mapping per rendered stem')
    for (const item of rendered.earFiles) {
      assert.ok(item.audio && existsSync(item.audio), `audio exists for ${item.materialId}`)
      assert.ok(item.trackId && item.clipId, 'track and clip ids survive')
      assert.ok(item.scoreTrack && item.scoreTrack.name, 'stem maps to its own score track')
    }
    const bytes = await fs.readFile(join(workspace, '.anyaudio', 'projects', project.id, rendered.earScore.file), 'utf8')
    const onDisk = JSON.parse(bytes)
    assert.equal(onDisk.tracks.length, 2)
    assert.ok(onDisk.tracks.every((track) => track.notes.every((row) => row.length === 4)), 'packed rows the perform reader accepts')
    assert.equal(rendered.earCalls.perform.length, 2)
    assert.deepEqual(rendered.earCalls.perform.map((call) => call.args.scoreTracks), [['旋律'], ['伴奏']])
    assert.equal(rendered.earCalls.coord.length, 1)
    assert.equal(rendered.earCalls.coord[0].args.sources.length, 2)
    const report = musicToolDefinition.output.render({}, rendered).map((block) => block.text).join('\n')
    assert.match(report, /Ear audit score:/)
    assert.match(report, /before rendering the finished/i)
    assert.match(report, /anyaudio_ears music/)
    assert.doesNotMatch(report, /then render the project for the finished file/i)

    const earsRoot = join(workspace, 'ears')
    await fs.mkdir(join(earsRoot, 'runtime'), { recursive: true })
    await fs.mkdir(join(earsRoot, 'models', 'music'), { recursive: true })
    await fs.writeFile(join(earsRoot, 'deps.ok'), 'ok')
    await fs.writeFile(join(earsRoot, 'runtime', process.platform === 'win32' ? 'python.exe' : 'python'), '# test placeholder\n')
    const savedDir = process.env.ANYAUDIO_EARS_DIR
    const savedPython = process.env.ANYAUDIO_EARS_PYTHON
    process.env.ANYAUDIO_EARS_DIR = earsRoot
    process.env.ANYAUDIO_EARS_PYTHON = process.env.EARS_TEST_PYTHON
    try {
      if (!process.env.EARS_TEST_PYTHON) return
      for (const call of rendered.earCalls.perform) {
        const got = await earsToolDefinition.execute(call.args, { agent: { workspaceRoot: workspace } })
        assert.equal(got.ok, true)
        assert.equal(got.perform.score, 'probe')
        assert.deepEqual(got.perform.tracks, call.args.scoreTracks)
        assert.ok(got.perform.attacks === 3 || got.perform.attacks >= 1)
      }
      const coord = await earsToolDefinition.execute(rendered.earCalls.coord[0].args, { agent: { workspaceRoot: workspace } })
      assert.equal(coord.ok, true)
      assert.equal(coord.coord.sources.length, 2)
    } finally {
      if (savedDir === undefined) delete process.env.ANYAUDIO_EARS_DIR; else process.env.ANYAUDIO_EARS_DIR = savedDir
      if (savedPython === undefined) delete process.env.ANYAUDIO_EARS_PYTHON; else process.env.ANYAUDIO_EARS_PYTHON = savedPython
    }
  } finally {
    if (previousConfig === undefined) delete process.env.ANYAUDIO_CONFIG; else process.env.ANYAUDIO_CONFIG = previousConfig
    if (previousState === undefined) delete process.env.ANYAUDIO_STATE; else process.env.ANYAUDIO_STATE = previousState
    await fs.rm(workspace, { recursive: true, force: true })
  }
})

await check('a missing beat model does not swallow an accompanying performance check', async () => {
  if (!process.env.EARS_TEST_PYTHON) return
  const { tmpdir } = await import('node:os')
  const { createProject } = await import('../src/project/store.js')
  const { musicToolDefinition } = await import('../src/tools/music.js')
  const { earsToolDefinition } = await import('../src/tools/ears.js')
  const fs = await import('node:fs/promises')
  const workspace = await fs.mkdtemp(join(tmpdir(), 'anyaudio-music-partial-'))
  const previous = { config: process.env.ANYAUDIO_CONFIG, state: process.env.ANYAUDIO_STATE, dir: process.env.ANYAUDIO_EARS_DIR, py: process.env.ANYAUDIO_EARS_PYTHON }
  process.env.ANYAUDIO_CONFIG = join(workspace, 'config.json')
  process.env.ANYAUDIO_STATE = join(workspace, 'state.json')
  try {
    const project = await createProject(workspace, { name: 'missing beat model' })
    const music = await musicToolDefinition.execute({
      projectId: project.id,
      score: { title: 'probe', tracks: [{ name: 'melody', source: 'generaluser', instrument: 'piano', notes: [[0, 0.15, 'C4', 90], [0.5, 0.15, 'G4', 90]] }] },
      durationSec: 0.9, tailSec: 0, stems: true,
    }, { agent: { workspaceRoot: workspace } })
    const earsRoot = join(workspace, 'ears')
    await fs.mkdir(join(earsRoot, 'runtime'), { recursive: true })
    await fs.mkdir(join(earsRoot, 'models', 'music'), { recursive: true })
    await fs.writeFile(join(earsRoot, 'deps.ok'), 'ok')
    await fs.writeFile(join(earsRoot, 'runtime', process.platform === 'win32' ? 'python.exe' : 'python'), '# test placeholder\n')
    process.env.ANYAUDIO_EARS_DIR = earsRoot
    process.env.ANYAUDIO_EARS_PYTHON = process.env.EARS_TEST_PYTHON
    const got = await earsToolDefinition.execute({ input: music.earCalls.perform[0].args.input, outDir: join(workspace, 'job'), tasks: ['perform', 'music'], score: music.earScore.path, scoreTracks: ['melody'] }, { agent: { workspaceRoot: workspace } })
    assert.equal(got.ok, true, 'perform still returns')
    assert.equal(got.skipped[0].task, 'music')
    assert.match(got.skipped[0].install, /AnyAudio → 耳朵/)
    assert.ok(got.perform && got.perform.attacks === 2, 'the performance check ran')
    const text = earsToolDefinition.output.render({}, got).map((block) => block.text).join('\n')
    assert.match(text, /和声分析已返回，但节拍部分未计算/)
    assert.match(text, /已降级：拍点、小节与和声只输出固定时间窗/)
    assert.match(text, /固定时间窗/)
  } finally {
    if (previous.config === undefined) delete process.env.ANYAUDIO_CONFIG; else process.env.ANYAUDIO_CONFIG = previous.config
    if (previous.state === undefined) delete process.env.ANYAUDIO_STATE; else process.env.ANYAUDIO_STATE = previous.state
    if (previous.dir === undefined) delete process.env.ANYAUDIO_EARS_DIR; else process.env.ANYAUDIO_EARS_DIR = previous.dir
    if (previous.py === undefined) delete process.env.ANYAUDIO_EARS_PYTHON; else process.env.ANYAUDIO_EARS_PYTHON = previous.py
    await fs.rm(workspace, { recursive: true, force: true })
  }
})

await check('a missing beat model degrades music to fixed-window harmony and still answers range from the same file', async () => {
  const fs = await import('node:fs/promises')
  const path = await import('node:path')
  const os = await import('node:os')
  const workspace = await fs.mkdtemp(join(os.tmpdir(), 'anyaudio-music-missing-'))
  const saved = { config: process.env.ANYAUDIO_CONFIG, state: process.env.ANYAUDIO_STATE, ears: process.env.ANYAUDIO_EARS_DIR, python: process.env.ANYAUDIO_EARS_PYTHON }
  process.env.ANYAUDIO_CONFIG = join(workspace, 'config.json')
  process.env.ANYAUDIO_STATE = join(workspace, 'state.json')
  try {
    await fs.writeFile(process.env.ANYAUDIO_CONFIG, JSON.stringify({ version: 1, ears: { language: 'auto', threads: 4 } }), 'utf8')
    // A runtime-only root with an empty model folder: no Beat This! weights exist here.
    const earsRoot = join(workspace, 'ears-missing-music')
    await fs.mkdir(join(earsRoot, 'models', 'music'), { recursive: true })
    await fs.mkdir(join(earsRoot, 'runtime'), { recursive: true })
    process.env.ANYAUDIO_EARS_DIR = earsRoot
    process.env.ANYAUDIO_EARS_PYTHON = await fs.realpath(process.env.EARS_TEST_PYTHON)
    await fs.writeFile(join(earsRoot, 'deps.ok'), 'ok')
    const audio = process.env.EARS_ACCEPT_AUDIO2 || process.env.EARS_ACCEPT_AUDIO
    const got = await earsToolDefinition.execute({ input: audio, tasks: ['music'] }, { agent: { workspaceRoot: workspace } })
    assert.equal(got.ok, true, 'the music task itself succeeds')
    assert.equal(got.music.analysisUnit, 'fixed-window')
    assert.ok(got.music.key && got.music.keyTop3.length > 0, 'key evidence survives a missing beat model')
    assert.ok(got.music.chordWindows > 0 && got.music.windows > 0, 'fixed-window harmony survives a missing beat model')
    assert.equal(got.music.harmonyDegraded, true)
    assert.equal(got.music.beatModelAvailable, false)
    assert.equal(got.music.bpm, null)
    assert.equal(got.music.beats, null)
    assert.equal(got.music.bars, null)
    assert.equal(got.music.meterIdentified, null)
    assert.equal(got.music.windowSec, 2)
    assert.ok(got.music.windows > 0 && got.music.chordWindows > 0 && got.music.key, 'harmony and key were not returned')
    assert.ok(got.music.windows === Math.ceil(got.music.durationSec / 2), 'fixed windows should tile the file at two seconds each')
    assert.equal(got.skipped[0].task, 'music')
    assert.equal(got.skipped[0].degraded, true)
    assert.ok(existsSync(join(workspace, got.products.music)), 'music.json was not written')
    const detail = JSON.parse(await readFile(join(workspace, got.products.music), 'utf8'))
    assert.equal(detail.run.mode, 'harmony-only')
    assert.deepEqual(detail.beats, [])
    assert.ok(Array.isArray(detail.windows) && detail.windows.length > 0, 'fixed windows were not written')
    assert.ok(detail.windows.every((row) => row.source === 'fixed-window' && row.beat === null))
    assert.deepEqual(detail.bars, [])
    assert.equal(detail.meter, null)
    assert.ok(detail.bass.length > 0 && detail.bass.every((row) => !row.name || /^[A-G][#b]?-?\d+$/.test(row.name)), 'bass labels are not note names')
    const text = renderText(got)
    assert.match(text, /和声分析（降级）/)
    assert.match(text, /固定时间窗/)
    assert.doesNotMatch(text, /BPM,/)
    const q = await earsToolDefinition.execute({ input: audio, tasks: ['music'], outDir: got.outDir, range: { startSec: 0, endSec: 2 } }, { agent: { workspaceRoot: workspace } })
    assert.equal(q.seconds, 0, 'missing-model harmony should be answered from the stored file')
    assert.equal(q.musicQuery.harmonyDegraded, true)
    assert.equal(q.musicQuery.meter.beatsPerBar, null)
    assert.ok(q.musicQuery.chords.length >= 1, 'range has no harmony candidate')
    assert.equal(q.musicQuery.bars.length, 0, 'fixed windows must not be reported as bars')
    assert.match(renderText(q), /固定时间窗/)
  } finally {
    if (saved.config === undefined) delete process.env.ANYAUDIO_CONFIG; else process.env.ANYAUDIO_CONFIG = saved.config
    if (saved.state === undefined) delete process.env.ANYAUDIO_STATE; else process.env.ANYAUDIO_STATE = saved.state
    if (saved.ears === undefined) delete process.env.ANYAUDIO_EARS_DIR; else process.env.ANYAUDIO_EARS_DIR = saved.ears
    if (saved.python === undefined) delete process.env.ANYAUDIO_EARS_PYTHON; else process.env.ANYAUDIO_EARS_PYTHON = saved.python
    await fs.rm(workspace, { recursive: true, force: true })
  }
})

await finish()
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
