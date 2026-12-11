// stat, file, du, df, basename, dirname, realpath, readlink, which, whereis.
import type { Ctx, FsNode } from '../types';
import { register } from '../shell/registry';
import { gnuInvalid, parseFlags } from '../core/flags';
import { getUserById, groupNameOf } from '../core/users';
import { deviceOf, strerror } from '../core/devices';
import { q, abs, fsTry, sizeOf, stamp, modeString, baseName, dirName, joinPath, flagProblems, nodeAt, emitRead } from './util';
import { humanSize } from './ls';

// ---------- stat ----------
function inode(p: string): number {
  let h = 7;
  for (let i = 0; i < p.length; i++) h = (h * 31 + p.charCodeAt(i)) % 1_000_003;
  return 131_072 + h;
}
const blocks512 = (n: FsNode) => (n.kind === 'link' || sizeOf(n) === 0 ? 0 : Math.ceil(sizeOf(n) / 4096) * 8);
const typeName = (n: FsNode) => n.kind === 'dir' ? 'directory' : n.kind === 'link' ? 'symbolic link' : n.data === '' ? 'regular empty file' : 'regular file';

register('stat', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), {
    cmd: 'stat', known: 'L', real: 'ft', withValue: 'c', long: ['dereference'], longWithValue: ['format'], realLong: ['file-system', 'terse'], invalid: gnuInvalid('stat'),
  });
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  if (!f.args.length) { ctx.err("stat: missing operand\nTry 'stat --help' for more information.\n"); return 1; }
  const fmt = f.values.c ?? f.values.format;
  const follow = f.flags.has('L') || f.flags.has('dereference');
  let st = 0;
  for (const a of f.args) {
    const p = abs(ctx, a);
    const r = fsTry(() => follow ? ctx.m.fs.stat(p, ctx.cred) : ctx.m.fs.lstat(p, ctx.cred));
    if ('err' in r) { ctx.err(`stat: cannot statx ${q(a)}: ${r.err}\n`); st = 1; continue; }
    const n = r.v;
    const user = getUserById(ctx.m.fs, n.uid)?.name ?? 'UNKNOWN';
    const grp = groupNameOf(ctx.m.fs, n.gid) ?? 'UNKNOWN';
    if (fmt !== undefined) {
      ctx.out(fmt.replace(/%([nsaAUGugFyYiNhdb%])/g, (_m, c: string) => ({
        n: a, N: n.kind === 'link' ? `'${a}' -> '${n.target}'` : `'${a}'`, s: String(sizeOf(n)), a: (n.mode & 0o7777).toString(8), A: modeString(n),
        U: user, G: grp, u: String(n.uid), g: String(n.gid), F: typeName(n), y: stamp(n.mtime), Y: String(Math.floor(n.mtime / 1000)),
        i: String(inode(p)), h: '1', d: '2049', b: String(blocks512(n)), '%': '%',
      }[c] ?? '')) + '\n');
      continue;
    }
    const name = n.kind === 'link' ? `${a} -> ${n.target}` : a;
    const mode = (n.mode & 0o7777).toString(8).padStart(4, '0');
    ctx.out(`  File: ${name}\n`
      + `  Size: ${String(sizeOf(n)).padEnd(10)}\tBlocks: ${String(blocks512(n)).padEnd(10)} IO Block: 4096   ${typeName(n)}\n`
      + `Device: 8,1\tInode: ${String(inode(p)).padEnd(10)}  Links: ${n.kind === 'dir' ? 2 : 1}\n`
      + `Access: (${mode}/${modeString(n)})  Uid: (${String(n.uid).padStart(5)}/${user.padStart(8)})   Gid: (${String(n.gid).padStart(5)}/${grp.padStart(8)})\n`
      + `Access: ${stamp(n.mtime)}\nModify: ${stamp(n.mtime)}\nChange: ${stamp(n.mtime)}\n Birth: -\n`);
  }
  return st;
}, { pkg: 'coreutils' });

