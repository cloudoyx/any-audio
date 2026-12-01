// 地址稳定性：优先固定端口，被占用就顺延；落一份 address.json 供页面重连与外部只读探测。
// 顺延是确定性的：同一个占用者还在，重启后仍落在同一个端口。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const DEFAULT_PORT_BASE = 47600;
export const DEFAULT_PORT_SPAN = 10;
export const ADDRESS_FILE = 'bridge-address.json';

export function listenOnLoopback(server, port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address());
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

export async function listenFirstFree(server, { base, span, host = '127.0.0.1' } = {}) {
  const first = base ?? DEFAULT_PORT_BASE;
  const count = span ?? DEFAULT_PORT_SPAN;
  const skipped = [];
  for (let i = 0; i < count; i += 1) {
    const candidate = first + i;
    try {
      const address = await listenOnLoopback(server, candidate, host);
      return { port: address.port, host: address.address, skipped };
    } catch (err) {
      if (err.code !== 'EADDRINUSE') throw err;
      skipped.push(candidate);
    }
  }
  throw Object.assign(new Error('NO_FREE_PORT'), { code: 'NO_FREE_PORT', skipped });
}

export function writeAddressFile(dataDir, payload) {
  mkdirSync(dataDir, { recursive: true });
  const target = path.join(dataDir, ADDRESS_FILE);
  const tmp = `${target}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
  renameSync(tmp, target);
  return target;
}

export function readAddressFile(dataDir) {
  try {
    return JSON.parse(readFileSync(path.join(dataDir, ADDRESS_FILE), 'utf8'));
  } catch {
    return null;
  }
}
