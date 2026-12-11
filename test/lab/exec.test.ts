import { describe, it, expect, beforeAll } from 'vitest';
import { lab } from '../helpers/lab';
import { register, lookup } from '../../src/lab/shell/registry';
import { readFileForCtx, readDevice } from '../../src/lab/core/devices';
import { Machine } from '../../src/lab/core/machine';
import { FsError } from '../../src/lab/types';
import type { Cred } from '../../src/lab/types';

const root: Cred = { uid: 0, gid: 0, groups: [0] };

beforeAll(() => {
  // Minimal stubs; the real commands arrive in later tasks.
  register('cat', async (ctx) => {
    if (ctx.argv.length === 1) { ctx.out(ctx.stdin); return 0; }
    let st = 0;
    for (const p of ctx.argv.slice(1)) {
      try { ctx.out(readFileForCtx(ctx, p)); } catch (e) {
        if (!(e instanceof FsError)) throw e;
        ctx.err(`cat: ${p}: ${e.code}\n`); st = 1;
      }
    }
    return st;
  });
  register('upper', async (ctx) => { ctx.out(ctx.stdin.toUpperCase()); return 0; });
  register('argv', async (ctx) => { ctx.out(JSON.stringify(ctx.argv) + '\n'); return 0; });
  register('isatty', async (ctx) => { ctx.out(ctx.isatty ? 'tty\n' : 'notty\n'); return 0; });
  register('oops', async (ctx) => { ctx.err('oops\n'); return 3; });
  register('spew', async (ctx) => { ctx.out('x'.repeat(1_000_000)); return 0; });
  register('spewloop', async (ctx) => {
    for (let i = 0; i < 1000; i++) { ctx.out('y'.repeat(999) + '\n'); if (i % 50 === 0) await ctx.tty.yield(); }
    return 0;
  });
  register('inf', async (ctx) => {
    for (;;) { ctx.out('y\n'); if (ctx.tty.interrupted()) return 130; await ctx.tty.yield(); }
  });
  register('first', async (ctx) => { ctx.out(ctx.stdin.split('\n')[0] + '\n'); return 0; });
  register('pw', async (ctx) => { ctx.secret('s3cret'); return 0; });
  register('envof', async (ctx) => { ctx.out((ctx.env[ctx.argv[1]] ?? '<unset>') + '\n'); return 0; });
  register('labweb', async (ctx) => { ctx.out('web\n'); return 0; }, { pkg: 'nginx', path: '/usr/sbin/labweb' });
  register('labps', async (ctx) => { ctx.out('ps\n'); return 0; }, { pkg: 'procps' });
});

describe('Shell basics (brief)', () => {
  it('unknown command', async () => {
    const { run } = await lab();
    expect(await run('foo')).toEqual({ out: 'foo: command not found\n', exit: 127 });
  });

  it('redirect then read back', async () => {
    const { run } = await lab();
    expect((await run('echo hi > /tmp/a; cat /tmp/a')).out).toBe('hi\n');
    await run('echo more >> /tmp/a');
    expect((await run('cat /tmp/a')).out).toBe('hi\nmore\n');
  });

  it('redirect errors use the login-shell prefix', async () => {
    const { run } = await lab({ user: 'deploy' });
    expect(await run('echo x > /etc/x')).toEqual({ out: '-bash: /etc/x: Permission denied\n', exit: 1 });
    expect(await run('echo x > nosuch/x')).toEqual({ out: '-bash: nosuch/x: No such file or directory\n', exit: 1 });
    expect(await run('echo x > /tmp')).toEqual({ out: '-bash: /tmp: Is a directory\n', exit: 1 });
  });

  it('and/or lists and $?', async () => {
    const { run } = await lab();
    expect((await run('false && echo a || echo b')).out).toBe('b\n');
    await run('false');
    expect((await run('echo $?')).out).toBe('1\n');
    expect((await run('true; echo $?')).out).toBe('0\n');
    expect((await run('! false; echo $?')).out).toBe('0\n');
  });

  it('cd errors and navigation', async () => {
    const { run, sh } = await lab();
    expect(await run('cd /nope')).toEqual({ out: '-bash: cd: /nope: No such file or directory\n', exit: 1 });
    expect(await run('cd /etc/hostname')).toEqual({ out: '-bash: cd: /etc/hostname: Not a directory\n', exit: 1 });
    expect(await run('cd a b')).toEqual({ out: '-bash: cd: too many arguments\n', exit: 1 });
    await run('cd /tmp');
    await run('cd /etc');
    expect((await run('cd -')).out).toBe('/tmp\n');
    expect(sh.cwd()).toBe('/tmp');
    await run('cd');
    expect((await run('pwd')).out).toBe('/root\n');
    await run('cd ..');
    expect(sh.cwd()).toBe('/');
  });

  it('cd into a directory without x permission', async () => {
    const { run } = await lab({ user: 'deploy' });
    expect((await run('cd /root')).out).toBe('-bash: cd: /root: Permission denied\n');
  });

  it('non-login shells use the bash: prefix', async () => {
    const { run, sh } = await lab();
    sh.pushUser('root', false);
    expect((await run('cd /nope')).out).toBe('bash: cd: /nope: No such file or directory\n');
  });

  it('syntax errors and [lab] parse notes', async () => {
    const { run } = await lab();
    expect(await run('| foo')).toEqual({ out: "-bash: syntax error near unexpected token `|'\n", exit: 2 });
    // A here-document with no end line in a single command string: bash's end-of-file error.
    const r = await run('cat <<EOF');
    expect(r.out).toBe('-bash: syntax error: unexpected end of file\n');
    expect(r.exit).toBe(2);
  });
});

