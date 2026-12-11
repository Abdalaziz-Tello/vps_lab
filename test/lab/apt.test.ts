import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { Machine } from '../../src/lab/core/machine';
import { CATALOG, applyGetDocker, applyNodesource, onPackageInstalled, upgradeList, humanSize } from '../../src/lab/sim/packages';
import { wrapList } from '../../src/lab/commands/apt';
import nginxConfSeed from '../../src/lab/seed/nginx/nginx.conf?raw';

const ROOT = { uid: 0, gid: 0, groups: [0] };

describe('apt: errors and prompts', () => {
  it('non-root apt install fails with the dpkg lock errors (exit 100)', async () => {
    const { run } = await lab({ user: 'deploy' });
    const r = await run('apt install nginx');
    expect(r.exit).toBe(100);
    expect(r.out).toContain('E: Could not open lock file /var/lib/dpkg/lock-frontend - open (13: Permission denied)');
    expect(r.out).toContain('E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), are you root?');
  });

  it('unknown package', async () => {
    const { run } = await lab();
    const r = await run('apt install nosuchpkg');
    expect(r.exit).toBe(100);
    expect(r.out).toContain('E: Unable to locate package nosuchpkg');
  });

  it('answering n aborts and installs nothing', async () => {
    const { run, m } = await lab();
    const r = await run('apt install nginx', ['n']);
    expect(r.out).toContain('Do you want to continue? [Y/n] ');
    expect(r.out).toContain('Abort.');
    expect(r.exit).toBe(1);
    expect(m.s.packages.nginx).toBeUndefined();
    expect(m.fs.exists('/etc/nginx/nginx.conf')).toBe(false);
  });

  it('Enter at the prompt means yes', async () => {
    const { run, m } = await lab();
    const r = await run('apt install nginx', ['']);
    expect(r.exit).toBe(0);
    expect(m.s.packages.nginx).toBeDefined();
  });

  it('Ctrl+C during the install leaves the machine unchanged (exit 130)', async () => {
    const { run, m } = await lab();
    const r = await run('apt install -y nginx', [], { ctrlCAfterYields: 3 });
    expect(r.exit).toBe(130);
    expect(m.s.packages.nginx).toBeUndefined();
    expect(m.s.services.nginx).toBeUndefined();
  });

  it('invalid operation and unknown option', async () => {
    const { run } = await lab();
    expect((await run('apt frobnicate')).out).toContain('E: Invalid operation frobnicate');
    const r = await run('apt install -z nginx');
    expect(r.exit).toBe(100);
    expect(r.out).toContain("E: Command line option 'z' [from -z] is not understood in combination with the other options.");
  });

  it('python has no installation candidate', async () => {
    const { run } = await lab();
    const r = await run('apt install python');
    expect(r.out).toContain("E: Package 'python' has no installation candidate");
  });
});

