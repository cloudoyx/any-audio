# -*- coding: utf-8 -*-
"""Bass, key and chord candidates on a supplied beat grid.

This is the frozen lightweight harmony of ears-073-r2 `scripts/harmony_core.py`,
carried over without changing a parameter, a template or a threshold. It reads
one audio signal and a list of beat times; it never reads a score, a song name,
or a per-song setting.

Deliberate limits, so the caller can say them plainly:

* Only the beat grid comes from a model. Harmony never depends on a neural chord
  model: the seven triads and sevenths are scored from a narrow-band pitch
  spectrum, a spectral bass track and a fixed switch cost.
* A seventh is not favoured. `seventh_prior` is 0 and the later neutral round
  (ears-073-r2 simple/neutral) confirmed that keeping that weight at zero is the
  better default, so nothing here adds it back.
* Confidence is a margin between the two best templates, not a calibrated
  probability. A small margin means "re-listen", and the answer keeps those beat
  numbers instead of hiding them.
* Silence is decided by measured level only; a quiet passage gets `N` (no chord)
  rather than a guessed chord.

The research loop computed one FFT column at a time. Here the same STFT is run
in blocks of frames for speed; the window, padding and normalisation are
unchanged, so the numbers are the same.
"""

from __future__ import annotations

import time

import numpy as np
import scipy.ndimage as ndi

SR = 22050
HOP = 1024
PC_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B']
QUALITIES = ('maj', 'min', 'maj7', 'min7', '7', 'm7b5', 'dim')
TEMPLATES = {
    'maj': {0: 1.0, 4: 1.0, 7: .72}, 'min': {0: 1.0, 3: 1.0, 7: .72},
    'maj7': {0: 1.0, 4: 1.0, 7: .72, 11: .95}, 'min7': {0: 1.0, 3: 1.0, 7: .72, 10: .95},
    '7': {0: 1.0, 4: 1.0, 7: .72, 10: .95}, 'm7b5': {0: 1.0, 3: 1.0, 6: .72, 10: .95},
    'dim': {0: 1.0, 3: 1.0, 6: .82},
}
SUFFIX = {'maj': '', 'min': 'm', 'maj7': 'maj7', 'min7': 'm7', '7': '7', 'm7b5': 'm7b5', 'dim': 'dim'}
PARAMS = dict(sr=SR, hop=HOP, nwin=8192, nfft=16384, kaiser_beta=8.6, band_ratio=.0175,
              chroma_floor=.20, bass_low=28, bass_high=55, bass_switch=.62, bass_octave_discount=.20,
              bass_bonus=.26, seventh_prior=0.0, odd_prior=-.035, half_dim_prior=-.08,
              switch_penalty=.46, same_root_switch=.20, seventh_switch=.06, energy_gate_db=-54.0,
              confidence_temperature=.75)

MAJOR_PROFILE = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
MINOR_PROFILE = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])


