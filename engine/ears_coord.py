# -*- coding: utf-8 -*-
"""Coordination: does a voice fit the other parts, in time and in harmony?

Timing compares onset envelopes. A lag only counts when its peak clearly beats
other plausible shifts; periodic or syncopated figures can offer several equally
good explanations and are then recorded as uncertain instead of misaligned.

Harmony keeps the sustained single-line check and adds a fundamental-gated
polyphonic reading. Repeated short clashes between chord tones are reported with
every occurrence; one-off passing tones and tones shared by both parts are not.
"""

from __future__ import annotations

import os
import time

import numpy as np

import ears_beats
import ears_harmony

SCHEMA = 'anyaudio-coord-v1'
NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B']
HARSH = {1, 11, 6}
LAG_WINDOW = 4.0
LAG_HOP = 1.0
LAG_MAX = 0.25
LAG_FLAG = 0.09
CORR_MIN = 0.35
PEAK_RADIUS = 0.04
PEAK_SEPARATION = 0.07
MARGIN_TRUST = 0.07
ZERO_GAIN = 0.08
SUSTAIN_SEC = 0.30
RESOLVE_SEC = 0.5
TONES_REL = 0.55
ONSET_LATENCY = 1024 / 2.0 / 22050.0

POLY_RATE = 22050
POLY_WIN = 4096
POLY_NFFT = 16384
POLY_HOP = 512
POLY_BLOCK = 64
POLY_PITCHES = np.arange(36, 97)
POLY_WEIGHTS = np.array([1.0, 0.8, 0.65, 0.5, 0.4, 0.3, 0.22, 0.16, 0.12, 0.09], np.float64)
POLY_REL = 0.13
POLY_FLOOR = 0.006
POLY_FUND_GATE = 0.16
# One Hanning main lobe spans two unpadded bins each side; the FFT is zero-padded
# fourfold. A low bass fundamental's lobe otherwise covers the next semitone and
# its residue is misread as a separate clashing note after subtraction.
POLY_LEAK = int(np.ceil(2.0 * POLY_NFFT / POLY_WIN)) + 1
POLY_TONE_FLOOR = 0.045
POLY_TONE_REL = 0.22
CLASH_GAP = 0.085
REPEAT_GAP = 0.72
SERIES_SPAN = 2.6
SHORT_MAX = 0.32
MIN_OCCUR = 2
SHORT_SUPPORT = 0.065
SHARED_CONCURRENT = 0.30
ATTACK_MIN = 0.035
ATTACK_REFRACTORY = 0.18
ATTACK_RISE = 0.045
SUSTAIN_CAP = 1.6
RELATION_FLOOR = 0.018
RELATION_REL = 0.10
SHARP_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
HARMONIC_LIMIT = 7
HARMONIC_TOLERANCE = 0.035
LEAD_LEVEL_REL = 0.30
HARMONIC_FUNDAMENTAL = 0.08
BACKING_FUNDAMENTAL_FLOOR = 0.020
LEAD_LEVEL_SEC = 0.12
HARMONIC_PRESENCE = 0.036
HARMONIC_SUPPORT = 0.60
PITCHED_MIN_NOISE = 0.30
POLY_TYPE_FLOOR = 0.045
PITCHED_MIN_SHARE = 0.20
PITCHED_MIN_FLATNESS = 0.028
PITCHED_MIN_NOISY = 0.30


def _decode(path, ffmpeg):
    return ears_beats.decode_mono(path, ffmpeg=ffmpeg)


def _envelope(samples):
    flux, fps = ears_beats.onset_strength(samples)
    return np.asarray(flux, np.float64), float(fps)


def _lag_curve(lead, other, fps, window=LAG_WINDOW, hop=LAG_HOP, max_lag=LAG_MAX):
    """Local lag between two envelopes; positive means the lead arrived late."""
    width = int(round(window * fps))
    step = max(1, int(round(hop * fps)))
    span = int(round(max_lag * fps))
    radius = max(1, int(round(PEAK_RADIUS * fps)))
    rows = []
    start = 0
    while start + width <= len(lead):
        a = lead[start:start + width]
        values = []
        for lag in range(-span, span + 1):
            low = start + lag
            if low < 0 or low + width > len(other):
                continue
            b = other[low:low + width]
            if a.std() < 1e-6 or b.std() < 1e-6:
                continue
            values.append((lag, float(np.corrcoef(a, b)[0, 1])))
        if values and len(values) == 2 * span + 1:
            # Only lags fully inside the allowed range form real peaks. Values at
            # the search boundary are cut-off shoulders of a bigger shift, not a
            # measurement of that shift.
            curve = np.full(2 * span + 1, np.nan)
            for lag, value in values:
                curve[lag + span] = value
            inner = curve[1:-1]
            baseline = float(np.nanmedian(inner))
            peaks = []
            for i in range(2, len(curve) - 2):
                value = curve[i]
                if not np.isfinite(value) or value < CORR_MIN:
                    continue
                left = np.nanmax(curve[max(1, i - radius):i])
                right = np.nanmax(curve[i + 1:min(len(curve) - 1, i + radius + 1)])
                if value >= left and value > right:
                    peaks.append(i)
            if peaks:
                peaks.sort(key=lambda i: -curve[i])
                best = peaks[0]
                chosen = best
                for i in peaks:
                    if curve[best] - curve[i] <= 0.015 and abs(i - span) < abs(chosen - span):
                        chosen = i
                rivals = [i for i in peaks if abs(i - chosen) / fps > PEAK_SEPARATION]
                runner = max((curve[i] for i in rivals), default=baseline)
                margin = float(curve[best] - runner)
                zero = float(curve[span]) if np.isfinite(curve[span]) else 0.0
                lag_sec = -(chosen - span) / fps
                reason = None
                if float(curve[best]) < CORR_MIN + 0.05:
                    reason = 'weak-envelope'
                elif len(rivals) >= 1 and margin < MARGIN_TRUST:
                    reason = 'periodic'
                elif abs(lag_sec) > 0.015 and float(curve[best]) < zero + ZERO_GAIN:
                    reason = 'zero-lag-tie'
                high = reason is None
                row = {
                    'fromSec': round(start / fps, 2),
                    'toSec': round((start + width) / fps, 2),
                    'lagSec': round(lag_sec, 3),
                    'correlation': round(float(curve[best]), 3),
                    'zeroLagCorrelation': round(zero, 3),
                    'baselineCorrelation': round(baseline, 3),
                    'margin': round(margin, 3),
                    'confidence': 'high' if high else 'low',
                    'reason': reason,
                    'alternatives': [
                        {'lagSec': round(-(i - span) / fps, 3), 'correlation': round(float(curve[i]), 3)}
                        for i in peaks[:4]
                    ],
                }
                rows.append(row)
        start += step
    return rows


def _summary_lag(rows):
    flagged = [row for row in rows if row['confidence'] == 'high' and abs(row['lagSec']) >= LAG_FLAG]
    reliable = [row for row in rows if row['confidence'] == 'high']
    uncertain = [row for row in rows if row['confidence'] != 'high']
    if not reliable:
        return None, None, [], uncertain
    values = [row['lagSec'] for row in reliable]
    median = float(np.median(values))
    centres = np.array([(row['fromSec'] + row['toSec']) / 2.0 for row in reliable])
    slope = float(np.polyfit(centres, values, 1)[0]) if len(reliable) >= 3 else 0.0
    defl = [row for row in flagged if abs(row['lagSec'] - median) > LAG_FLAG or abs(row['lagSec']) >= LAG_FLAG]
    return round(median, 3), round(slope, 4), defl, uncertain


def _pitch_matrix(samples):
    detail = ears_harmony.extract(np.asarray(samples, np.float32))
    return detail['W'], detail['times']


def _frame_pitch(matrix, column):
    """Strongest pitch in one frame, or None when the frame is not voiced enough."""
    values = matrix[:, column]
    peak = float(values.max())
    if peak < 1.0:
        return None
    index = int(np.argmax(values))
    if peak - float(np.median(values)) < 1.5:
        return None
    return 24 + index, peak


def _frame_tones(matrix, column):
    """Backing tones in one frame: pitch classes above the floor, strongest first."""
    block = matrix[:, column]
    total = np.zeros(12, np.float64)
    for index, midi in enumerate(range(24, 108)):
        total[midi % 12] += float(block[index])
    total = np.maximum(0.0, total - float(np.median(total)))
    peak = float(total.max())
    if peak <= 0:
        return [], None, False
    tones = [index for index in range(12) if total[index] >= TONES_REL * peak]
    tones = sorted(tones, key=lambda index: -total[index])[:3]
    second = float(total[tones[1]]) if len(tones) > 1 else 0.0
    single = peak >= 2.0 * max(second, 1e-9)
    bass = None
    low = block[0:36]
    if len(low) and float(low.max()) > 0:
        index = int(np.argmax(low))
        if float(low[index]) >= 0.6 * float(low.max()):
            bass = (24 + index) % 12
    return tones, bass, single


