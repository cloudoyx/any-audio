/**
 * First-run guide.
 *
 * DSH owns the trigger: a `settings.onboarding` step is mounted on a blank new
 * conversation, in `order`, until the shell has seen it. That "seen" set lives in
 * the page, so it resets the moment the person types — which is why the guide
 * keeps its own `ui.onboardedVersion` in the plugin config and closes itself when
 * that number is already current.
 *
 * The step draws its own modal: the shell's modal primitive is not part of the
 * plugin API, and the guide has to be dismissable (Esc, click outside) rather
 * than a wall the person cannot get past.
 */
import { h, Fragment, useState, useEffect, useCallback, C, S, Btn, Select, TextInput, Notice, useSurface } from './ui.js'
import { t, language, jobFailure } from './i18n.js'
import { api, API } from './api.js'
import { BASE_PACK, DownloadLinks, VoicebankDownloadLinks, useVoicebankSources } from './base-pack.js'
import { createPortal } from 'react-dom'

/** Bump this to show the guide again after a release that adds steps. */
export const ONBOARDING_VERSION = 4

/** Every step names itself as "n / total"; adding a step updates one number. */
export const ONBOARDING_STEPS = 7

// The slot mounts before any request has finished, so the config read at plugin
// load is primed here: without it the first render would flash the guide for
// someone who finished it months ago.
let primed = null

export function primeOnboardingConfig(config) {
  primed = config ?? null
}

// The engine list arrives with the same `/state` read as the config. Priming it
// is what lets a test render the narration step without a request; in the app it
// stays null until the read lands.
let primedTts = null

export function primeOnboardingTts(tts) {
  primedTts = tts ?? null
}

export function onboardedVersion(config) {
  const value = Number(config?.ui?.onboardedVersion)
  return Number.isFinite(value) ? value : 0
}

const OVERLAY = {
  position: 'fixed',
  inset: 0,
  zIndex: 1000,
  background: 'rgba(0,0,0,0.45)',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 20,
}

// The dialog is portalled to `document.body`, so it inherits nothing from the
// app: a theme token guessed here is how the title and the secondary button
// ended up light-on-white in dark mode. The shell's own dialog token is used
// first, and the surface read from the DOM is the fallback for a theme that does
// not define it.
// The banner ships with the plugin and is served by the host, so the bundle
// stays small and the browser caches it like any other picture.
const HERO = `${API}/assets/hero.webp`

function dialogStyle(surface) {
  return {
    width: 'min(520px, 100%)',
    maxHeight: 'calc(100vh - 40px)',
    overflow: 'auto',
    background: `var(--dsw-alias-bg-layer-2, ${surface})`,
    border: `1px solid var(--dsw-alias-border-l2, ${C.border})`,
    borderRadius: 12,
    boxShadow: '0 18px 48px rgba(0,0,0,0.35)',
    fontSize: 13,
    lineHeight: 1.6,
  }
}

function Modal({ title, step, hero, children, onClose }) {
  const surface = useSurface()

  useEffect(() => {
    if (typeof document === 'undefined') return undefined
    const root = document.getElementById('root')
    const previous = root ? root.inert : undefined
    if (root) root.inert = true
    const onKey = (event) => { if (event.key === 'Escape') onClose() }
    document.addEventListener('keydown', onKey)
    return () => {
      if (root) root.inert = previous
      document.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  if (typeof document === 'undefined') return null
  return createPortal(
    h('div', {
      style: OVERLAY,
      onMouseDown: (event) => { if (event.target === event.currentTarget) onClose() },
    },
      h('div', { style: dialogStyle(surface), role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
        hero ? h('img', { src: hero, alt: '', style: { width: '100%', display: 'block' } }) : null,
        h('div', { style: { padding: '20px 22px', display: 'flex', flexDirection: 'column', gap: 12 } },
          h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8 } },
            // The banner already carries the wordmark, so the title would be the
            // same word twice in a row.
            hero ? null : h('span', { style: { fontSize: 16, fontWeight: 600 } }, title),
            h('span', { style: { ...S.mono, marginLeft: 'auto' } }, `${step} / ${ONBOARDING_STEPS}`),
          ),
          children,
        ),
      ),
    ),
    document.body,
  )
}

function Actions({ children }) {
  return h('div', { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 4, flexWrap: 'wrap' } }, children)
}

