// WorkBuddy 版 Bridge 的页面通道（HTTP）。
// 只监听 127.0.0.1；接口走请求头令牌，媒体走查询串令牌；不接受任何路径参数。
import { createServer } from 'node:http';
import { createReadStream, existsSync, mkdirSync, writeFileSync, promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MediaRegistry, contentTypeFor } from './paths.mjs';
import { applySecurityHeaders, createToken, isLoopbackHost, originAllowed, tokenEquals } from './security.mjs';
import { DEFAULT_PORT_BASE, DEFAULT_PORT_SPAN, listenFirstFree, writeAddressFile } from './address.mjs';
import { createHostContext } from './host-ctx.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, 'public');
const TOKEN_META = '__ANYAUDIO_TOKEN__';
const PORT_SPEC_META = '__ANYAUDIO_PORTS__';
const ROOTS_META = '__ANYAUDIO_ROOTS__';
const API_PREFIX = '/api/dsh-any-audio';
const COOKIE_NAME = 'anyaudio_token';
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self'",
  "connect-src 'self' http://127.0.0.1:* http://localhost:*",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

// 真剪辑台页面：面板大量使用内联样式与 blob 音频，所以样式与媒体要放宽，脚本仍然只允许本页。
const EDITOR_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob: data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

function sendText(res, status, text, extra = {}) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', ...extra });
  res.end(text);
}

function sendJson(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(value));
}

