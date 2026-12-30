import { h, useState, useEffect, useRef, useSurface, Btn, NumberInput, Slider, Select, Switch, Notice, C, S } from '../ui.js'
import { t } from '../i18n.js'
import { api } from '../api.js'
import { usePlayback } from './audio.js'
import { loadPeaks, peaksUrl } from './peaks.js'
import { editSvcRegions } from '../../project/svc-regions.js'

const controls = () => [
  ['pitch',t('升降调'),-24,24,1,t('半音。只改变所选演唱的音高，不改变伴奏。')],
  ['retrieval',t('音色检索'),0,1,0.01,t('提高后更多参考声线素材，过强可能影响咬字。')],
  ['protect',t('辅音保护'),0,0.5,0.01,t('数值越低，越保留原唱的辅音和呼吸。')],
  ['dynamics',t('音量动态'),0,1,0.01,t('低值跟随原唱，高值保留换声后的强弱。')],
  ['tune',t('自动修音'),0,1,0.01,t('零为关闭。提高后音高更靠近标准音，可能削弱滑音。')],
]
const seconds = v => Math.round(v*1000)/1000

function Wave({ peaks, start, end, color }) {
  const canvas = useRef()
  useEffect(() => {
    const ctx = canvas.current.getContext('2d')
    ctx.clearRect(0,0,1200,92)
    if (!peaks) return
    ctx.fillStyle = color
    const scale = (end-start)*peaks.bucketsPerSecond/1200
    const first = start*peaks.bucketsPerSecond
    for (let i=0;i<1200;i++) {
      let lo = 0, hi = 0
      for (let j=Math.floor(first+i*scale);j<Math.ceil(first+(i+1)*scale);j++) {
        lo = Math.min(lo,peaks.min[j] || 0)
        hi = Math.max(hi,peaks.max[j] || 0)
      }
      ctx.fillRect(i,46-hi*45,1,Math.max(1,(hi-lo)*45))
    }
  },[peaks,start,end,color])
  return h('canvas',{ref:canvas,width:1200,height:92,style:{width:'100%',height:62,display:'block'}})
}

