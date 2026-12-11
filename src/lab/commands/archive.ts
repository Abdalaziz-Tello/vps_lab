// tar, gzip/gunzip/zcat, zip, unzip. Archives are simulated: the VFS file holds a marker line plus
// JSON (so `file x.tgz` says gzip, `ls -l` shows a size), not real compressed bytes.
import { FsError } from '../types';
import type { Ctx } from '../types';
import { register } from '../shell/registry';
import { gnuInvalid, parseFlags } from '../core/flags';
import { getUserById, groupNameOf } from '../core/users';
import { readFileForCtx, strerror } from '../core/devices';
import { abs, emitRead, fsTry, fillStdin, joinPath, modeString, nodeAt } from './util';

export const TAR_MAGIC = 'LABTAR\n';
export const GZ_MAGIC = 'LABGZ\n';
export const ZIP_MAGIC = 'LABZIP\n';

interface Member { p: string; k: 'f' | 'd' | 'l'; mode: number; uid: number; gid: number; mtime: number; data?: string; target?: string }

const pack = (magic: string, ms: Member[]) => magic + JSON.stringify(ms);
function unpack(magic: string, text: string): Member[] | null {
  if (!text.startsWith(magic)) return null;
  try { const v = JSON.parse(text.slice(magic.length)); return Array.isArray(v) ? v : null; } catch { return null; }
}

function sizeOfMember(m: Member): number { return m.k === 'f' ? new TextEncoder().encode(m.data ?? '').length : m.k === 'l' ? (m.target ?? '').length : 0; }

/** Gather `disp` (and, if `recurse`, everything below it) as archive members; paths as typed (no leading slash). */
function gather(ctx: Ctx, disp: string, recurse: boolean, out: Member[], errors: { missing: string[] }): void {
  const p = abs(ctx, disp);
  const r = fsTry(() => ctx.m.fs.lstat(p, ctx.cred));
  if ('err' in r) { errors.missing.push(`${disp}: Cannot stat: ${r.err}`); return; }
  const n = r.v;
  const name = disp.replace(/^\/+/, '').replace(/^(\.\/)+/, '').replace(/\/+$/, '') || '.';
  const base = { mode: n.mode, uid: n.uid, gid: n.gid, mtime: n.mtime };
  if (n.kind === 'dir') {
    out.push({ ...base, p: name + '/', k: 'd' });
    if (!recurse) return;
    const names = fsTry(() => ctx.m.fs.readdir(p, ctx.cred));
    if ('err' in names) { errors.missing.push(`${disp}: Cannot open: ${names.err}`); return; }
    for (const nm of names.v) gather(ctx, joinPath(disp, nm), true, out, errors);
  } else if (n.kind === 'link') out.push({ ...base, p: name, k: 'l', target: n.target });
  else {
    const rd = fsTry(() => ctx.m.fs.readFile(p, ctx.cred));
    if ('err' in rd) { errors.missing.push(`${disp}: Cannot open: ${rd.err}`); return; }
    out.push({ ...base, p: name, k: 'f', data: rd.v });
  }
}

/** Create members' tree under `base`; returns names created (for -v). Applies owner only when running as root. */
function restore(ctx: Ctx, base: string, m: Member, keepOwner: boolean, alwaysUmask = false): string | null {
  const fs = ctx.m.fs;
  const full = fs.resolve(base, m.p);
  const parent = full.slice(0, full.lastIndexOf('/')) || '/';
  let err: string | null = null;
  const pm = fsTry(() => fs.mkdir(parent, ctx.cred, { parents: true }));
  if ('err' in pm) return pm.err;
  const existing = nodeAt(ctx, full, false);
  if (m.k === 'd') {
    if (!existing) { const r = fsTry(() => fs.mkdir(full, ctx.cred)); if ('err' in r) return r.err; }
    else if (existing.kind !== 'dir') return 'Cannot mkdir: File exists';
  } else if (m.k === 'l') {
    if (existing) fsTry(() => fs.unlink(full, ctx.cred));
    const r = fsTry(() => fs.symlink(m.target ?? '', full, ctx.cred));
    if ('err' in r) err = r.err;
  } else {
    if (existing?.kind === 'link') fsTry(() => fs.unlink(full, ctx.cred));
    const r = fsTry(() => fs.writeFile(full, m.data ?? '', ctx.cred, { mode: m.mode & 0o7777 }));
    if ('err' in r) err = r.err;
  }
  if (err) return err;
  const node = nodeAt(ctx, full, false);
  if (node && m.k !== 'l') {
    node.mode = ctx.cred.uid === 0 && !alwaysUmask ? m.mode & 0o7777 : m.mode & 0o777 & ~ctx.umask;
    node.mtime = m.mtime;
    if (keepOwner && ctx.cred.uid === 0) { node.uid = m.uid; node.gid = m.gid; }
  }
  return null;
}

