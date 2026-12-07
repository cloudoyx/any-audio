/**
 * Which optional tools the person left switched on.
 *
 * This is the single source of truth for all three hosts. The answer lives in
 * the `tools` block of the shared config file (`~/.dsh/anyaudio/config.json`
 * for DSH, `%LOCALAPPDATA%\AnyAudio\<host>` for the MCP hosts). Only the way each
 * host applies it differs, because their host contracts differ:
 *
 * - DSH registers with `ctx.tools.register(definition, { when })`, which it
 *   evaluates once per model step — so it needs one predicate per tool.
 * - An MCP server has no such mechanism and filters its own `tools/list`, so it
 *   needs the surviving list.
 *
 * Both paths call {@link isToolNameEnabled} / {@link isToolEnabled} below, so the
 * rules cannot drift apart.
 */
import { readConfigSync } from '../config.js'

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

/**
 * The `when` predicate for one tool, for a host that supports conditional
 * registration (DSH). A failed read enables the tool rather than failing the
 * model step: DSH turns a throwing `when` into TOOL_ACTIVATION_FAILED, which
 * aborts the whole turn instead of just hiding one tool.
 */
export function whenToolEnabled(name) {
  return () => {
    try {
      return isToolNameEnabled(readToolSwitches(), name)
    } catch {
      return true
    }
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
