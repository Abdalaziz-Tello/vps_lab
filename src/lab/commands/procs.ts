// The process table (built from machine state), ps, top, htop, kill, killall, pgrep, pkill.
import type { Ctx, FullscreenApp, Key, Screen } from '../types';
import type { Machine } from '../core/machine';
import type { Shell } from '../shell/exec';
import { register } from '../shell/registry';
import { getUser } from '../core/users';
import { parseFlags } from '../core/flags';
import { spec } from './util';
import { shellOf } from './session';
import { bootAt, strftime, uptimeSecs } from './system';

export interface Proc {
  pid: number; ppid: number; user: string; cmd: string; comm: string;
  tty: string; stat: string; rss: number; vsz: number; start: number;
  /** What a terminating signal does to the machine state behind this process. */
  onKill?: (m: Machine, sig: number) => void;
  /** Session shell of the lab itself (kill -9 closes it). */
  session?: boolean;
}
/** Command line of a pm2 app's process as `ps` shows it. */
export const pm2Cmd = (a: { script: string; cwd: string; args?: string }): string =>
  a.script === 'npm' ? `npm ${a.args ?? 'start'}` : `node ${a.script.startsWith('/') ? a.script : `${a.cwd}/${a.script}`}`;
type ProcSpec = Partial<Proc> & Pick<Proc, 'user' | 'cmd'> & { key?: string };

/** Providers add processes for the state they own (nginx, docker, pm2 ...). Later tasks register more. */
type Provider = (m: Machine, sh: Shell | null) => ProcSpec[];
const providers: Provider[] = [];
export function registerProcessProvider(p: Provider): void { providers.push(p); }

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h;
}

const commOf = (cmd: string): string => {
  if (cmd.startsWith('[')) return cmd.slice(1, cmd.indexOf(']')).slice(0, 15);
  const first = cmd.startsWith('nginx:') ? 'nginx' : cmd.startsWith('sshd:') ? 'sshd' : cmd.split(' ')[0];
  return (first.split('/').pop() ?? first).replace(/^@/, '').slice(0, 15);
};

const BASE: ProcSpec[] = [
  { pid: 1, ppid: 0, user: 'root', cmd: '/sbin/init', rss: 12984, vsz: 22392 },
  { pid: 2, ppid: 0, user: 'root', cmd: '[kthreadd]', rss: 0, vsz: 0, stat: 'S' },
  { pid: 301, ppid: 1, user: 'root', cmd: '/usr/lib/systemd/systemd-journald', rss: 14828, vsz: 53276, stat: 'Ss' },
  { pid: 342, ppid: 1, user: 'systemd-resolve', cmd: '/usr/lib/systemd/systemd-resolved', rss: 12516, vsz: 21612, stat: 'Ss' },
  { pid: 345, ppid: 1, user: 'systemd-timesync', cmd: '/usr/lib/systemd/systemd-timesyncd', rss: 6312, vsz: 91024, stat: 'Ssl' },
  { pid: 410, ppid: 1, user: 'root', cmd: '/usr/sbin/cron -f -P', rss: 2976, vsz: 8532, stat: 'Ss' },
  { pid: 412, ppid: 1, user: 'messagebus', cmd: '@dbus-daemon --system --address=systemd: --nofork --nopidfile --systemd-activation --syslog-only', rss: 4332, vsz: 9892, stat: 'Ss' },
  { pid: 430, ppid: 1, user: 'root', cmd: '/usr/lib/systemd/systemd-logind', rss: 7168, vsz: 16404, stat: 'Ss' },
  { pid: 480, ppid: 1, user: 'syslog', cmd: '/usr/sbin/rsyslogd -n -iNONE', rss: 4928, vsz: 222404, stat: 'Ssl' },
];

const SERVICE_PROCS: Record<string, ProcSpec[]> = {
  nginx: [
    { user: 'root', cmd: 'nginx: master process /usr/sbin/nginx -g daemon on; master_process on;', rss: 5632, vsz: 55284, stat: 'Ss' },
    { user: 'www-data', cmd: 'nginx: worker process', rss: 5120, vsz: 56116, stat: 'S' },
  ],
  docker: [
    { user: 'root', cmd: '/usr/bin/containerd', rss: 52480, vsz: 1809564, stat: 'Ssl' },
    { user: 'root', cmd: '/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock', rss: 89012, vsz: 1941012, stat: 'Ssl' },
  ],
  postgresql: [
    { user: 'postgres', cmd: '/usr/lib/postgresql/16/bin/postgres -D /var/lib/postgresql/16/main -c config_file=/etc/postgresql/16/main/postgresql.conf', rss: 29440, vsz: 218000, stat: 'Ss' },
    { user: 'postgres', cmd: 'postgres: 16/main: checkpointer ', rss: 12000, vsz: 218400, stat: 'Ss' },
  ],
  mysql: [{ user: 'mysql', cmd: '/usr/sbin/mysqld', rss: 397000, vsz: 1912000, stat: 'Ssl' }],
  fail2ban: [{ user: 'root', cmd: '/usr/bin/python3 /usr/bin/fail2ban-server -xf start', rss: 22000, vsz: 190000, stat: 'Ssl' }],
};

