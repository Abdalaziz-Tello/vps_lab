// Network commands (Task 12): ping (iputils 20240117), ip (iproute2 6.1), ss, netstat/ifconfig (net-tools),
// dig/nslookup/host (bind9). Addresses and listening sockets come from the machine state.
import type { Machine } from '../core/machine';
import type { Shell } from '../shell/exec';
import { register } from '../shell/registry';
import { resolveHost, SERVER_IP } from '../sim/http';
import { externalIp } from '../sim/http-sites';
import { nginxSites } from '../sim/nginx-conf';
import { syncNginxListeners } from './nginx';
import { syncDockerListeners } from './docker-state';
import { syncDbListeners } from './db-state';
import { procTable } from './procs';
import { strftime } from './system';
import { CATALOG } from '../sim/catalog';

const MAC = '52:54:00:3a:7c:11';
const LL6 = 'fe80::5054:ff:fe3a:7c11';
const dockerUp = (m: Machine) => !!m.s.services.docker?.active;

// ---------- ping ----------

/** Deterministic round-trip times (ms) for packet `seq`. */
function rtt(seq: number, base: number): number {
  const j = [0.034, 0.045, 0.052, 0.041, 0.038, 0.047, 0.036, 0.05, 0.043, 0.039][(seq - 1) % 10];
  return base === 0 ? j : base + j * 40;
}

register('ping', async (ctx) => {
  const a = ctx.argv.slice(1);
  let count = Infinity;
  let quiet = false;
  let host: string | null = null;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    if (x === '-c') {
      const v = a[++i];
      if (v === undefined) { ctx.err("ping: option requires an argument -- 'c'\n"); return 2; }
      if (!/^\d+$/.test(v) || +v < 1) { ctx.err(`ping: invalid argument: '${v}': out of range: 1 <= value <= 9223372036854775807\n`); return 1; }
      count = +v;
      continue;
    }
    if (/^-c\d+$/.test(x)) { count = +x.slice(2); continue; }
    if (x === '-q') { quiet = true; continue; }
    if (x === '-4' || x === '-n') continue;
    if (['-i', '-W', '-w', '-s', '-t', '-I'].includes(x)) { ctx.note(`option ${x} is not simulated in this lab`); i++; continue; }
    if (x.startsWith('-') && x.length > 1) { ctx.err(`ping: invalid option -- '${x[1]}'\n`); return 2; }
    host = x;
  }
  if (host === null) { ctx.err('ping: usage error: Destination address required\n'); return 2; }
  const r = resolveHost(ctx.m, host);
  let ip: string;
  let base = 0;
  let replies = true;
  if (r.kind === 'none') {
    if (r.why !== 'resolve') ctx.note('this lab has no internet access beyond a few known sites');
    ctx.err(`ping: ${host}: ${r.why === 'resolve' ? 'Name or service not known' : 'Temporary failure in name resolution'}\n`);
    return 2;
  } else if (r.kind === 'external') {
    ip = r.ip;
    base = 11.2;
    if (!externalIp(host)) { replies = false; ctx.note('this lab has no internet access beyond a few known sites'); }
  } else ip = r.ip;
  const isIp = /^[\d.]+$/.test(host);
  const label = isIp ? ip : `${host} (${ip})`;
  ctx.out(`PING ${isIp ? ip : host} (${ip}) 56(84) bytes of data.\n`);
  const sh = ctx.sh as Shell;
  const times: number[] = [];
  let sent = 0;
  while (sent < count) {
    sent++;
    if (replies) {
      const t = rtt(sent, base);
      times.push(t);
      if (!quiet) ctx.out(`64 bytes from ${label}: icmp_seq=${sent} ttl=${r.kind === 'local' ? 64 : 56} time=${t < 1 ? t.toFixed(3) : t.toFixed(1)} ms\n`);
    }
    await ctx.tty.yield();
    if (ctx.tty.interrupted() || sent >= count) break;
    for (let k = 0; k < 10 && !ctx.tty.interrupted(); k++) await sh.delay(100);
    if (ctx.tty.interrupted()) break;
  }
  const intr = ctx.tty.interrupted();
  if (intr && ctx.isatty) ctx.out('^C');
  const got = times.length;
  const loss = Math.round(((sent - got) * 100) / sent);
  const elapsed = (sent - 1) * 1000 + Math.floor(1.5 * (sent - 1));
  ctx.out(`\n--- ${isIp ? ip : host} ping statistics ---\n${sent} packets transmitted, ${got} received, ${loss}% packet loss, time ${elapsed}ms\n`);
  if (got) {
    const min = Math.min(...times), max = Math.max(...times);
    const avg = times.reduce((s, x) => s + x, 0) / got;
    const mdev = Math.sqrt(times.reduce((s, x) => s + x * x, 0) / got - avg * avg);
    ctx.out(`rtt min/avg/max/mdev = ${[min, avg, max, mdev].map((x) => x.toFixed(3)).join('/')} ms\n`);
  } else ctx.out('\n');
  return got ? 0 : 1;
}, { pkg: 'iputils-ping' });

