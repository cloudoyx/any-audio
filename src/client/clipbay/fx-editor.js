/**
 * The effect-chain editor (improvement plan 02, I-07).
 *
 * One component for all three levels, because a chain is a chain: a clip, a
 * track and the bus differ in where the audio goes, not in how a compressor is
 * described. The caller says which level it is editing and gets a whole chain
 * back; the mutators in `edit.js` replace it as one unit, so history reads
 * "set the track chain" rather than three separate inserts.
 *
 * What it deliberately does not do: preview a change by itself. Every edit goes
 * through the same `onChange` the faders use, which means it reaches the live
 * graph the moment it is applied — an effect you cannot hear while you turn it
 * is an effect you will get wrong.
 */
import { h, S, Btn, Slider, Switch, C, Select, useState } from '../ui.js'
import { t } from '../i18n.js'
import { FX_TYPES, MAX_EQ_BANDS, defaultFx, resolveFx } from '../../audio/fx.js'

/**
 * Every number an effect can carry, with the bounds the project validator
 * enforces (`FX_RANGES`/`EQ_RANGE` in `src/project/schema.js`).
 *
 * This is a copy, and a copy is a liability — which is why
 * `test/clipbay-fx-editor.mjs` feeds the exact min and max of every row through
 * `validateProject` and fails if the validator refuses either one. The editor is
 * not allowed to offer a number the save would then reject.
 */
export const FX_FIELD_RANGES = {
  eq: { freqHz: [20, 20000], gainDb: [-24, 24], q: [0.1, 18] },
  compressor: {
    thresholdDb: [-60, 0], ratio: [1, 20], attackSec: [0.001, 1],
    releaseSec: [0.01, 2], kneeDb: [0, 40], makeupDb: [-24, 24],
  },
  limiter: { ceilingDb: [-12, 0], releaseSec: [0.01, 2] },
  reverb: { roomSize: [0, 1], damping: [0, 1], wet: [0, 1], dry: [0, 1], width: [0, 1] },
  delay: { timeSec: [0.01, 2], feedback: [0, 0.95], wet: [0, 1], dry: [0, 1] },
  duck: { targetDb: [-40, 0], thresholdDb: [-60, 0], attackSec: [0.001, 1], releaseSec: [0.01, 2] },
  pitch: { rate: [0.25, 4], pitchSemitones: [-12, 12] },
}

/** The bounds of one effect field, or null when the field carries no bound. */
export function fieldRange(type, field) {
  return FX_FIELD_RANGES[type]?.[field] ?? null
}

/**
 * What a keystroke means, before anything reaches the project.
 *
 * The person is allowed to empty a box, type a lone minus or close a decimal
 * while they are typing — a field that rewrites itself mid-word is worse than
 * one that waits. So this returns a verdict and never a number to store unless
 * the text is a usable value inside `range`:
 *
 *   blank   the box is empty (allowed while typing, never committed)
 *   invalid it is not a number yet (same)
 *   range   it is a number, but the validator would refuse it
 *   ok      commit `value`
 *
 * The reason this exists at all: typing 0 or 5 into 速率 (or clearing it) used
 * to be committed as-is, the project then failed `validateProject`, and every
 * save and draft write came back as an error while the panel kept the bad value.
 */
export function readFieldNumber(raw, range) {
  const text = String(raw ?? '').trim()
  if (text === '') return { kind: 'blank', value: null }
  const number = Number(text)
  if (!Number.isFinite(number)) return { kind: 'invalid', value: null }
  if (!range) return { kind: 'ok', value: number }
  const [min, max] = range
  if (number < min || number > max) return { kind: 'range', value: null, min, max }
  return { kind: 'ok', value: number }
}

/** The line shown after a rejected box is put back to the value in use. */
export function fieldFallbackNote(range, committed) {
  if (!range) return t('已恢复为 {0}', committed)
  return t('需在 {0}–{1}，已恢复为 {2}', range[0], range[1], committed)
}

