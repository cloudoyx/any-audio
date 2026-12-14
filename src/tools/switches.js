/**
 * Which optional tools the person left switched on.
 *
 * This is the single source of truth for all three hosts. The answer lives in
 * the `tools` block of the shared config file (`~/.dsh/anyaudio/config.json`
 * for DSH, `%LOCALAPPDATA%\AnyAudio\<host>` for the MCP hosts). Only the way each
 * host applies it differs, because their host contracts differ:
 *
 * - DSH keeps a tool out of the registry entirely: `registerAllTools` registers
 *   only the enabled tools and re-registers when a write changes a switch (see
 *   `onConfigChange`), because the host no longer takes a per-step predicate.
 * - An MCP server filters its own `tools/list` on every request.
 *
 * Both paths call {@link isToolNameEnabled} / {@link isToolEnabled} below, so the
 * rules cannot drift apart.
 */
import { readConfigSync } from '../config.js'

/** Config ids of the six switchable tools, in the order they are listed. */
export const TOGGLEABLE_TOOL_IDS = ['music', 'sfx', 'tts', 'sing', 'sources', 'ears']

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
  anyaudio_ears: 'ears',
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
 * Read the switches without awaiting.
 *
 * Synchronous on purpose. An MCP server answers `tools/list` inside one JSON-RPC
 * turn; answering it from a Promise left Codex's client with an empty tool list,
 * which is how the first version of this feature broke both MCP hosts.
 * `readConfigSync` shares its cache with the async reader.
 *
 * A failed read returns `null`, and every caller reads that as "everything on":
 * hiding a tool the person never turned off is worse than showing an extra one.
 */
export function readToolSwitches() {
  try {
    return readConfigSync().config
  } catch {
    return null
  }
}

/** Keep only the tools whose switch is on; a failed read keeps every tool. */
export function filterEnabledTools(tools, config) {
  if (!config) return tools
  return tools.filter((tool) => isToolNameEnabled(config, tool.name))
}

/** Read the switches and return the surviving tools in one call (MCP hosts). */
export function enabledTools(tools) {
  return filterEnabledTools(tools, readToolSwitches())
}
