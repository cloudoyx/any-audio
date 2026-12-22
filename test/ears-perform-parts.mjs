// Playback check against the parts a project actually authors: multi-pitch
// arrays and drum names in the score (and their coverage ledger), chords and
// drum hits checked in the audio, one stem against its own part, and a take
// whose speed changes gradually.
//
// Run: EARS_TEST_PYTHON=<python with numpy+soundfile> node test/ears-perform-parts.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { exportCoverageLines, scoreRowsForEars } from '../src/audio/ears-score-export.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const python = process.env.EARS_TEST_PYTHON
let passed = 0
let failed = 0

async function step(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${name}\n     ${String(error?.message ?? error).split('\n')[0]}`)
  }
}

const FIXTURE = String.raw`
import json, os, sys
import numpy as np
import soundfile as sf
sys.path.insert(0, os.path.abspath("engine"))
import ears_perform

base = sys.argv[1]
ffmpeg = sys.argv[2]
os.makedirs(base, exist_ok=True)
sr = 22050
hz = lambda m: 440.0 * 2 ** ((m - 69) / 12.0)
out = {}

def write(name, x):
    path = os.path.join(base, name + ".wav")
    sf.write(path, (x / max(1e-9, np.max(np.abs(x))) * 0.84).astype(np.float32), sr, subtype="FLOAT")
    return path

def score(name, doc):
    path = os.path.join(base, name + ".json")
    json.dump(doc, open(path, "w", encoding="utf-8"), ensure_ascii=False)
    return path

def tone(x, t0, dur, midi, amp=0.22):
    i0 = int(t0 * sr)
    seg = int(dur * sr)
    tt = np.arange(min(seg, len(x) - i0)) / sr
    x[i0:i0 + len(tt)] += amp * np.exp(-4.0 * tt) * np.sin(2 * np.pi * hz(midi) * tt)

# --- parsing ledger: multi-pitch arrays, drum names, unsupported reasons ---
ledger_doc = score("ledger", {"title": "ledger", "tracks": [
    {"name": "guitar", "notes": [[0.1, 0.4, [60, 64, 67], 90], [0.6, 0.4, "D4", 80], [1.1, 0.4, ["E3", 52], 80]]},
    {"name": "kit", "drums": True, "notes": [[0.1, 0.2, "kick", 100], [0.35, 0.2, ["snare", "hat-closed"], 90], [0.6, 0.2, "unknown-piece", 80], [0.85, 0.2, [], 80]]},
    {"name": "broken", "notes": [[0.1, 0.4, "zzz", 80], [0.2, -1, 60, 80], ["a", 0.2, 60, 80]]},
]})
loaded = ears_perform.load_score(ledger_doc)
out["ledger"] = {
    "tracks": [{"name": t["name"], "notes": len(t["notes"]), "midis": [n["midi"] for n in t["notes"]]} for t in loaded["tracks"]],
    "reports": loaded["ledger"],
    "attacks": [{"t": a["t"], "tracks": a["tracks"], "midi": a["midi"]} for a in ears_perform.attacks_of([t for t in loaded["tracks"] if t["notes"]])],
}

# --- a chord take: one wrong tone (A3 -> Bb3), one dropped chord tone (F3) ---
beat = 0.5
prog = [[60, 64, 67], [57, 60, 64], [53, 57, 60], [55, 59, 62]]
rows = []
for bar in range(6):
    for k in range(4):
        for midi in prog[bar % 4]:
            rows.append([round((bar * 4 + k) * beat, 3), 0.45, midi, 90])
chord_score = score("chord", {"title": "chord", "tracks": [{"name": "guitar", "notes": rows}]})
chord_audio = {}

def chord_take(changes=None, drop=()):
    x = np.zeros(int(12.8 * sr))
    for t0, dur, midi, _v in rows:
        if (t0, midi) in drop:
            continue
        if changes and (t0, midi) in changes:
            midi = changes[(t0, midi)]
        tone(x, t0 + 0.002, 0.42, midi)
    return write("chord-" + str(len(chord_audio)), x)

for label, changes, drop in (
    ("clean", None, ()),
    ("wrong", {(4.0, 57): 58}, ()),          # A3 should have been Bb3
    ("dropped", None, ((4.0, 53),)),         # root F3 never played
    ("replaced", {(4.0, 53): 52}, ()),       # root played as E3
):
    detail = ears_perform.analyze(chord_take(changes, drop), chord_score, ffmpeg=ffmpeg)
    pitch = [q for q in detail["issues"] if q["kind"] == "pitch"]
    chord_audio[label] = {"summary": detail["summary"], "pitch": pitch, "at4": [q for q in pitch if abs(q["time"] - 4.0) < 0.2]}
out["chord"] = chord_audio

# --- a drum take: kick / snare / hat; one kick replaced by a snare ---
rng = np.random.default_rng(11)
def drum_hit(kind):
    t = np.arange(int(0.25 * sr)) / sr
    noise = rng.standard_normal(len(t))
    if kind == "kick":
        x = np.sin(2 * np.pi * (55 + 90 * np.exp(-30 * t)) * t) * np.exp(-16 * t)
    elif kind == "snare":
        x = noise * np.exp(-24 * t) * 0.8 + np.sin(2 * np.pi * 190 * t) * np.exp(-22 * t) * 0.5
    else:
        x = noise * np.exp(-55 * t)
        x = x - np.convolve(x, np.ones(12) / 12, "same")
    return x / np.max(np.abs(x))

hits = [("kick", 0.5), ("snare", 1.0), ("hat", 1.5), ("kick", 2.0), ("snare", 2.5), ("hat", 3.0), ("kick", 3.5), ("snare", 4.0), ("hat", 4.5), ("kick", 5.0), ("snare", 5.5)]
drum_names = {"kick": "kick", "snare": "snare", "hat": "hat-closed"}
drum_score = score("kit", {"title": "kit", "tracks": [{"name": "kit", "drums": True, "notes": [[t0, 0.1, drum_names[kind], 100] for kind, t0 in hits]}]})
def drum_take(replace=None):
    x = np.zeros(int(6.0 * sr))
    for kind, t0 in hits:
        actual = replace if replace and abs(t0 - 2.0) < 1e-9 else kind
        seg = drum_hit(actual) * 0.6
        i0 = int(t0 * sr)
        x[i0:i0 + len(seg)] += seg
    return write("kit-" + ("wrong" if replace else "clean"), x)

drum_out = {}
for label, replace in (("clean", None), ("wrong", "hat")):
    detail = ears_perform.analyze(drum_take(replace), drum_score, ffmpeg=ffmpeg)
    drum_out[label] = {
        "summary": detail["summary"],
        "issues": [q for q in detail["issues"] if q["kind"] in ("drum", "pitch", "unknown")],
        "track": detail["tracks"][0],
    }
out["drum"] = drum_out

# --- two parts: a mixdown checks attacks of both, each stem checks its own part ---
mel = [(0.2 + i * 0.5, 0.42, m) for i, m in enumerate([64, 67, 72, 67, 64, 60, 64, 67, 69, 72, 67, 64] * 2)]
bass = [(0.2 + i * 1.0, 0.8, m) for i, m in enumerate([48, 43, 45, 41, 48, 43, 45, 41])]
part_doc = score("parts", {"title": "parts", "tracks": [
    {"name": "lead", "notes": [[round(t, 3), round(d, 3), m, 90] for t, d, m in mel]},
    {"name": "bass", "notes": [[round(t, 3), round(d, 3), m, 90] for t, d, m in bass]},
]})
def part_audio(rows):
    x = np.zeros(int(13.5 * sr))
    for t0, dur, midi in rows:
        tone(x, t0, dur, midi)
    return x

mix = write("mix", part_audio(mel) + part_audio(bass))
lead = write("stem-lead", part_audio(mel))
wrong_lead_rows = [list(r) for r in mel]
wrong_lead_rows[5][2] = 63
wrong_lead = write("stem-lead-wrong", part_audio(wrong_lead_rows))
out["parts"] = {
    "mix": (lambda d: {"summary": d["summary"], "tracks": d["tracks"]})(ears_perform.analyze(mix, part_doc, ffmpeg=ffmpeg)),
    "lead": (lambda d: {"summary": d["summary"], "tracks": d["tracks"]})(ears_perform.analyze(lead, part_doc, ffmpeg=ffmpeg, track_names=["lead"])),
    "wrong": (lambda d: {"summary": d["summary"], "issues": [q for q in d["issues"] if q["kind"] == "pitch"]})(ears_perform.analyze(wrong_lead, part_doc, ffmpeg=ffmpeg, track_names=["lead"])),
}
try:
    ears_perform.analyze(lead, part_doc, ffmpeg=ffmpeg, track_names=["missing"])
    out["badTrack"] = None
except ValueError as error:
    out["badTrack"] = str(error)

# --- a take with duration errors, a single late attack, and a gradual drift ---
line = [(0.1 + i * 0.5, 0.42, m) for i, m in enumerate([64, 67, 72, 67, 64, 60, 64, 67, 69, 72, 67, 64] * 2)]
line_score = score("line", {"title": "line", "tracks": [{"name": "line", "notes": [[round(t, 3), d, m, 90] for t, d, m in line]}]})
base_x = np.zeros(int(15.0 * sr))
for t0, dur, midi in line:
    tone(base_x, t0, 0.30, midi)          # written as 0.42s, played only 0.30s
late_x = np.zeros(int(15.0 * sr))
for i, (t0, dur, midi) in enumerate(line):
    tone(late_x, t0 + (0.13 if i == 5 else 0.0), dur, midi)
out["timing"] = {
    "shorter": (lambda d: {"summary": d["summary"], "issues": [q for q in d["issues"] if q["kind"] in ("missing", "pitch", "extra", "unknown")]})(ears_perform.analyze(write("base", base_x), line_score, ffmpeg=ffmpeg)),
    "late": (lambda d: {"summary": d["summary"], "issues": [q for q in d["issues"] if q["kind"] in ("late", "early", "missing", "extra")]})(ears_perform.analyze(write("late", late_x), line_score, ffmpeg=ffmpeg)),
}

drift_rows = [[round(i * 0.5, 4), 0.4, m, 90] for i, m in enumerate([60, 62, 64, 65, 67, 69, 71, 72] * 10)]
drift_score = score("drift", {"title": "drift", "tracks": [{"name": "line", "notes": drift_rows}]})
def drift_take(sign, drop=(), displace=None):
    x = np.zeros(int(55.0 * sr))
    for i, (_t0, _dur, midi, _v) in enumerate(drift_rows):
        if i in drop:
            continue
        when = i * 0.5 + sign * 0.0006 * i * i + (0.03 if sign < 0 else 0.0)
        if displace and i in displace:
            when += displace[i]
        tone(x, when, 0.375, midi)
    return x

out["drift"] = {}
for label, sign, drop, displace in (
    ("slow", 1, (), None),
    ("fast", -1, (), None),
    ("slowDropped", 1, (30, 41), None),
    ("slowLate", 1, (), {40: 0.11}),
    ("fastExtra", -1, (), None),
):
    audio = drift_take(sign, drop, displace)
    if label == "fastExtra":
        tone(audio, 14.32, 0.30, 76)
    detail = ears_perform.analyze(write(label, audio), drift_score, ffmpeg=ffmpeg)
    out["drift"][label] = {
        "summary": detail["summary"],
        "mode": detail["alignment"]["timingMode"],
        "issues": [{"kind": q["kind"], "time": q["time"], "detail": q.get("detail", "")[:90]} for q in detail["issues"]],
    }

print(json.dumps(out, ensure_ascii=False))
`

const work = join(root, '.anyaudio', 'test-perform-parts')
let data = null
if (python && existsSync(python)) {
  data = JSON.parse(execFileSync(python, ['-X', 'utf8', '-B', '-c', FIXTURE, work, 'ffmpeg'], {
    encoding: 'utf8', cwd: root, maxBuffer: 32 * 1024 * 1024,
  }).trim())
}

if (!data) {
  console.log('skip the synthetic checks: set EARS_TEST_PYTHON to a python with numpy and soundfile')
  process.exit(0)
}

await step('multi-pitch arrays, note names and drum names are read; every rejected entry is counted with its reason', async () => {
  const byName = Object.fromEntries(data.ledger.tracks.map((t) => [t.name, t]))
  assert.deepEqual(byName.guitar.midis, [60, 64, 67, 62, 52, 52], 'arrays and note names become individual notes')
  assert.deepEqual(byName.kit.midis, [36, 38, 42], 'drum names map to GM keys; bad names and empty arrays are not notes')
  assert.equal(byName.broken.notes, 0)
  const reports = Object.fromEntries(data.ledger.reports.map((r) => [r.name, r]))
  assert.equal(reports.guitar.raw, 3)
  assert.equal(reports.guitar.coveredNotes, 6)
  assert.equal(reports.guitar.unsupported, 0)
  assert.equal(reports.kit.raw, 4)
  assert.equal(reports.kit.covered, 2)
  assert.equal(reports.kit.coveredNotes, 3)
  assert.equal(reports.kit.unsupported, 2)
  assert.equal(reports.kit.unsupportedReasons['鼓件名不在内置鼓组表里'], 1)
  assert.equal(reports.kit.unsupportedReasons['多音数组为空'], 1)
  assert.equal(reports.broken.raw, 3)
  assert.equal(reports.broken.covered, 0)
  assert.equal(reports.broken.unsupported, 3)
  const starts = data.ledger.attacks.map((a) => a.t)
  assert.ok(starts.includes(0.1) && starts.includes(0.35) && starts.includes(0.6))
  const first = data.ledger.attacks.find((a) => a.t === 0.1)
  assert.deepEqual(first.midi, [36, 60, 64, 67], 'a chord and a drum name starting together are one attack across both tracks')
})

await step('a clean chord take has no pitch or missing findings', async () => {
  const { summary, pitch } = data.chord.clean
  assert.equal(summary.missing, 0)
  assert.equal(summary.pitchIssues, 0)
  assert.equal(summary.extraOnsets, 0)
  assert.equal(pitch.length, 0)
  assert.equal(summary.pitchCovered, summary.attacks - summary.unknown, 'every heard chord attack is pitch-checked')
})

await step('a replaced chord tone names both the lost note and the one that sounds', async () => {
  const hits = data.chord.wrong.at4
  assert.equal(hits.length >= 1, true)
  assert.match(hits[0].detail, /A3/)
  assert.match(hits[0].detail, /没有：Bb/)
  assert.equal(data.chord.wrong.summary.pitchIssues, 1, 'only the changed attack differs')
})

await step('a missing root or a major second moved off its key inside a chord is named', async () => {
  assert.match(data.chord.dropped.at4[0]?.detail ?? '', /缺：F3/)
  assert.match(data.chord.replaced.at4[0]?.detail ?? '', /E3|F3/)
  assert.equal(data.chord.replaced.summary.pitchIssues, 1)
})

await step('a single drum track checks every hit and names a kick replaced by a hat', async () => {
  const clean = data.drum.clean
  assert.equal(clean.summary.missing, 0)
  assert.equal(clean.summary.drumIssues, 0)
  assert.equal(clean.summary.extraOnsets, 0)
  assert.equal(clean.summary.drumCovered, 11)
  assert.equal(clean.summary.pitchCovered, 0, 'drum keys are never checked as pitches')
  assert.match(clean.track.drum, /逐击核对 11 处/)
  const wrong = data.drum.wrong
  assert.equal(wrong.summary.drumIssues, 1)
  assert.equal(wrong.issues.length, 1)
  assert.ok(Math.abs(wrong.issues[0].time - 2.0) < 0.05)
  assert.match(wrong.issues[0].detail, /低频鼓/)
  assert.match(wrong.issues[0].detail, /金属镲片/)
})

await step('a mixdown checks every part\'s attacks without guessing pitch; a stem checks its own part only', async () => {
  const mix = data.parts.mix
  assert.equal(mix.summary.attacks, 24)
  assert.equal(mix.summary.missing, 0)
  assert.equal(mix.summary.pitchCovered, 0, 'no per-note pitch claims on a multi-part mixdown')
  const tracks = Object.fromEntries(mix.tracks.map((r) => [r.name, r]))
  assert.equal(tracks.lead.verdicts.heard, 24)
  assert.equal(tracks.bass.verdicts.heard, 8)
  assert.match(tracks.lead.pitch, /混合核对/)
  const lead = data.parts.lead
  assert.equal(lead.summary.pitchCovered, 24)
  assert.equal(lead.summary.pitchIssues, 0)
  assert.equal(lead.summary.missing, 0)
  assert.equal(lead.tracks[0].name, 'lead')
  assert.match(data.parts.wrong.issues[0].detail, /C4/)
  assert.match(data.badTrack, /missing/)
})

await step('shorter-than-written notes are a duration fact, not missing notes or wrong pitches', async () => {
  const { summary, issues } = data.timing.shorter
  assert.equal(summary.missing, 0)
  assert.equal(summary.pitchIssues, 0)
  assert.equal(summary.extraOnsets, 0)
  assert.equal(issues.length, 0, 'released notes do not leave a second onset')
})

await step('one late attack is reported late at its own place without turning into a missing or wrong pitch', async () => {
  const { summary, issues } = data.timing.late
  assert.equal(summary.late, 1)
  assert.equal(summary.missing, 0)
  assert.equal(summary.pitchIssues, 0)
  assert.equal(issues.filter((q) => q.kind === 'late').length, 1)
  assert.equal(issues.filter((q) => q.kind === 'missing' || q.kind === 'extra').length, 0)
})

await step('a take that gradually slows or speeds is followed by its own measured timing, not reported as many wrong notes', async () => {
  for (const label of ['slow', 'fast']) {
    const { summary, mode } = data.drift[label]
    assert.equal(summary.missing, 0, `${label}: nothing missing`)
    assert.equal(summary.late, 0, `${label}: gradual change is not lateness`)
    assert.equal(summary.early, 0, `${label}: gradual change is not rushing`)
    assert.equal(summary.pitchIssues, 0, `${label}: drift must not become wrong pitches`)
    assert.equal(summary.extraOnsets, 0, `${label}: drift must not become extra hits`)
    assert.ok(summary.unknown <= 1, `${label}: only the attack at the very start may be unknown (got ${summary.unknown})`)
    assert.equal(mode, 'drift')
  }
  const fast = data.drift.fast
  assert.equal(fast.summary.heard, fast.summary.attacks, 'the fast take is heard throughout')
  assert.ok(fast.summary.driftSecPerMinute < 0, 'speeding up has a negative drift rate')
  assert.ok(data.drift.slow.summary.driftSecPerMinute > 0, 'slowing down has a positive drift rate')
})

await step('inside a drifting take a dropped attack stays missing and one displaced attack is late, not drift', async () => {
  const dropped = data.drift.slowDropped
  const missing = dropped.issues.filter((q) => q.kind === 'missing')
  assert.equal(missing.length, 2)
  assert.deepEqual(missing.map((q) => q.time), [15.0, 20.5])
  assert.equal(dropped.summary.late + dropped.summary.early, 0)
  const late = data.drift.slowLate
  const lateIssues = late.issues.filter((q) => q.kind === 'late')
  assert.equal(lateIssues.length, 1, 'the single displaced attack is the only late finding')
  assert.equal(lateIssues[0].time, 20.0)
  assert.equal(late.summary.missing, 0)
  assert.equal(late.summary.pitchIssues, 0)
  const extra = data.drift.fastExtra
  assert.equal(extra.summary.extraOnsets, 1)
  assert.equal(extra.summary.missing, 0)
  assert.equal(extra.issues.filter((q) => q.kind === 'extra').length, 1)
})

await step('export writes packed rows per track and counts every authored entry it could not write with its reason', async () => {
  const compiled = { title: 'export', durationSec: 2, tracks: [
    { name: 'lead', notes: [{ start: 0, duration: 0.5, midi: 60, velocity: 90 }, { start: 0.5, duration: 0.5, midi: 130, velocity: 90 }, { start: -1, duration: 0.5, midi: 62 }, { start: 0.2, duration: 0, midi: 64 }] },
    { name: 'kit', drums: true, notes: [{ start: 0, duration: 0.1, midi: 36, velocity: 100 }, { start: 0.5, duration: 0.1, midi: 38, velocity: 110 }] },
    { name: 'empty', notes: [] },
  ] }
  const doc = scoreRowsForEars(compiled)
  assert.equal(doc.kind, 'anyaudio-score-file-v1')
  assert.equal(doc.tracks.length, 3, 'every authored track is listed, empty ones too')
  assert.deepEqual(doc.tracks[0].notes, [[0, 0.5, 60, 90]])
  assert.equal(doc.tracks[1].drums, true, 'a drum track stays flagged as drums in the packed export')
  assert.equal(doc.tracks[1].notes.length, 2)
  const ledger = doc.exportCoverage
  assert.equal(ledger.raw, 6)
  assert.equal(ledger.written, 3)
  assert.equal(ledger.unsupported, 3)
  const lead = ledger.tracks.find((t) => t.name === 'lead')
  assert.equal(lead.raw, 4)
  assert.equal(lead.covered, 1)
  assert.equal(lead.unsupported, 3)
  assert.equal(Object.keys(lead.unsupportedReasons).length, 3)
  const lines = exportCoverageLines(doc)
  assert.match(lines[0], /原始 6 项，写入 3 项，未支持 3 项/)
  assert.ok(lines.some((line) => /lead/.test(line) && /未支持 3 项/.test(line)))
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
