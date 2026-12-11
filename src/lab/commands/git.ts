// git 2.43.0: clone of real public GitHub repositories (downloaded as a snapshot through the lab server, no history),
// status, log, pull, branch, checkout/switch, remote and config. What cannot be simulated says so with a `[lab]` note.
import type { Ctx, Cred, FsNode } from '../types';
import { FsError } from '../types';
import { register } from '../shell/registry';
import type { Machine } from '../core/machine';
import { configGetAll, configList, configSet, configUnset, splitName } from '../sim/gitconfig';
import {
  applyUpdate, contentOf, isPlaceholder, manifestOf, planUpdate, putRepoFile, workState,
} from '../sim/repo-files';
import type { Repo } from '../sim/repo-files';
import type { RepoFetchResult, RepoFile } from '../types';
import { emitLabLimit, repoTooLargeNote } from '../core/limits';

const ROOT: Cred = { uid: 0, gid: 0, groups: [0] };
const SHA_RE = /^[0-9a-f]{40}$/;
const short = (sha: string) => sha.slice(0, 7);
const GITHUB = 'https://github.com';
const NOT_A_REPO = 'fatal: not a git repository (or any of the parent directories): .git\n';

const lstat = (m: Machine, p: string): FsNode | null => { try { return m.fs.lstat(p); } catch { return null; } };
const readOr = (m: Machine, p: string, d = ''): string => { try { return m.fs.readFile(p, ROOT); } catch { return d; } };

// ---------- writing inside .git (as the clone's owner, whatever the permissions) ----------

interface Own { uid: number; gid: number; umask: number }
function mkdirp(m: Machine, dir: string, own: Own): void {
  if (m.fs.exists(dir)) return;
  const parent = dir.slice(0, dir.lastIndexOf('/')) || '/';
  mkdirp(m, parent, own);
  m.fs.mkdir(dir, ROOT, { mode: 0o777 & ~own.umask });
  m.fs.chown(dir, own.uid, own.gid, ROOT);
}
function put(m: Machine, path: string, data: string, own: Own): void {
  mkdirp(m, path.slice(0, path.lastIndexOf('/')), own);
  m.fs.writeFile(path, data, ROOT, { mode: 0o666 & ~own.umask });
  m.fs.chown(path, own.uid, own.gid, ROOT);
}
function ownOf(m: Machine, r: Repo): Own {
  const root = lstat(m, r.path);
  return { uid: r.uid ?? root?.uid ?? 0, gid: r.gid ?? root?.gid ?? 0, umask: r.umask ?? 0o022 };
}

function writeRefs(m: Machine, r: Repo, own: Own, branch: string, sha: string, headIsOrigin: boolean): void {
  const g = `${r.path}/.git`;
  put(m, `${g}/HEAD`, `ref: refs/heads/${branch}\n`, own);
  put(m, `${g}/refs/heads/${branch}`, `${sha}\n`, own);
  put(m, `${g}/refs/remotes/origin/${branch}`, `${sha}\n`, own);
  if (headIsOrigin) put(m, `${g}/refs/remotes/origin/HEAD`, `ref: refs/remotes/origin/${branch}\n`, own);
}

function configText(url: string, branch: string): string {
  return `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n`
    + `[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n`
    + `[branch "${branch}"]\n\tremote = origin\n\tmerge = refs/heads/${branch}\n`;
}

// ---------- finding the repository ----------

interface Found { r: Repo; root: string }
function findRepo(m: Machine, cwd: string): Found | null {
  let best: Repo | null = null;
  for (const r of m.s.repos) {
    if ((cwd === r.path || cwd.startsWith(`${r.path}/`)) && (!best || r.path.length > best.path.length)) {
      const g = lstat(m, `${r.path}/.git`);
      if (g && g.kind === 'dir') best = r;
    }
  }
  return best ? { r: best, root: best.path } : null;
}

function safeDirs(ctx: Ctx): string[] {
  return [...configGetAll(readOr(ctx.m, '/etc/gitconfig'), 'safe.directory'), ...configGetAll(readOr(ctx.m, `${ctx.home}/.gitconfig`), 'safe.directory')];
}

