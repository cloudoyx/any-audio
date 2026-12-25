/**
 * Workbench layout (improvement plan 01, I-04 and I-05).
 *
 * Two changes: the clip bay fills the width it is given instead of stopping at
 * 900px, and the panel freezes its top half (header, preview row, transport) so
 * only the tracks scroll. The user's target was "at least 3–4 complete tracks
 * visible after freezing"; measured in the browser it is 4 at 1366×768 and 8 at
 * 1920×1080.
 *
 * The layout is CSS, so these checks read the source and keep the mistakes that
 * were already made once from coming back:
 *  - a `calc(100vh - Npx)` allowance only held for a one-line composer,
 *  - subtracting only the conversation header lets the tracks slide under the
 *    message composer on a narrow window.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (rel) => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n')

/**
 * One named function's source, from its declaration to the next top-level one.
 *
 * Slicing a fixed window off `indexOf('function X(')` broke the moment a comment
 * above the assertion grew: the window ended mid-function and a test about
 * something else failed. The boundary is what the function actually is.
 */
function functionSource(source, name) {
  const start = source.indexOf(`function ${name}(`)
  if (start < 0) throw new Error(`no function ${name}()`)
  const next = source.indexOf('\nfunction ', start + 1)
  return source.slice(start, next < 0 ? undefined : next)
}

const ui = read('src/client/ui.js')
const panel = read('src/client/clipbay/panel.js')
const timeline = read('src/client/clipbay/timeline.js')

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

test('the settings page keeps its reading width', () => {
  // Stretching a form across a 21:9 screen makes it harder to read, so the
  // width fix must not touch the shared page style.
  const page = ui.slice(ui.indexOf('page: {'), ui.indexOf('page: {') + 200)
  assert.match(page, /maxWidth: 900/, 'the settings page stays 900px wide')
})

test('the clip bay gets its own full-width style', () => {
  const workbench = ui.slice(ui.indexOf('workbench: {'), ui.indexOf('workbench: {') + 260)
  assert.match(workbench, /width: '100%'/, 'the workbench fills its container')
  assert.equal(/maxWidth/.test(workbench), false, 'and carries no width cap')
  assert.match(workbench, /minWidth: 0/, 'a flex child needs minWidth 0 to shrink below content')
})

test('the clip bay no longer uses the capped page style', () => {
  assert.equal(/style: S\.page/.test(panel), false, 'every clip bay container uses S.workbench')
  assert.match(panel, /S\.workbench/, 'and the workbench style is used')
})

test('the panel opts into the host composer overlay', () => {
  // The composer is drawn over the view; a multi-line draft used to push the
  // workbench out of the viewport. The host already has the switch for this, so
  // the panel carries its attribute rather than fighting the layout with a
  // magic calc() number.
  assert.match(panel, /'data-conversation-composer-overlay': ''/, 'the panel carries the overlay attribute')
  const at = panel.indexOf("'data-conversation-composer-overlay'")
  const root = panel.slice(Math.max(0, at - 200), at + 600)
  assert.match(root, /height: '100%'/, 'and fills the view area the host then gives it')
  assert.match(root, /paddingBottom: composerInset/, 'while reserving the composer band itself')
})

test('the panel measures the composer instead of assuming a height', () => {
  // The target was a hard-coded 250px allowance (header + one-line composer).
  // It broke the moment the draft wrapped and the composer grew to 210px.
  assert.equal(/calc\(100vh - \d+px\)/.test(panel), false, 'the calc height is gone')
  assert.match(panel, /new ResizeObserver/, 'the composer height is observed, not guessed')
  assert.match(panel, /\[data-composer-seat\]/, 'the observer watches the composer seat')
})

