// 负责"确保剪辑台服务在跑"：先看地址文件与健康检查，不成就自己拉一个常驻进程。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAddressFile, writeAddressFile } from '../bridge/address.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_MAIN = path.join(HERE, '..', 'bridge', 'main.mjs');

function dataDirForBridge() {
  const base = process.env.ANYAUDIO_PLUGIN_DATA || path.join(os.tmpdir(), 'anyaudio-plugin');
  const dir = path.join(base, 'bridge');
  mkdirSync(dir, { recursive: true });
  return dir;
}

async function healthy(url) {
  try {
    const response = await fetch(new URL('health', url), { signal: AbortSignal.timeout(1200) });
    return response.ok;
  } catch {
    return false;
  }
}

export async function ensureBridge({ workspaceRoot }) {
  const dataDir = dataDirForBridge();
  const existing = readAddressFile(dataDir);
  if (existing?.url && (await healthy(existing.url))) {
    return { url: existing.url, port: existing.port, reused: true };
  }

  if (!existsSync(BRIDGE_MAIN)) throw new Error(`bridge entry not found: ${BRIDGE_MAIN}`);
  const child = spawn(process.execPath, [BRIDGE_MAIN], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      ANYAUDIO_BRIDGE_DATA: dataDir,
      ANYAUDIO_BRIDGE_ROOTS: workspaceRoot,
      ANYAUDIO_BRIDGE_PORT_BASE: process.env.ANYAUDIO_BRIDGE_PORT_BASE ?? '47600',
    },
  });
  child.unref();

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    const address = readAddressFile(dataDir);
    if (address?.url && (await healthy(address.url))) {
      return { url: address.url, port: address.port, reused: false };
    }
  }
  throw new Error('bridge did not become healthy within 20s');
}

export { writeAddressFile };
