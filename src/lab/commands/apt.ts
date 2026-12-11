// apt, apt-get, apt-cache, dpkg and snap on the simulated Ubuntu 24.04 (apt 2.7.14).
import type { Ctx } from '../types';
import { register } from '../shell/registry';
import { didYouMeanLine } from '../shell/suggest';
import {
  CATALOG, depsOf, markUpgraded, archOf, autoInstalled, autoremovable, candidateVersion, dbFileCount, dependentsOf,
  downloadSizeStr, ESSENTIAL, humanSize, inRepo, installOne, installOrder, installedSize, isInstalled, nodesourceMajor, poolOf,
  replacedByNodesource, serviceLinkLines, sourceOf, suggestsOf, uninstall, upgradeList, upgradeOne,
} from '../sim/packages';
import type { Upgrade } from '../sim/packages';

const APT_VERSION = 'apt 2.7.14 (amd64)';
const MAN_DB = '2.12.0-4build2';
const NEEDRESTART = '\nScanning processes...\nScanning linux images...\n\nRunning kernel seems to be up-to-date.\n\nNo services need to be restarted.\n\nNo containers need to be restarted.\n\nNo user sessions are running outdated binaries.\n\nNo VM guests are running outdated hypervisor (qemu) binaries on this host.\n';

const WARNING = 'WARNING: apt does not have a stable CLI interface. Use with caution in scripts.\n\n';
const LISTS_LOCK_ERR = 'W: Problem unlinking the file /var/cache/apt/pkgcache.bin - RemoveCaches (13: Permission denied)\nW: Problem unlinking the file /var/cache/apt/srcpkgcache.bin - RemoveCaches (13: Permission denied)\nE: Could not open lock file /var/lib/apt/lists/lock - open (13: Permission denied)\nE: Unable to lock directory /var/lib/apt/lists/\n';
const LOCK_ERR = 'E: Could not open lock file /var/lib/dpkg/lock-frontend - open (13: Permission denied)\nE: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), are you root?\n';

type Tool = 'apt' | 'apt-get' | 'apt-cache';

interface Opts {
  yes: boolean; quiet: number; simulate: boolean; purge: boolean; autoremove: boolean;
  installed: boolean; upgradable: boolean; names: string[]; sub: string | null; rest: string[];
}

const ROOT_CMDS = new Set(['update', 'upgrade', 'full-upgrade', 'dist-upgrade', 'install', 'reinstall', 'remove', 'purge', 'autoremove', 'autopurge', 'clean', 'autoclean']);
const TOOL_CMDS: Record<Tool, string[]> = {
  apt: ['update', 'upgrade', 'full-upgrade', 'install', 'reinstall', 'remove', 'purge', 'autoremove', 'autopurge', 'list', 'search', 'show', 'policy', 'clean', 'autoclean', 'edit-sources', 'satisfy'],
  'apt-get': ['update', 'upgrade', 'dist-upgrade', 'install', 'remove', 'purge', 'autoremove', 'autopurge', 'clean', 'autoclean', 'check', 'source', 'download', 'build-dep'],
  'apt-cache': ['search', 'show', 'policy', 'depends', 'rdepends', 'madison', 'showpkg', 'pkgnames', 'stats'],
};
const LONG_FLAGS = new Set(['yes', 'assume-yes', 'quiet', 'simulate', 'dry-run', 'just-print', 'recon', 'no-act', 'fix-broken', 'no-install-recommends', 'install-recommends',
  'no-install-suggests', 'install-suggests', 'purge', 'autoremove', 'auto-remove', 'reinstall', 'installed', 'upgradable', 'all-versions', 'verbose-versions', 'show-progress',
  'fix-missing', 'allow-downgrades', 'allow-change-held-packages', 'allow-unauthenticated', 'force-yes', 'no-upgrade', 'only-upgrade', 'download-only', 'ignore-missing',
  'print-uris', 'help', 'version', 'with-new-pkgs', 'allow-remove-essential', 'names-only', 'full', 'no-remove', 'trivial-only', 'no-download', 'list-cleanup', 'manual-installed']);
const NOTED = new Set(['download-only', 'print-uris', 'reinstall', 'only-upgrade', 'allow-downgrades', 'no-download']);

const delay = (ctx: Ctx, ms: number): Promise<void> => (ctx.sh as unknown as { delay?: (ms: number) => Promise<void> }).delay?.(ms) ?? Promise.resolve();
const sleepy = async (ctx: Ctx, ms: number): Promise<void> => { await delay(ctx, ms); await ctx.tty.yield(); };

/** apt's list wrapping: two-space indent, words separated by a space, 80 columns. */
export function wrapList(words: string[], indent = '  ', width = 80): string {
  const lines: string[] = [];
  let cur = indent.slice(0, 0);
  for (const w of words) {
    if (cur === '') cur = indent + w;
    else if (cur.length + 1 + w.length > width) { lines.push(cur); cur = indent + w; }
    else cur += ' ' + w;
  }
  if (cur) lines.push(cur);
  return lines.join('\n') + '\n';
}

