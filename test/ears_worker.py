# -*- coding: utf-8 -*-
"""Retry behaviour of the ears worker, with the models stubbed out.

The reported failure is a retry that separated a song once, crashed in
transcription, and then analysed the original mix instead of the vocal it had
already isolated — which turns an interlude into false notes. These checks pin
the contract that makes a retry safe: the separated vocal is recorded by content
before a later step can fail, a retry in the same job folder reuses it, a changed
source or a damaged vocal is refused instead of silently swapped for the mix, and
a transcript from another signal is never attached to the notes.

Separation, transcription and note estimation are small stubs here so this runs
in a second without 900 MB of weights; the real model-driven path is covered by
test/ears-real.mjs. Run directly (`python -X utf8 test/ears_worker.py`) or through
`node test/ears-engine.mjs`, which finds an interpreter with numpy + soundfile.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sys
import tempfile
import traceback
from contextlib import contextmanager
from types import SimpleNamespace

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = os.path.join(os.path.dirname(HERE), "engine")
if ENGINE not in sys.path:
    sys.path.insert(0, ENGINE)

import numpy as np  # noqa: E402

import ears_common as common  # noqa: E402
import ears_game  # noqa: E402
import ears_sep  # noqa: E402
import ears_words  # noqa: E402
import ears_worker  # noqa: E402

SR = common.SR
RESULTS = []
STORE = {"separations": 0, "sessions": 0, "whisper_loads": 0, "transcribes": 0,
         "game_loads": 0, "covers": 0, "transcribe_fails": False, "transcript": None}
DEFAULT_WORDS = [
    {"start": 0.4, "end": 0.8, "text_raw": "la", "seg_start": 0.0, "seg_text": "la"},
    {"start": 1.0, "end": 1.4, "text_raw": "li", "seg_start": 0.0, "seg_text": "la li"},
    {"start": 1.6, "end": 2.0, "text_raw": "lu", "seg_start": 0.0, "seg_text": "la li lu"},
]
DEFAULT_NOTES = [
    {"start": 0.4, "dur": 0.4, "midi": 60, "raw_pitch": 60.0},
    {"start": 1.0, "dur": 0.4, "midi": 62, "raw_pitch": 62.0},
    {"start": 1.6, "dur": 0.4, "midi": 64, "raw_pitch": 64.0},
]


def check(name):
    def wrapper(fn):
        try:
            reset()
            fn()
            RESULTS.append({"name": name, "ok": True})
        except Exception as error:  # noqa: BLE001 - the report needs the reason
            RESULTS.append({"name": name, "ok": False,
                            "error": f"{type(error).__name__}: {error}",
                            "trace": traceback.format_exc()[-800:]})
        return fn
    return wrapper


def reset():
    for key in STORE:
        if key == "transcribe_fails":
            STORE[key] = False
        elif key == "transcript":
            STORE[key] = None
        else:
            STORE[key] = 0


def assert_true(value, message):
    if not value:
        raise AssertionError(message)


def assert_equal(value, expected, message):
    if value != expected:
        raise AssertionError(f"{message}: expected {expected!r}, got {value!r}")


def digest(path):
    hasher = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            hasher.update(block)
    return hasher.hexdigest()


def tone(seconds=3.0, freq=440.0):
    t = np.arange(int(seconds * SR), dtype=np.float64) / SR
    return (0.25 * np.sin(2 * np.pi * freq * t)).astype(np.float32)


def write_source(path, seconds=3.0, freq=440.0):
    common.write_wav(path, tone(seconds, freq), SR, "FLOAT")


# --- model stubs ---------------------------------------------------------------

def fake_load_session(model_path, threads=4):
    STORE["sessions"] += 1
    return object()


def fake_separate_file(source, out_dir, session, triple=False, ffmpeg=None):
    STORE["separations"] += 1
    os.makedirs(out_dir, exist_ok=True)
    vocal = tone(3.0, 550.0)
    vocal_path = os.path.join(out_dir, "vocal.wav")
    common.write_wav(vocal_path, vocal, SR, "FLOAT")
    common.write_wav(os.path.join(out_dir, "backing.wav"), np.zeros_like(vocal), SR, "FLOAT")
    info = {
        "input": os.path.basename(str(source)),
        "frames": int(len(vocal)),
        "rate": SR,
        "peak": float(np.abs(vocal).max()),
        "passes": 3 if triple else 1,
        "vocal_sha256": digest(vocal_path),
    }
    common.dump_json(os.path.join(out_dir, "info.json"), info)
    return info


def fake_load_whisper(model_dir, threads=4):
    STORE["whisper_loads"] += 1
    return object()


def fake_transcribe(model, samples, rate=SR, language=None, beam_size=5):
    if STORE["transcribe_fails"]:
        raise RuntimeError("stub transcription crashed")
    STORE["transcribes"] += 1
    words = DEFAULT_WORDS if STORE["transcript"] is None else STORE["transcript"]
    return [dict(word) for word in words], "en"


class FakeGameModel:
    def __init__(self, model_dir, threads=4):
        STORE["game_loads"] += 1


def fake_cover(model, y, win=30.0, hop=25.0):
    STORE["covers"] += 1
    stats = {"windows": 1, "kept": len(DEFAULT_NOTES), "dropped_outside_core": 0,
             "merged_glue": 0, "overlap_fixed": 0, "seg_radius": 0.02,
             "win": win, "hop": hop, "song_dur": 3.0}
    return [dict(note) for note in DEFAULT_NOTES], stats


ears_sep.load_session = fake_load_session
ears_sep.separate_file = fake_separate_file
ears_words.load_model = fake_load_whisper
ears_words.transcribe = fake_transcribe
ears_game.GameModel = FakeGameModel
ears_game.cover = fake_cover


# --- fixtures ------------------------------------------------------------------

@contextmanager
def workspace():
    root = tempfile.mkdtemp(prefix="anyaudio-ears-retry-")
    try:
        parts = SimpleNamespace(root=root)
        parts.uvr = os.path.join(root, "UVR-MDX-NET-Voc_FT.onnx")
        with open(parts.uvr, "wb") as handle:
            handle.write(b"stub-separation-model")
        parts.whisper = os.path.join(root, "whisper")
        parts.game = os.path.join(root, "game")
        os.makedirs(parts.whisper, exist_ok=True)
        os.makedirs(parts.game, exist_ok=True)
        parts.source = os.path.join(root, "song.wav")
        write_source(parts.source)
        parts.out = os.path.join(root, "job")
        # The Chinese engine is a child process, so the test writes a small
        # adapter that answers in the same shape as the real one.
        parts.funasr = {}
        for key in ("asr", "vad", "punc"):
            folder = os.path.join(root, "funasr", key)
            os.makedirs(folder, exist_ok=True)
            parts.funasr[key] = folder
        parts.zh_python = sys.executable
        parts.zh_worker = os.path.join(root, "fake_zh_adapter.py")
        with open(parts.zh_worker, "w", encoding="utf-8") as handle:
            handle.write(FAKE_ZH_ADAPTER)
        parts.zh_worker_fails = os.path.join(root, "fake_zh_adapter_failing.py")
        with open(parts.zh_worker_fails, "w", encoding="utf-8") as handle:
            handle.write(FAKE_ZH_ADAPTER_FAILING)
        yield parts
    finally:
        shutil.rmtree(root, ignore_errors=True)


FAKE_ZH_ADAPTER = '''
import json, sys
request = json.load(open(sys.argv[sys.argv.index("--request") + 1], encoding="utf-8"))
words = [
    {"start": 0.4, "end": 0.7, "text_raw": "\\u95f9", "seg_start": 0.0, "seg_text": "\\u95f9\\u949f"},
    {"start": 0.9, "end": 1.2, "text_raw": "\\u949f", "seg_start": 0.0, "seg_text": "\\u95f9\\u949f"},
    {"start": 1.4, "end": 1.7, "text_raw": "\\u54cd", "seg_start": 0.0, "seg_text": "\\u95f9\\u949f"},
]
json.dump({"ok": True, "engine": "funasr-seaco-paraformer-zh", "language": "zh",
           "sentences": 1, "words": words},
          open(request["resultPath"], "w", encoding="utf-8"), ensure_ascii=False)
print(json.dumps({"ok": True}))
'''

FAKE_ZH_ADAPTER_FAILING = '''
import json, sys
request = json.load(open(sys.argv[sys.argv.index("--request") + 1], encoding="utf-8"))
json.dump({"ok": False, "code": "ZH_TRANSCRIBE_FAILED", "error": "stub Chinese engine crashed"},
          open(request["resultPath"], "w", encoding="utf-8"), ensure_ascii=False)
print(json.dumps({"ok": False}))
sys.exit(1)
'''


def job(parts, tasks, **extra):
    document = {
        "outDir": extra.pop("out_dir", parts.out),
        "input": extra.pop("input", parts.source),
        "tasks": tasks,
        "uvr": extra.pop("uvr", parts.uvr),
        "whisper": parts.whisper,
        "whisperLegacy": extra.pop("legacy", None),
        "funasr": extra.pop("funasr", None),
        "zhPython": extra.pop("zh_python", None),
        "funasrWorker": extra.pop("zh_worker", None),
        "game": parts.game,
        "language": extra.pop("language", "en"),
        "lyrics": extra.pop("lyrics", ""),
        "triple": extra.pop("triple", False),
        "pitch": False,
        "threads": 1,
        "ffmpeg": "ffmpeg",
    }
    document.update(extra)
    return document


def read_json(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def record_path(parts):
    return os.path.join(parts.out, "separation.json")


# --- checks --------------------------------------------------------------------

@check("separation is recorded by content before a later stage can crash")
def test_record_is_written_before_transcription():
    with workspace() as parts:
        STORE["transcribe_fails"] = True
        result = ears_worker.run(job(parts, ["separate", "transcribe"]))
        assert_equal(result["ok"], False, "the crashed job is a named failure")
        assert_equal(result["code"], "TASK_FAILED", "the crash keeps its code")
        assert_true(os.path.isfile(record_path(parts)), "the record survives the crash")
        document = read_json(record_path(parts))
        assert_equal(document["kind"], "anyaudio-ears-separation", "the record names its kind")
        assert_equal(document["input"]["sha256"], digest(parts.source), "the input is recorded by content")
        assert_equal(document["vocal"]["sha256"], digest(os.path.join(parts.out, "stems", "vocal.wav")),
                     "the vocal is recorded by content")
        assert_equal(document["separation"]["passes"], 1, "one pass is recorded")
        assert_equal(document["separation"]["model"]["name"], os.path.basename(parts.uvr),
                     "the model is recorded")
        assert_true("timings" in result and "separate" in result["timings"],
                    "the failure still reports the stage times")

        # The reported failure, replayed: separation succeeded, transcription
        # crashed, and the retry asked for transcribe + score. It must reuse the
        # vocal separated before the crash, not the original mix.
        STORE["transcribe_fails"] = False
        retry = ears_worker.run(job(parts, ["transcribe", "score"]))
        assert_equal(retry["ok"], True, "the retry after the crash succeeds")
        assert_equal(retry["analysis"]["kind"], "vocal", "the retry analyses the vocal")
        assert_equal(retry["analysis"]["reused"], True, "the vocal separated before the crash is reused")
        assert_equal(STORE["separations"], 1, "the retry never separates again")
        assert_true(not os.path.isfile(os.path.join(parts.out, "analysis.wav")),
                    "the retry never decodes the original mix")


@check("a retry analyses the separated vocal, not the original mix")
def test_retry_reuses_the_vocal():
    with workspace() as parts:
        first = ears_worker.run(job(parts, ["separate", "transcribe"]))
        assert_equal(first["ok"], True, "the first job separates and transcribes")
        assert_equal(first["analysis"]["kind"], "vocal", "a fresh separation is the analysed signal")
        vocal = os.path.join(parts.out, "stems", "vocal.wav")

        second = ears_worker.run(job(parts, ["transcribe", "score"]))
        assert_equal(second["ok"], True, "the retry succeeds")
        assert_equal(second["analysis"]["kind"], "vocal", "the retry must analyse the vocal")
        assert_equal(second["analysis"]["reused"], True, "the retry reuses the separation")
        assert_equal(os.path.normcase(second["products"]["analysis"]), os.path.normcase(vocal),
                     "the reported analysis source is the vocal file")
        assert_true(not os.path.isfile(os.path.join(parts.out, "analysis.wav")),
                    "the original mix was never decoded again")
        assert_equal(STORE["separations"], 1, "no second separation ran")
        assert_true(os.path.isfile(os.path.join(parts.out, "score.json")), "the score is written")
        assert_equal(second["reuse"]["separation"], "reused-separation", "the reuse is reported")
        assert_equal(second["reuse"]["words"], "fresh", "newly transcribed words are not called reused")
        assert_true("timings" in second and "total" in second["timings"], "step times are reported")


@check("asking for all three tasks again does not separate twice")
def test_separate_task_reuses_its_own_product():
    with workspace() as parts:
        first = ears_worker.run(job(parts, ["separate", "transcribe", "score"]))
        assert_equal(first["ok"], True, "the first full job succeeds")
        second = ears_worker.run(job(parts, ["separate", "transcribe", "score"]))
        assert_equal(second["ok"], True, "the second full job succeeds")
        assert_equal(STORE["separations"], 1, "separation ran once")
        assert_equal(second["products"]["stems"]["reused"], True, "the stems are reported as reused")
        assert_equal(second["timings"].get("separate", 0), 0, "no separation time was spent")


@check("a changed source is refused instead of silently analysed as the mix")
def test_changed_source_is_refused():
    with workspace() as parts:
        ears_worker.run(job(parts, ["separate", "transcribe"]))
        write_source(parts.source, 3.0, 330.0)  # same length, different audio

        blocked = ears_worker.run(job(parts, ["transcribe", "score"]))
        assert_equal(blocked["ok"], False, "the retry refuses")
        assert_equal(blocked["code"], "SEPARATION_STALE", "the failure is named")
        assert_equal(blocked.get("reason"), "input-changed", "the reason is the changed input")
        assert_true(not os.path.isfile(os.path.join(parts.out, "analysis.wav")),
                    "the mix was not decoded as a fallback")

        again = ears_worker.run(job(parts, ["separate", "transcribe"]))
        assert_equal(again["ok"], True, "an explicit separation is allowed to run again")
        assert_equal(STORE["separations"], 2, "the second separation ran")
        assert_equal(again["analysis"]["reused"], False, "the analysed vocal is a fresh product")
        document = read_json(record_path(parts))
        assert_equal(document["input"]["sha256"], digest(parts.source), "the record follows the new source")


@check("a damaged vocal is never reused")
def test_corrupt_vocal_is_refused():
    with workspace() as parts:
        ears_worker.run(job(parts, ["separate", "transcribe"]))
        vocal = os.path.join(parts.out, "stems", "vocal.wav")
        with open(vocal, "wb") as handle:
            handle.write(b"RIFF")

        blocked = ears_worker.run(job(parts, ["transcribe", "score"]))
        assert_equal(blocked["ok"], False, "the retry refuses")
        assert_equal(blocked["code"], "SEPARATION_STALE", "the failure is named")
        assert_equal(blocked.get("reason"), "vocal-corrupt", "the reason is the damaged vocal")

        again = ears_worker.run(job(parts, ["separate", "transcribe"]))
        assert_equal(again["ok"], True, "separation can repair the job folder")
        assert_equal(STORE["separations"], 2, "the repair re-separated")


@check("a changed separation model is re-run when separation is requested")
def test_model_change_forces_separation():
    with workspace() as parts:
        ears_worker.run(job(parts, ["separate", "transcribe"]))
        with open(parts.uvr, "wb") as handle:
            handle.write(b"stub-separation-model-v2")

        retry = ears_worker.run(job(parts, ["transcribe", "score"]))
        assert_equal(retry["ok"], True, "analysis-only retry still uses the verified vocal")
        assert_equal(retry["analysis"]["modelChanged"], True, "the changed model is reported")

        again = ears_worker.run(job(parts, ["separate", "transcribe"]))
        assert_equal(STORE["separations"], 2, "a separate task with another model separates again")
        assert_equal(again["analysis"]["reused"], False, "the new separation is the analysed signal")


@check("another pass count is another product")
def test_pass_count_is_part_of_the_identity():
    with workspace() as parts:
        ears_worker.run(job(parts, ["separate"], triple=False))
        ears_worker.run(job(parts, ["separate"], triple=True))
        assert_equal(STORE["separations"], 2, "three passes must not reuse the one-pass vocal")
        assert_equal(read_json(record_path(parts))["separation"]["passes"], 3, "the record follows the passes")


@check("a transcript from another signal is refused, a legacy one is labelled")
def test_stale_words_are_refused():
    with workspace() as parts:
        ears_worker.run(job(parts, ["separate", "transcribe", "score"]))
        meta_path = os.path.join(parts.out, "words.meta.json")
        assert_true(os.path.isfile(meta_path), "the transcript is bound to its signal")

        document = read_json(meta_path)
        document["analysis"]["sha256"] = "0" * 64
        common.dump_json(meta_path, document)
        os.remove(os.path.join(parts.out, "score.json"))

        blocked = ears_worker.run(job(parts, ["score"]))
        assert_equal(blocked["ok"], False, "the stale transcript is refused")
        assert_equal(blocked["code"], "STALE_WORDS", "the failure names stale words")
        assert_true(not os.path.isfile(os.path.join(parts.out, "score.json")),
                    "no score was built from the stale words")

        os.remove(meta_path)
        legacy = ears_worker.run(job(parts, ["score"]))
        assert_equal(legacy["ok"], True, "an older words.json still scores")
        assert_equal(legacy["reuse"]["words"], "legacy-unverified", "but it is labelled unverified")
        assert_true(os.path.isfile(os.path.join(parts.out, "score.json")), "the score is written")


@check("a job that never separated analyses the mix and says so")
def test_plain_job_analyses_the_mix():
    with workspace() as parts:
        result = ears_worker.run(job(parts, ["transcribe"]))
        assert_equal(result["ok"], True, "the job succeeds")
        assert_equal(result["analysis"]["kind"], "mix", "the mix is the analysed signal")
        assert_equal(result["analysis"]["reused"], False, "nothing was reused")
        assert_equal(result["reuse"]["separation"], "none", "no separation record is claimed")
        assert_true(os.path.isfile(os.path.join(parts.out, "analysis.wav")), "the mix was decoded once")
        assert_true(not os.path.isfile(record_path(parts)), "no separation record is invented")
        assert_equal(os.path.basename(result["products"]["analysis"]), "analysis.wav",
                     "the analysis product is the decoded mix")


@check("an empty transcript still falls back to the supplied lyrics")
def test_empty_transcript_uses_lyrics():
    with workspace() as parts:
        STORE["transcript"] = []
        result = ears_worker.run(job(parts, ["separate", "transcribe", "score"], lyrics="一二三"))
        assert_equal(result["ok"], True, "the job succeeds with the lyric sheet")
        assert_equal(result["reuse"]["words"], "estimated", "the fallback timing is labelled")
        assert_true(os.path.isfile(os.path.join(parts.out, "score.json")), "a score is written")


@check("an older job folder is adopted from its stems instead of being re-separated")
def test_legacy_stems_are_adopted():
    with workspace() as parts:
        stems = os.path.join(parts.out, "stems")
        os.makedirs(stems, exist_ok=True)
        vocal = os.path.join(stems, "vocal.wav")
        common.write_wav(vocal, tone(3.0, 550.0), SR, "FLOAT")
        common.write_wav(os.path.join(stems, "backing.wav"), np.zeros_like(tone(3.0)), SR, "FLOAT")
        common.dump_json(os.path.join(stems, "info.json"), {
            "input": os.path.basename(parts.source), "frames": int(3.0 * SR), "rate": SR,
            "peak": 0.25, "passes": 1, "vocal_sha256": digest(vocal),
        })

        result = ears_worker.run(job(parts, ["transcribe", "score"]))
        assert_equal(result["ok"], True, "the retry succeeds")
        assert_equal(result["analysis"]["kind"], "vocal", "the existing vocal is reused")
        assert_equal(result["analysis"]["reused"], True, "it is reported as reused")
        assert_equal(STORE["separations"], 0, "nothing was separated again")
        assert_true(os.path.isfile(record_path(parts)), "the adopted job gets a record")

        again = ears_worker.run(job(parts, ["transcribe"]))
        assert_equal(again["ok"], True, "the upgraded record works")
        assert_equal(again["analysis"]["origin"], "manifest", "the second retry reads the record")


@check("stems without any record are refused, not mixed")
def test_unrecorded_stems_are_refused():
    with workspace() as parts:
        stems = os.path.join(parts.out, "stems")
        os.makedirs(stems, exist_ok=True)
        common.write_wav(os.path.join(stems, "vocal.wav"), tone(3.0, 550.0), SR, "FLOAT")

        result = ears_worker.run(job(parts, ["transcribe", "score"]))
        assert_equal(result["ok"], False, "unverifiable stems are refused")
        assert_equal(result["code"], "SEPARATION_STALE", "the failure is named")
        assert_equal(result.get("reason"), "unverified-stems", "the reason is the missing record")
        assert_true(not os.path.isfile(os.path.join(parts.out, "analysis.wav")),
                    "the mix was not decoded as a fallback")


@check("a source newer than the separated vocal is not adopted")
def test_newer_source_is_not_adopted():
    with workspace() as parts:
        stems = os.path.join(parts.out, "stems")
        os.makedirs(stems, exist_ok=True)
        vocal = os.path.join(stems, "vocal.wav")
        common.write_wav(vocal, tone(3.0, 550.0), SR, "FLOAT")
        common.dump_json(os.path.join(stems, "info.json"), {
            "input": os.path.basename(parts.source), "frames": int(3.0 * SR), "rate": SR,
            "peak": 0.25, "passes": 1, "vocal_sha256": digest(vocal),
        })
        stamp = os.path.getmtime(vocal) + 30
        os.utime(parts.source, (stamp, stamp))

        result = ears_worker.run(job(parts, ["transcribe", "score"]))
        assert_equal(result["ok"], False, "the stale pair is refused")
        assert_equal(result["code"], "SEPARATION_STALE", "the failure is named")
        assert_equal(result.get("reason"), "source-modified-after-separation",
                     "the reason is the newer source")


# --- one dictation entry, one engine per language ------------------------------

@check("Chinese goes to FunASR and the answer says which engine read it")
def test_chinese_uses_funasr():
    with workspace() as parts:
        result = ears_worker.run(job(parts, ["transcribe"], language="zh",
                                     funasr=parts.funasr, zh_python=parts.zh_python,
                                     zh_worker=parts.zh_worker))
        assert_equal(result["ok"], True, "the Chinese engine reads the track")
        assert_equal(result["transcribe"]["engine"], ears_words.ENGINE_ZH, "the accepted engine is named")
        assert_equal(result["transcribe"]["compliant"], True, "it is the accepted configuration")
        assert_equal(result["language"], "zh", "the language is reported")
        assert_equal(STORE["transcribes"], 0, "Whisper never ran for Chinese")
        document = read_json(result["products"]["words"])
        assert_equal(document["engine"], ears_words.ENGINE_ZH, "words.json records the engine")
        assert_equal(document["compliant"], True, "words.json records compliance")
        assert_equal(len(document["words"]), 3, "one word per character")


@check("without the Chinese environment the compatibility model is used and labelled")
def test_chinese_falls_back_to_small():
    with workspace() as parts:
        result = ears_worker.run(job(parts, ["transcribe"], language="zh", legacy=parts.whisper))
        assert_equal(result["ok"], True, "a compatible model still reads the track")
        assert_equal(result["transcribe"]["engine"], ears_words.ENGINE_LEGACY, "the fallback names itself")
        assert_equal(result["transcribe"]["compliant"], False, "and never claims to be accepted")
        assert_true("兼容" in (result["transcribe"]["note"] or ""), "the reason is stated")
        assert_equal(STORE["transcribes"], 1, "the compatibility model did the work")


@check("Chinese with no engine at all fails naming the item to install")
def test_chinese_without_engine():
    with workspace() as parts:
        result = ears_worker.run(job(parts, ["transcribe"], language="zh"))
        assert_equal(result["ok"], False, "there is nothing that can read Chinese")
        assert_equal(result["code"], "MISSING_COMPONENT", "the failure is named")
        assert_equal(result.get("component"), "transcribe-zh", "the Chinese pack is what to install")
        assert_equal(STORE["transcribes"], 0, "the English model was not quietly substituted")


@check("auto with Chinese lyrics goes to FunASR without loading Whisper")
def test_auto_uses_funasr_for_chinese_lyrics():
    with workspace() as parts:
        result = ears_worker.run(job(parts, ["transcribe"], language="auto", lyrics="闹钟响了",
                                     funasr=parts.funasr, zh_python=parts.zh_python,
                                     zh_worker=parts.zh_worker))
        assert_equal(result["ok"], True, "the Chinese engine runs")
        assert_equal(result["transcribe"]["engine"], ears_words.ENGINE_ZH, "the accepted engine")
        assert_equal(STORE["whisper_loads"], 0, "Whisper was never loaded")


@check("a Chinese engine that fails is reported, not hidden behind the small model")
def test_chinese_engine_failure_is_reported():
    with workspace() as parts:
        result = ears_worker.run(job(parts, ["transcribe"], language="zh",
                                     funasr=parts.funasr, zh_python=parts.zh_python,
                                     zh_worker=parts.zh_worker_fails, legacy=parts.whisper))
        assert_equal(result["ok"], False, "the failure is a failure")
        assert_equal(result["code"], "TASK_FAILED", "it is reported as a failed step")
        assert_true("stub Chinese engine crashed" in result["error"], "the engine's own reason survives")
        assert_equal(STORE["transcribes"], 0, "it did not fall back to the small model")


def main():
    failures = [item for item in RESULTS if not item["ok"]]
    print(json.dumps({"checks": len(RESULTS), "failed": len(failures), "results": RESULTS},
                     ensure_ascii=False))
    return 0 if not failures else 1


if __name__ == "__main__":
    raise SystemExit(main())
