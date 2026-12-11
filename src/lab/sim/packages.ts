// Package state: install/remove packages in the simulated machine, dependency resolution,
// the pending-upgrade list, and the pseudo-sources (NodeSource, get.docker.com).
// The apt command (commands/apt.ts) prints the output; this module changes the machine.
import type { Cred } from '../types';
import type { Machine } from '../core/machine';
import { PREINSTALLED } from '../core/preinstalled';
import { seedBins } from '../core/bins';
import { addGroup, addToGroup, addUser, getUser, listGroups } from '../core/users';
import { addAvailability, binsFor, register, setHintProvider } from '../shell/registry';
import { CATALOG } from './catalog';
import type { Pkg } from './catalog';

export { CATALOG } from './catalog';
export type { Pkg } from './catalog';

const ROOT: Cred = { uid: 0, gid: 0, groups: [0] };

// ---------- sizes ----------

/** apt's SizeToStr: 1000-based, `43.4 kB`, `552 kB`, `1,596 kB`, `39.0 MB`. */
export function humanSize(bytes: number): string {
  let v = bytes;
  const units = ['', 'k', 'M', 'G', 'T'];
  let i = 0;
  for (;;) {
    if (v < 100 && i !== 0) return `${v.toFixed(1)} ${units[i]}B`;
    if (v < 10000 || i === units.length - 1) return `${Math.round(v).toLocaleString('en-US')} ${units[i]}B`.replace('  ', ' ');
    v /= 1000;
    i++;
  }
}

/** `1,573 kB` → bytes. */
export function parseSize(s: string): number {
  const m = /^([\d,.]+)\s*(B|kB|MB|GB)$/.exec(s.trim());
  if (!m) return 0;
  const n = Number(m[1].replace(/,/g, ''));
  return Math.round(n * { B: 1, kB: 1e3, MB: 1e6, GB: 1e9 }[m[2] as 'B' | 'kB' | 'MB' | 'GB']);
}

// ---------- hooks ----------

/** A hook may return text that apt prints after the package's `Setting up` line (e.g. a failed service start). */
export type PackageHook = (m: Machine, name: string) => string | void;
const installedHooks: PackageHook[] = [];
const removedHooks: PackageHook[] = [];
/** Task 10/11 run validations here (nginx start validates its config). */
export function onPackageInstalled(fn: PackageHook): void { installedHooks.push(fn); }
export function onPackageRemoved(fn: PackageHook): void { removedHooks.push(fn); }

// ---------- repository view ----------

const NODESOURCE_LIST = '/etc/apt/sources.list.d/nodesource.sources';
const NODE_VERSIONS: Record<number, string> = { 18: '18.20.5', 20: '20.18.1', 22: '22.12.0', 23: '23.3.0', 24: '24.0.0' };

/** Major version of the configured NodeSource repo, or null. */
export function nodesourceMajor(m: Machine): number | null {
  try {
    const t = m.fs.readFile(NODESOURCE_LIST, ROOT);
    const x = /node_(\d+)\.x/.exec(t);
    return x ? Number(x[1]) : null;
  } catch { return null; }
}

/** What a package provides in addition to its own files: docker-ce stands in for docker.io, and so on. */
function provides(m: Machine, name: string): string[] {
  if (name === 'docker-ce') return ['docker.io'];
  if (name === 'containerd.io') return ['containerd', 'runc'];
  if (name === 'nodejs') return /nodesource/.test(m.s.packages.nodejs ?? '') ? ['npm'] : [];
  return [];
}

export function isInstalled(m: Machine, name: string): boolean { return name in m.s.packages; }

/** Dependencies of a package. NodeSource's nodejs bundles its runtime, npm and docs, so it depends on nothing. */
export function depsOf(m: Machine, name: string): string[] {
  if (name === 'nodejs' && nodesourceMajor(m) !== null) return [];
  return CATALOG[name]?.deps ?? [];
}

export function suggestsOf(m: Machine, name: string): string[] {
  if (name === 'nodejs' && nodesourceMajor(m) !== null) return [];
  return CATALOG[name]?.suggests ?? [];
}

