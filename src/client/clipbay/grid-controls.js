import { h, S, C, useRef, useState } from '../ui.js'
import { tr } from './copy.js'
import { DEFAULT_GRID, DIVISIONS, METERS, barPosition, placedGrid, timing, validGrid } from '../../project/music-grid.js'
import { api } from '../api.js'
import { chainPitch } from './fx-nodes.js'
import { GridAudition } from './grid-audition.js'

export function useMonitorSettings() {
  const [monitor, setMonitor] = useState({ enabled: false, volume: 0.55 })
  return { monitor, setMonitor }
}

export function GridControls({ grid, onChange, position, settings, root, project, materials, selectedId, pause }) {
  const { monitor, setMonitor } = settings
  const dialog = useRef(null)
  const [draft, setDraft] = useState(DEFAULT_GRID)
  const [notice, setNotice] = useState('')
  const [shown, setShown] = useState(false)
  const [picked, setPicked] = useState('')
  const [busy, setBusy] = useState('')
  const [failed, setFailed] = useState(false)
  const request = useRef(0)
  const choices = (shown ? project?.tracks ?? [] : []).flatMap(track => (track.items ?? []).map(item => {
    const mat = materials?.find(m => m.id === item.material)
    return { track, item, hasScore: mat?.source?.tool === 'anyaudio_music' && !!mat.source.snapshot,
      name: track.name + ' · ' + (item.label || mat?.source?.label || item.material) + ' · ' + item.startSec.toFixed(2) + 's' }
  }))
  const choice = choices.find(c => c.item.id === picked) ?? choices.find(c => c.hasScore) ??
    choices.find(c => c.track.category === 'music') ?? choices[0]
  const originalVolume = useRef(0)
  const candidate = { ...draft, bpm: Number(draft.bpm), offsetSec: draft.offsetSec === '' ? NaN : Number(draft.offsetSec) }
  const valid = validGrid(candidate) && !busy && !failed
  const pos = grid && barPosition(grid, position)
  const manual = () => {
    request.current++
    setBusy('')
    setFailed(false)
    setNotice(tr('手动设置 · 根据歌曲填写速度和拍号，试听后再应用。', 'Manual · Enter the song tempo and meter, then preview.'))
  }
  const edit = (key, value) => {
    if (['bpm','meter','offsetSec'].includes(key)) manual()
    setDraft(prev => ({ ...prev, [key]: value }))
  }
  const open = () => {
    pause?.()
    setPicked(selectedId || '')
    setFailed(false)
    setBusy('')
    setNotice('')
    originalVolume.current = monitor.volume
    setShown(true)
    setDraft(grid ?? DEFAULT_GRID)
    dialog.current.showModal()
  }
  const close = () => { request.current++; setShown(false); dialog.current.close() }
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
  const loadGrid = async source => {
    const id = ++request.current
    setBusy(source)
    setNotice('')
    setFailed(false)
    try {
      const read = source => api('/clipbay/grid?root=' + encodeURIComponent(root) + '&project=' + encodeURIComponent(project.id),
        { method: 'POST', body: { source, materialId: choice.item.material } })
      const [result, reference] = await Promise.all([read(source),
        source === 'audio' && choice.hasScore ? read('score').catch(() => null) : null])
      if (id !== request.current) return
      const { item } = choice
      const next = validGrid(result.grid) && placedGrid(result.grid, item, chainPitch(item.fx).factor)
      if (!next) {
        const reasons = {
          noScore: tr('没有可读取的原始乐谱。可改用音频分析。', 'No original score. Try audio analysis.'),
          irregular: tr('乐谱中没有足够稳定的节奏。请手动设置或分析音频。', 'No regular pulse in the score. Try manual or audio.'),
          disabled: tr('耳朵已关闭，可在设置的工具开关中开启。', 'Enable Ears in the tool settings.'),
          noModel: tr('无法分析节拍。请检查 AnyAudio 设置中「耳朵」的节拍模型。', 'Check the beat model in AnyAudio → Ears settings.'),
          noBeats: tr('未找到稳定的速度、拍号或完整小节。请换一段伴奏或手动设置。', 'No usable beat grid. Try an accompaniment or set it manually.'),
        }
        throw new Error(result.reason || 'outOfRange', { cause: reasons[result.reason] })
      }
      const { bpm, meter, offsetSec } = next
      setDraft(prev => ({ ...prev, bpm, meter, offsetSec }))
      const label = result.source === 'score' ? tr('乐谱记录', 'From score')
        : result.source === 'estimate' ? tr('乐谱推算', 'Estimated from notes')
        : result.reused ? tr('已有音频分析', 'Saved analysis') : tr('音频分析', 'Audio analysis')
      const hint = result.source === 'score' ? tr('已按片段位置换算。', 'Aligned to the clip.')
        : result.uncertain ? tr('拍号或速度不确定，请核对第一拍。', 'Uncertain tempo or meter. Check the downbeat.')
        : tr('仅为估计，请试听首尾确认。', 'Estimate only. Check the beginning and end.')
      const ref = validGrid(reference?.grid) && placedGrid(reference.grid, item, chainPitch(item.fx).factor)
      const differs = ref && (Math.abs(ref.bpm - bpm) > 0.1 || ref.meter !== meter || Math.abs(ref.offsetSec - offsetSec) > 0.05)
      const comparison = differs ? tr(
        '与乐谱不一致。乐谱' + (reference.source === 'score' ? '记录' : '推算') + '为 ' + ref.bpm + ' BPM · ' + ref.meter + ' · ' + ref.offsetSec + ' 秒。可点「从乐谱读取」对比试听。',
        'Score differs (' + ref.bpm + ' BPM · ' + ref.meter + ' · ' + ref.offsetSec + 's). Choose Read score to compare.') : ''
      setNotice(label + ' · ' + bpm + ' BPM · ' + meter + ' · ' + offsetSec + 's　' + (comparison || hint))
    } catch (error) {
      if (id !== request.current) return
      setFailed(true)
      setNotice((typeof error.cause === 'string' ? error.cause : tr('未能取得节拍，请检查素材或手动设置。', 'Could not get the grid. Check the clip or set it manually.')) +
        tr(' 当前参数未更新。', ' Values unchanged.'))
    } finally {
      if (id === request.current) setBusy('')
    }
  }
  const gridName = tr('节拍网格', 'Beat grid')
  const clickName = tr('节拍器', 'Metronome')
  const row = { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }
  return h('div', { style: { ...row, gap: 4 }, 'data-music-tools': true },
    button(grid ? grid.bpm + ' · ' + grid.meter : gridName, open, false,
      { 'aria-label': gridName, title: gridName + tr(' · 点击设置速度、拍号和小节起点', ' · Set tempo, meter and bar origin'), 'data-grid-open': true }),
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
      onCancel: cancel,
      style: { border: '1px solid ' + C.border, borderRadius: 14, boxShadow: '0 16px 64px #0005', padding: 20,
        width: 'min(506px, 85vw)', maxHeight: '84vh', overflowY: 'auto', background: 'Canvas', color: 'CanvasText', colorScheme: 'light dark' },
      onKeyDown: e => e.stopPropagation(), onClick: e => e.stopPropagation(),
    }, shown && h('form', {
      style: { display: 'grid', gap: 11, fontSize: 13 },
      onSubmit: e => { e.preventDefault(); if (valid) { onChange(candidate); close() } },
    },
      h('div', { style: { ...row, justifyContent: 'space-between' } },
        h('strong', { style: { fontSize: 16 } }, gridName),
        h('span', { style: { fontSize: 12, opacity: 0.75 } }, valid ? timing(candidate).bar.toFixed(3) + tr(' 秒 / 小节', ' s / bar') : '—')),
      choice && h('div', { style: { display: 'grid', gap: 8, padding: 11, background: 'color-mix(in srgb, currentColor 5%, transparent)', borderRadius: 9 } },
        h('label', { style: { ...row, flexWrap: 'nowrap' } }, tr('参考片段', 'Clip'),
          h('select', { 'data-grid-clip': true, value: choice.item.id, style: { ...S.input, minWidth: 0, flex: 1, height: 30, color: 'CanvasText', background: 'Canvas' },
            onChange: e => {
              request.current++
              setPicked(e.target.value)
              setBusy('')
              setFailed(true)
              setNotice(tr('已切换片段。请重新读取、分析或选择手动设置。', 'Clip changed. Read, analyse or choose manual.'))
            } }, choices.map(c => h('option', { key: c.item.id, value: c.item.id }, c.name)))),
        h('div', { style: row },
          choice.hasScore && button(tr('从乐谱读取', 'Read score'), () => loadGrid('score'), true,
            { disabled: !!busy, 'data-grid-score': true }),
          button(tr('分析当前音频', 'Analyse audio'), () => loadGrid('audio'), !choice.hasScore,
            { disabled: !!busy, 'data-grid-analyse': true }),
          button(tr('手动设置', 'Manual'), manual, false, { 'data-grid-manual': true })),
        h('div', { role: failed ? 'alert' : 'status', style: { fontSize: 12, lineHeight: 1.55, color: failed ? 'light-dark(#a12114,#ffad97)' : 'inherit' } },
          busy ? (busy === 'score' ? tr('正在读取乐谱…', 'Reading score…') : tr('正在查找已有结果或分析节拍…', 'Checking saved results or analysing beats…'))
          : notice || (choice.hasScore
            ? tr('推荐先从乐谱读取。未记录速度时，会根据音符推算。', 'Start with the score. Missing tempo is estimated from note timing.')
            : tr('优先选节奏清晰的伴奏。分析会复用已有结果，也可直接填写。', 'Choose a rhythmic backing track. Reuses matching analysis. You can also enter values.')))),
      !grid && !notice && !busy && h('small', null, tr('120 BPM 和 4/4 是默认值，尚未分析。', '120 BPM and 4/4 are defaults, not measured.')),
      h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 } },
        control('bpm', tr('速度 · 每分钟四分音符数 (BPM)', 'Tempo · quarter BPM'), null, { type: 'number', min: 20, max: 400, step: 'any', required: true }),
        control('meter', tr('拍号', 'Meter'), METERS.map(m => [m, m])),
        control('display', tr('标尺', 'Ruler'), [['time', tr('时间', 'Time')], ['bars', tr('小节', 'Bars')], ['both', tr('时间 + 小节', 'Time + bars')]]),
        control('division', tr('网格精度', 'Grid division'), DIVISIONS.map(d => [d, d === 'bar' ? tr('整小节', 'Bar') : d.replace('T', tr(' 三连音', ' triplet'))])),
        control('offsetSec', tr('第一小节起点（秒）', 'Bar 1 start (s)'), null, { type: 'number', min: 0, max: 900, step: 'any', required: true }),
        h('div', { style: { alignSelf: 'end' } }, button(tr('取播放头位置', 'Use playhead'), () => edit('offsetSec', +position.toFixed(6))))),
      h('div', { style: { fontSize: 12, opacity: 0.8 } },
        tr('拍号决定每小节有几拍。把起点对准第一个完整小节的强拍，前奏可留在它之前。', 'Meter groups beats. Set bar 1 on the first full downbeat, after any pickup.')),
      h('div', { style: row },
        h('label', null, h('input', { type: 'checkbox', checked: draft.snap, onChange: e => edit('snap', e.target.checked) }), tr('吸附到网格', 'Snap to grid')),
        h('small', null, tr('按网格精度对齐拖动和裁剪', 'Align moves and trims to the selected division'))),
      !validGrid(candidate) && h('div', { role: 'alert' }, tr('速度应为 20–400 BPM，起点为 0–900 秒。', 'Use 20–400 BPM and a start of 0–900 seconds.')),
      choice && valid && h(GridAudition, { key: choice.item.id, root, project, choice, grid: candidate, volume: monitor.volume, position }),
      h('label', { style: row }, tr('节拍器音量', 'Click volume'),
        h('input', { type: 'range', min: 0, max: 100, value: Math.round(monitor.volume * 100),
          style: { flex: 1, accentColor: C.accent }, onChange: e => setMonitor({ ...monitor, volume: Number(e.target.value) / 100 }) }),
        Math.round(monitor.volume * 100) + '%'),
      h('div', { style: { fontSize: 12, opacity: 0.84, lineHeight: 1.55 } },
        tr('越听越偏，调速度。始终差一点，调起点。强拍不对，检查拍号和起点。', 'Drifting? Adjust tempo. Constant gap? Adjust bar 1. Wrong accents? Check meter and bar 1.'),
        h('br'), tr('只调整网格，不移动或变速。节拍声不会导出。', 'Grid changes never move or stretch clips. Clicks are not exported.')),
      h('div', { style: { ...row, justifyContent: 'end' } },
        grid && button(tr('移除网格', 'Remove grid'), () => { onChange(null); setMonitor({ ...monitor, enabled: false }); close() }, false, { style: { ...S.btn(), marginRight: 'auto' } }),
        button(tr('取消', 'Cancel'), cancel),
        h('button', { type: 'submit', disabled: !valid, style: S.btn('primary', !valid) }, tr('应用', 'Apply'))),
    )))
}
