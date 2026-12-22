// Performance and coordination checks against synthetic truth.
//
// The fixtures are generated from a known score, so every verdict has a right
// answer: a clean take must produce no issues, a dropped attack must be reported
// at its own time, a shifted take must be reported as an overall offset rather
// than as hundreds of wrong notes, and a passing tone must never be called a
// clash. Gate: EARS_TEST_PYTHON must point at a python with numpy/soundfile.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EARS_TASKS } from '../src/audio/ears-process.js'
import { coordLines, coordSummary } from '../src/audio/ears-coord.js'
import { earsToolDefinition } from '../src/tools/ears.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const work = join(root, '.anyaudio', 'test-perform-coord')
const python = process.env.EARS_TEST_PYTHON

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

const FIXTURE = String.raw`
import json, os, sys
import numpy as np, soundfile as sf
sys.path.insert(0, os.path.join(os.getcwd(), "engine"))
import ears_perform, ears_coord

base = sys.argv[1]
ffmpeg = sys.argv[2]
os.makedirs(base, exist_ok=True)
sr = 22050
beat = 0.5
prog = [[60, 64, 67], [57, 60, 64], [53, 57, 60], [55, 59, 62]]
notes = []
for bar in range(8):
    for k in range(4):
        t = (bar * 4 + k) * beat
        for midi in prog[bar % 4]:
            notes.append([round(t, 3), round(beat * 0.9, 3), midi, 90])
score = {"title": "synthetic", "tracks": [{"name": "吉他", "notes": notes}]}
score_path = os.path.join(base, "score.score.json")
json.dump(score, open(score_path, "w", encoding="utf-8"), ensure_ascii=False)

hz = lambda m: 440.0 * 2 ** ((m - 69) / 12.0)
n = int(16.5 * sr)

def render(rows, offset=0.0, drop=(), add=(), stretch=0.0):
    x = np.zeros(n)
    for position, (t0, dur, midi, vel) in enumerate(rows):
        if round(t0, 3) in drop:
            continue
        shift = offset + stretch * position
        i0 = int((t0 + shift) * sr)
        seg = int(0.9 * beat * sr)
        tt = np.arange(min(seg, n - i0)) / sr
        x[i0:i0 + len(tt)] += 0.25 * np.exp(-4.0 * tt) * np.sin(2 * np.pi * hz(midi) * tt)
    for t0, midi in add:
        i0 = int((t0 + offset) * sr)
        seg = int(0.35 * sr)
        tt = np.arange(min(seg, n - i0)) / sr
        x[i0:i0 + len(tt)] += 0.25 * np.exp(-4.0 * tt) * np.sin(2 * np.pi * hz(midi) * tt)
    return x / max(1e-9, np.max(np.abs(x))) * 0.85

wrong = [list(row) for row in notes]
for row in wrong:
    if abs(row[0] - 6.0) < 1e-6 and row[2] == 55:
        row[2] = 56

cases = {
    "clean": render(notes),
    "late": render(notes, offset=0.04),
    "missing": render(notes, drop=(5.0,)),
    "extra": render(notes, add=[(6.4, 72)]),
    "wrong": render(wrong),
}

# A short bass line played 5% slower than its score: same notes, wider spacing.
bass_rows = [[round(i * 0.5 + 0.25, 3), 0.38, midi, 90] for i, midi in enumerate([53, 55, 52, 57, 50, 55, 48, 48] * 2)]
bass_score = {"title": "drift", "tracks": [{"name": "bass", "notes": bass_rows}]}
bass_score_path = os.path.join(base, "drift.score.json")
json.dump(bass_score, open(bass_score_path, "w", encoding="utf-8"), ensure_ascii=False)
stretch_samples = render(bass_rows, stretch=0.025)
sf.write(os.path.join(base, "stretch.wav"), stretch_samples.astype(np.float32), sr, subtype="FLOAT")
stretch_detail = ears_perform.analyze(os.path.join(base, "stretch.wav"), bass_score_path, ffmpeg=ffmpeg)
stretch_result = {"summary": stretch_detail["summary"], "issues": stretch_detail["issues"][:6],
                  "offset": stretch_detail["alignment"]["offsetSec"]}
out = {"stretch": stretch_result}
for name, samples in cases.items():
    path = os.path.join(base, name + ".wav")
    sf.write(path, samples.astype(np.float32), sr, subtype="FLOAT")
    detail = ears_perform.analyze(path, score_path, ffmpeg=ffmpeg)
    out[name] = {"summary": detail["summary"], "issues": detail["issues"][:6],
                 "offset": detail["alignment"]["offsetSec"]}

# Coordination: one backing chord bed, four melodies.
dur = 8.0
t = np.arange(int(dur * sr)) / sr
backing = np.zeros_like(t)
for k in range(int(dur / 0.5)):
    i0 = int(k * 0.5 * sr)
    tt = np.arange(min(int(0.45 * sr), len(t) - i0)) / sr
    for midi in (48, 52, 55):
        backing[i0:i0 + len(tt)] += 0.2 * np.exp(-3 * tt) * np.sin(2 * np.pi * hz(midi) * tt)

def melody(rows, shift=0.0):
    x = np.zeros_like(t)
    for start, length, midi in rows:
        i0 = int((start + shift) * sr)
        if i0 >= len(t):
            continue
        tt = np.arange(min(int(length * sr), len(t) - i0)) / sr
        env = np.minimum(1.0, tt / 0.02) * np.minimum(1.0, (len(tt) / sr - tt) / 0.03)
        x[i0:i0 + len(tt)] += 0.35 * env * np.sin(2 * np.pi * hz(midi) * tt)
    return x

good = [(0.0,0.5,64),(0.5,0.5,67),(1.0,0.5,72),(1.5,0.5,67),(2.0,0.5,64),(2.5,0.5,60),(3.0,1.0,64),
        (4.0,0.5,64),(4.5,0.5,67),(5.0,1.0,72),(6.0,0.5,67),(6.5,1.0,64)]
bad = [(s, l, (m + 1 if abs(s - 3.0) < 1e-9 else m)) for s, l, m in good]
passing = good + [(5.5, 0.10, 61)]
coord = {}
for name, rows, shift in (("normal", good, 0.0), ("clash", bad, 0.0), ("passing", passing, 0.0), ("late", good, 0.12)):
    b = backing / max(1e-9, np.max(np.abs(backing))) * 0.5
    m = melody(rows, shift)
    m = m / max(1e-9, np.max(np.abs(m))) * 0.5
    bp = os.path.join(base, name + "-backing.wav")
    mp = os.path.join(base, name + "-vocal.wav")
    sf.write(bp, b.astype(np.float32), sr, subtype="FLOAT")
    sf.write(mp, m.astype(np.float32), sr, subtype="FLOAT")
    detail = ears_coord.analyze([mp, bp], ffmpeg=ffmpeg, labels=["人声", "伴奏"])
    coord[name] = {"summary": detail["summary"], "conflicts": detail["conflicts"][:3],
                   "flagged": detail["timing"]["flaggedWindows"][:3]}

# Two single melodic lines, no chords anywhere: one a minor ninth above the other,
# one a fifth above. The first must be reported, the second must not.
for name, interval in (("singleclash", 13), ("singleclean", 7)):
    low = melody(good) / max(1e-9, np.max(np.abs(melody(good)))) * 0.5
    high_rows = [(s, l, m + interval) for s, l, m in good]
    high = melody(high_rows)
    high = high / max(1e-9, np.max(np.abs(high))) * 0.5
    lo_path = os.path.join(base, name + "-low.wav")
    hi_path = os.path.join(base, name + "-high.wav")
    sf.write(lo_path, low.astype(np.float32), sr, subtype="FLOAT")
    sf.write(hi_path, high.astype(np.float32), sr, subtype="FLOAT")
    detail = ears_coord.analyze([lo_path, hi_path], ffmpeg=ffmpeg, labels=["low", "high"])
    coord[name] = {"summary": detail["summary"], "conflicts": detail["conflicts"][:3],
                   "flagged": detail["timing"]["flaggedWindows"][:3]}
out["coord"] = coord

# Repeated short chord-vs-chord friction: A7 (C#) against Dm7 (C) at each
# guitar attack; a clean counterpart; passing tones, extensions, and a held F/E.
def chords(events, duration=4.0, sustain=5.5, second_harmonic=0.32):
    n = int(duration * sr)
    x = np.zeros(n)
    for t0, length, pitches in events:
        i0 = int(t0 * sr)
        tt = np.arange(min(int(length * sr), n - i0)) / sr
        for midi in pitches:
            x[i0:i0 + len(tt)] += 0.16 * np.minimum(1.0, tt / 0.006) * np.exp(-sustain * tt) * (
                np.sin(2 * np.pi * hz(midi) * tt) + second_harmonic * np.sin(4 * np.pi * hz(midi) * tt))
    return x / max(1e-9, np.max(np.abs(x))) * 0.6

# A7 guitar attacks every 250 ms; Dm7 Rhodes answers on a different subdivision.
# The shared A and E are present in both. C# against C, and E against F, are
# the remaining short frictions: never sustained, no invented overall misalignment.
guitar = [(t, .20, (69, 73, 76, 79)) for t in (0, .25, .5, .75, 1.0, 1.25, 1.5, 1.75)]
rhodes = [(t, .40, (62, 65, 69, 72)) for t in (.005, .75, 1.25, 1.75)]
rep_a = chords(guitar, 3.0, sustain=6.0)
rep_b = chords(rhodes, 3.0, sustain=2.0, second_harmonic=0.15)
# The normal control keeps the same rhythm and timbres with consonant harmony.
normal_a = chords(guitar, 3.0, sustain=6.0)
normal_b = chords(guitar, 3.0, sustain=4.0, second_harmonic=0.15)
# Passing tone: one short D# in the guitar over a held E triad; extension: one F# over D.
passing_events = [(0.0, 1.8, (64, 68, 71)), (.42, .085, (75,))]
extension_events = [(0.0, 1.8, (62, 66, 69)), (.42, .72, (65, 67))]
short_cases = {"repeat": (rep_a, rep_b), "normal": (normal_a, normal_b),
               "passing": (chords(passing_events, 3.0), np.zeros(int(3.0 * sr))),
               "extension": (chords(extension_events, 3.0), np.zeros(int(3.0 * sr)))}
out["short_paths"] = {}
for name, (lead, back) in short_cases.items():
    lp = os.path.join(base, "short-" + name + "-lead.wav")
    bp = os.path.join(base, "short-" + name + "-back.wav")
    sf.write(lp, lead.astype(np.float32), sr, subtype="FLOAT")
    sf.write(bp, back.astype(np.float32), sr, subtype="FLOAT")
    detail = ears_coord.analyze([lp, bp], ffmpeg=ffmpeg, labels=["lead", "back"])
    out["short_" + name] = {"summary": detail["summary"], "shortConflicts": detail["shortConflicts"]}
    out["short_paths"][name] = lp

# A held F over a backing holding E (and a clean counterpart without F).
held_back = chords([(0.0, 1.8, (64, 68, 71))], 3.0)
held_lead = chords([(0.0, 1.8, (64, 68, 71)), (.10, 1.3, (77,))], 3.0)
p_held = os.path.join(base, "held-lead.wav")
p_hb = os.path.join(base, "held-back.wav")
sf.write(p_held, held_lead.astype(np.float32), sr, subtype="FLOAT")
sf.write(p_hb, held_back.astype(np.float32), sr, subtype="FLOAT")
detail = ears_coord.analyze([p_held, p_hb], ffmpeg=ffmpeg, labels=["lead", "back"])
out["held_backed"] = {"summary": detail["summary"], "conflicts": detail["conflicts"]}
clean_lead = chords([(0.0, 1.8, (64, 68, 71))], 3.0)
p_clean = os.path.join(base, "held-clean-lead.wav")
sf.write(p_clean, clean_lead.astype(np.float32), sr, subtype="FLOAT")
detail = ears_coord.analyze([p_clean, p_hb], ffmpeg=ffmpeg, labels=["lead", "back"])
out["held_clean"] = {"summary": detail["summary"], "conflicts": detail["conflicts"]}

# Two voices sounding the SAME chord with different timbres: no cross-voice
# clash. The same chord opening only one new foreign voice must be reported.
def timbre_chord(notes, harmonics, wobble=0.0, duration=2.2):
    n = int(duration * sr)
    x = np.zeros(n)
    for midi in notes:
        tt = np.arange(n) / sr
        env = np.minimum(1.0, tt / 0.02) * np.minimum(1.0, (duration - tt) / 0.05)
        sig = sum(amp * np.sin(2 * np.pi * hz(midi) * h * tt) for h, amp in harmonics)
        if wobble:
            sig = sig * (0.8 + 0.2 * np.sin(2 * np.pi * wobble * tt))
        x += 0.18 * env * sig
    return x / max(1e-9, np.max(np.abs(x))) * 0.65

same_a = timbre_chord((60, 64, 67), ((1, 1.0), (2, 0.4), (3, 0.17), (4, 0.08)))
same_b = timbre_chord((48, 52, 55, 60, 67), ((1, 1.0), (2, 0.18), (3, 0.06)), wobble=4.0)
open_a = timbre_chord((60, 64, 67), ((1, 1.0), (2, 0.4), (3, 0.17)))
open_b = timbre_chord((61, 65, 68), ((1, 1.0), (2, 0.18), (3, 0.06)))
for name, pair in (("same-chord-timbres", (same_a, same_b)), ("foreign-chord", (open_a, open_b))):
    p0 = os.path.join(base, name + "-a.wav")
    p1 = os.path.join(base, name + "-b.wav")
    sf.write(p0, pair[0].astype(np.float32), sr, subtype="FLOAT")
    sf.write(p1, pair[1].astype(np.float32), sr, subtype="FLOAT")
    detail = ears_coord.analyze([p0, p1], ffmpeg=ffmpeg, labels=["电钢", "另一音色"])
    out[name] = {"summary": detail["summary"], "conflicts": detail["conflicts"][:6]}

# Explicit parts: chordal lead, a consonant backing and a conflicting third part.
tri_back = chords([(0.0, 1.4, (62, 67, 71))], 2.2)
tri_third = chords([(0.0, 1.4, (65, 69, 72))], 2.2)
tri_lead = chords([(0.0, 1.4, (64, 68, 71))], 2.2)
paths = []
for name, x in (("lead", tri_lead), ("back", tri_back), ("third", tri_third)):
    p = os.path.join(base, "three-" + name + ".wav")
    sf.write(p, x.astype(np.float32), sr, subtype="FLOAT")
    paths.append(p)
detail = ears_coord.analyze(paths, ffmpeg=ffmpeg, labels=["弦乐", "圆号", "簧片"], lead_index=2)
out["three"] = {"summary": detail["summary"], "sources": detail["sources"], "conflicts": detail["conflicts"], "known": detail["sources"] and len(detail["sources"]) == 3}

# Overtone-rich plucked lead against a clean mild chord, a genuinely clashing
# chord, and a drum groove. Synthetic truth only: no names, scores or projects.
def pluck(events, duration, strings_harmonics=(1.0, 0.62, 0.46, 0.32, 0.50, 0.22, 0.12, 0.08)):
    n = int(duration * sr)
    x = np.zeros(n)
    for t0, length, midi in events:
        i0 = int(t0 * sr)
        tt = np.arange(min(int(length * sr), n - i0)) / sr
        for h, amp in enumerate(strings_harmonics, start=1):
            x[i0:i0 + len(tt)] += amp * np.exp(-(3.0 + h * 1.9) * tt) * np.sin(2 * np.pi * hz(midi) * h * tt)
    return x / max(1e-9, np.max(np.abs(x))) * 0.55

def soft_keys(events, duration, amp=0.11, decay=2.4):
    n = int(duration * sr)
    x = np.zeros(n)
    for t0, length, pitches in events:
        i0 = int(t0 * sr)
        tt = np.arange(min(int(length * sr), n - i0)) / sr
        for midi in pitches:
            x[i0:i0 + len(tt)] += amp * np.minimum(1.0, tt / 0.015) * np.exp(-decay * tt) * (
                np.sin(2 * np.pi * hz(midi) * tt) + 0.16 * np.sin(4 * np.pi * hz(midi) * tt))
    return x / max(1e-9, np.max(np.abs(x))) * 0.42

rich_dur = 5.5
# Long E5 then D5: bright plucked sounds whose upper harmonics outweigh the
# fundamental; the old tracker locks onto their 3rd, 4th or 5th partial.
rich_lead = pluck([(0.25, 0.85, 76), (1.25, 0.80, 74), (2.35, 0.80, 76), (3.45, 1.05, 76)], rich_dur,
                  strings_harmonics=(0.13, 0.27, 0.65, 0.45, 1.0, 0.5, 0.35, 0.2, 0.1, 0.05))
# Safe E minor bed (E3 G3 B3 G4 E4). Its last chord adds a held real F4 under
# the lead's E5: a genuine minor-second cross-voice tension.
rich_back = soft_keys([(0.0, 3.38, (52, 55, 59, 64, 67)), (3.40, 2.05, (52, 53, 59, 64, 67))], rich_dur)
# A genuinely clashing flat-2nd bed under E5: F4 in the backing plus A-s and C
# are really sounding -> must stay reported, not renamed or dropped away.
clash_back = soft_keys([(0.0, 4.9, (53, 60, 64, 68))], rich_dur)
# The identical plucked lead, plus an independent high G5 over a safe bed.
high_voice = soft_keys([(0.42, 0.8, (79,)), (1.40, 0.8, (79,)), (2.40, 0.8, (79,))], rich_dur)
# Noise-based percussion, not pitched drums: each hit is a decaying broadband
# click with a strong shell resonance that a naive FFT sees as F2/G#2 etc.
rng = np.random.default_rng(731)
def snare(duration, hits, offset=0.0):
    n = int(duration * sr)
    x = np.zeros(n)
    for k in range(hits):
        i0 = int((offset + k * 0.30) * sr)
        if i0 >= n:
            break
        m = min(int(0.16 * sr), n - i0)
        tt = np.arange(m) / sr
        noise = rng.normal(size=m)
        broadband = 0.42 * noise * np.exp(-tt * 36.0)
        shell = 0.26 * np.exp(-tt * 45.0) * (np.sin(2*np.pi*87.31*tt) + 0.6*np.sin(2*np.pi*103.8*tt) + 0.4*np.sin(2*np.pi*130.8*tt))
        x[i0:i0 + m] += broadband + shell
    return x / max(1e-9, np.max(np.abs(x))) * 0.7
# A regular, melody-like click pattern (1.2 s apart over six seconds) is
# different from a fast syncopated drum groove: a constant 200 ms lag is then
# unambiguous. Half the hits are later inside 4 s windows, the rhythm counts.
def click_track(duration, hits, first=0.45, spacing=1.10, shell=0.0):
    n = int(duration * sr)
    x = np.zeros(n)
    for k in range(hits):
        i0 = int((first + k * spacing) * sr)
        if i0 >= n:
            break
        m = min(int(0.14 * sr), n - i0)
        tt = np.arange(m) / sr
        noise = rng.normal(size=m)
        x[i0:i0 + m] += 0.5 * noise * np.exp(-tt * 38.0)
        if shell:
            x[i0:i0 + m] += shell * np.exp(-tt * 48.0) * (np.sin(2*np.pi*87.31*tt) + 0.6*np.sin(2*np.pi*103.8*tt))
    return x / max(1e-9, np.max(np.abs(x))) * 0.75
click_clean = click_track(6.0, 5)
click_late = click_track(6.0, 5, first=0.65)
shell_track = click_track(rich_dur, 8, first=0.34, spacing=0.42, shell=0.8)
drum_bed = soft_keys([(0.0, 4.8, (48, 55, 60, 64))], rich_dur) * 0.6
# Two meanings in one stem: a pitched chord followed by an actual drummer's
# shell/noise hits. Only a single built stem can be supplied as a percussive
# role in the tool today, so the stems stay clearly labelled and independent.
drum_dur = 2.0
drum_over_lead = pluck([(0.0, 2.0, 64)], drum_dur)
drum_over_back = soft_keys([(0.0, 1.8, (48, 55, 60))], drum_dur) + 0.38 * snare(drum_dur, 6)[:int(drum_dur * sr)]
# A quiet Rhodes-style chord whose E4 is real but softer than the lead's
# overtones: the E is an independent chord voice, never discard it just
# because it forms a twelfth with some quiet pitch in the lead's track.
quiet_dur = 3.4
quiet_lead = pluck([(0.30, 0.95, 65)], quiet_dur, strings_harmonics=(0.9, 0.52, 0.44, 0.24, 0.15, 0.08))
# Add a quieter A4 string: its third harmonic E is near the real Rhodes E an octave up.
quiet_lead = quiet_lead + 0.22 * pluck([(0.30, 0.95, 69)], quiet_dur, strings_harmonics=(0.9, 0.50, 0.32, 0.12, 0.08))
quiet_back = soft_keys([(0.0, 3.2, (60, 64, 67))], quiet_dur, amp=0.055, decay=0.8)
# A rhythmically strummed multi-string chord: real six-note AM7 groups repeated
# every 0.30 s. It must stay an ordinary pitched backing, not become percussion
# just because it is short and rhythmic.
strum_dur = 2.6
strum_events = []
for k in range(8):
    chord_t0 = 0.08 + 0.30 * k
    for delay, midi in zip((0.0, 0.014, 0.028, 0.043, 0.056, 0.070), (45, 52, 57, 60, 64, 69)):
        strum_events.append((chord_t0 + delay, 0.27, midi))
strum_track = pluck(strum_events, strum_dur, strings_harmonics=(0.8, 0.34, 0.18, 0.08))
strum_lead = pluck([(0.06, 0.55, 57), (0.96, 0.55, 60), (1.86, 0.55, 64)], strum_dur, strings_harmonics=(0.85, 0.3, 0.12))
for name, a, b, lab, d in (
    ("rich-safe", rich_lead, rich_back, ["主奏吉他", "电钢"], rich_dur),
    ("rich-clash", rich_lead, clash_back, ["主奏吉他", "电钢"], rich_dur),
    ("high-voice", rich_lead, rich_back + high_voice, ["主奏吉他", "电钢+高音钟琴"], rich_dur),
    ("drums-clean", click_clean, click_clean, ["点击主奏", "同节奏鼓组"], 6.0),
    ("drums-late", click_clean, click_late, ["主奏吉他", "鼓组"], 6.0),
    ("shell-only", shell_track, np.zeros(int(rich_dur * sr)), ["鼓组", "静音"], rich_dur),
    ("drums-over-chord", drum_over_lead, drum_over_back, ["主奏吉他", "电钢+鼓组"], drum_dur),
    ("chord-tone-survives", quiet_lead, quiet_back, ["主奏吉他", "电钢和弦"], quiet_dur),
    ("strum-pitched", strum_lead, strum_track, ["主奏吉他", "节奏扫弦"], strum_dur),
):
    pa = os.path.join(base, name + "-a.wav")
    pb = os.path.join(base, name + "-b.wav")
    sf.write(pa, a[:int(d * sr)].astype(np.float32), sr, subtype="FLOAT")
    sf.write(pb, b[:int(d * sr)].astype(np.float32), sr, subtype="FLOAT")
    r = ears_coord.analyze([pa, pb], ffmpeg=ffmpeg, labels=lab)
    out["over_" + name.replace("-", "_")] = {"summary": r["summary"], "conflicts": r["conflicts"][:10], "short": r["shortConflicts"][:5], "roles": r.get("partRoles"), "corrections": r.get("harmonicCorrections")[:12], "excluded": r.get("excludedHarmonicTones"), "flagged": r["timing"]["flaggedWindows"][:4], "lag": {n: {"median": t["medianLagSec"], "verdict": t["verdict"]} for n, t in r["timing"]["pairs"].items()}}
# A brief tonal synth entrance inside a mostly silent stem. Its whole-file
# occupancy is low and its spectrum is mildly noisy, but the sounding part is
# stable and tonal. Broadband sparse hits over the same long span stay drums.
sparse_dur = 14.0
sparse_rng = np.random.default_rng(173)
sparse_synth_audio = np.zeros(int(sparse_dur * sr))
for i, midi in enumerate((60, 64, 67, 72, 64, 62, 60, 59, 60, 62)):
    i0 = int((3.0 + i * 0.24) * sr)
    tt = np.arange(min(int(0.19 * sr), len(sparse_synth_audio) - i0)) / sr
    env = np.minimum(1.0, tt / 0.01) * np.exp(-1.8 * tt)
    tone = sum(amp * np.sin(2 * np.pi * hz(midi) * h * tt)
               for h, amp in ((1, 1.0), (2, 0.55), (3, 0.4), (4, 0.3), (5, 0.25), (6, 0.16), (7, 0.12), (8, 0.08)))
    sparse_synth_audio[i0:i0 + len(tt)] += env * (tone + 0.18 * sparse_rng.normal(size=len(tt)))
sparse_synth_audio = sparse_synth_audio / max(1e-9, np.max(np.abs(sparse_synth_audio))) * 0.5
sparse_drums_audio = click_track(sparse_dur, 20, first=0.20, spacing=0.68)
sparse_clear_audio = np.zeros_like(sparse_synth_audio)
for k, midi in enumerate((64, 67, 72, 67, 64, 60, 62, 64, 60, 64, 67, 72, 67, 64, 60, 62, 64, 60, 64, 67, 72, 67, 64, 60)):
    i0 = int((6.0 + k * 0.31) * sr)
    tt = np.arange(min(int(0.26 * sr), len(sparse_clear_audio) - i0)) / sr
    env = np.minimum(1.0, tt / 0.015) * np.minimum(1.0, (0.26 - tt) / 0.03)
    sparse_clear_audio[i0:i0 + len(tt)] += 0.3 * env * np.sin(2 * np.pi * hz(midi) * tt)
sparse_clear_audio = sparse_clear_audio / max(1e-9, np.max(np.abs(sparse_clear_audio))) * 0.5
sparse_paths = []
for stem, signal in (("clear", sparse_clear_audio), ("synth", sparse_synth_audio), ("drums", sparse_drums_audio), ("silence", np.zeros_like(sparse_synth_audio))):
    stem_path = os.path.join(base, "sparse-" + stem + ".wav")
    sf.write(stem_path, signal.astype(np.float32), sr, subtype="FLOAT")
    sparse_paths.append(stem_path)
sparse_detail = ears_coord.analyze(sparse_paths[:3], ffmpeg=ffmpeg, labels=["清晰主奏", "稀疏合成", "稀疏鼓组"])
out["sparse_roles"] = {"summary": sparse_detail["summary"], "sources": sparse_detail["sources"],
                       "parts": sparse_detail["parts"], "roles": sparse_detail.get("partRoles"),
                       "short": sparse_detail.get("shortConflictParts"), "conflicts": sparse_detail["conflicts"][:3]}
silence_detail = ears_coord.analyze([sparse_paths[1], sparse_paths[2], sparse_paths[3]], ffmpeg=ffmpeg, labels=["稀疏合成", "稀疏鼓组", "静音"])
out["sparse_silence"] = {"summary": silence_detail["summary"], "roles": silence_detail.get("partRoles"),
                         "short": silence_detail.get("shortConflictParts")}
print(json.dumps(out, ensure_ascii=False))
`

