// The nginx binary (/usr/sbin/nginx): -t/-T/-q/-v/-V/-h/-c/-s, bare start, and the systemd hooks that
// validate the configuration and record what the running nginx loaded (m.s.nginxLoaded).
import type { Ctx } from '../types';
import type { Machine } from '../core/machine';
import { register } from '../shell/registry';
import { loadNginx, nginxPorts, nginxSites } from '../sim/nginx-conf';
import type { NginxLoad } from '../sim/nginx-conf';
import { journalAdd, registerServiceHooks } from './services';
import { SD } from './journal';
import { procTable } from './procs';
import { onReboot, strftime } from './system';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const CONF = '/etc/nginx/nginx.conf';
const PIDFILE = '/run/nginx.pid';
const UNIT = 'nginx.service';
const DESC = 'A high performance web server and a reverse proxy server';
const VERSION = 'nginx version: nginx/1.24.0 (Ubuntu)\n';
const TEST_FAILED = (c: string) => `nginx: configuration file ${c} test failed\n`;
const SIGNALS: Record<string, number> = { stop: 15, quit: 3, reopen: 10, reload: 1 };

const HELP = `Usage: nginx [-?hvVtTq] [-s signal] [-p prefix]
             [-e filename] [-c filename] [-g directives]

Options:
  -?,-h         : this help
  -v            : show version and exit
  -V            : show version and configure options then exit
  -t            : test configuration and exit
  -T            : test configuration, dump it and exit
  -q            : suppress non-error messages during configuration testing
  -s signal     : send signal to a master process: stop, quit, reopen, reload
  -p prefix     : set prefix path (default: /usr/share/nginx/)
  -e filename   : set error log file (default: /var/log/nginx/error.log)
  -c filename   : set configuration file (default: /etc/nginx/nginx.conf)
  -g directives : set global directives out of configuration file

`;

const CONFIGURE = `built with OpenSSL 3.0.13 30 Jan 2024
TLS SNI support enabled
configure arguments: --with-cc-opt='-g -O2 -fno-omit-frame-pointer -mno-omit-leaf-frame-pointer -ffile-prefix-map=/build/nginx-WLuzPu/nginx-1.24.0=. -flto=auto -ffat-lto-objects -fstack-protector-strong -fstack-clash-protection -Wformat -Werror=format-security -fcf-protection -fdebug-prefix-map=/build/nginx-WLuzPu/nginx-1.24.0=/usr/src/nginx-1.24.0-2ubuntu7 -fPIC -Wdate-time -D_FORTIFY_SOURCE=3' --with-ld-opt='-Wl,-Bsymbolic-functions -flto=auto -ffat-lto-objects -Wl,-z,relro -Wl,-z,now -fPIC' --prefix=/usr/share/nginx --conf-path=/etc/nginx/nginx.conf --http-log-path=/var/log/nginx/access.log --error-log-path=/var/log/nginx/error.log --lock-path=/var/lock/nginx.lock --pid-path=/run/nginx.pid --modules-path=/usr/lib/nginx/modules --http-client-body-temp-path=/var/lib/nginx/body --http-fastcgi-temp-path=/var/lib/nginx/fastcgi --http-proxy-temp-path=/var/lib/nginx/proxy --http-scgi-temp-path=/var/lib/nginx/scgi --http-uwsgi-temp-path=/var/lib/nginx/uwsgi --with-compat --with-debug --with-pcre-jit --with-http_ssl_module --with-http_stub_status_module --with-http_realip_module --with-http_auth_request_module --with-http_v2_module --with-http_dav_module --with-http_slice_module --with-threads --with-http_addition_module --with-http_flv_module --with-http_gunzip_module --with-http_gzip_static_module --with-http_mp4_module --with-http_random_index_module --with-http_secure_link_module --with-http_sub_module --with-mail_ssl_module --with-stream_ssl_module --with-stream_ssl_preread_module --with-stream_realip_module --with-http_geoip_module=dynamic --with-http_image_filter_module=dynamic --with-http_perl_module=dynamic --with-http_xslt_module=dynamic --with-mail=dynamic --with-stream=dynamic --with-stream_geoip_module=dynamic
`;