def extract(samples, params=PARAMS):
    """Narrow-band long STFT pitch energy: 84 pitches x frames at 21.5 frames per second."""
    started = time.perf_counter()
    sr, hop, nwin, nfft, beta = params['sr'], params['hop'], params['nwin'], params['nfft'], params['kaiser_beta']
    x = np.asarray(samples, dtype=np.float32)
    window = np.kaiser(nwin, beta).astype(np.float64)
    frames = int(np.ceil(len(x) / hop))
    padded = np.pad(x, (nwin // 2, (frames - 1) * hop + nwin // 2 + 1))
    power = np.empty((nfft // 2 + 1, frames), np.float32)
    block = 256
    for start in range(0, frames, block):
        stop = min(start + block, frames)
        chunk = np.zeros((stop - start, nfft), np.float64)
        for offset, index in enumerate(range(start, stop)):
            chunk[offset, :nwin] = padded[index * hop:index * hop + nwin] * window
        power[:, start:stop] = (np.abs(np.fft.rfft(chunk, axis=1)) ** 2).astype(np.float32).T
    frequencies = np.fft.rfftfreq(nfft, 1.0 / sr)
    notes = np.arange(24, 108)
    pitch_power = np.empty((len(notes), frames), np.float32)
    for index, midi in enumerate(notes):
        f0 = 440.0 * 2 ** ((midi - 69) / 12)
        bandwidth = max(2.0, f0 * params['band_ratio'])
        bins = np.flatnonzero((frequencies >= f0 - bandwidth) & (frequencies <= f0 + bandwidth))
        pitch_power[index] = power[bins].sum(axis=0)
    median = float(np.median(pitch_power[pitch_power > 0])) if np.any(pitch_power > 0) else 1e-12
    weights = np.log1p(pitch_power / (median * 24 + 1e-20)).astype(np.float32)
    # Three-frame maximum bridges a vibrato dip without inventing pitches.
    weights = ndi.maximum_filter1d(weights, size=3, axis=1, mode='nearest')
    # Short-time level at the same frame centres, for the no-chord gate only.
    cumulative = np.concatenate([[0], np.cumsum(x.astype(np.float64) ** 2)])
    centers = np.arange(frames) * hop
    lower = np.clip(centers - 1024, 0, len(x))
    upper = np.clip(centers + 1025, 0, len(x))
    means = (cumulative[upper] - cumulative[lower]) / np.maximum(upper - lower, 1)
    level_db = 10 * np.log10(np.maximum(means, 1e-12)).astype(np.float32)
    return {
        'W': weights, 'rms_db': level_db, 'times': centers / sr,
        'meta': {'sr': sr, 'seconds': len(x) / sr, 'samples': len(x), 'frames': frames,
                 'frameRate': sr / hop, 'extractSec': round(time.perf_counter() - started, 3)},
    }


def chroma_soft(weights, floor=.20, lo=36, hi=108):
    """Broadband log-power sums by pitch class, after attenuating low-level noise."""
    masked = np.maximum(weights[lo - 24:hi - 24] - floor, 0)
    chroma = np.zeros((12, weights.shape[1]), np.float32)
    for index, midi in enumerate(range(lo, hi)):
        chroma[midi % 12] += masked[index]
    return chroma


def bass_track(weights, params=PARAMS):
    """Low-register pitch path with octave and switch costs; never chosen by treble content."""
    low, high = params['bass_low'], params['bass_high']
    observation = weights[low - 24:high - 24].copy()
    pitches = np.arange(low, high)
    register = -.045 * np.maximum(pitches - 44, 0) - .012 * np.maximum(34 - pitches, 0)
    observation += register[:, None].astype(np.float32)
    states, frames = observation.shape
    score = np.empty((states, frames), np.float32)
    back = np.empty((states, frames), np.int16)
    score[:, 0] = observation[:, 0]
    back[:, 0] = 0
    distance = np.abs(pitches[:, None] - pitches[None, :])
    for index in range(1, frames):
        cost = params['bass_switch'] - params['bass_octave_discount'] * (distance % 12 == 0) * (distance > 0)
        np.fill_diagonal(cost, 0.0)
        candidate = score[:, index - 1][None, :] - cost
        best = np.argmax(candidate, axis=1)
        back[:, index] = best
        score[:, index] = observation[:, index] + candidate[np.arange(states), best]
    path = np.empty(frames, int)
    state = int(np.argmax(score[:, -1]))
    for index in range(frames - 1, -1, -1):
        path[index] = state
        if index:
            state = int(back[state, index])
    ordered = np.sort(observation, axis=0)
    chosen = observation[path, np.arange(frames)]
    runner_up = np.where(np.argmax(observation, axis=0) == path, ordered[-2], ordered[-1])
    margin = np.maximum(chosen - runner_up, 0)
    confidence = np.clip(.50 + .22 * margin, .50, .95).astype(np.float32)
    return pitches[path].astype(np.int16), confidence, observation


def key_scores(chroma):
    """Krumhansl-style correlation with 24 profiles and a softmax over all keys."""
    vector = chroma.astype(np.float64)
    vector = vector - vector.mean()
    norm = np.linalg.norm(vector)
    scored = []
    for root in range(12):
        for mode, profile in [('maj', MAJOR_PROFILE), ('min', MINOR_PROFILE)]:
            target = np.roll(profile, root)
            target = target - target.mean()
            correlation = (float(np.dot(vector, target) / (norm * np.linalg.norm(target) + 1e-12))
                           if norm > 1e-10 else 0.0)
            scored.append((correlation, root, mode))
    values = np.array([row[0] for row in scored])
    softmax = np.exp(14 * (values - values.max()))
    softmax /= softmax.sum()
    ranking = sorted([(float(softmax[index]), row[1], row[2], row[0]) for index, row in enumerate(scored)],
                     reverse=True)
    return ranking


def chord_emissions(matrix, bass_grid, bass_conf, params=PARAMS):
    """Per-grid cosine fit to seven common chord templates plus a weak spectral-bass root prior."""
    rows = matrix.shape[0]
    count = 12 * len(QUALITIES)
    out = np.empty((rows, count), np.float32)
    templates = {}
    for quality in QUALITIES:
        template = np.zeros(12, np.float32)
        for interval, weight in TEMPLATES[quality].items():
            template[interval] = weight
        templates[quality] = template / np.linalg.norm(template)
    for row in range(rows):
        vector = matrix[row].astype(np.float64)
        norm = np.linalg.norm(vector)
        if norm < 1e-7:
            out[row] = 0
            continue
        vector = vector / norm
        for quality in QUALITIES:
            cosine = np.array([float(np.dot(vector, np.roll(templates[quality], root))) for root in range(12)])
            prior = (params['odd_prior'] if quality == '7'
                     else (params['half_dim_prior'] if quality in ('dim', 'm7b5') else params['seventh_prior']))
            out[row, np.arange(12) * len(QUALITIES) + QUALITIES.index(quality)] = cosine + prior
        out[row] += params['bass_bonus'] * bass_conf[row] * (
            np.arange(count) // len(QUALITIES) == int(bass_grid[row]) % 12)
    return out


def transition_matrix(params=PARAMS):
    count = 12 * len(QUALITIES)
    quality_count = len(QUALITIES)
    matrix = np.zeros((count, count), np.float32)
    for previous in range(count):
        for current in range(count):
            if previous == current:
                continue
            cost = params['switch_penalty']
            if previous // quality_count == current // quality_count:
                cost += params['same_root_switch']
            if (previous // quality_count == current // quality_count
                    and ((previous % quality_count >= 2) != (current % quality_count >= 2))):
                cost += params['seventh_switch']
            matrix[previous, current] = -cost
    return matrix


def viterbi(emissions, transitions, quiet=None, params=PARAMS):
    """Chord path with an explicit no-chord state that only a measured silence may enter."""
    frames, count = emissions.shape
    silent = np.zeros(frames, dtype=bool) if quiet is None else np.asarray(quiet, dtype=bool)
    scored = np.full((frames, count + 1), -1e4, np.float32)
    scored[:, :count] = emissions
    scored[silent, :count] = -1e4
    scored[silent, count] = 0.0
    scored[~silent, count] = -1e4
    total = count + 1
    matrix = np.zeros((total, total), np.float32)
    matrix[:count, :count] = transitions
    matrix[:count, count] = -params['switch_penalty']
    matrix[count, :count] = -params['switch_penalty']
    score = np.empty((frames, total), np.float32)
    back = np.empty((frames, total), np.int16)
    score[0] = scored[0]
    back[0] = 0
    for index in range(1, frames):
        candidate = score[index - 1][:, None] + matrix
        best = np.argmax(candidate, axis=0)
        back[index] = best
        score[index] = scored[index] + candidate[best, np.arange(total)]
    path = np.empty(frames, np.int16)
    path[-1] = int(np.argmax(score[-1]))
    for index in range(frames - 2, -1, -1):
        path[index] = back[index + 1, path[index + 1]]
    posterior = np.exp((score - score.max(axis=1, keepdims=True)) / max(params['confidence_temperature'], 1e-3))
    posterior /= posterior.sum(axis=1, keepdims=True)
    margin = np.full(frames, np.nan, np.float32)
    for index in range(frames):
        if silent[index]:
            continue
        ordered = np.sort(emissions[index])[::-1]
        margin[index] = ordered[0] - ordered[1]
    return path, posterior[np.arange(frames), path], margin


def _symbol(state):
    if state >= 12 * len(QUALITIES):
        return 'N', None, 'silence'
    root_index, quality_index = divmod(state, len(QUALITIES))
    quality = QUALITIES[quality_index]
    return PC_NAMES[root_index] + SUFFIX[quality], PC_NAMES[root_index], quality


def _third(quality):
    """The third that a label carries: the part the stabilising rule must not touch."""
    return 3 if quality in ('min', 'min7', 'm7b5', 'dim') else 4


def stabilize_extensions(labels):
    """One extension per same root+third segment, only when the evidence is there.

    The frozen rule of ears-073-r2 `simple` (E): inside a run of one root and one
    third, a name is kept only when the run splits into at least three pieces, one
    name comes back after leaving, and that name holds at least half the beats.
    Only the extension moves; the root and the third never do.
    """
    count = 12 * len(QUALITIES)
    out = list(labels)
    index = 0
    while index < len(out):
        state = out[index]
        if state == count:
            index += 1
            continue
        _, root, quality = _symbol(state)
        third = _third(quality)
        end = index
        while end + 1 < len(out) and out[end + 1] != count:
            _, next_root, next_quality = _symbol(out[end + 1])
            if next_root != root or _third(next_quality) != third:
                break
            end += 1
        segment = out[index:end + 1]
        if len(segment) >= 3:
            pieces = []
            for value in segment:
                if pieces and pieces[-1][0] == value:
                    pieces[-1][1] += 1
                else:
                    pieces.append([value, 1])
            tally = {}
            for value in segment:
                tally[value] = tally.get(value, 0) + 1
            top = max(tally, key=lambda value: (tally[value], value))
            returns = len(pieces) - len({value for value, _ in pieces})
            if len(pieces) >= 3 and returns >= 1 and tally[top] >= 0.5 * len(segment):
                for position in range(index, end + 1):
                    out[position] = top
        index = end + 1
    return out


def _top_candidates(emission_row, limit=3):
    ordered = np.argsort(emission_row)[::-1][:limit]
    rows = []
    for state in ordered:
        symbol, root, quality = _symbol(int(state))
        rows.append({'sym': symbol, 'root': root, 'quality': quality,
                     'score': round(float(emission_row[state]), 4)})
    return rows


def _bass_candidates(observation_column, pitches, limit=2):
    ordered = np.argsort(observation_column)[::-1][:limit]
    rows = []
    for state in ordered:
        midi = int(pitches[state])
        rows.append({'name': PC_NAMES[midi % 12] + str(midi // 12 - 1), 'midi': midi,
                     'score': round(float(observation_column[state]), 3)})
    return rows


def analyze_windows(samples, duration=None, step=2.0, params=PARAMS):
    """Harmony only on fixed windows. Boundaries are file time, never beats.

    Each fixed window is scored independently with the same spectral features,
    chord templates and bass track as the beat path. No beat interpolation,
    meter, downbeat, or cross-window chord merging is produced here.
    """
    if not step or step <= 0:
        raise ValueError('window length must be positive')
    started = time.perf_counter()
    features = extract(samples, params)
    weights = features['W']
    frames = weights.shape[1]
    times = np.arange(frames, dtype=np.float64) * params['hop'] / params['sr']
    seconds = float(features['meta']['seconds'])
    span = float(duration) if duration is not None and duration > 0 else seconds
    span = min(span, seconds)
    count = max(0, int(np.ceil(span / step)))
    if count == 0 or frames == 0:
        return None
    chroma = chroma_soft(weights, params['chroma_floor'])
    bass_path, bass_conf, bass_obs = bass_track(weights, params)
    pitches = np.arange(params['bass_low'], params['bass_high'])
    matrix, bass_grid, bass_window_conf, gates = [], [], [], []
    bass_rows = []
    for index in range(count):
        start, stop = index * step, min((index + 1) * step, span)
        selected = np.flatnonzero((times >= start) & (times < stop))
        if len(selected) == 0:
            selected = np.array([int(np.clip(round(start * params['sr'] / params['hop']), 0, frames - 1))])
        block = chroma[:, selected]
        chroma_window = block.mean(axis=1) if np.any(block > 0) else np.zeros(12, np.float32)
        matrix.append(chroma_window)
        values = bass_path[selected]
        majority = int(np.argmax(values))
        bass_midi = int(values[majority])
        bass_grid.append(bass_midi)
        confidence_window = float(np.mean(bass_conf[selected]))
        bass_window_conf.append(confidence_window)
        gates.append(float(np.percentile(features['rms_db'][selected], 75)))
        bass_rows.append({
            't': round(start, 3), 'name': None if confidence_window < 0.35 else
            PC_NAMES[bass_midi % 12] + str(bass_midi // 12 - 1),
            'confidence': round(confidence_window, 3),
            'lowCertainty': bool(confidence_window < .62), 'window': index,
            'bassCandidates': _bass_candidates(bass_obs[:, selected].mean(axis=1), pitches),
        })
    matrix = np.asarray(matrix, np.float32)
    bass_grid = np.asarray(bass_grid, np.int16)
    bass_confidence = np.asarray(bass_window_conf, np.float32)
    emissions = chord_emissions(matrix, bass_grid, bass_confidence, params)
    gate = np.asarray(gates, np.float32)
    quiet = gate < params['energy_gate_db']
    global_chroma = chroma[:, features['rms_db'] >= params['energy_gate_db']].sum(axis=1)
    ranking = key_scores(global_chroma)
    top = ranking[0]
    key_name = PC_NAMES[top[1]] + (' major' if top[2] == 'maj' else ' minor')
    low, silent, beats_out, chords = [], [], [], []
    for index in range(count):
        is_quiet = bool(quiet[index])
        state = int(np.argmax(emissions[index]))
        symbol, root, quality = ('N', None, 'silence') if is_quiet else _symbol(state)
        ordered = np.sort(emissions[index])[::-1]
        margin = float(ordered[0] - ordered[1]) if not is_quiet else 0.0
        rows = [] if is_quiet else _top_candidates(emissions[index])
        candidates = [{'sym': row['sym'], 'score': row['score']} for row in rows]
        if is_quiet:
            silent.append(index)
            bass_rows[index]['name'] = None
        elif margin < .11:
            low.append(index)
        beats_out.append({'window': index, 't': round(index * step, 3), 'sym': symbol, 'root': root,
                          'quality': quality, 'confidence': round(float(max(0, emissions[index].max())), 3),
                          'margin': round(margin, 3), 'gateDb': round(float(gate[index]), 1),
                          'bass': None if is_quiet else bass_rows[index]['name'],
                          'candidates': candidates, 'beat': None, 'bar': None, 'beatInBar': None,
                          'source': 'fixed-window'})
        chords.append({'t': round(index * step, 3), 'sym': symbol, 'root': root, 'quality': quality,
                       'confidence': round(float(max(0, emissions[index].max())), 3), 'margin': round(margin, 3),
                       'gateDb': beats_out[-1]['gateDb'], 'untilWindow': index + 1,
                       'candidates': candidates, 'window': index, 'beat': None})
    result = {
        'key': {'name': key_name, 'confidence': round(float(top[0]), 3),
                'top3': [{'key': PC_NAMES[row[1]] + (' major' if row[2] == 'maj' else ' minor'),
                          'prob': round(row[0], 3), 'corr': round(row[3], 3)} for row in ranking[:3]]},
        'localKeys': [],
        'beats': beats_out, 'chords': chords, 'bass': bass_rows,
        'lowConfidence': {'thresholdMargin': .11, 'chordWindows': low, 'silenceWindows': silent},
        'params': {key: params[key] for key in params}, 'windowSec': step,
        'timings': {'total': features['meta']['extractSec'], **features['meta']},
    }
    result['timings'] = {'total': round(time.perf_counter() - started, 3),
                         'extract': features['meta']['extractSec']}
    return result


def analyze(samples, beats, duration, params=PARAMS):
    """Key, per-beat chords and bass for one signal and one beat grid."""
    started = time.perf_counter()
    timings = {}
    features = extract(samples, params)
    timings['extract'] = features['meta']['extractSec']
    weights = features['W']
    frames = weights.shape[1]
    grid = np.arange(frames, dtype=np.float64) * params['hop'] / params['sr']
    signal_seconds = float(features['meta']['seconds'])
    usable = np.asarray(beats, dtype=np.float64)
    usable = usable[(usable >= 0) & (usable < signal_seconds - 1e-4)]
    usable = np.unique(np.round(usable, 4))
    if len(usable) < 2:
        raise ValueError('need at least two usable beats')

    t0 = time.perf_counter()
    chroma = chroma_soft(weights, params['chroma_floor'])
    timings['chroma'] = time.perf_counter() - t0
    t0 = time.perf_counter()
    bass_path, bass_conf, bass_observation = bass_track(weights, params)
    timings['bass'] = time.perf_counter() - t0

    end_seconds = float(duration) if duration is not None and duration > usable[-1] else signal_seconds
    step = float(np.median(np.diff(usable)))
    edges = np.append(usable[1:], min(end_seconds, usable[-1] + step))
    # An interval's interior 15%..85% is used, so a crossfade between two chords
    # never decides either one; the last bin is capped at one typical beat.
    matrices = []
    for index in range(len(usable)):
        start = usable[index]
        stop = edges[index]
        if index == len(usable) - 1 and stop - start > 1.6 * step:
            stop = start + step
        inner_start = start + .15 * (stop - start)
        inner_stop = stop - .15 * (stop - start)
        selected = np.flatnonzero((grid >= inner_start) & (grid <= inner_stop))
        if len(selected) == 0:
            selected = np.array([int(np.clip(round(((start + stop) / 2) * params['sr'] / params['hop']), 0, frames - 1))])
        block = chroma[:, selected]
        if not np.any(block > 0):
            matrices.append(np.zeros(12, np.float32))
        else:
            matrices.append(block.sum(axis=1) / len(selected))
    matrix = np.array(matrices)

    # Quantised bass: the dominant path value inside each beat bin.
    bass_beats = np.zeros(len(usable), np.int16)
    bass_confidence = np.zeros(len(usable), np.float32)
    bass_columns = np.zeros((len(usable), bass_observation.shape[0]), np.float32)
    for index in range(len(usable)):
        start = usable[index]
        stop = edges[index] if index < len(usable) - 1 else min(end_seconds, edges[index] + .5 * step)
        selected = np.flatnonzero((grid >= start) & (grid < max(stop, start + 1e-3)))
        if len(selected) == 0:
            selected = np.array([min(frames - 1, int(round(start * params['sr'] / params['hop'])))])
        values = bass_path[selected]
        majority = int(np.argmax(values))
        bass_beats[index] = values[majority]
        bass_confidence[index] = float(np.mean(bass_conf[selected]))
        bass_columns[index] = bass_observation[:, selected].mean(axis=1)
    bass_pitches = np.arange(params['bass_low'], params['bass_high'])

    t0 = time.perf_counter()
    emissions = chord_emissions(matrix, bass_beats, bass_confidence, params)
    timings['chordEmissions'] = time.perf_counter() - t0

    gate = []
    for index in range(len(usable)):
        start = usable[index]
        stop = edges[index]
        selected = np.flatnonzero((grid >= start) & (grid < stop))
        gate.append(-120.0 if len(selected) == 0 else float(np.percentile(features['rms_db'][selected], 75)))
    gate = np.array(gate)
    quiet = gate < params['energy_gate_db']

    t0 = time.perf_counter()
    path, posterior, margin = viterbi(emissions, transition_matrix(params), quiet=quiet, params=params)
    timings['viterbi'] = time.perf_counter() - t0

    global_chroma = chroma[:, features['rms_db'] >= params['energy_gate_db']].sum(axis=1)
    ranking = key_scores(global_chroma)
    top = ranking[0]
    key_name = PC_NAMES[top[1]] + (' major' if top[2] == 'maj' else ' minor')
    local_keys = []
    # A local key needs enough context to mean anything: sixteen beats is about
    # four bars, and the window is reported with the answer so a local reading is
    # never mistaken for the whole-song key.
    window = 16 if len(usable) >= 32 else max(4, len(usable) // 2)
    for start in range(0, len(usable), window):
        stop = min(len(usable), start + window)
        vector = np.array(matrix[start:stop]).sum(axis=0)
        if vector.sum() <= 1e-7:
            continue
        local_ranking = key_scores(vector)
        local = local_ranking[0]
        runner = local_ranking[1] if len(local_ranking) > 1 else local
        local_keys.append({'beat': start, 'toBeat': stop, 't': round(float(usable[start]), 3),
                           'windowBeats': stop - start,
                           'key': PC_NAMES[local[1]] + (' major' if local[2] == 'maj' else ' minor'),
                           'confidence': round(local[0], 3),
                           'margin': round(float(local[0] - runner[0]), 3)})

    beats_out = []
    labels = stabilize_extensions([int(state) for state in path])
    for index in range(len(usable)):
        symbol, root, quality = _symbol(labels[index])
        silent = symbol == 'N'
        # Silence has no chord and no bass: reporting a pitch there would be a
        # guess dressed as a measurement, and the level gate already proved it.
        beats_out.append({
            'beat': index, 't': round(float(usable[index]), 3), 'sym': symbol,
            'root': root, 'quality': quality,
            'confidence': round(float(posterior[index]), 3),
            'margin': round(float(margin[index]), 3) if np.isfinite(margin[index]) else 0.0,
            'gateDb': round(float(gate[index]), 1),
            'bass': None if silent else PC_NAMES[int(bass_beats[index]) % 12] + str(int(bass_beats[index]) // 12 - 1),
            'bassConfidence': 0.0 if silent else round(float(bass_confidence[index]), 3),
            'candidates': [] if silent else _top_candidates(emissions[index]),
            'bassCandidates': [] if silent else _bass_candidates(bass_columns[index], bass_pitches),
        })

    grouped = []
    for row in beats_out:
        if not grouped or grouped[-1]['sym'] != row['sym']:
            grouped.append({'t': row['t'], 'beat': row['beat'], 'sym': row['sym'],
                            'root': row['root'], 'quality': row['quality'],
                            'confidence': row['confidence'], 'margin': row['margin'],
                            'gateDb': row['gateDb'], 'untilBeat': row['beat'] + 1})
        else:
            grouped[-1]['untilBeat'] = row['beat'] + 1
            if row['sym'] != 'N':
                grouped[-1]['confidence'] = max(grouped[-1]['confidence'], row['confidence'])
                grouped[-1]['margin'] = max(grouped[-1]['margin'], row['margin'])

    bass_events = []
    for row in beats_out:
        if row['bass'] is None:
            continue
        if not bass_events or bass_events[-1]['name'] != row['bass']:
            bass_events.append({'t': row['t'], 'beat': row['beat'], 'name': row['bass'],
                                'confidence': row['bassConfidence'],
                                'lowCertainty': bool(row['bassConfidence'] < .62)})
        bass_events[-1]['untilBeat'] = row['beat'] + 1

    low = [row['beat'] for row in beats_out if row['sym'] != 'N' and row['margin'] < .11]
    silent = [row['beat'] for row in beats_out if row['sym'] == 'N']
    timings['total'] = round(time.perf_counter() - started, 3)
    return {
        'schema': 'anyaudio-harmony-v1',
        'params': {key: params[key] for key in params},
        'key': {'name': key_name, 'confidence': round(float(top[0]), 3),
                'top3': [{'key': PC_NAMES[row[1]] + (' major' if row[2] == 'maj' else ' minor'),
                          'prob': round(row[0], 3), 'corr': round(row[3], 3)} for row in ranking[:3]]},
        'localKeys': local_keys,
        'beats': beats_out,
        'chords': grouped,
        'bass': bass_events,
        'lowConfidence': {'thresholdMargin': .11, 'chordBeats': low, 'silenceBeats': silent},
        'timings': timings,
        # Kept for the caller's bar aggregation, never written to the document.
        '_internal': {'matrix': matrix, 'bassBeats': bass_beats,
                      'bassConfidence': bass_confidence, 'bassPitches': bass_pitches},
    }
