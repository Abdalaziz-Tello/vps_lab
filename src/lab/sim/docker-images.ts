// The Docker Hub official images the lab knows (Task 21): tags, sizes, what they print and serve.
// Text copies what the real images print; layer ids and digests are derived from the name so they stay stable.
import { sha256Hex } from '../core/sha256';
import nginxWelcome from '../seed/nginx/index.nginx-debian.html?raw';

export interface ImageDef {
  tags: string[];
  /** Other tag spellings Docker Hub has (`1.27.3-alpine`, `20.18`, ...). */
  tagRe?: RegExp;
  /** `docker images` SIZE of the default tag; `smallSize` for tags with alpine/slim in them. */
  size: string;
  smallSize?: string;
  layers: number;
  os: 'debian' | 'ubuntu' | 'alpine';
  exposes: number[];
  /** HTTP body when a published port reaches the image's own server. */
  serve?: (env: Record<string, string>) => string;
  serverHeader?: string;
  /** stdout of a one-shot image (hello-world). */
  run?: string;
  /** Environment variables of which at least one must be set; `missing(ts)` is the container's output when none is. */
  needsEnv?: string[];
  missing?: (ts: string) => string;
  /** The COMMAND column of `docker ps` and what runs when no command is given. */
  entry: string;
  /** Runs until stopped (a server), as opposed to a shell image that exits at once without a tty. */
  daemon?: boolean;
  /** Where the image keeps data (an anonymous volume is created for it, as the real image's VOLUME does). */
  dataDir?: string;
  version?: string;
}

const HELLO = `
Hello from Docker!
This message shows that your installation appears to be working correctly.

To generate this message, Docker took the following steps:
 1. The Docker client contacted the Docker daemon.
 2. The Docker daemon pulled the "hello-world" image from the Docker Hub.
    (amd64)
 3. The Docker daemon created a new container from that image which runs the
    executable that produces the output you are currently reading.
 4. The Docker daemon streamed that output to the Docker client, which sent it
    to your terminal.

To try something more ambitious, you can run an Ubuntu container with:
 $ docker run -it ubuntu bash

Share images, automate workflows, and more with a free Docker ID:
 https://hub.docker.com/

For more examples and ideas, visit:
 https://docs.docker.com/get-started/
`;

const POSTGRES_MISSING = `Error: Database is uninitialized and superuser password is not specified.
       You must specify POSTGRES_PASSWORD to a non-empty value for the
       superuser. For example, "-e POSTGRES_PASSWORD=password" on "docker run".

       You may also use "POSTGRES_HOST_AUTH_METHOD=trust" to allow all
       connections without a password. This is *not* recommended.

       See PostgreSQL documentation about "trust":
       https://www.postgresql.org/docs/current/auth-trust.html`;

const mysqlStamp = (ts: string): string => `${ts.replace('T', ' ').slice(0, 19)}+00:00`;
const MYSQL_VER = '9.1.0-1.el9';

