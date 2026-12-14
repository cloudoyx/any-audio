# -*- coding: utf-8 -*-
"""engine/score.py 读音映射单测（t14 Bug A）。

覆盖：声库自带 dsdict-zh.yaml 覆盖 opencpop 的 yan/ye 错误读音；
全量 603 读音用正式声库音素表校验零不匹配（正式环境存在时）。
不联网。运行：<formal python> -X utf8 test/singing-score.py
"""
import json
import sys
import tempfile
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


with tempfile.TemporaryDirectory() as tmp:
    bank = Path(tmp)
    (bank / "dsdur").mkdir(parents=True, exist_ok=True)
    phones = {"AP": 1, "SP": 2, "zh/y": 3, "zh/ian": 4, "zh/ie": 5, "zh/in": 6}
    (bank / "test.phonemes.json").write_text(json.dumps(phones), encoding="utf-8")
    (bank / "dsdur" / "dsdict-zh.yaml").write_text(
        "- grapheme: yan\n  phonemes:\n  - zh/y\n  - zh/ian\n"
        "- grapheme: ye\n  phonemes:\n  - zh/y\n  - zh/ie\n"
        "- grapheme: yin\n  phonemes:\n  - zh/y\n  - zh/in\n",
        encoding="utf-8",
    )
    loaded = ScoreConverter._load_bank_pinyin_dict(bank)
    check("浅解析声库字典 yan/ye", loaded.get("yan") == ["zh/y", "zh/ian"] and loaded.get("ye") == ["zh/y", "zh/ie"], str(loaded))

    # 复现 bug：opencpop 的 yan/ye 错误，声库字典覆盖后应纠正。
    opencpop = {"yan": "y En", "ye": "y E", "yin": "y in"}
    opencpop.update(loaded)
    conv = ScoreConverter(set(phones.keys()), opencpop)
    check("yan 读音映射为 y+ian", conv.phonemes_from_reading("yan") == ["zh/y", "zh/ian"], str(conv.phonemes_from_reading("yan")))
    check("ye 读音映射为 y+ie", conv.phonemes_from_reading("ye") == ["zh/y", "zh/ie"], str(conv.phonemes_from_reading("ye")))
    check("yin 读音保持", conv.phonemes_from_reading("yin") == ["zh/y", "zh/in"], str(conv.phonemes_from_reading("yin")))
    # 无字典时未知读音返回空——证明声库字典是必要修复，不是可有可无。
    fallback = ScoreConverter(set(phones.keys()), {"yan": "y En", "ye": "y E"})
    check("无字典时未知读音不臆造音素", fallback.phonemes_from_reading("yan") == [], "must not invent phonemes")

    # ---- 英文歌词（PR #1）----
    # 声库同时有 zh/ 与 en/ 同名音素时，中文读音不能借用英文音素。
    mixed_phones = {
        "AP": 1, "SP": 2,
        "zh/y": 3, "zh/ian": 4,
        "en/y": 5, "en/ian": 6, "en/hh": 7, "en/ah": 8, "en/sh": 9,
    }
    (bank / "dsdur" / "dsdict-en.yaml").write_text(
        "- grapheme: hush\n  phonemes:\n  - en/hh\n  - en/ah\n  - en/sh\n",
        encoding="utf-8",
    )
    word_dict = ScoreConverter._load_bank_word_dict(bank)
    check("浅解析英文词典 hush", word_dict.get("hush") == ["en/hh", "en/ah", "en/sh"], str(word_dict))

    en_conv = ScoreConverter(set(mixed_phones.keys()), {"yan": "y ian"}, word_dict=word_dict)
    check(
        "英文词 hush 映射为 en/hh en/ah en/sh",
        en_conv.phonemes_from_word("hush") == ["en/hh", "en/ah", "en/sh"],
        str(en_conv.phonemes_from_word("hush")),
    )
    check("英文词大小写不敏感", en_conv.phonemes_from_word("Hush") == ["en/hh", "en/ah", "en/sh"], "")
    check("词典里没有的英文词返回空（由调用方报错）", en_conv.phonemes_from_word("zzzz") == [], "")

    # 关键回归：中文读音只认 zh/。声库只有 en/ian 没有 zh/ian 时，必须整字不唱，
    # 不能借用英文音素唱出错误的音却不报错。
    only_en = {"AP": 1, "SP": 2, "zh/y": 3, "en/ian": 4}
    strict = ScoreConverter(set(only_en.keys()), {"yan": "y ian"})
    check(
        "中文读音不借用英文音素（整字不唱）",
        strict.phonemes_from_reading("yan") == [],
        str(strict.phonemes_from_reading("yan")),
    )

    # 声库没有英文词典时，英文词明确返回空，不静默哑掉。
    no_en = ScoreConverter(set(mixed_phones.keys()), {"yan": "y ian"}, word_dict={})
    check("声库无英文词典时英文词返回空", no_en.phonemes_from_word("hush") == [], "")

    # ---- 复合词与 g 音脱落（第三轮：整句失败修复）----
    # phoneme_set=None 时 map_phonemes 原样返回，正好单独考察「怎么取读音」。
    parts_dict = {
        "heart": ["en/hh", "en/aa", "en/r", "en/t"],
        "breaker": ["en/b", "en/r", "en/ey", "en/k", "en/er"],
        "heartbreak": ["en/hh", "en/aa", "en/r", "en/t", "en/b", "en/r", "en/ey", "en/k"],
        "er": ["en/er"],
        "wait": ["en/w", "en/ey", "en/t"],
        "in": ["en/ih", "en/n"],
        "wai": ["en/w", "en/ay"],
        "tin": ["en/t", "en/ih", "en/n"],
        "waiting": ["en/w", "en/ey", "en/dx", "en/ih", "en/ng"],
        "hush": ["en/hh", "en/ah", "en/sh"],
    }
    parts = ScoreConverter(None, {}, word_dict=parts_dict)
    check("复合词 heartbreaker 拆成 heart+breaker", parts.split_known_subwords("heartbreaker") == ("heart", "breaker"),
          str(parts.split_known_subwords("heartbreaker")))
    check(
        "heartbreaker 音素 = heart + breaker（不是 heartbreak + er）",
        parts.phonemes_from_word("heartbreaker") == parts_dict["heart"] + parts_dict["breaker"],
        str(parts.phonemes_from_word("heartbreaker")),
    )
    check("已知整词仍然整词查（heart 不被拆）", parts.phonemes_from_word("heart") == parts_dict["heart"], "")
    check("g 音脱落 waitin → waiting 读音", parts.phonemes_from_word("waitin") == parts_dict["waiting"],
          str(parts.phonemes_from_word("waitin")))
    check("带撇号的 waitin' 同样接回 waiting", parts.phonemes_from_word("waitin'") == parts_dict["waiting"],
          str(parts.phonemes_from_word("waitin'")))
    check("拆不动的词返回空（由调用方报错）", parts.phonemes_from_word("zzzznotaword") == [], "")
    check("撇号词不参与复合词拆分", parts.split_known_subwords("don't") is None, "")
    check("太短的词不拆分", parts.split_known_subwords("abc") is None, "")

    # 唱不出来的词必须连词带位置报出来，不能静默删掉。
    try:
        parts.convert([[3.5, 1.0, 60, "zqxjv"]])
        check("不可发音的词明确报错", False, "no error raised")
    except ValueError as exc:
        message = str(exc)
        check("不可发音的词明确报错并带位置", "zqxjv" in message and "3.50" in message, message)
    try:
        parts.convert([[1.0, 1.0, 60, "heartbreaker zqxjv"]])
        check("多词歌词里的坏词不被静默丢弃", False, "no error raised")
    except ValueError as exc:
        message = str(exc)
        check("多词歌词里的坏词被点名", "zqxjv" in message and "heartbreaker" not in message, message)

