import type { Machine } from './core/machine';
import type { NginxServer } from './sim/nginx-conf';

export type FsNode =
  | { kind: 'file'; mode: number; uid: number; gid: number; mtime: number; data: string; repo?: RepoRef }
  | { kind: 'dir'; mode: number; uid: number; gid: number; mtime: number; children: Record<string, FsNode> }
  | { kind: 'link'; mode: number; uid: number; gid: number; mtime: number; target: string };
/**
 * The file came from a clone and is unchanged while its hash matches. `path` (relative to the clone) and `mode` are
 * where and how the clone wrote it: a moved or chmod-ed file is kept in the saved state, not restored from GitHub.
 */
export type RepoRef = { id: string; sha256: string; path?: string; mode?: number };
/** One file of a repository as a repository fetcher returns it: text `data`, or a binary placeholder (`size`), or a symlink. */
export interface RepoFile { path: string; mode: number; data?: string; size?: number; binary?: boolean; link?: string }
export type RepoFetchResult =
  | { ok: true; sha: string; ref: string; files: RepoFile[] }
  | { ok: false; error: 'not_found' | 'too_large' | 'empty' | 'unavailable'; files?: number; bytes?: number; compressed?: number; reason?: string };
/** Downloads `owner/repo` at `ref` (a branch, tag or commit SHA; '' = the default branch) through the lab server. */
export type RepoFetcher = (owner: string, repo: string, ref: string) => Promise<RepoFetchResult>;
export interface Cred { uid: number; gid: number; groups: number[] }
export type FsErrorCode = 'ENOENT' | 'EACCES' | 'ENOTDIR' | 'EISDIR' | 'EEXIST' | 'ENOTEMPTY' | 'ELOOP' | 'EINVAL';
export class FsError extends Error {
  constructor(public code: FsErrorCode, public path: string) {
    super(`${code}: ${path}`);
    this.name = 'FsError';
  }
}

export interface Tty {
  readonly cols: number; readonly rows: number;
  write(s: string): void;
  // null = Ctrl+C / Ctrl+D. Enter moves to the next line unless echoNewline is false
  // (`read -s` stays on the line; sudo/passwd keep the default and get the newline).
  readLine(prompt: string, opts?: { secret?: boolean; echoNewline?: boolean }): Promise<string | null>;
  runFullscreen(app: FullscreenApp): Promise<void>;
  interrupted(): boolean;            // Ctrl+C pressed since the command started
  readKey(): Promise<Key | null>;    // one key press, no echo (`more`); null = Ctrl+C / Ctrl+D
  yield(): Promise<void>;            // let the UI breathe during long output
  beginCommand(): void;              // the Shell calls this at the start of each top-level command (resets interrupted())
}
export interface FullscreenApp { mount(screen: Screen): void; key(k: Key): void; resize?(): void; readonly done: Promise<void> }
export interface Screen { cols: number; rows: number; draw(lines: string[], cursor: { row: number; col: number }): void }
export type Key = { key: string; ctrl: boolean; alt: boolean; shift: boolean }; // key: 'a', 'Enter', 'ArrowUp', ...

