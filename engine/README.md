# 歌声合成引擎

本目录的 Python 代码是本项目自行实现的：负责把外部音符转成 DiffSinger 曲谱、
管理合成进程（一行 JSON 进 / 一行 JSON 出）。设计思路参考了
[cortico-world-singer-for-coopanion](https://github.com/wocwang/cortico-world-singer-for-coopanion)
（MIT），未复制其源码。

真正的推理由开源库 `diffsinger-utau`（pip 安装）完成；拼音用 `pypinyin` 查询。
运行环境与声库均不随项目打包，首次使用时另行安装。

## VST3 音源侧车（vst3_worker.py）

`vst3_worker.py` 用同一套 JSON 行协议驱动 VST3 乐器：加载插件、把音符渲染成 WAV。
依赖 `pedalboard`、`numpy`、`mido`（`pip install pedalboard numpy mido`）。

启动后先输出一行 ready，之后每个请求回一行 result：

```
worker → 调用方  {"type":"ready","sampleRate":48000}
调用方 → worker  {"op":"render","id":1,"plugin":"...","notes":[{"pitch":60,"start":0.0,"dur":0.5,"vel":100}],"duration":4.0,"out":"...wav","preset":"...state"}
worker → 调用方  {"type":"result","id":1,"ok":true,"peak":0.79,"seconds":4.0}
worker → 调用方  {"type":"result","id":1,"ok":false,"kind":"param|load|render","error":"..."}
调用方 → worker  {"op":"shutdown"}
```

- `plugin` 可以传 Windows 的 `.vst3` 目录包，也可以传内层 DLL；目录包会自动找
  `Contents/x86_64-win/*.vst3`（pedalboard 只认内层 DLL）。
- `preset` 可选：厂商预设状态文件的路径。给了就先把插件切到那份状态再渲染，不给就用
  插件默认状态（上一次渲染用过的预设会被撤掉）。预设文件是状态内容，不是插件状态
  容器，所以由 `vst3_preset.py` 做容器手术装进去：外层 VST3 预设文件的块索引、内层
  VST2 FXB 的 `CcnK`/状态块长度、状态块里描述文档长度的字段，全部按新长度重算。
  装不进去（文件不存在、不是 XML、根元素对不上、结构认不出）按 `load` 报错，进程不崩。
- 采样器是流式加载，刚加载就渲染会静音：每个插件先预热到峰值 > 0.001 再正式渲染，
  之后每次调用都用 `reset=False`。
- 实测音域：Ample Bass（ABPL）MIDI 40–72，Ample Guitar（AGML）42–84。超出音域的音
  会静音，worker 直接按 `param` 报错，不写空 WAV。
- 渲染后检查峰值，全静音按 `render` 报错；插件路径不存在或加载失败按 `load` 报错。
- 自检：`python -X utf8 engine/vst3_worker.py --selftest`（加载 Ample Bass 渲染 4 个音，
  成功打印 `OK`）。

## 耳朵的音乐分析（ears_beats / ears_harmony / ears_music）

`music` 任务把一段音频变成拍点、小节、调性和每拍/每小节的和弦与低音。三个文件各管一段：

- `ears_beats.py`：Beat This! 的 ONNX 推理（官方 1500 帧开窗与 keep_first 聚合、minimal 峰值规则）、
  拍点整理（局部稳定间隔、2 倍间隔的补拍候选）和强拍相位（主导间隔 + 相位占比，达不到要求就明说未识别）。
- `ears_harmony.py`：窄带长窗谱 → 低音路径（八度与切换代价）→ 调性相关 → 七种和弦模板的逐拍拟合 →
  带静音状态的 Viterbi，并按“同根音 + 同三度”的段落只统一扩展音（研究里冻结的 E 规则）。
- `ears_music.py`：把两者接起来，写 `music.json`（逐拍表、小节表、候选、低把握拍、参数与分步耗时）。
  没有 `beat_this_final0.onnx` 或 `logmel.onnx` 时不下载；`music` 返回固定时间窗（默认 2 s）调性、和弦与低音候选，
  `analysisUnit: "fixed-window"`、`harmonyDegraded: true`，不写拍速、拍点、拍号或小节，并保留在 `windows` 中供区间追问。

依赖只有 numpy 与 scipy（耳朵基础环境已包含）；拍点需要可选组件“节拍与小节”（Beat This! ONNX，
`nilsbc/beat-this-onnx`，MIT，pin 到固定 revision 并在安装与状态检测时校验 sha256）。和弦与调性不依赖任何神经网络模型，
也不依赖和弦识别模型；不按曲名或真值调整参数。

复现的来源与限制：可加性研究在 `D:\AnyAudio研究\vocal2midi-poc\experiments\`（ears-073-r1 / r1-2 / r2），
本目录的实现是那三轮冻结结论的移植，没有重新选型。与研究不同的实现细节写在 `ears_beats.py` 顶部：
用 ffmpeg 直接解码成 22050 单声道（和研究用的 soxr 同为多相重采样），以及用
`scipy.ndimage.maximum_filter1d` 取代 torch 的 `max_pool1d`，因此运行时不装 torch。

拍间距出现两倍时，这里不按“连续段越长越像变速”去猜，而是查四条同时成立才补细分：区间前后各两拍
保持同一稳定速度、该段每个间隔都是严格的两倍、稀疏拍与段后的下一拍都落在同一网格上、以及中点位置
本身有起音能量（起音强度与真实拍点同量级、明显高于空位置）。补出的拍在明细里标 `source: "fill-half"`，
模型检出的拍一个不改不删；四条里有任何一条不成立就保留原样并记进 `uncertainRuns`（例如只到 3 倍间隔、
或中点没有起音——那更像是真实变速）。结尾静音只记为 `tail`，最后一小节按一拍长度收尾，不会把无声段落
撑成一个完整小节；被判为静音（N）的拍没有和弦也没有低音候选。

拍号不只凭速度或模型强拍间隔下结论：`ears_beats.rhythm_credibility` 在模型主拍网内寻找重复的起音峰，只有内部细分位置反复有峰、且强度不是噪声，才报告拍内细分的证据。拍内有重复细分时，拍号降为 `tentative`，列出更靠前的候选（例如三等细分时先列 6/8，再列 3/4 与 4/4）；强拍证据缺失时 `insufficient`，不声称已识别拍号。速度在快慢两层之间跳变时也标记 `ambiguous` 并给两种读法；三等细分同时给出按模型慢拍、按细拍和按每小节两大拍的等效计数。模型拍点、拍速报告值与和声网格不被悄悄改写，工具文字、`music.json` 的 `rhythm` 和区间追问保持一致。普通均匀且无重复内部细分的 4/4 仍可由强拍相位判为 `supported`。这只降低误报，不把 6/8 或某首曲的读数当成已修复的真值。

明确不做：不产出人声的和声声部、不把低把握结果或未获证据支持的拍号写成确定值。研究里依赖 BTC 神经网络和弦模型与 librosa/DS 特征的那轮（后果更准但更重）没有随插件交付，这里用的是可随插件交付的轻量版本。
