// OpenSSH in the lab: sshd (-t/-T and the ssh.service/ssh.socket hooks), the ssh client for this server,
// ssh-keygen, ssh-copy-id, and canReconnect() for the page's Reconnect button.
// The loaded sshd configuration (m.s.sshd.loaded) is what logins use; editing the file changes nothing
// until ssh is restarted or reloaded (and a new Port needs daemon-reload + restart of ssh.socket on 24.04).
import type { Ctx } from '../types';
import { FsError } from '../types';
import type { Machine } from '../core/machine';
import { register } from '../shell/registry';
import { checkPassword, credOf, getShadow, getUser, listUsers } from '../core/users';
import { resolveHost, SERVER_IP } from '../sim/http';
import { effectiveSshd, loadedSshd, parseSshd, applyLoaded, refreshLock, sshPort, sshListening, syncSshListener, SSHD_CONFIG } from '../sim/sshd';
import { CLIENT_IP, portAllowed } from '../sim/ufw-rules';
import {
  HOST_BLOB, HOST_FP, TYPE_LABEL, decodePrivate, encodePrivate, fingerprint, hashHost, knownHostsMatch,
  makeBlob, parsePubLine, passMatches, pubLine, randomart,
} from '../sim/sshkeys';
import type { KeyInfo, KeyType } from '../sim/sshkeys';
import { onDaemonReload, registerServiceHooks } from './services';
import { SD, journalAdd } from './journal';
import { onReboot, hostnameOf, strftime } from './system';
import { shellOf } from './session';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const VERSION = 'OpenSSH_9.6p1 Ubuntu-3ubuntu13.5, OpenSSL 3.0.13 30 Jan 2024\n';
const UNIT = 'ssh.service';
export { CLIENT_IP };

const SSH_USAGE = `usage: ssh [-46AaCfGgKkMNnqsTtVvXxYy] [-B bind_interface] [-b bind_address]
           [-c cipher_spec] [-D [bind_address:]port] [-E log_file]
           [-e escape_char] [-F configfile] [-I pkcs11] [-i identity_file]
           [-J destination] [-L address] [-l login_name] [-m mac_spec]
           [-O ctl_cmd] [-o option] [-p port] [-Q query_option] [-R address]
           [-S ctl_path] [-W host:port] [-w local_tun[:remote_tun]]
           destination [command [argument ...]]
`;

const dirname = (p: string): string => p.slice(0, p.lastIndexOf('/')) || '/';

// ---------- logging ----------

export function authLog(m: Machine, pid: number, msg: string): void {
  const iso = `${strftime('%Y-%m-%dT%H:%M:%S', m.now())}.000000+00:00`;
  try {
    if (!m.fs.exists('/var/log/auth.log')) { m.fs.writeFile('/var/log/auth.log', '', ROOT, { mode: 0o640 }); m.fs.chown('/var/log/auth.log', 0, 4, ROOT); }
    m.fs.appendLog('/var/log/auth.log', `${iso} ${hostnameOf(m)} sshd[${pid}]: ${msg}\n`, ROOT);
  } catch { /* no /var/log */ }
}

function slog(m: Machine, pid: number, msg: string): void {
  journalAdd(m, UNIT, `sshd[${pid}]`, msg);
  authLog(m, pid, msg);
}

interface Conn { pid: number; port: number; ip: string }
function newConn(m: Machine, ip: string): Conn {
  const n = (m.s.sshd.sessions = (m.s.sshd.sessions ?? 0) + 1);
  return { pid: 1150 + n * 13, port: 40000 + (Math.floor(m.now() / 1000) % 20000) + n, ip };
}

// ---------- server side: keys and modes ----------

interface PwLike { name: string; uid: number; home: string }

/** `bad ownership or modes for file/directory X` as sshd's StrictModes reports it, or null. */
function strictProblem(m: Machine, file: string, pw: PwLike): string | null {
  const bad = (p: string): boolean => {
    try { const n = m.fs.stat(p); return (n.uid !== 0 && n.uid !== pw.uid) || (n.mode & 0o022) !== 0; } catch { return false; }
  };
  if (bad(file)) return `bad ownership or modes for file ${file}`;
  let dir = dirname(file);
  for (let i = 0; i < 40; i++) {
    if (bad(dir)) return `bad ownership or modes for directory ${dir}`;
    if (dir === pw.home || dir === '/') break;
    dir = dirname(dir);
  }
  return null;
}

/**
 * A normal user's authorized_keys that sshd's StrictModes would refuse (group/world-writable, another user's), or that
 * root still owns so the user cannot manage it. Reads the server's own files even inside a container shell.
 */
export function looseSshKeys(m: Machine): boolean {
  const inside = m.fs;
  m.fs = m.hostFs;
  try {
    return listUsers(m.fs).some((u) => {
      if (u.uid < 1000 || u.uid >= 65534) return false;
      const file = `${u.home}/.ssh/authorized_keys`;
      if (!m.fs.exists(file)) return false;
      if (strictProblem(m, file, u)) return true;
      return [file, dirname(file)].some((p) => { try { return m.fs.stat(p).uid !== u.uid; } catch { return false; } });
    });
  } finally { m.fs = inside; }
}

function keyFilesOf(pw: PwLike, patterns: string[]): string[] {
  return patterns.map((p) => {
    const x = p.replace(/%%/g, '%').replace(/%h/g, pw.home).replace(/%u/g, pw.name);
    return x.startsWith('/') ? x : `${pw.home}/${x}`;
  });
}

/** Is this public key in the user's authorized_keys (honouring StrictModes of the loaded config)? */
function keyAuthorized(m: Machine, pw: PwLike, blob: string): { ok: boolean; refused?: string } {
  const L = loadedSshd(m);
  for (const f of keyFilesOf(pw, L.authorizedKeysFile)) {
    if (!m.fs.exists(f)) continue;
    if (L.strictModes) { const p = strictProblem(m, f, pw); if (p) return { ok: false, refused: `Authentication refused: ${p}` }; }
    let text: string;
    try { text = m.fs.readFile(f, ROOT); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim() || line.trim().startsWith('#')) continue;
      if (parsePubLine(line)?.blob === blob) return { ok: true };
    }
  }
  return { ok: false };
}

