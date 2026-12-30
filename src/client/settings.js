/**
 * AnyAudio settings page.
 *
 * Registered into `settings.section`; every value is read from and written to
 * the plugin's own same-origin routes (/api/dsh-any-audio/*), which are backed by
 * one machine-wide config file — DSH's settings service is profile-scoped, so it
 * cannot be the source of truth.
 */
import { h, Fragment, useState, useEffect, useCallback, useRef, useSurface, C, S, bytes, Btn, Field, TextInput, NumberInput, Select, Switch, Notice, Card, HelpTip } from './ui.js'
import { t, jobFailure, detectLanguage, setLanguage, setLanguagePreference, language } from './i18n.js'
import { api, API } from './api.js'
import { SvcSettings } from './svc-settings.js'
import { BASE_PACK, DownloadLinks, VoicebankDownloadLinks, useVoicebankSources, installVoicebankZip } from './base-pack.js'

const GITHUB_URL = 'https://github.com/cloudoyx/any-audio'

/**
 * Sponsors shown in the settings header.
 *
 * A list rather than one hard-coded link: more than one sponsor is expected, and
 * adding one should be a line here, not a change to the rendering. `logo` is a
 * file name under `src/client/assets/`, served by the plugin's own asset route —
 * an external image URL would be blocked by the host CSP (`img-src 'self'`).
 */
const SPONSORS = [
  { id: 'x6', label: 'X6.AI', logo: 'sponsor-x6ai.png', url: 'https://console.x6.ai/register?code=8QcbHz4B' },
]

/** The sponsor strip: a quiet label and the logos, each opening in the browser. */
function SponsorStrip() {
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
    h('span', { style: { ...S.desc, fontSize: 11 } }, t('赞助')),
    ...SPONSORS.map((item) => h('button', {
      key: item.id,
      type: 'button',
      title: item.label,
      onClick: () => window.open(item.url, '_blank', 'noopener,noreferrer'),
      style: {
        display: 'inline-flex', alignItems: 'center', padding: 0,
        border: 'none', background: 'transparent', cursor: 'pointer', lineHeight: 0,
      },
    }, h('img', {
      src: `${API}/assets/${item.logo}`,
      alt: item.label,
      style: { height: 28, width: 'auto', display: 'block' },
    }))),
  )
}

/** Category badge in front of a source name: VST3 blue, SF2 green. */
function kindBadge(kind) {
  const vst3 = kind === 'vst3'
  return h('span', {
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      padding: '0 6px',
      borderRadius: 4,
      background: vst3 ? C.accent : C.good,
      color: '#fff',
      fontSize: 10,
      fontWeight: 600,
      lineHeight: '16px',
    },
  }, vst3 ? 'VST3' : 'SF2')
}

/**
 * The host's suggestion, not a rule: a plugin whose metadata declares an
 * Instrument class gets a green「音源」, one that clearly is an effect gets a
 * grey「效果器」. Anything unreadable shows nothing, and the person still picks.
 */
function suggestionBadge(recognized) {
  if (recognized !== 'instrument' && recognized !== 'effect') return null
  const instrument = recognized === 'instrument'
  return h('span', {
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      padding: '0 6px',
      borderRadius: 4,
      background: instrument ? C.good : C.soft,
      color: instrument ? '#fff' : C.muted,
      border: instrument ? 'none' : `1px solid ${C.border}`,
      fontSize: 10,
      fontWeight: 600,
      lineHeight: '16px',
      whiteSpace: 'nowrap',
    },
  }, instrument ? t('音源') : t('效果器'))
}

/**
 * 下载入口按钮：官方地址 + 网盘。url 为空的位（网盘链接还没做好）不渲染，
 * 免得点开一个空白页；label 走 t()，两种界面语言下都是同一个入口。
 */
function downloadLinks(links) {
  return (links ?? []).filter(link => link.url).map(link => h(Btn, {
    key: link.label,
    onClick: () => window.open(link.url, '_blank', 'noopener,noreferrer'),
  }, t(link.label)))
}

/**
 * 一个 SF2 的下载入口。后端把 links 放在推荐数据里；还没有这个字段时退回
 * url / manual，官方入口始终在。
 */
function fontLinks(font) {
  if (Array.isArray(font.links) && font.links.length) return font.links
  const url = font.url || font.manual
  return url ? [{ label: '官方下载', url }] : []
}

/**
 * What a person needs to know about a built-in instrument, in their words.
 * The catalog's own notes are written for the agent — measured MIDI numbers,
 * which notes are silent — and those stay out of the page.
 */
const VST3_NOTES = {
  'ample-bass-p-lite': '低音区音色有限',
  'ample-guitar-m-lite': '低音 E 弦不发声；效果音需按演奏法触发',
}

// Native disclosures keep the original inputs, selection and task listeners mounted.
function Fold({ title, desc, children }) {
  return h('details', { style: { ...S.card, display: 'block' } },
    h('summary', { style: { ...S.cardTitle, cursor: 'pointer' } }, title),
    h('div', { style: { ...S.list, marginTop: 10 } },
      desc && h('p', { style: S.desc }, desc), children),
  )
}

