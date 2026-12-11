// nginx request processing on the loaded configuration (Task 12): server selection by listen address and
// Host, location matching, the rewrite phase, try_files, index, autoindex, static files as www-data,
// error_page, proxy_pass, and the access/error log lines nginx 1.24 writes.
import type { Cred } from '../types';
import { FsError } from '../types';
import type { Machine } from '../core/machine';
import { credOf } from '../core/users';
import type { NginxErrorPage, NginxLocation, NginxRw, NginxServer } from './nginx-conf';
import { procTable } from '../commands/procs';

export const NGINX_VER = 'nginx/1.24.0 (Ubuntu)';
const ROOT: Cred = { uid: 0, gid: 0, groups: [0] };

export interface HttpReq {
  method: string; scheme: 'http' | 'https';
  /** Host name the client asked for (no port). */
  host: string; port: number;
  /** Path plus `?query`, as sent on the request line. */
  path: string;
  headers: Record<string, string>;
  body?: string;
  /** Client address (127.0.0.1 for everything run inside the server). */
  client: string;
}
export interface HttpResp { status: number; headers: Record<string, string>; body: string; reason?: string }

/** How nginx reaches an upstream peer (supplied by http.ts: listeners and responders). */
export type Dial = (ip: string, port: number, req: HttpReq) =>
  | { ok: true; resp: HttpResp }
  | { ok: false; why: 'refused' | 'noreply' | 'timeout' };

/** Reason phrases nginx puts on its status line (ngx_http_status_lines). */
export const NGINX_REASONS: Record<number, string> = {
  200: 'OK', 201: 'Created', 202: 'Accepted', 204: 'No Content', 206: 'Partial Content',
  301: 'Moved Permanently', 302: 'Moved Temporarily', 303: 'See Other', 304: 'Not Modified', 307: 'Temporary Redirect', 308: 'Permanent Redirect',
  400: 'Bad Request', 401: 'Unauthorized', 402: 'Payment Required', 403: 'Forbidden', 404: 'Not Found', 405: 'Not Allowed', 406: 'Not Acceptable',
  408: 'Request Time-out', 409: 'Conflict', 410: 'Gone', 411: 'Length Required', 412: 'Precondition Failed', 413: 'Request Entity Too Large',
  414: 'Request-URI Too Large', 415: 'Unsupported Media Type', 416: 'Requested Range Not Satisfiable', 421: 'Misdirected Request', 429: 'Too Many Requests',
  500: 'Internal Server Error', 501: 'Not Implemented', 502: 'Bad Gateway', 503: 'Service Temporarily Unavailable', 504: 'Gateway Time-out', 505: 'HTTP Version Not Supported', 507: 'Insufficient Storage',
};
/** Titles of nginx's built-in pages (ngx_http_error_pages); 302's page says "Found", 401's "Authorization Required". */
const PAGE_TITLES: Record<number, string> = {
  ...NGINX_REASONS, 302: 'Found', 401: 'Authorization Required', 416: 'Requested Range Not Satisfiable',
};
const NO_PAGE = new Set([200, 201, 202, 204, 206, 304]);

const CRLF = '\r\n';
const TAIL = `<hr><center>${NGINX_VER}</center>${CRLF}</body>${CRLF}</html>${CRLF}`;

/** nginx's built-in page for `code` (CRLF line ends, as nginx sends them). '' for codes without one. */
export function nginxPage(code: number): string {
  const t = PAGE_TITLES[code];
  if (!t || NO_PAGE.has(code)) return '';
  return `<html>${CRLF}<head><title>${code} ${t}</title></head>${CRLF}<body>${CRLF}<center><h1>${code} ${t}</h1></center>${CRLF}${TAIL}`;
}
/** The 400 page for plain HTTP sent to an `ssl` listen port. */
export const PLAIN_HTTP_TO_HTTPS = `<html>${CRLF}<head><title>400 The plain HTTP request was sent to HTTPS port</title></head>${CRLF}<body>${CRLF}<center><h1>400 Bad Request</h1></center>${CRLF}<center>The plain HTTP request was sent to HTTPS port</center>${CRLF}${TAIL}`;

export const httpDate = (ms: number): string => new Date(ms).toUTCString();
const utf8Len = (s: string): number => new TextEncoder().encode(s).length;

