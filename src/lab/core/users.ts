import type { Cred } from '../types';
import type { Vfs } from './vfs';

export interface PasswdEntry { name: string; uid: number; gid: number; gecos: string; home: string; shell: string }
export interface GroupEntry { name: string; gid: number; members: string[] }

const ROOT: Cred = { uid: 0, gid: 0, groups: [0] };
const NOBODY: Cred = { uid: 65534, gid: 65534, groups: [65534] };

/** Read a file as root; a missing/unreadable file is just empty (the student may have deleted it). */
function slurp(fs: Vfs, path: string): string {
  try { return fs.readFile(path, ROOT); } catch { return ''; }
}

function lines(text: string): string[] {
  return text.split('\n');
}

function parsePasswdLine(line: string): PasswdEntry | null {
  if (!line || line.startsWith('#')) return null;
  const f = line.split(':');
  if (f.length < 7 || !f[0]) return null;
  if (!/^\d+$/.test(f[2]) || !/^\d+$/.test(f[3])) return null;
  return { name: f[0], uid: Number(f[2]), gid: Number(f[3]), gecos: f[4], home: f[5], shell: f[6] };
}

function parseGroupLine(line: string): GroupEntry | null {
  if (!line || line.startsWith('#')) return null;
  const f = line.split(':');
  if (f.length < 4 || !f[0] || !/^\d+$/.test(f[2])) return null;
  return { name: f[0], gid: Number(f[2]), members: f[3] ? f[3].split(',').filter(Boolean) : [] };
}

export function listGroups(fs: Vfs): GroupEntry[] {
  return lines(slurp(fs, '/etc/group')).map(parseGroupLine).filter((g): g is GroupEntry => !!g);
}

export function listUsers(fs: Vfs): PasswdEntry[] {
  return lines(slurp(fs, '/etc/passwd')).map(parsePasswdLine).filter((u): u is PasswdEntry => !!u);
}
export function getUser(fs: Vfs, name: string): PasswdEntry | null {
  return listUsers(fs).find((u) => u.name === name) ?? null;
}
export function getUserById(fs: Vfs, uid: number): PasswdEntry | null {
  return listUsers(fs).find((u) => u.uid === uid) ?? null;
}

export function groupNameOf(fs: Vfs, gid: number): string | null {
  return listGroups(fs).find((g) => g.gid === gid)?.name ?? null;
}

/** Group names the user belongs to: primary group first, then supplementary. */
export function groupsOf(fs: Vfs, name: string): string[] {
  const gs = listGroups(fs);
  const out: string[] = [];
  const u = getUser(fs, name);
  if (u) {
    const primary = gs.find((g) => g.gid === u.gid);
    if (primary) out.push(primary.name);
  }
  for (const g of gs) if (g.members.includes(name) && !out.includes(g.name)) out.push(g.name);
  return out;
}

export function credOf(fs: Vfs, name: string): Cred {
  const u = getUser(fs, name);
  if (!u) return name === 'root' ? { ...ROOT, groups: [0] } : { ...NOBODY, groups: [65534] };
  const gs = listGroups(fs);
  const ids = [u.gid];
  for (const g of gs) if (g.members.includes(name) && !ids.includes(g.gid)) ids.push(g.gid);
  return { uid: u.uid, gid: u.gid, groups: ids };
}

export function isValidUsername(name: string): boolean {
  return name.length <= 32 && /^[a-z][-a-z0-9_]*$/.test(name);
}

function appendLine(fs: Vfs, path: string, line: string, mode?: number): void {
  const cur = slurp(fs, path);
  const sep = cur === '' || cur.endsWith('\n') ? '' : '\n';
  fs.writeFile(path, cur + sep + line + '\n', ROOT, { mode });
}

function nextFree(used: Set<number>, from: number, to: number): number {
  for (let n = from; n <= to; n++) if (!used.has(n)) return n;
  return to + 1;
}

export function addUser(
  fs: Vfs,
  o: { name: string; home?: string; createHome: boolean; shell: string; system?: boolean; gecos?: string; uid?: number; group?: string; homeMode?: number },
): PasswdEntry {
  if (getUser(fs, o.name)) throw new Error(`user '${o.name}' already exists`);
  const users = listUsers(fs);
  const gs = listGroups(fs);
  const [lo, hi] = o.system ? [100, 999] : [1000, 59999];
  const uid = o.uid ?? nextFree(new Set(users.map((u) => u.uid)), lo, hi);
  const existing = gs.find((g) => g.name === (o.group ?? o.name));
  let gid: number;
  if (existing) gid = existing.gid;
  else {
    const usedG = new Set(gs.map((g) => g.gid));
    gid = usedG.has(uid) ? nextFree(usedG, lo, hi) : uid;
    appendLine(fs, '/etc/group', `${o.name}:x:${gid}:`);
  }
  const home = o.home ?? (o.system ? '/nonexistent' : `/home/${o.name}`);
  const entry: PasswdEntry = { name: o.name, uid, gid, gecos: o.gecos ?? (o.system ? '' : ',,,'), home, shell: o.shell };
  appendLine(fs, '/etc/passwd', `${o.name}:x:${uid}:${gid}:${entry.gecos}:${home}:${o.shell}`, 0o644);
  appendLine(fs, '/etc/shadow', `${o.name}:!:${Math.floor(Date.now() / 86_400_000)}:0:99999:7:::`, 0o640);
  if (o.createHome) {
    const hm = o.homeMode ?? 0o750;
    fs.mkdir(home, ROOT, { parents: true, mode: hm });
    fs.chown(home, uid, gid, ROOT);
    fs.chmod(home, hm, ROOT);
    copySkel(fs, '/etc/skel', home, uid, gid);
  }
  return entry;
}

