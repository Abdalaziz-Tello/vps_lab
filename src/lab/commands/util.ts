// Helpers shared by the file and text commands.
import { FsError } from '../types';
import type { Ctx, FsNode } from '../types';
import { readFileForCtx, strerror } from '../core/devices';
import { gnuInvalid } from '../core/flags';
import type { FlagSpec } from '../core/flags';

/** coreutils quoteaf(): ASCII quotes (`'x'`), as ls, rm, cp, mv, touch, ln, rmdir, stat print them. */
export const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
/** coreutils quote() in a UTF-8 locale (and findutils): curly quotes, as mkdir and find print them. */
export const cq = (s: string): string => `‘${s}’`;

export const abs = (ctx: Ctx, p: string): string => ctx.m.fs.resolve(ctx.cwd, p);

export function emitRead(ctx: Ctx, p: string): void {
  ctx.m.emit({ t: 'read', path: abs(ctx, p), at: ctx.m.now() });
}

/** Run `f`; FsError becomes its strerror text, anything else is rethrown. */
export function fsTry<T>(f: () => T): { v: T } | { err: string; code: FsError['code'] } {
  try { return { v: f() }; } catch (e) {
    if (e instanceof FsError) return { err: strerror(e.code), code: e.code };
    throw e;
  }
}

const enc = new TextEncoder();
/** Size in bytes as `ls -l` shows it: UTF-8 length of files, 4096 for directories, target length for links. */
export function sizeOf(n: FsNode): number {
  if (n.kind === 'dir') return 4096;
  if (n.kind === 'link') return n.target.length;
  return enc.encode(n.data).length;
}

export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `Nov 30 10:00` for files younger than ~6 months, `Nov 30  2025` otherwise (UTC, like the lab clock). */
export function lsDate(mtime: number, now: number): string {
  const d = new Date(mtime);
  const day = String(d.getUTCDate()).padStart(2, ' ');
  const old = mtime < now - 15_778_476_000 || mtime > now + 3_600_000;
  const tail = old
    ? ` ${d.getUTCFullYear()}`
    : `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  return `${MONTHS[d.getUTCMonth()]} ${day} ${tail}`;
}

/** `-rwxr-xr-x` style mode string. */
export function modeString(n: { kind: string; mode: number }): string {
  const t = n.kind === 'dir' ? 'd' : n.kind === 'link' ? 'l' : '-';
  const m = n.mode;
  const tri = (sh: number, special: number, ch: string) => {
    const r = m >> sh & 4 ? 'r' : '-';
    const w = m >> sh & 2 ? 'w' : '-';
    const x = m >> sh & 1;
    const sp = m & special;
    const xc = sp ? (x ? ch : ch.toUpperCase()) : x ? 'x' : '-';
    return r + w + xc;
  };
  return t + tri(6, 0o4000, 's') + tri(3, 0o2000, 's') + tri(0, 0o1000, 't');
}

/** Read text from a path, `-` meaning stdin. Throws FsError. */
export function readInput(ctx: Ctx, p: string): string {
  return p === '-' ? ctx.stdin : readFileForCtx(ctx, p);
}

export function nodeAt(ctx: Ctx, p: string, follow = true): FsNode | null {
  const r = fsTry(() => follow ? ctx.m.fs.stat(abs(ctx, p)) : ctx.m.fs.lstat(abs(ctx, p)));
  return 'v' in r ? r.v : null;
}

export function baseName(p: string): string {
  const t = p.replace(/\/+$/, '');
  if (!t) return p ? '/' : '';
  return t.slice(t.lastIndexOf('/') + 1);
}
export function dirName(p: string): string {
  const t = p.replace(/\/+$/, '');
  if (!t) return p ? '/' : '.';
  const i = t.lastIndexOf('/');
  if (i < 0) return '.';
  return t.slice(0, i).replace(/\/+$/, '') || '/';
}

export function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`;
}

/** Print the flag-parse error or the unsimulated-option notes; returns an exit code if parsing failed. */
export function flagProblems(ctx: Ctx, f: { error?: string; notes: string[] }): number | null {
  if (f.error) { ctx.err(f.error + '\n'); return 2; }
  for (const n of f.notes) ctx.note(n);
  return null;
}

/** FlagSpec with GNU-style invalid-option text. */
export const spec = (cmd: string, known: string, real: string, extra: Partial<FlagSpec> = {}): FlagSpec =>
  ({ cmd, known, real, invalid: gnuInvalid(cmd), ...extra });

const p2 = (n: number, w = 2) => String(n).padStart(w, '0');
/** `2026-11-30 10:00:00.000000000 +0000` as stat and diff print it (UTC). */
export function stamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}.000000000 +0000`;
}

/**
 * Pull every `-e VALUE` / `-eVALUE` / `--long=VALUE` / `--long VALUE` out of argv (parseFlags keeps only the last value).
 * Clustered short flags ending in e (`-ie PAT`) leave their other letters behind.
 */
export function takeMulti(argv: string[], short: string, longs: string[]): { values: string[]; rest: string[] } {
  const values: string[] = [];
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { rest.push(...argv.slice(i)); break; }
    const lng = longs.find((l) => a === `--${l}` || a.startsWith(`--${l}=`));
    if (lng) {
      if (a.includes('=')) values.push(a.slice(a.indexOf('=') + 1));
      else if (i + 1 < argv.length) values.push(argv[++i]);
      continue;
    }
    const m = !a.startsWith('--') && a.startsWith('-') ? new RegExp(`^-([A-Za-z]*)${short}(.*)$`).exec(a) : null;
    if (m) {
      if (m[1]) rest.push('-' + m[1]);
      if (m[2]) values.push(m[2]);
      else if (i + 1 < argv.length) values.push(argv[++i]);
      continue;
    }
    rest.push(a);
  }
  return { values, rest };
}

/**
 * When stdin is the terminal and the command wants it, read lines (echoed by the tty) until Ctrl+D.
 * Returns false when Ctrl+C cut it short; ctx.stdin then holds what was typed so far.
 */
export async function fillStdin(ctx: Ctx, wanted = true): Promise<boolean> {
  if (!wanted || !ctx.stdinTty || ctx.stdin) return true;
  let text = '';
  for (;;) {
    const line = await ctx.tty.readLine('', { echoNewline: true });
    if (line === null) break;
    text += line + '\n';
  }
  ctx.stdin = text;
  return !ctx.tty.interrupted();
}
