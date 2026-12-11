import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';

const ROOT = { uid: 0, gid: 0, groups: [0] };
type L = Awaited<ReturnType<typeof lab>>;

const NODE_PKG = JSON.stringify({ name: 'demo', version: '1.0.0', main: 'server.js', scripts: { start: 'node server.js' }, dependencies: { express: '^4.19.2' } });
const SERVER = "const express = require('express');\nconst app = express();\napp.get('/', (req, res) => res.send('hi'));\napp.listen(3000, () => console.log('up'));\n";
const DOCKERFILE = 'FROM node:20-alpine\nWORKDIR /app\nCOPY package*.json ./\nRUN npm install\nCOPY . .\nEXPOSE 3000\nCMD ["node", "server.js"]\n';
const COMPOSE = `services:
  web:
    build: .
    ports:
      - "3000:3000"
    depends_on:
      - db
  db:
    image: postgres:16
    environment:
      POSTGRES_PASSWORD: secret
    volumes:
      - pgdata:/var/lib/postgresql/data
volumes:
  pgdata:
`;

async function withCompose(pkg = 'docker-ce', plugin = pkg === 'docker-ce' ? 'docker-compose-plugin' : null) {
  const l = await lab();
  l.m.installPackage(pkg);
  if (plugin) l.m.installPackage(plugin);
  return l;
}
async function project(l: L, files: Record<string, string>, dir = '/srv/app') {
  l.m.fs.mkdir(dir, ROOT, { parents: true });
  for (const [p, t] of Object.entries(files)) l.m.fs.writeFile(`${dir}/${p}`, t, ROOT);
  await l.run(`cd ${dir}`);
}
const APP = { 'compose.yaml': COMPOSE, Dockerfile: DOCKERFILE, 'package.json': NODE_PKG, 'server.js': SERVER };

describe('docker compose availability', () => {
  it('docker.io alone has no compose plugin', async () => {
    const l = await withCompose('docker.io');
    const r = await l.run('docker compose version');
    expect(r.exit).toBe(1);
    expect(r.out).toBe("docker: 'compose' is not a docker command.\nSee 'docker --help'\n");
  });

  it('versions: Ubuntu docker-compose-v2 vs docker-compose-plugin', async () => {
    const a = await withCompose('docker.io');
    a.m.installPackage('docker-compose-v2');
    expect((await a.run('docker compose version')).out).toBe('Docker Compose version v2.24.6+ds1-0ubuntu1~24.04.1\n');
    const b = await withCompose('docker-ce');
    expect((await b.run('docker compose version')).out).toBe('Docker Compose version v2.29.7\n');
  });

  it('legacy docker-compose: Ubuntu hint', async () => {
    const l = await withCompose('docker-ce');
    const r = await l.run('docker-compose up');
    expect(r.exit).toBe(127);
    expect(r.out).toContain("Command 'docker-compose' not found, but can be installed with:");
    expect(r.out).toContain('apt install docker-compose');
  });
});

