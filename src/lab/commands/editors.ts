// nano, vim (vi, view) and the `editor` alternative. The apps live in src/lab/apps/.
import { FsError } from '../types';
import type { Ctx } from '../types';
import { register } from '../shell/registry';
import { strerror } from '../core/devices';
import { Nano } from '../apps/nano';
import { Vim } from '../apps/vim';
import { abs, emitRead } from './util';

type Opened =
  | { kind: 'ok'; content: string; exists: boolean; writable: boolean }
  | { kind: 'dir' }
  | { kind: 'error'; text: string };

function openFile(ctx: Ctx, path: string): Opened {
  const fs = ctx.m.fs;
  const full = abs(ctx, path);
  let node;
  try { node = fs.stat(full, ctx.cred); } catch (e) {
    if (!(e instanceof FsError)) throw e;
    if (e.code === 'ENOENT') return { kind: 'ok', content: '', exists: false, writable: true };
    return { kind: 'error', text: strerror(e.code) };
  }
  if (node.kind === 'dir') return { kind: 'dir' };
  emitRead(ctx, path);
  try { return { kind: 'ok', content: fs.readFile(full, ctx.cred), exists: true, writable: fs.can(node, ctx.cred, 'w') }; } catch (e) {
    if (!(e instanceof FsError)) throw e;
    return { kind: 'error', text: strerror(e.code) };
  }
}

/** Write through the VFS as the caller: new files get the shell umask, existing ones keep mode and owner. */
function saver(ctx: Ctx): (path: string, data: string) => string | null {
  return (path, data) => {
    try {
      ctx.m.fs.writeFile(abs(ctx, path), data, ctx.cred, { mode: 0o666 & ~ctx.umask });
      return null;
    } catch (e) {
      if (e instanceof FsError) return strerror(e.code);
      throw e;
    }
  };
}

const exists = (ctx: Ctx) => (p: string): boolean => ctx.m.fs.exists(abs(ctx, p));

/** Split argv into option words and file names; `+N` jump arguments are dropped. */
function split(ctx: Ctx, cmd: string, okFlags: string, withValue = ''): { flags: Set<string>; files: string[]; bad: string | null; values: Record<string, string> } {
  const flags = new Set<string>();
  const values: Record<string, string> = {};
  const files: string[] = [];
  let bad: string | null = null;
  let rest = false;
  const argv = ctx.argv.slice(1);
  for (let ai = 0; ai < argv.length; ai++) {
    const a = argv[ai];
    if (rest || a === '-' || !a.startsWith('-')) { if (!/^\+\d*$/.test(a) || rest) files.push(a); continue; }
    if (a === '--') { rest = true; continue; }
    if (a.startsWith('--')) { bad ??= `${cmd}: unrecognized option '${a}'`; continue; }
    for (let ci = 1; ci < a.length; ci++) {
      const c = a[ci];
      if (withValue.includes(c)) {
        const v = ci + 1 < a.length ? a.slice(ci + 1) : argv[++ai];
        if (v === undefined) { bad ??= `${cmd}: option requires an argument -- '${c}'`; break; }
        values[c] = v;
        if (!okFlags.includes(c)) ctx.note(`option -${c} is not simulated in this lab`);
        break;
      }
      if (okFlags.includes(c)) flags.add(c);
      else if (/[A-Za-z0-9]/.test(c)) ctx.note(`option -${c} is not simulated in this lab`);
      else bad ??= `${cmd}: invalid option -- '${c}'`;
    }
  }
  return { flags, files, bad, values };
}

const NANO_VERSION = ' GNU nano, version 7.2\n (C) 1999-2011, 2013-2023 Free Software Foundation, Inc.\n (C) 2014-2023 the contributors to nano\n Compiled options: --disable-libmagic --enable-utf8\n';
const NANO_HELP = `Usage: nano [OPTIONS] [[+LINE[,COLUMN]] FILE]...

To place the cursor on a specific line of a file, put the line number with
a '+' before the filename.  The column number can be added after a comma.
When a filename is '-', nano reads data from standard input.

Option\t\tLong option\t\tMeaning
 -T <#cols>\t--tabsize=<#cols>\tSet width of a tab to #cols columns
 -V\t\t--version\t\tPrint version information and exit
 -h, -?\t\t--help\t\t\tShow this help text and exit
`;

