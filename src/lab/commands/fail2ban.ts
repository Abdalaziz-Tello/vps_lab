// fail2ban-client 1.0.2 against the daemon of the fail2ban package. The jail list is what the daemon loaded at
// its last start or reload (m.s.fail2banJails): jail.conf, jail.d/*.conf, jail.local, jail.d/*.local, in that order.
import type { Ctx } from '../types';
import type { Machine } from '../core/machine';
import { register } from '../shell/registry';
import { registerServiceHooks } from './services';
import { strftime } from './system';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const SOCK = '/var/run/fail2ban/fail2ban.sock';
const SSHD_MATCHES = '_SYSTEMD_UNIT=sshd.service + _COMM=sshd + _SYSTEMD_UNIT=ssh.service + _COMM=sshd';

const sorted = (m: Machine, dir: string, ext: string): string[] => {
  try { return m.fs.readdir(dir, ROOT).filter((f) => f.endsWith(ext)).sort().map((f) => `${dir}/${f}`); } catch { return []; }
};

/** Names of the jails whose merged `enabled` is true. */
export function readJails(m: Machine): string[] {
  const files = ['/etc/fail2ban/jail.conf', ...sorted(m, '/etc/fail2ban/jail.d', '.conf'), '/etc/fail2ban/jail.local', ...sorted(m, '/etc/fail2ban/jail.d', '.local')];
  const sections: Record<string, Record<string, string>> = { DEFAULT: {} };
  for (const f of files) {
    let text: string;
    try { text = m.fs.readFile(f, ROOT); } catch { continue; }
    let cur: Record<string, string> | null = null;
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      const sec = /^\[([^\]]+)\]$/.exec(line);
      if (sec) { cur = sec[1] === 'INCLUDES' ? null : (sections[sec[1]] ??= {}); continue; }
      const kv = /^([\w.-]+)\s*[=:]\s*(.*)$/.exec(line);
      if (cur && kv && !line.startsWith('#') && !line.startsWith(';')) cur[kv[1]] = kv[2].trim();
    }
  }
  const on = (v: string | undefined): boolean => v !== undefined && /^(true|yes|1|on)$/i.test(v);
  return Object.keys(sections).filter((n) => n !== 'DEFAULT' && on(sections[n].enabled ?? sections.DEFAULT.enabled)).sort();
}

const jails = (m: Machine): string[] => m.s.fail2banJails ?? readJails(m);

registerServiceHooks('fail2ban', {
  unit: 'fail2ban.service - Fail2Ban Service',
  onStart: (m) => { m.s.fail2banJails = readJails(m); },
  onStop: (m) => { delete m.s.fail2banJails; },
  onReload: (m) => { m.s.fail2banJails = readJails(m); },
});

const logErr = (ctx: Ctx, msg: string): number => {
  ctx.err(`${strftime('%F %T', ctx.m.now())},000 ${'fail2ban'.padEnd(24)}[1204]: ERROR   ${msg}\n`);
  return 255;
};

register('fail2ban-client', async (ctx) => {
  const args = ctx.argv.slice(1);
  if (args[0] === '--version' || args[0] === '-V') { ctx.out('Fail2Ban v1.0.2\n\nCopyright (c) 2004-2008 Cyril Jaquier, 2008- Fail2Ban Contributors\nCopyright of modifications ' +
      'held by their respective authors.\nLicensed under the GNU General Public License v2 (GPL).\n'); return 0; }
  if (args[0] === 'version') { ctx.out('1.0.2\n'); return 0; }
  const verb = args.find((a) => !a.startsWith('-'));
  if (verb === undefined) { ctx.err('Usage: fail2ban-client [OPTIONS] <COMMAND>\n\nFail2Ban v1.0.2 reads log file that contains password failure report\n' +
      'and bans the corresponding IP addresses using firewall rules.\n'); return 255; }
  if (!['status', 'ping'].includes(verb)) {
    ctx.note(`fail2ban-client ${verb} is not simulated in this lab`);
    return 1;
  }
  if (args.some((a) => a.startsWith('-'))) { ctx.note(`option ${args.find((a) => a.startsWith('-'))} is not simulated in this lab`); return 1; }
  if (ctx.cred.uid !== 0) return logErr(ctx, `Permission denied to socket: ${SOCK}, (you must be root)`);
  if (!ctx.m.s.services.fail2ban?.active) return logErr(ctx, `Failed to access socket path: ${SOCK}. Is fail2ban running?`);
  if (verb === 'ping') { ctx.out('Server replied: pong\n'); return 0; }
  const list = jails(ctx.m);
  const jail = args[args.indexOf('status') + 1];
  if (jail === undefined) {
    ctx.out(`Status\n|- Number of jail:\t${list.length}\n\`- Jail list:\t${list.join(', ')}\n`);
    return 0;
  }
  if (!list.includes(jail)) { ctx.out(`Sorry but the jail '${jail}' does not exist\n`); return 255; }
  if (jail !== 'sshd') { ctx.note(`status of the ${jail} jail is not simulated; only sshd is`); return 1; }
  ctx.out(`Status for the jail: sshd\n|- Filter\n|  |- Currently failed:\t0\n|  |- Total failed:\t0\n|  \`- Journal matches:\t${SSHD_MATCHES}\n` +
      `\`- Actions\n   |- Currently banned:\t0\n   |- Total banned:\t0\n   \`- Banned IP list:\t\n`);
  return 0;
}, { pkg: 'fail2ban' });
