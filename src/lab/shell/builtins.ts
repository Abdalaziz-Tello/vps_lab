// Shell builtins (run inside the Shell, can change its state) and the small shell-level
// commands that live in /usr/bin (sleep, clear, bash, sh).
import { FsError } from '../types';
import type { Ctx } from '../types';
import { parse } from './parser';
import type { Script, SimpleCmd, Word } from './parser';
import { register } from './registry';
import { readFileForCtx, strerror } from '../core/devices';
import type { Shell, Frame } from './exec';
import type { Io } from './io';

export type Builtin = (sh: Shell, ctx: Ctx, io: Io) => Promise<number>;

export const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'case', 'esac', 'for', 'select', 'while', 'until', 'do', 'done', 'in', 'function', 'time', '{', '}', '!', '[[', ']]', 'coproc']);

/** Exported variables of a frame. */
export function exportedVars(f: Frame): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of f.exported) if (f.vars[k] !== undefined) out[k] = f.vars[k];
  return out;
}

export function firstWordLiteral(c: SimpleCmd): string | null {
  const w = c.words[0];
  return w && w.length === 1 && w[0].t === 'lit' ? w[0].v : null;
}

/** First if/for/while/case-style keyword used as a command word, or null. */
export function usesKeyword(script: Script): string | null {
  for (const a of script) {
    for (const p of [a.first, ...a.rest.map((r) => r.p)]) {
      for (const c of p.cmds) {
        const w = firstWordLiteral(c);
        if (w && KEYWORDS.has(w) && w !== '!') return w;
      }
    }
  }
  return null;
}

const isName = (s: string) => /^[A-Za-z_]\w*$/.test(s);
const sq = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;

// ---------- rc files (~/.bashrc) ----------

