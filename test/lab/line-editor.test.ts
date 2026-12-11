import { describe, it, expect } from 'vitest';
import { LineEditor, wordStart, formatColumns, flattenHistory } from '../../src/lab/tty/line-editor';
import { readCommand } from '../../src/lab/tty/read-command';
import { loginDate, lastLoginLine } from '../../src/lab/tty/login';
import { makeCompleter } from '../../src/lab/tty/complete';
import { lab } from '../helpers/lab';
import { mapKeys } from '../../src/lab/tty/keys';

const mk = (o: { history?: string[]; cands?: string[] } = {}) => {
  const w = { out: '' };
  const intr = { n: 0 };
  const ed = new LineEditor((s) => { w.out += s; }, {
    history: o.history ?? [],
    complete: async () => o.cands ?? [],
    onInterrupt: () => { intr.n++; },
  });
  return { ed, w, intr };
};
const tick = () => new Promise((r) => setTimeout(r, 0));

describe('LineEditor', () => {
  it('resolves a typed line on Enter and echoes it', async () => {
    const { ed, w } = mk();
    const p = ed.read('$ ');
    ed.feed('ls\r');
    expect(await p).toBe('ls');
    expect(w.out).toBe('$ ls\r\n');
  });

  it('queues the rest of a multi-line paste for following reads', async () => {
    const { ed } = mk();
    const p1 = ed.read('$ ');
    ed.feed('a\rb\rc');
    expect(await p1).toBe('a');
    expect(await ed.read('$ ')).toBe('b');
    const p3 = ed.read('$ ');
    ed.feed('\r');
    expect(await p3).toBe('c');
  });

  it('feeds a paste into a secret prompt and a Y/n prompt first', async () => {
    const { ed, w } = mk();
    ed.feed('sudo x\rhunter2\ry\r');
    expect(await ed.read('$ ')).toBe('sudo x');
    w.out = '';
    expect(await ed.read('Password: ', true)).toBe('hunter2');
    expect(w.out).not.toContain('hunter2');
    expect(await ed.read('Continue? [Y/n] ')).toBe('y');
  });

  it('handles bracketed paste markers and \\r\\n', async () => {
    const { ed } = mk();
    ed.feed('\x1b[200~echo a\r\necho b\x1b[201~\r');
    expect(await ed.read('$ ')).toBe('echo a');
    expect(await ed.read('$ ')).toBe('echo b');
  });

  it('secret read writes no characters', async () => {
    const { ed, w } = mk();
    const p = ed.read('Password: ', true);
    ed.feed('abc\x7fd\r');
    expect(await p).toBe('abd');
    expect(w.out).toBe('Password: \r\n');
  });

  it('echoNewline false stays on the line', async () => {
    const { ed, w } = mk();
    const p = ed.read('P: ', true, false);
    ed.feed('x\r');
    await p;
    expect(w.out).toBe('P: ');
  });

  it('recalls history with up/down', async () => {
    const { ed } = mk({ history: ['one', 'two'] });
    const p = ed.read('$ ');
    ed.feed('dr\x1b[A\x1b[A\x1b[B');
    ed.feed('\r');
    expect(await p).toBe('two');
    const p2 = ed.read('$ ');
    ed.feed('\x1b[A\x1b[B\r');
    expect(await p2).toBe('');
  });

  it('edits: backspace, delete, arrows, home/end, ctrl keys', async () => {
    const { ed } = mk();
    let p = ed.read('$ ');
    ed.feed('hello\x1b[D\x1b[D\x7f\r');
    expect(await p).toBe('helo');
    p = ed.read('$ ');
    ed.feed('abc\x01X\x05Y\r');
    expect(await p).toBe('XabcY');
    p = ed.read('$ ');
    ed.feed('abc def\x17\r');
    expect(await p).toBe('abc ');
    p = ed.read('$ ');
    ed.feed('abcdef\x1b[D\x1b[D\x0b\r');
    expect(await p).toBe('abcd');
    p = ed.read('$ ');
    ed.feed('abcdef\x1b[D\x1b[D\x15\r');
    expect(await p).toBe('ef');
    p = ed.read('$ ');
    ed.feed('abc\x1b[D\x1b[3~\r');
    expect(await p).toBe('ab');
  });

  it('Ctrl+C prints ^C and resolves null; Ctrl+D only on empty line', async () => {
    const { ed, w } = mk();
    let p = ed.read('$ ');
    ed.feed('abc\x03');
    expect(await p).toBeNull();
    expect(ed.lastEnd).toBe('intr');
    expect(w.out).toContain('^C');
    p = ed.read('$ ');
    ed.feed('ab\x04\x1b[D\x04\r');
    expect(await p).toBe('a');
    p = ed.read('$ ');
    ed.feed('\x04');
    expect(await p).toBeNull();
    expect(ed.lastEnd).toBe('eof');
  });

  it('Ctrl+C with no read active interrupts and drops typed-ahead input', async () => {
    const { ed, w, intr } = mk();
    ed.feed('typed ahead');
    ed.feed('\x03');
    expect(intr.n).toBe(1);
    expect(w.out).toBe('^C\r\n');
    const p = ed.read('$ ');
    ed.feed('\r');
    expect(await p).toBe('');
  });

  it('Tab completes a single match, with a trailing space (none for directories)', async () => {
    let { ed } = mk({ cands: ['nginx'] });
    let p = ed.read('$ ');
    ed.feed('ngi\t');
    await tick();
    ed.feed('\r');
    expect(await p).toBe('nginx ');
    ({ ed } = mk({ cands: ['/etc/'] }));
    p = ed.read('$ ');
    ed.feed('/e\t');
    await tick();
    ed.feed('\r');
    expect(await p).toBe('/etc/');
  });

  it('Tab with several matches completes the common prefix, double Tab lists them', async () => {
    const { ed, w } = mk({ cands: ['nginx', 'nginx.conf'] });
    const p = ed.read('$ ');
    ed.feed('ngi\t');
    await tick();
    ed.feed('\t');
    await tick();
    expect(w.out).toContain('nginx       nginx.conf');
    expect(w.out.endsWith('$ nginx')).toBe(true);
    ed.feed('\r');
    expect(await p).toBe('nginx');
  });

  it('wordStart and formatColumns', () => {
    expect(wordStart('cat /etc/ho', 11)).toBe(4);
    expect(wordStart('cat a\\ b', 8)).toBe(4);
    expect(wordStart('', 0)).toBe(0);
    expect(formatColumns(['a', 'b', 'c'], 80)).toBe('a  b  c');
    expect(formatColumns(['aaaa', 'bbbb', 'cccc'], 12)).toBe('aaaa  cccc\r\nbbbb');
  });
});

