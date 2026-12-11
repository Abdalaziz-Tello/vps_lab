import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import type { Machine } from '../../src/lab/core/machine';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const withPkgs = (m: Machine) => { m.s.packages.zip = '3.0-13ubuntu1'; m.s.packages.unzip = '6.0-28ubuntu4'; };

describe('tar', () => {
  it('tar -czf, rm -r, tar -xzf restores files', async () => {
    const { run, m } = await lab();
    await run('cd /tmp; mkdir -p dir/sub; echo one > dir/a; echo two > dir/sub/b');
    expect((await run('tar -czf a.tgz dir')).out).toBe('');
    await run('rm -r dir');
    expect((await run('ls dir')).out).toContain('No such file or directory');
    expect((await run('tar -xzf a.tgz && ls dir')).out).toBe('a  sub\n');
    expect(m.fs.readFile('/tmp/dir/sub/b', ROOT)).toBe('two\n');
  });

  it('-v lists members; -t lists; -C extracts elsewhere; old-style flags', async () => {
    const { run, m } = await lab();
    await run('cd /tmp; mkdir -p d/s; echo x > d/f');
    expect((await run('tar -cvf a.tar d')).out).toBe('d/\nd/f\nd/s/\n');
    expect((await run('tar -tf a.tar')).out).toBe('d/\nd/f\nd/s/\n');
    expect((await run('tar -tvf a.tar')).out).toMatch(/^drwxr-xr-x root\/root +0 2026-11-30 10:00 d\/\n-rw-r--r-- root\/root +2 2026-11-30 10:00 d\/f\n/);
    await run('mkdir out');
    expect((await run('tar -xvf a.tar -C out')).out).toBe('d/\nd/f\nd/s/\n');
    expect(m.fs.exists('/tmp/out/d/f')).toBe(true);
    await run('tar czf b.tgz d');
    expect((await run('tar tzf b.tgz')).out).toBe('d/\nd/f\nd/s/\n');
    expect((await run('tar -xzf b.tgz -C out --strip-components=1 d/f')).exit).toBe(0);
    expect(m.fs.exists('/tmp/out/f')).toBe(true);
  });

  it('modes and ownership survive extraction by root', async () => {
    const { run, m } = await lab();
    await run('cd /tmp; mkdir d; echo x > d/s');
    m.fs.chmod('/tmp/d/s', 0o4750, ROOT);
    m.fs.chown('/tmp/d/s', 33, 33, ROOT);
    await run('tar -cf a.tar d; rm -r d; tar -xf a.tar');
    const n = m.fs.stat('/tmp/d/s');
    expect(n.mode).toBe(0o4750);
    expect([n.uid, n.gid]).toEqual([33, 33]);
  });

  it('errors', async () => {
    const { run } = await lab();
    expect(await run('tar -xf nope.tar')).toEqual({ out: 'tar: nope.tar: Cannot open: No such file or directory\ntar: Error is not recoverable: exiting now\n', exit: 2 });
    expect((await run('tar -czf x.tgz nothere')).out).toBe('tar: nothere: Cannot stat: No such file or directory\ntar: Exiting with failure status due to previous errors\n');
    await run('echo junk > /tmp/j');
    expect((await run('tar -xf /tmp/j')).out).toContain('tar: This does not look like a tar archive');
    expect((await run('tar -cz x')).out).toContain('Refusing to write archive');
    expect((await run('tar -cf /tmp/x.tar /etc/hostname')).out).toBe("tar: Removing leading `/' from member names\n");
    expect((await run('tar')).out).toContain("You must specify one of the '-Acdtrux'");
  });

  it('file says gzip for .tgz', async () => {
    const { run } = await lab();
    await run('cd /tmp; mkdir d; tar -czf a.tgz d');
    expect((await run('file a.tgz')).out).toMatch(/^a\.tgz: +gzip compressed data/);
    expect((await run('ls -l a.tgz')).out).toMatch(/^-rw-r--r-- 1 root root +\d+ /);
  });
});

