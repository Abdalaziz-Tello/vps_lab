// Pathname expansion over the VFS. Patterns arrive from expand.ts with quoted characters
// backslash-escaped (`\*` is a literal star).
import type { Cred } from '../types';
import type { Vfs } from '../core/vfs';

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const reEsc = (c: string) => c.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
const CLASS = /^\[(!|\^)?(\]?[^\]]*)\]/;

/** True if the segment has an unescaped `*`, `?` or bracket class. */
export function hasGlob(seg: string): boolean {
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === '\\') { i++; continue; }
    if (c === '*' || c === '?') return true;
    if (c === '[' && CLASS.test(seg.slice(i))) return true;
  }
  return false;
}

export function unescapeGlob(seg: string): string {
  return seg.replace(/\\(.)/gs, '$1');
}

/** Regular expression for one path segment (no `/`). */
export function segmentRegExp(seg: string): RegExp {
  let r = '';
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (c === '\\' && i + 1 < seg.length) { r += reEsc(seg[++i]); continue; }
    if (c === '*') { r += '.*'; continue; }
    if (c === '?') { r += '.'; continue; }
    if (c === '[') {
      const m = CLASS.exec(seg.slice(i));
      if (m) {
        const body = m[2].replace(/\\(.)/g, '$1').replace(/[\\\]^]/g, '\\$&');
        r += `[${m[1] ? '^' : ''}${body}]`;
        i += m[0].length - 1;
        continue;
      }
    }
    r += reEsc(c);
  }
  return new RegExp(`^${r}$`, 's');
}

const join = (base: string, name: string) => (base === '' ? name : base.endsWith('/') ? base + name : `${base}/${name}`);

/**
 * Expand `pattern` against the file system as `cred`. Relative patterns are matched from `cwd`
 * and returned relative. Hidden names only match a segment that starts with `.`; results are
 * sorted in byte order. Returns [] when nothing matches (the caller keeps the word as typed).
 */
export function globMatch(fs: Vfs, cwd: string, cred: Cred, pattern: string): string[] {
  const abs = pattern.startsWith('/');
  const segs = pattern.split('/').filter((s) => s !== '');
  const dirOnly = pattern.endsWith('/') && segs.length > 0;
  let cands = [abs ? '/' : ''];
  for (const seg of segs) {
    if (!hasGlob(seg)) {
      const lit = unescapeGlob(seg);
      cands = cands.map((c) => join(c, lit));
      continue;
    }
    const re = segmentRegExp(seg);
    const showHidden = seg.startsWith('.') || seg.startsWith('\\.');
    const next: string[] = [];
    for (const c of cands) {
      let names: string[];
      try { names = fs.readdir(fs.resolve(cwd, c || '.'), cred); } catch { continue; }
      for (const n of names) {
        if (n.startsWith('.') && !showHidden) continue;
        if (re.test(n)) next.push(join(c, n));
      }
    }
    cands = next;
    if (!cands.length) return [];
  }
  const out: string[] = [];
  for (const c of cands) {
    try {
      const p = fs.resolve(cwd, c);
      if (dirOnly) {
        if (fs.stat(p, cred).kind === 'dir') out.push(c + '/');
      } else {
        fs.lstat(p, cred);
        out.push(c);
      }
    } catch { /* doesn't exist or not reachable */ }
  }
  return out.sort(cmp);
}
