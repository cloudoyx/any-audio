import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, rename, rm, lstat } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { projectDir, resolveInside } from './paths.js'
import { atomicWriteJson, readDraft, readProject, readMaterialIndex, saveProject, writeMaterialIndex } from './store.js'
import { validateMaterial } from './materials.js'
import { validateProject } from './schema.js'
import { readRollDrafts } from './score.js'
import { arrangementFromDirectory, visibleNotes } from './parts.js'

const active = new Set()
export async function exclusive(root, id, run) {
  const dir = projectDir(root, id)
  if (active.has(dir)) throw new Error('工程正在处理中，请稍后重试')
  active.add(dir)
  try { return await run(dir) } finally { active.delete(dir) }
}
export async function committed(root, id) {
  if (await readDraft(root, id)) throw new Error('剪辑台有未保存的修改，请先保存或放弃草稿')
  if (Object.keys(await readRollDrafts(projectDir(root,id))).length) throw new Error('请先应用或放弃改谱草稿')
  const project = await readProject(root, id)
  if (project.id !== id) throw new Error('工程标识不一致')
  return { project, index: await readMaterialIndex(root, id) }
}

async function hash(path) {
  const digest = createHash('sha256')
  for await (const block of createReadStream(path)) digest.update(block)
  return digest.digest('hex')
}
const exists = async path => {
  try {
    if ((await lstat(path)).isSymbolicLink()) throw new Error('不支持链接文件')
    return true
  } catch (e) { if (e.code === 'ENOENT') return false; throw e }
}
function references({ project, index }) {
  validateProject(project)
  const paths = new Set()
  const ids = new Set()
  for (const m of index.materials) {
    validateMaterial(m)
    ids.add(m.id)
    paths.add(m.file)
    for (const key of ['snapshot', 'score', 'original', 'video']) {
      if (m.source?.[key]) paths.add(m.source[key])
    }
  }
  for (const t of project.tracks) for (const i of t.items) {
    if (!ids.has(i.material)) throw new Error('缺少素材记录 ' + i.material)
  }
  if (project.video) paths.add(project.video.path)
  return paths
}
async function checkedPath(dir, file) {
  if (!/^(materials|sources|video)\/[^/\\:]+$/.test(file) || /\/index\.json$/i.test(file))
    throw new Error('工程素材路径无效 ' + file)
  const path = resolveInside(dir, file)
  await exists(dirname(path))
  await exists(path)
  return path
}
async function capture(dir, state, store = false) {
  const files = {}
  const paths = references(state)
  for (const m of state.index.materials) {
    const peaks = 'materials/' + m.id + '.peaks.json'
    if (await exists(await checkedPath(dir, peaks))) paths.add(peaks)
  }
  for (const file of paths) {
    const path = await checkedPath(dir, file)
    const key = await hash(path)
    files[file] = key
    if (!store) continue
    const dest = join(dir, 'versions', 'objects', key)
    if (await exists(dest) && await hash(dest) === key) continue
    const tmp = dest + '.' + randomUUID()
    try {
      await copyFile(path, tmp)
      if (await hash(tmp) !== key) throw new Error('保存时素材发生变化，请重试')
      await rename(tmp, dest)
    } finally { await rm(tmp, { force: true }) }
  }
  // Keep only counts and event signatures, never another full copy of a score.
  const scores = {}
  for (const { item,parts } of await arrangementFromDirectory(dir,state)) {
    if (!parts) continue
    scores[item.id] = parts.map(p => {
      const notes = visibleNotes(p.notes,item)
      const digest = events => createHash('sha256').update(JSON.stringify(events)).digest('hex')
      return { name:p.name,count:notes.length,
        timing:digest(notes.map(n => [+(n.start-item.startSec).toFixed(6),n.duration])),
        pitch:digest(notes.map(n => n.midi)),lyrics:digest(notes.map(n => n.lyric).filter(Boolean)) }
    })
  }
  return { ...state, files, scores }
}
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b)
const fields = { name:'名称', category:'类别', muted:'静音', solo:'独奏', material:'素材', startSec:'位置',
  inSec:'剪入', outSec:'剪出', gainDb:'音量', pan:'声像', fx:'效果器', envelopes:'包络',
  fadeInSec:'淡入', fadeOutSec:'淡出', label:'标签', durationSec:'时长', musicGrid:'节拍',
  masterFaderDb:'总音量', normalizeGainDb:'归一化', masterFx:'总线效果', video:'视频', composition:'曲式与创作记录' }
