/**
 * The studio surface: title row, tool row, and the docked right column.
 *
 * 交互稿 二稿 §3 replaced the layout this plugin shipped with — the picture and
 * the properties used to take a band across the top, the export controls took two
 * rows of the title bar, and the material bin held a permanent row of its own.
 * The three things below are the decisions that must survive a refactor:
 *
 *  - the title row says what the project is and offers one way out (导出 ▾);
 *    format and normalisation are inside that menu, not lost with the checkbox;
 *  - the tool row owns the transport, the zoom, and the way into the right column;
 *  - the right column holds the picture, the properties and the bin, scrolls on
 *    its own, and gives its space back when there is no picture.
 *
 * The seven clip effects have to stay reachable through it — 方案 §3 keeps "所有
 * 片段效果" and the draft lists them as seven, so the chain editor stays one call
 * away from the clip properties.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FX_TYPES } from '../src/audio/fx.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (rel) => readFileSync(join(root, rel), 'utf8').replace(/\r\n/g, '\n')

const panel = read('src/client/clipbay/panel.js')
const timeline = read('src/client/clipbay/timeline.js')
const properties = read('src/client/clipbay/properties.js')
const materialBin = read('src/client/clipbay/material-bin.js')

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

/** The panel's title row, from its style marker to the tool row. */
const titleRow = (() => {
  const start = panel.indexOf("h('div', { style: { ...S.header, flexWrap: 'nowrap'")
  const end = panel.indexOf('// The tool row:', start)
  assert.ok(start > 0 && end > start, 'the title row is where the test expects it')
  return panel.slice(start, end)
})()

const zoomRow = (() => {
  const start = panel.indexOf('export function ZoomControls')
  const end = panel.indexOf('function Glyph', start)
  assert.ok(start > 0 && end > start, 'the zoom control is where the test expects it')
  return panel.slice(start, end)
})()

const toolRow = (() => {
  const start = panel.indexOf('// The tool row:')
  const end = panel.indexOf("// The studio: the tracks take every pixel")
  assert.ok(start > 0 && end > start, 'the tool row is where the test expects it')
  return panel.slice(start, end)
})()

/**
 * The part of the title row that is always on screen.
 *
 * The export menu is rendered inside this row's subtree, so a plain slice would
 * find its contents and conclude the row still carries six controls. What matters
 * is what is visible before the menu is opened.
 */
const MENU_AT = titleRow.indexOf("exportOpen\n            ? h('div', {")
assert.ok(MENU_AT > 0, 'the export menu is inside the title row')
const visibleRow = titleRow.slice(0, MENU_AT)

const dock = (() => {
  const start = panel.indexOf("h('aside', {")
  const end = panel.indexOf('previewBig && project.video?.path', start)
  assert.ok(start > 0 && end > start, 'the dock is where the test expects it')
  return panel.slice(start, end)
})()

