import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { checkPassword, getShadow, getUser, groupsOf, setPassword } from '../../src/lab/core/users';
import { canSudo, loadSudoers, authorize } from '../../src/lab/core/sudoers';

const root = { uid: 0, gid: 0, groups: [0] };

async function withDeploy(opts: { sudo?: boolean } = {}) {
  const l = await lab();
  await l.run('adduser deploy', ['pw', 'pw', '', '', '', '', '', 'Y']);
  if (opts.sudo) await l.run('usermod -aG sudo deploy');
  return l;
}

describe('adduser', () => {
  it('creates the user, home, password and records secrets', async () => {
    const l = await lab();
    const r = await l.run('adduser deploy', ['pw', 'pw', '', '', '', '', '', 'Y']);
    expect(l.m.fs.exists('/home/deploy')).toBe(true);
    expect(await checkPassword(l.m.fs, 'deploy', 'pw')).toBe(true);
    expect(l.log[0].secrets).toEqual(['pw', 'pw']);
    expect(r.out).toContain("info: Adding user `deploy' ...\n");
    expect(r.out).toContain('info: Selecting UID/GID from range 1000 to 59999 ...\n');
    expect(r.out).toContain("info: Adding new group `deploy' (1000) ...\n");
    expect(r.out).toContain("info: Adding new user `deploy' (1000) with group `deploy (1000)' ...\n");
    expect(r.out).toContain("info: Creating home directory `/home/deploy' ...\n");
    expect(r.out).toContain("info: Copying files from `/etc/skel' ...\n");
    expect(r.out).toContain('New password: \nBAD PASSWORD: The password is shorter than 8 characters\nRetype new password: \npasswd: password updated successfully\n');
    expect(r.out).toContain('Changing the user information for deploy\nEnter the new value, or press ENTER for the default\n\tFull Name []: \n\tRoom Number []: \n\tWork Phone []: \n\tHome Phone []: \n\tOther []: \nIs the information correct? [Y/n] Y\n');
    expect(r.out).toContain("info: Adding new user `deploy' to supplemental / extra groups `users' ...\ninfo: Adding user `deploy' to group `users' ...\n");
    expect(groupsOf(l.m.fs, 'deploy')).toEqual(['deploy', 'users']);
    expect(l.tty.prompts.filter((p) => p.secret).length).toBe(2);
  });

  it('stores the full name and re-asks when the information is not correct', async () => {
    const l = await lab();
    await l.run('adduser bob', ['longpassword1', 'longpassword1', 'Bob', '', '', '', '', 'n', 'Bobby', '', '', '', '', 'y']);
    expect(getUser(l.m.fs, 'bob')?.gecos).toBe('Bobby,,,');
  });

  it('password mismatch asks to try again', async () => {
    const l = await lab();
    const r = await l.run('adduser deploy', ['aaaaaaaa', 'bbbbbbbb', 'y', 'pw12345678', 'pw12345678', '', '', '', '', '', 'Y']);
    expect(r.out).toContain('Sorry, passwords do not match.\npasswd: Authentication token manipulation error\npasswd: password unchanged\nTry again? [y/N] ');
    expect(await checkPassword(l.m.fs, 'deploy', 'pw12345678')).toBe(true);
    expect(l.log[0].secrets).toEqual(['aaaaaaaa', 'bbbbbbbb', 'pw12345678', 'pw12345678']);
  });

  it('mismatch then N gives up but the user already exists', async () => {
    const l = await lab();
    const r = await l.run('adduser deploy', ['aaaaaaaa', 'bbbbbbbb', 'n']);
    expect(r.exit).toBe(0);
    expect(r.out).toContain('Try again? [y/N] n\nChanging the user information for deploy\n');
    expect(r.out).toContain("info: Adding user `deploy' to group `users' ...\n");
    expect(l.tty.prompts.some((p) => p.prompt.includes('Full Name'))).toBe(true);
    expect(getUser(l.m.fs, 'deploy')).not.toBeNull();
    expect(getShadow(l.m.fs, 'deploy')!.hash).toBe('!');
  });

  it('Enter at Try again also continues', async () => {
    const l = await lab();
    const r = await l.run('adduser deploy', ['aaaaaaaa', 'bbbbbbbb', '', '', '', '', '', '', 'Y']);
    expect(r.exit).toBe(0);
    expect(r.out).toContain('Changing the user information for deploy');
  });

  it('errors', async () => {
    const l = await withDeploy();
    expect((await l.run('adduser deploy')).out).toBe("fatal: The user `deploy' already exists.\n");
    const bad = await l.run('adduser Bad_Name');
    expect(bad.out).toBe("fatal: Please enter a username matching the regular expression\nconfigured via the NAME_REGEX configuration variable.  Use the `--allow-bad-names'\noption to relax this check or reconfigure NAME_REGEX\nin configuration.\n");
    expect(bad.exit).toBe(1);
    await l.run('su - deploy');
    expect((await l.run('adduser other')).out).toBe('fatal: Only root may add a user or group to the system.\n');
  });

  it('adduser USER GROUP', async () => {
    const l = await withDeploy();
    const r = await l.run('adduser deploy sudo');
    expect(r.out).toBe("info: Adding user `deploy' to group `sudo' ...\n");
    expect(groupsOf(l.m.fs, 'deploy')).toContain('sudo');
    const dup = await l.run('adduser deploy sudo');
    expect(dup.out).toBe("info: The user `deploy' is already a member of `sudo'.\n");
    expect(dup.exit).toBe(0);
    expect((await l.run('adduser deploy nosuch')).out).toBe("fatal: The group `nosuch' does not exist.\n");
    expect((await l.run('adduser ghost sudo')).out).toBe("fatal: The user `ghost' does not exist.\n");
  });

  it('--disabled-password --gecos skips the questions', async () => {
    const l = await lab();
    const r = await l.run('adduser --disabled-password --gecos "" ci');
    expect(r.out).not.toContain('New password');
    expect(r.out).not.toContain('Full Name');
    expect(l.tty.prompts.length).toBe(0);
    expect(getUser(l.m.fs, 'ci')).not.toBeNull();
  });
});

