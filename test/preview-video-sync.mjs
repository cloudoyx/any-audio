/**
 * Regression tests for 0.7.4 stage 1: starting from a non-zero position and
 * seeking during playback (preview.js).
 *
 * The first half drives the real Preview component against a fake React hook
 * runtime and a fake <video> element — no browser or dependencies needed. The
 * second half decodes real video in Chromium when ffmpeg and playwright-core
 * are available, and skips cleanly when they are not.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

// --- fake hook runtime ----------------------------------------------------

function createHarness() {
  const slots = []
  let cursor = 0
  let pending = []
  const cleanups = []
  const react = {
    useRef(initial) {
      const i = cursor++
      if (!(i in slots)) slots[i] = { current: initial }
      return slots[i]
    },
    useState(initial) {
      const i = cursor++
      if (!(i in slots)) slots[i] = { value: initial }
      const set = (next) => {
        slots[i].value = typeof next === 'function' ? next(slots[i].value) : next
      }
      return [slots[i].value, set]
    },
    useCallback(fn) {
      cursor++
      return fn
    },
    useEffect(fn, deps) {
      const i = cursor++
      const prev = slots[i]
      if (!prev || !deps || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        pending.push(() => {
          if (prev?.cleanup) prev.cleanup()
          const cleanup = fn()
          slots[i] = { deps, cleanup }
          cleanups.push(() => slots[i]?.cleanup?.())
        })
      }
    },
  }
  const previewSource = readFileSync(join(root, 'src', 'client', 'clipbay', 'preview.js'), 'utf8')
    .replace(/^import .*$/gm, '')
    .replace('export function previewUrl', 'function previewUrl')
    .replace('export function Preview', 'function Preview')
  const factory = new Function('useCallback', 'useEffect', 'useRef', 'useState', 'h', 'S', 'C', 't', 'API',
    `${previewSource}\nreturn { Preview, previewUrl }`)
  const h = (type, props, ...children) => ({ type, props: { ...props, children: children.flat() } })
  const { Preview } = factory(react.useCallback, react.useEffect, react.useRef, react.useState, h,
    { notice: () => ({}) }, { border: '#333', muted: '#888' }, (s) => s, '/api/dsh-any-audio')

  let node = null
  let lastTree = null
  return {
    get node() { return node },
    get tree() { return lastTree },
    mount({ positionSec = 0, playing = false, projectId = 'p1', hasVideo = true } = {}) {
      const current = { positionSec, playing, projectId, hasVideo }
      const render = () => {
        cursor = 0
        pending = []
        lastTree = Preview({
          root: 'ws', projectId: current.projectId,
          project: current.hasVideo ? { video: { path: 'v.mp4' } } : null,
          transport: { positionSec: current.positionSec, playing: current.playing },
        })
        const nextVideo = (lastTree.props.children || []).find((c) => c && c.type === 'video')
        if (nextVideo) {
          // `src` is keyed per project: a different project means a new element.
          if (!node || node.props.src !== nextVideo.props.src) node = createFakeVideo()
          for (const [k, val] of Object.entries(nextVideo.props)) {
            if (k !== 'children' && k !== 'ref') node.props[k] = val
          }
          nextVideo.props.ref.current = node
        } else {
          node = null
        }
        for (const run of pending) run()
        return lastTree
      }
      render()
      return {
        update(next) { Object.assign(current, next); return render() },
      }
    },
  }
}

function createFakeVideo({ readyState = 0, duration = 60, throwBelowRs1 = true } = {}) {
  let ct = 0
  const listeners = {}
  const writes = []
  const calls = { play: 0, pause: 0 }
  const node = {
    readyState,
    duration,
    seeking: false,
    paused: true,
    ended: false,
    props: {},
    writes,
    calls,
    listeners,
    emit(name) { for (const fn of listeners[name] || []) fn() },
    on(name, fn) { (listeners[name] ||= []).push(fn) },
    play() { calls.play++; node.paused = false; return Promise.resolve() },
    pause() { calls.pause++; node.paused = true },
  }
  Object.defineProperty(node, 'currentTime', {
    configurable: true,
    get() { return ct },
    set(v) {
      if (throwBelowRs1 && node.readyState < 1) throw new DOMException('HAVE_NOTHING', 'InvalidStateError')
      ct = v
      writes.push(v)
      node.seeking = true
    },
  })
  return node
}

const results = []
async function test(name, run) {
  try {
    await run()
    results.push(true)
    console.log(`ok   ${name}`)
  } catch (error) {
    results.push(false)
    console.log(`FAIL ${name}\n     ${error.message}`)
  }
}

await test('non-zero paused start before metadata waits and lands on the target frame', async () => {
  const h = createHarness()
  const { update } = h.mount({ positionSec: 17.4, playing: false })
  const v = h.node
  assert.equal(v.writes.length, 0, 'must not write currentTime while readyState is 0')
  v.readyState = 4
  v.props.onLoadedMetadata()
  assert.equal(v.currentTime, 17.4, 'lands on the non-zero position once metadata arrives')
  update({ positionSec: 17.4, playing: true })
  assert.equal(v.calls.play, 1, 'resuming plays from that position')
  assert.ok(Math.abs(v.currentTime - 17.4) < 0.05, 'play starts near the non-zero position')
})

await test('normal playback ignores small drift and re-seeks only large drift', async () => {
  const h = createHarness()
  const { update } = h.mount({ positionSec: 5, playing: true })
  const v = h.node
  v.readyState = 4
  v.props.onLoadedMetadata()
  v.seeking = false
  const before = v.writes.length
  update({ positionSec: 5.1 })
  assert.equal(v.writes.length, before, '0.1s drift is left alone')
  update({ positionSec: 6.2 })
  assert.equal(v.writes.at(-1), 6.2, '1.2s drift re-seeks to the clock')
  v.seeking = false
  assert.equal(v.calls.play, 1, 'play is still started once per transport play')
})

await test('slow seek gets time to present frames without swallowing later jumps', async () => {
  const h = createHarness()
  const { update } = h.mount({ positionSec: 9, playing: true })
  const v = h.node
  v.readyState = 4
  v.props.onLoadedMetadata()
  await new Promise(resolve => setTimeout(resolve, 250))
  v.seeking = false
  v.props.onSeeked()
  update({ positionSec: 9.26 })
  assert.equal(v.writes.at(-1), 9, 'do not restart the same slow decode')
  update({ positionSec: 40 })
  assert.equal(v.writes.at(-1), 40)
})

await test('rapid seeks during playback interrupt only when the target really moves', async () => {
  const h = createHarness()
  const { update } = h.mount({ positionSec: 10, playing: true })
  const v = h.node
  v.readyState = 4
  v.props.onLoadedMetadata()
  v.seeking = false
  update({ positionSec: 20 })
  assert.equal(v.writes.at(-1), 20)
  // Clock ticks a little while the seek is still decoding: must not re-write.
  v.seeking = true
  update({ positionSec: 20.05 })
  update({ positionSec: 20.12 })
  assert.equal(v.writes.at(-1), 20, 'ticks inside the in-flight seek target do not re-seek')
  update({ positionSec: 40 })
  assert.equal(v.writes.at(-1), 40, 'a new jump target does seek')
  update({ positionSec: 8 })
  assert.equal(v.writes.at(-1), 8, 'jumping backwards seeks too')
  v.seeking = false
})

await test('pause, scrub repeatedly, and resume converges on the final target and plays once', async () => {
  const h = createHarness()
  const { update } = h.mount({ positionSec: 3, playing: true })
  const v = h.node
  v.readyState = 4
  v.props.onLoadedMetadata()
  v.seeking = false
  update({ playing: false })
  assert.equal(v.paused, true, 'pause pauses the picture')
  for (const s of [12, 25, 9, 30]) update({ positionSec: s })
  assert.ok(Math.abs(v.currentTime - 30) < 0.001, `after scrub lands at 30, got ${v.currentTime}`)
  const writesAfterScrub = v.writes.length
  v.seeking = false
  update({ playing: true })
  assert.equal(v.calls.play, 2, 'resume calls play once')
  assert.equal(v.writes.length, writesAfterScrub, 'resume does not jump away when already aligned')
  v.seeking = false
  update({ positionSec: 30.5 })
  assert.ok(v.currentTime >= 30.4, 'picture keeps following the clock after resume')
})

await test('seeks near or past the end stay inside the video instead of ending on a black frame', async () => {
  const h = createHarness()
  const { update } = h.mount({ positionSec: 75, playing: false })
  const v = h.node
  v.readyState = 4
  v.props.onLoadedMetadata()
  assert.equal(v.currentTime, 59.95)
  update({ positionSec: 120, playing: true })
  assert.equal(v.currentTime, 59.95)
})

await test('switching projects creates a fresh video source and re-applies the current position', async () => {
  const h = createHarness()
  const { update } = h.mount({ positionSec: 4, playing: false, projectId: 'p1' })
  const first = h.node
  first.readyState = 4
  first.props.onLoadedMetadata()
  assert.equal(first.currentTime, 4)
  const keyOne = first.props.key
  update({ positionSec: 11, projectId: 'p2' })
  const second = h.node
  assert.notEqual(second.props.src, first.props.src, 'src changes with projectId')
  assert.notEqual(second.props.key, keyOne, 'key changes with projectId so React remounts')
  assert.notEqual(second, first, 'harness gives a new element like React')
  second.readyState = 4
  second.props.onLoadedMetadata()
  assert.equal(second.currentTime, 11, 'new project seeks to current position after metadata')
})

await test('unseekable seeks warn only after 3 real failures, not during metadata load', async () => {
  const h = createHarness()
  const { update } = h.mount({ positionSec: 1, playing: true })
  const v = h.node
  v.readyState = 0
  for (const p of [20, 40, 60, 70, 80]) update({ positionSec: p })
  const textsOf = (node) => !node || typeof node !== 'object' ? [] : [
    ...(typeof node.type === 'string' && Array.isArray(node.props?.children) ? node.props.children.filter((c) => typeof c === 'string') : []),
    ...(node.props?.children || []).flatMap(textsOf),
  ]
  assert.ok(!textsOf(h.tree).some((s) => s.includes('画面读得比声音慢')), 'slow metadata load does not trigger the failure notice')
  v.readyState = 4
  const desc = Object.getOwnPropertyDescriptor(v, 'currentTime')
  Object.defineProperty(v, 'currentTime', {
    configurable: true,
    get: desc.get,
    set() { throw new Error('unseekable') },
  })
  update({ positionSec: 20 })
  update({ positionSec: 40 })
  assert.ok(!textsOf(h.tree).some((s) => s.includes('画面读得比声音慢')), 'two real failures still silent')
  update({ positionSec: 60 })
  update({ positionSec: 60 })
  assert.ok(textsOf(h.tree).some((s) => s.includes('画面读得比声音慢')), 'three real failures show the warning')
})

// --- real decoder regression (optional deps) -------------------------------

let chromium = null
try {
  ({ chromium } = createRequire(import.meta.url)('playwright-core'))
} catch { /* optional */ }