export function compare(a,b) {
  const changes = []
  function diff(label, x, y) {
    for (const [key,title] of Object.entries(fields)) {
      if (same(x[key],y[key])) continue
      const values = [x[key],y[key]]
      if (key === 'fx' || key === 'masterFx' || key === 'envelopes') {
        const details = []
        let count = 0
        function explain(path,l,r) {
          if (same(l,r)) return
          if (l && r && typeof l === 'object' && typeof r === 'object') {
            for (const k of new Set([...Object.keys(l),...Object.keys(r)])) {
              const suffix = Array.isArray(l) ? '#' + (Number(k)+1) + (r[k]?.type || l[k]?.type || '') : '.' + k
              explain(path+suffix,l[k],r[k])
            }
          } else {
            count++
            const show = v => typeof v === 'object' && v ? v.type || (Array.isArray(v) ? v.length+'点' : JSON.stringify(v).slice(0,70)) : v ?? '无'
            if (details.length < 5) details.push(path+' '+show(l)+' → '+show(r))
          }
        }
        explain('',values[0] ?? (key === 'envelopes' ? {} : []),values[1] ?? (key === 'envelopes' ? {} : []))
        if (count) {
          changes.push(label+' · '+title+' '+details.join('，')+(count>5 ? '（共'+count+'项）' : ''))
          continue
        }
      }
      const display = v => {
        if (key === 'fx' || key === 'masterFx') return v?.map(f => f.type).join(' / ') || '无'
        if (key === 'envelopes') return Object.entries(v ?? {}).map(([k,p]) => (k === 'pan' ? '声像' : '音量') + p.length + '点').join(' ') || '无'
        if (key === 'musicGrid') return v ? v.bpm + ' BPM ' + v.meter + ' 起点 ' + v.offsetSec + 's' : '无'
        if (key === 'composition') return v?.sections?.map(s => s.name+'('+s.bar+'–'+(s.bar+s.bars-1)+')').join(' ') || '无'
        if (key === 'video') return v?.path || '无'
        if (key === 'material') return '已替换'
        return v ?? '无'
      }
      const [before,after] = values.map(display)
      const detail = before === after ? (key === 'material' ? '已替换' : '参数已修改') : before + ' → ' + after
      changes.push(label + ' · ' + title + ' ' + detail)
    }
  }
  function rows(left,right,label,visit) {
    const l = new Map(left.map(t => [t.id,t])), r = new Map(right.map(t => [t.id,t]))
    for (const id of new Set([...l.keys(),...r.keys()])) {
      const x = l.get(id), y = r.get(id)
      const name = label + ' ' + ((y ?? x).name || (y ?? x).label || id)
      if (!x || !y) changes.push((x ? '移除' : '新增') + name)
      else visit(name,x,y)
    }
  }
  diff('工程',a.project,b.project)
  rows(a.index.materials,b.index.materials,'素材',(name,x,y) => {
    if (a.files[x.file] !== b.files[y.file]) changes.push(name + ' 音频变化')
    const source = m => m.source?.score || m.source?.snapshot
    if (a.files[source(x)] !== b.files[source(y)]) changes.push(name + ' 源文件变化')
  })
  const score = (state,item) => {
    const m = state.index.materials.find(t => t.id === item.material)
    return state.files[m?.source?.score || (m?.kind.startsWith('music') && m.source?.snapshot)]
  }
  rows(a.project.tracks,b.project.tracks,'轨道',(name,x,y) => {
    diff(name,x,y)
    rows(x.items,y.items,name + ' 片段',(label,p,q) => {
      diff(label,p,q)
      const left = a.scores?.[p.id], right = b.scores?.[q.id]
      if (left && right && !same(left,right)) {
        for (const [i,part] of right.entries()) {
          const prev = left[i]
          if (same(prev,part)) continue
          const kinds = []
          if (prev?.timing !== part.timing) kinds.push('时间')
          if (prev?.pitch !== part.pitch) kinds.push('音高')
          if (prev?.lyrics !== part.lyrics) kinds.push('歌词')
          changes.push(label + ' 谱面变化 · ' + part.name + ' ' + (prev?.count ?? 0) + ' → ' + part.count + ' 音符 ' + kinds.join('、'))
        }
        for (const part of left.slice(right.length)) changes.push(label + ' 移除声部 ' + part.name)
      } else if (score(a,p) !== score(b,q)) changes.push(label + ' 谱面变化')
    })
  })
  return { count: changes.length, changes: changes.slice(0,100), ...(changes.length > 100 ? { truncated:true } : {}) }
}
export function versions(root, id, args) {
  return exclusive(root, id, async dir => {
    const folder = join(dir, 'versions')
    const objects = join(folder, 'objects')
    await exists(folder)
    await exists(objects)
    await mkdir(objects, { recursive: true })
    const load = async key => {
      if (typeof key !== 'string' || !/^[a-f0-9-]{36}$/.test(key)) throw new Error('需要历史版本 ID')
      const file = join(folder,key + '.json')
      await exists(file)
      const v = JSON.parse(await readFile(file,'utf8'))
      if (v.project.id !== id || v.info.id !== key) throw new Error('版本不属于当前工程')
      return v
    }
    const save = async (state,name,note) => {
      if (typeof name !== 'string' || !name.trim()) throw new Error('请填写版本名称')
      const info = { id: randomUUID(), name: name.trim(), note: String(note ?? ''), createdAt: new Date().toISOString() }
      const snapshot = await capture(dir,state,true)
      if (!same(state,await committed(root,id))) throw new Error('工程已发生变化，请重试')
      await atomicWriteJson(join(folder,info.id + '.json'), { info, ...snapshot })
      return info
    }
    if (args.mode === 'snapshots') {
      const history = []
      for (const file of await readdir(folder)) if (file.endsWith('.json')) history.push((await load(file.slice(0,-5))).info)
      return { history: history.sort((a,b) => b.createdAt.localeCompare(a.createdAt)) }
    }
    if (args.mode === 'snapshot') return { saved: await save(await committed(root,id),args.name,args.note) }
    const target = await load(args.versionId)
    if (args.mode === 'compare_versions') {
      const other = args.otherVersionId ? await load(args.otherVersionId) : await capture(dir,await committed(root,id))
      return compare(target,other)
    }
    if (args.mode !== 'restore_snapshot') throw new Error('未知版本操作')
    for (const file of references(target)) if (!target.files[file]) throw new Error('历史素材缺失 ' + file)
    const pending = []
    try {
      for (const [file,key] of Object.entries(target.files)) {
        const path = await checkedPath(dir,file)
        if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('历史文件记录损坏')
        const src = join(objects,key)
        if (!await exists(src) || await hash(src) !== key) throw new Error('历史素材缺失或损坏 ' + file)
        if (await exists(path) && await hash(path) === key) continue
        const tmp = path + '.' + randomUUID()
        pending.push({ path, tmp, old: tmp + '.old' })
        await mkdir(dirname(path), { recursive: true })
        await copyFile(src,tmp)
      }
      const before = await committed(root,id)
      const backup = await save(before,'恢复前 · ' + target.info.name,'自动保存')
      try {
        for (const p of pending) {
          if (await exists(p.path)) { await rename(p.path,p.old); p.moved = true }
          await rename(p.tmp,p.path)
          p.replaced = true
        }
        await writeMaterialIndex(root,id,target.index)
        await saveProject(root,{ ...target.project, arrangementRevision:randomUUID() },{ by:'agent',note:'恢复 ' + target.info.name })
      } catch (error) {
        for (const p of pending.reverse()) {
          if (p.replaced) await rm(p.path,{ force:true })
          if (p.moved) await rename(p.old,p.path)
        }
        await writeMaterialIndex(root,id,before.index)
        throw error
      }
      for (const p of pending) if (p.moved) await rm(p.old,{ force:true })
      return { restored: target.info, backup }
    } finally { for (const p of pending) await rm(p.tmp,{ force:true }) }
  })
}