// ---------- tar ----------
register('tar', async (ctx) => {
  let argv = ctx.argv.slice(1);
  // old style: `tar czf a.tgz dir`
  if (argv[0] && /^[a-zA-Z]+$/.test(argv[0]) && !argv[0].startsWith('-')) argv = ['-' + argv[0], ...argv.slice(1)];
  const f = parseFlags(argv, {
    cmd: 'tar', known: 'cxtzvpPhk', real: 'jJaAdrukUwWmoOSsGgIlnNTXZ', withValue: 'fC',
    long: ['create', 'extract', 'get', 'list', 'gzip', 'gunzip', 'verbose', 'preserve-permissions', 'keep-old-files'],
    longWithValue: ['file', 'directory', 'strip-components'],
    realLong: ['exclude', 'bzip2', 'xz', 'append', 'update', 'diff', 'remove-files', 'owner', 'group', 'numeric-owner', 'same-owner', 'no-same-owner', 'overwrite', 'wildcards', 'transform', 'files-from', 'absolute-names', 'one-file-system', 'totals', 'checkpoint', 'delete', 'no-recursion', 'exclude-from', 'use-compress-program', 'zstd', 'lzma'],
    invalid: gnuInvalid('tar'),
  });
  if (f.error) { ctx.err(f.error + '\n'); return 2; }
  for (const n of f.notes) ctx.note(n);
  const has = (a: string, b?: string) => f.flags.has(a) || (!!b && f.flags.has(b));
  const create = has('c', 'create'), extract = has('x', 'extract') || f.flags.has('get'), list = has('t', 'list');
  const verbose = has('v', 'verbose');
  const file = f.values.f ?? f.values.file;
  const nOps = Number(create) + Number(extract) + Number(list);
  if (nOps !== 1) {
    ctx.err(`tar: ${nOps === 0 ? "You must specify one of the '-Acdtrux', '--delete' or '--test-label' options" : "You may not specify more than one '-Acdtrux', '--delete' or '--test-label' option"}\nTry 'tar --help' or 'tar --usage' for more information.\n`);
    return 2;
  }
  if (file === undefined) {
    ctx.err(create ? 'tar: Refusing to write archive contents to terminal (missing -f option?)\ntar: Error is not recoverable: exiting now\n' : 'tar: Refusing to read archive contents from terminal (missing -f option?)\ntar: Error is not recoverable: exiting now\n');
    return 2;
  }
  if (file === '-') { ctx.note('tar: archives on stdin/stdout (-f -) are not simulated in this lab'); return 2; }
  const fs = ctx.m.fs;
  let status = 0;

  if (create) {
    if (!f.args.length) { ctx.err('tar: Cowardly refusing to create an empty archive\nTry \'tar --help\' or \'tar --usage\' for more information.\n'); return 2; }
    const base = f.values.C ?? f.values.directory;
    const sub = base ? { ...ctx, cwd: fs.resolve(ctx.cwd, base) } : ctx;
    if (base && nodeAt(ctx, base)?.kind !== 'dir') { ctx.err(`tar: ${base}: Cannot chdir: No such file or directory\ntar: Error is not recoverable: exiting now\n`); return 2; }
    const members: Member[] = [];
    const errors = { missing: [] as string[] };
    let stripped = false;
    for (const a of f.args) {
      if (a.startsWith('/')) stripped = true;
      gather(sub, a, true, members, errors);
    }
    if (stripped) ctx.err("tar: Removing leading `/' from member names\n");
    // never include the archive itself
    const self = abs(ctx, file);
    const kept = members.filter((m) => fs.resolve(sub.cwd, m.p) !== self);
    for (const e of errors.missing) ctx.err(`tar: ${e}\n`);
    if (verbose) ctx.out(kept.map((m) => m.p + '\n').join(''));
    const gz = has('z', 'gzip') || f.flags.has('gunzip');
    const tar = pack(TAR_MAGIC, kept);
    const r = fsTry(() => fs.writeFile(self, gz ? GZ_MAGIC + tar : tar, ctx.cred));
    if ('err' in r) { ctx.err(`tar: ${file}: Cannot open: ${r.err}\ntar: Error is not recoverable: exiting now\n`); return 2; }
    if (errors.missing.length) { ctx.err('tar: Exiting with failure status due to previous errors\n'); return 2; }
    return 0;
  }

  // extract / list
  emitRead(ctx, file);
  let text: string;
  try { text = readFileForCtx(ctx, file); } catch (e) {
    if (!(e instanceof FsError)) throw e;
    ctx.err(`tar: ${file}: Cannot open: ${strerror(e.code)}\ntar: Error is not recoverable: exiting now\n`);
    return 2;
  }
  if (text.startsWith(GZ_MAGIC)) text = text.slice(GZ_MAGIC.length);
  else if (has('z', 'gzip') || f.flags.has('gunzip')) {
    ctx.err('gzip: stdin: not in gzip format\ntar: Child returned status 1\ntar: Error is not recoverable: exiting now\n');
    return 2;
  }
  const members = unpack(TAR_MAGIC, text);
  if (!members) {
    ctx.err('tar: This does not look like a tar archive\ntar: Skipping to next header\ntar: Exiting with failure status due to previous errors\n');
    return 2;
  }
  const strip = Number(f.values['strip-components'] ?? 0);
  const wanted = f.args.map((a) => a.replace(/\/+$/, ''));
  const chosen = members.filter((m) => !wanted.length || wanted.some((w) => m.p.replace(/\/+$/, '') === w || m.p.startsWith(w + '/')));
  for (const w of wanted) {
    if (!members.some((m) => m.p.replace(/\/+$/, '') === w || m.p.startsWith(w + '/'))) { ctx.err(`tar: ${w}: Not found in archive\n`); status = 2; }
  }
  if (list) {
    for (const m of chosen) {
      if (!verbose) { ctx.out(m.p + '\n'); continue; }
      const o = getUserById(fs, m.uid)?.name ?? String(m.uid), g = groupNameOf(fs, m.gid) ?? String(m.gid);
      const d = new Date(m.mtime);
      const p2 = (x: number) => String(x).padStart(2, '0');
      ctx.out(`${modeString({ kind: m.k === 'd' ? 'dir' : m.k === 'l' ? 'link' : 'file', mode: m.mode })} ${o}/${g} ${String(sizeOfMember(m)).padStart(8)} ${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())} ${m.p}${m.k === 'l' ? ` -> ${m.target}` : ''}\n`);
    }
    if (status) ctx.err('tar: Exiting with failure status due to previous errors\n');
    return status;
  }
  const dirOpt = f.values.C ?? f.values.directory;
  const baseDir = dirOpt ? fs.resolve(ctx.cwd, dirOpt) : ctx.cwd;
  if (dirOpt && nodeAt(ctx, dirOpt)?.kind !== 'dir') { ctx.err(`tar: ${dirOpt}: Cannot chdir: No such file or directory\ntar: Error is not recoverable: exiting now\n`); return 2; }
  const dirsAfter: Member[] = [];
  for (const m0 of chosen) {
    if (ctx.tty.interrupted()) return 130;
    let m = m0;
    if (strip) {
      const parts = m0.p.split('/').filter(Boolean);
      if (parts.length <= strip) continue;
      m = { ...m0, p: parts.slice(strip).join('/') + (m0.k === 'd' ? '/' : '') };
    }
    if (verbose) ctx.out(m0.p + '\n');
    if (has('k', 'keep-old-files') && nodeAt(ctx, joinPath(baseDir, m.p), false)) { ctx.err(`tar: ${m.p}: Cannot open: File exists\n`); status = 2; continue; }
    const err = restore(ctx, baseDir, m, true);
    if (err) { ctx.err(`tar: ${m.p.replace(/\/$/, '')}: Cannot open: ${err}\n`); status = 2; }
    else if (m.k === 'd') dirsAfter.push(m);
  }
  for (const m of dirsAfter) { const n = nodeAt(ctx, joinPath(baseDir, m.p), false); if (n) n.mtime = m.mtime; }
  if (status) ctx.err('tar: Exiting with failure status due to previous errors\n');
  return status;
}, { pkg: 'tar' });

