// psql, createdb, createuser, dropdb, dropuser against PostgreSQL 16 (Ubuntu 24.04) or a postgres container.
// Databases, roles and grants are simulated; tables and queries are not (a `[lab]` note says so, nothing pretends to work).
import type { Ctx, PgData } from '../types';
import { checkPw, hashPw } from '../core/dbpw';
import { repl, envOf, logSecrets } from './db-state';
import type { Env } from './db-state';

const VERSION_HOST = 'PostgreSQL 16.4 (Ubuntu 16.4-0ubuntu0.24.04.2) on x86_64-pc-linux-gnu, compiled by gcc (Ubuntu 13.2.0-23ubuntu4) 13.2.0, 64-bit';
const VERSION_BOX = 'PostgreSQL 17.2 (Debian 17.2-1.pgdg120+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 12.2.0-14) 12.2.0, 64-bit';
const SOCK = '/var/run/postgresql/.s.PGSQL.5432';
const BUILTIN = ['postgres', 'template0', 'template1'];

// ---------- psql-style aligned tables ----------

const pad = (s: string, n: number, how: 'l' | 'c' = 'l'): string => {
  const left = how === 'c' ? Math.floor((n - s.length) / 2) : 0;
  return ' '.repeat(left) + s + ' '.repeat(n - s.length - left);
};
/** Cells may hold several lines (access privileges); a line that continues ends in `+`. */
export function pgTable(title: string, heads: string[], rows: string[][]): string {
  const w = heads.map((h, i) => Math.max(h.length, ...rows.map((r) => Math.max(...r[i].split('\n').map((x) => x.length)))));
  const total = w.reduce((a, b) => a + b + 2, 0) + heads.length - 1;
  const out: string[] = [];
  if (title) out.push(pad(title, total, 'c').replace(/\s+$/, ''));
  out.push(heads.map((h, i) => ` ${pad(h, w[i], 'c')} `).join('|'));
  out.push(w.map((x) => '-'.repeat(x + 2)).join('+'));
  for (const r of rows) {
    const cells = r.map((c) => c.split('\n'));
    for (let l = 0; l < Math.max(...cells.map((c) => c.length)); l++) {
      out.push(cells.map((c, i) => {
        const more = l < c.length - 1;
        const last = i === cells.length - 1;
        const txt = c[l] ?? '';
        return ` ${last && !more ? txt : pad(txt, w[i])}${more ? '+' : last ? '' : ' '}`;
      }).join('|'));
    }
  }
  out.push(`(${rows.length} row${rows.length === 1 ? '' : 's'})`, '');
  return out.join('\n') + '\n';
}

// ---------- statements ----------

const ID = String.raw`("[^"]+"|[A-Za-z_][\w$]*)`;
const name = (s: string): string => (s.startsWith('"') ? s.slice(1, -1) : s.toLowerCase());
const BUILTIN_ROLE = (d: PgData, n: string) => d.users.find((u) => u.name === n) ?? (n === 'postgres' ? { name: n, superuser: true, createdb: true } : undefined);
const ownerOf = (d: PgData, db: string): string => d.owners?.[db] ?? 'postgres';
const roleAttrs = (u: { superuser: boolean; createdb?: boolean }): string =>
  u.superuser ? 'Superuser, Create role, Create DB, Replication, Bypass RLS' : u.createdb ? 'Create DB' : '';
const KNOWN_SQL = /^(create|alter|drop|insert|update|delete|select|set|show|with|truncate|copy|vacuum|analyze|begin|commit|rollback|comment|explain|table|values|reindex|revoke|grant|do|call|listen|notify)\b/i;

interface Sess { ctx: Ctx; env: Env; role: string; db: string; failed: boolean }

