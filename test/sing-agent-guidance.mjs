// Singing inputs and outputs are tool contracts. The shared guide owns cover decisions.
import assert from 'node:assert/strict'
import { singToolDefinition } from '../src/tools/sing.js'
import { readFileSync } from 'node:fs'
const guide = readFileSync(new URL('../src/skills/anyaudio.md', import.meta.url), 'utf8')

const singText = [singToolDefinition.description, ...Object.values(singToolDefinition.parameters.properties).map((p) => p.description ?? '')].join('\n')

let passed = 0
let failed = 0
function test(name, run) {
  try {
    run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.stack ?? error}`)
  }
}

test('sing accepts notes or a score reference without prescribing a cover mix', () => {
  assert.match(singText, /either notes or earsJob/i)
  assert.match(singText, /editable score/)
  assert.match(singText, /zero-based note index/)
  assert.match(singText, /pitch, timing, phrase boundaries and sustains/)
  assert.doesNotMatch(singText, /backing|auto-gain|look up|render peak/i)
})

test('cover choices and delivery belong to the shared guide', () => {
  for (const rule of [
    /以录音为准/, /先查真实曲谱/, /不要手抄整首音符/, /复核依据/, /没有合适音位/,
    /伴奏和新主唱都从工程零点对齐/, /两轨保持默认 0 dB/, /静音轨/,
    /fadeOutSec` 留 0/, /第一次 `render`.*−1\.5 dBFS/, /核对实际峰值/, /避免重复归一化/
  ]) assert.match(guide, rule)
})

console.log(`\n${passed}/${passed + failed} passed`)
if (failed) process.exit(1)
