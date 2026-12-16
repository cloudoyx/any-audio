# -*- coding: utf-8 -*-
"""引擎：停顿里的字头归属（回归测试）。

覆盖：
  1. 连唱（无缝）不变：字头仍并进前一个字；
  2. 微隙（5/20/60 毫秒）仍然连唱：不分段，字头照旧并进前一个字；
  3. 338 毫秒停顿：停顿末尾留专用位置唱字头，前一个字不再携带它；
  4. 长停顿（1.41 秒）：静音在前、字头紧贴本字，总时长不变；
  5. 连续休止（空词延音夹在中间）：只有紧挨本字的那段接管字头；
  6. 句首不变：句首补的短休止照旧接管首字声母；
  7. 浊响音不变：m/n/l/r/y/w 留在本字开头；
  8. 英文不变：整词音素留在本字，不做中文式前移；
  9. 整句总时长不变。

不需要推理模型、不需要真实声库、不需要 pypinyin（拼音函数注入）。
运行：python -X utf8 test/singing-onsets.py
"""
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "engine"))
from score import (  # noqa: E402
    LEADING_REST_SEC, ONSET_HOST_LEN, ONSET_HOST_MIN, ONSET_HOST_TAIL,
    ScoreConverter,
)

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


PHONES = {
    "SP", "AP",
    "zh/a", "zh/x", "zh/van", "zh/zh", "zh/ir", "zh/y", "zh/i",
    "zh/n", "zh/m", "zh/l", "zh/r", "zh/in", "zh/ing",
    "en/hh", "en/ah", "en/sh",
}
READINGS = {
    "a": ["zh/a"],
    "xuan": ["zh/x", "zh/van"],
    "zhi": ["zh/zh", "zh/ir"],
    "yi": ["zh/y", "zh/i"],
    "ni": ["zh/n", "zh/i"],
    "ming": ["zh/m", "zh/ing"],
    "xin": ["zh/x", "zh/in"],
}
WORDS = {"hush": ["en/hh", "en/ah", "en/sh"]}
CHARS = {"啊": "a", "宣": "xuan", "知": "zhi", "意": "yi", "你": "ni", "明": "ming", "心": "xin"}


def fake_pinyin(run):
    return [CHARS.get(ch, "") for ch in run]


conv = ScoreConverter(PHONES, READINGS, pinyin_fn=fake_pinyin, word_dict=WORDS)


def build(items, max_seconds=120):
    notes, _text, _lang = conv.build_from_score(items, max_seconds, strict=True)
    return notes


def voiced(notes):
    """有音高的音符带的音素（休止只带 SP，单独看）。"""
    return [tuple(x["phones"]) for x in notes if x["phones"] and not x["rest"]]


def rests_of(notes):
    return [x for x in notes if x["rest"]]


# ---------------------------------------------------------------- 1. 连唱不变
notes = build([[0.0, 0.5, 57, "啊"], [0.5, 0.4, 57, "宣"]])
check(
    "连唱：字头并进前一个字，本字只剩韵母",
    voiced(notes) == [("zh/a", "zh/x"), ("zh/van",)],
    str(voiced(notes)),
)

# ------------------------------------------------------------ 2. 微隙仍连唱
for gap in (0.005, 0.02, 0.06):
    notes = build([[0.0, 0.5, 57, "啊"], [0.5 + gap, 0.4, 57, "宣"]])
    check(
        f"微隙 {int(round(gap * 1000))}ms：不分段，字头仍并进前一个字",
        voiced(notes) == [("zh/a", "zh/x"), ("zh/van",)] and len(rests_of(notes)) == 1,
        f"{voiced(notes)} rests={len(rests_of(notes))}",
    )

# ------------------------------------------------------ 3. 338 毫秒停顿（本例）
GAP = 0.338
notes = build([[0.0, 0.5, 57, "啊"], [0.5 + GAP, 0.4, 57, "宣"]])
groups = voiced(notes)
check("338ms：前一个字不再携带宣的声母", groups[0] == ("zh/a",), str(groups))
check(
    "338ms：停顿末尾的专用位置唱宣的声母",
    ["SP", "zh/x"] in [x["phones"] for x in rests_of(notes)],
    str([x["phones"] for x in rests_of(notes)]),
)
check("338ms：宣只剩韵母，元音落在音符起点", groups[-1] == ("zh/van",), str(groups))
check(
    "338ms：停顿拆成静音 + 字头两段，长度不变",
    abs(sum(x["dur"] for x in rests_of(notes)) - GAP) <= 1e-6,
    str([(x["dur"], x.get("phones")) for x in rests_of(notes)]),
)

# -------------------------------------------------------------- 4. 长停顿
LONG = 1.41
notes = build([[0.0, 0.5, 57, "啊"], [0.5 + LONG, 0.4, 57, "宣"]])
rs = rests_of(notes)
check(
    "长停顿：静音在前、字头段在后，紧贴本字",
    len(rs) == 2 and abs(rs[1]["dur"] - ONSET_HOST_LEN) <= 1e-6 and rs[1]["phones"] == ["SP", "zh/x"],
    str([(x["dur"], x.get("phones")) for x in rs]),
)
check(
    "长停顿：停顿总时长不变",
    abs(sum(x["dur"] for x in rs) - LONG) <= 1e-6,
    str(sum(x["dur"] for x in rs)),
)

# ---------------------------------------------------------- 5. 连续休止
items = [
    [0.0, 0.5, 57, "啊"],
    [0.55, 0.05, 57, ""],   # 空词、前面是休止 → orphan-sustain
    [0.90, 0.4, 57, "宣"],
]
notes = build(items)
hosted = [x for x in rests_of(notes) if x["phones"] == ["SP", "zh/x"]]
check("连续休止：只有一段接管字头", len(hosted) == 1, str([x.get("phones") for x in rests_of(notes)]))
check(
    "连续休止：前一个字不跨过空词延音借字头",
    ("zh/a",) in voiced(notes),
    str(voiced(notes)),
)

