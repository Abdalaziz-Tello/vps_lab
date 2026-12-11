import type { Machine } from '../core/machine';

export interface PkgFile { data: string; mode?: number; link?: string; owner?: string /* 'user:group' */ }

export interface Pkg {
  version: string;
  /** Installed size as apt shows it, e.g. '1,573 kB'. */
  size: string;
  deps: string[];
  /** Commands the package ships: a bare name means /usr/bin/<name>, otherwise a full path. */
  bins: string[];
  files?: Record<string, PkgFile>;
  dirs?: string[];
  /** Started and enabled on install, as Debian does. A name without a dot is a `.service`. */
  services?: string[];
  users?: { name: string; home: string; system: true; shell?: string; groups?: string[] }[];
  groups?: string[];
  postInstall?(m: Machine): void;
  // Extras used by the apt output.
  /** Download size as apt shows it, e.g. '43.4 kB'. */
  dl?: string;
  /** `<suite>/<component>`, default `noble/main`. */
  pool?: string;
  arch?: 'amd64' | 'all';
  section?: string;
  desc?: string;
  suggests?: string[];
  /** Prints `Preconfiguring packages ...` (debconf questions). */
  preconf?: boolean;
  /** Text printed right after `Setting up <pkg> (<version>) ...`. */
  setupMsg?: string | ((m: Machine) => string);
  /** Only installable when this file exists (a third-party repo was added). */
  requires?: string;
}

const ROOT = { uid: 0, gid: 0, groups: [0] };

/** mkdir -p, then chown/chmod; used by postInstall hooks. */
export function mkdirOwned(m: Machine, path: string, owner: string, mode = 0o755): void {
  const [u, g] = owner.split(':');
  m.fs.mkdir(path, ROOT, { parents: true, mode });
  chownByName(m, path, u, g);
  m.fs.chmod(path, mode, ROOT);
}

export function chownByName(m: Machine, path: string, user: string, group: string): void {
  const uid = lookupId(m, '/etc/passwd', user);
  const gid = lookupId(m, '/etc/group', group);
  if (uid !== null && gid !== null) m.fs.chown(path, uid, gid, ROOT);
}

function lookupId(m: Machine, file: string, name: string): number | null {
  let text = '';
  try { text = m.fs.readFile(file, ROOT); } catch { return null; }
  for (const l of text.split('\n')) {
    const f = l.split(':');
    if (f[0] === name && /^\d+$/.test(f[2] ?? '')) return Number(f[2]);
  }
  return null;
}

export function touchLog(m: Machine, path: string, owner: string, mode: number): void {
  try { m.fs.writeFile(path, '', ROOT, { mode }); } catch { return; }
  const [u, g] = owner.split(':');
  chownByName(m, path, u, g);
}

