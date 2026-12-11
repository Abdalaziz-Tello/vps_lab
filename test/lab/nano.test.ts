import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { drive } from '../helpers/app';
import { Nano } from '../../src/lab/apps/nano';
import { mapKeys } from '../../src/lab/tty/keys';

const root = { uid: 0, gid: 0, groups: [0] };
const CTRL_O = '\x0f', CTRL_X = '\x18', CTRL_K = '\x0b', CTRL_U = '\x15', CTRL_W = '\x17', CTRL_C = '\x03', CTRL_G = '\x07';
const ENTER = '\r';

function mk(o: Partial<ConstructorParameters<typeof Nano>[0]> & { size?: { cols?: number; rows?: number } } = {}) {
  const saves: [string, string][] = [];
  const { size, ...rest } = o;
  const nano = new Nano({ path: '/tmp/a', content: '', readonly: false, save: (p, d) => { saves.push([p, d]); return null; }, ...rest });
  return { saves, ...drive(nano, size) };
}

describe('nano layout', () => {
  it('draws title, body, status and two shortcut rows at 80x24', () => {
    const d = mk({ path: '/etc/hosts', content: 'a\nb\n' });
    const t = d.text();
    expect(t.length).toBe(24);
    expect(t[0]).toMatch(/^ {2}GNU nano 7\.2 +\/etc\/hosts +$/);
    expect(t[0].length).toBe(80);
    expect(d.last().lines[0].startsWith('\x1b[7m')).toBe(true);
    expect(t[1]).toBe('a');
    expect(t[2]).toBe('b');
    expect(t[21]).toContain('[ Read 2 lines ]');
    expect(t[22]).toContain('^G Help');
    expect(t[22]).toContain('^O Write Out');
    expect(t[22]).toContain('^W Where Is');
    expect(t[22]).toContain('^K Cut');
    expect(t[22]).toContain('^T Execute');
    expect(t[22]).toContain('^C Location');
    expect(t[23]).toContain('^X Exit');
    expect(t[23]).toContain('^R Read File');
    expect(t[23]).toContain('^\\ Replace');
    expect(t[23]).toContain('^U Paste');
    expect(t[23]).toContain('^J Justify');
    expect(t[23]).toContain('^/ Go To Line');
    expect(d.last().cursor).toEqual({ row: 1, col: 0 });
  });

  it('centers the status message in inverse video', () => {
    const d = mk({ message: 'New File' });
    const raw = d.last().lines[21];
    expect(raw).toContain('\x1b[7m[ New File ]\x1b[27m');
    const plain = d.text()[21];
    expect(plain.indexOf('[')).toBe(Math.floor((80 - 'New File'.length - 4) / 2));
  });

  it('shows Modified once the buffer changes and a New Buffer title without a name', async () => {
    const d = mk({ path: null });
    expect(d.text()[0]).toContain('New Buffer');
    expect(d.text()[0]).not.toContain('Modified');
    await d.press('x');
    expect(d.text()[0]).toContain('Modified');
  });

  it('renders tabs as 8 columns and moves the cursor accordingly', async () => {
    const d = mk({ content: '\tx\n' });
    expect(d.text()[1]).toBe('        x');
    await d.press('\x1b[C');
    expect(d.last().cursor).toEqual({ row: 1, col: 8 });
  });

  it('scrolls a long current line horizontally with < and > markers', async () => {
    const long = 'abcdefghij'.repeat(20);
    const d = mk({ content: long + '\nshort\n' });
    expect(d.text()[1].endsWith('>')).toBe(true);
    expect(d.text()[1].length).toBe(80);
    await d.press('\x1b[F'); // End
    const row = d.text()[1];
    expect(row.startsWith('<')).toBe(true);
    expect(row.endsWith('>')).toBe(false);
    expect(d.last().cursor.row).toBe(1);
    expect(d.last().cursor.col).toBeLessThan(80);
    expect(d.last().cursor.col).toBeGreaterThan(0);
  });

  it('batches redraws for a big paste', async () => {
    const d = mk();
    const before = d.frames.length;
    await d.press('x'.repeat(3000));
    expect(d.frames.length - before).toBe(1);
    expect(d.text()[1].startsWith('<')).toBe(true);
  });

  it('redraws on resize', async () => {
    const d = mk({ content: 'a\n' });
    d.screen.rows = 10;
    d.screen.cols = 40;
    d.app.resize();
    await Promise.resolve();
    expect(d.last().lines.length).toBe(10);
    expect(d.text()[0].length).toBe(40);
  });
});

