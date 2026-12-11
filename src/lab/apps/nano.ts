// GNU nano 7.2 as shipped on Ubuntu 24.04: title bar, body, status line, two shortcut rows.
// No soft wrap: the current line scrolls sideways with `<` / `>` markers; tabs are 8 columns.
import type { FullscreenApp, Key, Screen } from '../types';
import { cells, vcol, xForVcol, stepL, stepR, Redraw } from './text-util';
import type { BufSnap } from './text-util';

export interface NanoOpts {
  path: string | null;
  content: string;
  /** The file exists but the user cannot write it: status `[ File 'x' is unwritable ]`. */
  readonly: boolean;
  /** Write the file; null = ok, else the error text (`Permission denied`). */
  save(path: string, data: string): string | null;
  /** Does another file already exist (asks before overwriting)? */
  exists?(path: string): boolean;
  /** Read a file for ^R: the text, or the error text. */
  read?(path: string): { data: string } | { error: string };
  /** First status message, without the brackets (`New File`, `Error reading x: ...`). */
  message?: string;
  /** `-T N` (default 8). */
  tabsize?: number;
}

const REV = (s: string) => `\x1b[7m${s}\x1b[27m`;

type Item = [string, string];
const MAIN_ROWS: Item[][] = [
  [['^G', 'Help'], ['^O', 'Write Out'], ['^W', 'Where Is'], ['^K', 'Cut'], ['^T', 'Execute'], ['^C', 'Location']],
  [['^X', 'Exit'], ['^R', 'Read File'], ['^\\', 'Replace'], ['^U', 'Paste'], ['^J', 'Justify'], ['^/', 'Go To Line']],
];
const WRITE_ROWS: Item[][] = [
  [['^G', 'Help'], ['M-D', 'DOS Format'], ['M-A', 'Append'], ['M-B', 'Backup File']],
  [['^C', 'Cancel'], ['M-M', 'Mac Format'], ['M-P', 'Prepend'], ['^T', 'Browse']],
];
const SEARCH_ROWS: Item[][] = [
  [['^G', 'Help'], ['M-C', 'Case Sens'], ['M-B', 'Backwards'], ['^R', 'Replace']],
  [['^C', 'Cancel'], ['M-R', 'Regexp'], ['^T', 'Go To Line'], ['^P', 'Older']],
];
const SIMPLE_ROWS: Item[][] = [[['^G', 'Help']], [['^C', 'Cancel']]];
const YN_ROWS: Item[][] = [[[' Y', 'Yes']], [[' N', 'No'], ['^C', 'Cancel']]];
const YNA_ROWS: Item[][] = [[[' Y', 'Yes']], [[' N', 'No'], ['^C', 'Cancel']]];
const HELP_ROWS: Item[][] = [[['^X', 'Exit'], ['^Y', 'Prev Page']], [['', ''], ['^V', 'Next Page']]];

const HELP_TEXT = [
  'Main nano help text',
  '',
  ' The nano editor is designed to emulate the functionality and ease-of-use of the UW Pico text editor.  There are four main sections of the editor.  The top line shows the program version, the current filename being edited, and whether or not the file has been modified.  Next is the main editor window showing the file being edited.  The status line is the third line from the bottom and shows important messages.  The bottom two lines show the most commonly used shortcuts in the editor.',
  '',
  ' Shortcuts are written as follows: Control-key sequences are notated with a caret (^) symbol and can be entered either by using the Control (Ctrl) key or pressing the Escape (Esc) key twice.  Escape-key sequences are notated with the Meta (M-) symbol and can be entered using either the Esc, Alt, or Meta key depending on your keyboard setup.',
  '',
  ' ^G    (F1)      Display this help text',
  ' ^X    (F2)      Close the current file buffer / Exit from nano',
  ' ^O    (F3)      Write the current file to disk',
  ' ^R    (F5)      Insert another file into the current one',
  ' ^W    (F6)      Search for a string or a regular expression',
  ' ^K    (F9)      Cut the current line and store it in the cutbuffer',
  ' ^U    (F10)     Paste the contents of the cutbuffer',
  ' ^C    (F11)     Report the current cursor position',
  ' M-U             Undo the last operation',
  ' M-E             Redo the last undone operation',
  ' ^/    (M-G)     Go to specified line (and column)',
  '',
];