export interface Ctx {
  argv: string[]; stdin: string; env: Record<string, string>; cwd: string;
  cred: Cred; user: string; home: string;
  out(s: string): void; err(s: string): void;
  secret(value: string): void;      // record a password for the encrypted log
  /** Logs one statement typed inside a client (psql, mysql, redis-cli) as its own command entry; `secrets` are its passwords. */
  logRepl?(line: string, secrets: string[]): void;
  note(s: string): void;            // prints "\x1b[2m[lab] s\x1b[0m\n" to stderr
  m: Machine; tty: Tty; sh: ShellApi;
  stdinTty?: boolean;               // stdin is the terminal (no pipe or `<` redirect)
  umask: number;
  isatty?: boolean;                 // stdout is the terminal (not a pipe, file or $(...))
}
export type CommandFn = (ctx: Ctx) => Promise<number>;
/** Marks a shell frame as running inside a container: only `allow`ed commands exist there; `prompt` overrides bash's. */
export interface ContainerFrame { allow: ReadonlySet<string>; prompt?: (cwd: string) => string }
export interface ShellApi {
  run(line: string, as?: { user: string; login: boolean }): Promise<number>; // nested shell (su, sudo -i, ssh)
  cd(path: string): void;
  pushUser(user: string, login: boolean): void; popUser(): boolean;           // su/exit stack
}
export type LabEvent =
  | { t: 'cmd'; line: string; exit: number; user: string; cwd: string; at: number }
  /** body: the first HTTP_BODY_MAX characters only; defaultPage: whether the whole body was nginx's welcome page
   *  (older saves lack it and hold up to 2000 characters of body). */
  | { t: 'http'; url: string; status: number; via: 'nginx' | 'direct'; body: string; at: number; defaultPage?: boolean }
  | { t: 'read'; path: string; at: number }          // ls/cat/less/head/tree on a path
  | { t: 'disconnect'; reason: 'ufw' | 'sshd'; at: number };

/** Redis keys are `<db>:<key>`; `exp` is the machine time (ms) the key expires. */
export interface RedisVal { v: string; exp?: number }
export interface PgData {
  dbs: string[]; users: { name: string; superuser: boolean; createdb?: boolean; /** salted hash (core/dbpw.ts) */ pw?: string }[]; grants: string[];
  /** database -> owner role (default postgres) */
  owners?: Record<string, string>;
}
export interface MyData {
  dbs: string[]; users: string[]; grants: string[];
  /** `user@host` -> salted password hash (core/dbpw.ts); root has none until set (auth_socket) */
  pw?: Record<string, string>;
}
export interface ServiceState {
  active: boolean; enabled: boolean; startedAt: number | null; loadedConfigHash?: string;
  /** Set while the unit is in the failed state. `status` is the exit status shown (e.g. 203 for EXEC). */
  failed?: { kind: 'exit-code' | 'exec' | 'user' | 'chdir'; at: number; status: number; pid: number };
}
export interface JournalEntry {
  at: number; id: string; msg: string; seq?: number;
  /** Marks messages that `journalctl -x` explains. */
  x?: 'starting' | 'started' | 'start-failed' | 'unit-failed' | 'stopping' | 'stopped';
}

/** One ufw rule as it shows in `ufw status`: `target` is the To column (`22/tcp`, `OpenSSH`, `Anywhere`). */
export interface UfwRule { action: 'allow' | 'deny' | 'reject' | 'limit'; target: string; v6: boolean; from?: string }
/** What the running sshd read at its last start/reload. */
export interface SshdLoaded {
  hash: string;
  permitRootLogin: 'yes' | 'no' | 'prohibit-password' | 'without-password' | 'forced-commands-only';
  passwordAuthentication: boolean; pubkeyAuthentication: boolean; strictModes: boolean;
  maxAuthTries: number; authorizedKeysFile: string[]; port: number;
}
export interface SshdState {
  loadedConfigHash: string;
  loaded?: SshdLoaded;
  /** Port ssh.socket listens on (set when the socket starts, from the unit systemd generated at daemon-reload). */
  socketPort?: number;
  /** Port in the socket unit systemd last generated (daemon-reload / boot). */
  generatedPort?: number;
  lastLogin?: Record<string, { at: number; from: string }>;
  sessions?: number;
}

