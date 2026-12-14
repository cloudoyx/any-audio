# -*- coding: utf-8 -*-
"""Ears worker: one job in, one JSON result out.

Invoked by the plugin, never by hand:

    python -X utf8 -B ears_worker.py --request job.json
    python -X utf8 -B ears_worker.py --check

`job.json` names the input, the output directory, which tasks to run, and where
the models are. The worker writes every product into the output directory and
the verdict into `result.json`; a missing model is a named failure
(`MISSING_COMPONENT`) so the caller can say "install this item" instead of
"something went wrong".

Tasks are independent and ordered: separate → transcribe → score. A person may
ask for only stems, only text, or only a score of a vocal they already have.

A retry is one job folder run again. The vocal that folder already separated is
recorded by content (`ears_resume`), so a retry that crashed in a later stage
analyses that vocal instead of falling back to the original mix; a changed
source, a damaged vocal or an older record is reported as `SEPARATION_STALE`
instead of quietly producing notes from a mix with instrumental interludes.
Every answer names the signal it actually analysed (`analysis`) and how long
each stage took (`timings`).

Nothing here downloads or installs: the installer owns that, and this file only
reads what is already on disk.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import ears_common as common  # noqa: E402
import ears_resume  # noqa: E402


def fail(code, message, stage=None, extra=None):
    payload = {"ok": False, "code": code, "error": message}
    if stage:
        payload["stage"] = stage
    if extra:
        payload.update(extra)
    return payload


def check_environment():
    """Report what this interpreter can import; the installer's last step."""
    report = {"ok": True, "python": sys.version.split()[0], "modules": {}}
    for name in ("numpy", "scipy", "soundfile", "onnxruntime", "faster_whisper", "parselmouth"):
        try:
            module = __import__(name)
            report["modules"][name] = getattr(module, "__version__", "ok")
        except Exception as error:  # noqa: BLE001 - every import failure is a fact
            report["ok"] = False
            report["modules"][name] = f"missing: {error}"
    return report


def decode_analysis(source, out_dir, ffmpeg):
    """Mono 44100 analysis signal, written once so every later step reads it."""
    stereo, _rate = common.load_stereo(source, ffmpeg=ffmpeg)
    mono = common.mono(stereo)
    path = os.path.join(out_dir, "analysis.wav")
    common.write_wav(path, mono, common.SR, "FLOAT")
    return path, mono


class Timer:
    """One stage's wall time; a failing stage still reports what it spent."""

    def __init__(self, timings, name):
        self.timings = timings
        self.name = name

    def __enter__(self):
        self.started = time.time()
        return self

    def __exit__(self, *_exc):
        self.timings[self.name] = self.timings.get(self.name, 0.0) + (time.time() - self.started)
        return False


def rounded(timings):
    return {key: round(float(value), 1) for key, value in timings.items()}


def stale_message(decision):
    detail = decision.get("detail") or "the separated vocal can no longer be trusted"
    return (f"{detail}. Rerun the separate task (or use a new job folder); analysing the "
            "original mix here is what put instrumental interludes into the score.")


def run(job):
    started = time.time()
    state = {"timings": {}, "analysis": None, "reuse": {"separation": "none", "words": "none"}}
    try:
        payload = run_job(job, state, started)
    except Exception as error:  # noqa: BLE001 - the caller needs the real reason
        payload = fail("TASK_FAILED", f"{type(error).__name__}: {error}",
                       extra={"trace": traceback.format_exc()[-2000:]})
    if not isinstance(payload, dict):
        payload = fail("TASK_FAILED", "the worker produced no result")
    if not payload.get("ok"):
        state["timings"].setdefault("total", time.time() - started)
        payload.setdefault("timings", rounded(state["timings"]))
        if state["analysis"]:
            payload.setdefault("analysis", state["analysis"])
        return payload
    # run_job measures the total before it writes report.json; keep that number
    # so the report and the answer do not disagree.
    state["timings"].setdefault("total", time.time() - started)
    payload["timings"] = rounded(state["timings"])
    payload["seconds"] = payload["timings"]["total"]
    payload["reuse"] = state["reuse"]
    return payload


