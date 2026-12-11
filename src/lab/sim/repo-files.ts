// Files of cloned repositories: writing them with repo refs, restoring unchanged ones after a load (they are not
// saved, see Machine.serialize), comparing the working tree with the clone, and moving it to another commit.
// Clones live on the server: these helpers always use m.hostFs, even while a container shell has swapped m.fs.
import type { FsNode, RepoFetcher, RepoFile, ServerState } from '../types';
import type { Machine } from '../core/machine';
import { sha256Hex } from '../core/sha256';

export type Repo = ServerState['repos'][number];
/** Path (relative to the clone) → content hash, for every file and symlink of the checked-out commit. */
export type Manifest = Map<string, string>;
type DirNode = Extract<FsNode, { kind: 'dir' }>;
interface Owner { uid: number; gid: number; umask: number }

/** What a binary file of the repository looks like in the lab: the lab downloads text files only. */
export const placeholder = (size: number): string => `[lab] binary file not downloaded (${size} bytes)\n`;
export const isPlaceholder = (data: string): boolean => /^\[lab\] binary file not downloaded \(\d+ bytes\)\n$/.test(data);

/** git checks out executables 0777 and other files 0666, minus the umask. */
export const fileMode = (tarMode: number, umask: number): number => ((tarMode & 0o111) ? 0o777 : 0o666) & ~umask;
export const contentOf = (f: RepoFile): string => f.data ?? placeholder(f.size ?? 0);
export const hashOf = (f: RepoFile): string => (f.link !== undefined ? `link:${f.link}` : sha256Hex(contentOf(f)));
export function nodeHash(n: FsNode): string | null {
  if (n.kind === 'file') return sha256Hex(n.data);
  if (n.kind === 'link') return `link:${n.target}`;
  return null;
}
export const manifestOf = (files: RepoFile[]): Manifest => new Map(files.map((f) => [f.path, hashOf(f)]));

const lstatOrNull = (m: Machine, p: string): FsNode | null => { try { return m.hostFs.lstat(p); } catch { return null; } };

/** Owner and umask the clone wrote with (older saves lack them: the clone directory's owner, umask 022). */
export function ownerOf(m: Machine, r: Repo): Owner {
  const root = lstatOrNull(m, r.path);
  return { uid: r.uid ?? root?.uid ?? 0, gid: r.gid ?? root?.gid ?? 0, umask: r.umask ?? 0o022 };
}

/** True when the node is exactly what the clone wrote at this place (so it can be dropped from the save and restored). */
export function isPristine(n: Extract<FsNode, { kind: 'file' }>, abs: string, r: Repo | undefined): boolean {
  const ref = n.repo;
  if (!ref || !r) return false;
  if (ref.path !== undefined && abs !== `${r.path}/${ref.path}`) return false;
  if (ref.mode !== undefined && n.mode !== ref.mode) return false;
  if (r.uid !== undefined && (n.uid !== r.uid || n.gid !== r.gid)) return false;
  return sha256Hex(n.data) === ref.sha256;
}

/**
 * Writes one repository file below the clone directory, bypassing permission checks (the caller decided). Missing
 * directories are created only when `mkdirs`; otherwise (a directory the student deleted) the file is skipped.
 */
export function putRepoFile(m: Machine, r: Repo, f: RepoFile, own: Owner, mkdirs: boolean): boolean {
  const root = lstatOrNull(m, r.path);
  if (!root || root.kind !== 'dir') return false;
  const segs = f.path.split('/');
  const name = segs.pop()!;
  let dir: DirNode = root;
  const t = m.now();
  for (const seg of segs) {
    let c: FsNode | undefined = Object.prototype.hasOwnProperty.call(dir.children, seg) ? dir.children[seg] : undefined;
    if (!c) {
      if (!mkdirs) return false;
      c = { kind: 'dir', mode: 0o777 & ~own.umask, uid: own.uid, gid: own.gid, mtime: t, children: {} };
      dir.children[seg] = c;
    }
    if (c.kind !== 'dir') return false;
    dir = c;
  }
  if (f.link !== undefined) {
    dir.children[name] = { kind: 'link', mode: 0o777, uid: own.uid, gid: own.gid, mtime: t, target: f.link };
    return true;
  }
  const data = contentOf(f);
  const mode = fileMode(f.mode, own.umask);
  dir.children[name] = { kind: 'file', mode, uid: own.uid, gid: own.gid, mtime: t, data, repo: { id: r.id, sha256: sha256Hex(data), path: f.path, mode } };
  return true;
}

/**
 * Restores the unchanged files of one clone after a load: the student's edits stay, deleted files stay deleted.
 * false = the repository could not be downloaded (the files stay missing). A clone whose directory is gone needs nothing.
 */
