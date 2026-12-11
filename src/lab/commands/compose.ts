// docker compose (Task 22): Docker Compose v2.24.6 (Ubuntu's docker-compose-v2) or v2.29.7 (docker-compose-plugin from get.docker.com).
// Reads the Compose file (compose-config.ts) and drives the same container engine as `docker run` (docker-run.ts, docker-build.ts).
import { seedContainerDb } from './db-state';
import { stringify } from 'yaml';
import type { Ctx, CommandFn } from '../types';
import type { Machine } from '../core/machine';
import { register } from '../shell/registry';
import { hex, resolveImage } from '../sim/docker-images';
import { shellOf } from './session';
import { dockerBuild } from './docker-build';
import { addImage, dockerExec, launch, refError, registerVolumes, removeContainer, stopContainer } from './docker-run';
import { cmdText, daemonProblem, findImage, human, id64, optFailure, parseOpts, portText, statusText, syncDockerListeners, table } from './docker-state';
import type { Container, OptSpec } from './docker-state';
import { loadProject } from './compose-config';
import type { Project, Service } from './compose-config';

/** Compose v2 is a Docker CLI plugin: Ubuntu's docker-compose-v2 package, or docker-compose-plugin next to docker-ce. */
export function composeVersion(m: Machine): string | null {
  if ('docker-compose-plugin' in m.s.packages) return 'v2.29.7';
  if ('docker-compose-v2' in m.s.packages) return 'v2.24.6+ds1-0ubuntu1~24.04.1';
  return null;
}

// ---------- output blocks ----------

interface Line { label: string; status: string; ok?: boolean; time?: string }
const hasColor = (ctx: Ctx): boolean => ctx.isatty !== false;
/** `[+] Running 3/3` and the ` ✔ Container app-db-1  Started` lines under it. */
function block(ctx: Ctx, head: string, lines: Line[]): void {
  if (!lines.length) return;
  const c = hasColor(ctx);
  // image pulls are listed as `db Pulled`, everything else in aligned columns
  const pulls = head === 'Pulling';
  const w = pulls ? 0 : Math.max(...lines.map((l) => l.label.length));
  const sw = Math.max(...lines.map((l) => l.status.length)) + 2;
  const done = lines.filter((l) => l.ok !== false).length;
  const paint = (code: number, s: string): string => (c ? `\x1b[${code}m${s}\x1b[0m` : s);
  ctx.err(`${paint(34, `[+] ${head} ${done}/${lines.length}`)}\n${lines.map((l) => ` ${l.ok === false ? paint(31, '✘') : paint(32, '✔')} ${l.label.padEnd(w)}${pulls ? ' ' : '  '}${l.status.padEnd(pulls ? 0 : sw)}${pulls ? ' ' : ''}${l.time ?? ''}`.trimEnd()).join('\n')}\n`);
}

// ---------- options ----------

