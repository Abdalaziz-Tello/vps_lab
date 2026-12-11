import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import type { Machine } from '../../src/lab/core/machine';
import { detectPort } from '../../src/lab/commands/node';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const SERVER = "const express = require('express');\nconst app = express();\napp.get('/', (req, res) => res.send('hi'));\napp.listen(3000, () => console.log('up'));\n";
const PKG = JSON.stringify({ name: 'demo', version: '1.0.0', main: 'server.js', scripts: { start: 'node server.js', build: 'vite build' }, dependencies: { express: '^4.19.2' }, devDependencies: { vite: '^5.0.0' } }, null, 2);

async function withApp(o: { user?: string; pkg?: string } = {}) {
  const l = await lab(o);
  l.m.installPackage('nodejs');
  l.m.installPackage('npm');
  l.m.fs.mkdir('/srv/app', ROOT, { parents: true });
  l.m.fs.writeFile('/srv/app/server.js', SERVER, ROOT);
  l.m.fs.writeFile('/srv/app/package.json', o.pkg ?? PKG, ROOT);
  await l.run('cd /srv/app');
  return l;
}
async function withPm2() {
  const l = await withApp();
  await l.run('npm install');
  await l.run('npm install -g pm2');
  return l;
}
function onlySite(m: Machine, text: string): void {
  m.fs.unlink('/etc/nginx/sites-enabled/default', ROOT);
  m.fs.writeFile('/etc/nginx/sites-available/app', text, ROOT);
  m.fs.symlink('/etc/nginx/sites-available/app', '/etc/nginx/sites-enabled/app', ROOT);
}

