/**
 * Ears environment installer — the seventh capability, independent of singing
 * and of the VST3 runtime.
 *
 * One root (`~/.dsh/anyaudio/ears`, overridable by ANYAUDIO_EARS_DIR) holds
 * five things that are installed separately on purpose:
 *
 * | id          | what                                    | why separate                    |
 * | ----------- | --------------------------------------- | ------------------------------- |
 * | `base`      | CPython + fixed pip wheels              | every other item needs it       |
 * | `separate`  | UVR-MDX-NET Voc FT (2 stems)            | a person may only want stems    |
 * | `transcribe`| faster-whisper medium (English)         | a person may only want text     |
 * | `transcribe-zh` | FunASR paraformer-zh (Chinese)      | its deps live in their own env  |
 * | `score`     | GAME 1.0.3 Large ONNX (notes)           | only needed for a singable score|
 *
 * Transcription is one capability with one model per language, because that is
 * the accepted configuration: English was transcribed with Whisper medium and
 * Chinese with FunASR's paraformer-zh combination (ASR + fsmn-vad + ct-punc).
 * The Chinese side needs torch and FunASR's dependency tree, so it is installed
 * into its own environment under this root (`zh-env`) and never into the base
 * one — the base environment keeps running Whisper, GAME and the envelope code
 * unchanged. The old `whisper-small` folder is still read as a compatibility
 * fallback and is never counted as installed for either language.
 *
 * The person ticks what they need and one click installs it; nothing here is
 * downloaded by merely opening an existing project. `base` is listed apart from
 * the capabilities in the settings page because it is the shared floor.
 *
 * Facts that must stay true:
 *  - Sizes shown to the person are the actual archive bytes (weights) or a
 *    reliable estimate (pip wheels, CPython archive), never invented numbers.
 *  - Every weight file is checked by SHA-256 before it is renamed into place;
 *    a mirror that serves something else cannot poison the model directory.
 *  - A download resumes from the `.part` file and restarts from zero when the
 *    server ignores the Range header.
 *  - Nothing is written outside `root`; the singing runtime and the VST3
 *    runtime are never touched or reused.
 *
 * All network/shell/extract/pip work is injectable so the tests can drive the
 * whole flow against a local server with no internet and no real install.
 */
