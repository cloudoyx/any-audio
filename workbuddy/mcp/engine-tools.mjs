// 把 DSH 那四个工具原样接进来：它们的定义就是 {name, description, parameters, execute}，
// 区别只在"工作空间从哪来"——DSH 从宿主会话取，这里从参数取。
import { musicToolDefinition } from '../../src/tools/music.js';
import { sfxToolDefinition } from '../../src/tools/sfx.js';
import { singToolDefinition } from '../../src/tools/sing.js';
import { sourcesToolDefinition } from '../../src/tools/sources.js';
import { readiness } from './readiness.mjs';
import { ensureBridge } from './bridge-control.mjs';

const DEFINITIONS = [
  { definition: musicToolDefinition, engine: 'music' },
  { definition: sfxToolDefinition, engine: 'sfx' },
  { definition: singToolDefinition, engine: 'singing' },
  { definition: sourcesToolDefinition, engine: null },
];

const MISSING = {
  music: {
    code: 'music_missing_soundfont',
    message: '还没有安装任何音源，编曲会渲染不出声音。',
  },
  sfx: {
    code: 'sfx_missing_packs',
    message: '音效库是空的，先装一个音效包再用音效工具。',
  },
  singing: {
    code: 'singing_missing_runtime',
    message: '歌声引擎还没装（需要 Python 运行时与声库）。',
  },
};

function withWorkspace(parameters) {
  const base = parameters && typeof parameters === 'object' ? parameters : { type: 'object', properties: {} };
  return {
    ...base,
    properties: {
      ...(base.properties ?? {}),
      workspaceRoot: { type: 'string', description: '当前任务的工作空间绝对路径' },
    },
  };
}

async function settingsLink(workspaceRoot) {
  const info = await ensureBridge({ workspaceRoot });
  return `${info.url}settings`;
}

export function engineTools() {
  return DEFINITIONS.map(({ definition, engine }) => ({
    name: definition.name,
    description: definition.description,
    inputSchema: withWorkspace(definition.parameters),
    async run(args) {
      const root = args?.workspaceRoot || process.env.ANYAUDIO_WORKSPACE;
      if (typeof root !== 'string' || !root.trim()) throw new Error('workspaceRoot is required');

      // 硬缺失：缺环境就别让它崩在渲染里，直接说缺什么、去哪配。
      if (engine) {
        const ready = await readiness();
        const state = ready.items[engine]?.state;
        const vst3 = ready.items.vst3?.state;
        const covered = engine === 'music' && vst3 === 'ready';
        if (state === 'missing' && !covered) {
          return { ok: false, ...MISSING[engine], settingsUrl: await settingsLink(root) };
        }
      }

      const result = await definition.execute(args, { agent: { workspaceRoot: root } });
      return result;
    },
  }));
}
