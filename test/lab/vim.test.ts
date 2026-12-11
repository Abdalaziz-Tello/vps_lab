import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { drive } from '../helpers/app';
import { Vim } from '../../src/lab/apps/vim';
import { mapKeys } from '../../src/lab/tty/keys';

const root = { uid: 0, gid: 0, groups: [0] };
const ESC = '\x1b', ENTER = '\r';

function mk(o: Partial<ConstructorParameters<typeof Vim>[0]> & { size?: { cols?: number; rows?: number } } = {}) {
  const saves: [string, string][] = [];
  const { size, ...rest } = o;
  const vim = new Vim({ path: '/tmp/a', content: '', exists: true, save: (p, d) => { saves.push([p, d]); return null; }, ...rest });
  return { saves, ...drive(vim, size) };
}
const bottom = (d: ReturnType<typeof mk>) => d.text()[23];

describe('vim basics', () => {
  it('shows the file summary, filler rows and ruler', () => {
    const d = mk({ content: 'a\nb\nc\n' });
    expect(d.text()[0]).toBe('a');
    expect(d.text()[3]).toBe('~');
    expect(d.last().lines.length).toBe(24);
  });

  it('opening reports lines and bytes; new file says [New]', () => {
    expect(bottom(mk({ content: 'hello\nworld\nx\n' }))).toMatch(/^"\/tmp\/a" 3L, 14B +1,1 +All$/);
    expect(bottom(mk({ exists: false }))).toMatch(/^"\/tmp\/a" \[New\] +0,0-1 +All$/);
  });

  it('i, typing and Esc, then :wq writes hello with a newline', async () => {
    const d = mk();
    await d.press('i');
    expect(bottom(d)).toMatch(/^-- INSERT -- {2,}0,0-1 +All$/);
    await d.press('hello');
    await d.press(ESC);
    expect(bottom(d)).not.toContain('INSERT');
    await d.press(':wq', ENTER);
    expect(d.saves).toEqual([['/tmp/a', 'hello\n']]);
    expect(d.isDone()).toBe(true);
  });

  it(':q on a modified buffer gives E37, :q! discards', async () => {
    const d = mk();
    await d.press('ihello', ESC);
    await d.press(':q', ENTER);
    expect(bottom(d)).toContain('E37: No write since last change (add ! to override)');
    expect(d.isDone()).toBe(false);
    await d.press(':q!', ENTER);
    expect(d.isDone()).toBe(true);
    expect(d.saves.length).toBe(0);
  });

  it(':q on an unmodified buffer quits', async () => {
    const d = mk({ content: 'a\n' });
    await d.press(':q', ENTER);
    expect(d.isDone()).toBe(true);
  });

  it(':w reports and keeps editing; message shows lines and bytes', async () => {
    const d = mk({ content: 'a\nb\n' });
    await d.press('dd', ':w', ENTER);
    expect(bottom(d)).toMatch(/^"\/tmp\/a" 1L, 2B written/);
    expect(d.saves).toEqual([['/tmp/a', 'b\n']]);
    await d.press(':q', ENTER);
    expect(d.isDone()).toBe(true);
  });

  it(':w error gives E212 and :wq stays open', async () => {
    const d = mk({ path: '/etc/hosts', content: 'x\n', save: () => 'Permission denied' });
    await d.press('x', ':w', ENTER);
    expect(bottom(d)).toContain(`"/etc/hosts" E212: Can't open file for writing`);
    await d.press(':wq', ENTER);
    expect(d.isDone()).toBe(false);
  });

  it('ZZ saves and quits only when modified', async () => {
    const d = mk({ content: 'a\n' });
    await d.press('x', 'Z', 'Z');
    expect(d.saves).toEqual([['/tmp/a', '\n']]);
    expect(d.isDone()).toBe(true);
    const e = mk({ content: 'a\n' });
    await e.press('Z', 'Z');
    expect(e.saves.length).toBe(0);
    expect(e.isDone()).toBe(true);
  });

  it(':x writes and quits', async () => {
    const d = mk();
    await d.press('iq', ESC, ':x', ENTER);
    expect(d.saves).toEqual([['/tmp/a', 'q\n']]);
    expect(d.isDone()).toBe(true);
  });

  it('unknown ex command', async () => {
    const d = mk();
    await d.press(':foo', ENTER);
    expect(bottom(d)).toContain('E492: Not an editor command: foo');
  });

  it(':w !sudo tee % gives a lab note', async () => {
    const d = mk();
    await d.press('ix', ESC, ':w !sudo tee %', ENTER);
    expect(bottom(d)).toContain('[lab]');
    expect(d.saves.length).toBe(0);
  });

  it('keeps a missing trailing newline (noeol)', async () => {
    const d = mk({ content: 'abc' });
    expect(bottom(d)).toContain('[noeol]');
    await d.press('x', ':w', ENTER);
    expect(d.saves[0][1]).toBe('bc');
  });
});