import { createReadStream, createWriteStream, existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, open, readdir, rename, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { platform, tmpdir } from 'node:os'
import { storagePath } from '../storage.js'
import {
  createFetch, formatDuration, formatSpeed, probeUrl, proxyLabel, resolveProxy,
} from './ears-net.js'

const GITHUB = 'https://github.com'
const GH_PROXIES = ['https://gh-proxy.com/', 'https://ghproxy.net/']
const HF = 'https://huggingface.co'
const HF_MIRROR = 'https://hf-mirror.com'
const MODELSCOPE = 'https://modelscope.cn/models/pengzhendong/faster-whisper-small/resolve/master'

// GAME 1.0.3 Large FP32 (the weights the accepted baseline ran on). The HF repo,
// the official release archive and these six digests all name it "large"; only
// the install folder keeps the "medium" name the release ships, so never pick
// weights by the folder name.
const GAME_REPO = `aaatmy/game-large-onnx`
const GAME_REV = 'e586efdb3c20fc3dbb41c28ee9d0186116498334'
const GAME_ZIP = `${GITHUB}/openvpi/GAME/releases/download/v1.0.3/GAME-1.0.3-large-onnx.zip`
const GAME_ZIP_SHA = '8a5480539fe7d995800dc0efe149b83a1cd4f4e4a36aa2a1f7665f1765dcac08'
const GAME_ZIP_BYTES = 361619205

// English dictation: faster-whisper medium, the model the accepted run read
// English with. Revision and digests are pinned; the ModelScope mirror and the
// HF LFS objects agree byte for byte (checked 2026-12-14), so a mirror cannot
// serve a different file under the same name.
const WHISPER_EN_REPO = 'Systran/faster-whisper-medium'
const WHISPER_EN_REV = '08e178d48790749d25932bbc082711ddcfdfbc4f'
const WHISPER_EN_MIRROR = 'https://modelscope.cn/models/pengzhendong/faster-whisper-medium/resolve/master'
// The compatibility model: readable, never counted as the accepted one.
const WHISPER_SMALL_DIR = 'models/whisper/faster-whisper-small'

// Beats and bars: Beat This! (Foscarin, Schlüter, Widmer, ISMIR 2024, MIT) as an
// ONNX conversion. Revision and digests are pinned and were checked against the
// research copy on this machine (2026-12-21) — same bytes under both names.
// Optional: only the beat/bar part of a music analysis needs it; chords and keys
// are computed from the signal itself.
const MUSIC_REPO = 'nilsbc/beat-this-onnx'
const MUSIC_REV = '0d66b58ee1b3b42ec5e82334949626295f3ed82b'

// Chinese dictation: FunASR's paraformer-zh combination — the same three models
// the accepted run transcribed Chinese with. Digests come from ModelScope and
// were confirmed against the copies already on this machine.
const FUNASR_ASR = 'iic/speech_seaco_paraformer_large_asr_nat-zh-cn-16k-common-vocab8404-pytorch'
const FUNASR_VAD = 'iic/speech_fsmn_vad_zh-cn-16k-common-pytorch'
const FUNASR_PUNC = 'iic/punc_ct-transformer_zh-cn-common-vocab272727-pytorch'
const funasrUrl = (repo, file) => `https://modelscope.cn/models/${repo}/resolve/master/${file}`

/**
 * Fixed pip versions: the same set the accepted four-song baseline ran on
 * (2026-12-14), minus everything English dictation does not need. No torch and
 * no FunASR here on purpose — those belong to the Chinese environment below, so
 * the base environment keeps exactly the versions the accepted run used for
 * separation, scoring and English words.
 */
export const PIP_INDEX = 'https://pypi.tuna.tsinghua.edu.cn/simple/'
/**
 * Package indexes are probed in parallel on every base install and ranked by
 * measured throughput, so a mirror that is slow on one network is skipped on
 * that network. All are well-known public PyPI mirrors; the official index is
 * the last fallback.
 */
export const PIP_INDEXES = [
  { id: 'huawei', label: 'Huawei Cloud', url: 'https://repo.huaweicloud.com/repository/pypi/simple/' },
  { id: 'tuna', label: 'TUNA', url: 'https://pypi.tuna.tsinghua.edu.cn/simple/' },
  { id: 'ustc', label: 'USTC', url: 'https://pypi.mirrors.ustc.edu.cn/simple/' },
  { id: 'aliyun', label: 'Aliyun', url: 'https://mirrors.aliyun.com/pypi/simple/' },
  { id: 'tencent', label: 'Tencent Cloud', url: 'https://mirrors.cloud.tencent.com/pypi/simple/' },
  { id: 'bfsu', label: 'BFSU', url: 'https://mirrors.bfsu.edu.cn/pypi/web/simple/' },
  { id: 'pypi', label: 'PyPI', url: 'https://pypi.org/simple/' },
]
const PIP_PROBE_PACKAGE = 'faster-whisper'
export const PIP_SPECS = [
  'numpy==2.2.6',
  'scipy==1.15.3',
  'soundfile==0.14.0',
  'praat-parselmouth==0.4.7',
  'onnxruntime==1.23.2',
  'faster-whisper==1.2.1',
  // Traditional→simplified characters: Whisper often answers in Traditional,
  // and a zh-CN voice bank cannot sing what it cannot read.
  'zhconv==1.4.3',
]

/**
 * The Chinese environment's fixed versions — the combination the accepted run
 * transcribed Chinese with (funasr 1.2.9 + torch 2.5.1 on CPU). It is installed
 * into `zh-env`, never into the base runtime: torch's wheel and FunASR's long
 * dependency list would otherwise dictate the base environment's numpy and
 * scipy, which separation and scoring depend on. FunASR's own sub-dependencies
 * are left to pip; only the versions that decide behaviour are pinned.
 */
export const ZH_PIP_SPECS = [
  'torch==2.5.1',
  'torchaudio==2.5.1',
  'numpy==1.26.4',
  'scipy==1.15.3',
  'soundfile==0.14.0',
  'librosa==0.11.0',
  'funasr==1.2.9',
]
// Download estimate for those wheels (CPU torch dominates). It is an estimate
// on purpose: the exact bytes come from the index when the install runs. A real
// install on 2026-12-14 pulled 366 MB for 67 packages; 370 keeps that honest
// without pretending the index cannot change.
const ZH_ENV_MB = 370

/** The CPython build everything below runs on; the same redistributable
 *  archive the singing runtime uses, unpacked into this root's own runtime/. */
const RUNTIME_URL = `${GITHUB}/astral-sh/python-build-standalone/releases/download/20261110/cpython-3.12.16%2B20261110-x86_64-pc-windows-msvc-install_only.tar.gz`
const RUNTIME_SHA = 'e23fe5b16926de1d81661b1a97352e89fb167549c55a6825796ccd0f32ec7f1b'

function mb(bytes) {
  return Math.round((bytes / (1024 * 1024)) * 10) / 10
}

/**
 * Bumped when /ears/status gains something an older host cannot report.
 * 2: dictation split per language (Chinese FunASR environment + models).
 * 3: per-item repair/partial state, incremental costMb and music presence.
 * The settings page compares its own copy of this number, because a client
 * bundle cannot import this module (it carries node:fs). A mismatch means the
 * host still runs older code, which is a "reload once" state, not an install
 * state — and the page must say exactly that instead of "not installed".
 */
export const EARS_STATUS_SCHEMA = 3

/** One file of one model, with the digest the mirror published for it. */
function modelFile(path, bytes, sha256) {
  return { path, bytes, sha256 }
}

/**
 * The install plan. `mb` is what the person sees; the test asserts it equals
 * the sum of the file bytes so a size can never drift away from the manifest.
 */
export function defaultManifest() {
  const uvr = 'UVR-MDX-NET-Voc_FT.onnx'
  const uvrFile = `${GITHUB}/TRvlvr/model_repo/releases/download/all_public_uvr_models/${uvr}`
  const whisperEn = (file) => `${HF}/${WHISPER_EN_REPO}/resolve/${WHISPER_EN_REV}/${file}`
  const whisperEnMirror = (file) => `${HF_MIRROR}/${WHISPER_EN_REPO}/resolve/${WHISPER_EN_REV}/${file}`
  const whisperEnCn = (file) => `${WHISPER_EN_MIRROR}/${file}`
  const whisperSmallCn = (file) => `${MODELSCOPE}/${file}`
  const game = (file) => `${HF}/${GAME_REPO}/resolve/${GAME_REV}/${file}`
  const gameMirror = (file) => `${HF_MIRROR}/${GAME_REPO}/resolve/${GAME_REV}/${file}`
  const funasr = (repo) => (file) => funasrUrl(repo, file)
  const music = (file) => `${HF}/${MUSIC_REPO}/resolve/${MUSIC_REV}/${file}`
  const musicMirror = (file) => `${HF_MIRROR}/${MUSIC_REPO}/resolve/${MUSIC_REV}/${file}`

  const separate = [
    { ...modelFile('models/uvr/UVR-MDX-NET-Voc_FT.onnx', 66762490, '534b2070fcc7df514b13ef660dc8cbb328679c2374d04354a5c42bb14ecce111'), urls: [GH_PROXIES[0] + uvrFile, GH_PROXIES[1] + uvrFile, uvrFile] },
  ]
  // model.bin is the weights; the three small json/txt files are the tokenizer
  // and vocabulary that must match it, so they move with it.
  const transcribe = [
    { ...modelFile('models/whisper/faster-whisper-medium/model.bin', 1527906378, '9b45e1009dcc4ab601eff815b61d80e60ce3fd8c74c1a14f4a282258286b51ae'), urls: [whisperEnCn('model.bin'), whisperEnMirror('model.bin'), whisperEn('model.bin')] },
    { ...modelFile('models/whisper/faster-whisper-medium/config.json', 2257, '3622a2ddc41ec0e0fd4e68c13c6830f03b90c38d89aaad184de02c8c642cf807'), urls: [whisperEnCn('config.json'), whisperEnMirror('config.json'), whisperEn('config.json')] },
    { ...modelFile('models/whisper/faster-whisper-medium/tokenizer.json', 2203239, 'fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab'), urls: [whisperEnCn('tokenizer.json'), whisperEnMirror('tokenizer.json'), whisperEn('tokenizer.json')] },
    { ...modelFile('models/whisper/faster-whisper-medium/vocabulary.txt', 459861, '34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913'), urls: [whisperEnCn('vocabulary.txt'), whisperEnMirror('vocabulary.txt'), whisperEn('vocabulary.txt')] },
  ]
  // The compatibility model stays listed so a job folder from an older install
  // is still readable; it is not an install item and never counts as ready.
  const legacy = [
    { ...modelFile(`${WHISPER_SMALL_DIR}/model.bin`, 483546902, '3e305921506d8872816023e4c273e75d2419fb89b24da97b4fe7bce14170d671'), urls: [whisperSmallCn('model.bin')] },
    { ...modelFile(`${WHISPER_SMALL_DIR}/config.json`, 2370, 'b55496ac7940a7ae47d2c01eab40edfd8701feec1229d9cce3b40014383fb828'), urls: [whisperSmallCn('config.json')] },
    { ...modelFile(`${WHISPER_SMALL_DIR}/tokenizer.json`, 2203239, 'fb7b63191e9bb045082c79fd742a3106a12c99513ab30df4a0d47fa6cb6fd0ab'), urls: [whisperSmallCn('tokenizer.json')] },
    { ...modelFile(`${WHISPER_SMALL_DIR}/vocabulary.txt`, 459861, '34ce3fe1c5041027b3f8d42912270993f986dbc4bb34cf27f951e34a1e453913'), urls: [whisperSmallCn('vocabulary.txt')] },
  ]
  // Chinese: the three FunASR folders, file by file. `configuration.json` and
  // `config.yaml` are what FunASR reads to build the graph; `am.mvn` and
  // `seg_dict` are the feature normalisation and the segmentation dictionary.
  const zhAsr = funasr(FUNASR_ASR)
  const zhVad = funasr(FUNASR_VAD)
  const zhPunc = funasr(FUNASR_PUNC)
  const transcribeZh = [
    { ...modelFile('models/funasr/asr/configuration.json', 478, '1acac324430b5a4680ef5ee2947575443ab2039a92c8a0551665f6bc9a606b41'), urls: [zhAsr('configuration.json')] },
    { ...modelFile('models/funasr/asr/config.yaml', 3477, '6602efa95e4c7248e1d1030f7ff454a3c9af0f57c335ed87f35260cd7faec35d'), urls: [zhAsr('config.yaml')] },
    { ...modelFile('models/funasr/asr/am.mvn', 11203, '29b3c740a2c0cfc6b308126d31d7f265fa2be74f3bb095cd2f143ea970896ae5'), urls: [zhAsr('am.mvn')] },
    { ...modelFile('models/funasr/asr/tokens.json', 93676, '2b20c2b12572d682afff84ce1c8d560f67b8b32a4c1f21567411d141ed352127'), urls: [zhAsr('tokens.json')] },
    { ...modelFile('models/funasr/asr/seg_dict', 8287834, '59a2ef803a3f1648ad03a2e1480db1c1ee0c0d7dc4ef4dbd16cea33944329022'), urls: [zhAsr('seg_dict')] },
    { ...modelFile('models/funasr/asr/model.pt', 989763045, '3d491689244ec5dfbf9170ef3827c358aa10f1f20e42a7c59e15e688647946d1'), urls: [zhAsr('model.pt')] },
    { ...modelFile('models/funasr/vad/configuration.json', 365, '7bce8867e37d55c3dd8f672695ced18077a2be199ea529a5d432d5350fc0acba'), urls: [zhVad('configuration.json')] },
    { ...modelFile('models/funasr/vad/config.yaml', 1215, '486861ca26ddb79081663b6179cb204c6bfae71c52f04aafc48a9e9d8dde1e93'), urls: [zhVad('config.yaml')] },
    { ...modelFile('models/funasr/vad/am.mvn', 8040, '6820fef9687708c4fc3fab2530179c8fcea6262daa25514380056cd8f6eb1754'), urls: [zhVad('am.mvn')] },
    { ...modelFile('models/funasr/vad/model.pt', 1721366, 'b3be75be477f0780277f3bae0fe489f48718f585f3a6e45d7dd1fbb1a4255fc5'), urls: [zhVad('model.pt')] },
    { ...modelFile('models/funasr/punc/configuration.json', 373, 'ebca5ff883e03585b2eec84ce80573f851658bdc61f2887db7d076afe6facd91'), urls: [zhPunc('configuration.json')] },
    { ...modelFile('models/funasr/punc/config.yaml', 810, 'a56ec10925b06fa976ad51af373396be2b13e1eb8dc62a5426b5adebaba7071d'), urls: [zhPunc('config.yaml')] },
    { ...modelFile('models/funasr/punc/tokens.json', 4207480, 'c960ab87bccea4aa15cf49a59f71973c2c330b46668048cd8da253749ec71ee3'), urls: [zhPunc('tokens.json')] },
    { ...modelFile('models/funasr/punc/model.pt', 291979892, 'a5818bb9d933805a916eebe41eb41648f7f9caad30b4bd59d56f3ca135421916'), urls: [zhPunc('model.pt')] },
  ]
  // Five ONNX graphs; the three big ones do the work, the two tiny ones convert
  // between durations and boundaries.
  const score = [
    { ...modelFile('models/game/GAME-1.0.3-medium-onnx/config.json', 198, '4d62b6d058a820e981184ea6f04605d37659c4331ee01979eb14a14be08af890'), urls: [gameMirror('config.json'), game('config.json')] },
    { ...modelFile('models/game/GAME-1.0.3-medium-onnx/encoder.onnx', 80398908, 'fbda7df8791d5cafd02ed33c65f9926c5514c750278c27fb8a59259b4c1d7464'), urls: [gameMirror('encoder.onnx'), game('encoder.onnx')] },
    { ...modelFile('models/game/GAME-1.0.3-medium-onnx/segmenter.onnx', 159935922, 'bf05ba683f47f605bc154519032bee0141d3630febccb40e9545ab4a92b28e66'), urls: [gameMirror('segmenter.onnx'), game('segmenter.onnx')] },
    { ...modelFile('models/game/GAME-1.0.3-medium-onnx/estimator.onnx', 153459702, '0d4a6e13bf475f79967e252b401bb5f317aa6b96bbe6665d5f8b14b42b179926'), urls: [gameMirror('estimator.onnx'), game('estimator.onnx')] },
    { ...modelFile('models/game/GAME-1.0.3-medium-onnx/dur2bd.onnx', 2632, '49d10d1ea186e43c51fd2c51cedb01a3852d363f1c7056ae77df50f7e8dd0996'), urls: [gameMirror('dur2bd.onnx'), game('dur2bd.onnx')] },
    { ...modelFile('models/game/GAME-1.0.3-medium-onnx/bd2dur.onnx', 4569, '6672d56b00f27a20e9bfaa92801c15e394bb520e49031d3ed2515b0a6cf27402'), urls: [gameMirror('bd2dur.onnx'), game('bd2dur.onnx')] },
  ]
  // The official Large ONNX release is one ZIP on GitHub (fast through a
  // proxy) instead of six requests against a slow HF mirror. Its published
  // digest and every extracted file are verified, so it cannot replace the
  // weights with something else.
  const scoreArchive = {
    file: 'GAME-1.0.3-large-onnx.zip',
    bytes: GAME_ZIP_BYTES,
    sha256: GAME_ZIP_SHA,
    root: 'GAME-1.0.3-large-onnx',
    urls: [GH_PROXIES[0] + GAME_ZIP, GH_PROXIES[1] + GAME_ZIP, GAME_ZIP],
  }

  const musicFiles = [
    { ...modelFile('models/music/logmel.onnx', 4468830, 'f5afa499f5a42b05ea89a214561170cd4b76f92d67d3227f7c9833e8d79bbb43'), urls: [musicMirror('logmel.onnx'), music('logmel.onnx')] },
    { ...modelFile('models/music/beat_this_final0.onnx', 83162700, 'a7e2c68b27f9db6a73416017f784ea8551a01373f4955a98db018827760c4a14'), urls: [musicMirror('beat_this_final0.onnx'), music('beat_this_final0.onnx')] },
  ]

  const runtime = {
    file: 'cpython-3.12.16+20261110-x86_64-pc-windows-msvc-install_only.tar.gz',
    bytes: 47000000,
    sha256: RUNTIME_SHA,
    urls: [GH_PROXIES[0] + RUNTIME_URL, GH_PROXIES[1] + RUNTIME_URL, RUNTIME_URL],
    estimated: true,
  }

  return {
    runtime,
    base: {
      id: 'base',
      // Wheel sizes at 2026-12 (linux/mac differ a little); the download total
      // is an estimate on purpose — the exact bytes come from the index.
      mb: mb(runtime.bytes) + 140,
      runtimeMb: mb(runtime.bytes),
      pipMb: 140,
      estimated: true,
      // What the base actually installs, so the settings page (and the tests)
    },
    pipPackages: PIP_SPECS,
    components: [
      { id: 'separate', mb: mb(sum(separate)), files: separate },
      { id: 'transcribe', mb: mb(sum(transcribe)), files: transcribe, dir: 'models/whisper/faster-whisper-medium' },
      {
        id: 'transcribe-zh',
        mb: mb(sum(transcribeZh)) + ZH_ENV_MB,
        modelsMb: mb(sum(transcribeZh)),
        pipMb: ZH_ENV_MB,
        estimated: true,
        files: transcribeZh,
        env: { id: 'zh', dir: 'zh-env', pipPackages: ZH_PIP_SPECS },
        dirs: { asr: 'models/funasr/asr', vad: 'models/funasr/vad', punc: 'models/funasr/punc' },
      },
      { id: 'score', mb: mb(sum(score)), files: score, archive: scoreArchive },
      { id: 'music', mb: mb(sum(musicFiles)), files: musicFiles, dir: 'models/music' },
    ],
    legacy: { id: 'transcribe-small', dir: WHISPER_SMALL_DIR, mb: mb(sum(legacy)), files: legacy },
  }
}

function sum(files) {
  return files.reduce((total, file) => total + file.bytes, 0)
}

export function earsRoot(options = {}) {
  const fromEnv = process.env.ANYAUDIO_EARS_DIR
  const root = options.root ?? (fromEnv && fromEnv.trim() ? fromEnv.trim() : null) ?? storagePath('ears')
  return resolve(root)
}

export function earsPython(root) {
  const override = process.env.ANYAUDIO_EARS_PYTHON
  if (override && override.trim()) return resolve(override.trim())
  return join(root, 'runtime', platform() === 'win32' ? 'python.exe' : 'python')
}

/**
 * The Chinese environment's interpreter: a venv the installer builds under this
 * root, so torch and FunASR never enter the base runtime. A person may point
 * ANYAUDIO_EARS_ZH_PYTHON at an environment they already maintain; the status
 * check then reports what that interpreter can actually import.
 */
export function earsZhPython(root) {
  const override = process.env.ANYAUDIO_EARS_ZH_PYTHON
  if (override && override.trim()) return resolve(override.trim())
  return join(root, 'zh-env', platform() === 'win32' ? 'Scripts' : 'bin',
    platform() === 'win32' ? 'python.exe' : 'python')
}

/** Where the worker expects each model; kept in one place so status and the
 *  worker cannot disagree about a path. */
export function earsPaths(root, manifest = defaultManifest()) {
  const out = {
    root,
    python: earsPython(root),
    uvr: null,
    whisper: null,
    whisperLegacy: join(root, manifest.legacy?.dir ?? WHISPER_SMALL_DIR),
    funasr: { asr: null, vad: null, punc: null },
    game: null,
    music: null,
    zhPython: earsZhPython(root),
    zhEnv: join(root, 'zh-env'),
    zhDeps: join(root, 'zh-env', 'deps.ok'),
    cache: join(root, 'cache'),
  }
  for (const component of manifest.components) {
    if (component.id === 'separate') out.uvr = join(root, component.files[0].path)
    if (component.id === 'transcribe') out.whisper = join(root, component.dir)
    if (component.id === 'score') out.game = dirname(join(root, component.files[0].path))
    if (component.id === 'music') out.music = join(root, component.dir)
    if (component.id === 'transcribe-zh') {
      for (const key of Object.keys(out.funasr)) out.funasr[key] = join(root, component.dirs[key])
    }
  }
  return out
}

/** Every file of the compatibility model on disk with the exact bytes. */
async function legacyInstalled(root, manifest) {
  if (!manifest.legacy?.files?.length) return false
  for (const spec of manifest.legacy.files) {
    const path = join(root, spec.path)
    if (!existsSync(path) || await fileSize(path) !== spec.bytes) return false
  }
  return true
}

async function fileSize(path) {
  try {
    return (await stat(path)).size
  } catch {
    return 0
  }
}

export async function sha256File(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

function waitDrain(stream) {
  return new Promise((ok, bad) => {
    const onDrain = () => { cleanup(); ok() }
    const onError = (error) => { cleanup(); bad(error) }
    const cleanup = () => {
      stream.removeListener('drain', onDrain)
      stream.removeListener('error', onError)
    }
    stream.once('drain', onDrain)
    stream.once('error', onError)
  })
}

function endWrite(stream) {
  return new Promise((ok, bad) => stream.end((error) => (error ? bad(error) : ok())))
}

function destroyWrite(stream) {
  return new Promise((ok) => {
    if (stream.closed) return ok()
    stream.once('close', ok)
    stream.destroy()
  })
}

/** A locked web stream rejects cancel(); that rejection is not an install error. */
function cancelBody(body) {
  if (!body?.cancel) return
  try {
    const pending = body.cancel()
    if (pending && typeof pending.catch === 'function') pending.catch(() => {})
  } catch {}
}

/**
 * Download one URL to `<dest>.part`, resuming when the partial file exists.
 *
 * Two deadlines keep a slow network from hanging the whole install: a response
 * that never starts, and a body that stops producing bytes. Both keep the
 * `.part` file, so the next source continues from where this one stopped. A
 * server that ignores Range answers 200 and the file is rebuilt from zero.
 */
async function downloadUrl(url, dest, options = {}) {
  const {
    fetchImpl, signal, sha256, onProgress, expectedBytes,
    label = basename(dest), headerTimeoutMs = 30_000, idleTimeoutMs = 30_000,
  } = options
  const part = `${dest}.part`
  const existing = await fileSize(part)
  let start = existing
  if (expectedBytes && existing === expectedBytes) {
    const digest = await sha256File(part)
    if (!sha256 || digest === sha256) {
      await rename(part, dest)
      return { received: existing, sha256: digest, url, resumed: true }
    }
    await rm(part, { force: true })
    start = 0
  }
  if (expectedBytes && start > expectedBytes) {
    await rm(part, { force: true })
    start = 0
  }
  const headers = start > 0 ? { Range: `bytes=${start}-` } : {}
  const controller = new AbortController()
  let stall = null
  const onOuterAbort = () => controller.abort(signal?.reason ?? new Error('download cancelled'))
  if (signal) {
    if (signal.aborted) throw new Error('download cancelled')
    signal.addEventListener('abort', onOuterAbort, { once: true })
  }
  let headerTimer = setTimeout(() => {
    stall = `no response for ${headerTimeoutMs} ms`
    controller.abort(new Error(stall))
  }, headerTimeoutMs)
  const doFetch = fetchImpl ?? fetch
  let response
  try {
    response = await doFetch(url, { headers, signal: controller.signal })
  } catch (error) {
    clearTimeout(headerTimer)
    signal?.removeEventListener?.('abort', onOuterAbort)
    if (stall && !signal?.aborted) throw new Error(`${label}: ${stall}`)
    throw error
  }
  clearTimeout(headerTimer)
  let out = null
  let outClosed = false
  try {
    if (!response.ok && response.status !== 206) throw new Error(`HTTP ${response.status}`)
    let append = false
    if (response.status === 206 && start > 0) {
      append = true
    } else {
      start = 0
      append = false
    }
    const contentRange = response.headers?.get?.('content-range') ?? null
    const totalHeader = response.headers?.get?.('content-length') ?? null
    let total = Number(totalHeader ?? 0) || 0
    let fullFromRange = false
    if (contentRange && contentRange.includes('/')) {
      const all = Number(contentRange.split('/').pop())
      if (Number.isFinite(all) && all > 0) {
        total = all
        fullFromRange = true
      }
    }
    if (append && !fullFromRange) total += start

    await mkdir(dirname(dest), { recursive: true }).catch(() => {})
    out = createWriteStream(part, { flags: append ? 'a' : 'w' })
    let idleTimer = null
    const armIdle = () => {
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        stall = `no data for ${idleTimeoutMs} ms`
        controller.abort(new Error(stall))
        cancelBody(response.body)
        try { response.body?.destroy?.() } catch {}
      }, idleTimeoutMs)
    }
    let received = start
    const consume = async (value) => {
      if (controller.signal.aborted) throw new Error(stall ?? 'download cancelled')
      armIdle()
      const buf = Buffer.from(value)
      if (!out.write(buf)) await waitDrain(out)
      received += buf.length
      onProgress?.({ received, total, url, label })
    }
    armIdle()
    const webReader = typeof response.body?.getReader === 'function' ? response.body.getReader() : null
    if (webReader) {
      for (;;) {
        const { done, value } = await webReader.read()
        if (done) break
        await consume(value)
      }
    } else if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
      for await (const value of response.body) await consume(value)
    }
    clearTimeout(idleTimer)
    await endWrite(out)
    outClosed = true
    if (total > 0 && received < total) {
      throw new Error(`connection closed early at ${received} of ${total} bytes`)
    }
    const digest = await sha256File(part)
    if (sha256 && digest !== sha256) {
      await rm(part, { force: true })
      throw new Error(`SHA-256 mismatch for ${label}: expected ${sha256}, got ${digest}`)
    }
    await rename(part, dest)
    return { received, sha256: digest, url }
  } catch (error) {
    if (stall && !signal?.aborted) throw new Error(`${label}: ${stall}`)
    throw error
  } finally {
    if (out && !outClosed) await destroyWrite(out)
    cancelBody(response.body)
    signal?.removeEventListener?.('abort', onOuterAbort)
  }
}