// ---------- running state ----------

const masterPid = (m: Machine): number | null => procTable(m).find((p) => p.cmd.startsWith('nginx: master'))?.pid ?? null;
const ident = (m: Machine): string => `nginx[${masterPid(m) ?? 1100 + Math.floor(m.now() / 1000) % 900}]`;

/** m.s.listeners entries owned by nginx follow the loaded config while nginx runs (Task 12 can call this after a `kill`). */
export function syncNginxListeners(m: Machine): void {
  const ports = nginxPorts(nginxSites(m));
  m.s.listeners = m.s.listeners.filter((l) => l.owner !== 'nginx').concat(ports.map((port) => ({ port, owner: 'nginx' })));
}

function rmPid(m: Machine): void {
  try { m.fs.unlink(PIDFILE, ROOT); } catch { /* not there */ }
}

function writePid(m: Machine): void {
  try { m.fs.writeFile(PIDFILE, `${masterPid(m) ?? ''}\n`, ROOT); } catch { /* no /run */ }
}

/** Addresses of `r` whose port another program (not nginx) already listens on. */
function bindConflicts(m: Machine, r: NginxLoad, includeNginx = false): string[] {
  const used = new Set(m.s.listeners.filter((l) => includeNginx || l.owner !== 'nginx').map((l) => l.port));
  const addrs: string[] = [];
  for (const s of r.servers) for (const l of s.listen) if (used.has(l.port) && !addrs.includes(l.addr)) addrs.push(l.addr);
  return addrs;
}

/** nginx retries bind() five times, then gives up. */
const bindFailure = (addrs: string[]): string =>
  addrs.map((a) => `nginx: [emerg] bind() to ${a} failed (98: Address already in use)\n`).join('').repeat(5) + 'nginx: [emerg] still could not bind()\n';

/** The running nginx now uses `r` (a successful load). */
function applyLoaded(m: Machine, r: NginxLoad): void {
  m.s.nginxLoaded = { hash: r.hash, servers: r.servers, upstreams: r.upstreams, at: m.now() };
  const s = m.s.services.nginx;
  if (s) s.loadedConfigHash = r.hash;
  syncNginxListeners(m);
}

/** nginx exited (systemd calls onStop before it marks the unit inactive, so this does not look at `active`). */
function stopped(m: Machine): void {
  delete m.s.nginxLoaded;
  rmPid(m);
  m.s.listeners = m.s.listeners.filter((l) => l.owner !== 'nginx');
}

/** Warnings nginx printed while systemd started it: ExecStartPre (`nginx -t -q`) and ExecStart both print them. */
function journalWarnings(m: Machine, r: NginxLoad, times: number): void {
  if (!r.warnings.length) return;
  const list = m.s.journal?.[UNIT];
  const id = ident(m);
  const entries = Array.from({ length: times }, () => r.warnings).flat();
  if (list?.length && /^(Started|Reloaded) /.test(list[list.length - 1].msg)) {
    const last = list.pop()!;
    for (const w of entries) journalAdd(m, UNIT, id, w);
    list.push(last);
  } else for (const w of entries) journalAdd(m, UNIT, id, w);
}

registerServiceHooks('nginx', {
  unit: `${UNIT} - ${DESC}`,
  // systemd calls validate before a start (unit inactive: ExecStartPre `nginx -t -q`, then ExecStart binds)
  // and before a reload (unit active: ExecReload `nginx -s reload`, which parses but prints no test line).
  validate: (m) => {
    const r = loadNginx(m.fs);
    const reload = !!m.s.services.nginx?.active;
    const msgs = r.messages.filter((x) => !x.nonRoot).map((x) => `nginx: [${x.level}] ${x.text}`);
    if (!r.ok) return [...msgs, ...(reload ? [] : [TEST_FAILED(CONF).trimEnd()])].join('\n');
    if (reload) return null;
    const busy = bindConflicts(m, r);
    if (!busy.length) return null;
    return [...msgs, ...bindFailure(busy).trimEnd().split('\n')].join('\n');
  },
  onStart: (m) => {
    const r = loadNginx(m.fs);
    if (!r.ok) return;
    applyLoaded(m, r);
    writePid(m);
    journalWarnings(m, r, 2);
  },
  onStop: (m) => stopped(m),
  onReload: (m) => reloadConfig(m),
});

