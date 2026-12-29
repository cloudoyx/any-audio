/**
 * Clip bay — the multichannel editing surface.
 *
 * Plan M4: the tab exists, it opens, and it lists the projects of the workspace
 * the user is currently looking at. M5 added the timeline (waveform, playback,
 * clip and track edits, undo, autosave) and M8 the picture preview and export.
 *
 * The workspace is resolved from the Session the View is mounted for: the Host
 * scopes `conversation.view` to one Session and hands `sessionId` to every
 * entry, so the owning workspace is a lookup, not a guess. A widget folder
 * belongs to its workspace, and every Session of that workspace may read and
 * edit it — the Session decides which workspace the page opens on, never which
 * data exists. The host re-checks the path against its own registry, so a
 * mismatched root fails closed (403) rather than reading someone else's folder.
 */
import { h, useState, useEffect, useCallback, useRef, S, C, Btn, Notice, Select, Slider, Switch, useSurface } from '../ui.js'
import { api, API } from '../api.js'
import { t, language, detectLanguage, setLanguage, languageFromLocale, setLanguagePreference } from '../i18n.js'
import { useProject } from './state.js'
import { usePlayback } from './audio.js'
import { useDraftAutosave } from './saving.js'
import { useExport, availableFormats, describeJob } from './exporter.js'
import { GridControls, useMonitorSettings } from './grid-controls.js'
import { clickMonitor } from './metronome.js'
import { Timeline, clockLabel, TRACK_HEIGHT, TRACK_HEIGHT_COMPACT } from './timeline.js'
import { contentEndSec } from './serialize.js'
import { MaterialBin } from './material-bin.js'
import { Preview } from './preview.js'
import { ClipProperties } from './properties.js'
import { FxEditor } from './fx-editor.js'
import { EnvelopeEditor } from './envelope-editor.js'
import { applyEnvelopeEdit } from './envelope-model.js'
import { buildMention, appendToDraft } from './mention.js'
import { CREATION_ENTRIES, ENTRY_ICONS, draftWithEntry, entryText } from './entries.js'
import { tr } from './copy.js'
import { useComposerCollapse, collapsedRootStyle, ComposerCollapseButton, COMPOSER_COLLAPSED_ATTR } from './composer-collapse.js'
import { currentPianoRoll } from './roll-hook.js'
import { SvcEditor } from './svc-editor.js'
import { setClipMaterial } from './roll/material-edit.js'
import { unappliedRollDrafts } from './roll/index.js'
import {
  moveClip, trimClip, splitClip, deleteClip, duplicateClip,
  setClipGain, setClipPan, setClipFades, setClipMuted, assertWithinLimits,
  renameTrack, setTrackMuted, setTrackSolo, deleteTrack,
  setClipFx, setMasterFx, setMasterFader,
  setClipEnvelope, EditError,
} from './edit.js'

export const CLIP_BAY_ID = 'clip-bay'

/**
 * The workspace that owns a Session.
 *
 * `items` is the `WorkspaceSnapshot.items` array and `sessionId` is the Session
 * this View is mounted for. There is deliberately no "first workspace" fallback:
 * the clip bay writes to disk (autosave, export), so picking a folder the user
 * is not looking at would write into someone else's project. An unmatched id
 * means the Session has no workspace yet, which the caller shows as an empty
 * state.
 */
export function workspaceForSession(items, sessionId) {
  if (!Array.isArray(items) || items.length === 0) return null
  if (typeof sessionId !== 'string' || sessionId === '') return null
  return items.find((item) => Array.isArray(item?.sessionIds) && item.sessionIds.includes(sessionId)) ?? null
}

/** mm:ss, the same shape the exporter reports. */
function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/**
 * A small circled question mark next to a button.
 *
 * It carries the same words a `title` would, but visible on hover instead of
 * after the browser's own delay — and unlike a native tooltip it survives a long
 * sentence. It is deliberately small and borderless so it reads as an aside, not
 * as a second button (2026-11-10).
 */
function HelpDot({ title, text }) {
  const [hover, setHover] = useState(false)
  const surface = useSurface()
  return h('span', {
    style: { position: 'relative', display: 'inline-flex' },
    onMouseEnter: () => setHover(true),
    onMouseLeave: () => setHover(false),
  },
    h('span', {
      title,
      style: {
        width: 15, height: 15, borderRadius: '50%', cursor: 'help',
        border: `1px solid ${hover ? C.accent : C.border}`,
        color: hover ? C.accent : C.muted,
        fontSize: 10, lineHeight: 1, display: 'inline-flex',
        alignItems: 'center', justifyContent: 'center', flex: '0 0 auto',
      },
    }, '?'),
    hover ? h('span', {
      style: {
        position: 'absolute', top: 22, right: -8, zIndex: 60, width: 260,
        padding: '8px 10px', borderRadius: 8, fontSize: 11.5, lineHeight: 1.55,
        border: `1px solid ${C.border}`, background: surface, color: 'inherit',
        boxShadow: '0 8px 24px rgba(0,0,0,0.18)',
      },
    }, text) : null,
  )
}

/** The stroke icon in front of a creation entry's label (from the 交互稿 二稿). */
function EntryIcon({ id, size = 16 }) {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.8, strokeLinejoin: 'round', strokeLinecap: 'round',
    style: { flex: '0 0 auto' },
  }, h('path', { d: ENTRY_ICONS[id] ?? '' }))
}

/**
 * The seven creation entries, in one row above the projects (方案 §2).
 *
 * Clicking one writes that entry's prompt into the chat draft. It is the same
 * append path 添加到对话 uses, so nothing already typed is replaced, no attachment
 * is cleared, and nothing is sent — the row only fills words.
 */
function CreationBar({ filledId, onPick }) {
  const lang = language()
  return h('div', {
    style: {
      display: 'flex', gap: 8, overflowX: 'auto', paddingBottom: 4,
      scrollbarWidth: 'thin',
    },
  }, CREATION_ENTRIES.map((entry) => {
    const text = entryText(entry, lang)
    const active = filledId === entry.id
    return h('button', {
      key: entry.id,
      type: 'button',
      title: text.intent,
      onClick: () => onPick(entry),
      style: {
        display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 7,
        flex: '1 0 auto', padding: '9px 13px', borderRadius: 8, cursor: 'pointer',
        whiteSpace: 'nowrap', fontSize: 12.5,
        border: `1px solid ${active ? C.accent : C.border}`,
        background: active ? C.soft : 'transparent',
        color: active ? C.accent : 'inherit',
      },
    }, h(EntryIcon, { id: entry.id }), h('span', null, text.label))
  }))
}

/**
 * The one complete example an empty workspace shows (方案 §2: 「空工作区给出一个
 * 完整示例和可编辑的对话框，避免整屏按钮」).
 *
 * It follows whichever entry was clicked last, so the row and the example say the
 * same thing instead of offering eight different ideas at once.
 */
function ExampleCard({ entry, onPick, onCopy, copied }) {
  const text = entryText(entry, language())
  return h('div', {
    style: {
      border: `1px solid ${C.border}`, borderRadius: 14, padding: '24px 26px',
      marginTop: 16, display: 'flex', flexDirection: 'column', gap: 11, background: C.softer,
      maxWidth: 680,
    },
  },
    h('span', { style: { ...S.desc, fontSize: 11 } }, tr('开始第一件作品', 'Start the first one')),
    h('h3', { style: { margin: 0, fontSize: 19, fontWeight: 650, letterSpacing: -0.2 } },
      tr('想听到什么？直接告诉 Agent', 'What do you want to hear? Tell the agent'),
    ),
    h('p', { style: { margin: 0, fontSize: 13.5, lineHeight: 1.85 } }, text.prompt),
    h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
      h(Btn, { kind: 'primary', onClick: () => onPick(entry) },
        tr('填入对话输入框', 'Put this in the chat box')),
      h(Btn, { onClick: () => onCopy(text.prompt) },
        copied ? tr('已复制', 'Copied') : tr('复制提示词', 'Copy the prompt')),
    ),
    h('p', { style: { ...S.desc, margin: 0, fontSize: 11 } },
      tr('可先改写内容、附上文件，再决定是否发送。',
        'Rewrite it or attach files first — sending is still your call.')),
  )
}

function ProjectList({ root, onOpen, filledId, onPickEntry, fillNotice }) {
  const [projects, setProjects] = useState(null)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')

  const reload = useCallback(async () => {
    try {
      const data = await api(`/clipbay/projects?root=${encodeURIComponent(root)}`)
      setProjects(data.projects || [])
      setError('')
    } catch (caught) {
      setError(caught.message)
    }
  }, [root])

  useEffect(() => { void reload() }, [reload])

  const copy = useCallback(async (text) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(text)
    } catch {
      setCopied('')
    }
  }, [])

  if (error) {
    return h('div', { style: S.workbench },
      h('div', { style: S.header }, h('h2', { style: S.title }, t('剪辑台'))),
      h(CreationBar, { filledId, onPick: onPickEntry }),
      h(Notice, { tone: 'error' }, error),
      h('div', null, h(Btn, { onClick: () => void reload() }, t('重试'))),
    )
  }
  if (!projects) return h('div', { style: S.workbench }, h('p', { style: S.desc }, t('正在读取工程…')))
  if (projects.length === 0) {
    // The empty state teaches the product rather than apologising for being
    // empty: the seven entries say what can be started, and one complete example
    // carries the wording a person can edit instead of guessing (方案 §2).
    const example = CREATION_ENTRIES.find((entry) => entry.id === filledId) ?? CREATION_ENTRIES[0]
    return h('div', { style: S.workbench },
      h('div', { style: S.header },
        h('h2', { style: S.title }, t('剪辑台')),
      ),
      h(CreationBar, { filledId, onPick: onPickEntry }),
      h('p', { style: { ...S.desc, margin: 0, fontSize: 11 } },
        tr('按钮只把提示词填进对话框，不会自己发送；框里已有的内容会保留。',
          'A button only writes the prompt into the chat box — it never sends, and whatever is already there stays.')),
      fillNotice ? h(Notice, fillNotice.tone === 'error' ? { tone: 'error' } : null, fillNotice.text) : null,
      h(ExampleCard, {
        entry: example,
        copied: copied !== '' && copied === entryText(example, language()).prompt,
        onPick: onPickEntry,
        onCopy: (text) => void copy(text),
      }),
      h('p', { style: { ...S.desc, marginTop: 10 } },
        tr('这个工作区还没有工程。把提示词填进对话发出去，Agent 会自己建工程并渲染音频。',
          'This workspace has no projects yet. Send the prompt into the conversation and the agent will create one and render the audio.')),
      h('p', { style: { ...S.desc, marginTop: 4 } },
        t('也可以直接说「新建一个剪辑台工程」，先有一个空工程再让它往里加东西。')),
    )
  }
  return h('div', { style: S.workbench },
    h('div', { style: S.header },
      h('h2', { style: S.title }, t('剪辑台')),
      h('span', { style: S.chip }, `${projects.length} ${t('个工程')}`),
      h('span', { style: { flex: 1 } }),
      h(Btn, { onClick: () => void reload() }, t('刷新')),
    ),
    // The same seven entries sit above an existing project list (方案 §2: 「已有
    // 工程时紧邻标题」) — starting something new does not mean going back to an
    // empty workspace first.
    h(CreationBar, { filledId, onPick: onPickEntry }),
    fillNotice ? h(Notice, fillNotice.tone === 'error' ? { tone: 'error' } : null, fillNotice.text) : null,
    // One card per project, wide enough that a picture is worth looking at.
    // The card carries what a person decides on: what it looks like, how long it
    // is, how many tracks and materials, when it last changed, and whether a
    // draft is waiting. The id is kept but pushed to the quiet corner — it is a
    // thing to copy, not a thing to read.
    h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, marginTop: 6 } },
      h('h3', { style: { margin: 0, fontSize: 14, fontWeight: 600 } }, tr('最近工程', 'Recent projects')),
    ),
    h('div', {
      style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(300px, 1fr))', gap: 14 },
    }, projects.map((project) => h(ProjectCard, { key: project.id, root, project, onOpen }))),
  )
}

