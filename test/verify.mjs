#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { compileScore, parsePitch } from '../src/audio/score.js'
import { buildTrackMidi, exportProjectMidi } from '../src/audio/midi-export.js'
import { vst3NoteEvents } from '../src/tools/music.js'
import { encodeWav, parseWav, peakOf, rmsOf, toDb } from '../src/audio/wav.js'
import { synthesizeSfx } from '../src/audio/sfx.js'
import { muxVideo } from '../src/audio/mux.js'
import { planOffset, pickProgram } from '../src/audio/banks.js'
import { categoryOfProgram, fontScore, rankFonts } from '../src/audio/scoring.js'
import { registerAllTools } from '../src/tools/index.js'
import { findFfmpeg, runFfmpeg } from '../src/tools/shared.js'
import { projectDir } from '../src/project/paths.js'
import { BasicMIDI } from 'spessasynth_core'

const repoRoot = resolve('.')
const anyaudioDir = join(repoRoot, '.anyaudio')
const hadAnyAudioDir = existsSync(anyaudioDir)
const tmpDir = join(anyaudioDir, 'test-tmp')
// Generating tools stage their output in `.anyaudio/out` and put material into
// `.anyaudio/projects` (improvement 01 / I-10), both outside `test-tmp`. Record
// what was already there so the run can put the tree back exactly as it found
// it instead of leaving dozens of scratch projects behind.
const outDirPath = join(anyaudioDir, 'out')
const projectsDirPath = join(anyaudioDir, 'projects')
async function listing(path) {
  return new Set(await readdir(path).catch(() => []))
}
const preexistingOut = await listing(outDirPath)
const preexistingProjects = await listing(projectsDirPath)
// The font bookkeeping lives in a machine-wide state file, and the config file
// sits next to it by default: point both at the scratch folder before anything
// reads them, or a test that deletes a font would rewrite the user's own state.
const realStatePath = join(homedir(), '.dsh', 'anyaudio', 'state.json')
async function snapshot(path) {
  try {
    const info = await stat(path)
    return { mtimeMs: info.mtimeMs, content: await readFile(path, 'utf8') }
  } catch {
    return null
  }
}
const realStateBefore = await snapshot(realStatePath)
process.env.ANYAUDIO_STATE = join(tmpDir, 'state.json')
process.env.ANYAUDIO_CONFIG = join(tmpDir, 'config.json')
const exec = { agent: { workspaceRoot: repoRoot } }
const tools = new Map()
registerAllTools({
  tools: { register: (definition) => tools.set(definition.name, definition) },
  logger: { info: () => {} },
  get: () => undefined,
}, () => {}, { switches: false })
const { createProject, readProject } = await import('../src/project/store.js')

/** A project holding one score snapshot; `materials` stems share it, the way a
 *  stems render freezes the same score onto every stem. */
async function midiProject(name, score, materials = 1) {
  const project = await createProject(repoRoot, { name })
  const dir = projectDir(repoRoot, project.id)
  await mkdir(join(dir, 'sources'), { recursive: true })
  await writeFile(join(dir, 'sources', 'm1.score.json'), JSON.stringify(score), 'utf8')
  const rows = []
  for (let index = 1; index <= materials; index++) {
    rows.push({
      id: `m${index}`,
      file: `materials/m${index}.wav`,
      durationSec: 2,
      kind: index === 1 ? 'music' : 'music-stem',
      source: { kind: 'generated', snapshot: 'sources/m1.score.json' },
    })
  }
  await writeFile(join(dir, 'materials', 'index.json'), JSON.stringify({ materials: rows }), 'utf8')
  return { project, dir }
}

/** Read a written .mid back, so the assertions talk about the file, not the model. */
async function readMidi(path) {
  const bytes = await readFile(path)
  return BasicMIDI.fromArrayBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
}

// Improvement 01 / I-10: the three generating tools refuse to run without a
// project, because audio a person cannot adjust is the failure this suite is
// guarding against. Each call gets a fresh project, so the 20-track limit never
// leaks between tests.
let attachProjectSeq = 0
async function freshAttach() {
  attachProjectSeq++
  const project = await createProject(repoRoot, { name: `verify-attach-${attachProjectSeq}` })
  return project.id
}

let passed = 0
let failed = 0

async function test(name, run) {
  try {
    await run()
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

function near(actual, expected, tolerance, message) {
  assert(Math.abs(actual - expected) <= tolerance, `${message}: expected ${expected} ±${tolerance}, got ${actual}`)
}

// The host validates every tool result against the declared output schema and
// throws away the whole value when it does not match (ToolOutputError), so a
// schema that disagrees with the real return type silently breaks a tool for
// every caller. Mirror the host's subset here and check real returns.
function typeOf(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

function schemaProblems(schema, value, path = 'value') {
  const problems = []
  if (!schema || typeof schema !== 'object') return problems
  if (Array.isArray(schema.anyOf)) {
    if (!schema.anyOf.some((option) => schemaProblems(option, value, path).length === 0)) {
      problems.push(`${path} matches none of anyOf`)
    }
    return problems
  }
  if (schema.type) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type]
    const actual = typeOf(value)
    const ok = allowed.some((type) => type === actual || (type === 'integer' && Number.isInteger(value)) || (type === 'number' && actual === 'number'))
    if (!ok) return [`"${path}" must be a ${allowed.join('/')}`]
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) problems.push(`${path} is not one of the enum`)
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, index) => problems.push(...schemaProblems(schema.items, item, `${path}[${index}]`)))
  }
  if (typeOf(value) === 'object') {
    for (const key of schema.required ?? []) if (!(key in value)) problems.push(`"${path}.${key}" is required`)
    if (schema.properties) {
      for (const [key, child] of Object.entries(schema.properties)) {
        if (!(key in value)) continue
        problems.push(...schemaProblems(child, value[key], `${path}.${key}`))
      }
    }
  }
  return problems
}

function assertMatchesOutputSchema(definition, value) {
  const problems = schemaProblems(definition.output?.schema, value)
  assert(problems.length === 0, `${definition.name} output violates its own schema: ${problems.join('; ')}`)
}

function windowRms(channels, sampleRate, startSec, endSec) {
  const start = Math.floor(startSec * sampleRate)
  const end = Math.min(channels[0].length, Math.floor(endSec * sampleRate))
  let sum = 0
  for (let i = start; i < end; i++) sum += channels[0][i] * channels[0][i] + channels[1][i] * channels[1][i]
  return Math.sqrt(sum / Math.max(1, (end - start) * 2))
}

async function writeWav(path, channels, sampleRate = 48000) {
  await writeFile(path, encodeWav({ sampleRate, channels, bitDepth: 16 }))
  return path
}

function tone(seconds, sampleRate, { from = 0, to = seconds, frequency = 220, amplitude = 0.4 } = {}) {
  const frames = Math.ceil(seconds * sampleRate)
  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  for (let i = Math.floor(from * sampleRate); i < Math.min(frames, Math.floor(to * sampleRate)); i++) {
    const value = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * amplitude
    left[i] = value
    right[i] = value * 0.96
  }
  return [left, right]
}

await mkdir(tmpDir, { recursive: true })

await test('WAV 16-bit roundtrip keeps rate, channels and length', async () => {
  const sampleRate = 44100
  const frames = 22050
  const sine = new Float32Array(frames)
  for (let i = 0; i < frames; i++) sine[i] = Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 0.5
  const parsed = parseWav(encodeWav({ sampleRate, channels: [sine, sine], bitDepth: 16 }))
  assert(parsed.sampleRate === sampleRate, 'sample rate changed')
  assert(parsed.channels.length === 2, 'channel count changed')
  near(parsed.durationSec, 0.5, 0.001, 'duration')
  near(peakOf(parsed.channels), 0.5, 0.01, 'peak')
})

await test('WAV float32 roundtrip keeps precision', async () => {
  const left = Float32Array.from([0.1, -0.25, 0.75, 0])
  const parsed = parseWav(encodeWav({ sampleRate: 48000, channels: [left, left], bitDepth: 32 }))
  for (let i = 0; i < left.length; i++) near(parsed.channels[0][i], left[i], 1e-6, `sample ${i}`)
})

await test('parsePitch understands names and MIDI numbers', async () => {
  assert(parsePitch('A4') === 69, 'A4 should be 69')
  assert(parsePitch('D3') === 50, 'D3 should be 50')
  assert(parsePitch('F#4') === 66, 'F#4 should be 66')
  assert(parsePitch('Bb2') === 46, 'Bb2 should be 46')
  assert(parsePitch(60) === 60, 'MIDI 60')
  let threw = false
  try {
    parsePitch('H2')
  } catch {
    threw = true
  }
  assert(threw, 'invalid pitch name should throw')
})

await test('compileScore builds timed events, chords, humanise and automation', async () => {
  const compiled = compileScore(
    {
      tracks: [
        {
          name: 'lead',
          instrument: 'koto',
          humanize: { timingMs: 6, velocity: 4, seed: 3 },
          notes: [
            [0, 1, 'D4', 80],
            [1, 2, ['D3', 'A3'], 90],
            { t: 2.5, d: 1, p: 'F#4', v: 110 },
          ],
        },
      ],
      automation: [{ track: 'lead', controller: 'volume', points: [[0, 100], [4, 40]] }],
    },
    { sampleRate: 48000 },
  )
  assert(compiled.tracks.length === 1, 'one track')
  const on = compiled.tracks[0].events.filter((event) => event.type === 'on')
  const off = compiled.tracks[0].events.filter((event) => event.type === 'off')
  assert(on.length === 4, `expected 4 note-ons (3 notes + 1 chord extra), got ${on.length}`)
  assert(off.length === 4, `expected 4 note-offs, got ${off.length}`)
  const ccs = compiled.tracks[0].events.filter((event) => event.type === 'cc' && event.controller === 7)
  assert(ccs.length >= 40, `automation should interpolate volume CC7 points, got ${ccs.length}`)
  assert(compiled.tracks[0].endSec >= 3.48, `track end should cover the last note (got ${compiled.tracks[0].endSec.toFixed(3)})`)
})

await test('compileScore rejects impossible pitches with a clear message', async () => {
  let message = ''
  try {
    compileScore({ tracks: [{ name: 'x', instrument: 'koto', notes: [[0, 1, 'C99']] }] })
  } catch (error) {
    message = error.message
  }
  assert(message.includes('pitch'), `error should mention pitch, got "${message}"`)
})

