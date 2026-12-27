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
  const span = 4;
  const bridge = createBridge({ dataDir, portBase: base, portSpan: span });
  const info = await bridge.start();
  try {
    // 不写死「一定是 base+1」：CI 机器上相邻端口也可能被别的程序占着，那样桥会
    // 继续往后顺延。要验的是「跳过被占的、落在第一个空闲的」，不是某个具体数字。
    assert.notEqual(info.port, base);
    assert.ok(info.port >= base && info.port < base + span, `port ${info.port} outside ${base}..${base + span - 1}`);
    assert.ok(info.skipped.includes(base), `skipped must include ${base}, got ${JSON.stringify(info.skipped)}`);
    assert.equal(info.port, base + info.skipped.length, '落在跳过的那几个之后的第一个空闲端口');
    const address = readAddressFile(dataDir);
    assert.equal(address.port, info.port);
    assert.equal(address.host, '127.0.0.1');
    assert.equal(address.token, info.token);
    assert.deepEqual(address.skipped, info.skipped);
    const file = path.join(dataDir, ADDRESS_FILE);
    assert.ok(statSync(file).isFile());
  } finally {
    await bridge.stop();
    await closeServer(blocker);
  }
});

test('占用者还在时重启，优先复用旧端口，旧端口被占才顺延', async () => {
  const blocker = await occupy(0);
  const base = blocker.address().port;
  const first = createBridge({ dataDir, portBase: base, portSpan: 4 });
  const firstInfo = await first.start();
  await first.stop();
  // 探测与正式绑定之间仍可能被别的程序抢端口，因此以本次实际绑定记录的 skipped
  // 为准：未复用旧端口时，它必须真实出现在 EADDRINUSE 跳过记录里。
  const second = createBridge({ dataDir, portBase: base, portSpan: 4 });
  const secondInfo = await second.start();
  try {
    assert.equal(secondInfo.port, base + secondInfo.skipped.length, '应落在连续跳过端口之后的第一个空闲端口');
    assert.ok(secondInfo.port < base + 4, `port ${secondInfo.port} outside span`);
    if (secondInfo.port !== firstInfo.port) {
      assert.ok(secondInfo.skipped.includes(firstInfo.port), '未复用旧端口只能因为它在绑定时已被占用');
    }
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
