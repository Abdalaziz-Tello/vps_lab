import { describe, it, expect } from 'vitest';
import { lab, LAB_START } from '../helpers/lab';
import type { Machine } from '../../src/lab/core/machine';

const ROOT = { uid: 0, gid: 0, groups: [0] };
/** chmod is a Task 7 command; set modes directly. */
const chmod = (m: Machine, p: string, mode: number) => m.fs.chmod(p, mode, ROOT);

describe('ls', () => {
  it('-R lists nested directories', async () => {
    const { run } = await lab();
    await run('cd /tmp');
    await run('mkdir -p a/b');
    expect((await run('ls -R a')).out).toBe('a:\nb\n\na/b:\n');
  });

  it('-l on a file: mode, links, owner, size, date, name', async () => {
    const { run } = await lab();
    await run('cd /etc');
    const r = await run('ls -l hostname');
    expect(r.out.trimEnd()).toMatch(/^-rw-r--r-- 1 root root 4 \w{3} [ \d]\d \d\d:\d\d hostname$/);
    // given a path, ls prints the path as typed (real behaviour)
    expect((await run('ls -l /etc/hostname')).out).toMatch(/ \/etc\/hostname\n$/);
  });

  it('long format: recent date, old date, dirs 4096, total line, UTF-8 size', async () => {
    const { run, advance } = await lab();
    await run('cd /tmp');
    await run('mkdir d; echo héllo > f');
    const out = (await run('ls -l')).out;
    expect(out).toContain('total 8\n');
    expect(out).toMatch(/drwxr-xr-x 2 root root 4096 Nov 30 10:00 d\n/);
    expect(out).toMatch(/-rw-r--r-- 1 root root {4}7 Nov 30 10:00 f\n/);
    advance(200 * 24 * 3600 * 1000);
    expect((await run('ls -l f')).out).toMatch(/ Nov 30 {2}2026 f\n$/);
  });

  it('errors', async () => {
    const { run } = await lab({ user: 'deploy' });
    expect(await run('ls /nope')).toEqual({ out: "ls: cannot access '/nope': No such file or directory\n", exit: 2 });
    expect(await run('ls /root')).toEqual({ out: "ls: cannot open directory '/root': Permission denied\n", exit: 2 });
    expect((await run('ls -z')).out).toContain("ls: invalid option -- 'z'\nTry 'ls --help' for more information.\n");
  });

  it('hidden files, -a, -A, -F, -d, -t, -r, -h', async () => {
    const { run, advance, m } = await lab();
    await run('mkdir /tmp/t');
    await run('cd /tmp/t');
    await run('touch .h a; mkdir d; ln -s a l');
    chmod(m, '/tmp/t/a', 0o755);
    expect((await run('ls -1')).out).toBe('a\nd\nl\n');
    expect((await run('ls -a -1')).out).toBe('.\n..\n.h\na\nd\nl\n');
    expect((await run('ls -A -1')).out).toBe('.h\na\nd\nl\n');
    expect((await run('ls -1F')).out).toBe('a*\nd/\nl@\n');
    expect((await run('ls -d /tmp/t')).out).toBe('/tmp/t\n');
    expect((await run('ls -1r')).out).toBe('l\nd\na\n');
    advance(5000);
    await run('touch a');
    expect((await run('ls -1t')).out.split('\n')[0]).toBe('a');
    await run('head -c 2048 /dev/zero > big');
    expect((await run('ls -lh big')).out).toMatch(/ 2\.0K Nov 30 10:00 big/);
  });

  it('symlinks in long format', async () => {
    const { run } = await lab();
    expect((await run('ls -l /bin')).out).toMatch(/^lrwxrwxrwx 1 root root 7 .* \/bin -> usr\/bin\n$/);
  });

  it('colours: dirs blue bold, links cyan, exec green, archives red; none when piped; /tmp sticky', async () => {
    const { run, tty, m } = await lab();
    await run('mkdir /tmp/c; cd /tmp/c; mkdir d; ln -s d l; touch x.tgz e');
    chmod(m, '/tmp/c/e', 0o755);
    const start = tty.raw.length;
    await run('ls --color=auto');
    const raw = tty.raw.slice(start);
    expect(raw).toContain('\x1b[01;34md\x1b[0m');
    expect(raw).toContain('\x1b[01;36ml\x1b[0m');
    expect(raw).toContain('\x1b[01;32me\x1b[0m');
    expect(raw).toContain('\x1b[01;31mx.tgz\x1b[0m');
    const s2 = tty.raw.length;
    await run('ls --color=auto | cat');
    expect(tty.raw.slice(s2)).not.toContain('\x1b[01');
    const s3 = tty.raw.length;
    await run('ls --color=always | cat');
    expect(tty.raw.slice(s3)).toContain('\x1b[01;34md');
    const s4 = tty.raw.length;
    await run('ls --color=never');
    expect(tty.raw.slice(s4)).not.toContain('\x1b[01');
    const s5 = tty.raw.length;
    await run('ls -d --color=auto /tmp');
    expect(tty.raw.slice(s5)).toContain('\x1b[30;42m/tmp\x1b[0m');
  });

  it('the Ubuntu alias gives colour on the terminal', async () => {
    const { run, tty } = await lab();
    await run('mkdir /tmp/al');
    const s = tty.raw.length;
    await run('ls -d /tmp/al');
    expect(tty.raw.slice(s)).toContain('\x1b[');
  });

  it('columns on a terminal, one per line when piped', async () => {
    const { run, tty } = await lab();
    await run('mkdir /tmp/cols; cd /tmp/cols; touch aa bb cc dd ee');
    expect((await run('ls')).out).toBe('aa  bb  cc  dd  ee\n');
    tty.cols = 10;
    expect((await run('ls')).out).toBe('aa  cc  ee\nbb  dd\n');
    expect((await run('ls | cat')).out).toBe('aa\nbb\ncc\ndd\nee\n');
  });

  it('emits read events', async () => {
    const { run, m } = await lab();
    await run('ls /etc');
    expect(m.s.events.some((e) => e.t === 'read' && e.path === '/etc')).toBe(true);
  });
});

