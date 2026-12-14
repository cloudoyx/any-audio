import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { storagePath } from './storage.js'

/**
 * One config file per machine, shared by every DSH profile. DSH's own settings
 * service is profile-scoped (forms persist through the active profile), so it
 * cannot hold values the user expects to keep across profiles. This file is the
 * single source of truth for AnyAudio behaviour; the plugin entry config in
 * cordis.patch.yml is deliberately ignored except for "settingsPath".
 */
export const CONFIG_VERSION = 1

export const DEFAULTS = {
  version: CONFIG_VERSION,
  tools: {
    music: true,
    sfx: true,
    tts: true,
    sing: true,
    sources: true,
  },
  ui: {
    language: 'auto',
    onboardedVersion: 0,
  },
  tts: {
    provider: 'edge',
    previewText: '太行、王屋二山，方七百里，高万仞。',
    edge: {
      voice: 'zh-CN-YunjianNeural',
      rate: '+0%',
      pitch: '+0Hz',
      volume: '+0%',
      proxy: '',
    },
    mimo: {
      baseUrl: 'https://api.xiaomimimo.com/v1',
      model: 'mimo-v2.5-tts',
      voice: 'mimo_default',
      proxy: '',
      timeoutSec: 120,
    },
    deepseek: {
      baseUrl: 'https://api.deepseek.com',
      voice: 'stella',
      proxy: '',
      timeoutSec: 120,
    },
  },
  singing: {
    // Kept in step with DEFAULT_VOICEBANK_DIR in audio/singing-install.js (M4).
    voicebank: 'Qixuan_v2.7.0_DiffSinger_OpenUtau',
    device: 'auto',
    idleSec: 60,
  },
  // Ears: own root, own runtime, own switch. Only preferences live here — what
  // is installed is read from disk, never recorded in the config.
  ears: {
    language: 'auto',
    threads: 4,
  },
  music: {
    font: '',
    peakDb: -3,
    sampleRate: 48000,
    tailSec: 2,
  },
  vst3: {
    // Plugins the person added through the settings page. `path` is the unique
    // key; the built-in catalog is separate and always available.
    plugins: [],
    // 从列表里移除的内置插件路径：文件不动，只是不再出现在音源页。
    hidden: [],
    // 厂商预设扫描结果，按插件路径分组：[{ path, timbres: [{ id, name, category, type, statePath }] }]。
    // 由 audio/vst3-presets.js 写入；数组整体替换，重复扫描不会累积。
    timbres: [],
  },
  sfx: {
    sampleRate: 48000,
    packs: {},
  },
  output: {
    dir: '',
  },
  sources: {
    extraDirs: [],
    scores: {},
  },
}

const PROVIDERS = ['edge', 'mimo', 'deepseek']
const UI_LANGUAGES = ['auto', 'zh', 'en']
const EARS_LANGUAGES = ['auto', 'zh', 'en']
// The running worker (engine/worker.py) and the tool schema (tools/sing.js) both
// speak auto/cpu/cuda - not "gpu" - so validation must accept exactly those.
const SINGING_DEVICES = ['auto', 'cpu', 'cuda']
const EDGE_VOICES = [
  'zh-CN-XiaoxiaoNeural', 'zh-CN-YunxiNeural', 'zh-CN-YunjianNeural', 'zh-CN-XiaoyiNeural', 'zh-CN-YunyangNeural',
  'zh-CN-liaoning-XiaobeiNeural', 'zh-CN-shaanxi-XiaoniNeural',
  'en-US-AriaNeural', 'en-US-JennyNeural', 'en-US-GuyNeural',
  'ja-JP-NanamiNeural',
]
const TOOL_IDS = ['music', 'sfx', 'tts', 'sing', 'sources', 'ears']
export const TTS_PROVIDER_IDS = PROVIDERS
export { EDGE_VOICES }

