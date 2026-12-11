import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { Machine } from '../../src/lab/core/machine';
import { addUser, getUser, setPassword, updatePasswd } from '../../src/lab/core/users';
import { effectiveSshd } from '../../src/lab/sim/sshd';
import { createHash } from 'node:crypto';
import { canReconnect, tryReconnect } from '../../src/lab/commands/ssh';
import { isLockedOut, sshAllowed } from '../../src/lab/commands/ufw';
import { decodePrivate, fingerprint, parsePubLine, randomart } from '../../src/lab/sim/sshkeys';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const sshdConfig = (m: Machine) => m.fs.readFile('/etc/ssh/sshd_config', ROOT);

type L = Awaited<ReturnType<typeof lab>>;

/** root has a key, deploy exists with a password and the root key in authorized_keys. */
async function withKeys(o: { user?: string } = {}): Promise<L> {
  const l = await lab(o);
  const { m, run } = l;
  if (!getUser(m.fs, 'deploy')) addUser(m.fs, { name: 'deploy', createHome: true, shell: '/bin/bash' });
  updatePasswd(m.fs, 'deploy', { gecos: 'Deploy,,,' });
  await setPassword(m.fs, 'deploy', 'hunter22pw');
  await run('ssh-keygen -q -N "" -f /root/.ssh/id_ed25519');
  await run('cat /root/.ssh/id_ed25519.pub >> /root/.ssh/authorized_keys');
  await run('mkdir -p /home/deploy/.ssh && cat /root/.ssh/id_ed25519.pub >> /home/deploy/.ssh/authorized_keys && chown -R deploy:deploy /home/deploy/.ssh && chmod 700 /home/deploy/.ssh && chmod 600 /home/deploy/.ssh/authorized_keys');
  await run('ssh -o StrictHostKeyChecking=no root@localhost true');
  return l;
}
const edit = (m: Machine, from: string, to: string) => m.fs.writeFile('/etc/ssh/sshd_config', sshdConfig(m).replace(from, to), ROOT);

describe('brief cases', () => {
  it('ufw enable with no ssh rule keeps the open session; exiting then cannot reconnect (R14)', async () => {
    const { run, m, sh } = await lab();
    const r = await run('ufw enable', ['y']);
    expect(r.out).toContain('Command may disrupt existing ssh connections. Proceed with operation (y|n)? ');
    expect(r.out).toContain('Firewall is active and enabled on system startup\n');
    expect(r.out).not.toContain('Broken pipe');
    expect(sh.closed).toBe(false);
    expect(m.s.lockedOut).toBe(true); // derived: the firewall blocks the ssh port
    expect(m.s.events.some((e) => e.t === 'disconnect')).toBe(false);
    expect((await run('whoami')).out).toBe('root\n');
    await run('exit');
    expect(sh.closed).toBe(true);
    const c = tryReconnect(m);
    expect(c).toMatchObject({ ok: false, message: 'ssh: connect to host 203.0.113.10 port 22: Connection timed out' });
    expect(m.s.events.some((e) => e.t === 'disconnect' && e.reason === 'ufw')).toBe(true);
  });

  it('ufw allow OpenSSH then enable: not locked, status shows the row', async () => {
    const { run, m, sh } = await lab();
    const a = await run('ufw allow OpenSSH');
    expect(a.out).toBe('Rules updated\nRules updated (v6)\n');
    await run('ufw enable', ['y']);
    expect(m.s.lockedOut).toBe(false);
    expect(sh.closed).toBe(false);
    const s = await run('ufw status');
    expect(s.out).toContain('Status: active\n');
    expect(s.out).toContain('To                         Action      From\n--                         ------      ----\n');
    expect(s.out).toContain('OpenSSH                    ALLOW       Anywhere\n');
    expect(s.out).toContain('OpenSSH (v6)               ALLOW       Anywhere (v6)\n');
  });

  it("ufw allow 'Nginx Full' before nginx is installed fails; after install it works", async () => {
    const { run } = await lab();
    const r = await run("ufw allow 'Nginx Full'");
    expect(r.out).toBe("ERROR: Could not find a profile matching 'Nginx Full'\n");
    expect(r.exit).toBe(1);
    await run('apt install -y nginx');
    expect((await run("ufw allow 'Nginx Full'")).out).toBe('Rules updated\nRules updated (v6)\n');
    expect((await run('ufw app list')).out).toBe('Available applications:\n  Nginx Full\n  Nginx HTTP\n  Nginx HTTPS\n  OpenSSH\n');
  });

  it('PermitRootLogin no without reload still allows root; after restart it is denied', async () => {
    const { run, m } = await withKeys();
    edit(m, '#PermitRootLogin prohibit-password', 'PermitRootLogin no');
    expect((await run('ssh root@localhost whoami')).out).toBe('root\n');
    expect((await run('systemctl restart ssh')).exit).toBe(0);
    const r = await run('ssh root@localhost whoami');
    expect(r.out).toBe('root@localhost: Permission denied (publickey).\n');
    expect(r.exit).toBe(255);
  });

  it('typo PermitRootLogn: sshd -t prints the line number; restart fails and the old config stays loaded', async () => {
    const { run, m } = await withKeys();
    const before = m.s.sshd.loaded!.hash;
    const text = sshdConfig(m).replace('#PermitRootLogin prohibit-password', 'PermitRootLogn no');
    m.fs.writeFile('/etc/ssh/sshd_config', text, ROOT);
    const line = text.split('\n').findIndex((l) => l.startsWith('PermitRootLogn')) + 1;
    const t = await run('sshd -t');
    expect(t.out).toBe(`/etc/ssh/sshd_config: line ${line}: Bad configuration option: PermitRootLogn\n/etc/ssh/sshd_config: terminating, 1 bad configuration options\n`);
    expect(t.exit).toBe(255);
    const r = await run('systemctl restart ssh');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('Job for ssh.service failed');
    const j = await run('journalctl -u ssh -n 8 --no-pager');
    expect(j.out).toContain(`Bad configuration option: PermitRootLogn`);
    expect(m.s.sshd.loaded!.hash).toBe(before);
  });
});

