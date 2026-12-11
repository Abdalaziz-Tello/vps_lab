import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { OUTPUT_CAP } from '../../src/lab/core/devices';
import { stripAnsi } from '../../src/lab/tty/scripted-tty';
import type { Key } from '../../src/lab/types';
import type { Machine } from '../../src/lab/core/machine';

const key = (k: string, ctrl = false): Key => ({ key: k, ctrl, alt: false, shift: false });
const ROOT = { uid: 0, gid: 0, groups: [0] };
const put = (m: Machine, p: string, data: string) => m.fs.writeFile(p, data, ROOT);

describe('cat / head / tail / wc', () => {
  it('cat basics, errors, -n', async () => {
    const { run } = await lab();
    await run('cd /tmp; printf "a\\nb\\n" > f');
    expect((await run('cat f')).out).toBe('a\nb\n');
    expect((await run('cat -n f')).out).toBe('     1\ta\n     2\tb\n');
    expect(await run('cat nope')).toEqual({ out: 'cat: nope: No such file or directory\n', exit: 1 });
    expect((await run('cat /tmp')).out).toBe('cat: /tmp: Is a directory\n');
    expect((await run('cat f nope f')).out).toBe('a\nb\ncat: nope: No such file or directory\na\nb\n');
    expect((await run('echo hi | cat')).out).toBe('hi\n');
    expect((await run('echo hi | cat - f')).out).toBe('hi\na\nb\n');
  });

  it('cat /dev/urandom is capped; head -c 10 /dev/urandom gives 10 chars', async () => {
    const { run } = await lab();
    const r = await run('cat /dev/urandom');
    expect(r.out.length).toBeLessThanOrEqual(OUTPUT_CAP + 200);
    expect(r.out).toContain('[lab] output truncated');
    const h = await run('head -c 10 /dev/urandom');
    expect(h.out).toHaveLength(10);
    expect(h.exit).toBe(0);
  });

  it('cat emits read events', async () => {
    const { run, m } = await lab();
    await run('cat /etc/hostname');
    expect(m.s.events.some((e) => e.t === 'read' && e.path === '/etc/hostname')).toBe(true);
  });

  it('head and tail', async () => {
    const { run, m } = await lab();
    put(m, '/tmp/n', Array.from({ length: 20 }, (_, i) => String(i + 1)).join('\n') + '\n');
    expect((await run('head -n 3 /tmp/n')).out).toBe('1\n2\n3\n');
    expect((await run('head -2 /tmp/n')).out).toBe('1\n2\n');
    expect((await run('head -n -18 /tmp/n')).out).toBe('1\n2\n');
    expect((await run('tail -n 2 /tmp/n')).out).toBe('19\n20\n');
    expect((await run('tail -n +19 /tmp/n')).out).toBe('19\n20\n');
    expect((await run('tail /tmp/n')).out.split('\n')).toHaveLength(11);
    expect((await run('head -c 5 /tmp/n')).out).toBe('1\n2\n3');
    expect((await run('tail -c 3 /tmp/n')).out).toBe('20\n');
    expect((await run('head -n 1 /tmp/n /etc/hostname')).out).toBe('==> /tmp/n <==\n1\n\n==> /etc/hostname <==\nvps\n');
    expect(await run('head nope')).toEqual({ out: "head: cannot open 'nope' for reading: No such file or directory\n", exit: 1 });
    expect((await run('tail nope')).out).toBe("tail: cannot open 'nope' for reading: No such file or directory\n");
    expect((await run('head -n x /tmp/n')).out).toBe('head: invalid number of lines: \u2018x\u2019\n');
  });

  it('tail -f streams appended content until Ctrl+C', async () => {
    const { run, m, tty } = await lab();
    put(m, '/var/log/app.log', 'one\ntwo\n');
    let polls = 0;
    const orig = tty.yield.bind(tty);
    tty.yield = async () => {
      polls++;
      if (polls === 2) m.fs.writeFile('/var/log/app.log', 'three\n', ROOT, { append: true });
      if (polls === 4) m.fs.writeFile('/var/log/app.log', 'four\n', ROOT, { append: true });
      await orig();
    };
    const r = await run('tail -f /var/log/app.log', [], { ctrlCAfterYields: 6 });
    expect(r.out).toBe('one\ntwo\nthree\nfour\n');
    expect(r.exit).toBe(130);
  });

  it('tail -F waits for a missing file', async () => {
    const { run, m, tty } = await lab();
    let polls = 0;
    const orig = tty.yield.bind(tty);
    tty.yield = async () => { if (++polls === 2) put(m, '/tmp/late.log', 'hello\n'); await orig(); };
    const r = await run('tail -F /tmp/late.log', [], { ctrlCAfterYields: 4 });
    expect(r.out).toContain("tail: cannot open '/tmp/late.log' for reading: No such file or directory\n");
    expect(r.out).toContain("tail: '/tmp/late.log' has appeared;  following new file\nhello\n");
  });

  it('wc', async () => {
    const { run, m } = await lab();
    put(m, '/tmp/w', 'one two\nthree\n');
    expect((await run('wc -l /tmp/w')).out).toBe('2 /tmp/w\n');
    expect((await run('wc -w /tmp/w')).out).toBe('3 /tmp/w\n');
    expect((await run('wc -c /tmp/w')).out).toBe('14 /tmp/w\n');
    expect((await run('wc /tmp/w')).out).toBe(' 2  3 14 /tmp/w\n');
    expect((await run('cat /tmp/w | wc -l')).out).toBe('2\n');
    expect((await run('echo hi | wc')).out).toBe('      1       1       3\n');
    expect((await run('wc nope')).out).toBe('wc: nope: No such file or directory\n');
    expect((await run('wc -l /tmp/w /tmp/w')).out).toBe(' 2 /tmp/w\n 2 /tmp/w\n 4 total\n');
  });
});

