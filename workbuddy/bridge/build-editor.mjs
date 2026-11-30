// 单独构建"独立启动页"的包：React 打进来，不依赖宿主提供。
// 复用现有 src/client，不改它一行。
import { build } from 'esbuild';
import { mkdir } from 'node:fs/promises';

const OUT_DIR = 'workbuddy/bridge/public';

await mkdir(OUT_DIR, { recursive: true });

const result = await build({
  entryPoints: ['workbuddy/bridge/editor/entry.js'],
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

const { writeFile } = await import('node:fs/promises');
await writeFile(`${OUT_DIR}/editor.js`, result.outputFiles[0].text);
const kb = Math.round(result.outputFiles[0].contents.length / 1024);
console.log(`editor.js ${kb} KB`);
