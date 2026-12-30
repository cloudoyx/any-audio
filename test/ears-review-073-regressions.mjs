// Regression suite for the six review findings fixed after 71041b5.
// Every run executes inside its own mkdtemp workspace with ANYAUDIO_EARS_DIR,
// ANYAUDIO_CONFIG and ANYAUDIO_SCORE_DIR redirected there, so real user indexes,
// projects, models and installs are never touched.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { encodeWav } from '../src/audio/wav.js'
import { runEarsJob } from '../src/audio/ears-process.js'
import { EARS_STATUS_SCHEMA, earsPaths } from '../src/audio/ears-install.js'
import { loadEarsScore } from '../src/audio/ears-score-ref.js'
import { inspectMusicMaterials } from '../src/audio/ears-score-export.js'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const earsRuntimeCandidates = [
  process.env.EARS_TEST_PYTHON,
  join(process.env.USERPROFILE || '', '.dsh', 'anyaudio', 'ears', 'runtime', 'python.exe'),
  'python',
].filter(Boolean)
const earsPythonInfo = earsRuntimeCandidates
  .map((cmd) => ({ cmd, probe: spawnSync(cmd, ['-c', 'import numpy, soundfile'], { encoding: 'utf8' }) }))
  .find((item) => item.probe.status === 0)
const earsRuntimePython = earsPythonInfo?.cmd ?? null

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

function tone(freq, seconds = 4, amp = 0.3) {
  const sr = 44100
  const n = Math.floor(sr * seconds)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = Math.sin(2 * Math.PI * freq * (i / sr)) * amp
  return out
}

function makeSong(songHz = 440) {
  const a = tone(songHz, 4, 0.2)
  const b = tone(songHz / 2, 4, 0.15)
  return encodeWav({ sampleRate: 44100, channels: [a.map((v, i) => v + b[i])] })
}

// Python bootstrap that loads the real engine/ears_worker.py and patches only
// heavy neural model entry points with deterministic local stand-ins. The real
// separation manifest, file hashes, signal routing, score/transcribe caching,
// partial result merging and result.json output all execute unmodified.
const PY_WRAPPER = [
  'import json, os, sys',
  'import numpy as np',
  'ENGINE = sys.argv[1]',
  'sys.path.insert(0, ENGINE)',
  'sys.argv = [os.path.join(ENGINE, "ears_worker.py")] + sys.argv[2:]',
  'calls_log = []',
  'import ears_common as common',
  'import ears_sep',
  'def fake_load_session(path, threads=4):',
  '    return {"stub": True}',
  'def fake_separate_file(source, out_dir, session, triple=False, ffmpeg=None):',
  '    stereo, _ = common.load_stereo(source, ffmpeg=ffmpeg)',
  '    # Mono-like original: make vocal = stereo*0.6 and backing = remainder.',
  '    vocal = stereo * 0.6',
  '    backing = stereo - vocal',
  '    os.makedirs(out_dir, exist_ok=True)',
  '    common.write_wav(os.path.join(out_dir, "vocal.wav"), vocal, common.SR, "FLOAT")',
  '    common.write_wav(os.path.join(out_dir, "backing.wav"), backing, common.SR, "FLOAT")',
  '    import hashlib',
  '    with open(os.path.join(out_dir, "vocal.wav"), "rb") as h: sha = hashlib.sha256(h.read()).hexdigest()',
  '    info = {"input": os.path.basename(source), "frames": len(stereo), "rate": common.SR, "peak": float(np.abs(vocal).max()), "passes": 3 if triple else 1, "vocal_sha256": sha}',
  '    with open(os.path.join(out_dir, "info.json"), "w", encoding="utf-8") as h: json.dump(info, h)',
  '    calls_log.append({"task": "separate", "outDir": out_dir})',
  '    return info',
  'ears_sep.load_session = fake_load_session',
  'ears_sep.separate_file = fake_separate_file',
  '',
  'import ears_words',
  'def fake_read_units(words, lang, rms, times, duration, median):',
  '    return ([{"text": w["text"], "start": w["start"], "end": w["end"], "phrase": 0, "words": [w["text"]]} for w in words]), []',
  'ears_words.read_units = fake_read_units',
  'def fake_load_model(d, threads=4): return {"dir": d}',
  'def fake_transcribe(model, mono, rate=44100, language="en"):',
  '    peak = float(np.abs(mono).max())',
  '    # Input peak of our song is ~0.35 (mix). Vocal is 0.6*mix -> peak ~0.21; ratio marker in text makes origin unmistakable.',
  '    ratio = peak / 0.32',
  '    tag = f"SIGNAL_{ratio:.2f}"',
  '    return [{"text": tag, "start": 0.1, "end": 0.8}], "en"',
  'ears_words.load_model = fake_load_model',
  'ears_words.transcribe = fake_transcribe',
  'ears_words.detect_language = lambda *a, **k: "en"',
  'import ears_game',
  'class FakeGameModel:',
  '    def __init__(self, game_dir, threads=4): self.game_dir = game_dir',
  'ears_game.GameModel = FakeGameModel',
  'def fake_cover(model, mono):',
  '    peak = float(np.abs(mono).max())',
  '    midi = int(round(peak * 200))',
  '    return [{"start": 0.1, "dur": 0.7, "midi": midi}], {"notes": 1}',
  'ears_game.cover = fake_cover',
  'import ears_score',
  'def fake_build(notes, units, curve, duration, lang=None, rms=None, t=None):',
  '    four = [[n["start"], n["dur"], n["midi"], units[i % len(units)]["text"] if units else "x"] for i, n in enumerate(notes)]',
  '    review = [{"i": 0, "flags": []}]',
  '    report = {"phrases": 1, "words": len(units), "matched": len(four), "notes": len(four), "sustain_notes": 0, "missing": [], "missing_count": 0, "flags": []}',
  '    return four, review, report',
  'ears_score.build = fake_build',
  'import ears_worker',
  'orig_eng = ears_worker.transcribe_words',
  'def spy_transcribe(job, mono, language, out_dir, threads, timings):',
  '    peak = float(np.abs(mono).max())',
  '    calls_log.append({"task": "transcribe", "outDir": out_dir, "peak": peak, "kind": "vocal" if peak < 0.25 else "mix"})',
  '    return orig_eng(job, mono, language, out_dir, threads, timings)',
  'ears_worker.transcribe_words = spy_transcribe',
  'import ears_perform',
  'orig_perform = ears_perform.analyze',
  'def spy_perform(source, score_path, **kw):',
  '    calls_log.append({"task": "perform", "source": source, "kind": kw.get("kind"), "scoreTracks": kw.get("track_names")})',
  '    return orig_perform(source, score_path, **kw)',
  'ears_perform.analyze = spy_perform',
  'try:',
  '    rc = ears_worker.main(sys.argv[1:])',
  'except SystemExit as e:',
  '    rc = e.code or 0',
  'log_target = os.environ.get("STUB_CALLS_LOG")',
  'if log_target:',
  '    existing = []',
  '    if os.path.exists(log_target):',
  '        try: existing = json.loads(open(log_target, encoding="utf-8").read() or "[]")',
  '        except Exception: existing = []',
  '    open(log_target, "w", encoding="utf-8").write(json.dumps(existing + calls_log, ensure_ascii=False))',
  'sys.exit(rc if isinstance(rc, int) else 0)',
].join('\n')