def run_job(job, state, started):
    out_dir = os.path.abspath(job["outDir"])
    os.makedirs(out_dir, exist_ok=True)
    source = os.path.abspath(job["input"])
    if not os.path.isfile(source):
        return fail("INPUT_NOT_FOUND", f"input audio not found: {source}")
    tasks = [task for task in job.get("tasks") or [] if task]
    if not tasks:
        return fail("BAD_REQUEST", "no task selected")
    threads = int(job.get("threads") or 4)
    ffmpeg = job.get("ffmpeg") or None
    language = job.get("language") or "auto"
    timings = state["timings"]
    result = {"ok": True, "input": source, "outDir": out_dir, "tasks": tasks, "products": {}}

    def stopped(code, message, stage=None, extra=None):
        payload = fail(code, message, stage, extra)
        if state["analysis"]:
            payload["analysis"] = state["analysis"]
        return payload

    model_path = job.get("uvr") or None
    triple = bool(job.get("triple"))
    stems_dir = ears_resume.stems_dir(out_dir)
    vocal_path = None
    vocal_identity = None
    duration = None
    separation = None

    # 1. Separation, or the verified vocal this folder already holds -----------
    if "separate" in tasks:
        if not model_path or not os.path.isfile(model_path):
            return stopped("MISSING_COMPONENT", "the separation model is not installed", "separate",
                           {"component": "separate"})
        with Timer(timings, "fingerprint"):
            decision = ears_resume.verify(out_dir, source, model_path, triple=triple, need_stems=True)
        if decision["ok"]:
            vocal_path = decision["vocal"]
            vocal_identity = decision["vocalIdentity"]
            stems = decision["stems"]
            duration = stems["frames"] / float(stems["rate"] or common.SR)
            separation = {"reused": True, "origin": decision["origin"], "reason": "verified",
                          "modelChanged": decision.get("modelChanged")}
            state["reuse"]["separation"] = "reused-separation"
            timings.setdefault("separate", 0.0)
            result["products"]["stems"] = {
                "vocal": vocal_path, "backing": os.path.join(stems_dir, "backing.wav"),
                "info": os.path.join(stems_dir, "info.json"),
                "frames": stems["frames"], "rate": stems["rate"], "peak": stems["peak"],
                "reused": True,
            }
        else:
            import ears_sep

            with Timer(timings, "separate"):
                session = ears_sep.load_session(model_path, threads=threads)
                info = ears_sep.separate_file(source, stems_dir, session,
                                              triple=triple, ffmpeg=ffmpeg)
            vocal_path = os.path.join(stems_dir, "vocal.wav")
            with Timer(timings, "fingerprint"):
                document = ears_resume.write_manifest(
                    out_dir, source, model_path, info, vocal=vocal_path,
                    backing=os.path.join(stems_dir, "backing.wav"), triple=triple)
            vocal_identity = document["vocal"]
            duration = info["frames"] / float(info["rate"])
            separation = {"reused": False, "origin": "fresh", "reason": decision["reason"],
                          "detail": decision.get("detail"), "modelChanged": None}
            state["reuse"]["separation"] = "fresh-separation"
            result["products"]["stems"] = {
                "vocal": vocal_path, "backing": os.path.join(stems_dir, "backing.wav"),
                "info": os.path.join(stems_dir, "info.json"),
                "frames": info["frames"], "rate": info["rate"], "peak": info["peak"],
                "reused": False,
            }

    # 2. The signal the other two tasks analyse --------------------------------
    needs_audio = "transcribe" in tasks or "score" in tasks
    analysis = None
    if needs_audio:
        if vocal_path is None:
            # A retry that did not ask for separation still belongs to the folder
            # that did: reuse its vocal when the fingerprints hold, and refuse
            # (never mix) when the folder claims a separation that no longer
            # matches the input.
            with Timer(timings, "fingerprint"):
                decision = ears_resume.verify(out_dir, source, model_path, need_stems=False)
            if decision["ok"]:
                vocal_path = decision["vocal"]
                vocal_identity = decision["vocalIdentity"]
                stems = decision["stems"]
                duration = stems["frames"] / float(stems["rate"] or common.SR)
                if decision["origin"] == "legacy":
                    with Timer(timings, "fingerprint"):
                        document = ears_resume.adopt_manifest(
                            out_dir, source, model_path, decision["info"], vocal=vocal_path,
                            backing=os.path.join(stems_dir, "backing.wav"))
                    vocal_identity = document["vocal"]
                    state["reuse"]["separation"] = "reused-legacy-separation"
                else:
                    state["reuse"]["separation"] = "reused-separation"
                separation = {"reused": True, "origin": decision["origin"], "reason": "verified",
                              "modelChanged": decision.get("modelChanged")}
            elif decision["reason"] == "no-separation":
                separation = {"reused": False, "origin": "none", "reason": "no-separation"}
                state["reuse"]["separation"] = "none"
            else:
                return stopped("SEPARATION_STALE", stale_message(decision), "analysis",
                               {"reason": decision["reason"], "detail": decision.get("detail")})

        if vocal_path:
            with Timer(timings, "decode"):
                mono, _rate = common.read_wav_mono(vocal_path)
            analysis_path = vocal_path
            analysis = {"kind": "vocal", "path": analysis_path, "reused": bool(separation["reused"]),
                        "origin": separation["origin"], "reason": separation["reason"],
                        "size": (vocal_identity or {}).get("size"),
                        "sha256": (vocal_identity or {}).get("sha256"),
                        "modelChanged": separation.get("modelChanged")}
        else:
            with Timer(timings, "decode"):
                analysis_path, mono = decode_analysis(source, out_dir, ffmpeg)
            with Timer(timings, "fingerprint"):
                identity = ears_resume.file_identity(analysis_path)
            analysis = {"kind": "mix", "path": analysis_path, "reused": False,
                        "origin": "none", "reason": "no-separation",
                        "size": identity["size"], "sha256": identity["sha256"],
                        "modelChanged": None}
        duration = len(mono) / float(common.SR)
        state["analysis"] = analysis
        result["analysis"] = analysis
        result["products"]["analysis"] = analysis_path

    # 3. Transcription ---------------------------------------------------------
    words = None
    if "transcribe" in tasks:
        whisper_dir = job.get("whisper")
        if not whisper_dir or not os.path.isdir(whisper_dir):
            return stopped("MISSING_COMPONENT", "the transcription model is not installed", "transcribe",
                           {"component": "transcribe"})
        import ears_words

        with Timer(timings, "transcribe"):
            model = ears_words.load_model(whisper_dir, threads=threads)
            raw_words, detected = ears_words.transcribe(model, mono, rate=common.SR, language=language)
        words_path = os.path.join(out_dir, "words.json")
        common.dump_json(words_path, {"language": detected, "words": raw_words})
        ears_resume.write_words_meta(out_dir, analysis, detected, source, len(raw_words))
        # The score step uses these words directly: they were heard from the
        # signal this run is analysing, so there is nothing to re-read or verify.
        words = raw_words
        result["products"]["words"] = words_path
        result["language"] = detected
        result["wordCount"] = len(raw_words)
        state["reuse"]["words"] = "fresh"

    # 4. Score with lyrics -----------------------------------------------------
    if "score" in tasks:
        game_dir = job.get("game")
        if not game_dir or not os.path.isdir(game_dir):
            return stopped("MISSING_COMPONENT", "the score model is not installed", "score",
                           {"component": "score"})
        import ears_game
        import ears_score
        import ears_words

        document = None
        words_state = None
        detail = ""
        if words is None:
            document, words_state, detail = ears_resume.read_words(out_dir, analysis)
            if document is not None:
                words = document.get("words") or []
                state["reuse"]["words"] = words_state
                result["language"] = document.get("language", language)
        if not words and job.get("lyrics"):
            # A known lyric sheet without timings (or a transcript that found no
            # words): split it onto the notes that exist, and say in the report
            # that the timing is estimated.
            words = estimated_words(str(job["lyrics"]), mono, duration, language)
            state["reuse"]["words"] = "estimated"
            result["language"] = language
        if not words:
            if words_state == "stale":
                return stopped("STALE_WORDS",
                               f"{detail}; rerun transcribe instead of attaching old words",
                               "score", {"reason": words_state})
            return stopped("NO_WORDS", "no lyrics or transcript to attach to the notes", "score")
        if document is not None and words_state != "verified":
            result["wordsVerified"] = False

        lang = result.get("language") or language
        lang = "zh" if lang in ("zh",) else "en" if lang in ("en",) else None
        rms, times = common.envelope(mono)
        units, dropped = ears_words.read_units(words, lang, rms, times, duration, common.span_median)

        model = ears_game.GameModel(game_dir, threads=threads)
        with Timer(timings, "score"):
            notes, stats = ears_game.cover(model, mono)
        common.dump_json(os.path.join(out_dir, "notes.json"),
                         {"source": os.path.basename(analysis_path), "song_dur": round(duration, 3),
                          "sr": common.SR, "n_notes": len(notes), "notes": notes, **stats})

        curve = common.pitch_curve(mono) if job.get("pitch", True) else None
        if curve:
            common.dump_json(os.path.join(out_dir, "pitch.json"), curve)

        four, review, report = ears_score.build(notes, units, curve, duration, lang, rms=rms, t=times)
        score_path = os.path.join(out_dir, "score.json")
        common.dump_json(score_path, {
            "kind": "anyaudio-roll-score",
            "version": 1,
            "source": os.path.basename(analysis_path),
            "notes": [{"start": float(s), "dur": float(d), "midi": int(m), "lyric": l}
                      for s, d, m, l in four],
            "review": review,
            "meta": {
                "language": lang, "song_dur": round(duration, 3), "sample_rate": common.SR,
                "phrases": report["phrases"], "words": report["words"],
                "matched": report["matched"], "generated_by": "anyaudio_ears",
                "analysis": {"kind": analysis["kind"], "source": os.path.basename(analysis_path),
                             "reused": analysis["reused"], "origin": analysis["origin"]},
            },
        })
        common.dump_json(os.path.join(out_dir, "singing_notes.json"),
                         [[round(float(s), 3), round(float(d), 3), int(m), l] for s, d, m, l in four])
        report_path = os.path.join(out_dir, "report.json")
        state["report"] = {
            "path": report_path,
            "document": {**report, "notes_stats": stats, "dropped_words": dropped, "language": lang},
        }
        result["products"].update({
            "score": score_path,
            "singingNotes": os.path.join(out_dir, "singing_notes.json"),
            "notes": os.path.join(out_dir, "notes.json"),
            "pitch": os.path.join(out_dir, "pitch.json") if curve else None,
            "report": report_path,
        })
        result["score"] = {
            "notes": len(four), "phrases": report["phrases"],
            "words": report["words"], "matched": report["matched"],
            "missing": report["missing_count"], "flags": len(report["flags"]),
        }
        result["missing"] = report["missing"][:25]
        result["flags"] = report["flags"][:25]

    timings.setdefault("total", time.time() - started)
    if state.get("report"):
        state["report"]["document"].update({
            "analysis": analysis,
            "reuse": state["reuse"],
            "timings": rounded(timings),
        })
        common.dump_json(state["report"]["path"], state["report"]["document"])
    if duration is not None:
        result["durationSec"] = round(duration, 3)
    result["sampleRate"] = common.SR
    if separation is not None:
        result["separation"] = separation
    return result