/**
 * Step 4: pick the narration engine.
 *
 * Separate from `Guide` so the choice can be exercised on its own. The engine is
 * saved the moment it is picked — that is the point of the page, and a person
 * who closes the dialog after choosing must not find Edge still selected.
 */
export function NarrationStep({ tts, engine, note, busy, keyInput, onPick, onKeyInput, onSaveKey, onClose, onNext }) {
  const engines = tts?.providers ?? []
  const mimoReady = Boolean(tts?.mimoConfigured)
  const deepseekReady = Boolean(tts?.deepseekConfigured)
  return h(Modal, { title: t('配音引擎'), step: 4, onClose },
    h('p', { style: S.desc }, t('给视频或有声书配旁白的引擎。')),
    engines.length
      ? h(Select, {
        value: engine,
        onChange: onPick,
        options: engines.map(item => ({ value: item.id, label: item.label })),
      })
      : null,
    engine === 'edge'
      ? h('p', { style: S.desc }, t('免费，不需要账号，中文旁白够用。'))
      : null,
    engine === 'deepseek'
      ? h('p', { style: S.desc }, deepseekReady
        ? t('使用本机 DeepSeek 账号，无需配置。只有两个音色，不能调语速。')
        : t('未检测到 DeepSeek 账号，登录 DSH 之后才能用；也可以先用别的引擎。'))
      : null,
    engine === 'mimo'
      ? h(Fragment, null,
        h('p', { style: S.desc }, mimoReady
          ? t('Key 已配置，可以直接用。')
          : t('MiMo 需要一个 API Key。不填也能继续，但 agent 到时候会改用别的引擎。')),
        mimoReady
          ? null
          : h('div', { style: S.row },
            h(TextInput, { value: keyInput, placeholder: t('粘贴 Open Platform API Key'), onChange: onKeyInput, type: 'password' }),
            h(Btn, { kind: 'primary', disabled: !String(keyInput ?? '').trim() || busy === 'key', onClick: onSaveKey }, t('保存')),
          ),
      )
      : null,
    note ? h(Notice, null, note) : null,
    h(Actions, null,
      h(Btn, { onClick: onNext }, t('下一步')),
    ),
  )
}

/**
 * Step 5: install the local singing engine.
 *
 * The install itself is the same `/singing/install` job the settings page uses —
 * this step only starts it and watches the job, exactly like the sound-source
 * step above. It is skippable: the "唱歌" tab in Settings can install it later.
 * Most of the status wording reuses the keys the settings tab already added.
 */
