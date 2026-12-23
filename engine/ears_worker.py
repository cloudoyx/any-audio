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
import shutil
import subprocess
import sys
import time
import traceback
import uuid
from pathlib import Path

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


class TranscribeUnavailable(Exception):
    """No engine can read this language; the component names what to install."""

    def __init__(self, component, message):
        super().__init__(message)
        self.component = component


class TranscribeFailed(Exception):
    """The engine that should have read the track could not."""

    def __init__(self, message, temp_dir=None):
        super().__init__(message)
        self.temp_dir = temp_dir


def has_zh_engine(job):
    """The Chinese environment, the adapter and all three FunASR folders."""
    models = job.get("funasr") or {}
    python = str(job.get("zhPython") or "")
    worker = str(job.get("funasrWorker") or "")
    if not python or not os.path.isfile(python) or not worker or not os.path.isfile(worker):
        return False
    return all(os.path.isdir(str(models.get(name) or "")) for name in ("asr", "vad", "punc"))


ZH_TEMP_PREFIX = "zh-run-"


def _new_layout_ears_root(out_dir):
    """`<workspace>/.anyaudio/ears` when out_dir is a job below sources/, projects/ or temp/."""
    parts = Path(os.path.abspath(out_dir)).parts
    lowered = [part.lower() for part in parts]
    for index in range(len(lowered) - 2):
        if lowered[index] != ".anyaudio" or lowered[index + 1] != "ears":
            continue
        kind = lowered[index + 2]
        rest = len(lowered) - (index + 3)
        if (kind in ("sources", "projects") and rest >= 2) or (kind == "temp" and rest >= 1):
            return str(Path(*parts[:index + 2]))
    return None


def _zh_scratch_dir(out_dir):
    """Fresh per-run folder under .anyaudio/ears/temp for new-layout jobs, else None."""
    ears_root = _new_layout_ears_root(out_dir)
    if not ears_root:
        return None
    temp_root = os.path.join(ears_root, "temp")
    os.makedirs(temp_root, exist_ok=True)
    run_dir = os.path.join(temp_root, f"{ZH_TEMP_PREFIX}{os.getpid()}-{uuid.uuid4().hex[:12]}")
    os.makedirs(run_dir, exist_ok=False)
    return run_dir


def _remove_zh_scratch(scratch_dir):
    if scratch_dir and os.path.basename(scratch_dir).startswith(ZH_TEMP_PREFIX):
        shutil.rmtree(scratch_dir, ignore_errors=True)


def run_funasr(job, mono, out_dir, threads, timings):
    """Chinese words from the isolated environment, as a child process.

    A child process on purpose: FunASR pulls torch and a long dependency list,
    and running it inside this interpreter would either need those wheels in the
    base environment or make the base environment's pins depend on FunASR's.
    """
    import ears_words

    scratch_dir = _zh_scratch_dir(out_dir)
    work_dir = scratch_dir or out_dir
    wav_path = os.path.join(work_dir, "words16k.wav")
    common.write_wav(wav_path, ears_words.whisper_audio(mono, common.SR), 16000, "PCM_16")
    request_path = os.path.join(work_dir, "funasr_request.json")
    result_path = os.path.join(work_dir, "zh_result.json")
    log_path = os.path.join(work_dir, "zh_engine.log")
    models = job.get("funasr") or {}
    common.dump_json(request_path, {
        "wav": wav_path,
        "outDir": work_dir,
        "cacheDir": job.get("cacheDir") or os.path.join(work_dir, "cache"),
        "resultPath": result_path,
        "threads": threads,
        "models": {name: str(models.get(name) or "") for name in ("asr", "vad", "punc")},
    })
    started = time.time()
    with open(log_path, "wb") as log:
        try:
            completed = subprocess.run(
                [str(job["zhPython"]), "-X", "utf8", "-B", str(job["funasrWorker"]),
                 "--request", request_path],
                stdout=log, stderr=subprocess.STDOUT, timeout=1800,
            )
        except OSError as error:
            raise TranscribeUnavailable("transcribe-zh", f"中文听写环境启动失败：{error}") from error
        except subprocess.TimeoutExpired as error:
            raise TranscribeFailed("中文听写超时（30 分钟）", temp_dir=scratch_dir) from error
    timings["transcribe"] = timings.get("transcribe", 0.0) + (time.time() - started)
    payload = common.load_json(result_path, None)
    if not isinstance(payload, dict) or not payload.get("ok"):
        detail = ""
        try:
            with open(log_path, "r", encoding="utf-8", errors="replace") as handle:
                detail = handle.read()[-600:].strip()
        except OSError:
            pass
        message = (payload or {}).get("error") or detail or f"中文听写进程退出（{completed.returncode}）"
        if scratch_dir:
            message = f"{message}（诊断目录：{scratch_dir}）"
        raise TranscribeFailed(message, temp_dir=scratch_dir)
    _remove_zh_scratch(scratch_dir)
    return payload.get("words") or [], payload