def estimated_words(lyrics, mono, duration, language):
    """Timing-less fallback: spread the lyric's syllables over voiced frames.

    Only used when a lyric sheet was given and no transcript exists; every
    phrase built from it is marked as estimated in the report by the caller.
    """
    text = "".join(lyrics.split())
    import ears_words

    text = ears_words.to_simplified(text)
    tokens = [ch for ch in text if common_char(ch)]
    if not tokens:
        return []
    rms, times = common.envelope(mono)
    voiced = [float(t) for t, level in zip(times, rms) if level > 0.003]
    if not voiced:
        return []
    start, end = voiced[0], voiced[-1]
    step = (end - start) / len(tokens)
    words = []
    for index, token in enumerate(tokens):
        words.append({"start": round(start + index * step, 3),
                      "end": round(start + (index + 1) * step, 3),
                      "text_raw": token, "seg_start": 0.0, "seg_text": "estimated"})
    return words


def common_char(ch):
    return ch.isalnum() or "\u4e00" <= ch <= "\u9fff"


def main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", help="job json path")
    parser.add_argument("--check", action="store_true", help="import self-check")
    args = parser.parse_args(argv)

    if args.check:
        print(json.dumps(check_environment(), ensure_ascii=False))
        return 0
    if not args.request:
        print(json.dumps(fail("BAD_REQUEST", "--request is required"), ensure_ascii=False))
        return 2

    request_path = os.path.abspath(args.request)
    job = common.load_json(request_path)
    if not isinstance(job, dict):
        print(json.dumps(fail("BAD_REQUEST", "request json could not be read"), ensure_ascii=False))
        return 2
    result_path = job.get("resultPath") or os.path.join(os.path.dirname(request_path), "result.json")
    try:
        payload = run(job)
    except Exception as error:  # noqa: BLE001 - the caller needs the real reason
        payload = fail("TASK_FAILED", f"{type(error).__name__}: {error}",
                       extra={"trace": traceback.format_exc()[-2000:]})
    common.dump_json(result_path, payload)
    print(json.dumps({key: payload.get(key) for key in ("ok", "code", "error", "seconds")},
                     ensure_ascii=False))
    return 0 if payload.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