type Snap = BufSnap;
type PromptKind = 'write' | 'exit' | 'overwrite' | 'search' | 'goto' | 'insert';
interface Prompt { kind: PromptKind; label: string; text: string; cur: number; exiting?: boolean; target?: string }

const UNDO_TEXT: Record<string, string> = { type: 'addition', bs: 'deletion', del: 'deletion', enter: 'line break', cut: 'cut text', paste: 'paste', insert: 'insertion' };

export class Nano implements FullscreenApp {
  readonly done: Promise<void>;
  private finish!: () => void;
  private finished = false;
  private screen!: Screen;
  private path: string | null;
  private lines: string[];
  private cy = 0;
  private cx = 0;
  private goal = 0;
  private top = 0;
  private modified = false;
  private msg: string | null;
  private prompt: Prompt | null = null;
  private help: number | null = null;
  private cut: string[] = [];
  private lastCut = false;
  private lastSearch = '';
  private undoS: { s: Snap; kind: string }[] = [];
  private redoS: { s: Snap; kind: string }[] = [];
  private lastOp: string | null = null;
  private redraw = new Redraw(() => this.draw(), () => this.finished);
  private tab: number;

  constructor(private o: NanoOpts) {
    this.done = new Promise((r) => { this.finish = r; });
    this.path = o.path;
    this.tab = o.tabsize && o.tabsize > 0 ? o.tabsize : 8;
    this.lines = o.content === '' ? [''] : o.content.split('\n');
    if (o.message !== undefined) this.msg = o.message;
    else if (o.readonly && o.path) this.msg = `File '${o.path}' is unwritable`;
    else if (o.path) this.msg = `Read ${this.count()} ${this.count() === 1 ? 'line' : 'lines'}`;
    else this.msg = 'Welcome to nano.  For basic help, type Ctrl+G.';
  }

  mount(screen: Screen): void {
    this.screen = screen;
    this.draw();
  }

  /** The window was resized (Screen.cols/rows already updated). */
  resize(): void { this.invalidate(); }

  // ---- text helpers ----
  private count(): number {
    return this.lines.length - (this.lines[this.lines.length - 1] === '' ? 1 : 0);
  }
  private serialize(): string {
    const last = this.lines[this.lines.length - 1];
    return this.lines.join('\n') + (last !== '' ? '\n' : '');
  }
  private get body(): number { return Math.max(1, this.screen.rows - 4); }
  private vcol(line: string, x: number): number { return vcol(line, x, this.tab); }
  private xForVcol(line: string, goal: number): number { return xForVcol(line, goal, this.tab); }
  private pageStart(col: number): number {
    const w = this.screen.cols;
    if (col < w - 1) return 0;
    return col - 6 - ((col - 6) % Math.max(1, w - 8));
  }

  // ---- undo ----
  private snap(kind: string): void {
    if (this.lastOp === kind && kind !== 'enter') return;
    this.undoS.push({ s: { lines: [...this.lines], cy: this.cy, cx: this.cx }, kind });
    if (this.undoS.length > 200) this.undoS.shift();
    this.redoS = [];
    this.lastOp = kind;
  }
  private restore(from: { s: Snap; kind: string }[], to: { s: Snap; kind: string }[], word: string): void {
    const e = from.pop();
    if (!e) { this.msg = word === 'Undid' ? 'Nothing in undo buffer!' : 'Nothing in redo buffer!'; return; }
    to.push({ s: { lines: [...this.lines], cy: this.cy, cx: this.cx }, kind: e.kind });
    this.lines = e.s.lines; this.cy = e.s.cy; this.cx = e.s.cx;
    this.modified = true;
    this.lastOp = null;
    this.msg = `${word} ${UNDO_TEXT[e.kind] ?? 'action'}`;
  }