// ---------- file ----------
export function describeContent(data: string, mode: number): string {
  if (data === '') return 'empty';
  if (data.startsWith('\x7fELF')) return 'ELF 64-bit LSB pie executable, x86-64, version 1 (SYSV), dynamically linked, interpreter /lib64/ld-linux-x86-64.so.2, stripped';
  if (data.startsWith('LABGZ')) return 'gzip compressed data, from Unix, original size modulo 2^32 ' + (data.length % 4096);
  if (data.startsWith('LABZIP')) return 'Zip archive data, at least v2.0 to extract, compression method=deflate';
  if (data.startsWith('LABTAR')) return 'POSIX tar archive (GNU)';
  const sh = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(data);
  const exec = mode & 0o111 ? ' executable' : '';
  const ascii = /^[\x00-\x7f]*$/.test(data);
  const text = ascii ? 'ASCII text' : 'Unicode text, UTF-8 text';
  const crlf = data.includes('\r\n') ? ', with CRLF line terminators' : '';
  const noNl = data.endsWith('\n') ? '' : ', with no line terminators';
  if (sh) {
    const interp = sh[1].endsWith('/env') ? sh[2] ?? '' : sh[1].slice(sh[1].lastIndexOf('/') + 1);
    const name = interp === 'bash' ? 'Bourne-Again shell script' : interp === 'sh' || interp === 'dash' ? 'POSIX shell script'
      : interp.startsWith('python') ? 'Python script' : interp === 'node' ? 'Node.js script' : `${interp} script`;
    return `${name}, ${text}${exec}`;
  }
  if (/^\s*[{[]/.test(data) && (() => { try { JSON.parse(data); return true; } catch { return false; } })()) return 'JSON text data';
  if (/^<!doctype html|^<html/i.test(data)) return `HTML document, ${text}${crlf}`;
  const longLine = data.split('\n').some((l) => l.length > 300) ? ', with very long lines (' + Math.max(...data.split('\n').map((l) => l.length)) + ')' : '';
  return `${text}${longLine}${crlf}${data.includes('\n') ? '' : noNl}`;
}

register('file', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), { cmd: 'file', known: 'bL', real: 'ikzsNpr', invalid: gnuInvalid('file') });
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  if (!f.args.length) { ctx.err("Usage: file [OPTION...] [FILE...]\nTry `file --help' for more information.\n"); return 1; }
  const brief = f.flags.has('b');
  const rows = f.args.map((a) => {
    const lab = (s: string) => (brief ? s : `${a}: ${s}`);
    const r = fsTry(() => ctx.m.fs.lstat(abs(ctx, a), ctx.cred));
    if ('err' in r) return lab(`cannot open \`${a}' (${r.err})`);
    const n = r.v;
    if (n.kind === 'link' && !f.flags.has('L')) return lab(`symbolic link to ${n.target}`);
    const t = fsTry(() => ctx.m.fs.stat(abs(ctx, a), ctx.cred));
    if ('err' in t) return lab(`cannot open \`${a}' (${t.err})`);
    const node = t.v;
    emitRead(ctx, a);
    if (node.kind === 'dir') return lab('directory');
    const dev = deviceOf(abs(ctx, a));
    if (dev === 'null') return lab('character special (1/3)');
    if (dev === 'zero') return lab('character special (1/5)');
    if (dev === 'random') return lab('character special (1/9)');
    return lab(describeContent(node.kind === 'file' ? node.data : '', node.mode));
  });
  const w = brief ? 0 : Math.max(...f.args.map((a) => a.length)) + 1;
  ctx.out(rows.map((r, i) => (brief ? r : r.replace(`${f.args[i]}: `, `${f.args[i]}:`.padEnd(w) + ' '))).join('\n') + '\n');
  return 0;
}, { pkg: 'file' });

// ---------- du ----------
const kb = (n: FsNode) => (n.kind === 'link' ? 0 : sizeOf(n) === 0 ? 0 : Math.ceil(sizeOf(n) / 4096) * 4);

register('du', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), {
    cmd: 'du', known: 'shac', real: 'bkmxLdDHSPBlTX0', long: ['summarize', 'human-readable', 'all', 'total'], longWithValue: ['max-depth'], withValue: 'd',
    realLong: ['apparent-size', 'bytes', 'si', 'one-file-system', 'dereference', 'exclude', 'time'], invalid: gnuInvalid('du'),
  });
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const has = (a: string, b: string) => f.flags.has(a) || f.flags.has(b);
  const human = has('h', 'human-readable');
  const summ = has('s', 'summarize');
  const showAll = has('a', 'all');
  const depthRaw = f.values['max-depth'] ?? f.values.d;
  const maxDepth = summ ? 0 : depthRaw !== undefined ? Number(depthRaw) : Infinity;
  const fmt = (k: number) => (human ? humanSize(k * 1024) : String(k));
  let st = 0, grand = 0;
  const walk = (disp: string, node: FsNode, depth: number): number => {
    let total = kb(node);
    if (node.kind === 'dir') {
      for (const nm of Object.keys(node.children).sort()) {
        const c = node.children[nm];
        const k = walk(joinPath(disp, nm), c, depth + 1);
        total += k;
      }
    }
    if ((node.kind === 'dir' && depth <= maxDepth) || (showAll && depth <= maxDepth) || depth === 0) ctx.out(`${fmt(total)}\t${disp}\n`);
    return total;
  };
  for (const a of f.args.length ? f.args : ['.']) {
    const r = fsTry(() => ctx.m.fs.lstat(abs(ctx, a), ctx.cred));
    if ('err' in r) { ctx.err(`du: cannot access ${q(a)}: ${r.err}\n`); st = 1; continue; }
    emitRead(ctx, a);
    grand += walk(a, r.v, 0);
  }
  if (has('c', 'total')) ctx.out(`${fmt(grand)}\ttotal\n`);
  return st;
}, { pkg: 'coreutils' });

