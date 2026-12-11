// nginx 1.24 configuration loader: a port of ngx_conf_read_token (same tokens, same line numbers),
// a directive table (contexts + argument counts), the checks nginx runs while parsing and at the end
// of the http block, and the site model Task 12 routes requests through.
//
// Error texts and the line they point at follow nginx's own parser: an error is reported at the line
// where the parser is when it notices it (the `;`, `{` or `}` that ends the directive), only the first
// [emerg] is reported, warnings are all kept.
import type { Cred } from '../types';
import type { Machine } from '../core/machine';
import type { Vfs } from '../core/vfs';
import { FsError } from '../types';
import { sha256Hex } from '../core/sha256';
import { globMatch, hasGlob } from '../shell/glob';
import { KNOWN_VARS, TABLE, VAR_PREFIXES, varsIn } from './nginx-directives';
import type { CtxKind } from './nginx-directives';

export interface NginxListen { port: number; defaultServer: boolean; ipv6: boolean; addr: string; ssl: boolean }
export interface NginxLocation {
  match: string; modifier: '' | '=' | '~' | '~*' | '^~';
  root?: string; alias?: string; tryFiles?: string[]; proxyPass?: string;
  ret?: { code: number; text?: string }; index?: string[];
  /** rewrite/return directives of the rewrite phase, in config order (Task 12). */
  rw?: NginxRw[];
  /** Effective (inherited from server/http when the location has none). */
  autoindex?: boolean; errorPages?: NginxErrorPage[]; defaultType?: string;
}
/** One rewrite-phase directive: `rewrite re repl [flag]` or `return`. */
export type NginxRw = { re: string; repl: string; flag?: string } | { ret: { code: number; text?: string } };
/** `error_page 404 /404.html;` / `error_page 500 502 =200 /x;` (`to`: '' for a bare `=`). */
export interface NginxErrorPage { codes: number[]; uri: string; to?: number | '' }
export interface NginxServer {
  listen: NginxListen[];
  /** As nginx merges them: a server without server_name has the name "". */
  serverNames: string[];
  /** Effective root (server, else http, else nginx's built-in `html` under /usr/share/nginx). */
  root: string | null;
  index: string[];
  /** Flattened (nested locations follow their parent, inheriting its root/alias/index). */
  locations: NginxLocation[];
  /** `return` at server level (e.g. the http → https redirect server). */
  ret?: { code: number; text?: string };
  /** Server-level rewrite phase, try_files, autoindex, error_page, default_type (Task 12). */
  rw?: NginxRw[]; tryFiles?: string[]; autoindex?: boolean; errorPages?: NginxErrorPage[]; defaultType?: string;
  file: string; line: number;
}
export type NginxLevel = 'emerg' | 'alert' | 'crit' | 'error' | 'warn';
/** One message nginx prints. `nonRoot` messages only appear when nginx runs without root (the `user` warning). */
export interface NginxMessage { level: NginxLevel; text: string; nonRoot?: boolean }
export interface NginxLoad {
  ok: boolean;
  /** Full `nginx: [emerg] …` lines (at most one: nginx stops at the first). */
  errors: string[];
  /** Full `nginx: [warn] …` lines. */
  warnings: string[];
  /** Every message in the order nginx emits it (for non-root formatting). */
  messages: NginxMessage[];
  servers: NginxServer[];
  /** sha256 over every file read, in order (path + content). */
  hash: string;
  /** Files read, in parse order without repeats (`nginx -T`). */
  files: string[];
  /** Contents of `files`, same order. */
  texts: string[];
  /** `upstream name { server a:p; … }` blocks: name (lowercase) → server addresses. */
  upstreams: Record<string, string[]>;
}

const ROOT_CRED: Cred = { uid: 0, gid: 0, groups: [0] };
const PREFIX = '/usr/share/nginx/';

class ConfError extends Error {
  constructor(public level: NginxLevel, public text: string) { super(text); }
}

// ---------- tokenizer (ngx_conf_read_token) ----------

type Rc = 'ok' | 'block' | 'done' | 'eof';
interface Tok { rc: Rc; args: string[] }

const isSpace = (c: string) => c === ' ' || c === '\t' || c === '\r' || c === '\n';

function unescape(s: string): string {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length) {
      const n = s[i + 1];
      if (n === '"' || n === "'" || n === '\\') { out += n; i++; continue; }
      if (n === 't') { out += '\t'; i++; continue; }
      if (n === 'r') { out += '\r'; i++; continue; }
      if (n === 'n') { out += '\n'; i++; continue; }
    }
    out += c;
  }
  return out;
}

class Reader {
  pos = 0;
  line = 1;
  constructor(public file: string, private text: string) {}

  where(): string { return ` in ${this.file}:${this.line}`; }
  err(msg: string): ConfError { return new ConfError('emerg', msg + this.where()); }

