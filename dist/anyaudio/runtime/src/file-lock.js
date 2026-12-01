// 进程间文件锁：读-改-写共用同一份文件时必须串行，否则两个进程会互相覆盖。
// 用独占创建（wx）做锁，带过期时间；持锁进程被砍掉时后来者能自己捡起。
import { closeSync, openSync, rmSync, statSync } from 'node:fs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function withFileLock(file, fn, { timeoutMs = 3000, staleMs = 5000 } = {}) {
  const lock = `${file}.lock`;
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  while (fd === null) {
    try {
      fd = openSync(lock, 'wx');
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > staleMs) rmSync(lock, { force: true });
      } catch {
        /* 锁刚好被释放 */
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for lock: ${lock}`);
      await sleep(25);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      /* ignore */
    }
    rmSync(lock, { force: true });
  }
}