/**
 * A 24×24 stroke glyph, the shape the 交互稿 uses for its icon buttons.
 *
 * Drawn here rather than pulled from an icon package: the whole set the toolbar
 * needs is six paths, and a dependency would have to survive `npm pack` too.
 */
const GLYPH = {
  play: 'M6 4l13 8-13 8z',
  pause: 'M8 5v14M16 5v14',
  stop: 'M6 6h12v12H6z',
  undo: 'M8 4L3 9l5 5M3 9h11a6 6 0 0 1 0 12h-2',
  redo: 'M16 4l5 5-5 5m5-5H10a6 6 0 0 0 0 12h2',
  send: 'M3 4h18v13H9l-6 4zM7 9h10M7 13h6',
  bin: 'M2 5h7l2 2h11v13H2z',
  panel: 'M3 4h18v16H3zM14 4v16',
  expand: 'M4 9V4h5M20 15v5h-5M20 9V4h-5M4 15v5h5',
}

/** 60 → C4, the name a person reads for a note (no i18n key: it is a pitch). */
function noteName(midi) {
  const value = Math.round(Number(midi))
  if (!Number.isFinite(value)) return '—'
  const names = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B']
  return `${names[((value % 12) + 12) % 12]}${Math.floor(value / 12) - 1}`
}

/**
 * One line, icon and label centred against each other.
 *
 * A plain `<button>` lays its children out on the text baseline, so a 14px glyph
 * next to a 12px label sits a couple of pixels high — visible on every icon+text
 * control in the tool row. Every such button shares this, so the fix is one
 * decision instead of eight.
 */
const TOOL_BTN = { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 5, lineHeight: 1.2 }

// 时间轴缩放：像素/秒。下限要低到能装下整本有声书——4 分钟的曲子只需约
// 4.4 px/s 才能一屏放下，原来的 10 px/s 把「适应」和「缩小」都卡死了。
const MIN_SCALE = 0.01
const MAX_SCALE = 600

/**
 * 「适应」的缩放：可见宽 ÷ 工程总长，刚好放满一屏。
 *
 * 长工程要的缩放可以远低于 10 px/s（4 分钟约 4.4，20 分钟约 0.9），所以下限
 * 必须很低；返回 null 表示还没量到可用宽度，调用方保持原样。
 */
export function fitScale(visibleSpan, scale, contentEnd) {
  const widthPx = visibleSpan * scale
  if (!(widthPx > 0) || !(contentEnd > 0)) return null
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, widthPx / contentEnd))
}

/** 时间轴的缩放区：显示 缩小 放大 适应（与卷帘窗同一套字）。 */
export function ZoomControls({ setScale, fitAll }) {
  const step = { padding: '0 7px', fontSize: 12, lineHeight: 1.6 }
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' } },
    h('span', { style: { fontSize: 11, color: C.muted, whiteSpace: 'nowrap' } }, tr('显示', 'Show')),
    h(Btn, {
      onClick: () => setScale((value) => Math.max(MIN_SCALE, value / 1.5)),
      title: tr('缩小：一屏看更多时间', 'Zoom out: show more time'),
      style: step,
    }, tr('缩小', 'Out')),
    h(Btn, {
      onClick: () => setScale((value) => Math.min(MAX_SCALE, value * 1.5)),
      title: tr('放大：看清单个片段', 'Zoom in: see each clip'),
      style: step,
    }, tr('放大', 'In')),
    h(Btn, {
      onClick: fitAll,
      title: tr('适应：把整个工程放进一屏', 'Fit: the whole project on one screen'),
      style: step,
    }, tr('适应', 'Fit')),
  )
}

function Glyph({ d, size = 16, title }) {
  return h('svg', {
    width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    strokeWidth: 1.8, strokeLinejoin: 'round', strokeLinecap: 'round',
    style: { display: 'block', flex: '0 0 auto' },
  }, title ? h('title', null, title) : null, h('path', { d }))
}

function ProjectCard({ root, project, onOpen }) {
  const [hover, setHover] = useState(false)
  const thumbSrc = project.hasVideo
    ? `${API}/clipbay/video?root=${encodeURIComponent(root)}&project=${encodeURIComponent(project.id)}#t=0.1`
    : ''
  return h('button', {
    type: 'button',
    onClick: () => onOpen(project),
    onMouseEnter: () => setHover(true),
    onMouseLeave: () => setHover(false),
    style: {
      display: 'flex', flexDirection: 'column', padding: 0, overflow: 'hidden', cursor: 'pointer',
      border: `1px solid ${hover ? C.accent : C.border}`, borderRadius: 12,
      background: 'transparent', color: 'inherit', textAlign: 'left',
      transition: 'transform .15s ease, box-shadow .15s ease, border-color .15s ease',
      transform: hover ? 'translateY(-2px)' : 'none',
      boxShadow: hover ? '0 8px 22px rgba(0,0,0,0.12)' : 'none',
    },
  },
    h('div', {
      style: {
        position: 'relative', aspectRatio: '16 / 9', background: '#0b0c0e', overflow: 'hidden',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
      },
    },
      // A video project shows its own first frame: the browser paints it from
      // the media route, so no thumbnail has to be generated or stored.
      thumbSrc
        ? h('video', {
          src: thumbSrc,
          muted: true,
          preload: 'metadata',
          tabIndex: -1,
          style: { position: 'absolute', inset: 0, objectFit: 'cover' },
        })
        : h('div', {
          style: {
            position: 'absolute', inset: 0,
            background: 'repeating-linear-gradient(90deg, transparent 0 3px, rgba(255,255,255,0.16) 3px 4px)',
            maskImage: 'linear-gradient(180deg, transparent, #000 35%, #000 65%, transparent)',
          },
        }),
      h('div', {
        style: {
          position: 'absolute', inset: 0,
          background: 'linear-gradient(180deg, rgba(0,0,0,0.05) 0%, rgba(0,0,0,0.45) 100%)',
        },
      }),
      h('span', {
        style: {
          position: 'relative', color: '#fff', fontSize: 18, fontWeight: 650, letterSpacing: 0.4,
          textShadow: '0 2px 10px rgba(0,0,0,0.55)', padding: '0 18px', textAlign: 'center',
        },
      }, project.name),
    ),
    h('div', { style: { padding: '10px 12px 12px', display: 'flex', flexDirection: 'column', gap: 7 } },
      h('div', { style: { display: 'flex', gap: 6, flexWrap: 'wrap' } },
        project.hasVideo ? h('span', { style: S.chip }, t('含视频')) : null,
        h('span', { style: S.chip }, `${project.trackCount} ${t('轨')}`),
        project.materialCount ? h('span', { style: S.chip }, `${project.materialCount} ${t('个素材')}`) : null,
        h('span', { style: S.chip }, formatDuration(project.durationSec)),
        project.hasDraft ? h('span', { style: { ...S.chip, borderColor: C.warn, color: C.warn } }, t('未保存')) : null,
      ),
      h('div', { style: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 } },
        h('span', { style: { fontSize: 11, color: C.muted } }, relativeTime(project.mtimeMs)),
        h('span', { style: S.mono }, project.id),
      ),
    ),
  )
}

/** "3 分钟前" for a file mtime, so the card says what changed recently. */
export function relativeTime(mtimeMs) {
  if (!Number.isFinite(mtimeMs)) return ''
  const seconds = Math.max(0, (Date.now() - mtimeMs) / 1000)
  if (seconds < 90) return t('刚刚修改')
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return t('{0} 分钟前修改', minutes)
  const hours = Math.round(minutes / 60)
  if (hours < 24) return t('{0} 小时前修改', hours)
  const days = Math.round(hours / 24)
  return t('{0} 天前修改', days)
}

/**
 * The clip half of the edit dispatch. Kept separate from `applyEdit` so the track
 * operations above stay readable; both end up in the same history and the same
 * save path.
 */
function applyClipEdit(project, track, item, request, playhead, trackId, itemId) {
  switch (request.kind) {
    case 'move':
      return moveClip(project, { trackId, itemId, startSec: item.startSec + request.deltaSec })
    case 'trim':
      return trimClip(project, { trackId, itemId, edge: request.edge, deltaSec: request.deltaSec })
    case 'split':
      return splitClip(project, { trackId, itemId, atSec: playhead })
    case 'delete':
      return deleteClip(project, { trackId, itemId })
    case 'duplicate':
      return duplicateClip(project, { trackId, itemId })
    case 'gain':
      return setClipGain(project, { trackId, itemId, gainDb: request.gainDb })
    case 'pan':
      return setClipPan(project, { trackId, itemId, pan: request.pan })
    case 'fades':
      return setClipFades(project, {
        trackId, itemId,
        fadeInSec: request.fadeInSec,
        fadeOutSec: request.fadeOutSec,
      })
    case 'mute':
      return setClipMuted(project, { trackId, itemId, muted: request.muted })
    case 'fx':
      return setClipFx(project, { trackId, itemId, chain: request.chain })
    case 'envelope': {
      const wanted = request.envelopes && typeof request.envelopes === 'object' ? request.envelopes : {}
      let next = project
      for (const channel of ['gainDb', 'pan']) {
        const points = Array.isArray(wanted[channel]) && wanted[channel].length ? wanted[channel] : null
        next = setClipEnvelope(next, { trackId, itemId, kind: channel, points }).project
      }
      const updated = next.tracks.find((entry) => entry.id === trackId)?.items.find((entry) => entry.id === itemId)
      if (JSON.stringify(item.envelopes ?? null) === JSON.stringify(updated?.envelopes ?? null)) {
        return { project: next, note: '' }
      }
      const label = item.label || item.id
      return {
        project: next,
        note: tr(`调整片段「${label}」包络曲线`, `Adjust envelope curves of "${label}"`),
      }
    }
    // 卷帘窗 applies an edited score by pointing the clip at the new material
    // (方案 §4: 「应用后只替换对应片段」). It is one clip's material and nothing
    // else, so it goes through the same history and the same autosave as every
    // other edit — undo puts the old take back.
    case 'clip-material':
      return setClipMaterial(project, {
        trackId,
        itemId,
        materialId: request.materialId,
        label: request.label,
      })
    default:
      return null
  }
}