const rootAllowed = (m: Machine, how: 'publickey' | 'password'): boolean => {
  const p = loadedSshd(m).permitRootLogin;
  return p === 'yes' || (how === 'publickey' && (p === 'prohibit-password' || p === 'without-password'));
};

const hasUsablePassword = (m: Machine, user: string): boolean => /^\$/.test(getShadow(m.fs, user)?.hash ?? '');

/** Which users could log in with the given means (used for the Reconnect button). */
function loginPossible(m: Machine, user: string, laptopBlobs: string[], laptopPassword: boolean): { ok: boolean; reason: string } {
  const L = loadedSshd(m);
  const pw = getUser(m.fs, user);
  if (!pw) return { ok: false, reason: `${user}: Permission denied (publickey).` };
  if (/\/(nologin|false)$/.test(pw.shell)) return { ok: false, reason: 'account is not available (nologin shell)' };
  if (user === 'root' && L.permitRootLogin === 'no') return { ok: false, reason: 'root login is disabled (PermitRootLogin no)' };
  if (L.pubkeyAuthentication && rootAllowedOrUser(m, user, 'publickey') && laptopBlobs.some((b) => keyAuthorized(m, pw, b).ok)) return { ok: true, reason: '' };
  if (L.passwordAuthentication && laptopPassword && hasUsablePassword(m, user) && rootAllowedOrUser(m, user, 'password')) return { ok: true, reason: '' };
  return { ok: false, reason: L.passwordAuthentication ? 'no authorized key and no usable password' : 'no authorized key for this user and PasswordAuthentication is no' };
}
const rootAllowedOrUser = (m: Machine, user: string, how: 'publickey' | 'password'): boolean => user !== 'root' || rootAllowed(m, how);

export interface ReconnectCheck {
  /** The user the page reconnects as: whoever opened the connection (the bottom of the session stack). */
  user: string;
  ok: boolean;
  reason: string;
  /** What `ssh` would print on a laptop. */
  message: string;
  /** Why it failed: the firewall (timeout) or sshd itself (refused, kex error, permission denied). */
  blockedBy?: 'ufw' | 'sshd';
  /** Users that can log in right now (what the page offers when `ok` is false). */
  offers: string[];
}

/**
 * Can the student get back in? Everything is derived from the current state, nothing is cached: the firewall for
 * `port`, what ssh listens on (socket port, after daemon-reload + restart or boot), the sshd that is running, and
 * the LOADED sshd config. The laptop is assumed to hold the provider's root key (root works unless PermitRootLogin
 * is no) plus any key made with ssh-keygen as root in the lab; password logins count when the loaded config allows them.
 */
export function canReconnect(m: Machine, port = 22): ReconnectCheck {
  const user = m.s.session.stack[0]?.user ?? 'root';
  const laptop = laptopKeys(m);
  const L = loadedSshd(m);
  const offers = listUsers(m.fs).filter((u) => (u.uid === 0 || u.uid >= 1000) && u.name !== 'nobody')
    .filter((u) => (u.name === 'root' ? L.permitRootLogin !== 'no' : true))
    .filter((u) => u.name === 'root' || loginPossible(m, u.name, laptop, true).ok).map((u) => u.name);
  const base = { user, offers };
  const methods = `publickey${L.passwordAuthentication ? ',password' : ''}`;
  if (!portAllowed(m, port)) return { ...base, ok: false, blockedBy: 'ufw', reason: 'ufw is blocking the ssh port', message: `ssh: connect to host ${SERVER_IP} port ${port}: Connection timed out` };
  if (!sshListening(m) || port !== sshPort(m)) return { ...base, ok: false, blockedBy: 'sshd', reason: 'nothing is listening on that port', message: `ssh: connect to host ${SERVER_IP} port ${port}: Connection refused` };
  if (!m.s.services.ssh?.active && effectiveSshd(m.fs).errors.length) return { ...base, ok: false, blockedBy: 'sshd', reason: 'sshd cannot start: its configuration is invalid', message: 'kex_exchange_identification: Connection closed by remote host' };
  if (user === 'root') {
    if (L.permitRootLogin === 'no') return { ...base, ok: false, blockedBy: 'sshd', reason: 'root login is disabled (PermitRootLogin no)', message: `root@${SERVER_IP}: Permission denied (${methods}).` };
    return { ...base, ok: true, reason: '', message: '' };
  }
  const r = loginPossible(m, user, laptop, true);
  return { ...base, ok: r.ok, blockedBy: r.ok ? undefined : 'sshd', reason: r.reason, message: r.ok ? '' : `${user}@${SERVER_IP}: Permission denied (${methods}).` };
}

/**
 * The student's session ended (exit/logout, reboot) and the page reconnects. When ssh cannot be reached this is the
 * moment of the lockout: it emits `{t:'disconnect'}` (reason 'ufw' for the firewall, 'sshd' otherwise) and the caller
 * prints `message`, then offers only the provider console (`Shell.reconnect('root', { console: true })`).
 */
export function tryReconnect(m: Machine, port = 22): ReconnectCheck {
  const c = canReconnect(m, port);
  if (!c.ok) m.emit({ t: 'disconnect', reason: c.blockedBy === 'ufw' ? 'ufw' : 'sshd', at: m.now() });
  return c;
}

/** Public-key blobs of the keys the student made as root in the lab (the stand-in for the laptop's keys). */
function laptopKeys(m: Machine): string[] {
  const out: string[] = [];
  try {
    for (const n of m.fs.readdir('/root/.ssh', ROOT).filter((x) => x.endsWith('.pub'))) {
      const k = parsePubLine(m.fs.readFile(`/root/.ssh/${n}`, ROOT));
      if (k) out.push(k.blob);
    }
  } catch { /* no keys */ }
  return out;
}

