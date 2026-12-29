import { h, useState, useEffect, S, C, Btn, Card, Select, TextInput, Switch, bytes, Notice } from './ui.js'
import { api } from './api.js'

export function SvcSettings() {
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
    catch (e) { fail(e) }
    finally { setWaiting(false) }
  }
  const button = (text, body, confirmText) => h(Btn, { disabled:busy, onClick:() => {
    if (!confirmText || window.confirm(confirmText)) void run(body)
  } }, text)
  const field = (key, placeholder) => h(TextInput, { value:custom[key], placeholder, onChange:value => setCustom({...custom,[key]:value}) })
  return h(Card, { title:'歌声转换 · SVC', desc:'保留已有演唱的旋律与咬字，换一个音色。可独立安装，无需按谱演唱声库。' },
    error && h(Notice, {tone:'error'}, error),
    state && h('div', {style:S.row},
      h('strong', null, state.installed ? '已安装 · ' + state.accelerator.toUpperCase() : '尚未安装'),
      state.installed && h(Select, { value:state.device, title:'换声设备', disabled:busy,
        options:[{value:'auto',label:'自动'},{value:'cpu',label:'CPU'},...(state.accelerator === 'cuda' ? [{value:'cuda',label:'NVIDIA 显卡'}] : [])],
        onChange:device => run({action:'device',device}) }),
      button(state.installed ? '重装 CPU 版' : '安装 CPU 版',{action:'install',accelerator:'cpu'}),
      button(state.installed ? '重装显卡版' : '安装显卡版',{action:'install',accelerator:'cuda'}),
      state.installed && button('卸载环境',{action:'uninstall'},'卸载换声环境和安装包？保留已装声线及工程成品。')),
    h('div',{style:S.desc}, 'Windows 64 位 · CPU 可用，NVIDIA 更快。预计下载约 1–5 GB，建议预留 20 GB。显卡版支持复用匹配的计算组件安装包，CPU 版计算组件需联网安装。'),
    state && h('div',{style:{...S.desc,overflowWrap:'anywhere'}}, state.downloads),
    busy && h('div',{role:'status'}, job?.message || '准备中…', job?.total ? ' · ' + bytes(job.received) + ' / ' + bytes(job.total) : ''),
    job?.status === 'done' && h('span',{style:{color:C.good}},'已完成'),
    ...(state?.recommended ?? []).map(v => h('div',{key:v.id,style:{borderTop:'1px solid '+C.border,paddingTop:12}},
      h('div',{style:S.row},h('strong',null,v.name),h('span',{style:S.desc},v.description),
        h('a',{href:v.url,target:'_blank',rel:'noreferrer'},'原始来源'),
        state.voices.some(x => x.id === v.model && x.available) ? h('span',{style:S.chip},'已安装') :
          button('下载安装 · ' + v.size, {action:'voice',voice:v.id})),
      h('p',{style:S.desc},v.terms),
      v.id === 'sweet' && h('details',null,h('summary',null,'使用已下载的演唱版压缩包'),
        h(TextInput,{value:zip,onChange:setZip,placeholder:'演唱版 v1 原始 zip 完整路径'}),
        zip && button('从本地安装',{action:'voice',voice:v.id,file:zip.trim()})))),
    h('details',null,h('summary',null,'导入自定义声线'),
      h('p',{style:S.desc},'支持带音高的 RVC v2 成品。只导入可信文件，索引必须与声线配套。不保证第三方模型的效果。'),
      field('name','显示名称'),field('file','模型 .pth 完整路径'),field('index','配套 .index 完整路径（可选）'),
      h(Switch,{checked:custom.trusted,label:'我确认模型与索引来源可信',onChange:trusted => setCustom({...custom,trusted})}),
      custom.trusted && button('导入副本',{action:'voice',voice:'custom',...custom})),
    ...(state?.voices ?? []).map(v => h('div',{key:v.id,style:S.row},
      h('span',null,v.name), h('span',{style:S.desc},v.available ? v.index ? '含配套索引' : '无索引' : '文件缺失'),
      button('移除',{action:'remove',id:v.id},'移除「'+v.name+'」的本地副本？外部原文件和已有成品不受影响。'))),
    h('div',{style:S.desc},'试听时，在剪辑台选中一段人声，点击「换声」。'))
}