/** Every process on the machine right now. PIDs are stable for the same state and change when a service restarts. */
export function procTable(m: Machine, sh: Shell | null = null): Proc[] {
  const specs: ProcSpec[] = [...BASE];
  const sshd = m.s.services.ssh;
  if (!sshd || sshd.active) specs.push({ pid: 612, user: 'root', cmd: 'sshd: /usr/sbin/sshd -D [listener] 0 of 10-100 startups', rss: 7552, vsz: 15440, stat: 'Ss' });
  for (const [name, list] of Object.entries(SERVICE_PROCS)) {
    const svc = m.s.services[name];
    if (!svc?.active) continue;
    const key = `${name}@${svc.startedAt ?? 0}`;
    list.forEach((p, i) => specs.push({
      ...p, pid: undefined, ppid: i ? undefined : 1, start: svc.startedAt ?? undefined,
      onKill: i === 0 ? (mm, sig) => { if (sig !== 1 && sig !== 18 && sig !== 19) { const s = mm.s.services[name]; if (s) { s.active = false; s.startedAt = null; } } } : undefined,
      key: `${key}#${i}`,
    }));
  }
  // one pm2 daemon per user with online apps; each app runs as the user who started it
  for (const u of new Set(m.s.pm2.filter((a) => a.status === 'online').map((a) => a.user ?? 'root'))) {
    const home = getUser(m.hostFs, u)?.home ?? (u === 'root' ? '/root' : `/home/${u}`);
    specs.push({ user: u, cmd: `PM2 v5.4.2: God Daemon (${home}/.pm2)`, rss: 56000, vsz: 1030000, stat: 'Ssl' });
  }
  for (const a of m.s.pm2) {
    if (a.status !== 'online') continue;
    specs.push({
      user: a.user ?? 'root', cmd: pm2Cmd(a), rss: 62000, vsz: 11200000, stat: 'Sl',
      // pm2 restarts a process that dies (autorestart), so a kill only bumps the restart counter
      onKill: (mm) => { const x = mm.s.pm2.find((p) => p.name === a.name); if (x) x.restarts += 1; },
      key: `pm2:${a.name}:${a.restarts}`,
    });
  }
  for (const c of m.s.docker.containers) {
    if (c.status !== 'running') continue;
    specs.push({ user: 'root', cmd: `/usr/bin/containerd-shim-runc-v2 -namespace moby -id ${c.id}${'0'.repeat(Math.max(0, 64 - c.id.length))} -address /run/containerd/containerd.sock`, rss: 12000, vsz: 1236000, stat: 'Sl', key: `shim:${c.id}` });
    specs.push({
      user: 'root', cmd: containerCmd(c.image), rss: 8000, vsz: 120000, stat: 'Ss',
      onKill: (mm) => { const x = mm.s.docker.containers.find((d) => d.id === c.id); if (x) x.status = 'exited'; },
      key: `ctr:${c.id}`,
    });
  }
  for (const p of providers) specs.push(...p(m, sh));

  const used = new Set<number>(specs.map((s) => s.pid).filter((p): p is number => p !== undefined));
  const boot = bootAt(m);
  const out: Proc[] = specs.map((s) => {
    let pid = s.pid;
    if (pid === undefined) {
      pid = 700 + (hash(s.key ?? s.cmd) % 3000);
      while (used.has(pid)) pid++;
      used.add(pid);
    }
    return {
      pid, ppid: s.ppid ?? 1, user: s.user, cmd: s.cmd, comm: s.comm ?? commOf(s.cmd), tty: s.tty ?? '?', stat: s.stat ?? 'Ss',
      rss: s.rss ?? 4000, vsz: s.vsz ?? 20000, start: s.start ?? boot, onKill: s.onKill, session: s.session,
    };
  });
  // parent links for workers
  for (const p of out) if (p.cmd.startsWith('nginx: worker')) p.ppid = out.find((x) => x.cmd.startsWith('nginx: master'))?.pid ?? 1;
  if (sh) addSession(out, sh, m);
  return out.sort((a, b) => a.pid - b.pid);
}

