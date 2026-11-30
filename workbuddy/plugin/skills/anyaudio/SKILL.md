---
name: anyaudio
description: AnyAudio 音频工作台。需要生成或编辑音频（配音、音乐、音效）、或者要打开多轨剪辑台让人自己调的时候用它：先看环境缺什么，再读工程、改、最后给用户一个本地地址。
---

# AnyAudio

所有音频制作都走剪辑台工程，不要直接生成一个文件交给用户——那样人没法改。

## 工具一览

- 工程：`anyaudio_projects` / `anyaudio_read` / `anyaudio_create` / `anyaudio_add_audio` / `anyaudio_edit_clip`
- 制作：`anyaudio_music`（编曲）/ `anyaudio_sfx`（音效）/ `anyaudio_sing`（歌声）/ `anyaudio_generate_voice`（配音）
- 素材：`anyaudio_sources`（已安装的音源 / VST3 / 音效包）
- 入口：`anyaudio_open_editor`（剪辑台）、`anyaudio_settings`（配置页）

编曲与剪辑台的写法看同目录下的 `anyaudio-scoring` 和 `anyaudio-clipbay` 两份方法论，不要凭感觉写乐谱。

## 第一步永远是看环境

收到任何音频请求——哪怕只是一句“我想写一首 30 秒的战斗曲”——**第一件事是调 `anyaudio_settings`**，确认这条链路要用的资源在不在。

不要在环境未知时先写谱、先定风格、先规划结构。那样一旦缺资源，前面的活全白做，用户还得看一遍无用功。

- **缺**：停在创作之前。一两句话说清缺什么，把 `settingsUrl` 作为**可点击链接**发给用户，请他自己去设置页安装或配置，配完回来继续。
- **不缺**：再进入下面的步骤。

## 开工顺序

1. `anyaudio_settings`：看缺什么（见上）。
2. `anyaudio_open_editor`：确认服务在跑，拿到地址。用户要链接之前必须先调它。
3. 用户说“新做一个”时用 `anyaudio_create`；说“改之前的”时用 `anyaudio_projects` 找到工程。
4. 改之前先 `anyaudio_read`，看清轨道、片段 id、起点与增益。
5. 放素材用 `anyaudio_add_audio`；挪位置、调音量用 `anyaudio_edit_clip`（只传要改的字段）。
6. 改完把地址给用户：`<地址>editor` 可以在右侧浏览器打开，人在里面拖、改、保存。

## 缺东西怎么说

- **硬缺失**（不配就干不了）：工具直接失败，返回 `code`、`message`、`next`、`settingsUrl`。照 `next` 做：说清缺什么，把 `settingsUrl` 写成链接，等用户配完再继续。不要自己编原因，也不要假装成功。
- **软提醒 = 必须停。** 制作类工具第一次遇到"能用但没配过"的东西时，会**直接失败**并返回 `code: settings_confirmation_needed`、`items`、`next`、`settingsUrl`。
  - 这时候**不要重试、不要换个工具绕过去、不要开始写谱或生成**。
  - 把 `items` 里每一条用一句话告诉用户，附上 `settingsUrl` 链接，然后**停下来等**：用户去设置页配好了，或者明确说“继续”，才可以再次调用同一个工具。
  - 第二次调用就不会再拦——所以“停”只发生一次，之后按用户的选择继续。
- 用户配完回来说一声，就重新调用相应工具继续，不要从头问一遍。

## 安装这件事不归你管

音源、音效包、声库、Python 运行时，没有一个是“点一下就好”的：有的要从 GitHub 下、有的在网盘、有的要用户挑型号。**所以不要替用户安装，也不要问“是否同意安装”**——那会把一个需要用户判断的选择题伪装成一个是非题。

只给设置页链接，让用户在页面里看到全部选项、自己决定。用户不想自己弄，会回来找你。

## 规矩

- `workspaceRoot` 一律传当前任务的工作空间绝对路径。
- 不要凭猜测写 itemId，先读。
- 用户说“我改过了”时重新 `anyaudio_read` 再回答，不要用旧数据。
- 生成类的工作（渲染整轨、导出）如果超过几分钟，先告诉用户大概要等多久。
