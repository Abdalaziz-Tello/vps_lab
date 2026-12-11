// printf, diff, awk (print only) and sed (s///, p, d).
import { register } from '../shell/registry';
import { parseFlags } from '../core/flags';
import { toJsRegex } from './regex';
import { spec, q, abs, fsTry, flagProblems, nodeAt, stamp, takeMulti, fillStdin } from './util';
import { lines, nl, slurp } from './text';

// ---------- printf ----------
const ESC: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', '\\': '\\', e: '\x1b', '"': '"' };
function unescape(s: string): string {
  return s.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/g, (_m, c: string) => {
    if (c[0] === 'x') return String.fromCharCode(parseInt(c.slice(1), 16));
    if (/^[0-7]/.test(c)) return String.fromCharCode(parseInt(c, 8));
    return ESC[c] ?? '\\' + c;
  });
}

/** bash/coreutils printf: the format is reused until every argument is consumed. */
export function formatPrintf(fmt: string, args: string[]): string {
  const re = /%([-+ 0#]*)(\d+)?(?:\.(\d+))?([a-zA-Z%])/g;
  let used = 0;
  let specs = 0;
  const once = (): string => {
    let out = '';
    let last = 0;
    for (const m of fmt.matchAll(re)) {
      out += unescape(fmt.slice(last, m.index));
      last = m.index + m[0].length;
      const [, fl, w, p, c] = m;
      if (c === '%') { out += '%'; continue; }
      if (once.count === 0) specs++;
      const arg = args[used++];
      const num = () => { const x = Number(arg ?? 0); return Number.isFinite(x) ? x : 0; };
      let v: string;
      switch (c) {
        case 'd': case 'i': v = String(Math.trunc(num())); break;
        case 'u': v = String(Math.abs(Math.trunc(num()))); break;
        case 'x': v = Math.trunc(num()).toString(16); break;
        case 'X': v = Math.trunc(num()).toString(16).toUpperCase(); break;
        case 'o': v = Math.trunc(num()).toString(8); break;
        case 'f': case 'F': v = num().toFixed(p !== undefined ? Number(p) : 6); break;
        case 'e': v = num().toExponential(p !== undefined ? Number(p) : 6); break;
        case 'g': v = String(num()); break;
        case 'c': v = (arg ?? '')[0] ?? ''; break;
        case 'b': v = unescape(arg ?? ''); break;
        case 'q': v = `'${arg ?? ''}'`; break;
        default: v = p !== undefined ? (arg ?? '').slice(0, Number(p)) : arg ?? '';
      }
      if ('di'.includes(c) && fl.includes('+') && !v.startsWith('-')) v = '+' + v;
      if (w) {
        const width = Number(w);
        if (fl.includes('-')) v = v.padEnd(width);
        else if (fl.includes('0') && 'diuxXofeg'.includes(c)) v = v.startsWith('-') ? '-' + v.slice(1).padStart(width - 1, '0') : v.padStart(width, '0');
        else v = v.padStart(width);
      }
      out += v;
    }
    once.count++;
    return out + unescape(fmt.slice(last));
  };
  once.count = 0;
  let out = once();
  while (specs > 0 && used < args.length) out += once();
  return out;
}

register('printf', async (ctx) => {
  const args = ctx.argv.slice(1);
  if (args[0] === '--') args.shift();
  if (!args.length) { ctx.err('printf: usage: printf [-v var] format [arguments]\n'); return 2; }
  ctx.out(formatPrintf(args[0], args.slice(1)));
  return 0;
}, { pkg: 'coreutils' });

// ---------- diff ----------
function lcsOps(a: string[], b: string[]): { t: ' ' | '-' | '+'; l: string }[] {
  const n = a.length, m = b.length;
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops: { t: ' ' | '-' | '+'; l: string }[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ t: ' ', l: a[i] }); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push({ t: '-', l: a[i++] });
    else ops.push({ t: '+', l: b[j++] });
  }
  while (i < n) ops.push({ t: '-', l: a[i++] });
  while (j < m) ops.push({ t: '+', l: b[j++] });
  return ops;
}

