// 把"值得说一声"的提醒集中处理：取出来、标成已提过、附上设置页链接。
// 只对软缺失用；硬缺失由工具直接失败，不走这里。
import { markNotified } from '../../src/status.js';
import { readiness } from './readiness.mjs';
import { ensureBridge } from './bridge-control.mjs';

export async function collectReminders(workspaceRoot, only = null) {
  const ready = await readiness();
  const pending = (ready.reminders ?? []).filter((item) => !only || only.includes(item.key));
  if (pending.length === 0) return [];

  const info = await ensureBridge({ workspaceRoot });
  const settingsUrl = `${info.url}settings`;
  const result = [];
  for (const item of pending) {
    await markNotified(item.key);
    result.push({ ...item, settingsUrl });
  }
  return result;
}