function copySkel(fs: Vfs, from: string, to: string, uid: number, gid: number): void {
  let names: string[];
  try { names = fs.readdir(from, ROOT); } catch { return; }
  for (const n of names) {
    const src = `${from}/${n}`;
    const dst = `${to}/${n}`;
    try {
      const node = fs.lstat(src);
      if (node.kind === 'dir') {
        fs.mkdir(dst, ROOT, { mode: node.mode });
        fs.chown(dst, uid, gid, ROOT);
        copySkel(fs, src, dst, uid, gid);
      } else if (node.kind === 'file') {
        fs.writeFile(dst, node.data, ROOT, { mode: node.mode });
        fs.chown(dst, uid, gid, ROOT);
      }
    } catch { /* skip anything odd */ }
  }
}

/** Adds `user` to `group` in /etc/group. Returns false if the group doesn't exist. */
export function addToGroup(fs: Vfs, user: string, group: string): boolean {
  const text = slurp(fs, '/etc/group');
  let found = false;
  const out = lines(text).map((line) => {
    const g = parseGroupLine(line);
    if (!g || g.name !== group || found) return line;
    found = true;
    if (g.members.includes(user)) return line;
    const f = line.split(':');
    f[3] = [...g.members, user].join(',');
    return f.join(':');
  });
  if (!found) return false;
  try { fs.writeFile('/etc/group', out.join('\n'), ROOT); } catch { return false; }
  return true;
}

const SALT_CHARS = './0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

async function digest(salt: string, plain: string): Promise<string> {
  const bytes = new TextEncoder().encode(salt + plain);
  const h = new Uint8Array(await crypto.subtle.digest('SHA-512', bytes));
  let bin = '';
  for (const b of h) bin += String.fromCharCode(b);
  return btoa(bin).replace(/=+$/, '').replace(/\+/g, '.');
}

export async function setPassword(fs: Vfs, user: string, plain: string): Promise<void> {
  const rnd = crypto.getRandomValues(new Uint8Array(16));
  const salt = Array.from(rnd, (b) => SALT_CHARS[b % 64]).join('');
  const hash = `$6$${salt}$${await digest(salt, plain)}`;
  const days = String(Math.floor(Date.now() / 86_400_000));
  let found = false;
  const out = lines(slurp(fs, '/etc/shadow')).map((line) => {
    const f = line.split(':');
    if (found || f[0] !== user || f.length < 2) return line;
    found = true;
    f[1] = hash;
    f[2] = days;
    return f.join(':');
  });
  const text = found ? out.join('\n') : null;
  if (text !== null) fs.writeFile('/etc/shadow', text, ROOT, { mode: 0o640 });
  else appendLine(fs, '/etc/shadow', `${user}:${hash}:${days}:0:99999:7:::`, 0o640);
}

export async function checkPassword(fs: Vfs, user: string, plain: string): Promise<boolean> {
  const line = lines(slurp(fs, '/etc/shadow')).find((l) => l.split(':')[0] === user);
  const hash = line?.split(':')[1] ?? '';
  const m = /^\$6\$([^$]+)\$(.+)$/.exec(hash);
  if (!m) return false;
  return (await digest(m[1], plain)) === m[2];
}

function writeGroups(fs: Vfs, edit: (g: GroupEntry, f: string[]) => string[] | null): void {
  const out: string[] = [];
  const text = slurp(fs, '/etc/group');
  if (!text) return;
  for (const line of lines(text)) {
    const g = parseGroupLine(line);
    if (!g) { out.push(line); continue; }
    const f = edit(g, line.split(':'));
    if (f) out.push(f.join(':'));
  }
  fs.writeFile('/etc/group', out.join('\n'), ROOT);
}

/** Removes `user` from the member list of `group`. Returns false if the user wasn't a member. */
export function removeFromGroup(fs: Vfs, user: string, group: string): boolean {
  let removed = false;
  writeGroups(fs, (g, f) => {
    if (g.name !== group || !g.members.includes(user)) return f;
    removed = true;
    f[3] = g.members.filter((m) => m !== user).join(',');
    return f;
  });
  return removed;
}

/** `usermod -G`: the user's supplementary groups become exactly `names` (primary group is untouched). */
export function setSupplementary(fs: Vfs, user: string, names: string[]): void {
  writeGroups(fs, (g, f) => {
    const members = g.members.filter((m) => m !== user);
    if (names.includes(g.name)) members.push(user);
    f[3] = members.join(',');
    return f;
  });
}