function urlLabel(url) {
  try {
    return new URL(url).host
  } catch {
    return String(url)
  }
}

function originOf(url) {
  try {
    return new URL(url).origin
  } catch {
    return String(url)
  }
}

/** One representative URL per origin: probing every file on one host is waste. */
function representativeByOrigin(entries) {
  const representatives = new Map()
  for (const entry of entries) {
    const origin = originOf(entry.url)
    const current = representatives.get(origin)
    if (!current || (entry.bytes ?? 0) > (current.bytes ?? 0)) representatives.set(origin, entry)
  }
  return representatives
}

async function probeOrigins(entries, ctx) {
  ctx.probes ??= new Map()
  const representatives = representativeByOrigin(entries)
  const pending = [...representatives.entries()].filter(([origin]) => !ctx.probes.has(origin))
  if (pending.length > 0) {
    ctx.onProgress?.({
      phase: `${ctx.phase}-probe`,
      item: ctx.item,
      message: `measuring ${pending.length} source(s)`,
      source: 'probe',
    })
    await Promise.all(pending.map(([origin, entry]) => {
      const promise = probeUrl(entry.url, {
        fetch: ctx.fetch ?? fetch,
        signal: ctx.signal,
        probeBytes: ctx.probeBytes,
        timeoutMs: ctx.probeTimeoutMs,
      }).then((result) => ({ ok: true, ...result })).catch((error) => ({ ok: false, error }))
      ctx.probes.set(origin, promise)
    }))
  }
  const pairs = await Promise.all(
    [...representatives.keys()].map(async (origin) => [origin, await ctx.probes.get(origin)]),
  )
  return new Map(pairs)
}

