// 否决项 3：本地 HTTP 的安全边界。
// 关键判据：另一个本地进程不带令牌直接请求媒体路由，必须被拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridge } from '../server.mjs';

function tmpDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rawRequest({ port, path: requestPath = '/', headers = {}, method = 'GET' }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: requestPath, method, headers, setHost: false },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

const dataDir = tmpDir('anyaudio-bridge-');
const outsideDir = tmpDir('anyaudio-outside-');
const outsideFile = path.join(outsideDir, 'secret.txt');
writeFileSync(outsideFile, 'TOP_SECRET');

const bridge = createBridge({ dataDir, portBase: 0, portSpan: 1, writeAddress: false });
let port = 0;
let token = '';
let mediaId = '';
let samplePath = '';

test.before(async () => {
  const info = await bridge.start();
  port = info.port;
  token = info.token;
  const projectResponse = await fetch(`http://127.0.0.1:${port}/api/project`, {
    headers: { 'x-anyaudio-token': token },
  });
  const body = await projectResponse.json();
  mediaId = body.project.clips[0].mediaId;
  samplePath = path.join(dataDir, 'media', 'sample.wav');
});

test.after(async () => {
  await bridge.stop();
});

test('只监听回环地址', () => {
  assert.equal(bridge.info.host, '127.0.0.1');
});

test('不带令牌直接请求媒体路由：拒绝', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/media/${mediaId}`);
  assert.equal(response.status, 403);
});

test('令牌错误：拒绝', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/media/${mediaId}?t=${'0'.repeat(64)}`);
  assert.equal(response.status, 403);
});

test('令牌正确：返回真实字节', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/media/${mediaId}?t=${token}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'audio/wav');
  const served = Buffer.from(await response.arrayBuffer());
  const original = readFileSync(samplePath);
  assert.equal(served.length, original.length);
  assert.ok(served.equals(original));
});

test('Range 请求返回 206 与正确区间', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/media/${mediaId}?t=${token}`, {
    headers: { range: 'bytes=0-99' },
  });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-length'), '100');
  assert.match(response.headers.get('content-range'), /^bytes 0-99\/\d+$/);
});

test('不存在的标识：404', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/media/m_0000000000000000?t=${token}`);
  assert.equal(response.status, 404);
});

test('用路径穿越当标识：404，不会读到外部文件', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/media/${encodeURIComponent('../../secret.txt')}?t=${token}`);
  assert.equal(response.status, 404);
  const text = await response.text();
  assert.ok(!text.includes('TOP_SECRET'));
});

test('登记白名单外的文件：拒绝', () => {
  assert.throws(() => bridge.registry.register(outsideFile), /OUTSIDE_ALLOWED_ROOTS/);
});

test('接口不带请求头令牌：401', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/api/project`);
  assert.equal(response.status, 401);
});

test('接口带请求头令牌：200', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/api/project`, {
    headers: { 'x-anyaudio-token': token },
  });
  assert.equal(response.status, 200);
});

test('Host 不是本机回环：403（防 DNS 重绑定）', async () => {
  const response = await rawRequest({ port, path: '/health', headers: { host: 'evil.example' } });
  assert.equal(response.status, 403);
});

test('Origin 不是本页：403', async () => {
  const response = await rawRequest({
    port,
    path: '/api/project',
    headers: { host: `127.0.0.1:${port}`, origin: 'http://evil.example' },
  });
  assert.equal(response.status, 403);
});

test('存活端点可被跨源探测，但不带数据、不下发 CORS', async () => {
  const response = await rawRequest({
    port,
    path: '/health',
    headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port + 1}` },
  });
  assert.equal(response.status, 200);
  assert.notEqual(response.headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(response.headers['access-control-allow-origin'], undefined);
  // 允许跨源探测，也允许暴露应用名与版本；除此之外不带任何数据。
  const body = JSON.parse(response.body.toString());
  assert.deepEqual(Object.keys(body).sort(), ['app', 'ok', 'version']);
  assert.equal(body.ok, true);
  assert.equal(body.app, 'anyaudio');
  assert.equal(typeof body.version, 'string');
  assert.ok(body.version.length > 0);
});

test('从不下发宽松 CORS 头', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  const origin = await rawRequest({
    port,
    path: '/health',
    headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` },
  });
  assert.equal(origin.headers['access-control-allow-origin'], undefined);
});

test('非 GET/HEAD：405', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/health`, { method: 'POST' });
  assert.equal(response.status, 405);
});

test('页面注入令牌且带 CSP', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.ok(html.includes(token));
  assert.ok(!html.includes('__ANYAUDIO_TOKEN__'));
  assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'/);
});
