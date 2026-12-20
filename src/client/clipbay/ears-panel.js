/**
 * 耳朵体检 — a drawer over the clip bay that measures what is on the timeline.
 *
 * Three things keep it out of the editor's way:
 *  - nothing runs until the person asks; opening the drawer measures nothing;
 *  - what it measures is the saved project (the renderer's own output), so the
 *    answer matches the file the Agent and the export both read, and unsaved
 *    edits are called out instead of silently measured;
 *  - a finding is a place, not a verdict: clicking one seeks there and plays a
 *    few seconds, and the panel says plainly that what plays is the clip bay's
 *    current mix — not the saved version, and not a material file.
 *
 * The heavy lifting lives in src/audio/ears-checkup.js (shared with the tool).
 * This file only decides what to send and how to show it.
 */
import { h, useState, useEffect, useRef, Btn, Select, Notice, useSurface } from '../ui.js'
import { api } from '../api.js'
import { t } from '../i18n.js'
import { tr } from './copy.js'

const SCOPES = ['project', 'clip', 'range']

function scopeLabel(scope) {
  if (scope === 'clip') return tr('选中的片段', 'Selected clip')
  if (scope === 'range') return tr('选中时间段的混音', 'The mix in the selected range')
  return tr('整首工程', 'Whole project')
}

function findingRow(finding, { canLocate, dirty, onReplay }) {
  const replay = finding.replay
  const clickable = canLocate && Boolean(replay)
  return h('div', {
    key: finding.id,
    onClick: clickable ? () => onReplay(replay) : undefined,
    title: clickable
      ? tr(
        `点这里在剪辑台定位到 ${replay.fromSec}–${replay.toSec}s 并试听（播放的是剪辑台当前混音）`,
        `Click to jump to ${replay.fromSec}–${replay.toSec}s and listen (plays the clip bay's current mix)`,
      )
      : undefined,
    style: {
      padding: '6px 8px', borderRadius: 6, marginBottom: 4,
      border: '1px solid transparent',
      cursor: clickable ? 'pointer' : 'default',
      background: clickable ? 'rgba(120,140,255,0.07)' : 'transparent',
    },
  },
    h('div', { style: { fontSize: 12, lineHeight: 1.55 } },
      h('span', { style: { fontVariantNumeric: 'tabular-nums', opacity: 0.75, marginRight: 6 } }, `${finding.atSec}s`),
      finding.fact,
    ),
    finding.doubt
      ? h('div', { style: { fontSize: 11, opacity: 0.72, marginTop: 2, lineHeight: 1.5 } }, finding.doubt)
      : null,
    clickable
      ? h('div', { style: { fontSize: 10.5, opacity: 0.6, marginTop: 2 } },
        tr(`试听 ${replay.fromSec}–${replay.toSec}s：播放剪辑台当前混音`, `Listen ${replay.fromSec}–${replay.toSec}s: plays the clip bay's current mix`),
        dirty ? tr('，包含未保存的修改', ', including unsaved edits') : null)
      : replay
        ? h('div', { style: { fontSize: 10.5, opacity: 0.55, marginTop: 2 } },
          tr('这一条不在工程时间轴上（素材/文件），剪辑台无法定位到这里。', 'This one is not on the project timeline, so the clip bay cannot jump there.'))
        : null,
  )
}

function metricLine(label, value) {
  return h('div', { style: { display: 'flex', gap: 8, fontSize: 12, lineHeight: 1.7 } },
    h('span', { style: { opacity: 0.68, minWidth: 74 } }, label),
    h('span', { style: { fontVariantNumeric: 'tabular-nums' } }, value),
  )
}

