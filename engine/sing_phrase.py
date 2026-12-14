# -*- coding: utf-8 -*-
"""逐句演唱的通用做法：句段取界、尾延音接续、句首预卷、按实际发音起点对齐、
每句独立定标。

这一层只做与推理无关的算术，模型推理在 worker.py。做法与四曲试听通过的
逐句版本一致：每句单独合成、单独归到 -6 dBFS 峰值（增益 ±12 dB 限幅），
再按真实时间原位拼回；句首多留一段预卷，渲染后按预测出的发音起点裁掉，
第一字不会被声码器开头的过渡吃掉；句尾空歌词跨过不超过 0.32 秒的短停顿
仍按延音接上，更长的停顿保留为停顿，时间一秒不吞。

音符一律四字段：起始秒、时长秒、MIDI、歌词；时间是绝对时间。
"""
from __future__ import annotations

import wave

import numpy as np

SAMPLE_RATE = 44100
PRE_ROLL_SEC = 1.0      # 句首预卷：开头过渡落在预卷里，不落在第一字上
KEEP_TAIL_SEC = 0.32    # 句尾空歌词跨过短停顿接续的上限
TARGET_PEAK_DB = -6.0   # 每句各自归到这个峰值，跨句不联动
MAX_GAIN_DB = 12.0      # 单句增益限幅，避免把极弱的气声拉成噪声
PAD_RATIO_LIMIT = 0.5   # 缺得比句段一半还多说明渲染异常，宁可报错
EPS = 1e-6


def db(value):
    return round(float(20 * np.log10(max(1e-9, float(value)))), 2)


def lyric_of(note):
    return str(note[3]).strip() if len(note) > 3 and note[3] is not None else ""


def phrase_layout(notes):
    """一句的四字段音符 → 句段与接续后的音符。

    句首没有词（上一句的延音）的音不唱，但它的时间留在句段里，由调用方补
    等长静音，句段起点始终是这一句的第一个音；句尾的空歌词跨过不超过
    KEEP_TAIL_SEC 的停顿接续到前一个字，更长的停顿原样保留（时间不吞）。
    """
    if not notes:
        raise ValueError("本句没有音符")
    rows = []
    for raw in notes:
        if len(raw) < 3:
            raise ValueError(f"音符格式不对：{raw!r}")
        midi = None if raw[2] is None else int(raw[2])
        rows.append([float(raw[0]), float(raw[1]), midi, lyric_of(raw)])
    rows.sort(key=lambda row: row[0])
    for row in rows:
        if row[1] <= 0:
            raise ValueError(f"音符时长必须大于 0：{row!r}")

    first_sung = next((index for index, row in enumerate(rows) if row[3]), None)
    if first_sung is None:
        raise ValueError("本句没有可唱词")

    kept = [list(row) for row in rows[first_sung:]]
    bridges = []
    for index in range(len(kept) - 1, 0, -1):
        current, following = kept[index - 1], kept[index]
        if following[3]:
            break
        gap = round(following[0] - (current[0] + current[1]), 6)
        if EPS < gap <= KEEP_TAIL_SEC:
            current[1] = round(following[0] - current[0], 6)
            bridges.append({"at": round(following[0], 4), "gap": gap})

    start = round(rows[0][0], 6)
    end = round(max(row[0] + row[1] for row in kept), 6)
    if end - start <= EPS:
        raise ValueError("句段长度无效")
    return {
        "start": start,
        "end": end,
        "notes": kept,
        "lead_seconds": round(rows[first_sung][0] - start, 6),
        "lead_notes": [list(row) for row in rows[:first_sung]],
        "bridges": bridges,
    }


def to_ds_score(layout):
    """句段 → 送进转换器的四字段：句首留预卷，第一字落在预卷之后。"""
    base = layout["start"]
    return [
        [round(PRE_ROLL_SEC + (row[0] - base), 6), row[1], row[2], row[3]]
        for row in layout["notes"]
    ]


