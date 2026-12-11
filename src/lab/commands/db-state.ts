// Shared pieces of the database clients (Task 23): which server a client talks to (the host's service or the container it runs in),
// the listeners 5432/3306/6379, the REPL loop and how passwords typed in a REPL reach the encrypted log.
import type { Ctx, MyData, PgData, RedisVal } from '../types';
import type { Machine } from '../core/machine';
import { addAvailability } from '../shell/registry';
import { hashPw } from '../core/dbpw';
import { redactSecrets } from '../sync/redact';
import { activeContainer } from './docker-shell';
import { findImage, splitRef } from './docker-state';
import type { Container } from './docker-state';

export type DbKind = 'postgres' | 'mysql' | 'redis';
const SERVICE: Record<DbKind, string> = { postgres: 'postgresql', mysql: 'mysql', redis: 'redis-server' };
const PORT: Record<DbKind, number> = { postgres: 5432, mysql: 3306, redis: 6379 };
const CLIENT_PKG: Record<string, DbKind> = { 'postgresql-client-16': 'postgres', 'mysql-client-core-8.0': 'mysql', 'redis-tools': 'redis' };

/** Which database a container's image runs, or null. */
export function containerKind(m: Machine, c: Container): DbKind | null {
  const repo = splitRef(findImage(m, c.image)?.base ?? c.image).repo;
  return repo === 'postgres' ? 'postgres' : repo === 'mysql' || repo === 'mariadb' ? 'mysql' : repo === 'redis' ? 'redis' : null;
}
// inside a database container its own client exists even when the host has none installed
addAvailability((m, pkg) => {
  const c = activeContainer(m);
  return !!c && !!CLIENT_PKG[pkg] && containerKind(m, c) === CLIENT_PKG[pkg];
});

/** m.s.listeners follow the services: the three databases listen on 127.0.0.1 while their unit is active. */
export function syncDbListeners(m: Machine): void {
  m.s.listeners = m.s.listeners.filter((l) => !['postgres', 'mysql', 'redis'].includes(l.owner))
    .concat((Object.keys(SERVICE) as DbKind[]).filter((k) => m.s.services[SERVICE[k]]?.active).map((k) => ({ port: PORT[k], owner: k })));
}

export interface Env {
  /** null on the host */
  container: Container | null;
  pg: PgData; my: MyData; redis: Record<string, RedisVal>;
  /** Whether the server answers (the host's unit is active, or the container is running). */
  up: (k: DbKind) => boolean;
}
/** Most keys redis keeps in this lab (the state travels to the server). */
export const REDIS_MAX_KEYS = 200;
type Box = NonNullable<Machine['s']['dbs']['boxes']>[string];

/** The database a new container starts with, from its environment (plain here: call it when the container is created). */
function seedBox(c: Container): Box {
  // A reloaded container's secret-named values were saved as '[secret]': unset, for every variable.
  const e = Object.fromEntries(Object.entries(c.env ?? {}).filter(([, v]) => v !== '[secret]'));
  const real = (v: string | undefined): string | undefined => (v === '[secret]' ? undefined : v);
  const pgUser = e.POSTGRES_USER || 'postgres';
  const pg: PgData = { dbs: [], users: [{ name: pgUser, superuser: true, pw: hashPw(real(e.POSTGRES_PASSWORD) ?? '') }], grants: [], owners: {} };
  if (!real(e.POSTGRES_PASSWORD)) delete pg.users[0].pw;
  const pgDb = e.POSTGRES_DB || pgUser;
  if (pgDb !== 'postgres') { pg.dbs.push(pgDb); pg.owners![pgDb] = pgUser; }
  const my: MyData = { dbs: [], users: ['root@localhost'], grants: [], pw: {} };
  my.pw!['root@localhost'] = hashPw(real(e.MYSQL_ROOT_PASSWORD) ?? '');
  if (e.MYSQL_DATABASE) my.dbs.push(e.MYSQL_DATABASE);
  if (e.MYSQL_USER) {
    my.users.push(`${e.MYSQL_USER}@%`);
    my.pw![`${e.MYSQL_USER}@%`] = hashPw(real(e.MYSQL_PASSWORD) ?? '');
    if (e.MYSQL_DATABASE) my.grants.push(`${e.MYSQL_USER}@%:${e.MYSQL_DATABASE}`);
  }
  return { pg, my, redis: {} };
}