await test('automation written in dB is clamped and says so', async () => {
  // CC values are 0..127. Writing dB here is easy to do (gainDb on the same
  // track takes dB) and the clamp turns every negative into 0, which is
  // silence: one real project shipped a warm pad that was zero for 64 seconds.
  // It has to be reported, not applied quietly.
  const compiled = compileScore({
    tracks: [{ name: 'pad', instrument: 'choir', gainDb: -20, notes: [[0, 2, 60, 80]] }],
    automation: [{ track: 'pad', controller: 'volume', points: [[0, -26], [4, -20]] }],
  })
  const ccs = compiled.tracks[0].events.filter((event) => event.type === 'cc' && event.controller === 7)
  assert(ccs.some((event) => event.value === 0), 'a negative point still clamps to 0')
  const warning = compiled.warnings.find((entry) => entry.includes('automation for "pad"'))
  assert(warning, `clamping must warn, got ${JSON.stringify(compiled.warnings)}`)
  assert(warning.includes('0..127'), 'the warning must name the real range')
  assert(warning.includes('not dB'), 'the warning must say the values are not dB')
  assert(warning.includes('-26'), 'the warning must quote the offending value')
})

await test('automation inside 0..127 stays silent about clamping', async () => {
  const compiled = compileScore({
    tracks: [{ name: 'pad', instrument: 'choir', notes: [[0, 2, 60, 80]] }],
    automation: [{ track: 'pad', controller: 'volume', points: [[0, 100], [4, 40]] }],
  })
  assert(!compiled.warnings.some((entry) => entry.includes('automation')), `a valid curve must not warn, got ${JSON.stringify(compiled.warnings)}`)
})

await test('expr becomes one continuous CC11 curve that arrives when the note ends', async () => {
  const compiled = compileScore({
    tracks: [{
      name: 'cello',
      instrument: 'cello',
      notes: [
        { t: 0, d: 2, p: 'D3', v: 88 },
        { t: 2, d: 4, p: 'F3', v: 88, expr: 40 },
      ],
    }],
  })
  const cc = compiled.tracks[0].events.filter((event) => event.type === 'cc' && event.controller === 11)
  assert(cc.length >= 100, `the curve must be sampled, got ${cc.length} events`)
  assert(cc[0].t === 0 && cc[0].value === 127, `it starts unattenuated at 0 (${JSON.stringify(cc[0])})`)
  const last = cc[cc.length - 1]
  assert(Math.abs(last.t - 6) < 1e-6 && last.value === 40, `it arrives at the mark when the note ends (${JSON.stringify(last)})`)
  const between = cc.filter((event) => event.t > 3 && event.t < 5)
  assert(between.every((event) => event.value > 40 && event.value < 127), 'the curve moves steadily, never jumps back to the top')
  const mono = cc.every((event, index) => index === 0 || event.value <= cc[index - 1].value)
  assert(mono, 'one mark means one fall, not a sawtooth per note')
})

await test('a score without expr sends no CC11 at all', async () => {
  const compiled = compileScore({ tracks: [{ name: 'pad', instrument: 'choir', notes: [[0, 2, 60, 80]] }] })
  assert(
    !compiled.tracks[0].events.some((event) => event.controller === 11),
    'no expr means no CC11 — scores without phrasing render exactly as before',
  )
})

await test('two marks on the same instant take the weaker one', async () => {
  const compiled = compileScore({
    tracks: [{
      name: 'split',
      instrument: 'cello',
      notes: [
        { t: 0, d: 1, p: 'D3', v: 88, expr: 100 },
        { t: 0.5, d: 0.5, p: 'A3', v: 88, expr: 30 },
      ],
    }],
  })
  const atOne = compiled.tracks[0].events.filter((event) => event.controller === 11 && Math.abs(event.t - 1) < 1e-6)
  assert(atOne.length === 1 && atOne[0].value === 30, `the weaker mark wins (${JSON.stringify(atOne)})`)
})

await test('an out-of-range expr is clamped and reported', async () => {
  const compiled = compileScore({
    tracks: [{ name: 'lead', instrument: 'violin', notes: [{ t: 0, d: 1, p: 'D4', v: 88, expr: 200 }] }],
  })
  const warning = compiled.warnings.find((entry) => entry.includes('expr'))
  assert(warning && warning.includes('0..127'), `clamping must warn, got ${JSON.stringify(compiled.warnings)}`)
})

await test('MIDI export writes one file per instrument track, with notes and CC11', async () => {
  const score = {
    title: '小样',
    tracks: [
      { name: '大提琴', instrument: 'cello', notes: [{ t: 0, d: 2, p: 'D3', v: 90, expr: 60 }] },
      { name: '鼓', drums: true, notes: [[0, 0.5, 'kick', 100]] },
    ],
  }
  // A stems render freezes the same score onto every stem's snapshot: one score.
  const { project, dir } = await midiProject('verify-midi-export', score, 2)
  const result = await exportProjectMidi({ workspaceRoot: repoRoot, projectId: project.id })
  assert(result.files.length === 2, `one file per instrument track, got ${result.files.length} (${result.files.join(', ')})`)
  assert(result.files.every((file) => file.startsWith('midi/')), `files land under midi/ (${result.files.join(', ')})`)
  assert(result.files[0].endsWith('/大提琴.mid'), `the file is named after its track (${result.files[0]})`)

  const parsed = await readMidi(join(dir, result.files[0]))
  assert(parsed.format === 0 && parsed.timeDivision === 480, `format 0 at 480 ppq, got ${parsed.format}/${parsed.timeDivision}`)
  const events = parsed.tracks.flatMap((track) => track.events)
  const on = events.filter((event) => (event.statusByte & 0xf0) === 0x90)
  const off = events.filter((event) => (event.statusByte & 0xf0) === 0x80)
  const cc11 = events.filter((event) => (event.statusByte & 0xf0) === 0xb0 && event.data[0] === 11)
  assert(on.length === 1 && off.length === 1, `one note on and off, got ${on.length}/${off.length}`)
  assert(on[0].data[0] === 50 && on[0].data[1] === 90 && on[0].ticks === 0, `the note keeps its pitch, velocity and start (${JSON.stringify({ note: on[0].data[0], vel: on[0].data[1], tick: on[0].ticks })})`)
  assert(cc11.length > 30, `the expression curve is in the file, got ${cc11.length} CC11 events`)
  assert(cc11[cc11.length - 1].data[1] === 60 && cc11[cc11.length - 1].ticks === 1920, 'the curve ends at the note end (2 s = 1920 ticks at 120 BPM)')
  assert(events.every((event) => !((event.statusByte & 0xf0) === 0xb0 && [7, 10, 91, 93].includes(event.data[0]))), 'mix CCs stay out of the file')

  const drumMidi = await readMidi(join(dir, result.files[1]))
  const drumOn = drumMidi.tracks.flatMap((track) => track.events).find((event) => (event.statusByte & 0xf0) === 0x90)
  assert((drumOn.statusByte & 0x0f) === 9, `a drum track keeps channel 10 (${drumOn.statusByte & 0x0f})`)

  const again = await exportProjectMidi({ workspaceRoot: repoRoot, projectId: project.id })
  const folder = again.files[0].split('/')[1]
  const written = await readdir(join(dir, 'midi', folder))
  assert(written.length === 2, `a second click replaces instead of piling up, got ${written.length} files`)
})

await test('two tracks with one name get distinct MIDI files', async () => {
  const score = {
    title: '同名',
    tracks: [
      { name: 'lead', instrument: 'violin', notes: [[0, 1, 'D4', 80]] },
      { name: 'lead', instrument: 'cello', notes: [[0, 1, 'D3', 80]] },
    ],
  }
  const { project } = await midiProject('verify-midi-names', score)
  const result = await exportProjectMidi({ workspaceRoot: repoRoot, projectId: project.id })
  assert(result.files.length === 2, `both tracks export, got ${result.files.length}`)
  assert(result.files.some((file) => file.endsWith('/lead.mid')), `first keeps the plain name (${result.files.join(', ')})`)
  assert(result.files.some((file) => file.endsWith('/lead-2.mid')), `the second is suffixed (${result.files.join(', ')})`)
})

await test('MIDI events at the same tick put the controller before the note', async () => {
  const compiled = compileScore({
    tracks: [{ name: 'lead', instrument: 'violin', notes: [{ t: 0, d: 1, p: 'D4', v: 88, expr: 60 }] }],
  })
  const bytes = buildTrackMidi(compiled.tracks[0])
  const parsed = BasicMIDI.fromArrayBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))
  const voice = parsed.tracks[0].events.find((event) => (event.statusByte & 0xf0) === 0xb0 || (event.statusByte & 0xf0) === 0x90)
  assert(voice && (voice.statusByte & 0xf0) === 0xb0 && voice.data[0] === 11, `the curve comes first, got ${JSON.stringify(voice?.statusByte)}`)
})

await test('VST3 wiring hands over CC11 only, clamped inside the render length', async () => {
  const compiled = compileScore({
    tracks: [{
      name: 'lead',
      instrument: 'violin',
      pan: 0.3,
      reverb: 0.5,
      notes: [{ t: 0, d: 4, p: 'D4', v: 88, expr: 30 }],
    }],
  })
  const track = compiled.tracks[0]
  // The note ends exactly on the render length, so the curve's last point sits on it.
  const events = vst3NoteEvents(track, 4)
  assert(events.ccs.length > 50, `the curve is handed to the sidecar (${events.ccs.length})`)
  assert(events.ccs.every((cc) => cc.controller === 11), 'only the expression controller is handed over')
  assert(events.ccs.every((cc) => cc.t < 4), `no controller at or past the render length (max ${Math.max(...events.ccs.map((cc) => cc.t)).toFixed(3)})`)
  assert(events.ccs[events.ccs.length - 1].value === 30, 'the curve still arrives at the mark')
  assert(!events.ccs.some((cc) => [7, 10, 91, 93].includes(cc.controller)), 'mix CCs stay in the audio path')
})

await test('expr plus an expression automation curve is reported, not silently mixed', async () => {
  const compiled = compileScore({
    tracks: [{ name: 'pad', instrument: 'choir', notes: [{ t: 0, d: 2, p: 'C4', v: 80, expr: 60 }] }],
    automation: [{ track: 'pad', controller: 'expression', points: [[0, 127], [2, 60]] }],
  })
  assert(
    compiled.warnings.some((entry) => entry.includes('both drive CC11')),
    `expected the double-drive warning, got ${JSON.stringify(compiled.warnings)}`,
  )
})