describe('grep', () => {
  it('-n against the real seed file', async () => {
    const { run, m } = await lab();
    const seed = m.fs.readFile('/etc/ssh/sshd_config', ROOT).split('\n');
    const n = seed.findIndex((l) => l.startsWith('#Port')) + 1;
    expect(n).toBeGreaterThan(0); // 23 in the real Ubuntu file (the brief's 14 was a guess)
    expect((await run('grep -n ^#Port /etc/ssh/sshd_config')).out).toBe(`${n}:#Port 22\n`);
    expect((await run('grep -n Port /etc/ssh/sshd_config')).out).toContain(`${n}:#Port 22\n`);
  });

  it('flags', async () => {
    const { run, m } = await lab();
    put(m, '/tmp/g', 'Alpha\nbeta\nGamma beta\n');
    put(m, '/tmp/h', 'beta\n');
    expect((await run('grep -i alpha /tmp/g')).out).toBe('Alpha\n');
    expect((await run('grep -v beta /tmp/g')).out).toBe('Alpha\n');
    expect((await run('grep -c beta /tmp/g')).out).toBe('2\n');
    expect((await run('grep -l beta /tmp/g /tmp/h')).out).toBe('/tmp/g\n/tmp/h\n');
    expect((await run('grep beta /tmp/g /tmp/h')).out).toBe('/tmp/g:beta\n/tmp/g:Gamma beta\n/tmp/h:beta\n');
    expect((await run('grep -E "^(Alpha|beta)$" /tmp/g')).out).toBe('Alpha\nbeta\n');
    expect((await run('grep "^\\(Alpha\\|beta\\)$" /tmp/g')).out).toBe('Alpha\nbeta\n');
    expect((await run('grep -o "[A-Z][a-z]*" /tmp/g')).out).toBe('Alpha\nGamma\n');
    expect((await run('grep -w eta /tmp/g')).exit).toBe(1);
    expect((await run('grep nothing /tmp/g')).exit).toBe(1);
    expect((await run('echo xyz | grep y')).out).toBe('xyz\n');
    expect(await run('grep x /tmp/nope')).toEqual({ out: 'grep: /tmp/nope: No such file or directory\n', exit: 2 });
    expect((await run('grep x /tmp')).out).toBe('grep: /tmp: Is a directory\n');
    expect((await run('grep -A1 Alpha /tmp/g')).out).toBe('Alpha\nbeta\n');
  });

  it('-r recurses; without a path it searches . without prefix', async () => {
    const { run, m } = await lab();
    m.fs.mkdir('/tmp/r/sub', ROOT, { parents: true });
    put(m, '/tmp/r/a.txt', 'needle\n');
    put(m, '/tmp/r/sub/b.txt', 'a needle here\n');
    expect((await run('grep -r needle /tmp/r')).out).toBe('/tmp/r/a.txt:needle\n/tmp/r/sub/b.txt:a needle here\n');
    await run('cd /tmp/r');
    expect((await run('grep -rn needle')).out).toBe('a.txt:1:needle\nsub/b.txt:1:a needle here\n');
    expect((await run('grep -rl needle .')).out).toBe('./a.txt\n./sub/b.txt\n');
  });

  it('--color highlights; auto only on a terminal', async () => {
    const { run, tty, m } = await lab();
    put(m, '/tmp/c', 'a needle\n');
    const s = tty.raw.length;
    await run('grep --color=auto needle /tmp/c');
    expect(tty.raw.slice(s)).toContain('\x1b[01;31m\x1b[Kneedle\x1b[m\x1b[K');
    const s2 = tty.raw.length;
    await run('grep --color=auto needle /tmp/c | cat');
    expect(tty.raw.slice(s2)).not.toContain('\x1b[');
  });
});