/** Common to every command inside a repository: found, and owned by the user (git's "dubious ownership"). */
function repoFor(ctx: Ctx): Found | number {
  const f = findRepo(ctx.m, ctx.m.fs.resolve(ctx.cwd, '.'));
  if (!f) { ctx.err(NOT_A_REPO); return 128; }
  const owner = lstat(ctx.m, f.root)?.uid ?? 0;
  const trusted = owner === ctx.cred.uid || (ctx.cred.uid === 0 && ctx.env.SUDO_UID === String(owner));
  if (!trusted && !safeDirs(ctx).some((d) => d === '*' || d.replace(/\/+$/, '') === f.root)) {
    ctx.err(`fatal: detected dubious ownership in repository at '${f.root}'\nTo add an exception for this directory, call:\n\n\tgit config --global --add safe.directory ${f.root}\n`);
    return 128;
  }
  return f;
}

// ---------- GitHub access ----------

/** `reason` of an `unavailable` result when no fetcher is set (this build of the lab has no internet access). */
const OFFLINE = 'offline';
const OFFLINE_NOTE = 'cloning from the internet is not available in this version of the lab.';

type Fetched = Extract<RepoFetchResult, { ok: true }>;
/** Prints the `[lab]` explanation of a failed download; false = the caller handles `not_found` itself. */
function explain(ctx: Ctx, res: Exclude<RepoFetchResult, { ok: true }>): void {
  if (res.error === 'too_large') {
    const size = { files: res.files, bytes: res.bytes, compressed: res.compressed };
    ctx.note(repoTooLargeNote(size));
    emitLabLimit({ kind: 'repo_too_large', ...size }); // the page explains it in the "Lab limits" popup
  } else if (res.error === 'empty') ctx.note('this repository has no commits yet, there is nothing to download.');
  else if (res.reason === OFFLINE) ctx.note(OFFLINE_NOTE);
  else ctx.note(`could not reach GitHub through the lab (${res.reason ?? 'unavailable'}). Try again in a moment.`);
}
async function download(ctx: Ctx, owner: string, repo: string, ref: string): Promise<RepoFetchResult> {
  const f = ctx.m.fetchRepo;
  if (!f) return { ok: false, error: 'unavailable', reason: OFFLINE };
  try { return await f(owner, repo, ref); } catch { return { ok: false, error: 'unavailable', reason: 'network error' }; }
}
const notFound = (ctx: Ctx, r: Repo) => ctx.err(`fatal: repository '${GITHUB}/${r.owner}/${r.repo}/' not found\n`);

// ---------- clone ----------

function parseUrl(u: string): { owner: string; repo: string } | 'ssh' | 'other' {
  const https = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(u);
  if (https) return { owner: https[1], repo: https[2] };
  if (/^(git@github\.com:|ssh:\/\/git@github\.com\/|git:\/\/github\.com\/)/.test(u)) return 'ssh';
  return 'other';
}

const baseName = (p: string) => p.replace(/\/+$/, '').split('/').pop() ?? p;