export function SingingStep({ status, job, note, busy, sources, onInstall, onClose, onNext }) {
  const ready = Boolean(status?.ready)
  const parts = status?.ok
    ? [
      { label: t('运行环境'), ok: Boolean(status.runtime?.installed) },
      { label: t('声库'), ok: Boolean(status.voicebank?.installed) },
      { label: t('声码器'), ok: Boolean(status.vocoder?.installed) },
    ]
    : []
  const percent = job && job.total ? Math.round((job.received / job.total) * 100) : 0
  const installing = Boolean(job && job.status === 'running')
  return h(Modal, { title: t('装唱歌引擎'), step: 5, onClose },
    h('p', { style: S.desc }, t('让 agent 把你写的旋律唱出来。这一步装好运行环境、声库和声码器；现在跳过也能以后在设置页「唱歌」里补装。')),
    status?.ok
      ? h(Fragment, null,
        h('div', { style: S.row },
          ...parts.map((part) => h('span', { key: part.label, style: S.chip },
            `${part.label}：${part.ok ? t('已安装') : t('未安装')}`,
          )),
        ),
        h('p', { style: S.desc }, ready ? t('唱歌环境已就绪') : t('唱歌环境尚未就绪')),
      )
      : h('p', { style: S.desc }, status?.error ? t('状态检测失败：{0}', status.error) : t('正在检测…')),
    // Step 1: install the runtime. The button moved up here with its progress.
    h('p', { style: S.desc }, t('第一步：安装唱歌环境')),
    ready || (job && job.status !== 'error') ? null : h(Btn, { kind: 'primary', disabled: installing || busy === 'singing', onClick: onInstall }, t('安装唱歌环境')),
    job ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
      h('div', { style: { ...S.row, justifyContent: 'space-between' } },
        h('span', { style: S.label }, job.status === 'running'
          ? `${t('正在安装')} ${percent}%`
          : job.status === 'done' ? t('完成：{0}', job.message || t('已安装')) : t('失败：{0}', jobFailure(job))),
      ),
      h('div', { style: S.bar }, h('div', { style: S.barFill(percent) })),
    ) : null,
    // Step 2: download the voicebank from one of the three official sources.
    h('p', { style: S.desc }, t('第二步：下载声库包')),
    h('p', { style: S.desc }, t('国外用 GitHub，国内用百度网盘或夸克网盘。三处都是同一个官方原包：下好后到设置页选本地文件安装。')),
    h(VoicebankDownloadLinks, { sources }),
    h('p', { style: S.desc }, t('声库包下载完成后，进入设置页 → AnyAudio → 唱歌，安装声库包。')),
    note ? h(Notice, null, note) : null,
    h(Actions, null,
      h(Btn, { onClick: onNext }, ready || job ? t('下一步') : t('跳过')),
    ),
  )
}

/**
 * How many sound sources this machine actually has.
 *
 * Two lists answer to "installed source" — SF2 banks scanned from the font
 * library, and VST3 instruments whose plugin file exists. Counting only the
 * SF2 list made a machine with three banks and four instruments read as "3",
 * which is why this is one function with one answer. Both lists can hold the
 * same path (a VST3 added twice, a bank reachable through two font folders),
 * so paths are deduped case-insensitively before anything is added up.
 */
export function installedSourceCount(fonts, vst3) {
  const seen = new Set()
  let sf2 = 0
  let instruments = 0
  for (const row of fonts?.rows ?? []) {
    const path = String(row?.path ?? '').trim().toLowerCase()
    if (!path || seen.has(path)) continue
    seen.add(path)
    sf2++
  }
  for (const plugin of vst3?.plugins ?? []) {
    if (!plugin?.installed) continue
    const path = String(plugin.plugin ?? plugin.id ?? '').trim().toLowerCase()
    if (!path || seen.has(path)) continue
    seen.add(path)
    instruments++
  }
  return { total: sf2 + instruments, sf2, vst3: instruments }
}

/**
 * Step 6: the ears, as a step of their own — second to last, after the sound
 * sources, the packs, narration and singing.
 *
 * It is skippable like every other install step: nothing here is required to
 * write a song, record narration or edit a score. The install button starts the
 * same `/ears/install` job the settings page uses, and the guide only watches
 * it, so closing the dialog cannot cancel a download already under way.
 */
