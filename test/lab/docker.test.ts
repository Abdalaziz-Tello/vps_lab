import { describe, it, expect } from 'vitest';
import { lab } from '../helpers/lab';
import { addToGroup } from '../../src/lab/core/users';
import { stripAnsi } from '../../src/lab/tty/scripted-tty';
import { parseDockerfile } from '../../src/lab/sim/dockerfile';
import { IMAGES, resolveImage } from '../../src/lab/sim/docker-images';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const SOCK = 'unix:///var/run/docker.sock';

async function withDocker(pkg = 'docker.io') {
  const l = await lab();
  l.m.installPackage(pkg);
  return l;
}
/** A project folder with a Dockerfile (and what it copies) as the current directory. */
async function project(l: Awaited<ReturnType<typeof lab>>, files: Record<string, string>) {
  l.m.fs.mkdir('/srv/app', ROOT, { parents: true });
  for (const [p, t] of Object.entries(files)) {
    const dir = `/srv/app/${p}`.replace(/\/[^/]*$/, '');
    l.m.fs.mkdir(dir, ROOT, { parents: true });
    l.m.fs.writeFile(`/srv/app/${p}`, t, ROOT);
  }
  await l.run('cd /srv/app');
}
const NODE_PKG = JSON.stringify({ name: 'demo', version: '1.0.0', main: 'server.js', scripts: { start: 'node server.js' }, dependencies: { express: '^4.19.2' } });
const SERVER = "const express = require('express');\nconst app = express();\napp.get('/', (req, res) => res.send('hi'));\napp.listen(3000, () => console.log('up'));\n";
const NODE_DOCKERFILE = 'FROM node:20-alpine\nWORKDIR /app\nCOPY package*.json ./\nRUN npm install\nCOPY . .\nEXPOSE 3000\nCMD ["node", "server.js"]\n';

describe('docker access', () => {
  it('is not installed: Ubuntu hint', async () => {
    const { run } = await lab();
    const r = await run('docker ps');
    expect(r.exit).toBe(127);
    expect(r.out).toContain("Command 'docker' not found, but can be installed with:");
    expect(r.out).toContain('apt install docker.io');
  });

  it('daemon stopped: cannot connect', async () => {
    const { run } = await withDocker();
    await run('systemctl stop docker');
    const r = await run('docker ps');
    expect(r.exit).toBe(1);
    expect(r.out).toBe(`Cannot connect to the Docker daemon at ${SOCK}. Is the docker daemon running?\n`);
    const run2 = await run('docker run hello-world');
    expect(run2.exit).toBe(125);
    expect(run2.out).toBe(`docker: Cannot connect to the Docker daemon at ${SOCK}. Is the docker daemon running?.\nSee 'docker run --help'.\n`);
  });

  it('group membership is read at login: running deploy shell is refused, su - deploy works', async () => {
    const { run, m } = await withDocker();
    await run('useradd -m -s /bin/bash deploy');
    await run('usermod -aG docker deploy');
    await run('su - deploy');
    expect((await run('docker ps')).exit).toBe(0);
    await run('exit');
    // an account that joined the group while its shell was already open
    await run('useradd -m -s /bin/bash late');
    await run('su - late');
    addToGroup(m.fs, 'late', 'docker');
    const r = await run('docker ps');
    expect(r.exit).toBe(1);
    expect(r.out).toBe(`permission denied while trying to connect to the Docker daemon socket at ${SOCK}: Get "http://%2Fvar%2Frun%2Fdocker.sock/v1.45/containers/json": dial unix /var/run/docker.sock: connect: permission denied\n`);
    await run('exit');
    await run('su - late');
    expect((await run('docker run hello-world')).out).toContain('Hello from Docker!');
  });

  it('versions follow the installed package', async () => {
    const a = await withDocker();
    expect((await a.run('docker --version')).out).toBe('Docker version 26.1.3, build 26.1.3-0ubuntu1~24.04.1\n');
    expect((await a.run('docker version')).out).toContain('API version:      1.45 (minimum version 1.24)');
    const b = await withDocker('docker-ce');
    expect((await b.run('docker --version')).out).toBe('Docker version 27.3.1, build ce12230\n');
    expect((await b.run('docker version')).out).toContain('Server: Docker Engine - Community');
  });
});

