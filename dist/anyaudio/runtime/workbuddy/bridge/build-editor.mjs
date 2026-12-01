// 单独构建页面包：剪辑台与设置页各自一个 IIFE，React 打进来，不依赖宿主提供。
// 复用现有 src/client，不改它一行。
import { build } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';

const OUT_DIR = 'workbuddy/bridge/public';

const ENTRIES = [
  { input: 'workbuddy/bridge/editor/entry.js', output: 'editor.js' },
  { input: 'workbuddy/bridge/editor/settings-entry.js', output: 'settings.js' },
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
  await writeFile(`${OUT_DIR}/${entry.output}`, result.outputFiles[0].text);
  const kb = Math.round(result.outputFiles[0].contents.length / 1024);
  console.log(`${entry.output} ${kb} KB`);
}
