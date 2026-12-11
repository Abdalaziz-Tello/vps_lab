// Bash-subset lexer and parser. Pure: builds an AST, executes nothing.

export type Part = { t: 'lit' | 'sq' | 'dq' | 'var' | 'sub' | 'glob' | 'tilde'; v: string };
export type Word = Part[];
export type RedirOp = '>' | '>>' | '<' | '>&' | '&>' | '&>>' | '<<' | '<<<';
/** A here-document's text (`quoted`: the delimiter had quotes, so no expansion). */
export interface Heredoc { body: string; quoted: boolean }
/** For `<<` the target is the delimiter word and `heredoc` the collected body; `<<<` is a here-string. */
export interface Redir { fd: 0 | 1 | 2; op: RedirOp; target: Word; heredoc?: Heredoc }
export interface SimpleCmd { assigns: { name: string; value: Word }[]; words: Word[]; redirs: Redir[] }
export interface Pipeline { cmds: SimpleCmd[]; bang: boolean }
export interface AndOr { first: Pipeline; rest: { op: '&&' | '||'; p: Pipeline }[]; background: boolean }
export type Script = AndOr[];

/** `detail` is the bare text (no `bash:` prefix); use formatShellError to print it. */
export class ParseError extends Error {
  constructor(public detail: string) { super(detail); this.name = 'ParseError'; }
}
/** Prefix a shell error: `-bash: ` in a login shell (SSH), `bash: ` otherwise. `[lab] ` notes pass through. */
export function formatShellError(detail: string, login: boolean): string {
  if (detail.startsWith('[lab] ')) return detail;
  return `${login ? '-bash' : 'bash'}: ${detail}`;
}
const notSimulated = (what: string) => new ParseError(`[lab] ${what} is not simulated`);
/** Input ends mid-construct; the line editor should show `> ` and keep reading. */
export class Incomplete extends Error {
  /** `heredoc`: the delimiter of a here-document still waiting for its end line. */
  constructor(message = 'incomplete input', public heredoc?: string) { super(message); this.name = 'Incomplete'; }
}

const syntaxErr = (tok: string) => new ParseError(`syntax error near unexpected token \`${tok}'`);

type Tok =
  | { k: 'word'; w: Word }
  | { k: 'op'; v: '|' | '||' | '&&' | ';' | ';;' | '&' | '\n' | '(' | ')' }
  | { k: 'redir'; fd: 0 | 1 | 2; op: RedirOp; hd?: { target: Word; heredoc: Heredoc } };

/** Index just after the `)` matching an already-consumed `(` (s[i] is the first char inside). */
function scanParen(s: string, i: number): number {
  let depth = 1;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') i += 2;
    else if (c === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) throw new Incomplete();
      i = j + 1;
    } else if (c === '"') {
      i++;
      while (i < s.length && s[i] !== '"') i += s[i] === '\\' ? 2 : 1;
      if (i >= s.length) throw new Incomplete();
      i++;
    } else {
      if (c === '(') depth++;
      else if (c === ')' && --depth === 0) return i + 1;
      i++;
    }
  }
  throw new Incomplete();
}

/** Index of the closing backtick for a backtick opened before s[i]. */
function scanBacktick(s: string, i: number): number {
  while (i < s.length) {
    if (s[i] === '\\') i += 2;
    else if (s[i] === '`') return i;
    else i++;
  }
  throw new Incomplete();
}