describe('docker errors', () => {
  it('unknown flag / subcommand / unsimulated option', async () => {
    const { run } = await withDocker();
    let r = await run('docker run --foo nginx');
    expect(r).toEqual({ out: "unknown flag: --foo\nSee 'docker run --help'.\n", exit: 125 });
    r = await run('docker run -z nginx');
    expect(r.out).toBe("unknown shorthand flag: 'z' in -z\nSee 'docker run --help'.\n");
    r = await run('docker ps --bar');
    expect(r).toEqual({ out: "unknown flag: --bar\nSee 'docker ps --help'.\n", exit: 1 });
    r = await run('docker foo');
    expect(r).toEqual({ out: "docker: 'foo' is not a docker command.\nSee 'docker --help'\n", exit: 1 });
    r = await run('docker run --network host nginx');
    expect(r.out).toBe('[lab] option --network is not simulated in this lab\n');
    expect(r.exit).toBe(125);
    r = await run('docker run --memory 512m hello-world');
    expect(r.out).toContain('[lab] option --memory is not simulated in this lab');
    expect(r.out).toContain('Hello from Docker!');
    r = await run('docker compose up');
    expect(r.exit).toBe(1);
    expect(r.out).toBe("docker: 'compose' is not a docker command.\nSee 'docker --help'\n");
  });

  it('unknown image, tag and uppercase name', async () => {
    const { run, m } = await withDocker();
    let r = await run('docker run nosuchimage');
    expect(r.exit).toBe(125);
    expect(r.out).toBe("Unable to find image 'nosuchimage:latest' locally\ndocker: Error response from daemon: pull access denied for nosuchimage, repository does not exist or may require 'docker login': denied: requested access to the resource is denied.\nSee 'docker run --help'.\n");
    r = await run('docker pull nginx:nosuchtag');
    expect(r).toEqual({ out: 'Error response from daemon: manifest for nginx:nosuchtag not found: manifest unknown: manifest unknown\n', exit: 1 });
    r = await run('docker pull Nginx');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('must be lowercase');
    expect(m.s.docker.images).toHaveLength(0);
  });

  it('pull prints layers and the status line', async () => {
    const { run, m } = await withDocker();
    const r = await run('docker pull nginx');
    expect(r.exit).toBe(0);
    expect(r.out).toMatch(/^Using default tag: latest\nlatest: Pulling from library\/nginx\n(?:[0-9a-f]{12}: Pull complete \n){7}Digest: sha256:[0-9a-f]{64}\nStatus: Downloaded newer image for nginx:latest\ndocker.io\/library\/nginx:latest\n$/);
    expect((await run('docker pull nginx')).out).toContain('Status: Image is up to date for nginx:latest');
    expect(m.s.docker.images).toHaveLength(1);
    expect((await run('docker images')).out).toMatch(/^REPOSITORY +TAG +IMAGE ID +CREATED +SIZE\nnginx +latest +[0-9a-f]{12} +\d+ weeks ago +192MB\n$/);
  });
});

