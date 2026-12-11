// redis-cli against Redis 7.0.15 (Ubuntu 24.04) or a redis container. Strings only: PING, SET/GET, DEL, KEYS, INCR, TTL ...
import type { Ctx } from '../types';
import { REDIS_MAX_KEYS, envOf, redactLine } from './db-state';
import type { Env } from './db-state';

const quote = (s: string): string => `"${s.replace(/[\\"]/g, '\\$&').replace(/\n/g, '\\n')}"`;
type Reply = { k: 'ok' | 'int' | 'str' | 'nil' | 'err' | 'arr' | 'status'; v?: string | number; a?: string[] };
const ok: Reply = { k: 'ok' };
const err = (m: string): Reply => ({ k: 'err', v: m });
const int = (n: number): Reply => ({ k: 'int', v: n });
const str = (v: string): Reply => ({ k: 'str', v });
const NIL: Reply = { k: 'nil' };

function show(r: Reply, tty: boolean): string {
  if (!tty) {
    if (r.k === 'nil') return '\n';
    if (r.k === 'arr') return r.a!.length ? r.a!.join('\n') + '\n' : '';
    return `${r.k === 'err' ? '(error) ' : ''}${r.v ?? 'OK'}\n`.replace(/^OK\n$/, 'OK\n');
  }
  switch (r.k) {
    case 'ok': return 'OK\n';
    case 'status': return `${r.v}\n`;
    case 'int': return `(integer) ${r.v}\n`;
    case 'str': return `${quote(String(r.v))}\n`;
    case 'nil': return '(nil)\n';
    case 'err': return `(error) ${r.v}\n`;
    default: return r.a!.length ? r.a!.map((x, i) => `${i + 1}) ${quote(x)}`).join('\n') + '\n' : '(empty array)\n';
  }
}

const globRe = (p: string): RegExp => new RegExp(`^${p.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);
const INFO_SERVER = (v: string): string => [
  '# Server', `redis_version:${v}`, 'redis_git_sha1:00000000', 'redis_git_dirty:0', 'redis_mode:standalone', 'os:Linux 6.8.0-45-generic x86_64',
  'arch_bits:64', 'tcp_port:6379', 'config_file:/etc/redis/redis.conf', '',
].join('\r\n');

function run(ctx: Ctx, env: Env, sel: { db: number }, argv: string[]): Reply {
  const [cmd, ...a] = argv;
  const name = cmd.toLowerCase();
  const now = ctx.m.now();
  const key = (k: string): string => `${sel.db}:${k}`;
  const get = (k: string) => {
    const e = env.redis[key(k)];
    if (e?.exp !== undefined && e.exp <= now) { delete env.redis[key(k)]; return undefined; }
    return e;
  };
  const put = (k: string, v: { v: string; exp?: number }): Reply => {
    if (!env.redis[key(k)] && Object.keys(env.redis).length >= REDIS_MAX_KEYS) return err("OOM command not allowed when used memory > 'maxmemory'.");
    env.redis[key(k)] = v;
    return ok;
  };
  const arity = (min: number, max = min): Reply | null => (a.length < min || a.length > max ? err(`ERR wrong number of arguments for '${name}' command`) : null);
  switch (name) {
    case 'ping': return arity(0, 1) ?? (a[0] === undefined ? { k: 'status', v: 'PONG' } : str(a[0]));
    case 'set': {
      const bad = arity(2, 6);
      if (bad) return bad;
      let exp: number | undefined;
      let nx = false;
      for (let i = 2; i < a.length; i++) {
        const o = a[i].toUpperCase();
        if (o === 'EX' || o === 'PX') { const n = Number(a[++i]); if (!Number.isInteger(n) || n <= 0) return err('ERR value is not an integer or out of range'); exp = now + (o === 'EX' ? n * 1000 : n); }
        else if (o === 'NX') nx = true;
        else return err('ERR syntax error');
      }
      if (nx && get(a[0])) return NIL;
      return put(a[0], { v: a[1], exp });
    }
    case 'get': { const bad = arity(1); if (bad) return bad; const e = get(a[0]); return e ? str(e.v) : NIL; }
    case 'del': case 'exists': {
      if (!a.length) return err(`ERR wrong number of arguments for '${name}' command`);
      let n = 0;
      for (const k of a) if (get(k)) { n++; if (name === 'del') delete env.redis[key(k)]; }
      return int(n);
    }
    case 'incr': case 'decr': {
      const bad = arity(1);
      if (bad) return bad;
      const cur = get(a[0]);
      const n = cur ? Number(cur.v) : 0;
      if (!Number.isInteger(n) || (cur && cur.v.trim() === '')) return err('ERR value is not an integer or out of range');
      const next = n + (name === 'incr' ? 1 : -1);
      const r = put(a[0], { v: String(next), exp: cur?.exp });
      return r.k === 'err' ? r : int(next);
    }
    case 'keys': {
      const bad = arity(1);
      if (bad) return bad;
      const re = globRe(a[0]);
      const pre = `${sel.db}:`;
      return { k: 'arr', a: Object.keys(env.redis).filter((k) => k.startsWith(pre) && get(k.slice(pre.length))).map((k) => k.slice(pre.length)).filter((k) => re.test(k)) };
    }
    case 'ttl': { const bad = arity(1); if (bad) return bad; const e = get(a[0]); return int(!e ? -2 : e.exp === undefined ? -1 : Math.ceil((e.exp - now) / 1000)); }
    case 'expire': {
      const bad = arity(2);
      if (bad) return bad;
      const e = get(a[0]);
      if (!e) return int(0);
      e.exp = now + Number(a[1]) * 1000;
      return int(1);
    }
    case 'type': { const bad = arity(1); return bad ?? { k: 'status', v: get(a[0]) ? 'string' : 'none' }; }
    case 'dbsize': return int(Object.keys(env.redis).filter((k) => k.startsWith(`${sel.db}:`) && get(k.slice(String(sel.db).length + 1))).length);
    case 'flushall': case 'flushdb': {
      for (const k of Object.keys(env.redis)) if (name === 'flushall' || k.startsWith(`${sel.db}:`)) delete env.redis[k];
      return ok;
    }
    case 'select': {
      const n = Number(a[0]);
      if (!Number.isInteger(n)) return err('ERR value is not an integer or out of range');
      if (n < 0 || n > 15) return err('ERR DB index is out of range');
      sel.db = n;
      return ok;
    }
    case 'info': {
      const sec = (a[0] ?? 'default').toLowerCase();
      if (sec === 'server') return str(INFO_SERVER(env.container ? '7.4.1' : '7.0.15'));
      if (sec === 'keyspace') {
        const n = Object.keys(env.redis).length;
        return str(`# Keyspace\r\n${n ? `db0:keys=${n},expires=0,avg_ttl=0\r\n` : ''}`);
      }
      ctx.note('only INFO server and INFO keyspace are shown in this lab');
      return { k: 'arr', a: [] };
    }
    default:
      return err(`ERR unknown command '${cmd}', with args beginning with: ${a.map((x) => `'${x}' `).join('')}`);
  }
}

