// 工具实现：只调引擎里已有的工程能力，不碰宿主。
import { listProjects, readProject, saveProject, createProject, readMaterialIndex } from '../../src/project/store.js';
import { attachMaterialFile } from '../../src/project/attach.js';
import { ensureBridge } from './bridge-control.mjs';

function requireRoot(args) {
  const root = args?.workspaceRoot || process.env.ANYAUDIO_WORKSPACE;
  if (typeof root !== 'string' || !root.trim()) throw new Error('workspaceRoot is required');
  return root;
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
      const { item } = await attachMaterialFile(root, args.projectId, args.file, {
        kind: args.kind ?? 'other',
        trackName: args.trackName ?? '轨道',
        category: args.kind ?? 'other',
        label: args.label ?? null,
        startSec: args.startSec ?? 0,
        snapshot: { from: 'anyaudio_add_audio' },
        snapshotKind: 'tool',
      });
      return { itemId: item.id, trackId: item.trackId ?? null, startSec: item.startSec };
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
