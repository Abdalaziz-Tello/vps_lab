import type { Cred, FsNode, LabEvent, RepoFetcher, ServerState } from '../types';
import { Vfs } from './vfs';
import { sha256Hex } from './sha256';
import { PREINSTALLED } from './preinstalled';
import { binsFor as registryBins } from '../shell/registry';
import { seedBins } from './bins';
import type { Bin } from './bins';
import { installWithDeps, uninstall } from '../sim/packages';
import { applyLoaded } from '../sim/sshd';
import { HOST_KEYS, encodePrivate, pubLine } from '../sim/sshkeys';
import { hydrateRepo, isPristine, savedRepos } from '../sim/repo-files';
import type { Manifest, Repo } from '../sim/repo-files';
import passwdSeed from '../seed/passwd.txt?raw';
import groupSeed from '../seed/group.txt?raw';
import shadowSeed from '../seed/shadow.txt?raw';
import sudoersSeed from '../seed/sudoers.txt?raw';
import osReleaseSeed from '../seed/os-release.txt?raw';
import hostsSeed from '../seed/hosts.txt?raw';
import hostnameSeed from '../seed/hostname.txt?raw';
import sshdConfigSeed from '../seed/sshd_config.txt?raw';
import cloudimgSeed from '../seed/60-cloudimg-settings.conf.txt?raw';
import motdSeed from '../seed/motd.txt?raw';
import skelBashrcSeed from '../seed/skel-bashrc.txt?raw';
import skelProfileSeed from '../seed/skel-profile.txt?raw';
import skelLogoutSeed from '../seed/skel-bash_logout.txt?raw';
import rootProfileSeed from '../seed/root-profile.txt?raw';
import sourcesSeed from '../seed/ubuntu.sources.txt?raw';

const ROOT: Cred = { uid: 0, gid: 0, groups: [0] };
const MAX_EVENTS = 500;

export class LoadError extends Error {
  constructor(message: string) { super(message); this.name = 'LoadError'; }
}

export { PREINSTALLED };

const SSH_UNIT = `[Unit]
Description=OpenBSD Secure Shell server
Documentation=man:sshd(8) man:sshd_config(5)
After=network.target auditd.service
ConditionPathExists=!/etc/ssh/sshd_not_to_be_run

[Service]
EnvironmentFile=-/etc/default/ssh
ExecStartPre=/usr/sbin/sshd -t
ExecStart=/usr/sbin/sshd -D $SSHD_OPTS
ExecReload=/usr/sbin/sshd -t
ExecReload=/bin/kill -HUP $MAINPID
KillMode=process
Restart=on-failure
RestartPreventExitStatus=255
Type=notify
RuntimeDirectory=sshd
RuntimeDirectoryMode=0755

[Install]
WantedBy=multi-user.target
Alias=sshd.service
`;

const SSH_SOCKET = `[Unit]
Description=OpenBSD Secure Shell server socket
Before=sockets.target ssh.service
ConditionPathExists=!/etc/ssh/sshd_not_to_be_run

[Socket]
ListenStream=22
Accept=no

[Install]
WantedBy=sockets.target
RequiredBy=ssh.service
`;

const CPUINFO = `processor\t: 0
vendor_id\t: GenuineIntel
cpu family\t: 6
model\t\t: 85
model name\t: Intel Xeon Processor (Skylake, IBRS)
stepping\t: 4
cpu MHz\t\t: 2095.078
cache size\t: 16384 KB
cpu cores\t: 1
`;

const MEMINFO = `MemTotal:        1008500 kB
MemFree:          412304 kB
MemAvailable:     681092 kB
Buffers:           31208 kB
Cached:           294512 kB
SwapTotal:             0 kB
SwapFree:              0 kB
`;

export { seedBins } from './bins';
export type { Bin } from './bins';

export class Machine {
  /** The file system commands see; a container shell swaps it for the container's. */
  fs: Vfs;
  /** The server's own file system, always (guide evaluation and sync use this, never the container's). */
  readonly hostFs: Vfs;
  /** Downloads repositories for `git` (tests stub it). */
  fetchRepo?: RepoFetcher;
  /** Files of each clone's checked-out commit (by repo id), known after a clone or a successful hydrateRepos. */
  repoFiles = new Map<string, Manifest>();
  constructor(public s: ServerState, private clock: () => number = Date.now) {
    this.fs = new Vfs(s.root, clock);
    this.hostFs = this.fs;
  }

