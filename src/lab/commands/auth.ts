// su, sudo, sudoedit, visudo.
import { FsError } from '../types';
import type { Ctx } from '../types';
import { strerror } from '../core/devices';
import { register, lookup } from '../shell/registry';
import { BUILTINS } from '../shell/builtins';
import { didYouMean, shellQuote } from '../shell/exec';
import { checkPassword, getUser, groupNameOf } from '../core/users';
import { authorize, describeRules, listedDefaults, loadSudoers, securePath, validateSudoers } from '../core/sudoers';
import type { Sudoers } from '../core/sudoers';
import { shellOf } from './session';

export const SUDO_CACHE_MS = 15 * 60 * 1000;
const HOST = 'vps';

/** Builtins that also exist as /usr/bin programs, so `sudo echo hi` works. */
const BIN_BUILTINS = new Set(['echo', 'pwd', 'true', 'false', 'test', '[', 'printf', 'kill', 'sleep']);

const q1 = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** Quote every word, the first one too, so aliases never apply (sudo doesn't expand aliases). */
const quoteAll = (argv: string[]) => argv.map(q1).join(' ');

// ---------- su ----------

register('su', async (ctx) => {
  const a = ctx.argv.slice(1);
  let login = false;
  let cmd: string | null = null;
  let shell: string | null = null;
  let target: string | null = null;
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (t === '-' || t === '-l' || t === '--login') login = true;
    else if (t === '-c' || t === '--command') cmd = a[++i] ?? '';
    else if (t.startsWith('--command=')) cmd = t.slice(10);
    else if (t === '-s' || t === '--shell') shell = a[++i] ?? '';
    else if (t === '-m' || t === '-p' || t === '--preserve-environment') ctx.note(`option ${t} is not simulated in this lab`);
    else if (t === '-h' || t === '--help') {
      ctx.out('Usage:\n su [options] [-] [<user> [<argument>...]]\n\nChange the effective user ID and group ID to that of <user>.\nA mere - implies -l.   If <user> is not given, root is assumed.\n');
      return 0;
    } else if (t.startsWith('-') && t.length > 1) {
      ctx.err(`su: invalid option -- '${t.replace(/^-+/, '')[0]}'\nTry 'su --help' for more information.\n`);
      return 1;
    } else if (target === null) target = t;
  }
  const user = target ?? 'root';
  const pw = getUser(ctx.m.fs, user);
  if (!pw) { ctx.err(`su: user ${user} does not exist or the user entry does not contain all the required fields\n`); return 1; }
  if (ctx.cred.uid !== 0) {
    const typed = await ctx.tty.readLine('Password: ', { secret: true });
    if (typed !== null) ctx.secret(typed);
    if (typed === null || !(await checkPassword(ctx.m.fs, user, typed))) {
      await shellOf(ctx).delay(2000);
      ctx.err('su: Authentication failure\n');
      return 1;
    }
  }
  const useShell = shell ?? pw.shell;
  if (/\/(nologin|false)$/.test(useShell) && shell === null) {
    ctx.out('This account is currently not available.\n');
    return 1;
  }
  if (cmd !== null) return ctx.sh.run(cmd, { user, login });
  ctx.sh.pushUser(user, login);
  return 0;
}, { pkg: 'util-linux' });

// ---------- sudo ----------

const SUDO_USAGE = `usage: sudo -h | -K | -k | -V
usage: sudo -v [-ABkNnS] [-g group] [-h host] [-p prompt] [-u user]
usage: sudo -l [-ABkNnS] [-g group] [-h host] [-p prompt] [-U user] [-u user] [command [arg ...]]
usage: sudo [-ABbEHknPS] [-r role] [-t type] [-C num] [-D directory] [-g group] [-h host] [-p prompt] [-R directory] [-T timeout] [-u user] [VAR=value] [-i | -s] [<command>]
usage: sudo -e [-ABkNnS] [-r role] [-t type] [-C num] [-D directory] [-g group] [-h host] [-p prompt] [-R directory] [-T timeout] [-u user] file ...
`;

