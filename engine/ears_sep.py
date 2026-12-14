# -*- coding: utf-8 -*-
"""Two-stem separation with UVR-MDX-NET Voc FT, ported from the accepted
four-song baseline (research separate.py, 2026-12-14).

The model only separates vocal from everything else; it does not split lead,
harmony and instruments. A file that is already a vocal is not separated again.

Facts the caller relies on:
  - vocal + backing equals the decoded input sample for sample, so the two stems
    add back to the original and share its time origin;
  - frames and sample rate are reported in info.json;
  - the stems keep the floating amplitude (peak can exceed 1.0), which is why
    the clip bay lowers them when placed.
"""

from __future__ import annotations

import hashlib
import json
import os
import urllib.request

import numpy as np

from ears_common import SR

CHUNK_FFT = 7680
CHUNK_HOP = 1024
CHUNK_BINS = 3072
CHUNK_FRAMES = 255
# The chunk is CHUNK_FRAMES hops long, and the sliding window over it (with a
# half-FFT pad on both sides) yields CHUNK_FRAMES + 1 frames.
CHUNK_STEPS = CHUNK_FRAMES + 1
FADE = SR // 2


def load_session(model_path, threads=4):
    import onnxruntime as ort

    if not os.path.isfile(model_path):
        raise FileNotFoundError(f"separation model not found: {model_path}")
    options = ort.SessionOptions()
    options.intra_op_num_threads = int(threads)
    providers = ["CPUExecutionProvider"]
    if "DmlExecutionProvider" in ort.get_available_providers():
        options.enable_mem_pattern = False
        providers.insert(0, "DmlExecutionProvider")
    session = ort.InferenceSession(str(model_path), options, providers=providers)
    return session


def isolate(stereo, session):
    """One pass of the MDX voc FT model over the whole file, 50% cross-fade."""
    x = np.asarray(stereo, dtype=np.float32)
    fft, hop, bins = CHUNK_FFT, CHUNK_HOP, CHUNK_BINS
    length = CHUNK_FRAMES * hop
    pad = fft // 2
    fade = FADE
    step = length - 2 * fade
    window = np.hanning(fft + 1)[:-1].astype("f")
    env = np.ones(length, dtype="f")
    env[: 2 * fade] = np.linspace(0, 1, 2 * fade)
    env[-2 * fade:] = 1 - env[: 2 * fade]
    total = np.zeros(len(x), dtype="f")
    vocal = np.zeros_like(x)
    scale = np.zeros(length + fft, dtype="f")
    for j in range(CHUNK_FRAMES):
        scale[j * hop:j * hop + fft] += window ** 2

    for offset in range(-fade, len(x) - fade, step):
        lo = max(offset, 0)
        hi = min(offset + length, len(x))
        buf = np.zeros((2, length), dtype="f")
        sub = slice(lo - offset, hi - offset)
        buf[:, sub] = x[lo:hi].T
        frames = np.lib.stride_tricks.sliding_window_view(
            np.pad(buf, ((0, 0), (pad, pad)), mode="reflect"), fft, axis=1
        )[:, ::hop]
        spec = np.fft.rfft(frames * window, axis=-1)[:, :, :bins].transpose(0, 2, 1)
        inp = np.stack([spec.real, spec.imag], axis=1).reshape(1, 4, bins, CHUNK_STEPS)
        inp[:, :, :3] = 0
        pred = session.run(None, {session.get_inputs()[0].name: np.ascontiguousarray(inp)})[0][0]
        waves = np.fft.irfft(
            (pred[::2] + 1j * pred[1::2]).transpose(0, 2, 1), n=fft, axis=-1
        ) * window
        block = np.zeros((2, length + fft), dtype="f")
        for j in range(CHUNK_STEPS):
            block[:, j * hop:j * hop + fft] += waves[:, j]
        audio = (block[:, pad:-pad] / scale[pad:-pad]).T
        vocal[lo:hi] += audio[sub] * env[sub, None]
        total[lo:hi] += env[sub]

    if total.min() <= 0:
        raise RuntimeError("separation left uncovered samples")
    return vocal * (1.021 / total[:, None])


def enhanced(stereo, session):
    """Three polarities/boundaries averaged; only on request, it triples the time."""
    x = np.asarray(stereo, dtype=np.float32)
    result = isolate(x, session)
    result -= isolate(-x, session)
    result += isolate(np.pad(x, ((SR, SR), (0, 0))), session)[SR:-SR]
    return result / 3


def separate_file(source, out_dir, session, triple=False, ffmpeg=None):
    from ears_common import load_stereo, write_wav

    # load_stereo always answers 44100 Hz stereo: a native wav/flac at 44100 is
    # read directly, everything else is decoded (and resampled) by ffmpeg. That
    # is the one time origin shared by stems, notes and words.
    stereo, _rate = load_stereo(source, ffmpeg=ffmpeg)
    vocal = enhanced(stereo, session) if triple else isolate(stereo, session)
    backing = stereo - vocal
    os.makedirs(out_dir, exist_ok=True)
    write_wav(os.path.join(out_dir, "vocal.wav"), vocal, SR, "FLOAT")
    write_wav(os.path.join(out_dir, "backing.wav"), backing, SR, "FLOAT")
    digest = hashlib.sha256()
    with open(os.path.join(out_dir, "vocal.wav"), "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    info = {
        "input": os.path.basename(str(source)),
        "frames": int(len(stereo)),
        "rate": SR,
        "peak": float(np.abs(vocal).max()),
        "passes": 3 if triple else 1,
        "vocal_sha256": digest.hexdigest(),
    }
    with open(os.path.join(out_dir, "info.json"), "w", encoding="utf-8") as handle:
        json.dump(info, handle, ensure_ascii=False, indent=1)
        handle.write("\n")
    return info


def fetch_model(url, path, sha256=None):
    """Optional helper for a manual model drop; the installer does this normally."""
    if os.path.isfile(path):
        return path
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with urllib.request.urlopen(url, timeout=120) as response:
        data = response.read()
    if sha256 and hashlib.sha256(data).hexdigest() != sha256:
        raise ValueError("unexpected model digest")
    with open(path, "xb") as handle:
        handle.write(data)
    return path
