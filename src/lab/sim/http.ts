// HTTP inside the lab (Task 12): name resolution, who answers on a port (the running nginx, or a
// registered responder for pm2 apps/containers), and the few external sites the lab knows.
// ufw never applies: every request here starts on the server itself (localhost or its own public IP).
import type { Machine } from '../core/machine';
import { nginxSites } from './nginx-conf';
import { serveNginx, nginxAccepts, resolveForNginx, NGINX_REASONS } from './nginx-serve';
import type { HttpReq, HttpResp, Dial } from './nginx-serve';
import { externalSite } from './http-sites';
import { syncNginxListeners } from '../commands/nginx';
import { syncDockerListeners } from '../commands/docker-state';

export type { HttpReq, HttpResp } from './nginx-serve';
export const SERVER_IP = '203.0.113.10';
export const USER_AGENT = 'curl/8.5.0';

/** Answers HTTP for a listener owner (`m.s.listeners[].owner`), e.g. a pm2 app or a container. null = not HTTP. */
export type Responder = (req: HttpReq, m: Machine) => HttpResp | null;
const responders = new Map<string, Responder>();
/**
 * Plug in the HTTP answer for a listener owner. Lookup tries the exact owner, then the part before the
 * first `:` (`pm2:api` → `pm2`). Returns a function that removes it (tests).
 */
export function registerResponder(owner: string, fn: Responder): () => void {
  const prev = responders.get(owner);
  responders.set(owner, fn);
  return () => { if (prev) responders.set(owner, prev); else responders.delete(owner); };
}
function responderFor(owner: string): Responder | undefined {
  return responders.get(owner) ?? responders.get(owner.split(':')[0]);
}

export interface Url { scheme: 'http' | 'https'; host: string; port: number; path: string; explicitPort: boolean }

/** curl's URL handling: no scheme = http, host lowercased, `/` when there is no path. null = malformed. */
export function parseUrl(raw: string): Url | null {
  const m = /^(?:([a-zA-Z][a-zA-Z0-9+.-]*):\/\/)?(?:[^@/?#]*@)?(\[[^\]]*\]|[^:/?#]*)(?::(\d*))?([^#]*)/.exec(raw);
  if (!m) return null;
  const scheme = (m[1] ?? 'http').toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') return null;
  const host = m[2].toLowerCase();
  if (!host) return null;
  let path = m[4] || '/';
  if (path.startsWith('?')) path = '/' + path;
  const port = m[3] ? +m[3] : scheme === 'https' ? 443 : 80;
  return { scheme, host, port, path, explicitPort: !!m[3] };
}

export const urlString = (u: Url): string => {
  const def = u.scheme === 'https' ? 443 : 80;
  return `${u.scheme}://${u.host}${u.explicitPort && u.port !== def ? `:${u.port}` : ''}${u.path}`;
};

export type Resolved =
  | { kind: 'local'; ip: string }
  | { kind: 'external'; ip: string }
  | { kind: 'none'; why: 'resolve' | 'nointernet' | 'unavailable' };

const isLocalIp = (ip: string) => /^127\./.test(ip) || ip === '::1' || ip === SERVER_IP || ip === '0.0.0.0';

/** Where a host name points, as seen from inside the server. */
export function resolveHost(m: Machine, host: string): Resolved {
  const h = host.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':')) {
    if (isLocalIp(h)) return { kind: 'local', ip: h };
    return { kind: 'external', ip: h };
  }
  if (h === 'localhost' || h.endsWith('.localhost')) return { kind: 'local', ip: '127.0.0.1' };
  const fromHosts = resolveForNginx(m, h);
  if (fromHosts.length) {
    const v4 = fromHosts.find((ip) => !ip.includes(':')) ?? fromHosts[0];
    return isLocalIp(v4) ? { kind: 'local', ip: v4 } : { kind: 'external', ip: v4 };
  }
  const site = externalSite(h);
  if (site === 'unavailable') return { kind: 'none', why: 'unavailable' };
  if (site) return { kind: 'external', ip: site.ip };
  // the student's own domains (server_name of the running config) point at this server
  for (const s of nginxSites(m)) if (s.serverNames.includes(h)) return { kind: 'local', ip: SERVER_IP };
  // single-label names (app, backend) are not in DNS; other names would need the internet
  return { kind: 'none', why: h.includes('.') ? 'nointernet' : 'resolve' };
}

export interface ReqOpts { method?: string; headers?: Record<string, string>; body?: string; insecure?: boolean }
export type RequestOk = HttpResp & { via: 'nginx' | 'direct'; reason: string; ip: string; url: Url };
export type RequestErr = {
  error: 'refused' | 'resolve' | 'nointernet' | 'unavailable' | 'tls' | 'noreply' | 'http09' | 'timeout';
  /** curl's message (without `curl: (N) `). */
  text: string;
  /** curl's exit code for it. */
  code: number;
  /** Printed first, as a dim `[lab]` line. */
  note?: string;
  ip?: string;
  url?: Url;
};
export type RequestResult = RequestOk | RequestErr;

const NO_INTERNET = 'this lab has no internet access beyond a few known sites';

