/**
 * 把剪辑台挂点给的上下文转成卷帘窗 props（方案 §4 第 1 条）。
 *
 * `roll-hook.js` 只负责「有没有实现、按钮画不画」，真正的打开动作由这里完成：
 * 选片段优先选中片段，其次播放线下的片段，再其次第一个；应用修改通过
 * `onEdit({kind:'clip-material'})` 走剪辑台同一套撤销与自动保存。
 *
 * 负责人只需在 panel 里加一个 case（README 有原文），不必改 timeline。
 */
import { scoreTargets } from '../roll-hook.js'
import { setClipMaterial } from './material-edit.js'

function materialMap(materials) {
  const map = new Map()
  for (const material of materials ?? []) {
    if (material?.id) map.set(material.id, material)
  }
  return map
}

/** 应用修改时交给剪辑台的动作；kind 与 panel 的 applyClipEdit 对齐。 */
export function clipMaterialEdit({ trackId, itemId, materialId, label }) {
  return { kind: 'clip-material', trackId, itemId, materialId, label }
}

/**
 * 选中一个片段：优先当前选中，其次播放线所在，最后第一个演唱片段。
 * 返回 track 里的真实 item 对象（带 label / 入出点）。
 */
export function resolveRollItem({ track, targets, selection, transport, materials } = {}) {
  const items = track?.items ?? []
  const byId = new Map(items.map((item) => [item.id, item]))
  const candidates = (Array.isArray(targets) && targets.length
    ? targets
    : scoreTargets(track, materialMap(materials)))
    .filter((target) => byId.has(target.itemId))
  if (candidates.length === 0) return null

  const selectedId = selection?.itemId
  const sameTrack = !selection?.trackId || selection.trackId === track.id
  if (sameTrack && selectedId && candidates.some((target) => target.itemId === selectedId)) {
    return byId.get(selectedId)
  }

  const playhead = Number(transport?.positionSec) || 0
  const under = candidates.find((target) => {
    const item = byId.get(target.itemId)
    const from = Number(item.startSec) || 0
    const length = Math.max(0, Number(item.outSec) - Number(item.inSec))
    return playhead >= from && playhead < from + length
  })
  return byId.get((under ?? candidates[0]).itemId)
}

/**
 * `registerPianoRoll({ open })` 里调用：
 *
 *   open(context) {
 *     const props = rollPropsFromOpen(context, { onClose: () => setRolling(null) })
 *     setRolling(props)           // 用 h(SingRoll, props) 渲染
 *   }
 *
 * 没有可编辑片段时返回 null。
 */
export function rollPropsFromOpen(context, { onClose } = {}) {
  if (!context?.track) return null
  const item = resolveRollItem(context)
  if (!item) return null
  const trackId = context.track.id
  return {
    root: context.root,
    projectId: context.projectId,
    project: context.project,
    musicSettings: context.musicSettings, grid: context.grid, setGrid: context.setGrid,
    materials: context.materials ?? [],
    trackId,
    trackName: context.track.name,
    item,
    // A host that already receives useProject's update can pass it; otherwise
    // apply goes through the one edit kind the panel needs to add.
    ...(typeof context.update === 'function' ? { update: context.update } : {}),
    applyMaterial: (materialId, { label } = {}) => context.onEdit?.(
      clipMaterialEdit({ trackId, itemId: item.id, materialId, label }),
    ),
    onMentionPayload: context.onMentionPayload,
    refreshMaterials: context.refreshMaterials,
    onClose,
    composerCollapse: context.composerCollapse ?? null,
  }
}

export { setClipMaterial }