/** Whether the package can be installed right now (it exists, and its third-party repo is configured). */
export function inRepo(m: Machine, name: string): boolean {
  const p = CATALOG[name];
  if (!p) return name in PREINSTALLED;
  return !p.requires || m.fs.exists(p.requires);
}

function nodeVersion(major: number): string { return `${NODE_VERSIONS[major] ?? `${major}.0.0`}-1nodesource1`; }

/** Version `apt install` would install (the candidate), or null if unknown. */
export function candidateVersion(m: Machine, name: string): string | null {
  const installed = m.s.packages[name];
  if (installed !== undefined && name in PREINSTALLED) {
    const up = staticUpgrades(m).find((u) => u.name === name);
    return up ? up.to : installed;
  }
  if (name === 'nodejs') {
    const major = nodesourceMajor(m);
    if (major !== null) return nodeVersion(major);
  }
  return CATALOG[name]?.version ?? installed ?? PREINSTALLED[name] ?? null;
}

export function archOf(name: string): string { return CATALOG[name]?.arch ?? 'amd64'; }
export function poolOf(m: Machine, name: string): string {
  if (name === 'nodejs' && nodesourceMajor(m) !== null) return 'nodistro/main';
  return CATALOG[name]?.pool ?? (name in PREINSTALLED ? 'noble/main' : 'noble/main');
}
export function sourceOf(m: Machine, name: string): string {
  const pool = poolOf(m, name);
  const major = name === 'nodejs' ? nodesourceMajor(m) : null;
  if (major !== null) return `https://deb.nodesource.com/node_${major}.x`;
  if (CATALOG[name]?.requires?.endsWith('docker.list')) return 'https://download.docker.com/linux/ubuntu';
  return pool.includes('security') ? 'http://security.ubuntu.com/ubuntu' : 'http://archive.ubuntu.com/ubuntu';
}

/** Download size in bytes. */
export function downloadSize(m: Machine, name: string): number {
  const p = CATALOG[name];
  if (name === 'nodejs' && nodesourceMajor(m) !== null) return 31_900_000;
  return p?.dl ? parseSize(p.dl) : name in PREINSTALLED ? 150_000 : 0;
}
export function downloadSizeStr(m: Machine, name: string): string { return humanSize(downloadSize(m, name)); }
export function installedSize(m: Machine, name: string): number {
  if (name === 'nodejs' && nodesourceMajor(m) !== null) return 198_000_000;
  return CATALOG[name] ? parseSize(CATALOG[name].size) : name in PREINSTALLED ? 500_000 : 0;
}

// ---------- pending upgrades ----------

export interface Upgrade { name: string; from: string; to: string; pool: string; arch: string; dl: string }

