// A small vim 9.1 lookalike: normal / insert / command-line modes, enough for config-file edits.
import type { FullscreenApp, Key, Screen } from '../types';
import { cells, vcol, xForVcol, stepL, stepR, lastStart, Redraw } from './text-util';
import type { BufSnap } from './text-util';

export interface VimOpts {
  path: string | null;
  content: string;
  /** The file exists (false: `"x" [New]`). */
  exists: boolean;
  /** `view` / `vim -R`: `:w` needs `!`. */
  readonly?: boolean;
  /** Replaces the opening message (`"/etc/shadow" [Permission Denied]`). */
  message?: string;
  /** Write the file; null = ok, else the error text. */
  save(path: string, data: string): string | null;
  /** Does another file exist (E13 on `:w other`)? */
  fileExists?(path: string): boolean;
}

const TAB = 8;
const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s).length;

interface Snap extends BufSnap { empty: boolean }
interface Reg { lines: string[]; linewise: boolean }

/** vim "magic" regex to JS: `\(` `\)` `\|` `\+` `\?` `\{` are operators, bare `(` `)` `|` `+` `?` `{` are literal. */
function vimRegex(p: string, flags: string): RegExp {
  let out = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '\\' && i + 1 < p.length) {
      const n = p[++i];
      if ('()|+?{}='.includes(n)) out += n === '=' ? '?' : n;
      else if (n === '<' || n === '>') out += '\\b';
      else out += '\\' + n;
    } else if ('()|+?{}'.includes(c)) out += '\\' + c;
    else out += c;
  }
  try { return new RegExp(out, flags); } catch { return new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags); }
}

export class Vim implements FullscreenApp {
  readonly done: Promise<void>;
  private finish!: () => void;
  private finished = false;
  private screen!: Screen;
  private path: string | null;
  private lines: string[];
  private eol = true;
  private empty = false;
  private fileExists: boolean;
  private cy = 0;
  private cx = 0;
  private goal = 0;
  private top = 0;
  private mode: 'normal' | 'insert' | 'cmd' = 'normal';
  private cmd = '';
  private cmdKind = ':';
  private msg: string;
  private pend = '';
  private count = '';
  private reg: Reg | null = null;
  private undoS: Snap[] = [];
  private redoS: Snap[] = [];
  private lastSearch = '';
  private lastDir: 1 | -1 = 1;
  private saved: string;
  private number = false;
  private redraw = new Redraw(() => this.draw(), () => this.finished);
  private unsupportedShown = new Set<string>();

  constructor(private o: VimOpts) {
    this.done = new Promise((r) => { this.finish = r; });
    this.path = o.path;
    this.fileExists = o.exists;
    if (o.content === '') { this.lines = ['']; this.empty = true; } else {
      this.eol = o.content.endsWith('\n');
      this.lines = o.content.split('\n');
      if (this.eol) this.lines.pop();
    }
    this.saved = this.serialize();
    if (o.message !== undefined) this.msg = o.message;
    else if (!o.path) this.msg = '';
    else if (!o.exists) this.msg = `"${o.path}" [New]`;
    else this.msg = `"${o.path}" ${o.readonly ? '[readonly] ' : ''}${this.eol ? '' : '[noeol] '}${this.lineCount()}L, ${bytes(o.content)}B`;
  }

  mount(screen: Screen): void { this.screen = screen; this.draw(); }
  resize(): void { this.invalidate(); }

  // ---- model ----
  private lineCount(): number { return this.empty ? 0 : this.lines.length; }
  private serialize(): string {
    if (this.empty && this.lines.length === 1 && this.lines[0] === '') return '';
    return this.lines.join('\n') + (this.eol ? '\n' : '');
  }
  private modified(): boolean { return this.serialize() !== this.saved; }
  private snap(): void {
    this.undoS.push({ lines: [...this.lines], cy: this.cy, cx: this.cx, empty: this.empty });
    if (this.undoS.length > 200) this.undoS.shift();
    this.redoS = [];
  }
  private swap(from: Snap[], to: Snap[], what: string): void {
    const s = from.pop();
    if (!s) { this.msg = `Already at ${what} change`; return; }
    to.push({ lines: [...this.lines], cy: this.cy, cx: this.cx, empty: this.empty });
    this.lines = s.lines; this.cy = Math.min(s.cy, s.lines.length - 1); this.cx = s.cx; this.empty = s.empty;
    this.clamp();
    this.msg = what === 'oldest' ? 'Undone' : 'Redone';
  }
  private clamp(): void {
    this.cy = Math.max(0, Math.min(this.lines.length - 1, this.cy));
    const max = this.mode === 'insert' ? this.lines[this.cy].length : lastStart(this.lines[this.cy]);
    this.cx = Math.max(0, Math.min(max, this.cx));
  }
  private setGoal(): void { this.goal = this.vcolOf(this.lines[this.cy], this.cx); }
  private vcolOf(line: string, x: number): number { return vcol(line, x, TAB); }
  private xForVcol(line: string, goal: number): number { return xForVcol(line, goal, TAB); }

