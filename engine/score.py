# -*- coding: utf-8 -*-
"""外部音符 → DiffSinger 曲谱段落的转换。

输入音符四字段：[起始秒, 时长秒, 音高(MIDI 或 null), 歌词]。
中文与英文都做：中文整串查拼音消歧多音字、按字取音素；英文整词查声库自带的
dsdict-en.yaml。声母前移到上一个音符末尾、韵母占满本音符；浊响音（m/n/l/r/y/w）
留在音符开头；拖腔标连音；按休止切句并把每句时间轴归零（句间靠分段 + 段首短休止
形成气口）。

依赖公开约定：pypinyin 查拼音，声库自带的 dsdict-zh.yaml 提供权威拼音→音素映射，
diffsinger-utau 的 opencpop 词典作为兜底，*.phonemes.json 提供合法音素表。
依赖均可注入，便于不加载推理模型单测。
"""
import json
import re
from pathlib import Path

HAN = re.compile(r"[\u4e00-\u9fff]")
HAN_RUN = re.compile(r"[\u4e00-\u9fff]+")
# 英文词：允许撇号（don't / we're）与弯撇号
LATIN_WORD = re.compile(r"[A-Za-z][A-Za-z'\u2019]*")
# 联合分词：单个汉字 或 一个英文词，保持歌词里的原始顺序
TOKEN = re.compile(r"[\u4e00-\u9fff]|[A-Za-z][A-Za-z'\u2019]*")
SONORANTS = {"m", "n", "l", "r", "y", "w"}
MIDI_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")
LEADING_REST_SEC = 0.15
GAP_EPS = 1e-3
# 停顿里的字头位置。字头（清声母）本来要借前一个音符的末尾，好让元音落在
# 拍点上；但如果中间隔着一段真停顿，字头就会被搬到前一个字的结尾，按停顿
# 长度隔开，听成"上一个字带了下一个字的声母、下一个字丢了声母"。
# 够长的停顿改为在末尾单独留一小段给下一个字的字头：字头仍贴着本字发，
# 又不占本字的时长。太短的停顿装不下字头（会被压没），保持原来的连唱做法。
ONSET_HOST_MIN = 0.12   # 短于这个长度的停顿不接管字头
ONSET_HOST_LEN = 0.22   # 接管时给字头的长度（实测清声母 0.14~0.25 秒）
ONSET_HOST_TAIL = 0.02  # 字头段前面至少留的静音
# 复合词拆分的最小粒度：两段都要是成词的分量，三个字母起。
MIN_SPLIT_PART = 3
MAX_SPLIT_PARTS = 4
MIN_SPLIT_WORD = 4


def midi_to_name(midi):
    return f"{MIDI_NAMES[midi % 12]}{midi // 12 - 1}"


def default_pinyin_fn(run):
    """连续汉字串 → 每个字的无声调拼音。pypinyin 不可用时返回空串，让调用方跳过。"""
    try:
        from pypinyin import pinyin, Style
    except ImportError:
        return [""] * len(run)
    return [item[0] for item in pinyin(run, style=Style.NORMAL)]