const GLOBAL: OptSpec = {
  sub: 'compose',
  bool: { help: 'help', 'dry-run': 'dry', compatibility: 'compat' },
  value: { f: 'f', file: 'f', p: 'p', 'project-name': 'p' },
  note: { ansi: true, progress: true, parallel: true },
  fail: { profile: true, 'env-file': true, 'project-directory': true, 'all-resources': false },
};
const SPECS: Record<string, OptSpec> = {
  up: {
    sub: 'up',
    bool: {
      d: 'd', detach: 'd', build: 'build', 'no-build': 'nobuild', 'remove-orphans': 'orphans', 'force-recreate': 'recreate',
      'no-recreate': 'norecreate', 'no-start': 'nostart', 'no-deps': 'nodeps', y: 'y', help: 'help', q: 'q', 'quiet-pull': 'q',
      'no-color': 'nocolor', 'no-log-prefix': 'noprefix',
    },
    note: { pull: true, t: true, timeout: true, 'no-attach': true },
    fail: {
      'abort-on-container-exit': false, 'abort-on-container-failure': false, 'exit-code-from': true, wait: false, 'wait-timeout': true,
      'renew-anon-volumes': false, V: false, scale: true, attach: true, 'attach-dependencies': false, watch: false, w: false, timestamps: false,
    },
    interspersed: true,
  },
  down: {
    sub: 'down',
    bool: { v: 'v', volumes: 'v', 'remove-orphans': 'orphans', help: 'help' },
    note: { t: true, timeout: true },
    fail: { rmi: true },
    interspersed: true,
  },
  ps: {
    sub: 'ps',
    bool: { a: 'a', all: 'a', q: 'q', quiet: 'q', services: 'services', help: 'help', 'no-trunc': 'notrunc' },
    fail: { format: true, filter: true, status: true, orphans: true, 'no-orphans': false },
    interspersed: true,
  },
  logs: {
    sub: 'logs',
    bool: { f: 'f', follow: 'f', 'no-log-prefix': 'noprefix', 'no-color': 'nocolor', help: 'help' },
    value: { tail: 'tail', n: 'tail' },
    fail: { t: false, timestamps: false, since: true, until: true, index: true },
    interspersed: true,
  },
  build: {
    sub: 'build',
    bool: { 'no-cache': 'nocache', q: 'q', quiet: 'q', help: 'help' },
    value: { 'build-arg': 'arg' },
    note: { pull: false, progress: true, m: true, memory: true },
    fail: { push: false, ssh: true, 'with-dependencies': false, provenance: true, sbom: true },
    interspersed: true,
  },
  pull: {
    sub: 'pull',
    bool: { q: 'q', quiet: 'q', 'ignore-pull-failures': 'ignore', 'include-deps': 'deps', help: 'help' },
    fail: { policy: true, 'ignore-buildable': false },
    interspersed: true,
  },
  restart: { sub: 'restart', bool: { help: 'help', 'no-deps': 'nodeps' }, note: { t: true, timeout: true }, interspersed: true },
  stop: { sub: 'stop', bool: { help: 'help' }, note: { t: true, timeout: true }, interspersed: true },
  start: { sub: 'start', bool: { help: 'help' }, fail: { wait: false, 'wait-timeout': true }, interspersed: true },
  exec: {
    sub: 'exec',
    bool: { d: 'd', detach: 'd', T: 'T', help: 'help' },
    value: { e: 'e', env: 'e' },
    note: { u: true, user: true, w: true, workdir: true, index: true, privileged: false },
    interspersed: false,
  },
  config: {
    sub: 'config',
    bool: { services: 'services', volumes: 'volumes', q: 'q', quiet: 'q', help: 'help' },
    fail: {
      format: true, o: true, output: true, images: false, profiles: false, hash: true, 'no-interpolate': false, 'no-normalize': false,
      'no-path-resolution': false, 'resolve-image-digests': false, 'lock-image-digests': false, environment: false, 'no-consistency': false,
    },
    interspersed: true,
  },
  version: { sub: 'version', bool: { short: 'short', help: 'help' }, fail: { f: true, format: true }, interspersed: true },
};
const USAGE: Record<string, string> = {
  up: 'Usage:  docker compose up [SERVICE...] [OPTIONS]\n\nCreate and start containers\n', down: 'Usage:  docker compose down [OPTIONS] [SERVICE...]\n\nStop and remove containers, networks\n',
  ps: 'Usage:  docker compose ps [OPTIONS] [SERVICE...]\n\nList containers\n', logs: 'Usage:  docker compose logs [OPTIONS] [SERVICE...]\n\nView output from containers\n',
  build: 'Usage:  docker compose build [OPTIONS] [SERVICE...]\n\nBuild or rebuild services\n', pull: 'Usage:  docker compose pull [OPTIONS] [SERVICE...]\n\nPull service images\n',
  restart: 'Usage:  docker compose restart [OPTIONS] [SERVICE...]\n\nRestart service containers\n', stop: 'Usage:  docker compose stop [OPTIONS] [SERVICE...]\n\nStop services\n',
  start: 'Usage:  docker compose start [SERVICE...]\n\nStart services\n', exec: 'Usage:  docker compose exec [OPTIONS] SERVICE COMMAND [ARGS...]\n\nExecute a command in a running container\n',
  config: 'Usage:  docker compose config [OPTIONS] [SERVICE...]\n\nParse, resolve and render compose file in canonical format\n', version: 'Usage:  docker compose version [OPTIONS]\n\nShow the Docker Compose version information\n',
};
/** Real compose subcommands the lab does not simulate. */
const OTHER = new Set(['run', 'rm', 'create', 'kill', 'pause', 'unpause', 'top', 'images', 'port', 'cp', 'events', 'ls', 'push', 'wait', 'watch', 'attach', 'scale', 'stats', 'publish', 'alpha', 'commit', 'export', 'convert', 'bridge']);

// ---------- project state ----------