export async function hydrateRepo(m: Machine, r: Repo, fetchRepo: RepoFetcher): Promise<boolean> {
  const root = lstatOrNull(m, r.path);
  if (!root || root.kind !== 'dir') return true;
  let res;
  try { res = await fetchRepo(r.owner, r.repo, r.sha); } catch { return false; }
  if (!res.ok) return false;
  const own = ownerOf(m, r);
  const deleted = new Set(r.deleted);
  for (const f of res.files) {
    if (deleted.has(f.path) || lstatOrNull(m, `${r.path}/${f.path}`)) continue;
    putRepoFile(m, r, f, own, false);
  }
  m.repoFiles.set(r.id, manifestOf(res.files));
  r.deleted = []; // known again from the manifest; Machine.serialize recomputes it
  return true;
}

/** The repos list as saved: clones whose directory is gone are dropped; `deleted` is recomputed where the manifest is known. */
export function savedRepos(m: Machine): Repo[] {
  const out: Repo[] = [];
  for (const r of m.s.repos) {
    const root = lstatOrNull(m, r.path);
    if (!root || root.kind !== 'dir') continue;
    const man = m.repoFiles.get(r.id);
    out.push(man ? { ...r, deleted: [...man.keys()].filter((p) => !lstatOrNull(m, `${r.path}/${p}`)) } : r);
  }
  return out;
}

export interface WorkState { modified: string[]; deleted: string[]; untracked: string[] }

/** The working tree against the checked-out commit (paths relative to the clone, sorted). */
export function workState(m: Machine, r: Repo, man: Manifest): WorkState {
  const ws: WorkState = { modified: [], deleted: [], untracked: [] };
  const seen = new Set<string>();
  for (const [abs, node] of m.hostFs.walk(r.path)) {
    const rel = abs.slice(r.path.length + 1);
    if (!rel || rel === '.git' || rel.startsWith('.git/') || node.kind === 'dir') continue;
    const want = man.get(rel);
    if (want === undefined) { ws.untracked.push(rel); continue; }
    seen.add(rel);
    const ref = node.kind === 'file' ? node.repo : undefined;
    const modeChanged = node.kind === 'file' && ref?.mode !== undefined && ((node.mode ^ ref.mode) & 0o100) !== 0;
    if (nodeHash(node) !== want || modeChanged) ws.modified.push(rel);
  }
  for (const p of man.keys()) if (!seen.has(p)) ws.deleted.push(p);
  ws.deleted.sort();
  return ws;
}

export interface UpdatePlan {
  /** Paths whose content differs between the two commits. */
  changed: string[];
  /** Local changes the update would overwrite. */
  conflicts: string[];
  /** Untracked files the update would overwrite. */
  untracked: string[];
  /** Local changes that are kept (not touched by the update). */
  kept: string[];
}

export function planUpdate(m: Machine, r: Repo, oldMan: Manifest, files: RepoFile[]): UpdatePlan {
  const newMan = manifestOf(files);
  const ws = workState(m, r, oldMan);
  const local = new Set([...ws.modified, ...ws.deleted]);
  const changed = [...new Set([...oldMan.keys(), ...newMan.keys()])].filter((p) => oldMan.get(p) !== newMan.get(p)).sort();
  const plan: UpdatePlan = { changed, conflicts: [], untracked: [], kept: [] };
  for (const p of changed) {
    if (local.has(p)) plan.conflicts.push(p);
    else if (!oldMan.has(p)) {
      const n = lstatOrNull(m, `${r.path}/${p}`);
      if (n && n.kind !== 'dir' && nodeHash(n) !== newMan.get(p)) plan.untracked.push(p);
    }
  }
  plan.kept = [...local].filter((p) => !changed.includes(p)).sort();
  return plan;
}

/** Moves the working tree to `files` (a plan without conflicts); removed files' empty directories go too, as with git. */
export function applyUpdate(m: Machine, r: Repo, plan: UpdatePlan, files: RepoFile[], sha: string): void {
  const own = ownerOf(m, r);
  const byPath = new Map(files.map((f) => [f.path, f]));
  for (const p of plan.changed) {
    const f = byPath.get(p);
    if (f) { putRepoFile(m, r, f, own, true); continue; }
    const abs = `${r.path}/${p}`;
    const n = lstatOrNull(m, abs);
    if (!n || n.kind === 'dir') continue;
    m.hostFs.unlink(abs, { uid: 0, gid: 0, groups: [0] });
    pruneEmpty(m, r.path, p);
  }
  m.repoFiles.set(r.id, manifestOf(files));
  r.sha = sha;
  r.deleted = [];
}

function pruneEmpty(m: Machine, root: string, rel: string): void {
  const segs = rel.split('/');
  segs.pop();
  while (segs.length) {
    const abs = `${root}/${segs.join('/')}`;
    const n = lstatOrNull(m, abs);
    if (!n || n.kind !== 'dir' || Object.keys(n.children).length) return;
    m.hostFs.rmdir(abs, { uid: 0, gid: 0, groups: [0] });
    segs.pop();
  }
}