/** MOTD plus the `Last login:` line for a fresh login of `user` (records it for next time). */
export function loginBanner(m: Machine, user: string, from: string): string {
  let motd = '';
  for (const f of ['/run/motd.dynamic', '/etc/motd']) { try { motd += m.fs.readFile(f, ROOT); } catch { /* none */ } }
  if (motd && !motd.endsWith('\n')) motd += '\n';
  const ll = (m.s.sshd.lastLogin ??= {});
  const prev = ll[user];
  ll[user] = { at: m.now(), from };
  return motd + (prev ? `Last login: ${strftime('%a %b %e %H:%M:%S %Y', prev.at)} from ${prev.from}\n` : '');
}

// ---------- sshd ----------

registerServiceHooks('ssh', {
  unit: `${UNIT} - OpenBSD Secure Shell server`,
  validate: (m) => { const e = effectiveSshd(m.fs).errors; return e.length ? e.join('\n') : null; },
  onStart: (m) => { applyLoaded(m); syncSshListener(m); },
  onReload: (m) => { applyLoaded(m); return null; },
  onStop: (m) => {
    // systemd calls onStop before the unit goes inactive: without the socket the listener goes with sshd
    if (!m.s.services['ssh.socket']?.active) m.s.listeners = m.s.listeners.filter((l) => l.owner !== 'sshd');
  },
});

registerServiceHooks('ssh.socket', {
  unit: 'ssh.socket - OpenBSD Secure Shell server socket',
  onStart: (m) => { m.s.sshd.socketPort = m.s.sshd.generatedPort ?? 22; syncSshListener(m); refreshLock(m); },
  onStop: (m) => {
    m.s.listeners = m.s.listeners.filter((l) => l.owner !== 'sshd');
    if (m.s.services.ssh?.active) m.s.listeners.unshift({ port: loadedSshd(m).port, owner: 'sshd' });
    refreshLock(m);
  },
});

/** Port in the socket systemd generates from sshd_config at daemon-reload and at boot. */
function regenerateSocket(m: Machine): void {
  const e = effectiveSshd(m.fs);
  if (e.errors.length) return;
  m.s.sshd.generatedPort = e.port;
  const dir = '/run/systemd/generator/ssh.socket.d';
  try {
    if (e.port !== 22) {
      m.fs.mkdir(dir, ROOT, { parents: true });
      m.fs.writeFile(`${dir}/addresses.conf`, `# Automatically generated by sshd-socket-generator\n\n[Socket]\nListenStream=\nListenStream=0.0.0.0:${e.port}\nListenStream=[::]:${e.port}\nBindIPv6Only=ipv6-only\n`, ROOT);
    } else if (m.fs.exists(`${dir}/addresses.conf`)) m.fs.unlink(`${dir}/addresses.conf`, ROOT);
  } catch { /* /run missing */ }
}
onDaemonReload((m) => { regenerateSocket(m); refreshLock(m); });
onReboot((m) => {
  regenerateSocket(m);
  m.s.sshd.socketPort = m.s.sshd.generatedPort ?? 22;
  if (m.s.services.ssh?.active) applyLoaded(m);
  syncSshListener(m);
  refreshLock(m);
});

async function sshd(ctx: Ctx): Promise<number> {
  const a = ctx.argv.slice(1);
  let test = false, dump = false, file = SSHD_CONFIG;
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (t === '-t') test = true;
    else if (t === '-T') dump = true;
    else if (t === '-f') file = ctx.m.fs.resolve(ctx.cwd, a[++i] ?? '');
    else if (t === '-V' || t === '--version') { ctx.err(VERSION); return 0; }
    else if (t === '-D' || t === '-d' || t === '-e' || t === '-q' || t === '-4' || t === '-6' || t === '-o' || t === '-h' || t === '-p' || t === '-b' || t === '-c' || t === '-E' || t === '-g' || t === '-i' || t === '-u' || t === '-C' || t === '-k') { ctx.note(`option ${t} is not simulated in this lab`); return 0; }
    else { ctx.err(`sshd: invalid option -- '${t.replace(/^-+/, '')}'\nusage: sshd [-46DdeGiqTtV] [-C connection_spec] [-c host_cert_file]\n            [-E log_file] [-f config_file] [-g login_grace_time]\n            [-h host_key_file] [-o option] [-p port] [-u len]\n`); return 1; }
  }
  if (!test && !dump) { ctx.err('sshd re-exec requires execution with an absolute path\n'); return 1; }
  const p = parseSshd(ctx.m.fs, file);
  if (p.errors.length) { ctx.err(p.errors.join('\n') + '\n'); return 255; }
  if (ctx.cred.uid !== 0) { ctx.err('sshd: no hostkeys available -- exiting.\n'); return 1; }
  if (dump) {
    const e = effectiveSshd(ctx.m.fs);
    ctx.out([`port ${e.port}`, `permitrootlogin ${e.permitRootLogin}`, `pubkeyauthentication ${e.pubkeyAuthentication ? 'yes' : 'no'}`,
      `passwordauthentication ${e.passwordAuthentication ? 'yes' : 'no'}`, `strictmodes ${e.strictModes ? 'yes' : 'no'}`, `maxauthtries ${e.maxAuthTries}`,
      `authorizedkeysfile ${e.authorizedKeysFile.join(' ')}`].join('\n') + '\n');
    ctx.note('sshd -T prints a shortened list in this lab (the options that matter for the course)');
  }
  return 0;
}
register('sshd', sshd, { pkg: 'openssh-server', path: '/usr/sbin/sshd' });

// ---------- client keys ----------

interface Identity { path: string; key: KeyInfo }