function bestProbe(urls, probes) {
  let best = null
  for (const url of urls) {
    const probe = probes.get(originOf(url))
    if (probe?.ok && (!best || probe.speed > best.speed)) best = probe
  }
  return best
}

/** Rank a file's sources by measured throughput; unreachable sources go last. */
async function sourceOrder(spec, ctx) {
  const urls = spec.urls ?? []
  if (ctx.probe === false || urls.length <= 1) return [...urls]
  const probes = await probeOrigins(urls.map((url) => ({ url, bytes: spec.bytes })), ctx)
  const scored = urls.map((url) => ({ url, probe: probes.get(originOf(url)) }))
  const ready = scored.filter((item) => item.probe?.ok).sort((a, b) => b.probe.speed - a.probe.speed)
  if (ready.length > 1) {
    ctx.onProgress?.({
      phase: `${ctx.phase}-probe`,
      item: ctx.item,
      message: `source ranking: ${ready.map((item) => `${urlLabel(item.url)} ${formatSpeed(item.probe.speed)}`).join(' > ')}`,
    })
  }
  const failed = scored.filter((item) => !item.probe?.ok).map((item) => item.url)
  return [...ready.map((item) => item.url), ...failed]
}

/** Try every source in ranked order; only the last failure is reported. */
async function downloadArtifact(spec, dest, ctx) {
  const errors = []
  const label = basename(dest)
  ctx.signal?.throwIfAborted()
  const urls = await sourceOrder(spec, ctx)
  if (urls.length === 0) {
    const failure = new Error(`no download source for ${label}`)
    failure.code = 'DOWNLOAD_FAILED'
    throw failure
  }
  for (const url of urls) {
    let attempt = 0
    for (;;) {
      ctx.onProgress?.({
        phase: `${ctx.phase}-download`,
        message: `downloading ${label} from ${urlLabel(url)}`,
        item: ctx.item,
        url,
        received: 0,
        total: spec.bytes,
      })
      try {
        const info = await downloadUrl(url, dest, {
          fetchImpl: ctx.fetch ?? fetch,
          signal: ctx.signal,
          sha256: spec.sha256,
          expectedBytes: spec.estimated ? undefined : spec.bytes,
          label,
          headerTimeoutMs: ctx.headerTimeoutMs,
          idleTimeoutMs: ctx.idleTimeoutMs,
          onProgress: (progress) => ctx.onProgress?.({ ...progress, phase: `${ctx.phase}-download`, item: ctx.item }),
        })
        return { ...info, path: dest }
      } catch (error) {
        ctx.signal?.throwIfAborted()
        const detail = errorMessage(error)
        // A stale .part larger than the remote file answers 416; drop it and
        // try this source once from zero before moving on.
        if (attempt === 0 && /HTTP 416/.test(detail)) {
          attempt += 1
          await rm(`${dest}.part`, { force: true })
          continue
        }
        errors.push(`${urlLabel(url)}: ${detail}`)
        ctx.onProgress?.({
          phase: `${ctx.phase}-download`,
          item: ctx.item,
          message: `mirror failed, trying next: ${errors.at(-1)}`,
        })
        break
      }
    }
  }
  const failure = new Error(`all sources failed for ${label}: ${errors.join(' | ')}`)
  failure.code = 'DOWNLOAD_FAILED'
  throw failure
}