describe('sshd_config', () => {
  it('first match wins: the drop-in (PasswordAuthentication no) beats a later yes in the main file', async () => {
    const { m } = await lab();
    expect(effectiveSshd(m.fs).passwordAuthentication).toBe(false);
    edit(m, '#PasswordAuthentication yes', 'PasswordAuthentication yes');
    expect(effectiveSshd(m.fs).passwordAuthentication).toBe(false);
  });

  it('a directive above the Include does win', async () => {
    const { m } = await lab();
    m.fs.writeFile('/etc/ssh/sshd_config', 'PasswordAuthentication yes\n' + sshdConfig(m), ROOT);
    expect(effectiveSshd(m.fs).passwordAuthentication).toBe(true);
  });

  it('defaults and errors', async () => {
    const { m } = await lab();
    const e = effectiveSshd(m.fs);
    expect(e).toMatchObject({ permitRootLogin: 'prohibit-password', passwordAuthentication: false, port: 22, errors: [] });
  });

  it('bad values are fatal one-liners', async () => {
    const { m, run } = await lab();
    m.fs.writeFile('/etc/ssh/sshd_config', 'PermitRootLogin maybe\n', ROOT);
    expect((await run('sshd -t')).out).toBe('/etc/ssh/sshd_config line 1: unsupported option "maybe".\n');
    m.fs.writeFile('/etc/ssh/sshd_config', 'PasswordAuthentication maybe\n', ROOT);
    expect((await run('sshd -t')).out).toBe('/etc/ssh/sshd_config line 1: unsupported option "maybe".\n');
    m.fs.writeFile('/etc/ssh/sshd_config', 'PasswordAuthentication true\n', ROOT);
    expect((await run('sshd -t')).out).toBe('/etc/ssh/sshd_config line 1: unsupported option "true".\n');
    m.fs.writeFile('/etc/ssh/sshd_config', 'Port 99999\n', ROOT);
    expect((await run('sshd -t')).out).toBe('/etc/ssh/sshd_config line 1: Badly formatted port number.\n');
  });

  it('an error inside a drop-in names that file', async () => {
    const { m, run } = await lab();
    m.fs.writeFile('/etc/ssh/sshd_config.d/70-x.conf', '# x\nPasswordAuthenticaton yes\n', ROOT);
    expect((await run('sshd -t')).out).toBe('/etc/ssh/sshd_config.d/70-x.conf: line 2: Bad configuration option: PasswordAuthenticaton\n/etc/ssh/sshd_config.d/70-x.conf: terminating, 1 bad configuration options\n');
  });

  it('sshd -t is silent and exit 0 on a good config', async () => {
    const { run } = await lab();
    expect(await run('sshd -t')).toEqual({ out: '', exit: 0 });
  });

  it('sshd -t as a normal user cannot read the host keys', async () => {
    const { run, m } = await lab();
    addUser(m.fs, { name: 'deploy', createHome: true, shell: '/bin/bash' });
    const r = await run('su - deploy -c "sshd -t"');
    expect(r.out).toBe('sshd: no hostkeys available -- exiting.\n');
    expect(r.exit).toBe(1);
  });

  it('reload with a bad config fails and keeps the service running', async () => {
    const { run, m } = await withKeys();
    m.fs.writeFile('/etc/ssh/sshd_config', sshdConfig(m) + '\nBogusOption yes\n', ROOT);
    const r = await run('systemctl reload ssh');
    expect(r.exit).not.toBe(0);
    expect(m.s.services.ssh.active).toBe(true);
  });

  it('restart stores the loaded hash and snapshot', async () => {
    const { run, m } = await withKeys();
    const h0 = m.s.sshd.loaded!.hash;
    edit(m, '#PermitRootLogin prohibit-password', 'PermitRootLogin yes');
    expect(m.s.sshd.loaded!.permitRootLogin).toBe('prohibit-password');
    await run('systemctl reload ssh');
    expect(m.s.sshd.loaded!.permitRootLogin).toBe('yes');
    expect(m.s.sshd.loadedConfigHash).not.toBe(h0);
    expect(m.s.services.ssh.loadedConfigHash).toBe(m.s.sshd.loadedConfigHash);
  });

  it('Port change needs daemon-reload and a restart of ssh.socket', async () => {
    const { run, m } = await withKeys();
    edit(m, '#Port 22', 'Port 2222');
    await run('systemctl restart ssh');
    expect(m.s.listeners.find((l) => l.owner === 'sshd')!.port).toBe(22);
    expect((await run('ssh -p 2222 root@localhost true')).out).toBe('ssh: connect to host localhost port 2222: Connection refused\n');
    await run('systemctl daemon-reload');
    await run('systemctl restart ssh.socket');
    expect(m.s.listeners.find((l) => l.owner === 'sshd')!.port).toBe(2222);
    expect((await run('ssh -p 22 root@localhost true')).out).toBe('ssh: connect to host localhost port 22: Connection refused\n');
    expect((await run('ssh -p 2222 root@localhost whoami')).out).toBe('root\n');
    expect((await run('ss -tln')).out).toContain(':2222');
  });

  it('after a Port change, ufw allow OpenSSH (22) does not protect the new port', async () => {
    const { run, m } = await withKeys();
    edit(m, '#Port 22', 'Port 2222');
    await run('systemctl daemon-reload');
    await run('systemctl restart ssh.socket');
    await run('ufw allow OpenSSH');
    await run('ufw enable', ['y']);
    expect(m.s.lockedOut).toBe(true);
    expect(canReconnect(m, 2222)).toMatchObject({ ok: false, reason: 'ufw is blocking the ssh port', blockedBy: 'ufw' });
    expect(canReconnect(m)).toMatchObject({ ok: false, reason: 'nothing is listening on that port' });
    await run('ufw allow 2222/tcp');
    expect(m.s.lockedOut).toBe(false);
    expect(canReconnect(m, 2222).ok).toBe(true);
  });

  it('derived lock: a Port in the file only matters after daemon-reload + socket restart or a reboot', async () => {
    const { run, m } = await withKeys();
    await run('ufw allow OpenSSH');
    await run('ufw --force enable');
    edit(m, '#Port 22', 'Port 2222');
    await run('systemctl daemon-reload');
    expect(m.s.lockedOut).toBe(false);
    expect(canReconnect(m).ok).toBe(true);
    await run('reboot');
    expect(m.s.lockedOut).toBe(true);
    expect(canReconnect(m).ok).toBe(false);
  });

  it('isLockedOut is pure: Port move, then stop ssh.socket (sshd falls back to its loaded port)', async () => {
    const { run, m } = await withKeys();
    await run('ufw allow OpenSSH');
    await run('ufw --force enable');
    edit(m, '#Port 22', 'Port 2222');
    await run('systemctl daemon-reload');
    await run('systemctl restart ssh.socket');
    expect(isLockedOut(m)).toBe(true);
    await run('systemctl stop ssh.socket');
    expect(isLockedOut(m)).toBe(false); // ssh.service listens on its loaded port 22
    m.s.lockedOut = true; // a stale cache must not matter
    expect(isLockedOut(m)).toBe(false);
  });

  it('isLockedOut is pure: Port change + reload ssh with the socket inactive', async () => {
    const { run, m } = await withKeys();
    await run('ufw allow OpenSSH');
    await run('ufw --force enable');
    await run('systemctl stop ssh.socket');
    expect(isLockedOut(m)).toBe(false);
    edit(m, '#Port 22', 'Port 2222');
    await run('systemctl reload ssh');
    expect(isLockedOut(m)).toBe(true);
    m.s.lockedOut = false;
    expect(isLockedOut(m)).toBe(true);
  });

  it('journal, status and ss use the loaded socket port', async () => {
    const { run, m } = await withKeys();
    edit(m, '#Port 22', 'Port 2222');
    await run('systemctl daemon-reload');
    await run('systemctl restart ssh.socket');
    await run('systemctl restart ssh');
    expect((await run('journalctl -u ssh --no-pager -n 6')).out).toContain('Server listening on 0.0.0.0 port 2222.');
    const st = (await run('systemctl status ssh.socket')).out;
    expect(st).toContain('Active: active (listening)');
    expect(st).toContain('Listen: [::]:2222 (Stream)');
  });

  it('reboot with a broken sshd config: ssh.service fails, the socket still listens, connections fail', async () => {
    const { run, m, sh } = await withKeys();
    m.fs.writeFile('/etc/ssh/sshd_config', sshdConfig(m) + '\nBogusOption yes\n', ROOT);
    await run('reboot');
    sh.reconnect();
    expect(m.s.services.ssh.active).toBe(false);
    expect(m.s.services['ssh.socket'].active).toBe(true);
    const r = await run('ssh root@localhost true');
    expect(r.out).toBe('kex_exchange_identification: Connection closed by remote host\nConnection closed by 127.0.0.1 port 22\n');
    expect(canReconnect(m)).toMatchObject({ ok: false, message: 'kex_exchange_identification: Connection closed by remote host' });
  });
});

