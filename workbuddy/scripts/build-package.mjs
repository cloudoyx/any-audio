// 组装 WorkBuddy 可安装的插件包。
// 用法：node workbuddy/scripts/build-package.mjs [输出目录]
// 默认输出到仓库的 dist/anyaudio；仓库根的 .codebuddy-plugin/marketplace.json 指向它，
// 因此用户可以把本仓库直接加为市场、再安装这个插件。
//
// 打包时会重建前端（editor.js / settings.js），避免包里是旧界面。
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(HERE, '../..');
const out = process.argv[2] ? path.resolve(process.argv[2]) : path.join(repo, 'dist', 'anyaudio');
const runtime = path.join(out, 'runtime');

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

// 先重建前端：包里的界面必须和源码同源，否则 DSH 与 WorkBuddy 会静默分叉。
const pages = spawnSync(process.execPath, [path.join(repo, 'workbuddy', 'bridge', 'build-editor.mjs')], {
  cwd: repo,
  stdio: 'inherit',
});
if (pages.status !== 0) throw new Error('front-end build failed');

await rm(out, { recursive: true, force: true });
await mkdir(runtime, { recursive: true });

await copy(path.join(repo, 'src'), path.join(runtime, 'src'));
// clipbay-routes 读 ../../lib/reverb-worklet.js（相对 runtime/src/host 就是 runtime/lib）。
await copy(path.join(repo, 'lib'), path.join(runtime, 'lib'));
await copy(path.join(repo, 'engine'), path.join(runtime, 'engine'));
// Python 的字节码缓存是本地跑测试留下的，不进产物：它跟着解释器版本走，
// 发出去对别人没用，还会让包体随每次本地测试变化。
await rm(path.join(runtime, 'engine', '__pycache__'), { recursive: true, force: true });
for (const file of ['home.mjs', 'capabilities.mjs', 'credentials.mjs']) {
  await copy(path.join(repo, 'workbuddy', file), path.join(runtime, 'workbuddy', file));
}
await copy(path.join(repo, 'workbuddy', 'bridge'), path.join(runtime, 'workbuddy', 'bridge'));
await copy(path.join(repo, 'workbuddy', 'mcp'), path.join(runtime, 'workbuddy', 'mcp'));

await copy(path.join(repo, 'workbuddy', 'plugin', '.codebuddy-plugin'), path.join(out, '.codebuddy-plugin'));
await copy(path.join(repo, 'workbuddy', 'plugin', '.mcp.json'), path.join(out, '.mcp.json'));
await copy(path.join(repo, 'workbuddy', 'plugin', 'start-mcp.cmd'), path.join(out, 'start-mcp.cmd'));
await copy(path.join(repo, 'workbuddy', 'plugin', 'skills'), path.join(out, 'skills'));
if (existsSync(path.join(repo, 'workbuddy', 'plugin', 'commands'))) {
  await copy(path.join(repo, 'workbuddy', 'plugin', 'commands'), path.join(out, 'commands'));
}
// 项目自己的许可与第三方声明随插件一起分发。
for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
  if (existsSync(path.join(repo, file))) await copy(path.join(repo, file), path.join(out, file));
}

const rootManifest = JSON.parse(await readFile(path.join(repo, 'package.json'), 'utf8'));
await writeFile(path.join(runtime, 'package.json'), JSON.stringify({ name: 'anyaudio-runtime', version: rootManifest.version, type: 'module', private: true }, null, 2) + '\n');

// Keep host setup instructions and the shared production guide in one skill.
const skillPath = path.join(out, 'skills', 'anyaudio', 'SKILL.md');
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

const deps = await collectDeps();
for (const name of deps) {
  await copy(path.join(repo, 'node_modules', name), path.join(runtime, 'node_modules', name));
}

const pluginPkg = JSON.parse(await readFile(path.join(out, '.codebuddy-plugin', 'plugin.json'), 'utf8'));
const rootPkg = JSON.parse(await readFile(path.join(repo, 'package.json'), 'utf8'));
if (pluginPkg.version !== rootPkg.version) {
  throw new Error(`version mismatch: plugin ${pluginPkg.version} vs package ${rootPkg.version}`);
}

// 组装分发仓根：市场清单 + README（源头 workbuddy/docs/dist-readme.md）+ 插件本体。
// 这份 README 与主仓 README 不是一回事：它只给已装好、要重装或更新的人看。
const wrapper = path.join(repo, 'dist', 'repo');
await rm(wrapper, { recursive: true, force: true });
await mkdir(path.join(wrapper, '.codebuddy-plugin'), { recursive: true });
await writeFile(
  path.join(wrapper, '.codebuddy-plugin', 'marketplace.json'),
  JSON.stringify(
    {
      name: 'anyaudio',
      description: 'AnyAudio：给 Agent 用的音频工作台（配音 / 编曲 / 音效 / 歌声 + 多轨剪辑台）',
      plugins: [
        {
          name: 'anyaudio',
          version: pluginPkg.version,
          source: './plugins/anyaudio',
          description: 'AnyAudio 音频工作台：生成音频并放进可编辑的多轨剪辑台，人在浏览器里改，Agent 读回同一份工程。',
        },
      ],
    },
    null,
    2,
  ) + '\n',
);
await copy(path.join(repo, 'workbuddy', 'docs', 'dist-readme.md'), path.join(wrapper, 'README.md'));
for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) {
  if (existsSync(path.join(repo, file))) {
    await copy(path.join(repo, file), path.join(wrapper, 'README.md'.replace('README.md', file)));
  }
}
await mkdir(path.join(wrapper, 'plugins'), { recursive: true });
await copy(out, path.join(wrapper, 'plugins', 'anyaudio'));

console.log(JSON.stringify({ out, wrapper, runtime, version: pluginPkg.version, deps: deps.length }, null, 2));