const containersOf = (m: Machine, p: Project): Container[] => m.s.docker.containers.filter((c) => c.compose === p.name);
const containerOfService = (m: Machine, p: Project, sn: string): Container | undefined => containersOf(m, p).find((c) => c.composeService === sn);
const nameOf = (p: Project, s: Service): string => s.containerName ?? `${p.name}-${s.name}-1`;
const imageRef = (p: Project, s: Service): string => s.image ?? `${p.name}-${s.name}`;

/** Services in start order (dependencies first, declared order otherwise); `want` limits it to those names plus what they depend on. */
function ordered(p: Project, want?: string[], deps = true): Service[] {
  const by = new Map(p.services.map((s) => [s.name, s]));
  const out: Service[] = [];
  const add = (s: Service): void => {
    if (out.includes(s)) return;
    if (deps) for (const d of s.dependsOn) add(by.get(d)!);
    out.push(s);
  };
  for (const s of p.services) if (!want?.length || want.includes(s.name)) add(s);
  return out;
}

/** The named services (empty = all of them); null after printing `no such service`. */
function pick(ctx: Ctx, p: Project, names: string[]): string[] | null {
  const bad = names.find((n) => !p.services.some((s) => s.name === n));
  if (bad !== undefined) { ctx.err(`no such service: ${bad}\n`); return null; }
  return names;
}

/** Checks daemon access; true = go on. */
function access(ctx: Ctx): boolean {
  const e = daemonProblem(ctx, { method: 'Get', path: '!/_ping' });
  if (e) ctx.err(`${e}\n`);
  return !e;
}

function hashOf(img: { id: string } | null, p: Project, s: Service): string {
  return hex(JSON.stringify([img?.id, s.ports, s.env, s.volumes, s.command, s.restart, nameOf(p, s)]), 12);
}

// ---------- building and pulling ----------

async function buildService(ctx: Ctx, p: Project, s: Service, extra: string[], flags: string[] = []): Promise<number> {
  const b = s.build!;
  const args = ['-t', imageRef(p, s), ...flags, ...(b.dockerfile ? ['-f', b.dockerfile] : []), ...[...b.args, ...extra].flatMap((a) => ['--build-arg', a]), b.context];
  return dockerBuild(ctx, args);
}

/** The pulls `up`/`pull` print; false when an image cannot be had (the error is printed). */
function pullImages(ctx: Ctx, p: Project, list: Service[], o: { force: boolean; quiet?: boolean; ignoreFailures?: boolean }): boolean {
  const lines: Line[] = [];
  let failed = false;
  for (const s of list) {
    if (!s.image || (!o.force && findImage(ctx.m, s.image))) continue;
    const ref = resolveImage(s.image);
    if (!ref.ok) {
      lines.push({ label: s.name, status: 'Error', ok: false });
      if (o.ignoreFailures) { ctx.err(`${refError(ctx, s.image, ref)}\n`); continue; }
      if (!o.quiet) block(ctx, 'Pulling', lines);
      ctx.err(`${refError(ctx, s.image, ref)}\n`);
      failed = true;
      break;
    }
    addImage(ctx.m, ref.ref.key, ref.ref.tag);
    lines.push({ label: s.name, status: 'Pulled', time: `${(1.1 + lines.length * 0.4).toFixed(1)}s` });
  }
  if (!failed && !o.quiet) block(ctx, 'Pulling', lines);
  return !failed;
}

// ---------- up ----------

type Made = { c: Container; status: string } | { error: string; name: string };

