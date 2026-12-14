# -*- coding: utf-8 -*-
"""Chinese dictation with FunASR's own paraformer combination.

This file is run by the ears' **Chinese environment**, a second Python that the
installer keeps apart from the base one, because FunASR pulls torch and a long
dependency list that the base environment (faster-whisper, GAME, numpy) must not
inherit. `ears_worker.py` starts it as a child process and reads its JSON back:

    <zh-python> -X utf8 -B ears_funasr.py --request job.json
    <zh-python> -X utf8 -B ears_funasr.py --check

The request names the three model folders, the 16 kHz mono wav to read and where
to write:

    {"wav": ..., "outDir": ..., "cacheDir": ...,
     "models": {"asr": ..., "vad": ..., "punc": ...},
     "resultPath": ...}

and the answer is `words.json` in the job folder plus `result.json`:

    {"ok": true, "engine": "funasr-seaco-paraformer-zh", "language": "zh",
     "words": [{"start", "end", "text_raw", "seg_start", "seg_text"}],
     "sentences": 12}

Facts it keeps (all of them come from the accepted run, none of them is a
convenience invented here):

  - the three folders are the paraformer-zh ASR + fsmn-vad + ct-punc models the
    baseline transcribed Chinese with; no other engine is used for zh;
  - `disable_update=True` so FunASR never rewrites a shared model cache, and the
    caches it does touch are redirected into the job folder — a job must not
    write into the person's home directory;
  - one word per character, using the character timestamps FunASR returns in
    milliseconds, which is exactly what the lyric units need;
  - text is left as the model wrote it: punctuation and Traditional characters
    are filtered by `ears_words.read_units` in the base runtime, not here, so
    both engines are read by one rule set.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
import traceback

ENGINE = "funasr-seaco-paraformer-zh"
HAN_RANGE = (0x4E00, 0x9FFF)


def is_han(ch):
    return HAN_RANGE[0] <= ord(ch) <= HAN_RANGE[1]


def load_json(path):
    with open(path, "r", encoding="utf-8") as handle:
        return json.load(handle)


def dump_json(path, obj):
    directory = os.path.dirname(os.path.abspath(path))
    if directory:
        os.makedirs(directory, exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(obj, handle, ensure_ascii=False, indent=1)
        handle.write("\n")


def redirect_caches(cache_dir):
    """Keep every FunASR/ModelScope write inside the job folder."""
    for name in ("MODELSCOPE_CACHE", "HF_HOME", "HUGGINGFACE_HUB_CACHE", "XDG_CACHE_HOME", "TORCH_HOME"):
        os.environ[name] = cache_dir
    os.environ.setdefault("MODELSCOPE_LOG_LEVEL", "40")


def load_model(models, threads):
    from funasr import AutoModel

    missing = [name for name in ("asr", "vad", "punc") if not os.path.isdir(str(models.get(name) or ""))]
    if missing:
        raise FileNotFoundError(f"FunASR model folder not found: {', '.join(missing)}")
    return AutoModel(
        model=str(models["asr"]),
        vad_model=str(models["vad"]),
        punc_model=str(models["punc"]),
        disable_update=True,
        device="cpu",
        ncpu=max(1, int(threads or 4)),
        disable_pbar=True,
        log_level="ERROR",
    )


def sentence_words(sentence):
    """One sentence -> one unit per character, with FunASR's own timestamps."""
    text = str(sentence.get("text") or "")
    raw = sentence.get("raw_text")
    stamp = sentence.get("timestamp") or []
    chars = str(raw) if raw else "".join(ch for ch in text if is_han(ch))
    if len(chars) != len(stamp):
        # raw_text and the timestamps disagree, so the timestamps belong to the
        # Han characters of the polished text, not to raw_text.
        chars = "".join(ch for ch in text if is_han(ch))
    count = min(len(chars), len(stamp))
    start = float(sentence.get("start") or 0.0) / 1000.0
    words = []
    for index in range(count):
        piece = stamp[index]
        words.append({
            "start": round(float(piece[0]) / 1000.0, 3),
            "end": round(float(piece[1]) / 1000.0, 3),
            "text_raw": chars[index],
            "seg_start": round(start, 3),
            "seg_text": text,
        })
    return words


def transcribe(request):
    import numpy as np  # noqa: F401  (imported here so --check can report it)
    import soundfile as sf

    wav = str(request["wav"])
    if not os.path.isfile(wav):
        raise FileNotFoundError(f"analysis wav not found: {wav}")
    info = sf.info(wav)
    if int(info.samplerate) != 16000:
        raise ValueError(f"the Chinese engine reads 16 kHz mono, got {info.samplerate} Hz")

    started = time.time()
    model = load_model(request.get("models") or {}, request.get("threads"))
    result = model.generate(
        input=wav,
        batch_size_s=300,
        return_raw_text=True,
        sentence_timestamp=True,
    )
    item = result[0] if isinstance(result, list) and result else result
    if not isinstance(item, dict):
        raise RuntimeError("FunASR returned no sentences")
    sentences = item.get("sentence_info") or []
    words = []
    for sentence in sentences:
        words.extend(sentence_words(sentence))
    words.sort(key=lambda word: (word["start"], word["end"]))
    return {
        "ok": True,
        "engine": ENGINE,
        "language": "zh",
        "text": item.get("text"),
        "sentences": len(sentences),
        "words": words,
        "seconds": round(time.time() - started, 1),
    }


def check_environment():
    report = {"ok": True, "python": sys.version.split()[0], "modules": {}}
    for name in ("numpy", "soundfile", "torch", "funasr"):
        try:
            module = __import__(name)
            report["modules"][name] = getattr(module, "__version__", "ok")
        except Exception as error:  # noqa: BLE001 - every import failure is a fact
            report["ok"] = False
            report["modules"][name] = f"missing: {error}"
    report["engine"] = ENGINE
    return report


def main(argv):
    parser = argparse.ArgumentParser()
    parser.add_argument("--request", help="job json path")
    parser.add_argument("--check", action="store_true", help="import self-check")
    args = parser.parse_args(argv)

    if args.check:
        print(json.dumps(check_environment(), ensure_ascii=False))
        return 0
    if not args.request:
        print(json.dumps({"ok": False, "code": "BAD_REQUEST", "error": "--request is required"}, ensure_ascii=False))
        return 2

    request_path = os.path.abspath(args.request)
    request = load_json(request_path)
    out_dir = os.path.abspath(request.get("outDir") or os.path.dirname(request_path))
    result_path = request.get("resultPath") or os.path.join(out_dir, "zh_result.json")
    redirect_caches(os.path.abspath(request.get("cacheDir") or os.path.join(out_dir, "cache")))
    try:
        payload = transcribe(request)
        dump_json(os.path.join(out_dir, "words_zh.json"), {
            "language": "zh",
            "engine": ENGINE,
            "sentences": payload["sentences"],
            "words": payload["words"],
        })
    except Exception as error:  # noqa: BLE001 - the caller needs the real reason
        payload = {
            "ok": False,
            "code": "ZH_TRANSCRIBE_FAILED",
            "error": f"{type(error).__name__}: {error}",
            "trace": traceback.format_exc()[-2000:],
        }
    dump_json(result_path, payload)
    print(json.dumps({key: payload.get(key) for key in ("ok", "code", "error", "seconds")}, ensure_ascii=False))
    return 0 if payload.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