function comparisonBlock(comparison) {
  if (!comparison) return null
  if (!comparison.comparable) {
    return h('div', { style: { marginTop: 10 } },
      h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 4 } }, tr('版本对照', 'Version comparison')),
      h('div', { style: { fontSize: 11.5, opacity: 0.8, lineHeight: 1.5 } }, comparison.reason),
      ...(comparison.limits ?? []).map((limit, index) => h('div', {
        key: `l${index}`, style: { fontSize: 11, opacity: 0.68, marginTop: 3, lineHeight: 1.5 },
      }, limit)),
    )
  }
  const window = comparison.window
  return h('div', { style: { marginTop: 10 } },
    h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 4 } }, tr('版本对照', 'Version comparison')),
    h('div', { style: { fontSize: 11.5, opacity: 0.8, marginBottom: 2, lineHeight: 1.5 } },
      `${comparison.otherLabel} · ${tr('同一窗口', 'one window')} ${window.seconds}s`),
    h('div', { style: { fontSize: 11, opacity: 0.7, marginBottom: 6, lineHeight: 1.5 } }, comparison.alignment?.note ?? ''),
    h('div', { style: { fontSize: 11, opacity: 0.7, lineHeight: 1.5, marginBottom: 6 } },
      tr(`主版本 ${window.main.fromSec}–${window.main.toSec}s，对照 ${window.other.fromSec}–${window.other.toSec}s`,
        `Main ${window.main.fromSec}–${window.main.toSec}s, compared ${window.other.fromSec}–${window.other.toSec}s`)),
    ...comparison.differences
      .filter((difference) => difference.delta !== null && difference.delta !== undefined)
      .slice(0, 8)
      .map((difference) => h('div', {
        key: difference.name,
        style: { display: 'flex', gap: 8, fontSize: 11.5, lineHeight: 1.7 },
      },
        h('span', { style: { opacity: 0.68, minWidth: 74 } }, difference.name),
        h('span', { style: { fontVariantNumeric: 'tabular-nums' } },
          `${difference.a} → ${difference.b}${difference.unit === 's' ? 's' : ` ${difference.unit}`}（${difference.delta > 0 ? '+' : ''}${difference.delta}）`),
      )),
    comparison.conditions.some((condition) => !condition.same)
      ? h('div', { style: { fontSize: 11, opacity: 0.72, marginTop: 4, lineHeight: 1.5 } },
        tr('不一致的可比条件：', 'Conditions that do not match: '),
        comparison.conditions.filter((condition) => !condition.same).map((condition) => condition.condition).join('、'))
      : null,
    ...(comparison.limits ?? []).slice(0, 3).map((limit, index) => h('div', {
      key: `limit${index}`, style: { fontSize: 11, opacity: 0.62, marginTop: 4, lineHeight: 1.5 },
    }, limit)),
  )
}