function containerCmd(image: string): string {
  const name = image.split('/').pop()!.split(':')[0];
  if (name === 'nginx') return 'nginx: master process nginx -g daemon off;';
  if (name === 'postgres') return 'postgres';
  if (name === 'redis') return 'redis-server *:6379';
  if (name === 'node') return 'node server.js';
  return name;
}

function addSession(out: Proc[], sh: Shell, m: Machine): void {
  const frames = sh.frames.filter((f) => !f.transient);
  const used = new Set(out.map((p) => p.pid));
  const free = (n: number) => { while (used.has(n)) n++; used.add(n); return n; };
  const first = frames[0];
  if (!first) return;
  let parent = free(hash(`sshd-session${m.s.session.bootAt ?? 0}`) % 300 + 900);
  if (first.user !== 'root') {
    out.push({ pid: parent, ppid: 612, user: 'root', cmd: `sshd: ${first.user} [priv]`, comm: 'sshd', tty: '?', stat: 'Ss', rss: 11000, vsz: 17000, start: m.now() });
    const child = free(parent + 1);
    out.push({ pid: child, ppid: parent, user: first.user, cmd: `sshd: ${first.user}@pts/0`, comm: 'sshd', tty: '?', stat: 'S', rss: 7000, vsz: 17000, start: m.now() });
    parent = child;
  } else out.push({ pid: parent, ppid: 612, user: 'root', cmd: 'sshd: root@pts/0', comm: 'sshd', tty: '?', stat: 'Ss', rss: 8000, vsz: 17000, start: m.now() });
  let pp = parent;
  for (const f of frames) {
    used.add(f.pid);
    out.push({ pid: f.pid, ppid: pp, user: f.user, cmd: f.login ? '-bash' : 'bash', comm: 'bash', tty: 'pts/0', stat: 'Ss', rss: 5000, vsz: 8000, start: m.now(), session: true });
    pp = f.pid;
  }
}

// ---------- ps ----------

