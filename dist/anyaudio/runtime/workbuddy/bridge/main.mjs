// Bridge 进程入口：由 MCP 工具或安装步骤拉起，打印一行 JSON 供调用方取地址。
// 只负责把服务跑起来并保持存活；真正的工具能力在 MCP 层。
// 第一条 import 决定引擎把用户资产写到哪里，必须排在最前。
import '../home.mjs';
import path from 'node:path';
import { rmSync } from 'node:fs';
import { createBridge } from './server.mjs';
import { ADDRESS_FILE, readAddressFile } from './address.mjs';

const dataDir = process.env.ANYAUDIO_BRIDGE_DATA || undefined;
const portBase = process.env.ANYAUDIO_BRIDGE_PORT_BASE ? Number(process.env.ANYAUDIO_BRIDGE_PORT_BASE) : undefined;

const bridge = createBridge({
  dataDir,
  portBase,
  roots: (process.env.ANYAUDIO_BRIDGE_ROOTS || '')
    .split(';')
    .map((value) => value.trim())
    .filter(Boolean),
});

const info = await bridge.start();
process.stdout.write(JSON.stringify({ url: info.url, port: info.port, token: info.token, skipped: info.skipped }) + '\n');

let stopping = false;

// 退出时把自己的地址文件删掉；只删令牌对得上那份，避免误删后来者写的。
function removeOwnAddress() {
  if (!dataDir) return;
  try {
    const current = readAddressFile(dataDir);
    if (current?.token === info.token) rmSync(path.join(dataDir, ADDRESS_FILE), { force: true });
  } catch {
    /* 退出路径上的清理失败不影响退出 */
  }
}

async function shutdown() {
  if (stopping) return;
  stopping = true;
  removeOwnAddress();
  try {
    await bridge.stop();
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);
process.on('exit', removeOwnAddress);