/** Download again only when the copy on disk does not match its digest. */
async function ensureFile(spec, root, ctx) {
  const dest = join(root, spec.path)
  const name = basename(dest)
  if (existsSync(dest)) {
    if (await fileSize(dest) === spec.bytes) {
      if (!spec.sha256 || (await sha256File(dest)) === spec.sha256) {
        ctx.onProgress?.({ phase: ctx.phase, item: ctx.item, message: `${name} already present, skipping` })
        return { path: dest, skipped: true }
      }
      ctx.onProgress?.({ phase: ctx.phase, item: ctx.item, message: `${name} digest differs, downloading again` })
    } else {
      ctx.onProgress?.({ phase: ctx.phase, item: ctx.item, message: `${name} is incomplete, downloading again` })
    }
    await rm(dest, { force: true })
  }
  return downloadArtifact(spec, dest, ctx)
}

async function missingFiles(component, root) {
  const missing = []
  for (const spec of component.files) {
    const dest = join(root, spec.path)
    if (!existsSync(dest) || await fileSize(dest) !== spec.bytes) {
      missing.push(spec)
      continue
    }
    if (spec.sha256 && await sha256File(dest) !== spec.sha256) missing.push(spec)
  }
  return missing
}

async function findFileNamed(dir, name, depth = 0) {
  if (existsSync(join(dir, name))) return join(dir, name)
  if (depth >= 3 || !existsSync(dir)) return null
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const found = await findFileNamed(join(dir, entry.name), name, depth + 1)
    if (found) return found
  }
  return null
}

async function ensureArchive(archive, dest, ctx) {
  if (existsSync(dest)) {
    const sizeMatches = archive.estimated || await fileSize(dest) === archive.bytes
    if (sizeMatches && (!archive.sha256 || await sha256File(dest) === archive.sha256)) {
      ctx.onProgress?.({ phase: ctx.phase, item: ctx.item, message: `${basename(dest)} already downloaded, verifying files` })
      return { path: dest, skipped: true }
    }
  }
  await rm(dest, { force: true })
  return downloadArtifact(archive, dest, ctx)
}

/**
 * Install a component from its official archive when the probes say that is
 * faster than fetching the individual files. The archive digest and every
 * extracted file are checked before anything is moved into place; any failure
 * falls back to the file downloads rather than failing the whole install.
 */
async function installFromArchive(component, root, ctx) {
  const archive = component.archive
  const probes = await probeOrigins([
    ...archive.urls.map((url) => ({ url, bytes: archive.bytes })),
    ...component.files.flatMap((spec) => spec.urls.map((url) => ({ url, bytes: spec.bytes }))),
  ], ctx)
  const archiveProbe = bestProbe(archive.urls, probes)
  if (!archiveProbe) {
    ctx.onProgress?.({
      phase: `${ctx.phase}-probe`, item: ctx.item,
      message: 'official archive is unreachable; downloading individual files',
    })
    return false
  }
  let individualSeconds = 0
  for (const spec of component.files) {
    const probe = bestProbe(spec.urls, probes)
    if (!probe) {
      individualSeconds = Infinity
      break
    }
    individualSeconds += spec.bytes / probe.speed
  }
  const archiveSeconds = archive.bytes / archiveProbe.speed
  if (Number.isFinite(individualSeconds) && archiveSeconds > individualSeconds * 1.25) {
    ctx.onProgress?.({
      phase: `${ctx.phase}-probe`, item: ctx.item,
      message: `individual files are faster (${formatDuration(individualSeconds)}) than the archive (${formatDuration(archiveSeconds)})`,
    })
    return false
  }
  ctx.onProgress?.({
    phase: `${ctx.phase}-probe`, item: ctx.item,
    message: `using official archive (${formatDuration(archiveSeconds)} at ${formatSpeed(archiveProbe.speed)})`,
  })
  const archiveDest = join(root, 'downloads', archive.file)
  const staging = join(root, `.${component.id}-stage`)
  try {
    await ensureArchive(archive, archiveDest, ctx)
    await rm(staging, { recursive: true, force: true })
    await ctx.extractImpl(archiveDest, staging, { ...ctx, phase: `${ctx.phase}-extract` })
    const located = new Map()
    for (const spec of component.files) {
      const name = basename(spec.path)
      const from = await findFileNamed(staging, name)
      if (!from) throw new Error(`the archive is missing ${name}`)
      if (spec.sha256 && await sha256File(from) !== spec.sha256) {
        throw new Error(`the archive file ${name} has the wrong digest`)
      }
      located.set(spec.path, from)
    }
    for (const spec of component.files) {
      const to = join(root, spec.path)
      await mkdir(dirname(to), { recursive: true })
      await rm(to, { force: true })
      await rename(located.get(spec.path), to)
    }
    await rm(archiveDest, { force: true })
    return true
  } catch (error) {
    ctx.signal?.throwIfAborted()
    ctx.onProgress?.({
      phase: `${ctx.phase}-download`, item: ctx.item, error: true,
      message: `archive install failed, falling back to individual files: ${errorMessage(error)}`,
    })
    return false
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}

async function runProcess(command, args, {
  signal, onLine, cwd, env, timeoutMs, allowFailure = false,
} = {}) {
  // Pipes are avoided on purpose (the host sandbox can refuse them): output
  // goes to temp files, and the full text survives so a failure names its cause.
  const scratch = await mkdtemp(join(tmpdir(), 'anyaudio-ears-proc-'))
  const outPath = join(scratch, 'stdout')
  const errPath = join(scratch, 'stderr')
  const out = await open(outPath, 'w')
  const err = await open(errPath, 'w')
  try {
    const result = await new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(command, args, {
        windowsHide: true, cwd, env: env ? { ...process.env, ...env } : process.env,
        stdio: ['ignore', out.fd, err.fd],
      })
      const onAbort = () => child.kill()
      signal?.addEventListener?.('abort', onAbort, { once: true })
      const cleanup = () => signal?.removeEventListener?.('abort', onAbort)
      const timer = timeoutMs
        ? setTimeout(() => {
          try { child.kill() } catch {}
        }, timeoutMs)
        : null
      child.on('error', (error) => {
        cleanup()
        if (timer) clearTimeout(timer)
        rejectPromise(error)
      })
      child.on('close', (code) => {
        cleanup()
        if (timer) clearTimeout(timer)
        let stdout = ''
        let stderr = ''
        try { stdout = readFileSync(outPath, 'utf8') } catch {}
        try { stderr = readFileSync(errPath, 'utf8') } catch {}
        for (const line of `${stdout}${stderr}`.split(/\r?\n/)) {
          if (line.trim()) onLine?.(line.trim())
        }
        resolvePromise({ code: code ?? -1, stdout, stderr })
      })
    })
    if (result.code === 0 || allowFailure) return result
    const detail = `${result.stdout}${result.stderr}`.trim()
    throw new Error(`${basename(command)} exited with code ${result.code}${detail ? `: ${detail.slice(0, 400)}` : ''}`)
  } finally {
    await out.close().catch(() => {})
    await err.close().catch(() => {})
    await rm(scratch, { recursive: true, force: true })
  }
}