/** groupadd: returns the new entry, or null if the name exists / the gid is taken. */
export function addGroup(fs: Vfs, name: string, o: { gid?: number; system?: boolean } = {}): GroupEntry | null {
  const gs = listGroups(fs);
  if (gs.some((g) => g.name === name)) return null;
  const used = new Set(gs.map((g) => g.gid));
  if (o.gid !== undefined && used.has(o.gid)) return null;
  const [lo, hi] = o.system ? [100, 999] : [1000, 59999];
  const gid = o.gid ?? nextFree(used, lo, hi);
  appendLine(fs, '/etc/group', `${name}:x:${gid}:`);
  return { name, gid, members: [] };
}

/** groupdel: false if the group doesn't exist. */
export function removeGroup(fs: Vfs, name: string): boolean {
  let found = false;
  writeGroups(fs, (g, f) => {
    if (g.name === name) { found = true; return null; }
    return f;
  });
  return found;
}

/** Drops the user from passwd, shadow and every group; also deletes their same-named empty primary group. */
export function removeUser(fs: Vfs, name: string): void {
  const u = getUser(fs, name);
  const drop = (path: string, mode: number) => {
    const out = lines(slurp(fs, path)).filter((l) => l.split(':')[0] !== name);
    try { fs.writeFile(path, out.join('\n'), ROOT, { mode }); } catch { /* file gone */ }
  };
  drop('/etc/passwd', 0o644);
  drop('/etc/shadow', 0o640);
  writeGroups(fs, (g, f) => {
    if (u && g.name === name && g.gid === u.gid && g.members.every((m) => m === name)) return null;
    f[3] = g.members.filter((m) => m !== name).join(',');
    return f;
  });
}

/** `usermod -l`: the login name changes in passwd, shadow and every group member list (not the home or group names). */
export function renameUser(fs: Vfs, from: string, to: string): void {
  updatePasswd(fs, from, { name: to });
  let found = false;
  const out = lines(slurp(fs, '/etc/shadow')).map((line) => {
    const f = line.split(':');
    if (found || f[0] !== from || f.length < 2) return line;
    found = true;
    f[0] = to;
    return f.join(':');
  });
  if (found) fs.writeFile('/etc/shadow', out.join('\n'), ROOT, { mode: 0o640 });
  writeGroups(fs, (g, f) => {
    if (g.members.includes(from)) f[3] = g.members.map((m) => (m === from ? to : m)).join(',');
    return f;
  });
}

/** `groupmod -n` / `-g`: renames the group and/or changes its gid (users whose primary group it is follow the gid). */
export function changeGroup(fs: Vfs, name: string, change: { name?: string; gid?: number }): void {
  const old = listGroups(fs).find((g) => g.name === name);
  if (!old) return;
  writeGroups(fs, (g, f) => {
    if (g.name !== name) return f;
    if (change.name !== undefined) f[0] = change.name;
    if (change.gid !== undefined) f[2] = String(change.gid);
    return f;
  });
  if (change.gid === undefined) return;
  const out = lines(slurp(fs, '/etc/passwd')).map((line) => {
    const f = line.split(':');
    if (f.length < 7 || f[3] !== String(old.gid)) return line;
    f[3] = String(change.gid);
    return f.join(':');
  });
  fs.writeFile('/etc/passwd', out.join('\n'), ROOT);
}

/** Rewrites passwd fields of `user`. */
export function updatePasswd(fs: Vfs, user: string, change: Partial<Pick<PasswdEntry, 'gecos' | 'shell' | 'home' | 'name'>>): boolean {
  let found = false;
  const out = lines(slurp(fs, '/etc/passwd')).map((line) => {
    const f = line.split(':');
    if (found || f[0] !== user || f.length < 7) return line;
    found = true;
    if (change.gecos !== undefined) f[4] = change.gecos;
    if (change.home !== undefined) f[5] = change.home;
    if (change.shell !== undefined) f[6] = change.shell;
    if (change.name !== undefined) f[0] = change.name;
    return f.join(':');
  });
  if (found) fs.writeFile('/etc/passwd', out.join('\n'), ROOT);
  return found;
}

export interface ShadowEntry { name: string; hash: string; lastChange: string; min: string; max: string; warn: string }

export function getShadow(fs: Vfs, user: string): ShadowEntry | null {
  const f = lines(slurp(fs, '/etc/shadow')).find((l) => l.split(':')[0] === user)?.split(':');
  if (!f || f.length < 2) return null;
  return { name: f[0], hash: f[1], lastChange: f[2] ?? '', min: f[3] ?? '', max: f[4] ?? '', warn: f[5] ?? '' };
}

/** Changes the hash field of `user` in /etc/shadow (prefix `!` locks, `` clears). */
export function setShadowHash(fs: Vfs, user: string, edit: (hash: string) => string): boolean {
  let found = false;
  const out = lines(slurp(fs, '/etc/shadow')).map((line) => {
    const f = line.split(':');
    if (found || f[0] !== user || f.length < 2) return line;
    found = true;
    f[1] = edit(f[1]);
    return f.join(':');
  });
  if (found) fs.writeFile('/etc/shadow', out.join('\n'), ROOT, { mode: 0o640 });
  return found;
}