describe('vim editing', () => {
  it('o, O, A, a, I', async () => {
    const d = mk({ content: 'b\n' });
    await d.press('Oa', ESC, 'oc', ESC, 'Ad', ESC, 'I>', ESC, ':w', ENTER);
    expect(d.saves[0][1]).toBe('a\n>cd\nb\n');
  });

  it('h j k l and arrows move', async () => {
    const d = mk({ content: 'abc\ndef\n' });
    await d.press('l', 'j', 'x');
    await d.press('\x1b[D', '\x1b[A', 'x');
    await d.press(':w', ENTER);
    expect(d.saves[0][1]).toBe('bc\ndf\n');
  });

  it('arrow keys work in insert mode', async () => {
    const d = mk({ content: 'ac\n' });
    await d.press('a', '\x1b[D'.slice(0), 'b');
    await d.press(ESC, ':w', ENTER);
    expect(d.saves[0][1]).toBe('bac\n');
  });

  it('x, dd, yy, p, P, u and Ctrl+R', async () => {
    const d = mk({ content: 'one\ntwo\nthree\n' });
    await d.press('dd', 'p');
    await d.press(':w', ENTER);
    expect(d.saves.pop()![1]).toBe('two\none\nthree\n');
    await d.press('u');
    await d.press(':w', ENTER);
    expect(d.saves.pop()![1]).toBe('two\nthree\n');
    await d.press('\x12');
    await d.press('G', 'yy', 'P', ':w', ENTER);
    expect(d.saves.pop()![1]).toBe('two\none\nthree\nthree\n');
  });

  it('counts: 2dd and 3x', async () => {
    const d = mk({ content: 'a\nb\nc\nabcdef\n' });
    await d.press('2dd', 'j', '3x', ':w', ENTER);
    expect(d.saves[0][1]).toBe('c\ndef\n');
  });

  it('gg and G jump', async () => {
    const d = mk({ content: 'a\nb\nc\n' });
    await d.press('G', 'x', 'g', 'g', 'x', ':w', ENTER);
    expect(d.saves[0][1]).toBe('\nb\n\n');
  });

  it('/ search moves the cursor, n repeats, missing gives E486', async () => {
    const d = mk({ content: 'foo\nbar\nfoo2\n' });
    await d.press('/foo', ENTER);
    expect(d.last().cursor.row).toBe(2);
    await d.press('n');
    expect(d.last().cursor.row).toBe(0);
    await d.press('/zzz', ENTER);
    expect(bottom(d)).toContain('E486: Pattern not found: zzz');
  });

  it(':N goes to a line; :%s substitutes', async () => {
    const d = mk({ content: 'a a\nb\na\n' });
    await d.press(':3', ENTER);
    expect(d.last().cursor.row).toBe(2);
    await d.press(':%s/a/z/g', ENTER);
    expect(bottom(d)).toContain('3 substitutions on 2 lines');
    await d.press(':w', ENTER);
    expect(d.saves[0][1]).toBe('z z\nb\nz\n');
  });

  it(':set nu shows line numbers', async () => {
    const d = mk({ content: 'a\n' });
    await d.press(':set nu', ENTER);
    expect(d.text()[0]).toBe('  1 a');
  });

  it('Backspace at line start joins in insert mode; Enter splits', async () => {
    const d = mk({ content: 'ab\ncd\n' });
    await d.press('j', 'i', '\x7f', ESC, ':w', ENTER);
    expect(d.saves.pop()![1]).toBe('abcd\n');
    await d.press('a', ENTER, ESC, ':w', ENTER);
    expect(d.saves.pop()![1]).toBe('ab\ncd\n');
  });

  it('batches a big paste into one redraw', async () => {
    const d = mk();
    await d.press('i');
    const n = d.frames.length;
    await d.press('y'.repeat(3000));
    expect(d.frames.length - n).toBe(1);
  });

  it('wraps long lines', () => {
    const d = mk({ content: 'x'.repeat(100) + '\ny\n' });
    expect(d.text()[0].length).toBe(80);
    expect(d.text()[1]).toBe('x'.repeat(20));
    expect(d.text()[2]).toBe('y');
  });
});