register('diff', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('diff', 'uq', 'rbBiwNaycs', { long: ['unified', 'brief'], realLong: ['recursive', 'ignore-case', 'ignore-all-space', 'ignore-space-change', 'color', 'side-by-side', 'new-file'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return 2;
  if (f.args.length < 2) { ctx.err(`diff: missing operand after ${q(f.args[f.args.length - 1] ?? 'diff')}\ndiff: Try 'diff --help' for more information.\n`); return 2; }
  const [pa, pb] = f.args;
  const read = (p: string): string | null => {
    if (nodeAt(ctx, p)?.kind === 'dir') { ctx.err(`diff: ${p}: Is a directory\n`); return null; }
    return slurp(ctx, 'diff', p);
  };
  const da = read(pa), db = read(pb);
  if (da === null || db === null) return 2;
  if (da === db) return 0;
  if (f.flags.has('q') || f.flags.has('brief')) { ctx.out(`Files ${pa} and ${pb} differ\n`); return 1; }
  const a = lines(da), b = lines(db);
  const ops = lcsOps(a, b);
  const mt = (p: string) => { const n = nodeAt(ctx, p); return stamp(n ? n.mtime : ctx.m.now()); };
  if (f.flags.has('u') || f.flags.has('unified')) {
    let s = `--- ${pa}\t${mt(pa)}\n+++ ${pb}\t${mt(pb)}\n`;
    const CTX = 3;
    const changed = ops.map((o, i) => (o.t !== ' ' ? i : -1)).filter((i) => i >= 0);
    let k = 0;
    while (k < changed.length) {
      let start = Math.max(0, changed[k] - CTX);
      let end = Math.min(ops.length, changed[k] + CTX + 1);
      let kk = k + 1;
      while (kk < changed.length && changed[kk] - CTX <= end) { end = Math.min(ops.length, changed[kk] + CTX + 1); kk++; }
      let la = 1, lb = 1;
      for (let i = 0; i < start; i++) { if (ops[i].t !== '+') la++; if (ops[i].t !== '-') lb++; }
      const hunk = ops.slice(start, end);
      const ca = hunk.filter((o) => o.t !== '+').length, cb = hunk.filter((o) => o.t !== '-').length;
      const rng = (st: number, c: number) => (c === 1 ? `${st}` : `${c === 0 ? st - 1 : st},${c}`);
      s += `@@ -${rng(la, ca)} +${rng(lb, cb)} @@\n` + hunk.map((o) => o.t + o.l + '\n').join('');
      k = kk;
      start = end;
    }
    ctx.out(s);
    return 1;
  }
  // normal format
  let s = '';
  let i = 0, la = 1, lb = 1;
  while (i < ops.length) {
    if (ops[i].t === ' ') { la++; lb++; i++; continue; }
    const dels: string[] = [], adds: string[] = [];
    const sa = la, sb = lb;
    while (i < ops.length && ops[i].t !== ' ') { if (ops[i].t === '-') { dels.push(ops[i].l); la++; } else { adds.push(ops[i].l); lb++; } i++; }
    const r = (st: number, c: number) => (c <= 1 ? `${st}` : `${st},${st + c - 1}`);
    const op = dels.length && adds.length ? 'c' : dels.length ? 'd' : 'a';
    s += `${dels.length ? r(sa, dels.length) : String(sa - 1)}${op}${adds.length ? r(sb, adds.length) : String(sb - 1)}\n`;
    s += dels.map((l) => `< ${l}\n`).join('') + (dels.length && adds.length ? '---\n' : '') + adds.map((l) => `> ${l}\n`).join('');
  }
  ctx.out(s);
  return 1;
}, { pkg: 'diffutils' });

// ---------- awk (print only) ----------
type AwkItem = { field: number } | { fromEnd: number } | { lit: string };

/** `{print $1, $NF "x"}` → items per comma-separated group; null if the program is anything else. */
function parseAwkPrint(prog: string): AwkItem[][] | null {
  const m = /^\s*\{\s*print(?:\s+(.*?))?\s*;?\s*\}\s*$/.exec(prog);
  if (!m) return null;
  if (!m[1]) return [[{ field: 0 }]];
  const groups: AwkItem[][] = [];
  for (const g of m[1].split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)) {
    const items: AwkItem[] = [];
    const tok = /\s*(\$\(NF-(\d+)\)|\$NF|\$(\d+)|"([^"]*)")/y;
    let pos = 0;
    while (pos < g.length) {
      tok.lastIndex = pos;
      const t = tok.exec(g);
      if (!t) return /^\s*$/.test(g.slice(pos)) ? (items.length ? (groups.push(items), groups) : null) : null;
      pos = tok.lastIndex;
      if (t[2] !== undefined) items.push({ fromEnd: Number(t[2]) });
      else if (t[1] === '$NF') items.push({ fromEnd: 0 });
      else if (t[3] !== undefined) items.push({ field: Number(t[3]) });
      else items.push({ lit: t[4] });
    }
    groups.push(items);
  }
  return groups;
}

