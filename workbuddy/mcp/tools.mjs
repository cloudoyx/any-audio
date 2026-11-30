// 工具实现：只调引擎里已有的工程能力，不碰宿主。
import { listProjects, readProject, saveProject, createProject, readMaterialIndex } from '../../src/project/store.js';
import { attachMaterialFile } from '../../src/project/attach.js';
import { synthesizeSpeech, resolveVoice } from '../../src/audio/tts-providers.js';
import { encodeWav } from '../../src/audio/wav.js';
import { readConfig } from '../../src/config.js';
import { markNotified } from '../../src/status.js';
import { getCredential } from '../credentials.mjs';
import { ensureBridge } from './bridge-control.mjs';
import { readiness } from './readiness.mjs';
import { collectReminders } from './reminders.mjs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function requireRoot(args) {
  const root = args?.workspaceRoot || process.env.ANYAUDIO_WORKSPACE;
  if (typeof root !== 'string' || !root.trim()) throw new Error('workspaceRoot is required');
  return root;
}

/** 设置页地址：先确保这个工作区的服务在跑，再拼页面地址。入口只属于 WorkBuddy 这一层。 */
async function settingsLink(workspaceRoot) {
  const info = await ensureBridge({ workspaceRoot });
  return `${info.url}settings`;
}

function compact(project, index) {
  return {
    id: project.id,
    name: project.name,
    sampleRate: project.sampleRate,
    tracks: project.tracks.map((track) => ({
      id: track.id,
      name: track.name,
      category: track.category,
      muted: track.muted,
      solo: track.solo,
      items: track.items.map((item) => ({
        id: item.id,
        label: item.label || null,
        material: item.material,
        startSec: item.startSec,
        durationSec: Number((item.outSec - item.inSec).toFixed(3)),
        gainDb: item.gainDb,
        pan: item.pan,
      })),
    })),
    materials: (index?.materials ?? []).map((material) => ({
      id: material.id,
      kind: material.kind,
      file: material.file,
      durationSec: material.durationSec,
      peakDb: material.peakDb ?? null,
    })),
    updatedAt: project.updatedAt,
  };
}

const WORKSPACE_PARAM = {
  workspaceRoot: { type: 'string', description: '当前任务的工作空间绝对路径' },
};

