// sshd_config as OpenSSH 9.6 reads it: Include with first-match-wins, validation texts, and the snapshot
// of what the running sshd loaded (m.s.sshd.loaded), which only changes on start/reload.
import type { Machine } from '../core/machine';
import type { Vfs } from '../core/vfs';
import type { SshdLoaded } from '../types';
import { sha256Hex } from '../core/sha256';
import { portAllowed } from './ufw-rules';

const ROOT = { uid: 0, gid: 0, groups: [0] };
export const SSHD_CONFIG = '/etc/ssh/sshd_config';

export type PermitRootLogin = 'yes' | 'no' | 'prohibit-password' | 'without-password' | 'forced-commands-only';
export interface EffectiveSshd {
  permitRootLogin: PermitRootLogin;
  passwordAuthentication: boolean;
  port: number;
  /** Every Port line (sshd listens on all of them when it binds itself). */
  ports: number[];
  pubkeyAuthentication: boolean;
  strictModes: boolean;
  maxAuthTries: number;
  authorizedKeysFile: string[];
  /** Lines `sshd -t` would print; empty when the configuration is fine. */
  errors: string[];
}

const KEYWORDS = new Set(`acceptenv addressfamily allowagentforwarding allowgroups allowstreamlocalforwarding allowtcpforwarding allowusers
authenticationmethods authorizedkeyscommand authorizedkeyscommanduser authorizedkeysfile authorizedprincipalscommand
authorizedprincipalscommanduser authorizedprincipalsfile banner casignaturealgorithms channeltimeout chrootdirectory ciphers
clientalivecountmax clientaliveinterval compression denygroups denyusers disableforwarding exposeauthinfo fingerprinthash
forcecommand gatewayports gssapiauthentication gssapicleanupcredentials gssapikeyexchange gssapistrictacceptorcheck
hostbasedacceptedalgorithms hostbasedauthentication hostbasedusesnamefrompacketonly hostcertificate hostkey hostkeyagent
hostkeyalgorithms ignorerhosts ignoreuserknownhosts include ipqos kbdinteractiveauthentication kerberosauthentication
kerberosorlocalpasswd kerberosticketcleanup kexalgorithms listenaddress logingracetime loglevel logverbosity macs match
maxauthtries maxsessions maxstartups modulifile passwordauthentication permitemptypasswords permitlisten permitopen
permitrootlogin permittty permittunnel permituserenvironment permituserrc pidfile port printlastlog printmotd
pubkeyacceptedalgorithms pubkeyauthentication pubkeyauthoptions rekeylimit revokedkeys rdomain requiredrsasize
securitykeyprovider setenv streamlocalbindmask streamlocalbindunlink strictmodes subsystem syslogfacility tcpkeepalive
trustedusercakeys unusedconnectiontimeout usedns usepam versionaddendum x11displayoffset x11forwarding x11uselocalhost
xauthlocation challengeresponseauthentication keyregenerationinterval serverkeybits protocol rhostsrsaauthentication
rsaauthentication uselogin useprivilegeseparation verifyreversemapping reversemappingcheck showpatchlevel
pubkeyacceptedkeytypes hostbasedacceptedkeytypes`.split(/\s+/));

const YESNO = new Set(['passwordauthentication', 'pubkeyauthentication', 'strictmodes', 'kbdinteractiveauthentication',
  'challengeresponseauthentication', 'usepam', 'x11forwarding', 'printmotd', 'printlastlog', 'permitemptypasswords',
  'tcpkeepalive', 'ignorerhosts', 'hostbasedauthentication', 'gssapiauthentication', 'kerberosauthentication', 'usedns',
  'allowagentforwarding', 'permittty', 'x11uselocalhost', 'permituserenvironment', 'ignoreuserknownhosts']);
const PRL = new Set<string>(['yes', 'no', 'prohibit-password', 'without-password', 'forced-commands-only']);

interface Directive { file: string; no: number; kw: string; args: string[] }
interface Parsed {
  directives: Directive[];
  errors: string[];
  fatal: boolean;
  bad: number;
  files: string[];
  texts: string[];
}