// ---------- logs ----------

const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const p2 = (n: number) => String(n).padStart(2, '0');
const connCounter = new WeakMap<Machine, number>();

function workerPid(m: Machine): number {
  const t = procTable(m);
  return (t.find((p) => p.cmd.startsWith('nginx: worker')) ?? t.find((p) => p.cmd.startsWith('nginx: master')))?.pid ?? 1101;
}

function appendLog(m: Machine, file: string, line: string): void {
  try {
    if (!m.fs.exists('/var/log/nginx')) return;
    m.fs.appendLog(file, line, ROOT);
  } catch { /* the student removed /var/log/nginx: nginx would just not log */ }
}

// ---------- the request ----------

interface ListenCand { server: NginxServer; ssl: boolean; def: boolean }
/** After a rewrite phase: a response, or the URI to go on with (`research`: find the location again). */
type Step = { resp: HttpResp } | { uri: string; args: string; research: boolean };
const rwOf = (b: { rw?: NginxRw[]; ret?: { code: number; text?: string } } | null): NginxRw[] | undefined =>
  b?.rw ?? (b?.ret ? [{ ret: b.ret }] : undefined); // states saved before Task 12 only have `ret`

class Exchange {
  private conn: number;
  private pid: number;
  private www: Cred;
  private changes = 11;
  private inErrorPage = false;
  /** Upstream URL for the error log `upstream:` field. */
  private upstream: string | null = null;
  readonly origUri: string;
  readonly origArgs: string;

  constructor(private m: Machine, private req: HttpReq, private srv: NginxServer, private dial: Dial, private hostHeader: string) {
    const n = (connCounter.get(m) ?? 0) + 1;
    connCounter.set(m, n);
    this.conn = n;
    this.pid = workerPid(m);
    this.www = credOf(m.fs, 'www-data');
    const q = req.path.indexOf('?');
    this.origUri = q < 0 ? req.path : req.path.slice(0, q);
    this.origArgs = q < 0 ? '' : req.path.slice(q + 1);
  }

  private get serverName(): string { return this.srv.serverNames[0] ?? ''; }

  log(level: 'error' | 'crit', msg: string): void {
    const d = new Date(this.m.now());
    const ts = `${d.getUTCFullYear()}/${p2(d.getUTCMonth() + 1)}/${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}`;
    const up = this.upstream ? `, upstream: "${this.upstream}"` : '';
    const ref = this.req.headers.Referer ? `, referrer: "${this.req.headers.Referer}"` : '';
    appendLog(this.m, '/var/log/nginx/error.log',
      `${ts} [${level}] ${this.pid}#${this.pid}: *${this.conn} ${msg}, client: ${this.req.client}, server: ${this.serverName}, request: "${this.req.method} ${this.req.path} HTTP/1.1"${up}, host: "${this.hostHeader}"${ref}\n`);
  }

  accessLog(r: HttpResp): void {
    const d = new Date(this.m.now());
    const ts = `${p2(d.getUTCDate())}/${MON[d.getUTCMonth()]}/${d.getUTCFullYear()}:${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} +0000`;
    const bytes = this.req.method === 'HEAD' ? 0 : utf8Len(r.body);
    const h = this.req.headers;
    appendLog(this.m, '/var/log/nginx/access.log',
      `${this.req.client} - - [${ts}] "${this.req.method} ${this.req.path} HTTP/1.1" ${r.status} ${bytes} "${h.Referer ?? '-'}" "${h['User-Agent'] ?? '-'}"\n`);
  }

  // ----- responses -----

  private base(status: number, type: string | null, body: string, extra: Record<string, string> = {}, lastModified?: number): HttpResp {
    const headers: Record<string, string> = { Server: NGINX_VER, Date: httpDate(this.m.now()) };
    if (type) headers['Content-Type'] = type;
    headers['Content-Length'] = String(utf8Len(body));
    if (lastModified !== undefined) headers['Last-Modified'] = httpDate(lastModified);
    if (extra.Location) headers.Location = extra.Location;
    headers.Connection = 'keep-alive';
    for (const [k, v] of Object.entries(extra)) if (k !== 'Location') headers[k] = v;
    return { status, headers, body, reason: NGINX_REASONS[status] ?? '' };
  }

