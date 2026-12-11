import { describe, it, expect } from 'vitest';
import { Vfs } from '../../src/lab/core/vfs';
import { FsError } from '../../src/lab/types';
import type { FsNode, Cred } from '../../src/lab/types';

const root: Cred = { uid: 0, gid: 0, groups: [0] };
const alice: Cred = { uid: 1000, gid: 1000, groups: [1000] };
const bob: Cred = { uid: 1001, gid: 1001, groups: [1001] };

const dir = (mode: number, children: Record<string, FsNode> = {}, uid = 0): FsNode => ({
  kind: 'dir', mode, uid, gid: uid, mtime: 0, children,
});
const file = (mode: number, data = '', uid = 0): FsNode => ({
  kind: 'file', mode, uid, gid: uid, mtime: 0, data,
});
const link = (target: string): FsNode => ({ kind: 'link', mode: 0o777, uid: 0, gid: 0, mtime: 0, target });

function make(): Vfs {
  const tree = dir(0o755, {
    etc: dir(0o755, {
      hosts: file(0o644, '127.0.0.1 localhost\n'),
      nginx: dir(0o755, {
        'sites-available': dir(0o755, { app: file(0o644, 'server {}') }),
        'sites-enabled': dir(0o755, {
          app: link('/etc/nginx/sites-available/app'),
          dangling: link('/nope'),
        }),
      }),
    }),
    tmp: dir(0o1777),
    root: dir(0o700, { f: file(0o644, 'secret') }),
    home: dir(0o755, { alice: dir(0o755, {}, 1000) }),
    loop1: link('/loop2'),
    loop2: link('/loop1'),
  });
  return new Vfs(tree, () => 123);
}

function code(fn: () => unknown): string | undefined {
  try { fn(); } catch (e) {
    expect(e).toBeInstanceOf(FsError);
    return (e as FsError).code;
  }
  return undefined;
}