/** Expand a word without running anything; null if it needs $(...) or globbing. */
function staticWord(w: Word, f: Frame, home: string): string | null {
  let s = '';
  const sub = (v: string) => v.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (_m, n: string) => f.vars[n] ?? '');
  for (const p of w) {
    if (p.t === 'lit' || p.t === 'sq') s += p.v;
    else if (p.t === 'dq') { if (/\$\(|`/.test(p.v)) return null; s += sub(p.v.replace(/\\([$`"\\])/g, '$1')); }
    else if (p.t === 'var') { if (!isName(p.v.replace(/^\{/, ''))) return null; s += f.vars[p.v.replace(/^\{/, '')] ?? ''; }
    else if (p.t === 'tilde') s += p.v ? '~' + p.v : home;
    else return null;
  }
  return s;
}

/**
 * Run the parts of an rc file this lab understands — `alias`, `export`, top-level `NAME=value`
 * and `. file` / `source file` — synchronously and silently. Everything else (if/case blocks,
 * shopt, lesspipe, prompt setup) is skipped.
 */
export function runRc(sh: Shell, f: Frame, text: string, home: string, depth: number): void {
  if (depth > 4) return;
  let block = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const w0 = line.split(/[\s;]+/)[0];
    if (/^(if|case|for|while|until|select)$/.test(w0)) { block++; continue; }
    if (/^(fi|esac|done|\})$/.test(w0)) { block = Math.max(0, block - 1); continue; }
    if (/^[\w-]+\s*\(\)/.test(line)) { block++; continue; }
    let cmd;
    try {
      const s = parse(line);
      if (s.length !== 1 || s[0].rest.length || s[0].first.cmds.length !== 1) continue;
      cmd = s[0].first.cmds[0];
    } catch { continue; }
    const words = cmd.words.map((w) => staticWord(w, f, home));
    if (words.some((w) => w === null)) continue;
    const argv = words as string[];
    if (argv[0] === 'alias') {
      for (const a of argv.slice(1)) {
        const eq = a.indexOf('=');
        if (eq > 0) f.aliases.set(a.slice(0, eq), a.slice(eq + 1));
      }
    } else if (argv[0] === 'export') {
      for (const a of argv.slice(1)) {
        const eq = a.indexOf('=');
        const n = eq < 0 ? a : a.slice(0, eq);
        if (!isName(n)) continue;
        if (eq >= 0) f.vars[n] = a.slice(eq + 1);
        f.exported.add(n);
      }
    } else if (argv.length === 0 && block === 0) {
      for (const a of cmd.assigns) {
        const v = staticWord(a.value, f, home);
        if (v !== null) f.vars[a.name] = v;
      }
    } else if ((argv[0] === '.' || argv[0] === 'source') && argv[1]) {
      try { runRc(sh, f, sh.m.fs.readFile(sh.m.fs.resolve(f.cwd, argv[1]), f.cred), home, depth + 1); } catch { /* missing */ }
    }
  }
}

// ---------- test / [ ----------

class TestError extends Error {}

const BINARY = new Set(['=', '==', '!=', '<', '>', '-eq', '-ne', '-lt', '-le', '-gt', '-ge']);

function evalTest(ctx: Ctx, a: string[]): boolean {
  if (a.length === 0) return false;
  if (a.length > 3) {
    const orAt = a.indexOf('-o', 1);
    if (orAt > 0 && orAt < a.length - 1) return evalTest(ctx, a.slice(0, orAt)) || evalTest(ctx, a.slice(orAt + 1));
    const andAt = a.indexOf('-a', 1);
    if (andAt > 0 && andAt < a.length - 1) return evalTest(ctx, a.slice(0, andAt)) && evalTest(ctx, a.slice(andAt + 1));
  }
  if (a.length === 3 && BINARY.has(a[1])) return binary(a[0], a[1], a[2]);
  if (a[0] === '!' && a.length > 1) return !evalTest(ctx, a.slice(1));
  if (a.length === 1) return a[0] !== '';
  if (a.length === 2) return unary(ctx, a[0], a[1]);
  if (a.length === 3) throw new TestError(`${a[1]}: binary operator expected`);
  throw new TestError('too many arguments');
}

function unary(ctx: Ctx, op: string, v: string): boolean {
  if (op === '-z') return v === '';
  if (op === '-n') return v !== '';
  const fs = ctx.m.fs;
  const abs = fs.resolve(ctx.cwd, v);
  const st = (follow: boolean) => {
    try { return follow ? fs.stat(abs, ctx.cred) : fs.lstat(abs, ctx.cred); } catch { return null; }
  };
  switch (op) {
    case '-e': case '-a': return !!st(true);
    case '-f': return st(true)?.kind === 'file';
    case '-d': return st(true)?.kind === 'dir';
    case '-L': case '-h': return st(false)?.kind === 'link';
    case '-s': { const n = st(true); return !!n && (n.kind !== 'file' || n.data.length > 0); }
    case '-r': case '-w': case '-x': {
      const n = st(true);
      return !!n && fs.can(n, ctx.cred, op[1] as 'r' | 'w' | 'x');
    }
    default: throw new TestError(`${op}: unary operator expected`);
  }
}

function int(v: string): number {
  if (!/^\s*-?\d+\s*$/.test(v)) throw new TestError(`${v}: integer expression expected`);
  return Number(v);
}

function binary(l: string, op: string, r: string): boolean {
  switch (op) {
    case '=': case '==': return l === r;
    case '!=': return l !== r;
    case '<': return l < r;
    case '>': return l > r;
    case '-eq': return int(l) === int(r);
    case '-ne': return int(l) !== int(r);
    case '-lt': return int(l) < int(r);
    case '-le': return int(l) <= int(r);
    case '-gt': return int(l) > int(r);
    case '-ge': return int(l) >= int(r);
    default: throw new TestError(`${op}: binary operator expected`);
  }
}

// ---------- echo ----------

const ECHO_ESC: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\' };

function echoEscapes(s: string): { text: string; stop: boolean } {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== '\\' || i + 1 >= s.length) { out += c; continue; }
    const n = s[++i];
    if (n === 'c') return { text: out, stop: true };
    if (n in ECHO_ESC) { out += ECHO_ESC[n]; continue; }
    if (n === '0') {
      const m = /^[0-7]{0,3}/.exec(s.slice(i + 1))![0];
      out += String.fromCharCode(parseInt(m || '0', 8) & 255);
      i += m.length;
      continue;
    }
    if (n === 'x') {
      const m = /^[0-9a-fA-F]{1,2}/.exec(s.slice(i + 1));
      if (m) { out += String.fromCharCode(parseInt(m[0], 16)); i += m[0].length; continue; }
    }
    out += '\\' + n;
  }
  return { text: out, stop: false };
}

