# -*- coding: utf-8 -*-
"""Speech-to-text, one engine per language, the accepted combination.

English is read by faster-whisper **medium**; Chinese is read by FunASR's
paraformer-zh combination (ASR + fsmn-vad + ct-punc) in the ears' own Chinese
environment, and this module only receives its words. There is no second model
for either language: `whisper-small` stays readable as a compatibility fallback
for jobs that predate this split, and every answer says which engine actually
read the track, because small is not the accepted configuration.

That split is not a preference. The accepted four-song run transcribed English
with Whisper and Chinese with FunASR; one multilingual small model covering both
was a product shortcut, and it is the reason "Chinese words are missing" kept
coming back. Keeping the two engines apart also keeps torch and FunASR's
dependency tree out of the base environment.

Timing is the weak part of every ASR: word borders are coarser than note borders.
Nothing here hides that — the score report lists every word that found no note.
"""

from __future__ import annotations

import math
import re

import numpy as np

PUNCT = "，。、；：？！“”‘’《》（）()[]{}.,;:?!\"'·…—"
CONTRACTIONS = {
    "dont": "Don't", "ive": "I've", "im": "I'm", "id": "I'd", "ill": "I'll",
    "youd": "you'd", "youll": "you'll", "youre": "you're", "youve": "you've",
    "theres": "there's", "thats": "that's", "whats": "what's", "theyre": "they're",
    "theyve": "they've", "weve": "we've", "cant": "can't", "didnt": "didn't",
    "doesnt": "doesn't", "isnt": "isn't", "arent": "aren't", "wouldnt": "wouldn't",
    "shouldnt": "shouldn't", "hes": "he's", "shes": "she's", "lets": "let's",
}
CASE_SENSITIVE = {"ill", "id", "lets"}
WORD_GATE_DB = -60.0
# A span is "silence" only when it contains no voiced frame at all. The median is
# too coarse: a word whose ASR span starts in a rest (段首抢拍) has a silent
# median and was dropped although it was sung. Measured on real segments in
# round 2: 明, 不, 我, 腦 were all sung and all dropped this way.
VOICED_FLOOR_DB = -50.0
MIN_VOICED_FRAMES = 6  # 6 x 10 ms of voice anywhere in the span is enough to keep
HAN = re.compile(r"[\u4e00-\u9fff]")
WHISPER_SR = 16000

# What read the words. The names travel into every answer and report, so a
# person can tell the accepted configuration from the compatibility one.
ENGINE_ZH = "funasr-seaco-paraformer-zh"
ENGINE_EN = "faster-whisper-medium"
ENGINE_LEGACY = "faster-whisper-small"
# Languages this module can route; anything else needs a pinned choice.
LANGUAGES = ("zh", "en")


def is_zh(text):
    return bool(HAN.search(str(text or "")))


def load_model(model_dir, threads=4):
    from faster_whisper import WhisperModel

    return WhisperModel(str(model_dir), device="cpu", compute_type="int8",
                        cpu_threads=int(threads))


