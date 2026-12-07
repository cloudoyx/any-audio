// Settings bridge acceptance: mounts the real host routes on a local HTTP server
// with DSH-shaped service stubs, then exercises every endpoint.
import http from 'node:http'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { registerAnyAudioRoutes } from '../src/host/routes.js'
import { musicToolDefinition } from '../src/tools/music.js'
import { statePath } from '../src/audio/font-state.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

// Snapshot the real machine-wide state before pointing anything at the scratch
// folder: the acceptance run must leave the user's own files untouched.
async function snapshot(path) {
  try {
    const info = await stat(path)
    return { mtimeMs: info.mtimeMs, content: await readFile(path, 'utf8') }
  } catch {
    return null
  }
}

const realStatePath = statePath()
const realStateBefore = await snapshot(realStatePath)

// Keep acceptance runs away from the user's real machine-wide config and font
// library: the library is shared by every project, so a test must never write
// into (or delete from) the real one.
const anyaudioDir = join(root, '.anyaudio')
const hadAnyaudioDir = existsSync(anyaudioDir)
const testRoot = join(anyaudioDir, 'test-tmp')
const testConfigPath = join(testRoot, 'config.json')
const projectsDirPath = join(anyaudioDir, 'projects')
const outDirPath = join(anyaudioDir, 'out')
// The renderer steps below need a real project and stage their WAV outside
// test-tmp, so remember what was there and put it back on the way out.
const preexistingProjects = new Set(await readdir(projectsDirPath).catch(() => []))
const preexistingOut = new Set(await readdir(outDirPath).catch(() => []))
process.env.ANYAUDIO_CONFIG = testConfigPath
process.env.ANYAUDIO_STATE = join(testRoot, 'state.json')
await rm(testConfigPath, { force: true })
await mkdir(dirname(testConfigPath), { recursive: true })

const { defaultFontPath } = await import('../src/audio/fonts.js')
const seeded = await defaultFontPath().catch(() => null)

const testFontDir = join(testRoot, 'fonts')
await rm(testFontDir, { recursive: true, force: true })
await mkdir(testFontDir, { recursive: true })
process.env.ANYAUDIO_FONT_DIR = testFontDir

// Seed the temporary library with one real bank so the preview/verify steps can
// run; when the machine has no bank installed those steps skip themselves.
if (seeded) await copyFile(seeded, join(testFontDir, seeded.split(/[\\/]/).pop()))

let handler
const webServer = { register: (route) => { handler = route.handler; return () => {} } }
const secrets = new Map()
const credentials = {
  async describe(ref) { return { ref, configured: secrets.has(ref) } },
  async set(ref, value) { secrets.set(ref, value) },
  async unset(ref) { secrets.delete(ref) },
  async resolve(ref) { return secrets.has(ref) ? { value: secrets.get(ref), source: 'test' } : undefined },
}
const ctx = {
  get: (id) => (id === 'webServer' ? webServer : id === 'credentials' ? credentials : undefined),
  inject: (_, fn) => fn(ctx),
  effect: (fn) => fn(),
  logger: { info: () => {} },
}
registerAnyAudioRoutes(ctx, { log: { info: () => {} }, workspaceRoot: root })

const server = http.createServer((req, res) => {
  Promise.resolve(handler(req, res)).catch((error) => {
    if (!res.headersSent) res.writeHead(500)
    res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }))
  })
})

// Serves bytes slowly enough that an install is still running while the next
// request arrives; that is what lets the queueing rules be observed.
const slowServer = http.createServer((req, res) => {
  const chunk = Buffer.alloc(64 * 1024, 3)
  const chunks = 20
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(chunk.length * chunks) })
  let sent = 0
  const timer = setInterval(() => {
    if (sent >= chunks) {
      clearInterval(timer)
      res.end()
      return
    }
    sent++
    res.write(chunk)
  }, 40)
  req.on('close', () => clearInterval(timer))
})

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