function parse(ctx: Ctx): Opts | number {
  const o: Opts = { yes: false, quiet: 0, simulate: false, purge: false, autoremove: false, installed: false, upgradable: false, names: [], sub: null, rest: [] };
  const argv = ctx.argv.slice(1);
  const bad = (s: string): number => { ctx.err(`E: Command line option ${s} is not understood in combination with the other options.\n`); return 100; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { o.rest.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('--')) {
      const name = a.slice(2).split('=')[0];
      if (!LONG_FLAGS.has(name)) return bad(a.split('=')[0]);
      if (['yes', 'assume-yes', 'force-yes'].includes(name)) o.yes = true;
      else if (name === 'quiet') o.quiet = Math.max(o.quiet, 1);
      else if (['simulate', 'dry-run', 'just-print', 'recon', 'no-act'].includes(name)) o.simulate = true;
      else if (name === 'purge') o.purge = true;
      else if (name === 'autoremove' || name === 'auto-remove') o.autoremove = true;
      else if (name === 'installed') o.installed = true;
      else if (name === 'upgradable') o.upgradable = true;
      else if (name === 'version') o.rest.push('--version');
      else if (name === 'help') o.rest.push('--help');
      else if (NOTED.has(name)) ctx.note(`option --${name} is not simulated in this lab`);
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      for (let c = 1; c < a.length; c++) {
        const ch = a[c];
        if (ch === 'y') o.yes = true;
        else if (ch === 'q') o.quiet++;
        else if (ch === 's') o.simulate = true;
        else if (ch === 'h') o.rest.push('--help');
        else if (ch === 'v') o.rest.push('--version');
        else if ('fVumda'.includes(ch)) { if (ch === 'd') ctx.note('option -d is not simulated in this lab'); }
        else if ('otc'.includes(ch)) { if (c === a.length - 1) i++; break; }
        else return bad(`'${ch}' [from ${a}]`);
      }
      continue;
    }
    if (o.sub === null) o.sub = a; else o.names.push(a);
  }
  return o;
}

interface Run { ctx: Ctx; tool: Tool; o: Opts; say(s: string): void }

/** Real apt only prints ` Done` when it draws progress on a terminal. */
const doneOf = (c: Run): string => (c.ctx.isatty === false ? '' : ' Done');

async function prelude(c: Run, calc = false): Promise<void> {
  const D = doneOf(c);
  c.say(`Reading package lists...${D}\n`);
  await sleepy(c.ctx, 60);
  if (c.tool === 'apt-cache') return;
  c.say(`Building dependency tree...${D}\n`);
  await sleepy(c.ctx, 60);
  c.say(`Reading state information...${D}\n`);
  if (calc) c.say(`Calculating upgrade...${D}\n`);
  await sleepy(c.ctx, 40);
}

// ---------- apt update ----------

type Get = [string, string]; // line without the index, size
const FIRST_UPDATE: Get[] = [
  ['http://archive.ubuntu.com/ubuntu noble-updates InRelease', '126 kB'],
  ['http://archive.ubuntu.com/ubuntu noble-backports InRelease', '126 kB'],
  ['http://security.ubuntu.com/ubuntu noble-security InRelease', '126 kB'],
  ['http://archive.ubuntu.com/ubuntu noble/universe amd64 Packages', '15.0 MB'],
  ['http://archive.ubuntu.com/ubuntu noble/universe Translation-en', '5,982 kB'],
  ['http://archive.ubuntu.com/ubuntu noble/universe amd64 Components', '3,871 kB'],
  ['http://archive.ubuntu.com/ubuntu noble/multiverse amd64 Packages', '269 kB'],
  ['http://archive.ubuntu.com/ubuntu noble/multiverse Translation-en', '118 kB'],
  ['http://archive.ubuntu.com/ubuntu noble/main amd64 Components', '665 kB'],
  ['http://archive.ubuntu.com/ubuntu noble-updates/main amd64 Packages', '1,274 kB'],
  ['http://archive.ubuntu.com/ubuntu noble-updates/main Translation-en', '287 kB'],
  ['http://archive.ubuntu.com/ubuntu noble-updates/main amd64 Components', '175 kB'],
  ['http://archive.ubuntu.com/ubuntu noble-updates/universe amd64 Packages', '1,103 kB'],
  ['http://archive.ubuntu.com/ubuntu noble-updates/universe Translation-en', '282 kB'],
  ['http://archive.ubuntu.com/ubuntu noble-updates/universe amd64 Components', '377 kB'],
  ['http://security.ubuntu.com/ubuntu noble-security/main amd64 Packages', '1,098 kB'],
  ['http://security.ubuntu.com/ubuntu noble-security/universe amd64 Packages', '860 kB'],
];

const sizeBytes = (s: string): number => {
  const m = /^([\d,.]+) (B|kB|MB)$/.exec(s);
  return m ? Math.round(Number(m[1].replace(/,/g, '')) * { B: 1, kB: 1e3, MB: 1e6 }[m[2] as 'B' | 'kB' | 'MB']) : 0;
};

function fetched(bytes: number): string {
  const secs = Math.max(1, Math.round(bytes / 4_000_000));
  return `Fetched ${humanSize(bytes)} in ${secs}s (${humanSize(bytes / secs)}/s)\n`;
}