def _poly_tables():
    f0 = 440.0 * 2.0 ** ((POLY_PITCHES - 69) / 12.0)
    df = POLY_RATE / float(POLY_NFFT)
    centers, widths = [], []
    for harmonic in range(1, len(POLY_WEIGHTS) + 1):
        frequency = f0 * harmonic
        centers.append(np.rint(frequency / df).astype(int))
        tolerance = np.maximum(1.0, frequency * 0.010 / df)
        widths.append(np.ceil(tolerance).astype(int))
    return centers, widths


POLY_CENTERS, POLY_WIDTHS = _poly_tables()


def _poly_block(mags):
    """Fundamental-gated harmonic subtraction for a block of spectra (frames x bins)."""
    count = mags.shape[0]
    residual = mags.copy()
    last_bin = residual.shape[1] - 1
    found = [[] for _ in range(count)]
    strongest = np.zeros(count, np.float64)
    alive = np.ones(count, bool)
    for _round in range(10):
        scores = np.zeros((count, len(POLY_PITCHES)), np.float64)
        fundamental = None
        for harmonic, weight in enumerate(POLY_WEIGHTS):
            if harmonic == 0:
                fundamental = np.zeros_like(scores)
            for index in range(len(POLY_PITCHES)):
                low = max(0, int(POLY_CENTERS[harmonic][index] - POLY_WIDTHS[harmonic][index]))
                high = min(last_bin, int(POLY_CENTERS[harmonic][index] + POLY_WIDTHS[harmonic][index]))
                if low > last_bin:
                    column = np.zeros(count, np.float64)
                else:
                    column = residual[:, low:high + 1].max(axis=1)
                scores[:, index] += weight * column
                if harmonic == 0:
                    fundamental[:, index] = column
        top_fund = fundamental.max(axis=1)
        eligible = fundamental >= np.maximum(POLY_FLOOR * POLY_FUND_GATE, POLY_FUND_GATE * top_fund[:, None])
        scores = np.where(eligible, scores, 0.0)
        best = scores.argmax(axis=1)
        peak = scores[np.arange(count), best]
        if _round == 0:
            strongest = peak.copy()
        keep = alive & (peak >= np.maximum(POLY_FLOOR, POLY_REL * strongest)) & (peak > 0)
        if not keep.any():
            break
        for frame in np.flatnonzero(keep):
            index = int(best[frame])
            found[frame].append((float(peak[frame]), int(POLY_PITCHES[index])))
            for harmonic in range(len(POLY_WEIGHTS)):
                center = int(POLY_CENTERS[harmonic][index])
                width = max(int(POLY_WIDTHS[harmonic][index]), POLY_LEAK)
                if center - width >= 0 and center + width <= last_bin:
                    residual[frame, center - width:center + width + 1] = 0.0
        alive &= keep
    return found


