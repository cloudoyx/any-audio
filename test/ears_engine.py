# -*- coding: utf-8 -*-
"""Deterministic tests for the ears algorithms that need no model.

Run directly (`python -X utf8 test/ears_engine.py`) or through
`node test/ears-engine.mjs`, which finds an interpreter that can import numpy.
Everything here uses synthetic notes/words on purpose: the model-driven path is
exercised by the real-sample job, and a test must not need 900 MB of weights.
The port against the accepted four-song baseline lives in test/ears_parity.py.
"""

from __future__ import annotations

import json
import os
import sys
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = os.path.join(os.path.dirname(HERE), "engine")
if ENGINE not in sys.path:
    sys.path.insert(0, ENGINE)

import numpy as np  # noqa: E402

import ears_score  # noqa: E402
import ears_words  # noqa: E402

results = []


def check(name):
    def wrapper(fn):
        try:
            fn()
            results.append({"name": name, "ok": True})
        except Exception as error:  # noqa: BLE001 - the report needs the reason
            results.append({"name": name, "ok": False,
                            "error": f"{type(error).__name__}: {error}",
                            "trace": traceback.format_exc()[-800:]})
        return fn
    return wrapper


def notes_from(pairs):
    return [{"start": round(start, 3), "dur": round(dur, 3), "midi": midi}
            for start, dur, midi in pairs]


def envelope_from(spans, duration=20.0):
    """10 ms RMS envelope that is loud inside `spans` and silent elsewhere."""
    hop = 0.01
    count = int(duration / hop)
    rms = np.full(count, 1e-5)
    for start, end in spans:
        lo, hi = int(start / hop), int(end / hop)
        rms[lo:hi] = 0.1
    return rms, np.arange(count) * hop + 0.0125


def span_median(rms, t, a, b):
    lo, hi = np.searchsorted(t, a), np.searchsorted(t, b)
    if hi <= lo:
        return -120.0
    return float(20 * np.log10(max(1e-9, float(np.median(rms[lo:hi])))))


def span_voiced(rms, t, a, b, floor_db=-50.0):
    lo, hi = np.searchsorted(t, a), np.searchsorted(t, b)
    if hi <= lo:
        return 0.0
    return float(np.mean(rms[lo:hi] > 10 ** (floor_db / 20)))


def words_from(pairs):
    return [{"text": text, "start": start, "end": end} for text, start, end in pairs]


@check("a 0.5 s rest ends a phrase and every note lands in exactly one")
def test_group_splits_on_a_rest():
    notes = notes_from([(1.0, 1.0, 60), (2.1, 1.0, 62), (3.2, 1.3, 64),
                        (10.0, 1.0, 64), (11.1, 1.0, 65), (12.2, 1.3, 66)])
    pieces = ears_score.group(notes)
    if len(pieces) != 2:
        raise AssertionError(f"expected 2 phrases, got {len(pieces)}")
    if sum(len(piece) for piece in pieces) != len(notes):
        raise AssertionError("every note must belong to exactly one phrase")
    if pieces[0][-1]["start"] + pieces[0][-1]["dur"] > pieces[1][0]["start"]:
        raise AssertionError("phrases overlap")


@check("a breath shorter than 0.5 s keeps its notes in one phrase")
def test_group_keeps_a_short_breath_inside():
    notes = notes_from([(1.0, 1.0, 60), (2.4, 1.0, 62)])
    if len(ears_score.group(notes)) != 1:
        raise AssertionError("a 0.4 s breath is not a phrase boundary")


@check("a block longer than 14 s is cut at an internal gap")
def test_group_cuts_a_long_block():
    pairs = [(1.0 + index * 0.6, 0.5, 60 + index % 5) for index in range(30)]
    notes = notes_from(pairs)
    pieces = ears_score.group(notes)
    if len(pieces) < 2:
        raise AssertionError(f"a 17.9 s melody must be cut, got {len(pieces)}")
    if sum(len(piece) for piece in pieces) != len(notes):
        raise AssertionError("the cut must not lose or duplicate a note")
    for piece in pieces:
        span = piece[-1]["start"] + piece[-1]["dur"] - piece[0]["start"]
        if span > ears_score.GROUP_MAX_SPAN + 1e-6:
            raise AssertionError(f"a {span:.2f}s phrase survived the cut")