interface SudoOpts {
  i: boolean; s: boolean; l: boolean; v: boolean; k: boolean; K: boolean; n: boolean; S: boolean; e: boolean; V: boolean; h: boolean;
  user: string; prompt: string | null; env: [string, string][]; rest: string[]; bad: string | null;
}

function parseSudo(argv: string[], ctx: Ctx): SudoOpts {
  const o: SudoOpts = { i: false, s: false, l: false, v: false, k: false, K: false, n: false, S: false, e: false, V: false, h: false, user: 'root', prompt: null, env: [], rest: [], bad: null };
  const withValue = 'ugprUCDhrtTR';
  let i = 0;
  for (; i < argv.length; i++) {
    const t = argv[i];
    if (t === '--') { i++; break; }
    if (t === '--login') { o.i = true; continue; }
    if (t === '--shell') { o.s = true; continue; }
    if (t === '--list') { o.l = true; continue; }
    if (t === '--validate') { o.v = true; continue; }
    if (t === '--reset-timestamp') { o.k = true; continue; }
    if (t === '--remove-timestamp') { o.K = true; continue; }
    if (t === '--non-interactive') { o.n = true; continue; }
    if (t === '--stdin') { o.S = true; continue; }
    if (t === '--edit') { o.e = true; continue; }
    if (t === '--version') { o.V = true; continue; }
    if (t === '--help') { o.h = true; continue; }
    if (t.startsWith('--user=')) { o.user = t.slice(7); continue; }
    if (t === '--user') { o.user = argv[++i] ?? ''; continue; }
    if (t.startsWith('--')) { o.bad = `sudo: unrecognized option '${t}'`; return o; }
    if (t.startsWith('-') && t.length > 1) {
      for (let k = 1; k < t.length; k++) {
        const c = t[k];
        if (withValue.includes(c)) {
          const v = t.slice(k + 1) || argv[++i];
          if (v === undefined) { o.bad = `sudo: option requires an argument -- '${c}'`; return o; }
          if (c === 'u') o.user = v;
          else if (c === 'p') o.prompt = v;
          else ctx.note(`option -${c} is not simulated in this lab`);
          break;
        }
        if (c === 'i') o.i = true;
        else if (c === 's') o.s = true;
        else if (c === 'l') o.l = true;
        else if (c === 'v') o.v = true;
        else if (c === 'k') o.k = true;
        else if (c === 'K') o.K = true;
        else if (c === 'n') o.n = true;
        else if (c === 'S') o.S = true;
        else if (c === 'e') o.e = true;
        else if (c === 'V') o.V = true;
        else if (c === 'h') o.h = true;
        else if ('EHbPAB'.includes(c)) { /* accepted, no effect here */ }
        else { o.bad = `sudo: invalid option -- '${c}'`; return o; }
      }
      continue;
    }
    break;
  }
  const rest = argv.slice(i);
  while (rest.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(rest[0]) && !o.i && !o.s) {
    const kv = rest.shift()!;
    o.env.push([kv.slice(0, kv.indexOf('=')), kv.slice(kv.indexOf('=') + 1)]);
  }
  o.rest = rest;
  return o;
}

async function askPassword(ctx: Ctx, user: string, o: SudoOpts): Promise<boolean> {
  const prompt = o.prompt ?? `[sudo] password for ${user}: `;
  for (let attempt = 0; attempt < 3; attempt++) {
    let typed: string | null;
    if (o.S) {
      typed = ctx.stdin.split('\n')[0] ?? null;
      ctx.err(prompt);
    } else typed = await ctx.tty.readLine(prompt, { secret: true });
    if (typed === null) return false; // Ctrl+C / Ctrl+D: nothing more is printed
    if (o.S && ctx.stdin === '') { ctx.err('sudo: a password is required\n'); return false; }
    ctx.secret(typed);
    if (await checkPassword(ctx.m.fs, user, typed)) return true;
    if (attempt < 2) ctx.err('Sorry, try again.\n');
    if (o.S) break;
  }
  ctx.err('sudo: 3 incorrect password attempts\n');
  return false;
}

