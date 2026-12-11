import { describe, it, expect, vi, afterEach } from 'vitest';
import { createLocalStore, type Notice } from '../../src/lab/store';
import { getUser } from '../../src/lab/core/users';
import { lab } from '../helpers/lab';

const ROOT = { uid: 0, gid: 0, groups: [0] };

/** In-memory Storage. */
function memStorage(): Storage {
  const d = new Map<string, string>();
  return {
    get length() { return d.size; },
    clear: () => d.clear(),
    getItem: (k) => (d.has(k) ? d.get(k)! : null),
    key: (i) => [...d.keys()][i] ?? null,
    removeItem: (k) => { d.delete(k); },
    setItem: (k, v) => { d.set(k, String(v)); },
  };
}

async function saved(store: ReturnType<typeof createLocalStore>) {
  const l = await lab();
  await l.run('useradd -m -s /bin/bash deploy');
  await l.run('echo hello > /root/note.txt');
  store.changed(l.m);
  await store.saveNow();
  return l.m;
}

afterEach(() => vi.restoreAllMocks());

describe('local store', () => {
  it('restores a saved machine in a new store with the same key', async () => {
    const st = memStorage();
    await saved(createLocalStore({ key: 'vps-lab', storage: st }));
    const { m, notice } = await createLocalStore({ key: 'vps-lab', storage: st }).load();
    expect(notice).toBeUndefined();
    expect(getUser(m.fs, 'deploy')).toBeTruthy();
    expect(m.fs.readFile('/root/note.txt', ROOT)).toBe('hello\n');
  });

  it('writes under exactly the key', async () => {
    const st = memStorage();
    await saved(createLocalStore({ key: 'my-key', storage: st }));
    expect(st.length).toBe(1);
    expect(st.getItem('my-key')).not.toBeNull();
  });

  it('keeps stores with different keys apart; reset empties only its own', async () => {
    const st = memStorage();
    const a = createLocalStore({ key: 'a', storage: st });
    const b = createLocalStore({ key: 'b', storage: st });
    await saved(a); await saved(b);
    a.reset();
    expect(st.getItem('a')).toBeNull();
    expect(st.getItem('b')).not.toBeNull();
    expect(getUser((await createLocalStore({ key: 'a', storage: st }).load()).m.fs, 'deploy')).toBeFalsy();
    expect(getUser((await createLocalStore({ key: 'b', storage: st }).load()).m.fs, 'deploy')).toBeTruthy();
  });

  it('reset cancels a pending save so it does not come back', async () => {
    vi.useFakeTimers();
    try {
      const st = memStorage();
      const s = createLocalStore({ key: 'a', storage: st });
      s.changed(s.fresh());
      s.reset();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(st.getItem('a')).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('corrupt JSON gives a fresh machine and the reset_corrupt notice', async () => {
    const st = memStorage();
    st.setItem('k', '{not json');
    const s = createLocalStore({ key: 'k', storage: st });
    const seen: Notice[] = [];
    s.onNotice((n) => seen.push(n));
    const r = await s.load();
    expect(r.notice).toBe('reset_corrupt');
    expect(getUser(r.m.fs, 'deploy')).toBeFalsy();
  });

  it('storage null: fresh machine, saves do not throw', async () => {
    const s = createLocalStore({ key: 'k', storage: null });
    const { m, notice } = await s.load();
    expect(notice).toBeUndefined();
    s.changed(m);
    await expect(s.saveNow()).resolves.toBeUndefined();
    s.flushOnHide(m);
    await expect(s.flushAll()).resolves.toBeTruthy();
    expect(() => s.reset()).not.toThrow();
  });

  it('storage that throws: fresh machine, saves do not throw', async () => {
    const boom = () => { throw new Error('denied'); };
    const st = { ...memStorage(), getItem: boom, setItem: boom, removeItem: boom } as Storage;
    const s = createLocalStore({ key: 'k', storage: st });
    const { m } = await s.load();
    s.changed(m);
    await expect(s.saveNow()).resolves.toBeUndefined();
    expect(() => s.flushOnHide(m)).not.toThrow();
    await expect(s.flushAll()).resolves.toBeTruthy();
    expect(() => s.reset()).not.toThrow();
  });

  it('flushOnHide writes at once when something changed; flushAll reports saved', async () => {
    const st = memStorage();
    const s = createLocalStore({ key: 'k', storage: st });
    const { m } = await s.load();
    s.changed(m);
    expect(st.getItem('k')).toBeNull();
    s.flushOnHide(m);
    expect(st.getItem('k')).not.toBeNull();
    expect((await s.flushAll()).stateSaved).toBe(true);
  });

  it('flushOnHide with nothing changed since load writes nothing', async () => {
    const st = memStorage();
    const set = vi.spyOn(st, 'setItem');
    const s = createLocalStore({ key: 'k', storage: st });
    const { m } = await s.load();
    s.flushOnHide(m);
    expect(set).not.toHaveBeenCalled();
    s.changed(m);
    s.flushOnHide(m);
    expect(set).toHaveBeenCalledTimes(1);
  });

  it('never calls fetch', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    try {
      const st = memStorage();
      const s = createLocalStore({ key: 'k', storage: st });
      const { m } = await s.load();
      s.changed(m);
      await s.saveNow();
      s.flushOnHide(m);
      await s.flushAll();
      s.reset();
      expect(f).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('writes redacted state', async () => {
    const st = memStorage();
    const s = createLocalStore({ key: 'k', storage: st });
    const l = await lab();
    await l.run('export API_KEY=supersecret123');
    s.changed(l.m);
    await s.saveNow();
    expect(st.getItem('k')).not.toContain('supersecret123');
  });
});