@check("two short blocks stay two phrases instead of being merged")
def test_group_does_not_merge_short_blocks():
    # The accepted baseline freezes boundaries before it reads words, so a 1.8 s
    # phrase stays a 1.8 s phrase: it is not a stub to be glued to its neighbour.
    notes = notes_from([(1.0, 0.8, 60), (2.0, 0.8, 62), (10.0, 0.8, 64), (11.0, 0.8, 65)])
    pieces = ears_score.group(notes)
    if len(pieces) != 2:
        raise AssertionError(f"expected 2 phrases, got {len(pieces)}")


@check("a word goes to the phrase whose span holds its middle")
def test_assignment_by_middle():
    notes = notes_from([(1.0, 1.0, 60), (10.0, 1.0, 64)])
    units = words_from([("a", 1.1, 1.3), ("b", 10.1, 10.3)])
    phrases = ears_score.phrases_from(notes, units, 20.0)
    if [unit["text"] for unit in phrases[0]["units"]] != ["a"]:
        raise AssertionError(f"the first word went elsewhere: {phrases[0]['units']}")
    if [unit["text"] for unit in phrases[1]["units"]] != ["b"]:
        raise AssertionError(f"the second word went elsewhere: {phrases[1]['units']}")
    if abs(phrases[0]["limit"] - phrases[1]["start"]) > 1e-9:
        raise AssertionError("a phrase is bounded by where the next one starts")
    if abs(phrases[-1]["limit"] - 20.0) > 1e-9:
        raise AssertionError("the last phrase is bounded by the song's end")


@check("an interlude is never counted into the phrase in front of it")
def test_interlude_stays_outside_the_phrase():
    notes = notes_from([(1.0, 1.0, 60), (2.1, 1.0, 62), (10.0, 1.0, 64), (11.1, 1.0, 65)])
    units = words_from([("a", 1.1, 1.3), ("b", 10.1, 10.3)])
    _four, review, report = ears_score.build(notes, units, None, 20.0, "en")
    if report["phrases"] != 2:
        raise AssertionError(f"expected 2 phrases, got {report['phrases']}")
    first, second = review
    if first["end"] > second["start"]:
        raise AssertionError(f"the 6.9 s interlude reached the earlier phrase: {first}")
    if abs(first["end"] - 3.1) > 1e-6:
        raise AssertionError(f"the phrase must end on its last note, not 3.1: {first['end']}")


@check("fit labels notes in word order and never invents an attack")
def test_fit_order_preserving():
    notes = notes_from([(1.0, 0.5, 60), (1.6, 0.5, 62), (2.2, 0.5, 64)])
    words = words_from([("a", 1.0, 1.4), ("b", 1.55, 2.0), ("c", 2.2, 2.6)])
    fitted = ears_score.fit(notes, words, None, 20.0)
    labels = [note[3] for note in fitted["four"]]
    if labels != ["a", "b", "c"]:
        raise AssertionError(f"unexpected labels: {labels}")
    if fitted["unmatched"]:
        raise AssertionError(f"no word should be unmatched: {fitted['unmatched']}")
    if len(fitted["four"]) != len(notes):
        raise AssertionError("fit must not add notes")


