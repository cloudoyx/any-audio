#!/usr/bin/env node
/**
 * 局部重唱的共享唱歌进程（连续试听不重开）。
 *
 * 用真实 SingingProcess + 慢速假 worker 验证 score-render 的复用规则：
 *  - 连续两次重唱只创建一个进程，第二次不再冷启动；
 *  - 两个重唱同时来也只有一个进程，第二个在队列里等第一个结束；
 *  - 空闲到点后进程退出，下一次重唱重新冷启动；
 *  - device/voicebank 变了由进程管理器回收，不会 GPU 与 CPU 共用一个进程；
 *  - 换测试工厂就是隔离边界，旧进程先关，新工厂不会复用它；
 *  - 显式关闭后可再冷启动。
 *
 * 假 worker 会写合法 WAV，所以走的是真实拼接路径，不是模拟对象。
 * Run: node test/score-render-reuse.mjs
 */
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSingingProcess } from '../src/audio/singing-process.js'
import { createProject } from '../src/project/store.js'
import { renderRegions, setScoreProcessFactory, stopScoreProcess } from '../src/project/score-render.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const scratch = join(root, '.anyaudio', 'test-tmp-score-render-reuse')
const workspace = join(scratch, 'workspace')
const logPath = join(scratch, 'worker.log')
const worker = join(root, 'test', 'fixtures', 'score-render-worker.mjs')
const DELAY_MS = 200

await rm(scratch, { recursive: true, force: true })
await mkdir(workspace, { recursive: true })
await writeFile(logPath, '', 'utf8')

let passed = 0
let failed = 0
async function test(name, run) {
  try {
    await run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.stack || error}`)
  }
}

const project = await createProject(workspace, { name: 'reuse' })
const notes = [
  { start: 0, dur: 0.5, midi: 60, lyric: '一' },
  { start: 0.5, dur: 0.5, midi: 62, lyric: '二' },
]
const region = (overrides = {}) => ({
  index: 0,
  scoreStart: 0,
  scoreEnd: 1,
  materialStart: 0,
  materialEnd: 1.2,
  notes: notes.map((note) => ({ ...note })),
  ...overrides,
})
const render = (extra = {}) => renderRegions({
  workspaceRoot: workspace,
  projectId: project.id,
  regions: [region()],
  voicebank: 'fake-bank',
  device: 'cpu',
  ...extra,
})

const managers = []
function factory(idleMs) {
  return (options) => {
    const manager = createSingingProcess({
      command: process.execPath,
      args: [worker, 'fake-bank', 'cpu', logPath, String(DELAY_MS)],
      voicebank: options?.voicebank || 'fake-bank',
      device: options?.device || 'cpu',
      idleMs,
      readyTimeoutMs: 5000,
      singTimeoutMs: 15000,
    })
    managers.push(manager)
    return manager
  }
}

try {
  await test('连续重唱只创建一个进程，第二次不再冷启动', async () => {
    await setScoreProcessFactory(factory(600))
    const first = await render()
    const second = await render({ regions: [region({ scoreStart: 0.5, scoreEnd: 1.5, notes: [{ start: 0.5, dur: 0.5, midi: 64, lyric: '三' }] })] })
    assert.ok(first[0].channels[0].length > 0)
    assert.ok(second[0].channels[0].length > 0)
    assert.equal(managers.length, 1, 'one manager for both renders')
    const state = managers[0].getState()
    assert.equal(state.starts, 1, 'the second render reused the running worker')
    assert.equal(state.running, true)
  })

  await test('两个重唱同时来也只有一个进程，第二个排队等第一个结束', async () => {
    await writeFile(logPath, '', 'utf8')
    const started = Date.now()
    const both = await Promise.all([
      render({ regions: [region({ notes: [{ start: 0, dur: 0.4, midi: 60, lyric: '甲' }] })] }),
      render({ regions: [region({ notes: [{ start: 0, dur: 0.4, midi: 62, lyric: '乙' }] })] }),
    ])
    const elapsed = Date.now() - started
    assert.ok(both.every((rendered) => rendered[0].channels[0].length > 0))
    assert.equal(managers[0].getState().starts, 1, 'still one worker process')
    assert.ok(elapsed >= DELAY_MS * 2 - 60, `the two jobs were serialised (${elapsed}ms)`)
    const rows = (await readFile(logPath, 'utf8')).trim().split('\n').filter(Boolean).map((line) => {
      const [phase, at, id] = line.split('\t')
      return { phase, at: Number(at), id }
    })
    const starts = rows.filter((row) => row.phase === 'start')
    const ends = rows.filter((row) => row.phase === 'end')
    assert.equal(starts.length, 2)
    assert.equal(ends.length, 2)
    assert.ok(ends[0].at <= starts[1].at, 'the second sing must not overlap the first')
  })

  await test('空闲到点后进程关闭，下一次重唱重新冷启动', async () => {
    await new Promise((done) => setTimeout(done, 1000))
    assert.equal(managers[0].getState().running, false, 'idle reclaim stopped the worker')
    assert.equal(managers[0].getState().idleArmed, false)
    const before = managers[0].getState().starts
    await render()
    assert.equal(managers[0].getState().starts, before + 1, 'the next render starts a fresh worker')
    assert.equal(managers[0].getState().running, true)
  })

  await test('device 变化由进程管理器回收，不会两个设备共用一个进程', async () => {
    const before = managers[0].getState()
    await render({ device: 'cuda' })
    const afterCuda = managers[0].getState()
    assert.equal(afterCuda.recycles, before.recycles + 1)
    assert.equal(afterCuda.starts, before.starts + 1)
    await render({ device: 'cpu' })
    assert.equal(managers[0].getState().recycles, afterCuda.recycles + 1)
    assert.equal(managers[0].getState().running, true)
  })

  await test('voicebank 变化也回收；下一次仍是同一个进度管理器', async () => {
    const before = managers[0].getState()
    await render({ voicebank: 'fake-bank-2' })
    const after = managers[0].getState()
    assert.equal(after.recycles, before.recycles + 1)
    assert.equal(after.starts, before.starts + 1)
  })

  await test('换测试工厂是隔离边界：旧进程先关，新工厂不会复用旧进程', async () => {
    const old = managers[0]
    await setScoreProcessFactory(factory(600))
    assert.equal(old.getState().running, false, 'the previous factory’s worker is stopped')
    await render()
    assert.equal(managers.length, 2, 'the new factory is only asked for a process by the next render')
    assert.equal(managers[1].getState().starts, 1)
    assert.equal(managers[1].getState().running, true)
  })

  await test('显式关闭后进程退出，下一次渲染可以再冷启动', async () => {
    const current = managers[1]
    const before = managers.length
    assert.equal(await stopScoreProcess(), true)
    assert.equal(current.getState().running, false)
    await render()
    assert.equal(managers.length, before + 1, 'a fresh manager is created after an explicit stop')
    assert.equal(managers.at(-1).getState().starts, 1, 'the fresh manager cold-starts its worker')
    assert.equal(current.getState().running, false, 'the stopped manager never comes back')
    assert.equal(await stopScoreProcess(), true)
  })
} finally {
  await stopScoreProcess().catch(() => {})
  await rm(scratch, { recursive: true, force: true })
}

console.log(`\n${passed}/${passed + failed} passed`)
if (failed) process.exitCode = 1
