// systemd simulation: systemctl, service, journalctl. State lives in m.s.services (active/enabled/failed),
// the unit files in /usr/lib/systemd/system and /etc/systemd/system, and the journal in m.s.journal.
import type { Ctx, JournalEntry, ServiceState } from '../types';
import type { Machine } from '../core/machine';
import type { Shell } from '../shell/exec';
import { register } from '../shell/registry';
import { CATALOG, onPackageInstalled, onPackageRemoved } from '../sim/packages';
import { registerProcessProvider, procTable } from './procs';
import type { Proc } from './procs';
import { onReboot, bootAt, strftime } from './system';
import { getUser } from '../core/users';
import { shellOf } from './session';
import { ID, SD, canReadJournal, entriesFor, journalAdd, renderEntry } from './journal';
import { polkit } from './polkit';
import { sshPort } from '../sim/sshd';

export { journalAdd };

const ROOT = { uid: 0, gid: 0, groups: [0] };

// ---------- hooks for other tasks ----------

export interface ServiceHooks {
  /** Error lines (newline separated) when the service cannot start, or null. */
  validate?(m: Machine): string | null;
  onStart?(m: Machine): void;
  onStop?(m: Machine): void;
  /** Called on reload; error lines mean the reload failed. */
  onReload?(m: Machine): string | null | void;
  /** `nginx.service - A high performance web server and a reverse proxy server` */
  unit: string;
  mainPid?: () => number;
}
const hooks = new Map<string, ServiceHooks>();
/** `name` is the service key (`nginx`, `ssh`). Returns a function that restores the previous hooks (tests). */
export function registerServiceHooks(name: string, h: ServiceHooks): () => void {
  const prev = hooks.get(name);
  hooks.set(name, h);
  return () => {
    if (hooks.get(name) !== h) return;
    if (prev) hooks.set(name, prev); else hooks.delete(name);
  };
}

const reloadHooks: ((m: Machine) => void)[] = [];
/** Run after `systemctl daemon-reload` (e.g. ssh.socket picks up a new Port). */
export function onDaemonReload(fn: (m: Machine) => void): void { reloadHooks.push(fn); }

// ---------- naming ----------

const SUFFIX = /\.(service|socket|timer|target|mount|path|slice|scope|swap|device|automount)$/;
const ALIASES: Record<string, string> = { 'sshd.service': 'ssh.service', 'redis.service': 'redis-server.service' };
const unitOf = (arg: string): string => { const u = SUFFIX.test(arg) ? arg : `${arg}.service`; return ALIASES[u] ?? u; };
const keyOf = (unit: string): string => (unit.endsWith('.service') ? unit.slice(0, -8) : unit);
const unitOfKey = (key: string): string => (SUFFIX.test(key) ? key : `${key}.service`);

const BUILTIN: Record<string, { desc: string; match: string }> = {
  'cron.service': { desc: 'Regular background program processing daemon', match: 'cron' },
  'rsyslog.service': { desc: 'System Logging Service', match: 'rsyslogd' },
  'dbus.service': { desc: 'D-Bus System Message Bus', match: 'dbus-daemon' },
  'systemd-journald.service': { desc: 'Journal Service', match: 'systemd-journald' },
  'systemd-logind.service': { desc: 'User Login Management', match: 'systemd-logind' },
  'systemd-resolved.service': { desc: 'Network Name Resolution', match: 'systemd-resolved' },
  'systemd-timesyncd.service': { desc: 'Network Time Synchronization', match: 'systemd-timesyncd' },
};

// ---------- unit files ----------

interface Parsed { get(section: string, key: string): string[]; has(section: string): boolean }
function parseUnit(text: string): Parsed {
  const sec: Record<string, Record<string, string[]>> = {};
  let cur = '';
  const raw = text.replace(/\\\n/g, ' ').split('\n');
  for (const l of raw) {
    const line = l.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const h = /^\[(.+)\]$/.exec(line);
    if (h) { cur = h[1]; sec[cur] ??= {}; continue; }
    const i = line.indexOf('=');
    if (i < 0 || !cur) continue;
    const k = line.slice(0, i).trim(), v = line.slice(i + 1).trim();
    const s = sec[cur];
    if (v === '') s[k] = [];
    else (s[k] ??= []).push(v);
  }
  return { get: (s, k) => sec[s]?.[k] ?? [], has: (s) => s in sec };
}

interface Disk { path: string; text: string; etc: boolean }
type Lookup = { masked: true } | ({ masked?: false } & Disk) | null;

function readDisk(m: Machine, unit: string): Lookup {
  const fs = m.fs;
  const etc = `/etc/systemd/system/${unit}`;
  let main: { path: string; etc: boolean } | null = null;
  try {
    const n = fs.lstat(etc);
    if (n.kind === 'link') {
      if (n.target === '/dev/null') return { masked: true };
      const target = fs.resolve('/etc/systemd/system', n.target);
      main = { path: target, etc: target.startsWith('/etc/') };
    } else if (n.kind === 'file') main = { path: etc, etc: true };
  } catch { /* not in /etc */ }
  if (!main) {
    const p = `/usr/lib/systemd/system/${unit}`;
    try { if (fs.lstat(p).kind === 'file') main = { path: p, etc: false }; } catch { /* no */ }
  }
  if (!main) return null;
  let text: string;
  try { text = fs.readFile(main.path, ROOT); } catch { return null; }
  const dir = `/etc/systemd/system/${unit}.d`;
  try {
    for (const f of fs.readdir(dir, ROOT).filter((x) => x.endsWith('.conf')).sort()) text += `\n${fs.readFile(`${dir}/${f}`, ROOT)}`;
  } catch { /* no drop-ins */ }
  return { ...main, text };
}

interface Unit {
  unit: string; key: string;
  masked: boolean; builtin: boolean;
  path: string; etc: boolean;
  desc: string; docs: string; type: string;
  pre: string[]; exec: string[]; reload: string[];
  user?: string; wd?: string; remain: boolean;
  wantedBy: string[]; aliases: string[]; hasInstall: boolean;
  /** The definition systemd has in memory differs from the file on disk. */
  stale: boolean;
}

