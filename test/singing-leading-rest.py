# -*- coding: utf-8 -*-
"""句首额外休止的标记与裁剪（engine/score.py + engine/worker.py）。

覆盖：
  * 清声母起句时转换器标出真实多补的 0.15 秒，并给出 leading_rest_sec；
  * 浊响音起句不补、不报；
  * 前面已有休止时不再补，句子不会被推晚；
  * 裁剪只删这段静音，后面的音逐样本不变。

运行：<formal python> -X utf8 test/singing-leading-rest.py
"""
import json
import sys
import tempfile
import wave
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "engine"))
from score import ScoreConverter  # noqa: E402

PASS = 0
FAIL = 0


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"ok   {name}")
    else:
        FAIL += 1
        print(f"FAIL {name}  {detail}")


PHONES = {"SP", "zh/m", "zh/ing", "zh/b", "zh/u", "zh/y", "zh/ou", "zh/h", "zh/e",
          "zh/d", "zh/i", "zh/ian", "zh/q", "zh/ing"}
READING = {"明": "ming", "不": "bu", "有": "you", "何": "he", "点": "dian", "前": "qian"}
PINYIN = {"ming": ["zh/m", "zh/ing"], "bu": ["zh/b", "zh/u"], "you": ["zh/y", "zh/ou"],
          "he": ["zh/h", "zh/e"], "dian": ["zh/d", "zh/ian"], "qian": ["zh/q", "zh/ian"]}

conv = ScoreConverter(PHONES, PINYIN, pinyin_fn=lambda run: [READING[ch] for ch in run])


def convert(notes):
    ds, got, text, lang = conv.convert(notes)
    return ds, got, text


# 1. 清声母起句：标出 0.15 秒，第一音前是休止
ds, notes, _ = convert([[0.0, 1.0, 60, "不"]])
check("清声母起句 reported leading_rest_sec=0.15", ds.get("leading_rest_sec") == 0.15, str(ds.get("leading_rest_sec")))
check("清声母起句 first note is the inserted rest", notes[0]["rest"] is True and notes[0].get("leading") is True, str(notes[0]))
check("清声母起句 sung note still starts at 0.15", notes[1]["midi"] == 60 and notes[0]["dur"] == 0.15)

# 2. 浊响音起句：不补、不报
ds, notes, _ = convert([[0.0, 1.0, 60, "明"]])
check("浊响音起句 no leading rest", ds.get("leading_rest_sec") == 0.0 and not notes[0].get("leading"), str(ds.get("leading_rest_sec")))

# 3. 前面已有休止：不再补，音符仍在 1.0 秒
ds, notes, _ = convert([[1.0, 1.0, 60, "不"]])
check("gap before the first note is not padded again", ds.get("leading_rest_sec") == 0.0, str(ds.get("leading_rest_sec")))
rest_total = sum(note["dur"] for note in notes if note["rest"])
check("note keeps its 1.0s start", abs(rest_total - 1.0) < 1e-6, f"rest={rest_total}")

# 4. 第一句清声母、第二句浊响音：只有第一句报
ds, notes, _ = convert([[0.0, 0.5, 60, "何"], [1.5, 0.5, 62, "明"]])
check("only the voiceless opening is reported", ds.get("leading_rest_sec") == 0.15, str(ds.get("leading_rest_sec")))

# ---- 裁掉这段静音：只删静音，后面的音逐样本不变 ----
saved_stdout = sys.stdout
import worker  # noqa: E402  (imports rewrite sys.stdout to stderr)
sys.stdout = saved_stdout

rate = 44100
head = int(round(0.15 * rate))
tone = int(round(0.25 * rate))
frames = b""
for i in range(head):
    frames += (0).to_bytes(2, "little", signed=True)
for i in range(tone):
    import math
    value = int(round(12000 * math.sin(2 * math.pi * 440 * i / rate)))
    frames += value.to_bytes(2, "little", signed=True)

with tempfile.TemporaryDirectory() as tmp:
    path = Path(tmp) / "take.wav"
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(frames)
    drop, seconds = worker.trim_leading_rest(path, rate, 0.15)
    with wave.open(str(path), "rb") as r:
        after = r.readframes(r.getnframes())
    check("trim removes exactly the inserted rest", drop == head and abs(seconds - 0.25) < 1e-6, f"{drop} {seconds}")
    check("trim keeps every later sample", after == frames[head * 2:], f"{len(after)} vs {len(frames) - head * 2}")
    before = path.read_bytes()
    drop0, sec0 = worker.trim_leading_rest(path, rate, 0.0)
    check("no rest means no trim", drop0 == 0 and sec0 is None and path.read_bytes() == before)
    drop2, sec2 = worker.trim_leading_rest(path, rate, 10.0)
    check("never trims past the take", drop2 == 0 and sec2 is None and path.read_bytes() == before)

print(f"\n{PASS} passed, {FAIL} failed")
sys.exit(1 if FAIL else 0)