def whisper_audio(samples, rate):
    """The mono signal as 16 kHz samples, the form WhisperModel reads as-is.

    Handing faster-whisper a path makes it decode that file again through PyAV;
    faster-whisper 1.2.1 still passes `metadata_errors` to av.open and PyAV 19
    removed that keyword, so a path raises TypeError on that pair. An array
    skips its decoder, and the worker already decoded the signal once.
    """
    data = np.asarray(samples, dtype=np.float32).reshape(-1)
    if data.size == 0:
        raise ValueError("empty audio")
    if int(rate) == WHISPER_SR:
        return np.ascontiguousarray(data)
    factor = math.gcd(int(rate), WHISPER_SR)
    from scipy.signal import resample_poly

    resampled = resample_poly(data, WHISPER_SR // factor, int(rate) // factor)
    return np.ascontiguousarray(resampled.astype(np.float32))


def transcribe(model, samples, rate=44100, language=None, beam_size=5):
    """-> (words [{start,end,text,seg_start,seg_text}], detected language)."""
    lang = None if language in (None, "", "auto") else str(language)
    segments, info = model.transcribe(
        whisper_audio(samples, rate),
        language=lang,
        beam_size=beam_size,
        word_timestamps=True,
        vad_filter=False,
        condition_on_previous_text=False,
    )
    words = []
    for segment in segments:
        for word in segment.words or []:
            text = (word.word or "").strip()
            if not text:
                continue
            words.append({
                "start": round(float(word.start), 3),
                "end": round(float(word.end), 3),
                "text_raw": text,
                "seg_start": round(float(segment.start), 3),
                "seg_text": (segment.text or "").strip(),
            })
    words.sort(key=lambda word: (word["start"], word["end"]))
    detected = getattr(info, "language", None) or lang or "unknown"
    return words, detected


def detect_language(model, samples, rate=44100, seconds=30.0):
    """The spoken language of the first half minute, for "auto".

    The caller needs the language before it can pick an engine: Chinese goes to
    FunASR, English to Whisper. Whisper answers that from its first window, so
    only that window is decoded and no transcript is kept — running a whole
    Chinese song through the English model to find out it is Chinese would be
    exactly the wasted pass this split exists to avoid.
    """
    data = whisper_audio(samples, rate)
    clip = data[: max(1, int(float(seconds) * WHISPER_SR))]
    segments, info = model.transcribe(
        clip,
        language=None,
        beam_size=1,
        vad_filter=False,
        condition_on_previous_text=False,
        without_timestamps=True,
    )
    for _segment in segments:  # the first window is enough to name the language
        break
    return getattr(info, "language", None) or "unknown"


def clean_text(value):
    return "".join(ch for ch in str(value) if ch not in PUNCT).strip()


def to_simplified(text):
    """Whisper often answers in Traditional Chinese; a zh-CN voicebank is not
    the place to discover that. zhconv is a small pure-python table (no model);
    when it is absent the text is left as transcribed rather than guessed."""
    if not HAN.search(str(text or "")):
        return text
    try:
        import zhconv
    except Exception:
        return text
    return zhconv.convert(str(text), "zh-cn")


def voiced_frames(rms, t, a, b):
    """How many 10 ms frames inside [a, b) rise above the voiced floor."""
    lo, hi = np.searchsorted(t, a), np.searchsorted(t, b)
    if hi <= lo:
        return 0
    floor = 10 ** (VOICED_FLOOR_DB / 20)
    return int(np.count_nonzero(rms[lo:hi] > floor))


def read_units(words, lang, rms, t, song_dur, span_median):
    """ASR words -> timed lyric units, with everything dropped recorded.

    Rules (the baseline's, unchanged):
      text  = punctuation removed; English contractions restored to the spelling
              a voice bank can read (only where the case makes it unambiguous);
      gate  = a word whose span is at or below -60 dB is a hallucination on
              silence: dropped and counted, never silently sung.
    """
    units, dropped = [], []
    for word in words:
        text = clean_text(word["text_raw"])
        record = {
            "text_raw": word["text_raw"], "text": text,
            "start": round(float(word["start"]), 3), "end": round(float(word["end"]), 3),
            "seg_start": round(float(word.get("seg_start", 0.0)), 2),
            "seg_text": word.get("seg_text", ""),
        }
        if not text:
            dropped.append({**record, "why": "punctuation, not a lyric"})
            continue
        if lang == "en" or not is_zh(text):
            key = text.lower()
            if key in CONTRACTIONS and (key not in CASE_SENSITIVE or text[:1].isupper()):
                record["text"] = CONTRACTIONS[key]
                record["normalized"] = True
        else:
            simplified = to_simplified(text)
            if simplified != text:
                record["text_raw_simplified"] = True
            record["text"] = simplified
        if record["end"] - record["start"] < 0.02 or record["start"] >= song_dur:
            dropped.append({**record, "why": "invalid time or past the end"})
            continue
        level = span_median(rms, t, record["start"], min(record["end"], song_dur))
        record["level_db"] = round(level, 1)
        voiced = voiced_frames(rms, t, record["start"], min(record["end"], song_dur))
        record["voiced_frames"] = voiced
        if voiced < MIN_VOICED_FRAMES:
            dropped.append({**record, "why": "word on silence (gate)"})
            continue
        units.append(record)
    units.sort(key=lambda unit: (unit["start"], unit["end"]))
    return units, dropped


def split_units_by_char(units):
    """Chinese units with several characters become one unit per character.

    Only the compatibility engine needs this: Whisper hands Chinese back as a
    token that may cover several characters, while FunASR already returns one
    timestamp per character.
    """
    out = []
    for unit in units:
        text = unit["text"]
        if is_zh(text) and len(text) > 1:
            step = (unit["end"] - unit["start"]) / len(text)
            for index, char in enumerate(text):
                out.append({**unit, "text": char, "start": round(unit["start"] + index * step, 3),
                            "end": round(unit["start"] + (index + 1) * step, 3)})
        else:
            out.append(unit)
    out.sort(key=lambda unit: (unit["start"], unit["end"]))
    return out
