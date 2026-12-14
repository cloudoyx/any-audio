# -*- coding: utf-8 -*-
"""Phrase boundaries, word-to-note attachment and the four-field score.

Faithful port of the accepted four-song baseline (2026-12-14). Every rule below
comes from one of three files of that baseline; none of them is re-tuned here:

  * phrase boundaries — `auto_phrase/local_fit.py` `group`: a rest of 0.5 s or
    more always ends a phrase, and a block longer than 14 s is cut at its best
    internal gap, recursively. Boundaries are frozen before a single word is
    looked at, and no phrase is merged across a long rest, so an interlude stays
    outside the phrase in front of it instead of stretching it;
  * word→note attach — `local_fit.py` `fit`: monotonic DP over the attacks that
    already exist (no note is ever invented), plus its f0 tail extension;
  * missing-word repair — `full_base/build_full.py` `repair`: borrow a free note,
    split the ending tail, take an acoustic tail, split a note, or reflow when
    the two counts happen to match — every fix recorded;
  * phrase-initial empty notes — the general listening rule at the end of
    `build_full.py` `review_phrase`: the first labelled note hands its syllable
    to the phrase's first note, because the onset was sung and dropping it
    silently loses a real consonant.

Output is exactly what the singing tool consumes: [startSec, durSec, midi,
lyric], with an empty lyric continuing the syllable before it.

Nothing here is per-song. The baseline applies a handful of listening
corrections per song (homophone fixes, one merged Moon River onset); those are
listening data, not algorithm, and stay out of the engine.
"""

from __future__ import annotations

import math

import numpy as np

GROUP_REST = 0.5        # a rest this long always ends a phrase
GROUP_MAX_SPAN = 14.0   # a longer block is cut at its best internal gap

MIN_NOTE = 0.12         # a shorter note takes no syllable (onset jitter)
MIN_SPLIT = 0.30        # a shorter note is not split to make room for a word
MIN_PART = 0.12         # the shortest piece a split may leave behind
YUE = 0.40              # the shortest voiced run that earns an acoustic tail


# --------------------------------------------------------------------------- #
# Phrase boundaries
# --------------------------------------------------------------------------- #

def group(notes):
    """Freeze the boundaries before any word is seen, and never across a rest.

    A rest of GROUP_REST or more ends a phrase, so nothing is combined across an
    interlude. A block longer than GROUP_MAX_SPAN is cut at the internal attack
    that is both away from the ends and a real pause, recursively; a block of a
    single note is kept as it is.
    """
    blocks = []
    for note in notes:
        if blocks and note["start"] - blocks[-1][-1]["start"] - blocks[-1][-1]["dur"] < GROUP_REST - 1e-6:
            blocks[-1].append(note)
        else:
            blocks.append([note])

    def cut(piece):
        a, b = piece[0]["start"], piece[-1]["start"] + piece[-1]["dur"]
        if b - a <= GROUP_MAX_SPAN or len(piece) < 2:
            yield piece
            return

        def rank(index):
            attack = piece[index]["start"]
            pause = attack - piece[index - 1]["start"] - piece[index - 1]["dur"]
            return (min(attack - a, b - attack) >= 3,
                    min(pause, 0.6) - 0.025 * abs(attack - (a + b) / 2))

        k = max(range(1, len(piece)), key=rank)
        yield from cut(piece[:k])
        yield from cut(piece[k:])

    return [piece for block in blocks for piece in cut(block)]


def phrases_from(notes, units, song_dur):
    """Phrases from the note grid, then every word to the phrase holding its middle.

    A word whose middle falls outside every phrase still goes to the nearest
    one, exactly as the baseline did. `limit` is where the next phrase starts:
    the last phrase is bounded by the end of the song.
    """
    pieces = group(notes)
    phrases = [{"start": piece[0]["start"],
                "end": round(piece[-1]["start"] + piece[-1]["dur"], 5),
                "notes": piece, "units": []}
               for piece in pieces]
    for unit in units:
        middle = 0.5 * (unit["start"] + unit["end"])
        index = min(range(len(phrases)),
                    key=lambda i: max(phrases[i]["start"] - middle,
                                      middle - phrases[i]["end"], 0.0))
        phrases[index]["units"].append(unit)
    for index, phrase in enumerate(phrases):
        phrase["units"].sort(key=lambda unit: (unit["start"], unit["end"]))
        phrase["limit"] = (phrases[index + 1]["start"] if index + 1 < len(phrases)
                           else song_dur)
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
                # Prefer a stable attack over a fleeting transition.
                penalty = abs(lag) + 0.16 * (note["dur"] < 0.13)
                if i == 1 and j == 1 and word["start"] <= t + 0.12:
                    penalty *= 0.2
                options.append((value + penalty, path + (i - 1,)))
            dp[i][j] = min(options)
    chosen = dp[n][m][1]
    labels = {k: words[j]["text"] for j, k in enumerate(chosen) if k >= 0}
    four = [[note["start"], note["dur"], note["midi"], labels.get(i, "")]
            for i, note in enumerate(notes)]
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
            pitch = midi[j]
            if not np.isnan(pitch) and abs(pitch - last[2]) <= 1.5:
                good.append(time)
            if time - (good[-1] if good else stop) > 0.08:
                break
        if len(good) * step >= 0.15:
            extension = round(good[-1] - stop, 4)
            last[1] = round(last[1] + extension, 4)
    return {"four": four, "word_to_note": list(chosen), "tail": extension,
            "unmatched": [j for j, k in enumerate(chosen) if k < 0]}


