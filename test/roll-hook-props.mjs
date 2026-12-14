#!/usr/bin/env node
/**
 * 卷帘窗与剪辑台挂点的适配（方案 §4 第 1 条）。
 *
 * 选中优先级、上下文转 props、应用修改的 clip-material 动作，以及纯函数
 * 换素材只影响一个片段。全部不启动浏览器。
 * Run: node test/roll-hook-props.mjs
 */
import assert from 'node:assert/strict'
import { clipMaterialEdit, resolveRollItem, rollPropsFromOpen } from '../src/client/clipbay/roll/hook-props.js'
import { setClipMaterial } from '../src/client/clipbay/roll/material-edit.js'

let passed = 0
let failed = 0
function test(name, run) {
  try {
    run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.stack || error}`)
  }
}

function item(id, startSec, inSec, outSec, material = 'mat_sing') {
  return {
    id, material, startSec, inSec, outSec, gainDb: 0, pan: 0,
    fadeInSec: 0, fadeOutSec: 0, muted: false, label: id, fx: [],
  }
}

const track = {
  id: 'trk_sing', name: '主唱', category: 'tts', muted: false, solo: false,
  items: [item('itm_a', 0, 0, 5), item('itm_b', 10, 0, 5)],
}
const project = {
  schemaVersion: 1, id: 'prj_probe', name: 'p', sampleRate: 48000, durationSec: 20,
  normalizeGainDb: 0, masterFaderDb: 0, createdAt: '2026-12-14T05:00:00Z',
  modifiedAt: '2026-12-14T05:00:00Z', history: [], video: null, tracks: [track],
}
const materials = [
  { id: 'mat_sing', kind: 'sing', durationSec: 5 },
  { id: 'mat_other', kind: 'music', durationSec: 5 },
]

test('the selected clip wins over the playhead', () => {
  const item = resolveRollItem({
    track, materials, selection: { trackId: track.id, itemId: 'itm_b' }, transport: { positionSec: 1 },
  })
  assert.equal(item.id, 'itm_b')
})

test('the clip under the playhead wins over the first one', () => {
  const item = resolveRollItem({
    track, materials, selection: null, transport: { positionSec: 11.2 },
  })
  assert.equal(item.id, 'itm_b')
  const first = resolveRollItem({ track, materials, selection: null, transport: { positionSec: 1 } })
  assert.equal(first.id, 'itm_a')
})

test('a selection on another track is ignored', () => {
  const item = resolveRollItem({
    track, materials, selection: { trackId: 'trk_other', itemId: 'itm_a' }, transport: { positionSec: 12 },
  })
  assert.equal(item.id, 'itm_b')
})

test('explicit targets from the hook are honoured', () => {
  const item = resolveRollItem({
    track,
    materials,
    targets: [{ itemId: 'itm_b', materialId: 'mat_sing', startSec: 10, inSec: 0, outSec: 5 }],
    selection: { trackId: track.id, itemId: 'itm_a' },
    transport: { positionSec: 0 },
  })
  assert.equal(item.id, 'itm_b', 'only the sing target the hook listed is eligible')
})

test('opening from the hook turns the context into roll props', () => {
  const edits = []
  const mentioned = []
  const context = {
    root: 'C:\\Workspace',
    projectId: 'prj_probe',
    project,
    materials,
    track,
    selection: { trackId: track.id, itemId: 'itm_b' },
    transport: { positionSec: 0 },
    onEdit: (request) => edits.push(request),
    onMentionPayload: (payload) => mentioned.push(payload),
    targets: [
      { itemId: 'itm_a', materialId: 'mat_sing', startSec: 0, inSec: 0, outSec: 5 },
      { itemId: 'itm_b', materialId: 'mat_sing', startSec: 10, inSec: 0, outSec: 5 },
    ],
  }
  const props = rollPropsFromOpen(context, { onClose: () => {} })
  assert.equal(props.trackId, 'trk_sing')
  assert.equal(props.trackName, '主唱')
  assert.equal(props.item.id, 'itm_b')
  assert.equal(typeof props.onMentionPayload, 'function', 'add-to-chat is forwarded to the overlay')
  assert.equal(props.embedded, undefined, 'the host decides embedded')
  props.applyMaterial('mat_new', { label: '新唱' })
  assert.deepEqual(edits, [{
    kind: 'clip-material', trackId: 'trk_sing', itemId: 'itm_b', materialId: 'mat_new', label: '新唱',
  }])
})

test('swapping a clip material changes exactly one clip and keeps everything else', () => {
  const before = structuredClone(project)
  const result = setClipMaterial(project, {
    trackId: 'trk_sing', itemId: 'itm_b', materialId: 'mat_new', label: '改后的句子',
  })
  assert.equal(result.project.tracks[0].items[1].material, 'mat_new')
  assert.equal(result.project.tracks[0].items[1].label, '改后的句子')
  assert.equal(result.project.tracks[0].items[0].material, 'mat_sing', 'the other clip is untouched')
  assert.equal(result.project.tracks[0].items[1].startSec, 10, 'position is untouched')
  assert.equal(result.project.tracks[0].items[1].outSec, 5, 'trim is untouched')
  assert.deepEqual(project, before, 'the input project is not mutated')
  assert.ok(result.note.includes('只替换'))
  assert.throws(() => setClipMaterial(project, { trackId: 'trk_sing', itemId: 'nope', materialId: 'x' }), /找不到片段/)
})

test('the edit action is the shape applyEdit already understands', () => {
  assert.deepEqual(clipMaterialEdit({ trackId: 't', itemId: 'i', materialId: 'm', label: 'l' }), {
    kind: 'clip-material', trackId: 't', itemId: 'i', materialId: 'm', label: 'l',
  })
})

console.log(`\n${passed}/${passed + failed} passed`)
if (failed) process.exitCode = 1