describe('mapKeys', () => {
  it('maps printable, shift and control characters', () => {
    expect(mapKeys('aB')).toEqual([
      { key: 'a', ctrl: false, alt: false, shift: false },
      { key: 'B', ctrl: false, alt: false, shift: true },
    ]);
    expect(mapKeys('\x01')).toEqual([{ key: 'a', ctrl: true, alt: false, shift: false }]);
    expect(mapKeys('\x1b')[0].key).toBe('Escape');
    expect(mapKeys('\r\n\t\x7f').map((k) => k.key)).toEqual(['Enter', 'Tab', 'Backspace']);
  });
  it('maps arrows, navigation and modifiers', () => {
    expect(mapKeys('\x1b[A\x1b[B\x1b[C\x1b[D\x1bOH\x1b[F').map((k) => k.key)).toEqual(['ArrowUp', 'ArrowDown', 'ArrowRight', 'ArrowLeft', 'Home', 'End']);
    expect(mapKeys('\x1b[3~\x1b[5~\x1b[6~\x1b[2~').map((k) => k.key)).toEqual(['Delete', 'PageUp', 'PageDown', 'Insert']);
    expect(mapKeys('\x1b[1;5C')[0]).toEqual({ key: 'ArrowRight', ctrl: true, alt: false, shift: false });
    expect(mapKeys('\x1b[1;2A')[0]).toEqual({ key: 'ArrowUp', ctrl: false, alt: false, shift: true });
    expect(mapKeys('\x1b[Z')[0]).toEqual({ key: 'Tab', ctrl: false, alt: false, shift: true });
    expect(mapKeys('\x1bx')[0]).toEqual({ key: 'x', ctrl: false, alt: true, shift: false });
    expect(mapKeys('\x1bOP')[0].key).toBe('F1');
  });
});