async function cmdUpdate(c: Run): Promise<number> {
  const { ctx } = c;
  const m = ctx.m;
  const first = m.s.aptUpdatedAt === null;
  let i = 1;
  const hit = (s: string) => c.say(`Hit:${i++} ${s}\n`);
  const get = (s: string, size: string) => c.say(`Get:${i++} ${s} [${size}]\n`);
  hit('http://archive.ubuntu.com/ubuntu noble InRelease');
  await sleepy(ctx, 100);
  let total = 0;
  if (first) {
    for (const [line, size] of FIRST_UPDATE) {
      get(line, size);
      total += sizeBytes(size);
      await sleepy(ctx, 90);
      if (ctx.tty.interrupted()) return 130;
    }
  } else {
    for (const l of ['http://archive.ubuntu.com/ubuntu noble-updates InRelease', 'http://archive.ubuntu.com/ubuntu noble-backports InRelease', 'http://security.ubuntu.com/ubuntu noble-security InRelease']) {
      hit(l);
      await sleepy(ctx, 90);
    }
  }
  const major = nodesourceMajor(m);
  if (major !== null) { hit(`https://deb.nodesource.com/node_${major}.x nodistro InRelease`); await sleepy(ctx, 60); }
  if (m.fs.exists('/etc/apt/sources.list.d/docker.list')) { hit('https://download.docker.com/linux/ubuntu noble InRelease'); await sleepy(ctx, 60); }
  if (total > 0) c.say(fetched(total));
  m.s.aptUpdatedAt = m.now();
  if (c.tool === 'apt-get') { c.say(`Reading package lists...${doneOf(c)}\n`); return 0; }
  await prelude(c);
  const n = upgradeList(m).length;
  c.say(n === 0 ? 'All packages are up to date.\n' : `${n} package${n === 1 ? '' : 's'} can be upgraded. Run 'apt list --upgradable' to see them.\n`);
  return 0;
}

// ---------- the install / upgrade / remove transaction ----------

async function confirm(c: Run, prompt = 'Do you want to continue? [Y/n] '): Promise<'y' | 'n' | 'int'> {
  const { ctx } = c;
  if (c.o.yes || c.o.simulate) return 'y';
  let ans: string | null;
  if (ctx.stdinTty === false) {
    ctx.out(prompt);
    ans = ctx.stdin.split('\n')[0] || null;
    ctx.out('\n');
  } else ans = await ctx.tty.readLine(prompt);
  if (ans === null) return ctx.tty.interrupted() ? 'int' : 'n';
  return /^(y|yes|)$/i.test(ans.trim()) ? 'y' : 'n';
}

interface Step { name: string; ver: string; arch: string; pool: string; src: string; dl: string; from?: string; up?: Upgrade }

const debFile = (s: Step): string => `${s.name}_${s.ver.replace(':', '%3a')}_${s.arch}.deb`;
const disp = (s: Step): string => (s.arch === 'amd64' && s.name.startsWith('lib') && !/perl|-dev$|-bin$|^libpam-runtime$|^libnode|^libcgi|^libhtml|^libfcgi-bin$/.test(s.name) ? `${s.name}:amd64` : s.name);

function stepFor(c: Run, name: string, up?: Upgrade): Step {
  const m = c.ctx.m;
  if (up) return { name, ver: up.to, arch: up.arch, pool: up.pool, src: CATALOG[name] ? sourceOf(m, name) : up.pool.includes('security') ? 'http://security.ubuntu.com/ubuntu' : 'http://archive.ubuntu.com/ubuntu', dl: up.dl, from: up.from, up };
  return { name, ver: candidateVersion(m, name) ?? '', arch: archOf(name), pool: poolOf(m, name), src: sourceOf(m, name), dl: downloadSizeStr(m, name) };
}

function dependsOnNote(c: Run, extra: number): string {
  const n = upgradeList(c.ctx.m).length - extra;
  return String(Math.max(0, n));
}