export function configPath() {
  const override = process.env.ANYAUDIO_CONFIG
  if (override && override.trim()) return join(override.trim())
  return storagePath('config.json')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function merge(base, patch) {
  if (!isPlainObject(patch)) return base
  const result = Array.isArray(base) ? [...base] : { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    if (isPlainObject(value) && isPlainObject(result[key])) result[key] = merge(result[key], value)
    else result[key] = value
  }
  return result
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

function text(value, fallback, maxLength = 400) {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (!trimmed) return fallback
  return trimmed.slice(0, maxLength)
}

/**
 * Pack priorities: `{ "<packId>": "priority" | "normal" }`.
 *
 * Only what the person changed is stored. A pack that is absent falls back to
 * the fixed default (the base pack is priority, everything else is normal), so
 * an untouched config stays empty and a pack set to normal stays normal.
 */
function normalizePackPriorities(value, issues) {
  if (value === undefined) return {}
  if (!isPlainObject(value)) {
    issues.push('sfx.packs must be an object of packId → "priority" | "normal"; it was ignored')
    return {}
  }
  const out = {}
  for (const [packId, state] of Object.entries(value)) {
    if (!packId.trim()) continue
    if (state === 'priority' || state === 'normal') out[packId] = state
    else issues.push(`sfx.packs["${packId}"] is "${String(state)}"; expected "priority" or "normal"`)
  }
  return out
}

/** Validate/repair a candidate config and report what was changed. */
export function normalizeConfig(input) {
  const issues = []
  const raw = isPlainObject(input) ? input : {}
  if (!isPlainObject(input)) issues.push('config is not a JSON object; defaults are used')

  const toolsRaw = isPlainObject(raw.tools) ? raw.tools : {}
  const tools = {}
  for (const id of TOOL_IDS) {
    const value = toolsRaw[id]
    if (value === undefined) {
      tools[id] = true
    } else if (typeof value === 'boolean') {
      tools[id] = value
    } else {
      issues.push(`tools.${id} must be a boolean; using true`)
      tools[id] = true
    }
  }

  const uiRaw = isPlainObject(raw.ui) ? raw.ui : {}
  const language = UI_LANGUAGES.includes(uiRaw.language) ? uiRaw.language : DEFAULTS.ui.language
  if (uiRaw.language !== undefined && language !== uiRaw.language) issues.push(`ui.language "${String(uiRaw.language)}" is unknown; using "${language}"`)
  // The first-run guide is versioned, not boolean: a later release can raise the
  // number and show only the new steps to someone who already finished v1.
  const onboardedVersion = Math.round(clampNumber(uiRaw.onboardedVersion, 0, 999, DEFAULTS.ui.onboardedVersion))

  const ttsRaw = isPlainObject(raw.tts) ? raw.tts : {}
  const provider = PROVIDERS.includes(ttsRaw.provider) ? ttsRaw.provider : DEFAULTS.tts.provider
  if (ttsRaw.provider !== undefined && provider !== ttsRaw.provider) issues.push(`tts.provider "${String(ttsRaw.provider)}" is unknown; using "${provider}"`)
  const edgeRaw = isPlainObject(ttsRaw.edge) ? ttsRaw.edge : {}
  const mimoRaw = isPlainObject(ttsRaw.mimo) ? ttsRaw.mimo : {}
  const deepseekRaw = isPlainObject(ttsRaw.deepseek) ? ttsRaw.deepseek : {}

  const singingRaw = isPlainObject(raw.singing) ? raw.singing : {}
  const singingDevice = SINGING_DEVICES.includes(singingRaw.device) ? singingRaw.device : DEFAULTS.singing.device
  if (singingRaw.device !== undefined && singingDevice !== singingRaw.device) issues.push(`singing.device "${String(singingRaw.device)}" is unknown; using "${singingDevice}"`)

  const earsRaw = isPlainObject(raw.ears) ? raw.ears : {}
  const earsLanguage = EARS_LANGUAGES.includes(earsRaw.language) ? earsRaw.language : DEFAULTS.ears.language
  if (earsRaw.language !== undefined && earsLanguage !== earsRaw.language) {
    issues.push(`ears.language "${String(earsRaw.language)}" is unknown; using "${earsLanguage}"`)
  }

  const musicRaw = isPlainObject(raw.music) ? raw.music : {}
  const music = {
    font: typeof musicRaw.font === 'string' ? musicRaw.font.trim() : DEFAULTS.music.font,
    peakDb: musicRaw.peakDb === null ? null : clampNumber(musicRaw.peakDb, -60, 0, DEFAULTS.music.peakDb),
    sampleRate: Math.round(clampNumber(musicRaw.sampleRate, 8000, 192000, DEFAULTS.music.sampleRate)),
    tailSec: clampNumber(musicRaw.tailSec, 0, 60, DEFAULTS.music.tailSec),
  }

  // Scanned VST3 plugins. `path` is the identity: a duplicate path is dropped
  // rather than stored twice, and a missing name falls back to the folder name
  // so the settings page never shows a blank row.
  const vst3Raw = isPlainObject(raw.vst3) ? raw.vst3 : {}
  const vst3Plugins = []
  const seenVst3Paths = new Set()
  if (Array.isArray(vst3Raw.plugins)) {
    for (const [index, entry] of vst3Raw.plugins.entries()) {
      if (!isPlainObject(entry)) {
        issues.push(`vst3.plugins[${index}] is not an object; it was ignored`)
        continue
      }
      const path = typeof entry.path === 'string' ? entry.path.trim() : ''
      if (!path) {
        issues.push(`vst3.plugins[${index}].path must be a non-empty string; it was ignored`)
        continue
      }
      const key = path.toLowerCase()
      if (seenVst3Paths.has(key)) {
        issues.push(`vst3.plugins[${index}].path "${path}" is a duplicate; it was ignored`)
        continue
      }
      seenVst3Paths.add(key)
      const fallbackName = basename(path).replace(/\.vst3$/i, '') || path
      const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : fallbackName
      if (typeof entry.name !== 'string' || !entry.name.trim()) {
        issues.push(`vst3.plugins[${index}].name is empty; using "${name}"`)
      }
      const vendor = typeof entry.vendor === 'string' ? entry.vendor.trim() : ''
      if (entry.vendor !== undefined && typeof entry.vendor !== 'string') {
        issues.push(`vst3.plugins[${index}].vendor must be a string; using ""`)
      }
      vst3Plugins.push({ path, name, vendor })
    }
  } else if (vst3Raw.plugins !== undefined) {
    issues.push('vst3.plugins must be an array; it was ignored')
  }
  // 从列表里移除的内置插件：只记路径，文件不动。
  const vst3Hidden = []
  const seenHidden = new Set()
  if (Array.isArray(vst3Raw.hidden)) {
    for (const [index, entry] of vst3Raw.hidden.entries()) {
      const path = typeof entry === 'string' ? entry.trim() : ''
      if (!path) {
        issues.push(`vst3.hidden[${index}] must be a non-empty string; it was ignored`)
        continue
      }
      const key = path.toLowerCase()
      if (seenHidden.has(key)) continue
      seenHidden.add(key)
      vst3Hidden.push(path)
    }
  } else if (vst3Raw.hidden !== undefined) {
    issues.push('vst3.hidden must be an array; it was ignored')
  }
  const vst3Timbres = normalizeVst3Timbres(vst3Raw.timbres, issues)

  const sfxRaw = isPlainObject(raw.sfx) ? raw.sfx : {}
  const outputRaw = isPlainObject(raw.output) ? raw.output : {}
  const sourcesRaw = isPlainObject(raw.sources) ? raw.sources : {}
  const extraDirs = Array.isArray(sourcesRaw.extraDirs)
    ? sourcesRaw.extraDirs.filter((entry) => typeof entry === 'string' && entry.trim()).map((entry) => entry.trim())
    : []
  const scores = {}
  if (isPlainObject(sourcesRaw.scores)) {
    for (const [id, families] of Object.entries(sourcesRaw.scores)) {
      if (!isPlainObject(families)) continue
      const clean = {}
      for (const [family, score] of Object.entries(families)) {
        const number = Number(score)
        if (Number.isFinite(number)) clean[family] = Math.min(10, Math.max(1, Math.round(number)))
      }
      if (Object.keys(clean).length) scores[id] = clean
    }
  }

  return {
    issues,
    config: {
      version: CONFIG_VERSION,
      tools,
      ui: {
        language,
        onboardedVersion,
      },
      tts: {
        provider,
        previewText: text(ttsRaw.previewText, DEFAULTS.tts.previewText, 2000),
        edge: {
          voice: typeof edgeRaw.voice === 'string' && edgeRaw.voice.trim() ? edgeRaw.voice.trim() : DEFAULTS.tts.edge.voice,
          rate: normalizePercentText(edgeRaw.rate, DEFAULTS.tts.edge.rate),
          pitch: normalizeHzText(edgeRaw.pitch, DEFAULTS.tts.edge.pitch),
          volume: normalizePercentText(edgeRaw.volume, DEFAULTS.tts.edge.volume),
          proxy: typeof edgeRaw.proxy === 'string' ? edgeRaw.proxy.trim() : '',
        },
        mimo: {
          baseUrl: text(mimoRaw.baseUrl, DEFAULTS.tts.mimo.baseUrl, 300).replace(/\/+$/, ''),
          model: text(mimoRaw.model, DEFAULTS.tts.mimo.model, 120),
          voice: text(mimoRaw.voice, DEFAULTS.tts.mimo.voice, 120),
          proxy: typeof mimoRaw.proxy === 'string' ? mimoRaw.proxy.trim() : '',
          timeoutSec: Math.round(clampNumber(mimoRaw.timeoutSec, 10, 600, DEFAULTS.tts.mimo.timeoutSec)),
        },
        deepseek: {
          baseUrl: text(deepseekRaw.baseUrl, DEFAULTS.tts.deepseek.baseUrl, 300).replace(/\/+$/, ''),
          voice: text(deepseekRaw.voice, DEFAULTS.tts.deepseek.voice, 120),
          proxy: typeof deepseekRaw.proxy === 'string' ? deepseekRaw.proxy.trim() : '',
          timeoutSec: Math.round(clampNumber(deepseekRaw.timeoutSec, 10, 600, DEFAULTS.tts.deepseek.timeoutSec)),
        },
      },
      singing: {
        voicebank: typeof singingRaw.voicebank === 'string' && singingRaw.voicebank.trim()
          ? singingRaw.voicebank.trim()
          : DEFAULTS.singing.voicebank,
        device: singingDevice,
        idleSec: Math.round(clampNumber(singingRaw.idleSec, 0, 3600, DEFAULTS.singing.idleSec)),
      },
      ears: {
        language: earsLanguage,
        threads: Math.round(clampNumber(earsRaw.threads, 1, 32, DEFAULTS.ears.threads)),
      },
      music,
      vst3: { plugins: vst3Plugins, hidden: vst3Hidden, timbres: vst3Timbres },
      sfx: {
        sampleRate: Math.round(clampNumber(sfxRaw.sampleRate, 8000, 192000, DEFAULTS.sfx.sampleRate)),
        packs: normalizePackPriorities(sfxRaw.packs, issues),
      },
      output: {
        dir: typeof outputRaw.dir === 'string' ? outputRaw.dir.trim() : '',
      },
      sources: { extraDirs, scores },
    },
  }
}

/**
 * 音色表：按插件路径分组，路径是唯一键。扫描结果由 audio/vst3-presets.js 写入；
 * 这里只做形状校验，坏条目丢掉而不是让整份配置读不进来。
 */
function normalizeVst3Timbres(value, issues) {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    issues.push('vst3.timbres must be an array; it was ignored')
    return []
  }
  const out = []
  const seen = new Set()
  for (const [index, entry] of value.entries()) {
    if (!isPlainObject(entry)) {
      issues.push(`vst3.timbres[${index}] is not an object; it was ignored`)
      continue
    }
    const path = typeof entry.path === 'string' ? entry.path.trim() : ''
    if (!path) {
      issues.push(`vst3.timbres[${index}].path must be a non-empty string; it was ignored`)
      continue
    }
    const key = path.toLowerCase()
    if (seen.has(key)) {
      issues.push(`vst3.timbres[${index}].path "${path}" is a duplicate; it was ignored`)
      continue
    }
    seen.add(key)
    const timbres = []
    for (const item of Array.isArray(entry.timbres) ? entry.timbres : []) {
      if (!isPlainObject(item)) continue
      const id = typeof item.id === 'string' ? item.id.trim() : ''
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      if (!id || !name) continue
      const timbre = {
        id,
        name,
        category: typeof item.category === 'string' ? item.category.trim() : '',
        type: typeof item.type === 'string' ? item.type.trim() : '',
      }
      // 参数型音色没有状态文件：它描述一个具名程序参数取值，三个字段必须留住，
      // 否则 probe 写进来的音色下一次读配置就没了。
      if (item.kind === 'parameter') {
        const parameter = typeof item.parameter === 'string' ? item.parameter.trim() : ''
        const value = typeof item.value === 'string' ? item.value.trim() : ''
        if (!parameter || !value) continue
        timbres.push({ ...timbre, kind: 'parameter', parameter, value })
        continue
      }
      timbres.push({ ...timbre, statePath: typeof item.statePath === 'string' ? item.statePath.trim() : '' })
    }
    out.push({ path, timbres })
  }
  return out
}

function normalizePercentText(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return `${value >= 0 ? '+' : ''}${value}%`
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return fallback
  return /^[+-]/.test(raw) ? raw : `+${raw}`
}

function normalizeHzText(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return `${value >= 0 ? '+' : ''}${value}Hz`
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return fallback
  if (/[a-z]/i.test(raw)) return raw
  return `${Number(raw) >= 0 ? '+' : ''}${raw}Hz`
}

let cache = { path: null, mtimeMs: 0, size: 0, value: null }

const configListeners = new Set()

/**
 * Observe successful config writes.
 *
 * `updateConfig` and `resetConfig` are the only writers, so a listener here sees
 * every change the settings page makes. The tool switches use it to swap their
 * own registration: DSH no longer decides per step whether a tool takes part, so
 * a tool that is switched off has to leave the registry itself.
 *
 * A listener that throws must not fail the write that fired it, so failures are
 * swallowed here rather than returned to the settings page.
 */
export function onConfigChange(listener) {
  if (typeof listener !== 'function') return () => {}
  configListeners.add(listener)
  return () => configListeners.delete(listener)
}

function notifyConfigChange(config) {
  for (const listener of [...configListeners]) {
    try {
      listener(config)
    } catch {
      // A broken observer must not fail the write it observed.
    }
  }
}

/**
 * Read the shared config. A missing file is normal: defaults are returned and
 * saved lazily by the first write (the settings page), never by a tool call.
 */
export async function readConfig() {
  const path = configPath()
  let info = null
  try {
    info = await stat(path)
  } catch {
    const normalized = normalizeConfig(DEFAULTS)
    return { path, config: normalized.config, issues: [], exists: false, mtimeMs: 0 }
  }
  if (cache.path === path && cache.mtimeMs === info.mtimeMs && cache.size === info.size && cache.value) {
    return { path, config: cache.value.config, issues: cache.value.issues, exists: true, mtimeMs: info.mtimeMs }
  }
  let parsed
  let issues = []
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    parsed = {}
    issues.push(`existing config could not be parsed (${error instanceof Error ? error.message : String(error)}); defaults are used`)
  }
  const normalized = normalizeConfig(parsed)
  issues = [...issues, ...normalized.issues]
  cache = { path, mtimeMs: info.mtimeMs, size: info.size, value: { config: normalized.config, issues } }
  return { path, config: normalized.config, issues, exists: true, mtimeMs: info.mtimeMs }
}

