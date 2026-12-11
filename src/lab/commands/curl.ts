// curl 8.5.0 and wget 1.21.4 on top of sim/http.ts, plus the lab handlers for the install scripts they
// download (NodeSource setup_N.x, get.docker.com).
import type { Ctx } from '../types';
import { FsError } from '../types';
import { register } from '../shell/registry';
import '../sim/install-scripts';
import { deviceOf, readFileForCtx, strerror } from '../core/devices';
import { request, emitHttp, parseUrl, urlString } from '../sim/http';
import type { RequestResult, RequestOk, Url } from '../sim/http';
import { strftime } from './system';
import { abs } from './util';

const TRY = "curl: try 'curl --help' or 'curl --manual' for more information\n";
const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s).length;

/** -o / -O / -O file: device files behave like the shell's redirects (/dev/null discards). */
function writeOutput(ctx: Ctx, full: string, data: string): void {
  switch (deviceOf(full)) {
    case 'null': case 'zero': case 'random': return;
    case 'stderr': ctx.err(data); return;
    case 'stdout': case 'tty': case 'stdin': ctx.out(data); return;
    default: ctx.m.fs.writeFile(full, data, ctx.cred, { mode: 0o666 & ~ctx.umask });
  }
}

// ---------- curl ----------

interface CurlOpts {
  silent: boolean; showError: boolean; fail: boolean; follow: boolean; head: boolean; include: boolean; verbose: boolean;
  insecure: boolean; get: boolean; createDirs: boolean;
  method?: string; headers: Record<string, string>; data: string[]; userAgent?: string; writeOut?: string;
  urls: string[]; outputs: (string | { remote: true })[];
}

const FLAGS: Record<string, keyof CurlOpts> = {
  s: 'silent', S: 'showError', f: 'fail', L: 'follow', I: 'head', i: 'include', v: 'verbose', k: 'insecure', G: 'get',
};
const LONG_FLAGS: Record<string, keyof CurlOpts> = {
  silent: 'silent', 'show-error': 'showError', fail: 'fail', 'fail-with-body': 'fail', location: 'follow', head: 'head', include: 'include',
  verbose: 'verbose', insecure: 'insecure', get: 'get', 'create-dirs': 'createDirs',
};
/** Short options that take a value. */
const SHORT_VALUE = new Set(['o', 'X', 'H', 'd', 'A', 'e', 'u', 'm', 'w', 'F', 'T', 'b', 'c', 'r', 'x', 'E', 'K', 'Y', 'y', 'z', 'C', 'P', 'Q', 't']);
/** Real options with no visible effect here. */
const SHORT_IGNORED = new Set(['4', '6', '#', 'N', 'n', 'q']);
const LONG_VALUE = new Set(['output', 'request', 'header', 'data', 'data-raw', 'data-binary', 'data-ascii', 'data-urlencode', 'json', 'user-agent', 'referer', 'user',
  'max-time', 'connect-timeout', 'write-out', 'form', 'upload-file', 'cookie', 'cookie-jar', 'range', 'proxy', 'url', 'retry', 'retry-delay', 'retry-max-time',
  'cacert', 'cert', 'key', 'resolve', 'connect-to', 'interface', 'limit-rate', 'max-redirs', 'proto', 'proto-redir', 'tlsv1.2', 'oauth2-bearer']);
const LONG_IGNORED = new Set(['compressed', 'http1.1', 'http1.0', 'http2', 'ipv4', 'ipv6', 'no-progress-meter', 'progress-bar', 'no-buffer', 'globoff', 'remote-header-name', 'tlsv1.2', 'tlsv1.3', 'ssl-reqd', 'path-as-is', 'no-keepalive', 'raw']);
/** Value options accepted with a `[lab]` note (real, not simulated). */
const NOTE_VALUE = new Set(['u', 'F', 'T', 'b', 'c', 'r', 'x', 'E', 'K', 'user', 'form', 'upload-file', 'cookie', 'cookie-jar', 'range', 'proxy', 'cacert', 'cert', 'key', 'resolve', 'connect-to', 'interface', 'limit-rate', 'oauth2-bearer']);