/** Resolve a unit argument; null when no unit file exists (and it is not a base system unit). */
function loadUnit(m: Machine, unit: string, touch = true): Unit | null {
  const key = keyOf(unit);
  const b = BUILTIN[unit];
  const base = { unit, key, builtin: false, masked: false, etc: false, path: `/usr/lib/systemd/system/${unit}`, docs: '', type: 'simple', pre: [] as string[], exec: [] as string[], reload: [] as string[], remain: false, wantedBy: ['multi-user.target'], aliases: [] as string[], hasInstall: true, stale: false };
  const d = readDisk(m, unit);
  if (d && 'masked' in d && d.masked) return { ...base, masked: true, desc: hooks.get(key)?.unit.split(' - ').slice(1).join(' - ') || key };
  if (!d) {
    if (b) return { ...base, builtin: true, desc: b.desc };
    return null;
  }
  const loaded = (m.s.loadedUnits ??= {});
  if (touch && loaded[unit] === undefined) loaded[unit] = d.text;
  const stale = loaded[unit] !== undefined && loaded[unit] !== d.text;
  const p = parseUnit(loaded[unit] ?? d.text);
  const hookDesc = hooks.get(key)?.unit.split(' - ').slice(1).join(' - ');
  return {
    ...base, path: d.path, etc: d.etc, stale,
    desc: p.get('Unit', 'Description')[0] ?? hookDesc ?? unit,
    docs: p.get('Unit', 'Documentation').join(' '),
    type: (p.get('Service', 'Type')[0] ?? (p.get('Service', 'ExecStart').length || unit.endsWith('.socket') ? 'simple' : 'oneshot')).toLowerCase(),
    pre: p.get('Service', 'ExecStartPre'), exec: p.get('Service', 'ExecStart'), reload: p.get('Service', 'ExecReload'),
    user: p.get('Service', 'User')[0], wd: p.get('Service', 'WorkingDirectory')[0],
    remain: /^(yes|true|1|on)$/i.test(p.get('Service', 'RemainAfterExit')[0] ?? ''),
    wantedBy: p.get('Install', 'WantedBy').join(' ').split(/\s+/).filter(Boolean),
    aliases: p.get('Install', 'Alias').join(' ').split(/\s+/).filter(Boolean),
    hasInstall: p.has('Install') && (p.get('Install', 'WantedBy').length > 0 || p.get('Install', 'RequiredBy').length > 0 || p.get('Install', 'Alias').length > 0),
  };
}

