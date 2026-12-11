import { describe, it, expect } from 'vitest';
import { Machine, LoadError, seedBins } from '../../src/lab/core/machine';
import type { Cred } from '../../src/lab/types';

const root: Cred = { uid: 0, gid: 0, groups: [0] };
let t = 1_700_000_000_000;
const now = () => t;

describe('Machine', () => {
  it('fresh builds the Ubuntu tree', () => {
    const m = Machine.fresh(now);
    expect(m.fs.readFile('/etc/hostname', root)).toBe('vps\n');
    expect(m.fs.readFile('/etc/os-release', root)).toContain('VERSION="24.04.1 LTS (Noble Numbat)"');
    expect(m.fs.readFile('/etc/ssh/sshd_config.d/60-cloudimg-settings.conf', root)).toBe('PasswordAuthentication no\n');
    expect(m.fs.readFile('/etc/ssh/sshd_config', root)).toContain('Include /etc/ssh/sshd_config.d/*.conf');
    expect(m.fs.readlink('/bin')).toBe('usr/bin');
    expect(m.fs.stat('/root').mode).toBe(0o700);
    expect(m.fs.stat('/tmp').mode).toBe(0o1777);
    expect(m.fs.stat('/etc/shadow').mode).toBe(0o640);
    expect(m.fs.readFile('/root/.bashrc', root)).toBe(m.fs.readFile('/etc/skel/.bashrc', root));
    expect(m.fs.exists('/var/www')).toBe(false);
    expect(m.fs.exists('/dev/null') && m.fs.exists('/proc/cpuinfo') && m.fs.exists('/proc/meminfo')).toBe(true);
    expect(m.fs.exists('/usr/bin') && m.fs.exists('/usr/sbin')).toBe(true);
    expect(m.s.packages['openssh-server']).toBeTruthy();
    expect(m.s.packages['nginx']).toBeUndefined();
    expect(m.s.services.ssh).toMatchObject({ active: true, enabled: true });
    expect(m.s.ufw.enabled).toBe(false);
  });

  it('binsFor hook and seedBins populate /usr/bin', () => {
    const m = Machine.fresh(now, {
      binsFor: (pkg) => (pkg === 'curl' ? [{ name: 'curl', path: '/usr/bin/curl' }] : pkg === 'nginx' ? [{ name: 'nginx', path: '/usr/sbin/nginx' }] : []),
    });
    expect(m.fs.exists('/usr/bin/curl')).toBe(true);
    expect(m.fs.exists('/usr/sbin/nginx')).toBe(false);
    seedBins(m, ['ls']);
    expect(m.fs.stat('/usr/bin/ls').mode).toBe(0o755);
  });

  it('emit caps events at 500', () => {
    const m = Machine.fresh(now);
    for (let i = 0; i < 600; i++) m.emit({ t: 'read', path: `/${i}`, at: i });
    expect(m.s.events).toHaveLength(500);
    expect(m.s.events[499]).toMatchObject({ path: '/599' });
  });

  it('installPackage / removePackage install and remove catalog packages (Task 9)', () => {
    const m = Machine.fresh(now);
    m.installPackage('nginx');
    expect(m.s.packages.nginx).toBeDefined();
    m.removePackage('nginx');
    expect(m.s.packages.nginx).toBeUndefined();
  });

  it('round-trips through serialize/load', () => {
    const m = Machine.fresh(now);
    m.fs.writeFile('/root/note.txt', 'hi', root);
    const m2 = Machine.load(m.serialize(), now);
    expect(m2.fs.readFile('/etc/hostname', root)).toBe('vps\n');
    expect(m2.fs.readFile('/root/note.txt', root)).toBe('hi');
    expect(m2.s.services.ssh.active).toBe(true);
  });

  it('omits unchanged repo files, keeps changed ones', async () => {
    const m = Machine.fresh(now);
    const { sha256Hex } = await import('../../src/lab/core/sha256');
    m.fs.mkdir('/root/app', root);
    m.fs.writeFile('/root/app/a.txt', 'same', root);
    m.fs.writeFile('/root/app/b.txt', 'edited', root);
    (m.fs.stat('/root/app/a.txt') as any).repo = { id: 'r1', sha256: sha256Hex('same') };
    (m.fs.stat('/root/app/b.txt') as any).repo = { id: 'r1', sha256: sha256Hex('original') };
    m.s.repos.push({ id: 'r1', path: '/root/app', owner: 'o', repo: 'r', ref: 'main', sha: 'abc', deleted: ['gone.txt'] });
    const json = m.serialize();
    const m2 = Machine.load(json, now);
    expect(m2.fs.exists('/root/app/a.txt')).toBe(false);
    expect(m2.fs.readFile('/root/app/b.txt', root)).toBe('edited');
    expect(m2.s.repos[0].deleted).toEqual(['gone.txt']);
    expect(m.fs.exists('/root/app/a.txt')).toBe(true); // serialize does not mutate
  });

  it('load rejects bad input with LoadError', () => {
    expect(() => Machine.load('{bad', now)).toThrow(LoadError);
    expect(() => Machine.load(JSON.stringify({ schemaVersion: 99 }), now)).toThrow(LoadError);
    expect(() => Machine.load('null', now)).toThrow(LoadError);
    expect(() => Machine.load(JSON.stringify({ schemaVersion: 1 }), now)).toThrow(LoadError);
  });

  it('fresh state is small', () => {
    expect(Machine.fresh(now).serialize().length).toBeLessThan(60_000);
  });
});

describe('sha256Hex', () => {
  it('matches known vectors', async () => {
    const { sha256Hex } = await import('../../src/lab/core/sha256');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('a'.repeat(1000)));
    const hex = Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
    expect(sha256Hex('a'.repeat(1000))).toBe(hex);
  });
});