  now(): number { return this.clock(); }

  emit(e: LabEvent): void {
    this.s.events.push(e);
    if (this.s.events.length > MAX_EVENTS) this.s.events.splice(0, this.s.events.length - MAX_EVENTS);
  }

  /** Install a catalog package and its dependencies, silently (the apt command prints the output). */
  installPackage(name: string): void { installWithDeps(this, name); }
  /** Remove a package (and what depends on it); `purge` also deletes its configuration. */
  removePackage(name: string, purge = false): void { uninstall(this, name, purge); }

  /** `binsFor(pkg)` lists the commands a package ships; `''` = commands without a package. Defaults to the registry. */
  static fresh(now: () => number = Date.now, opts: { binsFor?: (pkg: string) => Bin[] } = {}): Machine {
    const t = now();
    const s: ServerState = {
      schemaVersion: 1,
      root: { kind: 'dir', mode: 0o755, uid: 0, gid: 0, mtime: t, children: {} },
      ...defaultState(t),
    };
    const m = new Machine(s, now);
    seedTree(m);
    applyLoaded(m);
    const bins = opts.binsFor ?? registryBins;
    for (const pkg of ['', ...Object.keys(s.packages)]) seedBins(m, bins(pkg));
    return m;
  }

  /**
   * Restores a saved state. Missing keys get the defaults of a fresh server; a key of the wrong shape, a broken file
   * tree or an unknown schemaVersion throws LoadError (never any other error), so callers can fall back to another copy.
   */
  static load(json: string, now: () => number = Date.now): Machine {
    let data: unknown;
    try { data = JSON.parse(json); } catch { throw new LoadError('saved state is not valid JSON'); }
    if (!isObj(data)) throw new LoadError('saved state is not an object');
    if (data.schemaVersion !== 1) throw new LoadError(`unknown schemaVersion ${String(data.schemaVersion)}`);
    checkNode(data.root, 0, true);
    const defaults = defaultState(now());
    for (const [k, def] of Object.entries(defaults)) {
      if (data[k] === undefined) data[k] = def;
    }
    const s = data as unknown as ServerState;
    validateState(s);
    s.session.sudoUntil = {}; // sudo's timestamp never survives a new page session (a new SSH login)
    return new Machine(s, now);
  }

  serialize(): string {
    // A container shell or `docker exec` REPL swaps this.fs: the save always looks at the server's own tree.
    const inside = this.fs;
    this.fs = this.hostFs;
    try {
      const repos = savedRepos(this);
      return JSON.stringify({ ...this.s, repos, root: stripRepoFiles(this.s.root, '', new Map(this.s.repos.map((r) => [r.id, r]))) });
    } finally { this.fs = inside; }
  }

  /**
   * The whole state as it is in memory, clone files and secrets included (Undo keeps these in memory only; saving
   * uses serialize()). Restore with Machine.fromSnapshot.
   */
  snapshot(): string { return JSON.stringify(this.s); }

  /** A machine from snapshot(): trusted, so no validation, and sudo's timestamps stay as they were. */
  static fromSnapshot(json: string, now: () => number = Date.now): Machine {
    return new Machine(JSON.parse(json) as ServerState, now);
  }

  /**
   * Restores the unchanged files of every clone (they are not saved) by downloading each repository again at its
   * commit, all downloads in parallel. Not a change by the student: callers must not mark the state dirty. Returns
   * the repos that failed (in repos order).
   */
  async hydrateRepos(fetchRepo: RepoFetcher): Promise<string[]> {
    const repos = [...this.s.repos];
    const ok = await Promise.all(repos.map((r) => hydrateRepo(this, r, fetchRepo)));
    return repos.filter((_, i) => !ok[i]).map((r) => `${r.owner}/${r.repo}`);
  }
}

