import { gridMarks, snapTime } from '../../project/music-grid.js'
import { useMemo } from 'react'
/**
 * The timeline surface (plan M5.2–M5.4).
 *
 * Track heads on the left, a time ruler on top, one canvas per clip, a playhead
 * driven by the transport, and pointer editing: drag a clip to move it, drag an
 * edge to trim it.
 *
 * Geometry: seconds map to pixels through one `scale`. Every clip is positioned
 * with `left = (startSec - scrollSec) * scale` and sized `lengthSec * scale`;
 * zoom only changes `scale`, which is why zooming never re-reads a peak file.
 *
 * A drag previews locally (the clip follows the pointer) and commits once on
 * release, so the project and its history see one edit, not one per frame.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { h, S, Btn, C, Slider, useSurface } from '../ui.js'
import { t } from '../i18n.js'
import { itemLengthSec, contentEndSec } from './serialize.js'
import { drawClipWaveform } from './waveform.js'
import { usePeaks } from './peaks.js'
import { itemLength, itemEnd } from './edit.js'
import { trackStyles, FAMILY_LABEL } from './track-style.js'
import { tr } from './copy.js'
import { canEditScore, currentPianoRoll, scoreTargets, subscribePianoRoll } from './roll-hook.js'

// Two row heights, chosen by the person, never by selection. An "active" row used
// to be 16px taller, which made the one track someone had just clicked stand out —
// that read as a bug, not as emphasis (and it fired on Alt-drag range selection
// too, so selecting a range silently changed the row height).
//
// 交互稿 二稿 §3 asks for 标准 / 紧凑 two tiers: 54px and 40px in the draft. The
// standard tier is 52 here because every pixel of it is budgeted against the
// 1366×768 case the layout was measured in; 52 gives the draft's nine tracks more
// room, not less, and the compact tier is exactly the 40 it names.
export const TRACK_HEIGHT = 52
export const TRACK_HEIGHT_COMPACT = 40

function wholeRows(height, rowHeight) {
  return Math.floor(height / rowHeight)
}
// The track head's starting width. It is a default, not a constant: the head
// holds a name, M/S/FX/✕ and two faders, which does not fit in 148px once the
// numbers reach two digits, and the person can drag the divider to whatever they
// want. What is fixed is the range, so a drag cannot hide the timeline or squeeze
// the head down to nothing.
const HEAD_WIDTH = 148
const HEAD_MIN = 120
const HEAD_MAX = 340
const RULER_HEIGHT = 22
const EDGE_GRAB = 6

/**
 * The registered 卷帘窗, if this build has one.
 *
 * `registerPianoRoll` is called at plugin load, which is before this renders, so
 * the first paint already knows. The subscription is for the other order: a
 * registration that lands after mount, or a dev-time re-register.
 */
function usePianoRoll() {
  const [roll, setRoll] = useState(() => currentPianoRoll())
  useEffect(() => subscribePianoRoll(() => setRoll(currentPianoRoll())), [])
  return roll
}

/** Pick a ruler step that keeps labels at least ~70 px apart. */
export function rulerStep(scale) {
  const candidates = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300]
  for (const step of candidates) {
    if (step * scale >= 70) return step
  }
  return 600
}

/** m:ss.d, the shape a timeline ruler wants. */
export function rulerLabel(seconds, step) {
  const total = Math.max(0, Number(seconds) || 0)
  const minutes = Math.floor(total / 60)
  const rest = total - minutes * 60
  const decimals = step < 1 ? 1 : 0
  return `${minutes}:${rest.toFixed(decimals).padStart(decimals ? 4 : 2, '0')}`
}

/** m:ss.s for the transport readout. */
export function clockLabel(seconds) {
  const total = Math.max(0, Number(seconds) || 0)
  const minutes = Math.floor(total / 60)
  const rest = total - minutes * 60
  return `${minutes}:${rest.toFixed(1).padStart(4, '0')}`
}

function ClipCanvas({ peaks, inSec, outSec, width, height, color }) {
  const ref = useRef(null)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const ratio = Math.min(2, Math.max(1, globalThis.devicePixelRatio || 1))
    canvas.width = Math.max(1, Math.round(width * ratio))
    canvas.height = Math.max(1, Math.round(height * ratio))
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
    drawClipWaveform(ctx, { peaks, inSec, outSec, width, height, color })
  }, [peaks, inSec, outSec, width, height, color])
  return h('canvas', {
    ref,
    style: { position: 'absolute', left: 0, top: 0, width, height, display: 'block' },
  })
}