def _poly_activity(samples):
    """Times and per-frame (strength, midi) fundamentals for a polyphonic part."""
    signal = np.asarray(samples, np.float64)
    rms = float(np.sqrt(np.mean(signal ** 2))) if len(signal) else 0.0
    if rms < 1e-7:
        return np.zeros(0, np.float64), []
    signal = signal * (0.1 / rms)
    window = np.hanning(POLY_WIN)
    gain = 2.0 / float(window.sum())
    frames_count = max(0, int(np.ceil(len(signal) / POLY_HOP)))
    if frames_count == 0:
        return np.zeros(0, np.float64), []
    padded = np.pad(signal, (POLY_WIN // 2, POLY_WIN // 2 + 1))
    times = np.arange(frames_count) * POLY_HOP / float(POLY_RATE)
    frames = []
    for start in range(0, frames_count, POLY_BLOCK):
        stop = min(frames_count, start + POLY_BLOCK)
        count = stop - start
        offsets = np.arange(count)[:, None] * POLY_HOP + np.arange(POLY_WIN)[None, :]
        chunks = padded[offsets + start * POLY_HOP] * window[None, :]
        mags = np.abs(np.fft.rfft(chunks, POLY_NFFT, axis=1)) * gain
        frames.extend(_poly_block(mags))
    return times, frames


def _poly_presence(frames):
    """12 pitch classes x frames of registered fundamentals, and the octave heard.

    Strength is absolute (the signal is RMS-normalised before analysis), and a
    note must still be a substantial part of what is sounding. This keeps the
    residue of a loud plucked string's harmonics from becoming new chord tones.
    Passing colour below the floor is never promoted to a chord tone.
    """
    length = len(frames)
    active = np.zeros((12, length), np.float64)
    octave = np.full((12, length), -1, np.int16)
    for column, notes in enumerate(frames):
        if not notes:
            continue
        peak = max(strength for strength, _midi in notes)
        if peak < POLY_TONE_FLOOR:
            continue
        floor = max(POLY_TONE_FLOOR, POLY_TONE_REL * peak, SHORT_SUPPORT)
        for strength, midi in notes:
            if strength >= floor and strength > active[midi % 12, column]:
                active[midi % 12, column] = strength
                octave[midi % 12, column] = midi
    return active, octave


def _sounding_name(midi):
    if midi is None or int(midi) < 0:
        return ''
    midi = int(midi)
    return f'{SHARP_NAMES[midi % 12]}{midi // 12 - 1}'


def _is_harmonic_of(upper, lower, limit=HARMONIC_LIMIT, tolerance=HARMONIC_TOLERANCE):
    """True when upper is a whole-number overtone of lower, in hertz (not in pitch classes)."""
    if upper is None or lower is None or upper <= lower <= 0:
        return None
    ratio = 2.0 ** ((float(upper) - float(lower)) / 12.0)
    order = int(round(ratio))
    if order < 2 or order > limit:
        return None
    if abs(ratio - order) / order > tolerance:
        return None
    return order


def _fundamental_support(frames, start, stop, threshold):
    """How persistent a pitch is inside one window, counted in frames."""
    if stop <= start:
        return {}
    counts = {}
    for notes in frames[start:stop]:
        for strength, midi in notes:
            if strength >= threshold:
                counts[midi] = counts.get(midi, 0) + 1
    return counts


def _has_overtone_series(frames, step, sampled_at, upper_midi, lower_midi):
    """Confirm a real lower fundamental owns the high reading as its overtone.

    The independent harmonic-subtraction map returns fundamentals it could
    register after removing harmonics; a harmonic of a strong lower partial
    is intentionally not registered separately. A genuine high note leaves
    its own second harmonic (strong fundamental+12) in this map. On an
    overtone-locked reading the upper pitch is only the 2x/3x/4x/5x partial of
    a real lower fundamental and that own upper octave is absent, while the
    lower fundamental persists across the window.
    """
    if _is_harmonic_of(upper_midi, lower_midi) is None:
        return False
    hits = 0
    for t0 in sampled_at:
        centre = _poly_frame(t0)
        low = max(0, centre - int(round(0.06 / step)))
        high = min(len(frames), centre + int(round(0.06 / step)) + 1)
        counts = _fundamental_support(frames, low, high, 0.03)
        own_octave = counts.get(upper_midi + 12, 0)
        if counts.get(lower_midi, 0) >= 0.34 * (high - low) and own_octave < 0.20 * (high - low):
            hits += 1
    return hits >= max(1, int(np.ceil(len(sampled_at) * HARMONIC_SUPPORT)))


def _independent_upper(part_frames, pitched_back, sampled_at, upper_pc, upper_low, upper_high):
    """Name a pitched backing part that independently sustains this upper note."""
    window = int(round(LEAD_LEVEL_SEC / (POLY_HOP / float(POLY_RATE))))
    for index in pitched_back:
        frames_here = part_frames[index]
        seen_upper = 0
        for t0 in sampled_at:
            centre = _poly_frame(t0)
            low = max(0, centre - window)
            high = min(len(frames_here), centre + window + 1)
            counts = _fundamental_support(frames_here, low, high, HARMONIC_FUNDAMENTAL)
            for midi, frames_on in counts.items():
                if midi % 12 != upper_pc or not (upper_low <= midi <= upper_high) or frames_on < 0.34 * (high - low):
                    continue
                backing_owner = None
                for lower, on in counts.items():
                    if _is_harmonic_of(midi, lower) is not None and on >= 0.34 * (high - low):
                        backing_owner = lower
                        break
                if backing_owner is None:
                    seen_upper += 1
                    break
        if seen_upper >= max(1, int(np.ceil(len(sampled_at) * HARMONIC_SUPPORT))):
            return index
    return None


def _overtone_lock(matrix, start, end, midi):
    """Is the narrow-band pitch actually a Gaussian/plucked harmonic-series peak?

    Real fundamentals in the narrow-band tracker have energy at their own bin
    and are not dominated by a markedly stronger upper partial. A harmonic-
    series artefact has strong integer partials (2x, 3x, 4x, 5x...) and a much
    weaker fundamental. This signal-only test prevents renaming a genuine
    lower or equal note merely because a stronger chord tone is a sub-harmonic.
    """
    if midi is None or end < start:
        return False, {}
    cols = list(range(start, end + 1))
    if not cols:
        return False, {}
    spans = []
    for column in cols:
        value = float(matrix[:, max(0, min(matrix.shape[1] - 1, column))].max())
        spans.append(value)
    if not spans:
        return False, {}
    upper_max = max(spans) if spans else 0.0
    if upper_max <= 0.0:
        return False, {}

    def pitch_peak(pitch):
        if pitch < 24 or pitch > 107:
            return 0.0
        row = [float(matrix[pitch - 24, max(0, min(matrix.shape[1] - 1, c))]) for c in cols]
        return max(row) if row else 0.0

    fundamental = max(pitch_peak(midi - 12), pitch_peak(midi - 24), pitch_peak(midi - 12 * 3))
    # Fundamental classes at any octave below the tracked pitch. Pick the
    # largest one; an isolated strong overtone has weak energy at all thirds.
    upper_partials = [pitch_peak(midi - 12 * k) for k in range(1, 5)]
    # Peak at tracked pitch is the strongest upper partial by definition.
    root_level = fundamental
    # A real-f0 spectrum has at least one strong low partial and the strongest
    # upper one is comparable to it, whereas on an overtone-locked reading the
    # harmonics form a descending/unequal series above an absent or weak f0.
    ratio = root_level / upper_max if upper_max else 0.0
    evidence = {'trackedStrength': round(float(upper_max), 3), 'candidateStrength': round(float(root_level), 3),
                'upperPartials': [round(float(value), 3) for value in upper_partials], 'candidateToUpper': round(float(ratio), 3)}
    locked = ratio < 0.76
    return bool(locked), evidence


def _poly_frame(seconds):
    return int(round(float(seconds) / (POLY_HOP / float(POLY_RATE))))


def _poly_strongest(frames, seconds, floor=POLY_TONE_FLOOR, relative=POLY_TONE_REL):
    """The leading real fundamental of a part at a moment, ignoring tiny leakage."""
    index = _poly_frame(seconds)
    if index < 0 or index >= len(frames) or not frames[index]:
        return []
    peak = max(strength for strength, _midi in frames[index])
    if peak < floor:
        return []
    limit = max(floor, relative * peak)
    return sorted([(float(strength), int(midi)) for strength, midi in frames[index] if strength >= limit], reverse=True)


def _melodic_share(frames, times, duration, samples=None):
    """Decide from measured sound whether a part can carry notated harmony.

    Percussion also registers short pitch-like bins in a bin-by-bin harmonic
    tracker. Such a part rarely keeps a fundamental at the tracker's own
    support floor, spreads its brief strongest pitches over more notes than a
    melodic or chordal part, and has broadband (noisy) frames. It is retained
    for the rhythm check and excluded only from chord-tone comparisons. Tonal
    occupancy is measured inside effective sounding frames, not across the
    silent majority of a stem whose entrance is brief.
    """
    report = {'pitched': False, 'melodicShare': 0.0, 'soundingShare': 0.0, 'soundingSec': None,
              'soundingSpanSec': None, 'distinctFundamentals': 0, 'leadingRuns': 0,
              'pitchedFrames': 0, 'noisyFrameShare': None, 'noisyLeadingShare': None,
              'evidence': '无足够的基频稳定性'}
    if not frames or duration <= 0:
        return report
    leading = []
    runs = 0
    previous = None
    for column, notes in enumerate(frames):
        lead = max(notes, key=lambda item: item[0]) if notes else None
        if lead is not None and lead[0] >= POLY_TYPE_FLOOR:
            leading.append((column, lead))
            if previous != lead[1]:
                runs += 1
            previous = lead[1]
        elif lead is None or lead[0] < POLY_TYPE_FLOOR * 0.5:
            previous = None
    pitched_frames = len(leading)
    step_sec = POLY_HOP / float(POLY_RATE)
    share = pitched_frames * step_sec / float(duration)
    sounding_sec = None
    sounding_span = None
    distinct = len({int(midi) for _column, (_strength, midi) in leading})
    noisy_share = None
    noisy_leading = None
    noise_release = False
    if samples is not None:
        sig = np.asarray(samples, np.float64)
        count = max(0, (len(sig) - 2048) // 1024 + 1)
        sounding_sec = 0.0
        if count:
            window = np.hanning(2048)
            offsets = np.arange(count)[:, None] * 1024 + np.arange(2048)[None, :]
            spec = np.abs(np.fft.rfft(sig[offsets] * window, axis=1)) ** 2
            freqs = np.fft.rfftfreq(2048, 1.0 / float(ears_beats.SR))
            band = (freqs >= 80.0) & (freqs <= 6000.0)
            power = spec[:, band]
            flat = np.exp(np.mean(np.log(power + 1e-18), axis=1)) / (np.mean(power, axis=1) + 1e-18)
            loud = spec.sum(axis=1)
            active = loud >= loud.max() * 1e-3 if loud.max() > 0 else np.zeros(count, bool)
            if active.any():
                noisy_share = float(np.mean(flat[active] >= PITCHED_MIN_FLATNESS))
                active_frames = np.flatnonzero(active)
                sounding_sec = float(len(active_frames)) * 1024.0 / float(ears_beats.SR)
                sounding_span = [round(float(active_frames[0] * 1024) / float(ears_beats.SR), 3),
                                 round(float(active_frames[-1] * 1024 + 2048) / float(ears_beats.SR), 3)]
            if leading:
                # Look at the same windows where a pitch is actually read: a
                # drummer's hit has broadband noise in its release; a bell or
                # guitar note has a rapidly decaying overtone series instead.
                noisy_values = []
                decays = []
                for column, _lead in leading:
                    t = column * POLY_HOP / float(POLY_RATE)
                    i = int(round(t * float(ears_beats.SR) / 1024.0))
                    lo = max(0, i)
                    hi = min(count, i + max(1, int(round(0.06 * float(ears_beats.SR) / 1024.0))))
                    if hi > lo:
                        noisy_values.extend(flat[lo:hi].tolist())
                    late = min(count - 1, i + int(round(0.20 * float(ears_beats.SR) / 1024.0)))
                    if late > i and loud.max() > 0:
                        decays.append(float(loud[late] / max(loud[lo:max(hi, lo + 1)].max(), 1e-30)))
                if noisy_values:
                    noisy_leading = float(np.mean(np.asarray(noisy_values) >= PITCHED_MIN_FLATNESS))
                # A percussive hit loses its broadband energy very quickly;
                # ringing pitch-leading frames remain far above the background.
                # This is evidence only with a noisy spectrum, never for a pure note.
                noise_release = bool(decays and noisy_leading is not None and noisy_leading >= 0.40 and float(np.median(decays)) <= 0.62)
    sounding_share = share if samples is None else pitched_frames * step_sec / max(float(sounding_sec or 0.0), step_sec)
    sounding_share = min(1.0, float(sounding_share))
    report.update({'melodicShare': round(float(share), 3), 'soundingShare': round(sounding_share, 3),
                   'soundingSec': round(float(sounding_sec), 3) if sounding_sec is not None else None,
                   'soundingSpanSec': sounding_span, 'distinctFundamentals': int(distinct),
                   'leadingRuns': int(runs), 'pitchedFrames': int(pitched_frames),
                   'noisyFrameShare': round(noisy_share, 3) if noisy_share is not None else None,
                   'noisyLeadingShare': round(noisy_leading, 3) if noisy_leading is not None else None})
    clearly_noisy = noisy_share is not None and noisy_share >= PITCHED_MIN_NOISY
    enough_tonal_material = pitched_frames >= 8 and sounding_share >= PITCHED_MIN_SHARE
    stable_entries = pitched_frames >= 4 and runs >= 1 and (runs <= 0.62 * pitched_frames)
    # A sparse mallet or bell, a warm pad and a broad brass layer may sound for
    # much less of a long song than the solo. Stable note entries and a clean
    # spectrum are the test, not how many seconds or how many distinct notes.
    clear_spectrum = noisy_share is not None and noisy_share <= 0.15
    sparse_but_clear = pitched_frames >= 4 and runs >= 1 and clear_spectrum and (runs <= 24 or runs <= 0.30 * pitched_frames)
    # Strummed guitar chords register several fundamentals at once, so the
    # single "leading" pitch jumps between strings on nearly every frame. That
    # is polyphonic tonal playing, not percussion. Measure sustained clusters
    # of distinct pitch classes in the independent fundamental map; noise is
    # still evidence against pitched harmony, never a rhythm label.
    cluster_frames = 0
    cluster_pitches = set()
    for notes in frames:
        pc_strength = {}
        for strength, midi in notes:
            if strength >= HARMONIC_FUNDAMENTAL:
                pc = midi % 12
                pc_strength[pc] = max(pc_strength.get(pc, 0.0), float(strength))
        if len(pc_strength) >= 3:
            cluster_frames += 1
            cluster_pitches.update(pc_strength)
    quiet_cluster = bool(clear_spectrum and cluster_frames >= 24 and len(cluster_pitches) >= 3)
    if quiet_cluster:
        pitched = True
    else:
        pitched = bool((enough_tonal_material or sparse_but_clear) and not clearly_noisy and not noise_release and stable_entries)
    report['pitched'] = pitched
    if pitched:
        report['evidence'] = ('多个基频同时成簇并持续（扫弦类和弦），且没有宽带噪声式的鼓组释放，按有音高声部核和声'
                              if quiet_cluster else '基频能持续成调，且没有宽带噪声式的鼓组释放，按有音高声部核和声')
    else:
        reasons = []
        if not enough_tonal_material and not sparse_but_clear:
            reasons.append('很少形成稳定的基频')
        if not stable_entries:
            reasons.append('主导基频频繁跳变或没有持续音')
        if clearly_noisy or noise_release:
            reasons.append('发声以宽带噪声冲击为主且很快衰减')
        report['evidence'] = '、'.join(reasons) + '，按打击乐或非旋律声部处理：只参与节奏，不参与和声'
    return report



def _register_attacks(active, octave):
    """Every sounding tone keeps its short registered windows.

    A registered entry begins when a fundamental first rises above the floor,
    and again only after it has actually ceased. It then rings for at most the
    short-note horizon; a decaying decay tail of the same note is not a new
    entry. Slow beating inside a held pad stays one continuous entry.
    """
    length = active.shape[1]
    result = np.zeros_like(active)
    heard_octave = np.full_like(octave, -1)
    step = POLY_HOP / float(POLY_RATE)
    ring = max(1, int(round(SHORT_MAX / step)))
    refractory = max(1, int(round(ATTACK_REFRACTORY / step)))
    for pc in range(12):
        strength = active[pc]
        marks = np.zeros(length, bool)
        silent = 2
        since_last = refractory
        seen = False
        for i in range(length):
            value = float(strength[i])
            since_last += 1
            if value < ATTACK_MIN:
                silent += 1
                continue
            if not seen or (silent >= 2 and since_last >= refractory):
                marks[i] = True
                seen = True
                since_last = 0
            silent = 0
        positions = np.flatnonzero(marks)
        for index, start in enumerate(positions):
            start = int(start)
            if float(strength[start]) < ATTACK_MIN:
                continue
            stop = min(length, start + ring)
            if index + 1 < len(positions):
                stop = min(stop, int(positions[index + 1]))
            head = strength[start:min(stop, start + 7)]
            fresh = float(head.max())
            if fresh < SHORT_SUPPORT:
                continue
            segment = strength[start:stop]
            gated = np.where(segment >= max(ATTACK_MIN, fresh * 0.25), segment, 0.0)
            result[pc, start:stop] = np.maximum(result[pc, start:stop], gated)
            peak = start + int(np.argmax(head))
            heard_octave[pc, peak] = int(octave[pc, peak])
    return result, heard_octave


def _runs(mask, times):
    step = float(times[1] - times[0]) if len(times) > 1 else POLY_HOP / float(POLY_RATE)
    result = []
    start = None
    for index, value in enumerate(mask):
        if value and start is None:
            start = index
        if start is not None and (not value or index == len(mask) - 1):
            end = index if not value else index + 1
            if end - start >= MIN_OCCUR:
                result.append((float(times[start]), float(times[start]) + (end - start) * step))
            start = None
    return result


def _true_attacks(active, octave):
    """Continuous sounding intervals; each interval contributes one articulation.

    Slow beating, swells, partial dips and octave changes of the same pitch class
    stay inside one interval. A short dropout is bridged: it is a detector hole,
    not proof of release. Only a silence longer than REFRACTORY that also lets
    the old level fall away creates a fresh event. This is intentionally not a
    general onset detector: it only stops held pad tones being counted as
    repeated new clashes.
    """
    length = active.shape[1]
    step = POLY_HOP / float(POLY_RATE)
    result = np.zeros_like(active)
    marks = np.zeros_like(active, dtype=bool)
    heard = np.full_like(octave, -1)
    ring = max(1, int(round(SUSTAIN_CAP / step)))
    refractory = max(1, int(round(ATTACK_REFRACTORY / step)))
    for pc in range(12):
        strength = active[pc]
        starts = []
        seen = False
        quiet = 0
        since = refractory
        for i in range(length):
            value = float(strength[i])
            since += 1
            if value <= 0:
                quiet += 1
                continue
            if not seen or (quiet >= 5 and since >= refractory):
                starts.append(i)
                seen = True
                since = 0
            quiet = 0
        for index, start in enumerate(starts):
            stop = min(length, start + ring)
            if index + 1 < len(starts):
                stop = min(stop, starts[index + 1])
            result[pc, start:stop] = strength[start:stop]
            marks[pc, start] = True
            best = start + int(np.argmax(strength[start:min(stop, start + 7)]))
            heard[pc, best] = int(octave[pc, best])
    return result, marks, heard


def _describe_relation(reported_pc, reported_tones, lead_pcs, back_pcs):
    """Separate real cross-voice entries from shared tones and inner-chord colour.

    Uses only the pitch classes actually present in each voice at the moment.
    A tone both voices carry is common; other colour is marked by which voice
    contributes it, instead of hiding it or calling it a newly imported clash.
    """
    shared = sorted({SHARP_NAMES[pc] for pc in reported_tones if pc in back_pcs})
    if reported_pc in back_pcs:
        kind = 'shared-pitch-class'
        note = '所报高音也出现在另一声部同时发声的音级里，属于共同和弦音'
    else:
        kind = 'sharp-tension'
        note = '所报高音不在另一声部的同时发声音级内；还要看下方声部该音是否属于其和弦内部关系'
    inner = sorted({SHARP_NAMES[pc] for pc in reported_tones if pc in lead_pcs})
    extra = sorted({SHARP_NAMES[pc] for pc in reported_tones if pc not in lead_pcs})
    return {'kind': kind, 'sharedTones': shared, 'innerChordTones': inner,
            'crossVoiceTension': extra, 'note': note,
            'leadPitches': sorted({SHARP_NAMES[pc] for pc in lead_pcs}),
            'backingPitches': sorted({SHARP_NAMES[pc] for pc in back_pcs})}


def _layer_conflicts(lead_active, back_active, times, lead_octave=None, back_octave=None,
                     lead_marks=None, back_marks=None, lead_raw=None, back_raw=None, exclude=()):
    """Repeated short clashes between independently articulated visible tones.

    An overlap is counted only when at least one side has a genuine new attack
    during it. Held notes, decay tails and slow energy swells do not enter as
    fresh events. If the same pitch class is heard in the other part at the
    overlap, both tones belong to shared harmony and are not a clash.
    """
    raw = []
    length = len(times)
    if length == 0 or lead_active.shape[1] == 0 or back_active.shape[1] == 0:
        return [], []
    step = float(times[1] - times[0]) if length > 1 else POLY_HOP / float(POLY_RATE)
    lead_pcs = [pc for pc in range(12) if lead_active[pc].max() >= SHORT_SUPPORT]
    back_pcs = [pc for pc in range(12) if back_active[pc].max() >= SHORT_SUPPORT]
    for lp in lead_pcs:
        for bp in back_pcs:
            gap = (lp - bp) % 12
            if gap not in HARSH or lp == bp:
                continue
            clash = (lead_active[lp] > 0) & (back_active[bp] > 0)
            indices = np.flatnonzero(clash)
            if len(indices) == 0:
                continue
            groups = []
            first = last = int(indices[0])
            for value in indices[1:]:
                if (value - last) * step > CLASH_GAP:
                    groups.append((first, last))
                    first = int(value)
                last = int(value)
            groups.append((first, last))
            for first, last in groups:
                start = float(times[first])
                end = float(times[last]) + step
                duration = end - start
                if duration < MIN_OCCUR * step or duration > SHORT_MAX:
                    continue
                if any(start < hi and end > lo for lo, hi in exclude):
                    continue
                frames = slice(first, last + 1)
                if lead_marks is not None and back_marks is not None:
                    recent = max(0, first - int(round(.10 / step)))
                    fresh = bool(lead_marks[lp, recent:last + 1].any() or back_marks[bp, recent:last + 1].any())
                    if not fresh:
                        continue
                # Shared chord tones must be checked at the overlap itself.
                # A pitch class that occurred elsewhere in the track is not
                # thereby excluded: this is different from shared-at-this-friction.
                shared = max(float(np.mean(back_active[lp, frames] > 0)),
                             float(np.mean(lead_active[bp, frames] > 0)))
                if shared >= SHARED_CONCURRENT:
                    continue
                lead_midi = None
                back_midi = None
                if lead_octave is not None:
                    options = [int(value) for value in lead_octave[lp, frames] if int(value) >= 0]
                    if options:
                        lead_midi = max(set(options), key=lambda midi: sum(int(m) == midi for m in options))
                if back_octave is not None:
                    options = [int(value) for value in back_octave[bp, frames] if int(value) >= 0]
                    if options:
                        back_midi = max(set(options), key=lambda midi: sum(int(m) == midi for m in options))
                if lead_midi is None and back_midi is None:
                    continue
                raw.append({'time': round(start, 3), 'endSec': round(end, 3), 'durationSec': round(duration, 3),
                            'leadPc': lp, 'backingPc': bp, 'interval': gap,
                            'leadMidi': lead_midi, 'backingMidi': back_midi,
                            'leadNote': _sounding_name(lead_midi) or NAMES[lp],
                            'backingNote': _sounding_name(back_midi) or NAMES[bp]})
    raw.sort(key=lambda row: (row['leadPc'], row['backingPc'], row['time']))
    groups = []
    for row in raw:
        placed = False
        for group in groups:
            last = group[-1]
            if (row['leadPc'], row['backingPc']) == (last['leadPc'], last['backingPc']) \
                    and 0.03 <= row['time'] - last['time'] <= REPEAT_GAP \
                    and row['time'] - group[0]['time'] <= SERIES_SPAN:
                group.append(row)
                placed = True
                break
        if not placed:
            groups.append([row])
    series = []
    for group in groups:
        if len(group) < 2:
            continue
        lead_pc, back_pc = group[0]['leadPc'], group[0]['backingPc']
        intervals_sec = [round(group[i + 1]['time'] - group[i]['time'], 3) for i in range(len(group) - 1)]
        lead_notes = list(dict.fromkeys(row['leadNote'] for row in group))
        back_notes = list(dict.fromkeys(row['backingNote'] for row in group))
        series_row = {
            'kind': 'repeated-short',
            'time': group[0]['time'], 'endSec': group[-1]['endSec'],
            'durationSec': round(group[-1]['endSec'] - group[0]['time'], 3),
            'count': len(group),
            'leadNote': '/'.join(lead_notes),
            'backingTones': back_notes,
            'relation': 'chord-vs-chord-repeated-short',
            'leadPitchClass': SHARP_NAMES[lead_pc],
            'backingPitchClass': SHARP_NAMES[back_pc],
            'intervals': sorted({row['interval'] for row in group}),
            'occurrences': [{'time': row['time'], 'endSec': row['endSec'], 'durationSec': row['durationSec'],
                             'leadNote': row['leadNote'], 'backingNote': row['backingNote']} for row in group],
            'intervalsSec': intervals_sec,
            'totalClashSec': round(sum(row['durationSec'] for row in group), 3),
            'resolved': False,
            'scope': 'repeated registered tones of different parts; isolated passing tones and concurrently shared chord tones are not counted',
        }
        series.append(series_row)
    return series, raw


def analyze(sources, ffmpeg='ffmpeg', labels=None, lead_index=0):
    """sources: list of audio paths; the lead is index 0 unless told otherwise."""
    started = time.perf_counter()
    timings = {}
    same_recording = len(sources) >= 2 and all(os.path.normcase(os.path.abspath(path)) == os.path.normcase(os.path.abspath(sources[0])) for path in sources[1:])
    if len(sources) < 2:
        raise ValueError('协调性分析至少要两条音频（例如人声与伴奏）')
    started_decode = time.perf_counter()
    signals = [_decode(path, ffmpeg) for path in sources]
    length = min(len(signal) for signal in signals)
    signals = [signal[:length] for signal in signals]
    names = labels or [os.path.basename(path) for path in sources]
    timings['decode'] = round(time.perf_counter() - started_decode, 2)
    duration = length / float(ears_beats.SR)
    lead_index = max(0, min(lead_index, len(signals) - 1))

    with_timing = time.perf_counter()
    envelopes = [_envelope(signal) for signal in signals]
    fps = envelopes[0][1]
    lead_flux = envelopes[lead_index][0]
    timing_rows = []
    timing = {}
    for index, (flux, _rates) in enumerate(envelopes):
        if index == lead_index:
            continue
        rows = _lag_curve(lead_flux, flux, fps)
        median, slope, flagged, uncertain = _summary_lag(rows)
        if median is None:
            verdict = '起音相关性证据不足或几种对齐并列，无法判断是否错位'
        elif abs(median) >= LAG_FLAG:
            verdict = '持续错位'
        elif flagged:
            verdict = '部分段落错位'
        else:
            verdict = '已明确测得的起音窗口对齐一致'
        periodic = sum(1 for row in uncertain if row.get('reason') == 'periodic')
        if uncertain and median is not None:
            parts = []
            if periodic:
                parts.append(f'{periodic} 个周期歧义')
            tied = sum(1 for row in uncertain if row.get('reason') == 'zero-lag-tie')
            if tied:
                parts.append(f'{tied} 个与零延迟难分')
            weak = sum(1 for row in uncertain if row.get('reason') == 'weak-envelope')
            if weak:
                parts.append(f'{weak} 个包络证据偏弱')
            verdict += f'（另有 {len(uncertain)} 个窗口置信度低：{"、".join(parts)}，均未计入错位）'
        timing[names[index]] = {
            'medianLagSec': median,
            'driftSecPerMinute': round((slope or 0.0) * 60.0, 3),
            'windows': rows,
            'flagged': flagged,
            'ambiguous': uncertain,
            'verdict': verdict,
        }
        timing_rows.extend(flagged)
    timings['timing'] = round(time.perf_counter() - with_timing, 2)

    # Harmony preparation: one independent fundamental map per supplied part,
    # plus the old narrow-band backing mix for the lead-line check. A part that
    # is pitch-leading only occasionally (percussion) is kept for timing but is
    # never read as a chord voice; this is decided from measured behaviour only.
    with_harmony = time.perf_counter()
    poly_times, lead_frames = _poly_activity(signals[lead_index])
    poly_step = POLY_HOP / float(POLY_RATE)
    part_frames = {lead_index: lead_frames}
    part_profile = {lead_index: {'label': names[lead_index], 'role': 'lead',
                                 **_melodic_share(lead_frames, poly_times, duration, signals[lead_index])}}
    lead_matrix, lead_times = _pitch_matrix(signals[lead_index])
    backing = np.zeros_like(lead_matrix)
    for index, signal in enumerate(signals):
        if index == lead_index:
            continue
        _times, frames_here = _poly_activity(signal)
        part_frames[index] = frames_here
        profile_here = _melodic_share(frames_here, poly_times, duration, signal)
        part_profile[index] = {'label': names[index], 'role': 'backing', **profile_here}
        if profile_here['pitched']:
            matrix, _t = _pitch_matrix(signal)
            width = min(matrix.shape[1], backing.shape[1])
            backing[:, :width] += matrix[:, :width]
    pitched_back = [index for index, profile in part_profile.items() if index != lead_index and profile['pitched']]
    if pitched_back:
        backing /= float(len(pitched_back))
    else:
        backing[:] = 0.0
    for index, profile in part_profile.items():
        profile['scoredForHarmony'] = index == lead_index and profile['pitched'] and bool(pitched_back) \
            if index == lead_index else bool(profile['pitched'])
    frames = min(lead_matrix.shape[1], backing.shape[1], len(lead_times))
    frame_rate = 1.0 / max(1e-6, (lead_times[1] - lead_times[0])) if frames > 1 else 21.5
    lead_active, lead_octave = _poly_presence(lead_frames)
    back_active_by_part = {}
    back_octave_by_part = {}
    for index in pitched_back:
        active_here, octave_here = _poly_presence(part_frames[index])
        back_active_by_part[index] = active_here
        back_octave_by_part[index] = octave_here
    lead_pitched = bool(part_profile[lead_index]['pitched']) and bool(pitched_back)

    def _harmonic_owner(midi, sampled_at, allowed):
        """A lower stable fundamental in an allowed part explains this upper pitch as its overtone.

        Analysis by synthesis: the note's harmonic series would put energy at
        twice, three times ... its frequency. A real lower string fundamental
        makes that series coherent from its own frequency upward, even when the
        old narrow-band peak is stronger at one higher partial. The test is
        physical: the candidate is below the pitch, the frequency ratio is an
        integer from 2 to HARMONIC_LIMIT within tolerance, and that particular
        lower real fundamental persists in the same window. No label is
        consulted. Separate notes can sound at the same time; a weaker lower
        peak is allowed, because on a plucked harmonic the fundamental is often
        quieter than the upper partial the old tracker preferred. If two
        distinct lower fundamentals could own the upper pitch, it stays alone.
        """
        owners = {}
        allowed = set(allowed)
        for other in allowed:
            frames_here = part_frames[other]
            for t0 in sampled_at:
                centre = _poly_frame(t0)
                low = max(0, centre - int(round(LEAD_LEVEL_SEC / poly_step)))
                high = min(len(frames_here), centre + int(round(LEAD_LEVEL_SEC / poly_step)) + 1)
                counts = _fundamental_support(frames_here, low, high, HARMONIC_FUNDAMENTAL)
                for candidate, frames_on in counts.items():
                    order = _is_harmonic_of(midi, candidate)
                    if order is None or frames_on < 0.34 * (high - low):
                        continue
                    owners.setdefault((other, candidate, order), set()).add(t0)
        owners = {key: seen for key, seen in owners.items() if len(seen) >= max(1, int(np.ceil(len(sampled_at) * HARMONIC_SUPPORT)))}
        if len({(part, fundamental) for part, fundamental, _order in owners}) != 1:
            return None
        (part, fundamental, order), seen = next(iter(owners.items()))
        return {'partIndex': part, 'part': names[part], 'fundamental': int(fundamental), 'harmonic': int(order),
                'fundamentalNote': _sounding_name(fundamental), 'upperNote': _sounding_name(midi), 'upperMidi': int(midi),
                'probes': len(seen)}

    conflicts = []
    resolved = []
    harmonic_evidence = []
    excluded_harmonic = []
    unknown_frames = 0
    if lead_pitched:
        notes = []
        current = None
        for column in range(lead_matrix.shape[1]):
            found = _frame_pitch(lead_matrix, column)
            if found is None:
                if current:
                    current['end'] = column
                    notes.append(current)
                    current = None
                continue
            midi, strength = found
            if current and current['midi'] == midi:
                current['end'] = column
                current['strength'] = max(current['strength'], strength)
                continue
            if current:
                notes.append(current)
            current = {'start': column, 'end': column, 'midi': midi, 'strength': strength}
        if current:
            notes.append(current)

        # A narrow-band bin tracker can lock to the second, third or fifth
        # overtone of a plucked string. Rename only clear overtone locks to a
        # stable real fundamental sounding in the same short window. If a real
        # independent upper voice is also sustained there, keep both readings
        # rather than demoting it: that is a harmony to report, not an artefact.
        corrected = []
        merged_evidence = {}
        for note in notes:
            frames_used = note['end'] - note['start'] + 1
            seconds = frames_used / frame_rate
            start_sec = note['start'] / frame_rate
            if seconds < 0.05:
                continue
            middle_sec = (note['start'] + note['end']) / 2.0 / frame_rate
            # Narrow-band frames lag the onset of a pluck slightly; evaluate
            # the actual lead inside the note, including the early part of a
            # longer decayed note; never borrow the next note's evidence.
            sampled_at = [start_sec + seconds * fraction for fraction in (0.18, 0.28, 0.38, 0.48, 0.58, 0.68, 0.78)]
            reported_midi = int(note['midi'])
            owner = _harmonic_owner(reported_midi, sampled_at, [lead_index])
            # The narrow-band tracker may already be right about a genuine
            # fundamental. A lower, weaker real fundamental can be its
            # sub-harmonic (C4 under a genuine C5) without the current pitch
            # having been reached through overtones. Only rename when the
            # candidate also has real, integer-multiple partials at the
            # reported pitch (its own audible overtone series), while keeping
            # the genuine fundamental's relative prominence. No names used.
            if owner is not None and reported_midi != owner['fundamental']:
                owner['overtoneSeries'] = _has_overtone_series(lead_frames, poly_step, sampled_at, reported_midi, owner['fundamental'])
                if not owner['overtoneSeries']:
                    owner = None
            if owner is not None:
                upper_pc = reported_midi % 12
                upper_low = max(0, reported_midi - 12)
                # A real upper voice must be sustained in a pitched backing
                # part, not brief upper leakage or the lead's own harmonics
                # picked up in another track's fundamental map.
                independent_index = _independent_upper(part_frames, pitched_back, sampled_at, upper_pc, upper_low, reported_midi)
                if independent_index is None:
                    evidence = {'time': round(float(start_sec), 3), 'endSec': round(float((note['end'] + 1) / frame_rate), 3),
                                'reportedNote': _sounding_name(reported_midi), 'fundamentalNote': owner['fundamentalNote'],
                                'reportedMidi': reported_midi, 'fundamentalMidi': owner['fundamental'],
                                'harmonic': owner['harmonic'], 'part': owner['part'],
                                'evidence': '同一主奏窗口内该低基频持续存在，所报高音为它的整数倍泛音；'
                                            '旧窄带读取取到的是被较强泛音峰掩盖的真实音，改按基频判定'}
                    harmonic_evidence.append(evidence)
                    merged_evidence[(owner['part'], owner['fundamental'])] = evidence
                    note = {**note, 'midi': owner['fundamental']}
            corrected.append(note)
        notes = corrected

        # A bright string's old tracker often splits one physical note into
        # successive peaks on different overtones. Those fragments share the
        # same real lower fundamental and sit consecutively within a few tens
        # of milliseconds. Attach a fragment to that already-verified real
        # fundamental only while the fundamental itself is still sounding at
        # the fragment's peak (not merely nearby). Never merge mere pitch names.
        # At each high fragment, a real lower fundamental that was confirmed
        # for this part and is still sounding physically owns the fragment,
        # even if it first appeared a little earlier than the narrow-band peak.
        # A verified real note's earlier narrow-band harmonics all belong to
        # that same note while the real fundamental is still sounding. Build a
        # single chronological pass over the old tracked peaks: once a peak is
        # corrected, it opens or extends a real run; later old upper-partial
        # peaks may join that run. An unflagged new peak that is not a partial
        # of the open run closes it, so later genuinely separate notes do not
        # inherit an earlier note's name.
        cleared_notes = []
        runs = []
        for note in notes:
            start = note['start'] / frame_rate
            end_exclusive = (note['end'] + 1) / frame_rate
            changed = False
            candidates = [run for run in runs if start <= float(run['endSec']) + 0.15 and end_exclusive >= float(run['time'])]
            chosen_run = None
            for run in candidates:
                fundamental = run['fundamental']
                order = _is_harmonic_of(note['midi'], fundamental)
                if order is None or note['midi'] <= fundamental:
                    continue
                low_i = max(0, _poly_frame(start))
                high_i = min(len(lead_frames), _poly_frame(max(start, float(run['endSec']) - 0.04)) + 1)
                here = [max([strength for strength, pitch in lead_frames[i] if pitch == fundamental] or [0.0])
                        for i in range(low_i, max(low_i + 1, high_i))]
                if not here or max(here) < HARMONIC_FUNDAMENTAL * 0.45:
                    continue
                independent = _independent_upper(part_frames, pitched_back,
                                                 [start + (end_exclusive - start) * f for f in (0.15, 0.35, 0.55, 0.75)],
                                                 note['midi'] % 12, max(0, note['midi'] - 12), note['midi'])
                if independent is not None:
                    continue
                chosen_run = (run, fundamental, order)
                break
            if chosen_run is not None:
                run, fundamental, order = chosen_run
                harmonic_evidence.append({'time': round(float(start), 3), 'endSec': round(float(end_exclusive), 3),
                                          'reportedNote': _sounding_name(note['midi']), 'fundamentalNote': run['fundamentalNote'],
                                          'reportedMidi': int(note['midi']), 'fundamentalMidi': fundamental,
                                          'harmonic': int(order), 'part': run['part'], 'sameRunAs': run['time'],
                                          'evidence': '同一真实基频持续区间内的相邻高音段，是旧窄带追踪从泛音峰滑到另一泛音峰；按持续的真实基频归并'})
                run['endSec'] = max(float(run['endSec']), round(float(end_exclusive), 3))
                note = {**note, 'midi': fundamental}
                changed = True
            if not changed and note['midi'] is not None:
                for evidence in harmonic_evidence:
                    if (abs(float(evidence['time']) - round(float(start), 3)) < 1e-6 and
                            evidence.get('reportedMidi') == int(note['midi']) and
                            evidence.get('fundamentalMidi') is not None and
                            evidence.get('sameRunAs') is None):
                        fundamental = int(evidence['fundamentalMidi'])
                        runs.append({'fundamental': fundamental, 'fundamentalNote': evidence['fundamentalNote'],
                                     'part': evidence['part'], 'time': evidence['time'], 'endSec': evidence['endSec']})
                        runs[-1]['originMidi'] = int(evidence['reportedMidi'])
                        note = {**note, 'midi': fundamental}
                        break
                else:
                    if note['midi'] is not None:
                        # This cleanly detected peak can be a fresh real note
                        # for later neighbors only when its own fundamental was
                        # read directly (not inherited as a high harmonic).
                        runs.append({'fundamental': int(note['midi']), 'fundamentalNote': _sounding_name(note['midi']),
                                     'part': names[lead_index], 'time': round(float(start), 3),
                                     'endSec': round(float(end_exclusive), 3), 'originMidi': None})
            cleared_notes.append(note)
        notes = cleared_notes

        for note in notes:
            frames_used = note['end'] - note['start'] + 1
            seconds = frames_used / frame_rate
            start_sec = note['start'] / frame_rate
            if seconds < 0.05:
                continue
            middle = (note['start'] + note['end']) // 2
            tones, bass, single = _frame_tones(backing, middle)
            pc = note['midi'] % 12
            if not tones or (len(tones) < 2 and not single):
                unknown_frames += 1
                continue
            if pc in tones:
                continue
            intervals = {(pc - tone) % 12 for tone in tones}
            harsh = intervals & HARSH
            if not harsh:
                continue
            samples = [note['start'], note['start'] + (note['end'] - note['start']) // 3,
                       note['start'] + 2 * (note['end'] - note['start']) // 3, note['end']]
            tally = {}
            for column in samples:
                probe_tones, _probe_bass, _single = _frame_tones(backing, min(frames - 1, column))
                if not probe_tones or pc in probe_tones:
                    continue
                for tone in probe_tones:
                    gap = (pc - tone) % 12
                    if gap in HARSH:
                        tally[tone] = tally.get(tone, 0) + 1
            if not tally or max(tally.values()) < 3:
                resolved.append({'time': round(start_sec, 3), 'leadNote': _sounding_name(note['midi']),
                                 'leadPart': names[lead_index], 'backingTones': [NAMES[t] for t in tones],
                                 'reason': '只在一瞬间对上', 'intervals': sorted(harsh)})
                continue
            end_column = min(frames - 1, note['end'])
            end_tones, _end_bass, _end_single = _frame_tones(backing, end_column)
            moved = bool(end_tones) and pc in end_tones and set(end_tones) != set(tones)
            row = {
                'time': round(start_sec, 3),
                'endSec': round((note['end'] + 1) / frame_rate, 3),
                'durationSec': round(seconds, 3),
                'leadNote': _sounding_name(note['midi']),
                'leadPart': names[lead_index],
                'leadMidi': int(note['midi']),
                'backingTones': [NAMES[tone] for tone in tones],
                'backingBass': NAMES[bass] if bass is not None else None,
                'relation': 'single' if len(tones) == 1 else 'chord',
                'intervals': sorted(harsh),
                'resolved': moved,
            }
            if seconds >= SUSTAIN_SEC and not moved and not same_recording:
                row['_midSec'] = float(note['start'] + note['end']) / 2.0 / frame_rate
                conflicts.append(row)
            else:
                resolved.append(row)

        # A backing-map peak can be the lead's own overtone, but an independent
        # chord tone in the accompaniment must survive even when it forms a
        # whole-number interval with the lead. Only remove a phantom tone when
        # the same pitch class has no persistent own fundamental in the pitched
        # backing voices across the window. A real minor second (F4 over E4)
        # therefore stays a conflict; a shared E from a Rhodes chord is never
        # mistaken for the third partial of the lead's A.
        for row in conflicts + resolved:
            if row.get('resolved'):
                continue
            start = float(row['time'])
            end = float(row.get('endSec', start + row.get('durationSec', SUSTAIN_SEC)))
            if end - start < SUSTAIN_SEC:
                continue
            sampled_at = [start + (end - start) * fraction for fraction in (0.30, 0.50, 0.65)]
            replacements = []
            removed = []
            for tone_name in row['backingTones']:
                tone_pc = NAMES.index(tone_name)
                lead_pc = SHARP_NAMES.index(row['leadNote'][:-1])
                if (lead_pc - tone_pc) % 12 not in HARSH:
                    replacements.append(tone_name)
                    continue
                backing_own = False
                for index in pitched_back:
                    frames_here = part_frames[index]
                    seen = 0
                    for t0 in sampled_at:
                        centre = _poly_frame(t0)
                        low = max(0, centre - int(round(LEAD_LEVEL_SEC / poly_step)))
                        high = min(len(frames_here), centre + int(round(LEAD_LEVEL_SEC / poly_step)) + 1)
                        # Chord-tone fundamentals in a soft pad or decaying
                        # electric piano can be much quieter than the lead but
                        # are still real, independent pitches. A retained tone
                        # needs its own measured fundamental, not just energy
                        # at some overtone bin. Use the same practical roof as
                        # the harmonic owner detector and require it across
                        # the window, never single-frame noise.
                        counts = _fundamental_support(frames_here, low, high, BACKING_FUNDAMENTAL_FLOOR)
                        if any(midi % 12 == tone_pc and frames_on >= 0.30 * (high - low)
                               and frames_on >= 2 for midi, frames_on in counts.items()):
                            # An unrelated melodic note that happens to share
                            # the pitch class is still a real note. Do not cut
                            # a backing chord tone merely because it lies a
                            # whole-number ratio below/above the lead.
                            seen += 1
                    if seen >= max(1, int(np.ceil(len(sampled_at) * HARMONIC_SUPPORT))):
                        backing_own = True
                        break
                if backing_own:
                    replacements.append(tone_name)
                    continue
                explained = None
                for upper in range(60, 108):
                    if upper % 12 != tone_pc:
                        continue
                    owner = _harmonic_owner(upper, sampled_at, [lead_index])
                    if owner is None:
                        continue
                    explained = owner
                    break
                if explained is not None:
                    removed.append((tone_name, explained))
                else:
                    replacements.append(tone_name)
            if not removed:
                continue
            row['backingTones'] = replacements
            if not replacements:
                row['_drop'] = True
            row['removedHarmonicTones'] = [{'tone': name, **owner} for name, owner in removed]
            for name, owner in removed:
                excluded_harmonic.append({'time': row['time'], 'endSec': row.get('endSec'),
                                          'reportedTone': name, 'upperNote': owner.get('upperNote', name),
                                          'fundamentalNote': owner['fundamentalNote'],
                                          'harmonic': owner['harmonic'], 'part': owner['part'],
                                          'against': row['leadNote'],
                                          'evidence': '背景窄带混音把主奏泛音当作和弦音；独立基频图未见该音作为独立和声基频，已从判定中剔除，不是声部间冲突'})
            row['intervals'] = sorted({(SHARP_NAMES.index(row['leadNote'][:-1]) - NAMES.index(name)) % 12 for name in replacements} & HARSH)
        conflicts = [row for row in conflicts if not row.get('_drop')]
        resolved = [row for row in resolved if not row.get('_drop')]
    timings['harmony'] = round(time.perf_counter() - with_harmony, 2)

    # Harmony B: registered tones of different pitched parts that clash
    # repeatedly for a short time. Sustained clashes stay in the list above.
    with_poly = time.perf_counter()
    def _fundamentals(frames, time, with_strength=False):
        if not frames:
            return {} if with_strength else set()
        ix = min(len(frames) - 1, max(0, int(round(time / (POLY_HOP / float(POLY_RATE))))))
        notes = frames[ix]
        if not notes:
            return {} if with_strength else set()
        peak = max(strength for strength, _midi in notes)
        floor = max(RELATION_FLOOR, RELATION_REL * peak)
        if with_strength:
            found = {}
            for strength, midi in notes:
                if strength >= floor:
                    pc = midi % 12
                    found[pc] = max(found.get(pc, 0.0), float(strength))
            return found
        return {midi % 12 for strength, midi in notes if strength >= floor}
    pair_short = {}
    all_series = []
    sustained_spans = [(row['time'], row['endSec']) for row in conflicts]
    for index in part_profile:
        if index == lead_index:
            continue
        if not (lead_pitched and part_profile[index]['pitched']):
            pair_short[names[index]] = {'series': 0, 'occurrences': 0, 'isolated': 0,
                                         'skipped': 'not-melodic'}
            continue
        part_active = back_active_by_part[index]
        part_octave = back_octave_by_part[index]
        width = min(lead_active.shape[1], part_active.shape[1], len(poly_times))
        series, occurrences = ([], []) if same_recording else _layer_conflicts(
            lead_active[:, :width], part_active[:, :width], poly_times[:width],
            lead_octave[:, :width], part_octave[:, :width], exclude=sustained_spans,
        )
        for row in series:
            all_series.append({**row, 'leadPart': names[lead_index], 'backingPart': names[index]})
        pair_short[names[index]] = {
            'series': len(series),
            'occurrences': sum(row['count'] for row in series),
            'isolated': sum(1 for row in occurrences if not row.get('seriesCount')),
        }
    timings['polyphony'] = round(time.perf_counter() - with_poly, 2)
    all_series.sort(key=lambda row: row['time'])
    short_count = sum(row['count'] for row in all_series)

    # Each surviving musical sustained row states which supplied pitched parts
    # carry the backing fundamental and whether it is shared or foreign.
    for row in conflicts:
        mid_t = row.pop('_midSec')
        end_m = min(duration, row.get('endSec', mid_t + SUSTAIN_SEC))
        # The legacy energy envelope can outlast the actual pitched frames by
        # a fraction of a second. For attribution, read a pitched probe inside
        # the physical note, never only its decayed midpoint, where all real
        # fundamentals are already below the registration floor.
        note_span = max(end_m - float(row['time']), SUSTAIN_SEC)
        start_m = float(row['time'])
        for fraction in (0.5, 0.30, 0.20, 0.38, 0.12, 0.08):
            sample_t = start_m + note_span * fraction
            if _fundamentals(lead_frames, sample_t) and any(_fundamentals(part_frames[index], sample_t) for index in pitched_back):
                mid_t = sample_t
                break
        lead_here = _fundamentals(lead_frames, mid_t)
        back_here = set()
        contributors = {}
        evidence_times = {}
        for index in pitched_back:
            measured = _fundamentals(part_frames[index], mid_t, with_strength=True)
            pitch_classes = set(measured)
            back_here |= pitch_classes
            evidence_times[index] = mid_t
            for pc in pitch_classes:
                contributors.setdefault(SHARP_NAMES[pc], []).append({'part': names[index], 'strength': round(measured[pc], 3)})
        # Strongest carriers first; weak leakage stays visible at the end but
        # is never presented as the voice that holds the tone on its own.
        for tone, entries in contributors.items():
            peak = max(entry['strength'] for entry in entries)
            for entry in entries:
                entry['relative'] = round(entry['strength'] / peak, 3) if peak > 0 else 0.0
                entry['audible'] = bool(entry['strength'] >= 0.5 * peak or entry['strength'] >= 0.09)
            entries.sort(key=lambda entry: -entry['strength'])
        lead_pc = SHARP_NAMES.index(row['leadNote'][:-1])
        backing = [NAMES.index(name) for name in row['backingTones']]
        relations = []
        for tone in backing:
            relation = _describe_relation(lead_pc, [tone], lead_here, back_here)
            relation['backingTone'] = NAMES[tone]
            carriers = contributors.get(NAMES[tone], [])
            relation['backingParts'] = [entry['part'] for entry in carriers]
            relation['backingPartEvidence'] = carriers
            relations.append(relation)
        row['relations'] = relations
        row['backingParts'] = sorted({entry['part'] for names_here in contributors.values() for entry in names_here
                                      if entry['audible']}, key=lambda label: list(names).index(label))
        row['backingProbeSec'] = round(float(mid_t), 3)
        row['backingToneParts'] = {NAMES[tone]: [entry['part'] for entry in contributors.get(NAMES[tone], [])] for tone in backing}
        row['backingToneEvidence'] = {NAMES[tone]: contributors.get(NAMES[tone], []) for tone in backing}
        # "Shared" means the backing itself shows the lead's pitch class in
        # its measured fundamentals. A shared pitch class can still coexist
        # with another backing tone a minor second below the lead; that real
        # cross-voice tension is kept in crossVoiceTones, not hidden by the
        # shared-pitch-class classification.
        row['sharedWithOtherVoice'] = lead_pc in back_here
        row['leadPitches'] = sorted({SHARP_NAMES[pc] for pc in lead_here})
        row['backingPitches'] = sorted({SHARP_NAMES[pc] for pc in back_here})
        row['crossVoiceTones'] = sorted({SHARP_NAMES[tone] for tone in backing
                                          if tone in back_here and tone not in lead_here
                                          and (lead_pc - tone) % 12 in HARSH})
        row['innerChordTones'] = sorted({SHARP_NAMES[tone] for tone in backing if tone in lead_here})
        if row['sharedWithOtherVoice']:
            row['relationKind'] = 'sustained-shared-pitch-class'
        elif row['crossVoiceTones']:
            row['relationKind'] = 'sustained-cross-voice-tension'
        elif row['innerChordTones']:
            row['relationKind'] = 'sustained-inner-chord-or-colour'
        else:
            row['relationKind'] = 'sustained-unattributed-tone'

    flagged_flat = timing_rows[:80]
    ambiguous_flat = [dict(row, against=name)
                      for name, entry in timing.items() for row in entry.get('ambiguous', [])][:80]
    periodic_count = sum(1 for row in ambiguous_flat if row.get('reason') == 'periodic')
    weak_count = sum(1 for row in ambiguous_flat if row.get('reason') == 'weak-envelope')
    tie_count = sum(1 for row in ambiguous_flat if row.get('reason') == 'zero-lag-tie')
    if timing_rows:
        timing_note = f'有 {len(timing_rows)} 个 4 秒窗口两条线明确错开超过 {int(LAG_FLAG * 1000)} 毫秒'
    elif any(row.get('confidence') == 'high' for entry in timing.values() for row in entry.get('windows', [])):
        timing_note = '已明确测得的起音窗口没有明确错位'
    else:
        timing_note = '起音相关性证据不足，无法判断是否错位'
    low_count = sum(len(entry.get('ambiguous', [])) for entry in timing.values())
    if low_count:
        timing_note += f'；另有 {low_count} 个窗口置信度低（周期竞争 {periodic_count}、与零延迟难分 {tie_count}、包络弱 {weak_count}），未据此判错位'
    summary = {
        'sources': names,
        'lead': names[lead_index],
        'durationSec': round(duration, 2),
        'medianLagSec': next(iter(timing.values()))['medianLagSec'] if timing else None,
        'misalignedWindows': len(timing_rows),
        'uncertainWindows': low_count,
        'periodicAmbiguousWindows': periodic_count,
        'weakTimingWindows': weak_count,
        'tiedWithZeroWindows': tie_count,
        'conflicts': len(conflicts),
        'resolvedDissonance': len(resolved),
        'repeatedShortSeries': len(all_series),
        'repeatedShortOccurrences': short_count,
        'unknownStretches': unknown_frames,
        'harmonicCorrected': len(harmonic_evidence),
        'harmonicExcluded': len(excluded_harmonic),
        'timingByPart': {name: {'medianLagSec': row['medianLagSec'], 'flagged': len(row['flagged']),
                                'uncertain': len(row['ambiguous']), 'verdict': row['verdict'],
                                'role': part_profile[index]['role']}
                         for index, (name, row) in ((i, (n, timing[n])) for i, n in enumerate(names) if i != lead_index)},
        'melodicTimingOnly': sorted([names[index] for index, profile in part_profile.items() if index != lead_index and not profile['pitched']], key=lambda label: list(names).index(label)),
        'nonMelodicParts': sorted([names[index] for index, profile in part_profile.items() if not profile['pitched']], key=lambda label: list(names).index(label)),
        'harmonicParts': sorted([names[index] for index, profile in part_profile.items() if profile['pitched']], key=lambda label: list(names).index(label)),
    }
    for index, profile in part_profile.items():
        if index in timing and names[index] in summary['timingByPart']:
            summary['timingByPart'][names[index]]['role'] = 'backing' if profile['pitched'] else 'non-melodic'
    # Final role is determined after every part was examined for harmony use.
    for name, entry in summary['timingByPart'].items():
        if name in summary['nonMelodicParts']:
            entry['role'] = 'non-melodic'
    by_relation = {}
    for row in conflicts:
        kind = row.get('relationKind', 'unclassified')
        by_relation[kind] = by_relation.get(kind, 0) + 1
    summary['sustainedByRelation'] = by_relation
    limits = [
        '时间错位由起音包络相关性判定，只说明两条线是否错开，不判断是谁的问题。周期或切分让多个错位解释接近时只记为未定性，不计入错位；四个同起音窗口均报未定性时，不代表全曲已证实对所有节奏同步。',
        '持续报告按同时刻真实基频标出关系：crossVoiceTones 才是另一声部同时发声、且不在本方和弦基频中的跨声部张力；inner/chord 内音和共同音级不是新增声部间异音。sustained-inner-chord-or-colour 与 sustained-unattributed-tone 仍可能是同和弦内摩擦或证据不足，不等同于跨声部新冲突。每条声部关系都列出实际承载该基频的有音高声部（backingParts / backingToneParts）。',
        '反复短冲突针对不同声部之间反复出现的和弦音摩擦，单次经过音、倚音和同一时刻两轨共有的和弦音不算。反复短冲突的每次起止都在明细中，区间总长是首末跨度，不是整段持续发声。',
        '被识别为非旋律（多为鼓组）的声部只保留节奏比对，不当作有固定音高的和弦声部，其鼓键、鼓壳共振和镲片泛音不会成为异音证据。非旋律声部按基频稳定性、主导音集中度与噪声态自动判断，不依赖名称；有固定音高且稳定的钟琴、贝斯与合成声部仍参与和声。',
        '泛音校正：主奏旧窄带峰值若被同一窗口内更低的稳定基频（2 至 7 倍整数关系）解释，改按该真实基频判定，并把背景中相应的泛音残影剔除；反之若背景确为独立稳定高音，仍按和声报告。被改名的音与被剔除的泛音残影另列于 harmonicCorrections / excludedHarmonicTones，不属于冲突计数。',
        '多音检测只认可见到基频、足够强的音，并扣除强音的泛音；密集混响、过强打击乐、同音区重叠、长音叠加或很轻的经过音会降低可读性，未检出时不下结论。同一录音路径重复提交不构成两个独立声部，不计声部间冲突。',
        '未单独分轨的人声与伴奏混音不能作为独立声部。多于两条轨时只比较主声部与其余每一轨，其余各轨之间的相互冲突不在本次结论里；声部请逐轨提供并用 sources 的 label 命名，用 lead 指明主声部。',
    ]
    timings['total'] = round(time.perf_counter() - started, 2)
    return {
        'schema': SCHEMA,
        'sources': [{'label': name, 'path': path,
                     'role': 'lead' if index == lead_index else 'backing',
                     'pitched': bool(part_profile[index]['pitched']),
                     'scoredForHarmony': bool(part_profile[index]['scoredForHarmony'])}
                    for index, (name, path) in enumerate(zip(names, sources))],
        'lead': names[lead_index],
        'timing': {
            'reference': names[lead_index],
            'pairs': timing,
            'flaggedWindows': flagged_flat,
            'ambiguousWindows': ambiguous_flat,
            'note': timing_note,
            'uncertaintyReasons': {'periodic': periodic_count, 'zero-lag-tie': tie_count, 'weak-envelope': weak_count},
        },
        'parts': {profile['label']: dict(profile) for profile in part_profile.values()},
        'partRoles': {profile['label']: ('lead' if profile['role'] == 'lead' else ('harmony' if profile['pitched'] else 'non-melodic')) for profile in part_profile.values()},
        'harmonicCorrections': harmonic_evidence,
        'excludedHarmonicTones': excluded_harmonic,
        'conflicts': conflicts[:60],
        'resolvedDissonance': resolved[:40],
        'shortConflicts': all_series[:60],
        'shortConflictParts': pair_short,
        'summary': summary,
        'limits': limits,
        'timings': timings,
    }


def summarize(detail):
    summary = dict(detail['summary'])
    summary['timingNote'] = detail['timing']['note']
    summary['firstConflicts'] = detail['conflicts'][:6]
    summary['firstShortConflicts'] = detail['shortConflicts'][:6]
    summary['firstFlagged'] = detail['timing']['flaggedWindows'][:4]
    summary['firstAmbiguous'] = detail['timing'].get('ambiguousWindows', [])[:4]
    return summary
