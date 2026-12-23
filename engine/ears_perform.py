# -*- coding: utf-8 -*-
"""Playback check: does this audio play the notes the score asks for?

The score is the expectation, the audio is the measurement. Nothing here turns
an expectation into a measurement: a note counts as heard only when the signal
puts onset energy where the score says an attack is, and a pitch counts as
sounding only when the audio's own spectrum puts energy on that pitch.

Timing is followed sequentially: each score attack's played time is read from
its own onset in the audio, and the next attack is predicted from the local
speed of the attacks already confirmed on time. A take that runs uniformly
faster or slower, or gradually changes speed (drift), is therefore expected
where it actually is; only an attack that leaves that line is called late,
early or absent.

Pitch is checked at a heard attack's own measured time, against narrow-band
energy at each expected note's own key, so a chord tone that is absent or
replaced is named, and a tone moved to another octave is named too.

Everything the audio cannot support (a quiet passage, a note too short to be a
chord tone, a mixed mixdown that cannot separate parts, a drum piece whose
timbre overlaps another) is reported as unknown or unsupported with the reason,
never counted as a mistake. Every authored track reports its raw, covered and
unsupported entries and why; nothing is silently dropped.
"""

from __future__ import annotations

import json
import math
import os
import re
import time

import numpy as np

import ears_beats
import ears_harmony

SCHEMA = 'anyaudio-perform-v1'
FLUX_LATENCY = 1024 / 2.0 / 22050.0
GROUP_SEC = 0.07
ON_TIME_SEC = 0.06
EXTRA_GAP_SEC = 0.09
EXTRA_SEARCH_SEC = 0.235
EXTRA_ENERGY_DB = 6.0     # a real new hit lifts broadband energy at least this much
PITCH_WINDOW = (0.06, 0.26)
PITCH_REL = 0.35
PITCH_EXTRA = 0.70
NOTE_PRESENT = 0.45
NOTE_SAME_PC = 0.55
REQUIRED_LEVEL_SEC = 0.15
FLOAT_TOLERANCE = 1e-6

# Actual fundamental observation for single melodic notes. The wide range is
# needed for instruments that sound below their written key (bass guitar).
FUND_RATE = 22050
FUND_PITCHES = np.arange(24, 109)
FUND_WEIGHTS = np.array([1.0, 0.8, 0.65, 0.5, 0.4, 0.3, 0.22, 0.16, 0.12, 0.09], np.float64)
FUND_WIN = 4096
FUND_NFFT = 16384
FUND_HOP = 512
FUND_BLOCK = 64
FUND_GATE = 0.16
FUND_FLOOR = 0.006
FUND_REL = 0.13
FUND_LEAK = int(np.ceil(2.0 * FUND_NFFT / FUND_WIN)) + 1
FUND_MIN_STRENGTH = 0.06
FUND_DOMINANCE = 1.35
FUND_PARENT_RATIO = 0.12
FUND_TONE_NFFT = 32768
FUND_TONE_RATIO = 0.012
FUND_TONE_SNR = 5.0
# A subharmonic must be a real root, not leakage or a neighbouring note's tail:
# it has to carry a meaningful share of its own upper octave's peak.
FUND_LOWER_REL = 0.08
FUND_SUSPECT_RATIO = 0.001
FUND_SUSPECT_SNR = 2.5
FUND_PEAK_ALIGN_REL = 0.015
FUND_PEAK_ALIGN_HZ = 0.8
FUND_NEXT_GUARD = 0.015
FUND_SHORT_SEC = 0.30
FUND_MIN_WINDOW = 0.045
FUND_MIN_LONG_WINDOW = 0.16
ABPL_SOURCE = 'ample-bass-p-lite'
ABPL_DEFAULT_PRESETS = {'', 'default', '默认', '默认预设'}
SOURCE_KEYS = ('source', 'sourceKind', 'preset', 'presetName', 'instrument', 'program', 'bank', 'fallback', 'vst3Fallback', 'font')

NOTE_BASE = {'c': 0, 'd': 2, 'e': 4, 'f': 5, 'g': 7, 'a': 9, 'b': 11}
ACCIDENTAL = {'#': 1, 's': 1, '♯': 1, 'b': -1, '♭': -1, '': 0}
PC_NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B']
DRUM_MAP = {
    'kick': 36, 'kick-soft': 35, 'snare': 38, 'snare-rim': 37, 'clap': 39,
    'hat-closed': 42, 'hat-pedal': 44, 'hat-open': 46, 'crash': 49, 'ride': 51,
    'tom-low': 41, 'tom-mid': 45, 'tom-high': 48, 'tom-floor': 43,
    'cowbell': 56, 'tambourine': 54, 'shaker': 70, 'taiko': 41, 'low-drum': 36,
    'gong': 52, 'chinese-cymbal': 52, 'ride-bell': 53, 'triangle': 81,
}
DRUM_FAMILY_NAMES = {
    'low': '低频鼓（底鼓、通鼓）', 'snare': '军鼓', 'metal': '金属镲片（踩镲、吊镲、叮叮镲）', 'other': '其他打击乐',
}
DRUM_FAMILIES = {
    'low': {35, 36, 41, 43, 45, 47, 48},
    'snare': {37, 38, 39, 40},
    'metal': {42, 44, 46, 49, 51, 52, 53, 54, 55, 56, 57, 59, 70, 81},
}
NOTE_RE = re.compile(r'^([a-gA-G])([#bs♯♭]?)(-?\d+)$')


def _note_name(midi):
    return f'{PC_NAMES[int(midi) % 12]}{int(midi) // 12 - 1}'


def _is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def parse_pitch(value):
    """One melodic pitch: MIDI number or note name (D3, F#4, Bb2)."""
    if _is_number(value):
        rounded = int(round(float(value)))
        return rounded if 0 <= rounded <= 127 else None
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            number = float(text)
        except ValueError:
            number = None
        if number is not None and math.isfinite(number) and 0 <= number <= 127:
            return int(round(number))
        match = NOTE_RE.match(text)
        if match:
            semitone = NOTE_BASE[match.group(1).lower()] + ACCIDENTAL[match.group(2)]
            midi = (int(match.group(3)) + 1) * 12 + semitone
            return midi if 0 <= midi <= 127 else None
    return None


def parse_drum(value):
    """One drum key: a name from the project's GM drum map, or its MIDI key."""
    if _is_number(value):
        key = int(round(float(value)))
        return key if 0 <= key <= 127 else None
    if isinstance(value, str):
        text = value.strip().lower()
        text = re.sub(r'[\s_]+', '-', text)
        if text in DRUM_MAP:
            return DRUM_MAP[text]
        try:
            number = float(text)
        except ValueError:
            return None
        if math.isfinite(number):
            key = int(round(number))
            return key if 0 <= key <= 127 else None
    return None


def drum_family(key):
    for family, keys in DRUM_FAMILIES.items():
        if int(key) in keys:
            return family
    return 'other'


def drum_label(key):
    for name, mapped in DRUM_MAP.items():
        if mapped == int(key):
            return name
    return f'GM鼓键{int(key)}'


def _pick(row, names):
    for name in names:
        if isinstance(row, dict) and name in row and row[name] is not None:
            return row[name]
    return None


def _file_sha256(path):
    try:
        import hashlib
        digest = hashlib.sha256()
        with open(path, 'rb') as handle:
            for chunk in iter(lambda: handle.read(1 << 20), b''):
                digest.update(chunk)
        return digest.hexdigest()
    except OSError:
        return None


def _entry_fields(entry):
    if isinstance(entry, (list, tuple)):
        if len(entry) < 3:
            return None
        start, length, pitch = entry[0], entry[1], entry[2]
        velocity = entry[3] if len(entry) > 3 else None
    elif isinstance(entry, dict):
        start = _pick(entry, ('t', 'start', 'time'))
        length = _pick(entry, ('d', 'dur', 'duration'))
        pitch = _pick(entry, ('p', 'pitch', 'n', 'note', 'midi'))
        velocity = _pick(entry, ('v', 'velocity'))
    else:
        return None
    return start, length, pitch, velocity


def _new_report(name, kind):
    return {'name': name, 'kind': kind, 'raw': 0, 'covered': 0, 'unsupported': 0,
            'outOfRange': 0, 'coveredNotes': 0, 'notes': 0, 'unsupportedReasons': {},
            'verdicts': {}, 'pitch': None, 'drum': None, 'note': None}


def _source_info(track):
    """Identity of the sound source, kept as declared (never inferred from audio)."""
    info = {}
    for key in SOURCE_KEYS:
        value = track.get(key)
        if isinstance(value, str):
            value = value.strip()
            if value:
                info[key] = value
        elif isinstance(value, bool):
            if key in ('fallback', 'vst3Fallback'):
                info[key] = value
        elif isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value)):
            info[key] = value
        elif key == 'instrument' and isinstance(value, dict):
            picked = {name: value[name] for name in ('name', 'program', 'bank', 'presetName') if name in value}
            if picked:
                info[key] = picked
    return info


def _is_abpl_default(info):
    """Only the built-in ABPL id with its default preset carries the known convention."""
    if str(info.get('source') or '').strip().lower() != ABPL_SOURCE:
        return False
    if str(info.get('sourceKind') or '').strip().lower() not in ('', 'vst3'):
        return False
    if info.get('fallback') is True or info.get('vst3Fallback') is True:
        return False
    preset = info.get('preset') if info.get('preset') not in (None, '') else info.get('presetName')
    return str(preset or '').strip().casefold() in {name.casefold() for name in ABPL_DEFAULT_PRESETS}


def _expand_track(name, raw_notes, drums=False):
    """Parse one authored track; count every entry and say what was skipped."""
    report = _new_report(name, 'drums' if drums else 'melodic')
    notes = []
    if not isinstance(raw_notes, (list, tuple)):
        report['unsupported'] = 1
        report['unsupportedReasons']['notes 不是数组'] = 1
        return notes, report
    report['raw'] = len(raw_notes)
    reasons = report['unsupportedReasons']

    def reject(reason):
        report['unsupported'] += 1
        reasons[reason] = reasons.get(reason, 0) + 1

    for index, entry in enumerate(raw_notes):
        fields = _entry_fields(entry)
        if fields is None:
            reject('条目不是音符数组或对象')
            continue
        start, length, pitch, velocity = fields
        if not _is_number(start) or not _is_number(length):
            reject('开始时间或时值不是有效数字')
            continue
        start = float(start)
        length = float(length)
        if start < -FLOAT_TOLERANCE or length <= 0:
            reject('开始时间早于 0' if start < -FLOAT_TOLERANCE else '时值不大于 0')
            continue
        velocity = float(velocity) if _is_number(velocity) else 80.0
        if pitch is None:
            reject('缺少音高' if not drums else '缺少鼓件')
            continue
        if isinstance(pitch, (list, tuple)):
            values = list(pitch)
            if not values:
                reject('多音数组为空')
                continue
            parsed = []
            bad = False
            for value in values:
                key = parse_drum(value) if drums else parse_pitch(value)
                if key is None:
                    bad = True
                    break
                parsed.append(key)
            if bad:
                reject('多音数组里有无法识别的鼓件名' if drums else '多音数组里有无法识别的音高')
                continue
            for key in parsed:
                notes.append({'t': start, 'dur': length, 'midi': key, 'vel': velocity, 'track': name, 'entry': index})
            report['covered'] += 1
            report['coveredNotes'] += len(parsed)
        else:
            key = parse_drum(pitch) if drums else parse_pitch(pitch)
            if key is None:
                reject('鼓件名不在内置鼓组表里' if drums else '音高不是 MIDI 数字或音名')
                continue
            notes.append({'t': start, 'dur': length, 'midi': key, 'vel': velocity, 'track': name, 'entry': index})
            report['covered'] += 1
            report['coveredNotes'] += 1
    notes.sort(key=lambda row: row['t'])
    report['notes'] = len(notes)
    report['verdicts'] = {'heard': 0, 'late': 0, 'early': 0, 'missing': 0, 'unknown': 0}
    return notes, report


def load_score(path, track_names=None):
    """Read a project score, an exported audit score, or an ears roll score.

    Shapes read through one parser:
    * a project score (`tracks` of `[start, dur, pitch, velocity]` or note
      objects); pitch may be a number, a note name, an array (chord), or a drum
      name on a drum track; a drum track also accepts GM key numbers;
    * an exported audit score (`kind: anyaudio-score-file-v1`) with packed rows;
    * the ears' own roll score (`notes` of `{start, dur, midi}`).
    Every authored track is kept in the ledger. Unsupported entries are counted
    with the reason and never become notes; a track with no readable entry is
    still reported instead of vanishing.
    """
    name = os.path.basename(path)
    with open(path, 'r', encoding='utf-8') as handle:
        doc = json.load(handle)
    if not isinstance(doc, dict):
        raise ValueError(f'谱面文件不是 JSON 对象：{name}')
    wanted = list(track_names) if track_names else None
    warnings = []
    ledger = []
    tracks = []
    raw_tracks = doc.get('tracks') or []
    available = []
    for index, track in enumerate(raw_tracks):
        if not isinstance(track, dict):
            continue
        track_name = str(track.get('name') or f'轨道{index + 1}')
        available.append(track_name)
        drums = track.get('drums') is True or track.get('kit') is True
        if wanted is not None and track_name not in wanted:
            continue
        notes, report = _expand_track(track_name, track.get('notes') or [], drums=drums)
        origin = _source_info(track)
        report.update(origin)
        report['abplDefault'] = _is_abpl_default(origin)
        if wanted is not None and track_name in wanted:
            wanted.remove(track_name)
        ledger.append(report)
        tracks.append({'name': track_name, 'notes': notes, 'report': report, 'origin': origin})
    if not raw_tracks:
        roll = doc.get('notes')
        if isinstance(roll, list) and roll and isinstance(roll[0], dict):
            report = _new_report(str(doc.get('source') or '旋律'), 'melodic')
            report['raw'] = len(roll)
            notes = []
            reasons = report['unsupportedReasons']
            for row in roll:
                start = row.get('start', row.get('t'))
                length = row.get('dur', row.get('duration'))
                midi_value = row.get('midi', row.get('pitch'))
                midi = parse_pitch(midi_value) if midi_value is not None else None
                if _is_number(start) and _is_number(length) and float(length) > 0 and float(start) >= 0 and midi is not None:
                    notes.append({'t': float(start), 'dur': float(length), 'midi': midi,
                                  'vel': float(row.get('velocity') or row.get('vel') or 80.0),
                                  'track': report['name'], 'entry': len(notes)})
                    report['covered'] += 1
                    report['coveredNotes'] += 1
                else:
                    report['unsupported'] += 1
                    reasons['条目缺少有效的时间、时值或音高'] = reasons.get('条目缺少有效的时间、时值或音高', 0) + 1
            notes.sort(key=lambda row: row['t'])
            report['notes'] = len(notes)
            report['verdicts'] = {'heard': 0, 'late': 0, 'early': 0, 'missing': 0, 'unknown': 0}
            ledger.append(report)
            tracks.append({'name': report['name'], 'notes': notes, 'report': report})
    if wanted:
        # A requested name that is not in the score at all is a wrong selection,
        # not something to silently skip; say what the score does contain.
        raise ValueError(f'谱面里没有这些轨道：{", ".join(wanted)}（现有：{", ".join(available)}）')
    active = [track for track in tracks if track['notes']]
    if not active:
        if not ledger:
            raise ValueError(f'谱面里没有可读的音符（支持工程的 .score.json、核查谱面和耳朵的 roll score）：{name}')
        detail = '；'.join(
            f"{report['name']}：原始 {report['raw']} 项，可用 0 项"
            + ('（' + '、'.join(f'{reason}×{count}' for reason, count in report['unsupportedReasons'].items()) + '）' if report['unsupportedReasons'] else '')
            for report in ledger)
        raise ValueError(f'谱面里没有可读的音符：{detail}')
    for report in ledger:
        if not report['notes']:
            report['note'] = '这一轨没有可用的音符，不参与核对'
            warnings.append(f"轨道「{report['name']}」原始 {report['raw']} 项，但没有可用的音符："
                            + '、'.join(f'{reason}×{count}' for reason, count in report['unsupportedReasons'].items()) + '。')
        elif report['unsupported']:
            warnings.append(f"轨道「{report['name']}」有 {report['unsupported']} 项未支持："
                            + '、'.join(f'{reason}×{count}' for reason, count in report['unsupportedReasons'].items())
                            + f'；已核对其余 {report["covered"]} 项（{report["coveredNotes"]} 个音）。')
    return {'title': str(doc.get('title') or name), 'path': path, 'tracks': tracks,
            'ledger': ledger, 'warnings': warnings}