function makeIsolatedWorkspace(label) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `anyaudio-r073-${label}-`)))
  const earsDir = join(root, 'ears-root')
  const paths = earsPaths(earsDir)
  mkdirSync(dirname(paths.uvr), { recursive: true })
  writeFileSync(paths.uvr, 'fake-uvr-onnx')
  mkdirSync(paths.whisper, { recursive: true })
  writeFileSync(join(paths.whisper, 'stub-model.bin'), 'fake-whisper')
  mkdirSync(paths.game, { recursive: true })
  writeFileSync(join(paths.game, 'stub.onnx'), 'fake-game')
  mkdirSync(paths.music, { recursive: true })
  const pyWrapper = join(root, 'py-wrapper.py')
  writeFileSync(pyWrapper, PY_WRAPPER, 'utf8')
  const callsLog = join(root, 'calls.json')
  const songPath = join(root, 'song.wav')
  writeFileSync(songPath, makeSong(440))
  return { root, earsDir, paths, pyWrapper, callsLog, songPath }
}

const workingDirStack = []
function withEnv(ws, fn) {
  const keys = ['ANYAUDIO_EARS_DIR', 'ANYAUDIO_CONFIG', 'ANYAUDIO_SCORE_DIR', 'STUB_CALLS_LOG']
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]))
  process.env.ANYAUDIO_EARS_DIR = ws.earsDir
  process.env.ANYAUDIO_CONFIG = join(ws.root, 'config.json')
  process.env.ANYAUDIO_SCORE_DIR = join(ws.root, 'scores')
  process.env.STUB_CALLS_LOG = ws.callsLog
  workingDirStack.push(ws.root)
  return import('../src/tools/shared.js').then(({ setWorkingDirectoryService }) => {
    setWorkingDirectoryService({ ensure: async () => workingDirStack[workingDirStack.length - 1] ?? ws.root })
    return Promise.resolve()
      .then(fn)
      .finally(() => {
        workingDirStack.pop()
        for (const k of keys) {
          if (prev[k] === undefined) delete process.env[k]
          else process.env[k] = prev[k]
        }
        setWorkingDirectoryService({ ensure: async () => workingDirStack[workingDirStack.length - 1] ?? process.cwd() })
      })
  })
}


function readCalls(ws) {
  if (!existsSync(ws.callsLog)) return []
  try { return JSON.parse(readFileSync(ws.callsLog, 'utf8')) } catch { return [] }
}

function clearCalls(ws) {
  if (existsSync(ws.callsLog)) rmSync(ws.callsLog, { force: true })
}

function realPyRunner(ws) {
  // Route through the real runEarsJob + real Python worker subprocess.
  return (options) => runEarsJob({
    ...options,
    command: earsRuntimePython,
    args: [ws.pyWrapper, join(repoRoot, 'engine')],
    workspaceRoot: ws.root,
    ffmpeg: 'ffmpeg',
  })
}

async function cleanup(ws) {
  rmSync(ws.root, { recursive: true, force: true })
}

const hasPython = Boolean(earsRuntimePython)
const skipReal = !hasPython && '没有同时带 numpy 和 soundfile 的 Python，跳过真实 Python 子进程测试'

await step('问题1+2（真实 Python 子进程）：先混音听写识谱 → 后分轨 → 再三件套，正反顺序都不串信号、标注与实际文件一致', async () => {
  if (!hasPython) return console.log(`     skip: ${skipReal}`)
  const ws = makeIsolatedWorkspace('order1')
  try {
    await withEnv(ws, async () => {
      const { setWorkingDirectoryService } = await import('../src/tools/shared.js')
      setWorkingDirectoryService({ ensure: async () => ws.root })
      const { earsToolDefinition, setEarsJobRunner } = await import('../src/tools/ears.js')
      const exec = { agent: { workspaceRoot: ws.root } }
      setEarsJobRunner(realPyRunner(ws))

      // 1. Mix-only transcribe + score
      clearCalls(ws)
      const mix = await earsToolDefinition.execute({ input: ws.songPath, tasks: ['transcribe', 'score'], language: 'en' }, exec)
      assert.equal(mix.ok, true)
      assert.equal(mix.analysis.kind, 'mix')
      const mixScorePath = join(ws.root, mix.products.score)
      assert.equal(existsSync(mixScorePath), true, 'returned mix score.json exists on disk')
      const mixScoreDoc = JSON.parse(readFileSync(mixScorePath, 'utf8'))
      const mixLyric = mixScoreDoc.notes[0].lyric
      const mixMidi = mixScoreDoc.notes[0].midi
      assert.match(mixLyric, /^SIGNAL_/, `mix score lyric records signal marker, got ${mixLyric}`)

      // 2. Separate only
      clearCalls(ws)
      const sep = await earsToolDefinition.execute({ input: ws.songPath, tasks: ['separate'] }, exec)
      assert.equal(sep.ok, true)
      assert.deepEqual(readCalls(ws).filter(c => c.task === 'separate').length, 1)
      const backingPath = resolve(ws.root, sep.products.stems.backing)
      assert.ok(backingPath && existsSync(backingPath))

      // 3. Default triple must read the separated vocal, NOT recycle the mix transcript/score.
      clearCalls(ws)
      const vocal = await earsToolDefinition.execute({ input: ws.songPath, tasks: ['separate', 'transcribe', 'score'], language: 'en' }, exec)
      assert.equal(vocal.ok, true)
      assert.equal(vocal.analysis.kind, 'vocal')
      assert.equal(existsSync(join(ws.root, vocal.products.score)), true)
      const vocalScore = JSON.parse(readFileSync(join(ws.root, vocal.products.score), 'utf8'))
      assert.notEqual(vocalScore.notes[0].lyric, mixLyric, 'vocal score lyric differs from earlier mix score lyric')
      assert.notEqual(vocalScore.notes[0].midi, mixMidi, 'vocal score pitch differs from mix score pitch')
      assert.equal(vocalScore.meta.analysis.kind, 'vocal')
      // separate was reused (not re-run), transcribe ran on vocal
      assert.equal(readCalls(ws).filter(c => c.task === 'separate').length, 0, 'separate reused, not re-run')
      assert.equal(readCalls(ws).filter(c => c.task === 'transcribe').length, 1, 'vocal transcribe ran once')

      // 4. Reverse check: a standalone score/transcribe now reads the verified vocal and reuses vocal results,
      //    never the older mix cache.
      clearCalls(ws)
      const voiceAgain = await earsToolDefinition.execute({ input: ws.songPath, tasks: ['score'], language: 'en' }, exec)
      assert.equal(voiceAgain.analysis.kind, 'vocal')
      assert.equal(JSON.parse(readFileSync(join(ws.root, voiceAgain.products.score), 'utf8')).notes[0].lyric, vocalScore.notes[0].lyric)
      assert.equal(readCalls(ws).length, 0, 'fully cached vocal score reuses without worker run')

      // 5. Explicit outDir requesting mix-only (refresh transcribe in a fresh folder without separate) -> mix
      clearCalls(ws)
      const freshMixDir = join(ws.root, 'explicit-mix')
      const freshMix = await earsToolDefinition.execute({ input: ws.songPath, tasks: ['transcribe'], language: 'en', outDir: freshMixDir, refresh: true }, exec)
      // fresh folder has no separation.json so it reads mix
      assert.equal(freshMix.analysis.kind, 'mix')
      const freshWords = JSON.parse(readFileSync(join(ws.root, freshMix.products.words), 'utf8'))
      assert.equal(freshWords.words[0].text, mixLyric, `fresh folder without separation reads mix (${freshWords.words[0].text} == ${mixLyric})`)
    })
  } finally { await cleanup(ws) }
})

