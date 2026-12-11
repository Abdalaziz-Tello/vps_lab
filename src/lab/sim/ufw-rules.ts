// ufw rule evaluation shared by ufw, ssh and the reconnect check: app profiles and "does this port get in?".
import type { UfwRule } from '../types';
import type { Machine } from '../core/machine';

const ROOT = { uid: 0, gid: 0, groups: [0] };
/** Where the student's own connection comes from (matches `ss`). */
export const CLIENT_IP = '198.51.100.23';

export interface Profile { name: string; title: string; description: string; ports: string[] }

export function profiles(m: Machine): Profile[] {
  const out: Profile[] = [];
  let names: string[] = [];
  try { names = m.fs.readdir('/etc/ufw/applications.d', ROOT).sort(); } catch { return out; }
  for (const f of names) {
    let text: string;
    try { text = m.fs.readFile(`/etc/ufw/applications.d/${f}`, ROOT); } catch { continue; }
    let cur: Profile | null = null;
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const h = /^\[(.+)\]$/.exec(line);
      if (h) { cur = { name: h[1], title: '', description: '', ports: [] }; out.push(cur); continue; }
      const kv = /^([^=]+)=(.*)$/.exec(line);
      if (!kv || !cur) continue;
      const k = kv[1].trim().toLowerCase();
      if (k === 'title') cur.title = kv[2].trim();
      else if (k === 'description') cur.description = kv[2].trim();
      else if (k === 'ports') cur.ports = kv[2].trim().split('|');
    }
  }
  return out;
}
export const findProfile = (m: Machine, name: string): Profile | undefined => profiles(m).find((p) => p.name.toLowerCase() === name.toLowerCase());


const DEFAULTS = { incoming: 'deny', outgoing: 'allow', routed: 'disabled' } as const;
export const defaults = (m: Machine) => m.s.ufw.defaults ?? { ...DEFAULTS };
export const logging = (m: Machine): string => m.s.ufw.logging ?? 'low';

function portSpecHas(spec: string, port: number): boolean {
  const [ports, proto] = spec.split('/');
  if (proto && proto !== 'tcp') return false;
  return ports.split(',').some((p) => {
    const [a, b] = p.split(':').map(Number);
    return b === undefined ? a === port : port >= a && port <= b;
  });
}

function ruleCoversPort(m: Machine, r: UfwRule, port: number): boolean {
  if (r.target === 'Anywhere') return true;
  const prof = findProfile(m, r.target);
  if (prof) return prof.ports.some((p) => portSpecHas(p, port));
  return portSpecHas(r.target, port);
}

function ipToNum(ip: string): number { return ip.split('.').reduce((a, o) => a * 256 + +o, 0); }
function fromMatches(from: string | undefined, ip: string): boolean {
  if (!from || from === 'Anywhere') return true;
  if (from.includes(':')) return false;
  const [net, bits] = from.split('/');
  const b = bits === undefined ? 32 : +bits;
  const mask = b === 0 ? 0 : (0xffffffff << (32 - b)) >>> 0;
  return ((ipToNum(net) & mask) >>> 0) === ((ipToNum(ip) & mask) >>> 0);
}

/** Would a connection from the student's laptop to this TCP port get through the firewall right now? */
export function portAllowed(m: Machine, port: number): boolean {
  const u = m.s.ufw;
  if (!u.enabled) return true;
  for (const r of u.rules) {
    if (r.v6 || !fromMatches(r.from, CLIENT_IP) || !ruleCoversPort(m, r, port)) continue;
    return r.action === 'allow' || r.action === 'limit';
  }
  return defaults(m).incoming === 'allow';
}
