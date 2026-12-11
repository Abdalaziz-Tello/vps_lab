// ls: long format, colours (LS_COLORS defaults), columns when stdout is a terminal.
import type { Ctx, FsNode } from '../types';
import { register } from '../shell/registry';
import { gnuInvalid, parseFlags } from '../core/flags';
import { getUserById, groupNameOf } from '../core/users';
import { q, cq, abs, emitRead, fsTry, sizeOf, lsDate, modeString, joinPath, flagProblems } from './util';

const ARCHIVE = /\.(tar|tgz|gz|zip|bz2|xz|zst|deb|rpm|7z|rar|jar|z|lz|lzma|txz|tbz2?)$/i;
const IMAGE = /\.(jpe?g|png|gif|svg|bmp|webp|ico)$/i;

function colorCode(n: FsNode, name: string): string | null {
  if (n.kind === 'link') return '01;36';
  if (n.kind === 'dir') {
    const ow = n.mode & 0o002, st = n.mode & 0o1000;
    if (ow && st) return '30;42';
    if (ow) return '34;42';
    if (st) return '37;44';
    return '01;34';
  }
  if (n.mode & 0o4000) return '37;41';
  if (n.mode & 0o2000) return '30;43';
  if (n.mode & 0o111) return '01;32';
  if (ARCHIVE.test(name)) return '01;31';
  if (IMAGE.test(name)) return '01;35';
  return null;
}

interface Entry { name: string; label: string; node: FsNode; target?: string }

export function humanSize(n: number): string {
  if (n < 1024) return String(n);
  const units = 'KMGTPE';
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  const r = v < 10 ? Math.ceil(v * 10) / 10 : Math.ceil(v);
  return (v < 10 ? r.toFixed(1) : String(r)) + units[i];
}

const blocksK = (n: FsNode): number => {
  if (n.kind === 'link') return 0;
  const s = sizeOf(n);
  return s === 0 ? 0 : Math.ceil(s / 4096) * 4;
};

