// Word expansion: tilde, variables, command substitution, word splitting, globbing.
import { scanDollar, type Part, type Word } from './parser';

export interface ExpandEnv {
  vars: Record<string, string>;
  home(user?: string): string | null;
  /** Receives the full word pattern as typed; returns matches already sorted. */
  glob(pattern: string): string[];
  run(cmd: string): Promise<string>;
  /** Value of `$$`; defaults to 1000. */
  pid?: number;
}

/** Runtime expansion failure (e.g. `${V:?msg}`); `detail` is bare text for formatShellError. */
export class ExpandError extends Error {
  constructor(public detail: string) { super(detail); this.name = 'ExpandError'; }
}

const stripNl = (s: string) => s.replace(/\n+$/, '');
const escGlob = (s: string) => s.replace(/[\\*?[\]]/g, '\\$&');

async function lookup(spec: string, env: ExpandEnv): Promise<string> {
  const braced = spec.startsWith('{');
  const body = braced ? spec.slice(1) : spec;
  const get = (n: string): string => {
    if (n === '0') return env.vars['0'] ?? '-bash';
    if (/^[1-9]$/.test(n)) return env.vars[n] ?? '';
    if (n === '?') return env.vars['?'] ?? '0';
    if (n === '$') return String(env.pid ?? 1000);
    if (n === '#') return env.vars['#'] ?? '0';
    if (/^[!@*-]$/.test(n)) return env.vars[n] ?? '';
    return env.vars[n] ?? '';
  };
  if (!braced) return get(body);
  if (body.startsWith('#') && body.length > 1) return String(get(body.slice(1)).length);
  const m = /^(\w+|[?$!#@*-])(?:(:?[-=+?]|%%|%|##|#)(.*))?$/s.exec(body);
  if (!m) return '';
  const val = get(m[1]);
  if (!m[2]) return val;
  const op = m[2];
  const word = await expandDq(m[3], env);
  if (op === '%' || op === '%%' || op === '#' || op === '##') return trimPattern(val, word, op);
  const unset = op.startsWith(':') ? val === '' : env.vars[m[1]] === undefined;
  switch (op[op.length - 1]) {
    case '+': return unset ? '' : word;
    case '=': if (unset) env.vars[m[1]] = word; return unset ? word : val;
    case '?': if (unset) throw new ExpandError(`${m[1]}: ${word || 'parameter null or not set'}`); return val;
    default: return unset ? word : val;
  }
}

function globToRegExp(p: string): string {
  let r = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') r += '.*';
    else if (c === '?') r += '.';
    else if (c === '[') {
      const m = /^\[!?\]?[^\]]*\]/.exec(p.slice(i));
      if (m) { r += '[' + (m[0][1] === '!' ? '^' + m[0].slice(2) : m[0].slice(1)); i += m[0].length - 1; } else r += '\\[';
    } else r += c.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  }
  return r;
}

/** `${V%p}`, `${V%%p}`, `${V#p}`, `${V##p}`: remove shortest/longest suffix/prefix matching glob p. */
function trimPattern(val: string, pat: string, op: string): string {
  const re = new RegExp('^(?:' + globToRegExp(pat) + ')$', 's');
  const suffix = op[0] === '%';
  const longest = op.length === 2;
  const idx = Array.from({ length: val.length + 1 }, (_, k) => k);
  // suffix: candidate start k (longest = smallest k); prefix: candidate end k (longest = largest k)
  const order = suffix === longest ? idx : idx.slice().reverse();
  for (const k of order) {
    if (re.test(suffix ? val.slice(k) : val.slice(0, k))) return suffix ? val.slice(0, k) : val.slice(k);
  }
  return val;
}

/** Expand an unquoted here-document body: like "...", except that `\"` stays as typed. */
export function expandHeredoc(body: string, env: ExpandEnv): Promise<string> {
  return expandDq(body, env, '$`\\');
}

/** Expand the inside of a double-quoted string (no splitting, no globbing). */
async function expandDq(v: string, env: ExpandEnv, escapable = '$`"\\'): Promise<string> {
  let out = '';
  let i = 0;
  while (i < v.length) {
    const c = v[i];
    if (c === '\\') {
      const n = v[i + 1];
      if (n !== undefined && escapable.includes(n)) { out += n; i += 2; }
      else if (n === '\n') i += 2;
      else { out += c; i++; }
    } else if (c === '$' || c === '`') {
      const r = scanDollar(v, i);
      if (!r) { out += c; i++; continue; }
      out += r.part.t === 'sub' ? stripNl(await env.run(r.part.v)) : await lookup(r.part.v, env);
      i = r.end;
    } else { out += c; i++; }
  }
  return out;
}

interface Field { text: string; pat: string; glob: boolean }

type Atom = { ch: string } | { part: Part };