/** A number as the box should show it: no exponents, no trailing noise. */
export function formatFieldNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? String(number) : ''
}

/**
 * One bounded number box.
 *
 * While it has focus the box keeps exactly what was typed; only a usable value
 * is handed to `onValue`. On blur (or Enter, which blurs) anything else is
 * replaced by the value in use and a line says why — so an out-of-range keystroke
 * can no longer leave the project in a state the validator refuses.
 */
function NumericField({ type, field, label, value, step, onValue }) {
  const range = fieldRange(type, field)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [note, setNote] = useState('')
  const verdict = editing ? readFieldNumber(draft, range) : { kind: 'ok' }
  const rejected = verdict.kind === 'blank' || verdict.kind === 'invalid' || verdict.kind === 'range'
  const shown = editing ? draft : formatFieldNumber(value)
  const title = range ? `${range[0]} – ${range[1]}（步进 ${step || '0.1'}）` : undefined

  const commit = (text) => {
    const result = readFieldNumber(text, range)
    if (result.kind === 'ok') {
      onValue(result.value)
      return true
    }
    return false
  }

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 } },
    h('span', { style: { fontSize: 9, color: C.muted, whiteSpace: 'nowrap' } }, label),
    h('input', {
      // A text box, not `type="number"`: the browser sanitises an unfinished
      // entry ("1.", "-", "") to an empty value, so a controlled number input
      // cannot keep what the person is in the middle of typing. This one keeps
      // the text and leaves the verdict to `readFieldNumber`, which is the only
      // place that decides whether a number may reach the project.
      type: 'text',
      inputMode: 'decimal',
      value: shown,
      title,
      onFocus: () => {
        setEditing(true)
        setDraft(formatFieldNumber(value))
        setNote('')
      },
      onChange: (event) => {
        const text = event.target.value
        setDraft(text)
        if (commit(text)) setNote('')
      },
      onBlur: () => {
        const result = readFieldNumber(draft, range)
        setEditing(false)
        if (result.kind === 'ok') {
          // Already committed on the keystroke that produced it; a second write
          // here would add an undo step for nothing.
          if (result.value !== Number(value)) onValue(result.value)
          setNote('')
          return
        }
        setNote(fieldFallbackNote(range, formatFieldNumber(value)))
      },
      onKeyDown: (event) => {
        if (event.key === 'Enter') event.currentTarget.blur()
      },
      style: {
        ...S.input,
        ...cellInput,
        ...(rejected && editing ? { borderColor: C.bad } : {}),
      },
    }),
    note
      ? h('span', { style: { fontSize: 9, color: C.warn, whiteSpace: 'normal', lineHeight: 1.3 } }, note)
      : null,
  )
}

const FX_LABELS = {
  eq: 'EQ',
  compressor: '压缩',
  limiter: '限幅',
  reverb: '混响',
  delay: '延迟',
  duck: '侧链',
  pitch: '变速变调',
}

const FX_HINTS = {
  eq: '按频段加减；六段够用',
  compressor: '超过阈值就压，人声更贴',
  limiter: '封顶，保证不削波',
  reverb: '空间感；与导出一致',
  delay: '回声；反馈决定衰减',
  duck: '旁白出现时压低这条',
  pitch: '变速/变调；与导出一致',
}

const cellInput = { padding: '2px 5px', fontSize: 11, height: 22 }
const tinyBtn = { padding: '1px 5px', fontSize: 10, lineHeight: 1.3 }

function field(label, control) {
  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 } },
    h('span', { style: { fontSize: 9, color: C.muted, whiteSpace: 'nowrap' } }, label),
    control,
  )
}

function numberField(type, field, label, value, onValue, { step = '0.1' } = {}) {
  return h(NumericField, { type, field, label, value, step, onValue })
}

function sliderField(label, value, onChange, { min = 0, max = 1, step = 0.01 } = {}) {
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 } },
    h('span', { style: { ...S.mono, fontSize: 9, minWidth: 54, color: C.muted } }, `${label} ${Number(value).toFixed(2)}`),
    h(Slider, { min, max, step, value, onChange, title: label }),
  )
}