export const IMAGES: Record<string, ImageDef> = {
  'hello-world': { tags: ['latest', 'linux'], size: '13.3kB', layers: 1, os: 'debian', exposes: [], run: HELLO, entry: '/hello' },
  nginx: {
    tags: ['latest', 'stable', 'mainline', 'alpine', '1.27', '1.27.3', '1.26'], tagRe: /^(?:1(?:\.\d+){0,2}(?:-(?:alpine|bookworm|perl))?|stable-alpine|mainline-alpine)$/,
    size: '192MB', smallSize: '47.9MB', layers: 7, os: 'debian', exposes: [80], serve: () => nginxWelcome, serverHeader: 'nginx/1.27.3',
    entry: '/docker-entrypoint.sh nginx -g daemon off;', daemon: true, version: '1.27.3',
  },
  node: {
    tags: ['latest', 'lts', '18', '20', '22', '20-alpine', '22-alpine', '18-alpine', '20-slim', '22-slim', 'alpine', 'slim'],
    tagRe: /^(?:\d+(?:\.\d+){0,2}(?:-(?:alpine|slim|bookworm|bookworm-slim|alpine3\.\d+))?|lts(?:-alpine|-slim)?|current|alpine|slim)$/,
    size: '1.12GB', smallSize: '135MB', layers: 7, os: 'debian', exposes: [], entry: 'docker-entrypoint.s…',
  },
  python: {
    tags: ['latest', '3', '3.11', '3.12', '3.13', '3.12-slim', '3.12-alpine', 'slim', 'alpine'], tagRe: /^(?:3(?:\.\d+){0,2}(?:-(?:alpine|slim|bookworm|slim-bookworm|alpine3\.\d+))?|slim|alpine)$/,
    size: '1.02GB', smallSize: '131MB', layers: 7, os: 'debian', exposes: [], entry: 'python3',
  },
  postgres: {
    tags: ['latest', '15', '16', '17', '16-alpine', '17-alpine', 'alpine'], tagRe: /^(?:1[2-7](?:\.\d+)?(?:-(?:alpine|bookworm))?|alpine)$/,
    size: '438MB', smallSize: '278MB', layers: 14, os: 'debian', exposes: [5432], needsEnv: ['POSTGRES_PASSWORD', 'POSTGRES_HOST_AUTH_METHOD'], missing: () => POSTGRES_MISSING,
    entry: 'docker-entrypoint.s…', daemon: true, dataDir: '/var/lib/postgresql/data', version: '17.2',
  },
  mysql: {
    tags: ['latest', '8', '8.0', '8.4', '9', 'lts', 'innovation'], tagRe: /^(?:[89](?:\.\d+){0,2}(?:-(?:debian|oracle))?|lts|innovation)$/,
    size: '797MB', layers: 10, os: 'debian', exposes: [3306, 33060], needsEnv: ['MYSQL_ROOT_PASSWORD', 'MYSQL_ALLOW_EMPTY_PASSWORD', 'MYSQL_RANDOM_ROOT_PASSWORD'],
    missing: (ts) => {
      const at = mysqlStamp(ts);
      return [
        `${at} [Note] [Entrypoint]: Entrypoint script for MySQL Server ${MYSQL_VER} started.`, `${at} [Note] [Entrypoint]: Switching to dedicated user 'mysql'`,
        `${at} [Note] [Entrypoint]: Entrypoint script for MySQL Server ${MYSQL_VER} started.`, `${at} [ERROR] [Entrypoint]: Database is uninitialized and password option is not specified`,
        '    You need to specify one of the following as an environment variable:', '    - MYSQL_ROOT_PASSWORD', '    - MYSQL_ALLOW_EMPTY_PASSWORD', '    - MYSQL_RANDOM_ROOT_PASSWORD',
      ].join('\n');
    },
    entry: 'docker-entrypoint.s…', daemon: true, dataDir: '/var/lib/mysql', version: '9.1.0',
  },
  redis: {
    tags: ['latest', '6', '7', '7-alpine', 'alpine'], tagRe: /^(?:[67](?:\.\d+){0,2}(?:-(?:alpine|bookworm))?|alpine)$/,
    size: '117MB', smallSize: '41.4MB', layers: 7, os: 'debian', exposes: [6379], entry: 'docker-entrypoint.s…', daemon: true, dataDir: '/data', version: '7.4.1',
  },
  ubuntu: { tags: ['latest', '24.04', '22.04', '20.04', 'noble', 'jammy'], tagRe: /^(?:2[024]\.04|noble|jammy|focal|rolling)$/, size: '78.1MB', layers: 1, os: 'ubuntu', exposes: [], entry: '/bin/bash' },
  alpine: { tags: ['latest', '3', '3.20', '3.19', '3.21'], tagRe: /^3(?:\.\d+){0,2}$/, size: '8.83MB', layers: 1, os: 'alpine', exposes: [], entry: '/bin/sh' },
  httpd: {
    tags: ['latest', '2', '2.4', 'alpine', '2.4-alpine'], tagRe: /^(?:2(?:\.\d+){0,2}(?:-(?:alpine|bookworm))?|alpine)$/,
    size: '148MB', smallSize: '59.6MB', layers: 5, os: 'debian', exposes: [80], serve: () => '<html><body><h1>It works!</h1></body></html>\n', serverHeader: 'Apache/2.4.62 (Unix)',
    entry: 'httpd-foreground', daemon: true, version: '2.4.62',
  },
};

export interface ImageRef { key: string; tag: string; repo: string }
export type RefResult = { ok: true; ref: ImageRef } | { ok: false; kind: 'format' | 'denied' | 'manifest'; repo: string; tag: string };