  next(): Tok {
    const args: string[] = [];
    const t = this.text;
    let lastSpace = true, needSpace = false, sharp = false, variable = false, quoted = false, sq = false, dq = false;
    let start = 0;
    for (;;) {
      if (this.pos >= t.length) {
        if (args.length > 0 || !lastSpace) throw this.err('unexpected end of file, expecting ";" or "}"');
        return { rc: 'eof', args };
      }
      const ch = t[this.pos++];
      if (ch === '\n') { this.line++; if (sharp) sharp = false; }
      if (sharp) continue;
      if (quoted) { quoted = false; continue; }
      if (needSpace) {
        if (isSpace(ch)) { lastSpace = true; needSpace = false; continue; }
        if (ch === ';') return { rc: 'ok', args };
        if (ch === '{') return { rc: 'block', args };
        if (ch === ')') { lastSpace = true; needSpace = false; } else throw this.err(`unexpected "${ch}"`);
      }
      if (lastSpace) {
        start = this.pos - 1;
        if (isSpace(ch)) continue;
        switch (ch) {
          case ';': case '{':
            if (!args.length) throw this.err(`unexpected "${ch}"`);
            return { rc: ch === '{' ? 'block' : 'ok', args };
          case '}':
            if (args.length) throw this.err('unexpected "}"');
            return { rc: 'done', args };
          case '#': sharp = true; continue;
          case '\\': quoted = true; lastSpace = false; continue;
          case '"': start++; dq = true; lastSpace = false; continue;
          case "'": start++; sq = true; lastSpace = false; continue;
          case '$': variable = true; lastSpace = false; continue;
          default: lastSpace = false;
        }
      } else {
        if (ch === '{' && variable) continue;
        variable = false;
        if (ch === '\\') { quoted = true; continue; }
        if (ch === '$') { variable = true; continue; }
        let found = false;
        if (dq) { if (ch === '"') { dq = false; needSpace = true; found = true; } }
        else if (sq) { if (ch === "'") { sq = false; needSpace = true; found = true; } }
        else if (isSpace(ch) || ch === ';' || ch === '{') { lastSpace = true; found = true; }
        if (found) {
          args.push(unescape(t.slice(start, this.pos - 1)));
          if (ch === ';') return { rc: 'ok', args };
          if (ch === '{') return { rc: 'block', args };
        }
      }
    }
  }
}

// ---------- host resolution ----------

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const NOT_PUBLIC_TLD = new Set(['local', 'localdomain', 'internal', 'lan', 'home', 'test', 'invalid', 'example', 'docker', 'svc']);

