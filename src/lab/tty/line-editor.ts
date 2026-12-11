// Readline for the lab terminal: editing keys, history, Tab completion, Ctrl+C/D, paste queueing.
import type { Key } from '../types';
import { mapKeys, stripPasteMarkers } from './keys';

export interface EditorOptions {
  /** Live history array (oldest first); the Shell appends to it, the editor only reads. */
  history: string[];
  /** Candidates for the word ending at `cursor`, each a full replacement for that word (see wordStart). */
  complete(line: string, cursor: number): Promise<string[]>;
  cols?: () => number;
  /** Ctrl+C pressed while no read is active (a command is running). */
  onInterrupt?: () => void;
}

type QKey = Key & { paste?: boolean };
interface Active {
  prompt: string; secret: boolean; echoNewline: boolean;
  /** Plain prompts (`read`, Y/n, passwords) get no history recall and no completion. */
  plain: boolean; pw: number;
  resolve(v: string | null): void;
  buf: string; cur: number; hist: number; draft: string; lastTab: boolean;
}

/** Index where the word ending at `cursor` starts (whitespace separated, `\ ` escapes a space). */
export function wordStart(line: string, cursor: number): number {
  let i = cursor;
  while (i > 0 && !(/\s/.test(line[i - 1]) && line[i - 2] !== '\\')) i--;
  return i;
}

function commonPrefix(xs: string[]): string {
  let p = xs[0];
  for (const x of xs) { while (!x.startsWith(p)) p = p.slice(0, -1); }
  return p;
}

export function formatColumns(items: string[], width: number): string {
  const w = Math.max(...items.map((s) => s.length)) + 2;
  const ncols = Math.max(1, Math.floor(width / w));
  const nrows = Math.ceil(items.length / ncols);
  const rows: string[] = [];
  for (let r = 0; r < nrows; r++) {
    let line = '';
    for (let c = 0; c < ncols; c++) {
      const s = items[c * nrows + r];
      if (s === undefined) continue;
      line += s.padEnd(w);
    }
    rows.push(line.trimEnd());
  }
  return rows.join('\r\n');
}

const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
const crlf = (s: string) => s.replace(/\r?\n/g, '\r\n');

/** The quote character still open at the end of `text`, or null. */
export function openQuote(text: string): string | null {
  let q: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q === "'") { if (c === "'") q = null; continue; }
    if (c === '\\') { i++; continue; }
    if (q === '"') { if (c === '"') q = null; continue; }
    if (c === '"' || c === "'") q = c;
  }
  return q;
}

/**
 * One-line form of a multi-line history entry, like bash's cmdhist: newlines between commands become `; `,
 * after a trailing `|`, `&&` or `||` a space; newlines inside quotes stay. Here-documents keep all their lines.
 */
export function flattenHistory(entry: string): string {
  if (!entry.includes('\n')) return entry;
  if (/(?:^|[^<])<<(?!<)/.test(entry)) return entry; // a here-document only works on its own lines

  let out = '';
  let q: string | null = null;
  for (let i = 0; i < entry.length; i++) {
    const c = entry[i];
    if (c === '\n' && q === null) {
      out = out.trimEnd();
      out += /(\|\||&&|\|)$/.test(out) ? ' ' : '; ';
      continue;
    }
    out += c;
    if (q === "'") { if (c === "'") q = null; continue; }
    if (c === '\\' && i + 1 < entry.length) { out += entry[++i]; continue; }
    if (q === '"') { if (c === '"') q = null; continue; }
    if (c === '"' || c === "'") q = c;
  }
  return out;
}

export class LineEditor {
  /** How the last read ended when it resolved null: Ctrl+C or Ctrl+D. */
  lastEnd: 'intr' | 'eof' | null = null;
  private a: Active | null = null;
  private queue: QKey[] = [];

  constructor(private write: (s: string) => void, private o: EditorOptions) {}

  /** True while a read() is waiting for input. */
  get reading(): boolean { return this.a !== null; }

  /** At the shell's own prompt (not a password, Y/n or `read` prompt of a running command), typed text or not. */
  get atPrompt(): boolean { return this.a !== null && !this.a.plain; }

  /** Ends the pending read like Ctrl+C but prints nothing (the caller writes what happened). */
  abort(): void {
    if (!this.a) return;
    this.moveTo(this.a.buf.length);
    this.lastEnd = 'intr';
    this.finish(null);
  }

  /** At the shell's own prompt with nothing typed: no command runs, no password or Y/n prompt waits (popups may open). */
  get atEmptyPrompt(): boolean { return this.a !== null && !this.a.plain && this.a.buf === ''; }
  private idleCbs: (() => void)[] = [];
  /** Called whenever atEmptyPrompt becomes true (a new prompt, or the typed line was erased). */
  onIdle(cb: () => void): void { this.idleCbs.push(cb); }
  private idle(): void {
    if (!this.atEmptyPrompt) return;
    for (const cb of this.idleCbs) { try { cb(); } catch { /* a UI callback never breaks the editor */ } }
  }