describe('readCommand', () => {
  const feeder = (lines: (string | null)[]) => { const prompts: string[] = []; return { prompts, read: async (p: string) => { prompts.push(p); return lines.shift() ?? null; } }; };
  it('returns complete lines directly', async () => {
    const f = feeder(['ls -l']);
    expect(await readCommand(f.read, '$ ')).toBe('ls -l');
  });
  it('continues unclosed quotes and operators with "> "', async () => {
    let f = feeder(['echo "a', 'b"']);
    expect(await readCommand(f.read, '$ ')).toBe('echo "a\nb"');
    expect(f.prompts).toEqual(['$ ', '> ']);
    f = feeder(['ls |', 'wc']);
    expect(await readCommand(f.read, '$ ')).toBe('ls |\nwc');
  });
  it('removes a trailing backslash-newline', async () => {
    const f = feeder(['echo a \\', 'b']);
    expect(await readCommand(f.read, '$ ')).toBe('echo a b');
  });
  it('abandons on Ctrl+C in a continuation', async () => {
    const f = feeder(['echo "a', null]);
    expect(await readCommand(f.read, '$ ')).toBeNull();
  });
});

describe('makeCompleter', () => {
  it('completes builtins/commands for the first word and paths for later ones', async () => {
    const { sh, m } = await lab();
    const rc = { uid: 0, gid: 0, groups: [0] };
    const c = makeCompleter(sh);
    expect(await c('ech', 3)).toContain('echo');
    expect(await c('cd /et', 6)).toEqual(['/etc/']);
    expect(await c('cat /etc/host', 13)).toEqual(['/etc/hostname', '/etc/hosts']);
    m.fs.mkdir('/tmp/my dir', rc);
    m.fs.writeFile('/tmp/.hid', '', rc);
    expect(await c('ls /tmp/my', 10)).toEqual(['/tmp/my\\ dir/']);
    expect(await c('ls /tmp/', 8)).not.toContain('/tmp/.hid');
    expect(await c('ls /tmp/.h', 10)).toEqual(['/tmp/.hid']);
    expect(await c('ls ~/.bas', 9)).toContain('~/.bashrc');
    expect(await c('cat /nope/x', 11)).toEqual([]);
  });
});

describe('paste into the real shell', () => {
  it('runs every pasted line in order, including after a failure', async () => {
    const { sh, tty } = await lab();
    let out = '';
    const ed = new LineEditor((s) => { out += s; }, { history: sh.history(), complete: async () => [] });
    tty.write = (s: string) => { out += s; };
    ed.feed('echo a\rfoo\recho b\r');
    for (let i = 0; i < 3; i++) {
      const line = await readCommand((p) => ed.read(p), '$ ');
      await sh.runLine(line!);
    }
    expect(out.indexOf('\na\n')).toBeLessThan(out.indexOf('foo: command not found'));
    expect(out.indexOf('foo: command not found')).toBeLessThan(out.lastIndexOf('b\n'));
  });
});

// ----- a minimal xterm model: grid, cursor, pending wrap, CSI A/B/C/D/J/K/H -----
class FakeTerm {
  rows: string[][] = [[]];
  r = 0; c = 0; pending = false;
  constructor(public cols: number) {}
  private put(ch: string) {
    if (this.pending) { this.r++; this.c = 0; this.pending = false; }
    while (this.rows.length <= this.r) this.rows.push([]);
    const row = this.rows[this.r];
    while (row.length < this.c) row.push(' ');
    row[this.c] = ch;
    if (this.c === this.cols - 1) this.pending = true; else this.c++;
  }
  write = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '\x1b') {
        const m = /^\x1b\[(\d*)(?:;(\d*))?([A-Za-z])/.exec(s.slice(i))!;
        const n = Number(m[1] || 1);
        i += m[0].length - 1;
        this.pending = false;
        const row = () => this.rows[this.r] ?? (this.rows[this.r] = []);
        if (m[3] === 'A') this.r = Math.max(0, this.r - n);
        else if (m[3] === 'B') { this.r += n; while (this.rows.length <= this.r) this.rows.push([]); }
        else if (m[3] === 'C') this.c = Math.min(this.cols - 1, this.c + n);
        else if (m[3] === 'D') this.c = Math.max(0, this.c - n);
        else if (m[3] === 'K') row().length = Math.min(row().length, this.c);
        else if (m[3] === 'J') { row().length = Math.min(row().length, this.c); this.rows.length = this.r + 1; }
        else if (m[3] === 'H') { this.r = 0; this.c = 0; }
        else if (m[3] === 'm') { /* colour */ }
        else throw new Error('unhandled CSI ' + m[0]);
        if (m[3] === 'J' && s[i - 1] === '2') { /* 2J handled below */ }
      } else if (ch === '\r') { this.c = 0; this.pending = false; }
      else if (ch === '\n') { this.r++; this.pending = false; while (this.rows.length <= this.r) this.rows.push([]); }
      else this.put(ch);
    }
  };
  screen(): string[] { return this.rows.map((r) => r.join('').trimEnd()); }
  cursor() { return this.pending ? { row: this.r, col: this.c + 1 } : { row: this.r, col: this.c }; }
}
const wrapEd = (cols: number, history: string[] = []) => {
  const t = new FakeTerm(cols);
  const colsRef = { cols };
  const ed = new LineEditor(t.write, { history, complete: async () => [], cols: () => colsRef.cols });
  return { t, ed, colsRef };
};
const LONG = 'abcdefghijklmnopqrstuvwxyz0123456789'; // 36 chars; prompt '$ ' = 2, so 38 on width 10 -> 4 rows

