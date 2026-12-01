// 本地服务的三道门：只监听回环、Host/Origin 校验、令牌比较。
// 媒体路由必须走查询串令牌——<audio>/<video> 无法自定义请求头。
import { randomBytes, timingSafeEqual } from 'node:crypto';

export function createToken() {
  return randomBytes(32).toString('hex');
}

export function tokenEquals(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function isLoopbackHost(hostHeader, port) {
  if (typeof hostHeader !== 'string') return false;
  const host = hostHeader.toLowerCase();
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

export function originAllowed(origin, port) {
  if (origin === undefined) return true;
  const value = String(origin).toLowerCase();
  return value === `http://127.0.0.1:${port}` || value === `http://localhost:${port}`;
}

// 恒定存在、不下发的安全响应头；绝不设置 Access-Control-Allow-Origin。
export function applySecurityHeaders(res) {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('cross-origin-resource-policy', 'same-origin');
  res.setHeader('referrer-policy', 'no-referrer');
}
