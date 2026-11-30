// 把真实剪辑台挂到本地网页上的入口。
// 这里只做"装配"：提供宿主侧 ctx 的三个能力（路由挂载、工作区列表、凭据），
// 其余全部复用 src/host 与 src/client 的现有实现。
import { registerAnyAudioRoutes } from '../../src/host/routes.js';

const WORKSPACE_KEYS = new Set(['workspaceRegistry', 'workspace']);

/**
 * 一个最小宿主上下文。
 *
 * DSH 里有三样东西是被路由和剪辑台直接读取的：
 *   webServer   —— 路由往哪儿挂
 *   workspace*  —— 允许打开的目录（剪辑台会拿它反查 root，对不上就 403）
 *   credentials —— 配音密钥（第一关用不到，返回 undefined 即可）
 */
export function createHostContext({ roots = [], sessionIds = ['bridge'], logger } = {}) {
  const mounted = new Map();
  const list = () => roots.map((root) => ({ path: root, sessionIds }));

  const ctx = {
    get(key) {
      if (key === 'webServer') {
        return {
          register({ path, handler }) {
            mounted.set(path, handler);
            return () => mounted.delete(path);
          },
        };
      }
      if (WORKSPACE_KEYS.has(key)) return { list };
      return undefined;
    },
  };

  const registered = registerAnyAudioRoutes(ctx, { log: logger, workspaceRoot: roots[0] });
  const [prefix] = mounted.keys();

  return {
    ctx,
    roots,
    prefix,
    handler: prefix ? mounted.get(prefix) : null,
    dispose: registered?.dispose,
  };
}