const cleanCmd = (c: string): string => c.replace(/^[-@+!:]+/, '').replace(/["']/g, '');

// ---------- state ----------

/** Base system units are running from boot; everything else is inactive until state says otherwise. */
const stateOf = (m: Machine, key: string): ServiceState => m.s.services[key]
  ?? (BUILTIN[unitOfKey(key)] ? { active: true, enabled: true, startedAt: bootAt(m) } : { active: false, enabled: false, startedAt: null });
function ensure(m: Machine, key: string): ServiceState {
  return (m.s.services[key] ??= { ...stateOf(m, key) });
}
const sysv = (m: Machine, u: Unit): boolean => u.unit.endsWith('.service') && m.fs.exists(`/etc/init.d/${u.key}`);

function wantsLinks(m: Machine, unit: string): string[] {
  const out: string[] = [];
  try {
    for (const d of m.fs.readdir('/etc/systemd/system', ROOT)) {
      if (!/\.(wants|requires)$/.test(d)) continue;
      const p = `/etc/systemd/system/${d}/${unit}`;
      try { m.fs.lstat(p); out.push(p); } catch { /* no */ }
    }
  } catch { /* no dir */ }
  return out;
}
function aliasLinks(m: Machine, u: Unit): string[] {
  const out: string[] = [];
  try {
    for (const f of m.fs.readdir('/etc/systemd/system', ROOT)) {
      if (f === u.unit) continue;
      const n = m.fs.lstat(`/etc/systemd/system/${f}`);
      if (n.kind === 'link' && n.target === u.path) out.push(`/etc/systemd/system/${f}`);
    }
  } catch { /* no dir */ }
  return out;
}

function enabledState(m: Machine, u: Unit): 'enabled' | 'disabled' | 'static' | 'masked' {
  if (u.masked) return 'masked';
  if (u.builtin) return 'enabled';
  const s = m.s.services[u.key];
  if (s) return s.enabled ? 'enabled' : u.hasInstall || sysv(m, u) ? 'disabled' : 'static';
  if (!u.hasInstall) return 'static';
  return wantsLinks(m, u.unit).length ? 'enabled' : 'disabled';
}

// ---------- journal helpers (journal.ts) ----------
const pidIdent = (m: Machine, key: string): string => `${ID[key] ?? key}[${hooks.get(key)?.mainPid?.() ?? 1100 + Math.floor(m.now() / 1000) % 900}]`;

// ---------- start / stop machinery ----------

interface Failure { kind: NonNullable<ServiceState['failed']>['kind']; status: number; lines: { id: string; msg: string }[]; pre: boolean }

function findBinary(m: Machine, cmd: string): { path: string | null; err?: string } {
  const bin = cleanCmd(cmd).split(/\s+/)[0];
  if (!bin) return { path: null, err: 'No such file or directory' };
  const cands = bin.startsWith('/') ? [bin] : ['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'].map((d) => `${d}/${bin}`);
  for (const c of cands) {
    try {
      const n = m.fs.stat(c);
      if (n.kind !== 'file') continue;
      return (n.mode & 0o111) ? { path: c } : { path: c, err: 'Permission denied' };
    } catch { /* next */ }
  }
  return { path: null, err: 'No such file or directory' };
}

/** What stops this unit from starting right now, or null. */
function startProblem(m: Machine, u: Unit): Failure | null {
  const h = hooks.get(u.key);
  const v = h?.validate?.(m);
  if (v) {
    return { kind: 'exit-code', status: 1, pre: true, lines: [...v.split('\n').filter(Boolean).map((msg) => ({ id: pidIdent(m, u.key), msg })), { id: SD, msg: `${u.unit}: Control process exited, code=exited, status=1/FAILURE` }] };
  }
  if (!u.etc || u.builtin || u.type === 'target') return null;
  const spawn = (cmd: string, msg: string, status: number, kind: Failure['kind'], what: string, pre: boolean): Failure => {
    const bin = cleanCmd(cmd).split(/\s+/)[0];
    return { kind, status, pre, lines: [
      ...(kind === 'exec' ? [{ id: SD, msg: `${u.unit}: Failed to locate executable ${bin}: ${msg}` }] : []),
      { id: SD, msg: `${u.unit}: Failed at step ${what} spawning ${bin}: ${msg}` },
      { id: SD, msg: `${u.unit}: ${pre ? 'Control process' : 'Main process'} exited, code=exited, status=${status}/${what}` },
    ] };
  };
  const cmds = [...u.pre.map((c) => ({ c, pre: true })), ...u.exec.map((c) => ({ c, pre: false }))];
  for (const { c, pre } of cmds) {
    if (u.user && !getUser(m.fs, u.user)) return spawn(c, 'No such process', 217, 'user', 'USER', pre);
    if (u.wd && !m.fs.exists(u.wd.replace(/^[-!]/, '')) && !u.wd.startsWith('-')) return spawn(c, 'No such file or directory', 200, 'chdir', 'CHDIR', pre);
    if (c.startsWith('-')) continue;
    const b = findBinary(m, c);
    if (b.err) {
      const f = spawn(c, b.err, 203, 'exec', 'EXEC', pre);
      if (b.err === 'Permission denied') f.lines = f.lines.filter((l) => !l.msg.includes('Failed to locate'));
      return f;
    }
  }
  return null;
}

function applyFailure(m: Machine, u: Unit, f: Failure): void {
  for (const l of f.lines) journalAdd(m, u.unit, l.id, l.msg);
  journalAdd(m, u.unit, SD, `${u.unit}: Failed with result 'exit-code'.`, 'unit-failed');
  journalAdd(m, u.unit, SD, `Failed to start ${u.unit} - ${u.desc}.`, 'start-failed');
  const s = ensure(m, u.key);
  s.active = false; s.startedAt = null;
  s.failed = { kind: f.kind, status: f.status, at: m.now(), pid: 1100 + Math.floor(m.now() / 1000) % 900 };
}

const JOB_FAILED = (u: Unit): string => `Job for ${u.unit} failed because the control process exited with error code.\nSee "systemctl status ${u.unit}" and "journalctl -xeu ${u.unit}" for details.\n`;

/** Start a unit that is not active. Returns the stderr text on failure. */
function startNow(m: Machine, u: Unit): string | null {
  journalAdd(m, u.unit, SD, `Starting ${u.unit} - ${u.desc}...`, 'starting');
  const f = startProblem(m, u);
  if (f) { applyFailure(m, u, f); return JOB_FAILED(u); }
  const s = ensure(m, u.key);
  delete s.failed;
  const oneshot = u.type === 'oneshot' && !u.remain;
  s.active = !oneshot; s.startedAt = oneshot ? null : m.now();
  if (u.key === 'ssh') {
    journalAdd(m, u.unit, 'sshd[612]', `Server listening on 0.0.0.0 port ${sshPort(m)}.`);
    journalAdd(m, u.unit, 'sshd[612]', `Server listening on :: port ${sshPort(m)}.`);
  }
  journalAdd(m, u.unit, SD, oneshot ? `${u.unit}: Deactivated successfully.` : `Started ${u.unit} - ${u.desc}.`, oneshot ? undefined : 'started');
  if (oneshot) journalAdd(m, u.unit, SD, `Finished ${u.unit} - ${u.desc}.`);
  hooks.get(u.key)?.onStart?.(m);
  return null;
}

function stopNow(m: Machine, u: Unit): void {
  const s = ensure(m, u.key);
  if (s.active) {
    journalAdd(m, u.unit, SD, `Stopping ${u.unit} - ${u.desc}...`, 'stopping');
    journalAdd(m, u.unit, SD, `${u.unit}: Deactivated successfully.`);
    journalAdd(m, u.unit, SD, `Stopped ${u.unit} - ${u.desc}.`, 'stopped');
    hooks.get(u.key)?.onStop?.(m);
  }
  s.active = false; s.startedAt = null; delete s.failed;
}

/** Reload: validates first, keeps running on error. */
function reloadNow(m: Machine, u: Unit): string | null {
  journalAdd(m, u.unit, SD, `Reloading ${u.unit} - ${u.desc}...`);
  const h = hooks.get(u.key);
  const err = h?.validate?.(m) || (h?.onReload?.(m) ?? null);
  if (err) {
    for (const l of err.split('\n').filter(Boolean)) journalAdd(m, u.unit, pidIdent(m, u.key), l);
    journalAdd(m, u.unit, SD, `${u.unit}: Control process exited, code=exited, status=1/FAILURE`);
    journalAdd(m, u.unit, SD, `Reload failed for ${u.unit} - ${u.desc}.`);
    return JOB_FAILED(u);
  }
  journalAdd(m, u.unit, SD, `Reloaded ${u.unit} - ${u.desc}.`);
  return null;
}

// ---------- packages, boot ----------

onPackageInstalled((m, name) => {
  const msgs: string[] = [];
  for (const svc of CATALOG[name]?.services ?? []) {
    const unit = unitOfKey(svc);
    const d = readDisk(m, unit);
    if (d && !('masked' in d && d.masked)) (m.s.loadedUnits ??= {})[unit] = d.text;
    const u = loadUnit(m, unit);
    const s = m.s.services[svc];
    if (!u || !s) continue;
    delete m.s.journal?.[unit];
    s.active = false; s.startedAt = null;
    const err = startNow(m, u);
    if (err) msgs.push(err.trimEnd());
    else if (s.startedAt !== null) s.startedAt = m.now();
  }
  return msgs.length ? msgs.join('\n') : undefined;
});

onPackageRemoved((m, name) => {
  for (const svc of CATALOG[name]?.services ?? []) delete m.s.loadedUnits?.[unitOfKey(svc)];
});

onReboot((m) => {
  for (const unit of Object.keys(m.s.loadedUnits ?? {})) {
    const d = readDisk(m, unit);
    if (d && !('masked' in d && d.masked)) m.s.loadedUnits![unit] = d.text;
  }
  for (const [key, s] of Object.entries(m.s.services)) {
    if (!s.enabled) continue;
    const u = loadUnit(m, unitOfKey(key));
    if (!u || u.masked) { s.active = false; s.startedAt = null; continue; }
    s.active = false; s.startedAt = null;
    startNow(m, u);
  }
});

// ---------- processes ----------

const PROC_BUILTIN = new Set(['nginx', 'docker', 'postgresql', 'mysql', 'fail2ban', 'ssh', 'containerd']);
const execCmd = (u: Unit): string => cleanCmd(u.exec[0] ?? '').replace(/\$MAINPID|\$SSHD_OPTS/g, '').trim();

registerProcessProvider((m) => {
  const out: ReturnType<Parameters<typeof registerProcessProvider>[0]> = [];
  for (const [key, s] of Object.entries(m.s.services)) {
    if (!s.active || PROC_BUILTIN.has(key) || !key || SUFFIX.test(key)) continue;
    if (key === 'redis-server') {
      out.push({ user: 'redis', cmd: '/usr/bin/redis-server 127.0.0.1:6379', rss: 9200, vsz: 71000, stat: 'Ssl', start: s.startedAt ?? undefined, key: `svc:${key}@${s.startedAt}`, onKill: (mm) => { const x = mm.s.services[key]; if (x) { x.active = false; x.startedAt = null; } } });
      continue;
    }
    const u = loadUnit(m, unitOfKey(key), false);
    if (!u || u.builtin || !u.exec.length) continue;
    out.push({
      user: u.user ?? 'root', cmd: execCmd(u), stat: 'Ssl', start: s.startedAt ?? undefined, key: `svc:${key}@${s.startedAt}`,
      onKill: (mm) => { const x = mm.s.services[key]; if (x) { x.active = false; x.startedAt = null; } },
    });
  }
  return out;
});

function procsOf(m: Machine, u: Unit, sh: Shell | null): Proc[] {
  const all = procTable(m, sh);
  switch (u.key) {
    case 'nginx': return all.filter((p) => p.cmd.startsWith('nginx: '));
    case 'ssh': return all.filter((p) => p.cmd.includes('sshd: /usr/sbin/sshd -D'));
    case 'docker': return all.filter((p) => p.cmd.startsWith('/usr/bin/dockerd'));
    case 'containerd': return all.filter((p) => p.cmd === '/usr/bin/containerd');
    case 'postgresql': return all.filter((p) => p.cmd.startsWith('/usr/lib/postgresql') || p.cmd.startsWith('postgres: '));
    case 'mysql': return all.filter((p) => p.cmd === '/usr/sbin/mysqld');
    case 'fail2ban': return all.filter((p) => p.cmd.includes('fail2ban-server'));
    case 'redis-server': return all.filter((p) => p.cmd.startsWith('/usr/bin/redis-server'));
    default: {
      if (u.builtin) return all.filter((p) => p.cmd.includes(BUILTIN[u.unit].match));
      const want = execCmd(u);
      return all.filter((p) => p.cmd === want);
    }
  }
}

// ---------- time formatting ----------

function ago(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}min ${s % 60}s ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor(s % 3600 / 60)}min ago`;
  const d = Math.floor(s / 86400);
  if (d < 7) return `${d} day${d === 1 ? '' : 's'} ago`;
  if (d < 30) { const w = Math.floor(d / 7), r = d % 7; return `${w} week${w === 1 ? '' : 's'}${r ? ` ${r} day${r === 1 ? '' : 's'}` : ''} ago`; }
  const mo = Math.floor(d / 30);
  return `${mo} month${mo === 1 ? '' : 's'} ago`;
}
const stamp = (t: number): string => strftime('%a %Y-%m-%d %H:%M:%S UTC', t);
const memStr = (kb: number): string => (kb >= 1024 * 1024 ? `${(kb / 1048576).toFixed(1)}G` : kb >= 1024 ? `${(kb / 1024).toFixed(1)}M` : `${kb}.0K`);

// ---------- status ----------

const ESC = '\x1b[0m';
function activeLine(m: Machine, u: Unit, s: ServiceState, color: boolean): { text: string; code: number; dot: string } {
  const c = (code: string, t: string) => (color ? `\x1b[${code}m${t}${ESC}` : t);
  if (s.failed) return { text: `${c('0;1;31', 'failed')} (Result: exit-code) since ${stamp(s.failed.at)}; ${ago(m.now() - s.failed.at)}`, code: 3, dot: c('0;1;31', '×') };
  if (s.active) {
    const sub = u.unit.endsWith('.timer') ? 'waiting' : u.unit.endsWith('.socket') ? 'listening' : 'running';
    return { text: `${c('0;1;32', `active (${sub})`)} since ${stamp(s.startedAt ?? m.now())}; ${ago(m.now() - (s.startedAt ?? m.now()))}`, code: 0, dot: c('0;1;32', '●') };
  }
  const stopped = [...(m.s.journal?.[u.unit] ?? [])].reverse().find((e) => e.x === 'stopped' || e.msg.startsWith('Finished '));
  return { text: `inactive (dead)${stopped ? ` since ${stamp(stopped.at)}; ${ago(m.now() - stopped.at)}` : ''}`, code: 3, dot: '○' };
}

function renderStatus(ctx: Ctx, u: Unit): { text: string; code: number } {
  const m = ctx.m;
  const color = !!ctx.isatty;
  const s = stateOf(m, u.key);
  const a = activeLine(m, u, s, color);
  const L: string[] = [];
  L.push(`${a.dot} ${u.unit} - ${u.desc}`);
  if (u.masked) L.push(`     Loaded: masked (Reason: Unit ${u.unit} is masked.)`);
  else {
    L.push(`     Loaded: loaded (${u.path}; ${enabledState(m, u)}; preset: enabled)`);
  }
  L.push(`     Active: ${a.text}`);
  if (u.docs) L.push(`       Docs: ${u.docs}`);
  const procs = s.active ? procsOf(m, u, null) : [];
  const main = hooks.get(u.key)?.mainPid?.() ?? procs[0]?.pid;
  if (u.unit.endsWith('.socket')) {
    L.push('   Triggers: ● ssh.service');
    L.push(`     Listen: [::]:${sshPort(m)} (Stream)`);
    L.push('      Tasks: 0 (limit: 4613)');
    L.push('     Memory: 8.0K (peak: 256.0K)');
    L.push('        CPU: 2ms');
    L.push(`     CGroup: /system.slice/${u.unit}`);
  } else {
    const pid = main ?? s.failed?.pid ?? 1100;
    if (!u.builtin) {
      const forking = u.type === 'forking';
      const pres = u.pre;
      pres.forEach((c, i) => {
        const failedPre = s.failed && i === pres.length - 1 && !s.active && (s.failed.kind === 'exit-code' && s.failed.status === 1 || s.failed.status === 203);
        const code = failedPre ? `code=exited, status=${s.failed!.status}/${s.failed!.status === 203 ? 'EXEC' : 'FAILURE'}` : 'code=exited, status=0/SUCCESS';
        L.push(`    Process: ${s.failed?.pid ?? pid - 2 + i} ExecStartPre=${cleanCmd(c)} (${code})`);
      });
      if ((forking || s.failed?.kind === 'exec' || s.failed?.kind === 'user' || s.failed?.kind === 'chdir') && u.exec[0]) {
        const f = s.failed;
        const code = f && f.kind !== 'exit-code' ? `code=exited, status=${f.status}/${f.kind.toUpperCase()}` : 'code=exited, status=0/SUCCESS';
        if (!(f && pres.length && f.kind === 'exit-code')) L.push(`    Process: ${f?.pid ?? pid - 1} ExecStart=${cleanCmd(u.exec[0])} (${code})`);
      }
    }
    if (s.active && main !== undefined) {
      L.push(`   Main PID: ${main} (${procs[0]?.comm ?? u.key})`);
      L.push(`      Tasks: ${procs.length} (limit: 4613)`);
      L.push(`     Memory: ${memStr(Math.max(1, Math.round(procs.reduce((t, p) => t + p.rss, 0) / 2)))} (peak: ${memStr(Math.max(1, Math.round(procs.reduce((t, p) => t + p.rss, 0) / 2 * 1.1)))})`);
      L.push(`        CPU: ${10 + pid % 90}ms`);
      L.push(`     CGroup: /system.slice/${u.unit}`);
      procs.forEach((p, i) => {
        const last = i === procs.length - 1;
        const cmd = /^(nginx|sshd|postgres): /.test(p.cmd) ? `"${p.cmd}"` : p.cmd;
        L.push(`             ${last ? '└─' : '├─'}${p.pid} ${cmd}`);
      });
    } else if (s.failed) {
      const f = s.failed;
      if (f.kind !== 'exit-code' || !u.pre.length) L.push(`   Main PID: ${f.pid} (code=exited, status=${f.status}/${f.kind === 'exit-code' ? 'FAILURE' : f.kind.toUpperCase()})`);
      L.push(`        CPU: ${10 + f.pid % 40}ms`);
    } else if ((m.s.journal?.[u.unit] ?? []).some((e) => e.x === 'stopped')) L.push(`        CPU: ${10 + (m.now() / 1000 | 0) % 40}ms`);
  }
  L.push('');
  if (!canReadJournal(ctx)) ctx.err('Warning: some journal files were not opened due to insufficient permissions.\n');
  else {
    const e = entriesFor(m, u.unit, u.desc, s).slice(-10);
    for (const x of e) L.push(renderEntry(m, x, u.unit, false).trimEnd());
  }
  return { text: L.join('\n') + '\n', code: a.code };
}

// ---------- systemctl ----------

const STALE = (u: Unit): string => `Warning: The unit file, source configuration file or drop-ins of ${u.unit} changed on disk. Run 'systemctl daemon-reload' to reload units.\n`;

const NO_INSTALL = `The unit files have no installation config (WantedBy=, RequiredBy=, UpheldBy=,
Also=, or Alias= settings in the [Install] section, and DefaultInstance= for
template units). This means they are not meant to be enabled or disabled using systemctl.
 
Possible reasons for having these kinds of units are:
• A unit may be statically enabled by being symlinked from another unit's
  .wants/, .requires/, or .upholds/ directory.
• A unit's purpose may be to act as a helper for some other unit which has
  a requirement dependency on it.
• A unit may be started when needed via activation (socket, path, timer,
  D-Bus, udev, scripted systemctl call, ...).
• In case of template units, the unit is meant to be enabled with some
  instance name specified.
`;

const LONG_FLAGS = ['now', 'no-pager', 'full', 'no-ask-password', 'quiet', 'all', 'no-legend', 'failed', 'force', 'runtime', 'no-reload', 'plain', 'system', 'user', 'version', 'help', 'type', 'state', 'lines', 'output', 'property', 'signal', 'kill-who', 'no-block', 'value', 'show-types', 'reverse', 'check-inhibitors', 'dry-run', 'global', 'preset-mode', 'root', 'host', 'machine', 'job-mode', 'wait', 'timestamp', 'boot-loader-entry', 'message', 'firmware-setup', 'when'];
const LONG_VALUE = new Set(['type', 'state', 'lines', 'output', 'property', 'signal', 'kill-who', 'preset-mode', 'root', 'host', 'machine', 'job-mode', 'timestamp', 'message', 'when']);
const SHORT_FLAGS = 'tpasqlfHMnoPrh';
const SHORT_VALUE = 'tpsHMnoP';

interface SysOpts { flags: Set<string>; values: Record<string, string>; args: string[]; err?: string }
function parseSys(argv: string[]): SysOpts {
  const r: SysOpts = { flags: new Set(), values: {}, args: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { r.args.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const [name, v] = a.slice(2).split(/=(.*)/s);
      const hit = LONG_FLAGS.filter((f) => f === name);
      const cand = hit.length ? hit : LONG_FLAGS.filter((f) => f.startsWith(name));
      if (cand.length !== 1) { r.err = `systemctl: unrecognized option '${a}'`; return r; }
      const f = cand[0];
      if (LONG_VALUE.has(f)) { r.values[f] = v ?? argv[++i] ?? ''; r.flags.add(f); } else r.flags.add(f);
    } else if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const c = a[j];
        if (!SHORT_FLAGS.includes(c)) { r.err = `systemctl: invalid option -- '${c}'`; return r; }
        if (SHORT_VALUE.includes(c)) {
          const val = a.slice(j + 1) || argv[++i] || '';
          const long = { t: 'type', p: 'property', s: 'signal', n: 'lines', o: 'output', H: 'host', M: 'machine', P: 'property' }[c]!;
          r.values[long] = val; r.flags.add(long);
          break;
        }
        r.flags.add({ a: 'all', q: 'quiet', l: 'full', f: 'force', r: 'reverse', h: 'help' }[c] ?? c);
      }
    } else r.args.push(a);
  }
  return r;
}

const SYSTEMCTL_HELP = `systemctl [OPTIONS...] COMMAND ...

Query or send control commands to the system manager.

Unit Commands:
  list-units [PATTERN...]         List units currently in memory
  list-unit-files [PATTERN...]    List installed unit files
  start UNIT...                   Start (activate) one or more units
  stop UNIT...                    Stop (deactivate) one or more units
  reload UNIT...                  Reload one or more units
  restart UNIT...                 Start or restart one or more units
  try-restart UNIT...             Restart one or more units if active
  reload-or-restart UNIT...       Reload one or more units if possible,
                                  otherwise start or restart
  is-active PATTERN...            Check whether units are active
  is-failed [PATTERN...]          Check whether units are failed or system is degraded
  status [PATTERN|PID...]         Show runtime status of one or more units
  show [PATTERN|JOB...]           Show properties of one or more units/jobs or the manager
  cat PATTERN...                  Show files and drop-ins of specified units
  reset-failed [PATTERN...]       Reset failed state for all, one, or more units

Unit File Commands:
  enable [UNIT...|PATH...]        Enable one or more unit files
  disable UNIT...                 Disable one or more unit files
  is-enabled UNIT...              Check whether unit files are enabled
  mask UNIT...                    Mask one or more units
  unmask UNIT...                  Unmask one or more units

Manager State Commands:
  daemon-reload                   Reload systemd manager configuration

Options:
  -h --help           Show this help
     --version        Show package version
  -t --type=TYPE      List units of a particular type
     --state=STATE    List units with particular LOAD or SUB or ACTIVE state
     --failed         Shortcut for --state=failed
  -a --all            Show all units/properties, including dead/empty ones
     --now            Start or stop unit after enabling or disabling it
     --no-pager       Do not pipe output into a pager
  -q --quiet          Suppress output
  -l --full           Don't ellipsize unit names on output

See the systemctl(1) man page for details.
`;

const VERBS = ['start', 'stop', 'restart', 'reload', 'try-restart', 'reload-or-restart', 'try-reload-or-restart', 'force-reload', 'condrestart', 'status', 'show', 'cat', 'enable', 'disable', 'mask', 'unmask', 'is-active', 'is-enabled', 'is-failed', 'daemon-reload', 'daemon-reexec', 'reset-failed', 'list-units', 'list-unit-files', 'list-sockets', 'list-timers', 'kill', 'is-system-running', 'get-default', 'isolate', 'poweroff', 'reboot'];

async function systemctlMain(ctx: Ctx, argv: string[]): Promise<number> {
  const o = parseSys(argv);
  if (o.err) { ctx.err(`${o.err}\n`); return 1; }
  if (o.flags.has('version')) { ctx.out('systemd 255 (255.4-1ubuntu8)\n+PAM +AUDIT +SELINUX +APPARMOR +IMA +SMACK +SECCOMP +GCRYPT -GNUTLS +OPENSSL +ACL +BLKID +CURL +ELFUTILS +FIDO2 +IDN2 -IDN +IPTC +KMOD +LIBCRYPTSETUP +LIBFDISK +PCRE2 -PWQUALITY +P11KIT +QRENCODE +TPM2 +BZIP2 +LZ4 +XZ +ZLIB +ZSTD -BPF_FRAMEWORK -XKBCOMMON +UTMP +SYSVINIT default-hierarchy=unified\n'); return 0; }
  if (o.flags.has('help')) { ctx.out(SYSTEMCTL_HELP); return 0; }
  if (o.flags.has('user')) { ctx.err('Failed to connect to bus: No medium found\n'); return 1; }
  const verb = o.args[0] ?? 'list-units';
  const names = o.args.slice(1);
  if (!VERBS.includes(verb)) { ctx.err(`Unknown command verb ${verb}.\n`); return 1; }
  const m = ctx.m;
  const auth = { authed: false };

  switch (verb) {
    case 'start': case 'stop': case 'restart': case 'reload': case 'try-restart': case 'reload-or-restart': case 'try-reload-or-restart': case 'force-reload': case 'condrestart': {
      if (!names.length) { ctx.err('Too few arguments.\n'); return 1; }
      const word = verb === 'start' ? 'start' : verb === 'stop' ? 'stop' : verb === 'reload' ? 'reload' : 'restart';
      let code = 0;
      for (const n of names) {
        const unit = unitOf(n);
        const failedWord = `Failed to ${word} ${unit}`;
        const u = loadUnit(m, unit);
        if (!u) { ctx.err(`${failedWord}: Unit ${unit} not found.\n`); code = Math.max(code, 5); continue; }
        if (!(await polkit(ctx, 'manage-units', word, unit, failedWord, auth))) { code = Math.max(code, 1); continue; }
        if (u.masked && verb !== 'stop') { ctx.err(`${failedWord}: Unit ${unit} is masked.\n`); code = Math.max(code, 1); continue; }
        if (u.builtin) { ctx.note(`${unit} is a base system service; the lab does not simulate controlling it`); code = Math.max(code, 1); continue; }
        const s = stateOf(m, u.key);
        let err: string | null = null;
        if (verb === 'start') { if (!s.active) err = startNow(m, u); }
        else if (verb === 'stop') {
          if (u.unit === 'ssh.service' && stateOf(m, 'ssh.socket').active && s.active) ctx.err(`Stopping 'ssh.service', but its triggering units are still active:\nssh.socket\n`);
          stopNow(m, u);
        } else if (verb === 'restart') { stopNow(m, u); err = startNow(m, u); }
        else if (verb === 'try-restart' || verb === 'condrestart' || verb === 'try-reload-or-restart') {
          if (s.active) { if (verb === 'try-reload-or-restart') err = reloadNow(m, u); else { stopNow(m, u); err = startNow(m, u); } }
        } else if (verb === 'reload') {
          if (!s.active) { ctx.err(`${failedWord}: Unit ${unit} is not active.\n`); code = Math.max(code, 1); continue; }
          const h = hooks.get(u.key);
          if (u.etc && !u.reload.length && !h?.onReload) { ctx.err(`${failedWord}: Job type reload is not applicable for unit ${unit}.\n`); code = Math.max(code, 1); continue; }
          err = reloadNow(m, u);
        } else { // reload-or-restart, force-reload
          if (!s.active) err = startNow(m, u);
          else if (u.etc && !u.reload.length && !hooks.get(u.key)?.onReload) { stopNow(m, u); err = startNow(m, u); }
          else err = reloadNow(m, u);
        }
        if (err) { ctx.err(err); code = Math.max(code, 1); }
        if (u.stale) ctx.err(STALE(u));
      }
      return code;
    }
    case 'status': {
      if (!names.length) { ctx.note('systemctl status without a unit (the whole-system overview) is not simulated'); return 1; }
      let code = 0, first = true;
      for (const n of names) {
        const unit = unitOf(n);
        const u = loadUnit(m, unit);
        if (!u) { ctx.err(`Unit ${unit} could not be found.\n`); code = Math.max(code, 4); continue; }
        const r = renderStatus(ctx, u);
        if (!first) ctx.out('\n');
        first = false;
        ctx.out(r.text);
        if (u.stale) ctx.err(STALE(u));
        code = Math.max(code, r.code);
      }
      return code;
    }
    case 'is-active': case 'is-failed': {
      let code = verb === 'is-active' ? 3 : 1;
      const out: string[] = [];
      for (const n of names) {
        const u = loadUnit(m, unitOf(n), false);
        const s = u ? stateOf(m, u.key) : null;
        const st = !u || !s ? 'inactive' : s.failed ? 'failed' : s.active ? 'active' : 'inactive';
        out.push(!u && verb === 'is-failed' ? 'inactive' : st);
        if (verb === 'is-active' ? st === 'active' : st === 'failed') code = 0;
      }
      if (!o.flags.has('quiet')) ctx.out(out.join('\n') + (out.length ? '\n' : ''));
      return code;
    }
    case 'is-enabled': {
      let code = 1;
      for (const n of names) {
        const unit = unitOf(n);
        const u = loadUnit(m, unit, false);
        if (!u) { ctx.err(`Failed to get unit file state for ${unit}: No such file or directory\n`); code = 1; continue; }
        const st = enabledState(m, u);
        if (!o.flags.has('quiet')) ctx.out(`${st}\n`);
        if (st === 'enabled' || st === 'static') code = 0;
      }
      return code;
    }
    case 'enable': case 'disable': case 'mask': case 'unmask': {
      if (!names.length) { ctx.err('Too few arguments.\n'); return 1; }
      if (!(await polkit(ctx, 'manage-unit-files', verb, names[0], `Failed to ${verb} unit`, auth))) return 1;
      let code = 0;
      const toStart: Unit[] = [];
      for (const n of names) {
        const unit = unitOf(n);
        const u = loadUnit(m, unit);
        if (!u && verb !== 'mask') { ctx.err(`Failed to ${verb} unit: Unit file ${unit} does not exist.\n`); code = 1; continue; }
        if (verb === 'mask') {
          const link = `/etc/systemd/system/${unit}`;
          let had = false;
          try { m.fs.lstat(link); had = true; } catch { /* free */ }
          if (had) { try { if (m.fs.readlink(link) === '/dev/null') continue; } catch { /* a file */ } ctx.err(`Failed to mask unit: File ${link} already exists.\n`); code = 1; continue; }
          m.fs.mkdir('/etc/systemd/system', ROOT, { parents: true });
          m.fs.symlink('/dev/null', link, ROOT);
          ctx.err(`Created symlink ${link} → /dev/null.\n`);
          continue;
        }
        if (verb === 'unmask') {
          const link = `/etc/systemd/system/${unit}`;
          try { if (m.fs.readlink(link) === '/dev/null') { m.fs.unlink(link, ROOT); ctx.err(`Removed "${link}".\n`); } } catch { /* not masked */ }
          continue;
        }
        if (!u) continue;
        if (u.masked) { ctx.err(`Failed to ${verb} unit: Unit file /etc/systemd/system/${unit} is masked.\n`); code = 1; continue; }
        if (u.builtin) { ctx.note(`${unit} is a base system service; the lab does not simulate controlling it`); code = 1; continue; }
        const viaSysv = sysv(m, u);
        if (viaSysv) {
          ctx.err(`Synchronizing state of ${unit} with SysV service script with /usr/lib/systemd/systemd-sysv-install.\n`);
          ctx.err(`Executing: /usr/lib/systemd/systemd-sysv-install ${verb} ${u.key}\n`);
        }
        const s = ensure(m, u.key);
        if (verb === 'enable') {
          if (!u.hasInstall && !viaSysv) { ctx.err(NO_INSTALL); continue; }
          if (!wantsLinks(m, unit).length) {
            for (const t of u.wantedBy.length ? u.wantedBy : ['multi-user.target']) {
              const dir = `/etc/systemd/system/${t}.wants`;
              m.fs.mkdir(dir, ROOT, { parents: true });
              try { m.fs.symlink(u.path, `${dir}/${unit}`, ROOT); ctx.err(`Created symlink ${dir}/${unit} → ${u.path}.\n`); } catch { /* exists */ }
            }
          }
          for (const al of u.aliases) {
            const link = `/etc/systemd/system/${al}`;
            try { m.fs.symlink(u.path, link, ROOT); ctx.err(`Created symlink ${link} → ${u.path}.\n`); } catch { /* exists */ }
          }
          s.enabled = true;
          if (o.flags.has('now')) toStart.push(u);
        } else {
          if (!u.hasInstall && !viaSysv) { ctx.err(NO_INSTALL); continue; }
          for (const l of [...wantsLinks(m, unit), ...aliasLinks(m, u)]) { try { m.fs.unlink(l, ROOT); ctx.err(`Removed "${l}".\n`); } catch { /* gone */ } }
          s.enabled = false;
          if (o.flags.has('now')) { stopNow(m, u); }
        }
      }
      for (const u of toStart) {
        if (stateOf(m, u.key).active) continue;
        const err = startNow(m, u);
        if (err) { ctx.err(err); code = 1; }
      }
      return code;
    }
    case 'daemon-reload': case 'daemon-reexec': {
      if (!(await polkit(ctx, 'reload-daemon', 'reload', 'daemon', 'Failed to reload daemon', auth))) return 1;
      for (const unit of Object.keys(m.s.loadedUnits ?? {})) {
        const d = readDisk(m, unit);
        if (!d) delete m.s.loadedUnits![unit];
        else if (!('masked' in d && d.masked)) m.s.loadedUnits![unit] = d.text;
      }
      for (const h of reloadHooks) h(m);
      return 0;
    }
    case 'reset-failed': {
      if (!(await polkit(ctx, 'manage-units', 'reset-failed', names[0] ?? 'units', 'Failed to reset failed state of unit', auth))) return 1;
      for (const [k, s] of Object.entries(m.s.services)) if ((!names.length || names.some((n) => unitOf(n) === unitOfKey(k))) && s.failed) delete s.failed;
      return 0;
    }
    case 'cat': {
      let code = 0, first = true;
      for (const n of names) {
        const unit = unitOf(n);
        const d = readDisk(m, unit);
        if (!d || ('masked' in d && d.masked)) { ctx.err(`No files found for ${unit}.\n`); code = 1; continue; }
        if (!first) ctx.out('\n');
        first = false;
        ctx.out(`# ${d.path}\n${d.text.endsWith('\n') ? d.text : `${d.text}\n`}`);
      }
      return code;
    }
    case 'show': {
      const props = (o.values.property ?? '').split(',').filter(Boolean);
      for (const n of names) {
        const unit = unitOf(n);
        const u = loadUnit(m, unit, false);
        const s = stateOf(m, keyOf(unit));
        const procs = u && s.active ? procsOf(m, u, null) : [];
        const all: [string, string][] = [
          ['Id', unit], ['Names', unit], ['Description', u?.desc ?? unit],
          ['LoadState', u ? (u.masked ? 'masked' : 'loaded') : 'not-found'],
          ['ActiveState', s.failed ? 'failed' : s.active ? 'active' : 'inactive'],
          ['SubState', s.failed ? 'failed' : s.active ? 'running' : 'dead'],
          ['MainPID', String(hooks.get(keyOf(unit))?.mainPid?.() ?? procs[0]?.pid ?? 0)],
          ['FragmentPath', u && !u.masked ? u.path : ''],
          ['UnitFileState', u ? enabledState(m, u) : ''],
          ['ActiveEnterTimestamp', s.startedAt ? stamp(s.startedAt) : ''],
        ];
        for (const [k, v] of all) if (!props.length || props.includes(k)) ctx.out(o.flags.has('value') ? `${v}\n` : `${k}=${v}\n`);
      }
      return 0;
    }
    case 'list-units': case 'list-unit-files': return listUnits(ctx, o, verb === 'list-unit-files');
    case 'is-system-running': ctx.out('running\n'); return 0;
    case 'get-default': ctx.out('multi-user.target\n'); return 0;
    case 'poweroff': case 'reboot': return shellOf(ctx).runLine(verb === 'reboot' ? 'reboot' : 'poweroff');
    default:
      ctx.note(`systemctl ${verb} is not simulated in this lab`);
      return 1;
  }
}