const results = python && existsSync(python)
  ? JSON.parse(execFileSync(python, ['-X', 'utf8', '-B', '-c', FIXTURE, work, 'ffmpeg'], {
    encoding: 'utf8', cwd: root, maxBuffer: 32 * 1024 * 1024,
  }))
  : null

await step('the tool lists perform and coord and keeps the old defaults', async () => {
  const tasks = earsToolDefinition.parameters.properties.tasks.items.enum
  assert.ok(tasks.includes('perform') && tasks.includes('coord'))
  assert.ok(EARS_TASKS.includes('perform') && EARS_TASKS.includes('coord'))
  assert.ok(earsToolDefinition.parameters.properties.score, 'perform needs a score parameter')
  assert.ok(earsToolDefinition.parameters.properties.sources, 'coord needs sources')
})

if (!results) {
  console.log('skip the synthetic checks: set EARS_TEST_PYTHON to a python with numpy and soundfile')
} else {
  await step('a clean take has no issues and a start it cannot judge', async () => {
    const { summary, issues } = results.clean
    assert.equal(summary.missing, 0, 'nothing may be called missing')
    assert.equal(summary.pitchIssues, 0, 'nothing may be called a wrong pitch')
    assert.equal(summary.extraOnsets, 0, 'nothing may be called extra')
    assert.equal(summary.unknown, 1, 'the first attack has no earlier frame')
    assert.match(issues[0].detail, /音频开头/)
  })

  await step('a take shifted 40 ms is reported as an overall offset, not as wrong notes', async () => {
    const { summary, offset } = results.late
    assert.ok(Math.abs(offset - 0.04) < 0.02, `offset ${offset} should be about 0.04`)
    assert.equal(summary.missing, 0)
    assert.equal(summary.late, 0, 'a uniform shift is not thousands of late notes')
  })

  await step('a dropped attack is reported at its own time', async () => {
    const { issues } = results.missing
    const missing = issues.filter((row) => row.kind === 'missing')
    assert.equal(missing.length, 1)
    assert.ok(Math.abs(missing[0].time - 5.0) < 0.02, `reported at ${missing[0].time}`)
    assert.match(missing[0].detail, /应当在这里起音/)
  })

  await step('an onset with no score behind it is reported as extra', async () => {
    const { summary, issues } = results.extra
    assert.equal(summary.extraOnsets, 1)
    const extra = issues.find((row) => row.kind === 'extra')
    assert.ok(Math.abs(extra.time - 6.4) < 0.06, `reported at ${extra.time}`)
  })

  await step('a wrong note is reported with both what is missing and what sounds', async () => {
    const { issues } = results.wrong
    const pitch = issues.find((row) => row.kind === 'pitch' && Math.abs(row.time - 6.0) < 0.1)
    assert.ok(pitch, 'the changed note must be reported')
    assert.match(pitch.detail, /缺：G/)
    assert.match(pitch.detail, /没有：Ab/)
  })

  await step('a take 5% slower is a tempo, not sixteen wrong notes', async () => {
    const { summary, offset, issues } = results.stretch
    assert.ok(summary.missing === 0, `nothing may be missing (${summary.missing})`)
    assert.equal(summary.pitchIssues, 0, 'the pitches are right, only the spacing differs')
    assert.ok(Math.abs(summary.tempoRatio - 1.05) < 0.02, `ratio ${summary.tempoRatio}`)
    assert.ok(Math.abs(offset) < 0.15, `offset ${offset} should be small`)
    assert.ok(issues.some((row) => row.kind === 'tempo'), 'the tempo difference is stated')
  })

  await step('two parts in time and in key report nothing', async () => {
    const { summary } = results.coord.normal
    assert.equal(summary.conflicts, 0)
    assert.equal(summary.misalignedWindows, 0)
    assert.ok(Math.abs(summary.medianLagSec) < 0.05)
  })

  await step('a held clash is reported with its lead note and backing tones', async () => {
    const { summary, conflicts } = results.coord.clash
    assert.equal(summary.conflicts, 1)
    assert.equal(conflicts[0].leadNote.startsWith('F'), true)
    assert.ok(conflicts[0].backingTones.includes('C'))
    assert.ok(Math.abs(conflicts[0].time - 3.0) < 0.15)
  })

  await step('a short passing tone is not a clash', async () => {
    const { summary } = results.coord.passing
    assert.equal(summary.conflicts, 0)
  })

  await step('a single line a minor ninth above another single line is reported', async () => {
    const { summary, conflicts } = results.coord.singleclash
    assert.ok(summary.conflicts >= 6, `expected repeated clashes, got ${summary.conflicts}`)
    assert.ok(conflicts.every((row) => row.relation === 'single'), 'the relation is single against single')
    assert.ok(conflicts[0].backingTones.length === 1)
  })

  await step('two single lines a fifth apart are not a clash', async () => {
    assert.equal(results.coord.singleclean.summary.conflicts, 0)
  })

  await step('a part 120 ms behind is reported as misaligned windows', async () => {
    const { summary, flagged } = results.coord.late
    assert.ok(summary.misalignedWindows >= 2)
    assert.ok(Math.abs(summary.medianLagSec - 0.12) < 0.05, `median lag ${summary.medianLagSec}`)
    assert.ok(flagged.length >= 2)
  })

  await step('repeated short chord-tone clashes are located, not called sustained', async () => {
    const { summary, shortConflicts } = results.short_repeat
    assert.ok(summary.repeatedShortSeries >= 1, `series ${summary.repeatedShortSeries}`)
    assert.ok(summary.repeatedShortOccurrences >= 2, `occurrences ${summary.repeatedShortOccurrences}`)
    assert.equal(summary.conflicts, 0, 'short frictions must not be counted as sustained clashes')
    assert.equal(summary.misalignedWindows, 0, 'different subdivisions are not a measured lag')
    assert.ok(shortConflicts.every((row) => row.leadPitchClass === 'C#' || row.leadPitchClass === 'E'))
    const pair = shortConflicts.find((row) => row.leadPitchClass === 'C#' && row.backingPitchClass === 'C')
    assert.ok(pair, `C# against C must be located: ${JSON.stringify(shortConflicts.map((row) => [row.leadPitchClass, row.backingPitchClass]))}`)
    assert.ok(pair.count >= 2)
    assert.ok(pair.occurrences[0].time >= 0.0 && pair.occurrences[0].time < 0.15, `first clash at ${pair.occurrences[0].time}`)
    assert.ok(pair.occurrences.some((row) => row.time > 0.70 && row.time < 0.90), 'the later chord window repeats the C#/C friction')
    assert.ok(pair.occurrences.every((row) => row.durationSec > 0.04 && row.durationSec <= 0.30 && row.endSec > row.time))
    assert.equal(pair.leadPart, 'lead')
    assert.equal(pair.backingPart, 'back')
    assert.ok(pair.totalClashSec < pair.durationSec, 'summed friction time is shorter than the whole span')
  })

  await step('a normal consonant multi-tone part produces no conflicts or misalignment', async () => {
    const { summary } = results.short_normal
    assert.equal(summary.repeatedShortSeries, 0, 'no short series in the control')
    assert.equal(summary.conflicts, 0)
    assert.equal(summary.misalignedWindows, 0)
    assert.ok(summary.medianLagSec === null || Math.abs(summary.medianLagSec) < 0.02)
  })

  await step('one short passing tone or a lone extension is not a repeated clash', async () => {
    for (const name of ['passing', 'extension']) {
      const { summary } = results['short_' + name]
      assert.equal(summary.conflicts, 0, name)
      assert.equal(summary.repeatedShortSeries, 0, `${name}: ${JSON.stringify(results['short_' + name].shortConflicts)}`)
    }
  })

  await step('same chord in two timbres is a clean control; a different chord with foreign tones is not', async () => {
    const clean = results['same-chord-timbres']
    assert.equal(clean.summary.conflicts, 0, JSON.stringify(clean.conflicts))
    assert.equal(clean.summary.repeatedShortSeries, 0)
    assert.equal(clean.summary.misalignedWindows, 0)
    const foreign = results['foreign-chord']
    assert.ok(foreign.summary.conflicts >= 1, 'Cmaj against Db major must surface the real semitone/tritone')
    assert.ok(foreign.conflicts.some((row) => ['C', 'G'].includes(row.leadNote.replace(/\d/, '')) && row.sharedWithOtherVoice === false))
    assert.equal(foreign.summary.repeatedShortSeries, 0)
    assert.equal(foreign.summary.misalignedWindows, 0)
  })

  await step('a held harsh tone is still reported as a sustained clash', async () => {
    const { summary, conflicts } = results.held_backed
    assert.ok(summary.conflicts >= 1, `held conflicts ${summary.conflicts}`)
    assert.ok(conflicts.some((row) => row.leadNote.startsWith('F') && row.backingTones.includes('E')))
    assert.equal(results.held_clean.summary.conflicts, 0, 'the same chord without F is clean')
  })

  await step('three explicit parts keep their roles, names and lead index', async () => {
    const { summary, sources, conflicts } = results.three
    assert.equal(summary.lead, '簧片')
    assert.deepEqual(summary.sources, ['弦乐', '圆号', '簧片'])
    assert.equal(sources.find((row) => row.label === '簧片').role, 'lead')
    assert.deepEqual(summary.timingByPart && Object.keys(summary.timingByPart).sort(), ['圆号', '弦乐'])
    assert.ok(summary.conflicts >= 1)
    assert.ok(conflicts.some((row) => row.backingTones.includes('B') && row.backingParts.includes('圆号')),
      'the actual backing carrier is named, not left blank')
  })

  await step('a bright plucked lead is read at its real fundamental over a safe chord, with no invented clashes or misalignment', async () => {
    const { summary, conflicts, corrections } = results.over_rich_safe
    assert.equal(summary.conflicts, 0, JSON.stringify(conflicts))
    assert.equal(summary.resolvedDissonance, 0)
    assert.equal(summary.repeatedShortSeries, 0)
    assert.equal(summary.misalignedWindows, 0)
    assert.ok(summary.harmonicCorrected >= 4, `overtone readings corrected: ${summary.harmonicCorrected}`)
    assert.ok(corrections.some((row) => row.reportedNote === 'G#7' && row.fundamentalNote === 'E5' && row.harmonic === 5),
      'the fifth overtone is named back to the E5 fundamental')
    assert.ok(corrections.some((row) => row.reportedNote === 'B6' && row.fundamentalNote === 'E5'),
      'the following overtone fragment is not re-reported as a separate high note')
  })

  await step('a real tense bed under a plucked lead is still reported, never excused as an overtone', async () => {
    const { summary, conflicts, corrections } = results.over_rich_clash
    assert.ok(summary.conflicts >= 1, 'a genuinely clashing backing still clashes')
    assert.ok(conflicts.some((row) => row.leadNote === 'D5' && Array.isArray(row.backingTones)),
      `real D5 conflict kept: ${JSON.stringify(conflicts)}`)
    assert.ok(corrections.some((row) => row.reportedNote === 'F#7' && row.fundamentalNote === 'D5'))
    assert.ok(conflicts.every((row) => !/[#b]?[67]$/.test(row.leadNote)), 'no stale high overtone is presented as a sustained lead note')
  })

  await step('an independent high backing note survives overtone suppression', async () => {
    const { summary, roles } = results.over_high_voice
    assert.equal(summary.conflicts, 0, 'a consonant independent high note stays clean')
    assert.deepEqual(summary.nonMelodicParts, [], 'a few clear bell-like notes are pitched, not percussion')
    assert.equal(summary.harmonicCorrected, results.over_rich_safe.summary.harmonicCorrected)
    assert.equal(roles['电钢+高音钟琴'], 'harmony')
  })

  await step('percussion keeps its rhythm check and is never treated as a chord voice', async () => {
    const clean = results.over_drums_clean
    assert.deepEqual(clean.summary.nonMelodicParts, ['点击主奏', '同节奏鼓组'], 'pure broadband clicks have no sustained pitched line')
    assert.equal(clean.roles['同节奏鼓组'], 'non-melodic')
    assert.equal(clean.summary.conflicts, 0)
    assert.equal(clean.summary.misalignedWindows, 0)
    assert.equal(clean.summary.timingByPart['同节奏鼓组'].role, 'non-melodic')
    const late = results.over_drums_late
    assert.deepEqual(late.summary.nonMelodicParts, ['主奏吉他', '鼓组'])
    assert.ok(late.summary.misalignedWindows >= 1, 'the late drummer is still flagged by timing')
    assert.ok(Math.abs(late.lag['鼓组'].median - (-0.2)) < 0.06, `measured lag ${late.lag['鼓组'].median}`)
    assert.equal(late.summary.conflicts, 0)
    assert.equal(late.summary.repeatedShortSeries, 0)
    const shell = results.over_shell_only
    assert.ok(shell.summary.nonMelodicParts.includes('鼓组'), 'noise plus strong shell resonances is non-melodic')
    assert.equal(shell.summary.conflicts, 0, 'shell resonances are not a pitched chord')
    assert.equal(shell.summary.repeatedShortSeries, 0)
    const mixed = results.over_drums_over_chord
    assert.deepEqual(mixed.summary.nonMelodicParts, ['电钢+鼓组'], 'a mixed stem is not guessed to be percussion')
    assert.equal(mixed.roles['电钢+鼓组'], 'non-melodic')
  })

  await step('a real chord tone in a quiet backing is kept, never discarded as the lead overtone', async () => {
    const { summary, conflicts, excluded } = results.over_chord_tone_survives
    const row = conflicts.find((item) => item.backingTones.includes('E'))
    assert.ok(row, `the quiet Rhodes E must survive as an independent chord tone: ${JSON.stringify(conflicts)}`)
    assert.ok(row.backingTones.includes('E'))
    assert.ok(row.crossVoiceTones.includes('E'), 'E is a real cross-voice tension here')
    assert.equal(row.relationKind, 'sustained-cross-voice-tension')
    assert.deepEqual(row.backingToneParts.E, ['电钢和弦'])
    assert.equal(summary.harmonicExcluded, 0, `nothing real may be removed: ${JSON.stringify(excluded)}`)
  })

  await step('a rhythmic multi-string strum stays a pitched harmony voice', async () => {
    const { summary, roles, conflicts } = results.over_strum_pitched
    assert.equal(roles['节奏扫弦'], 'harmony', 'real strummed chords are pitched, not percussion')
    assert.deepEqual(summary.nonMelodicParts, [])
    assert.ok(summary.harmonicParts.includes('节奏扫弦'))
    assert.equal(summary.misalignedWindows, 0, 'its rhythm is still checked normally')
    assert.equal(summary.timingByPart['节奏扫弦'].role, 'backing')
    assert.equal(summary.harmonicExcluded, 0, JSON.stringify(conflicts))
  })

  await step('a brief tonal synth entrance in a long stem is checked for harmony without admitting drums', async () => {
    const { summary, sources, parts, roles, short, conflicts } = results.sparse_roles
    const synth = parts['稀疏合成']
    assert.equal(synth.pitched, true, synth.evidence)
    assert.ok(synth.melodicShare < 0.20, `whole-file occupancy ${synth.melodicShare}`)
    assert.ok(synth.soundingShare >= 0.20, `sounding occupancy ${synth.soundingShare}`)
    assert.ok(synth.soundingSec > 2.0 && synth.soundingSec < 3.5, `sounding seconds ${synth.soundingSec}`)
    assert.ok(synth.soundingSpanSec[0] > 2.5 && synth.soundingSpanSec[1] < 6.0, `sounding span ${synth.soundingSpanSec}`)
    assert.equal(summary.nonMelodicParts.includes('稀疏合成'), false)
    assert.ok(summary.harmonicParts.includes('稀疏合成'))
    assert.equal(roles['稀疏合成'], 'harmony')
    assert.equal(sources.find((row) => row.label === '稀疏合成').scoredForHarmony, true)
    assert.ok(summary.nonMelodicParts.includes('稀疏鼓组'))
    assert.equal(roles['稀疏鼓组'], 'non-melodic')
    assert.equal(short['稀疏鼓组'].skipped, 'not-melodic')
    assert.equal(short['稀疏合成'].skipped, undefined, 'the sparse synth is not skipped as percussion')
    assert.equal(summary.conflicts, 0, JSON.stringify(conflicts))
  })

  await step('silence is excluded while a sparse tonal lead keeps its harmony role', async () => {
    const { summary, roles, short } = results.sparse_silence
    assert.deepEqual(summary.nonMelodicParts, ['稀疏鼓组', '静音'])
    assert.equal(summary.harmonicParts.includes('稀疏合成'), true)
    assert.equal(roles['稀疏合成'], 'lead')
    assert.equal(roles['静音'], 'non-melodic')
    assert.equal(short['静音'].skipped, 'not-melodic')
  })

  await step('the tool summary states effective ranges, excluded parts and the zero-conflict boundary', async () => {
    const source = results.sparse_roles
    const detail = {
      schema: 'anyaudio-coord-v1',
      sources: source.sources,
      lead: source.summary.lead,
      summary: source.summary,
      parts: source.parts,
      partRoles: source.roles,
      shortConflictParts: source.short,
      timing: { note: source.summary.timingNote, pairs: {} },
      conflicts: [],
      shortConflicts: [],
    }
    const summary = coordSummary(detail)
    assert.ok(summary.partCoverage['稀疏合成'].soundingSpanSec[0] > 2.5)
    assert.ok(summary.partCoverage['稀疏合成'].soundingSec > 2)
    assert.equal(summary.harmonicParts.includes('稀疏合成'), true)
    assert.deepEqual(summary.nonMelodicParts, ['稀疏鼓组'])
    assert.equal(summary.shortConflictParts['稀疏鼓组'].skipped, 'not-melodic')
    assert.equal(summary.shortConflictParts['稀疏合成'].skipped, undefined)
    const lines = coordLines(summary).join('\n')
    assert.match(lines, /各部分有效发声：.*稀疏合成（参与和声，2\.93–5\.39s，有声约 2\.42s）/)
    assert.match(lines, /持续和声冲突：已检出的持续窗口里没有/)
    assert.match(lines, /判定边界：.*零冲突不代表节奏全部对齐，也不代表伴奏彼此无冲突/)
    assert.doesNotMatch(lines, /只核节奏、不参与和声：[^\n]*稀疏合成/)
  })
}

// Optional real project regression, read-only:
//   EARS_COORD_REAL_EP=<Rhodes chords wav> EARS_COORD_REAL_PAD=<warm pad wav>
const realEp = process.env.EARS_COORD_REAL_EP
const realPad = process.env.EARS_COORD_REAL_PAD
if (realEp && realPad && existsSync(realEp) && existsSync(realPad)) {
  await step('the real Rhodes chords against the warm pad keep only cross-voice clashes', async () => {
    const detail = JSON.parse(execFileSync(python, ['-X', 'utf8', '-B', '-c', [
      'import json, os, sys',
      'sys.path.insert(0, os.path.join(os.getcwd(), "engine"))',
      'import ears_coord',
      'd = ears_coord.analyze([sys.argv[1], sys.argv[2]], labels=["电钢·和弦", "暖垫"])',
      'print(json.dumps({"summary": d["summary"], "conflicts": d["conflicts"], "short": d["shortConflicts"]}, ensure_ascii=False))',
    ].join('\n'), realEp, realPad], { encoding: 'utf8', cwd: root, maxBuffer: 32 * 1024 * 1024 }))
    const { summary, conflicts, short } = detail
    console.log(`     电钢对暖垫：持续 ${summary.conflicts}，短组 ${summary.repeatedShortSeries}（${summary.repeatedShortOccurrences} 次）；前几项持续 ${JSON.stringify(conflicts.slice(0, 3).map((row) => [row.time, row.leadNote, row.backingTones]))}`)
    assert.equal(summary.misalignedWindows, 0)
    // Not a zero-conflict control: at 0 s E is in both chords; at 6 s the
    // conflict is A#/E and it is NOT a common pitch class. Check those windows,
    // not an invented global zero.
    const at6 = conflicts.find((row) => row.time >= 6.12 && row.time < 6.20)
    assert.ok(at6, 'the real A#/E window at 6.13 s is reported')
    assert.ok(at6.crossVoiceTones.includes('E'), `6.13 classification ${JSON.stringify(at6)}`)
    assert.equal(at6.sharedWithOtherVoice, false)
    const at0 = conflicts.find((row) => row.time < 0.2)
    if (at0) {
      assert.equal(at0.sharedWithOtherVoice, true, `0 s lead ${at0.leadNote} is shared with the pad`)
      assert.deepEqual(at0.crossVoiceTones, [], `0 s only shared tones: ${JSON.stringify(at0)}`)
    }
    console.log(`     电钢对暖垫真实数据：持续 ${summary.conflicts}（真跨声部 ${(summary.sustainedByRelation ?? {})['sustained-cross-voice-tension'] ?? '?'}、仅共同或内部 ${(summary.sustainedByRelation ?? {})['sustained-inner-chord-or-colour'] ?? '?'}、未归属 ${(summary.sustainedByRelation ?? {})['sustained-unattributed-tone'] ?? '?'}），短组 ${summary.repeatedShortSeries}（${summary.repeatedShortOccurrences} 次）`)
    assert.ok(summary.repeatedShortSeries <= 16, 'known unresolved noise ceiling, not a clean result')
  })
}

// Optional real-stem regression: read-only, the materials stay where they are.
//   EARS_COORD_REAL_07=<clean guitar wav> EARS_COORD_REAL_01=<rhodes wav>
const realGuitar = process.env.EARS_COORD_REAL_07
const realRhodes = process.env.EARS_COORD_REAL_01
if (realGuitar && realRhodes && existsSync(realGuitar) && existsSync(realRhodes)) {
  await step('the same recording submitted twice is not two voices in conflict', async () => {
    const detail = JSON.parse(execFileSync(python, ['-X', 'utf8', '-B', '-c', [
      'import json, os, sys',
      'sys.path.insert(0, os.path.join(os.getcwd(), "engine"))',
      'import ears_coord',
      'd = ears_coord.analyze([sys.argv[1], sys.argv[1]], labels=["同一录音 A", "同一录音 B"])',
      'print(json.dumps({"summary": d["summary"], "conflicts": d["conflicts"], "short": d["shortConflicts"]}, ensure_ascii=False))',
    ].join('\n'), realGuitar], { encoding: 'utf8', cwd: root, maxBuffer: 32 * 1024 * 1024 }))
    assert.equal(detail.summary.conflicts, 0, JSON.stringify(detail.conflicts.slice(0, 2)))
    assert.equal(detail.summary.repeatedShortSeries, 0, JSON.stringify(detail.short.slice(0, 2)))
    assert.equal(detail.summary.misalignedWindows, 0)
  })
  await step('real 07 against 01: C#/C repeats, F/E holds, no invented lag on syncopation', async () => {
    const detail = JSON.parse(execFileSync(python, ['-X', 'utf8', '-B', '-c', [
      'import json, os, sys',
      'sys.path.insert(0, os.path.join(os.getcwd(), "engine"))',
      'import ears_coord',
      'd = ears_coord.analyze([sys.argv[1], sys.argv[2]], labels=["07", "01"])',
      'print(json.dumps({"summary": d["summary"], "conflicts": d["conflicts"], "short": d["shortConflicts"], "timing": d["timing"]}, ensure_ascii=False))',
    ].join('\n'), realGuitar, realRhodes], { encoding: 'utf8', cwd: root, maxBuffer: 32 * 1024 * 1024 }))
    const { summary, conflicts, short, timing } = detail
    assert.equal(summary.misalignedWindows, 0, 'different subdivisions are not a 249 ms misalignment')
    assert.ok(summary.uncertainWindows >= 1, 'the periodic windows are stated as uncertain')
    assert.ok(timing.pairs['01'].flagged.length === 0)
    assert.ok(conflicts.some((row) => Math.abs(row.time - 44.443) < 0.06 && row.leadNote.startsWith('F') && row.backingTones.includes('E')))
    const cc = short.filter((row) => row.leadPitchClass === 'C#' && row.backingPitchClass === 'C')
    assert.ok(cc.length >= 1, 'C# against C must be located')
    const first = cc.find((row) => row.time >= 39.9 && row.time < 40.2)
    assert.ok(first, `C#/C series in the first chord window: ${JSON.stringify(cc.map((row) => row.time))}`)
    assert.ok(first.occurrences.length >= 2, 'it must repeat, not be a passing tone')
    assert.ok(first.leadPart === '07' && first.backingPart === '01')
    console.log(`     真实分轨：持续 ${summary.conflicts}，反复短组 ${summary.repeatedShortSeries}（${summary.repeatedShortOccurrences} 次），`
      + `明确错位 ${summary.misalignedWindows}，低置信 ${summary.uncertainWindows}`
      + `；40s 起 C#/C ${first.count} 次；${JSON.stringify(conflicts.filter((row) => row.time >= 44 && row.time < 44.6).map((row) => [row.time, row.leadNote, row.backingTones]))}`)
  })
}

// Real audio through the tool entry, when the paths are given:
//   EARS_ACCEPT_SCORE=<project .score.json> EARS_ACCEPT_AUDIO=<the take>
//   EARS_ACCEPT_VOCAL=<vocal stem> EARS_ACCEPT_BACKING=<backing stem>
const realScore = process.env.EARS_ACCEPT_SCORE
const realAudio = process.env.EARS_ACCEPT_AUDIO
const realVocal = process.env.EARS_ACCEPT_VOCAL
const realBacking = process.env.EARS_ACCEPT_BACKING
if (realScore && realAudio && existsSync(realScore) && existsSync(realAudio)) {
  await step('the real tool checks a take against its score and says what it cannot judge', async () => {
    const value = await earsToolDefinition.execute(
      { input: realAudio, tasks: ['perform'], score: realScore },
      { agent: { workspaceRoot: root } },
    )
    assert.ok(value.perform, 'no performance summary')
    assert.ok(value.perform.attacks > 0)
    assert.equal(typeof value.perform.reliability, 'string')
    assert.ok(value.products.perform && existsSync(join(root, value.products.perform)), 'no detail document')
    console.log(`     ${value.perform.attacks} 处起音，按时 ${value.perform.heard}，没奏 ${value.perform.missing}，`
      + `多出 ${value.perform.extraOnsets}，整体偏移 ${Math.round((value.perform.offsetSec ?? 0) * 1000)} ms，可信度 ${value.perform.reliability}`)
  })
}
if (realVocal && realBacking && existsSync(realVocal) && existsSync(realBacking)) {
  await step('the real tool compares a voice with its backing', async () => {
    const value = await earsToolDefinition.execute(
      {
        input: realVocal,
        tasks: ['coord'],
        sources: [{ path: realVocal, label: '人声' }, { path: realBacking, label: '伴奏' }],
      },
      { agent: { workspaceRoot: root } },
    )
    assert.ok(value.coord, 'no coordination summary')
    assert.ok(value.coord.sources.length === 2)
    assert.equal(typeof value.coord.conflicts, 'number')
    console.log(`     中位错位 ${Math.round((value.coord.lag[0]?.medianLagSec ?? 0) * 1000)} ms，`
      + `错位窗口 ${value.coord.lag[0]?.flagged ?? 0}，持续冲突 ${value.coord.conflicts}，`
      + `快速解决 ${value.coord.resolvedDissonance}，无法判断 ${value.coord.unknownStretches}`)
  })
}

if (existsSync(work)) rmSync(work, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
