---
name: anyaudio
description: AnyAudio 音频工作台。需要生成或编辑音频（配音、音乐、音效）、或者要打开多轨剪辑台让人自己调的时候用它：先读工程，再改，最后给用户一个本地编辑地址。
---

# AnyAudio

所有音频制作都走剪辑台工程，不要直接生成一个文件交给用户——那样人没法改。

## 工具一览

- 工程：`anyaudio_projects` / `anyaudio_read` / `anyaudio_create` / `anyaudio_add_audio` / `anyaudio_edit_clip`
- 制作：`anyaudio_music`（编曲）/ `anyaudio_sfx`（音效）/ `anyaudio_sing`（歌声）/ `anyaudio_generate_voice`（配音）
- 素材：`anyaudio_sources`（已安装的音源 / VST3 / 音效包）
- 入口：`anyaudio_open_editor`（剪辑台）、`anyaudio_settings`（配置页）

编曲与剪辑台的写法看同目录下的 `anyaudio-scoring` 和 `anyaudio-clipbay` 两份方法论，不要凭感觉写乐谱。

## 开工顺序

0. 用户要配置、或者要开新工程之前，先调 `anyaudio_settings`：它会说清现在缺什么、不能做什么，并给出设置页链接。缺的东西要**说清楚 + 给链接**，不要自己找替代、也不要擅自下载安装。
1. `anyaudio_open_editor`：确认服务在跑，拿到地址。用户要链接之前必须先调它。
2. 用户说“新做一个”时用 `anyaudio_create`；说“改之前的”时用 `anyaudio_projects` 找到工程。
3. 改之前先 `anyaudio_read`，看清轨道、片段 id、起点与增益。
4. 放素材用 `anyaudio_add_audio`；挪位置、调音量用 `anyaudio_edit_clip`（只传要改的字段）。
5. 改完把地址给用户：`<地址>editor` 可以在右侧浏览器打开，人在里面拖、改、保存。

## 缺东西怎么说

- **硬缺失**（不配就干不了）：工具会直接失败，返回 `code` 和 `settingsUrl`。按它说的告诉用户缺什么，把 `settingsUrl` 写成链接，等用户配完再继续——不要自己编原因，也不要假装成功。
- **软缺失**（能凑合用，但值得告知）：工具结果里会带 `notice` 和 `settingsUrl`。**只说一次**，用一句话说完就继续干活；同一样东西后来再出现通知就不要重复提。
- 用户配完回来说一声，就重新调用相应工具继续，不要从头问一遍。

## 规矩

- `workspaceRoot` 一律传当前任务的工作空间绝对路径。
- 不要凭猜测写 itemId，先读。
- 用户说“我改过了”时重新 `anyaudio_read` 再回答，不要用旧数据。
- 生成类的工作（渲染整轨、导出）如果超过几分钟，先告诉用户大概要等多久。