describe('host keys and fingerprints', () => {
  it('seeds the host keys with the right modes', async () => {
    const { m } = await lab();
    for (const t of ['ecdsa', 'ed25519', 'rsa']) {
      expect(m.fs.stat(`/etc/ssh/ssh_host_${t}_key`).mode & 0o777).toBe(0o600);
      expect(m.fs.stat(`/etc/ssh/ssh_host_${t}_key.pub`).mode & 0o777).toBe(0o644);
      expect(m.fs.stat(`/etc/ssh/ssh_host_${t}_key`).uid).toBe(0);
    }
  });

  it('ssh-keygen -lf on the host key prints the fingerprint of the first-connect prompt', async () => {
    const { run } = await lab();
    const l = await run('ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub');
    const fp = /^256 (SHA256:\S+) root@vps \(ED25519\)\n$/.exec(l.out)![1];
    await run('ssh-keygen -q -N "" -f /root/.ssh/id_ed25519');
    await run('cat /root/.ssh/id_ed25519.pub >> /root/.ssh/authorized_keys');
    const r = await run('ssh root@localhost true', ['yes']);
    expect(r.out).toContain(`ED25519 key fingerprint is ${fp}.\n`);
  });

  it('fingerprints hash the decoded key bytes (like the real ssh-keygen -l)', () => {
    const blob = 'AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
    const want = createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '');
    expect(fingerprint(blob)).toBe(`SHA256:${want}`);
  });
});

describe('provider console', () => {
  it('starts a root login that ufw and sshd rules never affect, and exits without ssh text', async () => {
    const { run, m, sh } = await lab();
    await run('ufw enable', ['y']);
    await run('exit');
    expect(tryReconnect(m).ok).toBe(false);
    sh.reconnect('root', { console: true });
    expect(sh.closed).toBe(false);
    expect(sh.console).toBe(true);
    expect(sh.prompt()).toContain('root@vps');
    await run('ufw allow OpenSSH');
    expect(m.s.lockedOut).toBe(false);
    expect(canReconnect(m).ok).toBe(true);
    expect((await run('exit')).out).toBe('logout\n');
    expect(sh.closed).toBe(true);
    sh.reconnect();
    expect(sh.console).toBe(false);
  });
});

describe('ssh client minors', () => {
  it('ssh -V needs no host', async () => {
    const { run } = await lab();
    expect(await run('ssh -V')).toEqual({ out: 'OpenSSH_9.6p1 Ubuntu-3ubuntu13.5, OpenSSL 3.0.13 30 Jan 2024\n', exit: 0 });
  });

  it('-o values keep their case (UserKnownHostsFile path)', async () => {
    const { run, m } = await withKeys();
    await run('ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/tmp/KH root@127.0.0.1 true');
    expect(m.fs.exists('/tmp/KH')).toBe(true);
    expect(m.fs.exists('/tmp/kh')).toBe(false);
  });

  it('ssh-copy-id uses an already authorized key before asking for a password', async () => {
    const l = await withKeys();
    const { run, m } = l;
    await run('rm /home/deploy/.ssh/authorized_keys.none 2>/dev/null; true');
    m.fs.writeFile('/etc/ssh/sshd_config.d/60-cloudimg-settings.conf', 'PasswordAuthentication yes\n', ROOT);
    await run('systemctl reload ssh');
    await run('ssh-keygen -q -N "" -f /root/.ssh/id_rsa');
    const r = await run('ssh-copy-id -i /root/.ssh/id_rsa.pub deploy@localhost');
    expect(r.out).not.toContain("password: ");
    expect(r.out).toContain('Number of key(s) added: 1');
    expect(m.fs.readFile('/home/deploy/.ssh/authorized_keys', ROOT)).toContain(m.fs.readFile('/root/.ssh/id_rsa.pub', ROOT).trim());
  });
});