// ---------- ip ----------

interface Iface { idx: number; name: string; flags: string; mtu: number; qdisc: string; state: string; qlen: string; link: string; alt?: string; v4?: string; v4brd?: string; scope4: string; v6: string; scope6: string }

function ifaces(m: Machine): Iface[] {
  const out: Iface[] = [
    { idx: 1, name: 'lo', flags: 'LOOPBACK,UP,LOWER_UP', mtu: 65536, qdisc: 'noqueue', state: 'UNKNOWN', qlen: ' qlen 1000', link: 'link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00', v4: '127.0.0.1/8', scope4: 'host lo', v6: '::1/128', scope6: 'host noprefixroute' },
    { idx: 2, name: 'eth0', flags: 'BROADCAST,MULTICAST,UP,LOWER_UP', mtu: 1500, qdisc: 'fq_codel', state: 'UP', qlen: ' qlen 1000', link: `link/ether ${MAC} brd ff:ff:ff:ff:ff:ff`, alt: 'enp0s3', v4: `${SERVER_IP}/24`, v4brd: '203.0.113.255', scope4: 'global eth0', v6: `${LL6}/64`, scope6: 'link' },
  ];
  if (dockerUp(m)) out.push({ idx: 3, name: 'docker0', flags: 'NO-CARRIER,BROADCAST,MULTICAST,UP', mtu: 1500, qdisc: 'noqueue', state: 'DOWN', qlen: ' ', link: 'link/ether 02:42:5e:8a:1c:3b brd ff:ff:ff:ff:ff:ff', v4: '172.17.0.1/16', v4brd: '172.17.255.255', scope4: 'global docker0', v6: '', scope6: '' });
  return out;
}

const IP_USAGE = `Usage: ip [ OPTIONS ] OBJECT { COMMAND | help }
       ip [ -force ] -batch filename
where  OBJECT := { address | addrlabel | amt | fou | help | ila | ioam | l2tp | link |
                   macsec | maddress | monitor | mptcp | mroute | mrule |
                   neighbor | neighbour | netconf | netns | nexthop | ntable |
                   ntbl | route | rule | sr | stats | tap | tcpmetrics |
                   token | tunnel | tuntap | vrf | xfrm }
       OPTIONS := { -V[ersion] | -s[tatistics] | -d[etails] | -r[esolve] |
                    -h[uman-readable] | -iec | -j[son] | -p[retty] |
                    -f[amily] { inet | inet6 | mpls | bridge | link } |
                    -4 | -6 | -M | -B | -0 |
                    -l[oops] { maximum-addr-flush-attempts } | -br[ief] |
                    -o[neline] | -t[imestamp] | -ts[hort] | -b[atch] [filename] |
                    -rc[vbuf] [size] | -n[etns] name | -N[umeric] | -a[ll] |
                    -c[olor]}
`;

const isPrefix = (word: string, full: string, min = 1) => word.length >= min && full.startsWith(word);