function syntax(s: Sess, sql: string, at: string): false {
  const i = sql.indexOf(at);
  s.ctx.err(`ERROR:  syntax error at or near "${at}"\nLINE 1: ${sql};\n        ${' '.repeat(Math.max(0, i))}^\n`);
  return false;
}
const fail = (s: Sess, msg: string): false => { s.ctx.err(`ERROR:  ${msg}\n`); return false; };
const isSuper = (s: Sess): boolean => !!BUILTIN_ROLE(s.env.pg, s.role)?.superuser;

/** Applies WITH-style role options; returns the unknown word, or null. */
function roleOpts(rest: string, u: PgData['users'][number]): string | null {
  const re = /\s*(?:(?:encrypted\s+)?password\s+'((?:[^']|'')*)'|(\w+))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest))) {
    if (m[1] !== undefined) { u.pw = hashPw(m[1].replace(/''/g, "'")); continue; }
    const w = m[2].toLowerCase();
    if (['with', 'login', 'nologin', 'inherit', 'noinherit', 'createrole', 'nocreaterole', 'encrypted'].includes(w)) continue;
    if (w === 'superuser' || w === 'nosuperuser') u.superuser = w === 'superuser';
    else if (w === 'createdb' || w === 'nocreatedb') u.createdb = w === 'createdb';
    else return m[2];
  }
  return null;
}

function listDatabases(s: Sess): string {
  const d = s.env.pg;
  const names = [...new Set([...BUILTIN, ...d.dbs])].sort();
  const rows = names.map((n) => {
    const own = ownerOf(d, n);
    const granted = d.grants.filter((g) => g.startsWith(`${n}:`)).map((g) => g.slice(n.length + 1));
    let acl = '';
    if (n.startsWith('template')) acl = `=c/${own}\n${own}=CTc/${own}`;
    else if (granted.length) acl = [`=Tc/${own}`, `${own}=CTc/${own}`, ...granted.filter((g) => g !== own).map((g) => `${g}=CTc/${own}`)].join('\n');
    return [n, own, 'UTF8', 'libc', 'C.UTF-8', 'C.UTF-8', '', '', acl];
  });
  return pgTable('List of databases', ['Name', 'Owner', 'Encoding', 'Locale Provider', 'Collate', 'Ctype', 'ICU Locale', 'ICU Rules', 'Access privileges'], rows);
}

function listRoles(s: Sess): string {
  const d = s.env.pg;
  const users = [...(d.users.some((u) => u.name === 'postgres') ? [] : [{ name: 'postgres', superuser: true }]), ...d.users];
  return pgTable('List of roles', ['Role name', 'Attributes'], users.sort((a, b) => (a.name < b.name ? -1 : 1)).map((u) => [u.name, roleAttrs(u)]));
}