  /** A redirect target made absolute like nginx does (absolute_redirect on, port_in_redirect on). */
  private absolute(loc: string): string {
    if (!loc.startsWith('/')) return loc;
    const defPort = this.req.scheme === 'https' ? 443 : 80;
    return `${this.req.scheme}://${this.req.host}${this.req.port === defPort ? '' : `:${this.req.port}`}${loc}`;
  }

  /** A special response (built-in page), after error_page. */
  private special(code: number, loc: NginxLocation | null, location?: string): HttpResp {
    if (code >= 300 && !this.inErrorPage) {
      const eps = loc ? loc.errorPages : this.srv.errorPages;
      const ep = eps?.find((e) => e.codes.includes(code));
      if (ep) return this.errorPage(ep, code);
    }
    const body = nginxPage(code);
    const extra: Record<string, string> = {};
    if (location !== undefined) extra.Location = this.absolute(location);
    return this.base(code, body || code >= 300 ? 'text/html' : null, body, extra);
  }

  private errorPage(ep: NginxErrorPage, code: number): HttpResp {
    this.inErrorPage = true;
    const uri = this.vars(ep.uri, [], this.origUri, this.origArgs);
    if (/^https?:\/\//.test(uri) || uri.startsWith('$scheme')) {
      const st = typeof ep.to === 'number' && [301, 302, 303, 307, 308].includes(ep.to) ? ep.to : 302;
      return this.special(st, null, uri);
    }
    if (this.req.method !== 'HEAD') this.req = { ...this.req, method: 'GET' };
    const r = uri.startsWith('@') ? this.named(uri) : this.run(uri.split('?')[0], uri.includes('?') ? uri.slice(uri.indexOf('?') + 1) : '');
    const status = ep.to === undefined ? code : ep.to === '' ? r.status : ep.to;
    return { ...r, status, reason: NGINX_REASONS[status] ?? '' };
  }

  // ----- variables -----

  private vars(s: string, caps: string[], uri: string, args: string): string {
    const v: Record<string, string> = {
      uri, document_uri: uri, args, query_string: args, is_args: args ? '?' : '',
      request_uri: this.req.path, host: this.req.host, http_host: this.hostHeader, scheme: this.req.scheme,
      server_name: this.serverName, server_port: String(this.req.port), remote_addr: this.req.client,
      request_method: this.req.method, document_root: this.srv.root ?? '', realpath_root: this.srv.root ?? '',
      server_protocol: 'HTTP/1.1', http_user_agent: this.req.headers['User-Agent'] ?? '',
    };
    return s.replace(/\$(\d|\{\w+\}|\w+)/g, (all, n: string) => {
      const k = n.replace(/^\{|\}$/g, '').toLowerCase();
      if (/^\d$/.test(k)) return caps[+k] ?? '';
      if (k.startsWith('arg_')) return new URLSearchParams(args).get(k.slice(4)) ?? '';
      return k in v ? v[k] : all;
    });
  }

  // ----- server and location -----

  serve(): HttpResp {
    const uri = normalize(this.origUri);
    if (uri === null) return this.special(400, null);
    // server rewrite phase
    const s = this.rewrite(rwOf(this.srv), uri, this.origArgs, null);
    if ('resp' in s) return s.resp;
    return this.run(s.uri, s.args);
  }

  /** Find the location, run its rewrite phase, generate content. Internal redirects come back here. */
  private run(uri: string, args: string): HttpResp {
    for (;;) {
      if (--this.changes <= 0) {
        this.log('error', `rewrite or internal redirection cycle while processing "${uri}"`);
        return this.special(500, null);
      }
      const found = this.findLocation(uri);
      if ('redirect' in found) return this.special(301, null, found.redirect + (args ? `?${args}` : ''));
      const loc = found.loc;
      const step = this.rewrite(rwOf(loc), uri, args, loc);
      if ('resp' in step) return step.resp;
      if (step.research) { uri = step.uri; args = step.args; continue; }
      return this.content(loc, step.uri, step.args);
    }
  }

  private named(name: string): HttpResp {
    const loc = this.srv.locations.find((l) => l.match === name);
    if (!loc) {
      this.log('error', `could not find named location "${name}"`);
      return this.special(500, null);
    }
    const step = this.rewrite(rwOf(loc), this.origUri, this.origArgs, loc);
    if ('resp' in step) return step.resp;
    return this.content(loc, step.uri, step.args);
  }

