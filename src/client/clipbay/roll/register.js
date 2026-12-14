/**
 * 卷帘窗的自动注册入口。
 *
 * 负责人在 `src/client/index.js` 里加一行即可：
 *
 *   import './clipbay/roll/register.js'
 *
 * 剪辑台 `roll-hook.js` 会因此画出「改谱」，面板的 `openScore` 会把上下文交给
 * 这里声明的 `Render`，由剪辑台容器渲染（`embedded: true`）。没有这一行时，
 * 挂点保持没有实现的状态，界面上不会出现假按钮。
 *
 * 应用修改走面板已有的 `clip-material` 动作（`material-edit.js`），与普通剪辑
 * 共用撤销和自动保存。
 */
import { h } from '../../ui.js'
import { registerPianoRoll } from '../roll-hook.js'
import { rollPropsFromOpen } from './hook-props.js'
import { SingRoll } from './roll.js'

function Render({ context, onClose }) {
  const props = rollPropsFromOpen(context, { onClose })
  if (!props) return null
  return h(SingRoll, { ...props, embedded: true })
}

export const pianoRollImplementation = { Render, open() {} }

registerPianoRoll(pianoRollImplementation)