describe('docker run', () => {
  it('hello-world', async () => {
    const { run } = await withDocker();
    const r = await run('docker run hello-world');
    expect(r.exit).toBe(0);
    expect(r.out).toContain("Unable to find image 'hello-world:latest' locally");
    expect(r.out).toContain('Hello from Docker!\nThis message shows that your installation appears to be working correctly.');
    const ps = await run('docker ps -a');
    expect(ps.out).toMatch(/hello-world +"\/hello" +Less than a second ago +Exited \(0\) Less than a second ago +[a-z]+_[a-z]+\n/);
  });

  it('-p 80:80 while nginx (a host process) runs on :80: userland proxy cannot bind', async () => {
    const { run, m } = await withDocker();
    m.installPackage('nginx');
    const r = await run('docker run -d -p 80:80 nginx');
    expect(r.exit).toBe(125);
    expect(r.out).toMatch(/docker: Error response from daemon: driver failed programming external connectivity on endpoint [a-z_]+ \([0-9a-f]{64}\): Error starting userland proxy: listen tcp4 0\.0\.0\.0:80: bind: address already in use\.\nSee 'docker run --help'\.\n$/);
    expect((await run('docker ps')).out).not.toContain('nginx');
    expect((await run('docker ps -a')).out).toContain('Created');
  });

  it('nginx on 8080 answers curl, logs the request, and name clashes are refused', async () => {
    const { run, m, advance } = await withDocker();
    const r = await run('docker run -d -p 8080:80 --name web nginx');
    expect(r.exit).toBe(0);
    expect(r.out).toMatch(/\n[0-9a-f]{64}\n$/);
    advance(5000);
    const c = await run('curl -si localhost:8080');
    expect(c.out).toContain('HTTP/1.1 200 OK');
    expect(c.out).toContain('Server: nginx/1.27.3');
    expect(c.out).toContain('Welcome to nginx!');
    expect(m.s.listeners).toContainEqual({ port: 8080, owner: 'docker:web' });
    const ps = await run('docker ps');
    expect(ps.out).toMatch(/CONTAINER ID +IMAGE +COMMAND +CREATED +STATUS +PORTS +NAMES\n[0-9a-f]{12} +nginx +"\/docker-entrypoint\.…" +\d+ seconds? ago +Up \d+ seconds? +0\.0\.0\.0:8080->80\/tcp, :::8080->80\/tcp +web\n/);
    expect((await run('docker logs web')).out).toMatch(/start worker process 29\n172\.17\.0\.1 - - \[30\/Nov\/2026:10:0\d:\d\d \+0000\] "GET \/ HTTP\/1\.1" 200 \d+ "-" "curl\/8\.5\.0" "-"\n$/);
    const again = await run('docker run -d --name web nginx');
    expect(again.exit).toBe(125);
    expect(again.out).toMatch(/^docker: Error response from daemon: Conflict\. The container name "\/web" is already in use by container "[0-9a-f]{64}"\. You have to remove \(or rename\) that container to be able to reuse that name\.\nSee 'docker run --help'\.\n$/);
    // not published: nothing answers
    await run('docker run -d --name hidden nginx');
    expect((await run('curl -s localhost:8081')).exit).toBe(7);
  });

  it('postgres without a password exits and logs the real error block', async () => {
    const { run } = await withDocker();
    const r = await run('docker run -d --name db postgres');
    expect(r.exit).toBe(0);
    expect((await run('docker ps')).out).toBe('CONTAINER ID   IMAGE     COMMAND   CREATED   STATUS    PORTS     NAMES\n');
    expect((await run('docker ps -a')).out).toMatch(/Exited \(1\) /);
    const logs = await run('docker logs db');
    expect(logs.out).toContain('Error: Database is uninitialized and superuser password is not specified.\n       You must specify POSTGRES_PASSWORD to a non-empty value for the');
    const ok = await run('docker run -d --name db2 -e POSTGRES_PASSWORD=secret -p 5432:5432 postgres');
    expect(ok.exit).toBe(0);
    expect((await run('docker ps')).out).toContain('0.0.0.0:5432->5432/tcp');
    expect((await run('docker logs db2')).out).toContain('database system is ready to accept connections');
    expect((await run('docker volume ls')).out).toMatch(/DRIVER +VOLUME NAME\nlocal +[0-9a-f]{64}\nlocal +[0-9a-f]{64}\n/);
  });

  it('foreground server streams its log until Ctrl+C', async () => {
    const { run, m } = await withDocker();
    const r = await run('docker run --name ff -p 9000:80 nginx', [], { ctrlCAfterYields: 2 });
    expect(r.exit).toBe(130);
    expect(r.out).toContain('start worker process 29');
    expect(m.s.docker.containers[0].status).toBe('exited');
    expect(m.s.listeners.some((l) => l.port === 9000)).toBe(false);
  });

  it('a bind mount over the document root serves the host folder', async () => {
    const { run, m } = await withDocker();
    m.fs.mkdir('/srv/site', ROOT, { parents: true });
    m.fs.writeFile('/srv/site/index.html', '<h1>My site</h1>\n', ROOT);
    await run('docker run -d -p 8080:80 -v /srv/site:/usr/share/nginx/html nginx');
    expect((await run('curl -s localhost:8080')).out).toBe('<h1>My site</h1>\n');
    expect((await run('curl -s -o /dev/null -w %{http_code} localhost:8080/nope.html')).out).toBe('404');
  });

  it('restart policy always brings the container back with the daemon', async () => {
    const { run, m } = await withDocker();
    await run('docker run -d -p 8080:80 --restart always --name web nginx');
    await run('systemctl stop docker');
    await run('ss -ltn');
    expect(m.s.listeners.some((l) => l.port === 8080)).toBe(false);
    await run('systemctl start docker');
    expect((await run('curl -s localhost:8080')).out).toContain('Welcome to nginx!');
    await run('docker run -d --name plain nginx');
    await run('systemctl restart docker');
    expect((await run('docker ps -a')).out).toMatch(/plain\n|plain$/m);
    expect((await run('docker ps')).out).not.toMatch(/plain/);
  });
});