function parseCurl(ctx: Ctx, argv: string[]): CurlOpts | { exit: number } {
  const o: CurlOpts = {
    silent: false, showError: false, fail: false, follow: false, head: false, include: false, verbose: false, insecure: false, get: false, createDirs: false,
    headers: {}, data: [], urls: [], outputs: [],
  };
  let noProgress = false;
  const value = (name: string, v: string | undefined): string | { exit: number } => {
    if (v === undefined) { ctx.err(`curl: option ${name}: requires parameter\n${TRY}`); return { exit: 2 }; }
    return v;
  };
  const apply = (key: string, v: string, shown: string): { exit: number } | null => {
    switch (key) {
      case 'o': case 'output': o.outputs.push(v); return null;
      case 'X': case 'request': o.method = v; return null;
      case 'H': case 'header': {
        const i = v.indexOf(':');
        if (i > 0) {
          const name = v.slice(0, i).trim();
          const val = v.slice(i + 1).trim();
          for (const k of Object.keys(o.headers)) if (k.toLowerCase() === name.toLowerCase()) delete o.headers[k];
          if (val || v.slice(i + 1) !== '') o.headers[name] = val; else o.headers[name] = '\0remove';
        }
        return null;
      }
      case 'd': case 'data': case 'data-ascii': case 'data-binary': case 'data-raw': case 'data-urlencode': case 'json': {
        let d = v;
        if (v.startsWith('@') && key !== 'data-raw') {
          try { d = readFileForCtx(ctx, v.slice(1)); } catch (e) {
            if (!(e instanceof FsError)) throw e;
            ctx.err(`Warning: Couldn't read data from file "${v.slice(1)}", this makes an empty\nWarning: POST.\n`);
            d = '';
          }
          if (key !== 'data-binary') d = d.replace(/[\r\n]/g, '');
        }
        if (key === 'data-urlencode') {
          const eq = d.indexOf('=');
          d = eq < 0 ? encodeURIComponent(d) : `${d.slice(0, eq + 1)}${encodeURIComponent(d.slice(eq + 1))}`;
        }
        if (key === 'json') { o.headers['Content-Type'] ??= 'application/json'; o.headers.Accept ??= 'application/json'; }
        o.data.push(d);
        return null;
      }
      case 'A': case 'user-agent': o.userAgent = v; return null;
      case 'e': case 'referer': o.headers.Referer = v; return null;
      case 'w': case 'write-out': o.writeOut = v; return null;
      case 'url': o.urls.push(v); return null;
      default:
        if (NOTE_VALUE.has(key)) ctx.note(`option ${shown} is not simulated in this lab`);
        return null;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--') && a.length > 2) {
      const name = a.slice(2);
      const neg = name.startsWith('no-') ? name.slice(3) : null;
      if (LONG_FLAGS[name]) { (o as unknown as Record<string, boolean>)[LONG_FLAGS[name]] = true; continue; }
      if (neg && LONG_FLAGS[neg]) { (o as unknown as Record<string, boolean>)[LONG_FLAGS[neg]] = false; continue; }
      if (name === 'remote-name') { o.outputs.push({ remote: true }); continue; }
      if (name === 'no-progress-meter') { noProgress = true; continue; }
      if (name === 'help' || name === 'manual' || name === 'version') {
        if (name === 'version') {
          ctx.out('curl 8.5.0 (x86_64-pc-linux-gnu) libcurl/8.5.0 OpenSSL/3.0.13 zlib/1.3 brotli/1.1.0 zstd/1.5.5 libidn2/2.3.7 libpsl/0.21.2 (+libidn2/2.3.7) libssh/0.10.6/openssl/zlib nghttp2/1.59.0 librtmp/2.3 OpenLDAP/2.6.7\nRelease-Date: 2023-12-06, security patched: 8.5.0-2ubuntu10.6\nProtocols: dict file ftp ftps gopher gophers http https imap imaps ldap ldaps mqtt pop3 pop3s rtmp rtsp scp sftp smb smbs smtp smtps telnet tftp\nFeatures: alt-svc AsynchDNS brotli GSS-API HSTS HTTP2 HTTPS-proxy IDN IPv6 Kerberos Largefile libz NTLM PSL SPNEGO SSL threadsafe TLS-SRP UnixSockets zstd\n');
          return { exit: 0 };
        }
        ctx.note(`curl --${name} is not simulated in this lab; try man curl`);
        return { exit: 0 };
      }
      if (LONG_IGNORED.has(name)) continue;
      if (LONG_VALUE.has(name)) {
        const v = value(a, argv[++i]);
        if (typeof v !== 'string') return v;
        const r = apply(name, v, a);
        if (r) return r;
        continue;
      }
      ctx.err(`curl: option ${a}: is unknown\n${TRY}`);
      return { exit: 2 };
    }
    if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const c = a[j];
        if (FLAGS[c]) { (o as unknown as Record<string, boolean>)[FLAGS[c]] = true; continue; }
        if (c === 'O') { o.outputs.push({ remote: true }); continue; }
        if (SHORT_IGNORED.has(c)) continue;
        if (c === 'V') return parseCurl(ctx, ['--version']);
        if (c === 'h') { ctx.note('curl -h is not simulated in this lab; try man curl'); return { exit: 0 }; }
        if (SHORT_VALUE.has(c)) {
          const rest = a.slice(j + 1);
          const v = value(`-${c}`, rest !== '' ? rest : argv[++i]);
          if (typeof v !== 'string') return v;
          const r = apply(c, v, `-${c}`);
          if (r) return r;
          break;
        }
        ctx.err(`curl: option -${c}: is unknown\n${TRY}`);
        return { exit: 2 };
      }
      continue;
    }
    o.urls.push(a);
  }
  if (noProgress) (o as CurlOpts & { noProgress?: boolean }).noProgress = true;
  return o;
}