  // ---- drawing ----
  private invalidate(): void { this.redraw.invalidate(); }
  private get numw(): number { return this.number ? Math.max(4, String(this.lines.length).length + 1) : 0; }
  private get width(): number { return Math.max(1, this.screen.cols - this.numw); }
  private height(i: number): number { return Math.max(1, Math.ceil(cells(this.lines[i], TAB).length / this.width)); }

  private draw(): void {
    const { cols, rows } = this.screen;
    const textRows = Math.max(1, rows - 1);
    const w = this.width;
    if (this.cy < this.top) this.top = this.cy;
    for (;;) {
      let sum = 0;
      for (let i = this.top; i <= this.cy; i++) sum += this.height(i);
      if (sum <= textRows || this.top >= this.cy) break;
      this.top++;
    }
    const out: string[] = [];
    let cursorRow = 0, shown = 0;
    let i = this.top;
    while (out.length < textRows && i < this.lines.length) {
      const e = cells(this.lines[i], TAB);
      const h = this.height(i);
      if (out.length + h > textRows && i !== this.top) { while (out.length < textRows) out.push('@'); break; }
      for (let r = 0; r < h && out.length < textRows; r++) {
        const num = this.number ? (r === 0 ? String(i + 1).padStart(this.numw - 1) + ' ' : ' '.repeat(this.numw)) : '';
        out.push(num + e.slice(r * w, (r + 1) * w).join(''));
      }
      if (i === this.cy) {
        const lv = this.vcolOf(this.lines[i], this.cx);
        const ch = this.lines[i][this.cx];
        const vc = this.mode !== 'insert' && ch === '\t' ? lv + TAB - (lv % TAB) - 1 : lv;
        cursorRow = out.length - h + Math.floor(vc / w);
        this.cursorCol = this.numw + (vc % w);
      }
      shown++; i++;
    }
    while (out.length < textRows) out.push('~');
    let bottom: string;
    let cursor = { row: Math.min(cursorRow, textRows - 1), col: this.cursorCol };
    if (this.mode === 'cmd') {
      bottom = this.cmdKind + this.cmd;
      cursor = { row: rows - 1, col: Math.min(cols - 1, bottom.length) };
    } else {
      const left = this.msg || (this.mode === 'insert' ? '-- INSERT --' : '');
      bottom = left;
      if (cols >= 40 && left.length < cols - 19) bottom = left.padEnd(cols - 18) + this.ruler(shown);
    }
    out.push(bottom.slice(0, cols));
    this.screen.draw(out, cursor);
  }
  private cursorCol = 0;

  private ruler(shown: number): string {
    const line = this.lines[this.cy];
    let pos: string;
    if (this.empty && this.lines.length === 1 && line === '') pos = '0,0-1';
    else if (line === '') pos = `${this.cy + 1},0-1`;
    else {
      const col = bytes(line.slice(0, this.cx)) + 1;
      const lv = this.vcolOf(line, this.cx);
      const vc = (this.mode !== 'insert' && line[this.cx] === '\t' ? lv + TAB - (lv % TAB) - 1 : lv) + 1;
      pos = col === vc ? `${this.cy + 1},${col}` : `${this.cy + 1},${col}-${vc}`;
    }
    const below = this.lines.length - (this.top + shown);
    const above = this.top;
    const pct = above === 0 && below <= 0 ? 'All' : above === 0 ? 'Top' : below <= 0 ? 'Bot' : `${Math.floor((above * 100) / (above + below))}%`;
    return pos.padEnd(14) + pct;
  }