describe('docker lifecycle', () => {
  it('stop, start, restart, rm, rmi', async () => {
    const { run } = await withDocker();
    await run('docker run -d -p 8080:80 --name web nginx');
    let r = await run('docker rm web');
    expect(r).toEqual({ out: 'Error response from daemon: cannot remove container "/web": container is running: stop the container before removing or force remove\n', exit: 1 });
    r = await run('docker rmi nginx');
    expect(r.out).toMatch(/^Error response from daemon: conflict: unable to remove repository reference "nginx" \(must force\) - container [0-9a-f]{12} is using its referenced image [0-9a-f]{12}\n$/);
    expect((await run('docker stop web')).out).toBe('web\n');
    expect((await run('curl -s localhost:8080')).exit).toBe(7);
    expect((await run('docker ps -a')).out).toMatch(/Exited \(0\) Less than a second ago/);
    expect((await run('docker start web')).out).toBe('web\n');
    expect((await run('curl -s localhost:8080')).out).toContain('Welcome to nginx!');
    expect((await run('docker restart web')).out).toBe('web\n');
    expect((await run('docker rm -f web')).out).toBe('web\n');
    r = await run('docker rm web');
    expect(r).toEqual({ out: 'Error response from daemon: No such container: web\n', exit: 1 });
    r = await run('docker rmi nginx');
    expect(r.out).toMatch(/^Untagged: nginx:latest\nUntagged: nginx@sha256:[0-9a-f]{64}\nDeleted: sha256:[0-9a-f]{64}\n/);
    expect((await run('docker rmi nginx')).out).toBe('Error response from daemon: No such image: nginx:latest\n');
  });

  it('start of a container whose port was taken meanwhile', async () => {
    const { run } = await withDocker();
    await run('docker run -d -p 8080:80 --name aa nginx');
    await run('docker stop aa');
    await run('docker run -d -p 8080:80 --name bb nginx');
    const r = await run('docker start aa');
    expect(r.exit).toBe(1);
    expect(r.out).toMatch(/Bind for 0\.0\.0\.0:8080 failed: port is already allocated\nError: failed to start containers: aa\n$/);
  });

  it('logs -f stops on Ctrl+C; --tail', async () => {
    const { run } = await withDocker();
    await run('docker run -d -p 8080:80 --name web nginx');
    const t = await run('docker logs --tail 2 web');
    expect(t.out.trim().split('\n')).toHaveLength(2);
    const r = await run('docker logs -f web', [], { ctrlCAfterYields: 2 });
    expect(r.exit).toBe(130);
    expect(r.out).toContain('start worker process 29');
  });

  it('network ls, system prune, images/ps formats', async () => {
    const { run } = await withDocker();
    expect((await run('docker network ls')).out).toMatch(/^NETWORK ID +NAME +DRIVER +SCOPE\n[0-9a-f]{12} +bridge +bridge +local\n[0-9a-f]{12} +host +host +local\n[0-9a-f]{12} +none +null +local\n$/);
    await run('docker run hello-world');
    await run('docker run -d --name ww -p 8080:80 nginx');
    expect((await run('docker ps -a --format "{{.Names}}: {{.Status}}"')).out).toMatch(/^ww: Up Less than a second\n[a-z_]+: Exited \(0\)/);
    expect((await run('docker images --format "{{.Repository}}:{{.Tag}}"')).out).toBe('nginx:latest\nhello-world:latest\n');
    const p = await run('docker system prune', ['n']);
    expect(p.out).toContain('WARNING! This will remove:\n  - all stopped containers');
    expect(p.out).toContain('Are you sure you want to continue? [y/N] ');
    expect(p.exit).toBe(1);
    const f = await run('docker system prune -f');
    expect(f.out).toMatch(/^Deleted Containers:\n[0-9a-f]{64}\n\nTotal reclaimed space: /);
    expect((await run('docker ps -a -q')).out).toMatch(/^[0-9a-f]{12}\n$/);
  });
});