describe('apt install nginx', () => {
  it('prints the noble transcript', async () => {
    const { run } = await lab();
    const r = await run('apt install -y nginx');
    expect(r.exit).toBe(0);
    const lines = r.out.split('\n');
    expect(lines.slice(0, 3)).toEqual(['Reading package lists... Done', 'Building dependency tree... Done', 'Reading state information... Done']);
    expect(r.out).toContain('The following additional packages will be installed:\n  nginx-common\n');
    expect(r.out).toContain('Suggested packages:\n  fcgiwrap nginx-doc\n');
    expect(r.out).toContain('The following NEW packages will be installed:\n  nginx nginx-common\n');
    expect(r.out).toContain('0 upgraded, 2 newly installed, 0 to remove and 37 not upgraded.');
    expect(r.out).toContain('Need to get 552 kB of archives.');
    expect(r.out).toContain('After this operation, 1,596 kB of additional disk space will be used.');
    expect(r.out).toContain('Get:1 http://archive.ubuntu.com/ubuntu noble-updates/main amd64 nginx-common all 1.24.0-2ubuntu7.1 [43.4 kB]');
    expect(r.out).toContain('Get:2 http://archive.ubuntu.com/ubuntu noble-updates/main amd64 nginx amd64 1.24.0-2ubuntu7.1 [509 kB]');
    expect(r.out).toContain('Fetched 552 kB in 1s (552 kB/s)');
    expect(r.out).toContain('Selecting previously unselected package nginx-common.\n(Reading database ... 74235 files and directories currently installed.)\nPreparing to unpack .../nginx-common_1.24.0-2ubuntu7.1_all.deb ...\nUnpacking nginx-common (1.24.0-2ubuntu7.1) ...');
    expect(r.out).toContain('Setting up nginx-common (1.24.0-2ubuntu7.1) ...');
    expect(r.out).toContain('Setting up nginx (1.24.0-2ubuntu7.1) ...\nCreated symlink /etc/systemd/system/multi-user.target.wants/nginx.service → /usr/lib/systemd/system/nginx.service.');
    expect(r.out).toContain('Processing triggers for man-db (2.12.0-4build2) ...');
    for (const l of ['Scanning processes...', 'Scanning linux images...', 'Running kernel seems to be up-to-date.', 'No services need to be restarted.', 'No containers need to be restarted.',
      'No user sessions are running outdated binaries.', 'No VM guests are running outdated hypervisor (qemu) binaries on this host.']) expect(r.out).toContain(l);
    expect(r.out.indexOf('Setting up nginx-common')).toBeLessThan(r.out.indexOf('Setting up nginx ('));
    expect(r.out).not.toContain('Do you want to continue');
    expect(r.out).not.toContain('WARNING');
  });

  it('sets up state, files and the command', async () => {
    const { run, m } = await lab();
    await run('apt install -y nginx');
    expect(m.s.packages.nginx).toBe('1.24.0-2ubuntu7.1');
    expect(m.s.packages['nginx-common']).toBe('1.24.0-2ubuntu7.1');
    expect(m.fs.readFile('/etc/nginx/nginx.conf', ROOT)).toBe(nginxConfSeed);
    expect(m.fs.lstat('/etc/nginx/sites-enabled/default').kind).toBe('link');
    expect(m.fs.readlink('/etc/nginx/sites-enabled/default')).toBe('/etc/nginx/sites-available/default');
    expect(m.fs.readFile('/etc/nginx/sites-available/default', ROOT)).toContain('listen 80 default_server;');
    expect(m.fs.readFile('/var/www/html/index.nginx-debian.html', ROOT)).toContain('<title>Welcome to nginx!</title>');
    expect(m.fs.exists('/var/log/nginx/access.log')).toBe(true);
    expect(m.fs.exists('/var/log/nginx/error.log')).toBe(true);
    expect(m.fs.exists('/etc/nginx/conf.d')).toBe(true);
    expect(m.fs.exists('/etc/nginx/modules-enabled')).toBe(true);
    expect(m.fs.exists('/etc/nginx/snippets/fastcgi-php.conf')).toBe(true);
    expect(m.s.services.nginx.active).toBe(true);
    expect(m.s.services.nginx.enabled).toBe(true);
    expect((await run('which nginx')).out).toBe('/usr/sbin/nginx\n');
    expect(m.fs.lstat('/usr/sbin/nginx')).toMatchObject({ mode: 0o755, uid: 0, gid: 0 });
    expect((await run('ls -l /var/log/nginx/error.log')).out).toContain('www-data adm');
  });

  it('nginx.conf is the stock 24.04 file', () => {
    expect(nginxConfSeed.startsWith('user www-data;\nworker_processes auto;\npid /run/nginx.pid;\nerror_log /var/log/nginx/error.log;\ninclude /etc/nginx/modules-enabled/*.conf;\n')).toBe(true);
    expect(nginxConfSeed).toContain('\tinclude /etc/nginx/sites-enabled/*;');
    expect(nginxConfSeed).toContain('#mail {');
  });

  it('the command is gated before the install, with the 24.04 hint', async () => {
    const { run } = await lab();
    const r = await run('nginx -v');
    expect(r.exit).toBe(127);
    const V = '# version 1.24.0-2ubuntu7.1';
    expect(r.out).toBe(`Command 'nginx' not found, but can be installed with:\n\napt install nginx-core    ${V}, or\napt install nginx-extras  ${V}, or\napt install nginx-full    ${V}, or\napt install nginx-light   ${V}\n\n`);
    const u = await lab({ user: 'deploy' });
    expect((await u.run('nginx')).out).toContain("Command 'nginx' not found, but can be installed with:\n\nsudo apt install nginx-core    # version 1.24.0-2ubuntu7.1, or\nsudo apt install nginx-extras  # version");
  });

  it('installing again says already the newest version', async () => {
    const { run } = await lab();
    await run('apt install -y nginx');
    const r = await run('apt install nginx');
    expect(r.out).toContain('nginx is already the newest version (1.24.0-2ubuntu7.1).');
    expect(r.out).toContain('0 upgraded, 0 newly installed, 0 to remove and 37 not upgraded.');
    expect(r.out).not.toContain('Do you want to continue');
  });

  it('preinstalled packages report as already installed', async () => {
    const { run } = await lab();
    const r = await run('apt install curl');
    expect(r.out).toContain('curl is already the newest version (8.5.0-2ubuntu10.6).');
    expect(r.out).toContain('0 upgraded, 0 newly installed, 0 to remove and 37 not upgraded.');
  });

  it('nginx-core pulls nginx in', async () => {
    const { run, m } = await lab();
    await run('apt-get install -y nginx-core');
    expect(m.s.packages.nginx).toBeDefined();
    expect(m.s.packages['nginx-core']).toBeDefined();
  });

  it('the install hook can react to a package (and add output)', async () => {
    const { run } = await lab();
    const seen: string[] = [];
    onPackageInstalled((_m, name) => { seen.push(name); if (name === 'htop') return 'hook says hi'; });
    const r = await run('apt install -y htop');
    expect(seen).toContain('htop');
    expect(r.out).toContain('hook says hi');
  });
});

