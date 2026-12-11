// A shell inside a container (Task 21): `docker run -it ubuntu bash` and `docker exec -it web sh`. The container has its own
// small file system (per container, kept while the page is open); while a shell is open the machine's `fs` is that file system
// and only a short list of commands exists, so nothing a student types in there can touch the server's own state.
import type { ContainerFrame, Cred, Ctx, FsNode } from '../types';
import { Vfs } from '../core/vfs';
import { IMAGES } from '../sim/docker-images';
import type { Machine } from '../core/machine';
import { shellOf } from './session';
import { shellQuote } from '../shell/exec';
import { findImage, short, splitRef } from './docker-state';
import type { Container } from './docker-state';

const ROOT: Cred = { uid: 0, gid: 0, groups: [0] };
const roots = new Map<string, Vfs>();

const UBUNTU_OS = (ver: string, name: string): string => {
  const code = name.split(' ')[0].toLowerCase();
  return [
    `PRETTY_NAME="Ubuntu ${ver} LTS"`, 'NAME="Ubuntu"', `VERSION_ID="${ver.slice(0, 5)}"`, `VERSION="${ver} LTS (${name})"`, `VERSION_CODENAME=${code}`, 'ID=ubuntu', 'ID_LIKE=debian',
    'HOME_URL="https://www.ubuntu.com/"', 'SUPPORT_URL="https://help.ubuntu.com/"', 'BUG_REPORT_URL="https://bugs.launchpad.net/ubuntu/"',
    'PRIVACY_POLICY_URL="https://www.ubuntu.com/legal/terms-and-policies/privacy-policy"', `UBUNTU_CODENAME=${code}`, '',
  ].join('\n');
};
const OS_RELEASE = {
  noble: UBUNTU_OS('24.04.1', 'Noble Numbat'),
  jammy: UBUNTU_OS('22.04.5', 'Jammy Jellyfish'),
  focal: UBUNTU_OS('20.04.6', 'Focal Fossa'),
  debian: [
    'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"', 'NAME="Debian GNU/Linux"', 'VERSION_ID="12"', 'VERSION="12 (bookworm)"', 'VERSION_CODENAME=bookworm', 'ID=debian',
    'HOME_URL="https://www.debian.org/"', 'SUPPORT_URL="https://www.debian.org/support"', 'BUG_REPORT_URL="https://bugs.debian.org/"', '',
  ].join('\n'),
  alpine: [
    'NAME="Alpine Linux"', 'ID=alpine', 'VERSION_ID=3.20.3', 'PRETTY_NAME="Alpine Linux v3.20"', 'HOME_URL="https://alpinelinux.org/"',
    'BUG_REPORT_URL="https://gitlab.alpinelinux.org/alpine/aports/-/issues"', '',
  ].join('\n'),
};
const COMMON = [
  'ls', 'cat', 'echo', 'pwd', 'mkdir', 'rmdir', 'touch', 'rm', 'cp', 'mv', 'ln', 'env',
  'printenv', 'id', 'whoami', 'uname', 'hostname', 'head', 'tail', 'wc', 'grep', 'sed', 'sort', 'uniq',
  'find', 'tee', 'date', 'sleep', 'clear', 'printf', 'true', 'false', 'chmod', 'chown', 'stat', 'du',
  'df', 'tr', 'cut', 'basename', 'dirname', 'which', 'readlink', 'realpath', 'sh',
];

/** The Linux flavour of the container's image. */
export function flavorOfImage(m: Machine, c: Container): 'noble' | 'jammy' | 'focal' | 'debian' | 'alpine' {
  const img = findImage(m, c.image);
  const { repo, tag } = splitRef(img?.base ?? c.image);
  const def = IMAGES[repo];
  if (!def) return 'debian';
  if (def.os === 'alpine' || /alpine/.test(tag)) return 'alpine';
  if (def.os === 'ubuntu') return /^(?:22\.04|jammy)/.test(tag) ? 'jammy' : /^(?:20\.04|focal)/.test(tag) ? 'focal' : 'noble';
  return 'debian';
}
export const hasBash = (m: Machine, c: Container): boolean => flavorOfImage(m, c) !== 'alpine';

