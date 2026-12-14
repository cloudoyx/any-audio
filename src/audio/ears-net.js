/**
 * Network helpers for the ears installer: proxy discovery, a small proxy-aware
 * fetch, and bounded speed probes.
 *
 * Node's fetch ignores both the Windows Internet Settings proxy and
 * HTTP(S)_PROXY unless the app was started with --use-env-proxy. A machine in
 * China usually has to go through the proxy it already runs to reach GitHub or
 * Hugging Face, so the installer reads that existing configuration instead of
 * asking for a new one. When the proxy refuses a connection the request falls
 * back to a direct one; nothing here writes to the system or Clash config.
 */
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { platform as osPlatform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { HttpsProxyAgent } from 'https-proxy-agent'

/** How many bytes one probe reads before it cancels the response. */
export const PROBE_BYTES = 256 * 1024
/** A probe that has not finished by then is treated as unreachable. */
export const PROBE_TIMEOUT_MS = 8000

const LOCAL_HOSTS = new Set(['localhost', '0.0.0.0', '::1', '[::1]'])

export function isLocalHost(host) {
  const value = String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  if (!value) return false
  if (LOCAL_HOSTS.has(value)) return true
  return /^127\./.test(value) || value === '::1'
}

/** `127.0.0.1:7890` and `http://host:port` both become a usable proxy URL. */
export function normalizeProxyUrl(raw) {
  const value = String(raw ?? '').trim()
  if (!value) return null
  if (/^(direct|none|off)$/i.test(value)) return null
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`
  try {
    const url = new URL(withScheme)
    if (!/^https?:$/.test(url.protocol)) return null // SOCKS is not supported here.
    if (!url.hostname) return null
    return url.toString().replace(/\/$/, '')
  } catch {
    return null
  }
}

function firstEnv(env, names) {
  for (const name of names) {
    const value = env?.[name]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

export function proxyFromEnv(env = process.env) {
  return normalizeProxyUrl(firstEnv(env, [
    'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'HTTP_PROXY', 'http_proxy',
  ]))
}

export function noProxyFromEnv(env = process.env) {
  return firstEnv(env, ['NO_PROXY', 'no_proxy'])
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** NO_PROXY / ProxyOverride matching, including `*`, `127.*` and `<local>`. */
export function matchesNoProxy(noProxy, host) {
  const target = String(host ?? '').toLowerCase().replace(/^\[|\]$/g, '')
  if (!noProxy || !target) return false
  for (const raw of String(noProxy).split(/[;,]/)) {
    let entry = raw.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true
    if (entry === '<local>') {
      if (!target.includes('.')) return true
      continue
    }
    entry = entry.replace(/^\[|\]$/g, '')
    if (/^[^:]+:\d+$/.test(entry)) entry = entry.replace(/:\d+$/, '')
    if (entry.startsWith('.')) {
      if (target === entry.slice(1) || target.endsWith(entry)) return true
      continue
    }
    if (entry.includes('*')) {
      const pattern = new RegExp(`^${entry.split('*').map(escapeRegExp).join('.*')}$`)
      if (pattern.test(target)) return true
      continue
    }
    if (target === entry || target.endsWith(`.${entry}`)) return true
  }
  return false
}

/** Parse the three registry values this module uses; a missing value means off. */
export function parseWindowsProxy(text) {
  const value = (name) => {
    const match = new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.+?)\\s*$`, 'mi').exec(String(text ?? ''))
    return match?.[1]?.trim() ?? ''
  }
  const enabled = value('ProxyEnable')
  const server = value('ProxyServer')
  if (!server) return null
  if (!/^(0x)?1$/i.test(enabled)) return null
  const https = /(?:^|;)https=([^;]+)/i.exec(server)?.[1]
  const http = /(?:^|;)http=([^;]+)/i.exec(server)?.[1]
  const chosen = https ?? http ?? server
  const proxy = normalizeProxyUrl(chosen)
  if (!proxy) return null
  return { proxy, noProxy: value('ProxyOverride') }
}

async function capture(command, args, { timeoutMs = 5000 } = {}) {
  const scratch = await mkdtemp(join(tmpdir(), 'anyaudio-net-'))
  const outPath = join(scratch, 'stdout')
  const errPath = join(scratch, 'stderr')
  const out = await open(outPath, 'w')
  const err = await open(errPath, 'w')
  try {
    const code = await new Promise((resolvePromise) => {
      const child = spawn(command, args, { windowsHide: true, stdio: ['ignore', out.fd, err.fd] })
      const timer = setTimeout(() => {
        try { child.kill() } catch {}
      }, timeoutMs)
      child.on('error', () => {
        clearTimeout(timer)
        resolvePromise(-1)
      })
      child.on('close', (exitCode) => {
        clearTimeout(timer)
        resolvePromise(exitCode ?? -1)
      })
    })
    return {
      code,
      stdout: readFileSync(outPath, 'utf8'),
      stderr: readFileSync(errPath, 'utf8'),
    }
  } finally {
    await out.close().catch(() => {})
    await err.close().catch(() => {})
    await rm(scratch, { recursive: true, force: true })
  }
}