def head_phones(notes):
    """转换结果里，第一个真正的音之前有多少个音素（休止各占一个 SP）。"""
    first = next((index for index, note in enumerate(notes) if not note.get("rest")), None)
    if first is None:
        raise ValueError("没有可唱的音符")
    return sum(len(note.get("phones") or []) for note in notes[:first])


def lead_seconds(notes):
    """转换结果里第一字之前到底有多少静音（预卷 + 句首唱不出来的音）。

    谱面上有词、词表里却查不到读音的音会被降级成静音；这时第一字比句段
    起点晚，产物前面要补的静音也跟着变长，后面的音不会被提前。
    """
    first = next((index for index, note in enumerate(notes) if not note.get("rest")), None)
    if first is None:
        raise ValueError("没有可唱的音符")
    before = sum(float(note["dur"]) for note in notes[:first])
    return max(0.0, round(before - PRE_ROLL_SEC, 6))


def onset_seconds(phrase_durations, head):
    """按预测出的音素时长算第一字的实际发音起点。"""
    durations = np.asarray(phrase_durations, dtype=np.float64).ravel()
    if head < 0 or head > len(durations):
        raise ValueError(f"音素时长数量对不上：需要 {head} 个，实际 {len(durations)}")
    return float(durations[:head].sum())


def place_take(wav, layout, onset, sample_rate, lead_seconds=None):
    """把渲染结果按实际起点裁到句段上，句首没有词的音补等长静音。

    返回 (句段长度的样本, 摆放信息)。缺得太多（声码器没唱完）直接报错，不拿
    静音冒充演唱；缺得少（尾部正常衰减）才补零。
    """
    frames = int(round((layout["end"] - layout["start"]) * sample_rate))
    lead_sec = layout["lead_seconds"] if lead_seconds is None else float(lead_seconds)
    lead = int(round(max(0.0, lead_sec) * sample_rate))
    if frames <= lead:
        raise ValueError("句段短于句首静音")
    cut = int(round(float(onset) * sample_rate))
    data = np.asarray(wav, dtype=np.float64).ravel()
    if cut < 0:
        raise ValueError(f"对齐点为负：{cut}")
    if cut >= len(data):
        raise ValueError("渲染起点超出音频")

    want = frames - lead
    segment = data[cut:cut + want]
    missing = max(0, want - len(segment))
    padded = missing
    if missing > frames * PAD_RATIO_LIMIT:
        raise ValueError(f"渲染长度异常：缺 {missing / float(sample_rate):.3f} 秒")
    if missing:
        segment = np.concatenate([segment, np.zeros(missing, dtype=np.float64)])

    placed = np.zeros(frames, dtype=np.float64)
    placed[lead:lead + len(segment)] = segment
    return placed, {"cut": cut, "leadFrames": lead, "paddedFrames": padded, "frames": frames}


def level_take(take):
    """整句归一到 -6 dBFS 峰值，增益最多正负 12 dB；静音按失败报错。"""
    peak = float(np.max(np.abs(take))) if len(take) else 0.0
    if peak < 1e-6:
        raise ValueError("本句没有唱出声音")
    gain = 10 ** (TARGET_PEAK_DB / 20) / peak
    limit = 10 ** (MAX_GAIN_DB / 20)
    gain = float(np.clip(gain, 1 / limit, limit))
    scaled = np.clip(np.asarray(take, dtype=np.float64) * gain, -1.0, 1.0)
    pcm = np.round(scaled * 32767).astype(np.int16)
    rms = float(np.sqrt(np.mean(np.asarray(take, dtype=np.float64) ** 2)))
    return pcm, db(peak), db(rms), round(float(20 * np.log10(gain)), 2)


def write_wav(path, pcm, sample_rate):
    """16 位单声道 WAV，采样率与推理由声库决定。"""
    with wave.open(str(path), "wb") as writer:
        writer.setnchannels(1)
        writer.setsampwidth(2)
        writer.setframerate(int(sample_rate))
        writer.writeframes(np.asarray(pcm, dtype=np.int16).tobytes())
