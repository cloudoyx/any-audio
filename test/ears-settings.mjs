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

const { EarsTab, earsInstallRows, earsInstallPlan, earsStatusStale, ToolSwitches, Page, jobFailure } = mod.__test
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

step('the ears tab starts with status and recognition, and invents no install list', () => {
  // Before the host answers there is no honest install list: an empty one would
  // read as "everything is installed", so the card stays away until /ears/status
  // says what exists.
  assert.deepEqual(titles(tree), ['耳朵状态', '听写与识别'])
  assert.ok(text(tree).includes('正在检测'), 'the page must say it is still checking')
})

const statusFixture = {
  ok: true,
  schema: 2,
  base: { installed: false, mb: 185.1, runtimeMb: 44.8, pipMb: 140 },
  components: [
    { id: 'separate', mb: 63.7, installed: false },
    { id: 'transcribe', mb: 1459.7, installed: true },
    {
      id: 'transcribe-zh',
      mb: 1666,
      modelsMb: 1236,
      pipMb: 430,
      installed: false,
      env: { id: 'zh', runtimeInstalled: false, depsReady: false, ready: false, mb: 430 },
    },
    { id: 'score', mb: 376, installed: false },
    { id: 'music', mb: 83.6, installed: false },
  ],
  ready: { separate: false, transcribe: false, 'transcribe-zh': false, score: false },
  transcribe: {
    en: { ready: false, engine: 'faster-whisper-medium' },
    zh: { ready: false, engine: 'funasr-seaco-paraformer-zh' },
    legacy: { installed: false, engine: 'faster-whisper-small' },
    compliant: false,
  },
  paths: { root: 'C:\\Users\\x\\.dsh\\anyaudio\\ears' },
  disk: { freeBytes: 100 * 1024 ** 3 },
}

step('the install list has the shared base and one dictation item per language', () => {
  const rows = earsInstallRows(statusFixture)
  assert.deepEqual(rows.map((row) => row.label),
    ['耳朵基础环境', '分轨（人声与其余）', '英文听写（Whisper Medium）', '中文听写（FunASR）', '识谱（GAME 1.0.3）', '节拍与小节（Beat This!）'])
  assert.equal(rows[0].label, '耳朵基础环境', 'the base belongs to the ears, not to singing')
  assert.deepEqual(rows.map((row) => row.mb), [185.1, 63.7, 1459.7, 1666, 376, 83.6])
  assert.equal(rows[2].installed, true, 'an installed item is marked installed')
  assert.match(rows[3].detail, /中文环境还没建/, 'a language pack without its environment says which half is missing')
})

// The real-machine failure this guards against: a host that started before this
// release answers the old shape (no Chinese pack, `transcribe` = small). The page
// must ask for one reload; it must never turn "the host cannot see it" into
// "not installed", because the files are on disk and nothing needs reinstalling.
const staleShape = {
  ok: true,
  base: { installed: true, mb: 185.1 },
  components: [
    { id: 'separate', mb: 63.7, installed: true },
    { id: 'transcribe', mb: 463.5, installed: true },
    { id: 'score', mb: 376, installed: false },
  ],
  ready: { separate: true, transcribe: true, score: false },
  paths: { root: 'C:\\Users\\x\\.dsh\\anyaudio\\ears' },
}

step('a host from before this release is a reload state, not an empty install', () => {
  assert.equal(earsStatusStale(staleShape), true, 'the old shape is recognised')
  assert.equal(earsStatusStale(statusFixture), false, 'the current shape is accepted')
  assert.deepEqual(earsInstallRows(staleShape), [], 'no install rows can be built from an old shape')
  const plan = earsInstallPlan(staleShape)
  assert.equal(plan.complete, false, 'an old shape never reads as complete')
  assert.equal(plan.showPanel, false, 'and its install panel stays away')
  // The page source says the reload in words, and offers no "install" from here.
  const source = readFileSync(join(root, 'src/client/settings.js'), 'utf8')
  assert.ok(source.includes("t('需要重新加载一次')"), 'the card names the reload state')
  assert.ok(/earsStatusStale\(fresh\)/.test(source), 'the environment check also reports the reload state')
})

