/**
 * 卷帘窗挂点（小声唱歌谱编辑）——只留接口，不实现界面。
 *
 * 卷帘窗由另一条会话开发。这里给它一个明确的接入位置：剪辑台在演唱轨的轨头
 * 画「改谱」按钮，但**只有注册了实现才会画**。没注册时什么都不出现——不画灰按钮、
 * 不画占位、点了不弹「即将推出」。产品上宁可暂时没有入口，也不要一个假按钮。
 *
 * ── 怎么接（给开发卷帘窗的会话）────────────────────────────────
 * 1. 在 `src/client/index.js`（或你自己的模块被它 import 到的地方）执行一次：
 *
 *      import { registerPianoRoll } from './clipbay/roll-hook.js'
 *      registerPianoRoll({
 *        // 能不能编辑这条轨。不实现就用默认规则（轨上有 sing 素材即可）。
 *        canEdit(track, materialById) { … return boolean },
 *        // 要不要由剪辑台把你画进剪辑台容器里（推荐）。给了就渲染在剪辑台内部，
 *        // 收起时有 onClose；不给就自己用 portal 画。
 *        Render({ context, onClose }) { … },
 *        // 打开卷帘窗。剪辑台把上下文原样交给你：
 *        open({ root, projectId, project, track, materials, selection, onEdit, transport }),
 *        // 关掉卷帘窗（剪辑台收起自己时调用，可选）
 *        close?,
 *      })
 *
 * 2. `open` 收到的东西：
 *    · `track`      要改谱的那条轨（已经确认有 sing 素材）
 *    · `materials`  工程的素材表；sing 素材里带音高/起始/时长/歌词
 *    · `onEdit`     与剪辑台共用的编辑入口，`{ kind, … }` 走同一套撤销与自动保存
 *    · `transport`  播放器（seek / play / pause / positionSec）
 *    · `root`、`projectId`  读写工程文件用
 *
 * 3. 不需要额外注册轨道类型、不需要改工程 schema、不需要在工具栏加按钮。
 *    剪辑台只认这一个挂点。
 *
 * ── 约定 ─────────────────────────────────────────────────────
 * · 注册发生在插件加载时（模块顶层），出现在界面之前，所以按钮不需要刷新。
 * · 注册可以被撤销：`registerPianoRoll` 返回一个注销函数，返回它就能回到「没有
 *   卷帘窗」的状态（测试与热重载用）。
 * · 这里不 import react、不碰 DOM：`test/clipbay-roll-hook.mjs` 直接用 node 跑。
 */

/** 当前实现，没有就是 null。 */
let current = null
const listeners = new Set()

/**
 * 注册卷帘窗实现。
 *
 * 传 `null` 等于注销。缺 `open` 的实现会被拒绝（返回 null），免得界面上出现一个
 * 点了没有反应的「改谱」。
 */
export function registerPianoRoll(impl) {
  if (impl && typeof impl.open !== 'function') {
    throw new Error('piano roll: the implementation must expose open(context)')
  }
  current = impl || null
  for (const listener of listeners) listener()
  return () => {
    if (current === impl) {
      current = null
      for (const listener of listeners) listener()
    }
  }
}

/** 当前实现，供渲染时读取。 */
export function currentPianoRoll() {
  return current
}

/** 订阅注册变化，返回退订函数。React 那侧用它把按钮画出来。 */
export function subscribePianoRoll(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/**
 * 这条轨有没有可编辑的演唱谱。
 *
 * 判据是素材：轨上有 `sing` 素材就算。不能用 `track.category` —— 已有工程把演唱轨
 * 归在 `tts` 下（方案 §4 核查），照分类判断会让它永远没有入口。
 */
export function canEditScore(track, materialById) {
  for (const item of track?.items ?? []) {
    const material = materialById?.get?.(item.material)
    if (material?.kind === 'sing' && !material.source?.svc) return true
  }
  return false
}

/**
 * 一条轨里属于演唱谱的素材，按入点排好。
 *
 * 卷帘窗要用它决定「优先选中片段，其次播放线下的片段」（方案 §4 第 1 条）。
 */
export function scoreTargets(track, materialById) {
  return (track?.items ?? [])
    .filter((item) => materialById?.get?.(item.material)?.kind === 'sing' && !materialById.get(item.material).source?.svc)
    .map((item) => ({
      itemId: item.id,
      materialId: item.material,
      startSec: Number(item.startSec) || 0,
      inSec: Number(item.inSec) || 0,
      outSec: Number(item.outSec) || 0,
    }))
    .sort((a, b) => a.startSec - b.startSec)
}