/** `nginx`, `nginx:1.27`, `docker.io/library/nginx:latest` → the catalog entry; failures say why Docker refuses. */
export function resolveImage(text: string): RefResult {
  const body = text.replace(/@sha256:[0-9a-f]{64}$/, '');
  const m = /^(?:(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\/)?(?:library\/)?([^:/]+(?:\/[^:/]+)*)(?::([^:/]+))?$/.exec(body);
  if (!m || /[A-Z]/.test(m[1]) || /^[-.]|[^a-z0-9._/-]/.test(m[1])) return { ok: false, kind: 'format', repo: text, tag: 'latest' };
  const repo = m[1];
  const tag = m[2] ?? 'latest';
  const def = IMAGES[repo];
  if (!def) return { ok: false, kind: 'denied', repo, tag };
  if (!def.tags.includes(tag) && !def.tagRe?.test(tag)) return { ok: false, kind: 'manifest', repo, tag };
  return { ok: true, ref: { key: repo, tag, repo } };
}

/** `docker images` SIZE for a repo:tag. */
export function sizeOf(key: string, tag: string): string {
  const d = IMAGES[key];
  return d.smallSize && /alpine|slim/.test(tag) ? d.smallSize : d.size;
}

export const hex = (seed: string, n = 12): string => sha256Hex(seed).slice(0, n);
export const imageId = (key: string, tag: string): string => hex(`image:${key}:${tag}`, 64);
export const digestOf = (key: string, tag: string): string => hex(`digest:${key}:${tag}`, 64);

/** The lines `docker pull` prints between the `Pulling from` line and the digest. */
export function layerLines(key: string, tag: string): string[] {
  const n = IMAGES[key].layers;
  return Array.from({ length: n }, (_, i) => `${hex(`layer:${key}:${tag}:${i}`)}: Pull complete `);
}

const p2 = (n: number): string => String(n).padStart(2, '0');
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const clock = (t: number): string => new Date(t).toISOString().slice(11, 19);
const ymd = (t: number, sep: string): string => { const d = new Date(t); return [d.getUTCFullYear(), p2(d.getUTCMonth() + 1), p2(d.getUTCDate())].join(sep); };

/** What a freshly started container of `key` writes to its log (empty for shells). */
export function startupLog(key: string, t: number): string[] {
  const d = new Date(t);
  switch (key) {
    case 'nginx': {
      const s = `${ymd(t, '/')} ${clock(t)}`;
      return [
        '/docker-entrypoint.sh: /docker-entrypoint.d/ is not empty, will attempt to perform configuration',
        '/docker-entrypoint.sh: Looking for shell scripts in /docker-entrypoint.d/',
        '/docker-entrypoint.sh: Launching /docker-entrypoint.d/10-listen-on-ipv6-by-default.sh',
        '10-listen-on-ipv6-by-default.sh: info: Getting the checksum of /etc/nginx/conf.d/default.conf',
        '10-listen-on-ipv6-by-default.sh: info: Enabled listen on IPv6 in /etc/nginx/conf.d/default.conf',
        '/docker-entrypoint.sh: Sourcing /docker-entrypoint.d/15-local-resolvers.envsh',
        '/docker-entrypoint.sh: Launching /docker-entrypoint.d/20-envsubst-on-templates.sh',
        '/docker-entrypoint.sh: Launching /docker-entrypoint.d/30-tune-worker-processes.sh',
        '/docker-entrypoint.sh: Configuration complete; ready for start up',
        `${s} [notice] 1#1: using the "epoll" event method`,
        `${s} [notice] 1#1: nginx/${IMAGES.nginx.version}`,
        `${s} [notice] 1#1: built by gcc 12.2.0 (Debian 12.2.0-14)`,
        `${s} [notice] 1#1: OS: Linux 6.8.0-49-generic`,
        `${s} [notice] 1#1: getrlimit(RLIMIT_NOFILE): 1048576:1048576`,
        `${s} [notice] 1#1: start worker processes`,
        `${s} [notice] 1#1: start worker process 29`,
      ];
    }
    case 'httpd': {
      const fqdn = "AH00558: httpd: Could not reliably determine the server's fully qualified domain name, using 172.17.0.2. Set the 'ServerName' directive globally to suppress this message";
      const at = `[${DAY[d.getUTCDay()]} ${MON[d.getUTCMonth()]} ${p2(d.getUTCDate())} ${clock(t)}.000000 ${d.getUTCFullYear()}]`;
      return [fqdn, fqdn, `${at} [mpm_event:notice] [pid 1:tid 1] AH00489: Apache/2.4.62 (Unix) configured -- resuming normal operations`, `${at} [core:notice] [pid 1:tid 1] AH00094: Command line: 'httpd -D FOREGROUND'`];
    }
    case 'postgres': {
      const p = `${ymd(t, '-')} ${clock(t)}.000 UTC [1]`;
      return [
        'The files belonging to this database system will be owned by user "postgres".', 'This user must also own the server process.', '',
        'The database cluster will be initialized with locale "en_US.utf8".', 'The default database encoding has accordingly been set to "UTF8".', 'The default text search configuration will be set to "english".', '',
        'Data page checksums are disabled.', '', 'fixing permissions on existing directory /var/lib/postgresql/data ... ok', 'creating subdirectories ... ok',
        'selecting dynamic shared memory implementation ... posix', 'selecting default "max_connections" ... 100', 'selecting default "shared_buffers" ... 128MB', 'selecting default time zone ... Etc/UTC',
        'creating configuration files ... ok', 'running bootstrap script ... ok', 'performing post-bootstrap initialization ... ok', 'syncing data to disk ... ok', '', '',
        'Success. You can now start the database server using:', '', '    pg_ctl -D /var/lib/postgresql/data -l logfile start', '', 'waiting for server to start....', 'done', 'server started', 'CREATE DATABASE', '',
        '/usr/local/bin/docker-entrypoint.sh: ignoring /docker-entrypoint-initdb.d/*', '', 'waiting for server to shut down...', 'done', 'server stopped', '',
        'PostgreSQL init process complete; ready for start up.', '',
        `${p} LOG:  starting PostgreSQL ${IMAGES.postgres.version} (Debian 17.2-1.pgdg120+1) on x86_64-pc-linux-gnu, compiled by gcc (Debian 12.2.0-14) 12.2.0, 64-bit`,
        `${p} LOG:  listening on IPv4 address "0.0.0.0", port 5432`, `${p} LOG:  listening on IPv6 address "::", port 5432`,
        `${p} LOG:  listening on Unix socket "/var/run/postgresql/.s.PGSQL.5432"`,
        `${ymd(t, '-')} ${clock(t)}.000 UTC [29] LOG:  database system was shut down at ${ymd(t, '-')} ${clock(t)} UTC`,
        `${p} LOG:  database system is ready to accept connections`,
      ];
    }
    case 'mysql': {
      const note = (txt: string) => `${ymd(t, '-')} ${clock(t)}+00:00 [Note] [Entrypoint]: ${txt}`;
      const sys = (txt: string) => `${ymd(t, '-')}T${clock(t)}.000000Z ${txt}`;
      return [
        note(`Entrypoint script for MySQL Server ${MYSQL_VER} started.`), note("Switching to dedicated user 'mysql'"), note(`Entrypoint script for MySQL Server ${MYSQL_VER} started.`), note('Initializing database files'),
        sys('0 [System] [MY-015017] [Server] MySQL Server Initialization - start.'), sys('0 [System] [MY-010116] [Server] /usr/sbin/mysqld (mysqld 9.1.0) starting as process 1'),
        sys('0 [System] [MY-015018] [Server] MySQL Server Initialization - end.'), note('Database files initialized'), note('Starting temporary server'),
        note('Temporary server started.'), note('MySQL init process done. Ready for start up.'),
        sys("0 [System] [MY-010931] [Server] /usr/sbin/mysqld: ready for connections. Version: '9.1.0'  socket: '/var/run/mysqld/mysqld.sock'  port: 3306  MySQL Community Server - GPL."),
      ];
    }
    case 'redis': {
      const at = `${p2(d.getUTCDate())} ${MON[d.getUTCMonth()]} ${d.getUTCFullYear()} ${clock(t)}.000`;
      return [
        `1:C ${at} # oO0OoO0OoO0Oo Redis is starting oO0OoO0OoO0Oo`,
        `1:C ${at} * Redis version=${IMAGES.redis.version}, bits=64, commit=00000000, modified=0, pid=1, just started`,
        `1:M ${at} * Running mode=standalone, port=6379.`,
        `1:M ${at} * Ready to accept connections tcp`,
      ];
    }
    default: return [];
  }
}

/** One nginx access-log line (what `docker logs` shows for a request that reached the container). */
export function accessLine(t: number, method: string, path: string, status: number, bytes: number, agent: string): string {
  const d = new Date(t);
  return `172.17.0.1 - - [${p2(d.getUTCDate())}/${MON[d.getUTCMonth()]}/${d.getUTCFullYear()}:${clock(t)} +0000] "${method} ${path} HTTP/1.1" ${status} ${bytes} "-" "${agent}" "-"`;
}
