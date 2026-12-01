// 单独构建页面包：剪辑台与设置页各自一个 IIFE，React 打进来，不依赖宿主提供。
// 复用现有 src/client，不改它一行。产物是构建物，不进源码仓库。
import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(HERE, '../..');
const OUT_DIR = path.join(repo, 'codex', 'bridge', 'public');

const ENTRIES = [
  { input: path.join(repo, 'codex/bridge/editor/entry.js'), output: 'editor.js' },
  { input: path.join(repo, 'codex/bridge/editor/settings-entry.js'), output: 'settings.js' },
];

await mkdir(OUT_DIR, { recursive: true });

for (const entry of ENTRIES) {
  const result = await build({
    entryPoints: [entry.input],
    bundle: true,
    write: false,
    format: 'iife',
    target: ['chrome120'],
    platform: 'browser',
    legalComments: 'none',
    charset: 'utf8',
    logLevel: 'warning',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  await writeFile(path.join(OUT_DIR, entry.output), result.outputFiles[0].text);
  const kb = Math.round(result.outputFiles[0].contents.length / 1024);
  console.log(`${entry.output} ${kb} KB`);
}
