// ufw 0.36.2: rules in m.s.ufw (mirrored into /etc/ufw/user.rules and user6.rules), app profiles from
// /etc/ufw/applications.d. Like the real ufw it keeps ESTABLISHED connections, so changing the rules never cuts the
// open session; the lock is derived (isLockedOut; m.s.lockedOut is only a cache) and bites when the student reconnects (see canReconnect).
import type { Ctx, UfwRule } from '../types';
import type { Machine } from '../core/machine';
import { register } from '../shell/registry';
import { isLockedOut, refreshLock, sshPort } from '../sim/sshd';
import { defaults, findProfile, logging, portAllowed, profiles } from '../sim/ufw-rules';
import { strftime } from './system';

const ROOT = { uid: 0, gid: 0, groups: [0] };
const NOT_ROOT = 'ERROR: You need to be root to run this script\n';

const USAGE = `Usage: ufw COMMAND

Commands:
 enable                          enables the firewall
 disable                         disables the firewall
 default ARG                     set default policy
 logging LEVEL                   set logging to LEVEL
 allow ARGS                      add allow rule
 deny ARGS                       add deny rule
 reject ARGS                     add reject rule
 limit ARGS                      add limit rule
 delete RULE|NUM                 delete RULE
 insert NUM RULE                 insert RULE at NUM
 prepend RULE                    prepend RULE
 route RULE                      add route RULE
 route delete RULE|NUM           delete route RULE
 route insert NUM RULE           insert route RULE at NUM
 reload                          reload firewall
 reset                           reset firewall
 status                          show firewall status
 status numbered                 show firewall status as numbered list of RULES
 status verbose                  show verbose firewall status
 show ARG                        show firewall report
 version                         display version information

Application profile commands:
 app list                        list application profiles
 app info PROFILE                show information on PROFILE
 app update PROFILE              update PROFILE
 app default ARG                 set default application policy
`;

const SERVICES: Record<string, string> = { ssh: '22/tcp', http: '80/tcp', https: '443/tcp', ftp: '21/tcp', smtp: '25/tcp', domain: '53', mysql: '3306/tcp', postgresql: '5432/tcp', telnet: '23/tcp', imap: '143/tcp', imaps: '993/tcp', pop3: '110/tcp', pop3s: '995/tcp', submission: '587/tcp' };

/** Would a connection from the student's laptop to the loaded ssh port get through the firewall right now? */
export const sshAllowed = (m: Machine): boolean => portAllowed(m, sshPort(m));

export { isLockedOut };

// ---------- rule parsing ----------

interface Spec { action: UfwRule['action']; target: string; from: string; v4: boolean; v6: boolean }
type Parsed = Spec | { error: string } | { note: string };

const isV4 = (a: string): boolean => /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/.test(a) && a.split('/')[0].split('.').every((o) => +o <= 255) && (a.split('/')[1] === undefined || +a.split('/')[1] <= 32);
const isV6 = (a: string): boolean => /^[0-9a-fA-F:]+(\/\d{1,3})?$/.test(a) && a.includes(':');

function portTarget(m: Machine, arg: string): string | { error: string } {
  if (/^[\d:,]+(\/[a-z]+)?$/i.test(arg)) {
    const [ports, proto] = arg.split('/');
    if (proto !== undefined && !['tcp', 'udp', 'any'].includes(proto)) return { error: `ERROR: Unsupported protocol '${proto}'` };
    for (const p of ports.split(',')) {
      const parts = p.split(':');
      if (parts.length > 2 || parts.some((x) => !/^\d+$/.test(x) || +x < 1 || +x > 65535)) return { error: `ERROR: Bad port '${p}'` };
    }
    const multi = ports.includes(',') || ports.includes(':');
    if (multi && (proto === undefined || proto === 'any')) return { error: "ERROR: Must specify 'tcp' or 'udp' with multiple ports" };
    return proto && proto !== 'any' ? `${ports}/${proto}` : ports;
  }
  const prof = findProfile(m, arg);
  if (prof) return prof.name;
  const svc = SERVICES[arg.toLowerCase()];
  if (svc) return svc;
  return { error: `ERROR: Could not find a profile matching '${arg}'` };
}

