// docker (Docker Engine 26.1.3 from Ubuntu's docker.io, 27.3.1 from get.docker.com): version, info, pull, images, run, ps,
// logs, stop, start, restart, rm, rmi, exec, build, network ls, volume ls, system prune. The daemon is the `docker` service;
// containers are records in `m.s.docker`. run/exec live in docker-run.ts, build in docker-build.ts.
import type { Ctx, CommandFn } from '../types';
import type { Machine } from '../core/machine';
import { register } from '../shell/registry';
import { IMAGES, digestOf, hex, resolveImage } from '../sim/docker-images';
import { shellOf } from './session';
import { dockerBuild } from './docker-build';
import { composeCmd, composeVersion } from './compose';
import { dockerExec, dockerRun, launch, pullPublic, refError, removeContainer, stopContainer } from './docker-run';
import { cmdText, daemonProblem, findContainer, findImage, flavorOf, human, optFailure, parseOpts, portText, short, splitRef, statusText, syncDockerListeners, table } from './docker-state';
import type { ApiCall, Container, Image, OptSpec } from './docker-state';

const CLIENT_ONLY = new Set([
  'login', 'logout', 'search', 'push', 'tag', 'inspect', 'top', 'stats',
  'cp', 'commit', 'save', 'load', 'kill', 'pause', 'unpause', 'port',
  'rename', 'diff', 'events', 'history', 'export', 'import', 'update', 'wait',
  'create', 'attach', 'buildx', 'builder', 'context', 'manifest', 'plugin',
  'swarm', 'stack', 'service', 'node', 'secret', 'config', 'trust', 'checkpoint',
  'scout', 'init', 'sbom', 'debug', 'model',
]);
const HELP = `Usage:  docker [OPTIONS] COMMAND

A self-sufficient runtime for containers

Common Commands:
  run         Create and run a new container from an image
  exec        Execute a command in a running container
  ps          List containers
  build       Build an image from a Dockerfile
  pull        Download an image from a registry
  images      List images
  version     Show the Docker version information
  info        Display system-wide information

Run 'docker COMMAND --help' for more information on a command.

For more help on how to use Docker, head to https://docs.docker.com/go/guides/
`;

const dim = (s: string): string => `\x1b[2m${s}\x1b[0m`;
const usage = (ctx: Ctx, sub: string, args: string, line: string, desc: string): number => {
  ctx.err(`"docker ${sub}" requires ${line}.\nSee 'docker ${sub} --help'.\n\nUsage:  docker ${sub} ${args}\n\n${desc}\n`);
  return 1;
};

/** Checks daemon access (printing the refusal); true = go on. */
function access(ctx: Ctx, api: ApiCall): boolean {
  const e = daemonProblem(ctx, api);
  if (e) ctx.err(`${e}\n`);
  else syncDockerListeners(ctx.m);
  return !e;
}

const clientBlock = (m: Machine): string => {
  const f = flavorOf(m);
  return f.ce
    ? `Client: Docker Engine - Community\n Version:           ${f.version}\n API version:       ${f.api}\n Go version:        ${f.go}\n Git commit:        ${f.build}\n Built:             ${f.built}\n OS/Arch:           linux/amd64\n Context:           default\n`
    : `Client:\n Version:           ${f.version}\n API version:       ${f.api}\n Go version:        ${f.go}\n Git commit:        ${f.build}\n Built:             ${f.built}\n OS/Arch:           linux/amd64\n Context:           default\n`;
};