/** Everything in a ServerState except `root`, as on a freshly installed server. */
function defaultState(t: number): Omit<ServerState, 'root' | 'schemaVersion'> {
  return {
    packages: { ...PREINSTALLED },
    aptUpdatedAt: null, upgraded: false,
    services: {
      ssh: { active: true, enabled: true, startedAt: t, loadedConfigHash: sha256Hex(sshdConfigSeed) },
      'ssh.socket': { active: true, enabled: true, startedAt: t },
    },
    journal: {}, loadedUnits: {},
    ufw: { enabled: false, rules: [] },
    sshd: { loadedConfigHash: sha256Hex(sshdConfigSeed) },
    docker: { images: [], containers: [] },
    dbs: { postgres: { dbs: [], users: [], grants: [] }, mysql: { dbs: [], users: [], grants: [] } },
    pm2: [],
    listeners: [{ port: 22, owner: 'sshd' }],
    repos: [],
    session: { stack: [{ user: 'root', cwd: '/root', login: true }], env: {}, history: [], sudoUntil: {} },
    progress: {},
    events: [],
    lockedOut: false,
    stage2Repo: null,
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function need(ok: boolean, what: string): void {
  if (!ok) throw new LoadError(`saved state: ${what} is invalid`);
}

const MAX_DEPTH = 64;

/** Checks that a node (and everything below it) has the fields its kind needs, so the file system never trips on it. */
function checkNode(n: unknown, depth: number, mustBeDir = false): void {
  need(isObj(n) && depth <= MAX_DEPTH, 'file tree');
  const node = n as Record<string, unknown>;
  need(!mustBeDir || node.kind === 'dir', 'root');
  need(['mode', 'uid', 'gid', 'mtime'].every((k) => typeof node[k] === 'number' && Number.isFinite(node[k])), 'node metadata');
  if (node.kind === 'dir') {
    need(isObj(node.children), 'directory children');
    for (const c of Object.values(node.children as object)) checkNode(c, depth + 1);
  } else if (node.kind === 'file') need(typeof node.data === 'string', 'file data');
  else if (node.kind === 'link') need(typeof node.target === 'string', 'link target');
  else need(false, 'node kind');
}

function validateState(s: ServerState): void {
  const o = s as unknown as Record<string, unknown>;
  need(isObj(o.packages) && Object.values(o.packages).every((v) => typeof v === 'string'), 'packages');
  need(o.aptUpdatedAt === null || typeof o.aptUpdatedAt === 'number', 'aptUpdatedAt');
  need(typeof o.upgraded === 'boolean', 'upgraded');
  need(isObj(o.services) && Object.values(o.services).every(isObj), 'services');
  need(isObj(o.journal) && isObj(o.loadedUnits), 'journal');
  need(isObj(o.ufw) && Array.isArray(o.ufw.rules) && typeof o.ufw.enabled === 'boolean', 'ufw');
  need(isObj(o.sshd), 'sshd');
  need(isObj(o.docker) && Array.isArray(o.docker.images) && Array.isArray(o.docker.containers), 'docker');
  const dbs = o.dbs;
  need(isObj(dbs) && isObj(dbs.postgres) && isObj(dbs.mysql)
    && [dbs.postgres, dbs.mysql].every((d) => Array.isArray(d.dbs) && Array.isArray(d.users) && Array.isArray(d.grants)), 'dbs');
  need(Array.isArray(o.pm2) && Array.isArray(o.listeners) && Array.isArray(o.repos), 'pm2/listeners/repos');
  const sess = o.session;
  need(isObj(sess), 'session');
  const ss = sess as Record<string, unknown>;
  ss.env ??= {};
  ss.history ??= [];
  ss.sudoUntil ??= {};
  need(Array.isArray(ss.stack) && ss.stack.length > 0
    && ss.stack.every((e) => isObj(e) && typeof e.user === 'string' && typeof e.cwd === 'string'), 'session stack');
  need(isObj(ss.env) && isObj(ss.sudoUntil), 'session env');
  need(Array.isArray(ss.history) && ss.history.every((h) => typeof h === 'string'), 'history');
  need(isObj(o.progress), 'progress');
  need(Array.isArray(o.events), 'events');
  need(typeof o.lockedOut === 'boolean', 'lockedOut');
  need(o.stage2Repo === null || typeof o.stage2Repo === 'string', 'stage2Repo');
}

/** Copy of the tree without files that are exactly what their clone wrote (same place, content, mode and owner). */
function stripRepoFiles(node: FsNode, path: string, repos: Map<string, Repo>): FsNode {
  if (node.kind !== 'dir') return node;
  const children: Record<string, FsNode> = {};
  for (const [name, c] of Object.entries(node.children)) {
    const abs = `${path}/${name}`;
    if (c.kind === 'file' && c.repo && isPristine(c, abs, repos.get(c.repo.id))) continue;
    children[name] = stripRepoFiles(c, abs, repos);
  }
  return { ...node, children };
}

function seedTree(m: Machine): void {
  const fs = m.fs;
  const mk = (p: string, mode = 0o755) => fs.mkdir(p, ROOT, { parents: true, mode });
  const put = (p: string, data: string, mode = 0o644) => fs.writeFile(p, data, ROOT, { mode });
  const dirs = [
    '/usr/bin', '/usr/sbin', '/usr/lib', '/usr/lib64', '/usr/share', '/usr/games',
    '/usr/local/bin', '/usr/local/sbin', '/usr/local/lib', '/usr/local/share',
    '/etc/ssh/sshd_config.d', '/etc/apt/sources.list.d', '/etc/sudoers.d', '/etc/skel',
    '/var/log', '/var/lib', '/var/cache', '/var/backups', '/var/spool', '/var/mail',
    '/run', '/dev', '/proc', '/sys', '/mnt', '/opt', '/srv', '/boot', '/media', '/home',
  ];
  for (const d of dirs) mk(d);
  mk('/var/tmp', 0o1777);
  mk('/tmp', 0o1777);
  mk('/root', 0o700);
  fs.chmod('/tmp', 0o1777, ROOT);
  fs.chmod('/var/tmp', 0o1777, ROOT);
  fs.chmod('/root', 0o700, ROOT);
  fs.chmod('/etc/sudoers.d', 0o750, ROOT);
  fs.symlink('usr/bin', '/bin', ROOT);
  fs.symlink('usr/sbin', '/sbin', ROOT);
  fs.symlink('usr/lib', '/lib', ROOT);
  fs.symlink('usr/lib64', '/lib64', ROOT);

  put('/etc/passwd', passwdSeed);
  put('/etc/group', groupSeed);
  put('/etc/shadow', shadowSeed, 0o640);
  fs.chown('/etc/shadow', 0, 42, ROOT);
  put('/etc/sudoers', sudoersSeed, 0o440);
  put('/usr/lib/os-release', osReleaseSeed);
  fs.symlink('../usr/lib/os-release', '/etc/os-release', ROOT);
  put('/etc/hostname', hostnameSeed);
  put('/etc/hosts', hostsSeed);
  put('/etc/issue', 'Ubuntu 24.04.1 LTS \\n \\l\n\n');
  put('/etc/ssh/sshd_config', sshdConfigSeed);
  put('/etc/ssh/sshd_config.d/60-cloudimg-settings.conf', cloudimgSeed);
  for (const [name, type, bits, blob] of HOST_KEYS) {
    const key = { type, bits, blob, comment: 'root@vps', pass: '' };
    put(`/etc/ssh/ssh_host_${name}_key`, encodePrivate(key), 0o600);
    put(`/etc/ssh/ssh_host_${name}_key.pub`, `${pubLine(key)}\n`);
  }
  put('/etc/apt/sources.list.d/ubuntu.sources', sourcesSeed);
  put('/run/motd.dynamic', motdSeed);
  mk('/usr/lib/systemd/system');
  mk('/etc/systemd/system/multi-user.target.wants');
  mk('/etc/systemd/system/sockets.target.wants');
  put('/usr/lib/systemd/system/ssh.service', SSH_UNIT);
  put('/usr/lib/systemd/system/ssh.socket', SSH_SOCKET);
  fs.symlink('/usr/lib/systemd/system/ssh.service', '/etc/systemd/system/multi-user.target.wants/ssh.service', ROOT);
  fs.symlink('/usr/lib/systemd/system/ssh.socket', '/etc/systemd/system/sockets.target.wants/ssh.socket', ROOT);
  fs.symlink('/usr/lib/systemd/system/ssh.service', '/etc/systemd/system/sshd.service', ROOT);
  put('/etc/skel/.bashrc', skelBashrcSeed);
  put('/etc/skel/.profile', skelProfileSeed);
  put('/etc/skel/.bash_logout', skelLogoutSeed);
  put('/root/.bashrc', skelBashrcSeed); // Ubuntu's root .bashrc matches /etc/skel's (ll/la/l aliases)
  put('/root/.profile', rootProfileSeed);

  mk('/etc/ufw/applications.d');
  put('/etc/ufw/applications.d/openssh-server', '[OpenSSH]\ntitle=Secure shell server, an rshd replacement\ndescription=OpenSSH is a free implementation of the Secure Shell protocol.\nports=22/tcp\n');

  put('/dev/null', '', 0o666);
  put('/dev/zero', '', 0o666);
  put('/dev/urandom', '', 0o666);
  put('/proc/cpuinfo', CPUINFO, 0o444);
  put('/proc/meminfo', MEMINFO, 0o444);
}