/** Download, unpack and configure the steps. Returns an exit code. */
async function runSteps(c: Run, steps: Step[], preconf: boolean, removals: string[] = []): Promise<number> {
  const { ctx } = c;
  const m = ctx.m;
  if (c.o.simulate) {
    for (const s of steps) c.say(`Inst ${s.name} (${s.ver} Ubuntu:24.04/${s.pool.split('/')[0]} [${s.arch}])\n`);
    for (const s of steps) c.say(`Conf ${s.name} (${s.ver} Ubuntu:24.04/${s.pool.split('/')[0]} [${s.arch}])\n`);
    return 0;
  }
  let total = 0;
  for (const [idx, s] of steps.entries()) {
    c.say(`Get:${idx + 1} ${s.src} ${s.pool} amd64 ${s.name} ${s.arch} ${s.ver} [${s.dl}]\n`);
    total += sizeBytes(s.dl);
    await sleepy(ctx, 60);
    if (ctx.tty.interrupted()) return 130;
  }
  if (total > 0) c.say(fetched(total));
  if (preconf) c.say('Preconfiguring packages ...\n');
  await sleepy(ctx, 100);
  if (ctx.tty.interrupted()) return 130;
  const count = dbFileCount(m);
  steps.forEach((s, idx) => {
    if (!s.from) c.say(`Selecting previously unselected package ${s.name}.\n`);
    if (idx === 0) c.say(`(Reading database ... ${count} files and directories currently installed.)\n`);
    c.say(`Preparing to unpack .../${debFile(s)} ...\n`);
    c.say(`Unpacking ${disp(s)} (${s.ver})${s.from ? ` over (${s.from})` : ''} ...\n`);
  });
  await sleepy(ctx, 120);
  if (ctx.tty.interrupted()) return 130;
  // From here dpkg ignores Ctrl+C, as in real life: finish configuring.
  for (const n of removals) {
    if (!isInstalled(m, n)) continue;
    c.say(`Removing ${n} (${m.s.packages[n]}) ...\n`);
    uninstall(m, n, false);
  }
  for (const s of steps) {
    c.say(`Setting up ${disp(s)} (${s.ver}) ...\n`);
    const p = CATALOG[s.name];
    const msgs: string[] = [];
    if (s.up) upgradeOne(m, s.up);
    else msgs.push(...installOne(m, s.name, { auto: !c.o.names.some((n) => n.split(/[=/]/)[0] === s.name) }));
    if (p?.setupMsg && !s.from) c.say(`${typeof p.setupMsg === 'function' ? p.setupMsg(m) : p.setupMsg}\n`);
    if (!s.from) for (const l of serviceLinkLines(s.name)) c.say(l + '\n');
    for (const t of msgs) c.say(t.endsWith('\n') ? t : t + '\n');
    await sleepy(ctx, 70);
  }
  if (steps.some((s) => s.name === 'libc-bin' || s.name === 'libc6')) {
    c.say(`Processing triggers for libc-bin (${m.s.packages['libc-bin'] ?? '2.39-0ubuntu8.3'}) ...\n`);
  }
  if (steps.some((s) => !s.from && Object.keys(CATALOG[s.name]?.files ?? {}).some((f) => f.startsWith('/etc/ufw/applications.d/')))) {
    c.say(`Processing triggers for ufw (${m.s.packages.ufw ?? '0.36.2-6'}) ...\n`);
  }
  c.say(`Processing triggers for man-db (${MAN_DB}) ...\n`);
  await sleepy(ctx, 80);
  c.say(NEEDRESTART);
  return 0;
}

function parseSpec(s: string): { name: string; ver?: string } {
  const eq = s.indexOf('=');
  const base = eq >= 0 ? s.slice(0, eq) : s;
  return { name: base.split('/')[0].replace(/:amd64$/, ''), ver: eq >= 0 ? s.slice(eq + 1) : undefined };
}

async function cmdInstall(c: Run, reinstall = false): Promise<number> {
  const { ctx, o } = c;
  const m = ctx.m;
  await prelude(c);
  if (reinstall) ctx.note('reinstall restores nothing in this lab; the packages are only checked');
  const errs: string[] = [];
  const specs = o.names.map(parseSpec);
  for (const [i, sp] of specs.entries()) {
    const raw = o.names[i];
    if (raw.endsWith('.deb') || raw.startsWith('.') || raw.startsWith('/')) {
      if (raw.endsWith('.deb') && m.fs.exists(m.fs.resolve(ctx.cwd, raw))) ctx.note('installing .deb files is not simulated; use apt install <package>');
      errs.push(`E: Unsupported file ${raw} given on commandline`);
      continue;
    }
    if (['python', 'python-pip'].includes(sp.name)) {
      c.say(`Package ${sp.name} is not available, but is referred to by another package.\nThis may mean that the package is missing, has been obsoleted, or\nis only available from another source\n\n`);
      errs.push(`E: Package '${sp.name}' has no installation candidate`);
      continue;
    }
    const known = inRepo(m, sp.name) || isInstalled(m, sp.name);
    if (!known) { errs.push(`E: Unable to locate package ${sp.name}`); continue; }
    if (sp.ver !== undefined && sp.ver !== candidateVersion(m, sp.name) && sp.ver !== m.s.packages[sp.name]) errs.push(`E: Version '${sp.ver}' for '${sp.name}' was not found`);
  }
  if (errs.length) { ctx.err(errs.join('\n') + '\n'); return 100; }

  const pendingUp = upgradeList(m);
  const ups: Upgrade[] = [];
  const already: string[] = [];
  const reqNew: string[] = [];
  for (const sp of specs) {
    if (isInstalled(m, sp.name)) {
      const u = pendingUp.find((x) => x.name === sp.name);
      if (u && !ups.includes(u)) ups.push(u);
      else if (!u && !already.includes(sp.name)) already.push(sp.name);
    } else if (!reqNew.includes(sp.name)) reqNew.push(sp.name);
  }
  for (const n of already) c.say(`${n} is already the newest version (${m.s.packages[n]}).\n`);
  const order = installOrder(m, reqNew);
  if (!order.length && !ups.length) {
    c.say(`0 upgraded, 0 newly installed, 0 to remove and ${dependsOnNote(c, 0)} not upgraded.\n`);
    return 0;
  }
  const extras = order.filter((n) => !reqNew.includes(n)).sort();
  if (extras.length) c.say(`The following additional packages will be installed:\n${wrapList(extras)}`);
  const sug = new Set<string>();
  for (const n of order) for (const s of suggestsOf(ctx.m, n)) if (!isInstalled(m, s) && !order.includes(s)) sug.add(s);
  if (sug.size) c.say(`Suggested packages:\n${wrapList([...sug].sort())}`);
  const nodeIn = nodesourceMajor(m) !== null && (order.includes('nodejs') || ups.some((u) => u.name === 'nodejs'));
  const replaced = nodeIn ? replacedByNodesource(m) : [];
  if (replaced.length) c.say(`The following packages will be REMOVED:\n${wrapList(replaced)}`);
  if (order.length) c.say(`The following NEW packages will be installed:\n${wrapList([...order].sort())}`);
  if (ups.length) c.say(`The following packages will be upgraded:\n${wrapList(ups.map((u) => u.name).sort())}`);
  c.say(`${ups.length} upgraded, ${order.length} newly installed, ${replaced.length} to remove and ${dependsOnNote(c, ups.length)} not upgraded.\n`);
  const steps = [...order.map((n) => stepFor(c, n)), ...ups.map((u) => stepFor(c, u.name, u))];
  const dl = steps.reduce((a, s) => a + sizeBytes(s.dl), 0);
  const disk = order.reduce((a, n) => a + installedSize(m, n), 0) - replaced.reduce((a, n) => a + installedSize(m, n), 0);
  if (!c.o.simulate) {
    if (dl > 0) c.say(`Need to get ${humanSize(dl)} of archives.\n`);
    if (disk >= 0) c.say(`After this operation, ${humanSize(disk)} of additional disk space will be used.\n`);
    else c.say(`After this operation, ${humanSize(-disk)} disk space will be freed.\n`);
  }
  const ans = await confirm(c);
  if (ans === 'int') return 130;
  if (ans === 'n') { c.say('Abort.\n'); return 1; }
  return runSteps(c, steps, order.some((n) => CATALOG[n]?.preconf), replaced);
}