interface StartOpts {
  /** Services recreated earlier in this `up`: what depends on them is recreated too. */
  renewed: Set<string>;
  force: boolean;
  keep: boolean;
  /** False for `--no-start`: containers are created only. */
  start: boolean;
}
function startService(ctx: Ctx, p: Project, s: Service, o: StartOpts): Made {
  const m = ctx.m;
  const name = nameOf(p, s);
  const img = findImage(m, imageRef(p, s));
  const hash = hashOf(img, p, s);
  let old = containerOfService(m, p, s.name);
  let status = 'Started';
  if (old && !o.keep && (o.force || old.composeHash !== hash || s.dependsOn.some((d) => o.renewed.has(d)))) { stopContainer(m, old); removeContainer(m, old, false); old = undefined; status = 'Recreated'; }
  if (old) {
    if (old.status === 'running') return { c: old, status: 'Running' };
    if (!o.start) return { c: old, status: 'Created' };
    const err = launch(m, old);
    return err ? { error: err, name } : { c: old, status };
  }
  const clash = m.s.docker.containers.find((x) => x.name === name);
  if (clash) return { error: `Conflict. The container name "/${name}" is already in use by container "${clash.id}". You have to remove (or rename) that container to be able to reuse that name.`, name };
  const c: Container = {
    id: id64(m, name), name, image: imageRef(p, s), status: 'created', ports: s.ports.map((x) => (x.host === 0 ? { ...x, eph: true } : { ...x })), env: { ...s.env }, createdAt: m.now(), logs: [],
    cmd: s.command?.length ? JSON.stringify(s.command) : undefined, restart: s.restart && s.restart !== 'no' ? s.restart : undefined, volumes: s.volumes.length ? [...s.volumes] : undefined,
    compose: p.name, composeService: s.name, composeHash: hash,
  };
  registerVolumes(m, c, img!);
  m.s.docker.containers.push(c);
  seedContainerDb(m, c);
  if (!o.start) return { c, status: status === 'Recreated' ? status : 'Created' };
  const err = launch(m, c);
  return err ? { error: err, name } : { c, status };
}

/** Network and volume lines of `up`: what the project needs and does not have yet. */
function ensureResources(ctx: Ctx, p: Project): Line[] | string {
  const m = ctx.m;
  const lines: Line[] = [];
  const nets = (m.s.docker.networks ??= []);
  for (const n of p.networks) {
    if (nets.includes(n)) continue;
    nets.push(n);
    lines.push({ label: `Network ${n}`, status: 'Created', time: '0.1s' });
  }
  const vols = (m.s.docker.volumes ??= []);
  for (const v of p.externalVolumes) if (!vols.includes(v)) return `external volume "${v}" not found`;
  for (const v of p.volumes) {
    if (vols.includes(v)) continue;
    vols.push(v);
    lines.push({ label: `Volume "${v}"`, status: 'Created', time: '0.0s' });
  }
  return lines;
}

/** The name logs and exit lines use: the container's, without the project prefix (`web-1`). */
const shortName = (p: Project, c: Container): string => (c.name.startsWith(`${p.name}-`) ? c.name.slice(p.name.length + 1) : c.name);
const logPrefix = (p: Project, c: Container, w: number): string => `${shortName(p, c).padEnd(w)}  | `;

async function up(ctx: Ctx, p: Project, r: { flags: Set<string>; rest: string[] }): Promise<number> {
  const m = ctx.m;
  const want = pick(ctx, p, r.rest);
  if (want === null) return 1;
  const list = ordered(p, want, !r.flags.has('nodeps'));
  if (r.flags.has('recreate') && r.flags.has('norecreate')) { ctx.err('--force-recreate and --no-recreate are incompatible\n'); return 1; }
  if (r.flags.has('build') && r.flags.has('nobuild')) { ctx.err('cannot specify both --build and --no-build\n'); return 1; }
  const built = list.filter((s) => s.build && !r.flags.has('nobuild') && (r.flags.has('build') || !findImage(m, imageRef(p, s))));
  for (const s of built) {
    const code = await buildService(ctx, p, s, []);
    if (code !== 0) return 1;
  }
  const missing = list.filter((s) => !s.build);
  if (r.flags.has('nobuild')) {
    const s = list.find((x) => x.build && !findImage(m, imageRef(p, x)));
    if (s) { ctx.err(`service "${s.name}" can't be started: image ${imageRef(p, s)} is not built and --no-build was given\n`); return 1; }
  }
  if (!pullImages(ctx, p, missing, { force: false, quiet: r.flags.has('q') })) return 1;
  const res = ensureResources(ctx, p);
  if (typeof res === 'string') { ctx.err(`${res}\n`); return 1; }
  const lines = res;
  const started: Container[] = [];
  const renewed = new Set<string>();
  let failure: string | null = null;
  for (const s of list) {
    const x = startService(ctx, p, s, { renewed, force: r.flags.has('recreate'), keep: r.flags.has('norecreate'), start: !r.flags.has('nostart') });
    if ('error' in x) {
      lines.push({ label: `Container ${x.name}`, status: 'Error', ok: false });
      failure = `Error response from daemon: ${x.error}`;
      break;
    }
    started.push(x.c);
    if (x.status === 'Recreated') renewed.add(s.name);
    lines.push({ label: `Container ${x.c.name}`, status: x.status, time: `${(0.2 + 0.3 * started.length).toFixed(1)}s` });
  }
  lines.push(...orphanLines(ctx, p, r.flags.has('orphans')));
  block(ctx, 'Running', lines);
  syncDockerListeners(m);
  if (failure) { ctx.err(`${failure}\n`); return 1; }
  if (r.flags.has('d') || r.flags.has('nostart')) return 0;
  return attached(ctx, p, started, r.flags.has('noprefix'));
}

