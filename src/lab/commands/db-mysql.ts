// mysql and mysql_secure_installation against MySQL 8.0.40 (Ubuntu 24.04) or a mysql container.
// Databases, accounts and grants are simulated; tables and queries are not (a `[lab]` note says so).
import type { Ctx, MyData } from '../types';
import { checkPw, hashPw } from '../core/dbpw';
import { envOf, repl } from './db-state';
import type { Env } from './db-state';

const BUILTIN = ['information_schema', 'mysql', 'performance_schema', 'sys'];
const SOCK = '/var/run/mysqld/mysqld.sock';
const WELCOME = (ver: string, id: number): string => `Welcome to the MySQL monitor.  Commands end with ; or \\g.
Your MySQL connection id is ${id}
Server version: ${ver}

Copyright (c) 2000, 2024, Oracle and/or its affiliates.

Oracle is a registered trademark of Oracle Corporation and/or its
affiliates. Other names may be trademarks of their respective
owners.

Type 'help;' or '\\h' for help. Type '\\c' to clear the current input statement.

`;

/** The box-drawn result table; `batch` (output not on a terminal) prints tab-separated values with a header instead. */
export function myTable(heads: string[], rows: (string | null)[][], batch: boolean): string {
  if (batch) return [heads.join('\t'), ...rows.map((r) => r.map((c) => c ?? 'NULL').join('\t'))].join('\n') + '\n';
  if (!rows.length) return 'Empty set (0.00 sec)\n\n';
  const cells = rows.map((r) => r.map((c) => c ?? 'NULL'));
  const w = heads.map((h, i) => Math.max(h.length, ...cells.map((r) => r[i].length)));
  const rule = `+${w.map((x) => '-'.repeat(x + 2)).join('+')}+`;
  const line = (r: string[]) => `| ${r.map((c, i) => c.padEnd(w[i])).join(' | ')} |`;
  return [rule, line(heads), rule, ...cells.map(line), rule, `${rows.length} row${rows.length === 1 ? '' : 's'} in set (0.00 sec)`, '', ''].join('\n');
}

interface Sess { ctx: Ctx; env: Env; acct: string; db: string | null; failed: boolean }
const host = (a: string): string => a.slice(a.indexOf('@') + 1);
const isRoot = (s: Sess): boolean => s.acct.startsWith('root@');
const ver = (s: Sess): string => (s.env.container ? '9.1.0' : '8.0.40-0ubuntu0.24.04.1');

const ACCT = String.raw`'?([^'@\s]+)'?(?:@'?([^'\s]+)'?)?`;
const acctOf = (u: string, h?: string): string => `${u}@${h ?? '%'}`;
const quoted = (a: string): string => `'${a.slice(0, a.indexOf('@'))}'@'${host(a)}'`;
const KNOWN_WORDS = ('create alter drop insert update delete select set show with truncate replace load explain describe desc begin start '
  + 'commit rollback lock unlock rename call do handler analyze optimize repair values revoke grant flush use i').split(' ');
const KNOWN_SQL = new RegExp(`^(?:${KNOWN_WORDS.join('|')})\\b`, 'i');
const PRIV = String.raw`(?:all(?: privileges)?|select|insert|update|delete|create|drop|alter|index|references|execute|usage|[a-z ]+?)`;

function ok(s: Sess, rows = 0, extra = ''): true { s.ctx.out(`Query OK, ${rows} row${rows === 1 ? '' : 's'} affected${extra} (0.01 sec)\n`); return true; }
function err(s: Sess, code: string, state: string, msg: string): false { s.ctx.err(`ERROR ${code} (${state}): ${msg}\n`); return false; }