type Row = [string, string, string, string, string?];
// name, installed version, new version, download size, pool
const UPGRADE_ROWS: Row[] = [
  ['libc6', '2.39-0ubuntu8.3', '2.39-0ubuntu8.4', '2,849 kB'],
  ['libc-bin', '2.39-0ubuntu8.3', '2.39-0ubuntu8.4', '682 kB'],
  ['libc-dev-bin', '2.39-0ubuntu8.3', '2.39-0ubuntu8.4', '20.4 kB'],
  ['openssh-server', '1:9.6p1-3ubuntu13', '1:9.6p1-3ubuntu13.5', '510 kB'],
  ['openssh-client', '1:9.6p1-3ubuntu13', '1:9.6p1-3ubuntu13.5', '906 kB'],
  ['openssh-sftp-server', '1:9.6p1-3ubuntu13', '1:9.6p1-3ubuntu13.5', '37.3 kB'],
  ['systemd', '255.4-1ubuntu8', '255.4-1ubuntu8.4', '3,475 kB'],
  ['systemd-sysv', '255.4-1ubuntu8', '255.4-1ubuntu8.4', '11.9 kB'],
  ['systemd-resolved', '255.4-1ubuntu8', '255.4-1ubuntu8.4', '296 kB'],
  ['systemd-timesyncd', '255.4-1ubuntu8', '255.4-1ubuntu8.4', '35.3 kB'],
  ['libsystemd0', '255.4-1ubuntu8', '255.4-1ubuntu8.4', '434 kB'],
  ['libsystemd-shared', '255.4-1ubuntu8', '255.4-1ubuntu8.4', '2,076 kB'],
  ['libnss-systemd', '255.4-1ubuntu8', '255.4-1ubuntu8.4', '159 kB'],
  ['libpam-systemd', '255.4-1ubuntu8', '255.4-1ubuntu8.4', '235 kB'],
  ['udev', '255.4-1ubuntu8', '255.4-1ubuntu8.4', '1,873 kB'],
  ['libudev1', '255.4-1ubuntu8', '255.4-1ubuntu8.4', '177 kB'],
  ['libssl3t64', '3.0.13-0ubuntu3.1', '3.0.13-0ubuntu3.4', '1,943 kB'],
  ['openssl', '3.0.13-0ubuntu3.1', '3.0.13-0ubuntu3.4', '1,003 kB'],
  ['python3.12', '3.12.3-1', '3.12.3-1ubuntu0.3', '651 kB'],
  ['python3.12-minimal', '3.12.3-1', '3.12.3-1ubuntu0.3', '2,342 kB'],
  ['libpython3.12-minimal', '3.12.3-1', '3.12.3-1ubuntu0.3', '835 kB'],
  ['libpython3.12-stdlib', '3.12.3-1', '3.12.3-1ubuntu0.3', '2,068 kB'],
  ['tzdata', '2024a-3ubuntu1.1', '2024b-0ubuntu0.24.04.1', '276 kB'],
  ['apparmor', '4.0.1really4.0.1-0ubuntu0.24.04.2', '4.0.1really4.0.1-0ubuntu0.24.04.3', '632 kB'],
  ['libapparmor1', '4.0.1really4.0.1-0ubuntu0.24.04.2', '4.0.1really4.0.1-0ubuntu0.24.04.3', '50.6 kB'],
  ['cloud-init', '24.1.3-0ubuntu3.1', '24.3.1-0ubuntu0~24.04.2', '1,424 kB'],
  ['snapd', '2.62+24.04', '2.63.1+24.04ubuntu0.1', '27.5 MB'],
  ['libgnutls30t64', '3.8.3-1.1ubuntu3.1', '3.8.3-1.1ubuntu3.2', '1,004 kB'],
  ['libpam0g', '1.5.3-5ubuntu5', '1.5.3-5ubuntu5.1', '67.1 kB'],
  ['libpam-modules', '1.5.3-5ubuntu5', '1.5.3-5ubuntu5.1', '280 kB'],
  ['libpam-modules-bin', '1.5.3-5ubuntu5', '1.5.3-5ubuntu5.1', '52.8 kB'],
  ['libpam-runtime', '1.5.3-5ubuntu5', '1.5.3-5ubuntu5.1', '41.2 kB'],
  ['gcc-14-base', '14-20240412-0ubuntu1', '14.2.0-4ubuntu2~24.04', '50.3 kB'],
  ['libexpat1', '2.6.1-2build1', '2.6.1-2ubuntu0.1', '88.3 kB'],
  ['ubuntu-pro-client', '33.3~24.04', '34~24.04', '236 kB'],
  ['ubuntu-pro-client-l10n', '33.3~24.04', '34~24.04', '23.5 kB'],
  ['linux-firmware', '20240318.git3b128b60-0ubuntu2.1', '20240318.git3b128b60-0ubuntu2.6', '33.7 MB', 'noble-updates/main'],
];

const ARCH_ALL = new Set(['ubuntu-pro-client', 'ubuntu-pro-client-l10n', 'cloud-init', 'tzdata', 'linux-firmware']);

function mkUpgrade(r: Row): Upgrade {
  return { name: r[0], from: r[1], to: r[2], dl: r[3], pool: r[4] ?? 'noble-updates/main', arch: ARCH_ALL.has(r[0]) ? 'all' : 'amd64' };
}

/** The 37 updates a fresh server has waiting, until `apt upgrade` runs. */
function staticUpgrades(m: Machine): Upgrade[] {
  if (m.s.upgraded) return [];
  return UPGRADE_ROWS.map(mkUpgrade).map((u) => (u.name in m.s.packages ? { ...u, from: m.s.packages[u.name] } : u));
}