  // ---- input ----
  key(k: Key): void {
    if (this.finished) return;
    if (this.mode === 'insert') this.insertKey(k);
    else if (this.mode === 'cmd') this.cmdKey(k);
    else this.normalKey(k);
    this.invalidate();
  }

  private insertKey(k: Key): void {
    if (k.key === 'Escape' || (k.ctrl && (k.key === 'c' || k.key === '['))) {
      this.mode = 'normal'; this.msg = '';
      this.cx = stepL(this.lines[this.cy], this.cx);
      this.setGoal();
      return;
    }
    const l = this.lines[this.cy];
    if (k.ctrl) {
      if (k.key === 'h') this.backspace();
      else if (k.key === 'w') {
        let x = this.cx;
        while (x > 0 && /\s/.test(l[x - 1])) x--;
        while (x > 0 && !/\s/.test(l[x - 1])) x--;
        this.lines[this.cy] = l.slice(0, x) + l.slice(this.cx);
        this.cx = x;
      } else if (k.key === 'u') { this.lines[this.cy] = l.slice(this.cx); this.cx = 0; }
      return;
    }
    switch (k.key) {
      case 'Enter':
        this.lines.splice(this.cy, 1, l.slice(0, this.cx), l.slice(this.cx));
        this.cy++; this.cx = 0; this.empty = false;
        break;
      case 'Backspace': this.backspace(); break;
      case 'Delete':
        if (this.cx < l.length) this.lines[this.cy] = l.slice(0, this.cx) + l.slice(stepR(l, this.cx));
        else if (this.cy + 1 < this.lines.length) this.lines.splice(this.cy, 2, l + this.lines[this.cy + 1]);
        break;
      case 'Tab': this.typeChar('\t'); break;
      case 'ArrowLeft': this.cx = stepL(l, this.cx); break;
      case 'ArrowRight': this.cx = stepR(l, this.cx); break;
      case 'ArrowUp': if (this.cy > 0) { this.cy--; this.cx = this.xForVcol(this.lines[this.cy], this.goal); } return;
      case 'ArrowDown': if (this.cy + 1 < this.lines.length) { this.cy++; this.cx = this.xForVcol(this.lines[this.cy], this.goal); } return;
      case 'Home': this.cx = 0; break;
      case 'End': this.cx = l.length; break;
      default: if (!k.alt && [...k.key].length === 1) this.typeChar(k.key);
    }
    this.setGoal();
  }

  private typeChar(c: string): void {
    const l = this.lines[this.cy];
    this.lines[this.cy] = l.slice(0, this.cx) + c + l.slice(this.cx);
    this.cx += c.length;
    this.empty = false;
  }

  private backspace(): void {
    const l = this.lines[this.cy];
    if (this.cx > 0) { const at = stepL(l, this.cx); this.lines[this.cy] = l.slice(0, at) + l.slice(this.cx); this.cx = at; } else if (this.cy > 0) {
      const prev = this.lines[this.cy - 1];
      this.lines.splice(this.cy - 1, 2, prev + l);
      this.cy--; this.cx = prev.length;
    }
  }

  private startInsert(): void {
    this.mode = 'insert'; this.msg = '';
    this.setGoal();
  }

  private cmdKey(k: Key): void {
    if (k.key === 'Escape' || (k.ctrl && k.key === 'c')) { this.mode = 'normal'; this.cmd = ''; return; }
    if (k.key === 'Enter') {
      const text = this.cmd, kind = this.cmdKind;
      this.mode = 'normal'; this.cmd = ''; this.msg = '';
      if (kind === ':') this.ex(text); else this.search(text, kind === '/' ? 1 : -1);
      return;
    }
    if (k.key === 'Backspace' || (k.ctrl && k.key === 'h')) {
      if (this.cmd === '') this.mode = 'normal'; else this.cmd = this.cmd.slice(0, -1);
      return;
    }
    if (k.ctrl && k.key === 'u') { this.cmd = ''; return; }
    if (!k.ctrl && !k.alt && [...k.key].length === 1) this.cmd += k.key;
  }

  private openCmd(kind: string): void { this.mode = 'cmd'; this.cmdKind = kind; this.cmd = ''; this.msg = ''; }

