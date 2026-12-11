// Node.js 18/22 and npm 9/10: node, nodejs, npm, npx, serve. A program that would start a server holds in the
// foreground (port listening) until Ctrl+C; nothing else of JavaScript is run. pm2 lives in pm2.ts and shares
// detectPort / launchCheck / appResponse with this file.
import { FsError } from '../types';
import type { Cred, Ctx, CommandFn } from '../types';
import type { Machine } from '../core/machine';
import type { Vfs } from '../core/vfs';
import { register } from '../shell/registry';
import { nodesourceMajor } from '../sim/packages';
import { registerResponder } from '../sim/http';
import type { HttpReq, HttpResp } from '../sim/http';
import { seedBins } from '../core/bins';
import { shellOf } from './session';
import { baseName } from './util';
import { BUILTINS, KEYWORDS } from '../shell/builtins';

const ROOT: Cred = { uid: 0, gid: 0, groups: [0] };

// ---------- small helpers ----------

export const nodeVersion = (m: Machine): string => /^(\d+\.\d+\.\d+)/.exec(m.s.packages.nodejs ?? '')?.[1] ?? '18.19.1';
const npmVersion = (m: Machine): string => {
  const major = nodesourceMajor(m);
  return major === null ? '9.2.0' : major >= 22 ? '10.9.0' : '10.8.2';
};
/** `npm install -g` goes below /usr/local with Ubuntu's nodejs and below /usr with NodeSource's. */
export const npmPrefix = (m: Machine): string => (nodesourceMajor(m) === null ? '/usr/local' : '/usr');
const read = (fs: Vfs, p: string): string | null => { try { return fs.readFile(p, ROOT); } catch { return null; } };
const isDir = (fs: Vfs, p: string): boolean => { try { return fs.stat(p).kind === 'dir'; } catch { return false; } };
const hash = (s: string): number => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h; };
const tstamp = (ctx: Ctx): string => new Date(ctx.m.now()).toISOString().replace(/[:.]/g, '_');
const legacyNpm = (m: Machine): boolean => npmVersion(m).startsWith('9.');
/** npm's error prefix follows the installed npm: 9.x prints `npm ERR!`, 10.x prints `npm error`. */
export const npmErrText = (m: Machine, lines: string[]): string =>
  lines.map((l) => (legacyNpm(m) ? `npm ERR! ${l}` : `npm error${l ? ` ${l}` : ''}`) + '\n').join('');
const logLine = (ctx: Ctx): string => {
  const path = `${ctx.home}/.npm/_logs/${tstamp(ctx)}-debug-0.log`;
  return legacyNpm(ctx.m)
    ? `\nnpm ERR! A complete log of this run can be found in:\nnpm ERR!     ${path}\n`
    : `npm error A complete log of this run can be found in: ${path}\n`;
};
const errBlock = (ctx: Ctx, lines: string[]): void => ctx.err(npmErrText(ctx.m, lines) + logLine(ctx));
/** The ENOENT lines for a package.json that is not there (npm 9 and 10 word the `enoent` line differently). */
const enoentLines = (m: Machine, pj: string): string[] => [
  'code ENOENT', 'syscall open', `path ${pj}`, 'errno -2',
  legacyNpm(m) ? `enoent ENOENT: no such file or directory, open '${pj}'` : `enoent Could not read package.json: Error: ENOENT: no such file or directory, open '${pj}'`,
  'enoent This is related to npm not being able to find a file.', legacyNpm(m) ? 'enoent ' : 'enoent',
];

export interface PkgJson {
  name?: string; version?: string; main?: string; type?: string;
  scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string>;
}
export function readPkg(fs: Vfs, dir: string): PkgJson | null | 'bad' {
  const t = read(fs, `${dir}/package.json`);
  if (t === null) return null;
  try { const j = JSON.parse(t); return j && typeof j === 'object' ? j as PkgJson : 'bad'; } catch { return 'bad'; }
}
const allDeps = (p: PkgJson): Record<string, string> => ({ ...p.devDependencies, ...p.dependencies });

// ---------- ports ----------