function exec(s: Sess, raw: string): boolean {
  const { ctx, env } = s;
  const d: MyData = env.my;
  const sql = raw.replace(/\s+/g, ' ').trim();
  const batch = ctx.isatty === false;
  let m: RegExpExecArray | null;
  const users = d.users;
  const find = (a: string): string | undefined => users.find((u) => u === a);
  if (/^show databases$/i.test(sql) || /^show schemas$/i.test(sql)) {
    const vis = (n: string): boolean => isRoot(s) || n === 'information_schema' || d.grants.some((g) => g.startsWith(`${s.acct}:`) && (g.endsWith(`:${n}`) || g.endsWith(':*')));
    ctx.out(myTable(['Database'], [...BUILTIN, ...d.dbs].sort().filter(vis).map((n) => [n]), batch));
    return true;
  }
  if ((m = /^create (?:database|schema) (if not exists )?`?(\w+)`?(?: .*)?$/i.exec(sql))) {
    if (!isRoot(s)) return err(s, '1044', '42000', `Access denied for user ${quoted(s.acct)} to database '${m[2]}'`);
    if (BUILTIN.includes(m[2]) || d.dbs.includes(m[2])) {
      if (m[1]) return ok(s, 1, ', 1 warning');
      return err(s, '1007', 'HY000', `Can't create database '${m[2]}'; database exists`);
    }
    d.dbs.push(m[2]);
    return ok(s, 1);
  }
  if ((m = /^drop (?:database|schema) (if exists )?`?(\w+)`?$/i.exec(sql))) {
    if (!d.dbs.includes(m[2])) return m[1] ? ok(s, 0, ', 1 warning') : err(s, '1008', 'HY000', `Can't drop database '${m[2]}'; database doesn't exist`);
    d.dbs = d.dbs.filter((x) => x !== m![2]);
    d.grants = d.grants.filter((g) => !g.endsWith(`:${m![2]}`));
    if (s.db === m[2]) s.db = null;
    return ok(s, 0);
  }
  if ((m = /^use `?(\w+)`?$/i.exec(sql))) {
    if (!BUILTIN.includes(m[1]) && !d.dbs.includes(m[1])) return err(s, '1049', '42000', `Unknown database '${m[1]}'`);
    s.db = m[1];
    ctx.out('Database changed\n');
    return true;
  }
  if ((m = new RegExp(`^create user (if not exists )?${ACCT} identified(?: with \\w+)? by '((?:[^']|'')*)'$`, 'i').exec(sql))) {
    const a = acctOf(m[2], m[3]);
    if (!isRoot(s)) return err(s, '1227', '42000', 'Access denied; you need (at least one of) the CREATE USER privilege(s) for this operation');
    if (find(a)) return m[1] ? ok(s, 0, ', 1 warning') : err(s, '1396', 'HY000', `Operation CREATE USER failed for ${quoted(a)}`);
    users.push(a);
    (d.pw ??= {})[a] = hashPw(m[4].replace(/''/g, "'"));
    return ok(s, 0);
  }
  if ((m = new RegExp(`^alter user (if exists )?${ACCT} identified(?: with \\w+)? by '((?:[^']|'')*)'$`, 'i').exec(sql))) {
    const a = acctOf(m[2], m[3]);
    if (!find(a) && !(a === 'root@localhost')) return m[1] ? ok(s, 0, ', 1 warning') : err(s, '1396', 'HY000', `Operation ALTER USER failed for ${quoted(a)}`);
    if (!isRoot(s) && a !== s.acct) return err(s, '1227', '42000', 'Access denied; you need (at least one of) the CREATE USER privilege(s) for this operation');
    (d.pw ??= {})[a] = hashPw(m[4].replace(/''/g, "'"));
    return ok(s, 0);
  }
  if ((m = new RegExp(`^drop user (if exists )?${ACCT}$`, 'i').exec(sql))) {
    const a = acctOf(m[2], m[3]);
    if (!find(a)) return m[1] ? ok(s, 0, ', 1 warning') : err(s, '1396', 'HY000', `Operation DROP USER failed for ${quoted(a)}`);
    d.users = users.filter((u) => u !== a);
    d.grants = d.grants.filter((g) => !g.startsWith(`${a}:`));
    if (d.pw) delete d.pw[a];
    return ok(s, 0);
  }
  if ((m = new RegExp(`^(grant|revoke) ${PRIV}(?:, ?${PRIV})* on (?:\`?(\\w+|\\*)\`?|\\*)\\.(?:\\*|\`?\\w+\`?) (?:to|from) ${ACCT}(?: with grant option)?$`, 'i').exec(sql))) {
    const a = acctOf(m[4], m[5]);
    const on = m[2] ?? '*';
    if (!isRoot(s)) return err(s, '1044', '42000', `Access denied for user ${quoted(s.acct)} to database '${on}'`);
    if (!find(a) && !a.startsWith('root@')) return err(s, '1410', '42000', 'You are not allowed to create a user with GRANT');
    d.grants = d.grants.filter((g) => g !== `${a}:${on}`);
    if (m[1].toLowerCase() === 'grant') d.grants.push(`${a}:${on}`);
    return ok(s, 0);
  }
  if (/^flush (?:privileges|tables|logs)$/i.test(sql)) return ok(s, 0);
  if ((m = new RegExp(`^show grants(?: for ${ACCT})?$`, 'i').exec(sql))) {
    const a = m[1] ? acctOf(m[1], m[2]) : s.acct;
    if (!find(a) && a !== 'root@localhost') return err(s, '1141', '42000', `There is no such grant defined for user '${m[1]}' on host '${m[2] ?? '%'}'`);
    const q = `\`${a.slice(0, a.indexOf('@'))}\`@\`${host(a)}\``;
    const rows = a.startsWith('root@') ? [`GRANT ALL PRIVILEGES ON *.* TO ${q} WITH GRANT OPTION`]
      : [`GRANT USAGE ON *.* TO ${q}`, ...d.grants.filter((g) => g.startsWith(`${a}:`)).map((g) => `GRANT ALL PRIVILEGES ON ${g.endsWith(':*') ? '*' : `\`${g.slice(a.length + 1)}\``}.* TO ${q}`)];
    ctx.out(myTable([`Grants for ${a.replace('@', '@')}`], rows.map((r) => [r]), batch));
    return true;
  }
  if (/^select (?:version\(\))$/i.test(sql)) { ctx.out(myTable(['version()'], [[ver(s)]], batch)); return true; }
  if (/^select (?:user|current_user)\(\)$/i.test(sql)) { ctx.out(myTable([sql.slice(7)], [[s.acct.replace(/@%$/, '@localhost')]], batch)); return true; }
  if (/^select database\(\)$/i.test(sql)) { ctx.out(myTable(['database()'], [[s.db]], batch)); return true; }
  if (/^select \d+$/i.test(sql)) { ctx.out(myTable([sql.slice(7)], [[sql.slice(7)]], batch)); return true; }
  if (/^select user ?, ?host from mysql\.user$/i.test(sql)) {
    const all = [...new Set([...users, 'root@localhost', 'mysql.sys@localhost', 'mysql.session@localhost', 'mysql.infoschema@localhost', 'debian-sys-maint@localhost'])];
    ctx.out(myTable(['user', 'host'], all.map((u) => [u.slice(0, u.indexOf('@')), host(u)]).sort((x, y) => (x[0]! < y[0]! ? -1 : 1)), batch));
    return true;
  }
  if (/^show tables$/i.test(sql)) {
    if (!s.db) return err(s, '1046', '3D000', 'No database selected');
    ctx.out(myTable([`Tables_in_${s.db}`], [], batch));
    return true;
  }
  if (KNOWN_SQL.test(sql)) { ctx.note(`"${sql.split(' ').slice(0, 2).join(' ')}": tables and queries are not simulated in this lab`); return false; }
  return err(s, '1064', '42000', `You have an error in your SQL syntax; check the manual that corresponds to your MySQL server version for the right syntax to use near '${sql}' at line 1`);
}

function meta(s: Sess, line: string, open = false): boolean | 'clear' | undefined {
  if (/^\\q$/.test(line) || (!open && /^(exit|quit)$/i.test(line))) { s.ctx.out('Bye\n'); return true; }
  if (/^\\c$/.test(line)) return 'clear';
  if (!open && /^use \S+$/i.test(line)) { exec(s, line); return false; }
  return undefined;
}

// ---------- connecting ----------

const FAIL_OPTS = 'NBsrEtvVbX';
const NOTE_OPTS = 'AqCw';

/** Who may log in: auth_socket for root until a password is set; password accounts otherwise. null = allowed. */
async function login(ctx: Ctx, env: Env, user: string, pw: string | null, hostName: string | undefined, port: string | undefined): Promise<string | null> {
  const d = env.my;
  if (!env.up('mysql')) {
    return hostName && hostName !== 'localhost' && !hostName.startsWith('/')
      ? `ERROR 2003 (HY000): Can't connect to MySQL server on '${hostName}:${port ?? 3306}' (111)`
      : `ERROR 2002 (HY000): Can't connect to local MySQL server through socket '${SOCK}' (2)`;
  }
  const accts = [`${user}@localhost`, `${user}@%`];
  const a = accts.find((x) => d.users.includes(x)) ?? (user === 'root' ? 'root@localhost' : null);
  const stored = a ? d.pw?.[a] : undefined;
  const denied = (using: boolean | null) => `ERROR 1045 (28000): Access denied for user '${user}'@'localhost'${using === null ? '' : ` (using password: ${using ? 'YES' : 'NO'})`}`;
  if (!a) return denied(pw !== null);
  if (a === 'root@localhost' && stored === undefined && !env.container) {
    return ctx.cred.uid === 0 ? null : "ERROR 1698 (28000): Access denied for user 'root'@'localhost'";
  }
  if (stored === undefined ? (pw ?? '') === '' : checkPw(stored, pw ?? '')) return null;
  return denied(pw !== null);
}

export async function mysqlMain(ctx: Ctx): Promise<number> {
  const a = ctx.argv.slice(1);
  let user = ctx.user;
  let pw: string | null = null;
  let ask = false;
  let hostName: string | undefined;
  let port: string | undefined;
  let db: string | undefined;
  const exprs: string[] = [];
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (t === '--version' || t === '-V') { ctx.out('mysql  Ver 8.0.40-0ubuntu0.24.04.1 for Linux on x86_64 ((Ubuntu))\n'); return 0; }
    if (t === '--password' || t === '-p') { ask = true; continue; }
    const lp = /^--(user|host|port|database|execute|password)=(.*)$/.exec(t);
    if (lp) {
      const [, k, v] = lp;
      if (k === 'password') pw = v; else if (k === 'user') user = v; else if (k === 'host') hostName = v; else if (k === 'port') port = v; else if (k === 'database') db = v; else exprs.push(v);
      continue;
    }
    if (t.startsWith('--') && /^--(?:user|host|port|database|execute)$/.test(t)) {
      const v = a[++i];
      if (v === undefined) { ctx.err(`mysql: option '${t}' requires an argument\n`); return 7; }
      if (t === '--user') user = v; else if (t === '--host') hostName = v; else if (t === '--port') port = v; else if (t === '--database') db = v; else exprs.push(v);
      continue;
    }
    if (t.startsWith('--')) { ctx.err(`mysql: [ERROR] unknown option '${t}'.\n`); return 7; }
    if (t.startsWith('-') && t.length > 1) {
      const ch = t[1];
      if (ch === 'p') { pw = t.slice(2); continue; }
      if ('uhPDe'.includes(ch)) {
        const v = t.length > 2 ? t.slice(2) : a[++i];
        if (v === undefined) { ctx.err(`mysql: option requires an argument -- '${ch}'\n`); return 7; }
        if (ch === 'u') user = v; else if (ch === 'h') hostName = v; else if (ch === 'P') port = v; else if (ch === 'D') db = v; else exprs.push(v);
      } else if (NOTE_OPTS.includes(ch)) ctx.note(`option -${ch} is not simulated in this lab`);
      else if (FAIL_OPTS.includes(ch)) { ctx.note(`option -${ch} is not simulated in this lab`); return 1; }
      else { ctx.err(`mysql: [ERROR] unknown option '-${ch}'.\n`); return 7; }
      continue;
    }
    db = t;
  }
  const env = envOf(ctx);
  if (ask) {
    const typed = await ctx.tty.readLine('Enter password: ', { secret: true });
    if (typed === null) return 1;
    ctx.secret(typed);
    pw = typed;
  } else if (pw !== null) ctx.secret(pw);
  const bad = await login(ctx, env, user, pw, hostName, port);
  if (bad) { ctx.err(`${bad}\n`); return 1; }
  const acct = [`${user}@localhost`, `${user}@%`].find((x) => env.my.users.includes(x)) ?? `${user}@localhost`;
  const s: Sess = { ctx, env, acct, db: null, failed: false };
  if (db) {
    const unknown = !BUILTIN.includes(db) && !env.my.dbs.includes(db);
    if (unknown && user === 'root') { ctx.err(`ERROR 1049 (42000): Unknown database '${db}'\n`); return 1; }
    const allowed = user === 'root' || env.my.grants.some((g) => g.startsWith(`${acct}:`) && (g.endsWith(`:${db}`) || g.endsWith(':*')));
    if (!allowed) { ctx.err(`ERROR 1044 (42000): Access denied for user '${user}'@'localhost' to database '${db}'\n`); return 1; }
    if (unknown) { ctx.err(`ERROR 1049 (42000): Unknown database '${db}'\n`); return 1; }
    s.db = db;
  }
  if (exprs.length) {
    for (const e of exprs) {
      for (const st of e.split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) if (!exec(s, st)) { s.failed = true; return 1; }
    }
    return 0;
  }
  ctx.out(WELCOME(ver(s), 8 + Math.floor(ctx.m.now() / 1000) % 40));
  await repl(ctx, {
    tag: 'mysql> ',
    prompt: (open) => (open ? '    -> ' : 'mysql> '),
    meta: (l, open) => meta(s, l, open),
    run: (sql) => { exec(s, sql); },
  });
  return 0;
}

