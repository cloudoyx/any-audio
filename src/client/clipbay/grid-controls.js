import { h, S, C, useRef, useState } from '../ui.js'
import { tr } from './copy.js'
import { DEFAULT_GRID, DIVISIONS, METERS, barPosition, gridFromAnalysis, timing, validGrid } from '../../project/music-grid.js'

export function useMonitorSettings() {
  const [monitor, setMonitor] = useState({ enabled: false, volume: 0.55 })
  return { monitor, setMonitor }
}

export function GridControls({ grid, onChange, position, settings }) {
  const { monitor, setMonitor } = settings
  const dialog = useRef(null)
  const [draft, setDraft] = useState(DEFAULT_GRID)
  const [notice, setNotice] = useState('')
  const [shown, setShown] = useState(false)
  const originalVolume = useRef(0)
  const candidate = { ...draft, bpm: Number(draft.bpm), offsetSec: draft.offsetSec === '' ? NaN : Number(draft.offsetSec) }
  const valid = validGrid(candidate)
  const pos = grid && barPosition(grid, position)
  const edit = (key, value) => setDraft(prev => ({ ...prev, [key]: value }))
  const open = () => {
    setNotice('')
    originalVolume.current = monitor.volume
    setShown(true)
    setDraft(grid ?? DEFAULT_GRID)
    dialog.current.showModal()
  }
  const close = () => dialog.current.close()
  const cancel = () => { setMonitor({ ...monitor, volume: originalVolume.current }); close() }
  const button = (label, action, active, props = {}) => h('button', {
    type: 'button', onClick: action, style: { ...S.btn(active ? 'primary' : 'normal'), whiteSpace: 'nowrap', padding: '3px 7px' },
    ...props,
  }, label)
  const control = (key, label, options, props = {}) => h('label', {
    style: { display: 'grid', gap: 5, fontSize: 12, minWidth: 0 },
  }, label, h(options ? 'select' : 'input', {
    'data-grid-field': key, value: draft[key], style: { ...S.input, background: 'Canvas', color: 'CanvasText', height: 32 },
    onChange: e => edit(key, e.target.value), ...props,
  }, options?.map(([value, title]) => h('option', { key: value, value }, title))))
  const importAnalysis = async event => {
    const file = event.target.files?.[0]
    if (!file) return
    event.target.value = ''
    try {
      if (file.size > 32 * 1024 * 1024) throw new Error()
      const input = JSON.parse(await file.text())
      const next = gridFromAnalysis(input, candidate)
      if (!next) throw new Error()
      setDraft(next)
      const data = input.music ?? input
      const uncertain = !(data.meter?.identified ?? data.meterIdentified) || data.tempo?.ambiguous || data.tempoAmbiguous
      setNotice(uncertain ? tr('拍号或速度尚未确认，请先对照原音核实。', 'Tempo or meter is uncertain. Check against the recording first.')
        : tr('已填入分析建议，请核对拍号与第一小节起点后应用。', 'Check the suggested meter and bar origin before applying.'))
    } catch {
      setNotice(tr('请选含速度、拍号和小节起点的耳朵 music.json 文件（不超过 32 MB）。', 'Choose an Ears music.json with tempo, meter and bars (up to 32 MB).'))
    }
  }
  const gridName = tr('节拍网格', 'Beat grid')
  const clickName = tr('节拍器', 'Metronome')
  const row = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }
  return h('div', { style: { ...row, gap: 4 }, 'data-music-tools': true },
    button(grid ? grid.bpm + ' · ' + grid.meter : gridName, open, false,
      { 'aria-label': gridName, title: gridName, 'data-grid-open': true }),
    grid && grid.display !== 'time' && h('span', {
      style: { fontSize: 12, fontVariantNumeric: 'tabular-nums', minWidth: 34, textAlign: 'center', color: C.accent },
      title: tr('小节 · 拍', 'Bar · Beat'), 'data-bar-clock': true,
    }, pos.bar + '.' + pos.beat),
    grid && button((grid.snap ? '✓ ' : '') + tr('吸附', 'Snap'), () => onChange({ ...grid, snap: !grid.snap }),
      grid.snap, { 'aria-pressed': grid.snap, 'data-grid-snap': true, title: grid.division }),
    grid && button(clickName, () => setMonitor({ ...monitor, enabled: !monitor.enabled }), monitor.enabled,
      { 'aria-pressed': monitor.enabled, 'data-metronome': true, title: tr('仅试听，音量在节拍网格中设置', 'Monitor only. Adjust volume in Beat grid.') }),
    h('dialog', {
      ref: dialog, 'data-grid-dialog': true, 'aria-label': gridName,
      onClose: () => setShown(false), onCancel: cancel,
      style: { border: '1px solid ' + C.border, borderRadius: 14, boxShadow: '0 16px 64px #0005', padding: 20,
        width: 'min(380px, 85vw)', maxHeight: '85vh', background: 'Canvas', color: 'CanvasText', colorScheme: 'light dark' },
      onKeyDown: e => e.stopPropagation(), onClick: e => e.stopPropagation(),
    }, shown && h('form', {
      style: { display: 'grid', gap: 14 },
      onSubmit: e => { e.preventDefault(); if (valid) { onChange(candidate); close() } },
    },
      h('div', { style: { ...row, justifyContent: 'space-between' } },
        h('strong', { style: { fontSize: 16 } }, gridName),
        h('span', { style: { fontSize: 12, opacity: 0.75 } }, valid ? timing(candidate).bar.toFixed(3) + tr(' 秒 / 小节', ' s / bar') : '—')),
      h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 } },
        control('bpm', tr('速度 · 四分音符 BPM', 'Tempo · quarter BPM'), null, { type: 'number', min: 20, max: 400, step: 'any', required: true }),
        control('meter', tr('拍号', 'Meter'), METERS.map(m => [m, m])),
        control('display', tr('标尺', 'Ruler'), [['time', tr('时间', 'Time')], ['bars', tr('小节', 'Bars')], ['both', tr('时间 + 小节', 'Time + bars')]]),
        control('division', tr('网格精度', 'Grid division'), DIVISIONS.map(d => [d, d === 'bar' ? tr('整小节', 'Bar') : d.replace('T', tr(' 三连音', ' triplet'))])),
        control('offsetSec', tr('第一小节起点（秒）', 'Bar 1 start (s)'), null, { type: 'number', min: 0, max: 900, step: 'any', required: true }),
        h('div', { style: { alignSelf: 'end' } }, button(tr('取播放头位置', 'Use playhead'), () => edit('offsetSec', +position.toFixed(6))))),
      h('div', { style: row },
        h('label', null, h('input', { type: 'checkbox', checked: draft.snap, onChange: e => edit('snap', e.target.checked) }), tr('吸附到网格', 'Snap to grid')),
        h('label', { style: { ...S.btn(), cursor: 'pointer', marginLeft: 'auto' } }, tr('导入耳朵分析', 'Import Ears analysis'),
          h('input', { type: 'file', accept: '.json', onChange: importAnalysis, hidden: true }))),
      notice && h('div', { role: 'status', style: { fontSize: 12 } }, notice),
      h('label', { style: row }, tr('节拍器音量', 'Click volume'),
        h('input', { type: 'range', min: 0, max: 100, value: Math.round(monitor.volume * 100),
          style: { flex: 1, accentColor: C.accent }, onChange: e => setMonitor({ ...monitor, volume: Number(e.target.value) / 100 }) }),
        Math.round(monitor.volume * 100) + '%'),
      h('div', { style: { fontSize: 12, opacity: 0.8 } },
        tr('只调整标尺和吸附，不移动或变速。节拍器仅供试听。', 'Grid changes never move or stretch clips. Clicks are for monitoring only.')),
      h('div', { style: { ...row, justifyContent: 'end' } },
        grid && button(tr('移除网格', 'Remove grid'), () => { onChange(null); setMonitor({ ...monitor, enabled: false }); close() }, false, { style: { ...S.btn(), marginRight: 'auto' } }),
        button(tr('取消', 'Cancel'), cancel),
        h('button', { type: 'submit', disabled: !valid, style: S.btn('primary', !valid) }, tr('应用', 'Apply'))),
    )))
}