export function EarsStep({ status, job, note, busy, onInstall, onClose, onNext }) {
  const enReady = Boolean(status?.transcribe?.en?.ready ?? status?.ready?.transcribe)
  const zhReady = Boolean(status?.transcribe?.zh?.ready ?? status?.ready?.['transcribe-zh'])
  // The guide installs one language of dictation — the one the interface is in,
  // which is the best guess at the material this person has. Requiring both
  // would keep a Chinese-only machine "not ready" forever.
  const languageReady = language() === 'zh' ? zhReady : enReady
  // Same rule as the settings page: a host answering the pre-release status
  // shape cannot know the Chinese pack exists, so this step asks for one reload
  // instead of showing installed files as missing. The number mirrors
  // EARS_STATUS_SCHEMA (src/audio/ears-install.js); a client bundle cannot
  // import that module.
  const staleHost = Boolean(status?.ok && Number(status.schema ?? 0) < 2)
  const ready = Boolean(status?.ok
    && status.base?.installed && status.ready?.separate && languageReady && status.ready?.score)
  const parts = status?.ok
    ? [
      { id: 'base', label: t('耳朵基础环境'), ok: Boolean(status.base?.installed) },
      { id: 'separate', label: t('分轨（人声与其余）'), ok: Boolean(status.ready?.separate) },
      { id: 'transcribe', label: t('英文听写（Whisper Medium）'), ok: enReady },
      { id: 'transcribe-zh', label: t('中文听写（FunASR）'), ok: zhReady },
      { id: 'score', label: t('识谱（GAME 1.0.3）'), ok: Boolean(status.ready?.score) },
    ]
    : []
  const percent = job && job.total ? Math.round((job.received / job.total) * 100) : 0
  const installing = Boolean(job && job.status === 'running')
  // A failed download must offer the button again; the next step stays reachable
  // either way, because the ears are skippable.
  const canInstall = !ready && !staleHost && (!job || job.status === 'error')
  return h(Modal, { title: t('装耳朵'), step: 6, onClose },
    h('p', { style: S.desc }, t('耳朵负责听：把混合音频拆成人声与伴奏、把词听成带时间的文字、把人声听成可改的谱。翻唱、有声书加音效、给已有视频重做声音都要它。')),
    h('p', { style: S.desc }, t('它只用自己的一套环境，和唱歌、VST3 互不影响；现在跳过，以后在设置页「耳朵」里装也一样。')),
    h('p', { style: S.desc }, t('听写按语言各用一套：中文用 FunASR（重依赖会单独装进耳朵目录），英文用 Whisper Medium。这一步按界面语言装其中一套，另一种以后在设置页补装；它下载量最大，所以留到最后。')),
    staleHost
      ? h('p', { style: S.desc }, t('正在运行的宿主还在用安装前的耳朵代码：这里报不出中文听写的真实状态，磁盘上已经装好的东西不受影响。重启一次 DSH（或重新加载 AnyAudio 插件）后再打开这一页即可，不需要重装。'))
      : status?.ok
        ? h(Fragment, null,
        h('div', { style: S.row, flexWrap: 'wrap' },
          ...parts.map((part) => h('span', { key: part.id, style: S.chip },
            `${part.label}：${part.ok ? t('已安装') : t('未安装')}`,
          )),
        ),
        h('p', { style: S.desc }, ready ? t('耳朵已就绪：分轨、听写、识谱都能用。') : t('耳朵尚未就绪，装好上面列出的各项即可。')),
      )
        : h('p', { style: S.desc }, status?.error ? t('状态检测失败：{0}', status.error) : t('正在检测…')),
    job ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
      h('div', { style: { ...S.row, justifyContent: 'space-between' } },
        h('span', { style: S.label }, job.status === 'running'
          ? `${t('正在安装')} ${percent}%`
          : job.status === 'done' ? t('完成：{0}', job.message || t('已安装')) : t('失败：{0}', jobFailure(job))),
      ),
      h('div', { style: S.bar }, h('div', { style: S.barFill(percent) })),
    ) : null,
    note ? h(Notice, null, note) : null,
    h(Actions, null,
      canInstall ? h(Btn, {
        kind: 'primary',
        disabled: installing || busy === 'ears',
        onClick: onInstall,
      }, job?.status === 'error' ? t('重试') : t('安装耳朵')) : null,
      h(Btn, { onClick: onNext }, ready || job ? t('下一步') : t('跳过')),
    ),
  )
}