async function clone(ctx: Ctx, args: string[]): Promise<number> {
  let branch = '';
  const pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-b' || a === '--branch') branch = args[++i] ?? '';
    else if (a.startsWith('--branch=')) branch = a.slice(9);
    else if (a === '--depth' || a === '--origin' || a === '-o') i++;
    else if (a.startsWith('-')) continue; // --single-branch, -q, --depth=1 ...
    else pos.push(a);
  }
  if (!pos.length) { ctx.err('fatal: You must specify a repository to clone.\n\nusage: git clone [<options>] [--] <repo> [<dir>]\n'); return 129; }
  const url = pos[0];
  const parsed = parseUrl(url);
  const target = pos[1] ?? (parsed !== 'ssh' && parsed !== 'other' ? parsed.repo : baseName(url.replace(/\.git$/, '').replace(/^.*:/, '')));
  const m = ctx.m;
  const dest = m.fs.resolve(ctx.cwd, target);

  const existing = lstat(m, dest);
  if (existing && (existing.kind !== 'dir' || Object.keys(existing.children).length)) {
    ctx.err(`fatal: destination path '${target}' already exists and is not an empty directory.\n`);
    return 128;
  }
  // Create the work tree first, as git does: a permission problem shows before anything is downloaded.
  const made: string[] = [];
  if (!existing) {
    for (let p = dest; p !== '/' && !m.fs.exists(p); p = p.slice(0, p.lastIndexOf('/')) || '/') made.push(p);
    try { m.fs.mkdir(dest, ctx.cred, { parents: true, mode: 0o777 & ~ctx.umask }); } catch (e) {
      ctx.err(`fatal: could not create work tree dir '${target}': ${e instanceof FsError && e.code === 'EACCES' ? 'Permission denied' : 'Not a directory'}\n`);
      return 128;
    }
  }
  if (existing) {
    // An existing empty directory still has to be writable for the user (git creates .git inside it).
    try { m.fs.mkdir(`${dest}/.git`, ctx.cred, { mode: 0o777 & ~ctx.umask }); m.fs.rmdir(`${dest}/.git`, ctx.cred); } catch (e) {
      if (e instanceof FsError && e.code === 'EACCES') { ctx.err(`Cloning into '${target}'...\nfatal: could not create leading directories of '${dest}/.git': Permission denied\n`); return 128; }
    }
  }
  const cleanup = () => { for (const p of made) { try { m.fs.rmdir(p, ROOT); } catch { /* not empty or gone */ } } };

  ctx.err(`Cloning into '${target}'...\n`);
  if (parsed === 'ssh') {
    ctx.err('git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.\n');
    ctx.note('the lab cannot use SSH keys with GitHub. Clone with the HTTPS URL instead: git clone https://github.com/OWNER/REPO');
    cleanup();
    return 128;
  }
  if (parsed === 'other') {
    ctx.note('the lab can only clone public repositories from github.com (https://github.com/OWNER/REPO).');
    ctx.err(`fatal: unable to access '${url}': Could not resolve host\n`);
    cleanup();
    return 128;
  }

  const res = await download(ctx, parsed.owner, parsed.repo, branch);
  if (!res.ok) {
    cleanup();
    if (res.error === 'not_found') {
      if (branch) {
        const def = await download(ctx, parsed.owner, parsed.repo, '');
        if (def.ok) { ctx.err(`warning: Could not find remote branch ${branch} to clone.\nfatal: Remote branch ${branch} not found in upstream origin\n`); return 128; }
      }
      // Real git asks for credentials before it admits a repository is missing (it may be private).
      const who = await ctx.tty.readLine(`Username for '${GITHUB}': `);
      if (who === null) return 130;
      ctx.err(`remote: Repository not found.\nfatal: repository '${GITHUB}/${parsed.owner}/${parsed.repo}/' not found\n`);
      return 128;
    }
    if (res.error === 'unavailable' && res.reason === OFFLINE) {
      // what real git prints when the host cannot be resolved
      ctx.err(`fatal: unable to access '${url.replace(/\/+$/, '')}/': Could not resolve host: github.com\n`);
      ctx.note(OFFLINE_NOTE);
      return 128;
    }
    explain(ctx, res);
    ctx.err('fatal: clone failed\n');
    return 128;
  }

  const own: Own = { uid: ctx.cred.uid, gid: ctx.cred.gid, umask: ctx.umask };
  const checkedOut = res.ref || branch || 'main';
  m.s.repos = m.s.repos.filter((x) => x.path !== dest);
  const r: Repo = { id: dest, path: dest, owner: parsed.owner, repo: parsed.repo, ref: checkedOut, sha: res.sha, deleted: [], uid: own.uid, gid: own.gid, umask: own.umask, at: m.now() };
  m.s.repos.push(r);
  for (const f of res.files) putRepoFile(m, r, f, own, true);
  put(m, `${dest}/.git/config`, configText(url, checkedOut), own);
  writeRefs(m, r, own, checkedOut, res.sha, true);
  m.repoFiles.set(r.id, manifestOf(res.files));

  const dirs = new Set<string>();
  let bytes = 0;
  for (const f of res.files) {
    bytes += (f.data ?? '').length || f.size || 0;
    const segs = f.path.split('/');
    for (let i = 1; i < segs.length; i++) dirs.add(segs.slice(0, i).join('/'));
  }
  const n = res.files.length + dirs.size + 1;
  const kib = Math.max(1, Math.round(bytes / 1024));
  ctx.err(`remote: Enumerating objects: ${n}, done.\nremote: Counting objects: 100% (${n}/${n}), done.\nremote: Compressing objects: 100% (${n}/${n}), done.\n`
    + `remote: Total ${n} (delta 0), reused ${n} (delta 0), pack-reused 0\n`
    + `Receiving objects: 100% (${n}/${n}), ${kib} KiB | ${kib + 1} KiB/s, done.\n`);
  return 0;
}

// ---------- status ----------

function relTo(from: string, to: string): string {
  const a = from ? from.split('/') : [];
  const b = to.split('/');
  let i = 0;
  while (i < a.length && i < b.length - 1 && a[i] === b[i]) i++;
  return [...Array(a.length - i).fill('..'), ...b.slice(i)].join('/');
}