describe('nano editing', () => {
  it('types, splits lines, backspaces and deletes', async () => {
    const d = mk();
    await d.press('ab', ENTER, 'cd', '\x1b[D', '\x7f', '\x1b[3~');
    await d.press(CTRL_O, ENTER);
    expect(d.saves).toEqual([['/tmp/a', 'ab\n']]);
  });

  it('backspace at line start joins lines', async () => {
    const d = mk({ content: 'ab\ncd\n' });
    await d.press('\x1b[B', '\x1b[H', '\x7f');
    await d.press(CTRL_O, ENTER);
    expect(d.saves[0][1]).toBe('abcd\n');
  });

  it('cuts and pastes lines (consecutive cuts accumulate)', async () => {
    const d = mk({ content: 'one\ntwo\nthree\n' });
    await d.press(CTRL_K, CTRL_K, '\x1b[B', CTRL_U);
    await d.press(CTRL_O, ENTER);
    expect(d.saves[0][1]).toBe('three\none\ntwo\n');
  });

  it('undo with Alt+U', async () => {
    const d = mk({ content: 'one\n' });
    await d.press('abc');
    await d.press('\x1bu');
    await d.press(CTRL_O, ENTER);
    expect(d.saves[0][1]).toBe('one\n');
  });

  it('searches with ^W, wraps, and reports not found', async () => {
    const d = mk({ content: 'alpha\nbeta\ngamma\n' });
    await d.press(CTRL_W);
    expect(d.text()[21]).toBe('Search: ');
    await d.press('gam', ENTER);
    expect(d.last().cursor).toEqual({ row: 3, col: 0 });
    await d.press(CTRL_W, 'zzz', ENTER);
    expect(d.text()[21]).toContain('[ "zzz" not found ]');
  });

  it('Ctrl+C shows the cursor location', async () => {
    const d = mk({ content: 'abc\ndef\n' });
    await d.press('\x1b[C', CTRL_C);
    expect(d.text()[21]).toContain('[ line 1/2 (50%), col 2/4 (50%), char 2/8 (25%) ]');
  });

  it('PageDown scrolls the body', async () => {
    const content = Array.from({ length: 100 }, (_, i) => `line${i + 1}`).join('\n') + '\n';
    const d = mk({ content });
    await d.press('\x1b[6~');
    expect(d.text()[1]).not.toBe('line1');
    await d.press('\x1b[5~');
    expect(d.text()[1]).toBe('line1');
  });

  it('Ctrl+G opens the help screen and Ctrl+X leaves it', async () => {
    const d = mk();
    await d.press(CTRL_G);
    expect(d.text().join('\n')).toContain('Main nano help text');
    await d.press(CTRL_X);
    expect(d.isDone()).toBe(false);
    expect(d.text()[0]).toContain('/tmp/a');
  });
});