describe('container shell', () => {
  it('docker run -it ubuntu bash opens a shell in its own file system', async () => {
    const { run, sh, m } = await withDocker();
    const hostFs = m.fs;
    const r = await run('docker run -it ubuntu bash');
    expect(r.exit).toBe(0);
    const id = m.s.docker.containers[0].id.slice(0, 12);
    expect(stripAnsi(sh.prompt())).toBe(`root@${id}:/# `);
    expect((await run('cat /etc/os-release')).out).toContain('PRETTY_NAME="Ubuntu 24.04.1 LTS"');
    expect((await run('cat /etc/hostname')).out).toBe(`${id}\n`);
    expect((await run('ls /')).out).toContain('etc');
    expect((await run('ls /srv')).out).toBe('');
    expect((await run('curl localhost')).out).toBe('bash: curl: command not found\n');
    expect((await run('apt install -y curl')).out).toBe('[lab] apt inside a container is not simulated in this lab\n');
    await run('echo hi > /root/note.txt');
    expect(hostFs.exists('/root/note.txt')).toBe(false);
    expect(m.fs.exists('/root/note.txt')).toBe(true);
    expect(m.s.packages.curl).toBeDefined(); // the server's own packages are untouched
    expect((await run('exit')).out).toBe('exit\n');
    expect(stripAnsi(sh.prompt())).toBe('root@vps:~# ');
    expect((await run('cat /etc/os-release')).out).toContain('Ubuntu 24.04.1 LTS');
    expect(m.fs).toBe(hostFs);
    expect(m.fs.exists('/root/note.txt')).toBe(false);
    expect(m.s.docker.containers[0].status).toBe('exited');
    expect(m.s.session.stack).toHaveLength(1);
  });

  it('exec -it into a running container, and exec of a single command', async () => {
    const { run, sh, m } = await withDocker();
    await run('docker run -d --name web -p 8080:80 nginx');
    expect((await run('docker exec web ls /usr/share/nginx/html')).out).toBe('index.html\n');
    expect((await run('docker exec web cat /etc/os-release')).out).toContain('Debian GNU/Linux 12 (bookworm)');
    const bad = await run('docker exec web nosuchprog');
    expect(bad.exit).toBe(126);
    expect(bad.out).toContain('exec: "nosuchprog": executable file not found in $PATH: unknown');
    await run('docker exec -it web bash');
    expect(stripAnsi(sh.prompt())).toMatch(/^root@[0-9a-f]{12}:\/# $/);
    await run('echo changed > /usr/share/nginx/html/x.txt');
    await run('exit');
    expect((await run('docker exec web cat /usr/share/nginx/html/x.txt')).out).toBe('changed\n');
    expect(m.fs.exists('/usr/share/nginx/html/x.txt')).toBe(false);
    expect(m.fs.exists('/etc/nginx')).toBe(false);
    await run('docker stop web');
    expect((await run('docker exec -it web sh')).out).toMatch(/^Error response from daemon: container [0-9a-f]{64} is not running\n$/);
    expect((await run('docker exec -it nosuch sh')).out).toBe('Error response from daemon: No such container: nosuch\n');
  });

  it('alpine has sh but no bash', async () => {
    const { run, sh } = await withDocker();
    const r = await run('docker run -it alpine bash');
    expect(r.exit).toBe(127);
    expect(r.out).toContain('exec: "bash": executable file not found in $PATH: unknown');
    await run('docker run -it alpine sh');
    expect(stripAnsi(sh.prompt())).toBe('/ # ');
    await run('exit');
  });

  it('a command given to run executes inside the container', async () => {
    const { run } = await withDocker();
    const r = await run('docker run --rm alpine echo hello from alpine');
    expect(r.out).toContain('hello from alpine\n');
    expect(r.exit).toBe(0);
    const cat = await run('docker run --rm ubuntu cat /etc/os-release');
    expect(cat.out).toContain('Ubuntu');
    expect((await run('docker ps -a')).out).not.toMatch(/ubuntu|alpine/);
  });

  it('ssh reconnect while inside a container restores the server file system', async () => {
    const { run, sh, m } = await withDocker();
    await run('docker run -it ubuntu bash');
    sh.reconnect('root');
    expect(m.fs.exists('/etc/nginx')).toBe(false);
    expect(m.fs.readFile('/etc/hostname', ROOT)).toBe('vps\n');
  });
});

describe('docker build', () => {
  it('no Dockerfile', async () => {
    const l = await withDocker('docker-ce');
    await project(l, { 'a.txt': 'x' });
    const r = await l.run('docker build -t app .');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('ERROR: failed to solve: failed to read dockerfile: open Dockerfile: no such file or directory');
  });

  it('COPY of a missing file (BuildKit)', async () => {
    const l = await withDocker('docker-ce');
    await project(l, { Dockerfile: 'FROM node:20-alpine\nWORKDIR /app\nCOPY nosuch /app\n' });
    const r = await l.run('docker build -t app .');
    expect(r.exit).toBe(1);
    expect(r.out).toMatch(/^\[\+\] Building [\d.]+s \(\d+\/\d+\) +docker:default\n/);
    expect(r.out).toContain(' => ERROR [3/3] COPY nosuch /app');
    expect(r.out).toContain('Dockerfile:3\n--------------------\n   1 |     FROM node:20-alpine\n   2 |     WORKDIR /app\n   3 | >>> COPY nosuch /app\n--------------------\n');
    expect(r.out).toMatch(/ERROR: failed to solve: failed to compute cache key: failed to calculate checksum of ref [0-9a-f]{25}::[0-9a-f]{25}: "\/nosuch": not found\n$/);
    expect(l.m.s.docker.images.some((i) => i.repo === 'app')).toBe(false);
  });

  it('docker.io alone uses the legacy builder', async () => {
    const l = await withDocker();
    await project(l, { Dockerfile: 'FROM node:20-alpine\nCOPY nosuch /app\n' });
    const r = await l.run('docker build -t app .');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('DEPRECATED: The legacy builder is deprecated and will be removed in a future release.');
    expect(r.out).toContain('Step 1/2 : FROM node:20-alpine\n20-alpine: Pulling from library/node');
    expect(r.out).toContain('Step 2/2 : COPY nosuch /app\n');
    expect(r.out).toContain('COPY failed: file not found in build context or excluded by .dockerignore: stat nosuch: file does not exist');
  });

  it('unknown instruction, bad FROM', async () => {
    const l = await withDocker('docker-ce');
    await project(l, { Dockerfile: 'FROM node:20-alpine\nWORKDIR /app\nFOO bar\n' });
    expect((await l.run('docker build .')).out).toMatch(/ERROR: failed to solve: dockerfile parse error on line 3: unknown instruction: FOO\n$/);
    l.m.fs.writeFile('/srv/app/Dockerfile', 'FROM nosuchbase\n', ROOT);
    const r = await l.run('docker build .');
    expect(r.out).toContain('ERROR: failed to solve: nosuchbase:latest: failed to resolve source metadata for docker.io/library/nosuchbase:latest: pull access denied');
  });

  it('node app: BuildKit steps, then the container serves it', async () => {
    const l = await withDocker('docker-ce');
    await project(l, { Dockerfile: NODE_DOCKERFILE, 'package.json': NODE_PKG, 'server.js': SERVER });
    const r = await l.run('docker build -t myapp .');
    expect(r.exit).toBe(0);
    expect(r.out).toMatch(/^\[\+\] Building [\d.]+s \((\d+)\/\1\) FINISHED +docker:default\n/);
    expect(r.out).toContain(' => [internal] load build definition from Dockerfile');
    expect(r.out).toMatch(/ => \[1\/5\] FROM docker\.io\/library\/node:20-alpine@sha256:[0-9a-f]+\.\.\.2\.4s\n/);
    expect(r.out).toContain(' => [2/5] WORKDIR /app');
    expect(r.out).toContain(' => [4/5] RUN npm install');
    expect(r.out).toContain(' => => naming to docker.io/library/myapp:latest');
    for (const ln of r.out.split('\n').filter((x) => x.startsWith(' =>'))) expect(ln.length).toBe(80);
    expect((await l.run('docker images')).out).toMatch(/myapp +latest +[0-9a-f]{12} +Less than a second ago/);
    await l.run('docker run -d -p 3000:3000 --name api myapp');
    const c = await l.run('curl -si localhost:3000');
    expect(c.out).toContain('X-Powered-By: Express');
    expect(c.out).toContain('Hello from myapp');
    expect((await l.run('docker ps')).out).toContain('"node server.js"');
  });

  it('forgetting npm install: the container crashes with Cannot find module', async () => {
    const l = await withDocker('docker-ce');
    await project(l, { Dockerfile: 'FROM node:20-alpine\nWORKDIR /app\nCOPY . .\nCMD ["node", "server.js"]\n', 'package.json': NODE_PKG, 'server.js': SERVER });
    expect((await l.run('docker build -t bad .')).exit).toBe(0);
    await l.run('docker run -d --name bad -p 3000:3000 bad');
    expect((await l.run('docker ps')).out).not.toContain('bad');
    const logs = await l.run('docker logs bad');
    expect(logs.out).toContain("Error: Cannot find module 'express'\nRequire stack:\n- /app/server.js");
    expect(logs.out).toContain('Node.js v20.18.1');
  });

  it('npm run build without a script or before install fails the build', async () => {
    const l = await withDocker('docker-ce');
    await project(l, { Dockerfile: 'FROM node:20-alpine\nWORKDIR /app\nCOPY package.json .\nRUN npm run build\n', 'package.json': JSON.stringify({ name: 'x', scripts: { build: 'vite build' } }) });
    const r = await l.run('docker build .');
    expect(r.exit).toBe(1);
    expect(r.out).toContain('sh: 1: vite: not found');
    expect(r.out).toContain('ERROR: failed to solve: process "/bin/sh -c npm run build" did not complete successfully: exit code: 127');
    l.m.fs.writeFile('/srv/app/package.json', JSON.stringify({ name: 'x', scripts: {} }), ROOT);
    expect((await l.run('docker build .')).out).toContain('npm error Missing script: "build"');
  });

  it('multi-stage build: nginx serves the built index.html', async () => {
    const l = await withDocker('docker-ce');
    const df = 'FROM node:20-alpine AS build\nWORKDIR /app\nCOPY package*.json ./\nRUN npm install\nCOPY . .\nRUN npm run build\n\nFROM nginx:alpine\nCOPY --from=build /app/dist /usr/share/nginx/html\nEXPOSE 80\n';
    await project(l, { Dockerfile: df, 'package.json': JSON.stringify({ name: 'site', version: '1.0.0', scripts: { build: 'vite build' }, devDependencies: { vite: '^5.0.0' } }), 'index.html': '<!doctype html><title>Built site</title>\n' });
    const r = await l.run('docker build -t site .');
    expect(r.exit).toBe(0);
    expect(r.out).toContain(' => [build 2/6] WORKDIR /app');
    expect(r.out).toContain(' => [stage-1 2/2] COPY --from=build /app/dist /usr/share/nginx/html');
    await l.run('docker run -d -p 8080:80 site');
    expect((await l.run('curl -s localhost:8080')).out).toBe('<!doctype html><title>Built site</title>\n');
  });

  it('a build output already in the context is what a static image serves; -p to another port gets no reply', async () => {
    const l = await withDocker('docker-ce');
    await project(l, { Dockerfile: 'FROM nginx\nCOPY . /usr/share/nginx/html\n', 'index.html': '<p>plain</p>\n' });
    await l.run('docker build -t plain .');
    await l.run('docker run -d -p 8080:80 plain');
    await l.run('docker run -d -p 8081:8080 plain');
    expect((await l.run('curl -s localhost:8081')).exit).toBe(52);
  });
});

describe('parsers', () => {
  it('dockerfile steps, continuations, unknown instruction', () => {
    const r = parseDockerfile('# c\nFROM node:20\nRUN a \\\n  && b\n\nCOPY . .\n');
    expect(r.error).toBeUndefined();
    expect(r.steps).toEqual([{ instr: 'FROM', args: 'node:20', line: 2 }, { instr: 'RUN', args: 'a && b', line: 3 }, { instr: 'COPY', args: '. .', line: 6 }]);
    expect(parseDockerfile('FROM x\nBOGUS y').error).toBe('dockerfile parse error on line 2: unknown instruction: BOGUS');
  });
  it('image catalog resolves tags', () => {
    expect(Object.keys(IMAGES).sort()).toEqual(['alpine', 'hello-world', 'httpd', 'mysql', 'nginx', 'node', 'postgres', 'python', 'redis', 'ubuntu']);
    expect(resolveImage('docker.io/library/nginx:1.27')).toMatchObject({ ok: true, ref: { key: 'nginx', tag: '1.27' } });
    expect(resolveImage('node:20-alpine').ok).toBe(true);
    expect(resolveImage('nginx:zzz')).toMatchObject({ ok: false, kind: 'manifest' });
  });
});

describe('guide evaluation inside a container shell', () => {
  it('uses the server files: no ticks from container files, no flipped ticks', async () => {
    const { run, m } = await withDocker();
    const { evaluate } = await import('../../src/lab/guide/progress');
    const { STAGE1 } = await import('../../src/lab/guide/steps-stage1');
    await run('apt update');
    expect(evaluate(m, STAGE1).done).toEqual(['s1.update']);
    await run('docker run -it ubuntu bash');
    // the container has no apt lists: evaluating from inside must not warn or change anything
    expect(evaluate(m, STAGE1).warnings).toEqual([]);
    // a user, sudo group and authorized key written inside the container tick nothing
    await run('echo "deploy:x:1001:1001::/home/deploy:/bin/bash" >> /etc/passwd');
    await run('mkdir -p /home/deploy/.ssh');
    await run('echo "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc deploy" > /home/deploy/.ssh/authorized_keys');
    const r = evaluate(m, STAGE1);
    expect(r.done).toEqual(['s1.update']);
    expect(m.fs).not.toBe(m.hostFs);
    await run('exit');
    expect(evaluate(m, STAGE1).done).toEqual(['s1.update']);
  });
});
