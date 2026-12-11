import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { Machine } from '../../src/lab/core/machine';
import { registerServiceHooks } from '../../src/lab/commands/services';
import { rebootMachine } from '../../src/lab/commands/system';
import { procTable } from '../../src/lab/commands/procs';
import { addUser, addToGroup, setPassword, updatePasswd } from '../../src/lab/core/users';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const JOB_FAILED = 'Job for nginx.service failed because the control process exited with error code.\nSee "systemctl status nginx.service" and "journalctl -xeu nginx.service" for details.\n';

async function withNginx(o: { user?: string } = {}) {
  const l = await lab(o);
  l.m.installPackage('nginx');
  if (o.user) {
    updatePasswd(l.m.fs, o.user, { gecos: 'Deploy,,,' });
    await setPassword(l.m.fs, o.user, 'hunter22pw');
  }
  return l;
}

describe('systemctl basics', () => {
  it('unknown unit: status exit 4, start exit 5, is-active inactive exit 3', async () => {
    const { run } = await lab();
    const s = await run('systemctl status nosuch');
    expect(s.out).toBe('Unit nosuch.service could not be found.\n');
    expect(s.exit).toBe(4);
    const st = await run('systemctl start foo');
    expect(st.out).toBe('Failed to start foo.service: Unit foo.service not found.\n');
    expect(st.exit).toBe(5);
    const a = await run('systemctl is-active nosuch');
    expect(a.out).toBe('inactive\n');
    expect(a.exit).toBe(3);
  });

  it('stop then is-active inactive exit 3; start brings it back', async () => {
    const { run, m } = await withNginx();
    expect((await run('systemctl is-active nginx')).out).toBe('active\n');
    expect((await run('systemctl stop nginx')).exit).toBe(0);
    const a = await run('systemctl is-active nginx');
    expect(a).toEqual({ out: 'inactive\n', exit: 3 });
    expect(m.s.services.nginx.active).toBe(false);
    expect((await run('systemctl start nginx')).exit).toBe(0);
    expect(m.s.services.nginx.active).toBe(true);
  });

  it('status layout for a running nginx', async () => {
    const { run } = await withNginx();
    const r = await run('systemctl status nginx');
    expect(r.exit).toBe(0);
    const o = r.out;
    expect(o).toContain('● nginx.service - A high performance web server and a reverse proxy server\n');
    expect(o).toContain('     Loaded: loaded (/usr/lib/systemd/system/nginx.service; enabled; preset: enabled)\n');
    expect(o).toMatch(/     Active: active \(running\) since Mon 2026-11-30 10:00:00 UTC; \d+s ago\n/);
    expect(o).toContain('       Docs: man:nginx(8)\n');
    expect(o).toContain('ExecStartPre=/usr/sbin/nginx -t -q -g daemon on; master_process on; (code=exited, status=0/SUCCESS)');
    expect(o).toMatch(/   Main PID: \d+ \(nginx\)\n/);
    expect(o).toMatch(/      Tasks: 2 \(limit: 4613\)\n/);
    expect(o).toMatch(/     Memory: [\d.]+M \(peak: [\d.]+M\)\n/);
    expect(o).toMatch(/        CPU: \d+ms\n/);
    expect(o).toContain('     CGroup: /system.slice/nginx.service\n');
    expect(o).toMatch(/             ├─\d+ "nginx: master process \/usr\/sbin\/nginx -g daemon on; master_process on;"\n/);
    expect(o).toMatch(/             └─\d+ "nginx: worker process"\n/);
    expect(o).toMatch(/Nov 30 10:0\d:\d\d vps systemd\[1\]: Starting nginx.service - A high performance web server and a reverse proxy server\.\.\.\n/);
    expect(o).toMatch(/Nov 30 10:0\d:\d\d vps systemd\[1\]: Started nginx.service - A high performance web server and a reverse proxy server\.\n$/);
  });

  it('status of a stopped unit: white circle, inactive, exit 3', async () => {
    const { run } = await withNginx();
    await run('systemctl stop nginx');
    const r = await run('systemctl status nginx');
    expect(r.exit).toBe(3);
    expect(r.out).toContain('○ nginx.service - A high performance web server');
    expect(r.out).toMatch(/     Active: inactive \(dead\) since Mon 2026-11-30 10:00:00 UTC; \d+s ago\n/);
    expect(r.out).toContain('Stopped nginx.service');
  });

  it('colours only on a terminal', async () => {
    const l = await withNginx();
    l.tty.raw = '';
    await l.sh.runLine('systemctl status nginx');
    expect(l.tty.raw).toContain('\x1b[0;1;32m●\x1b[0m');
    const piped = await l.run('systemctl status nginx | cat');
    expect(piped.out).not.toContain('\x1b');
  });

  it('is-enabled / enable / disable with the SysV lines and symlinks', async () => {
    const { run, m } = await withNginx();
    expect((await run('systemctl is-enabled nginx')).out).toBe('enabled\n');
    const d = await run('systemctl disable nginx');
    expect(d.out).toBe('Synchronizing state of nginx.service with SysV service script with /usr/lib/systemd/systemd-sysv-install.\nExecuting: /usr/lib/systemd/systemd-sysv-install disable nginx\nRemoved "/etc/systemd/system/multi-user.target.wants/nginx.service".\n');
    expect(m.s.services.nginx.enabled).toBe(false);
    expect(m.fs.exists('/etc/systemd/system/multi-user.target.wants/nginx.service')).toBe(false);
    expect(await run('systemctl is-enabled nginx')).toEqual({ out: 'disabled\n', exit: 1 });
    const e = await run('systemctl enable nginx');
    expect(e.out).toBe('Synchronizing state of nginx.service with SysV service script with /usr/lib/systemd/systemd-sysv-install.\nExecuting: /usr/lib/systemd/systemd-sysv-install enable nginx\nCreated symlink /etc/systemd/system/multi-user.target.wants/nginx.service → /usr/lib/systemd/system/nginx.service.\n');
    expect(m.s.services.nginx.enabled).toBe(true);
    expect(m.fs.readlink('/etc/systemd/system/multi-user.target.wants/nginx.service')).toBe('/usr/lib/systemd/system/nginx.service');
    // already enabled: only the sysv lines
    expect((await run('systemctl enable nginx')).out).not.toContain('Created symlink');
  });

  it('enable --now and disable --now', async () => {
    const { run, m } = await withNginx();
    await run('systemctl stop nginx');
    await run('systemctl disable nginx');
    const e = await run('systemctl enable --now nginx');
    expect(e.exit).toBe(0);
    expect(m.s.services.nginx).toMatchObject({ active: true, enabled: true });
    await run('systemctl disable --now nginx');
    expect(m.s.services.nginx).toMatchObject({ active: false, enabled: false });
  });

  it('restart gets a new start time and new pids; try-restart skips inactive units', async () => {
    const { run, m, advance } = await withNginx();
    const before = procTable(m).find((p) => p.cmd.startsWith('nginx: master'))!.pid;
    advance(60_000);
    await run('systemctl restart nginx');
    expect(m.s.services.nginx.startedAt).toBe(m.now());
    expect(procTable(m).find((p) => p.cmd.startsWith('nginx: master'))!.pid).not.toBe(before);
    await run('systemctl stop nginx');
    expect((await run('systemctl try-restart nginx')).exit).toBe(0);
    expect(m.s.services.nginx.active).toBe(false);
    expect((await run('systemctl reload-or-restart nginx')).exit).toBe(0);
    expect(m.s.services.nginx.active).toBe(true);
  });

  it('reload on a stopped unit fails', async () => {
    const { run } = await withNginx();
    await run('systemctl stop nginx');
    const r = await run('systemctl reload nginx');
    expect(r.out).toBe('Failed to reload nginx.service: Unit nginx.service is not active.\n');
    expect(r.exit).toBe(1);
  });

  it('mask / unmask', async () => {
    const { run, m } = await withNginx();
    await run('systemctl stop nginx');
    const k = await run('systemctl mask nginx');
    expect(k.out).toBe('Created symlink /etc/systemd/system/nginx.service → /dev/null.\n');
    expect(m.fs.readlink('/etc/systemd/system/nginx.service')).toBe('/dev/null');
    const s = await run('systemctl start nginx');
    expect(s.out).toBe('Failed to start nginx.service: Unit nginx.service is masked.\n');
    expect(s.exit).toBe(1);
    expect(await run('systemctl is-enabled nginx')).toEqual({ out: 'masked\n', exit: 1 });
    const st = await run('systemctl status nginx');
    expect(st.out).toContain('Loaded: masked (Reason: Unit nginx.service is masked.)');
    const u = await run('systemctl unmask nginx');
    expect(u.out).toBe('Removed "/etc/systemd/system/nginx.service".\n');
    expect((await run('systemctl start nginx')).exit).toBe(0);
  });

  it('list-units shows loaded services; unknown verb and option errors', async () => {
    const { run } = await withNginx();
    const r = await run('systemctl list-units --type=service');
    expect(r.out).toMatch(/nginx\.service +loaded +active +running +A high performance web server/);
    expect(r.out).toMatch(/ssh\.service +loaded +active +running/);
    expect(r.out).toMatch(/\d+ loaded units listed\./);
    expect((await run('systemctl frobnicate')).out).toBe('Unknown command verb frobnicate.\n');
    expect((await run('systemctl --bogus')).out).toBe("systemctl: unrecognized option '--bogus'\n");
  });

  it('cat prints the unit file with its path header', async () => {
    const { run } = await withNginx();
    const r = await run('systemctl cat nginx');
    expect(r.out.startsWith('# /usr/lib/systemd/system/nginx.service\n')).toBe(true);
    expect(r.out).toContain('Description=A high performance web server');
  });

  it('service wrapper maps onto systemctl', async () => {
    const { run, m } = await withNginx();
    expect((await run('service nginx status')).out).toContain('Active: active (running)');
    await run('service nginx stop');
    expect(m.s.services.nginx.active).toBe(false);
    await run('service nginx start');
    expect(m.s.services.nginx.active).toBe(true);
    await run('service nginx restart');
    await run('service nginx reload');
    const bad = await run('service nosuch status');
    expect(bad.out).toBe('Unit nosuch.service could not be found.\n');
    expect(bad.exit).toBe(4);
    expect((await run('service --status-all')).out).toContain(' [ + ]  nginx\n');
  });

  it('ssh: ssh.socket exists, restart ssh works, sshd is an alias', async () => {
    const { run, m } = await lab();
    expect((await run('systemctl is-active ssh.socket')).out).toBe('active\n');
    expect(m.fs.exists('/usr/lib/systemd/system/ssh.service')).toBe(true);
    const r = await run('systemctl restart ssh');
    expect(r.exit).toBe(0);
    expect((await run('systemctl status sshd')).out).toContain('● ssh.service - OpenBSD Secure Shell server');
    const st = await run('systemctl stop ssh');
    expect(st.out).toBe("Stopping 'ssh.service', but its triggering units are still active:\nssh.socket\n");
  });
});