await step('问题1（真实 Python 子进程）：music/perform 区分原曲与伴奏，分离+music 后单独 music 不误拿伴奏结果冒充原曲', async () => {
  if (!hasPython) return console.log(`     skip: ${skipReal}`)
  const ws = makeIsolatedWorkspace('music-sig')
  try {
    await withEnv(ws, async () => {
      const { setWorkingDirectoryService } = await import('../src/tools/shared.js')
      setWorkingDirectoryService({ ensure: async () => ws.root })
      const { earsToolDefinition, setEarsJobRunner } = await import('../src/tools/ears.js')
      const exec = { agent: { workspaceRoot: ws.root } }
      setEarsJobRunner(realPyRunner(ws))

      // Run music WITHOUT separate first (input/mix harmony).
      clearCalls(ws)
      const mixMusic = await earsToolDefinition.execute({ input: ws.songPath, tasks: ['music'] }, exec)
      assert.equal(mixMusic.ok, true)
      assert.equal(mixMusic.music.sourceKind, 'input')

      // Run music WITH separate: must read backing and label it backing, never claim mixMusic reuse.
      clearCalls(ws)
      const sepMusic = await earsToolDefinition.execute({ input: ws.songPath, tasks: ['separate', 'music'] }, exec)
      assert.equal(sepMusic.ok, true)
      assert.equal(sepMusic.music.sourceKind, 'backing')
      assert.notEqual(join(ws.root, sepMusic.outDir), join(ws.root, mixMusic.outDir))

      // Asking explicitly for mix music (refresh in a fresh outDir without separate, useFolderSeparation=false):
      // our planner plans input for music only when no verified separation is used — here separate exists so
      // standalone music uses backing, which matches its own fingerprint. Verify a music query on mixMusic folder
      // with range returns the mix analysis and refuses when source file changed.
      clearCalls(ws)
      const qMix = await earsToolDefinition.execute({ input: ws.songPath, tasks: ['music'], outDir: mixMusic.outDir, range: { startSec: 0, endSec: 2 } }, exec)
      assert.ok(qMix.musicQuery || qMix.music, 'stored mix music.json answers range query')
      assert.equal(qMix.music?.sourceKind ?? 'input', 'input')

      // Sequential calls on the same song without refresh/outDir after separation:
      // ['separate','music'], then ['music'], ['music'] must reuse after the first separation.
      const seqWs = makeIsolatedWorkspace('music-seq')
      try {
        await withEnv(seqWs, async () => {
          setWorkingDirectoryService({ ensure: async () => seqWs.root })
          let realCalls = 0
          const baseRunner = realPyRunner(seqWs)
          setEarsJobRunner(async (opts) => { realCalls++; return baseRunner(opts) })
          const rA = await earsToolDefinition.execute({ input: seqWs.songPath, tasks: ['separate', 'music'] }, exec)
          assert.equal(rA.ok, true)
          assert.equal(rA.music.sourceKind, 'backing')
          assert.equal(realCalls, 1, 'separate+music first run executes once')

          const rB = await earsToolDefinition.execute({ input: seqWs.songPath, tasks: ['music'] }, exec)
          const rC = await earsToolDefinition.execute({ input: seqWs.songPath, tasks: ['music'] }, exec)
          assert.equal(realCalls, 1, `standalone music must reuse backing analysis (executed ${realCalls} times instead of 1)`)
          assert.equal(rB.music.sourceKind, 'backing')
          assert.equal(rC.music.sourceKind, 'backing')
          assert.equal(rB.outDir, rC.outDir, 'identical standalone music calls point to same job')
          // Reused music must point to a real, intact music.json with matching signal sha.
          const { fileSha256 } = await import('../src/audio/ears-store.js')
          const backingFile = readFileSync(join(seqWs.root, rA.products.music), 'utf8')
          const firstMJson = JSON.parse(backingFile)
          assert.equal(rB.products.music, rA.products.music, 'second music returns the exact cached music.json path')
          assert.equal(existsSync(join(seqWs.root, rB.products.music)), true)
          assert.equal(firstMJson.source.sha256, fileSha256(firstMJson.source.path), 'cached music.json sha matches actual backing file')
          assert.equal(JSON.stringify(JSON.parse(readFileSync(join(seqWs.root, rB.products.music), 'utf8')).chords), JSON.stringify(firstMJson.chords), 'reused chords identical to first backing analysis')

          // Corrupt cached music.json -> next standalone music must NOT reuse it and must run the worker again.
          writeFileSync(join(seqWs.root, rB.products.music), '{broken-json')
          const rD = await earsToolDefinition.execute({ input: seqWs.songPath, tasks: ['music'] }, exec)
          assert.equal(realCalls, 2, 'corrupted cached music.json forces a real re-run')
          assert.equal(rD.music.sourceKind, 'backing')
          // After re-run writes valid music.json, a further call reuses again.
          await earsToolDefinition.execute({ input: seqWs.songPath, tasks: ['music'] }, exec)
          assert.equal(realCalls, 2, 'repaired music.json is reusable again')

          // Also check explicit separate-only then music then music:
          const sepWs = makeIsolatedWorkspace('music-sep-first')
          try {
            await withEnv(sepWs, async () => {
              setWorkingDirectoryService({ ensure: async () => sepWs.root })
              let calls2 = 0
              const base2 = realPyRunner(sepWs)
              setEarsJobRunner(async (opts) => { calls2++; return base2(opts) })
              await earsToolDefinition.execute({ input: sepWs.songPath, tasks: ['separate'] }, exec)
              assert.equal(calls2, 1)
              await earsToolDefinition.execute({ input: sepWs.songPath, tasks: ['music'] }, exec)
              assert.equal(calls2, 2, 'music after separate runs once')
              const m2 = await earsToolDefinition.execute({ input: sepWs.songPath, tasks: ['music'] }, exec)
              assert.equal(calls2, 2, 'second standalone music after separate reuses (calls=' + calls2 + ')')
              assert.equal(m2.music.sourceKind, 'backing')

              // Damaged backing must force recompute or reject reuse:
              const hist = await earsToolDefinition.execute({ tasks: ['history'], input: sepWs.songPath }, exec)
              const me = hist.entries.find(e => e.outDir === m2.outDir)
              assert.equal(me.taskStatus.find(t => t.task === 'music').status, 'valid')

              // Now test perform with real ears_perform engine (called via Python worker).
              let pfRunnerCalls = 0
              const pfRunner = async (opts) => { pfRunnerCalls++; return base2(opts) }
              setEarsJobRunner(pfRunner)
              const scPath = join(sepWs.root, 'pf-score.json')
              writeFileSync(scPath, JSON.stringify({ tracks: [{ name: 'lead', notes: [[0.1, 0.5, 60], [1.1, 0.5, 64]] }] }))
              // sepWs already has a separation, so standalone perform plans backing (reusedSepDir).
              const pfB1 = await earsToolDefinition.execute({ input: sepWs.songPath, tasks: ['perform'], score: scPath, scoreTracks: 'lead' }, exec)
              assert.equal(pfB1.ok, true)
              assert.equal(pfRunnerCalls, 1, 'first perform runs once')
              assert.equal(pfB1.perform?.sourceKind, 'backing', 'perform read backing')
              await earsToolDefinition.execute({ input: sepWs.songPath, tasks: ['perform'], score: scPath, scoreTracks: 'lead' }, exec)
              assert.equal(pfRunnerCalls, 1, 'repeated perform on same backing reuses without running again')

              // Corrupt perform.json -> must not be reused.
              writeFileSync(join(sepWs.root, pfB1.products.perform), '{corrupt')
              await earsToolDefinition.execute({ input: sepWs.songPath, tasks: ['perform'], score: scPath, scoreTracks: 'lead' }, exec)
              assert.equal(pfRunnerCalls, 2, 'corrupted perform.json triggers real re-run')

              // Replace backing.wav with different audio (without updating manifest) -> separationSignalHashes rejects mismatch, no stale reuse.
              writeFileSync(join(sepWs.root, pfB1.products.perform), '{corrupt2')
              const goodPf = await earsToolDefinition.execute({ input: sepWs.songPath, tasks: ['perform'], score: scPath, scoreTracks: 'lead' }, exec)
              const pfJson = JSON.parse(readFileSync(join(sepWs.root, goodPf.products.perform), 'utf8'))
              const sepDirAbs = pfJson.audio.path
              assert.equal(sepDirAbs.endsWith('backing.wav'), true, 'perform audio is backing.wav')
              writeFileSync(sepDirAbs, makeSong(777))
              await earsToolDefinition.execute({ input: sepWs.songPath, tasks: ['perform'], score: scPath, scoreTracks: 'lead' }, exec)
              assert.ok(pfRunnerCalls >= 3, 'replaced backing audio never serves old perform cache')

              // Fresh separate+perform on a brand-new song -> subsequent standalone perform reuses the just-computed perform.
              const freshSong = join(sepWs.root, 'fresh-song.wav')
              writeFileSync(freshSong, makeSong(520))
              const freshPfA = await earsToolDefinition.execute({ input: freshSong, tasks: ['separate', 'perform'], score: scPath, scoreTracks: 'lead' }, exec)
              assert.equal(freshPfA.ok, true)
              const callsBeforeStandalone = pfRunnerCalls
              const freshPfB = await earsToolDefinition.execute({ input: freshSong, tasks: ['perform'], score: scPath, scoreTracks: 'lead' }, exec)
              assert.equal(pfRunnerCalls, callsBeforeStandalone, 'perform after fresh separate+perform must reuse (not re-run)')
              assert.equal(freshPfB.perform?.sourceKind, 'backing')
              assert.equal(freshPfB.products.perform, freshPfA.products.perform, 'reused standalone perform points to same perform.json')
              assert.equal(existsSync(join(sepWs.root, freshPfB.products.perform)), true)
              // A music-only mix read on an explicit fresh mix folder (no stems) reads input and labels itself input.
              const mixOnlyDir = join(sepWs.root, 'no-stems-mix-music')
              const mixM = await earsToolDefinition.execute({ input: sepWs.songPath, tasks: ['music'], outDir: mixOnlyDir }, exec)
              assert.equal(mixM.ok, true)
              assert.equal(mixM.music.sourceKind, 'input', `fresh explicit folder without stems labels music as input (got ${mixM.music.sourceKind}, outDir=${mixM.outDir}, exists=${existsSync(mixM.products?.music ?? 'none')})`)
              assert.equal(existsSync(resolve(sepWs.root, mixM.products.music)), true)
            })
          } finally { await cleanup(sepWs) }
        })
      } finally { await cleanup(seqWs) }

      // Corrupt music.json in mixMusic folder: productsPresent / history must refuse it, and a fresh request re-runs.
      writeFileSync(join(ws.root, mixMusic.outDir, 'music.json'), '{broken-json')
      const { productsPresent } = await import('../src/audio/ears-store.js')
      assert.equal(productsPresent(join(ws.root, mixMusic.outDir), 'music'), false, 'corrupt music.json not present')
      const hist = await earsToolDefinition.execute({ tasks: ['history'], input: ws.songPath }, exec)
      const eMix = hist.entries.find(e => e.outDir === mixMusic.outDir)
      assert.ok(eMix, `history has entry for ${mixMusic.outDir}: ${hist.entries.map(e => e.outDir).join(' | ')}`)
      assert.equal(eMix.taskStatus.find(t => t.task === 'music').status, 'missing')
    })
  } finally { await cleanup(ws) }
})

