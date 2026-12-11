// Text commands: cat, head, tail, wc, grep, sort, uniq, cut, tr, tee. (printf, diff, awk, sed live in edit.ts.)
import { FsError } from '../types';
import type { Ctx } from '../types';
import { register } from '../shell/registry';
import { parseFlags } from '../core/flags';
import { strerror, readFileForCtx } from '../core/devices';
import type { Shell } from '../shell/exec';
import { toJsRegex, literalRegex } from './regex';
import { spec, q, cq, abs, emitRead, fsTry, flagProblems, joinPath, nodeAt, takeMulti, fillStdin } from './util';

export const lines = (s: string): string[] => { const l = s.split('\n'); if (l[l.length - 1] === '') l.pop(); return l; };
export const nl = (l: string[]) => (l.length ? l.join('\n') + '\n' : '');

/** Read a file operand (or `-` for stdin); prints `<cmd>: <name>: <strerror>` and returns null on failure. */
export function slurp(ctx: Ctx, cmd: string, name: string, verb?: string): string | null {
  try {
    if (name === '-') return ctx.stdin;
    emitRead(ctx, name);
    return readFileForCtx(ctx, name);
  } catch (e) {
    if (!(e instanceof FsError)) throw e;
    if (verb && e.code !== 'EISDIR') ctx.err(`${cmd}: cannot open ${q(name)} for ${verb}: ${strerror(e.code)}\n`);
    else if (verb) ctx.err(`${cmd}: error reading ${q(name)}: ${strerror(e.code)}\n`);
    else if (cmd === 'sed') ctx.err(`sed: can't read ${name}: ${strerror(e.code)}\n`);
    else ctx.err(`${cmd}: ${name}: ${strerror(e.code)}\n`);
    return null;
  }
}