let chromePath = process.env.ROLL_CHROME || ''
if (!chromePath) {
  const candidates = [
    'C:/Users/Administrator/AppData/Local/ms-playwright/chromium-1217/chrome-win64/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ]
  for (const candidate of candidates) {
    try { readFileSync(candidate); chromePath = candidate; break } catch { /* next */ }
  }
}

let ffmpegOk = false
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); ffmpegOk = true } catch { /* skip */ }

if (!chromium || !chromePath || !ffmpegOk) {
  console.log('skip real-decoder preview tests (needs ffmpeg, playwright-core and Chromium/Edge)')
} else {
  const { build } = createRequire(import.meta.url)('esbuild')
  // Red 0-4s, lime 4-8s, blue 8-12s; long GOPs make seeking genuinely decode.
  const mp4File = join(tmpdir(), `anyaudio-preview-${process.pid}.mp4`)
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=red:size=320x180:rate=24:duration=4',
    '-f', 'lavfi', '-i', 'color=lime:size=320x180:rate=24:duration=4',
    '-f', 'lavfi', '-i', 'color=blue:size=320x180:rate=24:duration=4',
    '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-g', '96', '-keyint_min', '96',
    '-movflags', '+faststart', mp4File])
  const mp4 = readFileSync(mp4File)

  const bundle = await build({
    stdin: {
      contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import { Preview } from './src/client/clipbay/preview.js'
        const view = createRoot(document.getElementById('app'))
        let timer = null
        window.__drive = (offset, playing) => {
          clearInterval(timer)
          const start = performance.now()
          const render = () => view.render(React.createElement(Preview, {
            root: 'ws', projectId: 'a', project: { video: { path: 'v.mp4' } },
            transport: { playing, positionSec: offset + (playing ? (performance.now() - start) / 1000 : 0) },
          }))
          render()
          if (playing) timer = setInterval(render, 30)
        }
      `,
      resolveDir: root, loader: 'js',
    },
    bundle: true, write: false, format: 'iife', platform: 'browser',
  })

  // Serve with 120 ms latency per request so slow Range responses are covered.
  const server = createServer(async (req, res) => {
    await new Promise((r) => setTimeout(r, 120))
    if (!req.url.includes('/clipbay/video')) {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<div id="app"></div>')
      return
    }
    const match = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '')
    const lo = Number(match?.[1] || 0)
    const hi = match?.[2] ? Math.min(Number(match[2]), mp4.length - 1) : mp4.length - 1
    const headers = {
      'content-type': 'video/mp4', 'accept-ranges': 'bytes',
      'content-length': String(hi - lo + 1),
    }
    if (match) headers['content-range'] = `bytes ${lo}-${hi}/${mp4.length}`
    res.writeHead(match ? 206 : 200, headers)
    res.end(mp4.subarray(lo, hi + 1))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const browser = await chromium.launch({ executablePath: chromePath, headless: true })
  try {
    const page = await browser.newPage()
    await page.goto(`http://127.0.0.1:${server.address().port}`)
    await page.addScriptTag({ content: bundle.outputFiles[0].text })
    const move = (sec, playing = true) => page.evaluate(([s, p]) => window.__drive(s, p), [sec, playing])
    const sample = () => page.evaluate(() => {
      const v = document.querySelector('video')
      const c = document.createElement('canvas')
      c.width = 32; c.height = 32
      const ctx = c.getContext('2d')
      ctx.drawImage(v, 0, 0, 32, 32)
      const d = ctx.getImageData(16, 16, 1, 1).data
      return { t: v.currentTime, r: d[0], g: d[1], b: d[2], rs: v.readyState, seeking: v.seeking }
    })
    const check = async (sec, playing = true) => {
      await page.waitForFunction((s) => {
        const v = document.querySelector('video')
        return v && !v.seeking && v.readyState >= 2 && v.currentTime >= s - 0.15 && v.currentTime < s + 1.5
      }, sec, { timeout: 5000 }).catch(async error => {
        throw new Error('Target ' + sec + ': ' + JSON.stringify(await sample()) + ' ' + error.message)
      })
      const first = await sample()
      await page.waitForTimeout(320)
      const last = await sample()
      const channel = sec < 4 ? 'r' : sec < 8 ? 'g' : 'b'
      assert.ok(last[channel] > 190, `expected colour band of ${sec}s, got ${JSON.stringify(last)}`)
      if (playing) assert.ok(last.t - first.t > 0.12, `picture advances while playing: ${first.t} -> ${last.t}`)
      else assert.ok(Math.abs(last.t - sec) < 0.1, `paused picture stays at ${sec}s, got ${last.t}`)
    }

    await test('real decoder: non-zero start, jumps, rapid jumps, pause scrub resume, normal play', async () => {
      await move(5, true)
      await check(5)
      for (const s of [9.5, 1.2]) { await move(s, true); await check(s) }
      await move(10.5, false)
      await check(10.5, false)
      // Continuous jumps while playing, then settle.
      for (const s of [2, 11, 3, 7, 9.2]) {
        await move(s, true)
        await page.waitForTimeout(35)
      }
      await check(9.2)
      // Paused scrub then resume.
      await move(0.5, false)
      await page.waitForTimeout(40)
      await move(6.5, false)
      await check(6.5, false)
      await move(6.5, true)
      await check(6.5)
      // Near the end.
      await move(11.4, false)
      await check(11.4, false)
    })
  } finally {
    await browser.close()
    server.closeAllConnections()
    server.close()
    const { unlinkSync } = await import('node:fs')
    try { unlinkSync(mp4File) } catch { /* already gone */ }
  }
}

const failed = results.filter((r) => !r).length
console.log(`\n${results.length - failed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
