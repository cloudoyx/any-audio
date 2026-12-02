/**
 * REAPER project export (.rpp), one file per project.
 *
 * The clip bay's arrangement is the source of truth: one TRACK per track, one
 * ITEM per clip, no effects and no extra lanes — the person opens it in REAPER
 * to re-voice and refine, so anything we invent here becomes something they
 * have to undo before they can work.
 *
 * Format notes worth keeping, taken from real REAPER files rather than guessed:
 * tracks and items are `<TAG ...>` blocks closed by a bare `>`, indentation is
 * two spaces per level, a string containing a space must be double-quoted, and
 * every track and item carries a `{GUID}`. Volumes are linear multipliers, not
 * decibels (`VOLPAN 1` is 0 dB), which is the one conversion that silently
 * ruins a mix if it is missed.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { projectDir, safeName } from '../project/paths.js'

export const RPP_DIR = 'rpp'
/** Written into the header verbatim; REAPER only reads it as "last saved by". */
const REAPER_VERSION = '"7.56/win64"'

/**
 * Horizontal zoom for the opening view.
 *
 * REAPER stores this as pixels per second, which is why an empty project uses a
 * large number (100) and a long one uses a small number. We do not know the
 * window width at export time, so we assume a typical arrange width and fit the
 * whole project into it with a little room to spare — the person can always
 * scroll out, but opening on an empty hour of timeline is what makes an export
 * look broken.
 */
export const ASSUMED_VIEWPORT_PX = 3000

export function zoomForDuration(durationSec) {
  const seconds = Number(durationSec)
  // A project shorter than this still opens on a usable stretch rather than
  // filling the window with half a second.
  const span = Math.max(Number.isFinite(seconds) && seconds > 0 ? seconds : 0, 20) * 1.08
  const zoom = ASSUMED_VIEWPORT_PX / span
  return Math.max(0.05, Math.min(200, Math.round(zoom * 1e6) / 1e6))
}

/** Longest clip end, which is what "how long is this project" means here. */
export function projectDuration(project) {
  let end = 0
  for (const track of project?.tracks ?? []) {
    for (const clip of track?.items ?? []) {
      const stop = (Number(clip?.startSec) || 0) + Math.max(0, (Number(clip?.outSec) || 0) - (Number(clip?.inSec) || 0))
      if (Number.isFinite(stop) && stop > end) end = stop
    }
  }
  return end
}

/** `10^(dB/20)`: RPP stores a multiplier where the clip bay stores decibels. */
export function dbToGain(db) {
  const value = Number(db)
  if (!Number.isFinite(value)) return 1
  return 10 ** (value / 20)
}

/** Seconds, printed without exponent or trailing noise. */
function sec(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return '0'
  return String(Math.round(n * 1e6) / 1e6)
}

/**
 * A string as RPP wants it: quoted when it contains whitespace, and with the
 * characters that would end the field early removed. A track named `a "b" c`
 * must not be able to break the block it sits in.
 */
export function rppString(value) {
  const raw = String(value ?? '').replace(/[\r\n]/g, ' ').trim()
  if (!raw) return ''
  return /\s/.test(raw) ? `"${raw.replace(/"/g, "'")}"` : raw
}

/** `{XXXXXXXX-XXXX-...}`, the form REAPER writes. */
export function newGuid() {
  return `{${randomUUID().toUpperCase()}}`
}

/**
 * Fade line. Field 1 is the curve type and field 2 is the length in seconds —
 * there is no separate "has a fade" flag, a fade of zero seconds *is* no fade.
 * Writing the length into the wrong field is invisible in the file and turns
 * every fade into nothing.
 */
function fadeLine(kind, seconds) {
  const length = Number(seconds)
  const value = Number.isFinite(length) && length > 0 ? length : 0
  return `      ${kind} 1 ${sec(value)} 0 1 0 0 0`
}

/**
 * One clip as an ITEM block.
 *
 * `position` is where it starts on the timeline, `length` how much of the
 * source it plays, and `offset` where inside the source it begins — the same
 * three numbers the clip bay keeps as startSec / (outSec - inSec) / inSec.
 */
export function itemBlock(clip, { file }) {
  const position = Number(clip?.startSec) || 0
  const inSec = Number(clip?.inSec) || 0
  const outSec = Number(clip?.outSec)
  const length = Number.isFinite(outSec) && outSec > inSec ? outSec - inSec : 0
  const gain = dbToGain(clip?.gainDb)
  const pan = Math.max(-1, Math.min(1, Number(clip?.pan) || 0))
  const lines = [
    '    <ITEM',
    `      POSITION ${sec(position)}`,
    '      SNAPOFFS 0',
    `      LENGTH ${sec(length)}`,
    '      LOOP 0',
    '      ALLTAKES 0',
    fadeLine('FADEIN', clip?.fadeInSec),
    fadeLine('FADEOUT', clip?.fadeOutSec),
    `      MUTE ${clip?.muted ? 1 : 0} 0`,
    '      SEL 0',
    `      IGUID ${newGuid()}`,
    '      IID 1',
  ]
  const name = rppString(clip?.label)
  if (name) lines.push(`      NAME ${name}`)
  lines.push(
    `      VOLPAN ${gain} ${pan} 1 -1`,
    `      SOFFS ${sec(inSec)}`,
    '      PLAYRATE 1 1 0 -1 0 0.0025',
    '      CHANMODE 0',
    `      GUID ${newGuid()}`,
    '      <SOURCE WAVE',
    // Relative to the .rpp file, which lives one level below the project folder.
    `        FILE "../${file}"`,
    '      >',
    '    >',
  )
  return lines
}

