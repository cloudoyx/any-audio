// 组装 Codex 可安装的插件包与本地市场。
// 用法：node codex/scripts/build-package.mjs [输出根目录]
// 默认输出到仓库的 dist-codex/，整个目录被 git 忽略：
//   dist-codex/market/.agents/plugins/marketplace.json   ← codex plugin marketplace add 这一层
//   dist-codex/market/plugins/anyaudio/                   ← 插件本体
//
// 打包时会重建剪辑台与设置页的前端，避免包里是旧界面。
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(HERE, '../..');
const outRoot = process.argv[2] ? path.resolve(process.argv[2]) : path.join(repo, 'dist-codex');
const market = path.join(outRoot, 'market');
const pluginDir = path.join(market, 'plugins', 'anyaudio');
const runtime = path.join(pluginDir, 'runtime');

async function copy(from, to) {
  await cp(from, to, { recursive: true });
}

// 依赖闭包：从 package.json 的 dependencies 出发，递归读每个包的依赖。
async function collectDeps() {
  const rootPkg = JSON.parse(await readFile(path.join(repo, 'package.json'), 'utf8'));
  const queue = Object.keys(rootPkg.dependencies ?? {});
  const seen = new Set();
  while (queue.length > 0) {
    const name = queue.shift();
    if (seen.has(name)) continue;
    const dir = path.join(repo, 'node_modules', name);
    if (!existsSync(dir)) continue;
    seen.add(name);
    const pkgPath = path.join(dir, 'package.json');
    if (!existsSync(pkgPath)) continue;
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
    for (const dep of Object.keys(pkg.dependencies ?? {})) queue.push(dep);
  }
  return [...seen];
}

// 先重建前端：包里的界面必须和源码同源。
const pages = spawnSync(process.execPath, [path.join(repo, 'codex', 'bridge', 'build-editor.mjs')], {
  cwd: repo,
  stdio: 'inherit',
});
if (pages.status !== 0) throw new Error('front-end build failed');

await rm(outRoot, { recursive: true, force: true });
await mkdir(runtime, { recursive: true });

await copy(path.join(repo, 'src'), path.join(runtime, 'src'));
// clipbay-routes 读 ../../lib/reverb-worklet.js（相对 runtime/src/host 就是 runtime/lib）。
await copy(path.join(repo, 'lib'), path.join(runtime, 'lib'));
await copy(path.join(repo, 'engine'), path.join(runtime, 'engine'));
// Python 的字节码缓存是本地跑测试留下的，不进产物：它跟着解释器版本走，
// 发出去对别人没用，还会让包体随每次本地测试变化。
await rm(path.join(runtime, 'engine', '__pycache__'), { recursive: true, force: true });
for (const file of ['home.mjs', 'capabilities.mjs', 'credentials.mjs']) {
  await copy(path.join(repo, 'codex', file), path.join(runtime, 'codex', file));
}
await copy(path.join(repo, 'codex', 'bridge'), path.join(runtime, 'codex', 'bridge'));
await copy(path.join(repo, 'codex', 'mcp'), path.join(runtime, 'codex', 'mcp'));
// 源码里不进仓库的前端产物，靠上面的构建落到运行时里。
for (const bundle of ['editor.js', 'settings.js']) {
  await copy(path.join(repo, 'codex', 'bridge', 'public', bundle), path.join(runtime, 'codex', 'bridge', 'public', bundle));
}

await copy(path.join(repo, 'codex', 'plugin', '.codex-plugin'), path.join(pluginDir, '.codex-plugin'));
await copy(path.join(repo, 'codex', 'plugin', '.mcp.json'), path.join(pluginDir, '.mcp.json'));
await copy(path.join(repo, 'codex', 'plugin', 'start-mcp.cmd'), path.join(pluginDir, 'start-mcp.cmd'));
if (existsSync(path.join(repo, 'codex', 'plugin', 'skills'))) {
  await copy(path.join(repo, 'codex', 'plugin', 'skills'), path.join(pluginDir, 'skills'));
}
for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
  if (existsSync(path.join(repo, file))) await copy(path.join(repo, file), path.join(pluginDir, file));
}