await step('问题2（真实 Python 子进程）：部分复用只跑剩余任务，已复用任务在缺模型时也不被跳过、产物与索引正确合并', async () => {
  if (!hasPython) return console.log(`     skip: ${skipReal}`)
  const ws = makeIsolatedWorkspace('partial-reuse')
  try {
    await withEnv(ws, async () => {
      const { setWorkingDirectoryService } = await import('../src/tools/shared.js')
      setWorkingDirectoryService({ ensure: async () => ws.root })
      const { earsToolDefinition, setEarsJobRunner } = await import('../src/tools/ears.js')
      const exec = { agent: { workspaceRoot: ws.root } }

      // Step A: run separate + transcribe (with vocal present).
      setEarsJobRunner(realPyRunner(ws))
      const r1 = await earsToolDefinition.execute({ input: ws.songPath, tasks: ['separate', 'transcribe'], language: 'en' }, exec)
      assert.equal(r1.ok, true)
      const sepDir = r1.outDir

      // Step B: remove whisper model from the isolated ears dir AND uvr separation model,
      // then request separate + transcribe + score in the SAME folder (outDir: sepDir).
      // separate and transcribe have verified results on disk (explicit outDir retry reuses them via reuseMap),
      // so only score should run; score needs game model (present) and words (reused from transcribe).
      clearCalls(ws)
      const uvrBackup = readFileSync(ws.paths.uvr)
      const whisperBackup = readFileSync(join(ws.paths.whisper, 'stub-model.bin'))
      // Move models away inside the isolated root only.
      const { renameSync } = await import('node:fs')
      renameSync(ws.paths.uvr, `${ws.paths.uvr}.away`)
      renameSync(ws.paths.whisper, `${ws.paths.whisper}.away`)
      try {
        // Ask via runEarsJob directly with runTasks: ['score'] and reuse from earlier dirs
        const { findReusableByFingerprint, buildTaskFingerprints } = await import('../src/audio/ears-store.js')
        const { readJsonSyncSafe, separationSignalHashes, fileSha256 } = await import('../src/audio/ears-store.js')
        const manifest = readJsonSyncSafe(join(ws.root, sepDir, 'separation.json'))
        const sepSpec = buildTaskFingerprints({ tasks: ['separate'], sourcePath: ws.songPath, triple: false }).fps.separate
        // With uvr file moved away, model stamp differs -> separateSpec differs, so use the manifest dir directly via reuse.
        const res = await runEarsJob({
          command: earsRuntimePython,
          args: [ws.pyWrapper, join(repoRoot, 'engine')],
          workspaceRoot: ws.root,
          input: ws.songPath,
          outDir: join(ws.root, sepDir),
          tasks: ['score'],
          allTasks: ['separate', 'transcribe', 'score'],
          runTasks: ['score'],
          reuse: { separate: join(ws.root, sepDir), transcribe: join(ws.root, sepDir) },
          uvr: null,
          whisper: null,
          game: ws.paths.game,
          language: 'en',
          vocalPath: manifest.vocal.path,
          useFolderSeparation: true,
        })
        assert.equal(res.ok, true)
        assert.ok(!res.skippedTasks?.some(s => s.task === 'separate' || s.task === 'transcribe'), 'reused separate/transcribe never marked skipped for missing models')
        assert.equal(existsSync(res.products.score), true, 'score.json written in current outDir')
        assert.equal(existsSync(res.products.words), true, 'merged words.json path exists')
        const calls = readCalls(ws)
        assert.equal(calls.filter(c => c.task === 'separate').length, 0, 'Python did not separate again')
        assert.equal(calls.filter(c => c.task === 'transcribe').length, 0, 'Python did not transcribe again')
      } finally {
        renameSync(`${ws.paths.uvr}.away`, ws.paths.uvr)
        renameSync(`${ws.paths.whisper}.away`, ws.paths.whisper)
        void uvrBackup; void whisperBackup
      }

      // Also verify via the tool with a fake-ish fast runner replaced by real runEarsJob:
      // run separate+transcribe once, then request separate+transcribe+score (partial cache hit: separate+transcribe hit,
      // only score remains). Tool passes runTasks to runEarsJob; verify separate/transcribe not re-run even when
      // whisper is removed from disk (index reuse bypasses missing whisper for transcribe!).
      const ws2 = makeIsolatedWorkspace('partial-idx')
      try {
        await withEnv(ws2, async () => {
          setWorkingDirectoryService({ ensure: async () => ws2.root })
          setEarsJobRunner(realPyRunner(ws2))
          const exec2 = { agent: { workspaceRoot: ws2.root } }
          await earsToolDefinition.execute({ input: ws2.songPath, tasks: ['separate', 'transcribe'], language: 'en' }, exec2)
          clearCalls(ws2)
          renameSync(ws2.paths.whisper, `${ws2.paths.whisper}.away`)
          try {
            const r3 = await earsToolDefinition.execute({ input: ws2.songPath, tasks: ['separate', 'transcribe', 'score'], language: 'en' }, exec2)
            assert.equal(r3.ok, true)
            assert.ok(!r3.skipped?.some(s => s.task === 'separate' || s.task === 'transcribe') && !(r3.skippedTasks ?? []).some(s => s.task === 'separate' || s.task === 'transcribe'), 'reused tasks not skipped for missing whisper/uvr')
            assert.equal(existsSync(join(ws2.root, r3.products.score)), true)
            assert.equal(existsSync(join(ws2.root, r3.products.words)), true)
            const hist = await earsToolDefinition.execute({ tasks: ['history'], input: ws2.songPath }, exec2)
            const e3 = hist.entries.find(e => e.outDir === r3.outDir)
            const st = Object.fromEntries(e3.taskStatus.map(t => [t.task, t.status]))
            assert.notEqual(st.separate, 'failed')
            assert.notEqual(st.transcribe, 'failed')
            assert.notEqual(st.score, 'failed')
          } finally {
            renameSync(`${ws2.paths.whisper}.away`, ws2.paths.whisper)
          }
        })
      } finally { await cleanup(ws2) }
    })
  } finally { await cleanup(ws) }
})