function parseSpec(m: Machine, action: UfwRule['action'], args: string[]): Parsed {
  let a = [...args];
  if (a[0] === 'out') return { note: 'rules for outgoing traffic are not simulated in this lab' };
  if (a[0] === 'in') a.shift();
  while (a[0] === 'log' || a[0] === 'log-all') a.shift();
  if (!a.length) return { error: 'ERROR: Wrong number of arguments' };
  if (a.length === 1) {
    const t = portTarget(m, a[0]);
    if (typeof t !== 'string') return t;
    return { action, target: t, from: 'Anywhere', v4: true, v6: true };
  }
  let proto: string | undefined, from = 'any', toAddr = 'any', toPort: string | undefined, app: string | undefined;
  let ctxSide: 'from' | 'to' | null = null;
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (t === 'proto') proto = a[++i];
    else if (t === 'from') { from = a[++i] ?? ''; ctxSide = 'from'; }
    else if (t === 'to') { toAddr = a[++i] ?? ''; ctxSide = 'to'; }
    else if (t === 'port') {
      const v = a[++i];
      if (ctxSide === 'from') return { note: 'rules with a source port are not simulated in this lab' };
      toPort = v;
    } else if (t === 'app') {
      const v = a[++i];
      if (ctxSide === 'from') return { note: 'rules with a source app are not simulated in this lab' };
      app = v;
    } else if (t === 'on' || t === 'comment' || t === 'out') return { note: `"${t}" in a rule is not simulated in this lab` };
    else return { error: 'ERROR: Invalid syntax' };
  }
  if (from !== 'any' && !isV4(from) && !isV6(from)) return { error: 'ERROR: Bad source address' };
  if (toAddr !== 'any' && !isV4(toAddr) && !isV6(toAddr)) return { error: 'ERROR: Bad destination address' };
  if (toAddr !== 'any') return { note: 'rules with a destination address are not simulated in this lab' };
  if (proto !== undefined && !['tcp', 'udp', 'any'].includes(proto)) return { error: `ERROR: Unsupported protocol '${proto}'` };
  let target = 'Anywhere';
  if (app) {
    const prof = findProfile(m, app);
    if (!prof) return { error: `ERROR: Could not find a profile matching '${app}'` };
    target = prof.name;
  } else if (toPort !== undefined) {
    const t = portTarget(m, proto && proto !== 'any' && /^[\d:,]+$/.test(toPort) ? `${toPort}/${proto}` : toPort);
    if (typeof t !== 'string') return t;
    target = t;
  } else if (proto && proto !== 'any') target = `${'any'}/${proto}`;
  if (target.startsWith('any/')) return { note: 'protocol-only rules are not simulated in this lab' };
  const f = from === 'any' ? 'Anywhere' : from;
  return { action, target, from: f, v4: from === 'any' || isV4(from), v6: from === 'any' || isV6(from) };
}

const same = (a: UfwRule, b: UfwRule): boolean => a.action === b.action && a.target === b.target && (a.from ?? 'Anywhere') === (b.from ?? 'Anywhere') && a.v6 === b.v6;
const mk = (s: Spec, v6: boolean): UfwRule => ({ action: s.action, target: s.target, v6, ...(s.from !== 'Anywhere' ? { from: s.from } : {}) });

/** `allow 22/tcp`, `allow from 1.2.3.4 to any port 22 proto tcp`: how ufw spells a rule back. */
function describe(m: Machine, r: UfwRule): string {
  const f = r.from && r.from !== 'Anywhere' ? r.from : null;
  if (!f) return `${r.action} ${r.target}`;
  if (r.target === 'Anywhere') return `${r.action} from ${f}`;
  if (findProfile(m, r.target)) return `${r.action} from ${f} to any app ${r.target}`;
  const [ports, proto] = r.target.split('/');
  return `${r.action} from ${f} to any port ${ports}${proto ? ` proto ${proto}` : ''}`;
}

// ---------- listing ----------

const label = (a: UfwRule['action'], dir: boolean): string => `${a.toUpperCase()}${dir ? ' IN' : ''}`;

/** Rules in display order: all IPv4 rules, then the IPv6 ones. */
const ordered = (m: Machine): UfwRule[] => [...m.s.ufw.rules.filter((r) => !r.v6), ...m.s.ufw.rules.filter((r) => r.v6)];

/** `status verbose` spells an app rule as `22/tcp (OpenSSH)` / `22/tcp (OpenSSH (v6))`. */
function verboseTo(m: Machine, r: UfwRule): string {
  const prof = findProfile(m, r.target);
  if (!prof) return `${r.target}${r.v6 ? ' (v6)' : ''}`;
  return `${prof.ports.join(',')} (${prof.name}${r.v6 ? ' (v6)' : ''})`;
}