// ---------- gzip / gunzip / zcat ----------
function gzipMain(forceDecompress: boolean, forceStdout: boolean) {
  const cmd = forceDecompress ? (forceStdout ? 'zcat' : 'gunzip') : 'gzip';
  return async (ctx: Ctx): Promise<number> => {
    const f = parseFlags(ctx.argv.slice(1), {
      cmd, known: 'dkcfvq123456789', real: 'lnNrStTV', long: ['decompress', 'uncompress', 'keep', 'stdout', 'to-stdout', 'force', 'verbose', 'quiet', 'fast', 'best'], realLong: ['recursive', 'suffix', 'test', 'list', 'name', 'no-name'],
      invalid: gnuInvalid(cmd),
    });
    if (f.error) { ctx.err(f.error + '\n'); return 1; }
    for (const n of f.notes) ctx.note(n);
    const dec = forceDecompress || f.flags.has('d') || f.flags.has('decompress') || f.flags.has('uncompress');
    const keep = f.flags.has('k') || f.flags.has('keep');
    const toOut = forceStdout || f.flags.has('c') || f.flags.has('stdout') || f.flags.has('to-stdout');
    const verbose = f.flags.has('v') || f.flags.has('verbose');
    const force = f.flags.has('f') || f.flags.has('force');
    if (!dec && ctx.isatty && !force && (!f.args.length || toOut)) {
      ctx.err('gzip: compressed data not written to a terminal. Use -f to force compression.\nFor help, type: gzip -h\n');
      return 1;
    }
    if (!f.args.length) {
      if (!(await fillStdin(ctx))) return 130;
      if (dec) {
        if (!ctx.stdin.startsWith(GZ_MAGIC)) { ctx.err(`gzip: stdin: not in gzip format\n`); return 1; }
        ctx.out(ctx.stdin.slice(GZ_MAGIC.length));
      } else ctx.out(GZ_MAGIC + ctx.stdin);
      return 0;
    }
    const fs = ctx.m.fs;
    let st = 0;
    for (const a of f.args) {
      const p = abs(ctx, a);
      const n = fsTry(() => fs.lstat(p, ctx.cred));
      if ('err' in n) { ctx.err(`gzip: ${a}: ${n.err}\n`); st = 1; continue; }
      if (n.v.kind === 'dir') { ctx.err(`gzip: ${a} is a directory -- ignored\n`); st = st || 2; continue; }
      emitRead(ctx, a);
      const rd = fsTry(() => fs.readFile(p, ctx.cred));
      if ('err' in rd) { ctx.err(`gzip: ${a}: ${rd.err}\n`); st = 1; continue; }
      let out: string, dest: string;
      if (dec) {
        if (!/\.(gz|tgz|z)$/i.test(a)) { ctx.err(`gzip: ${a}: unknown suffix -- ignored\n`); st = 2; continue; }
        if (!rd.v.startsWith(GZ_MAGIC)) { ctx.err(`gzip: ${a}: not in gzip format\n`); st = 1; continue; }
        out = rd.v.slice(GZ_MAGIC.length);
        dest = /\.tgz$/i.test(a) ? a.replace(/\.tgz$/i, '.tar') : a.replace(/\.(gz|z)$/i, '');
      } else {
        if (/\.gz$/i.test(a)) { ctx.err(`gzip: ${a} already has .gz suffix -- unchanged\n`); st = 2; continue; }
        out = GZ_MAGIC + rd.v;
        dest = a + '.gz';
      }
      if (toOut) { ctx.out(out); continue; }
      const ex = nodeAt(ctx, dest, false);
      if (ex && !f.flags.has('f') && !f.flags.has('force')) {
        if (!ctx.isatty) { ctx.err(`gzip: ${dest} already exists; not overwritten\n`); st = 2; continue; }
        const ans = await ctx.tty.readLine(`gzip: ${dest} already exists; do you wish to overwrite (y or n)? `);
        if (!ans || !/^y/i.test(ans)) { ctx.out('\tnot overwritten\n'); st = 2; continue; }
      }
      const w = fsTry(() => fs.writeFile(abs(ctx, dest), out, ctx.cred, { mode: n.v.mode & 0o7777 }));
      if ('err' in w) { ctx.err(`gzip: ${dest}: ${w.err}\n`); st = 1; continue; }
      const nn = nodeAt(ctx, dest, false);
      if (nn) { nn.mtime = n.v.mtime; nn.mode = n.v.mode & 0o7777; }
      if (verbose) ctx.err(`${a}:\t -- replaced with ${dest}\n`);
      if (!keep) fsTry(() => fs.unlink(p, ctx.cred));
    }
    return st;
  };
}
register('gzip', gzipMain(false, false), { pkg: 'gzip' });
register('gunzip', gzipMain(true, false), { pkg: 'gzip' });
register('zcat', gzipMain(true, true), { pkg: 'gzip' });