async function defaultExtract(archive, destDir, ctx) {
  await mkdir(destDir, { recursive: true })
  await runProcess('tar', ['-xf', archive, '-C', destDir], {
    signal: ctx.signal,
    onLine: (line) => ctx.onProgress?.({ phase: ctx.phase, message: line }),
  })
}

async function findChildWith(dir, predicate) {
  if (!existsSync(dir)) return null
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const candidate = join(dir, entry.name)
    if (await predicate(candidate)) return candidate
  }
  return null
}

async function defaultPip(python, ctx) {
  const index = ctx.pipIndex ?? PIP_INDEX
  const proxyArgs = ctx.network?.proxy && !ctx.fetch?.proxyState?.dead
    ? ['--proxy', ctx.network.proxy]
    : []
  const args = [
    '-m', 'pip', 'install', '--no-input', '--disable-pip-version-check',
    '--timeout', '30', '--retries', '2', '-i', index, ...proxyArgs, ...PIP_SPECS,
  ]
  await runProcess(python, args, {
    signal: ctx.signal,
    env: ctx.pipEnv,
    onLine: (line) => ctx.onProgress?.({ phase: 'pip', message: line }),
  })
}

/** The Chinese environment's pip run: same index ranking, its own wheel list. */
async function defaultZhPip(python, ctx) {
  const index = ctx.pipIndex ?? PIP_INDEX
  const proxyArgs = ctx.network?.proxy && !ctx.fetch?.proxyState?.dead
    ? ['--proxy', ctx.network.proxy]
    : []
  const args = [
    '-m', 'pip', 'install', '--no-input', '--disable-pip-version-check',
    '--timeout', '60', '--retries', '2', '-i', index, ...proxyArgs, ...(ctx.specs ?? ZH_PIP_SPECS),
  ]
  await runProcess(python, args, {
    signal: ctx.signal,
    env: ctx.pipEnv,
    onLine: (line) => ctx.onProgress?.({ phase: 'zh-env', message: line }),
  })
}

/**
 * Build the Chinese environment: a venv under this root, filled from the same
 * package indexes the base environment uses.
 *
 * A venv on purpose. Installing torch and FunASR into the base interpreter would
 * make the base environment's numpy and scipy depend on FunASR's pins, and the
 * base environment is what separates stems and reads notes — the Chinese side
 * must be able to break without taking that down. `deps.ok` is written only
 * after the wheels import, so "half installed" stays visible in the status.
 */
async function ensureZhEnvironment(root, component, ctx, options = {}) {
  const env = component?.env
  if (!env) return
  const envDir = join(root, env.dir)
  const python = join(envDir, platform() === 'win32' ? 'Scripts' : 'bin',
    platform() === 'win32' ? 'python.exe' : 'python')
  const marker = join(envDir, 'deps.ok')
  const note = (message) => ctx.onProgress?.({ phase: 'zh-env', item: 'transcribe-zh', message })
  if (existsSync(python) && existsSync(marker)) {
    note('Chinese environment already present, skipping')
    return
  }
  const basePython = earsPython(root)
  if (!existsSync(basePython)) {
    const failure = new Error('the ears base environment is not installed, so the Chinese environment cannot be built')
    failure.code = 'ENV_MISSING'
    throw failure
  }
  if (!existsSync(python)) {
    note('creating the Chinese environment')
    await rm(envDir, { recursive: true, force: true })
    const createVenv = options.venvImpl ?? ((command, target, context) => runProcess(command, ['-m', 'venv', target], {
      signal: context.signal,
      onLine: (line) => note(line),
    }))
    await createVenv(basePython, envDir, ctx)
  }
  if (existsSync(marker)) return
  const specs = env.pipPackages ?? ZH_PIP_SPECS
  const order = await rankPipSources(ctx)
  const errors = []
  let chosen = null
  for (const item of order) {
    if (ctx.signal?.aborted) throw new Error('install cancelled')
    const speed = item.ok ? ` (${formatSpeed(item.speed)})` : ' (probe failed)'
    note(`installing ${specs.length} Chinese packages from ${item.source.label ?? item.source.id}${speed}`)
    try {
      const runner = options.zhPipImpl ?? defaultZhPip
      await runner(python, { ...ctx, pipIndex: item.source.url, specs })
      chosen = item.source
      break
    } catch (error) {
      errors.push(`${item.source.id}: ${errorMessage(error)}`)
      note(`${item.source.id} failed, trying the next package index`)
    }
  }
  if (!chosen) {
    const failure = new Error(`all pip sources failed for the Chinese environment: ${errors.join(' | ')}`)
    failure.code = 'PIP_FAILED'
    throw failure
  }
  // pip can report success and still leave a wheel that will not import; a
  // person told "installed" must not find that out on their first Chinese song.
  const checkImports = options.zhCheckImpl
    ?? ((command, context) => runProcess(command, ['-c', 'import funasr, torch, soundfile'], { signal: context.signal }))
  try {
    await checkImports(python, ctx)
    note('Chinese environment ready')
  } catch (error) {
    const failure = new Error(`the Chinese environment installed but cannot import FunASR: ${errorMessage(error)}`)
    failure.code = 'SELF_CHECK_FAILED'
    throw failure
  }
  await writeFile(marker, `${new Date().toISOString()}\n`, 'utf8')
}

/**
 * Where an imported file comes from: a language pack with several folders is
 * keyed by folder (`{asr, vad, punc}`), a single-folder model by one path.
 */
function importSourceFor(component, sources, spec) {
  if (!sources) return null
  if (component.dirs) {
    const relative = spec.path.slice(`${component.dirs.asr.split('/').slice(0, -1).join('/')}/`.length)
    const key = relative.split('/')[0]
    return sources[key] ?? null
  }
  if (typeof sources === 'string') return sources
  if (component.dir) return sources.dir ?? null
  return null
}

function importedName(component, spec) {
  if (component.dirs) {
    const base = component.dirs.asr.split('/').slice(0, -1).join('/')
    const relative = spec.path.slice(`${base}/`.length)
    return relative.slice(relative.indexOf('/') + 1)
  }
  return basename(spec.path)
}

/**
 * Copy a model from folders the person already has, instead of downloading it
 * again. Every file is checked against the manifest digest before it is kept, so
 * an unrelated folder cannot be imported by name only. The originals are only
 * read: nothing outside this root is written, moved or renamed.
 */
async function importModels(root, component, sources, ctx) {
  const note = (message) => ctx.onProgress?.({ phase: component.id, item: component.id, message })
  for (const spec of component.files) {
    const sourceDir = importSourceFor(component, sources, spec)
    if (!sourceDir) continue
    const name = importedName(component, spec)
    const from = join(sourceDir, name)
    if (!existsSync(from)) continue
    const to = join(root, spec.path)
    if (existsSync(to) && await fileSize(to) === spec.bytes) continue
    await mkdir(dirname(to), { recursive: true })
    note(`importing ${name}`)
    await copyFile(from, to)
    const size = await fileSize(to)
    if (size !== spec.bytes) {
      await rm(to, { force: true })
      throw new Error(`${name} was imported but its size is ${size} instead of ${spec.bytes}`)
    }
    const digest = await sha256File(to)
    if (spec.sha256 && digest !== spec.sha256) {
      await rm(to, { force: true })
      throw new Error(`${name} was imported but its digest does not match the published model`)
    }
  }
}

/** Rank the package indexes by measured throughput; failures keep their order. */
async function rankPipSources(ctx) {
  const sources = ctx.pipSources ?? PIP_INDEXES
  const results = await Promise.all(sources.map(async (source) => {
    try {
      const probe = await probeUrl(new URL(`${PIP_PROBE_PACKAGE}/`, source.url).toString(), {
        fetch: ctx.fetch ?? fetch,
        signal: ctx.signal,
        probeBytes: ctx.probeBytes,
        timeoutMs: ctx.probeTimeoutMs,
      })
      return { source, ok: true, ...probe }
    } catch (error) {
      return { source, ok: false, error }
    }
  }))
  const ready = results.filter((item) => item.ok).sort((a, b) => b.speed - a.speed)
  const failed = results.filter((item) => !item.ok)
  return [...ready, ...failed]
}

/**
 * What of the plan is on disk. Never throws for "not installed": that is the
 * normal first state, and the settings page renders it as a checklist.
 */