async function cmdUpgrade(c: Run): Promise<number> {
  const { ctx } = c;
  const m = ctx.m;
  await prelude(c, true);
  const list = upgradeList(m);
  if (!list.length) { c.say('0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n'); return 0; }
  c.say(`The following packages will be upgraded:\n${wrapList(list.map((u) => u.name))}`);
  c.say(`${list.length} upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n`);
  const dl = list.reduce((a, u) => a + sizeBytes(u.dl), 0);
  c.say(`Need to get ${humanSize(dl)} of archives.\n`);
  c.say(`After this operation, ${humanSize(Math.round(dl * 0.12))} of additional disk space will be used.\n`);
  const ans = await confirm(c);
  if (ans === 'int') return 130;
  if (ans === 'n') { c.say('Abort.\n'); return 1; }
  const rc = await runSteps(c, list.map((u) => stepFor(c, u.name, u)), false);
  if (rc === 0) markUpgraded(m);
  return rc;
}

function sudoPrefix(ctx: Ctx): string { return ctx.cred.uid !== 0 || ctx.env.SUDO_USER ? 'sudo ' : ''; }

async function removeFlow(c: Run, targets: string[], purge: boolean, auto: boolean): Promise<number> {
  const { ctx } = c;
  const m = ctx.m;
  const gone = new Set<string>();
  for (const t of targets) { gone.add(t); for (const d of dependentsOf(m, [t])) gone.add(d); }
  if (auto) for (const n of autoremovable(m, [...gone])) gone.add(n);
  const list = [...gone].filter((n) => isInstalled(m, n) || purge).sort();
  const installedList = list.filter((n) => isInstalled(m, n));
  const ess = installedList.filter((n) => ESSENTIAL.has(n));
  if (ess.length) {
    ctx.err('E: Removing essential system-critical packages is not permitted. This might break the system.\n');
    return 100;
  }
  if (!installedList.length && !(purge && list.length)) {
    c.say(`0 upgraded, 0 newly installed, 0 to remove and ${dependsOnNote(c, 0)} not upgraded.\n`);
    return 0;
  }
  const orphans = autoremovable(m, installedList).filter((n) => !gone.has(n));
  if (orphans.length) {
    c.say(`The following packages were automatically installed and are no longer required:\n${wrapList(orphans)}Use '${sudoPrefix(ctx)}apt autoremove' to remove ${orphans.length === 1 ? 'it' : 'them'}.\n`);
  }
  c.say(`The following packages will be REMOVED:\n${wrapList(list.map((n) => (purge ? `${n}*` : n)))}`);
  c.say(`0 upgraded, 0 newly installed, ${list.length} to remove and ${dependsOnNote(c, 0)} not upgraded.\n`);
  const freed = installedList.reduce((a, n) => a + installedSize(m, n), 0);
  c.say(`After this operation, ${humanSize(freed)} disk space will be freed.\n`);
  if (c.o.simulate) { for (const n of list) c.say(`${purge ? 'Purg' : 'Remv'} ${n} [${m.s.packages[n] ?? ''}]\n`); return 0; }
  const ans = await confirm(c);
  if (ans === 'int') return 130;
  if (ans === 'n') { c.say('Abort.\n'); return 1; }
  c.say(`(Reading database ... ${dbFileCount(m)} files and directories currently installed.)\n`);
  for (const n of list) {
    const ver = m.s.packages[n];
    if (ver !== undefined) c.say(`Removing ${n} (${ver}) ...\n`);
    const msgs = uninstall(m, n, purge);
    if (purge) c.say(`Purging configuration files for ${n} (${ver ?? CATALOG[n]?.version ?? ''}) ...\n`);
    for (const t of msgs) c.say(t.endsWith('\n') ? t : t + '\n');
    await sleepy(ctx, 60);
  }
  c.say(`Processing triggers for man-db (${MAN_DB}) ...\n`);
  c.say(NEEDRESTART);
  return 0;
}