// ---------- zip / unzip ----------
register('zip', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), {
    cmd: 'zip', known: 'rqj9', real: 'dfFgmTu01dDXyeLRvV', invalid: (fl) => `zip error: Invalid command arguments (${fl.startsWith('--') ? `unknown option: ${fl}` : `no such option: ${fl}`})`,
  });
  if (f.error) { ctx.err(f.error + '\n'); return 16; }
  for (const n of f.notes) ctx.note(n);
  if (!f.args.length) { ctx.err('zip error: Nothing to do! (try: zip archive.zip file ...)\n'); return 12; }
  let out = f.args[0];
  if (!/\.zip$/i.test(out) && !nodeAt(ctx, out)) out += '.zip';
  const files = f.args.slice(1);
  const quiet = f.flags.has('q');
  const fs = ctx.m.fs;
  let existing: Member[] = [];
  const ex = nodeAt(ctx, out);
  if (ex?.kind === 'file') existing = unpack(ZIP_MAGIC, ex.data) ?? [];
  if (!files.length) { ctx.err(`zip error: Nothing to do! (${out})\n`); return 12; }
  const members: Member[] = [];
  const errors = { missing: [] as string[] };
  let warned = false;
  for (const a of files) {
    if (!nodeAt(ctx, a, false)) { ctx.out(`\tzip warning: name not matched: ${a}\n`); warned = true; continue; }
    gather(ctx, a, f.flags.has('r'), members, errors);
  }
  if (!members.length) { ctx.err(`zip error: Nothing to do! (${out})\n`); return 12; }
  const self = abs(ctx, out);
  const kept = members.filter((m) => fs.resolve(ctx.cwd, m.p) !== self);
  const map = new Map(existing.map((m) => [m.p, m]));
  for (const m of kept) {
    const updated = map.has(m.p);
    map.set(m.p, m);
    if (!quiet) {
      const size = sizeOfMember(m);
      const how = m.k === 'd' || size === 0 ? 'stored 0%' : `deflated ${Math.min(95, Math.max(1, Math.round(100 - 100 * (0.35 + 0.4 / (1 + size / 500)))))}%`;
      ctx.out(`  ${updated ? 'updating' : 'adding'}: ${m.p} (${how})\n`);
    }
  }
  const r = fsTry(() => fs.writeFile(self, pack(ZIP_MAGIC, [...map.values()]), ctx.cred));
  if ('err' in r) { ctx.err(`zip error: Could not create output file (${out})\n`); return 15; }
  return warned && !kept.length ? 12 : warned ? 18 : 0;
}, { pkg: 'zip' });