/** What `systemctl reload nginx` does to a running nginx: load the files again (error text when they fail, nothing changes). */
function reloadConfig(m: Machine): string | null {
  const r = loadNginx(m.fs);
  if (!r.ok) return r.errors.join('\n');
  applyLoaded(m, r);
  journalWarnings(m, r, 1);
  return null;
}
/** Reloads a running nginx from the files on disk; false when nginx is stopped or the config fails. */
export function reloadNginx(m: Machine): boolean {
  return !!m.s.services.nginx?.active && reloadConfig(m) === null;
}

onReboot((m) => {
  if (!m.s.services.nginx?.active) stopped(m);
  else syncNginxListeners(m);
});

// ---------- the command ----------

interface Opts { test: boolean; dump: boolean; quiet: boolean; version: boolean; configure: boolean; help: boolean; signal: string | null; conf: string; unsimulated: string | null }

function parseArgs(ctx: Ctx): Opts | number {
  const o: Opts = { test: false, dump: false, quiet: false, version: false, configure: false, help: false, signal: null, conf: CONF, unsimulated: null };
  const argv = ctx.argv.slice(1);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('-')) { ctx.err(`nginx: invalid option: "${a}"\n`); return 1; }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      switch (c) {
        case '?': case 'h': o.version = o.help = true; break;
        case 'v': o.version = true; break;
        case 'V': o.version = o.configure = true; break;
        case 't': o.test = true; break;
        case 'T': o.test = o.dump = true; break;
        case 'q': o.quiet = true; break;
        case 'p': case 'e': case 'c': case 'g': case 's': {
          const val = j + 1 < a.length ? a.slice(j + 1) : argv[++i];
          j = a.length;
          if (val === undefined) {
            ctx.err(`nginx: option "-${c}" requires ${c === 'p' ? 'directory name' : c === 'e' || c === 'c' ? 'file name' : 'parameter'}\n`);
            return 1;
          }
          if (c === 's') {
            if (!(val in SIGNALS)) { ctx.err(`nginx: invalid option: "-s ${val}"\n`); return 1; }
            o.signal = val;
          } else if (c === 'c') o.conf = ctx.m.fs.resolve('/usr/share/nginx', val);
          else o.unsimulated ??= c;
          break;
        }
        default: ctx.err(`nginx: invalid option: "${c}"\n`); return 1;
      }
    }
  }
  return o;
}

async function nginx(ctx: Ctx): Promise<number> {
  const m = ctx.m;
  const o = parseArgs(ctx);
  if (typeof o === 'number') return o;
  if (o.version) {
    ctx.err(VERSION + (o.help ? HELP : '') + (o.configure ? CONFIGURE : ''));
    if (!o.test) return 0;
  }
  if (o.unsimulated) { ctx.note(`option -${o.unsimulated} is not simulated in this lab`); return 0; }
  syncNginxListeners(m);
  return ctx.cred.uid === 0 ? asRoot(ctx, o) : asUser(ctx, o);
}

function readPid(m: Machine): { missing: true } | { raw: string; pid: number | null } {
  let raw: string;
  try { raw = m.fs.readFile(PIDFILE, ROOT); } catch { return { missing: true }; }
  const t = raw.replace(/[\r\n]+$/, '');
  return { raw: t, pid: /^\d+$/.test(t) && +t > 0 ? +t : null };
}