function tokenize(rest: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let t: RegExpExecArray | null;
  while ((t = re.exec(rest))) out.push(t[1] ?? t[2]);
  return out;
}

const globToRe = (g: string): RegExp => new RegExp(`^${g.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`);

function expandInclude(fs: Vfs, pattern: string): string[] {
  const abs = pattern.startsWith('/') ? pattern : `/etc/ssh/${pattern}`;
  const slash = abs.lastIndexOf('/');
  const dir = abs.slice(0, slash) || '/';
  const base = abs.slice(slash + 1);
  if (!/[*?[]/.test(base)) return fs.exists(abs) ? [abs] : [];
  try {
    const re = globToRe(base);
    return fs.readdir(dir, ROOT).filter((n) => re.test(n)).sort().map((n) => `${dir}/${n}`);
  } catch { return []; }
}

function readConfig(fs: Vfs, path: string, depth: number, out: Parsed): void {
  let text: string;
  try { text = fs.readFile(path, ROOT); } catch {
    if (depth === 0) { out.errors.push(`sshd: ${path}: No such file or directory`); out.fatal = true; }
    return;
  }
  out.files.push(path);
  out.texts.push(text);
  let inMatch = false;
  let bad = 0;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length && !out.fatal; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([^\s=]+)\s*=?\s*(.*)$/.exec(line);
    if (!m) continue;
    const kwRaw = m[1];
    const kw = kwRaw.toLowerCase();
    const args = tokenize(m[2]);
    const no = i + 1;
    if (!KEYWORDS.has(kw)) { out.errors.push(`${path}: line ${no}: Bad configuration option: ${kwRaw}`); bad++; out.bad++; continue; }
    if (kw === 'match') { inMatch = true; continue; }
    if (kw === 'include') {
      if (!args.length) { out.errors.push(`${path} line ${no}: missing argument.`); out.fatal = true; break; }
      if (!inMatch && depth < 16) for (const pat of args) for (const f of expandInclude(fs, pat)) readConfig(fs, f, depth + 1, out);
      continue;
    }
    const fatal = (msg: string) => { out.errors.push(`${path} line ${no}: ${msg}`); out.fatal = true; };
    const single = YESNO.has(kw) || kw === 'permitrootlogin' || kw === 'port' || kw === 'maxauthtries';
    if (single && !args.length) { fatal('missing argument.'); break; }
    if (single && args.length > 1) { fatal(`garbage at end of line; "${args[1]}".`); break; }
    if (YESNO.has(kw) && !/^(yes|no)$/i.test(args[0])) { fatal(`unsupported option "${args[0]}".`); break; }
    if (kw === 'permitrootlogin' && !PRL.has(args[0].toLowerCase())) { fatal(`unsupported option "${args[0]}".`); break; }
    if (kw === 'port' && !(/^\d+$/.test(args[0]) && +args[0] >= 1 && +args[0] <= 65535)) { fatal('Badly formatted port number.'); break; }
    if (kw === 'maxauthtries' && !/^\d+$/.test(args[0])) { fatal('missing integer value.'); break; }
    if (!inMatch) out.directives.push({ file: path, no, kw, args });
  }
  // sshd checks the bad-option count at the end of each file it parses (an Include is parsed on its own)
  if (!out.fatal && bad > 0) { out.errors.push(`${path}: terminating, ${bad} bad configuration options`); out.fatal = true; }
}

/** Parse sshd_config and everything it includes, in the order sshd reads it. */
export function parseSshd(fs: Vfs, main = SSHD_CONFIG): Parsed {
  const out: Parsed = { directives: [], errors: [], fatal: false, bad: 0, files: [], texts: [] };
  readConfig(fs, main, 0, out);
  return out;
}

const yes = (v: string): boolean => /^yes$/i.test(v);

