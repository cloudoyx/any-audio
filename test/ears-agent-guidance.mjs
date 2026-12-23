// Independent analysis belongs to ears. Decisions about the result belong to the guide.
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadEarsScore, summarizeEarsScore } from '../src/audio/ears-score-ref.js'
import { earsToolDefinition } from '../src/tools/ears.js'
import { musicToolDefinition } from '../src/tools/music.js'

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

await test('ears works independently of creation, mixing and lyric review', () => {
  assert.doesNotMatch(earsText, /lyricEdits|create a project|add backing|render once|for covers/i)
  assert.match(earsText, /projectId/, 'optional projectId links a check to an existing project')
  assert.match(earsText, /without replacing project as audio input/i)
  assert.match(earsText, /No project or voicebank is required/i)
  assert.match(earsText, /For stems alone use separate/i)
})

await test('ears describes the inputs for its analysis tasks', () => {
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

await test('ears exposes the evidence and signal used for a score', () => {
  assert.match(earsText, /earsJob/)
  assert.match(earsText, /note ranges, unmatched words and warnings/i)
  assert.match(earsText, /actual signal used/i)
  assert.match(earsText, /timing is then estimated/i)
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

await test('the shared guide distinguishes analysis from production and safeguards review', async () => {
  const guide = await readFile(join(root, 'src', 'skills', 'anyaudio.md'), 'utf8')
  for (const rule of [
    /不必创建工程/, /只分轨用/, /只听写用/, /以录音为准/, /先查真实曲谱/,
    /同音字/, /一字多音/, /句首和漏词/, /不能单凭它猜一个字/, /没有合适音位/,
    /本句内通过 `lyricEdits`/, /不得改变音高、起点、时值和延音/, /禁止跨句借音/,
    /用户给的歌词与听写不一致/, /分句在认词之前就按音符网格定好/, /修改成本/,
    /中文由 FunASR 逐字听写/, /英文由 Whisper Medium 听写/, /旧的 Whisper small/,
    /补装「中文听写（FunASR）」或「英文听写（Whisper Medium）」/,
    /已对轨干音/, /就是被关掉了/, /不要为此读源码/
  ]) assert.match(guide, rule)
})

await test('one registered skill for production, analysis needs no project', async () => {
  const index = await readFile(join(root, 'src', 'index.js'), 'utf8')
  assert.match(index, /const SKILL_NAME = 'anyaudio'/)
  assert.match(index, /analysis alone.*without creating a project/i)
  assert.doesNotMatch(index, /anyaudio-(?:ears|scoring|clipbay)\b/)
  assert.match(index, /only tools on your list/i)
})

await test('tool prompts and the loaded skill share the pre-export checks', async () => {
  const guide = await readFile(join(root, 'src', 'skills', 'anyaudio.md'), 'utf8')
  const index = await readFile(join(root, 'src', 'index.js'), 'utf8')
  const musicText = [musicToolDefinition.description, ...Object.values(musicToolDefinition.parameters.properties).map((p) => p.description ?? '')].join('\n')
  for (const text of [guide, earsText, musicText, index]) {
    assert.match(text, /tempo and harmony|速度与和声/, 'identify tempo and harmony from the actual audio')
    assert.match(text, /perform/, 'check the score against audio')
    assert.match(text, /coord/, 'check coordination between parts')
    assert.match(text, /resolve doubts and re-check|处理疑点并复查|逐条处理报出的疑点/, 'handle doubts and re-check')
    assert.match(text, /checkup[^.]{0,120}(does not replace|does not replace|never replaces|不代替|不替代|不能替代)/i, 'checkup is not a substitute')
    assert.match(text, /if a model is missing|某个模型缺失|模型缺失时|缺模型/i, 'missing model must be named')
  }
  assert.doesNotMatch(musicText, /then render the project for the finished file/i)
  assert.doesNotMatch(index, /then render the project for the finished file/i)
  assert.doesNotMatch(earsText, /Next:.*render the project/i)
  const guideOut = guide.slice(guide.indexOf('原创与重编曲的导出前流程'))
  assert.match(guideOut, /实际生成的音频/, 'checks read the actual rendered audio')
  assert.match(guideOut, /重跑/, 'doubts lead to re-checking')
})

await rm(workspace, { recursive: true, force: true })
console.log(`\n${passed}/${passed + failed} passed`)
if (failed) process.exit(1)