await test('MIDI export on a project with no score writes nothing and says so', async () => {
  const project = await createProject(repoRoot, { name: 'verify-midi-none' })
  const result = await exportProjectMidi({ workspaceRoot: repoRoot, projectId: project.id })
  assert(result.files.length === 0, `nothing to export, got ${result.files.length}`)
  assert(result.dir === null, 'no folder is created for a project without scores')
})

await test('automation naming an unknown track lists what the score has', async () => {
  let message = ''
  try {
    compileScore({
      tracks: [
        { name: '卡林巴旋律', instrument: 'kalimba', notes: [[0, 1, 60, 80]] },
        { name: '贝斯', instrument: 'bass', notes: [[0, 1, 40, 80]] },
      ],
      // The real mistake: the track's index, not its name.
      automation: [{ track: 2, controller: 'volume', points: [[0, 90]] }],
    })
  } catch (error) {
    message = error.message
  }
  assert(message.includes('unknown track "2"'), `should name the bad value, got "${message}"`)
  assert(message.includes('卡林巴旋律') && message.includes('贝斯'), `should list the available tracks, got "${message}"`)
  assert(message.includes('not its index'), 'should name the index-versus-name confusion')
})

await test('drum tracks accept drum-kit names as pitches', async () => {
  const compiled = compileScore({
    tracks: [{ name: 'perc', instrument: 'drums', drums: true, notes: [[0, 0.2, 'kick'], [0.5, 0.2, 'taiko'], [1, 0.2, 'gong']] }],
  })
  const pitches = compiled.tracks[0].notes.map((note) => note.midi)
  assert(pitches.length === 3, `expected 3 drum notes, got ${pitches.length}`)
  assert(pitches[0] === 36 && pitches[1] === 41 && pitches[2] === 52, `unexpected drum pitches ${pitches.join(',')}`)
})

// The engine tests need a general-purpose bank: a single-instrument bank (an
// electric guitar, say) sorts first by file name and has no koto or cello, so
// picking fonts[0] would compare two fallbacks. Prefer the default bank.
const fontList = (await tools.get('anyaudio_sources').execute({ action: 'list' }, exec)).fonts
const font = fontList.find((item) => item.default) ?? fontList[0]
assert(font, 'a SoundFont must be installed for the engine tests (run node scripts/fetch-font.mjs)')

await test('per-track gainDb is the real relative level of each track', async () => {
  const levels = async (gains) => {
    const result = await tools.get('anyaudio_music').execute(
      {
        projectId: await freshAttach(),
        score: {
          tracks: gains.map((gainDb, index) => ({
            name: `t${index}`,
            instrument: 'strings',
            source: font.id,
            gainDb,
            reverb: 0,
            notes: [[0.2, 0.8, 'C4', 100], [0.2, 0.9, 'G4', 100]],
          })),
        },
        durationSec: 1.5,
        peakDb: null,
        analyze: true,
        output: `.anyaudio/test-tmp/gain-${gains.join('_').replace(/-/g, 'm')}.wav`,
      },
      exec,
    )
    const loudest = Math.max(...result.tracks.map((track) => track.rmsDb))
    return result.tracks.map((track) => track.rmsDb - loudest)
  }
  const pair = await levels([0, -6])
  near(pair[1], -6, 0.6, 'gainDb 0 vs -6 should be 6 dB apart')
  const positive = await levels([3, -2])
  near(positive[1], -5, 0.6, 'gainDb +3 vs -2 should be 5 dB apart')
  assert(positive[0] > -0.1, `the loudest track must sit at the top of the range, got ${positive[0].toFixed(2)}`)
  const single = await levels([0])
  near(single[0], 0, 0.001, 'a single track is the reference')
  const three = await levels([0, -3, -16])
  near(three[1], -3, 0.6, 'second track of [0,-3,-16]')
  near(three[2], -16, 0.8, 'third track of [0,-3,-16]')
})

await test('expr really turns a sustained note down in the render', async () => {
  // The event list is not the feature: what matters is that the SoundFont
  // synthesiser applies the curve to a note that is already sounding.
  const tailRatio = async (expr) => {
    const result = await tools.get('anyaudio_music').execute(
      {
        projectId: await freshAttach(),
        score: {
          tracks: [{
            name: 'cello',
            instrument: 'strings',
            source: font.id,
            reverb: 0,
            notes: [expr === undefined ? [0.2, 3, 'C4', 100] : { t: 0.2, d: 3, p: 'C4', v: 100, expr }],
          }],
        },
        durationSec: 3.6,
        peakDb: null,
        output: `.anyaudio/test-tmp/expr-${expr ?? 'none'}.wav`,
      },
      exec,
    )
    const channels = parseWav(await readFile(result.absolutePath)).channels
    const rmsOf = (fromSec, toSec) => {
      const from = Math.max(0, Math.floor(fromSec * 48000))
      const to = Math.min(channels[0].length, Math.floor(toSec * 48000))
      let sum = 0
      for (let i = from; i < to; i++) sum += channels[0][i] ** 2
      return Math.sqrt(sum / Math.max(1, to - from))
    }
    return rmsOf(2.2, 3.0) / Math.max(1e-9, rmsOf(0.4, 1.2))
  }
  const plain = await tailRatio(undefined)
  assert(plain > 0.6, `a note without expr keeps its level (tail/head ${plain.toFixed(2)})`)
  const shaped = await tailRatio(0)
  assert(shaped < plain * 0.3, `expr:0 must turn the note down audibly (tail/head ${shaped.toFixed(3)} vs ${plain.toFixed(3)})`)
})

await test('the font library is one shared directory, not per project', async () => {
  const { fontSearchDirs, userFontDir, listFonts } = await import('../src/audio/fonts.js')
  const dirs = fontSearchDirs()
  assert(dirs.includes(userFontDir()), 'the shared library must be searched')
  assert(dirs.every((dir) => !dir.includes('.anyaudio')), `no project-level font folder may be scanned, got ${dirs.join(' | ')}`)
  const first = await listFonts()
  const second = await listFonts()
  assert(JSON.stringify(first.map((entry) => entry.path)) === JSON.stringify(second.map((entry) => entry.path)), 'listing must not depend on the caller')
})

await test('deleting a font cannot escape the shared library', async () => {
  const { deleteFont } = await import('../src/audio/font-state.js')
  const libraryDir = join(tmpDir, 'font-library')
  const outsideDir = join(tmpDir, 'font-outside')
  await mkdir(libraryDir, { recursive: true })
  await mkdir(outsideDir, { recursive: true })
  const inside = join(libraryDir, 'allowed.sf2')
  const outside = join(outsideDir, 'secret.sf2')
  await writeFile(inside, 'allowed')
  await writeFile(outside, 'secret')

  const ok = await deleteFont(inside, { dirs: [libraryDir] })
  assert(ok.deleted.toLowerCase().endsWith('allowed.sf2'), `a file inside the library must be deletable, got ${JSON.stringify(ok)}`)

  await writeFile(join(outsideDir, 'dd.sf2'), 'secret')
  let message = ''
  try {
    await deleteFont(join(libraryDir, '..', 'font-outside', 'dd.sf2'), { dirs: [libraryDir] })
  } catch (error) {
    message = error.message
  }
  assert(/refusing/i.test(message), `".." must be refused, got "${message}"`)
  assert(existsSync(join(outsideDir, 'dd.sf2')), 'a refused ".." path must not delete anything')

  // A junction (the Windows equivalent of a symlink that needs no admin) that
  // points outside the library must be refused as well.
  const link = join(libraryDir, 'escape')
  let linked = true
  try {
    await symlink(outsideDir, link, 'junction')
  } catch {
    linked = false
  }
  if (linked) {
    let linkMessage = ''
    try {
      await deleteFont(join(link, 'dd.sf2'), { dirs: [libraryDir] })
    } catch (error) {
      linkMessage = error.message
    }
    assert(/refusing/i.test(linkMessage), `a link pointing outside must be refused, got "${linkMessage}"`)
    assert(existsSync(join(outsideDir, 'dd.sf2')), 'a refused link must not delete anything')
  }
})

await test('sources action "use" really persists the default bank', async () => {
  const { readConfig } = await import('../src/config.js')
  const general = (await tools.get('anyaudio_sources').execute({ action: 'list' }, exec)).fonts.find((entry) => entry.id === 'generaluser') ?? font
  const previous = process.env.ANYAUDIO_CONFIG
  const configPath = join(tmpDir, 'use-config.json')
  process.env.ANYAUDIO_CONFIG = configPath
  try {
    const before = (await readConfig()).config.music.font
    const used = await tools.get('anyaudio_sources').execute({ action: 'use', font: general.name }, exec)
    assert(used.ok === true, 'use must succeed')
    const after = (await readConfig()).config.music.font
    assert(after && after !== before, `config.music.font must change, was "${before}", now "${after}"`)
    // Drum kits are the one thing that still comes from the configured default
    // bank (every melodic track names its own source), so a drum track is what
    // proves "use" reached the renderer.
    const rendered = await tools.get('anyaudio_music').execute(
      {
        projectId: await freshAttach(),
        score: { tracks: [{ name: 'a', instrument: 'drums', drums: true, source: general.id, notes: [[0, 0.3, 'kick'], [0.4, 0.3, 'snare']] }] },
        durationSec: 1,
        output: '.anyaudio/test-tmp/use-default.wav',
      },
      exec,
    )
    assert(rendered.font && rendered.font.toLowerCase().endsWith(general.name.toLowerCase()), `the render must use the new default, got ${rendered.font}`)
  } finally {
    if (previous === undefined) delete process.env.ANYAUDIO_CONFIG
    else process.env.ANYAUDIO_CONFIG = previous
  }
})

await test('render produces audio with the requested exact duration', async () => {
  const result = await tools.get('anyaudio_music').execute(
    {
      projectId: await freshAttach(),
      score: { tracks: [{ name: 'lead', instrument: 'koto', source: font.id, notes: [[0, 1, 'D4', 80], [1, 1, 'A4', 90]] }] },
      durationSec: 2,
      output: '.anyaudio/test-tmp/render-exact.wav',
    },
    exec,
  )
  near(result.durationSec, 2, 0.001, 'duration')
  const wav = parseWav(await readFile(result.absolutePath))
  near(wav.durationSec, 2, 0.001, 'file duration')
  assert(wav.channels.length === 2, 'stereo output')
  assert(result.peakDb <= -2.9 && result.peakDb >= -3.1, `peak should be normalised to -3 dBFS, got ${result.peakDb}`)
})