describe('sudo', () => {
  it('a user outside the sudoers is refused after the password', async () => {
    const l = await withDeploy();
    await l.run('su - deploy');
    const r = await l.run('sudo ls', ['pw']);
    expect(r.out).toContain('[sudo] password for deploy: ');
    expect(r.out).toContain('deploy is not in the sudoers file.');
    expect(r.exit).toBe(1);
    expect(l.log.at(-1)!.secrets).toEqual(['pw']);
  });

  it('usermod -aG sudo then a fresh login: sudo works and is cached for 15 minutes', async () => {
    const l = await withDeploy();
    await l.run('usermod -aG sudo deploy');
    await l.run('su - deploy');
    const r = await l.run('sudo whoami', ['pw']);
    expect(r.out).toBe('[sudo] password for deploy: \nroot\n');
    const r2 = await l.run('sudo whoami');
    expect(r2.out).toBe('root\n');
    l.advance(16 * 60_000);
    const r3 = await l.run('sudo whoami', ['pw']);
    expect(r3.out).toContain('[sudo] password for deploy: ');
  });

  it('group changes only apply at the next login', async () => {
    const l = await withDeploy();
    await l.run('su - deploy');
    // deploy cannot run usermod, so use root's frame via sudo-less trick: edit /etc/group directly
    l.m.fs.writeFile('/etc/group', l.m.fs.readFile('/etc/group', root).replace('sudo:x:27:', 'sudo:x:27:deploy'), root);
    expect((await l.run('groups')).out).toBe('deploy users\n');
    expect((await l.run('id deploy')).out).toBe('uid=1000(deploy) gid=1000(deploy) groups=1000(deploy),27(sudo),100(users)\n');
    expect((await l.run('id')).out).toBe('uid=1000(deploy) gid=1000(deploy) groups=1000(deploy),100(users)\n');
    expect((await l.run('sudo whoami', ['pw'])).out).toBe('[sudo] password for deploy: \ndeploy is not in the sudoers file.\n');
    await l.run('exit');
    await l.run('su - deploy');
    expect((await l.run('groups')).out).toBe('deploy sudo users\n');
    await l.run('sudo -k');
    expect((await l.run('sudo whoami', ['pw'])).out).toBe('[sudo] password for deploy: \nroot\n');
  });

  it('removal from the sudo group also waits for the next login', async () => {
    const l = await withDeploy({ sudo: true });
    await l.run('su - deploy');
    l.m.fs.writeFile('/etc/group', l.m.fs.readFile('/etc/group', root).replace('sudo:x:27:deploy', 'sudo:x:27:'), root);
    expect((await l.run('sudo whoami', ['pw'])).out).toBe('[sudo] password for deploy: \nroot\n');
    await l.run('exit');
    await l.run('su - deploy');
    expect((await l.run('sudo -k; sudo whoami', ['pw'])).out).toContain('deploy is not in the sudoers file.');
  });

  it('three wrong passwords', async () => {
    const l = await withDeploy({ sudo: true });
    await l.run('su - deploy');
    const r = await l.run('sudo ls', ['a', 'b', 'c']);
    expect(r.out).toBe('[sudo] password for deploy: \nSorry, try again.\n[sudo] password for deploy: \nSorry, try again.\n[sudo] password for deploy: \nsudo: 3 incorrect password attempts\n');
    expect(r.exit).toBe(1);
    expect(l.log.at(-1)!.secrets).toEqual(['a', 'b', 'c']);
  });

  it('root needs no password; sudo -k forgets the cache', async () => {
    const l = await withDeploy({ sudo: true });
    expect((await l.run('sudo whoami')).out).toBe('root\n');
    await l.run('su - deploy');
    await l.run('sudo true', ['pw']);
    await l.run('sudo -k');
    expect((await l.run('sudo true', ['pw'])).out).toContain('[sudo] password for deploy: ');
  });

  it('sudo -i and sudo -s open root shells', async () => {
    const l = await withDeploy({ sudo: true });
    await l.run('su - deploy');
    await l.run('sudo -i', ['pw']);
    expect(l.sh.prompt()).toContain('root@vps');
    expect((await l.run('pwd')).out).toBe('/root\n');
    expect((await l.run('umask')).out).toBe('0022\n');
    await l.run('exit');
    expect((await l.run('sudo -s')).out).toBe('');
    expect(l.sh.prompt()).toMatch(/root@vps.*\/home\/deploy/);
    await l.run('exit');
    expect((await l.run('sudo -u root pwd')).out).toBe('/home/deploy\n');
    expect((await l.run('sudo -iu root pwd')).out).toBe('/root\n');
  });

  it('unknown commands and aliases are not found, builtins like cd are not programs', async () => {
    const l = await withDeploy({ sudo: true });
    await l.run('su - deploy');
    expect((await l.run('sudo foo', ['pw'])).out).toContain('sudo: foo: command not found\n');
    expect((await l.run('sudo ll')).out).toBe('sudo: ll: command not found\n');
    expect((await l.run('sudo cd /')).out).toBe('sudo: cd: command not found\n');
    expect((await l.run('sudo echo hi')).out).toBe('hi\n');
  });

  it('sudo adduser records every password typed, in order', async () => {
    const l = await withDeploy({ sudo: true });
    await l.run('su - deploy');
    const r = await l.run('sudo adduser bob', ['pw', 'longerpass1', 'longerpass1', '', '', '', '', '', 'Y']);
    expect(r.exit).toBe(0);
    expect(l.log.at(-1)!.secrets).toEqual(['pw', 'longerpass1', 'longerpass1']);
    expect(getUser(l.m.fs, 'bob')).not.toBeNull();
    expect(l.m.fs.stat('/home/bob').uid).toBe(1001);
  });

  it('sudo cat /etc/shadow works, plain cat does not', async () => {
    const l = await withDeploy({ sudo: true });
    await l.run('su - deploy');
    expect((await l.run('cat /etc/shadow')).out).toBe('cat: /etc/shadow: Permission denied\n');
    expect((await l.run('sudo cat /etc/shadow', ['pw'])).out).toContain('root:*:19962');
  });

  it('sudo -l lists the rule', async () => {
    const l = await withDeploy({ sudo: true });
    await l.run('su - deploy');
    const r = await l.run('sudo -l', ['pw']);
    expect(r.out).toContain('Matching Defaults entries for deploy on vps:\n    env_reset, mail_badpass, secure_path=/usr/local/sbin\\:/usr/local/bin');
    expect(r.out).toContain('User deploy may run the following commands on vps:\n    (ALL : ALL) ALL\n');
  });

  it('sudo -l with no rules', async () => {
    const l = await withDeploy();
    await l.run('su - deploy');
    const r = await l.run('sudo -l', ['pw']);
    expect(r.out).toBe('[sudo] password for deploy: \nSorry, user deploy may not run sudo on vps.\n');
    expect(r.exit).toBe(1);
  });

  it('Ctrl+C at the password prompt is quiet; -S with nothing is a required password', async () => {
    const l = await withDeploy({ sudo: true });
    await l.run('su - deploy');
    const r = await l.run('sudo ls');
    expect(r.out).toBe('[sudo] password for deploy: \n');
    expect(r.exit).toBe(1);
    expect((await l.run('sudo -S ls')).out).toBe('[sudo] password for deploy: sudo: a password is required\n');
    expect((await l.run('sudo -n ls')).out).toBe('sudo: a password is required\n');
  });

  it('no arguments prints usage', async () => {
    const l = await lab();
    const r = await l.run('sudo');
    expect(r.out.startsWith('usage: sudo -h | -K | -k | -V\n')).toBe(true);
    expect(r.exit).toBe(1);
  });

  it('sudo -u unknown user', async () => {
    const l = await lab();
    expect((await l.run('sudo -u nobodyhere ls')).out).toBe('sudo: unknown user nobodyhere\n');
  });
});