describe('output cap (Review Focus 2)', () => {
  it('caps a single huge write', async () => {
    const { run } = await lab();
    const r = await run('spew; echo after');
    expect(r.out.length).toBeLessThanOrEqual(200_100);
    expect(r.out).toContain('[lab] output truncated');
    expect(r.out).not.toContain('after');
  });

  it('caps many writes', async () => {
    const { run } = await lab();
    const r = await run('spewloop');
    expect(r.out.length).toBeLessThanOrEqual(200_100);
    expect(r.out).toContain('[lab] output truncated');
  });

  it('an endless producer into a pipe stops at the cap', async () => {
    const { run } = await lab();
    expect((await run('inf | first')).out).toBe('y\n');
  });

  it('cat /dev/urandom is capped', async () => {
    const { run } = await lab();
    const r = await run('cat /dev/urandom');
    expect(r.out.length).toBeLessThanOrEqual(200_100);
    expect(r.out).toContain('[lab] output truncated');
  });

  it('Ctrl+C stops a streaming command and the rest of the line', async () => {
    const { run } = await lab();
    const r = await run('inf; echo after', [], { ctrlCAfterYields: 3 });
    expect(r.exit).toBe(130);
    expect(r.out).not.toContain('after');
  });
});

describe('pipes and redirects', () => {
  it('pipes stdout left to right', async () => {
    const { run } = await lab();
    expect((await run('echo hi | upper')).out).toBe('HI\n');
    expect((await run('echo $(echo sub)')).out).toBe('sub\n');
  });

  it('stderr redirects', async () => {
    const { run } = await lab();
    expect(await run('oops 2>/dev/null')).toEqual({ out: '', exit: 3 });
    expect((await run('oops 2>&1 | upper')).out).toBe('OOPS\n');
    expect((await run('oops | upper')).out).toBe('oops\n');
    await run('oops &> /tmp/both');
    expect((await run('cat /tmp/both')).out).toBe('oops\n');
  });

  it('input redirect', async () => {
    const { run } = await lab();
    expect((await run('upper < /etc/hostname')).out).toBe('VPS\n');
    expect(await run('upper < /nope')).toEqual({ out: '-bash: /nope: No such file or directory\n', exit: 1 });
  });
});

describe('device files', () => {
  it('/dev/null discards writes and reads empty', async () => {
    const { run, m } = await lab();
    expect((await run('echo hi > /dev/null; cat /dev/null')).out).toBe('');
    expect(m.fs.readFile('/dev/null', root)).toBe('');
  });

  it('/dev/stdout and /dev/stderr in redirects', async () => {
    const { run } = await lab();
    expect((await run('echo hi > /dev/stdout | upper')).out).toBe('HI\n');
    expect((await run('echo hi > /dev/stderr | upper')).out).toBe('hi\n');
    expect((await run('echo piped | cat /dev/stdin')).out).toBe('piped\n');
  });

  it('readDevice gives bounded streams', () => {
    expect(readDevice('/dev/zero', 5)).toBe('\0'.repeat(5));
    expect(readDevice('/dev/urandom', 7)).toHaveLength(7);
    expect(readDevice('/dev/null', 5)).toBe('');
    expect(readDevice('/etc/passwd', 5)).toBeNull();
  });
});