function listUnits(ctx: Ctx, o: SysOpts, files: boolean): number {
  const m = ctx.m;
  const type = (o.values.type ?? '').split(',').filter(Boolean);
  const wantType = (u: string) => !type.length || type.some((t) => u.endsWith(`.${t}`));
  const all = o.flags.has('all');
  const unitSet = new Set<string>();
  for (const k of Object.keys(m.s.services)) unitSet.add(unitOfKey(k));
  for (const k of Object.keys(BUILTIN)) unitSet.add(k);
  if (files) for (const d of ['/usr/lib/systemd/system', '/etc/systemd/system']) { try { for (const f of m.fs.readdir(d, ROOT)) if (SUFFIX.test(f)) unitSet.add(f); } catch { /* no dir */ } }
  const units = [...unitSet].filter(wantType).sort();
  if (files) {
    const rows: string[][] = [];
    for (const x of units) { const u = loadUnit(m, x, false); if (u) rows.push([x, enabledState(m, u), 'enabled']); }
    const w0 = Math.max(9, ...rows.map((r) => r[0].length)), w1 = Math.max(5, ...rows.map((r) => r[1].length));
    ctx.out(`${'UNIT FILE'.padEnd(w0)} ${'STATE'.padEnd(w1)} PRESET\n`);
    for (const r of rows) ctx.out(`${r[0].padEnd(w0)} ${r[1].padEnd(w1)} ${r[2]}\n`);
    ctx.out(`\n${rows.length} unit files listed.\n`);
    return 0;
  }
  const filter = o.flags.has('failed') ? ['failed'] : (o.values.state ?? '').split(',').filter(Boolean);
  const rows: { name: string; load: string; active: string; sub: string; desc: string; bad: boolean }[] = [];
  for (const x of units) {
    const u = loadUnit(m, x, false);
    if (!u) continue;
    const s = stateOf(m, u.key);
    const sub = s.failed ? 'failed' : x.endsWith('.socket') && s.active ? 'running' : x.endsWith('.timer') && s.active ? 'waiting' : s.active ? 'running' : 'dead';
    const act = s.failed ? 'failed' : s.active ? 'active' : 'inactive';
    if (filter.length ? !filter.some((f) => [act, sub, 'loaded'].includes(f)) : !all && !s.active && !s.failed) continue;
    rows.push({ name: x, load: 'loaded', active: act, sub, desc: u.desc, bad: !!s.failed });
  }
  const w0 = Math.max(4, ...rows.map((r) => r.name.length)), w3 = Math.max(3, ...rows.map((r) => r.sub.length));
  const mark = (r: { bad: boolean }) => (r.bad ? (ctx.isatty ? '\x1b[0;1;31m●\x1b[0m' : '●') : ' ');
  ctx.out(`  ${'UNIT'.padEnd(w0)} LOAD   ACTIVE ${'SUB'.padEnd(w3)} DESCRIPTION\n`);
  for (const r of rows) ctx.out(`${mark(r)} ${r.name.padEnd(w0)} ${r.load.padEnd(6)} ${r.active.padEnd(6)} ${r.sub.padEnd(w3)} ${r.desc}\n`);
  ctx.out(`\nLegend: LOAD   → Reflects whether the unit definition was properly loaded.\n        ACTIVE → The high-level unit activation state, i.e. generalization of SUB.\n        SUB    → The low-level unit activation state, values depend on unit type.\n\n${rows.length} loaded units listed.${all || filter.length ? '' : ' Pass --all to see loaded but inactive units, too.'}\nTo show all installed unit files use 'systemctl list-unit-files'.\n`);
  return 0;
}