register('unzip', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), {
    cmd: 'unzip', known: 'loqnj', real: 'ptTvzZuafCxsUVXM', withValue: 'd', invalid: (fl) => `unzip:  cannot find or open ${fl}, ${fl}.zip or ${fl}.ZIP.`,
  });
  if (f.error) { ctx.err(f.error + '\n'); return 10; }
  for (const n of f.notes) ctx.note(n);
  if (!f.args.length) { ctx.err('UnZip 6.00 of 20 April 2009, by Debian. Original by Info-ZIP.\n\nUsage: unzip [-Z] [-opts[modifiers]] file[.zip] [list] [-x xlist] [-d exdir]\n'); return 0; }
  let name = f.args[0];
  if (!nodeAt(ctx, name)) {
    if (nodeAt(ctx, name + '.zip')) name += '.zip';
    else { ctx.err(`unzip:  cannot find or open ${f.args[0]}, ${f.args[0]}.zip or ${f.args[0]}.ZIP.\n`); return 9; }
  }
  emitRead(ctx, name);
  let text: string;
  try { text = readFileForCtx(ctx, name); } catch (e) {
    if (!(e instanceof FsError)) throw e;
    ctx.err(`unzip:  cannot find or open ${name}, ${name}.zip or ${name}.ZIP.\n`);
    return 9;
  }
  const members = unpack(ZIP_MAGIC, text);
  if (!members) {
    ctx.err(`Archive:  ${name}\n  End-of-central-directory signature not found.  Either this file is not\n  a zipfile, or it constitutes one disk of a multi-part archive.  In the\n  latter case the central directory and zipfile comment will be found on\n  the last disk(s) of this archive.\nunzip:  cannot find zipfile directory in one of ${name} or\n        ${name}.zip, and cannot find ${name}.ZIP, period.\n`);
    return 9;
  }
  const quiet = f.flags.has('q');
  const want = f.args.slice(1);
  const chosen = members.filter((m) => !want.length || want.some((w) => m.p === w || m.p.startsWith(w.replace(/\/?$/, '/'))));
  if (f.flags.has('l')) {
    let s = `Archive:  ${name}\n  Length      Date    Time    Name\n---------  ---------- -----   ----\n`;
    let total = 0, files = 0;
    for (const m of chosen) {
      const d = new Date(m.mtime);
      const p2 = (x: number) => String(x).padStart(2, '0');
      total += sizeOfMember(m); files++;
      s += `${String(sizeOfMember(m)).padStart(9)}  ${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}   ${m.p}\n`;
    }
    s += `---------                     -------\n${String(total).padStart(9)}                     ${files} file${files === 1 ? '' : 's'}\n`;
    ctx.out(s);
    return 0;
  }
  const dirOpt = f.values.d;
  const baseDir = dirOpt ? abs(ctx, dirOpt) : ctx.cwd;
  if (dirOpt && !nodeAt(ctx, dirOpt)) {
    const r = fsTry(() => ctx.m.fs.mkdir(baseDir, ctx.cred, { parents: true }));
    if ('err' in r) { ctx.err(`unzip:  cannot create extraction directory: ${dirOpt}\n`); return 1; }
    if (!quiet) ctx.out(`Archive:  ${name}\n   creating: ${dirOpt.replace(/\/?$/, '/')}\n`);
  } else if (!quiet) ctx.out(`Archive:  ${name}\n`);
  let all = f.flags.has('o'), none = f.flags.has('n');
  let st = 0;
  for (const m of chosen) {
    if (ctx.tty.interrupted()) return 130;
    const ex = nodeAt(ctx, joinPath(baseDir, m.p), false);
    if (m.k !== 'd' && ex) {
      if (none) continue;
      if (!all) {
        const ans = await ctx.tty.readLine(`replace ${m.p}? [y]es, [n]o, [A]ll, [N]one, [r]ename: `);
        if (ans === 'A') all = true;
        else if (ans === 'N') { none = true; continue; }
        else if (!ans || !/^y/i.test(ans)) continue;
      }
    }
    const err = restore(ctx, baseDir, m, false, true);
    if (err) { ctx.err(`error:  cannot create ${m.p}: ${err}\n`); st = 1; continue; }
    if (!quiet) ctx.out(m.k === 'd' ? `   creating: ${m.p}\n` : `  inflating: ${m.p}  \n`);
  }
  return st;
}, { pkg: 'unzip' });