const FAIL_FLAGS = new Set(['-x', '-r', '-i', '-c', '-u', '-e', '-3', '--scan', '--bigkeys', '--memkeys', '--pipe', '--eval', '--rdb', '--latency', '--stat', '--cluster', '--tls', '--no-auth-warning-x']);

export async function redisCliMain(ctx: Ctx): Promise<number> {
  const a = ctx.argv.slice(1);
  let host = '127.0.0.1';
  let port = '6379';
  let pw: string | null = null;
  const sel = { db: 0 };
  const rest: string[] = [];
  let raw = false;
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (rest.length) { rest.push(t); continue; }
    if (t === '--version' || t === '-v') { ctx.out('redis-cli 7.0.15\n'); return 0; }
    if (t === '-h' || t === '-p' || t === '-a' || t === '-n' || t === '--pass') {
      const v = a[++i];
      if (v === undefined) { ctx.err(`Unrecognized option or bad number of args for: '${t}'\n`); return 1; }
      if (t === '-h') host = v; else if (t === '-p') port = v; else if (t === '-n') sel.db = Number(v) || 0; else pw = v;
    } else if (t === '--raw') raw = true;
    else if (t === '--no-auth-warning' || t === '--no-raw') ctx.note(`option ${t} is not simulated in this lab`);
    else if (FAIL_FLAGS.has(t)) { ctx.note(`option ${t} is not simulated in this lab`); return 1; }
    else if (t.startsWith('-') && t.length > 1) { ctx.err(`Unrecognized option or bad number of args for: '${t}'\n`); return 1; }
    else rest.push(t);
  }
  if (pw !== null) { ctx.secret(pw); ctx.err("Warning: Using a password with '-a' or '-u' option on the command line interface may not be safe.\n"); }
  const env = envOf(ctx);
  const local = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const addr = `${host}:${port}`;
  const down = !env.up('redis') || !local || port !== '6379';
  if (down && rest.length) { ctx.err(`Could not connect to Redis at ${addr}: Connection refused\n`); return 1; }
  const tty = ctx.isatty !== false && !raw;
  if (rest.length) {
    const r = run(ctx, env, sel, rest);
    (r.k === 'err' ? ctx.err : ctx.out)(show(r, tty));
    return 0;
  }
  if (down) ctx.err(`Could not connect to Redis at ${addr}: Connection refused\n`);
  for (;;) {
    const prompt = down ? 'not connected> ' : `${addr}${sel.db ? `[${sel.db}]` : ''}> `;
    const line = await ctx.tty.readLine(prompt);
    if (line === null) return 0;
    { const r = redactLine(line, 'redis-cli '); ctx.logRepl?.(`redis-cli> ${r.line}`, r.secrets); }
    const argv = [...line.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
    if (!argv.length) continue;
    if (/^(quit|exit)$/i.test(argv[0])) return 0;
    if (down) { ctx.err(`Could not connect to Redis at ${addr}: Connection refused\n`); continue; }
    ctx.out(show(run(ctx, env, sel, argv), tty));
  }
}
