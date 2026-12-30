<div align="center">

<img src="docs/assets/hero.png" alt="AnyAudio" width="100%">

**让 Agent 做出真正的声音。**

An agent-driven audio production toolkit for music, singing, sound effects, narration, and mixing.

让 Agent 帮你写歌、唱歌、编曲、配音、做剧、混音，最后在剪辑台上试听和微调。

[![License: MIT](https://img.shields.io/badge/license-MIT-2ea44f.svg)](https://github.com/cloudoyx/any-audio/blob/main/LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.19-339933.svg)](https://nodejs.org)
[![DSH plugin](https://img.shields.io/badge/DeepSeek%20Harness-plugin-4b6bfb.svg)](#安装)
[![WorkBuddy plugin](https://img.shields.io/badge/WorkBuddy-plugin-22c55e.svg)](#安装)
[![Codex plugin](https://img.shields.io/badge/Codex-plugin-8b5cf6.svg)](#安装)
[![Status](https://img.shields.io/badge/status-early%20release-orange.svg)](#已知限制)

[先听为快](#先听为快) · [剪辑台](#剪辑台) · [安装](#安装) · [音源](#音源) · [配音](#配音) · [唱歌](#唱歌) · [耳朵](#耳朵) · [English](https://github.com/cloudoyx/any-audio/blob/main/README.md)

</div>

---

AnyAudio 是一套开源的 Agent 音频制作工具，**Agent 负责创作和编排，人负责审美并指导 Agent 创作**，可以导出音频、MIDI 或 DAW 工程文件。

## 先听为快

### 原创与翻唱：两种做法

| 《青花瓷》 | 《但愿人长久》 |
| --- | --- |
| **按谱演唱 · SVS**　绮萱 | **歌声转换 · SVC**　大肥鱼·清甜 |
| 用歌词和音符合成歌声，并完成后期混音的成品。 | 保留原伴奏，换掉歌手音色，留意演唱的咬字、转音和换气。 |

<table><tr><td width="50%">《青花瓷》· SVS</td><td width="50%">《但愿人长久》· SVC</td></tr><tr><td>https://github.com/user-attachments/assets/2f3e2daf-07ce-41c5-802b-4348176f709f</td><td>https://github.com/user-attachments/assets/229634b3-67d4-441b-ad68-227ef29eb8c6</td></tr></table>

### 演奏与重编曲：《Fly Me to the Moon》

同一段 57.5 秒的 bossa nova，旋律与结构相同。A 版不使用 AnyAudio，由模型直接写 NumPy 合成；B 版由 AnyAudio 用本地采样音源与 VST3 乐器渲染。声音来源不同。

<table><tr><td width="50%">A 版 · 不用 AnyAudio</td><td width="50%">B 版 · 使用 AnyAudio</td></tr><tr><td>https://github.com/user-attachments/assets/9f496f67-0bd7-496e-96d9-4c2ccb4a28eb</td><td>https://github.com/user-attachments/assets/5298e3c9-1c9e-4acb-a734-089b0f1076d9</td></tr></table>

B 版使用本地采样音源与 VST3 乐器，声音更真实，高频细节更多、动态余量更大。

<details>
<summary>查看波形、频谱和实测数据</summary>

<table><tr><td width="50%" valign="top"><img src="samples/music-a.svg" width="100%"><sub>音乐 A 版 — 波形与频谱图</sub></td><td width="50%" valign="top"><img src="samples/music-b.svg" width="100%"><sub>音乐 B 版 — 波形与频谱图</sub></td></tr></table>

| | A 版 — 不用 AnyAudio | B 版 — 用 AnyAudio |
| --- | --- | --- |
| 峰值 / 平均电平 | -1.5 dBFS / -19.9 dB | -1.8 dBFS / -23.4 dB |
| 波峰因数 | 18.4 dB | 21.6 dB |
| 频谱质心 | 1,356 Hz | 1,633 Hz |
| 4 kHz 以上能量 | 6.8% | 10.7% |

</details>

### 广播剧制作：语音与音效

同一个 24 秒场景，五句对白，加上雨声、脚步声、开门声，做两遍。台词和时间完全一样。

<table><tr><td width="50%">A 版 · 不用 AnyAudio</td><td width="50%">B 版 · 使用 AnyAudio</td></tr><tr><td>https://github.com/user-attachments/assets/c4ae1a17-d7bc-4db1-b96a-be244fd75358</td><td>https://github.com/user-attachments/assets/4fca1c9e-b373-4ab7-b18b-afe3e81ad102</td></tr></table>

B 版人声情绪和节奏更贴合场景，音效更真实，细节更多。

<details>
<summary>查看波形、频谱和实测数据</summary>

<table><tr><td width="50%" valign="top"><img src="samples/drama-a.svg" width="100%"><sub>语音与音效 A 版 — 波形与频谱图</sub></td><td width="50%" valign="top"><img src="samples/drama-b.svg" width="100%"><sub>语音与音效 B 版 — 波形与频谱图</sub></td></tr></table>

| | A 版 — 不用 AnyAudio | B 版 — 用 AnyAudio |
| --- | --- | --- |
| 峰值 / 平均电平 | -1.5 dBFS / -27.5 dB | -1.5 dBFS / -26.1 dB |
| 波峰因数 | 26.0 dB | 24.6 dB |
| 频谱质心 | 5,629 Hz | 4,401 Hz |
| 4 kHz 以上能量 | 55.3% | 44.0% |

</details>

## 剪辑台

用户和 Agent 共用一条时间轴。选中片段，点「添加到对话」告诉它怎么改。也可以亲手调好一处，让 Agent 照着批量修改。

<img src="docs/assets/daw.png" alt="剪辑台中的 17 轨真实工程" width="100%">

<sub>17 轨真实工程。配音、钢琴、弦乐、音效各自成轨，右侧同步预览画面。</sub>

<details>
<summary>时间轴、素材箱与画面同步</summary>

从素材箱挑选录音或音效，拖动片段对齐画面。剪对白时放大波形，编曲时打开节拍网格，轨道多时调低轨高，方便比较各声部的进出位置。

</details>

<details>
<summary>片段效果、音量与声像包络</summary>

只想让一句话带回声，可以单独给片段加效果。想让脚步由远及近、从左走到右，就在片段属性里画音量和声像包络。多轨共用的处理可以放到总线上。

</details>

<details>
<summary>修改段落、音符与演唱</summary>

有谱面和节拍网格时，可以让 Agent 缩短桥段、重复副歌，或只改一个音的力度和唱词。演唱轨上的「改谱」用来调整曲谱，「换声」可以试听另一种音色，也可以只调整选中的一句。

</details>

<details>
<summary>保存、比较与恢复历史版本</summary>

先点「保存」，再打开「历史版本」为当前方案命名。可以比较两版的差异，恢复前也会自动保存当前状态。历史版本保留谱面和实际音频，备份时请保留整个工程目录。

</details>

<details>
<summary>导出音频、MIDI 与 REAPER 工程</summary>

混音成品可以导出为音频。想继续编曲，可以逐轨导出 MIDI，交给 Cubase 或 REAPER。导出 REAPER 工程（`.rpp`）会保留轨道、片段位置、音量、声像和淡入淡出，音源和效果器需要在 REAPER 里重新加载。

</details>

## 安装

AnyAudio 同时提供 DSH、WorkBuddy 与 Codex 三个宿主版本，按你在用的那个装。插件不带音源和模型，用到哪项再装哪项。

<details>
<summary>DSH 安装与配置</summary>

需要 Node.js 22.19+（22.x）或 24+（DSH 运行时自带）；语音、音频转码和封装视频等功能需要 ffmpeg。

```bash
dsh plugin --profile desktop add dsh-any-audio
```

如果 DSH 启动的不是 `desktop` profile，把 `desktop` 换成实际使用的 profile 名。装完重启一次 DSH，它才会加载这个插件。

第一次装好插件后，打开一个新对话会看到七步引导：欢迎、装音源、装音效包、选配音引擎、装唱歌引擎、装耳朵、完成（认识剪辑台入口）。每一步都能跳过，也可以稍后在「设置 → AnyAudio → 高级」里点「重新播放引导」再看一遍。

首次安装建议从这些资源开始。

- 音源用 GeneralUser GS（通用乐器，约 32 MB）
- 音效包用 BaseSFX（237 条真实录音，约 161 MB）
- TTS 引擎用 Edge（也可选 MiMo-TTS，需配置密钥）
- 唱歌可以装绮萱（SVS），也可以装大肥鱼·清甜或软萌（SVC），两条路线可独立安装
- 耳朵按需安装当前界面语言的听写与识谱模型（体积较大，可以先跳过，以后在设置里再装）

</details>

<details>
<summary>WorkBuddy 安装与配置</summary>

1. 打开 WorkBuddy：专家·技能·连接器 → 技能 → 套件
2. 点「+」，填 `cloudoyx/any-audio-workbuddy`，提交
3. 找到 anyaudio，点右边的「+」安装

更新：点装着 anyaudio 的那个名字旁边的「...」→ 刷新

</details>

<details>
<summary>Codex 安装与配置</summary>

1. 打开 ChatGPT 桌面端 → **自定义 → 插件**
2. 右上角 **添加 → 添加插件市场**
3. 来源填 `cloudoyx/any-audio-codex`，其余留空，点 **添加市场**
4. 找到 AnyAudio，点安装
5. 重启 ChatGPT

Codex 自带 Node 运行时，不需要另外安装。

更新：重走第 2–3 步，再点一次安装，然后重启。

</details>

## 快速开始

直接说你想做的作品，后续修改也可以接着说。

> 写一首两分钟的刷牙儿歌，用绮萱唱，副歌加一层和声。

> 把主唱换成软萌，伴奏和和声都留着。

生成视频时像平时一样提需求，Agent 会自己调用插件进行音频渲染：

> 做一个 30 秒的水墨动画：石缝里的一粒种子长成树苗。配一点中国风音乐和风声，不要旁白。

可以随着调整音乐细节和混音逻辑：

> 古筝主旋律，弦乐铺底，大提琴走低音；人声出现时把音乐压下去。

想写歌时说清楚需求，直接调用：

> 帮我写一首日式 RPG 的战斗曲目，可无限循环，30 秒到 60 秒。乐器用鼓组 + 电吉他 + 弦乐。

你甚至可以从零开始制作有声小说：

> 帮我把《三国演义》第一章做成有声小说，旁白低沉浑厚，角色音色要有所区分，配一些简单的配乐和音效即可。

做完之后打开顶部的**剪辑台**，声音已经按轨摆好了：

> 把第三句台词往后挪半秒，再把整条旁白轨降 2 dB。

**给 Agent**　先读宿主中的 AnyAudio 技能说明，检查本机资源。查询声库与声线无需创建工程。修改已有作品时先读工程，确认轨道和范围，尽量保留用户没要求改动的部分。

## 音源

插件支持两类音源：**SoundFont**（`.sf2`、`.sf3`、`.dls`）和 **VST3 乐器插件**。SoundFont 体积小、安装简单；VST3 音色更真实、可调性更好。两类可以同时使用。

<details>
<summary>推荐音源与自定义安装 · 第一次用建议先装 GeneralUser GS</summary>

| 音源 | 体积 | 许可证 | 获取方式 | 说明 |
| --- | --- | --- | --- | --- |
| GeneralUser GS | 32 MB | GeneralUser GS License v2.0 | 一键 | **SoundFont — 建议安装，默认基础音源与兜底**；唯一保证带鼓组的音源 |
| MuseScore General | 40 MB | MIT | 手动 | **SoundFont — 额外的通用管弦乐音源**；309 个预设，弦乐与合奏更完整 |
| Electric Guitar Clean | 446 MB（解压后） | CC0 1.0 | 手动 | SoundFont — 单乐器电吉他库 |
| Dexed | 8.9 MB | GPL-3.0 | 手动 | VST3 — FM 合成器，32 个音色 |
| Grand Piano (Audiolatry) | 6 MB | CC BY 3.0 | 手动 | VST3 — 单音色钢琴 |

仓库不打包任何音源。第一次用，先装默认的 GeneralUser GS 作为基础音源，然后根据自己的需要添加其他音源（也支持自定义音源，例如 Ample Sound 等）。

</details>

## 音效

音效取自已安装的音效库，库里没有时 Agent 会找线上 CC0，再没有才用音源采样或程序化合成。 基础包 BaseSFX 提供 237 条真实录音，也支持添加自己的音效包。

<details>
<summary>下载和安装 BaseSFX</summary>

| 音效包 | 条数 | 体积 | 获取方式 |
| --- | --- | --- | --- |
| BaseSFX | 237 | 161 MB | 手动下载、本地安装 |

在「设置 → AnyAudio → 音效」标签页或首次引导里下载压缩包，解压后把解压出来的 `BaseSFX` 目录完整路径填进「安装」即可。

</details>

## 配音

同一段广播剧可以让旁白和角色使用不同的声音，逐句生成、试听和修改。默认使用 Edge TTS，也可以选 MiMo。DSH 用户还可以用登录账号调用 DeepSeek TTS。

<details>
<summary>比较三种配音引擎、账号和声音控制</summary>

| 引擎 | Key | 说明 |
| --- | --- | --- |
| **Edge TTS**（默认） | 不需要 | 免费，走 Microsoft 公共接口；需要 ffmpeg 把 MP3 转成 WAV；可能被限流，插件会重试并给出明确错误。支持调语速、音高、音量。 |
| **MiMo-V2.5-TTS**（可选） | 普通 Open Platform API Key | 音色与风格更多；Key 存在 DSH 凭据里，只在宿主侧读取。可自行注册 API Key。语气用 `style` 描述。 |
| **DeepSeek TTS**（可选） | 不需要额外配置 | 用本机 DSH 登录的 DeepSeek 账号。只有两个音色（`stella` 女声、`tide` 男声），**不能调语速/音高/音量**；按字数计费，需账号有余额。 |

MiMo 与 DeepSeek 都是手动选项：保存 Key 或登录账号都不会自动切换默认引擎，要显式选择。MiMo 的默认音色 `mimo_default` 由服务端集群决定，不同区域可能不同，本版本只支持普通 Open Platform Key。DeepSeek 的 Key 就是 DSH 自己登录用的那一把，插件不会写入或删除它——删了会连带影响 DSH 的模型访问。

</details>

## 唱歌

- **原创路线 SVS**　让 Agent 写谱填词，或使用已有谱面，用绮萱演唱。改词、改旋律、加和声都可以从谱面入手。
- **翻唱路线 SVC**　已有演唱时，保留旋律与唱法，更换音色。可以只改一句，也可以把 SVS 唱出的主唱换成另一套声线。

<details>
<summary>按谱演唱 · 安装绮萱与可选显卡加速</summary>

1. **安装环境**　在「设置 → AnyAudio → 唱歌」选择原创路线，安装运行环境和声码器。
2. **下载声库包** 从 GitHub 或百度网盘、夸克网盘下载官方声库 zip，三处是同一个原包。
3. **安装声库** 回到设置页，填入本地 zip 完整路径并安装。

歌词支持中文和英文。英文整词查声库自带的英文词典，一个词唱一个音节；声库没有英文词典时，英文歌词会明确报错，不会静默哑掉。

### 显卡加速（可选增强）

- 选显卡时会先确认，然后额外下载约 216 MB 的 `onnxruntime-gpu`（含 CUDA/cuDNN）。插件实测多个镜像选最快的一个。
- 下载期间仍按 CPU 运行，关掉设置页也不中断。
- 装好后「自动」和「显卡」都走显卡，「CPU」仍走 CPU。若显卡环境不兼容，重装唱歌环境即可恢复。

实测速度：3 分钟的歌，CPU 约 247 秒，显卡约 28.5 秒，快约 8.7 倍。

</details>

<details>
<summary>歌声转换 · 安装环境、添加声线和试听</summary>

1. 在「设置 → AnyAudio → 唱歌」安装翻唱路线的环境。没有独立显卡也可以使用 CPU。
2. 添加大肥鱼·清甜或大肥鱼·软萌，也可导入可信的 RVC 模型与配套索引。
3. 选用已有的独唱人声，或先用耳朵分离伴奏。在剪辑台点「换声」，试听后再应用。

高音、和声重叠和伴奏漏音会影响效果。声线来源与使用范围见 [第三方说明](THIRD_PARTY_NOTICES.md)。

</details>

## 耳朵

在本机检查录音，识别节拍、调性与和弦，分离人声和伴奏，听写带时间戳的歌词并识成带词谱面。还可以对照乐谱，检查实际演奏和多个声部是否协调。

## 混音

音乐、旁白和音效按毫秒对齐。每轨可以调增益、声像和淡入淡出。把轨道标为 `narration`，旁白出现时自动压低背景声。母带支持峰值归一，混好后可以分段试听。

## 已知限制

- **工程规模上限**：单个工程最长 15 分钟、最多 20 轨，超出会直接报错。
- **插件不剪视频**：视频可以作为参考画面一起放进来，但画面上不做裁剪、拼接或转场。
- **音源支持 SoundFont 与部分 VST3**，不支持 SFZ；Kontakt 等需要专用容器的音源不在支持范围。
- **没有逐音符包络控制**：发音与释放由预设决定；断奏用短音符加缝隙，强弱用力度与表情控制。
- **中国乐器是 GM 近似**：`guzheng` 映射 Koto、`dizi` 映射 Flute、`erhu` 映射 Fiddle；专用音源会更好。
- **唱歌音质由声库和调教决定**：插件只提供安装渠道、接口和使用方式。
- **SVS 只保证绮萱声库**基本可用；其它声库接口开放但不保证加载与效果，需自行调教排查。
- **SVS 英文歌词不支持连音拖腔**：一个英文词占多个音符时，首音会静音、音高会漂；中文同结构正常。英文先按「一个音节一个音符」用。

## 支持项目

AnyAudio 是一个独立开源项目。如果它对你的工作或创作有所帮助，欢迎给 [AnyAudio](https://github.com/cloudoyx/any-audio) 点个 Star，也欢迎请我喝杯咖啡，支持后续开发。

无论金额多少，都感谢你的支持。

<div align="center">
  <img src="docs/assets/wechat-donate.png" alt="微信赞赏码" width="200">
  <p>微信支付</p>
</div>

## 许可证

代码采用 MIT，见 [LICENSE](https://github.com/cloudoyx/any-audio/blob/main/LICENSE)。

音源、声库、声线与第三方组件沿用各自许可证，见 [THIRD_PARTY_NOTICES.md](https://github.com/cloudoyx/any-audio/blob/main/THIRD_PARTY_NOTICES.md)。本仓库不分发任何音源库。