register('ip', async (ctx) => {
  const a = ctx.argv.slice(1);
  let fam: 4 | 6 | null = null;
  let brief = false;
  while (a.length && a[0].startsWith('-')) {
    const o = a.shift()!.replace(/^--?/, '');
    if (o === '4') fam = 4;
    else if (o === '6') fam = 6;
    else if (isPrefix(o, 'brief', 2)) brief = true;
    else if (o === 'c' || isPrefix(o, 'color') || o.startsWith('color=') || o === 's' || isPrefix(o, 'details') || isPrefix(o, 'numeric') || o === 'N') continue;
    else if (o === 'V' || isPrefix(o, 'Version')) { ctx.out('ip utility, iproute2-6.1.0, libbpf 1.3.0\n'); return 0; }
    else if (o === 'h' || isPrefix(o, 'help')) { ctx.err(IP_USAGE); return 255; }
    else { ctx.err(`Option "-${o}" is unknown, try "ip -help".\n`); return 255; }
  }
  const obj = a.shift();
  if (obj === undefined) { ctx.err(IP_USAGE); return 255; }
  const cmd = a.shift() ?? 'show';
  const m = ctx.m;
  const isShow = ['show', 'list', 'lst', 'sh', 'ls', 'l', 's'].includes(cmd);
  const change = (what: string) => {
    if (ctx.cred.uid !== 0) { ctx.err('RTNETLINK answers: Operation not permitted\n'); return 2; }
    ctx.note(`changing ${what} is not simulated in this lab`);
    return 1;
  };
  if (isPrefix(obj, 'address') || obj === 'a' || obj === 'addr') {
    if (!isShow) return cmd === 'help' ? (ctx.err('Usage: ip address {add|change|replace} IFADDR dev IFNAME [ LIFETIME ]\n'), 255) : change('addresses');
    let list = ifaces(m);
    const dev = a[0] === 'dev' ? a[1] : a[0];
    if (dev !== undefined) {
      list = list.filter((i) => i.name === dev);
      if (!list.length) { ctx.err(`Device "${dev}" does not exist.\n`); return 1; }
    }
    ctx.out(list.map((i) => renderAddr(i, fam, brief)).join(''));
    return 0;
  }
  if (isPrefix(obj, 'link')) {
    if (!isShow) return change('links');
    const list = ifaces(m).filter((i) => a.length === 0 || i.name === (a[0] === 'dev' ? a[1] : a[0]));
    if (!list.length) { ctx.err(`Device "${a[0] === 'dev' ? a[1] : a[0]}" does not exist.\n`); return 1; }
    ctx.out(list.map((i) => brief
      ? `${i.name.padEnd(16)} ${i.state.padEnd(14)} ${i.link.split(' ')[1]} <${i.flags}> \n`
      : `${i.idx}: ${i.name}: <${i.flags}> mtu ${i.mtu} qdisc ${i.qdisc} state ${i.state} mode DEFAULT group default${i.qlen}\n    ${i.link}\n${i.alt ? `    altname ${i.alt}\n` : ''}`).join(''));
    return 0;
  }
  if (isPrefix(obj, 'route') || obj === 'r') {
    if (!isShow && cmd !== 'get') return change('routes');
    if (cmd === 'get') {
      const dst = a[0] ?? '';
      if (/^127\./.test(dst) || dst === SERVER_IP) ctx.out(`local ${dst} dev lo src ${dst === SERVER_IP ? SERVER_IP : '127.0.0.1'} uid ${ctx.cred.uid} \n    cache <local> \n`);
      else ctx.out(`${dst} via 203.0.113.1 dev eth0 src ${SERVER_IP} uid ${ctx.cred.uid} \n    cache \n`);
      return 0;
    }
    if (fam === 6) { ctx.out('fe80::/64 dev eth0 proto kernel metric 256 pref medium\n'); return 0; }
    let s = 'default via 203.0.113.1 dev eth0 proto static \n';
    if (dockerUp(m)) s += '172.17.0.0/16 dev docker0 proto kernel scope link src 172.17.0.1 linkdown \n';
    s += `203.0.113.0/24 dev eth0 proto kernel scope link src ${SERVER_IP} \n`;
    ctx.out(s);
    return 0;
  }
  if (isPrefix(obj, 'neighbour') || isPrefix(obj, 'neighbor')) {
    ctx.out('203.0.113.1 dev eth0 lladdr 52:54:00:12:35:02 REACHABLE \n');
    return 0;
  }
  if (obj === 'help') { ctx.err(IP_USAGE); return 255; }
  ctx.err(`Object "${obj}" is unknown, try "ip help".\n`);
  return 255;
}, { pkg: 'iproute2', path: '/usr/bin/ip' });

