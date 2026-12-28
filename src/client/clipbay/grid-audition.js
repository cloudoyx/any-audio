import { h, S, useEffect, useState } from '../ui.js'
import { tr } from './copy.js'
import { usePlayback } from './audio.js'
import { clickMonitor } from './metronome.js'
import { barPosition } from '../../project/music-grid.js'

// Own the audition clock for the lifetime of the open dialog. Never seek,
// unmute or edit the arrangement itself, even when previewing a muted stem.
export function GridAudition({ root, project, choice, grid, volume, position }) {
  const [clicks] = useState(clickMonitor)
  const player = usePlayback(root, project.id, clicks)
  const { item, track } = choice
  const start = item.startSec
  const end = start + item.outSec - item.inSec
  const [from, setFrom] = useState(position >= start && position < end - 0.2 ? position : start)
  useEffect(() => clicks.configure(grid, true, volume), [grid, volume, clicks])
  const toggle = () => {
    if (player.playing) return player.pause()
    player.setProject({ ...project, musicGrid: grid, tracks: [
      { ...track, muted: false, solo: false, items: [{ ...item, muted: false }] },
    ] })
    void player.play(from)
  }
  const now = player.playing ? player.positionSec : from
  const pos = barPosition(grid, now)
  return h('div', { style: { display: 'flex', gap: 9, alignItems: 'center', flexWrap: 'wrap' } },
    h('button', { type: 'button', onClick: toggle, 'data-grid-listen': true, style: S.btn(player.playing ? 'primary' : 'normal') },
      player.playing ? tr('停止试听', 'Stop preview') : tr('▶ 试听片段和节拍', '▶ Preview clip + clicks')),
    h('input', { type: 'range', min: start, max: Math.max(start, end - 0.05), step: 0.01, value: now,
      'aria-label': tr('试听位置', 'Preview position'), style: { flex: 1, minWidth: 75 },
      onChange: e => {
        const next = Number(e.target.value)
        setFrom(next)
        if (player.playing) player.seek(next)
      } }),
    h('span', { style: { fontSize: 12, fontVariantNumeric: 'tabular-nums', minWidth: 92 } },
      now.toFixed(1) + 's · ' + pos.bar + '.' + pos.beat),
    player.error && h('span', { role: 'alert' }, tr('片段试听失败，请检查素材。', 'Could not preview this clip. Check its audio.')))
}