describe('mkdir / rmdir / touch', () => {
  it('mkdir messages use curly quotes', async () => {
    const { run } = await lab();
    await run('cd /tmp');
    await run('mkdir x');
    expect(await run('mkdir x')).toEqual({ out: 'mkdir: cannot create directory \u2018x\u2019: File exists\n', exit: 1 });
    expect(await run('mkdir -p x')).toEqual({ out: '', exit: 0 });
    await run('touch f');
    expect(await run('mkdir -p f')).toEqual({ out: 'mkdir: cannot create directory \u2018f\u2019: File exists\n', exit: 1 });
    expect(await run('mkdir -p f/g')).toEqual({ out: 'mkdir: cannot create directory \u2018f/g\u2019: Not a directory\n', exit: 1 });
    expect(await run('mkdir p/q')).toEqual({ out: 'mkdir: cannot create directory \u2018p/q\u2019: No such file or directory\n', exit: 1 });
    expect((await run('mkdir')).out).toBe("mkdir: missing operand\nTry 'mkdir --help' for more information.\n");
    expect((await run('mkdir -v new')).out).toBe('mkdir: created directory \u2018new\u2019\n');
    expect((await run('mkdir -pv u/v')).out).toBe('mkdir: created directory \u2018u\u2019\nmkdir: created directory \u2018u/v\u2019\n');
  });

  it('mkdir -m sets the leaf mode only', async () => {
    const { run, m } = await lab();
    await run('mkdir -p -m 700 /tmp/m/n');
    expect(m.fs.stat('/tmp/m').mode).toBe(0o755);
    expect(m.fs.stat('/tmp/m/n').mode).toBe(0o700);
  });

  it('rmdir', async () => {
    const { run } = await lab();
    await run('cd /tmp; mkdir -p d/e; touch f');
    expect((await run('rmdir d')).out).toBe("rmdir: failed to remove 'd': Directory not empty\n");
    expect((await run('rmdir f')).out).toBe("rmdir: failed to remove 'f': Not a directory\n");
    expect((await run('rmdir nope')).out).toBe("rmdir: failed to remove 'nope': No such file or directory\n");
    expect((await run('rmdir d/e')).exit).toBe(0);
    expect((await run('rmdir -p d')).exit).toBe(0);
  });

  it('touch creates, updates mtime, -c, errors', async () => {
    const { run, advance, m } = await lab();
    await run('cd /tmp; touch a');
    advance(60_000);
    await run('touch a');
    expect(m.fs.stat('/tmp/a').mtime).toBe(LAB_START + 60_000);
    await run('touch -c nothere');
    expect(m.fs.exists('/tmp/nothere')).toBe(false);
    expect((await run('touch /nope/x')).out).toBe("touch: cannot touch '/nope/x': No such file or directory\n");
  });
});

