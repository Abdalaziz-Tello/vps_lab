import { FsError } from '../types';
import type { FsNode, Cred } from '../types';

type DirNode = Extract<FsNode, { kind: 'dir' }>;
type Perm = 'r' | 'w' | 'x';
interface Found { node: FsNode; parent: DirNode | null; name: string }

const MAX_LINKS = 40;
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export class Vfs {
  constructor(public root: FsNode, private now: () => number) {}

  resolve(cwd: string, p: string): string {
    const parts: string[] = [];
    const src = p.startsWith('/') ? p : `${cwd}/${p}`;
    for (const seg of src.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') parts.pop();
      else parts.push(seg);
    }
    return '/' + parts.join('/');
  }

  private find(path: string, follow: boolean, c?: Cred): Found {
    const queue = path.split('/').filter((s) => s !== '' && s !== '.');
    let chain: FsNode[] = [this.root];
    let names: string[] = [];
    let links = 0;
    while (queue.length) {
      const seg = queue.shift()!;
      if (seg === '..') {
        if (names.length) { names.pop(); chain.pop(); }
        continue;
      }
      const cur = chain[chain.length - 1];
      if (cur.kind !== 'dir') throw new FsError('ENOTDIR', path);
      if (c && !this.can(cur, c, 'x')) throw new FsError('EACCES', path);
      const child = Object.prototype.hasOwnProperty.call(cur.children, seg) ? cur.children[seg] : undefined;
      if (!child) throw new FsError('ENOENT', path);
      if (child.kind === 'link' && (queue.length > 0 || follow)) {
        if (++links > MAX_LINKS) throw new FsError('ELOOP', path);
        const t = child.target.split('/').filter((s) => s !== '' && s !== '.');
        if (child.target.startsWith('/')) { chain = [this.root]; names = []; }
        queue.unshift(...t);
        continue;
      }
      chain.push(child);
      names.push(seg);
    }
    const node = chain[chain.length - 1];
    const parent = chain.length > 1 ? (chain[chain.length - 2] as DirNode) : null;
    return { node, parent, name: names[names.length - 1] ?? '' };
  }

  /** Split into the (symlink-resolved) parent directory and the final name. */
  private parentOf(path: string, c?: Cred): { dir: DirNode; name: string } {
    const abs = this.resolve('/', path);
    if (abs === '/') throw new FsError('EEXIST', path);
    const i = abs.lastIndexOf('/');
    const dirPath = abs.slice(0, i) || '/';
    const dir = this.find(dirPath, true, c).node;
    if (dir.kind !== 'dir') throw new FsError('ENOTDIR', path);
    return { dir, name: abs.slice(i + 1) };
  }

  lstat(p: string, c?: Cred): FsNode { return this.find(p, false, c).node; }
  stat(p: string, c?: Cred): FsNode { return this.find(p, true, c).node; }
  exists(p: string): boolean {
    try { this.find(p, true); return true; } catch { return false; }
  }

  can(node: FsNode, c: Cred, perm: Perm): boolean {
    const bit = perm === 'r' ? 4 : perm === 'w' ? 2 : 1;
    if (c.uid === 0) {
      if (perm !== 'x') return true;
      return node.kind === 'dir' || (node.mode & 0o111) !== 0;
    }
    const shift = c.uid === node.uid ? 6 : c.gid === node.gid || c.groups.includes(node.gid) ? 3 : 0;
    return ((node.mode >> shift) & bit) !== 0;
  }

  private need(node: FsNode, c: Cred, perm: Perm, path: string) {
    if (!this.can(node, c, perm)) throw new FsError('EACCES', path);
  }

  private needWriteDir(dir: DirNode, c: Cred, path: string) {
    this.need(dir, c, 'w', path);
    this.need(dir, c, 'x', path);
  }

  private checkSticky(dir: DirNode, node: FsNode, c: Cred, path: string) {
    if (dir.mode & 0o1000 && c.uid !== 0 && c.uid !== node.uid && c.uid !== dir.uid) {
      throw new FsError('EACCES', path);
    }
  }

  readFile(p: string, c: Cred): string {
    const n = this.stat(p, c);
    if (n.kind === 'dir') throw new FsError('EISDIR', p);
    if (n.kind !== 'file') throw new FsError('EINVAL', p);
    this.need(n, c, 'r', p);
    return n.data;
  }

  writeFile(p: string, data: string, c: Cred, o: { append?: boolean; mode?: number } = {}): void {
    let existing: FsNode | null = null;
    try { existing = this.stat(p, c); } catch (e) {
      if (!(e instanceof FsError) || e.code !== 'ENOENT') throw e;
    }
    if (existing) {
      if (existing.kind === 'dir') throw new FsError('EISDIR', p);
      if (existing.kind !== 'file') throw new FsError('EINVAL', p);
      this.need(existing, c, 'w', p);
      existing.data = o.append ? existing.data + data : data;
      existing.mtime = this.now();
      return;
    }
    const { dir, name } = this.parentOf(this.followDangling(p), c);
    this.needWriteDir(dir, c, p);
    const t = this.now();
    dir.children[name] = { kind: 'file', mode: o.mode ?? 0o644, uid: c.uid, gid: c.gid, mtime: t, data };
    dir.mtime = t;
  }

  /**
   * Appends to a log file and keeps only its last `max` characters, cut at a line boundary (what logrotate does for
   * the real logs). Simulated logs must not grow without bound: the whole machine is saved as one JSON document.
   */
  appendLog(p: string, data: string, c: Cred, max = 64 * 1024): void {
    this.writeFile(p, data, c, { append: true });
    const n = this.stat(p, c);
    if (n.kind !== 'file' || n.data.length <= max) return;
    let tail = n.data.slice(n.data.length - max);
    const nl = tail.indexOf('\n');
    tail = nl >= 0 ? tail.slice(nl + 1) : '';
    n.data = tail;
  }

  /** If p ends in a (dangling) symlink chain, return the path it ultimately points at. */
  private followDangling(p: string): string {
    let abs = this.resolve('/', p);
    for (let i = 0; i <= MAX_LINKS; i++) {
      const n = this.lstatOrNull(abs);
      if (!n || n.kind !== 'link') return abs;
      const slash = abs.lastIndexOf('/');
      abs = this.resolve(abs.slice(0, slash) || '/', n.target);
    }
    throw new FsError('ELOOP', p);
  }

  mkdir(p: string, c: Cred, o: { parents?: boolean; mode?: number } = {}): void {
    const abs = this.resolve('/', p);
    if (o.parents) {
      let cur = '';
      const segs = abs.split('/').filter(Boolean);
      segs.forEach((seg, i) => {
        cur += '/' + seg;
        const last = i === segs.length - 1;
        if (this.exists(cur)) {
          // Linux: an existing non-directory leaf is EEXIST; one in the middle of the path is ENOTDIR.
          if (this.stat(cur).kind !== 'dir') throw new FsError(last ? 'EEXIST' : 'ENOTDIR', cur);
          return;
        }
        // Intermediate directories get the default mode; only the leaf gets `mode`.
        this.mkdir(cur, c, { mode: last ? o.mode : undefined });
      });
      return;
    }
    if (this.lstatOrNull(abs)) throw new FsError('EEXIST', p);
    const { dir, name } = this.parentOf(abs, c);
    this.needWriteDir(dir, c, p);
    const t = this.now();
    dir.children[name] = { kind: 'dir', mode: o.mode ?? 0o755, uid: c.uid, gid: c.gid, mtime: t, children: {} };
    dir.mtime = t;
  }

  private lstatOrNull(p: string): FsNode | null {
    try { return this.lstat(p); } catch { return null; }
  }

  readdir(p: string, c: Cred): string[] {
    const n = this.stat(p, c);
    if (n.kind !== 'dir') throw new FsError('ENOTDIR', p);
    this.need(n, c, 'r', p);
    return Object.keys(n.children).sort(cmp);
  }

  unlink(p: string, c: Cred): void {
    const f = this.find(this.resolve('/', p), false, c);
    if (!f.parent) throw new FsError('EINVAL', p);
    if (f.node.kind === 'dir') throw new FsError('EISDIR', p);
    this.needWriteDir(f.parent, c, p);
    this.checkSticky(f.parent, f.node, c, p);
    delete f.parent.children[f.name];
    f.parent.mtime = this.now();
  }

  rmdir(p: string, c: Cred): void {
    const f = this.find(this.resolve('/', p), false, c);
    if (!f.parent) throw new FsError('EINVAL', p);
    if (f.node.kind !== 'dir') throw new FsError('ENOTDIR', p);
    if (Object.keys(f.node.children).length) throw new FsError('ENOTEMPTY', p);
    this.needWriteDir(f.parent, c, p);
    this.checkSticky(f.parent, f.node, c, p);
    delete f.parent.children[f.name];
    f.parent.mtime = this.now();
  }

  rename(a: string, b: string, c: Cred): void {
    const src = this.find(this.resolve('/', a), false, c);
    if (!src.parent) throw new FsError('EINVAL', a);
    const absA = this.resolve('/', a);
    const absB = this.resolve('/', b);
    if (absB === absA) return;
    if (absB.startsWith(absA + '/')) throw new FsError('EINVAL', b);
    const dst = this.parentOf(absB, c);
    this.needWriteDir(src.parent, c, a);
    this.needWriteDir(dst.dir, c, b);
    this.checkSticky(src.parent, src.node, c, a);
    const old = dst.dir.children[dst.name];
    if (old) {
      if (old.kind === 'dir') {
        if (src.node.kind !== 'dir') throw new FsError('EISDIR', b);
        if (Object.keys(old.children).length) throw new FsError('ENOTEMPTY', b);
      } else if (src.node.kind === 'dir') {
        throw new FsError('ENOTDIR', b);
      }
      this.checkSticky(dst.dir, old, c, b);
    }
    delete src.parent.children[src.name];
    dst.dir.children[dst.name] = src.node;
    const t = this.now();
    src.parent.mtime = t;
    dst.dir.mtime = t;
  }

  symlink(target: string, p: string, c: Cred): void {
    if (this.lstatOrNull(this.resolve('/', p))) throw new FsError('EEXIST', p);
    const { dir, name } = this.parentOf(p, c);
    this.needWriteDir(dir, c, p);
    const t = this.now();
    dir.children[name] = { kind: 'link', mode: 0o777, uid: c.uid, gid: c.gid, mtime: t, target };
    dir.mtime = t;
  }

  readlink(p: string): string {
    const n = this.lstat(p);
    if (n.kind !== 'link') throw new FsError('EINVAL', p);
    return n.target;
  }

  chmod(p: string, mode: number, c: Cred): void {
    const n = this.stat(p, c);
    if (c.uid !== 0 && c.uid !== n.uid) throw new FsError('EACCES', p);
    n.mode = mode & 0o7777;
    n.mtime = this.now();
  }

  chown(p: string, uid: number, gid: number, c: Cred): void {
    const n = this.stat(p, c);
    if (c.uid !== 0) throw new FsError('EACCES', p);
    n.uid = uid;
    n.gid = gid;
    n.mtime = this.now();
  }

  *walk(p: string): Generator<[string, FsNode]> {
    const abs = this.resolve('/', p);
    const node = this.lstat(abs);
    yield [abs, node];
    if (node.kind === 'dir') {
      for (const name of Object.keys(node.children).sort(cmp)) {
        yield* this.walk(abs === '/' ? '/' + name : `${abs}/${name}`);
      }
    }
  }
}
