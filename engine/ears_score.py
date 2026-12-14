# -*- coding: utf-8 -*-
"""Phrase boundaries, word-to-note attachment and the four-field score.

Ported from the accepted four-song baseline (2026-12-14), three files of it in
one place, unchanged in behaviour:

  * phrase boundaries  — auto_phrase/build.py `segment` (acoustic pause on the
    note grid, 3–14 s per phrase, a long phrase cut at its largest internal gap,
    a word straddling a boundary moved to the nearest clean gap when possible);
  * word→note attach   — auto_phrase/local_fit.py `fit` (monotonic DP over note
    attacks only, so no note is invented) plus its tail extension on the f0
    curve;
  * missing-word repair — full_base/build_full.py `repair` (borrow a free note,
    split a long tail, take an acoustic tail, split a note, or reflow when the
    counts match), every fix recorded.

Output is exactly what the singing tool consumes: [startSec, durSec, midi,
lyric], with an empty lyric continuing the syllable before it.
"""

from __future__ import annotations

import math

import numpy as np

try:  # the worker puts engine/ on sys.path; a standalone import keeps working too
    from ears_common import span_median as _span_median, span_voiced as _span_voiced
except Exception:  # noqa: BLE001 - without the audio helpers, callers pass them in
    _span_median = None
    _span_voiced = None

SR = 44100
HOP = 0.01
WIN = 0.025
BREAK_GAP = 0.90
PAUSE_GAP = 0.25
PAUSE_VOICED = 0.10
REL_DB = 18.0
MIN_PHRASE = 3.0
MAX_PHRASE = 14.0
VOICED_DB = -50.0
STRADDLE_EPS = 0.03
SNAP_RANGE = 0.80

MIN_NOTE = 0.12
MIN_SPLIT = 0.30
MIN_PART = 0.12
YUE = 0.40
# A whole-phrase reflow may move a word at most this far from where it was sung;
# beyond it the word is reported as unplaced instead of quietly relocated.
# Measured on a real 38 s window: the old rule moved a word 3 s and still said
# "all words placed".
REFLOW_TOLERANCE_SEC = 1.5


# --------------------------------------------------------------------------- #
# Phrase boundaries
# --------------------------------------------------------------------------- #

def note_gaps(notes):
    return [
        {"i": index, "start": notes[index]["start"] + notes[index]["dur"],
         "end": notes[index + 1]["start"],
         "gap": round(max(0.0, notes[index + 1]["start"] - notes[index]["start"] - notes[index]["dur"]), 3)}
        for index in range(len(notes) - 1)
    ]


def straddles(gap, units):
    return [unit for unit in units
            if unit["start"] < gap["start"] - STRADDLE_EPS and unit["end"] > gap["end"] + STRADDLE_EPS]


