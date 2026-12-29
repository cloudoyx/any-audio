---
name: anyaudio
description: AnyAudio 音频制作、分析、工程编辑和版本管理。按任务检查所需资源。
---

# AnyAudio

所有音频制作都走剪辑台工程，不要直接生成一个文件交给用户——那样人没法改。

## 工具一览

- 工程：`anyaudio_project`（`mode`: `create` 建、`add_material` 放素材、`read` 看结构、`update` 按 id 改、`render` 导出）
- 制作：`anyaudio_music`（编曲）/ `anyaudio_sfx`（音效）/ `anyaudio_sing`（歌声）/ `anyaudio_tts`（配音）
- 听：`anyaudio_ears`（分轨 / 听写 / 识谱 / 体检，以及音乐分析 `music`、谱面演奏核查 `perform`、声部协调 `coord`、谱面协调核查 `score_coord`、历史查询 `tasks:["history"]`；翻唱、扒谱、给旧录音取词谱都从它开始）
- 素材：`anyaudio_sources`（已安装的音源 / VST3，音效包查询用 anyaudio_sfx）
- 入口：`anyaudio_open_editor`（剪辑台）、`anyaudio_settings`（配置页）

以下为本平台的环境、安装与交付约定。制作方法见后面的《AnyAudio 音频创作与编辑指南》。只使用当前工具清单中可用的能力。

## 按任务检查环境

查看工程、比较历史、查询分析记录和单独检查谱面可直接操作。需要制作或重新演奏时，用 anyaudio_settings 检查所需资源。缺少相关资源时说明影响并给出设置页链接。无关组件不阻断任务。

## 按需使用以下入口

1. 制作前按需检查引擎、音源或声库。
2. `anyaudio_open_editor`：确认服务在跑，拿到地址。用户要链接之前必须先调它。
3. 用户说“新做一个”时用 `anyaudio_project` 的 `mode:"create"`；说“改之前的”时用 `mode:"read"`（不带 projectId 就是列工程）。
4. 改之前先 `mode:"read"`，看清轨道、片段 id、起点与增益。
5. 放素材用 `mode:"add_material"`；挪位置、调音量用 `mode:"update"`（`changes` 里按 id 指定，只传要改的字段）；导出用 `mode:"render"`。
6. 要翻唱或复刻一段录音时，先用 `anyaudio_ears` 拿到带词谱（有伴奏用 `separate + transcribe + score`，只有人声用 `transcribe + score`），再把返回的 `earsJob` 交给 `anyaudio_sing`；不要手抄整首音符。
7. 多轨有谱可单独调用 score_coord。按目标选择 music、perform（对照 earScore）、coord 或 checkup，无固定检查顺序。
8. 工程摘要用 summary，局部改音用 edit_notes，替换片段素材用 replace_material，段落编辑用 edit_bars，版本管理用 snapshot、snapshots、compare_versions、restore_snapshot。
9. 音乐分析先问目标区间，用 `range` 读结果：每个覆盖小节一行，按时刻对照和弦变化与实测低音；弱起、〔低把握〕／〔部分低把握〕照实转述，“未测出”和降级时没有小节都不能补造。限时创作优先目标乐句，先把该范围完成成可编辑、实际会发声的工程编配并生成音频；有两条以上可核对谱面声部时，按第 7 步先保存工程并实际单独完成 `score_coord`，再做 `music`、`perform`、`coord` 核查和回改，不为分析扫无关开头或尾段；参考人声仅用于对齐进唱、句界或落点时不全文听写取谱。时间到仍有未核查处，保留可编辑编配并说明核查边界，不把初稿说成成品。
10. 改完把地址给用户：`<地址>editor` 可以在应用的浏览器面板里打开，人在里面拖、改、保存。

## 缺东西怎么说

