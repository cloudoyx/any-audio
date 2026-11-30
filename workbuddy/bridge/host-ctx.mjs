// 把真实剪辑台挂到本地网页上的入口。
// 这里只做"装配"：提供宿主侧 ctx 的三个能力（路由挂载、工作区列表、凭据），
// 其余全部复用 src/host 与 src/client 的现有实现。
import { registerAnyAudioRoutes } from '../../src/host/routes.js';
import { credentialInfo, getCredential, setCredential, unsetCredential } from '../credentials.mjs';
import { HOST_CAPABILITIES } from '../capabilities.mjs';

const WORKSPACE_KEYS = new Set(['workspaceRegistry', 'workspace']);

/** 宿主凭据服务的替身：WorkBuddy 版自己存一个文件，接口形状与 DSH 一致。 */
const credentials = {
  describe(ref) {
    return credentialInfo(ref);
  },
  async resolve(ref) {
    const value = await getCredential(ref);
    return value ? { value } : null;
  },
  set(ref, value) {
    return setCredential(ref, value);
  },
  unset(ref) {
    return unsetCredential(ref);
  },
};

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
      if (key === 'credentials') return credentials;
      if (key === 'hostCapabilities') return HOST_CAPABILITIES;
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