function rootfsFor(m: Machine, c: Container): Vfs {
  const have = roots.get(c.id);
  if (have) return have;
  const t = m.now();
  const node: FsNode = { kind: 'dir', mode: 0o755, uid: 0, gid: 0, mtime: t, children: {} };
  const fs = new Vfs(node, () => m.now());
  const flavor = flavorOfImage(m, c);
  const mk = (p: string, mode = 0o755) => fs.mkdir(p, ROOT, { parents: true, mode });
  const put = (p: string, data: string, mode = 0o644) => { mk(p.slice(0, p.lastIndexOf('/')) || '/'); fs.writeFile(p, data, ROOT, { mode }); };
  for (const d of ['/usr/bin', '/usr/sbin', '/usr/lib', '/usr/local/bin', '/etc', '/var/log', '/var/lib', '/var/tmp', '/home', '/opt', '/srv', '/mnt', '/media', '/proc', '/sys', '/dev', '/run']) mk(d);
  mk('/root', 0o700);
  mk('/tmp', 0o1777);
  fs.chmod('/tmp', 0o1777, ROOT);
  for (const l of ['bin', 'sbin', 'lib']) fs.symlink(`usr/${l}`, `/${l}`, ROOT);
  const id = short(c.id);
  put('/etc/os-release', OS_RELEASE[flavor]);
  put('/etc/hostname', `${id}\n`);
  put('/etc/hosts', `127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n172.17.0.2\t${id}\n`);
  put('/etc/resolv.conf', 'nameserver 127.0.0.53\noptions edns0 trust-ad\n');
  put('/etc/passwd', `root:x:0:0:root:/root:${flavor === 'alpine' ? '/bin/ash' : '/bin/bash'}\ndaemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin\nbin:x:2:2:bin:/bin:/usr/sbin/nologin\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n`);
  put('/etc/group', 'root:x:0:\ndaemon:x:1:\nbin:x:2:\nnogroup:x:65534:\n');
  const img = findImage(m, c.image);
  const base = splitRef(img?.base ?? c.image).repo;
  if (base === 'nginx') {
    put('/usr/share/nginx/html/index.html', img?.site ?? IMAGES.nginx.serve!({}));
    put('/etc/nginx/conf.d/default.conf', 'server {\n    listen       80;\n    listen  [::]:80;\n    server_name  localhost;\n\n    location / {\n        root   /usr/share/nginx/html;\n        index  index.html index.htm;\n    }\n}\n');
  }
  if (img?.workdir) mk(img.workdir);
  roots.set(c.id, fs);
  return fs;
}
export const dropRootfs = (id: string): void => { roots.delete(id); };
/** The container whose file system the machine is looking at right now (a command running inside `docker exec`), or null. */
export function activeContainer(m: Machine): Container | null {
  for (const [id, fs] of roots) if (fs === m.fs) return m.s.docker.containers.find((c) => c.id === id) ?? null;
  return null;
}
/** Client programs an image ships (the database images have their own `psql`, `mysql`, `redis-cli`). */
const CLIENTS: Record<string, string[]> = {
  postgres: ['psql', 'createdb', 'createuser', 'dropdb', 'dropuser'], mysql: ['mysql'], mariadb: ['mysql'], redis: ['redis-cli'],
};

const allowFor = (m: Machine, c: Container): ReadonlySet<string> => new Set([
  ...COMMON, ...(hasBash(m, c) ? ['bash'] : []), ...(CLIENTS[splitRef(findImage(m, c.image)?.base ?? c.image).repo] ?? []),
]);
const frameFor = (m: Machine, c: Container): ContainerFrame => {
  const alpine = flavorOfImage(m, c) === 'alpine';
  const id = short(c.id);
  const where = (cwd: string): string => (cwd === '/root' ? '~' : cwd);
  return { allow: allowFor(m, c), prompt: alpine ? (cwd) => `${where(cwd)} # ` : (cwd) => `root@${id}:${where(cwd)}# ` };
};
/** Whether `word` is a program the container has (the `exec: "x": executable file not found` check). */
export const containerHas = (m: Machine, c: Container, word: string): boolean => allowFor(m, c).has(word.split('/').pop() ?? word) || word === 'ash';

function containerEnv(m: Machine, c: Container): Record<string, string> {
  const base = splitRef(findImage(m, c.image)?.base ?? c.image).repo;
  const node: Record<string, string> = base === 'node' ? { NODE_VERSION: '20.18.1', YARN_VERSION: '1.22.22' } : {};
  return { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', HOSTNAME: short(c.id), HOME: '/root', ...node, ...(findImage(m, c.image)?.env ?? {}), ...c.env };
}

/** Runs `fn` with the machine looking at the container's file system. */
async function inside<T>(m: Machine, c: Container, fn: () => Promise<T>): Promise<T> {
  const host = m.fs;
  m.fs = rootfsFor(m, c);
  try { return await fn(); } finally { m.fs = host; }
}

/** One command line inside the container (`docker exec`, `docker run image cmd`); returns its exit status. */
export async function runInContainer(ctx: Ctx, c: Container, argv: string[], env: Record<string, string> = {}): Promise<number> {
  const m = ctx.m;
  const vars = { ...containerEnv(m, c), ...env };
  const prefix = Object.entries(vars).filter(([k]) => k in env).map(([k, v]) => `${k}=${shellQuote([v])} `).join('');
  return inside(m, c, () => shellOf(ctx).run(prefix + shellQuote(argv), { user: 'root', login: false, container: frameFor(m, c) }));
}

/** Opens an interactive shell in the container: the prompt becomes `root@<id>:/#` until `exit`. */
export function openShell(ctx: Ctx, c: Container, onClose: () => void): void {
  const m = ctx.m;
  const sh = shellOf(ctx);
  const host = m.fs;
  m.fs = rootfsFor(m, c);
  sh.pushUser('root', false, {
    container: frameFor(m, c), host: short(c.id), cwd: '/',
    onClose: () => { m.fs = host; onClose(); },
  });
  for (const [k, v] of Object.entries(containerEnv(m, c))) { sh.top.vars[k] = v; sh.top.exported.add(k); }
}