function Ruler({ scale, durationSec, onSeek, beats, display, height }) {
  const step = rulerStep(scale)
  const marks = []
  if (display !== 'bars') for (let at = 0; at <= durationSec; at += step) {
    const x = at * scale
    marks.push(h('div', {
      key: at,
      style: { position: 'absolute', left: x, top: height - RULER_HEIGHT, width: 1, height: RULER_HEIGHT, background: C.border },
    }, h('span', {
      style: { position: 'absolute', left: 4, top: 2, fontSize: 10, color: C.muted, whiteSpace: 'nowrap' },
    }, rulerLabel(at, step))))
  }
  for (const { kind, sec, label } of beats) {
    marks.push(h('div', {
      key: 'b' + sec, 'data-grid-mark': kind,
      style: { position: 'absolute', left: sec * scale, top: 0, height: display === 'both' ? 17 : height,
        borderLeft: '1px solid ' + (kind === 'bar' ? C.accent : C.border), pointerEvents: 'none' },
    }, label && h('span', { style: { marginLeft: 4, color: kind === 'bar' ? C.accent : C.muted,
      fontSize: 11, fontWeight: kind === 'bar' ? 650 : 400 } }, label)))
  }
  return h('div', {
    style: { position: 'relative', height, overflow: 'hidden', borderBottom: `1px solid ${C.border}`, cursor: 'pointer' },
    onClick: (event) => {
      const box = event.currentTarget.getBoundingClientRect()
      onSeek((event.clientX - box.left) / scale)
    },
  }, marks)
}

function MiniEnvelopeOverlay({ item, width, height }) {
  const channels = [
    { key: 'gainDb', points: item.envelopes?.gainDb, min: -60, max: 24, stroke: '#6ea8ff' },
    { key: 'pan', points: item.envelopes?.pan, min: -2, max: 2, stroke: '#f0a44c' },
  ].filter((entry) => Array.isArray(entry.points) && entry.points.length > 0)
  if (!channels.length) return null
  const length = Math.max(0.001, lengthOf(item))
  return h('svg', {
    'data-clip-envelope-curves': item.id,
    width,
    height,
    style: { position: 'absolute', left: 0, top: 0, width, height, pointerEvents: 'none', zIndex: 1 },
  }, channels.map((channel) => {
    const points = channel.points
      .map((point) => ({
        time: Math.max(0, Math.min(length, Number(point.timeSec) || 0)),
        value: Math.max(channel.min, Math.min(channel.max, Number(point.value) || 0)),
      }))
      .sort((a, b) => a.time - b.time)
    const x = (time) => (time / length) * width
    const y = (value) => 3 + (1 - (value - channel.min) / (channel.max - channel.min)) * (height - 6)
    const poly = [...points]
    return [
      h('polyline', {
        key: channel.key,
        fill: 'none',
        stroke: channel.stroke,
        strokeWidth: 1.5,
        strokeOpacity: 0.92,
        points: poly.map((point) => `${x(point.time).toFixed(2)},${y(point.value).toFixed(2)}`).join(' '),
      }),
    ]
  }))
}

function lengthOf(item) {
  return itemLengthSec(item)
}

function Clip({ item, track, peaks, scale, height, color, selected, preview, audible = true, onPointerDown, onSelect, onOpen, onOpenEnvelope }) {
  const lengthSec = itemLengthSec(item)
  const dragging = preview && preview.itemId === item.id && preview.trackId === track.id
  const offset = dragging ? preview.deltaSec * scale : 0
  const width = Math.max(2, lengthSec * scale + (preview?.edge === 'end' ? offset : preview?.edge === 'start' ? -offset : 0))
  const left = item.startSec * scale + (preview?.edge === 'end' ? 0 : offset)

  const fadeIn = Math.min(width / 2, (Number(item.fadeInSec) || 0) * scale)
  const fadeOut = Math.min(width / 2, (Number(item.fadeOutSec) || 0) * scale)
  // `audible` is false when solo has silenced this track without touching its
  // mute flag. The mix has always honoured that (`resolveTrackGain`), but the
  // timeline showed every clip at full strength, so a soloed track looked
  // identical to a project where nothing was soloed — the person heard one
  // instrument and saw seven.
  const dimmed = track.muted || item.muted || !audible

  return h('div', {
    onPointerDown,
    onClick: (event) => { event.stopPropagation(); onSelect() },
    // A single click only selects. The right column stays as it is — someone
    // working with the column collapsed asked not to have it jump open on every
    // click — and a double click is the deliberate way in (方案 §3: 「收起后单击不
    // 主动展开，双击或点属性才打开」).
    onDoubleClick: (event) => { event.stopPropagation(); onOpen?.() },
    style: {
      position: 'absolute',
      left,
      top: 2,
      width,
      height: height - 4,
      borderRadius: 4,
      border: `1px solid ${selected ? C.accent : dimmed ? C.border : color}`,
      boxShadow: selected ? `0 0 0 1px ${C.accent}` : 'none',
      background: dimmed ? 'rgba(128,128,128,0.10)' : `${color}22`,
      overflow: 'hidden',
      opacity: item.muted ? 0.45 : 1,
      cursor: 'grab',
      touchAction: 'none',
    },
  },
    h(ClipCanvas, { peaks, inSec: item.inSec, outSec: item.outSec, width, height: height - 4, color }),
    fadeIn > 0
      ? h('div', { style: { position: 'absolute', left: 0, top: 0, width: fadeIn, height: '100%', background: 'linear-gradient(to right, rgba(0,0,0,0.55), transparent)' } })
      : null,
    fadeOut > 0
      ? h('div', { style: { position: 'absolute', right: 0, top: 0, width: fadeOut, height: '100%', background: 'linear-gradient(to left, rgba(0,0,0,0.55), transparent)' } })
      : null,
    h('span', {
      style: {
        position: 'absolute', left: 6, top: 1, fontSize: 10, color: 'inherit',
        maxWidth: Math.max(0, width - 48), overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        opacity: 0.85, pointerEvents: 'none',
      },
    }, item.label || item.id),
    h(MiniEnvelopeOverlay, { item, width, height: height - 4 }),
    h('div', {
      'data-edge': 'start',
      style: { position: 'absolute', left: 0, top: 0, width: EDGE_GRAB, height: '100%', cursor: 'ew-resize' },
    }),
    h('div', {
      'data-edge': 'end',
      style: { position: 'absolute', right: 0, top: 0, width: EDGE_GRAB, height: '100%', cursor: 'ew-resize' },
    }),
    onOpenEnvelope ? h('button', {
      type: 'button',
      'data-envelope-entry': item.id,
      title: tr('打开片段音量 / 声像包络曲线', 'Open clip volume / pan envelopes'),
      'aria-label': `${tr('包络', 'Envelopes')}: ${item.label || item.id}`,
      onPointerDown: (event) => event.stopPropagation(),
      onClick: (event) => {
        event.stopPropagation()
        onOpenEnvelope(track.id, item.id)
      },
      style: {
        position: 'absolute', right: 8, top: 2, zIndex: 3,
        padding: width >= 96 ? '1px 5px' : '1px 4px', fontSize: 9, lineHeight: 1.4,
        border: '1px solid rgba(110,168,255,0.7)', borderRadius: 4,
        background: 'rgba(22,28,40,0.82)', color: '#cfe2ff', cursor: 'pointer',
      },
    }, width >= 96 ? tr('∿ 包络', '∿ Curve') : '∿') : null,
  )
}