/** Effective values with first-match-wins: the first directive for a keyword decides (Include position counts). */
export function effectiveSshd(fs: Vfs): EffectiveSshd {
  const p = parseSshd(fs);
  const first = new Map<string, string[]>();
  const ports: number[] = [];
  for (const d of p.directives) {
    if (d.kw === 'port') ports.push(+d.args[0]);
    if (!first.has(d.kw)) first.set(d.kw, d.args);
  }
  const flag = (k: string, def: boolean): boolean => (first.has(k) ? yes(first.get(k)![0]) : def);
  const akf = first.get('authorizedkeysfile');
  return {
    permitRootLogin: (first.get('permitrootlogin')?.[0].toLowerCase() as PermitRootLogin | undefined) ?? 'prohibit-password',
    passwordAuthentication: flag('passwordauthentication', true),
    port: ports[0] ?? 22,
    ports: ports.length ? ports : [22],
    pubkeyAuthentication: flag('pubkeyauthentication', true),
    strictModes: flag('strictmodes', true),
    maxAuthTries: first.has('maxauthtries') ? +first.get('maxauthtries')![0] : 6,
    authorizedKeysFile: akf?.length ? akf : ['.ssh/authorized_keys', '.ssh/authorized_keys2'],
    errors: p.errors,
  };
}

/** Hash of the configuration text sshd would read (main file plus includes). */
export function sshdHash(fs: Vfs): string {
  const p = parseSshd(fs);
  return sha256Hex(p.files.map((f, i) => `${f}\n${p.texts[i]}`).join('\n'));
}

export function snapshotOf(fs: Vfs): SshdLoaded {
  const e = effectiveSshd(fs);
  return {
    hash: sshdHash(fs),
    permitRootLogin: e.permitRootLogin,
    passwordAuthentication: e.passwordAuthentication,
    pubkeyAuthentication: e.pubkeyAuthentication,
    strictModes: e.strictModes,
    maxAuthTries: e.maxAuthTries,
    authorizedKeysFile: e.authorizedKeysFile,
    port: e.port,
  };
}

/** The configuration the running sshd uses (a snapshot, not the file). Older saves get one lazily. */
export function loadedSshd(m: Machine): SshdLoaded {
  const s = m.s.sshd;
  if (!s.loaded) s.loaded = snapshotOf(m.fs);
  return s.loaded;
}

/** sshd (re)read its configuration: the snapshot follows the files from now on. */
export function applyLoaded(m: Machine): void {
  const snap = snapshotOf(m.fs);
  m.s.sshd.loaded = snap;
  m.s.sshd.loadedConfigHash = snap.hash;
  if (m.s.services.ssh) m.s.services.ssh.loadedConfigHash = snap.hash;
}

/** TCP port connections reach: the socket's (24.04 socket activation) or, without the socket, sshd's own. */
export function sshPort(m: Machine): number {
  const sock = m.s.services['ssh.socket'];
  if (sock?.active) return m.s.sshd.socketPort ?? 22;
  return loadedSshd(m).port;
}

/** Is the ssh socket or service up (whatever the firewall says)? */
export function sshListening(m: Machine): boolean {
  return !!(m.s.services['ssh.socket']?.active || m.s.services.ssh?.active);
}

/** Can the student's laptop connect to `port` (default: the port ssh listens on)? ufw inactive, or the port allowed. */
export function sshReachable(m: Machine, port: number = sshPort(m)): boolean {
  return sshListening(m) && port === sshPort(m) && portAllowed(m, port);
}

/**
 * Is the firewall blocking the port ssh listens on? Pure: computed from the current state on every call, so readers
 * (the page, canReconnect) must use this and never trust `m.s.lockedOut`. The open session is never cut; the lock
 * bites on reconnect.
 */
export function isLockedOut(m: Machine): boolean {
  return m.s.ufw.enabled && !portAllowed(m, sshPort(m));
}

/** Refresh the `m.s.lockedOut` cache (kept for saved-state readers; nothing in the lab reads it). */
export function refreshLock(m: Machine): void {
  m.s.lockedOut = isLockedOut(m);
}

/** Keep m.s.listeners (ss, netstat, curl) in line with the ssh service/socket. */
export function syncSshListener(m: Machine): void {
  m.s.listeners = m.s.listeners.filter((l) => l.owner !== 'sshd');
  refreshLock(m);
  if (sshListening(m)) m.s.listeners.unshift({ port: sshPort(m), owner: 'sshd' });
}
