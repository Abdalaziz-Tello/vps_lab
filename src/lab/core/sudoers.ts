// /etc/sudoers (+ sudoers.d) parser and the authorization check sudo uses. Nothing is hard-coded:
// the `sudo` group gets its power from the `%sudo ALL=(ALL:ALL) ALL` line, as on a real server.
import type { Cred } from '../types';
import type { Vfs } from './vfs';
import { groupsOf } from './users';

const ROOT: Cred = { uid: 0, gid: 0, groups: [0] };

export interface CmdSpec { pattern: string; negated: boolean; nopasswd: boolean }
export interface Rule {
  who: string[]; host: string[];
  runasUsers: string[]; runasGroups: string[];
  cmds: CmdSpec[];
  file: string; line: number;
}
export interface Sudoers {
  rules: Rule[];
  /** Unscoped `Defaults` entries, e.g. `env_reset`, `secure_path="..."`. */
  defaults: string[];
  userAliases: Record<string, string[]>;
  cmndAliases: Record<string, CmdSpec[]>;
}
export type SudoersLoad =
  | { ok: true; sudoers: Sudoers }
  | { ok: false; errors: string[]; file?: string; line?: number };

export const DEFAULT_SECURE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/snap/bin';

const TAGS = new Set(['NOPASSWD', 'PASSWD', 'SETENV', 'NOSETENV', 'NOEXEC', 'EXEC', 'LOG_INPUT', 'NOLOG_INPUT', 'LOG_OUTPUT', 'NOLOG_OUTPUT', 'MAIL', 'NOMAIL', 'FOLLOW', 'NOFOLLOW', 'INTERCEPT', 'NOINTERCEPT']);

class SyntaxErr extends Error {}

function splitList(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length) { cur += s[i] + s[i + 1]; i++; continue; }
    if (c === ',') { out.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  out.push(cur.trim());
  return out;
}

const WHO_TOKEN = /^!?(?:ALL|%?[A-Za-z_][\w.-]*|%#\d+|#\d+|\+[\w.-]+|%:[\w.-]+)$/;

function parseWho(s: string): string[] {
  const toks = splitList(s);
  if (toks.some((t) => !WHO_TOKEN.test(t))) throw new SyntaxErr();
  return toks;
}

function parseCmds(rest: string, aliases: Record<string, CmdSpec[]>): { runasUsers: string[]; runasGroups: string[]; cmds: CmdSpec[] }[] {
  const groups: { runasUsers: string[]; runasGroups: string[]; cmds: CmdSpec[] }[] = [];
  let runasUsers = ['root'];
  let runasGroups: string[] = [];
  let nopasswd = false;
  let cur: { runasUsers: string[]; runasGroups: string[]; cmds: CmdSpec[] } | null = null;
  for (let item of splitList(rest)) {
    const ra = /^\(([^)]*)\)\s*/.exec(item);
    if (ra) {
      const [u, g] = ra[1].split(':');
      runasUsers = u?.trim() ? splitList(u).filter(Boolean) : ['root'];
      runasGroups = g?.trim() ? splitList(g).filter(Boolean) : [];
      if (runasUsers.some((x) => !WHO_TOKEN.test(x)) || runasGroups.some((x) => !WHO_TOKEN.test(x))) throw new SyntaxErr();
      item = item.slice(ra[0].length);
      cur = null;
    } else if (item.startsWith('(')) throw new SyntaxErr();
    for (;;) {
      const t = /^([A-Z_]+):\s*/.exec(item);
      if (!t) break;
      if (!TAGS.has(t[1])) throw new SyntaxErr();
      if (t[1] === 'NOPASSWD') nopasswd = true;
      if (t[1] === 'PASSWD') nopasswd = false;
      item = item.slice(t[0].length);
    }
    if (!item) throw new SyntaxErr();
    const negated = item.startsWith('!');
    const pattern = (negated ? item.slice(1) : item).trim();
    if (!pattern) throw new SyntaxErr();
    const ok = pattern === 'ALL' || pattern === 'sudoedit' || pattern.startsWith('sudoedit ') || pattern.startsWith('/') || /^[A-Z][A-Z0-9_]*$/.test(pattern);
    if (!ok) throw new SyntaxErr();
    if (/^[A-Z][A-Z0-9_]*$/.test(pattern) && pattern !== 'ALL' && !aliases[pattern]) throw new SyntaxErr();
    if (!cur) { cur = { runasUsers, runasGroups, cmds: [] }; groups.push(cur); }
    const aliased = aliases[pattern];
    if (aliased) cur.cmds.push(...aliased.map((c) => ({ ...c, negated: c.negated !== negated, nopasswd })));
    else cur.cmds.push({ pattern, negated, nopasswd });
  }
  return groups;
}

interface ParseCtx { sudoers: Sudoers; includes: string[] }