function TrackHead({ track, active, audible = true, height, headWidth = HEAD_WIDTH, levelDb = null, surface = '#ffffff', style = null, compact = false, showScoreEntry = false, onSelect, onEdit, onOpenSvc, onOpenScore }) {
  const [name, setName] = useState(track.name)
  const svcEntry = onOpenSvc && h(Btn, {
    onClick: event => { event.stopPropagation(); onOpenSvc() },
    title: tr('歌声转换', 'Convert vocal'),
    style: { padding: '0 4px', fontSize: 9, lineHeight: 1.5, flex: '0 0 auto',
      color: '#a5d6ff', borderColor: '#4c6e99', background: '#213953' },
  }, tr('换声', 'Voice'))
  const [editing, setEditing] = useState(false)

  useEffect(() => { setName(track.name) }, [track.name])

  const commitName = () => {
    setEditing(false)
    const value = name.trim()
    if (!value || value === track.name) { setName(track.name); return }
    onEdit({ kind: 'track-name', name: value })
  }

  return h('div', {
    onClick: onSelect,
    style: {
      // The head is exactly as tall as the track body. Left to itself its four
      // rows of controls grew to 81px and stretched every 52px row to 82px,
      // wasting 30px per track — the head is a header for the waveform, not a
      // mixer strip, so it must not be the tallest thing in the row.
      width: headWidth, height, flex: '0 0 auto', padding: '2px 6px', boxSizing: 'border-box',
      display: 'flex', flexDirection: 'column', gap: 1, justifyContent: 'center',
      borderRight: `1px solid ${C.border}`, cursor: 'pointer',
      overflow: 'hidden',
      // Frozen against horizontal scrolling: the head names the track and holds
      // its buttons, so it has to stay readable however far the timeline is
      // scrolled. The background must be opaque or the clips slide through it,
      // and it is read from the shell rather than hard-coded so the head follows
      // a light theme instead of sitting on it as a dark patch. The selected
      // tint is laid over that surface: `C.soft` is a 10% wash, so on its own it
      // let clips show through the head.
      position: 'sticky', left: 0, zIndex: 2,
      background: active ? `linear-gradient(${C.soft}, ${C.soft}), ${surface}` : surface,
      // The family's colour, as the 3px inset stripe the draft puts on every head:
      // it survives the head being dark, scrolled over, or out of focus.
      boxShadow: style ? `inset 3px 0 ${style.color}` : 'none',
      // A track silenced by someone else's solo greys out rather than
      // disappearing: it is still there to be clicked and un-soloed.
      opacity: audible ? 1 : 0.5,
    },
  },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 } },
      editing
        ? h('input', {
          autoFocus: true,
          value: name,
          onChange: (event) => setName(event.target.value),
          onBlur: commitName,
          onKeyDown: (event) => {
            if (event.key === 'Enter') commitName()
            if (event.key === 'Escape') { setName(track.name); setEditing(false) }
            event.stopPropagation()
          },
          onClick: (event) => event.stopPropagation(),
          style: { ...S.input, fontSize: 11, padding: '0 4px', flex: 1, minWidth: 0 },
        })
        : h('span', {
          onDoubleClick: (event) => { event.stopPropagation(); setEditing(true) },
          title: t('双击改名'),
          style: { fontSize: 11, fontWeight: 600, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        }, track.name),
      !showScoreEntry && svcEntry,
      // 改谱 lives on the head because the entry is per singing track (方案 §4).
      // It is drawn only when a 卷帘窗 is registered *and* this track has a sing
      // material — a build without the editor shows no button at all, rather than
      // a disabled one that explains itself in a tooltip.
      showScoreEntry
        ? h(Btn, {
          onClick: (event) => { event.stopPropagation(); onOpenScore?.() },
          title: tr('打开卷帘窗改谱', 'Open the note editor'),
          style: {
            padding: '0 4px', fontSize: 9, lineHeight: 1.5, flex: '0 0 auto',
            color: '#a5d6ff', borderColor: '#4c6e99', background: '#213953',
          },
        }, tr('改谱', 'Notes'))
        : null,
      h(Btn, {
        kind: track.muted ? 'primary' : 'plain',
        onClick: (event) => { event.stopPropagation(); onEdit({ kind: 'track-mute', muted: !track.muted }) },
        title: t('静音'),
        style: { padding: '0 4px', fontSize: 9, minWidth: 16, lineHeight: 1.4 },
      }, 'M'),
      h(Btn, {
        kind: track.solo ? 'primary' : 'plain',
        onClick: (event) => { event.stopPropagation(); onEdit({ kind: 'track-solo', solo: !track.solo }) },
        title: t('独奏'),
        style: { padding: '0 4px', fontSize: 9, minWidth: 16, lineHeight: 1.4 },
      }, 'S'),
      h(Btn, {
        onClick: (event) => { event.stopPropagation(); onEdit({ kind: 'track-delete' }) },
        title: t('删除轨道'),
        style: { padding: '0 3px', fontSize: 9, lineHeight: 1.4 },
      }, '✕'),
    ),
    // The measured level of what is on this track (improvement plan 03, I-38),
    // and the family that decides the colour. A track has no fader any more, so
    // this row is the whole story of how loud the group is.
    h('div', {
      title: levelDb === null ? t('这个轨道上的素材还没有测过电平') : t('这条轨上最响素材的实测电平'),
      style: {
        display: 'flex', alignItems: 'center', gap: 4, minWidth: 0,
        fontSize: 9, fontVariantNumeric: 'tabular-nums',
        color: levelDb === null ? C.muted : C.good,
      },
    },
      style
        ? h('span', { style: { color: style.color, fontWeight: 600, flex: '0 0 auto' } },
          FAMILY_LABEL[style.family]?.zh ?? '')
        : null,
      h('span', { style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
        levelDb === null ? t('电平未知') : `${levelDb.toFixed(1)} dBFS ${t('素材')}`),
      showScoreEntry && svcEntry,
    ),
  )
}

