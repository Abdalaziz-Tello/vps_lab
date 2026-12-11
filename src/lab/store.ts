// Saving the lab in this browser only: one localStorage entry under a caller-chosen key. No server, no network.
// What is written goes through serializeForStorage (typed lines and secret-named variables are scrubbed); the
// in-memory machine keeps everything.
import { Machine, LoadError } from './core/machine';
import { evaluate } from './guide/progress';
import { STAGE1 } from './guide/steps-stage1';
import { serializeForStorage } from './sync/scrub';

export { serializeForStorage };

export interface NoticeInfo {
  /** state_too_large: the largest files. */
  files?: { path: string; size: number }[];
}
/**
 * Shown by the lab as a banner. `reset_corrupt` comes from load() (the saved copy could not be read, a fresh machine is
 * used); `state_too_large` later, through onNotice() (the browser refused the write, usually its storage quota).
 */
export type Notice = 'reset_corrupt' | 'state_too_large';

export interface LocalStoreOptions {
  /** The localStorage key the lab is saved under, exactly as given. */
  key: string;
  /** Default: the page's localStorage when there is one. `null` (or a storage that throws): nothing is saved. */
  storage?: Storage | null;
  now?: () => number;
  /** Save this long after the last change (default SAVE_DEBOUNCE_MS) and at the latest this long after the first. */
  saveDebounceMs?: number;
  saveMaxWaitMs?: number;
}

// Writing to localStorage is cheap, but serializing the whole machine is not: wait for a short pause in typing.
// Page hide, Reset and flushAll save at once.
export const SAVE_DEBOUNCE_MS = 1000;
export const SAVE_MAX_WAIT_MS = 5000;

export interface LabStore {
  /** The saved machine, or a fresh one (nothing saved, unreadable storage, or `notice: 'reset_corrupt'`). */
  load(): Promise<{ m: Machine; notice?: Notice }>;
  /** A fresh machine (every Machine the page runs comes from here or from load()). */
  fresh(): Machine;
  /** Call after anything that changes the machine (the current one: Reset swaps it). Saves soon after. */
  changed(m: Machine): void;
  /** Saves right now. Never throws. */
  saveNow(): Promise<void>;
  /** Page hide: writes at once, only when something is unsaved. */
  flushOnHide(m: Machine): void;
  onNotice(cb: (n: Notice, info?: NoticeInfo) => void): void;
  /** Saves what is pending. `stateSaved`: no unsaved change is left. */
  flushAll(): Promise<{ stateSaved: boolean }>;
  /** Forgets the saved copy under this key (and any pending save). Other keys are untouched. */
  reset(): void;
}

/** Stage and current step of the guide (`step` is null once it is complete). */
export function stageAndStep(m: Machine): { stage: number; step: string | null } {
  try {
    return { stage: 1, step: evaluate(m, STAGE1).current?.id ?? null };
  } catch { return { stage: 1, step: null }; }
}

const bytes = (s: string) => new TextEncoder().encode(s).length;

function defaultStorage(): Storage | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage; } catch { return null; }
}

export function createLocalStore(o: LocalStoreOptions): LabStore {
  const storage = o.storage === undefined ? defaultStorage() : o.storage;
  const now = o.now ?? Date.now;
  const key = o.key;

  let latest: Machine | null = null;
  let rev = 0;
  let savedRev = 0;
  let debounce: ReturnType<typeof setTimeout> | null = null;
  let maxWait: ReturnType<typeof setTimeout> | null = null;
  let noticeCb: ((n: Notice, info?: NoticeInfo) => void) | null = null;
  const pending: [Notice, NoticeInfo | undefined][] = [];
  let tooLargeRaised = false;

  const clearTimers = () => {
    if (debounce) clearTimeout(debounce);
    if (maxWait) clearTimeout(maxWait);
    debounce = maxWait = null;
  };

  const notify = (n: Notice, info?: NoticeInfo) => {
    if (!noticeCb) { pending.push([n, info]); return; }
    try { noticeCb(n, info); } catch { /* UI */ }
  };

  const largestFiles = (m: Machine): NoticeInfo => {
    const top: { path: string; size: number }[] = [];
    try {
      for (const [path, node] of m.hostFs.walk('/')) {
        if (node.kind !== 'file') continue;
        top.push({ path, size: bytes(node.data) });
        top.sort((a, b) => b.size - a.size);
        top.length = Math.min(top.length, 3);
      }
    } catch { /* the notice still works without the list */ }
    return { files: top };
  };

  /** Serializes and writes. @returns whether the copy reached storage. */
  const write = (m: Machine): boolean => {
    if (!storage) return false;
    try {
      storage.setItem(key, JSON.stringify({ state: serializeForStorage(m), updatedAt: now() }));
      tooLargeRaised = false;
      return true;
    } catch {
      if (!tooLargeRaised) { tooLargeRaised = true; notify('state_too_large', largestFiles(m)); }
      return false;
    }
  };

  const persist = () => {
    clearTimers();
    if (!latest || rev === savedRev) return;
    const r = rev;
    if (write(latest)) savedRev = r;
  };

  const readSaved = (): { raw: string | null; state: string | null } => {
    if (!storage) return { raw: null, state: null };
    let raw: string | null;
    try { raw = storage.getItem(key); } catch { return { raw: null, state: null }; }
    if (raw === null) return { raw, state: null };
    try {
      const c = JSON.parse(raw) as { state?: unknown; updatedAt?: unknown } | null;
      if (c && typeof c.state === 'string' && typeof c.updatedAt === 'number') return { raw, state: c.state };
    } catch { /* corrupt */ }
    return { raw, state: null };
  };

  return {
    async load() {
      const { raw, state } = readSaved();
      // The loaded machine counts as saved (latest set, rev untouched): hiding the page writes only after a change.
      const loaded = (m: Machine) => { latest = m; return m; };
      if (state !== null) {
        try { return { m: loaded(Machine.load(state, now)) }; } catch (e) { if (!(e instanceof LoadError)) throw e; }
      }
      return raw !== null ? { m: loaded(Machine.fresh(now)), notice: 'reset_corrupt' } : { m: loaded(Machine.fresh(now)) };
    },

    fresh: () => Machine.fresh(now),

    changed(m) {
      latest = m;
      rev++;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(persist, o.saveDebounceMs ?? SAVE_DEBOUNCE_MS);
      maxWait ??= setTimeout(persist, o.saveMaxWaitMs ?? SAVE_MAX_WAIT_MS);
    },

    saveNow() { persist(); return Promise.resolve(); },

    flushOnHide(m) {
      if (latest !== m) { latest = m; rev++; }
      persist();
    },

    onNotice(cb) {
      noticeCb = cb;
      for (const [n, info] of pending.splice(0)) notify(n, info);
    },

    flushAll() {
      persist();
      return Promise.resolve({ stateSaved: rev === savedRev });
    },

    reset() {
      clearTimers();
      latest = null;
      rev = savedRev = 0;
      tooLargeRaised = false;
      try { storage?.removeItem(key); } catch { /* storage unavailable: nothing to forget */ }
    },
  };
}