function sudoLines(s: Sudoers, user: string, groups: string[]): string {
  const rules = describeRules(s, user, groups, HOST);
  let out = `Matching Defaults entries for ${user} on ${HOST}:\n    ${listedDefaults(s)}\n\n`;
  out += rules.length
    ? `User ${user} may run the following commands on ${HOST}:\n${rules.join('\n')}\n`
    : `User ${user} is not allowed to run sudo on ${HOST}.\n`;
  return out;
}

async function sudoMain(ctx: Ctx, argv: string[]): Promise<number> {
  const o = parseSudo(argv, ctx);
  if (o.bad) { ctx.err(`${o.bad}\n${SUDO_USAGE}`); return 1; }
  if (o.V) {
    ctx.out('Sudo version 1.9.15p5\nSudoers policy plugin version 1.9.15p5\nSudoers file grammar version 50\nSudoers I/O plugin version 1.9.15p5\nSudoers audit plugin version 1.9.15p5\n');
    return 0;
  }
  const fs = ctx.m.fs;
  const cache = ctx.m.s.session.sudoUntil;
  const me = ctx.user;
  if (o.K || (o.k && !o.rest.length && !o.l && !o.v)) {
    if (o.K) for (const k of Object.keys(cache)) delete cache[k];
    else delete cache[me];
    return 0;
  }
  if (o.k) delete cache[me];
  const wantsCmd = o.rest.length > 0 || o.i || o.s || o.e;
  if (o.h || (!o.l && !o.v && !wantsCmd)) { ctx.err(SUDO_USAGE); return 1; }

  const load = loadSudoers(fs);
  if (!load.ok) { ctx.err(load.errors.join('\n') + '\n'); return 1; }
  const sudoers = load.sudoers;

  const target = getUser(fs, o.user);
  if (!target) { ctx.err(`sudo: unknown user ${o.user}\n`); return 1; }

  // What would run, for the permission check.
  const sec = securePath(sudoers);
  const sh = shellOf(ctx);
  let cmdPath = target.shell;
  let notFound: string | null = null;
  const cmdArgs = o.rest.slice(1);
  if (o.e) cmdPath = 'sudoedit';
  else if (!o.i && !o.s && o.rest.length) {
    const name = o.rest[0];
    if (name.includes('/')) cmdPath = fs.resolve(ctx.cwd, name);
    else {
      const r = BIN_BUILTINS.has(name) && BUILTINS[name] ? { kind: 'cmd', path: `/usr/bin/${name}` } : sh.resolveCommand(name, sec);
      if (r && r.kind !== 'error' && 'path' in r) cmdPath = r.path;
      else { cmdPath = name; notFound = name; }
    }
  }
  // %group rules match the groups this session was started with, not the group database
  const groups = ctx.cred.groups.map((g) => groupNameOf(fs, g)).filter((n): n is string => n !== null);
  const authz = authorize(sudoers, me, groups, { user: o.user }, cmdPath, (o.i || o.s) ? [] : cmdArgs, HOST);
  const listOnly = o.l || o.v;
  const exempt = ctx.cred.uid === 0 || me === o.user;
  const cached = (cache[me] ?? 0) > ctx.m.now();
  const needPassword = !exempt && !cached && (listOnly || !authz.allowed || !authz.nopasswd);
  if (needPassword) {
    if (o.n) { ctx.err('sudo: a password is required\n'); return 1; }
    if (!(await askPassword(ctx, me, o))) return 1;
    cache[me] = ctx.m.now() + SUDO_CACHE_MS;
  } else if (cached && !exempt) cache[me] = ctx.m.now() + SUDO_CACHE_MS;

  if (o.v) return 0;
  if (o.l) {
    if (!describeRules(sudoers, me, groups, HOST).length) { ctx.err(`Sorry, user ${me} may not run sudo on ${HOST}.\n`); return 1; }
    ctx.out(sudoLines(sudoers, me, groups));
    return 0;
  }
  if (!authz.allowed) {
    if (!authz.hasRules) ctx.err(`${me} is not in the sudoers file.\n`);
    else ctx.err(`Sorry, user ${me} is not allowed to execute '${[cmdPath, ...(o.i || o.s ? [] : cmdArgs)].join(' ')}' as ${o.user} on ${HOST}.\n`);
    return 1;
  }
  if (notFound) { ctx.err(`sudo: ${notFound}: command not found\n${didYouMean(ctx.m, notFound)}`); return 1; }

  const me_pw = getUser(fs, me);
  const prefix = [
    `PATH=${q1(sec)}`, `SUDO_USER=${q1(me)}`, `SUDO_UID=${me_pw?.uid ?? ctx.cred.uid}`, `SUDO_GID=${me_pw?.gid ?? ctx.cred.gid}`,
    ...o.env.map(([k, v]) => `${k}=${q1(v)}`),
  ].join(' ');
  if (o.e) {
    if (!o.rest.length) { ctx.err('sudo: sudoedit: no files specified\n'); return 1; }
    return sudoEdit(ctx, o.rest, o.user);
  }
  if (o.i || o.s) {
    const login = o.i;
    if (!o.rest.length) { ctx.sh.pushUser(o.user, login); return 0; }
    const line = o.rest.map((w, i) => (i === 0 ? q1(w) : shellQuote([w]))).join(' ');
    return ctx.sh.run(`${prefix} ${line}`, { user: o.user, login });
  }
  return ctx.sh.run(`${prefix} ${quoteAll(o.rest)}`, { user: o.user, login: false });
}

