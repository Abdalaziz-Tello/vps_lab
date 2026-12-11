// pm2 5.4.2 (installed with `npm install -g pm2`): start/list/stop/restart/delete/logs/save/startup/resurrect.
// Apps live in m.s.pm2; an online app with a port owns a listener `pm2:<name>` and answers HTTP through appResponse.
import type { Cred, Ctx } from '../types';
import type { Machine } from '../core/machine';
import { register } from '../shell/registry';
import { registerResponder } from '../sim/http';
import { getUser } from '../core/users';
import { shellOf } from './session';
import { procTable, pm2Cmd } from './procs';
import { onReboot } from './system';
import { journalAdd } from './services';
import { baseName } from './util';
import { npmErrText, appResponse, detectPort, dropStaleHolds, firstLog, launchCheck, npmPrefix, npxPrograms, readPkg } from './node';
import { scrubEnv } from '../sync/scrub'; // dump.pm2 is a saved file: secret-named values as '[secret]'

const ROOT: Cred = { uid: 0, gid: 0, groups: [0] };
const VERSION = '5.4.2';
type App = Machine['s']['pm2'][number];
const MAX_RESTARTS = 15;

const read = (m: Machine, p: string): string | null => { try { return m.fs.readFile(p, ROOT); } catch { return null; } };
const hash = (s: string): number => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h; };
const idOf = (m: Machine, a: App): number => a.id ?? Math.max(0, m.s.pm2.indexOf(a));

registerResponder('pm2', (req, m) => {
  const a = m.s.pm2.find((x) => x.status === 'online' && x.port === req.port);
  return a ? appResponse(m, a, req) : null;
});

/** Listeners follow the apps: one `pm2:<name>` per online app with a port. */
export function syncPm2Listeners(m: Machine): void {
  m.s.listeners = m.s.listeners.filter((l) => !l.owner.startsWith('pm2:'))
    .concat(m.s.pm2.filter((a) => a.status === 'online' && a.port !== null).map((a) => ({ port: a.port!, owner: `pm2:${a.name}` })));
}

/** Removes apps from pm2 the way `pm2 delete` does. */
export function deletePm2Apps(m: Machine, apps: App[]): void {
  m.s.pm2 = m.s.pm2.filter((x) => !apps.includes(x));
  syncPm2Listeners(m);
}

// ---------- launching ----------

interface Spec { name: string; script: string; cwd: string; args?: string; env?: Record<string, string> }
interface Outcome { status: App['status']; port: number | null; crash?: string; out?: string }

function launchApp(m: Machine, cred: Cred, baseEnv: Record<string, string>, s: Spec): Outcome {
  const env = { ...baseEnv, ...s.env };
  let file: string | null = null;
  if (s.script === 'npm') {
    const pkg = readPkg(m.fs, s.cwd);
    const words = (s.args ?? 'start').trim().split(/\s+/);
    if (words[0] === 'run') words.shift();
    const name = words[0] || 'start';
    const scripts = pkg && pkg !== 'bad' ? pkg.scripts ?? {} : {};
    const cmd = scripts[name] ?? (name === 'start' && read(m, `${s.cwd}/server.js`) !== null ? 'node server.js' : undefined);
    if (cmd === undefined) return { status: 'errored', port: null, crash: npmErrText(m, [`Missing script: "${name}"`, '', 'To see a list of scripts, run:', '  npm run']) };
    const t = /\b(?:node|nodemon)\s+(?:-\S+\s+)*([^\s&|;]+\.(?:c|m)?js)\b/.exec(cmd)?.[1];
    if (!t) {
      const port = detectPort(m.fs, s.cwd, env);
      if (port !== null && m.s.listeners.some((l) => l.port === port)) return { status: 'errored', port, crash: `Error: listen EADDRINUSE: address already in use :::${port}\n` };
      return { status: 'online', port };
    }
    file = m.fs.resolve(s.cwd, t);
  } else file = m.fs.resolve(s.cwd, s.script);
  const r = launchCheck(m, { cred, env }, s.cwd, file, env);
  if (r.kind === 'crash') return { status: 'errored', port: r.port ?? null, crash: r.text };
  if (r.kind === 'none') return { status: 'online', port: null };
  return { status: 'online', port: r.port, out: firstLog(m.fs, file, r.port) ?? undefined };
}