register('awk', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('awk', '', 'vf', { withValue: 'F' }));
  if (f.error) { ctx.err(f.error + '\n'); return 2; }
  const prog = f.args.shift();
  if (prog === undefined) { ctx.err('usage: awk [-F fs][-v var=value][prog | -f progfile][file ...]\n'); return 2; }
  const groups = parseAwkPrint(prog);
  if (!groups) { ctx.note("awk: only '{print $N}' style programs are simulated in this lab"); return 1; }
  const fsep = f.values.F;
  let st = 0;
  if (!(await fillStdin(ctx, !f.args.length || f.args.includes('-')))) return 130;
  for (const a of f.args.length ? f.args : ['-']) {
    const d = slurp(ctx, 'awk', a);
    if (d === null) { st = 2; continue; }
    ctx.out(nl(lines(d).map((line) => {
      const flds = fsep === undefined || fsep === ' ' ? line.split(/[ \t]+/).filter(Boolean)
        : fsep === '\\t' ? line.split('\t') : line.split(fsep.length === 1 ? fsep : new RegExp(fsep));
      const get = (it: AwkItem): string => ('lit' in it ? it.lit : 'fromEnd' in it ? flds[flds.length - 1 - it.fromEnd] ?? '' : it.field === 0 ? line : flds[it.field - 1] ?? '');
      return groups.map((g) => g.map(get).join('')).join(' ');
    })));
  }
  return st;
}, { pkg: 'mawk' });

// ---------- sed ----------
interface SedCmd { a1?: number | 'last' | RegExp; a2?: number | 'last' | RegExp; neg?: boolean; op: 's' | 'p' | 'd'; re?: RegExp; repl?: string; global?: boolean; print?: boolean }

