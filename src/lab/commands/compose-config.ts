// docker compose: finding, parsing and checking the Compose file (Task 22). Pure reading: nothing here touches containers.
import { parseDocument } from 'yaml';
import type { Ctx } from '../types';
import { volumeSpec } from './docker-run';

export const FILE_NAMES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

export interface Service {
  name: string;
  image?: string;
  build?: { context: string; dockerfile?: string; args: string[] };
  ports: { host: number; container: number }[];
  env: Record<string, string>;
  dependsOn: string[];
  /** Volume specs as `docker run -v` writes them; named volumes already carry the project prefix. */
  volumes: string[];
  restart?: string;
  command?: string[];
  containerName?: string;
}
export interface Project {
  name: string;
  dir: string;
  file: string;
  services: Service[];
  /** Volumes and networks this project creates (`<project>_<name>`), and external ones it only uses. */
  volumes: string[];
  externalVolumes: string[];
  networks: string[];
  warnings: string[];
  notes: string[];
}
/** `lab` marks a `[lab]` note that fails the command; the other errors are compose's own text. */
export type LoadError = { error: string; lab?: boolean };

const SUPPORTED = ['image', 'build', 'ports', 'environment', 'env_file', 'depends_on', 'volumes', 'restart', 'command', 'container_name'];
/** Real service keys without effect in the lab: a note, the project still starts. */
const HARMLESS = [
  'labels', 'expose', 'hostname', 'domainname', 'stdin_open', 'tty', 'init', 'platform', 'pull_policy', 'working_dir',
  'user', 'mem_limit', 'cpus', 'logging', 'stop_grace_period', 'stop_signal', 'networks', 'deploy', 'read_only',
  'shm_size', 'mac_address', 'annotations',
];
/** Real service keys that would change what happens: the command fails with a note. */
const UNSIMULATED = [
  'entrypoint', 'profiles', 'healthcheck', 'links', 'external_links', 'network_mode', 'secrets', 'configs', 'extends',
  'tmpfs', 'devices', 'scale', 'dns', 'dns_search', 'extra_hosts', 'privileged', 'cap_add', 'cap_drop', 'security_opt',
  'sysctls', 'ulimits', 'ipc', 'pid', 'runtime', 'volumes_from', 'userns_mode', 'cgroup_parent', 'group_add',
  'depends_on_condition', 'develop', 'attach', 'post_start', 'pre_stop',
];

const bad = (error: string): LoadError => ({ error });
const lab = (error: string): LoadError => ({ error, lab: true });

/** Go's yaml.v3 wording for what the `yaml` package reports. */
function yamlError(code: string, line: number): string {
  if (code === 'DUPLICATE_KEY') return `yaml: unmarshal errors:\n  line ${line}: mapping key already defined`;
  const what = code === 'BLOCK_AS_IMPLICIT_KEY' || code === 'MULTILINE_IMPLICIT_KEY' ? 'mapping values are not allowed in this context'
    : code === 'TAB_AS_INDENT' ? 'found character that cannot start any token'
    : code === 'MISSING_CHAR' ? "did not find expected ',' or ']'"
    : 'did not find expected key';
  return `yaml: line ${line}: ${what}`;
}