  /** Raw chunks from xterm onData (typed keys, escape sequences or pasted text). */
  feed(data: string): void {
    const { text, paste: bracketed } = stripPasteMarkers(data);
    const keys: QKey[] = mapKeys(text);
    const paste = bracketed || (keys.length > 1 && keys.some((x) => x.key === 'Enter'));
    for (const key of keys) {
      if (paste) key.paste = true;
      if (this.a) { this.handle(key); continue; }
      if (key.ctrl && key.key === 'c') {
        // Like a tty: SIGINT flushes typed-ahead input.
        this.queue = [];
        this.write('^C\r\n');
        this.o.onInterrupt?.();
      } else this.queue.push(key);
    }
  }

  read(prompt: string, secret = false, echoNewline = true, plain = secret): Promise<string | null> {
    return new Promise((resolve) => {
      const last = prompt.slice(prompt.lastIndexOf('\n') + 1);
      this.a = { prompt, secret, echoNewline, plain: plain || secret, pw: stripAnsi(last).length, resolve, buf: '', cur: 0, hist: this.o.history.length, draft: '', lastTab: false };
      this.lastEnd = null;
      this.write(prompt);
      if (this.pos(0).wrapped) this.write(' \r');
      while (this.a && this.queue.length) this.handle(this.queue.shift()!);
      this.idle();
    });
  }

  // ----- rendering -----
  // The screen position of buffer index i is computed from the visible prompt width, the buffer text and the
  // terminal width. A line that ends exactly at the last column is followed by ' \r' so the cursor sits on the
  // next row (xterm would otherwise keep it in the "pending wrap" state).
  private get cols(): number { return Math.max(2, this.o.cols?.() ?? 80); }

  private pos(i: number): { row: number; col: number; wrapped: boolean } {
    const a = this.a!;
    const cols = this.cols;
    let row = Math.floor(a.pw / cols);
    let col = a.pw % cols;
    let wrapped = a.pw > 0 && col === 0;
    for (let k = 0; k < i; k++) {
      if (a.buf[k] === '\n') { row++; col = 0; wrapped = false; continue; }
      col++;
      wrapped = false;
      if (col === cols) { row++; col = 0; wrapped = true; }
    }
    return { row, col, wrapped };
  }

  private out(s: string): void { if (!this.a!.secret) this.write(s); }

  private moveTo(i: number): void {
    const a = this.a!;
    if (!a.secret && i !== a.cur) {
      const f = this.pos(a.cur);
      const t = this.pos(i);
      if (t.row < f.row) this.write(`\x1b[${f.row - t.row}A`);
      else if (t.row > f.row) this.write(`\x1b[${t.row - f.row}B`);
      if (t.row === f.row) {
        if (t.col < f.col) this.write(`\x1b[${f.col - t.col}D`);
        else if (t.col > f.col) this.write(`\x1b[${t.col - f.col}C`);
      } else {
        this.write('\r' + (t.col ? `\x1b[${t.col}C` : ''));
      }
    }
    a.cur = i;
  }

  /** Rewrite the buffer from the cursor to its end (clearing what is left below if `erase`), cursor ends at `target`. */
  private tail(target: number, erase = false): void {
    const a = this.a!;
    if (!a.secret) {
      const text = a.buf.slice(a.cur);
      this.write(crlf(text));
      if (text && this.pos(a.buf.length).wrapped) this.write(' \r');
      if (erase) this.write('\x1b[J');
    }
    a.cur = a.buf.length;
    this.moveTo(target);
  }

  private replace(from: number, to: number, text: string, cursor = from + text.length): void {
    const a = this.a!;
    this.moveTo(from);
    const had = a.buf !== '';
    a.buf = a.buf.slice(0, from) + text + a.buf.slice(to);
    this.tail(cursor, to - from > text.length);
    if (had && a.buf === '') this.idle();
  }

  /** Newline after the line, unless the cursor is already at the start of the next row. */
  private endNewline(): string {
    const a = this.a!;
    const wrapped = a.secret ? this.pos(0).wrapped : this.pos(a.buf.length).wrapped;
    return wrapped ? '' : '\r\n';
  }

  private finish(v: string | null): void {
    const a = this.a!;
    this.a = null;
    a.resolve(v);
  }

