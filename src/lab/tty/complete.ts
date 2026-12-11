// Tab completion candidates: command names for the first word, paths (through the Vfs) otherwise.
import { commandNames } from '../shell/registry';
import { BUILTINS } from '../shell/builtins';
import type { Shell } from '../shell/exec';
import { wordStart } from './line-editor';

const escapeWord = (s: string) => s.replace(/([ !"#$&'()*;<>?\\`|])/g, '\\$1');
const unescapeWord = (s: string) => s.replace(/\\(.)/g, '$1');

/** Whether the word starting at `start` is where a command name goes. */
function atCommandPosition(line: string, start: number): boolean {
  const before = line.slice(0, start).trimEnd();
  if (!before) return true;
  if (/[|;&(]$/.test(before)) return true;
  return /(^|[|;&(]\s*)(sudo|time|exec|nohup|xargs)$/.test(before);
}

export function makeCompleter(sh: Shell): (line: string, cursor: number) => Promise<string[]> {
  return async (line, cursor) => {
    const start = wordStart(line, cursor);
    const raw = line.slice(start, cursor);
    const word = unescapeWord(raw);
    const f = sh.top;
    const fs = sh.m.fs;
    if (atCommandPosition(line, start) && !word.includes('/')) {
      const names = new Set<string>([...Object.keys(BUILTINS), ...f.aliases.keys()]);
      for (const n of commandNames()) if (sh.isAvailable(n)) names.add(n);
      for (const d of (f.vars.PATH ?? '').split(':')) {
        if (!d) continue;
        try {
          for (const n of fs.readdir(d, f.cred)) names.add(n);
        } catch { /* missing or unreadable PATH entry */ }
      }
      return [...names].filter((n) => n.startsWith(word)).map(escapeWord);
    }
    // Path completion.
    const slash = word.lastIndexOf('/');
    let dirPart = slash >= 0 ? word.slice(0, slash + 1) : '';
    const base = word.slice(slash + 1);
    const home = f.vars.HOME || '/';
    let lookupDir = dirPart;
    if (word === '~') return ['~/'];
    if (lookupDir.startsWith('~/')) lookupDir = home + lookupDir.slice(1);
    const abs = fs.resolve(f.cwd, lookupDir || '.');
    let names: string[];
    try { names = fs.readdir(abs, f.cred); } catch { return []; }
    if (dirPart === '' && word.startsWith('~')) dirPart = '';
    const out: string[] = [];
    for (const n of names) {
      if (!n.startsWith(base)) continue;
      if (n.startsWith('.') && !base.startsWith('.')) continue;
      const full = abs === '/' ? `/${n}` : `${abs}/${n}`;
      let isDir = false;
      try { isDir = fs.stat(full, f.cred).kind === 'dir'; } catch { /* dangling link or no access */ }
      out.push(escapeWord(dirPart + n) + (isDir ? '/' : ''));
    }
    return out;
  };
}
