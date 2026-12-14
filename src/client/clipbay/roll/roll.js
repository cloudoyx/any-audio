/**
 * 轨内卷帘窗（方案 §4）。
 *
 * 一个覆盖在剪辑台上的单轨编辑面：上面保留这条演唱轨的波形、同一标尺、
 * 播放线和循环选区，下面展开钢琴键盘、音符和歌词。其他轨临时隐藏但从不
 * 写入静音或独奏，退出后恢复。
 *
 * 三种试听：
 *  - 当前演唱：剪辑台里已经应用的声音；
 *  - 钢琴：内置音色，点音即响；
 *  - 修改后演唱：停止拖动后自动重唱改动句，结果就绪才允许应用。
 * 「含伴奏」用剪辑台里其余可听轨道（遵守静音、独奏、音量、声像和效果），
 * 三个模式永不叠播同一主唱。
 *
 * 本文件只管界面和试听；谱的保存、局部重唱、应用登记新素材都在宿主路由。
 * 面板挂载入口见 index.js，改动不碰 panel/timeline。
 */
import { h, useState, useEffect, useRef, useCallback, useMemo, Btn, Notice, C, S, useSurface } from '../../ui.js'
import { usePlayback } from '../audio.js'
import { contentEndSec, itemLengthSec } from '../serialize.js'
import { peaksUrl } from '../peaks.js'
import * as rollApi from './api.js'
import {
  MIN_NOTE_SEC, addNote, canMerge, changedDiff, changedSpan, clipWindow, createEditor, deleteNote,
  displayPhrases, draftKey, isDirty, legatoNote, mergeWithNext, moveNote, noteById,
  pitchRange, projectToScore, resizeNote, restoreDraft, scoreForDraft, scoreToProject,
  splitNote, updateNote,
} from './model.js'
import {
  KEY_WIDTH, dragDeltaToNote, gridStep, hitTest, layoutRoll, loopFromDrag, pitchName,
} from './geometry.js'
import { DARK, LIGHT, drawRoll, drawRuler, drawWaveform } from './draw.js'
import { createPiano } from './piano.js'

const RULER_HEIGHT = 24
const WAVE_HEIGHT = 56
const DEFAULT_GRID_HEIGHT = 300

function isDarkSurface(color) {
  const match = String(color ?? '').match(/rgba?\(([^)]+)\)/)
  if (match) {
    const [r, g, b] = match[1].split(',').map(Number)
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) < 140
  }
  return true
}

function clock(sec) {
  const value = Math.max(0, Number(sec) || 0)
  return `${Math.floor(value / 60)}:${(value % 60).toFixed(1).padStart(4, '0')}`
}

function useElementSize(ref) {
  const [size, setSize] = useState({ width: 0, height: 0 })
  useEffect(() => {
    const node = ref.current
    if (!node) return undefined
    const measure = () => {
      const rect = node.getBoundingClientRect()
      setSize((current) => (Math.abs(current.width - rect.width) < 0.5 && Math.abs(current.height - rect.height) < 0.5
        ? current
        : { width: Math.max(1, rect.width), height: Math.max(1, rect.height) }))
    }
    measure()
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(measure)
      observer.observe(node)
      return () => observer.disconnect()
    }
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [ref])
  return size
}

function prepareCanvas(canvas, width, height) {
  if (!canvas) return null
  const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1
  const cssWidth = Math.max(1, width)
  const cssHeight = Math.max(1, height)
  const pixelWidth = Math.round(cssWidth * dpr)
  const pixelHeight = Math.round(cssHeight * dpr)
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight
  const context = canvas.getContext('2d')
  if (!context) return null
  context.setTransform(dpr, 0, 0, dpr, 0, 0)
  return { context, width: cssWidth, height: cssHeight }
}

function Segment({ options, value, onChange }) {
  return h('div', { style: { display: 'inline-flex', border: `1px solid ${C.border}`, borderRadius: 7, overflow: 'hidden' } },
    options.map((option) => h('button', {
      key: option.value,
      type: 'button',
      onClick: () => onChange(option.value),
      title: option.title || option.label,
      style: {
        border: 'none',
        borderRight: `1px solid ${C.border}`,
        background: value === option.value ? C.accent : 'transparent',
        color: value === option.value ? '#fff' : 'inherit',
        padding: '4px 10px',
        fontSize: 12,
        cursor: 'pointer',
      },
    }, option.label)))
}

function LyricField({ note, nonce, onCommit, onSpaceToggle }) {
  const [text, setText] = useState(note.lyric)
  const ref = useRef(null)
  useEffect(() => { setText(note.lyric) }, [note.id, note.lyric])
  useEffect(() => {
    if (!nonce) return
    const node = ref.current
    if (!node) return
    node.focus()
    node.select()
  }, [nonce, note.id])
  const commit = () => {
    if (text !== note.lyric) onCommit(text)
  }
  return h('input', {
    ref,
    value: text,
    placeholder: '歌词（空 = 延续上一个字）',
    spellCheck: false,
    onChange: (event) => setText(event.target.value),
    onBlur: commit,
    onKeyDown: (event) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Enter') { event.preventDefault(); commit(); event.currentTarget.blur(); return }
      if (event.code === 'Space' && !event.shiftKey) {
        // 普通空格是播放/暂停；Shift+空格才是歌词里的空格（方案 §4 第 4 条）。
        event.preventDefault()
        commit()
        event.currentTarget.blur()
        onSpaceToggle()
      }
    },
    style: { ...S.input, fontSize: 12 },
  })
}

function LegacyPanel({ info, busy, onImport, onEars }) {
  return h('div', { style: { padding: 18, display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 620 } },
    h('h3', { style: { margin: 0, fontSize: 15 } }, '这段演唱没有可编辑的谱'),
    h('p', { style: { ...S.desc, margin: 0, lineHeight: 1.7 } }, info?.reason || '旧素材没有保存音高与时值，打开工程不会重算或覆盖原音频。'),
    info?.legacy?.text ? h('div', { style: { ...S.notice(), display: 'flex', flexDirection: 'column', gap: 4 } },
      h('span', null, `旧记录里的歌词：${info.legacy.text}`),
      info.legacy.device ? h('span', { style: { ...S.desc, fontSize: 11 } }, `渲染设备：${info.legacy.device}`) : null) : null,
    h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
      h(Btn, { kind: 'primary', onClick: onImport, disabled: busy }, busy ? '导入中…' : '导入已有谱 JSON'),
      h(Btn, { onClick: onEars, disabled: true, title: info?.capabilities?.recognizeHint || '需要安装耳朵' }, '从人声恢复（需耳朵）')),
    h('p', { style: { ...S.desc, fontSize: 11, margin: 0 } },
      '导入的谱会标明来源；耳朵恢复的谱会标为估算。两者都不改动原音频。'))
}