describe('nano write and exit', () => {
  it('^O prompt shows the file name, Enter saves and reports lines', async () => {
    const d = mk();
    await d.press('server {');
    await d.press(CTRL_O);
    expect(d.text()[21]).toBe('File Name to Write: /tmp/a');
    expect(d.text()[23]).toContain('^C Cancel');
    expect(d.last().cursor).toEqual({ row: 21, col: 'File Name to Write: /tmp/a'.length });
    await d.press(ENTER);
    expect(d.saves).toEqual([['/tmp/a', 'server {\n']]);
    expect(d.text()[21]).toContain('[ Wrote 1 line ]');
    expect(d.text()[0]).not.toContain('Modified');
  });

  it('plural lines and the prompt can edit the name', async () => {
    const d = mk({ path: null });
    await d.press('a', ENTER, 'b');
    await d.press(CTRL_O, '/tmp/new', ENTER);
    expect(d.saves).toEqual([['/tmp/new', 'a\nb\n']]);
    expect(d.text()[21]).toContain('[ Wrote 2 lines ]');
    expect(d.text()[0]).toContain('/tmp/new');
  });

  it('shows the save error and keeps the buffer modified', async () => {
    const d = mk({ path: '/etc/hosts', content: 'x\n', save: () => 'Permission denied' });
    await d.press('y', CTRL_O, ENTER);
    expect(d.text()[21]).toContain('[ Error writing /etc/hosts: Permission denied ]');
    expect(d.text()[0]).toContain('Modified');
  });

  it('^C and ^X cancel the write prompt', async () => {
    const d = mk();
    await d.press('a', CTRL_O, CTRL_C);
    expect(d.text()[21]).toContain('[ Cancelled ]');
    await d.press(CTRL_O, CTRL_X);
    expect(d.text()[21]).toContain('[ Cancelled ]');
    expect(d.saves.length).toBe(0);
  });

  it('asks before overwriting a different existing file', async () => {
    const d = mk({ exists: (p) => p === '/tmp/other' });
    await d.press('a', CTRL_O);
    for (let i = 0; i < 6; i++) await d.press('\x7f');
    await d.press('/tmp/other', ENTER);
    expect(d.text()[21]).toContain('File exists, OVERWRITE ?');
    await d.press('y');
    expect(d.saves).toEqual([['/tmp/other', 'a\n']]);
  });

  it('^X on an unmodified buffer exits at once', async () => {
    const d = mk({ content: 'a\n' });
    await d.press(CTRL_X);
    expect(d.isDone()).toBe(true);
  });

  it('^X on a modified buffer asks; N exits without saving', async () => {
    const d = mk();
    await d.press('a', CTRL_X);
    expect(d.text()[21]).toBe('Save modified buffer?');
    expect(d.text()[22]).toContain(' Y Yes');
    expect(d.text()[23]).toContain(' N No');
    expect(d.text()[23]).toContain('^C Cancel');
    await d.press('n');
    expect(d.isDone()).toBe(true);
    expect(d.saves.length).toBe(0);
  });

  it('^X, Y, Enter saves and exits; ^C at the question returns to editing', async () => {
    const d = mk();
    await d.press('a', CTRL_X, CTRL_C);
    expect(d.isDone()).toBe(false);
    expect(d.text()[21]).toContain('[ Cancelled ]');
    await d.press(CTRL_X, 'y');
    expect(d.text()[21]).toBe('File Name to Write: /tmp/a');
    await d.press(ENTER);
    expect(d.saves).toEqual([['/tmp/a', 'a\n']]);
    expect(d.isDone()).toBe(true);
  });

  it('a failed save on exit stays in the editor', async () => {
    const d = mk({ save: () => 'Permission denied' });
    await d.press('a', CTRL_X, 'y', ENTER);
    expect(d.isDone()).toBe(false);
    expect(d.text()[21]).toContain('Error writing /tmp/a: Permission denied');
  });

  it('keeps a missing final newline out of the way: always writes one, none for an empty buffer', async () => {
    const d = mk({ content: 'abc' });
    await d.press('x', CTRL_O, ENTER);
    expect(d.saves[0][1]).toBe('xabc\n');
    const e = mk({ content: '' });
    await e.press('x', '\x7f', CTRL_O, ENTER);
    expect(e.saves[0][1]).toBe('');
    expect(e.text()[21]).toContain('[ Wrote 0 lines ]');
  });
});