/** Called when a container is created: a database image gets its own persisted database state. */
export function seedContainerDb(m: Machine, c: Container): void {
  if (!containerKind(m, c)) return;
  const d = m.s.dbs;
  (d.boxes ??= {})[c.id] = seedBox(c);
}
/** Called when a container is removed. */
export function dropContainerDb(m: Machine, id: string): void {
  if (m.s.dbs.boxes) delete m.s.dbs.boxes[id];
}

export function envOf(ctx: Ctx): Env {
  const m = ctx.m;
  const d = m.s.dbs;
  const c = activeContainer(m);
  if (c) {
    const box = (d.boxes ??= {})[c.id] ??= seedBox(c);
    return { container: c, ...box, up: () => true };
  }
  d.postgres.owners ??= {};
  d.mysql.pw ??= {};
  return { container: null, pg: d.postgres, my: d.mysql, redis: d.redis ??= {}, up: (k) => !!m.s.services[SERVICE[k]]?.active };
}

/** The passwords in `line`, and the line with them replaced by `[secret]` (for the log). */
export function redactLine(line: string, prefix = ''): { line: string; secrets: string[] } {
  const r = redactSecrets(prefix + line);
  return { line: r.line.slice(prefix.length), secrets: r.secrets };
}
/** Records the passwords found in `text` (a script file) for the encrypted log of the running command. */
export function logSecrets(ctx: Ctx, text: string): void {
  for (const s of redactSecrets(text).secrets) ctx.secret(s);
}

/** Splits `text` at semicolons outside quotes; `rest` is the unfinished tail. */
export function splitStatements(text: string): { done: string[]; rest: string } {
  const done: string[] = [];
  let cur = '';
  let q = '';
  for (const ch of text) {
    if (q) { cur += ch; if (ch === q) q = ''; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; } else if (ch === ';') { done.push(cur.trim()); cur = ''; } else cur += ch;
  }
  return { done, rest: cur.trim() };
}

/**
 * A line-based client loop. `meta(line, open)` handles lines that run at once (`\q`, `exit`): true stops the loop, false means
 * handled, 'clear' drops the open statement, undefined = not a meta line. `run(sql)` executes one statement. Every statement
 * (and meta line) is logged as its own command entry, `tag` + the redacted text (`prefix` makes redaction rules see a command).
 */
export async function repl(ctx: Ctx, o: {
  tag: string; prefix?: string;
  prompt(open: boolean): string;
  meta(line: string, open: boolean): boolean | 'clear' | undefined;
  run(sql: string): void | Promise<void>;
}): Promise<void> {
  let rest = '';
  const log = (text: string): void => {
    const r = redactLine(text, o.prefix);
    ctx.logRepl?.(`${o.tag}${r.line}`, r.secrets);
  };
  for (;;) {
    const line = await ctx.tty.readLine(o.prompt(rest !== ''));
    if (line === null) { ctx.out('\n'); return; }
    const t = line.trim();
    const mt = o.meta(t, rest !== '');
    if (mt !== undefined) {
      log(t);
      if (mt === true) return;
      if (mt === 'clear') rest = '';
      continue;
    }
    if (!t && !rest) continue;
    const { done, rest: tail } = splitStatements(`${rest}${rest ? '\n' : ''}${line}`);
    for (const st of done) if (st) { log(`${st.replace(/\s+/g, ' ')};`); await o.run(st); }
    rest = tail;
  }
}
