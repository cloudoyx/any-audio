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

/** 这个端口现在还能不能绑上——用来区分「桥没复用」和「邻居把端口抢走了」。 */
function canListen(port) {
  return new Promise((resolve) => {
    const probe = http.createServer((_req, res) => res.end());
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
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

test('占用者还在时重启，旧端口空着就复用它（刷新页面仍能打开）', async () => {
  const blocker = await occupy(0);
  const base = blocker.address().port;
  const first = createBridge({ dataDir, portBase: base, portSpan: 4 });
  const firstInfo = await first.start();
  await first.stop();
  // 两次启动之间，CI 机器上的别的程序可能把旧端口抢走（实测 61445→61446）。
  // 那不是桥的问题，所以先确认旧端口此刻是否还空着：空着就必须复用，被抢走就
  // 只能顺延到同一段里的下一个空闲端口——验的是这两种关系，不是某个具体数字。
  const reusable = await canListen(firstInfo.port);
  const second = createBridge({ dataDir, portBase: base, portSpan: 4 });
  const secondInfo = await second.start();
  try {
    if (reusable) {
      assert.equal(secondInfo.port, firstInfo.port, '旧端口还空着时必须复用，否则刷新页面会指向旧地址');
    } else {
      assert.ok(
        secondInfo.port > base && secondInfo.port < base + 4,
        `旧端口被抢走时应顺延到同一段内，得到 ${secondInfo.port}，基数 ${base}`,
      );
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