def segment(notes, units, rms, t, span_median=None, span_voiced=None):
    """-> (phrases with note_from/note_to, gaps, boundary moves)."""
    span_median = span_median or _span_median
    span_voiced = span_voiced or _span_voiced
    if span_median is None or span_voiced is None:
        raise ValueError("segment needs span_median/span_voiced (ears_common is not importable)")
    gaps = note_gaps(notes)
    note_db = [span_median(rms, t, note["start"], note["start"] + note["dur"]) for note in notes]
    for gap in gaps:
        gap["voiced"] = round(span_voiced(rms, t, gap["start"], gap["end"]), 3) if gap["gap"] > 0 else 0.0
        gap["level_db"] = round(span_median(rms, t, gap["start"], gap["end"]), 1)
        gap["cross"] = len(straddles(gap, units))
        reference = 0.5 * (note_db[gap["i"]] + note_db[gap["i"] + 1])
        gap["ref_db"] = round(reference, 1)
        silent = (gap["level_db"] <= reference - REL_DB) or gap["voiced"] <= PAUSE_VOICED
        gap["silent"] = bool(silent)
        gap["break"] = (gap["gap"] >= PAUSE_GAP and silent) or gap["gap"] >= BREAK_GAP

    def span(a, b):
        return notes[b - 1]["start"] + notes[b - 1]["dur"] - notes[a]["start"]

    def merge_short(bounds):
        changed, guard = True, 0
        while changed and len(bounds) > 2 and guard < 200:
            guard += 1
            changed = False
            for j in range(len(bounds) - 1):
                if span(bounds[j], bounds[j + 1]) >= MIN_PHRASE:
                    continue
                options = []
                if j + 2 <= len(bounds) - 1:
                    total = span(bounds[j], bounds[j + 2])
                    if total <= MAX_PHRASE:
                        options.append((j + 1, total))
                if j >= 1:
                    total = span(bounds[j - 1], bounds[j + 1])
                    if total <= MAX_PHRASE:
                        options.append((j, total))
                if not options:
                    continue
                bounds.pop(min(options, key=lambda item: item[1])[0])
                changed = True
                break
        return bounds

    def split_long(bounds):
        changed, guard = True, 0
        while changed and guard < 200:
            guard += 1
            changed = False
            for k in range(len(bounds) - 1):
                a, b = bounds[k], bounds[k + 1]
                if span(a, b) <= MAX_PHRASE:
                    continue
                inner = [gap for gap in gaps if a <= gap["i"] <= b - 2 and gap["gap"] >= 0.06]
                if not inner:
                    continue
                inner.sort(key=lambda gap: (gap["cross"] > 0, -gap["gap"]))
                bounds.insert(k + 1, inner[0]["i"] + 1)
                changed = True
                break
        return bounds

    bounds = [0] + [gap["i"] + 1 for gap in gaps if gap["break"]] + [len(notes)]
    bounds = merge_short(bounds)
    bounds = split_long(bounds)
    bounds = merge_short(bounds)

    snaps = []
    for k in range(1, len(bounds) - 1):
        gap = gaps[bounds[k] - 1]
        bad = straddles(gap, units)
        if not bad:
            continue
        lo, hi = gap["start"] - SNAP_RANGE, gap["start"] + SNAP_RANGE
        candidates = [other for other in gaps
                      if other["gap"] >= 0.06 and lo <= other["start"] <= hi and not straddles(other, units)]
        if not candidates:
            snaps.append({"gap_start": round(gap["start"], 3), "moved": False,
                          "reason": "no clean gap within ±0.8 s",
                          "cross_words": [unit["text"] for unit in bad]})
            continue
        best = min(candidates, key=lambda other: (abs(other["start"] - gap["start"]), -other["gap"]))
        snaps.append({"gap_start": round(gap["start"], 3),
                      "new_gap_start": round(best["start"], 3),
                      "shift": round(best["start"] - gap["start"], 3), "moved": True,
                      "reason": "a word straddled the boundary; moved to the nearest clean gap",
                      "cross_words": [unit["text"] for unit in bad]})
        bounds[k] = best["i"] + 1
    bounds = sorted(set(bounds))
    bounds = merge_short(bounds)
    for k in range(1, len(bounds) - 1):
        gap = gaps[bounds[k] - 1]
        bad = straddles(gap, units)
        if bad:
            snaps.append({"gap_start": round(gap["start"], 3), "moved": False,
                          "reason": "a word still straddles the boundary (kept and flagged)",
                          "cross_words": [unit["text"] for unit in bad]})

    phrases = []
    for k in range(len(bounds) - 1):
        a, b = bounds[k], bounds[k + 1]
        phrases.append({
            "start": round(notes[a]["start"], 3),
            "end": round(notes[b - 1]["start"] + notes[b - 1]["dur"], 3),
            "note_from": a, "note_to": b - 1,
        })
    snaps = [snap for snap in snaps if snap.get("moved") or "straddles" in snap.get("reason", "")]
    return phrases, gaps, snaps


def assign(phrases, units):
    """Each word goes to the phrase holding its midpoint (nearest one otherwise)."""
    for phrase in phrases:
        phrase["units"] = []

    def distance(phrase, mid):
        if phrase["start"] - 0.05 <= mid < phrase["end"] + 0.05:
            return 0.0
        return min(abs(mid - phrase["start"]), abs(mid - phrase["end"]))

    for unit in units:
        mid = 0.5 * (unit["start"] + unit["end"])
        index = min(range(len(phrases)), key=lambda i: (distance(phrases[i], mid), i))
        if distance(phrases[index], mid) > 0:
            unit["in_gap"] = True
        phrases[index]["units"].append(unit)
    for phrase in phrases:
        phrase["units"].sort(key=lambda unit: (unit["start"], unit["end"]))
    return phrases