/**
 * Stand-in for the conversation's `useInput` hook when the slot does not supply
 * one. It exists so the hook can be called unconditionally at the top of
 * ProjectShell: `useInput` is a hook, and calling it from a click handler is an
 * invalid hook call (React error #321) even though it looks like a getter.
 */
function useNoInput() {
  return null
}

/**
 * How much of the message composer actually covers the clip bay.
 *
 * The host draws the composer over the view, so something has to stay clear at the
 * bottom — but only the part that really overlaps. Reserving the composer's whole
 * height unconditionally was wrong twice over: the host already lays the view over
 * the column when this panel carries `data-conversation-composer-overlay` (that is
 * what the attribute is for), so the band got subtracted a second time and a whole
 * 52px track vanished — measured at a 675px view: 8 rows instead of 9.
 *
 * The inset is therefore the overlap of the two boxes, read after paint:
 *   max(0, panel.bottom − seat.top)
 * No overlap → 0, and the panel uses every pixel the container gives it. Overlap →
 * exactly the height the person cannot see through, which still keeps the last
 * track off the input. Re-measured when the composer changes size (the draft
 * wraps), when the panel changes size, and when the window does.
 */
function useComposerInset(panel, enabled = true) {
  const [inset, setInset] = useState(0)
  useEffect(() => {
    if (!enabled) {
      setInset(0)
      return undefined
    }
    if (typeof document === 'undefined') return undefined
    const seat = document.querySelector('[data-composer-seat]')
    if (!seat || !panel) return undefined
    const read = () => {
      const panelBox = panel.getBoundingClientRect()
      const seatBox = seat.getBoundingClientRect()
      const overlap = Math.round(panelBox.bottom - seatBox.top)
      setInset(overlap > 0 ? overlap : 0)
    }
    read()
    window.addEventListener('resize', read)
    // The composer can also move without changing size — the host re-lays the
    // column, or something above it scrolls. A resize observer would not fire for
    // that (measured: the box overlapped by 84px and the inset stayed 0), so the
    // position is re-read on scroll and once more after layout settles.
    window.addEventListener('scroll', read, true)
    const settle = typeof requestAnimationFrame === 'function'
      ? requestAnimationFrame(read)
      : null
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(read) : null
    observer?.observe(seat)
    observer?.observe(panel)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', read)
      window.removeEventListener('scroll', read, true)
      if (settle !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(settle)
    }
    // `panel` is a node from a callback ref, not a stable ref object: the panel
    // renders a loading placeholder first, so on the first commit there is no node
    // yet. With a `useRef` the effect ran once, found `null`, bailed — and never
    // attached when the real panel appeared, so the inset stayed 0 forever.
  }, [panel, enabled])
  return inset
}