function renderAddr(i: Iface, fam: 4 | 6 | null, brief: boolean): string {
  if (brief) {
    const addrs = [fam !== 6 ? i.v4 : '', fam !== 4 ? i.v6 : ''].filter(Boolean).join(' ');
    return `${i.name.padEnd(16)} ${i.state.padEnd(14)} ${addrs} \n`;
  }
  let s = `${i.idx}: ${i.name}: <${i.flags}> mtu ${i.mtu} qdisc ${i.qdisc} state ${i.state} group default${i.qlen}\n`;
  if (fam === null) s += `    ${i.link}\n${i.alt ? `    altname ${i.alt}\n` : ''}`;
  if (fam !== 6 && i.v4) s += `    inet ${i.v4}${i.v4brd ? ` brd ${i.v4brd}` : ''} scope ${i.scope4}\n       valid_lft forever preferred_lft forever\n`;
  if (fam !== 4 && i.v6) s += `    inet6 ${i.v6} scope ${i.scope6} \n       valid_lft forever preferred_lft forever\n`;
  return s;
}

// ---------- sockets (ss, netstat) ----------

interface Sock { proto: 'tcp' | 'udp'; v6: boolean; state: 'LISTEN' | 'UNCONN' | 'ESTAB'; rq: number; sq: number; addr: string; port: number; peer: string; pport: string; procs: { name: string; pid: number; fd: number }[]; prog: string }

const SERVICES: Record<number, string> = { 22: 'ssh', 53: 'domain', 80: 'http', 443: 'https', 3306: 'mysql', 5432: 'postgresql', 6379: 'redis', 25: 'smtp', 8080: 'http-alt' };

function pidOf(m: Machine, prefix: string, fallback: number): number {
  return procTable(m).find((p) => p.cmd.startsWith(prefix) || p.comm === prefix)?.pid ?? fallback;
}

