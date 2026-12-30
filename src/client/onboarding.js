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
import { h, Fragment, useState, useEffect, useCallback, useRef, C, S, Btn, Select, TextInput, Notice, useSurface } from './ui.js'
import { t, jobFailure } from './i18n.js'
import { earsInstallRows, earsStatusStale, earsHasMusic, earsDownloadPlan } from './settings.js'
import { api, API } from './api.js'
import { BASE_PACK, DownloadLinks, VoicebankDownloadLinks, useVoicebankSources } from './base-pack.js'
import { createPortal } from 'react-dom'

/** Bump this to show the guide again after a release that adds steps. */
export const ONBOARDING_VERSION = 5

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

const column = { display:'flex', flexDirection:'column', gap:10 }
const small = { ...S.desc, fontSize:13 }
const icons = {
  2:'M9 18V5l12-2v13M9 9l12-2M9 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0M21 16a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
  3:'M2 12h4l3-8 5 16 3-8h5',
  4:'M8 6a4 4 0 0 1 8 0v6a4 4 0 0 1-8 0zM5 11v1a7 7 0 0 0 14 0v-1M12 19v3M8 22h8',
  7:'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9M8 12l3 3 5-6',
}

function Emblem({ step }) {
  const wave = reverse => h('span', { style:{ display:'flex', alignItems:'center', gap:3, opacity:0.55,
    transform:reverse ? 'scaleX(-1)' : undefined } },
    ...[3,6,10,6,14,23,12,7,19,30,14,22,9,5].map((height,key) =>
      h('i', { key, style:{ width:3, height, borderRadius:3, background:'currentColor' } })))
  return h('div', { 'aria-hidden':true, style:{ ...S.row, justifyContent:'center', color:C.accent, marginBottom:6 } },
    wave(false), h('svg', { width:38, height:38, viewBox:'0 0 24 24', fill:'none', stroke:'currentColor',
      strokeWidth:1.7, strokeLinecap:'round', strokeLinejoin:'round' }, h('path',{ d:icons[step] })), wave(true))
}

