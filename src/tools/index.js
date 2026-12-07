import { readConfig } from '../config.js'
import { registerMusicTool } from './music.js'
import { registerProjectTool } from './project.js'
import { registerSingTool } from './sing.js'
import { registerSfxTool } from './sfx.js'
import { registerSourcesTool } from './sources.js'
import { registerTtsTool } from './tts.js'

/** A tool stays visible when its config cannot be read: a failed `when` would
 *  abort the whole model step, not just hide the tool. */
async function toolEnabled(id) {
  try {
    return (await readConfig()).config.tools?.[id] !== false
  } catch {
    return true
  }
}

export const TOOL_REGISTRARS = [
  ['anyaudio_music', registerMusicTool, () => toolEnabled('music')],
  ['anyaudio_sing', registerSingTool, () => toolEnabled('sing')],
  ['anyaudio_tts', registerTtsTool, () => toolEnabled('tts')],
  ['anyaudio_sfx', registerSfxTool, () => toolEnabled('sfx')],
  ['anyaudio_sources', registerSourcesTool, () => toolEnabled('sources')],
  // Project is permanent: no config field, no switches.
  ['anyaudio_project', registerProjectTool, async () => {
    try {
      await readConfig()
      return true
    } catch {
      return true
    }
  }],
]

export function registerAllTools(ctx, log = () => {}) {
  let registered = 0
  for (const [name, register, when] of TOOL_REGISTRARS) {
    try {
      register(ctx, { when })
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
