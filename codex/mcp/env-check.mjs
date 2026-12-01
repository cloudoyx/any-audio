// 环境自检：这台机器上"还缺什么"。产品本来就需要这一个入口，
// 阶段 0 先只有它（外加一个临时的 debug_sleep），后续工具在此基础上长。
import { existsSync } from 'node:fs';
import path from 'node:path';
import { storagePath } from '../../src/storage.js';
import { configPath } from '../../src/config.js';
import { findFfmpeg } from '../../src/tools/shared.js';
import { readiness } from './readiness.mjs';

function pythonRuntime() {
  const file = storagePath('runtime', process.platform === 'win32' ? 'python.exe' : 'python');
  return { path: file, installed: existsSync(file) };
}

export async function envCheck() {
  const ready = await readiness();
  const ffmpeg = (() => {
    try {
      const found = findFfmpeg();
      return found ? { path: found.command, version: found.version ?? null } : null;
    } catch {
      return null;
    }
  })();

  const home = storagePath();
  const pathValue = process.env.PATH ?? '';
  return {
    runtime: {
      node: process.version,
      nodePath: process.execPath,
      platform: `${process.platform}-${process.arch}`,
      home,
      configPath: configPath(),
      configExists: existsSync(configPath()),
      python: pythonRuntime(),
    },
    host: {
      cwd: process.cwd(),
      pathEntries: pathValue ? pathValue.split(path.delimiter).filter(Boolean).length : 0,
      pathHasNode: pathValue.split(path.delimiter).some((entry) => existsSync(path.join(entry, 'node.exe'))),
      codexCliPath: process.env.CODEX_CLI_PATH || null,
      envKeys: Object.keys(process.env).length,
    },
    ffmpeg,
    provider: ready.provider,
    items: ready.items,
    notes: [
      'items 里每项的 state=ready 表示能用；missing 表示缺东西，要去设置页配。',
      '配音（tts）缺密钥、音效库为空都还能继续做别的事，只是效果受限。',
    ],
  };
}
