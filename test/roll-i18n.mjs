#!/usr/bin/env node
/**
 * 卷帘窗英文补齐（方案 §4 的界面）。
 *
 * 界面文案走 `copy.js` 的 tr(zh,en)：英文界面不读中文键，也不往共享 i18n
 * 表里堆临时句子。这里静态检查两件事：所有含中文的字符串都在 tr 的第一个
 * 参数里，且关键英文句子确实存在。
 * Run: node test/roll-i18n.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setLanguage, language } from '../src/client/i18n.js'
import { tr } from '../src/client/clipbay/copy.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (file) => readFileSync(join(root, file), 'utf8')

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')
}

/**
 * Every Chinese string literal must be the Chinese half of a tr(...) call.
 * The check looks at the characters just before the opening quote, which still
 * works when the call puts its two halves on separate lines.
 */
function untranslated(source, file) {
  const clean = stripComments(source)
  const pattern = /(['"`])((?:\\.|(?!\1)[^\\])*?)\1/g
  const problems = []
  for (const match of clean.matchAll(pattern)) {
    if (!/[\u4e00-\u9fff]/.test(match[2])) continue
    const before = clean.slice(0, match.index)
    if (/tr\(\s*$/.test(before)) continue
    const line = clean.slice(0, match.index).split('\n').length
    problems.push(`${file}:${line} ${match[2].slice(0, 40)}`)
  }
  return problems
}

const problems = [
  ...untranslated(read('src/client/clipbay/roll/roll.js'), 'roll.js'),
  ...untranslated(read('src/client/clipbay/roll/index.js'), 'index.js'),
]
assert.deepEqual(problems, [], `Chinese UI text outside tr(...):\n${problems.join('\n')}`)

const roll = read('src/client/clipbay/roll/roll.js')
for (const english of [
  'Apply changes', 'Modified take', 'With accompaniment', 'This take has no editable score',
  'Double-click empty space', 'Voicebank:', 'estimated score',
]) {
  assert.ok(roll.includes(english), `missing English copy: ${english}`)
}

setLanguage('en')
assert.equal(language(), 'en')
assert.equal(tr('改谱', 'Notes'), 'Notes')
assert.equal(tr('当前演唱', 'Current take'), 'Current take')
setLanguage('zh')
assert.equal(tr('改谱', 'Notes'), '改谱')

console.log(`Roll i18n: ${roll.split('\n').length} lines, all Chinese UI text is paired`)
