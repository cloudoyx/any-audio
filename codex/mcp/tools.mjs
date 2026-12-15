// Codex 这一层特有的两个入口；工程与制作类工具一律复用 DSH 的定义（见 engine-tools.mjs）。
// 工具清单与 WorkBuddy 版保持一致：anyaudio_settings / anyaudio_open_editor。
import path from 'node:path';
import { ensureBridge } from './bridge-control.mjs';
import { envCheck } from './env-check.mjs';
import { readiness } from './readiness.mjs';
import { collectReminders } from './reminders.mjs';

function requireRoot(args) {
  const root = args?.workspaceRoot || process.env.ANYAUDIO_WORKSPACE;
  if (typeof root !== 'string' || !root.trim()) throw new Error('workspaceRoot is required');
  // 相对路径会被解析到插件缓存目录，用户永远找不到——直接拒绝。
  if (!path.isAbsolute(root)) throw new Error(`workspaceRoot must be an absolute path, got "${root}"`);
  return root;
}

/** 设置页地址：先确保这个工作区的服务在跑，再拼页面地址。入口只属于 Codex 这一层。 */
async function settingsLink(workspaceRoot) {
  const info = await ensureBridge({ workspaceRoot });
  return `${info.url}settings`;
}

const WORKSPACE_PARAM = {
  workspaceRoot: { type: 'string', description: '当前任务的工作空间的绝对路径（必填）' },
};

export const TOOLS = [
  {
    name: 'anyaudio_settings',
    description: '查看现在缺什么（配音 / 音源 / 音效 / 歌声 / 耳朵），并返回设置页地址。任何音频制作开始前先调它：缺什么先说清楚、给链接，再决定能不能动手。',
    inputSchema: { type: 'object', properties: { ...WORKSPACE_PARAM }, required: ['workspaceRoot'] },
    async run(args) {
      const root = requireRoot(args);
      const ready = await readiness();
      const env = await envCheck();
      const reminders = await collectReminders(root);
      return {
        runtime: env.runtime,
        ffmpeg: env.ffmpeg,
        provider: ready.provider,
        items: ready.items,
        reminders,
        settingsUrl: await settingsLink(root),
      };
    },
  },
  {
    name: 'anyaudio_open_editor',
    description: '确保剪辑台的本地服务在运行，返回可以在应用内置浏览器打开的地址。给用户链接前必须先调它。',
    inputSchema: {
      type: 'object',
      properties: { ...WORKSPACE_PARAM },
      required: ['workspaceRoot'],
    },
    async run(args) {
      const root = requireRoot(args);
      const info = await ensureBridge({ workspaceRoot: root });
      return { url: `${info.url}editor`, port: info.port, reused: info.reused };
    },
  },
];