export function Guide() {
  const [config, setConfig] = useState(primed)
  const [step, setStep] = useState(0)
  const [fonts, setFonts] = useState(null)
  const [packs, setPacks] = useState(null)
  const [tts, setTts] = useState(primedTts)
  const [singing, setSinging] = useState(null)
  const [ears, setEars] = useState(null)
  const [vst3, setVst3] = useState(null)
  const [job, setJob] = useState(null)
  const [busy, setBusy] = useState('')
  const voicebankSources = useVoicebankSources()
  const [note, setNote] = useState('')
  // The engine is written to the config the moment it is picked, so the guide
  // never has to ask again; `engine` mirrors it locally to re-render.
  const [engine, setEngine] = useState(() => String(primed?.tts?.provider ?? 'edge'))
  const [keyInput, setKeyInput] = useState('')

  useEffect(() => {
    // Always re-read, even when the primed value is present: the config can
    // change while this component is mounted (the replay button in Settings
    // writes it), and a value captured at plugin load would keep the guide
    // closed for the rest of the page's life.
    let cancelled = false
    api('/state')
      .then((data) => {
        if (cancelled) return
        if (data?.config) {
          setConfig(data.config)
          setEngine(String(data.config?.tts?.provider ?? 'edge'))
        }
        if (data?.tts) setTts(data.tts)
      })
      .catch(() => {})
    // The singing step needs a fresh status read of its own: it lives on a
    // separate host route, not in /state, and must not hold the other steps up.
    api('/singing/status').then(setSinging).catch(() => setSinging({ ok: false }))
    return () => { cancelled = true }
  }, [])

  // The replay button lives in another component, so it reaches us through an
  // event rather than a page reload.
  useEffect(() => {
    const onReset = () => setConfig(current => ({
      ...(current ?? {}),
      ui: { ...(current?.ui ?? {}), onboardedVersion: 0 },
    }))
    window.addEventListener('anyaudio:onboarding-reset', onReset)
    return () => window.removeEventListener('anyaudio:onboarding-reset', onReset)
  }, [])

  useEffect(() => {
    if (!config || onboardedVersion(config) >= ONBOARDING_VERSION) return
    api('/state').then((data) => setFonts(data.fonts)).catch(() => setFonts({ rows: [] }))
    api('/sfx/packs').then((data) => setPacks(data.packs ?? [])).catch(() => setPacks([]))
    // The ears step reads its own host route, and the source step counts VST3
    // instruments from the VST3 list rather than from /state.
    api('/ears/status').then(setEars).catch(() => setEars({ ok: false }))
    api('/vst3/list').then(setVst3).catch(() => setVst3({ plugins: [] }))
  }, [config])

  // The sound-source install runs on the host, so the guide only watches it:
  // closing the dialog must not cancel a download that is already under way.
  // The pack install no longer starts from here — that is a download the person
  // does in their browser — so only the font job has to be polled.
  useEffect(() => {
    if (!job || job.status !== 'running') return undefined
    const timer = setInterval(async () => {
      try {
        const data = await api(`/jobs?id=${encodeURIComponent(job.id)}`)
        setJob(data.job)
        if (data.job.status === 'done') {
          // The poller serves every step; the note names the work that finished.
          setNote(data.job.kind === 'ears-install' ? t('耳朵已安装') : t('音源已安装'))
          api('/state').then((state) => setFonts(state.fonts)).catch(() => {})
          api('/singing/status').then(setSinging).catch(() => {})
          api('/ears/status').then(setEars).catch(() => {})
        }
        if (data.job.status === 'error') setNote(jobFailure(data.job))
      } catch {
        setJob(null)
      }
    }, 700)
    return () => clearInterval(timer)
  }, [job])

  // `complete()` is deliberately not called. The shell keeps its own "seen" set
  // in page state and stops mounting a step once it is in there, which would
  // make the replay button do nothing until the page is reloaded. Leaving the
  // step mounted costs one request per blank conversation and lets this
  // component own the decision, so replay works immediately.
  const finish = useCallback(async () => {
    try {
      await api('/config', { method: 'POST', body: { patch: { ui: { onboardedVersion: ONBOARDING_VERSION } } } })
      setConfig(current => ({
        ...(current ?? {}),
        ui: { ...(current?.ui ?? {}), onboardedVersion: ONBOARDING_VERSION },
      }))
    } catch {
      // A failed write must not trap the person behind the dialog; the next
      // conversation simply offers the guide again.
    }
  }, [])

  const seen = onboardedVersion(config) >= ONBOARDING_VERSION
  if (!config || seen) return null

  async function installFont() {
    setBusy('font')
    try {
      const data = await api('/sources/install', { method: 'POST', body: { id: 'generaluser' } })
      setJob(data.job)
      setNote(t('正在下载，可以直接进入下一步'))
    } catch (error) {
      setNote(error.message)
    } finally {
      setBusy('')
    }
  }

  /**
   * Picking an engine is the whole point of the narration step, so it is saved
   * at once rather than on the way out: a person who closes the dialog after
   * choosing must not find Edge still selected in Settings. A failed write is
   * reported but does not block, because the choice can be repeated there.
   */
  async function pickEngine(next) {
    setEngine(next)
    setNote('')
    try {
      await api('/config', { method: 'POST', body: { patch: { tts: { provider: next } } } })
    } catch (error) {
      setNote(error.message)
    }
  }

  async function saveKey() {
    const value = keyInput.trim()
    if (!value) return
    setBusy('key')
    try {
      await api('/credentials/set', { method: 'POST', body: { provider: 'mimo', value } })
      setKeyInput('')
      const data = await api('/state')
      if (data?.tts) setTts(data.tts)
      setNote(t('Key 已保存'))
    } catch (error) {
      setNote(error.message)
    } finally {
      setBusy('')
    }
  }

  // Starts the same install job the settings page uses; the guide only watches
  // it through the shared job poller above, so closing the dialog cannot cancel
  // a download already in flight.
  async function installSinging() {
    setBusy('singing')
    try {
      const data = await api('/singing/install', { method: 'POST', body: {} })
      setJob(data.job)
      setNote(t('安装已开始，关掉设置页后仍会继续'))
    } catch (error) {
      setNote(error.message)
    } finally {
      setBusy('')
    }
  }

  // Same shared route the ears tab uses. Every item is requested because a cover
  // needs the whole chain, in both languages; a person who only wants words for
  // one language can still install the parts on the settings page later.
  async function installEars() {
    setBusy('ears')
    try {
      // Both languages are listed on the step, but only the interface language is
      // requested: that is the material this person is likely to have, and the
      // other pack can be added later from Settings without downloading it now.
      const dictation = language() === 'zh' ? 'transcribe-zh' : 'transcribe'
      const data = await api('/ears/install', {
        method: 'POST',
        body: { items: ['base', 'separate', 'score', dictation] },
      })
      setJob(data.job)
      setNote(t('安装已开始，关掉设置页后仍会继续'))
    } catch (error) {
      setNote(error.message)
    } finally {
      setBusy('')
    }
  }

  const fontInstalled = Boolean(fonts?.rows?.length)
  // 网盘入口：后端把 links 放在推荐数据里；官方入口由「官方下载安装」承担，
  // 这里只留网盘，url 为空的位（还没做好）不渲染。
  const fontLinks = (fonts?.available?.find(font => font.id === 'generaluser')?.links ?? [])
    .filter(link => link.url && link.label !== '官方下载')
  const packInstalled = Boolean(packs?.some((pack) => pack.id === BASE_PACK.id))
  // 3 SF2 banks + 4 VST3 instruments is seven sources, not three: the count has
  // to read both lists and dedupe identical paths (see installedSourceCount).
  const sources = installedSourceCount(fonts, vst3)
  const percent = job && job.total ? Math.round((job.received / job.total) * 100) : 0
  // The note belongs to the step that produced it: a download message from the
  // sound-source step must not follow the person into the pack step.
  const goTo = (next) => { setNote(''); setStep(next) }

  if (step === 0) {
    return h(Modal, { title: 'AnyAudio', step: 1, hero: HERO, onClose: finish },
      h('p', { style: S.desc }, t('让 agent 帮你写谱、配音、加音效、唱歌，最后在剪辑台上试听和微调。')),
      h('p', { style: S.desc }, t('它本身不带音源和音效包，需要装一次，大概 2 分钟。')),
      h(Actions, null,
        h(Btn, { onClick: finish }, t('跳过')),
        h(Btn, { kind: 'primary', onClick: () => goTo(1) }, t('开始')),
      ),
    )
  }

  if (step === 1) {
    return h(Modal, { title: t('装音源'), step: 2, onClose: finish },
      h('p', { style: S.desc }, t('乐器声音来自音源。先装一套 GeneralUser GS（32 MB）——通用音色，配乐够用。')),
      h('p', { style: S.desc }, t('插件支持两种音源：SF2 体积小、安装方便；VST3 音色真实、可调性好，但要装运行时。')),
      h('p', { style: S.desc }, t('以后想换音源或加装 VST3，到「设置 → AnyAudio → 音源」里操作。')),
      sources.total
        ? h(Notice, null, t('已安装 {0} 个音源（SF2 {1} 个、VST3 {2} 个）', sources.total, sources.sf2, sources.vst3))
        : null,
      job ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h('div', { style: { ...S.row, justifyContent: 'space-between' } },
          h('span', { style: S.label }, job.status === 'running' ? `${t('正在安装')} ${percent}%` : job.status === 'done' ? t('完成：{0}', job.message || t('已安装')) : t('失败：{0}', job.error || '')),
        ),
        h('div', { style: S.bar }, h('div', { style: S.barFill(percent) })),
      ) : null,
      note ? h(Notice, null, note) : null,
      h(Actions, null,
        fontInstalled || (job && job.status !== 'error') ? null : h(Btn, { kind: 'primary', disabled: busy === 'font', onClick: installFont }, t('官方下载安装')),
        ...fontLinks.map(link => h(Btn, {
          key: link.label,
          onClick: () => window.open(link.url, '_blank', 'noopener,noreferrer'),
        }, t(link.label))),
        h(Btn, { onClick: () => goTo(2) }, fontInstalled || job ? t('下一步') : t('跳过')),
      ),
    )
  }

  if (step === 2) {
    // A fresh install has downloaded nothing yet, so the page leads with the
    // download and does not ask for a folder path: nobody has an unpacked folder
    // at this point, and offering the box reads as "you cannot continue without
    // one". The path lives in Settings, which is where someone returning from a
    // slow download will actually be.
    return h(Modal, { title: t('装音效包'), step: 3, onClose: finish },
      h('p', { style: S.desc }, t('真实录音的音效库。基础包 BaseSFX 有 {0} 条：{1}。', BASE_PACK.count, t(BASE_PACK.summary))),
      packInstalled ? h(Notice, null, t('已安装')) : null,
      packInstalled
        ? null
        : h(Fragment, null,
          h('p', { style: S.desc }, t('建议下载基础音效包，音效的真实感会明显提升。解压后在「设置 → AnyAudio → 音效」里把文件夹装进来即可，现在跳过也没关系。')),
          h(DownloadLinks, null),
        ),
      note ? h(Notice, null, note) : null,
      h(Actions, null,
        h(Btn, { onClick: () => goTo(3) }, packInstalled ? t('下一步') : t('跳过')),
      ),
    )
  }

  if (step === 3) {
    return h(NarrationStep, {
      tts, engine, note, busy, keyInput,
      onPick: pickEngine,
      onKeyInput: setKeyInput,
      onSaveKey: saveKey,
      onClose: finish,
      onNext: () => goTo(4),
    })
  }

  if (step === 4) {
    return h(SingingStep, {
      status: singing, job, note, busy, sources: voicebankSources,
      onInstall: installSinging,
      onClose: finish,
      onNext: () => goTo(5),
    })
  }

  // The ears come after singing and right before the end: they are the step a
  // person can most reasonably leave for later, and a guide that opens with a
  // 1.5 GB download (plus the Chinese environment) loses the person before they
  // have heard anything work.
  if (step === 5) {
    return h(EarsStep, {
      status: ears, job, note, busy,
      onInstall: installEars,
      onClose: finish,
      onNext: () => goTo(6),
    })
  }

  return h(Modal, { title: t('完成'), step: 7, onClose: finish },
    h('p', { style: S.desc }, t('以后在「设置 → AnyAudio」里改。')),
    h('p', { style: S.desc }, t('剪辑台在对话上方的标签栏里。')),
    h('p', { style: S.desc }, t('也可以直接对 agent 说「帮我配一段音乐」，它会自己找。')),
    h(Actions, null,
      h(Btn, { kind: 'primary', onClick: finish }, t('开始使用')),
    ),
  )
}