describe('node and npm', () => {
  it('node -v / npm -v from Ubuntu apt', async () => {
    const { run } = await withApp();
    expect((await run('node -v')).out).toBe('v18.19.1\n');
    expect((await run('npm -v')).out).toBe('9.2.0\n');
  });
  it('node -v is v22 after the NodeSource script', async () => {
    const { run, m } = await lab();
    await run('curl -fsSL https://deb.nodesource.com/setup_22.x | bash -');
    await run('apt-get install -y nodejs');
    expect((await run('node -v')).out).toMatch(/^v22\.\d+\.\d+\n$/);
    expect(m.s.packages.nodejs).toMatch(/nodesource/);
  });
  it('node with a missing file gives the real error', async () => {
    const { run } = await withApp();
    const r = await run('node nosuch.js');
    expect(r.exit).toBe(1);
    expect(r.out).toContain("Error: Cannot find module '/srv/app/nosuch.js'");
    expect(r.out).toContain("code: 'MODULE_NOT_FOUND'");
  });
  it('node server.js without npm install: Cannot find module express', async () => {
    const { run } = await withApp();
    const r = await run('node server.js');
    expect(r.exit).toBe(1);
    expect(r.out).toContain("Error: Cannot find module 'express'\nRequire stack:\n- /srv/app/server.js");
  });
  it('node server.js holds with the port listening until Ctrl+C', async () => {
    const { run, m } = await withApp();
    await run('npm install');
    const r = await run('node server.js', [], { ctrlCAfterYields: 3 });
    expect(r.out).toContain('[lab] the app would now run in the foreground; press Ctrl+C to stop');
    expect(r.exit).toBe(130);
    expect(m.s.listeners.some((l) => l.port === 3000)).toBe(false);
  });
  it('npm install without package.json', async () => {
    const { run, m } = await withApp();
    m.fs.unlink('/srv/app/package.json', ROOT);
    const r = await run('npm install');
    expect(r.exit).toBe(254);
    expect(r.out).toContain('npm ERR! code ENOENT');
    expect(r.out).toContain("npm ERR! enoent ENOENT: no such file or directory, open '/srv/app/package.json'");
    expect(r.out).not.toContain('Could not read package.json');
    expect(r.out).toMatch(/\nnpm ERR! A complete log of this run can be found in:\nnpm ERR!     \/root\/\.npm\/_logs\/.*-debug-0\.log\n$/);
  });
  it('npm install creates node_modules per dependency', async () => {
    const { run, m } = await withApp();
    const r = await run('npm install');
    expect(r.exit).toBe(0);
    expect(r.out).toMatch(/added \d+ packages, and audited \d+ packages in 3s/);
    expect(r.out).toContain('found 0 vulnerabilities');
    expect(m.fs.exists('/srv/app/node_modules/express/package.json')).toBe(true);
    expect(m.fs.exists('/srv/app/node_modules/vite')).toBe(true);
    const again = await run('npm install');
    expect(again.out).toMatch(/up to date, audited \d+ packages in 1s/);
    expect((await run('npm i')).exit).toBe(0);
  });
  it('npm ci without a lockfile', async () => {
    const { run } = await withApp();
    const r = await run('npm ci');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('npm ERR! The `npm ci` command can only install with an existing package-lock.json');
  });
  it('npm ci with a lockfile installs', async () => {
    const { run, m } = await withApp();
    m.fs.writeFile('/srv/app/package-lock.json', '{}', ROOT);
    const r = await run('npm ci');
    expect(r.exit).toBe(0);
    expect(m.fs.exists('/srv/app/node_modules/express')).toBe(true);
  });
  it('npm run with a missing script gives npm\'s Missing script error', async () => {
    const { run } = await withApp();
    const r = await run('npm run nosuch');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('npm ERR! Missing script: "nosuch"');
    expect(r.out).toContain('npm ERR! To see a list of scripts, run:');
  });
  it('npm run build makes dist/ for vite with the project index.html', async () => {
    const { run, m } = await withApp();
    m.fs.writeFile('/srv/app/index.html', '<h1>my app</h1>', ROOT);
    expect((await run('npm run build')).out).toContain('sh: 1: vite: not found');
    await run('npm install');
    const r = await run('npm run build');
    expect(r.exit).toBe(0);
    expect(m.fs.readFile('/srv/app/dist/index.html', ROOT)).toBe('<h1>my app</h1>');
  });
  it('build dirs by dependency: react-scripts, next', async () => {
    const a = await withApp({ pkg: JSON.stringify({ name: 'a', scripts: { build: 'react-scripts build' }, dependencies: { 'react-scripts': '5.0.1' } }) });
    await a.run('npm install');
    await a.run('npm run build');
    expect(a.m.fs.exists('/srv/app/build/index.html')).toBe(true);
    const b = await withApp({ pkg: JSON.stringify({ name: 'b', scripts: { build: 'next build' }, dependencies: { next: '14.0.0' } }) });
    await b.run('npm install');
    await b.run('npm run build');
    expect(b.m.fs.exists('/srv/app/.next')).toBe(true);
  });
  it('npm install -g needs root', async () => {
    const { run, m } = await withApp({ user: 'root' });
    const { addUser } = await import('../../src/lab/core/users');
    addUser(m.fs, { name: 'deploy', createHome: true, shell: '/bin/bash' });
    await run('su - deploy');
    const r = await run('npm install -g pm2');
    expect(r.exit).toBe(243);
    expect(r.out).toContain('npm ERR! code EACCES');
  });
  it('npx outside pm2/serve is a note', async () => {
    const { run } = await withApp();
    const r = await run('npx cowsay hi');
    expect(r.out).toContain('[lab] ');
    expect(r.exit).not.toBe(0);
  });
  it('a script tool installed in node_modules but not simulated (tsc) is a note, not 127', async () => {
    const pkg = JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { build: 'tsc && vite build' }, devDependencies: { typescript: '^5.4.0', vite: '^5.0.0' } });
    const { run, m } = await withApp({ pkg });
    const r = await run('npm install && npm run build');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('[lab] tsc is not simulated in this lab');
    expect(m.fs.exists('/srv/app/dist/index.html')).toBe(true);
  });
  it('a script tool that is not installed: sh: 1: <tool>: not found', async () => {
    const pkg = JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { build: 'tsc' } });
    const { run } = await withApp({ pkg });
    const r = await run('npm run build');
    expect(r.exit).toBe(127);
    expect(r.out).toContain('sh: 1: tsc: not found\n');
  });
  it('npm init -y writes a default package.json', async () => {
    const { run, m } = await withApp();
    m.fs.unlink('/srv/app/package.json', ROOT);
    const r = await run('npm init -y');
    expect(r.exit).toBe(0);
    expect(r.out).toContain('Wrote to /srv/app/package.json:');
    const pj = JSON.parse(m.fs.readFile('/srv/app/package.json', ROOT));
    expect(pj).toMatchObject({ name: 'app', version: '1.0.0', main: 'index.js', license: 'ISC' });
  });
});

