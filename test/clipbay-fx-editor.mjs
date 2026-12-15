/**
 * The effect-chain editor's two rules that a person can lose work over.
 *
 * ① A number box must never hand the project a value the validator refuses.
 *    Typing 0 or 5 into 速率 (or clearing it) used to be stored as-is, the project
 *    then failed `validateProject`, and every save and draft write came back as
 *    an error while the box kept the bad value. The box now keeps unfinished text
 *    while it has focus, commits only a usable number, and puts the value in use
 *    back on blur with a line saying why.
 *
 * ② The bus may not add 变速变调 (owner's decision, 2026-12-14): a bus has no
 *    length of its own, so the preview cannot play it and an export changes the
 *    length of the whole mix. Clips keep it; an older project's bus chain keeps
 *    its effect, with a warning and a delete button.
 *
 * The bounds in the editor are a copy of the validator's, so this file *measures*
 * the copy instead of trusting it: every row's min and max is fed through
 * `validateProject`, and its just-outside value has to be refused. If someone
 * widens one side without the other, this fails.
 */
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { FX_TYPES, defaultFx, resolveFx } from '../src/audio/fx.js'
import { defaultItem, defaultTrack, emptyProject, validateProject } from '../src/project/schema.js'
import {
  FX_FIELD_RANGES, FxEditor, addableEffectTypes, effectNeedsBusWarning,
  fieldFallbackNote, fieldRange, formatFieldNumber, readFieldNumber,
} from '../src/client/clipbay/fx-editor.js'
import { h } from '../src/client/ui.js'
import { setLanguage } from '../src/client/i18n.js'

// The labels asserted below are the Chinese ones, and the i18n module picks its
// default from the shell locale when it is imported: a machine set to Chinese and
// a CI runner set to English would otherwise render the same editor differently.
// Pinning it here keeps this suite about the bounds and the warning.
setLanguage('zh')

let passed = 0
let failed = 0
function test(name, run) {
  try {
    run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}`)
    console.log(`     ${error.message}`)
  }
}

/** One clip holding one chain, so only the effect can make the project invalid. */
function projectWithChain(chain) {
  const project = emptyProject({ id: 'prj_fx', name: 'fx', sampleRate: 48000 })
  project.tracks = [{
    ...defaultTrack('trk_a', 'A'),
    items: [{ ...defaultItem('itm_a', 'mat_tone'), startSec: 0, inSec: 0, outSec: 1, fx: chain }],
  }]
  return project
}

function accepted(project) {
  try {
    validateProject(project)
    return true
  } catch {
    return false
  }
}

/** The chain the editor would be showing, with one field set. */
function chainWith(type, field, value) {
  const base = structuredClone(defaultFx(type))
  if (type === 'eq') base.bands[0][field] = value
  else base[field] = value
  return [base]
}

const belowMin = (min) => min - Math.max(Math.abs(min) * 0.01, 0.01)
const aboveMax = (max) => max + Math.max(Math.abs(max) * 0.01, 0.01)

// --- ① the bounds are the validator's bounds --------------------------------

test('every bound the editor offers is one the project validator accepts', () => {
  for (const [type, fields] of Object.entries(FX_FIELD_RANGES)) {
    for (const [field, [min, max]] of Object.entries(fields)) {
      assert.ok(
        accepted(projectWithChain(chainWith(type, field, min))),
        `${type}.${field} = ${min} (the minimum the box implies) must be valid`,
      )
      assert.ok(
        accepted(projectWithChain(chainWith(type, field, max))),
        `${type}.${field} = ${max} (the maximum the box implies) must be valid`,
      )
      assert.ok(
        !accepted(projectWithChain(chainWith(type, field, belowMin(min)))),
        `${type}.${field} = ${belowMin(min)} is below the minimum and must be refused`,
      )
      assert.ok(
        !accepted(projectWithChain(chainWith(type, field, aboveMax(max)))),
        `${type}.${field} = ${aboveMax(max)} is above the maximum and must be refused`,
      )
      // The renderer clamps with the same numbers, so the box, the validator and
      // the audio must be one contract.
      const resolvedLow = resolveFx(type === 'eq'
        ? { ...defaultFx('eq'), bands: [{ ...defaultFx('eq').bands[0], [field]: belowMin(min) }] }
        : { ...defaultFx(type), [field]: belowMin(min) })
      const resolvedHigh = resolveFx(type === 'eq'
        ? { ...defaultFx('eq'), bands: [{ ...defaultFx('eq').bands[0], [field]: aboveMax(max) }] }
        : { ...defaultFx(type), [field]: aboveMax(max) })
      const readLow = type === 'eq' ? resolvedLow.bands[0][field] : resolvedLow[field]
      const readHigh = type === 'eq' ? resolvedHigh.bands[0][field] : resolvedHigh[field]
      assert.equal(readLow, min, `${type}.${field}: resolveFx must clamp up to the editor's minimum`)
      assert.equal(readHigh, max, `${type}.${field}: resolveFx must clamp down to the editor's maximum`)
    }
  }
})

test('the editor has bounds for every effect type it can add', () => {
  assert.deepEqual(Object.keys(FX_FIELD_RANGES).sort(), FX_TYPES.slice().sort(), 'one row per effect type')
  assert.deepEqual(fieldRange('pitch', 'rate'), [0.25, 4])
  assert.equal(fieldRange('pitch', 'nope'), null)
  assert.equal(fieldRange('nope', 'rate'), null)
})