/** Names the VPS resolves: IPs, /etc/hosts, its hostname, and public-looking domain names. */
function resolves(fs: Vfs, host: string): boolean {
  const h = host.toLowerCase();
  if (IPV4.test(h) || h.includes(':')) return true;
  if (h === 'localhost') return true;
  try {
    for (const line of fs.readFile('/etc/hosts', ROOT_CRED).split('\n')) {
      const words = line.replace(/#.*/, '').trim().split(/\s+/).slice(1);
      if (words.some((w) => w.toLowerCase() === h)) return true;
    }
  } catch { /* no hosts file */ }
  try { if (fs.readFile('/etc/hostname', ROOT_CRED).trim().toLowerCase() === h) return true; } catch { /* none */ }
  const labels = h.split('.');
  const tld = labels[labels.length - 1];
  return labels.length >= 2 && labels.every((l) => /^[a-z0-9-]+$/.test(l) && l.length > 0) && /^[a-z]{2,}$/.test(tld) && !NOT_PUBLIC_TLD.has(tld);
}

// ---------- parser state ----------

interface LocBuild extends NginxLocation { file: string; line: number; parent: LocBuild | null; exact: boolean; regex: boolean; named: boolean; children: LocBuild[] }
interface ServerBuild {
  file: string; line: number;
  listens: NginxListen[]; names: string[]; hasServerName: boolean;
  root?: string; index?: string[]; certs: string[]; keys: string[];
  locations: LocBuild[]; ret?: { code: number; text?: string };
  rw?: NginxRw[]; tryFiles?: string[]; autoindex?: boolean; errorPages?: NginxErrorPage[]; defaultType?: string;
}
interface Frame {
  kind: CtxKind;
  seen: Set<string>;
  server?: ServerBuild;
  loc?: LocBuild;
  /** root/alias set in this frame (for the duplicate messages). */
  rootKind?: 'root' | 'alias';
  upstreamServers?: number;
  upstreamName?: string;
}
interface AddrEntry { addr: string; port: number; ipv6: boolean; servers: ServerBuild[]; hasDefault: boolean }
interface ImplicitUpstream { host: string; port: number | null; file: string; line: number }

const FLAG_ERR = (v: string, n: string) => `invalid value "${v}" in "${n}" directive, it must be "on" or "off"`;
const SIZE_RE = /^\d+[kKmMgG]?$/;
const TIME_RE = /^(\d+(ms|[smhdwMy])?\s*)+$/;

class Loader {
  messages: NginxMessage[] = [];
  files: string[] = [];
  texts: string[] = [];
  private hashParts: string[] = [];
  private servers: ServerBuild[] = [];
  private addrs = new Map<string, AddrEntry>();
  private upstreams = new Set<string>();
  private implicit: ImplicitUpstream[] = [];
  private usedVars: string[] = [];
  private definedVars = new Set<string>();
  private httpCerts: string[] = [];
  private httpKeys: string[] = [];
  private httpRoot?: string;
  private httpIndex?: string[];
  private httpAutoindex?: boolean;
  private httpErrorPages?: NginxErrorPage[];
  private httpDefaultType?: string;
  upstreamDefs: Record<string, string[]> = {};
  private sawEvents = false;

  constructor(private fs: Vfs, private prefix: string, private cred: Cred) {}

  warn(text: string, nonRoot = false): void { this.messages.push({ level: 'warn', text, nonRoot: nonRoot || undefined }); }

  path(p: string): string { return p.startsWith('/') ? this.fs.resolve('/', p) : this.fs.resolve('/', this.prefix + p); }

  /** open() + read, with nginx's error texts. `at` is the parent's location (" in file:line") or "" for the main file. */
  readConf(file: string, at: string): string {
    let data: string;
    try {
      const n = this.fs.stat(file, this.cred);
      if (n.kind === 'dir') {
        throw new ConfError('crit', `pread() "${file}" failed (21: Is a directory)`);
      }
      data = this.fs.readFile(file, this.cred);
    } catch (e) {
      if (e instanceof ConfError) throw e;
      const code = e instanceof FsError ? e.code : 'ENOENT';
      const errno = code === 'EACCES' ? '13: Permission denied' : code === 'ENOTDIR' ? '20: Not a directory' : code === 'ELOOP' ? '40: Too many levels of symbolic links' : '2: No such file or directory';
      throw new ConfError('emerg', `open() "${file}" failed (${errno})${at}`);
    }
    this.hashParts.push(file, data);
    if (!this.files.includes(file)) { this.files.push(file); this.texts.push(data); }
    return data;
  }

  run(main: string): void {
    const text = this.readConf(main, '');
    const top: Frame = { kind: 'main', seen: new Set() };
    this.parse(new Reader(main, text), top, 'file');
    if (!this.sawEvents) throw new ConfError('emerg', 'no "events" section in configuration');
  }

  hash(): string { return sha256Hex(this.hashParts.join('\0')); }

  // ngx_conf_parse
  private parse(r: Reader, f: Frame, type: 'file' | 'block'): void {
    for (;;) {
      const t = r.next();
      if (t.rc === 'done') {
        if (type !== 'block') throw r.err('unexpected "}"');
        return;
      }
      if (t.rc === 'eof') {
        if (type === 'block') throw r.err('unexpected end of file, expecting "}"');
        return;
      }
      if (f.kind === 'types' || f.kind === 'map') {
        if (t.rc === 'block') throw r.err('unexpected "{"');
        this.handlerEntry(r, f, t.args);
        continue;
      }
      this.directive(r, f, t);
    }
  }

  /** Lines inside `types {}` and `map {}` (nginx's cf->handler). */
  private handlerEntry(r: Reader, f: Frame, a: string[]): void {
    if (a[0] === 'include') {
      if (a.length !== 2) throw r.err('invalid number of arguments in "include" directive');
      this.include(r, f, a[1]);
      return;
    }
    if (f.kind === 'map') {
      if (a.length === 1 && (a[0] === 'hostnames' || a[0] === 'volatile')) return;
      if (a.length !== 2) throw r.err('invalid number of the map parameters');
      this.useVars(a[1]);
    }
  }

  private directive(r: Reader, f: Frame, t: Tok): void {
    const a = t.args;
    const name = a[0];
    const defs = TABLE.get(name);
    if (!defs) throw r.err(`unknown directive "${name}"`);
    const def = defs.find((x) => x.ctx === 'any' || x.ctx.has(f.kind));
    if (!def) throw r.err(`"${name}" directive is not allowed here`);
    if (!def.block && t.rc !== 'ok') throw r.err(`directive "${name}" is not terminated by ";"`);
    if (def.block && t.rc !== 'block') throw r.err(`directive "${name}" has no opening "{"`);
    const n = a.length - 1;
    let bad = false;
    if (def.args === 'any') bad = false;
    else if (def.args === 'flag') bad = n !== 1;
    else if (def.args === '1+') bad = n < 1;
    else if (def.args === '2+') bad = n < 2;
    else bad = n > 7 || !def.args.includes(String(n));
    if (bad) throw r.err(`invalid number of arguments in "${name}" directive`);
    // slot handlers check "is duplicate" before they look at the value
    if (def.dup) {
      if (f.seen.has(name)) throw r.err(`"${name}" directive is duplicate`);
      f.seen.add(name);
    }
    if (def.args === 'flag') {
      const v = a[1].toLowerCase();
      if (v !== 'on' && v !== 'off') throw r.err(FLAG_ERR(a[1], name));
    }
    if (def.check === 'size' && !SIZE_RE.test(a[1])) throw r.err(`"${name}" directive invalid value`);
    if (def.check === 'time' && !a.slice(1).every((v) => TIME_RE.test(v))) throw r.err(`"${name}" directive invalid value`);
    this.handle(r, f, name, a);
  }

  private block(r: Reader, kind: CtxKind, extra: Partial<Frame> = {}): void {
    this.parse(r, { kind, seen: new Set(), ...extra }, 'block');
  }

  private handle(r: Reader, f: Frame, name: string, a: string[]): void {
    const s = f.server;
    switch (name) {
      case 'include': this.include(r, f, a[1]); return;
      case 'user': if (f.kind === 'main') this.warn(`the "user" directive makes sense only if the master process runs with super-user privileges, ignored${r.where()}`, true); return;
      case 'events': this.sawEvents = true; this.block(r, 'events'); return;
      case 'http':
        this.block(r, 'http');
        this.endOfHttp();
        return;
      case 'types': this.block(r, 'types'); return;
      case 'map':
        this.useVars(a[1]);
        if (!a[2].startsWith('$')) throw r.err(`invalid variable name "${a[2]}"`);
        this.define(a[2].slice(1).replace(/^\{|\}$/g, ''));
        this.block(r, 'map');
        return;
      case 'geo': case 'split_clients': case 'charset_map':
        for (const v of a.slice(1)) if (v.startsWith('$')) this.define(v.slice(1));
        this.block(r, 'map');
        return;
      case 'server':
        if (f.kind === 'upstream') { this.upstreamServer(r, a); if (f.upstreamName) this.upstreamDefs[f.upstreamName]?.push(a[1]); f.upstreamServers = (f.upstreamServers ?? 0) + 1; return; }
        this.serverBlock(r);
        return;
      case 'upstream': {
        const n = a[1].toLowerCase();
        if (this.upstreams.has(n)) throw r.err(`duplicate upstream "${a[1]}"`);
        this.upstreams.add(n);
        const uf: Frame = { kind: 'upstream', seen: new Set(), upstreamServers: 0, upstreamName: n };
        this.upstreamDefs[n] = [];
        this.parse(r, uf, 'block');
        // checked by the upstream block handler right after its closing }
        if (!uf.upstreamServers) throw r.err('no servers are inside upstream');
        return;
      }
      case 'location': this.location(r, f, a); return;
      case 'if':
        this.useVars(a[1].replace(/^\(/, ''));
        this.captures(...a.slice(2));
        this.block(r, f.kind === 'server' ? 'sif' : 'lif', { server: s, loc: f.loc });
        return;
      case 'limit_except': this.block(r, 'lmt', { server: s, loc: f.loc }); return;
      case 'listen': this.listen(r, s!, a); return;
      case 'server_name': this.serverName(r, s!, a); return;
      case 'root': case 'alias': this.root(r, f, name, a[1]); return;
      case 'index':
        if (f.kind === 'http') this.httpIndex = a.slice(1);
        else if (f.kind === 'server') s!.index = a.slice(1);
        else if (f.loc) f.loc.index = a.slice(1);
        this.useVars(...a.slice(1));
        return;
      case 'try_files':
        if (f.kind === 'location' && f.loc) f.loc.tryFiles = a.slice(1);
        else if (f.kind === 'server' && s) s.tryFiles = a.slice(1);
        this.useVars(...a.slice(1));
        return;
      case 'proxy_pass': this.proxyPass(r, f, a[1]); return;
      case 'return': this.ret(r, f, a); return;
      case 'rewrite':
        if (a[3] && !['last', 'break', 'redirect', 'permanent'].includes(a[3])) throw r.err(`invalid parameter "${a[3]}"`);
        this.captures(a[1]);
        this.useVars(a[2]);
        this.rwList(f)?.push({ re: a[1], repl: a[2], ...(a[3] ? { flag: a[3] } : {}) });
        return;
      case 'autoindex': {
        const on = a[1].toLowerCase() === 'on';
        if (f.kind === 'http') this.httpAutoindex = on;
        else if (f.kind === 'server' && s) s.autoindex = on;
        else if (f.kind === 'location' && f.loc) f.loc.autoindex = on;
        return;
      }
      case 'default_type':
        if (f.kind === 'http') this.httpDefaultType = a[1];
        else if (f.kind === 'server' && s) s.defaultType = a[1];
        else if (f.kind === 'location' && f.loc) f.loc.defaultType = a[1];
        return;
      case 'set':
        if (!a[1].startsWith('$')) throw r.err(`invalid variable name "${a[1]}"`);
        this.define(a[1].slice(1).replace(/^\{|\}$/g, ''));
        this.useVars(a[2]);
        return;
      case 'add_header': case 'add_trailer':
        if (a[3] !== undefined && a[3] !== 'always') throw r.err(`invalid parameter "${a[3]}"`);
        this.useVars(a[2]);
        return;
      case 'proxy_set_header': case 'grpc_set_header': this.useVars(a[2]); return;
      case 'fastcgi_param': case 'uwsgi_param': case 'scgi_param':
        if (a[3] !== undefined && a[3] !== 'if_not_empty') throw r.err(`invalid parameter "${a[3]}"`);
        this.useVars(a[2]);
        return;
      case 'log_format': this.useVars(...a.slice(2)); return;
      case 'access_log': if (a[1] !== 'off') this.useVars(a[1]); return;
      case 'error_page': this.errorPage(r, f, a); return;
      case 'expires': {
        const v = a[a.length - 1];
        if (!['max', 'off', 'epoch'].includes(v) && !/^[-+@]?(\d+(ms|[smhdwMy])?)+$/.test(v) && !v.includes('$')) throw r.err(`"${name}" directive invalid value`);
        return;
      }
      case 'ssl':
        this.warn(`the "ssl" directive is deprecated, use the "listen ... ssl" directive instead${r.where()}`);
        return;
      case 'ssl_certificate': case 'ssl_certificate_key': {
        const list = f.kind === 'http' ? (name === 'ssl_certificate' ? this.httpCerts : this.httpKeys) : (name === 'ssl_certificate' ? s!.certs : s!.keys);
        list.push(a[1]);
        return;
      }
      default:
    }
  }

  private depth = 0;

  private include(r: Reader, f: Frame, pat: string): void {
    const full = this.path(pat);
    const at = r.where();
    // a file that includes itself: real nginx recurses until it runs out of file descriptors
    if (this.depth > 64) throw new ConfError('emerg', `open() "${full}" failed (24: Too many open files)${at}`);
    let files: string[];
    if (hasGlob(full)) {
      files = globMatch(this.fs, '/', this.cred, full);
    } else files = [full];
    for (const file of files) {
      const text = this.readConf(file, at);
      this.depth++;
      try { this.parse(new Reader(file, text), f, 'file'); } finally { this.depth--; }
    }
  }

  private serverBlock(r: Reader): void {
    const s: ServerBuild = { file: r.file, line: r.line, listens: [], names: [], hasServerName: false, certs: [], keys: [], locations: [] };
    this.servers.push(s);
    this.block(r, 'server', { server: s });
  }

  private addListen(r: Reader | null, s: ServerBuild, l: NginxListen): void {
    let e = this.addrs.get(l.addr);
    if (!e) { e = { addr: l.addr, port: l.port, ipv6: l.ipv6, servers: [], hasDefault: false }; this.addrs.set(l.addr, e); }
    if (e.servers.includes(s)) { if (r) throw r.err(`a duplicate listen ${l.addr}`); }
    if (l.defaultServer) {
      if (e.hasDefault) { if (r) throw r.err(`a duplicate default server for ${l.addr}`); }
      e.hasDefault = true;
    }
    if (!e.servers.includes(s)) e.servers.push(s);
    s.listens.push(l);
  }

  private listen(r: Reader, s: ServerBuild, a: string[]): void {
    const url = a[1];
    const bad = (why: string) => r.err(`${why} in "${url}" of the "listen" directive`);
    let host = '', portStr: string | null = null, ipv6 = false;
    if (url.startsWith('unix:')) {
      host = url; portStr = '0';
    } else if (url.startsWith('[')) {
      const end = url.indexOf(']');
      if (end < 0) throw bad('invalid host');
      host = url.slice(1, end);
      ipv6 = true;
      const rest = url.slice(end + 1);
      if (rest.startsWith(':')) portStr = rest.slice(1);
      else if (rest) throw bad('invalid host');
      if (!/^[0-9a-fA-F:.]*$/.test(host) || !host.includes(':')) throw bad('invalid IPv6 address');
    } else {
      const i = url.lastIndexOf(':');
      if (i >= 0) { host = url.slice(0, i); portStr = url.slice(i + 1); } else host = url;
    }
    let port: number;
    if (portStr !== null) {
      if (!/^\d+$/.test(portStr) || +portStr < 1 || +portStr > 65535) {
        if (!url.startsWith('unix:')) throw bad('invalid port');
      }
      port = +portStr;
    } else if (/^\d+$/.test(host)) {
      if (+host < 1 || +host > 65535) throw bad('invalid port');
      port = +host; host = '*';
    } else {
      port = 80;
    }
    let addr: string;
    if (url.startsWith('unix:')) addr = url;
    else if (ipv6) addr = `[${host === '::' || host === '' ? '::' : host.toLowerCase()}]:${port}`;
    else if (host === '*' || host === '' || host === '0.0.0.0') addr = `0.0.0.0:${port}`;
    else if (IPV4.test(host)) addr = `${host}:${port}`;
    else if (host.toLowerCase() === 'localhost') addr = `127.0.0.1:${port}`;
    else if (resolves(this.fs, host)) addr = `${host}:${port}`;
    else throw bad('host not found');
    const l: NginxListen = { port, defaultServer: false, ipv6, addr, ssl: false };
    for (const p of a.slice(2)) {
      if (p === 'default_server' || p === 'default') l.defaultServer = true;
      else if (p === 'ssl') l.ssl = true;
      else if (['http2', 'proxy_protocol', 'reuseport', 'deferred', 'bind'].includes(p)) { /* accepted */ }
      else if (/^(backlog|rcvbuf|sndbuf|so_keepalive|fastopen|setfib|accept_filter)=/.test(p)) { /* accepted */ }
      else if (/^ipv6only=/.test(p)) {
        if (p !== 'ipv6only=on' && p !== 'ipv6only=off') throw r.err(`invalid ipv6only flags "${p.slice(9)}"`);
      } else throw r.err(`invalid parameter "${p}"`);
    }
    this.addListen(r, s, l);
  }

  private serverName(r: Reader, s: ServerBuild, a: string[]): void {
    s.hasServerName = true;
    for (const v of a.slice(1)) {
      if ((v[0] === '*' && (v.length < 3 || v[1] !== '.')) || (v[0] === '.' && v.length < 2)) throw r.err(`server name "${v}" is invalid`);
      if (v.includes('/')) this.warn(`server name "${v}" has suspicious symbols${r.where()}`);
      s.names.push(v.startsWith('~') ? v : v.toLowerCase());
    }
  }

  private root(r: Reader, f: Frame, name: string, v: string): void {
    if (f.rootKind) {
      if (f.rootKind === name) throw r.err(`"${name}" directive is duplicate`);
      throw r.err(`"${name}" directive is duplicate, "${f.rootKind}" directive was specified earlier`);
    }
    f.rootKind = name as 'root' | 'alias';
    this.useVars(v);
    const p = v.startsWith('/') || v.startsWith('$') ? v : PREFIX + v;
    if (f.kind === 'http') this.httpRoot = p;
    else if (f.kind === 'server') f.server!.root = p;
    else if (f.kind === 'location' && f.loc) { if (name === 'alias') f.loc.alias = p; else f.loc.root = p; }
  }

  private location(r: Reader, f: Frame, a: string[]): void {
    let mod: NginxLocation['modifier'] = '';
    let match: string;
    if (a.length === 3) {
      const m = a[1];
      if (m === '=' || m === '~' || m === '~*' || m === '^~') mod = m; else throw r.err(`invalid location modifier "${m}"`);
      match = a[2];
    } else {
      const v = a[1];
      if (v.startsWith('=')) { mod = '='; match = v.slice(1); }
      else if (v.startsWith('^~')) { mod = '^~'; match = v.slice(2); }
      else if (v.startsWith('~*')) { mod = '~*'; match = v.slice(2); }
      else if (v.startsWith('~')) { mod = '~'; match = v.slice(1); }
      else match = v;
    }
    const parent = f.loc ?? null;
    const named = match.startsWith('@');
    const loc: LocBuild = {
      match, modifier: mod, file: r.file, line: r.line, parent, exact: mod === '=', regex: mod === '~' || mod === '~*', named, children: [],
    };
    if (parent) {
      if (parent.exact) throw r.err(`location "${match}" cannot be inside the exact location "${parent.match}"`);
      if (parent.named) throw r.err(`location "${match}" cannot be inside the named location "${parent.match}"`);
      if (named) throw r.err(`named location "${match}" can be on the server level only`);
      if (!loc.regex && !parent.regex && !match.startsWith(parent.match)) throw r.err(`location "${match}" is outside location "${parent.match}"`);
      parent.children.push(loc);
    } else f.server!.locations.push(loc);
    this.block(r, 'location', { server: f.server, loc });
  }

  private upstreamServer(r: Reader, a: string[]): void {
    const url = a[1];
    if (!url.startsWith('unix:')) {
      const m = /^(\[[^\]]*\]|[^:]*)(?::(.*))?$/.exec(url)!;
      const host = m[1].replace(/^\[|\]$/g, '');
      if (m[2] !== undefined && (!/^\d+$/.test(m[2]) || +m[2] < 1 || +m[2] > 65535)) throw r.err(`invalid port in upstream "${url}"`);
      if (!resolves(this.fs, host)) throw r.err(`host not found in upstream "${url}"`);
    }
    for (const p of a.slice(2)) {
      if (!/^(weight|max_fails|fail_timeout|max_conns)=/.test(p) && p !== 'backup' && p !== 'down') throw r.err(`invalid parameter "${p}"`);
    }
  }

  private proxyPass(r: Reader, f: Frame, url: string): void {
    if (f.kind === 'location' && f.loc) f.loc.proxyPass = url;
    if (url.includes('$')) { this.useVars(url); return; }
    const lower = url.toLowerCase();
    const add = lower.startsWith('http://') ? 7 : lower.startsWith('https://') ? 8 : 0;
    if (!add) throw r.err('invalid URL prefix');
    const rest = url.slice(add);
    if (rest.startsWith('unix:')) return;
    const hostport = rest.split(/[/?]/)[0];
    const m = /^(\[[^\]]*\]|[^:]*)(?::(.*))?$/.exec(hostport)!;
    const host = m[1];
    if (!host) throw r.err(`no host in upstream "${rest}"`);
    if (m[2] !== undefined && (!/^\d+$/.test(m[2]) || +m[2] < 1 || +m[2] > 65535)) throw r.err(`invalid port in upstream "${rest}"`);
    const port = m[2] !== undefined ? +m[2] : null;
    if (this.upstreams.has(host.toLowerCase()) && port !== null) throw r.err(`upstream "${host}" may not have port ${port}`);
    this.implicit.push({ host, port, file: r.file, line: r.line });
  }

  private ret(r: Reader, f: Frame, a: string[]): void {
    let ret: { code: number; text?: string };
    if (a.length === 2) {
      const v = a[1];
      if (/^\d+$/.test(v)) ret = { code: +v };
      else if (/^(https?:\/\/|\$scheme)/.test(v)) ret = { code: 302, text: v };
      else throw r.err(`invalid return code "${v}"`);
    } else {
      if (!/^\d+$/.test(a[1]) || +a[1] > 999) throw r.err(`invalid return code "${a[1]}"`);
      ret = { code: +a[1], text: a[2] };
    }
    if (ret.text) this.useVars(ret.text);
    if (f.kind === 'location' && f.loc && !f.loc.ret) f.loc.ret = ret;
    else if (f.kind === 'server' && f.server && !f.server.ret) f.server.ret = ret;
    this.rwList(f)?.push({ ret });
  }

  /** Where rewrite/return of this block go (directives inside `if {}` are not modelled). */
  private rwList(f: Frame): NginxRw[] | null {
    if (f.kind === 'location' && f.loc) return (f.loc.rw ??= []);
    if (f.kind === 'server' && f.server) return (f.server.rw ??= []);
    return null;
  }

  private errorPage(r: Reader, f: Frame, a: string[]): void {
    const codes = a.slice(1, -1);
    const ep: NginxErrorPage = { codes: [], uri: a[a.length - 1] };
    for (const c of codes) {
      if (c.startsWith('=')) {
        if (c.length > 1 && !/^=\d+$/.test(c)) throw r.err(`invalid value "${c}"`);
        ep.to = c.length > 1 ? +c.slice(1) : '';
        continue;
      }
      if (!/^\d+$/.test(c)) throw r.err(`invalid value "${c}"`);
      if (+c < 300 || +c > 599) throw r.err(`value "${c}" must be between 300 and 599`);
      ep.codes.push(+c);
    }
    this.useVars(a[a.length - 1]);
    if (f.kind === 'http') (this.httpErrorPages ??= []).push(ep);
    else if (f.kind === 'server' && f.server) (f.server.errorPages ??= []).push(ep);
    else if (f.kind === 'location' && f.loc) (f.loc.errorPages ??= []).push(ep);
  }

  private useVars(...vals: (string | undefined)[]): void {
    // nginx lowercases variable names before looking them up
    for (const v of vals) if (v) for (const n of varsIn(v).map((x) => x.toLowerCase())) if (!this.usedVars.includes(n)) this.usedVars.push(n);
  }

  private define(name: string): void { this.definedVars.add(name.toLowerCase()); }

  /** Named captures in a regex (`(?<id>…)`) define variables. */
  private captures(...vals: (string | undefined)[]): void {
    for (const v of vals) {
      if (!v) continue;
      const re = /\(\?P?<([A-Za-z_][A-Za-z0-9_]*)>/g;
      let mm: RegExpExecArray | null;
      while ((mm = re.exec(v))) this.define(mm[1]);
    }
  }

  /** Checks nginx runs after the http block is parsed, in ngx_http_block's order. */
  private endOfHttp(): void {
    // named captures in locations and server names define variables
    for (const s of this.servers) {
      for (const n of s.names) if (n.startsWith('~')) this.captures(n);
      const walk = (ls: LocBuild[]) => { for (const l of ls) { if (l.regex) this.captures(l.match); walk(l.children); } };
      walk(s.locations);
    }
    // merge: servers without listen get *:80
    for (const s of this.servers) {
      if (!s.listens.length) this.addListen(null, s, { port: 80, defaultServer: false, ipv6: false, addr: '0.0.0.0:80', ssl: false });
    }
    // upstream init (implicit upstreams from proxy_pass)
    for (const u of this.implicit) {
      if (this.upstreams.has(u.host.toLowerCase())) continue;
      const host = u.host.replace(/^\[|\]$/g, '');
      if (!resolves(this.fs, host)) throw new ConfError('emerg', `host not found in upstream "${u.host}" in ${u.file}:${u.line}`);
    }
    // ssl merge: certificates load
    for (const s of this.servers) {
      const certs = s.certs.length ? s.certs : this.httpCerts;
      const keys = s.keys.length ? s.keys : this.httpKeys;
      certs.forEach((c, i) => {
        if (c.includes('$')) return;
        const key = keys[i];
        if (key === undefined) throw new ConfError('emerg', `no "ssl_certificate_key" is defined for certificate "${c}"`);
        for (const [what, p] of [['certificate', c], ['certificate key', key]] as const) {
          const full = this.path(p);
          let code: string | null = null;
          try { this.fs.readFile(full, this.cred); } catch (e) { code = e instanceof FsError ? e.code : 'ENOENT'; }
          if (code === 'EACCES') {
            throw new ConfError('emerg', `cannot load ${what} "${full}": BIO_new_file() failed (SSL: error:8000000D:system library::Permission denied:calling fopen(${full}, r) error:10080002:BIO routines::system lib)`);
          }
          if (code) {
            throw new ConfError('emerg', `cannot load ${what} "${full}": BIO_new_file() failed (SSL: error:80000002:system library::No such file or directory:calling fopen(${full}, r) error:10000080:BIO routines::no such file)`);
          }
        }
      });
    }
    // locations
    for (const s of this.servers) {
      const check = (ls: LocBuild[]) => {
        const seen = new Map<string, LocBuild>();
        for (const l of ls) {
          if (!l.regex && !l.named) {
            const key = `${l.exact ? '=' : ''}${l.match}`;
            if (seen.has(key)) throw new ConfError('emerg', `duplicate location "${l.match}" in ${l.file}:${l.line}`);
            seen.set(key, l);
          }
          check(l.children);
        }
      };
      check(s.locations);
    }
    // ssl postconfiguration: listen ... ssl needs a certificate
    for (const s of this.servers) {
      if (s.listens.some((l) => l.ssl) && !(s.certs.length || this.httpCerts.length)) {
        throw new ConfError('emerg', `no "ssl_certificate" is defined for the "listen ... ssl" directive in ${s.file}:${s.line}`);
      }
    }
    // variables
    for (const v of this.usedVars) {
      if (KNOWN_VARS.has(v) || this.definedVars.has(v) || VAR_PREFIXES.some((p) => v.startsWith(p) && v.length > p.length)) continue;
      throw new ConfError('emerg', `unknown "${v}" variable`);
    }
    // server names per address
    for (const e of this.addrs.values()) {
      if (e.servers.length < 2) continue;
      const names = new Set<string>();
      for (const s of e.servers) {
        const list = s.hasServerName ? s.names : [''];
        for (const n of list) {
          if (n.startsWith('~')) continue;
          if (names.has(n)) this.warn(`conflicting server name "${n}" on ${e.addr}, ignored`);
          else names.add(n);
        }
      }
    }
  }

  model(): NginxServer[] {
    const out: NginxServer[] = [];
    for (const s of this.servers) {
      const locations: NginxLocation[] = [];
      const flat = (ls: LocBuild[], inh: { root?: string; alias?: string; index?: string[] }) => {
        for (const l of ls) {
          const root = l.root ?? (l.alias ? undefined : inh.root);
          const alias = l.alias ?? (l.root ? undefined : inh.alias);
          const loc: NginxLocation = { match: l.match, modifier: l.modifier };
          if (root !== undefined) loc.root = root;
          if (alias !== undefined) loc.alias = alias;
          if (l.tryFiles) loc.tryFiles = l.tryFiles;
          if (l.proxyPass) loc.proxyPass = l.proxyPass;
          if (l.ret) loc.ret = l.ret;
          if (l.rw) loc.rw = l.rw;
          const index = l.index ?? inh.index;
          if (index) loc.index = index;
          const autoindex = l.autoindex ?? s.autoindex ?? this.httpAutoindex;
          if (autoindex !== undefined) loc.autoindex = autoindex;
          const errorPages = l.errorPages ?? s.errorPages ?? this.httpErrorPages;
          if (errorPages) loc.errorPages = errorPages;
          const defaultType = l.defaultType ?? s.defaultType ?? this.httpDefaultType;
          if (defaultType) loc.defaultType = defaultType;
          locations.push(loc);
          flat(l.children, { root, alias, index });
        }
      };
      flat(s.locations, {});
      out.push({
        listen: s.listens.map((l) => ({ ...l })),
        serverNames: s.hasServerName ? [...s.names] : [''],
        root: s.root ?? this.httpRoot ?? `${PREFIX}html`,
        index: s.index ?? this.httpIndex ?? ['index.html'],
        locations, file: s.file, line: s.line,
        ...(s.ret ? { ret: s.ret } : {}),
        ...(s.rw ? { rw: s.rw } : {}),
        ...(s.tryFiles ? { tryFiles: s.tryFiles } : {}),
        ...((s.autoindex ?? this.httpAutoindex) !== undefined ? { autoindex: s.autoindex ?? this.httpAutoindex } : {}),
        ...((s.errorPages ?? this.httpErrorPages) ? { errorPages: s.errorPages ?? this.httpErrorPages } : {}),
        ...((s.defaultType ?? this.httpDefaultType) ? { defaultType: s.defaultType ?? this.httpDefaultType } : {}),
      });
    }
    return out;
  }
}

/**
 * Parse and check the nginx configuration the way `nginx -t` does. Never throws.
 * Relative includes resolve against the directory of `main` (/etc/nginx/).
 */
export function loadNginx(fs: Vfs, main = '/etc/nginx/nginx.conf', opts: { cred?: Cred } = {}): NginxLoad {
  const prefix = main.slice(0, main.lastIndexOf('/') + 1) || '/';
  const ld = new Loader(fs, prefix, opts.cred ?? ROOT_CRED);
  let servers: NginxServer[] = [];
  try {
    ld.run(main);
    servers = ld.model();
  } catch (e) {
    if (e instanceof ConfError) ld.messages.push({ level: e.level, text: e.text });
    else ld.messages.push({ level: 'alert', text: `[lab] the configuration could not be read (${e instanceof Error ? e.message : String(e)})` });
  }
  const fatal = ld.messages.some((m) => m.level !== 'warn');
  const line = (m: NginxMessage) => `nginx: [${m.level}] ${m.text}`;
  return {
    ok: !fatal,
    errors: ld.messages.filter((m) => m.level !== 'warn').map(line),
    warnings: ld.messages.filter((m) => m.level === 'warn' && !m.nonRoot).map(line),
    messages: ld.messages,
    servers: fatal ? [] : servers,
    hash: ld.hash(),
    files: ld.files,
    texts: ld.texts,
    upstreams: fatal ? {} : ld.upstreamDefs,
  };
}

// ---------- the loaded (running) configuration ----------

/**
 * Servers of the configuration nginx is running right now: what was loaded at the last successful
 * start/reload (stored in `m.s.nginxLoaded`), not what is on disk. Empty when nginx is not running.
 */
export function nginxSites(m: Machine): NginxServer[] {
  if (!m.s.services.nginx?.active) return [];
  const loaded = m.s.nginxLoaded;
  if (loaded) return loaded.servers;
  // Saved before the loaded model existed: the files are what was loaded only if the hash matches.
  const r = loadNginx(m.fs);
  return r.ok && r.hash === m.s.services.nginx.loadedConfigHash ? r.servers : [];
}

/** `upstream` blocks of the running configuration (name → server addresses). */
export function nginxUpstreams(m: Machine): Record<string, string[]> {
  if (!m.s.services.nginx?.active) return {};
  const loaded = m.s.nginxLoaded;
  if (loaded) return loaded.upstreams ?? {};
  const r = loadNginx(m.fs);
  return r.ok && r.hash === m.s.services.nginx.loadedConfigHash ? r.upstreams : {};
}

/** Ports the running nginx listens on (deduplicated, in config order). */
export function nginxPorts(servers: NginxServer[]): number[] {
  const out: number[] = [];
  for (const s of servers) for (const l of s.listen) if (l.port && !out.includes(l.port)) out.push(l.port);
  return out;
}