/** `KEY=value` lines of an env file (`.env`, `env_file:`): comments and blanks skipped, one pair of quotes stripped. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const l = raw.trim();
    if (!l || l.startsWith('#')) continue;
    const i = l.indexOf('=');
    if (i < 1) continue;
    const v = l.slice(i + 1).trim();
    out[l.slice(0, i).trim().replace(/^export\s+/, '')] = /^(["']).*\1$/.test(v) ? v.slice(1, -1) : v;
  }
  return out;
}

/** Splits a `command:` string the way a shell would for plain words and quotes. */
function splitWords(text: string): string[] {
  return [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((x) => x[1] ?? x[2] ?? x[3]);
}

/** `${VAR}`, `$VAR`, `${VAR:-d}`, `${VAR-d}`, `${VAR:?msg}`, `$$`. Unset variables become empty with a warning, as compose does. */
function interpolate(text: string, vars: Record<string, string>, warn: (s: string) => void): string | LoadError {
  let err: LoadError | null = null;
  const out = text.replace(/\$(?:\$|([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?:(:?[-?])([^}]*))?\})/g, (all, bare: string | undefined, name: string | undefined, op: string | undefined, arg: string | undefined) => {
    if (all === '$$') return '$';
    const key = (bare ?? name)!;
    const v = vars[key];
    const empty = v === undefined || (op?.startsWith(':') && v === '');
    if (op?.endsWith('-')) return empty ? arg ?? '' : v;
    if (op?.endsWith('?')) {
      if (empty) err ??= bad(`required variable ${key} is missing a value: ${arg}`);
      return v ?? '';
    }
    if (v === undefined) { warn(`The "${key}" variable is not set. Defaulting to a blank string.`); return ''; }
    return v;
  });
  return err ?? out;
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The project directory name the way compose normalises it for names. */
export const projectName = (dir: string): string => dir.split('/').filter(Boolean).pop()?.toLowerCase().replace(/[^a-z0-9_-]/g, '') ?? '';

export interface LoadOpts { files: string[]; project?: string }

export function loadProject(ctx: Ctx, o: LoadOpts): Project | LoadError {
  const m = ctx.m;
  let file: string | null = null;
  if (o.files.length) {
    file = m.fs.resolve(ctx.cwd, o.files[0]);
    if (!m.fs.exists(file)) return bad(`open ${file}: no such file or directory`);
  } else {
    // compose looks upward from the working directory
    for (let d = ctx.cwd; file === null; d = d.replace(/\/[^/]*$/, '') || '/') {
      const hit = FILE_NAMES.find((n) => m.fs.exists(`${d === '/' ? '' : d}/${n}`));
      if (hit) file = `${d === '/' ? '' : d}/${hit}`;
      else if (d === '/') break;
    }
    if (file === null) return bad('no configuration file provided: not found');
  }
  const dir = file.replace(/\/[^/]*$/, '') || '/';
  let text: string;
  try { text = m.fs.readFile(file, ctx.cred); } catch { return bad(`open ${file}: permission denied`); }
  if (o.files.length > 1) return lab('only one -f file is supported in this lab');
  const doc = parseDocument(text);
  if (doc.errors.length) return bad(yamlError(doc.errors[0].code, doc.errors[0].linePos?.[0].line ?? 1));
  const raw: unknown = doc.toJS();
  if (raw === null || raw === undefined) return bad('empty compose file');
  if (!isMap(raw)) return bad(`yaml: unmarshal errors:\n  line 1: cannot unmarshal !!${typeof raw === 'string' ? 'str' : 'seq'} into map[string]interface {}`);

  const warnings: string[] = [];
  const notes: string[] = [];
  let dotenv: Record<string, string> = {};
  try { dotenv = parseEnvFile(m.fs.readFile(`${dir}/.env`, ctx.cred)); } catch { /* no .env */ }
  const vars = { ...dotenv, ...ctx.env };
  const seen = new Set<string>();
  const warn = (s: string): void => { if (!seen.has(s)) { seen.add(s); warnings.push(s); } };
  let failed: LoadError | null = null;
  const subst = (v: unknown): unknown => {
    if (typeof v === 'string') { const r = interpolate(v, vars, warn); if (typeof r !== 'string') { failed ??= r; return v; } return r; }
    if (Array.isArray(v)) return v.map(subst);
    if (isMap(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x)]));
    return v;
  };
  const top = subst(raw) as Record<string, unknown>;
  if (failed) return failed;

  if ('version' in top) warnings.push(`${file}: \`version\` is obsolete`);
  for (const k of Object.keys(top)) {
    if (['services', 'volumes', 'networks', 'name', 'version'].includes(k) || k.startsWith('x-')) continue;
    if (k === 'configs' || k === 'secrets' || k === 'include') return lab(`top-level ${k} is not simulated in this lab`);
    return bad(`validating ${file}: additional properties '${k}' not allowed`);
  }
  const name = o.project ?? (typeof top.name === 'string' ? top.name : projectName(dir));
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(name)) return bad(`invalid project name "${name}": must consist only of lowercase alphanumeric characters, hyphens, and underscores as well as start with a letter or number`);
  if (!isMap(top.services) || !Object.keys(top.services).length) return bad(top.services === undefined ? 'no service selected' : 'services must be a mapping');

  const volumes: string[] = [];
  const externalVolumes: string[] = [];
  const volMap: Record<string, string> = {};
  for (const [vn, def] of Object.entries(isMap(top.volumes) ? top.volumes : {})) {
    const d = isMap(def) ? def : {};
    const extra = Object.keys(d).find((k) => !['driver', 'name', 'external'].includes(k) && !k.startsWith('x-'));
    if (extra || (d.driver !== undefined && d.driver !== 'local')) return lab(`volume option ${extra ?? 'driver'} is not simulated in this lab`);
    const real = typeof d.name === 'string' ? d.name : d.external ? vn : `${name}_${vn}`;
    volMap[vn] = real;
    (d.external ? externalVolumes : volumes).push(real);
  }
  const networks = [`${name}_default`];
  for (const [nn, def] of Object.entries(isMap(top.networks) ? top.networks : {})) {
    const d = isMap(def) ? def : {};
    if (d.external) continue;
    if (Object.keys(d).some((k) => k !== 'name' && k !== 'driver' && !k.startsWith('x-')) || (d.driver !== undefined && d.driver !== 'bridge')) return lab(`network ${nn} options are not simulated in this lab`);
    networks.push(typeof d.name === 'string' ? d.name : `${name}_${nn}`);
  }

  const services: Service[] = [];
  for (const [sn, def] of Object.entries(top.services)) {
    if (!isMap(def)) return bad(`yaml: unmarshal errors:\n  services.${sn} must be a mapping`);
    const s = loadService(ctx, { file, dir, name, sn, def, volMap, notes });
    if ('error' in s) return s;
    services.push(s);
  }
  for (const s of services) {
    for (const d of s.dependsOn) if (!services.some((x) => x.name === d)) return bad(`service "${s.name}" depends on undefined service "${d}": invalid compose project`);
  }
  const cycle = findCycle(services);
  if (cycle) return bad(`dependency cycle detected: ${cycle.join(' -> ')}`);
  return { name, dir, file, services, volumes, externalVolumes, networks, warnings, notes };
}

