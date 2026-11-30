// 凭据文件：WorkBuddy 版自己存，DSH 版用宿主的凭据服务。
// 放在存储根下，权限 600；引擎和本地服务都从同一个文件读。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { storagePath } from '../src/storage.js';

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
  const values = await readAll();
  if (typeof value === 'string' && value.trim()) values[ref] = value.trim();
  else delete values[ref];
  await writeAll(values);
  return { key: ref, configured: Boolean(values[ref]) };
}

export async function unsetCredential(ref) {
  const values = await readAll();
  delete values[ref];
  await writeAll(values);
  return { key: ref, configured: false };
}