describe('registry and package gating', () => {
  it('known command from a missing package gives the Ubuntu hint', async () => {
    const { run, m } = await lab();
    expect(await run('labweb')).toEqual({
      out: "Command 'labweb' not found, but can be installed with:\n\napt install nginx\n\n",
      exit: 127,
    });
    expect(lookup(m, 'labweb')).toEqual({ missingPkg: 'nginx' });
    m.s.packages.nginx = '1.24.0-2ubuntu7';
    expect((await run('labweb')).out).toBe('web\n');
    expect(lookup(m, 'labweb')).toMatchObject({ path: '/usr/sbin/labweb' });
  });

  it('non-root users are told to use sudo', async () => {
    const { run } = await lab({ user: 'deploy' });
    expect((await run('labweb')).out).toBe("Command 'labweb' not found, but can be installed with:\n\nsudo apt install nginx\n\n");
  });

  it('a command file keeps working while it exists, even if its package record is gone', async () => {
    const { run, m } = await lab();
    delete m.s.packages.procps;
    expect((await run('labps')).out).toBe('ps\n');
  });

  it('fresh() creates placeholder files at each command path', () => {
    const m = Machine.fresh();
    const n = m.fs.stat('/usr/bin/labps');
    expect(n.kind === 'file' && n.mode === 0o755 && n.uid === 0 && n.gid === 0).toBe(true);
    expect(m.fs.exists('/usr/bin/cat')).toBe(true);
    expect(m.fs.exists('/usr/sbin/labweb')).toBe(false);
  });

  it('runs commands by path and checks the x bit', async () => {
    const { run, m } = await lab();
    expect((await run('/usr/bin/upper < /etc/hostname')).out).toBe('VPS\n');
    expect((await run('/bin/argv a')).out).toBe('["/bin/argv","a"]\n');
    m.fs.writeFile('/tmp/x', 'echo hi\n', root);
    expect(await run('/tmp/x')).toEqual({ out: '-bash: /tmp/x: Permission denied\n', exit: 126 });
    expect(await run('./nope')).toEqual({ out: '-bash: ./nope: No such file or directory\n', exit: 127 });
    expect(await run('/tmp')).toEqual({ out: '-bash: /tmp: Is a directory\n', exit: 126 });
  });

  it('runs executable shell scripts in a subshell', async () => {
    const { run, m, sh } = await lab();
    m.fs.writeFile('/tmp/s.sh', '#!/bin/bash\necho from script\ncd /etc\nexit 4\necho never\n', root, { mode: 0o755 });
    expect(await run('cd /tmp; ./s.sh')).toEqual({ out: 'from script\n', exit: 4 });
    expect(sh.cwd()).toBe('/tmp');
    m.fs.writeFile('/usr/local/bin/hello', 'echo hello there\n', root, { mode: 0o755 });
    expect((await run('hello')).out).toBe('hello there\n');
  });

  it('PATH controls lookup', async () => {
    const { run } = await lab();
    expect((await run('PATH=/nowhere argv x')).out).toBe('argv: command not found\n');
    expect((await run('argv x')).out).toBe('["argv","x"]\n');
  });
});

describe('glob matching', () => {
  it('matches * ? [..], hides dotfiles, honours escapes, sorts', async () => {
    const { run, m } = await lab();
    m.fs.mkdir('/tmp/g/sub', root, { parents: true });
    for (const f of ['b.txt', 'a.txt', '.hidden', 'c*', 'B.md', 'sub/x.txt']) m.fs.writeFile(`/tmp/g/${f}`, '', root);
    await run('cd /tmp/g');
    expect((await run('echo *')).out).toBe('B.md a.txt b.txt c* sub\n');
    expect((await run('echo *.txt')).out).toBe('a.txt b.txt\n');
    expect((await run('echo ?.md [ab].txt [!a].txt')).out).toBe('B.md a.txt b.txt b.txt\n');
    expect((await run('echo .*')).out).toBe('.hidden\n');
    expect((await run('echo c\\*')).out).toBe('c*\n');
    expect((await run('echo a\\*')).out).toBe('a*\n');
    expect((await run('echo c\\**')).out).toBe('c*\n');
    expect((await run('echo a\\**')).out).toBe('a**\n');
    expect((await run("echo 'a*'")).out).toBe('a*\n');
    expect((await run('echo nomatch*')).out).toBe('nomatch*\n');
    expect((await run('echo */*.txt')).out).toBe('sub/x.txt\n');
    expect((await run('echo /tmp/g/*.md')).out).toBe('/tmp/g/B.md\n');
    expect((await run('echo s*/')).out).toBe('sub/\n');
  });

  it('unreadable directories give no matches', async () => {
    const { run } = await lab({ user: 'deploy' });
    expect((await run('echo /root/*')).out).toBe('/root/*\n');
  });
});