function table(m: Machine, dir: boolean, numbered: boolean, expand = false): string {
  const rows = ordered(m).map((r) => ({
    to: expand ? verboseTo(m, r) : `${r.target}${r.v6 ? ' (v6)' : ''}`,
    action: label(r.action, dir),
    from: `${r.from ?? 'Anywhere'}${r.v6 ? ' (v6)' : ''}`,
  }));
  if (!rows.length) return '';
  const w1 = Math.max(26, ...rows.map((r) => r.to.length));
  const w2 = Math.max(11, ...rows.map((r) => r.action.length));
  const pre = numbered ? '     ' : '';
  const line = (n: number | null, to: string, a: string, f: string): string => `${n === null ? pre : `[${String(n).padStart(2)}] `}${to.padEnd(w1)} ${a.padEnd(w2)} ${f}\n`;
  let out = line(null, 'To', 'Action', 'From') + line(null, '--', '------', '----');
  rows.forEach((r, i) => { out += line(numbered ? i + 1 : null, r.to, r.action, r.from); });
  return out;
}

function status(m: Machine, mode: 'plain' | 'verbose' | 'numbered'): string {
  const u = m.s.ufw;
  if (!u.enabled) return 'Status: inactive\n';
  let out = 'Status: active\n';
  if (mode === 'verbose') {
    const d = defaults(m);
    const lg = logging(m);
    out += `Logging: ${lg === 'off' ? 'off' : `on (${lg})`}\nDefault: ${d.incoming} (incoming), ${d.outgoing} (outgoing), ${d.routed} (routed)\nNew profiles: skip\n`;
  }
  const t = table(m, mode !== 'plain', mode === 'numbered', mode === 'verbose');
  return out + (t ? `\n${t}\n` : '');
}

// ---------- persistence in /etc/ufw ----------

const CHAINS = (v6: boolean): string => {
  const p = v6 ? 'ufw6' : 'ufw';
  return `*filter\n${['user-input', 'user-output', 'user-forward', 'before-logging-input', 'before-logging-output', 'before-logging-forward', 'user-logging-input', 'user-logging-output', 'user-logging-forward', 'after-logging-input', 'after-logging-output', 'after-logging-forward', 'logging-deny', 'logging-allow', 'user-limit', 'user-limit-accept'].map((c) => `:${p}-${c} - [0:0]\n`).join('')}### RULES ###\n`;
};

function iptablesFor(m: Machine, r: UfwRule): { tuple: string; lines: string[] } {
  const v6 = r.v6;
  const p = v6 ? 'ufw6' : 'ufw';
  const prof = findProfile(m, r.target);
  const src = !r.from || r.from === 'Anywhere' ? null : r.from;
  const any = v6 ? '::/0' : '0.0.0.0/0';
  const jump = r.action === 'allow' ? 'ACCEPT' : r.action === 'deny' ? 'DROP' : r.action === 'reject' ? 'REJECT --reject-with icmp-port-unreachable' : 'ufw-user-limit';
  const spec = prof ? prof.ports[0] : r.target === 'Anywhere' ? '' : r.target;
  const [ports, proto] = spec.split('/');
  const protos = !spec ? [null] : proto ? [proto] : ['tcp', 'udp'];
  const tupleProto = !spec ? 'any' : proto ?? 'any';
  const tuple = `### tuple ### ${r.action} ${tupleProto} ${ports || 'any'} ${any} any ${src ?? any}${prof ? ` ${prof.name} -` : ''} in`;
  const lines: string[] = [];
  const comment = prof ? ` -m comment --comment 'dapp_${prof.name.replace(/ /g, '_')}'` : '';
  for (const pr of protos) {
    const base = `-A ${p}-user-input${pr ? ` -p ${pr}` : ''}${ports ? (ports.includes(',') ? ` -m multiport --dports ${ports}` : ` --dport ${ports}`) : ''}${src ? ` -s ${src}` : ''}`;
    if (r.action === 'limit') {
      lines.push(`${base} -m conntrack --ctstate NEW -m recent --set`, `${base} -m conntrack --ctstate NEW -m recent --update --seconds 30 --hitcount 6 -j ${p}-user-limit`, `${base} -j ${p}-user-limit-accept`);
    } else lines.push(`${base} -j ${jump}${comment}`);
  }
  return { tuple, lines };
}