/** Scan a `$` or backtick expansion at s[i]. Returns null for a lone `$` (literal). */
export function scanDollar(s: string, i: number): { part: Part; end: number } | null {
  if (s[i] === '`') {
    const j = scanBacktick(s, i + 1);
    return { part: { t: 'sub', v: s.slice(i + 1, j).replace(/\\([`\\$])/g, '$1') }, end: j + 1 };
  }
  const n = s[i + 1];
  if (n === '(' && s[i + 2] === '(') throw notSimulated('$((...)) arithmetic');
  if (n === '(') {
    const e = scanParen(s, i + 2);
    return { part: { t: 'sub', v: s.slice(i + 2, e - 1) }, end: e };
  }
  if (n === '{') {
    const j = s.indexOf('}', i + 2);
    if (j < 0) throw new Incomplete();
    const body = s.slice(i + 2, j);
    if (!/^(#\w+|(\w+|[?$!#@*-])((:?[-=+?]|%%|%|##|#).*)?)$/s.test(body)) {
      throw notSimulated('${' + body + '}');
    }
    return { part: { t: 'var', v: '{' + body }, end: j + 1 };
  }
  if (n !== undefined && /[A-Za-z_]/.test(n)) {
    let j = i + 1;
    while (j < s.length && /\w/.test(s[j])) j++;
    return { part: { t: 'var', v: s.slice(i + 1, j) }, end: j };
  }
  if (n !== undefined && /[?$0-9!#@*-]/.test(n)) return { part: { t: 'var', v: n }, end: i + 2 };
  return null;
}

const ANSI: Record<string, string> = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' };
function ansiC(s: string): string {
  return s.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|.)/gs, (_m, e: string) => {
    if (e[0] === 'x' && e.length > 1) return String.fromCharCode(parseInt(e.slice(1), 16));
    if (/^[0-7]+$/.test(e)) return String.fromCharCode(parseInt(e, 8) & 255);
    return ANSI[e] ?? '\\' + e;
  });
}

const isBlank = (c: string) => c === ' ' || c === '\t';
const isOpChar = (c: string) => '|&;()<>\n'.includes(c);

function lex(s: string): Tok[] {
  const toks: Tok[] = [];
  let i = 0;
  // Here-documents opened on the current line; their bodies follow the next unquoted newline.
  const pending: { hd: Heredoc; delim: string; strip: boolean }[] = [];
  const readBodies = (from: number): number => {
    let k = from;
    for (const p of pending) {
      for (;;) {
        if (k >= s.length) throw new Incomplete('here-document', p.delim);
        const j = s.indexOf('\n', k);
        let line = s.slice(k, j < 0 ? s.length : j);
        k = j < 0 ? s.length : j + 1;
        if (p.strip) line = line.replace(/^\t+/, '');
        if (line === p.delim) break;
        if (j < 0) throw new Incomplete('here-document', p.delim);
        p.hd.body += line + '\n';
      }
    }
    pending.length = 0;
    return k;
  };
  const push = (w: Word, p: Part) => {
    const last = w[w.length - 1];
    if (p.t === 'lit' && last && last.t === 'lit') last.v += p.v;
    else w.push(p);
  };
  while (i < s.length) {
    const c = s[i];
    if (isBlank(c)) { i++; continue; }
    if (c === '\\' && s[i + 1] === '\n') { i += 2; continue; }
    if (c === '#') { while (i < s.length && s[i] !== '\n') i++; continue; }
    // fd-prefixed redirection: 2>file
    const fdm = /^([0-2])([<>])/.exec(s.slice(i, i + 2));
    let fd: 0 | 1 | 2 | undefined;
    if (fdm) { fd = Number(fdm[1]) as 0 | 1 | 2; i++; }
    const ch = s[i];
    if (ch === '<' || ch === '>') {
      if (ch === '<' && s[i + 1] === '<' && s[i + 2] === '<') {
        toks.push({ k: 'redir', fd: fd ?? 0, op: '<<<' });
        i += 3;
        continue;
      }
      if (ch === '<' && s[i + 1] === '<') {
        const strip = s[i + 2] === '-';
        i += strip ? 3 : 2;
        while (i < s.length && isBlank(s[i])) i++;
        const start = i;
        while (i < s.length && !isBlank(s[i]) && !isOpChar(s[i])) {
          if (s[i] === '\\') i += 2;
          else if (s[i] === "'" || s[i] === '"') {
            const j = s.indexOf(s[i], i + 1);
            if (j < 0) throw new Incomplete();
            i = j + 1;
          } else i++;
        }
        const raw = s.slice(start, i);
        if (!raw) throw syntaxErr(i >= s.length || s[i] === '\n' ? 'newline' : s[i]);
        const delim = raw.replace(/'([^']*)'|"([^"]*)"|\\(.)/gs, (_m, a?: string, b?: string, c?: string) => a ?? b ?? c ?? '');
        const heredoc: Heredoc = { body: '', quoted: /['"\\]/.test(raw) };
        toks.push({ k: 'redir', fd: fd ?? 0, op: '<<', hd: { target: [{ t: 'lit', v: delim }], heredoc } });
        pending.push({ hd: heredoc, delim, strip });
        continue;
      }
      let op: RedirOp;
      if (ch === '<') { op = '<'; i++; }
      else if (s[i + 1] === '>') { op = '>>'; i += 2; }
      else if (s[i + 1] === '&') { op = '>&'; i += 2; }
      else { op = '>'; i++; }
      toks.push({ k: 'redir', fd: fd ?? (ch === '<' ? 0 : 1), op });
      continue;
    }
    if (isOpChar(ch)) {
      if (ch === '&' && s[i + 1] === '>') {
        const app = s[i + 2] === '>';
        i += app ? 3 : 2;
        toks.push({ k: 'redir', fd: 1, op: app ? '&>>' : '&>' });
        continue;
      }
      const two = s.slice(i, i + 2);
      if (two === '||' || two === '&&' || two === ';;') { toks.push({ k: 'op', v: two }); i += 2; continue; }
      toks.push({ k: 'op', v: ch as '|' }); i++;
      if (ch === '\n' && pending.length) i = readBodies(i);
      continue;
    }
    // word
    const w: Word = [];
    let first = true;
    while (i < s.length && !isBlank(s[i]) && !isOpChar(s[i])) {
      const d = s[i];
      if (d === '\\') {
        if (i + 1 >= s.length) throw new Incomplete();
        if (s[i + 1] === '\n') { i += 2; continue; }
        push(w, { t: 'sq', v: s[i + 1] }); i += 2;
      } else if (d === "'") {
        const j = s.indexOf("'", i + 1);
        if (j < 0) throw new Incomplete();
        w.push({ t: 'sq', v: s.slice(i + 1, j) }); i = j + 1;
      } else if (d === '"') {
        let j = i + 1;
        while (j < s.length && s[j] !== '"') {
          if (s[j] === '\\') j += 2;
          else if (s[j] === '`') j = scanBacktick(s, j + 1) + 1;
          else if (s[j] === '$' && s[j + 1] === '(' && s[j + 2] === '(') throw notSimulated('$((...)) arithmetic');
          else if (s[j] === '$' && s[j + 1] === '(') j = scanParen(s, j + 2);
          else j++;
        }
        if (j >= s.length) throw new Incomplete();
        w.push({ t: 'dq', v: s.slice(i + 1, j) }); i = j + 1;
      } else if (d === '$' && s[i + 1] === "'") {
        let j = i + 2;
        while (j < s.length && s[j] !== "'") j += s[j] === '\\' ? 2 : 1;
        if (j >= s.length) throw new Incomplete();
        w.push({ t: 'sq', v: ansiC(s.slice(i + 2, j)) }); i = j + 1;
      } else if (d === '$' && s[i + 1] === '"') {
        i++;
        continue;
      } else if (d === '$' || d === '`') {
        const r = scanDollar(s, i);
        if (r) { w.push(r.part); i = r.end; } else { push(w, { t: 'lit', v: '$' }); i++; }
      } else if (d === '*' || d === '?') {
        w.push({ t: 'glob', v: d }); i++;
      } else if (d === '[') {
        const m = /^\[!?\]?[^\]]*\]/.exec(s.slice(i));
        if (m && !/[\s|&;<>()]/.test(m[0])) { w.push({ t: 'glob', v: m[0] }); i += m[0].length; }
        else { push(w, { t: 'lit', v: '[' }); i++; }
      } else if (d === '~' && first) {
        let j = i + 1;
        while (j < s.length && /[\w.-]/.test(s[j])) j++;
        if (j >= s.length || s[j] === '/' || isBlank(s[j]) || isOpChar(s[j])) {
          w.push({ t: 'tilde', v: s.slice(i + 1, j) }); i = j;
        } else { push(w, { t: 'lit', v: '~' }); i++; }
      } else {
        push(w, { t: 'lit', v: d }); i++;
      }
      first = false;
    }
    toks.push({ k: 'word', w });
  }
  if (pending.length) throw new Incomplete('here-document', pending[0].delim);
  return toks;
}

