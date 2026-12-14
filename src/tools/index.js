import { isToolNameEnabled, readToolSwitches } from './switches.js'
import { registerEarsTool } from './ears.js'
import { registerMusicTool } from './music.js'
import { registerProjectTool } from './project.js'
import { registerSingTool } from './sing.js'
import { registerSfxTool } from './sfx.js'
import { registerSourcesTool } from './sources.js'
import { registerTtsTool } from './tts.js'

// The predicate and the rules live in switches.js, so DSH and the two MCP hosts
// cannot drift apart. The third element is the config id whose switch decides
// whether the tool registers; `project` has none and must stay registered,
// because the other tools refuse to work without a project.
export const TOOL_REGISTRARS = [
  ['anyaudio_music', registerMusicTool, 'music'],
  ['anyaudio_sing', registerSingTool, 'sing'],
  ['anyaudio_tts', registerTtsTool, 'tts'],
  ['anyaudio_sfx', registerSfxTool, 'sfx'],
  ['anyaudio_sources', registerSourcesTool, 'sources'],
  ['anyaudio_ears', registerEarsTool, 'ears'],
  ['anyaudio_project', registerProjectTool, null],
]

/**
 * Register the enabled tools and keep the registry in step with the switches.
 *
 * DSH used to take a per-step `when` predicate and dropped it in 0.3.0: a tool
 * that should be hidden now has to be absent from the registry. So the registry
 * is the switch — register on the way in, dispose on the way out — and `sync()`
 * runs again after any config write, which is what makes a settings toggle take
 * effect without restarting the host.
 *
 * A registrar that throws is logged and retried on the next sync: one broken
 * tool must never take the others down with it, which is how a strict host
 * rejecting one schema once left whole sessions without the project tool.
 */
export function registerAllTools(ctx, log = () => {}, options = {}) {
  const honourSwitches = options.switches !== false
  const active = new Map()

  const wanted = (name) => {
    if (!honourSwitches) return true
    try {
      return isToolNameEnabled(readToolSwitches(), name)
    } catch {
      return true
    }
  }

  const drop = (name) => {
    const dispose = active.get(name)
    active.delete(name)
    if (typeof dispose !== 'function') return
    try {
      dispose()
    } catch (error) {
      log(`could not unregister ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const sync = () => {
    let added = 0
    let removed = 0
    for (const [name, register] of TOOL_REGISTRARS) {
      const want = wanted(name)
      if (want && !active.has(name)) {
        try {
          active.set(name, register(ctx) ?? null)
          added++
        } catch (error) {
          log(`could not register ${name}: ${error instanceof Error ? error.message : String(error)}`)
        }
      } else if (!want && active.has(name)) {
        drop(name)
        removed++
      }
    }
    return { added, removed }
  }

  const dispose = () => {
    for (const name of [...active.keys()]) drop(name)
  }

  const initial = sync()
  return {
    /** Tools the first sync registered. */
    count: initial.added,
    /** Tool names the registry holds right now. */
    active: () => [...active.keys()],
    sync,
    dispose,
  }
}

export { sourcesToolDefinition } from './sources.js'
export { musicToolDefinition } from './music.js'
export { projectToolDefinition } from './project.js'
export { singToolDefinition } from './sing.js'
export { sfxToolDefinition } from './sfx.js'
export { ttsToolDefinition } from './tts.js'
export { earsToolDefinition } from './ears.js'
