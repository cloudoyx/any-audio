# -*- coding: utf-8 -*-
"""Beat This! beats and downbeats, the tidy grid, and the bar phase.

Ported from two frozen rounds of research: ears-073-r1 (CPJKU official
split/aggregate and the `minimal` peak postprocessor) and ears-073-r1-2 (the
tidy grid, the 2x-interval fill candidate, and the downbeat-phase rule). No song
name, score or ground truth is read here, and no threshold is fitted per track.

Two implementation choices differ from the research run:

* The research decoded with soundfile + soxr. Here ffmpeg decodes straight to
  22050 Hz mono in one pass — the same signal the harmony stage reads, so both
  stages share one time origin. Both resamplers are polyphase; in the
  acceptance run against the research pipeline every beat landed on the same
  50 fps frame.
* torch's `max_pool1d(7, stride 1, padding 3)` peak test is replaced by
  `scipy.ndimage.maximum_filter1d(size=7, mode='constant', cval=0.0)`, which
  finds the same frames without pulling torch into the runtime.

The model predicts beats and downbeats. It does not predict a time signature:
`meter_phase` adopts a bar length only when the downbeat marks agree on one,
and says so; otherwise the bars that follow are an explicit default grouping.
"""

from __future__ import annotations

import os
import subprocess
import time

import numpy as np
import scipy.ndimage as ndi
from scipy.signal import find_peaks

FPS = 50
SR = 22050
CHUNK_FRAMES = 1500
BORDER = 6

# Tidying an interval (ears-073-r1-2 §2): a ratio to the local stable median.
STABLE_RATIO = (0.70, 1.45)
FILL_RATIO = (1.76, 2.24)

# Bar phase (ears-073-r1-2 §10): how much evidence a bar length needs.
PHASE_MIN_MARKS = 3
PHASE_MIN_SHARE = 0.55
PHASE_PERIODS = (2, 3, 4, 6)
# Two beats is a half bar, never a time signature: it is what a halved-tempo
# four-beat song looks like, so it is reported as a grouping and not as a meter.
METER_NAMES = {3: '3/4', 4: '4/4', 6: '6/8'}


class BeatModelMissing(RuntimeError):
    """The beat model component is not on disk; the caller names what to install."""

    component = 'music'


def model_complete(model_dir):
    """Both pinned Beat This! graphs are present; the worker never downloads."""
    if not model_dir or not os.path.isdir(model_dir):
        return False
    return all(os.path.isfile(os.path.join(model_dir, name))
               for name in ('logmel.onnx', 'beat_this_final0.onnx'))


def decode_mono(path, ffmpeg='ffmpeg', sr=SR):
    """Decode one audio file to mono float32 at the model rate, 0 = file start."""
    command = [ffmpeg, '-nostdin', '-v', 'error', '-i', path, '-map', 'a:0',
               '-ac', '1', '-ar', str(sr), '-f', 'f32le', '-hide_banner', '-loglevel', 'error', '-']
    result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=False)
    if result.returncode != 0:
        detail = result.stderr.decode('utf8', 'replace').strip()[-300:]
        raise ValueError(f'could not decode {os.path.basename(path)}: {detail}')
    samples = np.frombuffer(result.stdout, dtype='<f4').astype(np.float32)
    if len(samples) < sr // 2:
        raise ValueError('audio too short for beat tracking')
    return samples


def _session(model_path, threads):
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = max(1, int(threads or 4))
    options.inter_op_num_threads = 1
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    return ort.InferenceSession(model_path, options, providers=['CPUExecutionProvider'])


def load_sessions(model_dir, threads=4):
    mel_path = os.path.join(model_dir, 'logmel.onnx')
    beat_path = os.path.join(model_dir, 'beat_this_final0.onnx')
    for path in (mel_path, beat_path):
        if not os.path.isfile(path):
            raise BeatModelMissing(f'the beat model is not installed: {os.path.basename(path)}')
    return _session(mel_path, threads), _session(beat_path, threads)


def split_starts(n_frames):
    """Official `split_piece`: fixed 1500-frame windows, 6-frame borders."""
    starts = list(range(-BORDER, n_frames - BORDER, CHUNK_FRAMES - 2 * BORDER))
    if n_frames > CHUNK_FRAMES - 2 * BORDER:
        starts[-1] = n_frames - (CHUNK_FRAMES - BORDER)
    return starts


