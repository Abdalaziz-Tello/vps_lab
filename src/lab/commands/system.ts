// System information and power: uname, hostname(ctl), uptime, date, free, timedatectl, lsb_release,
// env, printenv, reboot, shutdown.
import type { Ctx } from '../types';
import type { Machine } from '../core/machine';
import { register } from '../shell/registry';
import { parseFlags } from '../core/flags';
import { shellQuote } from '../shell/exec';
import { flagProblems, spec } from './util';
import { isRoot, shellOf } from './session';

const KERNEL = '6.8.0-45-generic';
const KERNEL_BUILD = '#45-Ubuntu SMP PREEMPT_DYNAMIC Fri Aug 30 12:02:04 UTC 2024';
export const SERVER_IP = '203.0.113.10';

export function hostnameOf(m: Machine): string {
  try { return m.fs.readFile('/etc/hostname', { uid: 0, gid: 0, groups: [0] }).split('\n')[0].trim() || 'vps'; } catch { return 'vps'; }
}

const p2 = (n: number) => String(n).padStart(2, '0');
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** strftime for the specifiers people actually use (always UTC). */
export function strftime(fmt: string, ms: number): string {
  const d = new Date(ms);
  const Y = d.getUTCFullYear(), M = d.getUTCMonth(), D = d.getUTCDate(), h = d.getUTCHours(), mi = d.getUTCMinutes(), s = d.getUTCSeconds(), wd = d.getUTCDay();
  const yday = Math.floor((ms - Date.UTC(Y, 0, 1)) / 86_400_000) + 1;
  const map: Record<string, string> = {
    Y: String(Y), y: p2(Y % 100), m: p2(M + 1), d: p2(D), e: String(D).padStart(2, ' '), H: p2(h), I: p2(h % 12 || 12), M: p2(mi), S: p2(s),
    p: h < 12 ? 'AM' : 'PM', A: DAYS[wd], a: DAYS[wd].slice(0, 3), B: MONTHS_LONG[M], b: MONTHS_LONG[M].slice(0, 3), h: MONTHS_LONG[M].slice(0, 3),
    Z: 'UTC', z: '+0000', s: String(Math.floor(ms / 1000)), N: '000000000', j: String(yday).padStart(3, '0'), u: String(wd || 7), w: String(wd),
    n: '\n', t: '\t', '%': '%',
    F: `${Y}-${p2(M + 1)}-${p2(D)}`, T: `${p2(h)}:${p2(mi)}:${p2(s)}`, D: `${p2(M + 1)}/${p2(D)}/${p2(Y % 100)}`, R: `${p2(h)}:${p2(mi)}`,
  };
  map.c = `${map.a} ${map.b} ${map.e} ${map.T} ${Y}`;
  map.x = map.D;
  map.X = map.T;
  return fmt.replace(/%([A-Za-z%])/g, (all, c: string) => map[c] ?? all);
}

// ---------- uptime / boot time ----------

export function bootAt(m: Machine): number {
  return m.s.session.bootAt ?? (m.s.services.ssh?.startedAt ?? m.now()) - 12 * 60_000;
}

function uptimeShort(secs: number): string {
  const mins = Math.floor(secs / 60);
  const days = Math.floor(mins / 1440);
  const hm = mins % 1440;
  const part = hm >= 60 ? `${Math.floor(hm / 60)}:${p2(hm % 60)}` : `${hm} min`;
  return days ? `${days} day${days === 1 ? '' : 's'}, ${part}` : part;
}

function uptimePretty(secs: number): string {
  const mins = Math.floor(secs / 60);
  const d = Math.floor(mins / 1440), h = Math.floor((mins % 1440) / 60), mm = mins % 60;
  const bits: string[] = [];
  if (d) bits.push(`${d} day${d === 1 ? '' : 's'}`);
  if (h) bits.push(`${h} hour${h === 1 ? '' : 's'}`);
  if (mm || !bits.length) bits.push(`${mm} minute${mm === 1 ? '' : 's'}`);
  return `up ${bits.join(', ')}`;
}

