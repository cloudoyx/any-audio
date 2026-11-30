// 设置页独立启动页：直接复用 DSH 版那套设置界面（Page 自带四个分块）。
// 数据仍走 /api/dsh-any-audio/*，与剪辑台同源同服务。
import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Page } from '../../../src/client/settings.js';

createRoot(document.getElementById('root')).render(createElement(Page));