  // ---- drawing ----
  private invalidate(): void { this.redraw.invalidate(); }

  private fitTop(center = false): void {
    const b = this.body;
    if (this.cy < this.top || this.cy >= this.top + b) {
      if (center) this.top = Math.max(0, this.cy - Math.floor(b / 2));
      else this.top = this.cy < this.top ? this.cy : this.cy - b + 1;
    }
    this.top = Math.max(0, Math.min(this.top, Math.max(0, this.lines.length - 1)));
  }

  private footer(rows: Item[][]): string[] {
    const cols = this.screen.cols;
    const w = Math.max(1, Math.floor(cols / 6));
    return rows.map((row) => {
      let out = '';
      let used = 0;
      row.forEach(([k, label], i) => {
        if (!k && !label) { out += ' '.repeat(Math.min(w, cols - used)); used += w; return; }
        const plain = label ? `${k} ${label}` : k;
        const cell = REV(k) + (label ? ` ${label}` : '');
        const width = rows === YN_ROWS || rows === YNA_ROWS ? 16 : rows === WRITE_ROWS || rows === SEARCH_ROWS ? Math.floor(cols / 4) : w;
        const pad = i === row.length - 1 ? 0 : Math.max(0, width - plain.length);
        out += cell + ' '.repeat(pad);
        used += plain.length + pad;
      });
      return out;
    });
  }

  private titleBar(name: string, right: string): string {
    const cols = this.screen.cols;
    const left = '  GNU nano 7.2';
    let center = name;
    const room = cols - left.length - right.length - 4;
    if (center.length > room) center = room > 1 ? '…' + center.slice(center.length - room + 1) : '';
    const buf = Array.from({ length: cols }, () => ' ');
    const put = (at: number, s: string) => { for (let i = 0; i < s.length && at + i < cols; i++) if (at + i >= 0) buf[at + i] = s[i]; };
    put(0, left);
    put(Math.max(left.length + 1, Math.floor((cols - center.length) / 2)), center);
    put(cols - right.length - 2, right);
    return REV(buf.join(''));
  }

  private draw(): void {
    const { cols, rows } = this.screen;
    const out: string[] = [];
    if (this.help !== null) { this.drawHelp(); return; }
    out.push(this.titleBar(this.path ?? 'New Buffer', this.modified ? 'Modified' : ''));
    this.fitTop();
    const b = this.body;
    const line = this.lines[this.cy] ?? '';
    const cvcol = this.vcol(line, this.cx);
    const cstart = this.pageStart(cvcol);
    for (let i = 0; i < b; i++) {
      const idx = this.top + i;
      if (idx >= this.lines.length) { out.push(''); continue; }
      const e = cells(this.lines[idx], this.tab);
      const start = idx === this.cy ? cstart : 0;
      const v = e.slice(start, start + cols);
      if (start > 0 && v.length) v[0] = '<';
      if (e.length > start + cols) v[v.length - 1] = '>';
      out.push(v.join(''));
    }
    // status line
    let cursor = { row: 1 + this.cy - this.top, col: cvcol - cstart };
    let foot: string[];
    if (this.prompt) {
      const p = this.prompt;
      let text = p.label + p.text;
      const avail = cols - 1;
      let shift = 0;
      if (text.length > avail) { shift = text.length - avail; text = text.slice(shift); }
      out.push(text);
      cursor = { row: rows - 3, col: Math.min(cols - 1, p.label.length + p.cur - shift) };
      foot = this.footer(p.kind === 'write' ? WRITE_ROWS : p.kind === 'search' ? SEARCH_ROWS : p.kind === 'exit' ? YN_ROWS : p.kind === 'overwrite' ? YNA_ROWS : SIMPLE_ROWS);
      if (p.kind === 'exit' || p.kind === 'overwrite') cursor = { row: rows - 3, col: Math.min(cols - 1, p.label.length) };
    } else {
      if (this.msg) {
        const text = this.msg.startsWith('[lab]') ? this.msg : `[ ${this.msg} ]`;
        const t = text.length > cols ? text.slice(0, cols) : text;
        out.push(' '.repeat(Math.floor((cols - t.length) / 2)) + REV(t));
      } else out.push('');
      foot = this.footer(MAIN_ROWS);
    }
    out.push(...foot);
    this.screen.draw(out, cursor);
  }