function Modal({ title, step, hero, children, onClose, onNext }) {
  const surface = useSurface()
  const panel = useRef(null)
  const body = useRef(null)
  useEffect(() => {
    const root = document.getElementById('root')
    const previous = root?.inert
    const focus = document.activeElement
    if (root) root.inert = true
    panel.current?.focus({ preventScroll:true })
    return () => {
      if (root) root.inert = previous
      if (focus?.isConnected) focus.focus?.({ preventScroll:true })
    }
  }, [])
  useEffect(() => { body.current.scrollTop = 0 }, [step])
  function keys(event) {
    if (event.key === 'Escape') { event.stopPropagation(); onClose(); return }
    if (event.key !== 'Tab') return
    const controls = [...panel.current.querySelectorAll('button:enabled, input:enabled, select:enabled, a[href]')]
    const first = controls[0], last = controls.at(-1)
    if (event.shiftKey && (event.target === first || event.target === panel.current)) {
      event.preventDefault(); last?.focus()
    } else if (!event.shiftKey && event.target === last) {
      event.preventDefault(); first?.focus()
    }
  }
  const inset = 'clamp(12px, 4vw, 22px)'
  const compact = !!icons[step]
  return createPortal(h('div', { style:{...OVERLAY, padding:12, boxSizing:'border-box'},
    onMouseDown:e => { if (e.target === e.currentTarget) onClose() } },
    h('div', { ref:panel, role:'dialog', tabIndex:-1, 'aria-modal':true, 'aria-label':title, onKeyDown:keys,
      style:{ ...column, gap:0, boxSizing:'border-box', width:'min(568px, 100%)', height:'min(460px, 100%)',
        overflow:'hidden', outline:'none', fontSize:13, lineHeight:1.6, borderRadius:12,
        background:'var(--dsw-alias-bg-layer-2, ' + surface + ')', boxShadow:'0 18px 48px rgba(0,0,0,.35)',
        border:'1px solid var(--dsw-alias-border-l2, ' + C.border + ')' } },
      h('div', { style:{ ...column, flexShrink:0, padding:'14px ' + inset + ' 0' } },
        h('div', { style:{ ...S.row, justifyContent:'space-between' } },
          h('strong', {style:{fontSize:16}}, hero ? t('欢迎使用') : title),
          h('span', {style:S.mono}, `${step} / ${ONBOARDING_STEPS}`)),
        h('div', { style:{display:'flex',gap:4}, 'aria-hidden':true },
          ...Array.from({length:ONBOARDING_STEPS}, (_,i) => h('i',{key:i,style:{flex:1,height:3,
            borderRadius:3,background:i<step ? C.accent : C.soft}})))),
      h('div', {ref:body,style:{flex:1,minHeight:0,overflow:'auto',overscrollBehavior:'contain',overflowWrap:'anywhere'}},
        hero && h('img',{src:hero,alt:'AnyAudio',style:{width:'100%',display:'block',marginTop:12,maxHeight:'min(214px, 36vh)',objectFit:'cover'}}),
        h('div', {style:{ ...column, padding:'14px '+inset, boxSizing:'border-box',
          minHeight:compact?'100%':undefined, justifyContent:compact?'center':undefined, gap:compact?15:10 }},
          compact && h(Emblem,{step}), children)),
      h('div', {style:{ ...S.row, flexShrink:0, padding:'12px '+inset, borderTop:'1px solid '+C.border }},
        step < ONBOARDING_STEPS && h(Btn,{onClick:onClose,style:{border:0,paddingLeft:0}},t('跳过引导')),
        h(Btn,{kind:'primary',style:{marginLeft:'auto',minWidth:84,height:32},onClick:onNext || onClose},
          step === ONBOARDING_STEPS ? t('开始使用') : t('下一步'))))
  ),document.body)
}

function Progress({ job }) {
  if (!job) return null
  if (job.status === 'error') return h(Notice, {tone:'error'}, jobFailure(job))
  if (job.status === 'cancelled') return h(Notice, null, t('已取消，已下载的文件会保留。'))
  if (job.status !== 'running') return null
  const percent = job.total ? Math.round(100 * job.received / job.total) : null
  return h('div', {role:'status',style:S.desc},
    t('后台安装中，可直接进入下一步。'), percent != null && ' '+percent+'%',
    percent != null && h('div', {style:S.bar}, h('div',{style:S.barFill(percent)})))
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
  return h(Modal, { title: t('配音引擎'), step: 4, onClose, onNext },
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
  )
}

function routeButton(active, pick, title, desc, label) {
  return h('button', {type:'button', 'aria-pressed':active, onClick:pick, style:{
    ...S.item, background:active?'rgba(79,124,255,.1)':C.softer, borderColor:active?C.accent:C.border,
    color:'inherit',font:'inherit',textAlign:'left',cursor:'pointer',minWidth:0,padding:'10px 12px' }},
    h('strong', {style:S.cardTitle}, title),
    h('span', {style:{...S.desc,flex:1}}, desc),
    h('span', {style:{...S.chip, alignSelf:'flex-start',color:label===t('已就绪')?C.good:C.muted}},label))
}