step('the install list is empty until the host answers, so no size can be invented', () => {
  assert.deepEqual(earsInstallRows(null), [])
  assert.deepEqual(earsInstallRows({ ok: false, error: 'x' }), [])
})

step('every install row explains itself', () => {
  const rows = earsInstallRows(statusFixture)
  const text = rows.map((row) => `${row.label} ${row.desc}`).join('\n')
  assert.ok(/只供耳朵内部使用/.test(text), 'the base row says it is for the ears alone')
  assert.ok(/和唱歌、VST3 各用一套/.test(text), 'the base row says it is independent of singing and VST3')
  assert.ok(/UVR-MDX-NET/.test(text), 'separation description')
  assert.ok(/Whisper Medium/.test(text), 'the English description names its model')
  assert.ok(/FunASR/.test(text), 'the Chinese description names its model')
  assert.ok(/独立/.test(text), 'the Chinese row says its environment is separate')
  assert.ok(/GAME 1\.0\.3/.test(text), 'scoring description')
})

step('a partial install shows only what is missing and keeps removal reachable', () => {
  const plan = earsInstallPlan(statusFixture)
  assert.equal(plan.complete, false, 'one installed component is not a complete install')
  assert.deepEqual(plan.missingRows.map((row) => row.id), ['base', 'separate', 'transcribe-zh', 'score', 'music'])
  assert.deepEqual(plan.installedRows.map((row) => row.id), ['transcribe'])
  assert.equal(plan.showPanel, true, 'a partial install still needs its panel')
  // The page source offers install, check and removal in that panel.
  const source = readFileSync(join(root, 'src/client/settings.js'), 'utf8')
  for (const label of ['安装所选', '检查环境', '移除']) {
    assert.ok(source.includes(`t('${label}')`), `missing control: ${label}`)
  }
})

step('a complete install folds the list away, and management brings it back', () => {
  const complete = {
    ...statusFixture,
    base: { installed: true, mb: 185.1, runtimeInstalled: true, depsReady: true },
    components: statusFixture.components.map((component) => ({ ...component, installed: true })),
    ready: { separate: true, transcribe: true, 'transcribe-zh': true, score: true },
  }
  const folded = earsInstallPlan(complete)
  assert.equal(folded.complete, true)
  assert.deepEqual(folded.missingRows, [])
  assert.equal(folded.showPanel, false, 'a list of installed things is noise')
  const managed = earsInstallPlan(complete, { managing: true })
  assert.equal(managed.showPanel, true, 'managing must reopen the list for checks and removal')
  assert.equal(managed.installedRows.length, 6)
  // A running install keeps its progress visible even if the last status said done.
  assert.equal(earsInstallPlan(complete, { installing: true }).showPanel, true)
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

step('the music model row and partial status describe optional harmony degradation without auto-install', () => {
  const partial = {
    schema: 2,
    ok: true,
    base: { installed: true, mb: 184.8, runtimeInstalled: true, depsReady: true },
    components: statusFixture.components.map((component) => ({ ...component, installed: component.id !== 'music' })),
    ready: { separate: true, transcribe: true, 'transcribe-zh': true, score: true, music: false },
    transcribe: { en: { ready: true }, zh: { ready: true }, legacy: { installed: false }, compliant: true },
  }
  const plan = earsInstallPlan(partial)
  const row = plan.rows.find((item) => item.id === 'music')
  assert.ok(row, 'music row exists')
  assert.equal(row.installed, false, 'missing Beat This! is a missing optional row')
  assert.match(row.desc, /可选/)
  assert.match(row.desc, /固定时间窗/)
  assert.match(row.desc, /不会自动下载/)
  assert.deepEqual(plan.missingRows.map((item) => item.id), ['music'])
  const source = readFileSync(join(root, 'src/client/settings.js'), 'utf8')
  assert.match(source, /固定时间窗和声可用/)
  const i18n = readFileSync(join(root, 'src/client/i18n.js'), 'utf8')
  assert.ok(i18n.includes("'可选组件（约 84 MB）"), 'English translation for optional music description is missing')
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