function exec(s: Sess, raw: string): boolean {
  const { ctx, env } = s;
  const d = env.pg;
  const sql = raw.replace(/\s+/g, ' ').trim();
  let m: RegExpExecArray | null;
  const tag = (t: string): true => { ctx.out(`${t}\n`); return true; };
  if ((m = new RegExp(`^create database ${ID}(?: (?:with )?owner =? ?${ID})?$`, 'i').exec(sql))) {
    const n = name(m[1]);
    if (!isSuper(s) && !BUILTIN_ROLE(d, s.role)?.createdb) return fail(s, 'permission denied to create database');
    if (BUILTIN.includes(n) || d.dbs.includes(n)) return fail(s, `database "${n}" already exists`);
    const own = m[2] ? name(m[2]) : s.role;
    if (!BUILTIN_ROLE(d, own)) return fail(s, `role "${own}" does not exist`);
    d.dbs.push(n);
    (d.owners ??= {})[n] = own;
    return tag('CREATE DATABASE');
  }
  if ((m = new RegExp(`^drop database (if exists )?${ID}$`, 'i').exec(sql))) {
    const n = name(m[2]);
    if (n === s.db) return fail(s, 'cannot drop the currently open database');
    if (n.startsWith('template')) return fail(s, 'cannot drop a template database');
    if (!d.dbs.includes(n)) {
      if (!m[1]) return fail(s, `database "${n}" does not exist`);
      ctx.out(`NOTICE:  database "${n}" does not exist, skipping\n`);
    } else {
      d.dbs = d.dbs.filter((x) => x !== n);
      d.grants = d.grants.filter((g) => !g.startsWith(`${n}:`));
      if (d.owners) delete d.owners[n];
    }
    return tag('DROP DATABASE');
  }
  if ((m = new RegExp(`^(create|alter) (user|role) ${ID}(?: (.*))?$`, 'i').exec(sql))) {
    const n = name(m[3]);
    const create = m[1].toLowerCase() === 'create';
    if (!isSuper(s)) return fail(s, create ? 'permission denied to create role' : 'permission denied');
    const have = d.users.find((u) => u.name === n);
    if (create && (have || n === 'postgres')) return fail(s, `role "${n}" already exists`);
    if (!create && !BUILTIN_ROLE(d, n)) return fail(s, `role "${n}" does not exist`);
    const u = have ?? { name: n, superuser: n === 'postgres' };
    const bad = roleOpts(m[4] ?? '', u);
    if (bad) return syntax(s, sql, bad);
    if (!have) d.users.push(u);
    return tag(create ? 'CREATE ROLE' : 'ALTER ROLE');
  }
  if ((m = new RegExp(`^drop (?:user|role) (if exists )?${ID}$`, 'i').exec(sql))) {
    const n = name(m[2]);
    if (!d.users.some((u) => u.name === n)) {
      if (!m[1]) return fail(s, `role "${n}" does not exist`);
      ctx.out(`NOTICE:  role "${n}" does not exist, skipping\n`);
      return tag('DROP ROLE');
    }
    const owns = d.dbs.find((x) => ownerOf(d, x) === n);
    if (owns) { ctx.err(`ERROR:  role "${n}" cannot be dropped because some objects depend on it\nDETAIL:  owner of database ${owns}\n`); return false; }
    d.users = d.users.filter((u) => u.name !== n);
    d.grants = d.grants.filter((g) => !g.endsWith(`:${n}`));
    return tag('DROP ROLE');
  }
  if ((m = new RegExp(`^(grant|revoke) (?:all(?: privileges)?|connect|create|temp(?:orary)?)(?:, ?(?:connect|create|temp(?:orary)?))* on database ${ID} (?:to|from) ${ID}$`, 'i').exec(sql))) {
    const db = name(m[2]);
    const who = name(m[3]);
    if (!BUILTIN.includes(db) && !d.dbs.includes(db)) return fail(s, `database "${db}" does not exist`);
    if (!BUILTIN_ROLE(d, who)) return fail(s, `role "${who}" does not exist`);
    d.grants = d.grants.filter((g) => g !== `${db}:${who}`);
    if (m[1].toLowerCase() === 'grant') d.grants.push(`${db}:${who}`);
    return tag(m[1].toUpperCase());
  }
  if ((m = new RegExp(`^(grant|revoke) .* on (?:all (?:tables|sequences) in )?schema ${ID} (?:to|from) ${ID}$`, 'i').exec(sql))) {
    if (!BUILTIN_ROLE(d, name(m[3]))) return fail(s, `role "${name(m[3])}" does not exist`);
    return tag(m[1].toUpperCase());
  }
  if ((m = new RegExp(`^alter database ${ID} owner to ${ID}$`, 'i').exec(sql))) {
    const db = name(m[1]);
    if (!d.dbs.includes(db)) return fail(s, `database "${db}" does not exist`);
    if (!BUILTIN_ROLE(d, name(m[2]))) return fail(s, `role "${name(m[2])}" does not exist`);
    (d.owners ??= {})[db] = name(m[2]);
    return tag('ALTER DATABASE');
  }
  if (new RegExp(`^alter schema ${ID} owner to ${ID}$`, 'i').test(sql)) return tag('ALTER SCHEMA');
  if (/^select version\(\)$/i.test(sql)) { ctx.out(pgTable('', ['version'], [[env.container ? VERSION_BOX : VERSION_HOST]])); return true; }
  if (/^select (?:current_user|session_user|user)$/i.test(sql)) { ctx.out(pgTable('', [sql.slice(7).toLowerCase()], [[s.role]])); return true; }
  if (/^select current_database\(\)$/i.test(sql)) { ctx.out(pgTable('', ['current_database'], [[s.db]])); return true; }
  if (/^select \d+$/i.test(sql)) { ctx.out(pgTable('', ['?column?'], [[sql.slice(7)]])); return true; }
  if (KNOWN_SQL.test(sql)) { ctx.note(`"${sql.split(' ').slice(0, 2).join(' ')}": tables and queries are not simulated in this lab`); return false; }
  return syntax(s, sql, /^\S+/.exec(sql)?.[0] ?? '');
}