/** `up` without -d: the containers' logs scroll until Ctrl+C (then a graceful stop) or until every container has exited. */
async function attached(ctx: Ctx, p: Project, list: Container[], noPrefix: boolean): Promise<number> {
  const m = ctx.m;
  const sh = shellOf(ctx);
  const w = Math.max(...list.map((c) => shortName(p, c).length));
  const seen = new Map(list.map((c) => [c, 0]));
  const flush = (): void => {
    for (const c of list) {
      let i = seen.get(c)!;
      while (i < c.logs.length) ctx.out(`${noPrefix ? '' : logPrefix(p, c, w)}${c.logs[i++]}\n`);
      seen.set(c, i);
    }
  };
  const gone = new Set<Container>();
  const reportExits = (): void => {
    for (const c of list) {
      if (c.status === 'running' || gone.has(c)) continue;
      gone.add(c);
      ctx.out(`${shortName(p, c)} exited with code ${c.exitCode ?? 0}\n`);
    }
  };
  flush();
  reportExits();
  while (!ctx.tty.interrupted() && list.some((c) => c.status === 'running')) {
    await sh.delay(200);
    await ctx.tty.yield();
    flush();
    reportExits();
    syncDockerListeners(m);
  }
  if (!list.some((c) => c.status === 'running')) return 0;
  ctx.err('\nGracefully stopping... (press Ctrl+C again to force)\n');
  const lines: Line[] = [];
  for (const c of [...list].reverse()) {
    if (c.status !== 'running') continue;
    if (c.serve?.kind === 'nginx') c.logs.push(`${new Date(m.now()).toISOString().slice(0, 10).replace(/-/g, '/')} ${new Date(m.now()).toISOString().slice(11, 19)} [notice] 1#1: signal 3 (SIGQUIT) received, shutting down`);
    stopContainer(m, c, 0);
    lines.push({ label: `Container ${c.name}`, status: 'Stopped', time: '0.2s' });
  }
  flush();
  block(ctx, 'Stopping', lines);
  return 130;
}

// ---------- down, stop, start, restart ----------

/** Containers of this project whose service is no longer in the file: removed with --remove-orphans, else a warning. */
function orphanLines(ctx: Ctx, p: Project, remove: boolean): Line[] {
  const m = ctx.m;
  const orphans = containersOf(m, p).filter((c) => !p.services.some((s) => s.name === c.composeService));
  if (!orphans.length) return [];
  if (!remove) {
    ctx.err(`WARN[0000] Found orphan containers ([${orphans.map((c) => c.name).join(' ')}]) for this project. If you removed or renamed this service in your compose file, you can run this command with the --remove-orphans flag to clean it up.\n`);
    return [];
  }
  return orphans.map((c) => {
    stopContainer(m, c, 0);
    removeContainer(m, c, false);
    return { label: `Container ${c.name}`, status: 'Removed', time: '0.2s' };
  });
}

/** `down` for the whole project, or only the named services (then the network and volumes stay, as long as others use them). */
function down(ctx: Ctx, p: Project, r: { flags: Set<string>; rest: string[] }): number {
  const m = ctx.m;
  const flags = r.flags;
  const want = pick(ctx, p, r.rest);
  if (want === null) return 1;
  const lines: Line[] = [];
  for (const s of [...ordered(p, want, false)].reverse()) {
    const c = containerOfService(m, p, s.name);
    if (!c) continue;
    stopContainer(m, c, 0);
    removeContainer(m, c, flags.has('v'));
    lines.push({ label: `Container ${c.name}`, status: 'Removed', time: '0.2s' });
  }
  lines.push(...orphanLines(ctx, p, flags.has('orphans')));
  if (!want.length) {
    if (flags.has('v')) {
      for (const v of p.volumes) {
        if (!(m.s.docker.volumes ??= []).includes(v)) continue;
        m.s.docker.volumes = m.s.docker.volumes.filter((x) => x !== v);
        lines.push({ label: `Volume ${v}`, status: 'Removed', time: '0.0s' });
      }
    }
    for (const n of p.networks) {
      if (!(m.s.docker.networks ??= []).includes(n)) continue;
      m.s.docker.networks = m.s.docker.networks.filter((x) => x !== n);
      lines.push({ label: `Network ${n}`, status: 'Removed', time: '0.1s' });
    }
  }
  block(ctx, 'Running', lines);
  syncDockerListeners(m);
  return 0;
}

