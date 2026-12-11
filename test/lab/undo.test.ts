import { describe, it, expect } from 'vitest';
import { lab, LAB_START } from '../helpers/lab';
import { UndoStack } from '../../src/lab/core/undo';
import { Shell } from '../../src/lab/shell/exec';
import { getUser } from '../../src/lab/core/users';
import { UI } from '../../src/lab/ui/texts';
import { LineEditor } from '../../src/lab/tty/line-editor';

const now = () => LAB_START;

/** Undo the way the page does: a restored machine and a new shell on it. */
function undo(stack: UndoStack, l: Awaited<ReturnType<typeof lab>>) {
  const r = stack.pop(now, l.m.s.session.history);
  if (!r) return null;
  const sh = new Shell(r.m, l.tty);
  r.restoreShell(sh);
  return { ...r, sh };
}

describe('undo snapshots', () => {
  it('brings files, users and the cwd back as they were before the command', async () => {
    const l = await lab();
    const stack = new UndoStack();
    await l.run('mkdir /root/app && cd /root/app');
    stack.push('touch a.txt; adduser --disabled-password --gecos "" ali; cd /tmp', l.m, l.sh);
    await l.run('touch a.txt; adduser --disabled-password --gecos "" ali; cd /tmp');
    expect(l.m.fs.exists('/root/app/a.txt')).toBe(true);
    expect(getUser(l.m.fs, 'ali')).toBeTruthy();
    const u = undo(stack, l)!;
    expect(u.line).toBe('touch a.txt; adduser --disabled-password --gecos "" ali; cd /tmp');
    expect(u.m.fs.exists('/root/app/a.txt')).toBe(false);
    expect(u.m.fs.exists('/root/app')).toBe(true);
    expect(getUser(u.m.fs, 'ali')).toBeFalsy();
    expect(u.sh.cwd()).toBe('/root/app');
    expect(u.sh.currentUser()).toBe('root');
    expect(u.m).not.toBe(l.m);
  });

  it('keeps shell variables and aliases of the moment, and the command history of now', async () => {
    const l = await lab();
    const stack = new UndoStack();
    await l.run('X=42; alias ll2="ls -l"');
    stack.push('X=7', l.m, l.sh);
    await l.run('X=7');
    const history = l.m.s.session.history;
    const u = undo(stack, l)!;
    expect(u.m.s.session.history).toBe(history); // the editor's array: up-arrow still finds the undone command
    expect(history).toContain('X=7');
    expect(u.sh.top.vars.X).toBe('42');
    expect(u.sh.top.aliases.get('ll2')).toBe('ls -l');
  });

  it('undoes one command per pop, newest first, at most 10 back', async () => {
    const l = await lab();
    const stack = new UndoStack();
    for (let i = 1; i <= 12; i++) { stack.push(`touch /root/f${i}`, l.m, l.sh); await l.run(`touch /root/f${i}`); }
    expect(stack.size).toBe(10);
    expect(stack.peek()).toBe('touch /root/f12');
    let u = undo(stack, l)!;
    expect(u.m.fs.exists('/root/f12')).toBe(false);
    expect(u.m.fs.exists('/root/f11')).toBe(true);
    expect(stack.size).toBe(9);
    for (let i = 0; i < 8; i++) u = undo(stack, l)!;
    expect(u.line).toBe('touch /root/f4');
    expect(u.m.fs.exists('/root/f3')).toBe(true);
    expect(undo(stack, l)!.line).toBe('touch /root/f3'); // the 10th and oldest kept
    expect(undo(stack, l)).toBeNull();
    expect(stack.size).toBe(0);
  });

  it('drops the oldest snapshots past the memory budget, keeping the newest', async () => {
    const l = await lab();
    const one = l.m.snapshot().length;
    const stack = new UndoStack(10, one * 2.5);
    for (let i = 0; i < 5; i++) stack.push(`echo ${i}`, l.m, l.sh);
    expect(stack.size).toBe(2);
    expect(stack.peek()).toBe('echo 4');
    const tiny = new UndoStack(10, 10);
    tiny.push('ls', l.m, l.sh);
    expect(tiny.size).toBe(1);
  });

  it('is only possible in the login shell, not inside su or a container shell', async () => {
    const l = await lab();
    expect(l.sh.atTopLevel).toBe(true);
    await l.run('adduser --disabled-password --gecos "" ali');
    await l.run('su - ali');
    expect(l.sh.atTopLevel).toBe(false);
    await l.run('exit');
    expect(l.sh.atTopLevel).toBe(true);
  });

  it('has a bilingual button label and terminal note', () => {
    for (const lang of ['en', 'ar'] as const) {
      expect(UI[lang].undo.length).toBeGreaterThan(3);
      expect(UI[lang].undoLabel.length).toBeGreaterThan(10);
      expect(UI[lang].undoNote('ls -la')).toContain('ls -la');
      expect(UI[lang].undoNote('ls')).toMatch(/^↶ /);
    }
    expect(/[؀-ۿ]/.test(UI.ar.undoLabel)).toBe(true);
    for (const lang of ['en', 'ar'] as const) expect(UI[lang].undoLabel.startsWith(UI[lang].undo)).toBe(true); // label in name
    expect(UI.en.undoNote('ls')).toBe('↶ Undid: ls');
  });
});

describe('line editor: the Undo button ends the shell prompt quietly', () => {
  it('atPrompt is true only at a shell prompt, and abort() resolves it as Ctrl+C without echo', async () => {
    let out = '';
    const ed = new LineEditor((s) => { out += s; }, { history: [], complete: async () => [] });
    expect(ed.atPrompt).toBe(false);
    const pw = ed.read('Password: ', true);
    expect(ed.atPrompt).toBe(false);
    ed.feed('x\r');
    await pw;
    const p = ed.read('$ ');
    ed.feed('ls -l');
    expect(ed.atPrompt).toBe(true);
    out = '';
    ed.abort();
    expect(await p).toBeNull();
    expect(ed.lastEnd).toBe('intr');
    expect(out).not.toContain('^C');
    expect(ed.atPrompt).toBe(false);
    ed.abort(); // nothing to end: no error
  });
});