describe('sudoers (P3)', () => {
  it('a missing /etc/sudoers breaks sudo the way it does on Ubuntu', async () => {
    const l = await withDeploy({ sudo: true });
    l.m.fs.unlink('/etc/sudoers', root);
    const r = await l.run('sudo whoami');
    expect(r.out).toBe('sudo: unable to stat /etc/sudoers: No such file or directory\nsudo: no valid sudoers sources found, quitting\nsudo: error initializing audit plugin sudoers_audit\n');
    expect(r.exit).toBe(1);
    expect(canSudo(l.m.fs, 'deploy')).toBe(false);
  });

  it('a garbled /etc/sudoers reports the line', async () => {
    const l = await withDeploy({ sudo: true });
    const text = l.m.fs.readFile('/etc/sudoers', root);
    const lines = text.split('\n');
    const idx = lines.findIndex((x) => x.startsWith('%sudo'));
    lines[idx] = '%sudo ALL=(ALL:ALL ALL';
    l.m.fs.writeFile('/etc/sudoers', lines.join('\n'), root);
    const r = await l.run('sudo whoami');
    expect(r.out).toBe(`sudo: parse error in /etc/sudoers near line ${idx + 1}\nsudo: no valid sudoers sources found, quitting\nsudo: error initializing audit plugin sudoers_audit\n`);
    expect(r.exit).toBe(1);
  });

  it('the group grant comes from the %sudo line, not from the group name', async () => {
    const l = await withDeploy({ sudo: true });
    expect(canSudo(l.m.fs, 'deploy')).toBe(true);
    const t = l.m.fs.readFile('/etc/sudoers', root).replace('%sudo\tALL=(ALL:ALL) ALL', '#%sudo\tALL=(ALL:ALL) ALL');
    l.m.fs.writeFile('/etc/sudoers', t, root);
    expect(canSudo(l.m.fs, 'deploy')).toBe(false);
  });

  it('spaced forms and sudoers.d', async () => {
    const l = await lab();
    await l.run('useradd -m ops');
    l.m.fs.writeFile('/etc/sudoers.d/ops', 'ops ALL = (ALL : ALL) ALL\n', root);
    expect(canSudo(l.m.fs, 'ops')).toBe(true);
    l.m.fs.writeFile('/etc/sudoers.d/ops', 'ops ALL=(ALL) NOPASSWD: ALL\n', root);
    expect(canSudo(l.m.fs, 'ops')).toBe(true);
  });

  it('a command-restricted grant is not full sudo and limits what runs', async () => {
    const l = await lab();
    await l.run('useradd -m ops');
    l.m.fs.writeFile('/etc/sudoers.d/ops', 'ops ALL=(ALL) NOPASSWD: /usr/bin/systemctl restart nginx, /usr/bin/uptime\n', root);
    expect(canSudo(l.m.fs, 'ops')).toBe(false);
    const ld = loadSudoers(l.m.fs);
    if (!ld.ok) throw new Error('should load');
    expect(authorize(ld.sudoers, 'ops', ['ops'], { user: 'root' }, '/usr/bin/uptime', []).allowed).toBe(true);
    expect(authorize(ld.sudoers, 'ops', ['ops'], { user: 'root' }, '/usr/bin/systemctl', ['restart', 'nginx']).nopasswd).toBe(true);
    expect(authorize(ld.sudoers, 'ops', ['ops'], { user: 'root' }, '/usr/bin/systemctl', ['stop', 'nginx']).allowed).toBe(false);
    await setPassword(l.m.fs, 'ops', 'opspw');
    await l.run('su - ops');
    const r = await l.run('sudo ls /', ['opspw']);
    expect(r.out).toContain("Sorry, user ops is not allowed to execute '/usr/bin/ls /' as root on vps.");
    expect((await l.run('sudo uptime')).out).toContain('up');
  });

  it('a garbled file in sudoers.d is reported with its own path', async () => {
    const l = await lab();
    l.m.fs.writeFile('/etc/sudoers.d/x', 'nonsense here\n', root);
    const r = await l.run('sudo true');
    expect(r.out).toBe('sudo: parse error in /etc/sudoers.d/x near line 1\nsudo: no valid sudoers sources found, quitting\nsudo: error initializing audit plugin sudoers_audit\n');
  });

  it('world-writable sudoers is refused', async () => {
    const l = await lab();
    l.m.fs.chmod('/etc/sudoers', 0o666, root);
    expect((await l.run('sudo true')).out).toBe('sudo: /etc/sudoers is world writable\nsudo: no valid sudoers sources found, quitting\nsudo: error initializing audit plugin sudoers_audit\n');
  });
});