def tail_note(four, word, curve, limit):
    """The phrase's last word sung past the last note: take the acoustic tail."""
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
        if k - run[-1] <= 2:      # a ~30 ms hole does not end the tail
            run.append(k)
        else:
            break
    if len(run) * step < YUE:
        return None
    segment = values[run[0]:run[-1] + 1]
    segment = segment[~np.isnan(segment)]
    if len(segment) < 3 or float(np.std(segment)) > 0.9:
        return None
    start = round(a, 6)
    end = round(min(stop, start + len(run) * step), 6)
    if end - start < YUE:
        return None
    return [start, round(end - start, 6), int(round(float(np.median(segment)))), ""]


def repair(phrase, curve):
    """Fill the words that found no note, inside this phrase only.

    -> (four, unmatched indices, tail, ops). Every fix is recorded in order, so
    a listener can see which word borrowed, split or extended what.
    """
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
        nxt = min([chosen[t] for t in range(j + 1, len(words)) if chosen[t] >= 0],
                  default=len(notes))
        span = [k for k in free if prev < k < nxt]
        hit = [k for k in span
               if notes[k]["start"] < word["end"] + 0.02
               and notes[k]["start"] + notes[k]["dur"] > word["start"] - 0.02
               and notes[k]["dur"] >= MIN_NOTE]
        if hit:   # 1) borrow a note of this phrase that is still free
            k = min(hit, key=lambda index: abs(notes[index]["start"] - word["start"]))
            fitted["four"][k][3] = word["text"]
            fitted["word_to_note"][j] = k
            fitted["unmatched"].remove(j)
            ops.append({"word": word["text"], "how": "borrow_note",
                        "at": round(notes[k]["start"], 3)})
            continue
        # 2) the last word lands inside an already extended last note: cut it
        if j == len(words) - 1 and fitted["four"]:
            last = fitted["four"][-1]
            end = last[0] + last[1]
            if end - word["start"] >= MIN_PART and word["start"] - last[0] >= MIN_PART:
                last[1] = round(word["start"] - last[0], 6)
                fitted["four"].append([round(word["start"], 6),
                                       round(end - word["start"], 6),
                                       last[2], word["text"]])
                k = len(notes) - 1
                notes[k]["dur"] = round(word["start"] - notes[k]["start"], 6)
                notes.append({"start": round(word["start"], 6),
                              "dur": round(end - word["start"], 6), "midi": last[2]})
                ops.append({"word": word["text"], "how": "split_tail",
                            "at": round(word["start"], 3)})
                fitted = fit(notes, words, curve, limit)
                continue
        # 3) the last word is sung after the score ends, but is still voiced
        if j == len(words) - 1:
            note = tail_note(fitted["four"], word, curve, limit)
            if note is not None:
                fitted["four"].append(note)
                notes.append({"start": note[0], "dur": note[1], "midi": note[2]})
                ops.append({"word": word["text"], "how": "acoustic_tail",
                            "at": note[0]})
                fitted = fit(notes, words, curve, limit)
                continue
        overlap = [k for k in range(len(notes))
                   if notes[k]["dur"] >= MIN_SPLIT - 1e-9
                   and notes[k]["start"] < word["end"] - 1e-6
                   and notes[k]["start"] + notes[k]["dur"] > word["start"] + 1e-6]
        if overlap:   # 4) cut a long enough note in two and give one half the word
            k = max(overlap, key=lambda index: notes[index]["dur"])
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
                ops.append({"word": word["text"], "how": "split_note",
                            "at": round(x, 3)})
                fitted = fit(notes, words, curve, limit)
                continue
        eligible = [k for k in range(len(notes)) if notes[k]["dur"] >= MIN_NOTE]
        if len(eligible) == len(words):
            # 5) as many notes as words: assign in order (the baseline's last
            # resort, applied because the counts say there is room for every word)
            four = [[notes[k]["start"], notes[k]["dur"], notes[k]["midi"], words[t]["text"]]
                    for t, k in enumerate(eligible)]
            fitted = {"four": four, "word_to_note": list(range(len(words))),
                      "tail": 0.0, "unmatched": []}
            ops.append({"word": word["text"], "how": "reflow_notes",
                        "at": round(notes[eligible[0]]["start"], 3) if eligible else 0.0})
            break
        ops.append({"word": word["text"], "how": "unresolved",
                    "at": round(word["start"], 3)})
        break
    return fitted["four"], fitted["unmatched"], float(fitted["tail"]), ops