function ignoreMatcher(m: Machine, root: string): (rel: string) => boolean {
  const pats = readOr(m, `${root}/.gitignore`).split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith('!'));
  const res = pats.map((p) => {
    const anchored = p.startsWith('/') || p.replace(/\/$/, '').includes('/');
    const body = p.replace(/^\//, '').replace(/\/$/, '').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\0/g, '.*');
    return new RegExp(anchored ? `^${body}(/|$)` : `(^|/)${body}(/|$)`);
  });
  return (rel) => res.some((re) => re.test(rel));
}

function statusInfo(ctx: Ctx, f: Found) {
  const man = ctx.m.repoFiles.get(f.r.id);
  if (!man) return null;
  const ws = workState(ctx.m, f.r, man);
  const ignored = ignoreMatcher(ctx.m, f.root);
  const tracked = [...man.keys()];
  const untracked = new Set<string>();
  for (const p of ws.untracked) {
    if (ignored(p)) continue;
    const segs = p.split('/');
    let shown = p;
    for (let i = 1; i < segs.length; i++) {
      const d = segs.slice(0, i).join('/');
      if (!tracked.some((t) => t.startsWith(`${d}/`))) { shown = `${d}/`; break; }
    }
    untracked.add(shown);
  }
  const changes = [...ws.modified.map((p) => ({ p, k: 'modified' })), ...ws.deleted.map((p) => ({ p, k: 'deleted' }))].sort((a, b) => (a.p < b.p ? -1 : 1));
  return { changes, untracked: [...untracked].sort() };
}

const NOTHING_KNOWN = (ctx: Ctx) => { ctx.note('the files of this clone were not downloaded again yet (GitHub could not be reached when the lab loaded), so git cannot compare them.'); return 1; };

function status(ctx: Ctx, args: string[]): number {
  const f = repoFor(ctx);
  if (typeof f === 'number') return f;
  const info = statusInfo(ctx, f);
  if (!info) return NOTHING_KNOWN(ctx);
  const cwdRel = ctx.m.fs.resolve(ctx.cwd, '.').slice(f.root.length + 1);
  const shown = (p: string) => (p.endsWith('/') ? `${relTo(cwdRel, p.slice(0, -1))}/` : relTo(cwdRel, p));
  const r = f.r;
  const detached = SHA_RE.test(r.ref);
  if (args.some((a) => a === '-s' || a === '--short' || a === '-sb' || a === '-bs' || a === '--porcelain')) {
    if (args.some((a) => a === '-b' || a === '-sb' || a === '-bs' || a === '--branch')) ctx.out(`## ${r.ref}...origin/${r.ref}\n`);
    for (const c of info.changes) ctx.out(`${c.k === 'deleted' ? ' D' : ' M'} ${shown(c.p)}\n`);
    for (const u of info.untracked) ctx.out(`?? ${shown(u)}\n`);
    return 0;
  }
  ctx.out(detached ? `HEAD detached at ${short(r.sha)}\n` : `On branch ${r.ref}\nYour branch is up to date with 'origin/${r.ref}'.\n`);
  if (info.changes.length) {
    const del = info.changes.some((c) => c.k === 'deleted');
    ctx.out(`\nChanges not staged for commit:\n  (use "git add${del ? '/rm' : ''} <file>..." to update what will be committed)\n  (use "git restore <file>..." to discard changes in working directory)\n`);
    for (const c of info.changes) ctx.out(`\t${c.k === 'deleted' ? 'deleted: ' : 'modified:'}   ${shown(c.p)}\n`);
  }
  if (info.untracked.length) {
    ctx.out('\nUntracked files:\n  (use "git add <file>..." to include in what will be committed)\n');
    for (const u of info.untracked) ctx.out(`\t${shown(u)}\n`);
  }
  if (info.changes.length) ctx.out(`\nno changes added to commit (use "git add" and/or "git commit -a")\n`);
  else if (info.untracked.length) ctx.out('\nnothing added to commit but untracked files present (use "git add" to track)\n');
  else ctx.out('\nnothing to commit, working tree clean\n');
  return 0;
}

// ---------- log, branch, remote ----------

function log(ctx: Ctx, args: string[]): number {
  const f = repoFor(ctx);
  if (typeof f === 'number') return f;
  const r = f.r;
  const refs = SHA_RE.test(r.ref) ? 'HEAD' : `HEAD -> ${r.ref}, origin/${r.ref}, origin/HEAD`;
  if (args.includes('--oneline')) ctx.out(`${short(r.sha)} (${refs})\n`);
  else ctx.out(`commit ${r.sha} (${refs})\n`);
  ctx.note('history not downloaded: the lab fetches a snapshot of the files, so only the checked-out commit is listed.');
  return 0;
}