describe('visudo', () => {
  it('checks syntax with -c', async () => {
    const l = await lab();
    expect((await l.run('visudo -c')).out).toBe('/etc/sudoers: parsed OK\n');
    l.m.fs.writeFile('/etc/sudoers', 'garbage line\n', root);
    const r = await l.run('visudo -c');
    expect(r.out).toContain('>>> /etc/sudoers: syntax error near line 1 <<<');
    expect(r.exit).toBe(1);
  });
  it('non-root is refused', async () => {
    const l = await withDeploy();
    await l.run('su - deploy');
    expect((await l.run('visudo')).out).toBe('visudo: /etc/sudoers: Permission denied\n');
  });
});

describe('su', () => {
  it('su - deploy lands in the home and exit returns to root', async () => {
    const l = await withDeploy();
    await l.run('su - deploy');
    expect((await l.run('pwd')).out).toBe('/home/deploy\n');
    expect(l.sh.prompt()).toContain('deploy@vps');
    expect((await l.run('umask')).out).toBe('0002\n');
    const r = await l.run('exit');
    expect(r.out).toBe('logout\n');
    expect(l.sh.prompt()).toContain('root@vps');
    expect(l.sh.prompt()).toContain('~');
  });

  it('su as a regular user asks for the target password', async () => {
    const l = await withDeploy();
    await l.run('useradd -m other');
    await l.run('su - deploy');
    const bad = await l.run('su - other', ['x']);
    expect(bad.out).toBe('Password: \nsu: Authentication failure\n');
    expect(bad.exit).toBe(1);
    const root = await l.run('su -', ['pw']);
    expect(root.out).toContain('su: Authentication failure');
    expect(l.log.at(-1)!.secrets).toEqual(['pw']);
  });

  it('su user keeps the directory (non-login)', async () => {
    const l = await withDeploy();
    await l.run('cd /tmp');
    await l.run('su deploy');
    expect((await l.run('pwd')).out).toBe('/tmp\n');
    expect((await l.run('exit')).out).toBe('exit\n');
  });

  it('su -c runs one command', async () => {
    const l = await withDeploy();
    expect((await l.run("su - deploy -c 'pwd; whoami'")).out).toBe('/home/deploy\ndeploy\n');
    expect(l.sh.prompt()).toContain('root@vps');
  });

  it('unknown user', async () => {
    const l = await lab();
    expect((await l.run('su nosuch')).out).toBe('su: user nosuch does not exist or the user entry does not contain all the required fields\n');
  });
});

