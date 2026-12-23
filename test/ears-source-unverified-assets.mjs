// Regression test: saved separate / transcribe / score products stay explicitly
// usable (earsJob works with sing) when the original mp3 has been moved/deleted,
// while never being auto-reused as an analysis of current audio. Verification
// reports (music / perform / coord) still fail when their source is lost.
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeWav } from '../src/audio/wav.js'
import { earsToolDefinition } from '../src/tools/ears.js'
import { loadEarsScore } from '../src/audio/ears-score-ref.js'
import { findReusableByFingerprint, queryEarsHistory } from '../src/audio/ears-store.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const scratch = await mkdtemp(join(root, '.anyaudio', 'test-ears-assets-'))
let passed = 0
let failed = 0

async function step(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`) }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error?.stack ?? error}`) }
}

const exec = { agent: { workspaceRoot: scratch } }

function tone(freq = 440, seconds = 1) {
  const sr = 44100, ch = new Float32Array(Math.round(sr * seconds))
  for (let i = 0; i < ch.length; i++) ch[i] = 0.15 * Math.sin(2 * Math.PI * freq * i / sr)
  return encodeWav({ sampleRate: sr, channels: [ch], bitDepth: 16 })
}

try {
  await step('legacy flat job 青花瓷-1797321711478 with moved mp3 keeps separate/transcribe/score usable and earsJob readable, but not auto-reusable', async () => {
    const legacyDir = join(scratch, '.anyaudio', 'ears', '青花瓷-1797321711478')
    await mkdir(join(legacyDir, 'stems'), { recursive: true })
    const missingMp3 = join(scratch, 'original-moved-away.mp3')
    // Never create missingMp3: the original mp3 was moved away.
    await writeFile(join(legacyDir, 'stems', 'vocal.wav'), tone(392, 2))
    await writeFile(join(legacyDir, 'stems', 'backing.wav'), tone(261, 2))
    await writeFile(join(legacyDir, 'separation.json'), JSON.stringify({
      version: 1,
      input: { path: missingMp3, name: '青花瓷.mp3', sha256: 'deadbeef'.repeat(8), size: 12345 },
      vocal: { sha256: null },
      backing: { sha256: null },
    }))
    await writeFile(join(legacyDir, 'words.json'), JSON.stringify({ language: 'zh', engine: 'funasr', words: [{ text: '天青色等烟雨', start: 0, end: 1 }] }))
    const notes487 = Array.from({ length: 487 }, (_, i) => ({ start: i * 0.3, dur: 0.25, midi: 60 + (i % 12), lyric: '青' }))
    await writeFile(join(legacyDir, 'score.json'), JSON.stringify({ kind: 'anyaudio-roll-score', version: 1, notes: notes487, review: [], meta: { language: 'zh' } }))
    await writeFile(join(legacyDir, 'report.json'), JSON.stringify({ phrases_detail: [{ start: 0, end: 1, words: ['青'] }], language: 'zh' }))

    const h = await queryEarsHistory({ workspaceRoot: scratch, input: missingMp3 })
    const row = h.entries.find((e) => e.outDir.replace(/\\/g, '/').endsWith('青花瓷-1797321711478'))
    assert.ok(row, 'legacy job found in history')
    assert.equal(row.legacy, true)
    assert.equal(row.earsJob, '青花瓷-1797321711478')

    for (const task of ['separate', 'transcribe', 'score']) {
      const st = row.taskStatus.find((t) => t.task === task)
      assert.ok(st, `${task} present in taskStatus`)
      assert.equal(st.usable, true, `${task} must remain usable for explicit retrieval: ${st.reason}`)
      assert.equal(st.autoReusable, false, `${task} must not be auto-reusable`)
      assert.ok(st.reason.includes('原音频') || st.reason.includes('无法核实'), `${task} reason explains source unverified: ${st.reason}`)
    }
    assert.ok(row.reuseHint.includes('可显式') && row.reuseHint.includes('earsJob'), `reuseHint explains explicit retrieval and sing: ${row.reuseHint}`)

    // Singing via loadEarsScore (same validator anyaudio_sing uses) works on all 487 notes.
    const loaded = await loadEarsScore(scratch, row.earsJob)
    assert.equal(loaded.notes.length, 487)

    // Auto-reuse lookup must refuse this job for a new audio input (even a different mp3 hash).
    const { foundDirs } = await findReusableByFingerprint(scratch, {
      tasks: ['separate', 'transcribe', 'score'],
      fingerprints: { separate: 'any', transcribe: 'any', score: 'any' },
    })
    assert.equal(foundDirs.separate, undefined)
    assert.equal(foundDirs.score, undefined)

    // Tool-level history returns the same structure + text mark.
    const toolH = await earsToolDefinition.execute({ tasks: ['history'], input: missingMp3 }, exec)
    const tRow = toolH.entries.find((e) => e.legacy)
    assert.equal(tRow.taskStatus.find((t) => t.task === 'score').usable, true)
    assert.equal(tRow.taskStatus.find((t) => t.task === 'score').autoReusable, false)
  })

  await step('new-layout separate/transcribe/score also stay explicitly usable when original source changed content, while music is stale', async () => {
    const srcMp3 = join(scratch, 'song-present.mp3')
    await writeFile(srcMp3, tone(300, 2))
    const jobDir = join(scratch, '.anyaudio', 'ears', 'sources', 'song-present-12345678', 'combo', 'v2-abcdef1234')
    await mkdir(join(jobDir, 'stems'), { recursive: true })
    await writeFile(join(jobDir, 'stems', 'vocal.wav'), tone(392, 2))
    await writeFile(join(jobDir, 'stems', 'backing.wav'), tone(261, 2))
    const { fileSha256, recordIndexEntry } = await import('../src/audio/ears-store.js')
    const shaOrig = fileSha256(srcMp3)
    await writeFile(join(jobDir, 'separation.json'), JSON.stringify({
      input: { path: srcMp3, sha256: shaOrig },
      vocal: { sha256: fileSha256(join(jobDir, 'stems', 'vocal.wav')) },
      backing: { sha256: fileSha256(join(jobDir, 'stems', 'backing.wav')) },
    }))
    await writeFile(join(jobDir, 'words.json'), JSON.stringify({ words: [{ text: '测试', start: 0, end: 1 }] }))
    await writeFile(join(jobDir, 'score.json'), JSON.stringify({ notes: [{ start: 0, dur: 0.5, midi: 60, lyric: '测' }] }))
    await writeFile(join(jobDir, 'music.json'), JSON.stringify({ schema: 'anyaudio-music-v1', source: { path: srcMp3, sha256: shaOrig }, tempo: { bpm: 120 } }))

    await recordIndexEntry(scratch, {
      id: 'modern-1', status: 'ok', tasks: ['separate', 'transcribe', 'score', 'music'],
      outDir: jobDir, dir: jobDir,
      source: { path: srcMp3, name: 'song-present.mp3', sha256: shaOrig },
      fingerprints: { separate: 'fp-sep-modern', transcribe: 'fp-tr-modern', score: 'fp-sc-modern' },
    })

    // Replace song-present.mp3 with different bytes.
    await writeFile(srcMp3, tone(777, 2))
    const h = await queryEarsHistory({ workspaceRoot: scratch, input: srcMp3 })
    const row = h.entries.find((e) => e.id === 'modern-1')
    for (const task of ['separate', 'transcribe', 'score']) {
      const st = row.taskStatus.find((t) => t.task === task)
      assert.equal(st.usable, true, `${task} usable on changed original: ${st.reason}`)
      assert.equal(st.autoReusable, false)
      assert.equal(st.status, 'source-unverified')
    }
    const mSt = row.taskStatus.find((t) => t.task === 'music')
    assert.equal(mSt.usable, false, 'music analysis is NOT an independent asset — source change stales it')
    assert.equal(mSt.status, 'stale')

    const { foundDirs } = await findReusableByFingerprint(scratch, {
      tasks: ['separate', 'score'],
      fingerprints: { separate: 'fp-sep-modern', score: 'fp-sc-modern' },
      expectedSourceSha: fileSha256(srcMp3), // current content of srcMp3 differs from entry.source.sha256
    })
    assert.equal(foundDirs.separate, undefined, 'source change on disk blocks separate auto-reuse')
    assert.equal(foundDirs.score, undefined)
  })
} finally {
  await rm(scratch, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