function remoteUrl(ctx: Ctx, f: Found): string {
  return configGetAll(readOr(ctx.m, `${f.root}/.git/config`), 'remote.origin.url')[0] ?? `${GITHUB}/${f.r.owner}/${f.r.repo}`;
}

function listRefs(m: Machine, dir: string, prefix = ''): string[] {
  let names: string[];
  try { names = m.fs.readdir(dir, ROOT); } catch { return []; }
  const out: string[] = [];
  for (const n of names.sort()) {
    const node = lstat(m, `${dir}/${n}`);
    if (node?.kind === 'dir') out.push(...listRefs(m, `${dir}/${n}`, `${prefix}${n}/`));
    else if (node) out.push(`${prefix}${n}`);
  }
  return out;
}

function branch(ctx: Ctx, args: string[]): number {
  const f = repoFor(ctx);
  if (typeof f === 'number') return f;
  const flags = args.filter((a) => a.startsWith('-'));
  const names = args.filter((a) => !a.startsWith('-'));
  if (names.length || flags.some((a) => !['-a', '--all', '-r', '--remotes', '-v', '-vv', '--list', '-l'].includes(a))) {
    ctx.note('only listing branches is simulated (git branch, -a, -r). Creating, renaming and deleting branches is not.');
    return 1;
  }
  const g = `${f.root}/.git`;
  const all = flags.includes('-a') || flags.includes('--all');
  const remotes = all || flags.includes('-r') || flags.includes('--remotes');
  const only = flags.includes('-r') || flags.includes('--remotes');
  const detached = SHA_RE.test(f.r.ref);
  if (!only) {
    const locals = listRefs(ctx.m, `${g}/refs/heads`);
    if (detached) ctx.out(`* (HEAD detached at ${short(f.r.sha)})\n`);
    for (const b of locals) ctx.out(`${b === f.r.ref ? '* ' : '  '}${b}\n`);
  }
  if (remotes) {
    const head = /^ref: refs\/remotes\/origin\/(.+)$/m.exec(readOr(ctx.m, `${g}/refs/remotes/origin/HEAD`))?.[1];
    if (head) ctx.out(`${only ? '  ' : '  remotes/'}origin/HEAD -> origin/${head}\n`);
    for (const b of listRefs(ctx.m, `${g}/refs/remotes/origin`).filter((x) => x !== 'HEAD')) ctx.out(`${only ? '  ' : '  remotes/'}origin/${b}\n`);
  }
  return 0;
}

function remote(ctx: Ctx, args: string[]): number {
  const f = repoFor(ctx);
  if (typeof f === 'number') return f;
  const url = remoteUrl(ctx, f);
  const sub = args.find((a) => !a.startsWith('-'));
  if (sub === 'get-url') { ctx.out(`${url}\n`); return 0; }
  if (sub) { ctx.note(`'git remote ${sub}' is not simulated; only git remote, git remote -v and git remote get-url are.`); return 1; }
  if (args.includes('-v') || args.includes('--verbose')) ctx.out(`origin\t${url} (fetch)\norigin\t${url} (push)\n`);
  else ctx.out('origin\n');
  return 0;
}

// ---------- pull, checkout, switch ----------