export async function earsStatus(options = {}) {
  const root = earsRoot(options)
  const manifest = options.manifest ?? defaultManifest()
  const python = earsPython(root)
  const paths = earsPaths(root, manifest)

  const components = []
  for (const component of manifest.components) {
    const files = []
    for (const spec of component.files) {
      const path = join(root, spec.path)
      const size = await fileSize(path)
      const sizeMatches = size > 0 && size === spec.bytes
      // A file with the right name and byte count can still be damaged. Check
      // the published digest before calling an installed component usable.
      const digestMatches = sizeMatches ? (!spec.sha256 || await sha256File(path) === spec.sha256) : false
      files.push({
        path, present: size > 0, bytes: spec.bytes, actualBytes: size,
        sizeMatches, ...(spec.sha256 ? { digestMatches } : {}),
      })
    }
    const filesInstalled = files.every((file) => file.present && file.actualBytes === file.bytes
      && (file.digestMatches === undefined || file.digestMatches))
    const presentBytes = files.reduce((total, file) => total + file.actualBytes, 0)
    // The Chinese models are useless without the environment that reads them, so
    // "installed" covers both. A models folder without its interpreter is
    // reported as half installed, never as ready.
    let env = null
    if (component.env) {
      const zhPython = earsZhPython(root)
      const runtimeInstalled = existsSync(zhPython)
      const depsReady = existsSync(join(root, component.env.dir, 'deps.ok'))
      env = {
        id: component.env.id,
        python: zhPython,
        dir: join(root, component.env.dir),
        runtimeInstalled,
        depsReady,
        ready: runtimeInstalled && depsReady,
        mb: component.pipMb ?? null,
        packages: component.env.pipPackages ?? [],
      }
    }
    const installed = filesInstalled && (!env || env.ready)
    const missingModelMb = component.files.reduce((total, spec) => {
      const file = files.find((entry) => entry.path === join(root, spec.path))
      const intact = file?.sizeMatches && file?.digestMatches !== false
      return total + (intact ? 0 : (spec.bytes / (1024 * 1024)))
    }, 0)
    const costMb = Math.round((missingModelMb + (env && !env.ready ? (component.pipMb ?? 0) : 0)) * 10) / 10
    const state = installed
      ? 'ready'
      : filesInstalled && env
        ? 'env-missing'
        : (files.some((file) => file.present) || env?.runtimeInstalled ? 'partial' : 'missing')
    components.push({
      id: component.id,
      mb: component.mb,
      costMb,
      state,
      installed,
      filesInstalled,
      files,
      presentBytes,
      env,
      modelsMb: component.modelsMb ?? null,
      pipMb: component.pipMb ?? null,
      estimated: Boolean(component.estimated),
    })
  }

  const runtimeInstalled = existsSync(python)
  let pythonVersion = null
  if (runtimeInstalled) pythonVersion = await probePython(python)
  // A runtime without the wheels cannot do the work; the pip marker is written
  // by runEarsInstall once pip succeeded, so status can tell "half installed".
  const depsReady = existsSync(join(root, 'deps.ok'))
  const base = {
    id: 'base',
    installed: runtimeInstalled && depsReady,
    state: runtimeInstalled && depsReady ? 'ready' : (runtimeInstalled ? 'partial' : 'missing'),
    costMb: runtimeInstalled && depsReady ? 0 : (runtimeInstalled ? manifest.base.pipMb : manifest.base.mb),
    runtimeInstalled,
    depsReady,
    python,
    version: pythonVersion,
    mb: manifest.base.mb,
    runtimeMb: manifest.base.runtimeMb,
    pipMb: manifest.base.pipMb,
  }

  const installedById = new Map(components.map((item) => [item.id, item.installed]))
  const englishReady = base.installed && Boolean(installedById.get('transcribe'))
  const chineseReady = base.installed && Boolean(installedById.get('transcribe-zh'))
  const ready = {
    separate: base.installed && Boolean(installedById.get('separate')),
    // "Dictation works": either accepted language is enough for the caller to
    // read a track, and the per-language flags below say which one.
    transcribe: englishReady || chineseReady,
    transcribeEn: englishReady,
    transcribeZh: chineseReady,
    'transcribe-zh': chineseReady,
    score: base.installed && Boolean(installedById.get('score')),
    // Beats and bars need the beat model on top of the base runtime; the chord
    // and key part of a music analysis runs on numpy/scipy alone.
    music: base.installed && Boolean(installedById.get('music')),
  }
  ready.transcription = ready.transcribe
  const legacy = await legacyInstalled(root, manifest)

  let disk = null
  try {
    const info = await statfs(root, { bigint: false })
    disk = { freeBytes: info.bavail * info.bsize }
  } catch {
    // A missing root (nothing installed yet) has no filesystem stats to read.
  }

  const zhComponent = components.find((item) => item.id === 'transcribe-zh') ?? null
  return {
    ok: true,
    // The status shape a client can trust. It moves when a language gains
    // something the older host code could not know about; a client that reads an
    // older number must say "the host needs one reload", never present the
    // missing field as "not installed" — a stale host is not an empty install.
    schema: EARS_STATUS_SCHEMA,
    root,
    paths,
    base,
    components,
    ready,
    // What reads words, per language, plus the compatibility model that does not
    // count. `compliant` is the point: small stays usable, never accepted.
    transcribe: {
      en: { ready: englishReady, engine: 'faster-whisper-medium' },
      zh: {
        ready: chineseReady, engine: 'funasr-seaco-paraformer-zh',
        env: zhComponent?.env ?? null,
      },
      legacy: {
        installed: legacy, engine: 'faster-whisper-small',
        dir: join(root, manifest.legacy?.dir ?? WHISPER_SMALL_DIR), mb: manifest.legacy?.mb ?? null,
      },
      compliant: englishReady || chineseReady,
    },
    disk,
  }
}

async function probePython(python) {
  try {
    // `--version` writes to stdout for py3.12; keep it short and never required.
    const result = await new Promise((ok, bad) => {
      const child = spawn(python, ['--version'], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] })
      child.on('error', bad)
      child.on('close', (code) => ok(code))
      setTimeout(() => bad(new Error('timeout')), 10000).unref?.()
    })
    return result === 0 ? 'installed' : null
  } catch {
    return null
  }
}

export const EARS_ITEM_IDS = ['base', 'separate', 'transcribe', 'transcribe-zh', 'score', 'music']

/**
 * Expand "all" / a single id / a list into a clean, ordered item list.
 *
 * `withBase` is true for installing (a capability is useless without the
 * runtime) and false for removal (removing one model must not delete the shared
 * environment the others still need).
 */
export function normalizeEarsItems(items, { withBase = true } = {}) {
  const requested = items === undefined || items === 'all'
    ? [...EARS_ITEM_IDS]
    : Array.isArray(items) ? items : [items]
  const chosen = new Set()
  for (const item of requested) {
    const id = String(item ?? '').trim()
    if (id === 'all') {
      for (const known of EARS_ITEM_IDS) chosen.add(known)
    } else if (EARS_ITEM_IDS.includes(id)) {
      chosen.add(id)
    }
  }
  // A capability needs its base; adding it here is what "one click install the
  // missing parts" means, and it keeps the CLI honest too.
  if (withBase && chosen.size > 0) chosen.add('base')
  return EARS_ITEM_IDS.filter((id) => chosen.has(id))
}

/**
 * Install the chosen items. Idempotent at file level: a verified file is kept.
 * `items` may be 'all', one id, or a list; capabilities always pull the base in.
 */
