// Limits of the lab and the event a command raises when the student hits one. No DOM here: the page subscribes.
export { OUTPUT_CAP } from './devices';

/** `git clone`: at most this many files, this many bytes of text, and a tarball download of at most this many bytes. */
export const REPO_MAX_FILES = 300;
export const REPO_MAX_TEXT = 2 * 1024 * 1024;
export const REPO_MAX_DOWNLOAD = 8 * 1024 * 1024;

/** What a repository fetcher reported about a repository that was too big (counts at the point it stopped reading). */
export interface RepoSize { files?: number; bytes?: number; compressed?: number }
export type LabLimitEvent = { kind: 'repo_too_large' } & RepoSize;

const hooks = new Set<(e: LabLimitEvent) => void>();
/** The lab listens here (opens the "Lab limits" popup). @returns unsubscribe */
export function onLabLimit(fn: (e: LabLimitEvent) => void): () => void {
  hooks.add(fn);
  return () => { hooks.delete(fn); };
}
export function emitLabLimit(e: LabLimitEvent): void {
  for (const fn of hooks) { try { fn(e); } catch { /* a UI listener never breaks the command */ } }
}

/** 1536 -> "1.5 KB", 2_600_000 -> "2.5 MB" (binary units, one decimal under 10). */
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const v = n < 1024 * 1024 ? n / 1024 : n / (1024 * 1024);
  const unit = n < 1024 * 1024 ? 'KB' : 'MB';
  return `${v < 10 ? Math.round(v * 10) / 10 : Math.round(v)} ${unit}`;
}

/** A limit as a whole number of megabytes: 2 MiB -> 2, 1_000_000 -> 1. */
export const limitMb = (n: number): number => (n % (1024 * 1024) === 0 ? n / (1024 * 1024) : Math.round(n / 1_000_000));

/** Megabytes as text, rounded up (an "at least" figure never shows the limit itself): 2_600_000 -> "2.5". */
const mb = (n: number): string => { const v = n / (1024 * 1024); return String(v < 10 ? Math.ceil(v * 10) / 10 : Math.ceil(v)); };

/** Which limit a too-large repository passed, or null when the server gave no counts. */
export function repoOverflow(r: RepoSize): { what: 'files' | 'text' | 'download'; /** files count, or megabytes */ size: string } | null {
  if ((r.files ?? 0) > REPO_MAX_FILES) return { what: 'files', size: String(REPO_MAX_FILES) };
  if ((r.bytes ?? 0) > REPO_MAX_TEXT) return { what: 'text', size: mb(r.bytes!) };
  if ((r.compressed ?? 0) > REPO_MAX_DOWNLOAD) return { what: 'download', size: mb(r.compressed!) };
  return null;
}

/** The English `[lab]` explanation `git clone` prints (without the `[lab] ` prefix, ctx.note adds it). */
export function repoTooLargeNote(r: RepoSize): string {
  const o = repoOverflow(r);
  const found = !o ? '' : o.what === 'files' ? `: it has more than ${o.size} files`
    : o.what === 'text' ? `: it has at least ${o.size} MB of text` : `: its download is ${o.size} MB`;
  return `this repository is too big for the lab${found}. The lab copies repositories of up to ${REPO_MAX_FILES} files `
    + `and ${limitMb(REPO_MAX_TEXT)} MB of text (${limitMb(REPO_MAX_DOWNLOAD)} MB download). `
    + 'Try a smaller one, e.g. a simple site with index.html and a few files.';
}