describe('prompt, exit and reconnect', () => {
  it('root prompt with bash colours', async () => {
    const { sh } = await lab();
    expect(sh.prompt()).toBe('\x1b[01;32mroot@vps\x1b[00m:\x1b[01;34m~\x1b[00m# ');
  });

  it('user prompt shows the path', async () => {
    const { sh, run, m } = await lab({ user: 'deploy' });
    m.fs.mkdir('/var/www', root);
    await run('cd /var/www');
    expect(sh.prompt()).toBe('\x1b[01;32mdeploy@vps\x1b[00m:\x1b[01;34m/var/www\x1b[00m$ ');
    await run('cd ~');
    expect(sh.prompt()).toContain(':\x1b[01;34m~\x1b[00m$ ');
    expect(sh.currentUser()).toBe('deploy');
  });

  it('exit at the bottom of the stack closes the connection', async () => {
    const { sh, run } = await lab();
    expect(await run('exit; echo nope')).toEqual({ out: 'logout\nConnection to 203.0.113.10 closed.\n', exit: 0 });
    expect(sh.closed).toBe(true);
    sh.reconnect();
    expect(sh.closed).toBe(false);
    expect(sh.currentUser()).toBe('root');
  });

  it('exit from a pushed shell returns to the previous user', async () => {
    const { sh, run, m } = await lab();
    sh.pushUser('root', true);
    expect(m.s.session.stack).toHaveLength(2);
    expect(await run('exit 3')).toEqual({ out: 'logout\n', exit: 3 });
    expect(sh.closed).toBe(false);
    expect(m.s.session.stack).toHaveLength(1);
    sh.pushUser('root', false);
    expect((await run('exit')).out).toBe('exit\n');
    expect(sh.closed).toBe(false);
    expect(m.s.session.stack).toHaveLength(1);
  });

  it('logout in a non-login shell is an error', async () => {
    const { sh, run } = await lab();
    sh.pushUser('root', false);
    expect(await run('logout')).toEqual({ out: "bash: logout: not login shell: use `exit'\n", exit: 1 });
  });
});

describe('secrets, history and events', () => {
  it('secrets are passed to onCommand', async () => {
    const { run, log } = await lab();
    await run('pw');
    expect(log[log.length - 1]).toEqual({ line: 'pw', exit: 0, secrets: ['s3cret'] });
    await run('true');
    expect(log[log.length - 1].secrets).toEqual([]);
  });

  it('read -s records the secret', async () => {
    const { run, log } = await lab();
    const r = await run('read -s -p "Password: " P; echo got $P', ['hunter2']);
    expect(r.out).toBe('Password: got hunter2\n');
    expect(log[log.length - 1].secrets).toEqual(['hunter2']);
  });

  it('history, !!, history -c and cmd events', async () => {
    const { run, m } = await lab();
    await run('echo one');
    await run('cd /tmp');
    expect((await run('!!')).out).toBe('cd /tmp\n');
    expect(m.s.session.history).toEqual(['echo one', 'cd /tmp']);
    expect((await run('history')).out).toBe('    1  echo one\n    2  cd /tmp\n    3  history\n');
    await run('history -c');
    expect(m.s.session.history).toEqual([]);
    const ev = m.s.events.filter((e) => e.t === 'cmd');
    expect(ev[1]).toMatchObject({ t: 'cmd', line: 'cd /tmp', exit: 0, user: 'root', cwd: '/root' });
    await run(' secret-ish');
    expect(m.s.session.history).not.toContain(' secret-ish');
  });
});

