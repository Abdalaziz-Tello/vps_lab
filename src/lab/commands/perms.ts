// chmod, chown, chgrp.
import type { Ctx, FsNode } from '../types';
import { FsError } from '../types';
import { register } from '../shell/registry';
import { parseFlags } from '../core/flags';
import { getUser, getUserById, groupNameOf, listGroups } from '../core/users';
import { abs, cq, modeString, q, spec } from './util';
import { strerror } from '../core/devices';

const tryLine = (cmd: string) => `Try '${cmd} --help' for more information.\n`;
function credNames(ctx: Ctx, uid: number, gid: number): { user: string; group: string } {
  return { user: getUserById(ctx.m.fs, uid)?.name ?? String(uid), group: groupNameOf(ctx.m.fs, gid) ?? String(gid) };
}
const oct4 = (m: number) => (m & 0o7777).toString(8).padStart(4, '0');

/** Bits a class letter (u/g/o) covers, in a mode word. */
const CLASS_BITS: Record<string, number> = { u: 0o4700, g: 0o2070, o: 0o1007 };
const SHIFT: Record<string, number> = { u: 6, g: 3, o: 0 };

/** New mode for a symbolic spec like `u+x,g=r`; null when the spec is invalid. */
export function applySymbolic(spec: string, cur: number, isDir: boolean, umask: number): number | null {
  let mode = cur & 0o7777;
  for (const clause of spec.split(',')) {
    const m = /^([ugoa]*)((?:[-+=](?:[ugo]|[rwxXst]*))+)$/.exec(clause);
    if (!m) return null;
    const whoLetters = m[1];
    const classes = whoLetters === '' || whoLetters.includes('a') ? ['u', 'g', 'o'] : [...new Set(whoLetters)];
    let affected = classes.reduce((a, c) => a | CLASS_BITS[c], 0);
    if (whoLetters === '') affected &= ~umask & 0o7777 | 0o7000;
    if (whoLetters === '' || whoLetters.includes('a')) affected |= 0o1000;
    for (const op of m[2].matchAll(/([-+=])([ugo]|[rwxXst]*)/g)) {
      const perms = op[2];
      let bits = 0;
      if (perms.length === 1 && 'ugo'.includes(perms)) {
        const v = (mode >> SHIFT[perms]) & 7;
        for (const c of classes) bits |= v << SHIFT[c];
      } else {
        for (const p of perms) {
          if (p === 'r') for (const c of classes) bits |= 4 << SHIFT[c];
          else if (p === 'w') for (const c of classes) bits |= 2 << SHIFT[c];
          else if (p === 'x') for (const c of classes) bits |= 1 << SHIFT[c];
          else if (p === 'X') { if (isDir || mode & 0o111) for (const c of classes) bits |= 1 << SHIFT[c]; }
          else if (p === 's') { if (classes.includes('u')) bits |= 0o4000; if (classes.includes('g')) bits |= 0o2000; }
          else if (p === 't') bits |= 0o1000;
        }
      }
      bits &= affected;
      if (op[1] === '+') mode |= bits;
      else if (op[1] === '-') mode &= ~bits;
      else {
        let clear = affected;
        if (isDir && !perms.includes('s')) clear &= ~0o6000;
        mode = (mode & ~clear) | bits;
      }
    }
  }
  return mode & 0o7777;
}

function parseMode(text: string, cur: number, isDir: boolean, umask: number): number | null {
  if (/^[0-7]+$/.test(text)) {
    if (text.length > 5) return null;
    const n = parseInt(text, 8);
    if (n > 0o7777) return null;
    // Directories keep setuid/setgid unless the mode has 5 digits
    return isDir && text.length < 5 ? (n & 0o1777) | (cur & 0o6000) : n;
  }
  return applySymbolic(text, cur, isDir, umask);
}