describe('docker compose up / ps / down', () => {
  it('up -d builds and starts web and db, ps lists them, curl answers 200', async () => {
    const l = await withCompose();
    await project(l, APP);
    const up = await l.run('docker compose up -d');
    expect(up.exit).toBe(0);
    expect(up.out).toContain('[+] Building');
    expect(up.out).toContain('[+] Running 4/4');
    expect(up.out).toMatch(/ ✔ Network app_default {2}Created/);
    expect(up.out).toMatch(/ ✔ Volume "app_pgdata" +Created/);
    expect(up.out.indexOf('Container app-db-1')).toBeLessThan(up.out.indexOf('Container app-web-1'));
    expect(up.out).toMatch(/ ✔ Container app-web-1 +Started/);
    const ps = await l.run('docker compose ps');
    expect(ps.out).toMatch(/^NAME +IMAGE +COMMAND +SERVICE +CREATED +STATUS +PORTS\n/);
    expect(ps.out).toMatch(/app-db-1 +postgres:16 .* db .* Up /);
    expect(ps.out).toMatch(/app-web-1 +app-web .* web .* Up .*0\.0\.0\.0:3000->3000\/tcp/);
    expect((await l.run('curl -s -o /dev/null -w %{http_code} localhost:3000')).out).toBe('200');
    expect((await l.run('docker ps')).out).toContain('app-web-1');
    expect((await l.run('docker network ls')).out).toContain('app_default');
  });

  it('up again changes nothing; an edited service is recreated', async () => {
    const l = await withCompose();
    await project(l, APP);
    await l.run('docker compose up -d');
    const again = await l.run('docker compose up -d');
    expect(again.out).toMatch(/Container app-web-1 +Running/);
    expect(again.out).not.toContain('Building');
    l.m.fs.writeFile('/srv/app/compose.yaml', COMPOSE.replace('POSTGRES_PASSWORD: secret', 'POSTGRES_PASSWORD: other'), ROOT);
    const re = await l.run('docker compose up -d');
    expect(re.out).toMatch(/Container app-db-1 +Recreated/);
    expect(re.out).toMatch(/Container app-web-1 +Recreated/);
  });

  it('missing file', async () => {
    const l = await withCompose();
    await project(l, {});
    const r = await l.run('docker compose up -d');
    expect(r.exit).toBe(1);
    expect(r.out).toBe('no configuration file provided: not found\n');
  });

  it('file order: compose.yaml wins over docker-compose.yml; -f picks another', async () => {
    const l = await withCompose();
    await project(l, {
      'compose.yaml': 'services:\n  a:\n    image: nginx\n', 'docker-compose.yml': 'services:\n  b:\n    image: nginx\n', 'other.yml': 'services:\n  c:\n    image: nginx\n',
    });
    expect((await l.run('docker compose config --services')).out).toBe('a\n');
    expect((await l.run('docker compose -f other.yml config --services')).out).toBe('c\n');
    const bad = await l.run('docker compose -f nope.yml up');
    expect(bad.out).toBe('open /srv/app/nope.yml: no such file or directory\n');
  });

  it('broken indentation gives yaml: line N', async () => {
    const l = await withCompose();
    await project(l, { 'compose.yaml': 'services:\n  web:\n    image: nginx\n   ports:\n     - "80:80"\n' });
    const r = await l.run('docker compose up -d');
    expect(r.exit).toBe(1);
    expect(r.out).toMatch(/^yaml: line \d+: /);
    expect((await l.run('docker ps -a')).out).not.toContain('web');
  });

  it('validation: no image or build, undefined dependency, unknown key', async () => {
    const l = await withCompose();
    await project(l, { 'compose.yaml': 'services:\n  web:\n    ports: ["80:80"]\n' });
    expect((await l.run('docker compose up -d')).out).toBe('service "web" has neither an image nor a build context specified: invalid compose project\n');
    await project(l, { 'compose.yaml': 'services:\n  web:\n    image: nginx\n    depends_on: [db]\n' });
    expect((await l.run('docker compose up -d')).out).toBe('service "web" depends on undefined service "db": invalid compose project\n');
    await project(l, { 'compose.yaml': 'services:\n  web:\n    image: nginx\n    imag: x\n' });
    expect((await l.run('docker compose up -d')).out).toBe('validating /srv/app/compose.yaml: services.web additional properties \'imag\' not allowed\n');
  });

  it('down removes containers and network and frees the port; -v removes volumes', async () => {
    const l = await withCompose();
    await project(l, APP);
    await l.run('docker compose up -d');
    const down = await l.run('docker compose down');
    expect(down.exit).toBe(0);
    expect(down.out).toMatch(/ ✔ Container app-web-1 +Removed/);
    expect(down.out).toMatch(/ ✔ Network app_default +Removed/);
    expect((await l.run('docker ps -a')).out).not.toContain('app-');
    expect((await l.run('curl -s localhost:3000')).exit).toBe(7);
    expect((await l.run('docker volume ls')).out).toContain('app_pgdata');
    await l.run('docker compose up -d');
    const v = await l.run('docker compose down -v');
    expect(v.out).toMatch(/ ✔ Volume app_pgdata +Removed/);
    expect((await l.run('docker volume ls')).out).not.toContain('app_pgdata');
  });

  it('a host port in use fails like docker run', async () => {
    const l = await withCompose();
    await project(l, APP);
    await l.run('docker run -d -p 3000:80 nginx');
    const r = await l.run('docker compose up -d');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('Bind for 0.0.0.0:3000 failed: port is already allocated');
  });

  it('postgres without a password exits 1 and its logs say why', async () => {
    const l = await withCompose();
    await project(l, { 'compose.yaml': 'services:\n  db:\n    image: postgres\n' });
    await l.run('docker compose up -d');
    expect((await l.run('docker compose ps')).out).not.toContain('db-1');
    expect((await l.run('docker compose ps -a')).out).toMatch(/app-db-1 .*Exited \(1\)/);
    expect((await l.run('docker compose logs db')).out).toContain('db-1  | Error: Database is uninitialized and superuser password is not specified.');
  });

  it('without -d the logs stream until Ctrl+C, then the containers stop', async () => {
    const l = await withCompose();
    await project(l, { 'compose.yaml': 'services:\n  web:\n    image: nginx\n    ports: ["8080:80"]\n' });
    const r = await l.run('docker compose up', [], { ctrlCAfterYields: 2 });
    expect(r.out).toContain('web-1  | /docker-entrypoint.sh: Configuration complete; ready for start up');
    expect(r.out).toContain('Gracefully stopping... (press Ctrl+C again to force)');
    expect(r.out).toMatch(/ ✔ Container app-web-1 +Stopped/);
    expect(r.exit).toBe(130);
    expect((await l.run('docker ps -a')).out).toMatch(/Exited \(0\)/);
    expect((await l.run('curl -s localhost:8080')).exit).toBe(7);
  });
});