function splitSed(script: string, ere: boolean): SedCmd[] | string {
  const cmds: SedCmd[] = [];
  const stmts: string[] = [];
  // split on ; and newlines outside s/// bodies
  let cur = '';
  for (let i = 0; i < script.length; i++) {
    const c = script[i];
    if (c === 's' && /^\s*$/.test(cur.replace(/^[\d,$!\s]*(\/(\\.|[^/])*\/)?[\d,$!\s]*/, '')) && script[i + 1] && !/[\w\s]/.test(script[i + 1])) {
      const d = script[i + 1];
      let j = i + 2, parts = 0;
      for (; j < script.length && parts < 2; j++) { if (script[j] === '\\') j++; else if (script[j] === d) parts++; }
      cur += script.slice(i, j);
      i = j - 1;
      continue;
    }
    if (c === ';' || c === '\n') { stmts.push(cur); cur = ''; } else cur += c;
  }
  stmts.push(cur);
  for (let raw of stmts) {
    raw = raw.trim();
    if (!raw) continue;
    const c: SedCmd = { op: 'p' };
    const addr = /^(\d+|\$|\/(?:\\.|[^/])*\/)(?:,(\d+|\$|\/(?:\\.|[^/])*\/))?\s*(!?)\s*/.exec(raw);
    const parseAddr = (s: string): number | 'last' | RegExp => (s === '$' ? 'last' : s.startsWith('/') ? toJsRegex(s.slice(1, -1), ere) : Number(s));
    let rest = raw;
    if (addr) {
      try { c.a1 = parseAddr(addr[1]); if (addr[2]) c.a2 = parseAddr(addr[2]); } catch (e) { return (e as Error).message; }
      c.neg = addr[3] === '!';
      rest = raw.slice(addr[0].length);
    }
    if (rest === 'p') c.op = 'p';
    else if (rest === 'd') c.op = 'd';
    else if (rest[0] === 's' && rest.length > 3) {
      const d = rest[1];
      const bodyParts: string[] = [];
      let b = '', j = 2;
      for (; j < rest.length && bodyParts.length < 2; j++) {
        if (rest[j] === '\\' && j + 1 < rest.length) { b += rest[j + 1] === d ? d : rest[j] + rest[j + 1]; j++; }
        else if (rest[j] === d) { bodyParts.push(b); b = ''; }
        else b += rest[j];
      }
      if (bodyParts.length < 2) return 'unterminated `s\' command';
      const flags = rest.slice(j);
      if (/[^gIip0-9]/.test(flags)) return `unknown option to \`s'`;
      c.op = 's';
      try { c.re = toJsRegex(bodyParts[0], ere, flags.includes('I') || flags.includes('i') ? 'i' : ''); } catch (e) { return (e as Error).message; }
      c.repl = bodyParts[1];
      c.global = flags.includes('g');
      c.print = flags.includes('p');
    } else return `unknown command: \`${rest[0] ?? ''}'`;
    cmds.push(c);
  }
  return cmds;
}

function applyRepl(repl: string, m: RegExpExecArray): string {
  let out = '';
  for (let i = 0; i < repl.length; i++) {
    const c = repl[i];
    if (c === '\\' && i + 1 < repl.length) {
      const n = repl[++i];
      if (/\d/.test(n)) out += m[Number(n)] ?? '';
      else out += n === 'n' ? '\n' : n === 't' ? '\t' : n;
    } else if (c === '&') out += m[0];
    else out += c;
  }
  return out;
}