function nodesUnder(ctx: Ctx, path: string, recursive: boolean): { path: string; node: FsNode }[] {
  const fs = ctx.m.fs;
  const top = fs.stat(path, ctx.cred);
  if (!recursive || top.kind !== 'dir') return [{ path, node: top }];
  const out: { path: string; node: FsNode }[] = [];
  const rec = (p: string, n: FsNode) => {
    out.push({ path: p, node: n });
    if (n.kind !== 'dir') return;
    let names: string[];
    try { names = fs.readdir(p, ctx.cred); } catch (e) {
      if (e instanceof FsError) { ctx.err(`chmod: cannot read directory ${q(p)}: ${strerror(e.code)}\n`); return; }
      throw e;
    }
    for (const c of names) {
      const cp = p === '/' ? `/${c}` : `${p}/${c}`;
      rec(cp, fs.lstat(cp));
    }
  };
  rec(path, top);
  return out;
}

register('chmod', async (ctx) => {
  // `chmod -w file`: only these tokens are options; anything else starting with `-` is a mode.
  const rest = ctx.argv.slice(1);
  const isFlag = (a: string) => /^--[a-z-]+(=.*)?$/.test(a) || /^-[RvcfH]+$/.test(a);
  const f = parseFlags(rest.filter(isFlag), spec('chmod', 'Rvcf', 'RvcfH', {
    long: ['recursive', 'verbose', 'changes', 'silent', 'quiet'], realLong: ['preserve-root', 'no-preserve-root', 'reference'],
  }));
  const args = rest.filter((a) => !isFlag(a));
  if (f.error) { ctx.err(f.error + '\n'); return 1; }
  for (const n of f.notes) ctx.note(n);
  if (!args.length) { ctx.err(`chmod: missing operand\n${tryLine('chmod')}`); return 1; }
  if (args.length < 2) { ctx.err(`chmod: missing operand after ${cq(args[0])}\n${tryLine('chmod')}`); return 1; }
  const [modeText, ...files] = args;
  const recursive = f.flags.has('R') || f.flags.has('recursive');
  const verbose = f.flags.has('v') || f.flags.has('verbose');
  const changes = f.flags.has('c') || f.flags.has('changes');
  const quiet = f.flags.has('f') || f.flags.has('silent') || f.flags.has('quiet');
  // validate the mode once, against a dummy file
  if (parseMode(modeText, 0o644, false, ctx.umask) === null) {
    ctx.err(`chmod: invalid mode: ${cq(modeText)}\n${tryLine('chmod')}`);
    return 1;
  }
  let st = 0;
  for (const file of files) {
    let list;
    try { list = nodesUnder(ctx, abs(ctx, file), recursive); } catch (e) {
      if (!(e instanceof FsError)) throw e;
      if (!quiet) ctx.err(`chmod: cannot access ${q(file)}: ${strerror(e.code)}\n`);
      st = 1;
      continue;
    }
    for (const { path, node } of list) {
      if (node.kind === 'link') continue;
      const shown = path === abs(ctx, file) ? file : path;
      const next = parseMode(modeText, node.mode, node.kind === 'dir', ctx.umask)!;
      if (ctx.cred.uid !== 0 && ctx.cred.uid !== node.uid) {
        if (!quiet) ctx.err(`chmod: changing permissions of ${q(shown)}: Operation not permitted\n`);
        st = 1;
        continue;
      }
      const old = node.mode & 0o7777;
      node.mode = next;
      const desc = (m: number) => `${oct4(m)} (${modeString({ kind: node.kind, mode: m }).slice(1)})`;
      if (old !== next && (verbose || changes)) ctx.out(`mode of ${q(shown)} changed from ${desc(old)} to ${desc(next)}\n`);
      else if (old === next && verbose) ctx.out(`mode of ${q(shown)} retained as ${desc(old)}\n`);
    }
  }
  return st;
}, { pkg: 'coreutils' });

// ---------- chown / chgrp ----------

interface Owner { uid: number | null; gid: number | null }

