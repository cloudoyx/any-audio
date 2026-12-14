# -*- coding: utf-8 -*-
"""engine/score.py 时间轴回归：休止后的空词不能吞时长。

覆盖：
  * 停顿后的孤立空词 → 等长静音 + orphan-sustain 诊断，后续发音起点不变；
  * 多处停顿后的空词；
  * 尾部孤立空词（尾静音必须保留，不能靠整体拉伸或末尾补静音掩盖）；
  * 同一音节连续延音（无停顿）仍然并入上一个音节；
  * 英文歌词的延音与孤立空词；
  * 词表查不到的字只丢那个字、按延音唱，时间一秒不吞；
  * 已保存的失败谱（ANYAUDIO_FAILING_SCORE 指向时）逐音起点与总时长。

不联网，不依赖声库。运行：
  python -X utf8 test/singing-score-timing.py
  ANYAUDIO_FAILING_SCORE=<score.json> python -X utf8 test/singing-score-timing.py
"""
import json
import os
import sys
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


def converter(word_dict=None):
    # 只考察时间轴：音素表不校验，汉字统一读 a，英文词走注入的词典。
    return ScoreConverter(None, {"a": ["a"]}, pinyin_fn=lambda run: ["a"] * len(run), word_dict=word_dict or {})


def build(score, word_dict=None):
    conv = converter(word_dict)
    notes, text, lang = conv.build_from_score(score, max_seconds=100000)
    return conv, notes, text, lang


def onsets(notes):
    out = []
    at = 0.0
    for note in notes:
        out.append((round(at, 6), note))
        at += note["dur"]
    return out


def assert_onsets(name, score, notes, lead=0.0, tol=0.002):
    built = onsets(notes)
    bad = []
    for start, dur, midi, lyric in score:
        expected = round(start + lead, 6)
        if not any(abs(at - expected) <= tol for at, _ in built):
            bad.append((start, expected, midi, lyric))
    check(f"{name}：每个输入音符都有同起点的输出", not bad, str(bad[:4]))
    return built


# ---- 1. 停顿后的孤立空词：等长静音，后续起点不变 ----
score = [
    [0.0, 0.5, 60, "啊"],
    [2.0, 0.4, 62, ""],  # 1.5 秒停顿后的无归属空词
    [3.0, 0.5, 64, "啊"],
]
conv, notes, text, lang = build(score)
built = assert_onsets("孤立空词", score, notes)
check("孤立空词：总时长 = 3.50s", abs(sum(n["dur"] for n in notes) - 3.5) < 1e-3, str(sum(n["dur"] for n in notes)))
rests = [(at, n) for at, n in built if n["rest"]]
check("孤立空词：2.00s 位置是静音", any(abs(at - 2.0) < 0.002 and n["dur"] == 0.4 for at, n in rests), str(rests))
check("孤立空词：静音带 orphan-sustain 诊断",
      any(n.get("diagnostic") == "orphan-sustain" and n.get("at") == 2.0 for at, n in rests),
      str([(at, n.get("diagnostic"), n.get("at")) for at, n in rests]))
check("孤立空词：不会凭空唱出 midi 62", not any(n["midi"] == 62 and not n["rest"] for n in notes), "")
check("孤立空词：后一个音仍在 3.00s", any(abs(at - 3.0) < 0.002 and not n["rest"] and n["midi"] == 64 for at, n in built), "")
ds, _, _, _ = conv.convert(score)
check("孤立空词：build_ds 保留同长休止",
      abs(sum(float(x) for x in ds["note_dur"].split()) - 3.5) < 1e-3
      and ds["note_seq"].split().count("rest") == 3
      and "D4" not in ds["note_seq"].split(),
      f'{ds["note_seq"]} / {ds["note_dur"]}')

# ---- 2. 多处停顿后的空词：每一处都保留，互不串位 ----
score = [
    [0.0, 0.4, 60, "啊"],
    [1.0, 0.3, 62, ""],
    [2.0, 0.5, 64, ""],
    [2.5, 0.4, 65, "啊"],
]
conv, notes, text, lang = build(score)
built = assert_onsets("多处空词", score, notes)
check("多处空词：总时长 = 2.90s", abs(sum(n["dur"] for n in notes) - 2.9) < 1e-3, str(sum(n["dur"] for n in notes)))
orphans = [(at, n["dur"]) for at, n in built if n.get("diagnostic") == "orphan-sustain"]
check("多处空词：两处都被标记", [(round(a, 2), d) for a, d in orphans] == [(1.0, 0.3), (2.0, 0.5)], str(orphans))

# ---- 3. 尾部的孤立空词：等长尾静音必须保留 ----
score = [
    [0.0, 0.5, 60, "啊"],
    [1.0, 0.4, 62, ""],
]
conv, notes, text, lang = build(score)
built = assert_onsets("尾部空词", score, notes)
check("尾部空词：总时长 = 1.40s（没有被截掉）", abs(sum(n["dur"] for n in notes) - 1.4) < 1e-3, str(sum(n["dur"] for n in notes)))
check("尾部空词：最后一个音是带诊断的静音",
      built[-1][1]["rest"] and built[-1][1].get("diagnostic") == "orphan-sustain",
      str(built[-1]))