// ---------- builtins ----------

const HELP_HEAD = `GNU bash, version 5.2.21(1)-release (x86_64-pc-linux-gnu)
These shell commands are defined internally.  Type \`help' to see this list.
Type \`help name' to find out more about the function \`name'.
Use \`info bash' to find out more about the shell in general.
Use \`man -k' or \`info' to find out more about commands not in this list.

A star (*) next to a name means that the command is disabled.

`;

const SYNOPSIS: Record<string, string> = {
  ':': ':',
  '.': '. filename [arguments]',
  '[': '[ arg... ]',
  alias: 'alias [-p] [name[=value] ... ]',
  cd: 'cd [-L|[-P [-e]] [-@]] [dir]',
  echo: 'echo [-neE] [arg ...]',
  eval: 'eval [arg ...]',
  exit: 'exit [n]',
  export: 'export [-fn] [name[=value] ...] or export -p',
  false: 'false',
  help: 'help [-dms] [pattern ...]',
  history: 'history [-c] [-d offset] [n] or history -anrw [filename] or history -ps arg [arg...]',
  logout: 'logout [n]',
  pwd: 'pwd [-LP]',
  read: 'read [-ers] [-a array] [-d delim] [-i text] [-n nchars] [-N nchars] [-p prompt] [-t timeout] [-u fd] [name ...]',
  shopt: 'shopt [-pqsu] [-o] [optname ...]',
  source: 'source filename [arguments]',
  test: 'test [expr]',
  true: 'true',
  type: 'type [-afptP] name [name ...]',
  unalias: 'unalias [-a] name [name ...]',
  unset: 'unset [-f] [-v] [-n] [name ...]',
};

function cdB(sh: Shell, ctx: Ctx): Promise<number> {
  const f = sh.top;
  const args = ctx.argv.slice(1).filter((a) => a !== '-L' && a !== '-P');
  const err = (s: string) => { ctx.err(sh.shellError(`cd: ${s}`)); return Promise.resolve(1); };
  if (args.length > 1) return err('too many arguments');
  let dir = args[0];
  let print = false;
  if (dir === undefined) {
    dir = f.vars.HOME;
    if (!dir) return err('HOME not set');
  } else if (dir === '-') {
    dir = f.vars.OLDPWD;
    if (!dir) return err('OLDPWD not set');
    print = true;
  }
  if (dir === '') return Promise.resolve(0);
  try {
    sh.cd(dir);
  } catch (e) {
    if (e instanceof FsError) return err(`${dir}: ${strerror(e.code)}`);
    throw e;
  }
  if (print) ctx.out(sh.cwd() + '\n');
  return Promise.resolve(0);
}