function meta(s: Sess, line: string, open = false): boolean | undefined {
  const { ctx } = s;
  if (/^\\q$/i.test(line) || (!open && /^(exit|quit)$/i.test(line))) return true;
  if (!line.startsWith('\\')) return undefined;
  const [cmd, ...args] = line.split(/\s+/);
  if (cmd === '\\l' || cmd === '\\list') ctx.out(listDatabases(s));
  else if (cmd === '\\du' || cmd === '\\dg') ctx.out(listRoles(s));
  else if (cmd === '\\dt') ctx.out('Did not find any relations.\n');
  else if (cmd === '\\conninfo') {
    ctx.out(`You are connected to database "${s.db}" as user "${s.role}" via socket in "/var/run/postgresql" at port "5432".\n`);
  } else if (cmd === '\\c' || cmd === '\\connect') {
    const db = args[0];
    if (!db) ctx.out(`You are now connected to database "${s.db}" as user "${s.role}".\n`);
    else if (!s.env.pg.dbs.includes(db) && db !== 'postgres' && db !== 'template1') ctx.err(`connection to server on socket "${SOCK}" failed: FATAL:  database "${db}" does not exist\nPrevious connection kept\n`);
    else { s.db = db; ctx.out(`You are now connected to database "${db}" as user "${s.role}".\n`); }
  } else if (cmd === '\\?' || cmd === '\\h') ctx.note('psql help is not shown in this lab; try \\l, \\du, \\c, \\q');
  else ctx.err(`invalid command ${cmd}\nTry \\? for help.\n`);
  return false;
}

// ---------- connecting ----------

interface Conn { host?: string; port?: string; user?: string; db?: string; forcePw: boolean }

/** Opens a session or prints the client error (prefixed with the program name) and returns the exit code. */
async function connect(ctx: Ctx, prog: string, c: Conn): Promise<Sess | number> {
  const env = envOf(ctx);
  const d = env.pg;
  const tcp = !!c.host && !c.host.startsWith('/');
  const role = c.user ?? ctx.user;
  const e = (msg: string): number => { ctx.err(`${prog}: error: ${msg}\n`); return prog === 'psql' ? 2 : 1; };
  const lo = c.host === 'localhost' || c.host === '127.0.0.1';
  if (tcp && !lo) return e(`could not translate host name "${c.host}" to address: Name or service not known`);
  const at = tcp ? `at "${c.host}" (127.0.0.1), port ${c.port ?? 5432}` : `on socket "${SOCK}"`;
  if (!env.up('postgres') || (c.port && c.port !== '5432')) {
    return tcp
      ? e(`connection to server ${at} failed: Connection refused\n\tIs the server running on that host and accepting TCP/IP connections?`)
      : e(`connection to server ${at} failed: No such file or directory\n\tIs the server running locally and accepting connections on that socket?`);
  }
  if (tcp || c.forcePw) {
    const typed = await ctx.tty.readLine(`Password for user ${role}: `, { secret: true });
    if (typed === null) return 1;
    ctx.secret(typed);
    const u = d.users.find((x) => x.name === role);
    if (!u || !checkPw(u.pw, typed)) {
      const l = `connection to server ${at} failed: FATAL:  password authentication failed for user "${role}"`;
      return e(tcp ? `${l.replace('(127.0.0.1)', '(::1)')}\n${l}` : l);
    }
  } else if (!env.container && role !== ctx.user) return e(`connection to server ${at} failed: FATAL:  Peer authentication failed for user "${role}"`);
  if (!BUILTIN_ROLE(d, role)) return e(`connection to server ${at} failed: FATAL:  role "${role}" does not exist`);
  const db = c.db ?? role;
  if (!BUILTIN.includes(db) && !d.dbs.includes(db)) return e(`connection to server ${at} failed: FATAL:  database "${db}" does not exist`);
  if (db === 'template0') return e(`connection to server ${at} failed: FATAL:  database "template0" is not currently accepting connections`);
  return { ctx, env, role, db, failed: false };
}

