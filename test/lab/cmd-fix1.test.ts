import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import type { Key } from '../../src/lab/types';
import type { Machine } from '../../src/lab/core/machine';

const key = (k: string, ctrl = false): Key => ({ key: k, ctrl, alt: false, shift: false });
const ROOT = { uid: 0, gid: 0, groups: [0] };
const put = (m: Machine, p: string, d: string) => m.fs.writeFile(p, d, ROOT);

describe('fix round 1', () => {
  it('1. df layout and df <path>', async () => {
    const { run } = await lab();
    const out = (await run('df -h')).out.split('\n');
    expect(out[0]).toBe('Filesystem      Size  Used Avail Use% Mounted on');
    expect(out[2]).toMatch(/^\/dev\/root {8}25G +\d(\.\d)?[GM] +\d+G +\d+% \/$/);
    const one = (await run('df -h /etc/hostname')).out.split('\n');
    expect(one[0]).toBe('Filesystem      Size  Used Avail Use% Mounted on');
    expect(one[1]).toMatch(/^\/dev\/root .* \/$/);
    expect(one).toHaveLength(3);
    expect((await run('df /boot')).out).toMatch(/ \/boot\n$/);
    expect(await run('df /nope')).toEqual({ out: 'df: /nope: No such file or directory\n', exit: 1 });
  });

  it('2. repeated -e in grep and sed; sed -ni and -i with -e', async () => {
    const { run, m } = await lab();
    put(m, '/tmp/g', 'a\nb\nc\n');
    expect((await run('grep -e a -e c /tmp/g')).out).toBe('a\nc\n');
    expect((await run('grep -ie A -e C /tmp/g')).out).toBe('a\nc\n');
    expect((await run("sed -e s/a/1/ -e s/c/3/ /tmp/g")).out).toBe('1\nb\n3\n');
    expect((await run("sed -n -e 1p -e 3p /tmp/g")).out).toBe('a\nc\n');
    await run("sed -ni 2p /tmp/g");
    expect(m.fs.readFile('/tmp/g', ROOT)).toBe('b\n');
    put(m, '/tmp/h', 'x y\n');
    await run("sed -i -e s/x/1/ -e s/y/2/ /tmp/h");
    expect(m.fs.readFile('/tmp/h', ROOT)).toBe('1 2\n');
  });

  it('3. tail -f on a missing file does not hang', async () => {
    const { run } = await lab();
    expect(await run('tail -f /var/log/nginx/error.log')).toEqual({
      out: "tail: cannot open '/var/log/nginx/error.log' for reading: No such file or directory\ntail: no files remaining\n", exit: 1,
    });
  });

  it('4. more prints into the scrollback; less uses the alternate screen', async () => {
    const { run, m, tty } = await lab();
    put(m, '/tmp/s', 'short\n');
    expect((await run('more /tmp/s')).out).toBe('short\n');
    expect(tty.screen).toBeNull();
    put(m, '/tmp/l', Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n') + '\n');
    tty.keys = [key(' '), key('q')];
    const r = await run('more /tmp/l');
    expect(r.out).toContain('line 1\n');
    expect(r.out).toContain('line 23\n');
    expect(r.out).toContain('--More--(');
    expect(r.out).toContain('line 46\n');
    expect(r.out).not.toContain('line 47\n');
    expect(tty.screen).toBeNull();
  });

  it('5. cat and filters read a terminal stdin until Ctrl+D', async () => {
    const { run, m } = await lab();
    expect((await run('cat > /tmp/notes.txt', ['one', 'two'])).exit).toBe(0);
    expect(m.fs.readFile('/tmp/notes.txt', ROOT)).toBe('one\ntwo\n');
    expect((await run('sort', ['b', 'a'])).out).toBe('b\na\n\na\nb\n') // ScriptedTty echoes a newline for Ctrl+D;
    expect((await run('wc -l', ['x', 'y', 'z'])).out).toContain('3\n');
    expect((await run('tee /tmp/t2', ['hey'])).out).toBe('hey\n\nhey\n');
    expect(m.fs.readFile('/tmp/t2', ROOT)).toBe('hey\n');
    expect((await run('grep o', ['foo', 'bar'])).out).toBe('foo\nbar\n\nfoo\n');
  });

  it('5b. Ctrl+C in cat keeps what was written and exits 130', async () => {
    const { run, m, tty } = await lab();
    const orig = tty.readLine.bind(tty);
    let n = 0;
    tty.readLine = async (p, o) => { if (++n === 2) { tty.interrupt(); return null; } return orig(p, o); };
    const r = await run('cat > /tmp/kept', ['first']);
    expect(r.exit).toBe(130);
    expect(m.fs.readFile('/tmp/kept', ROOT)).toBe('first\n');
  });

  it('6. mkdir -p names the failing prefix', async () => {
    const { run } = await lab({ user: 'deploy' });
    expect((await run('mkdir -p /var/www/site')).out).toBe('mkdir: cannot create directory ‘/var/www’: Permission denied\n');
    await run('cd; touch file');
    expect((await run('mkdir -p file/y/z')).out).toBe('mkdir: cannot create directory ‘file/y’: Not a directory\n');
  });

  it('7. curly quotes from quote()', async () => {
    const { run, m } = await lab();
    put(m, '/tmp/n', 'a\n');
    expect((await run('head -n x /tmp/n')).out).toBe('head: invalid number of lines: ‘x’\n');
    expect((await run('tail -n x /tmp/n')).out).toBe('tail: invalid number of lines: ‘x’\n');
    expect((await run('tr a')).out).toBe("tr: missing operand after ‘a’\nTwo strings must be given when translating.\nTry 'tr --help' for more information.\n");
    expect((await run('ls --color=x')).out).toBe(
      "ls: invalid argument ‘x’ for ‘--color’\nValid arguments are:\n  - ‘always’, ‘yes’, ‘force’\n  - ‘never’, ‘no’, ‘none’\n  - ‘auto’, ‘tty’, ‘if-tty’\nTry 'ls --help' for more information.\n");
    expect((await run('cp /tmp/n')).out).toBe("cp: missing destination file operand after ‘/tmp/n’\nTry 'cp --help' for more information.\n");
  });

  it('8. tar -C missing directory', async () => {
    const { run } = await lab();
    await run('cd /tmp; echo x > f; tar -cf a.tar f');
    const msg = 'tar: /nope: Cannot chdir: No such file or directory\ntar: Error is not recoverable: exiting now\n';
    expect(await run('tar -C /nope -cf b.tar f')).toEqual({ out: msg, exit: 2 });
    expect(await run('tar -xf a.tar -C /nope')).toEqual({ out: msg, exit: 2 });
  });

  it('9. find evaluates each file once', async () => {
    const { run, m } = await lab();
    await run('cd /tmp; mkdir fz; touch fz/a fz/b');
    expect((await run('find fz -type f -print -delete')).out).toBe('fz/a\nfz/b\n');
    expect(m.fs.exists('/tmp/fz/a')).toBe(false);
    await run('touch fz/c fz/d');
    expect((await run("find fz -type f -exec echo X {} \\; -delete")).out).toBe('X fz/c\nX fz/d\n');
    expect((await run("find /etc -name '[z-a]'")).exit).not.toBe(0);
    expect((await run('find /etc/ssh -user root -maxdepth 1 -type f')).out).toBe('/etc/ssh/ssh_host_ecdsa_key\n/etc/ssh/ssh_host_ecdsa_key.pub\n/etc/ssh/ssh_host_ed25519_key\n/etc/ssh/ssh_host_ed25519_key.pub\n/etc/ssh/ssh_host_rsa_key\n/etc/ssh/ssh_host_rsa_key.pub\n/etc/ssh/sshd_config\n');
    expect(await run("find /etc -user 'a(b'")).toEqual({ out: 'find: \u2018a(b\u2019 is not the name of a known user\n', exit: 1 });
  });

  it('10. umask', async () => {
    const d = await lab({ user: 'deploy' });
    expect((await d.run('umask')).out).toBe('0002\n');
    await d.run('touch f; mkdir dd; echo x > r; echo y | tee t > /dev/null; cp f c');
    const l = (await d.run('ls -ld f dd r t c')).out;
    expect(l).toMatch(/-rw-rw-r-- 1 deploy deploy.* f\n/);
    expect(l).toMatch(/drwxrwxr-x 2 deploy deploy.* dd\n/);
    expect(l).toMatch(/-rw-rw-r-- 1 deploy deploy.* r\n/);
    expect(l).toMatch(/-rw-rw-r-- 1 deploy deploy.* t\n/);
    expect(l).toMatch(/-rw-rw-r-- 1 deploy deploy.* c\n/);
    const r = await lab();
    expect((await r.run('umask')).out).toBe('0022\n');
    await r.run('cd /tmp; touch f; mkdir dd; echo x > r');
    const rl = (await r.run('ls -ld f dd r')).out;
    expect(rl).toMatch(/-rw-r--r-- 1 root root.* f\n/);
    expect(rl).toMatch(/drwxr-xr-x 2 root root.* dd\n/);
    expect(rl).toMatch(/-rw-r--r-- 1 root root.* r\n/);
    expect((await r.run('umask 077; umask')).out).toBe('0077\n');
    expect((await r.run('umask -S')).out).toBe('u=rwx,g=,o=\n');
    await r.run('touch p; mkdir pd');
    expect((await r.run('ls -ld p pd')).out).toMatch(/-rw------- .* p\ndrwx------ .* pd\n/);
    expect((await r.run('umask 999')).out).toBe('-bash: umask: 999: octal number out of range\n');
  });

  it('10b. tar -x as a regular user applies umask', async () => {
    const { run, m } = await lab({ user: 'deploy' });
    await run('mkdir t; cd t; echo x > f; tar -cf ../a.tar f; rm f; tar -xf ../a.tar');
    expect(m.fs.stat('/home/deploy/t/f').mode).toBe(0o664);
  });

  it('11. real-but-unsimulated flags give a note; sort -o and -c', async () => {
    const { run, m } = await lab();
    put(m, '/tmp/a', 'x\n');
    expect((await run('touch -d yesterday /tmp/n1')).out).toContain('[lab] option -d is not simulated in this lab');
    expect((await run('touch -r /tmp/a /tmp/n2')).out).toContain('[lab] option -r is not simulated');
    expect((await run('mkdir /tmp/dd; cp -t /tmp/dd /tmp/a')).out).toContain('[lab] option -t is not simulated');
    expect((await run('mv -t /tmp/dd /tmp/a')).out).toContain('[lab] option -t is not simulated');
    expect((await run('echo a | xargs -P 2 echo')).out).toContain('[lab] option -P is not simulated');
    expect((await run('echo a | xargs -L 1 echo')).out).toContain('[lab] option -L is not simulated');
    put(m, '/tmp/b', 'q\n');
    expect((await run('grep -L zzz /tmp/a /tmp/b')).out).toBe('/tmp/a\n/tmp/b\n');
    put(m, '/tmp/u', 'b\na\n');
    await run('sort -o /tmp/u /tmp/u');
    expect(m.fs.readFile('/tmp/u', ROOT)).toBe('a\nb\n');
    expect((await run('sort -c /tmp/u')).exit).toBe(0);
    put(m, '/tmp/v', 'b\na\n');
    expect(await run('sort -c /tmp/v')).toEqual({ out: 'sort: /tmp/v:2: disorder: a\n', exit: 1 });
  });

  it('12. gzip refuses to write to a terminal', async () => {
    const { run } = await lab();
    expect((await run('echo hi | gzip | wc -c')).exit).toBe(0); // piped stdout is fine
    expect(await run('echo hi | gzip')).toEqual({ out: 'gzip: compressed data not written to a terminal. Use -f to force compression.\nFor help, type: gzip -h\n', exit: 1 });
    expect(await run('gzip', ['x'])).toEqual({ out: 'gzip: compressed data not written to a terminal. Use -f to force compression.\nFor help, type: gzip -h\n', exit: 1 });
    await run('echo hi > /tmp/f');
    expect((await run('gzip -c /tmp/f')).out).toContain('gzip: compressed data not written to a terminal.');
  });
});