def transcribe_words(job, mono, language, out_dir, threads, timings):
    """Route the track to the engine accepted for its language.

    One entry point, one engine per language: Chinese to FunASR's paraformer
    combination in the ears' own Chinese environment, English to Whisper medium.
    `whisper-small` is only a compatibility fallback for jobs that predate the
    split — it is used when the accepted engine for that language is missing, and
    the answer then says `compliant: false` with the reason, so a small model's
    words are never passed off as the accepted configuration.
    """
    import ears_words

    whisper_dir = job.get("whisper")
    legacy_dir = job.get("whisperLegacy")
    en_ready = bool(whisper_dir and os.path.isdir(whisper_dir))
    legacy_ready = bool(legacy_dir and os.path.isdir(legacy_dir))
    zh_ready = has_zh_engine(job)

    def chinese():
        words, payload = run_funasr(job, mono, out_dir, threads, timings)
        return words, {
            "engine": ears_words.ENGINE_ZH, "language": "zh", "compliant": True,
            "sentences": payload.get("sentences"), "note": "",
        }

    def english(model=None, forced="en"):
        loaded = model or ears_words.load_model(whisper_dir, threads=threads)
        with Timer(timings, "transcribe"):
            words, found = ears_words.transcribe(loaded, mono, rate=common.SR, language=forced)
        detected = found if found in ears_words.LANGUAGES else (forced or "en")
        return words, {"engine": ears_words.ENGINE_EN, "language": detected, "compliant": True, "note": ""}

    def legacy(forced, note):
        model = ears_words.load_model(legacy_dir, threads=threads)
        with Timer(timings, "transcribe"):
            words, found = ears_words.transcribe(model, mono, rate=common.SR, language=forced)
        detected = found if found in ears_words.LANGUAGES else (forced or found)
        return words, {"engine": ears_words.ENGINE_LEGACY, "language": detected, "compliant": False, "note": note}

    def missing_zh():
        raise TranscribeUnavailable(
            "transcribe-zh",
            "the Chinese transcription environment is not installed (FunASR models plus "
            "the ears' own Chinese Python)",
        )

    want = language if language in ears_words.LANGUAGES else None
    if want is None and job.get("lyrics") and ears_words.is_zh(job.get("lyrics")):
        want = "zh"

    if want == "zh":
        if zh_ready:
            return chinese()
        if legacy_ready:
            return legacy("zh", "中文听写用的是兼容小模型（Whisper small），不是验收配置")
        missing_zh()
    if want == "en":
        if en_ready:
            return english()
        if legacy_ready:
            return legacy("en", "英文听写用的是兼容小模型（Whisper small），不是验收配置")
        raise TranscribeUnavailable("transcribe", "the English transcription model is not installed")

    # No pinned language and no Chinese lyrics to go by: let Whisper name the
    # language from its first window, then hand Chinese to FunASR.
    if en_ready:
        model = ears_words.load_model(whisper_dir, threads=threads)
        with Timer(timings, "transcribe"):
            detected = ears_words.detect_language(model, mono, rate=common.SR)
        if detected == "zh":
            if zh_ready:
                return chinese()
            if legacy_ready:
                return legacy("zh", "中文听写用的是兼容小模型（Whisper small），不是验收配置")
            missing_zh()
        return english(model, "en")
    if zh_ready:
        return chinese()
    if legacy_ready:
        return legacy(None, "没有达标的听写模型，用兼容小模型（Whisper small）替代，不是验收配置")
    raise TranscribeUnavailable("transcribe", "no transcription model is installed")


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
    state = {"timings": {}, "analysis": None, "reuse": {"separation": "none", "words": "none"}, "partial": None}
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
        # A missing component discovered inside the worker keeps every finished
        # product alongside the failure: the caller can show what survived.
        if job.get("continuePartial") and state.get("partial"):
            partial = state["partial"]
            payload.setdefault("products", partial.get("products") or {})
            payload["skipped"] = list(partial.get("skipped") or [])
            for key in ("tasks", "reuse", "music", "perform", "coord", "transcribe", "wordsVerified", "wordCount", "language", "score", "outDir"):
                if key in partial and key not in payload:
                    payload[key] = partial[key]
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
    tasks = [task for task in job.get("tasks") or [] if task]
    if not tasks:
        return fail("BAD_REQUEST", "no task selected")
    listed = [entry for entry in (job.get("sources") or []) if isinstance(entry, dict) and entry.get("path")]
    raw_input = job.get("input") or (listed[0]["path"] if tasks == ["coord"] and len(listed) >= 2 else None)
    source_sha_cache = None
    def source_sha():
        nonlocal source_sha_cache
        if source_sha_cache is None and source is not None:
            try:
                source_sha_cache = ears_resume.file_identity(source).get("sha256")
            except ValueError:
                source_sha_cache = ""
        return source_sha_cache
    if not raw_input:
        return fail("INPUT_REQUIRED", "coord needs two or more sources when input is omitted" if tasks == ["coord"] else "input audio is required")
    source = os.path.abspath(str(raw_input))
    if not os.path.isfile(source):
        return fail("INPUT_NOT_FOUND", f"input audio not found: {source}")
    threads = int(job.get("threads") or 4)
    ffmpeg = job.get("ffmpeg") or None
    language = job.get("language") or "auto"
    timings = state["timings"]
    result = {"ok": True, "input": source, "outDir": out_dir, "tasks": list(tasks), "products": {}}
    state["partial"] = result

    def stopped(code, message, stage=None, extra=None):
        payload = fail(code, message, stage, extra)
        if state["analysis"]:
            payload["analysis"] = state["analysis"]
        if isinstance(extra, dict) and "partial" in extra:
            payload["partial"] = extra["partial"]
        return payload

    model_path = job.get("uvr") or None
    triple = bool(job.get("triple"))
    stems_dir = ears_resume.stems_dir(out_dir)
    vocal_path = None
    vocal_identity = None
    duration = None
    separation = None
    reuse_map = {k: os.path.abspath(str(v)) for k, v in (job.get("reuse") or {}).items() if v}
    reused_transcribe_dir = reuse_map.get("transcribe") if "score" in tasks and "transcribe" not in tasks else None

    # Reuse a separated vocal from another verified folder without copying WAVs.
    reuse_sep_target = reuse_map.get("separate") or (
        os.path.dirname(os.path.dirname(os.path.abspath(str(job["vocalPath"]))))
        if job.get("vocalPath") and os.path.basename(os.path.dirname(os.path.abspath(str(job["vocalPath"])))) == "stems"
        else None
    )
    if reuse_sep_target and "separate" not in tasks:
        reuse_sep_dir = reuse_sep_target
        with Timer(timings, "fingerprint"):
            decision = ears_resume.verify(reuse_sep_dir, source, model_path, need_stems=False)
        if not decision.get("ok"):
            return stopped("SEPARATION_STALE", stale_message(decision), "analysis",
                           {"reason": decision.get("reason"), "detail": decision.get("detail")})
        vocal_path = decision["vocal"]
        vocal_identity = decision["vocalIdentity"]
        stems_dir = os.path.dirname(vocal_path)
        stems = decision["stems"]
        duration = stems["frames"] / float(stems["rate"] or common.SR)
        separation = {"reused": True, "origin": decision.get("origin") or "manifest",
                      "reason": "verified", "modelChanged": decision.get("modelChanged"),
                      "fromDir": reuse_sep_dir}
        state["reuse"]["separation"] = "reused-separation"
        result["products"]["stems"] = {
            "vocal": vocal_path, "backing": os.path.join(stems_dir, "backing.wav"),
            "info": os.path.join(stems_dir, "info.json"),
            "frames": stems["frames"], "rate": stems["rate"], "peak": stems["peak"],
            "reused": True, "shared": True,
        }

    # 1. Separation, or the verified vocal this folder already holds -----------
    if "separate" in tasks:
        if not model_path or not os.path.isfile(model_path):
            return stopped("MISSING_COMPONENT", "the separation model is not installed", "separate",
                           {"component": "separate"})
        with Timer(timings, "fingerprint"):
            decision = None if job.get("forceSeparate") else ears_resume.verify(
                out_dir, source, model_path, triple=triple, need_stems=True)
            shared_dir = reuse_map.get("separate")
            if (not decision or not decision.get("ok")) and shared_dir and not job.get("forceSeparate"):
                shared_check = ears_resume.verify(shared_dir, source, model_path, triple=triple, need_stems=True)
                if shared_check.get("ok"):
                    stems_dir = ears_resume.stems_dir(shared_dir)
                    decision = shared_check
                    decision["fromDir"] = shared_dir
        if decision and decision.get("ok"):
            vocal_path = decision["vocal"]
            vocal_identity = decision["vocalIdentity"]
            stems_dir = os.path.dirname(vocal_path)
            stems = decision["stems"]
            duration = stems["frames"] / float(stems["rate"] or common.SR)
            from_dir = decision.get("fromDir")
            separation = {"reused": True, "origin": decision["origin"], "reason": "verified",
                          "modelChanged": decision.get("modelChanged")}
            if from_dir:
                separation["fromDir"] = from_dir
            state["reuse"]["separation"] = "reused-separation"
            timings.setdefault("separate", 0.0)
            result["products"]["stems"] = {
                "vocal": vocal_path, "backing": os.path.join(stems_dir, "backing.wav"),
                "info": os.path.join(stems_dir, "info.json"),
                "frames": stems["frames"], "rate": stems["rate"], "peak": stems["peak"],
                "reused": True, **({"shared": True} if from_dir else {}),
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
            separation = {"reused": False, "origin": "fresh", "reason": (decision or {}).get("reason", "refresh"),
                          "detail": (decision or {}).get("detail"), "modelChanged": None}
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
        if vocal_path is None and job.get("useFolderSeparation") is False:
            separation = {"reused": False, "origin": "none", "reason": "planned-mix"}
            state["reuse"]["separation"] = "none"
        elif vocal_path is None:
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
                # A stale separation in this folder must not block an explicit
                # reuse_dir that carries its own verified separation record.
                shared_sep = reuse_map.get("separate")
                shared_ok = None
                if shared_sep and os.path.abspath(shared_sep) != os.path.abspath(out_dir):
                    with Timer(timings, "fingerprint"):
                        shared_ok = ears_resume.verify(shared_sep, source, model_path, need_stems=False)
                if shared_ok and shared_ok.get("ok"):
                    vocal_path = shared_ok["vocal"]
                    vocal_identity = shared_ok["vocalIdentity"]
                    stems_dir = os.path.dirname(vocal_path)
                    stems = shared_ok["stems"]
                    duration = stems["frames"] / float(stems["rate"] or common.SR)
                    separation = {"reused": True, "origin": shared_ok["origin"], "reason": "verified",
                                  "modelChanged": shared_ok.get("modelChanged"), "fromDir": shared_sep}
                    state["reuse"]["separation"] = "reused-separation"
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
                        "sourceSha256": source_sha(),
                        "modelChanged": separation.get("modelChanged")}
        else:
            with Timer(timings, "decode"):
                analysis_path, mono = decode_analysis(source, out_dir, ffmpeg)
            with Timer(timings, "fingerprint"):
                identity = ears_resume.file_identity(analysis_path)
            analysis = {"kind": "mix", "path": analysis_path, "reused": False,
                        "origin": "none", "reason": "no-separation",
                        "size": identity["size"], "sha256": identity["sha256"],
                        "sourceSha256": source_sha(),
                        "modelChanged": None}
        duration = len(mono) / float(common.SR)
        state["analysis"] = analysis
        result["analysis"] = analysis
        result["products"]["analysis"] = analysis_path

    # 3b. Performance and coordination: score vs audio, part vs part -------------
    if "perform" in tasks:
        score_path = job.get("score")
        if not score_path or not os.path.isfile(str(score_path)):
            return stopped("BAD_REQUEST", "perform needs a .score.json to compare against", "perform")
        import ears_perform

        perform_source, perform_kind = source, "input"
        backing_path = os.path.join(stems_dir, "backing.wav")
        explicit_backing = job.get("backingPath")
        if explicit_backing and os.path.isfile(str(explicit_backing)):
            perform_source, perform_kind = str(explicit_backing), "backing"
        elif job.get("useFolderSeparation") is False:
            perform_source, perform_kind = source, "input"
        elif vocal_path and os.path.isfile(backing_path):
            perform_source, perform_kind = backing_path, "backing"
        elif model_path and os.path.isfile(model_path) and os.path.isfile(backing_path):
            # The folder already holds stems: use the accompaniment only when the
            # separation record still matches this input, never on a guess.
            with Timer(timings, "fingerprint"):
                decision = ears_resume.verify(out_dir, source, model_path, need_stems=True)
            if decision.get("ok"):
                perform_source, perform_kind = backing_path, "backing"
        with Timer(timings, "perform"):
            detail = ears_perform.analyze(
                perform_source, str(score_path), ffmpeg=ffmpeg, threads=threads,
                track_names=job.get("scoreTracks") or None, kind=perform_kind,
            )
        detail["sourceKind"] = perform_kind
        path = os.path.join(out_dir, "perform.json")
        common.dump_json(path, detail)
        result["products"]["perform"] = path
        result["perform"] = ears_perform.summarize(detail)
        result["perform"]["detail"] = path

    if "coord" in tasks:
        import ears_coord

        wanted = job.get("sources") or []
        paths = [str(entry.get("path")) for entry in wanted if entry.get("path")]
        labels = [str(entry.get("label") or os.path.basename(entry.get("path"))) for entry in wanted if entry.get("path")]
        if not paths:
            if vocal_path and os.path.isfile(os.path.join(stems_dir, "backing.wav")):
                paths = [vocal_path, os.path.join(stems_dir, "backing.wav")]
                labels = ["人声", "伴奏"]
            else:
                return stopped("BAD_REQUEST",
                               "coord needs at least two audio sources (or a separated job)", "coord")
        if len(paths) < 2:
            return stopped("BAD_REQUEST", "coord needs at least two audio sources", "coord")
        missing = [path for path in paths if not os.path.isfile(path)]
        if missing:
            return stopped("INPUT_NOT_FOUND", f"coord source not found: {missing[0]}", "coord")
        with Timer(timings, "coord"):
            detail = ears_coord.analyze(paths, ffmpeg=ffmpeg, labels=labels,
                                        lead_index=int(job.get("lead") or 0))
        path = os.path.join(out_dir, "coord.json")
        common.dump_json(path, detail)
        result["products"]["coord"] = path
        result["coord"] = ears_coord.summarize(detail)
        result["coord"]["detail"] = path

    if "music" in tasks:
        import ears_beats
        import ears_music

        music_dir = job.get("music")
        beat_available = ears_beats.model_complete(music_dir)
        allow_fallback = job.get("musicFallback") is True or bool(job.get("continuePartial"))
        if not beat_available and not allow_fallback:
            result.setdefault("skipped", []).append({"task": "music", "component": "music"})
            result["tasks"] = [task for task in result.get("tasks", []) if task != "music"]
            if job.get("continuePartial"):
                return result
            return stopped("MISSING_COMPONENT", "the beat model is not installed", "music",
                           {"component": "music", "skipped": [{"task": "music", "component": "music"}], "partial": result})
        stems = (result.get("products") or {}).get("stems") or {}
        backing = stems.get("backing")
        explicit_backing = job.get("backingPath")
        # Harmony reads the accompaniment when this folder has one: a lead vocal
        # fills the spectrum with exactly the melody the words will ask about.
        if explicit_backing and os.path.isfile(str(explicit_backing)):
            music_source, music_kind = str(explicit_backing), "backing"
        elif job.get("useFolderSeparation") is False:
            music_source, music_kind = source, "input"
        elif backing and os.path.isfile(backing):
            music_source, music_kind = backing, "backing"
        else:
            music_source, music_kind = source, "input"
        try:
            with Timer(timings, "music"):
                detail = ears_music.analyze(music_source, music_dir, ffmpeg=ffmpeg, threads=threads,
                                            fallback=not beat_available)
        except ears_beats.BeatModelMissing:
            if not allow_fallback:
                result.setdefault("skipped", []).append({"task": "music", "component": "music"})
                result["tasks"] = [task for task in result.get("tasks", []) if task != "music"]
                return stopped("MISSING_COMPONENT", "the beat model is not installed", "music",
                               {"component": "music", "skipped": [{"task": "music", "component": "music"}], "partial": result})
            with Timer(timings, "music"):
                detail = ears_music.analyze(music_source, music_dir, ffmpeg=ffmpeg, threads=threads, fallback=True)
        music_path = os.path.join(out_dir, "music.json")
        detail["source"]["kind"] = music_kind
        detail["source"]["path"] = music_source
        try:
            detail["source"]["sha256"] = ears_resume.file_identity(music_source).get("sha256")
        except ValueError:
            pass
        common.dump_json(music_path, detail)
        result["products"]["music"] = music_path
        result["music"] = ears_music.summarize(detail)
        result["music"]["sourceKind"] = music_kind
        result["music"]["detail"] = music_path
        if not beat_available:
            result["music"]["beatModelAvailable"] = False
            result["music"]["harmonyDegraded"] = True
            result["music"]["missingComponent"] = "music"
            result.setdefault("skipped", []).append({"task": "music", "component": "music", "missing": True, "degraded": True})

    # 4. Transcription: one entry point, one engine per language ----------------
    words = None
    transcribe_info = None
    if "transcribe" in tasks:
        try:
            raw_words, transcribe_info = transcribe_words(
                job, mono, language, out_dir, threads, timings)
        except TranscribeUnavailable as error:
            result.setdefault("skipped", []).append({"task": "transcribe", "component": error.component})
            result["tasks"] = [task for task in result.get("tasks", []) if task != "transcribe"]
            if job.get("continuePartial"):
                return result
            return stopped("MISSING_COMPONENT", str(error), "transcribe",
                           {"component": error.component, "skipped": [{"task": "transcribe", "component": error.component}], "partial": result})
        except TranscribeFailed as error:
            extra = {"component": "transcribe", "reason": "transcribe-failed"}
            if error.temp_dir:
                extra["diagnosticsDir"] = error.temp_dir
            return stopped("TASK_FAILED", str(error), "transcribe", extra)
        detected = transcribe_info.get("language") or language
        words_path = os.path.join(out_dir, "words.json")
        common.dump_json(words_path, {
            "language": detected,
            "engine": transcribe_info.get("engine"),
            "compliant": transcribe_info.get("compliant"),
            "words": raw_words,
        })
        ears_resume.write_words_meta(out_dir, analysis, detected, source, len(raw_words))
        # The score step uses these words directly: they were heard from the
        # signal this run is analysing, so there is nothing to re-read or verify.
        words = raw_words
        result["products"]["words"] = words_path
        result["language"] = detected
        result["wordCount"] = len(raw_words)
        result["transcribe"] = transcribe_info
        state["reuse"]["words"] = "fresh"

    # 5. Score with lyrics -----------------------------------------------------
    if "score" in tasks:
        game_dir = job.get("game")
        if not game_dir or not os.path.isdir(game_dir):
            result.setdefault("skipped", []).append({"task": "score", "component": "score"})
            result["tasks"] = [task for task in result.get("tasks", []) if task != "score"]
            if job.get("continuePartial"):
                return result
            return stopped("MISSING_COMPONENT", "the score model is not installed", "score",
                           {"component": "score", "skipped": [{"task": "score", "component": "score"}], "partial": result})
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
                result["products"]["words"] = os.path.join(out_dir, "words.json")
                result["wordCount"] = result.get("wordCount") or len(words)
                state["reuse"]["words"] = words_state
                result["language"] = document.get("language", language)
                if document.get("engine"):
                    result["transcribe"] = {
                        "engine": document.get("engine"),
                        "compliant": bool(document.get("compliant")),
                        "language": document.get("language"),
                        "note": "沿用这个任务目录里已核验的听写",
                    }
        if words is None and reused_transcribe_dir:
            meta_probe = ears_resume._read_json(ears_resume.words_meta_path(reused_transcribe_dir))
            expected_signal = (meta_probe or {}).get("analysis", {}).get("sha256")
            expected_source = (meta_probe or {}).get("analysis", {}).get("sourceSha256")
            signal_ok = (not expected_signal or expected_signal == analysis.get("sha256")
                         or (expected_source and expected_source == analysis.get("sourceSha256")))
            document = None
            words_state = "stale"
            if signal_ok:
                document, words_state, detail = ears_resume.read_words(out_dir, analysis, words_dir=reused_transcribe_dir)
            if document is not None and words_state != "stale":
                words = document.get("words") or []
                state["reuse"]["words"] = "reused"
                result["language"] = document.get("language", language)
                result["wordCount"] = len(words)
                local_words = os.path.join(out_dir, "words.json")
                with open(local_words, "w", encoding="utf-8") as handle:
                    json.dump(document, handle, ensure_ascii=False, indent=1)
                result["products"]["words"] = local_words
                ears_resume.write_words_meta(out_dir, analysis, document.get("language", language), source, len(words))
                result["transcribe"] = {
                    "engine": document.get("engine"),
                    "compliant": bool(document.get("compliant", True)),
                    "language": document.get("language"),
                    "note": "跨任务复用已核验听写",
                }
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
                             "path": analysis["path"], "sha256": analysis.get("sha256"),
                             "reused": analysis["reused"], "origin": analysis["origin"]},
            },
        })
        common.dump_json(os.path.join(out_dir, "singing_notes.json"),
                         [[round(float(s), 3), round(float(d), 3), int(m), l] for s, d, m, l in four])
        report_path = os.path.join(out_dir, "report.json")
        state["report"] = {
            "path": report_path,
            "document": {
                **report, "notes_stats": stats, "dropped_words": dropped, "language": lang,
                "transcribe": result.get("transcribe"),
            },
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