# --------------------------------------------------------------------------- #
# Word -> note attachment
# --------------------------------------------------------------------------- #

def curve_pitch(curve):
    step = curve["step"]
    hz = np.asarray(curve["hz"], dtype=np.float64)
    midi = np.full(len(hz), np.nan)
    ok = hz > 0
    midi[ok] = 69 + 12 * np.log2(hz[ok] / 440)
    return float(curve["first"]), step, midi


def fit(notes, words, curve, limit):
    """Monotonic DP: match words to existing attacks, extend the final vowel."""
    n, m = len(notes), len(words)
    dp = [[(0.0, ()) for _ in range(m + 1)] for _ in range(n + 1)]
    for j in range(1, m + 1):
        dp[0][j] = (1.5 * j, (-1,) * j)
    for i, note in enumerate(notes, 1):
        t = note["start"]
        for j, word in enumerate(words, 1):
            value, path = dp[i][j - 1]
            options = [dp[i - 1][j], (value + 1.5, path + (-1,))]
            lag = t - word["start"]
            if -0.45 <= lag <= 1 and t < word["end"] + 0.25:
                value, path = dp[i - 1][j - 1]
                penalty = abs(lag) + 0.16 * (note["dur"] < 0.13)
                if i == 1 and j == 1 and word["start"] <= t + 0.12:
                    penalty *= 0.2
                options.append((value + penalty, path + (i - 1,)))
            dp[i][j] = min(options)
    chosen = dp[n][m][1]
    labels = {k: words[j]["text"] for j, k in enumerate(chosen) if k >= 0}
    four = [[note["start"], note["dur"], note["midi"], labels.get(i, "")] for i, note in enumerate(notes)]
    last = four[-1]
    stop = last[0] + last[1]
    extension = 0.0
    if curve:
        first, step, midi = curve_pitch(curve)
        k = max(0, math.ceil((stop - first) / step))
        good = []
        for j in range(k, len(midi)):
            time = first + j * step
            if time > min(limit - 0.12, stop + 0.65):
                break
            hz_midi = midi[j]
            if not np.isnan(hz_midi) and abs(hz_midi - last[2]) <= 1.5:
                good.append(time)
            if time - (good[-1] if good else stop) > 0.08:
                break
        if len(good) * step >= 0.15:
            extension = round(good[-1] - stop, 4)
            last[1] = round(last[1] + extension, 4)
    return {"four": four, "word_to_note": list(chosen), "tail": extension,
            "unmatched": [j for j, k in enumerate(chosen) if k < 0]}


def tail_note(four, word, curve, limit):
    """Phrase-final word sung past the last note: take the acoustic tail."""
    if not four or not curve:
        return None
    last = four[-1]
    a = last[0] + last[1]
    stop = min(float(limit) - 0.10, float(word["end"]) + 0.30)
    if stop - a < YUE:
        return None
    first, step, midi = curve_pitch(curve)
    i0 = max(0, math.ceil((a - 0.10 - first) / step))
    i1 = min(len(midi), math.ceil((stop - first) / step) + 1)
    values = midi[i0:i1]
    good = np.where(~np.isnan(values))[0]
    if len(good) < 3:
        return None
    run = [good[0]]
    for k in good[1:]:
        if k - run[-1] <= 2:
            run.append(k)
        else:
            break
    if len(run) * step < YUE:
        return None
    segment_values = values[run[0]:run[-1] + 1]
    segment_values = segment_values[~np.isnan(segment_values)]
    if len(segment_values) < 3 or float(np.std(segment_values)) > 0.9:
        return None
    start = round(a, 6)
    end = round(min(stop, start + len(run) * step), 6)
    if end - start < YUE:
        return None
    return [start, round(end - start, 6), int(round(float(np.median(segment_values)))), ""]