function loadIdentities(ctx: Ctx, explicit: string[], quiet: boolean): Identity[] {
  const out: Identity[] = [];
  const paths = explicit.length ? explicit.map((p) => ctx.m.fs.resolve(ctx.cwd, p)) : ['id_rsa', 'id_ecdsa', 'id_ed25519'].map((n) => `${ctx.home}/.ssh/${n}`);
  for (const path of paths) {
    let text: string;
    try { text = ctx.m.fs.readFile(path, ctx.cred); } catch (e) {
      if (explicit.length && !quiet) ctx.err(`Warning: Identity file ${path} not accessible: ${e instanceof FsError && e.code === 'EACCES' ? 'Permission denied' : 'No such file or directory'}.\n`);
      continue;
    }
    const mode = ctx.m.fs.stat(path).mode & 0o777;
    if (mode & 0o077) {
      ctx.err(`@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@         WARNING: UNPROTECTED PRIVATE KEY FILE!          @\n@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\nPermissions 0${mode.toString(8)} for '${path}' are too open.\nIt is required that your private key files are NOT accessible by others.\nThis private key will be ignored.\nLoad key "${path}": bad permissions\n`);
      continue;
    }
    const key = decodePrivate(text);
    if (!key) { ctx.err(`Load key "${path}": invalid format\n`); continue; }
    out.push({ path, key });
  }
  return out;
}

// ---------- ssh client ----------

interface ConnOpts {
  user: string; hostArg: string; ip: string; port: number;
  identities: string[]; pubkey: boolean; password: boolean;
  strictHost: 'ask' | 'no'; knownHosts: string | null; quiet: boolean;
}
interface Session { conn: Conn; ip: string }

/** Reachability and host key; prints ssh's own errors. Returns null when the connection did not happen. */
async function reach(ctx: Ctx, o: ConnOpts, phase: 'ssh' | 'copy-id'): Promise<Session | null> {
  const m = ctx.m;
  const refused = (): null => { ctx.err(phase === 'copy-id' ? `/usr/bin/ssh-copy-id: ERROR: ssh: connect to host ${o.hostArg} port ${o.port}: Connection refused\n\n` : `ssh: connect to host ${o.hostArg} port ${o.port}: Connection refused\n`); return null; };
  if (!sshListening(m) || o.port !== sshPort(m)) return refused();
  const conn = newConn(m, o.ip);
  // socket activation: connecting starts sshd again if the service is down
  if (!m.s.services.ssh?.active) {
    const errs = effectiveSshd(m.fs).errors;
    if (errs.length) {
      for (const l of errs) slog(m, conn.pid, l);
      ctx.err(`kex_exchange_identification: Connection closed by remote host\nConnection closed by ${o.ip} port ${o.port}\n`);
      return null;
    }
    const s = (m.s.services.ssh ??= { active: false, enabled: true, startedAt: null });
    s.active = true; s.startedAt = m.now(); delete s.failed;
    journalAdd(m, UNIT, SD, 'Started ssh.service - OpenBSD Secure Shell server.', 'started');
    applyLoaded(m);
  }
  if (!(await hostKey(ctx, o))) return null;
  return { conn, ip: o.ip };
}

/** Fingerprint of the server's ed25519 host key, read from the seeded .pub file. */
function hostFp(m: Machine): string {
  try { const k = parsePubLine(m.fs.readFile('/etc/ssh/ssh_host_ed25519_key.pub', ROOT)); if (k) return fingerprint(k.blob); } catch { /* removed by the student */ }
  return HOST_FP;
}

function hostBlob(m: Machine): string {
  try { return parsePubLine(m.fs.readFile('/etc/ssh/ssh_host_ed25519_key.pub', ROOT))?.blob ?? HOST_BLOB; } catch { return HOST_BLOB; }
}

async function hostKey(ctx: Ctx, o: ConnOpts): Promise<boolean> {
  const m = ctx.m;
  const kh = o.knownHosts && o.knownHosts !== '/dev/null' ? m.fs.resolve(ctx.cwd, o.knownHosts) : `${ctx.home}/.ssh/known_hosts`;
  let text = '';
  if (o.knownHosts !== '/dev/null') { try { text = m.fs.readFile(kh, ctx.cred); } catch { /* none yet */ } }
  if (knownHostsMatch(text, o.hostArg)) return true;
  if (o.strictHost === 'ask') {
    ctx.err(`The authenticity of host '${o.hostArg} (${o.ip})' can't be established.\nED25519 key fingerprint is ${hostFp(m)}.\nThis key is not known by any other names.\n`);
    let prompt = 'Are you sure you want to continue connecting (yes/no/[fingerprint])? ';
    for (;;) {
      const a = await ctx.tty.readLine(prompt);
      if (a === null || a.trim().toLowerCase() === 'no') { ctx.err('Host key verification failed.\n'); return false; }
      const t = a.trim();
      if (t.toLowerCase() === 'yes' || t === hostFp(m)) break;
      prompt = "Please type 'yes', 'no' or the fingerprint: ";
    }
  }
  if (o.knownHosts !== '/dev/null') {
    const dir = dirname(kh);
    try {
      if (!m.fs.exists(dir)) { m.fs.mkdir(dir, ctx.cred, { mode: 0o700 }); ctx.err(`Created directory '${dir}'.\n`); }
      m.fs.writeFile(kh, `${hashHost(o.hostArg)} ssh-ed25519 ${hostBlob(m)}\n`, ctx.cred, { append: true, mode: 0o644 });
    } catch { ctx.err(`Failed to add the host to the list of known hosts (${kh}).\n`); return true; }
  }
  if (!o.quiet) ctx.err(`Warning: Permanently added '${o.hostArg}' (ED25519) to the list of known hosts.\n`);
  return true;
}

type AuthResult = 'ok' | 'denied' | 'cancel';