/** stop / start / restart on the containers that already exist. */
function lifecycle(ctx: Ctx, p: Project, verb: 'stop' | 'start' | 'restart', names: string[]): number {
  const m = ctx.m;
  const want = pick(ctx, p, names);
  if (want === null) return 1;
  const list = ordered(p, want, false);
  const lines: Line[] = [];
  let failure: string | null = null;
  for (const s of verb === 'stop' ? [...list].reverse() : list) {
    const c = containerOfService(m, p, s.name);
    if (!c) continue;
    if (verb !== 'start') stopContainer(m, c);
    if (verb === 'stop') { lines.push({ label: `Container ${c.name}`, status: 'Stopped', time: '0.2s' }); continue; }
    const err = c.status === 'running' ? null : launch(m, c);
    if (err) { lines.push({ label: `Container ${c.name}`, status: 'Error', ok: false }); failure = `Error response from daemon: ${err}`; break; }
    lines.push({ label: `Container ${c.name}`, status: 'Started', time: '0.3s' });
  }
  block(ctx, verb === 'stop' ? 'Stopping' : verb === 'restart' ? 'Restarting' : 'Running', lines);
  syncDockerListeners(m);
  if (failure) { ctx.err(`${failure}\n`); return 1; }
  return 0;
}

// ---------- ps, logs ----------

function ps(ctx: Ctx, p: Project, r: { flags: Set<string>; rest: string[] }): number {
  const m = ctx.m;
  const want = pick(ctx, p, r.rest);
  if (want === null) return 1;
  if (r.flags.has('services')) { for (const s of ordered(p, want, false)) ctx.out(`${s.name}\n`); return 0; }
  const list = ordered(p, want, false).map((s) => containerOfService(m, p, s.name)).filter((c): c is Container => !!c && (r.flags.has('a') || c.status === 'running'));
  if (r.flags.has('q')) { for (const c of list) ctx.out(`${c.id.slice(0, 12)}\n`); return 0; }
  const cmd = (c: Container): string => { const t = cmdText(m, c); return `"${t.length <= 20 || r.flags.has('notrunc') ? t : `${t.slice(0, 19)}…`}"`; };
  ctx.out(table([['NAME', 'IMAGE', 'COMMAND', 'SERVICE', 'CREATED', 'STATUS', 'PORTS'],
    ...list.map((c) => [c.name, c.image, cmd(c), c.composeService ?? '', `${human(m.now() - c.createdAt)} ago`, statusText(m, c), portText(c)])]));
  return 0;
}

async function logs(ctx: Ctx, p: Project, r: { flags: Set<string>; values: Record<string, string[]>; rest: string[] }): Promise<number> {
  const m = ctx.m;
  const want = pick(ctx, p, r.rest);
  if (want === null) return 1;
  const list = ordered(p, want, false).map((s) => containerOfService(m, p, s.name)).filter((c): c is Container => !!c);
  const tail = r.values.tail?.[0];
  if (tail !== undefined && tail !== 'all' && !/^\d+$/.test(tail)) { ctx.err(`invalid argument "${tail}" for "-n, --tail" flag: strconv.ParseInt: parsing "${tail}": invalid syntax\nSee 'docker compose logs --help'.\n`); return 1; }
  const w = r.flags.has('noprefix') ? 0 : Math.max(0, ...list.map((c) => shortName(p, c).length));
  const pre = (c: Container): string => (r.flags.has('noprefix') ? '' : logPrefix(p, c, w));
  const seen = new Map<Container, number>();
  for (const c of list) {
    const from = tail === undefined || tail === 'all' ? 0 : Math.max(0, c.logs.length - +tail);
    for (const l of c.logs.slice(from)) ctx.out(`${pre(c)}${l}\n`);
    seen.set(c, c.logs.length);
  }
  if (!r.flags.has('f')) return 0;
  const sh = shellOf(ctx);
  while (list.some((c) => c.status === 'running')) {
    if (ctx.tty.interrupted()) return 130;
    await sh.delay(200);
    await ctx.tty.yield();
    if (ctx.tty.interrupted()) return 130;
    for (const c of list) { let i = seen.get(c)!; while (i < c.logs.length) ctx.out(`${pre(c)}${c.logs[i++]}\n`); seen.set(c, i); }
    syncDockerListeners(m);
  }
  return 0;
}

