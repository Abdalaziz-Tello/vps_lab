// find, tree, xargs.
import type { Ctx, FsNode } from '../types';
import { register } from '../shell/registry';
import { parseFlags } from '../core/flags';
import { segmentRegExp } from '../shell/glob';
import { shellQuote } from '../shell/exec';
import { listUsers } from '../core/users';
import { fillStdin, abs, emitRead, fsTry, cq, joinPath, flagProblems, baseName } from './util';

// ---------- find ----------
type Pred = (p: string, n: FsNode, depth: number) => boolean;
type Expr = { kind: 'pred'; f: Pred } | { kind: 'and' | 'or'; a: Expr; b: Expr } | { kind: 'not'; a: Expr } | { kind: 'action'; run: (p: string, n: FsNode) => Promise<boolean> | boolean };

class FindError extends Error {}

/** A find pattern (`*.conf`) as a RegExp; a malformed bracket class is an error, never an exception. */
function globRe(pat: string, ci: boolean): RegExp {
  try { return new RegExp(segmentRegExp(pat).source.replace(/\\\//g, '/'), ci ? 'is' : 's'); } catch {
    throw new FindError(`find: invalid pattern ${cq(pat)}`);
  }
}

function parseFind(ctx: Ctx, toks: string[], st: { limit: number; min: number; delete: boolean; hasAction: boolean; plusBatches: { cmd: string[]; files: string[] }[] }): Expr | null {
  let i = 0;
  const peek = () => toks[i];
  const takeArg = (name: string): string => {
    if (i >= toks.length) throw new FindError(`find: missing argument to \`${name}'`);
    return toks[i++];
  };
  const primary = (): Expr => {
    const t = toks[i++];
    switch (t) {
      case '(': { const e = orExpr(); if (toks[i++] !== ')') throw new FindError("find: unmatched `('"); return e; }
      case '!': case '-not': return { kind: 'not', a: primary() };
      case '-name': case '-iname': {
        const re = globRe(takeArg(t), t === '-iname');
        return { kind: 'pred', f: (p) => re.test(baseName(p) || p) };
      }
      case '-path': case '-ipath': case '-wholename': {
        const re = globRe(takeArg(t), t === '-ipath');
        return { kind: 'pred', f: (p) => re.test(p) };
      }
      case '-type': {
        const v = takeArg(t);
        if (!/^[fdl]$/.test(v)) throw new FindError(`find: Unknown argument to -type: ${v}`);
        const kind = v === 'f' ? 'file' : v === 'd' ? 'dir' : 'link';
        return { kind: 'pred', f: (_p, n) => n.kind === kind };
      }
      case '-maxdepth': st.limit = Number(takeArg(t)); return { kind: 'pred', f: () => true };
      case '-mindepth': st.min = Number(takeArg(t)); return { kind: 'pred', f: () => true };
      case '-empty': return { kind: 'pred', f: (_p, n) => (n.kind === 'dir' ? !Object.keys(n.children).length : n.kind === 'file' && n.data === '') };
      case '-user': {
        const u = takeArg(t);
        const owner = listUsers(ctx.m.fs).find((x) => x.name === u);
        if (!owner && !/^\d+$/.test(u)) throw new FindError(`find: ${cq(u)} is not the name of a known user`);
        const uid = owner ? owner.uid : Number(u);
        return { kind: 'pred', f: (_p, n) => n.uid === uid };
      }
      case '-print': st.hasAction = true; return { kind: 'action', run: (p) => { ctx.out(p + '\n'); return true; } };
      case '-delete': st.hasAction = true; st.delete = true; return { kind: 'action', run: () => true };
      case '-exec': case '-execdir': {
        const cmd: string[] = [];
        let plus = false;
        for (;;) {
          if (i >= toks.length) throw new FindError("find: missing argument to `-exec'");
          const x = toks[i++];
          if (x === ';') break;
          if (x === '+' && cmd[cmd.length - 1] === '{}') { plus = true; break; }
          cmd.push(x);
        }
        st.hasAction = true;
        if (plus) {
          const batch = { cmd: cmd.slice(0, -1), files: [] as string[] };
          st.plusBatches.push(batch);
          return { kind: 'action', run: (p) => { batch.files.push(p); return true; } };
        }
        return { kind: 'action', run: async (p) => (await ctx.sh.run(shellQuote(cmd.map((c) => c.split('{}').join(p))))) === 0 };
      }
      default:
        throw new FindError(t.startsWith('-') ? `\0${t}` : `find: paths must precede expression: \`${t}'`);
    }
  };
  const andExpr = (): Expr => {
    let e = primary();
    while (i < toks.length && peek() !== '-o' && peek() !== ')' && peek() !== '-or') {
      if (peek() === '-a' || peek() === '-and') i++;
      e = { kind: 'and', a: e, b: primary() };
    }
    return e;
  };
  const orExpr = (): Expr => {
    let e = andExpr();
    while (peek() === '-o' || peek() === '-or') { i++; e = { kind: 'or', a: e, b: andExpr() }; }
    return e;
  };
  if (!toks.length) return null;
  return orExpr();
}

async function evalExpr(e: Expr, p: string, n: FsNode, d: number): Promise<boolean> {
  switch (e.kind) {
    case 'pred': return e.f(p, n, d);
    case 'not': return !(await evalExpr(e.a, p, n, d));
    case 'and': return (await evalExpr(e.a, p, n, d)) && (await evalExpr(e.b, p, n, d));
    case 'or': return (await evalExpr(e.a, p, n, d)) || (await evalExpr(e.b, p, n, d));
    case 'action': return e.run(p, n);
  }
}

register('find', async (ctx) => {
  const argv = ctx.argv.slice(1);
  let k = 0;
  while (k < argv.length && !/^(-|!$|\()/.test(argv[k]) ) k++;
  const paths = argv.slice(0, k);
  const toks = argv.slice(k);
  if (toks[0] === '--help') return 0;
  const st = { limit: Infinity, min: 0, delete: false, hasAction: false, plusBatches: [] as { cmd: string[]; files: string[] }[] };
  let expr: Expr | null;
  try { expr = parseFind(ctx, toks, st); } catch (e) {
    if (!(e instanceof FindError)) throw e;
    if (e.message.startsWith('\0')) { ctx.note(`find: ${e.message.slice(1)} is not simulated in this lab`); return 1; }
    ctx.err(e.message + '\n');
    return 1;
  }
  const fs = ctx.m.fs;
  let status = 0;
  let visited = 0;
  const walkOrder = async (disp: string, depth: number): Promise<void> => {
    if (ctx.tty.interrupted()) return;
    const p = abs(ctx, disp);
    const r = fsTry(() => fs.lstat(p, ctx.cred));
    if ('err' in r) { ctx.err(`find: ${cq(disp)}: ${r.err}\n`); status = 1; return; }
    const node = r.v;
    let children: string[] = [];
    if (node.kind === 'dir' && depth < st.limit) {
      const names = fsTry(() => fs.readdir(p, ctx.cred));
      if ('err' in names) { ctx.err(`find: ${cq(disp)}: ${names.err}\n`); status = 1; } else children = names.v;
    }
    let hit = false;
    if (depth >= st.min) {
      hit = expr ? await evalExpr(expr, disp, node, depth) : true;
      if (hit && !st.hasAction) ctx.out(disp + '\n');
    }
    for (const nm of children) {
      await walkOrder(joinPath(disp, nm), depth + 1);
      if (ctx.tty.interrupted()) return;
    }
    if (st.delete && hit) {
      const res = fsTry(() => (node.kind === 'dir' ? fs.rmdir(p, ctx.cred) : fs.unlink(p, ctx.cred)));
      if ('err' in res) { ctx.err(`find: cannot delete ${cq(disp)}: ${res.err}\n`); status = 1; }
    }
    if (++visited % 20 === 0) await ctx.tty.yield();
  };
  for (const root of paths.length ? paths : ['.']) {
    emitRead(ctx, root);
    await walkOrder(root, 0);
    await ctx.tty.yield();
    if (ctx.tty.interrupted()) return 130;
  }
  for (const b of st.plusBatches) if (b.files.length) { if ((await ctx.sh.run(shellQuote([...b.cmd, ...b.files]))) !== 0) status = 1; }
  return status;
}, { pkg: 'findutils' });

// ---------- tree ----------
register('tree', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), {
    cmd: 'tree', known: 'ad', real: 'ifFhpugsDvtrCnNqQ', withValue: 'L', realLong: ['dirsfirst', 'noreport', 'charset', 'du'], invalid: (fl) => `tree: Invalid argument \`${fl}'.\nusage: tree [-acdfghilnpqrstuvxACDFJQNSUX] [-L level [-R]] [-H  baseHREF] [-T title]\n\t[-o filename] [--nolinks] [-P pattern] [-I pattern] [--inodes]\n\t[--device] [--noreport] [--nolinks] [--dirsfirst] [--charset charset]\n\t[--filelimit[=]#] [--si] [--timefmt[=]<f>] [--sort[=]<name>] [--version]\n\t[--help] [--] [directory ...]`,
  });
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const all = f.flags.has('a'), dirsOnly = f.flags.has('d');
  const maxLevel = f.values.L !== undefined ? Number(f.values.L) : Infinity;
  if (f.values.L !== undefined && !(maxLevel >= 1)) { ctx.err('tree: Invalid level, must be greater than 0.\n'); return 1; }
  const fs = ctx.m.fs;
  let status = 0;
  for (const root of f.args.length ? f.args : ['.']) {
    let dirs = 0, files = 0;
    let s = root + '\n';
    const r = fsTry(() => fs.stat(abs(ctx, root), ctx.cred));
    emitRead(ctx, root);
    if ('err' in r) {
      ctx.out(`${root} [error opening dir]\n\n0 directories, 0 files\n`);
      status = 2;
      continue;
    }
    const rec = async (p: string, prefix: string, level: number): Promise<void> => {
      if (level > maxLevel || ctx.tty.interrupted()) return;
      const names = fsTry(() => fs.readdir(p, ctx.cred));
      if ('err' in names) { return; }
      const shown = names.v.filter((n) => (all || !n.startsWith('.')) && (!dirsOnly || fs.lstat(joinPath(p, n)).kind === 'dir'));
      for (let i = 0; i < shown.length; i++) {
        const nm = shown[i];
        const np = joinPath(p, nm);
        const ln = fs.lstat(np);
        const isDir = ln.kind === 'dir';
        const last = i === shown.length - 1;
        s += `${prefix}${last ? '└── ' : '├── '}${nm}${ln.kind === 'link' ? ` -> ${ln.target}` : ''}\n`;
        if (isDir) { dirs++; await rec(np, prefix + (last ? '    ' : '│   '), level + 1); } else files++;
      }
      if (level % 8 === 0) await ctx.tty.yield();
    };
    await rec(abs(ctx, root), '', 1);
    const rep = `\n${dirs} ${dirs === 1 ? 'directory' : 'directories'}${dirsOnly ? '' : `, ${files} ${files === 1 ? 'file' : 'files'}`}\n`;
    ctx.out(s + rep);
  }
  return status;
}, { pkg: 'tree' });

