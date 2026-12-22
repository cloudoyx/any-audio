# -*- coding: utf-8 -*-
"""One music analysis: beats, bars, key, and chords per beat and per bar.

The stages are separate modules on purpose. `ears_beats` owns the beat model and
the bar phase, `ears_harmony` owns the pitch, bass, key and chord work. This file
joins them into the document a caller reads, and keeps every join honest:

* `meter.identified` says whether a bar length was actually supported by the
  downbeat marks or is the default four-beat grouping. The bars exist either way,
  and the answer never presents a default as an identified time signature.
* Beats the tidy step filled in are marked `added`; the detected count stays
  visible next to it.
* Chords keep the beam margin that produced them, and the beats with a thin
  margin are listed for re-listening rather than rounded up into certainty.

Nothing is cached to disk here beyond the caller's own `music.json`, and no
model is downloaded: a missing beat component fails as a named component.
"""

from __future__ import annotations

import os
import time

import numpy as np

import ears_beats
import ears_harmony

SCHEMA = 'anyaudio-music-v1'


def _bar_map(bars, beat_count):
    """Beat index -> (bar row, position in bar), for the table the caller reads."""
    mapping = {}
    for bar in bars:
        for beat in range(bar['fromBeat'], min(bar['toBeat'], beat_count)):
            mapping[beat] = (bar, beat - bar['fromBeat'])
    return mapping


def _bar_chords(bar, beat_rows):
    """Run-length chord names inside one bar, plus the chord that holds most of it."""
    rows = beat_rows[bar['fromBeat']:bar['toBeat']]
    runs = []
    for row in rows:
        if runs and runs[-1]['sym'] == row['sym']:
            runs[-1]['toBeat'] = row['beat'] + 1
        else:
            runs.append({'sym': row['sym'], 'fromBeat': row['beat'], 'toBeat': row['beat'] + 1})
    scored = {}
    for row in rows:
        if row['sym'] == 'N':
            continue
        scored[row['sym']] = scored.get(row['sym'], 0) + 1
    chord = max(scored, key=scored.get) if scored else 'N'
    return chord, runs


def _bar_candidates(bar, internal):
    """The same template fit, run once on the bar's mean chroma and its majority bass."""
    if bar['toBeat'] <= bar['fromBeat']:
        return []
    columns = internal['matrix'][bar['fromBeat']:bar['toBeat']]
    bass = internal['bassBeats'][bar['fromBeat']:bar['toBeat']]
    confidence = internal['bassConfidence'][bar['fromBeat']:bar['toBeat']]
    majority = int(np.argmax(np.bincount(bass.astype(int)))) if len(bass) else 0
    row = columns.mean(axis=0)[None, :]
    emissions = ears_harmony.chord_emissions(row, np.array([majority], np.int16),
                                             np.array([float(confidence.mean())], np.float32))
    return ears_harmony._top_candidates(emissions[0])