test('the panel reserves only the part of the composer that really overlaps', () => {
  // Reserving the composer's whole height was a double subtraction: the host
  // already ends the view above the composer when the panel carries the overlay
  // attribute, so at a 675px view a whole 52px track disappeared (8 rows, not 9).
  // What is reserved now is the intersection of the two boxes, measured after
  // paint — 0 when they do not overlap, the visible height when they do.
  assert.equal(/COMPOSER_FALLBACK/.test(panel), false, 'no guessed band is left')
  assert.match(panel, /const overlap = Math\.round\(panelBox\.bottom - seatBox\.top\)/, 'the overlap is measured, not assumed')
  assert.match(panel, /setInset\(overlap > 0 \? overlap : 0\)/, 'and never goes negative')
  const hook = panel.slice(panel.indexOf('function useComposerInset('), panel.indexOf('function ProjectShell('))
  assert.match(hook, /observer\?\.observe\(seat\)/, 'the composer is watched for wrapping')
  assert.match(hook, /observer\?\.observe\(panel\)/, 'and so is the panel, because the host can resize the view')
  assert.match(hook, /addEventListener\('resize', read\)/, 'a plain resize still re-measures')
  // A composer that moves without changing size (host re-layout, scroll) would
  // slip past a resize observer — the box overlapped by 84px and the inset stayed 0.
  assert.match(hook, /addEventListener\('scroll', read, true\)/, 'moving it is caught too')
  // Still reserved on the root, so the last track never sits under the input.
  assert.match(panel, /paddingBottom: composerInset/, 'the panel still keeps the band clear')
  // A callback ref, not useRef: the panel paints a loading placeholder first, so a
  // ref object is still null on the first effect — which bailed and never attached
  // the listeners (measured: the composer overlapped by 84px and the inset stayed 0).
  assert.match(panel, /const \[panelNode, setPanelNode\] = useState\(null\)/, 'it needs a handle on itself to measure')
  assert.match(panel, /ref: setPanelNode,/, 'and the handle is attached to the root')
  assert.match(panel, /function useComposerInset\(panel(?:, enabled = true)?\)/, 'the effect takes the node, so it re-runs when the node appears')
  assert.match(panel, /\}, \[panel, enabled\]\)/, 'and depends on that node')
})

