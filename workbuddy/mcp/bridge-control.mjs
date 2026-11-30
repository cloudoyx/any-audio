// 负责"确保这个工作区的剪辑台服务在跑"。
// 一个工作区一个服务：地址文件按工作区路径哈希分目录，互不复用，
// 加一把启动锁，避免两个任务同时要地址时各起一个。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAddressFile } from '../bridge/address.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_MAIN = path.join(HERE, '..', 'bridge', 'main.mjs');
const LOCK_NAME = 'start.lock';
const LOCK_STALE_MS = 30_000;
const START_TIMEOUT_MS = 25_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function healthy(url) {
  try {
    const response = await fetch(new URL('health', url), { signal: AbortSignal.timeout(1200) });
    return response.ok;
  } catch {
    return false;
  }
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

function lockIsStale(lock) {
  try {
    return Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS;
  } catch {
    return true;
  }
}

async function reuse(dataDir, root) {
  const address = readAddressFile(dataDir);
  if (!address?.url) return null;
  if (!(await healthy(address.url))) return null;
  return { url: address.url, port: address.port, reused: true, key: workspaceKey(root), dataDir };
}

/**
 * 启动器：经由资源管理器拉起，而不是当自己的子进程。
 *
 * 宿主会给工具进程套一个 job object，回合结束时连同子进程一起回收；
 * 普通 detached 也逃不掉。交给 shell（explorer）拉起后，服务挂在桌面进程下，
 * 回合结束、甚至宿主退出都不影响它——这也正是"页面能在对话结束后继续用"的前提。
 *
 * 用 .vbs 而不是 .cmd：wscript 是 GUI 子系统，不会弹出一个黑窗口；
 * node 以隐藏窗口方式启动，用户什么都看不到。.vbs 存成 UTF-16LE 带 BOM，
 * 这样路径里有中文也不会乱码。
 */
function quote(value) {
  return String(value).replace(/"/g, '""');
}

function writeLauncher(dataDir, root, portBase) {
  const vbsPath = path.join(dataDir, 'start-bridge.vbs');
  const lines = [
    'On Error Resume Next',
    'Set sh = CreateObject("WScript.Shell")',
    'Set env = sh.Environment("PROCESS")',
    `env("ANYAUDIO_BRIDGE_DATA") = "${quote(dataDir)}"`,
    `env("ANYAUDIO_BRIDGE_ROOTS") = "${quote(root)}"`,
    `env("ANYAUDIO_BRIDGE_PORT_BASE") = "${quote(portBase)}"`,
    `sh.Run """${quote(process.execPath)}"" ""${quote(BRIDGE_MAIN)}""", 0, False`,
    '',
  ];
  const body = Buffer.from(lines.join('\r\n'), 'utf16le');
  writeFileSync(vbsPath, Buffer.concat([Buffer.from([0xff, 0xfe]), body]));
  return vbsPath;
}

function launchViaShell(launcherPath) {
  const child = spawn('explorer.exe', [launcherPath], { detached: true, stdio: 'ignore', windowsHide: true });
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
    },
  });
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
    if (lockIsStale(lockPath)) rmSync(lockPath, { force: true });
    await sleep(300);
    lock = acquireLock(dataDir);
  }
  if (!lock) {
    const late = await reuse(dataDir, root);
    if (late) return late;
    throw new Error('another process is still starting the editor service');
  }

  try {
    // 拿到锁之后再确认一次：可能上一个持锁者刚刚起好了。
    const again = await reuse(dataDir, root);
    if (again) return again;

    const portBase = process.env.ANYAUDIO_BRIDGE_PORT_BASE ?? '47600';
    const launcher = writeLauncher(dataDir, root, portBase);
    launchViaShell(launcher);

    let started = null;
    const shellDeadline = Math.min(deadline, Date.now() + 12_000);
    while (Date.now() < shellDeadline) {
      await sleep(300);
      started = await reuse(dataDir, root);
      if (started) break;
    }
    if (!started) {
      // 兜底：直接拉起来。这一回合内可用，但可能活不过进程回收。
      launchDirect(dataDir, root, portBase);
      while (Date.now() < deadline) {
        await sleep(300);
        started = await reuse(dataDir, root);
        if (started) break;
      }
    }
    if (started) return { ...started, reused: false };
    throw new Error('editor service did not become healthy within 25s');
  } finally {
    rmSync(lock, { force: true });
  }
}