const tokText = (t: Tok | undefined): string => {
  if (!t) return 'newline';
  if (t.k === 'op') return t.v === '\n' ? 'newline' : t.v;
  if (t.k === 'redir') return t.op;
  return '';
};

const isBang = (w: Word) => w.length === 1 && w[0].t === 'lit' && w[0].v === '!';

export function parse(line: string): Script {
  const toks = lex(line);
  let p = 0;
  const peek = () => toks[p];
  const isOp = (t: Tok | undefined, ...v: string[]): boolean => !!t && t.k === 'op' && v.includes(t.v);
  const skipNewlines = () => { while (isOp(peek(), '\n')) p++; };

  function simpleCmd(): SimpleCmd {
    const cmd: SimpleCmd = { assigns: [], words: [], redirs: [] };
    for (;;) {
      const t = peek();
      if (!t || t.k === 'op') break;
      p++;
      if (t.k === 'redir' && t.hd) {
        cmd.redirs.push({ fd: t.fd, op: t.op, target: t.hd.target, heredoc: t.hd.heredoc });
        continue;
      }
      if (t.k === 'redir') {
        const target = peek();
        if (!target || target.k !== 'word') throw syntaxErr(tokText(target));
        p++;
        cmd.redirs.push({ fd: t.fd, op: t.op, target: target.w });
        continue;
      }
      if (cmd.words.length === 0) {
        const f = t.w[0];
        const m = f && f.t === 'lit' ? /^([A-Za-z_]\w*)=/.exec(f.v) : null;
        if (m && f) {
          const rest: Word = t.w.slice(1);
          const tail = f.v.slice(m[0].length);
          if (tail) rest.unshift({ t: 'lit', v: tail });
          cmd.assigns.push({ name: m[1], value: rest });
          continue;
        }
      }
      cmd.words.push(t.w);
    }
    if (!cmd.words.length && !cmd.assigns.length && !cmd.redirs.length) {
      const t = peek();
      if (t && t.k === 'op' && t.v !== '\n') throw syntaxErr(t.v);
      throw syntaxErr(tokText(t));
    }
    return cmd;
  }

  function pipeline(): Pipeline {
    let bang = false;
    const t = peek();
    if (t && t.k === 'word' && isBang(t.w)) { bang = true; p++; }
    const cmds = [simpleCmd()];
    while (isOp(peek(), '|')) {
      p++;
      skipNewlines();
      if (p >= toks.length) throw new Incomplete();
      cmds.push(simpleCmd());
    }
    return { cmds, bang };
  }

  function andOr(): AndOr {
    const first = pipeline();
    const rest: AndOr['rest'] = [];
    while (isOp(peek(), '&&', '||')) {
      const op = (peek() as { v: '&&' | '||' }).v;
      p++;
      skipNewlines();
      if (p >= toks.length) throw new Incomplete();
      rest.push({ op, p: pipeline() });
    }
    return { first, rest, background: false };
  }

  const out: Script = [];
  for (;;) {
    while (isOp(peek(), '\n')) p++;
    if (p >= toks.length) break;
    const t = peek();
    if (t && t.k === 'op' && t.v !== '(' ) {
      if (t.v === ';' || t.v === ';;' || t.v === '&' || t.v === '|' || t.v === '||' || t.v === '&&' || t.v === ')') throw syntaxErr(t.v);
    }
    const a = andOr();
    const sep = peek();
    if (sep && sep.k === 'op' && sep.v === '&') { a.background = true; p++; }
    else if (sep && sep.k === 'op' && sep.v === ';') p++;
    else if (sep && !isOp(sep, '\n')) throw syntaxErr(tokText(sep));
    out.push(a);
  }
  return out;
}