describe('ssh client', () => {
  it('first connection asks to confirm the host key, writes known_hosts, then logs in with a key', async () => {
    const { run, m } = await lab();
    addUser(m.fs, { name: 'deploy', createHome: true, shell: '/bin/bash' });
    await run('ssh-keygen -q -N "" -f /root/.ssh/id_ed25519');
    await run('cat /root/.ssh/id_ed25519.pub >> /root/.ssh/authorized_keys');
    const r = await run('ssh root@localhost', ['yes']);
    expect(r.out).toContain("The authenticity of host 'localhost (127.0.0.1)' can't be established.\n");
    expect(r.out).toMatch(/ED25519 key fingerprint is SHA256:[A-Za-z0-9+/]{43}\.\nThis key is not known by any other names\.\nAre you sure you want to continue connecting \(yes\/no\/\[fingerprint\]\)\? yes\n/);
    expect(r.out).toContain("Warning: Permanently added 'localhost' (ED25519) to the list of known hosts.\n");
    expect(r.out).toContain('Welcome to Ubuntu 24.04.1 LTS');
    expect(m.fs.exists('/root/.ssh/known_hosts')).toBe(true);
    const out = await run('exit');
    expect(out.out).toBe('logout\nConnection to localhost closed.\n');
    // second time: no question
    const again = await run('ssh root@localhost true');
    expect(again.out).toBe('');
    expect(again.exit).toBe(0);
  });

  it('answering no fails host key verification', async () => {
    const { run } = await withKeys();
    const r = await run('ssh deploy@127.0.0.1 true', ['no']);
    expect(r.out).toContain('Host key verification failed.\n');
    expect(r.exit).toBe(255);
  });

  it('login shell for the target user, MOTD and Last login on the second visit, exit returns', async () => {
    const { run } = await withKeys();
    const first = await run('ssh deploy@localhost');
    expect(first.out).toContain('Welcome to Ubuntu');
    expect(first.out).not.toContain('Last login');
    expect((await run('whoami')).out).toBe('deploy\n');
    expect((await run('pwd')).out).toBe('/home/deploy\n');
    expect((await run('exit')).out).toBe('logout\nConnection to localhost closed.\n');
    expect((await run('whoami')).out).toBe('root\n');
    const second = await run('ssh deploy@localhost');
    expect(second.out).toMatch(/Last login: Mon Nov 30 10:\d\d:\d\d 2026 from 127\.0\.0\.1\n/);
  });

  it('password auth is off by default: no key means Permission denied (publickey)', async () => {
    const { run, m } = await withKeys();
    await run('rm /home/deploy/.ssh/authorized_keys');
    const r = await run('ssh deploy@localhost true');
    expect(r.out).toBe('deploy@localhost: Permission denied (publickey).\n');
    expect(r.exit).toBe(255);
    const j = await run('journalctl -u ssh --no-pager -n 3');
    expect(j.out).not.toContain('Accepted publickey for deploy');
    expect(m.fs.readFile('/var/log/auth.log', ROOT)).toContain('Accepted publickey for root from 127.0.0.1');
  });

  it('journal and auth.log record an accepted key', async () => {
    const { run, m } = await withKeys();
    await run('ssh deploy@localhost true');
    const j = await run('journalctl -u ssh --no-pager');
    expect(j.out).toMatch(/sshd\[\d+\]: Accepted publickey for deploy from 127\.0\.0\.1 port \d+ ssh2: ED25519 SHA256:/);
    expect(m.fs.readFile('/var/log/auth.log', ROOT)).toMatch(/vps sshd\[\d+\]: Accepted publickey for deploy/);
  });

  it('password auth via the loaded config: 3 tries, then Permission denied (publickey,password)', async () => {
    const { run, m } = await withKeys();
    await run('rm /home/deploy/.ssh/authorized_keys');
    m.fs.writeFile('/etc/ssh/sshd_config.d/60-cloudimg-settings.conf', 'PasswordAuthentication yes\n', ROOT);
    await run('systemctl reload ssh');
    const bad = await run('ssh deploy@localhost true', ['a', 'b', 'c']);
    expect(bad.out).toBe("deploy@localhost's password: \nPermission denied, please try again.\ndeploy@localhost's password: \nPermission denied, please try again.\ndeploy@localhost's password: \ndeploy@localhost: Permission denied (publickey,password).\n");
    const j = await run('journalctl -u ssh --no-pager -n 6');
    expect(j.out).toMatch(/Failed password for deploy from 127\.0\.0\.1 port \d+ ssh2/);
    const good = await run('ssh deploy@localhost whoami', ['hunter22pw']);
    expect(good.out).toBe("deploy@localhost's password: \ndeploy\n");
  });

  it('password typed at the prompt is recorded as a secret', async () => {
    const l = await withKeys();
    await l.run('rm /home/deploy/.ssh/authorized_keys');
    l.m.fs.writeFile('/etc/ssh/sshd_config.d/60-cloudimg-settings.conf', 'PasswordAuthentication yes\n', ROOT);
    await l.run('systemctl reload ssh');
    await l.run('ssh deploy@localhost true', ['hunter22pw']);
    expect(l.log[l.log.length - 1].secrets).toContain('hunter22pw');
    expect(l.tty.prompts[l.tty.prompts.length - 1].secret).toBe(true);
  });

  it('prohibit-password: root key works, root password does not', async () => {
    const { run, m } = await withKeys();
    m.fs.writeFile('/etc/ssh/sshd_config.d/60-cloudimg-settings.conf', 'PasswordAuthentication yes\n', ROOT);
    await run('systemctl reload ssh');
    expect((await run('ssh root@localhost whoami')).out).toBe('root\n');
    await run('rm /root/.ssh/authorized_keys');
    await setPassword(m.fs, 'root', 'rootpw12');
    const r = await run('ssh root@localhost true', ['rootpw12', 'rootpw12', 'rootpw12']);
    expect(r.out).toContain('root@localhost: Permission denied (publickey,password).');
    const j = await run('journalctl -u ssh --no-pager -n 8');
    expect(j.out).toContain('ROOT LOGIN REFUSED FROM 127.0.0.1 port');
  });

  it('StrictModes: group/world-writable ~/.ssh refuses the key and logs why', async () => {
    const { run } = await withKeys();
    await run('chmod 777 /home/deploy/.ssh');
    const r = await run('ssh deploy@localhost true');
    expect(r.out).toBe('deploy@localhost: Permission denied (publickey).\n');
    const j = await run('journalctl -u ssh --no-pager -n 4');
    expect(j.out).toContain('Authentication refused: bad ownership or modes for directory /home/deploy/.ssh');
    await run('chmod 700 /home/deploy/.ssh');
    expect((await run('ssh deploy@localhost whoami')).out).toBe('deploy\n');
    await run('chmod 666 /home/deploy/.ssh/authorized_keys');
    await run('ssh deploy@localhost true');
    expect((await run('journalctl -u ssh --no-pager -n 4')).out).toContain('bad ownership or modes for file /home/deploy/.ssh/authorized_keys');
  });

  it('a private key with open permissions is ignored with the UNPROTECTED warning', async () => {
    const { run } = await withKeys();
    await run('chmod 644 /root/.ssh/id_ed25519');
    const r = await run('ssh deploy@localhost true');
    expect(r.out).toContain('WARNING: UNPROTECTED PRIVATE KEY FILE!');
    expect(r.out).toContain("Permissions 0644 for '/root/.ssh/id_ed25519' are too open.");
    expect(r.out).toContain('Load key "/root/.ssh/id_ed25519": bad permissions');
    expect(r.out).toContain('deploy@localhost: Permission denied (publickey).');
  });

  it('a passphrase-protected key asks for the passphrase (secret)', async () => {
    const l = await withKeys();
    await l.run('ssh-keygen -q -N "s3cret-pass" -f /root/.ssh/id_rsa');
    await l.run('rm /root/.ssh/id_ed25519');
    await l.run('cat /root/.ssh/id_rsa.pub >> /root/.ssh/authorized_keys');
    const r = await l.run('ssh root@localhost whoami', ['s3cret-pass']);
    expect(r.out).toBe("Enter passphrase for key '/root/.ssh/id_rsa': \nroot\n");
    expect(l.log[l.log.length - 1].secrets).toContain('s3cret-pass');
  });

  it('other hosts time out or fail to resolve, with a [lab] note', async () => {
    const { run } = await lab();
    const t = await run('ssh deploy@198.51.100.99');
    expect(t.out).toContain('ssh: connect to host 198.51.100.99 port 22: Connection timed out\n');
    expect(t.out).toContain('[lab]');
    expect(t.exit).toBe(255);
    const n = await run('ssh nosuchhost');
    expect(n.out).toContain('ssh: Could not resolve hostname nosuchhost: Name or service not known\n');
  });

  it('works for 203.0.113.10 and shows that name on exit', async () => {
    const { run } = await withKeys();
    await run('ssh -o StrictHostKeyChecking=no deploy@203.0.113.10');
    expect((await run('exit')).out).toBe('logout\nConnection to 203.0.113.10 closed.\n');
  });

  it('stopped ssh with a bad config: connection closed, nothing listening after stopping the socket', async () => {
    const { run } = await withKeys();
    await run('systemctl stop ssh.socket');
    await run('systemctl stop ssh');
    expect((await run('ssh root@localhost true')).out).toBe('ssh: connect to host localhost port 22: Connection refused\n');
  });
});

