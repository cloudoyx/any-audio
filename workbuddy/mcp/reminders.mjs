// 软提醒的落地方式：第一次遇到就「停下」，把话交给用户，等他配置或说继续。
// 停下时把这几项标成已提醒，下一次调用才会真正放行——这就是"等用户确认"。
import { markNotified } from '../../src/status.js';
import { readiness } from './readiness.mjs';
import { ensureBridge } from './bridge-control.mjs';

const NEXT =
  '现在停下来，不要再调用任何制作工具。把这些缺的东西用一句话告诉用户，并把 settingsUrl 作为可点击链接给出，然后等：用户去设置页配好了，或者明确说“继续”，才可以再次调用本工具。';

export async function stopForReminders(workspaceRoot, only = null) {
  const ready = await readiness();
  const pending = (ready.reminders ?? []).filter((item) => !only || only.includes(item.key));
  if (pending.length === 0) return null;

  const info = await ensureBridge({ workspaceRoot });
  const settingsUrl = `${info.url}settings`;
  for (const item of pending) await markNotified(item.key);

  return {
    ok: false,
    code: 'settings_confirmation_needed',
    message: pending.map((item) => item.message).join(' '),
    items: pending.map((item) => ({ key: item.key, code: item.code, message: item.message })),
    next: NEXT,
    settingsUrl,
  };
}

/** 只读地列出还没处理过的软提醒（不标记、不停止），给设置工具和状态展示用。 */
export async function peekReminders(workspaceRoot) {
  const ready = await readiness();
  if ((ready.reminders ?? []).length === 0) return [];
  const info = await ensureBridge({ workspaceRoot });
  const settingsUrl = `${info.url}settings`;
  return ready.reminders.map((item) => ({ ...item, settingsUrl }));
}