let windowsProxyCache = null

export function resetWindowsProxyCache() {
  windowsProxyCache = null
}

async function windowsSystemProxy() {
  if (osPlatform() !== 'win32') return null
  windowsProxyCache ??= (async () => {
    const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
    const { code, stdout } = await capture('reg', ['query', key])
    if (code !== 0) return null
    return parseWindowsProxy(stdout)
  })().catch(() => null)
  return windowsProxyCache
}

/**
 * The proxy this machine already uses: an explicit option first, then the
 * environment, then the Windows Internet Settings entry. `false` / `off` turns
 * proxying off entirely.
 */
export async function resolveProxy(options = {}) {
  const env = options.env ?? process.env
  const setting = options.proxy
  if (setting === false || (typeof setting === 'string' && /^(none|direct|off)$/i.test(setting.trim()))) {
    return { proxy: null, source: 'off', noProxy: '' }
  }
  if (typeof setting === 'string' && setting.trim()) {
    const proxy = normalizeProxyUrl(setting)
    return { proxy, source: proxy ? 'option' : 'off', noProxy: options.noProxy ?? noProxyFromEnv(env) }
  }
  const envProxy = proxyFromEnv(env)
  if (envProxy) return { proxy: envProxy, source: 'env', noProxy: options.noProxy ?? noProxyFromEnv(env) }
  const system = (options.platform ?? osPlatform()) === 'win32' ? await windowsSystemProxy() : null
  if (system?.proxy) return { proxy: system.proxy, source: 'system', noProxy: system.noProxy }
  return { proxy: null, source: 'none', noProxy: options.noProxy ?? noProxyFromEnv(env) }
}

/** Host only: a proxy URL may carry credentials that must not reach a log. */
export function proxyLabel(proxy) {
  try {
    return new URL(proxy).host
  } catch {
    return 'proxy'
  }
}

function headerValue(headers, name) {
  const key = String(name).toLowerCase()
  const value = headers?.[key]
  return Array.isArray(value) ? value.join(', ') : value ?? null
}

function abortError(reason) {
  const error = new Error(reason?.message ?? 'download cancelled')
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  return error
}

function isProxyFailure(error) {
  const code = String(error?.code ?? '')
  if (/^(ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|EAI_AGAIN|EPIPE|ERR_TLS|CERT_)/i.test(code)) {
    return true
  }
  return /proxy|tunnel/i.test(String(error?.message ?? ''))
}

/** One request, optionally tunnelled through an HTTP proxy. */
function requestVia(target, init = {}, proxy = null) {
  return new Promise((resolvePromise, rejectPromise) => {
    let url
    try {
      url = new URL(target)
    } catch {
      rejectPromise(new Error(`invalid download URL: ${target}`))
      return
    }
    if (!/^https?:$/.test(url.protocol)) {
      rejectPromise(new Error(`unsupported protocol: ${url.protocol}`))
      return
    }
    const method = init.method ?? 'GET'
    const headers = { ...(init.headers ?? {}) }
    if (!Object.keys(headers).some((name) => name.toLowerCase() === 'user-agent')) {
      // Some CDNs (ModelScope's object storage, for one) answer 403 without one.
      headers['user-agent'] = 'AnyAudio/1.0'
    }
    if (!Object.keys(headers).some((name) => name.toLowerCase() === 'accept-encoding')) {
      headers['accept-encoding'] = 'identity'
    }
    const signal = init.signal
    let settled = false
    let request = null
    let response = null
    let cleanup = () => {}
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    const onAbort = () => {
      const error = abortError(signal?.reason)
      try { request?.destroy(error) } catch {}
      try { response?.destroy?.(error) } catch {}
      finish(rejectPromise, error)
    }
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      cleanup = () => signal.removeEventListener?.('abort', onAbort)
    }
    const onResponse = (incoming) => {
      response = incoming
      // A destroyed redirect/aborted response emits 'error'; the consumer sees
      // the failure through the body, so this listener only prevents a crash.
      incoming.on('error', () => {})
      incoming.once('end', cleanup)
      incoming.once('close', cleanup)
      finish(resolvePromise, {
        ok: incoming.statusCode >= 200 && incoming.statusCode < 300,
        status: incoming.statusCode,
        statusText: incoming.statusMessage,
        url: url.toString(),
        headers: { get: (name) => headerValue(incoming.headers, name) },
        body: incoming,
      })
    }
    try {
      if (url.protocol === 'https:') {
        request = httpsRequest(url, {
          method,
          headers,
          agent: proxy ? new HttpsProxyAgent(proxy) : undefined,
        }, onResponse)
      } else if (proxy) {
        const proxyUrl = new URL(proxy)
        if (proxyUrl.protocol !== 'http:') throw new Error('only http(s) proxies are supported')
        request = httpRequest({
          hostname: proxyUrl.hostname,
          port: proxyUrl.port || 80,
          method,
          path: url.toString(),
          headers: { ...headers, host: url.host },
          agent: false,
        }, onResponse)
      } else {
        request = httpRequest(url, { method, headers }, onResponse)
      }
      request.on('error', (error) => {
        cleanup()
        finish(rejectPromise, error)
      })
      request.end()
    } catch (error) {
      cleanup()
      finish(rejectPromise, error)
    }
  })
}

