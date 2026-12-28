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
  MIN_NOTE_SEC, addNote, canMerge, changedDiff, changedSpan, clipWindow, createEditor, deleteNote, deleteNotes,
  displayPhrases, draftKey, isDirty, legatoNote, mergeWithNext, moveNote, moveNotes, noteById,
  pitchRange, projectToScore, resizeNote, restoreDraft, rollMentionPayload, scoreForDraft, scoreToProject,
  splitNote, updateNote,
} from './model.js'
import {
  DEFAULT_VIEW_SEC, KEY_WIDTH, MIN_ROW_HEIGHT, MIN_VIEW_SEC, defaultView, dragDeltaToNote, followView, fullView,
  gridStep, hitTest, layoutRoll, loopFromDrag, normalizeView, notesInRect, panView, pitchName, selectionRect, viewThumb, zoomView,
} from './geometry.js'
import { DARK, LIGHT, drawRoll, drawRuler, drawWaveform } from './draw.js'
import { createPiano } from './piano.js'
import { auditionProject } from './audition.js'
import { previewMatches, takeSource } from './preview-state.js'
import { tr } from '../copy.js'
import { useComposerCollapse, collapsedRootStyle, ComposerCollapseButton } from '../composer-collapse.js'
import { GridControls, useMonitorSettings } from '../grid-controls.js'
import { clickMonitor } from '../metronome.js'
import { gridMarks, snapTime } from '../../../project/music-grid.js'

const TIME_HEIGHT = 24
const WAVE_HEIGHT = 56
const SCROLLBAR_HEIGHT = 12

// 纵向滚动条实际占的宽度：量一次就够，标尺/波形/网格按它让出同样的宽度。
let measuredScrollbarWidth = null
function scrollbarWidth() {
  if (measuredScrollbarWidth !== null) return measuredScrollbarWidth
  if (typeof document === 'undefined') return 0
  const probe = document.createElement('div')
  probe.style.cssText = 'width:100px;height:100px;overflow-y:scroll;position:absolute;top:-9999px'
  document.body.appendChild(probe)
  measuredScrollbarWidth = probe.offsetWidth - probe.clientWidth
  probe.remove()
  return measuredScrollbarWidth
}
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

function LyricField({ note, nonce, onCommit }) {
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
    'data-roll-lyric': true,
    value: text,
    placeholder: tr('歌词（空 = 延续上一个字）', 'Lyric (empty = hold the previous syllable)'),
    spellCheck: false,
    onChange: (event) => setText(event.target.value),
    onBlur: commit,
    onKeyDown: (event) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Enter') { event.preventDefault(); commit(); event.currentTarget.blur(); return }
      // 歌词框里的普通空格就是空格（英文歌词和中文输入法都要用）；播放/暂停
      // 只在编辑框外响应，见下面的 window keydown。
    },
    style: { ...S.input, fontSize: 12 },
  })
}

function earsHintOf(info) {
  const fallback = tr('需要安装耳朵，并接好识谱能力', 'Install Ears and connect score recognition first')
  return info?.capabilities?.recognizeHint
    ? tr(info.capabilities.recognizeHint, fallback)
    : fallback
}