  private drawHelp(): void {
    const { cols } = this.screen;
    const wrapped: string[] = [];
    for (const t of HELP_TEXT) {
      if (t.length <= cols - 1) { wrapped.push(t); continue; }
      let rest = t;
      while (rest.length > cols - 1) {
        let cut = rest.lastIndexOf(' ', cols - 1);
        if (cut <= 0) cut = cols - 1;
        wrapped.push(rest.slice(0, cut));
        rest = rest.slice(cut).replace(/^ /, '');
      }
      wrapped.push(rest);
    }
    const b = this.body;
    const start = Math.max(0, Math.min(this.help ?? 0, Math.max(0, wrapped.length - b)));
    this.help = start;
    const out = [this.titleBar('Main nano help text', ''), ...Array.from({ length: b }, (_, i) => wrapped[start + i] ?? ''), '', ...this.footer(HELP_ROWS)];
    this.screen.draw(out, { row: 1, col: 0 });
  }

  // ---- input ----
  key(k: Key): void {
    if (this.finished) return;
    this.msg = null;
    if (this.help !== null) this.helpKey(k);
    else if (this.prompt) this.promptKey(k);
    else this.editKey(k);
    this.invalidate();
  }

  private helpKey(k: Key): void {
    const page = Math.max(1, this.body - 1);
    if ((k.ctrl && k.key === 'x') || k.key === 'q' || k.key === 'Escape' || k.key === 'F2') this.help = null;
    else if ((k.ctrl && k.key === 'v') || k.key === 'PageDown' || k.key === ' ') this.help = (this.help ?? 0) + page;
    else if ((k.ctrl && k.key === 'y') || k.key === 'PageUp') this.help = Math.max(0, (this.help ?? 0) - page);
    else if (k.key === 'ArrowDown') this.help = (this.help ?? 0) + 1;
    else if (k.key === 'ArrowUp') this.help = Math.max(0, (this.help ?? 0) - 1);
  }

  private open(kind: PromptKind, label: string, text = '', extra: Partial<Prompt> = {}): void {
    this.prompt = { kind, label, text, cur: text.length, ...extra };
  }

