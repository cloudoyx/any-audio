// Ears settings page: render the real component tree from source and read it.
//
// The bundle is built in memory here (esbuild, same options as the release
// build) so this test never rewrites lib/client.js — in a shared worktree that
// file also carries another session's work.
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

const react = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  Fragment: 'fragment',
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: (value) => ({ current: value }),
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
}
const reactDom = { createPortal: (node, container) => ({ type: 'portal', props: { node, container }, children: [] }) }

const result = await build({
  entryPoints: [join(root, 'src/client/index.js')],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: '__AnyAudioClient',
  target: ['chrome120'],
  platform: 'browser',
  external: ['react', 'react/jsx-runtime', 'react-dom'],
  charset: 'utf8',
  logLevel: 'silent',
})
const code = result.outputFiles[0].text
const fakeWindow = {}
const mod = new Function('require', 'window', `${code}\nreturn __AnyAudioClient`)((id) => {
  if (id === 'react') return react
  if (id === 'react-dom') return reactDom
  throw new Error(`unexpected require(${JSON.stringify(id)})`)
}, fakeWindow)

const { EarsTab, earsInstallRows, ToolSwitches, Page, jobFailure } = mod.__test
const { setLanguage } = mod.__test
setLanguage('zh')

function strings(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string') { out.push(node); return out }
  if (typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const child of node) strings(child, out); return out }
  // Labels and descriptions live in props of our own components (Field, Switch,
  // Card), which this stand-in React does not invoke: read them as text.
  for (const key of ['label', 'title', 'desc']) {
    if (typeof node.props?.[key] === 'string') out.push(node.props[key])
  }
  if (typeof node === 'object' && node.children) strings(node.children, out)
  return out
}
function text(node) {
  return strings(node).join(' ')
}
function walk(node, visit) {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  visit(node)
  if (node.children) walk(node.children, visit)
}
function titles(node, out = []) {
  walk(node, (element) => {
    if (typeof element.props?.title === 'string' && element.props.title) out.push(element.props.title)
  })
  return out
}
function findClickable(node, label) {
  let found = null
  walk(node, (element) => {
    if (found) return
    if (typeof element.props?.onClick !== 'function') return
    if (strings(element.children).join('') === label) found = element
  })
  return found
}

let passed = 0
let failed = 0
function step(name, fn) {
  try {
    fn()
    passed++
    console.log(`ok   ${name}`)
  } catch (error) {
    failed++
    console.log(`FAIL ${name}\n     ${error?.stack ?? error}`)
  }
}

const state = {
  config: { ears: { language: 'auto', threads: 4 }, tools: {} },
  fonts: { directories: [] },
}
const tree = EarsTab({ state, reload: async () => {}, notify: () => {} })

step('the ears tab is three sections: status, install and recognition', () => {
  assert.deepEqual(titles(tree), ['耳朵状态', '按需勾选并一键安装', '听写与识别'])
})

const statusFixture = {
  ok: true,
  base: { installed: false, mb: 185.1, runtimeMb: 44.8, pipMb: 140 },
  components: [
    { id: 'separate', mb: 63.7, installed: false },
    { id: 'transcribe', mb: 463.5, installed: true },
    { id: 'score', mb: 376, installed: false },
  ],
  ready: { separate: false, transcribe: false, score: false },
  paths: { root: 'C:\\Users\\x\\.dsh\\anyaudio\\ears' },
  disk: { freeBytes: 100 * 1024 ** 3 },
}

step('the install list has the shared base and the three capabilities', () => {
  const rows = earsInstallRows(statusFixture)
  assert.deepEqual(rows.map((row) => row.label),
    ['基础环境（共用）', '分轨（人声与其余）', '听写（多语 Whisper）', '识谱（GAME 1.0.3）'])
  assert.ok(/共用/.test(rows[0].label), 'the base row says it is shared')
  assert.deepEqual(rows.map((row) => row.mb), [185.1, 63.7, 463.5, 376])
  assert.equal(rows[2].installed, true, 'an installed item is marked installed')
})

step('the install list is empty until the host answers, so no size can be invented', () => {
  assert.deepEqual(earsInstallRows(null), [])
  assert.deepEqual(earsInstallRows({ ok: false, error: 'x' }), [])
})

step('every install row explains itself', () => {
  const rows = earsInstallRows(statusFixture)
  const text = rows.map((row) => `${row.label} ${row.desc}`).join('\n')
  assert.ok(/独立 Python 运行环境与依赖/.test(text), 'base description')
  assert.ok(/UVR-MDX-NET/.test(text), 'separation description')
  assert.ok(/多语模型/.test(text), 'transcription description')
  assert.ok(/GAME 1\.0\.3/.test(text), 'scoring description')
})