function LegacyPanel({ info, busy, onImport, onRecover, recovering, canRecover, mutedText = 'rgba(128,128,128,0.95)' }) {
  const reason = (() => {
    switch (info?.reasonCode) {
      case 'legacy-no-score':
        return tr(
          '旧演唱素材只保存了歌词和渲染设备，没有音高与时值；可以导入已有谱，或恢复成估算谱后再改。',
          'This old take kept only its lyrics and render device, so it has no pitches or timing. Import an existing score, or recover an estimate before editing.',
        )
      case 'score-unreadable':
        return tr('谱文件读不出来，原音频不受影响；可以重新导入一份谱。', 'The score file cannot be read; the audio is fine. Import a score to continue.')
      case 'snapshot-incomplete':
        return tr('旧记录里的谱不完整；可以导入一份完整谱。', 'The score in the old record is incomplete; import a complete one.')
      case 'no-score':
        return tr(
          '这段声音没有谱。可以导入已有谱，或等耳朵安装后从人声恢复。',
          'This sound has no score. Import one, or let Ears recover it from the vocal once installed.',
        )
      default:
        return info?.reason || tr('没有可编辑的演唱谱。', 'No editable singing score.')
    }
  })()
  return h('div', { style: { padding: 18, display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 620 } },
    h('h3', { style: { margin: 0, fontSize: 15 } }, tr('这段演唱没有可编辑的谱', 'This take has no editable score')),
    h('p', { style: { ...S.desc, color: mutedText, margin: 0, lineHeight: 1.7 } }, reason),
    info?.legacy?.text ? h('div', { style: { ...S.notice(), display: 'flex', flexDirection: 'column', gap: 4 } },
      h('span', null, tr(`旧记录里的歌词：${info.legacy.text}`, `Lyrics from the old record: ${info.legacy.text}`)),
      info.legacy.device ? h('span', { style: { ...S.desc, color: mutedText, fontSize: 11 } },
        tr(`渲染设备：${info.legacy.device}`, `Rendered on: ${info.legacy.device}`)) : null) : null,
    h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
      h(Btn, {
        kind: canRecover ? 'primary' : undefined,
        onClick: onRecover,
        disabled: !canRecover || busy || recovering,
        title: earsHintOf(info),
      }, recovering
        ? tr('正在恢复…', 'Recovering…')
        : canRecover
          ? tr('恢复可编辑谱（估算）', 'Recover editable score (estimate)')
          : tr('从人声恢复（需耳朵）', 'Recover from vocal (Ears)')),
      h(Btn, { onClick: onImport, disabled: busy },
        busy ? tr('导入中…', 'Importing…') : tr('导入已有谱 JSON', 'Import score JSON'))),
    !canRecover ? h('p', { style: { ...S.desc, color: mutedText, fontSize: 11, margin: 0 } },
      tr(
        '未安装耳朵的识谱与听写组件：打开 AnyAudio 设置 → 耳朵，按需安装；不会自动安装。',
        'Ears score and transcription components are not installed: open AnyAudio Settings → Ears to install them; nothing is installed automatically.',
      )) : null,
    h('p', { style: { ...S.desc, color: mutedText, fontSize: 11, margin: 0 } },
      tr(
        '导入的谱会标明来源；耳朵恢复的谱会标为估算。两者都不改动原音频。',
        'Imported scores keep their source; an Ears recovery is marked as an estimate. Neither changes the audio.',
      )))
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
  onMentionPayload,
  refreshMaterials,
  grid, setGrid, musicSettings,
  onClose,
  composerCollapse = null,
  embedded = false,
  // 测试或独立页面可以直接注入初始谱，省掉一次请求。
  initialScore = null,
}) {
  const surface = useSurface()
  const dark = isDarkSurface(surface)
  const colors = dark ? DARK : LIGHT
  // Secondary text must clear 4.5:1 on both themes; the shell's shared muted
  // grey is too dark on the editor's light background and too dim on its dark one.
  const mutedText = dark ? '#b7c0cd' : '#5b6575'
  const descStyle = { ...S.desc, color: mutedText }
  const materialId = item?.material ?? null

  const [load, setLoad] = useState({ status: 'loading', error: '' })
  const [info, setInfo] = useState(null)
  const [editor, setEditorState] = useState(null)
  const [historyTick, setHistoryTick] = useState(0)
  const [selectedIds, setSelectedIds] = useState([])
  const [marquee, setMarquee] = useState(null)
  const [hover, setHover] = useState(null)
  const [mode, setMode] = useState(0)
  const [accompaniment, setAccompaniment] = useState(true)
  const [preview, setPreview] = useState({ status: 'idle' })
  const [applyState, setApplyState] = useState({ status: 'idle', error: '' })
  const [notice, setNotice] = useState('')
  const [lyricNonce, setLyricNonce] = useState(0)
  const [playing, setPlaying] = useState(false)
  // 播放请求已经发出、但最新重唱还没就绪：等它就绪再从所选位置起播。
  // null 表示没有等待；有值时任何取消动作都会把它清掉（见 cancelPendingPlay）。
  const [pendingPlay, setPendingPlay] = useState(null)
  const [positionSec, setPositionSec] = useState(0)
  const [loop, setLoop] = useState(null)
  // 可视窗口（素材秒）：卷帘窗默认显示一组乐句而不是把整曲压进一屏，
  // 缩放和横向滚动只改这里，谱本身不动。
  const [view, setViewState] = useState({ fromSec: 0, spanSec: DEFAULT_VIEW_SEC })
  const [size, setSize] = useState({ width: 900, height: DEFAULT_GRID_HEIGHT })
  const [importBusy, setImportBusy] = useState(false)
  const [recovering, setRecovering] = useState(false)

  const editorRef = useRef(null)
  const pastRef = useRef([])
  const futureRef = useRef([])
  const previewRef = useRef(preview)
  const modeRef = useRef(mode)
  const accompanimentRef = useRef(accompaniment)
  const loopRef = useRef(loop)
  const selectedIdsRef = useRef([])
  const marqueeDragRef = useRef(null)
  const viewRef = useRef(view)
  const layoutRef = useRef(null)
  const followRef = useRef(null)
  const waveDragRef = useRef(null)
  const scrollDragRef = useRef(null)
  const lastNoteDragEndRef = useRef(0)
  const playingRef = useRef(false)
  const positionRef = useRef(0)
  const genRef = useRef(0)
  const abortRef = useRef(null)
  const pendingPlayRef = useRef(null)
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
  const mainColumnRef = useRef(null)
  const gridCanvasRef = useRef(null)
  const waveCanvasRef = useRef(null)
  const rulerCanvasRef = useRef(null)
  const bodyScrollRef = useRef(null)
  const keysColumnRef = useRef(null)
  const centeredRef = useRef('')
  const centeredNodeRef = useRef(null)
  const centerFrameRef = useRef(0)
  const centerTokenRef = useRef(0)
  const fileInputRef = useRef(null)
  const playTokenRef = useRef(0)
  const draftLoadedRef = useRef(false)
  const sourceKeyRef = useRef('')

  const playback = usePlayback(root, projectId)
  const ownSettings = useMonitorSettings()
  const settings = musicSettings ?? ownSettings
  const [localGrid, setLocalGrid] = useState(project?.musicGrid)
  const musicGrid = setGrid ? grid : localGrid
  const RULER_HEIGHT = musicGrid?.display === 'both' ? 38 : TIME_HEIGHT
  const [clicks] = useState(clickMonitor)
  const { enabled, volume } = settings.monitor
  useEffect(() => clicks.configure(musicGrid, enabled, volume), [musicGrid, enabled, volume, clicks])
  const ownComposerCollapse = useComposerCollapse(composerCollapse ? false : true)
  const composer = composerCollapse ?? ownComposerCollapse

  const scoreDuration = (editor && Number(editor.durationSec)) || Number(info?.durationSec) || 1

  const showNotice = useCallback((text) => {
    setNotice(text)
    clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = setTimeout(() => setNotice(''), 3200)
  }, [])

  /** 设置可视窗口；长度和位置统一在这里收进 [0, duration]。 */
  const applyView = useCallback((next) => {
    const normalized = normalizeView(next, scoreDuration, { minSpanSec: MIN_VIEW_SEC })
    viewRef.current = normalized
    setViewState(normalized)
  }, [scoreDuration])

  const zoomAround = useCallback((anchorSec, factor) => {
    applyView(zoomView(viewRef.current, { anchorSec, factor, durationSec: scoreDuration }))
  }, [applyView, scoreDuration])

  const panBy = useCallback((deltaSec) => {
    applyView(panView(viewRef.current, { deltaSec, durationSec: scoreDuration }))
  }, [applyView, scoreDuration])

  const fitAll = useCallback(() => {
    applyView(fullView(scoreDuration))
  }, [applyView, scoreDuration])

  // 按钮缩放围着播放线；播放线不在窗口里时围着窗口中心，免得一按就跳走。
  const zoomFromPlayhead = useCallback((factor) => {
    const current = editorRef.current
    const v = viewRef.current
    const at = current ? projectToScore(current, positionRef.current) : 0
    const anchor = at >= v.fromSec && at <= v.toSec ? at : v.fromSec + v.spanSec / 2
    zoomAround(anchor, factor)
  }, [zoomAround])

  const setEditor = useCallback((next) => {
    editorRef.current = next
    setEditorState(next)
  }, [])

  const selectIds = useCallback((next) => {
    const ids = [...new Set(next ?? [])]
    const current = selectedIdsRef.current
    if (ids.length === current.length && ids.every((id, index) => id === current[index])) return
    selectedIdsRef.current = ids
    setSelectedIds(ids)
  }, [])

  /**
   * 撤掉「就绪后自动播放」。暂停、跳转、切换、撤销、退出、再改一笔、生成
   * 失败都必须调用它：一次播放请求只能对应那一份最新声音，不能变成一次
   * 没人再要求的自动播放。
   */
  const cancelPendingPlay = useCallback(() => {
    if (!pendingPlayRef.current) return
    pendingPlayRef.current = null
    setPendingPlay(null)
  }, [])

  const ensureContext = useCallback(() => {
    if (ownCtxRef.current) return ownCtxRef.current
    const Ctor = globalThis.AudioContext || globalThis.webkitAudioContext
    if (!Ctor) throw new Error(tr('浏览器不支持 WebAudio，无法试听', 'This browser has no WebAudio, so the take cannot be previewed'))
    ownCtxRef.current = new Ctor()
    pianoRef.current = createPiano(ownCtxRef.current)
    return ownCtxRef.current
  }, [])

  useEffect(() => { previewRef.current = preview }, [preview])
  useEffect(() => { modeRef.current = mode }, [mode])
  useEffect(() => { accompanimentRef.current = accompaniment }, [accompaniment])
  useEffect(() => { loopRef.current = loop }, [loop])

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
    cancelPendingPlay()
    pastRef.current.push(current)
    if (pastRef.current.length > 100) pastRef.current.shift()
    futureRef.current = []
    setEditor(next)
    setHistoryTick((value) => value + 1)
    return next
  }, [cancelPendingPlay, setEditor, showNotice])

  const undo = useCallback(() => {
    const past = pastRef.current
    if (!past.length) return
    cancelPendingPlay()
    futureRef.current.push(editorRef.current)
    setEditor(past.pop())
    setHistoryTick((value) => value + 1)
  }, [cancelPendingPlay, setEditor])

  const redo = useCallback(() => {
    const future = futureRef.current
    if (!future.length) return
    cancelPendingPlay()
    pastRef.current.push(editorRef.current)
    setEditor(future.pop())
    setHistoryTick((value) => value + 1)
  }, [cancelPendingPlay, setEditor])

  // -------------------------------------------------------------------------
  // 打开：读谱、读草稿、定位片段

  const loadScore = useCallback(async () => {
    if (!root || !projectId || !materialId) return
    setLoad({ status: 'loading', error: '' })
    try {
      const data = initialScore ?? await rollApi.getScore(root, projectId, materialId)
      // A reload after recovery must not drop the waveform already fetched for
      // this material; only the score record changed.
      setInfo((previous) => (
        previous?.materialId === data.materialId && previous?.peaks
          ? { ...data, peaks: previous.peaks }
          : data
      ))
      if (!data.editable) {
        setEditor(null)
        selectIds([])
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
      selectIds(baseEditor.notes[0] ? [baseEditor.notes[0].id] : [])
      marqueeDragRef.current = null
      setMarquee(null)
      pastRef.current = []
      futureRef.current = []
      setHistoryTick((value) => value + 1)
      pendingPlayRef.current = null
      setPendingPlay(null)
      setPreview({ status: 'idle' })
      setPositionSec(Math.max(0, scoreToProject(baseEditor, 0)))
      setLoop(null)
      // 长曲打开就看得到歌词：显示 15 秒；起唱在窗口前半段时从 0 开始，
      // 长前奏才把第一个音放到靠左。看全曲用「适应」，不是默认。
      const opened = defaultView(baseEditor.durationSec, { firstNoteSec: baseEditor.notes[0]?.start ?? 0 })
      viewRef.current = opened
      setViewState(opened)
      setLoad({ status: 'ready', error: '' })
      if (restored) showNotice(tr('已恢复上次未应用的修改', 'Restored the unapplied edits from last time'))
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
    const wanted = draftKey(current)
    // 同一份音符已经在生成时不要再起一份：服务端按素材排队，重复请求只会
    // 把真正的最新结果往后推。
    if (previewRef.current.status === 'rendering' && previewRef.current.key === wanted) return
    const sequence = ++genRef.current
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const key = wanted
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

  const previewCurrent = Boolean(editor && previewMatches(editor, preview))

  useEffect(() => {
    if (load.status !== 'ready' || !editor || !info?.editable) return undefined
    if (!isDirty(editor) || editor.notes.length === 0) {
      if (previewRef.current.status !== 'idle') setPreview({ status: 'idle' })
      return undefined
    }
    // 自动生成只在听「修改后演唱」时发生；切到该模式会立刻补一次，
    // 不切就不会为了预览白跑声库。
    const state = previewRef.current
    // 已经对应这份音符的结果（或服务端已确认改动等于原谱）不再重复生成。
    if (state.key === draftKey(editor) && (state.status === 'ready' || state.status === 'current')) {
      return undefined
    }
    // A failed take stays failed until the person edits, presses play, or asks to
    // render again; retrying in a loop would keep the engine busy for nothing.
    if (state.key === draftKey(editor) && state.status === 'error') return undefined
    const waiting = state.status === 'rendering'
    if (mode !== 2 || waiting) return undefined
    const timer = setTimeout(() => {
      const current = editorRef.current
      if (!current || !isDirty(current)) return
      const state = previewRef.current
      // The timer was armed before this render started; do not arm a second one.
      if (state.status === 'rendering' && state.key === draftKey(current)) return
      void generatePreview(current)
    }, 650)
    return () => clearTimeout(timer)
  }, [editor, mode, load.status, info?.editable, preview.status, preview.key, generatePreview])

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
  const snapScore = useCallback(sec => musicGrid?.snap
    ? Math.max(0, Math.min(scoreDuration, snapTime(musicGrid, clipStartProject + sec) - clipStartProject))
    : sec, [musicGrid, clipStartProject, scoreDuration])
  const clipEndProject = useMemo(() => (editor ? scoreToProject(editor, editor.durationSec) : 0), [editor])

  const stopOwnAudio = useCallback(() => {
    clicks.stop()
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
    const source = takeSource(current, previewRef.current)
    // 没有改动时「修改后演唱」就是已经应用的那一版，按当前演唱播放；有改动
    // 且结果就绪时主唱轨退出，由卷帘窗播这一份。等待中的情况不会走到这里。
    const effectiveMode = modeRef.current === 2 && source === 'current' ? 0 : modeRef.current
    return auditionProject(project, trackId, {
      mode: effectiveMode,
      accompaniment: accompanimentRef.current,
      previewReady: source === 'preview',
    })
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
    // 只播正好对应这份音符的试听；没有改动或还没就绪时由工程里的原音负责。
    if (modeRef.current !== 2 || takeSource(current, previewRef.current) !== 'preview') return
    const cached = previewRef.current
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
    // 严禁冒用原音：改动已经存在、最新重唱又没就绪时不启动任何声音。
    if (modeRef.current === 2 && takeSource(current, previewRef.current) === 'wait') return
    const token = ++playTokenRef.current
    const context = ensureContext()
    const from = Math.max(0, Math.min(maxProjectSec, Number(projectSec) || 0))
    stopOwnAudio()
    positionRef.current = from
    setPositionSec(from)
    playingRef.current = true
    setPlaying(true)
    const target = { ...desiredProject(current), musicGrid }
    let lead
    try {
      playback.setProject(target)
      if ((target.tracks ?? []).length > 0) lead = await playback.play(from, { wrap: false })
      else playback.pause()
    } catch {
      // 伴奏失败不影响钢琴和修改后演唱的试听。
    }
    if (token !== playTokenRef.current) return
    const at = context.currentTime + (lead ?? 0.03)
    anchorRef.current = { base: from, at }
    scheduleOwn(current, from, at)
    clicks.start(context, from, at, Math.min(loopRef.current?.to ?? maxProjectSec, maxProjectSec))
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
      if (ed) followRef.current?.(projectToScore(ed, position))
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
  }, [musicGrid, ensureContext, maxProjectSec, playback, desiredProject, scheduleOwn, stopOwnAudio])

  const stopPlaying = useCallback(() => {
    cancelPendingPlay()
    const at = currentPosition()
    playTokenRef.current++
    playingRef.current = false
    setPlaying(false)
    cancelAnimationFrame(rafRef.current)
    stopOwnAudio()
    playback.pause()
    positionRef.current = at
    setPositionSec(at)
  }, [cancelPendingPlay, currentPosition, playback, stopOwnAudio])

  /**
   * 播放入口：能立即发声就立即播；「修改后演唱」还有没生成的改动时，先记下
   * 所选位置，等最新声音就绪后从那里起播。等待期间什么都不响。
   */
  const requestPlay = useCallback((projectSec) => {
    const current = editorRef.current
    if (!current) return
    const from = Math.max(0, Math.min(maxProjectSec, Number(projectSec) || 0))
    if (modeRef.current !== 2) {
      cancelPendingPlay()
      void startAt(from)
      return
    }
    const source = takeSource(current, previewRef.current)
    if (source === 'current' || source === 'preview') {
      cancelPendingPlay()
      void startAt(from)
      return
    }
    const key = draftKey(current)
    const state = previewRef.current
    const pending = { positionSec: from, key, requestedAt: performance.now() }
    pendingPlayRef.current = pending
    setPendingPlay(pending)
    // Do not sit on the 650ms debounce: the person already asked to hear it.
    if (!(state.status === 'rendering' && state.key === key)) void generatePreview(current)
  }, [cancelPendingPlay, generatePreview, maxProjectSec, startAt])

  /** 播放/暂停按钮与空格共用：等待中再按一次是取消，而不是再排一次。 */
  const togglePlay = useCallback(() => {
    if (playingRef.current) {
      stopPlaying()
      return
    }
    if (pendingPlayRef.current) {
      cancelPendingPlay()
      return
    }
    requestPlay(positionRef.current)
  }, [cancelPendingPlay, requestPlay, stopPlaying])

  const seek = useCallback((projectSec) => {
    cancelPendingPlay()
    const wanted = Math.max(0, Math.min(maxProjectSec, Number(projectSec) || 0))
    // 跳到窗口外的时间点（停止回到循环起点、循环回卷）时把窗口带过去，
    // 否则时钟变了、播放线却不在眼前。
    const current = editorRef.current
    if (current) {
      const score = projectToScore(current, wanted)
      const v = viewRef.current
      if (score < v.fromSec + v.spanSec * 0.02 || score > v.fromSec + v.spanSec * 0.98) {
        applyView({ fromSec: score - v.spanSec / 2, spanSec: v.spanSec })
      }
    }
    positionRef.current = wanted
    setPositionSec(wanted)
    if (playingRef.current) void startAt(wanted)
    else { positionRef.current = wanted; setPositionSec(wanted) }
  }, [cancelPendingPlay, maxProjectSec, startAt, applyView])

  // 模式、伴奏、修改后声音是否就绪，任何一项变化都从当前位置继续，不跳位置。
  // 同一处也处理「就绪后自动播放」：只有确实排过播放请求的那一份结果才会
  // 起播；切模式、跳转、暂停、撤销、退出和再改一笔都已把请求撤掉。
  useEffect(() => {
    const current = editor
    if (!current) return
    const source = takeSource(current, preview)
    const effectiveMode = mode === 2 && source === 'current' ? 0 : mode
    const sourceKey = `${effectiveMode}|${accompaniment ? 1 : 0}|${effectiveMode === 2 ? source : 'current'}`
    const changed = sourceKeyRef.current !== sourceKey
    sourceKeyRef.current = sourceKey

    const pending = pendingPlayRef.current
    if (pending) {
      if (mode !== 2 || pending.key !== draftKey(current)) {
        cancelPendingPlay()
        return
      }
      if (source === 'wait') {
        if (preview.status === 'error' && preview.key === pending.key) {
          cancelPendingPlay()
          showNotice(tr('最新演唱生成失败，已取消自动播放', 'The latest take failed, so auto-play was cancelled'))
        }
        return
      }
      const from = pending.positionSec
      cancelPendingPlay()
      void startAt(from)
      return
    }

    if (!changed || !playingRef.current) return
    if (effectiveMode === 2 && source === 'wait') {
      // 编辑让正在播的那一版过期：立刻停住，不拿旧声音顶替，也不自动续播。
      stopPlaying()
      return
    }
    void startAt(currentPosition())
  }, [
    mode, accompaniment, preview, editor, pendingPlay, currentPosition, startAt,
    stopPlaying, cancelPendingPlay, showNotice,
  ])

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

  const gridSize = useElementSize(mainColumnRef)
  const pitch = useMemo(() => (editor ? pitchRange(editor) : { low: 57, high: 72 }), [editor])
  const gridHeight = gridSize.height > 40
    ? Math.max(120, gridSize.height - RULER_HEIGHT - WAVE_HEIGHT - SCROLLBAR_HEIGHT - 4)
    : DEFAULT_GRID_HEIGHT
  // 行高有下限：音域超过一屏时纵向滚动，滚动条会吃掉一点宽度，标尺/波形/网格
  // 用同一份宽度才对得齐。
  const rowHeightFloor = MIN_ROW_HEIGHT
  const pitchRows = Math.max(1, pitch.high - pitch.low + 1)
  const fitsOneScreen = (gridHeight - 12) / pitchRows >= rowHeightFloor
  const scrollbarW = fitsOneScreen ? 0 : scrollbarWidth()
  const gridWidth = (gridSize.width > 80 ? Math.max(200, gridSize.width - KEY_WIDTH - 1) : 900) - scrollbarW
  const layout = useMemo(() => layoutRoll({
    width: gridWidth,
    height: gridHeight,
    minRowHeight: rowHeightFloor,
    durationSec: scoreDuration,
    low: pitch.low,
    high: pitch.high,
    // The piano keys are their own DOM column, so the canvas starts at zero.
    keyWidth: 0,
    view,
  }), [gridWidth, gridHeight, scoreDuration, pitch.low, pitch.high, view])
  const waveLayout = useMemo(() => layoutRoll({
    width: gridWidth,
    height: WAVE_HEIGHT,
    durationSec: scoreDuration,
    low: pitch.low,
    high: pitch.high,
    keyWidth: 0,
    view,
  }), [gridWidth, scoreDuration, pitch.low, pitch.high, view])
  const rulerLayout = useMemo(() => layoutRoll({
    width: gridWidth,
    height: RULER_HEIGHT,
    durationSec: scoreDuration,
    low: pitch.low,
    high: pitch.high,
    keyWidth: 0,
    view,
  }), [RULER_HEIGHT, gridWidth, scoreDuration, pitch.low, pitch.high, view])
  // 画布从 0 开始，键盘是独立的 DOM 列，所以步长按整条网格宽度算。
  const step = useMemo(() => gridStep(view.spanSec, gridWidth, 0), [view.spanSec, gridWidth])
  const beats = useMemo(() => gridMarks(musicGrid, clipStartProject + view.fromSec,
    clipStartProject + view.fromSec + view.spanSec, layout.pxPerSec)
    .map(m => ({ ...m, sec: m.sec - clipStartProject })), [musicGrid, clipStartProject, view, layout])
  layoutRef.current = layout
  const thumb = viewThumb(view, scoreDuration)
  const playheadScore = editor ? projectToScore(editor, positionSec) : 0
  const loopScore = useMemo(() => (loop && editor
    ? { from: projectToScore(editor, loop.from), to: projectToScore(editor, loop.to) }
    : null), [loop, editor])
  const windowScore = useMemo(() => (editor ? clipWindow(editor) : null), [editor])
  const phrases = useMemo(() => (editor ? displayPhrases(editor) : []), [editor])

  // 打开/改谱后窗口要始终落在谱长之内；谱变短时不能留在空白处。
  useEffect(() => {
    const next = normalizeView(viewRef.current, scoreDuration, { minSpanSec: MIN_VIEW_SEC })
    if (next.fromSec !== viewRef.current.fromSec || next.spanSec !== viewRef.current.spanSec) {
      viewRef.current = next
      setViewState(next)
    }
  }, [scoreDuration])

  // 纵向需要滚动时，打开就停在主要音符那一带，而不是顶端的最高音。
  // 用回调 ref：节点挂上时尺寸已经可量，不依赖 React 的副作用时机。
  const centerBody = useCallback((node) => {
    bodyScrollRef.current = node
    // 新一次挂载/布局变化：旧的那串重试立刻作废，不能再和新布局抢 scrollTop。
    centerTokenRef.current += 1
    if (centerFrameRef.current) {
      cancelAnimationFrame(centerFrameRef.current)
      centerFrameRef.current = 0
    }
    if (!node || !editor) return
    // 容器被重建（loading → ready 换分支）时要重新定位，旧节点的位置不算数。
    if (centeredNodeRef.current !== node) {
      centeredNodeRef.current = node
      centeredRef.current = ''
    }
    const key = `${pitch.low}-${pitch.high}-${Math.round(layout.viewportHeight || 0)}`
    if (centeredRef.current === key) return
    // 一屏放得下：本来就没什么可滚，标记一次就结束，不再排重试帧。
    if (node.scrollHeight - node.clientHeight <= 1) {
      centeredRef.current = key
      return
    }
    // 按音高排序取中位音，而不是按时间取中间那个音：后者可能正好在最上面。
    const midis = editor.notes.map((note) => note.midi).sort((a, b) => a - b)
    const midi = midis.length ? midis[Math.floor(midis.length / 2)] : (pitch.low + pitch.high) / 2
    let tries = 0
    const place = () => {
      // 刚挂上时可能还没排版（高度为 0），量不到就等下一帧。
      const maxTop = node.scrollHeight - node.clientHeight
      if (maxTop <= 1) return false
      const y = layout.yOf(midi)
      const target = Math.max(0, Math.min(maxTop, y - node.clientHeight / 2))
      node.scrollTop = target
      // 布局还没落定时浏览器会把 scrollTop 夹回 0，这一帧不算数。
      if (Math.abs(node.scrollTop - target) > 1) return false
      centeredRef.current = key
      return true
    }
    if (place()) return
    const token = centerTokenRef.current
    const tick = () => {
      if (centerTokenRef.current !== token) return
      tries += 1
      if (place() || tries > 30) {
        centerFrameRef.current = 0
        return
      }
      centerFrameRef.current = requestAnimationFrame(tick)
    }
    centerFrameRef.current = requestAnimationFrame(tick)
  }, [editor, pitch.low, pitch.high, layout])

  // 播放时自动翻页：播放线留在窗口里，越到右侧才翻，不每帧都动。
  followRef.current = (scoreSec) => {
    const next = followView(viewRef.current, scoreSec, { durationSec: scoreDuration })
    if (next !== viewRef.current) {
      viewRef.current = next
      setViewState(next)
    }
  }

  // 滚轮：普通滚轮前后滚动时间轴；Shift+滚轮围着鼠标下的时间点缩放。
  // 原生监听才能 preventDefault；React 的 onWheel 在根节点上是 passive 的。
  useEffect(() => {
    const node = mainColumnRef.current
    if (!node) return undefined
    const onWheel = (event) => {
      const nodeRect = node.getBoundingClientRect()
      if (event.clientX < nodeRect.left || event.clientX > nodeRect.right) return
      // Ctrl/⌘/Alt 留给浏览器与系统（页面缩放、快捷键），不抢。
      if (event.ctrlKey || event.metaKey || event.altKey) return
      const gridRect = gridCanvasRef.current?.getBoundingClientRect()
      const keysRect = keysColumnRef.current?.getBoundingClientRect()
      const overKeys = Boolean(keysRect)
        && event.clientX >= keysRect.left && event.clientX <= keysRect.right
        && event.clientY >= keysRect.top && event.clientY <= keysRect.bottom
      event.preventDefault()
      if (event.shiftKey) {
        const anchor = gridRect ? layoutRef.current?.secOf(event.clientX - gridRect.left) : undefined
        zoomAround(anchor, Math.exp(event.deltaY * 0.0015))
        return
      }
      // 左侧琴键：纵向滚动；音符区/时间尺/波形：横向滚动。
      if (overKeys) {
        const body = bodyScrollRef.current
        if (body) body.scrollTop += event.deltaY
        return
      }
      // 触控板的横向手势（deltaX 为主）也按前后滚动处理。
      const delta = (Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY) / 100
      panBy(delta * viewRef.current.spanSec * 0.3)
    }
    node.addEventListener('wheel', onWheel, { passive: false })
    return () => node.removeEventListener('wheel', onWheel)
  }, [panBy, zoomAround])

  useEffect(() => {
    const painted = prepareCanvas(gridCanvasRef.current, layout.width, layout.height)
    if (!painted || !editor) return
    drawRoll(painted.context, {
      layout, editor, selectionIds: new Set(selectedIds), marquee, hover, colors, origin: clipStartProject, gridStepSec: step, beats, display: musicGrid?.display,
      playheadSec: playheadScore, loop: loopScore, window: windowScore, phrases,
    })
  }, [beats, musicGrid, clipStartProject, layout, editor, selectedIds, marquee, hover, colors, step, playheadScore, loopScore, windowScore, phrases])

  useEffect(() => {
    const painted = prepareCanvas(waveCanvasRef.current, waveLayout.width, waveLayout.height)
    if (!painted) return
    drawWaveform(painted.context, {
      layout: waveLayout, peaks: info?.peaks ?? null, colors, window: windowScore,
      loop: loopScore, playheadSec: playheadScore,
    })
  }, [waveLayout, colors, windowScore, info?.peaks, loopScore, playheadScore])

  useEffect(() => {
    const painted = prepareCanvas(rulerCanvasRef.current, rulerLayout.width, rulerLayout.height)
    if (!painted) return
    drawRuler(painted.context, { beats, display: musicGrid?.display, origin: clipStartProject, layout: rulerLayout, colors, gridStepSec: step, loop: loopScore, playheadSec: playheadScore })
  }, [beats, musicGrid, clipStartProject, rulerLayout, colors, step, loopScore, playheadScore])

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

  // 选中的音被删除或撤销掉后不要留下不存在的选择。
  useEffect(() => {
    if (!editor) return
    const alive = selectedIds.filter((id) => noteById(editor, id))
    if (alive.length === selectedIds.length) return
    if (selectedIds.length === 1 && editor.notes.length > 0) selectIds([editor.notes[0].id])
    else selectIds(alive)
  }, [editor, selectedIds, selectIds])

  // -------------------------------------------------------------------------
  // 指针编辑

  const gridPoint = useCallback((event) => {
    const rect = gridCanvasRef.current.getBoundingClientRect()
    return { x: event.clientX - rect.left, y: event.clientY - rect.top }
  }, [])

  const onGridPointerDown = useCallback((event) => {
    if (!editor) return
    if (event.button !== undefined && event.button !== 0) return
    const { x, y } = gridPoint(event)
    const hit = hitTest(editor, layout, x, y)
    if (hit.kind === 'note') {
      const currentSelection = selectedIdsRef.current
      const inSelection = currentSelection.includes(hit.id)
      const group = inSelection && currentSelection.length > 1
      if (!inSelection) selectIds([hit.id])
      if (modeRef.current === 1) {
        try { ensureContext(); pianoRef.current?.play(hit.note.midi, { durationSec: 0.35 }) } catch { /* no audio */ }
      }
      event.currentTarget.setPointerCapture?.(event.pointerId)
      dragRef.current = {
        id: hit.id,
        ids: group ? [...currentSelection] : [hit.id],
        group,
        edge: group ? null : hit.edge,
        base: editor,
        x,
        y,
        note: noteById(editor, hit.id),
        lastMidi: hit.note.midi,
      }
    } else {
      event.currentTarget.setPointerCapture?.(event.pointerId)
      marqueeDragRef.current = {
        x, y, start: { x, y }, sec: hit.sec, moved: false, base: [...selectedIdsRef.current],
      }
    }
  }, [editor, layout, gridPoint, ensureContext, selectIds])

  const onGridPointerMove = useCallback((event) => {
    if (!editor) return
    const { x, y } = gridPoint(event)
    const marqueeDrag = marqueeDragRef.current
    if (marqueeDrag) {
      const dx = x - marqueeDrag.x
      const dy = y - marqueeDrag.y
      if (!marqueeDrag.moved && Math.hypot(x - marqueeDrag.start.x, y - marqueeDrag.start.y) < 3) return
      marqueeDrag.moved = true
      marqueeDrag.x = x
      marqueeDrag.y = y
      setMarquee(selectionRect(marqueeDrag.start, { x, y }))
      setHover(null)
      selectIds(notesInRect(editor, layout, marqueeDrag.start, { x, y }))
      return
    }
    if (!dragRef.current) {
      const hit = hitTest(editor, layout, x, y)
      setHover(hit.kind === 'note' ? hit.id : null)
      return
    }
    const drag = dragRef.current
    const dx = x - drag.x
    const dy = y - drag.y
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return
    if (drag.group) {
      drag.moved = true
      const next = moveNotes(drag.base, drag.ids, {
        deltaSec: Math.abs(dx) < 1 ? 0 : snapScore(drag.note.start + dx / layout.pxPerSec) - drag.note.start,
        deltaMidi: -Math.round(dy / layout.rowHeight),
      })
      const anchor = noteById(next, drag.id)
      if (modeRef.current === 1 && anchor && anchor.midi !== drag.lastMidi) {
        drag.lastMidi = anchor.midi
        try { pianoRef.current?.play(anchor.midi, { durationSec: 0.22, velocity: 0.12 }) } catch { /* no audio */ }
      }
      setEditor(next)
      return
    }
    if (drag.edge === 'start' || drag.edge === 'end') {
      const target = drag.edge === 'start' ? drag.note.start + dx / layout.pxPerSec : drag.note.start + drag.note.dur + dx / layout.pxPerSec
      setEditor(resizeNote(drag.base, drag.id, { edge: drag.edge, toSec: snapScore(target) }))
    } else {
      const moved = dragDeltaToNote(layout, drag.note, { dxPx: dx, dyPx: dy })
      moved.start = Math.abs(dx) < 1 ? drag.note.start : snapScore(moved.start)
      const next = moveNote(drag.base, drag.id, moved)
      const note = noteById(next, drag.id)
      // 拖动中改音高时立即试听新音（方案 §4 第 5 条），不等松手。
      if (modeRef.current === 1 && note && note.midi !== drag.lastMidi) {
        drag.lastMidi = note.midi
        try { pianoRef.current?.play(note.midi, { durationSec: 0.22, velocity: 0.12 }) } catch { /* no audio */ }
      }
      setEditor(next)
    }
  }, [snapScore, editor, layout, gridPoint, setEditor, ensureContext, selectIds])

  const endDrag = useCallback((collapseGroup = false) => {
    const drag = dragRef.current
    dragRef.current = null
    if (!drag) return
    const current = editorRef.current
    if (current && current !== drag.base) {
      // Only a real move guards the next double click; a plain click on a note
      // must not make the person wait to add a note elsewhere.
      lastNoteDragEndRef.current = performance.now()
      pastRef.current.push(drag.base)
      if (pastRef.current.length > 100) pastRef.current.shift()
      futureRef.current = []
      setHistoryTick((value) => value + 1)
      setEditor(current)
    }
    if (collapseGroup && drag.group && !drag.moved) selectIds([drag.id])
  }, [setEditor, selectIds])

  const finishGridPointer = useCallback(() => {
    const marqueeDrag = marqueeDragRef.current
    if (!marqueeDrag) {
      endDrag(true)
      return
    }
    marqueeDragRef.current = null
    setMarquee(null)
    if (marqueeDrag.moved) {
      lastNoteDragEndRef.current = performance.now()
      return
    }
    selectIds([])
    // 空白处单击定位；拖出选框只改变选择，不移动播放线。
    const current = editorRef.current
    if (current) seek(scoreToProject(current, snapScore(marqueeDrag.sec)))
  }, [snapScore, endDrag, selectIds, seek])

  const cancelGridPointer = useCallback(() => {
    const marqueeDrag = marqueeDragRef.current
    if (marqueeDrag) {
      marqueeDragRef.current = null
      setMarquee(null)
      selectIds(marqueeDrag.base)
      return
    }
    endDrag()
  }, [endDrag, selectIds])

  const onGridDoubleClick = useCallback((event) => {
    if (!editor) return
    // 刚拖过音符的两下不是「新增」：避免拖完手一抖多出一个音。
    if (performance.now() - lastNoteDragEndRef.current < 250) return
    const { x, y } = gridPoint(event)
    const hit = hitTest(editor, layout, x, y)
    if (hit.kind === 'note') {
      selectIds([hit.id])
      setLyricNonce((value) => value + 1)
      return
    }
    const current = editorRef.current
    const start = snapScore(hit.sec)
    if (current) seek(scoreToProject(current, start))
    const beforeIds = new Set(editor.notes.map((note) => note.id))
    const next = commit((current) => addNote(current, {
      start,
      midi: hit.midi,
      dur: Math.min(0.5, Math.max(MIN_NOTE_SEC, current.durationSec - start)),
      lyric: tr('啦', 'la'),
    }))
    if (next && next !== editor) {
      const created = next.notes.find((note) => !beforeIds.has(note.id))
      selectIds(created ? [created.id] : [])
      setLyricNonce((value) => value + 1)
    }
  }, [snapScore, editor, layout, gridPoint, commit, seek, selectIds])

  // 波形：单击（或按下拖到别处松手）定位到那个时间点。双击绝不新增音符，
  // 新增只发生在钢琴网格的空白处。
  const wavePoint = useCallback((event) => {
    const rect = waveCanvasRef.current.getBoundingClientRect()
    return event.clientX - rect.left
  }, [])

  const onWavePointerDown = useCallback((event) => {
    waveDragRef.current = true
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }, [])

  const onWavePointerUp = useCallback((event) => {
    const drag = waveDragRef.current
    waveDragRef.current = null
    if (!drag) return
    const current = editorRef.current
    if (!current) return
    seek(scoreToProject(current, snapScore(waveLayout.secOf(wavePoint(event)))))
  }, [snapScore, waveLayout, wavePoint, seek])

  // 底部横向滚动条：拖滑块平移窗口，点空白把窗口中心挪过去。
  const onScrollPointerDown = useCallback((event) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const x = event.clientX - rect.left
    const current = viewRef.current
    const t = viewThumb(current, scoreDuration)
    const left = t.left * rect.width
    const width = Math.max(8, t.width * rect.width)
    if (x >= left && x <= left + width) {
      scrollDragRef.current = { startX: event.clientX, startFrom: current.fromSec, width: rect.width }
    } else {
      const fraction = Math.max(0, Math.min(1, x / rect.width))
      applyView({ fromSec: fraction * scoreDuration - current.spanSec / 2, spanSec: current.spanSec })
    }
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }, [applyView, scoreDuration])

  const onScrollPointerMove = useCallback((event) => {
    const drag = scrollDragRef.current
    if (!drag) return
    const delta = ((event.clientX - drag.startX) / drag.width) * scoreDuration
    applyView({ fromSec: drag.startFrom + delta, spanSec: viewRef.current.spanSec })
  }, [applyView, scoreDuration])

  const endScrollDrag = useCallback(() => {
    scrollDragRef.current = null
  }, [])

  // 标尺：单击定位，拖动设循环，双击清除循环。
  const onRulerPointerDown = useCallback((event) => {
    const rect = rulerCanvasRef.current.getBoundingClientRect()
    const x = event.clientX - rect.left
    loopDragRef.current = { x, moved: false, from: snapScore(rulerLayout.secOf(x)) }
    event.currentTarget.setPointerCapture?.(event.pointerId)
  }, [snapScore, rulerLayout])

  const onRulerPointerMove = useCallback((event) => {
    const drag = loopDragRef.current
    if (!drag) return
    const rect = rulerCanvasRef.current.getBoundingClientRect()
    const x = event.clientX - rect.left
    if (Math.abs(x - drag.x) > 3) drag.moved = true
    if (!drag.moved) return
    const to = snapScore(rulerLayout.secOf(x))
    const current = editorRef.current
    if (!current) return
    const range = loopFromDrag(drag.from, to, current.durationSec)
    if (!range) return
    setLoop({ from: scoreToProject(current, range.from), to: scoreToProject(current, range.to) })
  }, [snapScore, rulerLayout])

  const onRulerPointerUp = useCallback((event) => {
    const drag = loopDragRef.current
    loopDragRef.current = null
    if (!drag) return
    const rect = rulerCanvasRef.current.getBoundingClientRect()
    const x = event.clientX - rect.left
    if (!drag.moved) {
      const current = editorRef.current
      if (current) seek(scoreToProject(current, snapScore(rulerLayout.secOf(x))))
    }
  }, [snapScore, rulerLayout, seek])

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
      const typing = target && ((target.tagName === 'INPUT' && !['checkbox', 'radio', 'button', 'range'].includes(target.type)) ||
        target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)
      if (event.target?.closest?.('[data-grid-dialog]')) return
      if (event.isComposing || event.keyCode === 229) return
      if ((event.code === 'Space' || event.key === ' ') && !typing) {
        event.preventDefault()
        event.stopImmediatePropagation()
        if (!event.repeat) togglePlay()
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
      const currentIds = selectedIdsRef.current
      if ((event.key === 'Delete' || event.key === 'Backspace') && currentIds.length > 0) {
        event.preventDefault()
        const ids = [...currentIds]
        commit((current) => deleteNotes(current, ids))
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [togglePlay, close, undo, redo, commit])

  // -------------------------------------------------------------------------
  // 操作按钮

  const selection = selectedIds.length === 1 ? selectedIds[0] : null
  const selectedNote = editor && selection ? noteById(editor, selection) : null
  const selectedCount = selectedIds.length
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
        showNotice(tr('没有需要应用的修改', 'Nothing to apply'))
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
        }, tr('改谱后只替换所选演唱片段', 'Replaced only the selected singing clip after editing its score'))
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
      selectIds(selectedIdsRef.current.filter((id) => noteById(appliedEditor, id)))
      pastRef.current = []
      futureRef.current = []
      setHistoryTick((value) => value + 1)
      setPreview({ status: 'idle' })
      setApplyState({ status: 'applied', error: '' })
      showNotice(tr('已应用：原演唱和原谱都保留，可撤销', 'Applied. The original take and score are kept; undo is available'))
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
    showNotice(tr('已放弃未应用的修改', 'Discarded the unapplied edits'))
  }, [stopPlaying, root, projectId, item?.id, loadScore, showNotice])

  /**
   * 把当前片段/所选音放进对话草稿。只交给宿主的输入框，绝不发送。
   */
  const addToChat = useCallback(() => {
    const current = editorRef.current
    if (!current) return
    const ids = selectedIdsRef.current
    const payload = rollMentionPayload(current, ids.length === 1 ? ids[0] : null, { trackName })
    if (!payload) return
    if (typeof onMentionPayload !== 'function') {
      showNotice(tr('当前宿主没有提供添加到对话的入口', 'This host does not provide add-to-chat'))
      return
    }
    onMentionPayload(payload)
    showNotice(tr('已加入对话草稿，不会自动发送', 'Added to the chat draft; nothing was sent'))
  }, [onMentionPayload, trackName, showNotice])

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
      showNotice(tr('谱已导入；原音频没有改动', 'Score imported; the original audio is unchanged'))
    } catch (error) {
      showNotice(tr(`导入失败：${error.message}`, `Import failed: ${error.message}`))
    } finally {
      setImportBusy(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
      }, [root, projectId, materialId, info?.origin, loadScore, showNotice])

      /**
       * 旧演唱轨恢复：用户点击后才运行。结果写成标为估算的谱，原音频不动；
       * 没有安装耳朵时只显示设置提示，不在后台安装。
       */
      const recoverScore = useCallback(async () => {
        if (!materialId || recovering) return
        setRecovering(true)
        try {
          const data = await rollApi.recognizeScore({
            root,
            projectId,
            materialId,
            lyrics: info?.legacy?.text ?? '',
            language: 'auto',
          })
          await loadScore()
          const count = data?.recovery?.notes ?? 0
          showNotice(tr(
            `已恢复 ${count} 个音的估算谱；原音频没有改动`,
            `Recovered an estimated score with ${count} notes; the original audio is unchanged`,
          ))
        } catch (error) {
          showNotice(error.message)
        } finally {
          setRecovering(false)
        }
      }, [materialId, recovering, root, projectId, info?.legacy?.text, loadScore, showNotice])

      // -------------------------------------------------------------------------
  // 渲染

  const statusText = (() => {
    if (applyState.status === 'applying') return tr('正在应用…', 'Applying…')
    if (pendingPlay) return tr('等待最新声音 · 就绪后自动播放', 'Waiting for the latest take · plays when ready')
    if (preview.status === 'rendering') return tr('正在更新这句…', 'Updating this phrase…')
    if (preview.status === 'error') return tr(`生成失败：${preview.error}`, `Generation failed: ${preview.error}`)
    if (dirty && previewCurrent) return tr('试听已就绪 · 未应用', 'Preview ready · not applied')
    if (dirty) return tr('未应用修改', 'Unapplied edits')
    if (load.status === 'loading') return tr('读取谱…', 'Reading score…')
    return tr('与当前演唱一致', 'Matches the current take')
  })()
  const changeSummary = (() => {
    if (!dirty) return ''
    const count = tr(
      `共 ${diff.count} 处改动`,
      `${diff.count} edit${diff.count === 1 ? '' : 's'}`,
    )
    const range = span
      ? tr(
        `，涉及 ${span.start.toFixed(2)}–${span.end.toFixed(2)} 秒`,
        ` from ${span.start.toFixed(2)}–${span.end.toFixed(2)}s`,
      )
      : ''
    return [
      count,
      range,
      tr('。应用后只替换所选片段，原演唱保留。', '. Applying replaces only the selected clip; the original take is kept.'),
    ].join('')
  })()
  const editable = info?.editable === true

  const baseOverlayStyle = {
    position: embedded ? 'absolute' : 'fixed',
    top: 0, left: 0, right: 0, bottom: embedded ? 'var(--aa-composer-inset, 0px)' : 0,
    zIndex: 60,
    display: 'flex',
    flexDirection: 'column',
    background: isDarkSurface(surface) ? '#15181e' : '#ffffff',
    // Never inherit the page's text colour: the overlay paints its own
    // background, and in a light page that meant black buttons and labels on a
    // dark editor (reported from the mounted screenshot).
    color: colors.text,
    minWidth: 0,
    minHeight: 0,
  }
  const overlayStyle = !embedded && composer.collapsed
    ? { ...collapsedRootStyle(baseOverlayStyle, composer.bounds, true), zIndex: 61, background: baseOverlayStyle.background }
    : baseOverlayStyle

  if (load.status === 'error') {
    return h('div', { style: overlayStyle },
      h('div', { style: { padding: 18, display: 'flex', flexDirection: 'column', gap: 10 } },
        h(Notice, { tone: 'error' }, tr(`打不开这段演唱的谱：${load.error}`, `Could not open this take's score: ${load.error}`)),
        h(Btn, { onClick: loadScore }, tr('重试', 'Retry')),
        h(Btn, { onClick: close }, tr('返回', 'Back'))))
  }

  return h('div', {
    'data-roll-overlay': true,
    'data-roll-mode': String(mode),
    'data-roll-accompaniment': accompaniment ? 'on' : 'off',
    // 等待播放与重唱状态是对外可观察的事实，不是只看按钮文案。
    'data-roll-pending-play': pendingPlay ? '1' : '0',
    'data-roll-preview': preview.status,
    style: overlayStyle,
  },
    // 顶部：返回、工程名、撤销重做、应用
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderBottom: `1px solid ${C.border}`, flexWrap: 'wrap' } },
      h(Btn, { onClick: close, title: tr('退出改谱，未应用的修改会保留', 'Leave the note editor; unapplied edits are kept') },
        tr('← 返回', '← Back')),
      h('span', { style: { fontWeight: 600, fontSize: 13 } }, trackName || tr('演唱', 'Vocals')),
      item?.label ? h('span', { style: { ...descStyle, fontSize: 11 } }, item.label) : null,
      h('span', { style: { ...S.chip, color: mutedText } },
        editable
          ? tr(`${editor?.notes.length ?? 0} 个音`, `${editor?.notes.length ?? 0} notes`)
          : tr('旧素材 · 只读', 'Legacy · read-only')),
      info?.estimated ? h('span', { style: { ...S.chip, color: dark ? '#e6b566' : '#8a5a12' } },
        tr('估算谱', 'Estimated score')) : null,
      h('span', { style: { flex: 1 } }),
      editable ? h(Btn, {
        onClick: undo, disabled: pastRef.current.length === 0,
        title: tr('撤销 (Ctrl+Z)', 'Undo (Ctrl+Z)'),
      }, tr('撤销', 'Undo')) : null,
      editable ? h(Btn, {
        onClick: redo, disabled: futureRef.current.length === 0,
        title: tr('重做 (Ctrl+Y)', 'Redo (Ctrl+Y)'),
      }, tr('重做', 'Redo')) : null,
      editable ? h(Btn, {
        onClick: addToChat,
        title: tr('把所选音和歌词时间加入对话草稿（不发送）', 'Add the selected note, lyrics and times to the chat draft (not sent)'),
      }, tr('添加到对话', 'Add to chat')) : null,
      editable ? h(Btn, {
        onClick: discardChanges, disabled: !dirty,
        title: tr('回到已应用的声音和谱', 'Return to the applied take and score'),
      }, tr('放弃修改', 'Discard edits')) : null,
      editable ? h(Btn, {
        kind: 'primary',
        onClick: applyChanges,
        disabled: !dirty || applyState.status === 'applying' || (editor?.notes.length ?? 0) === 0,
        title: tr('生成新素材并只替换这个片段，原演唱保留', 'Render a new take and replace only this clip; the original is kept'),
      }, applyState.status === 'applying' ? tr('应用修改…', 'Applying…') : tr('应用修改', 'Apply changes')) : null,
      composer.supported ? h(ComposerCollapseButton, {
        collapsed: composer.collapsed,
        onToggle: () => composer.setCollapsed(!composer.collapsed),
      }) : null),

    // 试听与编辑工具
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '6px 10px', borderBottom: `1px solid ${C.border}`, flexWrap: 'wrap' } },
      h(Btn, {
        onClick: togglePlay,
        title: pendingPlay
          ? tr('取消等待；最新声音就绪后会自动播放', 'Cancel waiting; the latest take plays once ready')
          : tr('播放 / 暂停（空格）', 'Play / pause (Space)'),
      }, playing ? tr('暂停', 'Pause') : tr('播放', 'Play')),
      h(Btn, {
        onClick: () => { stopPlaying(); seek(loop?.from ?? 0) },
        title: tr('停止并回到循环起点', 'Stop and return to the loop start'),
      }, tr('停止', 'Stop')),
      h('span', {
        'data-roll-clock': true,
        style: { fontFamily: 'Consolas, monospace', fontSize: 13, minWidth: 56, textAlign: 'center' },
      }, clock(positionSec)),
      h(GridControls, { grid: musicGrid, onChange: setGrid ?? setLocalGrid, position: positionSec, settings, root, project, materials, selectedId: item?.id, pause: stopPlaying }),
      pendingPlay
        ? h('span', {
          'data-roll-waiting': true,
          style: {
            fontSize: 11, whiteSpace: 'nowrap', color: dark ? '#e6b566' : '#8a5a12',
          },
        }, tr(`最新声音生成中 · 就绪后从 ${clock(pendingPlay.positionSec)} 自动播放`,
          `Rendering the latest take · plays from ${clock(pendingPlay.positionSec)} when ready`))
        : preview.status === 'rendering'
          ? h('span', {
            'data-roll-rendering': true,
            style: { fontSize: 11, whiteSpace: 'nowrap', color: mutedText },
          }, tr('正在重唱改动句…', 'Re-singing the changed phrase…'))
          : null,
      h('span', { style: { width: 1, height: 18, background: C.border } }),
      h('span', { style: { fontSize: 11, color: mutedText, whiteSpace: 'nowrap' } }, tr('显示', 'Show')),
      h(Btn, {
        onClick: () => zoomFromPlayhead(1.5),
        title: tr('缩小：一屏看更多时间', 'Zoom out: show more time'),
      }, tr('缩小', 'Out')),
      h(Btn, {
        onClick: () => zoomFromPlayhead(1 / 1.5),
        title: tr('放大：看清单个字的歌词', 'Zoom in: read each lyric'),
      }, tr('放大', 'In')),
      h(Btn, {
        onClick: fitAll,
        disabled: view.spanSec >= scoreDuration - 1e-3,
        title: tr('把整曲放进一屏（歌词会变小，可再放大）', 'Fit the whole song (lyrics get small; zoom back in)'),
      }, tr('适应', 'Fit')),
      h('span', { style: { width: 1, height: 18, background: C.border } }),
      editable ? h(Segment, {
        value: mode,
        onChange: (value) => setMode(value),
        options: [
          { value: 0, label: tr('当前演唱', 'Current take'), title: tr('剪辑台里已经应用的声音', 'The sound already applied in the clip bay') },
          { value: 1, label: tr('钢琴', 'Piano'), title: tr('内置钢琴，点音即响', 'Built-in piano; every note sounds at once') },
          { value: 2, label: tr('修改后演唱', 'Modified take'), title: tr('停止拖动后自动重唱改动句', 'Re-sings the changed phrases after you stop dragging') },
        ],
      }) : null,
      editable ? h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, whiteSpace: 'nowrap' } },
        h('input', {
          type: 'checkbox',
          checked: accompaniment,
          onChange: (event) => setAccompaniment(event.target.checked),
        }),
        tr('含伴奏', 'With accompaniment')) : null,
      h('span', { style: { flex: 1 } }),
      editable ? h(Btn, {
        onClick: () => {
          const current = editorRef.current
          if (!current) return
          const beforeIds = new Set(current.notes.map((note) => note.id))
          const next = commit((value) => addNote(value, {
            start: snapScore(projectToScore(value, positionRef.current)),
            midi: selectedNote?.midi ?? 60,
            dur: 0.4,
            lyric: tr('啦', 'la'),
          }))
          if (next && next !== current) {
            const created = next.notes.find((note) => !beforeIds.has(note.id))
            selectIds(created ? [created.id] : [])
            setLyricNonce((value) => value + 1)
          }
        },
        disabled: !editor,
        title: tr('在播放线新增一个音符', 'Add a note at the playhead'),
      }, tr('＋ 音符', '+ Note')) : null,
      editable ? h(Btn, {
        onClick: () => {
          const current = editorRef.current
          if (!current || !selection) return
          commit((value) => splitNote(value, selection, snapScore(projectToScore(value, positionSec))))
        },
        disabled: !selectedNote || selectedNote.dur < MIN_NOTE_SEC * 2,
      }, tr('拆分', 'Split')) : null,
      editable ? h(Btn, {
        onClick: () => { if (!selection) return; commit((current) => mergeWithNext(current, selection)) },
        disabled: !editor || !selection || !canMerge(editor, selection),
      }, tr('合并', 'Merge')) : null,
      editable ? h(Btn, {
        onClick: () => { if (!selection) return; commit((current) => legatoNote(current, selection)) },
        disabled: !selection,
      }, tr('延音', 'Hold')) : null,
      editable ? h(Btn, {
        onClick: () => {
          const ids = [...selectedIdsRef.current]
          if (!ids.length) return
          commit((current) => deleteNotes(current, ids))
        },
        disabled: selectedCount === 0,
        title: selectedCount > 1
          ? tr(`删除选中的 ${selectedCount} 个音符（Delete）`, `Delete the ${selectedCount} selected notes (Delete)`)
          : tr('删除选中的音符（Delete）', 'Delete the selected note (Delete)'),
      }, tr('删除', 'Delete')) : null),

    h('div', { style: { display: 'flex', flex: 1, minHeight: 0, alignItems: 'stretch' } },
      h('div', {
        ref: mainColumnRef,
        'data-roll-view': JSON.stringify({
          fromSec: view.fromSec, spanSec: view.spanSec, toSec: view.toSec,
          pxPerSec: layout.pxPerSec, width: layout.width, durationSec: scoreDuration,
        }),
        style: { display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0 },
      },
        h('div', { style: { height: RULER_HEIGHT, flex: 'none', display: 'flex', borderBottom: `1px solid ${C.border}` } },
          h('div', { style: { width: KEY_WIDTH, flex: 'none', fontSize: 10, color: mutedText, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRight: `1px solid ${C.border}` } },
            musicGrid?.display === 'bars' ? tr('小节', 'Bars') : musicGrid?.display === 'both' ? tr('秒 / 小节', 's / Bars') : tr('秒', 's')),
          h('div', { style: { flex: 1, minWidth: 0, height: RULER_HEIGHT, position: 'relative', cursor: 'crosshair', overflow: 'hidden' } },
            h('canvas', {
              ref: rulerCanvasRef,
              'data-roll-ruler': true,
              onPointerDown: onRulerPointerDown,
              onPointerMove: onRulerPointerMove,
              onPointerUp: onRulerPointerUp,
              onDoubleClick: () => setLoop(null),
              style: { display: 'block', width: `${rulerLayout.width}px`, height: `${RULER_HEIGHT}px`, touchAction: 'none' },
            }))),
        h('div', { style: { height: WAVE_HEIGHT, flex: 'none', display: 'flex', borderBottom: `1px solid ${C.border}` } },
          h('div', { style: { width: KEY_WIDTH, flex: 'none', fontSize: 10, color: mutedText, display: 'flex', alignItems: 'center', justifyContent: 'center', borderRight: `1px solid ${C.border}` } },
            tr('波形', 'Wave')),
          h('div', { style: { flex: 1, minWidth: 0, height: WAVE_HEIGHT, position: 'relative', overflow: 'hidden' } },
            h('canvas', {
              ref: waveCanvasRef,
              'data-roll-wave': true,
              onPointerDown: onWavePointerDown,
              onPointerUp: onWavePointerUp,
              onPointerCancel: () => { waveDragRef.current = null },
              onDoubleClick: (event) => event.preventDefault(),
              style: {
                display: 'block', width: `${waveLayout.width}px`, height: `${WAVE_HEIGHT}px`,
                touchAction: 'none', cursor: 'crosshair',
              },
            }))),
        editable
          ? h('div', {
            ref: centerBody,
            'data-roll-body': true,
            style: { flex: 1, minHeight: 120, overflowY: 'auto', overflowX: 'hidden' },
          },
          h('div', { style: { display: 'flex', alignItems: 'flex-start', minHeight: layout.height } },
          h('div', {
            ref: keysColumnRef,
            'data-roll-keys': true,
            style: {
              width: KEY_WIDTH, height: layout.height, flex: 'none', overflow: 'hidden',
              borderRight: `1px solid ${C.border}`, paddingTop: layout.padTop, boxSizing: 'border-box',
            },
          },
            Array.from({ length: pitch.high - pitch.low + 1 }, (_, index) => {
              const midi = pitch.high - index
              const black = [1, 3, 6, 8, 10].includes(((midi % 12) + 12) % 12)
              return h('div', {
                key: midi,
                'data-roll-key': midi,
                onClick: () => {
                  try { ensureContext(); pianoRef.current?.play(midi, { durationSec: 0.5 }) } catch { /* no audio */ }
                },
                title: tr(`试听 ${pitchName(midi)}`, `Audition ${pitchName(midi)}`),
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
          h('div', { style: { flex: 1, minWidth: 0, height: layout.height, position: 'relative', overflow: 'hidden' } },
            h('canvas', {
              ref: gridCanvasRef,
              'data-roll-canvas': true,
              onPointerDown: onGridPointerDown,
              onPointerMove: onGridPointerMove,
              onPointerUp: finishGridPointer,
              onPointerCancel: cancelGridPointer,
              onPointerLeave: () => setHover(null),
              onDoubleClick: onGridDoubleClick,
              style: {
                display: 'block', position: 'absolute', left: 0, top: 0,
                width: `${layout.width}px`, height: `${layout.height}px`,
                touchAction: 'none', cursor: 'default',
              },
            }),
            !editor ? h('div', { style: { position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: mutedText, fontSize: 12, padding: 16, textAlign: 'center' } },
              load.status === 'loading'
                ? tr('读取谱…', 'Reading score…')
                : (info?.reason || tr('这段演唱没有可编辑的谱', 'This take has no editable score'))) : null)))
          : h('div', { style: { flex: 1, minHeight: 160, overflow: 'auto', display: 'flex', justifyContent: 'center' } },
            h(LegacyPanel, {
              info,
              busy: importBusy,
              mutedText,
              canRecover: info?.capabilities?.recognize === true,
              recovering,
              onRecover: recoverScore,
              onImport: () => fileInputRef.current?.click(),
            })),
        editable ? h('div', {
          'data-roll-scrollbar': true,
          onPointerDown: onScrollPointerDown,
          onPointerMove: onScrollPointerMove,
          onPointerUp: endScrollDrag,
          onPointerCancel: endScrollDrag,
      title: tr('拖动横向滚动；音符区滚轮前后滚动，琴键区滚轮上下滚动，Shift+滚轮缩放', 'Drag to scroll; wheel scrolls the grid sideways, the keys vertically; Shift+wheel zooms'),
          style: {
            height: SCROLLBAR_HEIGHT, flex: 'none', position: 'relative', marginTop: 4, marginLeft: KEY_WIDTH,
            borderRadius: 6, background: C.border, cursor: 'pointer', touchAction: 'none',
            opacity: view.spanSec >= scoreDuration - 1e-3 ? 0.4 : 1,
          },
        }, h('div', {
          'data-roll-thumb': true,
          style: {
            position: 'absolute', top: 2, bottom: 2,
            left: `${thumb.left * 100}%`, width: `${thumb.width * 100}%`,
            minWidth: 16, borderRadius: 5, background: C.accent,
          },
        })) : null),

      // 右侧：所选音符属性与状态
      editable ? h('div', {
        style: {
          width: 236, flex: 'none', borderLeft: `1px solid ${C.border}`, padding: 10,
          display: 'flex', flexDirection: 'column', gap: 10, overflow: 'auto', boxSizing: 'border-box',
        },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
        h('b', { style: { fontSize: 12, flex: 1 } },
          selectedCount > 1
            ? tr(`已选 ${selectedCount} 个音符`, `${selectedCount} notes selected`)
            : selectedNote ? tr('音符属性', 'Note') : tr('这段演唱', 'This take')),
          h('span', { style: { fontSize: 11, color: mutedText } }, statusText)),
        selectedCount > 1
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('p', { style: { ...descStyle, fontSize: 12, margin: 0, lineHeight: 1.7 } },
                tr('拖动任一选中的音可整组移动时间和音高；点空白取消选择。删除会一次移除全部选中的音。',
                  'Drag any selected note to move the group in time and pitch; click empty space to clear. Delete removes all selected notes at once.')),
              h(Btn, {
                onClick: () => {
                  const ids = [...selectedIdsRef.current]
                  if (!ids.length) return
                  const next = commit((current) => deleteNotes(current, ids))
                  if (next && next !== editorRef.current) selectIds([])
                },
              }, tr(`删除选中的 ${selectedCount} 个音符`, `Delete ${selectedCount} selected notes`)),
              dirty ? h(Notice, null, changeSummary) : null)
            : selectedNote
            ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                h(Btn, { onClick: () => commit((current) => updateNote(current, selectedNote.id, { midi: Math.max(0, selectedNote.midi - 1) })) }, '−'),
                h('b', { 'data-roll-pitch': true, style: { flex: 1, textAlign: 'center', fontSize: 16 } }, pitchName(selectedNote.midi)),
                h(Btn, { onClick: () => commit((current) => updateNote(current, selectedNote.id, { midi: Math.min(127, selectedNote.midi + 1) })) }, '＋')),
              h('span', { style: { fontSize: 11, color: mutedText } }, tr('移调', 'Transpose')),
              h(LyricField, {
                note: selectedNote,
                nonce: lyricNonce,
                onCommit: (value) => commit((current) => updateNote(current, selectedNote.id, { lyric: value })),
              }),
              h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 } },
                h('label', { style: { fontSize: 11, color: mutedText, display: 'flex', flexDirection: 'column', gap: 3 } }, tr('起点 / 秒', 'Start / s'),
                  h('input', {
                    type: 'number', step: '0.01', value: selectedNote.start.toFixed(2),
                    onChange: (event) => commit((current) => updateNote(current, selectedNote.id, { start: Number(event.target.value) })),
                    style: { ...S.input, fontSize: 12 },
                  })),
                h('label', { style: { fontSize: 11, color: mutedText, display: 'flex', flexDirection: 'column', gap: 3 } }, tr('时长 / 秒', 'Length / s'),
                  h('input', {
                    type: 'number', step: '0.01', value: selectedNote.dur.toFixed(2),
                    onChange: (event) => commit((current) => resizeNote(current, selectedNote.id, { edge: 'end', toSec: selectedNote.start + Number(event.target.value) })),
                    style: { ...S.input, fontSize: 12 },
                  }))),
              h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                h(Btn, {
                  onClick: () => commit((current) => splitNote(current, selectedNote.id, selectedNote.start + selectedNote.dur / 2)),
                  disabled: selectedNote.dur < MIN_NOTE_SEC * 2,
              }, tr('拆分', 'Split')),
              h(Btn, { onClick: () => commit((current) => legatoNote(current, selectedNote.id)) }, tr('延音', 'Hold')),
              h(Btn, { onClick: () => commit((current) => mergeWithNext(current, selectedNote.id)) }, tr('并入下一个', 'Merge next'))),
              h('p', { style: { ...descStyle, fontSize: 11, margin: 0 } },
                tr('双击音符填词；空歌词表示延续上一个字。拖动两端改长短。',
                  'Double-click a note to write its lyric; an empty lyric holds the previous syllable. Drag either end to resize.')))
            : h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              h('p', { style: { ...descStyle, fontSize: 12, margin: 0, lineHeight: 1.7 } },
                tr('在钢琴网格的空白处拖动框选多个音，拖选中的任一音可整组移动时间和音高；Delete 删除所选。双击空白新增音符，双击音符填词。单击任意时间轴空白（含波形）定位；拖动单个音改时间和音高，拖两端改长短。',
                  'Drag across empty piano-grid space to select notes; drag any selected note to move the group in time and pitch, or press Delete to remove them. Double-click empty space in the piano grid to add a note, double-click a note to write its lyric. Click any blank timeline area (waveform included) to seek; drag a single note to change time and pitch, drag either end to resize.')),
              dirty ? h(Notice, null, changeSummary) : null,
              pendingPlay ? h('p', { 'data-roll-waiting-note': true, style: { ...descStyle, fontSize: 11, margin: 0 } },
                tr(
                  `最新声音还在生成；就绪后从 ${clock(pendingPlay.positionSec)} 自动播放。播放/空格可取消等待。`,
                  `The latest take is still rendering; it will play from ${clock(pendingPlay.positionSec)} when ready. Play/Space cancels the wait.`,
                )) : null,
              preview.status === 'error' ? h(Notice, { tone: 'error' }, preview.error) : null,
              preview.status === 'rendering' ? h('p', { style: { ...descStyle, fontSize: 11, margin: 0 } },
                tr('声库正在重唱改动句，只采用最后一次修改。', 'The voicebank is re-singing the changed phrases; only the latest edit is used.')) : null,
              h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
                h(Btn, { onClick: () => fileInputRef.current?.click(), disabled: importBusy },
                  importBusy ? tr('导入中…', 'Importing…') : tr('导入已有谱', 'Import score')),
                h(Btn, {
                  onClick: () => {
                    if (!editor || !isDirty(editor)) return
                    void generatePreview(editorRef.current)
                  },
                  disabled: !dirty || preview.status === 'rendering',
                }, tr('生成修改后演唱', 'Render modified take')))),
        h('span', { style: { flex: 1 } }),
        applyState.status === 'error' ? h(Notice, { tone: 'error' },
          tr(`应用失败：${applyState.error}`, `Apply failed: ${applyState.error}`)) : null,
        h('p', { style: { ...descStyle, fontSize: 11, margin: 0, lineHeight: 1.6 } },
          tr(
            `声库：${editor?.voicebank || '跟随设置'}　设备：${editor?.device || '自动'}`,
            `Voicebank: ${editor?.voicebank || 'from settings'} · Device: ${editor?.device || 'auto'}`,
          ),
          info?.estimated ? tr('　（估算谱）', '  (estimated score)') : ''),
        h('p', { style: { ...descStyle, fontSize: 11, margin: 0, lineHeight: 1.6 } },
        tr('空格播放 / 暂停；歌词框里直接输入空格；空白处拖动框选多个音，Delete 删除；音符区滚轮横向、琴键区滚轮纵向，Shift+滚轮缩放；Esc 退出。',
            'Space plays/pauses; type spaces directly in a lyric; drag across empty grid space to select notes, Delete removes them; wheel scrolls the grid sideways and the keys vertically; Shift+wheel zooms; Esc leaves.'))) : null),

    notice ? h('div', {
      style: {
        position: 'absolute', bottom: 14, left: '50%', transform: 'translateX(-50%)',
        ...S.notice(),
        background: isDarkSurface(surface) ? '#232b3a' : '#f4f7fc',
        color: colors.text,
        padding: '8px 14px', zIndex: 5,
      },
    }, notice) : null,
    h('input', {
      ref: fileInputRef,
      type: 'file',
      accept: 'application/json,.json',
      style: { display: 'none' },
      onChange: (event) => { const file = event.target.files?.[0]; if (file) void importScoreFile(file) },
    }))
}