// Keep host setup instructions and the shared production guide in one skill.
const skillPath = path.join(pluginDir, 'skills', 'anyaudio', 'SKILL.md');
const hostGuide = await readFile(skillPath, 'utf8');
const productionGuide = await readFile(path.join(repo, 'src', 'skills', 'anyaudio.md'), 'utf8');
await writeFile(skillPath, hostGuide.trimEnd() + '\n\n' + productionGuide, 'utf8');
if (!hostGuide.includes('anyaudio_ears') || !hostGuide.includes('earScore')) {
  throw new Error('host skill setup is missing the pre-delivery ear checks');
}
const syncedGuide = await readFile(path.join(repo, 'src', 'skills', 'anyaudio.md'), 'utf8');
const requiredGuideText = [
  '音乐分析用 `music`',
  '演奏核查用 `perform`',
  '协调性用 `coord`',
  // 0.7.6 把「原创与重编曲的导出前流程」拆进了重编曲对照与交付前审视两节。
  '重编曲：让参考和新版在同一音乐位置对照',
  '交付前再简短审视整体',
  '`history`',
  '`projectId`',
];
const loaded = await readFile(skillPath, 'utf8');
for (const banned of ['标题栏点「体检」', '点标题栏「体检」', '剪辑台标题栏点「体检」', 'Press 体检 in the title row', '体检按钮打开', '体检面板里点']) {
  if (loaded.includes(banned)) throw new Error(`packed guide promises removed clip-bay checkup UI: ${banned}`);
}
if (!loaded.includes(hostGuide.trimEnd() + '\n\n' + syncedGuide)) {
  throw new Error('skill sync failed: packed guide differs from src/skills/anyaudio.md');
}
for (const phrase of requiredGuideText) {
  if (!loaded.includes(phrase)) throw new Error(`skill sync is missing: ${phrase}`);
}

const rootManifest = JSON.parse(await readFile(path.join(repo, 'package.json'), 'utf8'));
await writeFile(path.join(runtime, 'package.json'), JSON.stringify({ name: 'anyaudio-runtime', version: rootManifest.version, type: 'module', private: true }, null, 2) + '\n');

const deps = await collectDeps();
for (const name of deps) {
  await copy(path.join(repo, 'node_modules', name), path.join(runtime, 'node_modules', name));
}

const pluginPkg = JSON.parse(await readFile(path.join(pluginDir, '.codex-plugin', 'plugin.json'), 'utf8'));
const rootPkg = JSON.parse(await readFile(path.join(repo, 'package.json'), 'utf8'));
if (pluginPkg.version !== rootPkg.version) {
  throw new Error(`version mismatch: plugin ${pluginPkg.version} vs package ${rootPkg.version} (use npm version, do not edit by hand)`);
}

await mkdir(path.join(market, '.agents', 'plugins'), { recursive: true });
await writeFile(
  path.join(market, '.agents', 'plugins', 'marketplace.json'),
  JSON.stringify(
    {
      name: 'anyaudio',
      interface: { displayName: 'AnyAudio' },
      plugins: [
        {
          name: 'anyaudio',
          source: { source: 'local', path: './plugins/anyaudio' },
          policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
          category: 'Productivity',
        },
      ],
    },
    null,
    2,
  ) + '\n',
);

// 组装分发仓根：市场清单 + README（源头 codex/docs/dist-readme.md）+ 插件本体。
// 这个目录本身就是用户要加的那个市场，源码仓库里不留任何构建产物。
await copy(path.join(repo, 'codex', 'docs', 'dist-readme.md'), path.join(market, 'README.md'));
for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
  if (existsSync(path.join(repo, file))) await copy(path.join(repo, file), path.join(market, file));
}

console.log(JSON.stringify({ market, pluginDir, version: pluginPkg.version, deps: deps.length }, null, 2));
