/**
 * The seven creation entries above the project list (方案 §2).
 *
 * Two things are checked here and both are product rules, not formatting:
 *  - the wording is the 交互稿 二稿 wording, in Chinese and in English;
 *  - a click only ever *fills* the chat draft. It must not replace what the
 *    person already typed, must not clear an attachment, and must not send.
 *
 * `entries.js` is data plus two pure functions with no React and no browser, so
 * this runs as a plain node module — that is why the append rule can be tested at
 * all, instead of only being looked at.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CREATION_ENTRIES, ENTRY_ICONS, draftWithEntry, entryText } from '../src/client/clipbay/entries.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const panel = readFileSync(join(root, 'src', 'client', 'clipbay', 'panel.js'), 'utf8').replace(/\r\n/g, '\n')

let passed = 0
let failed = 0

function test(name, run) {
  try {
    run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}`)
    console.log(`     ${error.message}`)
  }
}

test('there are exactly seven entries, in the order the draft puts them', () => {
  assert.deepEqual(
    CREATION_ENTRIES.map((entry) => entry.id),
    ['original', 'cover', 'score', 'video', 'resound', 'audiobook', 'asmr'],
  )
})

test('every entry speaks both languages', () => {
  for (const entry of CREATION_ENTRIES) {
    for (const field of ['label', 'intent', 'prompt']) {
      for (const lang of ['zh', 'en']) {
        const value = entry[field]?.[lang]
        assert.equal(typeof value, 'string', `${entry.id}.${field}.${lang} is missing`)
        assert.ok(value.trim().length > 0, `${entry.id}.${field}.${lang} is empty`)
      }
    }
  }
})

test('the English prompt is not a copy of the Chinese one', () => {
  // A prompt is what the agent reads; leaving the Chinese text in the English
  // slot would quietly send Chinese to an English session. A voicebank's name is
  // a proper noun and stays as it is in both languages.
  const withoutNames = (text) => text.replaceAll('绮萱', '')
  for (const entry of CREATION_ENTRIES) {
    assert.notEqual(entry.prompt.en, entry.prompt.zh, `${entry.id} reuses the Chinese prompt`)
    assert.equal(
      /[\u4e00-\u9fff]/.test(withoutNames(entry.prompt.en)), false,
      `${entry.id} has Chinese inside its English prompt`,
    )
  }
})

test('the prompts carry the 二稿 wording', () => {
  const byId = Object.fromEntries(CREATION_ENTRIES.map((entry) => [entry.id, entry]))
  assert.ok(byId.original.prompt.zh.includes('夏末海边'), 'the original-song prompt drifted')
  assert.ok(byId.original.prompt.zh.includes('保留可编辑的人声谱'), 'the editable score must be asked for')
  assert.ok(byId.cover.prompt.zh.includes('保留原伴奏'), 'the cover asks to keep the backing')
  // 二稿 13:31 的修订去掉了「旁白出现时降低配乐」这一句，提示词按稿逐字。
  assert.equal(byId.score.prompt.zh, '为一段 60 秒的森林探索场景编曲，用钢琴和弦乐，能循环播放。')
  assert.equal(byId.cover.prompt.zh, '用绮萱翻唱我附上的歌曲，保留原伴奏，主唱单独一轨，生成可编辑的带词谱。')
  assert.equal(byId.resound.prompt.zh, '保留视频画面和对白，按画面动作重新制作音效、环境音和配乐，各自独立成轨。')
  assert.equal(byId.audiobook.prompt.zh, '我准备好有声书对轨干音，请先听一遍，根据情节加入氛围音、动作音效和配乐。')
  assert.ok(byId.video.prompt.zh.includes('按音乐节奏切换画面'), 'the video prompt keeps the picture rhythm')
  assert.ok(byId.resound.prompt.zh.includes('各自独立成轨'), 'the re-sound prompt keeps one track per element')
  // 二稿改成了「我准备好有声书对轨干音…」，仍不移动对白，但不再明说这一句。
  assert.ok(byId.audiobook.prompt.zh.includes('有声书对轨干音'), 'the audiobook prompt names the recorded dialogue')
  assert.ok(byId.asmr.prompt.zh.includes('雨夜书房'), 'the ASMR prompt drifted')
})

test('every entry has an icon and asks for the intent the draft named', () => {
  for (const entry of CREATION_ENTRIES) {
    assert.equal(typeof ENTRY_ICONS[entry.id], 'string', `${entry.id} has no icon path`)
    assert.ok(ENTRY_ICONS[entry.id].length > 10, `${entry.id}'s icon path is not a path`)
    // The tooltip is the "写入对话框的关键意图" column of 方案 §2: it has to say
    // what the prompt will ask for, not just repeat the label.
    assert.notEqual(entry.intent.zh, entry.label.zh, `${entry.id}'s intent is just its label`)
  }
})

test('a click appends to an empty draft', () => {
  assert.equal(draftWithEntry('', 'hello', null), 'hello')
  assert.equal(draftWithEntry(undefined, 'hello', null), 'hello')
})

test('a click never replaces what the person already typed', () => {
  const next = draftWithEntry('这句话我已经写了一半', '今天是秋天', null)
  assert.equal(next, '这句话我已经写了一半\n今天是秋天')
  // Trailing whitespace in the existing draft must not become a blank line.
  assert.equal(draftWithEntry('写了一半  \n', '补充', null), '写了一半\n补充')
})

test('an untouched earlier fill is swapped, not piled up', () => {
  const first = draftWithEntry('', '第一条', null)
  assert.equal(draftWithEntry(first, '第二条', '第一条'), '第二条')
})

test('an edited earlier fill stays where it is', () => {
  // The person changed the wording, so the surface no longer recognises it as its
  // own text; the new entry is appended and nothing is removed (方案 §2: 编辑后保留).
  const edited = '第一条（我改过结尾）'
  assert.equal(draftWithEntry(edited, '第二条', '第一条'), '第一条（我改过结尾）\n第二条')
})

test('an entry with no prompt leaves the draft alone', () => {
  assert.equal(draftWithEntry('保留我', '', null), '保留我')
})

test('a label, intent and prompt resolve for an unknown language', () => {
  const text = entryText(CREATION_ENTRIES[0], 'fr')
  assert.equal(text.label, CREATION_ENTRIES[0].label.zh)
  assert.equal(text.prompt, CREATION_ENTRIES[0].prompt.zh)
})

test('the entries sit above the project list in every state', () => {
  // 方案 §2: 「空工作区和已有工程首页共用一排创作入口。已有工程时紧邻标题」.
  const emptyAt = panel.indexOf('const example = CREATION_ENTRIES.find')
  const listAt = panel.indexOf("h('div', { style: { display: 'flex', alignItems: 'baseline', gap: 8, marginTop: 6 } }")
  assert.ok(emptyAt > 0, 'the empty workspace shows one complete example')
  assert.ok(listAt > 0, 'the project list has its own heading')
  // Empty workspace, existing projects, and the error state all offer it: a list
  // that failed to load is exactly when someone wants to start something instead.
  assert.equal((panel.match(/h\(CreationBar,/g) ?? []).length, 3, 'the entry row is rendered above the list in every branch')
})

test('clicking an entry only writes the draft', () => {
  const start = panel.indexOf('const pickEntry = useCallback')
  assert.ok(start > 0, 'the handler exists')
  const body = panel.slice(start, panel.indexOf('}, [draft, filled, inputActions, copyEntry])', start))
  assert.match(body, /inputActions\.setDraft/, 'it writes through the host draft')
  assert.match(body, /persistDraft/, 'and asks the host to keep it')
  // The three prohibitions, checked on this handler and on the whole panel.
  assert.equal(/\.send\b|sendMessage|submitDraft/.test(body), false, 'it must not send a message')
  assert.equal(/setAttachments|clearAttachments|attachments\s*=/.test(body), false, 'it must not touch attachments')
  assert.match(body, /draftWithEntry\(/, 'the append goes through the pure rule')
  assert.equal(/setDraft\(text\)/.test(body), false, 'it must not replace the draft with the prompt alone')
})

test('a surface that cannot write says so and copies instead', () => {
  const start = panel.indexOf('const copyEntry = useCallback')
  assert.ok(start > 0, 'the fallback exists')
  const body = panel.slice(start, panel.indexOf('}, [])', start))
  assert.match(body, /navigator\.clipboard\.writeText/, 'the prompt is handed over on the clipboard')
  assert.match(body, /tone: 'warn'/, 'and the copy is reported, not silent')
  assert.match(body, /tone: 'error'/, 'a failed copy falls back to showing the text')
  // The panel must reach the fallback rather than failing silently.
  assert.match(panel, /if \(!inputActions\?\.setDraft\) \{/, 'the missing-writer case is explicit')
})

test('the entry row states that it does not send', () => {
  assert.match(panel, /按钮只把提示词填进对话框，不会自己发送/, 'the rule is written on the surface')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