@check("a second syllable sung inside one long note splits it, and the fix is recorded")
def test_repair_splits_a_merged_note():
    # One 2 s note carrying two syllables: the DP attaches the first and refuses
    # the second (its onset is more than a second away), so repair cuts the note.
    notes = notes_from([(1.0, 2.0, 60)])
    words = words_from([("a", 1.0, 1.6), ("b", 2.2, 2.8)])
    phrase = {"start": 1.0, "end": 3.0, "notes": notes, "units": words, "limit": 20.0}
    four, unmatched, tail, ops = ears_score.repair(phrase, None)
    lyrics = [note[3] for note in four]
    if lyrics != ["a", "b"]:
        raise AssertionError(f"expected a,b on two notes, got {lyrics}")
    if unmatched:
        raise AssertionError(f"nothing should stay unmatched: {unmatched}")
    if tail != 0.0:
        raise AssertionError("no f0 curve means no tail extension")
    if not ops or ops[0]["how"] not in ("split_note", "split_tail"):
        raise AssertionError(f"the cut must be recorded: {ops}")
    if four[0][0] + four[0][1] > four[1][0] + 1e-6:
        raise AssertionError("split pieces must not overlap")


@check("equal counts reflow in order, with no distance guard of the baseline's own")
def test_reflow_has_no_added_distance_limit():
    # Two notes, two words, and the second word was heard three seconds late.
    # The accepted baseline assigns in order and records the fix; a distance
    # guard invented on top of it would refuse instead.
    notes = notes_from([(1.0, 0.5, 60), (1.6, 0.5, 62)])
    words = words_from([("a", 1.0, 1.4), ("b", 4.0, 4.4)])
    phrase = {"start": 1.0, "end": 2.1, "notes": notes, "units": words, "limit": 20.0}
    four, unmatched, _tail, ops = ears_score.repair(phrase, None)
    if [note[3] for note in four] != ["a", "b"]:
        raise AssertionError(f"the words must be assigned in order: {four}")
    if unmatched:
        raise AssertionError(f"the count matches, so nothing is left over: {unmatched}")
    if not any(op["how"] == "reflow_notes" for op in ops):
        raise AssertionError(f"the reflow must be recorded: {ops}")


@check("a phrase that starts on an unlabelled note keeps its syllable on the onset")
def test_preserve_onset_moves_the_syllable_not_the_note():
    four = [[1.0, 0.5, 60, ""], [1.6, 0.5, 62, "la"], [2.2, 0.5, 64, ""]]
    ops = []
    ears_score.preserve_onset(four, ops)
    if [note[3] for note in four] != ["la", "", ""]:
        raise AssertionError(f"the syllable must move to the onset: {four}")
    if four[0][:3] != [1.0, 0.5, 60] or four[1][:3] != [1.6, 0.5, 62]:
        raise AssertionError("only the lyric moves; the notes stay where they were sung")
    if not ops or ops[0]["how"] != "onset_shift":
        raise AssertionError(f"the move must be recorded: {ops}")


@check("the raw pass keeps the empty onset and the review pass fills it")
def test_review_layer_is_the_only_place_the_onset_moves():
    notes = notes_from([(1.0, 0.5, 60), (1.6, 0.5, 62)])
    units = words_from([("la", 1.6, 1.9)])
    raw, _raw_review, _raw_report = ears_score.build(notes, units, None, 20.0, "en", review=False)
    if [note[3] for note in raw] != ["", "la"]:
        raise AssertionError(f"the raw pass must not move the lyric: {raw}")
    reviewed, review_rows, _report = ears_score.build(notes, units, None, 20.0, "en")
    if [note[3] for note in reviewed] != ["la", ""]:
        raise AssertionError(f"the review pass must fill the onset: {reviewed}")
    if review_rows[0]["no_initial_lyric"]:
        raise AssertionError("after the review the phrase starts on a lyric")


@check("the whole score keeps every word it could place and reports the rest")
def test_build_reports_missing_words():
    notes = notes_from([(1.0, 0.5, 60), (6.0, 0.5, 62)])
    units = words_from([("one", 1.0, 1.5), ("two", 3.0, 3.5)])
    four, review, report = ears_score.build(notes, units, None, 20.0, "en")
    # The 4.5 s rest ends the phrase, so the second note is its own phrase; the
    # word sung in the middle of the rest has no note of its own to sit on.
    if report["phrases"] != 2:
        raise AssertionError(f"expected 2 phrases, got {report['phrases']}")
    placed = [lyric for _s, _d, _m, lyric in four if lyric]
    if "one" not in placed:
        raise AssertionError(f"the first word must be placed: {placed}")
    if report["missing_count"] != 1 or report["missing"][0]["text"] != "two":
        raise AssertionError(f"the word with no room must be reported: {report['missing']}")
    if not any(review):
        raise AssertionError("review entries are part of the score")