// 会话令牌三种带法：请求头（脚本调用）、查询串（媒体元素）、Cookie（页面自己发的请求）。
// Cookie 是给"前端零改动"用的：它由页面响应种下，同源 fetch 与 <audio> 都会自动带上。
function readCookie(header, name) {
  if (typeof header !== 'string') return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function authorized(req, url, token) {
  if (tokenEquals(req.headers['x-anyaudio-token'], token)) return true;
  if (tokenEquals(url.searchParams.get('t'), token)) return true;
  return tokenEquals(readCookie(req.headers.cookie, COOKIE_NAME), token);
}

function sessionCookie(value) {
  return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Strict`;
}

function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return null;
  let start = match[1] === '' ? null : Number(match[1]);
  let end = match[2] === '' ? null : Number(match[2]);
  if (start === null) {
    if (end === null) return null;
    start = size - end;
    end = size - 1;
  } else if (end === null || end >= size) {
    end = size - 1;
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= size) {
    return { invalid: true };
  }
  return { start, end };
}

function toneWav(seconds = 1.5, freq = 440, rate = 48000) {
  const frames = Math.floor(seconds * rate);
  const buf = Buffer.alloc(44 + frames * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + frames * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i += 1) {
    const sample = Math.sin((2 * Math.PI * freq * i) / rate) * 0.3 * 32767;
    buf.writeInt16LE(Math.round(sample), 44 + i * 2);
  }
  return buf;
}

export function createBridge(options = {}) {
  const dataDir = path.resolve(options.dataDir ?? path.join(process.cwd(), '.anyaudio-bridge'));
  const workspaceRoots = (options.roots ?? []).map((root) => path.resolve(root));
  const roots = [dataDir, ...workspaceRoots];
  const token = options.token ?? createToken();
  const state = {
    port: 0,
    host: '127.0.0.1',
    token,
    url: '',
    startedAt: new Date().toISOString(),
    pid: process.pid,
  };

  const registry = new MediaRegistry(roots);
  const mediaDir = path.join(dataDir, 'media');
  mkdirSync(mediaDir, { recursive: true });
  const samplePath = path.join(mediaDir, 'sample.wav');
  if (!existsSync(samplePath)) writeFileSync(samplePath, toneWav());
  const sampleId = registry.register(samplePath);

  // 真剪辑台：把现有宿主路由挂到 /api/dsh-any-audio，前缀不变，前端零改动。
  const host = createHostContext({
    roots: workspaceRoots.length ? workspaceRoots : [dataDir],
    logger: options.log,
  });

  const project = {
    id: 'bridge-probe',
    title: 'AnyAudio 剪辑台（Bridge 探针）',
    version: 1,
    updatedAt: state.startedAt,
    clips: [
      {
        id: 'clip-1',
        label: '测试音',
        track: 'voice',
        mediaId: sampleId,
        startSec: 0,
        durationSec: 1.5,
      },
    ],
  };

  async function serveFile(req, res, file, { cacheControl = 'no-store' } = {}) {
    const stat = await fsp.stat(file);
    const type = contentTypeFor(file);
    const range = req.headers.range ? parseRange(req.headers.range, stat.size) : null;
    if (range && range.invalid) {
      res.writeHead(416, { 'content-range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    if (range) {
      res.writeHead(206, {
        'content-type': type,
        'content-length': String(range.end - range.start + 1),
        'content-range': `bytes ${range.start}-${range.end}/${stat.size}`,
        'accept-ranges': 'bytes',
        'cache-control': cacheControl,
      });
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      createReadStream(file, { start: range.start, end: range.end }).pipe(res);
      return;
    }
    res.writeHead(200, {
      'content-type': type,
      'content-length': String(stat.size),
      'accept-ranges': 'bytes',
      'cache-control': cacheControl,
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(file).pipe(res);
  }

  const server = createServer(async (req, res) => {
    try {
      applySecurityHeaders(res);
      const method = req.method ?? 'GET';
      const isRead = method === 'GET' || method === 'HEAD';
      if (!isLoopbackHost(req.headers.host, state.port)) {
        sendText(res, 403, 'bad host');
        return;
      }

      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      const pathname = url.pathname;

      // 存活端点：页面跨端口重连要用它，所以放开 Origin 且允许跨源读取状态码；
      // 只回 {ok:true}，不带任何数据，也不下发 CORS 头。
      if (pathname === '/health') {
        if (!isRead) {
          sendText(res, 405, 'method not allowed', { allow: 'GET, HEAD' });
          return;
        }
        res.removeHeader('cross-origin-resource-policy');
        sendJson(res, 200, { ok: true, app: 'anyaudio', version: process.env.ANYAUDIO_BRIDGE_VERSION ?? 'dev' });
        return;
      }

      if (!originAllowed(req.headers.origin, state.port)) {
        sendText(res, 403, 'bad origin');
        return;
      }

      if (pathname === '/' || pathname === '/index.html') {
        if (!isRead) return sendText(res, 405, 'method not allowed', { allow: 'GET, HEAD' });
        const template = await fsp.readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
        const portSpec = `${options.portBase ?? DEFAULT_PORT_BASE}:${options.portSpan ?? DEFAULT_PORT_SPAN}`;
        const html = template.replaceAll(TOKEN_META, token).replaceAll(PORT_SPEC_META, portSpec);
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': CSP,
          'set-cookie': sessionCookie(token),
        });
        res.end(html);
        return;
      }

      // 真剪辑台页面。
      if (pathname === '/editor' || pathname === '/editor.html') {
        if (!isRead) return sendText(res, 405, 'method not allowed', { allow: 'GET, HEAD' });
        const template = await fsp.readFile(path.join(PUBLIC_DIR, 'editor.html'), 'utf8');
        const html = template.replaceAll(ROOTS_META, JSON.stringify(host.roots).replaceAll('"', '&quot;'));
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': EDITOR_CSP,
          'set-cookie': sessionCookie(token),
        });
        res.end(html);
        return;
      }

      // 设置页：与剪辑台同一个服务、同一份接口，只是换一个页面。
      if (pathname === '/settings' || pathname === '/settings.html') {
        if (!isRead) return sendText(res, 405, 'method not allowed', { allow: 'GET, HEAD' });
        const html = await fsp.readFile(path.join(PUBLIC_DIR, 'settings.html'), 'utf8');
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-security-policy': EDITOR_CSP,
          'set-cookie': sessionCookie(token),
        });
        res.end(html);
        return;
      }

      // 剪辑台的全部接口：原样交给现有宿主路由，前缀与 DSH 版一致。
      if (pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`)) {
        if (!authorized(req, url, token)) {
          sendText(res, 403, 'token required');
          return;
        }
        if (typeof host.handler !== 'function') {
          sendJson(res, 503, { ok: false, error: 'host routes unavailable' });
          return;
        }
        await host.handler(req, res);
        return;
      }

      if (pathname === '/app.js' || pathname === '/app.css' || pathname === '/editor.js' || pathname === '/settings.js' || pathname === '/boot-guard.js') {
        if (!isRead) return sendText(res, 405, 'method not allowed', { allow: 'GET, HEAD' });
        const file = path.join(PUBLIC_DIR, pathname.slice(1));
        await serveFile(req, res, file);
        return;
      }

      if (pathname === '/api/project') {
        if (!isRead) return sendText(res, 405, 'method not allowed', { allow: 'GET, HEAD' });
        if (!tokenEquals(req.headers['x-anyaudio-token'], token)) {
          sendJson(res, 401, { error: 'token required' });
          return;
        }
        sendJson(res, 200, { project, mediaBase: '/media/' });
        return;
      }

      if (pathname.startsWith('/media/')) {
        const id = pathname.slice('/media/'.length);
        if (!authorized(req, url, token)) {
          sendText(res, 403, 'token required');
          return;
        }
        const file = registry.resolve(id);
        if (!file) {
          sendText(res, 404, 'not found');
          return;
        }
        await serveFile(req, res, file);
        return;
      }

      sendText(res, 404, 'not found');
    } catch (err) {
      if (!res.headersSent) sendText(res, 500, 'internal error');
      else res.end();
      if (process.env.ANYAUDIO_BRIDGE_DEBUG) console.error('[bridge]', err);
    }
  });

  server.on('clientError', (_err, socket) => {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
  });

  return {
    registry,
    get info() {
      return { ...state };
    },
    async start() {
      const listening = await listenFirstFree(server, { base: options.portBase, span: options.portSpan });
      state.port = listening.port;
      state.host = listening.host;
      state.url = `http://127.0.0.1:${listening.port}/`;
      if (options.writeAddress !== false) {
        writeAddressFile(dataDir, {
          port: state.port,
          host: state.host,
          url: state.url,
          token,
          pid: state.pid,
          startedAt: state.startedAt,
          skipped: listening.skipped,
        });
      }
      return { ...state, skipped: listening.skipped };
    },
    async stop() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