async function proxiedFetch(url, init = {}, config) {
  let current = String(url)
  let method = init.method ?? 'GET'
  for (let hop = 0; hop <= 5; hop += 1) {
    let target
    try {
      target = new URL(current)
    } catch {
      throw new Error(`invalid download URL: ${current}`)
    }
    const bypass = (!config.allowLocalProxy && isLocalHost(target.hostname))
      || matchesNoProxy(config.noProxy, target.hostname)
    const useProxy = Boolean(config.proxy) && !bypass && !config.state?.dead
    let response
    try {
      response = await requestVia(current, { ...init, method }, useProxy ? config.proxy : null)
    } catch (error) {
      if (useProxy && isProxyFailure(error)) {
        if (config.state) config.state.dead = true
        response = await requestVia(current, { ...init, method }, null)
      } else {
        throw error
      }
    }
    if (useProxy && response.status === 407) {
      if (config.state) config.state.dead = true
      response.body?.destroy?.()
      response = await requestVia(current, { ...init, method }, null)
    }
    const location = response.headers.get('location')
    if ([301, 302, 303, 307, 308].includes(response.status) && location) {
      response.body?.destroy?.()
      current = new URL(location, current).toString()
      if (response.status === 303) method = 'GET'
      continue
    }
    return response
  }
  throw new Error('too many redirects')
}

/**
 * A fetch-shaped function. An injected fetchImpl is used verbatim (tests);
 * otherwise requests follow the resolved proxy and fall back to a direct
 * connection after the proxy has failed once.
 */
export function createFetch({ fetchImpl, proxy, noProxy, allowLocalProxy = false } = {}) {
  if (fetchImpl) return fetchImpl
  if (!proxy) return (url, init) => fetch(url, init)
  const state = { dead: false }
  const fn = (url, init = {}) => proxiedFetch(url, init, { proxy, noProxy, allowLocalProxy, state })
  fn.proxy = proxy
  fn.proxyState = state
  return fn
}

/**
 * Read at most `probeBytes` with a hard deadline and report throughput.
 * A Range request keeps the probe small even when the file is 400 MB.
 */
export async function probeUrl(url, options = {}) {
  const doFetch = options.fetch ?? fetch
  const signal = options.signal
  const probeBytes = options.probeBytes ?? PROBE_BYTES
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal?.reason)
  if (signal?.aborted) throw abortError(signal.reason)
  signal?.addEventListener?.('abort', onAbort, { once: true })
  const timer = setTimeout(() => controller.abort(new Error('probe timeout')), timeoutMs)
  const started = Date.now()
  let firstByteMs = null
  let bytes = 0
  try {
    const response = await doFetch(url, {
      headers: { Range: `bytes=0-${probeBytes - 1}` },
      signal: controller.signal,
    })
    if (!response.ok && response.status !== 206) throw new Error(`HTTP ${response.status}`)
    const reader = response.body?.getReader ? response.body.getReader() : null
    if (reader) {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (firstByteMs === null) firstByteMs = Date.now() - started
        bytes += value?.length ?? 0
        if (bytes >= probeBytes) {
          await reader.cancel?.().catch?.(() => {})
          break
        }
      }
    } else if (response.body && typeof response.body[Symbol.asyncIterator] === 'function') {
      for await (const value of response.body) {
        if (firstByteMs === null) firstByteMs = Date.now() - started
        bytes += value?.length ?? 0
        if (bytes >= probeBytes) break
      }
      response.body?.destroy?.()
    }
    if (bytes <= 0) throw new Error('probe returned no bytes')
    const elapsed = Math.max(1, Date.now() - started)
    return {
      url,
      bytes,
      elapsed,
      firstByteMs: firstByteMs ?? elapsed,
      speed: bytes / (elapsed / 1000),
    }
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) {
      throw new Error(`probe timed out after ${timeoutMs} ms`)
    }
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

export function formatSpeed(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '0 KB/s'
  if (bytesPerSecond >= 1024 * 1024) return `${(bytesPerSecond / 1024 / 1024).toFixed(1)} MB/s`
  return `${Math.max(1, Math.round(bytesPerSecond / 1024))} KB/s`
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'unknown'
  if (seconds < 60) return `${Math.ceil(seconds)} s`
  if (seconds < 3600) return `${Math.ceil(seconds / 60)} min`
  return `${(seconds / 3600).toFixed(1)} h`
}

export const __earsNetTest = {
  capture, requestVia, proxiedFetch, headerValue, isProxyFailure,
}