register('sed', async (ctx) => {
  // `-i.bak`, `-ni`: peel the in-place flag with its optional suffix off first
  const argv = ctx.argv.slice(1);
  let inPlace = false, suffix = '';
  const peeled: string[] = [];
  for (const a of argv) {
    const ni = /^-([nEr]+)i$/.exec(a); // `-ni`: -n and -i (a trailing i has no suffix)
    if (ni) { inPlace = true; peeled.push('-' + ni[1]); } else peeled.push(a);
  }
  const rest = peeled.filter((a) => {
    const m = /^-i(.+)$/.exec(a);
    if (a === '-i' || a === '--in-place') { inPlace = true; return false; }
    if (m && !a.startsWith('--') && /^[^a-zA-Z\-]/.test(m[1])) { inPlace = true; suffix = m[1]; return false; }
    const lng = /^--in-place=(.*)$/.exec(a);
    if (lng) { inPlace = true; suffix = lng[1]; return false; }
    return true;
  });
  const multi = takeMulti(rest, 'e', ['expression']);
  const f = parseFlags(multi.rest, spec('sed', 'nEr', 'sbzu', { withValue: 'f', long: ['quiet', 'silent', 'regexp-extended'], realLong: ['posix', 'debug', 'separate', 'null-data', 'unbuffered', 'line-length', 'file', 'follow-symlinks', 'sandbox'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return 1;
  const args = [...f.args];
  const script = multi.values.length ? multi.values.join('\n') : args.shift();
  if (script === undefined) { ctx.err("Usage: sed [OPTION]... {script-only-if-no-other-script} [input-file]...\n"); return 1; }
  const quiet = f.flags.has('n') || f.flags.has('quiet') || f.flags.has('silent');
  const ere = f.flags.has('E') || f.flags.has('r') || f.flags.has('regexp-extended');
  const cmds = splitSed(script, ere);
  if (typeof cmds === 'string') {
    if (/unknown command|unterminated|unknown option/.test(cmds)) ctx.note(`sed: only s///, p and d commands are simulated in this lab (${cmds})`);
    else ctx.err(`sed: -e expression #1, char ${script.length}: ${cmds}\n`);
    return 1;
  }
  const run = (data: string): string => {
    const ls = data.split('\n');
    const trailing = ls[ls.length - 1] === '';
    if (trailing) ls.pop();
    const out: string[] = [];
    const active: Record<number, boolean> = {};
    ls.forEach((line, idx) => {
      const no = idx + 1;
      const last = no === ls.length;
      let cur = line;
      let deleted = false;
      cmds.forEach((c, ci) => {
        if (deleted) return;
        let hit = true;
        if (c.a1 !== undefined) {
          const test = (a: number | 'last' | RegExp) => (a === 'last' ? last : typeof a === 'number' ? no === a : a.test(cur));
          if (c.a2 === undefined) hit = test(c.a1);
          else {
            if (!active[ci]) { if (test(c.a1)) { active[ci] = true; hit = true; if (typeof c.a2 === 'number' && c.a2 <= no) active[ci] = false; } else hit = false; }
            else { hit = true; if (test(c.a2)) active[ci] = false; }
          }
        }
        if (c.neg) hit = !hit;
        if (!hit) return;
        if (c.op === 'd') deleted = true;
        else if (c.op === 'p') { out.push(cur); }
        else if (c.re) {
          const re = new RegExp(c.re.source, c.re.flags + 'g');
          let did = false;
          let res = '';
          let pos = 0;
          for (const m of cur.matchAll(re)) {
            if (did && !c.global) break;
            res += cur.slice(pos, m.index) + applyRepl(c.repl!, m as unknown as RegExpExecArray);
            pos = m.index + m[0].length;
            did = true;
            if (m[0] === '') break;
          }
          if (did) { cur = res + cur.slice(pos); if (c.print) { out.push(cur); } }
        }
      });
      if (!deleted && !quiet) out.push(cur);
    });
    return out.join('\n') + (out.length && trailing ? '\n' : '');
  };
  let st = 0;
  if (!inPlace && !(await fillStdin(ctx, !args.length || args.includes('-')))) return 130;
  if (inPlace) {
    if (!args.length) { ctx.err('sed: no input files\n'); return 1; }
    for (const a of args) {
      const d = slurp(ctx, 'sed', a);
      if (d === null) { st = 4; continue; }
      const node = nodeAt(ctx, a);
      if (node?.kind === 'dir') { st = 4; continue; }
      if (suffix) fsTry(() => ctx.m.fs.writeFile(abs(ctx, a + suffix), d, ctx.cred));
      const r = fsTry(() => ctx.m.fs.writeFile(abs(ctx, a), run(d), ctx.cred));
      if ('err' in r) { ctx.err(`sed: couldn't open temporary file ${a.includes('/') ? a.slice(0, a.lastIndexOf('/') + 1) : './'}sedXXXXXX: ${r.err}\n`); st = 4; }
    }
    return st;
  }
  for (const a of args.length ? args : ['-']) {
    const d = slurp(ctx, 'sed', a === '-' ? a : a);
    if (d === null) { st = 2; continue; }
    ctx.out(run(d));
  }
  return st;
}, { pkg: 'sed' });