export function SvcEditor({context,onClose}) {
  const { root, projectId, item, material, project, update, refreshMaterials } = context
  const old = material.source?.svc
  const original = old?.original ?? material.id
  const surface = useSurface()
  const player = usePlayback(root,projectId)
  const [info,setInfo] = useState(null)
  const [error,setError] = useState('')
  const [peaks,setPeaks] = useState([])
  const [preview,setPreview] = useState(null)
  const [busy,setBusy] = useState(false)
  const [source,setSource] = useState(!old)
  const [loop,setLoop] = useState(false)
  const [contextAudio,setContextAudio] = useState(false)
  const [mix,setMix] = useState(false)
  const [selection,setSelection] = useState(null)
  const [edits,setEdits] = useState([])
  const anchor = useRef(null)
  const token = useRef(null)
  const rendered = useRef(null)
  const [progress,setProgress] = useState(null)
  const pending = useRef(null)
  const alive = useRef(true)
  const repeat = useRef(null)
  const query = new URLSearchParams({root,project:projectId})
  const send = body => api('/clipbay/svc?' + query,{method:'POST',body:{...body,materialId:material.id}})
  function forget(id) {
    if (id) void send({action:'discard',token:id}).catch(() => {})
  }
  useEffect(() => {
    alive.current = true
    api('/svc/status').then(setInfo).catch(e => setError(e.message))
    Promise.all([original,material.id].map(id => loadPeaks(peaksUrl(root,projectId,id)))).then(setPeaks)
    return () => { alive.current=false; if (pending.current) void send({action:'cancel',requestId:pending.current}).catch(()=>{}); forget(token.current) }
  },[])
  const voices = info?.voices.filter(v => v.available) ?? []
  const initial = voices.find(v => v.preset==='sweet') ?? voices[0]
  const rate = old?.rate || 48000
  const frames = Math.round(material.durationSec*rate)
  const defaults = old?.settings ?? {voice:initial?.id}
  let global = defaults
  let regions = old?.regions ?? []
  for (const edit of edits) {
    if (edit.fromSec == null) {
      if (edit.reset) regions = []
      global = {...(edit.reset ? {} : global), ...edit.settings}
      for (const key of Object.keys(global)) if (global[key] === null) delete global[key]
    } else {
      regions = editSvcRegions(regions,frames,{start:Math.round(edit.fromSec*rate),end:Math.round(edit.toSec*rate)},edit.settings)
    }
  }
  const left = item.inSec, right = item.outSec
  const from = selection?.fromSec ?? left, to = selection?.toSec ?? right
  const listenFrom = contextAudio ? Math.max(left,from-1) : from
  const listenTo = contextAudio ? Math.min(right,to+1) : to
  const at = Math.round(from*rate)
  const local = selection && regions.find(r => r.start <= at && at < r.end)
  const selected = {...global,...local?.settings}
  const voice = voices.find(v => v.id === selected.voice)
  const values = {pitch:0, protect:0.33, tune:0,...voice?.defaults,...selected}
  const timeline = s => item.startSec+s-left
  const auditionStart = useRef(0)
  auditionStart.current = timeline(listenFrom)
  const current = Math.max(left,Math.min(right,player.positionSec-item.startSec+left))
  const pct = v => 100*(v-left)/(right-left)+'%'
  const position = e => {
    const rect = e.currentTarget.getBoundingClientRect()
    return Math.max(left, Math.min(right, seconds(left+(right-left)*(e.clientX-rect.left)/rect.width)))
  }
  function invalidate() {
    player.pause()
    // Keep the last audition as a possible base until replaced or closed.
    setPreview(null)
    setSource(!old)
    setError('')
  }
  function change(edit) {
    invalidate()
    setEdits(previous => {
      const last = previous.at(-1)
      if (last && last !== rendered.current && !last.reset && !edit.reset && last.settings && edit.settings &&
          Object.keys(last.settings).join() === Object.keys(edit.settings).join() &&
          last.fromSec === edit.fromSec && last.toSec === edit.toSec) {
        return [...previous.slice(0,-1),{...edit,settings:{...last.settings,...edit.settings}}]
      }
      return [...previous,edit]
    })
  }
  function adjust(settings) { change({...selection,settings}) }
  function select(a,b) {
    player.pause()
    if (Number.isFinite(a) && Number.isFinite(b) && a>=left && b<=right && b-a>=0.001) {
      setSelection({fromSec:a,toSec:b})
      player.seek(timeline(contextAudio ? Math.max(left,a-1) : a))
    }
  }
  function play(start=listenFrom, raw=source, backing=mix) {
    const id = raw ? original : preview ? 'svc:'+preview.token : material.id
    const tracks = project.tracks.map(track => {
      const target = track.items.some(i => i.id===item.id)
      return {...track, muted:target ? false : track.muted, solo:backing && (track.solo || (target && project.tracks.some(t=>t.solo))),
        items:track.items.flatMap(i => i.id===item.id ? [{...i,material:id,muted:false}] : backing ? [i] : [])}
    })
    player.setProject({...project,tracks})
    void player.play(timeline(start),{until:timeline(listenTo),onEnd:()=>repeat.current?.()})
  }
  repeat.current = () => { if (alive.current) { if (loop) play(); else player.seek(auditionStart.current) } }
  async function render() {
    setBusy(true); setError(''); player.pause()
    const requestId = Date.now().toString(36)+'-'+Math.random().toString(36).slice(2)
    pending.current=requestId
    let done = false, timer
    async function poll() {
      if (done || !alive.current) return
      try {
        const data = await send({action:'progress',requestId})
        if (!done && alive.current) setProgress(data.progress)
      } catch { /* The preview request reports conversion failures. */ }
      if (!done && alive.current) timer = setTimeout(poll,700)
    }
    timer = setTimeout(poll,500)
    try {
      const list = old && edits.length ? edits : [{settings:defaults},...edits]
      const data = await send({action:'preview',edits:list,previous:token.current,requestId})
      if (!alive.current) { forget(data.token); return }
      forget(token.current)
      token.current=data.token
      rendered.current=edits.at(-1)
      player.pause()
      setPreview(data); setSource(false); player.seek(auditionStart.current)
    } catch (e) { setError(e.message) }
    finally { pending.current=null; done=true; clearTimeout(timer); setProgress(null); setBusy(false) }
  }
  async function apply() {
    setBusy(true); setError(''); player.pause()
    try {
      if (context.liveProject && !context.liveProject.tracks.some(track =>
        track.items.some(clip=>clip.id===item.id && clip.material===material.id))) {
        throw Error(t('片段已变化，请重新打开换声窗口'))
      }
      const data = await send({action:'apply',token:preview.token})
      token.current=null
      update(draft => {
        const clip = draft.tracks.flatMap(t=>t.items).find(i => i.id===item.id)
        if (!clip || clip.material!==material.id) throw Error(t('片段已变化，请重新打开换声窗口'))
        clip.material=data.material.id
      },t('应用歌声转换'))
      await refreshMaterials()
      onClose()
    } catch (e) { setError(e.message); setBusy(false) }
  }
  const row = {...S.row,flexWrap:'wrap'}
  return h('div',{role:'dialog','aria-label':t('歌声转换'),style:{position:'absolute',inset:0,zIndex:65,
    padding:18,overflow:'auto',background:surface,display:'flex',flexDirection:'column',gap:12,fontSize:13}},
    h('div',{style:{...row,justifyContent:'space-between'}},
      h('strong',{style:{fontSize:16}},t('歌声转换 · ')+(item.label || material.id)),
      h('div',{style:row},
        h(Btn,{onClick:()=>{invalidate();setEdits(list=>list.slice(0,-1))},disabled:busy || !edits.length},t('撤销调整')),
        h(Btn,{onClick:onClose,disabled:busy && !pending.current},t('取消')),
        h(Btn,{onClick:render,disabled:busy || !voice || !info?.installed},busy?t('处理中…'):t('生成试听')),
        h(Btn,{kind:'primary',onClick:apply,disabled:busy || !preview},t('应用到此片段')))),
    progress?.total > 1 && h('div',{style:row,role:'status'},
      h('progress',{value:progress.completed,max:progress.total}),
      t('正在转换演唱 · 第 {0} / {1} 段',progress.completed+1,progress.total)),
    (error || player.error) && h(Notice,{tone:'error'},error || player.error),
    info && (!info.installed || !voices.length) && h(Notice,null,t('请先到「设置 → 唱歌」安装歌声转换环境和声线。')),
    info && old && !voice && h(Notice,null,t('原声线未安装，请改选其他声线或重新安装。已有转换仍可播放。')),
    h('div',{style:row},
      h(Btn,{kind:!selection?'primary':'normal',onClick:()=>{player.pause();setSelection(null)}},t('整份素材')),
      h('span',null,t('拖选波形或输入原素材时间（秒）')),
      h(NumberInput,{value:from,step:0.01,title:t('选区起点'),style:{width:90},onChange:v=>select(v,to)}),
      '—',h(NumberInput,{value:to,step:0.01,title:t('选区终点'),style:{width:90},onChange:v=>select(from,v)}),
      selection && h('strong',null,t('仅调整选区 · ')+seconds(to-from)+t(' 秒'))),
    h('div',{style:{position:'relative',background:C.softer,borderRadius:8,cursor:'crosshair',touchAction:'none',userSelect:'none',overflow:'hidden',flexShrink:0},
      onPointerDown:e=>{anchor.current=position(e);e.currentTarget.setPointerCapture(e.pointerId)},
      onPointerMove:e=>{ if(anchor.current!=null) select(Math.min(anchor.current,position(e)),Math.max(anchor.current,position(e))) },
      onPointerCancel:()=>{anchor.current=null},
      onPointerUp:e=>{const a=anchor.current,b=position(e);anchor.current=null;if(a==null)return
        if(Math.abs(a-b)<0.001){player.pause();player.seek(timeline(b))}else select(Math.min(a,b),Math.max(a,b))}},
      h('span',{style:S.desc},t('原始人声')),h(Wave,{peaks:peaks[0],start:left,end:right,color:'#8494a9'}),
      h('span',{style:S.desc},preview?t('本次试听'):old?t('已有转换'):t('生成后显示转换波形')),
      h(Wave,{peaks:preview?.peaks ?? (old ? peaks[1] : null),start:left,end:right,color:'#4687dc'}),
      ...regions.map(r=>h('div',{key:r.start,style:{position:'absolute',bottom:0,height:5,background:C.good,left:pct(r.start/rate),width:100*(r.end-r.start)/rate/(right-left)+'%'}})),
      selection && h('div',{style:{position:'absolute',insetBlock:0,left:pct(from),right:100*(right-to)/(right-left)+'%',background:'#458aff25',borderInline:'1px solid '+C.accent}}),
      h('div',{'data-svc-playhead':true,style:{position:'absolute',insetBlock:0,left:pct(current),width:2,background:C.warn}})),
    h('div',{style:row},
      h(Btn,{onClick:()=>player.playing||player.preparing?player.pause():play(current>=listenFrom && current<listenTo ? current : listenFrom)},player.playing||player.preparing?t('暂停'):t('播放')),
      h(Btn,{onClick:()=>play()},t('从头听')),
      selection && h(Switch,{label:t('连听前后各 1 秒'),checked:contextAudio,onChange:v=>{
        player.pause();setContextAudio(v);player.seek(timeline(v ? Math.max(left,from-1) : from))
      }}),
      selection && contextAudio && h('span',{style:S.desc},t('试听 ')+seconds(listenFrom)+'–'+seconds(listenTo)+t(' 秒，调整范围不变')),
      h(Btn,{disabled:!preview&&!old,onClick:()=>{setSource(!source);if(player.playing)play(current,!source)}},source?t('正听原声 · 切换转换'):t('正听转换 · 切换原声')),
      h(Switch,{label:t('循环'),checked:loop,onChange:setLoop}),
      h(Switch,{label:t('带伴奏'),checked:mix,onChange:v=>{setMix(v);if(player.playing)play(current,source,v)}})),
    selection && !old && h(Notice,null,t('首次换声会先转换整份素材，选区使用单独设置。只有当前片段会被替换。')),
    h('fieldset',{disabled:busy,style:{border:'1px solid '+C.border,borderRadius:10,display:'grid',gap:14,padding:16}},
      h('legend',null,selection?t('选区设置 · 跨区域显示起点值，只改动指定项目'):t('整段设置 · 局部覆盖优先')),
      h('div',{style:row},t('目标声线'),
        h(Select,{title:t('目标声线'),value:voice?.id ?? '',options:[...(!voice?[{value:'',label:t('请选择可用声线')}]:[]),...voices.map(v=>({value:v.id,label:v.name}))],
          onChange:id=>adjust({voice:id})}),
        !old && voice && !edits.some(e=>e.settings?.voice) && h('span',{style:S.desc},t('预选声线，可切换')),
        voice?.preset && h('span',{style:S.desc},t(info.recommended?.find(v=>v.id===voice.preset)?.terms ?? '')),
        h(Btn,{disabled:busy || !voice,onClick:()=>selection?adjust(null):change({reset:true,settings:{voice:voice.id}})},selection?t('恢复跟随整段'):t('恢复推荐值并清除局部调整'))),
      ...controls().map(([key,label,min,max,step,hint])=>h('div',{key},
        h('div',{style:row},h('span',{style:{width:88}},label),
          h(Slider,{min,max,step,value:values[key]??0,title:label,onChange:v=>adjust({[key]:v}),disabled:busy || (key==='retrieval'&&!voice?.index)}),
          h('span',{style:{width:50,fontVariantNumeric:'tabular-nums'}},values[key]??0),
          h(Btn,{disabled:busy,onClick:()=>adjust({[key]:null})},selection?t('跟随整段'):t('默认'))),
        h('div',{style:S.desc},hint)))),
    regions.length>0 && h('div',{style:row},t('局部调整'),...regions.filter(r=>r.end/rate>left&&r.start/rate<right).map(r=>
      h(Btn,{key:r.start,onClick:()=>select(Math.max(left,r.start/rate),Math.min(right,r.end/rate))},
        seconds(r.start/rate)+'–'+seconds(r.end/rate)+t(' 秒 · ')+(voices.find(v=>v.id===r.settings.voice)?.name || t('自定义'))))),
    h('div',{style:S.desc},t('波形显示当前片段的素材范围。转换使用原始人声，试听不会修改工程。应用后可在剪辑台撤销，保存工程后生效。')))
}
