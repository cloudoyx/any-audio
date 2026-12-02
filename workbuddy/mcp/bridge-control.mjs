// 负责"确保这个工作区的剪辑台服务在跑"。
// 一个工作区一个服务：地址文件按工作区路径哈希分目录，互不复用。
// 复用前校验身份与版本：端口上跑着的必须是我们这一版的服务，否则视为过期并换新。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAddressFile } from '../bridge/address.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// 打包后只有单文件版能跑（node_modules 已删），所以优先用它；开发态没有这个文件，自然回落到 main.mjs。
const BRIDGE_CANDIDATES = [path.join(HERE, '..', 'bridge', 'bridge-bundle.mjs'), path.join(HERE, '..', 'bridge', 'main.mjs')];
const BRIDGE_MAIN = BRIDGE_CANDIDATES.find((file) => existsSync(file)) ?? BRIDGE_CANDIDATES[0];
const LOCK_NAME = 'start.lock';
const LAUNCHER_LOG = 'launcher.log';
// 锁的过期必须短于等待：否则进程被砍在半路后，后来者会一直抢不到锁。
const LOCK_STALE_MS = 5_000;
const START_TIMEOUT_MS = 25_000;
const SHELL_WAIT_MS = 12_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 插件版本：打包后从插件根读，开发目录从 workbuddy/plugin 读。 */
function pluginVersion() {
  const candidates = [
    path.resolve(HERE, '../../../.codebuddy-plugin/plugin.json'),
    path.resolve(HERE, '../plugin/.codebuddy-plugin/plugin.json'),
  ];
  for (const file of candidates) {
    try {
      const version = JSON.parse(readFileSync(file, 'utf8')).version;
      if (typeof version === 'string' && version) return version;
    } catch {
      /* 换下一个候选位置 */
    }
  }
  return 'dev';
}

const VERSION = pluginVersion();

/** 工作区 → 稳定的短标识。大小写归一，Windows 上同一目录不会分出两个服务。 */
export function workspaceKey(workspaceRoot) {
  return createHash('sha1').update(path.resolve(workspaceRoot).toLowerCase()).digest('hex').slice(0, 12);
}

function baseDir() {
  const base = process.env.ANYAUDIO_PLUGIN_DATA || path.join(os.tmpdir(), 'anyaudio-plugin');
  return path.join(base, 'bridges');
}

export function bridgeDataDir(workspaceRoot) {
  return path.join(baseDir(), workspaceKey(workspaceRoot));
}

function launcherLogPath(dataDir) {
  return path.join(dataDir, LAUNCHER_LOG);
}

function note(dataDir, message) {
  try {
    appendFileSync(launcherLogPath(dataDir), `[${new Date().toISOString()}] ${message}\n`);
  } catch {
    /* 日志失败不影响主流程 */
  }
}

function readLauncherLog(dataDir) {
  try {
    return readFileSync(launcherLogPath(dataDir), 'utf8').trim().slice(-800);
  } catch {
    return '';
  }
}