describe('service hooks and failures', () => {
  it('failing validate: restart prints the Job text, journal gets the lines, status is failed', async () => {
    const { run, m } = await withNginx();
    const off = registerServiceHooks('nginx', { validate: () => 'nginx: [emerg] x', unit: 'nginx.service - A high performance web server and a reverse proxy server' });
    try {
      const r = await run('systemctl restart nginx');
      expect(r.out).toBe(JOB_FAILED);
      expect(r.exit).toBe(1);
      expect(m.s.services.nginx.active).toBe(false);
      const j = await run('journalctl -u nginx -n 5');
      expect(j.out).toContain('nginx: [emerg] x');
      expect(j.out).toMatch(/vps nginx\[\d+\]: nginx: \[emerg\] x\n/);
      expect(j.out).toContain("nginx.service: Failed with result 'exit-code'.");
      expect(j.out).toContain('Failed to start nginx.service - A high performance web server and a reverse proxy server.');
      const s = await run('systemctl status nginx');
      expect(s.exit).toBe(3);
      expect(s.out).toContain('× nginx.service');
      expect(s.out).toMatch(/Active: failed \(Result: exit-code\) since/);
      expect(s.out).toContain('(code=exited, status=1/FAILURE)');
      expect(await run('systemctl is-active nginx')).toEqual({ out: 'failed\n', exit: 3 });
    } finally { off(); }
  });

  it('reload with a failing validate keeps the service running', async () => {
    const { run, m } = await withNginx();
    const off = registerServiceHooks('nginx', { validate: () => 'nginx: [emerg] bad', unit: 'nginx.service - A high performance web server and a reverse proxy server' });
    try {
      const r = await run('systemctl reload nginx');
      expect(r.out).toBe(JOB_FAILED);
      expect(m.s.services.nginx.active).toBe(true);
    } finally { off(); }
  });

  it('onStart / onStop / onReload hooks run', async () => {
    const { run } = await withNginx();
    const calls: string[] = [];
    const off = registerServiceHooks('nginx', { onStart: () => { calls.push('start'); }, onStop: () => { calls.push('stop'); }, onReload: () => { calls.push('reload'); return null; }, unit: 'nginx.service - x' });
    try {
      await run('systemctl restart nginx');
      await run('systemctl reload nginx');
      expect(calls).toEqual(['stop', 'start', 'reload']);
    } finally { off(); }
  });

  it('installing a package whose validate fails prints the Job text after Setting up', async () => {
    const l = await lab();
    const off = registerServiceHooks('nginx', { validate: () => 'nginx: [emerg] boot', unit: 'nginx.service - A high performance web server and a reverse proxy server' });
    try {
      const r = await l.run('apt install -y nginx');
      expect(r.out).toContain('Job for nginx.service failed because the control process exited with error code.');
      expect(l.m.s.services.nginx.active).toBe(false);
      expect(l.m.s.services.nginx.enabled).toBe(true);
    } finally { off(); }
  });

  it('reboot starts enabled services; a failing one ends failed', async () => {
    const { run, m } = await withNginx();
    await run('systemctl stop nginx');
    rebootMachine(m);
    expect(m.s.services.nginx.active).toBe(true);
    const off = registerServiceHooks('nginx', { validate: () => 'nginx: [emerg] after boot', unit: 'nginx.service - x' });
    try {
      rebootMachine(m);
      expect(m.s.services.nginx.active).toBe(false);
      expect(m.s.services.nginx.failed).toBeTruthy();
    } finally { off(); }
  });
});