def preserve_onset(four, ops=None):
    """Give the phrase's first note the syllable the phrase actually starts on.

    The DP attaches a word to the attack nearest its time, so a phrase whose
    singer slides in on an unlabelled note leaves the first note empty and the
    syllable on the note after it. Singing that score starts the phrase with a
    bare rest, so the baseline moves the syllable onto the onset and empties the
    note it came from — the frontier stays where it was sung, nothing is cut.
    """
    first = next((index for index, note in enumerate(four) if note[3]), 0)
    if not first:
        return four
    moved = four[first][3]
    four[0][3] = moved
    four[first][3] = ""
    if ops is not None:
        ops.append({"word": moved, "how": "onset_shift",
                    "at": round(four[0][0], 3), "from": round(four[first][0], 3)})
    return four


# --------------------------------------------------------------------------- #
# Whole score
# --------------------------------------------------------------------------- #

def build(notes, units, curve, song_dur, lang=None, rms=None, t=None, review=True):
    """-> (score notes, review records, report).

    Phrase boundaries come from the note grid (`group`), not from an envelope:
    the baseline froze them before transcription was read, so a word can never
    move a boundary and an interlude never stretches the phrase before it. `rms`
    and `t` are still accepted so existing callers keep working, and are unused.

    `review` applies the one general listening rule of the baseline
    (`preserve_onset`). The per-song listening corrections are not part of the
    engine, so with `review=False` the notes are the raw pass and the review
    records are the same minus that rule — which is exactly what the port is
    compared against.
    """
    if not notes:
        return [], [], {"phrases": 0, "notes": 0, "words": len(units), "flags": []}

    phrases = phrases_from(notes, units, song_dur or 0.0)

    four_all, review_rows, flags, missing = [], [], [], []
    for index, phrase in enumerate(phrases):
        four, unmatched, tail, ops = repair(phrase, curve)
        if review:
            preserve_onset(four, ops)
        # The boundary the score really covers: the last note that is sung,
        # never the next phrase's start, or an interlude would be counted in.
        end = max([phrase["end"]] + [note[0] + note[1] for note in four])
        four_all.extend(four)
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
        review_rows.append({
            "index": index + 1,
            "start": round(phrase["start"], 3),
            "end": round(end, 3),
            "words": [unit["text"] for unit in phrase["units"]],
            "unmatched": [phrase["units"][j]["text"] for j in unmatched],
            "extension": round(tail, 4),
            "repair": [op for op in ops if op["how"] != "unresolved"],
            "no_initial_lyric": bool(four and not four[0][3]),
        })
        # A group is 14 s or shorter by construction; only the single-note block
        # can escape that, and then it is worth saying so.
        if end - phrase["start"] > GROUP_MAX_SPAN + 0.5:
            flags.append({"phrase": index + 1, "kind": "phrase longer than the limit",
                          "detail": round(end - phrase["start"], 3)})

    report = {
        "lang": lang,
        "song_dur": round(song_dur or 0.0, 3),
        "phrases": len(phrases),
        "notes_in": len(notes),
        "notes_out": len(four_all),
        "words": len(units),
        "matched": sum(1 for note in four_all if note[3]),
        "sustain_notes": sum(1 for note in four_all if not note[3]),
        "missing": missing,
        "missing_count": len(missing),
        "flags": flags,
        # The accepted baseline freezes boundaries before it reads words, so a
        # boundary is never moved for a word. Both list stay in the report so
        # existing readers keep their keys; they are empty by construction.
        "boundary_moves": [],
        "boundary_kept": [],
        "phrases_detail": review_rows,
    }
    return four_all, review_rows, report