function FontsTab({ state, reload, notify }) {
  const [job, setJob] = useState(null)
  const [busy, setBusy] = useState('')
  const [preview, setPreview] = useState(null)
  const [picker, setPicker] = useState(null)
  const [customPath, setCustomPath] = useState('')
  const [openDetails, setOpenDetails] = useState({})
  const [showRecommended, setShowRecommended] = useState(false)
  const [vst3, setVst3] = useState(null)
  const [vst3Error, setVst3Error] = useState('')
  const [vst3Path, setVst3Path] = useState('')
  const [scanDir, setScanDir] = useState('C:\\Program Files\\Common Files\\VST3')
  const [scan, setScan] = useState(null)
  const [scanPicks, setScanPicks] = useState({})
  const [vst3Preview, setVst3Preview] = useState(null)
  const [runtime, setRuntime] = useState(null)
  const [runtimeJob, setRuntimeJob] = useState(null)
  const toggleDetails = (key) => setOpenDetails(current => ({ ...current, [key]: !current[key] }))

  // The job lives on the host, not in this component: reopening the settings
  // page must pick up an install that is still running.
  useEffect(() => {
    let cancelled = false
    api('/jobs/active?kind=install')
      .then((data) => {
        if (!cancelled && data.job) setJob(data.job)
      })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    if (!job || job.status !== 'running') return undefined
    const timer = setInterval(async () => {
      try {
        const data = await api(`/jobs?id=${encodeURIComponent(job.id)}`)
        setJob(data.job)
        if (data.job.status === 'done') {
          notify(t('音源已安装'))
          await reload()
        }
        if (data.job.status === 'error') notify(jobFailure(data.job), 'error')
      } catch (error) {
        notify(error.message, 'error')
        setJob(null)
      }
    }, 700)
    return () => clearInterval(timer)
  }, [job, reload, notify])

  // VST3 entries live in the same list as the SF2 banks: one page, one list,
  // a badge on each row. The catalog is its own route because it merges the
  // built-in entries with the plugins the person added.
  const loadVst3 = useCallback(async () => {
    try {
      const data = await api('/vst3/list')
      setVst3(data)
      setVst3Error('')
    } catch (error) {
      setVst3Error(error.message)
    }
  }, [])

  useEffect(() => { loadVst3() }, [loadVst3])

  // The VST3 render runtime is a separate install from the sound sources: the
  // sidecar needs a Python that can import pedalboard/numpy/mido, and a machine
  // that only installed the plugin has none. Status has its own route, and the
  // install is a host job, so reopening settings must pick up a running one.
  const loadRuntime = useCallback(async () => {
    try {
      setRuntime(await api('/vst3/status'))
    } catch (error) {
      setRuntime({ ok: false, error: error.message })
    }
  }, [])

  useEffect(() => { loadRuntime() }, [loadRuntime])

  useEffect(() => {
    let cancelled = false
    api('/jobs/active?kind=vst3-install')
      .then((data) => { if (!cancelled && data.job) setRuntimeJob(data.job) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    if (!runtimeJob || runtimeJob.status !== 'running') return undefined
    const timer = setInterval(async () => {
      try {
        const data = await api(`/jobs?id=${encodeURIComponent(runtimeJob.id)}`)
        setRuntimeJob(data.job)
        if (data.job.status === 'done') {
          notify(t('VST3 运行时已安装'))
          await loadRuntime()
        }
        if (data.job.status === 'error') notify(jobFailure(data.job), 'error')
      } catch (error) {
        notify(error.message, 'error')
        setRuntimeJob(null)
      }
    }, 700)
    return () => clearInterval(timer)
  }, [runtimeJob, loadRuntime, notify])

  async function installRuntime() {
    setBusy('vst3-install')
    try {
      const data = await api('/vst3/install', { method: 'POST', body: {} })
      setRuntimeJob(data.job)
      notify(data.reused ? t('已有一个下载任务在进行') : t('安装已开始，关掉设置页后仍会继续'))
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  async function install(body) {
    setBusy(`install:${body.id || body.fromPath || 'custom'}`)
    try {
      const data = await api('/sources/install', { method: 'POST', body })
      setJob(data.job)
      notify(data.reused ? t('已有一个下载任务在进行') : t('开始下载，关掉设置页后仍会继续'))
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  async function act(kind, body) {
    setBusy(`${kind}:${body.path}`)
    try {
      const data = await api(`/sources/${kind}`, { method: 'POST', body })
      if (kind === 'preview') setPreview(data)
      else {
        notify(kind === 'verify' ? (data.ok ? t('校验通过') : t('校验失败：文件与记录不一致')) : t('已处理'))
        await reload()
      }
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  // Choosing the default bank had no control at all: the page only showed the
  // path a render would use, which is the fallback when nothing is configured —
  // so a person could read "默认音源：GeneralUser" and believe they had chosen it
  // while every tool still reported "not set" (improvement plan 04).
  async function setDefault(font) {
    const value = font.recommendedId || font.path
    setBusy(`default:${font.path}`)
    try {
      await api('/config', { method: 'POST', body: { patch: { music: { font: value } } } })
      notify(t('已设为鼓组音源'))
      await reload()
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  // The bank a render actually lands on, not the one that was chosen: with
  // nothing chosen the host picks one, and the page has to say which. Comparing
  // against `configured` left every row unmarked until someone pressed the
  // button, which is exactly the question "which one is the default?".
  const isDefault = (font) => Boolean(fonts.defaultPath) && fonts.defaultPath === font.path

  async function runPreview(path, program) {
    setBusy(`preview:${path}:${program}`)
    try {
      const data = await api('/sources/preview', { method: 'POST', body: { path, program } })
      setPreview(data)
      notify(t('试听已生成'))
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  async function openPreview(path) {
    setBusy(`presets:${path}`)
    try {
      const data = await api(`/sources/presets?path=${encodeURIComponent(path)}`)
      const list = data.presets || []
      if (list.length === 0) {
        notify(t('这个音源没有可试听的旋律预设'), 'error')
        return
      }
      setPicker({ path, presets: list, program: list[0].program })
      await runPreview(path, list[0].program)
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  function selectProgram(program) {
    if (!picker) return
    setPicker({ ...picker, program })
    void runPreview(picker.path, program)
  }

  // The host renders a short arpeggio now, so the page only names the plugin.
  async function testVst3(plugin) {
    setBusy(`vst3:test:${plugin.id}`)
    try {
      const data = await api('/vst3/test', { method: 'POST', body: { plugin: plugin.id } })
      setVst3Preview({ ...data, pluginId: plugin.id })
      notify(t('试听已生成'))
    } catch (error) {
      notify(t('试听失败：{0}', error.message), 'error')
    } finally {
      setBusy('')
    }
  }

  async function addVst3(path, name, vendor) {
    setBusy(`vst3:add:${path}`)
    try {
      await api('/vst3/add', { method: 'POST', body: { path, name, vendor } })
      notify(t('已添加 VST3 音源'))
      await loadVst3()
    } catch (error) {
      // Adding the same path twice is refused by the host; the reason has to
      // reach the person instead of the button looking dead.
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  async function removeVst3(plugin) {
    setBusy(`vst3:remove:${plugin.plugin}`)
    try {
      await api('/vst3/remove', { method: 'POST', body: { path: plugin.plugin } })
      notify(t('已移除 VST3 音源'))
      await loadVst3()
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  async function scanVst3() {
    setBusy('vst3:scan')
    try {
      const data = await api('/vst3/scan', { method: 'POST', body: { dir: scanDir.trim() || undefined } })
      setScan(data)
      // Only what the plugin itself declares as an instrument starts checked;
      // a plugin the host recognises as an instrument counts too. Effect
      // plugins (Waves, Valhalla, FabFilter …) and single files with no
      // metadata stay unchecked, and the person decides.
      setScanPicks(Object.fromEntries((data.plugins ?? []).map(item => [
        item.path,
        item.declaredInstrument === true || item.recognized === 'instrument',
      ])))
      notify(t('扫描到 {0} 个 VST3 插件', data.plugins.length))
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  /** Add every checked scan result in one go; unchecked rows are skipped. */
  async function addPicked() {
    const picked = (scan?.plugins ?? []).filter(item => scanPicks[item.path]
      && !vst3Plugins.some(plugin => plugin.plugin.toLowerCase() === item.path.toLowerCase()))
    if (picked.length === 0) return
    setBusy('vst3:add:batch')
    let added = 0
    try {
      for (const item of picked) {
        await api('/vst3/add', { method: 'POST', body: { path: item.path, name: item.name, vendor: item.vendor } })
        added++
      }
      notify(t('已添加 {0} 个 VST3 音源', added))
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
      await loadVst3()
    }
  }

  const fonts = state.fonts
  const libraryDir = fonts.libraryDir || fonts.directories?.[0] || ''
  const percent = job && job.total ? (job.received / job.total) * 100 : 0
  const installing = Boolean(job && job.status === 'running')
  // A recommendation is an offer, not a catalogue: once the bank is installed it
  // belongs in the list below, and leaving it here only pushes the ones the
  // person can still add further down the page.
  const missingRecommended = fonts.available.filter(font => !fonts.rows.some(row => row.recommendedId === font.id))
  const vst3Plugins = vst3?.plugins ?? []
  // 推荐位固定五个：三个 SF2（通用 + 两个特色）+ Dexed + Grand Piano，装一个少一个。
  // 内置档案里带下载链接的才是推荐位：ABPL/AGML 没有链接，只在下面的自定义安装里出现。
  const recommendedVst3 = vst3Plugins.filter(plugin => plugin.links?.length && !plugin.installed)
  const allRecommendedInstalled = fonts.available.length > 0 && missingRecommended.length === 0 && recommendedVst3.length === 0
  const recommendedShown = showRecommended ? fonts.available : missingRecommended
  const recommendedVst3Shown = showRecommended ? vst3Plugins.filter(plugin => plugin.links?.length) : recommendedVst3
  // 已安装卡只列真的在这台机器上的：catalog 条目装没装由 installed 说了算。
  const installedVst3 = vst3Plugins.filter(plugin => plugin.installed)
  const scanPlugins = scan?.plugins ?? []
  const pickedCount = scanPlugins.filter(item => scanPicks[item.path]
    && !vst3Plugins.some(plugin => plugin.plugin.toLowerCase() === item.path.toLowerCase())).length
  const runtimeInstalled = Boolean(runtime?.runtime?.installed)
  const runtimeReady = Boolean(runtime?.ready)
  const runtimeInstalling = Boolean(runtimeJob && runtimeJob.status === 'running')
  const runtimePercent = runtimeJob?.status === 'done'
    ? 100
    : runtimeJob && runtimeJob.total ? (runtimeJob.received / runtimeJob.total) * 100 : 0
  const runtimeDeps = runtime?.deps ?? {}

  function renderFontRow(row) {
    const recommended = fonts.available.find(font => font.id === row.recommendedId)
    const label = recommended?.name ?? row.name
    const open = Boolean(openDetails[row.path])
    return h('div', { key: `sf2:${row.path}`, style: S.item },
      h('div', { style: S.itemHead },
        kindBadge('sf2'),
        h('span', { style: { fontWeight: 600 } }, label),
        isDefault(row) ? h('span', { style: S.chip }, t('鼓组音源')) : null,
        row.status === 'ok' ? null : h('span', { style: S.chip }, row.status === 'modified' ? t('文件被修改') : t('已安装（未登记）')),
        h('span', { style: { flex: 1 } }),
        h(Btn, { onClick: () => openPreview(row.path) }, t('试听')),
        // No button on the row that already is the default: a control that
        // does nothing is worse than no control.
        isDefault(row) ? null : h(Btn, { onClick: () => setDefault(row) }, t('设为鼓组音源')),
        h(Btn, { onClick: () => { if (window.confirm(t('删除 {0} 的文件？\n\n之后需要重新下载才能使用。', label))) act('remove', { path: row.path, removeFile: true }) } }, t('删除')),
        h(Btn, { onClick: () => toggleDetails(row.path) }, open ? t('收起') : t('详情')),
      ),
      open ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        recommended?.tagline ? h('div', { style: S.desc }, t(recommended.tagline)) : null,
        h('div', { style: S.mono }, row.path),
        h('div', { style: S.desc }, bytes(row.bytes)),
        row.sha256 ? h('div', { style: S.mono }, t('SHA-256：{0}…（{1}）', row.sha256.slice(0, 24), row.status === 'ok' ? t('记录一致') : t('与记录不一致'))) : null,
        h('div', { style: S.row }, h(Btn, { onClick: () => act('verify', { path: row.path }) }, t('校验'))),
      ) : null,
    )
  }

  /** 详情折叠里的内容：已安装卡和推荐卡说的是同一件事。 */
  function vst3DetailLines(plugin) {
    const scanned = plugin.kind === 'scanned'
    const note = VST3_NOTES[plugin.id] ?? (scanned ? '扫描条目：音域与演奏法未实测。' : '')
    return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
      h('div', { style: S.desc }, plugin.range ? t('音域：实测 MIDI {0}–{1}', plugin.range.low, plugin.range.high) : t('音域：未实测')),
      h('div', { style: S.desc }, t('演奏法：{0} 个', plugin.articulations.length)),
      h('div', { style: S.desc }, t('效果音：{0} 个', plugin.fxSounds.length)),
      plugin.timbres?.length
        ? h('div', { style: S.desc }, t('音色：{0} 个 — {1}', plugin.timbres.length, plugin.timbres.slice(0, 16).map(timbre => timbre.name).join(' · ') + (plugin.timbres.length > 16 ? ' …' : '')))
        : null,
      note ? h('div', { style: S.desc }, t(note)) : null,
      scanned ? h('div', { style: S.desc }, t('只能显式指定，不参与自动选源。')) : null,
      h('div', { style: S.mono }, plugin.plugin),
    )
  }

  function renderVst3Row(plugin) {
    const scanned = plugin.kind === 'scanned'
    const open = Boolean(openDetails[`vst3:${plugin.id}`])
    const playing = vst3Preview?.pluginId === plugin.id
    return h('div', { key: `vst3:${plugin.id}`, style: S.item },
      h('div', { style: S.itemHead },
        kindBadge('vst3'),
        h('span', { style: { fontWeight: 600 } }, plugin.name),
        suggestionBadge(plugin.recognized),
        plugin.vendor && plugin.vendor !== '未知' ? h('span', { style: S.chip }, plugin.vendor) : null,
        scanned ? h('span', { style: S.chip }, t('未实测')) : null,
        h('span', { style: { flex: 1 } }),
        // One render at a time: the sidecar serialises them anyway, and a
        // second click while the first is warming up would just queue.
        h(Btn, { kind: 'primary', disabled: Boolean(busy), onClick: () => testVst3(plugin) }, busy === `vst3:test:${plugin.id}` ? t('渲染中…') : t('试听')),
        h(Btn, { disabled: busy === `vst3:remove:${plugin.plugin}`, onClick: () => removeVst3(plugin) }, t('移除')),
        h(Btn, { onClick: () => toggleDetails(`vst3:${plugin.id}`) }, open ? t('收起') : t('详情')),
      ),
      open ? vst3DetailLines(plugin) : null,
      playing ? h('audio', { controls: true, autoPlay: true, src: vst3Preview.url, style: S.audio }) : null,
    )
  }

  /** 推荐位的一行：徽章 + 名称 + 大小 + 状态 + 下载入口 + 详情；装好后不再显示入口。 */
  function renderRecommendedFont(font) {
    const installed = fonts.rows.find(row => row.recommendedId === font.id)
    const key = `rec:${font.id}`
    const open = Boolean(openDetails[key])
    return h('div', { key: font.id, style: S.item },
      h('div', { style: S.itemHead },
        kindBadge('sf2'),
        h('span', { style: { fontWeight: 600 } }, font.name),
        h('span', { style: S.mono }, bytes(font.bytes)),
        h('span', { style: S.chip }, installed ? t('已安装') : t('未安装')),
        font.default ? h('span', { style: S.chip }, t('默认')) : null,
        h('span', { style: { flex: 1 } }),
        h(Btn, { onClick: () => toggleDetails(key) }, open ? t('收起') : t('详情')),
      ),
      h('div', { style: S.row },
        font.tagline ? h('span', { style: S.desc }, t(font.tagline)) : null,
        h('span', { style: { flex: 1 } }),
        installed ? null : downloadLinks(fontLinks(font)),
      ),
      open ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
        h('div', { style: S.mono }, t('许可证：{0}', font.license)),
        font.manual ? h('div', { style: S.mono }, t('手动下载：{0}', font.manual)) : null,
        font.manual ? h('div', { style: S.mono }, t('安装说明：解压后把 .sf2 放到 {0}，文件名保持 {1}', libraryDir || t('未设置'), font.file)) : null,
        installed?.sha256 ? h('div', { style: S.mono }, t('SHA-256：{0}…（{1}）', installed.sha256.slice(0, 24), installed.status === 'ok' ? t('记录一致') : t('与记录不一致'))) : null,
      ) : null,
    )
  }

  /** 推荐位的 VST3 一行：厂商代替大小，详情与已安装卡共用。 */
  function renderRecommendedVst3(plugin) {
    const key = `rec:${plugin.id}`
    const open = Boolean(openDetails[key])
    return h('div', { key: `vst3:${plugin.id}`, style: S.item },
      h('div', { style: S.itemHead },
        kindBadge('vst3'),
        h('span', { style: { fontWeight: 600 } }, plugin.name),
        plugin.vendor && plugin.vendor !== '未知' ? h('span', { style: S.chip }, plugin.vendor) : null,
        h('span', { style: S.chip }, plugin.installed ? t('已安装') : t('未安装')),
        h('span', { style: { flex: 1 } }),
        h(Btn, { onClick: () => toggleDetails(key) }, open ? t('收起') : t('详情')),
      ),
      h('div', { style: S.row },
        h('span', { style: S.desc }, t('VST3 插件，需要先装运行时。')),
        h('span', { style: { flex: 1 } }),
        plugin.installed ? null : downloadLinks(plugin.links),
      ),
      open ? vst3DetailLines(plugin) : null,
    )
  }

  return h(Fragment, null,
    h('div', { 'aria-label': t('音源介绍') },
      h('div', { style: S.grid2 },
        h('div', { style: S.item },
          h('div', { style: S.itemHead },
            kindBadge('sf2'),
            h('span', { style: { fontWeight: 600 } }, t('SoundFont')),
          ),
          h('div', { style: S.desc }, t('体积小、安装方便，一个文件即装即用。')),
        ),
        h('div', { style: S.item },
          h('div', { style: S.itemHead },
            kindBadge('vst3'),
            h('span', { style: { fontWeight: 600 } }, t('虚拟乐器插件')),
          ),
          h('div', { style: S.desc }, t('音色真实、可调性好，需要先装运行时。')),
        ),
      ),
    ),
    h(Card, {
      inline: true,
      title: t('推荐音源'),
      right: h('div', { style: S.row },
        !allRecommendedInstalled || showRecommended
          ? h(Btn, { onClick: () => setShowRecommended(!showRecommended) }, showRecommended ? t('收起') : t('查看全部')) : null,
        h(Btn, { onClick: reload }, t('刷新'))),
    },
      job ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h('div', { style: { ...S.row, justifyContent: 'space-between' } },
          h('span', { style: S.label }, job.status === 'running' ? `${t('正在安装')}${job.label ? ` ${job.label}` : ''}${job.total ? ` ${Math.round(percent)}%` : ''}` : job.status === 'done' ? t('完成：{0}', job.message || t('已安装')) : t('失败：{0}', jobFailure(job))),
          job.total ? h('span', { style: S.mono }, `${bytes(job.received)} / ${bytes(job.total)}`) : null,
        ),
        h('div', { style: S.bar }, h('div', { style: S.barFill(percent) })),
      ) : null,
      allRecommendedInstalled && !showRecommended
        ? h('div', { style: S.row },
          h('span', { style: S.desc }, t('推荐音源已全部安装')),
          h(Btn, { onClick: () => setShowRecommended(true) }, t('查看')),
        )
        : h('div', { style: S.list },
          recommendedShown.map(renderRecommendedFont),
          recommendedVst3Shown.map(renderRecommendedVst3),
        ),
    ),
    h(Card, { inline: true, title: t('已安装'), desc: t('这些音源已经在这台机器上，可以直接用。') },
      preview ? h('div', { style: { ...S.item } },
        picker && picker.presets.length > 1
          ? h('div', { style: S.row },
            h('span', { style: S.label }, t('预设')),
            h(Select, {
              value: String(picker.program),
              onChange: value => selectProgram(Number(value)),
              options: picker.presets.map(preset => ({
                value: String(preset.program),
                label: `${preset.program} · ${preset.name} (${preset.family})`,
              })),
            }),
          )
          : null,
        h('audio', { controls: true, autoPlay: true, src: preview.url, style: S.audio }),
      ) : null,
      vst3Error ? h(Notice, { tone: 'error' }, t('读取音源档案失败：{0}', vst3Error)) : null,
      !vst3 && !vst3Error ? h('p', { style: S.desc }, t('正在读取音源档案…')) : null,
      fonts.rows.length === 0 && installedVst3.length === 0
        ? h('p', { style: S.desc }, t('还没有安装任何音源。从上面的推荐里挑一套，或在下面按文件安装。'))
        : h('div', { style: S.list }, [...fonts.rows.map(renderFontRow), ...installedVst3.map(renderVst3Row)]),
    ),
    h(Fold, { title: t('安装自定义音源'), desc: t('导入音色文件，或扫描本机的虚拟乐器。') },
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('span', { style: S.cardTitle }, 'SF2 / SF3 / DLS'),
        h('div', { style: S.row },
          h('div', { style: { flex: '1 1 240px', minWidth: 0 } },
            h(TextInput, { value: customPath, onChange: setCustomPath, placeholder: t('粘贴 .sf2 / .sf3 / .dls 文件路径') }),
          ),
          h(Btn, { disabled: !customPath.trim() || installing || busy.startsWith('install:'), onClick: () => install({ fromPath: customPath.trim() }) }, t('安装')),
        ),
      ),
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
        h('span', { style: S.cardTitle }, t('VST3 插件')),
        h('div', { style: S.row },
          h('div', { style: { flex: '1 1 240px', minWidth: 0 } },
            h(TextInput, { value: vst3Path, onChange: setVst3Path, placeholder: t('粘贴 .vst3 插件路径') }),
          ),
          h(Btn, { disabled: !vst3Path.trim() || busy.startsWith('vst3:add:'), onClick: () => addVst3(vst3Path.trim()) }, t('添加')),
        ),
        h('div', { style: S.row },
          h('div', { style: { flex: '1 1 240px', minWidth: 0 } },
            h(TextInput, { value: scanDir, onChange: setScanDir, placeholder: t('扫描目录') }),
          ),
          h(Btn, { disabled: busy === 'vst3:scan', onClick: scanVst3 }, busy === 'vst3:scan' ? t('扫描中…') : t('扫描')),
        ),
        scan ? h('div', { style: S.list },
          h('div', { style: S.row },
            h('span', { style: S.desc }, t('扫描到 {0} 个插件（{1}）', scan.plugins.length, scan.dir)),
            h('span', { style: { flex: 1 } }),
            h(Btn, { kind: 'primary', disabled: pickedCount === 0 || Boolean(busy), onClick: addPicked }, t('添加选中（{0}）', pickedCount)),
          ),
          scan.plugins.length === 0 ? h('p', { style: S.desc }, t('这个目录里没有可用的 VST3 插件。')) : null,
          ...scan.plugins.map(item => {
            const added = vst3Plugins.some(plugin => plugin.plugin.toLowerCase() === item.path.toLowerCase())
            const picked = Boolean(scanPicks[item.path])
            return h('div', { key: item.path, style: S.item },
              h('div', { style: S.itemHead },
                h('input', {
                  type: 'checkbox',
                  checked: picked,
                  disabled: added,
                  onChange: event => setScanPicks(current => ({ ...current, [item.path]: event.target.checked })),
                }),
                h('span', { style: { fontWeight: 600 } }, item.name),
                suggestionBadge(item.recognized),
                item.vendor ? h('span', { style: S.chip }, item.vendor) : null,
                h('span', { style: S.desc }, item.form === 'single' ? t('单文件') : t('目录包')),
                added ? h('span', { style: S.chip }, t('已添加')) : null,
                h('span', { style: { flex: 1 } }),
                h(Btn, { disabled: added || !picked || busy === `vst3:add:${item.path}`, onClick: () => addVst3(item.path, item.name, item.vendor) }, t('添加')),
              ),
            )
          }),
        ) : null,
      ),
    ),
    h(Card, { title: t('VST3 运行环境') },
      h('div', { style: S.list },
        runtime === null
          ? h('p', { style: S.desc }, t('正在检测…'))
          : runtime.ok === false
            ? h(Notice, { tone: 'error' }, t('状态检测失败：{0}', runtime.error))
            : h(Fragment, null,
              h('div', { style: S.row },
                h('span', { style: S.label }, t('运行时')),
                h('span', {
                  style: runtimeInstalled && !runtimeInstalling
                    ? { ...S.chip, borderColor: C.good, color: C.good }
                    : S.chip,
                }, runtimeInstalling ? t('安装中') : runtimeInstalled ? t('已安装') : t('未安装')),
                runtime.runtime?.version ? h('span', { style: S.mono }, t('版本：{0}', runtime.runtime.version)) : null,
                h('span', { style: { flex: 1 } }),
                runtimeReady ? null : h(Btn, {
                  kind: 'primary',
                  disabled: runtimeInstalling || busy === 'vst3-install',
                  onClick: installRuntime,
                }, t('安装运行时')),
              ),
              h('details', null,
                h('summary', { style: { ...S.desc, cursor: 'pointer' } }, t('依赖检查')),
                h('div', { style: S.row },
                h('span', { style: S.label }, t('依赖')),
                ...['pedalboard', 'numpy', 'mido'].map(name => h('span', {
                  key: name,
                  style: {
                    ...S.chip,
                    borderColor: runtimeDeps[name] ? C.good : C.border,
                    color: runtimeDeps[name] ? C.good : C.muted,
                  },
                }, name)),
                ),
              ),
              runtimeInstalled && !runtimeReady && !runtimeInstalling
                ? h('div', { style: S.desc }, t('运行时已装好，但依赖不全；点「安装运行时」补齐。'))
                : null,
              runtimeJob && runtimeJob.status !== 'error'
                ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                  h('div', { style: { ...S.row, justifyContent: 'space-between' } },
                    h('span', { style: S.label }, runtimeJob.status === 'running'
                      ? `${t('正在安装')}${runtimeJob.total ? ` ${Math.round(runtimePercent)}%` : ''}${runtimeJob.message ? ` · ${runtimeJob.message}` : ''}`
                      : t('完成：{0}', t('已安装'))),
                    runtimeJob.total ? h('span', { style: S.mono }, `${bytes(runtimeJob.received)} / ${bytes(runtimeJob.total)}`) : null,
                  ),
                  h('div', { style: S.bar }, h('div', { style: S.barFill(runtimePercent) })),
                )
                : null,
              runtimeJob?.status === 'error'
                ? h(Notice, { tone: 'error' }, t('安装失败：{0}', jobFailure(runtimeJob)))
                : null,
            ),
      ),
    ),
    h(Fold, { title: t('音源目录') },
      h('div', { style: S.item },
        h('div', { style: S.itemHead },
          kindBadge('sf2'),
          h('span', { style: { fontWeight: 600 } }, t('SF2 音源库')),
        ),
        h('div', { style: { ...S.mono, whiteSpace: 'pre-wrap' } }, fonts.directories.join('\n')),
        // "默认音源" used to show the path a render would land on, which is the
        // fallback when nothing was chosen. Naming both makes "did I set one?"
        // answerable from this page (improvement plan 04).
        h('div', { style: S.desc }, fonts.configured
          ? t('你选的默认音源：{0}', fonts.configured)
          : t('默认音源：{0}（自动选择）', fonts.defaultPath || t('未安装音源'))),
      ),
      h('div', { style: S.item },
        h('div', { style: S.itemHead },
          kindBadge('vst3'),
          h('span', { style: { fontWeight: 600 } }, t('VST3 插件')),
          h('span', { style: S.chip }, t('已有 {0} 个接入本插件', vst3Plugins.length)),
        ),
        h('div', { style: S.desc }, t('无统一目录：插件装在系统 VST3 目录，通过上方扫描或添加登记。')),
        vst3Plugins.length === 0 ? h('div', { style: S.desc }, t('扫描后勾选并点「添加」即可接入')) : null,
      ),
    ),
  )
}

function TtsTab({ state, reload, notify }) {
  const [form, setForm] = useState(() => (state?.config?.tts ? JSON.parse(JSON.stringify(state.config.tts)) : null))
  const [keyInput, setKeyInput] = useState('')
  const [busy, setBusy] = useState('')
  const [previewText, setPreviewText] = useState(() => state?.config?.tts?.previewText ?? '')
  const [preview, setPreview] = useState(null)
  const [showKey, setShowKey] = useState(false)

  useEffect(() => {
    if (!form && state?.config) {
      setForm(JSON.parse(JSON.stringify(state.config.tts)))
      setPreviewText(state.config.tts.previewText)
    }
  }, [state, form])

  if (!form) return null
  const provider = form.provider
  const set = (path, value) => setForm(current => {
    const next = JSON.parse(JSON.stringify(current))
    const keys = path.split('.')
    let cursor = next
    for (let index = 0; index < keys.length - 1; index++) cursor = cursor[keys[index]] = cursor[keys[index]] || {}
    cursor[keys[keys.length - 1]] = value
    return next
  })

  async function save() {
    setBusy('save')
    try {
      await api('/config', { method: 'POST', body: { patch: { tts: form } } })
      notify(t('已保存为默认值（新任务生效，正在运行的任务不受影响）'))
      await reload()
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  async function saveKey() {
    setBusy('key')
    try {
      await api('/credentials/set', { method: 'POST', body: { provider, value: keyInput } })
      setKeyInput('')
      notify(t('Key 已保存到 DSH 凭据库'))
      await reload()
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  async function clearKey() {
    setBusy('key')
    try {
      await api('/credentials/unset', { method: 'POST', body: { provider } })
      notify(t('Key 已删除'))
      await reload()
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  async function test() {
    setBusy('preview')
    try {
      const data = await api('/tts/preview', { method: 'POST', body: { provider, voice: form[provider]?.voice ?? '', text: previewText } })
      setPreview(data)
      notify(t('试听已生成'))
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  const engines = state.tts.providers
  const engine = engines.find(item => item.id === provider) ?? engines[0]
  const voices = engine?.voices ?? []
  const savedProvider = state.config.tts.provider
  const savedEngine = engines.find(item => item.id === savedProvider)
  const savedVoice = state.config.tts[savedProvider]?.voice ?? ''
  // Which engines the person can actually reach right now. MiMo needs a saved
  // key; DeepSeek needs the DSH sign-in. Edge needs neither, so it never shows
  // a readiness line.
  const keyReady = {
    mimo: Boolean(state.tts.mimoConfigured),
    deepseek: Boolean(state.tts.deepseekConfigured),
  }

  return h(Card, { title: t('配音（TTS）') },
    h('div', { style: S.grid2 },
      h(Field, { label: t('引擎') },
        h(Select, {
          value: provider,
          onChange: value => set('provider', value),
          options: engines.map(item => ({ value: item.id, label: item.label })),
        }),
      ),
      h(Field, { label: t('音色') },
        h(Select, {
          value: form[provider]?.voice ?? voices[0] ?? '',
          onChange: value => set(`${provider}.voice`, value),
          options: voices.map(voice => ({ value: voice, label: voice })),
        }),
      ),
    ),
    provider === 'deepseek'
      ? h('div', { style: S.row },
        h('span', { style: S.label }, state.tts.deepseekConfigured ? t('使用本机 DeepSeek 账号，无需配置') : t('未检测到 DeepSeek 账号，请先在 DSH 里登录')),
      )
      : provider === 'mimo'
        ? h('div', { style: S.row },
          h('span', { style: S.label }, state.tts.mimoConfigured ? t('Key 已配置') : t('Key 未配置')),
          state.tts.mimoConfigured && !showKey
            ? h(Btn, { onClick: () => setShowKey(true) }, t('更换'))
            : h(Fragment, null,
              h(TextInput, { value: keyInput, onChange: setKeyInput, type: 'password', placeholder: t('粘贴 Open Platform API Key') }),
              h(Btn, { kind: 'primary', disabled: !keyInput.trim() || busy === 'key', onClick: saveKey }, t('保存')),
            ),
          state.tts.mimoConfigured ? h(Btn, { disabled: busy === 'key', onClick: clearKey }, t('删除')) : null,
        )
        : null,
    h(Fold, { title: t('更多设置') },
      provider === 'edge'
        ? h(Fragment, null,
          h(Field, { label: t('代理（可选）'), hint: t('国内网络必要时填 http://127.0.0.1:7890') }, h(TextInput, { value: form.edge.proxy, onChange: value => set('edge.proxy', value) })),
        )
        : provider === 'deepseek'
          ? h(Fragment, null,
            h(Field, { label: t('API 地址'), hint: t('一般不需要修改') }, h(TextInput, { value: form.deepseek.baseUrl, onChange: value => set('deepseek.baseUrl', value) })),
            h(Field, { label: t('代理（可选）'), hint: t('默认直连') }, h(TextInput, { value: form.deepseek.proxy, onChange: value => set('deepseek.proxy', value) })),
          )
          : h(Fragment, null,
            h(Field, { label: t('模型'), hint: t('默认 mimo-v2.5-tts') }, h(TextInput, { value: form.mimo.model, onChange: value => set('mimo.model', value) })),
            h(Field, { label: t('API 地址'), hint: t('一般不需要修改') }, h(TextInput, { value: form.mimo.baseUrl, onChange: value => set('mimo.baseUrl', value) })),
            h(Field, { label: t('代理（可选）'), hint: t('默认直连；系统代理会改写 MiMo 请求时再填') }, h(TextInput, { value: form.mimo.proxy, onChange: value => set('mimo.proxy', value) })),
          ),
    ),
    h('div', { style: { borderTop: `1px solid ${C.border}`, paddingTop: 10, display: 'flex', flexDirection: 'column', gap: 8 } },
      h('textarea', {
        value: previewText,
        onChange: event => setPreviewText(event.target.value),
        rows: 3,
        style: { ...S.input, resize: 'vertical' },
      }),
      h('div', { style: S.row },
        h(Btn, { kind: 'primary', disabled: busy === 'preview' || !previewText.trim(), onClick: test }, busy === 'preview' ? t('生成中…') : t('生成试听')),
        provider === 'deepseek' && !keyReady.deepseek ? h('span', { style: S.desc }, t('先登录 DSH 才能试听 DeepSeek')) : null,
        provider === 'mimo' && !keyReady.mimo ? h('span', { style: S.desc }, t('先保存 Key 才能试听 MiMo')) : null,
      ),
      preview ? h('div', { style: S.item },
        h('div', { style: S.itemHead }, h('span', null, preview.label), h('span', { style: S.mono }, `${preview.durationSec}s · ${preview.peakDb} dBFS`)),
        h('audio', { controls: true, autoPlay: true, src: preview.url, style: S.audio }),
      ) : null,
    ),
    h('div', { style: { borderTop: `1px solid ${C.border}`, paddingTop: 10, ...S.row, justifyContent: 'space-between' } },
      h('span', { style: S.desc }, t('当前默认：{0} · {1}', savedEngine?.label ?? savedProvider, savedVoice)),
      h(Btn, { disabled: busy === 'save', onClick: save }, t('保存为默认配置')),
    ),
  )
}

/**
 * Singing engine settings. Four controls only — engine status, install
 * progress, voicebank and device. There is deliberately no "synthesis mode"
 * switch: the tool sings one way (split at rests into phrases), and a toggle
 * that never changes the outcome is worse than no toggle.
 */
function SingingTab({ state, reload, notify }) {
  const [route, setRoute] = useState('svs')
  const [conversion, setConversion] = useState(null)
  const [form, setForm] = useState(() => (state?.config?.singing ? JSON.parse(JSON.stringify(state.config.singing)) : null))
  const [status, setStatus] = useState(null)
  const [voices, setVoices] = useState([])
  const [voiceError, setVoiceError] = useState('')
  const [job, setJob] = useState(null)
  const [gpuStatus, setGpuStatus] = useState(null)
  const [gpuJob, setGpuJob] = useState(null)
  const [busy, setBusy] = useState('')
  const [zipPath, setZipPath] = useState('')
  const voicebankSources = useVoicebankSources()

  const loadStatus = useCallback(async () => {
    try {
      setStatus(await api('/singing/status'))
    } catch (error) {
      setStatus({ ok: false, error: error.message })
    }
  }, [])
  const loadVoices = useCallback(async () => {
    try {
      const data = await api('/singing/voices')
      setVoices(data.voices ?? [])
      setVoiceError('')
    } catch (error) {
      setVoiceError(error.message)
    }
  }, [])
  const loadGpuStatus = useCallback(async () => {
    try {
      setGpuStatus(await api('/singing/gpu-status'))
    } catch (error) {
      setGpuStatus({ ok: false, error: error.message })
    }
  }, [])

  useEffect(() => { void loadStatus(); void loadVoices(); void loadGpuStatus() }, [loadStatus, loadVoices, loadGpuStatus])
  useEffect(() => {
    if (!form && state?.config?.singing) setForm(JSON.parse(JSON.stringify(state.config.singing)))
  }, [state, form])

  // Like the font installer, the job lives on the host: reopening settings must
  // pick up an install that is still running.
  useEffect(() => {
    let cancelled = false
    api('/jobs/active?kind=singing-install')
      .then((data) => { if (!cancelled && data.job) setJob(data.job) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])
  useEffect(() => {
    if (!job || job.status !== 'running') return undefined
    const timer = setInterval(async () => {
      try {
        const data = await api(`/jobs?id=${encodeURIComponent(job.id)}`)
        setJob(data.job)
        if (data.job.status === 'done') {
          notify(t('唱歌环境已安装'))
          await loadStatus()
          await loadVoices()
          await reload()
        }
        if (data.job.status === 'error') notify(jobFailure(data.job), 'error')
      } catch (error) {
        notify(error.message, 'error')
        setJob(null)
      }
    }, 700)
    return () => clearInterval(timer)
  }, [job, loadStatus, loadVoices, reload, notify])

  // The GPU install is its own host job: it survives closing this page, so the
  // running job has to be rediscovered when settings opens again.
  useEffect(() => {
    let cancelled = false
    api('/jobs/active?kind=singing-gpu-install')
      .then((data) => { if (!cancelled && data.job) setGpuJob(data.job) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])
  useEffect(() => {
    if (!gpuJob || gpuJob.status !== 'running') return undefined
    const timer = setInterval(async () => {
      try {
        const data = await api(`/jobs?id=${encodeURIComponent(gpuJob.id)}`)
        setGpuJob(data.job)
        if (data.job.status === 'done') {
          notify(t('显卡组件已安装'))
          await loadGpuStatus()
        }
        if (data.job.status === 'error') notify(jobFailure(data.job), 'error')
      } catch (error) {
        notify(error.message, 'error')
        setGpuJob(null)
      }
    }, 700)
    return () => clearInterval(timer)
  }, [gpuJob, loadGpuStatus, notify])

  if (!form) return null

  async function save(patch) {
    setBusy('save')
    try {
      const singing = { ...form, ...patch }
      await api('/config', { method: 'POST', body: { patch: { singing } } })
      setForm(singing)
      notify(t('已保存为默认值（新任务生效，正在运行的任务不受影响）'))
      await reload()
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  async function install() {
    setBusy('install')
    try {
      const data = await api('/singing/install', { method: 'POST', body: {} })
      setJob(data.job)
      notify(data.reused ? t('已有一个下载任务在进行') : t('安装已开始，关掉设置页后仍会继续'))
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  // Choosing the GPU is a commitment: the component is a ~216 MB download and
  // takes a while. Ask first, and say plainly that until it finishes every
  // request still runs on CPU and that closing this page will not stop it.
  async function chooseDevice(value) {
    if (value === 'cuda' && !gpuInstalled && !gpuInstalling) {
      const ok = window.confirm(t('选显卡需要先下载显卡组件（约 216 MB），耗时较久。下载期间仍按 CPU 运行；现在关闭设置页也会在后台继续。现在开始下载？'))
      if (!ok) return
      setBusy('gpu-install')
      try {
        const data = await api('/singing/gpu-install', { method: 'POST', body: {} })
        setGpuJob(data.job)
        notify(data.reused ? t('已有一个下载任务在进行') : t('显卡组件下载已开始，关掉设置页后仍会继续'))
      } catch (error) {
        notify(error.message, 'error')
      } finally {
        setBusy('')
      }
    }
    await save({ device: value })
  }

  // Install the same official zip the three links serve, from a local copy.
  // zipPath must be absolute: the browser's file input hides the full path, so
  // the person pastes it, exactly like the sound-pack install field.
  async function installZip() {
    const path = zipPath.trim()
    if (!path) return
    setBusy('zip')
    try {
      await installVoicebankZip(path)
      notify(t('声库已安装，刷新后即可选用'))
      setZipPath('')
      await Promise.all([loadStatus(), loadVoices()])
      await reload()
    } catch (error) {
      notify(t('声库 zip 安装失败：{0}', error.message), 'error')
    } finally {
      setBusy('')
    }
  }

  const installing = Boolean(job && job.status === 'running')
  const percent = job && job.total ? (job.received / job.total) * 100 : 0
  const runtimeInstalled = Boolean(status?.runtime?.installed)
  // The status endpoint describes the bundled bank, not necessarily the user's selection.
  const selected = voices.find(v => v.name === form.voicebank)
  const bundled = status?.voicebank
  const bundledInstalled = bundled?.installed || voices.some(v => v.name === bundled?.name)
  const usingBundled = !form.voicebank || form.voicebank === bundled?.name
  const bankInstalled = usingBundled ? bundledInstalled : Boolean(selected)
  const vocoder = usingBundled ? status?.vocoder?.installed : selected?.vocoderInstalled
  const unknownVocoder = bankInstalled && vocoder == null
  const ready = usingBundled ? Boolean(status?.ready) : !voiceError && runtimeInstalled && vocoder === true
  const parts = [
    { label: t('运行环境'), ok: runtimeInstalled, detail: status?.runtime?.version },
    { label: t('声库'), ok: bankInstalled, detail: form.voicebank },
    { label: t('声码器'), ok: vocoder, unknown: unknownVocoder, detail: !bankInstalled && status?.vocoder?.staged ? t('安装包已备好') : '' },
  ]
  // The configured bank must remain selectable even before it is installed, so
  // the dropdown never silently jumps to a different value on first render.
  const voiceOptions = [...new Set([form.voicebank, ...voices.map((voice) => voice.name)].filter(Boolean))]
  const gpuInstalled = Boolean(gpuStatus?.ok && gpuStatus.installed)
  const gpuInstalling = Boolean(gpuJob && gpuJob.status === 'running')
  const gpuPercent = gpuJob && gpuJob.total ? (gpuJob.received / gpuJob.total) * 100 : 0
  const devices = [
    { value: 'auto', label: t('自动') },
    { value: 'cpu', label: 'CPU' },
    { value: 'cuda', label: t('显卡（CUDA）') },
  ]

  const singingState = installing || gpuInstalling || busy === 'zip' ? t('安装中')
    : !status ? t('正在检测…') : !status.ok || (!usingBundled && voiceError) ? t('检测失败')
    : ready ? t('已就绪') : !runtimeInstalled ? t('未安装')
    : !bankInstalled ? t('待装声库') : vocoder === false ? t('缺少声码器') : t('待检查')
  function routeCard(id, title, description, label) {
    const active = route === id
    return h('button', {
      type: 'button', 'aria-pressed': active, onClick: () => setRoute(id),
      style: { ...S.card, textAlign: 'left', minWidth: 0, gap: 5, cursor: 'pointer', color: 'inherit',
        background: active ? 'rgba(79,124,255,0.11)' : C.softer, borderColor: active ? C.accent : C.border },
    },
      h('span', { style: S.cardTitle }, title),
      h('span', { style: { ...S.desc, flex: 1 } }, description),
      h('span', { style: { ...S.chip, alignSelf: 'flex-start', marginTop: 4,
        ...(label === t('已就绪') ? { color: C.good, borderColor: C.good } : {}) } }, label),
    )
  }
  return h(Fragment, null,
    h('div', { style: { ...S.grid2, gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' } },
      routeCard('svs', t('原创路线 · SVS'), t('用歌词和旋律生成歌声，也能改词重唱。'), singingState),
      routeCard('svc', t('翻唱路线 · SVC'), t('保留原来的演唱和咬字，换个音色。'), conversion || t('正在检测…')),
    ),
    h('p', { style: S.desc }, route === 'svs'
      ? t('可以让助手写词谱曲，也可以用「耳朵」从歌曲中提取旋律。')
      : t('已有清唱可直接换声。完整歌曲先用「耳朵」分离人声。')),
    // Keep both panels mounted while switching views, including any running jobs.
    h('div', { style: { ...S.list, display: route === 'svc' ? 'flex' : 'none' } },
      h(SvcSettings, { onStatus: setConversion })),
    h('div', { style: { ...S.list, display: route === 'svs' ? 'flex' : 'none' } },
      status?.error && h(Notice, { tone: 'error' }, t('状态检测失败：{0}', status.error)),
      voiceError && h(Notice, { tone: 'error' }, t('状态检测失败：{0}', voiceError),
        h(Btn, { onClick: loadVoices }, t('重试'))),
      status?.ok && !voiceError && unknownVocoder && h(Notice, { tone: 'warn' },
        t('宿主没有提供该声库的声码器状态。请重新加载宿主后检查，无需重复安装。')),
      status?.ok && !voiceError && bankInstalled && vocoder === false && h(Notice, { tone: 'warn' },
        t('当前声库缺少声码器，无法直接覆盖安装。请检查声库目录或选择其他声库。'),
        h('div', { style: S.mono }, selected?.path || bundled?.path)),
      runtimeInstalled && !bankInstalled && !installing && h('span', {
        style: { ...S.chip, alignSelf: 'flex-start', color: C.good },
      }, t('运行环境已安装')),
      (!runtimeInstalled || installing || job?.status === 'error') && h(Card, { title: t('第一步：安装唱歌环境'), desc: t('同时准备声码器，安装期间可以关闭设置。') },
        h('div', { style: S.row },
          h(Btn, {
            kind: 'primary',
            disabled: runtimeInstalled || installing || busy === 'install',
            onClick: install,
          }, runtimeInstalled ? t('运行环境已安装') : t('安装')),
        ),
        job ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
          h('div', { style: { ...S.row, justifyContent: 'space-between' } },
            h('span', { style: S.label }, job.status === 'running'
              ? `${t('正在安装')}${job.total ? ` ${Math.round(percent)}%` : ''}${job.message ? ` · ${job.message}` : ''}`
              : job.status === 'done' ? t('完成：{0}', job.message || t('已安装')) : t('失败：{0}', jobFailure(job))),
            job.total ? h('span', { style: S.mono }, `${bytes(job.received)} / ${bytes(job.total)}`) : null,
          ),
          h('div', { style: S.bar }, h('div', { style: S.barFill(percent) })),
        ) : null,
      ),
      !bundledInstalled && h(Card, { title: ready ? t('下载绮萱') : t('第二步：下载声库包'), desc: t('绮萱支持中英文。任选一个来源，下载后无需解压。') },
        h(VoicebankDownloadLinks, { sources: voicebankSources }),
      ),
      h(ready ? Fold : Card, { title: ready || bundledInstalled ? t('添加声库') : t('第三步：安装声库包'),
        desc: t('先安装唱歌环境，再粘贴本地声库压缩包的完整路径。') },
        h('div', { style: S.row },
          h(TextInput, { value: zipPath, onChange: setZipPath, placeholder: t('粘贴声库 zip 的完整路径') }),
          h(Btn, {
            kind: 'primary',
            disabled: !zipPath.trim() || busy === 'zip' || installing,
            onClick: installZip,
          }, busy === 'zip' ? t('正在安装声库…') : t('安装 zip')),
        ),
      ),
      h(voices.length ? Card : Fold, { title: t('默认声库') },
        h('div', { style: S.row },
          h(Field, { label: t('声库') },
            h(Select, {
              value: form.voicebank,
              onChange: value => void save({ voicebank: value }),
              options: voiceOptions.map(name => ({ value: name, label: name === bundled?.name ? t('绮萱 · {0}', name) : name })),
            }),
          ),
        ),
      ),
      h(runtimeInstalled || gpuInstalling ? Card : Fold, { title: t('使用设备') },
        h('div', { style: S.row },
          h(Field, { label: t('推理设备') },
            h(Select, {
              value: form.device,
              onChange: value => void chooseDevice(value),
              options: devices,
            }),
          ),
        ),
        h('div', { style: S.row },
          h('span', { style: S.label }, t('显卡组件')),
          h('span', { style: S.chip }, gpuInstalling ? t('安装中') : gpuInstalled ? t('已安装') : t('未安装')),
          gpuStatus?.ok && gpuStatus.version ? h('span', { style: S.mono }, t('版本：{0}', gpuStatus.version)) : null,
        ),
        gpuInstalled
          ? h('div', { style: S.desc }, t('「自动」和「显卡」都走显卡，「CPU」仍走 CPU。'))
          : h('div', { style: S.desc }, t('未装显卡组件时，无论选什么，实际都按 CPU 运行。')),
        gpuInstalling
          ? h(Fragment, null,
            h('div', { style: S.desc }, t('显卡组件安装中，当前按 CPU 运行。')),
            h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('div', { style: { ...S.row, justifyContent: 'space-between' } },
                h('span', { style: S.label }, `${t('正在安装')}${gpuJob.total ? ` ${Math.round(gpuPercent)}%` : ''}${gpuJob.message ? ` · ${gpuJob.message}` : ''}`),
                gpuJob.total ? h('span', { style: S.mono }, `${bytes(gpuJob.received)} / ${bytes(gpuJob.total)}`) : null,
              ),
              h('div', { style: S.bar }, h('div', { style: S.barFill(gpuPercent) })),
            ),
          )
          : null,
      ),
      h(Fold, { title: t('环境管理') },
        ...parts.map(part => h('div', { key: part.label, style: S.row },
          h('span', null, part.label),
          h('span', { style: { ...S.chip, color: part.ok ? C.good : C.muted } },
            !status?.ok ? singingState : part.unknown ? t('待检查') : part.ok ? t('已安装') : t('未安装')),
          part.detail && h('span', { style: { ...S.desc, overflowWrap: 'anywhere' } }, part.detail),
        )),
      ),
    ),
    h(Fold, { title: t('翻唱需要安装哪些功能？') },
      h('p', { style: S.desc }, t('只换音色用 SVC。改词或改旋律用 SVS，缺少歌谱时可用「耳朵」分离人声、识谱和听写。重编伴奏再安装音源。'))),
  )
}

// Must equal EARS_STATUS_SCHEMA in src/audio/ears-install.js.
const EARS_STATUS_SCHEMA = 3

function earsStatusStale(status) {
  if (!status?.ok) return false
  return Number(status.schema ?? 0) < EARS_STATUS_SCHEMA
}

function earsHasMusic(status) {
  return Boolean(status?.components?.some((component) => component.id === 'music'))
}

const EARS_ITEM_TEXT = {
  base: {
    label: () => t('耳朵基础环境'),
    desc: () => t('调性、和弦与低音分析 · 演奏核查 · 声部协调性分析'),
    engine: 'Python · numpy · scipy',
  },
  separate: {
    label: () => t('人声与伴奏分离'),
    desc: () => t('UVR-MDX-NET 分离人声与伴奏'),
    engine: 'UVR-MDX-NET',
  },
  transcribe: {
    label: () => t('英文听写'),
    desc: () => t('英文听写模型，对应英文歌词提取'),
    engine: 'Whisper Medium',
  },
  'transcribe-zh': {
    label: () => t('中文听写'),
    desc: () => t('中文听写模型，对应中文歌词提取'),
    engine: 'FunASR',
  },
  score: {
    label: () => t('演唱识谱与歌词对齐'),
    desc: () => t('演唱旋律与歌词对齐，产出带词谱'),
    engine: 'GAME 1.0.3',
  },
  music: {
    label: () => t('节拍、拍号与小节'),
    desc: () => t('拍速、拍点、拍号与小节分析'),
    engine: 'Beat This!',
  },
}

const EARS_GROUPS = [
  {
    id: 'check',
    title: () => t('基础声音检查'),
    desc: () => t('检查录音与混音质量，无需下载。'),
    icon: 'M2 12h4l3-8 5 16 3-8h5',
    builtin: true,
    rows: () => [
      { key: 'loudness', label: () => t('响度与峰值') },
      { key: 'silence', label: () => t('静音与异常尖峰') },
      { key: 'channels', label: () => t('声道与版本对照') },
    ],
    notes: () => [],
    presets: () => [],
  },
  {
    id: 'compose',
    title: () => t('作曲与编曲'),
    desc: () => t('分析参考曲，检查原创配乐或重编曲的演奏与和声。'),
    icon: 'M9 18V5l12-2v13M9 9l12-2M9 18a3 3 0 1 1-6 0 3 3 0 1 1 6 0M21 16a3 3 0 1 1-6 0 3 3 0 1 1 6 0',
    items: [
      { id: 'music', label: () => EARS_ITEM_TEXT.music.label(), note: () => '' },
      { id: 'separate', label: () => EARS_ITEM_TEXT.separate.label(), note: () => t('参考整首歌曲时推荐，与翻唱共用') },
      { id: 'base', label: () => EARS_ITEM_TEXT.base.label(), note: () => EARS_ITEM_TEXT.base.desc() },
      { builtin: true, label: () => t('谱面协调性检查') },
    ],
    notes: () => [t('节拍分析和人声分离需要基础环境，只下载一次。')],
    presets: (rows) => {
      const ids = ['music', 'separate', 'base'].filter((id) => {
        const row = rows.find((item) => item.id === id)
        return row ? row.state !== 'ready' : false
      })
      return ids.length ? [{ label: t('选择推荐组合'), ids }] : []
    },
  },
  {
    id: 'sing',
    title: () => t('演唱与翻唱'),
    desc: () => t('从歌曲中提取伴奏、演唱旋律和歌词。已有谱面直接演唱可跳过。'),
    icon: 'M8 6a4 4 0 0 1 8 0v6a4 4 0 0 1-8 0zM5 11v1a7 7 0 0 0 14 0v-1M12 19v3M8 22h8',
    items: [
      { id: 'separate', label: () => EARS_ITEM_TEXT.separate.label(), note: () => t('与作曲编曲共用') },
      { id: 'score', label: () => EARS_ITEM_TEXT.score.label(), note: () => '' },
      { id: 'transcribe-zh', label: () => EARS_ITEM_TEXT['transcribe-zh'].label(), note: () => t('对应中文歌词提取') },
      { id: 'transcribe', label: () => EARS_ITEM_TEXT.transcribe.label(), note: () => t('对应英文歌词提取') },
    ],
    notes: () => [],
    presets: (rows) => {
      const missing = (...ids) => ids.filter((id) => {
        const row = rows.find((item) => item.id === id)
        return row ? row.state !== 'ready' : false
      })
      return [
        { label: t('中文翻唱'), ids: missing('separate', 'score', 'transcribe-zh') },
        { label: t('英文翻唱'), ids: missing('separate', 'score', 'transcribe') },
      ].filter((preset) => preset.ids.length > 0)
    },
  },
  {
    id: 'speech',
    title: () => t('语音听写'),
    desc: () => t('把对白、旁白或有声书转成带时间的文字。'),
    icon: 'M4 4h16v13H9l-5 4zM8 9h8M8 13h5',
    items: [
      { id: 'transcribe-zh', label: () => EARS_ITEM_TEXT['transcribe-zh'].label(), note: () => t('与翻唱共用') },
      { id: 'transcribe', label: () => EARS_ITEM_TEXT.transcribe.label(), note: () => t('与翻唱共用') },
    ],
    notes: () => [],
    presets: () => [],
  },
]

function earsRowState(status, id) {
  if (id === 'base') {
    const base = status?.base
    if (base?.installed) return { state: 'ready', costMb: 0, mb: base.mb ?? null, usable: true, detail: '' }
    if (base?.runtimeInstalled) {
      return { state: 'partial', costMb: base.costMb ?? base.pipMb ?? base.mb ?? null, mb: base.mb ?? null, usable: false, detail: t('运行环境已下载，但依赖未就绪；只补装缺失依赖。') }
    }
    return { state: 'missing', costMb: base?.mb ?? null, mb: base?.mb ?? null, usable: false, detail: '' }
  }
  const component = (status?.components ?? []).find((item) => item.id === id)
  if (!component) return { state: 'unknown', costMb: null, mb: null, usable: false, detail: '' }
  const env = component.env
  const baseReady = Boolean(status?.base?.installed)
  const fallbackCost = () => (env && component.filesInstalled && !env.ready ? (component.pipMb ?? component.mb) : (component.mb ?? null))
  const costMb = Number.isFinite(component.costMb) ? component.costMb : fallbackCost()
  const mb = component.mb ?? null
  if (component.installed) {
    return {
      state: baseReady ? 'ready' : 'env-missing',
      costMb: 0,
      mb,
      usable: baseReady && component.envReady !== false,
      detail: baseReady ? '' : t('模型文件已在磁盘上，但耳朵基础环境未就绪；只补基础环境，不重下模型。'),
    }
  }
  if (component.state === 'env-missing' || (component.filesInstalled && env && !env.ready)) {
    return {
      state: 'env-missing',
      costMb,
      mb,
      usable: false,
      detail: env?.runtimeInstalled
        ? t('模型已下载，但中文运行环境的依赖未装全；只补装缺失的依赖。')
        : t('模型已下载，但中文运行环境还没建；只补建运行环境，不重下模型。'),
    }
  }
  const partial = component.state === 'partial' || (component.files ?? []).some((file) => file.present) || (component.presentBytes ?? 0) > 0
  return {
    state: partial ? 'partial' : 'missing',
    costMb,
    mb,
    usable: false,
    detail: partial ? t('部分文件缺失或校验未通过，需修复；安装时会跳过完整文件，只补缺失或损坏的文件。') : '',
  }
}

function earsInstallRows(status) {
  if (!status?.ok || earsStatusStale(status)) return []
  const ids = ['base', ...['separate', 'transcribe', 'transcribe-zh', 'score', 'music'].filter((id) => id !== 'music' || earsHasMusic(status))]
  return ids.map((id) => {
    const info = earsRowState(status, id)
    return {
      id,
      label: EARS_ITEM_TEXT[id].label(),
      desc: EARS_ITEM_TEXT[id].desc(),
      mb: info.mb,
      costMb: info.costMb,
      state: info.state,
      usable: info.usable,
      installed: info.state === 'ready',
      detail: info.detail,
    }
  })
}

function earsInstallPlan(status, { managing = false, installing = false } = {}) {
  const rows = earsInstallRows(status)
  const missingRows = rows.filter((row) => row.state !== 'ready')
  const installedRows = rows.filter((row) => row.installed)
  const complete = rows.length > 0 && rows.every((row) => row.usable)
  return {
    rows,
    missingRows,
    installedRows,
    complete,
    showPanel: rows.length > 0 && (!complete || managing || installing),
  }
}

function earsSelectionForIds(ids) {
  const chosen = new Set(ids)
  if (chosen.size > 0) chosen.add('base')
  return ['base', 'separate', 'transcribe', 'transcribe-zh', 'score', 'music'].filter((id) => chosen.has(id))
}

function earsCancelPlan(selectedIds, id) {
  const selected = new Set(selectedIds)
  if (id !== 'base' || !selected.has('base')) {
    selected.delete(id)
    return { next: selected, linked: [] }
  }
  const linked = [...selected].filter((item) => item !== 'base')
  return { next: new Set(), linked }
}

function earsDownloadPlan(rows, selectedIds) {
  const effective = earsSelectionForIds(selectedIds)
  const effectiveSet = new Set(effective)
  const pickedRows = rows.filter((row) => effectiveSet.has(row.id) && row.state !== 'ready' && !(row.state === 'env-missing' && Number(row.costMb) === 0))
  const totalMb = pickedRows.reduce((sum, row) => sum + (Number(row.costMb ?? row.mb) || 0), 0)
  return { effective: pickedRows.map((row) => row.id), pickedRows, totalMb, roundedMb: Math.round(totalMb) }
}

function earsGroupSummary(group, rows, selectedIds) {
  const items = group.builtin ? group.rows() : group.items
  const total = items.length
  if (!rows.length) return { label: t('正在检测…'), available: 0, total, missingCount: 0, repairCount: 0 }
  let available = 0
  let repairCount = 0
  const missingIds = []
  for (const item of items) {
    if (item.builtin || group.builtin) { available++; continue }
    const row = rows.find((entry) => entry.id === item.id)
    if (!row) { missingIds.push(item.id); continue }
    if (row.usable) available++
    else {
      if (row.state !== 'ready') missingIds.push(item.id)
      if (row.state === 'partial' || row.state === 'env-missing') repairCount++
    }
  }
  const selectedSet = new Set(earsSelectionForIds(selectedIds))
  const pickedCount = [...new Set(items.filter((item) => item.id && !item.builtin).map((item) => item.id))]
    .filter((id) => selectedSet.has(id) && rows.find((row) => row.id === id)?.state !== 'ready').length
  const label = available === total
    ? (group.builtin ? t('内置可用') : t('全部可用'))
    : t('{0} / {1} 可用', available, total)
      + (pickedCount ? ` · ${t('已选 {0} 项', pickedCount)}` : '')
      + (repairCount ? ` · ${t('含需修复项')}` : '')
  return { label, available, total, missingCount: new Set(missingIds).size, repairCount }
}

function EarsModal({ title, children, onClose, actions, labelledBy }) {
  const ref = useRef(null)
  const surface = useSurface()
  useEffect(() => {
    ref.current?.focus?.()
    const onKey = (event) => { if (event.key === 'Escape') { event.stopPropagation(); onClose?.() } }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return h('div', {
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': title,
    'data-modal': labelledBy || '',
    style: { position: 'fixed', inset: 0, zIndex: 1000, display: 'grid', placeItems: 'center', background: 'rgba(20,28,50,0.36)', padding: 16 },
    onMouseDown: (event) => { if (event.target === event.currentTarget) onClose?.() },
  },
    h('div', {
      ref,
      tabIndex: -1,
      style: {
        width: 'min(460px, 94vw)', maxHeight: '86vh', overflowY: 'auto',
        borderRadius: 12, border: `1px solid ${C.border}`,
        background: `var(--dsw-alias-bg-layer-1, ${surface})`, color: 'inherit',
        padding: 20, display: 'flex', flexDirection: 'column', gap: 12,
        boxShadow: '0 18px 50px rgba(0,0,0,0.22)',
      },
    },
      h('div', { style: { fontSize: 15, fontWeight: 600 } }, title),
      h('div', { style: { fontSize: 13, lineHeight: 1.6, display: 'flex', flexDirection: 'column', gap: 8 } }, children),
      h('div', { style: { ...S.row, justifyContent: 'flex-end', marginTop: 4 } }, actions),
    ),
  )
}

function EarsAction({ row, selectedIds, disabled, onToggle }) {
  if (row?.state === 'ready') {
    return h('span', { style: { color: C.good, fontSize: 12, whiteSpace: 'nowrap' } }, `✓ ${row.installed ? t('已安装') : t('内置')}`)
  }
  const selected = earsSelectionForIds(selectedIds).includes(row?.id)
  const needsRepair = row?.state === 'partial' || row?.state === 'env-missing'
  const sizeText = row?.costMb != null ? t('约 {0} MB', Math.round(row.costMb)) : ''
  const sizeLabel = row?.state !== 'ready' && row?.costMb !== row?.mb && row?.costMb != null
    ? `${sizeText}（${t('只补缺失')}）`
    : sizeText
  const actionLabel = selected ? `✓ ${t('已选')} · ${t('取消')}` : needsRepair ? `${t('修复')} · ${t('选择')}` : t('选择')
  return h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end', flexShrink: 0 } },
    h('span', { style: { fontSize: 12, color: needsRepair ? C.warn : C.muted, fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' } }, sizeLabel),
    h(Btn, {
      disabled,
      onClick: () => onToggle(row.id),
      style: selected ? { color: C.accent } : (needsRepair ? { border: `1px solid ${C.warn}`, color: C.warn } : null),
    }, actionLabel),
  )
}

function EarsGroupCard({ group, rows, selectedIds, opened, onToggleOpen, onToggleItem, onPreset, disabled }) {
  const items = group.builtin ? group.rows() : group.items
  const summary = earsGroupSummary(group, rows, selectedIds)
  const tagGood = summary.available === summary.total
  const tagIdle = summary.repairCount === 0 && summary.missingCount === summary.total - summary.available
  const selectedSet = new Set(earsSelectionForIds(selectedIds))
  const presetButtons = !group.builtin && opened
    ? group.presets(rows).filter((preset) => preset.ids.some((id) => rows.find((row) => row.id === id)?.state !== 'ready'))
    : []
  return h('section', {
    'data-ear-group': group.id,
    'data-open': opened ? '1' : '0',
    style: { border: `1px solid ${C.border}`, borderRadius: 10, overflow: 'hidden' },
  },
    h('button', {
      type: 'button',
      'data-ear-toggle': group.id,
      'aria-expanded': opened ? 'true' : 'false',
      'aria-controls': `ears-group-body-${group.id}`,
      onClick: () => onToggleOpen(group.id),
      style: {
        width: '100%', display: 'flex', alignItems: 'center', gap: 12, textAlign: 'left',
        padding: '12px 14px', border: 'none', background: 'transparent', color: 'inherit',
        cursor: 'pointer', font: 'inherit', boxSizing: 'border-box',
      },
    },
      h('span', {
        'aria-hidden': 'true',
        style: {
          display: 'grid', placeItems: 'center', width: 34, height: 34, borderRadius: 9,
          background: C.softer, color: C.accent, flexShrink: 0,
        },
      },
        h('svg', { width: 20, height: 20, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round' },
          h('path', { d: group.icon })),
      ),
      h('div', { style: { flex: '1 1 0', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
          h('b', { style: { fontSize: 14, fontWeight: 600 } }, group.title()),
          h('span', { style: { ...S.chip, color: tagGood ? C.good : tagIdle ? C.muted : C.accent, borderColor: tagGood ? 'rgba(46,163,107,0.35)' : C.border, background: tagGood ? 'rgba(46,163,107,0.08)' : C.softer } }, summary.label),
        ),
        h('small', { style: S.desc }, group.desc()),
      ),
      h('span', { 'aria-hidden': 'true', style: { fontSize: 14, color: C.muted, flexShrink: 0, marginLeft: 'auto' } }, opened ? '▴' : '▾'),
    ),
    opened
      ? h('div', { id: `ears-group-body-${group.id}`, style: { padding: '0 14px 9px 60px' } },
        presetButtons.length
          ? h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', margin: '0 0 10px' } },
            ...presetButtons.map((preset) => h(Btn, {
              key: preset.label,
              disabled: disabled || preset.ids.every((id) => selectedSet.has(id) && rows.find((row) => row.id === id)?.state !== 'ready'),
              onClick: () => onPreset(preset.ids),
              style: { background: 'rgba(79,124,255,0.08)', color: C.accent, borderColor: 'transparent' },
            }, preset.label)))
          : null,
        ...items.map((item, index) => {
          if (item.builtin || group.builtin) {
            return h('div', {
              key: item.key || `builtin-${index}`,
              'data-ear-builtin': item.label(),
              style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', padding: '7px 0', borderTop: `1px solid ${C.border}` },
            },
              h('span', { style: { flex: '1 1 160px', minWidth: 0, fontSize: 13 } }, item.label()),
              h('span', { style: { color: C.good, fontSize: 12, whiteSpace: 'nowrap' } }, `✓ ${t('内置')}`),
            )
          }
          const row = rows.find((entry) => entry.id === item.id)
          if (!row) return null
          return h('div', {
            key: item.id,
            'data-ear-row': row.id,
            style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px 12px', flexWrap: 'wrap', padding: '7px 0', borderTop: `1px solid ${C.border}` },
          },
            h('div', { style: { flex: '1 1 190px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 1 } },
              h('span', { style: { fontSize: 13 } }, item.label()),
              item.note() || row.detail
                ? h('small', { style: { ...S.desc, fontSize: 11 } }, [item.note(), row.detail && row.state !== 'missing' ? row.detail : ''].filter(Boolean).join(' · '))
                : null,
            ),
            h(EarsAction, { row, selectedIds, disabled, onToggle: onToggleItem }),
          )
        }),
        group.notes().length
          ? h('div', { style: { ...S.desc, fontSize: 11, paddingTop: 7, borderTop: `1px solid ${C.border}` } }, group.notes().join(' '))
          : null,
      )
      : null,
  )
}

function EarsTab({ state, reload, notify }) {
  const [form, setForm] = useState(() => (state?.config?.ears ? JSON.parse(JSON.stringify(state.config.ears)) : null))
  const [status, setStatus] = useState(null)
  const [job, setJob] = useState(null)
  const [busy, setBusy] = useState('')
  const [selected, setSelected] = useState(() => new Set())
  const [opened, setOpened] = useState(() => new Set())
  const [managing, setManaging] = useState(false)
  const [confirmState, setConfirmState] = useState(null)
  const surface = useSurface()

  const loadStatus = useCallback(async () => {
    try {
      const next = await api('/ears/status')
      setStatus(next)
      return next
    } catch (error) {
      setStatus({ ok: false, error: error.message })
      return null
    }
  }, [])

  useEffect(() => { void loadStatus() }, [loadStatus])
  useEffect(() => {
    if (!form && state?.config?.ears) setForm(JSON.parse(JSON.stringify(state.config.ears)))
  }, [state, form])

  // Selection and card openness are never reset by a status refresh.
  useEffect(() => {
    let cancelled = false
    api('/jobs/active?kind=ears-install')
      .then((data) => { if (!cancelled && data.job) setJob(data.job) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [])
  useEffect(() => {
    if (!job || job.status !== 'running') return undefined
    let polling = false
    const timer = setInterval(async () => {
      if (polling) return
      polling = true
      try {
        const data = await api(`/jobs?id=${encodeURIComponent(job.id)}`)
        setJob(data.job)
        if (data.job.status === 'done') {
          notify(t('耳朵组件已安装'))
          setSelected(new Set())
          await loadStatus()
          await reload()
        }
        if (data.job.status === 'error') notify(jobFailure(data.job), 'error')
        if (data.job.status === 'cancelled') {
          notify(t('已取消耳朵安装，已下载的文件保留'))
          await loadStatus()
        }
      } catch (error) {
        notify(error.message, 'error')
        setJob(null)
      } finally {
        polling = false
      }
    }, 800)
    return () => clearInterval(timer)
  }, [job?.id, job?.status, loadStatus, reload, notify])

  if (!form) return null

  async function save(patch) {
    setBusy('save')
    try {
      const ears = { ...form, ...patch }
      await api('/config', { method: 'POST', body: { patch: { ears } } })
      setForm(ears)
      notify(t('已保存为默认值（新任务生效，正在运行的任务不受影响）'))
      await reload()
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  function toggleOpen(id) {
    setOpened((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function toggleItem(id) {
    if (id === 'base') {
      const plan = earsCancelPlan(selected, 'base')
      if (plan.linked.length) {
        const names = plan.linked.map((item) => rows.find((row) => row.id === item)?.label ?? EARS_ITEM_TEXT[item]?.label() ?? item)
        setConfirmState({
          kind: 'base-cancel',
          title: t('取消耳朵基础环境？'),
          body: [
            t('以下已选功能依赖基础环境，将一起取消选择：{0}', names.join('、')),
            t('已安装的功能不受影响。'),
          ],
          onConfirm: () => setSelected(plan.next),
        })
        return
      }
    }
    setSelected((current) => {
      if (id === 'base') return current.has('base') ? new Set() : new Set(['base'])
      const next = new Set(earsSelectionForIds(current))
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function pickPreset(ids) {
    setSelected((current) => new Set(earsSelectionForIds([...current, ...ids])))
  }

  async function install() {
    const items = earsDownloadPlan(rows, selected).effective
    if (!items.length || staleHost) return
    setBusy('install')
    try {
      const data = await api('/ears/install', { method: 'POST', body: { items } })
      if (data.ok === false) {
        notify(jobFailure({ errorCode: data.code, error: data.error }) || data.error, 'error')
      } else {
        setJob(data.job)
        notify(data.reused ? t('已有一个安装任务在进行') : t('安装已开始，关掉设置页后仍会继续'))
      }
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  async function cancelInstall() {
    setBusy('cancel')
    try {
      await api('/ears/cancel', { method: 'POST', body: { jobId: job?.id } })
      setJob((current) => current ? { ...current, status: 'cancelled' } : current)
      notify(t('已取消耳朵安装，已下载的文件保留'))
      await loadStatus()
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  async function check() {
    setBusy('check')
    try {
      const data = await api('/ears/check')
      if (data.ok && data.ok !== false && data.python) {
        const missing = Object.entries(data.modules ?? {})
          .filter(([, value]) => String(value).startsWith('missing'))
          .map(([name]) => name)
        if (missing.length === 0) notify(t('环境检查通过（{0}）', data.python))
        else notify(t('缺少依赖：{0}', missing.join('、')), 'error')
      } else {
        const known = jobFailure({ errorCode: data.code, error: data.error })
        notify(known || t('环境检查没有通过：{0}', data.error ?? t('未知原因')), 'error')
      }
      await loadStatus()
    } catch (error) {
      notify(jobFailure({ errorCode: error.code, error: error.message }) || error.message, 'error')
    } finally {
      setBusy('')
    }
  }

  async function remove(items) {
    if (!items?.length) return
    const labels = items.map((id) => rows.find((row) => row.id === id)?.label ?? EARS_ITEM_TEXT[id]?.label() ?? id).join('、')
    const namesOfUsing = (id) => EARS_GROUPS
      .filter((group) => group.items?.some((item) => item.id === id || (id === 'base' && !item.builtin)))
      .map((group) => group.title())
    const affected = items.length === 1 ? namesOfUsing(items[0]) : EARS_GROUPS.filter((g) => !g.builtin).map((g) => g.title())
    const extra = items.includes('base')
      ? t('移除基础环境会让所有选装功能不可用；已下载的模型文件不会被删除。')
      : (affected.length ? t('以下分组将失去对应能力：{0}', affected.join('、')) : '')
    setConfirmState({
      kind: 'remove',
      title: t('移除「{0}」？', labels),
      body: [extra, t('只会删除耳朵自己下载的所选文件，其他插件和工程不受影响。')].filter(Boolean),
      onConfirm: async () => {
        setBusy('remove')
        try {
          const data = await api('/ears/remove', { method: 'POST', body: { items } })
          if (data.ok === false) notify(data.error ?? t('移除失败'), 'error')
          else notify(t('已移除所选文件'))
          await loadStatus()
        } catch (error) {
          notify(error.message, 'error')
        } finally {
          setBusy('')
        }
      },
    })
  }

  const installing = Boolean(job && job.status === 'running')
  const percent = job && job.total ? (job.received / job.total) * 100 : null
  const staleHost = earsStatusStale(status)
  const missingMusic = status?.ok && !staleHost && !earsHasMusic(status)
  const rows = earsInstallRows(status)
  const disabled = installing || busy === 'install' || busy === 'remove' || staleHost || missingMusic || !status?.ok
  const download = earsDownloadPlan(rows, selected)
  const freeGb = status?.disk?.freeBytes != null ? (status.disk.freeBytes / (1024 ** 3)).toFixed(1) : null

  const installFooter = status?.ok && !staleHost
    ? h('div', {
      'data-ears-footer': '1',
      style: {
        border: `1px solid ${C.border}`, borderRadius: 10,
        background: `var(--dsw-alias-bg-layer-1, ${surface})`,
        padding: '11px 14px', display: 'flex', flexDirection: 'column', gap: 6,
        boxShadow: '0 -4px 18px rgba(0,0,0,0.04)',
      },
    },
      h('div', { style: { ...S.row, justifyContent: 'space-between', alignItems: 'flex-end' } },
        h('div', { style: { flex: '1 1 260px', minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }, 'aria-live': 'polite' },
          h('div', { style: { fontSize: 14, fontWeight: 600 } },
            download.effective.length ? t('预计下载 {0} MB', download.roundedMb) : t('未选择待安装组件')),
          download.pickedRows.length
            ? h('div', { style: S.desc }, download.pickedRows.map((row) => `${row.label}（${t('约 {0} MB', Math.round(row.costMb ?? row.mb))}）`).join('、'))
            : h('div', { style: S.desc }, rows.every((row) => row.usable) ? t('所有组件均已可用，无需下载') : t('在上方选择需要安装的功能或组件')),
        ),
        h('div', { style: S.row },
          download.effective.length > 0
            ? h(Btn, { disabled: installing || busy === 'install', onClick: () => setSelected(new Set()) }, t('清空选择'))
            : null,
          h(Btn, {
            kind: 'primary',
            disabled: disabled || download.effective.length === 0,
            onClick: install,
          }, installing ? t('正在安装…') : t('安装所选')),
        ),
      ),
    )
    : null

  return h(Fragment, null,
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
      h('h3', { style: { margin: 0, fontSize: 18, fontWeight: 600 } }, t('耳朵')),
      h('p', { style: S.desc }, t('按创作需求选择功能。共用组件只下载一次，勾选后可在下方确认下载量。')),
    ),
    status?.ok
      ? h('div', { style: { ...S.row, gap: 8 } },
        h('span', { style: S.chip }, t('基础环境：{0}', status.base?.installed ? t('可用') : status.base?.runtimeInstalled ? t('依赖未就绪') : t('未安装'))),
        missingMusic ? h('span', { style: { ...S.chip, color: C.warn } }, t('宿主缺少节拍组件信息')) : null,
        staleHost ? h('span', { style: { ...S.chip, color: C.warn } }, t('需要重新加载一次')) : null,
        h('span', { style: { flex: 1 } }),
        h(Btn, { disabled: busy === 'check' || installing, onClick: check }, t('检查环境')),
        h(Btn, { disabled: installing, onClick: () => loadStatus() }, t('重新检查状态')),
      )
      : null,
    staleHost
      ? h(Notice, { tone: 'warn' },
        t('正在运行的宿主还在用旧版耳朵代码（状态格式 {0}），无法完整报告最新组件状态。磁盘上已安装的文件不受影响，不需要重装；请重新加载对应宿主（重启 DSH，或重新加载 Codex / WorkBuddy 插件与桥接进程）后再刷新本页。', status.schema ?? 0))
      : null,
    missingMusic
      ? h(Notice, { tone: 'warn' },
        t('当前宿主还没有提供「节拍、拍号与小节」的安装状态（旧接口同为 schema {0}）。请先重新加载对应宿主再刷新本页，以免把已下载的模型误判为缺失或重复安装。', status.schema ?? 0))
      : null,
    status?.error ? h(Notice, { tone: 'error' }, t('状态检测失败：{0}', status.error)) : null,
    !status ? h('p', { style: S.desc }, t('正在检测…')) : null,
    status?.transcribe?.legacy?.installed && !status.transcribe?.compliant
      ? h('div', { style: S.desc }, t('这台机器上还留着旧的 Whisper small（兼容用）：能出词，但它不是达标配置——中文应为 FunASR，英文应为 Whisper Medium。'))
      : null,
    status?.paths?.root || status?.root
      ? h('div', { style: { ...S.mono, display: 'flex', flexWrap: 'wrap', gap: '2px 14px' } },
        h('span', null, t('存放位置：{0}', status.paths?.root ?? status.root)),
        freeGb != null ? h('span', null, t('该磁盘可用约 {0} GB', freeGb)) : null,
      )
      : null,
    h('div', { style: { display: 'flex', flexDirection: 'column', gap: 10 } },
      ...EARS_GROUPS.map((group) => h(EarsGroupCard, {
        key: group.id,
        group,
        rows,
        selectedIds: selected,
        opened: opened.has(group.id),
        onToggleOpen: toggleOpen,
        onToggleItem: toggleItem,
        onPreset: pickPreset,
        disabled,
      })),
    ),
    status?.ok && !staleHost
      ? h('details', {
        'data-ear-manage': '1',
        open: managing ? true : undefined,
        onToggle: (event) => { if (managing !== event.currentTarget.open) setManaging(event.currentTarget.open) },
        style: { ...S.card, padding: '11px 14px' },
      },
        h('summary', { style: { cursor: 'pointer', fontWeight: 600, fontSize: 13 } }, t('管理组件')),
        h('p', { style: { ...S.desc, marginTop: 6 } }, t('移除共用组件会影响所有使用它的功能；移除基础环境只删基础运行环境，不删已下载的模型。耳朵环境与唱歌、VST3 完全独立。')),
        ...rows.map((row) => h('div', {
          key: `manage-${row.id}`,
          'data-manage-row': row.id,
          style: { ...S.row, justifyContent: 'space-between', borderTop: `1px solid ${C.border}`, padding: '8px 0 0', marginTop: 2 },
        },
          h('div', { style: { flex: '1 1 200px', minWidth: 0 } },
            h('div', { style: { fontSize: 12, fontWeight: 600 } }, row.label),
            h('div', { style: S.desc }, `${EARS_ITEM_TEXT[row.id].engine} · ${row.installed ? t('已安装') : row.state === 'ready' ? t('可用') : t('未就绪')}${row.mb ? ` · ${t('约 {0} MB', Math.round(row.mb))}` : ''}`),
          ),
          h('div', { style: S.row },
            row.state !== 'ready' ? h(EarsAction, { row, selectedIds: selected, disabled, onToggle: toggleItem }) : null,
            (status.base?.runtimeInstalled || row.id !== 'base')
              ? h(Btn, { disabled: installing || busy === 'remove', onClick: () => remove([row.id]) }, t('移除'))
              : null,
          ),
        )),
      )
      : null,
    installFooter,
    job ? h('div', { style: { ...S.card, display: 'flex', flexDirection: 'column', gap: 6 } },
      h('div', { style: { ...S.row, justifyContent: 'space-between' } },
        h('span', { style: S.label }, job.status === 'running'
          ? `${t('正在安装')}${percent !== null ? ` ${Math.round(percent)}%` : ''}${job.message ? ` · ${job.message}` : ''}`
          : job.status === 'done' ? t('完成：{0}', job.message || t('已安装'))
            : job.status === 'cancelled' ? t('已取消安装（已下载的文件保留，可重试继续）') : t('失败：{0}', jobFailure(job))),
        h('div', { style: S.row },
          job.total ? h('span', { style: S.mono }, `${bytes(job.received)} / ${bytes(job.total)}`) : null,
          job.status === 'running'
            ? h(Btn, { disabled: busy === 'cancel', onClick: cancelInstall }, t('取消安装'))
            : job.status === 'error'
              ? h(Btn, { disabled: installing || download.effective.length === 0, onClick: install }, t('重试'))
              : null,
        ),
      ),
      job.status !== 'cancelled' ? h('div', { style: S.bar }, h('div', { style: S.barFill(percent ?? (job.status === 'done' ? 100 : 0)) })) : null,
    ) : null,
    h(Fold, { title: t('听写与性能'), desc: t('中文使用 FunASR，英文使用 Whisper Medium。') },
      h('div', { style: S.row },
        h(Field, { label: t('默认听写语言') },
          h(Select, {
            value: form.language,
            onChange: (value) => void save({ language: value }),
            options: [
              { value: 'auto', label: t('自动判断') },
              { value: 'zh', label: t('中文') },
              { value: 'en', label: 'English' },
            ],
          }),
        ),
        h(Field, { label: t('CPU 线程') },
          h(Select, {
            value: String(form.threads),
            onChange: (value) => void save({ threads: Number(value) }),
            options: [2, 4, 6, 8].map((value) => ({ value: String(value), label: String(value) })),
          }),
        ),
      ),
    ),

    confirmState
      ? h(EarsModal, {
        title: confirmState.title,
        labelledBy: confirmState.kind,
        onClose: () => setConfirmState(null),
        actions: [
          h(Btn, { key: 'cancel', onClick: () => setConfirmState(null) }, t('取消')),
          h(Btn, {
            key: 'ok',
            kind: 'primary',
            onClick: () => {
              const run = confirmState.onConfirm
              setConfirmState(null)
              void run?.()
            },
          }, t('确认')),
        ],
      }, ...confirmState.body.map((line, index) => h('p', { key: index, style: { margin: 0 } }, line)))
      : null,
  )
}

function MixTab({ state, reload, notify }) {
  const [form, setForm] = useState(null)
  const [busy, setBusy] = useState('')
  useEffect(() => {
    if (!form && state?.config) setForm(JSON.parse(JSON.stringify(state.config)))
  }, [state, form])
  if (!form) return null
  const set = (path, value) => setForm(current => {
    const next = JSON.parse(JSON.stringify(current))
    const keys = path.split('.')
    let cursor = next
    for (let index = 0; index < keys.length - 1; index++) cursor = cursor[keys[index]] = cursor[keys[index]] || {}
    cursor[keys[keys.length - 1]] = value
    return next
  })
  async function save() {
    setBusy('save')
    try {
      await api('/config', { method: 'POST', body: { patch: { music: form.music, output: form.output } } })
      notify(t('已保存。显式参数仍然优先于这些默认值'))
      await reload()
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }
  return h(Fold, { title: t('音乐与输出'), desc: t('生成音乐时，助手未单独指定的选项会使用这里的默认值。') },
    h('div', { style: S.grid2 },
      h(Field, { label: t('音乐峰值 (dBFS)'), hint: t('渲染音乐时默认归一到的峰值') }, h(NumberInput, { value: form.music.peakDb, onChange: value => set('music.peakDb', value === '' ? null : value) })),
      h(Field, { label: t('音乐尾音 (秒)'), hint: t('最后一个音符结束后额外渲染的释放与混响') }, h(NumberInput, { value: form.music.tailSec, onChange: value => set('music.tailSec', Number(value) || 0) })),
      h(Field, { label: t('输出目录'), hint: t('留空 = 项目下 .anyaudio/out；也可以填绝对路径') }, h(TextInput, { value: form.output.dir, onChange: value => set('output.dir', value) })),
    ),
    h('div', { style: { ...S.row, justifyContent: 'flex-end' } }, h(Btn, { kind: 'primary', disabled: busy === 'save', onClick: save }, t('保存为默认值'))),
  )
}

/**
 * Sound packs: what is installed, and which packs `catalog` expands.
 *
 * There is no browser and no audition here on purpose. A sound is judged by
 * putting it on a timeline and listening to it there, which is what the clip
 * bay is for; a second player in the settings page would be a worse copy of it.
 */
function FxLibTab({ state, reload, notify }) {
  const [packs, setPacks] = useState(null)
  const [root, setRoot] = useState('')
  const [busy, setBusy] = useState('')
  const [installPath, setInstallPath] = useState('')
  const [error, setError] = useState('')
  const [showDownloads, setShowDownloads] = useState(false)
  const [showRecommended, setShowRecommended] = useState(false)
  const [openDetails, setOpenDetails] = useState({})
  const [job, setJob] = useState(null)
  const toggleDetails = (key) => setOpenDetails(current => ({ ...current, [key]: !current[key] }))

  const load = useCallback(async () => {
    try {
      const data = await api('/sfx/packs')
      setPacks(data.packs ?? [])
      setRoot(data.root ?? '')
      setError('')
    } catch (caught) {
      setError(caught.message)
    }
  }, [])

  useEffect(() => { load() }, [load])

  // The install runs on the host: a folder without a manifest has to be measured
  // first, which takes a moment on a large pack. The page only watches it.
  useEffect(() => {
    if (!job || job.status !== 'running') return undefined
    const timer = setInterval(async () => {
      try {
        const data = await api(`/jobs?id=${encodeURIComponent(job.id)}`)
        setJob(data.job)
        if (data.job.status === 'done') {
          const result = data.job.result ?? {}
          notify(t('已安装 {0}（{1} 条）', result.id ?? '', result.count ?? ''))
          setInstallPath('')
          await load()
        }
        if (data.job.status === 'error') notify(jobFailure(data.job), 'error')
      } catch (caught) {
        notify(caught.message, 'error')
        setJob(null)
      }
    }, 500)
    return () => clearInterval(timer)
  }, [job, load, notify])

  async function toggle(pack) {
    setBusy(pack.id)
    try {
      await api('/sfx/packs/toggle', { method: 'POST', body: { id: pack.id, priority: !pack.priority } })
      await load()
      await reload()
    } catch (caught) {
      notify(caught.message, 'error')
    } finally {
      setBusy('')
    }
  }

  async function install() {
    const fromPath = installPath.trim()
    if (!fromPath) return
    setBusy('install')
    try {
      const data = await api('/sfx/packs/install', { method: 'POST', body: { fromPath } })
      setJob(data.job)
    } catch (caught) {
      notify(caught.message, 'error')
    } finally {
      setBusy('')
    }
  }

  async function remove(pack) {
    if (!window.confirm(t('删除音效包「{0}」？已经放进工程的素材不受影响。', pack.name))) return
    setBusy(pack.id)
    try {
      await api('/sfx/packs/remove', { method: 'POST', body: { id: pack.id } })
      await load()
      await reload()
    } catch (caught) {
      notify(caught.message, 'error')
    } finally {
      setBusy('')
    }
  }

  const installed = Boolean(packs?.some(pack => pack.id === BASE_PACK.id))

  return h(Fragment, null,
    h(Card, { title: t('推荐音效包'), desc: t('作者精选。装一次，所有工程共用。') },
      installed && !showRecommended
        ? h('div', { style: S.row },
          h('span', { style: S.desc }, t('推荐音效包已安装')),
          h(Btn, { onClick: () => setShowRecommended(true) }, t('查看')),
        )
        : h('div', { style: S.list },
          h('div', { style: S.item },
            h('div', { style: S.itemHead },
              h('span', { style: { fontWeight: 600 } }, BASE_PACK.name),
              h('span', { style: S.chip }, `${BASE_PACK.count} ${t('条')}`),
              h('span', { style: S.chip }, BASE_PACK.size),
              h('span', { style: S.chip }, BASE_PACK.license),
              installed ? h('span', { style: S.chip }, t('已安装')) : null,
              h('span', { style: { flex: 1 } }),
              h(Btn, { onClick: () => setShowDownloads(value => !value) }, t('去下载')),
            ),
            h('div', { style: S.desc }, t(BASE_PACK.summary)),
            h('div', { style: S.desc }, t('压缩包，下载后解压，把解压出来的 BaseSFX 目录路径填到下面「安装」。')),
            showDownloads ? h(DownloadLinks, null) : null,
          ),
        ),
    ),
    h(Card, { title: t('已安装'), desc: t('优先包中的音效会直接列给助手，其他音效仍可搜索。') },
      error ? h(Notice, { tone: 'error' }, error)
        : !packs ? h('p', { style: S.desc }, t('正在读取音效包…'))
        : packs.length === 0 ? h('p', { style: S.desc }, t('还没有安装任何音效包。把包目录的路径填在下面安装。'))
        : h('div', { style: S.list }, packs.map(pack => {
          const open = Boolean(openDetails[pack.id])
          return h('div', { key: pack.id, style: S.item },
            h('div', { style: S.itemHead },
              h('span', { style: { fontWeight: 600 } }, pack.name),
              h('span', { style: S.chip }, `${pack.count} ${t('条')}`),
              pack.license ? h('span', { style: S.chip }, pack.license) : null,
              h('span', { style: { flex: 1 } }),
              h(Switch, {
                checked: pack.priority,
                disabled: busy === pack.id,
                onChange: () => toggle(pack),
                label: pack.priority ? t('优先') : t('普通'),
              }),
              h(Btn, { kind: 'ghost', disabled: busy === pack.id, onClick: () => remove(pack) }, t('删除')),
              h(Btn, { onClick: () => toggleDetails(pack.id) }, open ? t('收起') : t('详情')),
            ),
            open ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 2 } },
              h('div', { style: S.mono }, pack.dir),
              pack.tokens ? h('div', { style: S.desc }, t('优先时约占用 {0}K tokens 上下文', pack.tokens)) : null,
            ) : null,
          )
        })),
      h('p', { style: { ...S.desc, marginTop: 10 } }, t('打开「优先」会占用更多上下文，建议只对常用的音效包使用。')),
    ),
    h(Card, {
      title: t('安装自定义音效包'),
      desc: t('粘贴解压后的 BaseSFX 文件夹路径，或添加自己的音效文件夹。'),
      right: h(HelpTip, { text: t('文件夹里按 FOL（动效）/ AMB（环境音）/ DSN（设计音效）分三个子目录，音频文件直接放进去就行。\n\n三个子目录可以只有一部分。如果一个都没有，文件夹里的音频会全部当作动效。\n\n不需要准备任何清单文件，安装时会自动识别。') }),
    },
      h('div', { style: S.row },
        h(TextInput, { value: installPath, placeholder: t('把音效包文件夹的路径粘贴到这里'), onChange: setInstallPath }),
        h(Btn, { kind: 'primary', disabled: busy === 'install' || !installPath.trim() || job?.status === 'running', onClick: install }, t('安装')),
      ),
      job ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
        h('div', { style: { ...S.row, justifyContent: 'space-between' } },
          h('span', { style: S.label }, job.status === 'running'
            ? (job.total ? t('正在识别 {0} / {1}', job.received, job.total) : t('正在识别…'))
            : job.status === 'done' ? t('完成：{0}', job.message || t('已安装')) : t('失败：{0}', jobFailure(job))),
          job.total ? h('span', { style: S.mono }, `${job.received} / ${job.total}`) : null,
        ),
        h('div', { style: S.bar }, h('div', { style: S.barFill(job.total ? (job.received / job.total) * 100 : 0) })),
      ) : null,
    ),
    h(Fold, { title: t('音效包目录') },
      h('div', { style: S.mono }, root || t('正在读取…')),
    ),
  )
}

const TOOL_SWITCHES = [
  { id: 'music', label: () => t('音乐（anyaudio_music）'), desc: () => t('模型可用乐谱生成音乐') },
  { id: 'sfx', label: () => t('音效（anyaudio_sfx）'), desc: () => t('本地音效库 + 线上 CC0 回退；已装的音效包不会删除，重新打开即可使用') },
  { id: 'tts', label: () => t('配音（anyaudio_tts）'), desc: () => t('关闭后模型不再配音；已生成的配音不会删除') },
  { id: 'sing', label: () => t('唱歌（anyaudio_sing）'), desc: () => t('关闭后模型不再唱歌；已装的声库不会删除') },
  { id: 'ears', label: () => t('耳朵（anyaudio_ears）'), desc: () => t('关闭后模型不再分轨、听写、识谱；已下载的耳朵文件仍可在设置页管理') },
  { id: 'sources', label: () => t('音源（anyaudio_sources）'), desc: () => t('查询与安装音源；关闭后需到设置页安装音源') },
]

function ToolSwitches({ state, reload, notify }) {
  const values = state?.config?.tools || {}
  async function toggle(id, checked) {
    try {
      await api('/config', { method: 'POST', body: { patch: { tools: { [id]: checked } } } })
      await reload()
    } catch (error) {
      notify(error.message, 'error')
    }
  }
  return h(Card, { title: t('工具开关'), desc: t('关掉用不上的工具，模型就看不到它，也不再为它占用上下文。下一轮对话生效。') },
    TOOL_SWITCHES.map(item => h('div', { key: item.id, style: { ...S.row, alignItems: 'flex-start', flexDirection: 'column', gap: 2, marginBottom: 8 } },
      h(Switch, { checked: values[item.id] !== false, onChange: checked => void toggle(item.id, checked), label: item.label(), title: item.desc() }),
      h('span', { style: S.desc }, item.desc()),
    )),
  )
}

function AdvancedTab({ state, reload, notify }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState('')
  useEffect(() => {
    if (state?.config) setText(JSON.stringify(state.config, null, 2))
  }, [state?.config])
  async function save() {
    setBusy('save')
    try {
      const parsed = JSON.parse(text)
      await api('/config', { method: 'POST', body: { patch: parsed } })
      notify(t('已保存'))
      await reload()
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }
  async function reset() {
    if (!window.confirm(t('把 AnyAudio 的所有设置恢复为默认值？（音源文件不会删除，API Key 也不会删除）'))) return
    setBusy('reset')
    try {
      await api('/config/reset', { method: 'POST', body: {} })
      notify(t('设置已恢复默认'))
      await reload()
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }
  // The guide's "seen" flag is the plugin's own number, not the shell's: the
  // shell forgets as soon as the person types, so replaying means clearing this.
  // The event reaches a guide that is already mounted, so replaying does not
  // need a page reload.
  async function replayGuide() {
    setBusy('guide')
    try {
      await api('/config', { method: 'POST', body: { patch: { ui: { onboardedVersion: 0 } } } })
      window.dispatchEvent(new CustomEvent('anyaudio:onboarding-reset'))
      notify(t('已重置。打开一个新对话即可看到引导。'))
      await reload()
    } catch (error) {
      notify(error.message, 'error')
    } finally {
      setBusy('')
    }
  }
  return h(Fragment, null,
    h(ToolSwitches, { state, reload, notify }),
    h(MixTab, { key: JSON.stringify([state.config.music, state.config.output]), state, reload, notify }),
    h(Fold, { title: t('原始配置'), desc: t('整个配置文件就是这一份 JSON，机器上所有 profile 共用。未知字段会在保存时被丢弃。') },
      h('textarea', { value: text, onChange: event => setText(event.target.value), rows: 18, style: { ...S.input, resize: 'vertical', fontFamily: 'ui-monospace, Consolas, monospace', fontSize: 12 } }),
      h('div', { style: S.row },
        h(Btn, { kind: 'primary', disabled: busy === 'save', onClick: save }, t('保存')),
        h(Btn, { onClick: () => setText(JSON.stringify(state.config, null, 2)) }, t('重新载入')),
      ),
    ),
    h(Card, { title: t('首次安装引导'), desc: t('装音源、装音效包、认识剪辑台。已经看过的话，这里可以重放。') },
      h('div', { style: S.row },
        h(Btn, { disabled: busy === 'guide', onClick: replayGuide }, t('重新播放引导')),
        h('span', { style: S.desc }, t('重置后打开一个新对话即可看到。')),
      ),
    ),
    h(Card, { title: t('恢复默认设置'), desc: t('音源文件不会删除，API Key 也不会删除。') },
      h('div', { style: S.row },
        h(Btn, { disabled: busy === 'reset', onClick: reset }, t('恢复默认设置')),
      ),
    ),
  )
}

function Page() {
  const [state, setState] = useState(null)
  const [error, setError] = useState('')
  const [toast, setToast] = useState(null)
  const [tab, setTab] = useState('sources')

  const notify = useCallback((message, tone) => {
    setToast({ message, tone })
    window.clearTimeout(notify.timer)
    notify.timer = window.setTimeout(() => setToast(null), tone === 'error' ? 9000 : 4000)
  }, [])

  const reload = useCallback(async () => {
    try {
      const data = await api('/state')
      setState(data)
      setError('')
    } catch (caught) {
      setError(caught.message)
    }
  }, [])

  useEffect(() => { reload() }, [reload])

  if (error) {
    return h('div', { style: S.page },
      h('h2', { style: S.title }, 'AnyAudio'),
      h(Notice, { tone: 'error' }, t('无法读取设置：{0}。确认插件已启用，并重启一次 DSH。', error)),
      h('div', null, h(Btn, { onClick: reload }, t('重试'))),
    )
  }
  if (!state) return h('div', { style: S.page }, h('p', { style: S.desc }, t('正在读取 AnyAudio 设置…')))

  // Record the preference as well as adopting it: the clip bay's tab label is
  // translated outside any component, so it resolves the language on every read
  // and needs to know whether a language is pinned or left on "auto".
  setLanguagePreference(state.config?.ui?.language || 'auto')
  setLanguage(detectLanguage(state.config))
  if (language() === 'en') document.documentElement.lang = 'en'

  // Translate the tab labels only after applying the saved language.
  const tabs = [
    { id: 'sources', label: t('音源'), render: () => h(FontsTab, { state, reload, notify }) },
    { id: 'fxlib', label: t('音效'), render: () => h(FxLibTab, { state, reload, notify }) },
    { id: 'tts', label: t('配音'), render: () => h(TtsTab, { state, reload, notify }) },
    { id: 'singing', label: t('唱歌'), render: () => h(SingingTab, { state, reload, notify }) },
    { id: 'ears', label: t('耳朵'), render: () => h(EarsTab, { state, reload, notify }) },
    { id: 'advanced', label: t('高级'), render: () => h(AdvancedTab, { state, reload, notify }) },
  ]

  async function saveLanguage(value) {
    try {
      await api('/config', { method: 'POST', body: { patch: { ui: { language: value } } } })
      notify(t('语言已保存'))
      await reload()
    } catch (caught) {
      notify(caught.message, 'error')
    }
  }

  const active = tabs.find(item => item.id === tab) || tabs[0]
  return h('div', { style: S.page },
    h('div', { style: { ...S.header, alignItems: 'center' } },
      h('h2', { style: S.title }, 'AnyAudio'),
      h('span', { style: { flex: 1 } }),
      h(Select, {
        value: state.config.ui?.language ?? 'auto',
        onChange: value => void saveLanguage(value),
        title: t('界面语言'),
        style: { width: 'auto', minWidth: 110, fontSize: 12 },
        options: [
          { value: 'auto', label: t('跟随系统') },
          { value: 'zh', label: t('中文') },
          { value: 'en', label: 'English' },
        ],
      }),
      h(Btn, { onClick: reload }, t('刷新')),
    ),
    h('div', { style: { ...S.row, gap: 8 } },
      h(Btn, { onClick: () => window.open(GITHUB_URL, '_blank', 'noopener,noreferrer') }, 'GitHub'),
      h('span', { style: S.desc }, t('喜欢的话给个 Star ⭐')),
      h('span', { style: { flex: 1 } }),
      h(SponsorStrip),
    ),
    h('div', { style: S.tabs }, tabs.map(item => h('button', {
      key: item.id, type: 'button', onClick: () => setTab(item.id), 'aria-pressed': item === active,
      style: { ...S.tab(item === active), flex: '1 0 auto', padding: '8px 5px', fontSize: 14,
        border: 0, borderRadius: 0, background: 'transparent',
        borderBottom: '2px solid ' + (item === active ? C.accent : 'transparent') },
    }, item.label))),
    active.render(),
    toast ? h('div', { style: { position: 'sticky', bottom: 8, zIndex: 5 } }, h(Notice, { tone: toast.tone === 'error' ? 'error' : 'info' }, toast.message)) : null,
  )
}

export {
  Page, FontsTab, FxLibTab, TtsTab, SingingTab, EarsTab, earsInstallRows, earsInstallPlan, earsStatusStale, earsHasMusic, earsSelectionForIds, earsCancelPlan, earsDownloadPlan, AdvancedTab, ToolSwitches,
}