async function exportB(sh: Shell, ctx: Ctx): Promise<number> {
  const f = sh.top;
  let args = ctx.argv.slice(1);
  let unexport = false;
  while (args[0]?.startsWith('-')) {
    if (args[0] === '-n') unexport = true;
    else if (args[0] !== '-p' && args[0] !== '--') { ctx.err(sh.shellError(`export: ${args[0]}: invalid option`) + 'export: usage: export [-fn] [name[=value] ...] or export -p\n'); return 2; }
    args = args.slice(1);
  }
  if (!args.length) {
    const vars = exportedVars(f);
    for (const k of Object.keys(vars).sort()) {
      ctx.out(`declare -x ${k}="${vars[k].replace(/["\\$`]/g, '\\$&')}"\n`);
    }
    return 0;
  }
  let st = 0;
  for (const a of args) {
    const eq = a.indexOf('=');
    const n = eq < 0 ? a : a.slice(0, eq);
    if (!isName(n)) { ctx.err(sh.shellError(`export: \`${a}': not a valid identifier`)); st = 1; continue; }
    if (unexport) { f.exported.delete(n); continue; }
    if (eq >= 0) f.vars[n] = a.slice(eq + 1);
    f.exported.add(n);
  }
  return st;
}

async function unsetB(sh: Shell, ctx: Ctx): Promise<number> {
  const f = sh.top;
  let st = 0;
  for (const n of ctx.argv.slice(1)) {
    if (n === '-v' || n === '-f') continue;
    if (!isName(n)) { ctx.err(sh.shellError(`unset: \`${n}': not a valid identifier`)); st = 1; continue; }
    delete f.vars[n];
    f.exported.delete(n);
  }
  return st;
}

async function aliasB(sh: Shell, ctx: Ctx): Promise<number> {
  const al = sh.top.aliases;
  const args = ctx.argv.slice(1).filter((a) => a !== '-p');
  const show = (n: string) => ctx.out(`alias ${n}=${sq(al.get(n)!)}\n`);
  if (!args.length) { for (const n of [...al.keys()].sort()) show(n); return 0; }
  let st = 0;
  for (const a of args) {
    const eq = a.indexOf('=');
    if (eq > 0) { al.set(a.slice(0, eq), a.slice(eq + 1)); continue; }
    if (al.has(a)) show(a);
    else { ctx.err(sh.shellError(`alias: ${a}: not found`)); st = 1; }
  }
  return st;
}

async function unaliasB(sh: Shell, ctx: Ctx): Promise<number> {
  const al = sh.top.aliases;
  const args = ctx.argv.slice(1);
  if (!args.length) { ctx.err('unalias: usage: unalias [-a] name [name ...]\n'); return 2; }
  if (args[0] === '-a') { al.clear(); return 0; }
  let st = 0;
  for (const a of args) {
    if (!al.delete(a)) { ctx.err(sh.shellError(`unalias: ${a}: not found`)); st = 1; }
  }
  return st;
}

async function historyB(sh: Shell, ctx: Ctx): Promise<number> {
  const h = sh.history();
  const a = ctx.argv[1];
  if (a === '-c') { h.length = 0; return 0; }
  let from = 0;
  if (a !== undefined) {
    if (!/^\d+$/.test(a)) { ctx.err(sh.shellError(`history: ${a}: numeric argument required`)); return 1; }
    from = Math.max(0, h.length - Number(a));
  }
  let s = '';
  for (let i = from; i < h.length; i++) s += `${String(i + 1).padStart(5)}  ${h[i]}\n`;
  ctx.out(s);
  return 0;
}

async function typeB(sh: Shell, ctx: Ctx): Promise<number> {
  let args = ctx.argv.slice(1);
  const terse = args[0] === '-t';
  if (terse) args = args.slice(1);
  let st = 0;
  for (const n of args) {
    const al = sh.top.aliases.get(n);
    const r = (kind: string, text: string) => ctx.out((terse ? kind : text) + '\n');
    if (al !== undefined) r('alias', `${n} is aliased to \`${al}'`);
    else if (KEYWORDS.has(n)) r('keyword', `${n} is a shell keyword`);
    else if (BUILTINS[n]) r('builtin', `${n} is a shell builtin`);
    else {
      const res = sh.resolveCommand(n, sh.top.vars.PATH ?? '');
      if (res && res.kind !== 'error') r('file', `${n} is ${res.path}`);
      else { if (!terse) ctx.err(sh.shellError(`type: ${n}: not found`)); st = 1; }
    }
  }
  return st;
}