/** One track with its clips, named exactly as the clip bay names it. */
export function trackBlock(track, { fileFor }) {
  const guid = newGuid()
  const lines = [
    `  <TRACK ${guid}`,
    `    NAME ${rppString(track?.name) || 'Track'}`,
    '    PEAKCOL 16576',
    '    BEAT -1',
    '    AUTOMODE 0',
    `    VOLPAN 1 0 -1 -1 1`,
    `    MUTESOLO ${track?.muted ? 1 : 0} ${track?.solo ? 1 : 0} 0`,
    '    IPHASE 0',
    '    PLAYOFFS 0 1',
    '    ISBUS 0 0',
    '    BUSCOMP 0 0 0 0 0',
    // No FREEMODE, no FIXEDLANES, no ITEMLANES, no YPOS on the items: that
    // whole family is REAPER 7's fixed item lanes, and a track without those
    // lines is an ordinary single-lane track that plays one item after another
    // — which is exactly what the clip bay is.
    '    SEL 0',
    '    REC 0 0 0 0 0 0 0 0',
    '    TRACKHEIGHT 86 0 1 0 0 0 0',
    '    NCHAN 2',
    '    FX 1',
    `    TRACKID ${guid}`,
    '    PERF 0',
    '    MIDIOUT -1',
    '    MAINSEND 1 0',
  ]
  for (const clip of track?.items ?? []) {
    const file = fileFor(clip)
    if (!file) continue
    lines.push(...itemBlock(clip, { file }))
  }
  lines.push('  >')
  return lines
}

/**
 * The whole project as RPP text.
 *
 * `lookup` maps a material id to its file inside the project folder; a clip
 * whose material is missing is skipped rather than written as a broken item —
 * REAPER would show it as an offline take, which reads as a bug in our export.
 */
export function buildRpp(project, { lookup, sampleRate }) {
  const stamp = Math.floor(Date.now() / 1000)
  const duration = projectDuration(project)
  const lines = [
    `<REAPER_PROJECT 0.1 ${REAPER_VERSION} ${stamp} 0`,
    '  <NOTES 0 2',
    '  >',
    '  RIPPLE 0 0',
    '  GROUPOVERRIDE 0 0 0 0',
    '  AUTOXFADE 129',
    '  ENVATTACH 3',
    '  POOLEDENVATTACH 0',
    '  PEAKGAIN 1',
    '  FEEDBACK 0',
    '  PANLAW 1',
    '  PROJOFFS 0 0 0',
    '  MAXPROJLEN 0 600',
    '  TIMEMODE 0 5 0 30 0 0 0 0',
    '  PANMODE 3',
    '  CURSOR 0',
    `  ZOOM ${zoomForDuration(duration)} 0 0`,
    '  VZOOMEX 6 0',
    '  USE_REC_CFG 0',
    '  RECMODE 1',
    '  LOOP 1',
    '  LOOPGRAN 0 4',
    '  RECORD_PATH "Media" "Record"',
    '  RENDER_FILE ""',
    '  RENDER_PATTERN ""',
    '  RENDER_FMT 0 2 0',
    '  RENDER_1X 0',
    '  RENDER_RANGE 1 0 0 18 1000',
    '  RENDER_RESAMPLE 3 0 1',
    '  RENDER_ADDTOPROJ 0',
    '  RENDER_STEMS 0',
    '  RENDER_DITHER 0',
    '  TIMELOCKMODE 0',
    '  TEMPOENVLOCKMODE 0',
    '  ITEMMIX 1',
    '  DEFPITCHMODE 589824 0',
    '  TAKELANE 1',
    `  SAMPLERATE ${Number(sampleRate) || 48000} 1 0`,
    '  INTMIXMODE 1',
    '  LOCK 1',
    '  <METRONOME 6 2',
    '    VOL 0.25 0.125',
    '    BEATLEN 4',
    '    FREQ 800 1600 1',
    '    SAMPLES "" ""',
    '  >',
  ]
  for (const track of project?.tracks ?? []) {
    lines.push(...trackBlock(track, { fileFor: (clip) => lookup(clip?.material) }))
  }
  lines.push('>', '')
  return lines.join('\n')
}

/** `<project>/rpp/<title>.rpp`, replaced on every click. */
export async function exportProjectRpp({ workspaceRoot, projectId, project, lookup }) {
  const dir = join(projectDir(workspaceRoot, projectId), RPP_DIR)
  const title = safeName(String(project?.name ?? '').trim(), 'project')
  const text = buildRpp(project, { lookup, sampleRate: project?.sampleRate })
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${title}.rpp`)
  await writeFile(file, text, 'utf8')
  // `dir` is the absolute folder, so the panel can say where the file went —
  // the MIDI export reports its folder the same way, and "rpp/" alone does not
  // tell anyone where to look.
  return {
    file: `${RPP_DIR}/${title}.rpp`.replace(/\\/g, '/'),
    dir,
    bytes: Buffer.byteLength(text),
  }
}
