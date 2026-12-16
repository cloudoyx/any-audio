# 轨内卷帘窗（演唱改谱）

方案第 4 节的实现。只负责「唱歌保存原谱 + 轨内改谱」：谱跟着素材冻结，编辑产生新素材，
原演唱和原谱在任何一步都不被改写。

## 文件

| 文件 | 作用 |
|---|---|
| `model.js` | 纯编辑模型：增删改、拆分、合并、延音、邻音夹取、改动范围、工程时间映射 |
| `geometry.js` | 时间/音高到像素、可视窗口与缩放、命中测试、网格步长、波形列聚合 |
| `draw.js` | 钢琴网格、歌词、波形、标尺、播放线绘制 |
| `piano.js` | 内置钢琴（WebAudio，三谐波） |
| `api.js` | 谱读取、导入、试听、应用、草稿、波形与试听音频请求 |
| `audition.js` | 三种试听模式实际交给播放器的工程（含伴奏、真独听） |
| `preview-state.js` | 「修改后演唱」该发哪一种声音：原音 / 这一份试听 / 必须等（纯函数） |
| `roll.js` | 覆盖式界面与试听运输（三种模式、含伴奏、撤销、歌词、应用） |
| `index.js` | 面板挂载入口：`canEditSingMaterial` / `rollTargetFor` / `SingRollEntryButton` / `SingRoll` |

## 面板接线（一行注册，剪辑台已有挂点）

在 `src/client/index.js` 里加一行：

```js
import './clipbay/roll/register.js'
```

`register.js` 会向 `roll-hook.js` 注册实现：剪辑台因此画出轨头的「改谱」，
面板的 `openScore` 把上下文交给 `Render`，由剪辑台容器以 `embedded: true`
挂载卷帘窗。没有这一行时挂点保持未实现，界面上不会出现假按钮。

手动接线（需要自定义挂载方式时）：

```js
import { SingRoll } from './roll/index.js'
import { rollPropsFromOpen } from './roll/hook-props.js'
import { registerPianoRoll } from './roll-hook.js'

registerPianoRoll({
  Render({ context, onClose }) {
    const props = rollPropsFromOpen(context, { onClose })
    return props ? h(SingRoll, { ...props, embedded: true }) : null
  },
  open(context) {
    // 剪辑台负责挂载 Render；这里可以留空。
  },
})
```

`rollPropsFromOpen` 已经处理「优先选中片段，其次播放线下的片段」并把上下文转成
props。应用修改时调用 `onEdit({ kind: 'clip-material', trackId, itemId, materialId, label })`；
面板只需在自己的编辑分发里加一个 case（`roll/material-edit.js` 提供纯函数）：

```js
case 'clip-material':
  result = setClipMaterial(project, {
    trackId, itemId, materialId: request.materialId, label: request.label,
  })
  break
```

这条 case 只换**所选片段**的素材与标签，位置、入出点、增益、效果和撤销都不动；
其他片段、其他轨道和原素材保持不变。应用后请重新读取素材索引（`refreshMaterials`），
新片段的波形才会立刻出现。

若宿主愿意把 `useProject` 的 `update(mutator, note)` 一并传进 `open` 上下文，
`rollPropsFromOpen` 会自动使用它，连上面的 case 都不需要。

另外两个可选接线：

- 导出前：`await unappliedRollDrafts(root, projectId)` 返回未应用草稿；面板据此提示
  「先应用或另存」，不自动应用。
- 添加到对话：`rollMentionPayload(editor, selectedNoteId, { trackName })` 给出轨道、片段、
  工程时间范围、所选音和歌词，沿用原有提及交互。

## 与负责人的衔接点

- `panel.js` / `timeline.js` 未改：轨头按钮和覆盖层都由上面两段接线完成。`TrackHead`
  需要多一个 `onEditSheet`（或类似）回调，把选中的演唱素材交给 `setRolling`。
- 试听依赖 WebAudio；无 WebAudio 时钢琴和修改后试听会报错，但谱仍可编辑、应用照常
  （应用由宿主渲染，不经浏览器）。
- 声库未安装时，试听返回失败并在右栏显示原因；不拿旧声音冒充新结果，可重试。
- 旧工程只有歌词记录时，卷帘窗显示导入入口；耳朵恢复接口已留（`source:'ears'` 会标为
  估算），需要耳朵工具接入后打开按钮。
- 唱歌谱已经是完整音符+歌词；MIDI 导出若要把演唱轨也纳入，可读
  `sources/<materialId>.score.json`，或直接用 `src/project/score.js` 的
  `scoreToMidiNotes(score, { offsetSec })`（未量化，保留原始时值）。与
  `midi-export.js` 的接线属待衔接项。

