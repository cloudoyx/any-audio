// Agent-facing guidance for the ears → singing handoff: the tool descriptions,
// the two skills and the compact review evidence must keep saying the same
// things. This checks wording and the review payload, not the audio algorithms.
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEarsScore, summarizeEarsScore } from '../src/audio/ears-score-ref.js'
import { earsToolDefinition } from '../src/tools/ears.js'
import { singToolDefinition } from '../src/tools/sing.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const workspace = join(root, '.anyaudio', 'test-ears-guidance')
const earsRoot = join(workspace, '.anyaudio', 'ears')
const job = 'reviewed-job'

let passed = 0
let failed = 0
async function test(name, run) {
  try {
    await run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.stack ?? error}`)
  }
}

const textOf = (value) => JSON.stringify(value)
const earsText = [earsToolDefinition.description, ...Object.values(earsToolDefinition.parameters.properties).map((p) => p.description ?? '')].join('\n')

await rm(workspace, { recursive: true, force: true })
await mkdir(join(earsRoot, job), { recursive: true })

const score = {
  kind: 'anyaudio-roll-score',
  version: 1,
  notes: [
    { start: 0, dur: 0.5, midi: 60, lyric: '长' },
    { start: 0.5, dur: 0.5, midi: 62, lyric: '亭' },
    { start: 1, dur: 0.5, midi: 64, lyric: '' },
    { start: 3, dur: 0.5, midi: 65, lyric: '' },
    { start: 3.5, dur: 0.5, midi: 67, lyric: '外' },
    { start: 4, dur: 0.5, midi: 69, lyric: '' },
  ],
  review: [
    {
      index: 1,
      start: 0,
      end: 1.5,
      words: ['长', '亭'],
      unmatched: [],
      no_initial_lyric: false,
      repair: [{ word: '亭', how: 'borrow_note', at: 0.5 }],
    },
    {
      index: 2,
      start: 3,
      end: 4.5,
      words: ['外'],
      unmatched: ['晚'],
      no_initial_lyric: true,
      repair: [{ word: '外', how: 'onset_shift', at: 3, from: 3.5 }],
    },
  ],
  meta: { language: 'zh', song_dur: 5 },
}
const report = {
  language: 'zh',
  song_dur: 5,
  phrases: 2,
  words: 3,
  matched: 3,
  missing: [{ phrase: 2, text: '晚', start: 3.1, at: 'no room inside the phrase' }],
  flags: [{ phrase: 2, kind: 'phrase shorter than the limit', detail: 1.5 }],
  boundary_kept: [],
  phrases_detail: score.review,
}
await writeFile(join(earsRoot, job, 'score.json'), JSON.stringify(score, null, 1), 'utf8')
await writeFile(join(earsRoot, job, 'report.json'), JSON.stringify(report, null, 1), 'utf8')

await test('routine covers have a complete path without loading a skill', () => {
  const ears = earsToolDefinition.description
  const sing = singToolDefinition.description
  assert.match(ears, /separate \+ transcribe \+ score/)
  assert.match(ears, /confirm analysis used the separated vocal/i)
  assert.match(ears, /earsJob straight to anyaudio_sing.*projectId.*voicebank/i)
  assert.match(ears, /lyricEdits.*within the phrase/i)
  assert.match(ears, /backing\.wav once.*separate track/i)
  assert.match(sing, /editable score/i)
  assert.match(sing, /earsJob preserves phrase boundaries/i)
  assert.match(sing, /Settings → AnyAudio → 唱歌/)
  assert.doesNotMatch(ears + sing, /(?:load|read|consult).*?skill/i)
})

await test('ears description makes the wish enough and picks tasks by input', () => {
  assert.match(earsText, /only need to say the wish/i, 'the person only has to say the wish')
  assert.match(earsText, /mixed song[^.]*all three/i, 'a mixed song takes all three tasks')
  assert.match(earsText, /dry vocal|their own recording/i, 'a dry vocal or supplied recording skips separation')
  assert.match(earsText, /dialogue[^.]*transcribe only/i, 'dialogue is words only')
  assert.match(earsText, /language:"zh"[^.]*"en"/i, 'Chinese and English are named explicitly')
})

await test('ears description names the accepted engine per language', () => {
  assert.match(earsText, /Chinese is read by FunASR/i, 'Chinese runs on FunASR')
  assert.match(earsText, /English by Whisper Medium/i, 'English runs on Whisper Medium')
  assert.match(earsText, /leftover Whisper small[^.]*compatibility fallback/i, 'old small is only a fallback')
  assert.match(earsText, /Settings → AnyAudio → 耳朵/i, 'the settings page is named in the person\'s words')
  const language = earsToolDefinition.parameters.properties.language.description
  assert.match(language, /"zh" \(FunASR\)/i)
  assert.match(language, /"en" \(Whisper Medium\)/i)
  assert.match(language, /first half-minute/i, 'auto explains how the language is decided')
})

await test('the reply promises the engine from the run, never install state', () => {
  assert.match(earsText, /engine that actually read the words/i)
  assert.match(earsText, /only when the old small ran/i)
  const field = earsToolDefinition.output.schema.properties.transcribe
  assert(field, 'the transcribe field is described')
  assert.match(field.description, /actually produced this job's words/i)
  assert.match(field.description, /never inferred from install state/i)
  assert.equal(field.properties.legacySmall.type, 'boolean')
  assert.equal(field.properties.fresh.type, 'boolean')
  assert.equal(field.properties.reused.type, 'boolean')
  assert.equal(field.properties.reusedLegacy.type, 'boolean')
})

await test('ears description carries the review handoff contract', () => {
  assert.match(earsText, /earsJob/i, 'the job is referenced, not copied')
  assert.match(earsText, /review evidence/i, 'the handoff is evidence, not a certificate')
  assert.match(earsText, /homophones, phrase starts and missing words/i, 'the review targets are named')
  assert.match(earsText, /never pitch, start[^.]*duration or sustains/i, 'pitch and timing must not move')
  assert.match(earsText, /no free note[\s\S]*doubt/i, 'a missing word without an empty note stays a doubt')
  assert.match(earsText, /lyrics string is not automatically the correction/i, 'supplied lyrics are not a correction by itself')
  assert.match(earsText, /retry\.outDir/i, 'a retry reuses and confirms the vocal')
  assert.match(earsText, /never download models/i, 'missing capabilities are installed from settings, not downloaded')
})

await test('ears parameter descriptions say how to choose and retry', () => {
  const tasks = earsToolDefinition.parameters.properties.tasks.description
  assert.match(tasks, /mixed song/i)
  assert.match(tasks, /dry vocal/i)
  assert.match(tasks, /transcribe \+ score/i)
  assert.match(tasks, /dialogue/i)
  const language = earsToolDefinition.parameters.properties.language.description
  assert.match(language, /"zh" \(FunASR\) for Chinese/i)
  assert.match(language, /"en" \(Whisper Medium\) for English/i)
  const lyrics = earsToolDefinition.parameters.properties.lyrics.description
  assert.match(lyrics, /not proof that the supplied text is the correction/i)
  const outDir = earsToolDefinition.parameters.properties.outDir.description
  assert.match(outDir, /confirm which vocal/i)
})

await test('the handoff carries compact review evidence from the job', async () => {
  const loaded = await loadEarsScore(workspace, job)
  const summary = summarizeEarsScore(loaded)
  assert.equal(summary.notes, 6)
  assert.equal(summary.phrases, 2)
  assert.deepEqual(summary.phrases_detail.map((phrase) => [phrase.from, phrase.to]), [[0, 2], [3, 5]])
  assert.equal(summary.phrases_detail[0].words, 2, 'word count is reviewable')
  assert.deepEqual(summary.phrases_detail[1].unmatched, ['晚'], 'a word without a note is visible')
  assert.equal(summary.phrases_detail[1].leadingEmpty, true, 'a phrase starting on an empty note is visible')
  assert.equal(summary.phrases_detail[1].repair[0].how, 'onset_shift', 'the engine review action is visible')
  assert.deepEqual(summary.missing.map((item) => item.text), ['晚'])
  assert.equal(summary.flags[0].kind, 'phrase shorter than the limit')
  assert(textOf(summary).length < 4000, 'the handoff stays compact')
})

await test('both skills keep the same review and cover rules', async () => {
  const ears = await readFile(join(root, 'src', 'skills', 'anyaudio-ears.md'), 'utf8')
  assert.match(ears, /复核交接：有据才改，只改本句/)
  assert.match(ears, /录音优先，名曲查谱/)
  assert.match(ears, /一字多音/)
  assert.match(ears, /独立人声|静音轨/)
  assert.match(ears, /已对轨的有声书/)
  assert.doesNotMatch(ears, /anyaudio_ears\(input:/)
  assert.match(ears, /以录音为准/)
  assert.match(ears, /只允许[\s\S]*本句内[\s\S]*lyricEdits/)
  assert.match(ears, /猜一个字/)
  assert.match(ears, /不声称“与某成品同响度”/)
  assert.match(ears, /第一次 `render`[\s\S]*−1\.5 dBFS/)
  assert.match(ears, /fadeOutSec` 留 0/)
  assert.match(ears, /修改成本/)
  assert.match(ears, /中文由 FunASR 逐字听写/)
  assert.match(ears, /英文由 Whisper Medium 听写/)
  assert.match(ears, /旧的 Whisper small/, 'the compatibility model is described')
  assert.match(ears, /补装「中文听写（FunASR）」或「英文听写（Whisper Medium）」/, 'the fix is in product words')
  assert.doesNotMatch(ears, /中文用同一个多语 Whisper/, 'the old one-model claim is gone')
  assert.doesNotMatch(ears, /boundary_kept` 非空/, 'the moved-boundary doubt is gone')
  assert.match(ears, /分句在认词之前就按音符网格定好/)
  assert.match(ears, /分句按音符网格里的休止/)

  const scoring = await readFile(join(root, 'src', 'skills', 'anyaudio-scoring.md'), 'utf8')
  assert.match(scoring, /以录音的实际唱法为准/)
  assert.match(scoring, /复核只改本句、要有证据/)
  assert.match(scoring, /用户给的歌词与听写不一致/)
  assert.match(scoring, /翻唱混音口径/)
  assert.match(scoring, /第一次 render[\s\S]*−1\.5 dBFS/)
})

await test('the prompt section points at the same rules', async () => {
  const index = await readFile(join(root, 'src', 'index.js'), 'utf8')
  assert.match(index, /Routine covers need only the tool descriptions/i)
  assert.doesNotMatch(index, /load it before using the ears/i)
  assert.match(index, /dry vocal or their own recording → transcribe \+ score/)
  assert.match(index, /never hand-copy the notes/)
  assert.match(index, /lyrics string is not automatically the correction/)
  assert.match(index, /recording is the performance/)
  assert.match(index, /Chinese FunASR, English Whisper Medium/)
  assert.match(index, /old Whisper small is only a compatibility fallback/)
  assert.match(index, /never pass internal status codes or field names/i)
})

await rm(workspace, { recursive: true, force: true })
console.log(`\n${passed}/${passed + failed} passed`)
if (failed) process.exit(1)