function TrackRow({ track, peaksById, scale, active, headWidth, rowHeight, style, compact, showScoreEntry = false, audible = true, levelDb = null, surface, onSelect, onEdit, onOpenSvc, onOpenScore, drag, selection, onClipPointerDown, onClipSelect, onClipOpen, onOpenEnvelope, range, onRangeStart }) {
  const height = rowHeight
  const band = range && range.trackId === track.id && range.toSec > range.fromSec
  return h('div', {
    style: { display: 'flex', borderBottom: `1px solid ${C.border}` },
  },
    h(TrackHead, { track, active, audible, height, headWidth, levelDb, surface, style, compact, showScoreEntry, onSelect, onEdit, onOpenSvc, onOpenScore }),
    // 空白的轨道区域就是框选/定位面：事件挂在轨道体本身，因为它在无片段处
    // 才是真正被点到的元素；片段自己会 stopPropagation，不会误触发。
    h('div', {
      style: { position: 'relative', height, flex: 1, overflow: 'hidden' },
      'data-track-body': true,
      onPointerDown: (event) => onRangeStart(event, track),
    },
      track.items.map((item) => h(Clip, {
        key: item.id,
        item,
        track,
        peaks: peaksById.get(item.material),
        scale,
        height,
        color: style?.color,
        audible,
        selected: selection?.itemId === item.id,
        preview: drag.preview,
        onSelect: () => onClipSelect(track.id, item.id),
        onOpen: () => onClipOpen?.(track.id, item.id),
        onOpenEnvelope,
        onPointerDown: (event) => onClipPointerDown(event, track, item),
      })),
      // The range the person dragged: drawn behind nothing, on top of the clips,
      // so it is obvious which stretch 添加到对话 will cite.
      band
        ? h('div', {
          style: {
            position: 'absolute',
            top: 0,
            bottom: 0,
            left: range.fromSec * scale,
            width: Math.max(1, (range.toSec - range.fromSec) * scale),
            background: 'rgba(79,124,255,0.22)',
            borderLeft: `1px solid ${C.accent}`,
            borderRight: `1px solid ${C.accent}`,
            pointerEvents: 'none',
          },
        })
        : null,
    ),
  )
}

