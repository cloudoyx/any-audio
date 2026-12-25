// 剪辑台独立启动页：把 React 和面板一起装配起来，不依赖 DSH 外壳。
// 数据仍然走 /api/dsh-any-audio/*，所以面板代码一行都不用改。
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import '../../../src/client/clipbay/roll/register.js';
import { ClipBayPanel } from '../../../src/client/clipbay/panel.js';

const meta = (name) => document.querySelector(`meta[name="${name}"]`)?.content ?? '';
const roots = JSON.parse(meta('anyaudio-roots') || '[]');
const sessionId = meta('anyaudio-session') || 'bridge';

// 面板把 useWorkspaces 当 hook 调；这里给一个返回固定快照的替身。
const snapshot = {
  items: roots.map((path, index) => ({
    id: `ws_${index}`,
    path,
    name: path.split(/[\\/]/).filter(Boolean).pop() ?? path,
    sessionIds: [sessionId],
  })),
};
const useWorkspaces = (selector) => (typeof selector === 'function' ? selector(snapshot) : snapshot);

const host = document.getElementById('root');
createRoot(host).render(
  createElement(ClipBayPanel, {
    useWorkspaces,
    sessionId,
    locale: navigator.language,
    standalone: true,
  }),
);
