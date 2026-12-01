// 否决项 4：服务地址稳定性。
// 关键判据：端口被占用时顺延到确定的相邻端口；同一个占用者还在，重启后仍落在同一端口；
// 关掉服务再打开，地址文件与页面重连所需的信息仍然成立。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridge } from '../server.mjs';
import { ADDRESS_FILE, readAddressFile } from '../address.mjs';

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'anyaudio-addr-'));

function occupy(port) {
  return new Promise((resolve) => {
    const server = http.createServer((_req, res) => res.end('occupied'));
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('端口被占用时顺延，并写出地址文件', async () => {
  const blocker = await occupy(0);
  const base = blocker.address().port;
  const bridge = createBridge({ dataDir, portBase: base, portSpan: 4 });
  const info = await bridge.start();
  try {
    assert.notEqual(info.port, base);
    assert.equal(info.port, base + 1);
    const address = readAddressFile(dataDir);
    assert.equal(address.port, info.port);
    assert.equal(address.host, '127.0.0.1');
    assert.equal(address.token, info.token);
    assert.deepEqual(address.skipped, [base]);
    const file = path.join(dataDir, ADDRESS_FILE);
    assert.ok(statSync(file).isFile());
  } finally {
    await bridge.stop();
    await closeServer(blocker);
  }
});

test('占用者还在时重启，端口不变（刷新页面仍能打开）', async () => {
  const blocker = await occupy(0);
  const base = blocker.address().port;
  const first = createBridge({ dataDir, portBase: base, portSpan: 4 });
  const firstInfo = await first.start();
  await first.stop();
  const second = createBridge({ dataDir, portBase: base, portSpan: 4 });
  const secondInfo = await second.start();
  try {
    assert.equal(secondInfo.port, firstInfo.port);
    assert.notEqual(secondInfo.token, firstInfo.token, '每次启动换新令牌');
  } finally {
    await second.stop();
    await closeServer(blocker);
  }
});

test('占用者离开后回到首选端口', async () => {
  const blocker = await occupy(0);
  const base = blocker.address().port;
  await closeServer(blocker);
  const bridge = createBridge({ dataDir, portBase: base, portSpan: 4 });
  const info = await bridge.start();
  try {
    assert.equal(info.port, base);
    assert.deepEqual(info.skipped, []);
  } finally {
    await bridge.stop();
  }
});

test('整段端口都被占用时报错，不会静默换到未知端口', async () => {
  const blocker = await occupy(0);
  const base = blocker.address().port;
  const bridge = createBridge({ dataDir, portBase: base, portSpan: 1 });
  await assert.rejects(() => bridge.start(), /NO_FREE_PORT/);
  await closeServer(blocker);
});

test('地址文件缺失时返回 null', () => {
  const empty = mkdtempSync(path.join(os.tmpdir(), 'anyaudio-empty-'));
  assert.equal(readAddressFile(empty), null);
});
