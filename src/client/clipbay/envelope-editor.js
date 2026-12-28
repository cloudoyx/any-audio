/**
 * Visual volume / pan envelope editor for one clip.
 *
 * A non-modal card floats over the lower timeline so transport, Save and Undo
 * stay reachable while editing. Curves are straight segments between points,
 * evaluated with endpoint hold; committed edits go through the panel edit entry
 * (project history + draft autosave + Save).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { h, C, S, useSurface } from '../ui.js'
import { tr } from './copy.js'
import { DEFAULT_GRID, DIVISIONS, snapTime, timing } from '../../project/music-grid.js'
import { usePeaks } from './peaks.js'
import { drawClipWaveform } from './waveform.js'
import {
  ENVELOPE_KINDS, clampEnvelopeValue, copyPoints, deletePoints, envelopeAt, envelopeLength,
  insertPoint, limitsFor, pastePoints, readEnvelope, samePoints, tidy,
  translatePoints, updatePoint, buildEnvelopes,
} from './envelope-model.js'

const HEIGHT = 264
const PAD = Object.freeze({ left: 46, right: 16, top: 30, bottom: 26 })
const COLOR_GAIN = '#4f7cff'
const COLOR_PAN = '#e0922f'

function EBtn({ children, kind = 'normal', disabled = false, style, ...rest }) {
  return h('button', {
    type: 'button', disabled,
    style: { ...S.btn(kind, disabled), ...style },
    ...rest,
  }, children)
}

function ESelect({ value, onChange, options, style, ...rest }) {
  return h('select', {
    value, onChange: (event) => onChange(event.target.value),
    style: { ...S.input, ...style },
    ...rest,
  }, options.map((option) => h('option', { key: option.value, value: option.value }, option.label)))
}

function divisionLabel(division) {
  if (division === 'bar') return tr('小节', 'Bar')
  return division.endsWith('T') ? `${division} ${tr('连音', 'tuplet')}` : `${division} ${tr('网格', 'grid')}`
}

function fmt(value, digits = 3) {
  return Number(Number(value).toFixed(digits)).toString()
}

/** Numeric input that only commits on Enter / blur, never mid-keystroke. */
function DraftNumber({ value, onCommit, step = '0.01', title, style, dataAttrs = {} }) {
  const [text, setText] = useState(() => String(value ?? 0))
  const ref = useRef(null)
  useEffect(() => { setText(String(value ?? 0)) }, [value])
  const commit = useCallback(() => {
    const trimmed = text.trim()
    if (trimmed === '' || !Number.isFinite(Number(trimmed))) return
    const next = Number(trimmed)
    if (Math.abs(next - Number(value)) > 1e-9) onCommit(next)
  }, [text, value, onCommit])
  return h('input', {
    ref,
    type: 'number',
    step,
    value: text,
    title,
    onChange: (event) => setText(event.target.value),
    onBlur: commit,
    onClick: (event) => event.stopPropagation(),
    onPointerDown: (event) => event.stopPropagation(),
    onDoubleClick: (event) => event.stopPropagation(),
    onKeyDown: (event) => {
      event.stopPropagation()
      if (event.key === 'Enter') { commit(); ref.current?.blur() }
      if (event.key === 'Escape') { setText(String(value ?? 0)); ref.current?.blur() }
    },
    style: { ...S.input, padding: '2px 5px', fontSize: 11, height: 24, ...style },
    ...dataAttrs,
  })
}

// A plain component, not React.memo: the host ships a partial react shim without
// memo. Its effect below only re-runs when these props change, so the canvas is
// still repainted on parameter changes and left alone on unrelated re-renders.
function WaveformBackdrop({ peaks, inSec, outSec, width, height, plotW, plotH }) {
  const ref = useRef(null)
  useEffect(() => {
    const canvas = ref.current
    if (!canvas || !(width > 0)) return
    const ratio = Math.min(2, Math.max(1, globalThis.devicePixelRatio || 1))
    canvas.width = Math.max(1, Math.round(width * ratio))
    canvas.height = Math.max(1, Math.round(height * ratio))
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0)
    ctx.clearRect(0, 0, width, height)
    ctx.save()
    ctx.translate(PAD.left, PAD.top)
    drawClipWaveform(ctx, { peaks, inSec, outSec, width: plotW, height: plotH, color: 'rgba(128,160,220,0.34)' })
    ctx.restore()
  }, [peaks, inSec, outSec, width, height, plotW, plotH])
  return h('canvas', { ref, style: { position: 'absolute', left: 0, top: 0, width, height, pointerEvents: 'none' } })
}

function localPoint(svg, clientX, clientY, viewWidth) {
  const rect = svg.getBoundingClientRect()
  const scaleX = rect.width > 0 ? viewWidth / rect.width : 1
  return { x: (clientX - rect.left) * scaleX, y: clientY - rect.top }
}