@check("three short blocks stay three phrases and every word stays on its note")
def test_build_keeps_short_blocks_apart():
    notes = notes_from([(1.0, 0.6, 60), (1.8, 0.6, 62),
                        (3.0, 0.6, 64), (3.8, 0.6, 65),
                        (5.0, 0.6, 67), (5.7, 0.6, 69)])
    units = words_from([("a", 1.0, 1.4), ("b", 3.0, 3.4), ("c", 5.0, 5.4)])
    four, _review, report = ears_score.build(notes, units, None, 20.0, "en")
    if report["phrases"] != 3:
        raise AssertionError(f"the three blocks are three phrases, got {report['phrases']}")
    placed = [lyric for _s, _d, _m, lyric in four if lyric]
    if placed != ["a", "b", "c"]:
        raise AssertionError(f"every word must stay on its note: {placed}")


@check("build reads its boundaries from the note grid, so no envelope is needed")
def test_build_needs_no_envelope():
    notes = notes_from([(1.0, 0.5, 60), (6.0, 0.5, 62)])
    _four, _review, report = ears_score.build(notes, [], None, 20.0, "en")
    if report["phrases"] != 2:
        raise AssertionError(f"the 4.5 s rest is a boundary, got {report['phrases']} phrase(s)")


@check("a word sung entirely on silence is dropped, never sung")
def test_word_gate_drops_silence():
    rms, t = envelope_from([(2.0, 4.0)])
    words = [{"text": "real", "start": 2.2, "end": 2.8, "text_raw": "real"},
             {"text": "ghost", "start": 10.0, "end": 10.5, "text_raw": "ghost"}]
    units, dropped = ears_words.read_units(words, "en", rms, t, 20.0, span_median)
    if [unit["text"] for unit in units] != ["real"]:
        raise AssertionError(f"only the voiced word survives: {units}")
    if len(dropped) != 1 or dropped[0]["why"] != "word on silence (gate)":
        raise AssertionError(f"the drop must be recorded: {dropped}")


@check("a word whose span starts in a rest is kept when it was actually sung")
def test_word_gate_keeps_a_word_that_overlaps_voice():
    # ASR often puts a pickup word's start in the silence before it (段首抢拍).
    # Its span median is silence, but 0.2 s of it is sung, so dropping it loses a
    # real syllable. The gate must ask "is any of it voiced", not "is the median
    # quiet".
    rms, t = envelope_from([(1.8, 3.0)])
    words = [{"text": "pickup", "start": 0.4, "end": 2.0, "text_raw": "pickup"}]
    units, dropped = ears_words.read_units(words, "en", rms, t, 20.0, span_median)
    if [unit["text"] for unit in units] != ["pickup"]:
        raise AssertionError(f"the sung word must survive, dropped={dropped}")
    if dropped:
        raise AssertionError(f"nothing should be dropped here: {dropped}")


@check("punctuation is not a lyric and an English contraction is restored")
def test_clean_text_and_contractions():
    # The straight apostrophe is punctuation to the tokenizer, exactly as in the
    # baseline: "I've" becomes "Ive" and the contraction table puts it back.
    if ears_words.clean_text("I've,") != "Ive":
        raise AssertionError("the apostrophe is stripped with the other punctuation")
    rms, t = envelope_from([(1.0, 5.0)])
    words = [{"text": "dont", "start": 1.2, "end": 1.6, "text_raw": "dont"},
             {"text": "?", "start": 1.7, "end": 1.8, "text_raw": "?"}]
    units, dropped = ears_words.read_units(words, "en", rms, t, 20.0, span_median)
    if units[0]["text"] != "Don't":
        raise AssertionError(f"contraction not restored: {units[0]}")
    if len(dropped) != 1 or "punctuation" not in dropped[0]["why"]:
        raise AssertionError(f"punctuation must be dropped: {dropped}")


