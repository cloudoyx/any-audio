/**
 * 应用改谱后的片段换素材（方案 §4 第 5 条）。
 *
 * 剪辑台的 `onEdit` 只认一组固定的 kind；卷帘窗的「应用修改」需要把所选片段的
 * material 指向刚登记的新素材。这里给出纯函数与一个明确的 kind，负责人只需在
 * `panel.js` 的 `applyClipEdit` 里加三行（见 README），不需要改 timeline。
 *
 * 只换一个片段的 material 与显示标签；位置、入出点、增益、效果、撤销都不动。
 */
export function setClipMaterial(project, { trackId, itemId, materialId, label }) {
  if (!materialId || typeof materialId !== 'string') throw new Error('缺少新素材标识')
  const next = structuredClone(project)
  const track = (next.tracks ?? []).find((entry) => entry.id === trackId)
  if (!track) throw new Error(`找不到轨道「${trackId}」`)
  const item = (track.items ?? []).find((entry) => entry.id === itemId)
  if (!item) throw new Error(`找不到片段「${itemId}」`)
  const previousMaterialId = item.material
  item.material = materialId
  if (typeof label === 'string' && label.trim()) item.label = label.trim().slice(0, 24)
  return {
    project: next,
    previousMaterialId,
    note: `改谱后只替换片段「${item.label || item.id}」的演唱`,
  }
}