describe('ssh-keygen', () => {
  it('prints the full ed25519 transcript, creates ~/.ssh and the key files with the right modes', async () => {
    const { run, m } = await lab();
    const r = await run('ssh-keygen', ['', 'pw-one', 'pw-one']);
    expect(r.out).toMatch(/^Generating public\/private ed25519 key pair\.\nEnter file in which to save the key \(\/root\/\.ssh\/id_ed25519\): \nCreated directory '\/root\/\.ssh'\.\nEnter passphrase \(empty for no passphrase\): \nEnter same passphrase again: \nYour identification has been saved in \/root\/\.ssh\/id_ed25519\nYour public key has been saved in \/root\/\.ssh\/id_ed25519\.pub\nThe key fingerprint is:\nSHA256:[A-Za-z0-9+/]{43} root@vps\nThe key's randomart image is:\n\+--\[ED25519 256\]--\+\n/);
    const lines = r.out.trimEnd().split('\n');
    const art = lines.slice(lines.indexOf("The key's randomart image is:") + 1);
    expect(art).toHaveLength(11);
    expect(art[0]).toBe('+--[ED25519 256]--+');
    expect(art[10]).toBe('+----[SHA256]-----+');
    expect(art.slice(1, 10).every((l) => /^\|.{17}\|$/.test(l))).toBe(true);
    expect(art.join('').includes('S')).toBe(true);
    expect(art.join('').includes('E')).toBe(true);
    expect(m.fs.stat('/root/.ssh').mode & 0o777).toBe(0o700);
    expect(m.fs.stat('/root/.ssh/id_ed25519').mode & 0o777).toBe(0o600);
    expect(m.fs.stat('/root/.ssh/id_ed25519.pub').mode & 0o777).toBe(0o644);
    const pub = parsePubLine(m.fs.readFile('/root/.ssh/id_ed25519.pub', ROOT))!;
    expect(pub.type).toBe('ed25519');
    expect(pub.blob.startsWith('AAAAC3NzaC1lZDI1NTE5AAAAI')).toBe(true);
    expect(pub.comment).toBe('root@vps');
    expect(m.fs.readFile('/root/.ssh/id_ed25519', ROOT)).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n/);
    expect(decodePrivate(m.fs.readFile('/root/.ssh/id_ed25519', ROOT))!.blob).toBe(pub.blob);
  });

  it('passphrases are secret prompts and recorded as secrets; mismatch asks again', async () => {
    const l = await lab();
    const r = await l.run('ssh-keygen -f /root/k1', ['aaaaa', 'bbbbb', 'ccccc', 'ccccc']);
    expect(r.out).toContain('Passphrases do not match.  Try again.\n');
    expect(l.tty.prompts.filter((p) => p.secret)).toHaveLength(4);
    expect(l.log[l.log.length - 1].secrets).toEqual(['ccccc']);
  });

  it('-t rsa -b 4096 -C -f -N', async () => {
    const { run, m } = await lab();
    const r = await run("ssh-keygen -t rsa -b 4096 -C 'me@laptop' -f /root/mykey -N ''");
    expect(r.out).toContain('Generating public/private rsa key pair.\n');
    expect(r.out).not.toContain('Enter file');
    expect(r.out).toContain('Your identification has been saved in /root/mykey\n');
    expect(r.out).toMatch(/SHA256:[A-Za-z0-9+/]{43} me@laptop\n/);
    expect(r.out).toContain('+---[RSA 4096]----+\n');
    const pub = m.fs.readFile('/root/mykey.pub', ROOT);
    expect(pub.startsWith('ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAACAQ')).toBe(true);
    expect(pub.trimEnd().endsWith(' me@laptop')).toBe(true);
    const l = await run('ssh-keygen -l -f /root/mykey.pub');
    expect(l.out).toMatch(/^4096 SHA256:\S+ me@laptop \(RSA\)\n$/);
  });

  it('asks before overwriting', async () => {
    const { run, m } = await lab();
    await run("ssh-keygen -q -f /root/k -N ''");
    const before = m.fs.readFile('/root/k', ROOT);
    const no = await run("ssh-keygen -f /root/k -N ''", ['n']);
    expect(no.out).toContain('/root/k already exists.\nOverwrite (y/n)? ');
    expect(no.exit).toBe(1);
    expect(m.fs.readFile('/root/k', ROOT)).toBe(before);
    await run("ssh-keygen -q -f /root/k -N ''", ['y']);
    expect(m.fs.readFile('/root/k', ROOT)).not.toBe(before);
  });

  it('randomart is deterministic for a key', () => {
    const a = randomart('AAAAC3NzaC1lZDI1NTE5AAAAIabc', 'ed25519', 256);
    expect(a).toEqual(randomart('AAAAC3NzaC1lZDI1NTE5AAAAIabc', 'ed25519', 256));
    expect(a).not.toEqual(randomart('AAAAC3NzaC1lZDI1NTE5AAAAIxyz', 'ed25519', 256));
  });

  it('a normal user creates ~/.ssh in their own home', async () => {
    const { run, m } = await lab();
    addUser(m.fs, { name: 'deploy', createHome: true, shell: '/bin/bash' });
    await run("su - deploy -c \"ssh-keygen -q -N '' \"", ['']);
    expect(m.fs.exists('/home/deploy/.ssh/id_ed25519')).toBe(true);
    expect(m.fs.stat('/home/deploy/.ssh/id_ed25519').uid).toBe(1000);
  });

  it('ssh-keygen -R removes a known host', async () => {
    const { run, m } = await withKeys();
    const r = await run('ssh-keygen -R localhost');
    expect(r.out).toContain('# Host localhost found: line 1\n/root/.ssh/known_hosts updated.\nOriginal contents retained as /root/.ssh/known_hosts.old\n');
    expect(m.fs.readFile('/root/.ssh/known_hosts', ROOT).trim()).toBe('');
  });
});