register('systemctl', (ctx) => systemctlMain(ctx, ctx.argv.slice(1)), { pkg: 'systemd', path: '/usr/bin/systemctl' });

// ---------- service ----------

register('service', async (ctx) => {
  const a = ctx.argv.slice(1);
  if (a[0] === '--status-all') {
    const m = ctx.m;
    let names: string[] = [];
    try { names = m.fs.readdir('/etc/init.d', ROOT).sort(); } catch { /* none */ }
    for (const n of names) {
      if (!m.s.services[n] && !BUILTIN[unitOfKey(n)] && !readDisk(m, unitOfKey(n))) ctx.err(` [ ? ]  ${n}\n`);
      else ctx.out(` [ ${stateOf(m, n).active ? '+' : '-'} ]  ${n}\n`);
    }
    return 0;
  }
  if (a.length < 1 || a[0] === '--help' || a[0] === '-h') {
    ctx.err('Usage: service < option > | --status-all | [ service_name [ command | --full-restart ] ]\n');
    return 1;
  }
  const [name, cmd] = a;
  if (!cmd) { ctx.err(`Usage: /etc/init.d/${name} {start|stop|status|restart|reload|force-reload}\n`); return 1; }
  const map: Record<string, string> = { start: 'start', stop: 'stop', restart: 'restart', reload: 'reload', 'force-reload': 'force-reload', status: 'status', 'try-restart': 'try-restart', condrestart: 'try-restart', '--full-restart': 'restart' };
  const verb = map[cmd];
  if (!verb) { ctx.err(`Usage: /etc/init.d/${name} {start|stop|status|restart|reload|force-reload}\n`); return 1; }
  return systemctlMain(ctx, [verb, name]);
}, { pkg: 'systemd', path: '/usr/sbin/service' });