  // ---- ex ----
  private write(name: string | null, bang: boolean): boolean {
    if (this.o.readonly && !bang && (name === null || name === this.path)) { this.msg = `E45: 'readonly' option is set (add ! to override)`; return false; }
    const target = name ?? this.path;
    if (!target) { this.msg = 'E32: No file name'; return false; }
    if (name && name !== this.path && !bang && this.o.fileExists?.(name)) { this.msg = 'E13: File exists (add ! to override)'; return false; }
    const data = this.serialize();
    const isNew = target === this.path ? !this.fileExists : !(this.o.fileExists?.(target));
    const err = this.o.save(target, data);
    if (err !== null) { this.msg = `"${target}" E212: Can't open file for writing`; return false; }
    if (target === this.path || this.path === null) { this.saved = data; this.fileExists = true; if (this.path === null) this.path = target; }
    this.msg = `"${target}" ${isNew ? '[New] ' : ''}${this.eol || this.lineCount() === 0 ? '' : '[noeol] '}${this.lineCount()}L, ${bytes(data)}B written`;
    return true;
  }

  private quit(bang: boolean): void {
    if (!bang && this.modified()) { this.msg = 'E37: No write since last change (add ! to override)'; return; }
    this.finished = true;
    this.finish();
  }

  private ex(raw: string): void {
    const text = raw.replace(/^[\s:]+/, '');
    if (!text) return;
    const m = /^(%|\d+(?:,\d+)?|\.|\$)?\s*([a-zA-Z]+|&&?|<|>)?(!)?\s*(.*)$/.exec(text);
    if (!m) { this.msg = `E492: Not an editor command: ${text}`; return; }
    const [, range, name = '', bang, arg] = m;
    if (!name) {
      if (range === undefined) { this.msg = `E492: Not an editor command: ${text}`; return; }
      const n = range === '$' ? this.lines.length : range === '.' ? this.cy + 1 : Number(range.split(',').pop());
      this.cy = Math.max(0, Math.min(this.lines.length - 1, n - 1));
      this.cx = this.firstNonBlank(); this.setGoal();
      return;
    }
    const is = (full: string, min: number) => name.length >= min && full.startsWith(name);
    const b = !!bang;
    if (name === 's' || /^s[^a-zA-Z]/.test(text.replace(/^(%|\d+(?:,\d+)?|\.|\$)/, '')) || is('substitute', 2)) {
      this.substitute(text);
    } else if (is('write', 1) || name === 'w') {
      if (arg.startsWith('!')) { this.msg = '[lab] :w !command is not simulated in this lab'; return; }
      this.write(arg.trim() || null, b);
    } else if (name === 'wq' || name === 'x' || is('xit', 1) || is('exit', 3)) {
      if (name === 'wq' || this.modified() || b && name === 'wq') { if (this.write(arg.trim() || null, b)) this.quit(true); } else this.quit(true);
    } else if (is('quit', 1) || name === 'q') this.quit(b);
    else if (name === 'qa' || is('qall', 2) || is('quitall', 5)) this.quit(b);
    else if (name === 'wqa' || name === 'xa' || is('wqall', 3) || is('xall', 2)) { if (this.write(null, b)) this.quit(true); } else if (is('set', 2)) this.set(arg);
    else if (is('nohlsearch', 3)) return;
    else if (is('help', 1) || is('edit', 1) || is('read', 1) || is('split', 2) || is('vsplit', 2) || is('terminal', 4)) this.msg = `[lab] :${name} is not simulated in this lab`;
    else this.msg = `E492: Not an editor command: ${text}`;
  }

  private set(arg: string): void {
    for (const a of arg.split(/\s+/).filter(Boolean)) {
      if (a === 'nu' || a === 'number') this.number = true;
      else if (a === 'nonu' || a === 'nonumber') this.number = false;
      else if (a === 'nu!' || a === 'number!' || a === 'invnu') this.number = !this.number;
      else { this.msg = `[lab] :set ${a} is not simulated in this lab`; return; }
    }
  }