  private promptKey(k: Key): void {
    const p = this.prompt!;
    const cancel = k.ctrl && k.key === 'c';
    if (p.kind === 'exit' || p.kind === 'overwrite') {
      if (cancel) { this.prompt = null; this.msg = 'Cancelled'; return; }
      const c = k.key.toLowerCase();
      if (k.ctrl || k.alt) return;
      if (p.kind === 'exit') {
        if (c === 'y') this.open('write', 'File Name to Write: ', this.path ?? '', { exiting: true });
        else if (c === 'n') { this.prompt = null; this.leave(); }
      } else if (c === 'y') { this.prompt = null; this.commit(p.target!, !!p.exiting); }
      else if (c === 'n') { this.prompt = null; this.msg = 'Cancelled'; }
      return;
    }
    if (cancel || (k.ctrl && k.key === 'x' && p.kind === 'write')) { this.prompt = null; this.msg = 'Cancelled'; return; }
    if (k.key === 'Enter') { this.prompt = null; this.accept(p); return; }
    if (k.ctrl) {
      if (k.key === 'a') p.cur = 0;
      else if (k.key === 'e') p.cur = p.text.length;
      else if (k.key === 'k') p.text = p.text.slice(0, p.cur);
      else if (k.key === 'd') p.text = p.text.slice(0, p.cur) + p.text.slice(p.cur + 1);
      else if (k.key === 'b') p.cur = Math.max(0, p.cur - 1);
      else if (k.key === 'f') p.cur = Math.min(p.text.length, p.cur + 1);
      return;
    }
    switch (k.key) {
      case 'Backspace': if (p.cur > 0) { p.text = p.text.slice(0, p.cur - 1) + p.text.slice(p.cur); p.cur--; } return;
      case 'Delete': p.text = p.text.slice(0, p.cur) + p.text.slice(p.cur + 1); return;
      case 'ArrowLeft': p.cur = Math.max(0, p.cur - 1); return;
      case 'ArrowRight': p.cur = Math.min(p.text.length, p.cur + 1); return;
      case 'Home': p.cur = 0; return;
      case 'End': p.cur = p.text.length; return;
      default:
        if (k.key.length >= 1 && [...k.key].length === 1 && !k.alt) { p.text = p.text.slice(0, p.cur) + k.key + p.text.slice(p.cur); p.cur += k.key.length; }
    }
  }

  private accept(p: Prompt): void {
    switch (p.kind) {
      case 'write': {
        if (!p.text) { this.msg = 'Cancelled'; return; }
        if (p.text !== this.path && this.o.exists?.(p.text)) {
          this.open('overwrite', 'File exists, OVERWRITE ? ', '', { exiting: p.exiting, target: p.text });
          return;
        }
        this.commit(p.text, !!p.exiting);
        return;
      }
      case 'search': this.searchFor(p.text || this.lastSearch); return;
      case 'goto': this.gotoSpec(p.text); return;
      case 'insert': this.insertFile(p.text); return;
      default: return;
    }
  }

  private commit(name: string, exiting: boolean): void {
    const n = this.count();
    const err = this.o.save(name, this.serialize());
    if (err !== null) { this.msg = `Error writing ${name}: ${err}`; return; }
    this.modified = false;
    this.path = name;
    this.msg = `Wrote ${n} ${n === 1 ? 'line' : 'lines'}`;
    if (exiting) this.leave();
  }

  private leave(): void {
    this.finished = true;
    this.finish();
  }

  private searchFor(what: string): void {
    if (!what) { this.msg = 'Cancelled'; return; }
    this.lastSearch = what;
    const needle = what.toLowerCase();
    const total = this.lines.length;
    for (let step = 0; step <= total; step++) {
      const idx = (this.cy + step) % total;
      const hay = this.lines[idx].toLowerCase();
      const from = step === 0 ? this.cx + 1 : 0;
      const limit = step === total ? this.cx : Infinity;
      const at = hay.indexOf(needle, from);
      if (at >= 0 && at <= limit) {
        if (this.cy + step >= total) this.msg = 'Search Wrapped';
        const far = idx < this.top || idx >= this.top + this.body;
        this.cy = idx; this.cx = at; this.goal = this.vcol(this.lines[idx], at);
        if (far) this.fitTop(true);
        this.lastOp = null;
        let occ = 0;
        for (const l of this.lines) for (let i = l.toLowerCase().indexOf(needle); i >= 0; i = l.toLowerCase().indexOf(needle, i + 1)) occ++;
        if (occ === 1) this.msg = 'This is the only occurrence';
        return;
      }
    }
    this.msg = `"${what}" not found`;
  }