describe('builtins', () => {
  it('echo -n -e', async () => {
    const { run } = await lab();
    expect((await run('echo -n hi')).out).toBe('hi');
    expect((await run('echo -e "a\\tb\\nc"')).out).toBe('a\tb\nc\n');
    expect((await run('echo -x')).out).toBe('-x\n');
  });

  it('export, unset and assignments', async () => {
    const { run } = await lab();
    await run('A=1; export B=2');
    expect((await run('echo $A $B')).out).toBe('1 2\n');
    expect((await run('envof A; envof B')).out).toBe('<unset>\n2\n');
    expect((await run('C=3 envof C; echo "[$C]"')).out).toBe('3\n[]\n');
    await run('unset B');
    expect((await run('envof B')).out).toBe('<unset>\n');
    expect(await run('export 1x=2')).toEqual({ out: "-bash: export: `1x=2': not a valid identifier\n", exit: 1 });
    expect((await run('export -p')).out).toContain('declare -x HOME="/root"\n');
  });

  it('aliases come from ~/.bashrc and expand', async () => {
    const { run } = await lab({ user: 'deploy' });
    expect((await run('alias ll')).out).toBe("alias ll='ls -alF'\n");
    expect((await run('type ll')).out).toBe("ll is aliased to `ls -alF'\n");
    await run("alias hi='argv -x'");
    expect((await run('hi /tmp')).out).toBe('["argv","-x","/tmp"]\n');
    await run('unalias hi');
    expect(await run('hi')).toEqual({ out: 'hi: command not found\n', exit: 127 });
    expect(await run('unalias hi')).toEqual({ out: '-bash: unalias: hi: not found\n', exit: 1 });
  });

  it('type', async () => {
    const { run } = await lab();
    expect((await run('type cd argv')).out).toBe('cd is a shell builtin\nargv is /usr/bin/argv\n');
    expect(await run('type nope')).toEqual({ out: '-bash: type: nope: not found\n', exit: 1 });
  });

  it('test and [', async () => {
    const { run } = await lab();
    expect((await run('[ -d /tmp ] && echo dir')).out).toBe('dir\n');
    expect((await run('[ -f /tmp ] || echo notfile')).out).toBe('notfile\n');
    expect((await run('test 1 -lt 2 && echo lt')).out).toBe('lt\n');
    expect((await run('[ a = b ]; echo $?')).out).toBe('1\n');
    expect((await run('[ -z "" ] && [ -n x ] && echo ok')).out).toBe('ok\n');
    expect((await run('[ ! -e /nope ] && echo gone')).out).toBe('gone\n');
    expect(await run('[ 1 -eq 1')).toEqual({ out: "-bash: [: missing `]'\n", exit: 2 });
    expect(await run('[ a -eq 1 ]')).toEqual({ out: '-bash: [: a: integer expression expected\n', exit: 2 });
  });

  it('source runs lines in the current shell', async () => {
    const { run, m } = await lab();
    m.fs.writeFile('/tmp/vars', 'X=5\nexport Y=6\ncd /tmp\n', root);
    expect((await run('source /tmp/vars; echo $X $Y; pwd')).out).toBe('5 6\n/tmp\n');
    expect((await run('. /nope')).out).toBe('-bash: /nope: No such file or directory\n');
  });

  it('source ~/.bashrc with if/case blocks keeps working', async () => {
    const { run } = await lab({ user: 'deploy' });
    const r = await run('source ~/.bashrc; alias la');
    expect(r.out).toContain("alias la='ls -A'\n");
    expect(r.exit).toBe(0);
  });

  it('sleep and its errors', async () => {
    const { run } = await lab();
    expect(await run('sleep 1')).toEqual({ out: '', exit: 0 });
    expect(await run('sleep')).toEqual({ out: "sleep: missing operand\nTry 'sleep --help' for more information.\n", exit: 1 });
    expect(await run('sleep x')).toEqual({ out: "sleep: invalid time interval 'x'\nTry 'sleep --help' for more information.\n", exit: 1 });
    expect((await run('sleep 100; echo after', [], { ctrlCAfterYields: 2 })).exit).toBe(130);
  });

  it('background jobs run in the foreground with a note', async () => {
    const { run } = await lab();
    expect((await run('echo bg &')).out).toBe('[lab] background jobs are not simulated; running in the foreground\nbg\n');
  });

  it('clear and help', async () => {
    const { run, tty } = await lab();
    await run('clear');
    expect(tty.raw).toContain('\x1b[H\x1b[2J');
    expect((await run('help')).out).toContain('GNU bash, version 5.2.21(1)-release (x86_64-pc-linux-gnu)');
  });
});