async function cmdRemove(c: Run, purge: boolean): Promise<number> {
  const { ctx, o } = c;
  const m = ctx.m;
  await prelude(c);
  const errs: string[] = [];
  const targets: string[] = [];
  for (const raw of o.names) {
    const name = parseSpec(raw).name;
    if (isInstalled(m, name)) targets.push(name);
    else if (CATALOG[name]) c.say(`Package '${name}' is not installed, so not removed\n`);
    else errs.push(`E: Unable to locate package ${name}`);
  }
  if (errs.length) { ctx.err(errs.join('\n') + '\n'); return 100; }
  if (!targets.length && !purge) { c.say(`0 upgraded, 0 newly installed, 0 to remove and ${dependsOnNote(c, 0)} not upgraded.\n`); return 0; }
  if (!targets.length) {
    // purge of an already removed package: drop what is left of its configuration
    for (const n of o.names.map((x) => parseSpec(x).name)) uninstall(m, n, true);
    c.say(`0 upgraded, 0 newly installed, 0 to remove and ${dependsOnNote(c, 0)} not upgraded.\n`);
    return 0;
  }
  return removeFlow(c, targets, purge, o.autoremove);
}

async function cmdAutoremove(c: Run, purge: boolean): Promise<number> {
  await prelude(c);
  const list = autoremovable(c.ctx.m);
  if (!list.length) { c.say(`0 upgraded, 0 newly installed, 0 to remove and ${dependsOnNote(c, 0)} not upgraded.\n`); return 0; }
  return removeFlow(c, [], purge, true);
}

// ---------- list / search / show / policy ----------

const DESC: Record<string, string> = {
  'openssh-server': 'secure shell (SSH) server, for secure access from remote machines',
  'openssh-client': 'secure shell (SSH) client, for secure access to remote machines',
  'ca-certificates': 'Common CA certificates', tar: 'GNU version of the tar archiving utility', gzip: 'GNU compression utilities',
  coreutils: 'GNU core utilities', bash: 'GNU Bourne Again SHell', dash: 'POSIX-compliant shell', sudo: 'Provide limited super user privileges to specific users',
  iproute2: 'networking and traffic control tools', less: 'pager program similar to more', grep: 'GNU grep, egrep and fgrep', sed: 'GNU stream editor for filtering/transforming text',
  findutils: 'utilities for finding files--find, xargs', diffutils: 'File comparison utilities', mawk: 'Pattern scanning and text processing language',
  procps: '/proc file system utilities', psmisc: 'utilities that use the proc file system', systemd: 'system and service manager', apt: 'commandline package manager',
  dpkg: 'Debian package management system', 'util-linux': 'miscellaneous system utilities', passwd: 'change and administer password and group data',
  adduser: 'add and remove users and groups', login: 'system login tools', hostname: 'utility to set/show the host name or domain name',
  debianutils: 'Miscellaneous utilities specific to Debian', 'ncurses-bin': 'terminal-related programs and man pages', 'iputils-ping': 'Tools to test the reachability of network hosts',
  'lsb-release': 'Linux Standard Base version reporting utility', file: 'Recognize the type of data in a file using "magic" numbers', 'man-db': 'tools for reading manual pages',
  'libc-bin': 'GNU C Library: Binaries',
};
const ARCH_ALL_BASE = new Set(['adduser', 'ca-certificates', 'lsb-release', 'ufw', 'debianutils']);

export const descOf = (n: string): string => CATALOG[n]?.desc ?? DESC[n] ?? n;
export const archFor = (n: string): string => (CATALOG[n] ? archOf(n) : ARCH_ALL_BASE.has(n) ? 'all' : 'amd64');
const suiteOf = (n: string, ctx: Ctx): string => poolOf(ctx.m, n).split('/')[0];

function installedTag(ctx: Ctx, n: string): string {
  if (!isInstalled(ctx.m, n)) return '';
  return autoInstalled(ctx.m).has(n) ? '[installed,automatic]' : '[installed]';
}

export function globRe(pat: string): RegExp {
  return new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
}

