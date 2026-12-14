/**
 * 三种试听模式交给播放器的工程：只换「谁发主唱的声音」，不碰工程文件。
 *
 * 规则（方案 §4）：
 *  - 当前演唱：主唱由剪辑台里这条轨的已应用声音发声；含伴奏时照工程混音，
 *    关伴奏时只留这条轨——必须真的独听，否则关掉伴奏主唱也一起消失了。
 *  - 钢琴 / 修改后演唱：主唱由卷帘窗自己发声（内置钢琴或重唱结果），
 *    这条轨必须退出播放，否则原唱会叠在新声音下面。
 *  - 含伴奏开：其余轨道照工程的静音、独奏、音量、声像和效果走，不做二次混音。
 *  - 含伴奏关：其余轨道全部退出，只听见这一种试听声音。
 *
 * 主唱轨退出时也退出它的独奏判定：它已被替代，不该再把伴奏组压成静音。
 * 返回的是新对象，入参工程不变；调用方只把它交给播放器。
 */

export function auditionProject(project, trackId, { mode = 0, accompaniment = true, previewReady = false } = {}) {
  if (!project) return { tracks: [] }
  const tracks = Array.isArray(project.tracks) ? project.tracks : []
  const own = tracks.find((track) => track?.id === trackId) ?? null
  const others = tracks.filter((track) => track?.id !== trackId)

  // 当前演唱：仍是剪辑台里的这条轨在响。
  if (mode === 0) {
    if (accompaniment) return project
    if (!own) return { ...project, tracks: [] }
    // 清掉本轨自己的独奏：只留这一轨时，别人的独奏不该把它压成 0。
    return { ...project, tracks: [{ ...own, solo: false }] }
  }

  // 「修改后演唱」还没就绪：主唱轨也不能留下。原音不是新结果，这里绝不
  // 回退到它；调用方应当等重唱完成后再播放（roll.js 的待播放状态）。
  if (mode === 2 && !previewReady) {
    if (!accompaniment) return { ...project, tracks: [] }
    return { ...project, tracks: others }
  }

  // 钢琴 / 修改后演唱：卷帘窗自己发声，主唱轨从伴奏里拿掉。
  if (!accompaniment) return { ...project, tracks: [] }
  return { ...project, tracks: others }
}