export function SingingStep({ status, svc, job, svcJob, sources, onInstall, onSetup, onCancelSvc, onClose, onNext, reload }) {
  const [conversion, setConversion] = useState(false)
  const [accelerator, setAccelerator] = useState('cpu')
  const [voice, setVoice] = useState(null)
  const installing = job?.status === 'running'
  const converting = svcJob?.status === 'running'
  const runtime = status?.runtime?.installed
  const available = svc?.voices?.some(v => v.available)
  const ready = svc?.installed && available
  const missing = svc?.voices?.some(v => !v.available)
  const options = (svc?.recommended ?? []).filter(v => !svc.voices.some(x => x.id === v.model))
  const chosen = available || voice === '' ? '' : options.find(v => v.id === voice)?.id ?? options[0]?.id ?? ''
  const svsLabel = installing ? t('安装中') : !status ? t('正在检测…') : !status.ok ? t('检测失败')
    : status.ready ? t('已就绪') : !runtime ? t('未安装') : !status.selected ? t('待装声库')
    : status.hasVocoder === false ? t('缺少声码器') : t('待检查')
  const svcLabel = converting ? t('安装中') : !svc ? t('正在检测…') : !svc.ok ? t('检测失败')
    : ready ? t('已就绪') : !svc.installed ? t('未安装') : missing ? t('文件缺失') : t('待装声线')
  const current = conversion ? svc : status
  const section = { ...column, borderTop:'1px solid '+C.border, paddingTop:9 }
  const line = { ...S.row, justifyContent:'space-between' }
  const setup = () => onSetup({ action:'setup', accelerator, voice:chosen })
  return h(Modal, { title:t('装唱歌引擎'), step: 5, onClose, onNext },
    h('p', {style:S.desc}, t('可以只装一种，也可以两种都装。不用等安装完成，随时可以点「下一步」。')),
    h('div', {style:{...S.grid2,gridTemplateColumns:'repeat(2, minmax(0, 1fr))'}},
      routeButton(!conversion, () => setConversion(false), t('原创路线 · SVS'), t('按词曲生成歌声，也能改词重唱。'), svsLabel),
      routeButton(conversion, () => setConversion(true), t('翻唱路线 · SVC'), t('保留原来的唱法，换个音色。'), svcLabel)),
    !current ? h('p',{style:S.desc}, t('正在检测…')) : !current.ok
      ? h(Notice,{tone:'error'},t('状态检测失败：{0}',current.error), h(Btn,{onClick:reload},t('重试')))
      : !conversion ? h(Fragment,null,
        !runtime && h('div',{style:line},
          h('strong',null,t('第一步：安装唱歌环境')),
          !installing && h(Btn,{kind:'primary',onClick:onInstall},job?.status==='error'?t('重试'):t('安装唱歌环境'))),
        runtime && h('span',{style:S.desc},t('运行环境已安装')),
        h(Progress,{job}),
        !status.voicebank?.installed && h('div',{style:section},
          h('strong',null,t('第二步：下载声库包')),
          h(VoicebankDownloadLinks,{sources}),
          h('p',{style:S.desc},t('任选一个来源下载绮萱，无需解压。到「设置 → AnyAudio → 唱歌」安装声库包。'))),
        status.ready && h(Notice,null,t('唱歌环境已就绪')),
        runtime && !status.ready && (status.selected || status.voicebank?.installed) &&
          h(Notice,{tone:'warn'},t('请到「设置 → AnyAudio → 唱歌」检查默认声库和声码器。')))
      : h('div',{style:section},
        h(Progress,{job:svcJob}),
        converting && svcJob.cancellable && h(Btn,{onClick:onCancelSvc},t('取消安装')),
        !converting && !svc.installed && h('div',{style:line},
          h('strong',null,t('换声环境')),
          h(Select,{title:t('换声环境'),value:accelerator,onChange:setAccelerator,style:{width:'auto'},
            options:[{value:'cpu',label:t('CPU 版')},{value:'cuda',label:t('NVIDIA 显卡版')}]})),
        missing && h('p',{style:S.desc},t('声线文件缺失，请到设置中移除旧记录再安装。')),
        !converting && !available && options.length > 0 && h('div',{style:line},
          h('strong',null,t('搭配声线')),
          h(Select,{title:t('搭配声线'),style:{width:'auto',maxWidth:'100%'},value:chosen,onChange:setVoice,
            options:[...options.map(v => ({value:v.id,label:v.name+' · '+v.size})),
              {value:'',label:t('暂不安装声线')}]})),
        !converting && (!svc.installed || (!available && chosen)) && h('div',{style:line},
          h('span',{style:{...S.desc,flex:'1 1 180px'}},svc.installed ? t('运行环境已安装') : t('预计下载约 1–5 GB，建议预留 20 GB。')),
          h(Btn,{kind:'primary',onClick:setup},svcJob?.status==='error'?t('重试'):svc.installed?t('安装声线'):chosen?t('安装环境和声线'):t('安装换声环境'))),
        ready && h(Notice,null,t('在剪辑台的主唱轨道头点击「换声」即可试听。')),
        h('p',{style:S.desc},t('已有清唱可直接换声。只有完整歌曲时，下一步勾选「人声分离」。'))))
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
export function EarsStep({ status, job, onInstall, onCancel, onClose, onNext, reload, conversion }) {
  const [picked, setPicked] = useState([])
  const installing = job?.status === 'running'
  const stale = earsStatusStale(status) || (status?.ok && !earsHasMusic(status))
  const rows = earsInstallRows(status)
  const options = ['separate','score','transcribe-zh','transcribe','music'].map(id => rows.find(r => r.id === id)).filter(Boolean)
  const selection = options.filter(r => picked.includes(r.id) && !r.usable).map(r => r.id)
  const plan = earsDownloadPlan(rows,selection)
  const summary = [
    [t('人声分离'), t('从歌曲中提取人声和伴奏')],
    [t('演唱识谱'), t('把演唱转成可编辑的乐谱')],
    [t('中文听写'), t('提取中文歌词或对白')],
    [t('英文听写'), t('提取英文歌词或对白')],
    [t('节拍分析'), t('识别速度、拍号和小节')],
  ]
  return h(Modal, {title:t('装耳朵'), step: 6, onClose, onNext},
    !status ? h('p',{style:S.desc},t('正在检测…'))
      : !status.ok ? h(Notice,{tone:'error'},t('状态检测失败：{0}',status.error), h(Btn,{onClick:reload},t('重试')))
      : stale ? h(Notice,{tone:'warn'},t('请重启一次 DSH 再检查耳朵组件，无需重装。'))
      : h(Fragment,null,
        h('p',{style:S.desc},conversion ? t('已有清唱可以跳过。用完整歌曲换声，只需勾选「人声分离」。') : t('按需选择。翻唱时如果已有清唱，只换音色可以跳过。')),
        h('div',{style:{...column,gap:5}},
          ...options.map((r,i) => {
            const checked = r.usable || picked.includes(r.id)
            return h('label',{key:r.id,style:{...S.row,border:'1px solid '+C.border,borderRadius:7,padding:'6px 9px',
              background:checked && !r.usable ? 'rgba(79,124,255,.08)' : C.softer}},
              h('input',{type:'checkbox',checked,disabled:installing || r.usable || r.state==='unknown',
                style:{margin:0,accentColor:C.accent}, onChange:e => {
                  const add = e.target.checked
                  setPicked(ids => add ? [...ids,r.id] : ids.filter(id => id!==r.id))
                }}),
              h('strong',null,summary[i][0]),
              h('span',{style:{...S.desc,flex:'1 1 120px'}},summary[i][1]),
              r.usable ? h('span',{style:{...S.desc,color:C.good}},t('已安装'))
                : r.state==='partial'||r.state==='env-missing' ? h('span',{style:S.desc},t('需修复')) : null)
          })),
        h('p',{style:S.desc},status.base?.installed ? t('基础环境已安装，无需重复下载。') : t('任选一项会自动安装共用的耳朵基础环境。')),
        h(Progress,{job}),
        installing ? job.id && h('div',null,h(Btn,{onClick:onCancel},t('取消安装')))
          : options.some(r => !r.usable) && h('div',{style:S.row},
            h(Btn,{kind:'primary',disabled:!plan.effective.length,onClick:()=>onInstall(plan.effective)},
              job?.status==='error'?t('重试'):t('安装所选')),
            selection.length>0 && h('span',{style:S.desc},t('预计下载 {0} MB',plan.roundedMb)))))
}

// Keep only the last observed job per installer for replay in this host session.
const recentJobs = new Map()
async function resumeJob(kind) {
  const data = await api('/jobs/active?kind='+kind)
  const id = recentJobs.get(kind)
  if (data.job || !id) return data
  try {
    const last = await api('/jobs?id='+encodeURIComponent(id))
    if (last.job?.status === 'error') return last
  } catch (error) {
    if (error.status !== 404) throw error
  }
  if (recentJobs.get(kind) === id) recentJobs.delete(kind)
  return data
}

// Each installer has its own host job. Losing a view only ends its polling.
function useInstall(kind, active, refresh) {
  const [job, setJob] = useState(null)
  const serial = useRef(0)
  const update = useCallback(async request => {
    const token = ++serial.current
    try {
      const data = await request()
      if (data.job?.id && token === serial.current) {
        if (['running','error'].includes(data.job.status)) recentJobs.set(kind,data.job.id)
        else recentJobs.delete(kind)
      }
      if (token !== serial.current) return
      if (data.job && data.job.status !== 'running') await refresh()
      if (token === serial.current) setJob(data.job || null)
    } catch (error) {
      if (token !== serial.current) return
      setJob({status:'error',error:error.message,errorCode:error.code})
      void refresh()
    }
  }, [kind,refresh])
  useEffect(() => {
    if (!active) { setJob(null); return }
    void update(() => resumeJob(kind))
    return () => { serial.current++ }
  }, [kind,active,update])
  useEffect(() => {
    if (!active || job?.status !== 'running' || !job.id) return
    const timer = setTimeout(() => void update(() => api('/jobs?id='+encodeURIComponent(job.id))), 750)
    return () => clearTimeout(timer)
  }, [job,active,update])
  function start(request) {
    setJob({status:'running'})
    return update(async () => {
      let result
      try { result = await request() }
      catch (error) {
        if (kind !== 'svc-install' || error.status !== 409) throw error
        result = await api('/jobs/active?kind='+kind)
        if (!result.job) throw error
      }
      // The dialog may already have closed while the host accepted the job.
      if (result.job?.id) recentJobs.set(kind,result.job.id)
      return result
    })
  }
  return {job,start}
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
    return () => { cancelled = true }
  }, [])

  const [svc, setSvc] = useState(null)
  const [closed, setClosed] = useState(false)
  const completion = useRef(0)
  const active = !!config && !closed && onboardedVersion(config) < ONBOARDING_VERSION
  const loadFonts = useCallback(async () => {
    try { setFonts((await api('/state')).fonts) } catch { setFonts({rows:[]}) }
  }, [])
  const loadSinging = useCallback(async () => {
    try {
      const [status, list] = await Promise.all([api('/singing/status'),api('/singing/voices')])
      const name = config?.singing?.voicebank
      const bundled = !name || status.voicebank?.name === name
      const bank = list.voices?.find(v => v.name===name)
      setSinging({ ...status, selected:bundled ? status.voicebank?.installed : !!bank,
        hasVocoder:bundled ? status.vocoder?.installed : bank?.vocoderInstalled,
        ready:bundled ? status.ready : !!(bank?.vocoderInstalled && status.runtime?.installed) })
    } catch (error) { setSinging({ok:false,error:error.message}) }
  }, [config?.singing?.voicebank])
  const loadSvc = useCallback(async () => {
    try { setSvc(await api('/svc/status')) } catch (error) { setSvc({ok:false,error:error.message}) }
  }, [])
  const loadEars = useCallback(async () => {
    try { setEars(await api('/ears/status')) } catch (error) { setEars({ok:false,error:error.message}) }
  }, [])
  const fontTask = useInstall('install',active,loadFonts)
  const singingTask = useInstall('singing-install',active,loadSinging)
  const svcTask = useInstall('svc-install',active,loadSvc)
  const earsTask = useInstall('ears-install',active,loadEars)

  useEffect(() => {
    if (!active) return
    void loadFonts()
    api('/sfx/packs').then(data => setPacks(data.packs ?? [])).catch(() => setPacks([]))
    api('/vst3/list').then(setVst3).catch(() => setVst3({ plugins: [] }))
  }, [active,loadFonts])
  useEffect(() => {
    if (active && step === 4) { void loadSinging(); void loadSvc() }
    if (active && step === 5) void loadEars()
  }, [active,step,loadSinging,loadSvc,loadEars])

  useEffect(() => {
    const onReset = () => {
      completion.current++
      setStep(0)
      setClosed(false)
      setKeyInput('')
      setNote('')
      setConfig(current => ({...current,ui:{...current?.ui,onboardedVersion:0}}))
    }
    window.addEventListener('anyaudio:onboarding-reset',onReset)
    return () => window.removeEventListener('anyaudio:onboarding-reset',onReset)
  }, [])

  const finish = useCallback(async () => {
    setClosed(true)
    setKeyInput('')
    const ui = {onboardedVersion:ONBOARDING_VERSION}
    const token = ++completion.current
    for (const delay of [0, 350, 1500]) {
      if (delay) await new Promise(resolve => setTimeout(resolve,delay))
      if (token !== completion.current) return
      try {
        const result = await api('/config', {method:'POST',body:{patch:{ui}}})
        if (token !== completion.current) return
        primeOnboardingConfig(result.config ?? {...primed,ui:{...primed?.ui,...ui}})
        setConfig(current => ({...current,ui:{...current?.ui,...ui}}))
        return
      } catch (error) {
        if (delay === 1500) console.warn('[AnyAudio] onboarding save failed',error)
      }
    }
  }, [])
  if (!active) return null

  const installFont = () => fontTask.start(() => api('/sources/install', {method:'POST',body:{id:'generaluser'}}))
  const installSinging = () => singingTask.start(() => api('/singing/install', {method:'POST',body:{}}))
  const setup = body => svcTask.start(() => api('/svc/manage', {method:'POST',body}))
  const installEars = items => earsTask.start(() => api('/ears/install', {method:'POST',body:{items}}))
  const cancelEars = () => earsTask.start(() => api('/ears/cancel', {method:'POST',body:{jobId:earsTask.job.id}}))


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

  const fontInstalled = Boolean(fonts?.rows?.length)
  // 网盘入口：后端把 links 放在推荐数据里；官方入口由「官方下载安装」承担，
  // 这里只留网盘，url 为空的位（还没做好）不渲染。
  const fontLinks = (fonts?.available?.find(font => font.id === 'generaluser')?.links ?? [])
    .filter(link => link.url && link.label !== '官方下载')
  const packInstalled = Boolean(packs?.some((pack) => pack.id === BASE_PACK.id))
  // 3 SF2 banks + 4 VST3 instruments is seven sources, not three: the count has
  // to read both lists and dedupe identical paths (see installedSourceCount).
  const sources = installedSourceCount(fonts, vst3)
  const goTo = n => { setNote(''); setStep(n) }
  const job = fontTask.job
  if (step === 0) {
    return h(Modal, {title:'AnyAudio',step: 1,hero:HERO,onClose:finish,onNext:()=>goTo(1)},
      h('p',{style:small},t('让 Agent 帮你写歌、唱歌、编曲、配音、做剧、混音，最后在剪辑台上试听和微调。')),
      h('p',{style:small},t('它本身不带音源和音效包，需要装一次，大概 2 分钟。')))
  }
  if (step === 1) {
    return h(Modal, {title:t('装音源'),step: 2,onClose:finish,onNext:()=>goTo(2)},
      h('p',{style:small},t('乐器声音来自音源。先装一套 GeneralUser GS（32 MB）——通用音色，配乐够用。')),
      h('p',{style:small},t('插件支持两种音源：SF2 体积小、安装方便；VST3 音色真实、可调性好。')),
      h('p',{style:small},t('如需安装更多音源，到「设置 → AnyAudio → 音源」里操作。')),
      sources.total > 0 && h(Notice,null,t('已安装 {0} 个音源（SF2 {1} 个、VST3 {2} 个）', sources.total,sources.sf2,sources.vst3)),
      h(Progress,{job}),
      h('div',{style:S.row},
        fontInstalled || (job && job.status !== 'error') ? null :
          h(Btn,{kind:'primary',onClick:installFont},job ? t('重试') : t('官方下载安装')),
        ...fontLinks.map(link => h(Btn,{key:link.label,onClick:()=>window.open(link.url,'_blank','noopener,noreferrer')},t(link.label)))))
  }
  if (step === 2) {
    return h(Modal, {title:t('装音效包'),step: 3,onClose:finish,onNext:()=>goTo(3)},
      h('p',{style:S.desc},t('真实录音的音效库。基础包 BaseSFX 有 {0} 条：环境、门窗、脚步、碰撞、UI、转场。',BASE_PACK.count)),
      packInstalled && h(Notice,null,t('已安装')),
      packInstalled
        ? null
        : h(Fragment,null,
          h('p',{style:S.desc},t('建议下载基础音效包，音效的真实感会明显提升。')),
          h('p',{style:S.desc},t('解压后在「设置 → AnyAudio → 音效」里把文件夹装进来即可。')),
          h(DownloadLinks, null)))
  }
  if (step === 3) {
    return h(NarrationStep,{tts,engine,note,busy,keyInput,onPick:pickEngine,onKeyInput:setKeyInput,
      onSaveKey:saveKey,onClose:finish,onNext:()=>goTo(4)})
  }
  if (step === 4) {
    return h(SingingStep,{status:singing,svc,job:singingTask.job,svcJob:svcTask.job,sources:voicebankSources,
      onInstall:installSinging,onSetup:setup,
      onCancelSvc:()=>svcTask.start(()=>api('/svc/cancel',{method:'POST',body:{jobId:svcTask.job.id}})),
      reload:()=>{ void loadSinging(); void loadSvc() },
      onClose:finish,onNext:()=>goTo(5)})
  }
  if (step === 5) {
    return h(EarsStep,{status:ears,job:earsTask.job,conversion:svc?.installed || svcTask.job?.status==='running',
      onInstall:installEars,onCancel:cancelEars,reload:loadEars,onClose:finish,onNext:()=>goTo(6)})
  }
  const tasks = [[t('音源'),job],[t('原创路线 · SVS'),singingTask.job],
    [t('翻唱路线 · SVC'),svcTask.job],[t('耳朵'),earsTask.job]]
  const running = tasks.filter(([,task])=>task?.status==='running').map(([name])=>name)
  return h(Modal, { title: t('完成'), step: 7, onClose:finish },
    h('p',{style:small},t('以后在「设置 → AnyAudio」里改。')),
    h('p',{style:small},t('剪辑台在对话上方的标签栏里。')),
    h('p',{style:small},t('也可以直接对 Agent 说「帮我写一首歌」 或 「帮我给这段视频配音」。')),
    running.length > 0 && h(Notice,null,t('后台安装中：{0}。可在设置页查看进度。',running.join(' / '))),
    ...tasks.filter(([,task])=>task?.status==='error').map(([name,task]) =>
      h(Notice,{key:name,tone:'error'},t('{0}：{1}。请到设置页重试。',name,jobFailure(task)))))
}