describe('usermod / groups', () => {
  it('usermod -G without -a replaces the groups', async () => {
    const l = await withDeploy({ sudo: true });
    await l.run('groupadd docker');
    expect(groupsOf(l.m.fs, 'deploy')).toContain('sudo');
    await l.run('usermod -G docker deploy');
    expect(groupsOf(l.m.fs, 'deploy')).toEqual(['deploy', 'docker']);
    expect(canSudo(l.m.fs, 'deploy')).toBe(false);
    await l.run('usermod -aG sudo deploy');
    expect(groupsOf(l.m.fs, 'deploy')).toEqual(['deploy', 'sudo', 'docker']);
  });

  it('usermod errors', async () => {
    const l = await withDeploy();
    expect((await l.run('usermod -aG nosuch deploy')).out).toBe("usermod: group 'nosuch' does not exist\n");
    expect((await l.run('usermod -aG sudo ghost')).out).toBe("usermod: user 'ghost' does not exist\n");
    expect((await l.run('usermod -a deploy')).out).toBe('usermod: -a flag is only allowed with the -G flag\n');
    await l.run('su - deploy');
    expect((await l.run('usermod -aG sudo deploy')).out).toBe("usermod: Permission denied.\nusermod: cannot lock /etc/passwd; try again later.\n");
  });

  it('rename a user the Ubuntu way: usermod -l, groupmod -n, usermod -d -m', async () => {
    const l = await lab();
    await l.run('adduser trainee', ['pw', 'pw', '', '', '', '', '', 'Y']);
    await l.run('usermod -aG sudo trainee');
    l.m.fs.writeFile('/home/trainee/notes.txt', 'hi', root);
    expect(await l.run('usermod -l deploy trainee')).toEqual({ out: '', exit: 0 });
    expect(getUser(l.m.fs, 'trainee')).toBeNull();
    expect(getUser(l.m.fs, 'deploy')).toMatchObject({ uid: 1000, home: '/home/trainee' });
    expect(getShadow(l.m.fs, 'deploy')).not.toBeNull();
    expect(groupsOf(l.m.fs, 'deploy')).toEqual(['trainee', 'sudo', 'users']);
    expect(await l.run('groupmod -n deploy trainee')).toEqual({ out: '', exit: 0 });
    expect(groupsOf(l.m.fs, 'deploy')).toEqual(['deploy', 'sudo', 'users']);
    expect(await l.run('usermod -d /home/deploy -m deploy')).toEqual({ out: '', exit: 0 });
    expect(getUser(l.m.fs, 'deploy')?.home).toBe('/home/deploy');
    expect(l.m.fs.readFile('/home/deploy/notes.txt', root)).toBe('hi');
    expect(l.m.fs.exists('/home/trainee')).toBe(false);
    expect((await l.run('ls -ld /home/deploy')).out).toMatch(/ deploy deploy .* \/home\/deploy\n$/);
  });

  it('usermod -l / -d -m and groupmod errors', async () => {
    const l = await withDeploy();
    await l.run('useradd -m guest');
    expect(await l.run('usermod -l guest deploy')).toEqual({ out: "usermod: user 'guest' already exists\n", exit: 9 });
    expect(await l.run('usermod -l Bad! deploy')).toEqual({ out: "usermod: invalid user name 'Bad!'\n", exit: 3 });
    expect(await l.run('usermod -d /home/guest -m deploy')).toEqual({ out: 'usermod: directory /home/guest exists\n', exit: 12 });
    expect(await l.run('usermod -m deploy')).toEqual({ out: 'usermod: -m flag is only allowed with the -d flag\n', exit: 2 });
    expect(await l.run('groupmod -n x nosuch')).toEqual({ out: "groupmod: group 'nosuch' does not exist\n", exit: 6 });
    expect(await l.run('groupmod -n guest deploy')).toEqual({ out: "groupmod: group 'guest' already exists\n", exit: 9 });
    expect((await l.run('groupmod deploy')).exit).toBe(0);
    expect((await l.run('groupmod')).out).toContain('Usage: groupmod [options] GROUP');
    expect(await l.run('groupmod -g 1001 deploy')).toEqual({ out: "groupmod: GID '1001' already exists\n", exit: 4 });
    expect((await l.run('groupmod -g 2000 deploy')).exit).toBe(0);
    expect(getUser(l.m.fs, 'deploy')?.gid).toBe(2000);
    await l.run('su - deploy');
    expect((await l.run('groupmod -n x deploy')).out).toBe('groupmod: Permission denied.\ngroupmod: cannot lock /etc/group; try again later.\n');
  });

  it('usermod -l on a user who is logged in', async () => {
    const l = await withDeploy();
    await l.run('su - deploy');
    const start = l.tty.raw.length;
    expect(await l.sh.run('usermod -l x deploy', { user: 'root', login: false })).toBe(8);
    expect(l.tty.raw.slice(start)).toMatch(/usermod: user deploy is currently used by process \d+/);
    expect(getUser(l.m.fs, 'deploy')).not.toBeNull();
  });

  it('id and groups', async () => {
    const l = await withDeploy({ sudo: true });
    expect((await l.run('id')).out).toBe('uid=0(root) gid=0(root) groups=0(root)\n');
    expect((await l.run('id deploy')).out).toBe('uid=1000(deploy) gid=1000(deploy) groups=1000(deploy),27(sudo),100(users)\n');
    expect((await l.run('groups deploy')).out).toBe('deploy : deploy sudo users\n');
    expect((await l.run('id -u deploy')).out).toBe('1000\n');
    expect((await l.run('id -un')).out).toBe('root\n');
    expect((await l.run('id nobodyx')).out).toBe("id: ‘nobodyx’: no such user\n");
    expect((await l.run('whoami')).out).toBe('root\n');
  });

  it('gpasswd -a / -d', async () => {
    const l = await withDeploy();
    expect((await l.run('gpasswd -a deploy sudo')).out).toBe('Adding user deploy to group sudo\n');
    expect(groupsOf(l.m.fs, 'deploy')).toContain('sudo');
    expect((await l.run('gpasswd -d deploy sudo')).out).toBe('Removing user deploy from group sudo\n');
    expect(groupsOf(l.m.fs, 'deploy')).not.toContain('sudo');
  });

  it('useradd -m -s -G and userdel -r', async () => {
    const l = await lab();
    await l.run('groupadd docker');
    expect((await l.run('useradd -m -s /bin/bash -G docker app')).out).toBe('');
    expect(getUser(l.m.fs, 'app')?.shell).toBe('/bin/bash');
    expect(l.m.fs.exists('/home/app/.bashrc')).toBe(true);
    expect(groupsOf(l.m.fs, 'app')).toEqual(['app', 'docker']);
    expect((await l.run('useradd app')).out).toBe("useradd: user 'app' already exists\n");
    expect((await l.run('useradd -G nosuch x')).out).toBe("useradd: group 'nosuch' does not exist\n");
    const r = await l.run('userdel -r app');
    expect(r.out).toContain('userdel: app mail spool (/var/mail/app) not found\n');
    expect(getUser(l.m.fs, 'app')).toBeNull();
    expect(l.m.fs.exists('/home/app')).toBe(false);
    expect(l.m.fs.readFile('/etc/group', root)).not.toContain('app:');
    expect(l.m.fs.readFile('/etc/group', root)).toContain('docker:x:1000:\n');
  });

  it('userdel refuses a logged in user', async () => {
    const l = await withDeploy({ sudo: true });
    await l.run('su - deploy');
    const r = await l.run('sudo userdel deploy', ['pw']);
    expect(r.out).toMatch(/userdel: user deploy is currently used by process \d+\n$/);
    expect(r.exit).toBe(8);
    expect(getUser(l.m.fs, 'deploy')).not.toBeNull();
  });

  it('deluser', async () => {
    const l = await withDeploy();
    await l.run('adduser deploy sudo');
    expect((await l.run('deluser deploy sudo')).out).toBe("info: Removing user `deploy' from group `sudo' ...\n");
    expect((await l.run('deluser deploy sudo')).out).toBe("fatal: The user `deploy' is not a member of group `sudo'.\n");
    expect((await l.run('deluser --remove-home deploy')).out).toBe("info: Looking for files to backup/remove ...\ninfo: Removing files ...\ninfo: Removing crontab ...\ninfo: Removing user `deploy' ...\n");
    expect(l.m.fs.exists('/home/deploy')).toBe(false);
    expect((await l.run('deluser deploy')).out).toBe("fatal: The user `deploy' does not exist.\n");
  });
});