export function ProjectShell({ root, projectId, onBack, inputActions, useInput, settingsEntry = 'none', composerCollapse = null }) {
  const { status, error, project, materials, dirty, hasDraft, reload, refreshMaterials, update, undo, redo, save, discard, canUndo, canRedo } = useProject(root, projectId)
  const musicSettings = useMonitorSettings()
  const [clicks] = useState(clickMonitor)
  const transport = usePlayback(root, projectId, clicks)
  const grid = project?.musicGrid
  const { enabled, volume } = musicSettings.monitor
  useEffect(() => clicks.configure(grid, enabled, volume), [grid, enabled, volume, clicks])
  const setGrid = useCallback(value => {
    update(draft => {
      if (value) draft.musicGrid = value
      else delete draft.musicGrid
    }, tr('调整节拍网格', 'Adjust beat grid'))
  }, [update])
  const setTransportProject = transport.setProject
  const [selection, setSelection] = useState(null)
  const [range, setRange] = useState(null)
  const [editError, setEditError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  // Leaving with unsaved work is the one moment the person can lose it, so the
  // back button asks instead of guessing (improvement plan 05).
  const [leavePrompt, setLeavePrompt] = useState(false)
  // The guide is a drawer inside the clip bay, not a shell panel: it explains the
  // surface the person is looking at, so leaving that surface to read it would
  // defeat the point (2026-11-10).
  const [helpOpen, setHelpOpen] = useState(false)
  const [mentionNotice, setMentionNotice] = useState('')
  // The right column shows one thing at a time: the selected clip, the material
  // bin, or the bus chain. The bin is no longer a permanent row of its own — the
  // tool row opens it and it closes again (交互稿 二稿 §3).
  const [dockView, setDockView] = useState('clip')
  const [dockOpen, setDockOpen] = useState(true)
  // The picture folds shut, and can be blown up over the panel without stopping
  // playback (方案 §3: 「窗内放大预览可关闭，播放不停止」). With no video the dock
  // does not reserve the space at all.
  const [videoCollapsed, setVideoCollapsed] = useState(false)
  const [previewBig, setPreviewBig] = useState(false)
  // 卷帘窗: the panel owns "which track's score is open" and renders whatever the
  // registered editor wants to draw. Null means nothing is open, and a build with
  // no editor registered can never reach this state (no button is drawn either).
  const [rollState, setRollState] = useState(null)
  // Follow Agent edits only while the editor is idle and holds no local changes.
  useEffect(() => {
    if (!project || dirty || rollState || historyOpen || transport.playing || status !== 'ready') return
    let disposed = false
    const check = async () => {
      if (document.hidden || disposed) return
      try {
        const data = await api('/clipbay/project?revision=1&root=' + encodeURIComponent(root) + '&id=' + encodeURIComponent(projectId))
        if (!disposed && data.revision !== undefined && data.revision !== (project.arrangementRevision ?? null)) {
          disposed = true
          await reload()
        }
      } catch { /* Keep the open project on a transient disconnect. */ }
    }
    const timer = setInterval(check,4000)
    window.addEventListener('focus',check)
    return () => { disposed = true; clearInterval(timer); window.removeEventListener('focus',check) }
  },[root,projectId,project,dirty,rollState,historyOpen,transport.playing,status,reload])
  // Envelope curve editor: { trackId, itemId, kind } or null. Non-modal so the
  // person keeps transport, Save and global undo while shaping a curve.
  const [envelopeTarget, setEnvelopeTarget] = useState(null)
  const [envelopeClipboard, setEnvelopeClipboard] = useState(null)
  // 添加到对话 gets richer while 卷帘窗 is open: the editor can publish its
  // selection (track, clip, project-time range, the chosen note and the lyric) and
  // the mention carries it (方案 §4 第 6 条). Null means "the clip's own mention",
  // which is what a closed roll leaves behind.
  const [rollMention, setRollMention] = useState(null)
  // Export moved into a menu on the title row (方案 §3). Format and normalisation
  // are not lost — they are inside it, next to the three things it can write.
  const [exportOpen, setExportOpen] = useState(false)
  // 导出前先看一眼有没有没应用的改谱草稿 (方案 §4 第 5 条: 「成品导出前提示尚未
  // 应用的修改」). A draft that is not applied is not in the mix, so exporting
  // without saying so would ship something different from what the person edited.
  const [rollDraftWarning, setRollDraftWarning] = useState(0)
  // Zoom followed the transport out of the timeline, because the tool row owns
  // both now.
  const [scale, setScale] = useState(60)
  // 「适应」之后让时间轴回到最左边：先看到开头，末尾在右边界上。
  const [fitToken, setFitToken] = useState(0)
  // How much time the timeline currently shows, measured by the timeline itself.
  // The readout says this instead of a pixels-per-second figure nobody reads.
  const [visibleSpan, setVisibleSpan] = useState(0)
  // 标准 / 紧凑 (交互稿 二稿 §3). Standard is the default: it is the tier the
  // reference window fits nine of, and compact is there for tall projects.
  const [density, setDensity] = useState('standard')
  // The panel measures its own box against the composer, so it needs a handle on
  // itself; that handle is what turns "reserve the composer's height" into
  // "reserve the part of it that actually overlaps". A callback ref, because the
  // loading placeholder renders before the panel does.
  const [panelNode, setPanelNode] = useState(null)
  const ownComposerCollapse = useComposerCollapse(composerCollapse ? false : true)
  const composer = composerCollapse ?? ownComposerCollapse
  const composerInset = useComposerInset(panelNode, !composer.collapsed)
  // A floating surface has no shell ancestor to inherit from, so it names the
  // shell background explicitly (2026-11-10).
  const surface = useSurface()
  // Export settings live in the panel, not in project.json: they describe this
  // one export, and spec §6.8 keeps one-off UI state out of the project.
  const [exportFormat, setExportFormat] = useState('')
  const [exportNormalize, setExportNormalize] = useState(false)
  const [midiBusy, setMidiBusy] = useState(false)
  const [rppBusy, setRppBusy] = useState(false)
  const [rppNotice, setRppNotice] = useState(null)
  const [midiNotice, setMidiNotice] = useState(null)
  // Read the draft here, at the top level, so 添加到对话 only has to append to a
  // value it already has. Both the hook and its state are stable, so the read
  // does not make the click handler stale.
  const useInputState = typeof useInput === 'function' ? useInput : useNoInput
  const draft = useInputState((state) => state)?.draft ?? ''

  // Debounced draft write plus a flush on unmount: switching to 对话 destroys
  // this component, and the last few hundred milliseconds must still reach the
  // draft. Gated on `dirty` rather than on "a project is loaded": mounting the
  // panel must not write a draft the person has not changed.
  const { flush, cancel } = useDraftAutosave(root, project, {
    enabled: Boolean(project) && dirty,
    onError: (message) => setSaveError(message),
  })

  // Closing the window is the other way to lose unsaved work; the browser's own
  // prompt is the only one that can stop a close, so it is used here.
  useEffect(() => {
    if (!dirty) return undefined
    const onBeforeUnload = (event) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [dirty])

  // An export renders from project.json on disk, so anything still inside the
  // debounce window has to be written before the job starts.
  const exporter = useExport(root, projectId, { name: project?.name, beforeStart: async () => { flush() } })

  // MIDI export reads only the score snapshots on disk, so it needs no render job
  // and no draft flush: the scores were written when the music was rendered.
  const exportMidi = useCallback(async () => {
    setMidiBusy(true)
    setMidiNotice(null)
    try {
      const data = await api(
        `/clipbay/midi?root=${encodeURIComponent(root)}&project=${encodeURIComponent(projectId)}`,
        { method: 'POST' },
      )
      if (!data.files?.length) {
        setMidiNotice({
          tone: 'error',
          text: t('没有可导出的谱面：工程里还没有渲染过带谱面的音乐。')
            + (data.skipped?.length ? t('（{0} 个谱面读取失败）', data.skipped.length) : ''),
        })
      } else {
        setMidiNotice({
          text: t('已导出 {0} 个 MIDI 文件 → {1}', data.files.length, data.dir)
            + (data.skipped?.length ? t('，{0} 个谱面跳过', data.skipped.length) : ''),
        })
      }
    } catch (caught) {
      setMidiNotice({ tone: 'error', text: `${t('导出 MIDI 失败')}：${caught.message}` })
    } finally {
      setMidiBusy(false)
    }
  }, [root, projectId])

  const exportRpp = useCallback(async () => {
    setRppBusy(true)
    setRppNotice(null)
    try {
      // 草稿先落盘：导出的应该是屏幕上这一版，不是上次保存的那一版。
      if (dirty) await save()
      const data = await api(
        `/clipbay/rpp?root=${encodeURIComponent(root)}&project=${encodeURIComponent(projectId)}`,
        { method: 'POST' },
      )
      setRppNotice({ text: `${t('已导出 1 个 RPP 文件 → {0}', data.dir)}${t('，可以用 REAPER 打开。')}` })
    } catch (caught) {
      setRppNotice({ tone: 'error', text: `${t('导出工程失败')}：${caught.message}` })
    } finally {
      setRppBusy(false)
    }
  }, [root, projectId, dirty, save])

  // The transport schedules from the project it is handed, so it must see the
  // current arrangement rather than whatever was loaded when it mounted.
  useEffect(() => {
    if (project) setTransportProject(project)
  }, [project, setTransportProject])

  const selectClip = useCallback((trackId, itemId) => {
    setSelection(itemId ? { trackId, itemId } : null)
  }, [])

  /**
   * Drop both the clip selection and any dragged range.
   *
   * Escape and a click on empty track space both land here. Without it the only
   * ways out of a selection were deleting the clip or reloading the page.
   */
  const clearSelection = useCallback(() => {
    setSelection(null)
    setRange(null)
  }, [])

  /**
   * Surfaces with no writable chat draft (the standalone bridge page) still have
   * to leave something the person can act on, so the mention goes to the
   * clipboard with a sentence saying so — the same choice the creation entries
   * already make. Reporting "the click failed" would leave them with nothing.
   */
  const handOver = useCallback(async (text, caught) => {
    const reason = caught instanceof Error ? `（${caught.message}）` : ''
    try {
      await navigator.clipboard.writeText(text)
      setMentionNotice(tr(
        `这个界面没有可写入的输入框${reason}，引用已复制到剪贴板，粘贴到对话里就行。`,
        `This surface has no chat box${caught instanceof Error ? ` (${caught.message})` : ''}, so the reference was copied — paste it into the conversation.`,
      ))
    } catch {
      setMentionNotice(tr(
        `没能写入输入框，也没能复制。可手动复制：${text}`,
        `Could not write the chat box, and could not copy. Copy this by hand:\n${text}`,
      ))
    }
  }, [])

  /**
   * Put the current selection into the chat draft as an `anyaudio://` mention
   * (spec §9.3 path B).
   *
   * The draft is read first and the mention appended, because `setDraft` replaces
   * the whole document — writing only the mention would delete whatever the person
   * had already typed. The host expands the mention into structured context when
   * the message is sent, so nothing else has to happen here.
   */
  const addToConversation = useCallback(() => {
    // 卷帘窗 publishes what is selected inside the score (方案 §4 第 6 条). When it
    // has, that is the more specific answer: it names the note and the lyric, not
    // just the clip. It is only trusted while it matches the project on screen.
    if (rollMention && project && rollMention.itemId) {
      const track = project.tracks.find((entry) => entry.id === rollMention.trackId)
      if (track) {
        const base = buildMention(project, {
          trackId: rollMention.trackId,
          fromSec: rollMention.fromSec,
          toSec: rollMention.toSec,
        })
        if (base) {
          const note = rollMention.selected
          const detail = note
            ? `\n「${note.lyric || '—'}」 ${noteName(note.midi)} · ${Math.round((Number(note.dur) || 0) * 1000)} ms`
            : ''
          const text = `${base.text}${detail}`
          if (!inputActions?.setDraft) {
            void handOver(text)
            return
          }
          try {
            inputActions.setDraft(appendToDraft(draft, text))
            inputActions.persistDraft?.()
            setMentionNotice(t('已加入对话输入框，切到「对话」继续补充要求。'))
          } catch (caught) {
            void handOver(text, caught)
          }
          return
        }
      }
    }
    // A dragged range names its own track and wins over a clip selection: it is
    // the more recent, more specific gesture, and it is the only one that carries
    // a time range.
    const target = range && range.toSec > range.fromSec
      ? { trackId: range.trackId, fromSec: range.fromSec, toSec: range.toSec }
      : selection
        ? { trackId: selection.trackId, itemId: selection.itemId }
        : null
    if (!project || !target) {
      setMentionNotice(t('选中一个片段或一条轨道，再点这里把它放进对话。'))
      return
    }
    const mention = buildMention(project, target)
    if (!mention) {
      setMentionNotice(t('选中一个片段或一条轨道，再点这里把它放进对话。'))
      return
    }
    if (!inputActions?.setDraft) {
      void handOver(mention.text)
      return
    }
    try {
      inputActions.setDraft(appendToDraft(draft, mention.text))
      inputActions.persistDraft?.()
      setMentionNotice(t('已加入对话输入框，切到「对话」继续补充要求。'))
    } catch (caught) {
      void handOver(mention.text, caught)
    }
  }, [project, selection, range, inputActions, draft, rollMention, handOver])

  /**
   * One entry point for every edit. The mutators are pure and return a note for
   * `history`; an empty note means "nothing changed" and is not recorded, which
   * is what keeps a drag that lands back where it started out of the log.
   */
  const applyEdit = useCallback((request) => {
    if (!project) return
    const trackId = request.trackId ?? selection?.trackId
    const itemId = request.itemId ?? selection?.itemId
    const track = project.tracks.find((entry) => entry.id === trackId)
    const item = track?.items.find((entry) => entry.id === itemId)

    const playhead = transport.positionSec
    let result
    try {
      switch (request.kind) {
        case 'track-name':
          if (!track) throw new EditError(`no such track: ${trackId}`)
          result = renameTrack(project, { trackId, name: request.name })
          break
        case 'track-mute':
          if (!track) throw new EditError(`no such track: ${trackId}`)
          result = setTrackMuted(project, { trackId, muted: request.muted })
          break
        case 'track-solo':
          if (!track) throw new EditError(`no such track: ${trackId}`)
          result = setTrackSolo(project, { trackId, solo: request.solo })
          break
        case 'track-delete':
          if (!track) throw new EditError(`no such track: ${trackId}`)
          result = deleteTrack(project, { trackId })
          break
        case 'master-fx':
          result = setMasterFx(project, { chain: request.chain })
          break
        case 'master-fader':
          result = setMasterFader(project, { masterFaderDb: request.masterFaderDb })
          break
        default:
          if (!track || !item) return
          result = applyClipEdit(project, track, item, request, playhead, trackId, itemId)
          if (!result) return
      }
      assertWithinLimits(result.project)
    } catch (caught) {
      setEditError(caught.message)
      return
    }
    setEditError('')
    if (!result.note) return
    update(() => result.project, result.note)
    if (request.kind === 'delete' || request.kind === 'track-delete') setSelection(null)
  }, [project, selection, transport.positionSec, update])

  useEffect(() => {
    if (!envelopeTarget || !project) return
    const track = project.tracks.find((entry) => entry.id === envelopeTarget.trackId)
    if (!track?.items?.some((entry) => entry.id === envelopeTarget.itemId)) setEnvelopeTarget(null)
  }, [project, envelopeTarget])

  const openEnvelopeEditor = useCallback((trackId, itemId, kind = 'gainDb') => {
    if (!trackId || !itemId) return
    setSelection({ trackId, itemId })
    setEnvelopeTarget({ trackId, itemId, kind: kind === 'pan' ? 'pan' : 'gainDb' })
  }, [])

  const changeEnvelopeKind = useCallback((kind) => {
    setEnvelopeTarget((previous) => (previous ? { ...previous, kind: kind === 'pan' ? 'pan' : 'gainDb' } : previous))
  }, [])

  const closeEnvelopeEditor = useCallback(() => {
    if (project) setTransportProject(project)
    setEnvelopeTarget(null)
  }, [project, setTransportProject])

  const applyEnvelopeRequest = useCallback((envelopes) => {
    if (!envelopeTarget) return
    applyEdit({
      kind: 'envelope',
      trackId: envelopeTarget.trackId,
      itemId: envelopeTarget.itemId,
      envelopes,
    })
    // usePlayback's setProject -> applyMix detects curveKey changes and reschedules
    // envGain / panLeft / panRight curves on the running graph without restarting.
  }, [applyEdit, envelopeTarget])

  // During a pointer drag the project itself is not pushed per frame; the
  // playback graph receives a temporary arrangement so audition hears the drag.
  const previewEnvelopeRequest = useCallback((envelopes) => {
    if (!project || !envelopeTarget) return
    if (!envelopes) {
      setTransportProject(project)
      return
    }
    const preview = applyEnvelopeEdit(project, {
      trackId: envelopeTarget.trackId,
      itemId: envelopeTarget.itemId,
      envelopes,
    })
    if (preview.changed) setTransportProject(preview.project)
  }, [project, envelopeTarget, setTransportProject])

  /**
   * 改谱: hand the track to the registered 卷帘窗 and render what it returns.
   *
   * The editor is a separate session's work, so this surface knows nothing about
   * its internals: it passes the context it has (project, track, sing clips,
   * transport, the same edit entry point) and mounts `Render` if the editor
   * declares one. An editor that draws itself through a portal can omit `Render`.
   */
  const openScore = useCallback((context) => {
    const roll = currentPianoRoll()
    if (!roll) return
    // 卷帘窗有自己的走带，两个引擎同时播同一段演唱就是两个声音。先把剪辑台
    // 停住；关闭卷帘窗不会自动接着播，是否继续由人决定。
    context?.transport?.pause?.()
    transport?.pause?.()
    setRollState({ roll, context })
    roll.open?.(context)
  }, [transport])

  /**
   * 导出成品, unless the score editor has an edit nobody applied yet.
   *
   * The first click asks; a second click on 仍要导出 exports anyway. It never
   * applies the draft itself — 方案 §4 says do not decide that for the person.
   */
  const startExport = useCallback(async (format, options) => {
    if (!rollDraftWarning) {
      const drafts = await unappliedRollDrafts(root, projectId)
      if (drafts.length > 0) {
        setRollDraftWarning(drafts.length)
        setExportOpen(false)
        return
      }
    }
    setRollDraftWarning(0)
    void exporter.start(format, options)
  }, [root, projectId, rollDraftWarning, exporter])

  // Starting playback needs a resumed AudioContext, which the browser only allows
  // after a gesture; the play button is that gesture.
  if (status === 'loading') {
    return h('div', { style: S.workbench }, h('p', { style: S.desc }, t('正在读取工程…')))
  }
  if (status === 'error') {
    return h('div', { style: S.workbench },
      h(Notice, { tone: 'error' }, error),
      h('div', null, h(Btn, { onClick: () => void reload() }, t('重试'))),
    )
  }

  const selectedTrack = selection ? project.tracks.find((entry) => entry.id === selection.trackId) : null
  const selectedItem = selectedTrack?.items.find((entry) => entry.id === selection.itemId) ?? null
  // The selected clip's material record carries the measured level (I-37), which
  // is the number the property panel shows first (I-38).
  const selectedMaterial = selectedItem
    ? materials.find((entry) => entry.id === selectedItem.material) ?? null
    : null
  const envelopeTrack = envelopeTarget
    ? project.tracks.find((entry) => entry.id === envelopeTarget.trackId) ?? null
    : null
  const envelopeItem = envelopeTrack
    ? envelopeTrack.items.find((entry) => entry.id === envelopeTarget.itemId) ?? null
    : null
  const envelopeMaterial = envelopeItem
    ? materials.find((entry) => entry.id === envelopeItem.material) ?? null
    : null
  const formats = availableFormats(project)
  const chosenFormat = formats.includes(exportFormat) ? exportFormat : formats[0]
  // The bus fader reads the stored field every render, so it never drifts from
  // what an export would apply.
  const faderDb = Number(project.masterFaderDb) || 0

  // Which chain the right-hand column is showing (I-07). The column is 220px and
  // lives beside the picture, so one list at a time. Since I-41 a track has no
  // chain of its own — effects live on clips or on the bus — so the only chain
  // that can open here is the bus.
  const fxEditor = dockView === 'master'
    ? { level: 'master', chain: project.masterFx ?? [], title: t('总线效果'), apply: (chain) => applyEdit({ kind: 'master-fx', chain }) }
    : null

  // The tool row and the dock need these two, and both are plain reads of the
  // arrangement, so they are computed once here rather than passed around.
  const contentEnd = Math.max(1, contentEndSec(project))
  const transportError = transport?.error ?? ''

  // 适应：把整个工程放进一屏。可见像素宽由时间轴量出来（visibleSpan × 当前
  // 缩放），除以工程总长就是刚好放下全曲的缩放；量不到时保持原样。
  // 普通函数，不是 hook：它定义在 loading/error 的提前返回之后，如果用
  // useCallback，工程从"读取中"变成"就绪"时 hook 数量会变，整块面板直接抛
  // React #310（列表→打开工程必崩）。
  const fitAll = () => {
    const next = fitScale(visibleSpan, scale, contentEnd)
    if (next === null) return
    // 长工程（比如 4 分钟的曲子）需要 4~5 px/s 才放得下，不能卡在 10 px/s
    // 的下限上；适应以"刚好放满"为准，回到水平起点，末尾一定看得见。
    setScale(next)
    setFitToken((value) => value + 1)
  }

  // The panel fills the view area and handles its own scrolling, so the header,
  // the preview row and the transport stay put while only the tracks scroll
  // (improvement plan 01, I-05).
  //
  // `data-conversation-composer-overlay` is the host's own switch for exactly
  // this case: while any element in the view carries it, the host lays the view
  // area over the whole column (`overflow: hidden`, `min-height: 0`) and lifts
  // the composer out of the flow, so the composer can no longer push the panel
  // down. Without it a multi-line draft grew the composer from 127px to 210px and
  // the workbench scrolled out from under the picture — that is the middle-wheel
  // complaint from improvement plan 01, not a stray wheel event.
  //
  // The attribute has to sit on the panel root: the host rule is a `:has()` on
  // the scroll body, and mounting it on a child changed nothing in the browser.
  // `height: 100%` only works because of that rule; on its own it resolved
  // against a content-sized container and grew the panel to 944px, under the
  // composer. The padding is the composer's own height, read after mount, so the
  // last track still clears it.
  return h('div', {
    ref: setPanelNode,
    'data-conversation-composer-overlay': '',
    ...(composer.collapsed ? { [COMPOSER_COLLAPSED_ATTR]: 'true' } : {}),
    style: collapsedRootStyle({
      ...S.workbench,
      height: '100%',
      minHeight: 300,
      overflow: 'hidden',
      // Only the overlapping part of the composer: 0 when the host already ends
      // the view above it (measured 675px view → 9 rows, was 8).
      paddingBottom: composerInset,
      '--aa-composer-inset': composer.collapsed ? '0px' : composerInset + 'px',
      // The guide is a drawer over the clip bay, not over the whole window: it
      // explains the surface the person is looking at, so it must not cover the
      // session list or the right sidebar. `position: relative` is what gives it
      // this box to fill (2026-11-10).
      position: 'relative',
    }, composer.bounds, composer.collapsed),
  },
    // The title row, and only the title row: 返回 · 工程名 · 保存 · 撤销重做 ·
    // 添加到对话 · 导出 (方案 §3). Everything that used to share this row — the
    // format picker, the normalise switch, MIDI and RPP — moved into the export
    // menu below, so the row says what the project is instead of listing all the
    // ways to get out of it.
    h('div', { style: { ...S.header, flexWrap: 'nowrap', gap: 6, minHeight: 30 } },
      h(Btn, {
        onClick: () => (dirty ? setLeavePrompt(true) : onBack()),
        title: tr('返回工程列表', 'Back to the project list'),
        style: { padding: '4px 8px' },
      }, '←'),
      h('h2', {
        title: project.name,
        style: { ...S.title, fontSize: 15, minWidth: 0, maxWidth: '30vw', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      }, project.name),
      h('span', { style: S.chip }, `${project.tracks.length} ${t('轨')}`),
      // The round marks beside a button say what that button does when the label
      // cannot: 保存 vs 放弃 is a difference worth stating in place.
      h(HelpDot, { title: t('保存'), text: t('把当前草稿写进工程文件。不点保存，Agent 看到的是上次保存的版本。') }),
      h(Btn, {
        onClick: () => { cancel(); void save().then(() => setSaveError('')).catch((caught) => setSaveError(caught.message)) },
        disabled: !dirty,
        kind: dirty ? 'primary' : undefined,
        title: t('保存到工程文件'),
      }, t('保存')),
      h(Btn, { disabled: dirty || hasDraft, title: t('请先保存当前修改'), onClick: () => { transport.pause(); setHistoryOpen(true) } }, t('历史版本')),
      dirty ? h(Btn, { onClick: () => { cancel(); void discard() }, title: t('放弃未保存的修改') }, t('放弃')) : null,
      h('span', { style: { flex: 1 } }),
      h(Btn, { onClick: undo, disabled: !canUndo, title: 'Ctrl+Z', style: { ...TOOL_BTN, padding: '4px 8px' } },
        h(Glyph, { d: GLYPH.undo, title: t('撤销') })),
      h(Btn, { onClick: redo, disabled: !canRedo, title: 'Ctrl+Shift+Z', style: { ...TOOL_BTN, padding: '4px 8px' } },
        h(Glyph, { d: GLYPH.redo, title: t('重做') })),
      h(Btn, {
        onClick: addToConversation,
        kind: (selection || range) ? 'primary' : undefined,
        disabled: !selection && !range,
        style: { ...TOOL_BTN, padding: '4px 10px' },
      },
        h(Glyph, { d: GLYPH.send, size: 14 }), t('添加到对话')),
      h(HelpDot, { title: t('添加到对话'), text: t('把选中的片段或轨道作为引用放进输入框。它不会自己发消息，你可以先引用，再给指令。举例：「这段台词换个音色」「重新编排这段旋律」。') }),
      exporter.running
        ? h(Btn, { onClick: () => void exporter.cancel() }, t('取消导出'))
        : h('div', { style: { position: 'relative' } },
          h(Btn, {
            kind: 'primary',
            onClick: () => setExportOpen(!exportOpen),
            title: tr('导出成品、MIDI 或工程文件', 'Export the mix, a MIDI file or the project'),
          }, tr('导出', 'Export'), ' ▾'),
          exportOpen
            // A click anywhere else closes it, the way a dropdown on this bar
            // should — the menu holds a switch and a select, so it must stay open
            // while the person uses them.
            ? h('div', { onClick: () => setExportOpen(false), style: { position: 'fixed', inset: 0, zIndex: 59 } })
            : null,
          exportOpen
            ? h('div', {
              style: {
                position: 'absolute', top: '100%', right: 0, marginTop: 6, zIndex: 60, width: 276,
                padding: 10, borderRadius: 10, border: `1px solid ${C.border}`, background: surface,
                boxShadow: '0 12px 32px rgba(0,0,0,0.28)', display: 'flex', flexDirection: 'column', gap: 8,
              },
            },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                h('span', { style: { ...S.desc, whiteSpace: 'nowrap' } }, tr('成品格式', 'Format')),
                h('div', { style: { width: 100 } },
                  h(Select, {
                    value: chosenFormat,
                    onChange: setExportFormat,
                    options: formats.map((format) => ({ value: format, label: format.toUpperCase() })),
                  })),
              ),
              h(Switch, { checked: exportNormalize, onChange: setExportNormalize, label: tr('响度归一化', 'Normalise loudness') }),
              h(Btn, {
                kind: 'primary',
                onClick: () => { setExportOpen(false); void startExport(chosenFormat, { normalize: exportNormalize }) },
                title: t('用当前状态渲染成品，导出后工程不会自动保存。'),
              }, tr('导出成品', 'Export the mix')),
              h(Btn, {
                onClick: () => { setExportOpen(false); void exportMidi() },
                disabled: midiBusy,
                title: t('把所有音乐素材的谱面导出成 MIDI，一轨一个文件，落到项目的 midi/ 目录。'),
              }, midiBusy ? t('正在导出…') : tr('导出 MIDI', 'Export MIDI')),
              h(Btn, {
                onClick: () => { setExportOpen(false); void exportRpp() },
                disabled: rppBusy,
                title: t('把当前编排导出成 REAPER 工程文件，落在工程的 rpp/ 下。'),
              }, rppBusy ? t('正在导出…') : tr('导出工程（RPP）', 'Export project (RPP)')),
              h('span', { style: { ...S.desc, fontSize: 10, lineHeight: 1.5 } },
                tr('成品按当前状态渲染；MIDI 只含谱面；工程可在 REAPER 中打开。',
                  'The mix renders the current state; MIDI carries scores only; the project opens in REAPER.')),
            )
            : null,
        ),
      composer.supported ? h(ComposerCollapseButton, {
        collapsed: composer.collapsed,
        onToggle: () => composer.setCollapsed(!composer.collapsed),
      }) : null,
      h(Btn, { onClick: () => setHelpOpen(true), title: tr('剪辑台使用说明', 'Clip bay guide') }, t('帮助')),
      // 只有宿主声明了独立设置页才出现。开新标签页是必须的：设置页没有回剪辑台
      // 的入口，当前页跳过去就等于回不来了（2026-12-02）。
      settingsEntry === 'page'
        ? h('a', {
          href: '/settings',
          target: '_blank',
          rel: 'noopener',
          title: t('在新标签页打开设置页，剪辑台保持不动。'),
          style: {
            display: 'inline-flex', alignItems: 'center', padding: '4px 10px',
            border: `1px solid ${C.border}`, borderRadius: 6, fontSize: 12,
            color: 'inherit', textDecoration: 'none', whiteSpace: 'nowrap',
          },
        }, t('设置'))
        : null,
    ),
    hasDraft ? h(Notice, null, t('有未保存的修改：导出成品使用当前状态，Agent 读取的是上次保存的版本。')) : null,
    editError ? h(Notice, { tone: 'error' }, editError) : null,
    saveError ? h(Notice, { tone: 'error' }, `${t('保存失败')}：${saveError} ${t('编辑仍在这里，可以重试。')}`) : null,
    mentionNotice ? h(Notice, null, mentionNotice) : null,
    exporter.error ? h(Notice, { tone: 'error' }, exporter.error) : null,
    exporter.job ? h(Notice, exporter.job.status === 'error' ? { tone: 'error' } : null, describeJob(exporter.job)) : null,
    midiNotice ? h(Notice, midiNotice.tone === 'error' ? { tone: 'error' } : null, midiNotice.text) : null,
    rppNotice ? h(Notice, rppNotice.tone === 'error' ? { tone: 'error' } : null, rppNotice.text) : null,
    // Not an error, and not a block: the export is one click away, but the person
    // is told their score edit is not in it yet.
    rollDraftWarning > 0
      ? h('div', { style: { ...S.notice('warn'), display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
        h('span', { style: { flex: 1, minWidth: 200 } },
          tr(`有 ${rollDraftWarning} 处改谱还没应用：成品里仍是原来的演唱。先到轨头「改谱」里应用，或直接导出。`,
            `${rollDraftWarning} score edit(s) are not applied yet, so the export still has the old take. Apply it in 改谱 first, or export anyway.`)),
        h(Btn, { onClick: () => { setRollDraftWarning(0); void startExport(chosenFormat, { normalize: exportNormalize }) } },
          tr('仍然导出', 'Export anyway')),
        h(Btn, { onClick: () => setRollDraftWarning(0) }, tr('返回改谱', 'Back to the score')),
      )
      : null,
    // The tool row: transport and zoom on the left, the three ways into the right
    // column on the right (交互稿 二稿 §3). It gives back the row the picture used
    // to take across the top, so the tracks get the height instead.
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minHeight: 28 } },
      h(Btn, {
        kind: 'primary',
        onClick: () => (transport?.playing ? transport.pause() : transport?.play?.()),
        title: transport?.playing ? t('暂停') : t('播放'),
        style: { ...TOOL_BTN, width: 32, padding: '3px 0' },
      }, h(Glyph, { d: transport?.playing ? GLYPH.pause : GLYPH.play, size: 13 })),
      h(Btn, {
        onClick: () => { transport?.pause?.(); transport?.seek?.(0) },
        title: tr('停止并回到开头', 'Stop and go back to the start'),
        style: { ...TOOL_BTN, padding: '3px 7px' },
      }, h(Glyph, { d: GLYPH.stop, size: 11 })),
      h('span', { style: { ...S.mono, fontSize: 12, minWidth: 108 } },
        `${clockLabel(transport?.positionSec ?? 0)} / ${clockLabel(contentEnd)}`),
      h('span', { style: { width: 1, height: 18, background: C.border, margin: '0 2px' } }),
      h(ZoomControls, { setScale, fitAll }),
      h(GridControls, { grid, onChange: setGrid, settings: musicSettings, root, project, materials, selectedId: selectedItem?.id, pause: transport.pause, position: transport.positionSec ?? 0 }),
      selectedItem && selectedMaterial ? h(Btn, {title:'歌声转换', onClick:() => {
        transport.pause()
        setRollState({roll:{Render:SvcEditor},context:{root,projectId,project,item:selectedItem,material:selectedMaterial,update,refreshMaterials}})
      }},'换声') : null,
      selectedItem ? h('button', {
        type: 'button',
        onClick: () => openEnvelopeEditor(selectedTrack?.id, selectedItem.id, envelopeTarget?.itemId === selectedItem.id ? envelopeTarget.kind : 'gainDb'),
        title: tr('打开所选片段的音量 / 声像包络曲线编辑器', 'Open volume / pan envelopes for the selected clip'),
        style: { ...S.btn(envelopeTarget?.itemId === selectedItem.id ? 'primary' : 'normal'), ...TOOL_BTN, padding: '4px 8px' },
        'data-open-envelope-button': true,
      }, tr('∿ 包络', '∿ Envelopes')) : null,
      h('span', { style: { flex: 1 } }),
      h(Btn, {
        onClick: () => setDensity(density === 'compact' ? 'standard' : 'compact'),
        kind: density === 'compact' ? 'primary' : undefined,
        title: density === 'compact'
          ? tr('切回标准轨高', 'Back to standard track height')
          : tr('压到紧凑轨高，同样的高度能多看几条轨', 'Compact rows: more tracks in the same height'),
        style: { padding: '4px 8px' },
      }, density === 'compact' ? tr('紧凑轨高', 'Compact') : tr('标准轨高', 'Standard')),
      h(Btn, {
        onClick: () => { setDockView('bin'); setDockOpen(true) },
        kind: dockOpen && dockView === 'bin' ? 'primary' : undefined,
        title: tr('打开素材箱', 'Open the material bin'),
        style: { ...TOOL_BTN, padding: '4px 8px' },
      }, h(Glyph, { d: GLYPH.bin, size: 14 }), t('素材箱')),
      // The bus fader keeps its place because it is pulled while the transport
      // runs; the chain beside it opens in the dock like every other editor.
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 5, width: 172 } },
        h('span', { style: { ...S.mono, fontSize: 10, minWidth: 58, whiteSpace: 'nowrap' } },
          `${t('总线音量')} ${faderDb} dB`,
        ),
        h(Slider, {
          min: -60,
          max: 12,
          step: 0.5,
          value: faderDb,
          title: t('总线音量：整条混音的推子，作用在总线效果之前'),
          onChange: (value) => applyEdit({ kind: 'master-fader', masterFaderDb: value }),
        }),
      ),
      h(Btn, {
        onClick: () => { setDockView(dockView === 'master' ? 'clip' : 'master'); setDockOpen(true) },
        kind: dockOpen && dockView === 'master' ? 'primary' : undefined,
        title: t('总线效果：作用在母带推子之后的整条混音上'),
      }, t('总线')),
      h(Btn, {
        onClick: () => { setDockOpen(!dockOpen); setDockView('clip') },
        title: dockOpen ? tr('收起右栏，把宽度还给时间轴', 'Collapse the column and give the width back to the timeline') : tr('打开属性栏', 'Open the properties column'),
        style: { ...TOOL_BTN, padding: '4px 8px' },
      }, h(Glyph, { d: GLYPH.panel, size: 14 }), dockOpen ? tr('收起', 'Collapse') : tr('属性', 'Properties')),
    ),
    // The studio: the tracks take every pixel the title and tool rows do not, and
    // the right column stops beside them instead of pushing them down (方案 §3:
    // 「右侧停靠栏，上方等比视频、下方片段属性」).
    h('div', { style: { display: 'flex', gap: 8, flex: 1, minHeight: 0 } },
      h('div', { style: { flex: '1 1 0', minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative' } },
        h(Timeline, {
          keyboardSuspended: !!rollState?.roll?.Render,
          root,
          projectId,
          project,
          materials,
          transport,
          onEdit: applyEdit,
          selection,
          onSelect: selectClip,
          onClipOpen: () => { setDockOpen(true); setDockView('clip') },
          onOpenEnvelope: openEnvelopeEditor,
          onOpenScore: openScore,
          onMentionPayload: setRollMention,
          refreshMaterials,
          onUndo: undo,
          onRedo: redo,
          range,
          onRange: setRange,
          onClearSelection: clearSelection,
          scale,
          onScale: setScale,
          fitToken,
          onVisibleSpan: setVisibleSpan,
          rowHeight: density === 'compact' ? TRACK_HEIGHT_COMPACT : TRACK_HEIGHT,
        }),
        envelopeTarget && envelopeTrack && envelopeItem
          ? h(EnvelopeEditor, {
            root,
            projectId,
            project,
            track: envelopeTrack,
            item: envelopeItem,
            material: envelopeMaterial,
            transport,
            activeKind: envelopeTarget.kind,
            onKindChange: changeEnvelopeKind,
            onApply: applyEnvelopeRequest,
            onPreview: previewEnvelopeRequest,
            onClose: closeEnvelopeEditor,
            onUndo: undo,
            onRedo: redo,
            canUndo,
            canRedo,
            clipboard: envelopeClipboard,
            onClipboardChange: setEnvelopeClipboard,
          })
          : null,
      ),
      dockOpen
        ? h('aside', {
          style: {
            flex: '0 0 clamp(270px, 22vw, 355px)', minWidth: 0, maxWidth: '55%',
            display: 'flex', flexDirection: 'column', minHeight: 0,
            border: `1px solid ${C.border}`, borderRadius: 8, background: C.softer, overflow: 'hidden',
          },
        },
          // No video, no picture block: a pure-audio project used to reserve a
          // black placeholder above the properties (方案 §3: 「没有视频就不创建预览区」).
          project.video?.path
            ? h('div', {
              style: {
                display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 10px',
                borderBottom: `1px solid ${C.border}`, flex: '0 0 auto',
              },
            },
              h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
                h('span', { style: { fontSize: 11, fontWeight: 600, flex: 1, minWidth: 0 } },
                  tr('视频预览', 'Video preview')),
                h(Btn, {
                  onClick: () => setVideoCollapsed(!videoCollapsed),
                  style: { padding: '1px 6px', fontSize: 10, lineHeight: 1.5 },
                  title: videoCollapsed ? tr('展开视频', 'Show the video') : tr('收起视频，把高度留给属性', 'Hide the video and give the height to the properties'),
                }, videoCollapsed ? tr('展开', 'Show') : tr('收起', 'Hide')),
                h(Btn, {
                  onClick: () => setPreviewBig(true),
                  style: { padding: '1px 6px', fontSize: 10, lineHeight: 1.5 },
                  title: tr('放大预览（播放不停止）', 'Enlarge the preview (playback keeps going)'),
                }, '⛶'),
              ),
              videoCollapsed
                ? null
                : h('div', {
                  onClick: () => setPreviewBig(true),
                  title: tr('点一下放大', 'Click to enlarge'),
                  style: { position: 'relative', aspectRatio: '16 / 9', background: '#000', borderRadius: 6, overflow: 'hidden', cursor: 'zoom-in' },
                },
                  // One <video> at a time. Two elements on the same source made
                  // Chrome's media stack stall at readyState 0 for every later
                  // element in the tab (measured: colour bars, then black, and a
                  // freshly created element could not load either). While the big
                  // preview is up it owns the picture; the dock says so and keeps
                  // the space so the column does not jump.
                  previewBig
                    ? h('div', {
                      style: {
                        position: 'absolute', inset: 0, display: 'flex', alignItems: 'center',
                        justifyContent: 'center', color: C.muted, fontSize: 11, textAlign: 'center', padding: 8,
                      },
                    }, tr('正在大图预览', 'Showing the enlarged preview'))
                    : h(Preview, { root, projectId, project, transport }),
                ),
            )
            : null,
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '7px 10px 3px', flex: '0 0 auto' } },
            h('span', {
              style: { fontSize: 12, fontWeight: 600, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, dockView === 'bin' ? t('素材箱') : fxEditor ? fxEditor.title : tr('片段属性', 'Clip properties')),
            fxEditor
              ? h(Btn, { onClick: () => setDockView('clip'), title: tr('返回片段属性', 'Back to the clip properties'), style: { padding: '1px 6px', fontSize: 11 } }, '←')
              : null,
            h(Btn, { onClick: () => setDockOpen(false), title: tr('收起右栏', 'Collapse the column'), style: { padding: '1px 6px', fontSize: 11 } }, '✕'),
          ),
          // The one scrolling area on this side: the column keeps its height, and
          // a long chain scrolls inside it instead of pushing the tracks shorter
          // (方案 §3: 「片段属性过长只滚右栏」).
          h('div', { style: { flex: 1, minHeight: 0, overflow: 'auto', padding: '0 10px 10px' } },
            dockView === 'bin'
              ? h(MaterialBin, { root, projectId, materials, project, onDeleted: reload, docked: true })
              : fxEditor
                ? h(FxEditor, {
                  level: fxEditor.level,
                  chain: fxEditor.chain,
                  tracks: project.tracks,
                  onChange: fxEditor.apply,
                })
                : h(ClipProperties, {
                  selection,
                  track: selectedTrack,
                  item: selectedItem,
                  material: selectedMaterial,
                  // The chain editor needs every track, because a duck effect has to
                  // name the track whose level drives it.
                  tracks: project.tracks,
                  onClear: clearSelection,
                  onOpenEnvelope: openEnvelopeEditor,
                  onEdit: (request) => applyEdit({ ...request, trackId: selection?.trackId, itemId: selection?.itemId }),
                }),
          ),
        )
        : null,
    ),
    // The leave prompt is a modal, not a toast: it is the only moment the person
    // can lose an evening of edits, and a corner message is easy to miss
    // (improvement plan 05).
    historyOpen ? h(VersionDialog, { root, projectId, reload, close: () => setHistoryOpen(false) }) : null,
    leavePrompt ? h('div', {
      style: {
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.55)',
        display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 50,
      },
    },
      h('div', {
        style: {
          background: surface, border: `1px solid ${C.border}`, borderRadius: 10,
          padding: 18, width: 380, display: 'flex', flexDirection: 'column', gap: 10,
        },
      },
        h('div', { style: { fontWeight: 600 } }, t('工程有未保存的修改')),
        h('div', { style: S.desc }, t('保存后离开，或放弃这些修改回到上次保存的版本。')),
        h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
          h(Btn, { onClick: () => setLeavePrompt(false) }, t('取消')),
          h(Btn, { onClick: async () => { cancel(); await discard(); setLeavePrompt(false); onBack() } }, t('放弃并离开')),
          h(Btn, {
            kind: 'primary',
            onClick: async () => {
              try {
                cancel()
                await save()
                setLeavePrompt(false)
                onBack()
              } catch (caught) {
                setSaveError(caught.message)
              }
            },
          }, t('保存并离开')),
        ),
      ),
    ) : null,
    // 卷帘窗, mounted by whichever editor registered itself. It fills the clip bay
    // (the panel root is `position: relative`), so it covers the tracks without
    // covering the session list — 方案 §4's 「临时隐藏其他轨」 is the editor's job,
    // this is only the slot it draws into.
    rollState?.roll?.Render
      ? h(rollState.roll.Render, {
        context: { ...rollState.context, musicSettings, setGrid, grid, composerCollapse: composer },
        onClose: () => { setRollState(null); setRollMention(null) },
      })
      : null,
    // The enlarged picture floats over the clip bay only, and it is the same
    // transport: opening it does not touch the position, and closing it does not
    // stop the sound (方案 §3: 「窗内放大预览可关闭，播放不停止」).
    previewBig && project.video?.path
      ? h('div', {
        onClick: () => setPreviewBig(false),
        style: {
          position: 'fixed', inset: 0, zIndex: 62, padding: 24, background: 'rgba(0,0,0,0.78)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        },
      },
        h('div', {
          onClick: (event) => event.stopPropagation(),
          style: { width: 'min(1200px, 94vw)', display: 'flex', flexDirection: 'column', gap: 8 },
        },
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, color: '#fff' } },
            h('span', {
              style: { flex: 1, fontSize: 13, fontWeight: 600, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
            }, project.name),
            h('span', { style: { fontSize: 11, color: '#c7cedb' } }, tr('播放不会停止', 'Playback keeps running')),
            h(Btn, { onClick: () => setPreviewBig(false) }, tr('关闭', 'Close')),
          ),
          h('div', {
            style: { position: 'relative', width: '100%', aspectRatio: '16 / 9', background: '#000', borderRadius: 8, overflow: 'hidden' },
          }, h(Preview, { root, projectId, project, transport })),
        ),
      )
      : null,
    h(HelpDrawer, { open: helpOpen, onClose: () => setHelpOpen(false), surface }),
  )
}