  private gotoSpec(text: string): void {
    const m = /^\s*(\d+)?\s*(?:,\s*(\d+))?\s*$/.exec(text);
    if (!m || (m[1] === undefined && m[2] === undefined)) { this.msg = m ? 'Cancelled' : 'Invalid line or column number'; return; }
    if (m[1] !== undefined) this.cy = Math.min(this.lines.length, Math.max(1, Number(m[1]))) - 1;
    this.cx = m[2] !== undefined ? Math.min(this.lines[this.cy].length, Math.max(0, Number(m[2]) - 1)) : 0;
    this.goal = this.vcol(this.lines[this.cy], this.cx);
    this.fitTop(true);
    this.lastOp = null;
  }

  private insertFile(name: string): void {
    if (!name) { this.msg = 'Cancelled'; return; }
    if (!this.o.read) { this.msg = '[lab] Reading files is not simulated here'; return; }
    const r = this.o.read(name);
    if ('error' in r) { this.msg = r.error === 'No such file or directory' ? `"${name}" not found` : `Error reading ${name}: ${r.error}`; return; }
    this.snap('insert');
    const add = r.data === '' ? [] : r.data.replace(/\n$/, '').split('\n');
    if (!add.length) { this.msg = 'Read 0 lines'; return; }
    const line = this.lines[this.cy];
    const head = line.slice(0, this.cx), tail = line.slice(this.cx);
    const mid = [...add];
    mid[0] = head + mid[0];
    const lastLen = mid[mid.length - 1].length;
    mid[mid.length - 1] += tail;
    this.lines.splice(this.cy, 1, ...mid);
    this.cy += add.length - 1;
    this.cx = lastLen;
    this.modified = true;
    this.msg = `Read ${add.length} ${add.length === 1 ? 'line' : 'lines'}`;
  }

  private moveTo(y: number, x: number, keepGoal = false): void {
    this.cy = Math.max(0, Math.min(this.lines.length - 1, y));
    this.cx = Math.max(0, Math.min(this.lines[this.cy].length, x));
    if (!keepGoal) this.goal = this.vcol(this.lines[this.cy], this.cx);
    this.lastOp = null;
  }

  private vertical(dy: number): void {
    const y = Math.max(0, Math.min(this.lines.length - 1, this.cy + dy));
    this.cy = y;
    this.cx = this.xForVcol(this.lines[y], this.goal);
    this.lastOp = null;
  }

  private wordRight(): void {
    let { cy: y, cx: x } = this;
    const isW = (c: string) => /\w/.test(c);
    for (;;) {
      const l = this.lines[y];
      if (x >= l.length) { if (y + 1 >= this.lines.length) break; y++; x = 0; if (isW(this.lines[y][0] ?? '')) break; continue; }
      while (x < l.length && isW(l[x])) x++;
      while (x < l.length && !isW(l[x])) x++;
      if (x < l.length || y + 1 >= this.lines.length) break;
    }
    this.moveTo(y, x);
  }

  private wordLeft(): void {
    let { cy: y, cx: x } = this;
    const isW = (c: string) => /\w/.test(c);
    if (x === 0) { if (y === 0) return; y--; x = this.lines[y].length; }
    const l = this.lines[y];
    while (x > 0 && !isW(l[x - 1])) x--;
    while (x > 0 && isW(l[x - 1])) x--;
    this.moveTo(y, x);
  }

  private insertText(ch: string): void {
    this.snap('type');
    const l = this.lines[this.cy];
    this.lines[this.cy] = l.slice(0, this.cx) + ch + l.slice(this.cx);
    this.cx += ch.length;
    this.goal = this.vcol(this.lines[this.cy], this.cx);
    this.modified = true;
    this.lastCut = false;
  }