describe('wrapped lines (width-aware cursor)', () => {
  it('typing past the margin and exactly to the last column keeps the cursor on the right row', () => {
    const { t, ed } = wrapEd(10);
    void ed.read('$ ');
    ed.feed('12345678'); // 2 + 8 = exactly 10
    expect(t.screen()).toEqual(['$ 12345678', '']);
    expect(t.cursor()).toEqual({ row: 1, col: 0 });
    ed.feed('9');
    expect(t.screen()).toEqual(['$ 12345678', '9']);
    expect(t.cursor()).toEqual({ row: 1, col: 1 });
  });

  it('Backspace and Left across a wrap boundary', () => {
    const { t, ed } = wrapEd(10);
    void ed.read('$ ');
    ed.feed('123456789'); // 11 cols: 2nd row has "9"
    ed.feed('\x7f\x7f'); // delete 9, then 8 -> back on the first row
    expect(t.screen()).toEqual(['$ 1234567']);
    expect(t.cursor()).toEqual({ row: 0, col: 9 });
    ed.feed('ab\x1b[D\x1b[D\x1b[D'); // 'ab' wraps; three lefts cross back
    expect(t.screen()).toEqual(['$ 1234567a', 'b']);
    expect(t.cursor()).toEqual({ row: 0, col: 8 });
  });

  it('Up-arrow recalls a long line after a long line without leftovers', () => {
    const { t, ed } = wrapEd(10, [LONG, 'ls']);
    void ed.read('$ ');
    ed.feed('\x1b[A\x1b[A'); // LONG
    expect(t.screen().join('')).toBe('$ ' + LONG);
    expect(t.cursor()).toEqual({ row: 3, col: 8 });
    ed.feed('\x1b[B'); // 'ls'
    expect(t.screen()).toEqual(['$ ls']);
    expect(t.cursor()).toEqual({ row: 0, col: 4 });
    ed.feed('\x1b[A');
    expect(t.screen().join('')).toBe('$ ' + LONG);
  });

  it('Ctrl+A, Ctrl+U and mid-line insert on a wrapped line', () => {
    const { t, ed } = wrapEd(10);
    void ed.read('$ ');
    ed.feed(LONG);
    ed.feed('\x01');
    expect(t.cursor()).toEqual({ row: 0, col: 2 });
    ed.feed('X');
    expect(t.screen().join('')).toBe('$ X' + LONG);
    expect(t.cursor()).toEqual({ row: 0, col: 3 });
    ed.feed('\x05');
    expect(t.cursor()).toEqual({ row: 3, col: 9 });
    ed.feed('\x15');
    expect(t.screen()).toEqual(['$']);
    expect(t.cursor()).toEqual({ row: 0, col: 2 });
  });

  it('Enter at the end of a line that ends exactly on the last column adds no blank row', async () => {
    const { t, ed } = wrapEd(10);
    const p = ed.read('$ ');
    ed.feed('12345678\r');
    expect(await p).toBe('12345678');
    expect(t.screen()).toEqual(['$ 12345678', '']);
    expect(t.cursor()).toEqual({ row: 1, col: 0 });
  });

  it('uses the new width after a resize between reads', async () => {
    const { t, ed, colsRef } = wrapEd(10);
    let p = ed.read('$ ');
    ed.feed('ab\r');
    await p;
    colsRef.cols = 6;
    t.cols = 6;
    p = ed.read('$ ');
    ed.feed('abcdef');
    expect(t.screen().slice(-2)).toEqual(['$ abcd', 'ef']);
    ed.feed('\x7f\x7f\x7f');
    expect(t.screen().slice(-1)).toEqual(['$ abc']);
    expect(t.cursor().col).toBe(5);
  });

  it('multi-line history entries recall as one line (cmdhist), quoted newlines kept and tracked', () => {
    expect(flattenHistory('echo a\necho b')).toBe('echo a; echo b');
    expect(flattenHistory('ls |\nwc')).toBe('ls | wc');
    expect(flattenHistory('a &&\nb')).toBe('a && b');
    expect(flattenHistory('echo "x\ny"\nls')).toBe('echo "x\ny"; ls');
    const { t, ed } = wrapEd(20, ['echo "x\ny"; ls', 'a\nb']);
    void ed.read('$ ');
    ed.feed('\x1b[A');
    expect(t.screen()).toEqual(['$ a; b']);
    ed.feed('\x1b[A');
    expect(t.screen()).toEqual(['$ echo "x', 'y"; ls']);
    expect(t.cursor()).toEqual({ row: 1, col: 6 });
    ed.feed('\x01');
    expect(t.cursor()).toEqual({ row: 0, col: 2 });
  });
});

