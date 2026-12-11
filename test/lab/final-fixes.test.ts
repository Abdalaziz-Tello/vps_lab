import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { Machine } from '../../src/lab/core/machine';
import { checkPassword, getShadow } from '../../src/lab/core/users';
import { redactSecrets } from '../../src/lab/sync/redact';

describe('chpasswd', () => {
  it('sets passwords from user:password lines and records the secrets', async () => {
    const l = await lab();
    await l.run('adduser deploy', ['pw', 'pw', '', '', '', '', '', 'Y']);
    const r = await l.run("printf 'deploy:NewPass123\\n' | chpasswd");
    expect(r).toEqual({ out: '', exit: 0 });
    expect(await checkPassword(l.m.fs, 'deploy', 'NewPass123')).toBe(true);
    expect(l.log.at(-1)!.secrets).toEqual(['NewPass123']);
  });
  it('several lines; an unknown user changes nothing', async () => {
    const l = await lab();
    await l.run('adduser deploy', ['pw', 'pw', '', '', '', '', '', 'Y']);
    const r = await l.run("printf 'deploy:Aaaa1111\\nnobodyx:Bbbb2222\\n' | chpasswd");
    expect(r.out).toBe("chpasswd: line 2: user 'nobodyx' does not exist\nchpasswd: error detected, changes ignored\n");
    expect(r.exit).toBe(1);
    expect(await checkPassword(l.m.fs, 'deploy', 'Aaaa1111')).toBe(false);
  });
  it('a line without a colon is a format error', async () => {
    const l = await lab();
    const r = await l.run("echo 'justname' | chpasswd");
    expect(r.out).toBe('chpasswd: line 1: missing new password\nchpasswd: error detected, changes ignored\n');
    expect(r.exit).toBe(1);
  });
  it('root only', async () => {
    const l = await lab({ user: 'ali' });
    const r = await l.run("echo 'ali:x' | chpasswd");
    expect(r.out).toBe('chpasswd: Permission denied.\nchpasswd: cannot lock /etc/passwd; try again later.\n');
    expect(r.exit).toBe(1);
  });
});

describe('passwd from stdin', () => {
  it('root: two piped lines set the password', async () => {
    const l = await lab();
    await l.run('adduser deploy', ['pw', 'pw', '', '', '', '', '', 'Y']);
    const r = await l.run("printf 'Zzzz9999\\nZzzz9999\\n' | passwd deploy");
    expect(r.exit).toBe(0);
    expect(r.out).toContain('passwd: password updated successfully');
    expect(await checkPassword(l.m.fs, 'deploy', 'Zzzz9999')).toBe(true);
    expect(l.log.at(-1)!.secrets).toEqual(['Zzzz9999', 'Zzzz9999']);
  });
  it('a single piped line fails like a closed retype prompt', async () => {
    const l = await lab();
    await l.run('adduser deploy', ['pw', 'pw', '', '', '', '', '', 'Y']);
    const r = await l.run('echo Zzzz9999 | passwd deploy');
    expect(r.exit).not.toBe(0);
    expect(r.out).toContain('Authentication token manipulation error');
    expect(await checkPassword(l.m.fs, 'deploy', 'Zzzz9999')).toBe(false);
  });
});

