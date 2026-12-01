// 逻辑标识 → 文件：不接受任何路径参数，只接受服务端登记的标识。
// 每次解析都重新校验 realpath 仍在白名单根内，防止文件被换成指向外部的链接。
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const ID_PATTERN = /^m_[0-9a-f]{16}$/;
const TYPES = new Map([
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.wav', 'audio/wav'],
  ['.mp3', 'audio/mpeg'],
  ['.ogg', 'audio/ogg'],
  ['.flac', 'audio/flac'],
  ['.m4a', 'audio/mp4'],
  ['.mp4', 'video/mp4'],
  ['.webm', 'video/webm'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.svg', 'image/svg+xml'],
  ['.json', 'application/json; charset=utf-8'],
  ['.mid', 'audio/midi'],
]);

export class MediaRegistry {
  constructor(roots) {
    if (!Array.isArray(roots) || roots.length === 0) throw new Error('ROOTS_REQUIRED');
    // 根目录先解成真实路径：数据目录常是 junction（Windows 上很常见），
    // 而文件一律按 realpath 比较，两边不对齐会把合法文件判成越界。
    this.roots = roots.map((root) => {
      const resolved = path.resolve(root);
      try {
        return realpathSync(resolved);
      } catch {
        return resolved;
      }
    });
    this.byId = new Map();
  }

  inside(realPath) {
    return this.roots.some((root) => {
      const rel = path.relative(root, realPath);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    });
  }

  register(absPath) {
    const real = realpathSync(path.resolve(absPath));
    if (!this.inside(real)) {
      throw Object.assign(new Error('OUTSIDE_ALLOWED_ROOTS'), { code: 'OUTSIDE_ALLOWED_ROOTS' });
    }
    const stat = statSync(real);
    const id = 'm_' + createHash('sha1').update(`${real}\u0000${stat.size}\u0000${stat.mtimeMs}`).digest('hex').slice(0, 16);
    this.byId.set(id, real);
    return id;
  }

  resolve(id) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) return null;
    const recorded = this.byId.get(id);
    if (!recorded) return null;
    let real;
    try {
      real = realpathSync(recorded);
    } catch {
      return null;
    }
    return this.inside(real) ? real : null;
  }
}

export function contentTypeFor(file) {
  return TYPES.get(path.extname(file).toLowerCase()) ?? 'application/octet-stream';
}