function rulesFile(m: Machine, v6: boolean): string {
  const p = v6 ? 'ufw6' : 'ufw';
  let out = CHAINS(v6);
  for (const r of m.s.ufw.rules.filter((x) => x.v6 === v6)) {
    const t = iptablesFor(m, r);
    out += `\n${t.tuple}\n${t.lines.join('\n')}\n`;
  }
  out += `\n### END RULES ###\n\n### LOGGING ###\n-A ${p}-after-logging-input -j LOG --log-prefix "[UFW BLOCK] " -m limit --limit 3/min --limit-burst 10\n-A ${p}-after-logging-forward -j LOG --log-prefix "[UFW BLOCK] " -m limit --limit 3/min --limit-burst 10\n-I ${p}-logging-deny -m conntrack --ctstate INVALID -j RETURN -m limit --limit 3/min --limit-burst 10\n-A ${p}-logging-deny -j LOG --log-prefix "[UFW BLOCK] " -m limit --limit 3/min --limit-burst 10\n-A ${p}-logging-allow -j LOG --log-prefix "[UFW ALLOW] " -m limit --limit 3/min --limit-burst 10\n### END LOGGING ###\n\n### RATE LIMITING ###\n-A ${p}-user-limit -m limit --limit 3/minute -j LOG --log-prefix "[UFW LIMIT BLOCK] "\n-A ${p}-user-limit -j REJECT\n-A ${p}-user-limit-accept -j ACCEPT\n### END RATE LIMITING ###\nCOMMIT\n`;
  return out;
}

const UFW_CONF = (enabled: boolean, level: string): string => `# /etc/ufw/ufw.conf\n#\n\n# Set to yes to start on boot. If setting this remotely, be sure to add a rule\n# to allow your remote connection before starting ufw. Eg: 'ufw allow 22/tcp'\nENABLED=${enabled ? 'yes' : 'no'}\n\n# Set the log level for ufw.\nLOGLEVEL=${level}\n`;

/** Write ufw.conf, user.rules and user6.rules from the state (hand edits of these files are not read back). */
function persist(m: Machine): void {
  try {
    m.fs.mkdir('/etc/ufw', ROOT, { parents: true });
    m.fs.writeFile('/etc/ufw/ufw.conf', UFW_CONF(m.s.ufw.enabled, logging(m)), ROOT);
    m.fs.writeFile('/etc/ufw/user.rules', rulesFile(m, false), ROOT, { mode: 0o640 });
    m.fs.writeFile('/etc/ufw/user6.rules', rulesFile(m, true), ROOT, { mode: 0o640 });
    m.fs.chmod('/etc/ufw/user.rules', 0o640, ROOT);
    m.fs.chmod('/etc/ufw/user6.rules', 0o640, ROOT);
  } catch { /* no /etc */ }
}

// ---------- commands ----------

async function confirm(ctx: Ctx, prompt: string, force: boolean): Promise<boolean> {
  if (force) return true;
  const a = await ctx.tty.readLine(prompt);
  return a !== null && /^(y|yes)$/i.test(a.trim());
}

function addRule(ctx: Ctx, spec: Spec, insertAt: number | null): number {
  const m = ctx.m;
  const u = m.s.ufw;
  const outs: string[] = [];
  const versions: boolean[] = [];
  if (spec.v4) versions.push(false);
  if (spec.v6) versions.push(true);
  for (const v6 of versions) {
    const r = mk(spec, v6);
    const sfx = v6 ? ' (v6)' : '';
    const word = !u.enabled ? 'Rules updated' : insertAt !== null ? 'Rule inserted' : 'Rule added';
    if (u.rules.some((x) => same(x, r))) { outs.push(`Skipping ${insertAt !== null ? 'inserting' : 'adding'} existing rule${sfx}`); continue; }
    if (insertAt !== null) {
      const list = u.rules.filter((x) => x.v6 === v6);
      const pos = Math.min(insertAt - 1, list.length);
      const before = list[pos];
      const idx = before ? u.rules.indexOf(before) : u.rules.length;
      u.rules.splice(idx, 0, r);
    } else u.rules.push(r);
    outs.push(`${word}${sfx}`);
  }
  ctx.out(outs.join('\n') + '\n');
  return 0;
}

