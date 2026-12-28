// 浏览器测试共用的依赖解析：playwright-core 与本机浏览器。
// 顺序固定为“显式覆盖 → 本仓库依赖 → 系统已装浏览器”，因此在 CI、本机
// 和他人机器上都不依赖某个固定的仓库路径。
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

// PLAYWRIGHT_CORE_DIR 指向包含 node_modules 的项目目录（例如共享依赖的仓库根）。
export function loadPlaywright() {
  const failures = []
  const fromDir = process.env.PLAYWRIGHT_CORE_DIR
  if (fromDir) {
    try {
      return createRequire(join(resolve(fromDir), 'browser-deps-anchor.js'))('playwright-core')
    } catch (error) {
      failures.push(`PLAYWRIGHT_CORE_DIR=${fromDir}: ${error.message}`)
    }
  }
  try {
    return createRequire(import.meta.url)('playwright-core')
  } catch (error) {
    failures.push(`本地 node_modules: ${error.message}`)
  }
  const error = new Error(
    'playwright-core 不可用：先运行 npm install，或把 PLAYWRIGHT_CORE_DIR 指向已装 playwright-core 的项目目录。\n  ' +
      failures.join('\n  '))
  error.code = 'PLAYWRIGHT_MISSING'
  throw error
}

// 先认显式指定，再用 playwright 自带的 Chromium，最后找系统浏览器。
export function findBrowser(chromium) {
  const explicit = [process.env.ROLL_CHROME, process.env.ENVELOPE_EDGE, process.env.BROWSER_EXECUTABLE]
  for (const candidate of explicit) {
    if (candidate && existsSync(candidate)) return candidate
  }
  try {
    const bundled = chromium?.executablePath?.()
    if (bundled && existsSync(bundled)) return bundled
  } catch { /* 没有下载过 playwright 浏览器 */ }
  for (const candidate of systemBrowsers()) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

function systemBrowsers() {
  const programFiles = process.env['PROGRAMFILES'] || 'C:/Program Files'
  const programFilesX86 = process.env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)'
  const localAppData = process.env['LOCALAPPDATA'] || ''
  if (process.platform === 'win32') {
    return [
      join(programFilesX86, 'Microsoft/Edge/Application/msedge.exe'),
      join(programFiles, 'Microsoft/Edge/Application/msedge.exe'),
      ...(localAppData ? [join(localAppData, 'Microsoft/Edge/Application/msedge.exe')] : []),
      join(programFiles, 'Google/Chrome/Application/chrome.exe'),
      join(programFilesX86, 'Google/Chrome/Application/chrome.exe'),
      ...(localAppData ? [join(localAppData, 'Google/Chrome/Application/chrome.exe')] : []),
    ]
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ]
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/snap/bin/chromium',
  ]
}

export function hasFfmpeg() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}