// ---------- exec, config ----------

async function exec(ctx: Ctx, p: Project, r: { flags: Set<string>; values: Record<string, string[]>; rest: string[]; notes: string[] }): Promise<number> {
  const [sn, ...cmd] = r.rest;
  if (!sn || !cmd.length) { ctx.err('"docker compose exec" requires at least 2 arguments.\nSee \'docker compose exec --help\'.\n'); return 1; }
  if (!p.services.some((s) => s.name === sn)) { ctx.err(`no such service: ${sn}\n`); return 1; }
  const c = containerOfService(ctx.m, p, sn);
  if (!c || c.status !== 'running') { ctx.err(`service "${sn}" is not running\n`); return 1; }
  for (const n of r.notes) ctx.note(n);
  const tty = !r.flags.has('T') && ctx.stdinTty !== false;
  const flags = [...(tty ? ['-t', '-i'] : ['-i']), ...(r.flags.has('d') ? ['-d'] : []), ...(r.values.e ?? []).flatMap((e) => ['-e', e])];
  return dockerExec(ctx, [...flags, c.name, ...cmd]);
}

function config(ctx: Ctx, p: Project, r: { flags: Set<string>; rest: string[] }): number {
  const want = pick(ctx, p, r.rest);
  if (want === null) return 1;
  const list = ordered(p, want, false);
  if (r.flags.has('services')) { for (const s of list) ctx.out(`${s.name}\n`); return 0; }
  if (r.flags.has('volumes')) { for (const v of Object.keys(volumeNames(p))) ctx.out(`${v}\n`); return 0; }
  if (r.flags.has('q')) return 0;
  // the rendered file lists services alphabetically
  const services = Object.fromEntries([...list].sort((a, b) => a.name.localeCompare(b.name)).map((s) => {
    const o: Record<string, unknown> = {};
    if (s.build) o.build = { context: s.build.context, ...(s.build.dockerfile ? { dockerfile: s.build.dockerfile } : {}), ...(s.build.args.length ? { args: Object.fromEntries(s.build.args.map((a) => a.split('=') as [string, string])) } : {}) };
    if (s.command) o.command = s.command;
    if (s.containerName) o.container_name = s.containerName;
    if (s.dependsOn.length) o.depends_on = Object.fromEntries(s.dependsOn.map((d) => [d, { condition: 'service_started', required: true }]));
    if (Object.keys(s.env).length) o.environment = Object.fromEntries(Object.entries(s.env).sort(([a], [b]) => a.localeCompare(b)));
    if (s.image) o.image = s.image;
    o.networks = { default: null };
    if (s.ports.length) o.ports = s.ports.map((x) => ({ mode: 'ingress', target: x.container, ...(x.host ? { published: String(x.host) } : {}), protocol: 'tcp' }));
    if (s.restart) o.restart = s.restart;
    if (s.volumes.length) o.volumes = s.volumes.map(volumeEntry(p));
    return [s.name, o];
  }));
  const doc: Record<string, unknown> = { name: p.name, services, networks: { default: { name: `${p.name}_default` } } };
  if (Object.keys(volumeNames(p)).length) doc.volumes = Object.fromEntries(Object.entries(volumeNames(p)).map(([k, v]) => [k, { name: v }]));
  ctx.out(stringify(doc, { lineWidth: 0 }));
  return 0;
}

/** Top-level volume key → real volume name. */
function volumeNames(p: Project): Record<string, string> {
  return Object.fromEntries(p.volumes.map((v) => [v.startsWith(`${p.name}_`) ? v.slice(p.name.length + 1) : v, v]));
}
const volumeEntry = (p: Project) => (spec: string): Record<string, unknown> => {
  const [src, dst, mode] = spec.startsWith('anon:') ? [undefined, spec.slice(5)] : spec.split(':');
  const names = volumeNames(p);
  const key = Object.entries(names).find(([, v]) => v === src)?.[0];
  const ro = mode === 'ro' ? { read_only: true } : {};
  if (src === undefined) return { type: 'volume', target: dst, volume: {} };
  return src.startsWith('/') ? { type: 'bind', source: src, target: dst, ...ro, bind: { create_host_path: true } } : { type: 'volume', source: key ?? src, target: dst, ...ro, volume: {} };
};

