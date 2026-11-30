// 就绪状态：每样东西「配过没有、能不能用、提过没有」。
// 硬缺失与软缺失分开：硬的是 state=missing 且没有替代路径；软的能用但没配过。
import { readFile } from 'node:fs/promises';
import { readConfig, configPath } from '../../src/config.js';
import { listFonts } from '../../src/audio/fonts.js';
import { listPacks } from '../../src/audio/sfx-library.js';
import { singingStatus } from '../../src/audio/singing-install.js';
import { vst3Status } from '../../src/audio/vst3-install.js';
import { readStatus } from '../../src/status.js';
import { getCredential } from '../credentials.mjs';
import { HOST_CAPABILITIES } from '../capabilities.mjs';

const PROVIDER_KEYS = { mimo: 'MIMO_API_KEY', deepseek: 'DEEPSEEK_API_KEY' };

// 这个宿主实际提供的引擎（DSH 不声明，视为全提供）。
const OFFERED_PROVIDERS = Array.isArray(HOST_CAPABILITIES?.ttsProviders) ? new Set(HOST_CAPABILITIES.ttsProviders) : null;
const providerOffered = (id) => !OFFERED_PROVIDERS || OFFERED_PROVIDERS.has(id);
const offeredLabels = [...(OFFERED_PROVIDERS ?? new Set(['edge', 'mimo', 'deepseek']))]
  .filter((id) => id !== 'edge')
  .map((id) => (id === 'mimo' ? 'MiMo' : id === 'deepseek' ? 'DeepSeek' : id));

// 能用、但没配过就值得说一声的两样。音源与歌声没有"兜底"，不在此列。
const SOFT_KEYS = ['tts', 'sfx'];

const REMINDERS = {
  tts: {
    code: 'tts_not_configured',
    message: `现在用的是免费 Edge 配音引擎，能直接出声；想要更自然的音色，可以在设置页换成 ${offeredLabels.join(' / ') || '其它引擎'}。`,
  },
  sfx: {
    code: 'sfx_no_packs',
    message: '音效库还是空的，现在只能用合成音效；想要更真实的效果，可以在设置页装一个音效包。',
  },
};

async function safe(fn, fallback) {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

async function rawConfigFile() {
  try {
    return JSON.parse(await readFile(configPath(), 'utf8'));
  } catch {
    return null;
  }
}

export async function readiness() {
  const status = await readStatus();
  const { config } = await safe(() => readConfig(), { config: null });
  const raw = await rawConfigFile();
  const provider = config?.tts?.provider ?? 'edge';

  // 配音：显式写过引擎、或者填过任一家的密钥，都算"用户配过"。
  const ttsConfigured =
    Boolean(raw?.tts && typeof raw.tts === 'object' && (raw.tts.provider || raw.tts.edge || raw.tts.mimo || raw.tts.deepseek)) ||
    Boolean(await safe(() => getCredential(PROVIDER_KEYS[provider] ?? ''), null));

  let ttsState = 'ready';
  let ttsUnavailable = false;
  if (!providerOffered(provider)) {
    // 配置里选的是这个宿主不提供的引擎（例如 WorkBuddy 的 DeepSeek）。
    ttsState = 'missing';
    ttsUnavailable = true;
  } else if (provider !== 'edge') {
    const ref = PROVIDER_KEYS[provider];
    const key = ref ? await safe(() => getCredential(ref), null) : null;
    ttsState = key ? 'ready' : 'missing';
  }

  const fonts = await safe(() => listFonts(), []);
  const packs = await safe(() => listPacks(), []);
  const singing = await safe(() => singingStatus(), null);
  const vst3 = await safe(() => vst3Status(), null);

  const notified = (key) => status.items[key]?.notified === true;

  const items = {
    tts: { state: ttsState, provider, configured: ttsConfigured, unavailable: ttsUnavailable, engine: 'tts', notified: notified('tts') },
    music: {
      state: fonts.length > 0 ? 'ready' : 'missing',
      count: fonts.length,
      configured: fonts.length > 0,
      engine: 'music',
      notified: notified('music'),
    },
    sfx: {
      state: packs.length > 0 ? 'ready' : 'missing',
      count: packs.length,
      configured: packs.length > 0,
      engine: 'sfx',
      notified: notified('sfx'),
    },
    singing: {
      state: singing?.installed ? 'ready' : 'missing',
      configured: Boolean(singing?.installed),
      engine: 'singing',
      notified: notified('singing'),
    },
    vst3: {
      state: vst3?.installed ? 'ready' : 'missing',
      configured: Boolean(vst3?.installed),
      engine: 'vst3',
      notified: notified('vst3'),
    },
  };

  // 软提醒：能用、没配过、还没提过。
  const reminders = SOFT_KEYS.filter((key) => items[key] && !items[key].configured && !items[key].notified).map((key) => ({
    key,
    ...REMINDERS[key],
  }));

  return { provider, items, reminders };
}

export function hardMissing(items) {
  return Object.entries(items).filter(([, item]) => item.state === 'missing');
}