await test('different instruments produce audibly different spectra', async () => {
  const render = async (instrument, file) => {
    const result = await tools.get('anyaudio_music').execute(
      { projectId: await freshAttach(), score: { tracks: [{ name: 'a', instrument, source: font.id, notes: [[0, 1.2, 'D4', 90]] }] }, durationSec: 1.5, output: file },
      exec,
    )
    return parseWav(await readFile(result.absolutePath))
  }
  const koto = await render('koto', '.anyaudio/test-tmp/koto.wav')
  const cello = await render('cello', '.anyaudio/test-tmp/cello.wav')
  const kotoRms = rmsOf(koto.channels)
  const celloRms = rmsOf(cello.channels)
  assert(kotoRms > 0.001 && celloRms > 0.001, 'both instruments must produce sound')
  let difference = 0
  let energy = 0
  for (let i = 0; i < koto.channels[0].length; i += 7) {
    difference += Math.abs(koto.channels[0][i] - cello.channels[0][i])
    energy += Math.abs(koto.channels[0][i])
  }
  assert(difference / energy > 0.2, `koto and cello should differ (relative difference ${(difference / energy).toFixed(2)})`)
})

await test('velocity controls loudness (dynamic response)', async () => {
  const render = async (velocity, file) => {
    const result = await tools.get('anyaudio_music').execute(
      { projectId: await freshAttach(), score: { tracks: [{ name: 'a', instrument: 'piano', source: font.id, notes: [[0, 1, 'C4', velocity]] }] }, durationSec: 1.2, peakDb: null, output: file },
      exec,
    )
    return parseWav(await readFile(result.absolutePath))
  }
  const soft = await render(30, '.anyaudio/test-tmp/vel-soft.wav')
  const loud = await render(120, '.anyaudio/test-tmp/vel-loud.wav')
  const ratio = toDb(rmsOf(loud.channels) / Math.max(1e-9, rmsOf(soft.channels)))
  assert(ratio > 8, `velocity 120 should be much louder than 30, measured ${ratio.toFixed(1)} dB`)
})

await test('sfx renderer is deterministic', async () => {
  const a = synthesizeSfx({ type: 'wind', durationSec: 1.5, sampleRate: 48000, params: { intensity: 0.6 }, seed: 42 })
  const b = synthesizeSfx({ type: 'wind', durationSec: 1.5, sampleRate: 48000, params: { intensity: 0.6 }, seed: 42 })
  assert(a[0].length === b[0].length && a[0].length === 72000, 'expected 1.5s at 48kHz')
  let maxDiff = 0
  for (let i = 0; i < a[0].length; i++) maxDiff = Math.max(maxDiff, Math.abs(a[0][i] - b[0][i]))
  assert(maxDiff === 0, `same seed must give identical audio, max difference ${maxDiff}`)
  // A different seed has to give different audio, or "deterministic" would also
  // be satisfied by a generator that ignores its seed entirely.
  const c = synthesizeSfx({ type: 'wind', durationSec: 1.5, sampleRate: 48000, params: { intensity: 0.6 }, seed: 43 })
  let different = 0
  for (let i = 0; i < a[0].length; i += 97) different = Math.max(different, Math.abs(a[0][i] - c[0][i]))
  assert(different > 1e-6, 'a different seed must give different audio')
})

await test('a failed mux reports the failure instead of claiming success', async () => {
  const sampleRate = 48000
  const path = await writeWav(join(tmpDir, 'mux-source.wav'), tone(2, sampleRate, { amplitude: 0.2 }), sampleRate)
  await writeFile(join(tmpDir, 'fake.mp4'), Buffer.from('not a real video'))
  const result = await muxVideo(join(tmpDir, 'fake.mp4'), path, join(tmpDir, 'mux-out.mp4'), { audioDurationSec: 2 })
  assert(result.ok === false, 'mux should report failure')
  assert(typeof result.error === 'string' && result.error.length > 0, 'the mux error must be explained')
})