describe('sort / uniq / cut / tr / tee / printf / basename-like', () => {
  it('sort', async () => {
    const { run } = await lab();
    expect((await run('printf "b\\na\\nc\\na\\n" | sort')).out).toBe('a\na\nb\nc\n');
    expect((await run('printf "b\\na\\nc\\na\\n" | sort -r')).out).toBe('c\nb\na\na\n');
    expect((await run('printf "b\\na\\nc\\na\\n" | sort -u')).out).toBe('a\nb\nc\n');
    expect((await run('printf "10\\n9\\n100\\n" | sort -n')).out).toBe('9\n10\n100\n');
    expect((await run('printf "10\\n9\\n100\\n" | sort')).out).toBe('10\n100\n9\n');
    expect((await run('printf "a:2\\nb:1\\n" | sort -t: -k2')).out).toBe('b:1\na:2\n');
    expect((await run('printf "10\\n9\\n10\\n" | sort -nu')).out).toBe('9\n10\n');
    expect((await run('sort /tmp/none')).out).toBe('sort: /tmp/none: No such file or directory\n');
  });

  it('uniq', async () => {
    const { run } = await lab();
    expect((await run('printf "a\\na\\nb\\n" | uniq -c')).out).toBe('      2 a\n      1 b\n');
    expect((await run('printf "a\\na\\nb\\na\\n" | uniq')).out).toBe('a\nb\na\n');
    expect((await run('printf "a\\na\\nb\\n" | uniq -d')).out).toBe('a\n');
  });

  it('cut', async () => {
    const { run } = await lab();
    expect((await run('echo a:b:c | cut -d: -f2')).out).toBe('b\n');
    expect((await run('echo a:b:c | cut -d : -f1,3')).out).toBe('a:c\n');
    expect((await run('echo a:b:c | cut -d: -f2-')).out).toBe('b:c\n');
    expect((await run('echo abcdef | cut -c2-4')).out).toBe('bcd\n');
    expect((await run('cut -d: /etc/passwd')).out).toContain('you must specify a list');
  });

  it('tr', async () => {
    const { run } = await lab();
    expect((await run('echo hello | tr a-z A-Z')).out).toBe('HELLO\n');
    expect((await run("echo hello | tr -d l")).out).toBe('heo\n');
    expect((await run("echo 'a   b' | tr -s ' '")).out).toBe('a b\n');
    expect((await run("echo hello | tr '[:lower:]' '[:upper:]'")).out).toBe('HELLO\n');
    expect((await run("echo a,b | tr ',' '\\n'")).out).toBe('a\nb\n');
  });

  it('tee', async () => {
    const { run, m } = await lab();
    expect((await run('echo hi | tee /tmp/t1')).out).toBe('hi\n');
    await run('echo more | tee -a /tmp/t1 > /dev/null');
    expect(m.fs.readFile('/tmp/t1', ROOT)).toBe('hi\nmore\n');
    expect((await run('echo x | tee /nope/t')).out).toContain('tee: /nope/t: No such file or directory');
  });

  it('printf', async () => {
    const { run } = await lab();
    expect((await run('printf "%s-%d\\n" a 5')).out).toBe('a-5\n');
    expect((await run('printf "%s\\n" a b c')).out).toBe('a\nb\nc\n');
    expect((await run('printf "%5s|%-5s|%05d\\n" ab cd 42')).out).toBe('   ab|cd   |00042\n');
    expect((await run('printf "%x %o %c %%\\n" 255 8 hello')).out).toBe('ff 10 h %\n');
    expect((await run('printf "%.2f\\n" 3.14159')).out).toBe('3.14\n');
    expect((await run('printf "no newline"')).out).toBe('no newline');
  });

  it('diff', async () => {
    const { run, m } = await lab();
    put(m, '/tmp/a', 'one\ntwo\nthree\n');
    put(m, '/tmp/b', 'one\n2\nthree\nfour\n');
    expect(await run('diff /tmp/a /tmp/a')).toEqual({ out: '', exit: 0 });
    const u = await run('diff -u /tmp/a /tmp/b');
    expect(u.exit).toBe(1);
    expect(u.out).toMatch(/^--- \/tmp\/a\t2026-11-30 10:00:00\.000000000 \+0000\n\+\+\+ \/tmp\/b\t.*\n@@ -1,3 \+1,4 @@\n one\n-two\n\+2\n three\n\+four\n$/);
    expect((await run('diff /tmp/a /tmp/b')).out).toBe('2c2\n< two\n---\n> 2\n3a4\n> four\n');
    expect((await run('diff -q /tmp/a /tmp/b')).out).toBe('Files /tmp/a and /tmp/b differ\n');
    expect(await run('diff /tmp/a /tmp/zz')).toEqual({ out: 'diff: /tmp/zz: No such file or directory\n', exit: 2 });
  });

  it('awk print only', async () => {
    const { run, m } = await lab();
    put(m, '/tmp/aw', 'a b c\nd e f\n');
    expect((await run("awk '{print $2}' /tmp/aw")).out).toBe('b\ne\n');
    expect((await run("awk '{print $1, $3}' /tmp/aw")).out).toBe('a c\nd f\n');
    expect((await run("awk '{print $NF}' /tmp/aw")).out).toBe('c\nf\n');
    expect((await run("awk -F: '{print $1}' /etc/passwd | head -n 1")).out).toBe('root\n');
    expect((await run("echo 'a b' | awk '{print $1 \"-\" $2}'")).out).toBe('a-b\n');
    expect((await run('echo 1 | awk \'{s+=$1} END {print s}\'')).out).toContain('[lab] awk: only');
    expect((await run('echo 1 | awk \'{s+=$1} END {print s}\'')).exit).toBe(1);
  });

  it('sed s///g and -n Np', async () => {
    const { run, m } = await lab();
    put(m, '/tmp/s', 'foo foo\nbar\nfoo\n');
    expect((await run("sed 's/foo/X/' /tmp/s")).out).toBe('X foo\nbar\nX\n');
    expect((await run("sed 's/foo/X/g' /tmp/s")).out).toBe('X X\nbar\nX\n');
    expect((await run("sed -n 2p /tmp/s")).out).toBe('bar\n');
    expect((await run("sed -n '1,2p' /tmp/s")).out).toBe('foo foo\nbar\n');
    expect((await run("sed -n '$p' /tmp/s")).out).toBe('foo\n');
    expect((await run("sed 2d /tmp/s")).out).toBe('foo foo\nfoo\n');
    expect((await run("sed 's|o|0|g;s/bar/B/' /tmp/s")).out).toBe('f00 f00\nB\nf00\n');
    expect((await run("echo hello | sed -E 's/(h)(e)/\\2\\1/'")).out).toBe('ehllo\n');
    expect((await run("echo a.b | sed 's/\\./-/'")).out).toBe('a-b\n');
    expect((await run("sed -i 's/foo/baz/g' /tmp/s")).out).toBe('');
    expect(m.fs.readFile('/tmp/s', ROOT)).toBe('baz baz\nbar\nbaz\n');
    await run("sed -i.bak 's/baz/q/' /tmp/s");
    expect(m.fs.readFile('/tmp/s.bak', ROOT)).toBe('baz baz\nbar\nbaz\n');
    expect((await run("sed 'y/a/b/' /tmp/s")).out).toContain('[lab]');
    expect(await run("sed -i 's/a/b/' /tmp/nope")).toEqual({ out: "sed: can't read /tmp/nope: No such file or directory\n", exit: 4 });
  });
});