def predict_logits(session, mel):
    """Run the windows and aggregate them the official `keep_first` way."""
    frames = int(mel.shape[0])
    beats = np.full(frames, -1000.0, dtype=np.float32)
    downs = beats.copy()
    pieces = []
    for start in split_starts(frames):
        take = mel[max(start, 0):min(start + CHUNK_FRAMES, frames)]
        left = max(0, -start)
        right = max(0, min(BORDER, start + CHUNK_FRAMES - frames))
        chunk = np.pad(take, ((left, right), (0, 0)), mode='constant', constant_values=0.0)
        out = session.run(None, {'mel': chunk[None, :, :].astype(np.float32)})
        pieces.append((start, np.asarray(out[0], dtype=np.float32).reshape(-1),
                       np.asarray(out[1], dtype=np.float32).reshape(-1)))
    for start, beat_logits, down_logits in reversed(pieces):
        begin = start + BORDER
        end = start + CHUNK_FRAMES - BORDER
        beats[begin:end] = beat_logits[BORDER:-BORDER]
        downs[begin:end] = down_logits[BORDER:-BORDER]
    return beats, downs


def _peaks(logits):
    """Frames that are strictly positive and not beaten in a 7-frame window."""
    values = np.asarray(logits, dtype=np.float32)
    pooled = ndi.maximum_filter1d(values, size=7, mode='constant', cval=0.0)
    return np.flatnonzero((values == pooled) & (values > 0)).astype(int)


def _dedup(frames):
    """Merge peaks one frame apart into their running average, as the official code does."""
    if len(frames) == 0:
        return []
    out = []
    current = float(frames[0])
    count = 1
    for frame in frames[1:]:
        if frame - current <= 1:
            count += 1
            current += (frame - current) / count
        else:
            out.append(current)
            current = float(frame)
            count = 1
    out.append(current)
    return out


def predict(samples, model_dir, threads=4):
    """Beat and downbeat times in seconds, plus what the run actually did."""
    started = time.perf_counter()
    mel_session, beat_session = load_sessions(model_dir, threads)
    mel = mel_session.run(None, {'audio': samples[None, :].astype(np.float32)})[0]
    mel = np.asarray(mel, dtype=np.float32)
    load_seconds = time.perf_counter() - started
    started = time.perf_counter()
    beat_logits, down_logits = predict_logits(beat_session, mel)
    infer_seconds = time.perf_counter() - started
    beat_times = np.asarray(_dedup(_peaks(beat_logits)), dtype=np.float64) / FPS
    raw_down = np.asarray(_dedup(_peaks(down_logits)), dtype=np.float64) / FPS
    # A downbeat is a mark on a beat, never an extra tick between them.
    down_times = np.unique([beat_times[int(np.argmin(np.abs(beat_times - t)))] for t in raw_down]) \
        if len(beat_times) else np.asarray([], dtype=np.float64)
    return {
        'beats': [round(float(t), 4) for t in beat_times],
        'downbeats': [round(float(t), 4) for t in down_times],
        'frames': int(len(beat_logits)),
        'melFrames': int(mel.shape[0]),
        'sampleRate': SR,
        'frameRate': FPS,
        'peakRule': 'positive logit that is the maximum of its 7-frame window',
        'seconds': {'load': round(load_seconds, 3), 'inference': round(infer_seconds, 3)},
    }


def _fit_interval(times):
    """Beat interval from a straight-line fit over the whole grid.

    A median of frame-quantised differences is off by half a frame per beat
    (0.62 instead of 0.625 at 96 BPM). The slope through all beats does not
    accumulate that error, so the reported tempo is the grid's own tempo.
    """
    values = np.asarray(times, dtype=np.float64)
    if len(values) < 3:
        return 0.0
    slope = float(np.polyfit(np.arange(len(values), dtype=np.float64), values, 1)[0])
    return slope if slope > 0 else 0.0


def _stable_median(intervals):
    """Local stable interval: four rounds, each excluding the previous outliers."""
    values = np.asarray(intervals, dtype=np.float64)
    if len(values) == 0:
        return 0.0
    keep = values
    median = float(np.median(values))
    for _ in range(4):
        lo, hi = STABLE_RATIO[0] * median, STABLE_RATIO[1] * median
        subset = values[(values >= lo) & (values <= hi)]
        if len(subset) == 0:
            break
        keep = subset
        median = float(np.median(subset))
    return float(np.median(keep))