async function cmdList(c: Run): Promise<number> {
  const { ctx, o } = c;
  const m = ctx.m;
  c.say('Listing... Done\n');
  const pats = o.names.map(globRe);
  const ok = (n: string) => !pats.length || pats.some((p) => p.test(n));
  const lines: string[] = [];
  if (o.upgradable) {
    for (const u of upgradeList(m)) if (ok(u.name)) lines.push(`${u.name}/${u.pool.split('/')[0]} ${u.to} ${u.arch} [upgradable from: ${u.from}]`);
  } else if (o.installed) {
    for (const n of Object.keys(m.s.packages).sort()) if (ok(n)) lines.push(`${n}/${suiteOf(n, ctx)},now ${m.s.packages[n]} ${archFor(n)} ${installedTag(ctx, n)}`);
  } else {
    const names = new Set([...Object.keys(CATALOG).filter((n) => inRepo(m, n)), ...Object.keys(m.s.packages)]);
    for (const n of [...names].sort()) if (ok(n)) {
      const inst = isInstalled(m, n);
      lines.push(`${n}/${suiteOf(n, ctx)}${inst ? ',now' : ''} ${inst ? m.s.packages[n] : candidateVersion(m, n)} ${archFor(n)}${inst ? ' ' + installedTag(ctx, n) : ''}`);
    }
  }
  for (const l of lines) { c.say(l + '\n'); if (lines.length > 40) await ctx.tty.yield(); }
  return 0;
}

function cmdSearch(c: Run): number {
  const { ctx, o } = c;
  if (!o.names.length) { ctx.err('E: You must give at least one search pattern\n'); return 100; }
  const res = o.names.map((p) => { try { return new RegExp(p, 'i'); } catch { return new RegExp(p.replace(/[^\w ]/g, '\\$&'), 'i'); } });
  c.say(c.tool === 'apt-cache' ? '' : 'Sorting... Done\nFull Text Search... Done\n');
  const names = new Set([...Object.keys(CATALOG).filter((n) => inRepo(ctx.m, n)), ...Object.keys(ctx.m.s.packages)]);
  for (const n of [...names].sort()) {
    const text = `${n} ${descOf(n)}`;
    if (!res.every((r) => r.test(text))) continue;
    if (c.tool === 'apt-cache') { c.say(`${n} - ${descOf(n)}\n`); continue; }
    const inst = isInstalled(ctx.m, n);
    const ver = inst ? ctx.m.s.packages[n] : candidateVersion(ctx.m, n);
    c.say(`${n}/${suiteOf(n, ctx)}${inst ? ',now' : ''} ${ver} ${archFor(n)}${inst ? ' ' + installedTag(ctx, n) : ''}\n  ${descOf(n)}\n\n`);
  }
  return 0;
}

function cmdShow(c: Run): number {
  const { ctx, o } = c;
  const m = ctx.m;
  if (!o.names.length) { ctx.err('E: No packages found\n'); return 100; }
  let bad = 0;
  for (const raw of o.names) {
    const n = parseSpec(raw).name;
    const p = CATALOG[n];
    if (!p && !isInstalled(m, n)) { ctx.err(`N: Unable to locate package ${n}\n`); bad++; continue; }
    const ver = candidateVersion(m, n) ?? '';
    const pool = poolOf(m, n);
    const section = p?.section ?? 'admin';
    const lines = [
      `Package: ${n}`, `Version: ${ver}`, 'Priority: optional',
      `Section: ${pool.includes('universe') ? 'universe/' : ''}${section}`,
      'Origin: Ubuntu', 'Maintainer: Ubuntu Developers <ubuntu-devel-discuss@lists.ubuntu.com>',
      'Bugs: https://bugs.launchpad.net/ubuntu/+filebug',
      `Installed-Size: ${p?.size ?? '1,024 kB'}`,
    ];
    if (depsOf(m, n).length) lines.push(`Depends: ${depsOf(m, n).join(', ')}`);
    if (suggestsOf(m, n).length) lines.push(`Suggests: ${suggestsOf(m, n).join(', ')}`);
    lines.push(`Download-Size: ${p?.dl ?? '0 B'}`);
    if (isInstalled(m, n)) lines.push(`APT-Manual-Installed: ${autoInstalled(m).has(n) ? 'no' : 'yes'}`);
    lines.push(`APT-Sources: ${sourceOf(m, n)} ${pool} amd64 Packages`, `Description: ${descOf(n)}`, ` ${descOf(n)}.`, '');
    c.say(lines.join('\n') + '\n');
  }
  if (bad) { ctx.err('E: No packages found\n'); return 100; }
  return 0;
}

function cmdPolicy(c: Run): number {
  const { ctx, o } = c;
  const m = ctx.m;
  if (!o.names.length) { c.say('Package files:\n'); return 0; }
  for (const raw of o.names) {
    const n = parseSpec(raw).name;
    if (!CATALOG[n] && !isInstalled(m, n)) continue;
    const cand = candidateVersion(m, n) ?? '';
    const inst = m.s.packages[n];
    const pool = poolOf(m, n);
    const src = sourceOf(m, n);
    c.say(`${n}:\n  Installed: ${inst ?? '(none)'}\n  Candidate: ${cand}\n  Version table:\n`);
    c.say(`${inst === cand ? ' *** ' : '     '}${cand} 500\n        500 ${src} ${pool} amd64 Packages\n`);
    if (inst && inst !== cand) c.say(` *** ${inst} 100\n        100 /var/lib/dpkg/status\n`);
  }
  return 0;
}

