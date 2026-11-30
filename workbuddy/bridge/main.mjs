// Bridge 进程入口：由 MCP 工具或安装步骤拉起，打印一行 JSON 供调用方取地址。
// 只负责把服务跑起来并保持存活；真正的工具能力在 MCP 层。
import { createBridge } from './server.mjs';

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
async function shutdown() {
  if (stopping) return;
  stopping = true;
  try {
    await bridge.stop();
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown);
