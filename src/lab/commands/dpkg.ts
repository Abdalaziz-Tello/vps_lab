// dpkg and snap on the simulated Ubuntu 24.04. The package state is the same one apt uses.
import type { Ctx } from '../types';
import { register } from '../shell/registry';
import { CATALOG, isInstalled } from '../sim/packages';
import { archFor, descOf, globRe } from './apt';

function dpkgList(ctx: Ctx, pats: string[]): number {
  const m = ctx.m;
  const all = Object.keys(m.s.packages).sort();
  const sel = pats.length ? all.filter((n) => pats.some((p) => globRe(p).test(n))) : all;
  if (!sel.length) { ctx.err(`dpkg-query: no packages found matching ${pats.join(' ')}\n`); return 1; }
  const nw = Math.max(4, ...sel.map((n) => n.length));
  const vw = Math.max(7, ...sel.map((n) => m.s.packages[n].length));
  const aw = 12;
  const cols = Number(ctx.env.COLUMNS) || (ctx.isatty === false ? 80 : ctx.tty.cols);
  const dw = Math.max(8, cols - 4 - nw - vw - aw - 3);
  ctx.out('Desired=Unknown/Install/Remove/Purge/Hold\n| Status=Not/Inst/Conf-files/Unpacked/halF-conf/Half-inst/trig-aWait/Trig-pend\n|/ Err?=(none)/Reinst-required (Status,Err: uppercase=bad)\n');
  ctx.out(`||/ ${'Name'.padEnd(nw)} ${'Version'.padEnd(vw)} ${'Architecture'.padEnd(aw)} Description\n`);
  ctx.out(`+++-${'='.repeat(nw)}-${'='.repeat(vw)}-${'='.repeat(aw)}-${'='.repeat(dw)}\n`);
  for (const n of sel) ctx.out(`ii  ${n.padEnd(nw)} ${m.s.packages[n].padEnd(vw)} ${archFor(n).padEnd(aw)} ${descOf(n).slice(0, dw)}\n`);
  return 0;
}

function dpkgStatus(ctx: Ctx, names: string[]): number {
  let st = 0;
  for (const n of names) {
    const ver = ctx.m.s.packages[n];
    if (ver === undefined) { ctx.err(`dpkg-query: package '${n}' is not installed and no information is available\nUse dpkg --info (= dpkg-deb --info) to examine archive files.\n`); st = 1; continue; }
    const p = CATALOG[n];
    const kb = p ? Math.round(parseFloat(p.size.replace(/,/g, '')) * (/MB/.test(p.size) ? 1000 : /kB/.test(p.size) ? 1 : 0.001)) : 1024;
    const lines = [`Package: ${n}`, 'Status: install ok installed', 'Priority: optional', `Section: ${p?.section ?? 'admin'}`, `Installed-Size: ${kb}`,
      'Maintainer: Ubuntu Developers <ubuntu-devel-discuss@lists.ubuntu.com>', `Architecture: ${archFor(n)}`, `Version: ${ver}`];
    if (p?.deps.length) lines.push(`Depends: ${p.deps.join(', ')}`);
    lines.push(`Description: ${descOf(n)}`, ` ${descOf(n)}.`, '');
    ctx.out(lines.join('\n') + '\n');
  }
  return st;
}

function dpkgFiles(ctx: Ctx, names: string[]): number {
  let st = 0;
  for (const n of names) {
    if (!isInstalled(ctx.m, n)) { ctx.err(`dpkg-query: package '${n}' is not installed\nUse dpkg --info (= dpkg-deb --info) to examine archive files.\n`); st = 1; continue; }
    const p = CATALOG[n];
    const paths = new Set<string>(['/.']);
    for (const d of p?.dirs ?? []) paths.add(d);
    for (const f of Object.keys(p?.files ?? {})) paths.add(f);
    for (const b of p?.bins ?? []) paths.add(b.startsWith('/') ? b : `/usr/bin/${b}`);
    ctx.out([...paths].sort().join('\n') + '\n');
  }
  return st;
}

register('dpkg', async (ctx) => {
  const args = ctx.argv.slice(1);
  const flag = args.find((a) => a.startsWith('-'));
  const rest = args.filter((a) => !a.startsWith('-'));
  if (!flag) { ctx.err("dpkg: error: need an action option\n\nType dpkg --help for help about installing and deinstalling packages [*];\nUse 'apt' or 'aptitude' for user-friendly package management;\nType dpkg -Dhelp for a list of dpkg debug flag values;\nType dpkg --force-help for a list of forcing options;\nType dpkg-deb --help for help about manipulating *.deb files;\n\nOptions marked [*] produce a lot of output - pipe it through 'less' or 'more' !\n"); return 2; }
  if (flag === '--version') { ctx.out("Debian 'dpkg' package management program version 1.22.6 (amd64).\nThis is free software; see the GNU General Public License version 2 or\nlater for copying conditions. There is NO warranty.\n"); return 0; }
  if (flag === '-l' || flag === '--list') return dpkgList(ctx, rest);
  if (flag === '-s' || flag === '--status') return dpkgStatus(ctx, rest);
  if (flag === '-L' || flag === '--listfiles') return dpkgFiles(ctx, rest);
  if (flag === '--get-selections') {
    for (const n of Object.keys(ctx.m.s.packages).sort()) ctx.out(`${n.padEnd(40)}install\n`);
    return 0;
  }
  if (flag === '--configure' || flag === '--audit') return 0;
  if (['-i', '--install', '-r', '--remove', '-P', '--purge'].includes(flag)) {
    if (ctx.cred.uid !== 0) { ctx.err('dpkg: error: requested operation requires superuser privilege\n'); return 2; }
    ctx.note(`dpkg ${flag} is not simulated in this lab; use apt install / apt remove`);
    return 1;
  }
  ctx.note(`dpkg ${flag} is not simulated in this lab`);
  return 1;
}, { pkg: 'dpkg' });

// ---------- snap ----------

register('snap', async (ctx) => {
  ctx.note('snap is not simulated in this lab; use apt');
  return 1;
});
