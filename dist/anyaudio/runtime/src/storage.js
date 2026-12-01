// 存储根：由宿主传入，引擎自己不判断"我是谁家的"。
//
// DSH 传 ~/.dsh/anyaudio（老位置，老用户无感）；WorkBuddy 传自己的目录
// （%LOCALAPPDATA%\AnyAudio\workbuddy）。没有传入时退回 DSH 的历史位置，
// 这样单独跑引擎或跑测试不需要额外设置。
import { homedir } from 'node:os';
import { join } from 'node:path';

let root = null;

export function setStorageRoot(dir) {
  const next = typeof dir === 'string' ? dir.trim() : '';
  root = next || null;
}

export function storageRoot() {
  if (root) return root;
  const fromEnv = process.env.ANYAUDIO_HOME;
  if (fromEnv && fromEnv.trim()) {
    root = fromEnv.trim();
    return root;
  }
  root = join(homedir(), '.dsh', 'anyaudio');
  return root;
}

export function storagePath(...segments) {
  return join(storageRoot(), ...segments);
}