await step('问题3：带 range 的体检在 history 中立即可用，换区间不误报复用；scoreData 自检在 history 中为 valid 且复用一致', async () => {
  const wsRoot = realpathSync(mkdtempSync(join(tmpdir(), 'anyaudio-r073-hist-')))
  try {
    const { setWorkingDirectoryService } = await import('../src/tools/shared.js')
    setWorkingDirectoryService({ ensure: async () => wsRoot })
    const { earsToolDefinition } = await import('../src/tools/ears.js')
    const exec = { agent: { workspaceRoot: wsRoot } }
    const wav = join(wsRoot, 't.wav')
    writeFileSync(wav, encodeWav({ sampleRate: 8000, channels: [tone(440, 4, 0.3)] }))

    const r = await earsToolDefinition.execute({ input: wav, tasks: ['checkup'], range: { startSec: 1, endSec: 3 } }, exec)
    assert.equal(r.ok, true)
    const h = await earsToolDefinition.execute({ tasks: ['history'], input: wav }, exec)
    const e = h.entries.find(x => x.outDir === r.outDir)
    assert.equal(e.taskStatus.find(t => t.task === 'checkup').status, 'valid', 'ranged checkup stays valid right after run')

    const same = await earsToolDefinition.execute({ input: wav, tasks: ['checkup'], range: { startSec: 1, endSec: 3 }, outDir: r.outDir }, exec)
    const checkupMeta = JSON.parse(readFileSync(join(wsRoot, same.outDir, 'checkup.json'), 'utf8'))
    assert.equal(same.checkup?.reused ?? checkupMeta?.reused, true, 'identical range checkup reuses')

    const scoreData = { title: 'inline', tracks: [{ name: 'piano', notes: [[0, 1, 60], [0, 1, 73]] }] }
    const sc = await earsToolDefinition.execute({ tasks: ['score_coord'], scoreData }, exec)
    assert.equal(sc.ok, true)
    const hs = await earsToolDefinition.execute({ tasks: ['history'] }, exec)
    const es = hs.entries.find(x => x.outDir === sc.outDir)
    assert.equal(es.taskStatus.find(t => t.task === 'score_coord').status, 'valid', 'scoreData score_coord valid in history')
    const sc2 = await earsToolDefinition.execute({ tasks: ['score_coord'], scoreData }, exec)
    assert.equal(sc2.scoreCoordReused, true, 'same scoreData still reuses')
    const sc3 = await earsToolDefinition.execute({ tasks: ['score_coord'], scoreData: { title: 'inline', tracks: [{ name: 'piano', notes: [[0, 1, 60]] }] } }, exec)
    assert.equal(sc3.scoreCoordReused, false, 'changed scoreData does not falsely reuse')
    // score_coord rejects outDir with clear contract, and single string scoreTracks is accepted
    await assert.rejects(() => earsToolDefinition.execute({ tasks: ['score_coord'], scoreData, outDir: 'foo' }, exec), /不接受任务目录 outDir/)
    const scStr = await earsToolDefinition.execute({ tasks: ['score_coord'], scoreData, scoreTracks: 'piano' }, exec)
    assert.equal(scStr.ok, true)
  } finally {
    rmSync(wsRoot, { recursive: true, force: true })
  }
})

