# -*- coding: utf-8 -*-
"""Deterministic tests for the ears algorithms that need no model.

Run directly (`python -X utf8 test/ears_engine.py`) or through
`node test/ears-engine.mjs`, which finds an interpreter that can import numpy.
Everything here uses synthetic notes/words on purpose: the model-driven path is
exercised by the real-sample job, and a test must not need 900 MB of weights.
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


@check("a 0.9 s rest splits the melody into two phrases")
def test_phrase_split_by_long_rest():
    # Both halves are longer than the 3 s minimum, or the baseline's own rule
    # would merge them back into one phrase (which the next test covers).
    notes = notes_from([(1.0, 1.0, 60), (2.1, 1.0, 62), (3.2, 1.3, 64),
                        (10.0, 1.0, 64), (11.1, 1.0, 65), (12.2, 1.3, 66)])
    rms, t = envelope_from([(1.0, 4.5), (10.0, 13.5)])
    phrases, gaps, _snaps = ears_score.segment(notes, [], rms, t, span_median, span_voiced)
    if len(phrases) != 2:
        raise AssertionError(f"expected 2 phrases, got {len(phrases)}: {phrases}")
    if phrases[0]["note_from"] != 0 or phrases[1]["note_to"] != 5:
        raise AssertionError("every note must belong to exactly one phrase")
    if phrases[0]["end"] > phrases[1]["start"]:
        raise AssertionError("phrases overlap")


@check("two short phrases merge instead of leaving unsingable stubs")
def test_short_phrases_merge():
    notes = notes_from([(1.0, 0.8, 60), (2.0, 0.8, 62), (10.0, 0.8, 64), (11.0, 0.8, 65)])
    rms, t = envelope_from([(1.0, 2.8), (10.0, 11.8)])
    phrases, _gaps, _snaps = ears_score.segment(notes, [], rms, t, span_median, span_voiced)
    if len(phrases) != 1:
        raise AssertionError(f"two 1.8 s halves must merge into one phrase, got {len(phrases)}")


@check("a short gap with sound in it does not become a phrase boundary")
def test_short_gap_kept_inside_phrase():
    notes = notes_from([(1.0, 0.5, 60), (1.7, 0.5, 62), (2.3, 0.5, 64)])
    rms, t = envelope_from([(1.0, 2.8)])
    phrases, _gaps, _snaps = ears_score.segment(notes, [], rms, t, span_median, span_voiced)
    if len(phrases) != 1:
        raise AssertionError(f"expected 1 phrase, got {len(phrases)}")


@check("a phrase longer than 14 s is cut at an internal gap")
def test_long_phrase_split():
    pairs = []
    for index in range(30):
        start = 1.0 + index * 0.6
        pairs.append((start, 0.5, 60 + index % 5))
    notes = notes_from(pairs)
    rms, t = envelope_from([(1.0, 19.0)])
    phrases, _gaps, _snaps = ears_score.segment(notes, [], rms, t, span_median, span_voiced)
    if len(phrases) < 2:
        raise AssertionError(f"a 19 s melody must be split, got {len(phrases)}")
    for phrase in phrases:
        if phrase["end"] - phrase["start"] > ears_score.MAX_PHRASE + 2.0:
            raise AssertionError(f"phrase still too long: {phrase}")


@check("fit labels notes in word order and never invents an attack")
def test_fit_order_preserving():
    notes = notes_from([(1.0, 0.5, 60), (1.6, 0.5, 62), (2.2, 0.5, 64)])
    words = [
        {"text": "a", "start": 1.0, "end": 1.4},
        {"text": "b", "start": 1.55, "end": 2.0},
        {"text": "c", "start": 2.2, "end": 2.6},
    ]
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
    words = [
        {"text": "a", "start": 1.0, "end": 1.6},
        {"text": "b", "start": 2.2, "end": 2.8},
    ]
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


@check("the whole score keeps every word it could place and reports the rest")
def test_build_reports_missing_words():
    notes = notes_from([(1.0, 0.5, 60), (6.0, 0.5, 62)])
    words = [
        {"text": "one", "start": 1.0, "end": 1.5},
        {"text": "two", "start": 3.0, "end": 3.5},
    ]
    rms, t = envelope_from([(1.0, 1.6), (6.0, 6.6)])
    four, review, report = ears_score.build(notes, words, None, 20.0, "en", rms=rms, t=t)
    # Two 0.5 s blocks would each be a stub, so the 3 s rule merges them into one
    # phrase; the word between them still has no note of its own.
    if report["phrases"] != 1:
        raise AssertionError(f"expected the two short blocks to merge, got {report['phrases']} phrase(s)")
    placed = [lyric for _s, _d, _m, lyric in four if lyric]
    if "one" not in placed:
        raise AssertionError(f"the first word must be placed: {placed}")
    if report["missing_count"] != 1 or report["missing"][0]["text"] != "two":
        raise AssertionError(f"the word with no room must be reported: {report['missing']}")
    if not any(review):
        raise AssertionError("review entries are part of the score")


@check("the score's phrase boundaries obey the 3-14 s rule, not every short rest")
def test_build_merges_short_blocks():
    # Three note blocks separated by ordinary breaths: as blocks they are 1.4 s,
    # 1.4 s and 1.3 s, i.e. three phrases under the 3 s minimum. The score must
    # merge them into musical phrases instead of handing the person three stubs.
    notes = notes_from([(1.0, 0.6, 60), (1.8, 0.6, 62),
                        (3.0, 0.6, 64), (3.8, 0.6, 65),
                        (5.0, 0.6, 67), (5.7, 0.6, 69)])
    words = [
        {"text": "a", "start": 1.0, "end": 1.4},
        {"text": "b", "start": 3.0, "end": 3.4},
        {"text": "c", "start": 5.0, "end": 5.4},
    ]
    rms, t = envelope_from([(1.0, 2.4), (3.0, 4.4), (5.0, 6.3)])
    four, review, report = ears_score.build(notes, words, None, 20.0, "en", rms=rms, t=t)
    for phrase in review:
        span = phrase["end"] - phrase["start"]
        if span < ears_score.MIN_PHRASE - 0.5:
            raise AssertionError(f"a {span:.2f}s phrase reached the score: {phrase}")
    if report["phrases"] != 1:
        raise AssertionError(f"the three short blocks belong to one phrase, got {report['phrases']}")
    placed = [lyric for _s, _d, _m, lyric in four if lyric]
    if placed != ["a", "b", "c"]:
        raise AssertionError(f"every word must stay on its note: {placed}")


@check("a score without the envelope refuses instead of guessing boundaries")
def test_build_requires_envelope():
    notes = notes_from([(1.0, 0.5, 60)])
    try:
        ears_score.build(notes, [], None, 20.0, "en")
    except ValueError as error:
        if "envelope" not in str(error):
            raise
        return
    raise AssertionError("build must not silently fall back to a different segmentation")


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
