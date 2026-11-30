// 组装 WorkBuddy 可安装的插件包：一个本地目录市场 + 一个插件（含运行时与依赖）。
// 用法：node workbuddy/scripts/build-package.mjs [输出目录]
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../..');
const out = process.argv[2] ?? path.join(process.env.LOCALAPPDATA ?? os.tmpdir(), 'anyaudio-dev-package');
const pluginDir = path.join(out, 'plugins', 'anyaudio');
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

await rm(out, { recursive: true, force: true });
await mkdir(path.join(out, '.codebuddy-plugin'), { recursive: true });
await mkdir(path.join(pluginDir, 'runtime'), { recursive: true });

await copy(path.join(repo, 'src'), path.join(runtime, 'src'));
await copy(path.join(repo, 'engine'), path.join(runtime, 'engine'));
await copy(path.join(repo, 'workbuddy', 'home.mjs'), path.join(runtime, 'workbuddy', 'home.mjs'));
await copy(path.join(repo, 'workbuddy', 'capabilities.mjs'), path.join(runtime, 'workbuddy', 'capabilities.mjs'));
await copy(path.join(repo, 'workbuddy', 'credentials.mjs'), path.join(runtime, 'workbuddy', 'credentials.mjs'));
await copy(path.join(repo, 'workbuddy', 'bridge'), path.join(runtime, 'workbuddy', 'bridge'));
await copy(path.join(repo, 'workbuddy', 'mcp'), path.join(runtime, 'workbuddy', 'mcp'));
await copy(path.join(repo, 'workbuddy', 'plugin', '.codebuddy-plugin'), path.join(pluginDir, '.codebuddy-plugin'));
await copy(path.join(repo, 'workbuddy', 'plugin', '.mcp.json'), path.join(pluginDir, '.mcp.json'));
await copy(path.join(repo, 'workbuddy', 'plugin', 'skills'), path.join(pluginDir, 'skills'));
if (existsSync(path.join(repo, 'workbuddy', 'plugin', 'commands'))) {
  await copy(path.join(repo, 'workbuddy', 'plugin', 'commands'), path.join(pluginDir, 'commands'));
}

await writeFile(path.join(runtime, 'package.json'), JSON.stringify({ name: 'anyaudio-runtime', type: 'module', private: true }, null, 2) + '\n');

// 两份方法论原样搬进包里（只加 frontmatter，正文一字不改），和 DSH 共用同一份源文件。
const METHOD_SKILLS = [
  { id: 'anyaudio-scoring', description: '视频配乐方法论：按画面配乐、写乐谱、混音与平衡。' },
  { id: 'anyaudio-clipbay', description: '剪辑台方法论：把声音做成一份人还能继续编辑的多轨工程。' },
];
for (const skill of METHOD_SKILLS) {
  const source = await readFile(path.join(repo, 'src', 'skills', `${skill.id}.md`), 'utf8');
  const dir = path.join(pluginDir, 'skills', skill.id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${skill.id}\ndescription: ${skill.description}\n---\n\n${source}`);
}

const deps = await collectDeps();
for (const name of deps) {
  await copy(path.join(repo, 'node_modules', name), path.join(runtime, 'node_modules', name));
}

const version = JSON.parse(await readFile(path.join(pluginDir, '.codebuddy-plugin', 'plugin.json'), 'utf8')).version;
await writeFile(
  path.join(out, '.codebuddy-plugin', 'marketplace.json'),
  JSON.stringify(
    {
      name: 'anyaudio-dev',
      description: 'AnyAudio 本地开发市场',
      plugins: [{ name: 'anyaudio', version, source: './plugins/anyaudio', description: 'AnyAudio 音频工作台' }],
    },
    null,
    2,
  ) + '\n',
);

console.log(JSON.stringify({ out, plugin: pluginDir, runtime, deps: deps.length }, null, 2));