## 宿主接口（已实现，`src/host/clipbay-routes.js`）

- `GET /clipbay/score?root&project&id=`：谱与可编辑状态；旧素材返回 `editable:false` 和
  `legacy`（歌词、设备），不造谱。
- `POST /clipbay/score/import`：导入已有谱（`source:'imported'`）或耳朵恢复的估算谱
  （`source:'ears'`，`estimated:true`）；已有谱要 `replace:true` 才覆盖。
- `POST /clipbay/score/render`：只重唱改动句并拼回原素材，返回工程内临时 WAV 地址；
  不登记素材、不写 `project.json`。
- `GET /clipbay/score/preview`：提供上面的临时 WAV。
- `POST /clipbay/score/apply`：优先复用刚试听的那一版；登记**新素材**（新 WAV + 新谱），
  原素材文件、原谱、作品工程都不动。
- `GET/POST/DELETE /clipbay/score/draft`：未应用草稿，按片段（`itemId`）分开，复制片段
  后改谱只影响副本。

## 行为约定

- 新唱素材在 `sources/<materialId>.score.json` 保存音高、起始、时长、歌词、声库、设备；
  素材时间轴保留停顿（不再把分句首尾相接），所以谱与波形同一时间原点。
- 旧素材（只有 `*.sing.json` 的歌词与设备）只读；可以先导入谱，或等耳朵接入后恢复。
- 试听只采用最后一次修改；旧请求即使晚到也不会覆盖新结果，失败时保留已应用声音。
- 停止拖动约 0.65 秒后自动重唱；只在「修改后演唱」模式下触发，避免白跑声库。
- 「修改后演唱」里还有没生成的改动时，点播放或空格不会先发原音：它记住所选位置，
  显示「最新声音生成中」，等服务端把这一版唱完、解码好，再从那个位置自动起播。
  等待期间暂停、跳转、切换模式、撤销、退出、再改一笔或生成失败都会撤销这次等待；
  宁可安静，也不拿原演唱或上一版试听顶替。
- 没有改动（或服务端确认改动等于原谱）时，「修改后演唱」就是已经应用的那一版，
  照原音播放；这不是回退旧声音。
- 长曲打开默认显示 15 秒：起唱在窗口前半段时从 0 开始，长前奏才把窗口挪到第一个音；
  「适应」缩到整曲，「缩小」/「放大」围着播放线缩放，滚轮围着鼠标缩放，Shift+滚轮
  或底部滚动条横向滚动。网格、波形、标尺共用同一个窗口，同一秒在三块画布上的位置一致。
- 单击任意时间轴空白（含波形）定位到播放线；在钢琴网格空白处拖动框选与选框相交的音符，
  拖动任一已选音符会整组移动时间和音高，不会压住或越过未选中的邻音；单击组内音符恢复单音编辑。
  工具栏「删除」或 Delete/Backspace 一次删除全部所选，整组移动和批量删除各记一步撤销。
  双击只在钢琴网格的空白处新增音符，双击音符填词，双击波形/标尺绝不新增。拖过音符或框选后 250 毫秒内的双击不新增。
- 空格播放/暂停；歌词框里直接输入空格（中文输入法组合期间不拦截），编辑框外
  的空格一律播放/暂停；Esc 退出并保存草稿。
- 三种试听共用一条走带（一个播放线、一个播放/暂停）：当前演唱用剪辑台里这条轨的
  已应用声音；钢琴和修改后演唱由卷帘窗自己发声，这条轨从伴奏里退出，不叠原唱。
  修改后演唱还没就绪时这条轨也保持退出——等待不是「先放原唱」。
  含伴奏关时必须真独听（只留这一种声音）；开时其余轨照工程的静音、独奏、音量、
  声像和效果走。打开改谱会先停住剪辑台的走带。

## 验证

```powershell
node test/roll-model.mjs
node test/roll-geometry.mjs
node test/roll-bundle.mjs
node test/clipbay-roll-audition.mjs
node test/roll-preview-state.mjs
node test/roll-resing-playback.mjs   # 真实 WebAudio：等待、自动播放、取消、失败、伴奏
node test/roll-resing-real.mjs       # 本机绮萱 + 真实宿主路由 + 真实 Chromium
node test/roll-browser.mjs   # 真实 Chromium：长曲、滚动缩放、单击定位、声频量测
```

浏览器实测由负责人整合后用 dsh-browser-debug 进行；本模块不修改 `panel.js` / `timeline.js`。