describe('rm', () => {
  it('rm -rf / failsafe', async () => {
    const { run, m } = await lab();
    expect(await run('rm -rf /')).toEqual({
      out: "rm: it is dangerous to operate recursively on '/'\nrm: use --no-preserve-root to override this failsafe\n", exit: 1,
    });
    expect(m.fs.exists('/etc/hostname')).toBe(true);
  });

  it('errors and flags', async () => {
    const { run, m } = await lab();
    await run('cd /tmp; mkdir d; touch d/a f');
    expect((await run('rm d')).out).toBe("rm: cannot remove 'd': Is a directory\n");
    expect((await run('rm nope')).out).toBe("rm: cannot remove 'nope': No such file or directory\n");
    expect(await run('rm -f nope')).toEqual({ out: '', exit: 0 });
    expect((await run('rm')).out).toBe("rm: missing operand\nTry 'rm --help' for more information.\n");
    expect((await run('rm -v f')).out).toBe("removed 'f'\n");
    expect((await run('rm -rv d')).out).toBe("removed 'd/a'\nremoved directory 'd'\n");
    expect(m.fs.exists('/tmp/d')).toBe(false);
    expect((await run('rm .')).out).toBe("rm: refusing to remove '.' or '..' directory: skipping '.'\n");
  });

  it('-i asks', async () => {
    const { run, m } = await lab();
    await run('cd /tmp; echo x > f; touch g');
    expect((await run('rm -i f', ['n'])).out).toBe("rm: remove regular file 'f'? n\n");
    expect(m.fs.exists('/tmp/f')).toBe(true);
    await run('rm -i f', ['y']);
    expect(m.fs.exists('/tmp/f')).toBe(false);
    expect((await run('rm -i g', ['y'])).out).toBe("rm: remove regular empty file 'g'? y\n");
  });

  it('permission denied (write-protected files prompt first, like GNU rm on a terminal)', async () => {
    const { run } = await lab({ user: 'deploy' });
    expect((await run('rm /etc/hostname', ['y'])).out).toBe("rm: remove write-protected regular file '/etc/hostname'? y\nrm: cannot remove '/etc/hostname': Permission denied\n");
    expect((await run('rm -f /etc/hostname')).out).toBe("rm: cannot remove '/etc/hostname': Permission denied\n");
    expect((await run('rm -rf /etc/ssh/sshd_config.d')).out).toContain('Permission denied');
  });
});

describe('cp / mv / ln', () => {
  it('cp -r omission and copying', async () => {
    const { run, m } = await lab();
    await run('cd /tmp; mkdir d; echo hi > d/f');
    chmod(m, '/tmp/d/f', 0o600);
    expect((await run('cp d e')).out).toBe("cp: -r not specified; omitting directory 'd'\n");
    expect((await run('cp -rv d e')).out).toBe("'d' -> 'e'\n'd/f' -> 'e/f'\n");
    expect(m.fs.readFile('/tmp/e/f', { uid: 0, gid: 0, groups: [0] })).toBe('hi\n');
    expect(m.fs.stat('/tmp/e/f').mode).toBe(0o600);
    expect((await run('cp nope x')).out).toBe("cp: cannot stat 'nope': No such file or directory\n");
    expect((await run('cp d/f d/f')).out).toBe("cp: 'd/f' and 'd/f' are the same file\n");
    expect((await run('cp d/f')).out).toBe("cp: missing destination file operand after \u2018d/f\u2019\nTry 'cp --help' for more information.\n");
    await run('mkdir into; cp d/f e/f into');
    expect(m.fs.exists('/tmp/into/f')).toBe(true);
    expect((await run('cp d/f nope/x')).out).toBe("cp: cannot create regular file 'nope/x': No such file or directory\n");
  });

  it('cp -a / -p preserve mode, mtime and symlinks', async () => {
    const { run, m, advance } = await lab();
    await run('cd /tmp; echo a > a; ln -s a l');
    chmod(m, '/tmp/a', 0o640);
    advance(10_000);
    await run('cp -p a b; cp -a l l2');
    expect(m.fs.stat('/tmp/b').mtime).toBe(LAB_START);
    expect(m.fs.stat('/tmp/b').mode).toBe(0o640);
    expect(m.fs.readlink('/tmp/l2')).toBe('a');
    await run('cp a c');
    expect(m.fs.stat('/tmp/c').mtime).toBe(LAB_START + 10_000);
  });

  it('mv', async () => {
    const { run, m } = await lab();
    await run('cd /tmp; echo a > a; mkdir d');
    expect((await run('mv -v a d')).out).toBe("renamed 'a' -> 'd/a'\n");
    expect(m.fs.exists('/tmp/d/a')).toBe(true);
    expect((await run('mv nope x')).out).toBe("mv: cannot stat 'nope': No such file or directory\n");
    await run('touch p q');
    expect((await run('mv -i p q', ['n'])).out).toBe("mv: overwrite 'q'? n\n");
    expect((await run('mv p q d x')).out).toBe("mv: target 'x' is not a directory\n");
    expect((await run('mv d d/z')).out).toBe("mv: cannot move 'd' to a subdirectory of itself, 'd/z'\n");
  });

  it('ln -s', async () => {
    const { run, m } = await lab();
    await run('cd /tmp; echo a > a');
    expect((await run('ln -s a l')).exit).toBe(0);
    expect(m.fs.readlink('/tmp/l')).toBe('a');
    expect((await run('ln -s a l')).out).toBe("ln: failed to create symbolic link 'l': File exists\n");
    expect((await run('ln -sfv b l')).out).toBe("'l' -> 'b'\n");
    expect((await run('ln a h')).out).toContain('[lab]');
  });
});