/** The user-auth exchange: public keys first, then passwords (3 tries). Logs like sshd does. */
async function authenticate(ctx: Ctx, o: ConnOpts, s: Session, ids: Identity[], opt: { pubkey: boolean; password: boolean }): Promise<AuthResult> {
  const m = ctx.m;
  const L = loadedSshd(m);
  const pw = getUser(m.fs, o.user);
  const from = `${s.ip} port ${s.conn.port}`;
  const methods = [...(L.pubkeyAuthentication ? ['publickey'] : []), ...(L.passwordAuthentication ? ['password'] : [])];
  const denied = (): AuthResult => {
    ctx.err(`${o.user}@${o.hostArg}: Permission denied (${methods.join(',')}).\n`);
    slog(m, s.conn.pid, `Connection closed by authenticating user ${o.user} ${from} [preauth]`);
    return 'denied';
  };
  if (!pw) slog(m, s.conn.pid, `Invalid user ${o.user} from ${from}`);
  if (opt.pubkey && L.pubkeyAuthentication && pw) {
    for (const id of ids) {
      const r = keyAuthorized(m, pw, id.key.blob);
      if (r.refused) { slog(m, s.conn.pid, r.refused); continue; }
      if (!r.ok) continue;
      if (id.key.pass) {
        let loaded = false;
        for (let t = 0; t < 3 && !loaded; t++) {
          const typed = await ctx.tty.readLine(`Enter passphrase for key '${id.path}': `, { secret: true });
          if (typed === null) return 'cancel';
          ctx.secret(typed);
          loaded = passMatches(id.key, typed);
        }
        if (!loaded) continue;
      }
      if (o.user === 'root' && !rootAllowed(m, 'publickey')) { slog(m, s.conn.pid, `ROOT LOGIN REFUSED FROM ${s.ip} port ${s.conn.port}`); continue; }
      slog(m, s.conn.pid, `Accepted publickey for ${o.user} from ${from} ssh2: ${TYPE_LABEL[id.key.type]} ${fingerprint(id.key.blob)}`);
      slog(m, s.conn.pid, `pam_unix(sshd:session): session opened for user ${o.user}(uid=${pw.uid}) by (uid=0)`);
      return 'ok';
    }
  }
  if (opt.password && L.passwordAuthentication) {
    for (let t = 0; t < 3; t++) {
      const typed = await ctx.tty.readLine(`${o.user}@${o.hostArg}'s password: `, { secret: true });
      if (typed === null) return 'cancel';
      ctx.secret(typed);
      const good = !!pw && (await checkPassword(m.fs, o.user, typed));
      if (good && o.user === 'root' && !rootAllowed(m, 'password')) slog(m, s.conn.pid, `ROOT LOGIN REFUSED FROM ${s.ip} port ${s.conn.port}`);
      else if (good) {
        slog(m, s.conn.pid, `Accepted password for ${o.user} from ${from} ssh2`);
        slog(m, s.conn.pid, `pam_unix(sshd:session): session opened for user ${o.user}(uid=${pw!.uid}) by (uid=0)`);
        return 'ok';
      } else slog(m, s.conn.pid, `Failed password for ${pw ? '' : 'invalid user '}${o.user} from ${from} ssh2`);
      if (t < 2) ctx.err('Permission denied, please try again.\n');
    }
  }
  return denied();
}

const WITH_ARG = new Set(['B', 'b', 'c', 'D', 'E', 'e', 'F', 'I', 'i', 'J', 'L', 'l', 'm', 'O', 'o', 'p', 'Q', 'R', 'S', 'W', 'w']);
const SILENT = new Set(['4', '6', 'A', 'a', 'C', 'g', 'K', 'k', 's', 'T', 't', 'X', 'x', 'Y', 'y', 'q']);
const UNSIM = new Set(['f', 'G', 'M', 'N', 'n', 'V', 'v']);

interface SshArgs { user: string | null; host: string; port: number; ids: string[]; cmd: string[]; quiet: boolean; opts: Record<string, string>; unsim: string | null }

function parseSsh(ctx: Ctx, argv: string[]): SshArgs | number {
  const r: SshArgs = { user: null, host: '', port: 22, ids: [], cmd: [], quiet: false, opts: {}, unsim: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (r.host) { r.cmd.push(a); continue; }
    if (a === '--') continue;
    if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const c = a[j];
        if (WITH_ARG.has(c)) {
          const val = j + 1 < a.length ? a.slice(j + 1) : argv[++i];
          j = a.length;
          if (val === undefined) { ctx.err(`option requires an argument -- ${c}\n${SSH_USAGE}`); return 255; }
          if (c === 'p') { if (!/^\d+$/.test(val)) { ctx.err(`Bad port '${val}'\n`); return 255; } r.port = +val; }
          else if (c === 'i') r.ids.push(val);
          else if (c === 'l') r.user = val;
          else if (c === 'o') { const [k, ...v] = val.split(/[=\s]+/); r.opts[k.toLowerCase()] = v.join('='); }
          else r.unsim ??= c;
        } else if (c === 'q') r.quiet = true;
        else if (UNSIM.has(c)) r.unsim ??= c;
        else if (!SILENT.has(c)) { ctx.err(`unknown option -- ${c}\n${SSH_USAGE}`); return 255; }
      }
      continue;
    }
    const at = a.lastIndexOf('@');
    if (at >= 0) { r.user = a.slice(0, at); r.host = a.slice(at + 1); } else r.host = a;
  }
  if (r.opts.port) r.port = +r.opts.port || r.port;
  if (!r.host) { ctx.err(SSH_USAGE); return 255; }
  return r;
}

function connOptsFrom(ctx: Ctx, a: SshArgs, ip: string): ConnOpts {
  const sh = a.opts.stricthostkeychecking?.toLowerCase();
  return {
    user: a.user ?? ctx.user, hostArg: a.host, ip, port: a.port, identities: a.ids,
    pubkey: a.opts.pubkeyauthentication?.toLowerCase() !== 'no', password: a.opts.passwordauthentication?.toLowerCase() !== 'no',
    strictHost: sh === 'no' || sh === 'off' || sh === 'accept-new' ? 'no' : 'ask',
    knownHosts: a.opts.userknownhostsfile ?? null, quiet: a.quiet,
  };
}

