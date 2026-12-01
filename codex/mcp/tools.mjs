// Codex 这一层特有的三个入口；工程与制作类工具一律复用 DSH 的定义（见 engine-tools.mjs）。
// 工具清单与 WorkBuddy 版保持一致：anyaudio_settings / anyaudio_generate_voice / anyaudio_open_editor。
import { attachMaterialFile } from '../../src/project/attach.js';
import { synthesizeSpeech, resolveVoice } from '../../src/audio/tts-providers.js';
import { encodeWav } from '../../src/audio/wav.js';
import { readConfig } from '../../src/config.js';
import { getCredential } from '../credentials.mjs';
import { ensureBridge } from './bridge-control.mjs';
import { readiness, providerOffered } from './readiness.mjs';
import { collectReminders } from './reminders.mjs';
import { envCheck } from './env-check.mjs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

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
    description: '查看现在缺什么（配音 / 音源 / 音效 / 歌声），并返回设置页地址。任何音频制作开始前先调它：缺什么先说清楚、给链接，再决定能不能动手。',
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
    name: 'anyaudio_generate_voice',
    description: '生成一句配音并放进工程。引擎按设置页里的配置（Edge 免费、MiMo 需密钥），音色不传就用设置里的默认。',
    inputSchema: {
      type: 'object',
      properties: {
        ...WORKSPACE_PARAM,
        projectId: { type: 'string' },
        text: { type: 'string', description: '要念的文字' },
        voice: { type: 'string', description: '音色名，例如 zh-CN-XiaoxiaoNeural / 白桦；不传用设置里的默认' },
        trackName: { type: 'string', description: '轨道名，默认「配音」' },
        startSec: { type: 'number', description: '起点秒数，默认 0' },
      },
      required: ['workspaceRoot', 'projectId', 'text'],
    },
    async run(args) {
      const root = requireRoot(args);
      const text = String(args.text ?? '').trim();
      if (!text) throw new Error('text is required');

      // 以下每种都返回"缺什么 + 去哪配"，不要替用户改配置。
      const ready = await readiness();
      if (ready.items.tts.unavailable) {
        return {
          ok: false,
          code: 'tts_provider_unavailable',
          message: `当前配音引擎是 ${ready.provider}，这个插件不提供它，暂时不能生成配音。`,
          next: '把 settingsUrl 作为可点击链接发给用户，请他在设置页把引擎换成 Edge 或 MiMo；不要代为修改配置。',
          settingsUrl: await settingsLink(root),
        };
      }
      if (ready.items.tts.state === 'missing') {
        return {
          ok: false,
          code: 'tts_missing_key',
          message: `当前配音引擎是 ${ready.provider}，还没有配置密钥，暂时不能生成配音。`,
          next: '把 settingsUrl 作为可点击链接发给用户，请他自己在设置页里填密钥后再继续；不要代为配置，也不要弹出"是否同意安装/配置"的选项。',
          settingsUrl: await settingsLink(root),
        };
      }

      const { config } = await readConfig();
      const picked = resolveVoice({
        provider: ready.provider,
        voice: args.voice ?? config?.tts?.[ready.provider]?.voice,
        fallbackVoice: ready.provider === 'edge' ? 'zh-CN-XiaoxiaoNeural' : ready.provider === 'mimo' ? 'mimo_default' : 'stella',
      });
      // 音色名可以把引擎切走：切完再按这个插件的能力校验一次。
      if (!providerOffered(picked.provider)) {
        return {
          ok: false,
          code: 'tts_provider_unavailable',
          message: `音色「${picked.voice}」属于 ${picked.provider}，这个插件不提供该引擎。`,
          next: '把 settingsUrl 作为可点击链接发给用户，请他在设置页改选音色或引擎；不要代为修改配置。',
          settingsUrl: await settingsLink(root),
        };
      }
      // 密钥由插件自己存（设置页写的就是它），必须显式传给引擎，引擎只认参数里的。
      const keyRef = picked.provider === 'mimo' ? 'MIMO_API_KEY' : picked.provider === 'deepseek' ? 'DEEPSEEK_API_KEY' : null;
      const apiKey = keyRef ? await getCredential(keyRef) : null;
      const block = config?.tts?.[picked.provider] ?? {};
      const speech = await synthesizeSpeech({
        provider: picked.provider,
        voice: picked.voice,
        text,
        apiKey,
        model: block.model,
        baseUrl: block.baseUrl,
        proxy: block.proxy || undefined,
        timeoutSec: block.timeoutSec,
      });
      const dir = await mkdtemp(path.join(os.tmpdir(), 'anyaudio-voice-'));
      const file = path.join(dir, 'voice.wav');
      await writeFile(file, encodeWav({ channels: speech.channels, sampleRate: speech.sampleRate }));
      const placed = await attachMaterialFile(root, args.projectId, file, {
        kind: 'tts',
        trackName: args.trackName ?? '配音',
        category: 'tts',
        label: text.slice(0, 12),
        // 和 DSH 一致：不传起点就接在同一轨道上一句后面，而不是永远落在 0。
        startSec: args.startSec,
        autoStart: args.startSec === undefined,
        allowOverlap: args.startSec !== undefined,
        snapshot: { text, voice: picked.voice, provider: picked.provider },
        snapshotKind: 'tts',
        tool: 'anyaudio_generate_voice',
      });
      const result = {
        itemId: placed.clipId,
        voice: picked.voice,
        provider: picked.provider,
        durationSec: Number(placed.durationSec.toFixed(2)),
        startSec: placed.startSec,
      };

      // 软提醒随结果一起回去；怎么停下来问用户，由提示词规定。
      const reminders = await collectReminders(root, ['tts']);
      if (reminders.length > 0) result.reminders = reminders;
      return result;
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