  private findLocation(uri: string): { loc: NginxLocation | null } | { redirect: string } {
    const locs = this.srv.locations.filter((l) => !l.match.startsWith('@'));
    const exact = locs.find((l) => l.modifier === '=' && l.match === uri);
    if (exact) return { loc: exact };
    let best: NginxLocation | null = null;
    for (const l of locs) {
      if ((l.modifier === '' || l.modifier === '^~') && uri.startsWith(l.match) && (!best || l.match.length > best.match.length)) best = l;
    }
    // a prefix location ending in "/" with proxy_pass: the URI without the slash gets a 301
    // (auto_redirect, decided in the static location tree, before any regex)
    const auto = locs.find((l) => (l.modifier === '' || l.modifier === '^~') && l.proxyPass && l.match === `${uri}/`);
    if (auto) return { redirect: auto.match };
    if (!best || best.modifier !== '^~') {
      for (const l of locs) {
        if (l.modifier !== '~' && l.modifier !== '~*') continue;
        const re = toRegExp(l.match, l.modifier === '~*');
        if (re?.test(uri)) return { loc: l };
      }
    }
    return { loc: best };
  }

  /** The rewrite phase of one block (server, or the location found: `loc`). */
  private rewrite(rw: NginxRw[] | undefined, uri: string, args: string, loc: NginxLocation | null): Step {
    let changed = false;
    for (const d of rw ?? []) {
      if ('ret' in d) return { resp: this.ret(d.ret, uri, args, loc) };
      const re = toRegExp(d.re, false);
      const mm = re?.exec(uri);
      if (!mm) continue;
      let repl = this.vars(d.repl, [...mm], uri, args);
      const keepArgs = !repl.endsWith('?');
      if (!keepArgs) repl = repl.slice(0, -1);
      if (/^(https?:)?\/\//.test(repl) || d.flag === 'redirect' || d.flag === 'permanent') {
        const target = repl + (keepArgs && args ? `${repl.includes('?') ? '&' : '?'}${args}` : '');
        return { resp: this.special(d.flag === 'permanent' ? 301 : 302, loc, target) };
      }
      const q = repl.indexOf('?');
      if (q >= 0) { args = repl.slice(q + 1) + (keepArgs && args ? `&${args}` : ''); repl = repl.slice(0, q); }
      else if (!keepArgs) args = '';
      uri = repl;
      changed = true;
      if (d.flag === 'break') return { uri, args, research: false };
      if (d.flag === 'last') break;
    }
    return { uri, args, research: changed && loc !== null };
  }

  private ret(r: { code: number; text?: string }, uri: string, args: string, loc: NginxLocation | null): HttpResp {
    if (r.code === 444) return { status: 444, headers: {}, body: '', reason: '' }; // close the connection, no response
    const text = r.text === undefined ? undefined : this.vars(r.text, [], uri, args);
    if ([301, 302, 303, 307, 308].includes(r.code)) return this.special(r.code, loc, text);
    if (text === undefined) return this.special(r.code, loc);
    const type = loc?.defaultType ?? this.srv.defaultType ?? 'text/plain';
    return this.base(r.code, type, text);
  }

  // ----- content phase -----

  private content(loc: NginxLocation | null, uri: string, args: string): HttpResp {
    if (loc?.proxyPass) return this.proxy(loc, uri, args);
    const tf = loc ? loc.tryFiles : this.srv.tryFiles;
    if (tf?.length) {
      for (const raw of tf.slice(0, -1)) {
        let name = raw;
        const testDir = name.endsWith('/') && name.length > 1;
        if (testDir) name = name.slice(0, -1);
        let value = this.vars(name, [], uri, args);
        let vargs = args;
        const q = value.indexOf('?');
        if (q >= 0) { vargs = value.slice(q + 1); value = value.slice(0, q); }
        const path = this.mapPath(loc, value);
        let node;
        try { node = this.m.fs.stat(path, this.www); } catch (e) {
          if (e instanceof FsError && e.code === 'EACCES') this.log('crit', `stat() "${path}" failed (13: Permission denied)`);
          continue;
        }
        if ((node.kind === 'dir') !== testDir) continue;
        return this.staticOrIndex(loc, value, vargs);
      }
      const last = tf[tf.length - 1];
      if (/^=\d+$/.test(last)) return this.special(+last.slice(1), loc);
      if (last.startsWith('@')) return this.named(last);
      const target = this.vars(last, [], uri, args);
      const q = target.indexOf('?');
      return this.run(q < 0 ? target : target.slice(0, q), q < 0 ? args : target.slice(q + 1));
    }
    return this.staticOrIndex(loc, uri, args);
  }