// ---------- journalctl ----------

register('journalctl', async (ctx) => {
  const m = ctx.m;
  const units: string[] = [];
  const idents: string[] = [];
  let n: number | null = null;
  const f = new Set<string>();
  const argv = ctx.argv.slice(1);
  const bad = (t: string) => { ctx.err(`${t}\n`); return 1; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const [name, v] = a.slice(2).split(/=(.*)/s);
      const val = () => v ?? argv[++i] ?? '';
      switch (name) {
        case 'unit': units.push(val()); break;
        case 'lines': { const x = v ?? (/^\d+$/.test(argv[i + 1] ?? '') ? argv[++i] : '10'); n = x === 'all' ? null : Number(x); if (x !== 'all' && !Number.isInteger(n)) return bad(`Failed to parse lines '${x}'`); f.add('n'); break; }
        case 'follow': f.add('f'); break;
        case 'catalog': f.add('x'); break;
        case 'pager-end': f.add('e'); break;
        case 'no-pager': case 'quiet': case 'all': case 'full': case 'utc': case 'no-hostname': case 'merge': case 'system': case 'boot':
          if (name === 'quiet') f.add('q'); break;
        case 'reverse': f.add('r'); break;
        case 'identifier': idents.push(val()); break;
        case 'since': case 'until': case 'priority': case 'output': case 'grep': case 'cursor': case 'lines-from':
          val(); ctx.note(`option --${name} is not simulated in this lab`); break;
        default: return bad(`journalctl: unrecognized option '${a}'`);
      }
    } else if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const c = a[j];
        const val = () => { const r = a.slice(j + 1) || argv[++i] || ''; j = a.length; return r; };
        if (c === 'u') units.push(val());
        else if (c === 'n') { const rest = a.slice(j + 1); j = a.length; const x = rest || (/^\d+$/.test(argv[i + 1] ?? '') ? argv[++i] : '10'); n = Number(x); if (!Number.isInteger(n)) return bad(`Failed to parse lines '${x}'`); f.add('n'); }
        else if (c === 't') idents.push(val());
        else if ('SUpogc'.includes(c)) { val(); ctx.note(`option -${c} is not simulated in this lab`); }
        else if ('fxeqrbalkm'.includes(c)) f.add(c);
        else return bad(`journalctl: invalid option -- '${c}'`);
      }
    } else if (a.startsWith('_SYSTEMD_UNIT=')) units.push(a.slice(14));
    else if (!a.startsWith('/') && !/^[A-Z_]+=/.test(a)) return bad(`Failed to add match '${a}': Invalid argument`);
  }
  const unitNames = units.map(unitOf);
  const readable = canReadJournal(ctx);
  if (!readable && !f.has('q')) ctx.err("Hint: You are currently not seeing messages from other users and the system.\n      Users in groups 'adm', 'systemd-journal' can see all messages.\n      Pass -q to turn off this notice.\n");
  const explain = f.has('x');
  const collect = (): { e: JournalEntry; unit: string }[] => {
    if (!readable) return [];
    const set = unitNames.length ? unitNames : [...new Set([...Object.keys(m.s.journal ?? {}), ...Object.keys(m.s.services).map(unitOfKey), ...Object.keys(BUILTIN)])];
    const out: { e: JournalEntry; unit: string; i: number }[] = [];
    set.forEach((unit) => entriesFor(m, unit, loadUnit(m, unit, false)?.desc ?? unit, stateOf(m, keyOf(unit))).forEach((e, i) => { if (!idents.length || idents.includes(e.id.replace(/\[\d+\]$/, ''))) out.push({ e, unit, i }); }));
    out.sort((x, y) => x.e.at - y.e.at || (x.e.seq ?? 0) - (y.e.seq ?? 0) || x.i - y.i);
    return out;
  };
  let rows = collect();
  const follow = f.has('f');
  const limit = n !== null ? n : follow ? 10 : f.has('e') ? 1000 : null;
  if (limit !== null) rows = rows.slice(Math.max(0, rows.length - limit));
  if (!rows.length && !follow) { ctx.out('-- No entries --\n'); return 0; }
  const shown = f.has('r') ? [...rows].reverse() : rows;
  if (!rows.length) ctx.out('-- No entries --\n');
  for (const r of shown) ctx.out(renderEntry(m, r.e, r.unit, explain));
  if (!follow) return 0;
  let last = Math.max(0, ...rows.map((r) => r.e.seq ?? 0));
  const sh = shellOf(ctx);
  for (;;) {
    if (ctx.tty.interrupted()) return 130;
    await sh.delay(200);
    await ctx.tty.yield();
    if (ctx.tty.interrupted()) return 130;
    const fresh = collect().filter((r) => (r.e.seq ?? 0) > last);
    for (const r of fresh) { ctx.out(renderEntry(m, r.e, r.unit, explain)); last = Math.max(last, r.e.seq ?? 0); }
  }
}, { pkg: 'systemd', path: '/usr/bin/journalctl' });