def summarize(detail):
    """The short answer: what a caller can read without opening the detail file."""
    beats = detail['beats']
    chords = [row for row in detail['chords'] if row['sym'] != 'N']
    if detail.get('run', {}).get('mode') == 'harmony-only':
        low = detail['lowConfidence']
        return {
            'bpm': None, 'tempoKnown': False, 'beats': None, 'bars': None,
            'beatsAdded': None, 'beatsUncertain': None, 'beatsPerBar': None,
            'meterIdentified': None, 'meterName': None, 'halfBar': None,
            'key': detail['key']['name'], 'keyTop3': [row['key'] for row in detail['key']['top3']],
            'analysisUnit': 'fixed-window', 'windowSec': detail['run']['windowSec'],
            'windows': len(detail.get('windows', [])), 'chordWindows': len(chords),
            'chordChanges': len(chords), 'lowConfidenceBeats': None, 'silenceBeats': None,
            'lowConfidenceWindows': len(low.get('chordWindows', [])),
            'silenceWindows': len(low.get('silenceWindows', [])),
            'harmonyDegraded': True, 'beatModelAvailable': False,
            'missingComponent': detail['run'].get('missingComponent', 'music'),
            'tailNoBeatSec': None, 'macroBeatBpm': None, 'firstBars': [],
            'notes': detail.get('notes', [detail['tempo']['note']]),
        }
    bars = detail['bars']
    first_bars = [{'index': bar['index'], 'startSec': bar['startSec'], 'endSec': bar['endSec'],
                   'chord': bar['chord'],
                   'candidates': [row['sym'] for row in bar.get('candidates', [])],
                   **({'pickup': True} if bar['pickup'] else {})}
                  for bar in bars[:8]]
    return {
        'bpm': detail['tempo']['bpm'],
        'beats': len(beats),
        'beatsAdded': detail['tempo']['filled'],
        'beatsUncertain': len(detail['tempo'].get('uncertainRuns') or []),
        'analysisUnit': 'beat',
        'beatsPerBar': detail['meter']['beatsPerBar'],
        'meterIdentified': detail['meter']['identified'],
        'meterName': detail['meter'].get('meterName'),
        'meterNote': detail['meter'].get('note'),
        'meterConfidence': detail.get('rhythm', {}).get('meterConfidence', 'insufficient'),
        'meterCandidates': detail.get('rhythm', {}).get('meterCandidates', []),
        'tempoAmbiguous': bool(detail.get('tempo', {}).get('ambiguous')),
        'alternativeBpm': detail.get('tempo', {}).get('alternativeBpm'),
        'rhythmNote': detail.get('tempo', {}).get('rhythmNote', ''),
        'subdivision': detail.get('rhythm', {}).get('subdivision'),
        'halfBar': detail['meter'].get('halfBar'),
        'key': detail['key']['name'],
        'keyTop3': [row['key'] for row in detail['key']['top3']],
        'bars': len(bars),
        'chordChanges': len(chords),
        'lowConfidenceBeats': len(detail['lowConfidence'].get('chordBeats', [])),
        'silenceBeats': len(detail['lowConfidence'].get('silenceBeats', [])),
        'lowConfidenceWindows': len(detail['lowConfidence'].get('chordWindows', [])),
        'silenceWindows': len(detail['lowConfidence'].get('silenceWindows', [])),
        'tempoKnown': detail.get('tempo', {}).get('bpm') is not None,
        'tailNoBeatSec': detail.get('tail', {}).get('noBeatAfterLastBeatSec'),
        'macroBeatBpm': (round(detail['tempo']['bpm'] / 3, 1)
                         if detail['meter']['beatsPerBar'] == 6 and detail['tempo']['bpm'] else None),
        'firstBars': first_bars,
        'notes': [detail['tempo']['note'], detail['meter']['note']],
    }


def _bands(samples, sr):
    """Low / mid / high energy and percussiveness per 0.5 s, for section cues.

    These numbers describe where the energy sits, not which instrument made it:
    naming an instrument from a band ratio would be a guess, and the answer says
    so instead of guessing.
    """
    hop = int(sr * 0.5)
    rows = []
    window = np.hanning(2048).astype(np.float32)
    freqs = np.fft.rfftfreq(2048, 1.0 / sr)
    low = freqs < 250
    mid = (freqs >= 250) & (freqs < 2000)
    high = freqs >= 2000
    for start in range(0, max(0, len(samples) - 2048), hop):
        block = np.asarray(samples[start:start + 2048], np.float32)
        spectrum = np.abs(np.fft.rfft(block * window)) ** 2
        total = float(spectrum.sum()) + 1e-12
        rows.append({
            't': start / sr,
            'rms': float(np.sqrt(np.mean(block ** 2))),
            'low': float(spectrum[low].sum()) / total,
            'mid': float(spectrum[mid].sum()) / total,
            'high': float(spectrum[high].sum()) / total,
        })
    return rows


def _sections(rows, duration, min_sec=8.0):
    """Split on sustained changes of the band profile; say so when it is unclear."""
    if len(rows) < 8:
        return []
    profile = np.array([[row['low'], row['mid'], row['high']] for row in rows])
    level = np.array([row['rms'] for row in rows])
    edges = [0]
    for index in range(4, len(rows) - 4):
        before = profile[max(0, index - 8):index].mean(axis=0)
        after = profile[index:index + 8].mean(axis=0)
        change = float(np.abs(after - before).sum())
        loud = abs(20 * np.log10(max(level[index:index + 8].mean(), 1e-9) / max(level[max(0, index - 8):index].mean(), 1e-9)))
        if change > 0.35 and loud > 6.0 and (index - edges[-1]) * 0.5 >= min_sec:
            edges.append(index)
    edges.append(len(rows) - 1)
    out = []
    for number in range(len(edges) - 1):
        first, last = edges[number], edges[number + 1]
        if last - first < 4:
            continue
        block = profile[first:last]
        mean = block.mean(axis=0)
        level_db = 20 * np.log10(max(float(level[first:last].mean()), 1e-9))
        dominant = ('低频为主' if mean[0] >= max(mean[1], mean[2])
                    else '中频为主' if mean[1] >= mean[2] else '高频为主')
        out.append({
            'index': number + 1,
            'startSec': round(first * 0.5, 2),
            'endSec': round(last * 0.5, 2),
            'levelDb': round(level_db, 1),
            'low': round(float(mean[0]), 3), 'mid': round(float(mean[1]), 3), 'high': round(float(mean[2]), 3),
            'cue': dominant,
        })
    return out


