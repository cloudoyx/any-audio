// REAPER project export (.rpp).
//
// What is checked is the part that silently ruins a mix if it is wrong: the
// decibel-to-multiplier conversion, the three numbers that place a clip
// (position / length / source offset), how a name with spaces is quoted, and
// that a track renamed in the clip bay comes out with that same name. The file
// on disk is only asserted for shape — REAPER itself is the real verifier, and
// these are the fields it would refuse to read.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

const { buildRpp, dbToGain, rppString, newGuid, itemBlock, exportProjectRpp, zoomForDuration, projectDuration, ASSUMED_VIEWPORT_PX } =
  await import(`file:///${join(root, 'src/project/rpp-export.js').replace(/\\/g, '/')}`)

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error.message}`)
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function assertEqual(actual, expected, message) {
  if (actual !== expected) throw new Error(`${message} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

await test('a decibel value becomes the multiplier REAPER expects', async () => {
  assertEqual(dbToGain(0), 1, '0 dB must be unity')
  assert(Math.abs(dbToGain(-6) - 0.5011872336272722) < 1e-9, `-6 dB was ${dbToGain(-6)}`)
  assert(Math.abs(dbToGain(6) - 1.9952623149688795) < 1e-9, `+6 dB was ${dbToGain(6)}`)
  // A missing or nonsense value must fall back to unity, not to silence.
  assertEqual(dbToGain(undefined), 1, 'missing gain must be unity')
  assertEqual(dbToGain('nope'), 1, 'unreadable gain must be unity')
})

await test('a name with a space is quoted and cannot break its block', async () => {
  assertEqual(rppString('鼓点'), '鼓点', 'a name without spaces stays bare')
  assertEqual(rppString('悬疑 背景'), '"悬疑 背景"', 'a name with spaces is quoted')
  assertEqual(rppString('a "b" c'), '"a \'b\' c"', 'inner quotes must not terminate the field')
  assertEqual(rppString('a\nb'), '"a b"', 'a newline must not split the line')
  assertEqual(rppString(''), '', 'an empty name stays empty')
})

await test('a GUID is the braced upper-case form REAPER writes', async () => {
  const guid = newGuid()
  assert(/^\{[0-9A-F-]{36}\}$/.test(guid), `unexpected guid ${guid}`)
  assert(newGuid() !== newGuid(), 'two GUIDs must differ')
})

await test('a clip lands at its timeline position with the right length and offset', async () => {
  const lines = itemBlock(
    { startSec: 0.6, inSec: 1.5, outSec: 13.5, gainDb: -16, pan: -0.3, fadeInSec: 0, fadeOutSec: 0, label: '鼓点' },
    { file: 'materials/mat_x.wav' },
  ).join('\n')
  assert(/POSITION 0\.6$/m.test(lines), `position missing:\n${lines}`)
  assert(/LENGTH 12$/m.test(lines), `length must be outSec - inSec:\n${lines}`)
  assert(/SOFFS 1\.5$/m.test(lines), `source offset must be inSec:\n${lines}`)
  // 增益按数值比，不按字符串比：`10 ** (dB/20)` 的最后几位在不同 Node 版本上
  // 会差一个 ulp（本机 0.15848931924611134，CI 上是 ...132），写死字符串会在
  // 换机器时假红。
  const volpan = /VOLPAN (\S+) (\S+) 1 -1/.exec(lines)
  assert(volpan, `no VOLPAN line:\n${lines}`)
  assert(Math.abs(Number(volpan[1]) - dbToGain(-16)) < 1e-9, `gain wrong: ${volpan[1]}`)
  assertEqual(Number(volpan[2]), -0.3, `pan wrong: ${volpan[2]}`)
  assert(/FILE "\.\.\/materials\/mat_x\.wav"/.test(lines), `the source must be relative to the rpp:\n${lines}`)
})

await test('a fade carries its length in the field REAPER reads it from', async () => {
  // Field 1 is the curve type and field 2 is the length; there is no separate
  // "has a fade" flag, so a zero-second fade is simply a fade of zero length.
  const none = itemBlock({ startSec: 0, inSec: 0, outSec: 1, fadeInSec: 0, label: 'x' }, { file: 'a.wav' }).join('\n')
  assert(/FADEIN 1 0 0 1 0 0 0/.test(none), `a zero fade keeps the length field at 0:\n${none}`)
  const some = itemBlock({ startSec: 0, inSec: 0, outSec: 1, fadeInSec: 0.25, label: 'x' }, { file: 'a.wav' }).join('\n')
  assert(/FADEIN 1 0\.25 0 1 0 0 0/.test(some), `the length must sit in field 2:\n${some}`)
})

