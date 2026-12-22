// Actual fundamental and octave consistency for a single melodic part.
// Synthetic truth covers normal takes, whole-track octave shifts, isolated
// octave moves at 2.60 s, wrong semitones, gradual timing drift and a bass
// harmonic profile matching the published ABPL measurements. The real project
// bass material and its original score are also tested read-only, unchanged:
// Default preset, 386 notes, staccato notes followed within 125 ms.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scoreRowsForEars } from '../src/audio/ears-score-export.js'
import { performLines, performSummary } from '../src/audio/ears-perform.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const python = process.env.EARS_TEST_PYTHON
const projectRoot = process.env.EARS_REAL_PROJECT_DIR || 'D:/Animation and Sound/.anyaudio/projects/prj_ub4rqahc'
const projectWav = join(projectRoot, 'materials', 'mat_pahfud4e.wav')
const projectScore = join(projectRoot, 'sources', 'mat_pahfud4e.score.json')
const realPairPresent = existsSync(projectWav) && existsSync(projectScore)
const fingerprint = (path) => createHash('sha256').update(readFileSync(path)).digest('hex')
const beforeReal = realPairPresent ? { wav: fingerprint(projectWav), score: fingerprint(projectScore) } : null
let passed = 0
let failed = 0
async function step(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${name}\n     ${String(error?.stack ?? error)}`)
  }
}

const FIXTURE = String.raw`
import json, os, sys
import numpy as np
import soundfile as sf
sys.path.insert(0, os.path.abspath("engine"))
import ears_perform

base, ffmpeg = sys.argv[1], sys.argv[2]
os.makedirs(base, exist_ok=True)
sr = 22050
hz = lambda m: 440.0 * 2 ** ((m - 69) / 12.0)
out = {}

def save(name, x):
    path = os.path.join(base, name + ".wav")
    sf.write(path, (x / max(1e-9, np.max(np.abs(x))) * 0.84).astype(np.float32), sr, subtype="FLOAT")
    return path

def score_doc(name, doc):
    path = os.path.join(base, name + ".json")
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(doc, handle, ensure_ascii=False)
    return path

def add_tone(x, t0, dur, midi, partials=((1, 1.0),), amp=0.25, decay=3.6):
    i0 = int(round(t0 * sr))
    count = min(int(dur * sr), len(x) - i0)
    if count <= 0:
        return
    tt = np.arange(count) / sr
    env = np.exp(-decay * tt)
    for multiple, level in partials:
        x[i0:i0 + count] += amp * level * env * np.sin(2 * np.pi * hz(midi) * multiple * tt)

line_midi = [64, 67, 72, 67, 64, 60, 64, 67, 69, 72, 67, 64] * 2
line_rows = [[round(0.1 + i * 0.5, 3), 0.42, m, 90] for i, m in enumerate(line_midi)]

def line_doc(name, track_extra=None, rows=None):
    track = {"name": "line", "notes": rows if rows is not None else line_rows}
    track.update(track_extra or {})
    return {"title": name, "tracks": [track]}

def pack(detail):
    return {"schema": detail["schema"], "summary": detail["summary"], "issues": detail["issues"], "tracks": detail["tracks"],
            "limits": detail["limits"], "warnings": detail["warnings"], "coverage": detail["coverage"],
            "sourceInfo": detail["sourceInfo"], "score": detail["score"], "audio": detail["audio"],
            "alignment": {"timingMode": detail["alignment"]["timingMode"], "offsetSec": detail["alignment"]["offsetSec"],
                          "driftSecPerMinute": detail["alignment"]["driftSecPerMinute"]}}

def analyze(path, doc, name=None):
    sp = score_doc(name or os.path.basename(path) + ".score", doc)
    return ears_perform.analyze(path, sp, ffmpeg=ffmpeg)

# --- isolated bare line: normal, whole-track and the sixth note at 2.60 s ---
def render_line(midis=None, when=None, partials=((1, 1.0),), decay=3.6):
    x = np.zeros(int(15.2 * sr))
    actual = line_midi if midis is None else midis
    for i, midi in enumerate(actual):
        add_tone(x, (0.1 + i * 0.5) if when is None else when[i], 0.42, midi, partials, decay=decay)
    return x

normal_x = render_line()
normal_path = save("line-normal", normal_x)
out["normal"] = pack(analyze(normal_path, line_doc("line-normal")))
out["localUp"] = pack(analyze(save("line-local-up", render_line([m + 12 if i == 5 else m for i, m in enumerate(line_midi)])), line_doc("line-local-up")))
out["localDown"] = pack(analyze(save("line-local-down", render_line([m - 12 if i == 5 else m for i, m in enumerate(line_midi)])), line_doc("line-local-down")))
out["wholeDown"] = pack(analyze(save("line-whole-down", render_line([m - 12 for m in line_midi])), line_doc("line-whole-down")))
out["wholeUp"] = pack(analyze(save("line-whole-up", render_line([m + 12 for m in line_midi])), line_doc("line-whole-up")))
out["wrongSemitone"] = pack(analyze(save("line-wrong-semitone", render_line([m + 1 if i == 11 else m for i, m in enumerate(line_midi)])), line_doc("line-wrong-semitone")))

# A real instrument's upper partials can exceed its fundamental. Correct pitch
# must not be renamed to the octave above just because one partial dominates.
rich = ((1, 0.28), (2, 1.0), (3, 0.42), (4, 0.16))
out["richNormal"] = pack(analyze(save("line-rich-normal", render_line(partials=rich)), line_doc("line-rich-normal")))
out["richWrong"] = pack(analyze(save("line-rich-wrong", render_line([m + 1 if i == 7 else m for i, m in enumerate(line_midi)], partials=rich)), line_doc("line-rich-wrong")))

# --- gradual timing drift, with the actual pitches still held ---
drift_rows = [[round(i * 0.5, 4), 0.40, m, 90] for i, m in enumerate([60, 62, 64, 65, 67, 69, 71, 72] * 10)]
drift_audio = np.zeros(int(55.0 * sr))
for i, row in enumerate(drift_rows):
    add_tone(drift_audio, i * 0.5 + 0.0006 * i * i, 0.38, row[2], decay=4.5)
drift_doc = {"title": "drift", "tracks": [{"name": "line", "notes": drift_rows}]}
drift_detail = analyze(save("drift", drift_audio), drift_doc)
out["drift"] = pack(drift_detail)

# --- harmonic bass matching the recorded ABPL profile: written -12, strongest
# --- partial at 2*f, real lower fundamental and a third partial at 3*f ---
bass_profile = ((1, 0.35), (2, 1.0), (3, 0.45), (4, 0.12))
bass_written = [43, 45, 48, 50, 52, 55, 57, 60, 62, 64, 60, 57]
bass_rows = [[round(0.16 + i * 0.30, 3), 0.28, m, 90] for i, m in enumerate(bass_written)]
bass_doc = lambda extra=None: {"title": "bass", "tracks": [{"name": "bass", "instrument": "Ample Bass P Lite 4 (ABPL)", "source": "ample-bass-p-lite", **(extra or {}), "notes": bass_rows}]}
bass_audio = np.zeros(int(4.2 * sr))
for i, row in enumerate(bass_rows):
    add_tone(bass_audio, row[0], 0.28, row[2] - 12, bass_profile, amp=0.19, decay=5.0)
bass_path = save("bass-abpl-profile", bass_audio)
out["abplNormal"] = pack(analyze(bass_path, bass_doc()))
out["abplOtherSource"] = pack(analyze(bass_path, bass_doc({"source": "grand-piano"})))
out["abplUnknownSource"] = pack(analyze(bass_path, {"title": "bass-unknown", "tracks": [{"name": "bass", "notes": bass_rows}]}))
out["abplNonDefault"] = pack(analyze(bass_path, bass_doc({"preset": "Jazz Finger"})))
# One bass note sounds at the written octave while the rest keep ABPL's normal
# lower octave: isolated inconsistency despite matching the printed key.
raised = np.zeros(int(4.2 * sr))
for i, row in enumerate(bass_rows):
    actual = row[2] if i == 5 else row[2] - 12
    add_tone(raised, row[0], 0.28, actual, bass_profile, amp=0.19, decay=5.0)
out["abplLocalRaise"] = pack(analyze(save("bass-abpl-local-raise", raised), bass_doc()))
# The opposite real deviation inside the same normal lower-octave habit: one
# note drops a further octave while the others keep ABPL Default's -12.
dropped = np.zeros(int(4.2 * sr))
for i, row in enumerate(bass_rows):
    actual = row[2] - 24 if i == 4 else row[2] - 12
    add_tone(dropped, row[0], 0.28, actual, bass_profile, amp=0.19, decay=5.0)
out["abplLocalDrop"] = pack(analyze(save("bass-abpl-local-drop", dropped), bass_doc()))

# Also a whole harmonic series actually played at written pitch: not a known
# low-octave take and not an octave error.
literal_bass = np.zeros(int(4.2 * sr))
for row in bass_rows:
    add_tone(literal_bass, row[0], 0.28, row[2], bass_profile, amp=0.19, decay=5.0)
out["abplLiteral"] = pack(analyze(save("bass-abpl-literal", literal_bass), bass_doc()))

# --- long 386-note bass regression with the same physical profile ---
written_long = [43,45,48,50,52,55,57,60,62,64,62,60,57,55,52,50,48,45,43,45,48,52,55,57,60,62,64,62,60,57,55,52,50,48,45]
assert len(written_long) == 35
written_long = (written_long * 12)[:386]
long_rows = [[round(0.12 + i * 0.38, 4), 0.34, m, 96] for i, m in enumerate(written_long)]
long_x = np.zeros(int((0.12 + 386 * 0.38 + 0.4) * sr))
for row in long_rows:
    add_tone(long_x, row[0], 0.34, row[2] - 12, bass_profile, amp=0.18, decay=6.0)
long_doc = {"title": "真实贝斯形态386音", "tracks": [{"name": "Bass", "source": "ample-bass-p-lite", "instrument": "Ample Bass P Lite 4 (ABPL)", "notes": long_rows}]}
long_detail = analyze(save("bass-abpl-386", long_x), long_doc)
out["abpl386"] = pack(long_detail)

# --- direct evidence stays unknown when two equal voices or too little signal exist ---
obs = {}
probe_x = np.zeros(int(0.55 * sr))
add_tone(probe_x, 0.03, 0.42, 64, rich)
obs["richExpected"] = ears_perform._fundamental_observation(probe_x, 0.03, 64)
amb = np.zeros(int(0.55 * sr))
add_tone(amb, 0.03, 0.42, 64)
add_tone(amb, 0.03, 0.42, 71)
obs["ambiguous"] = ears_perform._fundamental_observation(amb, 0.03, 64)
quiet = np.zeros(int(0.55 * sr))
obs["silent"] = ears_perform._fundamental_observation(quiet, 0.03, 64)

def short_tone(midi, partials, dur=0.11):
    tt = np.arange(int(dur * sr)) / sr
    return sum(level * np.sin(2 * np.pi * hz(midi) * multiple * tt) for multiple, level in partials)

obs["shortStrongOvertone"] = ears_perform._fundamental_observation(
    short_tone(64, ((1, 0.008), (2, 1.0), (3, 0.4))), 0.0, 64, duration=0.11, next_at=None)
obs["shortRealUp"] = ears_perform._fundamental_observation(
    short_tone(76, ((1, 1.0),)), 0.0, 64, duration=0.11, next_at=None)
obs["shortRealLower"] = ears_perform._fundamental_observation(
    short_tone(59, ((1, 0.08), (2, 1.0), (3, 0.4))), 0.0, 71, duration=0.11, next_at=None)
obs["shortWeakLower"] = ears_perform._fundamental_observation(
    short_tone(59, ((1, 0.05), (2, 1.0), (3, 0.4))), 0.0, 71, duration=0.11, next_at=None)
out["observations"] = obs
out["presetChecks"] = {str(label): ears_perform._is_abpl_default({"source": "ample-bass-p-lite", "preset": value})
                       for label, value in [("Default", "Default"), ("lowercase", "default"), ("chinese", "默认"),
                                            ("empty", ""), ("cut", "Picked Bass"), ("spaced", " Default ")]}

# Optional real-plugin regression: point EARS_REAL_ABPL_WAV at a default-preset
# ABPL render of these written pitches. Skipped when that recording is absent.
real_wav = os.environ.get("EARS_REAL_ABPL_WAV")
if real_wav and os.path.isfile(real_wav):
    real_pitches = [43, 45, 48, 50, 52, 55, 57, 60, 62, 64, 57, 50]
    real_rows = [[round(0.16 + i * 0.46, 3), 0.38, m, 100] for i, m in enumerate(real_pitches)]
    real_doc = {"title": "ABPL默认源真奏", "tracks": [{"name": "Bass", "source": "ample-bass-p-lite", "instrument": "Ample Bass P Lite 4 (ABPL)", "notes": real_rows}]}
    out["realAbpl"] = pack(analyze(os.path.abspath(real_wav), real_doc, "real-abpl"))
real_wav_386 = os.environ.get("EARS_REAL_ABPL_386_WAV")
if real_wav_386 and os.path.isfile(real_wav_386):
    real_386_doc = {"title": "ABPL默认源386音真奏", "tracks": [{"name": "Bass", "source": "ample-bass-p-lite", "instrument": "Ample Bass P Lite 4 (ABPL)", "notes": long_rows}]}
    out["realAbpl386"] = pack(analyze(os.path.abspath(real_wav_386), real_386_doc, "real-abpl-386"))

# Mandatory when this workstation's real project pair is available. The WAV
# and ORIGINAL score are passed straight to analyze; neither is copied over,
# rewritten, transposed or replaced. Only a derived non-default-preset copy of
# the score JSON is written inside this test's temporary folder.
project_wav = os.environ.get("EARS_REAL_PROJECT_WAV", "")
project_score = os.environ.get("EARS_REAL_PROJECT_SCORE", "")
if project_wav and project_score and os.path.isfile(project_wav) and os.path.isfile(project_score):
    original_detail = ears_perform.analyze(project_wav, project_score, ffmpeg=ffmpeg)
    out["projectReal"] = pack(original_detail)
    with open(project_score, encoding="utf-8") as handle:
        original_doc = json.load(handle)
    out["projectOriginalHeader"] = {"preset": original_doc["tracks"][0].get("preset"),
                                    "source": original_doc["tracks"][0].get("source"),
                                    "authoredNotes": len(original_doc["tracks"][0]["notes"]),
                                    "durations": sorted({round(float(row[1]), 3) for row in original_doc["tracks"][0]["notes"]})}
    derived = json.loads(json.dumps(original_doc))
    derived["tracks"][0]["preset"] = "Picked Bass"
    derived_path = os.path.join(base, "project-original-score-nondefault-copy.json")
    with open(derived_path, "w", encoding="utf-8") as handle:
        json.dump(derived, handle, ensure_ascii=False)
    out["projectNonDefault"] = pack(ears_perform.analyze(project_wav, derived_path, ffmpeg=ffmpeg))
print(json.dumps(out, ensure_ascii=False))
`

const work = join(root, '.anyaudio', 'test-pitch-octave')
mkdirSync(work, { recursive: true })
const fixture = join(work, 'run_fixture.py')
writeFileSync(fixture, FIXTURE, 'utf8')
let data = null
if (python && existsSync(python)) {
  data = JSON.parse(execFileSync(python, ['-X', 'utf8', '-B', fixture, work, 'ffmpeg'], {
    encoding: 'utf8', cwd: root, maxBuffer: 48 * 1024 * 1024,
    env: { ...process.env, EARS_REAL_PROJECT_WAV: projectWav, EARS_REAL_PROJECT_SCORE: projectScore },
  }).trim())
}
if (!data) {
  console.log('skip the synthetic checks: set EARS_TEST_PYTHON to a python with numpy and soundfile')
  process.exit(0)
}

const pitchIssues = (value) => value.issues.filter((issue) => issue.kind === 'pitch')
const atTime = (value, seconds) => pitchIssues(value).filter((issue) => Math.abs(issue.time - seconds) < 0.08)

await step('a normal 24-note line is confirmed by actual fundamentals, not only same pitch names', async () => {
  const value = data.normal
  assert.equal(value.summary.pitchIssues, 0)
  assert.equal(value.summary.octaveChecked, 24)
  assert.equal(value.summary.octaveIssues, 0)
  assert.equal(value.summary.octaveStatus, 'normal-literal-octave')
  assert.equal(value.summary.octaveConvention, 'literal-match')
  assert.equal(value.summary.unknown, 0)
  assert.equal(value.tracks[0].octave.observedNotes, 24)
  assert.equal(value.tracks[0].octave.note.includes('同八度'), true)
})

await step('an isolated +12 or -12 move of line note 6 is located at 2.60 s with expected and measured fundamentals', async () => {
  for (const [label, direction] of [['localUp', '高'], ['localDown', '低']]) {
    const value = data[label]
    const found = atTime(value, 2.6)
    assert.equal(found.length, 1, `${label}: exactly one pitch finding at the measured time`)
    const issue = found[0]
    assert.equal(issue.pitchKind, 'octave')
    assert.equal(issue.scope, 'note')
    assert.equal(issue.octaveDeviationSemitones, direction === '高' ? 12 : -12)
    assert.equal(issue.measuredMidi, issue.writtenMidi + issue.octaveDeviationSemitones)
    assert.match(issue.expected, /C4/)
    assert.match(issue.measured, direction === '高' ? /C5/ : /C3/)
    assert.match(issue.detail, new RegExp(`孤立八度偏差`))
    assert.match(issue.detail, /实际基频约/)
    assert.ok(Number.isFinite(issue.measuredHz) && Number.isFinite(issue.expectedHz))
    assert.match(String(issue.source), /未记录/)
    assert.ok(issue.basis)
    assert.equal(value.summary.octaveIssues, 1, `${label}: only one note deviates`)
    assert.equal(value.summary.octaveStatus, 'local-octave-deviation')
    assert.equal(pitchIssues(value).length, 1)
  }
})

await step('whole-track fixed octave shifts are systemic findings, not mistaken for unknown source habits', async () => {
  for (const [label, delta, status] of [['wholeDown', -12, 'whole-track-octave-offset'], ['wholeUp', 12, 'whole-track-octave-offset']]) {
    const value = data[label]
    assert.equal(value.summary.octaveStatus, status)
    assert.equal(value.summary.octaveWholeTrack, true)
    assert.equal(value.summary.octaveConvention, null)
    assert.equal(value.summary.octaveIssues, 1)
    assert.equal(value.summary.octaveAffectedNotes, 24)
    assert.equal(value.summary.pitchIssues, 1)
    assert.equal(value.summary.pitchAffectedNotes, 24)
    assert.equal(value.summary.pitchSystemicFindings, 1)
    assert.equal(value.summary.pitchSystemicNotes, 24)
    assert.equal(pitchIssues(value).length, 1)
    const finding = pitchIssues(value)[0]
    assert.equal(finding.scope, 'track')
    assert.equal(finding.octaveDeviationSemitones, delta)
    assert.equal(finding.affectedNotes, 24)
    assert.equal(finding.affectedTimes.length, 24)
    assert.equal(finding.systemic, true)
    assert.match(finding.detail, /合并为一项整轨发现/)
    assert.match(value.tracks[0].octave.note, /整轨固定/)
    assert.match(value.tracks[0].octave.note, /未自动移调/)
    const text = performLines(value).join('\n')
    assert.match(text, /整轨固定八度/)
    assert.match(text, /共 24 个音合并报告/)
    assert.equal((text.match(/实测 /g) ?? []).length <= 3, true, 'whole-track findings are grouped in the readable report')
  }
})

await step('a real fundamental with a dominant harmonic is normal; a wrong semitone is still named', async () => {
  const normal = data.richNormal
  assert.equal(normal.summary.pitchIssues, 0, 'the strong second partial must not become an octave-up error')
  assert.equal(normal.summary.octaveIssues, 0)
  assert.equal(normal.summary.octaveChecked, 24)
  const wrong = data.richWrong
  assert.equal(pitchIssues(wrong).length, 1)
  const issue = pitchIssues(wrong)[0]
  assert.equal(Math.abs(issue.time - (0.1 + 7 * 0.5)) < 0.08, true)
  assert.equal(issue.pitchKind, 'semitone')
  assert.equal(Math.abs(issue.deltaFromScore), 1)
  assert.match(issue.detail, /相差 \+1 个半音/)
})

await step('gradual timing drift stays a timing fact: all 80 pitches are still confirmed without false octave findings', async () => {
  const value = data.drift
  assert.equal(value.alignment.timingMode, 'drift')
  assert.equal(value.summary.pitchIssues, 0)
  assert.equal(value.summary.octaveIssues, 0)
  assert.ok(value.summary.octaveChecked >= 79, 'the attack at the very start can be unknown; every measured attack is confirmed')
  assert.equal(value.summary.octaveStatus, 'normal-literal-octave')
  assert.equal(value.summary.unknown <= 1, true)
})

await step('ABPL default lower-octave speech is normal only for that exact source, not other sources, unknown metadata or another preset', async () => {
  const known = data.abplNormal
  assert.equal(known.summary.pitchIssues, 0)
  assert.equal(known.summary.octaveIssues, 0)
  assert.equal(known.summary.octaveChecked, 12)
  assert.equal(known.summary.octaveStatus, 'known-normal-lower-octave')
  assert.equal(known.summary.octaveConvention, 'instrument-convention')
  assert.equal(known.sourceInfo.abplDefault, true)
  assert.equal(known.tracks[0].octave.lowerOctaveNotes, 12)
  assert.match(known.tracks[0].octave.note, /ABPL 默认源/)
  assert.match(known.tracks[0].octave.note, /不改音源、不自动移调/)
  const lines = performLines(known).join('\n')
  assert.match(lines, /实际基频与音源/)
  assert.match(lines, /来源 ample-bass-p-lite/)
  assert.match(lines, /一个八度/)
  assert.equal(lines.includes('音高不符（bass）'), false)
  for (const [label, source] of [['abplOtherSource', 'grand-piano'], ['abplUnknownSource', '未记录']]) {
    const value = data[label]
    assert.equal(value.summary.octaveStatus, 'whole-track-octave-offset', label)
    assert.equal(value.summary.pitchIssues, 1, label)
    assert.equal(value.summary.pitchAffectedNotes, 12, label)
    assert.equal(value.summary.octaveAffectedNotes, 12, label)
    assert.equal(value.summary.octaveConvention, null)
    assert.equal(pitchIssues(value).length, 1, label)
    assert.equal(pitchIssues(value)[0].scope, 'track')
    assert.equal(pitchIssues(value)[0].octaveDeviationSemitones, -12)
    assert.equal(pitchIssues(value)[0].affectedNotes, 12)
    assert.equal(pitchIssues(value)[0].source, source)
    assert.match(pitchIssues(value)[0].detail, /不能当成正常|不能按 ABPL 默认源放行/)
    assert.match(value.tracks[0].octave.note, /未自动移调/)
  }
  const otherPreset = data.abplNonDefault
  assert.equal(otherPreset.summary.octaveStatus, 'whole-track-octave-offset')
  assert.equal(otherPreset.summary.octaveWholeTrack, true)
  assert.equal(otherPreset.summary.octaveConvention, null)
  assert.equal(otherPreset.summary.pitchIssues, 1)
  assert.equal(otherPreset.summary.pitchAffectedNotes, 12)
  assert.equal(otherPreset.summary.pitchSystemicFindings, 1)
  assert.equal(otherPreset.summary.octaveIssues, 1)
  assert.equal(otherPreset.summary.octaveAffectedNotes, 12)
  assert.equal(pitchIssues(otherPreset).length, 1)
  assert.equal(pitchIssues(otherPreset)[0].scope, 'track', 'non-default preset must be a systemic whole-track finding, never local wrong notes')
  assert.equal(pitchIssues(otherPreset)[0].affectedNotes, 12)
  assert.equal(otherPreset.sourceInfo.preset, 'Jazz Finger')
  assert.equal(otherPreset.sourceInfo.abplDefault, false)
  assert.match(otherPreset.tracks[0].octave.note, /不是已核实的默认预设/)
  assert.match(pitchIssues(otherPreset)[0].detail, /预设为「Jazz Finger」/)
  assert.equal(data.presetChecks.Default, true)
  assert.equal(data.presetChecks.lowercase, true)
  assert.equal(data.presetChecks.chinese, true)
  assert.equal(data.presetChecks.empty, true)
  assert.equal(data.presetChecks.cut, false)
  assert.equal(data.presetChecks.spaced, true)
})

await step('ABPL literal pitches are also normal, while a single note jumping out of the track habit is located', async () => {
  const literal = data.abplLiteral
  assert.equal(literal.summary.pitchIssues, 0)
  assert.equal(literal.summary.octaveStatus, 'normal-literal-octave')
  assert.equal(literal.summary.octaveChecked, 12)
  const local = data.abplLocalRaise
  assert.equal(local.summary.octaveIssues, 1)
  assert.equal(local.summary.octaveStatus, 'local-octave-deviation')
  assert.equal(local.summary.octaveChecked, 12)
  const t = local.tracks[0].octave
  assert.equal(t.lowerOctaveNotes, 11)
  assert.equal(t.literalNotes, 1)
  const issues = pitchIssues(local)
  assert.equal(issues.length, 1)
  assert.equal(Math.abs(issues[0].time - (0.16 + 5 * 0.30)) < 0.08, true)
  assert.equal(issues[0].scope, 'note')
  assert.equal(issues[0].octaveDeviationSemitones, 12)
  assert.equal(issues[0].baselineDeltaSemitones, -12)
  assert.equal(issues[0].measuredMidi, issues[0].writtenMidi)
  assert.match(issues[0].detail, /孤立八度偏差/)
  assert.match(issues[0].detail, /ABPL 默认源/)
  assert.match(issues[0].detail, /高 1 个八度/)
  assert.equal(issues[0].source, 'ample-bass-p-lite')
  const dropped = data.abplLocalDrop
  assert.equal(dropped.summary.octaveStatus, 'local-octave-deviation')
  assert.equal(dropped.summary.octaveIssues, 1)
  assert.equal(dropped.summary.octaveChecked, 12)
  assert.equal(dropped.tracks[0].octave.lowerOctaveNotes, 11)
  const droppedIssues = pitchIssues(dropped)
  assert.equal(droppedIssues.length, 1)
  assert.equal(Math.abs(droppedIssues[0].time - (0.16 + 4 * 0.30)) < 0.08, true)
  assert.equal(droppedIssues[0].scope, 'note')
  assert.equal(droppedIssues[0].octaveDeviationSemitones, -12)
  assert.equal(droppedIssues[0].deltaFromScore, -24)
  assert.equal(droppedIssues[0].baselineDeltaSemitones, -12)
  assert.equal(droppedIssues[0].measuredMidi, droppedIssues[0].writtenMidi - 24)
  assert.match(droppedIssues[0].detail, /孤立八度偏差/)
  assert.match(droppedIssues[0].detail, /低 1 个八度/)
  assert.equal(droppedIssues[0].source, 'ample-bass-p-lite')
})

await step('386-note ABPL-profile regression confirms every note below the written octave without changing the source', async () => {
  const value = data.abpl386
  assert.equal(value.audio.durationSec > 140, true)
  assert.equal(value.summary.attacks, 386)
  assert.equal(value.summary.pitchCovered, 386)
  assert.equal(value.summary.octaveChecked, 386)
  assert.equal(value.summary.pitchIssues, 0)
  assert.equal(value.summary.octaveIssues, 0)
  assert.equal(value.summary.octaveStatus, 'known-normal-lower-octave')
  assert.equal(value.summary.octaveSource, 'ample-bass-p-lite')
  assert.equal(value.tracks[0].octave.lowerOctaveNotes, 386)
  assert.equal(value.tracks[0].octave.observedNotes, 386)
  assert.equal(value.tracks[0].abplDefault, true)
})

await step('ambiguous fundamentals and silence are reported as insufficient evidence, never guessed', async () => {
  assert.equal(data.observations.richExpected.state, 'observed')
  assert.equal(data.observations.richExpected.measuredMidi, 64)
  assert.match(data.observations.richExpected.basis, /一致|泛音/)
  assert.equal(data.observations.ambiguous.state, 'unknown')
  assert.match(data.observations.ambiguous.reason, /多个强度相近的基频/)
  assert.equal(data.observations.silent.state, 'unknown')
})

await step('short notes with strong overtones keep the real pitch; genuinely weak fundamentals stay unknown rather than becoming octave errors', async () => {
  const shortOvertone = data.observations.shortStrongOvertone
  assert.equal(shortOvertone.state, 'observed')
  assert.equal(shortOvertone.measuredMidi, 64)
  assert.equal(shortOvertone.deltaSemitones, 0)
  assert.match(shortOvertone.basis, /谱面键位一致/)
  const shortUp = data.observations.shortRealUp
  assert.equal(shortUp.state, 'observed')
  assert.equal(shortUp.measuredMidi, 76)
  assert.equal(shortUp.deltaSemitones, 12)
  const shortLower = data.observations.shortRealLower
  assert.equal(shortLower.state, 'observed')
  assert.equal(shortLower.measuredMidi, 59)
  assert.equal(shortLower.deltaSemitones, -12)
  const weak = data.observations.shortWeakLower
  assert.equal(weak.state, 'unknown')
  assert.equal(weak.weakFundamentalAmbiguity, true)
  assert.match(weak.reason, /弱峰|弱基频|证据不足/)
})

if (realPairPresent && data.projectReal) {
  await step('ORIGINAL real project pair read-only: Default is recognized and all 386 heard bass notes are normal ABPL lower-octave speech', async () => {
    const value = data.projectReal
    assert.equal(value.sourceInfo.source, 'ample-bass-p-lite')
    assert.equal(value.sourceInfo.preset, 'Default')
    assert.equal(value.sourceInfo.abplDefault, true)
    assert.equal(value.tracks[0].abplDefault, true)
    assert.equal(data.projectOriginalHeader.preset, 'Default')
    assert.equal(data.projectOriginalHeader.source, 'ample-bass-p-lite')
    assert.equal(data.projectOriginalHeader.authoredNotes, 386)
    assert.equal(value.summary.attacks, 386)
    assert.equal(value.summary.pitchCovered, 386)
    assert.equal(value.summary.pitchIssues, 0)
    assert.equal(value.summary.unknown, 0)
    assert.equal(value.summary.octaveChecked, 386)
    assert.equal(value.summary.octaveIssues, 0)
    assert.equal(value.summary.octaveStatus, 'known-normal-lower-octave')
    assert.equal(value.summary.octaveConvention, 'instrument-convention')
    assert.equal(value.summary.octaveWholeTrack, false)
    assert.equal(value.tracks[0].octave.deltaCounts['-12'], 386)
    assert.equal(value.tracks[0].octave.decisionCounts['ok-baseline'], 386)
    assert.equal(pitchIssues(value).length, 0)
    assert.match(value.tracks[0].octave.note, /ABPL 默认源/)
    assert.match(value.tracks[0].octave.note, /预设 Default/)
    const text = performLines(value).join('\n')
    assert.match(text, /实际基频与音源/)
    assert.match(text, /来源 ample-bass-p-lite；预设 Default/)
    assert.equal(text.includes('音高不符（贝斯'), false)
  })

  await step('same REAL audio with a non-default preset is one systemic whole-track finding, not hundreds of isolated errors', async () => {
    const value = data.projectNonDefault
    assert.equal(value.sourceInfo.preset, 'Picked Bass')
    assert.equal(value.sourceInfo.abplDefault, false)
    assert.equal(value.summary.attacks, 386)
    assert.equal(value.summary.pitchCovered, 386)
    assert.equal(value.summary.octaveChecked, 386)
    assert.equal(value.summary.octaveStatus, 'whole-track-octave-offset')
    assert.equal(value.summary.octaveWholeTrack, true)
    assert.equal(value.summary.octaveConvention, null)
    assert.equal(value.summary.octaveIssues, 1)
    assert.equal(value.summary.octaveAffectedNotes, 386)
    assert.equal(value.summary.pitchIssues, 1)
    assert.equal(value.summary.pitchAffectedNotes, 386)
    assert.equal(value.summary.pitchSystemicFindings, 1)
    assert.equal(value.summary.pitchSystemicNotes, 386)
    assert.equal(value.tracks[0].octave.deltaCounts['-12'], 386)
    assert.equal(value.tracks[0].octave.decisionCounts['differs-octave'], 386)
    const issues = pitchIssues(value)
    assert.equal(issues.length, 1)
    const finding = issues[0]
    assert.equal(finding.scope, 'track')
    assert.equal(finding.pitchKind, 'octave')
    assert.equal(finding.affectedNotes, 386)
    assert.equal(finding.affectedTimes.length, 386)
    assert.equal(finding.systemic, true)
    assert.match(finding.detail, /预设为「Picked Bass」/)
    assert.match(finding.detail, /整轨音区规律，不拆成多个孤立奏错/)
    assert.match(finding.detail, /合并为一项整轨发现/)
    assert.equal(value.tracks[0].pitch.includes('不符 1'), true)
    assert.equal(value.tracks[0].pitch.includes('不符 386'), false)
    assert.match(value.tracks[0].octave.note, /整轨固定八度偏差/)
    assert.match(value.tracks[0].octave.note, /不是已核实的默认预设/)
    const text = performLines(value).join('\n')
    assert.match(text, /音高不符·整轨固定八度（贝斯/)
    assert.match(text, /共 386 个音合并报告/)
    assert.equal(text.includes('孤立八度偏差（贝斯'), false)
    assert.equal((text.match(/音高不符·整轨固定八度/g) ?? []).length, 1)
  })

  await step('the ORIGINAL real WAV and score stayed byte-for-byte unchanged', async () => {
    assert.equal(fingerprint(projectWav), beforeReal.wav)
    assert.equal(fingerprint(projectScore), beforeReal.score)
  })
} else {
  console.log(`skip the original real project pair: not found under ${projectRoot}`)
}

if (data.realAbpl) {
  await step('real default ABPL recording: every heard bass note is confirmed as normal lower-octave speech with source kept', async () => {
    const value = data.realAbpl
    assert.equal(value.summary.attacks, 12)
    assert.equal(value.summary.octaveChecked, 12)
    assert.equal(value.sourceInfo.source, 'ample-bass-p-lite')
    assert.equal(value.sourceInfo.abplDefault, true)
    assert.equal(value.summary.octaveStatus, 'known-normal-lower-octave')
    assert.equal(value.summary.octaveIssues, 0)
    assert.equal(value.summary.pitchIssues, 0)
    assert.equal(value.tracks[0].octave.lowerOctaveNotes, 12)
    assert.match(value.tracks[0].octave.note, /ABPL 默认源/)
    assert.equal(value.tracks[0].octave.deltaCounts['-12'], 12)
  })
} else {
  console.log('skip the optional real ABPL recording: set EARS_REAL_ABPL_WAV to a rendered default-preset bass line')
}

if (data.realAbpl386) {
  await step('real default ABPL 386-note recording: all bass attacks keep the normal lower-octave convention, not 386 errors', async () => {
    const value = data.realAbpl386
    assert.equal(value.summary.attacks, 386)
    assert.equal(value.summary.pitchCovered, 386)
    assert.equal(value.summary.octaveChecked, 386)
    assert.equal(value.summary.octaveStatus, 'known-normal-lower-octave')
    assert.equal(value.summary.octaveSource, 'ample-bass-p-lite')
    assert.equal(value.summary.octaveIssues, 0)
    assert.equal(value.summary.pitchIssues, 0)
    assert.equal(value.tracks[0].octave.lowerOctaveNotes, 386)
    assert.equal(value.tracks[0].octave.deltaCounts['-12'], 386)
    assert.match(value.tracks[0].octave.note, /不改音源、不自动移调/)
  })
} else {
  console.log('skip the optional real ABPL 386-note recording: set EARS_REAL_ABPL_386_WAV to the rendered file')
}

await step('score export preserves source, preset and instrument; source conventions are not guessed from piano or missing fields', async () => {
  const compiled = { title: 'bass export', durationSec: 1, tracks: [
    { name: 'bass', source: 'ample-bass-p-lite', sourceKind: 'vst3', instrument: 'Ample Bass P Lite 4 (ABPL)', program: 33, bank: 0, preset: 'Finger', notes: [{ start: 0.1, duration: 0.4, midi: 43, velocity: 90 }] },
    { name: 'lead', source: 'dexed', instrument: 'synth', notes: [{ start: 0.2, duration: 0.3, midi: 72, velocity: 88 }] },
  ] }
  const doc = scoreRowsForEars(compiled)
  const bass = doc.tracks.find((track) => track.name === 'bass')
  assert.equal(bass.source, 'ample-bass-p-lite')
  assert.equal(bass.sourceKind, 'vst3')
  assert.equal(bass.instrument, 'Ample Bass P Lite 4 (ABPL)')
  assert.equal(bass.preset, 'Finger')
  assert.equal(bass.program, 33)
  assert.equal(bass.bank, 0)
  assert.deepEqual(bass.notes, [[0.1, 0.4, 43, 90]])
  const lead = doc.tracks.find((track) => track.name === 'lead')
  assert.equal(lead.source, 'dexed')
  assert.equal('preset' in lead, false)
  const parsed = JSON.parse(readFileSync(join(work, 'line-normal.wav.score.json'), 'utf8'))
  assert.equal(parsed.tracks[0].name, 'line')
})

await step('readable report shows time, expected, measured and basis for isolated findings and normal ABPL convention', async () => {
  const local = performSummary(data.localDown)
  assert.equal(local.pitchIssues, 1)
  assert.equal(local.octaveIssues, 1)
  assert.equal(local.trackReports[0].octave.status, 'local-octave-deviation')
  const text = performLines(data.localDown).join('\n')
  assert.match(text, /2\.60s 音高不符（line）/)
  assert.match(text, /预期 C4/)
  assert.match(text, /实测 C3/)
  assert.match(text, /孤立八度偏差/)
  assert.match(text, /实际基频/)
  const known = performSummary(data.abplNormal)
  assert.equal(known.octaveStatus, 'known-normal-lower-octave')
  assert.equal(known.octaveConvention, 'instrument-convention')
  assert.equal(known.octaveSource, 'ample-bass-p-lite')
  assert.equal(known.octaveWholeTrack, false)
  assert.equal(known.trackReports[0].octave.lowerOctaveNotes, 12)
})

if (existsSync(work)) rmSync(work, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
