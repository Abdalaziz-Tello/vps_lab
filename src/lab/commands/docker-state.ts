// Shared pieces of the docker commands (Task 21): who may talk to the daemon, container lookup, listeners, tables.
import type { Ctx } from '../types';
import type { Machine } from '../core/machine';
import { listGroups } from '../core/users';
import { IMAGES, hex } from '../sim/docker-images';
import { syncNginxListeners } from './nginx';
import { onReboot } from './system';
import { registerServiceHooks } from './services';
import { syncDbListeners } from './db-state';

export type State = Machine['s']['docker'];
export type Container = State['containers'][number];
export type Image = State['images'][number];

/** docker.io (Ubuntu 24.04) and docker-ce (get.docker.com) differ in version texts and in the default builder. */
export interface Flavor { ce: boolean; version: string; api: string; build: string; go: string; built: string; containerd: string; runc: string; runcCommit: string }
export function flavorOf(m: Machine): Flavor {
  const ce = 'docker-ce' in m.s.packages;
  return ce
    ? { ce, version: '27.3.1', api: '1.47', build: 'ce12230', go: 'go1.22.7', built: 'Fri Sep 20 11:41:00 2024', containerd: '1.7.22', runc: '1.1.14', runcCommit: 'v1.1.14-0-g2c9f560' }
    : { ce, version: '26.1.3', api: '1.45', build: '26.1.3-0ubuntu1~24.04.1', go: 'go1.22.2', built: 'Mon Oct 14 14:29:26 2024', containerd: '1.7.24', runc: '1.1.12-0ubuntu3.1', runcCommit: '' };
}
/** Docker CLI plugin `buildx` is what makes `docker build` use BuildKit; docker.io alone builds with the legacy builder. */
export const hasBuildx = (m: Machine): boolean => 'docker-ce' in m.s.packages || 'docker-buildx' in m.s.packages || 'docker-buildx-plugin' in m.s.packages;

const SOCK = 'unix:///var/run/docker.sock';
/** The daemon's refusal for this user, or null when `docker` works. `api` is the request the client would have made (`!` = no version prefix). */
export interface ApiCall { method: 'Get' | 'Post' | 'Delete'; path: string }
export function daemonProblem(ctx: Ctx, api: ApiCall, prefix = ''): string | null {
  const m = ctx.m;
  if (!m.s.services.docker?.active) return `${prefix}Cannot connect to the Docker daemon at ${SOCK}. Is the docker daemon running?`;
  const gid = listGroups(m.fs).find((g) => g.name === 'docker')?.gid;
  if (ctx.cred.uid === 0 || (gid !== undefined && ctx.cred.groups.includes(gid))) return null;
  const f = flavorOf(m);
  return `${prefix}permission denied while trying to connect to the Docker daemon socket at ${SOCK}: ${api.method} "http://%2Fvar%2Frun%2Fdocker.sock${api.path.startsWith('!') ? api.path.slice(1) : `/v${f.api}${api.path}`}": dial unix /var/run/docker.sock: connect: permission denied`;
}

export const id64 = (m: Machine, seed: string): string => hex(`ctr:${seed}:${m.now()}:${m.s.docker.containers.length}:${m.s.docker.images.length}`, 64);
export const short = (id: string): string => id.replace(/^sha256:/, '').slice(0, 12);

const ADJ = ['admiring', 'brave', 'clever', 'eager', 'frosty', 'gifted', 'happy', 'jolly', 'keen', 'lucid', 'modest', 'nifty', 'quirky', 'serene', 'trusting', 'vibrant'];
const NOUN = ['archimedes', 'bohr', 'curie', 'darwin', 'euler', 'faraday', 'galileo', 'hopper', 'kepler', 'lovelace', 'newton', 'pasteur', 'ritchie', 'turing', 'wozniak', 'yonath'];
export function randomName(m: Machine, seed: string): string {
  for (let i = 0; ; i++) {
    const n = parseInt(hex(`name:${seed}:${m.s.docker.containers.length}:${i}`, 6), 16);
    const name = `${ADJ[n % ADJ.length]}_${NOUN[(n >> 4) % NOUN.length]}`;
    if (!m.s.docker.containers.some((c) => c.name === name)) return name;
  }
}