const FAIL_OPTS = 'tAxX1aebLoFRsSvPTzE0HBN';
const NOTE_OPTS = 'qwn';

export async function psqlMain(ctx: Ctx): Promise<number> {
  const a = ctx.argv.slice(1);
  const c: Conn = { host: ctx.env.PGHOST, port: ctx.env.PGPORT, user: ctx.env.PGUSER, db: ctx.env.PGDATABASE, forcePw: false };
  const cmds: string[] = [];
  let list = false;
  let file = '';
  const rest: string[] = [];
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (t === '--version' || t === '-V') { ctx.out('psql (PostgreSQL) 16.4 (Ubuntu 16.4-0ubuntu0.24.04.2)\n'); return 0; }
    if (t === '--list') { list = true; continue; }
    if (!t.startsWith('-') || t === '-') { rest.push(t); continue; }
    const long = /^--(command|dbname|username|host|port|file)(?:=(.*))?$/.exec(t);
    const ch = long ? { command: 'c', dbname: 'd', username: 'U', host: 'h', port: 'p', file: 'f' }[long[1]] : t[1];
    const val = (): string | null => (long?.[2] !== undefined ? long[2] : t.length > 2 && !long ? t.slice(2) : a[++i] ?? null);
    if (ch && 'cdUhpf'.includes(ch)) {
      const v = val();
      if (v === null) { ctx.err(`psql: option requires an argument -- '${ch}'\npsql: hint: Try "psql --help" for more information.\n`); return 1; }
      if (ch === 'c') cmds.push(v); else if (ch === 'd') c.db = v; else if (ch === 'U') c.user = v; else if (ch === 'h') c.host = v; else if (ch === 'p') c.port = v; else file = v;
    } else if (ch === 'l') list = true;
    else if (ch === 'W') c.forcePw = true;
    else if (ch && FAIL_OPTS.includes(ch)) { ctx.note(`option -${ch} is not simulated in this lab`); return 1; }
    else if (ch && NOTE_OPTS.includes(ch)) ctx.note(`option -${ch} is not simulated in this lab`);
    else { ctx.err(`psql: invalid option -- '${ch ?? t}'\npsql: hint: Try "psql --help" for more information.\n`); return 1; }
  }
  if (rest[0]) c.db = rest[0];
  if (rest[1]) c.user = rest[1];
  const s = await connect(ctx, 'psql', c);
  if (typeof s === 'number') return s;
  if (list) { ctx.out(listDatabases(s)); return 0; }
  if (file) {
    try {
      const text = ctx.m.fs.readFile(ctx.m.fs.resolve(ctx.cwd, file), ctx.cred);
      logSecrets(ctx, text);
      cmds.push(text);
    } catch { ctx.err(`${file}: No such file or directory\n`); return 1; }
  }
  if (cmds.length) {
    for (const sql of cmds) {
      for (const st of sql.split(/;\s*(?:\n|$)/).map((x) => x.trim()).filter(Boolean)) {
        if (st.startsWith('\\')) meta(s, st); else if (!exec(s, st)) s.failed = true;
      }
    }
    return s.failed ? 1 : 0;
  }
  ctx.out(`psql (${s.env.container ? '17.2 (Debian 17.2-1.pgdg120+1)' : '16.4 (Ubuntu 16.4-0ubuntu0.24.04.2)'})\nType "help" for help.\n\n`);
  await repl(ctx, {
    tag: 'psql> ',
    prompt: (open) => `${s.db}${open ? '-' : '='}${isSuper(s) ? '#' : '>'} `,
    meta: (l, open) => meta(s, l, open),
    run: (sql) => { exec(s, sql); },
  });
  return 0;
}