async function lsMain(ctx: Ctx): Promise<number> {
  const f = parseFlags(ctx.argv.slice(1), {
    cmd: 'ls', known: 'laAhR1dtrF', real: 'SiksnuUXfcxCmgoGpqQLHbBvZ',
    long: ['all', 'almost-all', 'human-readable', 'recursive', 'directory', 'reverse', 'classify'],
    longOptional: ['color'],
    realLong: ['sort', 'time', 'si', 'inode', 'size', 'numeric-uid-gid', 'quote-name', 'hide', 'ignore', 'dereference', 'literal',
      'author', 'block-size', 'format', 'indicator-style', 'width', 'tabsize', 'full-time', 'file-type', 'context', 'zero', 'hyperlink',
      'time-style', 'dired', 'no-group', 'group-directories-first', 'escape', 'hide-control-chars', 'show-control-chars', 'kibibytes',
      'ignore-backups', 'dereference-command-line'],
    invalid: gnuInvalid('ls'),
  });
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const has = (a: string, b?: string) => f.flags.has(a) || (!!b && f.flags.has(b));
  const long = has('l'), all = has('a', 'all'), almost = has('A', 'almost-all'), human = has('h', 'human-readable');
  const rec = has('R', 'recursive'), dirOnly = has('d', 'directory'), byTime = has('t'), rev = has('r', 'reverse');
  const classify = has('F', 'classify');
  const cv = f.values.color;
  if (cv !== undefined && !['auto', 'always', 'never', 'yes', 'no', 'force', 'tty', 'if-tty', 'none'].includes(cv)) {
    ctx.err(`ls: invalid argument ${cq(cv)} for \u2018--color\u2019\nValid arguments are:\n  - \u2018always\u2019, \u2018yes\u2019, \u2018force\u2019\n  - \u2018never\u2019, \u2018no\u2019, \u2018none\u2019\n  - \u2018auto\u2019, \u2018tty\u2019, \u2018if-tty\u2019\nTry 'ls --help' for more information.\n`);
    return 2;
  }
  const tty = !!ctx.isatty;
  const color = f.flags.has('color') && (cv === undefined || ['always', 'yes', 'force'].includes(cv) || (['auto', 'tty', 'if-tty'].includes(cv) && tty));
  const columns = tty && !long && !has('1');
  const fs = ctx.m.fs;
  const now = ctx.m.now();
  let status = 0;

  const label = (e: { name: string; node: FsNode }): string => {
    let s = e.name;
    const c = color ? colorCode(e.node, e.name) : null;
    if (c) s = `\x1b[${c}m${s}\x1b[0m`;
    if (classify) s += e.node.kind === 'dir' ? '/' : e.node.kind === 'link' ? '@' : e.node.mode & 0o111 ? '*' : '';
    return s;
  };
  const plainLen = (e: Entry) => e.name.length + (classify && (e.node.kind === 'dir' || e.node.kind === 'link' || e.node.mode & 0o111) ? 1 : 0);

  const mk = (name: string, node: FsNode): Entry => {
    const e: Entry = { name, label: '', node };
    if (node.kind === 'link') e.target = node.target;
    e.label = label(e);
    return e;
  };

  const sortEntries = (es: Entry[]): Entry[] => {
    const out = [...es];
    if (byTime) out.sort((a, b) => b.node.mtime - a.node.mtime || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (rev) out.reverse();
    return out;
  };

  const render = (es: Entry[], showTotal: boolean): string => {
    if (long) {
      const rows = es.map((e) => {
        const o = getUserById(fs, e.node.uid)?.name ?? String(e.node.uid);
        const g = groupNameOf(fs, e.node.gid) ?? String(e.node.gid);
        const n = e.node;
        const links = n.kind === 'dir' ? 2 + Object.values(n.children).filter((c) => c.kind === 'dir').length : 1;
        const size = human ? humanSize(sizeOf(n)) : String(sizeOf(n));
        return { e, cols: [String(links), o, g, size], date: lsDate(n.mtime, now) };
      });
      const w = [0, 1, 2, 3].map((i) => Math.max(0, ...rows.map((r) => r.cols[i].length)));
      let s = '';
      if (showTotal) {
        const t = es.reduce((a, e) => a + blocksK(e.node), 0);
        s += `total ${human ? humanSize(t * 1024) : t}\n`;
      }
      for (const r of rows) {
        const [l, o, g, z] = r.cols;
        const nm = r.e.node.kind === 'link' ? `${r.e.label} -> ${r.e.target}` : r.e.label;
        s += `${modeString(r.e.node)} ${l.padStart(w[0])} ${o.padEnd(w[1])} ${g.padEnd(w[2])} ${z.padStart(w[3])} ${r.date} ${nm}\n`;
      }
      return s;
    }
    if (!es.length) return '';
    if (!columns) return es.map((e) => e.label + '\n').join('');
    const width = ctx.tty.cols || 80;
    const lens = es.map(plainLen);
    const n = es.length;
    for (let nc = Math.min(n, Math.max(1, Math.floor(width / 3))); nc >= 1; nc--) {
      const nr = Math.ceil(n / nc);
      const cols = Math.ceil(n / nr);
      const cw: number[] = [];
      for (let c = 0; c < cols; c++) cw.push(Math.max(...lens.slice(c * nr, c * nr + nr)));
      if (nc > 1 && cw.reduce((a, b) => a + b, 0) + 2 * (cols - 1) > width) continue;
      let s = '';
      for (let r = 0; r < nr; r++) {
        let line = '';
        for (let c = 0; c < cols; c++) {
          const i = c * nr + r;
          if (i >= n) break;
          const last = c === cols - 1 || (c + 1) * nr + r >= n;
          line += es[i].label + (last ? '' : ' '.repeat(cw[c] - lens[i] + 2));
        }
        s += line + '\n';
      }
      return s;
    }
    return es.map((e) => e.label + '\n').join('');
  };

  const args = f.args.length ? f.args : ['.'];
  const fileEntries: Entry[] = [];
  const dirs: { arg: string; node: FsNode }[] = [];
  for (const a of args) {
    const p = abs(ctx, a);
    const r = fsTry(() => fs.lstat(p, ctx.cred));
    if ('err' in r) { ctx.err(`ls: cannot access ${q(a)}: ${r.err}\n`); status = 2; continue; }
    let node = r.v;
    if (node.kind === 'link' && !long && !classify) {
      const t = fsTry(() => fs.stat(p, ctx.cred));
      if ('err' in t) { ctx.err(`ls: cannot access ${q(a)}: ${t.err}\n`); status = 2; continue; }
      node = t.v;
    }
    emitRead(ctx, a);
    if (node.kind === 'dir' && !dirOnly) dirs.push({ arg: a, node });
    else fileEntries.push(mk(a, node));
  }

  const out: string[] = [];
  if (fileEntries.length) out.push(render(sortEntries(fileEntries), false));
  const header = args.length > 1 || rec;
  let first = fileEntries.length === 0;
  const listDir = async (arg: string): Promise<void> => {
    if (ctx.tty.interrupted()) return;
    await ctx.tty.yield();
    const p = abs(ctx, arg);
    const names = fsTry(() => fs.readdir(p, ctx.cred));
    if (header) { if (!first) out.push('\n'); out.push(`${arg}:\n`); }
    first = false;
    if ('err' in names) {
      // An unreadable directory in the middle of a -R walk keeps its header, like GNU ls.
      ctx.err(`ls: cannot open directory ${q(arg)}: ${names.err}\n`);
      status = 2;
      return;
    }
    const es: Entry[] = [];
    if (all) {
      es.push(mk('.', fs.stat(p)));
      es.push(mk('..', fs.stat(fs.resolve('/', p + '/..'))));
    }
    for (const nm of names.v) {
      if (nm.startsWith('.') && !all && !almost) continue;
      es.push(mk(nm, fs.lstat(joinPath(p, nm))));
    }
    const sorted = sortEntries(es);
    out.push(render(sorted, true));
    if (rec) {
      for (const e of sorted) {
        if (e.node.kind === 'dir' && e.name !== '.' && e.name !== '..') await listDir(joinPath(arg, e.name));
      }
    }
  };
  for (const d of dirs) {
    await listDir(d.arg);
    if (out.join('').length > 0) { ctx.out(out.join('')); out.length = 0; }
  }
  if (out.length) ctx.out(out.join(''));
  return status;
}

register('ls', lsMain, { pkg: 'coreutils' });