export function EarsPanel({ open, onClose, root, projectId, project, materials = [], selection = null, range = null, transport = null, dirty = false }) {
  const surface = useSurface()
  const available = SCOPES.filter((scope) => scope === 'project'
    || (scope === 'clip' && selection?.itemId)
    || (scope === 'range' && range))
  const [scope, setScope] = useState(available.includes('clip') ? 'clip' : available.includes('range') ? 'range' : 'project')
  const [compareMaterial, setCompareMaterial] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState(null)
  const stopTimer = useRef(null)
  const replayToken = useRef(0)
  const runToken = useRef(0)
  const transportRef = useRef(transport)
  const selectionKey = `${selection?.itemId ?? ''}|${range?.fromSec ?? ''}|${range?.toSec ?? ''}|${scope}`

  transportRef.current = transport

  const cancelReplay = () => {
    replayToken.current += 1
    if (stopTimer.current) {
      clearTimeout(stopTimer.current)
      stopTimer.current = null
    }
  }

  useEffect(() => () => {
    cancelReplay()
  }, [])

  // The default scope follows the person's selection; the result does not. A
  // report made for the old selection must not sit under the new one.
  useEffect(() => {
    if (!open) return
    if (!available.includes(scope)) setScope('project')
    else if (available.includes('clip') && scope === 'project' && selection?.itemId) setScope('clip')
    cancelReplay()
    setResult(null)
  }, [open, selectionKey, projectId])

  useEffect(() => {
    if (!open) {
      cancelReplay()
      setResult(null)
    }
  }, [open])

  if (!open) return null

  const run = async () => {
    const token = ++runToken.current
    setBusy(true)
    setError('')
    try {
      const body = { project: projectId }
      if (scope === 'clip' && selection?.itemId) body.clips = [selection.itemId]
      if (scope === 'range' && range) body.range = { startSec: range.fromSec, endSec: range.toSec }
      if (compareMaterial) body.compareMaterial = compareMaterial
      const data = await api(
        `/clipbay/ears/checkup?root=${encodeURIComponent(root)}&project=${encodeURIComponent(projectId)}`,
        { method: 'POST', body },
      )
      if (runToken.current !== token) return
      setResult(data.checkup ?? null)
    } catch (caught) {
      if (runToken.current !== token) return
      setError(caught.message || String(caught))
      setResult(null)
    } finally {
      if (runToken.current === token) setBusy(false)
    }
  }

  const replay = (window) => {
    const transportNow = transportRef.current
    if (!transportNow || !window) return
    cancelReplay()
    const token = replayToken.current
    const wasPlaying = transportNow.playing === true
    transportNow.seek?.(window.fromSec)
    if (!wasPlaying) void transportNow.play?.(window.fromSec, { wrap: false })
    const lengthMs = Math.max(300, (window.toSec - window.fromSec) * 1000) + 120
    stopTimer.current = setTimeout(() => {
      stopTimer.current = null
      if (replayToken.current !== token) return
      const at = transportRef.current?.positionSec
      // The person may have moved on to another part of the song; stopping then
      // would cut their playback, not ours.
      if (typeof at === 'number' && at > window.toSec + 1.5) return
      transportRef.current?.pause?.()
    }, lengthMs)
  }

  const checkup = result
  const canLocate = checkup ? checkup.timeOrigin === 'project' && checkup.origin !== 'material' : false
  const materialOptions = [
    { value: '', label: tr('不对比', 'No comparison') },
    ...materials.map((material) => ({ value: material.id, label: material.label || material.file || material.id })),
  ]

  return h('div', { style: { position: 'absolute', inset: 0, zIndex: 56, display: 'flex', justifyContent: 'flex-end' } },
    h('div', { onClick: onClose, style: { position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.24)' } }),
    h('div', {
      style: {
        position: 'relative', width: 'min(460px, 92vw)', alignSelf: 'stretch', overflow: 'auto',
        background: surface, borderLeft: '1px solid rgba(127,127,127,0.28)', padding: '14px 18px 26px',
        boxSizing: 'border-box', boxShadow: '-8px 0 24px rgba(0,0,0,0.16)',
      },
    },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 } },
        h('span', { style: { fontSize: 15, fontWeight: 650 } }, tr('耳朵体检', 'Sound check')),
        h('span', { style: { flex: 1 } }),
        h(Btn, { onClick: onClose }, t('关闭')),
      ),
      h('div', { style: { fontSize: 11.5, opacity: 0.72, lineHeight: 1.6, marginBottom: 10 } },
        tr('测响度、峰值、静音、尖峰和左右声道。分析的是已保存的工程，不会改动工程。',
          'Measures loudness, peaks, silence, spikes and channels. It reads the saved project and never edits it.'),
      ),
      dirty
        ? h(Notice, null, tr('这里还有没保存的修改：体检分析的是上次保存的版本；下面点疑点试听时，播的是剪辑台现在的混音（含未保存修改）。',
          'There are unsaved edits: the check measures the last saved version, while clicking a finding plays the clip bay as it is now, unsaved edits included.'))
        : null,
      h('div', { style: { display: 'flex', gap: 6, marginBottom: 10, flexWrap: 'wrap' } },
        available.map((option) => h(Btn, {
          key: option,
          onClick: () => { setScope(option); setResult(null); cancelReplay() },
          kind: scope === option ? 'primary' : undefined,
          title: option === 'clip'
            ? tr('只测量选中的这个片段（按它的裁剪、增益、效果），时间是它在工程里的位置', 'Measure only the selected clip with its own trim, gain and effects, timed by its place in the project')
            : option === 'range'
              ? tr('测量选中时间段里能听到的混音（不是只测画选区的那一轨）', 'Measure the mix heard in the selected range, not only the track the range was drawn on')
              : tr('测量整条时间轴', 'Measure the whole timeline'),
        }, scopeLabel(option))),
      ),
      materials.length
        ? h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 } },
          h('span', { style: { fontSize: 12, opacity: 0.8, whiteSpace: 'nowrap' } }, tr('对照', 'Compare with')),
          h('div', { style: { flex: 1, minWidth: 0 } },
            h(Select, { value: compareMaterial, onChange: (value) => { setCompareMaterial(value); setResult(null) }, options: materialOptions })),
        )
        : null,
      h(Btn, { kind: 'primary', onClick: () => void run(), disabled: busy }, busy
        ? tr('正在渲染并测量…', 'Rendering and measuring…')
        : tr('开始体检', 'Run the check')),
      error ? h('div', { style: { marginTop: 10 } }, h(Notice, { tone: 'error' }, error)) : null,
      checkup
        ? h('div', { style: { marginTop: 14 } },
          h('div', { style: { fontSize: 12, fontWeight: 600, marginBottom: 6 } }, checkup.label),
          metricLine(tr('积分响度', 'Integrated'), `${checkup.loudness.integratedLufs ?? '—'} LUFS`),
          metricLine(tr('真峰值', 'True peak'), `${checkup.peaks.truePeakDb ?? '—'} dBTP`),
          metricLine(tr('采样峰值', 'Sample peak'), `${checkup.peaks.samplePeakDb ?? '—'} dBFS`),
          metricLine(tr('RMS（参考）', 'RMS (reference)'), `${checkup.rmsDb ?? '—'} dBFS`),
          metricLine(tr('左右差', 'L/R'), `${checkup.balance?.balanceDb ?? '—'} dB`),
          metricLine(tr('静音', 'Silence'), `${checkup.silence.count} · ${checkup.silence.seconds}s`),
          metricLine(tr('分析范围', 'Range'), `${checkup.range.fromSec}–${checkup.range.toSec}s · ${checkup.timeOriginLabel}`),
          checkup.origin !== 'project'
            ? h('div', { style: { fontSize: 11, opacity: 0.7, marginTop: 4, lineHeight: 1.5 } },
              tr('这次测的不是工程时间轴上的混音，疑点时间只在它自己的时间轴上有意义。',
                'This measured something other than the project mix, so finding times belong to that source\'s own clock.'))
            : null,
          checkup.reused
            ? h('div', { style: { fontSize: 11, opacity: 0.7, marginTop: 4 } },
              tr('这次请求和上次完全一致，直接用了存下的体检结果。', 'This request was identical to the stored one, so the saved result answered it.'))
            : null,
          h('div', { style: { marginTop: 10, marginBottom: 4, fontSize: 12, fontWeight: 600 } }, tr('值得复听的位置', 'Worth a re-listen')),
          checkup.findings.length
            ? checkup.findings.map((finding) => findingRow(finding, { canLocate, dirty, onReplay: replay }))
            : h('div', { style: { fontSize: 12, opacity: 0.72 } }, tr('没有发现已知异常。', 'No known anomaly found.')),
          comparisonBlock(checkup.comparison),
          (checkup.warnings ?? []).map((warning, index) => h('div', {
            key: `w${index}`, style: { fontSize: 11, opacity: 0.72, marginTop: 4, lineHeight: 1.5 },
          }, warning)),
          checkup.report
            ? h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 10, wordBreak: 'break-all' } },
              tr('完整报告：', 'Full report: '), checkup.report)
            : null,
          h('div', { style: { fontSize: 11, opacity: 0.6, marginTop: 6, lineHeight: 1.5 } },
            tr('想让 Agent 继续追查，把这份报告的路径发给它，或直接说「看看这段为什么发硬」。',
              'To have the Agent dig further, send it the report path or describe what you hear.')),
        )
        : null,
    ),
  )
}

/** The title-row trigger. It opens the drawer and measures nothing by itself. */
export function EarsButton({ onClick }) {
  return h(Btn, {
    onClick,
    title: tr('测量响度、峰值、静音和声道，并列出值得复听的位置', 'Measure loudness, peaks, silence and channels, and list places worth a re-listen'),
    style: { padding: '4px 10px' },
  }, tr('体检', 'Check'))
}