async function nanoMain(ctx: Ctx): Promise<number> {
  const args = ctx.argv.slice(1);
  if (args.includes('--version') || args.includes('-V')) { ctx.out(NANO_VERSION); return 0; }
  if (args.includes('--help') || args.includes('-h') || args.includes('-?')) { ctx.out(NANO_HELP); return 0; }
  const a = split(ctx, 'nano', 'T', 'TrYoDIXEQ');
  if (a.bad) { ctx.err(`${a.bad}\nUsage: nano [OPTIONS] [[+LINE[,COLUMN]] FILE]...\n`); return 1; }
  if (a.files.length > 1) ctx.note('only the first file is opened (multiple buffers are not simulated)');
  const path = a.files[0] ?? null;
  const tabsize = a.values.T !== undefined && /^\d+$/.test(a.values.T) ? Number(a.values.T) : undefined;
  if (a.values.T !== undefined && tabsize === undefined) { ctx.err(`Requested tab size "${a.values.T}" is invalid\n`); return 1; }
  const base = { tabsize, save: saver(ctx), exists: exists(ctx), read: (p: string) => {
    try { return { data: ctx.m.fs.readFile(abs(ctx, p), ctx.cred) }; } catch (e) {
      if (e instanceof FsError) return { error: strerror(e.code) };
      throw e;
    }
  } };
  let app: Nano;
  if (path === null) app = new Nano({ ...base, path: null, content: '', readonly: false });
  else {
    const r = openFile(ctx, path);
    if (r.kind === 'dir') app = new Nano({ ...base, path: null, content: '', readonly: false, message: `"${path}" is a directory` });
    else if (r.kind === 'error') app = new Nano({ ...base, path, content: '', readonly: false, message: `Error reading ${path}: ${r.text}` });
    else app = new Nano({ ...base, path, content: r.content, readonly: r.exists && !r.writable, message: r.exists ? undefined : 'New File' });
  }
  await ctx.tty.runFullscreen(app);
  return 0;
}

function vimMain(name: string, viewMode: boolean) {
  return async (ctx: Ctx): Promise<number> => {
    const a = split(ctx, name, 'R');
    if (a.bad) { ctx.err(`${a.bad}\nMore info with: "vim -h"\n`); return 1; }
    if (a.files.length > 1) ctx.note('only the first file is opened (multiple buffers are not simulated)');
    const path = a.files[0] ?? null;
    const readonlyFlag = viewMode || a.flags.has('R');
    const base = { save: saver(ctx), fileExists: exists(ctx), readonly: readonlyFlag };
    let app: Vim;
    if (path === null) app = new Vim({ ...base, path: null, content: '', exists: false });
    else {
      const r = openFile(ctx, path);
      if (r.kind === 'dir') app = new Vim({ ...base, path, content: '', exists: true, message: `"${path}" is a directory` });
      else if (r.kind === 'error') app = new Vim({ ...base, path, content: '', exists: true, message: `"${path}" [${r.text === 'Permission denied' ? 'Permission Denied' : r.text}]` });
      else app = new Vim({ ...base, readonly: readonlyFlag || (r.exists && !r.writable), path, content: r.content, exists: r.exists });
    }
    await ctx.tty.runFullscreen(app);
    return 0;
  };
}

register('nano', nanoMain, { pkg: 'nano' });
register('editor', nanoMain, { pkg: 'nano', path: '/usr/bin/editor' });
register('vim', vimMain('vim', false), { pkg: 'vim' });
register('vi', vimMain('vi', false), { pkg: 'vim' });
register('view', vimMain('view', true), { pkg: 'vim' });
