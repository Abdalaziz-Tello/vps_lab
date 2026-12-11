// docker run / exec / start (Task 21): images are pulled from the lab's catalog, containers are records in
// `m.s.docker`; a container with `-p` owns listeners `docker:<name>` and answers HTTP through the responder below.
import type { Ctx } from '../types';
import type { Machine } from '../core/machine';
import { registerResponder } from '../sim/http';
import type { HttpReq, HttpResp } from '../sim/http';
import { IMAGES, accessLine, digestOf, imageId, layerLines, resolveImage, sizeOf, startupLog } from '../sim/docker-images';
import type { ImageRef, RefResult } from '../sim/docker-images';
import { shellOf } from './session';
import { appResponse, detectPort, readPkg } from './node';
import { dropContainerDb, seedContainerDb } from './db-state';
import { dropRootfs, containerHas, openShell, runInContainer } from './docker-shell';
import { claimPorts, daemonProblem, findContainer, findImage, id64, optFailure, parseOpts, randomName, short, splitRef, syncDockerListeners } from './docker-state';
import type { Container, Image, OptSpec } from './docker-state';

const DAY = 86_400_000;

// ---------- who answers HTTP ----------

const DOCROOT: Record<string, string> = { nginx: '/usr/share/nginx/html', httpd: '/usr/local/apache2/htdocs' };
const MIME: Record<string, string> = { html: 'text/html', css: 'text/css', js: 'text/javascript', json: 'application/json', txt: 'text/plain', svg: 'image/svg+xml' };
const errPage = (status: number, text: string, server: string): string => `<html>\n<head><title>${status} ${text}</title></head>\n<body>\n<center><h1>${status} ${text}</h1></center>\n<hr><center>${server}</center>\n</body>\n</html>\n`;

/** The page a bind mount over the image's document root serves (nginx and httpd), read from the server's disk. */
function mounted(m: Machine, c: Container, kind: string, path: string): HttpResp | null {
  const root = DOCROOT[kind];
  const host = c.volumes?.map((v) => v.split(':')).find((v) => v[1] === root && v[0].startsWith('/'))?.[0];
  if (!host) return null;
  const rel = decodeURIComponent(path.split('?')[0]).replace(/^\/+/, '') || 'index.html';
  const server = kind === 'nginx' ? 'nginx/1.27.3' : 'Apache/2.4.62 (Unix)';
  const file = rel.endsWith('/') ? `${rel}index.html` : rel;
  let data: string | null = null;
  try { data = m.fs.readFile(`${host}/${file}`, { uid: 0, gid: 0, groups: [0] }); } catch { /* missing */ }
  if (data === null) {
    const dir = m.fs.exists(`${host}/${rel}`) && !m.fs.exists(`${host}/${file}`);
    const empty = kind === 'nginx' && !m.fs.exists(`${host}/index.html`) && rel === 'index.html';
    const status = dir || empty ? 403 : 404;
    return { status, headers: { Server: server, 'Content-Type': 'text/html' }, body: errPage(status, status === 403 ? 'Forbidden' : 'Not Found', server) };
  }
  return { status: 200, headers: { Server: server, 'Content-Type': `${MIME[file.split('.').pop() ?? ''] ?? 'application/octet-stream'}` }, body: data };
}