  private editKey(k: Key): void {
    const wasCut = this.lastCut;
    this.lastCut = false;
    const page = Math.max(1, this.body - 2);
    if (k.alt && !k.ctrl) {
      switch (k.key.toLowerCase()) {
        case 'u': this.restore(this.undoS, this.redoS, 'Undid'); return;
        case 'e': this.restore(this.redoS, this.undoS, 'Redid'); return;
        case '\\': this.moveTo(0, 0); this.fitTop(true); return;
        case '/': this.moveTo(this.lines.length - 1, this.lines[this.lines.length - 1].length); this.fitTop(true); return;
        case 'g': this.open('goto', 'Enter line number, column number: '); return;
        case 'w': this.searchFor(this.lastSearch); return;
        case '6': case '^': this.cut = [this.lines[this.cy]]; this.lastCut = false; return;
        default: return;
      }
    }
    if (k.ctrl) {
      switch (k.key) {
        case 'o': this.open('write', 'File Name to Write: ', this.path ?? ''); return;
        case 'x':
          if (!this.modified) this.leave();
          else this.open('exit', 'Save modified buffer?');
          return;
        case 'g': this.help = 0; return;
        case 'c': this.location(); return;
        case 'w': this.open('search', this.lastSearch ? `Search [${this.lastSearch}]: ` : 'Search: '); return;
        case 'r': this.open('insert', 'File to insert [from ./]: '); return;
        case 't': this.msg = '[lab] Execute is not simulated in this lab'; return;
        case 'j': this.msg = '[lab] Justify is not simulated in this lab'; return;
        case '|': case '\\': this.msg = '[lab] Replace is not simulated in this lab'; return;
        case '_': case '/': case '\x7f': this.open('goto', 'Enter line number, column number: '); return;
        case 'k': this.cutLine(wasCut); return;
        case 'u': this.pasteCut(); return;
        case 'a': this.moveTo(this.cy, 0); return;
        case 'e': this.moveTo(this.cy, this.lines[this.cy].length); return;
        case 'b': this.editKey({ key: 'ArrowLeft', ctrl: false, alt: false, shift: false }); return;
        case 'f': this.editKey({ key: 'ArrowRight', ctrl: false, alt: false, shift: false }); return;
        case 'p': this.vertical(-1); return;
        case 'n': this.vertical(1); return;
        case 'y': this.pageMove(-page); return;
        case 'v': this.pageMove(page); return;
        case 'd': this.deleteChar(); return;
        case 'h': this.backspace(); return;
        case 'l': return;
        case ' ': this.wordRight(); return;
        default: break;
      }
      if (k.key === 'ArrowRight') { this.wordRight(); return; }
      if (k.key === 'ArrowLeft') { this.wordLeft(); return; }
      if (k.key === 'Home') { this.moveTo(0, 0); this.fitTop(true); return; }
      if (k.key === 'End') { this.moveTo(this.lines.length - 1, this.lines[this.lines.length - 1].length); this.fitTop(true); return; }
      return;
    }
    switch (k.key) {
      case 'ArrowUp': this.vertical(-1); return;
      case 'ArrowDown': this.vertical(1); return;
      case 'ArrowLeft':
        if (this.cx > 0) this.moveTo(this.cy, stepL(this.lines[this.cy], this.cx));
        else if (this.cy > 0) this.moveTo(this.cy - 1, this.lines[this.cy - 1].length);
        return;
      case 'ArrowRight':
        if (this.cx < this.lines[this.cy].length) this.moveTo(this.cy, stepR(this.lines[this.cy], this.cx));
        else if (this.cy + 1 < this.lines.length) this.moveTo(this.cy + 1, 0);
        return;
      case 'Home': this.moveTo(this.cy, 0); return;
      case 'End': this.moveTo(this.cy, this.lines[this.cy].length); return;
      case 'PageUp': this.pageMove(-page); return;
      case 'PageDown': this.pageMove(page); return;
      case 'F1': this.help = 0; return;
      case 'F2': this.editKey({ key: 'x', ctrl: true, alt: false, shift: false }); return;
      case 'F3': this.editKey({ key: 'o', ctrl: true, alt: false, shift: false }); return;
      case 'Enter': {
        this.snap('enter');
        const l = this.lines[this.cy];
        this.lines.splice(this.cy, 1, l.slice(0, this.cx), l.slice(this.cx));
        this.cy++; this.cx = 0; this.goal = 0;
        this.modified = true;
        return;
      }
      case 'Backspace': this.backspace(); return;
      case 'Delete': this.deleteChar(); return;
      case 'Tab': this.insertText('\t'); return;
      default:
        if ([...k.key].length === 1) this.insertText(k.key);
    }
  }