/** Parse one file's text. Returns the line number of the first syntax error, or null. */
function parseText(text: string, file: string, pc: ParseCtx): number | null {
  const physical = text.split('\n');
  for (let i = 0; i < physical.length; i++) {
    let line = physical[i];
    let end = i;
    while (line.endsWith('\\') && end + 1 < physical.length) { end++; line = line.slice(0, -1) + physical[end]; }
    const lineNo = end + 1;
    i = end;
    line = line.trim();
    if (!line) continue;
    const inc = /^(?:@|#)(include|includedir)\s+(\S+)\s*$/.exec(line);
    if (inc) { pc.includes.push(`${inc[1]} ${inc[2]}`); continue; }
    if (line.startsWith('#')) continue;
    line = line.replace(/\s#(?!\d).*$/, '').trim();
    try {
      parseLine(line, file, lineNo, pc.sudoers);
    } catch (e) {
      if (e instanceof SyntaxErr) return lineNo;
      throw e;
    }
  }
  return null;
}

function parseLine(line: string, file: string, lineNo: number, s: Sudoers): void {
  const def = /^Defaults(?:[:@!>][^\s]+)?\s+(.+)$/.exec(line);
  if (def) {
    if (/^Defaults[:@!>]/.test(line)) return; // scoped defaults: accepted, not listed
    s.defaults.push(...splitList(def[1]).filter(Boolean));
    return;
  }
  if (/^Defaults\b/.test(line)) throw new SyntaxErr();
  const al = /^(User_Alias|Runas_Alias|Host_Alias|Cmnd_Alias)\s+([A-Z][A-Z0-9_]*)\s*=\s*(.+)$/.exec(line);
  if (al) {
    if (al[1] === 'User_Alias') s.userAliases[al[2]] = parseWho(al[3]);
    else if (al[1] === 'Cmnd_Alias') s.cmndAliases[al[2]] = parseCmds(al[3], s.cmndAliases).flatMap((g) => g.cmds);
    return;
  }
  const m = /^(\S+(?:\s*,\s*\S+)*?)\s+([^\s=]+(?:\s*,\s*[^\s=]+)*)\s*=\s*(.*)$/.exec(line);
  if (!m || !m[3]) throw new SyntaxErr();
  const who = parseWho(m[1]);
  const host = splitList(m[2]);
  if (host.some((h) => !/^!?[A-Za-z0-9_.*-]+$/.test(h))) throw new SyntaxErr();
  for (const g of parseCmds(m[3], s.cmndAliases)) {
    s.rules.push({ who, host, runasUsers: g.runasUsers, runasGroups: g.runasGroups, cmds: g.cmds, file, line: lineNo });
  }
}

function rd(fs: Vfs, path: string): string | null {
  try { return fs.readFile(path, ROOT); } catch { return null; }
}

const TRAILER = ['sudo: no valid sudoers sources found, quitting', 'sudo: error initializing audit plugin sudoers_audit'];

/** Syntax-check text without loading it (visudo). Returns the first bad line number, or null. */
export function validateSudoers(text: string): number | null {
  return parseText(text, 'sudoers', { sudoers: emptySudoers(), includes: [] });
}

function emptySudoers(): Sudoers {
  return { rules: [], defaults: [], userAliases: {}, cmndAliases: {} };
}

/** Read /etc/sudoers and its includes the way sudo does at startup. */
export function loadSudoers(fs: Vfs): SudoersLoad {
  const sudoers = emptySudoers();
  const seen = new Set<string>();
  const loadFile = (path: string, top: boolean, depth: number): SudoersLoad | null => {
    if (depth > 20 || seen.has(path)) return null;
    seen.add(path);
    let node;
    try { node = fs.stat(path); } catch {
      if (top) return { ok: false, errors: [`sudo: unable to stat ${path}: No such file or directory`, ...TRAILER] };
      return null;
    }
    const bad = (why: string): SudoersLoad => ({ ok: false, errors: [`sudo: ${path} ${why}`, ...TRAILER] });
    if (node.kind !== 'file') return bad('is not a regular file');
    if (node.uid !== 0) return bad(`is owned by uid ${node.uid}, should be 0`);
    if (node.mode & 0o002) return bad('is world writable');
    if (node.mode & 0o020) return bad('is group writable');
    const text = rd(fs, path) ?? '';
    const pc: ParseCtx = { sudoers, includes: [] };
    const err = parseText(text, path, pc);
    if (err !== null) {
      return { ok: false, file: path, line: err, errors: [`sudo: parse error in ${path} near line ${err}`, ...TRAILER] };
    }
    for (const inc of pc.includes) {
      const [kind, target] = inc.split(' ');
      if (kind === 'include') {
        const r = loadFile(target, false, depth + 1);
        if (r) return r;
      } else {
        let names: string[] = [];
        try { names = fs.readdir(target, ROOT).sort(); } catch { /* no such dir */ }
        for (const n of names) {
          if (n.includes('.') || n.endsWith('~')) continue; // sudo ignores these
          const r = loadFile(`${target.replace(/\/$/, '')}/${n}`, false, depth + 1);
          if (r) return r;
        }
      }
    }
    return null;
  };
  const fail = loadFile('/etc/sudoers', true, 0);
  return fail ?? { ok: true, sudoers };
}

const matchList = (list: string[], test: (t: string) => boolean): boolean => {
  let hit = false;
  for (const raw of list) {
    const neg = raw.startsWith('!');
    const t = neg ? raw.slice(1) : raw;
    if (test(t)) hit = !neg;
  }
  return hit;
};

function whoMatches(s: Sudoers, who: string[], user: string, groups: string[]): boolean {
  return matchList(who, (t) => {
    if (t === 'ALL' || t === user) return true;
    if (t.startsWith('%')) return groups.includes(t.slice(1));
    const a = s.userAliases[t];
    return a ? whoMatches(s, a, user, groups) : false;
  });
}

const globToRe = (g: string, slash: boolean): RegExp =>
  new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, slash ? '.*' : '[^/]*').replace(/\?/g, slash ? '.' : '[^/]') + '$');