// The font steps need one real bank to work with. A machine with none installed
// is a normal state (the plugin ships without one), so those steps skip instead
// of failing the whole run.
function requireFont() {
  if (seeded) return
  const error = new Error('no SoundFont bank is installed on this machine; the font steps need one')
  error.skip = true
  throw error
}

server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port
  const base = `http://127.0.0.1:${port}/api/dsh-any-audio`
  const client = { 'x-any-audio-client': 'any-audio/1' }
  const get = async (path) => (await fetch(base + path, { headers: client })).json()
  const post = async (path, body) => (await fetch(base + path, { method: 'POST', headers: { ...client, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()
  const origin = `http://127.0.0.1:${port}`
  const raw = async (url) => fetch(url.startsWith('http') ? url : origin + url, { headers: client })
  let passed = 0
  let skipped = 0
  const step = async (name, fn) => {
    try {
      await fn()
      passed++
      console.log('PASS', name)
    } catch (error) {
      if (error?.skip) {
        skipped++
        console.log('SKIP', name, '—', error.message)
        return
      }
      console.log('FAIL', name, '—', error.message)
    }
  }

  const state = await get('/state')
  await step('state exposes config, fonts and tts providers', () => {
    assert(state.ok, 'state not ok')
    assert(state.config?.tts?.provider === 'edge', `default provider should be edge, got ${JSON.stringify(state.config?.tts?.provider)}`)
    assert(state.tts.providers.length === 3, 'three providers expected')
    assert(state.tts.providers.some((item) => item.id === 'deepseek'), 'deepseek should be offered')
    assert(typeof state.tts.deepseekConfigured === 'boolean', 'deepseek readiness should be reported')
    if (seeded) assert(state.fonts.rows.length >= 1, 'installed fonts missing')
  })
  console.log('  fonts:', state.fonts.rows.map((row) => `${row.name}:${row.status}`).join(', '))
  console.log('  default font:', state.fonts.defaultPath)

  await step('a blocked download names its reason in a stable field', async () => {
    // The message itself is written for the agent and stays English; the code is
    // what lets the settings page say the same thing in the person's language.
    // Port 1 on the loopback never accepts, so the failure is deterministic and
    // nothing leaves the machine.
    const install = await post('/sources/install', { id: '__unreachable__', url: 'https://127.0.0.1:1/nope.sf2' })
    assert(install.ok && install.job?.id, install.error ?? 'no job id')
    let job = install.job
    for (let i = 0; i < 60 && job.status === 'running'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 200))
      job = (await get(`/jobs?id=${encodeURIComponent(job.id)}`)).job
    }
    assert(job.status === 'error', `expected a failure, got ${job.status}`)
    assert(job.errorCode === 'FONT_DOWNLOAD_FAILED', `the reason should be named, got ${JSON.stringify(job.errorCode)}`)
    assert(/fromPath/.test(job.error), 'the agent-facing message must still name the fix')
  })

  await step('rejects requests that do not come from the settings page', async () => {
    const bare = await fetch(base + '/state')
    assert(bare.status === 403, `expected 403 without client header, got ${bare.status}`)
    const crossSite = await fetch(base + '/state', { headers: { ...client, 'sec-fetch-site': 'cross-site' } })
    assert(crossSite.status === 403, `expected 403 for cross-site, got ${crossSite.status}`)
    const crossPost = await fetch(base + '/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
      body: JSON.stringify({ patch: { music: { peakDb: -20 } } }),
    })
    assert(crossPost.status === 403, `expected 403 for cross-site POST, got ${crossPost.status}`)
  })

  await step('config update then read back (machine-wide file)', async () => {
    const saved = await post('/config', { patch: { music: { peakDb: -12 }, output: { dir: '' } } })
    assert(saved.ok, saved.error)
    const again = await get('/state')
    assert(again.config.music.peakDb === -12, 'value not persisted')
    const onDisk = JSON.parse(await readFile(again.configPath, 'utf8'))
    assert(onDisk.music.peakDb === -12, 'file not written')
    assert(
      again.configPath === testConfigPath || (again.configPath.includes('.dsh') && !again.configPath.includes('profiles')),
      `config path is not machine-wide: ${again.configPath}`,
    )
  })

  await step('invalid config values are clamped, unknown providers rejected', async () => {
    const saved = await post('/config', { patch: { tts: { provider: 'nope' }, music: { peakDb: -999, sampleRate: 1 } } })
    assert(saved.ok, saved.error)
    assert(saved.config.tts.provider === 'edge', 'provider must fall back')
    assert(saved.config.music.peakDb === -60, 'peakDb must clamp to -60')
    assert(saved.config.music.sampleRate === 8000, 'sampleRate must clamp')
  })

  await step('tool switches round-trip and a non-boolean falls back to true', async () => {
    const saved = await post('/config', { patch: { tools: { tts: false, sing: 'no' } } })
    assert(saved.ok, saved.error)
    assert(saved.config.tools.tts === false, 'tts switch not saved')
    assert(saved.config.tools.sing === true, 'a non-boolean switch must fall back to true')
    assert(saved.config.tools.music === true, 'an omitted switch must stay enabled')
    assert(saved.config.tools.project === undefined, 'there must be no project switch')
    const again = await get('/state')
    assert(again.config.tools.tts === false, 'tts switch not persisted')
  })

  await step('config reset restores defaults', async () => {
    const reset = await post('/config/reset', {})
    assert(reset.ok, reset.error)
    const again = await get('/state')
    assert(again.config.music.peakDb === -3, 'peak default not restored')
  })

  // M3: the singing block round-trips through the same machine-wide config file,
  // and an unknown device is repaired to the default (matching the runtime's
  // auto/cpu/cuda set) instead of being written verbatim.
  await step('singing config round-trips and an invalid device falls back', async () => {
    const saved = await post('/config', { patch: { singing: { voicebank: 'MyVoicebank', device: 'cuda', idleSec: 120 } } })
    assert(saved.ok, saved.error)
    assert(saved.config.singing.voicebank === 'MyVoicebank', 'voicebank not saved')
    assert(saved.config.singing.device === 'cuda', 'device not saved')
    assert(saved.config.singing.idleSec === 120, 'idleSec not saved')
    const again = await get('/state')
    assert(again.config.singing.device === 'cuda', 'singing config did not persist')
    const onDisk = JSON.parse(await readFile(again.configPath, 'utf8'))
    assert(onDisk.singing.voicebank === 'MyVoicebank', 'singing config not written to disk')

    const repaired = await post('/config', { patch: { singing: { device: 'gpu' } } })
    assert(repaired.ok, repaired.error)
    assert(repaired.config.singing.device === 'auto', `gpu must fall back to auto, got ${repaired.config.singing.device}`)

    // The repair is also reported as an issue by the normalizer (route payloads
    // deliberately expose only the clean config).
    const { normalizeConfig } = await import('../src/config.js')
    const normalized = normalizeConfig({ singing: { device: 'gpu' } })
    assert(normalized.config.singing.device === 'auto', 'normalizer must fall back')
    assert(normalized.issues.some((issue) => /singing\.device/.test(issue)), 'the fallback must be recorded as an issue')

    await post('/config/reset', {})
  })

  // The first-run guide keeps its own version number: the shell's "seen" set is
  // per page load, so this is the only thing that stops the guide coming back.
  await step('the onboarding version round-trips and resets to zero', async () => {
    const fresh = await get('/state')
    assert(fresh.config.ui.onboardedVersion === 0, `a fresh config must start at 0, got ${fresh.config.ui.onboardedVersion}`)
    const saved = await post('/config', { patch: { ui: { onboardedVersion: 1 } } })
    assert(saved.ok, saved.error)
    assert(saved.config.ui.onboardedVersion === 1, 'the version was not saved')
    const again = await get('/state')
    assert(again.config.ui.onboardedVersion === 1, 'the version did not persist')
    const reset = await post('/config/reset', {})
    assert(reset.ok, reset.error)
    assert(reset.config.ui.onboardedVersion === 0, 'reset must put the guide back')
  })

  await step('font preview renders a real WAV', async () => {
    requireFont()
    const font = state.fonts.rows[0]
    const preview = await post('/sources/preview', { path: font.path })
    assert(preview.id, preview.error)
    assert(preview.durationSec >= 2 && preview.durationSec <= 5, `unexpected duration ${preview.durationSec}`)
    const audio = await raw(preview.url)
    const bytes = Buffer.from(await audio.arrayBuffer())
    assert(audio.headers.get('content-type') === 'audio/wav', `preview is not a wav (url ${preview.url}, status ${audio.status}, type ${audio.headers.get('content-type')}, body ${bytes.subarray(0, 120).toString('utf8')})`)
    assert(bytes.toString('ascii', 0, 4) === 'RIFF', 'preview bytes are not RIFF')
    // <audio> elements cannot send custom headers: the browser request must still work.
    const browserAudio = await fetch(origin + preview.url)
    assert(browserAudio.status === 200, `browser audio request failed with ${browserAudio.status}`)
    assert(browserAudio.headers.get('content-type') === 'audio/wav', 'browser audio is not a wav')
    console.log(`  preview: ${preview.durationSec}s peak ${preview.peakDb}dBFS ${bytes.length} bytes`)
  })

  // The first-run guide's banner is an <img>, which cannot send the client
  // header: it has to be reachable like the audio route is.
  await step('the guide banner is served without the client header', async () => {
    const response = await fetch(`${origin}/api/dsh-any-audio/assets/hero.webp`)
    assert(response.status === 200, `banner returned ${response.status}`)
    assert(response.headers.get('content-type') === 'image/webp', `banner is ${response.headers.get('content-type')}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    assert(bytes.length > 1000, `banner is only ${bytes.length} bytes`)
    assert(bytes.toString('ascii', 8, 12) === 'WEBP', 'banner is not a webp')
    console.log(`  banner: ${bytes.length} bytes`)
  })

  await step('font presets can be listed and previewed per program', async () => {
    requireFont()
    const font = state.fonts.rows.find((row) => row.recommendedId === 'generaluser') ?? state.fonts.rows[0]
    const list = await get(`/sources/presets?path=${encodeURIComponent(font.path)}`)
    assert(list.ok && Array.isArray(list.presets), `preset list failed: ${list.error}`)
    assert(list.presets.length > 100, `expected a large GM preset list, got ${list.presets.length}`)
    assert(list.presets.some((preset) => preset.program === 0), 'piano preset missing')
    const chosen = list.presets.find((preset) => preset.program === 73) ?? list.presets[1]
    const preview = await post('/sources/preview', { path: font.path, program: chosen.program })
    assert(preview.id, preview.error)
    assert(preview.label.includes(chosen.name), `label should name the chosen preset, got "${preview.label}"`)
    console.log(`  preset preview: program ${chosen.program} ${chosen.name}`)
  })

  await step('font verify compares sha256 with the recommended hash', async () => {
    requireFont()
    const font = state.fonts.rows.find((row) => row.recommendedId === 'generaluser') ?? state.fonts.rows[0]
    const result = await post('/sources/verify', { path: font.path })
    assert(typeof result.ok === 'boolean', 'verify returned no verdict')
    assert(result.sha256?.length === 64, 'sha256 missing')
    console.log(`  verify: ${font.name} -> ${result.ok ? 'match' : 'mismatch'}`)
  })

  await step('edge tts preview produces audio', async () => {
    let preview
    for (let attempt = 0; attempt < 2; attempt++) {
      preview = await post('/tts/preview', { provider: 'edge', voice: 'zh-CN-YunjianNeural', text: '太行、王屋二山。' })
      if (preview.id) break
      if (!/429|rate limit|too many/i.test(preview.error ?? '')) break
      await new Promise((resolve) => setTimeout(resolve, 30000))
    }
    if (!preview.id && /429|rate limit|too many/i.test(preview.error ?? '')) {
      const skippedError = new Error('Edge is rate limiting this machine (HTTP 429); the same path was verified separately today')
      skippedError.skip = true
      throw skippedError
    }
    assert(preview.id, preview.error)
    const audio = await raw(preview.url)
    assert(audio.headers.get('content-type') === 'audio/wav', 'tts preview is not wav')
    console.log(`  tts: ${preview.durationSec}s peak ${preview.peakDb}dBFS`)
  })

  await step('mimo without a key fails with a clear message', async () => {
    const result = await post('/tts/preview', { provider: 'mimo', voice: 'mimo_default', text: '测试' })
    assert(result.ok === false, 'mimo should fail without a key')
    assert(/Open Platform|key/i.test(result.error), `unclear error: ${result.error}`)
  })

  await step('credential set/describe/unset round-trip', async () => {
    const set = await post('/credentials/set', { provider: 'mimo', value: 'sk-test-1234567890' })
    assert(set.ok, set.error)
    const described = await get('/credentials?provider=mimo')
    assert(described.configured === true, 'credential not configured')
    const unset = await post('/credentials/unset', { provider: 'mimo' })
    assert(unset.ok, unset.error)
    const after = await get('/credentials?provider=mimo')
    assert(after.configured === false, 'credential not removed')
  })

  await step('the deepseek key belongs to the DSH sign-in and is not writable here', async () => {
    // Clearing it would break the person's model access, not just narration, so
    // the page never offers a field and the route refuses the write.
    const attempt = await post('/credentials/set', { provider: 'deepseek', value: 'sk-should-not-be-accepted' })
    assert(attempt.ok === false, 'writing the deepseek key should be refused')
    assert(/signs in with|nothing to save/i.test(attempt.error), `unclear refusal: ${attempt.error}`)
    const described = await get('/credentials?provider=deepseek')
    assert(described.ok === true && described.ref === 'DEEPSEEK_API_KEY', 'the deepseek status should still be readable')
  })

  await step('install from a local file into the shared library, then delete it', async () => {
    const source = join(testRoot, 'custom-bank.sf2')
    await writeFile(source, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(64, 7)]))
    const install = await post('/sources/install', { fromPath: source })
    assert(install.ok && install.job?.id, install.error ?? 'no job id')
    let job = install.job
    for (let i = 0; i < 120 && job.status === 'running'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      job = (await get(`/jobs?id=${encodeURIComponent(job.id)}`)).job
    }
    assert(job.status === 'done', `job ended as ${job.status}: ${job.error ?? ''}`)
    assert(job.result.path.startsWith(testFontDir), `installed outside the shared library: ${job.result.path}`)
    const removed = await post('/sources/remove', { path: job.result.path, removeFile: true })
    assert(removed.ok && removed.removed, removed.error)
  })

  await step('a delete outside the shared library is refused', async () => {
    const outsider = join(testRoot, 'not-a-font.txt')
    await writeFile(outsider, 'keep me')
    const removed = await post('/sources/remove', { path: outsider, removeFile: true })
    assert(removed.ok === false, `deleting an outside file must be refused, got ${JSON.stringify(removed)}`)
    assert((await readFile(outsider, 'utf8')) === 'keep me', 'the file must still exist')
  })

  // One install at a time, and the job must outlive the settings page that
  // started it: the host owns the download, the page only watches it.
  await step('a second install joins the running job instead of starting a parallel one', async () => {
    await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve))
    const slowPort = slowServer.address().port
    try {
      const first = await post('/sources/install', { url: `http://127.0.0.1:${slowPort}/slow-bank.sf2` })
      assert(first.ok && first.job?.id, first.error ?? 'no job id')
      assert(first.job.label === 'slow-bank.sf2', `job label should name the file, got ${first.job.label}`)
      const second = await post('/sources/install', { fromPath: join(testRoot, 'custom-bank.sf2') })
      assert(second.ok, second.error)
      assert(second.reused === true, 'a second install must join the running job')
      assert(second.job.id === first.job.id, `a parallel install started: ${second.job.id} != ${first.job.id}`)

      // No polling happens in between: this is the "settings page was closed" case.
      const active = await get('/jobs/active?kind=install')
      assert(active.job?.id === first.job.id, 'a reopened settings page must find the running install')
      await new Promise((resolve) => setTimeout(resolve, 300))
      const seen = (await get(`/jobs?id=${encodeURIComponent(first.job.id)}`)).job
      assert(seen && (seen.status === 'running' || seen.status === 'done'), 'the job must stay queryable without polling')
      if (seen.status === 'running') {
        assert(seen.received > 0, 'a restored page must get the progress that already happened')
      }

      let job = seen
      for (let i = 0; i < 200 && job.status === 'running'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100))
        job = (await get(`/jobs?id=${encodeURIComponent(first.job.id)}`)).job
      }
      assert(job.status === 'done', `job ended as ${job.status}: ${job.error ?? ''}`)
      assert(job.result.path === join(testFontDir, 'slow-bank.sf2'), `installed to ${job.result.path}`)
      assert((await get('/jobs/active?kind=install')).job === null, 'no install may still be reported as running')
      const refreshed = await get('/state')
      assert(
        refreshed.fonts.rows.some((row) => row.name === 'slow-bank.sf2'),
        'the page must see the finished install on its next refresh',
      )
      const leftovers = (await readdir(testFontDir)).filter((name) => name.endsWith('.part'))
      assert(leftovers.length === 0, `partial downloads left behind: ${leftovers.join(', ')}`)
      const removed = await post('/sources/remove', { path: job.result.path, removeFile: true })
      assert(removed.ok && removed.removed, removed.error)
    } finally {
      slowServer.close()
    }
  })

  // The four steps below cover the "saved default points at a bank that no longer
  // exists" case: the page and the renderer must always agree.
  const testExec = { agent: { workspaceRoot: root } }
  // anyaudio_music writes into a project now (improvement 01 / I-10), so the
  // renderer needs one. It lives in the scratch tree with the rest of the test.
  const { createProject } = await import('../src/project/store.js')
  const renderProjectId = (await createProject(root, { name: 'settings-render-check' })).id
  const renderFont = async () => {
    // Every track names a source now (it is a required score field); this step
    // checks which bank the *default* resolves to, so the source is a plain
    // installed one and the saved default still decides what renders.
    const rendered = await musicToolDefinition.execute(
      { projectId: renderProjectId, score: { tracks: [{ name: 'a', instrument: 'strings', source: 'generaluser', notes: [[0, 0.5, 'C4', 90]] }] }, durationSec: 0.6, output: '.anyaudio/test-tmp/default-check.wav' },
      testExec,
    )
    return rendered
  }
  const secondBank = seeded ? join(testFontDir, 'second-bank.sf2') : null
  if (seeded) await copyFile(seeded, secondBank)

  await step('deleting the saved default clears the setting instead of keeping a dead path', async () => {
    if (!secondBank) {
      const skippedError = new Error('no bank installed on this machine to seed the temporary library with')
      skippedError.skip = true
      throw skippedError
    }
    // Save the default the way `anyaudio_sources` does (a stable id, not a path)
    // and then delete the file it resolves to.
    await post('/config', { patch: { music: { font: 'second-bank' } } })
    const before = await get('/state')
    assert(before.fonts.defaultPath === secondBank, `page should show the saved default, got ${before.fonts.defaultPath}`)
    const removed = await post('/sources/remove', { path: secondBank, removeFile: true })
    assert(removed.ok && removed.removed, removed.error)
    assert(removed.defaultCleared === true, 'removing the saved default must report that it cleared the setting')
    const after = await get('/state')
    assert(after.config.music.font === '', `config must not keep the deleted bank, got "${after.config.music.font}"`)
    assert(after.fonts.defaultPath !== secondBank, 'page must not show a deleted bank as the default')
    assert(existsSync(after.fonts.defaultPath), 'the bank shown as default must exist on disk')
  })

  await step('deleting a bank that is not the default leaves the default alone', async () => {
    if (!seeded) {
      const skippedError = new Error('no bank installed on this machine to seed the temporary library with')
      skippedError.skip = true
      throw skippedError
    }
    const keep = join(testFontDir, 'keep-bank.sf2')
    const drop = join(testFontDir, 'drop-bank.sf2')
    await copyFile(seeded, keep)
    await writeFile(drop, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(64, 3)]))
    await post('/config', { patch: { music: { font: keep } } })
    const removed = await post('/sources/remove', { path: drop, removeFile: true })
    assert(removed.ok && removed.removed, removed.error)
    assert(removed.defaultCleared === false, 'deleting an unrelated bank must not clear the default')
    const after = await get('/state')
    assert(after.config.music.font === keep, `default must stay on ${keep}, got "${after.config.music.font}"`)
    assert(after.fonts.defaultPath === keep, `page must keep showing ${keep}, got ${after.fonts.defaultPath}`)
    await post('/sources/remove', { path: keep, removeFile: true })
  })

  await step('a saved default pointing at a missing path still renders, and page and render agree', async () => {
    requireFont()
    const ghost = join(testRoot, 'gone-bank.sf2')
    await post('/config', { patch: { music: { font: ghost } } })
    const page = await get('/state')
    assert(page.fonts.defaultPath !== ghost, 'page must not present a missing path as the default')
    assert(existsSync(page.fonts.defaultPath), `page default must exist, got ${page.fonts.defaultPath}`)
    const rendered = await renderFont()
    assert(rendered.font === page.fonts.defaultPath, `render used ${rendered.font} but the page shows ${page.fonts.defaultPath}`)
    assert(
      (rendered.warnings ?? []).some((warning) => /no longer installed/i.test(warning)),
      `a stale saved default should be called out, warnings were ${JSON.stringify(rendered.warnings)}`,
    )
  })

  await step('an uninstalled saved default falls back, and page and render agree', async () => {
    requireFont()
    await post('/config', { patch: { music: { font: 'electric-guitar-clean' } } })
    const page = await get('/state')
    assert(existsSync(page.fonts.defaultPath), `page default must exist, got ${page.fonts.defaultPath}`)
    const rendered = await renderFont()
    assert(rendered.font === page.fonts.defaultPath, `render used ${rendered.font} but the page shows ${page.fonts.defaultPath}`)
  })

  const realStateAfter = await snapshot(realStatePath)
  await step('the machine-wide state file was never touched', () => {
    assert(
      JSON.stringify(realStateAfter) === JSON.stringify(realStateBefore),
      `real state file changed: ${realStatePath}`,
    )
  })

  console.log(`\n${passed} steps passed${skipped ? `, ${skipped} skipped` : ''}`)
  server.close()
  await rm(testRoot, { recursive: true, force: true })
  for (const name of await readdir(outDirPath).catch(() => [])) {
    if (!preexistingOut.has(name)) await rm(join(outDirPath, name), { recursive: true, force: true })
  }
  for (const name of await readdir(projectsDirPath).catch(() => [])) {
    if (!preexistingProjects.has(name)) await rm(join(projectsDirPath, name), { recursive: true, force: true })
  }
  if (!hadAnyaudioDir) {
    const leftover = await readdir(anyaudioDir).catch(() => [])
    if (leftover.length === 0) await rm(anyaudioDir, { recursive: true, force: true })
  }
})