/** curl's max5data(): a size in at most 5 characters. */
function max5(n: number): string {
  const K = 1024, M = K * K;
  if (n < 100000) return String(n).padStart(5);
  if (n < 10000 * K) return `${Math.floor(n / K)}k`.padStart(5);
  if (n < 100 * M) return `${Math.floor(n / M)}.${Math.floor((n % M) / (M / 10))}M`.padStart(5);
  return `${Math.floor(n / M)}M`.padStart(5);
}
const METER_HEAD = '  % Total    % Received % Xferd  Average Speed   Time    Time     Time  Current\n                                 Dload  Upload   Total   Spent    Left  Speed\n';
/** The final progress-meter line (the transfer takes ~1 ms here). */
function meterLine(total: number, got: number, up: number): string {
  const pct = (a: number, b: number) => String(b > 0 ? Math.floor((a * 100) / b) : 0).padStart(3);
  const speed = max5(got * 1000);
  return `${pct(got, total)} ${max5(total)}  ${pct(got, Math.max(total, got))} ${max5(got)}  ${pct(up, up)} ${max5(up)}  ${speed}  ${max5(up * 1000)} --:--:-- --:--:-- --:--:-- ${speed}\n`;
}

const fmtHeaders = (r: RequestOk): string =>
  `HTTP/1.1 ${r.status}${r.reason ? ` ${r.reason}` : ''}\r\n${Object.entries(r.headers).map(([k, v]) => `${k}: ${v}\r\n`).join('')}\r\n`;