/**
 * The guide, in a drawer that slides over the clip bay.
 *
 * Deliberately short: it is read once by a person who wants to know who does
 * what, whether quitting loses their edits, and where the files land. Anything
 * longer stops being read.
 */
function VersionDialog({ root, projectId, reload, close }) {
  const surface = useSurface()
  const [history, setHistory] = useState([])
  const [name, setName] = useState('')
  const [note, setNote] = useState('')
  const [first, setFirst] = useState('')
  const [second, setSecond] = useState('')
  const [message, setMessage] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState(false)
  const url = '/clipbay/versions?root=' + encodeURIComponent(root) + '&id=' + encodeURIComponent(projectId)
  const send = body => api(url, { method: 'POST', body })
  const run = async mode => {
    setBusy(true)
    setMessage('')
    setConfirm(false)
    try {
      const result = await send({ mode, name, note, versionId: first, otherVersionId: second })
      if (mode === 'restore_snapshot') {
        await reload()
        close()
      } else if (mode === 'compare_versions') {
        setMessage(result.count ? result.count + ' · ' + result.changes.join('\n') : t('没有差异'))
      } else {
        const list = result.history ?? (await send({ mode: 'snapshots' })).history
        setHistory(list)
        setFirst(list[0]?.id ?? '')
        setSecond('')
        if (mode === 'snapshot') {
          setName('')
          setNote('')
        }
      }
    } catch (e) { setMessage(e.message) } finally { setBusy(false) }
  }
  useEffect(() => { void run('snapshots') }, [root, projectId])
  const options = history.map(v => ({ value: v.id, label: v.name + ' · ' + new Date(v.createdAt).toLocaleString() }))
  const row = { display:'flex', gap:8, alignItems:'center', flexWrap:'wrap' }
  const select = (value, change, choices) => h(Select, { value, options:choices, disabled:busy,
    onChange:v => { change(v); setConfirm(false); setMessage('') }, style:{ maxWidth:'100%' } })
  return h('div', { role:'dialog', 'aria-modal':true, onKeyDown:e => e.stopPropagation(),
    style:{ position:'fixed', inset:0, zIndex:60, background:'rgba(0,0,0,.55)', display:'grid', placeItems:'center' } },
    h('div', { style:{ background:surface, padding:18, width:'min(520px,90vw)', maxHeight:'80vh', overflow:'auto',
      borderRadius:10, display:'flex', flexDirection:'column', gap:12 } },
      h('div', { style:{ ...row, justifyContent:'space-between' } }, h('strong',null,t('历史版本')),
        h(Btn,{ disabled:busy,onClick:close },t('关闭'))),
      h('div',{ style:row },
        h('input',{ style:S.input, placeholder:t('版本名称'), value:name, onInput:e => setName(e.target.value) }),
        h('input',{ style:S.input, placeholder:t('备注'), value:note, onInput:e => setNote(e.target.value) }),
        h(Btn,{ disabled:busy || !name.trim(), onClick:() => run('snapshot') },t('保存版本'))),
      first ? select(first,setFirst,options) : null,
      h('div',{ style:S.desc },history.find(v => v.id === first)?.note),
      first ? h('div',{ style:row }, select(second,setSecond,[{ value:'',label:t('当前工程') },...options]),
        h(Btn,{ disabled:busy || first === second, onClick:() => run('compare_versions') },t('比较')),
        h(Btn,{ disabled:busy, onClick:() => setConfirm(true) },t('恢复所选版本'))) : null,
      confirm ? h('div',{ style:row }, t('将先保存当前工程，再恢复') + ' ' + history.find(v => v.id === first)?.name,
        h(Btn,{ onClick:() => run('restore_snapshot') },t('确认恢复')),
        h(Btn,{ onClick:() => setConfirm(false) },t('取消'))) : null,
      h('div',{ style:{ whiteSpace:'pre-wrap', overflowWrap:'anywhere' } },busy ? '…' : message)))
}