function version(ctx: Ctx): number {
  const m = ctx.m;
  const f = flavorOf(m);
  ctx.out(clientBlock(m));
  if (!access(ctx, { method: 'Get', path: '/version' })) return 1;
  const head = f.ce ? 'Server: Docker Engine - Community' : 'Server:';
  ctx.out(`\n${[
    head, ' Engine:', `  Version:          ${f.version}`, `  API version:      ${f.api} (minimum version 1.24)`, `  Go version:       ${f.go}`,
    `  Git commit:       ${f.ce ? '41ca978' : f.build}`, `  Built:            ${f.built}`, '  OS/Arch:          linux/amd64', '  Experimental:     false',
    ' containerd:', `  Version:          ${f.containerd}`, `  GitCommit:        ${f.ce ? '7f7fdf5fed64eb6a7caf99b3e12efcf9d60e311c' : ''}`,
    ' runc:', `  Version:          ${f.runc}`, `  GitCommit:        ${f.runcCommit}`, ' docker-init:', '  Version:          0.19.0', `  GitCommit:        ${f.ce ? 'de40ad0' : ''}`,
  ].join('\n')}\n`);
  return 0;
}

function info(ctx: Ctx): number {
  const m = ctx.m;
  const f = flavorOf(m);
  const plugins = f.ce ? '\n Plugins:\n  buildx: Docker Buildx (Docker Inc.)\n    Version:  v0.17.1\n    Path:     /usr/libexec/docker/cli-plugins/docker-buildx\n  compose: Docker Compose (Docker Inc.)\n    Version:  v2.29.7\n    Path:     /usr/libexec/docker/cli-plugins/docker-compose\n' : '\n';
  ctx.out(`Client:${f.ce ? ' Docker Engine - Community' : ''}\n Version:    ${f.version}\n Context:    default\n Debug Mode: false${plugins}`);
  if (!access(ctx, { method: 'Get', path: '/info' })) return 1;
  const cs = m.s.docker.containers;
  const running = cs.filter((c) => c.status === 'running').length;
  ctx.out(`\n${[
    'Server:', ` Containers: ${cs.length}`, `  Running: ${running}`, '  Paused: 0', `  Stopped: ${cs.length - running}`, ` Images: ${m.s.docker.images.length}`,
    ` Server Version: ${f.version}`, ' Storage Driver: overlay2', '  Backing Filesystem: extfs', ' Logging Driver: json-file', ' Cgroup Driver: systemd',
    ' Cgroup Version: 2', ' Swarm: inactive', ' Runtimes: io.containerd.runc.v2 runc', ' Default Runtime: runc', ` containerd version: ${f.containerd}`,
    ` runc version: ${f.runc}`, ' Kernel Version: 6.8.0-49-generic', ' Operating System: Ubuntu 24.04.1 LTS', ' OSType: linux', ' Architecture: x86_64',
    ' CPUs: 1', ' Total Memory: 957.4MiB', ' Name: vps', ' Docker Root Dir: /var/lib/docker',
  ].join('\n')}\n`);
  ctx.out(dim('[lab] docker info is shortened in this lab\n'));
  return 0;
}

// ---------- pull ----------