// --- ② what a keystroke is allowed to do ------------------------------------

test('unfinished text is allowed while typing and never committed', () => {
  const range = [0.25, 4]
  for (const text of ['', '   ', '-', 'abc', '.']) {
    const result = readFieldNumber(text, range)
    assert.ok(result.kind === 'blank' || result.kind === 'invalid', `"${text}" must not be committed (got ${result.kind})`)
    assert.equal(result.value, null, `"${text}" carries no value`)
  }
})

test('a number outside the bounds is refused with the bounds it broke', () => {
  const low = readFieldNumber('0', [0.25, 4])
  assert.equal(low.kind, 'range')
  assert.equal(low.value, null)
  assert.deepEqual([low.min, low.max], [0.25, 4])
  assert.equal(readFieldNumber('5', [0.25, 4]).kind, 'range')
  assert.equal(readFieldNumber('-13', [-12, 12]).kind, 'range')
  // The edges themselves are usable, not "almost".
  assert.deepEqual(readFieldNumber('0.25', [0.25, 4]), { kind: 'ok', value: 0.25 })
  assert.deepEqual(readFieldNumber('4', [0.25, 4]), { kind: 'ok', value: 4 })
  assert.deepEqual(readFieldNumber(' 1.5 ', [0.25, 4]), { kind: 'ok', value: 1.5 })
  assert.deepEqual(readFieldNumber('1.5'), { kind: 'ok', value: 1.5 }, 'a field without bounds still reads a number')
})

test('the fallback line names the bounds and the value that was put back', () => {
  const note = fieldFallbackNote([0.25, 4], '2')
  assert.match(note, /0\.25/)
  assert.match(note, /4/)
  assert.match(note, /2/)
  assert.match(fieldFallbackNote(null, '3'), /3/)
})

test('numbers are shown without exponent noise, and nothing else is shown at all', () => {
  assert.equal(formatFieldNumber(2), '2')
  assert.equal(formatFieldNumber(0.001), '0.001')
  assert.equal(formatFieldNumber('1.75'), '1.75')
  assert.equal(formatFieldNumber(Number.NaN), '')
  assert.equal(formatFieldNumber(undefined), '')
})

// --- ③ the bus rule ---------------------------------------------------------

test('the bus may not add 变速变调, a clip still may', () => {
  const master = addableEffectTypes('master')
  assert.ok(!master.includes('pitch'), 'the bus menu must not offer it')
  assert.deepEqual(master, FX_TYPES.filter((type) => type !== 'pitch'), 'everything else stays, in order')
  assert.deepEqual(addableEffectTypes('clip'), FX_TYPES, 'clips keep all seven')
  assert.deepEqual(addableEffectTypes('track'), FX_TYPES, 'an old track chain keeps all seven')
  assert.deepEqual(addableEffectTypes(undefined), FX_TYPES)
})

test('only an existing bus pitch effect is warned about', () => {
  assert.equal(effectNeedsBusWarning('master', { type: 'pitch' }), true)
  assert.equal(effectNeedsBusWarning('master', { type: 'eq' }), false)
  assert.equal(effectNeedsBusWarning('clip', { type: 'pitch' }), false)
  assert.equal(effectNeedsBusWarning('master', null), false)
})

// --- ④ what the panel actually paints ---------------------------------------

function renderEditor(props) {
  return renderToStaticMarkup(h(FxEditor, { tracks: [], onChange: () => {}, ...props }))
}

test('an older bus chain keeps its pitch effect, with the warning and a delete', () => {
  const html = renderEditor({ level: 'master', chain: [{ type: 'pitch', rate: 2 }] })
  assert.match(html, /变速变调/, 'the effect is still listed, not silently removed')
  assert.match(html, /速率/, 'and its parameters are still editable')
  assert.match(html, /这个效果来自旧工程/, 'the warning is shown')
  assert.match(html, /删除这个效果/, 'with its own delete button')
  assert.doesNotMatch(html, /value="pitch"/, 'while the add menu no longer offers it')
})

test('an empty bus chain cannot add it, and a clip chain still can', () => {
  const master = renderEditor({ level: 'master', chain: [] })
  assert.doesNotMatch(master, /value="pitch"/)
  assert.match(master, /value="eq"/, 'the other six are still offered')

  const clip = renderEditor({ level: 'clip', chain: [] })
  assert.match(clip, /value="pitch"/, 'a clip may still add it')

  const clipWithPitch = renderEditor({ level: 'clip', chain: [{ type: 'pitch', rate: 2 }] })
  assert.doesNotMatch(clipWithPitch, /这个效果来自旧工程/, 'no bus warning on a clip')
})

test('a number box carries the bounds it enforces and does not swallow typed text', () => {
  const html = renderEditor({ level: 'clip', chain: [{ type: 'pitch', rate: 2 }] })
  assert.match(html, /title="0\.25 – 4（步进 0\.05）"/, 'the bounds and the step are on the box')
  assert.match(html, /inputMode="decimal"/i, 'a decimal keyboard is asked for')
  assert.doesNotMatch(html, /type="number"/, '`type="number"` would sanitise "1." to an empty value')
  // A bus pitch box is the same control, so an old project's value stays editable.
  const bus = renderEditor({ level: 'master', chain: [{ type: 'pitch', rate: 1.5 }] })
  assert.match(bus, /value="1\.5"/, 'the stored value is what the box shows')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
