/**
 * 「修改后演唱」当前该发出哪一种声音（纯函数，界面与测试共用）。
 *
 * 三种答案，彼此互斥：
 *  - `current`：原音就是最新声音（没有改动，或服务端确认改动等于原谱）。
 *    这时照剪辑台已经应用的素材播放，不是拿旧声音冒充新结果。
 *  - `preview`：改动已重唱完成，并且这份结果正好对应编辑器里的音符；
 *    只播这一份，原唱轨必须退出。
 *  - `wait`：改动还没生成出对应结果（排队或渲染中）。这时绝不能回退到
 *    原音，也不能复用上一版结果 —— 调用方要等，或者把它排进待播放。
 *
 * 判定只用音符内容（draftKey），不用对象身份：拖拽、撤销、重新打开都会
 * 产生新对象，但内容相同的编辑必须仍然命中同一份试听。
 */
import { draftKey, isDirty } from './model.js'

/** 这份试听是否正好对应编辑器里的音符（且已经有可播放的音频）。 */
export function previewMatches(editor, preview) {
  return Boolean(
    editor &&
    preview?.status === 'ready' &&
    preview.key === draftKey(editor) &&
    preview.buffer,
  )
}

/** 服务端是否明确回答「改动后的音符与原谱相同」。 */
export function previewUnchanged(editor, preview) {
  return Boolean(editor && preview?.status === 'current' && preview.key === draftKey(editor))
}

/** 修改后演唱现在能发什么声音；返回 `current` | `preview` | `wait` | `none`。 */
export function takeSource(editor, preview) {
  if (!editor) return 'none'
  if (!isDirty(editor)) return 'current'
  if (previewMatches(editor, preview)) return 'preview'
  if (previewUnchanged(editor, preview)) return 'current'
  return 'wait'
}

/** 这次播放请求是不是要等重唱（只有「修改后演唱」且有未生成的改动）。 */
export function needsRenderBeforePlay(editor, preview, mode) {
  return mode === 2 && takeSource(editor, preview) === 'wait'
}