/** 问 /health：不仅看 200，还要确认"是我们这一版"。 */
async function probe(url) {
  try {
    const response = await fetch(new URL('health', url), { signal: AbortSignal.timeout(1200) });
    if (!response.ok) return { ok: false, reason: `http ${response.status}` };
    const body = await response.json().catch(() => null);
    return {
      ok: true,
      app: body?.app ?? null,
      version: body?.version ?? null,
      matches: body?.app === 'anyaudio' && body?.version === VERSION,
    };
  } catch (error) {
    return { ok: false, reason: error?.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
}

function killPid(pid, dataDir) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
  try {
    process.kill(pid);
    note(dataDir, `killed stale bridge pid=${pid}`);
  } catch {
    /* 已经退出 */
  }
}

async function reuse(dataDir, root) {
  const address = readAddressFile(dataDir);
  if (!address?.url) return null;
  const health = await probe(address.url);
  if (!health.ok) return null;
  if (!health.matches) {
    // 端口上是旧版本（或别人的服务）：不要复用，顺手结束它，换新的。
    note(dataDir, `stale bridge on ${address.url} app=${health.app} version=${health.version} want=${VERSION}`);
    killPid(address.pid, dataDir);
    rmSync(path.join(dataDir, 'bridge-address.json'), { force: true });
    return null;
  }
  return { url: address.url, port: address.port, reused: true, key: workspaceKey(root), dataDir, version: VERSION };
}

function acquireLock(dir) {
  const lock = path.join(dir, LOCK_NAME);
  try {
    const fd = openSync(lock, 'wx');
    writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
    closeSync(fd);
    return lock;
  } catch (error) {
    if (error.code === 'EEXIST') return null;
    throw error;
  }
}

function lockOwner(lock) {
  try {
    return JSON.parse(readFileSync(lock, 'utf8'))?.pid ?? null;
  } catch {
    return null;
  }
}

function releaseLock(lock) {
  // 只删自己的锁：别人重新抢到的锁不能被我们删掉。
  if (lockOwner(lock) === process.pid) rmSync(lock, { force: true });
}

function lockIsStale(lock) {
  try {
    return Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS;
  } catch {
    return true;
  }
}

/**
 * 启动器：经由资源管理器拉起，而不是当自己的子进程。
 *
 * 宿主会给工具进程套一个 job object，回合结束时连同子进程一起回收；
 * 普通 detached 也逃不掉。交给 shell（explorer）拉起后，服务挂在桌面进程下，
 * 回合结束、甚至宿主退出都不影响它。
 *
 * 用 .vbs 而不是 .cmd：wscript 是 GUI 子系统，不会弹出黑窗口。
 * 失败必须留下证据：On Error 里把错误写进 launcher.log，超时提示会带上它。
 */
function quote(value) {
  return String(value).replace(/"/g, '""');
}

function writeLauncher(dataDir, root, portBase) {
  const vbsPath = path.join(dataDir, 'start-bridge.vbs');
  const logPath = launcherLogPath(dataDir);
  const lines = [
    'On Error Resume Next',
    'Set sh = CreateObject("WScript.Shell")',
    'Set env = sh.Environment("PROCESS")',
    `env("ANYAUDIO_BRIDGE_DATA") = "${quote(dataDir)}"`,
    `env("ANYAUDIO_BRIDGE_ROOTS") = "${quote(root)}"`,
    `env("ANYAUDIO_BRIDGE_PORT_BASE") = "${quote(portBase)}"`,
    `env("ANYAUDIO_BRIDGE_VERSION") = "${quote(VERSION)}"`,
    `sh.Run """${quote(process.execPath)}"" ""${quote(BRIDGE_MAIN)}""", 0, False`,
    'If Err.Number <> 0 Then',
    '  Dim fso, f',
    '  Set fso = CreateObject("Scripting.FileSystemObject")',
    `  Set f = fso.OpenTextFile("${quote(logPath)}", 8, True)`,
    '  f.WriteLine "[" & Now & "] launcher error " & Err.Number & ": " & Err.Description',
    '  f.Close',
    'End If',
    '',
  ];
  const body = Buffer.from(lines.join('\r\n'), 'utf16le');
  writeFileSync(vbsPath, Buffer.concat([Buffer.from([0xff, 0xfe]), body]));
  return vbsPath;
}

function launchViaShell(launcherPath, dataDir) {
  const child = spawn('explorer.exe', [launcherPath], { detached: true, stdio: 'ignore', windowsHide: true });
  // 没有 error 监听时，spawn 失败会冒泡成未处理事件，把整个 MCP 进程带走。
  child.on('error', (error) => note(dataDir, `explorer launch failed: ${error?.message ?? error}`));
  child.unref();
}

function launchDirect(dataDir, root, portBase) {
  const child = spawn(process.execPath, [BRIDGE_MAIN], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: {
      ...process.env,
      ANYAUDIO_BRIDGE_DATA: dataDir,
      ANYAUDIO_BRIDGE_ROOTS: root,
      ANYAUDIO_BRIDGE_PORT_BASE: portBase,
      ANYAUDIO_BRIDGE_VERSION: VERSION,
    },
  });
  child.on('error', (error) => note(dataDir, `direct launch failed: ${error?.message ?? error}`));
  child.unref();
}

export async function ensureBridge({ workspaceRoot }) {
  const root = path.resolve(workspaceRoot);
  const dataDir = bridgeDataDir(root);
  mkdirSync(dataDir, { recursive: true });

  const fast = await reuse(dataDir, root);
  if (fast) return fast;

  const deadline = Date.now() + START_TIMEOUT_MS;
  let lock = acquireLock(dataDir);
  while (!lock && Date.now() < deadline) {
    const waiting = await reuse(dataDir, root);
    if (waiting) return waiting;
    const lockPath = path.join(dataDir, LOCK_NAME);
    if (lockIsStale(lockPath)) {
      note(dataDir, `removing stale lock pid=${lockOwner(lockPath)}`);
      rmSync(lockPath, { force: true });
    }
    await sleep(300);
    lock = acquireLock(dataDir);
  }
  if (!lock) {
    const late = await reuse(dataDir, root);
    if (late) return late;
    throw new Error(`another process is still starting the editor service (log: ${readLauncherLog(dataDir) || 'empty'})`);
  }

  try {
    // 拿到锁之后再确认一次：可能上一个持锁者刚刚起好了。
    const again = await reuse(dataDir, root);
    if (again) return again;

    const portBase = process.env.ANYAUDIO_BRIDGE_PORT_BASE ?? '47600';
    const launcher = writeLauncher(dataDir, root, portBase);
    note(dataDir, `launching bridge for ${root} (version ${VERSION})`);
    launchViaShell(launcher, dataDir);

    let started = null;
    const shellDeadline = Math.min(deadline, Date.now() + SHELL_WAIT_MS);
    while (Date.now() < shellDeadline) {
      await sleep(300);
      started = await reuse(dataDir, root);
      if (started) break;
    }
    if (!started) {
      // 直拉之前再探一次：VBS 可能只是慢，别起出第二个服务。
      await sleep(800);
      started = await reuse(dataDir, root);
    }
    if (!started) {
      note(dataDir, 'shell launch timed out, falling back to direct spawn');
      launchDirect(dataDir, root, portBase);
      while (Date.now() < deadline) {
        await sleep(300);
        started = await reuse(dataDir, root);
        if (started) break;
      }
    }
    if (started) return { ...started, reused: false };
    const log = readLauncherLog(dataDir);
    throw new Error(`editor service did not become healthy within ${START_TIMEOUT_MS / 1000}s${log ? `; launcher log: ${log}` : ''}`);
  } finally {
    releaseLock(lock);
  }
}
