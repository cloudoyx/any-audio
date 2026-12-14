# anyaudio_ears — 听得见的耳朵

耳朵负责"听"：把一段音频变成能继续用的东西。它不负责唱（那是 `anyaudio_sing`），不负责工程（那是 `anyaudio_project`）。

## 三种能力，按需取

| task | 产物 | 什么时候用 |
|---|---|---|
| `separate` | `stems/vocal.wav`、`stems/backing.wav`（音频同长、相加还原原曲） | 翻唱：从混音里取人声与伴奏 |
| `transcribe` | `words.json`（每个词带起止时间） | 只要文字与时间：有声书对轨、字幕、核对词稿 |
| `score` | `score.json`、`singing_notes.json`、`report.json` | 要能改、能唱的带词谱 |

`score` 需要词，所以只写 `score` 时工具会自动先跑听写并在结果里说明它跑了什么。

固定的处理顺序是 separate → transcribe → score；一个任务一个人工决定，不要一股脑全开：
- 已经有独立人声（不需要分轨）就跳过 `separate`；
- 只想知道唱了什么、词在哪，就只 `transcribe`；
- 已有整曲混音、要出可唱谱，才三样一起。

## 调用的写法

```
anyaudio_ears(input: "D:/work/歌.m4a", tasks: ["separate","transcribe","score"], language: "auto")
anyaudio_ears(input: "D:/work/人声.wav", tasks: ["transcribe"], language: "zh")
anyaudio_ears(input: "D:/work/人声.wav", tasks: ["score"], lyrics: "已经知道的一句词")
```

- `input`：本机音频路径，绝对路径或工作区相对路径。
- `language`：`auto` / `zh` / `en`。已知语言就写死，自动判断会错在短段上。
- `lyrics`：人已经给了词、但拿不到可靠的听写结果时用。没有时间戳的歌词只能按有声段估算，报告里会标出来。
- 不要为了"看起来更好"而改参数：这些阈值是产品口径，不是每首歌可调的旋钮。

## 产物怎么接下去

- 任务默认写在 `.anyaudio/ears/<任务>/` 下；这种任务的回包给 **`earsJob`** 和一张紧凑分句表（每句的音符下标范围），不给整份音符。
- 唱整首：`anyaudio_sing(projectId: ..., earsJob: "<回包里的任务名>")`。工具自己读 `score.json`/`report.json`，保留原时间、音高、延音，按真实分句插休止，并跳过没有词的间奏段。
- **不要手抄音符**，也不要把整首谱按记忆重写：抄一份 277 音的长串正是把 20 句唱成一整段的原因。
- 改词：加 `lyricEdits: [{index, lyric}]`，`index` 是该任务 `score.json` 的音符下标（分句表 `from`–`to` 就是范围）。只动歌词，时间、音高、延音和底谱都不动；中文整首可能有一两百处同音字，**不设处数上限**，但每个音符只能改一次、下标必须真实。不要借它重写整首，整首改写要另说清来源。
- 只有把 `outDir` 指到工作区外时，回包才退回旧方式（直接给 `notes`）；那种目录不能当 `earsJob` 用。
- `score.json` 是剪辑台/卷帘窗读的谱（`kind: anyaudio-roll-score`），改谱走工程侧，不要在耳朵里改。
- `stems/vocal.wav` 与 `stems/backing.wav` 是分析中间产物：要放进工程时由 `anyaudio_project` 决定放哪一轨、默认是否静音，耳朵不自动插轨。
- `report.json` 里有 `missing`（有词无音）与 `boundary_moves`/`boundary_kept`（句界是否因跨词移动）。这些是给人看的疑点。

```
anyaudio_ears(input: "D:/work/歌.m4a", tasks: ["separate","transcribe","score"])
→ earsJob: "歌-1734…"（分句表：1:0-18，2:19-23，…）
anyaudio_sing(projectId: "prj_…", earsJob: "歌-1734…")
→ 只想把第 3 句一个同音字改掉：anyaudio_sing(projectId: "prj_…", earsJob: "歌-1734…", lyricEdits: [{index: 24, lyric: "时"}])
```

## 缺依赖时怎么说

耳朵有自己的一套运行环境，和唱歌、VST3 都不共用。缺东西时工具会直接报要装哪一项，并指向设置页：**AnyAudio → 耳朵**。

- 不要自己下载模型、不要 `pip install`、不要临时找别的模型顶替——装什么、放在哪由设置页决定。
- 缺 `base`：整体不可用，先装基础环境（约 185 MB，含解释器与依赖）。
- 缺 `separate` / `transcribe` / `score`：对应任务不可用，其余任务照常。可以只装需要的那一项。
- 装完再调一次工具即可；已经落地的产物会复用，不会重来。

## 结果怎么报（重要）

**"挂上了"不等于"听对了"。** 报告时按事实说：
- 词都挂上了，就说"全部挂上"，同时说明识别可能听错（同音字、连读、漏字）；
- `missing` 非空，就把缺的词和位置说出来；
- `boundary_kept` 非空，说明有词跨句界且没能改到干净间隙——这是跨句疑点，要让人耳确认；
- 不要承诺陌生歌曲的准确率，也不要拿"没有缺音"包装成"歌词正确"。

已知边界（不要当成 bug 反复试）：
- 中文用同一个多语 Whisper，字面常出同音字（铃/零、问/吻），读音往往是对的；
- 英文多音节词整词落在一个音上，声库字典查不到的词会让整句唱不出来，这是唱歌侧的事；
- 短段听写比整曲差；只有整段落在静音里的词才会被静音门禁丢掉，跨在静音与演唱之间的段首词会保留；
- 分句按声学停顿，英文可能把两行并成一句，也可能切得偏碎。

## 不要做的事

- 不选声库、不决定混音、不改已有工程；
- 不为了对齐而编词、改词或补字；
- 不把整份 `score.json` 抄进对话或参数来"保证完整"；整首交给 `earsJob`，改动只写 `lyricEdits`；
- 不用音符数、挂上率或句数当质量证明：数够不等于唱得对，缺词和疑点要照实说；
- 不自行安装/升级/替换依赖来"试一下"；缺什么就按设置页的项报给用户；
- 不在没有安装的情况下假装跑过；报错原文要带给用户，不要自己翻译成"失败了"。