describe('ssh-copy-id', () => {
  it('with password auth enabled: transcript, installs the key with correct modes, login then works', async () => {
    const l = await lab();
    const { run, m } = l;
    addUser(m.fs, { name: 'deploy', createHome: true, shell: '/bin/bash' });
    await setPassword(m.fs, 'deploy', 'hunter22pw');
    m.fs.writeFile('/etc/ssh/sshd_config.d/60-cloudimg-settings.conf', 'PasswordAuthentication yes\n', ROOT);
    await run('systemctl reload ssh');
    await run('ssh-keygen -q -N "" -f /root/.ssh/id_ed25519');
    const r = await run('ssh-copy-id deploy@localhost', ['yes', 'hunter22pw']);
    expect(r.out).toBe(
      '/usr/bin/ssh-copy-id: INFO: Source of key(s) to be installed: "/root/.ssh/id_ed25519.pub"\n' +
      "The authenticity of host 'localhost (127.0.0.1)' can't be established.\n" +
      `ED25519 key fingerprint is ${/SHA256:\S+(?=\.)/.exec(r.out)![0]}.\n` +
      'This key is not known by any other names.\n' +
      'Are you sure you want to continue connecting (yes/no/[fingerprint])? yes\n' +
      "Warning: Permanently added 'localhost' (ED25519) to the list of known hosts.\n" +
      '/usr/bin/ssh-copy-id: INFO: attempting to log in with the new key(s), to filter out any that are already installed\n' +
      '/usr/bin/ssh-copy-id: INFO: 1 key(s) remain to be installed -- if you are prompted now it is to install the new keys\n' +
      "deploy@localhost's password: \n" +
      '\nNumber of key(s) added: 1\n\n' +
      'Now try logging into the machine, with:   "ssh \'deploy@localhost\'"\n' +
      'and check to make sure that only the key(s) you wanted were added.\n\n' +
      '\x1b[2m[lab] on a real course you run ssh-copy-id from your laptop; here it copies the key of the user running it\x1b[0m\n'.replace(/\x1b\[\d+m/g, ''),
    );
    expect(m.fs.stat('/home/deploy/.ssh').mode & 0o777).toBe(0o700);
    expect(m.fs.stat('/home/deploy/.ssh/authorized_keys').mode & 0o777).toBe(0o600);
    expect(m.fs.stat('/home/deploy/.ssh/authorized_keys').uid).toBe(1000);
    expect(l.log[l.log.length - 1].secrets).toContain('hunter22pw');
    expect((await run('ssh deploy@localhost whoami')).out).toBe('deploy\n');
    // second run: already installed
    const again = await run('ssh-copy-id deploy@localhost');
    expect(again.out).toContain('WARNING: All keys were skipped because they already exist on the remote system.');
  });

  it('with password auth off (cloud default): Permission denied (publickey)', async () => {
    const { run, m } = await lab();
    addUser(m.fs, { name: 'deploy', createHome: true, shell: '/bin/bash' });
    await run('ssh-keygen -q -N "" -f /root/.ssh/id_ed25519');
    const r = await run('ssh-copy-id deploy@localhost', ['yes']);
    expect(r.out).toContain('deploy@localhost: Permission denied (publickey).\n');
    expect(r.exit).toBe(1);
    expect(m.fs.exists('/home/deploy/.ssh/authorized_keys')).toBe(false);
  });

  it('no key: No identities found', async () => {
    const { run } = await lab();
    const r = await run('ssh-copy-id deploy@localhost');
    expect(r.out).toBe('/usr/bin/ssh-copy-id: ERROR: No identities found\n');
  });

  it('manual route: root appends the key to authorized_keys and it works with correct perms', async () => {
    const { run, m } = await lab();
    addUser(m.fs, { name: 'deploy', createHome: true, shell: '/bin/bash' });
    await run('ssh-keygen -q -N "" -f /root/.ssh/id_ed25519');
    await run('mkdir -p /home/deploy/.ssh');
    await run('cat /root/.ssh/id_ed25519.pub >> /home/deploy/.ssh/authorized_keys');
    await run('chown -R deploy:deploy /home/deploy/.ssh && chmod 700 /home/deploy/.ssh && chmod 600 /home/deploy/.ssh/authorized_keys');
    const r = await run('ssh -o StrictHostKeyChecking=no deploy@localhost whoami');
    expect(r.out).toContain('deploy\n');
  });
});

describe('ufw', () => {
  it('root only', async () => {
    const { run, m } = await lab();
    addUser(m.fs, { name: 'deploy', createHome: true, shell: '/bin/bash' });
    const r = await run('su - deploy -c "ufw status"');
    expect(r.out).toBe('ERROR: You need to be root to run this script\n');
    expect(r.exit).toBe(1);
  });

  it('inactive status', async () => {
    const { run } = await lab();
    expect((await run('ufw status')).out).toBe('Status: inactive\n');
    expect((await run('ufw status verbose')).out).toBe('Status: inactive\n');
  });

  it('rules: ports, proto, lists, from, deny; v4 then v6 rows', async () => {
    const { run, m } = await lab();
    expect((await run('ufw allow 22/tcp')).out).toBe('Rules updated\nRules updated (v6)\n');
    expect((await run('ufw allow 80,443/tcp')).out).toBe('Rules updated\nRules updated (v6)\n');
    expect((await run('ufw allow 22/tcp')).out).toBe('Skipping adding existing rule\nSkipping adding existing rule (v6)\n');
    expect((await run('ufw deny 3306')).out).toBe('Rules updated\nRules updated (v6)\n');
    expect((await run('ufw allow from 10.0.0.5 to any port 5432 proto tcp')).out).toBe('Rules updated\n');
    expect((await run('ufw allow 8000:8100/tcp')).out).toBe('Rules updated\nRules updated (v6)\n');
    await run('ufw --force enable');
    const s = await run('ufw status');
    expect(s.out).toBe(
      'Status: active\n\n' +
      'To                         Action      From\n--                         ------      ----\n' +
      '22/tcp                     ALLOW       Anywhere\n' +
      '80,443/tcp                 ALLOW       Anywhere\n' +
      '3306                       DENY        Anywhere\n' +
      '5432/tcp                   ALLOW       10.0.0.5\n' +
      '8000:8100/tcp              ALLOW       Anywhere\n' +
      '22/tcp (v6)                ALLOW       Anywhere (v6)\n' +
      '80,443/tcp (v6)            ALLOW       Anywhere (v6)\n' +
      '3306 (v6)                  DENY        Anywhere (v6)\n' +
      '8000:8100/tcp (v6)         ALLOW       Anywhere (v6)\n\n',
    );
    expect(m.s.lockedOut).toBe(false);
  });

  it('bad specs', async () => {
    const { run } = await lab();
    expect((await run('ufw allow 99999')).out).toBe("ERROR: Bad port '99999'\n");
    expect((await run('ufw allow 80,443')).out).toBe("ERROR: Must specify 'tcp' or 'udp' with multiple ports\n");
    expect((await run('ufw allow 22/foo')).out).toBe("ERROR: Unsupported protocol 'foo'\n");
    expect((await run('ufw allow from 999.1.1.1')).out).toBe('ERROR: Bad source address\n');
    expect((await run('ufw allow')).out).toBe('ERROR: Wrong number of arguments\n');
    expect((await run('ufw frobnicate')).out).toContain('ERROR: Invalid syntax\n\nUsage: ufw COMMAND');
  });

  it('services by name map to ports', async () => {
    const { run } = await lab();
    await run('ufw allow ssh');
    await run('ufw --force enable');
    expect((await run('ufw status')).out).toContain('22/tcp                     ALLOW       Anywhere\n');
  });

  it('verbose and numbered layouts', async () => {
    const { run } = await lab();
    await run('ufw allow OpenSSH');
    await run('ufw --force enable');
    const v = await run('ufw status verbose');
    expect(v.out).toBe(
      'Status: active\nLogging: on (low)\nDefault: deny (incoming), allow (outgoing), disabled (routed)\nNew profiles: skip\n\n' +
      'To                         Action      From\n--                         ------      ----\n' +
      '22/tcp (OpenSSH)           ALLOW IN    Anywhere\n22/tcp (OpenSSH (v6))      ALLOW IN    Anywhere (v6)\n\n',
    );
    const n = await run('ufw status numbered');
    expect(n.out).toBe(
      'Status: active\n\n' +
      '     To                         Action      From\n     --                         ------      ----\n' +
      '[ 1] OpenSSH                    ALLOW IN    Anywhere\n[ 2] OpenSSH (v6)               ALLOW IN    Anywhere (v6)\n\n',
    );
  });

  it('delete by rule and by number', async () => {
    const { run, m } = await lab();
    await run('ufw allow OpenSSH');
    await run('ufw allow 80');
    expect((await run('ufw delete allow 80')).out).toBe('Rules updated\nRules updated (v6)\n');
    expect((await run('ufw delete allow 80')).out).toBe('Could not delete non-existent rule\nCould not delete non-existent rule (v6)\n');
    await run('ufw allow 81/tcp');
    const r = await run('ufw delete 2', ['y']);
    expect(r.out).toBe('Deleting:\n allow 81/tcp\nProceed with operation (y|n)? y\nRules updated\n');
    expect(m.s.ufw.rules.map((x) => x.target + (x.v6 ? '6' : ''))).toEqual(['OpenSSH', 'OpenSSH6', '81/tcp6']);
    expect((await run('ufw delete 9')).out).toBe("ERROR: Could not find rule '9'\n");
    expect((await run('ufw delete 1', ['n'])).out).toContain('Aborted');
  });

  it('while active the messages are Rule added / Rule inserted / Rule deleted', async () => {
    const { run } = await lab();
    await run('apt install -y nginx');
    await run('ufw allow OpenSSH');
    await run('ufw --force enable');
    expect((await run("ufw allow 'Nginx Full'")).out).toBe('Rule added\nRule added (v6)\n');
    expect((await run("ufw allow 'Nginx Full'")).out).toBe('Skipping adding existing rule\nSkipping adding existing rule (v6)\n');
    expect((await run('ufw allow from 1.2.3.4 to any port 5432 proto tcp')).out).toBe('Rule added\n');
    expect((await run('ufw insert 1 allow 8080/tcp')).out).toBe('Rule inserted\nRule inserted (v6)\n');
    expect((await run('ufw delete allow 8080/tcp')).out).toBe('Rule deleted\nRule deleted (v6)\n');
    expect((await run('ufw delete allow 8080/tcp')).out).toBe('Could not delete non-existent rule\nCould not delete non-existent rule (v6)\n');
    const n = await run('ufw delete 1', ['y']);
    expect(n.out).toBe('Deleting:\n allow OpenSSH\nProceed with operation (y|n)? y\nRule deleted\n');
  });

  it('insert', async () => {
    const { run } = await lab();
    await run('ufw allow 22/tcp');
    await run('ufw allow 80/tcp');
    expect((await run('ufw insert 1 allow from 1.2.3.4 to any port 22 proto tcp')).out).toBe('Rules updated\n');
    await run('ufw --force enable');
    const s = await run('ufw status numbered');
    expect(s.out.indexOf('1.2.3.4')).toBeLessThan(s.out.indexOf('80/tcp'));
    expect(s.out).toContain('[ 1] 22/tcp                     ALLOW IN    1.2.3.4\n');
  });

  it('disable, enable prompts, abort', async () => {
    const { run, m } = await lab();
    await run('ufw allow OpenSSH');
    const no = await run('ufw enable', ['n']);
    expect(no.out).toBe('Command may disrupt existing ssh connections. Proceed with operation (y|n)? n\nAborted\n');
    expect(m.s.ufw.enabled).toBe(false);
    expect((await run('ufw enable', ['y'])).out).toContain('Firewall is active and enabled on system startup\n');
    expect((await run('ufw disable')).out).toBe('Firewall stopped and disabled on system startup\n');
    expect(m.s.ufw.enabled).toBe(false);
  });

  it('app list/info and profile names are case-insensitive', async () => {
    const { run } = await lab();
    await run('apt install -y nginx');
    expect((await run('ufw app info OpenSSH')).out).toBe('Profile: OpenSSH\nTitle: Secure shell server, an rshd replacement\nDescription: OpenSSH is a free implementation of the Secure Shell protocol.\n\nPort:\n  22/tcp\n');
    expect((await run("ufw app info 'Nginx Full'")).out).toContain('Profile: Nginx Full\n');
    expect((await run("ufw app info 'Nginx Full'")).out).toContain('\n\nPorts:\n  80,443/tcp\n');
    expect((await run('ufw app info nosuch')).out).toBe("ERROR: Could not find profile 'nosuch'\n");
    expect((await run('ufw allow openssh')).out).toBe('Rules updated\nRules updated (v6)\n');
  });

  it('default deny incoming and logging', async () => {
    const { run } = await lab();
    expect((await run('ufw default deny incoming')).out).toBe("Default incoming policy changed to 'deny'\n(be sure to update your rules accordingly)\n");
    expect((await run('ufw default allow outgoing')).out).toContain("Default outgoing policy changed to 'allow'");
    expect((await run('ufw logging on')).out).toBe('Logging enabled\n');
    expect((await run('ufw logging off')).out).toBe('Logging disabled\n');
    expect((await run('ufw logging medium')).out).toBe('Logging enabled\n');
  });

  it('ufw default policies show in status verbose', async () => {
    const { run } = await lab();
    await run('ufw default deny incoming');
    await run('ufw default allow outgoing');
    expect((await run('ufw default reject routed')).out).toBe("Default routed policy changed to 'reject'\n(be sure to update your rules accordingly)\n");
    await run('ufw allow OpenSSH');
    await run('ufw --force enable');
    expect((await run('ufw status verbose')).out).toContain('Default: deny (incoming), allow (outgoing), reject (routed)\n');
    expect((await run('ufw default deny sideways')).exit).toBe(1);
  });

  it('reset prints the backups and disables', async () => {
    const { run, m } = await lab();
    await run('ufw allow OpenSSH');
    await run('ufw --force enable');
    const r = await run('ufw reset', ['y']);
    expect(r.out).toContain('Resetting all rules to installed defaults. This may disrupt existing ssh connections. Proceed with operation (y|n)? y\n');
    expect(r.out).toContain("Backing up 'user.rules' to '/etc/ufw/user.rules.20261130_100");
    expect(r.out).toContain("Backing up 'after6.rules' to '/etc/ufw/after6.rules.");
    expect(m.s.ufw).toMatchObject({ enabled: false, rules: [] });
  });

  it('persists rules in /etc/ufw/user.rules and user6.rules', async () => {
    const { run, m } = await lab();
    await run('ufw allow OpenSSH');
    await run('ufw allow 80,443/tcp');
    const u = m.fs.readFile('/etc/ufw/user.rules', ROOT);
    expect(u).toContain('*filter\n:ufw-user-input - [0:0]\n');
    expect(u).toContain('### tuple ### allow tcp 22 0.0.0.0/0 any 0.0.0.0/0 OpenSSH - in\n-A ufw-user-input -p tcp --dport 22 -j ACCEPT -m comment --comment \'dapp_OpenSSH\'\n');
    expect(u).toContain('-A ufw-user-input -p tcp -m multiport --dports 80,443 -j ACCEPT');
    expect(u).toContain('COMMIT');
    expect(m.fs.readFile('/etc/ufw/user6.rules', ROOT)).toContain('### tuple ### allow tcp 22 ::/0 any ::/0 OpenSSH - in\n-A ufw6-user-input');
    expect(m.fs.stat('/etc/ufw/user.rules').mode & 0o777).toBe(0o640);
    expect(m.fs.readFile('/etc/ufw/ufw.conf', ROOT)).toContain('ENABLED=no');
    await run('ufw --force enable');
    expect(m.fs.readFile('/etc/ufw/ufw.conf', ROOT)).toContain('ENABLED=yes');
  });

  it('show added', async () => {
    const { run } = await lab();
    expect((await run('ufw show added')).out).toBe("Added user rules (see 'ufw status' for running firewall):\n(None)\n");
    await run('ufw allow OpenSSH');
    await run('ufw allow from 1.2.3.4 to any port 22 proto tcp');
    expect((await run('ufw show added')).out).toBe("Added user rules (see 'ufw status' for running firewall):\nufw allow OpenSSH\nufw allow from 1.2.3.4 to any port 22 proto tcp\n");
  });
});

describe('lockout (derived, R14)', () => {
  it('ufw default deny incoming while active without an ssh rule keeps the session, blocks the reconnect', async () => {
    const { run, m, sh } = await lab();
    await run('ufw default allow incoming');
    await run('ufw --force enable');
    expect(m.s.lockedOut).toBe(false);
    const r = await run('ufw default deny incoming');
    expect(r.out).not.toContain('Broken pipe');
    expect(sh.closed).toBe(false);
    expect(m.s.lockedOut).toBe(true);
    expect(canReconnect(m).ok).toBe(false);
  });

  it('deleting the OpenSSH rule while active: Rule deleted, session stays, reconnect fails', async () => {
    const { run, m, sh } = await lab();
    await run('ufw allow OpenSSH');
    await run('ufw --force enable');
    const r = await run('ufw delete allow OpenSSH');
    expect(r.out).toBe('Rule deleted\nRule deleted (v6)\n');
    expect(sh.closed).toBe(false);
    expect(m.s.lockedOut).toBe(true);
  });

  it('a from-IP rule that is not the client does not count; a deny above the allow blocks', async () => {
    const { run, m } = await lab();
    await run('ufw allow from 10.9.9.9 to any port 22 proto tcp');
    await run('ufw --force enable');
    expect(m.s.lockedOut).toBe(true);
    await run('ufw allow 22/tcp');
    expect(m.s.lockedOut).toBe(false);
    expect(sshAllowed(m)).toBe(true);
    await run('ufw insert 1 deny 22/tcp');
    expect(m.s.lockedOut).toBe(true);
  });

  it('allowing ssh from the provider console clears the lock; disabling does too; exit then reconnects', async () => {
    const { run, m, sh } = await lab();
    await run('ufw --force enable');
    expect(m.s.lockedOut).toBe(true);
    await run('exit');
    expect(canReconnect(m)).toMatchObject({ ok: false, reason: 'ufw is blocking the ssh port' });
    sh.reconnect('root', { console: true });
    await run('ufw allow OpenSSH');
    expect(m.s.lockedOut).toBe(false);
    expect(canReconnect(m).ok).toBe(true);
    await run('ufw delete allow OpenSSH');
    expect(m.s.lockedOut).toBe(true);
    await run('ufw disable');
    expect(m.s.lockedOut).toBe(false);
    await run('exit');
    expect(tryReconnect(m)).toMatchObject({ ok: true, user: 'root' });
    expect(m.s.events.filter((e) => e.t === 'disconnect')).toHaveLength(0);
  });

  it('ufw with ssh allowed survives a reboot; ssh keeps the file config at boot', async () => {
    const { run, m } = await withKeys();
    await run('ufw allow OpenSSH');
    await run('ufw --force enable');
    edit(m, '#PermitRootLogin prohibit-password', 'PermitRootLogin no');
    await run('reboot');
    expect(m.s.ufw.enabled).toBe(true);
    expect(m.s.sshd.loaded!.permitRootLogin).toBe('no');
    expect(m.s.listeners.some((l) => l.owner === 'sshd' && l.port === 22)).toBe(true);
  });
});

describe('canReconnect', () => {
  it('root ok by default; PermitRootLogin no only after restart; then offers users with keys', async () => {
    const { run, m } = await withKeys();
    expect(canReconnect(m)).toMatchObject({ user: 'root', ok: true });
    edit(m, '#PermitRootLogin prohibit-password', 'PermitRootLogin no');
    expect(canReconnect(m).ok).toBe(true);
    await run('systemctl restart ssh');
    const c = canReconnect(m);
    expect(c).toMatchObject({ user: 'root', ok: false, reason: 'root login is disabled (PermitRootLogin no)' });
    expect(c.message).toBe('root@203.0.113.10: Permission denied (publickey).');
    expect(c.offers).toEqual(['deploy']);
  });

  it('a user without a key (and no password logins) is not offered', async () => {
    const { run, m } = await withKeys();
    await run('rm /home/deploy/.ssh/authorized_keys');
    edit(m, '#PermitRootLogin prohibit-password', 'PermitRootLogin no');
    await run('systemctl restart ssh');
    expect(canReconnect(m).offers).toEqual([]);
  });

  it('restart with root denied does not lock out the open session', async () => {
    const { run, m, sh } = await withKeys();
    edit(m, '#PermitRootLogin prohibit-password', 'PermitRootLogin no');
    await run('systemctl restart ssh');
    expect(sh.closed).toBe(false);
    expect(m.s.lockedOut).toBe(false);
    expect(m.s.events.some((e) => e.t === 'disconnect')).toBe(false);
  });

  it('the bottom of the session stack decides the user; a changed port means refused', async () => {
    const { m } = await withKeys({ user: 'deploy' });
    expect(canReconnect(m).user).toBe('deploy');
    expect(canReconnect(m, 2222)).toMatchObject({ ok: false, message: 'ssh: connect to host 203.0.113.10 port 2222: Connection refused' });
  });
});