describe('user-written units', () => {
  const unit = (exec: string, extra = '') => `[Unit]\nDescription=My app\nAfter=network.target\n\n[Service]\nExecStart=${exec}\n${extra}\n[Install]\nWantedBy=multi-user.target\n`;

  it('starts, shows in ps, enables with a symlink in /etc', async () => {
    const { run, m } = await lab();
    m.fs.writeFile('/opt/app.js', 'console.log(1)\n', ROOT);
    m.fs.writeFile('/usr/bin/node', '', ROOT, { mode: 0o755 });
    m.fs.writeFile('/etc/systemd/system/app.service', unit('/usr/bin/node /opt/app.js', 'User=root\nWorkingDirectory=/opt\n'), ROOT);
    const s = await run('systemctl start app');
    expect(s.exit).toBe(0);
    expect(s.out).toBe('');
    expect(m.s.services.app.active).toBe(true);
    const st = await run('systemctl status app');
    expect(st.out).toContain('● app.service - My app');
    expect(st.out).toContain('Loaded: loaded (/etc/systemd/system/app.service; disabled; preset: enabled)');
    expect(st.out).toContain('/usr/bin/node /opt/app.js');
    expect((await run('ps aux')).out).toContain('/usr/bin/node /opt/app.js');
    const e = await run('systemctl enable app');
    expect(e.out).toBe('Created symlink /etc/systemd/system/multi-user.target.wants/app.service → /etc/systemd/system/app.service.\n');
    expect(m.s.services.app.enabled).toBe(true);
    await run('systemctl stop app');
    expect((await run('ps aux')).out).not.toContain('/opt/app.js');
  });

  it('missing ExecStart binary: status=203/EXEC and journal lines', async () => {
    const { run, m } = await lab();
    m.fs.writeFile('/etc/systemd/system/app.service', unit('/opt/nope/run'), ROOT);
    const s = await run('systemctl start app');
    expect(s.out).toBe('Job for app.service failed because the control process exited with error code.\nSee "systemctl status app.service" and "journalctl -xeu app.service" for details.\n');
    expect(s.exit).toBe(1);
    const st = await run('systemctl status app');
    expect(st.out).toContain('status=203/EXEC');
    expect(st.out).toContain('Active: failed (Result: exit-code)');
    const j = await run('journalctl -u app.service --no-pager');
    expect(j.out).toContain('app.service: Failed to locate executable /opt/nope/run: No such file or directory');
    expect(j.out).toContain('app.service: Main process exited, code=exited, status=203/EXEC');
  });

  it('unit file edited after load needs daemon-reload (warning, old definition kept)', async () => {
    const { run, m } = await lab();
    m.fs.writeFile('/usr/bin/node', '', ROOT, { mode: 0o755 });
    m.fs.writeFile('/etc/systemd/system/app.service', unit('/usr/bin/node /opt/a.js'), ROOT);
    await run('systemctl start app');
    m.fs.writeFile('/etc/systemd/system/app.service', unit('/opt/missing'), ROOT);
    const warn = "Warning: The unit file, source configuration file or drop-ins of app.service changed on disk. Run 'systemctl daemon-reload' to reload units.\n";
    const r = await run('systemctl restart app');
    expect(r.out).toBe(warn);
    expect(r.exit).toBe(0); // old definition still starts
    expect((await run('systemctl status app')).out).toContain(warn.trim());
    expect((await run('systemctl daemon-reload')).exit).toBe(0);
    const r2 = await run('systemctl restart app');
    expect(r2.out).not.toContain('Warning');
    expect(r2.exit).toBe(1);
  });

  it('bad User= and WorkingDirectory=', async () => {
    const { run, m } = await lab();
    m.fs.writeFile('/usr/bin/node', '', ROOT, { mode: 0o755 });
    m.fs.writeFile('/etc/systemd/system/a.service', unit('/usr/bin/node', 'User=ghost\n'), ROOT);
    m.fs.writeFile('/etc/systemd/system/b.service', unit('/usr/bin/node', 'WorkingDirectory=/nope\n'), ROOT);
    await run('systemctl start a b');
    expect((await run('systemctl status a')).out).toContain('status=217/USER');
    expect((await run('systemctl status b')).out).toContain('status=200/CHDIR');
  });

  it('enable on a unit without [Install] says it is static', async () => {
    const { run, m } = await lab();
    m.fs.writeFile('/etc/systemd/system/s.service', '[Unit]\nDescription=S\n[Service]\nExecStart=/bin/true\n', ROOT);
    const r = await run('systemctl enable s');
    expect(r.out).toContain('The unit files have no installation config');
    expect((await run('systemctl is-enabled s')).out).toBe('static\n');
  });
});