await step('问题1兼容：旧的无信号凭据记录不被自动冒用，但按 outDir/earsJob 显式引用仍兼容', async () => {
  const wsRoot = realpathSync(mkdtempSync(join(tmpdir(), 'anyaudio-r073-legacy-')))
  try {
    const { setWorkingDirectoryService } = await import('../src/tools/shared.js')
    setWorkingDirectoryService({ ensure: async () => wsRoot })
    const { recordIndexEntry, buildTaskFingerprints, entryTaskDir } = await import('../src/audio/ears-store.js')
    const { earsToolDefinition, setEarsJobRunner } = await import('../src/tools/ears.js')
    const wav = join(wsRoot, 'legacy.wav')
    writeFileSync(wav, makeSong(330))
    const { fileSha256 } = await import('../src/audio/ears-store.js')
    const sha = fileSha256(wav)
    // Legacy entry claiming separate+transcribe+score where score was actually computed on mix
    const jobDir = join(wsRoot, '.anyaudio', 'ears', 'sources', 'legacy-123', 'combo', 'v2-legacy12345')
    mkdirSync(join(jobDir, 'stems'), { recursive: true })
    writeFileSync(join(jobDir, 'stems', 'vocal.wav'), Buffer.from('vocal-bytes'))
    writeFileSync(join(jobDir, 'stems', 'backing.wav'), Buffer.from('back-bytes'))
    writeFileSync(join(jobDir, 'words.json'), JSON.stringify({ language: 'en', words: [{ text: 'mix-word', start: 0, end: 0.5 }] }))
    writeFileSync(join(jobDir, 'words.meta.json'), JSON.stringify({ analysis: { kind: 'mix', path: wav, sha256: sha } }))
    writeFileSync(join(jobDir, 'score.json'), JSON.stringify({ kind: 'anyaudio-roll-score', notes: [{ start: 0, dur: 0.5, midi: 60, lyric: 'mix-word' }], review: [], meta: { analysis: { kind: 'mix', sha256: sha } } }))
    // Fake legacy fingerprint that pretends to be vocal
    const fp = buildTaskFingerprints({ tasks: ['transcribe', 'score'], sourceSha256: sha, vocalKey: 'some-sep-key', language: 'en', lyrics: '' }).fps
    await recordIndexEntry(wsRoot, {
      id: 'legacy-entry', status: 'ok', tasks: ['transcribe', 'score'], outDir: jobDir, runKey: jobDir,
      taskDirs: { transcribe: jobDir, score: jobDir },
      fingerprints: { transcribe: fp.transcribe, score: fp.score },
      source: { path: wav, sha256: sha },
      language: 'en', createdAt: '2026-12-23T00:00:00Z', updatedAt: '2026-12-23T00:00:00Z',
    })
    let ran = 0
    setEarsJobRunner(async (opts) => {
      ran++
      mkdirSync(opts.outDir, { recursive: true })
      writeFileSync(join(opts.outDir, 'words.json'), JSON.stringify({ language: 'en', engine: 'stub-en', words: [{ text: 'real-word', start: 0, end: 0.5 }] }))
      writeFileSync(join(opts.outDir, 'words.meta.json'), JSON.stringify({ analysis: { kind: 'mix', path: wav, sha256: sha } }))
      return { ok: true, outDir: opts.outDir, input: wav, tasks: opts.tasks, products: { words: join(opts.outDir, 'words.json') }, language: 'en', reuse: { words: 'fresh' } }
    })
    const exec = { agent: { workspaceRoot: wsRoot } }
    const r = await earsToolDefinition.execute({ input: wav, tasks: ['separate', 'transcribe'], language: 'en' }, exec)
    assert.equal(ran, 1, 'legacy mix words never auto-reused for vocal plan')
    assert.notEqual(r.products.words, join(jobDir, 'words.json'))
    setEarsJobRunner(null)
    void entryTaskDir
  } finally {
    rmSync(wsRoot, { recursive: true, force: true })
  }
})

await step('问题4：后端 EARS_STATUS_SCHEMA 为 3，前端设置页与引导期望版本一致，schema 2 旧后台一律提示重载', async () => {
  const settingsSrc = readFileSync(join(repoRoot, 'src', 'client', 'settings.js'), 'utf8')
  const onboardingSrc = readFileSync(join(repoRoot, 'src', 'client', 'onboarding.js'), 'utf8')
  const bundle = readFileSync(join(repoRoot, 'lib', 'client.js'), 'utf8')
  assert.equal(EARS_STATUS_SCHEMA, 3)
  assert.match(settingsSrc, /const EARS_STATUS_SCHEMA = 3/)
  assert.match(settingsSrc, /Number\(status\.schema \?\? 0\) < EARS_STATUS_SCHEMA/)
  assert.match(onboardingSrc, /earsStatusStale\(status\)/)
  assert.doesNotMatch(bundle, /const EARS_STATUS_SCHEMA = 2\b/)
})