  private mapPath(loc: NginxLocation | null, uri: string): string {
    if (loc?.alias !== undefined && loc.modifier !== '~' && loc.modifier !== '~*' && uri.startsWith(loc.match)) return loc.alias + uri.slice(loc.match.length);
    if (loc?.alias !== undefined) return loc.alias;
    return (loc?.root ?? this.srv.root ?? '/usr/share/nginx/html') + uri;
  }

  private staticOrIndex(loc: NginxLocation | null, uri: string, args: string): HttpResp {
    if (uri.endsWith('/')) return this.directory(loc, uri, args);
    if (!['GET', 'HEAD', 'POST'].includes(this.req.method)) return this.special(405, loc);
    const path = this.mapPath(loc, uri);
    let node;
    try {
      node = this.m.fs.stat(path, this.www);
      if (node.kind === 'file' && !this.m.fs.can(node, this.www, 'r')) throw new FsError('EACCES', path);
    } catch (e) {
      if (!(e instanceof FsError)) throw e;
      if (e.code === 'EACCES') { this.log('error', `open() "${path}" failed (13: Permission denied)`); return this.special(403, loc); }
      if (e.code === 'ELOOP') { this.log('error', `open() "${path}" failed (40: Too many levels of symbolic links)`); return this.special(403, loc); }
      this.log('error', `open() "${path}" failed (${e.code === 'ENOTDIR' ? '20: Not a directory' : '2: No such file or directory'})`);
      return this.special(404, loc);
    }
    if (node.kind === 'dir') return this.special(301, loc, `${uri}/${args ? `?${args}` : ''}`);
    if (node.kind !== 'file') return this.special(404, loc);
    if (this.req.method === 'POST') return this.special(405, loc);
    const size = utf8Len(node.data);
    const etag = `"${Math.floor(node.mtime / 1000).toString(16)}-${size.toString(16)}"`;
    return this.base(200, mimeOf(this.m, uri, loc?.defaultType ?? this.srv.defaultType), node.data, { ETag: etag, 'Accept-Ranges': 'bytes' }, node.mtime);
  }

  private directory(loc: NginxLocation | null, uri: string, args: string): HttpResp {
    const dirPath = this.mapPath(loc, uri);
    let dirTested = false;
    for (const name of loc?.index ?? this.srv.index) {
      if (name.includes('$')) continue;
      const path = name.startsWith('/') ? this.mapPath(loc, name) : dirPath + name;
      try {
        const n = this.m.fs.stat(path, this.www);
        if (n.kind === 'dir') continue;
        return this.run(name.startsWith('/') ? name : uri + name, args);
      } catch (e) {
        if (!(e instanceof FsError)) throw e;
        if (e.code === 'EACCES') { this.log('error', `"${path}" is forbidden (13: Permission denied)`); return this.special(403, loc); }
        if (e.code === 'ENOTDIR') { this.log('error', `"${path}" is not found (20: Not a directory)`); return this.special(404, loc); }
        if (!dirTested) {
          dirTested = true;
          try { this.m.fs.stat(dirPath, this.www); } catch (d) {
            if (d instanceof FsError && d.code !== 'EACCES') { this.log('error', `"${dirPath.replace(/\/+$/, '') || '/'}" is not found (2: No such file or directory)`); return this.special(404, loc); }
          }
        }
      }
    }
    if (loc?.autoindex ?? this.srv.autoindex) return this.autoindex(loc, uri, dirPath);
    let exists = true;
    try { this.m.fs.stat(dirPath, this.www); } catch { exists = false; }
    if (!exists && !dirTested) {
      this.log('error', `"${dirPath.replace(/\/+$/, '') || '/'}" is not found (2: No such file or directory)`);
      return this.special(404, loc);
    }
    this.log('error', `directory index of "${dirPath}" is forbidden`);
    return this.special(403, loc);
  }