# ---- 4. 同一音节连续延音：没有停顿就并入上一个音节 ----
score = [
    [0.0, 0.5, 60, "啊"],
    [0.5, 0.4, 62, ""],
    [0.9, 0.3, 63, ""],
    [1.5, 0.5, 64, "啊"],
]
conv, notes, text, lang = build(score)
built = assert_onsets("同音节延音", score, notes)
check("同音节延音：总时长 = 2.00s", abs(sum(n["dur"] for n in notes) - 2.0) < 1e-3, str(sum(n["dur"] for n in notes)))
head = [n for at, n in built if at < 1.2]
check("同音节延音：前两个延音并入首字（slur=1、无诊断）",
      [n["slur"] for n in head] == [0, 1, 1] and [n["midi"] for n in head] == [60, 62, 63]
      and not any(n.get("diagnostic") for n in head),
      str([(n["midi"], n["slur"], n.get("diagnostic")) for n in head]))
check("同音节延音：中间没有停顿（1.20–1.50 外无额外静音）",
      [round(n["dur"], 2) for n in notes] == [0.5, 0.4, 0.3, 0.3, 0.5], str([n["dur"] for n in notes]))
ds, _, _, _ = conv.convert(score)
check("同音节延音：build_ds 连音标记为 0 1 1 0 0",
      ds["note_slur"].split() == ["0", "1", "1", "0", "0"], ds["note_slur"])

# ---- 5. 英文：同音节延音正常，停顿后的空词保留 ----
word_dict = {"hush": ["en/hh", "en/ah", "en/sh"]}
score = [
    [0.0, 0.5, 60, "hush"],
    [0.5, 0.4, 62, ""],
    [1.2, 0.4, 63, ""],
    [1.6, 0.5, 64, "hush"],
]
conv, notes, text, lang = build(score, word_dict)
built = assert_onsets("英文空词", score, notes)
check("英文空词：总时长 = 2.10s", abs(sum(n["dur"] for n in notes) - 2.1) < 1e-3, str(sum(n["dur"] for n in notes)))
check("英文空词：1.20s 处保留静音并带诊断",
      any(abs(at - 1.2) < 0.002 and n["rest"] and n.get("diagnostic") == "orphan-sustain" for at, n in built),
      str([(at, n.get("diagnostic")) for at, n in built if n["rest"]]))
check("英文空词：第一处延音仍并入 hush（slur=1）",
      any(abs(at - 0.5) < 0.002 and n["slur"] == 1 and not n["rest"] for at, n in built), "")
check("英文歌词仍然可发音", text == "hush hush", repr(text))

# ---- 6. 词表查不到的字：只丢那个字，时间保全 ----
conv = converter(word_dict)
dropped = []
score = [
    [0.0, 0.5, 60, "hush"],
    [0.5, 0.4, 62, "zzzznotaword"],
    [0.9, 0.4, 63, ""],
    [1.4, 0.5, 64, "hush"],
]
ds, notes, text, lang = conv.convert(score, max_seconds=100000, strict=False, dropped=dropped)
built = assert_onsets("查不到的字", score, notes)
check("查不到的字被点名记录", dropped == [{"word": "zzzznotaword", "at": 0.5}], str(dropped))
check("查不到的字也写进转换结果", ds.get("dropped_words") == dropped, str(ds.get("dropped_words")))
check("查不到的字按延音接上（时间不吞）", abs(sum(n["dur"] for n in notes) - 1.9) < 1e-3,
      str(sum(n["dur"] for n in notes)))
check("查不到的字不连累整句", text == "hush hush", repr(text))

conv = converter(word_dict)
dropped = []
score = [
    [0.0, 0.5, 60, "hush"],
    [1.2, 0.4, 62, "zzzznotaword"],
    [2.0, 0.4, 63, "hush"],
]
ds, notes, text, lang = conv.convert(score, max_seconds=100000, strict=False, dropped=dropped)
built = assert_onsets("停顿后的查不到的字", score, notes)
check("停顿后的查不到的字留等长静音", any(at == 1.2 and n["rest"] for at, n in built), str(built))
check("停顿后的查不到的字总时长不变", abs(sum(n["dur"] for n in notes) - 2.4) < 1e-3,
      str(sum(n["dur"] for n in notes)))

# ---- 7. 已保存失败谱：逐音起点与总时长 ----
FAILING = os.environ.get("ANYAUDIO_FAILING_SCORE", "").strip()
if FAILING and Path(FAILING).is_file():
    data = json.loads(Path(FAILING).read_text(encoding="utf-8"))
    raw = data["notes"]
    base = raw[0]["start"]
    local = [[round(n["start"] - base, 6), n["dur"], n["midi"], n["lyric"]] for n in raw]
    conv, notes, text, lang = build(local)
    built = onsets(notes)
    span = local[-1][0] + local[-1][1]
    total = sum(n["dur"] for n in notes)
    check(f"失败谱：总时长 = 输入跨度 {span:.2f}s", abs(total - span) < 1e-3, f"{total:.4f} vs {span:.4f}")
    missing = []
    for start, dur, midi, lyric in local:
        if not any(abs(at - start) <= 0.002 for at, _ in built):
            missing.append((start, midi, lyric))
    check(f"失败谱：{len(local)} 个输入音符全部有同起点输出", not missing, str(missing[:5]))
    orphan = [(at, n["dur"]) for at, n in built if n.get("diagnostic") == "orphan-sustain"]
    print(f"     失败谱实测：built={len(notes)} total={total:.4f}s span={span:.4f}s "
          f"orphan={[(round(a, 2), round(d, 2)) for a, d in orphan]}")
else:
    print("SKIP 失败谱：设置 ANYAUDIO_FAILING_SCORE 指向已保存的 score.json 后运行")

print(f"\n{PASS}/{PASS + FAIL} passed")
sys.exit(1 if FAIL else 0)
