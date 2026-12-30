import { existsSync } from 'node:fs'
import { Readable } from 'node:stream'
import { resolveProxy, createFetch } from './ears-net.js'
import { mkdir, rename, rm, readFile, mkdtemp, copyFile, readdir, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { storagePath } from '../storage.js'
import { atomicWriteJson } from '../project/store.js'
import { defaultManifest, defaultExtract, sha256File, ensureStagedArtifact, runProcess } from './singing-install.js'

export const svcRoot = () => resolve(storagePath('svc'))
export const svcWorker = fileURLToPath(new URL('../../engine/svc.py', import.meta.url))
const release = '3.7.2'
const sweetSource = 'https://github.com/HermitST/dafeiyu-rvc/releases/download/v1.0.0/dafeiyu-rvc-singing-v1.zip'
const softSource = 'https://www.modelscope.cn/models/Esmerubphire/FeiyuVoice-RVC'
const official = [
  { id: 'sweet', name: '大肥鱼·清甜', description: '年轻清亮 · 尹紫鹭幻想社演唱版 v1',
    terms: 'CC BY-NC 4.0，署名、非商业，说明改动。展示音频另计。', url: 'https://github.com/HermitST/dafeiyu-rvc', size: '148 MB',
    defaults: { retrieval: 0.25, dynamics: 0.5 },
    model: '2233553f3040b07e8f850495bca0c11feaa0cbdf7e874d755786e94a5151b1a1',
    index: '4b5e4d54b606eaec2575c227b3367398a3c2ea849d4b54cbb482b201b2851741' },
  { id: 'soft', name: '大肥鱼·软萌', description: '轻柔少女感 · Esmerubphire 肥鱼 v2，星落落_oi 素材',
    terms: '按作者声明使用，未授予统一开源或商用许可。搭配同项目 v1 索引。', url: softSource, size: '87 MB',
    defaults: { retrieval: 0.3, dynamics: 1 },
    model: '53a0b3aa0482a327e01281a91566a3ffc04ca8dd8c9b1d2d82b4927cfb981445',
    index: '3821de84cf7ad3e2be40475ee06c261da03be25b0583e571f568da2658a0732a' },
]
const resources = [
  ['predictors/rmvpe.pt','6d62215f4306e3ca278246188607209f09af3dc77ed4232efdd069798c4ec193'],
  ['embedders/contentvec/config.json','2ddde063b795d38d9051a7215a092fecf4cfe148b54251e38de51d88d356898b'],
  ['embedders/contentvec/pytorch_model.bin','d8dd400e054ddf4e6be75dab5a2549db748cc99e756a097c496c099f65a4854e'],
]
const active = () => join(svcRoot(), 'active.json')
const voicesDir = () => join(svcRoot(), 'voices')
const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
const deviceNames = ['auto', 'cpu', 'cuda']

export function runtimePaths(dir) {
  return { python: join(dir, 'python', 'python.exe'), cwd: join(dir, 'Applio-' + release) }
}

export function svcEnv(dir) {
  const cache = join(svcRoot(), 'cache')
  return { ...process.env, PYTHONNOUSERSITE: '1', PYTHONUTF8: '1', HF_HUB_OFFLINE: '1',
    APPLIO_CONFIG_FILE: join(dir, 'preferences.json'), APPLIO_CONFIG_DIR: dir,
    APPLIO_LOGS_DIR: join(dir, 'logs'), HF_HOME: join(cache, 'hf'), TORCH_HOME: join(cache, 'torch'),
    MPLCONFIGDIR: join(cache, 'plot'), NUMBA_CACHE_DIR: join(cache, 'numba'), PIP_CACHE_DIR: join(cache, 'pip') }
}

export async function svcStatus() {
  const info = existsSync(active()) ? await readJson(active()) : {}
  const runtime = /^runtime-[a-f0-9-]+$/.test(info.dir) ? runtimePaths(join(svcRoot(), info.dir)) : null
  const installed = !!runtime && [runtime.python, join(runtime.cwd,'rvc/infer/infer.py'),
    ...resources.map(([path]) => join(runtime.cwd,'rvc/models',path))].every(existsSync)
  const voices = []
  for (const id of existsSync(voicesDir()) ? await readdir(voicesDir()) : []) {
    if (!/^[a-f0-9]{64}$/.test(id)) continue
    const dir = join(voicesDir(), id)
    const meta = await readJson(join(dir, 'voice.json')).catch(() => null)
    if (!meta || meta.id !== id) continue
    const available = existsSync(join(dir, 'voice.pth')) && (!meta.index || existsSync(join(dir, 'voice.index')))
    voices.push({ ...meta, available })
  }
  return { installed, release, voices, recommended: official, device: info.device ?? 'auto',
    accelerator: info.accelerator, runtime: installed ? runtime : null, downloads: join(svcRoot(), 'downloads') }
}

function localFile(path, ext) {
  if (typeof path !== 'string' || !isAbsolute(path) || !path.toLowerCase().endsWith(ext) ||
      /^(?:\\\\|\/\/)/.test(path)) throw Error('请选择本机的 ' + ext + ' 文件')
  return path
}

async function stage(spec, ctx) {
  const dest = join(svcRoot(), 'downloads', spec.file)
  const request = createFetch(await resolveProxy())
  const fetchImpl = async (url, init) => {
    const timeout = AbortSignal.timeout(180000)
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout
    const res = await request(url, { ...init, signal })
    return res.body instanceof Readable ? { ...res, body: Readable.toWeb(res.body) } : res
  }
  await ensureStagedArtifact(spec, dest, { ...ctx, fetchImpl, phase: 'svc' })
  return dest
}

async function installVoice(body, ctx, scratch) {
  const preset = official.find(v => v.id === body.voice)
  let model, index
  if (preset?.id === 'sweet') {
    const sha256 = 'fef3aaaa9f1c7c0f753662e3baf03a56bc50f5aadc565a69396178985925b8e6'
    const zip = body.file ? localFile(body.file, '.zip') : await stage({
      file: basename(sweetSource), sha256, urls: [sweetSource] }, ctx)
    if (await sha256File(zip) !== sha256) throw Error('请使用尹紫鹭演唱版 v1 原始压缩包')
    await defaultExtract(zip, scratch, ctx)
    model = join(scratch, 'dafeiyu-singing-rvc-v1.pth')
    index = join(scratch, 'dafeiyu-singing-rvc-v1.index')
  } else if (preset?.id === 'soft') {
    const get = (file, sha256) => stage({ file, sha256, urls: [
      softSource + '/resolve/master/' + file, 'https://huggingface.co/Esmerubphire/FeiyuVoice-RVC/resolve/main/' + file,
    ] }, ctx)
    model = await get('FeiyuVoice-RVC-v2.pth', preset.model)
    index = await get('FeiyuVoice-RVC-v1.index', preset.index)
  } else {
    if (body.voice !== 'custom' || body.trusted !== true) throw Error('请确认自定义模型及索引来自可信来源')
    model = localFile(body.file, '.pth')
    if (/^[GD]_/i.test(basename(model))) throw Error('训练中间文件无法用于换声，请导入导出的成品声线')
    index = body.index ? localFile(body.index, '.index') : null
  }
  const name = preset?.name ?? String(body.name ?? '').trim().slice(0, 60)
  if (!name) throw Error('请填写声线名称')
  const dir = join(scratch, 'voice')
  await mkdir(dir)
  const copy = async (src, file, limit) => {
    const info = await stat(src)
    if (!info.isFile() || info.size < 64 || info.size > limit) throw Error('声线文件大小异常')
    await copyFile(src, join(dir, file))
    return sha256File(join(dir, file))
  }
  const id = await copy(model, 'voice.pth', 512 * 1024 ** 2)
  const hash = index ? await copy(index, 'voice.index', 4 * 1024 ** 3) : null
  if (preset && (id !== preset.model || hash !== preset.index)) throw Error('声线与发布版本不匹配')
  const target = join(voicesDir(), id)
  if (existsSync(target)) throw Error('已导入相同声线，请先移除旧记录再更换配套索引')
  if (!preset) {
    const { runtime } = await svcStatus()
    if (!runtime) throw Error('请先安装换声环境以检查自定义声线')
    await runProcess(runtime.python, ['-I', svcWorker, 'validate', dir], {
      cwd: runtime.cwd, env: svcEnv(runtime.cwd), signal: ctx.signal,
    })
  }
  await atomicWriteJson(join(dir, 'voice.json'), { id, name, index: hash, preset: preset?.id,
    defaults: preset?.defaults ?? { retrieval: hash ? 0.3 : 0, dynamics: 1 } })
  await mkdir(voicesDir(), { recursive: true })
  ctx.signal?.throwIfAborted()
  await rename(dir, target)
}

async function installRuntime({ accelerator = 'cpu' }, ctx) {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw Error('当前换声环境安装支持 Windows x64')
  if (!['cpu','cuda'].includes(accelerator)) throw Error('请选择 CPU 或 NVIDIA 版本')
  const dir = 'runtime-' + randomUUID()
  const target = join(svcRoot(), dir)
  const { python, cwd } = runtimePaths(target)
  const note = message => ctx.onProgress?.({ message })
  const env = svcEnv(cwd)
  const run = args => runProcess(python, ['-I', '-X', 'utf8', ...args], { cwd, env, signal: ctx.signal,
    onLine: line => note(line.slice(-180)) })
  try {
    const archive = await stage(defaultManifest().runtime, ctx)
    await defaultExtract(archive, target, ctx)
    const source = await stage({ file: 'Applio-3.7.2.zip',
      urls: ['https://codeload.github.com/IAHispano/Applio/zip/refs/tags/3.7.2'],
      sha256: '384055ae8a009decf2552502628af95088717439436bddcb204e7c7d7c6267c2' }, ctx)
    await defaultExtract(source, target, ctx)
    for (const [path, sha256] of resources) {
      const file = basename(path)
      const src = await stage({ file, sha256, urls: ['https://huggingface.co','https://hf-mirror.com']
        .map(host => host + '/IAHispano/Applio/resolve/main/Resources/' + path) }, ctx)
      const dest = join(cwd, 'rvc/models', path)
      await mkdir(join(dest, '..'), { recursive: true })
      await copyFile(src, dest)
    }
    note('安装计算组件 · ' + accelerator)
    const pip = ['-m','pip','install','--disable-pip-version-check','--no-input']
    const flavor = accelerator === 'cuda' ? 'cu128' : 'cpu'
    const wheels = ['torch','torchaudio'].map(name => name + '-2.11.0+' + flavor + '-cp312-cp312-win_amd64.whl')
    const local = wheels.map(name => join(svcRoot(), 'downloads', name))
    const hashes = ['7c78215c3af4f62e63f2b2e360f1722fc719b0853c7ac22666483d9810613a4c',
      'e0203d44b6dcf4c59f2ce38f997616e663b2a23a9e0b20ebb90ea0c787b5e86a']
    const verified = flavor === 'cu128' && local.every(existsSync) &&
      (await Promise.all(local.map(sha256File))).every((hash, i) => hash === hashes[i])
    await run([...pip, ...(verified ? local : ['--index-url', 'https://download.pytorch.org/whl/' + flavor,
      'torch==2.11.0+' + flavor, 'torchaudio==2.11.0+' + flavor])])
    note('安装音频分析和转换组件')
    const deps = ['numpy==2.4.6','scipy==1.18.0','faiss-cpu==1.14.3','librosa==0.11.0',
      'soundfile==0.14.0','soxr==1.1.0','transformers==5.13.1','einops==0.8.2','torchcrepe==0.0.24',
      'torchfcpe==0.0.4','stftpitchshift==2.0','onnxruntime==1.22.0','requests','psutil','beautifulsoup4']
    await run([...pip, '--index-url', 'https://pypi.tuna.tsinghua.edu.cn/simple/', ...deps]).catch(e => {
      if (ctx.signal?.aborted) throw e
      return run([...pip, ...deps])
    })
    note('检查转换引擎')
    await run([svcWorker, 'check', accelerator])
    const old = existsSync(active()) ? await readJson(active()) : null
    ctx.signal?.throwIfAborted()
    await atomicWriteJson(active(), { dir, accelerator, device: 'auto' })
    if (old && /^runtime-[a-f0-9-]+$/.test(old.dir)) await rm(join(svcRoot(), old.dir), { recursive:true, force:true }).catch(() => {})
  } catch (e) {
    await rm(target, { recursive:true, force:true }).catch(() => {})
    throw e
  }
}

// One host job owns both phases. A closed guide cannot drop the second
// phase, and a retry after a voice download failure reuses the runtime.
export async function setupSvc(body, ctx = {}, { status = svcStatus, manage = manageSvc } = {}) {
  const preset = official.find(item => item.id === body.voice)
  if (body.voice && !preset) throw Error('请选择推荐声线')
  const current = await status()
  const local = preset && current.voices.find(item => item.id === preset.model)
  if (local && !local.available) throw Error('声线文件缺失，请到设置中移除旧记录再安装。')
  if (!current.installed) {
    if (!['cpu','cuda'].includes(body.accelerator)) throw Error('请选择 CPU 或 NVIDIA 版本')
    await manage({ action:'install', accelerator:body.accelerator }, ctx)
  }
  if (preset && !local) {
    ctx.signal?.throwIfAborted()
    ctx.onProgress?.({ message:'安装声线 · ' + preset.name, received:0, total:0 })
    await manage({ action:'voice', voice:preset.id }, ctx)
  }
}

export async function manageSvc(body, ctx = {}) {
  ctx.signal?.throwIfAborted()
  if (body.action === 'setup') return setupSvc(body, ctx)
  const root = svcRoot()
  await mkdir(join(root,'downloads'), { recursive:true })
  if (body.action === 'install') return installRuntime(body, ctx)
  if (body.action === 'voice') {
    const temp = await mkdtemp(join(root, 'import-'))
    try { return await installVoice(body, ctx, temp) }
    finally { await rm(temp, { recursive:true, force:true }) }
  }
  if (body.action === 'remove' && /^[a-f0-9]{64}$/.test(body.id)) {
    return rm(join(voicesDir(), body.id), { recursive:true, force:true })
  }
  if (!existsSync(active())) throw Error('尚未安装歌声转换环境，请先安装')
  const info = await readJson(active())
  if (body.action === 'device' && deviceNames.includes(body.device)) {
    if (body.device === 'cuda' && info.accelerator !== 'cuda') throw Error('请先安装显卡版换声环境')
    return atomicWriteJson(active(), { ...info, device: body.device })
  }
  if (body.action === 'uninstall' && /^runtime-[a-f0-9-]+$/.test(info.dir)) {
    await rm(join(root, info.dir), { recursive:true, force:true })
    await rm(active(), { force:true })
    await rm(join(root,'cache'), { recursive:true, force:true })
    await rm(join(root,'downloads'), { recursive:true, force:true })
    return
  }
  throw Error('无效的换声管理操作')
}
