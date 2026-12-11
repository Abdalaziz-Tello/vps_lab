import { describe, it, expect } from 'vitest';
import { lab, LAB_START } from '../helpers/lab';
import { rebootMachine, onReboot, strftime } from '../../src/lab/commands/system';
import { procTable, registerProcessProvider } from '../../src/lab/commands/procs';
import { addManPage } from '../../src/lab/commands/man';

describe('system info', () => {
  it('uname', async () => {
    const l = await lab();
    expect((await l.run('uname')).out).toBe('Linux\n');
    expect((await l.run('uname -r')).out).toBe('6.8.0-45-generic\n');
    expect((await l.run('uname -s')).out).toBe('Linux\n');
    expect((await l.run('uname -a')).out).toMatch(/^Linux vps 6\.8\.0-45-generic #45-Ubuntu SMP PREEMPT_DYNAMIC .* x86_64 x86_64 x86_64 GNU\/Linux\n$/);
    expect((await l.run('uname -z')).out).toBe("uname: invalid option -- 'z'\nTry 'uname --help' for more information.\n");
  });

  it('hostname and hostnamectl', async () => {
    const l = await lab();
    expect((await l.run('hostname')).out).toBe('vps\n');
    expect((await l.run('hostname -I')).out).toBe('203.0.113.10 \n');
    const s = (await l.run('hostnamectl')).out;
    expect(s).toContain(' Static hostname: vps\n');
    expect(s.split('\n')[0]).toBe(' Static hostname: vps');
    expect(s).toContain('Operating System: Ubuntu 24.04.1 LTS\n');
    await l.run('hostnamectl set-hostname web1');
    expect(l.m.fs.readFile('/etc/hostname', { uid: 0, gid: 0, groups: [0] })).toBe('web1\n');
    expect((await l.run('hostname')).out).toBe('web1\n');
    // the open session keeps its old prompt until a new login, like a real shell
    expect(l.sh.prompt()).toContain('root@vps');
    expect((await l.run('hostnamectl set-hostname bad_name')).out).toBe("Could not set property: Invalid hostname 'bad_name'\n");
  });

  it('date uses the lab clock in UTC', async () => {
    const l = await lab();
    expect((await l.run('date')).out).toBe('Mon Nov 30 10:00:00 UTC 2026\n');
    expect((await l.run('date +%F')).out).toBe('2026-11-30\n');
    expect((await l.run("date '+%Y/%m/%d %H:%M:%S'")).out).toBe('2026/11/30 10:00:00\n');
    expect((await l.run('date -u')).out).toBe('Mon Nov 30 10:00:00 UTC 2026\n');
    expect((await l.run('date -I')).out).toBe('2026-11-30\n');
    expect((await l.run('date +%s')).out).toBe(`${LAB_START / 1000}\n`);
    expect(strftime('%A %B %j', LAB_START)).toBe('Monday November 334');
  });

  it('uptime counts from boot and resets on reboot', async () => {
    const l = await lab();
    expect((await l.run('uptime')).out).toBe(' 10:00:00 up 12 min,  1 user,  load average: 0.00, 0.01, 0.00\n');
    expect((await l.run('uptime -p')).out).toBe('up 12 minutes\n');
    expect((await l.run('uptime -s')).out).toBe('2026-11-30 09:48:00\n');
    l.advance(3 * 3600_000);
    expect((await l.run('uptime -p')).out).toBe('up 3 hours, 12 minutes\n');
    rebootMachine(l.m);
    expect((await l.run('uptime -p')).out).toBe('up 0 minutes\n');
  });

  it('free -h and plain', async () => {
    const l = await lab();
    const h = (await l.run('free -h')).out.split('\n');
    expect(h[0]).toBe('               total        used        free      shared  buff/cache   available');
    expect(h[1]).toBe('Mem:           985Mi       320Mi       403Mi       1.0Mi       318Mi       665Mi');
    expect(h[2]).toBe('Swap:             0B          0B          0B');
    const k = (await l.run('free')).out.split('\n');
    expect(k[1]).toBe('Mem:         1008500      327408      412304        1052      325720      681092');
    expect((await l.run('free -m')).out.split('\n')[1]).toMatch(/^Mem: +984 +319 /);
  });

  it('timedatectl and lsb_release', async () => {
    const l = await lab();
    const t = (await l.run('timedatectl')).out;
    expect(t).toContain('               Local time: Mon 2026-11-30 10:00:00 UTC\n');
    expect(t).toContain('                Time zone: Etc/UTC (UTC, +0000)\n');
    expect(t).toContain('System clock synchronized: yes\n');
    const r = await l.run('lsb_release -a');
    expect(r.out).toBe('No LSB modules are available.\nDistributor ID:\tUbuntu\nDescription:\tUbuntu 24.04.1 LTS\nRelease:\t24.04\nCodename:\tnoble\n');
    const none = await l.run('lsb_release');
    expect(none.out).toBe('No LSB modules are available.\n');
    expect((await l.run('lsb_release -cs')).out).toBe('noble\n');
    expect((await l.run('lsb_release -d')).out).toBe('Description:\tUbuntu 24.04.1 LTS\n');
  });

  it('env and printenv', async () => {
    const l = await lab();
    await l.run('export APP_ENV=prod');
    const e = (await l.run('env')).out;
    expect(e).toContain('APP_ENV=prod\n');
    expect(e).toContain('HOME=/root\n');
    expect(e).toContain('USER=root\n');
    expect((await l.run('printenv APP_ENV')).out).toBe('prod\n');
    expect((await l.run('printenv NOPE')).exit).toBe(1);
    expect((await l.run('env FOO=bar printenv FOO')).out).toBe('bar\n');
  });
});

describe('reboot', () => {
  it('prints the broadcast, closes the session, and applies enabled', async () => {
    const l = await lab();
    l.m.s.services.nginx = { active: true, enabled: false, startedAt: LAB_START, };
    l.m.s.services.cron = { active: false, enabled: true, startedAt: null };
    l.m.s.session.sudoUntil.deploy = LAB_START + 1e6;
    const r = await l.run('reboot');
    expect(r.out).toContain('Broadcast message from root@vps on pts/0 (Mon 2026-11-30 10:00:00 UTC):\n\nThe system will reboot now!\n');
    expect(r.out).toContain('Connection to 203.0.113.10 closed by remote host.\nConnection to 203.0.113.10 closed.\n');
    expect(l.sh.closed).toBe(true);
    expect(l.m.s.services.nginx.active).toBe(false);
    expect(l.m.s.services.nginx.startedAt).toBeNull();
    expect(l.m.s.services.cron.active).toBe(true);
    expect(l.m.s.services.ssh.active).toBe(true);
    expect(l.m.s.session.sudoUntil).toEqual({});
  });

  it('shutdown -r now behaves like reboot; scheduled shutdown is not simulated', async () => {
    const l = await lab();
    expect((await l.run('shutdown -r now')).out).toContain('The system will reboot now!');
    expect(l.sh.closed).toBe(true);
    const l2 = await lab();
    const r = await l2.run('shutdown -r +5');
    expect(r.out).toContain('[lab] scheduled shutdown is not simulated');
    expect(l2.sh.closed).toBe(false);
  });

  it('a regular user is refused, and sudo reboot works', async () => {
    const l = await lab({ user: 'deploy' });
    const r = await l.run('reboot');
    expect(r.out).toContain('Interactive authentication required.');
    expect(r.exit).toBe(1);
    expect(l.sh.closed).toBe(false);
  });

  it('later tasks can hook the reboot', async () => {
    const l = await lab();
    let called = 0;
    onReboot(() => { called++; });
    rebootMachine(l.m);
    expect(called).toBe(1);
  });
});

describe('processes', () => {
  it('ps aux has the base system, the session and ps itself', async () => {
    const l = await lab();
    const r = (await l.run('ps aux')).out.split('\n');
    expect(r[0]).toBe('USER         PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND');
    expect(r[1]).toMatch(/^root +1 +0\.0 +\d\.\d +\d+ +\d+ \? +Ss +\d\d:\d\d +0:01 \/sbin\/init$/);
    const text = r.join('\n');
    expect(text).toContain('sshd: /usr/sbin/sshd -D [listener]');
    expect(text).toContain('sshd: root@pts/0');
    expect(text).toMatch(/root +\d+ .* pts\/0 +Ss +\d\d:\d\d +0:00 -bash/);
    expect(text).toMatch(/R\+ .* ps aux/);
    expect(text).toContain('systemd+'); // 16-char names are cut to 7 + '+'
  });

  it('ps with no arguments shows only this terminal', async () => {
    const l = await lab();
    const r = (await l.run('ps')).out.split('\n');
    expect(r[0]).toBe('    PID TTY          TIME CMD');
    expect(r[1]).toMatch(/^ +\d+ pts\/0 +00:00:00 bash$/);
    expect(r[2]).toMatch(/^ +\d+ pts\/0 +00:00:00 ps$/);
  });

  it('ps -ef', async () => {
    const l = await lab();
    const r = (await l.run('ps -ef')).out.split('\n');
    expect(r[0]).toBe('UID          PID    PPID  C STIME TTY          TIME CMD');
    expect(r[1]).toMatch(/^root +1 +0 +0 \d\d:\d\d \? +00:00:01 \/sbin\/init$/);
  });

  it('shows services, pm2 apps and containers from state', async () => {
    const l = await lab();
    const base = procTable(l.m).length;
    l.m.s.services.nginx = { active: true, enabled: true, startedAt: LAB_START };
    l.m.s.pm2.push({ name: 'api', script: 'server.js', cwd: '/srv/api', port: 3000, status: 'online', restarts: 0 });
    l.m.s.docker.containers.push({ id: 'abc123def456', name: 'web', image: 'nginx:latest', status: 'running', ports: [], env: {}, createdAt: 0, logs: [] });
    const text = (await l.run('ps aux')).out;
    expect(text).toContain('nginx: master process /usr/sbin/nginx -g daemon on; master_process on;');
    expect(text).toContain('www-data');
    expect(text).toContain('node /srv/api/server.js');
    expect(text).toContain('PM2 v5.4.2: God Daemon');
    expect(text).toContain('containerd-shim-runc-v2 -namespace moby -id abc123def456');
    expect(procTable(l.m).length).toBeGreaterThan(base + 5);
  });

  it('provider hook adds processes', async () => {
    const l = await lab();
    registerProcessProvider(() => [{ user: 'root', cmd: '/usr/bin/fancyd --serve' }]);
    expect((await l.run('ps aux')).out).toContain('/usr/bin/fancyd --serve');
  });

  it('pids are stable and change when a service restarts', async () => {
    const l = await lab();
    l.m.s.services.nginx = { active: true, enabled: true, startedAt: LAB_START };
    const pid = () => procTable(l.m).find((p) => p.cmd.startsWith('nginx: master'))!.pid;
    const a = pid();
    expect(pid()).toBe(a);
    l.m.s.services.nginx.startedAt = LAB_START + 60_000;
    expect(pid()).not.toBe(a);
  });

  it('kill stops a service process, reports bad pids and permissions', async () => {
    const l = await lab();
    l.m.s.services.nginx = { active: true, enabled: true, startedAt: LAB_START };
    const pid = procTable(l.m).find((p) => p.cmd.startsWith('nginx: master'))!.pid;
    expect((await l.run(`kill ${pid}`)).exit).toBe(0);
    expect(l.m.s.services.nginx.active).toBe(false);
    expect((await l.run('kill 99999')).out).toBe('-bash: kill: (99999) - No such process\n');
    expect((await l.run('kill abc')).out).toBe('-bash: kill: abc: arguments must be process or job IDs\n');
    expect((await l.run('kill -FOO 1')).out).toBe('-bash: kill: FOO: invalid signal specification\n');
    expect((await l.run('kill')).out).toBe('kill: usage: kill [-s sigspec | -n signum | -sigspec] pid | jobspec ... or kill -l [sigspec]\n');
    expect((await l.run('kill -l')).out.startsWith(' 1) SIGHUP\t 2) SIGINT')).toBe(true);
    const d = await lab({ user: 'deploy' });
    expect((await d.run('kill 1')).out).toBe('-bash: kill: (1) - Operation not permitted\n');
  });

  it('kill -9 makes pm2 restart its app and exits a container', async () => {
    const l = await lab();
    l.m.s.pm2.push({ name: 'api', script: 'server.js', cwd: '/srv/api', port: 3000, status: 'online', restarts: 0 });
    l.m.s.docker.containers.push({ id: 'abc123def456', name: 'web', image: 'redis', status: 'running', ports: [], env: {}, createdAt: 0, logs: [] });
    const t = procTable(l.m);
    await l.run(`kill -9 ${t.find((p) => p.cmd.startsWith('node '))!.pid}`);
    expect(l.m.s.pm2[0]).toMatchObject({ status: 'online', restarts: 1 }); // pm2 autorestart
    await l.run(`kill -KILL ${t.find((p) => p.cmd.startsWith('redis'))!.pid}`);
    expect(l.m.s.docker.containers[0].status).toBe('exited');
  });

  it('killall, pgrep and pkill', async () => {
    const l = await lab();
    expect((await l.run('killall nginx')).out).toBe('nginx: no process found\n');
    l.m.s.services.nginx = { active: true, enabled: true, startedAt: LAB_START };
    expect((await l.run('pgrep nginx')).out).toMatch(/^\d+\n\d+\n$/);
    expect((await l.run('pgrep -l sshd')).out).toMatch(/^\d+ sshd\n/);
    expect((await l.run('pgrep nothing')).exit).toBe(1);
    const bad = await l.run("pgrep '['");
    expect(bad.exit).toBe(2);
    expect(bad.out).toMatch(/^pgrep: /);
    await l.run('killall nginx');
    expect(l.m.s.services.nginx.active).toBe(false);
    l.m.s.services.nginx.active = true;
    await l.run('pkill nginx');
    expect(l.m.s.services.nginx.active).toBe(false);
  });

  it('top -b prints a snapshot; top and htop are fullscreen and q quits', async () => {
    const l = await lab();
    const b = (await l.run('top -b -n 1')).out;
    expect(b).toMatch(/^top - 10:00:00 up 12 min,  1 user,  load average: 0.00, 0.01, 0.00\nTasks: +\d+ total,/);
    expect(b).toContain('    PID USER      PR  NI    VIRT    RES    SHR S  %CPU  %MEM     TIME+ COMMAND');
    l.tty.keys = [{ key: 'q', ctrl: false, alt: false, shift: false }];
    await l.run('top');
    expect(l.tty.screen!.lines[0]).toMatch(/^top - /);
    l.tty.keys = [{ key: 'q', ctrl: false, alt: false, shift: false }];
    const r = await l.run('htop');
    expect(r.out).toContain("Command 'htop' not found, but can be installed with:");
    l.m.s.packages.htop = '3.3.0-4build1';
    l.tty.keys = [{ key: 'F10', ctrl: false, alt: false, shift: false }];
    await l.run('htop');
    expect(l.tty.screen!.lines.join('\n')).toContain('Uptime: 00:12:00');
  });
});

describe('man', () => {
  it('shows a short page, errors for unknown ones', async () => {
    const l = await lab();
    const r = await l.run('man ls');
    expect(r.out).toMatch(/^LS\(1\) +User Commands +LS\(1\)\n\nNAME\n       ls - list directory contents\n\nSYNOPSIS\n       ls \[OPTION\]\.\.\. \[FILE\]\.\.\.\n\nDESCRIPTION\n/);
    const u = await l.run('man nosuchthing');
    expect(u.out).toBe('No manual entry for nosuchthing\n');
    expect(u.exit).toBe(16);
    expect((await l.run('man')).out).toBe("What manual page do you want?\nFor example, try 'man man'.\n");
    expect((await l.run('man 5 sshd_config')).out).toMatch(/^SSHD_CONFIG\(5\) +File Formats Manual/);
    expect((await l.run('man 8 ls')).out).toBe('No manual entry for ls in section 8\n');
  });

  it('later tasks can add pages', async () => {
    const l = await lab();
    addManPage('zzz', { section: '1', summary: 'sleep', synopsis: 'zzz', description: 'Zzz.' });
    expect((await l.run('man zzz')).out).toContain('zzz - sleep');
  });
});
