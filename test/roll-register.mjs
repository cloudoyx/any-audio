#!/usr/bin/env node
/**
 * 自动注册入口（负责人只需 import 一行）。
 *
 * 验证注册后 roll-hook 能拿到 Render，且 Render 把剪辑台上下文变成嵌入式的
 * SingRoll；没有可编辑片段时返回 null。不启动浏览器。
 * Run: node test/roll-register.mjs
 */
import assert from 'node:assert/strict'
import { pianoRollImplementation } from '../src/client/clipbay/roll/register.js'
import { currentPianoRoll } from '../src/client/clipbay/roll-hook.js'
import { SingRoll } from '../src/client/clipbay/roll/roll.js'

const roll = currentPianoRoll()
assert.equal(roll, pianoRollImplementation, 'register.js must install its implementation')
assert.equal(typeof roll.Render, 'function')
assert.equal(typeof roll.open, 'function')

const track = {
  id: 'trk_sing', name: '主唱', category: 'tts', muted: false, solo: false,
  items: [{
    id: 'itm_1', material: 'mat_sing', startSec: 10, inSec: 0, outSec: 9,
    gainDb: 0, pan: 0, fadeInSec: 0, fadeOutSec: 0, muted: false, label: '主唱', fx: [],
  }],
}
const context = {
  root: 'C:\\Workspace',
  projectId: 'prj_probe',
  project: { id: 'prj_probe', durationSec: 20, tracks: [track] },
  materials: [{ id: 'mat_sing', kind: 'sing', durationSec: 9 }],
  track,
  selection: { trackId: track.id, itemId: 'itm_1' },
  transport: { positionSec: 11 },
  onEdit: () => {},
}
const element = pianoRollImplementation.Render({ context, onClose: () => {} })
assert.ok(element, 'a valid context renders the editor')
assert.equal(element.type, SingRoll)
assert.equal(element.props.embedded, true, 'the editor fills the clip bay container')
assert.equal(element.props.item.id, 'itm_1')
assert.equal(element.props.trackName, '主唱')
assert.equal(pianoRollImplementation.Render({ context: {}, onClose: () => {} }), null)

console.log('Roll register: hook installed, Render maps the clip-bay context')