  private backspace(): void {
    if (this.cx > 0) {
      this.snap('bs');
      const l = this.lines[this.cy];
      const at = stepL(l, this.cx);
      this.lines[this.cy] = l.slice(0, at) + l.slice(this.cx);
      this.cx = at;
    } else if (this.cy > 0) {
      this.snap('enter');
      const prev = this.lines[this.cy - 1];
      this.lines.splice(this.cy - 1, 2, prev + this.lines[this.cy]);
      this.cy--; this.cx = prev.length;
    } else return;
    this.goal = this.vcol(this.lines[this.cy], this.cx);
    this.modified = true;
  }

  private deleteChar(): void {
    const l = this.lines[this.cy];
    if (this.cx < l.length) {
      this.snap('del');
      this.lines[this.cy] = l.slice(0, this.cx) + l.slice(stepR(l, this.cx));
    } else if (this.cy + 1 < this.lines.length) {
      this.snap('enter');
      this.lines.splice(this.cy, 2, l + this.lines[this.cy + 1]);
    } else return;
    this.modified = true;
  }

  private pageMove(n: number): void {
    const b = this.body;
    const maxTop = Math.max(0, this.lines.length - 1);
    this.top = Math.max(0, Math.min(maxTop, this.top + n));
    const y = Math.max(0, Math.min(this.lines.length - 1, this.cy + n));
    this.cy = y;
    this.cx = this.xForVcol(this.lines[y], this.goal);
    if (this.cy < this.top) this.top = this.cy;
    if (this.cy >= this.top + b) this.top = this.cy - b + 1;
    this.lastOp = null;
  }

  private cutLine(append: boolean): void {
    this.snap('cut');
    this.lastOp = null;
    const l = this.lines[this.cy];
    if (this.lines.length === 1 || (this.cy === this.lines.length - 1 && l === '')) {
      if (this.cy === this.lines.length - 1 && l === '') { this.lastCut = append; return; }
      this.cut = append ? [...this.cut, l] : [l];
      this.lines = [''];
    } else {
      this.cut = append ? [...this.cut, l] : [l];
      this.lines.splice(this.cy, 1);
      if (this.cy >= this.lines.length) this.cy = this.lines.length - 1;
    }
    this.cx = 0; this.goal = 0;
    this.modified = true;
    this.lastCut = true;
  }

  private pasteCut(): void {
    if (!this.cut.length) { this.msg = 'Cutbuffer is empty'; return; }
    this.snap('paste');
    this.lastOp = null;
    this.lines.splice(this.cy, 0, ...this.cut);
    this.cy += this.cut.length;
    this.cx = 0; this.goal = 0;
    this.modified = true;
  }

  private location(): void {
    const l = this.lines.slice(0, this.count());
    const total = l.length;
    const pct = (a: number, b: number) => Math.floor((100 * a) / Math.max(1, b));
    const cur = this.lines[this.cy];
    const cols = this.vcol(cur, this.cx) + 1;
    const colTotal = this.vcol(cur, cur.length) + 1;
    let chars = 0;
    for (let i = 0; i < this.cy; i++) chars += this.lines[i].length + 1;
    chars += this.cx + 1;
    const all = l.reduce((a, s) => a + s.length + 1, 0);
    this.msg = `line ${this.cy + 1}/${total} (${pct(this.cy + 1, total)}%), col ${cols}/${colTotal} (${pct(cols, colTotal)}%), char ${chars}/${all} (${pct(chars, all)}%)`;
  }
}