/** Where a host name leads: this server, a name that does not resolve, or something that only times out. */
function targetOf(ctx: Ctx, host: string): { kind: 'local'; ip: string } | { kind: 'resolve' } | { kind: 'timeout' } {
  const r = resolveHost(ctx.m, host);
  if (r.kind === 'local') return { kind: 'local', ip: r.ip === '0.0.0.0' ? '127.0.0.1' : r.ip };
  if (r.kind === 'none') return { kind: 'resolve' };
  return { kind: 'timeout' };
}

async function unreachable(ctx: Ctx, t: { kind: 'resolve' } | { kind: 'timeout' }, host: string, port: number, prefix = ''): Promise<void> {
  if (t.kind === 'resolve') ctx.err(`${prefix}ssh: Could not resolve hostname ${host}: Name or service not known\n`);
  else {
    await shellOf(ctx).delay(2000);
    ctx.err(`${prefix}ssh: connect to host ${host} port ${port}: Connection timed out\n`);
  }
  ctx.note('only this server (localhost or 203.0.113.10) accepts ssh connections in the lab');
}

async function ssh(ctx: Ctx): Promise<number> {
  if (ctx.argv.slice(1).includes('-V')) { ctx.err(VERSION); return 0; }
  const a = parseSsh(ctx, ctx.argv.slice(1));
  if (typeof a === 'number') return a;
  if (a.unsim) { ctx.note(`option -${a.unsim} is not simulated in this lab`); return 0; }
  const t = targetOf(ctx, a.host);
  if (t.kind !== 'local') { await unreachable(ctx, t, a.host, a.port); return 255; }
  const o = connOptsFrom(ctx, a, t.ip);
  const m = ctx.m;
  const sess = await reach(ctx, o, 'ssh');
  if (!sess) return 255;
  const ids = loadIdentities(ctx, o.identities, o.quiet);
  const res = await authenticate(ctx, o, sess, ids, { pubkey: o.pubkey, password: o.password });
  if (res !== 'ok') return 255;
  const pw = getUser(m.fs, o.user)!;
  if (/\/(nologin|false)$/.test(pw.shell)) {
    ctx.out('This account is currently not available.\n');
    ctx.err(`Connection to ${o.hostArg} closed.\n`);
    return 1;
  }
  if (a.cmd.length) return ctx.sh.run(a.cmd.join(' '), { user: o.user, login: true });
  ctx.out(loginBanner(m, o.user, sess.ip));
  m.s.session.sudoUntil = {}; // a new login session
  shellOf(ctx).pushUser(o.user, true, { closeMessage: `Connection to ${o.hostArg} closed.\n` });
  return 0;
}
register('ssh', ssh, { pkg: 'openssh-client', path: '/usr/bin/ssh' });

// ---------- ssh-keygen ----------

const KEYGEN_USAGE = `usage: ssh-keygen [-q] [-a rounds] [-b bits] [-C comment] [-f output_keyfile]
                  [-m format] [-N new_passphrase] [-O option]
                  [-t dsa | ecdsa | ecdsa-sk | ed25519 | ed25519-sk | rsa]
                  [-w provider] [-Z cipher]
       ssh-keygen -p [-a rounds] [-f keyfile] [-m format] [-N new_passphrase]
                   [-P old_passphrase] [-Z cipher]
       ssh-keygen -i [-f input_keyfile] [-m key_format]
       ssh-keygen -e [-f input_keyfile] [-m key_format]
       ssh-keygen -y [-f input_keyfile]
       ssh-keygen -c [-a rounds] [-C comment] [-f keyfile] [-P passphrase]
       ssh-keygen -l [-v] [-E fingerprint_hash] [-f input_keyfile]
       ssh-keygen -B [-f input_keyfile]
`;