export const TOOLS = [
  {
    name: 'anyaudio_projects',
    description: '列出工作空间里已有的剪辑台工程（名字、时长、轨道数）。用户问“有哪些工程”时先调它。',
    inputSchema: { type: 'object', properties: { ...WORKSPACE_PARAM }, required: [] },
    async run(args) {
      const root = requireRoot(args);
      const projects = await listProjects(root);
      return projects.map((project) => ({
        id: project.id,
        name: project.name,
        durationSec: project.durationSec,
        trackCount: project.trackCount,
        materialCount: project.materialCount,
        modifiedAt: project.modifiedAt,
      }));
    },
  },
  {
    name: 'anyaudio_read',
    description: '读取一个剪辑台工程的完整结构：轨道、片段（位置、增益、时长）、素材。改之前先读。',
    inputSchema: {
      type: 'object',
      properties: { ...WORKSPACE_PARAM, projectId: { type: 'string', description: '工程 id' } },
      required: ['projectId'],
    },
    async run(args) {
      const project = await readProject(requireRoot(args), args.projectId);
      const index = await readMaterialIndex(requireRoot(args), args.projectId);
      return compact(project, index);
    },
  },
  {
    name: 'anyaudio_create',
    description: '在工作空间里新建一个空工程，返回工程 id。',
    inputSchema: {
      type: 'object',
      properties: { ...WORKSPACE_PARAM, name: { type: 'string', description: '工程名' } },
      required: ['name'],
    },
    async run(args) {
      const project = await createProject(requireRoot(args), { name: args.name });
      return { id: project.id, name: project.name };
    },
  },
  {
    name: 'anyaudio_add_audio',
    description: '把一个音频文件放进工程，并按指定起点落到轨道上。文件必须是工作空间之外的磁盘绝对路径。',
    inputSchema: {
      type: 'object',
      properties: {
        ...WORKSPACE_PARAM,
        projectId: { type: 'string' },
        file: { type: 'string', description: '音频文件绝对路径' },
        trackName: { type: 'string', description: '轨道名，例如 配音 / 音乐' },
        kind: { type: 'string', description: 'tts | music | sfx | ambience | foley | other' },
        startSec: { type: 'number', description: '片段在时间轴上的起点（秒）' },
        label: { type: 'string' },
      },
      required: ['projectId', 'file'],
    },
    async run(args) {
      const root = requireRoot(args);
      const placed = await attachMaterialFile(root, args.projectId, args.file, {
        kind: args.kind ?? 'other',
        trackName: args.trackName ?? '轨道',
        category: args.kind ?? 'other',
        label: args.label ?? null,
        startSec: args.startSec ?? 0,
        snapshot: { from: 'anyaudio_add_audio' },
        snapshotKind: 'tool',
      });
      return { itemId: placed.clipId, trackId: placed.trackId, startSec: placed.startSec, durationSec: placed.durationSec };
    },
  },
  {
    name: 'anyaudio_edit_clip',
    description: '修改一个已有片段：起点（秒）、增益（dB）、显示名。只改传进来的字段。',
    inputSchema: {
      type: 'object',
      properties: {
        ...WORKSPACE_PARAM,
        projectId: { type: 'string' },
        itemId: { type: 'string', description: '片段 id（anyaudio_read 里有）' },
        startSec: { type: 'number' },
        gainDb: { type: 'number' },
        label: { type: 'string' },
      },
      required: ['projectId', 'itemId'],
    },
    async run(args) {
      const root = requireRoot(args);
      const project = await readProject(root, args.projectId);
      let found = null;
      for (const track of project.tracks) {
        for (const item of track.items) {
          if (item.id === args.itemId) found = item;
        }
      }
      if (!found) throw new Error(`clip ${args.itemId} not found`);
      const changes = [];
      if (typeof args.startSec === 'number') {
        changes.push(`起点 ${found.startSec}s → ${args.startSec}s`);
        found.startSec = args.startSec;
      }
      if (typeof args.gainDb === 'number') {
        changes.push(`增益 ${found.gainDb}dB → ${args.gainDb}dB`);
        found.gainDb = args.gainDb;
      }
      if (typeof args.label === 'string') {
        found.label = args.label;
        changes.push(`改名 ${args.label}`);
      }
      await saveProject(root, project, { by: 'agent', note: `Agent 调整片段「${found.label || found.id}」：${changes.join('，')}` });
      return { itemId: found.id, startSec: found.startSec, gainDb: found.gainDb, label: found.label || null };
    },
  },
  {
    name: 'anyaudio_settings',
    description: '查看现在缺什么（配音 / 音源 / 音效 / 歌声），并返回设置页地址。任何音频制作开始前先调它：缺什么先说清楚、给链接，再决定能不能动手。',
    inputSchema: { type: 'object', properties: { ...WORKSPACE_PARAM }, required: [] },
    async run(args) {
      const root = requireRoot(args);
      const ready = await readiness();
      const reminders = await collectReminders(root);
      return { ...ready, reminders, settingsUrl: await settingsLink(root) };
    },
  },
  {
    name: 'anyaudio_generate_voice',
    description: '生成一句配音并放进工程（默认中文女声，走免费的 Edge 引擎，不需要密钥）。返回片段 id 与时长。',
    inputSchema: {
      type: 'object',
      properties: {
        ...WORKSPACE_PARAM,
        projectId: { type: 'string' },
        text: { type: 'string', description: '要念的文字' },
        voice: { type: 'string', description: '音色名，例如 zh-CN-XiaoxiaoNeural；不传用默认' },
        trackName: { type: 'string', description: '轨道名，默认「配音」' },
        startSec: { type: 'number', description: '起点秒数，默认 0' },
      },
      required: ['projectId', 'text'],
    },
    async run(args) {
      const root = requireRoot(args);
      const text = String(args.text ?? '').trim();
      if (!text) throw new Error('text is required');

      // 硬缺失：当前选的引擎没配密钥，不装就干不了——直接失败并指路。
      const ready = await readiness();
      if (ready.items.tts.unavailable) {
        return {
          ok: false,
          code: 'tts_provider_unavailable',
          message: `当前配音引擎是 ${ready.provider}，这个宿主不提供它，暂时不能生成配音。`,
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
      // 密钥由宿主自己存（设置页写的就是它），必须显式传给引擎，引擎只认参数里的。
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
        startSec: args.startSec ?? 0,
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
    description: '确保剪辑台的本地服务在运行，返回可以在右侧浏览器打开的地址。给用户链接前必须先调它。',
    inputSchema: {
      type: 'object',
      properties: { ...WORKSPACE_PARAM },
      required: [],
    },
    async run(args) {
      const root = requireRoot(args);
      const info = await ensureBridge({ workspaceRoot: root });
      return { url: `${info.url}editor`, port: info.port, reused: info.reused };
    },
  },
];