function HelpDrawer({ open, onClose, surface }) {
  if (!open) return null
  const section = (title, ...children) => h('section', { style: { marginBottom: 16 } },
    h('div', { style: { fontWeight: 600, fontSize: 13, marginBottom: 5 } }, title),
    ...children,
  )
  const p = (text) => h('p', { style: { margin: '0 0 5px', fontSize: 12, lineHeight: 1.6 } }, text)
  const item = (text) => h('li', { style: { fontSize: 12, lineHeight: 1.6 } }, text)
  const row = (label, value) => h('tr', null,
    h('td', { style: { padding: '3px 8px 3px 0', color: C.muted, whiteSpace: 'nowrap', verticalAlign: 'top', fontSize: 11 } }, label),
    h('td', { style: { padding: '3px 0', fontSize: 11, fontFamily: 'ui-monospace, Consolas, monospace', wordBreak: 'break-all' } }, value),
  )
  // Absolute, not fixed: the guide belongs to this View. A fixed drawer covered
  // the whole window and landed on top of the shell's right sidebar, which is a
  // different surface with its own panels (2026-11-10). The panel root is the
  // positioning box, so the drawer stops at the clip bay's own right edge.
  return h('div', { style: { position: 'absolute', inset: 0, zIndex: 55, display: 'flex', justifyContent: 'flex-end' } },
    h('div', { onClick: onClose, style: { position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.28)' } }),
    h('div', {
      style: {
        position: 'relative', width: 'min(430px, 92vw)', alignSelf: 'stretch', overflow: 'auto',
        background: surface, borderLeft: `1px solid ${C.border}`, padding: '14px 18px 30px',
        boxSizing: 'border-box', boxShadow: '-8px 0 24px rgba(0,0,0,0.16)',
      },
    },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 } },
        h('span', { style: { fontSize: 15, fontWeight: 650 } }, t('剪辑台使用说明')),
        h('span', { style: { flex: 1 } }),
        h(Btn, { onClick: onClose }, t('关闭')),
      ),
      section(t('一句话'), p(t('Agent 负责生成素材和批量修改；你负责试听、微调和拍板。'))),
      section(t('保存与草稿'),
        h('ul', { style: { margin: 0, paddingLeft: 18 } },
          item(t('你在这里改的是草稿，不会立刻写进工程文件。')),
          item(t('点「保存」才写进工程，Agent 才能看到你的修改。')),
          item(t('不点保存就离开，会弹窗提醒；选「放弃」就回到上次保存的版本。')),
          item(t('「导出成品」用的是当前状态，不是上次保存的版本。')),
        ),
      ),
      section(tr('按小节编辑', 'Edit by bar'),
        p(tr('打开「节拍网格」，设置四分音符 BPM 和拍号。把播放头放在第一小节的强拍上，点「取播放头位置」。有弱起时，前一小节记作 0。',
          'Open Beat grid and set quarter-note BPM and meter. Put the playhead on the first downbeat and choose Use playhead. A pickup is in bar 0.')),
        p(tr('小节和拍从 1 开始。打开吸附，片段和音符拖动时会对齐网格。改速度只移动网格，节拍器仅供试听。保存后，模型也能按小节定位。',
          'Bars and beats start at 1. Snap aligns clips and notes as you drag. Tempo changes only move the grid. Clicks are for monitoring only. Save to let the agent use bar positions.')),
      ),
      section(t('片段怎么调'),
        h('ul', { style: { margin: 0, paddingLeft: 18 } },
          item(t('点一下选中，右侧改增益、声像、淡入淡出。')),
          item(t('拖动片段移动；拖左右边缘裁剪；在播放头处点「分割」。')),
          item(t('M 静音这条轨，S 独奏这条轨；轨道只是分组，没有音量。')),
        ),
      ),
      section(tr('音量与声像包络', 'Volume & pan envelopes'),
        h('ul', { style: { margin: 0, paddingLeft: 18 } },
          item(tr('选中片段后点右侧「∿ 编辑包络曲线」，或直接点片段右上角「∿ 包络」。', 'Select a clip and click "∿ Edit envelopes" on the right, or "∿ Curve" on the clip.')),
          item(tr('双击波形加点、拖动调时间或数值；Shift/Ctrl 或框选多点后可整组移动。', 'Double-click waveform to add points, drag to adjust; Shift/Ctrl or marquee selects several to move together.')),
          item(tr('支持精确时间/数值输入、按工程节拍吸附、跨片段复制粘贴、撤销重做；播放中修改能实时听到，保存复用上方「保存」。', 'Exact time/value input, beat-grid snapping, cross-clip copy/paste and undo/redo are built in; edits are audible live and saved with Save.')),
        ),
      ),
      section(t('添加到对话'),
        p(t('选中片段或轨道 → 点「添加到对话」→ 输入框出现引用 → 切到「对话」补充要求再发送。')),
        p(t('它不会自己发消息，只是把引用放进输入框。你可以先引用，再给指令，例如「这段台词换个音色」。')),
      ),
      section(t('导出'),
        h('ul', { style: { margin: 0, paddingLeft: 18 } },
          item(t('「导出成品」把整条时间轴渲成一个文件（WAV / MP3；带参考画面时可出 MP4），落到 .anyaudio/out/。')),
          item(t('「导出 MIDI」把每个乐器轨单独导成一个 .mid 文件，一轨一个，文件名就是轨道名，落在工程的 midi/ 下。')),
          item(t('MIDI 里只有音符、力度和表情，不带音量、声像、混响这些混音信息——拿到 Cubase、Reaper 里自己挂音源，平衡由你重新决定。')),
          item(t('表情在剪辑台里听不听得到，取决于这一轨的音源：SoundFont 能听到，VST3 音源要看它自己支不支持；MIDI 文件里一定带着。')),
          item(t('「导出工程」把当前编排存成 REAPER 工程文件，落在工程的 rpp/ 下。轨道、片段位置、音量、声像、淡入淡出都在，音源和效果器不跟过去——进了 REAPER 自己挂。')),
        ),
      ),
      // Where the files live belongs in the guide, not in the code: a person who
      // knows the layout can find, back up and clean up their own work.
      section(t('文件都在哪'),
        h('table', { style: { width: '100%', borderCollapse: 'collapse' } },
          h('tbody', null,
            row(t('工程'), '.anyaudio/projects/<工程id>/project.json'),
            row(t('素材'), '.anyaudio/projects/<工程id>/materials/'),
            row(t('草稿'), '.anyaudio/projects/<工程id>/project.draft.json'),
            row(t('导出成品'), '.anyaudio/out/'),
            row(t('MIDI'), '.anyaudio/projects/<工程id>/midi/<谱面>-<hash>/'),
            row(t('临时'), '.anyaudio/tmp/'),
          ),
        ),
        h('p', { style: { ...S.desc, marginTop: 6 } }, t('临时目录可以随时删；素材和工程别手动改，交给剪辑台或 Agent。')),
      ),
      section(t('快捷键'),
        h('ul', { style: { margin: 0, paddingLeft: 18 } },
          item(t('空格：播放 / 暂停')),
          item(t('Delete：删除选中片段')),
          item(t('Ctrl+D：复制选中片段')),
          item(t('Ctrl+Z / Ctrl+Shift+Z：撤销 / 重做')),
          item(t('Esc：取消选择')),
        ),
      ),
    ),
  )
}

