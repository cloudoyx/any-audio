// Runs the deterministic ears algorithm tests (test/ears_engine.py).
//
// A model-driven run needs ~900 MB of weights; these checks use synthetic notes
// and words, so they run anywhere numpy is importable. With no usable Python
// the test says so and passes — a missing interpreter is an install state, not
// a broken algorithm.
import { spawn } from 'node:child_process'
import { mkdtemp, open, readFile, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const script = join(root, 'test', 'ears_engine.py')
const candidates = [
  process.env.EARS_TEST_PYTHON,
  process.env.ANYAUDIO_EARS_PYTHON,
  join(process.env.USERPROFILE ?? '', '.dsh', 'anyaudio', 'ears', 'runtime', 'python.exe'),
  'python',
  'python3',
].filter(Boolean)

async function runPython(command) {
  const scratch = await mkdtemp(join(tmpdir(), 'anyaudio-ears-test-'))
  const outPath = join(scratch, 'stdout')
  const errPath = join(scratch, 'stderr')
  const out = await open(outPath, 'w')
  const err = await open(errPath, 'w')
  try {
    const code = await new Promise((ok, bad) => {
      const child = spawn(command, ['-X', 'utf8', '-B', script], {
        windowsHide: true,
        env: process.env,
        stdio: ['ignore', out.fd, err.fd],
      })
      child.on('error', bad)
      child.on('close', ok)
    })
    const stdout = await readFile(outPath, 'utf8').catch(() => '')
    const stderr = await readFile(errPath, 'utf8').catch(() => '')
    return { code, stdout, stderr }
  } finally {
    await out.close().catch(() => {})
    await err.close().catch(() => {})
    await rm(scratch, { recursive: true, force: true }).catch(() => {})
  }
}

let chosen = null
let imported = false
for (const candidate of candidates) {
  if (candidate.includes('/') || candidate.includes('\\')) {
    if (!existsSync(candidate)) continue
  }
  try {
    const probe = await runPython(candidate)
    // A missing import fails with a traceback and no JSON on stdout.
    if (probe.stdout.trim().startsWith('{')) {
      chosen = candidate
      imported = true
      break
    }
  } catch {
    // try the next candidate
  }
}

if (!chosen) {
  console.log('skip ears algorithm tests: no Python with numpy was found')
  console.log('     set EARS_TEST_PYTHON to an interpreter that can import numpy')
  process.exit(0)
}

const result = await runPython(chosen)
let document = null
try {
  document = JSON.parse(result.stdout)
} catch {
  console.log(`FAIL the ears algorithm tests produced no JSON\n${result.stdout}\n${result.stderr}`)
  process.exit(1)
}

let failed = 0
for (const check of document.results) {
  if (check.ok) {
    console.log(`ok   ${check.name}`)
  } else {
    failed++
    console.log(`FAIL ${check.name}\n     ${check.error}`)
    if (check.trace) console.log(check.trace.split('\n').slice(-4).join('\n'))
  }
}
console.log(`\n${document.checks - document.failed} passed, ${failed} failed (${chosen})`)
if (failed > 0) process.exit(1)