test('icon and label sit on one centred line in the tool rows', () => {
  // A <button> lays its children out on the text baseline, so a 14px glyph beside a
  // 12px label rides a couple of pixels high on every icon+text control.
  assert.match(panel, /const TOOL_BTN = \{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center'/, 'one shared rule')
  for (const label of ['GLYPH.send', 'GLYPH.bin', 'GLYPH.panel', 'transport?.playing ? GLYPH.pause']) {
    const at = panel.indexOf(`h(Glyph, { d: ${label}`)
    assert.ok(at > 0, `${label} is rendered`)
    const before = panel.slice(Math.max(0, at - 320), at)
    assert.match(before, /\.\.\.TOOL_BTN/, `${label}'s button uses the shared rule`)
  }
})

test('the panel clips its overflow so the frozen parts really stay put', () => {
  const head = panel.slice(panel.indexOf("height: '100%'"))
  assert.match(head.slice(0, 200), /overflow: 'hidden'/, 'the panel hides overflow')
})

test('the picture sits in a right-hand column instead of a row above the tracks', () => {
  // 方案 §3 put the picture and the properties in one docked column on the right,
  // and gave the row it used to occupy back to the tracks: 「视频横跨上半区，属性
  // 跟着增高」 was the problem. The cap that used to protect the tracks is gone
  // with the row itself — what protects them now is that the column is a sibling
  // of the timeline, not a block above it.
  assert.equal(/maxHeight: '38%'/.test(panel), false, 'the top preview row is gone')
  const studioAt = panel.indexOf("h('div', { style: { display: 'flex', gap: 8, flex: 1, minHeight: 0 } }")
  assert.ok(studioAt > 0, 'the studio is one row')
  const studio = panel.slice(studioAt, panel.indexOf('previewBig && project.video?.path', studioAt))
  const timelineAt = studio.indexOf('h(Timeline,')
  const asideAt = studio.indexOf("h('aside',")
  assert.ok(timelineAt > 0 && asideAt > 0, 'the tracks and the column both render')
  assert.ok(timelineAt < asideAt, 'the column comes after the tracks, not over them')
  assert.match(studio, /flex: '0 0 clamp\(270px, 22vw, 355px\)'/, 'the column is wide enough for an EQ row, and yields on a narrow panel')
  assert.match(studio, /flex: '1 1 0'/, 'the tracks take whatever the column does not')
  // 方案 §3: 「没有视频就不创建预览区」 — a pure-audio project must not reserve a
  // black box for a picture it does not have.
  assert.match(studio, /project\.video\?\.path/, 'the picture block is conditional on having a picture')
})

test('the right column holds the properties, the chain and the bin, and scrolls on its own', () => {
  const asideAt = panel.indexOf("h('aside',")
  assert.ok(asideAt > 0, 'the dock exists')
  const body = panel.slice(asideAt, panel.indexOf('previewBig && project.video?.path', asideAt))
  assert.match(body, /h\(Preview/, 'the picture lives at the top of the column')
  assert.match(body, /h\(ClipProperties/, 'the clip properties render in the column')
  assert.match(body, /h\(FxEditor/, 'and so does the effect-chain editor it swaps to')
  assert.match(body, /h\(MaterialBin/, 'the material bin opens here too, instead of holding a permanent row')
  // 方案 §3: 「片段属性过长只滚右栏」. The column keeps its height and scrolls
  // inside it, so a long chain cannot squeeze the tracks.
  assert.match(body, /flex: 1, minHeight: 0, overflow: 'auto'/, 'the column body is the only scroller on that side')
  assert.match(body, /aspectRatio: '16 \/ 9'/, 'the picture keeps its 16:9 box inside the column')
})

test('the timeline is the only scrolling area', () => {
  const scroller = timeline.slice(timeline.indexOf('overflow: \'auto\''), timeline.indexOf('overflow: \'auto\'') + 200)
  assert.match(scroller, /flex: 1/, 'the track area takes the leftover height')
  assert.match(scroller, /minHeight: 0/, 'and may shrink (flex children default to min-content)')
  // The old fixed cap fought the frozen layout; it must be gone.
  assert.equal(/maxHeight: '60vh'/.test(timeline), false, 'the 60vh cap is gone')
})

test('the ruler stays visible while the tracks scroll', () => {
  assert.match(timeline, /position: 'sticky'/, 'the ruler is sticky')
  assert.match(timeline, /top: 0/, 'pinned to the top of the scroller')
})

test('tracks are compact enough to fit several on screen', () => {
  const height = Number(timeline.match(/const TRACK_HEIGHT = (\d+)/)[1])
  assert.ok(height <= 52, `a track row must stay at or under 52px, got ${height}`)
  // 1366×768 leaves ~227px of track area; four rows has to fit in that.
  assert.ok(height * 4 <= 230, `four rows must fit in 230px, four rows take ${height * 4}px`)
})

test('every track row follows the chosen density, never the selection', () => {
  // An "active" row used to be 16px taller. That fired on Alt-drag range
  // selection too, so selecting a 20–35s stretch silently made that one track
  // taller than its neighbours — it read as a rendering bug, not as emphasis.
  // 交互稿 二稿 §3 replaced that accident with two deliberate tiers.
  assert.equal(/TRACK_HEIGHT_ACTIVE/.test(timeline), false, 'there is no separate active height')
  const row = functionSource(timeline, 'TrackRow')
  assert.match(row, /const height = rowHeight\b/, 'the row takes the row height it is given')
  assert.match(timeline, /export const TRACK_HEIGHT = 52/, 'standard is 52px')
  assert.match(timeline, /export const TRACK_HEIGHT_COMPACT = 40/, 'compact is the 40px the draft names')
  // Both are exported so the tool row can switch them without knowing the numbers.
  assert.match(panel, /rowHeight: density === 'compact' \? TRACK_HEIGHT_COMPACT : TRACK_HEIGHT/, 'the tool row decides which tier, and nothing else does')
})

test('the track head is never taller than the track it labels', () => {
  // The head stacked four rows of controls (name / M·S·段·✕ / volume / pan) and
  // grew to 81px, stretching every 52px row to 82px — 30px wasted per track.
  const head = functionSource(timeline, 'TrackHead')
  assert.match(head, /width: headWidth, height,/, 'the head takes its height from the row instead of its content')
  assert.equal(/flexDirection: 'column', gap: 4/.test(head), false, 'the controls are no longer four stacked rows')
})

test('the head width is adjustable, and the divider is the only place it drags', () => {
  // The user found an `↔` cursor between the head and the waveform and expected
  // it to resize the head. It was a clip's trim handle: a clip starting at 0s has
  // its left edge exactly against the head. So the width became adjustable, and
  // the grip lives on the ruler corner — above the tracks, where no clip edge can
  // be mistaken for it.
  assert.match(timeline, /const HEAD_MIN = \d+/, 'a floor, so a drag cannot erase the head')
  assert.match(timeline, /const HEAD_MAX = \d+/, 'a ceiling, so a drag cannot hide the timeline')
  assert.match(timeline, /cursor: 'col-resize'/, 'the divider says it can be dragged')
  assert.match(timeline, /onPointerDown: startHeadDrag/, 'and it is wired to the drag')
  const head = functionSource(timeline, 'TrackHead')
  assert.equal(/cursor: 'ew-resize'/.test(head), false, 'the head itself must not offer a resize cursor: that is what misled the person')
})

test('the head is narrow enough to leave the waveform its space', () => {
  const head = Number(timeline.match(/const HEAD_WIDTH = (\d+)/)[1])
  assert.ok(head <= 150, `the track head must stay at or under 150px, got ${head}`)
})

test('the track heads are frozen against horizontal scrolling', () => {
  // The heads name the track and carry its faders. Scrolled sideways they used
  // to travel with the audio (measured: left edge 289 → -511 at scrollLeft 800),
  // which leaves a wall of anonymous waveforms.
  const head = functionSource(timeline, 'TrackHead')
  assert.match(head, /position: 'sticky'/, 'the head is sticky')
  assert.match(head, /left: 0/, 'pinned to the left edge of the scroller')
  assert.equal(/background: active \? C\.soft : 'transparent'/.test(head), false, 'a transparent head would let the clips show through it')
  // The selected track's tint must sit on an opaque surface. `C.soft` is a 10%
  // wash: used as the background itself it let the first track's clips show
  // through the head, and scrolling made them look like they slid under the name
  // (measured in Chrome, scrollLeft 150: clip at x 376 under a head at 289-437).
  assert.equal(/background: active \? C\.soft :/.test(head), false, 'the tint alone is not opaque')
  assert.match(head, /linear-gradient\(\$\{C\.soft\}, \$\{C\.soft\}\), \$\{surface\}/, 'the tint is laid over the shell surface')
  // The ruler's leading corner must stay put on both axes at once.
  assert.match(timeline, /position: 'sticky', left: 0, zIndex: 3/, 'the ruler corner is frozen sideways too')
})

test('a track silenced by someone else\u2019s solo is drawn as unhearable', () => {
  // The mixer always honoured solo: `resolveTrackGain` returns 0 for every
  // non-soloed track. The timeline did not, so soloing one instrument left six
  // tracks looking perfectly healthy while they played nothing. Measured in the
  // browser before the fix: clicking S changed the solo button's own colour and
  // nothing else on screen.
  assert.match(timeline, /const anySolo = project\.tracks\.some\(\(track\) => track\.solo === true\)/, 'the timeline computes whether anything is soloed')
  assert.match(timeline, /audibleByTrack/, 'and maps each track to whether it can be heard')
  assert.match(timeline, /anySolo && track\.solo !== true/, 'the same rule the mixer uses: solo silences the other tracks')
  assert.match(timeline, /audible: audibleByTrack\.get\(track\.id\) !== false/, 'the row is told')
  const head = functionSource(timeline, 'TrackHead')
  assert.match(head, /opacity: audible \? 1 : 0\.5/, 'the head dims rather than vanishing: it must stay clickable')
  const clip = functionSource(timeline, 'Clip')
  assert.match(clip, /track\.muted \|\| item\.muted \|\| !audible/, 'the clip greys out too')
})

test('the playhead follows the head width the person dragged', () => {
  // Improvement plan 03, I-43. The head width became draggable in I-25 and every
  // row followed it except this one line, which kept the constant. Measured in
  // the browser: head at 341px, click at ruler x 200 → playhead at 637 instead of
  // 830, off by 193px ≈ 3.2 s, with nothing on screen to hint at it.
  assert.equal(/left: HEAD_WIDTH \+ playheadX/.test(timeline), false, 'the constant is gone from the playhead')
  assert.match(timeline, /left: headWidth \+ playheadX/, 'it uses the live width')
  // The constant is still the default the state starts from, so it must remain.
  assert.match(timeline, /useState\(HEAD_WIDTH\)/, 'the constant stays as the initial width')
})

test('a component only reads state its own function declared', () => {
  // `settingsEntry` was added to ClipBayPanel but used inside ProjectShell: the
  // two are different components, the bundler happily emitted the reference, and
  // the only symptom was "ReferenceError: settingsEntry is not defined" after
  // opening a project — the list rendered, the project did not. Types would have
  // caught it; there are none here, so this is the check.
  const shell = functionSource(panel, 'ProjectShell')
  const panelFn = functionSource(panel, 'ClipBayPanel')
  /** Names a function can see: its props, plus what it declares. */
  const visible = (source) => {
    const names = new Set()
    const open = source.indexOf('({')
    const close = source.indexOf('}', open)
    if (open >= 0 && close > open) {
      for (const part of source.slice(open + 2, close).split(',')) {
        const name = part.split(/[:=]/)[0].trim()
        if (name) names.add(name)
      }
    }
    for (const match of source.matchAll(/(?:const|let)\s*\[([^\]]+)\]\s*=/g)) {
      for (const part of match[1].split(',')) names.add(part.trim())
    }
    for (const match of source.matchAll(/(?:const|let)\s+([A-Za-z_$][\w$]*)/g)) names.add(match[1])
    return names
  }
  const shellVisible = visible(shell)
  const panelVisible = visible(panelFn)
  assert.equal(panelVisible.has('settingsEntry'), true, 'settingsEntry must be declared in ClipBayPanel')
  assert.equal(shellVisible.has('settingsEntry'), true, 'ProjectShell uses settingsEntry, so it must arrive as a prop')
  // And it must actually be handed over at the call site.
  assert.match(panelFn, /h\(ProjectShell,\s*\{[\s\S]*?settingsEntry,/, 'ClipBayPanel must pass settingsEntry down to ProjectShell')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
