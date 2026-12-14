/**
 * The 卷帘窗 hook (方案 §4).
 *
 * The note editor is built by a different session, so this repository must not
 * pretend to have one. What it does have is one registration point: a track head
 * draws 改谱 only when an implementation is registered *and* that track carries a
 * sing material. No implementation, no button — not a disabled one, not a "coming
 * soon" popup.
 *
 * The test below is the contract the other session codes against: what `open`
 * receives, when the button appears, and that nothing is drawn without it.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  canEditScore,
  currentPianoRoll,
  registerPianoRoll,
  scoreTargets,
  subscribePianoRoll,
} from '../src/client/clipbay/roll-hook.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const timeline = readFileSync(join(root, 'src', 'client', 'clipbay', 'timeline.js'), 'utf8').replace(/\r\n/g, '\n')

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

const track = (id, category, materials) => ({
  id,
  category,
  items: materials.map((material, index) => ({
    id: `${id}-i${index}`,
    material,
    startSec: 4 - index,
    inSec: 0.5,
    outSec: 3,
  })),
})

const singTrack = track('trk_sing', 'tts', ['mat_sing_a', 'mat_sing_b'])
const speechTrack = track('trk_tts', 'tts', ['mat_words'])
const materialById = new Map([
  ['mat_sing_a', { id: 'mat_sing_a', kind: 'sing' }],
  ['mat_sing_b', { id: 'mat_sing_b', kind: 'sing' }],
  ['mat_words', { id: 'mat_words', kind: 'tts' }],
])

test('this build has no roll registered, so nothing claims to edit notes', () => {
  assert.equal(currentPianoRoll(), null)
})

test('a track with a sing material is editable, a tts track is not', () => {
  assert.equal(canEditScore(singTrack, materialById), true)
  // The 方案 §4 warning in code: the category says `tts` on both tracks, and only
  // the material tells them apart.
  assert.equal(canEditScore(speechTrack, materialById), false)
  assert.equal(canEditScore(undefined, materialById), false)
})

test('the sing clips are handed over in timeline order', () => {
  const targets = scoreTargets(singTrack, materialById)
  assert.deepEqual(targets.map((entry) => entry.materialId), ['mat_sing_b', 'mat_sing_a'], 'sorted by startSec')
  assert.deepEqual(targets[0], { itemId: 'trk_sing-i1', materialId: 'mat_sing_b', startSec: 3, inSec: 0.5, outSec: 3 })
  assert.deepEqual(scoreTargets(speechTrack, materialById), [])
})

test('registering an implementation wakes the surface up, and unregistering puts it back', () => {
  let seen = 0
  const stop = subscribePianoRoll(() => seen++)
  const unregister = registerPianoRoll({ open: () => {} })
  assert.equal(currentPianoRoll()?.open instanceof Function, true, 'the implementation is current')
  assert.equal(seen, 1, 'subscribers were told')
  unregister()
  assert.equal(currentPianoRoll(), null, 'unregistering clears it')
  assert.equal(seen, 2, 'and tells them again')
  stop()
  unregister()
  assert.equal(seen, 2, 'a stopped subscriber is not called')
})

test('an implementation without open() is refused instead of drawing a dead button', () => {
  assert.throws(() => registerPianoRoll({ canEdit: () => true }), /must expose open\(context\)/)
  assert.equal(currentPianoRoll(), null, 'and nothing was registered')
})

test('the head draws 改谱 only when a roll is registered and the track is a singing one', () => {
  // Both halves are in the same expression, so a missing implementation can never
  // leave a button behind.
  assert.match(timeline, /showScoreEntry: Boolean\(roll\) && \(roll\.canEdit/, 'the button needs a roll and a singing track')
  const head = timeline.slice(timeline.indexOf('function TrackHead('), timeline.indexOf('function TrackRow('))
  assert.match(head, /showScoreEntry\s*\n?\s*\? h\(Btn, \{/, 'the head renders it behind that flag')
  assert.match(head, /tr\('改谱', 'Notes'\)/, 'and labels it the way the draft does')
  assert.equal(/disabled: true|即将|敬请期待|coming soon/i.test(head), false, 'no placeholder button and no promise')
})

test('open() receives everything the editor needs', () => {
  assert.match(timeline, /onOpenScore: \(\) => onOpenScore\?\.\(\{/, 'the timeline builds the context and hands it up')
  for (const field of ['root', 'projectId', 'project', 'track', 'materials', 'targets', 'selection', 'onEdit', 'transport']) {
    assert.match(
      timeline.slice(timeline.indexOf('onOpenScore: () => onOpenScore?.('), timeline.indexOf('onOpenScore: () => onOpenScore?.(') + 400),
      new RegExp(`\\b${field}[,:]`),
      `open() must be handed ${field}`,
    )
  }
})

test('the panel mounts an editor that wants to draw inside the clip bay', () => {
  // The editor is another session's module; the clip bay only provides the slot.
  // An editor that prefers to draw itself through a portal simply omits `Render`.
  const panel = readFileSync(join(root, 'src', 'client', 'clipbay', 'panel.js'), 'utf8').replace(/\r\n/g, '\n')
  // It has to live in ProjectShell and nowhere else: declared in ClipBayPanel and
  // used in ProjectShell is a ReferenceError at render time with a green build
  // (this exact mistake shipped once here — the clip bay went blank after opening
  // a project).
  const shellAt = panel.indexOf('function ProjectShell(')
  const drawerAt = panel.indexOf('function HelpDrawer(')
  const declaredAt = panel.indexOf('const openScore = useCallback(')
  assert.ok(declaredAt > shellAt && declaredAt < drawerAt, 'openScore is declared inside ProjectShell')
  assert.match(panel, /const openScore = useCallback\(\(context\) => \{/, 'the panel receives the context')
  assert.match(panel, /const roll = currentPianoRoll\(\)/, 'and reads the registration')
  assert.match(panel, /roll\.open\?\.\(context\)/, 'it calls open')
  assert.match(panel, /rollState\?\.roll\?\.Render/, 'and renders Render when the editor declares one')
  assert.match(panel, /onClose: \(\) => \{ setRollState\(null\); setRollMention\(null\) \}/, 'with a close that clears the slot and its mention payload')
})

test('opening the score editor stops the clip bay transport before mounting it', () => {
  // One transport at a time: the roll owns its own playhead, so the clip bay's
  // engine must be stopped before the editor is mounted — otherwise the same
  // take is scheduled twice and the person hears two voices.
  const panel = readFileSync(join(root, 'src', 'client', 'clipbay', 'panel.js'), 'utf8').replace(/\r\n/g, '\n')
  const body = panel.slice(panel.indexOf('const openScore = useCallback('), panel.indexOf('const startExport = useCallback('))
  assert.match(body, /context\?\.transport\?\.pause\?\.\(\)/, 'the context transport is stopped')
  assert.match(body, /transport\?\.pause\?\.\(\)/, 'and so is the panel-owned transport')
  const stopped = Math.min(body.indexOf('transport?.pause?.()'), body.indexOf('context?.transport?.pause?.()'))
  assert.ok(stopped > 0 && stopped < body.indexOf('setRollState'), 'the stop happens before the editor is mounted')
})

test('the hook module stays importable without a browser', () => {
  // It is loaded by node in this test, and by the bundle in the browser: no React,
  // no DOM, no host API.
  const source = readFileSync(join(root, 'src', 'client', 'clipbay', 'roll-hook.js'), 'utf8')
  assert.equal(/from 'react'|document\.|window\./.test(source), false, 'no react and no DOM in the contract module')
})

test('the plugin entry registers the roll, so the button appears in the real build', () => {
  // 这一行是生产接线的唯一开关：没有它，挂点保持空，界面上永远不会有「改谱」。
  const entry = readFileSync(join(root, 'src', 'client', 'index.js'), 'utf8')
  assert.match(entry, /import '\.\/clipbay\/roll\/register\.js'/, 'index.js imports the self-registering module')
  const register = readFileSync(join(root, 'src', 'client', 'clipbay', 'roll', 'register.js'), 'utf8')
  assert.match(register, /registerPianoRoll\(/, 'and that module does the registering')
})

test('applying a score re-reads the material index instead of reloading the project', () => {
  // 应用换的是片段指向的新素材；整工程 reload 会把刚做的编辑丢掉。
  const state = readFileSync(join(root, 'src', 'client', 'clipbay', 'state.js'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(state, /const refreshMaterials = useCallback/, 'useProject exposes a materials-only refresh')
  assert.match(state, /setMaterials\(data\.materials/, 'which replaces the list and nothing else')
  const panel = readFileSync(join(root, 'src', 'client', 'clipbay', 'panel.js'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(panel, /refreshMaterials,\n\s+onUndo/, 'the panel hands it to the timeline')
  assert.match(panel.slice(panel.indexOf('refreshMaterials,\n'), panel.indexOf('refreshMaterials,\n') + 40), /refreshMaterials,/, 'wired')
  const timeline = readFileSync(join(root, 'src', 'client', 'clipbay', 'timeline.js'), 'utf8')
  assert.match(timeline, /refreshMaterials,/, 'and the timeline puts it in the open context')
})

test('exporting asks about unapplied score drafts first', () => {
  const panel = readFileSync(join(root, 'src', 'client', 'clipbay', 'panel.js'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(panel, /unappliedRollDrafts/, 'the draft check is imported')
  const start = panel.indexOf('const startExport = useCallback')
  assert.ok(start > 0, 'the export entry point exists')
  const body = panel.slice(start, panel.indexOf('}, [root, projectId, rollDraftWarning, exporter])', start))
  assert.match(body, /const drafts = await unappliedRollDrafts\(root, projectId\)/, 'it asks the host for drafts')
  assert.match(body, /if \(drafts\.length > 0\)/, 'and stops to say so')
  assert.match(body, /setRollDraftWarning\(drafts\.length\)/, 'recording how many')
  assert.match(panel, /tr\('仍然导出', 'Export anyway'\)/, 'while still offering to export anyway')
  // The menu's 成品 button goes through it rather than straight to the exporter.
  assert.match(panel, /void startExport\(chosenFormat, \{ normalize: exportNormalize \}\)/, 'the menu uses it')
})

test('添加到对话 carries the note the roll published', () => {
  const panel = readFileSync(join(root, 'src', 'client', 'clipbay', 'panel.js'), 'utf8').replace(/\r\n/g, '\n')
  assert.match(panel, /const \[rollMention, setRollMention\] = useState\(null\)/, 'the payload is held')
  const start = panel.indexOf('const addToConversation = useCallback')
  const body = panel.slice(start, panel.indexOf('}, [project, selection, range, inputActions, draft, rollMention])', start))
  assert.match(body, /if \(rollMention && project && rollMention\.itemId\)/, 'it wins when present')
  assert.match(body, /noteName\(note\.midi\)/, 'the note name is carried')
  assert.match(body, /note\.lyric/, 'and the lyric')
  // Falls back to the clip mention when nothing was published.
  assert.match(body, /const mention = buildMention\(project, target\)/, 'the plain mention still works')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