describe('vim command', () => {
  async function run(l: Awaited<ReturnType<typeof lab>>, line: string, keys: string[]) {
    for (const c of keys) l.tty.keys.push(...mapKeys(c));
    return l.run(line);
  }

  it('creates a file through the shell and applies umask', async () => {
    const l = await lab();
    await run(l, 'vim /tmp/v', ['ihello', ESC, ':wq' + ENTER]);
    expect(l.m.fs.readFile('/tmp/v', root)).toBe('hello\n');
    expect(l.m.fs.stat('/tmp/v').mode).toBe(0o644);
    await run(l, 'vi /tmp/v', ['Aworld', ESC, ':x' + ENTER]);
    expect(l.m.fs.readFile('/tmp/v', root)).toBe('helloworld\n');
  });

  it('an unwritable file opens [readonly]; :w gives E45 and :w! gives E212', async () => {
    const l = await lab({ user: 'deploy' });
    const before = l.m.fs.readFile('/etc/hosts', root);
    await run(l, 'vim /etc/hosts', ['x', ':w' + ENTER, ':w!' + ENTER, 'ZQ']);
    expect(l.m.fs.readFile('/etc/hosts', root)).toBe(before);
    const fr = l.tty.frames.map((f) => f[23]);
    expect(fr[0]).toMatch(/^"\/etc\/hosts" \[readonly\] 10L, 235B/);
    expect(fr.some((b) => b.startsWith(`E45: 'readonly' option is set (add ! to override)`))).toBe(true);
    expect(fr.some((b) => b.startsWith(`"/etc/hosts" E212: Can't open file for writing`))).toBe(true);
  });

  it(':wq and ZZ on a readonly file give E45 and stay open', () => {
    const d = mk({ path: '/etc/hosts', content: 'a\n', readonly: true });
    return (async () => {
      await d.press('x', ':wq', ENTER);
      expect(bottom(d)).toContain(`E45: 'readonly' option is set (add ! to override)`);
      expect(d.isDone()).toBe(false);
      await d.press('Z', 'Z');
      expect(bottom(d)).toContain('E45');
      expect(d.isDone()).toBe(false);
      expect(d.saves.length).toBe(0);
    })();
  });

  it('view is read-only: :w refuses', async () => {
    const l = await lab();
    await run(l, 'view /etc/hostname', ['x', ':w' + ENTER, 'ZQ']);
    expect(l.tty.frames[0][23]).toMatch(/\[readonly\]/);
    expect(l.tty.screen!.lines[23]).toContain('E45: \'readonly\' option is set (add ! to override)');
  });

  it('redraws on resize', async () => {
    const d = mk({ content: 'a\n' });
    d.screen.rows = 10; d.screen.cols = 40;
    d.app.resize();
    await Promise.resolve();
    expect(d.last().lines.length).toBe(10);
    expect(d.text()[9].length).toBeLessThanOrEqual(40);
  });

  it('unsupported normal keys say so once', async () => {
    const d = mk({ content: 'a\n' });
    await d.press('.');
    expect(bottom(d)).toContain("[lab] '.' is not simulated in this lab");
    await d.press(ESC, '.');
    expect(bottom(d)).not.toContain('[lab]');
  });

  it('control characters take two columns and astral characters stay whole', async () => {
    const d = mk({ content: '\x01b\n' });
    expect(d.text()[0]).toBe('^Ab');
    await d.press('l');
    expect(d.last().cursor).toEqual({ row: 0, col: 2 });
    const e = mk({ content: '\u{1F600}b\n' });
    await e.press('x', ':w', ENTER);
    expect(e.saves[0][1]).toBe('b\n');
    const f = mk({ content: '\u{1F600}b\n' });
    await f.press('l', 'x', ':w', ENTER);
    expect(f.saves[0][1]).toBe('\u{1F600}\n');
  });
});