def repair(phrase, curve):
    """Fill words that found no note, inside this phrase only. Returns (four, ops)."""
    notes = [dict(note) for note in phrase["notes"]]
    words = phrase["units"]
    limit = phrase["limit"]
    ops = []
    fitted = fit(notes, words, curve, limit)
    tried = set()
    for _ in range(10):
        if not fitted["unmatched"]:
            break
        j = fitted["unmatched"][0]
        word = words[j]
        chosen = fitted["word_to_note"]
        free = [k for k in range(len(notes)) if k not in set(chosen)]
        prev = max([chosen[t] for t in range(j) if chosen[t] >= 0], default=-1)
        nxt = min([chosen[t] for t in range(j + 1, len(words)) if chosen[t] >= 0], default=len(notes))
        span = [k for k in free if prev < k < nxt]
        hit = [k for k in span
               if notes[k]["start"] < word["end"] + 0.02
               and notes[k]["start"] + notes[k]["dur"] > word["start"] - 0.02
               and notes[k]["dur"] >= MIN_NOTE]
        if hit:
            k = min(hit, key=lambda k: abs(notes[k]["start"] - word["start"]))
            fitted["four"][k][3] = word["text"]
            fitted["word_to_note"][j] = k
            fitted["unmatched"].remove(j)
            ops.append({"word": word["text"], "how": "borrow_note", "at": round(notes[k]["start"], 3)})
            continue
        if j == len(words) - 1 and fitted["four"]:
            last = fitted["four"][-1]
            end = last[0] + last[1]
            if end - word["start"] >= MIN_PART and word["start"] - last[0] >= MIN_PART:
                last[1] = round(word["start"] - last[0], 6)
                fitted["four"].append([round(word["start"], 6), round(end - word["start"], 6),
                                       last[2], word["text"]])
                k = len(notes) - 1
                notes[k]["dur"] = round(word["start"] - notes[k]["start"], 6)
                notes.append({"start": round(word["start"], 6),
                              "dur": round(end - word["start"], 6), "midi": last[2]})
                ops.append({"word": word["text"], "how": "split_tail", "at": round(word["start"], 3)})
                fitted = fit(notes, words, curve, limit)
                continue
        if j == len(words) - 1:
            note = tail_note(fitted["four"], word, curve, limit)
            if note is not None:
                fitted["four"].append(note)
                notes.append({"start": note[0], "dur": note[1], "midi": note[2]})
                ops.append({"word": word["text"], "how": "acoustic_tail", "at": note[0]})
                fitted = fit(notes, words, curve, limit)
                continue
        overlap = [k for k in range(len(notes))
                   if notes[k]["dur"] >= MIN_SPLIT - 1e-9
                   and notes[k]["start"] < word["end"] - 1e-6
                   and notes[k]["start"] + notes[k]["dur"] > word["start"] + 1e-6]
        if overlap:
            k = max(overlap, key=lambda k: notes[k]["dur"])
            a, b = notes[k]["start"], notes[k]["start"] + notes[k]["dur"]
            x = min(max(word["start"], a + MIN_PART), b - MIN_PART)
            tag = (j, round(a, 3))
            if x - a >= MIN_PART - 1e-9 and b - x >= MIN_PART - 1e-9 and tag not in tried:
                tried.add(tag)
                left = dict(notes[k])
                left["dur"] = round(x - a, 6)
                right = dict(notes[k])
                right["start"] = round(x, 6)
                right["dur"] = round(b - x, 6)
                notes[k:k + 1] = [left, right]
                ops.append({"word": word["text"], "how": "split_note", "at": round(x, 3)})
                fitted = fit(notes, words, curve, limit)
                continue
        eligible = [k for k in range(len(notes)) if notes[k]["dur"] >= MIN_NOTE]
        if len(eligible) == len(words):
            # Assigning the words in order is the last resort. It is only honest
            # when no word lands far from where it was actually sung: a word
            # moved seconds away is worse than a word reported as unplaced.
            drift = max((abs(notes[k]["start"] - words[t]["start"]) for t, k in enumerate(eligible)),
                        default=0.0)
            if drift <= REFLOW_TOLERANCE_SEC:
                four = [[notes[k]["start"], notes[k]["dur"], notes[k]["midi"], words[t]["text"]]
                        for t, k in enumerate(eligible)]
                fitted = {"four": four, "word_to_note": list(range(len(words))),
                          "tail": 0.0, "unmatched": []}
                ops.append({"word": word["text"], "how": "reflow_notes",
                            "at": round(notes[eligible[0]]["start"], 3) if eligible else 0.0})
                break
            ops.append({"word": word["text"], "how": "reflow_refused",
                        "at": round(word["start"], 3), "drift": round(drift, 3)})
        ops.append({"word": word["text"], "how": "unresolved", "at": round(word["start"], 3)})
        break
    return fitted["four"], fitted["unmatched"], float(fitted["tail"]), ops