/** createdb, createuser, dropdb, dropuser: connect like psql (to `postgres`) and run one statement. */
export async function pgToolMain(ctx: Ctx, prog: 'createdb' | 'createuser' | 'dropdb' | 'dropuser'): Promise<number> {
  const a = ctx.argv.slice(1);
  const c: Conn = { forcePw: false, db: 'postgres' };
  const flags = new Set<string>();
  let owner = '';
  const rest: string[] = [];
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (!t.startsWith('-')) { rest.push(t); continue; }
    const ch = t[1];
    if (ch === 'U' || ch === 'h' || ch === 'p' || ch === 'O') {
      const v = t.length > 2 ? t.slice(2) : a[++i];
      if (v === undefined) { ctx.err(`${prog}: option requires an argument -- '${ch}'\n${prog}: hint: Try "${prog} --help" for more information.\n`); return 1; }
      if (ch === 'U') c.user = v; else if (ch === 'h') c.host = v; else if (ch === 'p') c.port = v; else owner = v;
    } else if ('sdPeiW'.includes(ch)) flags.add(ch);
    else { ctx.err(`${prog}: invalid option -- '${ch}'\n${prog}: hint: Try "${prog} --help" for more information.\n`); return 1; }
  }
  const who = rest[0];
  if (!who) { ctx.err(`${prog}: error: missing required argument ${prog.endsWith('db') ? 'database' : 'role'} name\n`); return 1; }
  let pw = '';
  if (flags.has('P')) {
    const p1 = await ctx.tty.readLine('Enter password for new role: ', { secret: true });
    const p2 = await ctx.tty.readLine('Enter it again: ', { secret: true });
    if (p1 === null || p2 === null) return 1;
    if (p1 !== p2) { ctx.err('Passwords didn\'t match.\n'); return 1; }
    ctx.secret(p1);
    pw = ` PASSWORD '${p1.replace(/'/g, "''")}'`;
  }
  const s = await connect(ctx, prog, c);
  if (typeof s === 'number') return s;
  const q = (x: string) => `"${x}"`;
  const sql = prog === 'createdb' ? `CREATE DATABASE ${q(who)}${owner ? ` OWNER ${q(owner)}` : ''}`
    : prog === 'dropdb' ? `DROP DATABASE ${q(who)}`
      : prog === 'dropuser' ? `DROP ROLE ${q(who)}`
        : `CREATE ROLE ${q(who)}${flags.has('s') ? ' SUPERUSER' : ''}${flags.has('d') ? ' CREATEDB' : ''} LOGIN${pw}`;
  const errs: string[] = [];
  const sink: Sess = { ...s, ctx: { ...ctx, out: () => undefined, err: (x: string) => { errs.push(x); } } };
  if (exec(sink, sql)) return 0;
  const what = { createdb: 'database creation', dropdb: 'database removal', createuser: 'creation of new role', dropuser: 'removal of role' }[prog];
  ctx.err(`${prog}: error: ${what} failed: ${errs.join('').trim()}\n`);
  return 1;
}