describe('docker compose other subcommands', () => {
  it('environment (list/map), env_file, ${VAR} from .env, container_name, restart, command', async () => {
    const l = await withCompose();
    await project(l, {
      '.env': 'TAG=16\n',
      'db.env': '# c\nPOSTGRES_USER=app\n',
      'compose.yaml': 'services:\n  db:\n    image: postgres:${TAG}\n    container_name: mydb\n    restart: unless-stopped\n    env_file: db.env\n    environment:\n      - POSTGRES_PASSWORD=pw\n',
    });
    await l.run('docker compose up -d');
    expect((await l.run('docker ps')).out).toMatch(/postgres:16 .*mydb/);
    expect((await l.run('docker compose config')).out).toContain('image: postgres:16');
    expect((await l.run('docker compose exec -e FOO=bar db printenv FOO')).out).toBe('bar\n');
  });

  it('logs, restart, exec, build, pull, stop/start', async () => {
    const l = await withCompose();
    await project(l, APP);
    await l.run('docker compose up -d');
    expect((await l.run('docker compose logs')).out).toMatch(/db-1 +\| .*database system is ready to accept connections/);
    expect((await l.run('docker compose logs web')).out).not.toContain('db-1');
    expect((await l.run('docker compose restart web')).out).toMatch(/ ✔ Container app-web-1 +Started/);
    expect((await l.run('docker compose exec web cat /etc/os-release')).out).toContain('Alpine');
    expect((await l.run('docker compose exec nope ls')).out).toBe('no such service: nope\n');
    expect((await l.run('docker compose build')).out).toContain('[+] Building');
    const pull = await l.run('docker compose pull');
    expect(pull.out).toMatch(/ ✔ db Pulled/);
    expect((await l.run('docker compose stop')).out).toMatch(/ ✔ Container app-web-1 +Stopped/);
    expect((await l.run('docker compose ps')).out).not.toContain('app-web-1');
    expect((await l.run('docker compose start')).out).toMatch(/ ✔ Container app-db-1 +Started/);
  });

  it('unknown flag, unknown subcommand, unsimulated options', async () => {
    const l = await withCompose();
    await project(l, APP);
    const f = await l.run('docker compose up --foo');
    expect(f.exit).toBe(1);
    expect(f.out).toBe("unknown flag: --foo\nSee 'docker compose up --help'.\n");
    const s = await l.run('docker compose foo');
    expect(s.exit).toBe(1);
    expect(s.out).toBe('unknown docker command: "compose foo"\n');
    const p = await l.run('docker compose --profile dev up');
    expect(p.exit).toBe(1);
    expect(p.out).toContain('[lab] option --profile is not simulated in this lab');
    await project(l, { 'compose.yaml': 'services:\n  web:\n    image: nginx\n    healthcheck:\n      test: ["CMD", "true"]\n' });
    const h = await l.run('docker compose up -d');
    expect(h.exit).toBe(1);
    expect(h.out).toContain('[lab] services.web.healthcheck is not simulated in this lab');
  });

  it('-p sets the project name', async () => {
    const l = await withCompose();
    await project(l, { 'compose.yaml': 'services:\n  web:\n    image: nginx\n' });
    const r = await l.run('docker compose -p demo up -d');
    expect(r.out).toMatch(/Network demo_default +Created/);
    expect((await l.run('docker ps')).out).toContain('demo-web-1');
  });
});

