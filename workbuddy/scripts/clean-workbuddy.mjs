// 清理 WorkBuddy 里本插件留下的安装痕迹，用于"装一次清一次"。
// 用法：node workbuddy/scripts/clean-workbuddy.mjs [marketplaceName...]
// 默认清 anyaudio-repo / anyaudio-final / anyaudio-dev / anyaudio-dist。
// 只动本插件相关的目录与清单键，不碰其他插件。
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const home = process.env.USERPROFILE ?? process.env.HOME;
const wb = path.join(home, '.workbuddy');
const plugins = path.join(wb, 'plugins');
const names = process.argv.slice(2);
const targets = names.length > 0 ? names : ['anyaudio-repo', 'anyaudio-final', 'anyaudio-dev', 'anyaudio-dist'];
const removed = [];

const isOurs = (value) => String(value ?? '').toLowerCase().startsWith('anyaudio');

function dropDir(dir) {
  if (!existsSync(dir)) return;
  rmSync(dir, { recursive: true, force: true });
  removed.push(path.relative(wb, dir));
}

function rewriteJson(file, edit) {
  if (!existsSync(file)) return;
  try {
    const before = JSON.parse(readFileSync(file, 'utf8'));
    const after = edit(structuredClone(before));
    if (after === null) return;
    writeFileSync(file, `${JSON.stringify(after, null, 2)}\n`, 'utf8');
    removed.push(`${path.relative(wb, file)} (edited)`);
  } catch {
    /* 解析不了就不动 */
  }
}

// 1. 市场缓存与插件缓存
for (const name of targets) {
  dropDir(path.join(plugins, 'cache', name));
  dropDir(path.join(plugins, 'marketplaces', name));
}

// 2. 插件数据目录（按插件 id 命名）
const dataDir = path.join(plugins, 'data');
if (existsSync(dataDir)) {
  for (const entry of readdirSync(dataDir)) {
    if (isOurs(entry)) dropDir(path.join(dataDir, entry));
  }
}

// 3. 注册表：删掉名字里带 anyaudio 的条目
function stripRegistry(file, shape) {
  rewriteJson(file, (json) => {
    let changed = false;
    if (shape === 'array') {
      const list = Array.isArray(json) ? json : Array.isArray(json.plugins) ? json.plugins : null;
      if (!list) return null;
      const kept = list.filter((item) => !isOurs(item?.name ?? item?.id));
      if (kept.length === list.length) return null;
      changed = true;
      if (Array.isArray(json)) return kept;
      json.plugins = kept;
      return json;
    }
    const walk = (obj) => {
      for (const key of Object.keys(obj)) {
        if (isOurs(key)) {
          delete obj[key];
          changed = true;
        }
      }
    };
    if (shape === 'enabled') {
      const enabled = json.enabledPlugins;
      if (Array.isArray(enabled)) {
        const kept = enabled.filter((item) => !isOurs(item));
        if (kept.length !== enabled.length) {
          json.enabledPlugins = kept;
          changed = true;
        }
      } else if (enabled && typeof enabled === 'object') {
        walk(enabled);
      }
    } else {
      walk(json);
    }
    return changed ? json : null;
  });
}

stripRegistry(path.join(plugins, 'installed_plugins.json'), 'mixed');
stripRegistry(path.join(plugins, 'known_marketplaces.json'), 'map');
stripRegistry(path.join(plugins, 'configured-plugins.json'), 'map');
stripRegistry(path.join(wb, 'settings.json'), 'enabled');
stripRegistry(path.join(wb, '.skill-list-cache.json'), 'map');
stripRegistry(path.join(wb, 'mcp-tool-list.json'), 'map');

console.log(JSON.stringify({ cleanedFor: targets, removed }, null, 2));