describe('nano command', () => {
  async function run(l: Awaited<ReturnType<typeof lab>>, line: string, keys: string[]) {
    for (const c of keys) l.tty.keys.push(...mapKeys(c));
    return l.run(line);
  }

  it('creates a new file as root with the shell umask', async () => {
    const l = await lab();
    l.m.fs.mkdir('/etc/nginx', root, { parents: true });
    const r = await run(l, 'nano /etc/nginx/x', ['server {', CTRL_O, ENTER, CTRL_X]);
    expect(r.exit).toBe(0);
    expect(l.m.fs.readFile('/etc/nginx/x', root)).toBe('server {\n');
    expect(l.m.fs.stat('/etc/nginx/x').mode).toBe(0o644);
  });

  it('new files for a normal user honour umask 002; existing files keep mode and owner', async () => {
    const l = await lab({ user: 'deploy' });
    await run(l, 'nano ~/n', ['hi', CTRL_O, ENTER, CTRL_X]);
    expect(l.m.fs.stat('/home/deploy/n').mode).toBe(0o664);
    l.m.fs.chmod('/home/deploy/n', 0o600, { uid: 1000, gid: 1000, groups: [1000] });
    await run(l, 'nano ~/n', ['more', CTRL_O, ENTER, CTRL_X]);
    expect(l.m.fs.stat('/home/deploy/n').mode).toBe(0o600);
    expect(l.m.fs.readFile('/home/deploy/n', root)).toBe('morehi\n');
  });

  it('editing /etc/hosts as deploy fails to save and leaves it unchanged', async () => {
    const l = await lab({ user: 'deploy' });
    const before = l.m.fs.readFile('/etc/hosts', root);
    await run(l, 'nano /etc/hosts', ['x', CTRL_O, ENTER, CTRL_X, 'n']);
    expect(l.m.fs.readFile('/etc/hosts', root)).toBe(before);
  });

  it('shows unwritable, new file, directory and permission messages at open', async () => {
    const l = await lab({ user: 'deploy' });
    await run(l, 'nano /etc/hosts', [CTRL_X]);
    expect(l.tty.screen!.lines[21]).toContain("[ File '/etc/hosts' is unwritable ]");
    await run(l, 'nano /tmp/fresh', [CTRL_X]);
    expect(l.tty.screen!.lines[21]).toContain('[ New File ]');
    await run(l, 'nano /etc', [CTRL_X]);
    expect(l.tty.screen!.lines[21]).toContain('[ "/etc" is a directory ]');
    await run(l, 'nano /etc/shadow', [CTRL_X]);
    expect(l.tty.screen!.lines[21]).toContain('[ Error reading /etc/shadow: Permission denied ]');
  });

  it('saving into a missing directory reports the error and stays open', async () => {
    const l = await lab();
    await run(l, 'nano /nope/y', ['a', CTRL_O, ENTER, CTRL_X, 'n']);
    expect(l.m.fs.exists('/nope')).toBe(false);
    expect(l.tty.frames.some((f) => f[21].includes('[ Error writing /nope/y: No such file or directory ]'))).toBe(true);
    expect(l.tty.screen!.lines[21]).toBe('Save modified buffer?');
  });

  it('sudo nano edits as root', async () => {
    const r2 = await lab();
    await run(r2, 'sudo nano /etc/hostname', ['x', CTRL_O, ENTER, CTRL_X]);
    expect(r2.m.fs.readFile('/etc/hostname', root).startsWith('x')).toBe(true);
    expect(r2.m.fs.stat('/etc/hostname').mode).toBe(0o644);
  });

  it('edits sshd_config and keeps the rest of the file', async () => {
    const l = await lab();
    const orig = l.m.fs.readFile('/etc/ssh/sshd_config', root);
    await run(l, 'nano /etc/ssh/sshd_config', [CTRL_W, 'PermitRootLogin', ENTER, '\x1b[F', ' no', CTRL_O, ENTER, CTRL_X]);
    const now = l.m.fs.readFile('/etc/ssh/sshd_config', root);
    expect(now).not.toBe(orig);
    expect(now.split('\n').length).toBe(orig.split('\n').length);
    expect(now).toMatch(/PermitRootLogin.* no\n/);
  });

  it('editor is an alias for nano; sudoedit is registered', async () => {
    const l = await lab();
    await run(l, 'editor /tmp/e', ['z', CTRL_O, ENTER, CTRL_X]);
    expect(l.m.fs.readFile('/tmp/e', root)).toBe('z\n');
    expect((await l.run('which editor sudoedit')).out).toBe('/usr/bin/editor\n/usr/bin/sudoedit\n');
  });

  it('visudo edits a temp copy and installs a valid result', async () => {
    const l = await lab();
    const r = await run(l, 'visudo', ['# edited by test', ENTER, CTRL_O, ENTER, CTRL_X]);
    expect(r.exit).toBe(0);
    expect(l.m.fs.readFile('/etc/sudoers', root).startsWith('# edited by test\n')).toBe(true);
    expect(l.m.fs.exists('/etc/sudoers.tmp')).toBe(false);
  });

  it('visudo on a syntax error asks What now? and x discards', async () => {
    const l = await lab();
    const before = l.m.fs.readFile('/etc/sudoers', root);
    l.tty.inputs.push('x');
    const r = await run(l, 'visudo', ['garbage line', ENTER, CTRL_X, 'y', ENTER]);
    expect(r.out).toContain('syntax error near line 1 <<<');
    expect(r.out).toContain('What now? ');
    expect(l.m.fs.readFile('/etc/sudoers', root)).toBe(before);
    expect(l.m.fs.exists('/etc/sudoers.tmp')).toBe(false);
    expect(r.exit).toBe(1);
  });
});