function sockets(m: Machine): Sock[] {
  syncNginxListeners(m);
  syncDockerListeners(m);
  syncDbListeners(m);
  const out: Sock[] = [];
  const resolved = pidOf(m, '/usr/lib/systemd/systemd-resolved', 342);
  const add = (s: Omit<Sock, 'rq' | 'peer' | 'pport'> & Partial<Pick<Sock, 'rq' | 'peer' | 'pport'>>) => out.push({ rq: 0, peer: s.v6 ? '[::]' : '0.0.0.0', pport: '*', ...s });
  add({ proto: 'udp', v6: false, state: 'UNCONN', sq: 0, addr: '127.0.0.54', port: 53, procs: [{ name: 'systemd-resolve', pid: resolved, fd: 16 }], prog: `${resolved}/systemd-resolve` });
  add({ proto: 'udp', v6: false, state: 'UNCONN', sq: 0, addr: '127.0.0.53%lo', port: 53, procs: [{ name: 'systemd-resolve', pid: resolved, fd: 14 }], prog: `${resolved}/systemd-resolve` });
  add({ proto: 'tcp', v6: false, state: 'LISTEN', sq: 4096, addr: '127.0.0.53%lo', port: 53, procs: [{ name: 'systemd-resolve', pid: resolved, fd: 15 }], prog: `${resolved}/systemd-resolve` });
  add({ proto: 'tcp', v6: false, state: 'LISTEN', sq: 4096, addr: '127.0.0.54', port: 53, procs: [{ name: 'systemd-resolve', pid: resolved, fd: 17 }], prog: `${resolved}/systemd-resolve` });
  const master = pidOf(m, 'nginx: master', 1100);
  const workers = procTable(m).filter((p) => p.cmd.startsWith('nginx: worker')).map((p) => p.pid);
  let fd = 5;
  const seen = new Set<string>();
  for (const s of nginxSites(m)) for (const l of s.listen) {
    if (seen.has(l.addr)) continue;
    seen.add(l.addr);
    const host = l.addr.slice(0, l.addr.lastIndexOf(':'));
    const v6 = host.startsWith('[');
    const pr = [...workers.slice().reverse(), master].map((pid) => ({ name: 'nginx', pid, fd }));
    add({ proto: 'tcp', v6, state: 'LISTEN', sq: 511, addr: host === '*' ? '0.0.0.0' : host, port: l.port, procs: pr, prog: `${master}/nginx: master` });
    fd++;
  }
  for (const l of m.s.listeners) {
    if (l.owner === 'nginx') continue;
    const o = l.owner;
    if (o === 'sshd') {
      add({ proto: 'tcp', v6: true, state: 'LISTEN', sq: 4096, addr: '*', port: l.port, peer: '*', procs: [{ name: 'sshd', pid: 612, fd: 3 }, { name: 'systemd', pid: 1, fd: 88 }], prog: '1/init' });
      continue;
    }
    const local = (name: string, pid: number, sq: number, v6too = true) => {
      add({ proto: 'tcp', v6: false, state: 'LISTEN', sq, addr: '127.0.0.1', port: l.port, procs: [{ name, pid, fd: 6 }], prog: `${pid}/${name}` });
      if (v6too) add({ proto: 'tcp', v6: true, state: 'LISTEN', sq, addr: '[::1]', port: l.port, procs: [{ name, pid, fd: 7 }], prog: `${pid}/${name}` });
    };
    if (o.startsWith('postgres')) local('postgres', pidOf(m, '/usr/lib/postgresql', 1300), 200);
    else if (o.startsWith('mysql')) local('mysqld', pidOf(m, '/usr/sbin/mysqld', 1400), 151, false);
    else if (o.startsWith('redis')) local('redis-server', pidOf(m, '/usr/bin/redis-server', 1500), 511);
    else if (o.startsWith('docker')) {
      const pid = 2000 + l.port % 1000;
      add({ proto: 'tcp', v6: false, state: 'LISTEN', sq: 4096, addr: '0.0.0.0', port: l.port, procs: [{ name: 'docker-proxy', pid, fd: 4 }], prog: `${pid}/docker-proxy` });
      add({ proto: 'tcp', v6: true, state: 'LISTEN', sq: 4096, addr: '[::]', port: l.port, procs: [{ name: 'docker-proxy', pid: pid + 1, fd: 4 }], prog: `${pid + 1}/docker-proxy` });
    } else {
      const name = o.startsWith('pm2') || o.startsWith('node') ? 'node' : o.split(':')[0].slice(0, 15);
      const pid = pidOf(m, 'node ', 1600);
      add({ proto: 'tcp', v6: true, state: 'LISTEN', sq: 511, addr: '*', port: l.port, peer: '*', procs: [{ name, pid, fd: 21 }], prog: `${pid}/${name}` });
    }
  }
  return out;
}

const sockOrder = (a: Sock, b: Sock) => (a.proto !== b.proto ? (a.proto === 'udp' ? -1 : 1) : (a.v6 ? 1 : 0) - (b.v6 ? 1 : 0));

