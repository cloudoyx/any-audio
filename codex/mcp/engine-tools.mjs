// 把 DSH 的工具原样接进来：它们的定义就是 {name, description, parameters, execute}，
// 区别只在"工作空间从哪来"——DSH 从宿主会话取，这里从参数取。
import { musicToolDefinition } from '../../src/tools/music.js';
import { sfxToolDefinition } from '../../src/tools/sfx.js';
import { singToolDefinition } from '../../src/tools/sing.js';
import { earsToolDefinition } from '../../src/tools/ears.js';
import { sourcesToolDefinition } from '../../src/tools/sources.js';
import { projectToolDefinition } from '../../src/tools/project.js';
import { ttsToolDefinition } from '../../src/tools/tts.js';
import { readiness } from './readiness.mjs';
import { ensureBridge } from './bridge-control.mjs';
import { collectReminders } from './reminders.mjs';
import { ttsFailureResponse } from '../../src/audio/tts-providers.js';
import path from 'node:path';

const DEFINITIONS = [
  { definition: projectToolDefinition, engine: null },
  { definition: musicToolDefinition, engine: 'music' },
  { definition: sfxToolDefinition, engine: null },
  { definition: singToolDefinition, engine: 'singing' },
  { definition: sourcesToolDefinition, engine: null },
  { definition: ttsToolDefinition, engine: null },
  // Ears carries no host-side gate: its own failure already names the exact
  // components that are missing and points at the settings page, and a gate
  // here would block a task the installed parts could still finish (a split
  // only needs `separate`, for instance).
  { definition: earsToolDefinition, engine: null },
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

// 开工前先看环境，缺了只给设置页链接，不替用户装或改配置。
const PREFLIGHT = '开工前先调用 anyaudio_settings 检查环境（配音 / 音源 / 音效库 / 歌声运行时 / 耳朵）。按谱演唱看 singing.synthesis.ready，换声看 singing.conversion.ready。anyaudio_sing 的 voices 和 inspect 可直接查询。另一个例外是 anyaudio_ears 单独调用 tasks:["score_coord"]：它只核谱面，不需要任何音频或耳朵运行环境，不要为它调用 anyaudio_settings。同样不需要调用 anyaudio_settings 或耳朵环境的是单独调用 tasks:["history"] 查已有检查历史（纯查询，即使传 refresh:true 也不跑模型）。缺资源时把返回的 settingsUrl 当链接给用户，让用户自己去设置页配置；不要先写谱、不要代为安装、不要问"是否同意安装"。 ';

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
      // 纯谱面协调与查历史不检查耳朵环境，也不收集会触发环境探测的配音/音效提醒。
      const requestedEarsTasks = definition.name === 'anyaudio_ears'
        ? (Array.isArray(args?.tasks) && args.tasks.length ? args.tasks : ['separate', 'transcribe', 'score'])
        : [];
      const scoreCoordCall = definition.name === 'anyaudio_ears' && requestedEarsTasks.includes('score_coord');
      const historyOnly = definition.name === 'anyaudio_ears' && requestedEarsTasks.length === 1 && requestedEarsTasks[0] === 'history';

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

      // 配音的失败条件由引擎层统一判定：宿主不支持 / 缺密钥 / 音色归属错误，
      // 各自给出 code/message，且只给设置页链接。engine 必须留 null，
      // 否则会掉进没有 tts 项的 MISSING 表，门禁也会在参数解析前拦死 Edge。
      if (definition.name === 'anyaudio_tts') {
        const ready = await readiness();
        const item = ready.items.tts;
        if (item?.unavailable) {
          return {
            ...ttsFailureResponse('unsupported', { provider: ready.provider }),
            next: '把 settingsUrl 作为可点击链接发给用户，请他自己在设置页换引擎；不要代为修改配置。',
            settingsUrl: await settingsLink(root),
          };
        }
        if (item?.state === 'missing') {
          return {
            ...ttsFailureResponse('missing_key', { provider: ready.provider }),
            next: '把 settingsUrl 作为可点击链接发给用户，请他自己在设置页填密钥；不要代为修改配置。',
            settingsUrl: await settingsLink(root),
          };
        }
      }

      // 硬缺失：缺环境就别让它崩在渲染里，直接说缺什么、去哪配。
      if (definition.name === 'anyaudio_sing' && args.mode === 'convert') {
        const { conversion } = (await readiness()).items.singing;
        if (!conversion.ready) {
          return { ok: false, code: conversion.installed ? 'svc_missing_voice' : 'svc_missing_runtime',
            message: conversion.message, next: NEXT, settingsUrl: await settingsLink(root) };
        }
      } else if (engine && !(definition.name === 'anyaudio_sing' && ['voices','inspect'].includes(args.mode))) {
        const ready = await readiness();
        if (engine === 'singing' ? !ready.items.singing.synthesis.ready : ready.items[engine]?.state === 'missing') {
          return { ok: false, ...MISSING[engine], next: NEXT, settingsUrl: await settingsLink(root) };
        }
      }

      // 耳朵只在这个调用真的要模型时才挡：体检不需要任何环境，挡了就等于把
      // 能做的事实测量也说成"没装"。基础环境在、只差某一项时，工具自己会点名
      // 这次任务缺哪一项，比这一层猜得准。
      if (definition.name === 'anyaudio_ears') {
        // score_coord 混用时由核心参数校验直接报“不能混用”；宿主不提前拿模型门禁或设置页链接把它拦成环境错误。
        const needsModels = !historyOnly && !scoreCoordCall && requestedEarsTasks.some((task) => task !== 'checkup');
        const ready = needsModels ? await readiness() : null;
        const ears = ready?.items?.ears;
        if (needsModels && ears?.state === 'missing') {
          return {
            ok: false,
            code: 'ears_missing_environment',
            message: '耳朵的运行环境还没装，分轨、听写、识谱都还做不了。体检、查历史和纯谱面协调不需要它：用 tasks:["checkup"] 可以测量已保存的工程，用 tasks:["history"] 可以查询已有检查结果，用单独的 tasks:["score_coord"] 可以只核谱面。',
            missing: ears.missing,
            next: NEXT,
            settingsUrl: await settingsLink(root),
          };
        }
      }

      let result;
      try {
        result = await definition.execute(args, { agent: { workspaceRoot: root } });
      } catch (error) {
        // A half-installed ears environment fails inside the job rather than at
        // the gate above, and the person still needs the settings link — not
        // just a sentence telling them to go there.
        if (definition.name === 'anyaudio_ears'
          && (error?.code === 'MISSING_COMPONENT' || error?.code === 'ENV_MISSING')) {
          const ready = await readiness();
          return {
            ok: false,
            code: 'ears_missing_component',
            message: error.message,
            missing: ready.items.ears?.missing ?? [],
            next: NEXT,
            settingsUrl: await settingsLink(root),
          };
        }
        throw error;
      }
      // 音色归属错误在引擎层判定（DSH 没有设置页 URL）；MCP 宿主补上链接。
      if (definition.name === 'anyaudio_tts' && result && result.ok === false && !result.settingsUrl) {
        result.settingsUrl = await settingsLink(root);
      }
      const modelFreeEars = definition.name === 'anyaudio_ears' && requestedEarsTasks.every((task) => task === 'checkup' || task === 'history' || task === 'score_coord');
      const reminders = scoreCoordCall || historyOnly || modelFreeEars ? [] : await collectReminders(root, ['tts', 'sfx']);
      if (reminders.length > 0 && result && typeof result === 'object') result.reminders = reminders;
      return result;
    },
  }));
}