/**
 * Read the shared config synchronously.
 *
 * The system prompt renders its text during request assembly, where DSH calls a
 * section's `text` function and uses the return value immediately — it never
 * awaits one, so an async function here would hand the harness a Promise and
 * break every conversation. This entry point exists for exactly that caller and
 * shares `cache` with {@link readConfig}, so a normal settings read and a prompt
 * render never parse the file twice.
 *
 * A missing or unreadable file is not an error: DEFAULTS are returned, which is
 * the same answer `readConfig` gives.
 */
export function readConfigSync() {
  const path = configPath()
  let info = null
  try {
    info = statSync(path)
  } catch {
    const normalized = normalizeConfig(DEFAULTS)
    return { path, config: normalized.config, issues: [], exists: false, mtimeMs: 0 }
  }
  if (cache.path === path && cache.mtimeMs === info.mtimeMs && cache.size === info.size && cache.value) {
    return { path, config: cache.value.config, issues: cache.value.issues, exists: true, mtimeMs: info.mtimeMs }
  }
  let parsed
  let issues = []
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    parsed = {}
    issues.push(`existing config could not be parsed (${error instanceof Error ? error.message : String(error)}); defaults are used`)
  }
  const normalized = normalizeConfig(parsed)
  issues = [...issues, ...normalized.issues]
  cache = { path, mtimeMs: info.mtimeMs, size: info.size, value: { config: normalized.config, issues } }
  return { path, config: normalized.config, issues, exists: true, mtimeMs: info.mtimeMs }
}

async function writeConfigFile(path, config) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  await rename(temporary, path)
}

/**
 * Patch the shared config. Only known fields survive validation, so a bad
 * request cannot corrupt the file; the merged result is written atomically.
 */
export async function updateConfig(patch) {
  const current = await readConfig()
  const merged = merge(current.config, patch)
  const normalized = normalizeConfig(merged)
  const path = configPath()
  await writeConfigFile(path, normalized.config)
  cache = { path, mtimeMs: 0, size: 0, value: null }
  notifyConfigChange(normalized.config)
  return { path, config: normalized.config, issues: normalized.issues }
}

export async function resetConfig() {
  const normalized = normalizeConfig(DEFAULTS)
  const path = configPath()
  await writeConfigFile(path, normalized.config)
  cache = { path, mtimeMs: 0, size: 0, value: null }
  notifyConfigChange(normalized.config)
  return { path, config: normalized.config }
}

/** Resolve the output directory for tools (config override wins). */
export async function configuredOutputDir() {
  const { config } = await readConfig()
  return config.output.dir || ''
}