function lineDiff(a: string, b: string): { ins: number; del: number } {
  const x = a === '' ? [] : a.replace(/\n$/, '').split('\n');
  const y = b === '' ? [] : b.replace(/\n$/, '').split('\n');
  if (x.length * y.length > 4_000_000) return { ins: y.length, del: x.length };
  let prev = new Array<number>(y.length + 1).fill(0);
  for (let i = 1; i <= x.length; i++) {
    const cur = new Array<number>(y.length + 1).fill(0);
    for (let j = 1; j <= y.length; j++) cur[j] = x[i - 1] === y[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    prev = cur;
  }
  const common = prev[y.length];
  return { ins: y.length - common, del: x.length - common };
}

const modeStr = (f: RepoFile) => (f.link !== undefined ? '120000' : (f.mode & 0o111) ? '100755' : '100644');
const binSize = (d: string) => Number(/\((\d+) bytes\)/.exec(d)?.[1] ?? 0);

function diffSummary(oldFiles: Map<string, RepoFile>, newFiles: Map<string, RepoFile>, changed: string[]): string {
  const rows = changed.map((p) => {
    const o = oldFiles.get(p);
    const n = newFiles.get(p);
    const od = o ? contentOf(o) : '';
    const nd = n ? contentOf(n) : '';
    if ((o && (o.binary || isPlaceholder(od))) || (n && (n.binary || isPlaceholder(nd)))) return { p, bin: `Bin ${o ? binSize(od) : 0} -> ${n ? binSize(nd) : 0} bytes`, ins: 0, del: 0 };
    return { p, bin: '', ...lineDiff(o?.link !== undefined ? '' : od, n?.link !== undefined ? '' : nd) };
  });
  const nameW = Math.max(...rows.map((r) => r.p.length));
  const maxTotal = Math.max(...rows.map((r) => r.ins + r.del));
  const numW = String(maxTotal).length;
  const scale = maxTotal > 50 ? 50 / maxTotal : 1;
  let out = '';
  let ins = 0;
  let del = 0;
  for (const r of rows) {
    ins += r.ins; del += r.del;
    const bar = r.bin || `${String(r.ins + r.del).padStart(numW)} ${'+'.repeat(Math.ceil(r.ins * scale))}${'-'.repeat(Math.ceil(r.del * scale))}`;
    out += ` ${r.p.padEnd(nameW)} | ${bar}\n`;
  }
  out += ` ${rows.length} file${rows.length === 1 ? '' : 's'} changed`;
  if (ins || !del) out += `, ${ins} insertion${ins === 1 ? '' : 's'}(+)`;
  if (del) out += `, ${del} deletion${del === 1 ? '' : 's'}(-)`;
  out += '\n';
  for (const p of changed) {
    const o = oldFiles.get(p);
    const n = newFiles.get(p);
    if (!o && n) out += ` create mode ${modeStr(n)} ${p}\n`;
    else if (o && !n) out += ` delete mode ${modeStr(o)} ${p}\n`;
  }
  return out;
}

/** The files of the checked-out commit, downloaded again (by commit, so the result is stable). */
async function currentFiles(ctx: Ctx, r: Repo): Promise<Fetched | null> {
  const res = await download(ctx, r.owner, r.repo, r.sha);
  if (res.ok) return res;
  explain(ctx, res.error === 'not_found' ? { ok: false, error: 'unavailable', reason: 'the commit is no longer available' } : res);
  return null;
}

type MoveResult = 'ok' | 'conflict';
/** Moves the clone to `res`; prints git's refusal when local changes or untracked files are in the way. */
async function moveTo(ctx: Ctx, f: Found, res: Fetched, verb: 'merge' | 'checkout'): Promise<MoveResult> {
  const r = f.r;
  if (!ctx.m.repoFiles.has(r.id)) {
    const cur = await currentFiles(ctx, r);
    if (!cur) return 'conflict';
    ctx.m.repoFiles.set(r.id, manifestOf(cur.files));
  }
  const plan = planUpdate(ctx.m, r, ctx.m.repoFiles.get(r.id)!, res.files);
  const after = verb === 'merge' ? 'merge' : 'switch branches';
  if (plan.conflicts.length) {
    ctx.err(`error: Your local changes to the following files would be overwritten by ${verb}:\n${plan.conflicts.map((p) => `\t${p}\n`).join('')}Please commit your changes or stash them before you ${after}.\nAborting\n`);
    return 'conflict';
  }
  if (plan.untracked.length) {
    ctx.err(`error: The following untracked working tree files would be overwritten by ${verb}:\n${plan.untracked.map((p) => `\t${p}\n`).join('')}Please move or remove them before you ${after}.\nAborting\n`);
    return 'conflict';
  }
  applyUpdate(ctx.m, r, plan, res.files, res.sha);
  return 'ok';
}

async function pull(ctx: Ctx): Promise<number> {
  const f = repoFor(ctx);
  if (typeof f === 'number') return f;
  const r = f.r;
  if (SHA_RE.test(r.ref)) { ctx.err('You are not currently on a branch.\nPlease specify which branch you want to merge with.\nSee git-pull(1) for details.\n\n    git pull <remote> <branch>\n\n'); return 1; }
  const res = await download(ctx, r.owner, r.repo, r.ref);
  if (!res.ok) {
    if (res.error === 'not_found') { notFound(ctx, r); return 128; }
    explain(ctx, res);
    return 1;
  }
  if (res.sha === r.sha) { ctx.out('Already up to date.\n'); return 0; }
  const old = await currentFiles(ctx, r);
  if (!old) return 1;
  const oldSha = r.sha;
  ctx.err(`From ${remoteUrl(ctx, f).replace(/\.git$/, '')}\n   ${short(oldSha)}..${short(res.sha)}  ${r.ref.padEnd(10)} -> origin/${r.ref}\n`);
  ctx.out(`Updating ${short(oldSha)}..${short(res.sha)}\n`);
  ctx.m.repoFiles.set(r.id, manifestOf(old.files));
  const before = planUpdate(ctx.m, r, ctx.m.repoFiles.get(r.id)!, res.files).changed;
  if (await moveTo(ctx, f, res, 'merge') !== 'ok') return 1;
  const own = ownOf(ctx.m, r);
  writeRefs(ctx.m, r, own, r.ref, res.sha, false);
  ctx.out(`Fast-forward\n${diffSummary(new Map(old.files.map((x) => [x.path, x])), new Map(res.files.map((x) => [x.path, x])), before)}`);
  return 0;
}

async function checkout(ctx: Ctx, args: string[], isSwitch: boolean): Promise<number> {
  const f = repoFor(ctx);
  if (typeof f === 'number') return f;
  const r = f.r;
  const flags = args.filter((a) => a.startsWith('-') && a !== '--');
  const names = args.filter((a) => !a.startsWith('-'));
  if (flags.length || args.includes('--') || names.length !== 1) {
    ctx.note(`only 'git ${isSwitch ? 'switch' : 'checkout'} <existing branch, tag or commit>' is simulated: creating branches and restoring files are not.`);
    return 1;
  }
  const target = names[0];
  const g = `${f.root}/.git`;
  if (target === r.ref) { ctx.err(`Already on '${target}'\n`); return 0; }
  const localSha = readOr(ctx.m, `${g}/refs/heads/${target}`).trim();
  const res = await download(ctx, r.owner, r.repo, SHA_RE.test(localSha) ? localSha : target);
  if (!res.ok) {
    if (res.error === 'not_found') {
      if (isSwitch) ctx.err(`fatal: invalid reference: ${target}\n`);
      else ctx.err(`error: pathspec '${target}' did not match any file(s) known to git\n`);
      return isSwitch ? 128 : 1;
    }
    explain(ctx, res);
    return 1;
  }
  if (await moveTo(ctx, f, res, 'checkout') !== 'ok') return 1;
  const own = ownOf(ctx.m, r);
  const isNew = !SHA_RE.test(localSha);
  r.ref = target;
  put(ctx.m, `${g}/HEAD`, SHA_RE.test(target) ? `${target}\n` : `ref: refs/heads/${target}\n`, own);
  if (!SHA_RE.test(target)) {
    put(ctx.m, `${g}/refs/heads/${target}`, `${res.sha}\n`, own);
    put(ctx.m, `${g}/refs/remotes/origin/${target}`, `${res.sha}\n`, own);
  }
  if (SHA_RE.test(target)) ctx.err(`Note: switching to '${target}'.\n\nYou are in 'detached HEAD' state.\n\nHEAD is now at ${short(res.sha)}\n`);
  else if (isNew) ctx.out(`branch '${target}' set up to track 'origin/${target}'.\nSwitched to a new branch '${target}'\n`);
  else ctx.out(`Switched to branch '${target}'\nYour branch is up to date with 'origin/${target}'.\n`);
  return 0;
}

// ---------- config ----------

function config(ctx: Ctx, args: string[]): number {
  let scope: 'global' | 'system' | 'local' | null = null;
  let mode: 'get' | 'get-all' | 'add' | 'unset' | 'list' | null = null;
  const pos: string[] = [];
  for (const a of args) {
    if (a === '--global') scope = 'global';
    else if (a === '--system') scope = 'system';
    else if (a === '--local') scope = 'local';
    else if (a === '--add') mode = 'add';
    else if (a === '--unset') mode = 'unset';
    else if (a === '--get') mode = 'get';
    else if (a === '--get-all') mode = 'get-all';
    else if (a === '-l' || a === '--list') mode = 'list';
    else if (a.startsWith('-') && a.length > 1) { ctx.note(`git config ${a} is not simulated.`); return 1; }
    else pos.push(a);
  }
  const globalPath = `${ctx.home}/.gitconfig`;
  let localPath: string | null = null;
  const needLocal = (): boolean => {
    const f = findRepo(ctx.m, ctx.m.fs.resolve(ctx.cwd, '.'));
    if (!f) { ctx.err('fatal: --local can only be used inside a git repository\n'); return false; }
    localPath = `${f.root}/.git/config`;
    return true;
  };
  const pathOf = (s: 'global' | 'system' | 'local'): string | null => (s === 'global' ? globalPath : s === 'system' ? '/etc/gitconfig' : localPath);
  if (scope === 'local' && !needLocal()) return 128;
  if (!scope) { const f = findRepo(ctx.m, ctx.m.fs.resolve(ctx.cwd, '.')); if (f) localPath = `${f.root}/.git/config`; }

  const readScopes = (): string[] => (scope ? [pathOf(scope)] : ['/etc/gitconfig', globalPath, localPath]).filter((p): p is string => !!p).map((p) => readOr(ctx.m, p));

  if (mode === 'list') { for (const t of readScopes()) for (const l of configList(t)) ctx.out(`${l}\n`); return 0; }
  const [name, value] = pos;
  if (!name) { ctx.err('usage: git config [<options>]\n'); return 129; }
  if (!splitName(name)) { ctx.err(`error: key does not contain a section: ${name}\n`); return 1; }
  const writing = mode === 'add' || mode === 'unset' || (mode === null && value !== undefined);
  if (!writing) {
    const vals = readScopes().flatMap((t) => configGetAll(t, name));
    if (!vals.length) return 1;
    ctx.out(mode === 'get-all' ? vals.map((v) => `${v}\n`).join('') : `${vals[vals.length - 1]}\n`);
    return 0;
  }
  const target = scope ?? 'local';
  if (target === 'local' && !localPath && !needLocal()) return 128;
  const path = pathOf(target)!;
  const file = readOr(ctx.m, path);
  try {
    if (mode === 'unset') {
      const next = configUnset(file, name);
      if (next === null) return 5;
      ctx.m.fs.writeFile(path, next, ctx.cred, { mode: 0o666 & ~ctx.umask });
    } else {
      if (value === undefined) { ctx.err('usage: git config [<options>]\n'); return 129; }
      ctx.m.fs.writeFile(path, configSet(file, name, value, mode === 'add'), ctx.cred, { mode: 0o666 & ~ctx.umask });
    }
  } catch (e) {
    if (e instanceof FsError && e.code === 'EACCES') { ctx.err(`error: could not lock config file ${path}: Permission denied\n`); return 255; }
    throw e;
  }
  return 0;
}

// ---------- entry ----------

const UNSIMULATED = new Set(['init', 'add', 'commit', 'push', 'fetch', 'merge', 'rebase', 'reset', 'stash', 'diff', 'show', 'tag', 'restore', 'rm', 'mv', 'clean', 'revert', 'cherry-pick', 'blame', 'submodule', 'bisect', 'reflog', 'rev-parse', 'ls-files']);

register('git', async (ctx) => {
  let args = ctx.argv.slice(1);
  let dir: string | null = null;
  while (args[0] === '-C' || args[0] === '--no-pager' || args[0] === '-P' || args[0]?.startsWith('--git-dir')) {
    if (args[0] === '-C') { dir = args[1] ?? null; args = args.slice(2); } else args = args.slice(1);
  }
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === undefined) {
    ctx.err('usage: git [-v | --version] [-h | --help] [-C <path>] [-c <name>=<value>]\n           [--exec-path[=<path>]] [--html-path] [--man-path] [--info-path]\n           <command> [<args>]\n');
    return 1;
  }
  if (sub === '--version' || sub === '-v' || sub === 'version') { ctx.out('git version 2.43.0\n'); return 0; }
  if (dir !== null) {
    const full = ctx.m.fs.resolve(ctx.cwd, dir);
    if (!ctx.m.fs.exists(full)) { ctx.err(`fatal: cannot change to '${dir}': No such file or directory\n`); return 128; }
    ctx = { ...ctx, cwd: full };
  }
  switch (sub) {
    case 'clone': return clone(ctx, rest);
    case 'config': return config(ctx, rest);
    case 'status': return status(ctx, rest);
    case 'log': return log(ctx, rest);
    case 'pull': return pull(ctx);
    case 'branch': return branch(ctx, rest);
    case 'checkout': return checkout(ctx, rest, false);
    case 'switch': return checkout(ctx, rest, true);
    case 'remote': return remote(ctx, rest);
    case '--help': case '-h': case 'help':
      ctx.note('git help is not available in the lab. See https://git-scm.com/docs');
      return 0;
    default:
      if (UNSIMULATED.has(sub)) {
        ctx.note(`'git ${sub}' is not simulated: the lab clones a snapshot of a repository and can pull, switch branches and show status, but it cannot make commits or push.`);
        return 1;
      }
      ctx.err(`git: '${sub}' is not a git command. See 'git --help'.\n`);
      return 1;
  }
}, { pkg: 'git', path: '/usr/bin/git' });
