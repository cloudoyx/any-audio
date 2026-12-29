import test from 'node:test'
import assert from 'node:assert/strict'
import { editSvcRegions, spliceSvcChannel } from '../src/project/svc-regions.js'

const edit = (list, start, end, patch) => editSvcRegions(list, 100, { start, end }, patch)
const region = (start, end, settings) => ({ start, end, settings })

test('只覆盖指定项目，跨过空白和多个已有选区，不修改历史记录', () => {
  const old = [region(10, 30, { pitch: 0 }), region(40, 60, { pitch: 2 })]
  const updated = edit(old, 20, 50, { voice: 'soft' })
  assert.deepEqual(updated, [
    region(10, 20, { pitch: 0 }), region(20, 30, { pitch: 0, voice: 'soft' }),
    region(30, 40, { voice: 'soft' }), region(40, 50, { pitch: 2, voice: 'soft' }),
    region(50, 60, { pitch: 2 }),
  ])
  assert.deepEqual(edit(updated, 20, 50, { voice: null }), old)
  assert.deepEqual(edit(updated, 20, 50, null), [region(10, 20, { pitch: 0 }), region(50, 60, { pitch: 2 })])
  assert.deepEqual(edit(updated, 0, 100, null), [])
})

test('重复调整不碎片化，拒绝越界、空选区或重叠记录', () => {
  const old = edit([], 0, 100, { pitch: 0 })
  assert.deepEqual(edit(old, 24, 25, { pitch: 0 }), old)
  for (const pair of [[-1, 1], [0, 101], [3, 3], [2.5, 7], [NaN, 1]]) {
    assert.throws(() => edit([], ...pair, null), RangeError)
  }
  assert.throws(() => edit([...old, ...old], 0, 1, null), RangeError)
})

test('局部拼接保留选区外每个采样，原音不变，短选区仍生效', () => {
  const a = Float32Array.from({length: 11}, (_, i) => i / 16)
  const b = new Float32Array(11).fill(-0.5)
  const before = a.slice()
  const apply = (start, end) => spliceSvcChannel(a, b, { start, end }, 20)
  const out = apply(2, 9)
  assert.deepEqual(out.slice(0, 3), a.slice(0, 3))
  assert.deepEqual(out.slice(8), a.slice(8))
  assert.equal(out[5], b[5])
  assert.equal(apply(4, 5)[4], b[4])
  assert.deepEqual(apply(0, 11), b)
  assert.deepEqual(a, before)
  b[4] = NaN
  assert.throws(() => apply(4, 5))
  assert.throws(() => spliceSvcChannel(a, b.slice(1), { start: 1, end: 3 }, 1))
})