function writeOut(fmt: string, r: RequestResult | null, url: string, redirects: number, exit: number): string {
  const ok = r && !('error' in r) ? r : null;
  const vars: Record<string, string> = {
    http_code: String(ok?.status ?? 0).padStart(3, '0'), response_code: String(ok?.status ?? 0).padStart(3, '0'),
    url_effective: url, content_type: ok?.headers['Content-Type'] ?? '', size_download: String(ok ? bytes(ok.body) : 0),
    num_redirects: String(redirects), remote_ip: r && 'ip' in r ? r.ip ?? '' : '', remote_port: String(r && 'url' in r && r.url ? r.url.port : ''),
    time_total: '0.001234', time_connect: '0.000123', time_starttransfer: '0.001100', exitcode: String(exit),
    redirect_url: ok?.headers.Location ?? '', errormsg: r && 'error' in r ? r.text : '', scheme: (r && 'url' in r && r.url?.scheme.toUpperCase()) || '',
  };
  return fmt.replace(/%\{(\w+)\}/g, (all, k: string) => (k in vars ? vars[k] : all))
    .replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\r/g, '\r');
}

/** Where `Location` points from `base`. */
function resolveLocation(base: Url, loc: string): string {
  try { return new URL(loc, urlString(base)).toString(); } catch { return loc; }
}

register('curl', async (ctx) => {
  const args = ctx.argv.slice(1);
  if (!args.length) { ctx.err(TRY); return 2; }
  const p = parseCurl(ctx, args);
  if ('exit' in p) return p.exit;
  const o = p;
  if (!o.urls.length) { ctx.err(`curl: no URL specified!\n${TRY}`); return 2; }
  const showErr = !o.silent || o.showError;
  const noProgress = (o as CurlOpts & { noProgress?: boolean }).noProgress;
  let exit = 0;
  for (let n = 0; n < o.urls.length; n++) {
    const out = o.outputs[n];
    let target: string | null = null;
    if (out && typeof out === 'object') {
      const u = parseUrl(o.urls[n]);
      const name = u ? decodeURIComponent(u.path.split('?')[0].split('/').pop() ?? '') : '';
      if (!name) { ctx.err(`curl: Remote file name has no length!\n${TRY}`); exit = 23; continue; }
      target = name;
    } else if (typeof out === 'string' && out !== '-') target = out;
    const meter = !o.silent && !noProgress && (target !== null || !ctx.isatty);
    exit = await transfer(ctx, o, o.urls[n], target, meter, showErr);
    if (ctx.tty.interrupted()) return 130;
  }
  return exit;
}, { pkg: 'curl' });

