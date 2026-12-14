/**
 * What a track's colour says (交互稿 二稿 §3).
 *
 * Four families — 演唱 青绿 / 音源 蓝 / 音效 橙 / 配音 紫 — plus a neutral for
 * material nobody classified, and a step in shade inside each family so six
 * instruments do not read as one blue wall.
 *
 * The reason this needs a test rather than an eyeball: the family cannot be read
 * off `track.category`. A singing track is filed under `tts` in the projects that
 * already exist (方案 §4 核查), so the rule that actually matters is "a sing
 * material makes it a singing track", and a regression there would quietly paint
 * every vocal track purple — which is exactly the colour of the family it is not.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FAMILY_LABEL, TRACK_FAMILIES, trackColor, trackFamily, trackStyles } from '../src/client/clipbay/track-style.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const timeline = readFileSync(join(root, 'src', 'client', 'clipbay', 'timeline.js'), 'utf8').replace(/\r\n/g, '\n')
const panel = readFileSync(join(root, 'src', 'client', 'clipbay', 'panel.js'), 'utf8').replace(/\r\n/g, '\n')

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

const track = (id, category, materialIds = []) => ({
  id,
  category,
  items: materialIds.map((material, index) => ({ id: `${id}-item-${index}`, material })),
})

const material = (id, kind) => [id, { id, kind }]

test('there are four families and one neutral one', () => {
  assert.deepEqual(TRACK_FAMILIES, ['sing', 'instrument', 'sfx', 'tts', 'other'])
  for (const family of TRACK_FAMILIES) {
    assert.ok(FAMILY_LABEL[family]?.zh, `${family} has no Chinese label`)
    assert.ok(FAMILY_LABEL[family]?.en, `${family} has no English label`)
  }
})

test('a sing material makes a track a singing track, whatever its category says', () => {
  // The old 《小星星》 project files its vocal track under `tts`. If the colour
  // trusted the category, that track would be read as voice-over.
  const materials = new Map([material('mat_sing', 'sing')])
  assert.equal(trackFamily(track('trk_1', 'tts', ['mat_sing']), materials), 'sing')
})

test('a tts track without a sing material stays voice-over', () => {
  const materials = new Map([material('mat_tts', 'tts')])
  assert.equal(trackFamily(track('trk_1', 'tts', ['mat_tts']), materials), 'tts')
})

test('the categories map onto the families the draft names', () => {
  const materials = new Map()
  assert.equal(trackFamily(track('a', 'music'), materials), 'instrument')
  assert.equal(trackFamily(track('b', 'foley'), materials), 'sfx')
  assert.equal(trackFamily(track('c', 'ambience'), materials), 'sfx')
  // The picture's own sound is source material, not one of the four families.
  assert.equal(trackFamily(track('d', 'video-audio'), materials), 'other')
  assert.equal(trackFamily(track('e', 'other'), materials), 'other')
  assert.equal(trackFamily(track('f', undefined), materials), 'other')
})

test('a broken material reference does not throw and does not recolour', () => {
  assert.equal(trackFamily(track('a', 'music', ['mat_missing']), new Map()), 'instrument')
  assert.equal(trackFamily(undefined, new Map()), 'other')
})

test('the families have distinct colours, so the four classes are visible', () => {
  const styles = {
    sing: trackStyles([track('s', 'music', ['m_sing'])], new Map([material('m_sing', 'sing')])).get('s'),
    instrument: trackStyles([track('i', 'music')], new Map()).get('i'),
    sfx: trackStyles([track('f', 'foley')], new Map()).get('f'),
    tts: trackStyles([track('t', 'tts')], new Map()).get('t'),
  }
  const colours = Object.fromEntries(Object.entries(styles).map(([family, style]) => [family, style.color]))
  assert.equal(new Set(Object.values(colours)).size, 4, `the four families must not share a colour: ${JSON.stringify(colours)}`)
  for (const [family, colour] of Object.entries(colours)) {
    assert.match(colour, /^#[0-9a-f]{6}$/i, `${family}'s colour is not a hex value: ${colour}`)
  }
  // The hues the draft asked for: 青绿, 蓝, 橙, 紫.
  const hue = (hex) => {
    const [r, g, b] = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255)
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    if (max === min) return 0
    const span = max - min
    const raw = max === r ? ((g - b) / span) % 6 : max === g ? (b - r) / span + 2 : (r - g) / span + 4
    return (raw * 60 + 360) % 360
  }
  assert.ok(hue(colours.sing) > 140 && hue(colours.sing) < 190, `vocals must read teal, got ${hue(colours.sing)}`)
  assert.ok(hue(colours.instrument) > 200 && hue(colours.instrument) < 240, `instruments must read blue, got ${hue(colours.instrument)}`)
  assert.ok(hue(colours.sfx) > 20 && hue(colours.sfx) < 45, `effects must read orange, got ${hue(colours.sfx)}`)
  assert.ok(hue(colours.tts) > 250 && hue(colours.tts) < 285, `voice must read violet, got ${hue(colours.tts)}`)
})

test('tracks of one family step through three shades and then repeat', () => {
  const ids = ['a', 'b', 'c', 'd']
  const styles = trackStyles(ids.map((id) => track(id, 'music')), new Map())
  const shades = ids.map((id) => styles.get(id).shade)
  assert.deepEqual(shades, [0, 1, 2, 0], 'the shade cycles inside the family')
  const colours = ids.slice(0, 3).map((id) => styles.get(id).color)
  assert.equal(new Set(colours).size, 3, 'the three shades must actually differ')
  // A different family starts its own count, so the first string and the first
  // piano are both the family's base colour rather than second and third shades.
  const mixed = trackStyles([track('a', 'music'), track('b', 'foley')], new Map())
  assert.equal(mixed.get('a').shade, 0)
  assert.equal(mixed.get('b').shade, 0)
})

test('trackColor falls back to the neutral family instead of undefined', () => {
  assert.match(trackColor(null), /^#[0-9a-f]{6}$/i)
  assert.match(trackColor({ family: 'nonsense', shade: 9 }), /^#[0-9a-f]{6}$/i)
})

test('the timeline draws clips and heads from that style, not a category table', () => {
  assert.equal(/CATEGORY_COLOR/.test(timeline), false, 'the old category table is gone')
  assert.match(timeline, /import \{ trackStyles, FAMILY_LABEL \} from '\.\/track-style\.js'/, 'it imports the rule')
  assert.match(timeline, /const styles = trackStyles\(project\.tracks, materialById\)/, 'and computes one style per track')
  assert.match(timeline, /color: style\?\.color/, 'the clip takes the family colour')
  assert.match(timeline, /boxShadow: style \? `inset 3px 0 \$\{style\.color\}` : 'none'/, 'the head carries the 3px stripe')
  assert.match(timeline, /FAMILY_LABEL\[style\.family\]/, 'and names the family in its second line')
})

test('the density switch is in the tool row, next to the other view controls', () => {
  assert.match(panel, /const \[density, setDensity\] = useState\('standard'\)/, 'standard is the default')
  const toolRow = panel.slice(panel.indexOf('// The tool row:'), panel.indexOf('// The studio: the tracks take every pixel'))
  assert.match(toolRow, /setDensity\(density === 'compact' \? 'standard' : 'compact'\)/, 'one button toggles the two tiers')
  assert.match(toolRow, /tr\('紧凑轨高', 'Compact'\)/, 'and says which tier is showing')
})

test('the capacity line is measured, not claimed', () => {
  assert.match(timeline, /const scrollerRef = useRef\(null\)/, 'the scroller is observed')
  assert.match(timeline, /new ResizeObserver\(read\)/, 'through a resize observer, because the host resizes the view')
  assert.match(timeline, /Math\.floor\(height \/ rowHeight\)/, 'whole rows, computed from the live height')
  assert.match(timeline, /tr\('完整可见', 'Fully visible'\)/, 'and printed in both languages')
  assert.equal(/`\$\{rowHeight\} px`/.test(timeline), false, 'no track-height pixel figure at the bottom')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
