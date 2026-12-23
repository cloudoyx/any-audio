// 三宿主 Skill 与共享指南对 history / projectId / refresh / earsJob 复用约定的覆盖，
// 以及“体检只由 Agent 做，不承诺剪辑台专用体检按钮或面板”的一致性检查。
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
let passed = 0
let failed = 0
async function check(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`) }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error?.stack ?? error}`) }
}

const { earsToolDefinition } = await import('../src/tools/ears.js')
const readText = (rel) => readFile(join(root, rel), 'utf8')
const noUiPromises = (text, label) => {
  for (const pattern of [
    /标题栏点「体检」/, /点标题栏「体检」/, /剪辑台标题栏点「体检」/,
    /标题栏(?:里|上)?有.{0,6}体检按钮/, /体检面板里点/, /打开剪辑台.{0,15}点「体检」/,
    /Press 体检 in the title row/, /button in the clip bay title row/,
  ]) assert.doesNotMatch(text, pattern, `${label} still promises a clip-bay checkup button/panel: ${pattern}`)
}

await check('final ears tool schema carries optional projectId, history task and refresh alongside legacy params', () => {
  const props = earsToolDefinition.parameters.properties
  for (const key of ['input', 'project', 'tasks', 'outDir', 'projectId', 'refresh']) {
    assert.ok(props[key], `ears parameters missing ${key}`)
  }
  assert.equal(props.projectId.type, 'string')
  assert.equal(props.refresh.type, 'boolean')
  assert.ok(props.tasks.items.enum.includes('history'), 'tasks enum must list history')
  assert.ok(props.tasks.items.enum.includes('music'))
  assert.ok(props.tasks.items.enum.includes('score_coord'))
  const text = [earsToolDefinition.description, ...Object.values(props).map((p) => p.description ?? '')].join('\n')
  assert.match(text, /projectId/, 'tool description must explain projectId')
  assert.match(text, /history/, 'tool description must explain history')
  assert.doesNotMatch(props.projectId.description, /替代.{0,4}输入|replaces input/, 'projectId must not claim to replace audio input')
})

await check('shared guide explains cross-session reuse, project binding, stale refresh and legacy compatibility without UI promises', async () => {
  const guide = await readText('src/skills/anyaudio.md')
  noUiPromises(guide, 'shared guide')
  assert.match(guide, /tasks:\s*\["history"\]|`history`/)
  for (const pattern of [
    /`projectId`/, /`refresh:true`|`refresh`/, /`earsJob`/, /`outDir`/,
    /跨会话/, /跨工程|共享.{0,6}来源/, /过期|失效|`stale`/,
    /旧|兼容|legacy/, /不.{0,4}自动迁移|不自动迁移/, /不提供.{0,12}全局/,
    /不替代.{0,6}音频输入|不是音频输入|不替代音频输入/,
    /剪辑台.{0,16}没有.{0,8}体检(按钮|面板)|无.{0,6}体检按钮/,
    /由 Agent 调|Agent 调用工具|Agent 的检查手段/,
  ]) assert.match(guide, pattern, `guide misses ${pattern}`)
  const checkupStart = guide.indexOf('### 检查声音本身')
  assert.ok(checkupStart >= 0)
  const checkupSection = guide.slice(checkupStart, guide.indexOf('## 3', checkupStart))
  assert.match(checkupSection, /没有.{0,12}体检按钮|无.{0,12}体检按钮/)
  assert.match(checkupSection, /不能替代这些检查/)
})

await check('Codex, WorkBuddy and DSH prompts all carry the same history and Agent-only checkup rules', async () => {
  const [codex, workbuddy, index] = await Promise.all([
    readText('codex/plugin/skills/anyaudio/SKILL.md'),
    readText('workbuddy/plugin/skills/anyaudio/SKILL.md'),
    readText('src/index.js'),
  ])
  for (const [label, text] of [['codex', codex], ['workbuddy', workbuddy]]) {
    noUiPromises(text, label)
    for (const pattern of [
      /`history`|tasks:\["history"\]/, /`projectId`/, /`refresh:true`|`refresh`/, /`earsJob`/, /`outDir`/,
      /跨会话/, /跨工程|共享.{0,6}来源/, /`stale`|过期/, /legacy/,
      /不替代音频输入|不替代.{0,6}音频输入/, /没有.{0,8}体检按钮或体检面板/,
      /体检只由 Agent 调工具|Agent 调用/,
    ]) assert.match(text, pattern, `${label} misses ${pattern}`)
  }
  const ruleLines = (t) => t.split(/\r?\n/).filter((l) => l.startsWith('- 重跑耳朵分析前先查历史') || l.startsWith('- 复用与绑定边界') || l.startsWith('- 体检只由 Agent 调工具'))
  assert.deepEqual(ruleLines(codex), ruleLines(workbuddy), 'Codex and WorkBuddy host rules must stay identical')
  assert.ok(ruleLines(codex).length === 3)
  assert.match(index, /tasks:\["history"\]/)
  assert.match(index, /projectId/)
  assert.match(index, /checkup is Agent-run only/)
  noUiPromises(index, 'src/index.js')
})

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