export function EnvelopeEditor({
  root, projectId, project, track, item, material, transport,
  activeKind = 'gainDb', onKindChange, onApply, onPreview, onClose,
  onUndo, onRedo, canUndo = false, canRedo = false,
  clipboard, onClipboardChange,
}) {
  const kind = ENVELOPE_KINDS.includes(activeKind) ? activeKind : 'gainDb'
  const [minVal, maxVal] = limitsFor(kind)
  const rawLength = envelopeLength(item)
  const duration = Math.max(0.001, rawLength)
  const unit = kind === 'gainDb' ? 'dB' : ''
  const color = kind === 'gainDb' ? COLOR_GAIN : COLOR_PAN
  const surface = useSurface()

  const basePoints = useMemo(() => readEnvelope(item, kind, rawLength), [item, kind, rawLength])
  const [selected, setSelected] = useState([])
  const [localPoints, setLocalPoints] = useState(null)
  const [marquee, setMarquee] = useState(null)
  const [dragActive, setDragActive] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState('')
  const [helpOpen, setHelpOpen] = useState(false)
  const [loop, setLoop] = useState(false)
  const [snapEnabled, setSnapEnabled] = useState(() => project?.musicGrid?.snap ?? false)
  const [division, setDivision] = useState(() => project?.musicGrid?.division || '1/4')
  const [pasteMode, setPasteMode] = useState('insert')
  const [showOther, setShowOther] = useState(false)
  const [addTimeText, setAddTimeText] = useState('0')
  const [addValueText, setAddValueText] = useState('0')
  const [shiftTimeText, setShiftTimeText] = useState('0')
  const [shiftValueText, setShiftValueText] = useState('0')
  const [boxWidth, setBoxWidth] = useState(860)

  const wrapRef = useRef(null)
  const svgRef = useRef(null)
  const gestureRef = useRef(null)
  const loopGuardRef = useRef(0)
  const shiftClickRef = useRef(false)

  const materialList = useMemo(() => (material ? [material] : []), [material])
  const peaksMap = usePeaks(root, projectId, materialList)
  const peaks = peaksMap.get(item.material)

  useEffect(() => {
    setSelected([])
    setLocalPoints(null)
    setError(null)
    setNotice('')
    setMarquee(null)
  }, [item.id, kind])

  useEffect(() => {
    if (!gestureRef.current) setLocalPoints(null)
  }, [item])

  useEffect(() => {
    setSelected((previous) => {
      const valid = previous.filter((index) => index < basePoints.length)
      return valid.length === previous.length ? previous : valid
    })
  }, [basePoints])

  useEffect(() => {
    const node = wrapRef.current
    if (!node) return undefined
    const read = () => setBoxWidth(Math.max(280, node.clientWidth || 860))
    read()
    if (typeof ResizeObserver !== 'function') return undefined
    const observer = new ResizeObserver(read)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const gridBase = project?.musicGrid || { ...DEFAULT_GRID, snap: false }
  const gridWithDivision = useMemo(() => ({ ...gridBase, division, snap: true }), [project?.musicGrid, division])
  const stepSec = useMemo(() => timing(gridWithDivision).step, [gridWithDivision])

  // Beat positions live on the absolute timeline; convert into clip-local seconds.
  const snapLocalTime = useCallback((localTime) => {
    const absolute = (Number(item.startSec) || 0) + localTime
    const snapped = snapTime(gridWithDivision, absolute)
    return clampEnvelopeValue(tidy(snapped - (Number(item.startSec) || 0)), 0, rawLength)
  }, [gridWithDivision, item.startSec, rawLength])

  const points = localPoints ?? basePoints
  const plotW = Math.max(40, boxWidth - PAD.left - PAD.right)
  const plotH = HEIGHT - PAD.top - PAD.bottom
  const xOf = useCallback((timeSec) => PAD.left + (clampEnvelopeValue(timeSec, 0, duration) / duration) * plotW, [duration, plotW])
  const yOf = useCallback((value) => PAD.top + (1 - (clampEnvelopeValue(value, minVal, maxVal) - minVal) / (maxVal - minVal)) * plotH, [minVal, maxVal, plotH])
  const timeAtX = useCallback((x) => clampEnvelopeValue(((x - PAD.left) / plotW) * duration, 0, duration), [duration, plotW])
  const valueAtY = useCallback((y) => {
    const ratio = 1 - (clampEnvelopeValue(y, PAD.top, PAD.top + plotH) - PAD.top) / plotH
    return tidy(minVal + ratio * (maxVal - minVal))
  }, [minVal, maxVal, plotH])

  const currentEnvelopes = item.envelopes ?? {}
  const otherKind = kind === 'gainDb' ? 'pan' : 'gainDb'
  const otherPoints = useMemo(() => readEnvelope(item, otherKind, rawLength), [item, otherKind, rawLength])

  const commitPoints = useCallback((nextPoints, nextSelection) => {
    setError(null)
    setNotice('')
    if (nextSelection !== undefined) setSelected(nextSelection)
    if (samePoints(nextPoints, basePoints)) {
      setLocalPoints(null)
      onPreview?.(null)
      return
    }
    setLocalPoints(nextPoints)
    onApply?.(buildEnvelopes(currentEnvelopes, kind, nextPoints), kind)
  }, [basePoints, currentEnvelopes, kind, onApply, onPreview])

  const reportFailure = useCallback((result) => {
    if (!result.ok) {
      setNotice('')
      setError(tr(result.error.zh, result.error.en))
      return false
    }
    return true
  }, [])

  const addAt = useCallback((timeSec, value) => {
    const result = insertPoint(points, { timeSec, value }, rawLength, kind)
    if (!reportFailure(result)) return
    commitPoints(result.points, [result.index])
    setAddTimeText(fmt(result.points[result.index].timeSec))
    setAddValueText(fmt(result.points[result.index].value))
  }, [commitPoints, kind, points, rawLength, reportFailure])

  const removeSelected = useCallback((indices = selected) => {
    if (!indices.length) return
    commitPoints(deletePoints(points, indices), [])
  }, [commitPoints, points, selected])

  const localPlayhead = (Number(transport?.positionSec) || 0) - (Number(item.startSec) || 0)
  const pasteAnchor = localPlayhead >= 0 && localPlayhead <= rawLength ? localPlayhead : 0

  const copySelection = useCallback(() => {
    const record = copyPoints(kind, points, selected)
    if (!record) {
      setNotice(tr('曲线为空，先加几个控制点再复制', 'Curve is empty; add control points before copying'))
      return
    }
    onClipboardChange?.(record)
    try { void navigator.clipboard?.writeText(JSON.stringify({ type: 'anyaudio-clip-envelope', ...record })) } catch { /* optional */ }
    setError(null)
    setNotice(tr(`已复制 ${record.points.length} 个控制点，可切到其他片段粘贴`, `Copied ${record.points.length} points; switch clips to paste`))
  }, [kind, onClipboardChange, points, selected])

  const pasteClipboard = useCallback((mode = pasteMode, atTimeSec = pasteAnchor) => {
    const result = pastePoints(points, clipboard, { mode, atTimeSec }, rawLength, kind)
    if (!reportFailure(result)) return
    commitPoints(result.points, result.indices)
    setNotice(mode === 'replace'
      ? tr('已用剪贴板曲线替换整条曲线', 'Replaced the curve from the clipboard')
      : tr(`已在 ${fmt(atTimeSec)} 秒处粘贴（同时间点覆盖原值）`, `Pasted at ${fmt(atTimeSec)}s (matching times overwrite)`))
  }, [clipboard, commitPoints, kind, pasteAnchor, pasteMode, points, rawLength, reportFailure])

  const nudgeSelected = useCallback((dt, dv) => {
    if (!selected.length) return
    const result = translatePoints(points, selected, dt, dv, rawLength, kind, { anchorIndex: selected[0] })
    commitPoints(result.points, result.selected)
  }, [commitPoints, kind, points, rawLength, selected])

  const togglePlay = useCallback(() => {
    if (transport?.playing) { transport.pause?.(); return }
    const position = Number(transport?.positionSec) || 0
    const inside = position >= item.startSec && position < item.startSec + rawLength
    void transport?.play?.(inside ? position : item.startSec, { wrap: false })
  }, [item.startSec, rawLength, transport])

  const restartClip = useCallback(() => {
    if (transport?.playing) transport.seek?.(item.startSec)
    else void transport?.play?.(item.startSec, { wrap: false })
  }, [item.startSec, transport])

  useEffect(() => {
    if (!loop || !transport?.playing || rawLength <= 0.05) return
    const position = Number(transport?.positionSec) || 0
    if (position >= item.startSec + rawLength - 0.025 && Date.now() - loopGuardRef.current > 300) {
      loopGuardRef.current = Date.now()
      void transport.play?.(item.startSec, { wrap: false })
    }
  }, [loop, transport, transport?.positionSec, transport?.playing, item.startSec, rawLength])

  const latestRef = useRef(null)
  latestRef.current = { snapEnabled, snapLocalTime, onPreview, onApply, boxWidth }

  useEffect(() => {
    if (!dragActive) return undefined
    const move = (event) => {
      const gesture = gestureRef.current
      if (!gesture || event.pointerId !== gesture.pointerId || !svgRef.current) return
      const live = latestRef.current
      const pos = localPoint(svgRef.current, event.clientX, event.clientY, live.boxWidth)
      if (gesture.type === 'marquee') {
        setMarquee({ x0: gesture.startX, y0: gesture.startY, x1: pos.x, y1: pos.y })
        return
      }
      const rawDt = ((event.clientX - gesture.startClientX) / gesture.plotW) * gesture.duration
      const valueStep = gesture.kind === 'gainDb' ? 0.1 : 0.01
      const rawDv = -((event.clientY - gesture.startClientY) / gesture.plotH) * (gesture.maxVal - gesture.minVal)
      const tidyDv = Math.round(rawDv / valueStep) * valueStep
      gesture.moved = gesture.moved || Math.hypot(event.clientX - gesture.startClientX, event.clientY - gesture.startClientY) > 2
      const useSnap = live.snapEnabled && !event.altKey
      const result = translatePoints(gesture.originPoints, gesture.selected, rawDt, tidyDv, gesture.duration, gesture.kind, {
        anchorIndex: gesture.anchorIndex,
        snapAnchorTime: useSnap ? live.snapLocalTime : null,
      })
      gesture.lastPoints = result.points
      setLocalPoints(result.points)
      live.onPreview?.(buildEnvelopes(gesture.baseEnvelopes, gesture.kind, result.points))
    }
    const finish = (event) => {
      const gesture = gestureRef.current
      if (!gesture || (event.pointerId !== undefined && event.pointerId !== gesture.pointerId)) return
      const live = latestRef.current
      gestureRef.current = null
      setDragActive(false)
      setMarquee(null)
      if (gesture.type === 'marquee') {
        if (event.type === 'pointercancel') return
        const pos = svgRef.current ? localPoint(svgRef.current, event.clientX, event.clientY, live.boxWidth) : { x: gesture.startX, y: gesture.startY }
        const left = Math.min(gesture.startX, pos.x)
        const right = Math.max(gesture.startX, pos.x)
        const top = Math.min(gesture.startY, pos.y)
        const bottom = Math.max(gesture.startY, pos.y)
        if (right - left < 4 && bottom - top < 4) {
          if (!gesture.additive) setSelected([])
          return
        }
        const xs = (time) => PAD.left + (clampEnvelopeValue(time, 0, gesture.duration) / gesture.duration) * gesture.plotW
        const ys = (value) => PAD.top + (1 - (clampEnvelopeValue(value, gesture.minVal, gesture.maxVal) - gesture.minVal) / (gesture.maxVal - gesture.minVal)) * gesture.plotH
        const inside = gesture.originPoints
          .map((point, index) => ({ index, x: xs(point.timeSec), y: ys(point.value) }))
          .filter((entry) => entry.x >= left && entry.x <= right && entry.y >= top && entry.y <= bottom)
          .map((entry) => entry.index)
        setSelected(gesture.additive ? [...new Set([...gesture.previousSelected, ...inside])].sort((a, b) => a - b) : inside)
        return
      }
      if (event.type === 'pointercancel' || !gesture.moved || samePoints(gesture.lastPoints, gesture.originPoints)) {
        setLocalPoints(null)
        live.onPreview?.(null)
        return
      }
      live.onApply?.(buildEnvelopes(gesture.baseEnvelopes, gesture.kind, gesture.lastPoints), gesture.kind)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
    }
  }, [dragActive])

  const startPointDrag = useCallback((event, index) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const additive = event.shiftKey || event.ctrlKey || event.metaKey
    if (additive && selected.includes(index)) {
      setSelected(selected.filter((entry) => entry !== index))
      return
    }
    const nextSelected = additive ? [...selected, index].sort((a, b) => a - b) : (selected.includes(index) ? selected : [index])
    setSelected(nextSelected)
    setError(null)
    setNotice('')
    gestureRef.current = {
      type: 'points',
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      plotW, plotH, duration, minVal, maxVal, kind,
      anchorIndex: index,
      selected: nextSelected,
      originPoints: points.map((point) => ({ ...point })),
      lastPoints: points.map((point) => ({ ...point })),
      baseEnvelopes: currentEnvelopes,
      moved: false,
    }
    setLocalPoints(points)
    setDragActive(true)
  }, [currentEnvelopes, duration, kind, maxVal, minVal, plotH, plotW, points, selected])

  const startSurfacePointer = useCallback((event) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    const svg = svgRef.current
    if (!svg) return
    const pos = localPoint(svg, event.clientX, event.clientY, boxWidth)
    if (pos.y < PAD.top) {
      const time = timeAtX(pos.x)
      const target = snapEnabled && !event.altKey ? snapLocalTime(time) : time
      transport?.seek?.((Number(item.startSec) || 0) + target)
      return
    }
    if (pos.y > PAD.top + plotH) return
    gestureRef.current = {
      type: 'marquee', pointerId: event.pointerId,
      startX: pos.x, startY: pos.y, duration, plotW, plotH, minVal, maxVal,
      originPoints: points.map((point) => ({ ...point })),
      previousSelected: selected,
      additive: event.shiftKey || event.ctrlKey || event.metaKey,
    }
    setDragActive(true)
  }, [boxWidth, duration, item.startSec, maxVal, minVal, plotH, plotW, points, selected, snapEnabled, snapLocalTime, timeAtX, transport])

  const onSurfaceDoubleClick = useCallback((event) => {
    event.preventDefault()
    event.stopPropagation()
    const svg = svgRef.current
    if (!svg) return
    const pos = localPoint(svg, event.clientX, event.clientY, boxWidth)
    if (pos.y < PAD.top || pos.y > PAD.top + plotH) return
    const rawTime = timeAtX(pos.x)
    const time = snapEnabled && !event.altKey ? snapLocalTime(rawTime) : tidy(rawTime)
    addAt(time, valueAtY(pos.y))
  }, [addAt, boxWidth, plotH, snapEnabled, snapLocalTime, timeAtX, valueAtY])

  // Capture phase + stopPropagation: while the curve editor is open, Delete,
  // Space and Escape belong to the points (or closing the editor), never to
  // Timeline's window listeners which would otherwise delete the whole clip.
  useEffect(() => {
    const onKey = (event) => {
      if (event.defaultPrevented) return
      const tag = event.target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || event.target?.isContentEditable) return
      const consume = () => { event.preventDefault(); event.stopPropagation() }
      const mod = event.ctrlKey || event.metaKey
      if (event.key === 'Escape') {
        consume()
        if (selected.length) setSelected([])
        else onClose?.()
        return
      }
      if (event.code === 'Space') {
        consume()
        togglePlay()
        return
      }
      if (mod && (event.key === 'z' || event.key === 'Z')) {
        consume()
        if (event.shiftKey) onRedo?.()
        else onUndo?.()
        return
      }
      if (mod && (event.key === 'y' || event.key === 'Y')) {
        consume()
        onRedo?.()
        return
      }
      if (mod && (event.key === 'a' || event.key === 'A')) {
        consume()
        setSelected(points.map((_, index) => index))
        return
      }
      if (mod && (event.key === 'c' || event.key === 'C')) {
        consume()
        copySelection()
        return
      }
      if (mod && (event.key === 'v' || event.key === 'V')) {
        consume()
        pasteClipboard()
        return
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        consume()
        if (selected.length) removeSelected()
        return
      }
      if (event.key.startsWith('Arrow') && selected.length) {
        consume()
        const timeStep = snapEnabled ? stepSec : 0.05
        const valueStep = (kind === 'gainDb' ? 0.5 : 0.05) * (event.shiftKey ? 4 : 1)
        const dt = event.key === 'ArrowLeft' ? -timeStep : event.key === 'ArrowRight' ? timeStep : 0
        const dv = event.key === 'ArrowDown' ? -valueStep : event.key === 'ArrowUp' ? valueStep : 0
        nudgeSelected(dt, dv)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [copySelection, nudgeSelected, onClose, onRedo, onUndo, pasteClipboard, points, removeSelected, selected, snapEnabled, stepSec, togglePlay, kind])

  const ticks = useMemo(() => (kind === 'gainDb' ? [-60, -30, 0, 24] : [-2, -1, 0, 1, 2]), [kind])
  const gridLines = useMemo(() => {
    const { bar, step } = timing(gridWithDivision)
    const offset = gridWithDivision.offsetSec || 0
    const start = Number(item.startSec) || 0
    const fromIndex = Math.floor((start - offset) / step) - 1
    const toIndex = Math.ceil((start + rawLength - offset) / step) + 1
    const stride = Math.max(1, Math.ceil(Math.max(1, toIndex - fromIndex + 1) / 160))
    const lines = []
    for (let index = fromIndex; index <= toIndex; index += stride) {
      const absolute = offset + index * step
      const local = tidy(absolute - start)
      if (local < -1e-5 || local > rawLength + 1e-5) continue
      const barPos = (absolute - offset) / bar
      lines.push({ local: clampEnvelopeValue(local, 0, rawLength), bar: Math.abs(barPos - Math.round(barPos)) < 1e-5 })
    }
    return lines
  }, [gridWithDivision, item.startSec, rawLength])

  const rulerMarks = useMemo(() => {
    const marks = []
    const count = Math.max(2, Math.min(12, Math.floor(plotW / 95)))
    for (let index = 0; index <= count; index++) {
      const time = (duration * index) / count
      marks.push({ time: tidy(time), x: xOf(time) })
    }
    return marks
  }, [duration, plotW, xOf])

  const singleIndex = selected.length === 1 ? selected[0] : -1
  const singlePoint = singleIndex >= 0 ? points[singleIndex] : null
  const selectedSet = new Set(selected)
  const canPaste = Boolean(clipboard?.points?.length)
  const pasteTypeMatch = clipboard?.kind === kind
  const tiny = { padding: '3px 7px', fontSize: 11, lineHeight: 1.4 }
  const toolbarRow = { display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }

  const renderRowInputs = () => points.map((point, index) => h('div', {
    key: index,
    'data-envelope-row': index,
    style: {
      display: 'grid', gridTemplateColumns: '22px 1fr 1fr 24px', gap: 4, alignItems: 'center',
      padding: '2px 3px', borderRadius: 4, background: selectedSet.has(index) ? C.soft : 'transparent',
    },
  },
    h('input', {
      type: 'checkbox',
      checked: selectedSet.has(index),
      'aria-label': tr(`选择控制点 ${index + 1}`, `Select point ${index + 1}`),
      onPointerDown: (event) => { shiftClickRef.current = event.shiftKey },
      onChange: () => {
        if (shiftClickRef.current && selected.length) {
          const last = selected[selected.length - 1]
          const [a, b] = [Math.min(last, index), Math.max(last, index)]
          setSelected(Array.from({ length: b - a + 1 }, (_, k) => a + k))
        } else {
          setSelected((previous) => previous.includes(index)
            ? previous.filter((entry) => entry !== index)
            : [...previous, index].sort((a, b) => a - b))
        }
        shiftClickRef.current = false
      },
      style: { margin: 0, cursor: 'pointer' },
    }),
    h(DraftNumber, {
      value: point.timeSec,
      step: '0.001',
      title: tr('片段时间（秒）', 'Clip-local time (s)'),
      dataAttrs: { 'data-row-time': index },
      onCommit: (timeSec) => {
        const result = updatePoint(points, index, { timeSec }, rawLength, kind)
        if (reportFailure(result)) commitPoints(result.points, [index])
      },
    }),
    h(DraftNumber, {
      value: point.value,
      step: kind === 'gainDb' ? '0.1' : '0.05',
      title: `${tr('相对偏移', 'Relative value')} (${minVal}..${maxVal}${unit ? ' ' + unit : ''})`,
      dataAttrs: { 'data-row-value': index },
      onCommit: (value) => {
        const result = updatePoint(points, index, { value }, rawLength, kind)
        if (reportFailure(result)) commitPoints(result.points, [index])
      },
    }),
    h(EBtn, {
      onClick: () => commitPoints(deletePoints(points, [index]), selected.filter((entry) => entry !== index).map((entry) => (entry > index ? entry - 1 : entry))),
      title: tr('删除这个控制点', 'Delete this point'),
      style: { padding: '0 3px', fontSize: 11, height: 24 },
      'data-row-delete': index,
    }, '✕'),
  ))

  return h('section', {
    'data-envelope-editor': 'open',
    'data-kind': kind,
    'data-clip-id': item.id,
    'aria-label': tr('片段包络编辑器', 'Clip envelope editor'),
    style: {
      position: 'absolute', left: 12, right: 12, bottom: 10, zIndex: 48,
      maxHeight: '88%', display: 'flex', flexDirection: 'column', gap: 6,
      background: surface, border: `1px solid ${C.accent}`, borderRadius: 10,
      boxShadow: '0 14px 38px rgba(0,0,0,0.35)', padding: '9px 12px', boxSizing: 'border-box',
    },
    onPointerDown: (event) => event.stopPropagation(),
  },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', flex: '0 0 auto' } },
      h('strong', { style: { fontSize: 13 } }, tr('∿ 音量与声像包络', '∿ Volume & pan envelopes')),
      h('span', { style: { ...S.desc, fontSize: 11, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }, title: `${track?.name || track?.id} · ${item.label || item.id}` }, `${track?.name || ''} · ${item.label || item.id}`),
      h('div', { style: { display: 'flex', gap: 4 }, role: 'tablist' },
        h(EBtn, { kind: kind === 'gainDb' ? 'primary' : undefined, onClick: () => onKindChange?.('gainDb'), style: tiny, 'data-kind-tab': 'gainDb', title: tr('音量偏移曲线（相对静态增益）', 'Volume offset curve relative to static gain') }, tr('音量', 'Volume'), ` (${readEnvelope(item, 'gainDb', rawLength).length})`),
        h(EBtn, { kind: kind === 'pan' ? 'primary' : undefined, onClick: () => onKindChange?.('pan'), style: tiny, 'data-kind-tab': 'pan', title: tr('声像偏移曲线（相对静态声像）', 'Pan offset curve relative to static pan') }, tr('声像', 'Pan'), ` (${readEnvelope(item, 'pan', rawLength).length})`),
      ),
      h('span', { style: { flex: 1 } }),
      h(EBtn, { kind: loop ? 'primary' : undefined, onClick: () => setLoop(!loop), title: tr('循环播放这个片段便于边听边调', 'Loop this clip while you tweak'), style: tiny, 'data-env-loop': loop ? 'on' : 'off' }, loop ? tr('循环：开', 'Loop: on') : tr('循环：关', 'Loop: off')),
      h(EBtn, { kind: transport?.playing ? 'primary' : undefined, onClick: togglePlay, title: tr('播放 / 暂停（空格）', 'Play / pause (Space)'), style: { ...tiny, minWidth: 76 }, 'data-env-audition': true }, transport?.playing ? tr('❚❚ 暂停', '❚❚ Pause') : tr('▶ 试听', '▶ Audition')),
      h(EBtn, { onClick: restartClip, title: tr('从这个片段开头重新试听', 'Audition again from the clip start'), style: tiny, 'data-env-restart': true }, tr('从头听', 'From start')),
      h(EBtn, { onClick: onClose, title: tr('关闭包络编辑器（Esc）', 'Close envelope editor (Esc)'), style: tiny, 'data-env-close': true }, '✕'),
    ),

    h('div', { style: toolbarRow },
      h(EBtn, { onClick: () => setSnapEnabled(!snapEnabled), kind: snapEnabled ? 'primary' : undefined, style: tiny, 'data-envelope-snap': snapEnabled ? 'on' : 'off', title: tr('拖动和加点时吸附到工程节拍；按住 Alt 可临时不吸附', 'Snap drags and new points to project beats; hold Alt to bypass') }, `${tr('节拍吸附', 'Beat snap')}：${snapEnabled ? tr('开', 'On') : tr('关', 'Off')}`),
      h(ESelect, {
        value: division,
        onChange: setDivision,
        options: DIVISIONS.map((value) => ({ value, label: `${divisionLabel(value)} (${fmt(timing({ ...gridWithDivision, division: value }).step, 4)}s)` })),
        title: tr('吸附网格密度，按工程 BPM、拍号和起点换算', 'Snap grid density from project tempo, meter and offset'),
        style: { width: 148, padding: '2px 5px', fontSize: 11, height: 25 },
        'data-env-division': true,
      }),
      h('span', { 'data-env-grid-step': stepSec, style: { ...S.mono, fontSize: 10 } }, `${project?.musicGrid ? `${project.musicGrid.bpm} BPM · ` : '120 BPM · '}${fmt(stepSec, 4)}s`),
      h('span', { style: { width: 1, height: 18, background: C.border } }),
      h(EBtn, { onClick: () => setSelected(points.map((_, index) => index)), disabled: !points.length, style: tiny, 'data-env-select-all': true }, tr('全选', 'All')),
      h(EBtn, { onClick: copySelection, disabled: !points.length, style: tiny, title: 'Ctrl+C', 'data-env-copy': true }, tr('复制', 'Copy')),
      h(ESelect, {
        value: pasteMode, onChange: setPasteMode,
        options: [{ value: 'insert', label: tr('粘贴到播放头', 'Paste at playhead') }, { value: 'replace', label: tr('替换整条曲线', 'Replace whole curve') }],
        style: { width: 122, padding: '2px 4px', fontSize: 11, height: 25 },
        'data-env-paste-mode': true,
      }),
      h(EBtn, { onClick: () => pasteClipboard(pasteMode), disabled: !canPaste || !pasteTypeMatch, style: tiny, title: !canPaste ? tr('先复制控制点或整条曲线再粘贴', 'Copy points or a curve before pasting') : pasteTypeMatch ? 'Ctrl+V' : tr('剪贴板是另一种曲线，请切换曲线或重新复制', 'Copy matching curve type first'), 'data-env-paste': true }, tr('粘贴', 'Paste')),
      h(EBtn, { onClick: () => removeSelected(), disabled: !selected.length, style: tiny, title: tr('删除选中控制点（Delete / 右键点）', 'Delete selected points (Delete / right-click)'), 'data-env-delete': true }, tr('删除选中', 'Delete selected')),
      h(EBtn, { onClick: () => { commitPoints([], []); setNotice(tr('已清空这条曲线（可撤销）', 'Curve cleared (undoable)')) }, disabled: !points.length, style: tiny, 'data-env-clear': true }, tr('清空曲线', 'Clear curve')),
      h('span', { style: { width: 1, height: 18, background: C.border } }),
      h(EBtn, { onClick: () => { onPreview?.(null); onUndo?.() }, disabled: !canUndo, style: tiny, title: 'Ctrl+Z', 'data-env-undo': true }, tr('撤销', 'Undo')),
      h(EBtn, { onClick: () => { onPreview?.(null); onRedo?.() }, disabled: !canRedo, style: tiny, title: 'Ctrl+Shift+Z', 'data-env-redo': true }, tr('重做', 'Redo')),
      h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, cursor: 'pointer' }, title: tr('浅色虚线对照显示另一条曲线', 'Overlay the other curve as a faint dashed guide') },
        h('input', { type: 'checkbox', checked: showOther, onChange: (e) => setShowOther(e.target.checked), style: { margin: 0 } }),
        tr('对照另一曲线', 'Overlay other')),
    ),

    h('div', { style: { ...toolbarRow, fontSize: 11, color: C.muted } },
      h('span', null, tr('精确加点', 'Add at exact time')),
      h('input', { type: 'number', step: '0.01', value: addTimeText, onChange: (e) => setAddTimeText(e.target.value), onKeyDown: (e) => { e.stopPropagation(); if (e.key === 'Enter') addAt(Number(addTimeText), Number(addValueText)) }, title: `${tr('片段时间 0..', 'Clip-local time 0..')}${fmt(rawLength)}`, style: { ...S.input, width: 78, padding: '2px 5px', fontSize: 11, height: 24 }, 'data-env-add-time': true }),
      h('input', { type: 'number', step: kind === 'gainDb' ? '0.5' : '0.1', value: addValueText, onChange: (e) => setAddValueText(e.target.value), onKeyDown: (e) => { e.stopPropagation(); if (e.key === 'Enter') addAt(Number(addTimeText), Number(addValueText)) }, title: `${minVal}..${maxVal} ${unit}`, style: { ...S.input, width: 72, padding: '2px 5px', fontSize: 11, height: 24 }, 'data-env-add-value': true }),
      h(EBtn, { onClick: () => addAt(Number(addTimeText), Number(addValueText)), style: tiny, title: tr('在指定时间和数值插入控制点', 'Insert a control point at this exact time and value'), 'data-env-add-btn': true }, tr('+ 加点', '+ Add')),
      h(EBtn, {
        onClick: () => { const at = localPlayhead >= 0 && localPlayhead <= rawLength ? (snapEnabled ? snapLocalTime(localPlayhead) : clampEnvelopeValue(localPlayhead, 0, rawLength)) : 0; addAt(at, envelopeAt(points, at)) },
        disabled: !(localPlayhead >= 0 && localPlayhead <= rawLength),
        style: tiny,
        title: tr('在当前播放头位置加一个点（保持曲线此处原有数值）', 'Insert a point at the playhead keeping current curve value'),
        'data-env-add-playhead': true,
      }, tr('播放头加点', 'Add at playhead')),
      selected.length > 1 ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, marginLeft: 8 } },
        h('span', null, tr(`已选 ${selected.length} 点整体偏移`, `${selected.length} selected shift`)),
        h('input', { type: 'number', step: '0.01', value: shiftTimeText, onChange: (e) => setShiftTimeText(e.target.value), onKeyDown: (e) => e.stopPropagation(), title: tr('时间偏移秒数', 'Time shift seconds'), style: { ...S.input, width: 64, padding: '2px 4px', fontSize: 11, height: 24 }, 'data-env-shift-time': true }),
        h('input', { type: 'number', step: '0.1', value: shiftValueText, onChange: (e) => setShiftValueText(e.target.value), onKeyDown: (e) => e.stopPropagation(), title: tr('数值偏移', 'Value shift'), style: { ...S.input, width: 64, padding: '2px 4px', fontSize: 11, height: 24 }, 'data-env-shift-value': true }),
        h(EBtn, { onClick: () => nudgeSelected(Number(shiftTimeText) || 0, Number(shiftValueText) || 0), style: tiny, 'data-env-apply-shift': true }, tr('应用', 'Apply')),
      ) : null,
    ),

    error ? h('div', { 'data-env-error': true, style: { ...S.notice('error'), padding: '4px 8px', fontSize: 11, flex: '0 0 auto' } }, error) : null,
    notice && !error ? h('div', { 'data-env-notice': true, style: { ...S.desc, fontSize: 11, flex: '0 0 auto' } }, notice) : null,

    h('div', { style: { display: 'flex', gap: 10, flex: '1 1 auto', minHeight: 0, overflow: 'auto' } },
      h('div', { style: { flex: '1 1 auto', minWidth: 320, display: 'flex', flexDirection: 'column', gap: 5 } },
        h('div', {
          ref: wrapRef,
          'data-envelope-canvas': true,
          style: { position: 'relative', width: '100%', height: HEIGHT, flex: '0 0 auto', border: `1px solid ${C.border}`, borderRadius: 7, background: C.softer, overflow: 'hidden', userSelect: 'none', touchAction: 'none' },
        },
          h(WaveformBackdrop, { peaks, inSec: item.inSec, outSec: item.outSec, width: boxWidth, height: HEIGHT, plotW, plotH }),
          h('svg', {
            ref: svgRef, width: boxWidth, height: HEIGHT, viewBox: `0 0 ${boxWidth} ${HEIGHT}`,
            style: { position: 'absolute', inset: 0, display: 'block', cursor: 'crosshair' },
            onPointerDown: startSurfacePointer,
            onDoubleClick: onSurfaceDoubleClick,
          },
            h('rect', { x: PAD.left, y: PAD.top, width: plotW, height: plotH, fill: 'transparent', stroke: C.border, strokeWidth: 1 }),
            h('line', { x1: PAD.left, x2: PAD.left + plotW, y1: yOf(0), y2: yOf(0), stroke: C.muted, strokeWidth: 1, opacity: 0.55 }),
            gridLines.map((line, index) => h('line', { key: `g${index}`, 'data-envelope-grid-time': line.local, x1: xOf(line.local), x2: xOf(line.local), y1: PAD.top, y2: PAD.top + plotH, stroke: line.bar ? C.accent : C.muted, 'strokeOpacity': line.bar ? 0.3 : 0.13, 'strokeWidth': 1 })),
            ticks.map((tick) => h('g', { key: `y${tick}` },
              h('line', { x1: PAD.left - 4, x2: PAD.left + plotW, y1: yOf(tick), y2: yOf(tick), stroke: C.border, strokeDasharray: '3 4', opacity: 0.5 }),
              h('text', { x: 4, y: yOf(tick) + 3, fontSize: 10, fill: C.muted }, `${tick}`),
            )),
            h('rect', { 'data-envelope-ruler': true, x: PAD.left, y: 0, width: plotW, height: PAD.top - 2, fill: 'transparent', style: { cursor: 'pointer' } }),
            rulerMarks.map((mark, index) => h('g', { key: `r${index}`, pointerEvents: 'none' },
              h('line', { x1: mark.x, x2: mark.x, y1: PAD.top - 6, y2: PAD.top, stroke: C.muted }),
              h('text', { x: mark.x + 2, y: 12, fontSize: 10, fill: C.muted }, `${fmt(mark.time, 1)}s`),
            )),
            showOther && otherPoints.length > 0 ? (() => {
              const [otherMin, otherMax] = limitsFor(otherKind)
              const otherY = (value) => PAD.top + (1 - (clampEnvelopeValue(value, otherMin, otherMax) - otherMin) / (otherMax - otherMin)) * plotH
              return h('polyline', { 'data-envelope-other': otherKind, points: otherPoints.map((point) => `${xOf(point.timeSec)},${otherY(point.value)}`).join(' '), fill: 'none', stroke: kind === 'gainDb' ? COLOR_PAN : COLOR_GAIN, 'strokeWidth': 1.5, 'strokeDasharray': '4 4', opacity: 0.55 })
            })() : null,
            points.length === 0 ? h('line', { 'data-envelope-flat': true, x1: PAD.left, x2: PAD.left + plotW, y1: yOf(0), y2: yOf(0), stroke: color, 'strokeWidth': 1.6, 'strokeDasharray': '5 4' }) : null,
            points.length === 1 ? h('line', { 'data-envelope-flat': true, x1: PAD.left, x2: PAD.left + plotW, y1: yOf(points[0].value), y2: yOf(points[0].value), stroke: color, 'strokeWidth': 2 }) : null,
            points.length >= 1 && points[0].timeSec > 0 ? h('line', { 'data-envelope-hold': 'start', x1: xOf(0), x2: xOf(points[0].timeSec), y1: yOf(points[0].value), y2: yOf(points[0].value), stroke: color, 'strokeWidth': 1.6, 'strokeDasharray': '4 3' }) : null,
            points.length >= 1 && points[points.length - 1].timeSec < rawLength ? h('line', { 'data-envelope-hold': 'end', x1: xOf(points[points.length - 1].timeSec), x2: xOf(rawLength), y1: yOf(points[points.length - 1].value), y2: yOf(points[points.length - 1].value), stroke: color, 'strokeWidth': 1.6, 'strokeDasharray': '4 3' }) : null,
            points.slice(0, -1).map((point, index) => h('line', {
              key: `s${index}`, 'data-envelope-segment': index,
              x1: xOf(point.timeSec), y1: yOf(point.value), x2: xOf(points[index + 1].timeSec), y2: yOf(points[index + 1].value),
              stroke: color, 'strokeWidth': 2.4, 'strokeLinecap': 'round',
            })),
            points.map((point, index) => h('circle', {
              key: `p${index}`,
              'data-envelope-point': index, 'data-time': point.timeSec, 'data-value': point.value,
              'data-selected': selectedSet.has(index) ? 'true' : 'false',
              cx: xOf(point.timeSec), cy: yOf(point.value), r: selectedSet.has(index) ? 6.5 : 5.2,
              fill: selectedSet.has(index) ? color : surface, stroke: color, 'strokeWidth': 2.2,
              style: { cursor: 'grab' },
              onPointerDown: (event) => startPointDrag(event, index),
              onDoubleClick: (event) => { event.stopPropagation(); setSelected([index]) },
              onContextMenu: (event) => { event.preventDefault(); event.stopPropagation(); removeSelected(selectedSet.has(index) ? selected : [index]) },
            }, h('title', null, `#${index + 1}  ${fmt(point.timeSec)}s / ${fmt(point.value)}${unit ? ' ' + unit : ''}${tr('（拖动移动，Shift/Ctrl 多选，右键删除）', ' (drag, Shift/Ctrl multi-select, right-click delete)')}`))),
            localPlayhead >= 0 && localPlayhead <= rawLength ? h('g', { 'data-envelope-playhead': true, pointerEvents: 'none' },
              h('line', { x1: xOf(localPlayhead), x2: xOf(localPlayhead), y1: 2, y2: PAD.top + plotH, stroke: '#e5534b', 'strokeWidth': 1.4 }),
              h('polygon', { points: `${xOf(localPlayhead) - 4},2 ${xOf(localPlayhead) + 4},2 ${xOf(localPlayhead)},8`, fill: '#e5534b' }),
            ) : null,
            marquee ? h('rect', { 'data-envelope-marquee': true, x: Math.min(marquee.x0, marquee.x1), y: Math.min(marquee.y0, marquee.y1), width: Math.abs(marquee.x1 - marquee.x0), height: Math.abs(marquee.y1 - marquee.y0), fill: 'rgba(79,124,255,0.16)', stroke: C.accent, 'strokeWidth': 1 }) : null,
          ),
          points.length === 0 ? h('div', { 'data-envelope-empty': true, style: { position: 'absolute', top: '45%', left: 70, right: 20, textAlign: 'center', pointerEvents: 'none', color: C.muted, fontSize: 12 } }, tr('双击波形或点「+ 加点」创建曲线；空曲线不改变原声音', 'Double-click waveform or click "+ Add"; an empty curve leaves sound unchanged')) : null,
        ),
        singlePoint ? h('div', { style: { ...toolbarRow, fontSize: 11, color: C.muted } },
          h('span', null, `${tr('选中点', 'Point')} #${singleIndex + 1}`),
          h('span', null, tr('时间(秒)', 'Time(s)')),
          h(DraftNumber, { value: singlePoint.timeSec, step: '0.001', style: { width: 92 }, title: `0..${fmt(rawLength)}`, dataAttrs: { 'data-env-selected-time': true }, onCommit: (timeSec) => { const result = updatePoint(points, singleIndex, { timeSec }, rawLength, kind); if (reportFailure(result)) commitPoints(result.points, [singleIndex]) } }),
          h('span', null, `${tr('数值', 'Value')}${unit ? '(' + unit + ')' : ''}`),
          h(DraftNumber, { value: singlePoint.value, step: kind === 'gainDb' ? '0.1' : '0.05', style: { width: 80 }, title: `${minVal}..${maxVal}`, dataAttrs: { 'data-env-selected-value': true }, onCommit: (value) => { const result = updatePoint(points, singleIndex, { value }, rawLength, kind); if (reportFailure(result)) commitPoints(result.points, [singleIndex]) } }),
          h('span', { style: { fontSize: 10 } }, `${minVal}..${maxVal}${unit ? ' ' + unit : ''}`),
        ) : h('div', { style: { ...S.desc, fontSize: 10 } },
          `${tr('数值含义', 'Offset meaning')}：${kind === 'gainDb' ? tr('音量包络加在片段静态增益上', 'Volume envelope adds to static clip gain') : tr('声像偏移加在静态声像上，最终声像夹在 -1..1', 'Pan offset adds to static pan; final pan clamps to -1..1')}`),
      ),
      h('div', { style: { flex: '0 0 242px', width: 242, display: 'flex', flexDirection: 'column', gap: 4, minHeight: 0, maxHeight: HEIGHT + 28 } },
        h('div', { style: { display: 'grid', gridTemplateColumns: '22px 1fr 1fr 24px', gap: 4, fontSize: 10, color: C.muted, padding: '0 3px' } }, h('span', null, '✓'), h('span', null, tr('时间(s)', 'Time(s)')), h('span', null, `${tr('数值', 'Value')}${unit ? '(' + unit + ')' : ''}`), h('span')),
        h('div', { 'data-envelope-rows': true, style: { overflow: 'auto', minHeight: 60, maxHeight: HEIGHT - 8, display: 'flex', flexDirection: 'column', gap: 2 } },
          points.length ? renderRowInputs() : h('p', { style: { ...S.desc, fontSize: 11, padding: 4 } }, tr('还没有控制点', 'No control points yet')),
        ),
      ),
    ),

    h('div', { style: { borderTop: `1px solid ${C.border}`, paddingTop: 5, flex: '0 0 auto' } },
      h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' } },
        h('span', { 'data-envelope-hint': true, style: { fontSize: 11, color: C.muted, lineHeight: 1.45 } },
          tr('双击加点 · 拖动调时间/数值 · Shift/Ctrl 或空白拖框多选后整组移动 · 右键或 Delete 删除 · 虚线两端表示首尾保持；点「保存」写入工程',
            'Double-click to add · Drag for time/value · Shift/Ctrl or marquee to multi-select & group-move · Right-click or Delete removes · Dashed ends hold values; click Save to store')),
        h(EBtn, { onClick: () => setHelpOpen(!helpOpen), style: { padding: '1px 6px', fontSize: 10 }, 'data-env-help-toggle': true }, helpOpen ? tr('收起说明', 'Hide guide') : tr('完整说明', 'Full guide')),
      ),
      helpOpen ? h('div', { 'data-envelope-help': true, style: { marginTop: 5, fontSize: 11, lineHeight: 1.6, background: C.softer, borderRadius: 6, padding: '6px 9px' } },
        h('p', { style: { margin: '0 0 4px' } }, tr('数据规则：时间从片段开头算（0 到片尾），控制点严格按时间递增。相邻点之间直线连接；第一个点之前保持第一个值，最后一个点之后保持最后一个值；空曲线不起作用。', 'Rules: time is measured from clip start (0 to clip end) and strictly increasing. Segments are straight lines; values hold before the first and after the last point; an empty curve has no effect.')),
        h('p', { style: { margin: '0 0 4px' } }, tr('数值含义：音量是加在静态增益上的 -60 到 +24 dB 偏移；声像是 -2 到 +2 的相对偏移，和静态声像相加后最终夹在 -1（全左）到 +1（全右）。', 'Values: volume is -60..+24 dB offset added to static gain; pan is -2..+2 offset added to static pan with final pan clamped to -1 (hard left) .. +1 (hard right).')),
        h('p', { style: { margin: '0 0 4px' } }, tr('多选与精确修改：Shift/Ctrl 点击控制点、勾选右侧方框或拖空白框选。单选后可直接改时间和数值（Enter 或移开焦点生效）；多选时输入整体偏移量。方向键微调选中点（左右走网格步长）。', 'Multi-select & precision: Shift/Ctrl-click points, tick row boxes, or drag a marquee on empty space. One selected point gets exact time/value fields (Enter or blur applies); multiple points accept group shift. Arrow keys nudge selection.')),
        h('p', { style: { margin: '0' } }, tr('复制粘贴与试听：复制可选中点或整条曲线；「粘贴到播放头」平移后插入（同时间覆盖），也可「替换整条曲线」，还能切到别的片段粘贴。播放中拖动会实时试听；所有修改进工程撤销（Ctrl+Z / Ctrl+Shift+Z）与自动草稿。', 'Copy/paste & audition: copy selected points or the whole curve; paste shifted at playhead (overwriting matching times) or replace the whole curve, even on another clip. Dragging during playback is heard live; changes join the usual project undo history and automatic draft, with Ctrl+Z to step back and Ctrl+Shift+Z to step forward.')),
      ) : null,
    ),
  )
}