/** One effect's parameters, laid out compactly enough for a 220px column. */
function FxParams({ fx, onChange, tracks }) {
  const set = (patch) => onChange({ ...fx, ...patch })
  switch (fx.type) {
    case 'eq': {
      const bands = fx.bands ?? []
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
        ...bands.map((band, index) => h('div', { key: index, style: { display: 'grid', gridTemplateColumns: '58px 1fr 1fr 1fr 16px', gap: 2, alignItems: 'end' } },
          field(t('类型'), h(Select, {
            value: band.type,
            options: [
              { value: 'peaking', label: t('峰值') },
              { value: 'lowshelf', label: t('低架') },
              { value: 'highshelf', label: t('高架') },
            ],
            onChange: (type) => {
              const next = bands.slice()
              next[index] = { ...band, type }
              set({ bands: next })
            },
          })),
          numberField('eq', 'freqHz', 'Hz', band.freqHz, (freqHz) => {
            const next = bands.slice()
            next[index] = { ...band, freqHz }
            set({ bands: next })
          }, { step: '10' }),
          numberField('eq', 'gainDb', 'dB', band.gainDb, (gainDb) => {
            const next = bands.slice()
            next[index] = { ...band, gainDb }
            set({ bands: next })
          }, { step: '0.5' }),
          numberField('eq', 'q', 'Q', band.q, (q) => {
            const next = bands.slice()
            next[index] = { ...band, q }
            set({ bands: next })
          }, { step: '0.1' }),
          h(Btn, {
            onClick: () => set({ bands: bands.filter((_, i) => i !== index) }),
            title: t('删除这段'),
            style: tinyBtn,
          }, '✕'),
        )),
        bands.length < MAX_EQ_BANDS
          ? h(Btn, {
            onClick: () => set({ bands: [...bands, { type: 'peaking', freqHz: 1000, gainDb: 0, q: 1 }] }),
            style: tinyBtn,
          }, t('+ 频段'))
          : null,
      )
    }
    case 'compressor':
      return h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 3 } },
        numberField('compressor', 'thresholdDb', t('阈值 dB'), fx.thresholdDb, (thresholdDb) => set({ thresholdDb }), { step: '1' }),
        numberField('compressor', 'ratio', t('比率'), fx.ratio, (ratio) => set({ ratio }), { step: '0.5' }),
        numberField('compressor', 'makeupDb', t('增益 dB'), fx.makeupDb, (makeupDb) => set({ makeupDb }), { step: '0.5' }),
        numberField('compressor', 'attackSec', t('起音 s'), fx.attackSec, (attackSec) => set({ attackSec }), { step: '0.005' }),
        numberField('compressor', 'releaseSec', t('释放 s'), fx.releaseSec, (releaseSec) => set({ releaseSec }), { step: '0.01' }),
        numberField('compressor', 'kneeDb', t('膝 dB'), fx.kneeDb, (kneeDb) => set({ kneeDb }), { step: '1' }),
      )
    case 'limiter':
      return h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 3 } },
        numberField('limiter', 'ceilingDb', t('封顶 dB'), fx.ceilingDb, (ceilingDb) => set({ ceilingDb }), { step: '0.5' }),
        numberField('limiter', 'releaseSec', t('释放 s'), fx.releaseSec, (releaseSec) => set({ releaseSec }), { step: '0.01' }),
      )
    case 'reverb':
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
        sliderField(t('房间'), fx.roomSize, (roomSize) => set({ roomSize })),
        sliderField(t('阻尼'), fx.damping, (damping) => set({ damping })),
        sliderField(t('湿声'), fx.wet, (wet) => set({ wet })),
        sliderField(t('干声'), fx.dry, (dry) => set({ dry })),
        sliderField(t('宽度'), fx.width, (width) => set({ width })),
      )
    case 'delay':
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
        h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 3 } },
          numberField('delay', 'timeSec', t('时间 s'), fx.timeSec, (timeSec) => set({ timeSec }), { step: '0.01' }),
          numberField('delay', 'feedback', t('反馈'), fx.feedback, (feedback) => set({ feedback }), { step: '0.05' }),
        ),
        sliderField(t('湿声'), fx.wet, (wet) => set({ wet })),
        sliderField(t('干声'), fx.dry, (dry) => set({ dry })),
        h(Switch, { checked: fx.pingPong, label: t('乒乓'), onChange: (pingPong) => set({ pingPong }) }),
      )
    case 'duck':
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 3 } },
        field(t('侧链来源'), h(Select, {
          value: fx.sourceTrackId ?? '',
          options: [{ value: '', label: t('选择轨道') }, ...(tracks ?? []).map((track) => ({ value: track.id, label: track.name }))],
          onChange: (sourceTrackId) => set({ sourceTrackId }),
        })),
        h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 3 } },
          numberField('duck', 'targetDb', t('压低 dB'), fx.targetDb, (targetDb) => set({ targetDb }), { step: '0.5' }),
          numberField('duck', 'thresholdDb', t('阈值 dB'), fx.thresholdDb, (thresholdDb) => set({ thresholdDb }), { step: '1' }),
          numberField('duck', 'attackSec', t('起音 s'), fx.attackSec, (attackSec) => set({ attackSec }), { step: '0.01' }),
          numberField('duck', 'releaseSec', t('释放 s'), fx.releaseSec, (releaseSec) => set({ releaseSec }), { step: '0.01' }),
        ),
      )
    case 'pitch':
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
        h('div', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 3 } },
          !fx.preserveTempo && numberField('pitch', 'rate', t('速率'), fx.rate, (rate) => set({ rate }), { step: '0.05' }),
          numberField('pitch', 'pitchSemitones', t('半音'), fx.pitchSemitones, (pitchSemitones) => set({ pitchSemitones }), { step: '1' }),
        ),
        h(Switch, {
          checked: !!fx.preserveTempo,
          label: t('保持速度'),
          title: t('只升降音高，速度和时长不变'),
          onChange: (preserveTempo) => set({ preserveTempo, rate: 1, preservePitch: false }),
        }),
        !fx.preserveTempo && h(Switch, {
          checked: fx.preservePitch,
          label: t('保持音高'),
          title: t('打开：只改变长度，音高不变'),
          onChange: (preservePitch) => set({ preservePitch }),
        }),
      )
    default:
      return null
  }
}

