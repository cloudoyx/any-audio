import { whenToolEnabled } from './switches.js'
import { registerMusicTool } from './music.js'
import { registerProjectTool } from './project.js'
import { registerSingTool } from './sing.js'
import { registerSfxTool } from './sfx.js'
import { registerSourcesTool } from './sources.js'
import { registerTtsTool } from './tts.js'

// The predicate and the rules live in switches.js, so DSH and the two MCP hosts
// cannot drift apart. `project` carries no `when`: it has no switch and must stay
// registered, because the other tools refuse to work without a project.
export const TOOL_REGISTRARS = [
  ['anyaudio_music', registerMusicTool, whenToolEnabled('anyaudio_music')],
  ['anyaudio_sing', registerSingTool, whenToolEnabled('anyaudio_sing')],
  ['anyaudio_tts', registerTtsTool, whenToolEnabled('anyaudio_tts')],
  ['anyaudio_sfx', registerSfxTool, whenToolEnabled('anyaudio_sfx')],
  ['anyaudio_sources', registerSourcesTool, whenToolEnabled('anyaudio_sources')],
  ['anyaudio_project', registerProjectTool, null],
]

export function registerAllTools(ctx, log = () => {}) {
  let registered = 0
  for (const [name, register, when] of TOOL_REGISTRARS) {
    try {
      // Passing `{ when: undefined }` would be the same as passing nothing, but
      // omitting the argument entirely keeps the project's registration byte-identical
      // to what it was before this feature.
      if (when === null) register(ctx)
      else register(ctx, { when })
      registered++
    } catch (error) {
      log(`could not register ${name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return registered
}

export { sourcesToolDefinition } from './sources.js'
export { musicToolDefinition } from './music.js'
export { projectToolDefinition } from './project.js'
export { singToolDefinition } from './sing.js'
export { sfxToolDefinition } from './sfx.js'
export { ttsToolDefinition } from './tts.js'
