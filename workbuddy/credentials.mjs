// 凭据文件：WorkBuddy 版自己存，DSH 版用宿主的凭据服务。
// 放在存储根下，权限 600；引擎和本地服务都从同一个文件读。
// 读-改-写全程加文件锁：设置页写密钥与工具读取可能并发。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { storagePath } from '../src/storage.js';
import { withFileLock } from '../src/file-lock.js';

export function credentialsPath() {
  return storagePath('credentials.json');
}

async function readAll() {
  try {
    const raw = JSON.parse(await readFile(credentialsPath(), 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

async function writeAll(values) {
  const file = credentialsPath();
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(values, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(tmp, file);
}

async function mutate(mutateValues) {
  const file = credentialsPath();
  await mkdir(dirname(file), { recursive: true });
  return withFileLock(file, async () => {
    const values = await readAll();
    const next = await mutateValues(values);
    await writeAll(next);
    return next;
  });
}

export async function getCredential(ref) {
  const values = await readAll();
  const value = values[ref];
  return typeof value === 'string' && value ? value : null;
}

export async function credentialInfo(ref) {
  const value = await getCredential(ref);
  return { key: ref, configured: Boolean(value) };
}

export async function setCredential(ref, value) {
  const next = await mutate((values) => {
    const copy = { ...values };
    if (typeof value === 'string' && value.trim()) copy[ref] = value.trim();
    else delete copy[ref];
    return copy;
  });
  return { key: ref, configured: Boolean(next[ref]) };
}

export async function unsetCredential(ref) {
  const next = await mutate((values) => {
    const copy = { ...values };
    delete copy[ref];
    return copy;
  });
  return { key: ref, configured: Boolean(next[ref]) };
}
