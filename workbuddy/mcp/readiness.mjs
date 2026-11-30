// 就绪状态：现在缺什么、缺的东西是不是"不装就干不了"。
// 事实在这里算，提示过没有记在引擎的状态文件里。
import { readConfig } from '../../src/config.js';
import { listFonts } from '../../src/audio/fonts.js';
import { listPacks } from '../../src/audio/sfx-library.js';
import { singingStatus } from '../../src/audio/singing-install.js';
import { vst3Status } from '../../src/audio/vst3-install.js';
import { readStatus } from '../../src/status.js';
import { getCredential } from '../credentials.mjs';

const PROVIDER_KEYS = { mimo: 'MIMO_API_KEY', deepseek: 'DEEPSEEK_API_KEY' };

async function safe(fn, fallback) {
  try {
    return await fn();
  } catch {
    return fallback;
  }
}

export async function readiness() {
  const status = await readStatus();
  const { config } = await safe(() => readConfig(), { config: null });
  const provider = config?.tts?.provider ?? 'edge';

  let tts = 'ready';
  if (provider !== 'edge') {
    const ref = PROVIDER_KEYS[provider];
    const key = ref ? await safe(() => getCredential(ref), null) : null;
    tts = key ? 'ready' : 'missing';
  }

  const fonts = await safe(() => listFonts(), []);
  const packs = await safe(() => listPacks(), []);
  const singing = await safe(() => singingStatus(), null);
  const vst3 = await safe(() => vst3Status(), null);

  const notified = (key) => status.items[key]?.notified === true;

  return {
    provider,
    items: {
      tts: { state: tts, provider, engine: 'tts', notified: notified('tts') },
      music: { state: fonts.length > 0 ? 'ready' : 'missing', count: fonts.length, engine: 'music', notified: notified('music') },
      sfx: { state: packs.length > 0 ? 'ready' : 'missing', count: packs.length, engine: 'sfx', notified: notified('sfx') },
      singing: { state: singing?.installed ? 'ready' : 'missing', engine: 'singing', notified: notified('singing') },
      vst3: { state: vst3?.installed ? 'ready' : 'missing', engine: 'vst3', notified: notified('vst3') },
    },
  };
}

export function hardMissing(items) {
  return Object.entries(items).filter(([, item]) => item.state === 'missing');
}