/** Seconds since boot. */
export const uptimeSecs = (m: Machine): number => Math.max(0, Math.floor((m.now() - bootAt(m)) / 1000));

register('uptime', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('uptime', 'ps', 'phsV', { long: ['pretty', 'since'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const m = ctx.m;
  const secs = uptimeSecs(m);
  if (f.flags.has('p') || f.flags.has('pretty')) { ctx.out(uptimePretty(secs) + '\n'); return 0; }
  if (f.flags.has('s') || f.flags.has('since')) { ctx.out(strftime('%F %T', bootAt(m)) + '\n'); return 0; }
  ctx.out(` ${strftime('%T', m.now())} up ${uptimeShort(secs)},  1 user,  load average: 0.00, 0.01, 0.00\n`);
  return 0;
}, { pkg: 'procps' });

// ---------- uname / hostname / hostnamectl ----------

register('uname', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('uname', 'asnrvmpio', 'asnrvmpio', { long: ['all', 'kernel-name', 'nodename', 'kernel-release', 'kernel-version', 'machine', 'processor', 'hardware-platform', 'operating-system'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  if (f.args.length) { ctx.err(`uname: extra operand ‘${f.args[0]}’\nTry 'uname --help' for more information.\n`); return 1; }
  const has = (s: string, l: string) => f.flags.has(s) || f.flags.has(l);
  const all = has('a', 'all');
  const parts: string[] = [];
  if (all || has('s', 'kernel-name') || f.flags.size === 0) parts.push('Linux');
  if (all || has('n', 'nodename')) parts.push(hostnameOf(ctx.m));
  if (all || has('r', 'kernel-release')) parts.push(KERNEL);
  if (all || has('v', 'kernel-version')) parts.push(KERNEL_BUILD);
  if (all || has('m', 'machine')) parts.push('x86_64');
  if (all || has('p', 'processor')) parts.push('x86_64');
  if (all || has('i', 'hardware-platform')) parts.push('x86_64');
  if (all || has('o', 'operating-system')) parts.push('GNU/Linux');
  ctx.out(parts.join(' ') + '\n');
  return 0;
}, { pkg: 'coreutils' });

register('hostname', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('hostname', 'sfIid', 'sfIidaAyvbF', { invalid: (x) => `hostname: invalid option -- '${x}'\nUsage: hostname [-b] {hostname|-F file}         set host name (from file)\n       hostname [-a|-A|-d|-f|-i|-I|-s|-y]       display formatted name\n       hostname                                 display host name` }));
  if (f.error) { ctx.err(f.error + '\n'); return 1; }
  for (const n of f.notes) ctx.note(n);
  const name = hostnameOf(ctx.m);
  if (f.args.length) {
    if (!isRoot(ctx)) { ctx.err('hostname: you must be root to change the host name\n'); return 1; }
    ctx.note('changing the transient hostname is not simulated; use `hostnamectl set-hostname`');
    return 1;
  }
  if (f.flags.has('I') || f.flags.has('i')) ctx.out(f.flags.has('I') ? `${SERVER_IP} \n` : `${SERVER_IP}\n`);
  else if (f.flags.has('s')) ctx.out(name.split('.')[0] + '\n');
  else if (f.flags.has('d')) ctx.out(name.includes('.') ? name.slice(name.indexOf('.') + 1) + '\n' : '\n');
  else ctx.out(name + '\n');
  return 0;
}, { pkg: 'hostname' });

const MACHINE_ID = '3f1d5c2a8e7b4d09a6c1f0e92b7d4a18';
const BOOT_ID = 'b7a9c4e0d2f94c61a3e85d17f0c2b94e';

register('hostnamectl', async (ctx) => {
  const args = ctx.argv.slice(1).filter((a) => !a.startsWith('--'));
  const sub = args[0] ?? 'status';
  if (sub === 'set-hostname') {
    const name = args[1];
    if (!name) { ctx.err('Argument required.\n'); return 1; }
    if (!isRoot(ctx)) { ctx.err('Could not set static hostname: Interactive authentication required.\n'); return 1; }
    if (!/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(name) || name.length > 64) { ctx.err(`Could not set property: Invalid hostname '${name}'\n`); return 1; }
    ctx.m.fs.writeFile('/etc/hostname', name + '\n', ctx.cred);
    return 0;
  }
  if (sub === 'hostname') { ctx.out(hostnameOf(ctx.m) + '\n'); return 0; }
  if (sub !== 'status') { ctx.err(`Unknown command verb '${sub}'.\n`); return 1; }
  const rows: [string, string][] = [
    ['Static hostname', hostnameOf(ctx.m)], ['Icon name', 'computer-vm'], ['Chassis', 'vm 🖴'], ['Machine ID', MACHINE_ID], ['Boot ID', BOOT_ID],
    ['Virtualization', 'kvm'], ['Operating System', 'Ubuntu 24.04.1 LTS'], ['Kernel', `Linux ${KERNEL}`], ['Architecture', 'x86-64'],
    ['Hardware Vendor', 'QEMU'], ['Hardware Model', 'Standard PC _Q35 + ICH9, 2009_'], ['Firmware Version', '1.16.3-debian-1.16.3-2'],
  ];
  ctx.out(rows.map(([k, v]) => `${k.padStart(16)}: ${v}`).join('\n') + '\n');
  return 0;
}, { pkg: 'systemd' });

// ---------- date / timedatectl ----------

register('date', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('date', 'uIR', 'uIRrdfsj', {
    long: ['utc', 'universal', 'rfc-email'], longOptional: ['iso-8601'], realWithValue: 'dfrs', realLong: ['date', 'file', 'reference', 'set'],
  }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const now = ctx.m.now();
  const fmtArg = f.args.find((a) => a.startsWith('+'));
  const other = f.args.find((a) => !a.startsWith('+'));
  if (other) { ctx.err(`date: invalid date ‘${other}’\n`); return 1; }
  if (fmtArg) { ctx.out(strftime(fmtArg.slice(1), now) + '\n'); return 0; }
  if (f.flags.has('R') || f.flags.has('rfc-email')) { ctx.out(strftime('%a, %d %b %Y %T %z', now) + '\n'); return 0; }
  if (f.flags.has('I') || f.flags.has('iso-8601')) {
    const kind = f.values['iso-8601'] ?? 'date';
    ctx.out(strftime(kind === 'seconds' ? '%FT%T+00:00' : kind === 'minutes' ? '%FT%R+00:00' : '%F', now) + '\n');
    return 0;
  }
  ctx.out(strftime('%a %b %e %H:%M:%S %Z %Y', now) + '\n');
  return 0;
}, { pkg: 'coreutils' });

register('timedatectl', async (ctx) => {
  const sub = ctx.argv.slice(1).filter((a) => !a.startsWith('--'))[0] ?? 'status';
  if (sub !== 'status') {
    ctx.note(`timedatectl ${sub} is not simulated in this lab`);
    return 1;
  }
  const now = ctx.m.now();
  const t = strftime('%a %Y-%m-%d %H:%M:%S UTC', now);
  const rows: [string, string][] = [
    ['Local time', t], ['Universal time', t], ['RTC time', strftime('%a %Y-%m-%d %H:%M:%S', now)], ['Time zone', 'Etc/UTC (UTC, +0000)'],
    ['System clock synchronized', 'yes'], ['NTP service', 'active'], ['RTC in local TZ', 'no'],
  ];
  ctx.out(rows.map(([k, v]) => `${k.padStart(25)}: ${v}`).join('\n') + '\n');
  return 0;
}, { pkg: 'systemd' });

// ---------- lsb_release ----------

register('lsb_release', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('lsb_release', 'idrcasv', 'idrcasvh', { long: ['id', 'description', 'release', 'codename', 'all', 'short', 'version'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const has = (s: string, l: string) => f.flags.has(s) || f.flags.has(l);
  const short = has('s', 'short');
  const all = has('a', 'all');
  if (has('v', 'version')) { ctx.out('No LSB modules are available.\n'); return 0; }
  const rows: [string, string, boolean][] = [
    ['Distributor ID', 'Ubuntu', all || has('i', 'id')], ['Description', 'Ubuntu 24.04.1 LTS', all || has('d', 'description')],
    ['Release', '24.04', all || has('r', 'release')], ['Codename', 'noble', all || has('c', 'codename')],
  ];
  const shown = rows.filter((r) => r[2]);
  if (all || !shown.length) ctx.err('No LSB modules are available.\n');
  if (!shown.length) return 0;
  ctx.out(shown.map(([k, v]) => (short ? v : `${k}:\t${v}`)).join('\n') + '\n');
  return 0;
}, { pkg: 'lsb-release' });

// ---------- free ----------

const MEM = { total: 1008500, free: 412304, shared: 1052, buffCache: 325720, available: 681092 };

function human(kb: number, si: boolean): string {
  const base = si ? 1000 : 1024;
  const units = si ? ['B', 'k', 'M', 'G', 'T'] : ['B', 'Ki', 'Mi', 'Gi', 'Ti'];
  let v = kb * 1024;
  let i = 0;
  while (v >= base && i < 4) { v /= base; i++; }
  return i === 0 ? `${Math.round(v)}B` : v < 10 ? `${v.toFixed(1)}${units[i]}` : `${Math.round(v)}${units[i]}`;
}

register('free', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), spec('free', 'hbkmgtw', 'hbkmgtwlsc', { realWithValue: 'sc', long: ['human', 'bytes', 'kibi', 'mebi', 'gibi', 'total', 'si'] }));
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const has = (s: string, l: string) => f.flags.has(s) || f.flags.has(l);
  const used = MEM.total - MEM.available;
  const si = f.flags.has('si');
  const fmt = (kb: number): string => {
    if (has('h', 'human')) return human(kb, si);
    if (has('b', 'bytes')) return String(kb * 1024);
    if (has('m', 'mebi')) return String(Math.floor(kb / 1024));
    if (has('g', 'gibi')) return String(Math.floor(kb / 1048576));
    return String(kb);
  };
  const col = (s: string) => s.padStart(12);
  const row = (label: string, vals: number[]) => label.padEnd(8) + vals.map((v) => col(fmt(v))).join('');
  const head = ' '.repeat(8) + ['total', 'used', 'free', 'shared', 'buff/cache', 'available'].map(col).join('');
  const lines = [head, row('Mem:', [MEM.total, used, MEM.free, MEM.shared, MEM.buffCache, MEM.available]), row('Swap:', [0, 0, 0])];
  if (has('t', 'total')) lines.push(row('Total:', [MEM.total, used, MEM.free + 0]));
  ctx.out(lines.join('\n') + '\n');
  return 0;
}, { pkg: 'procps' });

// ---------- env / printenv ----------

register('env', async (ctx) => {
  const a = ctx.argv.slice(1);
  const assigns: [string, string][] = [];
  let i = 0;
  for (; i < a.length; i++) {
    if (a[i] === '-i' || a[i] === '-u' || a[i] === '-0') {
      ctx.note(`option ${a[i]} is not simulated in this lab`);
      if (a[i] === '-u') i++;
      continue;
    }
    if (a[i] === '--') { i++; break; }
    if (a[i].startsWith('-') && a[i].length > 1) {
      ctx.err(`env: invalid option -- '${a[i].replace(/^-+/, '')[0]}'\nTry 'env --help' for more information.\n`);
      return 125;
    }
    const eq = a[i].indexOf('=');
    if (eq > 0) { assigns.push([a[i].slice(0, eq), a[i].slice(eq + 1)]); continue; }
    break;
  }
  const cmd = a.slice(i);
  if (!cmd.length) {
    const env: Record<string, string> = { ...ctx.env, _: '/usr/bin/env' };
    for (const [k, v] of assigns) env[k] = v;
    ctx.out(Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
    return 0;
  }
  const prefix = assigns.map(([k, v]) => `${k}=${shellQuote([v])}`).join(' ');
  return ctx.sh.run(`${prefix}${prefix ? ' ' : ''}${shellQuote(cmd)}`);
}, { pkg: 'coreutils' });

register('printenv', async (ctx) => {
  const names = ctx.argv.slice(1).filter((x) => !x.startsWith('-'));
  const env: Record<string, string> = { ...ctx.env, _: '/usr/bin/printenv' };
  if (!names.length) { ctx.out(Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') + '\n'); return 0; }
  let st = 0;
  for (const n of names) {
    if (n in env) ctx.out(env[n] + '\n');
    else st = 1;
  }
  return st;
}, { pkg: 'coreutils' });

// ---------- reboot / shutdown ----------

const rebootHooks: ((m: Machine) => void)[] = [];

/**
 * Later tasks (services, pm2, docker) register what a reboot does to their state; the lab UI notes the time.
 * @returns unsubscribe (a lab that is torn down, e.g. on a language change, must not leave its hook behind).
 */
export function onReboot(fn: (m: Machine) => void): () => void {
  rebootHooks.push(fn);
  return () => { const i = rebootHooks.indexOf(fn); if (i >= 0) rebootHooks.splice(i, 1); };
}

/** Machine-side effects of a reboot: services with `enabled` start, the others stop; sudo timestamps vanish. */
export function rebootMachine(m: Machine): void {
  const t = m.now();
  for (const s of Object.values(m.s.services)) {
    s.active = s.enabled;
    s.startedAt = s.enabled ? t : null;
  }
  m.s.session.sudoUntil = {};
  m.s.session.bootAt = t;
  for (const h of rebootHooks) h(m);
}

async function powerCommand(ctx: Ctx, what: 'reboot' | 'poweroff'): Promise<number> {
  if (!isRoot(ctx)) {
    ctx.err(`Failed to set wall message, ignoring: Interactive authentication required.\nFailed to ${what === 'reboot' ? 'reboot' : 'power off'} system via logind: Interactive authentication required.\nFailed to open initctl fifo: Permission denied\nFailed to talk to init daemon.\n`);
    return 1;
  }
  const host = hostnameOf(ctx.m);
  ctx.out(`\nBroadcast message from root@${host} on pts/0 (${strftime('%a %Y-%m-%d %H:%M:%S UTC', ctx.m.now())}):\n\nThe system will ${what === 'reboot' ? 'reboot' : 'power off'} now!\n\n`);
  if (what === 'poweroff') ctx.note('the lab server restarts instead of powering off');
  rebootMachine(ctx.m);
  ctx.err(`Connection to ${SERVER_IP} closed by remote host.\nConnection to ${SERVER_IP} closed.\n`);
  shellOf(ctx).closed = true;
  return 0;
}

register('reboot', (ctx) => powerCommand(ctx, 'reboot'), { pkg: 'systemd', path: '/usr/sbin/reboot' });
register('poweroff', (ctx) => powerCommand(ctx, 'poweroff'), { pkg: 'systemd', path: '/usr/sbin/poweroff' });
register('halt', (ctx) => powerCommand(ctx, 'poweroff'), { pkg: 'systemd', path: '/usr/sbin/halt' });

register('shutdown', async (ctx) => {
  const a = ctx.argv.slice(1);
  const flags = a.filter((x) => x.startsWith('-')).join('');
  const when = a.find((x) => !x.startsWith('-'));
  if (flags.includes('c')) return 0;
  if (when !== 'now') {
    ctx.note("scheduled shutdown is not simulated; use 'shutdown -r now'");
    return 1;
  }
  return powerCommand(ctx, flags.includes('r') ? 'reboot' : 'poweroff');
}, { pkg: 'systemd', path: '/usr/sbin/shutdown' });