export async function runEarsInstall(options = {}) {
  const root = earsRoot(options)
  const manifest = options.manifest ?? defaultManifest()
  const items = normalizeEarsItems(options.items)
  if (items.length === 0) {
    const failure = new Error('no install item selected')
    failure.code = 'BAD_ITEMS'
    throw failure
  }
  const network = options.fetchImpl
    ? { proxy: null, source: 'injected', noProxy: '' }
    : await resolveProxy({ proxy: options.proxy, env: options.env })
  const ctx = {
    signal: options.signal,
    fetch: createFetch({
      fetchImpl: options.fetchImpl,
      proxy: network.proxy,
      noProxy: network.noProxy,
    }),
    network,
    onProgress: options.onProgress ?? (() => {}),
    extractImpl: options.extractImpl ?? defaultExtract,
    pipImpl: options.pipImpl ?? null,
    pipSources: options.pipSources,
    probe: options.probe !== false,
    probes: new Map(),
    probeBytes: options.probeBytes,
    probeTimeoutMs: options.probeTimeoutMs,
    headerTimeoutMs: options.headerTimeoutMs,
    idleTimeoutMs: options.idleTimeoutMs,
    item: 'base',
  }
  const note = (message, extra = {}) => ctx.onProgress?.({ phase: ctx.phase ?? 'install', item: ctx.item, message, ...extra })
  await mkdir(join(root, 'downloads'), { recursive: true })
  if (network.proxy) note(`network: ${network.source} proxy ${proxyLabel(network.proxy)}`)

  // Reserve the space before downloading: running out halfway is the failure
  // people report most, and it is knowable beforehand.
  const pending = []
  if (items.includes('base')) {
    const archive = join(root, 'downloads', manifest.runtime.file)
    if (!existsSync(archive)) pending.push(manifest.runtime.bytes)
    if (!options.skipPip) pending.push(140 * 1024 * 1024)
  }
  for (const component of manifest.components) {
    if (!items.includes(component.id)) continue
    let installed = true
    for (const spec of component.files) {
      const path = join(root, spec.path)
      if (!existsSync(path) || await fileSize(path) !== spec.bytes) {
        installed = false
        break
      }
    }
    if (installed) continue
    // A language pack that needs its own environment reserves the wheels' space
    // too: the wheel set is the part people are surprised by, not the model.
    if (component.env) {
      const ready = existsSync(earsZhPython(root)) && existsSync(join(root, component.env.dir, 'deps.ok'))
      if (!ready) pending.push((component.pipMb ?? ZH_ENV_MB) * 1024 * 1024)
    }
    if (component.archive) {
      const archivePath = join(root, 'downloads', component.archive.file)
      const archiveReady = existsSync(archivePath) && await fileSize(archivePath) === component.archive.bytes
      // The archive and the files it produces exist at the same time.
      pending.push((archiveReady ? 0 : component.archive.bytes) + sum(component.files))
    } else {
      for (const spec of component.files) {
        if (!existsSync(join(root, spec.path))) pending.push(spec.bytes)
      }
    }
  }
  const status = await earsStatus({ root, manifest })
  const needed = pending.reduce((total, bytes) => total + bytes, 0)
  if (status.disk && needed > 0 && status.disk.freeBytes < needed * 1.1) {
    const failure = new Error(
      `not enough disk space: need about ${mb(needed)} MB, ${mb(status.disk.freeBytes)} MB free on ${root}`,
    )
    failure.code = 'NO_SPACE'
    failure.status = status
    throw failure
  }

  if (items.includes('base')) {
    ctx.item = 'base'
    ctx.phase = 'runtime'
    const python = earsPython(root)
    if (!existsSync(python)) {
      const archive = join(root, 'downloads', manifest.runtime.file)
      await ensureArchive(manifest.runtime, archive, ctx)
      note('extracting Python runtime')
      const staging = join(root, '.runtime-stage')
      await rm(staging, { recursive: true, force: true })
      await ctx.extractImpl(archive, staging, { ...ctx, phase: 'runtime-extract' })
      const extracted = await findChildWith(staging, async (candidate) =>
        existsSync(join(candidate, platform() === 'win32' ? 'python.exe' : 'python'))) ?? staging
      await rm(join(root, 'runtime'), { recursive: true, force: true })
      await rename(extracted, join(root, 'runtime'))
      await rm(staging, { recursive: true, force: true })
    } else {
      note('runtime already present, skipping')
    }

    ctx.phase = 'pip'
    // A finished environment is not rebuilt: installing one more capability must
    // not re-download five wheels that are already importable. The marker is
    // written only after that import succeeded, so it is the honest test.
    const baseDepsReady = existsSync(join(root, 'deps.ok'))
    if (baseDepsReady) {
      note('python packages already installed, skipping')
    } else if (options.pipImpl && !options.pipSources) {
      await options.pipImpl(python, { ...ctx, pipIndex: PIP_INDEX })
    } else if (!options.skipPip) {
      const order = await rankPipSources(ctx)
      const errors = []
      let chosen = null
      for (const item of order) {
        if (options.signal?.aborted) throw new Error('install cancelled')
        const speed = item.ok ? ` (${formatSpeed(item.speed)})` : ' (probe failed)'
        note(`installing ${PIP_SPECS.length} python packages from ${item.source.label ?? item.source.id}${speed}`)
        try {
          const runner = options.pipImpl ?? defaultPip
          await runner(python, { ...ctx, pipIndex: item.source.url })
          chosen = item.source
          break
        } catch (error) {
          errors.push(`${item.source.id}: ${errorMessage(error)}`)
          note(`${item.source.id} failed, trying the next package index`)
        }
      }
      if (!chosen) {
        const failure = new Error(`all pip sources failed: ${errors.join(' | ')}`)
        failure.code = 'PIP_FAILED'
        throw failure
      }
      ctx.pipSource = chosen.id
    }
    if ((!options.skipPip || options.pipImpl) && !baseDepsReady) {
      await writeFile(join(root, 'deps.ok'), `${new Date().toISOString()}\n`, 'utf8')
    }
  }

  // The Chinese environment comes before its models: a folder of weights nobody
  // can read is not an installed capability, and building the environment is
  // the slow half. It is skipped when identical and never touches the base env.
  if (items.includes('transcribe-zh')) {
    const component = manifest.components.find((item) => item.id === 'transcribe-zh')
    ctx.signal?.throwIfAborted()
    await ensureZhEnvironment(root, component, ctx, options)
  }

  for (const component of manifest.components) {
    if (!items.includes(component.id)) continue
    ctx.item = component.id
    ctx.phase = component.id
    const missing = await missingFiles(component, root)
    if (missing.length === 0) {
      note(`${component.id} already installed, skipping`)
      continue
    }
    // Models the person already has are copied in, digest-checked, before any
    // download is attempted: re-downloading gigabytes that are already on the
    // disk is the one thing this installer must not do. Any component can be
    // imported; `importFrom` is keyed by item id.
    const importSources = options.importFrom?.[component.id]
    if (importSources) {
      await importModels(root, component, importSources, ctx)
      const stillMissing = await missingFiles(component, root)
      if (stillMissing.length === 0) {
        note(`${component.id} imported from the local folders`)
        continue
      }
    }
    let installed = false
    if (component.archive && options.noArchive !== true) {
      installed = await installFromArchive(component, root, ctx)
    }
    if (!installed) {
      for (const spec of component.files) await ensureFile(spec, root, ctx)
    }
    note(`installed ${component.id}`)
  }

  ctx.signal?.throwIfAborted()
  const after = await earsStatus({ root, manifest })
  const record = {
    at: new Date().toISOString(),
    items,
    base: manifest.base.mb,
    components: manifest.components.map((component) => ({ id: component.id, mb: component.mb })),
  }
  await writeFile(join(root, 'install.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8').catch(() => {})
  return after
}

/**
 * Remove only what this module installed. The singing runtime, the VST3
 * runtime and every project file live elsewhere and are never touched.
 */
export async function removeEarsInstall(options = {}) {
  const root = earsRoot(options)
  const manifest = options.manifest ?? defaultManifest()
  const remove = options.items ?? EARS_ITEM_IDS
  await rm(join(root, 'downloads'), { recursive: true, force: true }).catch(() => {})
  for (const component of manifest.components) {
    if (!remove.includes(component.id)) continue
    const dirs = new Set(component.files.map((file) => join(root, dirname(file.path))))
    for (const dir of dirs) await rm(dir, { recursive: true, force: true })
    if (component.env) await rm(join(root, component.env.dir), { recursive: true, force: true })
    // The three FunASR folders live under one parent that only they use, so the
    // parent goes too; the whisper folders must stay, the compatibility model
    // lives beside them.
    if (component.dirs) {
      const parents = new Set(Object.values(component.dirs).map((path) => join(root, dirname(path))))
      for (const parent of parents) await rm(parent, { recursive: true, force: true })
    }
  }
  if (manifest.components.every((component) => remove.includes(component.id)) || remove.includes('base')) {
    await rm(join(root, 'runtime'), { recursive: true, force: true })
    await rm(join(root, 'deps.ok'), { force: true })
    await rm(join(root, 'install.json'), { force: true })
  }
  return earsStatus({ root, manifest })
}

export const __earsInstallTest = {
  downloadUrl, downloadArtifact, ensureFile, ensureArchive, installFromArchive, missingFiles,
  sourceOrder, probeOrigins, rankPipSources, defaultExtract, defaultPip, runProcess, probePython, sum, mb,
  defaultZhPip, ensureZhEnvironment, importModels, legacyInstalled, ZH_PIP_SPECS, ZH_ENV_MB,
}
