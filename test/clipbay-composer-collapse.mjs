#!/usr/bin/env node
/**
 * 「收起输入框 / 展开输入框」针对性测试（无浏览器部分）。
 *
 * 覆盖：默认展开、按钮中英文、铺满几何计算、独立/嵌入编辑器不显示按钮、
 * 面板与卷帘窗共用同一收起状态（不重置草稿、选区、播放与缩放）。
 * Run: node test/clipbay-composer-collapse.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  canCollapseComposer, composerFillBounds, collapsedRootStyle, ComposerCollapseButton,
} from '../src/client/clipbay/composer-collapse.js'
import { setLanguage } from '../src/client/i18n.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const read = (rel) => readFileSync(join(root, rel), 'utf8')

let passed = 0
let failed = 0
function test(name, run) {
  try {
    run()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error.stack || error.message}`)
  }
}

function fakeDom({ variant = 'main', seat = true, box = { left: 280, top: 76, width: 1256, height: 788 } } = {}) {
  const content = {
    getAttribute: (name) => (name === 'data-conversation-variant' ? variant : null),
    getBoundingClientRect: () => ({ ...box, right: box.left + box.width, bottom: box.top + box.height }),
    querySelector: () => null,
  }
  const seatNode = seat ? {
    closest: (selector) => (selector.includes('data-conversation-content') ? content : null),
    getBoundingClientRect: () => ({ left: box.left, top: box.top + box.height - 160, width: box.width, height: 160, right: box.left + box.width, bottom: box.top + box.height }),
  } : null
  return { querySelector: (selector) => (selector === '[data-composer-seat]' ? seatNode : null) }
}

test('默认不收起：独立环境没有 data-composer-seat 时不支持收起', () => {
  assert.equal(canCollapseComposer({ doc: null }), false)
  assert.equal(canCollapseComposer({ doc: fakeDom({ seat: false }) }), false)
})

test('主会话支持收起；右侧栏嵌入视图（embedded）不支持', () => {
  assert.equal(canCollapseComposer({ doc: fakeDom({ variant: 'main' }) }), true)
  assert.equal(canCollapseComposer({ doc: fakeDom({ variant: 'embedded' }) }), false)
  assert.equal(canCollapseComposer({ doc: fakeDom({ variant: 'main' }), variant: 'other' }), false)
})

test('收起铺满会话区：覆盖输入框高度且不越出会话边界', () => {
  const bounds = composerFillBounds({ doc: fakeDom() })
  assert.deepEqual(bounds, { left: 280, top: 76, width: 1256, height: 788 })
  const style = collapsedRootStyle({ position: 'relative', paddingBottom: 150, height: '100%' }, bounds, true)
  assert.equal(style.position, 'fixed')
  assert.equal(style.paddingBottom, 0)
  assert.equal(style.left, 280)
  assert.equal(style.width, 1256)
  assert.equal(style.height, 788)
  assert.ok(style.zIndex > 9, '高于宿主 composerSeat 的 z-index 9')
  assert.deepEqual(collapsedRootStyle({ position: 'relative' }, bounds, false), { position: 'relative' })
})

test('按钮文案中英文：默认「收起输入框 / Collapse input box」，收起后「展开输入框 / Expand input box」', () => {
  setLanguage('zh')
  const zhOpen = ComposerCollapseButton({ collapsed: false, onToggle: () => {} })
  const zhClosed = ComposerCollapseButton({ collapsed: true, onToggle: () => {} })
  assert.equal(zhOpen.props.children, '收起输入框')
  assert.equal(zhClosed.props.children, '展开输入框')
  assert.equal(zhOpen.props['data-any-audio-composer-toggle'], 'collapse')
  assert.equal(zhClosed.props['data-any-audio-composer-toggle'], 'expand')
  assert.equal(zhOpen.props['aria-pressed'], 'false')
  assert.equal(zhClosed.props['aria-pressed'], 'true')

  setLanguage('en')
  const enOpen = ComposerCollapseButton({ collapsed: false, onToggle: () => {} })
  const enClosed = ComposerCollapseButton({ collapsed: true, onToggle: () => {} })
  assert.equal(enOpen.props.children, 'Collapse input box')
  assert.equal(enClosed.props.children, 'Expand input box')
  setLanguage('zh')
})

test('独立编辑器（standalone 或未传 supported）不渲染按钮', () => {
  assert.equal(ComposerCollapseButton({ collapsed: false, onToggle: () => {}, supported: false }), null)
  const panelSrc = read('src/client/clipbay/panel.js')
  assert.match(panelSrc, /useComposerCollapse\(!standalone\)/)
  assert.match(panelSrc, /composer\.supported \? h\(ComposerCollapseButton/)
  const codexEntry = read('codex/bridge/editor/entry.js')
  const wbEntry = read('workbuddy/bridge/editor/entry.js')
  assert.match(codexEntry, /standalone: true/)
  assert.match(wbEntry, /standalone: true/)
})

test('剪辑台与卷帘窗共用同一份收起状态，不重挂载子组件', () => {
  const panelSrc = read('src/client/clipbay/panel.js')
  assert.match(panelSrc, /const composerCollapse = useComposerCollapse\(!standalone\)/)
  assert.match(panelSrc, /context: \{ \.\.\.rollState\.context, liveProject:project, musicSettings, setGrid, grid, composerCollapse: composer \}/)
  assert.match(panelSrc, /onBack: \(\) => \{ composerCollapse\.setCollapsed\(false\); setOpened\(null\) \}/)
  const hookPropsSrc = read('src/client/clipbay/roll/hook-props.js')
  assert.match(hookPropsSrc, /composerCollapse: context\.composerCollapse \?\? null/)
  const rollSrc = read('src/client/clipbay/roll/roll.js')
  assert.match(rollSrc, /composerCollapse \?\? ownComposerCollapse/)
  assert.match(rollSrc, /h\(ComposerCollapseButton/)
  assert.doesNotMatch(panelSrc, /composer\.collapsed &&[^]*/, '收起只是改根节点定位，不卸载工程面板')
})

test('预览实现 preview.js 未被本功能修改', () => {
  const previewSrc = read('src/client/clipbay/preview.js')
  assert.doesNotMatch(previewSrc, /composer-collapse|ComposerCollapse/)
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
