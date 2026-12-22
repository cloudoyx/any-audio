// The playback text summary only: a multi-track score points to the separate
// score-to-score check without changing single-track reports or structured data.
import assert from 'node:assert/strict'
import { performLines, performSummary } from '../src/audio/ears-perform.js'

const TIP = '提示：若本版多轨谱尚未核对，单独调用 score_coord 复用工程或谱面；已检查则不重复。'
const SIX = ['合成主奏', '合成铜管', '鼓组', '贝斯', '铺底', '钟琴']
let passed = 0
let failed = 0

async function step(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    failed += 1
    console.log(`FAIL ${name}\n     ${String(error?.stack ?? error)}`)
  }
}

function detailFor(names) {
  const heard = names.length * 4
  return {
    schema: 'anyaudio-perform-v1',
    score: { title: '六轨演奏摘要夹具', tracks: names.map((name) => ({ name })) },
    audio: { durationSec: 12 },
    summary: { attacks: heard, heard, late: 0, early: 0, missing: 0, extraOnsets: 0, pitchIssues: 0, drumIssues: 0, unknown: 0, reliability: 'ok' },
    alignment: { offsetSec: 0.012, confidence: 'high', windows: [{}, {}], driftSecPerMinute: 0, note: '整体略晚但稳定。' },
    issues: [],
    tracks: names.map((name) => ({ name, kind: name === '鼓组' ? 'drums' : 'melodic', raw: 4, covered: 4, notes: 4, verdicts: { heard: 4, late: 0, early: 0, missing: 0, unknown: 0 } })),
    limits: ['只报告这次演奏检查看到的事实。'],
  }
}

await step('six-track perform text ends with one conditional score_coord hint', async () => {
  const detail = detailFor(SIX)
  const lines = performLines(detail)
  assert.equal(lines.filter((line) => line === TIP).length, 1)
  assert.equal(lines.at(-1), TIP)
  assert.match(lines.join('\n'), /谱面《六轨演奏摘要夹具》/)
  assert.match(TIP, /本版多轨谱尚未核对/)
  assert.match(TIP, /单独调用 score_coord/)
  assert.match(TIP, /复用工程或谱面/)
  assert.match(TIP, /已检查则不重复/)
})

await step('the hint appears for any multi-track selection, but not for one track or an empty track list', async () => {
  for (const [names, expected] of [[SIX, 1], [['主唱', '伴奏'], 1], [['主唱'], 0], [[], 0]]) {
    const lines = performLines(detailFor(names))
    assert.equal(lines.filter((line) => line === TIP).length, expected, `${names.length} tracks`)
    assert.equal(lines.includes(TIP), expected === 1)
    assert.equal(lines.join('\n').includes('score_coord'), expected === 1)
  }
})

await step('the reminder stays in the readable multi-track text, not in structured perform results or single-track text', async () => {
  const multi = detailFor(SIX)
  const summary = performSummary(multi)
  assert.equal('checkScoreTip' in summary, false)
  assert.equal(JSON.stringify(summary).includes('score_coord'), false)
  assert.equal(performLines(summary).at(-1), TIP)
  const single = performSummary(detailFor(['主唱']))
  assert.equal(JSON.stringify(single).includes('score_coord'), false)
  assert.equal(performLines(single).join('\n').includes('score_coord'), false)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
