# -*- coding: utf-8 -*-
"""Melody notes from a vocal with GAME 1.0.3 Large ONNX, self-contained.

The installed folder is named GAME-1.0.3-medium-onnx, the folder name the
official release ships for these same weights; never choose weights by it.

Ported from the accepted four-song baseline (2026-12-14): the same five graphs,
the same 30 s window / 25 s hop, the same core-ownership rule and the same glue,
so a note here is the note that baseline heard. Nothing from the research tree
is imported at runtime — the graphs and their 5 named inputs are all this file
needs.

Why one window per model call: a batched call pads every input to the longest
one and the note boundaries move with the padding. The baseline measured that
and ran one window at a time, which is what this module does.
"""

from __future__ import annotations

import json
import os

import numpy as np

from ears_common import SR

WIN = 30.0
HOP = 25.0
OV = WIN - HOP
# Accepted condition "c2n": upstream default segment radius, no time-stretch
# scan, and the glue fix that only merges across a window boundary.
SEG_RADIUS = 0.02
SEG_THRESHOLD = 0.2
EST_THRESHOLD = 0.2
MIN_NOTE = 0.02

FILES = {
    "encoder": "encoder.onnx",
    "segmenter": "segmenter.onnx",
    "estimator": "estimator.onnx",
    "dur2bd": "dur2bd.onnx",
    "bd2dur": "bd2dur.onnx",
}


class GameModel:
    def __init__(self, model_dir, threads=4, device="cpu"):
        import onnxruntime as ort

        self.model_dir = str(model_dir)
        config_path = os.path.join(self.model_dir, "config.json")
        if not os.path.isfile(config_path):
            raise FileNotFoundError(f"GAME config not found: {config_path}")
        with open(config_path, "r", encoding="utf-8") as handle:
            config = json.load(handle)
        self.timestep = float(config.get("timestep", 0.01))
        self.samplerate = int(config.get("samplerate", SR))
        options = ort.SessionOptions()
        options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        options.enable_mem_pattern = False
        options.enable_cpu_mem_arena = False
        options.intra_op_num_threads = int(threads)
        providers = ["CPUExecutionProvider"]
        self.sessions = {}
        for key, name in FILES.items():
            path = os.path.join(self.model_dir, name)
            if not os.path.isfile(path):
                raise FileNotFoundError(f"required GAME graph not found: {path}")
            self.sessions[key] = ort.InferenceSession(path, sess_options=options, providers=providers)

    def infer(self, waveform):
        """One window: -> (durations, presence, scores) for the kept notes."""
        batch = np.asarray(waveform, dtype=np.float32)[None, :]
        duration = np.asarray([len(waveform) / float(self.samplerate)], dtype=np.float32)
        x_seg, x_est, mask_t = self.sessions["encoder"].run(
            None, {"waveform": batch, "duration": duration}
        )[:3]
        known_boundaries = np.zeros_like(mask_t, dtype=bool)
        boundaries = self.sessions["segmenter"].run(
            None,
            {
                "x_seg": x_seg,
                "language": np.full((1,), 0, dtype=np.int64),
                "known_boundaries": known_boundaries,
                "prev_boundaries": known_boundaries.copy(),
                "t": np.zeros((1,), dtype=np.float32),
                "maskT": mask_t,
                "threshold": np.array(SEG_THRESHOLD, dtype=np.float32),
                "radius": np.array(int(round(SEG_RADIUS / self.timestep)), dtype=np.int64),
            },
        )[0]
        durations_out, mask_n = self.sessions["bd2dur"].run(
            None, {"boundaries": boundaries, "maskT": mask_t}
        )
        presence, scores = self.sessions["estimator"].run(
            None,
            {
                "x_est": x_est,
                "boundaries": boundaries,
                "maskT": mask_t,
                "maskN": mask_n,
                "threshold": np.array(EST_THRESHOLD, dtype=np.float32),
            },
        )
        valid = mask_n[0].astype(bool)
        return durations_out[0][valid], presence[0][valid], scores[0][valid]


def windows(duration, win=WIN, hop=HOP):
    """Fixed overlapping windows whose cores tile [0, duration) exactly."""
    out = []
    k = 0
    while k * hop < duration - 1e-6:
        nominal = k * hop
        b = min(duration, nominal + win)
        a = max(0.0, b - win)
        out.append({"k": k, "a": round(a, 3), "b": round(b, 3)})
        k += 1
    for index, window in enumerate(out):
        last = index == len(out) - 1
        window["core_a"] = 0.0 if window["k"] == 0 else round(window["k"] * hop + OV / 2, 3)
        window["core_b"] = round(duration, 3) if last else round(window["k"] * hop + hop + OV / 2, 3)
    return out


def window_notes(model, y, window):
    a, b = window["a"], window["b"]
    wav = np.ascontiguousarray(y[int(round(a * SR)):int(round(b * SR))], dtype=np.float32)
    if wav.size == 0:
        return []
    durations, presence, scores = model.infer(wav)
    keep = np.asarray(durations) > 0
    slots = []
    t = a
    for dur, voiced, midi in zip(
        np.asarray(durations)[keep].tolist(),
        np.asarray(presence)[keep].tolist(),
        np.asarray(scores)[keep].tolist(),
    ):
        slots.append({"onset": round(t, 4), "dur": round(float(dur), 4),
                      "midi": round(float(midi), 3), "voiced": bool(voiced)})
        t += float(dur)
    return slots


def cover(model, y, win=WIN, hop=HOP):
    """Whole-file coverage: notes are kept by the window whose core holds them."""
    duration = len(y) / float(SR)
    per_window, kept, dropped = [], [], 0
    for window in windows(duration, win, hop):
        slots = [slot for slot in window_notes(model, y, window) if slot["voiced"]]
        per_window.append({**window, "voiced": len(slots),
                           "voiced_sec": round(sum(s["dur"] for s in slots), 3)})
        for slot in slots:
            if window["core_a"] - 1e-6 <= slot["onset"] < window["core_b"] - 1e-6:
                kept.append({**slot, "win": window["k"]})
            else:
                dropped += 1
    kept.sort(key=lambda note: note["onset"])

    merged, overlap_fixed, out = 0, 0, []
    for note in kept:
        if out:
            prev = out[-1]
            gap = note["onset"] - (prev["onset"] + prev["dur"])
            if gap < -0.02:
                overlap_fixed += 1
                prev["dur"] = round(max(0.0, note["onset"] - prev["onset"]), 4)
            elif prev["win"] != note["win"] and gap <= 0.015 and abs(note["midi"] - prev["midi"]) < 0.1:
                prev["dur"] = round(note["onset"] + note["dur"] - prev["onset"], 4)
                merged += 1
                continue
        out.append(dict(note))

    notes = [
        {"start": round(n["onset"], 3), "dur": round(n["dur"], 3), "midi": round(n["midi"]),
         "raw_pitch": n["midi"]}
        for n in out
        if n["dur"] >= MIN_NOTE
    ]
    stats = {
        "windows": len(per_window),
        "kept": len(kept),
        "dropped_outside_core": dropped,
        "merged_glue": merged,
        "overlap_fixed": overlap_fixed,
        "seg_radius": SEG_RADIUS,
        "win": win,
        "hop": hop,
        "song_dur": round(duration, 3),
    }
    return notes, stats