describe('passwd', () => {
  it('root sets a password for another user', async () => {
    const l = await withDeploy();
    const r = await l.run('passwd deploy', ['newpassword9', 'newpassword9']);
    expect(r.out).toBe('New password: \nRetype new password: \npasswd: password updated successfully\n');
    expect(await checkPassword(l.m.fs, 'deploy', 'newpassword9')).toBe(true);
    expect(l.log.at(-1)!.secrets).toEqual(['newpassword9', 'newpassword9']);
  });

  it('a user changes their own password with the current one', async () => {
    const l = await withDeploy();
    await l.run('su - deploy');
    const r = await l.run('passwd', ['pw', 'brandnewpass1', 'brandnewpass1']);
    expect(r.out).toBe('Changing password for deploy.\nCurrent password: \nNew password: \nRetype new password: \npasswd: password updated successfully\n');
    expect(await checkPassword(l.m.fs, 'deploy', 'brandnewpass1')).toBe(true);
    const bad = await l.run('passwd', ['wrong']);
    expect(bad.out).toContain('passwd: Authentication token manipulation error\npasswd: password unchanged\n');
    expect((await l.run('passwd root')).out).toBe('passwd: You may not view or modify password information for root.\n');
  });

  it('quality check forces ordinary users to pick a better password', async () => {
    const l = await withDeploy();
    await l.run('su - deploy');
    const r = await l.run('passwd', ['pw', 'short', 'short', 'short', 'x', 'x', 'x']);
    expect(r.out).toContain('BAD PASSWORD: The password is shorter than 8 characters');
    expect(r.out).toContain('passwd: Have exhausted maximum number of retries for service\npasswd: password unchanged\n');
  });

  it('lock, unlock and status', async () => {
    const l = await withDeploy();
    expect((await l.run('passwd -S deploy')).out).toMatch(/^deploy P \d{4}-\d\d-\d\d 0 99999 7 -1\n$/);
    expect((await l.run('passwd -l deploy')).out).toBe('passwd: password expiry information changed.\n');
    expect((await l.run('passwd -S deploy')).out).toMatch(/^deploy L /);
    await l.run('passwd -u deploy');
    expect((await l.run('passwd -S deploy')).out).toMatch(/^deploy P /);
  });
});