async function keygen(ctx: Ctx): Promise<number> {
  const m = ctx.m;
  const argv = ctx.argv.slice(1);
  let type: KeyType = 'ed25519', bits: number | null = null;
  let comment: string | null = null, file: string | null = null, pass: string | null = null;
  let quiet = false, list = false, removeHost: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('-') || a === '-') { ctx.err(KEYGEN_USAGE); return 1; }
    for (let j = 1; j < a.length; j++) {
      const c = a[j];
      if ('tbCfNRaOmPwZEBD'.includes(c) && c !== 'B') {
        const val = j + 1 < a.length ? a.slice(j + 1) : argv[++i];
        j = a.length;
        if (val === undefined) { ctx.err(`option requires an argument -- ${c}\n${KEYGEN_USAGE}`); return 1; }
        if (c === 't') {
          if (val === 'dsa') { ctx.err('unknown key type dsa\n'); return 1; }
          if (!['ed25519', 'rsa', 'ecdsa'].includes(val)) { ctx.err(`unknown key type ${val}\n`); return 1; }
          type = val as KeyType;
        } else if (c === 'b') { if (!/^\d+$/.test(val)) { ctx.err(`Bits has bad value ${val}\n`); return 1; } bits = +val; }
        else if (c === 'C') comment = val;
        else if (c === 'f') file = val;
        else if (c === 'N') pass = val;
        else if (c === 'R') removeHost = val;
        else { ctx.note(`option -${c} is not simulated in this lab`); return 0; }
      } else if (c === 'q') quiet = true;
      else if (c === 'l') list = true;
      else if ('piyecBHvFrsdgGSUAK'.includes(c)) { ctx.note(`option -${c} is not simulated in this lab`); return 0; }
      else { ctx.err(`unknown option -- ${c}\n${KEYGEN_USAGE}`); return 1; }
    }
  }
  const ssh = `${ctx.home}/.ssh`;
  if (removeHost) {
    const kh = file ? m.fs.resolve(ctx.cwd, file) : `${ssh}/known_hosts`;
    let text: string;
    try { text = m.fs.readFile(kh, ctx.cred); } catch { ctx.err(`${kh} not found.\n`); return 1; }
    const lines = text.split('\n');
    const keep: string[] = [];
    let found = 0;
    lines.forEach((l, i) => {
      if (l.trim() && knownHostsMatch(l, removeHost!)) { found++; ctx.out(`# Host ${removeHost} found: line ${i + 1}\n`); } else keep.push(l);
    });
    if (!found) { ctx.out(`Host ${removeHost} not found in ${kh}\n`); return 0; }
    try {
      m.fs.writeFile(`${kh}.old`, text, ctx.cred, { mode: 0o644 });
      m.fs.writeFile(kh, keep.join('\n'), ctx.cred);
    } catch { ctx.err(`${kh}: Permission denied\n`); return 1; }
    ctx.out(`${kh} updated.\nOriginal contents retained as ${kh}.old\n`);
    return 0;
  }
  if (list) {
    const path = file ? m.fs.resolve(ctx.cwd, file) : await askPath(ctx, `Enter file in which the key is (${ssh}/id_${type}): `, `${ssh}/id_${type}`);
    if (path === null) return 1;
    let text: string;
    try { text = m.fs.readFile(path, ctx.cred); } catch (e) { ctx.err(`${path}: ${e instanceof FsError && e.code === 'EACCES' ? 'Permission denied' : 'No such file or directory'}\n`); return 1; }
    const pub = parsePubLine(text);
    const k = pub ? { ...pub, bits: guessBits(pub.type, pub.blob) } : decodePrivate(text);
    if (!k) { ctx.err(`${path} is not a public key file.\n`); return 1; }
    ctx.out(`${k.bits} ${fingerprint(k.blob)} ${k.comment} (${TYPE_LABEL[k.type]})\n`);
    return 0;
  }
  let nbits = bits ?? (type === 'rsa' ? 3072 : 256);
  if (type === 'rsa' && nbits < 1024) { ctx.err('Invalid RSA key length: minimum is 1024 bits\n'); return 1; }
  if (type === 'ecdsa' && ![256, 384, 521].includes(nbits)) { ctx.err('Invalid ECDSA key length: valid lengths are 256, 384 or 521 bits\n'); return 1; }
  if (type === 'ed25519') nbits = 256;
  if (!quiet) ctx.out(`Generating public/private ${type} key pair.\n`);
  const def = `${ssh}/id_${type}`;
  const path = file ? m.fs.resolve(ctx.cwd, file) : await askPath(ctx, `Enter file in which to save the key (${def}): `, def);
  if (path === null) return 1;
  if (m.fs.exists(path)) {
    ctx.out(`${path} already exists.\n`);
    const ans = await ctx.tty.readLine('Overwrite (y/n)? ');
    if (ans === null || !/^y/i.test(ans.trim())) return 1;
  }
  const dir = dirname(path);
  if (!m.fs.exists(dir) && path.startsWith(`${ssh}/`)) {
    try { m.fs.mkdir(dir, ctx.cred, { mode: 0o700 }); ctx.out(`Created directory '${dir}'.\n`); } catch { /* reported when saving */ }
  }
  if (pass === null) {
    for (;;) {
      const p1 = await ctx.tty.readLine('Enter passphrase (empty for no passphrase): ', { secret: true });
      if (p1 === null) return 1;
      const p2 = await ctx.tty.readLine('Enter same passphrase again: ', { secret: true });
      if (p2 === null) return 1;
      if (p1 === p2) { pass = p1; break; }
      ctx.out('Passphrases do not match.  Try again.\n');
    }
  }
  if (pass) ctx.secret(pass);
  const key: KeyInfo = { type, bits: nbits, blob: makeBlob(type, nbits), comment: comment ?? `${ctx.user}@${hostnameOf(m)}`, pass };
  try {
    m.fs.writeFile(path, encodePrivate(key), ctx.cred, { mode: 0o600 });
    m.fs.chmod(path, 0o600, ctx.cred);
  } catch (e) {
    ctx.out(`Saving key "${path}" failed: ${e instanceof FsError && e.code === 'EACCES' ? 'Permission denied' : 'No such file or directory'}\n`);
    return 1;
  }
  try {
    m.fs.writeFile(`${path}.pub`, `${pubLine(key)}\n`, ctx.cred, { mode: 0o644 });
    m.fs.chmod(`${path}.pub`, 0o644, ctx.cred);
  } catch { ctx.out(`Saving key "${path}.pub" failed: Permission denied\n`); return 1; }
  if (!quiet) {
    ctx.out(`Your identification has been saved in ${path}\nYour public key has been saved in ${path}.pub\nThe key fingerprint is:\n${fingerprint(key.blob)} ${key.comment}\nThe key's randomart image is:\n${randomart(key.blob, type, nbits).join('\n')}\n`);
  }
  return 0;
}

/** RSA blob length is 23 bytes of framing plus the modulus. */
function guessBits(type: KeyType, blob: string): number {
  return type === 'rsa' ? (atob(blob).length - 23) * 8 : 256;
}

async function askPath(ctx: Ctx, prompt: string, def: string): Promise<string | null> {
  const a = await ctx.tty.readLine(prompt);
  if (a === null) return null;
  return a.trim() ? ctx.m.fs.resolve(ctx.cwd, a.trim()) : def;
}
register('ssh-keygen', keygen, { pkg: 'openssh-client', path: '/usr/bin/ssh-keygen' });

// ---------- ssh-copy-id ----------

const COPY = '/usr/bin/ssh-copy-id';
const COPY_USAGE = `Usage: ${COPY} [-h|-?|-f|-n|-s] [-i [identity_file]] [-p port] [-F alternative ssh_config file] [[-o <ssh -o options>] ...] [user@]hostname\n\t-f: force mode -- copy keys without trying to check if they are already installed\n\t-n: dry run    -- no keys are actually copied\n\t-s: use sftp   -- use sftp instead of executing remote-commands. Can be useful if the remote only allows sftp\n\t-h|-?: print this help\n`;