// ---------- mysql_secure_installation ----------

const YN = (ctx: Ctx, q: string): Promise<boolean> => ctx.tty.readLine(q).then((v) => v !== null && /^[yY]/.test(v));

export async function secureInstallMain(ctx: Ctx): Promise<number> {
  const env = envOf(ctx);
  ctx.out('\nSecuring the MySQL server deployment.\n\n');
  if (!env.up('mysql')) { ctx.err(`Error: Can't connect to local MySQL server through socket '${SOCK}' (2)\n`); return 1; }
  const d = env.my;
  const set = d.pw?.['root@localhost'];
  if (set === undefined) {
    ctx.out('Connecting to MySQL using a blank password.\n');
    if (ctx.cred.uid !== 0) { ctx.err("Error: Access denied for user 'root'@'localhost'\n"); return 1; }
  } else {
    const cur = await ctx.tty.readLine('Enter password for user root: ', { secret: true });
    if (cur === null) return 1;
    ctx.secret(cur);
    if (!checkPw(set, cur)) { ctx.err("Error: Access denied for user 'root'@'localhost' (using password: YES)\n"); return 1; }
  }
  ctx.out(`
VALIDATE PASSWORD COMPONENT can be used to test passwords
and improve security. It checks the strength of password
and allows the users to set only those passwords which are
secure enough. Would you like to setup VALIDATE PASSWORD component?

`);
  if (await YN(ctx, 'Press y|Y for Yes, any other key for No: ')) {
    ctx.note('the VALIDATE PASSWORD component is not simulated in this lab');
    return 1;
  }
  if (set === undefined) {
    ctx.out('Skipping password set for root as authentication with auth_socket is used by default.\n'
      + 'If you would like to use password authentication instead, this can be done with the "ALTER_USER" command.\n'
      + 'See https://dev.mysql.com/doc/refman/8.0/en/alter-user.html#alter-user-password-management for more information.\n\n');
  } else {
    ctx.out('Using existing password for root.\n\n');
    if (await YN(ctx, 'Change the password for root ? ((Press y|Y for Yes, any other key for No) : ')) {
      const p1 = await ctx.tty.readLine('New password: ', { secret: true });
      ctx.out('\n');
      const p2 = p1 === null ? null : await ctx.tty.readLine('Re-enter new password: ', { secret: true });
      if (p1 === null || p2 === null) return 1;
      if (p1 !== p2) { ctx.err('Sorry, passwords do not match.\n'); return 1; }
      ctx.secret(p1);
      d.pw!['root@localhost'] = hashPw(p1);
      ctx.out('Password updated successfully!\nReloading privilege tables..\n ... Success!\n\n');
    } else ctx.out(' ... skipping.\n\n');
  }
  const ask = (what: string): string => `${what} (Press y|Y for Yes, any other key for No) : `;
  const steps: [string, string, string][] = [
    [
      'By default, a MySQL installation has an anonymous user,\nallowing anyone to log into MySQL without having to have\n'
      + 'a user account created for them. This is intended only for\ntesting, and to make the installation go a bit smoother.\n'
      + 'You should remove them before moving into a production\nenvironment.\n\n',
      ask('Remove anonymous users?'), 'Success.',
    ],
    [
      "\nNormally, root should only be allowed to connect from\n'localhost'. This ensures that someone cannot guess at\n"
      + 'the root password from the network.\n\n',
      ask('Disallow root login remotely?'), 'Success.',
    ],
    [
      "By default, MySQL comes with a database named 'test' that\nanyone can access. This is also intended only for testing,\n"
      + 'and should be removed before moving into a production\nenvironment.\n\n\n',
      ask('Remove test database and access to it?'),
      ' - Dropping test database...\nSuccess.\n\n - Removing privileges on test database...\nSuccess.',
    ],
    [
      'Reloading the privilege tables will ensure that all changes\nmade so far will take effect immediately.\n\n',
      ask('Reload privilege tables now?'), 'Success.',
    ],
  ];
  for (const [text, q, done] of steps) {
    ctx.out(text);
    const yes = await YN(ctx, q);
    ctx.out(yes ? `${done}\n\n` : ' ... skipping.\n\n');
  }
  ctx.out('All done! \n');
  return 0;
}
