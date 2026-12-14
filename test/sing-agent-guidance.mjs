// Pending with the anyaudio_sing description: this file is held back while the
// same file carries another session's execution changes. Commit it together
// with the sing.js description, not before.
import assert from 'node:assert/strict'
import { singToolDefinition } from '../src/tools/sing.js'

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

test('sing description keeps recording, score lookup and review apart', () => {
  assert.match(singText, /supplied their own recording[^.]*recording is the performance/i, 'a supplied recording wins')
  assert.match(singText, /look up its real score first/i, 'a named song without a recording gets a real score')
  assert.match(singText, /do not replace it with a web score/i, 'a recording is not overwritten by a web score')
  assert.match(singText, /needs evidence/i, 'review changes need evidence')
  assert.match(singText, /never pitch, start, duration or sustains/i, 'review is lyric-only')
  assert.match(singText, /guessed character/i, 'guessing is refused')
  assert.match(singText, /unresolved doubts/i, 'doubts stay visible')
  assert.match(singText, /lyrics string is not automatically the correction/i, 'lyrics are not a correction by themselves')
})

test('sing description states the accepted cover mix', () => {
  assert.match(singText, /original backing at its original start/i, 'the backing starts where it started')
  assert.match(singText, /import default gain/i, 'no extra fader is invented')
  assert.match(singText, /no auto-gain, no fades/i, 'import does not normalise or fade')
  assert.match(singText, /check the render peak/i, 'the peak is checked, not re-normalised')
})

console.log(`\n${passed}/${passed + failed} passed`)
if (failed) process.exit(1)