/** sudoedit: edit copies in /var/tmp as the invoking user, write them back as the target user, keeping mode and owner. */
async function sudoEdit(ctx: Ctx, files: string[], runAs: string): Promise<number> {
  const fs = ctx.m.fs;
  const target = getUser(fs, runAs);
  const tcred = { uid: target?.uid ?? 0, gid: target?.gid ?? 0, groups: [target?.gid ?? 0] };
  const me = ctx.cred;
  const items: { name: string; full: string; orig: string | null }[] = [];
  let st = 0;
  for (const f of files) {
    const full = fs.resolve(ctx.cwd, f);
    const slash = full.lastIndexOf('/');
    const dir = full.slice(0, slash) || '/';
    if (me.uid !== 0) {
      let dn = null;
      try { dn = fs.stat(dir); } catch { /* reported when reading */ }
      if (dn && fs.can(dn, me, 'w')) { ctx.err(`sudoedit: ${dir}: editing files in a writable directory is not permitted\n`); return 1; }
    }
    let orig: string | null = null;
    try { orig = fs.readFile(full, tcred); } catch (e) {
      if (!(e instanceof FsError)) throw e;
      if (e.code !== 'ENOENT') { ctx.err(`sudoedit: ${f}: ${strerror(e.code)}\n`); st = 1; continue; }
    }
    items.push({ name: f, full, orig });
  }
  const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  for (const it of items) {
    const base = it.full.slice(it.full.lastIndexOf('/') + 1);
    let tmp = '';
    for (let n = 0; n < 20; n++) {
      tmp = `/var/tmp/${base}.${Array.from({ length: 6 }, () => letters[Math.floor(Math.random() * letters.length)]).join('')}`;
      if (!fs.exists(tmp)) break;
    }
    try { fs.writeFile(tmp, it.orig ?? '', me, { mode: 0o600 }); } catch (e) {
      if (!(e instanceof FsError)) throw e;
      ctx.err(`sudoedit: ${tmp}: ${strerror(e.code)}\n`); st = 1; continue;
    }
    await ctx.sh.run(`nano ${q1(tmp)}`);
    let edited = '';
    try { edited = fs.readFile(tmp, me); } catch { /* removed by the student */ }
    if (edited === (it.orig ?? '')) ctx.err(`sudoedit: ${it.name} unchanged\n`);
    else {
      try { fs.writeFile(it.full, edited, tcred, { mode: 0o644 }); } catch (e) {
        if (!(e instanceof FsError)) throw e;
        ctx.err(`sudoedit: ${it.name}: ${strerror(e.code)}\n`); st = 1;
      }
    }
    try { fs.unlink(tmp, me); } catch { /* gone */ }
  }
  return st;
}