async function transfer(ctx: Ctx, o: CurlOpts, first: string, target: string | null, meter: boolean, showErr: boolean): Promise<number> {
  let url = first;
  let method = o.method ?? (o.head ? 'HEAD' : o.data.length && !o.get ? 'POST' : 'GET');
  let body: string | undefined = o.data.length && !o.get ? o.data.join('&') : undefined;
  if (o.get && o.data.length) url += (url.includes('?') ? '&' : '?') + o.data.join('&');
  let redirects = 0;
  let wroteMeterHead = false;
  let outText = '';
  let last: RequestResult | null = null;
  const err = (s: string) => ctx.err(s);
  const v = (s: string) => { if (o.verbose) err(s); };
  const meterOut = (total: number, got: number, up: number) => {
    if (!meter) return;
    if (!wroteMeterHead) { err(METER_HEAD); wroteMeterHead = true; }
    err(meterLine(total, got, up));
  };
  const finish = (code: number, tail = ''): number => {
    if (target !== null && (code === 0 || outText !== '')) {
      const full = abs(ctx, target);
      try {
        if (o.createDirs) ctx.m.fs.mkdir(full.slice(0, full.lastIndexOf('/')) || '/', ctx.cred, { parents: true });
        writeOutput(ctx, full, outText);
      } catch (e) {
        if (!(e instanceof FsError)) throw e;
        if (!o.silent) err(`Warning: Failed to open the file ${target}: ${strerror(e.code)}\n`);
        if (showErr) err('curl: (23) Failure writing output to destination\n');
        return 23;
      }
    } else if (target === null && outText) ctx.out(outText);
    v(tail);
    if (o.writeOut !== undefined) ctx.out(writeOut(o.writeOut, last, url, redirects, code));
    return code;
  };
  for (;;) {
    const headers: Record<string, string> = {};
    if (o.userAgent !== undefined) headers['User-Agent'] = o.userAgent;
    if (body !== undefined) {
      headers['Content-Length'] = String(bytes(body));
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    for (const [k, val] of Object.entries(o.headers)) {
      for (const h of Object.keys(headers)) if (h.toLowerCase() === k.toLowerCase()) delete headers[h];
      if (val !== '\0remove') headers[k] = val;
    }
    const u0 = parseUrl(url);
    const r = request(ctx.m, url, { method, headers, body, insecure: o.insecure });
    last = r;
    const shownUrl = u0 ? urlString(u0) : url;
    if ('error' in r) {
      emitHttp(ctx.m, shownUrl, 0, 'direct', '');
      if (r.ip && u0) {
        v(`*   Trying ${r.ip.includes(':') ? `[${r.ip}]` : r.ip}:${u0.port}...\n`);
        if (r.error === 'refused') v(`* connect to ${r.ip} port ${u0.port} from ${r.ip} port 0 failed: Connection refused\n* Failed to connect to ${u0.host} port ${u0.port} after 0 ms: Couldn't connect to server\n* Closing connection\n`);
      } else if (u0 && r.error !== 'unavailable') v(`* Could not resolve host: ${u0.host}\n* Closing connection\n`);
      meterOut(0, 0, 0);
      if (r.note && (showErr || r.error === 'unavailable')) ctx.note(r.note);
      if (showErr && r.text) err(`curl: (${r.code}) ${r.text}\n`);
      if (o.writeOut !== undefined) ctx.out(writeOut(o.writeOut, r, url, redirects, r.code));
      return r.code;
    }
    emitHttp(ctx.m, shownUrl, r.status, r.via, method === 'HEAD' ? '' : r.body);
    if (o.verbose) {
      const host = r.url.host;
      v(`*   Trying ${r.ip.includes(':') ? `[${r.ip}]` : r.ip}:${r.url.port}...\n* Connected to ${host} (${r.ip}) port ${r.url.port}\n`);
      if (r.url.scheme === 'https') v('* ALPN: curl offers h2,http/1.1\n* SSL connection using TLSv1.3 / TLS_AES_256_GCM_SHA384 / X25519 / RSASSA-PSS\n* ALPN: server accepted http/1.1\n');
      const reqHeaders: Record<string, string> = { Host: r.url.explicitPort && r.url.port !== (r.url.scheme === 'https' ? 443 : 80) ? `${host}:${r.url.port}` : host, 'User-Agent': 'curl/8.5.0', Accept: '*/*', ...headers };
      v(`> ${method} ${r.url.path} HTTP/1.1\n${Object.entries(reqHeaders).map(([k, val]) => `> ${k}: ${val}\n`).join('')}> \n`);
      v(`< HTTP/1.1 ${r.status}${r.reason ? ` ${r.reason}` : ''}\n${Object.entries(r.headers).map(([k, val]) => `< ${k}: ${val}\n`).join('')}< \n`);
    }
    const hasBody = method !== 'HEAD';
    const total = +(r.headers['Content-Length'] ?? 0) || 0;
    const loc = r.headers.Location;
    const redirect = o.follow && loc && [301, 302, 303, 307, 308].includes(r.status);
    if (o.fail && r.status >= 400) {
      meterOut(total, 0, body ? bytes(body) : 0);
      v('* Closing connection\n');
      if (showErr) err(`curl: (22) The requested URL returned error: ${r.status}\n`);
      return finish(22);
    }
    if (o.include || o.head) outText += fmtHeaders(r);
    if (hasBody && !redirect) outText += r.body;
    meterOut(hasBody ? total : 0, hasBody ? bytes(r.body) : 0, body ? bytes(body) : 0);
    if (redirect) {
      if (++redirects > 50) {
        if (showErr) err('curl: (47) Maximum (50) redirects followed\n');
        return finish(47);
      }
      v(`* Connection #0 to host ${r.url.host} left intact\n* Issue another request to this URL: '${resolveLocation(r.url, loc!)}'\n`);
      url = resolveLocation(r.url, loc!);
      if ([301, 302, 303].includes(r.status) && method === 'POST' && o.method === undefined) { method = 'GET'; body = undefined; }
      await ctx.tty.yield();
      if (ctx.tty.interrupted()) return 130;
      continue;
    }
    return finish(0, `* Connection #0 to host ${r.url.host} left intact\n`);
  }
}

// ---------- wget ----------

const WUSAGE = 'Usage: wget [OPTION]... [URL]...\n\nTry `wget --help\' for more options.\n';

register('wget', async (ctx) => {
  let quiet = false;
  let outDoc: string | null = null;
  const urls: string[] = [];
  const argv = ctx.argv.slice(1);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--quiet') { quiet = true; continue; }
    if (a.startsWith('--output-document=')) { outDoc = a.slice(18); continue; }
    if (a === '--output-document') { outDoc = argv[++i] ?? ''; continue; }
    if (a === '--version') { ctx.out('GNU Wget 1.21.4 built on linux-gnu.\n'); return 0; }
    if (a.startsWith('--')) {
      if (['--no-check-certificate', '--no-verbose', '--show-progress', '--progress=bar', '--progress=dot', '--continue', '--https-only', '--server-response'].includes(a.split('=')[0])) continue;
      ctx.err(`wget: unrecognized option '${a}'\n${WUSAGE}`);
      return 2;
    }
    if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const c = a[j];
        if (c === 'q') { quiet = true; continue; }
        if (c === 'O') { const rest = a.slice(j + 1); outDoc = rest !== '' ? rest : argv[++i] ?? ''; break; }
        if ('ncvSN'.includes(c)) continue;
        ctx.err(`wget: invalid option -- '${c}'\n${WUSAGE}`);
        return 2;
      }
      continue;
    }
    urls.push(a);
  }
  if (!urls.length) { ctx.err(`wget: missing URL\n${WUSAGE}`); return 1; }
  let exit = 0;
  for (const u of urls) {
    const st = await wgetOne(ctx, u, quiet, outDoc);
    if (st) exit = st;
  }
  return exit;
}, { pkg: 'wget' });

