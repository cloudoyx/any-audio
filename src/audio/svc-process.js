import { join, relative } from 'node:path'
import { sha256File } from './singing-install.js'
import { createSingingProcess } from './singing-process.js'
import { svcEnv, svcRoot, svcWorker } from './svc-install.js'

let current
let queue = Promise.resolve()
function exclusive(fn) {
  const result = queue.then(fn, fn)
  queue = result.catch(() => {})
  return result
}
export function stopSvc() {
  return exclusive(async () => {
    await current?.worker.stop()
    current = null
  })
}

export function convertVocal({ runtime, device, voice, settings, input, out }) {
  return exclusive(async () => {
    if (!runtime) throw Error('请在唱歌设置中安装歌声转换环境')
    const { python, cwd } = runtime
    const folder = join(svcRoot(), 'voices', voice.id)
    const model = join(folder, 'voice.pth')
    const index = join(folder, 'voice.index')
    if (!/^[a-f0-9]{64}$/.test(voice.id) || await sha256File(model) !== voice.id ||
        (voice.index && await sha256File(index) !== voice.index)) {
      throw Error('声线文件已改变，请重新导入')
    }
    if (!current || current.python !== python || current.device !== device) {
      await current?.worker.stop()
      const worker = createSingingProcess({ command: python, args: ['-I', svcWorker, 'serve', device],
        cwd, env: svcEnv(cwd), conversion: true, device, singTimeoutMs: 30 * 60 * 1000 })
      current = { python, device, worker }
    }
    // FAISS on Windows does not reliably accept non-ASCII absolute paths.
    return current.worker.sing({ input, out, model, index: voice.index ? relative(cwd, index) : '', settings })
  })
}