class ScoreConverter:
    """把外部音符转换为 DS 段落。音素表/拼音词典/拼音函数都可注入。"""

    def __init__(self, phoneme_set, pinyin_dict, pinyin_fn=None, word_dict=None):
        # None 表示"不按音素表校验"（map_phonemes 已支持），测试与只查读音的场景用。
        self.phoneme_set = set(phoneme_set) if phoneme_set is not None else None
        self.pinyin_dict = pinyin_dict
        # 英文词 → 音素（dsdict-en.yaml，26.8 万行，去重后约 9.9 万条可用）。
        # 空字典表示声库不支持英文。
        self.word_dict = word_dict or {}
        self._pinyin = pinyin_fn or default_pinyin_fn

    @classmethod
    def from_voicebank(cls, voicebank_dir, pinyin_fn=None):
        """从声库目录装配：读音素表 + 声库权威拼音词典（缺时回退 opencpop）。"""
        bank = Path(voicebank_dir)
        tables = sorted(bank.glob("*.phonemes.json"))
        if not tables:
            raise FileNotFoundError(f"声库里没有 *.phonemes.json：{bank}")
        info = json.loads(tables[0].read_text(encoding="utf-8"))
        phoneme_set = set(info.keys()) if isinstance(info, dict) else set(info)

        from diffsinger_utau.voice_bank.commons.ds_reader import DSTextReplacer
        pinyin_dict = dict(DSTextReplacer().opencpop_dict)
        # 声库自带的 dsdict-zh.yaml 才是权威读音表：opencpop 的 yan/ye 写成
        # y En / y E，绮萱音素表里没有 En/E（只有 ian/ie），整字会哑。用声库
        # 字典覆盖：601 条读音与全量 yaml 解析一致，行扫描 ~0.18s（yaml 全量要 5s）。
        bank_dict = cls._load_bank_pinyin_dict(bank)
        pinyin_dict.update(bank_dict)
        word_dict = cls._load_bank_word_dict(bank)
        return cls(phoneme_set, pinyin_dict, pinyin_fn, word_dict)

    @staticmethod
    def _load_bank_pinyin_dict(bank):
        """从 dsdict-zh.yaml 轻量提取 拼音 → [音素]，只认纯小写拼音条目。"""
        for candidate in (Path(bank) / "dsdur" / "dsdict-zh.yaml", Path(bank) / "dsdict-zh.yaml"):
            if not candidate.is_file():
                continue
            result = {}
            current = None
            with candidate.open(encoding="utf-8") as handle:
                for line in handle:
                    if line.startswith("- grapheme: "):
                        key = line[len("- grapheme: "):].strip()
                        if re.fullmatch(r"[a-z]{1,7}", key) and key not in result:
                            current = key
                            result[current] = []
                        else:
                            current = None
                    elif current is not None and line.startswith("  - "):
                        result[current].append(line[4:].strip())
            if result:
                return result
        return {}

    @staticmethod
    def _load_bank_word_dict(bank):
        """从 dsdur/dsdict-en.yaml 提取 英文词 → [音素]。

        与中文词典同一套行扫描；键是小写英文词（允许撇号），值是 en/* 音素。
        声库没有这份词典时返回空字典，英文歌词会明确报错而不是静默哑掉。
        """
        for candidate in (Path(bank) / "dsdur" / "dsdict-en.yaml", Path(bank) / "dsdict-en.yaml"):
            if not candidate.is_file():
                continue
            result = {}
            current = None
            with candidate.open(encoding="utf-8") as handle:
                for line in handle:
                    if line.startswith("- grapheme: "):
                        key = line[len("- grapheme: "):].strip().lower()
                        if re.fullmatch(r"[a-z][a-z'\u2019-]{0,31}", key) and key not in result:
                            current = key
                            result[current] = []
                        else:
                            current = None
                    elif current is not None and line.startswith("  - "):
                        result[current].append(line[4:].strip())
            if result:
                return result
        return {}

    # ---------- 拼音 → 音素 ----------

    def phrase_readings(self, run):
        return self._pinyin(run)

    def map_phonemes(self, raw, lang=None):
        """裸音素按语言前缀补齐并对照声库音素表；有一个查不到就整字不唱。

        `lang` 限定只试哪一种前缀：中文读音只认 zh/，英文词只认 en/。
        不限定的话，一个查不到的中文音素会撞上同名的英文音素（en/zh、en/r
        这类名字两边都有），唱出错误的音却不报错——静默错误比明确失败更难
        发现，所以宁可整字不唱。
        """
        if self.phoneme_set is None:
            return list(raw)
        prefixes = (f"{lang}/",) if lang else ("zh/", "en/", "ja/")
        mapped = []
        for phoneme in raw:
            if phoneme in self.phoneme_set:
                mapped.append(phoneme)
                continue
            for prefix in prefixes:
                if prefix + phoneme in self.phoneme_set:
                    mapped.append(prefix + phoneme)
                    break
            else:
                return []
        return mapped

    def phonemes_from_reading(self, reading):
        if not reading:
            return []
        raw = self.pinyin_dict.get(reading)
        if not raw:
            return []
        # 声库字典的值可能是 list（权威）或空格串（opencpop 兜底）。
        phones = raw.split() if isinstance(raw, str) else list(raw)
        return self.map_phonemes(phones, "zh")

    def phonemes_from_word(self, word):
        """英文词 → 音素。

        先整词查 dsdict-en（声库自带的词典，约 12 万条，权威）；
        整词没有时，再看能不能拆成几个词典里确实存在的子词——`heartbreaker`
        不在词典里，但 `heart` + `breaker` 都在，拼起来就是这个词该有的音，
        不是拟音、也不是歌曲特判。拆不动就返回空列表，由调用方报出词和位置。
        """
        if not word:
            return []
        key = str(word).strip().lower().replace("\u2019", "'")
        raw = self.word_dict.get(key)
        if raw:
            mapped = self.map_phonemes(raw, "en")
            if mapped:
                return mapped
        gerund = self.phonemes_from_dropped_g(key)
        if gerund:
            return gerund
        parts = self.split_known_subwords(word)
        if not parts:
            return []
        phones = []
        for part in parts:
            mapped = self.map_phonemes(self.word_dict.get(part) or [], "en")
            if not mapped:
                return []
            phones.extend(mapped)
        return phones

    def phonemes_from_dropped_g(self, word):
        """把 `waitin` / `waitin'` 这类吞掉 g 的写法接回 -ing 读音。

        歌词里的 g 音脱落很常见（waitin'、nothin'、mornin'），它不是复合词，
        拆子词会拆错（wai + tin）。这里只做一条可验证的规则：去掉尾部
        in / in' 后补回 ing，并且补出来的词必须在词典里。
        """
        key = str(word or "").strip().lower().replace("\u2019", "'")
        if key.endswith("'"):
            key = key.rstrip("'")
        if not key.endswith("in") or len(key) < 5 or not re.fullmatch(r"[a-z]+", key):
            return []
        raw = self.word_dict.get(key[:-2] + "ing")
        if not raw:
            return []
        return self.map_phonemes(raw, "en")

    def split_known_subwords(self, word):
        """把词典里没有的词拆成若干词典里有的子词；拆不动返回 None。

        规则保守到不会造音：
          * 只拆纯字母词（撇号、连字符、数字不拆，避免把 don't 拆成 don + t）；
          * 每段至少 MIN_SPLIT_PART 个字母，段数不超过 MAX_SPLIT_PARTS；
          * 必须完整覆盖整个词，每段都要在英文词典里；
          * 段数最少优先；同段数时让最短的段尽量长（heart+breaker 而不是
            heartbreak+er：两段都两段，后者把一个单词切成 9+2，音会断在错的地方）。
        """
        key = str(word or "").strip().lower()
        if len(key) < MIN_SPLIT_WORD or not re.fullmatch(r"[a-z]+", key):
            return None
        n = len(key)
        best = [None] * (n + 1)
        best[n] = ()

        def rank(parts):
            return (len(parts), -min(len(part) for part in parts))

        for i in range(n - 1, -1, -1):
            choice = None
            for j in range(n, i + MIN_SPLIT_PART - 1, -1):
                part = key[i:j]
                if len(part) < MIN_SPLIT_PART or part not in self.word_dict:
                    continue
                rest = best[j]
                if rest is None:
                    continue
                candidate = (part,) + rest
                if len(candidate) > MAX_SPLIT_PARTS:
                    continue
                if choice is None or rank(candidate) < rank(choice):
                    choice = candidate
            best[i] = choice
        parts = best[0]
        return parts if parts and len(parts) > 1 else None

    @staticmethod
    def split_onset(phones):
        """音素串 → (声母, 韵母)。中文音节最后一个音素是韵母，前面都算声母。"""
        if len(phones) <= 1:
            return [], list(phones)
        return list(phones[:-1]), [phones[-1]]

    @staticmethod
    def is_sonorant(phoneme):
        return phoneme.split("/")[-1] in SONORANTS

    # ---------- 音符 → 音节 → DS 段落 ----------

    @staticmethod
    def _parse_items(score):
        items = []
        for raw in score:
            if not isinstance(raw, (list, tuple)) or len(raw) < 3:
                raise ValueError(f"音符格式不对：{raw!r}，应为 [起始秒, 时长秒, 音高, 歌词]")
            start, dur = float(raw[0]), float(raw[1])
            midi = raw[2]
            lyric = str(raw[3]).strip() if len(raw) > 3 and raw[3] is not None else ""
            if dur <= 0:
                raise ValueError(f"音符时长必须大于 0：{raw!r}")
            items.append((start, dur, midi, lyric))
        items.sort(key=lambda item: item[0])
        return items

    def _readings_by_index(self, items):
        """整串查拼音，按音符索引归集——多音字只能靠上下文消歧。"""
        chars = []
        for index, (_, _, _, lyric) in enumerate(items):
            chars.extend((index, ch) for ch in HAN.findall(lyric))
        run = "".join(ch for _, ch in chars)
        readings = self.phrase_readings(run) if run else []
        at = {}
        for (index, _), reading in zip(chars, readings):
            at.setdefault(index, []).append(reading)
        return at

    @staticmethod
    def _rest(dur, diagnostic=None, at=None):
        rest = {"notes": [(None, round(dur, 4))], "onset": [], "final": [], "rest": True}
        if diagnostic:
            rest["diagnostic"] = diagnostic
        if at is not None:
            rest["at"] = round(float(at), 4)
        return rest

    @staticmethod
    def _has_sung(syllables):
        return any(not s["rest"] for s in syllables)

    def _place_hosts(self, syllables):
        """给停顿后面那个字的清声母安排落脚点。

        只处理字头确实要转移的停顿：英文、浊响音、没有声母的音节一律不碰，
        模型输入保持原样。连续多个休止（含空词延音）当一整段静音看，字头落在
        整段末尾，避免末尾那段太短或没有归属时字头被挤回前一个字。
        段首留白不在这里处理，仍由句首机制负责。
        """
        placed, i, sung, total_count = [], 0, False, len(syllables)
        while i < total_count:
            syl = syllables[i]
            if not syl["rest"]:
                placed.append(syl)
                sung = True
                i += 1
                continue
            j = i
            while j < total_count and syllables[j]["rest"]:
                j += 1
            run = syllables[i:j]
            nxt = syllables[j] if j < total_count else None
            movable = bool(
                sung and nxt and nxt["onset"]
                and not all(self.is_sonorant(p) for p in nxt["onset"])
            )
            span = round(sum(d for rest in run for _, d in rest["notes"]), 6)
            if not movable or span < ONSET_HOST_MIN + ONSET_HOST_TAIL:
                placed.extend(run)
                i = j
                continue
            host = round(min(ONSET_HOST_LEN, span - ONSET_HOST_TAIL), 6)
            silence = round(span - host, 6)
            hosted = self._rest(host)
            hosted["host"] = True
            if silence > 0:
                diagnostic = next((r.get("diagnostic") for r in run if r.get("diagnostic")), None)
                at = next((r.get("at") for r in run if r.get("at") is not None), None)
                placed.append(self._rest(silence, diagnostic, at))
            placed.append(hosted)
            i = j
        syllables[:] = placed

    def _syllables(self, items, reading_at, dropped=None, strict=True):
        """第一遍：拆音节。一个音节 = 一个词，可能跨多个音符（拖腔）。

        中英混排时按歌词里的原始顺序取词：汉字走拼音读音，英文词走整词查表。
        `strict=False` 时，词表查不到读音的字只丢这个字、音的时间照旧，并把
        丢掉的字记进 `dropped`（不连累整句，也不静默）。
        """
        if dropped is None:
            dropped = []
        syllables, text = [], []
        has_latin = False
        cursor = 0.0
        for index, (start, dur, midi, lyric) in enumerate(items):
            if start > cursor + GAP_EPS:
                syllables.append(self._rest(start - cursor))
                cursor = start
            if midi is None or (not lyric and not self._has_sung(syllables)):
                syllables.append(self._rest(dur))
                cursor = start + dur
                continue
            if not lyric:
                # 拖腔：并入上一个音节的音符，不新增词。若它前面刚插了休止，
                # 这个空词就没有归属：不能静默吞掉它的时长，否则后面的音符
                # 会整体前移；保留等长静音并标记，便于定位和测试。
                if syllables and not syllables[-1]["rest"]:
                    syllables[-1]["notes"].append((int(midi), round(dur, 4)))
                else:
                    syllables.append(self._rest(dur, "orphan-sustain", start))
                cursor = start + dur
                continue
            units = []
            unreadable = []
            readings = list(reading_at.get(index, []))
            han_seen = 0
            for match in TOKEN.finditer(lyric):
                tok = match.group(0)
                latin = not HAN.fullmatch(tok)
                if latin:
                    phones = self.phonemes_from_word(tok)
                    has_latin = has_latin or bool(phones)
                else:
                    reading = readings[han_seen] if han_seen < len(readings) else ""
                    han_seen += 1
                    phones = self.phonemes_from_reading(reading)
                if phones:
                    units.append((tok, phones, latin))
                else:
                    # 不许静默删词：唱不出来的词连同它的位置一起报出去。
                    unreadable.append(tok)
            if unreadable:
                where = "、".join(f"「{tok}」（{start:.2f} 秒）" for tok in unreadable)
                if strict:
                    raise ValueError(
                        f"{where} 没有可唱的音素：声库词典查不到，也无法可靠拆成已知子词。"
                        "请改写这个词，或换一个有相应读音的声库"
                    )
                for tok in unreadable:
                    dropped.append({"word": tok, "at": round(start, 4)})
            if not units:
                if strict:
                    raise ValueError(f"「{lyric}」没有可唱的音素（声库音素表里查不到读音）")
                # 这个音一个字也唱不出来：它仍占原来的时间，前面的字按延音接上，
                # 前面没有字就留等长静音（时间一秒不吞）。
                if syllables and not syllables[-1]["rest"]:
                    syllables[-1]["notes"].append((int(midi), round(dur, 4)))
                else:
                    syllables.append(self._rest(dur, "orphan-sustain", start))
                cursor = start + dur
                continue
            step = dur / len(units)
            for grapheme, phones, latin in units:
                if latin:
                    # 英文音节不做中文的「声母前移」：整个词的音素留在本音符
                    onset, final = [], list(phones)
                else:
                    onset, final = self.split_onset(phones)
                syllables.append({
                    "notes": [(int(midi), round(step, 4))],
                    "onset": onset,
                    "final": final,
                    "rest": False,
                })
                text.append(grapheme)
            cursor = start + dur
        return syllables, text, has_latin

    def build_from_score(self, score, max_seconds=300, strict=True, dropped=None):
        """外部音符 → (notes, text, lang)。"""
        items = self._parse_items(score)
        if not items:
            return [], "", "zh"
        reading_at = self._readings_by_index(items)
        syllables, text, has_latin = self._syllables(items, reading_at, dropped, strict)

        # 停顿末尾给下一个字的清声母留位置（只动确实要转移的地方）。
        self._place_hosts(syllables)

        # 首字的清声母前面补一个短休止，否则它会挤占第一个音符的时长；
        # 浊响音本身带音高，留在本音符开头即可。
        first = next((i for i, s in enumerate(syllables) if not s["rest"]), None)
        # 前面已经有休止（包括调用方给的）时不需要再补：那段空隙已经够清声母用，
        # 再补一段只会把这一句整体推晚。
        if first == 0 and syllables[first]["onset"] and not all(
            self.is_sonorant(p) for p in syllables[first]["onset"]
        ):
            leading = self._rest(LEADING_REST_SEC)
            # 这段休止不是谱面内容，是引擎为了让清声母不占音符时长额外加的；
            # 标记出来，转换结果与调用方才能只把这段前移/裁掉。
            leading["leading"] = True
            syllables.insert(first, leading)

        # 第二遍：每个词 = 自己的韵母 + 下一个字的清声母（浊响音留在下一个字开头）
        #
        # 字头只借给紧挨着的下一个音节。中间隔着够长的停顿时不借，改由那段停顿
        # 末尾留出的位置（_gap_rests 的 host）唱歌头；否则字头会被搬到上一个字的
        # 结尾，隔着停顿听起来像串到前一句，本字反而丢了声母。短停顿仍然是跨过去
        # 借，保持连唱。
        sung_so_far = False
        for i, syl in enumerate(syllables):
            word = ["SP"] if syl["rest"] else list(syl["onset"]) + list(syl["final"])
            if syl["rest"]:
                # 段首留白（预卷 / 调用方给的静音）和句首休止照旧接管首字声母；
                # 段内普通休止不接管，只有停顿末尾的专用位置可以。
                may_take = bool(syl.get("leading") or syl.get("host") or not sung_so_far)
            else:
                sung_so_far = True
                may_take = True
            if not may_take:
                syl["word"] = word
                continue
            target = None
            for nxt in syllables[i + 1:]:
                if nxt["rest"]:
                    if syl["rest"] or nxt.get("host"):
                        break
                    # 短停顿：维持原来的连唱做法，跨过去借字头。
                    continue
                target = nxt
                break
            if target is not None and target["onset"] and not all(
                self.is_sonorant(p) for p in target["onset"]
            ):
                word = word + target["onset"]
                target["onset"] = []
            syl["word"] = word

        # 第三遍：铺成音符。一个音节跨多个音符时只有第一个带音素，其余标连音。
        notes = []
        for syl in syllables:
            for k, (midi, dur) in enumerate(syl["notes"]):
                note = {
                    "phones": syl["word"] if k == 0 else [],
                    "midi": midi,
                    "dur": dur,
                    "rest": midi is None,
                    "slur": 0 if k == 0 else 1,
                }
                if syl.get("diagnostic"):
                    note["diagnostic"] = syl["diagnostic"]
                    note["at"] = syl.get("at")
                if syl.get("leading"):
                    note["leading"] = True
                notes.append(note)

        # 超长按音符边界截断，并去掉结尾休止
        total, kept = 0.0, []
        for note in notes:
            if total + note["dur"] > max_seconds:
                break
            kept.append(note)
            total += note["dur"]
        while kept and kept[-1]["rest"] and not kept[-1].get("diagnostic"):
            kept.pop()
        lang = "en" if has_latin else "zh"
        return kept, " ".join(text) if has_latin else "".join(text), lang

    def build_ds(self, notes, text, lang="zh"):
        """内部音符 → DS 段落字段。ph_num 按词不按音符，连音音符不占 ph_num。"""
        ph_seq, ph_num = [], []
        note_seq, note_dur, note_slur = [], [], []
        for note in notes:
            if not note.get("slur"):
                ph_seq.extend(note["phones"])
                ph_num.append(len(note["phones"]))
            note_seq.append("rest" if note["rest"] else midi_to_name(note["midi"]))
            note_dur.append(round(note["dur"], 4))
            note_slur.append(int(note.get("slur", 0)))
        return {
            "offset": 0,
            "text": text,
            "lang": lang,
            "ph_seq": " ".join(ph_seq),
            "ph_num": " ".join(str(n) for n in ph_num),
            "note_seq": " ".join(note_seq),
            "note_slur": " ".join(str(s) for s in note_slur),
            "note_dur": " ".join(str(d) for d in note_dur),
        }

    def convert(self, score, max_seconds=300, strict=True, dropped=None):
        """外部音符 → (DS 段落, 内部音符, 文本, 语言)。

        `strict=False` 时词表查不到的字只丢那个字、不丢整句；丢掉的字连同
        时间进 `ds["dropped_words"]`，调用方据此提示，唱不了的字不会悄悄消失。
        """
        notes, text, lang = self.build_from_score(score, max_seconds, strict, dropped)
        ds = self.build_ds(notes, text, lang)
        # 句首清声母前补的真实额外时长：调用方按它把整段前移（或由引擎裁掉），
        # 不能当成谱面里的休止；没有补时是 0。
        ds["leading_rest_sec"] = round(self.leading_rest_sec(notes), 4)
        if dropped:
            ds["dropped_words"] = [dict(item) for item in dropped]
        return ds, notes, text, lang

    @staticmethod
    def leading_rest_sec(notes):
        if notes and notes[0].get("leading"):
            return float(notes[0]["dur"])
        return 0.0


def split_phrases(score):
    """按休止（音高为 null）切句，每句时间轴归零。

    休止音符作为分隔符不进任何一段；句尾靠分段 + 段首前导短休止形成气口，
    句与句因此不粘连（唯一模式：按句分段）。
    """
    phrases, current = [], []
    for raw in score:
        midi = raw[2] if isinstance(raw, (list, tuple)) and len(raw) >= 3 else None
        if midi is None:
            if current:
                phrases.append(current)
                current = []
            continue
        current.append(raw)
    if current:
        phrases.append(current)

    result = []
    for phrase in phrases:
        base = float(phrase[0][0])
        local = [
            [round(float(n[0]) - base, 4), n[1], n[2], n[3] if len(n) > 3 else ""]
            for n in phrase
        ]
        result.append(local)
    return result