  // ----- keys -----
  private handle(key: QKey): void {
    const a = this.a!;
    const wasTab = a.lastTab;
    a.lastTab = false;
    const { buf, cur } = a;
    if (key.ctrl && !key.alt) {
      switch (key.key) {
        case 'c': this.moveTo(buf.length); this.write('^C\r\n'); this.lastEnd = 'intr'; this.finish(null); return;
        case 'd':
          if (!buf) { this.lastEnd = 'eof'; this.finish(null); return; }
          if (cur < buf.length) this.replace(cur, cur + 1, '', cur);
          return;
        case 'a': this.moveTo(0); return;
        case 'e': this.moveTo(buf.length); return;
        case 'u': this.replace(0, cur, '', 0); return;
        case 'k': this.replace(cur, buf.length, '', cur); return;
        case 'w': {
          let i = cur;
          while (i > 0 && /\s/.test(buf[i - 1])) i--;
          while (i > 0 && !/\s/.test(buf[i - 1])) i--;
          this.replace(i, cur, '', i);
          return;
        }
        case 'l':
          this.write('\x1b[2J\x1b[H' + a.prompt);
          if (this.pos(0).wrapped) this.write(' \r');
          a.cur = 0;
          this.tail(cur);
          return;
        case 'ArrowLeft': this.moveTo(this.wordLeft()); return;
        case 'ArrowRight': this.moveTo(this.wordRight()); return;
        default: return;
      }
    }
    switch (key.key) {
      case 'Enter':
        this.moveTo(buf.length);
        if (a.echoNewline) this.write(this.endNewline());
        this.finish(buf);
        return;
      case 'Backspace': if (cur > 0) this.replace(cur - 1, cur, '', cur - 1); return;
      case 'Delete': if (cur < buf.length) this.replace(cur, cur + 1, '', cur); return;
      case 'ArrowLeft': this.moveTo(key.alt ? this.wordLeft() : Math.max(0, cur - 1)); return;
      case 'ArrowRight': this.moveTo(key.alt ? this.wordRight() : Math.min(buf.length, cur + 1)); return;
      case 'Home': this.moveTo(0); return;
      case 'End': this.moveTo(buf.length); return;
      case 'ArrowUp': if (!a.plain) this.recall(-1); return;
      case 'ArrowDown': if (!a.plain) this.recall(1); return;
      case 'Tab':
        if (key.paste) this.insert('\t');
        else if (!a.plain) void this.tab(wasTab);
        return;
      default:
        if (key.alt) {
          if (key.key === 'b') this.moveTo(this.wordLeft());
          else if (key.key === 'f') this.moveTo(this.wordRight());
          return;
        }
        if ([...key.key].length === 1) this.insert(key.key);
    }
  }

  private wordLeft(): number {
    const { buf, cur } = this.a!;
    let i = cur;
    while (i > 0 && /\s/.test(buf[i - 1])) i--;
    while (i > 0 && !/\s/.test(buf[i - 1])) i--;
    return i;
  }

  private wordRight(): number {
    const { buf, cur } = this.a!;
    let i = cur;
    while (i < buf.length && /\s/.test(buf[i])) i++;
    while (i < buf.length && !/\s/.test(buf[i])) i++;
    return i;
  }

  private insert(s: string): void {
    const a = this.a!;
    this.replace(a.cur, a.cur, s);
  }

  private recall(dir: -1 | 1): void {
    const a = this.a!;
    const h = this.o.history;
    const next = a.hist + dir;
    if (next < 0 || next > h.length) return;
    if (a.hist === h.length) a.draft = a.buf;
    a.hist = next;
    const text = next === h.length ? a.draft : flattenHistory(h[next]);
    this.replace(0, a.buf.length, text);
  }

  private async tab(second: boolean): Promise<void> {
    const a = this.a!;
    const { buf, cur } = a;
    const start = wordStart(buf, cur);
    const word = buf.slice(start, cur);
    let cands: string[];
    try { cands = await this.o.complete(buf, cur); } catch { cands = []; }
    // The user may have typed or pressed Enter while we waited.
    if (this.a !== a || a.buf !== buf || a.cur !== cur) return;
    cands = [...new Set(cands)].sort();
    if (!cands.length) return;
    if (cands.length === 1) {
      const c = cands[0];
      this.replace(start, cur, c + (c.endsWith('/') ? '' : ' '));
      return;
    }
    const p = commonPrefix(cands);
    if (p.length > word.length) {
      this.replace(start, cur, p);
      a.lastTab = true;
      return;
    }
    if (!second) { a.lastTab = true; return; }
    this.moveTo(buf.length);
    const shown = cands.map((c) => c.slice(c.lastIndexOf('/', c.length - 2) + 1));
    this.write(this.endNewline() + formatColumns(shown, this.cols) + '\r\n' + a.prompt);
    if (this.pos(0).wrapped) this.write(' \r');
    a.cur = 0;
    this.tail(cur);
  }
}