/** Connect to a local ip:port and get the HTTP answer (nginx or a responder). */
function local(m: Machine, ip: string, req: HttpReq, depth: number, insecure = true): { ok: true; resp: HttpResp; via: 'nginx' | 'direct' } | { ok: false; why: 'refused' | 'noreply' | 'http09' | 'tls' | 'tlsname' } {
  syncNginxListeners(m);
  syncDockerListeners(m);
  const owners = m.s.listeners.filter((l) => l.port === req.port).map((l) => l.owner);
  if (!owners.length) return { ok: false, why: 'refused' };
  const owner = owners[0];
  if (owner === 'nginx') {
    const servers = nginxSites(m);
    const acc = nginxAccepts(servers, ip, req.port);
    if (!acc) return { ok: false, why: 'refused' };
    if (req.scheme === 'https' && !acc.ssl) return { ok: false, why: 'tls' };
    // the certificate is for the site's domain, not for localhost or an IP
    if (req.scheme === 'https' && !insecure && !servers.some((s) => s.serverNames.includes(req.host))) return { ok: false, why: 'tlsname' };
    if (depth > 4) return { ok: false, why: 'noreply' };
    const hostHeader = req.headers.Host ?? req.host;
    const dial: Dial = (pip, pport, preq) => {
      if (!isLocalIp(pip)) return { ok: false, why: 'timeout' };
      const r = local(m, pip, { ...preq, port: pport }, depth + 1);
      return r.ok ? { ok: true, resp: r.resp } : { ok: false, why: r.why === 'refused' ? 'refused' : 'noreply' };
    };
    const resp = serveNginx(m, servers, req, ip, hostHeader, dial);
    if (resp.status === 444) return { ok: false, why: 'noreply' };
    return { ok: true, resp, via: 'nginx' };
  }
  if (owner === 'sshd') return { ok: false, why: 'http09' };
  const fn = responderFor(owner);
  const resp = fn?.(req, m) ?? null;
  if (!resp) return { ok: false, why: 'noreply' };
  if (req.scheme === 'https') return { ok: false, why: 'tls' };
  return { ok: true, resp: { ...resp, reason: resp.reason ?? NGINX_REASONS[resp.status] ?? '' }, via: 'direct' };
}

/**
 * One HTTP request made from inside the server (curl, wget). Does not emit events; callers do.
 * Local hosts go to whatever listens on the port; known external sites answer from a table.
 */
export function request(m: Machine, url: string, o: ReqOpts = {}): RequestResult {
  const u = parseUrl(url);
  if (!u) return { error: 'resolve', code: 3, text: 'URL using bad/illegal format or missing URL' };
  const r = resolveHost(m, u.host);
  if (r.kind === 'none') {
    if (r.why === 'unavailable') return { error: 'unavailable', code: 6, text: '', note: `${u.host} is not available in this lab yet`, url: u };
    return { error: r.why, code: 6, text: `Could not resolve host: ${u.host}`, note: r.why === 'nointernet' ? NO_INTERNET : undefined, url: u };
  }
  const method = o.method ?? 'GET';
  const headers: Record<string, string> = {
    Host: u.explicitPort && u.port !== (u.scheme === 'https' ? 443 : 80) ? `${u.host}:${u.port}` : u.host, 'User-Agent': USER_AGENT, Accept: '*/*', ...(o.headers ?? {}),
  };
  const req: HttpReq = { method, scheme: u.scheme, host: (headers.Host ?? u.host).replace(/:\d+$/, ''), port: u.port, path: u.path, headers, body: o.body, client: r.ip === SERVER_IP ? SERVER_IP : '127.0.0.1' };
  const fail = (error: RequestErr['error'], code: number, text: string): RequestErr => ({ error, code, text, ip: r.ip, url: u });
  if (r.kind === 'external') {
    const site = externalSite(u.host);
    if (!site || site === 'unavailable') return { ...fail('timeout', 28, `Failed to connect to ${u.host} port ${u.port} after 0 ms: Couldn't connect to server`), note: NO_INTERNET };
    const resp = site.answer(req, m);
    return { ...resp, reason: resp.reason ?? NGINX_REASONS[resp.status] ?? '', via: 'direct', ip: r.ip, url: u };
  }
  const got = local(m, r.ip, req, 0, !!o.insecure);
  if (!got.ok) {
    switch (got.why) {
      case 'refused': return fail('refused', 7, `Failed to connect to ${u.host} port ${u.port} after 0 ms: Couldn't connect to server`);
      case 'http09': return fail('http09', 1, 'Received HTTP/0.9 when not allowed');
      case 'tls': return fail('tls', 35, 'OpenSSL/3.0.13: error:0A00010B:SSL routines::wrong version number');
      case 'tlsname': return fail('tls', 60, `SSL: no alternative certificate subject name matches target host name '${u.host}'\nMore details here: https://curl.se/docs/sslcerts.html\n\ncurl failed to verify the legitimacy of the server and therefore could not\nestablish a secure connection to it. To learn more about this situation and\nhow to fix it, please visit the web page mentioned above.`);
      default: return fail('noreply', 52, 'Empty reply from server');
    }
  }
  return { ...got.resp, reason: got.resp.reason ?? '', via: got.via, ip: r.ip, url: u };
}

/** The text that marks nginx's own welcome page. */
export const DEFAULT_PAGE = 'Welcome to nginx!';
/** Characters of the response body kept per event: 500 events must stay far below the 1 MB state limit. */
export const HTTP_BODY_MAX = 200;

/** Record the request for the guide panel (body prefix only; whether it was the default page is decided here). */
export function emitHttp(m: Machine, url: string, status: number, via: 'nginx' | 'direct', body: string): void {
  m.emit({ t: 'http', url, status, via, body: body.slice(0, HTTP_BODY_MAX), defaultPage: body.includes(DEFAULT_PAGE), at: m.now() });
}