@check("a Chinese unit with several characters splits onto its characters")
def test_chinese_char_split():
    units = [{"text": "无眠", "start": 1.0, "end": 1.4, "text_raw": "无眠"}]
    split = ears_words.split_units_by_char(units)
    if [unit["text"] for unit in split] != ["无", "眠"]:
        raise AssertionError(f"expected two characters: {split}")
    if abs(split[0]["start"] - 1.0) > 1e-9 or abs(split[1]["start"] - 1.2) > 1e-9:
        raise AssertionError("the characters share the word's span equally")


@check("Whisper is handed samples, never a path it would re-decode through PyAV")
def test_transcribe_hands_samples_not_a_path():
    # faster-whisper decodes any non-array input itself, and 1.2.1 passes
    # `metadata_errors` to av.open — a keyword PyAV 19 removed, so a path fails
    # before a single sample is read. The engine must hand it the signal it has
    # already decoded.
    calls = {}

    class Word:
        def __init__(self, start, end, text):
            self.start, self.end, self.word = start, end, text

    class Segment:
        def __init__(self):
            self.start, self.text = 0.0, "ab"
            self.words = [Word(0.5, 0.9, "ab")]

    class Model:
        def transcribe(self, audio, **kwargs):
            calls["audio"], calls["kwargs"] = audio, kwargs
            info = type("Info", (), {"language": "en"})()
            return iter([Segment()]), info

    signal = np.zeros(44100, dtype=np.float32)
    words, detected = ears_words.transcribe(Model(), signal, rate=44100)
    audio = calls["audio"]
    if not isinstance(audio, np.ndarray):
        raise AssertionError(f"the model was handed {type(audio).__name__}; a path is re-decoded")
    if audio.dtype != np.float32 or audio.ndim != 1:
        raise AssertionError(f"expected a mono float32 array, got {audio.dtype} {audio.shape}")
    if abs(len(audio) - 16000) > 1:
        raise AssertionError(f"44100 samples became {len(audio)}; Whisper reads 16 kHz")
    if calls["kwargs"].get("word_timestamps") is not True:
        raise AssertionError("word timing is why this path exists")
    if detected != "en" or [word["text_raw"] for word in words] != ["ab"]:
        raise AssertionError(f"the word list must survive: {words}")


@check("a 16 kHz signal is passed through unchanged")
def test_whisper_audio_keeps_16k():
    signal = np.linspace(-0.5, 0.5, 16000, dtype=np.float32)
    audio = ears_words.whisper_audio(signal, 16000)
    if audio.shape != signal.shape or not np.array_equal(audio, signal):
        raise AssertionError("already-16 kHz audio must not be resampled")


@check("empty audio is refused instead of sent to Whisper as silence")
def test_whisper_audio_rejects_empty():
    try:
        ears_words.whisper_audio(np.zeros(0, dtype=np.float32), 44100)
    except ValueError:
        return
    raise AssertionError("an empty signal must fail, not become a silent transcript")


@check("Traditional Chinese is converted when zhconv is available")
def test_simplified_conversion():
    try:
        import zhconv  # noqa: F401
    except Exception:
        return  # the installer brings zhconv; without it the text stays as heard
    converted = ears_words.to_simplified("無眠轉朱閣")
    if converted != "无眠转朱阁":
        raise AssertionError(f"conversion failed: {converted}")
    if ears_words.to_simplified("Moon River") != "Moon River":
        raise AssertionError("English must be untouched")


@check("an empty melody produces an empty score instead of an error")
def test_empty_inputs():
    four, review, report = ears_score.build([], [], None, 0.0, "en")
    if four != [] or review != [] or report["phrases"] != 0:
        raise AssertionError("empty input must answer honestly")


def main():
    failures = [item for item in results if not item["ok"]]
    print(json.dumps({"checks": len(results), "failed": len(failures), "results": results},
                     ensure_ascii=False))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