await test('muxing keeps the video length when the audio is shorter or longer', async () => {
  const ffmpeg = findFfmpeg()
  if (!ffmpeg) return
  const sampleRate = 48000
  const videoPath = join(tmpDir, 'five-seconds.mp4')
  await runFfmpeg(ffmpeg.command, ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10:duration=5', '-pix_fmt', 'yuv420p', videoPath])
  const short = await writeWav(join(tmpDir, 'short.wav'), tone(2, sampleRate, { amplitude: 0.2 }), sampleRate)
  const nearlyEqual = await writeWav(join(tmpDir, 'near.wav'), tone(4.8, sampleRate, { amplitude: 0.2 }), sampleRate)
  const long = await writeWav(join(tmpDir, 'long.wav'), tone(8, sampleRate, { amplitude: 0.2 }), sampleRate)

  const nearly = await muxVideo(videoPath, nearlyEqual, join(tmpDir, 'mux-near.mp4'), { audioDurationSec: 4.8 })
  assert(nearly.ok === true, `near-length mux failed: ${nearly.error ?? ''}`)
  near(nearly.durationSec, 5, 0.15, 'a 4.8s mix into a 5s video must still be 5s')

  const shorter = await muxVideo(videoPath, short, join(tmpDir, 'mux-short.mp4'), { audioDurationSec: 2 })
  assert(shorter.ok === true, `short audio mux failed: ${shorter.error ?? ''}`)
  near(shorter.durationSec, 5, 0.15, 'a 2s mix into a 5s video must keep 5s of picture')

  const longer = await muxVideo(videoPath, long, join(tmpDir, 'mux-long.mp4'), { audioDurationSec: 8 })
  assert(longer.ok === true, `long audio mux failed: ${longer.error ?? ''}`)
  near(longer.durationSec, 5, 0.15, 'an 8s mix into a 5s video must be cut at the picture end')
})

await test('tool definitions are complete and discoverable', async () => {
  assert(tools.size === 7, `expected 7 tools, got ${tools.size}: ${[...tools.keys()].join(', ')}`)
  for (const definition of tools.values()) {
    assert(typeof definition.name === 'string' && definition.name.startsWith('anyaudio_'), `bad tool name ${definition.name}`)
    assert(definition.description.length > 80, `${definition.name} needs a descriptive description`)
    assert(definition.parameters && definition.parameters.type === 'object', `${definition.name} needs object parameters`)
    assert(typeof definition.output?.render === 'function', `${definition.name} needs output.render`)
    assert(definition.output?.schema?.type === 'object', `${definition.name} needs an object output schema`)
  }
})

await test('every tool return value matches its declared output schema', async () => {
  // Regression: `defaultSource: config.music.font || null` shipped a null where
  // the schema promised a string, and the host threw the whole list result away.
  const emptyConfigPath = join(tmpDir, 'schema-config.json')
  const previous = process.env.ANYAUDIO_CONFIG
  process.env.ANYAUDIO_CONFIG = emptyConfigPath
  try {
    const listed = await tools.get('anyaudio_sources').execute({ action: 'list' }, exec)
    assertMatchesOutputSchema(tools.get('anyaudio_sources'), listed)
    assert(!('defaultSource' in listed), 'an unset default source must be omitted, not null')
    const used = await tools.get('anyaudio_sources').execute({ action: 'use', font: 'generaluser' }, exec)
    assertMatchesOutputSchema(tools.get('anyaudio_sources'), used)
    const relisted = await tools.get('anyaudio_sources').execute({ action: 'list' }, exec)
    assertMatchesOutputSchema(tools.get('anyaudio_sources'), relisted)
    assert(typeof relisted.defaultSource === 'string' && relisted.defaultSource.length > 0, 'a saved default should come back as a string')
  } finally {
    if (previous === undefined) delete process.env.ANYAUDIO_CONFIG
    else process.env.ANYAUDIO_CONFIG = previous
  }

  assertMatchesOutputSchema(tools.get('anyaudio_sources'), await tools.get('anyaudio_sources').execute({ action: 'instruments' }, exec))
  assertMatchesOutputSchema(tools.get('anyaudio_sources'), await tools.get('anyaudio_sources').execute({ action: 'kinds' }, exec))
  assertMatchesOutputSchema(tools.get('anyaudio_sources'), await tools.get('anyaudio_sources').execute({ action: 'presets', query: 'koto', limit: 5 }, exec))

  const scorePath = join(tmpDir, 'schema-score.json')
  await writeFile(scorePath, JSON.stringify({ tracks: [{ name: 'lead', instrument: 'koto', source: font.id, notes: [[0, 0.4, 'D4', 80]] }] }))
  const music = await tools.get('anyaudio_music').execute({ projectId: await freshAttach(), score: scorePath, output: '.anyaudio/test-tmp/schema-music.wav', tailSec: 0.2 }, exec)
  assertMatchesOutputSchema(tools.get('anyaudio_music'), music)
  assert(music.ok === true, 'a score given as a file path should render')

  const sfx = await tools.get('anyaudio_sfx').execute({ action: 'catalog' }, exec)
  assertMatchesOutputSchema(tools.get('anyaudio_sfx'), sfx)
  const sfxItems = await tools.get('anyaudio_sfx').execute(
    { projectId: await freshAttach(), items: [{ type: 'impact', startSec: 0, durationSec: 0.4 }], durationSec: 0.5, output: '.anyaudio/test-tmp/schema-sfx.wav' },
    exec,
  )
  assertMatchesOutputSchema(tools.get('anyaudio_sfx'), sfxItems)
})

await test('missing files fail with actionable messages', async () => {
  let message = ''
  try {
    await tools.get('anyaudio_project').execute({ mode: 'add_material', projectId: await freshAttach(), sourcePath: join(tmpDir, 'nope.wav') }, exec)
  } catch (error) {
    message = error.message
  }
  assert(message.length > 0, 'adding a missing file should fail')
})

await test('sources tool lists real instruments and presets', async () => {
  const instruments = await tools.get('anyaudio_sources').execute({ action: 'instruments' }, exec)
  const names = instruments.instruments.flatMap((group) => group.instruments.map((entry) => entry.name))
  for (const expected of ['guzheng', 'erhu', 'dizi', 'xiao', 'taiko', 'cello']) assert(names.includes(expected), `missing instrument alias ${expected}`)
  const presets = await tools.get('anyaudio_sources').execute({ action: 'presets', query: 'koto', limit: 10 }, exec)
  assert(presets.presets.length > 0, 'expected at least one koto preset')
})

await test('sources tool exposes extensible source kinds', async () => {
  const kinds = (await tools.get('anyaudio_sources').execute({ action: 'kinds' }, exec)).kinds
  const ids = kinds.map((kind) => kind.id)
  for (const expected of ['soundfont', 'procedural', 'sample-pack', 'voice']) assert(ids.includes(expected), `missing source kind ${expected}`)
  assert(kinds.find((kind) => kind.id === 'soundfont').status === 'stable', 'soundfont should be stable')
  assert(kinds.find((kind) => kind.id === 'sample-pack').status === 'planned', 'sample packs are not implemented yet')
})

await test('GM programs map to instrument families and scores respect overrides', async () => {
  assert(categoryOfProgram(0) === 'piano', `program 0 → piano, got ${categoryOfProgram(0)}`)
  assert(categoryOfProgram(24) === 'guitar', `program 24 → guitar, got ${categoryOfProgram(24)}`)
  assert(categoryOfProgram(40) === 'strings', `program 40 → strings, got ${categoryOfProgram(40)}`)
  assert(categoryOfProgram(112) === 'percussive', `program 112 → percussive, got ${categoryOfProgram(112)}`)
  const font = { id: 'a', presetScores: [{ bank: 0, program: 24, score: 9 }], scores: { guitar: 4, default: 5 } }
  assert(fontScore(font, 'guitar', 24) === 9, 'preset score should win')
  assert(fontScore(font, 'guitar', 25) === 4, 'category score should apply to other programs')
  assert(fontScore({ id: 'b', scores: {} }, 'strings', 40) === 5, 'default score is 5')
  const ranked = rankFonts([{ id: 'x', scores: { piano: 3 } }, { id: 'y', scores: { piano: 8 } }], 'piano', 0)
  assert(ranked[0].id === 'y' && ranked[1].id === 'x', 'fonts should rank by family score')
})

await test('bank offsets skip collisions and never overflow bank 127', async () => {
  const bankB = { presets: [{ bankMSB: 0, program: 0 }] }
  assert(planOffset(new Set(['0:0', '0:24']), bankB) === 1, 'offset 0 collides, so offset 1 is the smallest safe one')
  assert(planOffset(new Set(), bankB) === 0, 'an empty bank space starts at 0')
  const topBank = { presets: [{ bankMSB: 127, program: 0 }] }
  assert(planOffset(new Set(['127:0']), topBank) === null, 'no offset can keep a bank-127 preset out of collision/overflow')
})

await test('a single-instrument bank plays its own program; ambiguous banks refuse', async () => {
  const solo = { presets: [{ bankMSB: 0, program: 40 }] }
  assert(pickProgram(solo, 24) === 40, 'a one-preset bank should map any request to its preset')
  const exact = { presets: [{ bankMSB: 0, program: 24 }, { bankMSB: 0, program: 40 }] }
  assert(pickProgram(exact, 24) === 24, 'an exact program match wins')
  assert(pickProgram(exact, 56) === null, 'no matching program in a multi-preset bank means refuse')
})

await test('score tracks carry a source, and a missing or unknown one fails clearly', async () => {
  const compiled = compileScore({ tracks: [{ name: 'g', instrument: 'guitar', source: 'generaluser', notes: [[0, 0.5, 'E3', 80]] }] })
  assert(compiled.tracks[0].source === 'generaluser', 'compileScore should pass source through')

  const render = async (track) => {
    try {
      await tools.get('anyaudio_music').execute(
        { projectId: await freshAttach(), score: { tracks: [track] }, durationSec: 0.6, output: '.anyaudio/test-tmp/bad-source.wav' },
        exec,
      )
      return ''
    } catch (error) {
      return error.message
    }
  }

  const unknown = await render({ name: 'g', instrument: 'guitar', source: 'no-such-font', notes: [[0, 0.5, 'E3', 80]] })
  assert(/not installed|unknown sound source/.test(unknown), `expected an actionable source error, got "${unknown}"`)

  // No source is no longer "use the default bank": the caller picks from the
  // list, and the error has to carry that list so the next call can succeed.
  const missing = await render({ name: 'g', instrument: 'guitar', notes: [[0, 0.5, 'E3', 80]] })
  assert(/names no source/.test(missing), `a track without a source must fail, got "${missing}"`)
  assert(/Available sources:/.test(missing) && missing.includes('generaluser'), `the error must carry the list, got "${missing}"`)
})

await test('per-track source is reported for every track', async () => {
  const result = await tools.get('anyaudio_music').execute(
    {
      projectId: await freshAttach(),
      score: {
        tracks: [
          { name: 'lead', instrument: 'koto', source: 'generaluser', notes: [[0, 1, 'D4', 80]] },
          { name: 'pad', instrument: 'flute', source: 'generaluser', notes: [[0, 1, 'A4', 70]] },
        ],
      },
      durationSec: 1.2,
      output: '.anyaudio/test-tmp/multi-source.wav',
    },
    exec,
  )
  assert(result.fonts.length >= 1, `explicit source should load at least its bank, got ${result.fonts.length}`)
  assert(result.fonts.some((font) => font.id === 'generaluser'), 'generaluser should be in the plan')
  for (const track of result.tracks) {
    assert(track.source === 'generaluser', `track "${track.name}" must report the source it named, got "${track.source}"`)
  }
})

await test('stems keep the authored balance instead of being re-normalised', async () => {
  const result = await tools.get('anyaudio_music').execute(
    {
      projectId: await freshAttach(),
      score: {
        title: 'balance',
        tracks: [
          { name: 'lead', instrument: 'koto', source: font.id, gainDb: -3, notes: [[0, 1, 'D5', 110], [1, 1, 'A5', 110]] },
          { name: 'pad', instrument: 'slow-strings', source: font.id, gainDb: -24, notes: [[0, 2.4, ['D4', 'A4'], 70]] },
        ],
      },
      durationSec: 2.5,
      stems: true,
      output: '.anyaudio/test-tmp/balance.wav',
    },
    exec,
  )
  const byName = new Map(result.tracks.map((track) => [track.name, track]))
  const drop = byName.get('lead').rmsDb - byName.get('pad').rmsDb
  assert(drop > 8, `the lead should sit clearly above the pad, measured ${drop.toFixed(1)} dB`)
  assert(result.stemsNormalized === false, 'stems must be reported as not normalised')
  assert(result.warnings.some((warning) => warning.includes('below the loudest')), 'a buried part must raise a balance warning')
  // Since I-39 the stem file is scratch: it is copied into materials/ and then
  // deleted, so `stems[]` names the project's own copy — the file the clip bay
  // plays. `stems` and `attached` are built in the same iteration, so the two
  // arrays line up and each path can be matched to the track it came from.
  const stemOf = (name) => result.stems[result.attached.findIndex((entry) => entry.trackName === name)]
  const lead = parseWav(await readFile(join(repoRoot, stemOf('lead'))))
  const pad = parseWav(await readFile(join(repoRoot, stemOf('pad'))))
  const fileRatio = toDb(rmsOf(lead.channels) / Math.max(1e-9, rmsOf(pad.channels)))
  assert(fileRatio > 8, `stem files must preserve the authored difference, measured ${fileRatio.toFixed(1)} dB`)
  // Each stem is its own clip on its own track, so a person can rebalance them.
  assert(result.attached.length === 2, `both stems must land in the project, got ${result.attached.length}`)
  assert(result.attached.every((entry) => entry.trackName && entry.clipId), 'each stem needs its own track and clip')
  // Improvement plan 03, I-39: the stems are material, not deliverables. out/
  // held 539 MB of byte-identical copies of what materials/ already had.
  const outDir = join(repoRoot, '.anyaudio', 'out')
  const outNames = existsSync(outDir) ? await readdir(outDir) : []
  assert(!outNames.some((name) => name.startsWith('stem-')), `no stem may be left in out/, found ${outNames.filter((name) => name.startsWith('stem-')).join(', ')}`)
})

await test('stems with Chinese track names get distinct files', async () => {
  // `\w` is ASCII-only, so every Chinese name collapsed to the same `_`: a
  // five-part score wrote all five stems to one path (only the last survived)
  // and the reply listed that same path five times. Measured on a real project:
  // out/ held a single `score-...-_.wav` for five tracks.
  const result = await tools.get('anyaudio_music').execute(
    {
      projectId: await freshAttach(),
      score: {
        title: 'chinese-stems',
        tracks: [
          { name: '卡林巴旋律', instrument: 'kalimba', source: font.id, gainDb: -4, notes: [[0, 0.6, 76, 90]] },
          { name: '贝斯', instrument: 'finger-bass', source: font.id, gainDb: -6, notes: [[0, 0.6, 40, 90]] },
          { name: '暖垫和声', instrument: 'warm-pad', source: font.id, gainDb: -10, notes: [[0, 0.8, [60, 64], 70]] },
        ],
      },
      durationSec: 1,
      stems: true,
      output: '.anyaudio/test-tmp/chinese-stems.wav',
    },
    exec,
  )
  assert(result.stems.length === 3, `three stems, got ${result.stems.length}`)
  const unique = new Set(result.stems)
  assert(unique.size === 3, `each stem needs its own path, got ${JSON.stringify(result.stems)}`)
  // I-39 moved the reported path to the project's own copy, whose name is the
  // material id; the track name survives on the material record instead, so this
  // checks the three stems really are three different files with their own names.
  const trackNames = result.attached.map((entry) => entry.trackName).sort()
  assert(unique.size === 3 && trackNames.length === 3, `three distinct stems on three tracks, saw ${JSON.stringify(trackNames)}`)
  assert(new Set(trackNames).size === 3, `each stem needs its own track, got ${JSON.stringify(trackNames)}`)
  // The files have to be readable at those paths, and hold different audio.
  const levels = await Promise.all(result.stems.map(async (entry) => rmsOf(parseWav(await readFile(join(repoRoot, entry))).channels)))
  assert(levels.every((level) => level > 0), `no stem may be empty, got ${JSON.stringify(levels)}`)
  // And they are not one file written three times: the three parts were authored
  // 4, 6 and 10 dB down from each other, so identical bytes would be a bug.
  assert(new Set(levels.map((level) => level.toFixed(6))).size === 3, `the three stems must differ, got ${JSON.stringify(levels)}`)
})

await test('a stem that renders to silence is reported as silent, not as quiet', async () => {
  // A pad whose automation was written in dB (CC7 is 0..127) clamped to 0 and
  // produced a file that is all zeros but for the first few samples, which slip
  // through before the CC curve lands. The only warning said it sat "91.3 dB
  // below the loudest track", which points at gainDb — a knob that cannot
  // restore a track something else silenced. Name the real condition.
  const result = await tools.get('anyaudio_music').execute(
    {
      projectId: await freshAttach(),
      score: {
        title: 'silent-pad',
        tracks: [
          { name: 'lead', instrument: 'koto', source: font.id, gainDb: 0, notes: [[0, 1.6, 'D5', 110]] },
          { name: 'pad', instrument: 'choir', source: font.id, gainDb: -4, notes: [[0, 1.6, 60, 80]] },
        ],
        automation: [{ track: 'pad', controller: 'volume', points: [[0, -26], [1.6, -20]] }],
      },
      durationSec: 1.8,
      analyze: true,
      output: '.anyaudio/test-tmp/silent-pad.wav',
    },
    exec,
  )
  const silenced = result.warnings.find((warning) => warning.includes('automation points') && warning.includes('pad'))
  assert(silenced, `a silenced track must be pointed at its automation, got ${JSON.stringify(result.warnings)}`)
  assert(
    !result.warnings.some((warning) => warning.includes('below the loudest track') && warning.includes('per-track gainDb is the balance knob') && warning.includes('pad')),
    'the generic "raise its gainDb" advice must not fire for a track something else silenced',
  )
  // And the clamp itself is reported by the score compiler, in the same reply.
  assert(
    result.warnings.some((warning) => warning.includes('automation for "pad"') && warning.includes('not dB')),
    'the dB-versus-CC mistake must also be named directly',
  )
})

await test('workspace comes from the working-directory service, not process.cwd()', async () => {
  const shared = await import('../src/tools/shared.js')
  const fakeRoot = join(repoRoot, '.anyaudio/test-tmp/fake-ws')
  shared.setWorkingDirectoryService({ ensure: async () => fakeRoot })
  const resolved = await shared.workspaceRootOf({ agent: {} })
  assert(resolved === resolve(fakeRoot), `workingDirectory should win, got ${resolved}`)
  const relative = shared.resolveOutputPath({ workspaceRoot: resolved, requested: 'assets/x.wav', defaultName: 'y.wav' })
  assert(relative === resolve(fakeRoot, 'assets/x.wav'), 'relative output resolves against the project')
  shared.setWorkingDirectoryService(null)
  const none = await shared.workspaceRootOf({ agent: {} })
  assert(none === null, `without the service the workspace must be null, got ${none}`)
  let threw = false
  try {
    shared.resolveOutputPath({ workspaceRoot: null, requested: 'x.wav', defaultName: 'y.wav' })
  } catch {
    threw = true
  }
  assert(threw, 'relative output without a workspace must fail instead of writing into the profile folder')
  assert(
    shared.resolveOutputPath({ workspaceRoot: null, requested: 'C:/tmp/x.wav', defaultName: 'y.wav' }) === 'C:/tmp/x.wav',
    'absolute output must work without a workspace',
  )
})

await test('the runtime skill declares a string source for the dsh-skill contract', async () => {
  const { apply } = await import('../src/index.js')
  let payload = null
  const ctx = {
    get: (id) => (id === 'skills' ? { register: (value) => { payload = value } } : undefined),
    tools: { register: () => {} },
    logger: { info: () => {} },
  }
  apply(ctx, { routes: false })
  for (let attempt = 0; attempt < 40 && !payload; attempt++) await new Promise((resolve) => setTimeout(resolve, 25))
  assert(payload, 'skill was not registered')
  assert(typeof payload.source === 'string' && payload.source.length > 0, `skill source must be a string, got ${JSON.stringify(payload.source)}`)
  assert(typeof payload.whenToUse === 'string' && payload.whenToUse.length > 0, 'skill should advertise whenToUse')
})

await test('the system prompt keeps the rules that decide whether a project survives', async () => {
  // The skill is only loaded when the agent thinks to load it. In the session
  // that prompted this, `skill` was called zero times in a whole build — so
  // everything that lived only in `anyaudio-clipbay.md` was invisible, and one
  // narrator ended up spread across eleven tracks. The rules that change whether
  // the deliverable is still editable therefore have to be in the prompt itself,
  // which is injected every turn.
  const { apply } = await import('../src/index.js')
  let text = null
  let section = null
  const ctx = {
    get: (id) => (id === 'systemPrompt' ? { section: (value) => { section = value } } : undefined),
    tools: { register: () => {} },
    logger: { info: () => {} },
  }
  apply(ctx, { routes: false })
  for (let attempt = 0; attempt < 40 && !section; attempt++) await new Promise((resolve) => setTimeout(resolve, 25))
  assert(section, 'the prompt section was not registered')
  // No `await`: the harness reads `section.text(context)` synchronously during
  // request assembly. See the "prompt section text is synchronous" test.
  text = section.text({})
  assert(text, 'the prompt text was not produced')

  // One assertion per rule, so deleting a rule fails here rather than showing up
  // as a bad project three turns later.
  assert(/never one track per sentence/i.test(text), 'the narration track rule has to be stated')
  assert(/every line of one voice/i.test(text), 'and it has to say what to do instead')
  assert(/never one track for everything/i.test(text), 'the opposite mistake must be closed too')
  assert(/mode:"read"/.test(text) && /only the range/i.test(text), 'reading first and staying inside the range')
  assert(/there is no undo/i.test(text), 'and why a broad edit is destructive')
  assert(/never overwrite or delete a material/i.test(text), 'frozen snapshots')
  assert(/no direct ffmpeg/i.test(text), 'the finished file comes from render only')
  assert(/do not re-normalise/i.test(text), 'normalisation happens once')
  assert(!/one track per narration line/i.test(text), 'the old wording that caused this must not come back')
})

await test('the prompt section text is synchronous, because the harness never awaits it', async () => {
  // This is the regression that broke every conversation once: DSH calls a
  // section's `text` function during request assembly and uses the return value
  // immediately (`typeof text === "function" ? text(context) : text`, then
  // `text.indexOf("{{")`). An async function returns a Promise, so that scan
  // throws and the whole turn fails — for old sessions too, not just new ones.
  //
  // Every other prompt test calls `await section.text({})`, which happily awaits
  // a Promise and therefore cannot catch this. Assert the contract directly.
  const { apply } = await import('../src/index.js')
  let section = null
  const ctx = {
    get: (id) => (id === 'systemPrompt' ? { section: (value) => { section = value } } : undefined),
    tools: { register: () => {} },
    logger: { info: () => {} },
  }
  apply(ctx, { routes: false })
  for (let attempt = 0; attempt < 40 && !section; attempt++) await new Promise((resolve) => setTimeout(resolve, 25))
  assert(section, 'the prompt section was not registered')
  assert(typeof section.text === 'function', 'the prompt text is a function, so it can follow the tool switches')

  // Call it exactly the way the harness does: no await.
  const text = section.text({})
  assert(!(text instanceof Promise), 'section.text must not return a Promise: the harness uses the value directly')
  assert(typeof text === 'string' && text.length > 0, 'section.text must return the prompt string itself')
  // The failure this guards against is `text.indexOf is not a function`.
  assert(typeof text.indexOf === 'function', 'the returned value must be a string the harness can scan')
  text.indexOf('{{')
})

await test('the prompt says rebalancing is a clip field, not a second render', async () => {
  // Improvement plan 03, I-42. The "render four times" loop was not the Agent
  // being careless: the guidance told it that per-track gainDb was the balance
  // knob, and the only way to change that was to render the score again.
  const { apply } = await import('../src/index.js')
  let text = null
  let section = null
  const ctx = {
    get: (id) => (id === 'systemPrompt' ? { section: (value) => { section = value } } : undefined),
    tools: { register: () => {} },
    logger: { info: () => {} },
  }
  apply(ctx, { routes: false })
  for (let attempt = 0; attempt < 40 && !section; attempt++) await new Promise((resolve) => setTimeout(resolve, 25))
  assert(section, 'the prompt section was not registered')
  // No `await`: the harness reads `section.text(context)` synchronously during
  // request assembly. See the "prompt section text is synchronous" test.
  text = section.text({})
  assert(text, 'the prompt text was not produced')
  assert(/change the balance with clip gain/i.test(text), 'the rule has to be stated, not implied')
  assert(/not by rendering the material again/i.test(text), 'and it has to name the wrong path it replaces')
  assert(/re-generating a whole score/i.test(text), 'including the exact waste it is meant to stop')
})

await test('the music tool no longer sells the old balance story', async () => {
  // The parameter text is what an Agent reads on *every* call, so it outranks the
  // skill. I-18 taught this: a rule that lives only in a skill is invisible to a
  // session that never loads it.
  const music = await readFile(join(repoRoot, 'src', 'tools', 'music.js'), 'utf8')
  assert(!/its real share of the music bus/.test(music), 'the "gainDb is the mix knob" wording must be gone')
  assert(!/Render with analyze:true \(or stems:true\) to see per-track RMS/.test(music), 'and the instruction to call again for RMS')
  assert(!/Use this to check the balance/.test(music), 'the analyze parameter must not promise to turn measurement on')
  assert(/its level is its stem is rendered at|the level its stem is rendered at/i.test(music), 'the new wording says gainDb is a fact about the file')
  assert(/measured during this render|measured as part of rendering/i.test(music), 'and that levels come back without asking')
  assert(/trackName.? is ignored/i.test(music), 'stems:true has to say that trackName is ignored')
})

await test('no document still calls a track a fader', async () => {
  // A track is a grouping now (I-41). "一条轨就是一个推子" was true for one round
  // and would send the next Agent looking for a control that no longer exists.
  for (const rel of ['src/skills/anyaudio-clipbay.md', 'src/skills/anyaudio-scoring.md']) {
    const text = await readFile(join(repoRoot, rel), 'utf8')
    assert(!/一条轨就是一个推子/.test(text), `${rel} still calls a track a fader`)
    assert(!/用那条轨道的 `?gainDb`? 修/.test(text), `${rel} still sends the Agent to the score's gainDb`)
  }
  const scoring = await readFile(join(repoRoot, 'src', 'skills', 'anyaudio-scoring.md'), 'utf8')
  assert(/改片段增益|改\*\*片段增益\*\*/.test(scoring), 'the skill has to name clip gain as the way to rebalance')
  assert(/为了调音量把整首曲子重新生成/.test(scoring), 'and the anti-pattern has to be written down somewhere')
})

await test('creating a project points at the clip bay skill', async () => {
  // B of the same fix: a file listed in the catalog does not tell an agent when
  // to open it, but a sentence in the reply it is already reading does.
  const result = await tools.get('anyaudio_project').execute({ mode: 'create', name: '提示用工程' }, { agent: { workspaceRoot: repoRoot } })
  const rendered = tools.get('anyaudio_project').output.render({ mode: 'create' }, result)
  const text = rendered.map((block) => block.text ?? '').join('\n')
  assert(/anyaudio-clipbay/.test(text), 'the reply has to name the skill')
  assert(/never/i.test(text) || /do not/i.test(text), 'and say what not to do')
  assert(!/give each generated file its own track/i.test(text), 'the sentence that split one narrator across eleven tracks must not come back')
  await rm(join(repoRoot, '.anyaudio', 'projects', result.projectId), { recursive: true, force: true })
})

await test('tts tool exposes edge, mimo and deepseek providers', async () => {
  const definition = tools.get('anyaudio_tts')
  assert(definition, 'anyaudio_tts should be registered')
  assert(definition.description.includes('MiMo'), 'description should name the second engine')
  assert(definition.description.includes('DeepSeek'), 'description should name the third engine')
  assert(/edge/i.test(definition.description), 'description should name the default engine')
  assert(definition.parameters.properties.text, 'text should be a single-shot input')
  assert(definition.parameters.properties.voice, 'voice should be selectable')
  assert(definition.parameters.properties.provider, 'provider should be selectable')
  assert(definition.parameters.properties.provider.enum.includes('deepseek'), 'deepseek should be selectable')
  // The service has no speed, pitch or volume control, so the caller has to be
  // told before it sends one and reads the reply as if it had been honoured.
  assert(/DeepSeek has none of them|no speed, pitch or volume/.test(definition.description), 'description should say DeepSeek has no delivery controls')
  assert(typeof definition.output?.render === 'function', 'tts needs a render summary')
})

await test('deepseek voices belong to deepseek and carry no delivery controls', async () => {
  const { DEEPSEEK_VOICES, providerForVoice, resolveVoice, deepSeekIgnoredControls, buildDeepSeekRequest } = await import('../src/audio/tts-providers.js')
  assert(DEEPSEEK_VOICES.length === 2, `expected two voices, got ${DEEPSEEK_VOICES.length}`)
  for (const voice of DEEPSEEK_VOICES) {
    assert(providerForVoice(voice) === 'deepseek', `${voice} should belong to deepseek`)
  }
  const switched = resolveVoice({ provider: 'edge', voice: 'stella', explicitProvider: false, fallbackVoice: 'zh-CN-YunjianNeural' })
  assert(switched.provider === 'deepseek' && switched.switched, 'a deepseek voice should settle the engine')
  assert(deepSeekIgnoredControls({ rate: '+0%', pitch: '+0Hz', volume: '+0%' }).length === 0, 'the zero defaults are not a request to change anything')
  assert(deepSeekIgnoredControls({ rate: '-12%' }).join() === 'rate', 'a non-zero rate should be reported as ignored')
  const body = buildDeepSeekRequest({ text: '你好', voice: 'tide' })
  assert(body.voice_id === 'tide' && body.format === 'wav', 'the request should carry the voice and ask for wav')
  assert(!('rate' in body) && !('speed' in body), 'the request must not pretend to send a rate')
})

await test('mimo requests go over node:https and honour a per-engine proxy', async () => {
  const { buildMimoRequest } = await import('../src/audio/tts-providers.js')
  const body = buildMimoRequest({ text: '你好', voice: 'mimo_default', style: '温柔地' })
  assert(body.messages.length === 2 && body.messages[1].role === 'assistant', 'text must stay in the assistant role')
  const { DEFAULTS } = await import('../src/config.js')
  assert(DEFAULTS.tts.mimo.proxy === '', 'MiMo must default to a direct connection')
  assert(DEFAULTS.tts.edge.proxy === '', 'Edge keeps its own proxy field')
  const parsed = JSON.parse(JSON.stringify(body))
  assert(parsed.audio.format === 'wav' && parsed.stream === false, 'MiMo still asks for a non-streaming WAV')
})

await test('sfx catalog lists default-bank presets by scene', async () => {
  const catalog = await tools.get('anyaudio_sfx').execute({ action: 'catalog' }, exec)
  assert(catalog.action === 'catalog', 'catalog action should be echoed')
  assert(catalog.presets.length >= 40, `expected a full catalog, got ${catalog.presets.length}`)
  const rain = catalog.presets.find((entry) => entry.id === 'rain')
  assert(rain && rain.zh === '雨' && rain.program === 122 && rain.bank === 1, 'rain should map to program 122 / bank 1')
  assert(rain.shape === 'sustained' && rain.lengthSec === null, 'rain is a sustained bed')
  const shot = catalog.presets.find((entry) => entry.id === 'gun-shot')
  assert(shot && shot.shape === 'one-shot' && shot.lengthSec > 0, 'gun shot is a one-shot with a natural tail')
  const weather = await tools.get('anyaudio_sfx').execute({ action: 'catalog', group: 'weather' }, exec)
  assert(weather.presets.every((entry) => entry.group === 'weather'), 'group filter should be applied')
  assert(weather.presets.some((entry) => entry.id === 'seashore'), 'seashore belongs to weather')
})

await test('sfx preset renders real audio, one file per effect', async () => {
  const output = join(tmpDir, 'sfx-preset')
  const result = await tools.get('anyaudio_sfx').execute(
    {
      projectId: await freshAttach(),
      items: [
        { preset: 'rain', startSec: 0.5, durationSec: 2.5, gainDb: -6 },
        { preset: 'gun-shot', startSec: 0, gainDb: -8 },
      ],
      peakDb: null,
      output,
    },
    exec,
  )
  // Each effect is its own file now, so there is no shared bed length to check:
  // the material length is what the clip plays, and it has to be real audio.
  assert(result.materials.length === 2, `expected 2 materials, got ${result.materials.length}`)
  for (const entry of result.materials) {
    const wav = parseWav(await readFile(entry.absolutePath))
    assert(peakOf(wav.channels) > 0.001, `${entry.file} must not be silent`)
    assert(Math.abs(wav.durationSec - entry.durationSec) < 0.05, `${entry.file}: report says ${entry.durationSec}s, file is ${wav.durationSec}s`)
  }
  const rain = result.materials.find((entry) => entry.preset === 'rain')
  assert(rain, 'the report should name the rain preset')
  assert(rain.presetName.includes('雨'), 'report should use the Chinese name')
  assert(Math.abs(rain.durationSec - 2.5) < 0.05, `rain should be cut at 2.5s, got ${rain.durationSec}`)
  assert(result.materials.every((entry) => entry.attached?.clipId), 'both effects must land as clips')
})

await test('unknown sfx preset points at the catalog', async () => {
  let error = null
  try {
    await tools.get('anyaudio_sfx').execute({ projectId: await freshAttach(), items: [{ preset: 'dragon-roar', startSec: 0 }], durationSec: 1 }, exec)
  } catch (caught) {
    error = caught
  }
  assert(error, 'unknown preset should fail')
  assert(/action:"catalog"/.test(error.message), 'error should point at the catalog')
})

await test('sfx materials mode writes one file per item, each from t=0', async () => {
  const dir = join(tmpDir, 'sfx-materials')
  const result = await tools.get('anyaudio_sfx').execute(
    {
      projectId: await freshAttach(),
      mode: 'materials',
      items: [
        { type: 'impact', durationSec: 0.8, params: { weight: 0.8 } },
        { preset: 'rain', durationSec: 1.5, gainDb: -6 },
        { type: 'whoosh', durationSec: 0.6 },
      ],
      output: dir,
      peakDb: null,
    },
    exec,
  )
  assert(result.mode === 'materials', 'the mode should be echoed')
  assert(result.materials.length === 3, `expected 3 materials, got ${result.materials.length}`)
  // Every material also becomes its own clip, so one effect can be moved without
  // re-rendering the others (improvement 01 / I-10).
  assert(result.materials.every((entry) => entry.attached?.clipId), 'every material must land as a clip')
  const categories = result.materials.map((entry) => entry.attached.trackName)
  assert(new Set(categories).size >= 2, `effects of different categories should not share a track, got ${categories.join(' | ')}`)
  // One file per entry, and every file starts at t=0: that is the whole point of
  // the materials split — placement belongs to the project, not the tool.
  for (const entry of result.materials) {
    const wav = parseWav(await readFile(entry.absolutePath))
    assert(wav.channels[0][0] !== undefined, `${entry.file} must exist and decode`)
    assert(peakOf(wav.channels) > 0.0005, `${entry.file} must not be silent`)
    assert(Math.abs(wav.durationSec - entry.durationSec) < 0.05, `${entry.file}: report says ${entry.durationSec}s, file is ${wav.durationSec}s`)
  }
  assert(result.materials[0].category === '动效', `impact is 动效, got ${result.materials[0].category}`)
  assert(result.materials[1].category === '环境音', `rain is 环境音, got ${result.materials[1].category}`)
  assert(result.materials[2].category === '其他', `whoosh is 其他, got ${result.materials[2].category}`)
  // The per-item length is honoured, not the preset's natural tail.
  assert(Math.abs(result.materials[1].durationSec - 1.5) < 0.02, `rain should be cut at 1.5s, got ${result.materials[1].durationSec}`)
  const manifestRaw = await readFile(join(dir, 'manifest.json'), 'utf8')
  const manifest = JSON.parse(manifestRaw)
  assert(manifest.materials.length === 3, 'the manifest must list every material')
  assert(manifest.materials.every((entry) => typeof entry.category === 'string'), 'each manifest row carries a category')
})

await test('sfx materials mode refuses an item without a length', async () => {
  let error = null
  try {
    await tools.get('anyaudio_sfx').execute({ projectId: await freshAttach(), mode: 'materials', items: [{ type: 'wind' }], output: join(tmpDir, 'sfx-materials-2') }, exec)
  } catch (caught) {
    error = caught
  }
  assert(error, 'an unbounded material should fail')
  assert(/needs durationSec/.test(error.message), `message should name the missing length, got: ${error.message}`)
})

await test('sfx has a single mode and it places events as clips', async () => {
  // Improvement plan 02, I-01. "timeline" mode used to bake every effect into one
  // full-length clip, so nothing inside it could be moved or rebalanced — the
  // exact shape a clip bay exists to prevent. It is gone, and the default with it.
  const output = join(tmpDir, 'sfx-default')
  const result = await tools.get('anyaudio_sfx').execute(
    {
      projectId: await freshAttach(),
      items: [
        { type: 'impact', startSec: 0.3, durationSec: 0.4 },
        { type: 'whoosh', durationSec: 0.4 },
      ],
      output,
      peakDb: null,
    },
    exec,
  )
  assert(result.mode === 'materials', `the only mode is materials, got ${result.mode}`)
  assert(result.materials.length === 2, `one file per effect, got ${result.materials.length}`)
  assert(result.materials.every((entry) => entry.attached?.clipId), 'each effect lands as its own clip')
  assert(result.materials.every((entry) => entry.file), 'and its own file')
  const placed = await readProject(repoRoot, result.projectId)
  const clips = placed.tracks.flatMap((track) => track.items)
  assert(clips.length === 2, `the project should hold two clips, it holds ${clips.length}`)
  assert(clips.some((item) => Math.abs(item.startSec - 0.3) < 1e-6), `the explicit startSec must be honoured, got ${clips.map((item) => item.startSec).join(', ')}`)
})

await test('sfx refuses mode:"timeline" and points at the alternative', async () => {
  let error = null
  try {
    await tools.get('anyaudio_sfx').execute(
      { projectId: await freshAttach(), mode: 'timeline', items: [{ type: 'wind', durationSec: 1 }] },
      exec,
    )
  } catch (caught) {
    error = caught
  }
  assert(error, 'the removed mode must fail')
  assert(/Use mode:"materials"/.test(error.message), `it must name the surviving mode, got: ${error.message}`)
})

await test('a batch of sfx without startSec chains onto one track instead of stacking at 0', async () => {
  // Improvement plan 02, I-02. Every effect used to land at 0s, so freeTrack saw
  // the track busy and opened the next one: ten effects became ten tracks and the
  // project hit its 20-track limit. The rule the person actually wants is
  // "same category that does not overlap shares a track", which needs the start
  // to advance along the category's tracks.
  const result = await tools.get('anyaudio_sfx').execute(
    {
      projectId: await freshAttach(),
      items: [
        { type: 'thunder', durationSec: 0.5 },
        { type: 'thunder', durationSec: 0.5 },
        { type: 'thunder', durationSec: 0.5 },
        { type: 'bell', durationSec: 0.5 },
      ],
      output: join(tmpDir, 'sfx-chain'),
      peakDb: null,
    },
    exec,
  )
  const placed = await readProject(repoRoot, result.projectId)
  const ambientTracks = placed.tracks.filter((track) => track.category === 'ambience')
  assert(ambientTracks.length === 1, `four ambient effects should share one track, they took ${ambientTracks.length}`)
  assert(placed.tracks.length === 2, `ambience + foley = 2 tracks, got ${placed.tracks.map((t) => `${t.name}[${t.category}]`).join(', ')}`)
  const starts = ambientTracks[0].items.map((item) => item.startSec).sort((a, b) => a - b)
  assert(starts.length === 3, `three thunder clips on the ambient track, got ${starts.length}`)
  assert(starts[0] === 0, `the first starts at 0, got ${starts[0]}`)
  for (let index = 1; index < starts.length; index++) {
    assert(starts[index] > starts[index - 1], `clips advance in time, got ${starts.join(', ')}`)
  }
  // And the fade of a clip is not what decides its place: the chain is by length.
  assert(Math.abs(starts[1] - 0.5) < 0.02, `the second starts after the first ends, got ${starts[1]}`)
})

await test('an explicit sfx startSec overlapping another effect gets its own track', async () => {
  // The other half of the same rule: overlapping effects must stay separable, so
  // asking for two sounds at the same instant has to open a second track.
  const result = await tools.get('anyaudio_sfx').execute(
    {
      projectId: await freshAttach(),
      items: [
        { type: 'bell', startSec: 0, durationSec: 1 },
        { type: 'bell', startSec: 0.2, durationSec: 1 },
      ],
      output: join(tmpDir, 'sfx-overlap'),
      peakDb: null,
    },
    exec,
  )
  const placed = await readProject(repoRoot, result.projectId)
  const foley = placed.tracks.filter((track) => track.category === 'foley')
  assert(foley.length === 2, `two overlapping bells are two tracks, got ${foley.length}`)
  assert(foley.map((track) => track.name).sort().join(' | ') === '音效 · 动效 | 音效 · 动效 2', `suffixes only appear when needed, got ${foley.map((t) => t.name).join(' | ')}`)
})

await test('both general banks are suggested, GeneralUser is the default', async () => {
  const { RECOMMENDED_FONTS } = await import('../src/audio/fonts.js')
  const suggested = RECOMMENDED_FONTS.filter((font) => font.suggested).map((font) => font.id)
  assert(suggested.includes('generaluser') && suggested.includes('musescore-general'), `suggested were ${suggested.join(',')}`)
  assert(suggested.length === 2, 'exactly two suggested banks')
  const defaults = RECOMMENDED_FONTS.filter((font) => font.default).map((font) => font.id)
  assert(defaults.length === 1 && defaults[0] === 'generaluser', `default bank should be GeneralUser only, got ${defaults.join(',')}`)
})

await test('the machine-wide state file was never touched', async () => {
  const after = await snapshot(realStatePath)
  assert(JSON.stringify(after) === JSON.stringify(realStateBefore), `real state file changed: ${realStatePath}`)
})

await rm(tmpDir, { recursive: true, force: true })
// Remove only what this run created: the scratch projects and staged files the
// generating tools wrote outside test-tmp. A project that was already in the
// workspace belongs to the user and must survive the test.
for (const name of await listing(outDirPath)) {
  if (!preexistingOut.has(name)) await rm(join(outDirPath, name), { recursive: true, force: true })
}
for (const name of await listing(projectsDirPath)) {
  if (!preexistingProjects.has(name)) await rm(join(projectsDirPath, name), { recursive: true, force: true })
}
// Restore the pre-run state of the scratch parent: when `.anyaudio` did not
// exist before the run, leave the tree exactly as it was.
await test('an unknown instrument names what is close instead of pointing at a list', async () => {
  // Improvement plan 03, I-48. "see the skill" is a round trip: read a long list,
  // come back, and still not find the name — `shaker` is not in the table at all,
  // so the closest thing has to be named for the answer to be usable.
  const { suggestInstruments } = await import('../src/audio/score.js')
  const nearby = suggestInstruments('shaker')
  assert(nearby.length > 0, 'shaker should have candidates')

  let message = ''
  try {
    compileScore({ tracks: [{ name: 'perc', instrument: 'shaker', notes: [[0, 0.2, 'C4', 80]] }] })
  } catch (error) {
    message = error.message
  }
  assert(/unknown instrument "shaker"/.test(message), `the error must still name the value, got "${message}"`)
  assert(nearby.some((name) => message.includes(name)), `the error must list a real instrument name, got "${message}"`)
  assert(/GM program number/.test(message), 'and keep the escape hatch: a numeric program')

  let nonsense = ''
  try {
    compileScore({ tracks: [{ name: 'x', instrument: 'zzzz', notes: [[0, 0.2, 'C4', 80]] }] })
  } catch (error) {
    nonsense = error.message
  }
  assert(/nothing close/i.test(nonsense), `a name with no neighbours must say so, got "${nonsense}"`)

  // A legal name is untouched.
  const { resolveInstrument } = await import('../src/audio/score.js')
  assert(resolveInstrument('piano').program === 0, 'a known instrument still resolves')
})

await test('a switched-off tool leaves the registry instead of carrying a condition', async () => {
  const { updateConfig } = await import('../src/config.js')
  const registered = new Map()
  const registry = registerAllTools({
    get: () => undefined,
    logger: { info: () => {} },
    tools: { register: (definition) => { registered.set(definition.name, definition); return () => registered.delete(definition.name) } },
  }, () => {})
  assert(registered.has('anyaudio_music') && registered.has('anyaudio_sing'), 'every enabled tool starts registered')

  await updateConfig({ tools: { sing: false } })
  registry.sync()
  assert(!registered.has('anyaudio_sing'), 'a switched-off tool must leave the registry')
  assert(registered.has('anyaudio_music'), 'other tools stay registered')
  // The project carries no switch: the tools that need a projectId break if it
  // can ever disappear.
  assert(registered.has('anyaudio_project'), 'project has no switch and must never disappear')

  // The prompt must shrink in step with the tool list.
  const { apply } = await import('../src/index.js')
  let section = null
  apply({ get: (id) => (id === 'systemPrompt' ? { section: (value) => { section = value } } : undefined), tools: { register: () => () => {} }, logger: { info: () => {} } }, { routes: false, skill: false, timeline: false })
  // Synchronous call, the way the harness reads it (see the dedicated test).
  const text = section.text({})
  assert(!(text instanceof Promise), 'section.text must not return a Promise')
  assert(!/- anyaudio_sing —/.test(text), 'the singing prompt must disappear with its switch')
  assert(/- anyaudio_music —/.test(text), 'other tools keep their prompts')

  await updateConfig({ tools: { sing: true } })
  registry.sync()
  assert(registered.has('anyaudio_sing'), 'the tool returns when the switch is on again')
  registry.dispose()
  assert(registered.size === 0, 'dispose empties the registry')
})

await test('a failed config read keeps every tool registered', async () => {
  const previous = process.env.ANYAUDIO_CONFIG
  process.env.ANYAUDIO_CONFIG = join(tmpDir, 'missing-dir', 'config.json')
  try {
    const registered = new Set()
    const registry = registerAllTools({
      get: () => undefined,
      logger: { info: () => {} },
      tools: { register: (definition) => { registered.add(definition.name); return () => registered.delete(definition.name) } },
    }, () => {})
    for (const name of ['anyaudio_music', 'anyaudio_sfx', 'anyaudio_tts', 'anyaudio_sing', 'anyaudio_sources', 'anyaudio_ears', 'anyaudio_project']) {
      assert(registered.has(name), `${name} must fail open when config cannot be read`)
    }
    registry.dispose()
  } finally {
    process.env.ANYAUDIO_CONFIG = previous
  }
})

await test('a settings write re-syncs the registry without a restart', async () => {
  const { apply } = await import('../src/index.js')
  const { updateConfig } = await import('../src/config.js')
  const registered = new Set()
  apply({
    get: () => undefined,
    logger: { info: () => {} },
    effect: (run) => { run() },
    tools: { register: (definition) => { registered.add(definition.name); return () => registered.delete(definition.name) } },
  }, { skill: false, prompt: false, routes: false, timeline: false })
  assert(registered.has('anyaudio_sing'), 'the tool starts registered')
  await updateConfig({ tools: { sing: false } })
  assert(!registered.has('anyaudio_sing'), 'the config write itself removes the tool')
  await updateConfig({ tools: { sing: true } })
  assert(registered.has('anyaudio_sing'), 'and the next write puts it back')
  assert(registered.has('anyaudio_project'), 'project is untouched by switches')
})

if (!hadAnyAudioDir) {
  const leftover = await readdir(anyaudioDir).catch(() => [])
  if (leftover.length === 0) await rm(anyaudioDir, { recursive: true, force: true })
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