describe('subshells', () => {
  it('pipeline stages, $(...) and bash -c do not change the current shell', async () => {
    const { run, sh } = await lab();
    expect((await run('echo "x y" | read v; echo "[$v]"')).out).toBe('[]\n');
    expect((await run('echo $(cd /tmp; pwd); pwd')).out).toBe('/tmp\n/root\n');
    expect((await run("bash -c 'cd /etc; exit 5'; echo $?")).out).toBe('5\n');
    expect(sh.cwd()).toBe('/root');
    expect((await run('true | exit 4; echo still here')).out).toBe('still here\n');
  });

  it('complex aliases get the arguments appended', async () => {
    const { run } = await lab();
    expect((await run("alias up='echo a && echo b'; up c")).out).toBe('a\nb c\n');
  });

  it('if/for/while blocks are flagged, not run', async () => {
    const { run } = await lab();
    expect(await run('if true; then echo x; fi')).toEqual({
      out: "[lab] shell keyword 'if' (if/for/while/case blocks) is not simulated in this lab\n",
      exit: 2,
    });
  });
});

describe('fix round 1', () => {
  it('assignment-only and redirect-only commands set $?', async () => {
    const { run } = await lab();
    expect((await run('false; X=1; echo $?')).out).toBe('0\n');
    expect((await run('false; X=$(false); echo $?')).out).toBe('1\n');
    expect((await run('false; X=$(true); echo $?')).out).toBe('0\n');
    expect((await run('false; X=1 && echo ok')).out).toBe('ok\n');
    expect((await run('false; > /tmp/f && echo done')).out).toBe('done\n');
    expect((await run('true; > /nope/f; echo $?')).out).toBe('-bash: /nope/f: No such file or directory\n1\n');
  });

  it('script errors carry the script name and line number', async () => {
    const { run, m } = await lab();
    m.fs.writeFile('/root/deploy.sh', '#!/bin/bash\necho start\ncd /nope\nfoo\necho end\n', root, { mode: 0o755 });
    expect(await run('./deploy.sh')).toEqual({
      out: 'start\n./deploy.sh: line 3: cd: /nope: No such file or directory\n./deploy.sh: line 4: foo: command not found\nend\n',
      exit: 0,
    });
    expect(await run("bash -c 'foo'")).toEqual({ out: 'bash: line 1: foo: command not found\n', exit: 127 });
    expect(await run("sh -c 'foo'")).toEqual({ out: 'sh: 1: foo: not found\n', exit: 127 });
    expect((await run('labweb_missing 2>&1; bash -c labweb')).out).toContain('bash: line 1: labweb: command not found\n');
  });

  it('a syntax error stops a script only at that line', async () => {
    const { run, m } = await lab();
    m.fs.writeFile('/root/s.sh', 'echo one\necho "two\nstill two"\necho three |\n| bad\necho never\n', root, { mode: 0o755 });
    expect(await run('./s.sh')).toEqual({
      out: "one\ntwo\nstill two\n./s.sh: line 5: syntax error near unexpected token `|'\n",
      exit: 2,
    });
  });

  it('positional parameters in scripts', async () => {
    const { run, m } = await lab();
    m.fs.writeFile('/root/p.sh', 'echo "$0|$1|$2|$#|$@"\n', root, { mode: 0o755 });
    expect((await run('./p.sh a b')).out).toBe('./p.sh|a|b|2|a b\n');
    expect((await run('bash p.sh x')).out).toBe('p.sh|x||1|x\n');
    expect((await run('echo "[$1]"')).out).toBe('[]\n');
  });

  it('root has the Ubuntu ls aliases', async () => {
    const { run } = await lab();
    expect((await run('alias ll')).out).toBe("alias ll='ls -alF'\n");
  });
});

describe('ctx.isatty', () => {
  it('true on the terminal, false in pipes, files and substitutions', async () => {
    const { run } = await lab();
    expect((await run('isatty')).out).toBe('tty\n');
    expect((await run('isatty | cat')).out).toBe('notty\n');
    expect((await run('echo $(isatty)')).out).toBe('notty\n');
    await run('isatty > /tmp/t');
    expect((await run('cat /tmp/t')).out).toBe('notty\n');
  });
});