async function wgetOne(ctx: Ctx, first: string, quiet: boolean, outDoc: string | null): Promise<number> {
  const say = (s: string) => { if (!quiet) ctx.err(s); };
  const when = () => strftime('%Y-%m-%d %H:%M:%S', ctx.m.now());
  let url = first;
  let reuse = false;
  for (let hop = 0; hop < 20; hop++) {
    const u = parseUrl(url);
    if (!u) { ctx.err(`${url}: Unsupported scheme.\n`); return 1; }
    const shown = urlString(u);
    say(`--${when()}--  ${shown}\n`);
    const r = request(ctx.m, shown, { headers: { 'User-Agent': 'Wget/1.21.4', Accept: '*/*', 'Accept-Encoding': 'identity', Connection: 'Keep-Alive' } });
    const isIp = /^[\d.]+$/.test(u.host);
    if ('error' in r) {
      emitHttp(ctx.m, shown, 0, 'direct', '');
      if (r.error === 'resolve' || r.error === 'nointernet' || r.error === 'unavailable') {
        if (r.note) ctx.note(r.note);
        say(`Resolving ${u.host} (${u.host})... failed: ${r.error === 'resolve' ? 'Name or service not known' : 'Temporary failure in name resolution'}.\n`);
        say(`wget: unable to resolve host address ‘${u.host}’\n`);
        return 4;
      }
      if (!isIp) say(`Resolving ${u.host} (${u.host})... ${r.ip}\n`);
      const where = isIp ? `${u.host}:${u.port}` : `${u.host} (${u.host})|${r.ip}|:${u.port}`;
      if (r.error === 'refused' || r.error === 'timeout') { if (r.note) ctx.note(r.note); say(`Connecting to ${where}... failed: ${r.error === 'refused' ? 'Connection refused' : 'Connection timed out'}.\n`); return 4; }
      say(`Connecting to ${where}... connected.\n`);
      if (r.error === 'tls') { say(r.code === 60 ? `ERROR: The certificate of ‘${u.host}’ is not trusted.\n` : 'GnuTLS: An unexpected TLS packet was received.\nUnable to establish SSL connection.\n'); return r.code === 60 ? 5 : 4; }
      say('HTTP request sent, awaiting response... No data received.\nRetrying.\n\n');
      return 4;
    }
    emitHttp(ctx.m, shown, r.status, r.via, r.body);
    if (reuse) say(`Reusing existing connection to ${u.host}:${u.port}.\n`);
    else {
      if (!isIp) say(`Resolving ${u.host} (${u.host})... ${r.ip}\n`);
      say(`Connecting to ${isIp ? `${u.host}:${u.port}` : `${u.host} (${u.host})|${r.ip}|:${u.port}`}... connected.\n`);
    }
    say(`HTTP request sent, awaiting response... ${r.status} ${r.reason}\n`);
    const loc = r.headers.Location;
    if ([301, 302, 303, 307, 308].includes(r.status) && loc) {
      const next = resolveLocation(r.url, loc);
      say(`Location: ${loc} [following]\n`);
      const nu = parseUrl(next);
      reuse = !!nu && nu.host === u.host && nu.port === u.port && nu.scheme === u.scheme;
      url = next;
      continue;
    }
    if (r.status >= 400) { say(`${when()} ERROR ${r.status}: ${r.reason}.\n\n`); return 8; }
    const size = bytes(r.body);
    const type = (r.headers['Content-Type'] ?? '').split(';')[0];
    say(`Length: ${r.headers['Content-Length'] ? `${size}${size >= 1024 ? ` (${humanK(size)})` : ''}` : 'unspecified'}${type ? ` [${type}]` : ''}\n`);
    let name: string;
    if (outDoc === '-') name = '-';
    else if (outDoc !== null) name = outDoc;
    else {
      const base = decodeURIComponent(u.path.split('?')[0].split('/').pop() ?? '') || 'index.html';
      name = base;
      for (let k = 1; ctx.m.fs.exists(abs(ctx, name)); k++) name = `${base}.${k}`;
    }
    if (name === '-') {
      say('Saving to: ‘STDOUT’\n\n');
      ctx.out(r.body);
    } else {
      try {
        writeOutput(ctx, abs(ctx, name), r.body);
      } catch (e) {
        if (!(e instanceof FsError)) throw e;
        say(`${name}: ${strerror(e.code)}\n`);
        say(`Cannot write to ‘${name}’ (${strerror(e.code)}).\n`);
        return 3;
      }
      say(`Saving to: ‘${name}’\n\n`);
    }
    const label = name === '-' ? '-' : name;
    say(`${label.length > 19 ? label.slice(0, 19) : label.padEnd(19)} 100%[===================>] ${humanBar(size).padStart(7)}  --.-KB/s    in 0s      \n\n`);
    say(`${when()} (${rate(size)}) - ${name === '-' ? 'written to stdout' : `‘${name}’ saved`} [${size}/${size}]\n\n`);
    return 0;
  }
  ctx.err('20 redirections exceeded.\n');
  return 8;
}

/** wget's size in the progress bar: bytes below 1 KiB, then K/M with a decimal. */
function humanBar(n: number): string {
  if (n < 1024) return String(n);
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 2 : 1)}K`;
  return `${(n / 1024 / 1024).toFixed(2)}M`;
}
const humanK = (n: number) => (n < 1024 * 1024 ? `${Math.round(n / 1024)}K` : `${(n / 1024 / 1024).toFixed(1)}M`);
/** Transfer rate like wget's retr_rate (the transfer takes ~10 µs per 1 KB here). */
function rate(n: number): string {
  let r = n * 94300;
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let i = 0;
  while (r >= 1024 && i < units.length - 1) { r /= 1024; i++; }
  const dig = r >= 99.95 ? 0 : r >= 9.995 ? 1 : 2;
  return `${r.toFixed(dig)} ${units[i]}`;
}
