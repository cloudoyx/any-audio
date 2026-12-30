import { h, Fragment, useState, useEffect, S, C, Btn, Card, Select, TextInput, Switch, bytes, Notice } from './ui.js'
import { api } from './api.js'
import { t } from './i18n.js'

export function SvcSettings({ onStatus }) {
  const [state, setState] = useState(null)
  const [job, setJob] = useState(null)
  const [error, setError] = useState('')
  const [zip, setZip] = useState('')
  const [custom, setCustom] = useState({ name:'', file:'', index:'', trusted:false })
  const [waiting, setWaiting] = useState(false)
  const busy = waiting || job?.status === 'running'
  const fail = e => setError(e.message)
  const refresh = () => api('/svc/status').then(setState).catch(fail)
  useEffect(() => {
    void refresh()
    api('/jobs/active?kind=svc-install').then(r => { if (r.job) setJob(r.job) }).catch(fail)
  }, [])
  useEffect(() => {
    if (job?.status !== 'running') return
    const timer = setTimeout(async () => {
      try {
        const { job:next } = await api('/jobs?id=' + encodeURIComponent(job.id))
        setJob(next)
        if (next.status !== 'running') {
          if (next.status === 'error') setError(next.error || '操作失败，请重试')
          await refresh()
        }
      } catch (e) { setJob(null); fail(e) }
    }, 900)
    return () => clearTimeout(timer)
  }, [job])
  async function run(body) {
    setWaiting(true)
    setError('')
    try { setJob((await api('/svc/manage', {method:'POST', body})).job) }
    catch (e) {
      if (e.status === 409) {
        const active = await api('/jobs/active?kind=svc-install').catch(() => null)
        if (active?.job) { setJob(active.job); return }
      }
      fail(e)
    }
    finally { setWaiting(false) }
  }
  const button = (text, body, confirmText) => h(Btn, { disabled:busy, onClick:() => {
    if (!confirmText || window.confirm(confirmText)) void run(body)
  } }, text)
  const field = (key, placeholder) => h(TextInput, { value:custom[key], placeholder, onChange:value => setCustom({...custom,[key]:value}) })
  const installed = state?.installed
  const voices = state?.voices ?? []
  const label = busy ? t('安装中') : !state ? (error ? t('检测失败') : t('正在检测…'))
    : !installed ? t('未安装') : voices.some(v => v.available) ? t('已就绪')
    : voices.length ? t('文件缺失') : t('待装声线')
  useEffect(() => { onStatus(label) }, [label, onStatus])

  const versions = h('div', { style: S.row },
    button(installed ? t('重装 CPU 版') : t('安装 CPU 版'), { action:'install', accelerator:'cpu' }),
    button(installed ? t('重装显卡版') : t('安装显卡版'), { action:'install', accelerator:'cuda' }),
    installed && button(t('卸载环境'), {action:'uninstall'}, t('卸载换声环境和安装包？保留已装声线及工程成品。')))
  const sizeHint = h('p', { style:S.desc }, t('预计下载 1–5 GB，建议预留 20 GB。无独立显卡可选 CPU 版。'))
  const recommended = (state?.recommended ?? []).map(v => {
    const local = voices.find(x => x.id === v.model)
    return h('div', { key:v.id, style:S.item },
      h('div', { style:S.row },
        h('strong', { style:{ flex:'1 1 120px' } }, v.name),
        h('a', { href:v.url, target:'_blank', rel:'noreferrer', style:{ color:C.accent } }, t('原始来源')),
        local ? h('span', { style:{ ...S.chip, color:local.available ? C.good : C.warn } },
          local.available ? t('已安装') : t('文件缺失'))
          : button(t('下载安装 · {0}', v.size), {action:'voice',voice:v.id})),
      h('small', { style:S.desc }, v.description),
      v.id === 'sweet' && !local && h('details', null,
        h('summary', {style:{cursor:'pointer'}}, t('使用清甜原包')),
        h('div', { style:S.row },
          h(TextInput,{value:zip,onChange:setZip,placeholder:t('演唱版 v1 原始 zip 完整路径')}),
          zip.trim() && button(t('从本地安装'),{action:'voice',voice:v.id,file:zip.trim()}))))
  })

  return h(Fragment, null,
    error && h(Notice, {tone:'error'}, error),
    job?.status === 'running' && job.cancellable && h(Btn,{onClick:() =>
      api('/svc/cancel',{method:'POST',body:{jobId:job.id}}).catch(fail)},t('取消安装')),
    job?.status === 'cancelled' && h(Notice,null,t('已取消，已下载的文件会保留。')),
    busy && h('div', {role:'status'}, job?.message || t('准备中…'),
      job?.total ? ' · ' + bytes(job.received) + ' / ' + bytes(job.total) : ''),
    !state && !error && h('p', { style:S.desc }, t('正在检测…')),
    state && !installed && h(Card, {title:t('安装换声环境')}, versions, sizeHint),
    voices.length > 0 && h(Card, {title:t('我的声线')},
      ...voices.map(v => h('div', { key:v.id, style:S.row },
        h('div', {style:{flex:'1 1 140px', overflowWrap:'anywhere'}},
          h('strong', null, v.name),
          h('p', {style:S.desc}, v.available ? v.index ? t('含配套索引') : t('无索引')
            : t('文件缺失，请先移除记录再安装。'))),
        button(t('移除'), {action:'remove',id:v.id}, t('移除「{0}」的本地副本？外部原文件和已有成品不受影响。',v.name)))),
      installed && voices.some(v => v.available) && h('p',{style:S.desc},t('在剪辑台的主唱轨道头点击「换声」即可试听。'))),
    state && h('div', {style:S.card},
      voices.length ? h('details', null,
        h('summary',{style:{...S.cardTitle,cursor:'pointer'}},t('添加推荐声线')),
        h('div',{style:{...S.list, marginTop:8}}, recommended))
        : h(Fragment, null, h('strong',{style:S.cardTitle},t('选择声线')), recommended),
      h('details', null,
        h('summary',{style:{...S.cardTitle,cursor:'pointer'}},t('导入自定义声线')),
        h('div',{style:{...S.list,marginTop:8}},
          h('p',{style:S.desc},t('先安装换声环境。仅支持带音高的 RVC v2 成品，索引需与声线配套。')),
          field('name',t('显示名称')),field('file',t('模型 .pth 完整路径')),field('index',t('配套 .index 完整路径（可选）')),
          h(Switch,{checked:custom.trusted,label:t('我确认模型与索引来源可信'),onChange:trusted => setCustom({...custom,trusted})}),
          custom.trusted && button(t('导入副本'),{action:'voice',voice:'custom',...custom})))),
    state && h('div', {style:S.card},
      installed && h('div', {style:S.row},
        h('strong', null, t('使用设备')),
        h(Select, { value:state.device, title:t('换声设备'), disabled:busy, style:{width:'auto'},
          options:[{value:'auto',label:t('自动')},{value:'cpu',label:'CPU'},...(state.accelerator === 'cuda' ? [{value:'cuda',label:'NVIDIA CUDA'}] : [])],
          onChange:device => run({action:'device',device}) })),
      h('details',null,
        h('summary',{style:{...S.cardTitle,cursor:'pointer'}},t('环境管理')),
        h('div',{style:{...S.list,marginTop:8}},
          installed && h('strong', null, t('已安装') + ' · ' + state.accelerator.toUpperCase()),
          installed && versions, installed && sizeHint,
          h('div',{style:S.mono},state.downloads)))))
}