async function exitB(sh: Shell, ctx: Ctx, io: Io, logout: boolean): Promise<number> {
  const name = logout ? 'logout' : 'exit';
  if (logout && !sh.top.login && !sh.inSubshellNow) {
    ctx.err(sh.shellError("logout: not login shell: use `exit'"));
    return 1;
  }
  const args = ctx.argv.slice(1);
  if (args.length > 1) { ctx.err(sh.shellError(`${name}: too many arguments`)); return 1; }
  let code = sh.lastExit;
  if (args.length) {
    if (/^-?\d+$/.test(args[0])) code = ((Number(args[0]) % 256) + 256) % 256;
    else { ctx.err(sh.shellError(`${name}: ${args[0]}: numeric argument required`)); code = 2; }
  }
  return sh.doExit(code, io);
}

async function sourceB(sh: Shell, ctx: Ctx, io: Io): Promise<number> {
  const file = ctx.argv[1];
  if (file === undefined) {
    ctx.err(sh.shellError(`${ctx.argv[0]}: filename argument required`) + `${ctx.argv[0]}: usage: ${SYNOPSIS[ctx.argv[0]]}\n`);
    return 2;
  }
  let text: string;
  try { text = readFileForCtx(ctx, file); } catch (e) {
    if (e instanceof FsError) { ctx.err(sh.shellError(`${file}: ${strerror(e.code)}`)); return 1; }
    throw e;
  }
  let structured: boolean;
  try { structured = usesKeyword(parse(text)) !== null; } catch { structured = true; }
  if (structured) {
    runRc(sh, sh.top, text, sh.top.vars.HOME ?? '/', 0);
    ctx.note(`if/case/for/while blocks are not simulated; only alias, export and variable lines of ${file} were run`);
    return 0;
  }
  return sh.execText(text, io);
}

async function testB(sh: Shell, ctx: Ctx): Promise<number> {
  const name = ctx.argv[0];
  const args = ctx.argv.slice(1);
  if (name === '[') {
    if (args[args.length - 1] !== ']') { ctx.err(sh.shellError("[: missing `]'")); return 2; }
    args.pop();
  }
  try {
    return evalTest(ctx, args) ? 0 : 1;
  } catch (e) {
    if (e instanceof TestError) { ctx.err(sh.shellError(`${name}: ${e.message}`)); return 2; }
    throw e;
  }
}

async function readB(sh: Shell, ctx: Ctx, io: Io): Promise<number> {
  const a = ctx.argv.slice(1);
  let prompt = '';
  let secret = false;
  let raw = false;
  const names: string[] = [];
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    if (x === '-p') prompt = a[++i] ?? '';
    else if (x === '-s') secret = true;
    else if (x === '-r') raw = true;
    else if (/^-[rs]+$/.test(x)) { if (x.includes('s')) secret = true; if (x.includes('r')) raw = true; }
    else if (x.startsWith('-') && x.length > 1) { ctx.note(`option ${x} of read is not simulated in this lab`); if (/^-[tnNdaiu]$/.test(x)) i++; }
    else names.push(x);
  }
  let line: string | null;
  if (io.stdin === null) {
    line = await ctx.tty.readLine(prompt, { secret, echoNewline: !secret });
    if (line !== null && secret) ctx.secret(line);
  } else {
    line = io.stdin === '' ? null : io.stdin.split('\n')[0];
  }
  if (line === null) return 1;
  if (!raw) line = line.replace(/\\(.)/g, '$1');
  const vars = names.length ? names : ['REPLY'];
  const f = sh.top;
  if (!names.length) { f.vars.REPLY = line; return 0; }
  let rest = line.replace(/^[ \t]+/, '');
  for (let i = 0; i < vars.length; i++) {
    if (!isName(vars[i])) { ctx.err(sh.shellError(`read: \`${vars[i]}': not a valid identifier`)); return 1; }
    if (i === vars.length - 1) { f.vars[vars[i]] = rest.replace(/[ \t]+$/, ''); break; }
    const m = /^(\S*)[ \t]*/.exec(rest)!;
    f.vars[vars[i]] = m[1];
    rest = rest.slice(m[0].length);
  }
  return 0;
}