# ------------------------------------------------------------ 6. 句首不变
notes = build([[0.0, 0.4, 57, "宣"]])
lead = notes[0]
check(
    "句首：补的短休止仍接管首字声母",
    lead["rest"] and lead.get("leading") and lead["phones"] == ["SP", "zh/x"]
    and abs(lead["dur"] - LEADING_REST_SEC) <= 1e-6,
    str((lead.get("leading"), lead.get("phones"), lead["dur"])),
)
check("句首：首字只剩韵母", voiced(notes)[-1] == ("zh/van",), str(voiced(notes)))

# 段首留白（预卷 / 上一句延音）：音符不从 0 开始时，那段静音仍要接管首字声母，
# 否则首字会把声母吃掉、元音整体后移。
notes = build([[2.0, 0.28, 61, "宣"]])
check(
    "段首留白：静音仍接管首字声母",
    notes[0]["rest"] and notes[0]["phones"] == ["SP", "zh/x"],
    str([(x["rest"], x.get("phones")) for x in notes]),
)
check(
    "段首留白：首字只剩韵母",
    voiced(notes) == [("zh/van",)],
    str(voiced(notes)),
)

# ---------------------------------------------------------- 7. 浊响音不变
notes = build([[0.0, 0.5, 57, "啊"], [0.5 + GAP, 0.4, 57, "你"]])
check(
    "浊响音：n 留在本字开头，不被搬走",
    ("zh/n", "zh/i") in voiced(notes),
    str(voiced(notes)),
)

# -------------------------------------------------------------- 8. 英文不变
notes = build([[0.0, 0.5, 57, "啊"], [0.5, 0.3, 57, "hush"]])
check(
    "英文：整词音素留在本字，不做中文式前移",
    ("en/hh", "en/ah", "en/sh") in voiced(notes),
    str(voiced(notes)),
)

# -------------------------------------------------------- 9. 整句总时长不变
items = [[0.0, 0.5, 57, "啊"], [0.5 + GAP, 0.4, 57, "宣"], [0.5 + GAP + 0.4 + 0.7, 0.3, 57, "知"]]
notes = build(items)
total = sum(x["dur"] for x in notes)
expect = items[-1][0] + items[-1][1]
check("整句总时长不变", abs(total - expect) <= 1e-6, f"{total} vs {expect}")

check(
    "阈值自洽：最短可接管停顿 + 尾部静音 > 0，字头段为正",
    ONSET_HOST_MIN + ONSET_HOST_TAIL > 0 and ONSET_HOST_LEN > 0,
    "",
)

# --------------------------------------------- 10. 输入不变：没有要转移的字头
notes = build([[0, 0.5, 57, "啊"], [1.5, 0.3, 57, "hush"]])
check(
    "英文长停顿：停顿保持一整段，不拆分",
    [(x["dur"], x["phones"]) for x in notes]
    == [(0.5, ["zh/a"]), (1.0, ["SP"]), (0.3, ["en/hh", "en/ah", "en/sh"])],
    str([(x["dur"], x["phones"]) for x in notes]),
)

notes = build([[0, 0.5, 57, "啊"], [1.5, 0.4, 57, "你"]])
check(
    "浊响音长停顿：停顿保持一整段，n 留在本字",
    [(x["dur"], x["phones"]) for x in notes]
    == [(0.5, ["zh/a"]), (1.0, ["SP"]), (0.4, ["zh/n", "zh/i"])],
    str([(x["dur"], x["phones"]) for x in notes]),
)

# ------------------------------------------------- 11. 显式长休止（midi None）
notes = build([[0, 0.5, 57, "啊"], [0.5, 0.9, None, ""], [1.4, 0.28, 57, "宣"]])
check(
    "显式长休止：末尾也能接管字头",
    [(round(x["dur"], 3), x["phones"]) for x in notes]
    == [(0.5, ["zh/a"]), (0.68, ["SP"]), (0.22, ["SP", "zh/x"]), (0.28, ["zh/van"])],
    str([(x["dur"], x["phones"]) for x in notes]),
)
check(
    "显式长休止：谱面总时长不变",
    abs(sum(x["dur"] for x in notes) - 1.68) <= 1e-6,
    str(sum(x["dur"] for x in notes)),
)

# ------------------------------------- 12. 连续休止、末尾那段没有归属且很短
notes = build([[0, 0.5, 57, "啊"], [0.9, 0.05, 57, ""], [0.95, 0.4, 57, "宣"]])
check(
    "连续休止且末段很短：字头仍落在整段末尾",
    [(round(x["dur"], 3), x["phones"]) for x in notes]
    == [(0.5, ["zh/a"]), (0.23, ["SP"]), (0.22, ["SP", "zh/x"]), (0.4, ["zh/van"])],
    str([(x["dur"], x["phones"]) for x in notes]),
)
check(
    "连续休止：无归属延音的诊断保留在静音段",
    any(x.get("diagnostic") == "orphan-sustain" for x in notes),
    str([(x["dur"], x.get("diagnostic")) for x in notes]),
)
check(
    "连续休止：静音总时长不变",
    abs(sum(x["dur"] for x in notes if x["rest"]) - 0.45) <= 1e-6,
    str(sum(x["dur"] for x in notes if x["rest"])),
)

print(f"\n{PASS} passed, {FAIL} failed")
if FAIL:
    sys.exit(1)