// ---------- main ----------

const HELP = `${APT_VERSION}
Usage: apt [options] command

apt is a commandline package manager and provides commands for
searching and managing as well as querying information about packages.
It provides the same functionality as the specialized APT tools,
like apt-get and apt-cache, but enables options more suitable for
interactive use by default.

Most used commands:
  list - list packages based on package names
  search - search in package descriptions
  show - show package details
  install - install packages
  reinstall - reinstall packages
  remove - remove packages
  autoremove - Remove automatically all unused packages
  update - update list of available packages
  upgrade - upgrade the system by installing/upgrading packages
  full-upgrade - upgrade the system by removing/installing/upgrading packages
  edit-sources - edit the source information file
  satisfy - satisfy dependency strings

See apt(8) for more information about the available commands.
Configuration options and syntax is detailed in apt.conf(5).
Information about how to configure sources can be found in sources.list(5).
Package and version choices can be influenced using apt_preferences(5).
Security details are available in apt-secure(8).
                                        This APT has Super Cow Powers.
`;

const GET_HELP = `${APT_VERSION}
Usage: apt-get [options] command
       apt-get [options] install|remove pkg1 [pkg2 ...]
       apt-get [options] source pkg1 [pkg2 ...]

apt-get is a command line interface for retrieval of packages
and information about them from authenticated sources and
for installation, upgrade and removal of packages together
with their dependencies.

Most used commands:
  update - Retrieve new lists of packages
  upgrade - Perform an upgrade
  install - Install new packages (pkg is libc6 not libc6.deb)
  reinstall - Reinstall packages (pkg is libc6 not libc6.deb)
  remove - Remove packages
  purge - Remove packages and config files
  autoremove - Remove automatically all unused packages
  dist-upgrade - Distribution upgrade, see apt-get(8)
  dselect-upgrade - Follow dselect selections
  build-dep - Configure build-dependencies for source packages
  satisfy - Satisfy dependency strings
  clean - Erase downloaded archive files
  autoclean - Erase old downloaded archive files
  check - Verify that there are no broken dependencies
  source - Download source archives
  download - Download the binary package into the current directory
  changelog - Download and display the changelog for the given package

See apt-get(8) for more information about the available commands.
Configuration options and syntax is detailed in apt.conf(5).
Information about how to configure sources can be found in sources.list(5).
Package and version choices can be influenced using apt_preferences(5).
Security details are available in apt-secure(8).
`;

async function aptMain(ctx: Ctx, tool: Tool): Promise<number> {
  const o = parse(ctx);
  if (typeof o === 'number') return o;
  if (o.rest.includes('--version')) { ctx.out(`${APT_VERSION}\n`); return 0; }
  if (o.rest.includes('--help') || o.sub === null) { ctx.out(tool === 'apt' ? HELP : GET_HELP); return o.sub === null && !o.rest.includes('--help') && tool !== 'apt' ? 1 : 0; }
  if (!TOOL_CMDS[tool].includes(o.sub)) { ctx.err(`E: Invalid operation ${o.sub}\n${didYouMeanLine(o.sub, TOOL_CMDS[tool])}`); return 100; }
  const quiet = o.quiet >= 2;
  const run: Run = { ctx, tool, o, say: (s) => { if (!quiet) ctx.out(s); } };
  if (tool === 'apt' && ctx.isatty === false) ctx.err(WARNING);
  if (ROOT_CMDS.has(o.sub) && ctx.cred.uid !== 0 && !o.simulate) {
    if (o.sub === 'update') { run.say(`Reading package lists...${doneOf(run)}\n`); ctx.err(LISTS_LOCK_ERR); } else ctx.err(LOCK_ERR);
    return 100;
  }
  switch (o.sub) {
    case 'update': return cmdUpdate(run);
    case 'upgrade': return cmdUpgrade(run);
    case 'full-upgrade': case 'dist-upgrade': return cmdUpgrade(run);
    case 'install': return cmdInstall(run);
    case 'reinstall': return cmdInstall(run, true);
    case 'remove': return cmdRemove(run, o.purge);
    case 'purge': return cmdRemove(run, true);
    case 'autoremove': return cmdAutoremove(run, o.purge);
    case 'autopurge': return cmdAutoremove(run, true);
    case 'clean': case 'autoclean': return 0;
    case 'check': await prelude(run); return 0;
    case 'list': return cmdList(run);
    case 'search': return cmdSearch(run);
    case 'show': return cmdShow(run);
    case 'policy': return cmdPolicy(run);
    case 'edit-sources': ctx.note('edit-sources is not simulated; edit /etc/apt/sources.list.d/ubuntu.sources directly'); return 1;
    default:
      ctx.note(`apt ${o.sub} is not simulated in this lab`);
      return 1;
  }
}

register('apt', (ctx) => aptMain(ctx, 'apt'), { pkg: 'apt' });
register('apt-get', (ctx) => aptMain(ctx, 'apt-get'), { pkg: 'apt' });
register('apt-cache', (ctx) => aptMain(ctx, 'apt-cache'), { pkg: 'apt' });