function toAtoms(w: Word): Atom[] {
  return w.flatMap((p): Atom[] => (p.t === 'lit' ? [...p.v].map((ch) => ({ ch })) : [{ part: p }]));
}
function fromAtoms(a: Atom[]): Word {
  const w: Word = [];
  for (const x of a) {
    const last = w[w.length - 1];
    if ('ch' in x) { if (last && last.t === 'lit') last.v += x.ch; else w.push({ t: 'lit', v: x.ch }); } else w.push(x.part);
  }
  return w;
}
const isCh = (a: Atom | undefined, c: string) => !!a && 'ch' in a && a.ch === c;

/** Brace expansion on unquoted literal text: `{a,b}`, `{1..3}`, `{a..e}`, nested. */
function braceExpand(a: Atom[]): Atom[][] {
  for (let s = 0; s < a.length; s++) {
    if (!isCh(a[s], '{')) continue;
    let depth = 0;
    const commas: number[] = [];
    let e = -1;
    for (let k = s; k < a.length; k++) {
      if (isCh(a[k], '{')) depth++;
      else if (isCh(a[k], '}') && --depth === 0) { e = k; break; }
      else if (isCh(a[k], ',') && depth === 1) commas.push(k);
    }
    if (e < 0) continue;
    const pre = a.slice(0, s);
    const post = a.slice(e + 1);
    let alts: Atom[][] | null = null;
    if (commas.length) {
      const bounds = [s, ...commas, e];
      alts = bounds.slice(0, -1).map((b, k) => a.slice(b + 1, bounds[k + 1]));
    } else {
      const body = a.slice(s + 1, e).map((x) => ('ch' in x ? x.ch : '\0')).join('');
      const m = /^(-?\d+)\.\.(-?\d+)$/.exec(body) ?? /^([A-Za-z])\.\.([A-Za-z])$/.exec(body);
      if (m) {
        const num = /\d/.test(m[1]);
        const from = num ? Number(m[1]) : m[1].charCodeAt(0);
        const to = num ? Number(m[2]) : m[2].charCodeAt(0);
        const step = from <= to ? 1 : -1;
        alts = [];
        for (let v = from; step > 0 ? v <= to : v >= to; v += step) {
          alts.push([...(num ? String(v) : String.fromCharCode(v))].map((ch) => ({ ch })));
        }
      }
    }
    if (!alts) continue;
    return alts.flatMap((alt) => braceExpand([...pre, ...alt, ...post]));
  }
  return [a];
}

async function expandWord(word: Word, env: ExpandEnv): Promise<string[]> {
  const variants = braceExpand(toAtoms(word));
  if (variants.length === 1) return expandOneWord(word, env);
  const out: string[] = [];
  for (const v of variants) out.push(...(await expandOneWord(fromAtoms(v), env)));
  return out;
}

async function expandOneWord(word: Word, env: ExpandEnv): Promise<string[]> {
  const fields: Field[] = [];
  let cur: Field | null = null;
  const open = () => (cur ??= { text: '', pat: '', glob: false });
  const close = () => { if (cur) fields.push(cur); cur = null; };
  const quoted = (s: string) => { const f = open(); f.text += s; f.pat += escGlob(s); };
  const unquoted = (s: string) => {
    const pieces = s.split(/[ \t\n]+/);
    pieces.forEach((piece, idx) => {
      if (idx > 0) close();
      if (piece) quoted(piece);
    });
  };
  for (const part of word as Part[]) {
    switch (part.t) {
      case 'lit': { const f = open(); f.text += part.v; f.pat += part.v; break; }
      case 'sq': quoted(part.v); break;
      case 'dq': quoted(await expandDq(part.v, env)); break;
      case 'glob': { const f = open(); f.text += part.v; f.pat += part.v; f.glob = true; break; }
      case 'var': unquoted(await lookup(part.v, env)); break;
      case 'sub': unquoted(stripNl(await env.run(part.v))); break;
      case 'tilde': {
        const h = env.home(part.v || undefined);
        if (h === null) { const f = open(); f.text += '~' + part.v; f.pat += escGlob('~' + part.v); }
        else quoted(h);
        break;
      }
    }
  }
  close();
  const out: string[] = [];
  for (const f of fields) {
    if (f.glob) {
      const m = env.glob(f.pat);
      if (m.length) { out.push(...m); continue; }
    }
    out.push(f.text);
  }
  return out;
}

export async function expandWords(words: Word[], env: ExpandEnv): Promise<string[]> {
  const out: string[] = [];
  for (const w of words) out.push(...(await expandWord(w, env)));
  return out;
}

/** Expand a single word to one string (assignment values, redirection targets): no splitting or globbing. */
export async function expandOne(word: Word, env: ExpandEnv): Promise<string> {
  let s = '';
  for (const part of word) {
    switch (part.t) {
      case 'lit': case 'sq': case 'glob': s += part.v; break;
      case 'dq': s += await expandDq(part.v, env); break;
      case 'var': s += await lookup(part.v, env); break;
      case 'sub': s += stripNl(await env.run(part.v)); break;
      case 'tilde': { const h = env.home(part.v || undefined); s += h ?? '~' + part.v; break; }
    }
  }
  return s;
}