  private autoindex(loc: NginxLocation | null, uri: string, dirPath: string): HttpResp {
    let names: string[];
    try { names = this.m.fs.readdir(dirPath, this.www); } catch (e) {
      const code = e instanceof FsError ? e.code : 'ENOENT';
      this.log('error', `opendir() "${dirPath}" failed (${code === 'EACCES' ? '13: Permission denied' : '2: No such file or directory'})`);
      return this.special(code === 'EACCES' ? 403 : 404, loc);
    }
    const rows: { name: string; dir: boolean; mtime: number; size: number }[] = [];
    for (const n of names) {
      if (n.startsWith('.')) continue;
      try {
        const node = this.m.fs.stat(dirPath + n, ROOT);
        rows.push({ name: n, dir: node.kind === 'dir', mtime: node.mtime, size: node.kind === 'file' ? utf8Len(node.data) : 0 });
      } catch { /* dangling link: nginx skips it */ }
    }
    rows.sort((a, b) => (a.dir === b.dir ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.dir ? -1 : 1));
    const title = `Index of ${uri}`;
    let body = `<html>${CRLF}<head><title>${title}</title></head>${CRLF}<body>${CRLF}<h1>${title}</h1><hr><pre><a href="../">../</a>${CRLF}`;
    for (const r of rows) {
      const shown = r.name + (r.dir ? '/' : '');
      const len = [...shown].length;
      const label = len > 50 ? `${[...shown].slice(0, 47).join('')}..&gt;` : shown;
      const d = new Date(r.mtime);
      const date = `${p2(d.getUTCDate())}-${MON[d.getUTCMonth()]}-${d.getUTCFullYear()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`;
      body += `<a href="${encodeURI(shown)}">${label}</a>${' '.repeat(Math.max(0, 50 - Math.min(len, 50)))} ${date} ${r.dir ? '                  -' : String(r.size).padStart(19)}${CRLF}`;
    }
    body += `</pre><hr></body>${CRLF}</html>${CRLF}`;
    return this.base(200, 'text/html', body);
  }

  // ----- proxy_pass -----

  private proxy(loc: NginxLocation, uri: string, args: string): HttpResp {
    const url = loc.proxyPass!;
    const mm = /^(https?):\/\/([^/]*)(\/.*)?$/i.exec(url);
    if (!mm) return this.special(500, loc);
    const scheme = mm[1].toLowerCase();
    const hostport = mm[2];
    const uriPart = mm[3];
    let sent = uri + (args ? `?${args}` : '');
    if (uriPart !== undefined && loc.modifier !== '~' && loc.modifier !== '~*') sent = uriPart + uri.slice(Math.min(loc.match.length, uri.length)) + (args ? `?${args}` : '');
    else if (uriPart === undefined && uri === normalize(this.origUri) && args === this.origArgs) sent = this.req.path;
    const ups = this.m.s.nginxLoaded?.upstreams ?? {};
    const hp = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(hostport);
    const host = hp?.[1] ?? hostport;
    const peers: string[] = host.toLowerCase() in ups && !hp?.[2]
      ? ups[host.toLowerCase()]
      : [`${host}:${hp?.[2] ?? (scheme === 'https' ? '443' : '80')}`];
    const addrs: { ip: string; port: number; unix?: string }[] = [];
    for (const p of peers) {
      if (p.startsWith('unix:')) { addrs.push({ ip: '', port: 0, unix: p.slice(5) }); continue; }
      const x = /^(\[[^\]]*\]|[^:]*)(?::(\d+))?$/.exec(p);
      const h = (x?.[1] ?? p).replace(/^\[|\]$/g, '');
      const port = x?.[2] ? +x[2] : 80;
      for (const ip of resolveForNginx(this.m, h)) addrs.push({ ip, port });
    }
    const headers: Record<string, string> = { Host: hostport, Connection: 'close' };
    for (const [k, v] of Object.entries(this.req.headers)) if (k !== 'Host' && k !== 'Connection') headers[k] = v;
    let lastWhy: 'refused' | 'noreply' | 'timeout' = 'refused';
    for (const a of addrs) {
      const shown = a.unix ? `unix:${a.unix}` : `${a.ip.includes(':') ? `[${a.ip}]` : a.ip}:${a.port}`;
      this.upstream = `${scheme}://${shown}${sent}`;
      if (a.unix) {
        this.log('error', `connect() to unix:${a.unix} failed (2: No such file or directory) while connecting to upstream`);
        lastWhy = 'refused';
        continue;
      }
      const r = this.dial(a.ip, a.port, { method: this.req.method, scheme: scheme as 'http' | 'https', host: hostport, port: a.port, path: sent, headers, body: this.req.body, client: '127.0.0.1' });
      if (r.ok) {
        this.upstream = null;
        const h: Record<string, string> = { Server: NGINX_VER, Date: httpDate(this.m.now()) };
        const from = r.resp.headers;
        const get = (k: string) => Object.entries(from).find(([n]) => n.toLowerCase() === k.toLowerCase())?.[1];
        if (get('Content-Type')) h['Content-Type'] = get('Content-Type')!;
        h['Content-Length'] = get('Content-Length') ?? String(utf8Len(r.resp.body));
        h.Connection = 'keep-alive';
        const skip = new Set(['server', 'date', 'content-type', 'content-length', 'connection', 'keep-alive', 'transfer-encoding', 'x-accel-redirect', 'x-pad']);
        for (const [k, v] of Object.entries(from)) if (!skip.has(k.toLowerCase())) h[k] = v;
        return { status: r.resp.status, headers: h, body: r.resp.body, reason: r.resp.reason };
      }
      lastWhy = r.why;
      if (r.why === 'refused') this.log('error', 'connect() failed (111: Connection refused) while connecting to upstream');
      else if (r.why === 'timeout') this.log('error', 'upstream timed out (110: Connection timed out) while connecting to upstream');
      else this.log('error', 'upstream prematurely closed connection while reading response header from upstream');
    }
    if (!addrs.length) this.log('error', `no live upstreams while connecting to upstream`);
    const code = lastWhy === 'timeout' ? 504 : 502;
    const resp = this.special(code, loc);
    this.upstream = null;
    return resp;
  }
}

