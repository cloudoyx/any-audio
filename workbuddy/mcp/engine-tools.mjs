// 把 DSH 那四个工具原样接进来：它们的定义就是 {name, description, parameters, execute}，
// 区别只在"工作空间从哪来"——DSH 从宿主会话取，这里从参数取。
import { musicToolDefinition } from '../../src/tools/music.js';
import { sfxToolDefinition } from '../../src/tools/sfx.js';
import { singToolDefinition } from '../../src/tools/sing.js';
import { sourcesToolDefinition } from '../../src/tools/sources.js';
import { projectToolDefinition } from '../../src/tools/project.js';
import { readiness } from './readiness.mjs';
import { ensureBridge } from './bridge-control.mjs';
import { collectReminders } from './reminders.mjs';
import path from 'node:path';

const DEFINITIONS = [
  { definition: projectToolDefinition, engine: null },
  { definition: musicToolDefinition, engine: 'music' },
  { definition: sfxToolDefinition, engine: null },
  { definition: singToolDefinition, engine: 'singing' },
  { definition: sourcesToolDefinition, engine: null },
];

// 这两样没有兜底：缺了就真的做不了。
const MISSING = {
  music: {
    code: 'music_missing_soundfont',
    message: '本机还没有安装任何音源，编曲暂时渲染不出声音。',
  },
  singing: {
    code: 'singing_missing_runtime',
    message: '歌声引擎还没装（需要 Python 运行时与声库）。',
  },
};

// 缺资源时怎么回话：只给设置页链接，替用户装或问"要不要装"都不对。
const NEXT = '把 settingsUrl 作为可点击链接发给用户，请他自己在设置页里安装或配置后再继续；不要代为安装，不要弹出"是否同意安装"的选项，也不要先写谱或做别的前置工作。';

// 工具描述里就把顺序钉死：先看环境，缺了先给链接，再谈创作。
const PREFLIGHT = '开工前先调用 anyaudio_settings 检查环境（音源 / 音效库 / 歌声运行时）。缺资源时把返回的 settingsUrl 当链接给用户，让用户自己去设置页配置；不要先写谱、不要代为安装、不要问"是否同意安装"。 ';

function withWorkspace(parameters) {
  const base = parameters && typeof parameters === 'object' ? parameters : { type: 'object', properties: {} };
  const required = Array.isArray(base.required) ? base.required : [];
  return {
    ...base,
    properties: {
      ...(base.properties ?? {}),
      workspaceRoot: {
        type: 'string',
        description: '当前任务的工作空间的绝对路径（必填）',
      },
    },
    required: required.includes('workspaceRoot') ? required : [...required, 'workspaceRoot'],
  };
}

async function settingsLink(workspaceRoot) {
  const info = await ensureBridge({ workspaceRoot });
  return `${info.url}settings`;
}

export function engineTools() {
  return DEFINITIONS.map(({ definition, engine }) => ({
    name: definition.name,
    description: PREFLIGHT + definition.description,
    inputSchema: withWorkspace(definition.parameters),
    async run(args) {
      const root = args?.workspaceRoot || process.env.ANYAUDIO_WORKSPACE;
      if (typeof root !== 'string' || !root.trim()) throw new Error('workspaceRoot is required');
      if (!path.isAbsolute(root)) throw new Error(`workspaceRoot must be an absolute path, got "${root}"`);

      // 素材库的 install 会自己下载几十 MB，和"不替用户下载、只给设置页链接"的约定冲突。
      if (definition.name === 'anyaudio_sources' && args?.action === 'install') {
        return {
          ok: false,
          code: 'sources_install_manual',
          message: '音源的下载与安装请在设置页里做，这里不代为安装。',
          next: '把 settingsUrl 作为可点击链接发给用户，请他在设置页里安装或选择音源。',
          settingsUrl: await settingsLink(root),
        };
      }

      // 硬缺失：缺环境就别让它崩在渲染里，直接说缺什么、去哪配。
      if (engine) {
        const ready = await readiness();
        if (ready.items[engine]?.state === 'missing') {
          return { ok: false, ...MISSING[engine], next: NEXT, settingsUrl: await settingsLink(root) };
        }
      }

      const result = await definition.execute(args, { agent: { workspaceRoot: root } });
      const reminders = await collectReminders(root, ['tts', 'sfx']);
      if (reminders.length > 0 && result && typeof result === 'object') result.reminders = reminders;
      return result;
    },
  }));
}