function findCycle(services: Service[]): string[] | null {
  const by = new Map(services.map((s) => [s.name, s]));
  const walk = (n: string, path: string[]): string[] | null => {
    if (path.includes(n)) return [...path.slice(path.indexOf(n)), n];
    for (const d of by.get(n)!.dependsOn) { const c = walk(d, [...path, n]); if (c) return c; }
    return null;
  };
  for (const s of services) { const c = walk(s.name, []); if (c) return c; }
  return null;
}

interface SvcIn { file: string; dir: string; name: string; sn: string; def: Record<string, unknown>; volMap: Record<string, string>; notes: string[] }

/** Environment values as compose passes them: a map or `KEY=value` / bare `KEY` entries (bare takes the shell's value). */
function envOf(ctx: Ctx, v: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const set = (k: string, val: unknown): void => {
    if (val === null || val === undefined) { if (ctx.env[k] !== undefined) out[k] = ctx.env[k]; } else out[k] = String(val);
  };
  if (Array.isArray(v)) for (const e of v) { const s = String(e); const i = s.indexOf('='); if (i < 0) set(s, null); else out[s.slice(0, i)] = s.slice(i + 1); }
  else if (isMap(v)) for (const [k, val] of Object.entries(v)) set(k, val);
  return out;
}

/** `host: 0` means "pick a free port when the container is created" (`ports: ["80"]`). */
function portOf(sn: string, p: unknown): { host: number; container: number } | LoadError {
  const unsupported = (what: string): LoadError => lab(`services.${sn}.ports: ${what} is not simulated in this lab`);
  if (isMap(p)) {
    if (p.protocol !== undefined && p.protocol !== 'tcp') return unsupported('udp');
    if (p.host_ip !== undefined) return unsupported('a host address');
    const t = Number(p.target);
    if (!Number.isInteger(t) || t < 1 || t > 65535) return bad(`services.${sn}.ports.target must be a valid port`);
    return { host: p.published === undefined ? 0 : Number(p.published), container: t };
  }
  const text = String(p);
  if (/\/(?!tcp$)\w+$/.test(text)) return unsupported('udp');
  const parts = text.replace(/\/tcp$/, '').split(':');
  if (parts.length > 2 || parts.some((x) => x.includes('-'))) return unsupported(`publishing '${text}' (ranges, addresses)`);
  if (parts.some((x) => !/^\d+$/.test(x))) return bad(`services.${sn}.ports: invalid containerPort: ${parts.find((x) => !/^\d+$/.test(x))}`);
  const nums = parts.map(Number);
  if (nums.some((n) => n > 65535 || n < 1)) return bad(`invalid port specification: "${text}"`);
  return nums.length === 1 ? { host: 0, container: nums[0] } : { host: nums[0], container: nums[1] };
}