const PORT_IN_ENV = /^\s*(?:export\s+)?PORT\s*=\s*['"]?(\d+)/m;
/** First port the program text would listen on; `env` PORT counts where the code reads process.env.PORT. */
function listenPortIn(src: string, env: Record<string, string>): number | null {
  const usesEnv = /process\.env\.PORT/.test(src);
  const fromEnv = usesEnv && /^\d+$/.test(env.PORT ?? '') ? +env.PORT : null;
  const direct = /\.listen\(\s*(?:process\.env\.PORT\s*(?:\|\||\?\?)\s*)?(\d+)/.exec(src);
  if (direct) return fromEnv ?? +direct[1];
  const viaVar = /\.listen\(\s*([A-Za-z_]\w*)\s*[,)]/.exec(src);
  if (viaVar) {
    const d = new RegExp(`(?:const|let|var)\\s+${viaVar[1]}\\s*=\\s*(?:process\\.env\\.PORT\\s*(?:\\|\\||\\?\\?)\\s*)?['"]?(\\d+)`).exec(src);
    if (d) return fromEnv ?? +d[1];
  }
  const opt = /\bport:\s*(\d+)/.exec(src);
  return opt ? +opt[1] : null;
}
const SCRIPT_TARGET = /\b(?:node|nodemon|ts-node)\s+(?:-\S+\s+)*([^\s&|;]+\.(?:c|m)?[jt]s)\b/;
/** The program file `package.json` runs: scripts.start target, then `main`, then server.js / index.js / app.js. */
export function entryOf(fs: Vfs, dir: string): string | null {
  const pkg = readPkg(fs, dir);
  const cand: string[] = [];
  if (pkg && pkg !== 'bad') {
    const t = pkg.scripts?.start && SCRIPT_TARGET.exec(pkg.scripts.start)?.[1];
    if (t) cand.push(t);
    if (pkg.main) cand.push(pkg.main);
  }
  cand.push('server.js', 'index.js', 'app.js', 'bin/www');
  return cand.find((c) => read(fs, `${dir}/${c}`) !== null) ?? null;
}

/**
 * The port an app in `appDir` listens on, or null when nothing says: `PORT` in `env`, then `PORT=` in `.env`,
 * then `listen(<number>` / `port: <number>` in the program file, then the framework's default.
 */
export function detectPort(fs: Vfs, appDir: string, env: Record<string, string>): number | null {
  if (/^\d+$/.test(env.PORT ?? '')) return +env.PORT;
  const dotenv = PORT_IN_ENV.exec(read(fs, `${appDir}/.env`) ?? '');
  if (dotenv) return +dotenv[1];
  const entry = entryOf(fs, appDir);
  const src = entry ? read(fs, `${appDir}/${entry}`) : null;
  const inSrc = src ? listenPortIn(src, env) : null;
  if (inSrc !== null) return inSrc;
  const pkg = readPkg(fs, appDir);
  const start = pkg && pkg !== 'bad' ? (pkg.scripts?.start ?? '') : '';
  if (/\bvite preview\b/.test(start)) return 4173;
  if (/\bvite\b/.test(start)) return 5173;
  if (/\bnext (?:start|dev)\b/.test(start) || /\breact-scripts start\b/.test(start)) return 3000;
  if (entry === 'bin/www' || (src && /\bbin\/www\b/.test(start))) return 3000;
  return null;
}

const BUILTIN = new Set(['assert', 'buffer', 'child_process', 'cluster', 'crypto', 'dns', 'events', 'fs', 'http', 'http2', 'https', 'module', 'net', 'os', 'path', 'process', 'querystring', 'readline', 'stream', 'timers', 'tls', 'url', 'util', 'vm', 'worker_threads', 'zlib']);

function missingModule(fs: Vfs, dir: string, src: string): { name: string; line: number; col: number } | null {
  const re = /(?:\brequire\(\s*|\bfrom\s+|\bimport\s+)['"]([^'"./][^'"]*)['"]/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    if (m[1].startsWith('node:')) continue;
    const parts = m[1].split('/');
    const name = m[1].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    if (BUILTIN.has(name)) continue;
    let d = dir;
    for (;;) {
      if (isDir(fs, `${d}/node_modules/${name}`)) break;
      if (d === '/') {
        const before = src.slice(0, m.index);
        const line = before.split('\n').length;
        const col = m.index - before.lastIndexOf('\n');
        return { name, line, col };
      }
      d = d.slice(0, d.lastIndexOf('/')) || '/';
    }
  }
  return null;
}

export type Launch =
  | { kind: 'listen'; port: number }
  | { kind: 'none' }
  | { kind: 'crash'; text: string; port?: number };

/** What starting `file` (absolute) from `dir` does: listens, exits with node's own crash text, or runs without a server. */
export function launchCheck(m: Machine, ctx: { cred: Cred; env: Record<string, string> }, dir: string, file: string, env: Record<string, string>): Launch {
  const ver = `\nNode.js v${nodeVersion(m)}\n`;
  const src = read(m.fs, file);
  if (src === null) {
    return { kind: 'crash', text: `node:internal/modules/cjs/loader:1080\n  throw err;\n  ^\n\nError: Cannot find module '${file}'\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1077:15)\n    at Module._load (node:internal/modules/cjs/loader:922:27)\n    at Function.executeUserEntryPoint [as runMain] (node:internal/modules/run_main:86:12)\n    at node:internal/main/run_main_module:23:47 {\n  code: 'MODULE_NOT_FOUND',\n  requireStack: []\n}\n${ver}` };
  }
  const miss = missingModule(m.fs, dir, src);
  if (miss) {
    return { kind: 'crash', text: `node:internal/modules/cjs/loader:1080\n  throw err;\n  ^\n\nError: Cannot find module '${miss.name}'\nRequire stack:\n- ${file}\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1077:15)\n    at Module._load (node:internal/modules/cjs/loader:922:27)\n    at Module.require (node:internal/modules/cjs/loader:1143:19)\n    at require (node:internal/modules/helpers:121:18)\n    at Object.<anonymous> (${file}:${miss.line}:${miss.col}) {\n  code: 'MODULE_NOT_FOUND',\n  requireStack: [ '${file}' ]\n}\n${ver}` };
  }
  const full = { ...env };
  const dotenv = PORT_IN_ENV.exec(read(m.fs, `${dir}/.env`) ?? '');
  if (full.PORT === undefined && dotenv) full.PORT = dotenv[1];
  const port = listenPortIn(src, full);
  if (port === null) return { kind: 'none' };
  const used = m.s.listeners.some((l) => l.port === port);
  const denied = port < 1024 && ctx.cred.uid !== 0;
  if (!used && !denied) return { kind: 'listen', port };
  const code = denied ? ['EACCES', -13, 'permission denied'] : ['EADDRINUSE', -98, 'address already in use'];
  const text = `node:events:497\n      throw er; // Unhandled 'error' event\n      ^\n\nError: listen ${code[0]}: ${code[2]} :::${port}\n    at Server.setupListenHandle [as _listen2] (node:net:1817:16)\n    at listenInCluster (node:net:1865:12)\n    at Server.listen (node:net:1953:7)\n    at Function.listen (${dir}/node_modules/express/lib/application.js:635:24)\n    at Object.<anonymous> (${file}:1:1)\nEmitted 'error' event on Server instance at:\n    at emitErrorNT (node:net:1844:8)\n    at process.processTicksAndRejections (node:internal/process/task_queues:82:21) {\n  code: '${code[0]}',\n  errno: ${code[1]},\n  syscall: 'listen',\n  address: '::',\n  port: ${port}\n}\n${ver}`;
  return { kind: 'crash', text, port };
}

/** The first `console.log('…')` text of the program (what pm2 logs shows as the app's output). */
export function firstLog(fs: Vfs, file: string, port: number): string | null {
  const x = /console\.log\(\s*(['"`])([^\n]*?)\1/.exec(read(fs, file) ?? '');
  return x ? x[2].replace(/\$\{[^}]*\}/g, String(port)) : null;
}

// ---------- who answers on the port ----------

export const BUILT_DIRS = ['dist', 'build', 'out'];
const MIME: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8', svg: 'image/svg+xml', txt: 'text/plain; charset=utf-8' };

/** HTTP answer of an app started in `cwd`: the built index.html (and files next to it), else `Hello from <name>`. */
export function appResponse(m: Machine, a: { name: string; cwd: string }, req: HttpReq): HttpResp {
  const pkg = readPkg(m.fs, a.cwd);
  const express = pkg && pkg !== 'bad' && 'express' in allDeps(pkg);
  const base: Record<string, string> = express ? { 'X-Powered-By': 'Express' } : {};
  const path = req.path.split('?')[0];
  const built = BUILT_DIRS.find((d) => read(m.fs, `${a.cwd}/${d}/index.html`) !== null);
  if (built) {
    const file = path === '/' ? 'index.html' : decodeURIComponent(path.slice(1));
    const hit = !file.includes('..') ? read(m.fs, `${a.cwd}/${built}/${file}`) : null;
    const body = hit ?? read(m.fs, `${a.cwd}/${built}/index.html`) ?? '';
    return { status: 200, headers: { ...base, 'Content-Type': MIME[(hit !== null ? file : 'index.html').split('.').pop() ?? ''] ?? 'application/octet-stream' }, body };
  }
  if (path === '/') return { status: 200, headers: { ...base, 'Content-Type': 'text/html; charset=utf-8' }, body: `Hello from ${a.name}` };
  const body = `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>Cannot ${req.method} ${path}</pre>\n</body>\n</html>\n`;
  return { status: 404, headers: { ...base, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'" }, body };
}

// ---------- foreground processes ----------

interface Held { name: string; cwd: string }
const holds = new Map<string, Held>();
let holdSeq = 1;
/** Held programs live only in this page: a listener left in a saved state (page closed during `node app.js`) is dropped. */
export function dropStaleHolds(m: Machine): void {
  m.s.listeners = m.s.listeners.filter((l) => !l.owner.startsWith('node:') || holds.has(l.owner));
}
/** Programs held in the foreground right now (`node app.js`, `npm start`): the port each listens on and its folder. */
export function heldApps(m: Machine): { port: number; cwd: string }[] {
  return m.s.listeners.flatMap((l) => { const h = holds.get(l.owner); return h ? [{ port: l.port, cwd: h.cwd }] : []; });
}
registerResponder('node', (req, m) => {
  const owner = m.s.listeners.find((l) => l.port === req.port && holds.has(l.owner))?.owner;
  const h = owner ? holds.get(owner) : undefined;
  return h ? appResponse(m, h, req) : null;
});

/** Keep the port open until Ctrl+C (exit 130). */
export async function hold(ctx: Ctx, port: number, h: Held): Promise<number> {
  const owner = `node:${holdSeq++}`;
  holds.set(owner, h);
  ctx.m.s.listeners.push({ port, owner });
  const sh = shellOf(ctx);
  try {
    while (!ctx.tty.interrupted()) {
      await sh.delay(200);
      await ctx.tty.yield();
    }
  } finally {
    holds.delete(owner);
    ctx.m.s.listeners = ctx.m.s.listeners.filter((l) => l.owner !== owner);
  }
  return 130;
}
const FOREGROUND = '[lab] the app would now run in the foreground; press Ctrl+C to stop\n';
const dim = (s: string): string => `\x1b[2m${s}\x1b[0m`;

async function runProgram(ctx: Ctx, dir: string, file: string, env: Record<string, string>): Promise<number> {
  dropStaleHolds(ctx.m);
  const r = launchCheck(ctx.m, ctx, dir, file, env);
  if (r.kind === 'crash') { ctx.err(r.text); return 1; }
  if (r.kind === 'none') { ctx.note('running JavaScript is only simulated for programs that start a server'); return 0; }
  ctx.out(dim(FOREGROUND));
  return hold(ctx, r.port, { name: baseName(dir) || 'app', cwd: dir });
}

const REAL_NODE_FLAGS = /^(?:-e|--eval|-p|--print|-r|--require|-c|--check|-i|--interactive|-h|--help|--inspect(?:-brk)?(?:=.*)?|--watch(?:-path)?(?:=.*)?|--env-file(?:=.*)?|--trace-\w[\w-]*|--max-old-space-size(?:=.*)?|--harmony[\w-]*|--no-warnings|--enable-source-maps|--experimental-[\w-]+|--input-type(?:=.*)?|--stack-trace-limit(?:=.*)?|--title(?:=.*)?)$/;
const nodeCmd: CommandFn = async (ctx) => {
  const args = ctx.argv.slice(1);
  const a = args[0];
  if (a === '-v' || a === '--version') { ctx.out(`v${nodeVersion(ctx.m)}\n`); return 0; }
  if (a === undefined) { ctx.note('the node REPL is not simulated in this lab'); return 0; }
  if (a.startsWith('-')) {
    if (REAL_NODE_FLAGS.test(a)) { ctx.note(`option ${a} is not simulated in this lab`); return 0; }
    ctx.err(`${ctx.argv[0]}: bad option: ${a}\n`);
    return 9;
  }
  const file = ctx.m.fs.resolve(ctx.cwd, a);
  const dir = file.slice(0, file.lastIndexOf('/')) || '/';
  return runProgram(ctx, dir, file, ctx.env);
};
register('node', nodeCmd, { pkg: 'nodejs', path: '/usr/bin/node' });
register('nodejs', nodeCmd, { pkg: 'nodejs', path: '/usr/bin/nodejs' });

// ---------- npm ----------

/** The folder npm treats as the project: the nearest one up from here with a package.json. */
function projectDir(ctx: Ctx): string {
  let d = ctx.cwd;
  for (;;) {
    if (read(ctx.m.fs, `${d}/package.json`) !== null) return d;
    if (d === '/') return ctx.cwd;
    d = d.slice(0, d.lastIndexOf('/')) || '/';
  }
}
const tilde = (v: string): string => v.replace(/^[\^~>=<\s]+/, '').split(/\s|\|/)[0].replace(/^(\d+)$/, '$1.0.0').replace(/^(\d+\.\d+)$/, '$1.0') || '1.0.0';
const stableVersion = (name: string): string => `${1 + hash(name) % 4}.${hash(name + 'm') % 12}.${hash(name + 'p') % 9}`;
const transitive = (name: string): number => 2 + hash(name) % 14;

class Eacces extends Error { constructor(readonly path: string) { super(path); } }
function put(ctx: Ctx, path: string, data: string): void {
  const fs = ctx.m.fs;
  try {
    const parent = path.slice(0, path.lastIndexOf('/')) || '/';
    if (!fs.exists(parent)) fs.mkdir(parent, ctx.cred, { parents: true, mode: 0o777 & ~ctx.umask });
    fs.writeFile(path, data, ctx.cred, { mode: 0o666 & ~ctx.umask });
  } catch (e) { if (e instanceof FsError) throw new Eacces(e.path || path); throw e; }
}
function eaccesOut(ctx: Ctx, path: string): number {
  const e = `EACCES: permission denied, mkdir '${path}'`;
  errBlock(ctx, ['code EACCES', 'syscall mkdir', `path ${path}`, 'errno -13', e, ` [Error: ${e}] {`, '  errno: -13,', "  code: 'EACCES',", "  syscall: 'mkdir',", `  path: '${path}'`, '}', '', 'The operation was rejected by your operating system.', 'It is likely you do not have the permissions to access this file as the current user', '', 'If you believe this might be a permissions issue, please double-check the', 'permissions of the file and its containing directories, or try running', 'the command again as root/Administrator.']);
  return 243;
}

const funding = (n: number): string => {
  const k = Math.max(1, Math.floor(n / 6));
  return `${k} ${k === 1 ? 'package is' : 'packages are'} looking for funding\n  run \`npm fund\` for details\n`;
};
const GLOBAL_OK = new Set(['pm2', 'serve']);
export const globalInstalled = (m: Machine, name: string): boolean =>
  ['/usr', '/usr/local'].some((p) => m.fs.exists(`${p}/lib/node_modules/${name}/package.json`));

function installGlobal(ctx: Ctx, names: string[]): number {
  const m = ctx.m;
  const prefix = npmPrefix(m);
  const todo = names.map((n) => n.replace(/(?<=.)@.*$/, ''));
  const bad = todo.find((n) => !GLOBAL_OK.has(n));
  if (bad) { ctx.note(`npm install -g ${bad} is not simulated in this lab (only pm2 and serve)`); return 1; }
  if (!todo.length) { ctx.note('npm install -g needs a package name'); return 1; }
  if (ctx.cred.uid !== 0) return eaccesOut(ctx, `${prefix}/lib/node_modules/${todo[0]}`);
  let added = 0;
  for (const n of todo) {
    const ver = n === 'pm2' ? '5.4.2' : '14.2.4';
    put(ctx, `${prefix}/lib/node_modules/${n}/package.json`, JSON.stringify({ name: n, version: ver }, null, 2) + '\n');
    seedBins(m, [{ name: n, path: `${prefix}/lib/node_modules/${n}/bin/${n}` }, { name: n, path: `${prefix}/bin/${n}` }]);
    added += n === 'pm2' ? 133 : 87;
  }
  ctx.out(`\nadded ${added} packages in 8s\n\n${funding(added)}`);
  return 0;
}

function lockText(name: string, version: string, deps: Record<string, string>): string {
  return JSON.stringify({ name, version, lockfileVersion: 3, requires: true, packages: { '': { name, version, dependencies: deps } } }, null, 2) + '\n';
}

function install(ctx: Ctx, ci: boolean, rest: string[]): number {
  const m = ctx.m;
  const flags = rest.filter((a) => a.startsWith('-'));
  const names = rest.filter((a) => !a.startsWith('-'));
  if (flags.includes('-g') || flags.includes('--global')) return installGlobal(ctx, names);
  const dir = projectDir(ctx);
  const pj = `${dir}/package.json`;
  const loaded = readPkg(m.fs, dir);
  if (loaded === 'bad') { errBlock(ctx, ['code EJSONPARSE', `path ${pj}`, 'JSON.parse Invalid package.json: JSONParseError: Unexpected token in JSON']); return 1; }
  try {
    let pkg = loaded;
    if (!pkg && names.length && !ci) pkg = { name: baseName(dir).toLowerCase().replace(/[^a-z0-9._-]/g, '-'), version: '1.0.0' };
    if (!pkg) {
      errBlock(ctx, enoentLines(m, pj));
      return 254;
    }
    if (ci && read(m.fs, `${dir}/package-lock.json`) === null && read(m.fs, `${dir}/npm-shrinkwrap.json`) === null) {
      errBlock(ctx, ['code EUSAGE', '', 'The `npm ci` command can only install with an existing package-lock.json or', 'npm-shrinkwrap.json with lockfileVersion >= 1. Run an install with npm@5 or', 'later to generate a package-lock.json file, then try again.', '', 'Clean install a project', '', 'Usage:', 'npm ci', '', 'Run "npm help ci" for more info']);
      return 1;
    }
    if (names.length) {
      const dev = flags.some((f) => f === '-D' || f === '--save-dev');
      const key = dev ? 'devDependencies' : 'dependencies';
      pkg[key] = { ...pkg[key] };
      for (const spec of names) {
        const name = spec.replace(/(?<=.)@.*$/, '');
        const given = spec.slice(name.length + 1);
        pkg[key]![name] = given ? (/^\d/.test(given) ? `^${given}` : given) : `^${stableVersion(name)}`;
      }
      put(ctx, pj, JSON.stringify(pkg, null, 2) + '\n');
      ctx.note('packages are not downloaded in this lab: npm creates the folders and package.json entries only');
    }
    const deps = allDeps(pkg);
    const nm = `${dir}/node_modules`;
    if (ci && m.fs.exists(nm)) rmTree(ctx, nm);
    const missing = Object.keys(deps).filter((d) => !m.fs.exists(`${nm}/${d}/package.json`));
    for (const d of missing) put(ctx, `${nm}/${d}/package.json`, JSON.stringify({ name: d, version: tilde(deps[d]) }, null, 2) + '\n');
    if (missing.length) put(ctx, `${nm}/.package-lock.json`, lockText(pkg.name ?? baseName(dir), pkg.version ?? '1.0.0', deps));
    if (read(m.fs, `${dir}/package-lock.json`) === null) put(ctx, `${dir}/package-lock.json`, lockText(pkg.name ?? baseName(dir), pkg.version ?? '1.0.0', deps));
    const total = Object.keys(deps).reduce((n, d) => n + 1 + transitive(d), 0);
    const audited = Object.keys(deps).length ? total + 1 : 0;
    const added = missing.reduce((n, d) => n + 1 + transitive(d), 0);
    if (!missing.length) ctx.out(`\nup to date, audited ${audited} package${audited === 1 ? '' : 's'} in 1s\n\n${funding(total)}\nfound 0 vulnerabilities\n`);
    else ctx.out(`\nadded ${added} package${added === 1 ? '' : 's'}, and audited ${added + 1} packages in 3s\n\n${funding(added)}\nfound 0 vulnerabilities\n`);
    return 0;
  } catch (e) {
    if (e instanceof Eacces) return eaccesOut(ctx, e.path);
    throw e;
  }
}

function rmTree(ctx: Ctx, p: string): void {
  const fs = ctx.m.fs;
  try {
    if (fs.lstat(p).kind === 'dir') { for (const c of fs.readdir(p, ROOT)) rmTree(ctx, `${p}/${c}`); fs.rmdir(p, ctx.cred); } else fs.unlink(p, ctx.cred);
  } catch (e) { if (e instanceof FsError) throw new Eacces(p); throw e; }
}

/** `npm init -y`: npm's default package.json in the current folder. */
function initYes(ctx: Ctx): number {
  const pj = `${ctx.cwd}/package.json`;
  const old = readPkg(ctx.m.fs, ctx.cwd);
  const base = { name: baseName(ctx.cwd).toLowerCase().replace(/[^a-z0-9._-]/g, '-') || 'app', version: '1.0.0', description: '', main: 'index.js',
    scripts: { test: 'echo "Error: no test specified" && exit 1' }, keywords: [], author: '', license: 'ISC' };
  const text = JSON.stringify(old && old !== 'bad' ? { ...base, ...old } : base, null, 2);
  try { put(ctx, pj, text + '\n'); } catch (e) { if (e instanceof Eacces) return eaccesOut(ctx, e.path); throw e; }
  ctx.out(`Wrote to ${pj}:\n\n${text}\n\n\n`);
  return 0;
}

// ----- scripts -----

/** Commands a package puts in node_modules/.bin under another name than its own. */
const BIN_OF: Record<string, string> = { tsc: 'typescript', tsserver: 'typescript', 'ts-node': 'ts-node', tsx: 'tsx' };
const binInNodeModules = (fs: Vfs, dir: string, cmd: string): boolean =>
  isDir(fs, `${dir}/node_modules/${BIN_OF[cmd] ?? cmd}`) || fs.exists(`${dir}/node_modules/.bin/${cmd}`);
const BUILD_TOOLS: Record<string, string> = { vite: 'vite', next: 'next', 'react-scripts': 'react-scripts', webpack: 'webpack' };
const hex = (s: string, n = 8): string => hash(s).toString(16).padStart(8, '0').slice(0, n);
const PLACEHOLDER = (name: string): string => `<!doctype html>\n<html lang="en">\n  <head>\n    <meta charset="UTF-8" />\n    <title>${name}</title>\n  </head>\n  <body>\n    <div id="root"></div>\n  </body>\n</html>\n`;

function build(ctx: Ctx, tool: string, dir: string, pkg: PkgJson, cmd: string): number {
  const name = pkg.name ?? baseName(dir);
  const html = read(ctx.m.fs, `${dir}/index.html`) ?? read(ctx.m.fs, `${dir}/public/index.html`) ?? PLACEHOLDER(name);
  const w = (p: string, d: string) => put(ctx, `${dir}/${p}`, d);
  if (tool === 'vite') {
    const js = `assets/index-${hex(name)}.js`, css = `assets/index-${hex(name + 'c')}.css`;
    w('dist/index.html', html); w(`dist/${js}`, '/* built bundle */\n'); w(`dist/${css}`, '/* built styles */\n');
    ctx.out(`vite v5.4.11 building for production...\ntransforming...\n✓ 34 modules transformed.\nrendering chunks...\ncomputing gzip size...\ndist/index.html                  ${(html.length / 1000).toFixed(2)} kB │ gzip:  0.30 kB\ndist/${css}   1.39 kB │ gzip:  0.71 kB\ndist/${js}   143.36 kB │ gzip: 46.09 kB\n✓ built in 1.20s\n`);
  } else if (tool === 'react-scripts') {
    const js = `static/js/main.${hex(name)}.js`;
    w('build/index.html', html); w(`build/${js}`, '/* built bundle */\n'); w('build/asset-manifest.json', '{"files":{}}\n');
    ctx.out(`Creating an optimized production build...\nCompiled successfully.\n\nFile sizes after gzip:\n\n  46.65 kB  build/${js}\n  1.78 kB   build/static/js/453.${hex(name + 'x')}.chunk.js\n\nThe project was built assuming it is hosted at /.\nThe build folder is ready to be deployed.\nYou may serve it with a static server:\n\n  npm install -g serve\n  serve -s build\n\nFind out more about deployment here:\n\n  https://cra.link/deployment\n\n`);
  } else if (tool === 'next') {
    const cfg = ['next.config.js', 'next.config.mjs', 'next.config.ts'].map((f) => read(ctx.m.fs, `${dir}/${f}`)).find((t) => t !== null) ?? '';
    const exp = /output:\s*['"]export['"]/.test(cfg) || /next export/.test(cmd);
    w('.next/BUILD_ID', hex(name + 'b') + '\n'); w('.next/server/app/index.html', html); w('.next/static/chunks/main.js', '/* built bundle */\n');
    if (exp) { w('out/index.html', html); w('out/_next/static/chunks/main.js', '/* built bundle */\n'); }
    ctx.out(`  ▲ Next.js 14.2.5\n\n   Creating an optimized production build ...\n ✓ Compiled successfully\n ✓ Linting and checking validity of types\n ✓ Collecting page data\n ✓ Generating static pages (5/5)\n ✓ Collecting build traces\n ✓ Finalizing page optimization\n\nRoute (app)                              Size     First Load JS\n┌ ○ /                                    5.3 kB         92.1 kB\n└ ○ /_not-found                          871 B          87.9 kB\n\n○  (Static)  prerendered as static content\n\n`);
  } else {
    w('dist/index.html', html); w('dist/main.js', '/* built bundle */\n');
    ctx.out(`asset main.js 143 KiB [emitted] [minimized] (name: main)\nwebpack 5.96.1 compiled successfully in 1820 ms\n`);
  }
  return 0;
}

const argPort = (words: string[], d: number | null, env: Record<string, string>): number | null => {
  const i = words.findIndex((w) => w === '--port' || w === '-p');
  return i >= 0 && /^\d+$/.test(words[i + 1] ?? '') ? +words[i + 1] : /^\d+$/.test(env.PORT ?? '') ? +env.PORT : d;
};

/** One shell word of a package script (after `&&` splitting): the tools this lab knows, else the lab shell. */
async function runWord(ctx: Ctx, dir: string, pkg: PkgJson, word: string, depth: number): Promise<number> {
  const m = ctx.m;
  const env = { ...ctx.env };
  let toks = word.trim().split(/\s+/);
  while (toks.length && /^[A-Za-z_]\w*=/.test(toks[0])) { const [k, ...v] = toks.shift()!.split('='); env[k] = v.join('=').replace(/^['"]|['"]$/g, ''); }
  const [cmd, ...args] = toks;
  if (cmd === 'npm' && (args[0] === 'run' || args[0] === 'start' || args[0] === 'test')) {
    if (depth > 5) return 1;
    return runScript(ctx, dir, args[0] === 'run' ? args[1] : args[0], depth + 1);
  }
  if (cmd === 'node' || cmd === 'nodemon') {
    const f = args.find((a) => !a.startsWith('-'));
    if (cmd === 'nodemon' && !isDir(m.fs, `${dir}/node_modules/nodemon`)) { ctx.err('sh: 1: nodemon: not found\n'); return 127; }
    if (!f) return 0;
    return runProgram(ctx, dir, m.fs.resolve(dir, f), env);
  }
  const tool = BUILD_TOOLS[cmd];
  if (!tool) {
    if (cmd && !cmd.includes('/') && binInNodeModules(m.fs, dir, cmd)) { ctx.note(`${cmd} is not simulated in this lab`); return 0; }
    if (cmd && !cmd.includes('/') && !(cmd in BUILTINS) && !KEYWORDS.has(cmd) && !shellOf(ctx).isAvailable(cmd)) { ctx.err(`sh: 1: ${cmd}: not found\n`); return 127; }
    return ctx.sh.run(word);
  }
  if (!isDir(m.fs, `${dir}/node_modules/${tool}`)) { ctx.err(`sh: 1: ${cmd}: not found\n`); return 127; }
  const sub = args.find((a) => !a.startsWith('-'));
  if (sub === 'build' || (tool === 'webpack' && sub !== 'serve')) return build(ctx, tool, dir, pkg, word);
  if (tool === 'next' && sub === 'export') return build(ctx, 'next', dir, pkg, word);
  dropStaleHolds(m);
  let port: number;
  if (tool === 'vite') {
    const preview = sub === 'preview';
    if (preview && !BUILT_DIRS.some((d) => isDir(m.fs, `${dir}/${d}`))) { ctx.err('Error: The directory "dist" does not exist. Did you build your project?\n'); return 1; }
    const given = argPort(args, null, {});
    port = given ?? (preview ? 4173 : 5173);
    ctx.out(preview ? `\n  ➜  Local:   http://localhost:${port}/\n  ➜  Network: use --host to expose\n` : `\n  VITE v5.4.11  ready in 312 ms\n\n  ➜  Local:   http://localhost:${port}/\n  ➜  Network: use --host to expose\n`);
  } else if (tool === 'next') {
    if (sub === 'start' && !isDir(m.fs, `${dir}/.next`)) { ctx.err("Error: Could not find a production build in the '.next' directory. Try building your app with 'next build' before starting the production server. https://nextjs.org/docs/messages/production-start-no-build-id\n"); return 1; }
    port = argPort(args, 3000, env) ?? 3000;
    ctx.out(`  ▲ Next.js 14.2.5\n  - Local:        http://localhost:${port}\n\n ✓ Starting...\n ✓ Ready in 1843ms\n`);
  } else if (tool === 'react-scripts') {
    port = argPort(args, 3000, env) ?? 3000;
    ctx.out(`Starting the development server...\n`);
  } else { ctx.note(`${cmd} ${sub ?? ''} is not simulated in this lab`); return 0; }
  if (m.s.listeners.some((l) => l.port === port)) { ctx.err(`Error: listen EADDRINUSE: address already in use :::${port}\n`); return 1; }
  ctx.out(dim(FOREGROUND));
  return hold(ctx, port, { name: pkg.name ?? baseName(dir), cwd: dir });
}

async function runScript(ctx: Ctx, dir: string, name: string | undefined, depth = 0): Promise<number> {
  const pkg = readPkg(ctx.m.fs, dir);
  if (pkg === null || pkg === 'bad') { errBlock(ctx, enoentLines(ctx.m, `${dir}/package.json`)); return 254; }
  const scripts = pkg.scripts ?? {};
  if (!name) {
    const names = Object.keys(scripts);
    ctx.out(names.length ? `Scripts available in ${pkg.name ?? baseName(dir)}@${pkg.version ?? '1.0.0'} via \`npm run-script\`:\n${names.map((n) => `  ${n}\n    ${scripts[n]}\n`).join('')}\n` : '');
    return 0;
  }
  let cmd = scripts[name];
  if (cmd === undefined && name === 'start' && read(ctx.m.fs, `${dir}/server.js`) !== null) cmd = 'node server.js';
  if (cmd === undefined) {
    errBlock(ctx, [`Missing script: "${name}"`, '', 'To see a list of scripts, run:', '  npm run']);
    return 1;
  }
  ctx.out(`\n> ${pkg.name ?? baseName(dir)}@${pkg.version ?? '1.0.0'} ${name}\n> ${cmd}\n\n`);
  for (const part of cmd.split(/\s*&&\s*/)) {
    const st = await runWord(ctx, dir, pkg, part, depth);
    if (st !== 0) return st;
  }
  return 0;
}

// ----- npx and serve -----

/** Programs `npx` can run besides serve (pm2.ts adds pm2). */
export const npxPrograms = new Map<string, CommandFn>();

async function serve(ctx: Ctx, args: string[]): Promise<number> {
  const m = ctx.m;
  let port = 3000;
  const dirs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === '-l' || a === '-p' || a === '--listen') && /^\d+$/.test(args[i + 1] ?? '')) port = +args[++i];
    else if (!a.startsWith('-')) dirs.push(a);
  }
  const dir = m.fs.resolve(ctx.cwd, dirs[0] ?? '.');
  if (!isDir(m.fs, dir)) { ctx.err(` ERROR  The directory "${dirs[0]}" does not exist\n`); return 1; }
  dropStaleHolds(m);
  if (m.s.listeners.some((l) => l.port === port)) { ctx.err(` ERROR  Port ${port} is already in use\n`); return 1; }
  const asApp = { name: baseName(dir) || 'serve', cwd: dir };
  if (!BUILT_DIRS.some((d) => read(m.fs, `${dir}/${d}/index.html`) !== null) && read(m.fs, `${dir}/index.html`) !== null) {
    // serve a plain static folder: its own index.html answers
    ctx.out(` INFO  Accepting connections at http://localhost:${port}\n`);
    ctx.out(dim(FOREGROUND));
    return hold(ctx, port, { ...asApp, cwd: dir });
  }
  ctx.out(` INFO  Accepting connections at http://localhost:${port}\n`);
  ctx.out(dim(FOREGROUND));
  return hold(ctx, port, asApp);
}
register('serve', (ctx) => serve(ctx, ctx.argv.slice(1)), { pkg: 'npm-global:serve', path: '/usr/local/bin/serve' });
npxPrograms.set('serve', (ctx) => serve(ctx, ctx.argv.slice(1)));

async function npx(ctx: Ctx): Promise<number> {
  const args = ctx.argv.slice(1);
  const yes = args.some((a) => a === '-y' || a === '--yes');
  const rest = args.filter((a) => !(a === '-y' || a === '--yes' || a === '--no'));
  if (rest[0] === '--version' || rest[0] === '-v') { ctx.out(`${npmVersion(ctx.m)}\n`); return 0; }
  if (!rest.length) { ctx.err(npmErrText(ctx.m, ['code EUSAGE', '', 'Usage: npx <command>'])); return 1; }
  const pkgName = rest[0].replace(/(?<=.)@.*$/, '');
  const fn = npxPrograms.get(pkgName);
  if (!fn) { ctx.note(`npx ${pkgName} is not simulated in this lab (only pm2 and serve)`); return 1; }
  const local = isDir(ctx.m.fs, `${projectDir(ctx)}/node_modules/${pkgName}`);
  if (!local && !globalInstalled(ctx.m, pkgName) && !yes) {
    ctx.out(`Need to install the following packages:\n${pkgName}@${pkgName === 'pm2' ? '5.4.2' : '14.2.4'}\nOk to proceed? (y) `);
    const ans = await ctx.tty.readLine('', { echoNewline: true });
    if (ans === null || /^n/i.test(ans.trim())) { ctx.err(npmErrText(ctx.m, ['canceled'])); return 1; }
  }
  return fn({ ...ctx, argv: [pkgName, ...rest.slice(1)] });
}

const REAL_NPM = new Set(['audit', 'cache', 'config', 'dedupe', 'exec', 'explain', 'fund', 'init', 'link', 'ln', 'list', 'ls', 'outdated', 'pack', 'prune', 'publish', 'rebuild', 'root', 'search', 'uninstall', 'remove', 'rm', 'un', 'unlink', 'update', 'up', 'upgrade', 'view', 'whoami', 'login', 'logout', 'prefix', 'bin', 'doctor', 'ping', 'repo', 'docs', 'bugs', 'stop', 'restart', 'diff', 'edit', 'get', 'set', 'pkg', 'token', 'team', 'org', 'owner', 'access', 'adduser', 'completion', 'hook', 'profile', 'query', 'shrinkwrap', 'star', 'stars', 'unpublish', 'deprecate', 'dist-tag', 'find-dupes', 'install-test', 'it', 'install-ci-test', 'cit', 'sbom', 'help-search', 'explore', 'home', 'run-script']);
register('npm', async (ctx) => {
  const args = ctx.argv.slice(1);
  const [sub, ...rest] = args;
  if (sub === '-v' || sub === '--version' || sub === 'version' && !rest.length) { ctx.out(`${npmVersion(ctx.m)}\n`); return 0; }
  if (sub === undefined || sub === 'help' || sub === '-h') {
    ctx.out(`npm <command>\n\nUsage:\n\nnpm install        install all the dependencies in your project\nnpm install <foo>  add the <foo> dependency to your project\nnpm test           run this project's tests\nnpm run <foo>      run the script named <foo>\nnpm <command> -h   quick help on <command>\nnpm -l             display usage info for all commands\nnpm help <term>    search for help on <term>\nnpm help npm       more involved overview\n\nAll commands:\n\n    install, run-script, start, test, ci\n\nSpecify configs in the ini-formatted file:\n    ${ctx.home}/.npmrc\nor on the command line via: npm <command> --key=value\n\nMore configuration info: npm help config\nConfiguration fields: npm help 7 config\n\nnpm@${npmVersion(ctx.m)} /usr/lib/node_modules/npm\n`);
    return 0;
  }
  dropStaleHolds(ctx.m);
  switch (sub) {
    case 'install': case 'i': case 'add': case 'in': case 'ins': return install(ctx, false, rest);
    case 'ci': case 'clean-install': return install(ctx, true, rest);
    case 'run': case 'run-script': case 'rum': return runScript(ctx, projectDir(ctx), rest.find((a) => !a.startsWith('-')));
    case 'init': case 'innit':
      if (rest.some((a) => a === '-y' || a === '--yes')) return initYes(ctx);
      ctx.note(`npm ${sub} asks questions, which is not simulated in this lab; use npm ${sub} -y`);
      return 0;
    case 'start': case 'test': case 't': case 'tst': return runScript(ctx, projectDir(ctx), sub.startsWith('t') ? 'test' : 'start');
    default:
      if (REAL_NPM.has(sub)) { ctx.note(`npm ${sub} is not simulated in this lab`); return 0; }
      ctx.err(npmErrText(ctx.m, [`Unknown command: "${sub}"`, '', 'To see a list of supported npm commands, run:', '  npm help']) + logLine(ctx));
      return 1;
  }
}, { pkg: 'npm', path: '/usr/bin/npm' });
register('npx', npx, { pkg: 'npm', path: '/usr/bin/npx' });
