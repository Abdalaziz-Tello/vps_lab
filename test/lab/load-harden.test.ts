import { describe, it, expect } from 'vitest';
import { Machine, LoadError } from '../../src/lab/core/machine';

const now = () => 1_700_000_000_000;
const good = () => JSON.parse(Machine.fresh(now).serialize());
const load = (doc: unknown) => Machine.load(typeof doc === 'string' ? doc : JSON.stringify(doc), now);
const root = { uid: 0, gid: 0, groups: [0] };

describe('Machine.load hardening', () => {
  it('round-trips a full state', () => {
    const m = load(good());
    expect(m.fs.readFile('/etc/hostname', root)).toBe('vps\n');
    expect(m.s.services.ssh.active).toBe(true);
  });

  it('a v1 document missing events and services loads with defaults', () => {
    const d = good();
    delete d.events;
    delete d.services;
    const m = load(d);
    expect(m.s.events).toEqual([]);
    expect(m.s.services.ssh).toMatchObject({ active: true });
    m.emit({ t: 'read', path: '/x', at: 1 }); // usable
    expect(m.s.events).toHaveLength(1);
  });

  it('defaults every missing optional top-level key', () => {
    const m = load({ schemaVersion: 1, root: good().root });
    for (const k of ['packages', 'services', 'ufw', 'sshd', 'docker', 'dbs', 'pm2', 'listeners', 'repos', 'session', 'progress', 'events']) {
      expect((m.s as any)[k], k).toBeDefined();
    }
    expect(m.s.session.stack.length).toBeGreaterThan(0);
    expect(Array.isArray(m.s.session.history)).toBe(true);
    expect(m.s.lockedOut).toBe(false);
    expect(m.s.stage2Repo).toBeNull();
    expect(Object.keys(m.s.packages).length).toBeGreaterThan(10);
  });

  it('defaults missing nested session keys', () => {
    const d = good();
    d.session = { stack: [{ user: 'ali', cwd: '/home/ali', login: true }] };
    const m = load(d);
    expect(m.s.session.history).toEqual([]);
    expect(m.s.session.env).toEqual({});
    expect(m.s.session.sudoUntil).toEqual({});
    expect(m.s.session.stack[0].user).toBe('ali');
  });

  const bad: [string, (d: any) => void][] = [
    ['root not a dir', (d) => { d.root = { kind: 'file', mode: 0, uid: 0, gid: 0, mtime: 0, data: '' }; }],
    ['root missing', (d) => { delete d.root; }],
    ['root children not an object', (d) => { d.root.children = []; }],
    ['root null', (d) => { d.root = null; }],
    ['file without data string', (d) => { d.root.children.etc.children.hostname = { kind: 'file', mode: 0o644, uid: 0, gid: 0, mtime: 0 }; }],
    ['dir without children', (d) => { d.root.children.etc.children.x = { kind: 'dir', mode: 0o755, uid: 0, gid: 0, mtime: 0 }; }],
    ['link without target', (d) => { d.root.children.etc.children.x = { kind: 'link', mode: 0o777, uid: 0, gid: 0, mtime: 0 }; }],
    ['node of unknown kind', (d) => { d.root.children.etc.children.x = { kind: 'socket' }; }],
    ['node null', (d) => { d.root.children.etc.children.x = null; }],
    ['file mode not a number', (d) => { d.root.children.etc.children.hostname.mode = '644'; }],
    ['file uid missing', (d) => { delete d.root.children.etc.children.hostname.uid; }],
    ['dir mtime NaN-ish', (d) => { d.root.children.etc.mtime = null; }],
    ['packages not an object', (d) => { d.packages = []; }],
    ['packages value not string', (d) => { d.packages = { nginx: 5 }; }],
    ['services string', (d) => { d.services = 'x'; }],
    ['service entry not an object', (d) => { d.services = { ssh: 1 }; }],
    ['ufw rules not array', (d) => { d.ufw = { enabled: false, rules: {} }; }],
    ['sshd null', (d) => { d.sshd = null; }],
    ['docker containers not array', (d) => { d.docker = { images: [], containers: 'x' }; }],
    ['dbs wrong', (d) => { d.dbs = { postgres: 1 }; }],
    ['pm2 not array', (d) => { d.pm2 = {}; }],
    ['listeners not array', (d) => { d.listeners = 'a'; }],
    ['repos not array', (d) => { d.repos = null; }],
    ['session not object', (d) => { d.session = 'x'; }],
    ['session stack empty', (d) => { d.session.stack = []; }],
    ['session stack entry bad', (d) => { d.session.stack = [{ user: 1 }]; }],
    ['history not array', (d) => { d.session.history = {}; }],
    ['history entry not a string', (d) => { d.session.history = [1]; }],
    ['progress not object', (d) => { d.progress = []; }],
    ['events not array', (d) => { d.events = {}; }],
    ['lockedOut not boolean', (d) => { d.lockedOut = 'no'; }],
    ['aptUpdatedAt string', (d) => { d.aptUpdatedAt = 'x'; }],
    ['schemaVersion 2', (d) => { d.schemaVersion = 2; }],
  ];
  for (const [name, mut] of bad) {
    it(`rejects: ${name}`, () => {
      const d = good();
      mut(d);
      expect(() => load(d)).toThrow(LoadError);
    });
  }

  it('rejects non-JSON and non-objects with LoadError', () => {
    for (const s of ['', 'nope', 'null', '5', '[]', '"x"']) expect(() => load(s)).toThrow(LoadError);
  });

  it('never throws anything but LoadError, even for hostile structure', () => {
    for (const root of [Object.create(null), { kind: 'dir', children: { a: { kind: 'dir', children: { b: 5 } } } }]) {
      try { load({ schemaVersion: 1, root }); } catch (e) { expect(e).toBeInstanceOf(LoadError); }
    }
  });
});
