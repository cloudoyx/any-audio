// 状态文件：记「每样东西什么状态、提示过没有」。与宿主无关，DSH 与 WorkBuddy 各存各的。
// 事实部分由调用方（适配层）算；这里只负责读写与"提示过"标记。
// 读-改-写全程加文件锁：服务进程和工具进程可能同时改。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { storagePath } from './storage.js'
import { withFileLock } from './file-lock.js'

const STATUS_VERSION = 1

export function statusPath() {
  return storagePath('status.json')
}

function emptyStatus() {
  return { version: STATUS_VERSION, items: {} }
}

export async function readStatus() {
  try {
    const raw = JSON.parse(await readFile(statusPath(), 'utf8'))
    return {
      version: STATUS_VERSION,
      items: raw && typeof raw.items === 'object' && raw.items ? raw.items : {},
    }
  } catch {
    return emptyStatus()
  }
}

export async function writeStatus(status) {
  const file = statusPath()
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, `${JSON.stringify(status, null, 2)}\n`, 'utf8')
  await rename(tmp, file)
  return status
}

/** 在锁内读-改-写，避免并发时丢更新。 */
async function mutateStatus(mutate) {
  const file = statusPath()
  await mkdir(dirname(file), { recursive: true })
  return withFileLock(file, async () => {
    const status = await readStatus()
    const next = await mutate(status)
    await writeStatus(next)
    return next
  })
}

/** 记一样东西的状态；没提过的字段保持原样。 */
export async function recordItem(key, patch) {
  return mutateStatus((status) => {
    const next = { ...status, items: { ...status.items } }
    next.items[key] = { ...(next.items[key] ?? {}), ...patch }
    return next
  })
}

/** "已经提醒过用户一次"——软缺失只会提一次。 */
export async function markNotified(key) {
  return recordItem(key, { notified: true })
}