function cmdMatches(spec: string, path: string, args: string[]): boolean {
  if (spec === 'ALL') return true;
  const [p, ...rest] = spec.split(/\s+/);
  if (p.endsWith('/')) {
    if (path.slice(0, path.lastIndexOf('/') + 1) !== p) return false;
  } else if (!globToRe(p, false).test(path)) return false;
  if (!rest.length) return true;
  const want = rest.join(' ');
  if (want === '""') return args.length === 0;
  return globToRe(want, true).test(args.join(' '));
}

export interface Authz { allowed: boolean; nopasswd: boolean; hasRules: boolean }

/**
 * May `user` (with `groups` by name) run `path args` as `runas`? The last matching command entry
 * wins, like sudoers. `hasRules` = some rule applies to this user at all (for the "not in the sudoers file" text).
 */
export function authorize(
  s: Sudoers, user: string, groups: string[],
  runas: { user: string; group?: string }, path: string, args: string[], host = 'vps',
): Authz {
  let result: Authz = { allowed: false, nopasswd: false, hasRules: false };
  for (const r of s.rules) {
    if (!whoMatches(s, r.who, user, groups)) continue;
    if (!matchList(r.host, (h) => h === 'ALL' || h === host)) continue;
    result.hasRules = true;
    if (!matchList(r.runasUsers, (t) => t === 'ALL' || t === runas.user)) continue;
    if (runas.group && !matchList(r.runasGroups, (t) => t === 'ALL' || t === runas.group)) continue;
    for (const c of r.cmds) {
      if (cmdMatches(c.pattern, path, args)) result = { allowed: !c.negated, nopasswd: c.nopasswd, hasRules: true };
    }
  }
  return result;
}

/** True when sudoers loads and gives `user` the right to run anything as root. */
export function canSudo(fs: Vfs, user: string): boolean {
  const l = loadSudoers(fs);
  if (!l.ok) return false;
  return authorize(l.sudoers, user, groupsOf(fs, user), { user: 'root' }, '/bin/sh', []).allowed;
}

/** Lines for `sudo -l`: `    (ALL : ALL) ALL`. */
export function describeRules(s: Sudoers, user: string, groups: string[], host = 'vps'): string[] {
  const out: string[] = [];
  for (const r of s.rules) {
    if (!whoMatches(s, r.who, user, groups) || !matchList(r.host, (h) => h === 'ALL' || h === host)) continue;
    const u = r.runasUsers.length ? r.runasUsers.join(', ') : 'root';
    const runas = r.runasGroups.length ? `(${u} : ${r.runasGroups.join(', ')})` : `(${u})`;
    const tagged = r.cmds.map((c, i) => `${c.nopasswd && !(i > 0 && r.cmds[i - 1].nopasswd) ? 'NOPASSWD: ' : ''}${c.negated ? '!' : ''}${c.pattern}`);
    out.push(`    ${runas} ${tagged.join(', ')}`);
  }
  return out;
}

/** `Defaults` shown by `sudo -l`: `env_reset, mail_badpass, secure_path=/usr/local/sbin\:...`. */
export function listedDefaults(s: Sudoers): string {
  return s.defaults.map((d) => d.replace(/="([^"]*)"/, '=$1').replace(/:/g, '\\:')).join(', ');
}

export function securePath(s: Sudoers): string {
  for (const d of s.defaults) {
    const m = /^secure_path\s*=\s*"?([^"]*)"?$/.exec(d);
    if (m) return m[1];
  }
  return DEFAULT_SECURE_PATH;
}