describe('less / more', () => {
  const longText = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';

  it('piped output behaves like cat', async () => {
    const { run, m } = await lab();
    put(m, '/tmp/l', longText);
    expect((await run('less /tmp/l | head -n 2')).out).toBe('line 1\nline 2\n');
    expect((await run('cat /tmp/l | more | head -n 1')).out).toBe('line 1\n');
  });

  it('fullscreen: first page, `:` status, Space, b, End, (END), q', async () => {
    const { run, m, tty } = await lab();
    put(m, '/tmp/l', longText);
    tty.keys = [key('q')];
    await run('less /tmp/l');
    expect(tty.screen!.lines).toHaveLength(24);
    expect(tty.screen!.lines[0]).toBe('line 1');
    expect(tty.screen!.lines[22]).toBe('line 23');
    expect(tty.screen!.lines[23]).toBe(':');
    tty.keys = [key(' '), key('q')];
    await run('less /tmp/l');
    expect(tty.screen!.lines[0]).toBe('line 24');
    tty.keys = [key(' '), key('b'), key('q')];
    await run('less /tmp/l');
    expect(tty.screen!.lines[0]).toBe('line 1');
    tty.keys = [key('ArrowDown'), key('ArrowDown'), key('ArrowUp'), key('q')];
    await run('less /tmp/l');
    expect(tty.screen!.lines[0]).toBe('line 2');
    tty.keys = [key('G'), key('q')];
    await run('less /tmp/l');
    expect(tty.screen!.lines[22]).toBe('line 100');
    expect(tty.screen!.lines[23]).toContain('(END)');
    tty.keys = [key('G'), key('g'), key('q')];
    await run('less /tmp/l');
    expect(tty.screen!.lines[0]).toBe('line 1');
  });

  it('search with / and n', async () => {
    const { run, m, tty } = await lab();
    put(m, '/tmp/l', longText);
    tty.keys = [key('/'), key('5'), key('0'), key('Enter'), key('q')];
    await run('less /tmp/l');
    expect(tty.screen!.lines[0]).toBe('line \x1b[7m50\x1b[27m');
    tty.keys = [key('/'), key('9'), key('Enter'), key('n'), key('q')];
    await run('less /tmp/l');
    expect(stripAnsi(tty.screen!.lines[0])).toBe('line 19'); // first hit is line 9, `n` moves to line 19
    tty.keys = [key('/'), key('z'), key('z'), key('Enter'), key('q')];
    await run('less /tmp/l');
    expect(tty.screen!.lines[23]).toContain('Pattern not found');
  });

  it('short files show (END); missing file; emits read', async () => {
    const { run, tty, m } = await lab();
    tty.keys = [key('q')];
    await run('less /etc/hostname');
    expect(tty.screen!.lines[0]).toBe('vps');
    expect(tty.screen!.lines[1]).toBe('~');
    expect(tty.screen!.lines[23]).toContain('(END)');
    expect(m.s.events.some((e) => e.t === 'read' && e.path === '/etc/hostname')).toBe(true);
    expect((await run('less /nope')).out).toBe('/nope: No such file or directory\n');
  });

  it('more pages into the scrollback (see cmd-fix1)', async () => {
    const { run, m, tty } = await lab();
    put(m, '/tmp/l', longText);
    tty.keys = [key(' '), key(' '), key(' '), key(' ')];
    const r = await run('more /tmp/l');
    expect(r.out).toContain('line 100\n');
    expect(tty.screen).toBeNull();
  });
});