# 全量扫描（正式环境存在时）
FORMAL_BANK = Path.home() / ".dsh" / "anyaudio" / "singing" / "voicebank" / "Qixuan_v2.7.0_DiffSinger_OpenUtau"
if (FORMAL_BANK / "dsconfig.yaml").is_file():
    try:
        conv = ScoreConverter.from_voicebank(FORMAL_BANK)
        from diffsinger_utau.voice_bank.commons.ds_reader import DSTextReplacer
        op = dict(DSTextReplacer().opencpop_dict)
        bank_map = ScoreConverter._load_bank_pinyin_dict(FORMAL_BANK)
        miss = []
        for reading in op:
            chosen = bank_map.get(reading) or op[reading].split()
            for p in chosen:
                if p not in conv.phoneme_set and "zh/" + p not in conv.phoneme_set:
                    miss.append((reading, p))
                    break
        check(f"全量 {len(op)} 读音零不匹配（正式声库音素表）", len(miss) == 0, str(miss[:8]))
    except Exception as exc:  # noqa: BLE001
        print(f"SKIP 全量扫描（依赖不可用）：{exc}")

# 正式声库的英文词典（存在时）：证明英文不是纸上功能。
if (FORMAL_BANK / "dsdur" / "dsdict-en.yaml").is_file():
    try:
        conv = ScoreConverter.from_voicebank(FORMAL_BANK)
        got = conv.phonemes_from_word("hush")
        check("正式声库英文词 hush 有音素", got == ["en/hh", "en/ah", "en/sh"], str(got))
        check("正式声库英文词大小写不敏感", conv.phonemes_from_word("Hush") == got, "")
        check("正式声库英文词查不到时返回空", conv.phonemes_from_word("zzzznotaword") == [], "")
        # 第三轮：Moon River 第 4 句整句失败的正是这个词。
        heart = conv.phonemes_from_word("heart")
        breaker = conv.phonemes_from_word("breaker")
        check("正式声库 heartbreaker 拆成 heart+breaker 并拼出音素",
              conv.split_known_subwords("heartbreaker") == ("heart", "breaker")
              and conv.phonemes_from_word("heartbreaker") == heart + breaker,
              str(conv.split_known_subwords("heartbreaker")))
        check("正式声库整词仍然优先（heart 不被拆）", conv.split_known_subwords("heart") is None, "")
    except Exception as exc:  # noqa: BLE001
        print(f"SKIP 英文实库（依赖不可用）：{exc}")

print(f"\n{PASS}/{PASS + FAIL} passed")
sys.exit(1 if FAIL else 0)