def attacks_of(tracks, group=GROUP_SEC):
    """Every moment the score starts one or more notes, with the whole chord."""
    rows = []
    for track in tracks:
        for note in track['notes']:
            rows.append((note['t'], note['track'], note))
    rows.sort(key=lambda row: row[0])
    attacks = []
    for start, track_name, note in rows:
        if attacks and start - attacks[-1]['t'] <= group:
            attacks[-1]['notes'].append(note)
            attacks[-1]['tracks'].add(track_name)
        else:
            attacks.append({'t': start, 'notes': [note], 'tracks': {track_name}})
    for attack in attacks:
        attack['tracks'] = sorted(attack['tracks'])
        attack['pcs'] = sorted({note['midi'] % 12 for note in attack['notes']})
        attack['midi'] = sorted({note['midi'] for note in attack['notes']})
    return attacks


def _flux_for(samples):
    """Onset envelope plus the delay between a frame index and the sound it holds."""
    flux, fps = ears_beats.onset_strength(samples)
    return np.asarray(flux, np.float64), float(fps), FLUX_LATENCY


def _onset_peaks(flux, fps, gap=0.035):
    """Real rises of the onset envelope as {t, foot, v} (time of the rise foot).

    Local maxima above a data-driven gate are thinned so one physical attack is
    one peak; the foot walks back down the rise to where the energy starts.
    """
    # Every local maximum of the envelope is a candidate. Nearby candidates are
    # thinned by keeping the STRONGEST inside a short window, never merely the
    # first: a tiny pre-bump just before a real attack must not suppress it.
    candidates = []
    index = 1
    while index + 1 < len(flux):
        value = flux[index]
        if value > 0.2 and value >= flux[index - 1] and value >= flux[index + 1]:
            candidates.append(index)
        index += 1
    if not candidates:
        return []
    strengths = np.array([flux[i] for i in candidates], np.float64)
    gate = max(0.8, 0.18 * float(np.percentile(strengths, 80)))
    span = max(1, int(round(gap * fps)))
    kept = []
    for i, value in zip(candidates, strengths):
        if value < gate:
            continue
        # Keep this candidate only if nothing stronger sits within the window.
        lo = max(0, int(np.searchsorted(candidates, i - span)))
        hi = int(np.searchsorted(candidates, i + span, side='right'))
        rival = strengths[lo:hi]
        if rival.size and float(rival.max()) > value:
            continue
        if kept and kept[-1][1] >= float(i) - span and kept[-1][0] < value:
            kept[-1] = (float(value), float(i))
        elif not kept or kept[-1][1] < float(i) - span:
            kept.append((float(value), float(i)))
    peaks = []
    for value, i in kept:
        i = int(i)
        foot = i
        while foot > 0 and flux[foot - 1] > 0.35 * value:
            foot -= 1
        peaks.append({'t': foot / fps + FLUX_LATENCY, 'peakT': i / fps + FLUX_LATENCY, 'v': float(value)})
    return peaks


def _level_at(samples, time_value, half=0.25):
    """Short RMS level around a time, in dBFS. Used to refuse to judge a fade-in."""
    rate = float(ears_beats.SR)
    low = max(0, int((time_value - half) * rate))
    high = min(len(samples), int((time_value + half) * rate))
    if high <= low:
        return -120.0
    block = np.asarray(samples[low:high], np.float32)
    return 20.0 * float(np.log10(max(1e-9, float(np.sqrt(np.mean(block ** 2))))))


def _score_interval(onsets):
    """The score's own note spacing, when it has one."""
    if len(onsets) < 4:
        return None, 0.0
    gaps = np.diff(np.asarray(onsets, np.float64))
    median = float(np.median(gaps))
    if median <= 0:
        return None, 0.0
    positive = gaps[gaps > 0.02]
    spread = float(np.median(np.abs(positive - median))) if len(positive) else 0.0
    return median, spread / median


def _theil_sen(points):
    """Robust slope and intercept of (x, y) points; x span must be positive."""
    xs = np.array([pair[0] for pair in points], np.float64)
    ys = np.array([pair[1] for pair in points], np.float64)
    if len(xs) < 2:
        return 1.0, 0.0
    slopes = []
    for a in range(len(xs) - 1):
        for b in range(a + 1, len(xs)):
            if xs[b] - xs[a] >= 0.3:
                slopes.append((ys[b] - ys[a]) / (xs[b] - xs[a]))
    slope = float(np.median(slopes)) if slopes else 1.0
    intercept = float(np.median(ys - slope * xs))
    return slope, intercept