describe('Vfs', () => {
  it('resolves paths', () => {
    const v = make();
    expect(v.resolve('/home/u', '../x/./y')).toBe('/home/x/y');
    expect(v.resolve('/', '..')).toBe('/');
    expect(v.resolve('/a', '/b//c/')).toBe('/b/c');
  });

  it('enforces write permission', () => {
    const v = make();
    expect(code(() => v.writeFile('/etc/hosts', 'x', alice))).toBe('EACCES');
    v.writeFile('/etc/hosts', 'x', root);
    expect(v.readFile('/etc/hosts', alice)).toBe('x');
    v.writeFile('/etc/hosts', 'y', root, { append: true });
    expect(v.readFile('/etc/hosts', root)).toBe('xy');
  });

  it('creates files with mode and mtime', () => {
    const v = make();
    v.writeFile('/home/alice/f', 'hi', alice, { mode: 0o600 });
    const n = v.stat('/home/alice/f');
    expect(n.mode).toBe(0o600);
    expect(n.uid).toBe(1000);
    expect(n.mtime).toBe(123);
  });

  it('mkdir with and without parents', () => {
    const v = make();
    v.mkdir('/a/b/c', root, { parents: true });
    expect(v.exists('/a/b/c')).toBe(true);
    expect(code(() => v.mkdir('/x/y', root))).toBe('ENOENT');
    expect(code(() => v.mkdir('/a', root))).toBe('EEXIST');
  });

  it('mkdir -p: existing non-directory is EEXIST (leaf) / ENOTDIR (middle); mode only on the leaf', () => {
    const v = make();
    v.writeFile('/f', 'x', root);
    expect(code(() => v.mkdir('/f', root, { parents: true }))).toBe('EEXIST');
    expect(code(() => v.mkdir('/f/g', root, { parents: true }))).toBe('ENOTDIR');
    v.mkdir('/p/q/r', root, { parents: true, mode: 0o700 });
    expect(v.stat('/p').mode).toBe(0o755);
    expect(v.stat('/p/q').mode).toBe(0o755);
    expect(v.stat('/p/q/r').mode).toBe(0o700);
  });

  it('error codes for dirs and files', () => {
    const v = make();
    v.mkdir('/d/e', root, { parents: true });
    expect(code(() => v.rmdir('/d', root))).toBe('ENOTEMPTY');
    expect(code(() => v.readFile('/d', root))).toBe('EISDIR');
    expect(code(() => v.readFile('/etc/hosts/x', root))).toBe('ENOTDIR');
    expect(code(() => v.readFile('/etc/missing', root))).toBe('ENOENT');
  });

  it('symlinks', () => {
    const v = make();
    expect(v.stat('/etc/nginx/sites-enabled/app').kind).toBe('file');
    expect(v.lstat('/etc/nginx/sites-enabled/app').kind).toBe('link');
    expect(v.readFile('/etc/nginx/sites-enabled/app', alice)).toBe('server {}');
    expect(code(() => v.stat('/etc/nginx/sites-enabled/dangling'))).toBe('ENOENT');
    expect(v.lstat('/etc/nginx/sites-enabled/dangling').kind).toBe('link');
    expect(code(() => v.stat('/loop1'))).toBe('ELOOP');
    expect(v.readlink('/loop1')).toBe('/loop2');
    v.symlink('/etc/hosts', '/tmp/h', alice);
    expect(v.readFile('/tmp/h', alice)).toContain('localhost');
  });

  it('sticky /tmp restricts unlink to owner', () => {
    const v = make();
    v.writeFile('/tmp/a', 'a', alice);
    expect(code(() => v.unlink('/tmp/a', bob))).toBe('EACCES');
    v.unlink('/tmp/a', alice);
    expect(v.exists('/tmp/a')).toBe(false);
    v.writeFile('/tmp/b', 'b', bob);
    v.unlink('/tmp/b', root);
    expect(v.exists('/tmp/b')).toBe(false);
  });

  it('readdir is sorted in byte order', () => {
    const v = make();
    for (const n of ['a', 'B', 'c', '_x', 'A']) v.writeFile('/tmp/' + n, '', root);
    expect(v.readdir('/tmp', root)).toEqual(['A', 'B', '_x', 'a', 'c']);
  });

  it('rename, chmod, chown', () => {
    const v = make();
    v.writeFile('/home/alice/f', 'x', alice);
    v.rename('/home/alice/f', '/home/alice/g', alice);
    expect(v.exists('/home/alice/f')).toBe(false);
    expect(v.exists('/home/alice/g')).toBe(true);
    v.chmod('/home/alice/g', 0o600, alice);
    expect(v.stat('/home/alice/g').mode).toBe(0o600);
    expect(code(() => v.chmod('/home/alice/g', 0o777, bob))).toBe('EACCES');
    expect(code(() => v.chown('/home/alice/g', 0, 0, alice))).toBe('EACCES');
    v.chown('/home/alice/g', 1001, 1001, root);
    expect(v.stat('/home/alice/g').uid).toBe(1001);
  });

  it('walk yields nodes depth-first', () => {
    const v = make();
    const paths = [...v.walk('/etc/nginx')].map(([p]) => p);
    expect(paths[0]).toBe('/etc/nginx');
    expect(paths).toContain('/etc/nginx/sites-available/app');
  });

  it('can() checks permission bits', () => {
    const v = make();
    const n = v.stat('/etc/hosts');
    expect(v.can(n, alice, 'r')).toBe(true);
    expect(v.can(n, alice, 'w')).toBe(false);
    expect(v.can(n, root, 'w')).toBe(true);
    expect(v.can(n, root, 'x')).toBe(false);
  });

  it('requires x on every ancestor directory', () => {
    const v = make();
    expect(code(() => v.readFile('/root/f', alice))).toBe('EACCES');
    expect(code(() => v.writeFile('/root/g', 'x', alice))).toBe('EACCES');
    expect(code(() => v.mkdir('/root/d', alice))).toBe('EACCES');
    expect(code(() => v.readdir('/root', alice))).toBe('EACCES');
    expect(code(() => v.unlink('/root/f', alice))).toBe('EACCES');
    expect(code(() => v.stat('/root/f', alice))).toBe('EACCES');
    expect(code(() => v.lstat('/root/f', alice))).toBe('EACCES');
    expect(code(() => v.chmod('/root/f', 0o600, alice))).toBe('EACCES');
    expect(code(() => v.symlink('/x', '/root/l', alice))).toBe('EACCES');
    expect(code(() => v.rename('/root/f', '/tmp/f', alice))).toBe('EACCES');
    expect(v.readFile('/root/f', root)).toBe('secret');
    expect(v.stat('/root/f').kind).toBe('file');
  });

  it('writeFile through a dangling symlink creates the target', () => {
    const v = make();
    v.symlink('/tmp/target', '/tmp/ln', alice);
    v.writeFile('/tmp/ln', 'hi', alice);
    expect(v.readFile('/tmp/target', alice)).toBe('hi');
    expect(v.lstat('/tmp/ln').kind).toBe('link');
    v.symlink('/nodir/x', '/tmp/bad', alice);
    expect(code(() => v.writeFile('/tmp/bad', 'x', alice))).toBe('ENOENT');
    v.symlink('/etc/newfile', '/tmp/ro', alice);
    expect(code(() => v.writeFile('/tmp/ro', 'x', alice))).toBe('EACCES');
  });
});
