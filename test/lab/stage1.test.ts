import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { evaluate, type Step } from '../../src/lab/guide/progress';
import { STAGE1, labUser } from '../../src/lab/guide/steps-stage1';
import { panelModel } from '../../src/lab/guide/panel';

const ids = STAGE1.map((s) => s.id);
const PW = 'hunter22pw';
type L = Awaited<ReturnType<typeof lab>>;
const ev = (l: L) => evaluate(l.m, STAGE1);
const step = (id: string): Step => STAGE1.find((s) => s.id === id)!;

describe('stage 1 steps', () => {
  it('has the 11 ids in order', () => {
    expect(ids).toEqual(['s1.update', 's1.upgrade', 's1.user', 's1.sudo', 's1.login', 's1.sshkey', 's1.sshroot', 's1.ufw', 's1.nginx', 's1.nginxrun', 's1.verify']);
    for (const s of STAGE1) {
      expect(s.stage).toBe(1);
      expect(s.title.en && s.title.ar && s.body.en && s.body.ar).toBeTruthy();
      expect(s.hints.length).toBeGreaterThan(0);
    }
  });

  it('fresh machine: first step is current, nothing done', async () => {
    const l = await lab();
    const r = ev(l);
    expect(r.done).toEqual([]);
    expect(r.current?.id).toBe('s1.update');
    expect(r.warnings).toEqual([]);
  });

  it('path 1: adduser, su, ssh-keygen, sed + restart, ufw OpenSSH, nginx, curl localhost', async () => {
    const l = await lab();
    const { run } = l;
    await run('apt update');
    await run('apt upgrade -y');
    expect(ev(l).done).toEqual(['s1.update', 's1.upgrade']);
    await run('adduser deploy', [PW, PW, '', '', '', '', '', 'Y']);
    expect(ev(l).done).toContain('s1.user');
    expect(ev(l).done).not.toContain('s1.sudo');
    await run('usermod -aG sudo deploy');
    expect(ev(l).done).toContain('s1.sudo');
    expect(ev(l).done).not.toContain('s1.login');
    await run('su - deploy');
    await run('whoami');
    expect(ev(l).done).toContain('s1.login');
    await run('ssh-keygen -q -N "" -f ~/.ssh/id_ed25519');
    expect(ev(l).done).toContain('s1.sshkey');
    await run("sudo sed -i 's/^#\\?PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config", [PW]);
    const before = ev(l);
    expect(before.done).not.toContain('s1.sshroot');
    expect(step('s1.sshroot').check(l.m).reason?.en).toMatch(/not restarted|restart/i);
    expect(step('s1.sshroot').check(l.m).reason?.ar).toContain('عدّلت الملف لكن لم تُعِد تشغيل ssh');
    await run('sudo systemctl restart ssh');
    expect(ev(l).done).toContain('s1.sshroot');
    await run('sudo ufw allow OpenSSH');
    await run('sudo ufw enable', ['y']);
    expect(ev(l).done).toContain('s1.ufw');
    await run('sudo apt install -y nginx');
    expect(ev(l).done).not.toContain('s1.nginx');
    await run("sudo ufw allow 'Nginx Full'");
    expect(ev(l).done).toContain('s1.nginx');
    expect(ev(l).done).toContain('s1.nginxrun'); // apt install starts and enables nginx
    await run('curl localhost');
    const r = ev(l);
    expect(r.done).toEqual(ids);
    expect(r.current).toBeNull();
    expect(Object.keys(l.m.s.progress).sort()).toEqual([...ids].sort());
  });

  it('path 2: useradd, passwd, gpasswd, sudo -iu, ufw 22/tcp + 80, enable --now, curl -I ip (no password ssh)', async () => {
    const l = await lab();
    const { run } = l;
    await run('apt update'); await run('apt upgrade -y');
    await run('useradd -m -s /bin/bash ali');
    await run('passwd ali', [PW, PW]);
    await run('gpasswd -a ali sudo');
    expect(ev(l).done).toEqual(expect.arrayContaining(['s1.user', 's1.sudo']));
    await run('sudo -iu ali');
    await run('id');
    expect(ev(l).done).toContain('s1.login');
    await run('mkdir -p ~/.ssh && ssh-keygen -q -N "" -f ~/.ssh/id_ed25519 && cat ~/.ssh/id_ed25519.pub >> ~/.ssh/authorized_keys');
    expect(ev(l).done).toContain('s1.sshkey');
    await run('exit');
    await run("sed -i 's/^#\\?PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config");
    await run('systemctl reload ssh');
    await run('ufw allow 22/tcp');
    await run('ufw allow 80');
    await run('ufw enable', ['y']);
    await run('apt install -y nginx');
    await run('systemctl enable --now nginx');
    await run('curl -I 203.0.113.10');
    expect(ev(l).done).toEqual(ids);
  });

  it('s1.login needs a non-root sudo-capable user to have run a command', async () => {
    const l = await lab();
    await l.run('useradd -m ali');
    await l.run('usermod -aG sudo ali');
    expect(step('s1.login').check(l.m).pass).toBe(false);
    l.m.emit({ t: 'cmd', line: 'ls', exit: 0, user: 'root', cwd: '/root', at: l.m.now() });
    expect(step('s1.login').check(l.m).pass).toBe(false);
    l.m.emit({ t: 'cmd', line: 'ls', exit: 0, user: 'ali', cwd: '/home/ali', at: l.m.now() });
    expect(step('s1.login').check(l.m).pass).toBe(true);
  });

  it('s1.user ignores a user whose home does not exist', async () => {
    const l = await lab();
    await l.run('useradd ali'); // no -m on a box without CREATE_HOME
    expect(step('s1.user').check(l.m).pass).toBe(false);
    await l.run('mkdir /home/ali');
    expect(step('s1.user').check(l.m).pass).toBe(true);
  });

  it('s1.sshroot: edited but not restarted gives the not-restarted reason', async () => {
    const l = await lab();
    await l.run("sed -i 's/#PermitRootLogin prohibit-password/PermitRootLogin no/' /etc/ssh/sshd_config");
    const c = step('s1.sshroot').check(l.m);
    expect(c.pass).toBe(false);
    expect(c.reason?.ar).toContain('عدّلت الملف لكن لم تُعِد تشغيل ssh');
    expect(ev(l).done).not.toContain('s1.sshroot');
  });

  it('s1.ufw: enabled without an ssh rule fails with the lockout reason', async () => {
    const l = await lab();
    const inactive = step('s1.ufw').check(l.m);
    expect(inactive.pass).toBe(false);
    await l.run('ufw enable', ['y']);
    const c = step('s1.ufw').check(l.m);
    expect(c.pass).toBe(false);
    expect(c.reason?.ar).toContain('الجدار الناري مفعّل لكن منفذ SSH غير مسموح');
    expect(c.reason?.ar).toContain('فلن تستطيع الدخول مجدداً');
    expect(c.reason?.en).toMatch(/won't be able to log in again|cannot log in again/);
    await l.run('ufw allow 22/tcp');
    expect(step('s1.ufw').check(l.m).pass).toBe(true);
  });

  it('s1.nginx accepts 80, 80/tcp, Nginx HTTP and Nginx Full', async () => {
    for (const rule of ['80', '80/tcp', "'Nginx HTTP'", "'Nginx Full'"]) {
      const l = await lab();
      await l.run('apt install -y nginx');
      await l.run('ufw allow OpenSSH');
      await l.run('ufw enable', ['y']);
      expect(step('s1.nginx').check(l.m).pass, `before ${rule}`).toBe(false);
      await l.run(`ufw allow ${rule}`);
      expect(step('s1.nginx').check(l.m).pass, rule).toBe(true);
    }
  });

  it('s1.verify needs a 200 via nginx after nginx started', async () => {
    const l = await lab();
    await l.run('apt install -y nginx');
    expect(step('s1.verify').check(l.m).pass).toBe(false);
    await l.run('curl localhost');
    expect(step('s1.verify').check(l.m).pass).toBe(true);
    // a restart later invalidates only the check, not the ticked progress
    ev(l);
    l.advance(5000);
    await l.run('systemctl restart nginx');
    expect(step('s1.verify').check(l.m).pass).toBe(false);
    expect(l.m.s.progress['s1.verify']).toBeDefined();
  });

  it('a ticked step stays ticked after its state breaks, and a sticky step that went false is a warning', async () => {
    const l = await lab();
    await l.run('apt install -y nginx');
    ev(l);
    expect(l.m.s.progress['s1.nginxrun']).toBeDefined();
    const at = l.m.s.progress['s1.nginxrun'];
    await l.run('systemctl stop nginx');
    const r = ev(l);
    expect(r.done).toContain('s1.nginxrun');
    expect(r.warnings).toContain('s1.nginxrun');
    expect(l.m.s.progress['s1.nginxrun']).toBe(at);
    await l.run('systemctl start nginx');
    expect(ev(l).warnings).not.toContain('s1.nginxrun');
  });

  it('ufw disabled later: ufw step stays ticked with a warning', async () => {
    const l = await lab();
    await l.run('ufw allow 22/tcp');
    await l.run('ufw enable', ['y']);
    expect(ev(l).done).toContain('s1.ufw');
    await l.run('ufw disable');
    const r = ev(l);
    expect(r.done).toContain('s1.ufw');
    expect(r.warnings).toContain('s1.ufw');
  });

  it('s1.sshkey: authorized_keys with a real key line passes, junk does not', async () => {
    const l = await lab();
    await l.run('useradd -m -G sudo deploy');
    await l.run('mkdir -p /home/deploy/.ssh');
    await l.run('echo "hello" > /home/deploy/.ssh/authorized_keys');
    expect(step('s1.sshkey').check(l.m).pass).toBe(false);
    await l.run('echo "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc laptop" > /home/deploy/.ssh/authorized_keys');
    expect(step('s1.sshkey').check(l.m).pass).toBe(true);
  });

  it('s1.sshkey via ssh-copy-id from root (root plays the laptop; needs password auth on)', async () => {
    const l = await lab();
    await l.run('useradd -m -s /bin/bash -G sudo deploy');
    await l.run('passwd deploy', [PW, PW]);
    // 24.04 cloud images disable password auth: ssh-copy-id only works once the student turns it on (here: drop-in edit)
    l.m.fs.writeFile('/etc/ssh/sshd_config.d/60-cloudimg-settings.conf', 'PasswordAuthentication yes\n', { uid: 0, gid: 0, groups: [0] });
    await l.run('systemctl reload ssh');
    await l.run('ssh-keygen -q -N "" -f /root/.ssh/id_ed25519');
    expect(step('s1.sshkey').check(l.m).pass).toBe(false);
    await l.run('ssh-copy-id deploy@localhost', ['yes', PW]);
    expect(step('s1.sshkey').check(l.m).pass).toBe(true);
  });

  it('s1.sshkey by appending root pub key to the user authorized_keys (default 24.04: no password ssh)', async () => {
    const l = await lab();
    await l.run('useradd -m -s /bin/bash -G sudo deploy');
    await l.run('ssh-keygen -q -N "" -f /root/.ssh/id_ed25519');
    await l.run('mkdir -p /home/deploy/.ssh && cat /root/.ssh/id_ed25519.pub >> /home/deploy/.ssh/authorized_keys && chown -R deploy:deploy /home/deploy/.ssh && chmod 700 /home/deploy/.ssh && chmod 600 /home/deploy/.ssh/authorized_keys');
    expect(step('s1.sshkey').check(l.m).pass).toBe(true);
  });

  it('s1.sudo via editing /etc/group by hand', async () => {
    const l = await lab();
    await l.run('useradd -m ali');
    expect(step('s1.sudo').check(l.m).pass).toBe(false);
    await l.run("sed -i 's/^sudo:x:27:.*/sudo:x:27:ali/' /etc/group");
    expect(step('s1.sudo').check(l.m).pass).toBe(true);
  });

  it('s1.ufw accepts ufw allow 22 and ufw limit', async () => {
    for (const rule of ['allow 22', 'limit 22/tcp', 'limit OpenSSH']) {
      const l = await lab();
      await l.run(`ufw ${rule}`);
      await l.run('ufw enable', ['y']);
      expect(step('s1.ufw').check(l.m).pass, rule).toBe(true);
    }
  });

  it('evaluate stamps m.now()', async () => {
    const l = await lab();
    await l.run('apt update');
    ev(l);
    expect(l.m.s.progress['s1.update']).toBe(l.m.now());
  });

  describe('a student who names the user something else than deploy', () => {
    const hintsNow = (l: L) => panelModel(l.m, 'en', { exit: 0, stderr: '' }).steps.find((v) => v.state === 'current')!;

    it('alaa goes through stage 1 following the hints the panel shows', async () => {
      const l = await lab();
      const { run } = l;
      await run('apt update'); await run('apt upgrade -y');
      await run('adduser alaa', [PW, PW, '', '', '', '', '', 'Y']);
      expect(labUser(l.m)).toBe('alaa');
      expect(hintsNow(l).hints).toContain('usermod -aG sudo alaa');
      await run('usermod -aG sudo alaa');
      const login = hintsNow(l);
      expect(login.id).toBe('s1.login');
      expect(login.hints).toEqual(['su - alaa', 'sudo -iu alaa', 'whoami']);
      expect(login.hintItems![0].note).toContain('as alaa');
      await run('su - alaa'); await run('whoami'); await run('exit');
      const key = hintsNow(l);
      expect(key.id).toBe('s1.sshkey');
      expect(key.body).toContain('/home/alaa/.ssh/authorized_keys');
      expect(key.body).not.toMatch(/\bdeploy\b/);
      for (const h of key.hints!.slice(0, 4)) await run(h, ['', '', '']);
      expect(ev(l).done).toContain('s1.sshkey');
      expect(hintsNow(l).hints).toContain('ssh alaa@localhost');
      await run("sed -i 's/^#\\?PermitRootLogin.*/PermitRootLogin no/' /etc/ssh/sshd_config");
      await run('systemctl restart ssh');
      await run('ufw allow OpenSSH'); await run('ufw enable', ['y']);
      await run('apt install -y nginx'); await run("ufw allow 'Nginx Full'"); await run('curl localhost');
      expect(ev(l).done).toEqual(ids);
    });

    it('deploy keeps the hints exactly as written', async () => {
      const l = await lab();
      await l.run('apt update'); await l.run('apt upgrade -y');
      expect(hintsNow(l).hints).toEqual(['adduser deploy', 'useradd -m -s /bin/bash deploy']);
      await l.run('useradd -m -s /bin/bash deploy');
      expect(hintsNow(l).hints).toEqual(['usermod -aG sudo deploy', 'groups deploy']);
    });

    it('the sudo user wins over another plain user, and deploy over another sudo user', async () => {
      const l = await lab();
      await l.run('useradd -m guest');
      expect(labUser(l.m)).toBe('guest');
      await l.run('useradd -m trainee && usermod -aG sudo trainee');
      expect(labUser(l.m)).toBe('trainee');
      await l.run('useradd -m deploy && usermod -aG sudo deploy');
      expect(labUser(l.m)).toBe('deploy');
    });

    it('a user made without a home folder is named in the reason', async () => {
      const l = await lab();
      await l.run('useradd alaa');
      const r = step('s1.user').check(l.m);
      expect(r.pass).toBe(false);
      expect(r.reason?.en).toContain('`alaa`');
      expect(r.reason?.en).toContain('/home/alaa');
      expect(r.reason?.ar).toContain('`alaa`');
    });

    it('a key put in another home than the sudo user\'s is named in the reason', async () => {
      const l = await lab();
      await l.run('useradd -m -s /bin/bash trainee && usermod -aG sudo trainee');
      await l.run('ssh-keygen -q -N "" -f ~/.ssh/id_ed25519');
      await l.run('mkdir -p /home/deploy/.ssh && cat ~/.ssh/id_ed25519.pub >> /home/deploy/.ssh/authorized_keys');
      const r = step('s1.sshkey').check(l.m);
      expect(r.pass).toBe(false);
      expect(r.reason?.en).toContain('/home/deploy/.ssh/authorized_keys');
      expect(r.reason?.en).toContain('/home/trainee/.ssh/authorized_keys');
      expect(r.reason?.ar).toContain('/home/trainee/.ssh/authorized_keys');
    });
  });
});