// ---------- df ----------
function usedKb(ctx: Ctx): number {
  let bytes = 0;
  const walk = (n: FsNode) => {
    bytes += kb(n) * 1024;
    if (n.kind === 'dir') for (const c of Object.values(n.children)) walk(c);
  };
  walk(ctx.m.s.root);
  return Math.floor(2.1 * 1024 * 1024) + Math.ceil(bytes / 1024);
}

register('df', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), {
    cmd: 'df', known: 'hT', real: 'aikPlHxt', long: ['human-readable', 'print-type'], realLong: ['all', 'inodes', 'local', 'total', 'si'], invalid: gnuInvalid('df'),
  });
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  const human = f.flags.has('h') || f.flags.has('human-readable');
  const types = f.flags.has('T') || f.flags.has('print-type');
  const total = 25 * 1024 * 1024 - 1024 * 100;
  const used = usedKb(ctx);
  const rows: [string, string, number, number, string][] = [
    ['tmpfs', 'tmpfs', 99_200, 1_100, '/run'],
    ['/dev/root', 'ext4', total, used, '/'],
    ['tmpfs', 'tmpfs', 496_000, 0, '/dev/shm'],
    ['tmpfs', 'tmpfs', 5_120, 0, '/run/lock'],
    ['/dev/vda16', 'ext4', 901_000, 62_000, '/boot'],
    ['/dev/vda15', 'vfat', 106_800, 6_200, '/boot/efi'],
    ['tmpfs', 'tmpfs', 99_200, 12, '/run/user/0'],
  ];
  const sz = (k: number) => (human ? humanSize(k * 1024) : String(k));
  const hdr = ['Filesystem', ...(types ? ['Type'] : []), human ? 'Size' : '1K-blocks', 'Used', 'Avail', 'Use%', 'Mounted on'];
  const mkRow = (r: (typeof rows)[number]) => {
    const [fsn, ty, tot, u, mnt] = r;
    return [fsn, ...(types ? [ty] : []), sz(tot), sz(u), sz(tot - u), `${Math.ceil((u / tot) * 100)}%`, mnt];
  };
  let chosen = rows;
  let st = 0;
  if (f.args.length) {
    chosen = [];
    for (const a of f.args) {
      if (!nodeAt(ctx, a)) { ctx.err(`df: ${a}: ${strerror('ENOENT')}\n`); st = 1; continue; }
      const p = abs(ctx, a);
      // the mount holding the path: longest matching mount point
      const hit = rows.filter((r) => r[4] === '/' || p === r[4] || p.startsWith(r[4] + '/')).sort((x, y) => y[4].length - x[4].length)[0];
      if (!chosen.includes(hit)) chosen.push(hit);
    }
    if (!chosen.length) return st;
  }
  const all = [hdr, ...chosen.map(mkRow)];
  // real df pads to minimum widths: Filesystem 14, Size/Used/Avail 5, Use% 4
  const min = [14, ...(types ? [4] : []), 5, 5, 5, 4, 0];
  const w = hdr.map((_h, i) => Math.max(min[i], ...all.map((r) => r[i].length)));
  const left = new Set([0, hdr.length - 1, ...(types ? [1] : [])]);
  ctx.out(all.map((r) => r.map((c, i) => (left.has(i) ? c.padEnd(w[i]) : c.padStart(w[i]))).join(' ').trimEnd() + '\n').join(''));
  return st;
}, { pkg: 'coreutils' });

// ---------- basename / dirname ----------
register('basename', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), { cmd: 'basename', known: 'az', real: '', withValue: 's', long: ['multiple', 'zero'], longWithValue: ['suffix'], invalid: gnuInvalid('basename') });
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  if (!f.args.length) { ctx.err("basename: missing operand\nTry 'basename --help' for more information.\n"); return 1; }
  const multi = f.flags.has('a') || f.flags.has('multiple') || f.values.s !== undefined || f.values.suffix !== undefined;
  const suffix = f.values.s ?? f.values.suffix ?? (!multi && f.args.length === 2 ? f.args[1] : '');
  const names = multi ? f.args : [f.args[0]];
  if (!multi && f.args.length > 2) { ctx.err(`basename: extra operand ${q(f.args[2])}\nTry 'basename --help' for more information.\n`); return 1; }
  for (const n of names) {
    let b = baseName(n);
    if (suffix && b !== suffix && b.endsWith(suffix)) b = b.slice(0, -suffix.length);
    ctx.out(b + '\n');
  }
  return 0;
}, { pkg: 'coreutils' });

