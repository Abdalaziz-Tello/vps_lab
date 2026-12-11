// Shared by the nano and vim apps: column math, code-point stepping and redraw batching.

/** One entry per terminal column: tabs become spaces, control characters `^A` (two cells), other code points one cell. */
export function cells(line: string, tab: number): string[] {
  const out: string[] = [];
  for (const ch of line) {
    if (ch === '\t') { const n = tab - (out.length % tab); for (let i = 0; i < n; i++) out.push(' '); } else if (ch < ' ' || ch === '\x7f') out.push('^', ch === '\x7f' ? '?' : String.fromCharCode(ch.charCodeAt(0) + 64));
    else out.push(ch);
  }
  return out;
}

/** Screen column of UTF-16 index `x`. */
export function vcol(line: string, x: number, tab: number): number {
  return cells(line.slice(0, x), tab).length;
}

/** Largest index whose column does not pass `goal`. */
export function xForVcol(line: string, goal: number, tab: number): number {
  let c = 0, i = 0;
  while (i < line.length) {
    const cp = line.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const w = ch === '\t' ? tab - (c % tab) : cells(ch, tab).length;
    if (c + w > goal) return i;
    c += w;
    i += ch.length;
  }
  return line.length;
}

/** Index of the code point before `x` (0 at the start). */
export function stepL(line: string, x: number): number {
  if (x <= 0) return 0;
  const lo = line.charCodeAt(x - 1);
  return x >= 2 && lo >= 0xdc00 && lo <= 0xdfff && line.charCodeAt(x - 2) >= 0xd800 && line.charCodeAt(x - 2) <= 0xdbff ? x - 2 : x - 1;
}
/** Index after the code point at `x` (line length at the end). */
export function stepR(line: string, x: number): number {
  if (x >= line.length) return line.length;
  return x + (line.codePointAt(x)! > 0xffff ? 2 : 1);
}
/** Index of the last code point (0 for an empty line). */
export function lastStart(line: string): number { return stepL(line, line.length); }

/** Coalesces many invalidate() calls in one tick into a single draw. */
export class Redraw {
  private pending = false;
  constructor(private draw: () => void, private stopped: () => boolean) {}
  invalidate(): void {
    if (this.pending || this.stopped()) return;
    this.pending = true;
    queueMicrotask(() => { this.pending = false; if (!this.stopped()) this.draw(); });
  }
}

/** Undo snapshot of a text buffer. */
export interface BufSnap { lines: string[]; cy: number; cx: number }