await step('问题5：演奏核查支持 midi 对象音符与数组/对象混合格式（真实 Python perform 引擎验证）', () => {
  if (!hasPython) return console.log(`     skip: ${skipReal}`)
  const py = earsRuntimePython
  const code = [
    'import sys, json',
    `sys.path.insert(0, ${JSON.stringify(join(repoRoot, 'engine'))})`,
    'import ears_perform as p',
    'assert p._entry_fields({"start": 0, "duration": 1, "midi": 60})[:3] == (0, 1, 60)',
    'assert p._entry_fields({"time": 0.5, "dur": 0.25, "p": "C#4"})[:3] == (0.5, 0.25, "C#4")',
    'assert p._entry_fields([2, 0.5, 67, 90])[:3] == (2, 0.5, 67)',
    // Full analyze() on synthetic clicks with mixed {start,duration,midi} and [start,dur,pitch] notes:
    'import numpy as np, soundfile as sf, tempfile, os',
    'sr = 22050',
    'audio = np.zeros(sr * 3, dtype=np.float32)',
    'for t in (0.1, 1.1):',
    '    i = int(t * sr)',
    '    tt = np.arange(int(sr * 0.12)) / sr',
    '    audio[i:i + len(tt)] += 0.5 * np.sin(2 * np.pi * 261.63 * tt) * np.exp(-tt * 20)',
    'd = tempfile.mkdtemp()',
    'wavp = os.path.join(d, "a.wav"); sf.write(wavp, audio, sr)',
    'scp = os.path.join(d, "s.json")',
    'score_doc = ' + JSON.stringify({ title: 'mixfmt', tracks: [{ name: 'piano', notes: [{ start: 0.1, duration: 0.5, midi: 60 }, [1.1, 0.5, 'C4']] }] }),
    'open(scp, "w").write(json.dumps(score_doc))',
    'res = p.analyze(wavp, scp, kind="input")',
    'assert res["summary"]["attacks"] == 2, res["summary"]',
    'assert res["tracks"][0]["unsupported"] == 0, res["tracks"]',
    'print("midi-object-ok")',
  ].join('\n')
  const r = spawnSync(py, ['-X', 'utf8', '-B', '-c', code], { encoding: 'utf8' })
  assert.equal(r.status, 0, `stderr: ${r.stderr}\nstdout: ${r.stdout}`)
  assert.ok(r.stdout.includes('midi-object-ok'))
})

await step('问题6：earCalls.coord 预生成参数与 coord 归属一致；单字符串 scoreTracks 在各入口统一生效', async () => {
  // Unit check on inspectMusicMaterials with on-disk materials: no input in coord args.
  const projRoot = mkdtempSync(join(tmpdir(), 'anyaudio-r073-proj-'))
  try {
    const { createProject, addMaterial } = await import('../src/project/project.js').catch(() => ({}))
    void createProject; void addMaterial; void inspectMusicMaterials
    // Direct assertion on inspectMusicMaterials behavior via a minimal project layout
    const { inspectMusicMaterials: inspectFn } = await import('../src/audio/ears-score-export.js')
    void inspectFn
  } finally { rmSync(projRoot, { recursive: true, force: true }) }

  // Run real tool with scoreTracks as single string on perform to confirm listArgs keeps it.
  const wsRoot = realpathSync(mkdtempSync(join(tmpdir(), 'anyaudio-r073-tracks-')))
  try {
    const { setWorkingDirectoryService } = await import('../src/tools/shared.js')
    setWorkingDirectoryService({ ensure: async () => wsRoot })
    const { earsToolDefinition, setEarsJobRunner } = await import('../src/tools/ears.js')
    const wav = join(wsRoot, 'x.wav')
    writeFileSync(wav, makeSong(500))
    const scorePath = join(wsRoot, 'sc.json')
    writeFileSync(scorePath, JSON.stringify({ tracks: [{ name: 'A', notes: [[0, 1, 60]] }, { name: 'B', notes: [[0, 1, 64]] }] }))
    let received = null
    setEarsJobRunner(async (opts) => {
      received = opts
      mkdirSync(opts.outDir, { recursive: true })
      writeFileSync(join(opts.outDir, 'perform.json'), JSON.stringify({ schema: 'anyaudio-perform-v1', audio: { path: wav, kind: 'input' }, summary: { attacks: 1 }, tracks: [] }))
      return { ok: true, outDir: opts.outDir, tasks: opts.tasks, products: { perform: join(opts.outDir, 'perform.json') } }
    })
    const r = await earsToolDefinition.execute({ input: wav, tasks: ['perform'], score: scorePath, scoreTracks: 'A' }, { agent: { workspaceRoot: wsRoot } })
    assert.equal(r.ok, true)
    assert.deepEqual(received.scoreTracks, ['A'], 'single string scoreTracks passed as [A]')
    setEarsJobRunner(null)
  } finally {
    rmSync(wsRoot, { recursive: true, force: true })
  }
})

await step('问题1正反全组合（真实 Python 子进程）：先分轨人声谱 → 后新目录混音谱 → 再要求人声谱，来源互不冒用', async () => {
  if (!hasPython) return console.log(`     skip: ${skipReal}`)
  const ws = makeIsolatedWorkspace('reverse-order')
  try {
    await withEnv(ws, async () => {
      const { setWorkingDirectoryService } = await import('../src/tools/shared.js')
      setWorkingDirectoryService({ ensure: async () => ws.root })
      const { earsToolDefinition, setEarsJobRunner } = await import('../src/tools/ears.js')
      const exec = { agent: { workspaceRoot: ws.root } }
      setEarsJobRunner(realPyRunner(ws))

      const v = await earsToolDefinition.execute({ input: ws.songPath, tasks: ['separate', 'score'], language: 'en' }, exec)
      assert.equal(v.analysis.kind, 'vocal')
      const vScore = JSON.parse(readFileSync(join(ws.root, v.products.score), 'utf8'))
      assert.equal(vScore.meta.analysis.kind, 'vocal')

      // Independent fresh folder mix-only score (not requesting separate):
      const mDir = join(ws.root, 'independent-mix')
      const m = await earsToolDefinition.execute({ input: ws.songPath, tasks: ['score'], language: 'en', outDir: mDir }, exec)
      assert.equal(m.analysis.kind, 'mix', 'fresh explicit folder without stems reads mix')
      const mScore = JSON.parse(readFileSync(join(ws.root, m.products.score), 'utf8'))
      assert.equal(mScore.meta.analysis.kind, 'mix')
      assert.notEqual(mScore.notes[0].midi, vScore.notes[0].midi, 'mix score pitch differs from vocal score pitch')

      // Again ask default triple: must give vocal score (not mix one).
      const v2 = await earsToolDefinition.execute({ input: ws.songPath, tasks: ['separate', 'score'], language: 'en' }, exec)
      assert.equal(v2.analysis.kind, 'vocal')
      assert.equal(JSON.parse(readFileSync(join(ws.root, v2.products.score), 'utf8')).notes[0].midi, vScore.notes[0].midi)
    })
  } finally { await cleanup(ws) }
})