async function helpB(sh: Shell, ctx: Ctx): Promise<number> {
  const topics = ctx.argv.slice(1);
  if (!topics.length) {
    ctx.out(HELP_HEAD + Object.keys(SYNOPSIS).sort().map((k) => ` ${SYNOPSIS[k]}\n`).join(''));
    return 0;
  }
  let st = 0;
  for (const t of topics) {
    if (SYNOPSIS[t]) ctx.out(`${t}: ${SYNOPSIS[t]}\n`);
    else {
      ctx.err(sh.shellError(`help: no help topics match \`${t}'.  Try \`help help' or \`man -k ${t}' or \`info ${t}'.`));
      st = 1;
    }
  }
  return st;
}

export const BUILTINS: Record<string, Builtin> = {
  cd: (sh, ctx) => cdB(sh, ctx),
  umask: async (sh, ctx) => {
    const args = ctx.argv.slice(1);
    const f = sh.top;
    const sym = args[0] === '-S';
    const rest = sym ? args.slice(1) : args;
    if (!rest.length) {
      const m = f.umask;
      const bits = (sh2: number) => ['r', 'w', 'x'].filter((_c, i) => !((m >> sh2) & (4 >> i))).join('');
      ctx.out(sym ? `u=${bits(6)},g=${bits(3)},o=${bits(0)}\n` : `${m.toString(8).padStart(4, '0')}\n`);
      return 0;
    }
    const v = rest[0];
    if (!/^\d+$/.test(v)) {
      if (/^[ugoa]*[-+=]/.test(v)) { ctx.note('symbolic umask modes are not simulated in this lab (use an octal mask)'); return 0; }
      ctx.err(sh.shellError(`umask: ${v}: invalid octal number`)); return 1;
    }
    const n = parseInt(v, 8);
    if (/[89]/.test(v) || n > 0o777) { ctx.err(sh.shellError(`umask: ${v}: octal number out of range`)); return 1; }
    f.umask = n;
    return 0;
  },
  pwd: async (sh, ctx) => {
    const bad = ctx.argv.slice(1).find((a) => a.startsWith('-') && !/^-[LP]+$/.test(a));
    if (bad) { ctx.err(sh.shellError(`pwd: ${bad.slice(0, 2)}: invalid option`) + 'pwd: usage: pwd [-LP]\n'); return 2; }
    ctx.out(sh.cwd() + '\n');
    return 0;
  },
  echo: async (_sh, ctx) => {
    const a = ctx.argv;
    let i = 1;
    let nl = true;
    let esc = false;
    while (i < a.length && /^-[neE]+$/.test(a[i])) {
      for (const c of a[i].slice(1)) { if (c === 'n') nl = false; else esc = c === 'e'; }
      i++;
    }
    let s = a.slice(i).join(' ');
    if (esc) { const r = echoEscapes(s); s = r.text; if (r.stop) nl = false; }
    ctx.out(s + (nl ? '\n' : ''));
    return 0;
  },
  export: (sh, ctx) => exportB(sh, ctx),
  unset: (sh, ctx) => unsetB(sh, ctx),
  alias: (sh, ctx) => aliasB(sh, ctx),
  unalias: (sh, ctx) => unaliasB(sh, ctx),
  history: (sh, ctx) => historyB(sh, ctx),
  type: (sh, ctx) => typeB(sh, ctx),
  true: async () => 0,
  false: async () => 1,
  ':': async () => 0,
  exit: (sh, ctx, io) => exitB(sh, ctx, io, false),
  logout: (sh, ctx, io) => exitB(sh, ctx, io, true),
  source: (sh, ctx, io) => sourceB(sh, ctx, io),
  '.': (sh, ctx, io) => sourceB(sh, ctx, io),
  test: (sh, ctx) => testB(sh, ctx),
  '[': (sh, ctx) => testB(sh, ctx),
  read: (sh, ctx, io) => readB(sh, ctx, io),
  help: (sh, ctx) => helpB(sh, ctx),
  eval: (sh, ctx, io) => sh.execText(ctx.argv.slice(1).join(' '), io),
  shopt: async (_sh, ctx) => { ctx.note('shell options (shopt) are not simulated in this lab'); return 0; },
};

