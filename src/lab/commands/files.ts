// mkdir, rmdir, touch, rm, cp, mv, ln.
import type { Ctx, FsNode } from '../types';
import { register } from '../shell/registry';
import { parseFlags } from '../core/flags';
import { spec, q, cq, abs, fsTry, baseName, joinPath, flagProblems, nodeAt } from './util';

const tryLine = (cmd: string) => `Try '${cmd} --help' for more information.\n`;
const ROOT_PATH = (p: string) => /^\/+$/.test(p);

async function ask(ctx: Ctx, prompt: string): Promise<boolean> {
  const a = await ctx.tty.readLine(prompt);
  return a !== null && /^y/i.test(a.trim());
}

// ---------- mkdir ----------
register('mkdir', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('mkdir', 'pv', 'Z', { withValue: 'm', long: ['parents', 'verbose'], longWithValue: ['mode'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  if (!f.args.length) { ctx.err(`mkdir: missing operand\n${tryLine('mkdir')}`); return 1; }
  const parents = f.flags.has('p') || f.flags.has('parents');
  const verbose = f.flags.has('v') || f.flags.has('verbose');
  const modeText = f.values.m ?? f.values.mode;
  let mode: number | undefined;
  if (modeText !== undefined) {
    if (!/^[0-7]{1,4}$/.test(modeText)) { ctx.err(`mkdir: invalid mode ${cq(modeText)}\n`); return 1; }
    mode = parseInt(modeText, 8);
  }
  const fs = ctx.m.fs;
  let st = 0;
  for (const a of f.args) {
    const fail = (why: string, name = a) => { ctx.err(`mkdir: cannot create directory ${cq(name)}: ${why}\n`); st = 1; };
    const full = abs(ctx, a);
    if (!parents) {
      const r = fsTry(() => fs.mkdir(full, ctx.cred, { mode: mode ?? 0o777 & ~ctx.umask }));
      if ('err' in r) fail(r.err); else if (verbose) ctx.out(`mkdir: created directory ${cq(a)}\n`);
      continue;
    }
    const segs = full.split('/').filter(Boolean);
    let cur = '';
    const typed = a.split('/').filter(Boolean);
    // The prefix of the typed path up to segment i, as mkdir names it in messages.
    const prefix = (i: number) => (a.startsWith('/') ? '/' : '') + typed.slice(0, Math.max(1, typed.length - (segs.length - 1 - i))).join('/');
    for (let i = 0; i < segs.length; i++) {
      cur += '/' + segs[i];
      const last = i === segs.length - 1;
      const ex = nodeAt(ctx, cur);
      if (ex) {
        if (ex.kind !== 'dir') { fail(last ? 'File exists' : 'Not a directory', last ? prefix(i) : prefix(i + 1)); break; }
        continue;
      }
      const r = fsTry(() => fs.mkdir(cur, ctx.cred, { mode: last && mode !== undefined ? mode : 0o777 & ~ctx.umask }));
      if ('err' in r) { fail(r.err, prefix(i)); break; }
      if (verbose) ctx.out(`mkdir: created directory ${cq(prefix(i))}\n`);
    }
  }
  return st;
}, { pkg: 'coreutils' });

// ---------- rmdir ----------
register('rmdir', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('rmdir', 'pv', '', { long: ['parents', 'verbose', 'ignore-fail-on-non-empty'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  if (!f.args.length) { ctx.err(`rmdir: missing operand\n${tryLine('rmdir')}`); return 1; }
  let st = 0;
  for (const a of f.args) {
    const targets = [a];
    if (f.flags.has('p') || f.flags.has('parents')) {
      let t = a.replace(/\/+$/, '');
      while (t.includes('/')) { t = t.slice(0, t.lastIndexOf('/')).replace(/\/+$/, ''); if (!t) break; targets.push(t); }
    }
    for (const t of targets) {
      if (f.flags.has('v') || f.flags.has('verbose')) ctx.out(`rmdir: removing directory, ${q(t)}\n`);
      const r = fsTry(() => ctx.m.fs.rmdir(abs(ctx, t), ctx.cred));
      if ('err' in r) { ctx.err(`rmdir: failed to remove ${q(t)}: ${r.err}\n`); st = 1; break; }
    }
  }
  return st;
}, { pkg: 'coreutils' });

// ---------- touch ----------
register('touch', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('touch', 'c', 'am', { realWithValue: 'dtr', long: ['no-create'], realLong: ['date', 'reference', 'time'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  if (!f.args.length) { ctx.err(`touch: missing file operand\n${tryLine('touch')}`); return 1; }
  const fs = ctx.m.fs;
  let st = 0;
  for (const a of f.args) {
    const p = abs(ctx, a);
    const ex = fsTry(() => fs.stat(p, ctx.cred));
    if ('v' in ex) {
      if (ex.v.kind === 'file' && !fs.can(ex.v, ctx.cred, 'w') && ctx.cred.uid !== ex.v.uid) { ctx.err(`touch: cannot touch ${q(a)}: Permission denied\n`); st = 1; continue; }
      ex.v.mtime = ctx.m.now();
      continue;
    }
    if (ex.code !== 'ENOENT') { ctx.err(`touch: cannot touch ${q(a)}: ${ex.err}\n`); st = 1; continue; }
    if (f.flags.has('c') || f.flags.has('no-create')) continue;
    const r = fsTry(() => fs.writeFile(p, '', ctx.cred, { mode: 0o666 & ~ctx.umask }));
    if ('err' in r) { ctx.err(`touch: cannot touch ${q(a)}: ${r.err}\n`); st = 1; }
  }
  return st;
}, { pkg: 'coreutils' });

// ---------- rm ----------
register('rm', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('rm', 'rRfivd', 'I', {
    long: ['recursive', 'force', 'interactive', 'verbose', 'dir'], realLong: ['preserve-root', 'no-preserve-root', 'one-file-system'],
  }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const force = f.flags.has('f') || f.flags.has('force');
  const rec = f.flags.has('r') || f.flags.has('R') || f.flags.has('recursive');
  const inter = (f.flags.has('i') || f.flags.has('interactive')) && !force;
  const verbose = f.flags.has('v') || f.flags.has('verbose');
  const dirOk = f.flags.has('d') || f.flags.has('dir');
  if (!f.args.length) {
    if (force) return 0;
    ctx.err(`rm: missing operand\n${tryLine('rm')}`);
    return 1;
  }
  const fs = ctx.m.fs;
  let st = 0;
  const noRoot = ctx.argv.includes('--no-preserve-root');

  const removeOne = async (disp: string): Promise<boolean> => {
    const p = abs(ctx, disp);
    const n = fsTry(() => fs.lstat(p, ctx.cred));
    if ('err' in n) {
      if (!(force && n.code === 'ENOENT')) { ctx.err(`rm: cannot remove ${q(disp)}: ${n.err}\n`); st = 1; }
      return false;
    }
    const node = n.v;
    if (node.kind === 'dir') {
      if (!rec && !dirOk) { ctx.err(`rm: cannot remove ${q(disp)}: Is a directory\n`); st = 1; return false; }
      if (!rec) {
        if (inter && !(await ask(ctx, `rm: remove directory ${q(disp)}? `))) return false;
        const r = fsTry(() => fs.rmdir(p, ctx.cred));
        if ('err' in r) { ctx.err(`rm: cannot remove ${q(disp)}: ${r.err}\n`); st = 1; return false; }
        if (verbose) ctx.out(`removed directory ${q(disp)}\n`);
        return true;
      }
      if (inter && !(await ask(ctx, `rm: descend into directory ${q(disp)}? `))) return false;
      const names = fsTry(() => fs.readdir(p, ctx.cred));
      if ('err' in names) { ctx.err(`rm: cannot remove ${q(disp)}: ${names.err}\n`); st = 1; return false; }
      let all = true;
      for (const nm of names.v) {
        if (ctx.tty.interrupted()) return false;
        if (!(await removeOne(joinPath(disp, nm)))) all = false;
      }
      if (!all) return false;
      if (inter && !(await ask(ctx, `rm: remove directory ${q(disp)}? `))) return false;
      const r = fsTry(() => fs.rmdir(p, ctx.cred));
      if ('err' in r) { ctx.err(`rm: cannot remove ${q(disp)}: ${r.err}\n`); st = 1; return false; }
      if (verbose) ctx.out(`removed directory ${q(disp)}\n`);
      return true;
    }
    if (inter) {
      const kind = node.kind === 'link' ? 'symbolic link' : node.data === '' ? 'regular empty file' : 'regular file';
      if (!(await ask(ctx, `rm: remove ${kind} ${q(disp)}? `))) return false;
    } else if (!force && node.kind === 'file' && ctx.isatty && !fs.can(node, ctx.cred, 'w') && ctx.cred.uid !== 0) {
      if (!(await ask(ctx, `rm: remove write-protected regular file ${q(disp)}? `))) return false;
    }
    const r = fsTry(() => fs.unlink(p, ctx.cred));
    if ('err' in r) { ctx.err(`rm: cannot remove ${q(disp)}: ${r.err}\n`); st = 1; return false; }
    if (verbose) ctx.out(`removed ${q(disp)}\n`);
    return true;
  };

  for (const a of f.args) {
    if (ctx.tty.interrupted()) return 130;
    const base = baseName(a);
    if (base === '.' || base === '..') { ctx.err(`rm: refusing to remove '.' or '..' directory: skipping ${q(a)}\n`); st = 1; continue; }
    if (rec && ROOT_PATH(abs(ctx, a))) {
      if (!noRoot) {
        ctx.err(`rm: it is dangerous to operate recursively on ${q(a)}\nrm: use --no-preserve-root to override this failsafe\n`);
      }
      st = 1;
      continue;
    }
    await ctx.tty.yield();
    await removeOne(a);
  }
  return st;
}, { pkg: 'coreutils' });

// ---------- cp / mv ----------
function parseTargets(ctx: Ctx, cmd: string, args: string[]): { srcs: string[]; dst: string } | null {
  if (!args.length) { ctx.err(`${cmd}: missing file operand\n${tryLine(cmd)}`); return null; }
  if (args.length === 1) { ctx.err(`${cmd}: missing destination file operand after ${cq(args[0])}\n${tryLine(cmd)}`); return null; }
  return { srcs: args.slice(0, -1), dst: args[args.length - 1] };
}

/** Mode of a copy made without -p: the source mode under the umask, no setuid/setgid/sticky. */
const copyMode = (n: FsNode, umask: number) => n.mode & 0o777 & ~umask;

register('cp', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('cp', 'rRavpfin', 'lsuTbdPHLxZ', { realWithValue: 't',
    long: ['recursive', 'archive', 'verbose', 'preserve', 'force', 'interactive', 'no-clobber'], realLong: ['update', 'backup', 'link', 'symbolic-link', 'parents'],
  }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const has = (a: string, b: string) => f.flags.has(a) || f.flags.has(b);
  const archive = has('a', 'archive');
  const rec = archive || has('r', 'recursive') || f.flags.has('R');
  const preserve = archive || has('p', 'preserve');
  const verbose = has('v', 'verbose'), inter = has('i', 'interactive'), noClobber = has('n', 'no-clobber');
  const t = parseTargets(ctx, 'cp', f.args);
  if (!t) return 1;
  const fs = ctx.m.fs;
  const dstNode = nodeAt(ctx, t.dst);
  const dstIsDir = dstNode?.kind === 'dir';
  if (t.srcs.length > 1 && !dstIsDir) { ctx.err(`cp: target ${q(t.dst)} is not a directory\n`); return 1; }
  let st = 0;

  const copy = async (src: string, dstDisp: string, top: boolean): Promise<void> => {
    if (ctx.tty.interrupted()) return;
    const sp = abs(ctx, src), dp = abs(ctx, dstDisp);
    const follow = top && !archive;
    const sr = fsTry(() => follow ? fs.stat(sp, ctx.cred) : fs.lstat(sp, ctx.cred));
    if ('err' in sr) { ctx.err(`cp: cannot stat ${q(src)}: ${sr.err}\n`); st = 1; return; }
    const node = sr.v;
    if (sp === dp) { ctx.err(`cp: ${q(src)} and ${q(dstDisp)} are the same file\n`); st = 1; return; }
    if (node.kind === 'dir') {
      if (!rec) { ctx.err(`cp: -r not specified; omitting directory ${q(src)}\n`); st = 1; return; }
      if (dp.startsWith(sp + '/')) { ctx.err(`cp: cannot copy a directory, ${q(src)}, into itself, ${q(dstDisp)}\n`); st = 1; return; }
      const ex = nodeAt(ctx, dstDisp, false);
      if (ex && ex.kind !== 'dir') { ctx.err(`cp: cannot overwrite non-directory ${q(dstDisp)} with directory ${q(src)}\n`); st = 1; return; }
      if (!ex) {
        const r = fsTry(() => fs.mkdir(dp, ctx.cred, { mode: 0o700 }));
        if ('err' in r) { ctx.err(`cp: cannot create directory ${q(dstDisp)}: ${r.err}\n`); st = 1; return; }
      }
      if (verbose) ctx.out(`${q(src)} -> ${q(dstDisp)}\n`);
      const names = fsTry(() => fs.readdir(sp, ctx.cred));
      if ('err' in names) { ctx.err(`cp: cannot access ${q(src)}: ${names.err}\n`); st = 1; return; }
      for (const nm of names.v) await copy(joinPath(src, nm), joinPath(dstDisp, nm), false);
      if (!ex) finish(dp, node);
      return;
    }
    const ex = nodeAt(ctx, dstDisp, false);
    if (ex) {
      if (noClobber) return;
      if (inter && !(await ask(ctx, `cp: overwrite ${q(dstDisp)}? `))) return;
      if (ex.kind === 'dir') { ctx.err(`cp: cannot overwrite directory ${q(dstDisp)} with non-directory\n`); st = 1; return; }
    }
    if (node.kind === 'link') {
      if (ex) fsTry(() => fs.unlink(dp, ctx.cred));
      const r = fsTry(() => fs.symlink(node.target, dp, ctx.cred));
      if ('err' in r) { ctx.err(`cp: cannot create symbolic link ${q(dstDisp)}: ${r.err}\n`); st = 1; return; }
    } else {
      const rd = fsTry(() => fs.readFile(sp, ctx.cred));
      if ('err' in rd) { ctx.err(`cp: cannot open ${q(src)} for reading: ${rd.err}\n`); st = 1; return; }
      const mode = preserve ? node.mode & 0o7777 : copyMode(node, ctx.umask);
      const w = fsTry(() => fs.writeFile(dp, rd.v, ctx.cred, { mode }));
      if ('err' in w) { ctx.err(`cp: cannot create regular file ${q(dstDisp)}: ${w.err}\n`); st = 1; return; }
      if (!ex || preserve) finish(dp, node);
    }
    if (verbose) ctx.out(`${q(src)} -> ${q(dstDisp)}\n`);
  };
  const finish = (dp: string, node: FsNode) => {
    const n = fsTry(() => fs.lstat(dp));
    if ('err' in n) return;
    if (node.kind === 'link') return;
    const mode = preserve ? node.mode & 0o7777 : copyMode(node, ctx.umask);
    n.v.mode = mode;
    if (preserve) {
      n.v.mtime = node.mtime;
      if (ctx.cred.uid === 0) { n.v.uid = node.uid; n.v.gid = node.gid; }
    }
  };

  for (const s of t.srcs) {
    await ctx.tty.yield();
    await copy(s, dstIsDir ? joinPath(t.dst, baseName(s)) : t.dst, true);
  }
  return st;
}, { pkg: 'coreutils' });

register('mv', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('mv', 'vifn', 'uTbZ', { realWithValue: 't',
    long: ['verbose', 'interactive', 'force', 'no-clobber'], realLong: ['update', 'backup', 'no-target-directory'],
  }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const verbose = f.flags.has('v') || f.flags.has('verbose');
  const noClobber = f.flags.has('n') || f.flags.has('no-clobber');
  const inter = (f.flags.has('i') || f.flags.has('interactive')) && !f.flags.has('f') && !f.flags.has('force');
  const t = parseTargets(ctx, 'mv', f.args);
  if (!t) return 1;
  const fs = ctx.m.fs;
  const dstNode = nodeAt(ctx, t.dst);
  const dstIsDir = dstNode?.kind === 'dir';
  if (t.srcs.length > 1 && !dstIsDir) { ctx.err(`mv: target ${q(t.dst)} is not a directory\n`); return 1; }
  let st = 0;
  for (const s of t.srcs) {
    const dd = dstIsDir ? joinPath(t.dst, baseName(s)) : t.dst;
    const sp = abs(ctx, s), dp = abs(ctx, dd);
    const sn = fsTry(() => fs.lstat(sp, ctx.cred));
    if ('err' in sn) { ctx.err(`mv: cannot stat ${q(s)}: ${sn.err}\n`); st = 1; continue; }
    if (sp === dp) { ctx.err(`mv: ${q(s)} and ${q(dd)} are the same file\n`); st = 1; continue; }
    if (dp.startsWith(sp + '/')) { ctx.err(`mv: cannot move ${q(s)} to a subdirectory of itself, ${q(dd)}\n`); st = 1; continue; }
    const ex = nodeAt(ctx, dd, false);
    if (ex) {
      if (noClobber) continue;
      if (inter && !(await ask(ctx, `mv: overwrite ${q(dd)}? `))) continue;
    }
    const r = fsTry(() => fs.rename(sp, dp, ctx.cred));
    if ('err' in r) {
      const m = r.code === 'EISDIR' ? `cannot overwrite directory ${q(dd)} with non-directory`
        : r.code === 'ENOTDIR' && ex ? `cannot overwrite non-directory ${q(dd)} with directory ${q(s)}`
        : `cannot move ${q(s)} to ${q(dd)}: ${r.err}`;
      ctx.err(`mv: ${m}\n`);
      st = 1;
      continue;
    }
    if (verbose) ctx.out(`renamed ${q(s)} -> ${q(dd)}\n`);
  }
  return st;
}, { pkg: 'coreutils' });

// ---------- ln ----------
register('ln', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('ln', 'sfv', 'inrbLPTt', { long: ['symbolic', 'force', 'verbose'], realLong: ['relative', 'no-dereference'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const sym = f.flags.has('s') || f.flags.has('symbolic');
  const force = f.flags.has('f') || f.flags.has('force');
  const verbose = f.flags.has('v') || f.flags.has('verbose');
  if (!f.args.length) { ctx.err(`ln: missing file operand\n${tryLine('ln')}`); return 1; }
  if (!sym) { ctx.note('hard links are not simulated in this lab (use ln -s)'); return 1; }
  const fs = ctx.m.fs;
  let target: string, link: string;
  if (f.args.length === 1) { target = f.args[0]; link = baseName(target); }
  else if (f.args.length === 2) { target = f.args[0]; link = f.args[1]; }
  else {
    const dir = f.args[f.args.length - 1];
    if (nodeAt(ctx, dir)?.kind !== 'dir') { ctx.err(`ln: target ${q(dir)} is not a directory\n`); return 1; }
    let st = 0;
    for (const tg of f.args.slice(0, -1)) {
      const lk = joinPath(dir, baseName(tg));
      const r = fsTry(() => { if (force && nodeAt(ctx, lk, false)) fs.unlink(abs(ctx, lk), ctx.cred); fs.symlink(tg, abs(ctx, lk), ctx.cred); });
      if ('err' in r) { ctx.err(`ln: failed to create symbolic link ${q(lk)}: ${r.err}\n`); st = 1; } else if (verbose) ctx.out(`${q(lk)} -> ${q(tg)}\n`);
    }
    return st;
  }
  if (nodeAt(ctx, link)?.kind === 'dir') link = joinPath(link, baseName(target));
  const r = fsTry(() => {
    if (force && nodeAt(ctx, link, false)) fs.unlink(abs(ctx, link), ctx.cred);
    fs.symlink(target, abs(ctx, link), ctx.cred);
  });
  if ('err' in r) { ctx.err(`ln: failed to create symbolic link ${q(link)}: ${r.err}\n`); return 1; }
  if (verbose) ctx.out(`${q(link)} -> ${q(target)}\n`);
  return 0;
}, { pkg: 'coreutils' });