// ---------- helpers ----------

/** nginx's URI normalisation: decode %XX, merge slashes, resolve . and .. (null = 400). */
function normalize(uri: string): string | null {
  let u = uri;
  try { u = decodeURIComponent(uri); } catch { /* keep as sent */ }
  if (!u.startsWith('/')) return null;
  const out: string[] = [];
  const parts = u.split('/');
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i];
    if (p === '.' ) { if (i === parts.length - 1) out.push(''); continue; }
    if (p === '..') { if (!out.length) return null; out.pop(); if (i === parts.length - 1) out.push(''); continue; }
    if (p === '' && i !== parts.length - 1) continue;
    out.push(p);
  }
  return '/' + out.join('/');
}

/** PCRE (as written in nginx.conf) to a JS RegExp; null when JS cannot compile it. */
function toRegExp(src: string, ci: boolean): RegExp | null {
  try { return new RegExp(src.replace(/\(\?P</g, '(?<'), ci ? 'i' : ''); } catch { return null; }
}

/** Addresses nginx resolves a proxy_pass/upstream host to (/etc/hosts, in file order; IPs as they are). */
export function resolveForNginx(m: Machine, host: string): string[] {
  if (/^[\d.]+$/.test(host) || host.includes(':')) return [host];
  const out: string[] = [];
  try {
    for (const line of m.fs.readFile('/etc/hosts', ROOT).split('\n')) {
      const f = line.replace(/#.*/, '').trim().split(/\s+/);
      if (f.length > 1 && f.slice(1).some((n) => n.toLowerCase() === host.toLowerCase()) && !out.includes(f[0])) out.push(f[0]);
    }
  } catch { /* no /etc/hosts */ }
  if (!out.length && host.toLowerCase() === 'localhost') out.push('127.0.0.1');
  return out;
}

const FALLBACK_TYPES: Record<string, string> = { html: 'text/html', htm: 'text/html', css: 'text/css', js: 'application/javascript', json: 'application/json', txt: 'text/plain', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', svg: 'image/svg+xml', ico: 'image/x-icon', webp: 'image/webp', xml: 'text/xml', pdf: 'application/pdf', woff: 'font/woff', woff2: 'font/woff2' };

/** Content-Type from /etc/nginx/mime.types (by extension), else default_type. */
function mimeOf(m: Machine, uri: string, defaultType?: string): string {
  const base = uri.slice(uri.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
  const def = defaultType ?? 'application/octet-stream';
  if (!ext) return def;
  try {
    const text = m.fs.readFile('/etc/nginx/mime.types', ROOT);
    for (const line of text.split('\n')) {
      const f = line.replace(/;.*$/, '').trim().split(/\s+/);
      if (f.length > 1 && f.slice(1).includes(ext)) return f[0];
    }
    return def;
  } catch {
    return FALLBACK_TYPES[ext] ?? def;
  }
}

// ---------- entry ----------

/** Servers able to take a connection to ip:port, best address match first (specific address beats wildcard). */
function candidates(servers: NginxServer[], ip: string, port: number): ListenCand[] {
  const specific: ListenCand[] = [];
  const v4: ListenCand[] = [];
  const v6: ListenCand[] = [];
  for (const s of servers) {
    for (const l of s.listen) {
      if (l.port !== port) continue;
      const host = l.addr.slice(0, l.addr.lastIndexOf(':')).replace(/^\[|\]$/g, '');
      const c = { server: s, ssl: l.ssl, def: l.defaultServer };
      if (host === ip) specific.push(c);
      else if (host === '0.0.0.0' || host === '*') v4.push(c);
      else if (host === '::') v6.push(c);
    }
  }
  return specific.length ? specific : v4.length ? v4 : v6;
}

/** Whether nginx (as loaded) accepts connections on ip:port. */
export function nginxAccepts(servers: NginxServer[], ip: string, port: number): { ssl: boolean } | null {
  const c = candidates(servers, ip, port);
  if (!c.length) return null;
  return { ssl: (c.find((x) => x.def) ?? c[0]).ssl };
}

/** Pick the virtual server for a Host header, like ngx_http_find_virtual_server. */
export function pickServer(servers: NginxServer[], ip: string, port: number, host: string): NginxServer | null {
  const c = candidates(servers, ip, port);
  if (!c.length) return null;
  const list = [...new Set(c.map((x) => x.server))];
  const h = host.toLowerCase().replace(/\.$/, '');
  const exact = list.find((s) => s.serverNames.includes(h));
  if (exact) return exact;
  let best: { s: NginxServer; len: number } | null = null;
  for (const s of list) for (const n of s.serverNames) {
    let ok = false;
    if (n.startsWith('*.')) ok = h.endsWith(n.slice(1));
    else if (n.startsWith('.')) ok = h === n.slice(1) || h.endsWith(n);
    if (ok && (!best || n.length > best.len)) best = { s, len: n.length };
  }
  if (best) return best.s;
  for (const s of list) for (const n of s.serverNames) {
    if (n.endsWith('.*') && h.startsWith(n.slice(0, -1)) && (!best || n.length > best.len)) best = { s, len: n.length };
  }
  if (best) return best.s;
  for (const s of list) for (const n of s.serverNames) {
    if (n.startsWith('~') && toRegExp(n.slice(1), true)?.test(h)) return s;
  }
  return (c.find((x) => x.def) ?? c[0]).server;
}

/**
 * Serve one request with the running nginx. `ip`/`port` is where the client connected, `hostHeader`
 * the Host header as sent (port included). Writes the access log (and error log lines).
 */
export function serveNginx(m: Machine, servers: NginxServer[], req: HttpReq, ip: string, hostHeader: string, dial: Dial): HttpResp {
  const srv = pickServer(servers, ip, req.port, hostHeader.replace(/:\d+$/, ''))!;
  const ex = new Exchange(m, req, srv, dial, hostHeader);
  const acc = nginxAccepts(servers, ip, req.port);
  let resp: HttpResp;
  if (acc?.ssl && req.scheme === 'http') {
    resp = { status: 400, reason: 'Bad Request', headers: { Server: NGINX_VER, Date: httpDate(m.now()), 'Content-Type': 'text/html', 'Content-Length': String(utf8Len(PLAIN_HTTP_TO_HTTPS)), Connection: 'close' }, body: PLAIN_HTTP_TO_HTTPS };
  } else resp = ex.serve();
  ex.accessLog(resp);
  return resp;
}
