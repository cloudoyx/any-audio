#!/usr/bin/env node
// Slow fake singing worker for test/score-render-reuse.mjs.
//
// Speaks the same line protocol as engine/worker.py, waits a little on every
// sing (so overlap between two queued renders is visible in the log), and writes
// a valid WAV so the real score-render splice path can parse it.
// Args after the script: <bank> <device> <log path> <delay ms>
import { appendFileSync, writeFileSync } from 'node:fs'
import { encodeWav } from '../../src/audio/wav.js'

const args = process.argv.slice(2)
const device = args[1] || 'cpu'
const logPath = args[2]
const delayMs = Number(args[3]) || 200
const write = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`)
const note = (phase, msg) => {
  if (!logPath) return
  appendFileSync(logPath, `${phase}\t${Date.now()}\t${msg.id}\n`, 'utf8')
}

process.stderr.write('fake-score-worker: noisy stderr is fine\n')
write({ type: 'ready', voicebank: 'fake', sampleRate: 44100, device })

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let idx
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx)
    buffer = buffer.slice(idx + 1)
    if (!line.trim()) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    if (msg.op === 'shutdown') process.exit(0)
    if (msg.op !== 'sing') continue
    note('start', msg)
    setTimeout(() => {
      if (msg.fail) {
        note('end', msg)
        write({ type: 'result', id: msg.id, ok: false, kind: msg.failKind || 'infer', error: msg.fail })
        return
      }
      const seconds = 0.25
      const frames = Math.round(seconds * 44100)
      const channel = new Float32Array(frames)
      for (let i = 0; i < frames; i++) channel[i] = 0.2 * Math.sin((2 * Math.PI * 330 * i) / 44100)
      writeFileSync(msg.out, encodeWav({ sampleRate: 44100, channels: [channel], bitDepth: 16 }))
      note('end', msg)
      write({
        type: 'result', id: msg.id, ok: true,
        seconds, notes: (msg.notes || []).length,
        lyric: (msg.notes || []).map((entry) => entry[3]).join('|'),
        device,
      })
    }, delayMs)
  }
})
