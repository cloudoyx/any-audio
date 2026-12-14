/**
 * 局部重唱：把改过的分句重新交给唱歌引擎，再把结果拼回原素材。
 *
 * 两个约束决定了这里的做法：
 *  - 只渲染被改动的分句（方案 §4 第 5 条），其余样本原样保留；
 *  - 新结果放在原句的素材时间上，不重新排版整首歌。
 *
 * 拼接是确定性的样本操作，不调用 ffmpeg，也不需要浏览器：
 * 读原素材的采样率与声道，清零旧分句覆盖的区间，再把新片段写到同一个
 * 起始帧。声库演唱失败会抛错，绝不拿旧声音冒充新结果。
 *
 * 连续试听复用同一个唱歌进程：冷启动的运行时与声库加载只付一次，之后
 * 只付推理；进程按 device/voicebank 自行回收，空闲 60 秒关闭。测试换工厂
 * 是一条隔离边界，旧进程先退出，新工厂不会复用它。
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { conformChannels, encodeWav, parseWav, resample } from '../audio/wav.js'
import { createSingingProcess } from '../audio/singing-process.js'
import { projectDir } from './paths.js'
import { derivePhrases, MIN_NOTE_SEC, ScoreError } from './score.js'

const defaultProcessFactory = (options) => createSingingProcess(options)
let processFactory = defaultProcessFactory

// 连续试听只留一个唱歌进程：预览、应用、下一句改动都复用它。进程自己按
// device/voicebank 变化回收，空闲 60 秒后关闭；这里不再每渲染一次就重开，
// 冷启动的模型加载只付一次。串行由进程管理器内部的队列保证。
let sharedProcess = null
// 换工厂（只发生在测试里）或显式关闭时，先等旧进程退出再让下一次渲染建新
// 进程，任何时刻都不会有两个唱歌进程同时在跑。
let lifecycle = Promise.resolve()

function retire(manager) {
  if (!manager || typeof manager.stop !== 'function') return lifecycle
  lifecycle = lifecycle
    .catch(() => {})
    .then(() => Promise.resolve().then(() => manager.stop()).catch(() => {}))
  return lifecycle
}

/**
 * 测试注入假唱歌进程；生产用真实 M1 进程管理器。
 *
 * 每次调用都会被当作一次隔离边界：上一个工厂留下的进程（哪怕是同一个
 * 工厂函数）先关闭，下一次渲染重新创建，测试之间不会串用状态。
 */
export function setScoreProcessFactory(factory) {
  processFactory = factory ?? defaultProcessFactory
  const previous = sharedProcess
  sharedProcess = null
  return retire(previous)
}

/**
 * 显式关闭共享进程（插件卸载或测试收尾）。空闲回收是常规路径；这个出口
 * 给需要立刻释放模型的场合。下一次渲染会重新冷启动。
 */
export async function stopScoreProcess() {
  const current = sharedProcess
  sharedProcess = null
  if (!current) {
    await lifecycle.catch(() => {})
    return false
  }
  retire(current)
  await lifecycle.catch(() => {})
  return true
}

async function managerFor(options) {
  // A retiring process must be gone before a replacement can start.
  await lifecycle.catch(() => {})
  if (!sharedProcess) sharedProcess = processFactory(options)
  return sharedProcess
}

function token() {
  return `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`
}

function mixToMono(channels) {
  if (channels.length === 1) return channels[0]
  const frames = channels[0].length
  const mono = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    let sum = 0
    for (const channel of channels) sum += channel[i]
    mono[i] = sum / channels.length
  }
  return mono
}

export async function readMaterialAudio(path) {
  const wav = parseWav(await readFile(path))
  return { channels: conformChannels(wav.channels, 2), sampleRate: wav.sampleRate }
}

/**
 * 渲染给定的分句区域。返回与输入同序的 `{ index, channels, sampleRate }`，
 * 没有音符的区域返回 null（拼接阶段只负责清零）。
 */