describe('chmod / chown / chgrp', () => {
  it('octal and symbolic modes', async () => {
    const l = await lab();
    await l.run('touch f');
    await l.run('chmod 600 f');
    expect((await l.run('ls -l f')).out).toMatch(/^-rw------- /);
    await l.run('chmod u+x,g=r f');
    expect((await l.run('ls -l f')).out).toMatch(/^-rwxr----- /);
    await l.run('chmod a+r,o-r,g+w f');
    expect((await l.run('ls -l f')).out).toMatch(/^-rwxrw---- /);
    await l.run('chmod -x f');
    expect((await l.run('ls -l f')).out).toMatch(/^-rw-rw---- /);
    await l.run('chmod +x f');
    expect((await l.run('ls -l f')).out).toMatch(/^-rwxrwx--x /);
    await l.run('chmod g=u f');
    expect((await l.run('ls -l f')).out).toMatch(/^-rwxrwx--x /);
    await l.run('chmod 0644 f');
    expect((await l.run('ls -l f')).out).toMatch(/^-rw-r--r-- /);
  });

  it('-R, -v and errors', async () => {
    const l = await lab();
    await l.run('mkdir -p d/e && touch d/e/f d/g');
    await l.run('chmod -R go-rwx d');
    expect((await l.run('ls -l d/g')).out).toMatch(/^-rw------- /);
    expect((await l.run('ls -ld d/e')).out).toMatch(/^drwx------ /);
    expect((await l.run('chmod -v 644 d/g')).out).toBe("mode of 'd/g' changed from 0600 (rw-------) to 0644 (rw-r--r--)\n");
    expect((await l.run('chmod 644 nope')).out).toBe("chmod: cannot access 'nope': No such file or directory\n");
    expect((await l.run('chmod 999 d/g')).out).toBe("chmod: invalid mode: ‘999’\nTry 'chmod --help' for more information.\n");
    expect((await l.run('chmod')).out).toBe("chmod: missing operand\nTry 'chmod --help' for more information.\n");
    expect((await l.run('chmod 644')).out).toBe("chmod: missing operand after ‘644’\nTry 'chmod --help' for more information.\n");
  });

  it('non-owners cannot chmod', async () => {
    const l = await withDeploy();
    await l.run('su - deploy');
    expect((await l.run('chmod 777 /etc/hostname')).out).toBe("chmod: changing permissions of '/etc/hostname': Operation not permitted\n");
    expect((await l.run('cat /etc/shadow')).out).toBe('cat: /etc/shadow: Permission denied\n');
  });

  it('chown user:group -R and chgrp', async () => {
    const l = await withDeploy();
    await l.run('mkdir -p /srv/app/sub && touch /srv/app/sub/f');
    await l.run('chown -R deploy:deploy /srv/app');
    expect((await l.run('ls -l /srv/app/sub/f')).out).toMatch(/^-rw-r--r-- 1 deploy deploy /);
    await l.run('chown root: /srv/app/sub/f');
    expect((await l.run('ls -l /srv/app/sub/f')).out).toMatch(/ root root /);
    await l.run('chgrp users /srv/app/sub/f');
    expect((await l.run('ls -l /srv/app/sub/f')).out).toMatch(/ root users /);
    await l.run('chown :deploy /srv/app/sub/f');
    expect((await l.run('ls -l /srv/app/sub/f')).out).toMatch(/ root deploy /);
    expect((await l.run('chown nosuch f')).out).toBe("chown: invalid user: ‘nosuch’\nTry 'chown --help' for more information.\n");
    expect((await l.run('chown :nosuch f')).out).toBe("chown: invalid group: ‘:nosuch’\nTry 'chown --help' for more information.\n");
    await l.run('su - deploy');
    expect((await l.run('chown root /srv/app/sub')).out).toBe("chown: changing ownership of '/srv/app/sub': Operation not permitted\n");
  });
});
