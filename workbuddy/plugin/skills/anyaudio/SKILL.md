---
name: anyaudio
description: AnyAudio 音频工作台。需要生成或编辑音频（配音、音乐、音效）、或者要打开多轨剪辑台让人自己调的时候用它：先读工程，再改，最后给用户一个本地编辑地址。
---

# AnyAudio

所有音频制作都走剪辑台工程，不要直接生成一个文件交给用户——那样人没法改。

## 开工顺序

1. `anyaudio_open_editor`：确认服务在跑，拿到地址。用户要链接之前必须先调它。
2. 用户说“新做一个”时用 `anyaudio_create`；说“改之前的”时用 `anyaudio_projects` 找到工程。
3. 改之前先 `anyaudio_read`，看清轨道、片段 id、起点与增益。
4. 放素材用 `anyaudio_add_audio`；挪位置、调音量用 `anyaudio_edit_clip`（只传要改的字段）。
5. 改完把地址给用户：`<地址>editor` 可以在右侧浏览器打开，人在里面拖、改、保存。

## 规矩

- `workspaceRoot` 一律传当前任务的工作空间绝对路径。
- 不要凭猜测写 itemId，先读。
- 用户说“我改过了”时重新 `anyaudio_read` 再回答，不要用旧数据。
- 生成类的工作（渲染整轨、导出）如果超过几分钟，先告诉用户大概要等多久。