registerResponder('docker', (req: HttpReq, m: Machine): HttpResp | null => {
  const c = m.s.docker.containers.find((x) => x.status === 'running' && x.ports.some((p) => p.host === req.port));
  const port = c?.ports.find((p) => p.host === req.port)?.container;
  if (!c || !c.serve || c.serve.port !== port) return null;
  const { kind } = c.serve;
  let resp: HttpResp | null = null;
  if (kind === 'nginx' || kind === 'httpd') {
    resp = mounted(m, c, kind, req.path);
    if (!resp) {
      const html = c.serve.html ?? IMAGES[kind].serve!(c.env);
      resp = { status: req.path.split('?')[0] === '/' ? 200 : 404, headers: { Server: IMAGES[kind].serverHeader!, 'Content-Type': 'text/html' }, body: req.path.split('?')[0] === '/' ? html : errPage(404, 'Not Found', IMAGES[kind].serverHeader!) };
    }
    if (kind === 'nginx') {
      c.logs.push(accessLine(m.now(), req.method, req.path, resp.status, resp.body.length, req.headers['User-Agent'] ?? '-'));
      if (c.logs.length > 200) c.logs.splice(0, c.logs.length - 200);
    }
    return resp;
  }
  if (kind === 'app') {
    if (c.serve.html !== undefined && req.path.split('?')[0] === '/') return { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' }, body: c.serve.html };
    return appResponse(m, { name: c.serve.name, cwd: c.serve.appDir ?? '/nonexistent' }, req);
  }
  return null; // databases speak their own protocol
});

// ---------- images ----------

/** The text docker prints when `resolveImage` fails (the part after `docker: ` for run). */
export function refError(ctx: Ctx, text: string, r: Extract<RefResult, { ok: false }>): string {
  if (r.kind === 'format') return /[A-Z]/.test(text) ? `invalid reference format: repository name (library/${text.split(':')[0]}) must be lowercase` : 'invalid reference format';
  if (r.kind === 'manifest') return `Error response from daemon: manifest for ${r.repo}:${r.tag} not found: manifest unknown: manifest unknown`;
  const host = /^([^/]*[.:][^/]*)\//.exec(r.repo)?.[1];
  if (host) {
    ctx.note('this lab can only pull official Docker Hub images');
    return `Error response from daemon: Get "https://${host}/v2/": dial tcp: lookup ${host} on 127.0.0.53:53: server misbehaving`;
  }
  return `Error response from daemon: pull access denied for ${r.repo}, repository does not exist or may require 'docker login': denied: requested access to the resource is denied`;
}

export function addImage(m: Machine, key: string, tag: string): Image {
  const have = m.s.docker.images.find((i) => i.repo === key && i.tag === tag);
  if (have) return have;
  const img: Image = { repo: key, tag, id: imageId(key, tag), size: sizeOf(key, tag), createdAt: m.now() - (9 + parseInt(imageId(key, tag).slice(0, 2), 16) % 40) * DAY };
  m.s.docker.images.push(img);
  return img;
}

/** `docker pull`'s progress text for a catalog image; the image is added. Returns false when it was already there. */
export function pullPublic(ctx: Ctx, ref: ImageRef): boolean {
  const m = ctx.m;
  const fresh = !m.s.docker.images.some((i) => i.repo === ref.key && i.tag === ref.tag);
  ctx.out(`${ref.tag}: Pulling from library/${ref.key}\n${layerLines(ref.key, ref.tag).join('\n')}\nDigest: sha256:${digestOf(ref.key, ref.tag)}\n`);
  ctx.out(fresh ? `Status: Downloaded newer image for ${ref.key}:${ref.tag}\n` : `Status: Image is up to date for ${ref.key}:${ref.tag}\n`);
  addImage(m, ref.key, ref.tag);
  return fresh;
}

// ---------- what a container does ----------

type Plan =
  | { t: 'text'; out: string; code: number }
  | { t: 'server' }
  | { t: 'shell'; repl?: string }
  | { t: 'cmd'; argv: string[] };

const WEB = /^(?:nginx|httpd|httpd-foreground|apache2)$/;
const APP = /^(?:node|nodemon|npm|npx|yarn|pnpm|serve|http-server|gunicorn|uvicorn|flask|java)$/;
/** 'web' = the image's own server, 'app' = the student's program, 'shell' = an interactive shell, 'cmd' = anything else. */
function kindOf(argv: string[]): 'web' | 'app' | 'shell' | 'cmd' {
  const w0 = argv[0]?.split('/').pop() ?? '';
  if (argv.length === 1 && /^(?:bash|sh|ash)$/.test(w0)) return 'shell';
  if (WEB.test(w0)) return 'web';
  if (APP.test(w0) || (/^python3?$/.test(w0) && argv.slice(1).some((a) => /\.py$|^-m$/.test(a)))) return 'app';
  return 'cmd';
}
const BUILTIN_MODS = new Set(['fs', 'path', 'http', 'https', 'os', 'url', 'util', 'crypto', 'events', 'stream', 'child_process', 'net', 'zlib', 'querystring']);
const nodeVer = (tag: string): string => (/^18/.test(tag) ? '18.20.4' : /^22/.test(tag) ? '22.11.0' : /^20/.test(tag) ? '20.18.1' : '23.3.0');

const words = (json: string | undefined): string[] => { try { const w = json ? JSON.parse(json) : []; return Array.isArray(w) ? w.map(String) : []; } catch { return []; } };

function nodeCrash(tag: string, file: string, what: string, required?: string): string {
  const stack = [
    '    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15)', '    at Module._load (node:internal/modules/cjs/loader:1051:27)',
    '    at Function.executeUserEntryPoint [as runMain] (node:internal/modules/run_main:174:12)', '    at node:internal/main/run_main_module:28:49 {', '',
  ].join('\n');
  return `node:internal/modules/cjs/loader:1228\n  throw err;\n  ^\n\nError: Cannot find module '${what}'\n${required ? `Require stack:\n- ${file}\n` : ''}${stack}  code: 'MODULE_NOT_FOUND',\n  requireStack: [${required ? ` '${file}' ` : ''}]\n}\n\nNode.js v${nodeVer(tag)}\n`;
}

/** Whether the app the container would start runs, and on which port it would listen. */
function appCheck(m: Machine, img: Image | null, tag: string, argv: string[], env: Record<string, string>): { port: number } | { crash: string } {
  const appDir = img?.appDir;
  const workdir = img?.workdir ?? '/';
  const fallback = img?.exposes?.[0] ?? 3000;
  const w0 = argv[0].split('/').pop()!;
  let script = argv.find((a, i) => i > 0 && /\.(?:c|m)?js$/.test(a));
  if (/^(?:npm|yarn|pnpm)$/.test(w0)) {
    const sub = argv[1] === 'run' ? argv[2] : argv[1] ?? 'start';
    const pkg = appDir ? readPkg(m.fs, appDir) : null;
    const cmd = pkg && pkg !== 'bad' ? pkg.scripts?.[sub] : undefined;
    const target = cmd ? /\bnode\s+(?:-\S+\s+)*(\S+\.(?:c|m)?js)/.exec(cmd)?.[1] : undefined;
    if (!cmd && !(sub === 'start' && appDir && m.fs.exists(`${appDir}/server.js`))) {
      const pre = 'npm error ';
      return { crash: `${pre}Missing script: "${sub}"\n${pre}\n${pre}To see a list of scripts, run:\n${pre}  npm run\n${pre}A complete log of this run can be found in: /root/.npm/_logs/${new Date(m.now()).toISOString().replace(/[:.]/g, '_')}-debug-0.log\n` };
    }
    script = target ?? (cmd ? undefined : 'server.js');
    if (!script) return { port: appDir ? detectPort(m.fs, appDir, env) ?? fallback : fallback };
  }
  if (/^python3?$|^gunicorn$|^uvicorn$|^flask$/.test(w0)) return { port: img?.exposes?.[0] ?? (w0 === 'flask' ? 5000 : 8000) };
  if (!script) return { port: fallback };
  const abs = script.startsWith('/') ? script : `${workdir === '/' ? '' : workdir}/${script.replace(/^\.\//, '')}`;
  const rel = abs.startsWith(`${workdir}/`) ? abs.slice(workdir.length + 1) : abs.slice(1);
  let src: string | null = null;
  try { src = appDir ? m.fs.readFile(`${appDir}/${rel}`, { uid: 0, gid: 0, groups: [0] }) : null; } catch { src = null; }
  if (src === null) return { crash: nodeCrash(tag, abs, abs) };
  if (!img?.modules) {
    const pkg = appDir ? readPkg(m.fs, appDir) : null;
    const deps = pkg && pkg !== 'bad' ? { ...pkg.dependencies } : {};
    for (const mm of src.matchAll(/require\(\s*['"]([^'"./][^'"]*)['"]/g)) {
      const name = mm[1].startsWith('@') ? mm[1].split('/').slice(0, 2).join('/') : mm[1].split('/')[0];
      if (!BUILTIN_MODS.has(name.replace(/^node:/, '')) && name in deps) return { crash: nodeCrash(tag, abs, name, abs) };
    }
  }
  return { port: appDir ? detectPort(m.fs, appDir, env) ?? fallback : fallback };
}

/** What starting this container does, from its image (catalog or built), `-e` values and command. */
function planOf(m: Machine, c: Container): Plan {
  const img = findImage(m, c.image);
  const { repo: key, tag } = splitRef(img?.base ?? c.image);
  const def = IMAGES[key];
  const env = { ...img?.env, ...c.env };
  const argv = c.cmd ? words(c.cmd) : words(img?.cmd);
  if (argv.length) {
    const kind = kindOf(argv);
    if (kind === 'shell') return { t: 'shell' };
    if (kind === 'web') return { t: 'server' };
    if (kind === 'app') {
      const r = appCheck(m, img, tag, argv, env);
      return 'crash' in r ? { t: 'text', out: r.crash, code: 1 } : { t: 'server' };
    }
    return { t: 'cmd', argv };
  }
  if (def.run) return { t: 'text', out: def.run, code: 0 };
  if (def.daemon) {
    if (def.needsEnv && !def.needsEnv.some((k) => env[k] !== undefined && env[k] !== '')) return { t: 'text', out: `${def.missing!(new Date(m.now()).toISOString())}\n`, code: 1 };
    return { t: 'server' };
  }
  return { t: 'shell', repl: key === 'node' || key === 'python' ? key : undefined };
}

/** Where HTTP goes for this container (null for programs that are not web servers). */
function serveOf(m: Machine, c: Container): Container['serve'] {
  const img = findImage(m, c.image);
  const { repo: key, tag } = splitRef(img?.base ?? c.image);
  const def = IMAGES[key];
  const env = { ...img?.env, ...c.env };
  const argv = c.cmd ? words(c.cmd) : words(img?.cmd);
  const kind = argv.length ? kindOf(argv) : null;
  if (def.daemon && (kind === null || kind === 'web')) {
    // a built page only counts when it was copied over the server's document root
    const web = key === 'nginx' || key === 'httpd';
    return { port: def.exposes[0], html: web ? img?.site : undefined, name: key, kind: web ? key : 'db' };
  }
  if (kind !== 'app') return undefined;
  const r = appCheck(m, img, tag, argv, env);
  if ('crash' in r) return undefined;
  return { port: r.port, html: img?.site, appDir: img?.appDir, name: splitRef(c.image).repo.split('/').pop() ?? 'app', kind: 'app' };
}

/** Puts a container in the running state (or its end state when it exits at once); a port in use is the only error. */
export function launch(m: Machine, c: Container): string | null {
  const err = claimPorts(m, c);
  if (err) return err;
  const p = planOf(m, c);
  const img = findImage(m, c.image);
  const { repo: key } = splitRef(img?.base ?? c.image);
  c.startedAt = m.now();
  c.finishedAt = undefined;
  c.serve = serveOf(m, c);
  if (p.t === 'server') {
    c.status = 'running';
    c.exitCode = undefined;
    c.logs.push(...startupLog(key, m.now()));
  } else {
    c.status = 'exited';
    c.exitCode = p.t === 'text' ? p.code : 0;
    c.finishedAt = m.now();
    if (p.t === 'text' && p.out) c.logs.push(...p.out.replace(/\n$/, '').split('\n'));
  }
  syncDockerListeners(m);
  return null;
}

export function stopContainer(m: Machine, c: Container, code?: number): void {
  if (c.status !== 'running') return;
  const img = findImage(m, c.image);
  const { repo } = splitRef(img?.base ?? c.image);
  c.status = 'exited';
  // servers shut down on SIGTERM; a plain node/python app as PID 1 ignores it and is killed (137)
  c.exitCode = code ?? (c.serve?.kind === 'app' && repo !== 'nginx' ? 137 : 0);
  c.finishedAt = m.now();
  syncDockerListeners(m);
}

export function removeContainer(m: Machine, c: Container, withVolumes: boolean): void {
  m.s.docker.containers = m.s.docker.containers.filter((x) => x !== c);
  dropRootfs(c.id);
  dropContainerDb(m, c.id);
  if (withVolumes) {
    const anon = (c.volumes ?? []).filter((v) => v.startsWith('anon:')).map((v) => v.split(':')[1]);
    m.s.docker.volumes = (m.s.docker.volumes ?? []).filter((v) => !anon.includes(v));
  }
  syncDockerListeners(m);
}

/** Creates what a new container mounts: missing host folders, named volumes, the anonymous volume of an image's data directory. */
export function registerVolumes(m: Machine, c: Container, img: Image): void {
  for (const v of c.volumes ?? []) {
    const [src] = v.split(':');
    if (src.startsWith('/') && !m.fs.exists(src)) m.fs.mkdir(src, { uid: 0, gid: 0, groups: [0] }, { parents: true, mode: 0o755 });
  }
  const def = IMAGES[splitRef(img.base ?? img.repo).repo];
  const vols = (m.s.docker.volumes ??= []);
  c.volumes = c.volumes?.map((v) => (v.startsWith('anon:/') ? `anon:${id64(m, `vol:${c.name}:${v}`)}:${v.slice(5)}` : v));
  for (const v of c.volumes ?? []) {
    const n = v.split(':')[v.startsWith('anon:') ? 1 : 0];
    if (!n.startsWith('/') && !vols.includes(n)) vols.push(n);
  }
  if (def.dataDir && !(c.volumes ?? []).some((v) => v.split(':').includes(def.dataDir!))) {
    const anonName = id64(m, `vol:${c.name}`);
    vols.push(anonName);
    (c.volumes ??= []).push(`anon:${anonName}:${def.dataDir}`);
  }
}

/** One `-v` / compose `volumes:` entry as the container record keeps it: `anon:/path`, `<host dir>:/path[:mode]` or `<name>:/path[:mode]`. */
export function volumeSpec(m: Machine, cwd: string, v: string): { vol: string } | { error: string } {
  const [src, dst, mode] = v.split(':');
  if (dst === undefined) return { vol: `anon:${v}` };
  if (!dst.startsWith('/')) return { error: `invalid mount config for type "volume": invalid mount path: '${dst}' mount path must be absolute` };
  const tail = `${dst}${mode ? `:${mode}` : ''}`;
  if (/^(?:\/|\.\.?\/|\.$)/.test(src) || src === '.') return { vol: `${m.fs.resolve(cwd, src)}:${tail}` };
  if (/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(src)) return { vol: `${src}:${tail}` };
  return { error: `Error response from daemon: create ${src}: "${src}" includes invalid characters for a local volume name, only "[a-zA-Z0-9][a-zA-Z0-9_.-]" are allowed. If you intended to pass a host directory, use absolute path` };
}

// ---------- docker run ----------

const RUN_SPEC: OptSpec = {
  sub: 'run',
  bool: { d: 'd', detach: 'd', i: 'i', interactive: 'i', t: 't', tty: 't', rm: 'rm', P: 'P', 'publish-all': 'P', help: 'help' },
  value: { name: 'name', p: 'p', publish: 'p', e: 'e', env: 'e', v: 'v', volume: 'v', restart: 'restart' },
  note: { w: true, workdir: true, u: true, user: true, h: true, hostname: true, l: true, label: true, m: true, memory: true, cpus: true, platform: true, pull: true, 'stop-timeout': true, 'cap-add': true, 'cap-drop': true, privileged: false, init: false, 'read-only': false, 'sig-proxy': true },
  fail: { entrypoint: true, network: true, net: true, 'env-file': true, mount: true, 'add-host': true, link: true, 'volumes-from': true, device: true, tmpfs: true, ipc: true, pid: true, 'group-add': true, dns: true, expose: true, 'health-cmd': true, 'log-driver': true },
};
export const RUN_USAGE = "Usage:  docker run [OPTIONS] IMAGE [COMMAND] [ARG...]\n\nCreate and run a new container from an image\n";

const fatal = (ctx: Ctx, text: string, code = 125): number => { ctx.err(`docker: ${text}.\nSee 'docker run --help'.\n`); return code; };

interface Parsed { c: Container; tty: boolean; detach: boolean; rm: boolean; publishAll: boolean }

function parseRunArgs(ctx: Ctx, argv: string[]): Parsed | number {
  const m = ctx.m;
  const r = parseOpts(argv, RUN_SPEC);
  if ('error' in r) return optFailure(ctx, 'run', r, 125);
  if (r.flags.has('help')) { ctx.out(RUN_USAGE); ctx.note('the option list is not shown in this lab'); return 0; }
  const [image, ...cmd] = r.rest;
  if (!image) { ctx.err(`docker: "docker run" requires at least 1 argument.\nSee 'docker run --help'.\n\n${RUN_USAGE}`); return 125; }
  for (const n of r.notes) ctx.note(n);
  const name = r.values.name?.[0];
  if (name !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]+$/.test(name)) return fatal(ctx, `Error response from daemon: Invalid container name (${name}), only [a-zA-Z0-9][a-zA-Z0-9_.-] are allowed`);
  const env: Record<string, string> = {};
  for (const e of r.values.e ?? []) {
    const i = e.indexOf('=');
    if (i < 0) { if (ctx.env[e] !== undefined) env[e] = ctx.env[e]; } else env[e.slice(0, i)] = e.slice(i + 1);
  }
  const ports: Container['ports'] = [];
  for (const spec of r.values.p ?? []) {
    const proto = /\/(\w+)$/.exec(spec)?.[1];
    const parts = spec.replace(/\/\w+$/, '').split(':');
    if ((proto && proto !== 'tcp') || parts.length > 2 || parts.some((x) => x.includes('-'))) { ctx.note(`publishing '${spec}' (udp, ranges, addresses) is not simulated in this lab`); return 125; }
    const bad = parts.find((x) => !/^\d+$/.test(x));
    if (bad !== undefined) return fatal(ctx, `Error response from daemon: invalid containerPort: ${bad}`);
    const [h, c2] = parts.length === 1 ? [0, +parts[0]] : [+parts[0], +parts[1]];
    if (c2 < 1 || c2 > 65535 || h > 65535) return fatal(ctx, `Error response from daemon: invalid port specification: "${spec}"`);
    const eph = parts.length === 1 || h === 0;
    ports.push({ host: eph ? 0 : h, container: c2, ...(eph ? { eph } : {}) });
  }
  const volumes: string[] = [];
  for (const v of r.values.v ?? []) {
    const spec = volumeSpec(m, ctx.cwd, v);
    if ('error' in spec) return fatal(ctx, spec.error);
    volumes.push(spec.vol);
  }
  const restart = r.values.restart?.[0];
  if (restart !== undefined && !/^(?:no|always|unless-stopped|on-failure(?::\d+)?)$/.test(restart)) return fatal(ctx, `invalid restart policy: ${restart}`);
  const tty = r.flags.has('t');
  if (tty && ctx.stdinTty === false) { ctx.err('the input device is not a TTY\n'); return 1; }
  const c: Container = {
    id: '', name: name ?? '', image, status: 'created', ports, env, createdAt: m.now(), logs: [],
    cmd: cmd.length ? JSON.stringify(cmd) : undefined, restart: restart && restart !== 'no' ? restart : undefined, volumes: volumes.length ? volumes : undefined, rm: r.flags.has('rm') || undefined,
  };
  return { c, tty: tty && r.flags.has('i'), detach: r.flags.has('d'), rm: r.flags.has('rm'), publishAll: r.flags.has('P') };
}

export async function dockerRun(ctx: Ctx, argv: string[]): Promise<number> {
  const m = ctx.m;
  const p = parseRunArgs(ctx, argv);
  if (typeof p === 'number') return p;
  const { c } = p;
  const denied = daemonProblem(ctx, { method: 'Post', path: '/containers/create' }, 'docker: ');
  if (denied) { ctx.err(`${denied}.\nSee 'docker run --help'.\n`); return 125; }
  syncDockerListeners(m);
  // the image: a local one (built or pulled), else a pull from the catalog
  let img = findImage(m, c.image);
  if (!img) {
    const ref = resolveImage(c.image);
    if (!ref.ok) {
      const { tag, repo } = ref;
      if (ref.kind !== 'format') ctx.out(`Unable to find image '${ref.kind === 'denied' ? `${repo}:${tag}` : `${repo}:${tag}`}' locally\n`);
      return fatal(ctx, refError(ctx, c.image, ref));
    }
    ctx.out(`Unable to find image '${ref.ref.key}:${ref.ref.tag}' locally\n`);
    pullPublic(ctx, ref.ref);
    img = findImage(m, `${ref.ref.key}:${ref.ref.tag}`)!;
  }
  if (p.publishAll) {
    const exp = img.exposes ?? IMAGES[splitRef(img.base ?? img.repo).repo]?.exposes ?? [];
    for (const port of exp) c.ports.push({ host: 0, container: port, eph: true });
  }
  if (c.name) {
    const clash = m.s.docker.containers.find((x) => x.name === c.name);
    if (clash) return fatal(ctx, `Error response from daemon: Conflict. The container name "/${c.name}" is already in use by container "${clash.id}". You have to remove (or rename) that container to be able to reuse that name`);
  } else c.name = randomName(m, c.image);
  c.id = id64(m, c.name);
  registerVolumes(m, c, img);
  m.s.docker.containers.push(c);
  seedContainerDb(m, c);
  const err = launch(m, c);
  if (err) {
    if (p.rm) removeContainer(m, c, true);
    return fatal(ctx, `Error response from daemon: ${err}`);
  }
  const plan = planOf(m, c);
  return runOutcome(ctx, c, plan, p);
}

async function runOutcome(ctx: Ctx, c: Container, plan: Plan, p: Parsed): Promise<number> {
  const m = ctx.m;
  const done = (code: number): number => { if (p.rm) removeContainer(m, c, true); return code; };
  const typed = c.cmd ? words(c.cmd)[0] : undefined;
  if (typed !== undefined && (plan.t === 'shell' || plan.t === 'cmd') && !containerHas(m, c, typed)) {
    c.status = 'exited'; c.exitCode = 127; c.finishedAt = m.now();
    ctx.err(`docker: Error response from daemon: failed to create task for container: failed to create shell task: failed to create shell task: OCI runtime create failed: runc create failed: unable to start container process: exec: "${typed}": executable file not found in $PATH: unknown.\n`);
    return done(127);
  }
  if (plan.t === 'server') {
    if (p.detach) { ctx.out(`${c.id}\n`); return 0; }
    return foreground(ctx, c, p.rm);
  }
  if (plan.t === 'text') {
    if (p.detach) { ctx.out(`${c.id}\n`); return 0; }
    if (plan.out) ctx.out(plan.out);
    c.exitCode = plan.code;
    return done(plan.code);
  }
  if (plan.t === 'shell') {
    if (p.detach) { ctx.out(`${c.id}\n`); return 0; }
    if (plan.repl && p.tty) {
      ctx.note(`the ${plan.repl} prompt is not simulated in this lab; try "docker run -it ${c.image} bash"`);
      return done(1);
    }
    if (!p.tty) return done(0);
    c.status = 'running';
    c.exitCode = undefined;
    syncDockerListeners(m);
    openShell(ctx, c, () => {
      c.status = 'exited'; c.exitCode = 0; c.finishedAt = m.now();
      if (p.rm) removeContainer(m, c, true); else syncDockerListeners(m);
    });
    return 0;
  }
  // a command: run it inside the container's file system
  if (p.detach) {
    ctx.note('the command of a detached container is not run in this lab');
    ctx.out(`${c.id}\n`); c.status = 'exited'; c.exitCode = 0; c.finishedAt = m.now();
    return 0;
  }
  const st = await runInContainer(ctx, c, plan.argv);
  c.status = 'exited'; c.exitCode = st; c.finishedAt = m.now();
  return done(st);
}

/** `docker run nginx` without -d: the container's log scrolls until Ctrl+C stops it. */
async function foreground(ctx: Ctx, c: Container, rm: boolean): Promise<number> {
  const m = ctx.m;
  const sh = shellOf(ctx);
  let seen = 0;
  const flush = (): void => { while (seen < c.logs.length) ctx.out(`${c.logs[seen++]}\n`); };
  flush();
  while (!ctx.tty.interrupted() && c.status === 'running') {
    await sh.delay(200);
    await ctx.tty.yield();
    flush();
  }
  if (c.status === 'running') {
    if (c.serve?.kind === 'nginx') c.logs.push(`${new Date(m.now()).toISOString().slice(0, 10).replace(/-/g, '/')} ${new Date(m.now()).toISOString().slice(11, 19)} [notice] 1#1: signal 2 (SIGINT) received, exiting`);
    stopContainer(m, c, 0);
  }
  if (rm) removeContainer(m, c, true);
  return 130;
}

// ---------- docker exec ----------

const EXEC_SPEC: OptSpec = {
  sub: 'exec',
  bool: { i: 'i', interactive: 'i', t: 't', tty: 't', d: 'd', detach: 'd', help: 'help' },
  value: { e: 'e', env: 'e' },
  note: { w: true, workdir: true, u: true, user: true, privileged: false },
  fail: { 'env-file': true, 'detach-keys': true },
};

export async function dockerExec(ctx: Ctx, argv: string[]): Promise<number> {
  const m = ctx.m;
  const r = parseOpts(argv, EXEC_SPEC);
  if ('error' in r) return optFailure(ctx, 'exec', r, 125);
  if (r.flags.has('help')) { ctx.out('Usage:  docker exec [OPTIONS] CONTAINER COMMAND [ARG...]\n\nExecute a command in a running container\n'); ctx.note('the option list is not shown in this lab'); return 0; }
  const [ref, ...cmd] = r.rest;
  if (!ref || !cmd.length) { ctx.err(`"docker exec" requires at least 2 arguments.\nSee 'docker exec --help'.\n\nUsage:  docker exec [OPTIONS] CONTAINER COMMAND [ARG...]\n\nExecute a command in a running container\n`); return 1; }
  for (const n of r.notes) ctx.note(n);
  const denied = daemonProblem(ctx, { method: 'Post', path: `/containers/${ref}/exec` });
  if (denied) { ctx.err(`${denied}\n`); return 1; }
  syncDockerListeners(m);
  const c = findContainer(m, ref);
  if (!c) { ctx.err(`Error response from daemon: No such container: ${ref}\n`); return 1; }
  if (c.status !== 'running') { ctx.err(`Error response from daemon: container ${c.id} is not running\n`); return 1; }
  if (r.flags.has('t') && ctx.stdinTty === false) { ctx.err('the input device is not a TTY\n'); return 1; }
  const word = cmd[0];
  if (!containerHas(m, c, word)) {
    ctx.err(`OCI runtime exec failed: exec failed: unable to start container process: exec: "${word}": executable file not found in $PATH: unknown\n`);
    return 126;
  }
  const isShell = cmd.length === 1 && /^(?:bash|sh|ash)$/.test(word.split('/').pop()!);
  if (isShell && !(r.flags.has('t') && r.flags.has('i'))) return 0;
  if (isShell) {
    openShell(ctx, c, () => syncDockerListeners(m));
    return 0;
  }
  const env: Record<string, string> = {};
  for (const e of r.values.e ?? []) { const i = e.indexOf('='); if (i > 0) env[e.slice(0, i)] = e.slice(i + 1); }
  return runInContainer(ctx, c, cmd, env);
}