describe('apt vs apt-get output', () => {
  it('apt warns when stdout is not a terminal; apt-get never does', async () => {
    const { run } = await lab();
    const a = await run('apt list --installed | head -n 2');
    expect(a.out).toContain('WARNING: apt does not have a stable CLI interface. Use with caution in scripts.');
    const direct = await run('apt list --installed');
    expect(direct.out).not.toContain('WARNING');
    const g = await run('apt-get install -y curl | cat');
    expect(g.out).not.toContain('WARNING');
  });

  it('apt-get update has no upgradable summary', async () => {
    const { run } = await lab();
    const r = await run('apt-get update');
    expect(r.out).not.toContain('can be upgraded');
    expect(r.out).toContain('Reading package lists... Done');
  });

  it('-qq prints nothing on success', async () => {
    const { run, m } = await lab();
    const r = await run('apt-get -qq install -y tree');
    expect(r.out).toBe('');
    expect(m.s.packages.tree).toBeDefined();
  });
});

describe('apt update / upgrade', () => {
  it('update lists the four noble suites and counts 37 upgrades', async () => {
    const { run, m } = await lab();
    const r = await run('apt update');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('Hit:1 http://archive.ubuntu.com/ubuntu noble InRelease');
    expect(r.out).toMatch(/Get:2 http:\/\/archive\.ubuntu\.com\/ubuntu noble-updates InRelease \[126 kB\]/);
    expect(r.out).toContain('noble-backports InRelease');
    expect(r.out).toContain('http://security.ubuntu.com/ubuntu noble-security InRelease');
    expect(r.out).toContain("37 packages can be upgraded. Run 'apt list --upgradable' to see them.");
    expect(r.out).toMatch(/Fetched [\d.,]+ [kM]B in \ds \(/);
    expect(m.s.aptUpdatedAt).not.toBeNull();
  });

  it('a second update only has Hit lines', async () => {
    const { run } = await lab();
    await run('apt update');
    const r = await run('apt update');
    expect(r.out).not.toContain('Get:');
    expect(r.out).toContain('Hit:4 http://security.ubuntu.com/ubuntu noble-security InRelease');
  });

  it('apt list --upgradable lists 37 packages', async () => {
    const { run } = await lab();
    const r = await run('apt list --upgradable');
    const lines = r.out.trim().split('\n');
    expect(lines[0]).toBe('Listing... Done');
    expect(lines.length).toBe(38);
    expect(lines[1]).toMatch(/^[a-z0-9.+-]+\/noble-(updates|security) \S+ (amd64|all) \[upgradable from: \S+\]$/);
    expect(upgradeList((await lab()).m)).toHaveLength(37);
  });

  it('upgrade -y upgrades everything, then update says all up to date', async () => {
    const { run, m } = await lab();
    await run('apt update');
    const r = await run('apt upgrade -y');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('Calculating upgrade... Done');
    expect(r.out).toContain('The following packages will be upgraded:');
    expect(r.out).toContain('37 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.');
    expect(r.out).toMatch(/Unpacking libc-bin \(2\.39-0ubuntu8\.4\) over \(2\.39-0ubuntu8\.3\) \.\.\./);
    expect(m.s.upgraded).toBe(true);
    expect(m.s.packages['libc-bin']).toBe('2.39-0ubuntu8.4');
    const u = await run('apt update');
    expect(u.out).toContain('All packages are up to date.');
    expect((await run('apt list --upgradable')).out).toBe('Listing... Done\n');
    const again = await run('apt upgrade -y');
    expect(again.out).toContain('0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.');
  });

  it('upgrade asks before doing anything, and aborts on n', async () => {
    const { run, m } = await lab();
    const r = await run('apt upgrade', ['n']);
    expect(r.out).toContain('Do you want to continue? [Y/n] ');
    expect(r.out).toContain('Abort.');
    expect(m.s.upgraded).toBe(false);
  });

  it('install works before any apt update, and the 37 count drops after upgrade', async () => {
    const { run } = await lab();
    expect((await run('apt install -y tree')).exit).toBe(0);
    await run('apt upgrade -y');
    expect((await run('apt install -y zip')).out).toContain('0 upgraded, 1 newly installed, 0 to remove and 0 not upgraded.');
  });
});

describe('remove, purge, autoremove', () => {
  it('remove keeps config and the automatic dependency; autoremove clears it', async () => {
    const { run, m } = await lab();
    await run('apt install -y nginx');
    const r = await run('apt remove -y nginx');
    expect(r.out).toContain('The following packages were automatically installed and are no longer required:\n  nginx-common\nUse \'apt autoremove\' to remove it.');
    expect(r.out).toContain('The following packages will be REMOVED:\n  nginx\n');
    expect(r.out).toContain('0 upgraded, 0 newly installed, 1 to remove and 37 not upgraded.');
    expect(r.out).toContain('After this operation, 1,032 kB disk space will be freed.');
    expect(r.out).toContain('Removing nginx (1.24.0-2ubuntu7.1) ...');
    expect(m.s.packages.nginx).toBeUndefined();
    expect(m.s.services.nginx).toBeUndefined();
    expect(m.fs.exists('/usr/sbin/nginx')).toBe(false);
    expect(m.fs.exists('/etc/nginx/nginx.conf')).toBe(true);
    expect((await run('which nginx')).exit).toBe(1);
    const a = await run('apt autoremove -y');
    expect(a.out).toContain('The following packages will be REMOVED:\n  nginx-common\n');
    expect(m.s.packages['nginx-common']).toBeUndefined();
  });

  it('purge removes the configuration too', async () => {
    const { run, m } = await lab();
    await run('apt install -y nginx');
    await run('echo hi > /etc/nginx/conf.d/mine.conf');
    const r = await run('apt purge -y nginx nginx-common');
    expect(r.out).toContain('The following packages will be REMOVED:\n  nginx* nginx-common*\n');
    expect(r.out).toContain('Purging configuration files for nginx');
    expect(m.fs.exists('/etc/nginx/nginx.conf')).toBe(false);
    expect(m.fs.exists('/etc/nginx/mime.types')).toBe(false);
    expect(m.fs.exists('/etc/nginx/conf.d/mine.conf')).toBe(true); // the student's own file stays
  });

  it('removing nginx-common takes nginx with it', async () => {
    const { run, m } = await lab();
    await run('apt install -y nginx');
    const r = await run('apt remove -y nginx-common');
    expect(r.out).toContain('The following packages will be REMOVED:\n  nginx nginx-common\n');
    expect(m.s.packages.nginx).toBeUndefined();
  });

  it('not installed and essential packages', async () => {
    const { run } = await lab();
    expect((await run('apt remove -y nginx')).out).toContain("Package 'nginx' is not installed, so not removed");
    const e = await run('apt remove -y coreutils');
    expect(e.exit).toBe(100);
    expect(e.out).toContain('E: Removing essential system-critical packages is not permitted. This might break the system.');
    expect((await run('apt remove -y nosuchpkg')).out).toContain('E: Unable to locate package nosuchpkg');
  });

  it('autoremove with nothing to do', async () => {
    const { run } = await lab();
    expect((await run('apt autoremove')).out).toContain('0 upgraded, 0 newly installed, 0 to remove and 37 not upgraded.');
  });
});

describe('catalog packages', () => {
  it('git needs git-man and liberror-perl', async () => {
    const { run, m } = await lab();
    const r = await run('apt install -y git');
    expect(r.out).toContain('The following NEW packages will be installed:\n  git git-man liberror-perl\n');
    expect(m.s.packages.git).toBe('1:2.43.0-1ubuntu7.1');
    expect(r.out).toContain('Preparing to unpack .../git_1%3a2.43.0-1ubuntu7.1_amd64.deb ...');
    expect((await run('which git')).out).toBe('/usr/bin/git\n');
  });

  it('postgresql creates the postgres user, the 16/main cluster and the service', async () => {
    const { run, m } = await lab();
    const r = await run('apt install -y postgresql');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('Creating new PostgreSQL cluster 16/main ...');
    expect(r.out).toContain('Created symlink /etc/systemd/system/multi-user.target.wants/postgresql.service → /usr/lib/systemd/system/postgresql.service.');
    expect((await run('getent passwd postgres')).out).toMatch(/^postgres:x:\d+:\d+:PostgreSQL administrator,,,:\/var\/lib\/postgresql:\/bin\/bash\n$/);
    expect(m.s.services.postgresql).toMatchObject({ active: true, enabled: true });
    expect(m.fs.exists('/etc/postgresql/16/main/pg_hba.conf')).toBe(true);
    expect(m.fs.exists('/var/lib/postgresql/16/main')).toBe(true);
    expect((await run('which psql')).out).toBe('/usr/bin/psql\n');
    expect((await run('getent group ssl-cert')).out).toContain('postgres');
  });

  it('mysql-server starts the mysql service and asks nothing', async () => {
    const { run, m } = await lab();
    const r = await run('apt install -y mysql-server');
    expect(r.out).toContain('Preconfiguring packages ...');
    expect(m.s.services.mysql).toMatchObject({ active: true, enabled: true });
    expect((await run('getent passwd mysql')).out).toContain('/bin/false');
    expect(m.fs.exists('/etc/mysql/mysql.conf.d/mysqld.cnf')).toBe(true);
  });

  it('docker.io creates the docker group and services', async () => {
    const { run, m } = await lab();
    const r = await run('apt install -y docker.io');
    expect(r.out).toMatch(/Adding group `docker' \(GID \d+\) \.\.\.\nDone\./);
    expect(m.s.services.docker).toMatchObject({ active: true, enabled: true });
    expect(m.s.services.containerd).toMatchObject({ active: true });
    expect((await run('getent group docker')).out).toMatch(/^docker:x:\d+:/);
    expect((await run('which docker')).out).toBe('/usr/bin/docker\n');
  });

  it('redis-server, fail2ban and certbot install their services', async () => {
    const { run, m } = await lab();
    await run('apt install -y redis-server fail2ban certbot');
    expect(m.s.services['redis-server']).toBeDefined();
    expect(m.s.services.fail2ban).toBeDefined();
    expect(m.s.services['certbot.timer']).toBeDefined();
    expect(m.fs.exists('/etc/fail2ban/jail.conf')).toBe(true);
    expect((await run('getent passwd redis')).out).toContain('/usr/sbin/nologin');
  });

  it('nodejs from Ubuntu has no npm; npm is its own package', async () => {
    const { run, m } = await lab();
    const r = await run('apt install -y nodejs');
    expect(m.s.packages.nodejs).toBe('18.19.1+dfsg-6ubuntu5');
    expect(r.out).toContain('libnode109');
    expect((await run('which node')).out).toBe('/usr/bin/node\n');
    const n = await run('npm -v');
    expect(n.exit).toBe(127);
    expect(n.out).toContain("Command 'npm' not found, but can be installed with:");
    await run('apt install -y npm');
    expect(m.s.packages.npm).toBe('9.2.0~ds1-2');
    expect((await run('which npm')).out).toBe('/usr/bin/npm\n');
  });

  it('python3-pip, htop, tree, unzip, zip, net-tools, dnsutils install', async () => {
    const { run, m } = await lab();
    const r = await run('apt install -y python3-pip htop tree unzip zip net-tools dnsutils');
    expect(r.exit).toBe(0);
    for (const p of ['python3-pip', 'htop', 'tree', 'unzip', 'zip', 'net-tools', 'dnsutils', 'bind9-dnsutils']) expect(m.s.packages[p]).toBeDefined();
    expect((await run('which dig')).out).toBe('/usr/bin/dig\n');
    expect((await run('which netstat')).out).toBe('/usr/bin/netstat\n');
    expect((await run('which pip3')).out).toBe('/usr/bin/pip3\n');
  });

  it('a package that nobody simulates yet says so instead of pretending', async () => {
    const { run } = await lab();
    await run('apt install -y fail2ban');
    const r = await run('fail2ban-client unban --all');
    expect(r.out).toContain('[lab]');
    expect(r.exit).toBe(1);
  });

  it('versions are noble versions', () => {
    expect(CATALOG.nginx.version).toBe('1.24.0-2ubuntu7.1');
    expect(CATALOG['redis-server'].version).toBe('5:7.0.15-1build2');
    expect(CATALOG.git.version).toMatch(/^1:2\.43\.0-1ubuntu7/);
  });
});

describe('NodeSource and get.docker.com', () => {
  it('applyNodesource switches nodejs to 22.x with npm bundled', async () => {
    const { run, m } = await lab();
    const out = applyNodesource(m, 22);
    expect(out).toContain('Repository configured successfully.');
    expect(m.fs.readFile('/etc/apt/sources.list.d/nodesource.sources', ROOT)).toContain('https://deb.nodesource.com/node_22.x');
    const r = await run('apt install -y nodejs');
    expect(r.out).toContain('https://deb.nodesource.com/node_22.x nodistro/main amd64 nodejs amd64 22.12.0-1nodesource1');
    expect(m.s.packages.nodejs).toBe('22.12.0-1nodesource1');
    expect((await run('which npm')).out).toBe('/usr/bin/npm\n');
    expect((await run('which node')).out).toBe('/usr/bin/node\n');
    expect(r.out).not.toContain('libnode109');
  });

  it('nodesource after an Ubuntu nodejs makes it upgradable; npm stays missing until the upgrade', async () => {
    const { run, m } = await lab();
    await run('apt install -y nodejs');
    applyNodesource(m, 20);
    expect(upgradeList(m).some((u) => u.name === 'nodejs' && u.to.startsWith('20.'))).toBe(true);
    expect((await run('which npm')).exit).toBe(1);
    await run('apt install -y nodejs');
    expect(m.s.packages.nodejs).toMatch(/^20\..*nodesource1$/);
    expect((await run('which npm')).out).toBe('/usr/bin/npm\n');
  });

  it('the NodeSource upgrade replaces Ubuntu libnode109, npm and node-* (REMOVED list)', async () => {
    const { run, m } = await lab();
    await run('apt install -y nodejs npm');
    applyNodesource(m, 22);
    const r = await run('apt install -y nodejs');
    expect(r.out).toMatch(/Get:1 https:\/\/deb\.nodesource\.com\/node_22\.x nodistro\/main amd64 nodejs amd64 22\.12\.0-1nodesource1 \[[\d.]+ MB\]/);
    const removed = /The following packages will be REMOVED:\n((?:  .*\n)+)/.exec(r.out)?.[1] ?? '';
    for (const n of ['libnode109', 'node-gyp', 'node-lodash', 'npm']) expect(removed).toContain(n);
    expect(r.out).toMatch(/1 upgraded, 0 newly installed, \d+ to remove and 37 not upgraded\./);
    for (const n of ['libnode109', 'npm', 'node-gyp']) expect(m.s.packages[n]).toBeUndefined();
    expect(m.s.packages.nodejs).toBe('22.12.0-1nodesource1');
    expect((await run('which npm')).out).toBe('/usr/bin/npm\n');
  });

  it('applyGetDocker installs the docker-ce family', async () => {
    const { run, m } = await lab();
    const out = applyGetDocker(m);
    expect(out).toContain('# Executing docker install script');
    expect(out).toContain('Server: Docker Engine - Community');
    for (const p of ['docker-ce', 'docker-ce-cli', 'containerd.io', 'docker-compose-plugin', 'docker-buildx-plugin']) expect(m.s.packages[p]).toBeDefined();
    expect(m.s.services.docker).toMatchObject({ active: true, enabled: true });
    expect(m.fs.exists('/etc/apt/sources.list.d/docker.list')).toBe(true);
    expect((await run('which docker')).out).toBe('/usr/bin/docker\n');
    expect((await run('getent group docker')).out).toMatch(/^docker:/);
  });

  it('docker-ce is not installable before the repo exists', async () => {
    const { run } = await lab();
    expect((await run('apt install -y docker-ce')).out).toContain('E: Unable to locate package docker-ce');
  });
});

describe('dpkg and friends', () => {
  it('dpkg -l lists installed packages in the real table layout', async () => {
    const { run } = await lab();
    await run('apt install -y nginx');
    const r = await run('dpkg -l nginx');
    const lines = r.out.split('\n');
    expect(lines[0]).toBe('Desired=Unknown/Install/Remove/Purge/Hold');
    expect(lines[3]).toMatch(/^\|\|\/ Name +Version +Architecture Description$/);
    expect(lines[4]).toMatch(/^\+\+\+-=+-=+-=+-=+$/);
    expect(lines[5]).toMatch(/^ii  nginx +1\.24\.0-2ubuntu7\.1 +amd64 +small, powerful, scalable web\/proxy/);
    expect((await run('COLUMNS=200 dpkg -l nginx')).out).toMatch(/amd64 +small, powerful, scalable web\/proxy server\n$/);
  });

  it('dpkg -l shows preinstalled packages and complains about missing ones', async () => {
    const { run } = await lab();
    expect((await run('dpkg -l curl')).out).toMatch(/\nii  curl +8\.5\.0-2ubuntu10\.6 +amd64 /);
    const r = await run('dpkg -l nginx');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('dpkg-query: no packages found matching nginx');
  });

  it('dpkg -s, dpkg -L and apt list --installed', async () => {
    const { run } = await lab();
    await run('apt install -y nginx');
    const s = await run('dpkg -s nginx');
    expect(s.out).toContain('Package: nginx\nStatus: install ok installed');
    expect(s.out).toContain('Version: 1.24.0-2ubuntu7.1');
    expect((await run('dpkg -s nope')).exit).toBe(1);
    expect((await run('dpkg -L nginx-common')).out).toContain('/etc/nginx/nginx.conf');
    const l = await run('apt list --installed nginx*');
    expect(l.out).toContain('nginx/noble-updates,now 1.24.0-2ubuntu7.1 amd64 [installed]');
    expect(l.out).toContain('nginx-common/noble-updates,now 1.24.0-2ubuntu7.1 all [installed,automatic]');
    expect((await run('dpkg -l | grep -c ^ii')).out.trim()).toMatch(/^\d+$/);
  });

  it('snap prints a lab note', async () => {
    const { run } = await lab();
    const r = await run('snap install foo');
    expect(r.out).toContain('[lab] ');
  });
});

describe('search, show, policy', () => {
  it('apt search', async () => {
    const { run } = await lab();
    const r = await run('apt search nginx');
    expect(r.out).toContain('Sorting... Done\nFull Text Search... Done\n');
    expect(r.out).toContain('nginx/noble-updates 1.24.0-2ubuntu7.1 amd64\n  small, powerful, scalable web/proxy server\n\n');
  });

  it('apt show', async () => {
    const { run } = await lab();
    const r = await run('apt show nginx');
    expect(r.out).toContain('Package: nginx\nVersion: 1.24.0-2ubuntu7.1\n');
    expect(r.out).toContain('Depends: nginx-common');
    expect(r.out).toContain('Description: small, powerful, scalable web/proxy server');
    const bad = await run('apt show nosuchpkg');
    expect(bad.exit).toBe(100);
    expect(bad.out).toContain('E: No packages found');
  });

  it('apt policy', async () => {
    const { run } = await lab();
    await run('apt install -y nginx');
    const r = await run('apt policy nginx');
    expect(r.out).toContain('nginx:\n  Installed: 1.24.0-2ubuntu7.1\n  Candidate: 1.24.0-2ubuntu7.1\n  Version table:\n *** 1.24.0-2ubuntu7.1 500');
  });
});

describe('helpers and Machine API', () => {
  it('wrapList wraps at 80 columns with a two-space indent', () => {
    const words = Array.from({ length: 30 }, (_, i) => `package-name-${i}`);
    const lines = wrapList(words).trimEnd().split('\n');
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines) { expect(l.startsWith('  ')).toBe(true); expect(l.length).toBeLessThanOrEqual(80); }
  });

  it('humanSize follows apt', () => {
    expect(humanSize(43_400)).toBe('43.4 kB');
    expect(humanSize(552_000)).toBe('552 kB');
    expect(humanSize(1_596_000)).toBe('1,596 kB');
    expect(humanSize(39_000_000)).toBe('39.0 MB');
    expect(humanSize(3562)).toBe('3,562 B');
  });

  it('Machine.installPackage / removePackage work without output', async () => {
    const { m } = await lab();
    m.installPackage('nginx');
    expect(m.s.packages.nginx).toBeDefined();
    expect(m.s.services.nginx.active).toBe(true);
    m.removePackage('nginx-common', true);
    expect(m.s.packages.nginx).toBeUndefined();
    expect(m.s.packages.nginx).toBeUndefined();
    expect(m.fs.exists('/etc/nginx/nginx.conf')).toBe(false);
  });

  it('state survives serialize/load (packages, extended_states, files)', async () => {
    const { run, m } = await lab();
    await run('apt install -y nginx');
    const m2 = Machine.load(m.serialize());
    expect(m2.s.packages.nginx).toBe('1.24.0-2ubuntu7.1');
    expect(m2.fs.exists('/var/lib/apt/extended_states')).toBe(true);
    expect(m2.fs.readFile('/var/lib/apt/extended_states', ROOT)).toContain('Package: nginx-common');
  });
});

describe('fix round 1', () => {
  it('apt remove of a base package really removes it', async () => {
    const { run, m } = await lab();
    expect(m.fs.exists('/usr/bin/less')).toBe(true);
    const r = await run('apt remove -y less');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('Removing less (590-2ubuntu2) ...');
    expect(m.s.packages.less).toBeUndefined();
    expect(m.fs.exists('/usr/bin/less')).toBe(false);
    expect((await run('dpkg -l less')).exit).toBe(1);
    expect((await run('less /etc/hostname')).out).toContain("Command 'less' not found, but can be installed with:");
    expect((await run('apt install -y less')).exit).toBe(0);
    expect(m.fs.exists('/usr/bin/less')).toBe(true);
  });

  it('essential packages are refused like apt does', async () => {
    const { run, m } = await lab();
    for (const n of ['bash', 'coreutils', 'dpkg', 'grep', 'sed', 'tar', 'gzip', 'findutils', 'login', 'util-linux', 'debianutils', 'diffutils', 'hostname', 'ncurses-bin', 'libc-bin', 'dash']) {
      const r = await run(`apt remove -y ${n}`);
      expect(r.exit, n).toBe(100);
      expect(r.out).toContain('E: Removing essential system-critical packages is not permitted. This might break the system.');
      expect(m.s.packages[n]).toBeDefined();
    }
  });

  it('generated unit files and alias links go away on remove and purge', async () => {
    const { run, m } = await lab();
    await run('apt install -y postgresql redis-server docker.io');
    expect(m.fs.exists('/usr/lib/systemd/system/postgresql.service')).toBe(true);
    expect(m.fs.readlink('/etc/systemd/system/sockets.target.wants/docker.socket')).toBe('/usr/lib/systemd/system/docker.socket');
    expect(m.fs.readlink('/etc/systemd/system/redis.service')).toBe('/usr/lib/systemd/system/redis-server.service');
    expect(m.fs.exists('/usr/lib/systemd/system/docker.socket')).toBe(true);
    await run('apt purge -y postgresql');
    expect(m.fs.exists('/usr/lib/systemd/system/postgresql.service')).toBe(false);
    expect(m.fs.exists('/etc/systemd/system/multi-user.target.wants/postgresql.service')).toBe(false);
    await run('apt remove -y redis-server docker.io');
    expect(m.fs.exists('/usr/lib/systemd/system/redis-server.service')).toBe(false);
    expect(m.fs.exists('/etc/systemd/system/redis.service')).toBe(false);
    expect(m.fs.exists('/usr/lib/systemd/system/docker.service')).toBe(false);
    expect(m.fs.exists('/usr/lib/systemd/system/docker.socket')).toBe(false);
    expect(m.fs.exists('/etc/systemd/system/sockets.target.wants/docker.socket')).toBe(false);
  });

  it('non-root apt update prints the real 24.04 lists-lock block (W first, then E)', async () => {
    const { run } = await lab({ user: 'deploy' });
    const r = await run('apt update');
    expect(r.exit).toBe(100);
    expect(r.out).toContain(`W: Problem unlinking the file /var/cache/apt/pkgcache.bin - RemoveCaches (13: Permission denied)
W: Problem unlinking the file /var/cache/apt/srcpkgcache.bin - RemoveCaches (13: Permission denied)
E: Could not open lock file /var/lib/apt/lists/lock - open (13: Permission denied)
E: Unable to lock directory /var/lib/apt/lists/
`);
    expect(r.out.indexOf('W: Problem')).toBeLessThan(r.out.indexOf('E: Could not open'));
    for (const c of ['install tree', 'remove less', 'upgrade']) {
      const x = await run(`apt ${c}`);
      expect(x.exit).toBe(100);
      expect(x.out).toContain('E: Could not open lock file /var/lib/dpkg/lock-frontend - open (13: Permission denied)');
    }
  });

  it('nginx-common ships the ufw profiles and /etc/default, init script, charset maps', async () => {
    const { run, m } = await lab();
    const r = await run('apt install -y nginx');
    const prof = m.fs.readFile('/etc/ufw/applications.d/nginx', ROOT);
    expect(prof).toContain('[Nginx HTTP]\ntitle=Web Server\ndescription=Small, but very powerful and efficient web server\nports=80/tcp\n');
    expect(prof).toContain('[Nginx HTTPS]');
    expect(prof).toContain('ports=443/tcp');
    expect(prof).toContain('[Nginx Full]\ntitle=Web Server (HTTP,HTTPS)');
    expect(prof).toContain('ports=80,443/tcp');
    for (const f of ['/etc/default/nginx', '/etc/init.d/nginx', '/etc/nginx/koi-utf', '/etc/nginx/koi-win', '/etc/nginx/win-utf']) expect(m.fs.exists(f), f).toBe(true);
    expect(m.fs.stat('/etc/init.d/nginx').mode & 0o111).toBeTruthy();
    expect(r.out).toContain('Processing triggers for ufw (0.36.2-6) ...');
    expect(r.out.indexOf('Processing triggers for ufw')).toBeLessThan(r.out.indexOf('Processing triggers for man-db'));
  });

  it('a fresh machine has the OpenSSH ufw profile', async () => {
    const { m } = await lab();
    expect(m.fs.readFile('/etc/ufw/applications.d/openssh-server', ROOT)).toBe('[OpenSSH]\ntitle=Secure shell server, an rshd replacement\ndescription=OpenSSH is a free implementation of the Secure Shell protocol.\nports=22/tcp\n');
  });

  it('.deb arguments are reported with the raw argument', async () => {
    const { run } = await lab();
    expect((await run('apt install ./x.deb')).out).toContain('E: Unsupported file ./x.deb given on commandline');
    const r = await run('apt install /tmp/x.deb');
    expect(r.exit).toBe(100);
    expect(r.out).toContain('E: Unsupported file /tmp/x.deb given on commandline');
  });

  it('non-terminal output has progress lines without Done', async () => {
    const { run } = await lab();
    const r = await run('apt-get install -y tree | cat');
    expect(r.out).toContain('Reading package lists...\nBuilding dependency tree...\nReading state information...\n');
    expect(r.out).not.toContain('... Done');
    const t = await run('apt-get install -y zip');
    expect(t.out).toContain('Reading package lists... Done');
  });
});

describe('apt: php and python packages', () => {
  it('apt install -y python3-pip python3-venv works, then pip and venv do', async () => {
    const { run, m } = await lab();
    const r = await run('apt install -y python3-pip python3-venv');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('Setting up python3.12-venv (');
    expect(m.s.packages['python3-venv']).toBe('3.12.3-0ubuntu2');
    expect((await run('pip3 --version')).out).toBe('pip 24.0 from /usr/lib/python3/dist-packages/pip (python 3.12)\n');
    expect((await run('python3 -m venv venv')).exit).toBe(0);
    expect(m.fs.exists('/root/venv/bin/activate')).toBe(true);
  });
  it('python3.12-venv alone is enough for venv', async () => {
    const { run } = await lab();
    expect((await run('apt install -y python3.12-venv')).exit).toBe(0);
    expect((await run('python3 -m venv venv')).exit).toBe(0);
  });
  it('apt install php gives PHP 8.3 with php-fpm (and a note about apache2)', async () => {
    const { run, m } = await lab();
    const r = await run('apt install -y php');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('apache2');
    expect(m.s.packages['php8.3-fpm']).toBeDefined();
    const v = await run('php --version');
    expect(v.exit).toBe(0);
    expect(v.out).toMatch(/^PHP 8\.3\.6 \(cli\) \(built: .*\) \(NTS\)\nCopyright \(c\) The PHP Group\nZend Engine v4\.3\.6, Copyright \(c\) Zend Technologies\n    with Zend OPcache v8\.3\.6, Copyright \(c\), by Zend Technologies\n$/);
    expect((await run('php -v')).out).toBe(v.out);
    expect((await run('php-fpm8.3 -v')).out).toMatch(/^PHP 8\.3\.6 \(fpm-fcgi\)/);
    expect((await run('systemctl is-active php8.3-fpm')).out).toBe('active\n');
    expect(m.fs.exists('/etc/php/8.3/fpm/pool.d/www.conf')).toBe(true);
  });
  it('php-fpm and php-cli install on their own', async () => {
    const { run, m } = await lab();
    expect((await run('apt install -y php-cli')).exit).toBe(0);
    expect(m.s.packages['php8.3-cli']).toBeDefined();
    expect(m.s.packages['php8.3-fpm']).toBeUndefined();
    expect((await run('php -v')).exit).toBe(0);
    expect((await run('apt install -y php-fpm')).exit).toBe(0);
    expect(m.s.packages['php8.3-fpm']).toBeDefined();
  });
  it('php running a file is a lab note', async () => {
    const { run, m } = await lab();
    m.installPackage('php-cli');
    m.fs.writeFile('/root/i.php', '<?php echo "hi";', ROOT);
    const r = await run('php i.php');
    expect(r.out).toContain('[lab]');
    expect((await run('php nope.php')).out).toBe('Could not open input file: nope.php\n');
  });
});