describe('docker compose review fixes', () => {
  const TWO = 'services:\n  a:\n    image: nginx\n    ports: ["80"]\n  b:\n    image: nginx\n    ports: ["80"]\n';

  it('ephemeral host ports are distinct, skip ports held by docker run, and are chosen at creation', async () => {
    const l = await withCompose();
    await project(l, { 'compose.yaml': TWO });
    expect((await l.run('docker compose config')).out).not.toContain('published');
    await l.run('docker run -d -p 80 nginx');
    const up = await l.run('docker compose up -d');
    expect(up.exit).toBe(0);
    expect(up.out).not.toContain('already allocated');
    const ps = (await l.run('docker compose ps')).out;
    expect(ps).toContain('0.0.0.0:32769->80/tcp');
    expect(ps).toContain('0.0.0.0:32770->80/tcp');
    expect((await l.run('curl -s -o /dev/null -w %{http_code} localhost:32769')).out).toBe('200');
  });

  it('up --no-start creates without starting; a later up starts them', async () => {
    const l = await withCompose();
    await project(l, { 'compose.yaml': 'services:\n  web:\n    image: nginx\n    ports: ["8080:80"]\n' });
    const r = await l.run('docker compose up --no-start');
    expect(r.out).toMatch(/Container app-web-1 +Created/);
    expect((await l.run('docker compose ps -a')).out).toMatch(/app-web-1 .*Created/);
    expect((await l.run('curl -s localhost:8080')).exit).toBe(7);
    expect((await l.run('docker compose up -d')).out).toMatch(/Container app-web-1 +Started/);
    expect((await l.run('curl -s -o /dev/null -w %{http_code} localhost:8080')).out).toBe('200');
  });

  it('--force-recreate and --no-recreate', async () => {
    const l = await withCompose();
    await project(l, { 'compose.yaml': 'services:\n  web:\n    image: nginx\n' });
    await l.run('docker compose up -d');
    expect((await l.run('docker compose up -d --force-recreate')).out).toMatch(/Container app-web-1 +Recreated/);
    l.m.fs.writeFile('/srv/app/compose.yaml', 'services:\n  web:\n    image: nginx\n    restart: always\n', ROOT);
    expect((await l.run('docker compose up -d --no-recreate')).out).toMatch(/Container app-web-1 +Running/);
    expect((await l.run('docker compose up -d --force-recreate --no-recreate')).out).toBe('--force-recreate and --no-recreate are incompatible\n');
  });

  it('--remove-orphans removes containers of services gone from the file; without it only a warning', async () => {
    const l = await withCompose();
    await project(l, { 'compose.yaml': 'services:\n  web:\n    image: nginx\n  old:\n    image: nginx\n' });
    await l.run('docker compose up -d');
    l.m.fs.writeFile('/srv/app/compose.yaml', 'services:\n  web:\n    image: nginx\n', ROOT);
    const w = await l.run('docker compose up -d');
    expect(w.out).toContain('WARN[0000] Found orphan containers ([app-old-1])');
    expect((await l.run('docker ps')).out).toContain('app-old-1');
    const r = await l.run('docker compose up -d --remove-orphans');
    expect(r.out).toMatch(/Container app-old-1 +Removed/);
    expect((await l.run('docker ps')).out).not.toContain('app-old-1');
  });

  it('down <service> removes only that service and keeps the network', async () => {
    const l = await withCompose();
    await project(l, { 'compose.yaml': 'services:\n  a:\n    image: nginx\n  b:\n    image: nginx\n' });
    await l.run('docker compose up -d');
    const r = await l.run('docker compose down a');
    expect(r.out).toMatch(/Container app-a-1 +Removed/);
    expect(r.out).not.toContain('app-b-1');
    expect(r.out).not.toContain('Network');
    expect((await l.run('docker ps')).out).toContain('app-b-1');
    expect((await l.run('docker network ls')).out).toContain('app_default');
    expect((await l.run('docker compose down nope')).out).toBe('no such service: nope\n');
  });

  it('pull -q is quiet; --ignore-pull-failures continues', async () => {
    const l = await withCompose();
    await project(l, { 'compose.yaml': 'services:\n  a:\n    image: nginx\n  b:\n    image: nosuchimage/zzz\n' });
    expect((await l.run('docker compose pull')).exit).toBe(1);
    const r = await l.run('docker compose pull --ignore-pull-failures -q');
    expect(r.exit).toBe(0);
    expect(r.out).not.toContain('[+] Pulling');
  });

  it('ephemeral ports are resolved at start: --no-start then up gives distinct ports; stop and start re-resolve', async () => {
    const l = await withCompose();
    await project(l, { 'compose.yaml': TWO });
    await l.run('docker compose up --no-start');
    expect((await l.run('docker compose ps -a')).out).not.toContain('->');
    const up = await l.run('docker compose up -d');
    expect(up.exit).toBe(0);
    expect(up.out).not.toContain('already allocated');
    const ports = (await l.run('docker compose ps')).out.match(/0\.0\.0\.0:(\d+)->80/g) ?? [];
    expect(new Set(ports).size).toBe(2);
    expect((await l.run('docker compose stop')).exit).toBe(0);
    await l.run('docker run -d -p 80 nginx');
    const again = await l.run('docker compose start');
    expect(again.exit).toBe(0);
    expect(again.out).not.toContain('already allocated');
    expect((await l.run('docker compose ps')).out.match(/0\.0\.0\.0:\d+->80/g)?.length).toBe(2);
    await l.run('docker stop app-a-1');
    await l.run('docker run -d -p 80 nginx');
    expect((await l.run('docker start app-a-1')).exit).toBe(0);
  });

  it('restart: always with an ephemeral port comes back with a real port after the daemon restarts', async () => {
    const l = await withCompose();
    await project(l, { 'compose.yaml': 'services:\n  web:\n    image: nginx\n    restart: always\n    ports: ["80"]\n' });
    await l.run('docker compose up -d');
    await l.run('systemctl restart docker');
    const ps = (await l.run('docker compose ps')).out;
    const port = /0\.0\.0\.0:(\d+)->80/.exec(ps)?.[1];
    expect(port).toBeDefined();
    expect(Number(port)).toBeGreaterThanOrEqual(32768);
    expect((await l.run(`curl -s -o /dev/null -w %{http_code} localhost:${port}`)).out).toBe('200');
  });

  it('a revived container whose fixed port is now taken stays exited with the error in its logs', async () => {
    const l = await withCompose();
    await project(l, { 'compose.yaml': 'services:\n  web:\n    image: nginx\n    restart: always\n    ports: ["8080:80"]\n' });
    await l.run('docker compose up -d');
    await l.run('systemctl stop docker');
    await l.run('apt install -y nginx');
    l.m.fs.writeFile('/etc/nginx/sites-enabled/default', 'server {\n    listen 8080 default_server;\n    root /var/www/html;\n}\n', ROOT);
    await l.run('systemctl restart nginx');
    await l.run('systemctl start docker');
    expect((await l.run('docker compose ps')).out).not.toContain('app-web-1 ');
    expect((await l.run('docker compose logs')).out).toContain('address already in use');
  });
});