function loadService(ctx: Ctx, i: SvcIn): Service | LoadError {
  const { sn, def, file, dir } = i;
  for (const k of Object.keys(def)) {
    if (SUPPORTED.includes(k) || k.startsWith('x-')) continue;
    if (HARMLESS.includes(k)) { i.notes.push(`services.${sn}.${k} is not simulated in this lab`); continue; }
    if (UNSIMULATED.includes(k)) return lab(`services.${sn}.${k} is not simulated in this lab`);
    return bad(`validating ${file}: services.${sn} additional properties '${k}' not allowed`);
  }
  const s: Service = { name: sn, ports: [], env: {}, dependsOn: [], volumes: [] };
  if (def.image !== undefined) s.image = String(def.image);
  if (def.build !== undefined) {
    const b = def.build;
    if (isMap(b)) {
      const extra = Object.keys(b).find((k) => !['context', 'dockerfile', 'args'].includes(k));
      if (extra) return lab(`services.${sn}.build.${extra} is not simulated in this lab`);
    }
    const context = typeof b === 'string' ? b : isMap(b) && typeof b.context === 'string' ? b.context : '.';
    const args = isMap(b) && b.args !== undefined ? Object.entries(envOf(ctx, b.args)).map(([k, v]) => `${k}=${v}`) : [];
    s.build = { context: ctx.m.fs.resolve(dir, context), dockerfile: isMap(b) && typeof b.dockerfile === 'string' ? b.dockerfile : undefined, args };
  }
  if (!s.image && !s.build) return bad(`service "${sn}" has neither an image nor a build context specified: invalid compose project`);
  if (def.container_name !== undefined) s.containerName = String(def.container_name);
  if (def.restart !== undefined) {
    s.restart = String(def.restart);
    if (!/^(?:no|always|unless-stopped|on-failure(?::\d+)?)$/.test(s.restart)) return bad(`services.${sn}.restart: invalid restart policy: ${s.restart}`);
  }
  if (def.command !== undefined) s.command = Array.isArray(def.command) ? def.command.map(String) : splitWords(String(def.command));
  const ports = (def.ports ?? []) as unknown[];
  if (!Array.isArray(ports)) return bad(`services.${sn}.ports must be a list`);
  for (const p of ports) {
    const r = portOf(sn, p);
    if ('error' in r) return r;
    s.ports.push(r);
  }
  for (const f of ([] as unknown[]).concat(def.env_file ?? [])) {
    if (!(typeof f === 'string')) return lab(`services.${sn}.env_file options are not simulated in this lab`);
    const path = ctx.m.fs.resolve(dir, f);
    let t: string;
    try { t = ctx.m.fs.readFile(path, ctx.cred); } catch { return bad(`env file ${path} not found: stat ${path}: no such file or directory`); }
    Object.assign(s.env, parseEnvFile(t));
  }
  Object.assign(s.env, envOf(ctx, def.environment));
  const dep = def.depends_on;
  if (Array.isArray(dep)) s.dependsOn = dep.map(String);
  else if (isMap(dep)) {
    for (const [d, cfg] of Object.entries(dep)) {
      const cond = isMap(cfg) ? cfg.condition : undefined;
      if (cond !== undefined && cond !== 'service_started') return lab(`services.${sn}.depends_on.${d}.condition ${String(cond)} is not simulated in this lab`);
      s.dependsOn.push(d);
    }
  }
  for (const v of (def.volumes ?? []) as unknown[]) {
    const spec = typeof v === 'string' ? v : isMap(v) && typeof v.target === 'string' && typeof v.source === 'string' && v.type !== 'tmpfs' ? `${v.source}:${v.target}${v.read_only ? ':ro' : ''}` : null;
    if (spec === null) return lab(`services.${sn}.volumes: this volume syntax is not simulated in this lab`);
    const [src, ...rest] = spec.split(':');
    const isName = rest.length > 0 && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(src);
    if (isName && !(src in i.volMap)) return bad(`service "${sn}" refers to undefined volume ${src}: invalid compose project`);
    const r = volumeSpec(ctx.m, dir, isName ? [i.volMap[src], ...rest].join(':') : spec);
    if ('error' in r) return bad(r.error);
    s.volumes.push(r.vol);
  }
  return s;
}
