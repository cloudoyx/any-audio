import assert from 'node:assert/strict'
import { DEFAULT_GRID, METERS, DIVISIONS, validGrid, timing, gridMarks, gridFromAnalysis, atBar, barPosition, snapTime } from '../src/project/music-grid.js'
import { serializeProject } from '../src/client/clipbay/serialize.js'
import { clickMonitor } from '../src/client/clipbay/metronome.js'

const grid = { ...DEFAULT_GRID, snap: true }
assert.equal(timing(grid).bar, 2)
assert.equal(timing({ ...grid, meter: '3/4' }).bar, 1.5)
assert.equal(timing({ ...grid, meter: '6/8' }).bar, 1.5)
assert.equal(timing({ ...grid, meter: '6/8' }).beat, 0.25)
assert.equal(snapTime(undefined, 0.123), 0.123)
assert.equal(snapTime(DEFAULT_GRID, 0.123), 0.123)
assert.equal(snapTime({ ...grid, division: '1/8T' }, 0.31), 0.333333)
assert.equal(snapTime({ ...grid, division: '1/2', meter:'3/4' }, 1.39), 1.5)
assert.equal(snapTime({ ...grid, division: 'bar', offsetSec: 0.2 }, 1.4), 2.2)
assert.deepEqual(gridMarks({ ...grid, display: 'time' }, 0, 900, 100), [])
assert.deepEqual(gridMarks(grid, 0, 4, 60).filter(x=>x.kind==='bar').map(x=>[x.sec,x.label]), [[0,'1'],[2,'2'],[4,'3']])
assert.ok(gridMarks(grid, 0, 900, 1).length < 40)
assert.ok(gridMarks(grid, 0, 4, 200).length > gridMarks(grid, 0, 4, 10).length)
assert.equal(validGrid({ ...grid, bpm: Infinity }), false)
assert.equal(validGrid({ ...grid, meter: '4/0' }), false)
assert.throws(() => atBar(undefined, {bar:1}))
assert.throws(() => atBar(grid, {bar:0}))
assert.throws(() => atBar(grid, {bar:1,beat:5}))
for (const meter of METERS) for (const division of DIVISIONS) {
  const g = { ...grid, meter, division, bpm: 113.675, offsetSec: 0.22 }
  for (const sec of [0,0.123,0.22,1.01,205.31672,899.876543]) {
    const pos = barPosition(g,sec,true)
    assert.equal(atBar(g,pos),sec)
    const hit = snapTime(g, sec)
    assert.equal(snapTime(g,hit),hit)
  }
  const t = atBar(g,{bar:82,beat:2})
  assert.deepEqual(barPosition(g,t), {bar:82,beat:2})
  assert.deepEqual(barPosition(g,t,true), {bar:82,beat:2})
  assert.deepEqual(JSON.parse(JSON.stringify(serializeProject({musicGrid:g}))).musicGrid, g)
}
assert.ok(!Object.hasOwn(serializeProject({}), 'musicGrid'))
assert.equal(gridFromAnalysis({}),null)
const suggested = gridFromAnalysis({music:{tempo:{bpm:240}, meter:{meterName:'6/8'}, bars:[{startSec:0,pickup:true},{startSec:0.7}]}}, grid)
assert.deepEqual(suggested, {...grid, bpm:120, meter:'6/8', offsetSec:0.7})
const clicks = []
const clock = {
  currentTime: 0,
  createOscillator() {
    return {frequency:{}, connect(){}, disconnect(){}, start(t){ clicks.push([t,this.frequency.value]) }, stop(){} }
  },
  createGain() { return { gain:{ setValueAtTime(){}, linearRampToValueAtTime(){}, exponentialRampToValueAtTime(){} }, connect(){} } },
}
const monitor = clickMonitor()
monitor.configure(suggested,false,1)
monitor.start(clock,0.6,0,5)
assert.equal(clicks.length,0)
monitor.configure(suggested,true,1)
monitor.start(clock,1.45,0,5)
monitor.start(clock,1.7,0,5)
monitor.start(clock,2.2,0,2.2)
monitor.configure(suggested,true,0)
monitor.start(clock,2.2,0,5)
monitor.stop()
assert.deepEqual(clicks.map(([at,f])=>[+at.toFixed(3),f]),[[0.1,1550],[0,1130],[0,820]])
console.log('ok grid: 13 meters x 9 divisions, pickup, fractional beats, analysis, serialization, monitor')