export function findContainer(m: Machine, ref: string): Container | null {
  const name = ref.replace(/^\//, '');
  const byName = m.s.docker.containers.find((c) => c.name === name);
  if (byName) return byName;
  if (!/^[0-9a-f]+$/.test(ref)) return null;
  const hits = m.s.docker.containers.filter((c) => c.id.startsWith(ref));
  return hits.length === 1 ? hits[0] : null;
}

/** `repo[:tag]` the way a local image is named (docker.io/library/ prefixes dropped). */
export function splitRef(text: string): { repo: string; tag: string } {
  const body = text.replace(/^(?:docker\.io|index\.docker\.io)\//, '').replace(/^library\//, '');
  const i = body.lastIndexOf(':');
  return i > 0 && !body.slice(i).includes('/') ? { repo: body.slice(0, i), tag: body.slice(i + 1) } : { repo: body, tag: 'latest' };
}
export function findImage(m: Machine, text: string): Image | null {
  const { repo, tag } = splitRef(text);
  const hit = m.s.docker.images.find((i) => i.repo === repo && i.tag === tag);
  if (hit) return hit;
  const byId = /^[0-9a-f]{4,}$/.test(text) ? m.s.docker.images.filter((i) => i.id.startsWith(text)) : [];
  return byId.length === 1 ? byId[0] : null;
}

/** Docker's HumanDuration: `3 seconds`, `About a minute`, `2 hours`, `3 weeks`. */
export function human(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 1) return 'Less than a second';
  if (s === 1) return '1 second';
  if (s < 60) return `${s} seconds`;
  const min = Math.floor(s / 60);
  if (min === 1) return 'About a minute';
  if (min < 60) return `${min} minutes`;
  const h = Math.floor(min / 60);
  if (h === 1) return 'About an hour';
  if (h < 48) return `${h} hours`;
  const d = Math.floor(h / 24);
  if (d < 14) return `${d} days`;
  const w = Math.floor(d / 7);
  if (w < 8) return `${w} weeks`;
  const mo = Math.floor(d / 30);
  return mo < 24 ? `${mo} months` : `${Math.floor(d / 365)} years`;
}

/** Docker's tabwriter (minwidth 10, padding 3): a column is as wide as its longest cell plus three spaces, at least 10; the last is not padded. */
export function table(rows: string[][]): string {
  const w = rows[0].map((_, c) => Math.max(10, Math.max(...rows.map((r) => (r[c] ?? '').length)) + 3));
  return rows.map((r) => r.map((cell, c) => (c === r.length - 1 ? cell : cell.padEnd(w[c]))).join('')).join('\n') + '\n';
}

export const portText = (c: Container): string =>
  c.status !== 'running' ? '' : c.ports.map((p) => `0.0.0.0:${p.host}->${p.container}/tcp, :::${p.host}->${p.container}/tcp`).join(', ');

/** COMMAND column of `docker ps`: the container's command, else the image's, else its entrypoint. */
export const cmdText = (m: Machine, c: Container): string => {
  const img = findImage(m, c.image);
  const w = (j?: string): string[] => { try { return j ? JSON.parse(j) as string[] : []; } catch { return []; } };
  const argv = c.cmd ? w(c.cmd) : w(img?.cmd);
  return argv.length ? argv.join(' ') : IMAGES[splitRef(img?.base ?? c.image).repo]?.entry ?? '';
};
export const statusText = (m: Machine, c: Container): string => {
  if (c.status === 'created') return 'Created';
  if (c.status === 'running') return `Up ${human(m.now() - (c.startedAt ?? c.createdAt))}`;
  return `Exited (${c.exitCode ?? 0}) ${human(m.now() - (c.finishedAt ?? c.createdAt))} ago`;
};

/** Who holds a host port right now (nginx, pm2, another container ...), or null. */
export function portHolder(m: Machine, port: number): string | null {
  syncNginxListeners(m);
  syncDbListeners(m);
  return m.s.listeners.find((l) => l.port === port)?.owner ?? null;
}

/** The first host port from 32768 up that nothing listens on and `taken` does not hold (docker's ephemeral choice for `-p 80`). */
export function freeHostPort(m: Machine, taken: number[]): number {
  let p = 32768;
  while (portHolder(m, p) || taken.includes(p)) p++;
  return p;
}

/**
 * What starting a container needs from the host: ports left to docker are chosen now, and a port someone else holds refuses the start.
 * Returns docker's error text, or null when the ports are ours.
 */
export function claimPorts(m: Machine, c: Container): string | null {
  for (const p of c.ports) if (p.eph) p.host = 0;
  for (const p of c.ports) if (p.eph) p.host = freeHostPort(m, c.ports.map((x) => x.host));
  for (const p of c.ports) {
    const holder = portHolder(m, p.host);
    if (!holder) continue;
    const where = `driver failed programming external connectivity on endpoint ${c.name} (${c.id})`;
    // another container holds the port: docker's own bookkeeping; a host process (nginx ...): the userland proxy cannot bind
    return holder.startsWith('docker:')
      ? `${where}: Bind for 0.0.0.0:${p.host} failed: port is already allocated`
      : `${where}: Error starting userland proxy: listen tcp4 0.0.0.0:${p.host}: bind: address already in use`;
  }
  return null;
}

/** Listeners follow the containers: one `docker:<name>` per published port of a running container; a stopped daemon stops them all. */
/** `up` overrides whether the daemon counts as running (its stop hook runs while the unit is still active). */
export function syncDockerListeners(m: Machine, up = !!m.s.services.docker?.active): void {
  const t = m.now();
  const rebuild = (): void => {
    m.s.listeners = m.s.listeners.filter((l) => !l.owner.startsWith('docker:'))
      .concat(m.s.docker.containers.filter((c) => c.status === 'running').flatMap((c) => c.ports.map((p) => ({ port: p.host, owner: `docker:${c.name}` }))));
  };
  for (const c of m.s.docker.containers) {
    if (!up && c.status === 'running') { c.status = 'exited'; c.exitCode = 0; c.finishedAt = t; c.halted = true; }
    if (c.status !== 'running') for (const p of c.ports) if (p.eph) p.host = 0;
  }
  rebuild();
  // a restart policy brings the container back when the daemon (or the machine) comes up; a port taken meanwhile keeps it down
  for (const c of m.s.docker.containers) {
    if (!(up && c.halted && c.status === 'exited')) continue;
    c.halted = false;
    if (c.restart !== 'always' && c.restart !== 'unless-stopped') continue;
    const err = claimPorts(m, c);
    if (err) { c.logs.push(`Error response from daemon: ${err}`); c.exitCode = 128; continue; }
    c.status = 'running'; c.startedAt = m.now(); c.finishedAt = undefined;
    rebuild();
  }
}

registerServiceHooks('docker', {
  unit: 'docker.service - Docker Application Container Engine',
  // stopping the daemon stops its containers; a restart policy brings them back when it starts again
  onStop: (m) => { for (const c of m.s.docker.containers) if (c.status === 'running') { c.status = 'exited'; c.exitCode = 0; c.finishedAt = m.now(); c.halted = true; } syncDockerListeners(m, false); },
  onStart: (m) => syncDockerListeners(m),
});

onReboot((m) => {
  for (const c of m.s.docker.containers) if (c.status === 'running') { c.status = 'exited'; c.exitCode = 255; c.finishedAt = m.now(); c.halted = true; }
  syncDockerListeners(m);
});

// ---------- option parsing ----------

/** What one docker subcommand accepts. Keys are flag names without dashes (`d`, `detach`); values name the canonical flag. */
export interface OptSpec {
  sub: string;
  bool?: Record<string, string>;
  value?: Record<string, string>;
  /** Real options with no effect here: the value (if `true`) is consumed and a `[lab]` note printed. */
  note?: Record<string, boolean>;
  /** Real options that would change the outcome: the command fails with a `[lab]` note, nothing is done. */
  fail?: Record<string, boolean>;
  /** Options may follow the first operand (`docker ps -a`, `docker build . -t x`); false for `run`/`exec`, where they belong to the command. */
  interspersed?: boolean;
}
export interface Opts { flags: Set<string>; values: Record<string, string[]>; rest: string[]; notes: string[] }
/** `error` is the daemon-style text (already without the `See ...` line), `lab` marks a `[lab]` note that fails the command. */
export type OptResult = Opts | { error: string; lab?: boolean };

export function parseOpts(argv: string[], spec: OptSpec): OptResult {
  const o: Opts = { flags: new Set(), values: {}, rest: [], notes: [] };
  const take = (name: string, dashes: string): { ok: true; takes: boolean; kind: 'bool' | 'value' | 'note' | 'fail'; canon: string } | { ok: false } => {
    if (spec.bool?.[name] !== undefined) return { ok: true, takes: false, kind: 'bool', canon: spec.bool[name] };
    if (spec.value?.[name] !== undefined) return { ok: true, takes: true, kind: 'value', canon: spec.value[name] };
    if (spec.note && name in spec.note) return { ok: true, takes: spec.note[name], kind: 'note', canon: name };
    if (spec.fail && name in spec.fail) return { ok: true, takes: spec.fail[name], kind: 'fail', canon: name };
    void dashes;
    return { ok: false };
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { o.rest.push(...argv.slice(i + 1)); break; }
    if (!a.startsWith('-') || a === '-') {
      o.rest.push(a);
      if (!spec.interspersed) { o.rest.push(...argv.slice(i + 1)); break; }
      continue;
    }
    const long = a.startsWith('--');
    const names: { name: string; val?: string; shortRest?: boolean }[] = [];
    if (long) { const eq = a.indexOf('='); names.push(eq < 0 ? { name: a.slice(2) } : { name: a.slice(2, eq), val: a.slice(eq + 1) }); }
    else for (let j = 1; j < a.length; j++) {
      const t = take(a[j], '-');
      if (t.ok && t.takes) { names.push({ name: a[j], val: a.slice(j + 1) || undefined, shortRest: true }); break; }
      names.push({ name: a[j] });
    }
    for (const n of names) {
      const t = take(n.name, long ? '--' : '-');
      if (!t.ok) return { error: long ? `unknown flag: --${n.name}` : `unknown shorthand flag: '${n.name}' in -${n.name}` };
      let val: string | undefined;
      if (t.takes) {
        val = n.val ?? argv[++i];
        if (val === undefined) return { error: long ? `flag needs an argument: --${n.name}` : `flag needs an argument: '${n.name}' in -${n.name}` };
      } else if (n.val !== undefined && long) return { error: `flag '--${n.name}' cannot have an argument` };
      const shown = long ? `--${n.name}` : `-${n.name}`;
      if (t.kind === 'fail') return { error: `[lab] option ${shown} is not simulated in this lab`, lab: true };
      if (t.kind === 'note') { o.notes.push(`option ${shown} is not simulated in this lab`); continue; }
      o.flags.add(t.canon);
      if (val !== undefined) (o.values[t.canon] ??= []).push(val);
    }
  }
  return o;
}

/** Prints the parse failure the way docker does (exit 125 for `run`, 1 for the rest); returns the exit code. */
export function optFailure(ctx: Ctx, sub: string, r: { error: string; lab?: boolean }, code = 1): number {
  if (r.lab) { ctx.note(r.error.slice(6)); return code; }
  ctx.err(`${r.error}\nSee 'docker ${sub} --help'.\n`);
  return code;
}