function parseOwner(ctx: Ctx, text: string, allowUser: boolean): Owner | { bad: 'user' | 'group' } {
  const fs = ctx.m.fs;
  const sep = allowUser ? text.search(/[:.]/) : -1;
  const userPart = allowUser ? (sep < 0 ? text : text.slice(0, sep)) : '';
  const groupPart = allowUser ? (sep < 0 ? null : text.slice(sep + 1)) : text;
  let uid: number | null = null;
  let gid: number | null = null;
  if (userPart) {
    const u = getUser(fs, userPart) ?? (/^\d+$/.test(userPart) ? getUserById(fs, Number(userPart)) ?? { uid: Number(userPart), gid: Number(userPart) } : null);
    if (!u) return { bad: 'user' };
    uid = u.uid;
    if (groupPart === '') gid = u.gid; // `user:` means the user's login group
  }
  if (groupPart) {
    const g = listGroups(fs).find((x) => x.name === groupPart) ?? (/^\d+$/.test(groupPart) ? { gid: Number(groupPart) } : null);
    if (!g) return { bad: 'group' };
    gid = g.gid;
  }
  return { uid, gid };
}

async function chownLike(ctx: Ctx, cmd: 'chown' | 'chgrp'): Promise<number> {
  const f = parseFlags(ctx.argv.slice(1), spec(cmd, 'Rvchf', 'RvchfHLP', {
    long: ['recursive', 'verbose', 'changes', 'silent', 'quiet', 'no-dereference', 'dereference'], realLong: ['preserve-root', 'no-preserve-root', 'reference', 'from'],
  }));
  if (f.error) { ctx.err(f.error + '\n'); return 1; }
  for (const n of f.notes) ctx.note(n);
  if (!f.args.length) { ctx.err(`${cmd}: missing operand\n${tryLine(cmd)}`); return 1; }
  if (f.args.length < 2) { ctx.err(`${cmd}: missing operand after ${cq(f.args[0])}\n${tryLine(cmd)}`); return 1; }
  const [ownerText, ...files] = f.args;
  const own = parseOwner(ctx, ownerText, cmd === 'chown');
  if ('bad' in own) { ctx.err(`${cmd}: invalid ${own.bad}: ${cq(ownerText)}\n${tryLine(cmd)}`); return 1; }
  const recursive = f.flags.has('R') || f.flags.has('recursive');
  const verbose = f.flags.has('v') || f.flags.has('verbose');
  const changes = f.flags.has('c') || f.flags.has('changes');
  const quiet = f.flags.has('f') || f.flags.has('silent') || f.flags.has('quiet');
  let st = 0;
  for (const file of files) {
    let list: { path: string; node: FsNode }[];
    try { list = nodesUnder(ctx, abs(ctx, file), recursive).map((x) => x); } catch (e) {
      if (!(e instanceof FsError)) throw e;
      if (!quiet) ctx.err(`${cmd}: cannot access ${q(file)}: ${strerror(e.code)}\n`);
      st = 1;
      continue;
    }
    for (const { path, node } of list) {
      const shown = path === abs(ctx, file) ? file : path;
      const uid = own.uid ?? node.uid;
      const gid = own.gid ?? node.gid;
      if (ctx.cred.uid !== 0) {
        // Non-root may only hand a file they own to a group they belong to.
        const ok = uid === node.uid && node.uid === ctx.cred.uid && (gid === node.gid || ctx.cred.groups.includes(gid));
        if (!ok) {
          if (!quiet) ctx.err(`${cmd}: changing ${cmd === 'chown' ? 'ownership' : 'group'} of ${q(shown)}: Operation not permitted\n`);
          st = 1;
          continue;
        }
      }
      const was = credNames(ctx, node.uid, node.gid);
      const same = uid === node.uid && gid === node.gid;
      node.uid = uid;
      node.gid = gid;
      const now = credNames(ctx, uid, gid);
      if (cmd === 'chown') {
        if (!same && (verbose || changes)) ctx.out(`changed ownership of ${q(shown)} from ${was.user}:${was.group} to ${now.user}:${now.group}\n`);
        else if (same && verbose) ctx.out(`ownership of ${q(shown)} retained as ${now.user}:${now.group}\n`);
      } else if (!same && (verbose || changes)) ctx.out(`changed group of ${q(shown)} from ${was.group} to ${now.group}\n`);
      else if (same && verbose) ctx.out(`group of ${q(shown)} retained as ${now.group}\n`);
    }
  }
  return st;
}

register('chown', (ctx) => chownLike(ctx, 'chown'), { pkg: 'coreutils' });
register('chgrp', (ctx) => chownLike(ctx, 'chgrp'), { pkg: 'coreutils' });
