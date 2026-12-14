# -*- coding: utf-8 -*-
"""engine/sing_phrase.py 单测：句段、尾延音、预卷、起点裁剪、逐句定标。

覆盖：
  * 句首没有词的音不唱但时间保留，句段起点仍是这一句第一个音；
  * 句尾空歌词跨不超过 0.32 秒的短停顿按延音接上，更长的停顿原样保留；
  * 预卷把第一字放到 1.0 秒之后，第一字的 DS 起点含这段预卷；
  * 按实际发音起点裁剪，句首长静音补在前面，整段长度等于句段长度；
  * 缺得太多直接报错（不拿静音冒充演唱），缺得少才补零；
  * 每句归到 -6 dBFS 峰值，增益 ±12 dB 限幅，全静音报错。

不加载推理模型。运行：<singing python> -X utf8 test/singing-phrase.py
"""
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "engine"))
import sing_phrase as sp  # noqa: E402

PASS = 0
FAIL = 0
RATE = 44100


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"ok   {name}")
    else:
        FAIL += 1
        print(f"FAIL {name}  {detail}")


# ---- 1. 句段：句首空词不唱但占时间 ----
layout = sp.phrase_layout([[0.0, 0.5, 60, ""], [0.5, 0.5, 62, "月"], [1.0, 0.5, 64, "光"]])
check("句段起点仍是句首音", layout["start"] == 0.0, str(layout["start"]))
check("句首空词计入前静音", abs(layout["lead_seconds"] - 0.5) < 1e-9, str(layout["lead_seconds"]))
check("句首空词不进演唱音符", [n[3] for n in layout["notes"]] == ["月", "光"], str(layout["notes"]))
check("句段终点是最后一个音结束", abs(layout["end"] - 1.5) < 1e-9, str(layout["end"]))
check("句首空词有记录", len(layout["lead_notes"]) == 1, str(layout["lead_notes"]))

# ---- 2. 尾延音：短停顿接上，长停顿保留 ----
short = sp.phrase_layout([[0.0, 0.5, 60, "月"], [0.5, 0.5, 62, "光"], [1.12, 0.6, 64, ""]])
check("短停顿的尾延音接上（前音延到 1.12）", abs(short["notes"][1][1] - 0.62) < 1e-9, str(short["notes"]))
check("短停顿接上后句段到 1.72", abs(short["end"] - 1.72) < 1e-9, str(short["end"]))
check("短停顿有接续记录", len(short["bridges"]) == 1, str(short["bridges"]))

long = sp.phrase_layout([[0.0, 0.5, 60, "月"], [1.2, 0.6, 64, ""]])
check("超过 0.32 秒的停顿不接（前音仍是 0.5）", long["notes"][0][1] == 0.5, str(long["notes"]))
check("长停顿的尾静音仍占时间（句段到 1.8）", abs(long["end"] - 1.8) < 1e-9, str(long["end"]))

edge = sp.phrase_layout([[0.0, 0.5, 60, "月"], [0.82, 0.4, 64, ""]])
check("正好 0.32 秒的停顿接上", abs(edge["notes"][0][1] - 0.82) < 1e-9, str(edge["notes"]))

check("句尾空词不影响被唱的字", [n[3] for n in short["notes"]] == ["月", "光", ""], str(short["notes"]))

# ---- 3. 预卷与发音结构 ----
notes = [[0.0, 0.5, 60, "不"], [0.5, 0.5, 62, "明"]]
layout = sp.phrase_layout(notes)
score = sp.to_ds_score(layout)
check("第一字落在预卷之后", abs(score[0][0] - sp.PRE_ROLL_SEC) < 1e-9, str(score))
check("第二个音相对时间不变", abs(score[1][0] - (sp.PRE_ROLL_SEC + 0.5)) < 1e-9, str(score))
check("句首有词的句段前静音为 0", layout["lead_seconds"] == 0.0, str(layout["lead_seconds"]))

converted = [
    {"phones": ["SP"], "rest": True, "midi": None, "dur": 1.02},
    {"phones": ["zh/b"], "rest": False, "midi": 60, "dur": 0.5},
    {"phones": [], "rest": False, "midi": 62, "slur": 1, "dur": 0.5},
]
check("第一个真音之前的音素数 = 1（预卷休止）", sp.head_phones(converted) == 1, str(sp.head_phones(converted)))
check("前静音按转换结果算（预卷多出的部分）", abs(sp.lead_seconds(converted) - 0.02) < 1e-9,
      str(sp.lead_seconds(converted)))
check("发音起点按音素时长求和", abs(sp.onset_seconds([1.02, 0.08, 0.5], 1) - 1.02) < 1e-9, "")
try:
    sp.onset_seconds([0.5], 3)
    check("音素数量对不上要报错", False, "no error")
except ValueError as exc:
    check("音素数量对不上要报错", "音素时长数量对不上" in str(exc), str(exc))

