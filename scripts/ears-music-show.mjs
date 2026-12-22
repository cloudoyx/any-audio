// Look at a music analysis without going through an agent: pick a finished job
// folder, or ask for a time range and read the answer the tool would return.
//
//   npm run music:show                          # list the finished jobs
//   npm run music:show -- --job .anyaudio/ears/<dir>
//   npm run music:show -- --job .anyaudio/ears/<dir> --from 58 --to 89
//   npm run music:show -- --input <song> --from 12.5 --to 16   # analyse once, then show
//
// The range answer comes from the same query the tool uses, so what is printed
// here is what a caller gets, including the beat-source column that shows which
// beats the model detected and which were filled in.
import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { musicLines, musicQueryLines, musicSummary, queryMusic, readMusicDetail } from '../src/audio/ears-music.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
const value = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`)
  return index !== -1 && index + 1 < args.length ? args[index + 1] : fallback
}
const flag = (name) => args.includes(`--${name}`)

const jobArg = value('job')
const inputArg = value('input')
const fromArg = value('from')
const toArg = value('to')
const limit = Number(value('limit', '0')) || 0

function table(rows, columns) {
  const widths = columns.map((column) => Math.max(column.title.length,
    ...rows.map((row) => String(column.get(row) ?? '').length)))
  const line = (cells) => cells.map((cell, index) => String(cell ?? '').padEnd(widths[index])).join('  ')
  console.log(line(columns.map((column) => column.title)))
  console.log(line(widths.map((width) => '─'.repeat(width))))
  for (const row of rows) console.log(line(columns.map((column) => column.get(row))))
}

async function listJobs() {
  const ears = join(root, '.anyaudio', 'ears')
  if (!existsSync(ears)) {
    console.log('还没有任务目录：先跑一次 anyaudio_ears（tasks:["music"]）。')
    return
  }
  const dirs = (await readdir(ears, { withFileTypes: true })).filter((entry) => entry.isDirectory())
  const rows = []
  for (const entry of dirs) {
    const detail = await readMusicDetail(join(ears, entry.name))
    if (!detail) continue
    const summary = musicSummary(detail)
    rows.push({ dir: entry.name, bpm: summary.bpm, meter: summary.meterName ?? (summary.meterIdentified ? `${summary.beatsPerBar} 拍` : '未识别'),
      bars: summary.bars, beats: summary.beats, key: summary.key })
  }
  if (!rows.length) {
    console.log('现有任务目录里没有 music.json。')
    return
  }
  table(rows, [
    { title: '任务目录', get: (row) => row.dir },
    { title: 'BPM', get: (row) => row.bpm },
    { title: '拍号', get: (row) => row.meter },
    { title: '小节', get: (row) => row.bars },
    { title: '拍', get: (row) => row.beats },
    { title: '调性', get: (row) => row.key },
  ])
  console.log('\n看某一首：npm run music:show -- --job .anyaudio/ears/<任务目录> [--from <秒> --to <秒>]')
}

function printDetail(detail) {
  const summary = musicSummary(detail)
  console.log(`来源：${detail.source?.kind === 'backing' ? '分轨伴奏' : '输入文件'} ${detail.source?.file}（${detail.source?.durationSec}s）`)
  for (const line of musicLines(summary)) console.log(line)
  const from = fromArg === null ? null : Number(fromArg)
  const to = toArg === null ? null : Number(toArg)
  if (from !== null && to !== null) {
    const query = queryMusic(detail, { startSec: from, endSec: to })
    console.log('')
    console.log(`—— ${from}–${to}s ——`)
    for (const line of musicQueryLines(query)) console.log(line)
    const rows = (detail.beats ?? []).filter((row) => row.t >= from && row.t < to)
    console.log('')
    table(rows.slice(0, limit || rows.length), [
      { title: '拍', get: (row) => row.beat },
      { title: '时间', get: (row) => row.t.toFixed(3) },
      { title: '小节', get: (row) => row.bar ?? '-' },
      { title: '拍内', get: (row) => row.beatInBar ?? '-' },
      { title: '和弦', get: (row) => row.sym },
      { title: '候选', get: (row) => (row.candidates ?? []).map((item) => item.sym).join('/') },
      { title: '低音', get: (row) => row.bass ?? '—' },
      { title: '来源', get: (row) => (row.source === 'fill-half' ? '补细分' : row.source === 'fill' ? '补' : '模型') },
    ])
    return
  }
  console.log('')
  const bars = detail.bars ?? []
  table((limit ? bars.slice(0, limit) : bars), [
    { title: '#', get: (row) => (row.pickup ? '弱起' : row.index) },
    { title: '起', get: (row) => row.startSec.toFixed(2) },
    { title: '止', get: (row) => row.endSec.toFixed(2) },
    { title: '拍数', get: (row) => row.beatCount },
    { title: '和弦', get: (row) => row.chord },
    { title: '候选', get: (row) => (row.candidates ?? []).map((item) => item.sym).join('/') },
    { title: '完整', get: (row) => (row.complete ? '是' : '否') },
  ])
  console.log('\n看某个时间段（含逐拍来源）：npm run music:show -- --job <任务目录> --from <秒> --to <秒>')
}

if (flag('list') || (!jobArg && !inputArg)) {
  await listJobs()
  process.exit(0)
}

if (jobArg) {
  const dir = resolve(root, jobArg)
  const detail = await readMusicDetail(dir)
  if (!detail) {
    console.error(`这个任务目录里没有可读的 music.json：${dir}`)
    process.exit(1)
  }
  printDetail(detail)
  process.exit(0)
}

const audio = resolve(root, inputArg)
if (!existsSync(audio)) {
  console.error(`找不到音频：${audio}`)
  process.exit(1)
}
const { earsToolDefinition } = await import('../src/tools/ears.js')
const tool = await earsToolDefinition.execute({
  input: audio,
  tasks: ['music'],
  ...(fromArg !== null && toArg !== null ? { range: { startSec: Number(fromArg), endSec: Number(toArg) } } : {}),
}, { agent: { workspaceRoot: root } })
const detail = await readMusicDetail(resolve(root, dirname(tool.products.music)))
printDetail(detail)
console.log(`\n任务目录：${tool.outDir}（追问同一段时带上 --job ${tool.outDir}，不会再跑模型）`)