def _harmony_only(samples, signal_seconds, duration, step=2.0):
    """Harmony when Beat This! is unavailable. Frames are two-second windows, never beats."""
    started = time.perf_counter()
    harmony = ears_harmony.analyze_windows(samples, duration or signal_seconds, step=step)
    if harmony is None:
        return None
    harmony['timings']['total'] = round(time.perf_counter() - started, 3)
    return harmony


def analyze(path, model_dir, ffmpeg='ffmpeg', threads=4, duration=None, fallback=False):
    """Analyse one audio file; fallback returns harmony-only when the beat model is absent."""
    started = time.perf_counter()
    timings = {}
    samples = ears_beats.decode_mono(path, ffmpeg=ffmpeg)
    timings['decode'] = round(time.perf_counter() - started, 3)
    signal_seconds = len(samples) / float(ears_beats.SR)

    if fallback and not ears_beats.model_complete(model_dir):
        band_rows = _sections(_bands(samples, ears_beats.SR), signal_seconds)
        harmony = _harmony_only(samples, signal_seconds, duration)
        if harmony is None:
            raise ValueError('audio too short for harmony analysis (needs at least two seconds)')
        timings['harmony'] = harmony['timings']['total']
        timings['total'] = round(time.perf_counter() - started, 3)
        note = ('节拍模型未安装：没有测出拍速、拍点、拍号或小节。下面的调性、低音与逐段和弦'
                '来自每 2.00 秒一个固定时间窗的频谱分析，窗边界不是拍点；和弦与低音只是候选，需复听。')
        return {
            'schema': SCHEMA,
            'source': {'file': os.path.basename(path), 'durationSec': round(signal_seconds, 3),
                       'sampleRate': ears_beats.SR, 'channels': 1,
                       'decode': 'ffmpeg 解码为 22050 Hz 单声道浮点，0 秒 = 文件开头'},
            'engine': {'beats': None, 'harmony': 'anyaudio-harmony-v1（固定模板与阈值，不用和弦模型）',
                       'frameRate': None},
            'run': {'mode': 'harmony-only', 'beatModelAvailable': False,
                    'missingComponent': 'music', 'analysisUnit': 'fixed-window', 'windowSec': 2.0},
            'tempo': {'bpm': None, 'note': note},
            'meter': None, 'beats': [], 'downbeats': [], 'bars': [],
            'tail': {'lastBeatSec': None, 'noBeatAfterLastBeatSec': None},
            'arrangement': {'sections': band_rows,
                            'note': '这些段落按频段能量分布和电平变化切分，写的是能量落在低/中/高频，不指认具体乐器。'},
            'key': harmony['key'], 'localKeys': harmony['localKeys'],
            'localKeyWindows': [],
            'windows': harmony['beats'],
            'chords': harmony['chords'], 'bass': harmony['bass'],
            'lowConfidence': harmony['lowConfidence'], 'params': harmony['params'],
            'notes': [note], 'timings': {**timings, 'harmonyStages': harmony['timings']},
        }

    t0 = time.perf_counter()
    prediction = ears_beats.predict(samples, model_dir, threads=threads)
    timings['beats'] = round(time.perf_counter() - t0, 3)

    flux, flux_fps = ears_beats.onset_strength(samples)
    tidied = ears_beats.tidy(prediction['beats'], flux, flux_fps)
    grid = [row['t'] for row in tidied['beats']]
    meter = ears_beats.meter_phase(grid, prediction['downbeats'])
    rhythm = ears_beats.rhythm_credibility(grid, meter, flux, flux_fps)
    bar_rows = ears_beats.bars(grid, meter, signal_seconds)
    band_rows = _sections(_bands(samples, ears_beats.SR), signal_seconds)

    t0 = time.perf_counter()
    harmony = ears_harmony.analyze(samples, grid, duration or signal_seconds)
    timings['harmony'] = round(time.perf_counter() - t0, 3)
    internal = harmony.pop('_internal')

    beat_rows = harmony['beats']
    mapping = _bar_map(bar_rows, len(beat_rows))
    for index, row in enumerate(beat_rows):
        row['added'] = bool(tidied['beats'][index]['added']) if index < len(tidied['beats']) else False
        row['source'] = str(tidied['beats'][index].get('source', 'model')) if index < len(tidied['beats']) else 'model'
        bar = mapping.get(index)
        row['bar'] = bar[0]['index'] if bar else None
        row['beatInBar'] = bar[1] + 1 if bar else None

    bars = []
    for bar in bar_rows:
        chord, runs = _bar_chords(bar, beat_rows)
        bars.append({**bar, 'chord': chord, 'chords': runs,
                     'candidates': _bar_candidates(bar, internal)})

    stable = float(tidied['stableSec'] or 0.0)
    if stable <= 0 and len(grid) > 1:
        stable = float(np.median(np.diff(grid)))
    filled = tidied['counts']['filled']
    uncertain = tidied.get('uncertain') or []
    if filled:
        tempo_note = (f'模型直接检出 {tidied["counts"]["detected"]} 个拍点，其中 {filled} 个拍间距是两倍，'
                      '已按前后稳定、严格倍数、对得上网格且中点有起音这四条补出细分（补出的拍标为 fill-half，'
                      '原始拍一个没动）；BPM 按补拍后的网格算。')
    else:
        tempo_note = f'模型直接检出 {tidied["counts"]["detected"]} 个拍点，未补拍。'
    if uncertain:
        spans = '、'.join(f'{row["fromSec"]:.1f}–{row["toSec"]:.1f}s' for row in uncertain[:4])
        tempo_note += (f'另有 {len(uncertain)} 段拍间距也是两倍，但没通过补拍条件（{uncertain[0]["reason"]}），'
                       f'{spans} 保留原样未拆——这段可能是真实变速，要听一下再定。')
    bpm = round(60.0 / stable, 2) if stable > 0 else None

    timings['total'] = round(time.perf_counter() - started, 3)
    return {
        'schema': SCHEMA,
        'source': {
            'file': os.path.basename(path),
            'durationSec': round(signal_seconds, 3),
            'sampleRate': ears_beats.SR,
            'channels': 1,
            'decode': 'ffmpeg 解码为 22050 Hz 单声道浮点，0 秒 = 文件开头',
        },
        'engine': {
            'beats': 'Beat This! final0 (ONNX Runtime CPU)',
            'harmony': 'anyaudio-harmony-v1（固定模板与阈值，不用和弦模型）',
            'frameRate': ears_beats.FPS,
        },
        'run': {'mode': 'beats-and-harmony', 'beatModelAvailable': True},
        'tempo': {
            'bpm': bpm,
            'stableIntervalSec': round(stable, 4) if stable > 0 else None,
            'detected': tidied['counts']['detected'],
            'filled': filled,
            'fillTimes': tidied.get('fills', []),
            'uncertainRuns': uncertain,
            'shortIntervals': tidied['counts']['short'],
            'longIntervals': tidied['counts']['long'],
            'note': tempo_note,
            'ambiguous': rhythm['tempo']['ambiguous'],
            'alternativeBpm': rhythm['tempo']['alternativeBpm'],
            'macroBeatBpm': rhythm['tempo'].get('macroBeatBpm'),
            'rhythmNote': rhythm['tempo']['note'],
            'evidence': rhythm['tempo'].get('evidence'),
        },
        'meter': {**meter, 'confidence': rhythm['meterConfidence'], 'credibilityNote': rhythm['meterNote']},
        'rhythm': rhythm,
        'beats': beat_rows,
        'downbeats': prediction['downbeats'],
        'bars': bars,
        'tail': {
            'lastBeatSec': round(float(grid[-1]), 3) if grid else None,
            # Beats stop here; whether the rest is silence or a sustained tail is
            # not something a beat detector can say, so the name says only that.
            'noBeatAfterLastBeatSec': round(max(0.0, signal_seconds - float(grid[-1])), 3) if grid else None,
        },
        'arrangement': {
            'sections': band_rows,
            'note': ('这些段落按频段能量分布和电平变化切分，写的是能量落在低/中/高频，'
                     '不指认具体乐器：从频谱判断是吉他还是钢琴并不可靠，这里不给结论。'
                     if band_rows else '这段音频的能量变化不足以切出段落，配器线索给不出来。'),
        },
        'key': harmony['key'],
        'localKeys': harmony['localKeys'],
        'chords': harmony['chords'],
        'bass': harmony['bass'],
        'lowConfidence': harmony['lowConfidence'],
        'params': harmony['params'],
        'timings': {**timings, 'harmonyStages': harmony['timings']},
    }