function asRoot(ctx: Ctx, o: Opts): number {
  const m = ctx.m;
  const r = loadNginx(m.fs, o.conf);
  for (const x of r.messages) if (!x.nonRoot) ctx.err(`nginx: [${x.level}] ${x.text}\n`);
  if (!r.ok) {
    if (o.test) ctx.err(TEST_FAILED(o.conf));
    return 1;
  }
  if (o.test) {
    if (!o.quiet) ctx.err(`nginx: the configuration file ${o.conf} syntax is ok\n`);
    // nginx -t creates the pid file (empty) when it is missing: the famous `invalid PID number ""` later
    if (!m.fs.exists(PIDFILE)) { try { m.fs.writeFile(PIDFILE, '', ROOT); } catch { /* no /run */ } }
    if (!o.quiet) ctx.err(`nginx: configuration file ${o.conf} test is successful\n`);
    if (o.dump) for (let i = 0; i < r.files.length; i++) ctx.out(`# configuration file ${r.files[i]}:\n${r.texts[i]}\n`);
    return 0;
  }
  const svc = m.s.services.nginx;
  if (o.signal) {
    const p = readPid(m);
    if ('missing' in p) { ctx.err(`nginx: [error] open() "${PIDFILE}" failed (2: No such file or directory)\n`); return 1; }
    if (p.pid === null) { ctx.err(`nginx: [error] invalid PID number "${p.raw}" in "${PIDFILE}"\n`); return 1; }
    if (!svc?.active) { ctx.err(`nginx: [alert] kill(${p.pid}, ${SIGNALS[o.signal]}) failed (3: No such process)\n`); return 1; }
    if (o.signal === 'reload') applyLoaded(m, r);
    else if (o.signal === 'stop' || o.signal === 'quit') {
      svc.active = false; svc.startedAt = null; delete svc.failed;
      journalAdd(m, UNIT, SD, `${UNIT}: Deactivated successfully.`);
      stopped(m);
    }
    return 0;
  }
  // bare `nginx`: start a master process
  const addrs = bindConflicts(m, r, true);
  if (addrs.length) { ctx.err(bindFailure(addrs)); return 1; }
  if (svc?.active) { ctx.note('a second nginx master process is not simulated in this lab'); return 1; }
  const s = (m.s.services.nginx ??= { active: false, enabled: false, startedAt: null });
  s.active = true; s.startedAt = m.now(); delete s.failed;
  applyLoaded(m, r);
  writePid(m);
  return 0;
}

/** Without root nginx cannot open its error log, so every message goes to stderr in error-log format. */
function asUser(ctx: Ctx, o: Opts): number {
  const m = ctx.m;
  const pid = 2000 + Math.floor(m.now() / 1000) % 7000;
  const ts = strftime('%Y/%m/%d %H:%M:%S', m.now());
  const line = (level: string, text: string) => `${ts} [${level}] ${pid}#${pid}: ${text}\n`;
  ctx.err('nginx: [alert] could not open error log file: open() "/var/log/nginx/error.log" failed (13: Permission denied)\n');
  const r = loadNginx(m.fs, o.conf, { cred: ctx.cred });
  for (const x of r.messages) ctx.err(line(x.level, x.text));
  if (!r.ok) {
    if (o.test) ctx.err(TEST_FAILED(o.conf));
    return 1;
  }
  if (o.test) {
    if (!o.quiet) ctx.err(`nginx: the configuration file ${o.conf} syntax is ok\n`);
    ctx.err(line('emerg', `open() "${PIDFILE}" failed (13: Permission denied)`));
    ctx.err(TEST_FAILED(o.conf));
    return 1;
  }
  if (o.signal) {
    const p = readPid(m);
    if ('missing' in p) ctx.err(line('error', `open() "${PIDFILE}" failed (2: No such file or directory)`));
    else if (p.pid === null) ctx.err(line('error', `invalid PID number "${p.raw}" in "${PIDFILE}"`));
    else ctx.err(line('alert', `kill(${p.pid}, ${SIGNALS[o.signal]}) failed (${m.s.services.nginx?.active ? '1: Operation not permitted' : '3: No such process'})`));
    return 1;
  }
  ctx.err(line('emerg', 'open() "/var/log/nginx/error.log" failed (13: Permission denied)'));
  return 1;
}

register('nginx', nginx, { pkg: 'nginx', path: '/usr/sbin/nginx' });