describe('plain and secret prompts', () => {
  it('secret mode ignores history and Tab (no completer call)', async () => {
    let called = 0;
    const w = { out: '' };
    const ed = new LineEditor((s) => { w.out += s; }, { history: ['hunter2-old'], complete: async () => { called++; return ['abc', 'abd']; } });
    const p = ed.read('Password: ', true);
    for (const k of ['x', '\x1b[A', '\t', '\t', '\x1b[B', 'z', '\r']) ed.feed(k);
    await tick();
    expect(await p).toBe('xz');
    expect(called).toBe(0);
    expect(w.out).toBe('Password: \r\n');
  });

  it('plain prompts (read, Y/n) get no history or completion', async () => {
    let called = 0;
    const ed = new LineEditor(() => {}, { history: ['rm -rf x'], complete: async () => { called++; return ['yes']; } });
    const p = ed.read('Continue? [Y/n] ', false, true, true);
    for (const k of ['\x1b[A', '\t']) ed.feed(k);
    await tick();
    ed.feed('\r');
    expect(await p).toBe('');
    expect(called).toBe(0);
  });
});

describe('Ctrl+D in a continuation', () => {
  it('prints the unexpected-EOF error with the open quote and returns to the prompt', async () => {
    let out = '';
    const lines: (string | null)[] = ['echo "abc', null];
    const r = await readCommand(async () => lines.shift() ?? null, '$ ', { eof: () => true, write: (s) => { out += s; }, fmt: (d) => '-bash: ' + d });
    expect(r).toBe('');
    expect(out).toBe('-bash: unexpected EOF while looking for matching `"\'\n');
  });
  it('uses the syntax error text when no quote is open', async () => {
    let out = '';
    const lines: (string | null)[] = ['ls |', null];
    await readCommand(async () => lines.shift() ?? null, '$ ', { eof: () => true, write: (s) => { out += s; }, fmt: (d) => '-bash: ' + d });
    expect(out).toBe('-bash: syntax error: unexpected end of file\n');
  });
});

describe('login line', () => {
  it('pads the day, shows the previous session and records this one', () => {
    expect(loginDate(Date.UTC(2026, 10, 3, 9, 5, 7))).toBe('Tue Nov  3 09:05:07 2026');
    expect(loginDate(Date.UTC(2026, 10, 30, 10, 2, 11))).toBe('Mon Nov 30 10:02:11 2026');
    const s: { lastLogin?: number } = {};
    expect(lastLoginLine(s, 1000)).toBeNull();
    expect(s.lastLogin).toBe(1000);
    expect(lastLoginLine(s, Date.UTC(2026, 10, 30))).toBe(`Last login: ${loginDate(1000)} from 198.51.100.7`);
  });
});