/**
 * 变速变调 is a *material* change: it decides how much source audio a second of
 * the timeline covers. A bus has no material and no length of its own, so the
 * preview cannot play it and the export changes the length of the whole mix and
 * then fills the rest with silence. The owner's decision (2026-12-14): a bus may
 * not add a new one. Clips are unaffected, and a bus chain that already carries
 * one from an older project keeps it — it is shown with a warning and its own
 * delete button instead of being changed behind the person's back.
 */
export const BUS_FORBIDDEN_EFFECTS = ['pitch']

/** The types the add-effect menu offers at this level, in the usual order. */
export function addableEffectTypes(level) {
  if (level !== 'master') return FX_TYPES.slice()
  return FX_TYPES.filter((type) => !BUS_FORBIDDEN_EFFECTS.includes(type))
}

/** True when an existing effect has to carry the bus warning. */
export function effectNeedsBusWarning(level, fx) {
  return level === 'master' && BUS_FORBIDDEN_EFFECTS.includes(fx?.type)
}

/**
 * The chain itself.
 *
 * `level` names what is being edited ('clip' | 'track' | 'master') and decides
 * both the title and what the chain may add; `onChange` receives the whole new
 * chain, so every mutation is one history entry.
 */
export function FxEditor({ level, chain, tracks, onChange, disabled, disabledHint }) {
  const list = Array.isArray(chain) ? chain : []
  const title = level === 'master' ? t('总线效果') : level === 'track' ? t('轨道效果') : t('片段效果')
  const addable = addableEffectTypes(level)

  const move = (index, delta) => {
    const target = index + delta
    if (target < 0 || target >= list.length) return
    const next = list.slice()
    const [entry] = next.splice(index, 1)
    next.splice(target, 0, entry)
    onChange(next)
  }

  if (disabled) {
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
        h('span', { style: { fontSize: 11, fontWeight: 600, flex: 1 } }, title),
      ),
      h('p', { style: { ...S.desc, fontSize: 10, margin: 0 } }, disabledHint ?? t('先选中一个片段')),
    )
  }

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 5, minWidth: 0 } },
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 6 } },
      h('span', { style: { fontSize: 11, fontWeight: 600, flex: 1 } }, title),
      h('span', { style: { ...S.mono, fontSize: 10 } }, `${list.length}`),
    ),
    h('div', { style: { display: 'flex', alignItems: 'center', gap: 4 } },
      h('div', { style: { flex: 1, minWidth: 0 } },
        h(Select, {
          value: '',
          options: [
            { value: '', label: t('+ 添加效果') },
            ...addable.map((type) => ({ value: type, label: t(FX_LABELS[type]) })),
          ],
          onChange: (type) => {
            if (!type) return
            onChange([...list, defaultFx(type)])
          },
        }),
      ),
    ),
    list.length === 0
      ? h('p', { style: { ...S.desc, fontSize: 10, margin: 0 } }, t('这条链是空的，声音原样通过。'))
      : null,
    ...list.map((raw, index) => {
      // Resolved, not raw: an effect written before a field existed still shows
      // the value the renderer will actually use, instead of an empty box.
      const fx = resolveFx(raw)
      return h('div', {
        key: `${fx.type}-${index}`,
        style: { border: `1px solid ${C.border}`, borderRadius: 6, padding: '4px 5px', display: 'flex', flexDirection: 'column', gap: 3, background: C.softer },
      },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 3 } },
          h('span', { style: { fontSize: 11, fontWeight: 600, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            `${index + 1}. ${t(FX_LABELS[fx.type] ?? fx.type)}`),
          h(Btn, { onClick: () => move(index, -1), disabled: index === 0, title: t('上移'), style: tinyBtn }, '↑'),
          h(Btn, { onClick: () => move(index, 1), disabled: index === list.length - 1, title: t('下移'), style: tinyBtn }, '↓'),
          h(Btn, {
            onClick: () => onChange(list.filter((_, i) => i !== index)),
            title: t('删除这个效果'),
            style: tinyBtn,
          }, '✕'),
        ),
        // An older project's bus chain can still hold one. Saying what it does
        // and offering the delete right there is the difference between a guard
        // rail and a silent removal.
        effectNeedsBusWarning(level, fx)
          ? h('div', {
            style: { ...S.notice('warn'), padding: '5px 6px', fontSize: 10, lineHeight: 1.45, display: 'flex', flexDirection: 'column', gap: 4 },
          },
            h('span', null, t('这个效果来自旧工程。总线没有自己的长度：试听里它不生效；导出会按它改变整首的长度——慢速会在结尾被截断，快速会提前结束并把剩余时长补成静音。建议删除后再导出。')),
            h(Btn, {
              onClick: () => onChange(list.filter((_, i) => i !== index)),
              style: { ...tinyBtn, alignSelf: 'flex-start' },
            }, t('删除这个效果')),
          )
          : null,
        h(FxParams, {
          fx,
          tracks,
          onChange: (next) => {
            const copy = list.slice()
            copy[index] = next
            onChange(copy)
          },
        }),
        // The generic hint claims "与导出一致", which is exactly what is untrue
        // on a bus; the warning above is the honest line there.
        FX_HINTS[fx.type] && !effectNeedsBusWarning(level, fx)
          ? h('span', { style: { fontSize: 9, color: C.muted } }, t(FX_HINTS[fx.type]))
          : null,
      )
    }),
  )
}