step('the page offers install, environment check and removal', () => {
  for (const label of ['安装所选', '检查环境', '移除所选']) {
    assert.ok(findClickable(tree, label), `missing button: ${label}`)
  }
})

step('install is disabled until something is ticked', () => {
  const button = findClickable(tree, '安装所选')
  assert.equal(button.props.disabled, true, 'nothing selected means nothing to install')
})

step('the language and thread defaults are configurable', () => {
  const body = text(tree)
  assert.ok(/默认听写语言/.test(body), 'language field')
  assert.ok(/CPU 线程/.test(body), 'threads field')
  const selects = []
  // Select is a component, so its options live on the element's props.
  walk(tree, (element) => { if (Array.isArray(element.props?.options)) selects.push(element) })
  assert.ok(selects.length >= 2, 'two selects render')
  assert.deepEqual(selects[0].props.options.map((option) => option.label), ['自动判断', '中文', 'English'])
})

step('the tool switch list includes ears and says what turns off', () => {
  const switches = ToolSwitches({ state, reload: async () => {}, notify: () => {} })
  const body = text(switches)
  assert.ok(/耳朵（anyaudio_ears）/.test(body), 'ears switch exists')
  assert.ok(/已下载的耳朵文件仍可在设置页管理/.test(body), 'the switch explains what it does not delete')
})

step('the settings page has an ears tab next to singing', () => {
  // Page() renders its tab strip before any host data arrives.
  const page = Page()
  const body = text(page)
  assert.ok(/AnyAudio/.test(body), 'the page renders')
  const source = readFileSync(join(root, 'src/client/settings.js'), 'utf8')
  assert.ok(/\{ id: 'ears', label: t\('耳朵'\)/.test(source), 'the ears tab is declared next to the others')
  assert.ok(/\{ id: 'singing'[\s\S]{0,200}\{ id: 'ears'[\s\S]{0,200}\{ id: 'mix'/.test(source),
    'the ears tab sits between singing and mixing')
})

step('every Chinese string used by the ears tab has an English translation', () => {
  const source = readFileSync(join(root, 'src/client/settings.js'), 'utf8')
  const start = source.indexOf('function EarsTab')
  const end = source.indexOf('function MixTab')
  const region = source.slice(start, end)
  const keys = new Set()
  for (const match of region.matchAll(/\bt\('((?:[^'\\]|\\.)*)'/g)) keys.add(match[1].replace(/\\(.)/g, '$1'))
  const i18n = readFileSync(join(root, 'src/client/i18n.js'), 'utf8')
  const missing = [...keys].filter((key) => !i18n.includes(`'${key.replace(/'/g, "\\'")}':`))
  assert.deepEqual(missing, [], `untranslated keys: ${missing.join(' | ')}`)
  assert.ok(keys.size >= 20, `expected the ears tab to have real text, saw ${keys.size} keys`)
})

step('the English table translates the ears tab label and the tool switch', () => {
  const i18n = readFileSync(join(root, 'src/client/i18n.js'), 'utf8')
  assert.ok(/'耳朵': 'Ears'/.test(i18n), 'the tab label')
  assert.ok(/'耳朵（anyaudio_ears）': 'Ears \(anyaudio_ears\)'/.test(i18n), 'the tool switch')
})

step('a known ears failure is said in the person\'s language', () => {
  setLanguage('zh')
  assert.match(jobFailure({ errorCode: 'ENV_MISSING' }), /耳朵运行环境/)
  assert.match(jobFailure({ errorCode: 'SELF_CHECK_FAILED' }), /依赖/)
  assert.match(jobFailure({ errorCode: 'NO_SPACE' }), /磁盘/)
  assert.match(jobFailure({ errorCode: 'MISSING_COMPONENT' }), /组件/)
  assert.match(jobFailure({ errorCode: 'DOWNLOAD_FAILED' }), /下载/)
  // An unknown reason stays raw rather than being hidden behind a vague sentence.
  assert.equal(jobFailure({ errorCode: 'SOMETHING_ELSE', error: 'raw detail' }), 'raw detail')
  setLanguage('en')
  assert.match(jobFailure({ errorCode: 'ENV_MISSING' }), /base environment/i)
  setLanguage('zh')
})

step('the api helper keeps the host code so the page can translate it', () => {
  const source = readFileSync(join(root, 'src/client/api.js'), 'utf8')
  assert.match(source, /error\.code = data\.code/, 'the stable code is attached to the error')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