  private substitute(text: string): void {
    const m = /^(%|\d+(?:,\d+)?|\.|\$)?\s*s(?:ubstitute)?([^a-zA-Z0-9\s\\"|])(.*)$/.exec(text);
    if (!m) { this.msg = `E492: Not an editor command: ${text}`; return; }
    const [, range, d, rest] = m;
    const parts: string[] = [];
    let cur = '';
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '\\' && rest[i + 1] === d) { cur += d; i++; } else if (rest[i] === '\\' && i + 1 < rest.length) { cur += rest[i] + rest[++i]; } else if (rest[i] === d && parts.length < 2) { parts.push(cur); cur = ''; } else cur += rest[i];
    }
    parts.push(cur);
    const [pat, rep = '', fl = ''] = parts;
    const pattern = pat || this.lastSearch;
    if (!pattern) { this.msg = 'E35: No previous regular expression'; return; }
    this.lastSearch = pattern;
    const re = vimRegex(pattern, 'g' + (fl.includes('i') ? 'i' : ''));
    const global = fl.includes('g');
    let a = this.cy, z = this.cy;
    if (range === '%') { a = 0; z = this.lines.length - 1; } else if (range === '$') a = z = this.lines.length - 1;
    else if (range && range !== '.') { const [x, y] = range.split(',').map(Number); a = x - 1; z = (y ?? x) - 1; }
    a = Math.max(0, a); z = Math.min(this.lines.length - 1, z);
    const jsRep = rep.replace(/\\(\d)/g, '$$$1').replace(/(^|[^\\])&/g, '$1$$&').replace(/\\&/g, '&').replace(/\\r/g, '\n');
    this.snap();
    let subs = 0, hit = 0, lastLine = -1;
    for (let i = a; i <= z; i++) {
      let n = 0;
      const next = this.lines[i].replace(global ? re : new RegExp(re.source, re.flags.replace('g', '')), (...args) => {
        n++;
        return jsRep.replace(/\$(\d|&)/g, (_s, g: string) => (g === '&' ? args[0] : typeof args[Number(g)] === 'string' ? args[Number(g)] : ''));
      });
      if (n) { this.lines[i] = next; subs += n; hit++; lastLine = i; }
    }
    if (!subs) { this.undoS.pop(); this.msg = `E486: Pattern not found: ${pattern}`; return; }
    this.empty = false;
    if (jsRep.includes('\n')) { for (let i = 0; i < this.lines.length; i++) if (this.lines[i].includes('\n')) { const parts2 = this.lines[i].split('\n'); this.lines.splice(i, 1, ...parts2); lastLine += parts2.length - 1; } }
    this.cy = Math.min(lastLine, this.lines.length - 1); this.cx = 0; this.setGoal();
    if (subs > 2 || hit > 2) this.msg = `${subs} substitution${subs === 1 ? '' : 's'} on ${hit} line${hit === 1 ? '' : 's'}`;
    else this.msg = '';
  }

  private search(pat: string, dir: 1 | -1): void {
    const p = pat || this.lastSearch;
    if (!p) { this.msg = 'E35: No previous regular expression'; return; }
    this.lastSearch = p; this.lastDir = dir;
    const re = vimRegex(p, 'g');
    const n = this.lines.length;
    for (let step = 0; step <= n; step++) {
      const idx = ((this.cy + dir * step) % n + n) % n;
      const line = this.lines[idx];
      let found = -1;
      re.lastIndex = 0;
      const hits: number[] = [];
      for (let r = re.exec(line); r; r = re.exec(line)) { hits.push(r.index); if (r[0] === '') re.lastIndex++; }
      if (dir === 1) found = hits.find((h) => (step === 0 ? h > this.cx : step === n ? h <= this.cx : true)) ?? -1;
      else found = [...hits].reverse().find((h) => (step === 0 ? h < this.cx : step === n ? h >= this.cx : true)) ?? -1;
      if (found >= 0) {
        const wrapped = dir === 1 ? this.cy + step >= n : this.cy - step < 0;
        this.cy = idx; this.cx = found; this.setGoal();
        this.msg = wrapped ? (dir === 1 ? 'search hit BOTTOM, continuing at TOP' : 'search hit TOP, continuing at BOTTOM') : `${dir === 1 ? '/' : '?'}${p}`;
        return;
      }
    }
    this.msg = `E486: Pattern not found: ${p}`;
  }

  // ---- normal mode ----
  private firstNonBlank(): number {
    const m = /^\s*/.exec(this.lines[this.cy])![0].length;
    return Math.min(m, Math.max(0, this.lines[this.cy].length - 1));
  }

