import { describe, it, expect } from 'vitest';
import { Machine } from '../../src/lab/core/machine';
import {
  addUser, addToGroup, checkPassword, credOf, getUser, getUserById,
  groupsOf, isValidUsername, listUsers, setPassword,
} from '../../src/lab/core/users';
import { canSudo } from '../../src/lab/core/sudoers';
import type { Cred } from '../../src/lab/types';

const root: Cred = { uid: 0, gid: 0, groups: [0] };
const fresh = () => Machine.fresh(() => 1_700_000_000_000);

describe('users', () => {
  it('addUser creates uid 1000, home, passwd and group lines', () => {
    const { fs } = fresh();
    const u = addUser(fs, { name: 'deploy', createHome: true, shell: '/bin/bash' });
    expect(u.uid).toBe(1000);
    const h = fs.stat('/home/deploy');
    expect([h.uid, h.gid, h.mode]).toEqual([1000, 1000, 0o750]);
    expect(fs.readFile('/etc/passwd', root)).toContain('deploy:x:1000:1000:,,,:/home/deploy:/bin/bash\n');
    expect(fs.readFile('/etc/group', root)).toContain('deploy:x:1000:\n');
    expect(fs.exists('/home/deploy/.bashrc')).toBe(true);
    expect(fs.readFile('/home/deploy/.profile', root)).toContain('.local/bin');
    expect(fs.readFile('/home/deploy/.bashrc', root)).toContain("alias ll='ls -alF'");
    expect(fs.exists('/home/deploy/.bash_logout')).toBe(true);
    expect(fs.stat('/home/deploy/.profile').uid).toBe(1000);
    expect(fs.readFile('/root/.profile', root)).toContain('mesg n');
    expect(addUser(fs, { name: 'b', createHome: false, shell: '/bin/sh' }).uid).toBe(1001);
    expect(getUser(fs, 'deploy')?.home).toBe('/home/deploy');
    expect(getUserById(fs, 1001)?.name).toBe('b');
  });

  it('addToGroup sudo makes canSudo true', () => {
    const { fs } = fresh();
    addUser(fs, { name: 'deploy', createHome: true, shell: '/bin/bash' });
    expect(canSudo(fs, 'deploy')).toBe(false);
    addToGroup(fs, 'deploy', 'sudo');
    expect(fs.readFile('/etc/group', root)).toContain('sudo:x:27:deploy\n');
    expect(canSudo(fs, 'deploy')).toBe(true);
    expect(groupsOf(fs, 'deploy')).toEqual(['deploy', 'sudo']);
    expect(credOf(fs, 'deploy')).toEqual({ uid: 1000, gid: 1000, groups: [1000, 27] });
    expect(canSudo(fs, 'root')).toBe(true);
  });

  it('canSudo via sudoers.d', () => {
    const { fs } = fresh();
    addUser(fs, { name: 'ops', createHome: false, shell: '/bin/bash' });
    fs.writeFile('/etc/sudoers.d/ops', 'ops ALL=(ALL) NOPASSWD:ALL\n', root);
    expect(canSudo(fs, 'ops')).toBe(true);
  });

  it('survives hand-broken /etc files', () => {
    const { fs } = fresh();
    fs.writeFile('/etc/group', 'garbage\n::\nx:y\nsudo:x:27:alice\nbad:x:NaN:\n', root);
    expect(groupsOf(fs, 'alice')).toEqual(['sudo']);
    expect(() => groupsOf(fs, 'nobody-here')).not.toThrow();
    fs.writeFile('/etc/passwd', 'junk\nroot:x:zero:0::/root:/bin/bash\n', root);
    expect(listUsers(fs)).toEqual([]);
    fs.unlink('/etc/passwd', root);
    expect(getUser(fs, 'root')).toBeNull();
    expect(credOf(fs, 'root').uid).toBe(0);
    expect(() => credOf(fs, 'ghost')).not.toThrow();
    fs.unlink('/etc/group', root);
    fs.unlink('/etc/shadow', root);
    fs.unlink('/etc/sudoers', root);
    expect(canSudo(fs, 'root')).toBe(false);
    expect(() => addToGroup(fs, 'a', 'sudo')).not.toThrow();
  });

  it('isValidUsername', () => {
    expect(isValidUsername('Deploy')).toBe(false);
    expect(isValidUsername('deploy-1')).toBe(true);
    expect(isValidUsername('1abc')).toBe(false);
    expect(isValidUsername('a'.repeat(33))).toBe(false);
    expect(isValidUsername('')).toBe(false);
  });

  it('setPassword / checkPassword', async () => {
    const { fs } = fresh();
    addUser(fs, { name: 'deploy', createHome: false, shell: '/bin/bash' });
    await setPassword(fs, 'deploy', 'hunter2');
    expect(await checkPassword(fs, 'deploy', 'hunter2')).toBe(true);
    expect(await checkPassword(fs, 'deploy', 'nope')).toBe(false);
    expect(await checkPassword(fs, 'root', 'x')).toBe(false);
    expect(await checkPassword(fs, 'ghost', 'x')).toBe(false);
    expect(fs.readFile('/etc/shadow', root)).toMatch(/^deploy:\$6\$[./0-9A-Za-z]{16}\$[./0-9A-Za-z]{86}:/m);
    fs.unlink('/etc/shadow', root);
    expect(await checkPassword(fs, 'deploy', 'hunter2')).toBe(false);
  });
});
