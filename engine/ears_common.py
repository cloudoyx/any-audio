# -*- coding: utf-8 -*-
"""Shared helpers for the ears worker.

Everything here is local and dependency-light on purpose: the ears runtime is
installed apart from singing and from the VST3 runtime, so it carries only
numpy / scipy / soundfile / onnxruntime / praat-parselmouth / faster-whisper.

The audio time origin is one place for the whole job: decode once, resample once
to 44100 Hz mono for analysis and keep the stereo original for the stems, so a
stem, a note and a word all describe the same second.
"""

from __future__ import annotations

import json
import math
import os
import subprocess
import tempfile

import numpy as np

SR = 44100
HOP = 0.01          # analysis grid step, seconds
WIN = 0.025         # envelope window, seconds


def load_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except FileNotFoundError:
        return default


def dump_json(path, obj):
    directory = os.path.dirname(os.path.abspath(path))
    if directory:
        os.makedirs(directory, exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(obj, handle, ensure_ascii=False, indent=1)
        handle.write("\n")


def db(value):
    return round(float(20.0 * math.log10(max(1e-9, float(value)))), 2)


def _ffmpeg_decode(path, ffmpeg):
    """Decode anything ffmpeg reads into 44100 Hz stereo float32.

    Output goes to a temp file, not a pipe: the host sandbox can refuse pipes,
    and a truncated pipe would look like a corrupt recording.
    """
    exe = ffmpeg or "ffmpeg"
    # A temp DIRECTORY, not mkstemp: ffmpeg refuses to overwrite a file that
    # already exists, and an empty placeholder would make it exit cleanly with
    # nothing written — which then looks like a corrupt recording.
    scratch = tempfile.mkdtemp(prefix="anyaudio-ears-dec-")
    temp = os.path.join(scratch, "decoded.f32")
    try:
        subprocess.run(
            [exe, "-nostdin", "-y", "-v", "error", "-xerror", "-i", str(path),
             "-map", "0:a:0", "-ar", str(SR), "-ac", "2", "-f", "f32le", temp],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
        )
        audio = np.fromfile(temp, dtype="<f4")
        if audio.size == 0:
            raise ValueError("empty audio stream")
        return audio.reshape(-1, 2).astype(np.float32)
    finally:
        try:
            os.remove(temp)
        except OSError:
            pass
        try:
            os.rmdir(scratch)
        except OSError:
            pass


def load_stereo(path, ffmpeg=None):
    """Return (stereo float32 [n,2], source sample rate)."""
    import soundfile as sf

    info = None
    try:
        info = sf.info(str(path))
    except Exception:
        info = None
    if info is not None and info.samplerate == SR and 0 < info.channels <= 2:
        data, _ = sf.read(str(path), dtype="float32", always_2d=True)
        if data.size == 0 or not np.isfinite(data).all():
            raise ValueError("empty or invalid audio")
        return (np.repeat(data, 2, axis=1) if data.shape[1] == 1 else data), info.samplerate
    data = _ffmpeg_decode(path, ffmpeg)
    if not np.isfinite(data).all():
        raise ValueError("empty or invalid audio")
    return data, SR


def resample(x, source_rate, target_rate=SR):
    if int(source_rate) == int(target_rate):
        return np.asarray(x, dtype=np.float32)
    from scipy.signal import resample_poly

    factor = math.gcd(int(source_rate), int(target_rate))
    up = int(target_rate) // factor
    down = int(source_rate) // factor
    return resample_poly(np.asarray(x, dtype=np.float32), up, down).astype(np.float32)


def mono(stereo):
    return np.asarray(stereo, dtype=np.float32).mean(axis=1)


def envelope(y):
    """Per-frame RMS on a fixed 10 ms grid, with frame centres in seconds."""
    win = int(round(WIN * SR))
    hop = int(round(HOP * SR))
    data = np.asarray(y, dtype=np.float64)
    cumulative = np.cumsum(np.concatenate([[0.0], data * data]))
    idx = np.arange(0, len(data) - win + 1, hop)
    if idx.size == 0:
        return np.array([0.0]), np.array([0.0])
    rms = np.sqrt(np.maximum(0.0, (cumulative[idx + win] - cumulative[idx]) / win))
    return rms, idx / SR + WIN / 2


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


def pitch_curve(y):
    """10 ms f0 curve, the source the score's tail extension reads.

    Praat (parselmouth) is the same estimator the accepted baseline used; when
    it is missing the curve is simply absent and tail extension is skipped —
    never guessed from the note grid.
    """
    try:
        import parselmouth
    except Exception:
        return None
    sound = parselmouth.Sound(np.asarray(y, dtype=np.float64), SR)
    pitch = sound.to_pitch(HOP, 80, 800)
    hz = pitch.selected_array["frequency"]
    first = float(pitch.xs()[0]) if len(pitch.xs()) else 0.0
    return {"first": first, "step": HOP, "hz": np.round(np.asarray(hz, dtype=np.float64), 2).tolist()}


def write_wav(path, data, rate=SR, subtype="FLOAT"):
    import soundfile as sf

    directory = os.path.dirname(os.path.abspath(path))
    if directory:
        os.makedirs(directory, exist_ok=True)
    sf.write(str(path), data, rate, subtype=subtype)


def read_wav_mono(path):
    import soundfile as sf

    data, rate = sf.read(str(path), dtype="float32", always_2d=True)
    return data.mean(axis=1), rate