describe('R25 and invalid input', () => {
  it('NodeSource npm 10 uses the `npm error` prefix', async () => {
    const { run } = await lab();
    await run('curl -fsSL https://deb.nodesource.com/setup_22.x | bash -');
    await run('apt-get install -y nodejs');
    await run('mkdir /srv && cd /srv');
    const r = await run('npm install');
    expect(r.out).toContain('npm error code ENOENT');
    expect(r.out).toContain('npm error enoent Could not read package.json');
    expect(r.out).toMatch(/npm error A complete log of this run can be found in: \/root\/\.npm\/_logs\/.*-debug-0\.log\n$/);
    expect(r.out).not.toContain('npm ERR!');
  });
  it('node with a nonexistent flag: bad option, exit 9; real flags get the note', async () => {
    const { run } = await withApp();
    expect(await run('node --foo')).toEqual({ out: 'node: bad option: --foo\n', exit: 9 });
    const r = await run('node --inspect server.js');
    expect(r.out).toContain('[lab] option --inspect is not simulated in this lab');
  });
  it('npm with an unknown command', async () => {
    const { run } = await withApp();
    const r = await run('npm foo');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('npm ERR! Unknown command: "foo"');
    expect(r.out).toContain('npm ERR! To see a list of supported npm commands, run:\nnpm ERR!   npm help');
  });
  it('pm2 start with an unsimulated option fails without starting; unknown pm2 command fails', async () => {
    const { run, m } = await withPm2();
    for (const o of ['-i max', '--watch', '--env production']) {
      const r = await run(`pm2 start server.js ${o}`);
      expect(r.exit).toBe(1);
      expect(r.out).toContain('is not simulated in this lab');
    }
    expect(m.s.pm2).toHaveLength(0);
    const u = await run('pm2 foo');
    expect(u.exit).toBe(1);
    expect(u.out).toContain('[PM2][ERROR] Command not found');
  });
});

describe('detectPort', () => {
  it('order: env, .env, source, framework default', async () => {
    const { m } = await withApp();
    expect(detectPort(m.fs, '/srv/app', { PORT: '4000' })).toBe(4000);
    expect(detectPort(m.fs, '/srv/app', {})).toBe(3000);
    m.fs.writeFile('/srv/app/.env', 'FOO=1\nPORT=5000\n', ROOT);
    expect(detectPort(m.fs, '/srv/app', {})).toBe(5000);
    m.fs.unlink('/srv/app/.env', ROOT);
    m.fs.writeFile('/srv/app/server.js', 'app.listen(process.env.PORT || 8080)', ROOT);
    expect(detectPort(m.fs, '/srv/app', {})).toBe(8080);
    m.fs.unlink('/srv/app/server.js', ROOT);
    m.fs.writeFile('/srv/app/package.json', JSON.stringify({ scripts: { start: 'next start' } }), ROOT);
    expect(detectPort(m.fs, '/srv/app', {})).toBe(3000);
    m.fs.writeFile('/srv/app/package.json', JSON.stringify({ scripts: { start: 'vite preview' } }), ROOT);
    expect(detectPort(m.fs, '/srv/app', {})).toBe(4173);
    m.fs.writeFile('/srv/app/package.json', JSON.stringify({ scripts: { start: 'echo hi' } }), ROOT);
    expect(detectPort(m.fs, '/srv/app', {})).toBeNull();
  });
});