/** Everything `apt upgrade` would upgrade now. */
export function upgradeList(m: Machine): Upgrade[] {
  const out = staticUpgrades(m);
  for (const [name, ver] of Object.entries(m.s.packages)) {
    if (name in PREINSTALLED || !CATALOG[name]) continue;
    const to = candidateVersion(m, name);
    if (to && to !== ver) out.push({ name, from: ver, to, pool: poolOf(m, name), arch: archOf(name), dl: downloadSizeStr(m, name) });
  }
  return out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Upgrade one package: the installed version moves to the new one. */
export function upgradeOne(m: Machine, u: Upgrade): void {
  if (u.name in m.s.packages) m.s.packages[u.name] = u.to;
  if (CATALOG[u.name]) refreshBins(m, u.name);
}

/** Mark the system as fully upgraded (the static update list is done). */
export function markUpgraded(m: Machine): void { m.s.upgraded = true; }

// ---------- automatic / manual marks (apt's extended_states file) ----------

const EXT_STATES = '/var/lib/apt/extended_states';

export function autoInstalled(m: Machine): Set<string> {
  let t = '';
  try { t = m.fs.readFile(EXT_STATES, ROOT); } catch { return new Set(); }
  const out = new Set<string>();
  for (const block of t.split('\n\n')) {
    const name = /^Package: (.+)$/m.exec(block)?.[1];
    if (name && /^Auto-Installed: 1$/m.test(block)) out.add(name);
  }
  return out;
}

function writeAuto(m: Machine, set: Set<string>): void {
  const body = [...set].sort().map((n) => `Package: ${n}\nArchitecture: ${archOf(n) === 'all' ? 'all' : 'amd64'}\nAuto-Installed: 1\n`).join('\n');
  m.fs.mkdir('/var/lib/apt', ROOT, { parents: true });
  m.fs.writeFile(EXT_STATES, body, ROOT, { mode: 0o644 });
}

// ---------- dependency resolution ----------

/** New packages needed to install `names`, dependencies first. Unknown names are skipped. */
export function installOrder(m: Machine, names: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const visit = (n: string) => {
    if (seen.has(n)) return;
    seen.add(n);
    const p = CATALOG[n];
    if (!p && !(n in PREINSTALLED)) return;
    for (const d of depsOf(m, n)) visit(d);
    if (!isInstalled(m, n)) out.push(n);
  };
  names.forEach(visit);
  return out;
}

/** Ubuntu packages the NodeSource nodejs replaces (it bundles its own libnode, npm and docs). */
export function replacedByNodesource(m: Machine): string[] {
  return Object.keys(m.s.packages).filter((n) => n === 'libnode109' || n === 'nodejs-doc' || n === 'npm' || (n.startsWith('node-') && !!CATALOG[n])).sort();
}

/** Installed packages that (transitively) depend on `name`, dependents first. */
export function dependentsOf(m: Machine, names: string[]): string[] {
  const out: string[] = [];
  const all = new Set(names);
  let grew = true;
  while (grew) {
    grew = false;
    for (const n of Object.keys(m.s.packages)) {
      if (all.has(n)) continue;
      if (depsOf(m, n).some((d) => all.has(d))) { all.add(n); out.push(n); grew = true; }
    }
  }
  return out;
}

/** Automatically installed packages nothing manual needs any more. */
export function autoremovable(m: Machine, ignoring: string[] = []): string[] {
  const auto = autoInstalled(m);
  const gone = new Set(ignoring);
  const needed = new Set<string>();
  const need = (n: string) => {
    if (needed.has(n) || gone.has(n)) return;
    needed.add(n);
    for (const d of depsOf(m, n)) need(d);
  };
  for (const n of Object.keys(m.s.packages)) if (!auto.has(n)) need(n);
  return [...auto].filter((n) => isInstalled(m, n) && !needed.has(n) && !gone.has(n)).sort();
}

/** Packages apt refuses to remove. */
export const ESSENTIAL = new Set([
  'bash', 'dash', 'coreutils', 'dpkg', 'grep', 'sed', 'tar', 'gzip', 'findutils', 'login', 'util-linux', 'base-files', 'debianutils',
  'diffutils', 'hostname', 'ncurses-bin', 'perl-base', 'sysvinit-utils', 'init-system-helpers', 'libc-bin', 'mawk',
]);

// ---------- file layout ----------

const unitName = (svc: string): string => (svc.includes('.') ? svc : `${svc}.service`);
const wantsDir = (unit: string): string => (unit.endsWith('.timer') ? 'timers.target.wants' : 'multi-user.target.wants');

/** Extra links and units a service ships: [link path, target unit]. */
function aliasesOf(svc: string): { link: string; unit: string }[] {
  if (svc === 'docker') return [{ link: '/etc/systemd/system/sockets.target.wants/docker.socket', unit: 'docker.socket' }];
  if (svc === 'redis-server') return [{ link: '/etc/systemd/system/redis.service', unit: 'redis-server.service' }];
  return [];
}

/** `Created symlink …` lines apt prints when a package's services are enabled. */
export function serviceLinkLines(name: string): string[] {
  const out: string[] = [];
  for (const s of CATALOG[name]?.services ?? []) {
    const u = unitName(s);
    out.push(`Created symlink /etc/systemd/system/${wantsDir(u)}/${u} → /usr/lib/systemd/system/${u}.`);
    for (const a of aliasesOf(s)) out.push(`Created symlink ${a.link} → /usr/lib/systemd/system/${a.unit}.`);
  }
  return out;
}

function rmTree(m: Machine, path: string): void {
  let node;
  try { node = m.fs.lstat(path); } catch { return; }
  if (node.kind === 'dir') {
    for (const n of Object.keys(node.children)) rmTree(m, `${path}/${n}`);
    try { m.fs.rmdir(path, ROOT); } catch { /* not empty or gone */ }
  } else {
    try { m.fs.unlink(path, ROOT); } catch { /* gone */ }
  }
}

function binPaths(name: string): string[] {
  return (CATALOG[name]?.bins ?? []).map((b) => (b.startsWith('/') ? b : `/usr/bin/${b}`));
}

/** Create the registry's command files for the package, and for what it stands in for. */
function refreshBins(m: Machine, name: string): void {
  for (const pkg of [name, ...provides(m, name)]) seedBins(m, binsFor(pkg));
}

function layFiles(m: Machine, name: string, p: Pkg): void {
  for (const d of p.dirs ?? []) m.fs.mkdir(d, ROOT, { parents: true, mode: 0o755 });
  for (const [path, f] of Object.entries(p.files ?? {})) {
    m.fs.mkdir(path.slice(0, path.lastIndexOf('/')) || '/', ROOT, { parents: true, mode: 0o755 });
    if (path.startsWith('/etc/') && m.fs.exists(path)) continue; // conffiles the student edited stay
    try { m.fs.lstat(path); continue; } catch { /* free */ }
    if (f.link !== undefined) m.fs.symlink(f.link, path, ROOT);
    else m.fs.writeFile(path, f.data, ROOT, { mode: f.mode ?? 0o644 });
  }
  for (const s of p.services ?? []) {
    const u = unitName(s);
    const unit = `/usr/lib/systemd/system/${u}`;
    if (!m.fs.exists(unit)) {
      const bin = binPaths(name)[0] ?? `/usr/sbin/${s}`;
      m.fs.mkdir('/usr/lib/systemd/system', ROOT, { parents: true });
      m.fs.writeFile(unit, `[Unit]\nDescription=${p.desc ?? s}\nAfter=network.target\n\n[Service]\nExecStart=${bin}\n\n[Install]\nWantedBy=multi-user.target\n`, ROOT, { mode: 0o644 });
    }
    const dir = `/etc/systemd/system/${wantsDir(u)}`;
    m.fs.mkdir(dir, ROOT, { parents: true, mode: 0o755 });
    if (!m.fs.exists(`${dir}/${u}`)) { try { m.fs.symlink(unit, `${dir}/${u}`, ROOT); } catch { /* exists */ } }
    for (const a of aliasesOf(s)) {
      const target = `/usr/lib/systemd/system/${a.unit}`;
      if (!m.fs.exists(target)) m.fs.writeFile(target, `[Unit]\nDescription=${p.desc ?? s} (${a.unit.split('.').pop()})\n\n[Install]\nWantedBy=sockets.target\n`, ROOT, { mode: 0o644 });
      m.fs.mkdir(a.link.slice(0, a.link.lastIndexOf('/')), ROOT, { parents: true });
      if (!m.fs.exists(a.link)) { try { m.fs.symlink(target, a.link, ROOT); } catch { /* exists */ } }
    }
  }
}

function makeAccounts(m: Machine, p: Pkg): void {
  for (const g of p.groups ?? []) if (!listGroups(m.fs).some((x) => x.name === g)) addGroup(m.fs, g, { system: true });
  for (const u of p.users ?? []) {
    if (!getUser(m.fs, u.name)) addUser(m.fs, { name: u.name, home: u.home, createHome: false, shell: u.shell ?? '/usr/sbin/nologin', system: true, gecos: u.name === 'postgres' ? 'PostgreSQL administrator,,,' : '' });
    for (const g of u.groups ?? []) addToGroup(m.fs, u.name, g);
  }
}

// ---------- install / remove ----------

/** Install one package right now: accounts, files, commands, services; returns text for apt to print. */
export function installOne(m: Machine, name: string, o: { auto?: boolean } = {}): string[] {
  const p = CATALOG[name];
  if (!p) {
    if (!(name in PREINSTALLED)) return [];
    m.s.packages[name] = PREINSTALLED[name];
    refreshBins(m, name);
    return [];
  }
  const version = candidateVersion(m, name) ?? p.version;
  makeAccounts(m, p);
  layFiles(m, name, p);
  m.s.packages[name] = version;
  refreshBins(m, name);
  p.postInstall?.(m);
  const now = m.now();
  for (const s of p.services ?? []) m.s.services[s] = { active: true, enabled: true, startedAt: now };
  const auto = autoInstalled(m);
  if (o.auto) auto.add(name); else auto.delete(name);
  writeAuto(m, auto);
  const msgs: string[] = [];
  for (const h of installedHooks) { const r = h(m, name); if (r) msgs.push(r); }
  return msgs;
}

/** Install `name` and its dependencies (the dependencies are marked automatic). */
export function installWithDeps(m: Machine, name: string): void {
  if (!CATALOG[name]) throw new Error(`unknown package '${name}'`);
  // get.docker.com's docker-ce replaces Ubuntu's docker.io
  if (name === 'docker-ce' && isInstalled(m, 'docker.io')) uninstall(m, 'docker.io', false);
  for (const n of installOrder(m, [name])) installOne(m, n, { auto: n !== name });
  if (isInstalled(m, name)) {
    const auto = autoInstalled(m);
    if (auto.delete(name)) writeAuto(m, auto);
  }
}

/** Remove packages (and what depends on them). `purge` deletes configuration files too. */
export function uninstall(m: Machine, name: string, purge: boolean): string[] {
  const msgs: string[] = [];
  const p = CATALOG[name];
  for (const dep of dependentsOf(m, [name]).reverse()) msgs.push(...uninstall(m, dep, purge));
  if (isInstalled(m, name)) {
    for (const s of p?.services ?? []) {
      delete m.s.services[s];
      const u = unitName(s);
      for (const f of [`/etc/systemd/system/${wantsDir(u)}/${u}`, `/usr/lib/systemd/system/${u}`]) { try { m.fs.unlink(f, ROOT); } catch { /* not there */ } }
      for (const a of aliasesOf(s)) {
        for (const f of [a.link, `/usr/lib/systemd/system/${a.unit}`]) { try { m.fs.unlink(f, ROOT); } catch { /* not there */ } }
      }
    }
    for (const path of binPaths(name)) { try { m.fs.unlink(path, ROOT); } catch { /* gone */ } }
    for (const pkg of [name, ...provides(m, name)]) {
      for (const b of binsFor(pkg)) { try { m.fs.unlink(b.path, ROOT); } catch { /* gone */ } }
    }
    for (const path of Object.keys(p?.files ?? {})) if (!path.startsWith('/etc/')) { try { m.fs.unlink(path, ROOT); } catch { /* gone */ } }
    delete m.s.packages[name];
    const auto = autoInstalled(m);
    if (auto.delete(name)) writeAuto(m, auto);
    for (const h of removedHooks) { const r = h(m, name); if (r) msgs.push(r); }
  }
  if (p && purge) {
    for (const path of Object.keys(p.files ?? {})) if (path.startsWith('/etc/')) { try { m.fs.unlink(path, ROOT); } catch { /* gone */ } }
    // Directories go only when empty: files the student added under /etc stay, as with dpkg.
    const etcDirs = new Set<string>((p.dirs ?? []).filter((d) => d.startsWith('/etc/')));
    for (const path of Object.keys(p.files ?? {})) {
      const parts = path.split('/').slice(0, -1);
      for (let i = parts.length; i >= 3; i--) etcDirs.add(parts.slice(0, i).join('/'));
    }
    for (const d of [...etcDirs].filter((x) => x.startsWith('/etc/') && !x.startsWith('/etc/systemd')).sort().reverse()) { try { m.fs.rmdir(d, ROOT); } catch { /* not empty */ } }
    for (const d of p.dirs ?? []) if (d.startsWith('/var/log/')) rmTree(m, d);
  }
  return msgs;
}

/** `Installed-Size` accounting for the dpkg database line. */
export function dbFileCount(m: Machine): number {
  const extra = Object.keys(m.s.packages).filter((n) => !(n in PREINSTALLED)).length;
  return 74235 + extra * 37;
}

// ---------- pseudo-sources ----------

const stamp = (ms: number): string => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/** `curl … https://deb.nodesource.com/setup_<major>.x | bash -`: adds the repo; nodejs then comes from it with npm bundled. Returns the script's output. */
export function applyNodesource(m: Machine, major: number): string {
  m.fs.mkdir('/etc/apt/sources.list.d', ROOT, { parents: true });
  m.fs.mkdir('/usr/share/keyrings', ROOT, { parents: true });
  m.fs.writeFile('/usr/share/keyrings/nodesource.gpg', '-----BEGIN PGP PUBLIC KEY BLOCK-----\n(lab placeholder)\n-----END PGP PUBLIC KEY BLOCK-----\n', ROOT, { mode: 0o644 });
  m.fs.writeFile(NODESOURCE_LIST, `Types: deb\nURIs: https://deb.nodesource.com/node_${major}.x\nSuites: nodistro\nComponents: main\nSigned-By: /usr/share/keyrings/nodesource.gpg\n`, ROOT, { mode: 0o644 });
  m.s.aptUpdatedAt = m.now();
  if (isInstalled(m, 'nodejs')) refreshBins(m, 'nodejs');
  const t = stamp(m.now());
  return [
    `${t} - Installing pre-requisites`,
    'Hit:1 http://archive.ubuntu.com/ubuntu noble InRelease',
    'Hit:2 http://archive.ubuntu.com/ubuntu noble-updates InRelease',
    'Hit:3 http://archive.ubuntu.com/ubuntu noble-backports InRelease',
    'Hit:4 http://security.ubuntu.com/ubuntu noble-security InRelease',
    'Reading package lists...',
    'Building dependency tree...',
    'Reading state information...',
    'ca-certificates is already the newest version (20240203).',
    'curl is already the newest version (8.5.0-2ubuntu10.6).',
    `${t} - Repository configured successfully.`,
    `${t} - To install Node.js, run: apt install nodejs -y`,
    `${t} - You can use N|solid Runtime as a node.js alternative`,
    `${t} - To install N|solid Runtime, run: apt install nsolid -y `,
    '',
  ].join('\n');
}

/** `curl -fsSL https://get.docker.com | sh`: adds Docker's repo and installs the docker-ce family. Returns the script's output. */
export function applyGetDocker(m: Machine): string {
  m.fs.mkdir('/etc/apt/keyrings', ROOT, { parents: true });
  m.fs.writeFile('/etc/apt/keyrings/docker.asc', '-----BEGIN PGP PUBLIC KEY BLOCK-----\n(lab placeholder)\n-----END PGP PUBLIC KEY BLOCK-----\n', ROOT, { mode: 0o644 });
  m.fs.writeFile('/etc/apt/sources.list.d/docker.list', 'deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable\n', ROOT, { mode: 0o644 });
  m.s.aptUpdatedAt = m.now();
  for (const n of ['docker-ce', 'docker-ce-cli', 'containerd.io', 'docker-compose-plugin', 'docker-buildx-plugin', 'docker-ce-rootless-extras']) {
    installWithDeps(m, n);
    const auto = autoInstalled(m);
    if (n !== 'docker-ce') { auto.delete(n); writeAuto(m, auto); }
  }
  return `# Executing docker install script, commit: 4c94a56999e10efcf48c5b8e3f6b1d6d6cd5d3fa
+ sh -c apt-get -qq update >/dev/null
+ sh -c DEBIAN_FRONTEND=noninteractive apt-get -y -qq install ca-certificates curl >/dev/null
+ sh -c install -m 0755 -d /etc/apt/keyrings
+ sh -c curl -fsSL "https://download.docker.com/linux/ubuntu/gpg" -o /etc/apt/keyrings/docker.asc
+ sh -c chmod a+r /etc/apt/keyrings/docker.asc
+ sh -c echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu noble stable" > /etc/apt/sources.list.d/docker.list
+ sh -c apt-get -qq update >/dev/null
+ sh -c DEBIAN_FRONTEND=noninteractive apt-get -y -qq install docker-ce docker-ce-cli containerd.io docker-compose-plugin docker-ce-rootless-extras docker-buildx-plugin >/dev/null
+ sh -c docker version
Client: Docker Engine - Community
 Version:           27.3.1
 API version:       1.47
 Go version:        go1.22.7
 Git commit:        ce12230
 Built:             Fri Sep 20 11:41:00 2024
 OS/Arch:           linux/amd64
 Context:           default

Server: Docker Engine - Community
 Engine:
  Version:          27.3.1
  API version:      1.47 (minimum version 1.24)
  Go version:       go1.22.7
  Git commit:       41ca978
  Built:            Fri Sep 20 11:41:00 2024
  OS/Arch:          linux/amd64
  Experimental:     false
 containerd:
  Version:          1.7.22
  GitCommit:        7f7fdf5fed64eb6a7caf99b3e12efcf9d60e311c
 runc:
  Version:          1.1.14
  GitCommit:        v1.1.14-0-g2c9f560
 docker-init:
  Version:          0.19.0
  GitCommit:        de40ad0

================================================================================

To run Docker as a non-privileged user, consider setting up the
Docker daemon in rootless mode for your user:

    dockerd-rootless-setuptool.sh install

Visit https://docs.docker.com/go/rootless/ to learn about rootless mode.


To run the Docker daemon as a fully privileged service, but granting non-root
users access, refer to https://docs.docker.com/go/daemon-access/

WARNING: Access to the remote API on a privileged Docker daemon is equivalent
         to root access on the host. Refer to the 'Docker daemon attack surface'
         documentation for details: https://docs.docker.com/go/attack-surface/

================================================================================

`;
}

// ---------- registry wiring ----------

addAvailability((m, pkg) => Object.keys(m.s.packages).some((n) => provides(m, n).includes(pkg)));

// Not-installed hint: `nginx` is offered as nginx-core with its version, as Ubuntu 24.04 prints it.
const HINT_PKGS: Record<string, string[]> = { nginx: ['nginx-core', 'nginx-extras', 'nginx-full', 'nginx-light'] };
setHintProvider((cmd) => {
  const pkgs = HINT_PKGS[cmd];
  if (!pkgs) return null;
  return pkgs.map((n, i) => `apt install ${n.padEnd(12)}  # version ${CATALOG[n].version}${i < pkgs.length - 1 ? ', or' : ''}`);
});

// Placeholders for the commands later tasks implement. A real register() replaces them.
for (const [pkg, p] of Object.entries(CATALOG)) {
  if (pkg in PREINSTALLED) continue;
  for (const b of p.bins) {
    const path = b.startsWith('/') ? b : `/usr/bin/${b}`;
    if (!path.startsWith('/usr/bin/') && !path.startsWith('/usr/sbin/')) continue;
    const name = path.slice(path.lastIndexOf('/') + 1);
    register(name, async (ctx) => {
      ctx.note(`${name} is installed but not simulated in this lab`);
      return 1;
    }, { pkg, path, stub: true });
  }
}
