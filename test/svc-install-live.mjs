// Opt-in smoke test, deliberately separate from normal storage. Local cache
// arguments are untrusted and still pass the installer's pinned digests.
import { copyFile, mkdir, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
import { setStorageRoot } from '../src/storage.js'
import { defaultManifest } from '../src/audio/singing-install.js'
import { svcRoot, manageSvc, svcStatus } from '../src/audio/svc-install.js'

setStorageRoot(resolve('output/换声 验收'))
const cache = join(svcRoot(), 'downloads')
await mkdir(cache, { recursive: true })
const files = [defaultManifest().runtime.file, 'Applio-3.7.2.zip', 'config.json', 'rmvpe.pt','pytorch_model.bin',
  'torch-2.11.0+cu128-cp312-cp312-win_amd64.whl','torchaudio-2.11.0+cu128-cp312-cp312-win_amd64.whl']
for (const dir of process.argv.slice(2)) {
  for (const file of await readdir(dir)) {
    if (files.includes(file)) await copyFile(join(dir, file), join(cache, file))
  }
}
const ctx = { onProgress: e => { if (e.message) console.log(e.message) } }
await manageSvc({ action: 'install', accelerator: process.env.TEST_SVC_DEVICE || 'cpu' }, ctx)
assert.equal((await svcStatus()).installed, true)
console.log('SVC runtime installed')