describe('pm2', () => {
  it('needs npm install -g pm2 first', async () => {
    const { run } = await withApp();
    expect((await run('pm2 list')).out).toBe('pm2: command not found\n');
    const r = await run('npm install -g pm2');
    expect(r.exit).toBe(0);
    expect(r.out).toMatch(/added \d+ packages in/);
    expect((await run('pm2 -v')).out).toContain('5.4.2');
  });
  it('start, list, curl, nginx proxy, stop → 502', async () => {
    const { run, m } = await withPm2();
    const s = await run('pm2 start server.js --name api');
    expect(s.exit).toBe(0);
    expect(s.out).toContain('[PM2] Starting /srv/app/server.js in fork_mode (1 instance)');
    expect(s.out).toContain('│ api');
    expect(s.out).toContain('online');
    const c = await run('curl -s -o /dev/null -w "%{http_code}" localhost:3000');
    expect(c.out).toBe('200');
    expect((await run('curl -s localhost:3000')).out).toContain('Hello from api');
    m.installPackage('nginx');
    onlySite(m, 'server {\n    listen 80;\n    server_name _;\n    location / {\n        proxy_pass http://127.0.0.1:3000;\n    }\n}\n');
    await run('systemctl reload nginx');
    expect((await run('curl -s localhost')).out).toContain('Hello from api');
    const st = await run('pm2 stop api');
    expect(st.out).toContain('stopped');
    const r = await run('curl -s localhost');
    expect(r.out).toContain('502 Bad Gateway');
    await run('pm2 restart api');
    expect((await run('curl -s localhost')).out).toContain('Hello from api');
    expect((await run('pm2 ls')).out).toMatch(/│ 0\s+│ api\s+│ default\s+│ 1\.0\.0\s+│ fork\s+│ \d+\s+│ \w+\s+│ 1\s+│ online/);
  });
  it('start npm --name x -- start, ecosystem file', async () => {
    const { run, m } = await withPm2();
    const s = await run('pm2 start npm --name web -- start');
    expect(s.out).toContain('web');
    expect(m.s.pm2[0]).toMatchObject({ name: 'web', port: 3000, status: 'online' });
    m.fs.writeFile('/srv/app/other.js', "require('express')().listen(process.env.PORT || 3000);\n", ROOT);
    m.fs.writeFile('/srv/app/ecosystem.config.js', "module.exports = { apps: [{ name: 'eco', script: 'other.js', env: { PORT: 4000 } }] };\n", ROOT);
    await run('pm2 start ecosystem.config.js');
    expect(m.s.pm2.find((a) => a.name === 'eco')).toMatchObject({ port: 4000 });
  });
  it('start of a missing script and a port conflict', async () => {
    const { run } = await withPm2();
    const r = await run('pm2 start nosuch.js');
    expect(r.out).toContain('Script not found: /srv/app/nosuch.js');
    expect(r.exit).toBe(1);
    await run('pm2 start server.js --name a');
    await run('pm2 start server.js --name b');
    const c = await run('curl -s localhost:3000');
    expect(c.out).toContain('Hello from a');
    const l = await run('pm2 list');
    expect(l.out).toMatch(/│ b\s.*errored/);
  });
  it('stop/restart/delete by name, id, all; unknown', async () => {
    const { run, m } = await withPm2();
    await run('pm2 start server.js --name a');
    expect((await run('pm2 stop nope')).out).toContain('[PM2][ERROR] Process or Namespace nope not found');
    await run('pm2 stop all');
    expect(m.s.pm2[0].status).toBe('stopped');
    await run('pm2 restart 0');
    expect(m.s.pm2[0]).toMatchObject({ status: 'online', restarts: 1 });
    await run('pm2 delete a');
    expect(m.s.pm2).toHaveLength(0);
    expect((await run('pm2 list')).out).toContain('│ id │ name');
  });
  it('save, startup (root), resurrect', async () => {
    const { run, m } = await withPm2();
    await run('pm2 start server.js --name api');
    expect((await run('pm2 save')).out).toContain('[PM2] Saving current process list...');
    expect(m.fs.exists('/root/.pm2/dump.pm2')).toBe(true);
    const sd = await run('pm2 startup');
    expect(sd.out).toContain('Target path\n/etc/systemd/system/pm2-root.service');
    expect(m.s.services['pm2-root']).toMatchObject({ enabled: true, active: true });
    expect((await run('systemctl is-enabled pm2-root')).out).toBe('enabled\n');
    await run('pm2 delete all');
    const r = await run('pm2 resurrect');
    expect(r.out).toContain('[PM2] Resurrecting');
    expect(m.s.pm2[0]).toMatchObject({ name: 'api', status: 'online' });
  });
  it('startup as a normal user prints the sudo line; running it creates pm2-deploy', async () => {
    const { run, m } = await withPm2();
    const { addUser } = await import('../../src/lab/core/users');
    addUser(m.fs, { name: 'deploy', createHome: true, shell: '/bin/bash' });
    await run('su - deploy');
    const s = await run('pm2 startup');
    expect(s.out).toContain('[PM2] Init System found: systemd');
    const line = 'sudo env PATH=$PATH:/usr/bin /usr/local/lib/node_modules/pm2/bin/pm2 startup systemd -u deploy --hp /home/deploy';
    expect(s.out).toContain(line + '\n');
    await run('exit');
    const r = await run(line.replace(/^sudo /, ''));
    expect(r.out).toContain('/etc/systemd/system/pm2-deploy.service');
    expect(m.s.services['pm2-deploy']).toMatchObject({ enabled: true });
    expect(m.fs.readFile('/etc/systemd/system/pm2-deploy.service', ROOT)).toContain('User=deploy');
  });
  it('reboot drops the apps without startup', async () => {
    const { run, m } = await withPm2();
    await run('pm2 start server.js --name api');
    await run('pm2 save');
    await run('reboot');
    expect(m.s.pm2).toHaveLength(0);
    expect(m.s.listeners.some((l) => l.port === 3000)).toBe(false);
  });
  it('reboot brings the saved apps back with startup', async () => {
    const { run, m } = await withPm2();
    await run('pm2 start server.js --name api');
    await run('pm2 startup');
    await run('pm2 save');
    await run('reboot');
    expect(m.s.pm2[0]).toMatchObject({ name: 'api', status: 'online' });
    expect(m.s.listeners.some((l) => l.port === 3000)).toBe(true);
  });
  it('logs stream until Ctrl+C', async () => {
    const { run } = await withPm2();
    await run('pm2 start server.js --name api');
    const r = await run('pm2 logs', [], { ctrlCAfterYields: 2 });
    expect(r.out).toContain('[TAILING] Tailing last 15 lines for [all] processes');
    expect(r.exit).toBe(130);
  });
  it('pm2 apps show in ss and ps; a kill makes pm2 restart the app', async () => {
    const { run, m } = await withPm2();
    await run('pm2 start server.js --name api');
    expect((await run('ss -tlnp')).out).toContain(':3000');
    expect((await run('ps aux')).out).toContain('node /srv/app/server.js');
    await run('pkill -f server.js');
    expect((await run('curl -s localhost:3000')).out).toContain('Hello from api');
    expect(m.s.pm2[0].restarts).toBe(1);
  });
});