# --------------------------------------------------------------------------- #
# Whole score
# --------------------------------------------------------------------------- #

def build(notes, units, curve, song_dur, lang=None, rms=None, t=None):
    """-> (score notes, review, report).

    Phrase boundaries come from `segment`, not from "every 0.5 s rest is a
    phrase": the three-to-fourteen-second rule is the product's, and without it a
    short note block becomes its own phrase (measured on Moon River: 10 phrases
    in 38 s, five of them under 3 s, where the same notes yield 5 musical
    phrases). The envelope is what the acoustic boundary test reads, so it is
    required rather than silently skipped.
    """
    if not notes:
        return [], [], {"phrases": 0, "notes": 0, "words": len(units), "flags": []}
    if rms is None or t is None:
        raise ValueError("build needs the audio envelope to place phrase boundaries")

    found, _gaps, snaps = segment(notes, units, rms, t)
    phrases = [dict(start=phrase["start"], end=phrase["end"],
                    notes=notes[phrase["note_from"]:phrase["note_to"] + 1])
               for phrase in found]
    if not phrases:
        return [], [], {"phrases": 0, "notes": 0, "words": len(units), "flags": []}

    placed = []
    for unit in units:
        mid = (unit["start"] + unit["end"]) / 2
        index = min(range(len(phrases)),
                    key=lambda i: max(phrases[i]["start"] - mid, mid - phrases[i]["end"], 0))
        phrases[index].setdefault("units", []).append(unit)
    for index, phrase in enumerate(phrases):
        phrase["units"] = phrase.get("units", [])
        phrase["units"].sort(key=lambda unit: (unit["start"], unit["end"]))
        phrase["limit"] = phrases[index + 1]["start"] if index + 1 < len(phrases) else song_dur

    four_all, review, flags, missing = [], [], [], []
    for index, phrase in enumerate(phrases):
        four, unmatched, tail, ops = repair(phrase, curve)
        phrase["four"] = four
        four_all.extend(four)
        unmatched_words = [phrase["units"][j]["text"] for j in unmatched]
        for j in unmatched:
            unit = phrase["units"][j]
            if unit["start"] < phrase["start"] - 0.02:
                at = "word starts before the phrase's first note (pickup)"
            elif unit["start"] >= phrase["end"] - 0.02:
                at = "word starts after the phrase's last note"
            else:
                at = "no room inside the phrase (monotonic attach refused)"
            missing.append({"phrase": index + 1, "text": unit["text"],
                            "start": unit["start"], "end": unit["end"], "at": at})
        record = {
            "index": index + 1,
            "start": round(phrase["start"], 3),
            "end": round(phrase["end"] + tail, 3),
            "words": [unit["text"] for unit in phrase["units"]],
            "unmatched": unmatched_words,
            "extension": round(tail, 4),
            "repair": [op for op in ops if op["how"] != "unresolved"],
            "no_initial_lyric": bool(four and not four[0][3]),
        }
        review.append(record)
        if phrase["end"] - phrase["start"] > MAX_PHRASE + 0.5:
            flags.append({"phrase": index + 1, "kind": "phrase longer than the limit",
                          "detail": round(phrase["end"] - phrase["start"], 3)})
        if phrase["end"] - phrase["start"] < MIN_PHRASE - 0.5:
            flags.append({"phrase": index + 1, "kind": "phrase shorter than the limit",
                          "detail": round(phrase["end"] - phrase["start"], 3)})

    report = {
        "lang": lang,
        "song_dur": round(song_dur, 3),
        "phrases": len(phrases),
        "notes_in": len(notes),
        "notes_out": len(four_all),
        "words": len(units),
        "matched": sum(1 for note in four_all if note[3]),
        "sustain_notes": sum(1 for note in four_all if not note[3]),
        "missing": missing,
        "missing_count": len(missing),
        "flags": flags,
        # A boundary that had to move because a word straddled it, and one that
        # could not move, are different facts: the first is a fix, the second is
        # a question for the person listening.
        "boundary_moves": [snap for snap in snaps if snap.get("moved")],
        "boundary_kept": [snap for snap in snaps if not snap.get("moved")],
        "phrases_detail": review,
    }
    return four_all, review, report