// ---------- cat ----------
register('cat', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('cat', 'nbsE', 'AevTtu', { long: ['number', 'number-nonblank', 'squeeze-blank', 'show-ends'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const number = f.flags.has('n') || f.flags.has('number');
  const nonBlank = f.flags.has('b') || f.flags.has('number-nonblank');
  const squeeze = f.flags.has('s') || f.flags.has('squeeze-blank');
  const ends = f.flags.has('E') || f.flags.has('show-ends');
  const plain = !number && !nonBlank && !squeeze && !ends;
  let st = 0, n = 0, prevBlank = false;
  if (!f.args.length && ctx.stdinTty && !ctx.stdin) {
    // `cat > file` at a terminal: each typed line goes out as it is entered; Ctrl+D ends, Ctrl+C aborts.
    for (;;) {
      const line = await ctx.tty.readLine('', { echoNewline: true });
      if (line === null) return ctx.tty.interrupted() ? 130 : 0;
      ctx.out(line + '\n');
    }
  }
  for (const a of f.args.length ? f.args : ['-']) {
    if (ctx.tty.interrupted()) return 130;
    const data = slurp(ctx, 'cat', a);
    if (data === null) { st = 1; continue; }
    if (plain) { ctx.out(data); continue; }
    const ls = data.split('\n');
    const trailing = ls[ls.length - 1] === '';
    if (trailing) ls.pop();
    let s = '';
    ls.forEach((l, i) => {
      const blank = l === '';
      if (squeeze && blank && prevBlank) return;
      prevBlank = blank;
      const num = nonBlank ? !blank : number;
      if (num) s += `${String(++n).padStart(6)}\t`;
      s += l + (ends ? '$' : '') + (i < ls.length - 1 || trailing ? '\n' : '');
    });
    ctx.out(s);
  }
  return st;
}, { pkg: 'coreutils' });

// ---------- head / tail ----------
/** `head -5` / `tail -3` → `-n 5` / `-n 3`. */
function numericShort(argv: string[]): string[] {
  return argv.map((a, i) => (/^-\d+$/.test(a) && !/^-[nc]$/.test(argv[i - 1] ?? '') ? `-n${a.slice(1)}` : a));
}
function countArg(ctx: Ctx, cmd: string, v: string, what: string): { n: number; plus: boolean } | null {
  const m = /^([+-]?)(\d+)([bkKmM]?)$/.exec(v);
  if (!m) { ctx.err(`${cmd}: invalid number of ${what}: ${cq(v)}\n`); return null; }
  const mult = { '': 1, b: 512, k: 1024, K: 1024, m: 1048576, M: 1048576 }[m[3]]!;
  return { n: Number(m[2]) * mult, plus: m[1] === '+' || (m[1] === '-' && cmd === 'head') };
}

register('head', async (ctx) => {
  const f = parseFlags(numericShort(ctx.argv.slice(1)), spec('head', 'qv', 'z', { withValue: 'nc', long: ['quiet', 'silent', 'verbose'], longWithValue: ['lines', 'bytes'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const cv = f.values.c ?? f.values.bytes;
  const lv = f.values.n ?? f.values.lines ?? '10';
  const cnt = countArg(ctx, 'head', cv ?? lv, cv !== undefined ? 'bytes' : 'lines');
  if (!cnt) return 1;
  const negative = (cv ?? lv).startsWith('-');
  const files = f.args.length ? f.args : ['-'];
  if (!(await fillStdin(ctx, files.includes('-')))) return 130;
  const header = !(f.flags.has('q') || f.flags.has('quiet') || f.flags.has('silent')) && (files.length > 1 || f.flags.has('v') || f.flags.has('verbose'));
  let st = 0;
  files.forEach((a, i) => {
    const data = slurp(ctx, 'head', a, 'reading');
    if (data === null) { st = 1; return; }
    if (header) ctx.out(`${i ? '\n' : ''}==> ${a === '-' ? 'standard input' : a} <==\n`);
    if (cv !== undefined) ctx.out(negative ? data.slice(0, Math.max(0, data.length - cnt.n)) : data.slice(0, cnt.n));
    else {
      const ls = data.split('\n');
      const trailing = ls[ls.length - 1] === '';
      if (trailing) ls.pop();
      const take = negative ? Math.max(0, ls.length - cnt.n) : cnt.n;
      const part = ls.slice(0, take);
      ctx.out(part.join('\n') + (part.length && (take < ls.length || trailing) ? '\n' : ''));
    }
  });
  return st;
}, { pkg: 'coreutils' });

function tailPart(data: string, bytes: boolean, n: number, plus: boolean): string {
  if (bytes) return plus ? data.slice(Math.max(0, n - 1)) : n === 0 ? '' : data.slice(-n);
  const ls = data.split('\n');
  const trailing = ls[ls.length - 1] === '';
  if (trailing) ls.pop();
  const part = plus ? ls.slice(Math.max(0, n - 1)) : n === 0 ? [] : ls.slice(-n);
  return part.join('\n') + (part.length && (trailing || part.length < ls.length) ? '\n' : '');
}

register('tail', async (ctx) => {
  const f = parseFlags(numericShort(ctx.argv.slice(1)), spec('tail', 'fFqv', 'z', {
    withValue: 'nc', long: ['follow', 'quiet', 'silent', 'verbose'], longWithValue: ['lines', 'bytes'], realLong: ['retry', 'pid', 'sleep-interval'],
  }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const cv = f.values.c ?? f.values.bytes;
  const lv = f.values.n ?? f.values.lines ?? '10';
  const cnt = countArg(ctx, 'tail', cv ?? lv, cv !== undefined ? 'bytes' : 'lines');
  if (!cnt) return 1;
  const follow = f.flags.has('f') || f.flags.has('F') || f.flags.has('follow');
  const retry = f.flags.has('F');
  const files = f.args.length ? f.args : ['-'];
  if (!(await fillStdin(ctx, files.includes('-')))) return 130;
  const header = !(f.flags.has('q') || f.flags.has('quiet') || f.flags.has('silent')) && (files.length > 1 || f.flags.has('v') || f.flags.has('verbose'));
  let st = 0;
  const seen: Record<string, number> = {};
  let lastShown = '';
  const head = (a: string, first: boolean) => {
    if (!header || lastShown === a) return;
    ctx.out(`${first ? '' : '\n'}==> ${a === '-' ? 'standard input' : a} <==\n`);
    lastShown = a;
  };
  files.forEach((a, i) => {
    const data = slurp(ctx, 'tail', a, 'reading');
    if (data === null) { st = 1; if (retry) seen[a] = -1; return; }
    head(a, i === 0);
    ctx.out(tailPart(data, cv !== undefined, cnt.n, cnt.plus));
    seen[a] = data.length;
  });
  if (!follow || files.every((a) => a === '-')) return st;
  if (!retry && !Object.keys(seen).some((a) => seen[a] >= 0 && a !== '-') && !files.includes('-')) {
    ctx.err('tail: no files remaining\n');
    return 1;
  }
  const sh = ctx.sh as Shell;
  for (;;) {
    if (ctx.tty.interrupted()) return 130;
    await sh.delay(200);
    await ctx.tty.yield();
    if (ctx.tty.interrupted()) return 130;
    for (const a of files) {
      if (a === '-' || !(a in seen)) continue;
      let data: string;
      try { data = readFileForCtx(ctx, a); } catch (e) {
        if (!(e instanceof FsError)) throw e;
        if (retry && seen[a] >= 0) { ctx.err(`tail: ${q(a)} has become inaccessible: ${strerror(e.code)}\n`); seen[a] = -1; }
        continue;
      }
      if (seen[a] === -1) { ctx.err(`tail: ${q(a)} has appeared;  following new file\n`); seen[a] = 0; }
      if (data.length < seen[a]) { ctx.err(`tail: ${a}: file truncated\n`); seen[a] = 0; }
      if (data.length > seen[a]) {
        head(a, false);
        ctx.out(data.slice(seen[a]));
        seen[a] = data.length;
      }
    }
  }
}, { pkg: 'coreutils' });

// ---------- wc ----------
register('wc', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('wc', 'lwc', 'mL', { long: ['lines', 'words', 'bytes'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const has = (a: string, b: string) => f.flags.has(a) || f.flags.has(b);
  let cols = [has('l', 'lines'), has('w', 'words'), has('c', 'bytes')];
  if (!cols.some(Boolean)) cols = [true, true, true];
  const files = f.args.length ? f.args : ['-'];
  if (!(await fillStdin(ctx, files.includes('-')))) return 130;
  const enc = new TextEncoder();
  const rows: { name: string; v: number[]; size: number }[] = [];
  let st = 0;
  for (const a of files) {
    const data = slurp(ctx, 'wc', a);
    if (data === null) { st = 1; continue; }
    const words = data.split(/\s+/).filter(Boolean).length;
    const bytes = enc.encode(data).length;
    rows.push({ name: a === '-' && !f.args.length ? '' : a, v: [data.split('\n').length - 1, words, bytes], size: bytes });
  }
  const nCols = cols.filter(Boolean).length;
  const total = rows.reduce((s, r) => s + r.size, 0);
  const width = nCols === 1 && files.length === 1 ? 0 : !f.args.length ? 7 : String(Math.max(total, 1)).length;
  const line = (v: number[], name: string) =>
    v.filter((_x, i) => cols[i]).map((x) => String(x).padStart(width)).join(' ') + (name ? ` ${name}` : '') + '\n';
  for (const r of rows) ctx.out(line(r.v, r.name));
  if (rows.length > 1) ctx.out(line([0, 1, 2].map((i) => rows.reduce((s, r) => s + r.v[i], 0)), 'total'));
  return st;
}, { pkg: 'coreutils' });

// ---------- grep ----------
const SGR = (code: string, s: string) => `\x1b[${code}m\x1b[K${s}\x1b[m\x1b[K`;

register('grep', async (ctx) => {
  const multi = takeMulti(ctx.argv.slice(1), 'e', ['regexp']);
  const f = parseFlags(multi.rest, spec('grep', 'rRinvElLcwxFHhoqsP', 'aIUzZyTbV', {
    withValue: 'ABCm', long: ['recursive', 'ignore-case', 'line-number', 'invert-match', 'extended-regexp', 'files-with-matches', 'files-without-match', 'count', 'word-regexp', 'line-regexp', 'fixed-strings', 'with-filename', 'no-filename', 'only-matching', 'quiet', 'silent', 'no-messages', 'perl-regexp'],
    longOptional: ['color', 'colour'], longWithValue: ['max-count', 'after-context', 'before-context', 'context'],
    realLong: ['include', 'exclude', 'exclude-dir', 'binary-files', 'null', 'text', 'dereference-recursive'],
  }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return 2;
  const has = (a: string, b: string) => f.flags.has(a) || f.flags.has(b);
  const args = [...f.args];
  const patterns = multi.values.flatMap((v) => v.split('\n'));
  if (!multi.values.length) {
    if (!args.length) { ctx.err("Usage: grep [OPTION]... PATTERNS [FILE]...\nTry 'grep --help' for more information.\n"); return 2; }
    patterns.push(...args.shift()!.split('\n'));
  }
  const rec = has('r', 'recursive') || f.flags.has('R');
  const ic = has('i', 'ignore-case'), num = has('n', 'line-number'), inv = has('v', 'invert-match');
  const listOnly = has('l', 'files-with-matches'), listNone = has('L', 'files-without-match');
  const count = has('c', 'count'), quiet = has('q', 'quiet') || f.flags.has('silent');
  const onlyM = has('o', 'only-matching'), noMsg = has('s', 'no-messages');
  const cv = f.values.color ?? f.values.colour;
  const color = (f.flags.has('color') || f.flags.has('colour')) && (cv === undefined || ['always', 'yes', 'force'].includes(cv) || (['auto', 'tty', 'if-tty'].includes(cv) && !!ctx.isatty));
  const after = Number(f.values.A ?? f.values['after-context'] ?? f.values.C ?? f.values.context ?? 0);
  const before = Number(f.values.B ?? f.values['before-context'] ?? f.values.C ?? f.values.context ?? 0);
  const maxCount = f.values.m ?? f.values['max-count'];
  const max = maxCount !== undefined ? Number(maxCount) : Infinity;
  let re: RegExp;
  try {
    const ere = has('E', 'extended-regexp');
    const source = (p: string): string => (has('F', 'fixed-strings') ? literalRegex(p).source : has('P', 'perl-regexp') ? new RegExp(p).source : toJsRegex(p, ere).source);
    let src = patterns.map((p) => `(?:${source(p)})`).join('|');
    if (has('w', 'word-regexp')) src = `(?<![A-Za-z0-9_])(?:${src})(?![A-Za-z0-9_])`;
    if (has('x', 'line-regexp')) src = `^(?:${src})$`;
    re = new RegExp(src, ic ? 'gi' : 'g');
  } catch (e) {
    ctx.err(`grep: ${(e as Error).message}\n`);
    return 2;
  }
  const targets = args.length ? args : rec ? ['.'] : ['-'];
  const withName = has('H', 'with-filename') || (!has('h', 'no-filename') && (targets.length > 1 || rec));
  const implicitDot = rec && !args.length;
  if (!(await fillStdin(ctx, targets.includes('-')))) return 130;
  let st = 1, hadErr = false;

  const files: { disp: string; data: string }[] = [];
  const collect = (disp: string): void => {
    const p = abs(ctx, disp);
    const n = fsTry(() => ctx.m.fs.stat(p, ctx.cred));
    if ('err' in n) { if (!noMsg) ctx.err(`grep: ${disp}: ${n.err}\n`); hadErr = true; return; }
    if (n.v.kind === 'dir') {
      if (!rec) { if (!noMsg) ctx.err(`grep: ${disp}: Is a directory\n`); hadErr = true; return; }
      const names = fsTry(() => ctx.m.fs.readdir(p, ctx.cred));
      if ('err' in names) { if (!noMsg) ctx.err(`grep: ${disp}: ${names.err}\n`); hadErr = true; return; }
      for (const nm of names.v) {
        const child = implicitDot && disp === '.' ? nm : joinPath(disp, nm);
        const cn = nodeAt(ctx, joinPath(p, nm), false);
        if (cn?.kind === 'link') continue; // -r skips symlinks found while walking
        collect(child);
      }
      return;
    }
    const d = slurp(ctx, 'grep', disp);
    if (d === null) { hadErr = true; return; }
    files.push({ disp, data: d });
  };
  for (const t of targets) {
    if (t === '-') files.push({ disp: '(standard input)', data: ctx.stdin });
    else { emitRead(ctx, t); collect(t); }
  }

  for (const file of files) {
    if (ctx.tty.interrupted()) return 130;
    await ctx.tty.yield();
    const ls = file.data.split('\n');
    if (ls[ls.length - 1] === '') ls.pop();
    let matches = 0;
    let lastPrinted = -1;
    let afterLeft = 0;
    const prefix = (i: number, sep: string) => {
      let s = '';
      if (withName) s += (color ? SGR('35', file.disp) : file.disp) + (color ? SGR('36', sep) : sep);
      if (num) s += (color ? SGR('32', String(i + 1)) : String(i + 1)) + (color ? SGR('36', sep) : sep);
      return s;
    };
    const out: string[] = [];
    for (let i = 0; i < ls.length && matches < max; i++) {
      re.lastIndex = 0;
      const hit = re.test(ls[i]) !== inv;
      if (hit) {
        matches++;
        st = 0;
        if (quiet) return 0;
        if (listOnly || listNone || count) continue;
        if ((before || after) && lastPrinted >= 0 && i - before > lastPrinted + 1) out.push('--');
        if (before) for (let k = Math.max(lastPrinted + 1, i - before); k < i; k++) out.push(prefix(k, '-') + ls[k]);
        if (onlyM && !inv) {
          re.lastIndex = 0;
          for (const m of ls[i].matchAll(re)) if (m[0]) out.push(prefix(i, ':') + (color ? SGR('01;31', m[0]) : m[0]));
        } else if (color && !inv) {
          re.lastIndex = 0;
          out.push(prefix(i, ':') + ls[i].replace(re, (m) => (m ? SGR('01;31', m) : m)));
        } else out.push(prefix(i, ':') + ls[i]);
        lastPrinted = i;
        afterLeft = after;
      } else if (afterLeft > 0 && !(listOnly || listNone || count)) {
        out.push(prefix(i, '-') + ls[i]);
        lastPrinted = i;
        afterLeft--;
      }
    }
    if (listNone) { if (!matches) ctx.out((color ? SGR('35', file.disp) : file.disp) + '\n'); continue; }
    if (listOnly) { if (matches) ctx.out((color ? SGR('35', file.disp) : file.disp) + '\n'); continue; }
    if (count) { ctx.out((withName ? (color ? SGR('35', file.disp) + SGR('36', ':') : file.disp + ':') : '') + matches + '\n'); continue; }
    if (out.length) ctx.out(out.join('\n') + '\n');
  }
  return hadErr && !(st === 0 && quiet) ? 2 : st;
}, { pkg: 'grep' });

// ---------- sort / uniq ----------
register('sort', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('sort', 'rnufbc', 'dghiMRVsmz', { withValue: 'kto', longWithValue: ['output'], long: ['reverse', 'numeric-sort', 'unique', 'ignore-case'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const rev = f.flags.has('r') || f.flags.has('reverse');
  const numeric = f.flags.has('n') || f.flags.has('numeric-sort');
  const uniq = f.flags.has('u') || f.flags.has('unique');
  const fold = f.flags.has('f') || f.flags.has('ignore-case');
  const sep = f.values.t;
  const k = f.values.k ? /^(\d+)/.exec(f.values.k) : null;
  const kn = k ? Number(k[1]) : 0;
  let all: string[] = [];
  let st = 0;
  if (!(await fillStdin(ctx, !f.args.length || f.args.includes('-')))) return 130;
  for (const a of f.args.length ? f.args : ['-']) {
    const d = slurp(ctx, 'sort', a);
    if (d === null) { st = 2; continue; }
    all.push(...lines(d));
  }
  const key = (l: string) => {
    let s = l;
    if (kn) { const parts = sep ? l.split(sep) : l.split(/\s+/).filter((_x, i, arr) => !(i === 0 && arr[0] === '')); s = parts.slice(kn - 1).join(sep ?? ' '); if (!sep) s = (l.match(/\S+/g) ?? []).slice(kn - 1).join(' '); }
    if (f.flags.has('b')) s = s.trimStart();
    return fold ? s.toLowerCase() : s;
  };
  const num = (s: string) => { const m = /^\s*[-+]?\d*\.?\d+/.exec(s); return m ? parseFloat(m[0]) : 0; };
  const cmp = (a: string, b: string) => {
    const ka = key(a), kb = key(b);
    if (numeric) { const d = num(ka) - num(kb); if (d) return d; }
    else if (ka !== kb) return ka < kb ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  };
  const order = (a: string, b: string) => (rev ? cmp(b, a) : cmp(a, b));
  if (f.flags.has('c')) {
    const name = f.args[0] ?? '-';
    for (let i = 1; i < all.length; i++) {
      if (order(all[i - 1], all[i]) > 0 || (uniq && order(all[i - 1], all[i]) === 0)) {
        ctx.err(`sort: ${name}:${i + 1}: disorder: ${all[i]}\n`);
        return 1;
      }
    }
    return st;
  }
  all.sort(order);
  if (uniq) all = all.filter((l, i) => i === 0 || (numeric ? num(key(l)) !== num(key(all[i - 1])) : key(l) !== key(all[i - 1])));
  const outFile = f.values.o ?? f.values.output;
  if (outFile !== undefined) {
    const w = fsTry(() => ctx.m.fs.writeFile(abs(ctx, outFile), nl(all), ctx.cred));
    if ('err' in w) { ctx.err(`sort: open failed: ${outFile}: ${w.err}\n`); return 2; }
    return st;
  }
  ctx.out(nl(all));
  return st;
}, { pkg: 'coreutils' });

register('uniq', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('uniq', 'cdui', 'fsw', { long: ['count', 'repeated', 'unique', 'ignore-case'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  if (!(await fillStdin(ctx, !f.args.length))) return 130;
  const data = slurp(ctx, 'uniq', f.args[0] ?? '-');
  if (data === null) return 1;
  const ic = f.flags.has('i') || f.flags.has('ignore-case');
  const groups: { l: string; n: number }[] = [];
  for (const l of lines(data)) {
    const last = groups[groups.length - 1];
    if (last && (ic ? last.l.toLowerCase() === l.toLowerCase() : last.l === l)) last.n++;
    else groups.push({ l, n: 1 });
  }
  const d = f.flags.has('d') || f.flags.has('repeated'), u = f.flags.has('u') || f.flags.has('unique');
  let s = '';
  for (const g of groups) {
    if (d && g.n < 2) continue;
    if (u && g.n > 1) continue;
    s += (f.flags.has('c') || f.flags.has('count') ? `${String(g.n).padStart(7)} ` : '') + g.l + '\n';
  }
  ctx.out(s);
  return 0;
}, { pkg: 'coreutils' });

// ---------- cut / tr / tee ----------
function ranges(spec: string): ((i: number) => boolean) | null {
  const parts = spec.split(',').map((p) => /^(\d*)(-?)(\d*)$/.exec(p));
  if (parts.some((m) => !m || (m[1] === '' && m[3] === ''))) return null;
  return (i) => parts.some((m) => { const [, a, dash, b] = m!; const lo = a ? Number(a) : 1; const hi = dash ? (b ? Number(b) : Infinity) : lo; return i >= lo && i <= hi; });
}

register('cut', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('cut', 's', 'nz', { withValue: 'dfcb', long: ['only-delimited'], longWithValue: ['delimiter', 'fields', 'characters'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const fieldsSpec = f.values.f ?? f.values.fields;
  const charsSpec = f.values.c ?? f.values.characters ?? f.values.b;
  const sel = ranges(fieldsSpec ?? charsSpec ?? '');
  if (fieldsSpec === undefined && charsSpec === undefined) { ctx.err("cut: you must specify a list of bytes, characters, or fields\nTry 'cut --help' for more information.\n"); return 1; }
  if (!sel) { ctx.err('cut: invalid field range\nTry \'cut --help\' for more information.\n'); return 1; }
  const delim = f.values.d ?? f.values.delimiter ?? '\t';
  if (delim.length !== 1) { ctx.err('cut: the delimiter must be a single character\nTry \'cut --help\' for more information.\n'); return 1; }
  let st = 0;
  if (!(await fillStdin(ctx, !f.args.length || f.args.includes('-')))) return 130;
  for (const a of f.args.length ? f.args : ['-']) {
    const d = slurp(ctx, 'cut', a);
    if (d === null) { st = 1; continue; }
    ctx.out(nl(lines(d).flatMap((l) => {
      if (charsSpec !== undefined) return [[...l].filter((_c, i) => sel(i + 1)).join('')];
      if (!l.includes(delim)) return f.flags.has('s') || f.flags.has('only-delimited') ? [] : [l];
      return [l.split(delim).filter((_c, i) => sel(i + 1)).join(delim)];
    })));
  }
  return st;
}, { pkg: 'coreutils' });

function expandSet(s: string): string[] {
  const out: string[] = [];
  const cls: Record<string, string> = {
    lower: 'abcdefghijklmnopqrstuvwxyz', upper: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', digit: '0123456789', space: ' \t\n\r\f\v',
    alpha: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ', alnum: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789', punct: '!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~',
  };
  const chars: string[] = [];
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '[' && s[i + 1] === ':') {
      const e = s.indexOf(':]', i);
      if (e > 0 && cls[s.slice(i + 2, e)]) { chars.push(...cls[s.slice(i + 2, e)]); i = e + 1; continue; }
    }
    if (s[i] === '\\' && i + 1 < s.length) {
      const n = s[++i];
      chars.push(n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '\r' : n === '\\' ? '\\' : n);
      continue;
    }
    chars.push(s[i]);
  }
  for (let i = 0; i < chars.length; i++) {
    if (chars[i + 1] === '-' && i + 2 < chars.length && chars[i] !== '\\') {
      for (let c = chars[i].charCodeAt(0); c <= chars[i + 2].charCodeAt(0); c++) out.push(String.fromCharCode(c));
      i += 2;
    } else out.push(chars[i]);
  }
  return out;
}

register('tr', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('tr', 'dsc', 'Ct', { long: ['delete', 'squeeze-repeats', 'complement'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const del = f.flags.has('d') || f.flags.has('delete'), squeeze = f.flags.has('s') || f.flags.has('squeeze-repeats');
  const comp = f.flags.has('c') || f.flags.has('complement');
  if (!f.args.length) { ctx.err("tr: missing operand\nTry 'tr --help' for more information.\n"); return 1; }
  if (!del && !squeeze && f.args.length < 2) { ctx.err(`tr: missing operand after ${cq(f.args[0])}\nTwo strings must be given when translating.\nTry 'tr --help' for more information.\n`); return 1; }
  if (!(await fillStdin(ctx))) return 130;
  let set1 = expandSet(f.args[0]);
  const set2 = f.args[1] !== undefined ? expandSet(f.args[1]) : [];
  const inSet1 = (c: string) => set1.includes(c) !== comp;
  if (comp && !del && !squeeze) set1 = [];
  let out = '';
  let prev = '';
  for (const c of ctx.stdin) {
    let r: string | null = c;
    if (del) { if (inSet1(c)) r = null; }
    else if (!squeeze || set2.length) {
      if (comp) r = set2.length ? set2[set2.length - 1] : c;
      else { const i = set1.indexOf(c); if (i >= 0 && set2.length) r = set2[Math.min(i, set2.length - 1)]; }
    }
    if (r === null) continue;
    if (squeeze && r === prev && (set2.length ? set2.includes(r) : inSet1(r))) continue;
    out += r;
    prev = r;
  }
  ctx.out(out);
  return 0;
}, { pkg: 'coreutils' });

register('tee', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('tee', 'a', 'ip', { long: ['append'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  if (!(await fillStdin(ctx))) return 130;
  ctx.out(ctx.stdin);
  let st = 0;
  for (const a of f.args) {
    const r = fsTry(() => ctx.m.fs.writeFile(abs(ctx, a), ctx.stdin, ctx.cred, { append: f.flags.has('a') || f.flags.has('append'), mode: 0o666 & ~ctx.umask }));
    if ('err' in r) { ctx.err(`tee: ${a}: ${r.err}\n`); st = 1; }
  }
  return st;
}, { pkg: 'coreutils' });

// ---------- seq ----------
const SEQ_TRY = "Try 'seq --help' for more information.\n";
const seqNum = (s: string): number | null => (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(s) ? Number(s) : null);
const decimals = (s: string): number => (/^[+-]?\d*\.(\d+)$/.exec(s)?.[1].length ?? 0);

register('seq', async (ctx) => {
  let sep = '\n';
  let equal = false;
  const nums: string[] = [];
  const argv = ctx.argv.slice(1);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { nums.push(...argv.slice(i + 1)); break; }
    if (a === '-s' || a === '--separator') {
      if (argv[i + 1] === undefined) { ctx.err(`seq: option requires an argument -- 's'\n${SEQ_TRY}`); return 1; }
      sep = argv[++i];
    } else if (a.startsWith('--separator=')) sep = a.slice(12);
    else if (a.startsWith('-s') && a.length > 2 && !seqNum(a)) sep = a.slice(2);
    else if (a === '-w' || a === '--equal-width') equal = true;
    else if (/^-[sw]+$/.test(a) && a.includes('w') && !a.includes('s')) equal = true;
    else if (a.startsWith('-') && a.length > 1 && seqNum(a) === null) {
      ctx.err(`seq: ${a.startsWith('--') ? `unrecognized option '${a}'` : `invalid option -- '${a[1]}'`}\n${SEQ_TRY}`);
      return 1;
    } else nums.push(a);
  }
  if (!nums.length) { ctx.err(`seq: missing operand\n${SEQ_TRY}`); return 1; }
  if (nums.length > 3) { ctx.err(`seq: extra operand '${nums[3]}'\n${SEQ_TRY}`); return 1; }
  for (const n of nums) {
    if (seqNum(n) === null) { ctx.err(`seq: invalid floating point argument: '${n}'\n${SEQ_TRY}`); return 1; }
  }
  const [first, inc, last] = nums.length === 1 ? ['1', '1', nums[0]] : nums.length === 2 ? [nums[0], '1', nums[1]] : nums;
  const a = Number(first), step = Number(inc), z = Number(last);
  if (step === 0) { ctx.err(`seq: invalid Zero increment value: '${inc}'\n${SEQ_TRY}`); return 1; }
  const prec = Math.max(decimals(first), decimals(inc));
  const fmt = (v: number) => (prec ? v.toFixed(prec) : String(Math.round(v)));
  const out: string[] = [];
  const count = Math.floor((z - a) / step + 1e-9);
  for (let k = 0; k <= count && k < 5_000_000; k++) out.push(fmt(a + k * step));
  if (equal && out.length) {
    const w = Math.max(...[out[0], out[out.length - 1]].map((x) => x.length));
    for (let k = 0; k < out.length; k++) {
      const neg = out[k].startsWith('-');
      const body = neg ? out[k].slice(1) : out[k];
      out[k] = (neg ? '-' : '') + body.padStart(w - (neg ? 1 : 0), '0');
    }
  }
  if (out.length) ctx.out(out.join(sep) + '\n');
  return 0;
}, { pkg: 'coreutils' });
