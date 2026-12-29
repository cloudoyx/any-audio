/**
 * 卷帘窗的挂载入口（由负责人整合到剪辑台面板）。
 *
 * 面板不需要改 timeline.js：轨头按钮用 `SingRollEntryButton`，点开后把
 * `SingRoll` 放到面板的绝对定位容器里即可。两者都只依赖传进来的 props，
 * 不读全局状态。
 *
 * 典型接线：
 *
 *   const target = rollTargetFor(project, selection)      // {track, item}
 *   const [rolling, setRolling] = useState(null)
 *   // 轨头：material.kind === 'sing' 时显示
 *   h(SingRollEntryButton, { material, onOpen: () => setRolling(target) })
 *   // 面板内：
 *   rolling && h(SingRoll, {
 *     root, projectId, project, materials,
 *     trackId: rolling.track.id, trackName: rolling.track.name, item: rolling.item,
 *     update, refreshMaterials, onClose: () => setRolling(null),
 *     embedded: true,
 *   })
 *
 * `update` 是 useProject 的 update(mutator, note)，应用修改后只替换所选片段
 * 的素材，走同一条撤销记录；`refreshMaterials` 用来重新读取素材索引。
 */
import { h } from '../../ui.js'
import * as rollApi from './api.js'
import { tr } from '../copy.js'

export { SingRoll } from './roll.js'
export {
  createEditor, restoreDraft, isDirty, changedDiff, changedSpan, toSingNotes,
  scoreForDraft, draftKey, scoreToProject, projectToScore, pitchRange, rollMentionPayload,
} from './model.js'

/** 这段素材是不是演唱：入口按素材判断，不看轨道分类（旧《小星星》被归为 tts）。 */
export function canEditSingMaterial(material) {
  return material?.kind === 'sing' && !material.source?.svc
}

/** 从面板的选择得到卷帘窗目标；片段不存在时返回 null。 */
export function rollTargetFor(project, selection) {
  if (!project || !selection?.trackId || !selection?.itemId) return null
  const track = (project.tracks ?? []).find((entry) => entry.id === selection.trackId)
  const item = track?.items?.find((entry) => entry.id === selection.itemId)
  if (!track || !item) return null
  return { track, item }
}

/**
 * 轨头上的「改谱」按钮。普通 TTS 和没有演唱谱的素材不显示；旧演唱素材
 * （只有歌词记录）仍显示，点开后给出导入或耳朵恢复入口。
 */
export function SingRollEntryButton({ material, onOpen, label = tr('改谱', 'Notes'), style }) {
  if (!canEditSingMaterial(material)) return null
  return h('button', {
    type: 'button',
    onClick: (event) => {
      event.stopPropagation()
      onOpen?.()
    },
    title: tr('打开轨内卷帘窗，改这段演唱的谱', 'Open the note editor for this take'),
    style: {
      border: '1px solid rgba(128,128,128,0.35)',
      background: 'transparent',
      color: 'inherit',
      borderRadius: 6,
      padding: '1px 6px',
      fontSize: 10,
      lineHeight: 1.4,
      cursor: 'pointer',
      ...style,
    },
  }, label)
}

/**
 * 导出前检查：还有没应用的改谱草稿时，面板应提示「先应用或另存」。
 * 不自动应用，也不阻止导出——决定权在用户。
 */
export async function unappliedRollDrafts(root, projectId) {
  try {
    const data = await rollApi.getDrafts(root, projectId)
    return Object.values(data?.drafts ?? {})
  } catch {
    return []
  }
}