  private normalKey(k: Key): void {
    const page = Math.max(1, this.screen.rows - 3);
    if (k.key === 'Escape' || (k.ctrl && k.key === 'c')) { this.pend = ''; this.count = ''; this.msg = ''; return; }
    if (k.ctrl) {
      this.count = ''; this.pend = '';
      if (k.key === 'r') this.swap(this.redoS, this.undoS, 'newest');
      else if (k.key === 'f') this.vmove(page);
      else if (k.key === 'b') this.vmove(-page);
      else if (k.key === 'd') this.vmove(Math.floor(page / 2));
      else if (k.key === 'u') this.vmove(-Math.floor(page / 2));
      else if (k.key === 'g') this.msg = `"${this.path ?? '[No Name]'}" ${this.modified() ? '[Modified] ' : ''}${this.lineCount()} lines --${Math.floor(((this.cy + 1) * 100) / this.lines.length)}%--`;
      else if (k.key === 'v') this.msg = '[lab] visual mode is not simulated in this lab';
      return;
    }
    const key = k.key;
    if (this.pend === 'r') {
      this.pend = '';
      if ([...key].length === 1) {
        const n = Math.min(this.takeCount(), this.lines[this.cy].length - this.cx);
        if (n > 0 && this.lines[this.cy].length) {
          this.snap();
          const l = this.lines[this.cy];
          this.lines[this.cy] = l.slice(0, this.cx) + key.repeat(n) + l.slice(this.cx + n);
          this.cx += n - 1;
        }
      }
      this.count = '';
      return;
    }
    if (/^[1-9]$/.test(key) || (key === '0' && this.count)) { this.count += key; return; }
    const hasCount = this.count !== '';
    const n = this.takeCount();
    const pend = this.pend;
    this.pend = '';
    if (pend === 'Z') { if (key === 'Z') { if (this.modified()) { if (this.write(null, false)) this.quit(true); } else this.quit(true); } else if (key === 'Q') this.quit(true); return; }
    if (pend === 'g') { if (key === 'g') this.gotoLine(hasCount ? n : 1); return; }
    if (pend === 'd') {
      if (key === 'd') this.deleteLines(n);
      else if (key === 'w') this.deleteWord(n);
      return;
    }
    if (pend === 'y') { if (key === 'y') this.yankLines(n); return; }
    if (pend === 'c') {
      if (key === 'c') { this.snap(); this.yankRaw(n); const l = this.lines[this.cy]; void l; this.lines.splice(this.cy, Math.min(n, this.lines.length - this.cy), ''); this.cx = 0; this.startInsert(); }
      return;
    }
    switch (key) {
      case 'h': case 'ArrowLeft': case 'Backspace': for (let i = 0; i < n; i++) this.cx = stepL(this.lines[this.cy], this.cx); this.setGoal(); return;
      case 'l': case 'ArrowRight': case ' ': for (let i = 0; i < n; i++) { const nx = stepR(this.lines[this.cy], this.cx); if (nx < this.lines[this.cy].length) this.cx = nx; } this.setGoal(); return;
      case 'j': case 'ArrowDown': this.vmove(n); return;
      case 'k': case 'ArrowUp': this.vmove(-n); return;
      case 'Enter': this.vmove(n); this.cx = this.firstNonBlank(); this.setGoal(); return;
      case '0': case 'Home': this.cx = 0; this.setGoal(); return;
      case '^': this.cx = this.firstNonBlank(); this.setGoal(); return;
      case '$': case 'End': this.cx = lastStart(this.lines[this.cy]); this.goal = Infinity; return;
      case 'G': this.gotoLine(hasCount ? n : this.lines.length); return;
      case 'g': case 'Z': case 'd': case 'y': case 'c': case 'r': this.pend = key; if (hasCount) this.count = String(n); return;
      case 'w': for (let i = 0; i < n; i++) this.wordFwd(); return;
      case 'b': for (let i = 0; i < n; i++) this.wordBack(); return;
      case 'e': for (let i = 0; i < n; i++) this.wordEnd(); return;
      case 'PageDown': this.vmove(page); return;
      case 'PageUp': this.vmove(-page); return;
      case 'x': case 'Delete': this.deleteChars(n); return;
      case 'X': if (this.cx > 0) { this.snap(); const c = Math.min(n, this.cx); const l = this.lines[this.cy]; this.reg = { lines: [l.slice(this.cx - c, this.cx)], linewise: false }; this.lines[this.cy] = l.slice(0, this.cx - c) + l.slice(this.cx); this.cx -= c; } return;
      case 'D': this.snap(); this.reg = { lines: [this.lines[this.cy].slice(this.cx)], linewise: false }; this.lines[this.cy] = this.lines[this.cy].slice(0, this.cx); this.clamp(); return;
      case 'C': this.snap(); this.reg = { lines: [this.lines[this.cy].slice(this.cx)], linewise: false }; this.lines[this.cy] = this.lines[this.cy].slice(0, this.cx); this.startInsert(); return;
      case 's': this.deleteChars(n); this.snapInsertAt(true); return;
      case 'J': this.joinLines(Math.max(2, n)); return;
      case '~': this.toggleCase(n); return;
      case 'Y': this.yankLines(n); return;
      case 'p': this.paste(true, n); return;
      case 'P': this.paste(false, n); return;
      case 'u': this.swap(this.undoS, this.redoS, 'oldest'); return;
      case 'i': this.snap(); this.startInsert(); return;
      case 'a': this.snap(); this.cx = stepR(this.lines[this.cy], this.cx); this.startInsert(); return;
      case 'I': this.snap(); this.cx = this.firstNonBlank(); if (/^\s*$/.test(this.lines[this.cy])) this.cx = this.lines[this.cy].length; this.startInsert(); return;
      case 'A': this.snap(); this.cx = this.lines[this.cy].length; this.startInsert(); return;
      case 'o': case 'O': {
        this.snap();
        const at = key === 'o' ? this.cy + 1 : this.cy;
        this.lines.splice(at, 0, '');
        this.cy = at; this.cx = 0; this.empty = false;
        this.startInsert();
        return;
      }
      case ':': this.openCmd(':'); return;
      case '/': this.openCmd('/'); return;
      case '?': this.openCmd('?'); return;
      case 'n': this.search('', this.lastDir); return;
      case 'N': this.search('', (this.lastDir * -1) as 1 | -1); return;
      case 'v': case 'V': this.msg = '[lab] visual mode is not simulated in this lab'; return;
      default:
        if ([...key].length === 1 && !this.unsupportedShown.has(key)) {
          this.unsupportedShown.add(key);
          this.msg = `[lab] '${key}' is not simulated in this lab`;
        }
    }
  }