describe('gzip / gunzip', () => {
  it('compress and decompress', async () => {
    const { run, m } = await lab();
    await run('cd /tmp; echo hello > f');
    expect((await run('gzip f')).out).toBe('');
    expect(m.fs.exists('/tmp/f')).toBe(false);
    expect(m.fs.exists('/tmp/f.gz')).toBe(true);
    expect((await run('file f.gz')).out).toMatch(/gzip compressed data/);
    expect((await run('gunzip f.gz && cat f')).out).toBe('hello\n');
    await run('gzip -k f');
    expect(m.fs.exists('/tmp/f')).toBe(true);
    expect((await run('gzip -dc f.gz')).out).toBe('hello\n');
    expect((await run('zcat f.gz')).out).toBe('hello\n');
    expect((await run('gzip f.gz')).out).toBe('gzip: f.gz already has .gz suffix -- unchanged\n');
    expect((await run('gzip nope')).out).toBe('gzip: nope: No such file or directory\n');
    expect((await run('gunzip f')).out).toBe('gzip: f: unknown suffix -- ignored\n');
    await run('echo x > bad.gz');
    expect((await run('gunzip bad.gz')).out).toBe('gzip: bad.gz: not in gzip format\n');
    expect((await run('echo hi | gzip | gunzip')).out).toBe('hi\n');
    await run('mkdir dd');
    expect((await run('gzip dd')).out).toBe('gzip: dd is a directory -- ignored\n');
  });
});

describe('zip / unzip (packages not preinstalled)', () => {
  it('not installed hints', async () => {
    const { run } = await lab();
    expect((await run('zip a.zip x')).out).toContain("Command 'zip' not found, but can be installed with:");
    expect((await run('unzip a.zip')).out).toContain("Command 'unzip' not found, but can be installed with:");
  });

  it('zip -r then unzip', async () => {
    const { run, m } = await lab();
    withPkgs(m);
    await run('cd /tmp; mkdir -p p/q; echo hello > p/a.txt; : > p/q/e');
    const z = await run('zip -r z.zip p');
    expect(z.out).toMatch(/^ {2}adding: p\/ \(stored 0%\)\n {2}adding: p\/a\.txt \(deflated \d+%\)\n {2}adding: p\/q\/ \(stored 0%\)\n {2}adding: p\/q\/e \(stored 0%\)\n$/);
    expect((await run('unzip -l z.zip')).out).toContain('p/a.txt');
    await run('rm -r p');
    const u = await run('unzip z.zip');
    expect(u.out).toBe('Archive:  z.zip\n   creating: p/\n  inflating: p/a.txt  \n   creating: p/q/\n  inflating: p/q/e  \n');
    expect(m.fs.readFile('/tmp/p/a.txt', ROOT)).toBe('hello\n');
    expect((await run('unzip -d out z.zip')).out).toContain('creating: out/');
    expect(m.fs.exists('/tmp/out/p/a.txt')).toBe(true);
    expect((await run('unzip nope.zip')).out).toBe('unzip:  cannot find or open nope.zip, nope.zip.zip or nope.zip.ZIP.\n');
    expect((await run('zip q.zip nothere')).out).toContain('zip warning: name not matched: nothere');
  });

  it('unzip asks before overwriting', async () => {
    const { run, m } = await lab();
    withPkgs(m);
    await run('cd /tmp; echo one > f; zip -q z.zip f; echo two > f');
    const r = await run('unzip -q z.zip', ['n']);
    expect(r.out).toContain('replace f? [y]es, [n]o, [A]ll, [N]one, [r]ename: n');
    expect(m.fs.readFile('/tmp/f', ROOT)).toBe('two\n');
    await run('unzip -qo z.zip');
    expect(m.fs.readFile('/tmp/f', ROOT)).toBe('one\n');
  });
});