const pm2Dir = (home: string): string => `${home}/.pm2`;
function writeLogs(m: Machine, cred: Cred, home: string, name: string, o: Outcome): void {
  try {
    const dir = `${pm2Dir(home)}/logs`;
    if (!m.fs.exists(dir)) m.fs.mkdir(dir, cred, { parents: true, mode: 0o755 });
    m.fs.writeFile(`${dir}/${name}-out.log`, o.out ? `${o.out}\n` : '', cred, { mode: 0o644 });
    m.fs.writeFile(`${dir}/${name}-error.log`, o.crash ?? '', cred, { mode: 0o644 });
  } catch { /* no home to write to */ }
}
function pm2Log(m: Machine, cred: Cred, home: string, text: string): void {
  const stamp = new Date(m.now()).toISOString().slice(0, 19);
  try { m.fs.appendLog(`${pm2Dir(home)}/pm2.log`, `${stamp}: PM2 log: ${text}\n`, cred); } catch { /* ignore */ }
}

function applyOutcome(a: App, o: Outcome, now: number): void {
  a.status = o.status;
  a.port = o.port;
  if (o.status === 'errored') a.restarts = MAX_RESTARTS;
  a.startedAt = o.status === 'online' ? now : undefined;
}

function startOne(ctx: Ctx, s: Spec): App {
  const m = ctx.m;
  const o = launchApp(m, ctx.cred, ctx.env, s);
  const pkg = readPkg(m.fs, s.cwd);
  const ids = m.s.pm2.map((a) => idOf(m, a));
  const app: App = {
    name: s.name, script: s.script, cwd: s.cwd, port: o.port, status: o.status, restarts: 0,
    id: ids.length ? Math.max(...ids) + 1 : 0, args: s.args, env: s.env, user: ctx.user,
    version: pkg && pkg !== 'bad' && pkg.version ? pkg.version : undefined,
  };
  applyOutcome(app, o, m.now());
  m.s.pm2.push(app);
  syncPm2Listeners(m);
  writeLogs(m, ctx.cred, ctx.home, s.name, o);
  pm2Log(m, ctx.cred, ctx.home, `App [${s.name}:${app.id}] starting in -fork mode-`);
  pm2Log(m, ctx.cred, ctx.home, `App [${s.name}:${app.id}] ${o.status === 'online' ? 'online' : 'errored'}`);
  return app;
}

function restartOne(ctx: Ctx, a: App): void {
  const m = ctx.m;
  a.status = 'stopped';
  syncPm2Listeners(m);
  const o = launchApp(m, ctx.cred, ctx.env, { name: a.name, script: a.script, cwd: a.cwd, args: a.args, env: a.env });
  applyOutcome(a, o, m.now());
  if (o.status === 'online') a.restarts += 1;
  syncPm2Listeners(m);
  writeLogs(m, ctx.cred, ctx.home, a.name, o);
  pm2Log(m, ctx.cred, ctx.home, `App [${a.name}:${idOf(m, a)}] ${o.status === 'online' ? 'online' : 'errored'}`);
}

// ---------- the table ----------

const HEAD: [string, number][] = [['id', 2], ['name', 18], ['namespace', 11], ['version', 7], ['mode', 7], ['pid', 8], ['uptime', 6], ['↺', 4], ['status', 9], ['cpu', 8], ['mem', 8], ['user', 8], ['watching', 8]];
const COLOR: Record<App['status'], string> = { online: '\x1b[32m\x1b[1m', stopped: '\x1b[31m\x1b[1m', errored: '\x1b[31m\x1b[1m' };