// ---------- xargs ----------
function splitItems(text: string, nul: boolean): string[] {
  if (nul) return text.split('\0').filter((x) => x !== '');
  const items: string[] = [];
  let cur = '', has = false, quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote) quote = ''; else cur += c; continue; }
    if (c === '"' || c === "'") { quote = c; has = true; continue; }
    if (c === '\\' && i + 1 < text.length) { cur += text[++i]; has = true; continue; }
    if (/\s/.test(c)) { if (has) { items.push(cur); cur = ''; has = false; } continue; }
    cur += c; has = true;
  }
  if (has) items.push(cur);
  return items;
}

register('xargs', async (ctx) => {
  // options end at the first non-option word: the rest is the command
  const argv = ctx.argv.slice(1);
  let k = 0;
  const o: { n?: number; I?: string; nul: boolean; r: boolean; t: boolean } = { nul: false, r: false, t: false };
  while (k < argv.length && argv[k].startsWith('-') && argv[k] !== '-') {
    const a = argv[k++];
    if (a === '-0' || a === '--null') o.nul = true;
    else if (a === '-r' || a === '--no-run-if-empty') o.r = true;
    else if (a === '-t' || a === '--verbose') o.t = true;
    else if (a === '-n') o.n = Number(argv[k++]);
    else if (/^-n\d+$/.test(a)) o.n = Number(a.slice(2));
    else if (a === '-I') o.I = argv[k++];
    else if (a.startsWith('-I') && a.length > 2) o.I = a.slice(2);
    else if (a === '-i') o.I = '{}';
    else if (/^-[PLsda]$/.test(a)) { k++; ctx.note(`option ${a} is not simulated in this lab`); }
    else if (/^-[PLsda].+/.test(a)) ctx.note(`option ${a.slice(0, 2)} is not simulated in this lab`);
    else if (a === '--') break;
    else { ctx.err(`xargs: invalid option -- '${a.replace(/^-+/, '')}'\nTry 'xargs --help' for more information.\n`); return 1; }
  }
  const cmd = argv.slice(k).length ? argv.slice(k) : ['echo'];
  if (!(await fillStdin(ctx))) return 130;
  const items = splitItems(ctx.stdin, o.nul);
  if (!items.length && o.r) return 0;
  const batches: string[][] = [];
  if (o.I) for (const it of items) batches.push([it]);
  else if (o.n) for (let i = 0; i < items.length; i += o.n) batches.push(items.slice(i, i + o.n));
  else batches.push(items);
  let st = 0;
  for (const b of batches) {
    if (ctx.tty.interrupted()) return 130;
    const line = o.I ? cmd.map((c) => c.split(o.I!).join(b[0])) : [...cmd, ...b];
    if (o.t) ctx.err(line.join(' ') + '\n');
    const code = await ctx.sh.run(shellQuote(line));
    if (code === 255) return 124;
    if (code !== 0) st = 123;
    await ctx.tty.yield();
  }
  return st;
}, { pkg: 'findutils' });