- **硬缺失**（不配就干不了）：工具直接失败，返回 `code`、`message`、`next`、`settingsUrl`。照 `next` 做：说清缺什么，把 `settingsUrl` 写成链接，等用户配完再继续。不要自己编原因，也不要假装成功。
- **软提醒 = 必须停。** 制作类工具（配音 / 编曲 / 音效 / 歌声）的结果里可能带 `reminders`——那表示有些东西“能用但还没配过”。
  - 看到 `reminders` 就**停下来**：不要继续写谱、不要继续生成、不要换个工具绕过去。
  - 每一条用一句话告诉用户，附上它的 `settingsUrl` 链接，然后**等**：用户去设置页配好了，或者明确说“继续”，才可以接着做。
  - 同一条只会出现一次，之后不会再提；用户配过之后也不会再出现。
- 用户配完回来说一声，就重新调用相应工具继续，不要从头问一遍。

## 安装这件事不归你管

音源、音效包、声库、Python 运行时，没有一个是“点一下就好”的：有的要从 GitHub 下、有的在网盘、有的要用户挑型号。**所以不要替用户安装，也不要问“是否同意安装”**——那会把一个需要用户判断的选择题伪装成一个是非题。

只给设置页链接，让用户在页面里看到全部选项、自己决定。用户不想自己弄，会回来找你。

## 规矩

- `workspaceRoot` 一律传当前任务工作区的绝对路径。
- 重跑耳朵分析前先查历史：在新会话或隔了一段时间继续同一来源时，先单独调 `anyaudio_ears` 的 `tasks:["history"]`，配 `projectId`（已保存工程 id）或 `input`（音频路径）查询，不要与其它任务混写，也不必为它调用 `anyaudio_settings`。查历史不需要耳朵模型环境；`refresh:true` 只用于跑分析任务时强制重算，查历史不用传。读 `entries` 的 `taskStatus`（`status`、`usable`、`reason`、`products`）按任务和声部判断有效性：同一工作区内跨会话可复用，不同工程共享同一来源音频（`links`／`sha256`）时也能关联查到，但工程编排类结论不可跨工程照搬。过期的 `stale`、`missing`、`failed` 不复用；`legacy:true` 的旧扁平目录只读兼容、不自动迁移（`legacy-unverified` 分轨传 `outDir` 核验后再用，`legacySmall` 听写注明是旧小模型）。
- 复用与绑定边界：返回或历史里的 `earsJob`（`.anyaudio/ears/` 下的相对目录路径）直接传给 `anyaudio_sing` 的 `earsJob`；它是返回字段而非 `anyaudio_ears` 入参名，要传回 `anyaudio_ears` 查询或追问时优先传返回的 `outDir`（含 `.anyaudio/ears/` 前缀）给 `outDir`，或作为 `input` 传给 `tasks:["history"]`，不要只传裸文件夹名给 `input`。`project` 是当音频/谱面读取的工程参数，`projectId` 只是把这次 `input` 或素材的检查显式关联到现有工程，不替代音频输入，也不会因此渲染工程混音；跨工作区目录与 `earsJob` 不通用。无 `separation.json` 来源清单的旧目录按原曲 `input` 可能查不到，可改传旧任务目录路径作为 `input` 查询。不提供全局历史开关或自动迁移。
- 体检只由 Agent 调工具：体检是 Agent 调用 `tasks:["checkup"]` 完成的电平检查，剪辑台没有专用体检按钮或体检面板，不要让用户去界面里点「体检」。`checkup` 只量电平，不替代音乐分析、演奏核查和声部协调。
- 耳朵是可选能力：没装不影响配音、编曲、音效、歌声。缺什么就按设置页链接让用户装，不要因此判定整个任务做不了。
- 不要凭猜测写 clipId，先读。
- 用户说“我改过了”时重新用 `anyaudio_project` 的 `mode:"read"` 读一遍再回答，不要用旧数据。
- 生成类的工作（渲染整轨、导出）如果超过几分钟，先告诉用户大概要等多久。
