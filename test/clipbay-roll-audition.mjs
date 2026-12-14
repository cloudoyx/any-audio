#!/usr/bin/env node
/**
 * 卷帘窗三种试听交给播放器的工程（方案 §4）。
 *
 * 纯函数检查：当前演唱/钢琴/修改后演唱三种来源永不叠同一主唱；含伴奏开时
 * 其余轨道照工程混音（静音、独奏、增益都保留），关时真独听——只听见这一种
 * 声音，且主唱轨自己的独奏不会把独听压成静音。
 * Run: node test/clipbay-roll-audition.mjs
 */
import assert from 'node:assert/strict'
import { auditionProject } from '../src/client/clipbay/roll/audition.js'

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

const project = {
  schemaVersion: 1,
  id: 'prj_probe',
  tracks: [
    {
      id: 'trk_sing', name: '主唱', muted: true, solo: true,
      items: [{ id: 'itm_sing', material: 'mat_sing', startSec: 10, inSec: 0, outSec: 9, gainDb: 0, pan: 0, fx: [] }],
    },
    {
      id: 'trk_band', name: '伴奏', muted: false, solo: false,
      items: [{ id: 'itm_band', material: 'mat_band', startSec: 0, inSec: 0, outSec: 12, gainDb: -6, pan: 0.2, fx: [] }],
    },
    {
      id: 'trk_solo', name: '独奏轨', muted: false, solo: true,
      items: [{ id: 'itm_solo', material: 'mat_solo', startSec: 0, inSec: 0, outSec: 12, gainDb: 0, pan: 0, fx: [] }],
    },
  ],
}
const snapshot = JSON.stringify(project)

test('当前演唱 + 含伴奏就是整个工程，不做二次混音', () => {
  const result = auditionProject(project, 'trk_sing', { mode: 0, accompaniment: true })
  assert.equal(result, project, 'the project is handed over as-is')
})

test('当前演唱 + 关伴奏只留主唱这一轨，并清掉它自己的独奏', () => {
  const result = auditionProject(project, 'trk_sing', { mode: 0, accompaniment: false })
  assert.equal(result.tracks.length, 1)
  assert.equal(result.tracks[0].id, 'trk_sing')
  assert.equal(result.tracks[0].solo, false, 'a solo flag on the kept track would silence it')
  assert.equal(result.tracks[0].muted, true, 'the mix mute is respected')
  assert.equal(result.tracks[0].items[0].gainDb, 0, 'the clip gain is untouched')
})

test('钢琴 / 修改后演唱 + 关伴奏不出工程声，只留卷帘窗自己的声音', () => {
  for (const mode of [1, 2]) {
    const result = auditionProject(project, 'trk_sing', { mode, accompaniment: false, previewReady: true })
    assert.deepEqual(result.tracks, [], `mode ${mode} must not leave any clip sounding`)
  }
})

test('钢琴 / 修改后演唱 + 含伴奏时主唱轨退出，其余轨照工程走', () => {
  for (const mode of [1, 2]) {
    const result = auditionProject(project, 'trk_sing', { mode, accompaniment: true, previewReady: true })
    const ids = result.tracks.map((track) => track.id)
    assert.deepEqual(ids, ['trk_band', 'trk_solo'], 'the take is replaced, the rest of the mix stays')
    assert.equal(result.tracks[0].items[0].gainDb, -6, 'clip gain is preserved')
    assert.equal(result.tracks[0].items[0].pan, 0.2, 'clip pan is preserved')
    assert.equal(result.tracks[1].solo, true, 'another track’s solo still rules the accompaniment')
  }
})

test('修改后演唱还没生成好时不拿原音冒充：主唱轨退出，伴奏照选择', () => {
  const waiting = auditionProject(project, 'trk_sing', { mode: 2, accompaniment: true, previewReady: false })
  const ids = waiting.tracks.map((track) => track.id)
  assert.deepEqual(ids, ['trk_band', 'trk_solo'], 'the saved take must not sound while the new one renders')
  const solo = auditionProject(project, 'trk_sing', { mode: 2, accompaniment: false, previewReady: false })
  assert.deepEqual(solo.tracks, [], 'without accompaniment there is nothing to play while waiting')
})

test('没有主唱轨也不会崩，关伴奏就是没有可播的工程声', () => {
  const missing = auditionProject(project, 'trk_missing', { mode: 0, accompaniment: false })
  assert.deepEqual(missing.tracks, [])
  assert.deepEqual(auditionProject(null, 'trk_sing', { mode: 0 }), { tracks: [] })
})

test('工程本身从不被改写', () => {
  auditionProject(project, 'trk_sing', { mode: 0, accompaniment: false })
  auditionProject(project, 'trk_sing', { mode: 1, accompaniment: true })
  auditionProject(project, 'trk_sing', { mode: 2, accompaniment: false, previewReady: true })
  assert.equal(JSON.stringify(project), snapshot)
})

console.log(`\n${passed}/${passed + failed} passed`)
if (failed) process.exitCode = 1