# ---- 4. 按实际起点裁剪 ----
take_seconds = 1.0
tone = 0.4 * np.sin(np.arange(int(take_seconds * RATE)) / 30.0)
rendered = np.concatenate([np.zeros(int(1.0 * RATE)), tone])

layout = sp.phrase_layout([[0.0, 0.5, 60, "不"], [0.5, 0.5, 62, "明"]])
placed, info = sp.place_take(rendered, layout, 1.0, RATE)
check("裁剪从预测出的发音起点开始", info["cut"] == RATE, str(info))
check("整段长度等于句段长度", len(placed) == RATE, f'{len(placed)}')
check("裁剪后第 0 帧就是第一字", np.allclose(placed, tone), f'{placed[:3]} vs {tone[:3]}')
check("裁剪没有补零", info["paddedFrames"] == 0, str(info))

wide = sp.phrase_layout([[0.0, 0.5, 60, ""], [0.5, 1.0, 62, "明"]])
placed_wide, info_wide = sp.place_take(rendered, wide, 1.0, RATE)
check("句首空词补等长静音", info_wide["leadFrames"] == int(0.5 * RATE), str(info_wide))
check("补的静音真的静音", float(np.max(np.abs(placed_wide[:info_wide["leadFrames"]]))) == 0.0, "")
check("补静音后仍从第一字开始发声",
      np.allclose(placed_wide[info_wide["leadFrames"]:], tone), "")

lead = int(0.02 * RATE)
placed_lead, info_lead = sp.place_take(rendered, layout, 1.0, RATE, lead_seconds=0.02)
check("首字唱不出时按实际发声位置补静音", info_lead["leadFrames"] == lead, str(info_lead))
check("首字唱不出时后面的音不被提前",
      np.allclose(placed_lead[lead:], tone[: len(placed_lead) - lead]), "")

short_render = np.concatenate([np.zeros(RATE), tone[: int(0.7 * RATE)]])
_, padded = sp.place_take(short_render, layout, 1.0, RATE)
check("尾部缺得少就补零", padded["paddedFrames"] > 0, str(padded))
try:
    sp.place_take(np.zeros(RATE), layout, 4.0, RATE)
    check("渲染起点超出音频要报错", False, "no error")
except ValueError as exc:
    check("渲染起点超出音频要报错", "超出音频" in str(exc), str(exc))
try:
    sp.place_take(np.concatenate([np.zeros(RATE), tone[: int(0.05 * RATE)]]), layout, 1.0, RATE)
    check("缺得比一半还多要报错（不拿静音冒充）", False, "no error")
except ValueError as exc:
    check("缺得比一半还多要报错（不拿静音冒充）", "渲染长度异常" in str(exc), str(exc))

# ---- 5. 逐句定标 ----
quiet = 0.2 * np.sin(np.arange(RATE) / 30.0)
pcm, peak_db, rms_db, gain_db = sp.level_take(quiet)
peak_after = float(np.max(np.abs(pcm.astype(np.float64) / 32768.0)))
check("弱句归到 -6 dBFS 附近", abs(peak_after - 10 ** (-6.0 / 20)) < 0.005, str(peak_after))
check("弱句增益为正且不超过 12 dB", 0 < gain_db <= 12.0 + 1e-9, str(gain_db))
check("峰值记录的是定标前", abs(peak_db - (-13.98)) < 0.5, str(peak_db))

loud = np.clip(2.5 * np.sin(np.arange(RATE) / 30.0), -1, 1)
_, _, _, gain_down = sp.level_take(loud)
check("过载句只衰减，不放大", gain_down < 0, str(gain_down))
check("衰减不超过 12 dB", gain_down >= -12.0 - 1e-9, str(gain_down))

tiny = 1e-5 * np.sin(np.arange(RATE) / 30.0)
pcm_tiny, _, _, gain_tiny = sp.level_take(tiny)
check("极弱句的增益封顶 12 dB", abs(gain_tiny - 12.0) < 1e-6, str(gain_tiny))
check("封顶后不会到 -6 dBFS", float(np.max(np.abs(pcm_tiny.astype(np.float64) / 32768.0))) < 0.3, "")

try:
    sp.level_take(np.zeros(RATE))
    check("全静音按失败报错", False, "no error")
except ValueError as exc:
    check("全静音按失败报错", "没有唱出声音" in str(exc), str(exc))

# ---- 6. 写盘与时长 ----
import tempfile  # noqa: E402

with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp) / "take.wav"
    sp.write_wav(path, pcm, RATE)
    import wave  # noqa: E402

    with wave.open(str(path), "rb") as reader:
        check("写盘是单声道 16 位 44.1k", reader.getnchannels() == 1 and reader.getsampwidth() == 2
              and reader.getframerate() == RATE and reader.getnframes() == RATE,
              f"{reader.getnchannels()} {reader.getsampwidth()} {reader.getframerate()} {reader.getnframes()}")

print(f"\n{PASS}/{PASS + FAIL} passed")
sys.exit(1 if FAIL else 0)
