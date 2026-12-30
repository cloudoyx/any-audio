// 就绪状态：每样东西「配过没有、能不能用、提过没有」。
// 硬缺失与软缺失分开：硬的是 state=missing 且没有替代路径；软的能用但没配过。
//
// 探测（字库 / 音效包 / 歌声 / VST3）会拉起 python，必须做两件事：
// 一是超时（在引擎侧的探测里），二是这里的短 TTL 缓存——一次工具调用只算一次。
import { readFile } from 'node:fs/promises';
import { readConfig, configPath } from '../../src/config.js';
import { listFonts } from '../../src/audio/fonts.js';
import { listPacks } from '../../src/audio/sfx-library.js';
import { singingStatus } from '../../src/audio/singing-install.js';
import { svcStatus } from '../../src/audio/svc-install.js';
import { vst3Status } from '../../src/audio/vst3-install.js';
import { earsStatus } from '../../src/audio/ears-install.js';
import { describeInstall } from '../../src/tools/ears.js';
import { readStatus } from '../../src/status.js';
import { getCredential } from '../credentials.mjs';
import { HOST_CAPABILITIES } from '../capabilities.mjs';

const PROVIDER_KEYS = { mimo: 'MIMO_API_KEY', deepseek: 'DEEPSEEK_API_KEY' };

// 这个宿主实际提供哪几项能力。DSH 不声明 → 不限；显式空数组 → 一项都不提供。
const caps = HOST_CAPABILITIES ?? {};
const offersTts = Array.isArray(caps.ttsProviders) ? new Set(caps.ttsProviders) : null;
const providerOffered = (id) => offersTts === null || offersTts.has(id);
export { providerOffered };
const offeredLabels = [...(offersTts ?? new Set(['edge', 'mimo', 'deepseek']))]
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

const PROBE_TTL_MS = 5_000;
let probeCache = { at: 0, value: null };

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

/** 四项磁盘/进程探测，结果缓存几秒，避免一次调用里重复拉起 python。 */
async function probes() {
  if (probeCache.value && Date.now() - probeCache.at < PROBE_TTL_MS) return probeCache.value;
  const [fonts, packsResult, singing, vst3, ears, svc] = await Promise.all([
    safe(() => listFonts(), []),
    safe(() => listPacks(), { packs: [] }),
    safe(() => singingStatus(), null),
    safe(() => vst3Status(), null),
    safe(() => earsStatus(), null),
    safe(() => svcStatus(), null),
  ]);
  // listPacks 返回 { root, packs, warnings }，不是数组。
  const packs = Array.isArray(packsResult) ? packsResult : (packsResult?.packs ?? []);
  const value = {
    fonts: Array.isArray(fonts) ? fonts : [],
    packs: Array.isArray(packs) ? packs : [],
    singingInstalled: Boolean(singing?.ready),
    svc,
    vst3Installed: Boolean(vst3?.ready),
    ears,
  };
  probeCache = { at: Date.now(), value };
  return value;
}

export async function readiness() {
  const status = await readStatus();
  const { config } = await safe(() => readConfig(), { config: null });
  const raw = await rawConfigFile();
  const provider = config?.tts?.provider ?? 'edge';
  const { fonts, packs, singingInstalled, vst3Installed, ears, svc } = await probes();
  const voices = svc?.voices?.filter(v => v.available).map(v => v.name) ?? [];
  // The reading side names its own missing parts, so the four labels live in
  // one place instead of being repeated by every host.
  const earsMissing = describeInstall(ears);
  const earsReady = earsMissing.length === 0;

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

  const notified = (key) => status.items[key]?.notified === true;

  // 音源：SoundFont 或 VST3 任一可用就算能编曲——两条路径同源，别让状态和门禁打架。
  const musicReady = fonts.length > 0 || vst3Installed;

  const items = {
    tts: { state: ttsState, provider, configured: ttsConfigured, unavailable: ttsUnavailable, engine: 'tts', notified: notified('tts') },
    music: {
      state: musicReady ? 'ready' : 'missing',
      count: fonts.length,
      configured: musicReady,
      vst3: vst3Installed,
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
      state: singingInstalled || (svc?.installed && voices.length) ? 'ready' : 'missing',
      configured: Boolean(singingInstalled || (svc?.installed && voices.length)),
      synthesis: { ready: singingInstalled },
      engine: 'singing',
      notified: notified('singing'),
      conversion: {
        installed: Boolean(svc?.installed), ready: Boolean(svc?.installed && voices.length), voices,
        message: !svc?.installed ? '请在唱歌设置中安装换声环境' : !voices.length ? '请在唱歌设置中添加可用声线' : '换声可用',
      },
    },
    ears: {
      // Optional by design: a song can be written and dubbed without it. The
      // missing list is what the agent turns into "install this from settings".
      state: earsReady ? 'ready' : (ears?.base?.installed ? 'partial' : 'missing'),
      configured: earsReady,
      missing: earsMissing,
      engine: 'ears',
      notified: notified('ears'),
    },
    vst3: {
      state: vst3Installed ? 'ready' : 'missing',
      configured: vst3Installed,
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

/** 测试或安装流程里用：强制下一次重新探测。 */
export function resetProbeCache() {
  probeCache = { at: 0, value: null };
}