function uptime(ms: number): string {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}D`;
}

function table(ctx: Ctx, apps: App[]): string {
  const m = ctx.m;
  const procs = procTable(m, shellOf(ctx));
  const used = new Map<string, number>();
  const rows = apps.map((a) => {
    const cmd = pm2Cmd(a);
    const online = a.status === 'online';
    let pid = 0;
    if (online) {
      const n = used.get(cmd) ?? 0;
      used.set(cmd, n + 1);
      pid = procs.filter((p) => p.cmd === cmd)[n]?.pid ?? 700 + hash(a.name) % 3000;
    }
    const mem = online ? `${(38 + hash(a.name + a.cwd) % 300 / 10).toFixed(1)}mb` : '0b';
    return [String(idOf(m, a)), a.name, 'default', a.version ?? 'N/A', 'fork', String(pid), online ? uptime(m.now() - (a.startedAt ?? m.now())) : '0', String(a.restarts), a.status, '0%', mem, a.user ?? ctx.user, 'disabled'];
  });
  const widths = HEAD.map(([h, w], i) => (rows.length ? Math.max(w, ...rows.map((r) => r[i].length)) : h.length));
  const bar = (l: string, mid: string, r: string) => l + widths.map((w) => '─'.repeat(w + 2)).join(mid) + r + '\n';
  const cell = (t: string, i: number, color = '') => ` ${color}${t}${color ? '\x1b[22m\x1b[39m' : ''}${' '.repeat(widths[i] - t.length)} `;
  let out = bar('┌', '┬', '┐');
  out += '│' + HEAD.map(([h], i) => cell(h, i, '\x1b[1m\x1b[36m')).join('│') + '│\n';
  out += bar('├', '┼', '┤');
  for (const r of rows) out += '│' + r.map((t, i) => cell(t, i, i === 8 ? COLOR[t as App['status']] : '')).join('│') + '│\n';
  return out + bar('└', '┴', '┘');
}

// ---------- targets ----------

function pick(m: Machine, arg: string): App[] {
  if (arg === 'all') return [...m.s.pm2];
  if (/^\d+$/.test(arg)) return m.s.pm2.filter((a) => idOf(m, a) === +arg);
  return m.s.pm2.filter((a) => a.name === arg);
}
const idsText = (m: Machine, apps: App[]): string => `[ ${apps.map((a) => idOf(m, a)).join(', ')} ]`;

function action(ctx: Ctx, verb: 'stop' | 'restart' | 'reload' | 'delete', targets: string[]): number {
  const m = ctx.m;
  if (!targets.length) { ctx.err(`[PM2][ERROR] Process or Namespace  not found\n`); return 1; }
  let code = 0;
  for (const t of targets) {
    const apps = pick(m, t);
    if (!apps.length) {
      if (t === 'all') ctx.out('[PM2][WARN] No process found\n');
      else { ctx.err(`[PM2][ERROR] Process or Namespace ${t} not found\n`); code = 1; }
      continue;
    }
    const act = verb === 'stop' ? 'stopProcessId' : verb === 'delete' ? 'deleteProcessId' : verb === 'reload' ? 'reloadProcessId' : 'restartProcessId';
    if (verb === 'restart') ctx.out('Use --update-env to update environment variables\n');
    ctx.out(`[PM2] Applying action ${act} on app [${t}](ids: ${idsText(m, apps)})\n`);
    for (const a of apps) {
      const id = idOf(m, a);
      if (verb === 'stop') { a.status = 'stopped'; a.startedAt = undefined; syncPm2Listeners(m); pm2Log(m, ctx.cred, ctx.home, `App [${a.name}:${id}] exited with code [0] via signal [SIGINT]`); }
      else if (verb === 'delete') deletePm2Apps(m, [a]);
      else restartOne(ctx, a);
      ctx.out(`[PM2] [${a.name}](${id}) ✓\n`);
    }
  }
  ctx.out(table(ctx, m.s.pm2));
  return code;
}

// ---------- start ----------

const ECOSYSTEM = /(?:ecosystem|pm2)?\.?config\.(?:c|m)?js$|\.config\.json$|^ecosystem\.\w+$/;
const grab = (block: string, key: string): string | undefined => new RegExp(`['"]?${key}['"]?\\s*:\\s*['"]([^'"]*)['"]`).exec(block)?.[1];

function parseEcosystem(text: string, dir: string, fs: Machine['fs']): Spec[] {
  const parts = text.split(/(?=['"]?\bname['"]?\s*:)/).slice(1);
  const blocks = parts.length ? parts : [text];
  return blocks.map((b) => {
    const script = grab(b, 'script') ?? 'server.js';
    const cwd = grab(b, 'cwd') ? fs.resolve(dir, grab(b, 'cwd')!) : dir;
    const port = /['"]?PORT['"]?\s*:\s*['"]?(\d+)/.exec(b)?.[1];
    return { name: grab(b, 'name') ?? baseName(script).replace(/\.(c|m)?js$/, ''), script, cwd, args: grab(b, 'args'), env: port ? { PORT: port } : undefined };
  });
}

const PM2_VALUE_FLAGS = new Set(['-i', '--instances', '--interpreter', '--env', '--max-memory-restart', '--cron', '--cron-restart', '-o', '--output', '-e', '--error', '--log', '--node-args', '--namespace', '--cwd', '--kill-timeout']);
const PM2_BOOL_FLAGS = new Set(['--watch', '-w', '--update-env', '--no-autorestart', '--merge-logs', '--time', '--no-daemon', '--silent', '-s', '--wait-ready', '--no-treekill']);

function start(ctx: Ctx, args: string[]): number {
  const m = ctx.m;
  let name: string | undefined;
  const pos: string[] = [];
  let after: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { after = args.slice(i + 1); break; }
    if (a === '--name' || a === '-n') name = args[++i];
    else if (a.startsWith('--name=')) name = a.slice(7);
    else if (PM2_VALUE_FLAGS.has(a)) { ctx.note(`option ${a} is not simulated in this lab`); return 1; }
    else if (a.startsWith('--') && PM2_VALUE_FLAGS.has(a.split('=')[0])) { ctx.note(`option ${a.split('=')[0]} is not simulated in this lab`); return 1; }
    else if (PM2_BOOL_FLAGS.has(a)) { ctx.note(`option ${a} is not simulated in this lab`); return 1; }
    else if (a.startsWith('-')) { ctx.err(`error: unknown option \`${a}'\n`); return 1; }
    else pos.push(a);
  }
  const [target, ...extra] = pos;
  if (!target) { ctx.err('[PM2][ERROR] File ecosystem.config.js not found\n'); return 1; }
  if (!target.includes('/') && !/\.\w+$/.test(target) && target !== 'npm' && pick(m, target).length) return action(ctx, 'restart', [target]);
  const first = target.split(/\s+/);
  if (first.length > 1 && first[0] === 'npm') { after = [...first.slice(1), ...after]; }
  const script = first[0];
  if (ECOSYSTEM.test(baseName(script))) {
    const file = m.fs.resolve(ctx.cwd, script);
    const text = read(m, file);
    if (text === null) { ctx.err(`[PM2][ERROR] File ${script} not found\n`); return 1; }
    const specs = parseEcosystem(text, file.slice(0, file.lastIndexOf('/')) || '/', m.fs);
    ctx.out(`[PM2][WARN] Applications ${specs.map((s) => s.name).join(', ')} not running, starting...\n`);
    for (const s of specs) {
      syncPm2Listeners(m);
      const app = startOne(ctx, s);
      ctx.out(`[PM2] App [${s.name}] launched (1 instances)\n`);
      void app;
    }
    ctx.out(table(ctx, m.s.pm2));
    return 0;
  }
  syncPm2Listeners(m);
  let spec: Spec;
  if (script === 'npm') {
    spec = { name: name ?? 'npm', script: 'npm', cwd: ctx.cwd, args: [...after, ...extra].join(' ') || 'start' };
    ctx.out(`[PM2] Starting /usr/bin/npm in fork_mode (1 instance)\n`);
  } else {
    const file = m.fs.resolve(ctx.cwd, script);
    if (read(m, file) === null) { ctx.err(`[PM2][ERROR] Script not found: ${file}\n`); return 1; }
    if (!/\.(c|m)?js$/.test(file)) { ctx.note('pm2 only starts JavaScript apps and npm scripts in this lab'); return 1; }
    spec = { name: name ?? baseName(file).replace(/\.(c|m)?js$/, ''), script: file, cwd: file.slice(0, file.lastIndexOf('/')) || '/', args: after.join(' ') || undefined };
    ctx.out(`[PM2] Starting ${file} in fork_mode (1 instance)\n`);
  }
  startOne(ctx, spec);
  ctx.out('[PM2] Done.\n');
  ctx.out(table(ctx, m.s.pm2));
  return 0;
}

// ---------- logs ----------

async function logs(ctx: Ctx, args: string[]): Promise<number> {
  const m = ctx.m;
  let lines = 15;
  const names: string[] = [];
  let stream = true;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--lines' && /^\d+$/.test(args[i + 1] ?? '')) lines = +args[++i];
    else if (args[i] === '--nostream') stream = false;
    else if (!args[i].startsWith('-')) names.push(args[i]);
  }
  const apps = names.length ? names.flatMap((n) => pick(m, n)) : m.s.pm2;
  const dir = pm2Dir(ctx.home);
  const w = Math.max(...apps.map((a) => a.name.length), 0);
  const prefix = (a: App, err: boolean) => `${idOf(m, a)}|${a.name.padEnd(w)} | ${err ? '' : ''}`;
  const files: { path: string; a?: App; err: boolean; seen: number }[] = [{ path: `${dir}/pm2.log`, err: false, seen: 0 }];
  for (const a of apps) { files.push({ path: `${dir}/logs/${a.name}-out.log`, a, err: false, seen: 0 }, { path: `${dir}/logs/${a.name}-error.log`, a, err: true, seen: 0 }); }
  ctx.out(`[TAILING] Tailing last ${lines} lines for [${names.length ? names.join(',') : 'all'}] processes (change the value with --lines option)\n`);
  const fmt = (f: typeof files[number], t: string) => t.split('\n').filter(Boolean).map((l) => (f.a ? `${prefix(f.a, f.err)}${l}` : `PM2        | ${l}`)).join('\n') + '\n';
  for (const f of files) {
    const t = read(m, f.path);
    if (t === null) continue;
    f.seen = t.length;
    const last = t.split('\n').filter(Boolean).slice(-lines).join('\n');
    ctx.out(`${f.path} last ${lines} lines:\n`);
    if (last) ctx.out(fmt(f, last));
    ctx.out('\n');
  }
  if (!stream) return 0;
  const sh = shellOf(ctx);
  while (!ctx.tty.interrupted()) {
    await sh.delay(200);
    await ctx.tty.yield();
    for (const f of files) {
      const t = read(m, f.path);
      if (t !== null && t.length > f.seen) { ctx.out(fmt(f, t.slice(f.seen))); f.seen = t.length; }
    }
  }
  return 130;
}

// ---------- save / resurrect / startup ----------

export const pm2DumpPath = (home: string): string => `${pm2Dir(home)}/dump.pm2`;

function save(ctx: Ctx): number {
  const m = ctx.m;
  ctx.out('[PM2] Saving current process list...\n');
  try {
    if (!m.fs.exists(pm2Dir(ctx.home))) m.fs.mkdir(pm2Dir(ctx.home), ctx.cred, { parents: true, mode: 0o755 });
    const list = m.s.pm2.map((a) => ({
      name: a.name, script: a.script, cwd: a.cwd, args: a.args, env: a.env && scrubEnv(a.env), stopped: a.status === 'stopped',
    }));
    m.fs.writeFile(pm2DumpPath(ctx.home), JSON.stringify(list, null, 2), ctx.cred, { mode: 0o644 });
  } catch { ctx.err(`[PM2][ERROR] Permission denied: ${pm2DumpPath(ctx.home)}\n`); return 1; }
  ctx.out(`[PM2] Successfully saved in ${pm2DumpPath(ctx.home)}\n`);
  return 0;
}

interface Saved extends Spec { stopped?: boolean }
function restore(m: Machine, cred: Cred, home: string, env: Record<string, string>, user: string, say?: (s: string) => void): boolean {
  const text = read(m, pm2DumpPath(home));
  if (text === null) return false;
  let list: Saved[];
  try { list = JSON.parse(text); } catch { return false; }
  for (const s of list) {
    if (m.s.pm2.some((a) => a.name === s.name && a.script === s.script)) continue;
    syncPm2Listeners(m);
    const o: Outcome = s.stopped ? { status: 'stopped', port: null } : launchApp(m, cred, env, s);
    const ids = m.s.pm2.map((a) => idOf(m, a));
    const app: App = { name: s.name, script: s.script, cwd: s.cwd, args: s.args, env: s.env, port: o.port, status: o.status, restarts: 0, id: ids.length ? Math.max(...ids) + 1 : 0, user };
    applyOutcome(app, o, m.now());
    m.s.pm2.push(app);
    syncPm2Listeners(m);
    writeLogs(m, cred, home, s.name, o);
    say?.(`[PM2] Process ${s.script === 'npm' ? '/usr/bin/npm' : s.script} restored\n`);
  }
  return true;
}

const unitText = (m: Machine, user: string, home: string): string => {
  const bin = `${npmPrefix(m)}/lib/node_modules/pm2/bin/pm2`;
  return `[Unit]\nDescription=PM2 process manager\nDocumentation=https://pm2.keymetrics.io/\nAfter=network.target\n\n[Service]\nType=forking\nUser=${user}\nLimitNOFILE=infinity\nLimitNPROC=infinity\nLimitCORE=infinity\nEnvironment=PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/games:/usr/local/games:/snap/bin:/usr/bin\nEnvironment=PM2_HOME=${home}/.pm2\nPIDFile=${home}/.pm2/pm2.pid\nRestart=on-failure\n\nExecStart=${bin} resurrect\nExecReload=${bin} reload all\nExecStop=${bin} kill\n\n[Install]\nWantedBy=multi-user.target\n`;
};

function startup(ctx: Ctx, args: string[]): number {
  const m = ctx.m;
  let user = ctx.user, home = ctx.home;
  const explicit = args.filter((a) => !a.startsWith('-'));
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-u') user = args[++i] ?? user;
    else if (args[i] === '--hp') home = args[++i] ?? home;
  }
  if (args.includes('-u') && !args.includes('--hp')) home = getUser(m.fs, user)?.home ?? `/home/${user}`;
  const sys = explicit.find((a) => a !== user && a !== home);
  if (sys && sys !== 'systemd') { ctx.note(`pm2 startup ${sys} is not simulated in this lab (only systemd)`); return 1; }
  ctx.out('[PM2] Init System found: systemd\n');
  const bin = `${npmPrefix(m)}/lib/node_modules/pm2/bin/pm2`;
  if (ctx.cred.uid !== 0) {
    ctx.out(`[PM2] To setup the Startup Script, copy/paste the following command:\nsudo env PATH=$PATH:/usr/bin ${bin} startup systemd -u ${user} --hp ${home}\n`);
    return 0;
  }
  const svc = `pm2-${user}`;
  const unit = `${svc}.service`;
  const path = `/etc/systemd/system/${unit}`;
  const text = unitText(m, user, home);
  ctx.out(`Platform systemd\nTemplate\n${text}Target path\n${path}\nCommand list\n[ 'systemctl enable ${svc}' ]\n[PM2] Writing init configuration in ${path}\n[PM2] Making script booting at startup...\n[PM2] [-] Executing: systemctl daemon-reload...\n[PM2] [v] Command successfully executed.\n[PM2] [-] Executing: systemctl enable ${svc}...\n[PM2] [v] Command successfully executed.\n+---------------------------------------+\n[PM2] Freeze a process list on reboot via:\n$ pm2 save\n\n[PM2] Remove init script via:\n$ pm2 unstartup systemd\n`);
  m.fs.writeFile(path, text, ROOT, { mode: 0o644 });
  const wants = '/etc/systemd/system/multi-user.target.wants';
  m.fs.mkdir(wants, ROOT, { parents: true, mode: 0o755 });
  try { m.fs.unlink(`${wants}/${unit}`, ROOT); } catch { /* none yet */ }
  m.fs.symlink(path, `${wants}/${unit}`, ROOT);
  (m.s.loadedUnits ??= {})[unit] = text;
  m.s.services[svc] = { active: true, enabled: true, startedAt: m.now() };
  journalAdd(m, unit, 'systemd[1]', 'Starting pm2-' + user + '.service - PM2 process manager...', 'starting');
  journalAdd(m, unit, 'systemd[1]', 'Started pm2-' + user + '.service - PM2 process manager.', 'started');
  return 0;
}

function unstartup(ctx: Ctx): number {
  const m = ctx.m;
  const svc = `pm2-${ctx.user}`;
  const unit = `${svc}.service`;
  if (ctx.cred.uid !== 0) {
    ctx.out(`[PM2] Init System found: systemd\n[PM2] To unsetup the Startup Script, copy/paste the following command:\nsudo env PATH=$PATH:/usr/bin ${npmPrefix(m)}/lib/node_modules/pm2/bin/pm2 unstartup systemd -u ${ctx.user} --hp ${ctx.home}\n`);
    return 0;
  }
  for (const p of [`/etc/systemd/system/multi-user.target.wants/${unit}`, `/etc/systemd/system/${unit}`]) { try { m.fs.unlink(p, ROOT); } catch { /* absent */ } }
  delete m.s.services[svc];
  delete m.s.loadedUnits?.[unit];
  ctx.out('[PM2] Init System found: systemd\n[PM2] Removing init script...\n[PM2] [v] Command successfully executed.\n[PM2] Init file disabled.\n');
  return 0;
}

// A reboot kills the pm2 daemon with everything it ran; a `pm2-<user>` service that is enabled brings back the saved list.
onReboot((m) => {
  m.s.pm2 = [];
  syncPm2Listeners(m);
  dropStaleHolds(m);
  for (const [key, s] of Object.entries(m.s.services)) {
    if (!key.startsWith('pm2-') || !s.enabled) continue;
    const user = key.slice(4);
    const home = getUser(m.fs, user)?.home ?? '/root';
    restore(m, ROOT, home, {}, user);
  }
});

// ---------- the command ----------

const REAL_PM2 = new Set(['describe', 'show', 'monit', 'jlist', 'prettylist', 'flush', 'reloadLogs', 'update', 'ping', 'env', 'info', 'scale', 'reset', 'pull', 'deploy', 'link', 'unlink', 'install', 'uninstall', 'module:generate', 'sendSignal', 'trigger', 'serve', 'ecosystem', 'init', 'send', 'attach', 'plus', 'login', 'register', 'open', 'dashboard', 'dash', 'gc', 'inspect', 'profile:mem', 'profile:cpu', 'report', 'multistart', 'logrotate', 'slist']);
async function pm2(ctx: Ctx): Promise<number> {
  const m = ctx.m;
  const [sub, ...rest] = ctx.argv.slice(1);
  if (sub === '-v' || sub === '--version') { ctx.out(`${VERSION}\n`); return 0; }
  if (sub === undefined || sub === 'help' || sub === '-h' || sub === '--help') {
    ctx.out(`\n                        -------------\n\n__/\\\\\\\\\\\\\\\\\\\\\\\\\\____/\\\\\\\\____________/\\\\\\\\____/\\\\\\\\\\\\\\\\\\_____\n _\\/\\\\\\/////////\\\\\\_\\/\\\\\\\\\\\\________/\\\\\\\\\\\\__/\\\\\\///////\\\\\\___\n\n                        Runtime Edition\n\n        PM2 is a Production Process Manager for Node.js applications\n                     with a built-in Load Balancer.\n\n                Start and Daemonize any application:\n                $ pm2 start app.js\n\n                List all processes:\n                $ pm2 list\n\n                Stop, restart or delete:\n                $ pm2 stop|restart|delete <name|id|all>\n\n                Display logs:\n                $ pm2 logs\n\n                Startup script and save:\n                $ pm2 startup\n                $ pm2 save\n\n`);
    return 0;
  }
  dropStaleHolds(m);
  // first use starts the daemon, which makes ~/.pm2
  if (sub !== 'unstartup' && !m.fs.exists(`${pm2Dir(ctx.home)}/pm2.log`)) {
    try {
      m.fs.mkdir(`${pm2Dir(ctx.home)}/logs`, ctx.cred, { parents: true, mode: 0o755 });
      m.fs.writeFile(`${pm2Dir(ctx.home)}/pm2.log`, '', ctx.cred, { mode: 0o644 });
      ctx.out(`[PM2] Spawning PM2 daemon with pm2_home=${pm2Dir(ctx.home)}\n[PM2] PM2 Successfully daemonized\n`);
    } catch { /* read-only home */ }
  }
  syncPm2Listeners(m);
  switch (sub) {
    case 'list': case 'ls': case 'l': case 'status': ctx.out(table(ctx, m.s.pm2)); return 0;
    case 'start': return start(ctx, rest);
    case 'stop': case 'restart': case 'reload': case 'delete': case 'del': return action(ctx, sub === 'del' ? 'delete' : sub, rest.filter((a) => !a.startsWith('-')));
    case 'logs': case 'log': return logs(ctx, rest);
    case 'save': case 'dump': return save(ctx);
    case 'resurrect': {
      ctx.out('[PM2] Resurrecting\n');
      if (!read(m, pm2DumpPath(ctx.home))) { ctx.out('[PM2][WARN] No processes saved; DUMP file doesn\'t exist\n'); return 1; }
      ctx.out(`[PM2] Restoring processes located in ${pm2DumpPath(ctx.home)}\n`);
      restore(m, ctx.cred, ctx.home, ctx.env, ctx.user, (s) => ctx.out(s));
      return 0;
    }
    case 'startup': return startup(ctx, rest);
    case 'unstartup': return unstartup(ctx);
    case 'kill': {
      ctx.out('[PM2] Stopping PM2...\n[PM2] All processes have been stopped and deleted\n[PM2] PM2 stopped\n');
      m.s.pm2 = [];
      syncPm2Listeners(m);
      return 0;
    }
    default:
      if (REAL_PM2.has(sub)) { ctx.note(`pm2 ${sub} is not simulated in this lab`); return 0; }
      ctx.err('[PM2][ERROR] Command not found\n');
      return 1;
  }
}

register('pm2', pm2, { pkg: 'npm-global:pm2', path: '/usr/local/bin/pm2' });
npxPrograms.set('pm2', pm2);