describe('polkit for non-root users', () => {
  it('user outside sudo: Access denied', async () => {
    const l = await withNginx({ user: 'deploy' });
    const r = await l.run('systemctl restart nginx');
    expect(r.out).toBe("Failed to restart nginx.service: Access denied\nSee system logs and 'systemctl status nginx.service' for details.\n");
    expect(r.exit).toBe(1);
    expect(l.m.s.services.nginx.active).toBe(true);
  });

  it('sudo member authenticates with their password', async () => {
    const l = await withNginx({ user: 'deploy' });
    addToGroup(l.m.fs, 'deploy', 'sudo');
    l.m.s.session.stack = [{ user: 'deploy', cwd: '/home/deploy', login: true }];
    await l.sh.runLine('true');
    l.advance(60_000);
    const r = await l.run('systemctl stop nginx', ['hunter22pw']);
    expect(r.out).toBe("==== AUTHENTICATING FOR org.freedesktop.systemd1.manage-units ====\nAuthentication is required to stop 'nginx.service'.\nAuthenticating as: Deploy,,, (deploy)\nPassword: \n==== AUTHENTICATION COMPLETE ====\n");
    expect(r.exit).toBe(0);
    expect(l.m.s.services.nginx.active).toBe(false);
    expect(l.log.at(-1)?.secrets).toEqual(['hunter22pw']);
  });

  it('wrong password fails', async () => {
    const l = await withNginx({ user: 'deploy' });
    addToGroup(l.m.fs, 'deploy', 'sudo');
    l.m.s.session.stack = [{ user: 'deploy', cwd: '/home/deploy', login: true }];
    const r = await l.run('systemctl start nginx', ['nope']);
    expect(r.out).toContain('polkit-agent-helper-1: pam_authenticate failed: Authentication failure\n==== AUTHENTICATION FAILED ====\n');
    expect(r.out).toContain('Failed to start nginx.service: Access denied\n');
    expect(r.exit).toBe(1);
  });

  it('several sudo users: identity list', async () => {
    const l = await withNginx({ user: 'deploy' });
    addUser(l.m.fs, { name: 'ubuntu', createHome: true, shell: '/bin/bash', gecos: 'Ubuntu' });
    addToGroup(l.m.fs, 'ubuntu', 'sudo');
    addToGroup(l.m.fs, 'deploy', 'sudo');
    await setPassword(l.m.fs, 'ubuntu', 'ubuntupw1');
    l.m.s.session.stack = [{ user: 'deploy', cwd: '/home/deploy', login: true }];
    const r = await l.run('systemctl restart nginx', ['1', 'hunter22pw']);
    expect(r.out).toContain('Multiple identities can be used for authentication:\n 1.  Deploy,,, (deploy)\n 2.  Ubuntu (ubuntu)\nChoose identity to authenticate as (1-2): ');
    expect(r.out).toContain('==== AUTHENTICATION COMPLETE ====');
    expect(r.exit).toBe(0);
  });

  it('read-only commands need no authentication; unknown unit errors come first', async () => {
    const l = await withNginx({ user: 'deploy' });
    expect((await l.run('systemctl is-active nginx')).out).toBe('active\n');
    const st = await l.run('systemctl status nginx');
    expect(st.out).toContain('● nginx.service');
    expect(st.out).not.toContain('AUTHENTICATING');
    expect((await l.run('systemctl start foo')).out).toBe('Failed to start foo.service: Unit foo.service not found.\n');
  });

  it('enable as a plain user', async () => {
    const l = await withNginx({ user: 'deploy' });
    const r = await l.run('systemctl enable nginx');
    expect(r.out).toContain('Failed to enable unit: Access denied');
    const d = await l.run('systemctl daemon-reload');
    expect(d.out).toContain('Failed to reload daemon: Access denied');
  });

  it('sudo systemctl works without polkit', async () => {
    const l = await withNginx();
    expect((await l.run('sudo systemctl restart nginx')).out).toBe('');
  });
});

