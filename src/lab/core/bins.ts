// Placeholder executables: one file per command a package ships.
import type { Cred } from '../types';
import type { Machine } from './machine';
import { BIN_MARKER } from '../shell/registry';

const ROOT: Cred = { uid: 0, gid: 0, groups: [0] };

export type Bin = { name: string; path: string };

/** Create one placeholder executable (0755 root:root) per command; strings mean `${dir}/${name}`. */
export function seedBins(m: Machine, bins: (string | Bin)[], dir = '/usr/bin'): void {
  for (const b of bins) {
    const { name, path } = typeof b === 'string' ? { name: b, path: `${dir}/${b}` } : b;
    try {
      m.fs.mkdir(path.slice(0, path.lastIndexOf('/')) || '/', ROOT, { parents: true });
      m.fs.writeFile(path, `${BIN_MARKER}${name}\n`, ROOT, { mode: 0o755 });
      m.fs.chmod(path, 0o755, ROOT);
    } catch { /* a student-made mess at that path: leave it */ }
  }
}