export function Timeline({ root, projectId, project, materials, transport, onEdit, selection, onSelect, onClipOpen, onOpenEnvelope, onOpenSvc, onOpenScore, onMentionPayload, refreshMaterials, onUndo, onRedo, range, onRange, onClearSelection, scale = 60, onScale, fitToken = 0, rowHeight = TRACK_HEIGHT, onVisibleSpan, keyboardSuspended = false }) {
  const [activeTrackId, setActiveTrackId] = useState(project.tracks[0]?.id ?? null)
  const [headWidth, setHeadWidth] = useState(HEAD_WIDTH)
  const peaksById = usePeaks(root, projectId, materials)
  // Measured level per material, so a track head can show how loud its group is
  // without reading every clip (improvement plan 03, I-38).
  const levelByMaterial = new Map(
    (materials ?? []).map((material) => [material.id, typeof material.rmsDb === 'number' ? material.rmsDb : null]),
  )
  // Family and shade per track, read from the materials rather than the category
  // alone (see track-style.js).
  const materialById = new Map((materials ?? []).map((material) => [material.id, material]))
  const styles = trackStyles(project.tracks, materialById)
  const compact = rowHeight < TRACK_HEIGHT
  // 卷帘窗 is developed elsewhere; this build may have no implementation at all,
  // in which case no track ever shows 改谱 (see roll-hook.js for the contract).
  const roll = usePianoRoll()
  const trackLevel = (track) => {
    let loudest = null
    for (const item of track.items ?? []) {
      const value = levelByMaterial.get(item.material)
      if (typeof value === 'number' && (loudest === null || value > loudest)) loudest = value
    }
    return loudest
  }
  const duration = Math.max(contentEndSec(project), 1)
  const grid = project.musicGrid
  const rulerHeight = grid?.display === 'both' ? 40 : RULER_HEIGHT
  const [viewport, setViewport] = useState({ x: 0, width: 1600 })
  const beats = useMemo(() => gridMarks(grid, Math.max(0, (viewport.x - 80) / scale),
    Math.min(duration, (viewport.x + viewport.width + 80) / scale), scale), [grid, viewport, duration, scale])
  // 标尺、轨道空白、轨道下方空白画布共用同一个定位入口（播放中定位不暂停）。
  const seekTo = useCallback((seconds) => {
    transport?.seek?.(Math.max(0, Math.min(duration, snapTime(grid, seconds))))
  }, [grid, transport, duration])
  const positionSec = transport?.positionSec ?? 0

  // The track heads and the sticky ruler must be opaque, and their colour has
  // to come from the shell's own background instead of a hard-coded dark value:
  // a dark strip on a light page is what made the timeline look broken
  // (2026-11-10).
  const surface = useSurface()

  const dragRef = useRef(null)
  const rangeRef = useRef(null)
  const [rangeDrag, setRangeDrag] = useState(false)
  const headDragRef = useRef(null)
  const [headDragging, setHeadDragging] = useState(false)

  // Which tracks can actually be heard. Solo is exclusive once anything is
  // soloed, and mute wins over solo — the same rule `resolveTrackGain` applies to
  // the mixer and the renderer. The timeline has to say so too: soloing a track
  // silently gagged every other one while their clips still looked healthy, so
  // the picture disagreed with the sound.
  const anySolo = project.tracks.some((track) => track.solo === true)
  const audibleByTrack = new Map(project.tracks.map((track) => [
    track.id,
    !(track.muted === true || (anySolo && track.solo !== true)),
  ]))

  /**
   * Dragging across a track selects a time range on that track — one of the three
   * selections spec §9.3 supports, and the one the acceptance script uses
   * ("框选鼓组 20–35 秒").
   *
   * The gesture is reachable two ways: pressing on an empty stretch of the track,
   * or Shift/Alt-dragging a clip, which is the only option when one clip covers
   * the whole track. Both resolve the coordinates against the track body, so the
   * range means the same thing either way.
   *
   * The band is committed when the pointer is released, as one range, so moving
   * the pointer does not spam the parent with new state per frame.
   */
  const startRange = useCallback((event, track) => {
    const box = event.target?.closest?.('[data-track-body]')?.getBoundingClientRect()
      ?? event.currentTarget?.getBoundingClientRect?.()
    if (!box) return
    const at = Math.max(0, Math.min(duration, snapTime(grid, (event.clientX - box.left) / scale)))
    rangeRef.current = { trackId: track.id, anchorSec: at, pointerId: event.pointerId, startX: event.clientX }
    setRangeDrag(true)
    onRange?.({ trackId: track.id, fromSec: at, toSec: at })
  }, [grid, duration, scale, onRange])

  /**
   * Dragging the divider between a track head and its waveform changes how wide
   * the heads are.
   *
   * The heads were a fixed 148px, which is enough for a short name but not for
   * `M/S/FX/✕` plus two faders once the numbers grow — and the user asked for it,
   * having found the `↔` cursor there. That cursor was a clip's trim handle: a
   * clip starting at 0s has its left edge exactly against the head, so the handle
   * sat where a divider would be. Giving the divider its own hit area above the
   * tracks (the ruler corner) makes the gesture honest instead of a misfire.
   */
  const startHeadDrag = useCallback((event) => {
    event.preventDefault()
    event.stopPropagation()
    headDragRef.current = { startX: event.clientX, startWidth: headWidth }
    setHeadDragging(true)
  }, [headWidth])

  useEffect(() => {
    if (!headDragging) return undefined
    const move = (event) => {
      const head = headDragRef.current
      if (!head) return
      const next = Math.max(HEAD_MIN, Math.min(HEAD_MAX, head.startWidth + (event.clientX - head.startX)))
      setHeadWidth(next)
    }
    const finish = () => {
      headDragRef.current = null
      setHeadDragging(false)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
    }
  }, [headDragging])

  useEffect(() => {
    if (!rangeDrag) return undefined
    const move = (event) => {
      const current = rangeRef.current
      if (!current || current.pointerId !== event.pointerId) return
      const target = event.target
      const box = target?.closest?.('[data-track-body]')?.getBoundingClientRect()
      if (!box) return
      const at = Math.max(0, Math.min(duration, snapTime(grid, (event.clientX - box.left) / scale)))
      onRange?.({
        trackId: current.trackId,
        fromSec: Math.min(current.anchorSec, at),
        toSec: Math.max(current.anchorSec, at),
      })
    }
    const finish = (event) => {
      const current = rangeRef.current
      rangeRef.current = null
      setRangeDrag(false)
      if (!current) return
      // 按"指针有没有移动"区分单击和框选：单击空白既清掉选择（等于 Esc），
      // 又和标尺一样在那个横坐标定位；真的拖动框选就只留范围，不做定位。
      const moved = Math.abs((event?.clientX ?? current.startX) - current.startX) > 3
      if (event?.type === 'pointerup' && !moved) {
        onRange?.(null)
        onClearSelection?.()
        seekTo(current.anchorSec)
      }
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
    }
  }, [grid, rangeDrag, scale, duration, onRange, range, onClearSelection, seekTo])

  const onCommit = useCallback((deltaSec, payload) => {
    onEdit?.({ kind: payload.kind, deltaSec, trackId: payload.trackId, itemId: payload.itemId, edge: payload.edge })
  }, [onEdit])

  const startDrag = useCallback((event, track, item) => {
    event.preventDefault()
    event.stopPropagation()
    // Shift or Alt turns the same gesture into a range selection. A track that is
    // covered by one long clip has no empty stretch to press on, so the modifier
    // is the only way to cite a range there (spec §8.1, §15 step 6).
    if (event.shiftKey || event.altKey) {
      startRange(event, track)
      return
    }
    onSelect?.(track.id, item.id)
    const edge = event.target?.dataset?.edge
    dragRef.current = {
      startX: event.clientX,
      pointerId: event.pointerId,
      origin: edge === 'end' ? item.startSec + itemLengthSec(item) : item.startSec,
      payload: { kind: edge ? 'trim' : 'move', trackId: track.id, itemId: item.id, edge },
    }
    setDrag({ kind: edge ? 'trim' : 'move', trackId: track.id, itemId: item.id, edge, deltaSec: 0 })
  }, [onSelect, startRange])

  const [drag, setDrag] = useState(null)

  useEffect(() => {
    if (!drag) return undefined
    const move = (event) => {
      const current = dragRef.current
      if (!current || current.pointerId !== event.pointerId) return
      const raw = (event.clientX - current.startX) / scale
      const deltaSec = grid?.snap && raw !== 0 ? Math.max(0, snapTime(grid, current.origin + raw)) - current.origin : raw
      current.deltaSec = deltaSec
      current.moved = current.moved || Math.abs(event.clientX - current.startX) > 2
      setDrag({ ...current.payload, deltaSec })
    }
    const finish = (event) => {
      const current = dragRef.current
      if (!current || current.pointerId !== event.pointerId) return
      dragRef.current = null
      setDrag(null)
      if (current.moved && Math.abs(current.deltaSec) > 1e-4) {
        onCommit(current.deltaSec, current.payload)
      }
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
    }
  }, [grid, drag, scale, onCommit])

  // Delete / Ctrl+D act on the selection; Ctrl+Z / Ctrl+Shift+Z walk the history;
  // Escape clears the selection and any dragged range.
  useEffect(() => {
    if (keyboardSuspended) return
    const onKey = (event) => {
      const tag = event.target?.tagName
      // Escape is checked before the typing guard on purpose. After editing a
      // field in the properties panel the focus sits in an `<input>`, and the
      // guard below would swallow the key — so the one gesture the person would
      // reach for to leave the selection did nothing exactly when they had just
      // been editing it.
      if (event.key === 'Escape') {
        event.preventDefault()
        if (tag === 'INPUT' || tag === 'TEXTAREA' || event.target?.isContentEditable) event.target.blur()
        onClearSelection?.()
        return
      }
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target?.isContentEditable) return
      const mod = event.ctrlKey || event.metaKey
      if (mod && (event.key === 'z' || event.key === 'Z')) {
        event.preventDefault()
        if (event.shiftKey) onRedo?.()
        else onUndo?.()
        return
      }
      if (!selection?.itemId) return
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault()
        onEdit?.({ kind: 'delete', trackId: selection.trackId, itemId: selection.itemId })
      } else if (mod && (event.key === 'd' || event.key === 'D')) {
        event.preventDefault()
        onEdit?.({ kind: 'duplicate', trackId: selection.trackId, itemId: selection.itemId })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selection, onEdit, onUndo, onRedo, onClearSelection, keyboardSuspended])

  useEffect(() => {
    if (keyboardSuspended) return
    const onKey = (event) => {
      const target = event.target
      const tag = target?.tagName
      // Space belongs to the transport, always. Only a field that is being typed
      // into may keep it.
      //
      // A focused button is the case that matters: after clicking 静音 the button
      // keeps focus, and the browser activates it on Space, so the transport key
      // silently toggles mute instead. Bailing out on BUTTON (tried first) is
      // wrong for the same reason in reverse — Space would then do nothing at all.
      // The answer is to consume the key and drop the focus, so the next Space
      // goes straight to the transport.
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return
      if (event.code === 'Space') {
        event.preventDefault()
        if (tag === 'BUTTON' || tag === 'A') target.blur()
        if (transport?.playing) transport.pause()
        else transport?.play?.()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [transport, keyboardSuspended])

  const dragPreview = drag ? { edge: drag.edge, trackId: drag.trackId, itemId: drag.itemId, deltaSec: drag.deltaSec } : null
  const playheadX = positionSec * scale
  // 视口高度（像素）：轨道下方那块空白要一直铺到横向滚动条，得知道它有多高。
  const [trackAreaHeight, setTrackAreaHeight] = useState(0)
  // 空白画布上的按下点，用来区分"单击定位"和"拖动"（拖动不跳）。
  const blankDownRef = useRef(null)
  // 最后一条轨道下方到横向滚动条之间的空白：点它和点标尺是同一个横坐标定位。
  const blankHeight = Math.max(0, trackAreaHeight - project.tracks.length * (rowHeight + 1))
  // How many whole rows the person can actually see. The answer is measured, not
  // guessed: the view height depends on the host's composer, the dock and the
  // window, and 方案 §3 asks for at least nine standard rows in the reference
  // window — a number only worth printing if it is the real one.
  const scrollerRef = useRef(null)
  const [visibleRows, setVisibleRows] = useState(0)
  // 适应之后横向回到起点：时间轴可能仍然比视口宽（超长工程触到缩放下限），
  // 这时浏览器不会自己归零，必须显式滚回最左边。
  useEffect(() => {
    const node = scrollerRef.current
    if (node) node.scrollLeft = 0
  }, [fitToken])
  useEffect(() => {
    const node = scrollerRef.current
    if (!node) return undefined
    const read = () => {
      const ruler = node.firstElementChild?.firstElementChild
      const height = Math.max(0, node.clientHeight - (ruler?.offsetHeight ?? rulerHeight))
      // The outer row includes a 1px separator in addition to the track body.
      setVisibleRows(wholeRows(height, rowHeight + 1))
      setTrackAreaHeight(height)
      setViewport({ x: node.scrollLeft, width: node.clientWidth })
      // The time window the timeline actually shows: the scrolling width minus
      // the track heads, divided by the current scale. The zoom readout prints
      // this instead of a pixels-per-second figure only a programmer reads.
      onVisibleSpan?.(Math.max(0, node.clientWidth - headWidth) / scale)
    }
    read()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(read)
    observer.observe(node)
    return () => observer.disconnect()
  }, [rulerHeight, rowHeight, headWidth, scale, onVisibleSpan])

  // 滚轮分区：左侧轨道头竖向滚动；时间尺、片段、轨道内空白、下方空白一律
  // 横向滚动（与卷帘窗同向：向下滚=往后）。触控板横向手势照旧，修饰键留给
  // 浏览器，外层页面不会被带着滚。
  useEffect(() => {
    const node = scrollerRef.current
    if (!node) return undefined
    const onWheel = (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
      const rect = node.getBoundingClientRect()
      if (event.clientX < rect.left || event.clientX > rect.right) return
      event.preventDefault()
      if (event.clientX < rect.left + headWidth) {
        node.scrollTop += event.deltaY
        return
      }
      const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
      node.scrollLeft += delta
    }
    node.addEventListener('wheel', onWheel, { passive: false })
    return () => node.removeEventListener('wheel', onWheel)
  }, [headWidth])

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6, flex: 1, minHeight: 0 } },
    // The transport moved into the panel's tool row (交互稿 二稿 §3: 标题行只放
    // 返回、工程名、保存、撤销重做、添加到对话、导出；播放与缩放归工具栏). What is
    // left here is the track area itself, so every pixel of this component is
    // height the person can see a track in.
    transport?.error ? h('div', { style: S.notice('error') }, transport.error) : null,
    h('div', {
      ref: scrollerRef,
      onScroll: e => setViewport({ x: e.currentTarget.scrollLeft, width: e.currentTarget.clientWidth }),
      // The only scrolling area in the panel: the transport row above and the
      // ruler inside stay put, so the person never loses the time reference
      // while scrolling a tall project.
      style: {
        border: `1px solid ${C.border}`, borderRadius: 8, overflow: 'auto',
        flex: 1, minHeight: 0, background: C.softer,
      },
    },
      h('div', { style: { width: headWidth + duration * scale, minWidth: '100%', position: 'relative' } },
        h('div', {
          // Sticky ruler: it is the one thing that must stay visible while the
          // tracks scroll under it (the "frozen pane" the user asked for).
          style: {
            display: 'flex', position: 'sticky', top: 0, zIndex: 2,
            background: surface, borderBottom: `1px solid ${C.border}`,
          },
        },
          h('div', {
            // The ruler's corner stays put on both axes, or the labels would
            // slide under it when the timeline scrolls sideways.
            style: {
              width: headWidth, flex: '0 0 auto', borderRight: `1px solid ${C.border}`,
              position: 'sticky', left: 0, zIndex: 3, background: surface,
              cursor: 'col-resize',
            },
            title: t('拖动调整轨道头宽度'),
            onPointerDown: startHeadDrag,
          }),
          h('div', { style: { flex: 1, position: 'relative' } },
            h(Ruler, { scale, durationSec: duration, onSeek: seekTo, display: grid?.display, beats, height: rulerHeight }),
          ),
        ),
        project.tracks.length === 0
          ? h('p', { style: { ...S.desc, padding: '16px 12px' } }, t('这个工程还没有轨道。'))
          : project.tracks.map((track) => h(TrackRow, {
            key: track.id,
            track,
            peaksById,
            scale,
            rowHeight,
            style: styles.get(track.id) ?? null,
            compact,
            showScoreEntry: Boolean(roll) && (roll.canEdit
              ? Boolean(roll.canEdit(track, materialById))
              : canEditScore(track, materialById)),
            // The context is built here, where the arrangement and the transport
            // already are; the panel decides what to do with it.
            onOpenSvc: onOpenSvc && track.items.some(i => {
              const m = materialById.get(i.material)
              return m && (m.kind === 'sing' || track.category === 'tts' || selection?.itemId === i.id)
            }) ? () => {
              const item = track.items.length === 1 ? track.items[0] : track.items.find(i => i.id === selection?.itemId)
              onOpenSvc(track, item, materialById.get(item?.material))
            } : undefined,
            onOpenScore: () => onOpenScore?.({
              root,
              projectId,
              project,
              track,
              materials,
              targets: scoreTargets(track, materialById),
              selection,
              onEdit,
              transport,
              // 应用改谱后重新读素材索引，波形与电平立刻跟上新素材 (方案 §4 第 5 条)。
              refreshMaterials,
              // 卷帘窗把「所选音+歌词」发布回来，添加到对话用它 (方案 §4 第 6 条)。
              onMentionPayload,
            }),
            headWidth,
            audible: audibleByTrack.get(track.id) !== false,
            levelDb: trackLevel(track),
            active: track.id === activeTrackId,
            onSelect: () => setActiveTrackId(track.id),
            onEdit: (request) => onEdit?.({ ...request, trackId: track.id }),
            drag: { preview: dragPreview },
            selection,
            onClipPointerDown: startDrag,
            onClipSelect: (trackId, itemId) => onSelect?.(trackId, itemId),
            onClipOpen,
            onOpenEnvelope,
            range,
            surface,
            onRangeStart: startRange,
          })),
        // 轨道下方整块空白也是定位面：从轨道头右边界开始，到时间轴右边界、
        // 一直到横向滚动条。按下位置记下来，抬起时没移动才算单击，拖动不跳。
        blankHeight > 0 ? h('div', {
          'data-timeline-blank': true,
          style: { marginLeft: headWidth, height: blankHeight, cursor: 'pointer' },
          onPointerDown: (event) => {
            if (event.button !== 0) return
            blankDownRef.current = { x: event.clientX, pointerId: event.pointerId }
          },
          onPointerUp: (event) => {
            const start = blankDownRef.current
            blankDownRef.current = null
            if (!start || start.pointerId !== event.pointerId) return
            if (Math.abs(event.clientX - start.x) > 3) return
            const box = event.currentTarget.getBoundingClientRect()
            seekTo((event.clientX - box.left) / scale)
            onClearSelection?.()
          },
        }) : null,
        beats.map(({ sec, kind }) => h('div', { key: sec, 'data-grid-line': kind, style: {
          position: 'absolute', pointerEvents: 'none', top: rulerHeight, bottom: 0, left: headWidth + sec * scale,
          width: 1, zIndex: 1, background: kind === 'bar' ? C.accent : 'currentColor',
          opacity: kind === 'bar' ? 0.55 : kind === 'beat' ? 0.18 : 0.085,
        } })),
        h('div', {
          style: {
            position: 'absolute', top: 0, bottom: 0, width: 1, zIndex: 1,
            left: headWidth + playheadX, background: C.accent, pointerEvents: 'none',
          },
        }),
      ),
    ),
    // The capacity line from 交互稿 二稿 §3: 「完整可见 9 / 13 轨」. It answers
    // "why is there a compact mode" in place, with a measured number — and no
    // pixel figure, which says nothing to the person editing the track.
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, minHeight: 14, fontSize: 10, color: C.muted } },
      h('span', null, `${tr('完整可见', 'Fully visible')} ${Math.min(visibleRows, project.tracks.length)} / ${project.tracks.length} ${t('轨')}`),
      h('span', { style: { flex: 1 } }),
    ),
  )
}