register('ss', async (ctx) => {
  let t = false, u = false, l = false, n = false, p = false, all = false;
  for (const x of ctx.argv.slice(1)) {
    if (x.startsWith('--')) {
      const k = x.slice(2);
      if (k === 'tcp') t = true; else if (k === 'udp') u = true; else if (k === 'listening') l = true; else if (k === 'numeric') n = true;
      else if (k === 'processes') p = true; else if (k === 'all') all = true;
      else { ctx.err(`ss: unrecognized option '${x}'\nUsage: ss [ OPTIONS ]\n       ss [ OPTIONS ] [ FILTER ]\n`); return 255; }
      continue;
    }
    if (!x.startsWith('-')) { ctx.note('ss filters are not simulated in this lab'); continue; }
    for (const c of x.slice(1)) {
      if (c === 't') t = true; else if (c === 'u') u = true; else if (c === 'l') l = true; else if (c === 'n') n = true;
      else if (c === 'p') p = true; else if (c === 'a') all = true; else if ('4eomiHr6'.includes(c)) continue;
      else { ctx.err(`ss: invalid option -- '${c}'\nUsage: ss [ OPTIONS ]\n       ss [ OPTIONS ] [ FILTER ]\n`); return 255; }
    }
  }
  if (!t && !u) { t = true; u = true; }
  let list = sockets(ctx.m).filter((s) => (s.proto === 'tcp' ? t : u));
  const estab: Sock = { proto: 'tcp', v6: false, state: 'ESTAB', rq: 0, sq: 0, addr: SERVER_IP, port: 22, peer: '198.51.100.23', pport: '52814', procs: [{ name: 'sshd', pid: 1205, fd: 4 }], prog: '1205/sshd: root@pts' };
  if (l) list = list.filter((s) => s.state !== 'ESTAB');
  else if (all) { if (t) list.push(estab); }
  else list = t ? [estab] : [];
  list.sort(sockOrder);
  const root = ctx.cred.uid === 0;
  const showNetid = t && u;
  const port = (x: number) => (n ? String(x) : SERVICES[x] ?? String(x));
  const A = Math.max(13, ...list.map((s) => s.addr.length));
  const P = Math.max(5, ...list.map((s) => port(s.port).length + 1));
  const B = Math.max(12, ...list.map((s) => s.peer.length));
  const Q = Math.max(4, ...list.map((s) => s.pport.length));
  const st = (s: string) => s.padEnd(6);
  let outText = `${showNetid ? 'Netid ' : ''}${st('State')} Recv-Q Send-Q ${'Local Address'.padStart(A)}:${'Port'.padEnd(P)} ${'Peer Address'.padStart(B)}:${'Port'.padEnd(Q)}Process\n`;
  for (const s of list) {
    const proc = p && root ? `users:(${s.procs.map((x) => `("${x.name}",pid=${x.pid},fd=${x.fd})`).join(',')})` : '';
    outText += `${showNetid ? s.proto.padEnd(6) : ''}${st(s.state)} ${String(s.rq).padEnd(6)} ${String(s.sq).padEnd(6)} ${s.addr.padStart(A)}:${port(s.port).padEnd(P)} ${s.peer.padStart(B)}:${s.pport.padEnd(Q)}${proc}\n`;
  }
  ctx.out(outText);
  return 0;
}, { pkg: 'iproute2', path: '/usr/bin/ss' });

register('netstat', async (ctx) => {
  let t = false, u = false, l = false, n = false, p = false;
  for (const x of ctx.argv.slice(1)) {
    if (x.startsWith('--')) {
      const k = x.slice(2);
      if (k === 'tcp') t = true; else if (k === 'udp') u = true; else if (k === 'listening') l = true; else if (k === 'numeric') n = true; else if (k === 'program') p = true;
      else { ctx.err(`netstat: unrecognized option '${x}'\n`); return 1; }
      continue;
    }
    for (const c of x.replace(/^-/, '')) {
      if (c === 't') t = true; else if (c === 'u') u = true; else if (c === 'l') l = true; else if (c === 'n') n = true; else if (c === 'p') p = true;
      else if ('ae46'.includes(c)) continue;
      else { ctx.err(`netstat: invalid option -- '${c}'\n`); return 1; }
    }
  }
  if (!t && !u) { t = true; u = true; }
  const root = ctx.cred.uid === 0;
  if (p && !root) ctx.err('(Not all processes could be identified, non-owned process info\n will not be shown, you would have to be root to see it all.)\n');
  let list = sockets(ctx.m).filter((s) => (s.proto === 'tcp' ? t : u));
  if (!l) list = [];
  list.sort((a, b) => (a.proto !== b.proto ? (a.proto === 'tcp' ? -1 : 1) : (a.v6 ? 1 : 0) - (b.v6 ? 1 : 0)));
  const port = (x: number) => (n ? String(x) : SERVICES[x] ?? String(x));
  const addr = (s: Sock) => {
    const a = s.addr.replace('%lo', '').replace(/^\[|\]$/g, '');
    const host = a === '*' ? (s.v6 ? '::' : '0.0.0.0') : a;
    return `${host}:${port(s.port)}`;
  };
  let outText = `Active Internet connections (${l ? 'only servers' : 'w/o servers'})\nProto Recv-Q Send-Q Local Address           Foreign Address         State      ${p ? ' PID/Program name    ' : ''}\n`;
  for (const s of list) {
    const proto = s.proto + (s.v6 ? '6' : '');
    const foreign = s.v6 ? ':::*' : '0.0.0.0:*';
    const state = s.proto === 'udp' ? '' : 'LISTEN';
    outText += `${proto.padEnd(5)} ${String(s.rq).padStart(6)} ${'0'.padStart(6)} ${addr(s).padEnd(23)} ${foreign.padEnd(23)} ${state.padEnd(11)}${p ? `${(root ? s.prog : '-').slice(0, 19).padEnd(20)}` : ''}\n`;
  }
  ctx.out(outText);
  return 0;
}, { pkg: 'net-tools', path: '/usr/bin/netstat' });