export function ClipBayPanel({ useWorkspaces, sessionId, inputActions, useInput, locale, standalone = false }) {
  const composerCollapse = useComposerCollapse(!standalone)
  useEffect(() => {
    if (!composerCollapse.collapsed) return undefined
    const closeOnTabSwitch = (event) => {
      const tab = event.target?.closest?.('[role="tab"]')
      if (tab && tab.getAttribute('aria-selected') !== 'true') composerCollapse.setCollapsed(false)
    }
    document.addEventListener('click', closeOnTabSwitch, true)
    return () => document.removeEventListener('click', closeOnTabSwitch, true)
  }, [composerCollapse.collapsed, composerCollapse.setCollapsed])
  const snapshot = useWorkspaces ? useWorkspaces((value) => value) : undefined
  const workspace = workspaceForSession(snapshot?.items, sessionId)
  const [opened, setOpened] = useState(null)
  // The language preference lives in a module variable, so changing it does not
  // re-render anything on its own. The preference decides whether the shell's
  // locale is even consulted, and this counter turns either answer into a
  // repaint: without it an English user could be left on the first frame's
  // Chinese for the whole visit (2026-11-10).
  const [preference, setPreference] = useState(null)
  // 宿主是否给了一个可以直达的设置页地址（'page'）。默认不提供：DSH 的设置
  // 是宿主自己的面板，插件没有地址可给，那边就不显示这个按钮。
  const [settingsEntry, setSettingsEntry] = useState('none')
  const [, setLangTick] = useState(0)
  // What the last creation entry wrote, and which entry it was: an untouched fill
  // is swapped when the person clicks another entry, an edited one is left alone
  // (方案 §2: 「当前模板未编辑时可换模板，编辑后保留内容」).
  const [filled, setFilled] = useState(null)
  const [fillNotice, setFillNotice] = useState(null)
  // Read the draft at the top level so a click appends to the value the panel
  // already has; `useInput` is a hook and may not be called from a handler.
  const useInputState = typeof useInput === 'function' ? useInput : useNoInput
  const draft = useInputState((state) => state)?.draft ?? ''
  // One way in for every language change: adopt it, tell the document, repaint.
  const adoptLanguage = (next) => {
    setLanguage(next)
    if (typeof document !== 'undefined') document.documentElement.lang = next === 'en' ? 'en' : 'zh-CN'
    setLangTick((tick) => tick + 1)
  }

  /** The honest fallback: say it could not write, and hand over the words. */
  const copyEntry = useCallback(async (text, caught) => {
    const reason = caught instanceof Error ? `（${caught.message}）` : ''
    try {
      await navigator.clipboard.writeText(text)
      setFillNotice({
        tone: 'warn',
        text: tr(`这个界面没有可写入的输入框${reason}，提示词已复制到剪贴板，粘贴到对话里就行。`,
          `This surface cannot write the chat box${reason ? ` (${caught.message})` : ''}, so the prompt was copied — paste it into the conversation.`),
      })
    } catch {
      setFillNotice({
        tone: 'error',
        text: `${tr('没能写入输入框，也没能复制。可手动复制这段：', 'Could not write the chat box, and could not copy. Copy this by hand:')}\n${text}`,
      })
    }
  }, [])

  /**
   * Fill one creation entry into the chat draft (方案 §2).
   *
   * Three things it deliberately does not do: it does not replace what is already
   * typed, it does not clear attachments, and it does not send. The host drafts
   * through `inputActions.setDraft`, which replaces the whole document — so the
   * append is computed from the current text first. When this surface has no
   * writable draft (another host, a different slot), it says so and puts the
   * prompt on the clipboard rather than pretending the click worked.
   */
  const pickEntry = useCallback((entry) => {
    const text = entryText(entry, language()).prompt
    if (!text) return
    const next = draftWithEntry(draft, text, filled?.text)
    if (!inputActions?.setDraft) {
      void copyEntry(text, null)
      return
    }
    try {
      inputActions.setDraft(next)
      inputActions.persistDraft?.()
      setFilled({ id: entry.id, text })
      setFillNotice({
        text: tr('已填入对话输入框，没有发送。可以接着改写或加附件，再自己按发送。',
          'Written into the chat box — nothing was sent. Edit it or attach files, then send when you are ready.'),
      })
    } catch (caught) {
      void copyEntry(text, caught)
    }
  }, [draft, filled, inputActions, copyEntry])

  // A different Session is a different workspace, and an open project belongs to
  // the old one — close it rather than let the shell keep writing to a folder the
  // page no longer points at.
  useEffect(() => { setOpened(null) }, [workspace?.path])

  // The panel has no config of its own; it borrows the settings page's language
  // preference so both halves of the plugin read the same way. The preference is
  // recorded in the shared module too, because the tab label is resolved outside
  // this component and has to agree with what is drawn here.
  useEffect(() => {
    let cancelled = false
    api('/state')
      .then((data) => {
        if (cancelled) return
        const value = setLanguagePreference(data.config?.ui?.language || 'auto')
        setPreference(value)
        setSettingsEntry(data.settingsEntry === 'page' ? 'page' : 'none')
        adoptLanguage(detectLanguage(data.config))
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  // "auto" means "whatever the shell is showing", and the shell publishes that as
  // its own locale service. Subscribing here is what makes the tab follow a
  // language change the same instant every other tab does, instead of waiting for
  // a reload. A pinned zh/en ignores it — that is what the person chose.
  useEffect(() => {
    if (!locale?.subscribe) return undefined
    const apply = () => {
      if (preference !== null && preference !== 'auto') return
      const next = languageFromLocale(locale)
      if (next) adoptLanguage(next)
    }
    apply()
    return locale.subscribe(apply)
  }, [locale, preference])

  // "auto" means "whatever the shell is showing", and the shell publishes that as
  // its own locale service. Subscribing here is what makes the tab follow a
  // language change the same instant every other tab does, instead of waiting for
  // a reload. A pinned zh/en ignores it — that is what the person chose.
  useEffect(() => {
    if (!locale?.subscribe) return undefined
    const apply = () => {
      if (preference !== null && preference !== 'auto') return
      const next = languageFromLocale(locale)
      if (next) adoptLanguage(next)
    }
    apply()
    return locale.subscribe(apply)
  }, [locale, preference])

  if (!workspace?.path) {
    return h('div', { style: S.workbench },
      h('p', { style: S.desc }, t('这个会话还没有归属的工作区。先打开一个工作区，再回到剪辑台。')),
    )
  }
  if (opened) {
    return h(ProjectShell, {
      root: workspace.path,
      projectId: opened.id,
      onBack: () => { composerCollapse.setCollapsed(false); setOpened(null) },
      inputActions,
      useInput,
      composerCollapse,
      // The host capability is read once, by the panel; the shell draws the
      // button that uses it. Passing it down keeps one fetch for both.
      settingsEntry,
    })
  }
  return h(ProjectList, {
    root: workspace.path,
    onOpen: setOpened,
    filledId: filled?.id ?? null,
    onPickEntry: pickEntry,
    fillNotice,
  })
}