describe('journalctl', () => {
  it('-u, -n, --no-pager and ordering', async () => {
    const { run } = await withNginx();
    await run('systemctl restart nginx');
    const r = await run('journalctl -u nginx --no-pager');
    const lines = r.out.trim().split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(6);
    expect(lines[0]).toMatch(/^Nov 30 10:0\d:\d\d vps systemd\[1\]: Starting nginx\.service/);
    const n = await run('journalctl -u nginx.service -n 2');
    expect(n.out.trim().split('\n')).toHaveLength(2);
    expect((await run('journalctl -u nginx -n 2 -r')).out.split('\n')[0]).toContain('Started nginx.service');
    expect((await run('journalctl -u nosuch')).out).toBe('-- No entries --\n');
  });

  it('non-root without adm sees the hint and no entries', async () => {
    const l = await withNginx({ user: 'deploy' });
    const r = await l.run('journalctl -u nginx');
    expect(r.out).toBe("Hint: You are currently not seeing messages from other users and the system.\n      Users in groups 'adm', 'systemd-journal' can see all messages.\n      Pass -q to turn off this notice.\n-- No entries --\n");
    expect((await l.run('journalctl -q -u nginx')).out).toBe('-- No entries --\n');
  });

  it('-xe adds the explanation blocks for failures', async () => {
    const { run } = await withNginx();
    const off = registerServiceHooks('nginx', { validate: () => 'nginx: [emerg] x', unit: 'nginx.service - A high performance web server and a reverse proxy server' });
    try {
      await run('systemctl restart nginx');
      const r = await run('journalctl -xeu nginx.service');
      expect(r.out).toContain('░░ Subject: A start job for unit nginx.service has failed');
      expect(r.out).toContain('░░ Defined-By: systemd');
      expect(r.out).toContain('░░ Support: http://www.ubuntu.com/support');
      expect(r.out).toMatch(/░░ The job identifier is \d+ and the job result is failed\./);
      expect((await run('journalctl -u nginx')).out).not.toContain('░░');
    } finally { off(); }
  });

  it('journalctl -f streams until Ctrl+C', async () => {
    const { run } = await withNginx();
    const r = await run('journalctl -u nginx -f', [], { ctrlCAfterYields: 3 });
    expect(r.exit).toBe(130);
    expect(r.out).toContain('Starting nginx.service');
  });

  it('without -u shows every unit; invalid option', async () => {
    const { run } = await withNginx();
    const r = await run('journalctl --no-pager');
    expect(r.out).toContain('nginx.service');
    expect(r.out).toContain('sshd');
    expect((await run('journalctl -Z')).out).toContain("journalctl: invalid option -- 'Z'");
  });
});