const shortUser = (u: string) => (u.length > 8 ? `${u.slice(0, 7)}+` : u);
const hhmmss = (s: number) => `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
const startCol = (p: Proc, now: number) => (now - p.start < 86_400_000 ? strftime('%H:%M', p.start) : strftime('%b%d', p.start));

function psFormat(ctx: Ctx, list: Proc[], style: 'aux' | 'ef' | 'short'): string {
  const now = ctx.m.now();
  if (style === 'short') {
    return ['    PID TTY          TIME CMD', ...list.map((p) => `${String(p.pid).padStart(7)} ${p.tty.padEnd(8)} ${'00:00:00'} ${p.comm}`)].join('\n') + '\n';
  }
  if (style === 'ef') {
    return ['UID          PID    PPID  C STIME TTY          TIME CMD', ...list.map((p) =>
      `${shortUser(p.user).padEnd(8)} ${String(p.pid).padStart(7)} ${String(p.ppid).padStart(7)}  0 ${startCol(p, now).padEnd(5)} ${p.tty.padEnd(8)} ${hhmmss(p.pid === 1 ? 1 : 0)} ${p.cmd}`)].join('\n') + '\n';
  }
  return ['USER         PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND', ...list.map((p) => {
    const mem = ((p.rss / 1008500) * 100).toFixed(1);
    return `${shortUser(p.user).padEnd(8)} ${String(p.pid).padStart(7)}  0.0 ${mem.padStart(4)} ${String(p.vsz).padStart(6)} ${String(p.rss).padStart(5)} ${p.tty.padEnd(8)} ${p.stat.padEnd(4)} ${startCol(p, now).padEnd(5)} ${(p.pid === 1 ? '0:01' : '0:00').padStart(6)} ${p.cmd}`;
  })].join('\n') + '\n';
}

/** The `ps` process itself, as it would show while running. */
function selfProc(ctx: Ctx, table: Proc[]): Proc {
  const max = Math.max(...table.map((p) => p.pid));
  const parent = table.find((p) => p.session && p.user === ctx.user && p.pid === shellOf(ctx).top.pid);
  return { pid: max + 1, ppid: parent?.pid ?? 1, user: ctx.user, cmd: ctx.argv.join(' '), comm: 'ps', tty: 'pts/0', stat: 'R+', rss: 3500, vsz: 12000, start: ctx.m.now() };
}

register('ps', async (ctx) => {
  const raw = ctx.argv.slice(1);
  let style: 'aux' | 'ef' | 'short' = 'short';
  let all = false;
  let user: string | null = null;
  let pids: number[] | null = null;
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i];
    const bare = !a.startsWith('-');
    const letters = bare ? a : a.slice(1);
    if (a === '-u' || a === '-U' || a === '--user') { user = raw[++i] ?? null; all = true; style = 'aux'; continue; }
    if (a === '-p' || a === '--pid') { pids = (raw[++i] ?? '').split(',').map(Number); continue; }
    if (a.startsWith('--')) { ctx.err(`ps: unrecognized option '${a}'\n`); return 1; }
    if (/^[aux]+$/.test(letters) && letters.includes('u') && bare) { style = 'aux'; all = true; continue; }
    if (/^[aux]+$/.test(letters) && bare) { all = true; continue; }
    for (const c of letters) {
      if (c === 'e' || c === 'A' || c === 'a') all = true;
      else if (c === 'f') style = 'ef';
      else if (c === 'u') { style = 'aux'; all = true; }
      else if (c === 'x') all = true;
      else if (c === 'l' || c === 'w' || c === 'H') ctx.note(`option -${c} is not simulated in this lab`);
      else { ctx.err(`ps: invalid option -- '${c}'\nUsage:\n ps [options]\n\n Try 'ps --help <simple|list|output|threads|misc|all>'\n  or 'ps --help <s|l|o|t|m|a>'\n for additional help text.\n\nFor more details see ps(1).\n`); return 1; }
    }
  }
  const table = procTable(ctx.m, shellOf(ctx));
  const me = selfProc(ctx, table);
  let list: Proc[];
  if (all) list = [...table, me];
  else list = table.filter((p) => p.session && p.pid === shellOf(ctx).top.pid).concat(me);
  if (user) {
    if (!list.some((p) => p.user === user) && !table.some((p) => p.user === user)) { ctx.err('error: user name does not exist\n\nUsage:\n ps [options]\n\n Try \'ps --help <simple|list|output|threads|misc|all>\'\n  or \'ps --help <s|l|o|t|m|a>\'\n for additional help text.\n\nFor more details see ps(1).\n'); return 1; }
    list = list.filter((p) => p.user === user);
  }
  if (pids) list = list.filter((p) => pids!.includes(p.pid));
  ctx.out(psFormat(ctx, list, style));
  return 0;
}, { pkg: 'procps' });

// ---------- top / htop ----------

function topLines(ctx: Ctx, procs: Proc[], htop: boolean): string[] {
  const m = ctx.m;
  const secs = uptimeSecs(m);
  const mins = Math.floor(secs / 60);
  const up = mins >= 60 ? `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, '0')}` : `${mins} min`;
  const rows = [...procs, selfProc(ctx, procs)];
  if (htop) {
    return [
      `    0[|                                      1.3%]   Tasks: ${rows.length}, 0 thr; 1 running`,
      '  Mem[||||||||||||||||||||||||||        320M/985M]   Load average: 0.00 0.01 0.00',
      `  Swp[                                      0K/0K]   Uptime: ${hhmmss(secs)}`,
      '',
      '    PID USER       PRI  NI  VIRT   RES   SHR S CPU% MEM%   TIME+  Command',
      ...rows.map((p) => `${String(p.pid).padStart(7)} ${shortUser(p.user).padEnd(9)}  20   0 ${String(Math.round(p.vsz / 1024)).padStart(5)}M ${String(Math.round(p.rss / 1024)).padStart(4)}M ${String(Math.round(p.rss / 2048)).padStart(4)}M ${p.stat[0]}  0.0 ${((p.rss / 1008500) * 100).toFixed(1).padStart(4)}  0:00.00 ${p.cmd}`),
      'F1Help  F2Setup F3SearchF4FilterF5Tree  F6SortByF7Nice -F8Nice +F9Kill  F10Quit',
    ];
  }
  return [
    `top - ${strftime('%T', m.now())} up ${up},  1 user,  load average: 0.00, 0.01, 0.00`,
    `Tasks: ${String(rows.length).padStart(3)} total,   1 running, ${String(rows.length - 1).padStart(3)} sleeping,   0 stopped,   0 zombie`,
    '%Cpu(s):  0.3 us,  0.3 sy,  0.0 ni, 99.3 id,  0.0 wa,  0.0 hi,  0.0 si,  0.0 st ',
    'MiB Mem :    984.8 total,    402.6 free,    319.7 used,    318.1 buff/cache     ',
    'MiB Swap:      0.0 total,      0.0 free,      0.0 used.    665.2 avail Mem ',
    '',
    '    PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND',
    ...rows.map((p) => `${String(p.pid).padStart(7)} ${shortUser(p.user).padEnd(8)}  20   0 ${String(p.vsz).padStart(7)} ${String(p.rss).padStart(6)} ${String(Math.round(p.rss / 2)).padStart(6)} ${p.stat[0]}   0.0 ${((p.rss / 1008500) * 100).toFixed(1).padStart(5)}   0:00.00 ${p.comm}`),
  ];
}

async function fullscreen(ctx: Ctx, lines: string[], quitKeys: string[]): Promise<number> {
  let resolve!: () => void;
  const done = new Promise<void>((r) => { resolve = r; });
  let screen: Screen | null = null;
  const draw = () => screen?.draw(lines.slice(0, screen.rows).map((l) => l.slice(0, screen!.cols)), { row: 0, col: 0 });
  const app: FullscreenApp = {
    mount(s) { screen = s; draw(); },
    key(k: Key) {
      if (quitKeys.includes(k.key) || (k.ctrl && k.key === 'c')) resolve();
    },
    done,
  };
  await ctx.tty.runFullscreen(app);
  return 0;
}

register('top', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('top', 'b', 'bn', { realWithValue: 'dnpusw' }));
  if (f.error) { ctx.err(f.error + '\n'); return 1; }
  const lines = topLines(ctx, procTable(ctx.m, shellOf(ctx)), false);
  if (f.flags.has('b')) { ctx.out(lines.join('\n') + '\n'); return 0; }
  return fullscreen(ctx, lines, ['q', 'Q']);
}, { pkg: 'procps' });

register('htop', async (ctx) => fullscreen(ctx, topLines(ctx, procTable(ctx.m, shellOf(ctx)), true), ['q', 'F10']), { pkg: 'htop' });

// ---------- kill / killall / pgrep / pkill ----------

const SIGNALS = ['HUP', 'INT', 'QUIT', 'ILL', 'TRAP', 'ABRT', 'BUS', 'FPE', 'KILL', 'USR1', 'SEGV', 'USR2', 'PIPE', 'ALRM', 'TERM', 'STKFLT', 'CHLD', 'CONT', 'STOP', 'TSTP', 'TTIN', 'TTOU', 'URG', 'XCPU', 'XFSZ', 'VTALRM', 'PROF', 'WINCH', 'IO', 'PWR', 'SYS'];

function sigNumber(spec: string): number | null {
  if (/^\d+$/.test(spec)) return Number(spec) <= 64 ? Number(spec) : null;
  const n = SIGNALS.indexOf(spec.toUpperCase().replace(/^SIG/, ''));
  return n < 0 ? null : n + 1;
}

function signalList(): string {
  const rows: string[] = [];
  for (let i = 0; i < SIGNALS.length; i += 5) {
    rows.push(SIGNALS.slice(i, i + 5).map((s, j) => `${String(i + j + 1).padStart(2)}) SIG${s}`).join('\t'));
  }
  return rows.join('\n') + '\n';
}

function deliver(ctx: Ctx, p: Proc, sig: number): void {
  if (sig === 0) return;
  if (p.session) {
    const sh = shellOf(ctx);
    if (sig === 9) { if (sh.frames.length > 1) sh.popUser(); else sh.closed = true; }
    return;
  }
  p.onKill?.(ctx.m, sig);
}

register('kill', async (ctx) => {
  const sh = shellOf(ctx);
  const err = (msg: string) => { ctx.err(sh.shellError(`kill: ${msg}`)); return 1; };
  const a = ctx.argv.slice(1);
  if (a[0] === '-l' || a[0] === '-L') {
    if (a[1]) { const n = sigNumber(a[1]); ctx.out(n ? (/^\d+$/.test(a[1]) ? SIGNALS[n - 1] : String(n)) + '\n' : ''); return n ? 0 : err(`${a[1]}: invalid signal specification`); }
    ctx.out(signalList());
    return 0;
  }
  let sig = 15;
  let i = 0;
  if (a[0] === '-s' || a[0] === '-n') {
    const n = sigNumber(a[1] ?? '');
    if (n === null) return err(`${a[1] ?? ''}: invalid signal specification`);
    sig = n; i = 2;
  } else if (a[0]?.startsWith('-') && a[0].length > 1 && a[0] !== '--') {
    const n = sigNumber(a[0].slice(1));
    if (n === null) return err(`${a[0].slice(1)}: invalid signal specification`);
    sig = n; i = 1;
  }
  const pids = a.slice(i);
  if (!pids.length) { ctx.err('kill: usage: kill [-s sigspec | -n signum | -sigspec] pid | jobspec ... or kill -l [sigspec]\n'); return 2; }
  const table = procTable(ctx.m, sh);
  let st = 0;
  for (const t of pids) {
    if (!/^-?\d+$/.test(t)) { st = err(`${t}: arguments must be process or job IDs`); continue; }
    const p = table.find((x) => x.pid === Number(t));
    if (!p) { st = err(`(${t}) - No such process`); continue; }
    if (ctx.cred.uid !== 0 && p.user !== ctx.user) { st = err(`(${t}) - Operation not permitted`); continue; }
    if (p.pid === 1) continue; // init ignores signals it doesn't handle
    if (!p.onKill && !p.session && sig !== 0) {
      ctx.note('signalling system daemons is not simulated in this lab');
      st = 1;
      continue;
    }
    deliver(ctx, p, sig);
  }
  return st;
}, { pkg: 'procps' });

function byName(ctx: Ctx, name: string, full: boolean): Proc[] {
  const sh = shellOf(ctx);
  return procTable(ctx.m, sh).filter((p) => !p.session && (full ? p.cmd.includes(name) : p.comm === name.slice(0, 15)));
}

register('killall', async (ctx) => {
  const a = ctx.argv.slice(1);
  let sig = 15;
  const names: string[] = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '-s' || a[i] === '--signal') { sig = sigNumber(a[++i] ?? '') ?? 15; continue; }
    if (/^-[A-Za-z0-9]+$/.test(a[i]) && a[i] !== '-q') { const n = sigNumber(a[i].slice(1)); if (n !== null) { sig = n; continue; } }
    if (a[i].startsWith('-')) continue;
    names.push(a[i]);
  }
  if (!names.length) { ctx.err('Usage: killall [OPTION]... [--] NAME...\n'); return 1; }
  let st = 0;
  for (const n of names) {
    const hit = byName(ctx, n, false);
    if (!hit.length) { ctx.err(`${n}: no process found\n`); st = 1; continue; }
    for (const p of hit) {
      if (ctx.cred.uid !== 0 && p.user !== ctx.user) { ctx.err(`${n}(${p.pid}): Operation not permitted\n`); st = 1; continue; }
      deliver(ctx, p, sig);
    }
  }
  return st;
}, { pkg: 'psmisc' });

async function pgrepLike(ctx: Ctx, kill: boolean): Promise<number> {
  const cmd = kill ? 'pkill' : 'pgrep';
  const a = ctx.argv.slice(1);
  let full = false, long = false, list = false, sig = 15;
  let user: string | null = null;
  const pats: string[] = [];
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (t === '-u') user = a[++i] ?? null;
    else if (t === '-f') full = true;
    else if (t === '-l') long = true;
    else if (t === '-a') list = true;
    else if (kill && /^-\d+$|^-[A-Z]+$/.test(t)) sig = sigNumber(t.slice(1)) ?? 15;
    else if (t.startsWith('-')) { ctx.err(`${cmd}: invalid option -- '${t.replace(/^-+/, '')[0]}'\n`); return 2; }
    else pats.push(t);
  }
  if (!pats.length) { ctx.err(`${cmd}: no matching criteria specified\nTry \`${cmd} --help' for more information.\n`); return 2; }
  let re: RegExp;
  try { re = new RegExp(pats[0]); } catch {
    ctx.err(`${cmd}: Invalid regular expression\n`);
    return 2;
  }
  const hit = procTable(ctx.m, shellOf(ctx)).filter((p) => !p.session && (full ? re.test(p.cmd) : re.test(p.comm)) && (!user || p.user === user));
  if (!hit.length) return 1;
  if (kill) { for (const p of hit) if (ctx.cred.uid === 0 || p.user === ctx.user) deliver(ctx, p, sig); return 0; }
  for (const p of hit) ctx.out(list ? `${p.pid} ${p.cmd}\n` : long ? `${p.pid} ${p.comm}\n` : `${p.pid}\n`);
  return 0;
}

register('pgrep', (ctx) => pgrepLike(ctx, false), { pkg: 'procps' });
register('pkill', (ctx) => pgrepLike(ctx, true), { pkg: 'procps' });