def _track_timing(attacks, peaks, samples, duration):
    """Measure how the take keeps time against the score, without snowballing.

    First pass: locate each score attack's own nearest clear peak with no
    prediction at all, then fit a straight line through those pairs with a
    robust estimator (Theil-Sen, median of pairwise slopes). A steady take,
    a uniform shift or a uniform speed difference is described by that line.

    The residuals of that line say whether the tempo is actually changing:
    if the early, middle and late thirds of the take sit at clearly different
    offsets, the take is drifting and the sequential local tracker below is
    used, which follows a curving path. Otherwise the measured line is the
    reference and never moves with a single misplaced or missing attack.
    """
    rows_sorted = sorted(range(len(attacks)), key=lambda i: float(attacks[i]['t']))
    score_times = np.array([float(attacks[i]['t']) for i in rows_sorted], np.float64)
    if len(score_times) == 0:
        return {'rows': [], 'used': set(), 'confirmed': [], 'timingMode': 'align', 'ratio': 1.0,
                'driftPerMinute': 0.0, 'offset': 0.0, 'note': '', 'slopeFirst': 1.0, 'slopeLast': 1.0}
    # First-pass direct reading: nearest usable peak within a tolerance scaled by
    # the local score gap, with no dependence on the previous measurement.
    pairs = []
    for index in range(len(score_times)):
        own = float(score_times[index])
        if index > 0:
            gap = own - float(score_times[index - 1])
        elif len(score_times) > 1:
            gap = float(score_times[index + 1]) - own
        else:
            gap = 1.0
        tol = min(0.16, max(0.07, gap * 0.40))
        best = None
        for peak in peaks:
            distance = abs(peak['t'] - own)
            if distance <= tol and (best is None or distance < best[0]):
                best = (distance, peak['t'], peak['v'])
        if best is not None:
            pairs.append((own, best[1]))
    if len(pairs) < 5:
        return _track_timing_sequential(attacks, peaks, samples, duration)
    slope, intercept = _theil_sen(pairs)
    # Anchor: the median residual of all first-pass pairs.
    xs = np.array([pair[0] for pair in pairs], np.float64)
    ys = np.array([pair[1] for pair in pairs], np.float64)
    intercept = float(np.median(ys - slope * xs))
    residuals = ys - (intercept + slope * xs)
    # Polish on the inliers: a Theil-Sen median over quantised peaks can sit a
    # few percent short when peaks fall on a shared frame grid. Least squares on
    # the points that fit the robust line removes that bias.
    raw_spread = float(np.median(np.abs(residuals))) or 0.012
    inliers = np.abs(residuals) <= max(0.035, 4.0 * raw_spread)
    # Fixed-tolerance share: how many first-pass pairs actually sit on the line
    # within ordinary onset scatter. A wide adaptive window would hide a bad fit.
    inlier_share = float(np.mean(np.abs(residuals) <= 0.045))
    if int(inliers.sum()) >= 4:
        slope, intercept = np.polyfit(xs[inliers], ys[inliers], 1)
        slope, intercept = float(slope), float(intercept)
        residuals = ys - (intercept + slope * xs)
    # Curvature test: thirds of the residual series. A straight (steady or
    # uniformly speed-changed) take keeps the same median residual throughout;
    # a gradually drifting take bends away from any single straight line. If
    # the first-pass nearest-peak pairing itself fits a straight line poorly
    # (wide scatter, many out-of-line pairs) the take is not steady: follow it
    # attack by attack instead of forcing it onto a line that does not fit.
    third = max(3, len(residuals) // 3)
    early = float(np.median(residuals[:third]))
    late = float(np.median(residuals[-third:]))
    centre = float(np.median(residuals[third:-third])) if len(residuals) > 2 * third else float(np.median(residuals))
    bent = max(early, centre, late) - min(early, centre, late)
    if len(pairs) >= 10 and (bent >= 0.045 or inlier_share < 0.6):
        return _track_timing_sequential(attacks, peaks, samples, duration)

    # Straight-line take: judge every attack against the robust measured line.
    # Peaks may be used once; an attack with its own clear peak gets a reading
    # at its own measured rise, others are looked up wider then called absent.
    used = set()
    rows = []
    confirmed = []
    n = len(attacks)
    order = list(rows_sorted)
    for position, index in enumerate(order):
        attack = attacks[index]
        own = float(score_times[position])
        if position > 0:
            gap = own - float(score_times[position - 1])
        elif n > 1:
            gap = float(score_times[1]) - own
        else:
            gap = 1.0
        predicted = float(intercept + slope * own)
        near_tol = min(0.16, max(0.07, gap * 0.36))
        wide_tol = min(0.235, max(0.07, gap * 0.50))
        outcome = {'attack': attack, 'expected': float(predicted), 'measured': None, 'peak': 0.0}
        found = None
        for peak_index, peak in enumerate(peaks):
            if peak_index in used:
                continue
            distance = abs(peak['t'] - predicted)
            if distance <= near_tol and (found is None or distance < found[0]):
                found = (distance, peak_index, peak)
        if found is not None:
            distance, peak_index, peak = found
            used.add(peak_index)
            measured = float(peak['t'])
            outcome.update({'measured': measured, 'peak': float(peak['v'])})
            error = measured - predicted
            if abs(error) <= ON_TIME_SEC:
                outcome['verdict'] = 'heard'
                confirmed.append((own, measured))
            else:
                outcome['verdict'] = 'late' if error > 0 else 'early'
            rows.append((index, outcome))
            continue
        found_wide = None
        for peak_index, peak in enumerate(peaks):
            if peak_index in used:
                continue
            distance = abs(peak['t'] - predicted)
            if distance <= wide_tol and (found_wide is None or distance < found_wide[0]):
                found_wide = (distance, peak_index, peak)
        if found_wide is not None:
            distance, peak_index, peak = found_wide
            used.add(peak_index)
            outcome.update({'measured': float(peak['t']), 'peak': float(peak['v']),
                            'verdict': 'late' if peak['t'] - predicted > 0 else 'early'})
            rows.append((index, outcome))
            continue
        if own <= 0.035:
            outcome['verdict'] = 'unknown'
            outcome['reason'] = 'start'
        elif _level_at(samples, own) < _median_level(samples) - 12.0:
            outcome['verdict'] = 'unknown'
            outcome['reason'] = 'quiet'
        else:
            # A sustained texture (pad, strings, swelling synth) holds its level
            # across a chord change instead of re-striking it. No onset peak and
            # no real energy lift there is "cannot confirm a new attack", not a
            # dropped note; keep missing only when the sound itself is not there
            # or the level fell away.
            rise = _energy_jump(samples, own)
            if _level_at(samples, own) >= _median_level(samples) - 8.0 and (rise is None or rise < 2.5):
                outcome['verdict'] = 'unknown'
                outcome['reason'] = 'sustained'
            else:
                outcome['verdict'] = 'missing'
        rows.append((index, outcome))
    rows.sort(key=lambda pair: pair[0])
    ordered_rows = [row for _index, row in rows]
    # Characterise the straight line: uniform speed difference or steady offset.
    changing = False
    timing_mode = 'align'
    ratio_value = 1.0
    drift_per_minute = 0.0
    note = ''
    if abs(slope - 1.0) >= 0.015:
        timing_mode = 'tempo'
        ratio_value = round(float(slope), 4)
        note = (f'整段速度约为谱面的 {slope:.3f} 倍'
                + (f'（实测每音 {1.0 / slope * 1000:.0f} 毫秒对应谱面 1 秒）' if slope > 0 else '')
                + f'，约 {(slope - 1.0) * 60.0:+.3f} 秒/分钟；已按这个速度换算，起点相差 {intercept * 1000:+.0f} 毫秒。')
    offset = float(np.median(ys - xs)) if abs(slope - 1.0) < 0.015 else float(intercept)
    return {'rows': ordered_rows, 'used': used, 'confirmed': confirmed,
            'timingMode': timing_mode, 'ratio': float(ratio_value),
            'driftPerMinute': float(drift_per_minute), 'offset': float(offset),
            'note': note, 'slopeFirst': float(slope), 'slopeLast': float(slope)}


def _track_timing_sequential(attacks, peaks, samples, duration):
    """Follow the take in score order and measure each attack at its own rise.

    State is the last attack confirmed on time plus the local speed estimated
    from recently confirmed attacks (never from the attack being judged, so a
    single displaced attack cannot drag the line onto itself). A gradual drift
    is absorbed because the prediction follows the measured local speed; a
    dropped attack leaves no reading and is not confirmed; an added hit is never
    assigned to a score attack.
    """
    gaps = []
    score_times = [float(attack['t']) for attack in attacks]
    for index, own in enumerate(score_times):
        options = []
        if index > 0:
            options.append(own - score_times[index - 1])
        if index + 1 < len(score_times):
            options.append(score_times[index + 1] - own)
        gaps.append(min(options) if options else 1.0)

    used = set()
    confirmed = []          # (score_t, measured_t) on-time attacks in order
    rows = []               # per attack measurement outcome
    # Seed: the first attack that a clear peak sits near its score time. Attack
    # 0 at the very start may have no rise before it; that is reported unknown.
    median_peak = float(np.median([peak['v'] for peak in peaks])) if peaks else 1.0
    # A low drum has a much softer spectral-flux onset than a snare or metal
    # hit at the same level, so the floor is a share of the typical peak wide
    # enough to keep it; the strongest-in-window thinning already removed the
    # tiny pre-bumps that are part of another attack's rise.
    strength_floor = max(0.8, 0.22 * median_peak)

    def nearby(prediction, tolerance):
        best = None
        for index, peak in enumerate(peaks):
            if index in used or peak['v'] < strength_floor:
                continue
            distance = abs(peak['t'] - prediction)
            if distance <= tolerance and (best is None or distance < best[0]):
                best = (distance, index, peak)
        return best

    # A local speed estimate from confirmed (score_t, measured_t) pairs uses a
    # median of short-baseline slopes, then the prediction extends one interval
    # at a time. It is never estimated from the attack being judged.

    local_speed = 1.0
    for index, attack in enumerate(attacks):
        own = score_times[index]
        gap = gaps[index]
        near_tol = min(0.16, max(0.07, gap * 0.36))
        wide_tol = min(0.235, max(0.07, gap * 0.50))
        if confirmed:
            # Local speed from the confirmed attacks of the recent few seconds,
            # including the last one before that span so the baseline covers it.
            tail = [pair for pair in confirmed[-14:] if own - pair[0] <= 8.5]
            if len(tail) >= 4:
                older = [pair for pair in confirmed if pair[0] < own - 8.5]
                if older:
                    tail = [older[-1]] + tail
                local_speed, _ = _theil_sen(tail)
            elif len(confirmed) >= 3:
                local_speed, _ = _theil_sen(confirmed[-min(6, len(confirmed)):])
            last_score, last_measured = confirmed[-1]
            predicted = last_measured + local_speed * (own - last_score)
        else:
            predicted = own
        outcome = {'attack': attack, 'expected': float(predicted), 'measured': None, 'peak': 0.0}
        found = nearby(predicted, near_tol)
        if found is not None:
            distance, peak_index, peak = found
            used.add(peak_index)
            measured = peak['t']
            outcome.update({'measured': float(measured), 'peak': float(peak['v'])})
            error = measured - predicted
            if abs(error) <= ON_TIME_SEC:
                outcome['verdict'] = 'heard'
                confirmed.append((own, float(measured)))
            else:
                outcome['verdict'] = 'late' if error > 0 else 'early'
                # A displaced attack is a measured reading of this attack, but
                # it must not drag the line: it does not join the confirmed set.
            rows.append(outcome)
            continue
        # Not found near the predicted place: is it clearly displaced but still
        # this attack's own onset (inside the gap to its neighbours)?
        found_wide = None if not confirmed else nearby(predicted, wide_tol)
        if found_wide is not None:
            distance, peak_index, peak = found_wide
            used.add(peak_index)
            outcome.update({'measured': float(peak['t']), 'peak': float(peak['v']),
                            'verdict': 'late' if peak['t'] - predicted > 0 else 'early'})
            rows.append(outcome)
            continue
        # No peak: absent, or too close to the start / too quiet to judge.
        if own <= 0.035:
            outcome['verdict'] = 'unknown'
            outcome['reason'] = 'start'
        elif _level_at(samples, own) < _median_level(samples) - 12.0:
            outcome['verdict'] = 'unknown'
            outcome['reason'] = 'quiet'
        else:
            outcome['verdict'] = 'missing'
        rows.append(outcome)

    # Local speed over the whole take and its change from start to end describe
    # uniform tempo differences and gradual drift.
    overall_speed, overall_intercept = _theil_sen(confirmed) if len(confirmed) >= 2 else (1.0, 0.0)
    slope_first = slope_last = overall_speed
    if len(confirmed) >= 10:
        third = max(4, len(confirmed) // 3)
        slope_first, _ = _theil_sen(confirmed[:third])
        slope_last, _ = _theil_sen(confirmed[-third:])
    changing = len(confirmed) >= 10 and abs(slope_last - slope_first) >= 0.02

    if changing:
        timing_mode = 'drift'
        # Average speed over the take and how it changes: the played interval
        # ratio goes from slope_first to slope_last across the piece. Drift is
        # expressed as the change of the played-minus-score offset over time
        # at the average crossing rate, in seconds per minute of audio.
        ratio_value = round(float(overall_speed), 4)
        xs = np.array([pair[0] for pair in confirmed], np.float64)
        ys = np.array([pair[1] - pair[0] for pair in confirmed], np.float64)
        slope_res = float(np.polyfit(xs, ys, 1)[0]) if len(xs) >= 4 else 0.0
        drift_per_minute = round(slope_res * 60.0 * float(overall_speed), 3)
        first_offset = float(np.median(np.polyfit(xs[:max(4, len(xs) // 4)], ys[:max(4, len(xs) // 4)], 1)[1] +
                                         (np.polyfit(xs[:max(4, len(xs) // 4)], ys[:max(4, len(xs) // 4)], 1)[0]) * xs[:max(4, len(xs) // 4)])) if len(xs) >= 8 else (float(ys[0]) if len(ys) else 0.0)
        offset = round(first_offset, 3)
        timing_note = (f'这一遍在逐渐变速：按 {len(confirmed)} 处实测起音看，前段每拍约为谱面的 {slope_first:.3f} 倍，后段约 {slope_last:.3f} 倍，'
                       f'整段平均约 {overall_speed:.3f} 倍；实测偏移平均每分约变化 {drift_per_minute:+.3f} 秒（相对谱面速率）。'
                       '迟到或抢拍是与邻近实测起音比较，渐变本身不算错音或漏奏。')
    elif abs(overall_speed - 1.0) >= 0.015 and len(confirmed) >= 6:
        timing_mode = 'tempo'
        ratio_value = round(float(overall_speed), 4)
        drift_per_minute = 0.0
        offset = round(float(overall_intercept), 3)
        timing_note = (f'整段速度约为谱面的 {overall_speed:.3f} 倍'
                       + (f'（实测每音 {1.0 / overall_speed * 1000:.0f} 毫秒对应谱面 1 秒）' if overall_speed > 0 else '')
                       + f'，约 {(overall_speed - 1.0) * 60.0:+.3f} 秒/分钟；已按这个速度换算，起点相差 {overall_intercept * 1000:+.0f} 毫秒。')
    else:
        timing_mode = 'align'
        ratio_value = 1.0
        drift_per_minute = 0.0
        # Constant offset: median residual of confirmed attacks (robust).
        residuals = sorted(pair[1] - pair[0] for pair in confirmed)
        overall_intercept = float(np.median(residuals)) if residuals else 0.0
        offset = round(overall_intercept, 3)
        timing_note = ''
    return {'rows': rows, 'used': used, 'confirmed': confirmed,
            'timingMode': timing_mode, 'ratio': float(ratio_value),
            'driftPerMinute': float(drift_per_minute), 'offset': float(offset),
            'note': timing_note, 'slopeFirst': float(slope_first), 'slopeLast': float(slope_last)}


def _median_level(samples):
    """Typical sounding level of the whole take, not of one point.

    A sparse part (strings or a pad with long silences between phrases) has a
    silent midpoint; taking the level there made every quiet but sounding note
    look like a gap. Measure short windows across the take and take the median
    of the windows that actually carry sound.
    """
    rate = float(ears_beats.SR)
    half = int(0.03 * rate)
    step = max(half, int(0.25 * rate))
    levels = []
    for start in range(0, max(1, len(samples) - 2 * half), step):
        block = np.asarray(samples[start:start + 2 * half], np.float64)
        if len(block) == 0:
            continue
        level = float(20.0 * np.log10(max(float(np.sqrt(np.mean(block ** 2))), 1e-9)))
        if level > -70.0:
            levels.append(level)
    if not levels:
        return -180.0
    return float(np.median(levels))


def _band_rise(samples, time_value, family, before=0.05, after=0.07):
    """Energy rise in the band a drum family lives in, at one expected hit.

    Used only to tell a genuinely soft hit (a quiet closed hat or a ghost note
    whose broadband rise is small but whose band still picks up) from an absent
    one: returns the dB rise of that band's short-time energy, or None.
    """
    rate = float(ears_beats.SR)
    if family == 'low':
        lo, hi = 25.0, 170.0
    elif family == 'snare':
        lo, hi = 170.0, 1800.0
    else:
        lo, hi = 1800.0, 11000.0

    def band_power(t0, t1):
        a0 = max(0, int(t0 * rate))
        b1 = min(len(samples), int(t1 * rate))
        if b1 - a0 < int(rate * 0.02):
            return None
        segment = np.asarray(samples[a0:b1], np.float64)
        spectrum = np.abs(np.fft.rfft(segment * np.hanning(len(segment)))) ** 2
        freqs = np.fft.rfftfreq(len(segment), 1.0 / rate)
        return float(np.sum(spectrum[(freqs >= lo) & (freqs < hi)])) + 1e-15

    pre = band_power(time_value - before - 0.02, time_value - 0.01)
    post = band_power(time_value + 0.005, time_value + after)
    if pre is None or post is None:
        return None
    return float(min(60.0, 10.0 * np.log10(post / pre)))


def _energy_jump(samples, time_value, before=0.04, after=0.06):
    """Broadband level rise across a time: dB(after) - dB(before), or None.

    A genuinely new attack lifts the short-time energy substantially (tens of
    dB for a struck or plucked note); the ripples of a sustained or swelling
    tone stay within a few dB and must not be counted as new hits.
    """
    rate = float(ears_beats.SR)
    a0 = max(0, int((time_value - before) * rate))
    a1 = max(0, int((time_value - 0.005) * rate))
    b0 = max(0, int((time_value + 0.005) * rate))
    b1 = min(len(samples), int((time_value + after) * rate))
    if a1 - a0 < int(rate * 0.01) or b1 - b0 < int(rate * 0.01):
        return None
    pre = float(np.mean(np.asarray(samples[a0:a1], np.float64) ** 2))
    post = float(np.mean(np.asarray(samples[b0:b1], np.float64) ** 2))
    return float(10.0 * np.log10(max(post, 1e-15) / max(pre, 1e-15)))


def _pitch_columns(samples):
    """Narrow-band pitch energy (84 x frames) with the pitch list, for pitch checks."""
    detail = ears_harmony.extract(np.asarray(samples, np.float32))
    return detail['W'], detail['times']


def _pc_energy(matrix, times, start, end):
    """Pitch-class energy over one window, contrasted against its own floor."""
    if len(times) == 0:
        return None
    mask = (times >= start) & (times <= end)
    if not np.any(mask):
        return None
    block = matrix[:, mask].mean(axis=1)
    total = np.zeros(12, np.float64)
    for index, midi in enumerate(range(24, 108)):
        total[midi % 12] += float(block[index])
    total = np.maximum(0.0, total - float(np.median(total)))
    if total.max() <= 0:
        return None
    return total / total.max()


def _midi_energy(matrix, times, start, end):
    """Per-key narrow-band energy over a window, with the block's floor removed."""
    if len(times) == 0:
        return None
    mask = (times >= start) & (times <= end)
    if not np.any(mask):
        return None
    block = matrix[:, mask].mean(axis=1).astype(np.float64)
    energy = np.maximum(0.0, block - float(np.median(block)))
    if energy.max() <= 0:
        return None
    return energy


def _fundamental_tables():
    f0 = 440.0 * 2.0 ** ((FUND_PITCHES - 69) / 12.0)
    df = FUND_RATE / float(FUND_NFFT)
    centers, widths = [], []
    for harmonic in range(1, len(FUND_WEIGHTS) + 1):
        frequency = f0 * harmonic
        centers.append(np.rint(frequency / df).astype(int))
        tolerance = np.maximum(1.0, frequency * 0.010 / df)
        widths.append(np.ceil(tolerance).astype(int))
    return centers, widths


FUND_CENTERS, FUND_WIDTHS = _fundamental_tables()


def _fundamental_block(magnitudes):
    """Fundamental-gated harmonic subtraction, including the bass register."""
    count = magnitudes.shape[0]
    residual = magnitudes.copy()
    last_bin = residual.shape[1] - 1
    found = [[] for _ in range(count)]
    strongest = np.zeros(count, np.float64)
    alive = np.ones(count, bool)
    for _round in range(10):
        scores = np.zeros((count, len(FUND_PITCHES)), np.float64)
        fundamental = None
        for harmonic, weight in enumerate(FUND_WEIGHTS):
            if harmonic == 0:
                fundamental = np.zeros_like(scores)
            for index in range(len(FUND_PITCHES)):
                low = max(0, int(FUND_CENTERS[harmonic][index] - FUND_WIDTHS[harmonic][index]))
                high = min(last_bin, int(FUND_CENTERS[harmonic][index] + FUND_WIDTHS[harmonic][index]))
                column = np.zeros(count, np.float64) if low > last_bin else residual[:, low:high + 1].max(axis=1)
                scores[:, index] += weight * column
                if harmonic == 0:
                    fundamental[:, index] = column
        top_fund = fundamental.max(axis=1)
        eligible = fundamental >= np.maximum(FUND_FLOOR * FUND_GATE, FUND_GATE * top_fund[:, None])
        scores = np.where(eligible, scores, 0.0)
        best = scores.argmax(axis=1)
        peak = scores[np.arange(count), best]
        if _round == 0:
            strongest = peak.copy()
        keep = alive & (peak >= np.maximum(FUND_FLOOR, FUND_REL * strongest)) & (peak > 0)
        if not keep.any():
            break
        for frame in np.flatnonzero(keep):
            index = int(best[frame])
            found[frame].append((float(peak[frame]), int(FUND_PITCHES[index])))
            for harmonic in range(len(FUND_WEIGHTS)):
                center = int(FUND_CENTERS[harmonic][index])
                width = max(int(FUND_WIDTHS[harmonic][index]), FUND_LEAK)
                if center - width >= 0 and center + width <= last_bin:
                    residual[frame, center - width:center + width + 1] = 0.0
        alive &= keep
    return found


def _fundamental_frames(signal):
    signal = np.asarray(signal, np.float64)
    rms = float(np.sqrt(np.mean(signal ** 2))) if len(signal) else 0.0
    if rms < 1e-7:
        return np.zeros(0, np.float64), []
    signal = signal * (0.1 / rms)
    window = np.hanning(FUND_WIN)
    gain = 2.0 / float(window.sum())
    frames_count = max(0, int(np.ceil(len(signal) / FUND_HOP)))
    if frames_count == 0:
        return np.zeros(0, np.float64), []
    padded = np.pad(signal, (FUND_WIN // 2, FUND_WIN // 2 + 1))
    times = np.arange(frames_count) * FUND_HOP / float(FUND_RATE)
    frames = []
    for start in range(0, frames_count, FUND_BLOCK):
        stop = min(frames_count, start + FUND_BLOCK)
        offsets = np.arange(stop - start)[:, None] * FUND_HOP + np.arange(FUND_WIN)[None, :]
        chunks = padded[offsets + start * FUND_HOP] * window[None, :]
        magnitudes = np.abs(np.fft.rfft(chunks, FUND_NFFT, axis=1)) * gain
        frames.extend(_fundamental_block(magnitudes))
    return times, frames


def _tone_spectrum(samples, at, window=None):
    rate = float(ears_beats.SR)
    start_rel, end_rel = window if window is not None else PITCH_WINDOW
    low = max(0, int(round((at + start_rel) * rate)))
    high = min(len(samples), int(round((at + end_rel) * rate)))
    if high - low < int(FUND_MIN_WINDOW * rate):
        return None
    segment = np.asarray(samples[low:high], np.float64)
    window = np.hanning(len(segment))
    magnitude = np.abs(np.fft.rfft(segment * window, FUND_TONE_NFFT)) * 2.0 / float(window.sum())
    freqs = np.fft.rfftfreq(FUND_TONE_NFFT, 1.0 / rate)
    band = (freqs >= 25.0) & (freqs <= 5000.0)
    top = float(magnitude[band].max()) if np.any(band) else 0.0
    if top <= 0:
        return None
    return {'freqs': freqs, 'magnitude': magnitude, 'top': top, 'df': rate / float(FUND_TONE_NFFT)}


def _tone_probe(spectrum, midi):
    """Amplitude and local prominence of one actual fundamental candidate."""
    freq = 440.0 * 2.0 ** ((float(midi) - 69.0) / 12.0)
    freqs, magnitude, top, df = spectrum['freqs'], spectrum['magnitude'], spectrum['top'], spectrum['df']
    if freq < 24.0 or freq > float(ears_beats.SR) * 0.45:
        return {'present': False, 'aligned': False, 'hz': round(freq, 2), 'ratio': 0.0, 'snr': 0.0}
    tolerance = max(1.2, freq * 0.03)
    mask = (freqs >= freq - tolerance) & (freqs <= freq + tolerance)
    if not np.any(mask):
        return {'present': False, 'aligned': False, 'hz': round(freq, 2), 'ratio': 0.0, 'snr': 0.0}
    choices = np.flatnonzero(mask)
    index = int(choices[np.argmax(magnitude[choices])])
    peak = float(magnitude[index])
    offset = 0.0
    if 0 < index < len(magnitude) - 1:
        left, right = float(magnitude[index - 1]), float(magnitude[index + 1])
        denominator = left - 2.0 * peak + right
        if denominator < -1e-15:
            offset = max(-0.5, min(0.5, 0.5 * (left - right) / denominator))
    measured_hz = (index + offset) * df
    local = (freqs >= max(20.0, freq * 0.5)) & (freqs <= min(float(ears_beats.SR) * 0.48, freq * 1.5))
    local &= np.abs(freqs - freq) > max(5.0, freq * 0.075)
    floor = float(np.median(magnitude[local])) if np.any(local) else 0.0
    ratio = peak / max(top, 1e-15)
    snr = peak / max(floor, 1e-15)
    # A peak sitting at the search boundary belongs to a neighbouring partial,
    # not to this target tone. Short notes cannot resolve a semitone at 261 Hz:
    # wrong 277 Hz leaks at 339 Hz, which is outside this alignment tolerance.
    aligned = abs(float(measured_hz) - freq) <= max(FUND_PEAK_ALIGN_HZ, freq * FUND_PEAK_ALIGN_REL)
    return {'present': bool(ratio >= FUND_TONE_RATIO and snr >= FUND_TONE_SNR),
            'aligned': bool(aligned),
            'hz': round(float(measured_hz), 2), 'ratio': round(ratio, 4), 'snr': round(snr, 2)}


def _harmonic_order(upper, lower):
    """Whole-number harmonic relation of an upper pitch to a lower fundamental."""
    if upper is None or lower is None or int(upper) <= int(lower) <= 0:
        return None
    ratio = 2.0 ** ((float(upper) - float(lower)) / 12.0)
    order = int(round(ratio))
    if 2 <= order <= 10 and abs(ratio - order) / order <= 0.035:
        return order
    return None


def _adaptive_note_window(at, duration=None, next_at=None):
    """Use only this note's usable early sound, never the next attack's body.

    Short staccato notes can be followed within 125 ms. The old fixed
    60-260 ms window then read the next bass note and attributed its pitch to
    this one. Written duration bounds the tail; the measured next attack with
    a small guard bounds any overlap.
    """
    end_rel = float(PITCH_WINDOW[1])
    if duration is not None and _is_number(duration) and float(duration) > 0:
        end_rel = min(end_rel, float(duration))
    if next_at is not None and _is_number(next_at) and float(next_at) > at:
        end_rel = min(end_rel, float(next_at) - at - FUND_NEXT_GUARD)
    start_rel = min(float(PITCH_WINDOW[0]), max(0.012, end_rel - 0.10))
    return float(start_rel), float(end_rel)


def _octave_family_read(samples, at, expected, window):
    """Spectral evidence at octave-related actual fundamentals in this note's window."""
    result = {'state': 'unknown', 'expectedMidi': expected,
              'expectedHz': round(440.0 * 2.0 ** ((expected - 69) / 12.0), 2),
              'windowSec': [round(window[0], 3), round(window[1], 3)]}
    if window[1] - window[0] < FUND_MIN_WINDOW:
        result['reason'] = '这个音的有效时段太短，读不出稳定的实际基频'
        return result
    spectrum = _tone_spectrum(samples, at, window=window)
    if spectrum is None:
        result['reason'] = '这个音的有效时段内没有可读的基频频谱'
        return result
    family = [expected + 12 * octave for octave in range(-4, 5)
              if int(FUND_PITCHES[0]) <= expected + 12 * octave <= int(FUND_PITCHES[-1])]
    if expected not in family:
        result['reason'] = '谱面音高超出实际基频观测范围'
        return result
    probes = {midi: _tone_probe(spectrum, midi) for midi in family}

    def visible(midi):
        probe = probes[midi]
        return (probe['aligned'] and probe['ratio'] >= FUND_SUSPECT_RATIO and probe['snr'] >= FUND_SUSPECT_SNR)

    result['candidates'] = [{'midi': midi, 'note': _note_name(midi), 'strength': probes[midi]['ratio']}
                            for midi in sorted(family, key=lambda m: -probes[m]['ratio'])
                            if visible(midi)][:5]
    credible_lower = []
    suspected_lower = []
    for midi in family:
        if midi >= expected:
            continue
        probe = probes[midi]
        upper = probes.get(midi + 12, {'ratio': 0.0, 'present': False})
        if visible(midi) and probe['present'] and probe['ratio'] >= max(FUND_TONE_RATIO, FUND_LOWER_REL * upper['ratio']):
            credible_lower.append(midi)
        elif visible(midi):
            suspected_lower.append(midi)
    actual = None
    if credible_lower:
        actual = min(credible_lower)
        basis = '在本音有效时段测得下八度真实基频，并达到其上方谐波的可信比例'
    elif visible(expected):
        if suspected_lower:
            result['reason'] = ('下方八度有弱峰但未达到真实基频的可信比例，'
                                '无法排除强泛音下的弱基频或串音；八度证据不足')
            result['suspectLowerMidi'] = sorted(suspected_lower)
            result['weakFundamentalAmbiguity'] = True
            return result
        actual = expected
        basis = '实测基频与谱面键位一致'
    else:
        if suspected_lower:
            result['reason'] = '预期基频不明显，下方只有不足以确认为真实根音的弱峰；八度证据不足'
            result['weakFundamentalAmbiguity'] = True
            return result
        upper = [midi for midi in family if midi > expected and visible(midi)]
        if not upper:
            result['reason'] = '本音有效时段内没有对准目标频率的八度相关基频峰；相邻半音或证据不足时不强判'
            return result
        actual = min(upper)
        basis = '预期键位没有对准的独立基频峰，真实基频落在上方八度'
    chosen = probes[actual]
    result.update({'state': 'observed', 'measuredMidi': int(actual), 'measuredNote': _note_name(int(actual)),
                   'deltaSemitones': int(actual) - expected, 'measuredHz': round(float(chosen['hz']), 2),
                   'strength': chosen['ratio'], 'basis': basis})
    result['evidence'] = (f"{basis}：谱面 {_note_name(expected)}（{result['expectedHz']:.2f} Hz），"
                          f"实际 {_note_name(int(actual))}（{result['measuredHz']:.2f} Hz）")
    return result


def _fundamental_observation(samples, at, expected_midi, duration=None, next_at=None):
    """Read the sounding fundamental at one measured attack, not just its class.

    Octave evidence comes from octave-related spectral peaks inside the note's
    own usable early window. A lower octave needs a real subharmonic peak that
    is substantial against its own upper octave. A weak peak that might be the
    fundamental of a bright acoustic instrument stays unknown, never becomes
    an octave error. Longer notes also get a fundamental-gated harmonic
    tracker as an independent check for simultaneous voices and non-octave
    mistakes; short notes use only their uncontaminated early window.
    """
    expected = int(expected_midi)
    window = _adaptive_note_window(at, duration, next_at)
    direct = _octave_family_read(samples, at, expected, window)
    short_note = (duration is not None and _is_number(duration) and float(duration) < FUND_SHORT_SEC) or (
        next_at is not None and _is_number(next_at) and float(next_at) - at < FUND_SHORT_SEC)
    if short_note or window[1] - window[0] < FUND_MIN_LONG_WINDOW:
        return direct
    fallback = {'state': 'unknown', 'expectedMidi': expected, 'expectedHz': direct['expectedHz']}
    rate = float(ears_beats.SR)
    start = max(0, int(round(at * rate)))
    end = min(len(samples), int(round((at + PITCH_WINDOW[1] + 0.10) * rate)))
    if end - start < int(FUND_MIN_LONG_WINDOW * rate):
        return direct
    times, frames = _fundamental_frames(samples[start:end])
    mask = (times >= PITCH_WINDOW[0]) & (times <= PITCH_WINDOW[1])
    count = int(np.sum(mask))
    if count < 2:
        return direct
    totals = {}
    for active, row in zip(mask, frames):
        if not active:
            continue
        for strength, midi in row:
            totals[midi] = totals.get(midi, 0.0) + strength
    ranked = sorted(((total / count, midi) for midi, total in totals.items()), reverse=True)
    if not ranked or ranked[0][0] < FUND_MIN_STRENGTH:
        return direct
    top_strength, top_midi = ranked[0]
    runner = ranked[1][0] if len(ranked) > 1 else 0.0
    if top_strength < FUND_DOMINANCE * max(runner, 1e-9):
        fallback['reason'] = '同时存在多个强度相近的基频，无法确定这一处实际发声'
        fallback['candidates'] = [{'midi': midi, 'note': _note_name(midi), 'strength': round(strength, 4)}
                                  for strength, midi in ranked[:4]]
        return fallback
    if direct.get('state') == 'observed':
        actual = int(direct['measuredMidi'])
        if top_midi == actual or _harmonic_order(top_midi, actual) is not None:
            return direct
    else:
        if top_midi == expected or (top_midi - expected) % 12 == 0 or _harmonic_order(top_midi, expected) is not None:
            return direct
        actual = top_midi
    tracked = {'state': 'observed', 'expectedMidi': expected, 'expectedHz': direct['expectedHz'],
               'measuredMidi': int(actual), 'measuredNote': _note_name(int(actual)),
               'deltaSemitones': int(actual) - expected,
               'measuredHz': round(440.0 * 2.0 ** ((int(actual) - 69) / 12.0), 2),
               'strength': round(top_strength, 4), 'runnerUp': round(runner, 4),
               'basis': '跟踪到的独立基频与八度家族峰不一致，实测落在另一个音高',
               'candidates': [{'midi': midi, 'note': _note_name(midi), 'strength': round(strength, 4)}
                              for strength, midi in ranked[:4]]}
    tracked['evidence'] = (f"{tracked['basis']}：谱面 {_note_name(expected)}（{tracked['expectedHz']:.2f} Hz），"
                           f"实际 {_note_name(int(actual))}（{tracked['measuredHz']:.2f} Hz）")
    return tracked


def _pitch_verdict_chroma(attack, at, matrix, times, previous_pitch):
    """Judge one heard attack of a single melodic track from its own audio window.

    Every expected note is checked at its own key, so an absent or replaced chord
    tone is named, and a tone moved to another octave is named too. Notes shorter
    than REQUIRED_LEVEL_SEC and notes whose pitch class is weak but not clearly
    absent are not called wrong.
    """
    onset = at + PITCH_WINDOW[0]
    tail = at + PITCH_WINDOW[1]
    profile = _pc_energy(matrix, times, onset, tail)
    if profile is None:
        return {'state': 'unknown', 'detail': '这一处没有足够的音高帧'}
    energy = _midi_energy(matrix, times, onset, tail)
    if energy is None:
        return {'state': 'unknown', 'detail': '这一处没有可读的音高分音'}
    expected_pcs = sorted({int(note['midi']) % 12 for note in attack['notes']})
    measured_pcs = sorted(index for index in range(12) if profile[index] >= PITCH_REL)
    if not measured_pcs:
        return {'state': 'unknown', 'detail': '音频里没有清楚的音级'}
    # On real instruments the spectrum of one note also puts energy on other
    # pitch classes: neighbours a semitone or a tone away carry 40-95% of the
    # strongest class, and a strong upper harmonic of the played note lands on
    # another class at 0.5-1.0. Calling those "extra notes" turned clean bass,
    # sax and guitar takes into dozens of false wrong-note reports. So only a
    # foreign class that stands clear of the expected tones - not explained as
    # a harmonic of one of them - counts as an extra voice.
    peak = float(np.max(energy))
    harmonic_classes = set()
    for note in attack['notes']:
        base = int(note['midi'])
        if 24 <= base < 108:
            for multiple in (2, 3, 4, 5, 6):
                harmonic_classes.add((base * multiple) % 12)
    # A foreign class is called an added voice only when it is at least as strong
    # as every written class and is not a harmonic of a written tone. When a
    # written tone is near the strongest, residual energy elsewhere is the tone's
    # own side lobes or upper harmonics, not another note.
    # A wrong note is only named when at least one written class is actually
    # gone from the window AND another class dominates there. When every written
    # tone is present, residual energy on other classes is timbre (upper partials
    # of sax, bass, vibes land on other pitch classes) and is not reported.
    missing_classes = [pc for pc in expected_pcs if profile[pc] < PITCH_REL]
    extra_pcs = []
    if missing_classes:
        extra_pcs = sorted(index for index in measured_pcs
                           if index not in expected_pcs and index not in previous_pitch
                           and profile[index] >= 0.7)
    absent_notes = []
    weak_notes = []
    missing_names = []
    heard_names = []
    for note in sorted(attack['notes'], key=lambda row: row['midi']):
        midi = int(note['midi'])
        if not (24 <= midi < 108):
            continue
        own = float(energy[midi - 24]) / peak
        if own >= NOTE_PRESENT:
            heard_names.append(midi)
            continue
        if note.get('dur', 0.0) < REQUIRED_LEVEL_SEC:
            weak_notes.append(midi)
            continue
        same_pc = [(index, float(energy[index - 24]) / peak) for index in range(24, 108)
                   if index % 12 == midi % 12 and index != midi]
        other_peak, other_value = max(same_pc, key=lambda pair: pair[1]) if same_pc else (None, 0.0)
        if other_value >= NOTE_SAME_PC:
            weak_notes.append(midi)
        elif own >= 0.25:
            weak_notes.append(midi)
        else:
            absent_notes.append(midi)
            missing_names.append(f'{_note_name(midi)}（该键能量只有最强分音的 {own * 100:.0f}%）')
    for index in expected_pcs:
        if index in measured_pcs:
            continue
        notes_of_pc = [note for note in attack['notes'] if int(note['midi']) % 12 == index]
        if not notes_of_pc or any(int(note['midi']) in heard_names for note in notes_of_pc):
            continue
        if any(int(note['midi']) in absent_notes for note in notes_of_pc):
            continue
        if profile[index] < 0.12 and extra_pcs:
            names_expected = '/'.join(sorted({_note_name(int(note['midi'])) for note in notes_of_pc}))
            absent_notes.extend(int(note['midi']) for note in notes_of_pc)
            missing_names.append(f'{names_expected}（这个音级只有最强音级的 {profile[index] * 100:.0f}%）')
    parts = []
    if missing_names:
        parts.append('谱面有、音频里缺：' + '、'.join(missing_names))
    # An expected pitch class that has all but vanished while another class
    # dominates is a missing (replaced) tone of that class, whatever octave the
    # score wrote it in.
    gone_classes = []
    if extra_pcs:
        for index in expected_pcs:
            if index in measured_pcs:
                continue
            notes_of_pc = [note for note in attack['notes'] if int(note['midi']) % 12 == index]
            if any(int(note['midi']) in heard_names for note in notes_of_pc):
                continue
            long_notes = [note for note in notes_of_pc if note.get('dur', 0.0) >= REQUIRED_LEVEL_SEC]
            if not long_notes or profile[index] >= PITCH_REL:
                continue
            if len([pc for pc in measured_pcs if pc in expected_pcs or pc in extra_pcs]) >= 1:
                names_class = '/'.join(sorted({_note_name(int(note['midi'])) for note in long_notes}))
                gone_classes.append(f'{names_class}（这类音级只剩最强音级的 {profile[index] * 100:.0f}%）')
                absent_notes.extend(int(note['midi']) for note in long_notes)
    if gone_classes:
        parts.append('谱面有、音频里缺：' + '、'.join(gone_classes))
    if extra_pcs:
        parts.append('音频有、谱面没有：' + ', '.join(PC_NAMES[index] for index in extra_pcs))
    if parts:
        weak_names = sorted({_note_name(midi) for midi in weak_notes})
        return {'state': 'differs', 'measuredPcs': measured_pcs,
                'expected': ', '.join(_note_name(midi) for midi in sorted({int(note['midi']) for note in attack['notes']})),
                'measured': ', '.join(PC_NAMES[index] for index in measured_pcs),
                'detail': '；'.join(parts), 'confidence': 0.5 if weak_notes else 0.75,
                'lowCertaintyPcs': weak_names,
                'absentMidis': sorted({int(midi) for midi in absent_notes}),
                'extraPcs': extra_pcs}
    return {'state': 'ok', 'measuredPcs': measured_pcs}


def _source_label(origin):
    source = origin.get('source') or '未记录'
    preset = origin.get('preset') or origin.get('presetName') or '未指定（默认）'
    instrument = origin.get('instrument')
    if isinstance(instrument, dict):
        instrument = instrument.get('name') or instrument.get('presetName')
    tail = f'；乐器 {instrument}' if instrument else ''
    return f'来源 {source}；预设 {preset}{tail}'


def _pitch_decision(obs, scope, baseline, origin, count=1):
    expected, actual = int(obs['expectedMidi']), int(obs['measuredMidi'])
    delta = actual - expected
    known = _is_abpl_default(origin)
    source = origin.get('source') or '未记录'
    preset = origin.get('preset') or origin.get('presetName') or '未指定（默认）'
    hz = float(obs['measuredHz'])
    if delta % 12 != 0:
        normal_hz = 440.0 * 2.0 ** ((expected - 69.0) / 12.0)
        return {'action': 'differs-pitch', 'scope': 'note', 'pitchKind': 'semitone',
                'expected': _note_name(expected), 'measured': f"{_note_name(actual)}（约 {hz:.2f} Hz）",
                'detail': f"实测基频为 {_note_name(actual)}（约 {hz:.2f} Hz），谱面键位 {_note_name(expected)}（{normal_hz:.2f} Hz）：相差 {delta:+d} 个半音。{obs.get('basis', '')}。",
                'confidence': 0.88, 'expectedMidi': expected, 'measuredMidi': actual,
                'expectedHz': round(normal_hz, 2), 'measuredHz': round(hz, 2),
                'deltaFromScore': delta, 'octaveDeviationSemitones': delta, 'baselineDeltaSemitones': baseline,
                'source': source, 'preset': preset, 'basis': obs.get('evidence', '')}
    normal_midi = expected + baseline
    expected_basis_hz = 440.0 * 2.0 ** ((normal_midi - 69.0) / 12.0)
    written = _note_name(expected)
    expected_label = _note_name(normal_midi) if baseline else written
    if baseline:
        expected_label += f'（同轨常态发声音区；谱面键位 {written}）'
    deviation = delta - baseline
    octaves = abs(deviation) // 12
    if scope == 'track':
        if known:
            detail = (f"整轨异常音区：{count} 个可核实的单音都实测为 {_note_name(actual)}，相对谱面键位 {_note_name(expected)} 偏移 {delta:+d} 个半音。"
                      f"ABPL 默认源已知的正常习惯是统一低八度发声，本次并非该习惯，不能套用放行；未改音源、未自动移调。")
        else:
            direction = '低' if deviation < 0 else '高'
            if str(source).strip().lower() == ABPL_SOURCE:
                why = f"来源虽是 ABPL，但预设为「{preset}」，不属于已核实的默认预设，不能套用默认低八度习惯"
            else:
                why = f"来源「{source}」不是已登记允许该习惯的 ABPL 默认源，不能当成正常"
            detail = (f"整轨固定{'低' if deviation < 0 else '高'} {octaves} 个八度：{count} 个可核实的单音都实测比谱面键位{direction} {octaves * 12} 个半音"
                      f"（{_note_name(expected)} → {_note_name(actual)}）。{why}；这是整轨音区规律，不拆成多个孤立奏错。仅报告实际基频，未自动移调。")
    else:
        if known and baseline == -12 and deviation > 0:
            detail = (f"孤立八度偏差：同轨常态是 ABPL 默认源低八度发声（谱面键位 {_note_name(expected + baseline)}），这一音却实际发到 {_note_name(actual)}，"
                      f"比该音源在轨内的常态高 {octaves} 个八度（相对谱面键位偏移 {delta:+d} 半音）。")
        elif baseline:
            direction = '高' if deviation > 0 else '低'
            detail = (f"孤立八度偏差：同轨其他音按来源「{source}」的轨内基准音区 {_note_name(expected + baseline)} 发声，这一音实测为 {_note_name(actual)}，"
                      f"比轨内基准{direction} {octaves} 个八度（相对谱面键位偏移 {delta:+d} 半音）。")
        else:
            detail = (f"孤立八度偏差：谱面键位 {_note_name(expected)}，这一音实际基频落在 {_note_name(actual)}，"
                      f"比谱面{'低' if delta < 0 else '高'} {octaves} 个八度（{delta:+d} 半音）；其余可核实单音在谱面键位。")
    detail += f" 实际基频约 {hz:.2f} Hz，基准音区约 {expected_basis_hz:.2f} Hz；{obs.get('evidence', '')}。依据：{_source_label(origin)}。"
    return {'action': 'differs-octave', 'scope': scope, 'pitchKind': 'octave',
            'expected': expected_label, 'measured': f"{_note_name(actual)}（约 {hz:.2f} Hz）",
            'detail': detail, 'confidence': 0.9, 'expectedMidi': normal_midi, 'writtenMidi': expected,
            'measuredMidi': actual, 'expectedHz': round(expected_basis_hz, 2), 'measuredHz': round(hz, 2),
            'octaveDeviationSemitones': deviation, 'deltaFromScore': delta,
            'baselineDeltaSemitones': baseline, 'source': source, 'preset': preset,
            'basis': obs.get('evidence', '')}


def _octave_plan(observations, origin):
    """Separate a stable source convention from a track shift and local outliers."""
    origin = origin or {}
    known = _is_abpl_default(origin)
    decisions = {}
    observed = {idx: obs for idx, obs in observations.items() if obs.get('state') == 'observed'}
    for idx, obs in observations.items():
        if obs.get('state') != 'observed':
            decisions[idx] = {'action': 'unknown', 'detail': obs.get('reason') or '基频证据不足'}
    octave_obs = {idx: obs for idx, obs in observed.items() if int(obs['deltaSemitones']) % 12 == 0}
    other_obs = {idx: obs for idx, obs in observed.items() if idx not in octave_obs}
    for idx, obs in other_obs.items():
        decisions[idx] = _pitch_decision(obs, 'note', 0, origin)
    deltas = [int(obs['deltaSemitones']) for obs in octave_obs.values()]
    distinct = sorted(set(deltas))
    counts = {delta: deltas.count(delta) for delta in distinct}
    status = 'insufficient-octave-evidence'
    baseline = None
    whole_track = False
    normal_kind = None
    note_text = '没有足够的清晰基频可判定八度。'
    if not observations:
        status = 'not-applicable'
        note_text = ('本次没有可逐音读取实际基频的单音起音（例如只有和弦、多音同时起音或起音可靠度不足），未做实际基频八度分类；'
                     '原来的逐键音级、和弦、鼓组与混音核对范围保持不变，不对和弦内同音级的八度移动下结论。')
    elif not octave_obs and other_obs:
        status = 'non-octave-pitch-deviation'
        note_text = f"{len(other_obs)} 个清晰实测的单音与谱面相差非八度音程，已按音高不符逐音定位；其余证据不作八度推断。"
    if octave_obs:
        if known:
            if len(distinct) == 1:
                delta = distinct[0]
                if delta == -12:
                    status, baseline, normal_kind = 'known-normal-lower-octave', -12, 'instrument-convention'
                    note_text = (f"已识别为 ABPL 默认源的正常发声习惯：{len(octave_obs)} 个可核实单音稳定比谱面键位低一个八度。"
                                 f"这是音源自身音区，不算错音；不改音源、不自动移调。依据：{_source_label(origin)}。此规则不适用于其他来源或非默认预设。")
                    for idx in octave_obs:
                        decisions[idx] = {'action': 'ok-baseline', 'mode': 'known-normal-lower-octave', 'baselineDeltaSemitones': -12}
                elif delta == 0:
                    status, baseline, normal_kind = 'normal-literal-octave', 0, 'literal-match'
                    note_text = (f"ABPL 默认源本次 {len(octave_obs)} 个可核实单音的实测基频与谱面键位同八度，未出现该源常见的低八度发声；按实际键位一致核对，"
                                 f"不强行套用低八度习惯。依据：{_source_label(origin)}。")
                    for idx in octave_obs:
                        decisions[idx] = {'action': 'ok-baseline', 'mode': 'normal-literal-octave', 'baselineDeltaSemitones': 0}
                else:
                    baseline = 0
                    if len(octave_obs) >= 2:
                        status, whole_track = 'unexpected-whole-track-octave', True
                        for idx, obs in octave_obs.items():
                            decisions[idx] = _pitch_decision(obs, 'track', baseline, origin, len(octave_obs))
                    else:
                        status = 'local-octave-deviation'
                        for idx, obs in octave_obs.items():
                            decisions[idx] = _pitch_decision(obs, 'note', baseline, origin, len(octave_obs))
            else:
                accepted_counts = {delta: counts[delta] for delta in distinct if delta in (0, -12)}
                if accepted_counts:
                    best = max(accepted_counts.values())
                    winners = [delta for delta, count in accepted_counts.items() if count == best]
                    ties = len(winners) > 1
                    baseline = winners[0] if not ties else None
                    deviations = 0
                    for idx, obs in octave_obs.items():
                        delta = int(obs['deltaSemitones'])
                        if ties and delta in accepted_counts:
                            decisions[idx] = {'action': 'unknown', 'detail': '轨内低八度与同键位两种实测模式数量相同，无法确定哪一种才是常态'}
                        elif delta == baseline:
                            decisions[idx] = {'action': 'ok-baseline', 'mode': 'mixed-normal-majority', 'baselineDeltaSemitones': baseline}
                        else:
                            deviations += 1
                            decisions[idx] = _pitch_decision(obs, 'note', baseline if baseline is not None else 0, origin, len(octave_obs))
                    if ties:
                        status = 'ambiguous-mixed-octave-pattern'
                        note_text = (f"ABPL 默认源同一轨内既有低八度又有同键位的清晰实测（{len(octave_obs)} 个可核实单音），两种数量相同，无法判断轨内常态或定位孤立偏差；"
                                     f"未把其中任何一种强行判为错音，请结合原始分轨复听。依据：{_source_label(origin)}。")
                    elif deviations:
                        status = 'local-octave-deviation'
                        oct_label = '低一个八度' if baseline == -12 else '与谱面同八度'
                        note_text = (f"ABPL 默认源 {len(octave_obs)} 个可核实单音中，{counts.get(baseline, 0)} 个稳定按轨内常态{oct_label}发声，"
                                     f"{deviations} 个离开该常态，逐个列为孤立八度偏差；不把整轨移调或改变音源。依据：{_source_label(origin)}。")
                    else:
                        status = 'normal-mixed-literal-and-convention'
                        note_text = f"ABPL 默认源在轨内同时出现同键位与低八度两种清晰发声，未形成单一常态；逐音均属该源允许范围，不判错，也不自动移调。依据：{_source_label(origin)}。"
                else:
                    baseline = 0
                    for idx, obs in octave_obs.items():
                        decisions[idx] = _pitch_decision(obs, 'note', 0, origin, len(octave_obs))
                    status = 'local-octave-deviation'
        else:
            if len(distinct) == 1 and distinct[0] == 0:
                status, baseline, normal_kind = 'normal-literal-octave', 0, 'literal-match'
                note_text = f"{len(octave_obs)} 个可核实单音的实际基频与谱面键位同八度；来源 {origin.get('source') or '未记录'}，依据实际基频。"
                for idx in octave_obs:
                    decisions[idx] = {'action': 'ok-baseline', 'mode': 'normal-literal-octave', 'baselineDeltaSemitones': 0}
            elif len(distinct) == 1 and len(octave_obs) >= 2:
                status, whole_track, baseline = 'whole-track-octave-offset', True, 0
                if str(origin.get('source') or '').strip().lower() == ABPL_SOURCE:
                    exclusion = f"来源是 ABPL，但预设「{origin.get('preset') or origin.get('presetName') or '未指定'}」不是已核实的默认预设，不能套用默认低八度习惯"
                else:
                    exclusion = f"来源「{origin.get('source') or '未记录'}」未登记允许这种低八度习惯，不能按 ABPL 默认源放行"
                note_text = (f"整轨固定八度偏差：{len(octave_obs)} 个可核实单音全部相对谱面键位偏移 {distinct[0]:+d} 个半音，是一个整轨规律，不拆成几百个孤立偏差。"
                             f"{exclusion}；仅报告实际基频，未自动移调。")
                for idx, obs in octave_obs.items():
                    decisions[idx] = _pitch_decision(obs, 'track', baseline, origin, len(octave_obs))
            else:
                baseline = 0
                status = 'local-octave-deviation'
                note_text = f"{len(octave_obs)} 个可核实单音中仅部分离开谱面键位，按孤立八度偏差逐音定位；不自动移调。"
                for idx, obs in octave_obs.items():
                    delta = int(obs['deltaSemitones'])
                    if delta == 0:
                        decisions[idx] = {'action': 'ok-baseline', 'mode': 'normal-literal-track', 'baselineDeltaSemitones': 0}
                    else:
                        decisions[idx] = _pitch_decision(obs, 'note', baseline, origin, len(octave_obs))
        if known and status in ('unexpected-whole-track-octave', 'whole-track-octave-offset', 'local-octave-deviation') and not note_text.startswith('ABPL'):
            # note_text for the remaining abnormal branches is built here.
            if status in ('unexpected-whole-track-octave', 'whole-track-octave-offset'):
                note_text = (f"整轨异常八度：{len(octave_obs)} 个可核实单音实测相对谱面键位统一偏移 {deltas[0]:+d} 个半音。ABPL 默认源已知的正常习惯只包括低一个八度（或与键位同八度），"
                             f"该模式不能按正常习惯放行；未改音源、未自动移调。依据：{_source_label(origin)}。")
            else:
                note_text = (f"ABPL 默认源 {len(octave_obs)} 个可核实单音中出现离开轨内常态的孤立八度偏差，已逐音定位；正常低八度习惯本身不报错。依据：{_source_label(origin)}。")
    counts_all = {}
    for decision in decisions.values():
        key = decision.get('action') or 'unknown'
        counts_all[key] = counts_all.get(key, 0) + 1
    return {'status': status, 'knownSourceConvention': known, 'normalKind': normal_kind,
            'baselineDeltaSemitones': baseline, 'wholeTrack': bool(whole_track),
            'source': origin.get('source') or None, 'preset': origin.get('preset') or origin.get('presetName') or None,
            'instrument': origin.get('instrument') if not isinstance(origin.get('instrument'), dict) else origin['instrument'].get('name'),
            'observedNotes': len(observed), 'singleNoteAttacks': len(observations),
            'octaveObserved': len(octave_obs), 'lowerOctaveNotes': counts.get(-12, 0), 'literalNotes': counts.get(0, 0),
            'deltaCounts': {str(key): value for key, value in counts.items()}, 'decisionCounts': counts_all,
            'note': note_text, 'sourceBasis': _source_label(origin), 'decisions': decisions}


def _pitch_verdict(attack, at, matrix, times, previous_pitch, fundamental=None, octave_decision=None):
    base = _pitch_verdict_chroma(attack, at, matrix, times, previous_pitch)
    if fundamental is None or octave_decision is None:
        return base
    action = octave_decision.get('action')
    expected = int(fundamental['expectedMidi'])
    if action == 'ok-baseline':
        if fundamental.get('weakFundamentalAmbiguity') and base.get('state') == 'differs':
            return {'state': 'unknown', 'detail': '正常原声乐器的弱基频与强泛音难以分开，不能按普通错音判罚',
                    'expectedMidi': expected, 'expectedHz': fundamental.get('expectedHz')}
        return {'state': 'ok', 'measuredPcs': base.get('measuredPcs', []), 'measuredMidi': fundamental['measuredMidi'],
                'measuredHz': fundamental['measuredHz'], 'octaveMode': octave_decision.get('mode'),
                'expectedMidi': expected, 'deltaSemitones': fundamental['deltaSemitones']}
    if action in ('differs-octave', 'differs-pitch'):
        result = dict(octave_decision)
        result['state'] = 'differs'
        result['absentMidis'] = [expected]
        result['extraPcs'] = [int(fundamental['measuredMidi']) % 12] if fundamental['deltaSemitones'] % 12 else []
        return result
    if base.get('state') == 'differs' and not fundamental.get('weakFundamentalAmbiguity'):
        return base
    reason = octave_decision.get('detail') or fundamental.get('reason') or '基频证据不足'
    return {'state': 'unknown', 'detail': f'实际基频或八度无法确认：{reason}',
            'expectedMidi': expected, 'expectedHz': fundamental.get('expectedHz')}


def _drum_portrait(samples, at):
    """Describe one heard drum hit from the audio alone.

    Three coarse families that a ~90 ms spectral snapshot separates reliably:
    low drums, snare and metal (hats/cymbals). Anything too quiet or without a
    clear portrait returns None, which is later reported as unknown.
    """
    rate = float(ears_beats.SR)
    low = max(0, int((at - 0.004) * rate))
    high = min(len(samples), int((at + 0.090) * rate))
    if high - low < int(rate * 0.02):
        return None
    segment = np.asarray(samples[low:high], np.float64)
    if float(np.sqrt(np.mean(segment ** 2))) < 1e-4:
        return None
    spectrum = np.abs(np.fft.rfft(segment * np.hanning(len(segment)))) ** 2
    freqs = np.fft.rfftfreq(len(segment), 1.0 / rate)
    total = float(np.sum(spectrum[(freqs >= 20) & (freqs < 12000)])) + 1e-15

    def share(a, b):
        return float(np.sum(spectrum[(freqs >= a) & (freqs < b)])) / total

    low_share = share(20, 170)
    mid_share = share(170, 1800)
    high_share = share(1800, 12000)
    low_mask = (freqs >= 25) & (freqs < 220)
    low_power = spectrum[low_mask]
    tonal = float(low_power.max()) / (float(np.sum(low_power)) + 1e-15) if len(low_power) else 0.0
    top_index = int(np.argmax(spectrum))
    peak_hz = float(freqs[top_index]) if top_index < len(freqs) else 0.0
    features = {'low': round(low_share, 3), 'mid': round(mid_share, 3), 'high': round(high_share, 3),
                'tonal': round(tonal, 3), 'peakHz': round(peak_hz, 1)}
    # Family scores from the share of energy in each band, read as the evidence
    # for that family rather than a soft sum: low drums live below 170 Hz, a
    # snare is carried by its body and noise in the mids (170-1800 Hz), metal
    # (hats/cymbals) lives above 1800 Hz. A snare with a bright transient still
    # has its main body in the mids; a hat has almost nothing there. Ties at
    # the margins are reported as unknown instead of forcing a family.
    scores = {
        'low': max(0.0, min(1.0, low_share * 1.35)),
        'snare': max(0.0, min(1.0, mid_share * 1.25)),
        'metal': max(0.0, min(1.0, high_share * 1.15)),
    }
    if mid_share >= high_share and mid_share >= low_share:
        scores['snare'] = max(scores['snare'], min(1.0, scores['snare'] + 0.12))
    return {'scores': scores, 'features': features}


def _drum_verdict(attack, at, samples):
    """Judge which drum families sound at one heard attack of a drum-only check."""
    portrait = _drum_portrait(samples, at)
    if portrait is None:
        return {'state': 'unknown', 'detail': '这一击太轻，频谱不足以分辨鼓件'}
    # A cymbal or hat rings for seconds and overlaps the next expected hits; in
    # a quiet gap between real strikes the snapshot then shows the tail of a
    # louder neighbouring hit, not the score's drum. Only judge a hit when the
    # broadband energy actually rises there: a real new strike (or a soft but
    # present one) lifts the level; a decay-only slot does not.
    expected_families_for_rise = sorted({drum_family(int(note['midi'])) for note in attack['notes']})
    rise = _energy_jump(samples, at)
    soft_present = False
    if rise is None or rise < 1.5:
        # A quiet closed hat or ghost note keeps the broadband rise small while
        # its own band still rises clearly where the score expects it.
        band_rises = [_band_rise(samples, at, family) for family in expected_families_for_rise if family != 'other']
        band_rises = [value for value in band_rises if value is not None]
        soft_present = bool(band_rises) and max(band_rises) >= 4.0
    if not soft_present and rise is not None and rise < 1.5 and portrait['features']['low'] < 0.5:
        return {'state': 'unknown', 'detail': '这一处没有新的击发，听到的只是余音，鼓件不作结论', 'features': portrait['features']}
    scores = portrait['scores']
    strongest = max(scores, key=scores.get)
    if scores[strongest] < 0.30:
        return {'state': 'unknown', 'detail': '这一击的鼓件特征不清楚', 'features': portrait['features']}
    expected_families = sorted({drum_family(int(note['midi'])) for note in attack['notes']})
    expected_known = [family for family in expected_families if family != 'other']
    # A single coarse spectrum snapshot cannot separate two families struck
    # together (a kick with a hat, a snare with a cymbal): one dominates by
    # energy and the other is partly masked. Do not call the quieter one absent.
    if len(expected_known) >= 2:
        return {'state': 'unknown', 'detail': '这一击谱面同时写了多个鼓件族，粗频谱分不清各自的贡献，不逐族判缺'}
    sounding = {family for family, value in scores.items() if value >= 0.4}
    absent = []
    for family in expected_known:
        value = scores.get(family, 0.0)
        # Only a clearly dominant foreign family with almost no evidence for the
        # expected one counts as a wrong drum; a shared or weak mix is unknown.
        if value < 0.2 and scores[strongest] >= value + 0.45 and scores[strongest] >= 0.7:
            absent.append(family)
    if absent:
        expected_labels = []
        for family in absent:
            keys = sorted({int(note['midi']) for note in attack['notes']} & DRUM_FAMILIES.get(family, set()))
            expected_labels.append(f'{DRUM_FAMILY_NAMES[family]}（谱面写的 ' + '/'.join(drum_label(key) for key in keys) + '）')
        measured_label = DRUM_FAMILY_NAMES.get(strongest, strongest)
        return {'state': 'differs', 'absent': absent, 'features': portrait['features'],
                'detail': '谱面要、音频里没听到：' + '、'.join(expected_labels)
                          + f'；这一击实际听到的是{measured_label}（频段占比 低 {portrait["features"]["low"]} / 中 {portrait["features"]["mid"]} / 高 {portrait["features"]["high"]}）',
                'expected': ' + '.join(drum_label(int(note['midi'])) for note in sorted(attack['notes'], key=lambda row: row['midi'])),
                'measured': measured_label, 'confidence': 0.6}
    return {'state': 'ok', 'families': sorted(sounding), 'features': portrait['features']}


def _empty_counts():
    return {'heard': 0, 'late': 0, 'early': 0, 'missing': 0, 'pitch': 0, 'drum': 0, 'unknown': 0}


def tracks_by_kind(tracks, kind):
    return {track['name'] for track in tracks if track['report']['kind'] == kind}


def analyze(audio_path, score_path, ffmpeg='ffmpeg', threads=4, track_names=None,
            kind='input', max_seconds=None, debug=False):
    started = time.perf_counter()
    timings = {}
    score = load_score(score_path, track_names=track_names)
    tracks = [track for track in score['tracks'] if track['notes']]
    warnings = list(score['warnings'])

    with_audio = time.perf_counter()
    samples = ears_beats.decode_mono(audio_path, ffmpeg=ffmpeg)
    if max_seconds:
        samples = samples[:int(max_seconds * ears_beats.SR)]
    timings['decode'] = round(time.perf_counter() - with_audio, 2)
    duration = len(samples) / float(ears_beats.SR)

    all_attacks = attacks_of(tracks)
    attacks = [attack for attack in all_attacks if attack['t'] < duration]
    if not attacks:
        raise ValueError('谱面里没有落在这段音频范围内的音符')
    if len(attacks) < len(all_attacks):
        warnings.append(f'谱面里有 {len(all_attacks) - len(attacks)} 处起音落在音频结尾之后，本次没有核查。')
    in_range_sources = {(note['track'], note['entry'], note['midi']) for attack in attacks for note in attack['notes']}
    for report in score['ledger']:
        total_notes = report.get('coveredNotes', 0)
        checked_notes = sum(1 for (track_name, _entry, _midi) in in_range_sources if track_name == report['name'])
        report['outOfRange'] = max(0, total_notes - checked_notes) if report['notes'] else 0

    with_onset = time.perf_counter()
    flux, fps, _latency = _flux_for(samples)
    peaks = _onset_peaks(flux, fps)
    timings['onset'] = round(time.perf_counter() - with_onset, 2)

    with_align = time.perf_counter()
    timing = _track_timing(attacks, peaks, samples, duration)
    timings['align'] = round(time.perf_counter() - with_align, 2)
    outcome_rows = timing['rows']
    used_peaks = timing['used']
    # Soft drum hits: a drum-only take whose weak ghost notes and quiet hats sit
    # under the broadband onset gate. Their energy still rises in the band their
    # family lives in, right where the score expects them. Use that band rise to
    # separate a soft but real hit from an absent one; if it is too faint to read
    # at all, say unknown rather than missing.
    if len(tracks) == 1 and tracks[0]['report']['kind'] == 'drums':
        for outcome in outcome_rows:
            if outcome.get('verdict') != 'missing':
                continue
            own = float(outcome['attack']['t'])
            families = {drum_family(int(note['midi'])) for note in outcome['attack']['notes']}
            rises = [_band_rise(samples, own, family) for family in families if family != 'other']
            rises = [value for value in rises if value is not None]
            best_rise = max(rises) if rises else None
            if best_rise is not None and best_rise >= 4.0:
                outcome['verdict'] = 'heard'
                outcome['measured'] = own
                outcome['expected'] = own
                outcome['peak'] = 0.0
                outcome['soft'] = round(best_rise, 1)
                timing['confirmed'].append((own, own))
            elif best_rise is not None and best_rise >= 1.2:
                outcome['verdict'] = 'unknown'
                outcome['reason'] = 'soft'
                outcome['soft'] = round(best_rise, 1)
            else:
                outcome['reason'] = 'absent'
    timings['align'] = round(time.perf_counter() - with_align, 2)
    timing_mode = timing['timingMode']
    ratio_value = timing['ratio']
    drift_per_minute = timing['driftPerMinute']
    offset = timing['offset']
    onsets = [attack['t'] for attack in attacks]

    # Window measurements for the report: local offsets from each window's own
    # onsets, so a drifting take shows how its timing changes along the take.
    windows = []
    if duration >= 2.0:
        win = 6.0
        hop = 2.0
        start = 0.0
        while start + 0.5 < duration:
            end = min(duration, start + win)
            local = [(row['attack']['t'], row['measured'] - row['attack']['t']) for row in outcome_rows
                     if row['measured'] is not None and start <= row['attack']['t'] < end
                     and row['verdict'] in ('heard', 'late', 'early')]
            if len(local) >= 4:
                values = np.array([pair[1] for pair in local], np.float64)
                median = float(np.median(values))
                kept = values[np.abs(values - median) <= 0.35]
                if len(kept) >= 3:
                    windows.append({'fromSec': round(start, 2), 'toSec': round(end, 2),
                                    'offsetSec': round(float(np.median(kept)), 3),
                                    'onsets': len(local), 'measured': int(len(kept)),
                                    'spreadSec': round(float(np.median(np.abs(kept - np.median(kept)))), 3)})
            if end >= duration:
                break
            start += hop

    issues = []
    rows = []
    counts = _empty_counts()
    track_counts = {track['name']: {'heard': 0, 'late': 0, 'early': 0, 'missing': 0, 'unknown': 0} for track in tracks}

    for outcome in outcome_rows:
        attack = outcome['attack']
        verdict = outcome['verdict']
        if verdict == 'missing':
            counts['missing'] += 1
            issues.append({'kind': 'missing', 'time': round(attack['t'], 3), 'expected': 'this attack',
                           'measured': 'no onset near where the take was heading',
                           'detail': f"{len(attack['notes'])} 个音（{', '.join(attack['tracks'])}）应当在这里起音，音频里没有找到起音",
                           'confidence': 0.7, 'tracks': list(attack['tracks'])})
        elif verdict == 'unknown':
            counts['unknown'] += 1
            if outcome.get('reason') == 'start':
                issues.append({'kind': 'unknown', 'time': round(attack['t'], 3),
                               'expected': 'an attack at the very start of the audio',
                               'measured': 'no rise before it to compare',
                               'detail': '这一拍就在音频开头，前面没有可比较的帧，起音是否准时不作判断', 'confidence': 0.0})
            else:
                issues.append({'kind': 'unknown', 'time': round(attack['t'], 3),
                               'expected': f"{len(attack['notes'])} 个音",
                               'measured': f"local level {_level_at(samples, attack['t']):.0f} dBFS",
                               'detail': '这一段电平比全曲低 12 dB 以上，起音强弱测不出来，不判断是否漏奏', 'confidence': 0.0})
        elif verdict == 'late':
            counts['late'] += 1
            delta = int(round((outcome['measured'] - outcome['expected']) * 1000))
            issues.append({'kind': 'late', 'time': round(attack['t'], 3),
                           'expected': f"on time ({outcome['expected']:.3f}s)", 'measured': f"+{delta} ms",
                           'detail': f"{len(attack['notes'])} 个音的起音比这一遍当前的速度线晚了 {delta} 毫秒", 'confidence': 0.8})
        elif verdict == 'early':
            counts['early'] += 1
            delta = int(round((outcome['expected'] - outcome['measured']) * 1000))
            issues.append({'kind': 'early', 'time': round(attack['t'], 3),
                           'expected': f"on time ({outcome['expected']:.3f}s)", 'measured': f"-{delta} ms",
                           'detail': f"{len(attack['notes'])} 个音的起音比这一遍当前的速度线早了 {delta} 毫秒", 'confidence': 0.8})
        else:
            counts['heard'] += 1
        for name in attack['tracks']:
            if name in track_counts:
                track_counts[name][verdict] += 1
        rows.append({'t': round(attack['t'], 3), 'expectedSec': round(outcome['expected'], 3),
                     'measuredSec': None if outcome['measured'] is None else round(outcome['measured'], 3),
                     'peak': round(outcome['peak'], 2), 'verdict': verdict,
                     'notes': len(attack['notes']), 'tracks': attack['tracks'],
                     'pcs': attack['pcs'], 'keys': attack['midi']})

    # 2. Pitch and drum content at heard attacks -------------------------------
    ratio_heard = (counts['heard'] + counts['late'] + counts['early']) / max(1, len(rows))

    # 3. Onsets the audio plays that the score does not ask for -----------------
    median_peak_v = float(np.median([peaks[i]['v'] for i in used_peaks])) if used_peaks else 1.0
    extra_gate = max(0.8, 0.30 * median_peak_v)
    taken = [row['measuredSec'] for row in rows if row['measuredSec'] is not None]
    missing_predictions = [row['expectedSec'] for row in rows if row['measuredSec'] is None]
    extra_peaks = []
    for index, peak in enumerate(peaks):
        if index in used_peaks or peak['v'] < extra_gate:
            continue
        if any(abs(peak['t'] - time_value) <= EXTRA_GAP_SEC for time_value in taken):
            continue
        # A new attack is more than a bump in the onset envelope: it lifts the
        # broadband energy itself. A sustained tone whose spectrum wobbles, a
        # vibrato, or the tail of a ringing string keeps its level and only
        # ripples the flux. Requiring a real rise removes the hundreds of
        # "extra" onsets that continuous textures produce.
        rise = _energy_jump(samples, peak['t'])
        if rise is not None and rise < EXTRA_ENERGY_DB:
            continue
        # A short dip in the rise just before a heard attack's foot is part of
        # that attack's own colour, not a separate hit: only count a remnant
        # as extra when it is well above the typical attack strength and stands
        # apart from any measured onset.
        if any(0 < row['measuredSec'] - peak['t'] <= EXTRA_GAP_SEC for row in rows
               if row['measuredSec'] is not None) and peak['v'] < 1.25 * median_peak_v:
            continue
        # An absent score attack can leave a soft remnant right where it was
        # expected; that is the score's own attack, not an added hit.
        if any(abs(peak['t'] - time_value) <= EXTRA_SEARCH_SEC for time_value in missing_predictions) and peak['v'] < 0.85 * median_peak_v:
            continue
        extra_peaks.append(peak)
    counts['extra'] = len(extra_peaks)
    for peak in extra_peaks[:40]:
        issues.append({'kind': 'extra', 'time': round(peak['t'], 3), 'expected': 'no attack in the score',
                       'measured': f"onset (strength {peak['v']:.1f})",
                       'detail': '音频在这里有起音，谱面没有对应的音；也可能是别的声部、打击乐或噪声', 'confidence': 0.6})

    # A take whose onsets barely line up is not suitable for attack-based checks.
    reliability = 'ok'
    if ratio_heard < 0.6 or len(extra_peaks) > len(rows):
        reliability = 'low'
    low_reliability = reliability == 'low'

    pitch_check = len(tracks) == 1 and tracks[0]['report']['kind'] == 'melodic' and not low_reliability
    drum_check = len(tracks) == 1 and tracks[0]['report']['kind'] == 'drums' and not low_reliability
    with_pitch = time.perf_counter()
    matrix = pitch_times = None
    if pitch_check:
        matrix, pitch_times = _pitch_columns(samples)
    timings['pitch'] = round(time.perf_counter() - with_pitch, 2)
    origin_info = tracks[0].get('origin', {}) if len(tracks) == 1 else {}
    fundamental_obs = {}
    octave_plan = None
    if pitch_check and tracks[0]['report']['kind'] == 'melodic':
        with_fundamental = time.perf_counter()
        for index, outcome in enumerate(outcome_rows):
            attack = outcome['attack']
            if outcome.get('measured') is None or len(attack['notes']) != 1:
                continue
            if outcome.get('verdict') not in ('heard', 'late', 'early'):
                continue
            note = attack['notes'][0]
            next_at = next((outcome_rows[later]['measured'] for later in range(index + 1, len(outcome_rows))
                            if outcome_rows[later].get('measured') is not None), None)
            fundamental_obs[index] = _fundamental_observation(samples, outcome['measured'], note['midi'],
                                                                duration=note.get('dur'), next_at=next_at)
        octave_plan = _octave_plan(fundamental_obs, origin_info)
        timings['fundamental'] = round(time.perf_counter() - with_fundamental, 2)

    track_pitch = {track['name']: {'covered': 0, 'ok': 0, 'differs': 0, 'unknown': 0, 'skipped': 0} for track in tracks}
    systemic_pitch = {}
    track_drum = {track['name']: {'covered': 0, 'ok': 0, 'differs': 0, 'unknown': 0, 'skipped': 0} for track in tracks}
    drum_tracks = tracks_by_kind(tracks, 'drums')
    previous_pitch = set()
    mixed_pitch_warned = mixed_drum_warned = False

    for row_index, (row_item, outcome) in enumerate(zip(rows, outcome_rows)):
        attack = outcome['attack']
        pitches_by_track = {}
        drums_by_track = {}
        for name in row_item['tracks']:
            if name not in track_counts:
                continue
            sub_notes = [note for note in attack['notes'] if note['track'] == name]
            sub_attack = {'notes': sub_notes,
                          'pcs': sorted({int(note['midi']) % 12 for note in sub_notes}),
                          'midi': sorted({int(note['midi']) for note in sub_notes})}
            if name in drum_tracks:
                if row_item['measuredSec'] is None:
                    track_drum[name]['skipped' if row_item['verdict'] == 'missing' else 'unknown'] += 1
                    drums_by_track[name] = 'unknown'
                elif not drum_check:
                    track_drum[name]['skipped'] += 1
                    drums_by_track[name] = 'skipped'
                    if not mixed_drum_warned:
                        warnings.append('鼓组：混合音频或同时核多轨时只核鼓起音，不逐击核对鼓件；要核鼓件请把 scoreTracks 设为这一条鼓轨并对它的分轨单独跑。')
                        mixed_drum_warned = True
                else:
                    track_drum[name]['covered'] += 1
                    verdict_d = _drum_verdict(sub_attack, row_item['measuredSec'], samples)
                    state = verdict_d.get('state')
                    drums_by_track[name] = state
                    if state == 'differs':
                        track_drum[name]['differs'] += 1
                        counts['drum'] += 1
                        issues.append({'kind': 'drum', 'time': round(row_item['measuredSec'], 3), 'track': name,
                                       'expected': verdict_d['expected'], 'measured': verdict_d['measured'],
                                       'detail': verdict_d['detail'], 'confidence': verdict_d.get('confidence', 0.6),
                                       'expectedTime': row_item['t'], 'features': verdict_d.get('features')})
                    elif state == 'ok':
                        track_drum[name]['ok'] += 1
                    else:
                        track_drum[name]['unknown'] += 1
                        counts['unknown'] += 1
                        issues.append({'kind': 'unknown', 'time': round(row_item['measuredSec'], 3), 'track': name,
                                       'detail': f'鼓件无法判断：{verdict_d.get("detail", "")}',
                                       'expected': 'clear drum hit', 'measured': 'unclear spectrum', 'confidence': 0.3})
                continue
            # melodic track
            if row_item['measuredSec'] is None:
                track_pitch[name]['skipped' if row_item['verdict'] == 'missing' else 'unknown'] += 1
                pitches_by_track[name] = 'unknown'
                if row_item['verdict'] == 'missing':
                    counts['unknown'] += 1
                    issues.append({'kind': 'unknown', 'time': round(attack['t'], 3), 'track': name,
                                   'expected': 'pitch of the missing attack', 'measured': 'attack not heard',
                                   'detail': '这一击没有起音，音高不作判断', 'confidence': 0.0})
                continue
            if not pitch_check:
                track_pitch[name]['skipped'] += 1
                pitches_by_track[name] = 'skipped'
                if len(tracks) == 1 and low_reliability:
                    row_item['pitchReason'] = '这段音频的起音不足以支撑逐音核对'
                elif not mixed_pitch_warned and len(tracks) > 1:
                    warnings.append('音高：混合音频或同时核多轨时只核对起音；要逐音核对音高，请把 scoreTracks 设为单独一条旋律轨并对它的分轨单独跑。')
                    mixed_pitch_warned = True
                continue
            sub_midis = [int(n['midi']) for n in sub_attack['notes']]
            if not any(24 <= m < 108 for m in sub_midis):
                track_pitch[name]['skipped'] += 1
                pitches_by_track[name] = 'unknown'
                row_item['pitchReason'] = '音高超出逐键核查范围（24–107）'
                continue
            track_pitch[name]['covered'] += 1
            observation = fundamental_obs.get(row_index)
            decision = octave_plan['decisions'].get(row_index) if octave_plan is not None else None
            verdict_p = _pitch_verdict(sub_attack, row_item['measuredSec'], matrix, pitch_times, previous_pitch,
                                       fundamental=observation, octave_decision=decision)
            state = verdict_p.get('state')
            pitches_by_track[name] = state
            for key in ('measuredMidi', 'measuredHz', 'expectedMidi', 'expectedHz', 'deltaSemitones', 'octaveMode'):
                if key in verdict_p:
                    row_item[key] = verdict_p[key]
            if observation is not None:
                row_item['fundamental'] = {key: observation.get(key) for key in
                                           ('state', 'expectedMidi', 'expectedHz', 'measuredMidi', 'measuredNote', 'measuredHz',
                                            'deltaSemitones', 'basis', 'reason') if observation.get(key) is not None}
            if state == 'differs':
                track_pitch[name]['differs'] += 1
                counts['pitch'] += 1
                octave_finding = verdict_p.get('pitchKind') == 'octave'
                issue = {'kind': 'pitch', 'time': round(row_item['t'] if octave_finding else row_item['measuredSec'], 3),
                         'track': name,
                         'expected': verdict_p.get('expected'), 'measured': verdict_p.get('measured'),
                         'detail': verdict_p['detail'], 'confidence': verdict_p.get('confidence', 0.6),
                         'lowCertaintyPcs': verdict_p.get('lowCertaintyPcs', []),
                         'missingNotes': verdict_p.get('absentMidis', []),
                         'extraPcs': verdict_p.get('extraPcs', []),
                         'expectedTime': row_item['t']}
                if octave_finding:
                    issue['measuredTimeSec'] = round(row_item['measuredSec'], 3)
                for key in ('pitchKind', 'scope', 'expectedMidi', 'writtenMidi', 'measuredMidi', 'expectedHz', 'measuredHz',
                            'octaveDeviationSemitones', 'deltaFromScore', 'baselineDeltaSemitones', 'source', 'preset', 'basis'):
                    if key in verdict_p:
                        issue[key] = verdict_p[key]
                if octave_finding and verdict_p.get('scope') == 'track':
                    group_key = (name, verdict_p.get('octaveDeviationSemitones'), verdict_p.get('deltaFromScore'))
                    group = systemic_pitch.setdefault(group_key, {'first': issue, 'count': 0, 'times': []})
                    group['count'] += 1
                    group['times'].append(round(row_item['t'], 3))
                else:
                    issues.append(issue)
            elif state == 'ok':
                track_pitch[name]['ok'] += 1
            else:
                track_pitch[name]['unknown'] += 1
                counts['unknown'] += 1
                unknown_issue = {'kind': 'unknown', 'time': round(row_item['measuredSec'], 3), 'track': name,
                                 'detail': f'音高无法判断：{verdict_p.get("detail", "")}',
                                 'expected': 'clear pitch content', 'measured': 'unclear spectrum', 'confidence': 0.3}
                if observation is not None:
                    unknown_issue['expected'] = _note_name(observation['expectedMidi'])
                    unknown_issue['basis'] = observation.get('reason') or '基频证据不足'
                issues.append(unknown_issue)
            if 'measuredPcs' in verdict_p:
                row_item.setdefault('measuredPcs', verdict_p['measuredPcs'])
        if pitches_by_track:
            row_item['pitchByTrack'] = pitches_by_track
            values = list(pitches_by_track.values())
            row_item['pitch'] = values[0] if len(values) == 1 else ('differs' if 'differs' in values else ('ok' if 'ok' in values else 'skipped'))
        if drums_by_track:
            row_item['drumByTrack'] = drums_by_track
            row_item['drum'] = drums_by_track.get(row_item['tracks'][0], 'unknown')
        previous_pitch = set(attack['pcs'])

    if low_reliability and pitch_check:
        warnings.append('这一遍的起音可靠度不足，音高结论只能当线索。')

    # Tempo statement. Only the spacing between score attacks is measured here.
    # A score can hold several attacks per beat and its rests are not beats, so
    # "60 / interval" is NOT a musical tempo: reporting it as BPM turned a 4 s
    # pad spacing into a fake "15 BPM" and a 0.25 s bass spacing into "240 BPM".
    # State the spacing itself (and the speed ratio against the score); never
    # dress an attack interval up as the take's tempo.
    score_interval, score_irregular = _score_interval(onsets)
    tempo = {'ratio': round(float(ratio_value), 4), 'scoreIntervalSec': None, 'measuredIntervalSec': None,
             'scoreRegular': False, 'bpm': None, 'basis': 'attackSpacing'}
    if score_interval:
        tempo['scoreIntervalSec'] = round(score_interval, 4)
        tempo['scoreRegular'] = bool(score_irregular < 0.04)
        if timing_mode == 'tempo' and abs(ratio_value - 1.0) > 0.015:
            tempo['measuredIntervalSec'] = round(score_interval * ratio_value, 4)
        elif timing_mode == 'drift':
            tempo['ratio'] = round(float(timing['slopeLast']), 4)
    if timing_mode == 'tempo' and abs(ratio_value - 1.0) > 0.015 and tempo['scoreIntervalSec']:
        counts['tempo'] = 1
        issues.append({'kind': 'tempo', 'time': 0.0,
                       'expected': f"谱面相邻起音平均间隔 {tempo['scoreIntervalSec']:.3f} 秒",
                       'measured': f"实测相邻起音平均间隔 {tempo['measuredIntervalSec']:.3f} 秒",
                       'detail': (f"整段的起音间距是谱面的 {(ratio_value - 1) * 100:+.1f}%（约 {ratio_value:.3f} 倍）：这是演奏速度与谱面的比例差异，"
                                  '不是错音，也不是整段偏移；时间差已按这个比例换算过。起音间隔不是节拍，不能当作曲速 BPM。'),
                       'confidence': 0.8 if len(rows) >= 6 else 0.5})
    if timing_mode == 'drift':
        counts['drift'] = 1
        issues.append({'kind': 'drift', 'time': 0.0, 'expected': '拍点匀速（0 秒/分钟）', 'measured': f'{drift_per_minute:+.3f} 秒/分钟',
                       'detail': timing['note'], 'confidence': 0.7})

    systemic_raw_by_track = {}
    for group in systemic_pitch.values():
        first = group['first']
        aggregated = dict(first)
        aggregated.update({'time': group['times'][0], 'lastTimeSec': group['times'][-1],
                           'affectedNotes': group['count'], 'affectedTimes': group['times'],
                           'systemic': True})
        aggregated['detail'] += f" 本次把同轨同向的 {group['count']} 个实测音合并为一项整轨发现，不逐音重复列为孤立错音。"
        issues.append(aggregated)
        track = first.get('track')
        systemic_raw_by_track[track] = systemic_raw_by_track.get(track, 0) + group['count']
    systemic_finding_count = len(systemic_pitch)
    systemic_note_count = sum(group['count'] for group in systemic_pitch.values())
    octave_report = None
    if octave_plan is not None:
        octave_report = {key: value for key, value in octave_plan.items() if key != 'decisions'}
        octave_affected = sum(1 for item in octave_plan['decisions'].values() if item.get('action') == 'differs-octave')
        pitch_affected = sum(1 for item in octave_plan['decisions'].values() if item.get('action') in ('differs-octave', 'differs-pitch'))
        octave_report['octaveAffectedNotes'] = octave_affected
        octave_report['pitchAffectedNotes'] = pitch_affected
        octave_report['octaveIssues'] = octave_affected - systemic_note_count + systemic_finding_count
        octave_report['pitchIssues'] = pitch_affected - systemic_note_count + systemic_finding_count
        octave_report['uncertainNotes'] = sum(1 for item in octave_plan['decisions'].values() if item.get('action') == 'unknown')
    summary = {
        'attacks': len(rows), 'heard': counts['heard'], 'late': counts['late'], 'early': counts['early'],
        'missing': counts['missing'], 'pitchIssues': counts['pitch'] - systemic_note_count + systemic_finding_count,
        'pitchAffectedNotes': counts['pitch'], 'pitchSystemicFindings': systemic_finding_count,
        'pitchSystemicNotes': systemic_note_count, 'drumIssues': counts['drum'],
        'extraOnsets': len(extra_peaks), 'unknown': counts['unknown'], 'onsetGate': round(max(0.8, 0.35 * median_peak_v), 2),
        'reliability': reliability, 'heardRatio': round(ratio_heard, 2),
        'tempoRatio': round(float(tempo['ratio']), 4), 'scoreIntervalSec': tempo['scoreIntervalSec'],
        'measuredIntervalSec': tempo['measuredIntervalSec'], 'scoreRegular': tempo['scoreRegular'],
        # Kept as explicit nulls: this check measures attack spacing, not beats,
        # and will not present an interval-derived number as musical BPM.
        'scoreBpm': None, 'measuredBpm': None, 'bpm': None, 'tempoBasis': 'attackSpacing',
        'driftSecPerMinute': float(drift_per_minute),
        'timingMode': timing_mode,
        'pitchCovered': sum(track_pitch[name]['covered'] for name in track_pitch),
        'pitchUnknown': sum(track_pitch[name]['unknown'] for name in track_pitch),
        'drumCovered': sum(track_drum[name]['covered'] for name in track_drum),
        'drumUnknown': sum(track_drum[name]['unknown'] for name in track_drum),
        'octaveChecked': octave_report['observedNotes'] if octave_report else 0,
        'octaveIssues': octave_report['octaveIssues'] if octave_report else 0,
        'octaveAffectedNotes': octave_report['octaveAffectedNotes'] if octave_report else 0,
        'octaveStatus': octave_report['status'] if octave_report else None,
        'octaveSource': (octave_report.get('source') if octave_report else None),
        'octaveConvention': (octave_report.get('normalKind') if octave_report else None),
        'octaveWholeTrack': bool(octave_report.get('wholeTrack')) if octave_report else False,
    }

    limits = [
        '检查单位是“起音”（谱面同时开始的音算一次），不是逐个音符；一个和弦里少一根弦，只有该音在自己的音高上没有明显能量时才会被指出。',
        '时间误差按这一遍实测的速度走势衡量：整段偏快、偏慢或逐渐变速本身不算错音；只有单个起音明显离开当前速度线才报迟到、抢拍或没奏。',
        '“多出来的起音”只说明音频里有谱面没写的击发，可能来自别的声部、打击乐或噪声，不直接等于多奏。',
    ]
    if pitch_check:
        limits.append(f'音高核对在单轨之间进行：谱面只取「{tracks[0]["name"]}」，音频应是这一轨自己的分轨。逐音核对包含和弦音；短于 {int(REQUIRED_LEVEL_SEC * 1000)} 毫秒的音、能量弱的和声或混合声部不下结论。')
        limits.append('单音起音另读实际基频并按整轨分布判断八度：只有 ABPL 内置来源（ample-bass-p-lite）且明确记录为默认预设（Default／默认／未指定）并稳定统一低八度，才作为已核实的正常音源习惯；不放行其他来源、非默认预设或混合音区。短音只读本音起音后、下一实奏起音前的有效早段，弱基频与强泛音分不清时记为无法判断。整轨固定偏移合并为一项系统性发现并保留受影响音数、时刻与逐音证据，不拆成多个孤立错音；孤立八度偏差仍单独定位。和弦或多音起音仍沿用原来的逐键能量核对，不宣称已排除同音级的和弦八度移动；不把同音名直接当正确。')
    elif drum_check:
        limits.append('鼓组核对在单轨之间进行：音频应是这条鼓轨自己的分轨。鼓件按粗略族别核对（低频鼓、军鼓、金属镲片），底鼓与通鼓之间、开镲/闭镲/吊镲/叮叮镲之间不细分；音色重叠或太轻的一击标为无法判断，不把鼓键当音高。')
    elif len(tracks) > 1:
        limits.append('这次同时核对了多条声部（混音或多轨）：只核对起音、漏奏与走向，不对任何一轨逐音判音高或鼓件。要核对音高或鼓件，把 scoreTracks 设成单独一轨，并对那一轨的分轨单独跑一次。')
    elif tracks and tracks[0]['report']['kind'] == 'drums':
        limits.append('鼓组：这一遍起音可靠度不足，没有逐击核对鼓件，只给起音与漏奏线索。')
    else:
        limits.append('这一轨没有逐音核对音高：起音可靠度不足或谱面包含不支持的条目；起音与漏奏仍按实测给出。')
    if low_reliability:
        limits.insert(0, '这一遍的起音很少对上（只有 '
                      f'{int(round(ratio_heard * 100))}% 的起音找到了落点，另有 {len(extra_peaks)} 处音频起音没有对应音符）：'
                      '这类连奏、人声或弱起音的音频不适合按起音核对，下面的时间和漏奏只能当线索，不能当结论。')
        limits.insert(1, '音高或鼓件核对在这种音频上同样不可靠，所以这次没有给逐音结论。')
    if timing_mode == 'drift':
        limits.append(f"实测速度在变化（约 {drift_per_minute:+.3f} 秒/分钟，前段每拍约为谱面的 {timing['slopeFirst']:.3f} 倍，后段约 {timing['slopeLast']:.3f} 倍）；迟到、抢拍是与邻近实测起音比较，渐变本身不算错音或漏奏。")
    for warning in warnings:
        if warning not in limits:
            limits.append(warning)

    # Per-track coverage ledger.
    reports = []
    tracks_by_name = {track['name']: track for track in tracks}
    for report in score['ledger']:
        item = dict(report)
        name = item['name']
        item['verdicts'] = dict(track_counts.get(name, {'heard': 0, 'late': 0, 'early': 0, 'missing': 0, 'unknown': 0}))
        item['notes'] = len(tracks_by_name[name]['notes']) if name in tracks_by_name else report['notes']
        if item['kind'] == 'drums':
            item['pitch'] = None
            if drum_check and name in track_drum:
                d = track_drum[name]
                item['drum'] = f'逐击核对 {d["covered"]} 处（一致 {d["ok"]}，不符 {d["differs"]}，分不清 {d["unknown"]}）'
            elif len(tracks) == 1 and low_reliability:
                item['drum'] = '起音可靠度不足，未逐击核对鼓件'
            elif not item['notes']:
                item['drum'] = '没有可核查的鼓起音'
            else:
                item['drum'] = '混合核对只核鼓起音，未逐击核对鼓件'
            if item['unsupported']:
                item['note'] = '未支持的条目没有计入起音，也没有被当作正确'
        else:
            if pitch_check and name in track_pitch:
                d = track_pitch[name]
                systemic_here = systemic_raw_by_track.get(name, 0)
                note_findings = d['differs'] - systemic_here + (1 if systemic_here else 0)
                item['pitch'] = f'逐音核对 {d["covered"]} 处起音（一致 {d["ok"]}，不符 {note_findings}，分不清 {d["unknown"]}）；短于 {int(REQUIRED_LEVEL_SEC * 1000)} 毫秒的音不判缺音'
                item['octave'] = octave_report
                if octave_report:
                    item['pitch'] += f"；实际基频核对 {octave_report['observedNotes']} 个单音，八度不符 {octave_report['octaveIssues']}"
                    if systemic_here:
                        item['pitch'] += f"（其中1项整轨规律涉及{systemic_here}个实测音，按整轨发现合并报告）"
            elif len(tracks) == 1 and low_reliability:
                item['pitch'] = '起音可靠度不足，未做音高核对'
            elif not item['notes']:
                item['pitch'] = '没有可核查的旋律音'
            else:
                item['pitch'] = '混合核对只核起音，未逐音核对音高'
            if item['unsupported']:
                item['note'] = '未支持的条目没有计入起音，也没有被当作正确'
        reports.append(item)
    overall = {
        'raw': sum(item['raw'] for item in reports), 'covered': sum(item['covered'] for item in reports),
        'unsupported': sum(item['unsupported'] for item in reports), 'outOfRange': sum(item.get('outOfRange', 0) for item in reports),
        'coveredNotes': sum(item['coveredNotes'] for item in reports),
        'notes': sum(item['notes'] for item in reports), 'tracks': len(reports), 'attacks': len(rows),
    }
    if timing_mode == 'drift':
        alignment_note = timing['note']
    elif timing_mode == 'tempo':
        alignment_note = timing['note']
    elif abs(offset) >= 0.01:
        alignment_note = '整段音频比谱面晚 %.0f 毫秒（已扣掉）' % (offset * 1000) if offset > 0 else '整段音频比谱面早 %.0f 毫秒（已扣掉）' % (-offset * 1000)
    else:
        alignment_note = '音频与谱面基本对齐（偏移小于 10 毫秒）'
    timings['total'] = round(time.perf_counter() - started, 2)
    return {
        'schema': SCHEMA,
        'score': {'title': score['title'], 'path': score['path'],
                  'tracks': [{'name': track['name'], 'notes': len(track['notes']),
                              **{key: value for key, value in track.get('origin', {}).items()
                                 if key in ('source', 'sourceKind', 'preset', 'presetName', 'instrument', 'program', 'bank')}}
                             for track in tracks]},
        'sourceInfo': {'source': origin_info.get('source'), 'preset': origin_info.get('preset') or origin_info.get('presetName'),
                       'instrument': origin_info.get('instrument') if not isinstance(origin_info.get('instrument'), dict) else origin_info['instrument'].get('name'),
                       'abplDefault': _is_abpl_default(origin_info), 'basis': _source_label(origin_info)},
        'audio': {'path': audio_path, 'file': os.path.basename(audio_path), 'durationSec': round(duration, 3), 'kind': kind,
                  'sha256': _file_sha256(audio_path)},
        'alignment': {
            'offsetSec': round(offset, 3),
            'confidence': 0.8 if timing['confirmed'] else 0.0,
            'driftSecPerMinute': float(drift_per_minute),
            'timingMode': timing_mode,
            'windows': windows,
            'tempo': tempo,
            'note': alignment_note,
        },
        'summary': summary,
        'attacks': rows,
        'issues': issues,
        'tracks': reports,
        'coverage': overall,
        'warnings': warnings,
        'limits': limits,
        'timings': timings,
    }


def summarize(detail):
    summary = dict(detail['summary'])
    summary['offsetSec'] = detail['alignment']['offsetSec']
    summary['driftSecPerMinute'] = detail['alignment']['driftSecPerMinute']
    summary['tempoRatio'] = detail['alignment']['tempo']['ratio']
    summary['scoreIntervalSec'] = detail['alignment']['tempo'].get('scoreIntervalSec')
    summary['measuredIntervalSec'] = detail['alignment']['tempo'].get('measuredIntervalSec')
    summary['scoreBpm'] = None
    summary['measuredBpm'] = None
    summary['tempoBasis'] = 'attackSpacing'
    summary['score'] = detail['score']['title']
    summary['tracks'] = [row['name'] for row in detail['score']['tracks']]
    summary['durationSec'] = detail['audio']['durationSec']
    summary['firstIssues'] = detail['issues'][:8]
    summary['trackReports'] = detail.get('tracks') or []
    summary['coverage'] = detail.get('coverage') or None
    summary['warnings'] = detail.get('warnings') or []
    return summary