async function copyId(ctx: Ctx): Promise<number> {
  const m = ctx.m;
  const argv = ctx.argv.slice(1);
  let idFile: string | null = null, port = 22, force = false, target = '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-i') idFile = argv[++i] ?? null;
    else if (a.startsWith('-i') && a.length > 2) idFile = a.slice(2);
    else if (a === '-p') port = +(argv[++i] ?? 22);
    else if (a === '-f') force = true;
    else if (a === '-h' || a === '-?') { ctx.err(COPY_USAGE); return 0; }
    else if (a === '-n' || a === '-s' || a === '-o' || a === '-F') { ctx.note(`option ${a} is not simulated in this lab`); return 0; }
    else if (a.startsWith('-')) { ctx.err(`${COPY}: invalid option -- '${a.slice(1)}'\n${COPY_USAGE}`); return 1; }
    else target = a;
  }
  if (!target) { ctx.err(COPY_USAGE); return 1; }
  const at = target.lastIndexOf('@');
  const user = at >= 0 ? target.slice(0, at) : ctx.user;
  const host = at >= 0 ? target.slice(at + 1) : target;
  // the public key to install
  let pubPath: string | null = null;
  if (idFile) {
    const p = m.fs.resolve(ctx.cwd, idFile);
    pubPath = p.endsWith('.pub') || !m.fs.exists(`${p}.pub`) ? p : `${p}.pub`;
  } else {
    let best = -1;
    try {
      for (const n of m.fs.readdir(`${ctx.home}/.ssh`, ctx.cred).filter((x) => /^id.*\.pub$/.test(x))) {
        const t = m.fs.stat(`${ctx.home}/.ssh/${n}`).mtime;
        if (t >= best) { best = t; pubPath = `${ctx.home}/.ssh/${n}`; }
      }
    } catch { /* no ~/.ssh */ }
  }
  if (!pubPath) { ctx.err(`${COPY}: ERROR: No identities found\n`); return 1; }
  let line: string;
  try { line = m.fs.readFile(pubPath, ctx.cred).split('\n').find((l) => l.trim()) ?? ''; } catch { ctx.err(`${COPY}: ERROR: failed to open ID file '${pubPath}': No such file\n`); return 1; }
  const key = parsePubLine(line);
  if (!key) { ctx.err(`${COPY}: ERROR: No identities found\n`); return 1; }
  ctx.err(`${COPY}: INFO: Source of key(s) to be installed: "${pubPath}"\n`);
  const t = targetOf(ctx, host);
  if (t.kind !== 'local') {
    if (t.kind === 'resolve') ctx.err(`${COPY}: ERROR: ssh: Could not resolve hostname ${host}: Name or service not known\n\n`);
    else { await shellOf(ctx).delay(2000); ctx.err(`${COPY}: ERROR: ssh: connect to host ${host} port ${port}: Connection timed out\n\n`); }
    ctx.note('only this server (localhost or 203.0.113.10) accepts ssh connections in the lab');
    return 1;
  }
  const o: ConnOpts = { user, hostArg: host, ip: t.ip, port, identities: [], pubkey: true, password: true, strictHost: 'ask', knownHosts: null, quiet: false };
  const sess = await reach(ctx, o, 'copy-id');
  if (!sess) return 1;
  ctx.err(`${COPY}: INFO: attempting to log in with the new key(s), to filter out any that are already installed\n`);
  if (!force) {
    const probe = await silentProbe(ctx, o, sess, key.blob);
    if (probe) {
      ctx.err(`${COPY}: WARNING: All keys were skipped because they already exist on the remote system.\n\t\t(if you think this is a mistake, you may want to use -f option)\n\n`);
      return 0;
    }
  }
  ctx.err(`${COPY}: INFO: 1 key(s) remain to be installed -- if you are prompted now it is to install the new keys\n`);
  // ssh offers the keys it already has first (one that is authorized logs in without a password), then the password
  const res = await authenticate(ctx, o, sess, loadIdentities(ctx, [], false), { pubkey: true, password: true });
  if (res !== 'ok') { ctx.note('password logins are off on cloud images; as root append the public key to /home/<user>/.ssh/authorized_keys by hand'); return 1; }
  const pw = getUser(m.fs, user)!;
  const cred = credOf(m.fs, user);
  const dir = `${pw.home}/.ssh`;
  const file = `${dir}/authorized_keys`;
  try {
    if (!m.fs.exists(dir)) m.fs.mkdir(dir, cred, { mode: 0o700 });
    let sep = '';
    if (m.fs.exists(file)) { const cur = m.fs.readFile(file, ROOT); if (cur && !cur.endsWith('\n')) sep = '\n'; }
    const existed = m.fs.exists(file);
    m.fs.writeFile(file, `${sep}${line}\n`, cred, { append: true, mode: 0o600 });
    if (!existed) m.fs.chmod(file, 0o600, cred);
  } catch { ctx.err('-bash: .ssh/authorized_keys: Permission denied\n'); return 1; }
  const portArg = port === 22 ? '' : `-p ${port} `;
  ctx.out(`\nNumber of key(s) added: 1\n\nNow try logging into the machine, with:   "ssh ${portArg}'${user}@${host}'"\nand check to make sure that only the key(s) you wanted were added.\n\n`);
  ctx.note('on a real course you run ssh-copy-id from your laptop; here it copies the key of the user running it');
  return 0;
}

/** ssh with PreferredAuthentications=publickey: does the server already accept this key? */
async function silentProbe(ctx: Ctx, o: ConnOpts, s: Session, blob: string): Promise<boolean> {
  const m = ctx.m;
  const L = loadedSshd(m);
  const pw = getUser(m.fs, o.user);
  if (!pw || !L.pubkeyAuthentication) return false;
  if (o.user === 'root' && !rootAllowed(m, 'publickey')) return false;
  const r = keyAuthorized(m, pw, blob);
  if (r.refused) slog(m, s.conn.pid, r.refused);
  return r.ok;
}
register('ssh-copy-id', copyId, { pkg: 'openssh-client', path: '/usr/bin/ssh-copy-id' });

export { effectiveSshd, loadedSshd } from '../sim/sshd';