// ---------- /usr/bin commands that belong to the shell layer ----------

function parseDuration(s: string): number | null {
  const m = /^(\d+(?:\.\d*)?|\.\d+)([smhd]?)$/.exec(s);
  if (!m) return null;
  const mult = { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]]!;
  return Number(m[1]) * mult * 1000;
}

register('sleep', async (ctx) => {
  const args = ctx.argv.slice(1);
  const usage = "Try 'sleep --help' for more information.\n";
  if (!args.length) { ctx.err('sleep: missing operand\n' + usage); return 1; }
  let ms = 0;
  for (const a of args) {
    const d = parseDuration(a);
    if (d === null) { ctx.err(`sleep: invalid time interval '${a}'\n` + usage); return 1; }
    ms += d;
  }
  const sh = ctx.sh as Shell;
  while (ms > 0) {
    if (ctx.tty.interrupted()) return 130;
    const step = Math.min(ms, 100);
    await sh.delay(step);
    await ctx.tty.yield();
    ms -= step;
  }
  return ctx.tty.interrupted() ? 130 : 0;
}, { pkg: 'coreutils' });

register('clear', async (ctx) => { ctx.out('\x1b[H\x1b[2J\x1b[3J'); return 0; }, { pkg: 'ncurses-bin' });

async function bashCmd(ctx: Ctx): Promise<number> {
  const sh = ctx.sh as Shell;
  const me = ctx.argv[0].split('/').pop() ?? 'bash';
  const a = ctx.argv.slice(1);
  const io: Io = { stdin: ctx.stdin || null, out: { write: ctx.out }, err: { write: ctx.err } };
  let login = false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    if (x === '-c') {
      const cmd = a[i + 1];
      if (cmd === undefined) { ctx.err(`${me}: -c: option requires an argument\n`); return 2; }
      return sh.runScriptText(cmd, me, io, { dash: me === 'sh', args: a.slice(i + 3), zero: a[i + 2] ?? me });
    }
    if (x === '-l' || x === '--login') { login = true; continue; }
    if (x === '-' || x === '-s') break;
    if (x.startsWith('-')) { ctx.note(`option ${x} is not simulated in this lab`); continue; }
    let text: string;
    try { text = readFileForCtx(ctx, x); } catch (e) {
      if (e instanceof FsError) { ctx.err(`${me}: ${x}: ${strerror(e.code)}\n`); return e.code === 'ENOENT' ? 127 : 126; }
      throw e;
    }
    return sh.runScriptText(text, x, io, { args: a.slice(i + 1), dash: me === 'sh' });
  }
  // a pipe or redirect on stdin is the script (even an empty one, e.g. after a failed curl)
  if (!ctx.stdinTty) return sh.runScriptText(ctx.stdin, me, io, { dash: me === 'sh' });
  sh.pushUser(ctx.user, login);
  return 0;
}

register('bash', bashCmd, { pkg: 'bash' });
register('sh', bashCmd, { pkg: 'dash' });