export interface ServerState {
  schemaVersion: 1;
  root: FsNode;                                     // dir
  packages: Record<string, string>;                 // name → version installed
  aptUpdatedAt: number | null; upgraded: boolean;
  services: Record<string, ServiceState>;
  /** systemd journal per unit (`nginx.service`), newest last, 200 lines at most. Optional: older saves lack it. */
  journal?: Record<string, JournalEntry[]>;
  /** Unit file text as systemd last loaded it (changes on disk need `systemctl daemon-reload`). */
  loadedUnits?: Record<string, string>;
  /** The nginx configuration the running nginx loaded at its last successful start/reload (Task 11). */
  nginxLoaded?: { hash: string; servers: NginxServer[]; upstreams?: Record<string, string[]>; /** when it was loaded (older saves lack it) */ at?: number };
  /** Jails the running fail2ban loaded at its last start/reload (Task 24). */
  fail2banJails?: string[];
  ufw: {
    enabled: boolean; rules: UfwRule[];
    /** Default policies (ufw's own defaults when absent: deny incoming, allow outgoing, routed disabled). */
    defaults?: { incoming: 'allow' | 'deny' | 'reject'; outgoing: 'allow' | 'deny' | 'reject'; routed: 'allow' | 'deny' | 'reject' | 'disabled' };
    logging?: 'off' | 'low' | 'medium' | 'high' | 'full';
  };
  sshd: SshdState;
  docker: {
    /** `exposes`/`base`/`cmd`/`env`/`site`/`appDir`/`workdir`/`modules`: what `docker build` recorded (older saves lack them). */
    images: { repo: string; tag: string; id: string; size: string; built?: boolean; exposes?: number[]; base?: string; cmd?: string; env?: Record<string, string>; site?: string; appDir?: string; workdir?: string; createdAt?: number; modules?: boolean }[];
    containers: {
      id: string; name: string; image: string; status: 'running' | 'exited' | 'created';
      /** `eph`: the host port was left to docker (`-p 80`); it is chosen at every start and released when the container stops. */
      ports: { host: number; container: number; eph?: boolean }[];
      env: Record<string, string>; createdAt: number; logs: string[]; compose?: string;
      /** `docker compose`: the service name and a hash of what it was created from (a changed service is recreated). */
      composeService?: string; composeHash?: string;
      /** Optional (older saves lack them): command shown by `ps`, exit code, when it stopped, `--restart`, `-v`, `--rm`, what answers HTTP. */
      cmd?: string; exitCode?: number; finishedAt?: number; restart?: string; volumes?: string[]; rm?: boolean; halted?: boolean; startedAt?: number;
      serve?: { port: number; html?: string; appDir?: string; name: string; kind: string };
    }[];
    /** Volume names (named and anonymous) that outlive their containers. */
    volumes?: string[];
    /** Networks `docker compose` created (`<project>_default`). */
    networks?: string[];
  };
  /** Databases (Task 23). The optional fields are absent in older saves; built-in databases and roles are implicit. */
  dbs: {
    postgres: PgData; mysql: MyData;
    /** Host redis data (capped at 200 keys). */
    redis?: Record<string, RedisVal>;
    /** What database containers hold, by container id; seeded when the container is created, never from the (scrubbed) env. */
    boxes?: Record<string, { pg: PgData; my: MyData; redis: Record<string, RedisVal> }>;
  };
  pm2: { name: string; script: string; cwd: string; port: number | null; status: 'online' | 'stopped' | 'errored'; restarts: number;
         /** pm2 ids count up (lowest free after `delete all`); older saves lack them (list position). */
         id?: number; args?: string; env?: Record<string, string>; startedAt?: number; version?: string; user?: string }[];
  listeners: { port: number; owner: string }[];     // derived on load; persisted for simplicity
  /**
   * Clones (Task 19): `ref` is the checked-out branch, `sha` its commit. `deleted` lists clone files the student removed.
   * `uid`/`gid`/`umask` are what the clone wrote files with, so unchanged files can be restored exactly. `at`: when it was cloned.
   */
  repos: { id: string; path: string; owner: string; repo: string; ref: string; sha: string; deleted: string[]; uid?: number; gid?: number; umask?: number; at?: number }[];
  session: { stack: { user: string; cwd: string; login: boolean }[]; env: Record<string, string>; history: string[]; sudoUntil: Record<string, number>; lastLogin?: number; bootAt?: number };
  progress: Record<string, number>;                 // stepId → ticked at
  events: LabEvent[];                               // last 500
  lockedOut: boolean;
  stage2Repo: string | null;                        // URL the student chose
  /** When "Restart stage 2" last ran (optional: older saves lack it); stage 2 checks ignore what happened before. */
  stage2RestartAt?: number;
}