describe('seq', () => {
  it('forms', async () => {
    const l = await lab();
    expect((await l.run('seq 3')).out).toBe('1\n2\n3\n');
    expect((await l.run('seq 2 4')).out).toBe('2\n3\n4\n');
    expect((await l.run('seq 1 2 7')).out).toBe('1\n3\n5\n7\n');
    expect((await l.run('seq 5 -2 1')).out).toBe('5\n3\n1\n');
    expect((await l.run('seq 0')).out).toBe('');
    expect((await l.run('seq 3 1')).out).toBe('');
    expect((await l.run('seq 0.5 0.5 2')).out).toBe('0.5\n1.0\n1.5\n2.0\n');
  });
  it('-s and -w', async () => {
    const l = await lab();
    expect((await l.run('seq -s , 3')).out).toBe('1,2,3\n');
    expect((await l.run('seq -s", " 1 3')).out).toBe('1, 2, 3\n');
    expect((await l.run('seq -w 8 11')).out).toBe('08\n09\n10\n11\n');
    expect((await l.run('seq -w -s- 1 3')).out).toBe('1-2-3\n');
    expect((await l.run('seq 3 | wc -l')).out).toContain('3');
  });
  it('errors', async () => {
    const l = await lab();
    const e1 = await l.run('seq');
    expect(e1.out).toBe("seq: missing operand\nTry 'seq --help' for more information.\n");
    expect(e1.exit).toBe(1);
    expect((await l.run('seq a')).out).toBe("seq: invalid floating point argument: 'a'\nTry 'seq --help' for more information.\n");
    expect((await l.run('seq 1 0 5')).out).toBe("seq: invalid Zero increment value: '0'\nTry 'seq --help' for more information.\n");
    expect((await l.run('seq 1 2 3 4')).out).toBe("seq: extra operand '4'\nTry 'seq --help' for more information.\n");
  });
});

describe('redaction: useradd -p and stdin passwords', () => {
  it('useradd/usermod -p', () => {
    expect(redactSecrets('useradd -p abc123 deploy')).toEqual({ line: 'useradd -p [secret] deploy', secrets: ['abc123'] });
    expect(redactSecrets("sudo useradd -m -p 'a b' deploy")).toEqual({ line: "sudo useradd -m -p '[secret]' deploy", secrets: ['a b'] });
    expect(redactSecrets('useradd --password=xyz deploy').secrets).toEqual(['xyz']);
    expect(redactSecrets('usermod -p hash ali').secrets).toEqual(['hash']);
    expect(redactSecrets('useradd -m deploy')).toEqual({ line: 'useradd -m deploy', secrets: [] });
  });
  it('echo pw | passwd [user]', () => {
    expect(redactSecrets('echo pw | passwd')).toEqual({ line: 'echo [secret] | passwd', secrets: ['pw'] });
    expect(redactSecrets('echo -e "pw\\npw" | sudo passwd deploy')).toEqual({ line: 'echo -e "[secret]" | sudo passwd deploy', secrets: ['pw\\npw'] });
    expect(redactSecrets("printf 'pw\\npw\\n' | passwd ali").secrets).toEqual(['pw\\npw']);
    expect(redactSecrets('echo hello | passwdx').secrets).toEqual([]);
  });
});

describe('sudo timestamp does not survive a new session', () => {
  it('a reloaded machine (page boot) has no cached sudo credentials', async () => {
    const l = await lab();
    await l.run('adduser deploy', ['pw', 'pw', '', '', '', '', '', 'Y']);
    await l.run('usermod -aG sudo deploy');
    await l.run('su - deploy');
    expect((await l.run('sudo true', ['pw'])).exit).toBe(0);
    expect((await l.run('sudo -n true')).exit).toBe(0);
    const again = Machine.load(l.m.serialize(), () => 0);
    expect(again.s.session.sudoUntil).toEqual({});
  });
  it('reconnect (new SSH session) clears it', async () => {
    const l = await lab();
    await l.run('adduser deploy', ['pw', 'pw', '', '', '', '', '', 'Y']);
    await l.run('usermod -aG sudo deploy');
    await l.run('su - deploy');
    await l.run('sudo true', ['pw']);
    expect(Object.keys(l.m.s.session.sudoUntil)).toContain('deploy');
    l.sh.reconnect('deploy');
    expect(l.m.s.session.sudoUntil).toEqual({});
    expect((await l.run('sudo -n true')).out).toBe('sudo: a password is required\n');
  });
});

describe('getShadow sanity for useradd -p', () => {
  it('useradd -p stores the given hash', async () => {
    const l = await lab();
    await l.run('useradd -m -p abc123hash deploy');
    expect(getShadow(l.m.fs, 'deploy')!.hash).toBe('abc123hash');
  });
});