register('dirname', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), { cmd: 'dirname', known: 'z', real: '', long: ['zero'], invalid: gnuInvalid('dirname') });
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  if (!f.args.length) { ctx.err("dirname: missing operand\nTry 'dirname --help' for more information.\n"); return 1; }
  for (const a of f.args) ctx.out(dirName(a) + '\n');
  return 0;
}, { pkg: 'coreutils' });

// ---------- realpath / readlink ----------
/** Canonical absolute path, resolving symlinks; null when a component other than the last (or any, if `all`) is missing. */
export function canonical(ctx: Ctx, p: string, all: boolean): string | null {
  const queue = abs(ctx, p).split('/').filter(Boolean);
  let cur = '';
  let links = 0;
  while (queue.length) {
    const seg = queue.shift()!;
    if (seg === '..') { cur = cur.slice(0, cur.lastIndexOf('/')); continue; }
    const next = `${cur}/${seg}`;
    const n = nodeAt(ctx, next, false);
    if (!n) {
      if (all || queue.length) return null;
      return next;
    }
    if (n.kind === 'link') {
      if (++links > 40) return null;
      const t = n.target;
      if (t.startsWith('/')) cur = '';
      queue.unshift(...t.split('/').filter(Boolean));
      continue;
    }
    if (n.kind !== 'dir' && queue.length) return null;
    cur = next;
  }
  return cur || '/';
}

register('realpath', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), { cmd: 'realpath', known: 'esm', real: 'LPqz', long: ['canonicalize-existing', 'canonicalize-missing', 'no-symlinks'], invalid: gnuInvalid('realpath') });
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  if (!f.args.length) { ctx.err("realpath: missing operand\nTry 'realpath --help' for more information.\n"); return 1; }
  let st = 0;
  for (const a of f.args) {
    const r = canonical(ctx, a, f.flags.has('e') || f.flags.has('canonicalize-existing'));
    if (r === null) { ctx.err(`realpath: ${a}: ${strerror('ENOENT')}\n`); st = 1; } else ctx.out(r + '\n');
  }
  return st;
}, { pkg: 'coreutils' });

register('readlink', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), { cmd: 'readlink', known: 'fenm', real: 'qsvz', long: ['canonicalize', 'canonicalize-existing', 'canonicalize-missing'], invalid: gnuInvalid('readlink') });
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  if (!f.args.length) { ctx.err("readlink: missing operand\nTry 'readlink --help' for more information.\n"); return 1; }
  const canon = f.flags.has('f') || f.flags.has('canonicalize') || f.flags.has('e') || f.flags.has('m');
  let st = 0;
  for (const a of f.args) {
    if (canon) {
      const r = canonical(ctx, a, f.flags.has('e'));
      if (r === null) st = 1; else ctx.out(r + '\n');
      continue;
    }
    const r = fsTry(() => ctx.m.fs.readlink(abs(ctx, a)));
    if ('err' in r) st = 1; else ctx.out(r.v + '\n');
  }
  return st;
}, { pkg: 'coreutils' });

// ---------- which / whereis ----------
function inPath(ctx: Ctx, name: string): string[] {
  const out: string[] = [];
  for (const dir of (ctx.env.PATH ?? '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin').split(':')) {
    if (!dir) continue;
    const p = joinPath(dir, name);
    const n = nodeAt(ctx, p);
    if (n && n.kind === 'file' && ctx.m.fs.can(n, ctx.cred, 'x') && n.mode & 0o111) out.push(p);
  }
  return out;
}

register('which', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), { cmd: 'which', known: 'a', real: '', invalid: gnuInvalid('which') });
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  let st = 0;
  for (const a of f.args) {
    const hits = a.includes('/') ? (nodeAt(ctx, a)?.kind === 'file' ? [a] : []) : inPath(ctx, a);
    if (!hits.length) { st = 1; continue; }
    ctx.out((f.flags.has('a') ? hits : hits.slice(0, 1)).join('\n') + '\n');
  }
  return st;
}, { pkg: 'debianutils' });

register('whereis', async (ctx) => {
  const f = parseFlags(ctx.argv.slice(1), { cmd: 'whereis', known: 'bms', real: 'uBMSfHVl', invalid: gnuInvalid('whereis') });
  const bad = flagProblems(ctx, f);
  if (bad !== null) return bad;
  for (const a of f.args) {
    const hits = new Set<string>();
    for (const dir of ['/usr/bin', '/usr/sbin', '/usr/local/bin', '/etc', '/usr/lib', '/usr/share']) {
      const n = nodeAt(ctx, joinPath(dir, a));
      if (n) hits.add(joinPath(dir, a));
    }
    ctx.out(`${a}:${[...hits].map((h) => ' ' + h).join('')}\n`);
  }
  return 0;
}, { pkg: 'util-linux' });
