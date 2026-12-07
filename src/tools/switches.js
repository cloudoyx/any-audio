/**
 * Which optional tools the person left switched on.
 *
 * Every host shares one answer: the `tools` block of the shared config file
 * (`~/.dsh/anyaudio/config.json` for DSH, `%LOCALAPPDATA%\AnyAudio\<host>` for
 * the MCP hosts). DSH applies it through `ctx.tools.register(..., { when })`;
 * an MCP server has no such mechanism and filters its own `tools/list`, which
 * is why the decision lives here instead of inside one host's entry point.
 */
import { readConfig, readConfigSync } from '../config.js'

/** Config ids of the five switchable tools, in the order they are listed. */
export const TOGGLEABLE_TOOL_IDS = ['music', 'sfx', 'tts', 'sing', 'sources']

/**
 * Tool name → config id. `anyaudio_project` is absent on purpose: the project
 * has no switch and stays available whatever the config says.
 */
const TOOL_NAME_TO_ID = {
  anyaudio_music: 'music',
  anyaudio_sfx: 'sfx',
  anyaudio_tts: 'tts',
  anyaudio_sing: 'sing',
  anyaudio_sources: 'sources',
}

/** Whether one config id is switched on. Unknown ids read as on. */
export function isToolEnabled(config, id) {
  if (!TOOL_NAME_TO_ID[id] && !TOGGLEABLE_TOOL_IDS.includes(id)) return true
  return config?.tools?.[id] !== false
}

/** Whether a registered tool name is switched on. Anything unmapped stays on. */
export function isToolNameEnabled(config, name) {
  const id = TOOL_NAME_TO_ID[name]
  return id === undefined ? true : isToolEnabled(config, id)
}

/**
 * Read the switches for a caller that cannot await.
 *
 * MCP servers answer `tools/list` inside a synchronous JSON-RPC turn; making the
 * handler async let Codex's client see an empty tool list, so the switches are
 * read synchronously here. `readConfigSync` shares the cache with the async
 * reader, and a failed read means "everything on" — hiding a tool the person
 * never turned off is worse than showing an extra one.
 */
export function readToolSwitchesSync() {
  try {
    const { config } = readConfigSync()
    return { config, failed: false }
  } catch {
    return { config: null, failed: true }
  }
}

/**
 * Read the switches for a caller that can await.
 *
 * Same answer as {@link readToolSwitchesSync}; kept apart so callers state which
 * contract they need instead of awaiting a value that is always ready.
 */
export async function readToolSwitches() {
  return readToolSwitchesSync()
}

/** Keep only the tools whose switch is on; a failed read keeps every tool. */
export function filterEnabledTools(tools, config) {
  if (!config) return tools
  return tools.filter((tool) => isToolNameEnabled(config, tool.name))
}