async function ufw(ctx: Ctx): Promise<number> {
  const m = ctx.m;
  let a = ctx.argv.slice(1);
  let force = false, dry = false;
  while (a[0]?.startsWith('-')) {
    const f = a.shift()!;
    if (f === '--force' || f === '-f') force = true;
    else if (f === '--dry-run') dry = true;
    else if (f === '--help' || f === '-h' || f === 'help') { ctx.out(USAGE); return 0; }
    else if (f === '--version') { ctx.out('ufw 0.36.2\nCopyright 2008-2023 Canonical Ltd.\n'); return 0; }
    else { ctx.err(`ERROR: Invalid syntax\n\n${USAGE}`); return 1; }
  }
  if (ctx.cred.uid !== 0) { ctx.err(NOT_ROOT); return 1; }
  if (!a.length) { ctx.err(USAGE); return 1; }
  if (dry) { ctx.note('--dry-run is not simulated in this lab (it would print the iptables rules)'); return 0; }
  const u = m.s.ufw;
  const cmd = a[0];
  switch (cmd) {
    case 'version': ctx.out('ufw 0.36.2\nCopyright 2008-2023 Canonical Ltd.\n'); return 0;
    case 'status': {
      const mode = a[1];
      if (mode && mode !== 'verbose' && mode !== 'numbered') { ctx.err(`ERROR: Invalid syntax\n\n${USAGE}`); return 1; }
      ctx.out(status(m, (mode as 'verbose' | 'numbered' | undefined) ?? 'plain'));
      return 0;
    }
    case 'enable': {
      if (!(await confirm(ctx, 'Command may disrupt existing ssh connections. Proceed with operation (y|n)? ', force))) { ctx.out('Aborted\n'); return 0; }
      u.enabled = true;
      persist(m);
      ctx.out('Firewall is active and enabled on system startup\n');
      refreshLock(m);
      return 0;
    }
    case 'disable':
      u.enabled = false;
      persist(m);
      ctx.out('Firewall stopped and disabled on system startup\n');
      refreshLock(m);
      return 0;
    case 'reload':
      ctx.out(u.enabled ? 'Firewall reloaded\n' : 'Firewall not enabled (skipping reload)\n');
      return 0;
    case 'reset': {
      if (!(await confirm(ctx, 'Resetting all rules to installed defaults. This may disrupt existing ssh connections. Proceed with operation (y|n)? ', force))) { ctx.out('Aborted\n'); return 0; }
      const ts = strftime('%Y%m%d_%H%M%S', m.now());
      for (const f of ['user.rules', 'before.rules', 'after.rules', 'user6.rules', 'before6.rules', 'after6.rules']) {
        ctx.out(`Backing up '${f}' to '/etc/ufw/${f}.${ts}'\n`);
        try { m.fs.writeFile(`/etc/ufw/${f}.${ts}`, m.fs.readFile(`/etc/ufw/${f}`, ROOT), ROOT, { mode: 0o640 }); } catch { /* only user*.rules exist in the lab */ }
      }
      ctx.out('\n');
      u.enabled = false; u.rules = []; delete u.defaults; delete u.logging;
      persist(m);
      refreshLock(m);
      return 0;
    }
    case 'default': {
      const pol = a[1];
      const dir = a[2] ?? 'incoming';
      if (!['allow', 'deny', 'reject'].includes(pol ?? '') || !['incoming', 'outgoing', 'routed'].includes(dir)) { ctx.err(`ERROR: Invalid syntax\n\n${USAGE}`); return 1; }
      const d = { ...defaults(m) };
      (d as Record<string, string>)[dir] = pol;
      u.defaults = d;
      ctx.out(`Default ${dir} policy changed to '${pol}'\n(be sure to update your rules accordingly)\n`);
      persist(m);
      refreshLock(m);
      return 0;
    }
    case 'logging': {
      const lv = a[1];
      if (!['on', 'off', 'low', 'medium', 'high', 'full'].includes(lv ?? '')) { ctx.err(`ERROR: Invalid syntax\n\n${USAGE}`); return 1; }
      u.logging = lv === 'on' ? 'low' : (lv as 'off' | 'low' | 'medium' | 'high' | 'full');
      persist(m);
      ctx.out(lv === 'off' ? 'Logging disabled\n' : 'Logging enabled\n');
      return 0;
    }
    case 'allow': case 'deny': case 'reject': case 'limit': case 'insert': case 'prepend': {
      let rest = a.slice(1);
      let at: number | null = null;
      if (cmd === 'insert') {
        const n = rest.shift() ?? '';
        const count = u.rules.filter((r) => !r.v6).length;
        if (!/^\d+$/.test(n) || +n < 1 || +n > Math.max(count, 1)) { ctx.err(`ERROR: Invalid position '${n}'\n`); return 1; }
        at = +n;
      } else if (cmd === 'prepend') at = 1;
      const action = (cmd === 'insert' || cmd === 'prepend' ? rest.shift() : cmd) as UfwRule['action'];
      if (!['allow', 'deny', 'reject', 'limit'].includes(action ?? '')) { ctx.err(`ERROR: Invalid syntax\n\n${USAGE}`); return 1; }
      const p = parseSpec(m, action, rest);
      if ('error' in p) { ctx.err(p.error + '\n'); return 1; }
      if ('note' in p) { ctx.note(p.note); return 0; }
      addRule(ctx, p, at);
      persist(m);
      refreshLock(m);
      return 0;
    }
    case 'delete': {
      let rest = a.slice(1);
      if (rest[0] === 'route') { ctx.note('route rules are not simulated in this lab'); return 0; }
      if (rest.length === 1 && /^\d+$/.test(rest[0])) {
        const n = +rest[0];
        const rule = ordered(m)[n - 1];
        if (!rule) { ctx.err(`ERROR: Could not find rule '${rest[0]}'\n`); return 1; }
        if (!(await confirm(ctx, `Deleting:\n ${describe(m, rule)}\nProceed with operation (y|n)? `, force))) { ctx.out('Aborted\n'); return 0; }
        u.rules.splice(u.rules.indexOf(rule), 1);
        ctx.out(`${u.enabled ? 'Rule deleted' : 'Rules updated'}${rule.v6 ? ' (v6)' : ''}\n`);
      } else {
        const action = rest.shift() as UfwRule['action'];
        if (!['allow', 'deny', 'reject', 'limit'].includes(action ?? '')) { ctx.err(`ERROR: Invalid syntax\n\n${USAGE}`); return 1; }
        const p = parseSpec(m, action, rest);
        if ('error' in p) { ctx.err(p.error + '\n'); return 1; }
        if ('note' in p) { ctx.note(p.note); return 0; }
        const outs: string[] = [];
        for (const v6 of [false, true]) {
          if (v6 ? !p.v6 : !p.v4) continue;
          const want = mk(p, v6);
          const i = u.rules.findIndex((x) => same(x, want));
          if (i >= 0) { u.rules.splice(i, 1); outs.push(`${u.enabled ? 'Rule deleted' : 'Rules updated'}${v6 ? ' (v6)' : ''}`); } else outs.push(`Could not delete non-existent rule${v6 ? ' (v6)' : ''}`);
        }
        ctx.out(outs.join('\n') + '\n');
      }
      persist(m);
      refreshLock(m);
      return 0;
    }
    case 'show': {
      if (a[1] === 'added') {
        const lines = ordered(m).filter((r) => !r.v6 || !u.rules.some((x) => !x.v6 && x.action === r.action && x.target === r.target)).map((r) => `ufw ${describe(m, r)}`);
        ctx.out(`Added user rules (see 'ufw status' for running firewall):\n${lines.length ? lines.join('\n') : '(None)'}\n`);
        return 0;
      }
      ctx.note(`'ufw show ${a[1] ?? ''}' is not simulated in this lab (try 'ufw show added')`);
      return 0;
    }
    case 'app': return app(ctx, a.slice(1));
    case 'route': ctx.note('route rules are not simulated in this lab'); return 0;
    default:
      ctx.err(`ERROR: Invalid syntax\n\n${USAGE}`);
      return 1;
  }
}

function app(ctx: Ctx, a: string[]): number {
  const m = ctx.m;
  if (a[0] === 'list') {
    ctx.out(`Available applications:\n${profiles(m).map((p) => p.name).sort().map((n) => `  ${n}`).join('\n')}\n`);
    return 0;
  }
  if (a[0] === 'info' && a[1]) {
    const p = findProfile(m, a[1]);
    if (!p) { ctx.err(`ERROR: Could not find profile '${a[1]}'\n`); return 1; }
    const multi = p.ports.length > 1 || /[,:]/.test(p.ports[0] ?? '');
    ctx.out(`Profile: ${p.name}\nTitle: ${p.title}\nDescription: ${p.description}\n\n${multi ? 'Ports' : 'Port'}:\n${p.ports.map((x) => `  ${x}`).join('\n')}\n`);
    return 0;
  }
  if (a[0] === 'update' || a[0] === 'default') { ctx.note(`'ufw app ${a[0]}' is not simulated in this lab`); return 0; }
  ctx.err(`ERROR: Invalid syntax\n\n${USAGE}`);
  return 1;
}

register('ufw', ufw, { pkg: 'ufw', path: '/usr/sbin/ufw' });
