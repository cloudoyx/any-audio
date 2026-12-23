// Codex 与 WorkBuddy 的真实打包测试：在临时目录里产出多文件包与单文件包，
// 验证打包后的 Skill 同步了共享指南且不承诺剪辑台体检按钮/面板；
// 单文件包在删掉 node_modules 后仍能拉起 server-bundle.mjs 并真实完成一次 history 查询。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
let passed = 0
let failed = 0
async function check(name, fn) {
  try { await fn(); passed++; console.log(`ok   ${name}`) }
  catch (error) { failed++; console.log(`FAIL ${name}\n     ${error?.stack ?? error}`) }
}

const scratch = await mkdtemp(join(tmpdir(), 'anyaudio-pack-test-'))
const rootPkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))

function runNode(script, args) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8', timeout: 120000 })
  if (result.status !== 0) throw new Error(`${script} failed (${result.status}):\n${result.stdout?.slice(-1500)}\n${result.stderr?.slice(-1500)}`)
  return result.stdout
}

function callServer(entry, cwd, env, messages) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry], { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, ...env } })
    let stdout = ''
    let stderr = ''
    let settled = false
    let killing = false
    let killTimer = null
    const expected = messages.length
    const replies = []
    const finish = (err) => {
      if (settled || killing) return
      killing = true
      clearTimeout(timer)
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(killTimer)
        err ? reject(err) : resolve(replies)
      }
      child.once('close', done)
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch {}
        setTimeout(done, 500)
      }, 4000)
      try { child.stdin.end() } catch {}
      try { child.kill() } catch { done() }
    }
    const timer = setTimeout(() => finish(new Error(`bundle timeout; got ${replies.length}/${expected}: ${stderr.slice(0, 600)}`)), 30000)
    child.stderr.on('data', (d) => { stderr += d.toString() })
    child.stdout.on('data', (d) => {
      stdout += d.toString()
      const lines = stdout.split('\n')
      stdout = lines.pop()
      for (const line of lines) {
        if (!line.trim().startsWith('{')) continue
        replies.push(JSON.parse(line))
        if (replies.length === expected) finish(null)
      }
    })
    child.on('error', (err) => finish(err))
    for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`)
  })
}

try {
  for (const host of ['codex', 'workbuddy']) {
    await check(`${host}: package + single-file bundle carry synced guide, runtime version and self-contained edge worker`, async () => {
      const pluginDir = host === 'codex'
        ? join(scratch, 'codex-out', 'market', 'plugins', 'anyaudio')
        : join(scratch, 'wb-out', 'anyaudio')
      const pkgScript = join(root, host, 'scripts', 'build-package.mjs')
      const singleScript = join(root, host, 'scripts', 'build-single-file.mjs')
      runNode(pkgScript, [host === 'codex' ? join(scratch, 'codex-out') : pluginDir])
      runNode(singleScript, host === 'codex' ? [pluginDir] : [pluginDir, join(scratch, 'no-wrapper-refresh')])

      const runtime = join(pluginDir, 'runtime')
      const skillText = await readFile(join(pluginDir, 'skills', 'anyaudio', 'SKILL.md'), 'utf8')
      const sharedGuide = await readFile(join(root, 'src', 'skills', 'anyaudio.md'), 'utf8')
      assert.ok(skillText.includes(sharedGuide), `${host} packed skill must include src/skills/anyaudio.md verbatim`)
      assert.ok(skillText.includes('`history`') && skillText.includes('`projectId`'))
      for (const banned of ['标题栏点「体检」', '点标题栏「体检」', 'Press 体检 in the title row']) {
        assert.ok(!skillText.includes(banned), `${host} skill must not promise removed UI: ${banned}`)
      }

      const runtimePkg = JSON.parse(await readFile(join(runtime, 'package.json'), 'utf8'))
      assert.equal(runtimePkg.version, rootPkg.version, `${host} runtime/package.json must carry the real version`)

      const edgeWorker = await readFile(join(runtime, 'edge-worker.mjs'), 'utf8')
      assert.ok(!/from\s+['"]node-edge-tts['"]/.test(edgeWorker), `${host} edge-worker.mjs must bundle node-edge-tts`)
      assert.ok(existsSync(join(runtime, 'engine', 'ears_worker.py')), `${host} runtime must keep engine/*.py for model jobs`)
      assert.equal(existsSync(join(runtime, 'node_modules')), false, `${host} single-file bundle must remove node_modules`)

      // 前端编辑器与设置页产物也不能残留标题栏体检按钮承诺。
      for (const asset of ['editor.js', 'settings.js']) {
        const assetPath = join(runtime, host, 'bridge', 'public', asset)
        if (!existsSync(assetPath)) continue
        const js = await readFile(assetPath, 'utf8')
        assert.ok(!js.includes('标题栏点「体检」'), `${host} ${asset} still has old clip-bay checkup help text`)
      }

      const ws = join(scratch, `${host}-run-ws`)
      await mkdir(join(ws, '.anyaudio', 'projects', 'prj_pack_test', 'materials'), { recursive: true })
      await writeFile(join(ws, '.anyaudio', 'projects', 'prj_pack_test', 'project.json'), JSON.stringify({
        id: 'prj_pack_test', name: '打包实测工程', sampleRate: 48000, tracks: [], history: [],
      }))
      await writeFile(join(ws, '.anyaudio', 'projects', 'prj_pack_test', 'materials', 'index.json'), JSON.stringify({ materials: [] }))
      const entry = join(runtime, host, 'mcp', 'server-bundle.mjs')
      const replies = await callServer(entry, scratch, {
        ANYAUDIO_HOME: join(scratch, `${host}-home`),
        ANYAUDIO_CONFIG: join(scratch, `${host}-config.json`),
        ANYAUDIO_STATE: join(scratch, `${host}-state.json`),
        ANYAUDIO_EARS_DIR: join(scratch, `${host}-empty-ears`),
      }, [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        {
          jsonrpc: '2.0', id: 3, method: 'tools/call',
          params: { name: 'anyaudio_ears', arguments: { workspaceRoot: ws, tasks: ['history'], projectId: 'prj_pack_test' } },
        },
      ])
      assert.equal(replies[0].result?.serverInfo?.name, 'anyaudio', `${host} bundle initialize failed`)
      const ears = replies[1].result?.tools?.find((t) => t.name === 'anyaudio_ears')
      assert.ok(ears?.inputSchema?.properties?.projectId, `${host} bundled tools/list missing projectId`)
      assert.ok(ears.inputSchema.properties.refresh, `${host} bundled tools/list missing refresh`)
      assert.ok(ears.inputSchema.properties.tasks.items.enum.includes('history'), `${host} bundled tasks enum missing history`)

      const historyReply = replies[2].result
      assert.ok(!historyReply?.isError, `${host} bundled history failed: ${JSON.stringify(historyReply)?.slice(0, 500)}`)
      const history = JSON.parse(historyReply.content[0].text)
      assert.deepEqual(history.tasks, ['history'])
      assert.equal(history.projectId, 'prj_pack_test')
      assert.ok(Array.isArray(history.entries), `${host} history entries must be an array`)
    })
  }
} finally {
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
      break
    } catch (error) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error?.code) || attempt >= 12) throw error
      await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)))
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed) process.exit(1)