def onset_strength(samples, sr=SR, hop=220, win=1024):
    """Spectral-flux onsets at 100 frames per second, standardised over the file.

    Used only to ask one question: is there anything at the position where a beat
    would be if the model had tracked half the tempo? A position with no onset is
    an empty grid slot, not a missing beat.
    """
    frames = max(0, (len(samples) - win) // hop + 1)
    if frames < 3:
        return np.zeros(0, np.float32), sr / hop
    window = np.hanning(win).astype(np.float32)
    flux = np.zeros(frames, np.float32)
    previous = None
    block = 512
    for start in range(0, frames, block):
        stop = min(start + block, frames)
        chunk = np.stack([np.asarray(samples[i * hop:i * hop + win], np.float32) * window
                          for i in range(start, stop)]).astype(np.float32)
        spectrum = np.abs(np.fft.rfft(chunk, axis=1)).astype(np.float32)
        if previous is None:
            increase = np.maximum(0.0, np.diff(spectrum, axis=0)).sum(axis=1)
            flux[start + 1:stop] = increase
        else:
            increase = np.maximum(0.0, np.diff(np.vstack([previous[None, :], spectrum]), axis=0)).sum(axis=1)
            flux[start] = increase[0]
            flux[start + 1:stop] = increase[1:]
        previous = spectrum[-1]
    flux = (flux - flux.mean()) / (flux.std() + 1e-9)
    return flux, sr / hop


def _onset_probe(flux, fps, half=0.05):
    """A function that reports the strongest onset near one time."""
    if flux is None or len(flux) == 0 or fps <= 0:
        return None
    width = max(1, int(round(half * fps)))

    def probe(time_value):
        index = int(round(float(time_value) * fps))
        low, high = max(0, index - width), min(len(flux), index + width + 1)
        return float(flux[low:high].max()) if high > low else 0.0

    return probe


def _median(values):
    return float(np.median(values)) if len(values) else 0.0


def _run_decision(indices, beats, intervals, stable, stable_flags, probe):
    """Should this run of doubled intervals be split, or is it a real tempo change?

    Four gates, all of them said out loud in the answer:
    1. the beats on both sides of the run keep the same stable tempo;
    2. every interval is a strict double of it (within the frozen tolerance);
    3. the sparse beats and the beat after the run sit on that tempo's grid, so a
       midpoint is a grid position and not a guess;
    4. the midpoints carry onset energy of their own — an empty slot does not
       become a beat just because it is halfway between two real ones.
    """
    first, last = indices[0], indices[-1]
    before = stable_flags[max(0, first - 2):first]
    after = stable_flags[last + 1:last + 3]
    if len(before) < 2 or len(after) < 2 or not (np.all(before) and np.all(after)):
        return None, '两侧拍点不稳定'
    before_tempo = float(np.median(intervals[max(0, first - 2):first]))
    after_tempo = float(np.median(intervals[last + 1:last + 3]))
    if abs(before_tempo - after_tempo) > 0.05 * stable:
        return None, '两侧速度不同'
    count = last - first + 1
    ratios = intervals[first:last + 1] / stable
    if np.any(np.abs(ratios - 2.0) > 0.24):
        return None, '间隔不是严格两倍'
    span = beats[last + 1] - beats[first]
    missing = int(round(span / stable)) - count
    if missing != count:
        return None, '补拍数与间隔不成整数倍'
    sparse = beats[first:last + 2]
    tolerance = 0.15 * stable
    positions = np.rint((sparse - beats[first]) / stable).astype(int)
    if np.any(np.diff(positions) != 2):
        return None, '稀疏拍点对不上既有网格'
    if last + 2 < len(beats):
        following = int(round((beats[last + 2] - beats[first]) / stable))
        if following != int(positions[-1]) + 1:
            return None, '补拍后的下一拍接不上网格'
    offsets = sparse - (beats[first] + positions * stable)
    if np.any(np.abs(offsets) > tolerance):
        return None, '稀疏拍点对不上既有网格'
    if probe is None:
        return None, '没有起音证据可用'
    midpoints = [float((beats[index] + beats[index + 1]) / 2.0) for index in indices]
    beat_level = _median([probe(t) for t in beats])
    mid_level = _median([probe(t) for t in midpoints])
    empty_level = _median([probe(t + stable / 4.0) for t in midpoints])
    if beat_level <= 0:
        return None, '没有起音证据可用'
    if mid_level < 0.30 * beat_level or mid_level - empty_level < 0.8:
        return None, '中点没有起音证据（可能是真实变速）'
    return {'indices': list(indices), 'midpoints': midpoints,
            'evidence': {'midpoint': round(mid_level, 2), 'beat': round(beat_level, 2),
                         'empty': round(empty_level, 2)}}, None


def tidy(times, flux=None, flux_fps=100.0):
    """Keep every detected beat, and split a doubled grid only with evidence.

    The detected beats are never removed or moved: a split adds a beat between
    two of them and marks it `source: 'fill-half'`. A doubled stretch that fails a
    gate is left exactly as detected and reported as uncertain, so a real tempo
    change is never flattened and a half-tempo stretch is never silently trusted.
    """
    beats = sorted({round(float(t), 4) for t in times})
    empty = {'beats': [{'t': t, 'added': False, 'source': 'model'} for t in beats],
             'stableSec': 0.0, 'counts': {'detected': len(beats), 'filled': 0, 'short': 0, 'long': 0},
             'fills': [], 'uncertain': []}
    if len(beats) < 4:
        return empty
    intervals = np.diff(beats)
    stable = _stable_median(intervals)
    fitted = _fit_interval(beats)
    if fitted > 0 and abs(fitted - stable) <= 0.08 * stable:
        stable = fitted
    if stable <= 0:
        return empty
    ratio = intervals / stable
    doubled = (ratio >= FILL_RATIO[0]) & (ratio <= FILL_RATIO[1])
    stable_flags = (ratio >= STABLE_RATIO[0]) & (ratio <= STABLE_RATIO[1])
    probe = _onset_probe(flux, flux_fps)

    fills = []
    uncertain = []
    index = 0
    while index < len(doubled):
        if not doubled[index]:
            index += 1
            continue
        end = index
        while end + 1 < len(doubled) and doubled[end + 1]:
            end += 1
        indices = list(range(index, end + 1))
        decision, reason = _run_decision(indices, np.asarray(beats), intervals, stable, stable_flags, probe)
        if decision:
            fills.extend(decision['midpoints'])
        else:
            uncertain.append({'fromSec': round(float(beats[index]), 3),
                              'toSec': round(float(beats[end + 1]), 3),
                              'beats': len(indices) + 1, 'reason': reason})
        index = end + 1

    # Any other long gap is left alone too, but never silently: a 3x interval is
    # not a dropped beat this stage is allowed to invent, and the caller should
    # know the grid is coarse there.
    for index, ratio_value in enumerate(ratio):
        if ratio_value > STABLE_RATIO[1] and not doubled[index]:
            uncertain.append({'fromSec': round(float(beats[index]), 3),
                              'toSec': round(float(beats[index + 1]), 3),
                              'beats': 2, 'ratio': round(float(ratio_value), 2),
                              'reason': f'拍间距约为 {ratio_value:.1f} 倍，未拆分'})

    grid = []
    for index, time_value in enumerate(beats):
        grid.append({'t': round(float(time_value), 4), 'added': False, 'source': 'model'})
    for midpoint in fills:
        grid.append({'t': round(float(midpoint), 4), 'added': True, 'source': 'fill-half'})
    grid.sort(key=lambda row: row['t'])
    return {
        'beats': grid,
        'stableSec': round(stable, 4),
        'counts': {'detected': len(beats), 'filled': len(fills),
                   'short': int(np.sum(ratio < STABLE_RATIO[0])),
                   'long': int(np.sum(ratio > FILL_RATIO[1]))},
        'fills': [round(float(t), 3) for t in sorted(fills)],
        'uncertain': uncertain,
    }


def meter_phase(beat_times, downbeat_times):
    """The bar length the downbeat marks support, or an explicit "not identified"."""
    grid = np.asarray(beat_times, dtype=np.float64)
    if len(grid) < 2:
        return {'beatsPerBar': 4, 'identified': False, 'source': 'default', 'phase': 0,
                'gapCounts': {}, 'marks': 0, 'share': 0.0,
                'note': '拍点太少，无法判断小节；下面按每小节 4 拍默认分组，未识别。'}
    interval = float(np.median(np.diff(grid)))
    marks = []
    for time_value in downbeat_times:
        nearest = int(np.argmin(np.abs(grid - time_value)))
        if abs(grid[nearest] - time_value) <= 0.5 * interval:
            marks.append(nearest)
    marks = sorted(set(marks))
    gaps = np.diff(marks) if len(marks) > 1 else np.asarray([], dtype=int)
    counts = {period: int(np.sum(gaps == period)) for period in PHASE_PERIODS}
    best = max(PHASE_PERIODS, key=lambda period: (counts[period], period == 4, period == 3, period == 6))
    if counts[best] == 0:
        return {'beatsPerBar': 4, 'identified': False, 'source': 'default', 'phase': 0,
                'gapCounts': counts, 'marks': len(marks), 'share': 0.0,
                'note': '强拍标记不足以支持任何拍号；下面按每小节 4 拍默认分组，未识别。'}
    participating = []
    for index, gap in enumerate(gaps):
        if gap == best:
            participating.extend([marks[index], marks[index + 1]])
    residues = np.asarray(participating) % best
    values, counts_by_residue = np.unique(residues, return_counts=True)
    phase = int(values[int(np.argmax(counts_by_residue))])
    share = float(np.max(counts_by_residue) / len(residues)) if len(residues) else 0.0
    identified = counts[best] >= PHASE_MIN_MARKS and share >= PHASE_MIN_SHARE
    half_bar = best == 2
    total_marks = sum(counts.values()) or 1
    alternatives = [
        {'beatsPerBar': period, 'count': counts[period],
         'share': round(counts[period] / total_marks, 3),
         'name': METER_NAMES.get(period)}
        for period in PHASE_PERIODS if counts[period]
    ]
    if identified and half_bar:
        note = (f'强拍每 {best} 拍一次（{counts[best]} 段，相位占比 {share:.0%}）；按两拍一小节分组，'
                '但这不是拍号结论——四拍曲速度减半时就会出现这种标记。')
    elif identified:
        note = (f'强拍间隔以 {best} 拍为主（{counts[best]} 段），相位占比 {share:.0%}，'
                f'按每小节 {METER_NAMES[best]} 输出小节。')
        if best == 4 and counts.get(3, 0) + counts.get(6, 0) > 0:
            note += ('三拍与六拍也各有标记（' + f"3 拍 {counts.get(3, 0)} 段、6 拍 {counts.get(6, 0)} 段"
                     + '），复拍子可能被读成四拍，按实际听感定。')
        elif best == 4:
            note += '这份音频里没有出现三拍或六拍的强拍间隔；复拍子若只标在三拍上，这一版会读成四拍。'
        if best == 6 and counts.get(3):
            # Six marks can equally be three beats at half the tempo; say so
            # instead of presenting the compound reading as the only one.
            note += '六拍一小节与「三拍、速度减半」是同一张网，这里按六拍计。'
    else:
        note = (f'强拍间隔以 {best} 拍为主但证据不足（{counts[best]} 段、相位占比 {share:.0%}），'
                '不声称拍号；下面按每小节 4 拍默认分组，未识别。')
    return {
        'beatsPerBar': int(best), 'identified': bool(identified),
        'source': 'model' if identified else 'default',
        'phase': phase if identified else 0,
        'gapCounts': counts, 'marks': len(marks), 'share': round(share, 3),
        'halfBar': bool(identified and half_bar),
        'meterName': METER_NAMES[best] if identified and not half_bar else None,
        'alternatives': alternatives,
        'note': note,
    }


def onset_peak_rhythm(beat_times, flux, flux_fps=100.0, ratio=2, tolerance=0.045):
    """Measure whether real onset peaks repeatedly fill the inner grid positions.

    Probe strength alone cannot tell a swung subdivision from a single syncopation.
    Here local spectral-flux maxima within a small tolerance of the predicted
    positions are counted as real attacks; a division is reported only when it
    repeats on the beat intervals and its own peaks are separated from each other.
    """
    grid = np.asarray(beat_times, dtype=np.float64)
    if flux is None or len(flux) < 8 or ratio not in (2, 3) or len(grid) < 5:
        return None
    fps = float(flux_fps)
    h = float(np.median(np.diff(grid)))
    if h <= 0:
        return None
    peaks, _ = find_peaks(flux, prominence=.3, distance=max(1, int(round(.06 * fps))))
    times = peaks / fps
    strengths = flux[peaks]
    rows = []
    for index in range(2, len(grid) - 2):
        gap = float(grid[index + 1] - grid[index])
        if not (.86 * h <= gap <= 1.14 * h):
            continue
        found = []
        for phase in range(ratio):
            target = float(grid[index]) + gap * phase / ratio
            near = np.where((np.abs(times - target) <= tolerance) & (strengths > .35))[0]
            if len(near) == 0:
                found.append(None)
            else:
                pick = near[int(np.argmax(strengths[near]))]
                found.append((float(times[pick]), float(strengths[pick])))
        rows.append(found)
    if not rows:
        return None
    levels = {phase: [row[phase] for row in rows if row[phase] is not None] for phase in range(ratio)}
    coverage = {phase: round(len(levels[phase]) / len(rows), 3) for phase in range(ratio)}
    # A real subdivision must appear at every grid position (not just one
    # accidental point) and both interior positions must recur at a useful rate.
    full = sum(1 for row in rows if all(item is not None for item in row)) / len(rows)
    inner = [coverage[phase] for phase in range(1, ratio)]
    present = [[item[1] for item in row if item is not None] for row in rows]
    present = [values for values in present if values]
    if not present:
        return None
    med = float(np.median([max(values) for values in present]))
    inner_values = [item[1] for phase in range(1, ratio) for item in levels[phase]]
    inner_level = float(np.median(inner_values)) if inner_values else 0.0
    return {'ratio': ratio, 'intervals': len(rows), 'coverage': round(full, 3),
            'phaseCoverage': [coverage[phase] for phase in range(ratio)],
            'innerLevelRatio': round(inner_level / max(med, .01), 3),
            'innerAll': bool(min(inner) >= .55)}


def rhythm_credibility(beat_times, meter, flux=None, flux_fps=100.0):
    """Explain how much the metrical reading is supported; never move a beat.

    A meter is an inference from periodic accents. The frozen phase rule only
    counts downbeat-mark gaps, so a grid whose accent cycle is itself half-time
    or compound can satisfy it without being a true time signature. Here the
    intervals between *supplied* beats are tested against dense, same-tempo
    subdivisions. A subdivision counts only when its midpoints (or thirds) carry
    onset energy beyond the empty alternative phase and are at least partly as
    strong as the surrounding beats. The beat model's original times stay intact;
    the extra positions are only an explanation, never new beats or a bar grid.
    """
    grid = np.asarray(beat_times, dtype=np.float64)
    interval = float(np.median(np.diff(grid))) if len(grid) > 1 else 0.0
    count = len(grid)
    probe = _onset_probe(flux, flux_fps)
    baseline = {
        'meterConfidence': 'insufficient' if meter.get('identified') else 'unverified',
        'evidenceLevel': 'insufficient' if not meter.get('identified') else 'downbeat-marks-only',
        'subdivision': {'isSubdivision': False, 'kind': 'undetermined', 'ratio': None,
                        'coverage': None, 'midRatio': None, 'contrast': None, 'intervals': 0},
        'tempo': {'ambiguous': False, 'bpm': None, 'alternativeBpm': None, 'note': ''},
        'meterCandidates': [],
        'meterNote': '没有足够的起音与强拍证据来确认拍号。',
    }
    if probe is None or count < 4 or interval <= 0:
        if meter.get('identified'):
            baseline['meterConfidence'] = 'unverified'
            baseline['meterNote'] = '未测量到起音细致证据，不能把强拍标记推出为拍号定论。'
        return baseline

    beat_flux = np.array([probe(t) for t in grid], dtype=np.float64)
    if float(np.median(beat_flux)) <= 0:
        if meter.get('identified'):
            baseline['meterConfidence'] = 'unverified'
            baseline['meterNote'] = '拍点处没有足够起音强度，不能确认拍号。'
        return baseline
    intervals = np.diff(grid)
    # Only intervals near the stable main layer can describe subdivisions of
    # that layer. A locally double-length gap is a model gap, not a subdivision.
    steady = (intervals >= .86 * interval) & (intervals <= 1.14 * interval)

    triple = onset_peak_rhythm(grid, flux, flux_fps, 3)
    duple = onset_peak_rhythm(grid, flux, flux_fps, 2)

    def recurring(candidate, ratio):
        # Real flux peaks at *each* inner grid position must recur over time.
        # A single syncopation or one lone peak at a middle position is not a
        # periodic subdivision. Probe strength below 0.35 is noise-level here.
        return bool(candidate and candidate['intervals'] >= 8
                    and min(candidate['phaseCoverage'][1:ratio]) >= .50
                    and candidate['innerLevelRatio'] >= .32)

    subdivision_style = 'none'
    chosen = None
    if recurring(triple, 3):
        subdivision_style, chosen = 'triple', triple
    elif interval <= .45 and recurring(duple, 2):
        subdivision_style, chosen = 'duple', duple
    subdivided = subdivision_style != 'none'
    evidence = chosen or triple or duple or {'ratio': None, 'intervals': 0, 'coverage': 0.0,
                                              'phaseCoverage': [], 'innerLevelRatio': 0.0}
    subdivisions = {
        'kind': subdivision_style, 'ratio': chosen.get('ratio') if chosen else None,
        'coverage': evidence['coverage'], 'phaseCoverage': evidence['phaseCoverage'],
        'midRatio': evidence['innerLevelRatio'], 'intervals': evidence['intervals'],
        'isSubdivision': subdivided,
    }

    bpm = round(60.0 / interval, 2) if interval > 0 else None
    doubled = round(60.0 / (interval * 2), 2) if interval > 0 else None
    coarse = (intervals >= 1.7 * interval) & (intervals <= 2.3 * interval)
    short_share = float(np.mean(steady))
    coarse_share = float(np.mean(coarse))
    tempo = {'ambiguous': False, 'bpm': bpm, 'alternativeBpm': None, 'note': ''}
    if subdivided:
        subdivisions_display = '三等分' if subdivision_style == 'triple' else '二等分'
        tempo['evidence'] = {'kind': subdivision_style, 'intervals': evidence['intervals'],
                             'phaseCoverage': evidence['phaseCoverage'],
                             'innerLevelRatio': evidence['innerLevelRatio']}
        tempo['note'] = (f'拍内有重复的{subdivisions_display}起音：{evidence["intervals"]} 个稳定拍间里，'
                         f'每个内部位置的起音复发率是 {"/".join(f"{v:.0%}" for v in evidence["phaseCoverage"][1:])}，'
                         f'内部峰强度约为拍点强峰的 {evidence["innerLevelRatio"]:.0%}。模型拍点本身没有改动。')
        if interval <= .45:
            tempo['ambiguous'] = True
            tempo['alternativeBpm'] = doubled
            tempo['note'] += f' 快拍层可读作 {bpm} BPM，较慢读法约 {doubled} BPM；两者只相差倍速。'
        elif subdivision_style == 'triple' and interval <= .78:
            tempo['ambiguous'] = True
            tempo['alternativeBpm'] = round(60.0 / (interval / 3.0), 2)
            tempo['macroBeatBpm'] = round(60.0 / (interval * 1.5), 2)
            tempo['note'] += (f' 按模型拍网约 {bpm} BPM；若把每个细分当一拍，约 {tempo["alternativeBpm"]} BPM；'
                              f'若按每小节两大拍（每拍三个细分）计，约 {tempo["macroBeatBpm"]} BPM。'
                              '这些是同一节奏的不同计拍口径，不能只报一个数当作唯一速度。')
    elif coarse_share >= .12 and short_share >= .20:
        # A model may switch between a fast layer and gaps of about twice that
        # layer. The median alone is then one of two readings, not a tempo fact.
        coarse_median = float(np.median(intervals[coarse]))
        slow_bpm = round(60.0 / coarse_median, 2)
        tempo = {'ambiguous': True, 'bpm': bpm, 'alternativeBpm': slow_bpm,
                 'evidence': {'shortShare': round(short_share, 3), 'coarseShare': round(coarse_share, 3),
                              'shortIntervalSec': round(interval, 4), 'coarseIntervalSec': round(coarse_median, 4)},
                 'note': (f'模型拍网在两层之间切换：{short_share:.0%} 的拍间隔约 {interval:.3f} 秒'
                          f'（{bpm} BPM），{coarse_share:.0%} 间隔约 {coarse_median:.3f} 秒（约 {slow_bpm} BPM）。'
                          f'报告值跟随较快层；若较慢层才是真正的拍，应按约 {slow_bpm} BPM 理解，不能当唯一速度。')}
    elif duple and duple['phaseCoverage'][1] >= .30:
        tempo['note'] = '拍间可见较多起音，但复发强度不足以确认规则细分；速度按模型主拍网报告。'

    # Bar tables are a listening default; meter confidence is evidence.
    confidence = 'insufficient'
    reason = '拍号不确定：强拍标记不足，不能把默认分组当作拍号。'
    candidate_specs = []
    names = {3: '3/4', 4: '4/4', 6: '6/8', 2: '2'}
    raw_period = int(meter.get('beatsPerBar') or 4)
    has_named_meter = bool(meter.get('identified') and meter.get('meterName')
                           and meter.get('share', 0) >= PHASE_MIN_SHARE)
    if has_named_meter:
        if subdivided:
            confidence = 'tentative'
            reason = ('拍号不确定：拍内存在重复细分起音，模型的强拍相位可能落在细分层或半速层，'
                      '不能把当前拍号当成唯一答案。')
            if subdivision_style == 'triple':
                candidate_specs = [(6, '6/8（每小节六小拍或两大拍）'), (3, '3/4（按四个大拍分组）'),
                                   (raw_period, names.get(raw_period, str(raw_period)))]
            else:
                candidate_specs = [(raw_period, names.get(raw_period, str(raw_period))),
                                   (6, '6/8（按三小拍一大拍）'), (3, names[3])]
        elif count >= 8 and float(np.mean(steady[1:])) >= .92 and float(np.median(np.diff(grid))) >= .45:
            confidence = 'supported'
            reason = f'强拍相位与均匀拍网一致（{meter.get("share", 0):.0%}），未发现重复的拍内细分；拍号按模型标记读取。'
            candidate_specs = [(raw_period, names.get(raw_period, str(raw_period)))]
        else:
            confidence = 'tentative'
            reason = ('拍号不确定：拍网太密，可能存在漏拍或跳拍，不能把当前强拍分组当成确认拍号。'
                      if float(np.median(np.diff(grid))) < .45 else
                      '拍号不确定：强拍相位存在，但拍网均匀度不足、跳拍较多或拍数太少。')
            candidate_specs = [(raw_period, names.get(raw_period, str(raw_period))),
                               (6, names[6]), (3, names[3])]
    elif meter.get('identified') and meter.get('halfBar'):
        confidence = 'tentative'
        reason = '拍号不确定：模型只给出两拍一小组的半小节分组，强拍标记不足以确认完整拍号。'
        candidate_specs = [(3, names[3]), (4, names[4])]
    else:
        candidate_specs = [(4, names[4]), (3, names[3]), (6, names[6])]

    candidates = []
    for period, label in candidate_specs:
        item = {'beatsPerBar': period, 'name': names.get(period), 'label': label,
                'markGaps': int(meter.get('gapCounts', {}).get(period, 0)), 'note': ''}
        if subdivided and interval <= .45:
            item['atBeatSec'] = interval
            item['forFastLayer'] = '把内部细分当拍时是较慢的等效读法，不是确认的拍号'
        candidates.append(item)

    return {
        'meterConfidence': confidence,
        'evidenceLevel': ('supported' if confidence == 'supported' else
                          'repeated-subdivision' if subdivided else
                          'tempo-layer-switch' if tempo['ambiguous'] else
                          'phase-marks-only' if meter.get('identified') else 'insufficient'),
        'subdivision': subdivisions, 'tempo': tempo,
        'meterCandidates': candidates, 'meterNote': reason,
        'rawMeterName': meter.get('meterName'), 'rawMeterPeriod': int(meter.get('beatsPerBar') or 4),
    }


def bars(beat_times, meter, duration):
    """Bar windows over the beat grid; a pickup before the first strong beat stays a bar.

    The last bar ends one beat after its last beat, not at the end of the file: a
    long fade or silence after the music must not become one enormous bar, and the
    document reports that tail separately instead.
    """
    grid = [float(t) for t in beat_times]
    if len(grid) < 2:
        return []
    period = int(meter.get('beatsPerBar') or 4)
    interval = float(np.median(np.diff(grid)))
    start = int(meter.get('phase') or 0) if meter.get('identified') else 0
    start = min(start, len(grid) - 1)
    out = []
    if start > 0:
        out.append({
            'index': 0, 'pickup': True, 'fromBeat': 0, 'toBeat': start,
            'beatCount': start, 'complete': False,
            'startSec': round(grid[0], 3), 'endSec': round(grid[start], 3),
        })
    index = start
    number = 1
    while index < len(grid):
        end = min(index + period, len(grid))
        start_sec = grid[index]
        if end < len(grid):
            end_sec = grid[end]
        else:
            end_sec = min(max(float(duration), grid[-1]), grid[-1] + interval)
        out.append({
            'index': number, 'pickup': False, 'fromBeat': index, 'toBeat': end,
            'beatCount': end - index, 'complete': end - index == period,
            'startSec': round(start_sec, 3), 'endSec': round(end_sec, 3),
        })
        index = end
        number += 1
    return out