export function SingRoll({
  root,
  projectId,
  project,
  materials = [],
  trackId,
  trackName = '',
  item,
  update,
  applyMaterial,
  refreshMaterials,
  onClose,
  embedded = false,
  // 测试或独立页面可以直接注入初始谱，省掉一次请求。
  initialScore = null,
}) {
  const surface = useSurface()
  const colors = useMemo(() => (isDarkSurface(surface) ? DARK : LIGHT), [surface])
  const materialId = item?.material ?? null

  const [load, setLoad] = useState({ status: 'loading', error: '' })
  const [info, setInfo] = useState(null)
  const [editor, setEditorState] = useState(null)
  const [historyTick, setHistoryTick] = useState(0)
  const [selection, setSelection] = useState(null)
  const [hover, setHover] = useState(null)
  const [mode, setMode] = useState(0)
  const [accompaniment, setAccompaniment] = useState(true)
  const [preview, setPreview] = useState({ status: 'idle' })
  const [applyState, setApplyState] = useState({ status: 'idle', error: '' })
  const [notice, setNotice] = useState('')
  const [lyricNonce, setLyricNonce] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [positionSec, setPositionSec] = useState(0)
  const [loop, setLoop] = useState(null)
  const [size, setSize] = useState({ width: 900, height: DEFAULT_GRID_HEIGHT })
  const [importBusy, setImportBusy] = useState(false)

  const editorRef = useRef(null)
  const pastRef = useRef([])
  const futureRef = useRef([])
  const previewRef = useRef(preview)
  const modeRef = useRef(mode)
  const accompanimentRef = useRef(accompaniment)
  const loopRef = useRef(loop)
  const selectionRef = useRef(selection)
  const playingRef = useRef(false)
  const positionRef = useRef(0)
  const genRef = useRef(0)
  const abortRef = useRef(null)
  const draftTimerRef = useRef(null)
  const noticeTimerRef = useRef(null)
  const ownCtxRef = useRef(null)
  const pianoRef = useRef(null)
  const previewNodeRef = useRef(null)
  const rafRef = useRef(0)
  const anchorRef = useRef(null)
  const lastScoreRef = useRef(0)
  const lastUiRef = useRef(0)
  const dragRef = useRef(null)
  const loopDragRef = useRef(null)
  const gridWrapRef = useRef(null)
  const gridCanvasRef = useRef(null)
  const waveCanvasRef = useRef(null)
  const rulerCanvasRef = useRef(null)
  const fileInputRef = useRef(null)
  const playTokenRef = useRef(0)
  const draftLoadedRef = useRef(false)
  const sourceKeyRef = useRef('')

  const playback = usePlayback(root, projectId)

  const showNotice = useCallback((text) => {
    setNotice(text)
    clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => setNotice(''), 3200)
  }, [])

  const setEditor = useCallback((next) => {
    editorRef.current = next
    setEditorState(next)
  }, [])

  const ensureContext = useCallback(() => {
    if (ownCtxRef.current) return ownCtxRef.current
    const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext
    if (!Ctor) throw new Error('浏览器不支持 WebAudio，无法试听')
    ownCtxRef.current = new Ctor()
    pianoRef.current = createPiano(ownCtxRef.current)
    return ownCtxRef.current
  }, [])

  useEffect(() => { previewRef.current = preview }, [preview])
  useEffect(() => { modeRef.current = mode }, [mode])
  useEffect(() => { accompanimentRef.current = accompaniment }, [accompaniment])
  useEffect(() => { loopRef.current = loop }, [loop])
  useEffect(() => { selectionRef.current = selection }, [selection])

  const commit = useCallback((updater) => {
    const current = editorRef.current
    if (!current) return null
    let next
    try {
      next = updater(current)
    } catch (error) {
      showNotice(error.message)
      return null
    }
    if (!next || next === current) return current
    pastRef.current.push(current)
    if (pastRef.current.length > 100) pastRef.current.shift()
    futureRef.current = []
    setEditor(next)
    setHistoryTick((value) => value + 1)
    return next
  }, [setEditor, showNotice])

  const undo = useCallback(() => {
    const past = pastRef.current
    if (!past.length) return
    futureRef.current.push(editorRef.current)
    setEditor(past.pop())
    setHistoryTick((value) => value + 1)
  }, [setEditor])

  const redo = useCallback(() => {
    const future = futureRef.current
    if (!future.length) return
    pastRef.current.push(editorRef.current)
    setEditor(future.pop())
    setHistoryTick((value) => value + 1)
  }, [setEditor])

  // -------------------------------------------------------------------------
  // 打开：读谱、读草稿、定位片段

  const loadScore = useCallback(async () => {
    if (!root || !projectId || !materialId) return
    setLoad({ status: 'loading', error: '' })
    try {
      const data = initialScore ?? await rollApi.getScore(root, projectId, materialId)
      setInfo(data)
      if (!data.editable) {
        setEditor(null)
        setLoad({ status: 'ready', error: '' })
        return
      }
      let baseEditor = createEditor(data, {
        trackId,
        itemId: item?.id ?? null,
        item: item
          ? { startSec: item.startSec, inSec: item.inSec, outSec: item.outSec }
          : null,
      })
      let restored = false
      try {
        const drafts = await rollApi.getDrafts(root, projectId)
        const draft = drafts?.drafts?.[item?.id]
        if (draft?.score && draft.materialId === materialId && Array.isArray(draft.score.notes) && draft.score.notes.length > 0) {
          baseEditor = restoreDraft(baseEditor, draft.score)
          restored = true
        }
      } catch {
        // 草稿读不出来不影响打开原谱。
      }
      draftLoadedRef.current = restored
      setEditor(baseEditor)
      setSelection(baseEditor.notes[0]?.id ?? null)
      pastRef.current = []
      futureRef.current = []
      setHistoryTick((value) => value + 1)
      setPreview({ status: 'idle' })
      setPositionSec(Math.max(0, scoreToProject(baseEditor, 0)))
      setLoop(null)
      setLoad({ status: 'ready', error: '' })
      if (restored) showNotice('已恢复上次未应用的修改')
    } catch (error) {
      setLoad({ status: 'error', error: error.message })
    }
    // Deliberately keyed on the clip's identity and edges, not on the object:
    // the panel may hand a new object every render without reopening the score.
  }, [root, projectId, materialId, trackId, item?.id, item?.startSec, item?.inSec, item?.outSec, initialScore, setEditor, showNotice])

  useEffect(() => { void loadScore() }, [loadScore])

  // -------------------------------------------------------------------------
  // 草稿自动保存

  useEffect(() => {
    const current = editor
    if (load.status !== 'ready' || !current || !root || !projectId) return undefined
    if (!isDirty(current)) {
      if (draftLoadedRef.current) {
        draftLoadedRef.current = false
        void rollApi.deleteDraft(root, projectId, item?.id).catch(() => {})
      }
      return undefined
    }
    if (current.notes.length === 0) {
      // An empty score cannot be saved (the server needs at least one note), so
      // an older draft must not come back on the next open.
      draftLoadedRef.current = false
      void rollApi.deleteDraft(root, projectId, item?.id).catch(() => {})
      return undefined
    }
    clearTimeout(draftTimerRef.current)
    draftTimerRef.current = setTimeout(() => {
      void rollApi.saveDraft(root, projectId, {
        itemId: item?.id,
        trackId,
        materialId: current.materialId,
        score: scoreForDraft(current),
      }).catch(() => {})
    }, 700)
    return () => clearTimeout(draftTimerRef.current)
  }, [editor, load.status, root, projectId, trackId, item?.id])

  // -------------------------------------------------------------------------
  // 试听生成：只接受最后一次修改

  const generatePreview = useCallback(async (current) => {
    const sequence = ++genRef.current
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const key = draftKey(current)
    setPreview((previous) => ({
      status: 'rendering',
      key,
      previousId: previous.status === 'ready' ? previous.id : null,
        error: '',
    }))
    try {
      const data = await rollApi.renderPreview({
        root,
        projectId,
        materialId: current.materialId,
        notes: current.notes,
        voicebank: current.voicebank,
        device: current.device,
        signal: controller.signal,
      })
      if (sequence !== genRef.current) return
      if (data.unchanged) {
        setPreview({ status: 'current', key })
        return
      }
      const context = ensureContext()
      const buffer = await rollApi.loadAudioBuffer(context, data.url, controller.signal)
      if (sequence !== genRef.current) return
      setPreview({
        status: 'ready',
        id: data.previewId,
        url: data.url,
        buffer,
        durationSec: data.durationSec,
        notes: data.notes,
        changedPhrases: data.changedPhrases ?? [],
        key,
        error: '',
      })
    } catch (error) {
      if (controller.signal.aborted || sequence !== genRef.current) return
      setPreview((previous) => ({
        status: 'error',
        key,
        error: error.message,
        notes: previous.notes ?? null,
        id: previous.id ?? null,
      }))
    }
  }, [root, projectId, ensureContext])

  const previewCurrent = Boolean(editor && preview.status === 'ready' && preview.key === draftKey(editor))

  useEffect(() => {
    if (load.status !== 'ready' || !editor || !info?.editable) return undefined
    if (!isDirty(editor) || editor.notes.length === 0) {
      if (previewRef.current.status !== 'idle') setPreview({ status: 'idle' })
      return undefined
    }
    // 自动生成只在听「修改后演唱」时发生；切到该模式会立刻补一次，
    // 不切就不会为了预览白跑声库。
    const waiting = previewRef.current.status === 'rendering'
    if (mode !== 2 || waiting) return undefined
    const timer = setTimeout(() => { void generatePreview(editorRef.current) }, 650)
    return () => clearTimeout(timer)
  }, [editor, mode, load.status, info?.editable, generatePreview])

  // -------------------------------------------------------------------------
  // 播放

  const maxProjectSec = useMemo(() => {
    const end = Math.max(contentEndSec(project), project?.durationSec ?? 0)
    const clipEnd = editor
      ? editor.item.startSec + itemLengthSec({ outSec: editor.item.outSec, inSec: editor.item.inSec })
      : 0
    return Math.max(end, clipEnd, 0.1)
  }, [project, editor])
  const clipStartProject = useMemo(() => (editor ? scoreToProject(editor, 0) : 0), [editor])
  const clipEndProject = useMemo(() => (editor ? scoreToProject(editor, editor.durationSec) : 0), [editor])

  const stopOwnAudio = useCallback(() => {
    pianoRef.current?.stopAll()
    if (previewNodeRef.current) {
      try { previewNodeRef.current.stop() } catch { /* already stopped */ }
      try { previewNodeRef.current.disconnect() } catch { /* already gone */ }
      previewNodeRef.current = null
    }
  }, [])

  const currentPosition = useCallback(() => {
    const anchor = anchorRef.current
    const context = ownCtxRef.current
    if (!playingRef.current || !anchor || !context) return positionRef.current
    return Math.max(anchor.base, anchor.base + (context.currentTime - anchor.at))
  }, [])

  const desiredProject = useCallback((current) => {
    const previewReady = previewRef.current.status === 'ready' && previewRef.current.key === draftKey(current)
    if (modeRef.current === 0) return project
    if (modeRef.current === 2 && !previewReady) return project
    if (!accompanimentRef.current) return { ...project, tracks: [] }
    return { ...project, tracks: (project?.tracks ?? []).filter((track) => track.id !== trackId) }
  }, [project, trackId])

  const scheduleOwn = useCallback((current, fromProject, when) => {
    stopOwnAudio()
    const scoreAt = projectToScore(current, fromProject)
    lastScoreRef.current = scoreAt
    if (modeRef.current === 1) {
      for (const note of current.notes) {
        if (note.start <= scoreAt + 1e-6 && scoreAt < note.start + note.dur - 1e-3) {
          // Starting mid-note: the first chord sounds at once, for its remainder.
          pianoRef.current?.play(note.midi, { durationSec: Math.max(0.08, note.start + note.dur - scoreAt), when: 0 })
        }
      }
      return
    }
    if (modeRef.current !== 2) return
    const cached = previewRef.current
    if (cached.status !== 'ready' || cached.key !== draftKey(current) || !cached.buffer) return
    const context = ownCtxRef.current
    const offset = Math.max(0, Math.min(cached.buffer.duration, scoreAt))
    if (offset >= cached.buffer.duration - 1e-3) return
    const delay = Math.max(0, -scoreAt)
    const source = context.createBufferSource()
    source.buffer = cached.buffer
    source.connect(context.destination)
    source.start(when + delay, offset, cached.buffer.duration - offset)
    previewNodeRef.current = source
  }, [stopOwnAudio])

  const startAt = useCallback(async (projectSec) => {
    const current = editorRef.current
    if (!current) return
    const token = ++playTokenRef.current
    const context = ensureContext()
    const from = Math.max(0, Math.min(maxProjectSec, Number(projectSec) || 0))
    stopOwnAudio()
    positionRef.current = from
    setPositionSec(from)
    playingRef.current = true
    setPlaying(true)
    const target = desiredProject(current)
    try {
      playback.setProject(target)
      if ((target.tracks ?? []).length > 0) await playback.play(from, { wrap: false })
      else playback.pause()
    } catch {
      // 伴奏失败不影响钢琴和修改后演唱的试听。
    }
    if (token !== playTokenRef.current) return
    const at = context.currentTime + 0.03
    anchorRef.current = { base: from, at }
    scheduleOwn(current, from, at)
    cancelAnimationFrame(rafRef.current)
    const tick = () => {
      if (!playingRef.current) return
      const anchor = anchorRef.current
      const ctx = ownCtxRef.current
      if (!anchor || !ctx) return
      const position = anchor.base + Math.max(0, ctx.currentTime - anchor.at)
      positionRef.current = position
      const now = performance.now()
      if (now - lastUiRef.current > 33) {
        lastUiRef.current = now
        setPositionSec(position)
      }
      const ed = editorRef.current
      if (ed && modeRef.current === 1) {
        const score = projectToScore(ed, position)
        for (const note of ed.notes) {
          if (note.start > lastScoreRef.current + 1e-6 && note.start <= score + 1e-3) {
            pianoRef.current?.play(note.midi, { durationSec: note.dur })
          }
        }
        lastScoreRef.current = Math.max(lastScoreRef.current, score)
      }
      const currentLoop = loopRef.current
      if (currentLoop && position >= currentLoop.to - 0.02) {
        void startAt(currentLoop.from)
        return
      }
      if (position >= maxProjectSec - 0.01) {
        playingRef.current = false
        setPlaying(false)
        stopOwnAudio()
        playback.pause()
        cancelAnimationFrame(rafRef.current)
        const reset = loopRef.current?.from ?? 0
        positionRef.current = reset
        setPositionSec(reset)
        return
      }
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
  }, [ensureContext, maxProjectSec, playback, desiredProject, scheduleOwn, stopOwnAudio])

  const stopPlaying = useCallback(() => {
    const at = currentPosition()
    playTokenRef.current++
    playingRef.current = false
    setPlaying(false)
    cancelAnimationFrame(rafRef.current)
    stopOwnAudio()
    playback.pause()
    positionRef.current = at
    setPositionSec(at)
  }, [currentPosition, playback, stopOwnAudio])

  const seek = useCallback((projectSec) => {
    const wanted = Math.max(0, Math.min(maxProjectSec, Number(projectSec) || 0))
    positionRef.current = wanted
    setPositionSec(wanted)
    if (playingRef.current) void startAt(wanted)
    else { positionRef.current = wanted; setPositionSec(wanted) }
  }, [maxProjectSec, startAt])

  // 模式、伴奏、修改后声音是否就绪，任何一项变化都从当前位置继续，不跳位置。
  useEffect(() => {
    const current = editor
    if (!current) return
    const previewReady = preview.status === 'ready' && preview.key === draftKey(current)
    const sourceKey = `${mode}|${accompaniment ? 1 : 0}|${mode === 2 && previewReady ? 'preview' : 'current'}`
    if (sourceKeyRef.current && sourceKeyRef.current !== sourceKey && playingRef.current) {
      const at = currentPosition()
      void startAt(at)
    }
    sourceKeyRef.current = sourceKey
  }, [mode, accompaniment, preview.status, preview.id, editor, currentPosition, startAt])

  useEffect(() => () => {
    playTokenRef.current++
    playingRef.current = false
    cancelAnimationFrame(rafRef.current)
    stopOwnAudio()
    clearTimeout(draftTimerRef.current)
    clearTimeout(noticeTimerRef.current)
    abortRef.current?.abort()
  }, [stopOwnAudio])

  // -------------------------------------------------------------------------
  // 尺寸、布局与绘制

  const gridSize = useElementSize(gridWrapRef)
  const pitch = useMemo(() => (editor ? pitchRange(editor) : { low: 57, high: 72 }), [editor])
  const scoreDuration = editor?.durationSec ?? info?.durationSec ?? 1
  const gridHeight = gridSize.height > 40 ? gridSize.height : DEFAULT_GRID_HEIGHT
  const gridWidth = gridSize.width > 80 ? gridSize.width : 900
  const layout = useMemo(() => layoutRoll({
    width: gridWidth,
    height: gridHeight,
    durationSec: scoreDuration,
    low: pitch.low,
    high: pitch.high,
    // The piano keys are their own DOM column, so the canvas starts at zero.
    keyWidth: 0,
  }), [gridWidth, gridHeight, scoreDuration, pitch.low, pitch.high])
  const waveLayout = useMemo(() => layoutRoll({
    width: gridWidth,
    height: WAVE_HEIGHT,
    durationSec: scoreDuration,
    low: pitch.low,
    high: pitch.high,
    keyWidth: 0,
  }), [gridWidth, scoreDuration, pitch.low, pitch.high])
  const rulerLayout = useMemo(() => layoutRoll({
    width: gridWidth,
    height: RULER_HEIGHT,
    durationSec: scoreDuration,
    low: pitch.low,
    high: pitch.high,
    keyWidth: 0,
  }), [gridWidth, scoreDuration, pitch.low, pitch.high])
  const step = useMemo(() => gridStep(scoreDuration, gridWidth), [scoreDuration, gridWidth])
  const playheadScore = editor ? projectToScore(editor, positionSec) : 0
  const loopScore = useMemo(() => (loop && editor
    ? { from: projectToScore(editor, loop.from), to: projectToScore(editor, loop.to) }
    : null), [loop, editor])
  const windowScore = useMemo(() => (editor ? clipWindow(editor) : null), [editor])
  const phrases = useMemo(() => (editor ? displayPhrases(editor) : []), [editor])

  useEffect(() => {
    const painted = prepareCanvas(gridCanvasRef.current, layout.width, layout.height)
    if (!painted || !editor) return
    drawRoll(painted.context, {
      layout, editor, selection, hover, colors, gridStepSec: step,
      playheadSec: playheadScore, loop: loopScore, window: windowScore, phrases,
    })
  }, [layout, editor, selection, hover, colors, step, playheadScore, loopScore, windowScore, phrases])

  useEffect(() => {
    const painted = prepareCanvas(waveCanvasRef.current, waveLayout.width, waveLayout.height)
    if (!painted) return
    drawWaveform(painted.context, { layout: waveLayout, peaks: info?.peaks ?? null, colors, window: windowScore })
  }, [waveLayout, colors, windowScore, info?.peaks])

  useEffect(() => {
    const painted = prepareCanvas(rulerCanvasRef.current, rulerLayout.width, rulerLayout.height)
    if (!painted) return
    drawRuler(painted.context, { layout: rulerLayout, colors, gridStepSec: step, loop: loopScore, playheadSec: playheadScore })
  }, [rulerLayout, colors, step, loopScore, playheadScore])

  // 波形数据：和剪辑台同一份 peaks 文件。
  useEffect(() => {
    if (!materialId || !root || !projectId) return undefined
    let cancelled = false
    const controller = new AbortController()
    rollApi.loadPeaks(peaksUrl(root, projectId, materialId), controller.signal)
      .then((peaks) => {
        if (cancelled || !peaks) return
        setInfo((current) => (current ? { ...current, peaks } : current))
      })
      .catch(() => {})
    return () => { cancelled = true; controller.abort() }
  }, [root, projectId, materialId])

  // 选中音被撤销掉后不要留下一个不存在的选择。
  useEffect(() => {
    if (editor && selection && !noteById(editor, selection)) setSelection(editor.notes[0]?.id ?? null)
  }, [editor, selection])

  // -------------------------------------------------------------------------
  // 指针编辑

  const gridPoint = useCallback((event) => {
    const rect = gridCanvasRef.current.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }, [])

  const onGridPointerDown = useCallback((event) => {
    if (!editor) return
    const { x, y } = gridPoint(event)
    const hit = hitTest(editor, layout, x, y)
    if (hit.kind === 'note') {
      setSelection(hit.id)
      if (modeRef.current === 1) {
        try { ensureContext(); pianoRef.current?.play(hit.note.midi, { durationSec: 0.35 }) } catch { /* no audio */ }
      }
      event.currentTarget.setPointerCapture?.(event.pointerId)
      dragRef.current = {
        id: hit.id,
        edge: hit.edge,
        base: editor,
        x,
        y,
        note: noteById(editor, hit.id),
        lastMidi: hit.note.midi,
      }
    } else {
      setSelection(null)
    }
  }, [editor, layout, gridPoint, ensureContext])

  const onGridPointerMove = useCallback((event) => {
    if (!editor) return
    const { x, y } = gridPoint(event)
    if (!dragRef.current) {
      const hit = hitTest(editor, layout, x, y)
      setHover(hit.kind === 'note' ? hit.id : null)
      return
    }
    const drag = dragRef.current
    const dx = x - drag.x
    const dy = y - drag.y
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return
    if (drag.edge === 'start' || drag.edge === 'end') {
      const target = drag.edge === 'start' ? drag.note.start + dx / layout.pxPerSec : drag.note.start + drag.note.dur + dx / layout.pxPerSec
      setEditor(resizeNote(drag.base, drag.id, { edge: drag.edge, toSec: target }))
    } else {
      const moved = dragDeltaToNote(layout, drag.note, { dxPx: dx, dyPx: dy })
      const next = moveNote(drag.base, drag.id, moved)
      const note = noteById(next, drag.id)
      // 拖动中改音高时立即试听新音（方案 §4 第 5 条），不等松手。
      if (modeRef.current === 1 && note && note.midi !== drag.lastMidi) {
        drag.lastMidi = note.midi
        try { pianoRef.current?.play(note.midi, { durationSec: 0.22, velocity: 0.12 }) } catch { /* no audio */ }
      }
      setEditor(next)
    }
  }, [editor, layout, gridPoint, setEditor, ensureContext])

  const endDrag = useCallback(() => {
    const drag = dragRef.current
    dragRef.current = null
    if (!drag) return
    const current = editorRef.current
    if (current && current !== drag.base) {
      pastRef.current.push(drag.base)
      if (pastRef.current.length > 100) pastRef.current.shift()
      futureRef.current = []
      setHistoryTick((value) => value + 1)
      setEditor(current)
    }
  }, [setEditor])

  const onGridDoubleClick = useCallback((event) => {
    if (!editor) return
    const { x, y } = gridPoint(event)
    const hit = hitTest(editor, layout, x, y)
    if (hit.kind === 'note') {
      setSelection(hit.id)
      setLyricNonce((value) => value + 1)
      return
    }
    const beforeIds = new Set(editor.notes.map((note) => note.id))
    const next = commit((current) => addNote(current, {
      start: hit.sec,
      midi: hit.midi,
      dur: Math.min(0.5, Math.max(MIN_NOTE_SEC, current.durationSec - hit.sec)),
      lyric: '啦',
    }))
    if (next && next !== editor) {
      const created = next.notes.find((note) => !beforeIds.has(note.id))
      setSelection(created?.id ?? null)
      setLyricNonce((value) => value + 1)
    }
  }, [editor, layout, gridPoint, commit])

  // 标尺：单击定位，拖动设循环，双击清除循环。
  const onRulerPointerDown = useCallback((event) => {
    const rect = rulerCanvasRef.current.getBoundingClientRect()
    const x = event.clientX - rect.left
    loopDragRef.current = { x, moved: false, from: rulerLayout.secOf(x) }
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }, [rulerLayout])

  const onRulerPointerMove = useCallback((event) => {
    const drag = loopDragRef.current
    if (!drag) return
    const rect = rulerCanvasRef.current.getBoundingClientRect()
    const x = event.clientX - rect.left
    if (Math.abs(x - drag.x) > 3) drag.moved = true
    if (!drag.moved) return
    const to = rulerLayout.secOf(x)
    const current = editorRef.current
    if (!current) return
    const range = loopFromDrag(drag.from, to, current.durationSec)
    if (!range) return
    setLoop({ from: scoreToProject(current, range.from), to: scoreToProject(current, range.to) })
  }, [rulerLayout])

  const onRulerPointerUp = useCallback((event) => {
    const drag = loopDragRef.current
    loopDragRef.current = null
    if (!drag) return
    const rect = rulerCanvasRef.current.getBoundingClientRect()
    const x = event.clientX - rect.left
    if (!drag.moved) {
      const current = editorRef.current
      if (current) seek(scoreToProject(current, rulerLayout.secOf(x)))
    }
  }, [rulerLayout, seek])

  // -------------------------------------------------------------------------
  // 键盘

  const close = useCallback(async () => {
    const current = editorRef.current
    try {
      if (current && isDirty(current) && current.notes.length > 0) {
        await rollApi.saveDraft(root, projectId, {
          itemId: item?.id,
          trackId,
          materialId: current.materialId,
          score: scoreForDraft(current),
        })
      } else if (current && (!isDirty(current) || current.notes.length === 0)) {
        await rollApi.deleteDraft(root, projectId, item?.id).catch(() => {})
      }
    } catch {
      // 退出不能被草稿失败挡住。
    }
    stopPlaying()
    onClose?.()
  }, [editorRef, root, projectId, item?.id, trackId, stopPlaying, onClose])

  useEffect(() => {
    const onKeyDown = (event) => {
      const target = event.target
      const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      if (event.isComposing || event.keyCode === 229) return
      if (event.code === 'Space' && !typing) {
        event.preventDefault()
        if (!event.repeat) {
          if (playingRef.current) stopPlaying()
          else void startAt(positionRef.current)
        }
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        void close()
        return
      }
      if (typing) return
      if ((event.ctrlKey || event.metaKey) && ['z', 'y'].includes(event.key.toLowerCase())) {
        event.preventDefault()
        if (event.key.toLowerCase() === 'y' || event.shiftKey) redo()
        else undo()
        return
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && selectionRef.current) {
        event.preventDefault()
        const id = selectionRef.current
        commit((current) => deleteNote(current, id))
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [startAt, stopPlaying, close, undo, redo, commit])

  // -------------------------------------------------------------------------
  // 操作按钮

  const selectedNote = editor && selection ? noteById(editor, selection) : null
  const dirty = Boolean(editor && isDirty(editor))
  const diff = useMemo(() => (editor ? changedDiff(editor) : { count: 0 }), [editor, historyTick])
  const span = useMemo(() => (editor ? changedSpan(editor) : null), [editor, historyTick])

  const applyChanges = useCallback(async () => {
    const current = editorRef.current
    if (!current || !dirty || applyState.status === 'applying') return
    setApplyState({ status: 'applying', error: '' })
    stopPlaying()
    const previewReady = previewRef.current.status === 'ready' && previewRef.current.key === draftKey(current)
    try {
      const result = await rollApi.applyScore({
        root,
        projectId,
        materialId: current.materialId,
        notes: current.notes,
        voicebank: current.voicebank,
        device: current.device,
        previewId: previewReady ? previewRef.current.id : undefined,
      })
      if (result.unchanged) {
        setApplyState({ status: 'idle', error: '' })
        showNotice('没有需要应用的修改')
        return
      }
      const material = result.material
      const label = (current.notes.map((note) => note.lyric).join('') || item?.label || material.id).slice(0, 24)
      if (typeof applyMaterial === 'function' && item?.id) {
        // 走剪辑台自己的 onEdit：与普通剪辑共用撤销、自动保存和脏标记。
        applyMaterial(material.id, { label })
      } else if (typeof update === 'function' && item?.id) {
        update((draft) => {
          const track = (draft.tracks ?? []).find((entry) => entry.id === trackId)
          const clip = track?.items?.find((entry) => entry.id === item.id)
          if (clip) {
            clip.material = material.id
            clip.label = label
          }
          return draft
        }, '改谱后只替换所选演唱片段')
      }
      await rollApi.deleteDraft(root, projectId, item?.id).catch(() => {})
      try {
        await refreshMaterials?.()
      } catch {
        // The material is already registered; a stale list must not turn a
        // successful apply into a failure the user would retry.
      }
      // Stay on the new take: its notes are now the applied baseline, so the
      // header stops calling the score "unapplied" if the caller keeps the
      // overlay open.
      const appliedPhrases = result.score?.phrases ?? current.phrases
      const appliedEditor = {
        ...current,
        materialId: material.id,
        notes: current.notes.map((note) => ({ ...note })),
        baseNotes: current.notes.map((note) => ({ ...note })),
        phrases: appliedPhrases.map((phrase) => ({ ...phrase })),
        basePhrases: appliedPhrases.map((phrase) => ({ ...phrase })),
      }
      setEditor(appliedEditor)
      pastRef.current = []
      futureRef.current = []
      setHistoryTick((value) => value + 1)
      setPreview({ status: 'idle' })
      setApplyState({ status: 'applied', error: '' })
      showNotice('已应用：原演唱和原谱都保留，可撤销')
      onClose?.({ applied: true, materialId: material.id, itemId: item?.id, trackId })
    } catch (error) {
      setApplyState({ status: 'error', error: error.message })
    }
  }, [dirty, applyState.status, stopPlaying, root, projectId, update, applyMaterial, item?.id, item?.label, trackId, refreshMaterials, onClose, showNotice, setEditor])

  const discardChanges = useCallback(async () => {
    const current = editorRef.current
    if (!current) return
    stopPlaying()
    await rollApi.deleteDraft(root, projectId, item?.id).catch(() => {})
    pastRef.current = []
    futureRef.current = []
    setHistoryTick((value) => value + 1)
    await loadScore()
    showNotice('已放弃未应用的修改')
  }, [stopPlaying, root, projectId, item?.id, loadScore, showNotice])

  const importScoreFile = useCallback(async (file) => {
    if (!file) return
    setImportBusy(true)
    try {
      const text = await file.text()
      const parsed = JSON.parse(text)
      const score = Array.isArray(parsed) ? { notes: parsed } : parsed
      await rollApi.importScore(root, projectId, materialId, {
        score,
        source: score.source === 'ears' ? 'ears' : 'imported',
        estimated: score.estimated === true,
        replace: info?.editable === true || info?.origin === 'score' || info?.origin === 'broken-score',
      })
      await loadScore()
      showNotice('谱已导入；原音频没有改动')
    } catch (error) {
      showNotice(`导入失败：${error.message}`)
    } finally {
      setImportBusy(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }, [root, projectId, materialId, info?.origin, loadScore, showNotice])

  // -------------------------------------------------------------------------
  // 渲染

  const statusText = (() => {
    if (applyState.status === 'applying') return '正在应用…'
    if (preview.status === 'rendering') return '正在更新这句…'
    if (preview.status === 'error') return `生成失败：${preview.error}`
    if (dirty && previewCurrent) return '试听已就绪 · 未应用'
    if (dirty) return '未应用修改'
    if (load.status === 'loading') return '读取谱…'
    if (preview.status === 'current') return '与当前演唱一致'
    return '与当前演唱一致'
  })()
  const editable = info?.editable === true

  const overlayStyle = {
    position: embedded ? 'absolute' : 'fixed',
    inset: 0,
    zIndex: 60,
    display: 'flex',
    flexDirection: 'column',
    background: isDarkSurface(surface) ? '#15181e' : '#ffffff',
    color: 'inherit',
    minWidth: 0,
    minHeight: 0,
  }

  if (load.status === 'error') {
    return h('div', { style: overlayStyle },
      h('div', { style: { padding: 18, display: 'flex', flexDirection: 'column', gap: 10 } },
        h(Notice, { tone: 'error' }, `打不开这段演唱的谱：${load.error}`),
        h(Btn, { onClick: loadScore }, '重试'),
        h(Btn, { onClick: close }, '返回')))
  }

  return h('div', { style: overlayStyle },
    // 顶部：返回、工程名、撤销重做、应用
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderBottom: `1px solid ${C.border}`, flexWrap: 'wrap' } },
      h(Btn, { onClick: close, title: '退出改谱，未应用的修改会保留' }, '← 返回'),
      h('span', { style: { fontWeight: 600, fontSize: 13 } }, trackName || '演唱'),
      item?.label ? h('span', { style: { ...S.desc, fontSize: 11 } }, item.label) : null,
      h('span', { style: S.chip }, editable ? `${editor?.notes.length ?? 0} 个音` : '旧素材 · 只读'),
      info?.estimated ? h('span', { style: { ...S.chip, color: C.warn } }, '估算谱') : null,
      h('span', { style: { flex: 1 } }),
      editable ? h(Btn, { onClick: undo, disabled: pastRef.current.length === 0, title: '撤销 (Ctrl+Z)' }, '撤销') : null,
      editable ? h(Btn, { onClick: redo, disabled: futureRef.current.length === 0, title: '重做 (Ctrl+Y)' }, '重做') : null,
      editable ? h(Btn, { onClick: discardChanges, disabled: !dirty, title: '回到已应用的声音和谱' }, '放弃修改') : null,
      editable ? h(Btn, {
        kind: 'primary',
        onClick: applyChanges,
        disabled: !dirty || applyState.status === 'applying' || (editor?.notes.length ?? 0) === 0,
        title: '生成新素材并只替换这个片段，原演唱保留',
      }, applyState.status === 'applying' ? '应用修改…' : '应用修改') : null),

    // 试听与编辑工具
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px', borderBottom: `1px solid ${C.border}`, flexWrap: 'wrap' } },
      h(Btn, { onClick: () => { if (playingRef.current) stopPlaying(); else void startAt(positionRef.current) }, title: '播放 / 暂停（空格）' }, playing ? '暂停' : '播放'),
      h(Btn, { onClick: () => { stopPlaying(); seek(loop?.from ?? 0) }, title: '停止并回到循环起点' }, '停止'),
      h('span', { style: { fontFamily: 'Consolas, monospace', fontSize: 13, minWidth: 56, textAlign: 'center' } }, clock(positionSec)),
      h('span', { style: { width: 1, height: 18, background: C.border } }),
      editable ? h(Segment, {
        value: mode,
        onChange: (value) => setMode(value),
        options: [
          { value: 0, label: '当前演唱', title: '剪辑台里已经应用的声音' },
          { value: 1, label: '钢琴', title: '内置钢琴，点音即响' },
          { value: 2, label: '修改后演唱', title: '停止拖动后自动重唱改动句' },
        ],
      }) : null,
      editable ? h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, whiteSpace: 'nowrap' } },
        h('input', {
          type: 'checkbox',
          checked: accompaniment,
          onChange: (event) => setAccompaniment(event.target.checked),
        }),
        '含伴奏') : null,
      h('span', { style: { flex: 1 } }),
      editable ? h(Btn, {
        onClick: () => {
          const current = editorRef.current
          if (!current) return
          const beforeIds = new Set(current.notes.map((note) => note.id))
          const next = commit((value) => addNote(value, {
            start: projectToScore(value, positionRef.current),
            midi: selectedNote?.midi ?? 60,
            dur: 0.4,
            lyric: '啦',
          }))
          if (next && next !== current) {
            const created = next.notes.find((note) => !beforeIds.has(note.id))
            setSelection(created?.id ?? null)
            setLyricNonce((value) => value + 1)
          }
        },
        disabled: !editor,
        title: '在播放线新增一个音符',
      }, '＋ 音符') : null,
      editable ? h(Btn, {
        onClick: () => {
          const current = editorRef.current
          if (!current || !selection) return
          commit((value) => splitNote(value, selection, projectToScore(value, positionSec)))
        },
        disabled: !selectedNote || selectedNote.dur < MIN_NOTE_SEC * 2,
      }, '拆分') : null,
      editable ? h(Btn, {
        onClick: () => { if (!selection) return; commit((current) => mergeWithNext(current, selection)) },
        disabled: !editor || !selection || !canMerge(editor, selection),
      }, '合并') : null,
      editable ? h(Btn, {
        onClick: () => { if (!selection) return; commit((current) => legatoNote(current, selection)) },
        disabled: !selection,
      }, '延音') : null,
      editable ? h(Btn, {
        onClick: () => { if (!selection) return; commit((current) => deleteNote(current, selection)) },
        disabled: !selection,
      }, '删除') : null),

    h('div', { style: { display: 'flex', flex: 1, minHeight: 0 } },
      h('div', { style: { display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0 } },
        h('div', { style: { height: RULER_HEIGHT, flex: 'none', display: 'flex', borderBottom: `1px solid ${C.border}` } },
          h('div', { style: { width: KEY_WIDTH, flex: 'none', fontSize: 10, color: C.muted, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRight: `1px solid ${C.border}` } }, '秒'),
          h('div', { style: { flex: 1, minWidth: 0, position: 'relative', cursor: 'crosshair' } },
            h('canvas', {
              ref: rulerCanvasRef,
              onPointerDown: onRulerPointerDown,
              onPointerMove: onRulerPointerMove,
              onPointerUp: onRulerPointerUp,
              onDoubleClick: () => setLoop(null),
              style: { display: 'block', width: '100%', height: '100%', touchAction: 'none' },
            }))),
        h('div', { style: { height: WAVE_HEIGHT, flex: 'none', display: 'flex', borderBottom: `1px solid ${C.border}` } },
          h('div', { style: { width: KEY_WIDTH, flex: 'none', fontSize: 10, color: C.muted, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRight: `1px solid ${C.border}` } }, '波形'),
          h('div', { style: { flex: 1, minWidth: 0, position: 'relative' } },
            h('canvas', { ref: waveCanvasRef, style: { display: 'block', width: '100%', height: '100%' } }))),
        editable
          ? h('div', { style: { display: 'flex', flex: 1, minHeight: 120, overflow: 'hidden' } },
          h('div', {
            style: {
              width: KEY_WIDTH, flex: 'none', overflow: 'hidden', borderRight: `1px solid ${C.border}`,
              paddingTop: layout.padTop, boxSizing: 'border-box',
            },
          },
            Array.from({ length: pitch.high - pitch.low + 1 }, (_, index) => {
              const midi = pitch.high - index
              const black = [1, 3, 6, 8, 10].includes(((midi % 12) + 12) % 12)
              return h('div', {
                key: midi,
                onClick: () => {
                  try { ensureContext(); pianoRef.current?.play(midi, { durationSec: 0.5 }) } catch { /* no audio */ }
                },
                title: `试听 ${pitchName(midi)}`,
                style: {
                  height: layout.rowHeight,
                  fontSize: Math.min(10, Math.max(8, layout.rowHeight - 2)),
                  color: black ? '#aeb7c8' : '#313849',
                  background: black ? '#272d39' : '#cfd5df',
                  borderBottom: '1px solid rgba(0,0,0,0.25)',
                  display: 'flex', alignItems: 'center', justifyContent: 'flex-end',
                  paddingRight: 6, cursor: 'pointer', overflow: 'hidden', boxSizing: 'border-box',
                },
              }, ((midi % 12) === 0 || layout.rowHeight > 16) ? pitchName(midi) : '')
            })),
          h('div', { ref: gridWrapRef, style: { flex: 1, minWidth: 0, position: 'relative' } },
            h('canvas', {
              ref: gridCanvasRef,
              onPointerDown: onGridPointerDown,
              onPointerMove: onGridPointerMove,
              onPointerUp: endDrag,
              onPointerCancel: endDrag,
              onPointerLeave: () => setHover(null),
              onDoubleClick: onGridDoubleClick,
              style: { display: 'block', width: '100%', height: '100%', touchAction: 'none', cursor: 'default' },
            }),
            !editor ? h('div', { style: { position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: C.muted, fontSize: 12, padding: 16, textAlign: 'center' } },
              load.status === 'loading' ? '读取谱…' : (info?.reason || '这段演唱没有可编辑的谱')) : null))
          : h('div', { style: { flex: 1, minHeight: 160, overflow: 'auto', display: 'flex', justifyContent: 'center' } },
            h(LegacyPanel, {
              info,
              busy: importBusy,
              onImport: () => fileInputRef.current?.click(),
              onEars: () => showNotice(info?.capabilities?.recognizeHint || '需要安装耳朵'),
            }))),

      // 右侧：所选音符属性与状态
      editable ? h('div', {
        style: {
          width: 236, flex: 'none', borderLeft: `1px solid ${C.border}`, padding: 10,
          display: 'flex', flexDirection: 'column', gap: 10, overflow: 'auto', boxSizing: 'border-box',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
          h('b', { style: { fontSize: 12, flex: 1 } }, selectedNote ? '音符属性' : '这段演唱'),
          h('span', { style: { fontSize: 11, color: C.muted } }, statusText)),
        selectedNote
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                h(Btn, { onClick: () => commit((current) => updateNote(current, selectedNote.id, { midi: selectedNote.midi + 1 })) }, '−'),
                h('b', { style: { flex: 1, textAlign: 'center', fontSize: 16 } }, pitchName(selectedNote.midi)),
                h(Btn, { onClick: () => commit((current) => updateNote(current, selectedNote.id, { midi: selectedNote.midi - 1 })) }, '＋')),
              h('span', { style: { fontSize: 11, color: C.muted } }, '移调'),
              h(LyricField, {
                note: selectedNote,
                nonce: lyricNonce,
                onCommit: (value) => commit((current) => updateNote(current, selectedNote.id, { lyric: value })),
                onSpaceToggle: () => { if (playingRef.current) stopPlaying(); else void startAt(positionRef.current) },
              }),
              h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 } },
                h('label', { style: { fontSize: 11, color: C.muted, display: 'flex', flexDirection: 'column', gap: 3 } }, '起点 / 秒',
                  h('input', {
                    type: 'number', step: '0.01', value: selectedNote.start.toFixed(2),
                    onChange: (event) => commit((current) => updateNote(current, selectedNote.id, { start: Number(event.target.value) })),
                    style: { ...S.input, fontSize: 12 },
                  })),
                h('label', { style: { fontSize: 11, color: C.muted, display: 'flex', flexDirection: 'column', gap: 3 } }, '时长 / 秒',
                  h('input', {
                    type: 'number', step: '0.01', value: selectedNote.dur.toFixed(2),
                    onChange: (event) => commit((current) => resizeNote(current, selectedNote.id, { edge: 'end', toSec: selectedNote.start + Number(event.target.value) })),
                    style: { ...S.input, fontSize: 12 },
                  }))),
              h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                h(Btn, {
                  onClick: () => commit((current) => splitNote(current, selectedNote.id, selectedNote.start + selectedNote.dur / 2)),
                  disabled: selectedNote.dur < MIN_NOTE_SEC * 2,
                }, '拆分'),
                h(Btn, { onClick: () => commit((current) => legatoNote(current, selectedNote.id)) }, '延音'),
                h(Btn, { onClick: () => commit((current) => mergeWithNext(current, selectedNote.id)) }, '并入下一个')),
              h('p', { style: { ...S.desc, fontSize: 11, margin: 0 } },
                '双击音符填词；空歌词表示延续上一个字。拖动两端改长短。'))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('p', { style: { ...S.desc, fontSize: 12, margin: 0, lineHeight: 1.7 } }, '双击空白新增音符，双击音符填词。拖动改时间和音高，拖两端改长短。'),
              dirty ? h(Notice, null,
                `共 ${diff.count} 处改动${span ? `，涉及 ${span.start.toFixed(2)}–${span.end.toFixed(2)} 秒` : ''}。应用后只替换所选片段，原演唱保留。`) : null,
              preview.status === 'error' ? h(Notice, { tone: 'error' }, preview.error) : null,
              preview.status === 'rendering' ? h('p', { style: { ...S.desc, fontSize: 11, margin: 0 } }, '声库正在重唱改动句，只采用最后一次修改。') : null,
              h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                h(Btn, { onClick: () => fileInputRef.current?.click(), disabled: importBusy }, importBusy ? '导入中…' : '导入已有谱'),
                h(Btn, {
                  onClick: () => {
                    if (!editor || !isDirty(editor)) return
                    void generatePreview(editorRef.current)
                  },
                  disabled: !dirty || preview.status === 'rendering',
                }, '生成修改后演唱'))),
        h('span', { style: { flex: 1 } }),
        applyState.status === 'error' ? h(Notice, { tone: 'error' }, `应用失败：${applyState.error}`) : null,
        h('p', { style: { ...S.desc, fontSize: 11, margin: 0, lineHeight: 1.6 } },
          `声库：${editor?.voicebank || '跟随设置'}　设备：${editor?.device || '自动'}`,
          info?.estimated ? '　（估算谱）' : ''),
        h('p', { style: { ...S.desc, fontSize: 11, margin: 0, lineHeight: 1.6 } },
          '空格播放 / 暂停；Shift+空格在歌词里输入空格；Esc 退出。')) : null),

    notice ? h('div', { style: { position: 'absolute', bottom: 14, left: '50%', transform: 'translateX(-50%)', ...S.notice(), background: surface, padding: '8px 14px', zIndex: 5 } }, notice) : null,
    h('input', {
      ref: fileInputRef,
      type: 'file',
      accept: 'application/json,.json',
      style: { display: 'none' },
      onChange: (event) => { const file = event.target.files?.[0]; if (file) void importScoreFile(file) },
    }))
}