register('ifconfig', async (ctx) => {
  const blocks: Record<string, string> = {
    docker0: 'docker0: flags=4099<UP,BROADCAST,MULTICAST>  mtu 1500\n        inet 172.17.0.1  netmask 255.255.0.0  broadcast 172.17.255.255\n        ether 02:42:5e:8a:1c:3b  txqueuelen 0  (Ethernet)\n        RX packets 0  bytes 0 (0.0 B)\n        RX errors 0  dropped 0  overruns 0  frame 0\n        TX packets 0  bytes 0 (0.0 B)\n        TX errors 0  dropped 0 overruns 0  carrier 0  collisions 0\n\n',
    eth0: `eth0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500\n        inet ${SERVER_IP}  netmask 255.255.255.0  broadcast 203.0.113.255\n        inet6 ${LL6}  prefixlen 64  scopeid 0x20<link>\n        ether ${MAC}  txqueuelen 1000  (Ethernet)\n        RX packets 184213  bytes 251245873 (251.2 MB)\n        RX errors 0  dropped 0  overruns 0  frame 0\n        TX packets 61249  bytes 9123844 (9.1 MB)\n        TX errors 0  dropped 0 overruns 0  carrier 0  collisions 0\n\n`,
    lo: 'lo: flags=73<UP,LOOPBACK,RUNNING>  mtu 65536\n        inet 127.0.0.1  netmask 255.0.0.0\n        inet6 ::1  prefixlen 128  scopeid 0x10<host>\n        loop  txqueuelen 1000  (Local Loopback)\n        RX packets 1312  bytes 112840 (112.8 KB)\n        RX errors 0  dropped 0  overruns 0  frame 0\n        TX packets 1312  bytes 112840 (112.8 KB)\n        TX errors 0  dropped 0 overruns 0  carrier 0  collisions 0\n\n',
  };
  if (!dockerUp(ctx.m)) delete blocks.docker0;
  const which = ctx.argv.slice(1).filter((x) => !x.startsWith('-'));
  if (which.length) {
    if (which.length > 1 && ctx.cred.uid !== 0) { ctx.err('SIOCSIFFLAGS: Operation not permitted\n'); return 1; }
    if (which.length > 1) { ctx.note('changing interfaces is not simulated in this lab'); return 1; }
    const b = blocks[which[0]];
    if (!b) { ctx.err(`${which[0]}: error fetching interface information: Device not found\n`); return 1; }
    ctx.out(b);
    return 0;
  }
  ctx.out(Object.values(blocks).join(''));
  return 0;
}, { pkg: 'net-tools', path: '/usr/sbin/ifconfig' });

// ---------- DNS (canned answers through systemd-resolved) ----------

/** A records as the stub resolver answers them (no /etc/hosts). null = NXDOMAIN, 'net' = no internet. */
function dnsA(m: Machine, name: string): string[] | null | 'net' {
  const h = name.toLowerCase().replace(/\.$/, '');
  if (h === 'localhost') return ['127.0.0.1'];
  if (h === 'vps') return [SERVER_IP];
  const ext = externalIp(h);
  if (ext) return [ext];
  if (nginxSites(m).some((s) => s.serverNames.includes(h))) return [SERVER_IP];
  if (h === 'raw.githubusercontent.com') return ['185.199.108.133'];
  if (/^[\d.]+$/.test(h)) return [h];
  return h.includes('.') ? 'net' : null;
}

const NO_NET = 'this lab has no internet access beyond a few known sites';
/** `9.18.28-0ubuntu0.24.04.1-Ubuntu`, from the catalog version of bind9-dnsutils (epoch dropped). */
const DIG_VERSION = `${CATALOG['bind9-dnsutils'].version.replace(/^\d+:/, '')}-Ubuntu`;