const PULL_SPEC: OptSpec = { sub: 'pull', bool: { help: 'help' }, note: { platform: true, 'disable-content-trust': false }, fail: { a: false, 'all-tags': false, q: false, quiet: false }, interspersed: true };
function pull(ctx: Ctx, argv: string[]): number {
  const r = parseOpts(argv, PULL_SPEC);
  if ('error' in r) return optFailure(ctx, 'pull', r);
  if (r.flags.has('help')) { ctx.out('Usage:  docker pull [OPTIONS] NAME[:TAG|@DIGEST]\n\nDownload an image from a registry\n'); ctx.note('the option list is not shown in this lab'); return 0; }
  if (r.rest.length !== 1) return usage(ctx, 'pull', '[OPTIONS] NAME[:TAG|@DIGEST]', 'exactly 1 argument', 'Download an image from a registry');
  for (const n of r.notes) ctx.note(n);
  const [name] = r.rest;
  const ref = resolveImage(name);
  if (!access(ctx, { method: 'Post', path: `/images/create?fromImage=${splitRef(name).repo}&tag=${splitRef(name).tag}` })) return 1;
  if (!ref.ok) { ctx.err(`${ref.kind === 'format' ? `Error parsing reference: "${name}" is not a valid repository/tag: ${refError(ctx, name, ref)}` : refError(ctx, name, ref)}\n`); return 1; }
  if (!/[:@]/.test(name.replace(/^[^/]*\//, ''))) ctx.out('Using default tag: latest\n');
  pullPublic(ctx, ref.ref);
  ctx.out(`docker.io/library/${ref.ref.key}:${ref.ref.tag}\n`);
  return 0;
}

// ---------- listings ----------

const tmpl = (format: string, fields: Record<string, string>): string => format.replace(/\{\{\s*\.(\w+)\s*\}\}/g, (_, k: string) => fields[k] ?? '');
const HEADERS: Record<string, string> = { ID: 'CONTAINER ID', Image: 'IMAGE', Command: 'COMMAND', RunningFor: 'CREATED', Status: 'STATUS', Ports: 'PORTS', Names: 'NAMES', Repository: 'REPOSITORY', Tag: 'TAG', CreatedSince: 'CREATED', Size: 'SIZE' };
/** `--format`: a plain Go template per row, or `table <template>` with a header and aligned columns. */
function formatted(ctx: Ctx, format: string, rows: Record<string, string>[], idHeader: string): void {
  const isTable = /^table\b/.test(format);
  const t = format.replace(/^table\s*/, '');
  if (!isTable) { for (const r of rows) ctx.out(`${tmpl(t, r)}\n`); return; }
  const cols = t.split(/\t|\s{2,}/).filter(Boolean);
  const names = cols.map((c) => /\.(\w+)/.exec(c)?.[1] ?? '');
  const head = names.map((n) => (n === 'ID' ? idHeader : HEADERS[n] ?? n.toUpperCase()));
  ctx.out(table([head, ...rows.map((r) => cols.map((c) => tmpl(c, r)))]));
}

const PS_SPEC: OptSpec = {
  sub: 'ps', bool: { a: 'a', all: 'a', q: 'q', quiet: 'q', 'no-trunc': 'notrunc', help: 'help' }, value: { format: 'format', f: 'filter', filter: 'filter' },
  fail: { l: false, latest: false, n: true, last: true, s: false, size: false },
};
function ps(ctx: Ctx, argv: string[]): number {
  const m = ctx.m;
  const r = parseOpts(argv, PS_SPEC);
  if ('error' in r) return optFailure(ctx, 'ps', r);
  if (r.flags.has('help')) { ctx.out('Usage:  docker ps [OPTIONS]\n\nList containers\n\nAliases:\n  docker container ls, docker container list, docker container ps, docker ps\n'); ctx.note('the option list is not shown in this lab'); return 0; }
  if (!access(ctx, { method: 'Get', path: `/containers/json${r.flags.has('a') ? '?all=1' : ''}` })) return 1;
  let list = m.s.docker.containers.filter((c) => r.flags.has('a') || c.status === 'running');
  for (const f of r.values.filter ?? []) {
    const [k, v] = [f.split('=')[0], f.split('=').slice(1).join('=')];
    if (k === 'name') list = list.filter((c) => c.name.includes(v));
    else if (k === 'status') list = list.filter((c) => c.status === v || (v === 'exited' && c.status === 'exited'));
    else if (k === 'id') list = list.filter((c) => c.id.startsWith(v));
    else { ctx.err(`Error response from daemon: Invalid filter '${k}'\n`); return 1; }
  }
  list = [...list].reverse().sort((a, b) => b.createdAt - a.createdAt);
  const full = r.flags.has('notrunc');
  if (r.flags.has('q')) { for (const c of list) ctx.out(`${full ? c.id : short(c.id)}\n`); return 0; }
  const row = (c: Container): Record<string, string> => ({
    ID: full ? c.id : short(c.id), Image: c.image, Command: `"${full || cmdText(m, c).length <= 20 ? cmdText(m, c) : `${cmdText(m, c).slice(0, 19)}…`}"`,
    RunningFor: `${human(m.now() - c.createdAt)} ago`, Status: statusText(m, c), Ports: portText(c), Names: c.name,
  });
  const fmt = r.values.format?.[0];
  if (fmt) { formatted(ctx, fmt, list.map(row), 'CONTAINER ID'); return 0; }
  ctx.out(table([['CONTAINER ID', 'IMAGE', 'COMMAND', 'CREATED', 'STATUS', 'PORTS', 'NAMES'], ...list.map((c) => { const x = row(c); return [x.ID, x.Image, x.Command, x.RunningFor, x.Status, x.Ports, x.Names]; })]));
  return 0;
}

const IMAGES_SPEC: OptSpec = {
  sub: 'images', bool: { a: 'a', all: 'a', q: 'q', quiet: 'q', 'no-trunc': 'notrunc', help: 'help' }, value: { format: 'format' },
  fail: { f: true, filter: true, digests: false },
  interspersed: true,
};
function images(ctx: Ctx, argv: string[]): number {
  const m = ctx.m;
  const r = parseOpts(argv, IMAGES_SPEC);
  if ('error' in r) return optFailure(ctx, 'images', r);
  if (r.flags.has('help')) { ctx.out('Usage:  docker images [OPTIONS] [REPOSITORY[:TAG]]\n\nList images\n\nAliases:\n  docker image ls, docker image list, docker images\n'); ctx.note('the option list is not shown in this lab'); return 0; }
  if (!access(ctx, { method: 'Get', path: '/images/json' })) return 1;
  const want = r.rest[0] ? splitRef(r.rest[0]) : null;
  const list = [...m.s.docker.images].reverse().filter((i) => !want || (i.repo === want.repo && (r.rest[0].includes(':') ? i.tag === want.tag : true))).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
  const idOf = (i: Image): string => (r.flags.has('notrunc') ? `sha256:${i.id}` : short(i.id));
  if (r.flags.has('q')) { for (const i of list) ctx.out(`${idOf(i)}\n`); return 0; }
  const row = (i: Image): Record<string, string> => ({ Repository: i.repo, Tag: i.tag, ID: idOf(i), CreatedSince: `${human(m.now() - (i.createdAt ?? m.now()))} ago`, Size: i.size });
  const fmt = r.values.format?.[0];
  if (fmt) { formatted(ctx, fmt, list.map(row), 'IMAGE ID'); return 0; }
  ctx.out(table([['REPOSITORY', 'TAG', 'IMAGE ID', 'CREATED', 'SIZE'], ...list.map((i) => { const x = row(i); return [x.Repository, x.Tag, x.ID, x.CreatedSince, x.Size]; })]));
  return 0;
}

// ---------- logs ----------

const LOGS_SPEC: OptSpec = {
  sub: 'logs', bool: { f: 'f', follow: 'f', help: 'help' }, value: { tail: 'tail', n: 'tail' },
  fail: { t: false, timestamps: false, since: true, until: true, details: false },
  interspersed: true,
};
async function logs(ctx: Ctx, argv: string[]): Promise<number> {
  const m = ctx.m;
  const r = parseOpts(argv, LOGS_SPEC);
  if ('error' in r) return optFailure(ctx, 'logs', r);
  if (r.flags.has('help')) { ctx.out('Usage:  docker logs [OPTIONS] CONTAINER\n\nFetch the logs of a container\n'); ctx.note('the option list is not shown in this lab'); return 0; }
  if (r.rest.length !== 1) return usage(ctx, 'logs', '[OPTIONS] CONTAINER', 'exactly 1 argument', 'Fetch the logs of a container');
  if (!access(ctx, { method: 'Get', path: `/containers/${r.rest[0]}/json` })) return 1;
  const c = findContainer(m, r.rest[0]);
  if (!c) { ctx.err(`Error response from daemon: No such container: ${r.rest[0]}\n`); return 1; }
  const tail = r.values.tail?.[0];
  if (tail !== undefined && tail !== 'all' && !/^\d+$/.test(tail)) { ctx.err(`invalid argument "${tail}" for "-n, --tail" flag: strconv.ParseUint: parsing "${tail}": invalid syntax\nSee 'docker logs --help'.\n`); return 125; }
  const lines = tail === undefined || tail === 'all' ? c.logs : c.logs.slice(Math.max(0, c.logs.length - +tail));
  for (const l of lines) ctx.out(`${l}\n`);
  if (!r.flags.has('f')) return 0;
  let seen = c.logs.length;
  const sh = shellOf(ctx);
  while (c.status === 'running') {
    if (ctx.tty.interrupted()) return 130;
    await sh.delay(200);
    await ctx.tty.yield();
    if (ctx.tty.interrupted()) return 130;
    while (seen < c.logs.length) ctx.out(`${c.logs[seen++]}\n`);
    syncDockerListeners(m);
  }
  return 0;
}

// ---------- lifecycle ----------

type Each = (c: Container, ref: string) => string | null;
/** Runs `fn` on every named container; unknown names and failures print and make the exit status 1. */
function each(ctx: Ctx, refs: string[], fn: Each, failTail?: (bad: string[]) => string): number {
  const bad: string[] = [];
  for (const ref of refs) {
    const c = findContainer(ctx.m, ref);
    const e = c ? fn(c, ref) : `Error response from daemon: No such container: ${ref}`;
    if (e) { ctx.err(`${e}\n`); bad.push(ref); } else ctx.out(`${ref}\n`);
  }
  if (bad.length && failTail) ctx.err(`${failTail(bad)}\n`);
  return bad.length ? 1 : 0;
}

const SIMPLE = (sub: string, extra: Partial<OptSpec> = {}): OptSpec => ({ sub, bool: { help: 'help', ...extra.bool }, value: extra.value, note: extra.note, fail: extra.fail, interspersed: true });
const ARG_USAGE: Record<string, [string, string]> = {
  stop: ['[OPTIONS] CONTAINER [CONTAINER...]', 'Stop one or more running containers'], start: ['[OPTIONS] CONTAINER [CONTAINER...]', 'Start one or more stopped containers'],
  restart: ['[OPTIONS] CONTAINER [CONTAINER...]', 'Restart one or more containers'], rm: ['[OPTIONS] CONTAINER [CONTAINER...]', 'Remove one or more containers'],
  rmi: ['[OPTIONS] IMAGE [IMAGE...]', 'Remove one or more images'],
};

function lifecycle(ctx: Ctx, sub: string, argv: string[], spec: OptSpec, run: (r: { flags: Set<string> }, refs: string[]) => number, api: (ref: string) => ApiCall): number {
  const r = parseOpts(argv, spec);
  if ('error' in r) return optFailure(ctx, sub, r);
  const [a, d] = ARG_USAGE[sub];
  if (r.flags.has('help')) { ctx.out(`Usage:  docker ${sub} ${a}\n\n${d}\n`); ctx.note('the option list is not shown in this lab'); return 0; }
  if (!r.rest.length) return usage(ctx, sub, a, 'at least 1 argument', d);
  for (const n of r.notes) ctx.note(n);
  if (!access(ctx, api(r.rest[0]))) return 1;
  return run(r, r.rest);
}

function rmi(ctx: Ctx, flags: Set<string>, refs: string[]): number {
  const m = ctx.m;
  let bad = 0;
  for (const ref of refs) {
    const img = findImage(m, ref);
    if (!img) { ctx.err(`Error response from daemon: No such image: ${ref.includes(':') || /^[0-9a-f]{12}$/.test(ref) ? ref : `${ref}:latest`}\n`); bad = 1; continue; }
    const user = m.s.docker.containers.find((c) => findImage(m, c.image) === img);
    if (user && !flags.has('f')) {
      ctx.err(`Error response from daemon: conflict: unable to remove repository reference "${ref}" (must force) - container ${short(user.id)} is using its referenced image ${short(img.id)}\n`);
      bad = 1;
      continue;
    }
    m.s.docker.images = m.s.docker.images.filter((i) => i !== img);
    const last = !m.s.docker.images.some((i) => i.id === img.id);
    ctx.out(`Untagged: ${img.repo}:${img.tag}\n`);
    if (last) {
      if (!img.built) ctx.out(`Untagged: ${img.repo}@sha256:${digestOf(img.repo, img.tag)}\n`);
      ctx.out(`Deleted: sha256:${img.id}\n`);
      if (!img.built) for (let i = 0; i < Math.min(3, IMAGES[img.repo]?.layers ?? 1); i++) ctx.out(`Deleted: sha256:${hex(`layer:${img.repo}:${img.tag}:${i}`, 64)}\n`);
    }
  }
  return bad;
}

/** stop / start / restart / rm / rmi: the same shape (names to act on), different effect per name. */
function lifecycleCmd(ctx: Ctx, sub: string, rest: string[]): number {
  const m = ctx.m;
  const timeOpts: Partial<OptSpec> = { value: { t: 't', time: 't' }, fail: { s: true, signal: true } };
  const post = (verb: string) => (ref: string): ApiCall => ({ method: 'Post', path: `/containers/${ref}/${verb}` });
  const startOne = (c: Container): string | null => {
    const e = launch(m, c);
    return e && `Error response from daemon: ${e}`;
  };
  switch (sub) {
    case 'stop':
      return lifecycle(ctx, sub, rest, SIMPLE(sub, timeOpts), (r, refs) => each(ctx, refs, (c) => { stopContainer(m, c); return null; }), post('stop'));
    case 'start':
      return lifecycle(ctx, sub, rest, SIMPLE(sub, { fail: { a: false, attach: false, i: false, interactive: false } }),
        (r, refs) => each(ctx, refs, (c) => (c.status === 'running' ? null : startOne(c)), (bad) => `Error: failed to start containers: ${bad.join(', ')}`), post('start'));
    case 'restart':
      return lifecycle(ctx, sub, rest, SIMPLE(sub, timeOpts),
        (r, refs) => each(ctx, refs, (c) => { stopContainer(m, c); return startOne(c); }, (bad) => `Error: failed to restart containers: ${bad.join(', ')}`), post('restart'));
    case 'rm':
      return lifecycle(ctx, sub, rest, SIMPLE(sub, { bool: { f: 'f', force: 'f', v: 'v', volumes: 'v' }, fail: { l: false, link: false } }), (r, refs) => each(ctx, refs, (c) => {
        if (c.status === 'running' && !r.flags.has('f')) {
          return `Error response from daemon: cannot remove container "/${c.name}": container is running: stop the container before removing or force remove`;
        }
        if (c.status === 'running') stopContainer(m, c, 137);
        removeContainer(m, c, r.flags.has('v'));
        return null;
      }), (ref) => ({ method: 'Delete', path: `/containers/${ref}` }));
    default:
      return lifecycle(ctx, sub, rest, SIMPLE(sub, { bool: { f: 'f', force: 'f' }, fail: { 'no-prune': false } }), (r, refs) => rmi(ctx, r.flags, refs), (ref) => ({ method: 'Delete', path: `/images/${ref}` }));
  }
}

// ---------- network, volume, system ----------

function network(ctx: Ctx, argv: string[]): number {
  if (argv[0] !== 'ls' && argv[0] !== 'list') { ctx.note(`docker network ${argv[0] ?? ''} is not simulated in this lab (only "docker network ls")`.replace('  ', ' ')); return 1; }
  if (argv.length > 1) { ctx.note(`option ${argv[1]} is not simulated in this lab`); return 1; }
  if (!access(ctx, { method: 'Get', path: '/networks' })) return 1;
  ctx.out(table([['NETWORK ID', 'NAME', 'DRIVER', 'SCOPE'], ...[['bridge', 'bridge'], ['host', 'host'], ['none', 'null'], ...(ctx.m.s.docker.networks ?? []).map((n) => [n, 'bridge'])].map(([n, d]) => [hex(`net:${n}`), n, d, 'local'])]));
  return 0;
}

function volume(ctx: Ctx, argv: string[]): number {
  const m = ctx.m;
  const [sub, ...rest] = argv;
  if (!access(ctx, { method: sub === 'ls' || sub === 'list' ? 'Get' : 'Post', path: '/volumes' })) return 1;
  const vols = (m.s.docker.volumes ??= []);
  if (sub === 'ls' || sub === 'list') {
    if (rest.length) { ctx.note(`option ${rest[0]} is not simulated in this lab`); return 1; }
    ctx.out(table([['DRIVER', 'VOLUME NAME'], ...vols.map((v) => ['local', v])]));
    return 0;
  }
  if (sub === 'create') { const n = rest[0] ?? hex(`vol:${m.now()}:${vols.length}`, 64); if (!vols.includes(n)) vols.push(n); ctx.out(`${n}\n`); return 0; }
  if (sub === 'rm' || sub === 'remove') {
    let bad = 0;
    for (const n of rest) {
      const user = m.s.docker.containers.find((c) => c.volumes?.some((v) => v.split(':')[0] === n || v.split(':')[1] === n));
      if (!vols.includes(n)) { ctx.err(`Error response from daemon: get ${n}: no such volume\n`); bad = 1; }
      else if (user) { ctx.err(`Error response from daemon: remove ${n}: volume is in use - [${user.id}]\n`); bad = 1; }
      else { m.s.docker.volumes = vols.filter((v) => v !== n); ctx.out(`${n}\n`); }
    }
    return bad;
  }
  ctx.note(`docker volume ${sub ?? ''} is not simulated in this lab (ls, create and rm only)`.replace('  ', ' '));
  return 1;
}

async function systemCmd(ctx: Ctx, argv: string[]): Promise<number> {
  const m = ctx.m;
  if (argv[0] !== 'prune') { ctx.note(`docker system ${argv[0] ?? ''} is not simulated in this lab (only "docker system prune")`.replace('  ', ' ')); return 1; }
  const f = new Set<string>();
  for (const a of argv.slice(1)) {
    if (a === '-f' || a === '--force') f.add('f'); else if (a === '-a' || a === '--all') f.add('a'); else if (a === '--volumes') f.add('v');
    else { ctx.err(a.startsWith('--') ? `unknown flag: ${a}\nSee 'docker system prune --help'.\n` : `unknown shorthand flag: '${a.replace(/^-/, '')}' in ${a}\nSee 'docker system prune --help'.\n`); return 1; }
  }
  if (!access(ctx, { method: 'Post', path: '/containers/prune' })) return 1;
  if (!f.has('f')) {
    ctx.out([
      'WARNING! This will remove:', '  - all stopped containers', '  - all networks not used by at least one container',
      ...(f.has('v') ? ['  - all anonymous volumes not used by at least one container'] : []),
      `  - all ${f.has('a') ? 'images without at least one container associated to them' : 'dangling images'}`, '  - unused build cache', '', '',
    ].join('\n'));
    const a = await ctx.tty.readLine('Are you sure you want to continue? [y/N] ');
    if (!a || !/^y(es)?$/i.test(a.trim())) return 1;
  }
  const gone = m.s.docker.containers.filter((c) => c.status !== 'running');
  for (const c of gone) removeContainer(m, c, false);
  if (gone.length) ctx.out(`Deleted Containers:\n${gone.map((c) => c.id).join('\n')}\n\n`);
  if (f.has('v')) {
    const used = new Set(m.s.docker.containers.flatMap((c) => c.volumes?.map((v) => (v.startsWith('anon:') ? v.split(':')[1] : v.split(':')[0])) ?? []));
    const dead = (m.s.docker.volumes ?? []).filter((v) => !used.has(v));
    m.s.docker.volumes = (m.s.docker.volumes ?? []).filter((v) => used.has(v));
    if (dead.length) ctx.out(`Deleted Volumes:\n${dead.join('\n')}\n\n`);
  }
  if (f.has('a')) {
    const keep = new Set(m.s.docker.containers.map((c) => findImage(m, c.image)?.id));
    const dead = m.s.docker.images.filter((i) => !keep.has(i.id));
    m.s.docker.images = m.s.docker.images.filter((i) => keep.has(i.id));
    if (dead.length) ctx.out(`Deleted Images:\n${dead.map((i) => `untagged: ${i.repo}:${i.tag}\ndeleted: sha256:${i.id}`).join('\n')}\n\n`);
  }
  ctx.out(`Total reclaimed space: ${gone.length ? '1.095kB' : '0B'}\n`);
  return 0;
}

// ---------- dispatch ----------

const ALIASES: Record<string, Record<string, string>> = {
  container: { ls: 'ps', list: 'ps', ps: 'ps', run: 'run', stop: 'stop', start: 'start', restart: 'restart', rm: 'rm', remove: 'rm', logs: 'logs', exec: 'exec' },
  image: { ls: 'images', list: 'images', pull: 'pull', rm: 'rmi', remove: 'rmi', build: 'build' },
};

export const docker: CommandFn = async (ctx) => {
  let args = ctx.argv.slice(1);
  const m = ctx.m;
  const first = args[0];
  if (first === undefined) { ctx.out(HELP); ctx.out(dim('[lab] the full command list is not shown\n')); return 0; }
  if (first === '--version' || first === '-v') { const f = flavorOf(m); ctx.out(`Docker version ${f.version}, build ${f.build}\n`); return 0; }
  if (first === '--help' || first === 'help') { ctx.out(HELP); ctx.out(dim('[lab] the full command list is not shown\n')); return 0; }
  if (first.startsWith('-')) {
    if (/^(?:-H|--host|--context|-c|-D|--debug|-l|--log-level|--config|-t|--tls\w*|--tlsverify)(?:=.*)?$/.test(first)) { ctx.note(`option ${first.split('=')[0]} is not simulated in this lab`); return 1; }
    ctx.err(first.startsWith('--') ? `unknown flag: ${first}\nSee 'docker --help'.\n` : `unknown shorthand flag: '${first[1]}' in ${first}\nSee 'docker --help'.\n`);
    return 125;
  }
  let sub = first;
  if (ALIASES[sub]) {
    const mapped = ALIASES[sub][args[1] ?? ''];
    if (!mapped) { ctx.note(`docker ${sub} ${args[1] ?? ''} is not simulated in this lab`.replace('  ', ' ')); return 1; }
    sub = mapped;
    args = args.slice(1);
  }
  const rest = args.slice(1);
  // the compose plugin comes with docker-compose-v2 or docker-compose-plugin; without it `compose` is an unknown command
  if (sub === 'compose' && composeVersion(m) !== null) return composeCmd(ctx, rest);
  switch (sub) {
    case 'version': if (rest.length) { ctx.note(`option ${rest[0]} is not simulated in this lab`); return 1; } return version(ctx);
    case 'info': if (rest.length) { ctx.note(`option ${rest[0]} is not simulated in this lab`); return 1; } return info(ctx);
    case 'pull': return pull(ctx, rest);
    case 'images': return images(ctx, rest);
    case 'ps': return ps(ctx, rest);
    case 'run': return dockerRun(ctx, rest);
    case 'exec': return dockerExec(ctx, rest);
    case 'build': return dockerBuild(ctx, rest);
    case 'logs': return logs(ctx, rest);
    case 'network': return network(ctx, rest);
    case 'volume': return volume(ctx, rest);
    case 'system': return systemCmd(ctx, rest);
    case 'stop': case 'start': case 'restart': case 'rm': case 'rmi': return lifecycleCmd(ctx, sub, rest);
    default:
      if (CLIENT_ONLY.has(sub)) { ctx.note(`docker ${sub} is not simulated in this lab`); return 1; }
      ctx.err(`docker: '${sub}' is not a docker command.\nSee 'docker --help'\n`);
      return 1;
  }
};

register('docker', docker, { pkg: 'docker.io', path: '/usr/bin/docker' });
