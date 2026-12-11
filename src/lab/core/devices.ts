// Device files and the shared "read a path the way a command would" helper.
// /dev/null, /dev/zero and /dev/urandom exist in the VFS as plain files (so `ls /dev` works);
// their behaviour is special-cased here and in the executor's redirects.
import type { Ctx, FsErrorCode } from '../types';

/** Max characters a single top-level command may print before `[lab] output truncated`. */
export const OUTPUT_CAP = 200_000;

/** strerror(3) texts as printed by bash and coreutils. */
export const STRERROR: Record<FsErrorCode, string> = {
  ENOENT: 'No such file or directory',
  EACCES: 'Permission denied',
  ENOTDIR: 'Not a directory',
  EISDIR: 'Is a directory',
  EEXIST: 'File exists',
  ENOTEMPTY: 'Directory not empty',
  ELOOP: 'Too many levels of symbolic links',
  EINVAL: 'Invalid argument',
};

export const strerror = (code: FsErrorCode): string => STRERROR[code];

export type DeviceKind = 'null' | 'zero' | 'random' | 'stdin' | 'stdout' | 'stderr' | 'tty';

const DEVICES: Record<string, DeviceKind> = {
  '/dev/null': 'null',
  '/dev/zero': 'zero',
  '/dev/urandom': 'random',
  '/dev/random': 'random',
  '/dev/stdin': 'stdin',
  '/dev/fd/0': 'stdin',
  '/proc/self/fd/0': 'stdin',
  '/dev/stdout': 'stdout',
  '/dev/fd/1': 'stdout',
  '/proc/self/fd/1': 'stdout',
  '/dev/stderr': 'stderr',
  '/dev/fd/2': 'stderr',
  '/proc/self/fd/2': 'stderr',
  '/dev/tty': 'tty',
};

/** Device kind of an absolute, normalised path, or null for an ordinary path. */
export function deviceOf(abs: string): DeviceKind | null {
  return DEVICES[abs] ?? null;
}

function randomChars(n: number): string {
  const bytes = new Uint8Array(Math.min(n, 65_536));
  let out = '';
  while (out.length < n) {
    crypto.getRandomValues(bytes);
    // Printable-ish garbage: skip control characters so the terminal state survives.
    for (const b of bytes) {
      if (out.length >= n) break;
      out += String.fromCharCode(b < 32 || b === 127 ? b + 64 : b);
    }
  }
  return out;
}

/**
 * Content of reading up to `max` chars from a stream device; `''` for null/terminal devices,
 * null if `path` isn't a device or is /dev/stdin. /dev/zero and /dev/urandom are endless, so callers pass
 * `OUTPUT_CAP + 1` and let the output cap stop them.
 */
export function readDevice(path: string, max: number): string | null {
  switch (deviceOf(path)) {
    case 'null': case 'stdout': case 'stderr': case 'tty': return '';
    case 'zero': return '\0'.repeat(max);
    case 'random': return randomChars(max);
    default: return null; // not a device, or /dev/stdin (use readFileForCtx)
  }
}

/** Absolute path of `p` for this command (relative to its cwd). */
export function resolveFor(ctx: Pick<Ctx, 'm' | 'cwd'>, p: string): string {
  return ctx.m.fs.resolve(ctx.cwd, p);
}

/**
 * Read a file as the command's user, honouring devices: `/dev/stdin` gives ctx.stdin
 * (a bare `-` is not handled here; commands decide that), endless devices give OUTPUT_CAP + 1 chars.
 * Throws FsError like Vfs.readFile.
 */
export function readFileForCtx(ctx: Pick<Ctx, 'm' | 'cwd' | 'cred' | 'stdin'>, p: string): string {
  const abs = ctx.m.fs.resolve(ctx.cwd, p);
  const dev = deviceOf(abs);
  if (dev === 'stdin') return ctx.stdin;
  if (dev) return readDevice(abs, OUTPUT_CAP + 1) ?? '';
  return ctx.m.fs.readFile(abs, ctx.cred);
}