register('nslookup', async (ctx) => {
  const name = ctx.argv.slice(1).find((x) => !x.startsWith('-'));
  if (!name) { ctx.note('interactive nslookup is not simulated in this lab'); return 1; }
  const a = dnsA(ctx.m, name);
  const head = 'Server:\t\t127.0.0.53\nAddress:\t127.0.0.53#53\n\n';
  if (a === 'net') { ctx.note(NO_NET); ctx.out(';; communications error to 127.0.0.53#53: timed out\n;; communications error to 127.0.0.53#53: timed out\n;; communications error to 127.0.0.53#53: timed out\n;; no servers could be reached\n\n'); return 1; }
  if (a === null) { ctx.out(`${head}** server can't find ${name}: NXDOMAIN\n\n`); return 1; }
  ctx.out(`${head}${name === 'localhost' ? '' : 'Non-authoritative answer:\n'}${a.map((ip) => `Name:\t${name}\nAddress: ${ip}\n`).join('')}${name === 'localhost' ? 'Name:\tlocalhost\nAddress: ::1\n' : ''}\n`);
  return 0;
}, { pkg: 'bind9-dnsutils' });

register('host', async (ctx) => {
  const name = ctx.argv.slice(1).find((x) => !x.startsWith('-'));
  if (!name) { ctx.err('Usage: host [-aCdilrTvVw] [-c class] [-N ndots] [-t type] [-W time]\n            [-R number] [-m flag] [-p port] hostname [server]\n'); return 1; }
  const a = dnsA(ctx.m, name);
  if (a === 'net') { ctx.note(NO_NET); ctx.out(';; communications error to 127.0.0.53#53: timed out\n;; no servers could be reached\n'); return 1; }
  if (a === null) { ctx.out(`Host ${name} not found: 3(NXDOMAIN)\n`); return 1; }
  ctx.out(a.map((ip) => `${name} has address ${ip}\n`).join(''));
  return 0;
}, { pkg: 'bind9-host' });

register('dig', async (ctx) => {
  const args = ctx.argv.slice(1);
  const short = args.includes('+short');
  const name = args.find((x) => !x.startsWith('+') && !x.startsWith('-') && !x.startsWith('@') && !['A', 'a', 'IN'].includes(x)) ?? '.';
  const a = dnsA(ctx.m, name);
  if (a === 'net') {
    ctx.note(NO_NET);
    ctx.out(`;; communications error to 127.0.0.53#53: timed out\n;; communications error to 127.0.0.53#53: timed out\n;; communications error to 127.0.0.53#53: timed out\n\n; <<>> DiG ${DIG_VERSION} <<>> ${args.join(' ')}\n;; global options: +cmd\n;; no servers could be reached\n`);
    return 9;
  }
  if (short) { ctx.out((a ?? []).map((ip) => `${ip}\n`).join('')); return 0; }
  const fq = name.endsWith('.') ? name : `${name}.`;
  const ans = a ?? [];
  let s = `\n; <<>> DiG ${DIG_VERSION} <<>> ${args.join(' ')}\n;; global options: +cmd\n;; Got answer:\n`;
  s += `;; ->>HEADER<<- opcode: QUERY, status: ${a ? 'NOERROR' : 'NXDOMAIN'}, id: 41720\n;; flags: qr rd ra; QUERY: 1, ANSWER: ${ans.length}, AUTHORITY: 0, ADDITIONAL: 1\n\n`;
  s += `;; OPT PSEUDOSECTION:\n; EDNS: version: 0, flags:; udp: 65494\n;; QUESTION SECTION:\n;${fq}\t\t\tIN\tA\n\n`;
  if (ans.length) s += `;; ANSWER SECTION:\n${ans.map((ip) => `${fq}\t\t300\tIN\tA\t${ip}\n`).join('')}\n`;
  s += `;; Query time: 12 msec\n;; SERVER: 127.0.0.53#53(127.0.0.53) (UDP)\n;; WHEN: ${strftime('%a %b %d %H:%M:%S UTC %Y', ctx.m.now())}\n;; MSG SIZE  rcvd: ${40 + fq.length + ans.length * 16}\n\n`;
  ctx.out(s);
  return 0;
}, { pkg: 'bind9-dnsutils' });