export async function renderRegions({
  workspaceRoot,
  projectId,
  regions,
  voicebank = null,
  device = 'auto',
  maxSeconds = 300,
  method = 'direct',
} = {}) {
  if (!Array.isArray(regions)) throw new ScoreError('渲染需要区域数组')
  const todo = regions.filter((region) => Array.isArray(region.notes) && region.notes.length > 0)
  if (todo.length === 0) return regions.map(() => null)

  const dir = projectDir(workspaceRoot, projectId)
  const scratch = join(dir, '.resing', token())
  await mkdir(scratch, { recursive: true })
  const rendered = new Map()
  try {
    const manager = await managerFor({ device, voicebank })
    for (let index = 0; index < todo.length; index++) {
      const region = todo[index]
      const notes = region.notes
        .map((note) => [Math.max(0, Number((note.start - region.scoreStart).toFixed(6))), note.dur, note.midi, note.lyric])
      const out = join(scratch, `region-${index + 1}.wav`)
      let result
      try {
        result = await manager.sing(
          {
            notes, out, maxSeconds,
            ...(method === 'ears' ? { method: 'ears' } : {}),
          },
          // Per-call overrides: the shared process recycles itself when the
          // person changes device or voicebank, never GPU then CPU in one worker.
          { device, voicebank },
        )
      } catch (error) {
        throw new ScoreError(`第 ${region.index + 1} 个改动片段重唱失败：${error.message}`)
      }
      const wav = parseWav(await readFile(out))
      const mono = mixToMono(wav.channels)
      rendered.set(region.index, {
        index: region.index,
        channels: [mono],
        sampleRate: wav.sampleRate,
        seconds: result?.seconds ?? mono.length / wav.sampleRate,
        device: result?.device ?? device,
      })
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
  return regions.map((region) => rendered.get(region.index) ?? null)
}

/**
 * 把渲染结果拼回原素材。
 *
 * `regions[i]` 对应 `rendered[i]`：前者给出旧音频要被替换的素材区间，后者是
 * 新唱好的单声道片段。返回值是新的双声道样本与时长，并且不顺带改写输入。
 */
export function composeMaterial({ channels, sampleRate, regions, rendered, nextNotes, baseScore }) {
  if (!Array.isArray(channels) || channels.length !== 2) throw new ScoreError('原素材必须是双声道')
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new ScoreError('原素材采样率无效')
  if (!Array.isArray(regions) || regions.length !== rendered?.length) throw new ScoreError('区域与渲染结果数量不一致')

  let frames = channels[0].length
  const placed = []
  const ends = []
  for (let index = 0; index < regions.length; index++) {
    const region = regions[index]
    const audio = rendered[index]
    if (!audio) {
      placed.push({ region, endFrame: Math.round(region.materialEnd * sampleRate) })
      ends.push(region.materialEnd)
      continue
    }
    const mono = audio.sampleRate === sampleRate
      ? audio.channels[0]
      : resample(audio.channels, audio.sampleRate, sampleRate)[0]
    const startFrame = Math.max(0, Math.round(region.materialStart * sampleRate))
    // A split long phrase ends exactly where the next phrase's real onset was
    // measured. Clamp the new take to that boundary so a release can never
    // overwrite the neighbour; ordinary phrase regions keep their old behaviour.
    const limitFrames = (Array.isArray(region.phrasePlan) || region.clampToPhrase === true)
      ? Math.max(0, Math.round(region.materialEnd * sampleRate) - startFrame)
      : Infinity
    const written = Math.min(mono.length, limitFrames)
    const endFrame = startFrame + written
    frames = Math.max(frames, Math.round(region.materialEnd * sampleRate), endFrame)
    placed.push({ region, mono, startFrame, endFrame, written })
    ends.push(endFrame / sampleRate)
  }

  const left = new Float32Array(frames)
  const right = new Float32Array(frames)
  left.set(channels[0])
  right.set(channels[1])

  for (const item of placed) {
    const clearFrom = Math.max(0, Math.round(item.region.materialStart * sampleRate))
    const clearTo = Math.min(frames, Math.max(clearFrom, Math.round(item.region.materialEnd * sampleRate)))
    left.fill(0, clearFrom, clearTo)
    right.fill(0, clearFrom, clearTo)
    if (!item.mono) continue
    for (let i = 0; i < item.written && item.startFrame + i < frames; i++) {
      const value = item.mono[i]
      left[item.startFrame + i] = value
      right[item.startFrame + i] = value
    }
  }

  const durationSec = Number((frames / sampleRate).toFixed(6))
  const phrases = updatedPhrases({ baseScore, nextNotes, regions, ends })
  return { channels: [left, right], sampleRate, durationSec, phrases }
}

/**
 * 新谱的分句：被重唱过的句保留原起点、更新素材终点；新增在停顿里的音
 * 补一条新分句。分句顺序与素材时间一致，供下一次改谱继续使用。
 */
export function updatedPhrases({ baseScore, nextNotes, regions, ends }) {
  const plan = regions.find((region) => Array.isArray(region.phrasePlan))?.phrasePlan
  const phrases = plan
    ? plan.map((phrase) => ({ ...phrase }))
    : (baseScore?.phrases ?? derivePhrases(baseScore?.notes ?? [])).map((phrase) => ({ ...phrase }))
  for (let index = 0; index < regions.length; index++) {
    const region = regions[index]
    const endSec = Number.isFinite(ends?.[index]) ? ends[index] : region.materialEnd
    const notesHere = nextNotes.filter((note) =>
      note.start < Math.max(region.scoreEnd, region.materialEnd) + 1e-3 &&
      note.start + note.dur > Math.min(region.scoreStart, region.materialStart) - 1e-3)
    const scoreEnd = notesHere.reduce((end, note) => Math.max(end, note.start + note.dur), region.scoreStart + MIN_NOTE_SEC)
    const existing = phrases.find((phrase) => (plan
      ? Math.abs(phrase.scoreStart - region.scoreStart) <= 1e-3
      : Math.abs(phrase.materialStart - region.materialStart) <= 1e-3))
    if (existing) {
      existing.materialEnd = Math.max(existing.materialEnd, endSec)
      existing.scoreEnd = Math.max(existing.scoreEnd, scoreEnd)
      continue
    }
    phrases.push({
      scoreStart: region.scoreStart,
      scoreEnd,
      materialStart: region.materialStart,
      materialEnd: endSec,
    })
  }
  return phrases
    .sort((a, b) => a.materialStart - b.materialStart)
    .map((phrase, index) => ({
      index,
      scoreStart: Number(phrase.scoreStart.toFixed(6)),
      scoreEnd: Number(Math.max(phrase.scoreEnd, phrase.scoreStart + MIN_NOTE_SEC).toFixed(6)),
      materialStart: Number(phrase.materialStart.toFixed(6)),
      materialEnd: Number(Math.max(phrase.materialEnd, phrase.materialStart + MIN_NOTE_SEC).toFixed(6)),
    }))
}

/** 把拼接后的样本写成素材格式的 WAV。 */
export function encodeMaterial({ channels, sampleRate }) {
  return encodeWav({ sampleRate, channels, bitDepth: 16 })
}

/** 预览文件落在工程的 .resing/ 下，由路由按令牌提供，不登记成素材。 */
export async function writePreviewWav(workspaceRoot, projectId, previewId, buffer) {
  const dir = join(projectDir(workspaceRoot, projectId), '.resing')
  await mkdir(dir, { recursive: true })
  const path = join(dir, `${previewId}.wav`)
  await writeFile(path, buffer)
  return path
}

export async function removePreviewWav(workspaceRoot, projectId, previewId) {
  await rm(join(projectDir(workspaceRoot, projectId), '.resing', `${previewId}.wav`), { force: true })
}