describe('nano fix round 1', () => {
  async function run(l: Awaited<ReturnType<typeof lab>>, line: string, keys: string[], inputs: string[] = []) {
    for (const c of keys) l.tty.keys.push(...mapKeys(c));
    return l.run(line, inputs);
  }

  it('--version, -V and --help work without notes', async () => {
    const l = await lab();
    const want = ' GNU nano, version 7.2\n (C) 1999-2011, 2013-2023 Free Software Foundation, Inc.\n (C) 2014-2023 the contributors to nano\n Compiled options: --disable-libmagic --enable-utf8\n';
    expect((await l.run('nano --version')).out).toBe(want);
    expect((await l.run('nano -V')).out).toBe(want);
    const h = await l.run('nano --help');
    expect(h.out.startsWith('Usage: nano [OPTIONS] [[+LINE[,COLUMN]] FILE]...\n')).toBe(true);
    expect(h.out).not.toContain('[lab]');
  });

  it('-T takes its value and sets the tab size; no stray file or note', async () => {
    const l = await lab();
    l.m.fs.writeFile('/tmp/t', '\tx\n', root);
    const r = await run(l, 'nano -T 4 /tmp/t', [CTRL_X]);
    expect(r.out).not.toContain('[lab]');
    expect(l.tty.screen!.lines[1].replace(/\x1b\[[0-9;]*m/g, '')).toBe('    x');
    expect(l.m.fs.exists('/tmp/4')).toBe(false);
  });

  it('shows a welcome message without a file and only-occurrence on a single match', async () => {
    const d = mk({ path: null });
    expect(d.text()[21]).toContain('[ Welcome to nano.  For basic help, type Ctrl+G. ]');
    const e = mk({ content: 'alpha\nbeta\n' });
    await e.press(CTRL_W, 'beta', ENTER);
    expect(e.text()[21]).toContain('[ This is the only occurrence ]');
  });

  it('control characters show as ^A and take two columns', async () => {
    const d = mk({ content: '\x01b\n' });
    expect(d.text()[1]).toBe('^Ab');
    await d.press('\x1b[C');
    expect(d.last().cursor).toEqual({ row: 1, col: 2 });
  });

  it('astral characters are never split by the cursor', async () => {
    const d = mk({ content: '\u{1F600}b\n' });
    await d.press('\x1b[C', 'x');
    await d.press(CTRL_O, ENTER);
    expect(d.saves[0][1]).toBe('\u{1F600}xb\n');
    await d.press('\x1b[D', '\x1b[D', '\x1b[D', '\x7f');
    await d.press(CTRL_O, ENTER);
    expect(d.saves[1][1]).toBe('\u{1F600}xb\n');
  });

  it('sudo nano on a new file uses root umask 022', async () => {
    const l = await lab();
    await l.run('adduser deploy', ['pw', 'pw', '', '', '', '', '', 'Y']);
    await l.run('usermod -aG sudo deploy');
    await l.run('su - deploy');
    await run(l, 'sudo nano /tmp/sn', ['x', CTRL_O, ENTER, CTRL_X], ['pw']);
    expect(l.m.fs.stat('/tmp/sn').mode).toBe(0o644);
    expect(l.m.fs.stat('/tmp/sn').uid).toBe(0);
  });
});

describe('sudoedit', () => {
  async function setup() {
    const l = await lab();
    await l.run('adduser deploy', ['pw', 'pw', '', '', '', '', '', 'Y']);
    await l.run('usermod -aG sudo deploy');
    await l.run('su - deploy');
    return l;
  }
  const keys = (l: Awaited<ReturnType<typeof lab>>, ...cs: string[]) => { for (const c of cs) l.tty.keys.push(...mapKeys(c)); };

  it('edits a temp copy owned by the user and writes back as root keeping mode and owner', async () => {
    const l = await setup();
    l.m.fs.chmod('/etc/hostname', 0o640, root);
    keys(l, 'new-', CTRL_O, ENTER, CTRL_X);
    const r = await l.run('sudoedit /etc/hostname', ['pw']);
    expect(r.exit).toBe(0);
    expect(l.m.fs.readFile('/etc/hostname', root).startsWith('new-')).toBe(true);
    const st = l.m.fs.stat('/etc/hostname');
    expect([st.uid, st.mode]).toEqual([0, 0o640]);
    expect(l.m.fs.readdir('/var/tmp', root).filter((n) => n.startsWith('hostname.'))).toEqual([]);
    // the editor saw a /var/tmp copy
    expect(l.tty.frames[0][0]).toMatch(/\/var\/tmp\/hostname\.[A-Za-z0-9]{6}/);
  });

  it('says unchanged when nothing was modified and removes the temp', async () => {
    const l = await setup();
    keys(l, CTRL_X);
    const r = await l.run('sudoedit /etc/hostname', ['pw']);
    expect(r.out).toContain('sudoedit: /etc/hostname unchanged\n');
    expect(l.m.fs.readdir('/var/tmp', root).filter((n) => n.startsWith('hostname.'))).toEqual([]);
  });

  it('works through sudo -e and refuses a user-writable directory', async () => {
    const l = await setup();
    keys(l, CTRL_X);
    expect((await l.run('sudo -e /etc/hostname', ['pw'])).out).toContain('sudoedit: /etc/hostname unchanged');
    const r = await l.run('sudoedit /tmp/x');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('sudoedit: /tmp: editing files in a writable directory is not permitted\n');
    expect(l.m.fs.exists('/tmp/x')).toBe(false);
  });

  it('respects sudoers: a user without sudo is refused', async () => {
    const l = await lab();
    await l.run('adduser bob', ['pw', 'pw', '', '', '', '', '', 'Y']);
    await l.run('su - bob');
    const r = await l.run('sudoedit /etc/hostname', ['pw']);
    expect(r.exit).toBe(1);
    expect(r.out).toContain('bob is not in the sudoers file.');
  });
});