describe('state', () => {
  it('Machine.load defaults the journal and survives a round trip', async () => {
    const { run, m } = await withNginx();
    await run('systemctl restart nginx');
    const m2 = Machine.load(m.serialize());
    expect(m2.s.journal?.['nginx.service']?.length).toBeGreaterThan(0);
    const old = JSON.parse(m.serialize());
    delete old.journal; delete old.loadedUnits;
    const m3 = Machine.load(JSON.stringify(old));
    expect(m3.s.journal).toEqual({});
    expect(m3.s.loadedUnits).toEqual({});
  });

  it('journal is capped at 200 lines per unit', async () => {
    const { run, m } = await withNginx();
    for (let i = 0; i < 60; i++) await run('systemctl restart nginx');
    expect(m.s.journal!['nginx.service'].length).toBeLessThanOrEqual(200);
  });
});

describe('fix round 1', () => {
  it('base units are active by default', async () => {
    const { run } = await lab();
    const s = await run('systemctl status cron');
    expect(s.exit).toBe(0);
    expect(s.out).toContain('● cron.service - Regular background program processing daemon');
    expect(s.out).toContain('Active: active (running) since');
    expect(s.out).toMatch(/Main PID: \d+ \(cron\)/);
    expect(s.out).toMatch(/vps (systemd\[1\]|cron\[\d+\]): /);
    expect(await run('systemctl is-active cron')).toEqual({ out: 'active\n', exit: 0 });
    expect((await run('systemctl is-enabled cron')).out).toBe('enabled\n');
  });

  it('service --status-all: +/- on stdout, ? on stderr', async () => {
    const { run, m } = await withNginx();
    m.fs.writeFile('/etc/init.d/oddball', '#!/bin/sh\n', ROOT, { mode: 0o755 });
    const r = await run('service --status-all 2>/dev/null | grep +');
    expect(r.out).toBe(' [ + ]  nginx\n');
    const e = await run('service --status-all 2>&1 >/dev/null');
    expect(e.out).toBe(' [ ? ]  oddball\n');
  });

  it('--failed and --state filters', async () => {
    const { run } = await withNginx();
    const off = registerServiceHooks('nginx', { validate: () => 'nginx: [emerg] x', unit: 'nginx.service - A high performance web server and a reverse proxy server' });
    try { await run('systemctl restart nginx'); } finally { off(); }
    const f = await run('systemctl --failed');
    expect(f.out).toContain('nginx.service');
    expect(f.out).not.toContain('ssh.service');
    expect(f.out).toContain('1 loaded units listed.');
    const f2 = await run('systemctl list-units --failed --type=service');
    expect(f2.out).toContain('nginx.service');
    const r = await run('systemctl list-units --state=running --type=service');
    expect(r.out).toContain('ssh.service');
    expect(r.out).not.toContain('nginx.service');
    const none = await run('systemctl list-units --state=failed --type=socket');
    expect(none.out).toContain('0 loaded units listed.');
  });

  it('--help prints usage, not list-units', async () => {
    const { run } = await lab();
    const r = await run('systemctl --help');
    expect(r.out).toMatch(/^systemctl \[OPTIONS\.\.\.\] COMMAND \.\.\./);
    expect(r.out).not.toContain('loaded units listed');
    expect(r.exit).toBe(0);
  });

  it('journalctl -n without a number defaults to 10; positional args are rejected', async () => {
    const { run } = await withNginx();
    for (let i = 0; i < 5; i++) await run('systemctl restart nginx');
    const r = await run('journalctl -u nginx -n');
    expect(r.out.trim().split('\n')).toHaveLength(10);
    const p = await run('journalctl nginx');
    expect(p.out).toBe("Failed to add match 'nginx': Invalid argument\n");
    expect(p.exit).toBe(1);
  });

  it('masked but running unit shows running in status', async () => {
    const { run } = await withNginx();
    await run('systemctl mask nginx');
    const s = await run('systemctl status nginx');
    expect(s.out).toContain('Loaded: masked (Reason: Unit nginx.service is masked.)');
    expect(s.out).toContain('Active: active (running)');
  });
});