await test('a plain track carries no lane mode at all', async () => {
  // FREEMODE / FIXEDLANES / ITEMLANES / YPOS belong to REAPER 7's fixed item
  // lanes. A track without them is an ordinary single-lane track, which is
  // what the clip bay is; writing any of them turns on a lane the person then
  // has to turn off.
  const text = buildRpp(
    { name: 'p', tracks: [{ name: 't', items: [{ material: 'a', startSec: 0, inSec: 0, outSec: 1, label: 'x' }] }] },
    { lookup: () => 'materials/a.wav', sampleRate: 48000 },
  )
  for (const field of ['FREEMODE', 'FIXEDLANES', 'ITEMLANES', 'LANENAME', 'LANEREC', 'YPOS']) {
    assert(!new RegExp(`^\\s*${field} `, 'm').test(text), `${field} must not appear on a plain track`)
  }
})

await test('the opening zoom fits the whole project instead of an empty hour', async () => {
  // REAPER's ZOOM is pixels per second: 1 means a ~3000px window shows 50
  // minutes, which is what a too-small value looked like in the wild.
  const twelve = zoomForDuration(12)
  assert(twelve > 100, `a 12-second project must open close in, got ${twelve}`)
  const long = zoomForDuration(600)
  assert(long < twelve, 'a longer project must open further out')
  // The whole project has to fit, with room to spare but not an empty screen.
  const shown = ASSUMED_VIEWPORT_PX / twelve
  assert(shown >= 12, `the project must fit in the opening view, shows ${shown}s of 12s`)
  assert(shown <= 12 * 3, `a short project must not open on an empty screen, shows ${shown}s of 12s`)
  // Nothing to place yet must still open on something usable, not on 0 or NaN.
  const empty = zoomForDuration(0)
  assert(Number.isFinite(empty) && empty > 0, `an empty project still needs a sane zoom, got ${empty}`)
})

await test('project duration is the furthest clip end, not the last track length', async () => {
  assertEqual(projectDuration({ tracks: [] }), 0, 'no tracks means nothing to show')
  assertEqual(
    projectDuration({ tracks: [{ items: [{ startSec: 0, inSec: 0, outSec: 3 }] }, { items: [{ startSec: 10, inSec: 2, outSec: 5 }] }] }),
    13,
    'the clip that ends last decides the length',
  )
  assertEqual(projectDuration({ tracks: [{ items: [{ startSec: 4, inSec: 1, outSec: 1 }] }] }), 4, 'a zero-length clip still sits at its position')
})

await test('every track block is closed and carries its own id', async () => {
  const text = buildRpp(
    {
      name: 'p',
      sampleRate: 48000,
      tracks: [
        { name: '配音', items: [{ material: 'a', startSec: 0, inSec: 0, outSec: 1, label: 'x' }] },
        { name: '音乐', items: [] },
      ],
    },
    { lookup: () => 'materials/a.wav', sampleRate: 48000 },
  )
  const opens = (text.match(/^\s*<TRACK /gm) ?? []).length
  const closes = (text.match(/^\s*>\s*$/gm) ?? []).length
  assertEqual(opens, 2, 'two tracks must produce two TRACK blocks')
  assert(closes >= opens, `every block needs a closing > (opens ${opens}, closes ${closes})`)
  assert(/SAMPLERATE 48000 1 0/.test(text), 'the project sample rate must be written')
  assert(/NAME 配音/.test(text), 'a track keeps the name the clip bay gave it')
  assert(/NAME 音乐/.test(text), 'an empty track is still a track')
  assert(/"7\.56\/win64"/.test(text), 'the REAPER version marker stays as it is')
})

await test('a clip whose material is gone is skipped, not written broken', async () => {
  const text = buildRpp(
    { name: 'p', tracks: [{ name: 't', items: [{ material: 'missing', startSec: 0, outSec: 1 }] }] },
    { lookup: () => null, sampleRate: 48000 },
  )
  assert(!/<ITEM/.test(text), 'an unresolvable clip must not become an ITEM')
  assert(/<TRACK /.test(text), 'the track itself still exists')
})

await test('the export writes one file under rpp/ and replaces it next time', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'anyaudio-rpp-'))
  try {
    const projectId = 'prj_test'
    const project = { name: '测试 工程', tracks: [{ name: 't', items: [] }] }
    const first = await exportProjectRpp({ workspaceRoot: dir, projectId, project, lookup: () => null })
    // The name follows the project's own name the way the MIDI export does:
    // `safeName` only squeezes runs of whitespace, it does not rewrite spaces.
    assertEqual(first.file, 'rpp/测试 工程.rpp', 'the file name follows the project name')
    assert(!/[\u0000-\u001f<>:"/\\|?*]/.test(first.file.replace(/^rpp\//, '')), 'the name must carry no characters a filesystem refuses')
    const text = await readFile(join(dir, '.anyaudio/projects', projectId, first.file), 'utf8')
    assert(/^<REAPER_PROJECT 0\.1 /.test(text), 'the first line must open the project')
    assert(/\n>\n$/.test(text), 'the project must be closed at the end')
    const second = await exportProjectRpp({ workspaceRoot: dir, projectId, project: { ...project, name: '测试 工程' }, lookup: () => null })
    assertEqual(second.file, first.file, 'the same project writes the same file, not a copy')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