// ---------- dispatch ----------

const note = (ctx: Ctx, what: string): number => { ctx.note(`${what} is not simulated in this lab`); return 1; };

/** `docker compose ...` (argv after `compose`). */
export async function composeCmd(ctx: Ctx, argv: string[]): Promise<number> {
  const m = ctx.m;
  const g = parseOpts(argv, GLOBAL);
  if ('error' in g) return optFailure(ctx, 'compose', g);
  const [sub, ...rest] = g.rest;
  if (g.flags.has('help') || sub === undefined) {
    ctx.out('Usage:  docker compose [OPTIONS] COMMAND\n\nDefine and run multi-container applications with Docker\n');
    ctx.note('the full command list is not shown');
    return 0;
  }
  const spec = SPECS[sub];
  if (!spec) {
    if (OTHER.has(sub)) return note(ctx, `docker compose ${sub}`);
    ctx.err(`unknown docker command: "compose ${sub}"\n`);
    return 1;
  }
  const r = parseOpts(rest, spec);
  if ('error' in r) { if (r.lab) { ctx.note(r.error.slice(6)); return 1; } ctx.err(`${r.error}\nSee 'docker compose ${sub} --help'.\n`); return 1; }
  if (r.flags.has('help')) { ctx.out(USAGE[sub]); ctx.note('the option list is not shown in this lab'); return 0; }
  for (const n of [...g.notes, ...(sub === 'exec' ? [] : r.notes)]) ctx.note(n);
  if (sub === 'version') {
    const v = composeVersion(m)!;
    ctx.out(r.flags.has('short') ? `${v.slice(1)}\n` : `Docker Compose version ${v}\n`);
    return 0;
  }
  if (g.flags.has('dry') || g.flags.has('compat')) return note(ctx, `option --${g.flags.has('dry') ? 'dry-run' : 'compatibility'}`);
  const files = g.values.f ?? [];
  const loaded = loadProject(ctx, { files, project: g.values.p?.[0] });
  if ('error' in loaded) {
    if (loaded.lab) { ctx.note(loaded.error); return 1; }
    ctx.err(`${loaded.error}\n`);
    return 1;
  }
  for (const w of loaded.warnings) ctx.err(`WARN[0000] ${w}\n`);
  if (sub !== 'config') for (const n of loaded.notes) ctx.note(n);
  if (sub === 'config') return config(ctx, loaded, r);
  if (!access(ctx)) return 1;
  syncDockerListeners(m);
  switch (sub) {
    case 'up': return up(ctx, loaded, r);
    case 'down': return down(ctx, loaded, r);
    case 'ps': return ps(ctx, loaded, r);
    case 'logs': return logs(ctx, loaded, r);
    case 'exec': return exec(ctx, loaded, r);
    case 'stop': case 'start': case 'restart': return lifecycle(ctx, loaded, sub, r.rest);
    case 'build': {
      const want = pick(ctx, loaded, r.rest);
      if (want === null) return 1;
      const list = ordered(loaded, want, false).filter((s) => s.build);
      if (!list.length) { ctx.err('[+] Building 0.0s (0/0)\n'); return 0; }
      for (const s of list) {
        const code = await buildService(ctx, loaded, s, r.values.arg ?? [], [...(r.flags.has('nocache') ? ['--no-cache'] : []), ...(r.flags.has('q') ? ['-q'] : [])]);
        if (code !== 0) return 1;
      }
      return 0;
    }
    default: {
      const want = pick(ctx, loaded, r.rest);
      if (want === null) return 1;
      return pullImages(ctx, loaded, ordered(loaded, want, r.flags.has('deps')).filter((s) => s.image && (!s.build || findImage(m, s.image) === null)), { force: true, quiet: r.flags.has('q'), ignoreFailures: r.flags.has('ignore') }) ? 0 : 1;
    }
  }
}

/** The legacy Python `docker-compose` (v1): present only when its package is installed, and then not simulated. */
const legacy: CommandFn = async (ctx) => note(ctx, 'docker-compose (v1); use "docker compose"');

register('docker-compose', legacy, { pkg: 'docker-compose', path: '/usr/bin/docker-compose' });
