// Stands in for engine/ears_worker.py in the transport test: reads the job,
// writes a result next to it. No audio, no models.
import { readFile, writeFile } from 'node:fs/promises'

const index = process.argv.indexOf('--request')
if (process.argv.includes('--check')) {
  console.log(JSON.stringify({ ok: true, python: 'fake', modules: {} }))
  process.exit(0)
}
if (index === -1) {
  console.error('no --request')
  process.exit(2)
}
const requestPath = process.argv[index + 1]
const job = JSON.parse(await readFile(requestPath, 'utf8'))
const result = {
  ok: true,
  input: job.input,
  outDir: job.outDir,
  tasks: job.tasks,
  products: { words: `${job.outDir}/words.json` },
  language: job.language,
  wordCount: 3,
  seconds: 0.1,
}
if (job.fail === true) {
  await writeFile(job.resultPath, JSON.stringify({ ok: false, code: 'TASK_FAILED', error: 'fake failure' }))
  process.exit(1)
}
if (job.silent === true) process.exit(0)
await writeFile(job.resultPath, JSON.stringify(result))
console.log(JSON.stringify({ ok: true }))