register('sudo', (ctx) => sudoMain(ctx, ctx.argv.slice(1)), { pkg: 'sudo' });
register('sudoedit', (ctx) => sudoMain(ctx, ['-e', ...ctx.argv.slice(1)]), { pkg: 'sudo' });

// ---------- visudo ----------

register('visudo', async (ctx) => {
  const a = ctx.argv.slice(1);
  const fs = ctx.m.fs;
  if (a.includes('-V') || a.includes('--version')) { ctx.out('visudo version 1.9.15p5\nsudoers grammar version 50\n'); return 0; }
  if (ctx.cred.uid !== 0) { ctx.err('visudo: /etc/sudoers: Permission denied\n'); return 1; }
  const read = (p: string): string | null => { try { return fs.readFile(p, ctx.cred); } catch { return null; } };
  if (a.includes('-c') || a.includes('--check')) {
    const files = ['/etc/sudoers'];
    try { for (const n of fs.readdir('/etc/sudoers.d', ctx.cred).sort()) if (!n.includes('.') && !n.endsWith('~')) files.push(`/etc/sudoers.d/${n}`); } catch { /* none */ }
    let st = 0;
    for (const f of files) {
      const text = read(f);
      if (text === null) { ctx.err(`visudo: unable to open ${f}: No such file or directory\n`); st = 1; continue; }
      const bad = validateSudoers(text);
      if (bad === null) ctx.out(`${f}: parsed OK\n`);
      else { ctx.err(`>>> ${f}: syntax error near line ${bad} <<<\nparse error in ${f} near line ${bad}\n`); st = 1; }
    }
    return st;
  }
  const nano = lookup(ctx.m, 'nano');
  if (!nano || !('fn' in nano)) {
    ctx.note('visudo editor opens in a later lab version; use sudoedit');
    return 1;
  }
  const original = read('/etc/sudoers') ?? '';
  const tmp = '/etc/sudoers.tmp';
  fs.writeFile(tmp, original, ctx.cred, { mode: 0o440 });
  for (;;) {
    await ctx.sh.run(`nano ${tmp}`, { user: 'root', login: false });
    const edited = read(tmp) ?? '';
    const bad = validateSudoers(edited);
    if (bad === null) {
      if (edited === original) ctx.err('visudo: /etc/sudoers.tmp unchanged\n');
      else fs.writeFile('/etc/sudoers', edited, ctx.cred, { mode: 0o440 });
      try { fs.unlink(tmp, ctx.cred); } catch { /* gone */ }
      return 0;
    }
    ctx.err(`>>> /etc/sudoers: syntax error near line ${bad} <<<\n`);
    for (;;) {
      const ans = await ctx.tty.readLine('What now? ');
      if (ans === 'e') break;
      if (ans === 'x' || ans === null) { try { fs.unlink(tmp, ctx.cred); } catch { /* gone */ } return 1; }
      if (ans === 'Q') {
        fs.writeFile('/etc/sudoers', edited, ctx.cred, { mode: 0o440 });
        try { fs.unlink(tmp, ctx.cred); } catch { /* gone */ }
        return 0;
      }
      ctx.out('Options are:\n  (e)dit sudoers file again\n  e(x)it without saving changes to sudoers file\n  (Q)uit and save changes to sudoers file (DANGER!)\n\n');
    }
  }
}, { pkg: 'sudo', path: '/usr/sbin/visudo' });
