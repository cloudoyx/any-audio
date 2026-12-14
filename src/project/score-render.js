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
 */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { conformChannels, encodeWav, parseWav, resample } from '../audio/wav.js'
import { createSingingProcess } from '../audio/singing-process.js'
import { projectDir } from './paths.js'
import { derivePhrases, MIN_NOTE_SEC, ScoreError } from './score.js'

let processFactory = (options) => createSingingProcess(options)

/** 测试注入假唱歌进程；生产用真实 M1 进程管理器。 */
export function setScoreProcessFactory(factory) {
  processFactory = factory ?? ((options) => createSingingProcess(options))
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
  const manager = processFactory({ device, voicebank })
  const rendered = new Map()
  try {
    for (let index = 0; index < todo.length; index++) {
      const region = todo[index]
      const notes = region.notes
        .map((note) => [Math.max(0, Number((note.start - region.scoreStart).toFixed(6))), note.dur, note.midi, note.lyric])
      const out = join(scratch, `region-${index + 1}.wav`)
      let result
      try {
        result = await manager.sing({
          notes, out, maxSeconds,
          ...(method === 'ears' ? { method: 'ears' } : {}),
        })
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
    await manager.stop().catch(() => {})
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
    const endFrame = startFrame + mono.length
    frames = Math.max(frames, Math.round(region.materialEnd * sampleRate), endFrame)
    placed.push({ region, mono, startFrame, endFrame })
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
    for (let i = 0; i < item.mono.length && item.startFrame + i < frames; i++) {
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
  const phrases = (baseScore?.phrases ?? derivePhrases(baseScore?.notes ?? [])).map((phrase) => ({ ...phrase }))
  for (let index = 0; index < regions.length; index++) {
    const region = regions[index]
    const endSec = Number.isFinite(ends?.[index]) ? ends[index] : region.materialEnd
    const notesHere = nextNotes.filter((note) =>
      note.start < Math.max(region.scoreEnd, region.materialEnd) + 1e-3 &&
      note.start + note.dur > Math.min(region.scoreStart, region.materialStart) - 1e-3)
    const scoreEnd = notesHere.reduce((end, note) => Math.max(end, note.start + note.dur), region.scoreStart + MIN_NOTE_SEC)
    const existing = phrases.find((phrase) =>
      Math.abs(phrase.materialStart - region.materialStart) <= 1e-3)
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