test('the title row carries one export entry, not six controls', () => {
  assert.match(visibleRow, /setExportOpen/, 'the export menu is opened from this row')
  assert.equal(/exporter\.start\(/.test(visibleRow), false, 'starting a render moved into the menu')
  assert.equal(/exportMidi\(\)/.test(visibleRow), false, 'midi export moved into the menu')
  assert.equal(/exportRpp\(\)/.test(visibleRow), false, 'rpp export moved into the menu')
  assert.equal(/h\(Select/.test(visibleRow), false, 'the format picker moved into the menu')
  assert.equal(/exportNormalize/.test(visibleRow), false, 'normalisation moved into the menu')
})

test('the export menu keeps every option the old row had', () => {
  const start = panel.indexOf('exportOpen\n            ? h(\'div\', {')
  assert.ok(start > 0, 'the menu exists')
  const menu = panel.slice(start, panel.indexOf('h(Btn, { onClick: () => setHelpOpen(true)', start))
  assert.match(menu, /h\(Select/, 'the format picker is inside it, per format')
  assert.match(menu, /formats\.map/, 'and offers the formats the project can produce')
  assert.match(menu, /exportNormalize/, 'the loudness switch is inside it')
  // 成品 goes through startExport, which asks about unapplied score drafts first.
  assert.match(menu, /startExport\(chosenFormat, \{ normalize: exportNormalize \}\)/, '成品 renders with those settings')
  assert.match(menu, /void exportMidi\(\)/, '导出 MIDI is inside it')
  assert.match(menu, /void exportRpp\(\)/, '导出工程 is inside it')
  // Three things, no more: 方案 §3's 成品 / MIDI / 工程. A fourth button would be a
  // capability nobody implemented.
  assert.equal((menu.match(/^\s+h\(Btn, \{/gm) ?? []).length, 3, 'exactly three export buttons')
  assert.equal(/分轨|stems/.test(menu), false, 'no stem export is offered before it exists')
})

test('a running export can still be cancelled from the title row', () => {
  assert.match(visibleRow, /exporter\.running/, 'the row watches the job')
  assert.match(visibleRow, /exporter\.cancel\(\)/, 'and offers the cancel')
})

test('the tool row owns the transport, the zoom and the three ways into the column', () => {
  assert.match(toolRow, /transport\?\.playing \? transport\.pause\(\) : transport\?\.play\?\.\(\)/, '播放 / 暂停')
  assert.match(toolRow, /transport\?\.seek\?\.\(0\)/, '停止 returns to the start')
  assert.match(toolRow, /clockLabel\(contentEnd\)/, 'the clock shows the position against the content end')
  assert.match(toolRow, /h\(ZoomControls, \{ setScale, fitAll \}\)/, 'the zoom control is the shared component')
  // 缩放区与卷帘窗同一套字：显示 缩小 放大 适应，不再印"可见 X 秒"。
  assert.match(zoomRow, /tr\('显示', 'Show'\)/, 'the zoom row is labelled like the score window')
  assert.match(zoomRow, /onClick: fitAll/, '适应 fits the whole project')
  assert.match(zoomRow, /Math\.max\(MIN_SCALE, value \/ 1\.5\)/, 'zoom out shares the lower bound')
  assert.match(zoomRow, /Math\.min\(MAX_SCALE, value \* 1\.5\)/, 'zoom in shares the upper bound')
  assert.equal(/可见/.test(zoomRow), false, 'the visible-span readout is gone')
  assert.equal(/px\/s/.test(toolRow), false, 'no pixels-per-second figure in the tool row')
  assert.match(panel, /export function fitScale/, 'fit is a measured formula, not a guess')
  assert.match(panel, /visibleSpan \* scale/, 'from the visible width the timeline reports')
  assert.match(panel, /const MIN_SCALE = 0\.01/, 'the floor is low enough for a four-minute song')
  assert.match(panel, /onVisibleSpan: setVisibleSpan/, 'the span comes from the measured timeline')
  assert.match(toolRow, /h\(Slider,/, 'the bus fader still uses the shared slider')
  assert.match(toolRow, /setDockView\('bin'\)/, '素材箱 opens the column')
  assert.match(toolRow, /setDockView\(dockView === 'master'/, '总线 opens the chain')
  assert.match(toolRow, /setDockOpen\(!dockOpen\)/, '属性 opens and closes the column')
})

test('the timeline no longer draws its own transport row', () => {
  // Every pixel of that row came out of the track area (交互稿 二稿 §3).
  assert.equal(/❚❚/.test(timeline), false, 'the play glyph left the timeline')
  assert.equal(/px\/s/.test(timeline), false, 'the zoom readout left the timeline')
  assert.match(timeline, /scale = 60, onScale/, 'zoom arrives as a prop instead of local state')
})

test('the dock is one column: picture on top, one editor below', () => {
  const pictureAt = dock.indexOf('project.video?.path')
  const editorAt = dock.indexOf('dockView === \'bin\'')
  assert.ok(pictureAt > 0 && editorAt > pictureAt, 'the picture sits above the editor')
  assert.match(dock, /aspectRatio: '16 \/ 9'/, 'the 16:9 box')
  assert.match(dock, /setVideoCollapsed\(!videoCollapsed\)/, 'the picture can fold shut')
  assert.match(dock, /videoCollapsed\s*\?\s*null/, 'and takes no height while it is shut')
  assert.match(dock, /setPreviewBig\(true\)/, '⛶ enlarges it')
  // One editor at a time: clip / chain / bin, never stacked.
  const editors = [
    dock.includes('h(ClipProperties'),
    dock.includes('h(FxEditor'),
    dock.includes('h(MaterialBin'),
  ]
  assert.deepEqual(editors, [true, true, true], 'all three editors are rendered from here')
  assert.match(dock, /dockView === 'bin'/, 'and only one of them is chosen')
})

test('a project without a picture does not reserve one', () => {
  assert.match(dock, /project\.video\?\.path\s*\n?\s*\?/, 'the picture block is behind a has-video test')
  // The old placeholder sentence is gone with the box it lived in.
  assert.equal(/这个工程只有音频，没有画面/.test(panel), false, 'no placeholder text is drawn in its place')
})

test('the enlarged preview floats over the panel and does not stop playback', () => {
  const start = panel.indexOf('previewBig && project.video?.path')
  assert.ok(start > 0, 'the overlay exists')
  const overlay = panel.slice(start, panel.indexOf('h(HelpDrawer', start))
  assert.match(overlay, /position: 'fixed'/, 'it floats')
  assert.match(overlay, /h\(Preview/, 'it draws the real picture, not a still')
  assert.equal(/transport\.pause|transport\?\.pause/.test(overlay), false, 'it never pauses the sound')
  assert.match(overlay, /setPreviewBig\(false\)/, 'and it closes')
})

test('only one <video> is mounted at a time', () => {
  // Measured in Chrome: with the enlarged preview open there were two elements on
  // the same mp4, and afterwards every later element in that tab sat at
  // readyState 0 — including one created fresh. The dock yields the picture while
  // the overlay owns it, so the playhead keeps moving and the decoder does not
  // fight itself.
  const start = panel.indexOf("title: tr('点一下放大', 'Click to enlarge')")
  assert.ok(start > 0, 'the dock picture exists')
  const block = panel.slice(start, panel.indexOf('h(Preview', start) + 60)
  assert.match(block, /previewBig\s*\n?\s*\? h\('div'/, 'the dock replaces the element while the overlay is up')
  assert.match(block, /tr\('正在大图预览', 'Showing the enlarged preview'\)/, 'and says why it is empty')
  assert.match(block, /: h\(Preview, \{ root, projectId, project, transport \}\)/, 'otherwise it draws it')
})

test('a long chain scrolls inside the column instead of squeezing the tracks', () => {
  assert.match(dock, /flex: 1, minHeight: 0, overflow: 'auto'/, 'the editor area is the scroller')
  // The column itself must be able to shrink, or the scroller never gets a height.
  assert.match(dock, /flexDirection: 'column', minHeight: 0/, 'the column is a flex column with minHeight 0')
})

test('the material bin became a temporary panel', () => {
  assert.equal(/h\(MaterialBin, \{\s*\n\s*root,/.test(panel), false, 'it no longer sits as its own row')
  assert.match(dock, /h\(MaterialBin, \{ root, projectId, materials, project, onDeleted: reload, docked: true \}\)/, 'it opens docked')
  assert.match(materialBin, /docked = false/, 'and it knows it is docked')
  assert.equal(/setOpen\(!open\)/.test(materialBin.slice(materialBin.indexOf('docked')), ), true, 'the standalone accordion still works')
})

test('all seven clip effects stay one call away from the clip', () => {
  assert.equal(FX_TYPES.length, 7, `the chain still offers seven effects, got ${FX_TYPES.length}`)
  assert.deepEqual(FX_TYPES, ['eq', 'compressor', 'limiter', 'reverb', 'delay', 'duck', 'pitch'])
  // The clip's own chain is rendered from the properties block, so the docked
  // column reaches it without a second surface.
  assert.match(properties, /h\(FxEditor, \{\n\s*level: 'clip'/, 'the clip chain editor is part of the properties')
  assert.match(properties, /level: 'clip'/, 'the clip level is named')
})

test('a double click on a clip is the deliberate way back into the column', () => {
  // 方案 §3: 「收起后单击不主动展开，双击或点属性才打开」.
  assert.match(timeline, /onDoubleClick: \(event\) => \{ event\.stopPropagation\(\); onOpen\?\.\(\) \}/, 'the clip opens on double click')
  assert.match(timeline, /onClipOpen/, 'the timeline takes the handler')
  assert.match(panel, /onClipOpen: \(\) => \{ setDockOpen\(true\); setDockView\('clip'\) \}/, 'and the panel opens the column')
})

test('new copy is bilingual without touching the shared table', () => {
  // The instruction for this work was explicit: i18n.js is not to be edited, so
  // every new sentence is written as tr(zh, en) beside the control it labels.
  assert.match(panel, /import \{ tr \} from '\.\/copy\.js'/, 'the panel uses the inline helper')
  assert.ok((panel.match(/\btr\(/g) ?? []).length > 20, 'the new surfaces use it throughout')
  assert.equal(/从 '\.\.\/i18n\.js'/.test(panel) && /import \{[^}]*\bEN\b/.test(panel), false, 'nothing reads the shared table directly')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