  private snapInsertAt(already: boolean): void { if (!already) this.snap(); this.startInsert(); }
  private takeCount(): number { const n = this.count ? Number(this.count) : 1; this.count = ''; return n; }

  private vmove(d: number): void {
    this.cy = Math.max(0, Math.min(this.lines.length - 1, this.cy + d));
    this.cx = this.goal === Infinity ? lastStart(this.lines[this.cy]) : this.xForVcol(this.lines[this.cy], this.goal);
    this.clamp();
  }
  private gotoLine(n: number): void {
    this.cy = Math.max(0, Math.min(this.lines.length - 1, n - 1));
    this.cx = this.firstNonBlank(); this.setGoal();
  }
  private deleteChars(n: number): void {
    const l = this.lines[this.cy];
    if (!l.length) return;
    this.snap();
    let end = this.cx;
    for (let i = 0; i < n; i++) end = stepR(l, end);
    this.reg = { lines: [l.slice(this.cx, end)], linewise: false };
    this.lines[this.cy] = l.slice(0, this.cx) + l.slice(end);
    this.clamp();
  }
  private yankRaw(n: number): void {
    this.reg = { lines: this.lines.slice(this.cy, this.cy + n), linewise: true };
  }
  private yankLines(n: number): void {
    this.yankRaw(n);
    if (this.reg!.lines.length > 2) this.msg = `${this.reg!.lines.length} lines yanked`;
  }
  private deleteLines(n: number): void {
    this.snap();
    this.yankRaw(n);
    const c = this.reg!.lines.length;
    this.lines.splice(this.cy, c);
    if (!this.lines.length) { this.lines = ['']; this.empty = true; }
    this.cy = Math.min(this.cy, this.lines.length - 1);
    this.cx = this.firstNonBlank(); this.setGoal();
    if (c > 2) this.msg = `${c} fewer lines`;
  }
  private deleteWord(n: number): void {
    this.snap();
    const l = this.lines[this.cy];
    let x = this.cx;
    for (let i = 0; i < n; i++) {
      if (x >= l.length) break;
      const isW = /\w/.test(l[x]);
      while (x < l.length && (isW ? /\w/.test(l[x]) : !/\w|\s/.test(l[x]))) x++;
      while (x < l.length && /\s/.test(l[x])) x++;
    }
    this.reg = { lines: [l.slice(this.cx, x)], linewise: false };
    this.lines[this.cy] = l.slice(0, this.cx) + l.slice(x);
    this.clamp();
  }
  private joinLines(n: number): void {
    if (this.cy + 1 >= this.lines.length) return;
    this.snap();
    for (let i = 1; i < n && this.cy + 1 < this.lines.length; i++) {
      const a = this.lines[this.cy], b = this.lines[this.cy + 1].replace(/^\s+/, '');
      const sep = a === '' || b === '' || /\s$/.test(a) ? '' : ' ';
      this.cx = a.length + (sep ? 0 : -1);
      this.lines.splice(this.cy, 2, a + sep + b);
    }
    this.cx = Math.max(0, this.cx); this.clamp();
  }
  private toggleCase(n: number): void {
    const l = this.lines[this.cy];
    if (!l.length) return;
    this.snap();
    const c = Math.min(n, l.length - this.cx);
    const seg = [...l.slice(this.cx, this.cx + c)].map((ch) => (ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase())).join('');
    this.lines[this.cy] = l.slice(0, this.cx) + seg + l.slice(this.cx + c);
    this.cx = Math.min(this.cx + c, Math.max(0, l.length - 1));
  }
  private paste(after: boolean, n: number): void {
    if (!this.reg) return;
    this.snap();
    this.empty = false;
    if (this.reg.linewise) {
      const block: string[] = [];
      for (let i = 0; i < n; i++) block.push(...this.reg.lines);
      const at = after ? this.cy + 1 : this.cy;
      this.lines.splice(at, 0, ...block);
      this.cy = at; this.cx = this.firstNonBlank(); this.setGoal();
      if (block.length > 2) this.msg = `${block.length} more lines`;
    } else {
      const text = this.reg.lines.join('\n').repeat(n);
      const l = this.lines[this.cy];
      const at = after && l.length ? stepR(l, this.cx) : this.cx;
      this.lines[this.cy] = l.slice(0, at) + text + l.slice(at);
      this.cx = at + text.length; this.cx = stepL(this.lines[this.cy], this.cx); this.clamp(); this.setGoal();
    }
  }
  private wordFwd(): void {
    let { cy: y, cx: x } = this;
    const l = this.lines[y];
    if (x < l.length) {
      const isW = /\w/.test(l[x]);
      while (x < l.length && (isW ? /\w/.test(l[x]) : !/\w|\s/.test(l[x]))) x++;
    }
    for (;;) {
      const ln = this.lines[y];
      while (x < ln.length && /\s/.test(ln[x])) x++;
      if (x < ln.length || y + 1 >= this.lines.length) break;
      y++; x = 0;
      if (this.lines[y] === '') break;
    }
    this.cy = y; this.cx = x; this.clamp(); this.setGoal();
  }
  private wordBack(): void {
    let { cy: y, cx: x } = this;
    for (;;) {
      if (x === 0) { if (y === 0) break; y--; x = this.lines[y].length; if (x === 0) break; }
      const l = this.lines[y];
      while (x > 0 && /\s/.test(l[x - 1])) x--;
      if (x > 0) break;
    }
    const l = this.lines[y];
    if (x > 0) {
      const isW = /\w/.test(l[x - 1]);
      while (x > 0 && (isW ? /\w/.test(l[x - 1]) : !/\w|\s/.test(l[x - 1]))) x--;
    }
    this.cy = y; this.cx = x; this.clamp(); this.setGoal();
  }
  private wordEnd(): void {
    let { cy: y, cx: x } = this;
    x++;
    for (;;) {
      const l = this.lines[y];
      while (x < l.length && /\s/.test(l[x])) x++;
      if (x < l.length) break;
      if (y + 1 >= this.lines.length) { x = Math.max(0, l.length - 1); break; }
      y++; x = 0;
    }
    const l = this.lines[y];
    if (x < l.length) {
      const isW = /\w/.test(l[x]);
      while (x + 1 < l.length && (isW ? /\w/.test(l[x + 1]) : !/\w|\s/.test(l[x + 1]))) x++;
    }
    this.cy = y; this.cx = x; this.clamp(); this.setGoal();
  }
}