describe('info commands', () => {
  it('stat', async () => {
    const { run } = await lab();
    const out = (await run('stat /etc/hostname')).out;
    expect(out).toContain('  File: /etc/hostname\n');
    expect(out).toContain('Size: 4');
    expect(out).toContain('regular file');
    expect(out).toContain('Access: (0644/-rw-r--r--)  Uid: (    0/    root)   Gid: (    0/    root)');
    expect((await run('stat /nope')).out).toBe("stat: cannot statx '/nope': No such file or directory\n");
    expect((await run("stat -c '%a %U %n' /etc/hostname")).out).toBe('644 root /etc/hostname\n');
  });

  it('file', async () => {
    const { run, m } = await lab();
    m.s.packages.zip = '3.0-13ubuntu1';
    await run('cd /tmp; echo hello > t.txt; mkdir dd; : > e; tar -czf a.tgz dd; echo "#!/bin/bash" > s.sh; zip -q z.zip t.txt');
    chmod(m, '/tmp/s.sh', 0o755);
    const out = (await run('file t.txt dd e a.tgz s.sh z.zip /bin/ls nope /dev/null')).out;
    expect(out).toContain('t.txt:');
    expect(out).toMatch(/t\.txt: +ASCII text\n/);
    expect(out).toMatch(/dd: +directory\n/);
    expect(out).toMatch(/e: +empty\n/);
    expect(out).toMatch(/a\.tgz: +gzip compressed data/);
    expect(out).toMatch(/s\.sh: +Bourne-Again shell script, ASCII text executable\n/);
    expect(out).toMatch(/z\.zip: +Zip archive data/);
    expect(out).toMatch(/\/bin\/ls: +symbolic link|\/bin\/ls: +ELF|\/bin\/ls: +symbolic link to/);
    expect(out).toMatch(/nope: +cannot open `nope' \(No such file or directory\)\n/);
    expect(out).toMatch(/\/dev\/null: +character special/);
  });

  it('du and df', async () => {
    const { run } = await lab();
    await run('cd /tmp; mkdir d; echo hi > d/f');
    expect((await run('du -sh d')).out).toBe('8.0K\td\n');
    expect((await run('du d')).out).toBe('8\td\n');
    expect((await run('du -a d')).out).toBe('4\td/f\n8\td\n');
    expect((await run('du nope')).out).toBe("du: cannot access 'nope': No such file or directory\n");
    const df = (await run('df -h')).out;
    expect(df.split('\n')[0]).toMatch(/^Filesystem +Size +Used +Avail +Use% +Mounted on$/);
    expect(df).toMatch(/\/dev\/root +25G +\S+ +\S+ +\d+% \/\n/);
  });

  it('df used grows with state size', async () => {
    const { run } = await lab();
    const used = async () => /\/dev\/root +\d+ +(\d+)/.exec((await run('df')).out)![1];
    const before = Number(await used());
    await run('head -c 20000 /dev/zero > /tmp/big');
    expect(Number(await used())).toBeGreaterThan(before);
  });

  it('basename, dirname, realpath, readlink, which, whereis', async () => {
    const { run } = await lab();
    expect((await run('basename /a/b/c.txt .txt')).out).toBe('c\n');
    expect((await run('basename -a /x/y /z/w')).out).toBe('y\nw\n');
    expect((await run('dirname /a/b/c')).out).toBe('/a/b\n');
    expect((await run('dirname file')).out).toBe('.\n');
    await run('cd /tmp; ln -s /etc/hostname hn');
    expect((await run('realpath hn')).out).toBe('/etc/hostname\n');
    expect((await run('realpath /tmp/../etc/./hosts')).out).toBe('/etc/hosts\n');
    expect((await run('readlink hn')).out).toBe('/etc/hostname\n');
    expect((await run('readlink -f hn')).out).toBe('/etc/hostname\n');
    expect((await run('readlink /etc/hosts')).exit).toBe(1);
    expect((await run('which ls')).out).toBe('/usr/bin/ls\n');
    expect(await run('which nonexistent')).toEqual({ out: '', exit: 1 });
    expect((await run('whereis ls')).out).toContain('ls: /usr/bin/ls');
  });
});

describe('find / tree / xargs', () => {
  it('find -name', async () => {
    const { run } = await lab();
    expect((await run("find /etc/ssh -name '*.conf'")).out).toBe('/etc/ssh/sshd_config.d/60-cloudimg-settings.conf\n');
    expect((await run("find /etc/ssh -iname 'SSHD*' -type f")).out).toBe('/etc/ssh/sshd_config\n');
    expect((await run('find /etc/ssh -maxdepth 1')).out).toBe('/etc/ssh\n/etc/ssh/ssh_host_ecdsa_key\n/etc/ssh/ssh_host_ecdsa_key.pub\n/etc/ssh/ssh_host_ed25519_key\n/etc/ssh/ssh_host_ed25519_key.pub\n/etc/ssh/ssh_host_rsa_key\n/etc/ssh/ssh_host_rsa_key.pub\n/etc/ssh/sshd_config\n/etc/ssh/sshd_config.d\n');
    expect((await run('find /etc/ssh -type d')).out).toBe('/etc/ssh\n/etc/ssh/sshd_config.d\n');
  });

  it('find errors use curly quotes; exec; delete', async () => {
    const { run, m } = await lab();
    expect(await run('find /nope')).toEqual({ out: 'find: \u2018/nope\u2019: No such file or directory\n', exit: 1 });
    await run('cd /tmp; mkdir fd; touch fd/a.log fd/b.txt');
    expect((await run("find fd -name '*.log' -exec echo got {} \\;")).out).toBe('got fd/a.log\n');
    await run("find fd -name '*.log' -delete");
    expect(m.fs.exists('/tmp/fd/a.log')).toBe(false);
    expect((await run('find fd -mtime 3')).out).toContain('[lab]');
  });

  it('xargs', async () => {
    const { run } = await lab();
    await run('cd /tmp; mkdir xa; touch xa/1 xa/2');
    expect((await run('find xa -type f | xargs echo files:')).out).toBe('files: xa/1 xa/2\n');
    expect((await run('echo a b c | xargs -n 1 echo')).out).toBe('a\nb\nc\n');
    expect((await run("echo a b | xargs -I {} echo '<{}>'")).out).toBe('<a>\n<b>\n');
    expect((await run('echo hi | xargs')).out).toBe('hi\n');
  });

  it('find / is cancellable and capped', async () => {
    const { run } = await lab();
    const r = await run('find /', [], { ctrlCAfterYields: 3 });
    expect(r.exit).toBe(130);
  });

  it('tree is not preinstalled; works once installed', async () => {
    const { run, m } = await lab();
    expect((await run('tree')).out).toContain("Command 'tree' not found, but can be installed with:");
    m.s.packages.tree = '2.1.1-2ubuntu3';
    await run('cd /tmp; mkdir -p t/a/b t/c; touch t/a/f t/.h');
    expect((await run('tree t')).out).toBe('t\n├── a\n│   ├── b\n│   └── f\n└── c\n\n3 directories, 1 file\n');
    expect((await run('tree -a -L 1 t')).out).toBe('t\n├── .h\n├── a\n└── c\n\n2 directories, 1 file\n');
    expect((await run('tree -d t')).out).toBe('t\n├── a\n│   └── b\n└── c\n\n3 directories\n');
    expect((await run('tree nope')).out).toBe('nope [error opening dir]\n\n0 directories, 0 files\n');
  });
});