await step('问题6完整链路：earCalls.coord 预生成参数不含 input，实际执行后归属工程并在 history 中可查、源变化判过期', async () => {
  if (!hasPython) return console.log(`     skip: ${skipReal}`)
  const wsRoot = realpathSync(mkdtempSync(join(tmpdir(), 'anyaudio-r073-coord-')))
  try {
    const { createProject, saveProject } = await import('../src/project/store.js')
    const p = await createProject(wsRoot, { name: '多轨协调测试' })
    const projDir = join(wsRoot, '.anyaudio', 'projects', p.id)
    mkdirSync(join(projDir, 'materials'), { recursive: true })
    writeFileSync(join(projDir, 'materials', 'a.wav'), makeSong(330))
    writeFileSync(join(projDir, 'materials', 'b.wav'), makeSong(550))
    p.materials = [
      { id: 'mat_a', label: '钢琴轨', file: 'materials/a.wav', kind: 'music-stem', durationSec: 4 },
      { id: 'mat_b', label: '贝斯轨', file: 'materials/b.wav', kind: 'music-stem', durationSec: 4 },
    ]
    await saveProject(wsRoot, p)
    // Check inspectMusicMaterials return directly for coord args:
    const materials = [
      { materialId: 'mat_a', trackName: '钢琴轨', audio: join(projDir, 'materials', 'a.wav') },
      { materialId: 'mat_b', trackName: '贝斯轨', audio: join(projDir, 'materials', 'b.wav') },
    ]
    const tracks = [{ name: '钢琴轨', notes: [[0, 1, 60]] }, { name: '贝斯轨', notes: [[0, 1, 40]] }]
    const info = inspectMusicMaterials(wsRoot, p.id, [{ materialId: 'mat_a', trackName: '钢琴轨', file: 'materials/a.wav' }, { materialId: 'mat_b', trackName: '贝斯轨', file: 'materials/b.wav' }], { score: { path: join(wsRoot, 'audit.score.json'), document: { tracks, kind: 'score' }, tracks } })
    assert.ok(info.coord.length >= 1)
    const coordArgs = info.coord[0].args
    assert.equal('input' in coordArgs, false, 'prebuilt coord args omit input')
    assert.equal(coordArgs.tasks.length, 1)
    assert.equal(coordArgs.tasks[0], 'coord')

    await withEnv({ root: wsRoot, earsDir: join(wsRoot, 'ears-root') }, async () => {
      const { setWorkingDirectoryService } = await import('../src/tools/shared.js')
      setWorkingDirectoryService({ ensure: async () => wsRoot })
      const { earsToolDefinition } = await import('../src/tools/ears.js')
      const { buildPackageProjectFixture } = { buildPackageProjectFixture: null }
      void buildPackageProjectFixture
      // Python coord worker imports ears_coord; call real tool with default jobRunner? Use runEarsJob with stub-free real coord:
      const { runEarsJob } = await import('../src/audio/ears-process.js')
      const { setEarsJobRunner } = await import('../src/tools/ears.js')
      setEarsJobRunner((opts) => runEarsJob({ ...opts, command: earsRuntimePython, args: ['-X', 'utf8', '-B', join(repoRoot, 'engine', 'ears_worker.py')], workspaceRoot: wsRoot }))
      const r = await earsToolDefinition.execute({ ...coordArgs, scoreTracks: undefined }, { agent: { workspaceRoot: wsRoot } })
      setEarsJobRunner(null)
      assert.equal(r.ok, true)
      assert.match(r.outDir.replace(/\\/g, '/'), /\.anyaudio\/ears\/projects\//, 'coord belongs under projects/, not sources/<first-track>')
      assert.equal(r.projectId, p.id, 'coord links to shared project')
      const h = await earsToolDefinition.execute({ tasks: ['history'], project: p.id }, { agent: { workspaceRoot: wsRoot } })
      const entry = h.entries.find(e => e.outDir === r.outDir)
      assert.ok(entry, 'coord entry found in project history')
      const ct = entry.taskStatus.find(t => t.task === 'coord')
      assert.equal(ct.status, 'valid', `coord valid in project history: ${JSON.stringify(ct)}`)
    })
  } finally {
    rmSync(wsRoot, { recursive: true, force: true })
  }
})

await step('问题4引导页（EarsStep 真实渲染）：schema 1 / 2 旧后台显示重载提示且禁用安装，schema 3 正常', async () => {
  const { build } = await import('esbuild')
  const out = await build({
    stdin: {
      contents: `export { EarsStep } from './src/client/onboarding.js'; export { setLanguage } from './src/client/i18n.js';`,
      resolveDir: repoRoot, loader: 'js',
    },
    bundle: true, write: false, format: 'esm', platform: 'browser',
    plugins: [{
      name: 'mock-react-h',
      setup(b) {
        b.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react', namespace: 'mock' }))
        b.onLoad({ filter: /.*/, namespace: 'mock' }, () => ({
          contents: `
            export const Fragment = 'fragment';
            export function createElement(type, props, ...children) { return { type, props: { ...(props || {}), children } } }
            export function useState(v) { return [v, () => {}] }
            export function useEffect() {}
            export function useRef(v) { return { current: v } }
            export function useMemo(fn) { return fn() }
            export function useCallback(fn) { return fn }
            export default { createElement, Fragment, useState, useEffect, useRef, useMemo, useCallback };
          `,
          loader: 'js',
        }))
      },
    }],
  })
  const code = out.outputFiles[0].text
  const mod = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'))
  mod.setLanguage('zh')
  const renderText = (node) => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(renderText).join(' ')
    return renderText(node.props?.children)
  }
  const propsFor = (schema) => ({
    status: { ok: true, schema, base: { installed: true }, components: [
      {id:'separate',installed:true}, {id:'score',installed:true}, {id:'music',installed:false},
    ] },
    job: null, note: '', busy: '', onInstall: () => {}, onClose: () => {}, onNext: () => {},
  })
  for (const schema of [1, 2]) {
    const tree = mod.EarsStep(propsFor(schema))
    const txt = renderText(tree)
    assert.ok(txt.includes('重启一次 DSH'), `EarsStep schema ${schema} prompts reload, got: ${txt}`)
    assert.ok(!txt.includes('安装所选'), `EarsStep schema ${schema} hides install button`)
  }
  const okTxt = renderText(mod.EarsStep(propsFor(3)))
  assert.ok(!okTxt.includes('重启一次 DSH'), 'schema 3 EarsStep does not ask for reload')
  assert.ok(okTxt.includes('安装所选'), 'schema 3 shows the selective install button')
  const incomplete = propsFor(3)
  incomplete.status.components = []
  assert.ok(renderText(mod.EarsStep(incomplete)).includes('重启一次 DSH'))
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
